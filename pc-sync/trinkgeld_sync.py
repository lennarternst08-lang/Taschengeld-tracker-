"""
Trinkgeld-Sync – läuft unsichtbar im Hintergrund (Autostart) und holt
Arbeitszeiten, Schichten und Trinkgeld aus dem flaschenpost-Mitarbeiterportal
und legt sie im Google-Konto (Firestore) des Trinkgeld-Trackers ab.

WICHTIG – nur lesen:
  Das Programm schickt an die Portal-API ausschließlich GET-Anfragen auf eine
  feste Liste von Lese-Adressen (siehe READ_ONLY_PATHS). Schichten annehmen,
  tauschen oder absagen ist hier nicht eingebaut und wird aktiv blockiert.

Zugangsdaten:
  Werden nur lokal gespeichert, verschlüsselt mit Windows-DPAPI (an dein
  Windows-Benutzerkonto gebunden), in %APPDATA%\\TrinkgeldSync\\secrets.bin.

Einrichtung / Status: http://localhost:47811 (öffnet sich beim ersten Start).
"""
import base64
import ctypes
import ctypes.wintypes as wt
import hashlib
import html as htmllib
import http.cookiejar
import http.server
import json
import logging
import logging.handlers
import os
import re
import secrets
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime, timezone

APP = 'TrinkgeldSync'
PORT = 47811
VERSION = '1.2.0'

# ---------- flaschenpost (öffentliche Werte aus dem Portal-Frontend) ----------
FP_AUTH = 'https://fauth.flaschenpost.de'
FP_CLIENT_ID = '86fe707f-ea47-4bf3-aa81-42579bf180cd'
FP_REDIRECT = 'https://portal.flaschenpost.de/#/auth-callback'
FP_SCOPE = 'openid profile email offline_access'
FP_API = 'https://api.flaschen.io/employee-portal-api/v1'

# Nur diese Adressen dürfen abgefragt werden – und nur per GET.
READ_ONLY_PATHS = [
    re.compile(r'^/tip/\d+$'),
    re.compile(r'^/employee/\d+/working-days$'),
    re.compile(r'^/shift-planning/\d+/planned-for-employee$'),
    re.compile(r'^/employee/\d+/\d{1,2}/\d{4}/wage-worktime-details$'),
    re.compile(r'^/daily-check-sheet/\d+/working-days$'),   # Tageskontrollblatt (nur lesen)
]

# ---------- Firebase (dasselbe öffentliche Projekt wie die Webseite) ----------
FB_API_KEY = 'AIzaSyDXdV4--MfyRm1pNwtMl5KlFRlWrGrCgYY'
FB_PROJECT = 'ai-studio-applet-webapp-771cf'
FB_DB = 'ai-studio-5b8c1b6d-ba8f-4e62-bb8e-5a86c1e23515'
FB_AUTH_DOMAIN = 'ai-studio-applet-webapp-771cf.firebaseapp.com'

UA = f'{APP}/{VERSION}'

DATA_DIR = os.path.join(os.environ.get('APPDATA') or os.path.expanduser('~'), APP)
os.makedirs(DATA_DIR, exist_ok=True)
SECRETS_FILE = os.path.join(DATA_DIR, 'secrets.bin')
STATE_FILE = os.path.join(DATA_DIR, 'status.json')
ARCHIVE_FILE = os.path.join(DATA_DIR, 'archiv.json')  # alle je gesehenen Schichten
LOG_FILE = os.path.join(DATA_DIR, 'sync.log')

log = logging.getLogger(APP)
log.setLevel(logging.INFO)
_h = logging.handlers.RotatingFileHandler(LOG_FILE, maxBytes=300_000, backupCount=1, encoding='utf-8')
_h.setFormatter(logging.Formatter('%(asctime)s %(levelname)s %(message)s'))
log.addHandler(_h)


# =====================================================================
# Verschlüsselte Ablage (Windows DPAPI)
# =====================================================================
class _BLOB(ctypes.Structure):
    _fields_ = [('cbData', wt.DWORD), ('pbData', ctypes.POINTER(ctypes.c_char))]


def _blob(data: bytes):
    buf = ctypes.create_string_buffer(data, len(data))
    return _BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), buf


def _dpapi(data: bytes, protect: bool) -> bytes:
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    inp, _keep = _blob(data)
    out = _BLOB()
    fn = crypt32.CryptProtectData if protect else crypt32.CryptUnprotectData
    ok = fn(ctypes.byref(inp), None, None, None, None, 0x01, ctypes.byref(out))  # UI_FORBIDDEN
    if not ok:
        raise OSError('DPAPI-Fehler')
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        kernel32.LocalFree(out.pbData)


_secrets_lock = threading.Lock()


def load_secrets() -> dict:
    with _secrets_lock:
        try:
            with open(SECRETS_FILE, 'rb') as f:
                return json.loads(_dpapi(f.read(), False).decode('utf-8'))
        except FileNotFoundError:
            return {}
        except Exception as e:  # beschädigt / anderer Windows-Benutzer
            log.error('Gespeicherte Daten nicht lesbar: %s', type(e).__name__)
            return {}


def save_secrets(s: dict):
    with _secrets_lock:
        tmp = SECRETS_FILE + '.tmp'
        with open(tmp, 'wb') as f:
            f.write(_dpapi(json.dumps(s).encode('utf-8'), True))
        os.replace(tmp, SECRETS_FILE)


def update_secrets(**kw):
    s = load_secrets()
    for k, v in kw.items():
        if v is None:
            s.pop(k, None)
        else:
            s[k] = v
    save_secrets(s)
    return s


# =====================================================================
# Status (für die Einrichtungsseite) – ohne Geheimnisse
# =====================================================================
status = {'version': VERSION, 'lastRun': None, 'lastOk': None, 'error': None,
          'fpUser': None, 'fbEmail': None, 'nextRun': None, 'summary': None,
          'needsPassword': False}
try:
    with open(STATE_FILE, encoding='utf-8') as f:
        status.update({k: v for k, v in json.load(f).items() if k in status and k != 'version'})
except Exception:
    pass


def save_status(**kw):
    status.update(kw)
    try:
        with open(STATE_FILE, 'w', encoding='utf-8') as f:
            json.dump(status, f, ensure_ascii=False)
    except Exception:
        pass


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


# =====================================================================
# HTTP-Helfer
# =====================================================================
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def http_json(url, data=None, headers=None, method=None, timeout=30):
    h = {'User-Agent': UA, 'Accept': 'application/json'}
    h.update(headers or {})
    body = None
    if data is not None:
        if isinstance(data, (dict, list)) and h.get('Content-Type') == 'application/json':
            body = json.dumps(data).encode('utf-8')
        elif isinstance(data, dict):
            body = urllib.parse.urlencode(data).encode('utf-8')
            h.setdefault('Content-Type', 'application/x-www-form-urlencoded')
        else:
            body = data
    req = urllib.request.Request(url, data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            txt = r.read().decode('utf-8')
            return r.status, (json.loads(txt) if txt else None)
    except urllib.error.HTTPError as e:
        txt = e.read().decode('utf-8', 'replace')
        try:
            return e.code, json.loads(txt)
        except Exception:
            return e.code, {'raw': txt[:300]}


class LoginError(Exception):
    pass


class AuthBroken(Exception):
    """Zugang ungültig – nicht automatisch erneut mit Passwort versuchen."""


# =====================================================================
# flaschenpost: Anmeldung
# =====================================================================
def jwt_claims(token: str) -> dict:
    try:
        p = token.split('.')[1]
        p += '=' * (-len(p) % 4)
        return json.loads(base64.urlsafe_b64decode(p))
    except Exception:
        return {}


def fp_password_login(user: str, password: str) -> dict:
    """Login wie im Browser: Formular abschicken (PKCE), Code gegen Tokens tauschen."""
    verifier = secrets.token_urlsafe(64)[:96]
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    state = secrets.token_urlsafe(16)
    params = {
        'client_id': FP_CLIENT_ID, 'response_type': 'code', 'redirect_uri': FP_REDIRECT,
        'scope': FP_SCOPE, 'code_challenge': challenge, 'code_challenge_method': 'S256',
        'state': state, 'nonce': secrets.token_urlsafe(16),
    }
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect())
    opener.addheaders = [('User-Agent', UA)]
    url = FP_AUTH + '/oauth2/authorize?' + urllib.parse.urlencode(params)
    page0 = opener.open(url, timeout=30).read().decode('utf-8', 'replace')
    form = re.search(r'<form[^>]*action="/oauth2/authorize"[^>]*>(.*?)</form>', page0, re.S)
    if not form:
        raise LoginError('Login-Seite hat sich verändert (kein Formular gefunden).')
    fields = {}
    for m in re.finditer(r'<input[^>]*>', form.group(1)):
        tag = m.group(0)
        name = re.search(r'name="?([^"\s>]+)', tag)
        if not name or 'type="checkbox"' in tag:
            continue
        val = re.search(r'value="([^"]*)"', tag)
        fields[name.group(1)] = htmllib.unescape(val.group(1)) if val else ''
    fields.update({'loginId': user, 'password': password, 'rememberDevice': 'true',
                   'timezone': 'Europe/Berlin'})
    req = urllib.request.Request(FP_AUTH + '/oauth2/authorize',
                                 data=urllib.parse.urlencode(fields).encode(),
                                 headers={'Content-Type': 'application/x-www-form-urlencoded',
                                          'Referer': url, 'Origin': FP_AUTH})
    def fetch(r):
        try:
            resp = opener.open(r, timeout=30)
            return resp.status, resp.headers.get('Location'), resp.read().decode('utf-8', 'replace')
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get('Location'), e.read().decode('utf-8', 'replace')

    def redact(u):
        p = urllib.parse.urlsplit(u)
        keys = sorted(set(re.findall(r'[?&#]([^=&#]+)=', u)))
        return f'{p.netloc}{p.path} fragment={re.split(r'[?&]', p.fragment)[0][:40]} keys={keys}'

    status_code, loc, page = fetch(req)
    cur = FP_AUTH + '/oauth2/authorize'
    # Zwischenschritte (z. B. Gerät merken, Zustimmung) folgen, bis es zum Portal zurückgeht
    for _ in range(8):
        if loc:
            nxt = urllib.parse.urljoin(cur, loc)
            log.info('Login-Weiterleitung %s -> %s', status_code, redact(nxt))
            if urllib.parse.urlsplit(nxt).netloc == 'portal.flaschenpost.de':
                loc = nxt
                break
            cur = nxt
            status_code, loc, page = fetch(urllib.request.Request(nxt, headers={'Referer': url}))
            continue
        # Seite mit Formular, das sich selbst abschickt (z. B. OAuth-Rückgabe per POST)
        fm = re.search(r'<form[^>]*action="([^"]+)"[^>]*>(.*?)</form>', page, re.S)
        title = re.search(r'<title>([^<]*)', page)
        log.info('Login-Seite %s: %s', status_code, (title.group(1).strip() if title else '?')[:80])
        if fm and 'password' not in fm.group(2) and re.search(r'\.submit\(\)|onload', page):
            act = urllib.parse.urljoin(cur, htmllib.unescape(fm.group(1)))
            data = {}
            for m in re.finditer(r'<input[^>]*>', fm.group(2)):
                n = re.search(r'name="?([^"\s>]+)', m.group(0))
                v = re.search(r'value="([^"]*)"', m.group(0))
                if n:
                    data[n.group(1)] = htmllib.unescape(v.group(1)) if v else ''
            if 'code' in data and urllib.parse.urlsplit(act).netloc == 'portal.flaschenpost.de':
                loc = act + '?' + urllib.parse.urlencode({'code': data['code'], 'state': data.get('state', '')})
                break
            cur = act
            status_code, loc, page = fetch(urllib.request.Request(
                act, data=urllib.parse.urlencode(data).encode(),
                headers={'Content-Type': 'application/x-www-form-urlencoded', 'Referer': url}))
            continue
        loc = None
        break
    if not loc:
        if 'captcha' in page.lower() and 'captcha_token" value=""' not in page:
            raise AuthBroken('Das Portal verlangt ein Captcha – bitte einmal im Browser anmelden.')
        if re.search(r'two.factor|2fa|verification code|Bestätigungscode', page, re.I):
            raise AuthBroken('Das Portal verlangt eine Zwei-Faktor-Bestätigung – automatisch nicht möglich.')
        raise AuthBroken('Anmeldung abgelehnt – Mitarbeiter-ID oder Passwort falsch?')
    code = re.search(r'[?&]code=([^&#]+)', loc)
    st = re.search(r'[?&]state=([^&#]+)', loc)
    if not code or (st and urllib.parse.unquote(st.group(1)) != state):
        log.warning('Unerwartetes Login-Ziel: %s', redact(loc))
        raise LoginError('Unerwartete Weiterleitung nach dem Login (Details im Protokoll).')
    s, tok = http_json(FP_AUTH + '/oauth2/token', {
        'grant_type': 'authorization_code', 'code': urllib.parse.unquote(code.group(1)),
        'redirect_uri': FP_REDIRECT, 'client_id': FP_CLIENT_ID, 'code_verifier': verifier})
    if s != 200 or not tok or 'access_token' not in tok:
        raise LoginError(f'Token-Abruf fehlgeschlagen ({s}).')
    return tok


def fp_refresh(refresh_token: str):
    s, tok = http_json(FP_AUTH + '/oauth2/token', {
        'grant_type': 'refresh_token', 'refresh_token': refresh_token, 'client_id': FP_CLIENT_ID})
    if s == 200 and tok and 'access_token' in tok:
        return tok
    return None


def fp_tokens(sec: dict) -> dict:
    """Gültige Tokens holen: erst Refresh-Token, nur notfalls Passwort."""
    if sec.get('fp_refresh'):
        tok = fp_refresh(sec['fp_refresh'])
        if tok:
            update_secrets(fp_refresh=tok.get('refresh_token') or sec['fp_refresh'],
                           fp_employee=sec.get('fp_employee'))
            return tok
        log.info('Refresh-Token abgelaufen – neue Anmeldung mit Passwort.')
    if sec.get('fp_bad'):
        raise AuthBroken('Letzte Anmeldung wurde abgelehnt. Bitte Zugangsdaten auf der Einrichtungsseite prüfen.')
    if not (sec.get('fp_user') and sec.get('fp_pass')):
        raise AuthBroken('Keine flaschenpost-Zugangsdaten gespeichert.')
    try:
        tok = fp_password_login(sec['fp_user'], sec['fp_pass'])
    except AuthBroken:
        # Nicht wiederholen, damit das Konto nicht gesperrt wird.
        update_secrets(fp_bad=True)
        raise
    update_secrets(fp_refresh=tok.get('refresh_token'), fp_bad=None)
    return tok


def fp_get(path: str, access_token: str):
    if not any(p.match(path) for p in READ_ONLY_PATHS):
        raise PermissionError('Nicht erlaubte Portal-Adresse: ' + path)
    s, data = http_json(FP_API + path, headers={'Authorization': 'Bearer ' + access_token}, method='GET')
    if s != 200:
        raise LoginError(f'Portal antwortet {s} auf {path.split("/")[1]}')
    return data


# =====================================================================
# Daten holen und aufbereiten
# =====================================================================
def fetch_portal(sec: dict) -> dict:
    tok = fp_tokens(sec)
    at = tok['access_token']
    claims = jwt_claims(tok.get('id_token', '')) or jwt_claims(at)
    emp = claims.get('employeeId') or sec.get('fp_employee')
    if not emp:
        raise LoginError('Mitarbeiter-ID nicht gefunden.')
    emp = int(emp)
    if emp != sec.get('fp_employee'):
        update_secrets(fp_employee=emp)

    tips = fp_get(f'/tip/{emp}', at) or {}
    days = fp_get(f'/employee/{emp}/working-days', at) or []
    shifts = fp_get(f'/shift-planning/{emp}/planned-for-employee', at) or []
    try:
        dcs = (fp_get(f'/daily-check-sheet/{emp}/working-days', at) or {}).get('workingDays') or {}
    except Exception as e:
        log.warning('Tageskontrollblatt nicht lesbar: %s', e)
        dcs = {}
    n = datetime.now()
    try:
        wage = fp_get(f'/employee/{emp}/{n.month}/{n.year}/wage-worktime-details', at) or {}
    except Exception:
        wage = {}

    def d10(v):
        return str(v or '')[:10]

    tip_list = []
    for status_key, label in (('paidOut', 'paid'), ('readyForPayout', 'ready'), ('reserved', 'reserved')):
        for t in tips.get(status_key) or []:
            tip_list.append({'date': d10(t.get('date')), 'amount': round(float(t.get('amount') or 0), 2), 'status': label})
    tip_list.sort(key=lambda t: t['date'])

    day_list = [{'date': d10(d.get('date')), 'minutes': int(d.get('minutes') or 0),
                 'breakMinutes': int(d.get('breakMinutes') or 0),
                 'wage': float(d.get('hourlyWage') or 0)} for d in days]
    day_list.sort(key=lambda d: d['date'])

    shift_list = []
    for s in shifts:
        shift_list.append({
            'date': d10(s.get('date')), 'start': s.get('startTime'),
            'minutes': int(s.get('grossDurationInMinutes') or 0),
            'type': s.get('shiftType'), 'started': bool(s.get('employeeStartedShift')),
            'warehouse': (s.get('warehouse') or {}).get('name'),
            'id': s.get('shiftId'),
        })
    shift_list.sort(key=lambda s: s['start'] or s['date'])

    sheet_list = summarize_sheets(dcs)
    day_list, shift_list, tip_list, sheet_list = archive_merge(day_list, shift_list, tip_list, sheet_list)

    return {
        'fetchedAt': now_iso(),
        'source': f'{APP} {VERSION}',
        'hourlyWage': float(wage.get('hourlyWage') or (day_list[-1]['wage'] if day_list else 0) or 0),
        'month': {
            'key': f'{n.year}-{n.month:02d}',
            'realisedMinutes': wage.get('realisedWorkingMinutes'),
            'plannedMinutes': wage.get('plannedWorkingMinutes'),
            'preliminary': wage.get('isPreliminary'),
        },
        'days': day_list,
        'shifts': shift_list,
        'tips': tip_list,
        'sheets': sheet_list,
    }


def summarize_sheets(dcs: dict) -> list:
    """Tageskontrollblatt -> pro Tag: Start, Ende, Lenkzeit, sonstige Zeit, Pausen, Fahrten, km."""
    out = []
    P = datetime.fromisoformat
    for day, v in sorted((dcs or {}).items()):
        recs = [r for r in (v or {}).get('timeRecords') or [] if r.get('startTime') and r.get('endTime')]
        kind = lambda r: ((r.get('timeRecordType') or {}).get('id') or '')
        work = [r for r in recs if kind(r) != 'PauseTime']
        if not work:
            continue
        try:
            st = min(P(r['startTime']) for r in work)
            en = max(P(r['endTime']) for r in work)
            mins = lambda rs: int(round(sum((P(r['endTime']) - P(r['startTime'])).total_seconds() for r in rs) / 60))
            drive = [r for r in work if kind(r) == 'DrivingTime']
            pause = [r for r in recs if kind(r) == 'PauseTime' and P(r['startTime']) >= st and P(r['endTime']) <= en]
            km = sum((r.get('mileageEnd') or 0) - (r.get('mileageStart') or 0) for r in drive
                     if r.get('mileageStart') and r.get('mileageEnd') and r['mileageEnd'] >= r['mileageStart'])
        except Exception:
            continue
        out.append({
            'date': day[:10],
            'start': st.isoformat(timespec='minutes'), 'end': en.isoformat(timespec='minutes'),
            'driveMin': mins(drive), 'otherMin': mins(work) - mins(drive), 'pauseMin': mins(pause),
            'trips': len(drive), 'km': int(km), 'confirmed': bool((v or {}).get('isConfirmed')),
        })
    return out


def merge_tips(old, new):
    """Online-TG zusammenführen.

    Das Portal listet unter „ausgezahlt“ Auszahlungen (ein Betrag am Auszahlungstag),
    nicht verdientes Trinkgeld. Bei einer Auszahlung schrumpfen die Tagesbeträge unter
    „reserviert“/„auszahlbar“. Darum: Auszahlungen getrennt halten (status 'paid'),
    und je Tag nie weniger verdient zeigen als schon einmal gesehen – der Teil, der
    nicht mehr offen ist, bleibt als status 'done' erhalten.
    """
    def r2(x):
        return round(float(x or 0) + 1e-9, 2)
    old = old or []
    paid = {(t['date'], r2(t['amount'])): t for t in old if t.get('status') == 'paid'}
    paid.update({(t['date'], r2(t['amount'])): t for t in new if t.get('status') == 'paid'})
    cur = [t for t in new if t.get('status') != 'paid']
    cur_sum, old_sum = {}, {}
    for t in cur:
        cur_sum[t['date']] = cur_sum.get(t['date'], 0) + float(t.get('amount') or 0)
    for t in old:
        if t.get('status') != 'paid':
            old_sum[t['date']] = old_sum.get(t['date'], 0) + float(t.get('amount') or 0)
    out = list(cur) + list(paid.values())
    for d, v in old_sum.items():
        rest = r2(v - cur_sum.get(d, 0))
        if rest > 0:
            out.append({'date': d, 'amount': rest, 'status': 'done'})
    return sorted(out, key=lambda t: (t['date'], t.get('status') or ''))


def archive_merge(days, shifts, tips, sheets):
    """Neue Portal-Daten mit dem lokalen Archiv zusammenführen, damit alte Schichten
    erhalten bleiben, auch wenn das Portal sie irgendwann nicht mehr anzeigt."""
    try:
        with open(ARCHIVE_FILE, encoding='utf-8') as f:
            a = json.load(f)
    except Exception:
        a = {}
    def by_date(old, new):
        m = {x['date']: x for x in old or []}
        m.update({x['date']: x for x in new})
        return [m[k] for k in sorted(m)]
    days = by_date(a.get('days'), days)
    sheets = by_date(a.get('sheets'), sheets)
    tips = merge_tips(a.get('tips'), tips)
    # Geplante Schichten: alle je gesehenen behalten (für Plan-vs-Ist)
    m = {(x.get('id') or x['date'] + (x.get('start') or '')): x for x in a.get('shifts') or []}
    m.update({(x.get('id') or x['date'] + (x.get('start') or '')): x for x in shifts})
    shifts = sorted(m.values(), key=lambda x: x.get('start') or x['date'])
    try:
        tmp = ARCHIVE_FILE + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump({'days': days, 'shifts': shifts, 'tips': tips, 'sheets': sheets}, f, ensure_ascii=False)
        os.replace(tmp, ARCHIVE_FILE)
    except Exception:
        log.exception('Archiv konnte nicht gespeichert werden')
    return days, shifts, tips, sheets


# =====================================================================
# Firebase / Firestore (REST)
# =====================================================================
def fb_id_token(sec: dict):
    s, d = http_json(f'https://securetoken.googleapis.com/v1/token?key={FB_API_KEY}',
                     {'grant_type': 'refresh_token', 'refresh_token': sec['fb_refresh']})
    if s != 200 or not d or 'id_token' not in d:
        raise AuthBroken('Google-Verbindung abgelaufen – bitte auf der Einrichtungsseite neu verbinden.')
    if d.get('refresh_token') and d['refresh_token'] != sec['fb_refresh']:
        update_secrets(fb_refresh=d['refresh_token'])
    return d['id_token'], d['user_id']


def fs_value(v):
    if v is None:
        return {'nullValue': None}
    if isinstance(v, bool):
        return {'booleanValue': v}
    if isinstance(v, int):
        return {'integerValue': str(v)}
    if isinstance(v, float):
        return {'doubleValue': v}
    if isinstance(v, str):
        return {'stringValue': v}
    if isinstance(v, list):
        return {'arrayValue': {'values': [fs_value(x) for x in v]}}
    if isinstance(v, dict):
        return {'mapValue': {'fields': {k: fs_value(x) for k, x in v.items()}}}
    return {'stringValue': str(v)}


def fb_write_portal(sec: dict, portal: dict):
    id_token, uid = fb_id_token(sec)
    url = (f'https://firestore.googleapis.com/v1/projects/{FB_PROJECT}/databases/{FB_DB}'
           f'/documents/tipTracker/{uid}?updateMask.fieldPaths=portal')
    s, d = http_json(url, {'fields': {'portal': fs_value(portal)}},
                     headers={'Authorization': 'Bearer ' + id_token, 'Content-Type': 'application/json'},
                     method='PATCH')
    if s != 200:
        msg = (d or {}).get('error', {}).get('message', '') if isinstance(d, dict) else ''
        raise LoginError(f'Speichern im Google-Konto fehlgeschlagen ({s}) {msg[:120]}')


# =====================================================================
# Ein Durchlauf
# =====================================================================
_run_lock = threading.Lock()


def run_once(reason='zeitplan'):
    if not _run_lock.acquire(blocking=False):
        return status
    try:
        sec = load_secrets()
        save_status(lastRun=now_iso())
        if not sec.get('fb_refresh'):
            save_status(error='Google-Konto noch nicht verbunden.')
            return status
        try:
            portal = fetch_portal(sec)
            fb_write_portal(load_secrets(), portal)
            last = portal['days'][-1] if portal['days'] else None
            summary = {
                'days': len(portal['days']), 'tips': round(sum(t['amount'] for t in portal['tips']), 2),
                'lastDay': last['date'] if last else None,
                'lastMinutes': last['minutes'] if last else None,
                'nextShift': next((s['start'] for s in portal['shifts']), None),
            }
            save_status(lastOk=now_iso(), error=None, summary=summary, needsPassword=False)
            log.info('Sync ok (%s): %s Tage, %s € TG', reason, summary['days'], summary['tips'])
        except AuthBroken as e:
            save_status(error=str(e), needsPassword='flaschenpost' in str(e) or 'Passwort' in str(e) or 'Anmeldung' in str(e))
            log.warning('Zugang: %s', e)
        except (urllib.error.URLError, socket.timeout, TimeoutError, ConnectionError) as e:
            save_status(error='Keine Internetverbindung – neuer Versuch später.')
            log.info('Offline: %s', type(e).__name__)
        except Exception as e:
            save_status(error=str(e)[:200])
            log.exception('Fehler beim Sync')
        return status
    finally:
        _run_lock.release()


def next_delay():
    h = datetime.now().hour
    return 15 * 60 if 6 <= h < 24 else 60 * 60


def scheduler():
    time.sleep(5)
    while True:
        run_once()
        d = next_delay()
        save_status(nextRun=datetime.fromtimestamp(time.time() + d, timezone.utc).isoformat(timespec='seconds'))
        _wake.wait(d)
        _wake.clear()


_wake = threading.Event()


# =====================================================================
# Autostart (HKCU\...\Run)
# =====================================================================
RUN_KEY = r'Software\Microsoft\Windows\CurrentVersion\Run'


def exe_path():
    return sys.executable if getattr(sys, 'frozen', False) else None


def autostart_get():
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
            return bool(winreg.QueryValueEx(k, APP)[0])
    except OSError:
        return False


def autostart_set(on: bool):
    import winreg
    p = exe_path()
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
        if on and p:
            winreg.SetValueEx(k, APP, 0, winreg.REG_SZ, f'"{p}" --hintergrund')
        else:
            try:
                winreg.DeleteValue(k, APP)
            except OSError:
                pass


# =====================================================================
# Lokale Einrichtungsseite  http://localhost:47811
# =====================================================================
def resource(name):
    base = getattr(sys, '_MEIPASS', os.path.dirname(os.path.abspath(__file__)))
    with open(os.path.join(base, name), 'rb') as f:
        return f.read()


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = APP

    def log_message(self, *a):
        pass

    def _ok_origin(self):
        host = (self.headers.get('Host') or '').lower()
        return host in (f'localhost:{PORT}', f'127.0.0.1:{PORT}')

    def _send(self, code, body, ctype='application/json; charset=utf-8'):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Frame-Options', 'DENY')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if not self._ok_origin():
            return self._send(403, {'error': 'forbidden'})
        path = self.path.split('?')[0]
        if path in ('/', '/index.html'):
            html = resource('setup.html').replace(b'__FB_CONFIG__', json.dumps({
                'apiKey': FB_API_KEY, 'authDomain': FB_AUTH_DOMAIN, 'projectId': FB_PROJECT}).encode())
            return self._send(200, html, 'text/html; charset=utf-8')
        if path == '/api/status':
            sec = load_secrets()
            return self._send(200, dict(status, fpUser=sec.get('fp_user'), fbEmail=sec.get('fb_email'),
                                        hasPassword=bool(sec.get('fp_pass')), fpBad=bool(sec.get('fp_bad')),
                                        autostart=autostart_get(), canAutostart=bool(exe_path()),
                                        dataDir=DATA_DIR))
        return self._send(404, {'error': 'not found'})

    def do_POST(self):
        # Nur von der eigenen Seite: Host prüfen + eigener Header (fremde Webseiten
        # können ihn wegen CORS nicht ohne Vorab-Anfrage setzen, die wir nicht beantworten).
        if not self._ok_origin() or self.headers.get('X-TG') != '1':
            return self._send(403, {'error': 'forbidden'})
        try:
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(min(n, 100_000)) or b'{}')
        except Exception:
            return self._send(400, {'error': 'bad json'})
        path = self.path.split('?')[0]
        if path == '/api/fp':
            user, pw = (body.get('user') or '').strip(), body.get('password') or ''
            if not user or not pw:
                return self._send(400, {'error': 'Mitarbeiter-ID und Passwort eingeben.'})
            try:
                tok = fp_password_login(user, pw)
            except AuthBroken as e:
                return self._send(200, {'ok': False, 'error': str(e)})
            except Exception as e:
                return self._send(200, {'ok': False, 'error': 'Anmeldung fehlgeschlagen: ' + str(e)[:150]})
            claims = jwt_claims(tok.get('id_token', ''))
            update_secrets(fp_user=user, fp_pass=pw, fp_refresh=tok.get('refresh_token'), fp_bad=None,
                           fp_employee=int(claims['employeeId']) if claims.get('employeeId') else None)
            log.info('flaschenpost-Zugang gespeichert.')
            _wake.set()
            return self._send(200, {'ok': True})
        if path == '/api/google':
            rt, email = body.get('refreshToken'), body.get('email')
            if not rt:
                return self._send(400, {'error': 'kein Token'})
            update_secrets(fb_refresh=rt, fb_email=email)
            log.info('Google-Konto verbunden.')
            _wake.set()
            return self._send(200, {'ok': True})
        if path == '/api/sync':
            threading.Thread(target=run_once, args=('manuell',), daemon=True).start()
            time.sleep(0.2)
            _run_lock.acquire()
            _run_lock.release()
            return self._send(200, status)
        if path == '/api/autostart':
            on = bool(body.get('on'))
            autostart_set(on)
            marker = os.path.join(DATA_DIR, 'autostart-off')
            if on and os.path.exists(marker):
                os.remove(marker)
            elif not on:
                open(marker, 'w').close()
            return self._send(200, {'ok': True, 'autostart': autostart_get()})
        if path == '/api/forget':
            try:
                os.remove(SECRETS_FILE)
            except FileNotFoundError:
                pass
            save_status(lastOk=None, summary=None, error=None)
            log.info('Gespeicherte Zugangsdaten gelöscht.')
            return self._send(200, {'ok': True})
        return self._send(404, {'error': 'not found'})


def open_page():
    webbrowser.open(f'http://localhost:{PORT}/')


def main():
    background = '--hintergrund' in sys.argv
    try:
        srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    except OSError:
        # Läuft schon → nur die Seite öffnen (bei Doppelklick)
        if not background:
            open_page()
        return
    log.info('Gestartet (%s)', 'Autostart' if background else 'manuell')
    if exe_path() and not autostart_get() and not os.path.exists(os.path.join(DATA_DIR, 'autostart-off')):
        try:
            autostart_set(True)
            log.info('Autostart eingerichtet.')
        except Exception:
            log.exception('Autostart konnte nicht eingerichtet werden')
    threading.Thread(target=scheduler, daemon=True).start()
    sec = load_secrets()
    if not background or not (sec.get('fb_refresh') and sec.get('fp_user')):
        threading.Timer(0.8, open_page).start()
    srv.serve_forever()


if __name__ == '__main__':
    main()

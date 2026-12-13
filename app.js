(function () {
  'use strict';

  var C = window.TGCalc;
  if (!C || !C.portalMonth) {
    try {
      if (!sessionStorage.getItem('tg-reloaded2')) { sessionStorage.setItem('tg-reloaded2', '1'); location.reload(); return; }
    } catch (e) { /* ignorieren */ }
  }
  var STORE_KEY = 'tg-tracker-v1';
  var LOG_PREVIEW = 5;

  var eur = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
  var num = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 });
  var monthFmt = new Intl.DateTimeFormat('de-DE', { month: 'long', year: 'numeric' });
  var monthShort = new Intl.DateTimeFormat('de-DE', { month: 'long' });
  var dateFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  var dayFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
  var wdFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'short' });
  var timeFmt = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });

  function fmtH(h) { return C.fmtHM(h) + ' h'; }
  function eur0(n) { return eur.format(n).replace(',00', ''); }
  var HOUR_FIELDS = { hours: 1, worked: 1, planned: 1 };
  function fmtSigned(n, unit) {
    var s = unit === '€' ? eur.format(Math.abs(n)) : fmtH(Math.abs(n));
    return (n < 0 ? '−' : '+') + s;
  }
  function inputVal(n) { return n ? String(C.r2(n)).replace('.', ',') : ''; }
  function dayDate(s) { return new Date(s + 'T12:00:00'); }
  function rel(iso) {
    var m = Math.round((Date.now() - new Date(iso)) / 60000);
    if (m < 1) return 'gerade eben';
    if (m < 60) return 'vor ' + m + ' Min.';
    if (m < 60 * 24) return 'vor ' + Math.round(m / 60) + ' Std.';
    return 'vor ' + Math.round(m / 1440) + ' Tagen';
  }

  /* ---------- Speicher ---------- */

  function defaultStore() {
    return { version: 1, settings: { wage: 14, deductionPct: 0 }, months: {}, portal: null };
  }

  function load() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return defaultStore();
      var s = JSON.parse(raw);
      if (!s || typeof s !== 'object') return defaultStore();
      s.settings = Object.assign(defaultStore().settings, s.settings || {});
      s.months = s.months || {};
      s.portal = s.portal || null;
      return s;
    } catch (e) {
      return defaultStore();
    }
  }

  var store = load();
  var storageOk = true;
  var remote = null;   // von sync.js gesetzt, sobald mit Google angemeldet
  var authApi = null;

  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(store));
      storageOk = true;
    } catch (e) {
      storageOk = false;
    }
  }

  function monthKey(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }
  function shiftMonth(key, delta) {
    var p = key.split('-').map(Number);
    return monthKey(new Date(p[0], p[1] - 1 + delta, 1));
  }
  function today() { return C.ymd(new Date()); }

  var currentKey = monthKey(new Date());

  function entries(key) {
    var m = store.months[key || currentKey];
    return m ? m.entries : [];
  }

  function addEntry(kind, d, meta, key, force) {
    if (C.isEmptyDelta(d) && !force) return null;
    key = key || currentKey;
    if (!store.months[key]) store.months[key] = { entries: [] };
    var e = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      ts: new Date().toISOString(),
      kind: kind,
      d: d,
      meta: meta || {}
    };
    store.months[key].entries.push(e);
    save();
    if (remote) remote.add(key, e);
    return e;
  }

  function removeEntry(id) {
    Object.keys(store.months).forEach(function (key) {
      var m = store.months[key];
      var removed = null;
      m.entries = m.entries.filter(function (e) {
        if (e.id === id) { removed = e; return false; }
        return true;
      });
      if (removed) {
        save();
        if (remote) remote.remove(key, removed);
      }
    });
  }

  /* ---------- Portal (automatische Daten) ---------- */

  function portal() { return store.portal && store.portal.days ? store.portal : null; }

  function firstPortalMonth(p) {
    var all = [].concat(p.days || [], p.tips || [], p.shifts || []).map(function (x) { return String(x.date).slice(0, 7); }).sort();
    return all[0] || monthKey(new Date());
  }

  function usePortal(key) {
    var p = portal();
    return !!p && (C.portalHasMonth(p, key) || key >= firstPortalMonth(p));
  }

  // Ø Trinkgeld/Std. über ALLE bisherigen Schichten – Grundlage für Hochrechnungen
  var avgCache = null;
  function shiftsAll() { return C.allShifts(portal(), store.months, store.settings); }
  function avgAll() {
    if (avgCache == null) avgCache = C.avgTipPerHour(shiftsAll());
    return avgCache;
  }

  function viewOf(key) {
    return C.portalMonth(portal(), entries(key), key, store.settings, today(), avgAll());
  }

  /** Letzte gearbeitete Schicht überhaupt (für die Karte oben) */
  function lastShift() {
    var p = portal();
    if (!p || !p.days.length) return null;
    var days = p.days.filter(function (d) { return d.minutes > 0; });
    if (!days.length) return null;
    var key = days[days.length - 1].date.slice(0, 7);
    var v = viewOf(key);
    return v.last ? { row: v.last, key: key } : null;
  }

  /* ---------- Anzeige ---------- */

  var $ = function (id) { return document.getElementById(id); };
  var logExpanded = false;
  function setText(id, v) { $(id).textContent = v; }

  function render() {
    avgCache = null;
    var d = new Date(currentKey + '-01T12:00:00');
    var nowKey = monthKey(new Date());
    setText('monthLabel', activeTab === 'analysis' ? 'Analyse' : monthFmt.format(d));
    var auto = usePortal(currentKey);
    var p = portal();

    $('intro').hidden = !!p;
    $('actionsAuto').hidden = !p;
    $('actionsManual').hidden = !!p;
    $('shiftCard').hidden = !auto;
    $('tipCard').hidden = !auto;
    renderSyncPill();

    var s;
    if (auto) {
      s = viewOf(currentKey);
      s.planned_list = s.planned;
      s.planned = s.planned_h;
      // Hochrechnung mit dem Ø aller Schichten (stabiler als nur dieser Monat)
      var avg = avgAll();
      s.projectedTips = C.r2(s.tips + avg * s.planned_h);
      s.forecastProjected = C.r2(s.payMonth + s.projectedTips);
      s.avgUsed = avg;
    } else {
      s = C.summary(entries(), store.settings);
      s.pay = s.payNow;
      s.total = s.totalNow;
      s.perHour = s.worked > 0 ? C.r2(s.totalNow / s.worked) : 0;
    }

    var isNow = currentKey === nowKey;
    setText('monthTitle', isNow ? monthShort.format(d) + ' bisher' : (currentKey < nowKey ? monthShort.format(d) + ' gesamt' : monthShort.format(d) + ' geplant'));
    setText('monthHint', auto ? 'automatisch' : 'manuell');
    setText('totalNow', eur.format(s.total));
    setText('payNow', eur.format(s.pay));
    if (auto) {
      setText('payLabel', 'Lohn netto');
      setText('totalLabel', 'Netto-Lohn + Trinkgeld');
      setText('payNowHint', s.payroll.slip ? 'laut Abrechnung'
        : 'brutto ' + eur.format(s.gross) + ' − ' + eur.format(s.payroll.deductions));
      renderPayroll(s);
      setText('payMonthHint', 'brutto ' + eur.format(s.payrollMonth.gross));
    } else {
      setText('payLabel', 'Lohn');
      setText('totalLabel', 'Lohn + Trinkgeld');
      setText('payNowHint', fmtH(s.worked) + ' × ' + eur0(store.settings.wage) +
        (store.settings.deductionPct ? ' − ' + num.format(store.settings.deductionPct) + ' %' : ''));
      setText('payMonthHint', '');
    }
    $('payrollCard').hidden = !auto || !(s.gross > 0);
    setText('tips', eur.format(s.tips));
    setText('tipsHint', 'online ' + eur0(s.online) + ' · bar ' + eur0(s.cash));
    setText('worked', fmtH(s.worked));
    setText('tipPerHour', eur.format(s.tipPerHour));
    setText('perHour', eur.format(s.perHour));

    var plannedH = s.planned || 0;
    setText('totalHours', fmtH(s.totalHours));
    $('progressBar').style.width = Math.round(s.progress * 100) + '%';
    setText('progressHint', fmtH(s.worked) + ' gearbeitet + ' + fmtH(plannedH) + ' geplant');
    setText('payMonth', eur.format(s.payMonth));
    setText('forecastCurrentTips', eur.format(s.forecastCurrentTips));
    setText('forecastProjected', eur.format(s.forecastProjected));
    setText('projHint', s.avgUsed != null
      ? 'Ø ' + eur.format(s.avgUsed) + '/h (alle Schichten) × ' + fmtH(plannedH) + ' geplant'
      : (s.worked > 0 ? 'Ø ' + eur.format(s.tipPerHour) + '/h auch für die geplanten ' + fmtH(plannedH) : 'noch keine Stunden für Ø'));
    $('forecastCard').hidden = !(plannedH > 0 || isNow);

    renderLast(auto);
    if (auto) {
      renderShifts(s);
      renderTips(s.status, C.tipStatus(p));
    }
    renderLog(entries());
    $('tabs').hidden = !auto && !p;
    if (activeTab === 'analysis') renderAnalysis();
  }

  function renderPayroll(s) {
    var pr = s.payroll;
    var c = pr.slip ? pr.calc : pr;
    setText('prTag', pr.slip ? 'laut Abrechnung' : 'berechnet');
    setText('prGross', eur.format(pr.gross));
    setText('prGrossHint', fmtH(s.worked) + ' × ' + eur0(store.settings.wage) +
      (pr.svDays < 30 ? ' · Teilmonat ' + pr.svDays + ' Tage' : ''));
    $('prSvRow').hidden = $('prTaxRow').hidden = !!pr.slip;
    setText('prSv', '− ' + eur.format(c.sv));
    setText('prSvHint', c.sv ? 'KV ' + eur.format(c.kv) + ' · RV ' + eur.format(c.rv) +
      ' · AV ' + eur.format(c.av) + ' · PV ' + eur.format(c.pv) : 'unter 603 €: keine');
    setText('prTax', '− ' + eur.format(c.tax));
    setText('prTaxHint', c.tax ? 'Lohnsteuer ' + eur.format(c.lst) + (c.kist ? ' · Kirche ' + eur.format(c.kist) : '') +
      (c.soli ? ' · Soli ' + eur.format(c.soli) : '') : 'Lohnsteuer 0 € (unter dem Freibetrag)');
    setText('prNet', eur.format(pr.net));
    setText('prTips', '+ ' + eur.format(s.tips));
    setText('prTotal', eur.format(C.r2(pr.net + s.tips)));
    var note;
    if (pr.slip) {
      var diff = C.r2(pr.net - c.net);
      note = 'Abzüge ' + eur.format(pr.deductions) + '. Berechnet wären ' + eur.format(c.net) + ' netto' +
        (Math.abs(diff) >= 0.01 ? ' (' + fmtSigned(diff, '€') + ' Unterschied).' : ' – stimmt genau.');
    } else {
      note = 'Midijob, Steuerklasse I. Sobald die echte Abrechnung da ist, kannst du sie eintragen.';
    }
    setText('prNote', note);
  }

  function renderSyncPill() {
    var pill = $('syncPill');
    var p = portal();
    if (p && p.fetchedAt) {
      var age = (Date.now() - new Date(p.fetchedAt)) / 3600000;
      pill.dataset.s = age < 3 ? 'ok' : 'old';
      setText('syncText', 'Portal ' + rel(p.fetchedAt));
      setText('pcSub', 'Letzte Daten vom PC: ' + dateFmt.format(new Date(p.fetchedAt)) + ' (' + rel(p.fetchedAt) + ')');
    } else {
      pill.dataset.s = 'off';
      setText('syncText', account.state === 'in' ? 'PC-Sync fehlt' : 'nur manuell');
      setText('pcSub', account.state === 'in'
        ? 'Noch keine Daten. TrinkgeldSync.exe auf dem PC starten und einrichten.'
        : 'Erst mit Google anmelden, dann TrinkgeldSync.exe auf dem PC einrichten.');
    }
  }

  var lastDay = null;
  function renderLast(auto) {
    var ls = auto ? lastShift() : null;
    var nowKey = monthKey(new Date());
    var show = ls && (currentKey === ls.key || currentKey === nowKey);
    $('lastCard').hidden = !show;
    if (!show) { lastDay = null; return; }
    var r = ls.row;
    lastDay = r.date;
    setText('lastDate', dayFmt.format(dayDate(r.date)));
    setText('lastTotal', eur.format(r.total));
    setText('lastSub', 'in ' + fmtH(r.hours) + ' · davon ' + eur.format(r.tips) + ' Trinkgeld');
    setText('lastPerHour', eur0(r.perHour));
    $('lastRing').style.setProperty('--p', r.total > 0 ? Math.round(r.tips / r.total * 100) : 0);
    setText('lastPay', eur.format(r.pay));
    setText('lastOnline', eur.format(r.online));
    setText('lastCash', r.cashSet ? eur.format(r.cash) : 'fehlt');
    $('quickCash').hidden = r.cashSet;
  }

  function renderShifts(v) {
    var ul = $('shiftList');
    ul.textContent = '';
    var rows = v.rows.slice().reverse();
    rows.forEach(function (r) {
      var li = document.createElement('li');
      var dd = dayDate(r.date);
      var parts = [];
      if (r.sheet) parts.push('<span>' + C.hhmm(r.sheet.start) + '–' + C.hhmm(r.sheet.end) + '</span>');
      if (r.online) parts.push('<span class="on">online ' + eur0(r.online) + '</span>');
      if (r.cashSet) parts.push('<span class="cash">bar ' + eur0(r.cash) + '</span>');
      else if (r.minutes > 0 && !r.cashCovered) parts.push('<span class="need">Bar-TG fehlt</span>');
      li.innerHTML =
        '<div class="day"><small>' + wdFmt.format(dd) + '</small><b>' + dd.getDate() + '</b></div>' +
        '<div class="mid"><b>' + (r.minutes > 0 ? fmtH(r.hours) + ' · ' + eur0(r.pay) : 'ohne erfasste Schicht') + '</b>' +
        '<div class="tiny">' + parts.join('') + '</div></div>' +
        '<div class="sum">' + eur.format(r.total) + (r.hours > 0 ? '<span class="tiny">' + eur0(r.perHour) + '/h</span>' : '') + '</div>';
      li.addEventListener('click', function () { openSheet('sheetCash', { day: r.date }); });
      ul.appendChild(li);
    });
    if (v.cashFree) {
      var f = document.createElement('li');
      f.className = 'sep';
      f.innerHTML = '<span class="tiny muted">+ ' + eur.format(v.cashFree) + ' Bar-TG ohne Schicht-Zuordnung (frühere Einträge)</span>';
      ul.appendChild(f);
    }
    if (v.planned_list && v.planned_list.length) {
      var sep = document.createElement('li');
      sep.className = 'sep';
      sep.innerHTML = '<small>Geplant</small>';
      ul.appendChild(sep);
      v.planned_list.forEach(function (s) {
        var li = document.createElement('li');
        li.className = 'plan';
        var dd = dayDate(s.date);
        var st = s.start ? new Date(s.start) : null;
        var en = st ? new Date(st.getTime() + s.hours * 3600000) : null;
        li.innerHTML =
          '<div class="day"><small>' + wdFmt.format(dd) + '</small><b>' + dd.getDate() + '</b></div>' +
          '<div class="mid"><b>' + (st ? timeFmt.format(st) + '–' + timeFmt.format(en) : fmtH(s.hours)) + '</b>' +
          '<div class="tiny">' + fmtH(s.hours) + (s.type ? ' · ' + (s.type === 'Fix' ? 'fest' : 'flexibel') : '') + '</div></div>' +
          '<div class="sum">≈ ' + Math.round(s.totalEst) + ' €' +
          '<span class="est">' + Math.round(s.pay) + ' € Lohn + ~' + Math.round(s.tipsEst || 0) + ' € TG</span></div>';
        ul.appendChild(li);
      });
    }
    if (!ul.children.length) {
      ul.innerHTML = '<li class="sep"><span class="tiny muted">Keine Schichten in diesem Monat.</span></li>';
    }
  }

  function renderTips(month, all) {
    setText('tipSum', eur.format(all.sum));
    setText('tPaid', eur.format(all.paid));
    setText('tReady', eur.format(all.ready));
    setText('tReserved', eur.format(all.reserved));
    var st = $('tipStack');
    st.textContent = '';
    ['paid', 'ready', 'reserved'].forEach(function (k) {
      if (!all[k]) return;
      var i = document.createElement('i');
      i.className = k;
      i.style.flex = String(all[k]);
      st.appendChild(i);
    });
  }

  function describe(e) {
    var d = e.d, parts = [], title;
    switch (e.kind) {
      case 'shift':
        title = 'Schicht ' + fmtH(d.worked || 0);
        if (d.cash) parts.push(fmtSigned(d.cash, '€') + ' bar');
        if (d.online) parts.push(fmtSigned(d.online, '€') + ' online');
        if (d.planned) parts.push(fmtSigned(d.planned, 'h') + ' geplant');
        break;
      case 'online':
        title = 'Online-TG Stand ' + eur.format(e.meta.total != null ? e.meta.total : 0);
        parts.push(fmtSigned(d.online || 0, '€'));
        break;
      case 'cash':
        title = e.meta && e.meta.none ? 'Kein Bar-TG' : 'Bar-TG ' + fmtSigned(d.cash || 0, '€');
        if (e.meta && e.meta.day) parts.push('Schicht ' + dayFmt.format(dayDate(e.meta.day)));
        break;
      default:
        title = e.kind === 'import' ? 'Import / Automatik' : 'Stand angepasst';
        if (d.worked) parts.push(fmtSigned(d.worked, 'h') + ' gearbeitet');
        if (d.planned) parts.push(fmtSigned(d.planned, 'h') + ' geplant');
        if (d.online) parts.push(fmtSigned(d.online, '€') + ' online');
        if (d.cash) parts.push(fmtSigned(d.cash, '€') + ' bar');
    }
    return { title: title, detail: parts.join(' · ') };
  }

  function renderLog(list) {
    var ul = $('log');
    ul.textContent = '';
    var items = list.slice().reverse();
    var shown = logExpanded ? items : items.slice(0, LOG_PREVIEW);
    shown.forEach(function (e) {
      var info = describe(e);
      var li = document.createElement('li');
      var what = document.createElement('div');
      what.className = 'what';
      var t = document.createElement('div'); t.className = 't'; t.textContent = info.title;
      var dd = document.createElement('div'); dd.className = 'd';
      dd.textContent = dateFmt.format(new Date(e.ts)) + (info.detail ? ' · ' + info.detail : '');
      what.appendChild(t); what.appendChild(dd);
      var del = document.createElement('button');
      del.className = 'del'; del.type = 'button'; del.textContent = '✕';
      del.setAttribute('aria-label', 'Eintrag löschen');
      del.addEventListener('click', function () {
        if (confirm('Eintrag „' + info.title + '“ löschen?')) {
          removeEntry(e.id);
          render();
          toast('Eintrag gelöscht');
        }
      });
      li.appendChild(what); li.appendChild(del);
      ul.appendChild(li);
    });
    $('logEmpty').hidden = list.length > 0;
    $('toggleLog').hidden = items.length <= LOG_PREVIEW;
    $('toggleLog').textContent = logExpanded ? 'Weniger' : 'Alle (' + items.length + ')';
  }

  var toastTimer;
  function toast(msg, undoEntry) {
    var el = $('toast');
    el.textContent = msg;
    if (undoEntry) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'Rückgängig';
      b.addEventListener('click', function () {
        removeEntry(undoEntry.id);
        render();
        toast('Rückgängig gemacht');
      });
      el.appendChild(b);
    }
    if (!storageOk) el.textContent += ' (Speichern im Browser fehlgeschlagen!)';
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, undoEntry ? 4500 : 2200);
  }

  /* ---------- Bar-TG speichern ---------- */

  function saveCash(day, amount, none) {
    var key = day ? day.slice(0, 7) : currentKey;
    var meta = day ? { day: day } : {};
    if (none) meta.none = true;
    var e = addEntry('cash', none ? {} : { cash: C.r2(amount) }, meta, key, !!none);
    render();
    toast(none ? 'Ohne Bar-TG gespeichert' : 'Bar-TG ' + fmtSigned(amount, '€') + (day ? ' · ' + dayFmt.format(dayDate(day)) : ''), e);
    return e;
  }

  $('quickCash').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var v = C.parseNum(this.elements.cash.value);
    if (!v) { toast('Betrag eingeben – oder „kein Bar-TG“'); return; }
    saveCash(lastDay, v);
    this.reset();
  });
  $('noCash').addEventListener('click', function () { if (lastDay) saveCash(lastDay, 0, true); });

  /* ---------- Sheets ---------- */

  function field(form, name) { return form.elements[name]; }
  function val(form, name) {
    var v = field(form, name).value;
    return HOUR_FIELDS[name] ? C.parseHours(v) : C.parseNum(v);
  }
  function badHours(form) {
    return Object.keys(HOUR_FIELDS).some(function (n) {
      var el = form.elements[n];
      return el && el.value.trim() !== '' && C.parseHours(el.value) == null;
    });
  }

  function fillDays(select, preset) {
    select.textContent = '';
    var v = usePortal(currentKey) ? viewOf(currentKey) : null;
    var rows = v ? v.rows.filter(function (r) { return r.minutes > 0; }).reverse() : [];
    var open = rows.find(function (r) { return !r.cashSet && !r.cashCovered; });
    if (!rows.length && lastDay && lastDay.slice(0, 7) !== currentKey) {
      rows = [{ date: lastDay, hours: (lastShift() || { row: { hours: 0 } }).row.hours, cashSet: false }];
    }
    rows.forEach(function (r) {
      var o = document.createElement('option');
      o.value = r.date;
      o.textContent = dayFmt.format(dayDate(r.date)) + ' · ' + fmtH(r.hours) + (r.cashSet ? ' · bar ' + eur0(r.cash) : '');
      select.appendChild(o);
    });
    var o2 = document.createElement('option');
    o2.value = '';
    o2.textContent = 'ohne Schicht';
    select.appendChild(o2);
    select.value = preset || (open || rows[0] || { date: '' }).date;
    $('dayField').hidden = !portal();
  }

  function prefill(dialog, opts) {
    var form = dialog.querySelector('form');
    var t = C.totals(entries());
    form.reset();
    switch (form.dataset.action) {
      case 'cash':
        fillDays(field(form, 'day'), opts && opts.day);
        break;
      case 'shift':
        field(form, 'onlineTotal').placeholder = 'bisher ' + inputVal(t.online || 0);
        field(form, 'fromPlan').checked = t.planned > 0;
        field(form, 'fromPlan').disabled = t.planned <= 0;
        break;
      case 'online':
        field(form, 'onlineTotal').value = inputVal(t.online);
        field(form, 'onlineTotal').placeholder = '0';
        break;
      case 'state':
        ['worked', 'planned', 'online', 'cash'].forEach(function (f) {
          field(form, f).value = HOUR_FIELDS[f] ? (t[f] ? C.fmtHM(t[f]) : '') : inputVal(t[f]);
          field(form, f).placeholder = '0';
        });
        break;
      case 'settings': {
        var tx = store.settings.tax || {};
        field(form, 'wage').value = inputVal(store.settings.wage);
        field(form, 'startDate').value = tx.startDate || '';
        field(form, 'kvZusatz').value = inputVal(tx.kvZusatz != null ? tx.kvZusatz : 3.5);
        field(form, 'church').checked = tx.church !== false;
        field(form, 'pvChildless').checked = !!tx.pvChildless;
        break;
      }
      case 'slip': {
        var sl = (store.settings.payslips || {})[currentKey];
        var v = usePortal(currentKey) ? viewOf(currentKey) : null;
        setText('slipMonth', monthShort.format(new Date(currentKey + '-15T12:00:00')));
        field(form, 'gross').value = sl ? inputVal(sl.gross) : '';
        field(form, 'net').value = sl ? inputVal(sl.net) : '';
        field(form, 'gross').placeholder = v ? inputVal(v.gross) : '';
        setText('slipHint', v ? 'Berechnet: ' + eur.format(v.gross) + ' brutto → ' +
          eur.format((v.payroll.slip ? v.payroll.calc : v.payroll).net) + ' netto' : '');
        break;
      }
    }
    updateHints(form);
  }

  function updateHints(form) {
    var t = C.totals(entries());
    form.querySelectorAll('[data-hint]').forEach(function (h) {
      var k = h.dataset.hint;
      if (k === 'onlineTotal') {
        var v = val(form, 'onlineTotal');
        if (v == null) { h.textContent = 'Bisher ' + eur.format(t.online) + ' online.'; return; }
        var diff = C.r2(v - t.online);
        h.innerHTML = '';
        h.append('Bisher ' + eur.format(t.online) + ' → ');
        var b = document.createElement('b'); b.textContent = fmtSigned(diff, '€');
        h.append(b, ' neues Online-TG');
      } else if (k === 'cashTotal') {
        var c = val(form, 'cash') || 0;
        var day = form.elements.day && form.elements.day.value;
        var base = t.cash;
        if (day && usePortal(day.slice(0, 7))) {
          var r = viewOf(day.slice(0, 7)).rows.find(function (x) { return x.date === day; });
          base = r ? r.cash : 0;
          h.textContent = 'Bar-TG dieser Schicht danach: ' + eur.format(base + c);
        } else {
          h.textContent = 'Bar gesamt danach: ' + eur.format(base + c);
        }
      } else if (k.indexOf('hm:') === 0) {
        var el = form.elements[k.slice(3)];
        var raw = el.value.trim();
        var hv = C.parseHours(raw);
        h.className = 'hint' + (raw && hv == null ? ' bad' : '');
        h.textContent = !raw ? 'Stunden:Minuten, z. B. 6:30 oder 6,30'
          : (hv == null ? 'Ungültig – bitte Std:Min, z. B. 6:30' : '= ' + fmtH(hv));
      } else if (k === 'planned') {
        h.textContent = t.planned > 0 ? '(noch ' + fmtH(t.planned) + ')' : '(keine geplant)';
      }
    });
  }

  function openSheet(id, opts) {
    var dlg = $(id);
    prefill(dlg, opts);
    dlg.showModal();
    var first = dlg.querySelector('input:not([type=checkbox])');
    if (first && id !== 'sheetSettings') {
      setTimeout(function () { first.focus(); if (first.select) first.select(); }, 60);
    }
  }

  function handleSubmit(form) {
    var list = entries();
    var e;
    if (badHours(form)) { toast('Stunden bitte als Std:Min, z. B. 6:30'); return false; }
    switch (form.dataset.action) {
      case 'cash': {
        var c = val(form, 'cash');
        if (!c) { toast('Bitte Betrag eingeben'); return false; }
        var day = portal() ? field(form, 'day').value : '';
        saveCash(day, c);
        return true;
      }
      case 'shift': {
        var hours = val(form, 'hours');
        var cash = val(form, 'cash');
        var onlineTotal = val(form, 'onlineTotal');
        if (!hours && !cash && onlineTotal == null) { toast('Bitte Stunden oder Trinkgeld eingeben'); return false; }
        if (hours != null && hours < 0) { toast('Stunden dürfen nicht negativ sein'); return false; }
        var d = C.shiftDelta(list, { hours: hours, cash: cash, onlineTotal: onlineTotal, fromPlan: field(form, 'fromPlan').checked });
        e = addEntry(hours ? 'shift' : 'state', d, onlineTotal != null ? { onlineTotal: onlineTotal } : {});
        toast(e ? 'Schicht gespeichert' : 'Keine Änderung', e);
        break;
      }
      case 'slip': {
        var g = val(form, 'gross'), n = val(form, 'net');
        var slips = Object.assign({}, store.settings.payslips || {});
        if (g == null && n == null) {
          delete slips[currentKey];
        } else {
          if (!(g > 0) || n == null || n < 0 || n > g) { toast('Brutto und Auszahlung prüfen'); return false; }
          slips[currentKey] = { gross: C.r2(g), net: C.r2(n) };
        }
        store.settings.payslips = slips;
        save();
        if (remote) remote.saveSettings(store.settings);
        toast(slips[currentKey] ? 'Abrechnung gespeichert' : 'Abrechnung entfernt – wird wieder berechnet');
        break;
      }
      case 'online': {
        var total = val(form, 'onlineTotal');
        if (total == null) { toast('Bitte Gesamtstand eingeben'); return false; }
        e = addEntry('online', C.deltaToTarget(list, { online: total }), { total: total });
        toast(e ? 'Online-TG aktualisiert' : 'Keine Änderung', e);
        break;
      }
      case 'state': {
        var target = {};
        ['worked', 'planned', 'online', 'cash'].forEach(function (f) {
          var v = val(form, f);
          target[f] = v == null ? 0 : v;
        });
        if (target.worked < 0 || target.planned < 0) { toast('Stunden dürfen nicht negativ sein'); return false; }
        e = addEntry('state', C.deltaToTarget(list, target));
        toast(e ? 'Stand übernommen' : 'Keine Änderung', e);
        break;
      }
      case 'settings': {
        var w = val(form, 'wage');
        var kz = val(form, 'kvZusatz');
        if (w == null || w < 0) { toast('Ungültiger Stundenlohn'); return false; }
        if (kz != null && (kz < 0 || kz > 10)) { toast('KV-Zusatzbeitrag bitte in %, z. B. 3,5'); return false; }
        store.settings.wage = C.r2(w);
        store.settings.tax = {
          startDate: field(form, 'startDate').value || '',
          kvZusatz: kz == null ? 3.5 : C.r2(kz),
          church: field(form, 'church').checked,
          pvChildless: field(form, 'pvChildless').checked
        };
        save();
        if (remote) remote.saveSettings(store.settings);
        toast('Einstellungen gespeichert');
        break;
      }
    }
    render();
    return true;
  }

  $('slipBtn').addEventListener('click', function () { openSheet('sheetSlip'); });

  document.querySelectorAll('[data-open]').forEach(function (b) {
    b.addEventListener('click', function () { openSheet(b.dataset.open); });
  });

  document.querySelectorAll('dialog.sheet').forEach(function (dlg) {
    var form = dlg.querySelector('form');
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (handleSubmit(form)) dlg.close();
    });
    form.addEventListener('input', function () { updateHints(form); });
    form.addEventListener('change', function () { updateHints(form); });
    dlg.querySelectorAll('[data-close]').forEach(function (b) {
      b.addEventListener('click', function () { dlg.close(); });
    });
    dlg.addEventListener('click', function (ev) { if (ev.target === dlg) dlg.close(); });
  });

  document.querySelectorAll('.chips').forEach(function (group) {
    group.addEventListener('click', function (ev) {
      var b = ev.target.closest('button');
      if (!b || !b.value && b.value !== '0') return;
      if (b.id === 'noCash') return;
      var form = group.closest('form');
      var input = field(form, group.dataset.target);
      var v = Number(b.value);
      if (group.dataset.mode === 'add' && v !== 0) {
        input.value = inputVal(C.r2((C.parseNum(input.value) || 0) + v));
      } else {
        input.value = v ? (HOUR_FIELDS[group.dataset.target] ? C.fmtHM(v) : inputVal(v)) : '';
      }
      updateHints(form);
    });
  });

  $('prevMonth').addEventListener('click', function () { currentKey = shiftMonth(currentKey, -1); logExpanded = false; render(); });
  $('nextMonth').addEventListener('click', function () { currentKey = shiftMonth(currentKey, 1); logExpanded = false; render(); });
  $('toggleLog').addEventListener('click', function () { logExpanded = !logExpanded; render(); });
  $('syncPill').addEventListener('click', function () { openSheet('sheetSettings'); });
  $('manualBtn').addEventListener('click', function () { $('sheetSettings').close(); openSheet('sheetState'); });

  /* ---------- Analyse-Tab ---------- */

  var activeTab = 'overview';
  function setTab(t) {
    activeTab = t;
    document.querySelectorAll('#tabs [data-tab]').forEach(function (b) {
      b.setAttribute('aria-selected', String(b.dataset.tab === t));
    });
    $('viewOverview').hidden = t !== 'overview';
    $('viewAnalysis').hidden = t !== 'analysis';
    $('prevMonth').style.visibility = $('nextMonth').style.visibility = t === 'overview' ? '' : 'hidden';
    $('actionsAuto').style.display = t === 'overview' ? '' : 'none';
    if (t === 'analysis') { setText('monthLabel', 'Analyse'); renderAnalysis(); } else render();
    window.scrollTo(0, 0);
  }
  document.querySelectorAll('#tabs [data-tab]').forEach(function (b) {
    b.addEventListener('click', function () { setTab(b.dataset.tab); });
  });

  // Tooltip für Diagramme (Maus & Antippen)
  var tipEl = $('ctip');
  function showTip(ev, html) {
    tipEl.innerHTML = html;
    tipEl.hidden = false;
    var x = (ev.touches ? ev.touches[0].clientX : ev.clientX), y = (ev.touches ? ev.touches[0].clientY : ev.clientY);
    var w = tipEl.offsetWidth, h = tipEl.offsetHeight;
    tipEl.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2)) + 'px';
    tipEl.style.top = Math.max(8, y - h - 14) + 'px';
  }
  function hideTip() { tipEl.hidden = true; }
  document.addEventListener('scroll', hideTip, { passive: true });

  /**
   * Balkendiagramm (eine Datenreihe). items: [{ label, value, n, tip }]
   * Beschriftet wird nur der höchste Balken; Details per Tooltip.
   */
  function barChart(el, items, fmt) {
    el.textContent = '';
    var max = 0, top = -1;
    items.forEach(function (it, i) { if (it.value > max) { max = it.value; top = i; } });
    items.forEach(function (it, i) {
      var col = document.createElement('div');
      col.className = 'col';
      var bar = document.createElement('div');
      bar.className = 'bar' + (it.value == null ? ' empty' : '') + (i === top && max > 0 ? ' top' : '');
      bar.style.height = (it.value == null || max <= 0 ? 2 : Math.max(2, it.value / max * 100)) + '%';
      if (i === top && max > 0) {
        var v = document.createElement('div');
        v.className = 'val';
        v.textContent = fmt(it.value);
        v.style.bottom = bar.style.height;
        col.appendChild(v);
      }
      col.appendChild(bar);
      var lab = document.createElement('div'); lab.className = 'lab'; lab.textContent = it.label;
      col.appendChild(lab);
      if (it.n != null) { var n = document.createElement('div'); n.className = 'n'; n.textContent = it.n ? it.n + '×' : ''; col.appendChild(n); }
      var html = it.tip || ('<b>' + it.label + '</b>: ' + (it.value == null ? 'keine Daten' : fmt(it.value)));
      col.addEventListener('mousemove', function (ev) { showTip(ev, html); });
      col.addEventListener('mouseleave', hideTip);
      col.addEventListener('touchstart', function (ev) { showTip(ev, html); }, { passive: true });
      el.appendChild(col);
    });
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', items.map(function (it) { return it.label + ' ' + (it.value == null ? '–' : fmt(it.value)); }).join(', '));
  }

  function groupTip(label, g) {
    return '<b>' + label + '</b><br>' + g.n + ' Schicht' + (g.n === 1 ? '' : 'en') + ' · ' + fmtH(g.hours) +
      '<br>TG ' + eur.format(g.tips) + ' → <b>' + eur.format(g.tipPerHour) + '/h</b><br>gesamt ' + eur.format(g.totalPerHour) + '/h';
  }

  function renderAnalysis() {
    var all = shiftsAll();
    var hours = 0, km = 0, tips = 0, total = 0, kmKnown = 0, noCash = 0;
    all.forEach(function (x) {
      hours += x.hours; tips += x.tips; total += x.total;
      if (x.km) { km += x.km; kmKnown++; }
      if (!x.cashKnown) noCash++;
    });
    setText('anN', String(all.length));
    setText('anHours', fmtH(C.rH(hours)));
    setText('anLen', all.length ? fmtH(C.rH(hours / all.length)) : '–');
    setText('anTph', eur.format(hours ? tips / hours : 0));
    setText('anEph', eur.format(hours ? total / hours : 0));
    setText('anKm', kmKnown ? num.format(km) : '–');
    setText('anRange', all.length ? dayFmt.format(dayDate(all[0].date)) + ' – ' + dayFmt.format(dayDate(all[all.length - 1].date)) : '');
    var notes = [];
    if (all.length < 10) notes.push('Noch wenige Schichten – die Muster werden mit jeder Schicht verlässlicher.');
    if (noCash) notes.push(noCash + ' Schicht' + (noCash === 1 ? '' : 'en') + ' ohne eingetragenes Bar-TG (zählen nur mit Online-TG).');
    setText('anNote', notes.join(' '));

    // Wochentage
    var gw = C.groupShifts(all, function (x) { return x.weekdayIdx; });
    var WD = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
    barChart($('chWeekday'), WD.map(function (w, i) {
      var g = gw[i];
      return { label: w, value: g ? g.tipPerHour : null, n: g ? g.n : 0, tip: g ? groupTip(w, g) : '<b>' + w + '</b>: noch keine Schicht' };
    }), function (v) { return eur.format(v); });

    // Schichtbeginn in Blöcken
    var BL = [[0, 12, 'vor 12'], [12, 14, '12–14'], [14, 16, '14–16'], [16, 18, '16–18'], [18, 24, 'ab 18']];
    var gs = C.groupShifts(all, function (x) {
      if (x.startHour == null) return null;
      for (var i = 0; i < BL.length; i++) if (x.startHour >= BL[i][0] && x.startHour < BL[i][1]) return i;
      return null;
    });
    barChart($('chStart'), BL.map(function (b, i) {
      var g = gs[i];
      return { label: b[2], value: g ? g.tipPerHour : null, n: g ? g.n : 0, tip: g ? groupTip('Beginn ' + b[2] + ' Uhr', g) : '<b>' + b[2] + '</b>: noch keine Schicht' };
    }), function (v) { return eur.format(v); });

    // Uhrzeiten: gearbeitete Stunden je Uhrzeit (aus Start/Ende)
    var clock = {};
    all.forEach(function (x) {
      if (!x.startIso || !x.endIso) return;
      var a = new Date(x.startIso).getTime(), b = new Date(x.endIso).getTime();
      for (var t = a; t < b; t += 15 * 60000) {
        var hh = new Date(t).getHours();
        clock[hh] = (clock[hh] || 0) + Math.min(15, (b - t) / 60000) / 60;
      }
    });
    var hs = Object.keys(clock).map(Number);
    var h0 = hs.length ? Math.min.apply(null, hs.concat([10])) : 10, h1 = hs.length ? Math.max.apply(null, hs.concat([22])) : 22;
    var items = [];
    for (var hh = h0; hh <= h1; hh++) {
      items.push({ label: hh % 2 === 0 ? String(hh) : '', value: clock[hh] ? C.rH(clock[hh]) : null,
        tip: '<b>' + hh + ':00–' + (hh + 1) + ':00</b><br>' + (clock[hh] ? fmtH(C.rH(clock[hh])) + ' gearbeitet' : 'nie gearbeitet') });
    }
    barChart($('chClock'), items, function (v) { return fmtH(v); });

    // Verlauf je Schicht
    barChart($('chTimeline'), all.slice(-30).map(function (x) {
      return { label: String(dayDate(x.date).getDate()), value: x.tipPerHour,
        tip: '<b>' + x.weekday + ' ' + dayFmt.format(dayDate(x.date)) + '</b>' + (x.start ? ' · ' + x.start + '–' + x.end : '') +
          '<br>' + fmtH(x.hours) + ' · TG ' + eur.format(x.tips) + ' (online ' + eur0(x.tipOnline) + ', bar ' + (x.cashKnown ? eur0(x.tipCash) : '?') + ')' +
          '<br><b>' + eur.format(x.tipPerHour) + '/h TG</b> · ' + eur.format(x.totalPerHour) + '/h gesamt' +
          (x.trips != null ? '<br>' + x.trips + ' Fahrten' + (x.km ? ' · ' + x.km + ' km' : '') : '') };
    }), function (v) { return eur.format(v); });

    // Tabelle
    var cols = [['Datum', function (x) { return x.weekday + ' ' + dayFmt.format(dayDate(x.date)).replace(/^\w+\.,?\s*/, ''); }],
      ['Zeit', function (x) { return x.start ? x.start + '–' + x.end : '–'; }],
      ['Std.', function (x) { return C.fmtHM(x.hours); }],
      ['Fahrten', function (x) { return x.trips != null ? x.trips : '–'; }],
      ['km', function (x) { return x.km || '–'; }],
      ['Online', function (x) { return eur0(x.tipOnline); }],
      ['Bar', function (x) { return x.cashKnown ? eur0(x.tipCash) : '?'; }],
      ['TG/h', function (x) { return eur.format(x.tipPerHour); }],
      ['Gesamt', function (x) { return eur.format(x.total); }]];
    var tb = $('anTable');
    tb.innerHTML = '<thead><tr>' + cols.map(function (c) { return '<th>' + c[0] + '</th>'; }).join('') + '</tr></thead><tbody>' +
      all.slice().reverse().map(function (x) {
        return '<tr>' + cols.map(function (c) { return '<td>' + c[1](x) + '</td>'; }).join('') + '</tr>';
      }).join('') + '</tbody>';
  }

  /* ---------- Export für KI ---------- */

  function download(name, text, type) {
    var blob = new Blob([text], { type: type });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  var COL_HELP = 'date=Datum, weekday=Wochentag, start/end=tatsächlicher Beginn/Ende (Tageskontrollblatt), ' +
    'plannedStart/plannedMinutes/shiftType=Schichtplan (Fix=fest, Flex=flexibel), workMinutes=bezahlte Arbeitszeit, ' +
    'driveMinutes=Lenkzeit, otherMinutes=sonstige Arbeitszeit (Laden, Übergabe), pauseMinutes=Pausen, trips=Fahrtabschnitte, km=gefahrene km (leer=unbekannt), ' +
    'pay=Lohn €, tipOnline=Online-Trinkgeld €, tipCash=Bar-Trinkgeld € (cashKnown=false: nicht eingetragen), tips=TG gesamt €, ' +
    'total=Lohn+TG €, tipPerHour/totalPerHour=€ pro Arbeitsstunde';

  function exportPayload() {
    var all = shiftsAll();
    return {
      beschreibung: 'Schichten als Lieferfahrer (Getränkelieferdienst). Ziel: herausfinden, an welchen Tagen/Uhrzeiten/Schichtlängen das meiste Trinkgeld pro Stunde verdient wird.',
      stundenlohn: store.settings.wage,
      exportiertAm: new Date().toISOString(),
      spalten: COL_HELP,
      trinkgeldStatus: C.tipStatus(portal()),
      geplant: (portal() && portal().shifts || []).filter(function (x) { return x.date >= today(); })
        .map(function (x) { return { date: x.date, start: C.hhmm(x.start), minutes: x.minutes, type: x.type }; }),
      schichten: all
    };
  }
  $('exCsv').addEventListener('click', function () {
    download('schichten-' + today() + '.csv', C.toCSV(shiftsAll()), 'text/csv;charset=utf-8');
  });
  $('exJson').addEventListener('click', function () {
    download('schichten-' + today() + '.json', JSON.stringify(exportPayload(), null, 2), 'application/json');
  });
  $('exAi').addEventListener('click', function () {
    var pl = exportPayload();
    var text = 'Analysiere meine Schichten als Lieferfahrer. Wann (Wochentag, Uhrzeit, Schichtlänge, fest/flexibel) verdiene ich das meiste Trinkgeld pro Stunde? ' +
      'Welche Schichten sollte ich bevorzugt nehmen? Achte auf die geringe Datenmenge und nenne Unsicherheiten.\n\n' +
      'Stundenlohn: ' + pl.stundenlohn + ' €\nSpalten: ' + COL_HELP + '\n\n' +
      'Geplante Schichten: ' + pl.geplant.map(function (g) { return g.date + ' ' + g.start + ' (' + g.minutes + ' min, ' + g.type + ')'; }).join('; ') +
      '\n\nCSV:\n' + C.toCSV(pl.schichten);
    var done = function () { toast('Kopiert – jetzt in Claude einfügen'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { download('schichten-ki-' + today() + '.txt', text, 'text/plain;charset=utf-8'); });
    } else {
      download('schichten-ki-' + today() + '.txt', text, 'text/plain;charset=utf-8');
    }
  });

  /* ---------- Export / Import / Automatik ---------- */

  $('exportBtn').addEventListener('click', function () {
    var blob = new Blob([JSON.stringify(store, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'trinkgeld-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  });

  $('importBtn').addEventListener('click', function () { $('importFile').click(); });
  $('importFile').addEventListener('change', function () {
    var file = this.files && this.files[0];
    this.value = '';
    if (!file) return;
    file.text().then(function (txt) {
      var data = JSON.parse(txt);
      var msg = importData(data);
      $('sheetSettings').close();
      render();
      toast(msg);
    }).catch(function () { toast('Datei konnte nicht gelesen werden'); });
  });

  function importData(data) {
    if (data && data.months && typeof data.months === 'object') {
      if (!confirm('Alle aktuellen Daten durch den Import ersetzen?')) return 'Import abgebrochen';
      var owner = store.owner || null;
      var keepPortal = store.portal;
      store = Object.assign(defaultStore(), data);
      store.settings = Object.assign(defaultStore().settings, data.settings || {});
      store.owner = owner;
      store.portal = keepPortal;
      save();
      if (remote) remote.replaceAll(store);
      return 'Daten importiert';
    }
    var snaps = Array.isArray(data) ? data : [data];
    var n = 0;
    snaps.forEach(function (s) { if (applySnapshot(s)) n++; });
    return n ? n + ' Stand/Stände übernommen' : 'Keine Änderungen im Import';
  }

  function applySnapshot(s) {
    if (!s || typeof s !== 'object') return null;
    var key = /^\d{4}-\d{2}$/.test(s.month || '') ? s.month : currentKey;
    var target = {
      worked: C.parseHours(s.worked != null ? s.worked : s.workedHours, true),
      planned: C.parseHours(s.planned != null ? s.planned : s.plannedHours, true),
      online: C.parseNum(s.online != null ? s.online : s.onlineTips),
      cash: C.parseNum(s.cash != null ? s.cash : s.cashTips)
    };
    return addEntry('import', C.deltaToTarget(entries(key), target), { source: s.source || 'import' }, key);
  }

  window.TGTracker = {
    applySnapshot: function (s) { var e = applySnapshot(s); render(); return !!e; },
    summary: function (key) { return usePortal(key || currentKey) ? viewOf(key || currentKey) : C.summary(entries(key), store.settings); },
    exportData: function () { return JSON.parse(JSON.stringify(store)); },

    /* --- Schnittstelle für sync.js (Google/Firebase) --- */
    getLocal: function () { return store; },
    setRemote: function (r) { remote = r; },
    setAuthApi: function (a) { authApi = a; },
    setFromCloud: function (data, owner) {
      store.settings = Object.assign(defaultStore().settings, data.settings || {});
      store.months = data.months || {};
      if (data.portal !== undefined) store.portal = data.portal || null;
      store.owner = owner;
      save();
      render();
    },
    clearLocal: function () {
      store = defaultStore();
      save();
      render();
    },
    setAccount: setAccount,
    toast: toast
  };

  $('resetMonth').addEventListener('click', function () {
    if (!confirm('Alle eigenen Einträge für ' + $('monthLabel').textContent + ' löschen? (Portal-Daten bleiben)')) return;
    delete store.months[currentKey];
    save();
    if (remote) remote.resetMonth(currentKey);
    $('sheetSettings').close();
    render();
    toast('Monat geleert');
  });

  /* ---------- Konto-Anzeige ---------- */

  var account = { state: 'loading' };

  function setAccount(a) {
    account = Object.assign({}, a);
    var st = account.state;
    var btn = $('accountBtn');
    btn.dataset.state = st;
    btn.dataset.sync = st === 'in' ? (account.pending ? 'pending' : 'ok') : '';
    var initial = account.name || account.email || '';
    $('accountIco').textContent = st === 'in' && initial ? initial.trim().charAt(0).toUpperCase() : '☁';

    var title, sub, foot;
    switch (st) {
      case 'in':
        title = account.email || account.name || 'Angemeldet';
        sub = account.pending ? 'Änderungen werden hochgeladen …' : (account.offline ? 'Offline – wird später synchronisiert' : 'Synchronisiert ✓');
        foot = '☁ Gespeichert im Google-Konto ' + (account.email || '') + (account.pending ? ' · lädt hoch …' : '');
        break;
      case 'out':
        title = 'Nicht angemeldet';
        sub = 'Mit Google anmelden, um Handy, PC und PC-Sync zu verbinden.';
        foot = 'Nur auf diesem Gerät gespeichert. Mit Google anmelden (☁ oben) für Sync.';
        break;
      case 'error':
        title = account.email || 'Sync-Fehler';
        sub = account.message || 'Synchronisierung fehlgeschlagen.';
        foot = '⚠ ' + sub;
        break;
      case 'unavailable':
        title = 'Sync nicht verfügbar';
        sub = account.message || 'Offline oder Seite lokal als Datei geöffnet.';
        foot = 'Nur auf diesem Gerät gespeichert (' + sub + ')';
        break;
      default:
        title = 'Verbinde …';
        sub = '';
        foot = 'Daten bleiben lokal auf diesem Gerät gespeichert.';
    }
    $('accTitle').textContent = title;
    $('accSub').textContent = sub;
    $('accountBox').dataset.state = st;
    $('footNote').textContent = foot;
    $('logoutBtn').hidden = !(st === 'in' || (st === 'error' && account.signedIn));
    document.querySelectorAll('[data-login]').forEach(function (b) {
      b.hidden = !(st === 'out') || !authApi;
    });
    renderSyncPill();
  }

  document.querySelectorAll('[data-login]').forEach(function (b) {
    b.addEventListener('click', function () {
      if (!authApi) return;
      b.disabled = true;
      authApi.login().catch(function (err) {
        toast(err && err.userMessage ? err.userMessage : 'Anmeldung fehlgeschlagen');
      }).then(function () { b.disabled = false; });
    });
  });
  $('logoutBtn').addEventListener('click', function () {
    if (!authApi) return;
    if (!confirm('Abmelden? Deine Daten bleiben im Google-Konto gespeichert und werden von diesem Gerät entfernt.')) return;
    authApi.logout().then(function () { $('sheetSettings').close(); toast('Abgemeldet'); });
  });
  $('accountBtn').addEventListener('click', function () { openSheet('sheetSettings'); });

  setTimeout(function () {
    if (account.state === 'loading' && !authApi) setAccount({ state: 'unavailable' });
  }, 8000);
  // "vor X Min." aktuell halten
  setInterval(function () { if (!document.querySelector('dialog[open]')) render(); }, 60000);

  if (location.protocol === 'file:') account = { state: 'unavailable', message: 'Seite lokal als Datei geöffnet' };
  setAccount(account);
  render();
})();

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

  function viewOf(key) {
    return C.portalMonth(portal(), entries(key), key, store.settings, today());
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
    var d = new Date(currentKey + '-01T12:00:00');
    var nowKey = monthKey(new Date());
    setText('monthLabel', monthFmt.format(d));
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
    setText('payNowHint', fmtH(s.worked) + ' × ' + eur0(store.settings.wage) +
      (store.settings.deductionPct ? ' − ' + num.format(store.settings.deductionPct) + ' %' : ''));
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
    setText('projHint', s.worked > 0
      ? 'Ø ' + eur.format(s.tipPerHour) + '/h auch für die geplanten ' + fmtH(plannedH)
      : 'noch keine Stunden für Ø');
    $('forecastCard').hidden = !(plannedH > 0 || isNow);

    renderLast(auto);
    if (auto) {
      renderShifts(s);
      renderTips(s.status, C.tipStatus(p));
    }
    renderLog(entries());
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
          '<div class="sum">≈ ' + eur0(s.hours * store.settings.wage) + '</div>';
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
      case 'settings':
        field(form, 'wage').value = inputVal(store.settings.wage);
        field(form, 'deductionPct').value = inputVal(store.settings.deductionPct) || '0';
        break;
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
        var p = val(form, 'deductionPct');
        if (w == null || w < 0) { toast('Ungültiger Stundenlohn'); return false; }
        store.settings.wage = C.r2(w);
        store.settings.deductionPct = Math.min(100, Math.max(0, C.r2(p || 0)));
        save();
        if (remote) remote.saveSettings(store.settings);
        toast('Einstellungen gespeichert');
        break;
      }
    }
    render();
    return true;
  }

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

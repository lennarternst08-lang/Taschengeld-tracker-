/*
 * Rechenlogik – bewusst ohne DOM, damit sie im Browser UND in Node
 * (z. B. für die spätere lokale Automatisierung) genutzt werden kann.
 *
 * Datenmodell eines Monats: eine Liste von Einträgen. Jeder Eintrag
 * enthält nur Änderungen (Deltas). Der aktuelle Stand ist die Summe
 * aller Deltas – dadurch kann jeder Eintrag einzeln gelöscht werden.
 *
 *   { id, ts, kind, note, d: { worked, planned, online, cash } }
 */
(function (root) {
  'use strict';

  var FIELDS = ['worked', 'planned', 'online', 'cash'];

  function r2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  /* Stunden intern als Dezimalzahl, aber feiner gerundet als Geld,
     damit z. B. 3 × 0:20 exakt 1:00 ergibt. */
  function rH(n) {
    return Math.round((Number(n) || 0) * 1e6) / 1e6;
  }

  /** Stunden -> "6:30" (Stunden:Minuten) */
  function fmtHM(h) {
    var neg = h < 0;
    var m = Math.round(Math.abs(Number(h) || 0) * 60);
    return (neg ? '-' : '') + Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0');
  }

  /**
   * "6:30" -> 6.5, "6" -> 6, ":45" -> 0.75, "-1:15" -> -1.25.
   * Ohne colonOnly gilt auch "," bzw. "." als Trenner für Minuten
   * ("6,30" = 6:30), weil die iPhone-Zahlentastatur keinen Doppelpunkt hat.
   * Ungültig (z. B. Minuten >= 60) -> null.
   */
  function parseHours(v, colonOnly) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (v == null) return null;
    var s = String(v).trim().replace(/\s|std\.?|h/gi, '');
    if (s === '') return null;
    var neg = s.charAt(0) === '-';
    if (neg) s = s.slice(1);
    var m = s.match(colonOnly ? /^(\d*):(\d{1,2})$/ : /^(\d*)[:,.](\d{1,2})$/);
    var h;
    if (m) {
      var mins = Number(m[2]);
      if (mins >= 60) return null;
      h = Number(m[1] || 0) + mins / 60;
    } else if (/^\d+$/.test(s)) {
      h = Number(s);
    } else if (colonOnly) {
      h = parseNum(s); // Automatik darf Dezimalzahlen als Text liefern
      if (h == null) return null;
    } else {
      return null;
    }
    h = Math.round(h * 60) / 60; // auf ganze Minuten
    return rH(neg ? -h : h);
  }

  /** "12,50" / "12.5" / " 7 " -> Zahl, sonst null */
  function parseNum(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (v == null) return null;
    var s = String(v).trim().replace(/\s|€|h/g, '').replace(',', '.');
    if (s === '' || s === '-' || s === '.') return null;
    var n = Number(s);
    return isFinite(n) ? n : null;
  }

  function totals(entries) {
    var t = { worked: 0, planned: 0, online: 0, cash: 0 };
    (entries || []).forEach(function (e) {
      FIELDS.forEach(function (f) {
        t[f] += Number(e.d && e.d[f]) || 0;
      });
    });
    t.worked = rH(t.worked);
    t.planned = rH(t.planned);
    t.online = r2(t.online);
    t.cash = r2(t.cash);
    return t;
  }

  /**
   * Alle Kennzahlen für die Anzeige.
   * settings: { wage: 14, deductionPct: 0 }
   */
  function summary(entries, settings) {
    var t = totals(entries);
    var wage = Number(settings && settings.wage) || 0;
    var factor = 1 - (Number(settings && settings.deductionPct) || 0) / 100;

    var tips = t.online + t.cash;
    var payNow = t.worked * wage * factor;
    var tipPerHour = t.worked > 0 ? tips / t.worked : 0;
    var totalHours = t.worked + t.planned;
    var payMonth = totalHours * wage * factor;
    var projectedTips = t.worked > 0 ? tipPerHour * totalHours : tips;

    return {
      worked: t.worked,
      planned: t.planned,
      online: t.online,
      cash: t.cash,
      tips: r2(tips),
      tipPerHour: r2(tipPerHour),
      // Aktuell
      payNow: r2(payNow),                       // ohne Trinkgeld
      totalNow: r2(payNow + tips),              // mit Trinkgeld
      // Prognose Monatsende
      totalHours: rH(totalHours),
      payMonth: r2(payMonth),                   // ohne Trinkgeld
      forecastCurrentTips: r2(payMonth + tips), // mit bisherigem Trinkgeld
      projectedTips: r2(projectedTips),
      forecastProjected: r2(payMonth + projectedTips), // mit hochgerechnetem TG
      progress: totalHours > 0 ? t.worked / totalHours : 0
    };
  }

  /**
   * Erzeugt die Deltas, um vom aktuellen Stand auf einen Ziel-Stand zu
   * kommen (für "Stand eintragen", Online-Gesamtstand & Automatisierung).
   * target: beliebige Teilmenge von { worked, planned, online, cash }
   */
  function deltaToTarget(entries, target) {
    var t = totals(entries);
    var d = {};
    FIELDS.forEach(function (f) {
      if (target && target[f] != null && isFinite(target[f])) {
        var diff = (f === 'worked' || f === 'planned') ? rH(target[f] - t[f]) : r2(target[f] - t[f]);
        if (diff !== 0) d[f] = diff;
      }
    });
    return d;
  }

  /**
   * Deltas für eine Schicht. Gearbeitete Stunden werden optional von den
   * geplanten Stunden abgezogen (nie unter 0).
   * shift: { hours, cash, onlineTotal (optional, neuer Gesamtstand), fromPlan }
   */
  function shiftDelta(entries, shift) {
    var t = totals(entries);
    var d = {};
    var h = Number(shift.hours) || 0;
    if (h) d.worked = rH(h);
    if (shift.fromPlan && h > 0 && t.planned > 0) {
      d.planned = -rH(Math.min(h, t.planned));
    }
    var c = Number(shift.cash) || 0;
    if (c) d.cash = r2(c);
    if (shift.onlineTotal != null && isFinite(shift.onlineTotal)) {
      var od = r2(shift.onlineTotal - t.online);
      if (od !== 0) d.online = od;
    }
    return d;
  }

  function isEmptyDelta(d) {
    return !FIELDS.some(function (f) { return d[f]; });
  }

  /* ---------- Automatische Daten aus dem Mitarbeiterportal ----------
   * Das PC-Programm (pc-sync) legt im Google-Konto ein Objekt `portal` ab:
   *   { fetchedAt, hourlyWage,
   *     days:   [{ date:'2026-12-01', minutes:321, wage:14 }],        gearbeitet
   *     shifts: [{ date, start:'…Z', minutes:300, type:'Fix'|'Flex' }], geplant
   *     tips:   [{ date, amount, status }] } Online-TG: 'reserved'/'ready' offen,
   *             'done' schon ausgezahlt, 'paid' = Auszahlung (Sammelbetrag, nicht pro Schicht)
   * Manuell kommt nur noch Bar-Trinkgeld dazu (Einträge mit d.cash und
   * meta.day = Schichttag). Alte Einträge ohne Tag werden – wenn möglich –
   * über ihr Datum einer Schicht zugeordnet.
   */

  function ymd(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function portalHasMonth(portal, key) {
    if (!portal) return false;
    var inM = function (x) { return String(x.date).slice(0, 7) === key; };
    return (portal.days || []).some(inM) || (portal.tips || []).some(inM) || (portal.shifts || []).some(inM);
  }

  /**
   * Das Portal datiert Online-TG auf den Bestelltag. Bestellt jemand abends für
   * den nächsten Tag, steht das TG an einem Tag ohne Schicht. Solche Beträge
   * gehören zur nächsten gearbeiteten Schicht (höchstens 3 Tage später).
   */
  function tipDay(portal, date) {
    var worked = {}, lager = {};
    ((portal && portal.sheets) || []).forEach(function (x) {
      if (!Number(x.trips) && !Number(x.driveMin)) lager[x.date] = 1; // Lager: keine Fahrten, kein Online-TG
      else worked[x.date] = 1;
    });
    ((portal && portal.days) || []).forEach(function (d) { if (Number(d.minutes) > 0 && !lager[d.date]) worked[d.date] = 1; });
    if (worked[date]) return date;
    var d = new Date(date + 'T12:00:00');
    if (isNaN(d)) return date;
    for (var i = 1; i <= 3; i++) {
      d.setDate(d.getDate() + 1);
      if (worked[ymd(d)]) return ymd(d);
    }
    return date;
  }

  /** Online-TG nach Status über alle Zeiten (wie im Portal angezeigt) */
  function tipStatus(portal, key) {
    var o = { paid: 0, ready: 0, reserved: 0, sum: 0 };
    ((portal && portal.tips) || []).forEach(function (t) {
      if (key && String(t.date).slice(0, 7) !== key) return;
      if (o[t.status] != null) o[t.status] += Number(t.amount) || 0;
    });
    o.paid = r2(o.paid); o.ready = r2(o.ready); o.reserved = r2(o.reserved);
    o.sum = r2(o.paid + o.ready + o.reserved);
    return o;
  }

  /**
   * Monatsansicht aus Portal-Daten + manuellen Bar-TG-Einträgen.
   * today: 'YYYY-MM-DD' (für geplante Schichten)
   */
  function portalMonth(portal, entries, key, settings, today, avgTipPerHour) {
    var wage0 = Number(settings && settings.wage) || Number(portal && portal.hourlyWage) || 0;
    var factor = 1; // Abzüge rechnet payroll() echt aus (Brutto → Netto)
    var inM = function (date) { return String(date).slice(0, 7) === key; };

    var rows = {};
    function row(date) {
      if (!rows[date]) rows[date] = { date: date, minutes: 0, hours: 0, wage: wage0, online: 0, cash: 0, cashSet: false, onlineStatus: {} };
      return rows[date];
    }
    ((portal && portal.days) || []).forEach(function (d) {
      if (!inM(d.date)) return;
      var r = row(d.date);
      r.minutes += Number(d.minutes) || 0;
      if (Number(d.wage)) r.wage = Number(d.wage);
    });
    ((portal && portal.tips) || []).forEach(function (t) {
      if (t.status === 'paid') return; // Auszahlung (Sammelbetrag), kein verdientes TG
      var day = tipDay(portal, t.date);
      if (!inM(day)) return;
      var r = row(day);
      r.online += Number(t.amount) || 0;
      r.onlineStatus[t.status] = r2((r.onlineStatus[t.status] || 0) + (Number(t.amount) || 0));
    });

    var sheetsByDate = {}, planByDate = {};
    ((portal && portal.sheets) || []).forEach(function (x) { sheetsByDate[x.date] = x; });
    ((portal && portal.shifts) || []).forEach(function (x) { if (!planByDate[x.date]) planByDate[x.date] = x; });
    var cashFree = 0, freeUntil = '';
    (entries || []).forEach(function (e) {
      var c = Number(e.d && e.d.cash) || 0;
      var day = e.meta && e.meta.day;
      if (!day && c && (e.kind === 'cash' || e.kind === 'shift') && e.ts) {
        var guess = ymd(new Date(e.ts));
        if (rows[guess] && rows[guess].minutes > 0) day = guess;
      }
      if (day && inM(day)) {
        var r = row(day);
        r.cash += c;
        r.cashSet = true;
      } else if (c) {
        cashFree += c;
        // Ein Gesamt-Eintrag ohne Schicht deckt alle Schichten bis zu seinem Datum ab
        // (Korrekturen mit negativem Betrag nicht)
        var upto = c > 0 && e.ts ? ymd(new Date(e.ts)) : '';
        if (upto > freeUntil) freeUntil = upto;
      }
    });
    if (r2(cashFree) <= 0) freeUntil = '';

    var list = Object.keys(rows).sort().map(function (k) {
      var r = rows[k];
      r.hours = rH(r.minutes / 60);
      r.gross = r2(r.hours * r.wage * factor);
      r.online = r2(r.online);
      r.cash = r2(r.cash);
      r.tips = r2(r.online + r.cash);
      r.tipPerHour = r.hours > 0 ? r2(r.tips / r.hours) : 0;
      r.cashCovered = !r.cashSet && !!freeUntil && r.date <= freeUntil;
      r.sheet = sheetsByDate[r.date] || null;
      r.plan = planByDate[r.date] || null;
      return r;
    });

    var planned = ((portal && portal.shifts) || []).filter(function (s) {
      return inM(s.date) && (!today || s.date >= today) && !(rows[s.date] && rows[s.date].minutes > 0);
    }).map(function (s) {
      var h = rH((Number(s.minutes) || 0) / 60);
      var est = avgTipPerHour != null ? r2(h * avgTipPerHour) : null;
      return { date: s.date, start: s.start, hours: h, type: s.type, warehouse: s.warehouse,
               gross: r2(h * wage0 * factor), tipsEst: est };
    });

    // Brutto → Netto für den Monat. Liegt die echte Abrechnung vor, gilt sie.
    var gross = 0, grossPlanned = 0;
    list.forEach(function (r) { gross += r.gross; });
    planned.forEach(function (x) { grossPlanned += x.gross; });
    gross = r2(gross); grossPlanned = r2(grossPlanned);
    var st = (settings && settings.tax) || {};
    var firstDay = ((portal && portal.days) || []).reduce(function (m, d) { return !m || d.date < m ? d.date : m; }, '');
    var popt = { svDays: svDaysFor(key, st.startDate || firstDay), year: Number(key.slice(0, 4)),
                 kvZusatz: st.kvZusatz, church: st.church, pvChildless: st.pvChildless };
    var slip = settings && settings.payslips && settings.payslips[key];
    var pr = payroll(gross, popt);
    if (slip && Number(slip.gross) > 0) {
      pr = { gross: r2(slip.gross), net: r2(slip.net), deductions: r2(slip.gross - slip.net), slip: true,
             svDays: popt.svDays, calc: pr };
    }
    var prMonth = grossPlanned > 0 ? payroll(gross + grossPlanned, popt) : pr;
    var ratio = pr.gross > 0 ? pr.net / pr.gross : 1;
    var ratioM = prMonth.gross > 0 ? prMonth.net / prMonth.gross : ratio;
    list.forEach(function (r) {
      r.pay = r2(r.gross * ratio);
      r.total = r2(r.pay + r.tips);
      r.perHour = r.hours > 0 ? r2(r.total / r.hours) : 0;
    });
    planned.forEach(function (x) {
      x.pay = r2(x.gross * ratioM);
      x.totalEst = x.tipsEst != null ? r2(x.pay + x.tipsEst) : x.pay;
    });

    var worked = 0, pay = 0, online = 0, cash = cashFree, plannedHours = 0;
    list.forEach(function (r) { worked += r.hours; pay += r.pay; online += r.online; cash += r.cash; });
    planned.forEach(function (s) { plannedHours += s.hours; });
    worked = rH(worked); plannedHours = rH(plannedHours);
    pay = pr.net; // exakt wie berechnet/abgerechnet (Zeilen sind anteilig gerundet)
    var tips = r2(online + cash);
    var tipPerHour = worked > 0 ? tips / worked : 0;
    var payPlanned = r2(prMonth.net - pr.net);
    var totalHours = rH(worked + plannedHours);
    var last = null;
    for (var i = list.length - 1; i >= 0; i--) { if (list[i].minutes > 0) { last = list[i]; break; } }

    return {
      rows: list,
      planned: planned,
      last: last,
      worked: worked,
      planned_h: plannedHours,
      totalHours: totalHours,
      pay: r2(pay),
      gross: gross,
      payroll: pr,
      payrollMonth: prMonth,
      online: r2(online),
      cash: r2(cash),
      cashFree: r2(cashFree),
      tips: tips,
      total: r2(pay + tips),
      tipPerHour: r2(tipPerHour),
      perHour: worked > 0 ? r2((pay + tips) / worked) : 0,
      payMonth: r2(pay + payPlanned),
      forecastCurrentTips: r2(pay + payPlanned + tips),
      projectedTips: r2(tips + tipPerHour * plannedHours),
      forecastProjected: r2(pay + payPlanned + tips + tipPerHour * plannedHours),
      progress: totalHours > 0 ? worked / totalHours : 0,
      status: tipStatus(portal, key)
    };
  }


  /* ---------- Alle Schichten (Analyse & Export) ---------- */

  function hhmm(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  /** Alle gearbeiteten Schichten über alle Monate, mit allen Details */
  function allShifts(portal, months, settings) {
    if (!portal) return [];
    var keys = {};
    [].concat(portal.days || [], portal.tips || []).forEach(function (x) { keys[String(x.date).slice(0, 7)] = 1; });
    var out = [];
    Object.keys(keys).sort().forEach(function (k) {
      var m = months && months[k];
      portalMonth(portal, m ? m.entries : [], k, settings, null).rows.forEach(function (r) {
        if (!(r.minutes > 0)) return;
        var sh = r.sheet, pl = r.plan;
        var d = new Date(r.date + 'T12:00:00');
        var startIso = sh ? sh.start : (pl ? pl.start : null);
        out.push({
          date: r.date,
          weekday: ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'][d.getDay()],
          weekdayIdx: (d.getDay() + 6) % 7,               // Mo = 0
          start: hhmm(startIso),
          end: sh ? hhmm(sh.end) : (pl && pl.start ? hhmm(new Date(new Date(pl.start).getTime() + pl.minutes * 60000).toISOString()) : ''),
          startHour: startIso ? new Date(startIso).getHours() + new Date(startIso).getMinutes() / 60 : null,
          startIso: startIso, endIso: sh ? sh.end : null,
          plannedStart: pl ? hhmm(pl.start) : '',
          plannedMinutes: pl ? pl.minutes : null,
          shiftType: pl ? pl.type || '' : '',
          workMinutes: r.minutes,
          hours: r.hours,
          driveMinutes: sh ? sh.driveMin : null,
          otherMinutes: sh ? sh.otherMin : null,
          pauseMinutes: sh ? sh.pauseMin : null,
          trips: sh ? sh.trips : null,
          km: sh && sh.km ? sh.km : null,
          pay: r.pay,
          payGross: r.gross,
          tipOnline: r.online,
          tipCash: r.cash,
          cashKnown: r.cashSet,
          tips: r.tips,
          total: r.total,
          tipPerHour: r.tipPerHour,
          totalPerHour: r.perHour
        });
      });
    });
    return out;
  }

  /** Ø Trinkgeld pro Stunde über alle Schichten (nur Schichten mit bekanntem Bar-TG zählen voll) */
  function avgTipPerHour(shifts) {
    var t = 0, h = 0;
    (shifts || []).forEach(function (s) { t += s.tips; h += s.hours; });
    return h > 0 ? r2(t / h) : 0;
  }

  /** Gruppieren: key(s) -> { key, n, hours, tips, total, tipPerHour, totalPerHour } */
  function groupShifts(shifts, keyFn) {
    var g = {};
    (shifts || []).forEach(function (s) {
      var k = keyFn(s);
      if (k == null) return;
      if (!g[k]) g[k] = { key: k, n: 0, hours: 0, tips: 0, total: 0 };
      g[k].n++; g[k].hours += s.hours; g[k].tips += s.tips; g[k].total += s.total;
    });
    Object.keys(g).forEach(function (k) {
      var x = g[k];
      x.hours = rH(x.hours); x.tips = r2(x.tips); x.total = r2(x.total);
      x.tipPerHour = x.hours > 0 ? r2(x.tips / x.hours) : 0;
      x.totalPerHour = x.hours > 0 ? r2(x.total / x.hours) : 0;
    });
    return g;
  }

  var CSV_COLS = ['date', 'weekday', 'start', 'end', 'plannedStart', 'plannedMinutes', 'shiftType', 'workMinutes',
    'driveMinutes', 'otherMinutes', 'pauseMinutes', 'trips', 'km', 'payGross', 'pay', 'tipOnline', 'tipCash', 'cashKnown',
    'tips', 'total', 'tipPerHour', 'totalPerHour'];

  function toCSV(shifts) {
    var esc = function (v) {
      if (v == null) return '';
      var s = String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return [CSV_COLS.join(',')].concat((shifts || []).map(function (s) {
      return CSV_COLS.map(function (c) { return esc(s[c]); }).join(',');
    })).join('\n');
  }

  /* ======================================================================
   * Brutto → Netto (Midijob/Übergangsbereich, Steuerklasse I)
   * Nachgerechnet an der Entgeltabrechnung November 2026 (cent-genau):
   * Teilmonat 11 SV-Tage, 563,22 € brutto → SV 105,06 €, LSt 5,28 €, KiSt 0,44 €.
   * ==================================================================== */
  var PAYROLL_YEAR = {
    2026: { G: 603, OG: 2000, gfb: 12348 },
    2027: { G: 633, OG: 2000, gfb: 12348 }  // Steuerwerte 2027 noch wie 2026
  };

  /** Einkommensteuer-Grundtarif (§ 32a EStG, Werte 2026) */
  function estTarif(x, gfb) {
    x = Math.floor(x);
    if (x <= gfb) return 0;
    if (x <= 17799) { var y = (x - gfb) / 1e4; return Math.floor((914.51 * y + 1400) * y); }
    if (x <= 69878) { var z = (x - 17799) / 1e4; return Math.floor((173.10 * z + 2397) * z + 1034.87); }
    if (x <= 277825) return Math.floor(0.42 * x - 11135.63);
    return Math.floor(0.45 * x - 19470.38);
  }

  function floorC(x) { return Math.floor(x * 100 + 1e-6) / 100; }

  /** Jahres-Lohnsteuer StKl I aus Jahresarbeitslohn */
  function lstJahr(jahresLohn, o, yp) {
    var pv = 1.8 + (o.pvChildless ? 0.6 : 0);
    var vorsorge = Math.ceil(jahresLohn * 0.093 + jahresLohn * (7.0 + o.kvZusatz / 2 + pv) / 100);
    var zve = jahresLohn - 1230 - 36 - vorsorge;
    return estTarif(Math.max(0, zve), yp.gfb);
  }

  /**
   * payroll(brutto, { svDays:1..30, year, kvZusatz:3.5, church:true, churchPct:9, pvChildless:false })
   * → { gross, svDays, beAN, kv, rv, av, pv, sv, lst, kist, soli, tax, deductions, net }
   */
  function payroll(gross, opts) {
    var o = opts || {};
    var days = Math.min(30, Math.max(1, Number(o.svDays) || 30));
    var yp = PAYROLL_YEAR[o.year] || PAYROLL_YEAR[2026];
    var kvZ = o.kvZusatz != null ? Number(o.kvZusatz) : 3.5;
    var oo = { kvZusatz: kvZ, pvChildless: !!o.pvChildless };
    gross = r2(Number(gross) || 0);

    // Sozialversicherung: beitragspflichtige Einnahme im Übergangsbereich (Grenzen anteilig nach SV-Tagen)
    var G = yp.G * days / 30, OG = yp.OG * days / 30;
    var be;
    if (gross <= G) be = 0;
    else if (gross >= OG) be = gross;
    else be = floorC(OG / (OG - G) * (gross - G));
    var pvPct = 1.8 + (oo.pvChildless ? 0.6 : 0);
    var kv = r2(be * 0.073) + r2(be * kvZ / 2 / 100);
    var rv = r2(be * 0.093), av = r2(be * 0.013), pv = r2(be * pvPct / 100);
    var sv = r2(kv + rv + av + pv);

    // Lohnsteuer: voller Monat → Monatstabelle, Teilmonat → Tagestabelle
    var church = o.church !== false;
    var cPct = (Number(o.churchPct) || 9) / 100;
    var lst, kist, soli = 0;
    if (days >= 30) {
      var lj = lstJahr(gross * 12, oo, yp);
      lst = floorC(lj / 12);
      kist = church ? floorC(lst * cPct) : 0;
      if (lj > 20350) soli = floorC(Math.min(lj * 0.055, (lj - 20350) * 0.119) / 12);
    } else {
      var ld = floorC(lstJahr(gross / days * 360, oo, yp) / 360);
      lst = r2(ld * days);
      kist = church ? r2(floorC(ld * cPct) * days) : 0;
    }
    var tax = r2(lst + kist + soli);
    return {
      gross: gross, svDays: days, beAN: be,
      kv: r2(kv), rv: rv, av: av, pv: pv, sv: sv,
      lst: lst, kist: kist, soli: soli, tax: tax,
      deductions: r2(sv + tax), net: r2(gross - sv - tax)
    };
  }

  /** SV-Tage eines Monats: im Eintrittsmonat ab Eintritt (Monat = 30 Tage), sonst 30 */
  function svDaysFor(key, startDate) {
    if (!startDate || String(startDate).slice(0, 7) !== key) return 30;
    var d = Number(String(startDate).slice(8, 10)) || 1;
    return Math.max(1, 30 - Math.min(d, 30) + 1);
  }

  var api = {
    FIELDS: FIELDS,
    r2: r2,
    rH: rH,
    fmtHM: fmtHM,
    parseHours: parseHours,
    parseNum: parseNum,
    totals: totals,
    summary: summary,
    deltaToTarget: deltaToTarget,
    shiftDelta: shiftDelta,
    isEmptyDelta: isEmptyDelta,
    ymd: ymd,
    portalHasMonth: portalHasMonth,
    tipStatus: tipStatus,
    portalMonth: portalMonth,
    hhmm: hhmm,
    allShifts: allShifts,
    avgTipPerHour: avgTipPerHour,
    groupShifts: groupShifts,
    CSV_COLS: CSV_COLS,
    toCSV: toCSV,
    payroll: payroll,
    svDaysFor: svDaysFor
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TGCalc = api;
})(this);

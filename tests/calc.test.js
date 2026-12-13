// Ausführen: node tests/calc.test.js
const assert = require('assert');
const C = require('../calc.js');
const S = { wage: 14, deductionPct: 0 };

const e = (d) => ({ d });
let list = [];

// Start: 20 h gearbeitet, 30 h geplant, 40 € online, 10 € bar
list.push(e(C.deltaToTarget(list, { worked: 20, planned: 30, online: 40, cash: 10 })));
let s = C.summary(list, S);
assert.strictEqual(s.payNow, 280);
assert.strictEqual(s.tips, 50);
assert.strictEqual(s.totalNow, 330);
assert.strictEqual(s.tipPerHour, 2.5);
assert.strictEqual(s.totalHours, 50);
assert.strictEqual(s.payMonth, 700);
assert.strictEqual(s.forecastCurrentTips, 750);
assert.strictEqual(s.projectedTips, 125);
assert.strictEqual(s.forecastProjected, 825);

// Schicht: 6 h, 7 € bar, Online-Stand jetzt 52 € -> von Plan abziehen
list.push(e(C.shiftDelta(list, { hours: 6, cash: 7, onlineTotal: 52, fromPlan: true })));
s = C.summary(list, S);
assert.strictEqual(s.worked, 26);
assert.strictEqual(s.planned, 24);
assert.strictEqual(s.online, 52);
assert.strictEqual(s.cash, 17);
assert.strictEqual(s.totalHours, 50);

// Geplant kann nicht negativ werden
const few = [e({ planned: 2 })];
assert.deepStrictEqual(C.shiftDelta(few, { hours: 5, fromPlan: true }), { worked: 5, planned: -2 });

// Abzüge nur auf Lohn
s = C.summary([e({ worked: 10, cash: 5 })], { wage: 14, deductionPct: 10 });
assert.strictEqual(s.payNow, 126);
assert.strictEqual(s.totalNow, 131);

// Keine Stunden -> kein Ø, Hochrechnung = bisheriges TG
s = C.summary([e({ planned: 10, online: 5 })], S);
assert.strictEqual(s.tipPerHour, 0);
assert.strictEqual(s.forecastProjected, 145);

// Zahlen-Parsing
assert.strictEqual(C.parseNum('12,50'), 12.5);
assert.strictEqual(C.parseNum(' 7 € '), 7);
assert.strictEqual(C.parseNum(''), null);
assert.strictEqual(C.parseNum('abc'), null);

// Rundung bei vielen kleinen Beträgen
assert.strictEqual(C.totals([e({ cash: 0.1 }), e({ cash: 0.2 })]).cash, 0.3);

// Stunden:Minuten
assert.strictEqual(C.parseHours('6:30'), 6.5);
assert.strictEqual(C.parseHours('6,30'), 6.5);
assert.strictEqual(C.parseHours('6.45'), 6.75);
assert.strictEqual(C.parseHours('8'), 8);
assert.strictEqual(C.parseHours(':20'), C.rH(1 / 3));
assert.strictEqual(C.parseHours('-1:15'), -1.25);
assert.strictEqual(C.parseHours('6:75'), null);
assert.strictEqual(C.parseHours('abc'), null);
assert.strictEqual(C.parseHours('38.5', true), 38.5); // Automatik: Dezimal als Text
assert.strictEqual(C.parseHours('38:30', true), 38.5);
assert.strictEqual(C.fmtHM(38.5), '38:30');
assert.strictEqual(C.fmtHM(0.75), '0:45');
assert.strictEqual(C.fmtHM(0), '0:00');
// 3 × 20 Minuten = genau 1:00
const thirds = [1, 2, 3].map(() => e({ worked: C.parseHours('0:20') }));
assert.strictEqual(C.fmtHM(C.totals(thirds).worked), '1:00');
assert.strictEqual(C.summary(thirds, S).payNow, 14);

// Portal-Daten (automatisch vom PC-Programm)
const portal = {
  hourlyWage: 14,
  days: [{ date: '2026-11-30', minutes: 281, wage: 14 }, { date: '2026-12-01', minutes: 321, wage: 14 }],
  shifts: [{ date: '2026-12-07', start: '2026-12-07T16:00:00+00:00', minutes: 300 },
           { date: '2026-12-12', start: '2026-12-12T08:15:00+00:00', minutes: 420 }],
  tips: [{ date: '2026-11-30', amount: 10, status: 'reserved' }, { date: '2026-11-25', amount: 3, status: 'ready' },
         { date: '2026-12-01', amount: 9, status: 'reserved' }]
};
const dec = C.portalMonth(portal, [{ kind: 'cash', d: { cash: 6 }, meta: { day: '2026-12-01' } }], '2026-12', S, '2026-12-02');
assert.strictEqual(dec.worked, C.rH(321 / 60));
assert.strictEqual(dec.online, 9);
assert.strictEqual(dec.cash, 6);
assert.strictEqual(dec.last.date, '2026-12-01');
assert.strictEqual(dec.last.pay, 74.9);
assert.strictEqual(dec.last.total, 89.9);
assert.strictEqual(dec.planned_h, 12);
assert.strictEqual(dec.payMonth, C.r2(74.9 + 12 * 14));
assert.deepStrictEqual(C.tipStatus(portal), { paid: 0, ready: 3, reserved: 19, sum: 22 });
// Alte Bar-TG-Einträge ohne Tag: per Datum einer Schicht zugeordnet, sonst "ohne Schicht"
const nov = C.portalMonth(portal, [
  { kind: 'state', ts: '2026-11-27T10:46:00Z', d: { online: 45, cash: 46, worked: 29 } },
  { kind: 'shift', ts: '2026-11-30T19:28:00Z', d: { worked: 4.6, cash: 5, online: 10 } }
], '2026-11', S, '2026-12-02');
assert.strictEqual(nov.cash, 51);
assert.strictEqual(nov.cashFree, 46);
assert.strictEqual(nov.rows.find((r) => r.date === '2026-11-30').cash, 5);
assert.strictEqual(nov.online, 13);                  // manuelle Online-Werte werden ignoriert
assert.strictEqual(nov.planned.length, 0);
assert.strictEqual(nov.rows.find((r) => r.date === '2026-11-30').cashCovered, false); // hat eigenes Bar-TG
assert.strictEqual(nov.rows.find((r) => r.date === '2026-11-25').cashCovered, true);   // Tag mit TG, vor dem Gesamt-Eintrag
// Gesamt-Eintrag später auf Schichten verteilt: Korrektur hebt ihn auf
const nov2 = C.portalMonth(portal, [
  { kind: 'state', ts: '2026-11-27T10:46:00Z', d: { online: 45, cash: 46 } },
  { kind: 'cash', ts: '2026-12-03T10:00:00Z', d: { cash: 40 }, meta: { day: '2026-11-25' } },
  { kind: 'cash', ts: '2026-12-03T10:00:00Z', d: { cash: -46 }, meta: { fix: true } }
], '2026-11', S, '2026-12-03');
assert.strictEqual(nov2.cashFree, 0);
assert.strictEqual(nov2.cash, 40);
assert.strictEqual(nov2.rows.find((r) => r.date === '2026-11-30').cashCovered, false);
assert.ok(C.portalHasMonth(portal, '2026-11') && !C.portalHasMonth(portal, '2026-10'));

// Online-TG am Bestelltag ohne Schicht -> nächste Schicht (auch über Monatsgrenze)
const pTip = { days: [{ date: '2026-11-30', minutes: 200 }, { date: '2026-12-04', minutes: 290 }],
  tips: [{ date: '2026-12-03', amount: 11, status: 'reserved' }, { date: '2026-11-29', amount: 2, status: 'reserved' },
         { date: '2026-11-30', amount: 5, status: 'reserved' }, { date: '2026-12-20', amount: 1, status: 'reserved' }] };
const decT = C.portalMonth(pTip, [], '2026-12', S, '2026-12-04');
assert.strictEqual(decT.rows.find((r) => r.date === '2026-12-04').online, 11);
assert.strictEqual(decT.rows.find((r) => r.date === '2026-12-20').online, 1); // keine Schicht in Reichweite: bleibt
assert.ok(!decT.rows.find((r) => r.date === '2026-12-03'));
const novT = C.portalMonth(pTip, [], '2026-11', S, '2026-12-04');
assert.strictEqual(novT.rows.find((r) => r.date === '2026-11-30').online, 7);

// Auszahlung ('paid') ist kein Schicht-TG; Lager-Schicht (keine Fahrten) bekommt kein Online-TG
const pPay = { days: [{ date: '2026-12-10', minutes: 194 }, { date: '2026-12-12', minutes: 306 }],
  sheets: [{ date: '2026-12-10', trips: 0, driveMin: 0 }, { date: '2026-12-12', trips: 20, driveMin: 146 }],
  tips: [{ date: '2026-12-11', amount: 96, status: 'paid' }, { date: '2026-12-11', amount: 1, status: 'reserved' },
         { date: '2026-12-09', amount: 3, status: 'reserved' }, { date: '2026-12-05', amount: 13, status: 'done' }] };
const decP = C.portalMonth(pPay, [], '2026-12', S, '2026-12-12');
assert.strictEqual(decP.rows.find((r) => r.date === '2026-12-12').online, 4);
assert.strictEqual(decP.rows.find((r) => r.date === '2026-12-10').online, 0);
assert.deepStrictEqual(C.tipStatus(pPay), { paid: 96, ready: 0, reserved: 4, sum: 100 });

// Alle Schichten, Hochrechnung, CSV
portal.sheets = [{ date: '2026-12-01', start: '2026-12-01T15:58+01:00', end: '2026-12-01T21:27+01:00', driveMin: 199, otherMin: 123, pauseMin: 6, trips: 20, km: 0 }];
const all = C.allShifts(portal, { '2026-12': { entries: [{ kind: 'cash', d: { cash: 6 }, meta: { day: '2026-12-01' } }] } }, S);
assert.strictEqual(all.length, 2);
const d1 = all.find((x) => x.date === '2026-12-01');
assert.strictEqual(d1.weekday, 'Di');
assert.strictEqual(d1.trips, 20);
assert.strictEqual(d1.km, null);                     // 0 km = unbekannt
assert.strictEqual(d1.tips, 15);
const avg = C.avgTipPerHour(all);
assert.ok(avg > 0);
const dec2 = C.portalMonth(portal, [], '2026-12', S, '2026-12-02', 2);
assert.strictEqual(dec2.planned[0].pay, 70);
assert.strictEqual(dec2.planned[0].tipsEst, 10);
assert.strictEqual(dec2.planned[0].totalEst, 80);
const g = C.groupShifts(all, (x) => x.weekday);
assert.strictEqual(g.Di.n, 1);
const csv = C.toCSV(all).split('\n');
assert.strictEqual(csv[0].split(',')[0], 'date');
assert.strictEqual(csv.length, 3);

// Brutto → Netto: Entgeltabrechnung November 2026 (Teilmonat ab 20.11., 11 SV-Tage)
const nov26 = C.payroll(563.22, { svDays: 11, year: 2026 });
assert.deepStrictEqual([nov26.beAN, nov26.kv, nov26.rv, nov26.av, nov26.pv, nov26.sv], [489.79, 44.32, 45.55, 6.37, 8.82, 105.06]);
assert.deepStrictEqual([nov26.lst, nov26.kist, nov26.tax, nov26.net], [5.28, 0.44, 5.72, 452.44]);
assert.strictEqual(C.svDaysFor('2026-11', '2026-11-20'), 11);
assert.strictEqual(C.svDaysFor('2026-12', '2026-11-20'), 30);
assert.strictEqual(C.payroll(500, { year: 2026 }).net, 500);          // unter 603 €: keine Abzüge
assert.strictEqual(C.payroll(2500, { year: 2026 }).beAN, 2500);       // über Übergangsbereich: voll
// Monat: Netto auf die Schichten verteilt; echte Abrechnung hat Vorrang
const pNov = { days: [{ date: '2026-11-20', minutes: 2413.8 }] };
const mNov = C.portalMonth(pNov, [], '2026-11', S, '2026-12-13');
assert.strictEqual(mNov.gross, 563.22);
assert.strictEqual(mNov.pay, 452.44);
assert.strictEqual(mNov.payroll.svDays, 11);
const mSlip = C.portalMonth(pNov, [], '2026-11', { wage: 14, payslips: { '2026-11': { gross: 563.22, net: 450 } } }, '2026-12-13');
assert.strictEqual(mSlip.pay, 450);
assert.ok(mSlip.payroll.slip);

console.log('Alle Tests bestanden ✓');

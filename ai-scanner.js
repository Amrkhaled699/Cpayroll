/* PayTrack AI Document Scanner.
 * Reads documents through your own backend (backend/worker.js), matches them to PayTrack's data,
 * shows a review screen and writes into the EXISTING fields using PayTrack's own functions and formulas.
 * Nothing is written until "Confirm & Save". No API key is stored in this file or in the browser.
 */
(function () {
  'use strict';

  const SETTINGS_KEY = 'paytrack_scan_settings_v1';   // {url, code} on this device only; left out of backups
  const UNDO_KEY = 'paytrack_scan_undo_v1';
  const LEARN_KEY = 'paytrack_learned_v1';          // corrections you confirmed (included in "Everything" backups)
  const UNDO_KEYS = [LEARN_KEY, 'paytrack_tables_v1', 'paytrack_active_table_v1', 'paytrack_employees', 'paytrack_columns', 'paytrack_attendance_archive_v1',
    'paytrack_staff_directory_v1', 'paytrack_bill_calculator_v1', 'mama_nour_weaver_production_v1', 'paytrack_selected_month'];
  const TYPE_LABEL = { attendance: 'Attendance sheet', receipt: 'Receipt', invoice: 'Invoice', payroll: 'Payroll document', employee: 'Employee document',
    financial_statement: 'Financial statement', production_report: 'Production report', general_table: 'General table', unknown: 'Not identified' };
  const TARGET = { attendance: 'Daily Attendance Tracker', receipt: 'Bill Calculator', invoice: 'Bill Calculator', payroll: 'Payroll', employee: 'Employee Database',
    production_report: 'Weaver Production', financial_statement: 'No PayTrack section (view / export only)', general_table: 'No PayTrack section (view / export only)' };
  const MAX_PDF = 8 * 1024 * 1024, MAX_IMAGE = 25 * 1024 * 1024;

  /* ================= small helpers ================= */
  const $ = (s, r) => (r || document).querySelector(s);
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /* Names end up in existing pages that do not escape them, so strip markup characters before storing. */
  const clean = v => String(v == null ? '' : v).replace(/[<>"'`\\]/g, '').replace(/&/g, ' and ').replace(/\s+/g, ' ').trim().slice(0, 120);
  const digits = v => String(v == null ? '' : v).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/٫/g, '.').replace(/٬/g, ',');
  const num = v => { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const s = digits(v).replace(/,/g, '').trim(); if (!s) return null; const n = Number(s); return Number.isFinite(n) ? n : null; };
  const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const money = n => r2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const list = v => Array.isArray(v) ? v : [];
  const validDate = s => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '')); if (!m) return false; const d = new Date(+m[1], +m[2] - 1, +m[3]); return d.getMonth() === +m[2] - 1 && d.getDate() === +m[3]; };
  const toast = (m, t) => { try { showToast(esc(m), t || 'success'); } catch (_) { alert(m); } };
  const tokenise = s => digits(s).normalize('NFKD').replace(/[\u0300-\u036f\u064B-\u065F\u0670\u0640]/g, '').toLowerCase()
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

  /* ================= employees and matching ================= */
  function directory() {
    try { syncActivePaytrackTable(); } catch (_) {}
    const out = [];
    (paytrackTables.length ? paytrackTables : [{ id: activePaytrackTableId, name: 'Payroll' }]).forEach(t => {
      // the active table's live objects are `employees`; editing the table's copy would be overwritten on save
      const emps = t.id === activePaytrackTableId ? employees : list(t.employees);
      emps.forEach(e => { if (e) out.push({ id: String(e.id), name: e.name || '', emp: e, tableId: t.id, tableName: t.name }); });
    });
    return out;
  }
  const findEmp = id => directory().find(d => d.id === String(id));
  function lev(a, b) {
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[b.length];
  }
  function similarity(a, b) {
    const x = tokenise(a), y = tokenise(b);
    if (!x || !y) return 0;
    const xs = x.replace(/ /g, ''), ys = y.replace(/ /g, '');
    if (xs === ys) return 1;
    const xt = x.split(' '), yt = y.split(' '), [s, l] = xt.length <= yt.length ? [xt, yt] : [yt, xt];
    if (s.length >= 2 && s.every(t => l.includes(t))) return 0.92;
    if (s.length === 1 && s[0] === l[0]) return 0.75;                      // first name only
    return 1 - lev(xs, ys) / Math.max(xs.length, ys.length);
  }
  /* level: exact = safe to tick; likely/ambiguous = the user must confirm; none = not found */
  function matchName(name, suggested, dir) {
    const scored = dir.map(d => ({ d, s: similarity(name, d.name) })).sort((a, b) => b.s - a.s);
    const exact = scored.filter(x => x.s === 1);
    if (exact.length === 1) return { id: exact[0].d.id, level: 'exact' };
    if (exact.length > 1) return { id: '', level: 'ambiguous' };
    if (suggested) { const s = dir.filter(d => similarity(suggested, d.name) === 1); if (s.length === 1) return { id: s[0].id, level: 'likely' }; }
    if (scored[0] && scored[0].s >= 0.72) {
      if (scored[1] && scored[0].s - scored[1].s < 0.05) return { id: '', level: 'ambiguous' };
      return { id: scored[0].d.id, level: 'likely' };
    }
    return { id: '', level: 'none' };
  }
  /* ================= learning from your corrections ================= */
  const KINDS = ['names', 'columns', 'sizes', 'models', 'grades', 'customers', 'reasons'];
  function learned() {
    let o = {}; try { o = JSON.parse(localStorage.getItem(LEARN_KEY) || '{}') || {}; } catch (_) {}
    KINDS.forEach(k => { if (!o[k] || typeof o[k] !== 'object') o[k] = {}; });
    return o;
  }
  const learnedCount = () => { const o = learned(); return KINDS.reduce((a, k) => a + Object.keys(o[k]).length, 0); };
  const recall = (kind, read) => { const k = tokenise(read || ''), map = learned()[kind]; return k && Object.prototype.hasOwnProperty.call(map, k) ? map[k] : ''; };
  /* called only after a successful save, so nothing is learned from a cancelled or unfinished review */
  function learnFrom(type, dr) {
    const o = learned();
    const set = (kind, read, fixed) => { const k = tokenise(read || ''); if (k && k !== '__proto__' && fixed) o[kind][k] = fixed; };
    const person = p => {
      const id = p.match === '__new' ? p.created : p.match, d = id && findEmp(id);
      if (!d) return;
      if (similarity(p.written, d.name) < 1) set('names', p.written, d.id); else delete o.names[tokenise(p.written)];
    };
    if (type === 'attendance' && dr.listOnly) dr.rows.filter(r => r.include).forEach(r => { if (reasonKey(r.reason)) set('reasons', reasonKey(r.reason), r.status); });
    if (type === 'attendance' || type === 'production_report') dr.rows.filter(r => r.include).forEach(r => person(dr.persons[r.p]));
    else if (type === 'payroll') dr.persons.forEach(p => {
      const inc = p.fields.filter(f => f.include);
      if (inc.length) person(p);
      inc.forEach(f => { if (f.column !== f.auto) set('columns', f.label, f.column); });
    });
    else if (type === 'employee') dr.records.forEach(p => { if (p.match !== '__new' && p.rows && p.rows.some(r => r.include)) person(p); });
    else {
      dr.items.filter(i => i.include).forEach(i => { if (i.sizeId !== '__new' && i.sizeId !== i.autoSize) set('sizes', i.sizeText || i.desc, i.sizeId); });
      [['models', 'model'], ['grades', 'grade'], ['customers', 'customer']].forEach(([kind, f]) => { if (!dr.read[f]) return;
        if (clean(dr[f]) !== dr.read[f]) set(kind, dr.read[f], clean(dr[f])); else delete o[kind][tokenise(dr.read[f])]; });
    }
    try { localStorage.setItem(LEARN_KEY, JSON.stringify(o)); } catch (_) {}
  }
  function makePerson(nameAsWritten, suggested, dir) {
    let m = matchName(nameAsWritten, suggested, dir);
    const id = recall('names', nameAsWritten);
    // a remembered single name ("Ahmed") can mean different people, so it is only suggested, not ticked
    if (m.level !== 'exact' && id && dir.some(d => d.id === id)) m = { id, level: tokenise(nameAsWritten).includes(' ') ? 'learned' : 'likely' };
    return { name: clean(nameAsWritten), written: String(nameAsWritten || ''), match: m.id, level: m.level, confirmed: m.level === 'exact' || m.level === 'learned', addAs: clean(nameAsWritten) };
  }
  const personReady = p => !!p.match && (p.confirmed || p.match === '__new');

  /* ================= PayTrack formulas (reused, never re-implemented) ================= */
  function inContext(tableId, month, fn) {
    const oc = columns, om = selectedPayrollMonth;
    try {
      const t = paytrackTables.find(x => x.id === tableId);
      if (t && tableId !== activePaytrackTableId) columns = t.columns || oc;
      if (month) selectedPayrollMonth = month;
      return fn();
    } finally { columns = oc; selectedPayrollMonth = om; }
  }
  const tableColumns = tableId => { const t = paytrackTables.find(x => x.id === tableId); return tableId === activePaytrackTableId || !t ? columns : list(t.columns); };
  /* Value of a payroll column for a throw-away copy of the employee, so previews never touch real data. */
  function columnPreview(entry, colId, month, extraLogs, extraValues) {
    const e = JSON.parse(JSON.stringify(entry.emp || { id: 'preview', name: '', customData: {}, dailyLogs: {}, attendanceStartsBlank: true }));
    Object.assign(e.dailyLogs || (e.dailyLogs = {}), extraLogs || {});
    Object.assign(e.customData || (e.customData = {}), extraValues || {});
    return inContext(entry.tableId, month, () => {
      const col = columns.find(c => c.id === colId);
      if (!col) return null;
      if (String(col.formula || '').includes('[rate]') || colId === 'total') applyRateFromBasic(e);
      return r2(paytrackNumeric(paytrackColumnValue(e, col, new Set())));
    });
  }

  /* ================= attendance ================= */
  const STATUS_LABEL = { present: 'Present', absent: 'Absent', vacation: 'Vacation (paid)', unpaid_leave: 'Unpaid leave', day_off: 'Day off', unclear: '— choose —' };
  function appStatus(row) {
    if (!validDate(row.date)) return null;
    const holiday = isOfficialVacationDate(row.date), friday = isFridayDate(row.date);
    if (row.status === 'present') return holiday ? 'Present Official Vacation' : (friday && !(row.ot > 0) ? 'Friday Off' : 'Present');
    if (row.status === 'absent') return holiday ? 'Absent Official Vacation' : 'Absent';
    if (row.status === 'vacation') return holiday ? null : 'Vacation';
    if (row.status === 'unpaid_leave') return holiday || friday ? null : 'Unpaid Leave';
    if (row.status === 'day_off') return friday ? 'Friday Off' : null;
    return null;
  }
  const isRecorded = log => !!log && (log.attendanceRecorded === true || log.attendanceSubmitted === true || Number(log.overtime) > 0 || !['Present', 'Friday Off', 'Not Recorded', undefined, ''].includes(log.status));

  /* "بدل 12/23" and "بدل 1/5" are the same reason */
  const reasonKey = t => digits(t || '').replace(/[\d\/\\.\-]+/g, ' ').trim();
  /* only words with one clear meaning; anything else is chosen by you once, then remembered */
  function reasonStatus(reason) {
    const k = reasonKey(reason); if (!k) return 'unclear';
    const before = recall('reasons', k);
    if (STATUS_LABEL[before] && before !== 'unclear') return before;
    const t = tokenise(k);
    if (/خصم|unpaid/.test(t)) return 'unpaid_leave';
    if (/^(اجازه|vacation|leave)$/.test(t)) return 'vacation';
    if (/^(غياب|غايب|غائب|absent)$/.test(t)) return 'absent';
    return 'unclear';
  }
  function buildAttendance(data) {
    const dir = directory(), persons = [], rows = [];
    let blanks = 0;
    const listOnly = !!data.attendance_exceptions_list;
    list(data.attendance).forEach(a => {
      if (listOnly && !list(a.days).some(d => d.status !== 'blank')) a = { ...a, days: [{ date: data.document_date, status: 'unclear' }] };   // a name on the list is never dropped
      let pi = persons.findIndex(p => tokenise(p.written) === tokenise(a.name_as_written));
      if (pi < 0) pi = persons.push(makePerson(a.name_as_written, a.suggested_employee, dir)) - 1;
      list(a.days).forEach(d => {
        if (d.status === 'blank') { blanks++; return; }
        const reason = clean(d.reason_as_written || '');
        rows.push({ reason, p: pi, date: validDate(d.date) ? d.date : '', written: d.date_as_written || '', status: listOnly ? reasonStatus(reason) : STATUS_LABEL[d.status] ? d.status : 'unclear',
          late: !!d.late, lateMin: num(d.late_minutes), arrival: d.arrival_time || '', ot: num(d.overtime_hours), uncertain: !!d.uncertain, note: d.note || '', include: null });
      });
    });
    return { persons, rows, blanks, listOnly, others: listOnly, skip: {} };
  }
  function checkAttendance(dr) {
    const dir = directory(), today = getTodayDateStr(), seen = new Map();
    dr.rows.forEach((row, i) => {
      const k = (dr.persons[row.p].match || 'n' + row.p) + '|' + row.date;
      if (row.date) seen.set(k, (seen.get(k) || []).concat(i));
    });
    dr.rows.forEach(row => {
      const p = dr.persons[row.p], entry = dir.find(d => d.id === p.match);
      const errors = [], warns = [];
      if (!row.date) errors.push('Date missing or unreadable' + (row.written ? ' ("' + row.written + '")' : ''));
      else {
        if (row.date > today) warns.push('Date is in the future');
        if (row.date.slice(0, 4) < String(new Date().getFullYear() - 1)) warns.push('Date is more than a year old');
      }
      const st = appStatus(row);
      if (row.status === 'unclear') errors.push('Mark is unclear: choose a status');
      else if (row.date && !st) errors.push('PayTrack has no "' + STATUS_LABEL[row.status] + '" status for this date');
      if (row.ot != null && (row.ot < 0 || row.ot > 16)) errors.push('Overtime hours look wrong');
      if (row.uncertain) warns.push('Unclear on the document' + (row.note ? ': ' + row.note : ''));
      if (row.date && (seen.get((p.match || 'n' + row.p) + '|' + row.date) || []).length > 1) warns.push('Same person and date appear twice in this document');
      row.existing = ''; row.duplicate = false; row.conflict = false;
      if (entry && row.date && st) {
        const log = getAttendanceLogForHistory(entry.emp, row.date);
        if (isRecorded(log)) {
          const sameOt = row.ot == null || (Number(log.overtime) || 0) === row.ot;
          if (log.status === st && sameOt && !!log.late === row.late) { row.duplicate = true; row.existing = 'Already recorded'; }
          else { row.conflict = true; row.existing = log.status + (Number(log.overtime) ? ', ' + log.overtime + ' h OT' : ''); warns.push('Replaces the existing record'); }
        }
        if (typeof rpIsReplDay === 'function' && (rpIsReplDay(entry.emp.id, row.date) || rpIsCompensated(entry.emp.id, row.date))) warns.push('This date is part of a بدل يوم record');
      }
      if (dr.listOnly && !row.reason) warns.push('No reason read beside this name');
      row.errors = errors; row.warns = warns;
      const safe = !errors.length && !row.uncertain && !row.duplicate && !row.conflict && !warns.some(w => /twice|future|year old|بدل/.test(w));
      if (row.include == null) row.include = safe && personReady(p);
      if (errors.length) row.include = false;
    });
  }
  /* employees not written on the page. Anyone already recorded for that day is left alone. */
  function otherRows(dr) {
    const dates = [...new Set(dr.rows.map(r => r.date))];
    dr.date = dates.length === 1 && validDate(dates[0]) ? dates[0] : '';
    if (!dr.date) return [];
    const listed = new Set(dr.persons.map(p => p.match));
    return directory().filter(d => !listed.has(d.id)).map(d => {
      const row = { date: dr.date, status: 'present', ot: null, late: false };
      const log = getAttendanceLogForHistory(d.emp, dr.date);
      return { entry: d, row, recorded: isRecorded(log) ? log.status : '', save: !!appStatus(row) && !isRecorded(log) && !dr.skip[d.id] };
    });
  }
  function logFor(entry, row) {
    const old = entry.emp && getAttendanceLogForHistory(entry.emp, row.date);
    const log = old ? { ...old } : { status: 'Not Recorded', overtime: 0, regularHours: 0 };
    const st = appStatus(row);
    ptUnpaidTrack(log, st);
    log.status = st;
    if (row.ot != null) log.overtime = row.ot;          // no overtime on the paper: keep what is there
    log.overtime = Number(log.overtime) || 0;
    log.regularHours = isFridayDate(row.date) ? 0 : (Number(log.regularHours) > 0 ? Number(log.regularHours) : 8);
    log.attendanceRecorded = true;
    if (isOfficialVacationDate(row.date)) { log.officialVacation = true; log.officialVacationMode = st === 'Present Official Vacation' ? 'present' : 'absent'; }
    if (row.late) { log.late = true; if (row.lateMin != null) log.lateMinutes = row.lateMin; if (row.arrival) log.arrivalTime = row.arrival; }
    else { delete log.late; delete log.lateMinutes; delete log.arrivalTime; }
    log.source = 'ai-scan';
    return log;
  }
  function attendanceSummary(dr) {
    const dir = directory(), by = new Map();
    dr.rows.forEach(r => {
      const p = dr.persons[r.p];
      if (!r.include || !p.match) return;
      const month = r.date.slice(0, 7), k = r.p + '|' + month;
      if (!by.has(k)) by.set(k, { p, month, logs: {} });
      const entry = dir.find(d => d.id === p.match) || { emp: null, tableId: activePaytrackTableId };
      by.get(k).logs[r.date] = logFor(entry, r);
    });
    return [...by.values()].map(g => {
      const found = dir.find(d => d.id === g.p.match);
      const entry = found || { emp: null, tableId: activePaytrackTableId };
      const all = {};
      if (found) forEachAttendanceLogInMonth(found.emp, g.month, (d, l) => { if (isRecorded(l)) all[d] = l; });
      Object.assign(all, g.logs);
      let present = 0, absent = 0, vac = 0, unpaid = 0, late = 0, ot = 0;
      Object.values(all).forEach(l => {
        if (/^Present/.test(l.status)) present++; else if (l.status === 'Absent') absent++; else if (l.status === 'Vacation') vac++; else if (l.status === 'Unpaid Leave') unpaid++;
        if (l.late) late++; ot += Number(l.overtime) || 0;
      });
      const worked = present + absent + unpaid;
      return { name: found ? found.name : g.p.addAs, month: g.month, present, absent, vac, unpaid, late, ot, pct: worked ? Math.round(present / worked * 100) : null,
        before: found ? columnPreview(entry, 'total', g.month) : null, after: columnPreview(entry, 'total', g.month, g.logs) };
    });
  }
  function newEmployee(name, extra) {
    const customData = Object.assign({ basicSalary: 0, incentives: 0, advance: 0, insurance: 0 }, extra && extra.customData);
    const e = { id: Date.now() + Math.floor(Math.random() * 100000), name: clean(name), role: clean(extra && extra.role), hours: 0, baseHours: 0, rate: 0, overtimeRate: 0, regularHours: 8, dailyLogs: {}, attendanceStartsBlank: true, customData };
    employees.push(e);
    return e;
  }
  function resolvePerson(p) {
    if (p.match === '__new') {
      if (!p.created) p.created = String(newEmployee(p.addAs).id);
      return findEmp(p.created);
    }
    return findEmp(p.match);
  }
  function applyAttendance(dr) {
    const rows = dr.rows.filter(r => r.include);
    const others = dr.others ? otherRows(dr).filter(o => o.save) : [];
    const current = getCurrentMonthStr(), archive = getAttendanceArchive();
    let archiveDirty = false, last = '';
    rows.map(r => ({ r, entry: resolvePerson(dr.persons[r.p]) })).concat(others.map(o => ({ r: o.row, entry: o.entry }))).forEach(({ r, entry }) => {
      const e = entry.emp, log = logFor(entry, r);
      if (!e.dailyLogs) e.dailyLogs = {};
      if (e.dailyLogs[r.date] || r.date.slice(0, 7) >= current) e.dailyLogs[r.date] = log;
      else { (archive[String(e.id)] || (archive[String(e.id)] = {}))[r.date] = log; archiveDirty = true; }
      if (r.date > last) last = r.date;
    });
    if (archiveDirty) saveAttendanceArchive(archive);
    const safeToShow = last && last <= getTodayDateStr() && employees.every(e => e.attendanceStartsBlank || getAttendanceLogForHistory(e, last));
    if (safeToShow) activeAttendanceDate = last;
    return { message: (rows.length + others.length) + ' attendance record(s) saved' + (others.length ? ' (' + others.length + ' not on the list marked present).' : '.') + (safeToShow || !last ? '' : ' Choose ' + last + ' in Select Date to see them.'), tab: 'attendance' };
  }

  /* ================= payroll ================= */
  const writableColumns = tableId => tableColumns(tableId).filter(c => c.visible !== false && !['index', 'employee', 'actions', 'attendance'].includes(c.id));
  const isFormula = c => paytrackColumnMode(c) === 'formula' && !!String(c.formula || '').trim();
  const ALIASES = { basicSalary: /^(basic( salary)?|salary|اساسي|الاساسي|المرتب( الاساسي)?)$/, incentives: /^(incentives?|bonus(es)?|حوافز|حافز|مكافاه)$/, advance: /^(advance|loan|سلفه|السلفه|سلف)$/,
    insurance: /^(insurance|تامينات|التامينات)$/, overtimePay: /^(overtime( pay)?|اضافي|الاضافي)$/, deductions: /^((total )?deductions?|المستقطع|الخصومات|اجمالي الخصومات)$/, total: /^((grand )?total|net( pay| salary)?|المجموع|الاجمالي|الصافي|صافي المرتب)$/ };
  function guessColumn(field, tableId) {
    const cols = writableColumns(tableId), before = recall('columns', field.label);
    if (before && cols.some(c => c.id === before)) return before;
    if (field.column_id && cols.some(c => c.id === field.column_id)) return field.column_id;
    const t = tokenise(field.label);
    const byTitle = cols.find(c => tokenise(c.title) === t);
    if (byTitle) return byTitle.id;
    const a = Object.keys(ALIASES).find(id => ALIASES[id].test(t) && cols.some(c => c.id === id));
    return a || '';
  }
  function buildPayroll(data) {
    const dir = directory();
    const persons = list(data.payroll).map(x => {
      const p = makePerson(x.name_as_written, x.suggested_employee, dir);
      p.note = x.note || '';
      const tableId = (dir.find(d => d.id === p.match) || {}).tableId || activePaytrackTableId;
      p.fields = list(x.fields).map(f => ({ label: f.label || '', src: f, column: guessColumn(f, tableId), auto: guessColumn(f, tableId), category: f.category, subtotal: !!f.is_subtotal, value: num(f.amount), uncertain: !!f.uncertain, include: null }));
      return p;
    });
    return { persons, month: /^\d{4}-\d{2}$/.test(data.period_month || '') ? data.period_month : '', ack: false };
  }
  function checkPayroll(dr) {
    const dir = directory(), month = dr.month || selectedPayrollMonth;
    dr.persons.forEach((p, i) => {
      const entry = dir.find(d => d.id === p.match) || { emp: null, tableId: activePaytrackTableId };
      const cols = writableColumns(entry.tableId);
      p.warns = []; p.errors = [];
      if (p.note) p.warns.push(p.note);
      if (p.match && p.match !== '__new' && dr.persons.some((q, j) => j !== i && q.match === p.match)) p.warns.push('This employee appears more than once in the document');
      const counts = {};
      p.fields.forEach(f => { const c = cols.find(x => x.id === f.column); if (c && !isFormula(c)) counts[c.id] = (counts[c.id] || 0) + 1; });
      const pending = {};
      p.fields.forEach(f => {
        const c = cols.find(x => x.id === f.column);
        f.col = c; f.formula = !!c && isFormula(c); f.errors = []; f.notes = [];
        f.current = c && !f.formula && entry.emp ? paytrackNumeric(paytrackStoredColumnValue(entry.emp, c)) : (c && !f.formula ? 0 : null);
        if (!c) f.notes.push('No matching column: not saved');
        if (f.value == null) f.errors.push('Amount missing or unreadable');
        else if (f.value < 0) f.errors.push('Negative amount');
        if (f.uncertain) f.notes.push('Unclear on the document');
        if (c && !f.formula && counts[c.id] > 1) f.notes.push(counts[c.id] + ' values go to ' + c.title + ': ticked ones are added together');
        const writable = !!c && !f.formula && !f.errors.length;
        if (!writable) f.include = false;
        else if (f.include == null) f.include = personReady(p) && !f.uncertain && counts[c.id] === 1 && f.value !== f.current;
        if (writable && f.include) pending[c.id] = r2((pending[c.id] || 0) + f.value);
      });
      p.pending = pending;
      // Formula columns are calculated by PayTrack: compare the paper with the calculation.
      p.fields.forEach(f => {
        if (!f.formula || f.value == null) return;
        f.computed = columnPreview(entry, f.column, month, null, pending);
        if (Math.abs(f.computed - f.value) > 0.5) f.errors.push('Document says ' + money(f.value) + ', PayTrack calculates ' + money(f.computed));
        else f.notes.push('Matches PayTrack’s calculation');
      });
      // Arithmetic of the paper itself
      const sum = cats => p.fields.filter(f => !f.subtotal && cats.includes(f.category) && f.value != null).reduce((a, f) => a + f.value, 0);
      const net = p.fields.find(f => (f.category === 'net' || f.category === 'total') && f.value != null);
      const earn = sum(['salary', 'bonus', 'overtime']);
      if (net && earn && !p.fields.some(f => f.category === 'other')) {
        const calc = earn - sum(['deduction']);
        if (Math.abs(calc - net.value) > 0.5 && !(net.category === 'total' && Math.abs(earn - net.value) <= 0.5)) p.errors.push('The document’s own numbers do not add up: items give ' + money(calc) + ', it shows ' + money(net.value));
      }
      p.before = entry.emp ? columnPreview(entry, 'total', month) : null;
      p.after = columnPreview(entry, 'total', month, null, pending);
      p.tableName = entry.tableName || '';
    });
  }
  function applyPayroll(dr) {
    let n = 0;
    dr.persons.forEach(p => {
      const fields = p.fields.filter(f => f.include);
      if (!fields.length) return;
      const e = resolvePerson(p).emp, sums = {};
      fields.forEach(f => { sums[f.column] = r2((sums[f.column] || 0) + f.value); });
      if (!e.customData) e.customData = {};
      Object.entries(sums).forEach(([id, v]) => { e.customData[id] = v; if (id === 'hours') e.hours = v; n++; });
      applyRateFromBasic(e);
    });
    return { message: n + ' payroll value(s) saved. Totals were recalculated with your formulas.', tab: 'payroll' };
  }

  /* ================= employee documents ================= */
  const EFIELDS = [['name', 'Name'], ['job', 'Job title'], ['department', 'Department'], ['salary', 'Basic salary (اساسي)'], ['nid', 'ID number'], ['phone', 'Telephone'], ['start', 'Start date']];
  function staffInfo(entry) { return staffLoad()['e:' + entry.id] || {}; }
  function currentValue(entry, key) {
    const d = staffInfo(entry), e = entry.emp;
    if (key === 'name') return e.name || '';
    if (key === 'job') return d.position || e.role || '';
    if (key === 'department') return d.department || '';
    if (key === 'salary') { const v = paytrackNumeric((e.customData || {}).basicSalary); return v ? String(v) : ''; }
    if (key === 'nid') return d.idNumber || '';
    if (key === 'phone') return d.phone || '';
    if (key === 'start') return d.started || '';
    return '';
  }
  function buildEmployee(data) {
    const dir = directory(), staff = staffLoad();
    const records = list(data.employees).map(x => {
      const p = makePerson(x.name, x.suggested_employee, dir);
      const nid = digits(x.national_id || '').replace(/\s/g, '');
      const byId = nid && dir.find(d => (staff['e:' + d.id] || {}).idNumber === nid);
      if (byId) { p.match = byId.id; p.level = similarity(byId.name, x.name) >= 0.9 ? 'exact' : 'likely'; p.confirmed = p.level === 'exact'; p.byId = true; }
      p.values = { name: clean(x.name), job: clean(x.job_title), department: clean(x.department), salary: num(x.basic_salary) == null ? '' : String(num(x.basic_salary)), nid: clean(nid), phone: clean(digits(x.phone || '')), start: validDate(x.start_date) ? x.start_date : '' };
      const map = { job_title: 'job', basic_salary: 'salary', national_id: 'nid', start_date: 'start' };
      p.uncertain = list(x.uncertain_fields).map(k => map[k] || k);
      p.other = list(x.other).map(o => ({ label: clean(o.label), value: clean(o.value) })).filter(o => o.label && o.value);
      p.note = x.note || '';
      p.former = Object.values(staff).find(s => s.status === 'left' && similarity(s.name || '', x.name) >= 0.92);
      p.pick = {};
      if (p.level === 'none' && p.values.name) p.match = '__new';
      return p;
    });
    return { records };
  }
  function checkEmployee(dr) {
    const dir = directory();
    dr.records.forEach((p, i) => {
      const entry = dir.find(d => d.id === p.match);
      p.warns = []; p.errors = [];
      if (p.note) p.warns.push(p.note);
      if (p.former) p.warns.push('A former employee named "' + p.former.name + '" is in the database');
      if (dr.records.some((q, j) => j !== i && (similarity(q.values.name, p.values.name) === 1 || (p.values.nid && q.values.nid === p.values.nid)))) p.warns.push('Same person appears twice in this document');
      if (p.byId) p.warns.push('ID number matches an existing employee');
      if (p.match === '__new' && !p.values.name) p.errors.push('A name is required');
      if (p.match === '__new' && dir.some(d => similarity(d.name, p.values.name) >= 0.85)) p.warns.push('Possible duplicate of an existing employee');
      p.rows = EFIELDS.filter(([k]) => !(k === 'name' && p.match === '__new')).map(([k, label]) => {
        const value = p.values[k], current = entry ? currentValue(entry, k) : '';
        const uncertain = p.uncertain.includes(k);
        const same = entry && value && tokenise(value) === tokenise(current);
        const can = !!p.match && !!value && !same;
        let include = p.pick[k];
        if (include == null) include = can && !uncertain && !current && personReady(p) || (can && !uncertain && p.match === '__new' && !p.warns.some(w => /duplicate|twice|former/.test(w)));
        return { k, label, value, current, uncertain, same, can, include: can && include };
      });
      if (p.match === '__new') {
        const doubtful = p.uncertain.includes('name');
        if (doubtful) p.warns.push('The name is unclear on the document: please check it');
        if (p.create == null) p.create = !doubtful && !p.errors.length && !p.warns.some(w => /duplicate|twice|former/.test(w));
      }
      p.missing = EFIELDS.filter(([k]) => !p.values[k] && !(entry && currentValue(entry, k))).map(x => x[1]);
    });
  }
  function applyEmployee(dr) {
    let added = 0, updated = 0;
    dr.records.forEach(p => {
      const picked = p.rows.filter(r => r.include);
      if (p.match === '__new' ? !(p.create && p.values.name) : !(p.match && picked.length)) return;
      const v = {}; picked.forEach(r => { v[r.k] = r.value; });
      let e;
      if (p.match === '__new') { e = newEmployee(p.values.name, { role: v.job }); added++; } else { e = findEmp(p.match).emp; updated++; }
      if (!e.customData) e.customData = {};
      if (v.name) e.name = clean(v.name);
      if (v.job) e.role = clean(v.job);
      if (v.salary != null) { e.customData.basicSalary = num(v.salary) || 0; applyRateFromBasic(e); }
      const data = staffLoad(), key = 'e:' + e.id, d = Object.assign({}, data[key] || {});
      d.name = e.name;
      if (v.job) d.position = clean(v.job);
      if (v.phone) d.phone = clean(v.phone);
      if (v.start) d.started = v.start;
      const lines = [];
      if (v.nid) { d.idNumber = clean(v.nid); lines.push('ID number: ' + d.idNumber); }
      if (v.department) { d.department = clean(v.department); lines.push('Department: ' + d.department); }
      if (p.keepOther) p.other.forEach(o => lines.push(o.label + ': ' + o.value));
      if (lines.length) d.notes = [d.notes || '', ...lines.filter(l => !(d.notes || '').includes(l))].filter(Boolean).join('\n');   // visible in the employee's CV & notes window
      data[key] = d; staffSave(data);
    });
    return { message: added + ' employee(s) added, ' + updated + ' updated.', tab: 'staff' };
  }

  /* ================= receipts and invoices → Bill Calculator ================= */
  function sizePair(text) {
    const m = /(\d+(?:\.\d+)?)\s*(?:[x×*X✕]|في)\s*(\d+(?:\.\d+)?)/.exec(digits(text || '').replace(/‎/g, ''));
    return m ? [Number(m[1]), Number(m[2])] : null;
  }
  function matchSize(text, sizes) {
    const pair = sizePair(text);
    if (pair) {
      const hit = sizes.find(s => { const q = sizePair(s.label); return q && ((q[0] === pair[0] && q[1] === pair[1]) || (q[0] === pair[1] && q[1] === pair[0])); });
      return hit ? hit.id : '';
    }
    const t = tokenise(text);
    return (t && (sizes.find(s => tokenise(s.label) === t) || {}).id) || '';
  }
  /* the saved size nearest to the written one. Every side must be within 8%, so a clearly different size stays new. */
  function nearestSize(text, sizes) {
    const shape = t => { const p = sizePair(t); if (!p) return null; const q = p[0] < 10 && p[1] < 10 ? p.map(v => v * 100) : p; return [...q].sort((a, b) => a - b); };
    const want = shape(text);
    if (!want) return '';
    const near = sizes.map(s => { const q = shape(s.label); return q && { id: s.id, off: Math.max(...q.map((v, i) => Math.abs(v - want[i]) / v)) }; })
      .filter(x => x && x.off <= 0.08).sort((a, b) => a.off - b.off);
    return near.length && (near.length === 1 || near[1].off - near[0].off > 0.005) ? near[0].id : '';
  }
  /* Only a suggestion for a size that is not in the calculator yet; the user sees it and can change it. */
  function suggestArea(text) {
    const p = sizePair(text); if (!p) return '';
    const [a, b] = p;
    if (a >= 100 && b >= 100) return String(Math.round(a * b) / 10000);     // cm × cm, like 160*220
    if (a <= 30 && b >= 40) return String(Math.round(a * b) / 100);         // metres × cm, like the 20*80 rolls
    if (a < 10 && b < 10) return String(Math.round(a * b * 10000) / 10000); // metres × metres
    return '';
  }
  function buildBill(data) {
    const b = data.bill || {}, st = billLoad();
    const items = list(b.items).map(it => {
      const text = it.size_text || it.description || '';
      const exact = matchSize(it.size_text, st.sizes) || matchSize(it.description, st.sizes);
      const close = exact ? '' : nearestSize(it.size_text, st.sizes) || nearestSize(it.description, st.sizes), autoSize = exact || close;
      const before = recall('sizes', it.size_text || it.description), sizeId = st.sizes.some(s => s.id === before) ? before : autoSize;
      return { autoSize, nearId: sizeId === close ? close : '', desc: it.description || '', sizeText: it.size_text || '', sizeId, newArea: sizeId ? '' : suggestArea(text), newLabel: clean(it.size_text || ''),
        qty: num(it.quantity), unit: num(it.unit_price), basis: it.price_basis, lineTotal: num(it.line_total), model: clean(it.model), grade: clean(it.grade), uncertain: !!it.uncertain, note: it.note || '', include: null };
    });
    const dr = { customer: clean(b.customer), model: clean(b.model || (items.find(i => i.model) || {}).model), grade: clean(b.grade || (items.find(i => i.grade) || {}).grade) || 'A',
      price: null, priceNote: '', items, discounts: list(b.discounts).map(d => ({ label: d.label || 'Discount', amount: num(d.amount), percent: num(d.percent) })),
      charges: list(b.charges).map(c => ({ label: c.label || 'Extra charge', amount: num(c.amount) })), subtotal: num(b.subtotal), total: num(b.total), addToBills: false, ackReplace: false, ackDup: false };
    dr.read = { model: dr.model, grade: dr.grade, customer: dr.customer };
    dr.model = recall('models', dr.model) || dr.model; dr.grade = recall('grades', dr.grade) || dr.grade; dr.customer = recall('customers', dr.customer) || dr.customer;
    // a size that is not in the calculator yet is added when its area follows from the written size
    items.forEach(i => { if (!i.sizeId && Number(i.newArea) > 0) i.sizeId = '__new'; });
    // price per square metre, in order of trust
    const area = it => it.sizeId ? Number(st.sizes.find(s => s.id === it.sizeId).area) : Number(it.newArea);
    const perM2 = [...new Set(items.filter(i => i.basis === 'per_m2' && i.unit > 0).map(i => r2(i.unit)))];
    const derived = items.filter(i => i.basis !== 'per_m2' && i.unit > 0 && area(i) > 0).map(i => i.unit / area(i));
    if (num(b.price_per_m2) > 0) { dr.price = num(b.price_per_m2); dr.priceNote = 'Written on the document'; }
    else if (perM2.length === 1) { dr.price = perM2[0]; dr.priceNote = 'Price per m² on the lines'; }
    else if (perM2.length > 1) dr.priceNote = 'Lines have different prices per m². The calculator holds one price per bill: enter it, or scan each group separately.';
    else if (derived.length && derived.every(x => Math.abs(x - derived[0]) / derived[0] < 0.005)) { dr.price = r2(derived[0]); dr.priceNote = 'Calculated from unit price ÷ size area'; }
    else if (derived.length) dr.priceNote = 'Unit prices give different prices per m². The calculator holds one price per bill: check and enter it.';
    if (!(dr.price > 0) && !perM2.length && !derived.length && num(st.price) > 0) { dr.price = num(st.price); dr.priceNote = 'Not on the document: the price now in your calculator. Check it.'; }
    // the document's own price is kept aside; a price in your Models list for this model wins
    dr.docPrice = dr.price; dr.docNote = dr.priceNote; dr.written = num(b.price_per_m2) > 0 || perM2.length === 1 || (derived.length > 0 && dr.price > 0);
    dr.priceFrom = dr.price > 0 ? (dr.written ? 'document' : 'calculator') : '';
    dr.matched = {};
    const useSaved = (field, names) => {
      const hit = closeName(dr[field], names);
      if (hit && hit !== dr[field]) { if (tokenise(hit) !== tokenise(dr[field])) dr.matched[field] = dr[field]; dr[field] = hit; }
    };
    useSaved('customer', st.clients); useSaved('model', st.models.map(m => String(m.name)));
    priceFromModel(dr, st);
    dr.saveClient = true; dr.saveModel = true;
    return dr;
  }
  /* a saved spelling of a name: the same name, or one clearly meant (numbers must agree: "Velour 5" is never "Velour 7") */
  function closeName(name, names) {
    if (!name) return '';
    const digits = v => (tokenise(v).match(/\d+/g) || []).join(',');
    const same = names.find(n => tokenise(n) === tokenise(name));
    if (same) return same;
    const near = names.filter(n => digits(n) === digits(name)).map(n => ({ n, s: similarity(n, name) })).filter(x => x.s >= 0.8).sort((a, b) => b.s - a.s);
    return near.length && (near.length === 1 || near[0].s - near[1].s >= 0.05) ? near[0].n : '';
  }
  const findModel = (st, name) => billFindModel(st, name) || (name ? st.models.find(m => tokenise(m.name) === tokenise(name)) : null);
  function priceFromModel(dr, st) {
    const m = findModel(st, dr.model), p = m ? billModelPriceForGrade(m, dr.grade) : 0;
    if (p > 0) { dr.price = p; dr.priceFrom = 'list'; dr.priceNote = 'From your Models list: ' + m.name + ', grade ' + (dr.grade || 'A'); }
    else if (dr.priceFrom === 'list') { dr.price = dr.docPrice; dr.priceNote = dr.docNote; dr.priceFrom = dr.price > 0 ? (dr.written ? 'document' : 'calculator') : ''; }
  }
  function checkBill(dr) {
    const st = billLoad(), price = num(dr.price) || 0;
    dr.errors = []; dr.warns = [];
    dr.items.forEach(it => {
      const size = st.sizes.find(s => s.id === it.sizeId);
      it.area = size ? Number(size.area) : (it.sizeId === '__new' ? num(it.newArea) : null);
      it.errors = []; it.notes = [];
      if (it.qty == null || !(it.qty > 0)) it.errors.push('Quantity missing or unreadable');
      if (!it.sizeId) it.errors.push('Size is not in the calculator: choose one or add it');
      else if (!(it.area > 0)) it.errors.push('Enter the area in m² for the new size');
      if (it.sizeId === '__new') it.notes.push('New size will be added. Check the area.');
      if (it.nearId && it.sizeId === it.nearId && size) it.notes.push('Written "' + (it.sizeText || it.desc) + '". Closest saved size ' + size.label + ' is used: check it.');
      if (it.uncertain) it.notes.push('Unclear on the document' + (it.note ? ': ' + it.note : ''));
      it.m2 = it.area > 0 && it.qty > 0 ? it.area * it.qty : 0;
      it.amount = it.m2 * price;
      if (it.unit != null && it.qty != null && it.lineTotal != null && Math.abs(it.unit * (it.basis === 'per_m2' ? it.m2 : it.qty) - it.lineTotal) > 0.5 && it.basis !== 'unknown') it.errors.push('Line total on the document (' + money(it.lineTotal) + ') does not match price × quantity');
      else if (price && it.lineTotal != null && it.m2 && Math.abs(it.amount - it.lineTotal) > 0.5) it.notes.push('Document line: ' + money(it.lineTotal) + ', calculator: ' + money(it.amount));
      const blocking = it.errors.filter(e => !/^Line total/.test(e));
      if (blocking.length) it.include = false; else if (it.include == null) it.include = !it.uncertain && it.errors.length === 0;
    });
    const inc = dr.items.filter(i => i.include);
    dr.m2 = inc.reduce((a, i) => a + i.m2, 0);
    dr.calc = r2(dr.m2 * price);
    dr.disc = r2(dr.discounts.reduce((a, d) => a + (d.amount != null ? d.amount : (d.percent != null ? dr.calc * d.percent / 100 : 0)), 0));
    dr.extra = r2(dr.charges.reduce((a, c) => a + (c.amount || 0), 0));
    dr.final = r2(dr.calc - dr.disc + dr.extra);
    if (!price) dr.warns.push('No price per m². Counts can be filled; the total stays 0 until you enter a price.');
    const m = findModel(st, dr.model), listPrice = m ? billModelPriceForGrade(m, dr.grade) : 0;
    if (listPrice > 0 && price && Math.abs(listPrice - price) > 0.005) dr.warns.push('Your Models list has ' + listPrice + ' per m² for this model and grade, but ' + r2(price) + ' is used here.');
    else if (dr.written && dr.docPrice > 0 && price && Math.abs(dr.docPrice - price) > 0.005) dr.warns.push('The document gives ' + r2(dr.docPrice) + ' per m², but ' + r2(price) + ' from your Models list is used.');
    dr.newClient = !!dr.customer && !st.clients.some(c => billClientKey(c) === billClientKey(dr.customer));
    // a new model or a missing grade price can be saved, but never with the leftover calculator price
    dr.newModel = !!dr.model && !(listPrice > 0) && price > 0 && dr.priceFrom !== 'calculator';
    if (new Set(inc.map(i => i.model + '|' + i.grade).filter(x => x !== '|')).size > 1) dr.warns.push('The lines have different models or grades. The calculator holds one of each per bill: tick one group, save, then scan again for the next.');
    if (dr.discounts.length || dr.charges.length) dr.warns.push('The Bill Calculator has no discount or extra-charge field, so these are checked here but NOT added to the saved total.');
    if (price && dr.items.every(i => i.include)) {
      if (dr.subtotal != null && Math.abs(dr.subtotal - dr.calc) > 0.5) dr.errors.push('Subtotal on the document is ' + money(dr.subtotal) + ', calculation gives ' + money(dr.calc));
      if (dr.total != null && Math.abs(dr.total - dr.final) > 0.5) dr.errors.push('Total on the document is ' + money(dr.total) + ', calculation gives ' + money(dr.final));
    }
    const current = Object.values(st.counts).some(v => Number(v) > 0);
    dr.replaces = current;
    dr.dup = st.bills.some(x => Math.abs(Number(x.amount) - dr.calc) < 0.01 && dr.calc > 0 && tokenise(x.customer) === tokenise(dr.customer));
  }
  function applyBill(dr) {
    let st = billLoad();
    const counts = {};
    dr.items.filter(i => i.include).forEach(i => {
      let id = i.sizeId;
      if (id === '__new') {
        const label = clean(i.newLabel) || 'New size';
        const existing = st.sizes.find(s => tokenise(s.label) === tokenise(label));
        if (existing) id = existing.id;
        else { id = 'n' + Date.now().toString(36) + Math.floor(Math.random() * 1000); st.sizes.push({ id, label, area: num(i.newArea) }); }
      }
      counts[id] = r2((Number(counts[id]) || 0) + i.qty);
    });
    st.counts = counts; st.price = num(dr.price) > 0 ? String(r2(dr.price)) : '';
    if (dr.newClient && dr.saveClient) st.clients.push(dr.customer);
    if (dr.newModel && dr.saveModel) {
      // only the price for this grade is stored; the other grade is left for you to enter
      const key = String(dr.grade || 'A').trim().toUpperCase() === 'B' ? 'priceB' : 'priceA';
      const old = findModel(st, dr.model);
      if (old) old[key] = r2(dr.price); else st.models.push({ name: dr.model, [key]: r2(dr.price) });
    }
    billSave(st);
    switchTab('bill'); billSubTab('calc');
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    set('bill-customer', dr.customer); set('bill-model', dr.model); set('bill-grade', dr.grade); set('bill-price', st.price);
    renderBill();
    if (dr.addToBills && billTotals().price > 0) { billSaveCurrent(); return { message: 'Bill added to TOTAL BILLS.', tab: 'bill' }; }
    return { message: 'Bill Calculator filled. Press "Add this bill" or "Finish" when ready.', tab: 'bill' };
  }

  /* ================= production report → Weaver Production ================= */
  function buildProduction(data) {
    const dir = directory();
    const persons = [], rows = [];
    list(data.production).forEach(x => {
      let pi = persons.findIndex(p => tokenise(p.written) === tokenise(x.name_as_written));
      if (pi < 0) pi = persons.push(makePerson(x.name_as_written, x.suggested_employee, dir)) - 1;
      rows.push({ p: pi, date: validDate(x.date) ? x.date : '', machine: clean(x.machine), bont: num(x.bont), hours: num(x.overtime_hours), extra: num(x.overtime_bont), uncertain: !!x.uncertain, note: x.note || '', include: null });
    });
    return { persons, rows };
  }
  function checkProduction(dr) {
    const data = weaverProductionLoad(), dir = directory();
    dr.rows.forEach((r, i) => {
      const p = dr.persons[r.p], entry = dir.find(d => d.id === p.match);
      r.errors = []; r.warns = [];
      if (!r.date) r.errors.push('Date missing');
      if (!r.machine) r.errors.push('Machine missing (PayTrack requires it)');
      if (r.bont == null || r.bont < 0) r.errors.push('Production (bont) missing');
      if (r.uncertain) r.warns.push('Unclear on the document' + (r.note ? ': ' + r.note : ''));
      if (entry && !isWeaverEmployee(entry.emp)) r.warns.push('Job title is not Weaver/نساج, so the Weaver page will not list this person');
      if (entry && entry.tableId !== activePaytrackTableId) r.warns.push('Belongs to table "' + entry.tableName + '"');
      const old = entry && data[r.date + '|' + entry.id];
      if (old !== undefined && old !== null) { const o = weaverProductionRecord(old); r.warns.push('Replaces existing record: ' + o.bont + ' bont, ' + (o.machine || 'no machine')); }
      if (dr.rows.some((q, j) => j !== i && q.p === r.p && q.date === r.date)) r.warns.push('Same person and date twice');
      if (r.errors.length) r.include = false;
      else if (r.include == null) r.include = personReady(p) && !r.uncertain && !r.warns.some(w => /Replaces|twice/.test(w));
    });
  }
  function applyProduction(dr) {
    const data = weaverProductionLoad(); let n = 0;
    dr.rows.filter(r => r.include).forEach(r => {
      const entry = resolvePerson(dr.persons[r.p]);
      data[r.date + '|' + entry.id] = { bont: r.bont, overtimeHours: r.hours || 0, overtimeBont: r.extra || 0, machine: r.machine };
      n++;
    });
    weaverProductionSave(data);
    return { message: n + ' production record(s) saved.', tab: 'weaver-production' };
  }

  const HANDLERS = {
    attendance: [buildAttendance, checkAttendance, applyAttendance], payroll: [buildPayroll, checkPayroll, applyPayroll],
    employee: [buildEmployee, checkEmployee, applyEmployee], receipt: [buildBill, checkBill, applyBill], invoice: [buildBill, checkBill, applyBill],
    production_report: [buildProduction, checkProduction, applyProduction]
  };

  /* ================= talking to the backend ================= */
  function settings() { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {}; } catch (_) { return {}; } }
  function endpoint() { return String(settings().url || window.PAYTRACK_SCAN_ENDPOINT || '').trim(); }
  async function post(body, signal) {
    let res;
    try {
      res = await fetch(endpoint(), { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Access-Code': settings().code || '' }, body: JSON.stringify(body), signal });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new Error(navigator.onLine === false ? 'You are offline. Scanning needs an internet connection.' : 'Could not reach the scanner backend. Check the address in Scanner settings and ALLOWED_ORIGINS.');
    }
    if (!res.ok) { let m = ''; try { m = (await res.json()).error; } catch (_) {} throw new Error(m || 'Backend error ' + res.status + (res.status === 503 ? ' (the file may be too large for the free plan)' : '')); }
    return res;
  }
  async function readStream(res, onProgress) {
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '', text = '', stop = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n'); buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        let ev; try { ev = JSON.parse(line.slice(5)); } catch (_) { continue; }
        if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') { text += ev.delta.text; onProgress(text.length); }
        else if (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason;
        else if (ev.candidates || ev.promptFeedback) {   /* Gemini stream */
          const c = (ev.candidates || [])[0] || {};
          for (const part of (c.content && c.content.parts) || []) if (part.text && !part.thought) { text += part.text; onProgress(text.length); }
          if (c.finishReason) stop = c.finishReason === 'STOP' ? 'end_turn' : c.finishReason === 'MAX_TOKENS' ? 'max_tokens' : 'refusal';
          if (ev.promptFeedback && ev.promptFeedback.blockReason) stop = 'refusal';
        }
        else if (ev.error) throw new Error('AI service error: ' + (ev.error.message || 'unknown'));
        else if (ev.type === 'error') throw new Error('AI service error: ' + ((ev.error && ev.error.message) || 'unknown'));
      }
    }
    if (stop === 'max_tokens') throw new Error('The document is too long to read in one go. Scan it in parts (fewer pages or rows).');
    if (stop === 'refusal') throw new Error('The AI service declined to read this document.');
    const a = text.indexOf('{'), z = text.lastIndexOf('}');
    let data; try { data = JSON.parse(text.slice(a, z + 1)); } catch (_) { throw new Error('The reply was incomplete. Please try again.'); }
    if (!stop) throw new Error('The connection dropped before the reading finished. Please try again.');
    if (!TYPE_LABEL[data.document_type]) data.document_type = 'unknown';
    return data;
  }
  const toBase64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = () => rej(new Error('Could not read the file.')); r.readAsDataURL(blob); });
  /* grey, dim or pencil photos: stretch light and dark apart. Good scans are left as they are. */
  function sharpenContrast(g, w, h) {
    const im = g.getImageData(0, 0, w, h), d = im.data, hist = new Array(256).fill(0);
    const lum = i => (d[i] * 3 + d[i + 1] * 6 + d[i + 2]) / 10 | 0;
    for (let i = 0; i < d.length; i += 4) hist[lum(i)]++;
    const at = share => { let n = 0; for (let v = 0; v < 256; v++) { n += hist[v]; if (n >= share * w * h) return v; } return 255; };
    const lo = at(0.005), hi = at(0.95);
    if (hi - lo < 40 || (lo < 40 && hi > 225)) return;
    const k = 255 / (hi - lo);
    for (let i = 0; i < d.length; i += 4) for (let j = 0; j < 3; j++) d[i + j] = (d[i + j] - lo) * k;   // the array clamps to 0–255
    g.putImageData(im, 0, 0);
  }
  async function preparePayload(file) {
    if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
      if (file.size > MAX_PDF) throw new Error('PDF is larger than 8 MB. Split it or photograph the pages.');
      return { media_type: 'application/pdf', data: await toBase64(file), name: file.name };
    }
    if (file.size > MAX_IMAGE) throw new Error('Image is too large.');
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('This image format cannot be opened. Use JPG or PNG.')); i.src = url; });
      const k = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
      sharpenContrast(g, c.width, c.height);
      const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.85));
      return { media_type: 'image/jpeg', data: await toBase64(blob), name: file.name };
    } finally { URL.revokeObjectURL(url); }
  }
  function scanContext() {
    const dir = directory(), st = billLoad(), cols = new Map();
    dir.map(d => d.tableId).concat(activePaytrackTableId).forEach(t => writableColumns(t).forEach(c => cols.set(c.id, c.title)));
    return { today: getTodayDateStr(), selected_month: selectedPayrollMonth, employees: [...new Set(dir.map(d => d.name).filter(Boolean))],
      columns: [...cols].map(([id, title]) => ({ id, title })), models: st.models.map(m => m.name), clients: st.clients, sizes: st.sizes.map(s => s.label) };
  }

  /* ================= queue ================= */
  let queue = [], active = -1, hint = '', view = 'upload', busy = false, abort = null, seq = 0;

  function addFiles(files) {
    const good = [...files].filter(f => /^(image\/(jpeg|png)|application\/pdf)$/.test(f.type) || /\.(jpe?g|png|pdf)$/i.test(f.name));
    if (good.length < files.length) toast('Only JPG, PNG and PDF files can be scanned.', 'error');
    if (!good.length) return;
    good.forEach(f => queue.push({ n: ++seq, file: f, name: f.name || 'photo.jpg', url: URL.createObjectURL(f), pdf: /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name), status: 'queued', hint }));
    if (!endpoint() || !settings().code) { view = 'settings'; render$(); toast('Set up the scanner backend first.', 'error'); return; }
    view = 'work';
    active = queue.length - good.length;     // always show what was just added
    render$(); pump();
  }
  async function pump() {
    if (busy) return;
    const item = queue.find(q => q.status === 'queued');
    if (!item) return;
    busy = true; item.status = 'reading'; item.error = ''; item.progress = 'Preparing the file…'; item.started = Date.now();
    abort = new AbortController();
    const timer = setInterval(() => { const el = $('#sc-elapsed'); if (el && queue[active]) el.textContent = Math.round((Date.now() - queue[active].started) / 1000) + ' s'; }, 1000);
    const progress = t => { item.progress = t; const el = $('#sc-progress-text'); if (el && queue[active] === item) el.textContent = t; };
    render$();
    try {
      if (!item.payload) item.payload = await preparePayload(item.file);
      progress('Uploading…');
      const res = await post({ action: 'scan', file: item.payload, context: scanContext(), force_type: item.force || null }, abort.signal);
      progress('AI is reading the document…');
      item.model = (res.headers && res.headers.get('X-Model')) || '';
      item.data = await readStream(res, n => progress('AI is extracting the information… (' + (n / 1000).toFixed(1) + ' KB)'));
      item.type = item.force || item.data.document_type;
      item.draft = null;
      item.status = !item.force && (item.type === 'unknown' || item.data.type_confidence === 'low') ? 'askType' : 'ready';
    } catch (e) {
      item.status = e.name === 'AbortError' ? 'cancelled' : 'error';
      item.error = e.message || String(e);
    }
    clearInterval(timer); busy = false; abort = null;
    if (queue.includes(item)) render$();
    pump();
  }
  function rescan(item, type) { item.force = type; item.status = 'queued'; item.draft = null; render$(); pump(); }

  /* ================= saving and undo ================= */
  const snapshot = () => { const o = {}; UNDO_KEYS.forEach(k => { o[k] = localStorage.getItem(k); }); return o; };
  const restore = s => Object.entries(s).forEach(([k, v]) => { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); });
  function includedCount(item) {
    const d = item.draft, t = item.type;
    if (t === 'attendance' && d.others) return d.rows.filter(r => r.include).length + otherRows(d).filter(o => o.save).length;
    if (t === 'attendance' || t === 'production_report') return d.rows.filter(r => r.include).length;
    if (t === 'payroll') return d.persons.reduce((a, p) => a + p.fields.filter(f => f.include).length, 0);
    if (t === 'employee') return d.records.filter(p => p.match === '__new' ? p.create && p.values.name : p.match && p.rows.some(r => r.include)).length;
    return d.items.filter(i => i.include).length;
  }
  function blockers(item) {
    const d = item.draft, t = item.type, out = [];
    if (!includedCount(item)) out.push('Nothing is ticked, so there is nothing to save.');
    if (t === 'attendance' || t === 'production_report') {
      if (d.rows.some(r => r.include && !d.persons[r.p].match)) out.push('Some ticked rows have no employee selected.');
      if (d.rows.some(r => r.include && d.persons[r.p].match && d.persons[r.p].match !== '__new' && !d.persons[r.p].confirmed)) out.push('Confirm the suggested employee matches (tick "Yes, correct").');
      const keys = d.rows.filter(r => r.include).map(r => (d.persons[r.p].match || r.p) + '|' + r.date);
      if (new Set(keys).size !== keys.length) out.push('Two ticked rows are for the same person and date. Keep one.');
    }
    if (t === 'attendance' && d.others) {
      otherRows(d);
      if (!d.date) out.push('To mark the others present, every name on the page needs the same date.');
      // an unmatched name would otherwise be marked present
      if (d.persons.some(p => !p.match || (p.match !== '__new' && !p.confirmed))) out.push('Choose or confirm the employee for every name on the list first.');
      if (d.rows.some(r => r.errors.length)) out.push('Choose a status for every name on the list first.');
    }
    if (t === 'payroll') {
      if (d.persons.some(p => p.fields.some(f => f.include) && !(p.match && (p.match === '__new' || p.confirmed)))) out.push('Select or confirm the employee for every ticked value.');
      if (d.month && d.month !== selectedPayrollMonth && !d.ack) out.push('Tick the month warning at the top.');
    }
    if (t === 'employee' && d.records.some(p => p.rows.some(r => r.include) && p.match !== '__new' && !p.confirmed)) out.push('Confirm the suggested employee matches.');
    if (t === 'receipt' || t === 'invoice') {
      if (d.replaces && !d.ackReplace) out.push('The calculator already has counts. Tick the box to replace them.');
      if (d.dup && d.addToBills && !d.ackDup) out.push('A similar bill is already saved. Tick the box to add it again.');
    }
    return out;
  }
  function confirmSave() {
    const item = queue[active];
    if (!item || item.status !== 'ready') return;
    let b;
    try { HANDLERS[item.type][1](item.draft); b = blockers(item); } catch (e) { console.error(e); alert('Could not check this document, so nothing was saved. ' + e.message); return; }
    if (b.length) { toast(b[0], 'error'); render$(); return; }
    const before = snapshot();
    let result;
    try {
      result = HANDLERS[item.type][2](item.draft);
      learnFrom(item.type, item.draft);
      saveAllData({ silent: true });
    } catch (e) {
      try { localStorage.removeItem(UNDO_KEY); restore(before); } catch (_) {}
      // (removing the old undo copy first frees room for the restore)
      alert('Saving failed, so nothing was changed. ' + e.message); location.reload(); return;
    }
    try { localStorage.setItem(UNDO_KEY, JSON.stringify(before)); } catch (_) { try { localStorage.removeItem(UNDO_KEY); } catch (__) {} }
    try { render(); if (result.tab !== 'bill') switchTab(result.tab); if (result.tab === 'staff') renderStaff(); if (result.tab === 'weaver-production') renderWeaverProduction(); } catch (e) { console.error(e); }
    item.status = 'saved'; item.result = result.message;
    queue.forEach(q => { if (q !== item && q.status === 'ready') q.draft = null; });     // re-check against the new data
    toast(result.message);
    const next = queue.findIndex(q => ['ready', 'askType', 'reading', 'queued', 'error'].includes(q.status));
    if (next >= 0) { active = next; render$(); } else { render$(); closeScanner(); }
  }
  function undo() {
    let s; try { s = JSON.parse(localStorage.getItem(UNDO_KEY) || 'null'); } catch (_) {}
    if (!s) return toast('Nothing to undo.', 'error');
    if (!confirm('Undo the last scanner save? Changes you made by hand after it are undone too.')) return;
    restore(s); localStorage.removeItem(UNDO_KEY); location.reload();
  }

  /* ================= screens ================= */
  const btn = (act, label, cls, extra) => '<button type="button" class="sc-btn ' + (cls || '') + '" data-act="' + act + '" ' + (extra || '') + '>' + label + '</button>';
  const notes = (errors, warns) => errors.map(e => '<div class="sc-err">⚠ ' + esc(e) + '</div>').join('') + warns.map(w => '<div class="sc-warn">' + esc(w) + '</div>').join('');
  const check = (path, on, disabled, label) => '<label class="sc-check"><input type="checkbox" data-f="' + path + '"' + (on ? ' checked' : '') + (disabled ? ' disabled' : '') + ' aria-label="' + esc(label || 'Save this') + '"> ' + (label ? esc(label) : '') + '</label>';
  function input(item, path, value, type, extra) {
    return '<input class="sc-in" data-f="' + path + '" type="' + (type || 'text') + '" dir="auto" value="' + esc(value == null ? '' : value) + '"' + (item.draft.editing ? '' : ' disabled') + (value === '' || value == null ? ' placeholder="' + (/\.(ot|hours|extra)$/.test(path) ? '—' : 'missing') + '"' : '') + ' ' + (extra || '') + '>';
  }
  const select = (path, value, options, disabled, label) => '<select class="sc-in" data-f="' + path + '"' + (disabled ? ' disabled' : '') + ' aria-label="' + esc(label || '') + '">' + options.map(([v, l]) => '<option value="' + esc(v) + '"' + (String(v) === String(value) ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select>';
  function personHead(path, p, allowNew) {
    const dir = directory(), many = paytrackTables.length > 1;
    const opts = [['', '— not matched: choose —']].concat(dir.map(d => [d.id, d.name + (many ? ' (' + d.tableName + ')' : '')]));
    if (allowNew !== false) opts.push(['__new', '+ Add as new employee']);
    const badge = p.match === '__new' ? ['sc-b-new', 'New employee'] : !p.match ? ['sc-b-bad', p.level === 'ambiguous' ? 'Several possible matches' : 'Not found'] : p.confirmed ? ['sc-b-ok', p.level === 'learned' ? 'Matched from your earlier correction' : 'Matched'] : ['sc-b-check', 'Please check'];
    return '<div class="sc-person"><div><div class="sc-name" dir="auto">' + esc(p.written || '(no name)') + '</div><span class="sc-badge ' + badge[0] + '">' + badge[1] + '</span></div>' +
      '<div class="sc-match">' + select(path + '.match', p.match, opts, false, 'Matching employee') +
      (p.match && p.match !== '__new' && !p.confirmed ? check(path + '.confirmed', false, false, 'Yes, correct') : '') + '</div></div>';
  }

  function viewAttendance(item) {
    const d = item.draft;
    const groups = d.persons.map((p, pi) => {
      const rows = d.rows.map((r, i) => ({ r, i })).filter(x => x.r.p === pi);
      return '<div class="sc-card">' + personHead('persons.' + pi, p) + '<div class="sc-scroll"><table class="sc-t"><thead><tr><th>Save</th><th>Date</th><th>Status</th><th>Late</th><th>OT h</th><th>Checks</th></tr></thead><tbody>' +
        rows.map(({ r, i }) => '<tr class="' + (r.errors.length ? 'sc-row-bad' : r.warns.length ? 'sc-row-warn' : '') + '"><td>' + check('rows.' + i + '.include', r.include, r.errors.length) + '</td>' +
          '<td>' + input(item, 'rows.' + i + '.date', r.date, 'date') + '</td>' +
          '<td>' + select('rows.' + i + '.status', r.status, Object.entries(STATUS_LABEL), !item.draft.editing && !item.draft.listOnly && r.status !== 'unclear', 'Status') + '</td>' +
          '<td>' + check('rows.' + i + '.late', r.late, !item.draft.editing, '') + (r.lateMin ? '<small>' + r.lateMin + ' min</small>' : r.arrival ? '<small>' + esc(r.arrival) + '</small>' : '') + '</td>' +
          '<td>' + input(item, 'rows.' + i + '.ot', r.ot, 'number', 'step="0.5" min="0" style="width:70px"') + '</td>' +
          '<td>' + (r.reason ? '<div dir="auto"><b>Reason: ' + esc(r.reason) + '</b></div>' : '') + (r.existing ? '<div class="sc-muted">Now: ' + esc(r.existing) + '</div>' : '') + notes(r.errors, r.warns) + '</td></tr>').join('') + '</tbody></table></div></div>';
    }).join('');
    const sum = attendanceSummary(d), others = otherRows(d);
    const rest = !d.date ? '' : '<div class="sc-card">' + check('others', d.others, false, 'This page lists only the exceptions: mark everyone else present on ' + d.date) +
      (d.others ? '<div class="sc-muted">' + others.filter(o => o.save).length + ' employee(s) will be marked present. Untick anyone who should not be.</div>' +
        others.map(o => '<div dir="auto">' + check('skipped.' + o.entry.id, o.save, !!o.recorded, o.entry.name + (o.recorded ? ' (already recorded: ' + o.recorded + ', not changed)' : '')) + '</div>').join('') : '') + '</div>';
    return rest + groups + (d.blanks ? '<div class="sc-muted">' + d.blanks + ' empty cell(s) on the sheet were ignored.</div>' : '') +
      (sum.length ? '<h4>After saving</h4><div class="sc-scroll"><table class="sc-t"><thead><tr><th>Employee</th><th>Month</th><th>Present</th><th>Absent</th><th>Vacation</th><th>Unpaid</th><th>Late</th><th>OT h</th><th title="Present ÷ (present + absent + unpaid)">Attendance %</th><th>Payroll total</th></tr></thead><tbody>' +
        sum.map(s => '<tr><td dir="auto">' + esc(s.name) + '</td><td>' + s.month + '</td><td>' + s.present + '</td><td>' + s.absent + '</td><td>' + s.vac + '</td><td>' + s.unpaid + '</td><td>' + s.late + '</td><td>' + s.ot + '</td><td>' + (s.pct == null ? '—' : s.pct + '%') + '</td><td>' + (s.before == null ? '' : money(s.before) + ' → ') + '<b>' + money(s.after) + '</b></td></tr>').join('') + '</tbody></table></div>' : '') +
      '<div class="sc-muted">Late arrivals are saved and shown in the tracker. Your payroll formulas have no lateness rule, so they do not change pay.</div>';
  }
  function viewPayroll(item) {
    const d = item.draft, mismatch = d.month && d.month !== selectedPayrollMonth;
    const banner = '<div class="sc-note">' + (d.month ? 'Document month: <b>' + d.month + '</b>. ' : 'No month written on the document. ') + 'Selected payroll month: <b>' + selectedPayrollMonth + '</b>. Typed values such as اساسي and سلفة are not stored per month in PayTrack: saving replaces the current values.' +
      (mismatch ? '<br>' + check('ack', d.ack, false, 'The months differ. I still want to use these values.') : '') + '</div>';
    return banner + d.persons.map((p, pi) => {
      const opts = [['', "— don't save —"]].concat(writableColumns((findEmp(p.match) || {}).tableId || activePaytrackTableId).map(c => [c.id, c.title + (isFormula(c) ? ' (formula: compare only)' : '')]));
      return '<div class="sc-card">' + personHead('persons.' + pi, p) + notes(p.errors, p.warns) + '<div class="sc-scroll"><table class="sc-t"><thead><tr><th>Save</th><th>On the document</th><th>PayTrack column</th><th>Amount</th><th>Current</th><th>Checks</th></tr></thead><tbody>' +
        p.fields.map((f, i) => { const path = 'persons.' + pi + '.fields.' + i; return '<tr class="' + (f.errors.length ? 'sc-row-bad' : f.uncertain ? 'sc-row-warn' : '') + '"><td>' + check(path + '.include', f.include, !f.col || f.formula || f.value == null || f.value < 0) + '</td>' +
          '<td dir="auto">' + esc(f.label) + '</td><td>' + select(path + '.column', f.column, opts, false, 'Column') + '</td><td>' + input(item, path + '.value', f.value, 'number', 'step="any" style="width:110px"') + '</td>' +
          '<td>' + (f.formula ? (f.computed == null ? '' : money(f.computed) + ' (calc.)') : f.current == null ? '' : money(f.current)) + '</td><td>' + notes(f.errors, f.notes) + '</td></tr>'; }).join('') +
        '</tbody></table></div><div class="sc-total">المجموع: ' + (p.before == null ? '' : money(p.before) + ' → ') + '<b>' + money(p.after) + '</b></div></div>';
    }).join('');
  }
  function viewEmployee(item) {
    return item.draft.records.map((p, i) => '<div class="sc-card">' + personHead('records.' + i, p) + notes(p.errors, p.warns) +
      (p.match === '__new' ? '<div class="sc-grid">' + '<label>Name ' + input(item, 'records.' + i + '.values.name', p.values.name) + '</label></div>' + check('records.' + i + '.create', p.create, false, 'Create this employee') : '') +
      '<div class="sc-scroll"><table class="sc-t"><thead><tr><th>Save</th><th>Field</th><th>From document</th><th>Current</th></tr></thead><tbody>' +
      p.rows.map(r => '<tr class="' + (r.uncertain ? 'sc-row-warn' : '') + '"><td>' + check('records.' + i + '.pick.' + r.k, r.include, !r.can) + '</td><td>' + r.label + '</td><td>' + input(item, 'records.' + i + '.values.' + r.k, r.value, r.k === 'start' ? 'date' : r.k === 'salary' ? 'number' : 'text') + (r.uncertain ? '<div class="sc-warn">Unclear: please check</div>' : '') + '</td><td dir="auto">' + esc(r.current || '—') + (r.same ? ' <span class="sc-muted">(same)</span>' : '') + '</td></tr>').join('') +
      '</tbody></table></div>' + (p.other.length ? '<div class="sc-muted">Also found: ' + p.other.map(o => esc(o.label + ': ' + o.value)).join(' · ') + '</div>' + check('records.' + i + '.keepOther', p.keepOther, false, 'Add these to the employee’s notes') : '') +
      (p.missing.length ? '<div class="sc-warn">Missing: ' + esc(p.missing.join(', ')) + '</div>' : '') + '</div>').join('');
  }
  function billName(item, field, listId) {
    const read = item.draft.matched[field];
    return input(item, field, item.draft[field], 'text', 'list="' + listId + '" autocomplete="off"').replace(' disabled', '') +
      (read ? '<small class="sc-warn">Read as "' + esc(read) + '". Matched to your saved list: check it.</small>' : '');
  }
  function viewBill(item) {
    const d = item.draft, st = billLoad();
    const sizes = [['', '— choose size —']].concat(st.sizes.map(s => [s.id, s.label + ' (' + s.area + ' m²)']), [['__new', '+ Add new size']]);
    return '<div class="sc-card"><div class="sc-grid"><label>Customer (المطلوب من السيد)' + billName(item, 'customer', 'bill-clients-list') + '</label><label>Model (الموديل)' + billName(item, 'model', 'bill-models-list') + '</label><label>Grade (فئة)' + input(item, 'grade', d.grade).replace(' disabled', '') + '</label><label>Price per m² (سعر المتر)' + input(item, 'price', d.price, 'number', 'step="any" min="0"').replace(' disabled', '') + '<small class="sc-muted">' + esc(d.priceNote) + '</small></label></div></div>' +
      '<div class="sc-scroll"><table class="sc-t"><thead><tr><th>Fill</th><th>On the document</th><th>Size</th><th>Qty (العدد)</th><th>Unit price</th><th>m²</th><th>Amount</th><th>Checks</th></tr></thead><tbody>' +
      d.items.map((it, i) => { const path = 'items.' + i; return '<tr class="' + (it.errors.length ? 'sc-row-bad' : it.uncertain || (it.nearId && it.sizeId === it.nearId) ? 'sc-row-warn' : '') + '"><td>' + check(path + '.include', it.include, it.errors.some(e => !/^Line total/.test(e))) + '</td>' +
        '<td dir="auto">' + esc(it.desc) + (it.sizeText ? '<div class="sc-muted">' + esc(it.sizeText) + '</div>' : '') + '</td><td>' + select(path + '.sizeId', it.sizeId, sizes, false, 'Size') +
        (it.sizeId === '__new' ? '<input class="sc-in" data-f="' + path + '.newLabel" value="' + esc(it.newLabel) + '" placeholder="Size name"><input class="sc-in" type="number" step="any" data-f="' + path + '.newArea" value="' + esc(it.newArea) + '" placeholder="Area m²">' : '') + '</td>' +
        '<td>' + input(item, path + '.qty', it.qty, 'number', 'step="any" style="width:80px"') + '</td><td>' + (it.unit == null ? '—' : money(it.unit) + (it.basis === 'per_m2' ? ' /m²' : '')) + '</td><td>' + money(it.m2) + '</td><td>' + money(it.amount) + '</td><td>' + notes(it.errors, it.notes) + '</td></tr>'; }).join('') +
      '</tbody></table></div><div class="sc-card"><div class="sc-sum"><span>Total m²</span><b>' + money(d.m2) + '</b><span>Calculator total (this is what gets saved)</span><b>' + money(d.calc) + '</b>' +
      d.discounts.map(x => '<span>' + esc(x.label) + ' (check only)</span><b>−' + (x.amount != null ? money(x.amount) : x.percent != null ? x.percent + '%' : '?') + '</b>').join('') +
      d.charges.map(x => '<span>' + esc(x.label) + ' (check only)</span><b>+' + (x.amount != null ? money(x.amount) : '?') + '</b>').join('') +
      (d.discounts.length || d.charges.length ? '<span>Final total with discounts and charges</span><b>' + money(d.final) + '</b>' : '') +
      (d.total != null ? '<span>Total written on the document</span><b>' + money(d.total) + '</b>' : '') + '</div>' + notes(d.errors, d.warns) +
      (d.newClient ? '<div>' + check('saveClient', d.saveClient, false, 'Save "' + d.customer + '" to your saved clients') + '</div>' : '') +
      (d.newModel ? '<div>' + check('saveModel', d.saveModel, false, 'Save model "' + d.model + '" grade ' + (d.grade || 'A') + ' at ' + r2(d.price) + ' per m² to your Models list') + '</div>' : '') +
      check('addToBills', d.addToBills, false, 'Also add to TOTAL BILLS') +
      (d.replaces ? '<div>' + check('ackReplace', d.ackReplace, false, 'Replace the counts now in the calculator') + '</div>' : '') +
      (d.dup && d.addToBills ? '<div class="sc-err">A bill with the same customer and amount is already saved. ' + check('ackDup', d.ackDup, false, 'Add it again anyway') + '</div>' : '') + '</div>';
  }
  function viewProduction(item) {
    const d = item.draft;
    return d.persons.map((p, pi) => '<div class="sc-card">' + personHead('persons.' + pi, p) + '<div class="sc-scroll"><table class="sc-t"><thead><tr><th>Save</th><th>Date</th><th>Machine</th><th>Bont</th><th>OT hours</th><th>OT bont</th><th>Checks</th></tr></thead><tbody>' +
      d.rows.map((r, i) => ({ r, i })).filter(x => x.r.p === pi).map(({ r, i }) => '<tr class="' + (r.errors.length ? 'sc-row-bad' : r.warns.length ? 'sc-row-warn' : '') + '"><td>' + check('rows.' + i + '.include', r.include, r.errors.length) + '</td><td>' + input(item, 'rows.' + i + '.date', r.date, 'date') + '</td><td>' + input(item, 'rows.' + i + '.machine', r.machine) + '</td><td>' + input(item, 'rows.' + i + '.bont', r.bont, 'number', 'style="width:80px"') + '</td><td>' + input(item, 'rows.' + i + '.hours', r.hours, 'number', 'style="width:70px"') + '</td><td>' + input(item, 'rows.' + i + '.extra', r.extra, 'number', 'style="width:80px"') + '</td><td>' + notes(r.errors, r.warns) + '</td></tr>').join('') +
      '</tbody></table></div></div>').join('');
  }
  function viewTables(item) {
    const t = list(item.data.tables);
    return '<div class="sc-note">PayTrack has no section for this kind of document, so nothing is saved into it. You can check the data and download it.</div>' +
      (t.length ? t.map(x => '<div class="sc-card"><h4 dir="auto">' + esc(x.title) + '</h4><div class="sc-scroll"><table class="sc-t"><thead><tr>' + list(x.headers).map(h => '<th dir="auto">' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' + list(x.rows).map(r => '<tr>' + list(r).map(c => '<td dir="auto">' + esc(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div></div>').join('') + btn('csv', '⬇ Download as CSV', 'sc-primary') : '<div class="sc-muted">No table was found.</div>');
  }
  function csv() {
    const item = queue[active];
    const cell = v => { let s = String(v == null ? '' : v); if (/^[=+\-@\t]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
    const text = list(item.data.tables).map(t => [[t.title], list(t.headers), ...list(t.rows)].map(r => list(r).map(cell).join(',')).join('\r\n')).join('\r\n\r\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' })); a.download = 'scan.csv'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function viewUpload() {
    return '<div class="sc-drop" id="sc-drop"><div class="sc-big">📸</div><h3>' + (hint ? 'Scan ' + TYPE_LABEL[hint].toLowerCase() : 'Scan any document') + '</h3><p class="sc-muted">Attendance sheets, receipts, invoices, payroll and employee papers, production reports. Arabic or English, printed or handwritten. The type is recognised automatically.</p>' +
      '<div class="sc-actions"><label class="sc-btn sc-primary">📷 Take photo<input type="file" accept="image/*" capture="environment" data-files></label><label class="sc-btn">📁 Upload images / PDF<input type="file" accept="image/jpeg,image/png,application/pdf,.jpg,.jpeg,.png,.pdf" multiple data-files></label></div>' +
      '<p class="sc-muted">Files are sent over HTTPS to your own backend and on to the AI service (Google Gemini) for reading. Employee names, client names, column titles, sizes and model names are sent with them to help matching. Nothing changes until you confirm.</p></div>' +
      (localStorage.getItem(UNDO_KEY) ? '<div class="sc-actions">' + btn('undo', '↩ Undo last scanner save') + '</div>' : '');
  }
  function viewSettings() {
    const s = settings();
    return '<div class="sc-card"><h3>Scanner settings</h3><p class="sc-muted">The backend keeps the secret AI key. Enter its address and the access code you chose (see SETUP-AI-SCANNER.md).</p>' +
      '<label>Backend address<input class="sc-in" id="sc-url" type="url" dir="ltr" placeholder="https://paytrack-scanner.yourname.workers.dev" value="' + esc(s.url || window.PAYTRACK_SCAN_ENDPOINT || '') + '"></label>' +
      '<label>Access code<input class="sc-in" id="sc-code" type="password" dir="ltr" autocomplete="off" value="' + esc(s.code || '') + '"></label>' +
      '<div class="sc-actions">' + btn('save-settings', 'Save and test', 'sc-primary') + btn('upload', 'Back') + '</div><div id="sc-test" role="status"></div></div>' +
      '<div class="sc-card"><h3>Learned from your corrections</h3><p class="sc-muted">' + learnedCount() + ' remembered. When you fix an employee, payroll column, size, model, grade or customer and save, PayTrack uses your fix next time. Numbers and dates are read fresh each time.</p>' +
      (learnedCount() ? '<div class="sc-actions">' + btn('forget', 'Forget all') + '</div>' : '') + '</div>';
  }
  async function saveSettings() {
    const url = $('#sc-url').value.trim(), code = $('#sc-code').value, out = $('#sc-test');
    if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(url)) { out.innerHTML = '<div class="sc-err">The address must start with https://</div>'; return; }
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ url, code }));
    out.textContent = 'Testing…';
    try {
      const r = await (await post({ action: 'ping' })).json();
      out.innerHTML = '<div class="sc-ok">✓ Connected (model ' + esc(r.model) + '). The AI key itself is checked on your first scan.</div>';
      const waiting = queue.findIndex(q => q.status === 'queued');
      if (waiting >= 0) { active = waiting; view = 'work'; render$(); pump(); }
    } catch (e) { out.innerHTML = '<div class="sc-err">' + esc(e.message) + '</div>'; }
  }

  function viewWork() {
    const item = queue[active];
    if (!item) return viewUpload();
    const chips = queue.length > 1 ? '<div class="sc-chips">' + queue.map((q, i) => btn('pick', ({ queued: '…', reading: '⏳', ready: '●', askType: '?', saved: '✓', error: '⚠', cancelled: '✕' })[q.status] + ' ' + esc(q.name), i === active ? 'sc-on' : '', 'data-i="' + i + '"')).join('') + '</div>' : '';
    const preview = '<div class="sc-preview" data-item="' + item.n + '">' + (item.pdf ? '<iframe src="' + item.url + '" title="Original document"></iframe>' : '<img src="' + item.url + '" alt="Original document">') + '<a href="' + item.url + '" target="_blank" rel="noopener">Open original full size</a></div>';
    let body = '', foot = '';
    if (item.status === 'queued' || item.status === 'reading') {
      body = '<div class="sc-loading" role="status"><div class="sc-bar"><i></i></div><p id="sc-progress-text">' + esc(item.status === 'queued' ? 'Waiting for the previous file…' : item.progress) + '</p><p class="sc-muted"><span id="sc-elapsed"></span> Large sheets can take a minute or two.</p></div>';
      foot = btn('cancel', '❌ Cancel');
    } else if (item.status === 'error' || item.status === 'cancelled') {
      body = '<div class="sc-err sc-boxed">' + (item.status === 'error' ? '⚠ ' + esc(item.error) : 'Cancelled. Nothing was saved.') + '</div>';
      foot = btn('retry', '↻ Try again', 'sc-primary') + btn('settings', '⚙ Settings') + btn('cancel', 'Remove');
    } else if (item.status === 'saved') {
      body = '<div class="sc-ok sc-boxed">✓ ' + esc(item.result) + '</div>';
      foot = btn('close', 'Done', 'sc-primary') + btn('upload', 'Scan another') + btn('undo', '↩ Undo');
    } else if (item.status === 'askType') {
      body = '<div class="sc-note">I could not identify this document with confidence' + (item.type !== 'unknown' ? ' (it looks like: ' + TYPE_LABEL[item.type] + ')' : '') + '. What is it?</div><div class="sc-actions">' +
        Object.keys(TARGET).map(t => btn('type', TYPE_LABEL[t], t === item.type ? 'sc-primary' : '', 'data-t="' + t + '"')).join('') + '</div>';
      foot = btn('cancel', '❌ Cancel');
    } else {
      const h = HANDLERS[item.type];
      if (h) { if (!item.draft) item.draft = h[0](item.data); h[1](item.draft); }
      const unread = list(item.data.unreadable);
      body = '<div class="sc-head"><div><b>' + TYPE_LABEL[item.type] + '</b> → ' + TARGET[item.type] + (item.data.handwritten ? ' · handwritten' : '') + (item.model ? ' · read by ' + esc(item.model) : '') + '<div class="sc-muted" dir="auto">' + esc(item.data.summary) + '</div>' +
        (item.hint && item.hint !== item.type && !(item.hint === 'receipt' && item.type === 'invoice') ? '<div class="sc-warn">You started from ' + TYPE_LABEL[item.hint].toLowerCase() + ', but this looks like something else.</div>' : '') + '</div>' +
        '<label class="sc-muted">Wrong type? ' + '<select class="sc-in" data-type>' + Object.keys(TARGET).map(t => '<option value="' + t + '"' + (t === item.type ? ' selected' : '') + '>' + TYPE_LABEL[t] + '</option>').join('') + '</select></label></div>' +
        (/lite/.test(item.model || '') ? '<div class="sc-note sc-note-warn">The stronger AI models were busy, so a lighter one read this. It is weaker with handwriting: check every value, or scan again later.</div>' : '') +
        (unread.length ? '<div class="sc-note sc-note-warn"><b>Parts that could not be read:</b>' + unread.map(u => '<div dir="auto">• ' + esc(u.where) + ': ' + esc(u.reason) + '</div>').join('') + '</div>' : '') +
        (h && !(item.draft.rows || item.draft.persons || item.draft.records || item.draft.items || []).length ? '<div class="sc-note">No records of this type were found. Check the type above, or take a clearer picture.</div>' : '') +
        (!h ? viewTables(item) : ({ attendance: viewAttendance, payroll: viewPayroll, employee: viewEmployee, receipt: viewBill, invoice: viewBill, production_report: viewProduction })[item.type](item));
      if (h) {
        const n = includedCount(item), b = blockers(item);
        foot = '<span class="sc-muted">' + n + ' item(s) ticked</span>' + (b.length ? '<span class="sc-why" role="alert">⚠ Not saved yet: ' + esc(b[0]) + '</span>' : '') + btn('confirm', '✅ CONFIRM & SAVE', 'sc-confirm') + btn('edit', item.draft.editing ? '✔ Done editing' : '✏️ EDIT INFORMATION') + btn('cancel', '❌ CANCEL');
      } else foot = btn('cancel', 'Close this file');
    }
    return chips + '<div class="sc-split">' + preview + '<div class="sc-result">' + body + '</div></div><div class="sc-foot">' + foot + '</div>';
  }

  function render$() {
    const root = document.getElementById('sc-root');
    if (!root || root.hidden) return;
    const box = $('.sc-body', root), scroller = $('.sc-result', root) || box, top = scroller.scrollTop, focus = document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute('data-f');
    const html = view === 'settings' ? viewSettings() : view === 'work' ? viewWork() : viewUpload();
    const shown = view === 'work' && queue[active] ? $('.sc-preview[data-item="' + queue[active].n + '"]', box) : null;
    if (shown) {
      const next = document.createElement('div'); next.innerHTML = html;
      ['.sc-result', '.sc-foot'].forEach(c => { $(c, box).innerHTML = $(c, next).innerHTML; });
      const chips = $('.sc-chips', box), fresh = $('.sc-chips', next);
      if (chips && fresh) chips.innerHTML = fresh.innerHTML; else if (chips) chips.remove(); else if (fresh) box.prepend(fresh);
    } else box.innerHTML = html;
    (($('.sc-result', root)) || box).scrollTop = top;
    if (focus) { const el = box.querySelector('[data-f="' + focus + '"]'); if (el) el.focus({ preventScroll: true }); }
  }

  /* ================= events ================= */
  function setPath(obj, path, value) { const k = path.split('.'); let o = obj; for (let i = 0; i < k.length - 1; i++) o = o[k[i]]; o[k[k.length - 1]] = value; return o; }
  function onChange(ev) {
    const t = ev.target;
    if (t.hasAttribute('data-files')) { addFiles(t.files); t.value = ''; return; }
    const item = queue[active];
    if (!item) return;
    if (t.hasAttribute('data-type')) {
      if (confirm('Read this document again as "' + TYPE_LABEL[t.value] + '"? Your edits to this file are lost.')) rescan(item, t.value); else render$();
      return;
    }
    const path = t.getAttribute('data-f');
    if (!path || !item.draft) return;
    let value = t.type === 'checkbox' ? t.checked : t.value;
    if (/\.(ot|lateMin|value|qty|bont|hours|extra)$|^price$/.test(path)) value = num(value);
    else if (/\.values\.|^(customer|model|grade)$|\.(machine|addAs)$/.test(path)) value = clean(value);
    if (path.startsWith('skipped.')) { item.draft.skip[path.slice(8)] = !t.checked; if (pressing) redraw = true; else render$(); return; }
    if (path === 'others') { item.draft.others = !!value; if (pressing) redraw = true; else render$(); return; }
    const d = item.draft, parts = path.split('.'), owner = setPath(d, path, value);
    if (item.type === 'invoice' || item.type === 'receipt') {
      if (path === 'price') { d.priceFrom = value > 0 ? 'typed' : ''; d.priceNote = 'Typed by you'; }
      if (path === 'customer' || path === 'model') delete d.matched[path];
      const st = billLoad(), before = d.price;
      if (path === 'model') { const m = findModel(st, d.model); if (m) d.model = String(m.name); }
      if (path === 'customer') d.customer = st.clients.find(c => tokenise(c) === tokenise(d.customer)) || d.customer;
      if (path === 'model' || path === 'grade') priceFromModel(d, st);
      if (pressing && d.price !== before) priceMoved = d.price;
    }
    if (parts[parts.length - 1] === 'match') {
      owner.confirmed = !!value && value !== '__new'; owner.level = value ? 'manual' : 'none'; delete owner.created;
      if (parts[0] === 'records') { owner.pick = {}; owner.create = null; }
      else if (parts[0] === 'persons') { if (item.type === 'payroll') owner.fields.forEach(f => { f.column = guessColumn(f.src, (findEmp(value) || {}).tableId || activePaytrackTableId); f.include = null; }); else d.rows.forEach(r => { if (String(r.p) === parts[1]) r.include = null; }); }
    } else if (parts[parts.length - 1] === 'confirmed') {
      if (parts[0] === 'records') owner.pick = {};
      else if (item.type === 'payroll') owner.fields.forEach(f => { f.include = null; });
      else d.rows.forEach(r => { if (String(r.p) === parts[1]) r.include = null; });
    } else if (parts.length > 1 && !['include', 'create', 'keepOther'].includes(parts[parts.length - 1]) && parts[parts.length - 2] !== 'pick') {
      // a value the user typed or chose counts as checked by the user
      if ('uncertain' in owner && !Array.isArray(owner.uncertain)) { owner.uncertain = false; owner.include = null; }
      if (parts[0] === 'records' && parts[2] === 'values') { const r = d.records[+parts[1]]; r.uncertain = r.uncertain.filter(k => k !== parts[3]); delete r.pick[parts[3]]; }
      if (parts[0] === 'items' || parts[2] === 'fields' || parts[0] === 'rows') owner.include = null;
    }
    // redrawing while a button is being pressed would swallow that press
    if (pressing) redraw = true; else render$();
  }
  let pressing = false, redraw = false, priceMoved = null;
  function onPress(ev) { pressing = !!ev.target.closest('[data-act]'); priceMoved = null; }
  function onRelease() { pressing = false; if (redraw) { redraw = false; setTimeout(render$, 0); } }
  function onClick(ev) {
    const b = ev.target.closest('[data-act]');
    if (!b) return;
    const act = b.getAttribute('data-act'), item = queue[active];
    if (act === 'confirm' && priceMoved != null) { toast('Price changed to ' + priceMoved + ' per m². Check it, then press Confirm again.', 'error'); priceMoved = null; render$(); return; }
    if (act === 'close') closeScanner();
    else if (act === 'settings') { view = 'settings'; render$(); }
    else if (act === 'upload') { view = 'upload'; render$(); }
    else if (act === 'save-settings') saveSettings();
    else if (act === 'forget') { if (confirm('Forget everything learned from your corrections?')) { localStorage.removeItem(LEARN_KEY); render$(); } }
    else if (act === 'pick') { active = +b.getAttribute('data-i'); render$(); }
    else if (act === 'edit') { item.draft.editing = !item.draft.editing; render$(); }
    else if (act === 'confirm') confirmSave();
    else if (act === 'undo') undo();
    else if (act === 'csv') csv();
    else if (act === 'type') rescan(item, b.getAttribute('data-t'));
    else if (act === 'retry') { item.status = 'queued'; render$(); pump(); }
    else if (act === 'cancel') {
      if (item.status === 'reading' && abort) abort.abort();
      URL.revokeObjectURL(item.url); queue.splice(active, 1);
      active = Math.min(active, queue.length - 1); if (!queue.length) view = 'upload';
      render$(); toast('Cancelled. Nothing was saved.');
    }
  }

  function openScanner(type) {
    hint = type || '';
    let root = document.getElementById('sc-root');
    if (!root) {
      root = document.createElement('div'); root.id = 'sc-root'; root.hidden = true;
      root.innerHTML = '<div class="sc-panel" role="dialog" aria-modal="true" aria-label="AI Document Scanner"><div class="sc-top"><b>📸 AI DOCUMENT SCANNER</b><span><button type="button" class="sc-x" data-act="upload" title="Add files">＋</button><button type="button" class="sc-x" data-act="settings" title="Settings">⚙</button><button type="button" class="sc-x" data-act="close" title="Close">✕</button></span></div><div class="sc-body"></div></div>';
      document.body.appendChild(root);
      root.addEventListener('change', onChange);
      root.addEventListener('pointerdown', onPress);
      document.addEventListener('pointerup', onRelease); document.addEventListener('pointercancel', onRelease);
      root.addEventListener('click', onClick);
      root.addEventListener('dragover', e => { e.preventDefault(); });
      root.addEventListener('drop', e => { e.preventDefault(); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); });
    }
    root.hidden = false;
    // a button on a page starts a new upload; the central button returns to unfinished files
    view = !type && queue.some(q => !['saved', 'cancelled'].includes(q.status)) ? 'work' : 'upload';
    render$();
    if (endpoint() && settings().code) pump();
  }
  function closeScanner() { const r = document.getElementById('sc-root'); if (r) r.hidden = true; }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeScanner(); });

  /* "Late" badge for the attendance table (called from renderAttendanceTable) */
  window.scLateBadge = function (emp, date) {
    const log = getAttendanceLogForHistory(emp, date);
    if (!log || !log.late || !/^Present/.test(log.status || '')) return '';
    return '<div class="sc-late">⏰ Late' + (log.lateMinutes ? ' ' + Number(log.lateMinutes) + ' min' : '') + (log.arrivalTime ? ' (' + esc(log.arrivalTime) + ')' : '') + '</div>';
  };
  window.openAIScanner = openScanner;

  /* ================= buttons on the existing pages ================= */
  function mount() {
    const css = document.createElement('style');
    css.textContent = CSS;
    document.head.appendChild(css);
    const make = (label, type, cls) => { const b = document.createElement('button'); b.type = 'button'; b.className = cls || 'sc-open'; b.textContent = label; b.setAttribute('data-sc-open', type); b.addEventListener('click', () => openScanner(type)); return b; };
    const home = $('#paytrack-home header');
    if (home) { const w = document.createElement('span');     /* a span, so the banner's div styles do not apply */ w.className = 'sc-hero'; w.appendChild(make('📸 AI DOCUMENT SCANNER', '')); home.appendChild(w); }
    const nav = $('aside nav');
    if (nav) { const b = make('📸 AI Scanner', '', 'sc-nav w-full flex items-center gap-3 px-4 py-3 text-slate-400 hover:bg-slate-800 hover:text-white rounded-lg font-medium transition'); nav.appendChild(b); }
    const att = $('#attendance-view > header > div:nth-child(2)'); if (att) att.appendChild(make('📸 SCAN ATTENDANCE SHEET', 'attendance'));
    const pay = $('#payroll-view > header > div:nth-child(2)'); if (pay) pay.appendChild(make('📄 SCAN PAYROLL DOCUMENT', 'payroll'));
    const bill = $('#bill-view > div:first-child > div:last-child'); if (bill) bill.appendChild(make('🧾 SCAN RECEIPT / INVOICE', 'receipt'));
    const staff = $('#staff-view > div:first-child > div:last-child'); if (staff) staff.appendChild(make('🪪 SCAN EMPLOYEE DOCUMENT', 'employee'));
    try { renderAttendanceTable(); } catch (_) {}
  }

  const CSS = `
.sc-open{display:inline-flex;align-items:center;gap:8px;background:var(--ac,#315cf5);color:var(--ac-on,#fff);border:0;border-radius:8px;padding:10px 16px;font-weight:700;font-size:14px;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,.12);transition:transform .15s,filter .15s}
.sc-open:hover{filter:brightness(.92);transform:translateY(-1px)}
#paytrack-home header{flex-wrap:wrap}.sc-hero{display:flex;flex-basis:100%;justify-content:center;margin-top:16px}#paytrack-home .sc-hero .sc-open{width:auto!important;margin:0!important;background:var(--ac,#315cf5)!important;color:var(--ac-on,#fff)!important;border:0!important;font-size:16px;padding:14px 26px;border-radius:12px}
.sc-late{display:inline-block;margin-top:4px;font-size:11px;font-weight:700;color:#92400e;background:#fef3c7;border-radius:999px;padding:2px 8px}
#toast-container{z-index:130!important}
#sc-root .sc-why{color:#be123c;font-weight:700;flex-basis:100%}
#sc-root{position:fixed;inset:0;z-index:120;background:rgba(15,23,42,.62);display:flex;align-items:center;justify-content:center;padding:14px;animation:sc-fade .18s}
#sc-root[hidden]{display:none}
.sc-panel{--sc-bg:#fff;--sc-soft:#f8fafc;--sc-line:#e2e8f0;--sc-text:#0f172a;--sc-muted:#64748b;background:var(--sc-bg);color:var(--sc-text);width:100%;max-width:1280px;height:min(92vh,100%);border-radius:16px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.4);animation:sc-up .22s}
body.dark-mode .sc-panel{--sc-bg:#111827;--sc-soft:#1a2435;--sc-line:#2b374b;--sc-text:#e2e8f0;--sc-muted:#94a3b8}
.sc-top{display:flex;justify-content:space-between;align-items:center;padding:12px 18px;background:var(--sc-soft);border-bottom:1px solid var(--sc-line)}
.sc-x{border:0;background:none;color:var(--sc-muted);font-size:19px;cursor:pointer;padding:4px 10px}
.sc-body{flex:1;min-height:0;display:flex;flex-direction:column;overflow:auto;padding:14px;gap:10px}
.sc-split{flex:1;min-height:0;display:grid;grid-template-columns:minmax(240px,34%) 1fr;gap:14px}
.sc-preview{min-height:0;display:flex;flex-direction:column;gap:6px;text-align:center;font-size:12px}
.sc-preview img{width:100%;flex:1;min-height:0;object-fit:contain;background:var(--sc-soft);border:1px solid var(--sc-line);border-radius:10px}
.sc-preview iframe{width:100%;flex:1;border:1px solid var(--sc-line);border-radius:10px}.sc-preview a{color:var(--ac,#315cf5);font-weight:700}
.sc-result{min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px}.sc-result>*{flex:none}
.sc-head{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap}
.sc-card{border:1px solid var(--sc-line);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:8px}
.sc-person{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center}.sc-name{font-weight:800;font-size:16px}
.sc-match{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.sc-badge{font-size:11px;font-weight:700;border-radius:999px;padding:2px 9px}.sc-b-ok{background:#d1fae5;color:#065f46}.sc-b-check{background:#fef3c7;color:#92400e}.sc-b-bad{background:#ffe4e6;color:#9f1239}.sc-b-new{background:#dbeafe;color:#1e40af}
.sc-scroll{overflow-x:auto}.sc-t{width:100%;border-collapse:collapse;font-size:13px}.sc-t th{text-align:start;font-size:11px;text-transform:uppercase;color:var(--sc-muted);padding:6px;background:var(--sc-soft);white-space:nowrap}
.sc-t td{padding:5px 6px;border-top:1px solid var(--sc-line);vertical-align:top}.sc-row-bad td{background:rgba(244,63,94,.09)}.sc-row-warn td{background:rgba(245,158,11,.11)}
.sc-in{border:1px solid var(--sc-line);border-radius:7px;padding:6px 8px;background:var(--sc-bg);color:var(--sc-text);font-size:13px;max-width:100%}.sc-in:disabled{background:var(--sc-soft);opacity:.85}
label .sc-in{display:block;width:100%;margin-top:3px}.sc-match .sc-in{min-width:180px}
.sc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;font-size:12px;font-weight:700}
.sc-check{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;cursor:pointer}.sc-check input{width:18px;height:18px;accent-color:var(--ac,#315cf5)}
.sc-muted{color:var(--sc-muted);font-size:12px}.sc-err{color:#e11d48;font-size:12px;font-weight:700}.sc-warn{color:#b45309;font-size:12px}.sc-ok{color:#059669;font-weight:700}
.sc-boxed{border:1px solid currentColor;border-radius:10px;padding:14px;font-size:14px}
.sc-note{background:var(--sc-soft);border:1px solid var(--sc-line);border-radius:10px;padding:10px 12px;font-size:13px}.sc-note-warn{border-color:#f59e0b}
.sc-total{text-align:end;font-size:15px}.sc-sum{display:grid;grid-template-columns:1fr auto;gap:4px 14px;font-size:14px}
.sc-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--sc-line);background:var(--sc-bg);color:var(--sc-text);border-radius:9px;padding:10px 15px;font-weight:700;font-size:13px;cursor:pointer}
.sc-btn input[type=file]{position:absolute;width:1px;height:1px;opacity:0}.sc-btn:focus-within{outline:2px solid var(--ac,#315cf5)}
.sc-primary,.sc-btn.sc-on{background:var(--ac,#315cf5);color:var(--ac-on,#fff);border-color:transparent}.sc-confirm{background:#059669;color:#fff;border-color:transparent}
.sc-actions{display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:8px}
.sc-foot{display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:flex-end;border-top:1px solid var(--sc-line);padding-top:10px}.sc-foot>.sc-muted{margin-inline-end:auto}
.sc-chips{display:flex;gap:6px;overflow-x:auto;flex:none}.sc-chips .sc-btn{white-space:nowrap;padding:6px 10px}
.sc-drop{margin:auto;max-width:620px;text-align:center;border:2px dashed var(--sc-line);border-radius:16px;padding:30px 22px}.sc-big{font-size:44px}.sc-drop h3{font-size:20px;font-weight:800;margin:6px 0}
.sc-loading{text-align:center;padding:30px 10px}.sc-bar{height:8px;background:var(--sc-soft);border-radius:99px;overflow:hidden;margin-bottom:12px}.sc-bar i{display:block;height:100%;width:40%;background:var(--ac,#315cf5);border-radius:99px;animation:sc-slide 1.3s ease-in-out infinite}
@keyframes sc-slide{0%{transform:translateX(-100%)}100%{transform:translateX(260%)}}@keyframes sc-fade{from{opacity:0}}@keyframes sc-up{from{transform:translateY(14px);opacity:0}}
@media(max-width:800px){#sc-root{padding:0}.sc-panel{height:100%;border-radius:0}.sc-split{display:flex;flex-direction:column;overflow:auto}.sc-preview{flex:none;height:34vh}.sc-result{overflow:visible;flex:none}.sc-foot .sc-btn{flex:1}.sc-foot .sc-confirm{flex-basis:100%}}
@media(prefers-reduced-motion:reduce){#sc-root,.sc-panel,.sc-bar i{animation:none}}
@media print{#sc-root,.sc-hero,.sc-open,.sc-nav{display:none!important}}
`;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();

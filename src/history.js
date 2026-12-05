// Load history: one point per minute (average and maximum of CPU / RAM, average network speed, disk fill, GPU and the
// heaviest process while the PC was loaded), kept for 7 days in history.json next to settings.json. Local only, no process
// paths or command lines are stored, only a short executable name. Fed from the existing metrics loop: no extra queries.
const fs = require('fs'), path = require('path');

const MINUTE = 60e3, KEEP_MS = 7 * 24 * 3600e3, FLUSH_MS = 5 * MINUTE, MAX_POINTS = KEEP_MS / MINUTE + 10;
// what the panel can ask for: period -> width of one window, so a graph never holds more than ~170 points
const PERIODS = { 1: [3600e3, MINUTE], 6: [6 * 3600e3, 5 * MINUTE], 24: [24 * 3600e3, 15 * MINUTE], 168: [KEEP_MS, 3600e3] };
// a stored point: [minute start ms, cpu avg, cpu max, ram avg, ram max, rx B/s avg, tx B/s avg, disk fill %, gpu avg or null, heaviest process or null]
const T = 0, CPU = 1, CPUMAX = 2, RAM = 3, RAMMAX = 4, RX = 5, TX = 6, DISK = 7, GPU = 8, TOP = 9, LEN = 10;

let file = null, pts = [], cur = null, dirty = false, enabled = true, lastFlush = 0;

const num = v => typeof v === 'number' && isFinite(v);
const r1 = v => Math.round(v * 10) / 10;
const cleanName = s => (typeof s === 'string' ? s.split(/[\\/]/).pop().replace(/[:*?"<>|\r\n\t]/g, '').slice(0, 40) : '') || null;   // a file name only, never a path

// Pure: a stored point is valid only if every number really is a number (a damaged file must not break the graph)
function validPoint(p) {
  if (!Array.isArray(p) || p.length !== LEN || !num(p[T]) || p[T] <= 0) return false;
  for (const i of [CPU, CPUMAX, RAM, RAMMAX, RX, TX, DISK]) if (!num(p[i])) return false;
  return (p[GPU] === null || num(p[GPU])) && (p[TOP] === null || typeof p[TOP] === 'string');
}
// Pure: text of the file -> sorted valid points, never throws
function parse(text) {
  try {
    const j = JSON.parse(text);
    if (!j || j.v !== 1 || !Array.isArray(j.pts)) return [];
    return j.pts.filter(validPoint).sort((a, b) => a[T] - b[T]).slice(-MAX_POINTS);
  } catch { return []; }
}
const trim = (list, now) => { const from = now - KEEP_MS; let i = 0; while (i < list.length && list[i][T] < from) i++; return i ? list.slice(i) : list; };

// Pure: the samples of one minute -> one stored point. s: {n, cpu, cpuMax, ram, ramMax, rx, tx, disk, gpu, gpuN, tops: Map(name -> count)}
function fold(minute, s) {
  let top = null, best = 0; for (const [k, v] of s.tops) if (v > best) { best = v; top = k; }
  return [minute, r1(s.cpu / s.n), r1(s.cpuMax), r1(s.ram / s.n), r1(s.ramMax), Math.round(s.rx / s.n), Math.round(s.tx / s.n), r1(s.disk), s.gpuN ? r1(s.gpu / s.gpuN) : null, top];
}
const fresh = () => ({ n: 0, cpu: 0, cpuMax: 0, ram: 0, ramMax: 0, rx: 0, tx: 0, disk: 0, gpu: 0, gpuN: 0, tops: new Map() });

// Pure: stored points (plus the unfinished minute) -> windows of the requested period; a window with no data is {t} alone (a gap)
function series(list, period, now) {
  const spec = PERIODS[period]; if (!spec) return null;
  const [span, win] = spec, from = Math.floor((now - span) / win) * win, end = Math.floor(now / win) * win;
  const groups = new Map();
  for (const p of list) { if (p[T] < from) continue; const k = Math.floor(p[T] / win) * win; (groups.get(k) || groups.set(k, []).get(k)).push(p); }
  const avg = (a, i) => r1(a.reduce((x, p) => x + p[i], 0) / a.length), max = (a, i) => Math.max(...a.map(p => p[i]));
  const out = [];
  for (let t = from; t <= end; t += win) {
    const a = groups.get(t);
    if (!a) { out.push({ t }); continue; }
    const g = a.filter(p => p[GPU] !== null), tops = new Map();
    for (const p of a) if (p[TOP]) tops.set(p[TOP], (tops.get(p[TOP]) || 0) + 1);
    out.push({ t, cpu: avg(a, CPU), cpuMax: max(a, CPUMAX), ram: avg(a, RAM), ramMax: max(a, RAMMAX), rx: Math.round(avg(a, RX)), tx: Math.round(avg(a, TX)), disk: a[a.length - 1][DISK], gpu: g.length ? avg(g, GPU) : null, top: [...tops].sort((x, y) => y[1] - x[1])[0]?.[0] || null });
  }
  return { period, win, from, points: out };
}

// Pure: the facts of a period from the minute points: the highest CPU peak, the average, who loaded the PC most often and the
// longest run of minutes in a row with CPU or RAM at or above warn. Less than 5 minutes of data: nothing worth saying (null).
function summarize(list, from, warn) {
  const a = list.filter(p => p[T] >= from);
  if (a.length < 5) return null;
  let peak = a[0], sum = 0, run = 0, runFrom = 0, lastHot = -1, best = { n: 0, from: 0 };
  const tops = new Map();
  for (const p of a) {
    sum += p[CPU];
    if (p[CPUMAX] > peak[CPUMAX]) peak = p;
    if (p[TOP]) tops.set(p[TOP], (tops.get(p[TOP]) || 0) + 1);
    if (p[CPU] >= warn || p[RAM] >= warn) {
      if (run && p[T] - lastHot === MINUTE) run++; else { run = 1; runFrom = p[T]; }
      lastHot = p[T]; if (run > best.n) best = { n: run, from: runFrom };
    } else run = 0;
  }
  const top = [...tops].sort((x, y) => y[1] - x[1])[0];
  return { minutes: a.length, peak: { v: peak[CPUMAX], t: peak[T] }, avg: r1(sum / a.length), top: top ? { name: top[0], min: top[1] } : null, streak: best.n >= 2 ? { min: best.n, from: best.from } : null };
}

function init(dir) {
  file = path.join(dir, 'history.json');
  try { pts = trim(parse(fs.readFileSync(file, 'utf8')), Date.now()); } catch { pts = []; }
  cur = null; dirty = false; lastFlush = Date.now();
}
function finish() { if (cur && cur.s.n) { pts.push(fold(cur.minute, cur.s)); dirty = true; } cur = null; }
// One sample of the metrics loop. top: name of the heaviest process while the PC is loaded (or null).
function record(x, now = Date.now()) {
  if (!enabled || !num(x.cpu) || !num(x.ram)) return;
  const minute = Math.floor(now / MINUTE) * MINUTE;
  if (cur && cur.minute !== minute) { finish(); pts = trim(pts, now); }
  if (!cur) cur = { minute, s: fresh() };
  const s = cur.s; s.n++; s.cpu += x.cpu; s.ram += x.ram; s.cpuMax = Math.max(s.cpuMax, x.cpu); s.ramMax = Math.max(s.ramMax, x.ram);
  s.rx += num(x.rx) ? x.rx : 0; s.tx += num(x.tx) ? x.tx : 0; s.disk = num(x.disk) ? x.disk : s.disk;
  if (num(x.gpu)) { s.gpu += x.gpu; s.gpuN++; }
  const t = cleanName(x.top); if (t) s.tops.set(t, (s.tops.get(t) || 0) + 1);
}
// atomic: a half-written file would lose the whole history
function flush(force = false, now = Date.now()) {
  if (force) finish();   // on quit the minute in progress is kept too
  if (!file || !dirty || (!force && now - lastFlush < FLUSH_MS)) return false;
  try {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, pts })); fs.renameSync(tmp, file);
    dirty = false; lastFlush = now; return true;
  } catch { return false; }
}
function get(period, now = Date.now()) {
  const list = cur && cur.s.n ? [...pts, fold(cur.minute, cur.s)] : pts;
  return series(list, period, now);
}
function summary(period, warn, now = Date.now()) {
  const spec = PERIODS[period]; if (!spec) return null;
  const list = cur && cur.s.n ? [...pts, fold(cur.minute, cur.s)] : pts;
  return summarize(list, now - spec[0], num(warn) ? warn : 70);
}
// off: stop recording (the stored data stays until clear()); on: record again
function setEnabled(on) { enabled = !!on; if (!enabled) { cur = null; } }
function clear() { pts = []; cur = null; dirty = false; if (file) { try { fs.unlinkSync(file); } catch { } try { fs.unlinkSync(file + '.tmp'); } catch { } } }
const count = () => pts.length;

module.exports = { init, record, flush, get, summary, summarize, setEnabled, clear, count, parse, fold, fresh, series, trim, validPoint, PERIODS, KEEP_MS, MINUTE, FLUSH_MS };

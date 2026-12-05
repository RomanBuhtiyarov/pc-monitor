// Which processes load the disk: per-process I/O counters through typeperf (no PowerShell, no admin rights),
// running only while the panel is open. Windows counts every I/O of a process here (files, pipes, network, devices),
// not only the disk, so the figures are a pointer to the culprit, not an exact disk meter.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const EVERY = 2, SAMPLES = 30, MIN_GAP = 10000, MAX_STARTS = 3, WINDOW_MS = 75000, STALE_MS = 15000, RETRY_MS = 30000;
// A wildcard is expanded once when typeperf starts, so a process that starts later is not seen until typeperf is restarted:
// after SAMPLES rows at the latest, and earlier (note) when the process list shows a process it does not know. Every start costs about
// 0.9 s of CPU, so early restarts keep MIN_GAP apart and at most MAX_STARTS starts happen in any WINDOW_MS (under 1% of a 4-core PC even when processes keep starting).
const COUNTERS = [String.raw`\Process(*)\IO Read Bytes/sec`, String.raw`\Process(*)\IO Write Bytes/sec`, String.raw`\Process(*)\ID Process`];
const MIN_BPS = 1e5, SHOW = 5;
const state = { status: 'wait', rows: [], seq: 0 };   // status: wait | ok | error; rows: [{pid, name, read, write}] busiest first
let child = null, parser = null, lastAt = 0, failedAt = 0, startedAt = 0, known = null, pending = null, starts = [];
const IGNORE = new Set(['powershell.exe', 'pwsh.exe', 'conhost.exe', 'typeperf.exe', 'cmd.exe', 'netstat.exe', 'tasklist.exe', 'wmic.exe', 'wmiprvse.exe']);

const fields = line => (line.match(/"[^"]*"/g) || []).map(s => s.slice(1, -1));
const num = s => { const v = parseFloat(String(s).replace(',', '.')); return isFinite(v) && v > 0 ? v : 0; };

// Pure: a stateful parser. Feed it typeperf output in any chunks; it returns the finished samples, each one
// [{pid, name, read, write}] for the processes that did any I/O. typeperf ends a row only when the next one starts,
// so a row counts as finished as soon as it has as many values as the header has columns.
function makeParser() {
  let buf = '', cols = null;
  const header = line => {
    const f = fields(line); if (f.length < 4) return null;
    const c = f.slice(1).map(h => { const m = /Process\((.*)\)\\([^\\]+)$/.exec(h); const k = m && ({ 'IO Read Bytes/sec': 'r', 'IO Write Bytes/sec': 'w', 'ID Process': 'id' })[m[2]]; return k ? { inst: m[1], k } : null; });
    return c.some(x => x && x.k === 'id') ? c : null;
  };
  const row = f => {
    const by = new Map();
    for (let i = 0; i < cols.length; i++) { const c = cols[i]; if (!c || c.inst === '_Total') continue; const e = by.get(c.inst) || { id: 0, r: 0, w: 0 }; e[c.k] = num(f[i + 1]); by.set(c.inst, e); }
    const out = new Map(), pids = new Set();
    for (const [inst, e] of by) {
      const pid = Math.round(e.id); if (pid > 4) pids.add(pid); if (!(pid > 4) || !(e.r + e.w > 0)) continue;
      const o = out.get(pid); if (o) { o.read += e.r; o.write += e.w; } else out.set(pid, { pid, name: inst.replace(/#\d+$/, ''), read: e.r, write: e.w });
    }
    const list = [...out.values()].sort((a, b) => b.read + b.write - (a.read + a.write)).slice(0, 30);
    Object.defineProperty(list, 'pids', { value: pids });   // every process typeperf knows, not only the busy ones
    return list;
  };
  return chunk => {
    buf += chunk; const rows = [], parts = buf.split(/\r?\n/); buf = parts.pop();
    const take = (line, ended) => {
      if (!line.startsWith('"')) return true;
      if (!cols) { if (!ended) return false;   // the header is trusted only once its line has ended
        if (/^"\(PDH-CSV/.test(line) || /Process\(/.test(line)) cols = header(line); return true; }
      const f = fields(line); if (f.length !== cols.length + 1) return false;   // incomplete (or a stray line)
      rows.push(row(f)); return true;
    };
    for (const l of parts) take(l, true);
    if (buf && take(buf)) buf = '';
    if (buf.length > 4e6) buf = '';
    return rows;
  };
}

// Pure: the rows worth showing, with names and projects from the process scan (lookup(pid) -> {name, project} | null)
function top(rows, lookup) {
  return rows.filter(r => r.read + r.write >= MIN_BPS).slice(0, SHOW).map(r => { const k = (lookup && lookup(r.pid)) || {}; return { pid: r.pid, name: k.name || r.name, project: k.project || null, read: r.read, write: r.write }; });
}

function drop(file) { try { fs.unlinkSync(file); } catch { } }
// Pure: processes from the scan that typeperf does not know yet (its own children and helper tools do not count).
function fresh(list, knownPids, selfPid) {
  return (list || []).filter(p => p.pid > 4 && !knownPids.has(p.pid) && p.parentPid !== selfPid && p.pid !== selfPid && !IGNORE.has(String(p.name).toLowerCase())).map(p => p.pid);
}
// Call after every process scan: restarts typeperf early when an unknown process has appeared.
// Pure: how long until another start is allowed (0 = now), given the times of the last starts
function wait(starts, now, gap = MIN_GAP, max = MAX_STARTS, win = WINDOW_MS) {
  const recent = starts.filter(t => now - t < win);
  let w = recent.length ? Math.max(0, recent[recent.length - 1] + gap - now) : 0;
  if (recent.length >= max) w = Math.max(w, recent[recent.length - max] + win - now);
  return w;
}
function renew() {
  const c = child; if (!c) return; clearTimeout(pending); pending = null;
  child = null; parser = null; clearInterval(c.poll); c.once('exit', () => drop(c.file)); c.kill();
  start();
}
function note(list, selfPid) {
  if (!child || !known || !fresh(list, known, selfPid).length) return false;
  const w = wait(starts, Date.now());
  if (w <= 0) { renew(); return true; }
  if (!pending) pending = setTimeout(() => { pending = null; renew(); }, w + 50);   // too soon after the last start: do it as soon as the pause is over
  return false;
}
function stop() { const c = child; child = null; parser = null; known = null; clearTimeout(pending); pending = null; if (c) { clearInterval(c.poll); c.once('exit', () => drop(c.file)); c.kill(); } }
function fail() { stop(); failedAt = Date.now(); Object.assign(state, { status: 'error', rows: [] }); }
// typeperf writes to a pipe one field at a time (a 1200-column row takes seconds), but to a file at once, so the file is read.
function start() {
  const file = path.join(os.tmpdir(), 'pc-monitor-io-' + process.pid + '.csv');
  drop(file);
  const c = spawn('typeperf', [...COUNTERS, '-si', String(EVERY), '-sc', String(SAMPLES), '-o', file, '-y'], { windowsHide: true, stdio: 'ignore' });
  const p = makeParser(); let got = false, pos = 0;
  child = c; parser = p; lastAt = startedAt = Date.now(); c.file = file; starts = [...starts.filter(t => startedAt - t < WINDOW_MS), startedAt];
  const read = () => {
    if (c !== child) return;
    let fd; try { fd = fs.openSync(file, 'r'); } catch { return; }
    try {
      const size = fs.fstatSync(fd).size; if (size <= pos) return;
      const buf = Buffer.alloc(size - pos); const n = fs.readSync(fd, buf, 0, buf.length, pos); pos += n;
      for (const r of p(buf.toString('latin1', 0, n))) { got = true; known = r.pids; lastAt = Date.now(); Object.assign(state, { status: 'ok', rows: r }); state.seq++; }
    } catch { } finally { fs.closeSync(fd); }
  };
  c.poll = setInterval(read, 1000);
  const gone = () => { if (c !== child) return; read(); clearInterval(c.poll); drop(file); if (got) { child = null; start(); } else fail(); };   // finished its samples: start the next round; never produced anything: error
  c.on('error', () => { if (c === child) fail(); }); c.on('exit', gone);
}
// Call often: starts, stops, restarts a silent process and retries after a failure.
function sync(wanted) {
  if (!wanted) { if (child) stop(); failedAt = 0; Object.assign(state, { status: 'wait', rows: [] }); return; }
  if (child) { if (Date.now() - lastAt > STALE_MS) fail(); return; }
  if (Date.now() - failedAt >= RETRY_MS) start();
}

module.exports = { state, sync, stop, note, fresh, wait, makeParser, top, MIN_BPS, MIN_GAP };

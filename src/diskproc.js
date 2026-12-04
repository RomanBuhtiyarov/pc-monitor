// Which processes load the disk: per-process I/O counters through typeperf (no PowerShell, no admin rights),
// running only while the panel is open. Windows counts every I/O of a process here (files, pipes, network, devices),
// not only the disk, so the figures are a pointer to the culprit, not an exact disk meter.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const EVERY = 2, SAMPLES = 15, STALE_MS = 15000, RETRY_MS = 30000;
// A wildcard is expanded once when typeperf starts, so it is restarted after SAMPLES rows to pick up new processes.
const COUNTERS = [String.raw`\Process(*)\IO Read Bytes/sec`, String.raw`\Process(*)\IO Write Bytes/sec`, String.raw`\Process(*)\ID Process`];
const MIN_BPS = 1e5, SHOW = 5;
const state = { status: 'wait', rows: [], seq: 0 };   // status: wait | ok | error; rows: [{pid, name, read, write}] busiest first
let child = null, parser = null, lastAt = 0, failedAt = 0;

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
    const out = new Map();
    for (const [inst, e] of by) {
      const pid = Math.round(e.id); if (!(pid > 4) || !(e.r + e.w > 0)) continue;
      const o = out.get(pid); if (o) { o.read += e.r; o.write += e.w; } else out.set(pid, { pid, name: inst.replace(/#\d+$/, ''), read: e.r, write: e.w });
    }
    return [...out.values()].sort((a, b) => b.read + b.write - (a.read + a.write)).slice(0, 30);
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
function stop() { const c = child; child = null; parser = null; if (c) { clearInterval(c.poll); c.once('exit', () => drop(c.file)); c.kill(); } }
function fail() { stop(); failedAt = Date.now(); Object.assign(state, { status: 'error', rows: [] }); }
// typeperf writes to a pipe one field at a time (a 1200-column row takes seconds), but to a file at once, so the file is read.
function start() {
  const file = path.join(os.tmpdir(), 'pc-monitor-io-' + process.pid + '.csv');
  drop(file);
  const c = spawn('typeperf', [...COUNTERS, '-si', String(EVERY), '-sc', String(SAMPLES), '-o', file, '-y'], { windowsHide: true, stdio: 'ignore' });
  const p = makeParser(); let got = false, pos = 0;
  child = c; parser = p; lastAt = Date.now(); c.file = file;
  const read = () => {
    if (c !== child) return;
    let fd; try { fd = fs.openSync(file, 'r'); } catch { return; }
    try {
      const size = fs.fstatSync(fd).size; if (size <= pos) return;
      const buf = Buffer.alloc(size - pos); const n = fs.readSync(fd, buf, 0, buf.length, pos); pos += n;
      for (const r of p(buf.toString('latin1', 0, n))) { got = true; lastAt = Date.now(); Object.assign(state, { status: 'ok', rows: r }); state.seq++; }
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

module.exports = { state, sync, stop, makeParser, top, MIN_BPS };

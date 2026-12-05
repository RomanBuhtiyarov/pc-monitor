// Logic test for the port list and the disk counters: node tools/test-monitor.js
const assert = require('assert');
const fs = require('fs');
const ports = require('../src/ports');
const disk = require('../src/disk');
const { portList } = require('../src/procs');

const out = [
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       100',
  '  TCP    [::]:5173              [::]:0                 LISTENING       100',
  '  TCP    127.0.0.1:3000         0.0.0.0:0              ПРОСЛУШИВАНИЕ   200',
  '  TCP    [::1]:9000             [::]:0                 LISTENING       300',
  '  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4',
  '  TCP    127.0.0.1:50000        127.0.0.1:3000         ESTABLISHED     999',
].join('\r\n');
const found = ports.parse(out);
assert.deepStrictEqual(found.map(p => [p.port, p.pid, p.public]), [[445, 4, true], [3000, 200, false], [5173, 100, true], [9000, 300, false]]);

const proc = (pid, name, parentPid = 1) => ({ pid, parentPid, name, cmd: '', memRss: 2048, started: Date.now() - 600000 });
const list = [proc(100, 'node.exe'), proc(200, 'com.docker.backend.exe'), proc(300, 'spooler.exe'), proc(process.pid, 'electron.exe'), proc(777, 'node.exe', process.pid)];
const rows = portList([...found, { port: 8000, pid: 777, public: false }], list, [], [], []);
const by = port => rows.find(r => r.port === port);
assert(by(5173).dev && !by(5173).lock && by(5173).ageMin === 10);
assert.strictEqual(by(3000).lock, 'Docker / WSL'); assert(by(3000).dev, 'popular port is shown by default');
assert.strictEqual(by(445).lock, 'системный'); assert(!by(445).dev);
assert(!by(9000).dev && !by(9000).lock);
assert.strictEqual(by(8000).lock, 'PC Monitor', 'own processes are never offered');

// typeperf writes a row in pieces and ends it only when the next one starts
const head = '"(PDH-CSV 4.0)","\\\\PC\\PhysicalDisk(_Total)\\Disk Read Bytes/sec","\\\\PC\\PhysicalDisk(_Total)\\Disk Write Bytes/sec"';
let r = disk.parse(head + '\r\n"11/27/2026 12:03:04.575"'); assert.strictEqual(r.rows.length, 0);
r = disk.parse(r.rest + ',"0.000000"'); assert.strictEqual(r.rows.length, 0);
r = disk.parse(r.rest + ',"288821.290777"'); assert.deepStrictEqual(r.rows, [{ read: 0, write: 288821.290777 }]);
r = disk.parse(r.rest + '\r\n"11/27/2026 12:03:06.584","22421,5","467275"'); assert.deepStrictEqual(r.rows, [{ read: 22421.5, write: 467275 }]);
// pinned ports: cleaned, capped, and only the local address is ever produced
assert.deepStrictEqual(ports.cleanFavs([3000, '3001', 3000, 0, 70000, 1.5, null, 80]), [3000, 80]);
assert.deepStrictEqual(ports.cleanFavs('x'), []);
assert.strictEqual(ports.cleanFavs(Array.from({ length: 30 }, (_, i) => i + 1)).length, ports.MAX_FAV);
assert.strictEqual(ports.localUrl(5173), 'http://localhost:5173');
for (const bad of ['5173', '5173@evil.com', 0, 65536, -1, 1.5, null, undefined, {}]) assert.strictEqual(ports.localUrl(bad), null, 'rejects ' + String(bad));

// per-process I/O: typeperf header with three counters per process, rows finished by their value count
const update = require('../src/update');
const diskproc = require('../src/diskproc');
const inst = ['Idle', 'System', 'chrome', 'chrome#1', 'robocopy', '_Total'];
const hdr = ['"(PDH-CSV 4.0)"', ...['IO Read Bytes/sec', 'IO Write Bytes/sec', 'ID Process'].flatMap(k => inst.map(i => `"\\\\PC\\Process(${i})\\${k}"`))].join(',');
const mkRow = (t, read, write, ids) => '"' + t + '",' + [...read, ...write, ...ids].map(v => `"${v}"`).join(',');
const ids = [0, 4, 100, 200, 300, 0];
const feed = diskproc.makeParser();
assert.deepStrictEqual(feed(hdr + '\r\n'), []);
let got = feed(mkRow('12/04/2026 10:00:00.000', [0, 0, 1000, 5e6, 2e7, 3e7], [0, 0, 0, 2e5, 1e6, 2e7], ids));   // no newline yet: complete anyway
assert.strictEqual(got.length, 1);
assert.deepStrictEqual(got[0].map(r => [r.pid, r.name, r.read, r.write]), [[300, 'robocopy', 2e7, 1e6], [200, 'chrome', 5e6, 2e5], [100, 'chrome', 1000, 0]]);
const row2 = mkRow('12/04/2026 10:00:02.000', [0, 0, 0, 0, 7e6, 0], [0, 0, 0, 0, 0, 0], ids);
assert.deepStrictEqual(feed('\r\n' + row2.slice(0, 60)), []);
got = feed(row2.slice(60) + '\r\n'); assert.deepStrictEqual(got.map(r => r.map(x => x.pid)), [[300]]);   // split chunks, a partial row waits for the rest
assert.deepStrictEqual(diskproc.makeParser()('"12/04/2026 10:00:04.000","1"\r\n'), [], 'rows before a header are ignored');
{   // a long header arrives in pieces: it must not be taken before its line has ended
  const p = diskproc.makeParser();
  for (let i = 0; i < hdr.length; i += 700) assert.deepStrictEqual(p(hdr.slice(i, i + 700)), []);
  const out = p('\r\n' + mkRow('12/04/2026 10:00:00.000', [0, 0, 1000, 5e6, 2e7, 3e7], [0, 0, 0, 2e5, 1e6, 2e7], ids));
  assert.deepStrictEqual(out.map(r => r.map(x => x.pid)), [[300, 200, 100]]);
}
const shown = diskproc.top([{ pid: 300, name: 'robocopy', read: 2e7, write: 1e6 }, { pid: 200, name: 'chrome', read: 5e4, write: 2e4 }], pid => pid === 300 ? { name: 'robocopy.exe', project: 'semi' } : null);
assert.deepStrictEqual(shown, [{ pid: 300, name: 'robocopy.exe', project: 'semi', read: 2e7, write: 1e6 }], 'below 100 KB/s is hidden, names and projects come from the scan');

// a process that typeperf does not know yet is a reason to restart it; the app's own helpers and tools are not
assert.deepStrictEqual([...got[0].pids].sort((a, b) => a - b), [100, 200, 300], 'the parser keeps every pid of the row');
const seen = new Set([100, 200, 300]);
const lst = [{ pid: 100, name: 'chrome.exe', parentPid: 1 }, { pid: 500, name: 'robocopy.exe', parentPid: 1 }, { pid: 501, name: 'powershell.exe', parentPid: 1 }, { pid: 502, name: 'node.exe', parentPid: 77 }, { pid: 77, name: 'electron.exe', parentPid: 1 }, { pid: 3, name: 'x', parentPid: 1 }];
assert.deepStrictEqual(diskproc.fresh(lst, seen, 77), [500], 'only unknown, not own children / helpers / own process');
assert.deepStrictEqual(diskproc.fresh([], seen, 77), []); assert.deepStrictEqual(diskproc.fresh(null, seen, 77), []);
assert.strictEqual(diskproc.note(lst, 77), false, 'nothing runs, nothing to restart');
// start budget: 10 s apart, three starts per 75 s
assert.strictEqual(diskproc.wait([], 1e6), 0); assert.strictEqual(diskproc.wait([1e6 - 4000], 1e6), 6000);
assert.strictEqual(diskproc.wait([1e6 - 50000, 1e6 - 30000, 1e6 - 12000], 1e6), 25000, 'three starts in the last minute: wait until the oldest leaves the window');
assert.strictEqual(diskproc.wait([1e6 - 130000, 1e6 - 80000, 1e6 - 15000], 1e6), 0, 'old starts do not count');

// history: minute points, windows for the panel, a 7 day limit, a damaged file, an atomic write
const history = require('./../src/history'), os = require('os'), path = require('path');
{
  const M = history.MINUTE, t0 = Math.floor(Date.now() / M) * M - 3 * 3600e3;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-hist-'));
  try {
    history.init(dir); assert.strictEqual(history.count(), 0);
    // two minutes of samples: averages, maxima, the most frequent heavy process, a gap, then one more minute
    history.record({ cpu: 10, ram: 50, rx: 100, tx: 10, disk: 40, gpu: null, top: null }, t0);
    history.record({ cpu: 30, ram: 60, rx: 300, tx: 30, disk: 41, gpu: 20, top: 'chrome.exe' }, t0 + 2000);
    history.record({ cpu: 20, ram: 55, rx: 200, tx: 20, disk: 41, gpu: 40, top: 'chrome.exe' }, t0 + 4000);
    history.record({ cpu: 95, ram: 80, rx: 0, tx: 0, disk: 42, gpu: null, top: 'C:\\evil\\a|b.exe' }, t0 + M + 1000);
    history.record({ cpu: 5, ram: 40, rx: 0, tx: 0, disk: 42, top: null }, t0 + 5 * M);   // minutes 2-4 are missing: a gap
    assert.strictEqual(history.count(), 2, 'two minutes are finished, the third is still being collected');
    const s1 = history.get(1, t0 + 5 * M + 1000);
    const byT = Object.fromEntries(s1.points.map(p => [p.t, p]));
    assert.deepStrictEqual([byT[t0].cpu, byT[t0].cpuMax, byT[t0].ram, byT[t0].ramMax, byT[t0].rx, byT[t0].gpu, byT[t0].top], [20, 30, 55, 60, 200, 30, 'chrome.exe']);
    assert.strictEqual(byT[t0 + M].top, 'ab.exe', 'a path never reaches the file: only the file name is kept');
    assert.deepStrictEqual(byT[t0 + 2 * M], { t: t0 + 2 * M }, 'a minute without data is an empty point: the graph breaks there');
    assert.strictEqual(byT[t0 + 5 * M].cpu, 5, 'the unfinished minute is part of the answer');
    assert.strictEqual(s1.points.length, 61, 'the 1 hour graph has one point per minute');
    assert.strictEqual(history.get(6, t0 + 5 * M).win, 5 * M); assert.strictEqual(history.get(24, t0 + 5 * M).win, 15 * M); assert.strictEqual(history.get(168, t0 + 5 * M).win, 3600e3);
    assert.strictEqual(history.get(5, t0), null, 'an unknown period is refused');
    const s6 = history.get(6, t0 + 5 * M), data = s6.points.filter(p => p.cpu != null);
    assert.strictEqual(Math.max(...data.map(p => p.cpuMax)), 95, 'a longer window keeps the highest maximum, not the average'); assert(data.length <= 2 && data.every(p => p.cpu <= p.cpuMax));
    // writing: not at every point, atomic, and it comes back after a restart
    assert.strictEqual(history.flush(false, Date.now()), false, 'no write before the interval has passed');
    assert.strictEqual(history.flush(true), true); assert(!fs.existsSync(path.join(dir, 'history.json.tmp')));
    history.init(dir); assert.strictEqual(history.count(), 3, 'the history survives a restart, with the minute that was in progress');
    // 7 days: older points are dropped on load
    const old = [Date.now() - 8 * 24 * 3600e3, 1, 1, 1, 1, 0, 0, 1, null, null], fine = [Date.now() - 3600e3, 1, 1, 1, 1, 0, 0, 1, null, null];
    fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify({ v: 1, pts: [old, fine] }));
    history.init(dir); assert.strictEqual(history.count(), 1);
    // damaged files never throw and start an empty history
    for (const bad of ['', '{', 'null', '{"v":2,"pts":[]}', '{"v":1,"pts":"x"}', '{"v":1,"pts":[[1,"a"],[null],5,{"t":1}]}']) { fs.writeFileSync(path.join(dir, 'history.json'), bad); history.init(dir); assert.strictEqual(history.count(), 0, 'damaged: ' + bad); }
    assert(!history.validPoint([Date.now(), NaN, 1, 1, 1, 0, 0, 1, null, null]) && !history.validPoint([Date.now(), 1, 1, 1, 1, 0, 0, 1, null]));
    // switched off: nothing is recorded; clear() removes the file
    history.init(dir); history.setEnabled(false); history.record({ cpu: 1, ram: 1 }, t0); history.record({ cpu: 1, ram: 1 }, t0 + 2 * M); assert.strictEqual(history.count(), 0);
    history.setEnabled(true); history.record({ cpu: 1, ram: 1 }, t0); history.record({ cpu: 1, ram: 1 }, t0 + 2 * M); history.flush(true); assert(fs.existsSync(path.join(dir, 'history.json')));
    history.clear(); assert.strictEqual(history.count(), 0); assert(!fs.existsSync(path.join(dir, 'history.json')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// update check: versions, pre-releases, and what may be opened
assert(update.newer('0.13.0', '0.12.0') && update.newer('v0.100.0', '0.13.0') && update.newer('1.0.0', '0.99.99'));
assert(!update.newer('0.12.0', '0.12.0') && !update.newer('0.11.9', '0.12.0') && !update.newer('0.13.0-beta.1', '0.12.0') && !update.newer(null, '0.12.0') && !update.newer('0.13.0', 'x'));
assert.deepStrictEqual(update.fromRelease({ tag_name: 'v0.13.0', html_url: update.PAGE + 'releases/tag/v0.13.0' }), { version: '0.13.0', url: update.PAGE + 'releases/tag/v0.13.0' });
assert.strictEqual(update.fromRelease({ tag_name: 'v0.13.0', draft: true }), null);
assert.strictEqual(update.fromRelease({ tag_name: 'v0.13.0', prerelease: true }), null);
assert.strictEqual(update.fromRelease({ tag_name: 'nightly' }), null);
assert.strictEqual(update.fromRelease({ tag_name: 'v0.13.0', html_url: 'https://evil.example/x' }).url, update.PAGE + 'releases/latest', 'a foreign address is replaced by the release page');
assert.strictEqual(update.safeUrl('https://evil.example/'), null);
(async () => {
  assert.deepStrictEqual(await update.check(async () => ({ tag_name: 'v0.13.0' })), { ok: true, info: { version: '0.13.0', url: update.PAGE + 'releases/latest' } });
  assert.deepStrictEqual(await update.check(async () => { throw new Error('offline'); }), { ok: false });
  assert.deepStrictEqual(await update.check(async () => null), { ok: false });
  console.log('monitor: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });

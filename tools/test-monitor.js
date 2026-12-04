// Logic test for the port list and the disk counters: node tools/test-monitor.js
const assert = require('assert');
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

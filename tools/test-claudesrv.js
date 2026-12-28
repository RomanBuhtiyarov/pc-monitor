// Checks for the forgotten-server rules (no Windows calls needed).
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const ports = require('../src/ports'), srv = require('../src/claudesrv');

const out = ['  TCP    127.0.0.1:3000   0.0.0.0:0   LISTENING   200',
  '  TCP    127.0.0.1:3000   127.0.0.1:51000   ESTABLISHED   200',
  '  TCP    127.0.0.1:51000  127.0.0.1:3000    ESTABLISHED   900',
  '  TCP    127.0.0.1:8000   0.0.0.0:0   LISTENING   300'].join('\r\n');
assert.deepStrictEqual(ports.parse(out).map(p => [p.port, p.conns || 0]), [[3000, 1], [8000, 0]]);

const now = Date.parse('2026-12-28T12:00:00Z'), old = now - 3 * 3600e3;
const proc = (pid, parentPid, name, extra) => ({ pid, parentPid, name, started: old, cpu: 0, ...extra });
const list = [proc(10, 1, 'claude.exe'), proc(20, 10, 'cmd.exe'), proc(200, 20, 'node.exe'), proc(300, 10, 'python.exe'), proc(400, 1, 'node.exe'), proc(500, 10, 'node.exe', { started: now - 600e3 })];
const rows = () => [{ port: 3000, pid: 200, conns: 1 }, { port: 8000, pid: 300 }, { port: 9000, pid: 400 }, { port: 9001, pid: 500 }];
assert.deepStrictEqual(srv.annotate(rows(), list, [], now).map(r => r.forgotten || null), [null, 'возможно забытый сервер Claude', null, null]);

const note = o => srv.parseNote(JSON.stringify({ v: 1, pid: 300, port: 8000, startedAt: new Date(old + 1000).toISOString(), session: 's', purpose: 'x'.repeat(500), ...o }));
assert.strictEqual(note({}).purpose.length, 120);
assert.strictEqual(note({ v: 2 }), null); assert.strictEqual(note({ port: '8000' }), null); assert.strictEqual(srv.parseNote('{'), null);
const flag = n => srv.annotate(rows(), list, [n], now)[1];
assert.strictEqual(flag(note({ keepUntil: new Date(now + 3600e3).toISOString() })).forgotten, undefined, 'kept on purpose');
assert.strictEqual(flag(note({ keepUntil: new Date(now - 1000).toISOString() })).forgotten, 'забытый сервер Claude');
assert.strictEqual(flag(note({ startedAt: new Date(old - 3600e3).toISOString() })).claude, undefined, 'a reused PID does not inherit a note');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srv-'));
const put = (name, body) => fs.writeFileSync(path.join(dir, name), body);
put('300.json', JSON.stringify({ v: 1, pid: 300, port: 8000, startedAt: new Date(old).toISOString() }));
put('999.json', '{}'); put('keep.txt', 'x');
assert.strictEqual(srv.readNotes([], dir, now + 3600e3).length, 1); assert.ok(fs.existsSync(path.join(dir, '999.json')), 'an empty process list deletes nothing');
assert.strictEqual(srv.readNotes(list, dir, Date.now() + 3600e3).length, 1);
assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['300.json', 'keep.txt']);
fs.rmSync(dir, { recursive: true, force: true });
console.log('claudesrv: all checks passed');

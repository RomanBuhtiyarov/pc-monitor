// Logic test for the guardian and the Claude helper (no Windows, no network): node tools/test-guardian.js
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { create, analyze, decide, memTrend, norm, OPT } = require('../src/guardian');
const { redact } = require('../src/agent');

const M = 60e3, T0 = 1.8e12;
const track = (fn, minutes = 12, every = M / 2) => ({ firstSeen: T0 - 3600e3, samples: Array.from({ length: minutes * M / every }, (_, i) => ({ at: T0 - (minutes * M / every - 1 - i) * every, ...fn(i) })) });
const P = (cpu, mem, ram = 50) => ({ cpu, mem, cpuAvg: 0, ram });

// ---- pure scoring ----
assert.deepStrictEqual(analyze(track(() => ({ cpu: 3, memMB: 300 })), T0, P(false, false), null, 16384), [], 'a quiet process is fine');
let f = analyze(track(() => ({ cpu: 60, memMB: 400 })), T0, P(true, false), null, 16384);
assert.strictEqual(f[0].kind, 'cpu_hog'); assert(f[0].score >= 0.7);
assert.strictEqual(decide(f[0], 'balanced', null, null, null), 'auto_lower', 'first step is the reversible one');
assert.strictEqual(decide(f[0], 'balanced', null, 2 * M, null), 'ignore', 'wait for the lower priority to work');
assert.strictEqual(decide(f[0], 'balanced', null, 6 * M, null), 'propose_close', 'did not help: offer to close');
assert.strictEqual(decide(f[0], 'autopilot', null, 6 * M, null), 'review', 'autopilot: Claude decides on a live process');
assert.strictEqual(decide(f[0], 'autopilot', 'trusted', 6 * M, null), 'auto_close');
assert.strictEqual(decide(f[0], 'balanced', 'important', null, null), 'propose_lower', 'important: proposals only');
assert.strictEqual(decide(f[0], 'advise', null, null, null), 'propose_lower');
f = analyze(track(() => ({ cpu: 30, memMB: 400 })), T0, P(false, false), null, 16384);
assert(f.length && decide(f[0], 'balanced', null, null, null) === 'ignore', 'the PC copes: load is just work');
// a 10-minute scan interval still sees a hog (the window grows with the gap)
f = analyze(track(() => ({ cpu: 70, memMB: 400 }), 40, 10 * M), T0, P(true, false), null, 16384);
assert.strictEqual(f[0] && f[0].kind, 'cpu_hog');
// leak: steady +60 MB/min vs a saw that only looks big
f = analyze(track(i => ({ cpu: 1, memMB: 900 + i * 30 })), T0, P(false, true, 92), null, 16384);
assert(f.some(x => x.kind === 'leak'), 'steady growth is a leak');
assert(memTrend(track(i => ({ cpu: 1, memMB: 1200 + (i % 2 ? 300 : -300) })).samples, T0 - 10 * M).slope < 5, 'a saw is not a leak');
assert(!analyze(track(i => ({ cpu: 1, memMB: 1200 + (i % 2 ? 300 : -300) })), T0, P(false, false), null, 16384).some(x => x.kind === 'leak'));
// hung: grace first, then close (balanced) / propose (advise, important) / never touch
f = analyze(track(() => ({ cpu: 0, memMB: 700 })), T0, P(false, false), 60e3, 16384);
assert.strictEqual(decide(f[0], 'balanced', null, null, 60e3), 'ignore', 'a minute of "Not Responding" may be a long save');
assert.strictEqual(decide(f[0], 'balanced', null, null, 3 * M), 'auto_close');
assert.strictEqual(decide(f[0], 'advise', null, null, 3 * M), 'propose_close');
assert.strictEqual(decide(f[0], 'balanced', 'important', null, 3 * M), 'propose_close');
assert.strictEqual(decide(f[0], 'autopilot', 'never', null, 3 * M), 'ignore');
// just started: load at start-up is normal
const young = track(() => ({ cpu: 60, memMB: 400 }), 1.5); young.firstSeen = T0 - 90e3;
f = analyze(young, T0, P(true, false), null, 16384);
assert(!f.length || decide(f[0], 'balanced', null, null, null) === 'ignore');
assert.strictEqual(norm('Vavilon_Bot.EXE '), 'vavilon_bot');

// ---- engine with fake OS ----
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-guard-')), file = path.join(dir, 'guardian.json');
  const prio = new Map(), closed = [], notes = [];
  let running = new Set([10, 20, 30, 40]);
  const actions = { LOW: 10, getPriority: pid => prio.get(pid) || 0, setPriority: (pid, p) => prio.set(pid, p), alive: pid => running.has(pid),
    close: async (pid, force) => { closed.push([pid, force]); if (force || pid !== 30) running.delete(pid); return true; } };
  const g = create({ file, actions, notify: (t) => notes.push(t), opts: { restoreAfterMs: 2 * M } });
  const start = T0 - 3600e3;
  const scan = (now, over = {}) => ({
    list: [{ pid: 10, parentPid: 1, name: 'hog.exe', cpu: 60, memRss: 400 * 1024, started: start }, { pid: 20, parentPid: 1, name: 'frozen.exe', cpu: 0, memRss: 700 * 1024, started: start },
      { pid: 30, parentPid: 1, name: 'python.exe', cpu: 55, memRss: 500 * 1024, started: start }, { pid: 40, parentPid: 1, name: 'csrss.exe', cpu: 90, memRss: 10 * 1024, started: start },
      ...(over.extra || [])].filter(p => running.has(p.pid) || p.pid > 100).map(p => ({ ...p, ...(over[p.pid] || {}) })),
    nr: new Set(over.nr || [20]), skip: p => p.name === 'csrss.exe', totalMemMB: 16384, warn: 70, crit: 90,
  });
  const loaded = now => { for (let t = now - M; t <= now; t += 5000) g.feedLoad({ cpu: 95, ram: 60 }, t); };
  let now = T0;
  for (let i = 0; i < 4; i++, now += M) { loaded(now); await g.evaluate(scan(now), now); }
  const s = g.summary();
  assert.strictEqual(prio.get(10), 10, 'balanced: hog.exe got a lower priority by itself');
  assert(!prio.has(30), 'python is "important": never touched automatically');
  assert(s.proposals.some(x => x.name === 'python.exe' && x.action === 'lower' && x.status === 'open'), 'python: proposal');
  assert(closed.some(([pid, force]) => pid === 20 && force), 'balanced: the hung window was closed (forced: a hung window ignores a polite close)');
  assert(!closed.some(([pid]) => pid === 40), 'protected process untouched');
  assert(notes.some(t => /закрыл/.test(t)), 'a notification for the auto close');
  // escalation: hog.exe still burns 5+ min after the lower priority -> offer to close
  for (let i = 0; i < 6; i++, now += M) { loaded(now); await g.evaluate(scan(now), now); }
  const esc = g.summary().proposals.find(x => x.name === 'hog.exe' && x.action === 'close');
  assert(esc && esc.status === 'open' && esc.reasons.some(r => /не помог/.test(r)), 'escalation proposal');
  // apply needs the confirmation; a polite close that does not work is forced
  assert.strictEqual((await g.apply(esc.id, async () => false)).ok, false);
  const py = g.summary().proposals.find(x => x.name === 'python.exe');
  assert.strictEqual((await g.dismiss(py.id, true)).ok, true);
  assert.strictEqual(g.ruleFor('python.exe'), 'never', '"Не трогать" is remembered');
  // calm for 2+ min: priorities come back
  for (let i = 0; i < 4; i++, now += M) { for (let t = now - M; t <= now; t += 5000) g.feedLoad({ cpu: 10, ram: 40 }, t); await g.evaluate(scan(now, { 10: { cpu: 2 }, 30: { cpu: 1 } }), now); }
  assert.strictEqual(prio.get(10), 0, 'priority restored after the load went away');
  // rules survive a restart
  const g2 = create({ file, actions });
  assert.strictEqual(g2.ruleFor('python.exe'), 'never');
  assert.strictEqual(g2.setMode('autopilot').ok, true); assert.strictEqual(create({ file, actions }).summary().mode, 'autopilot');
  assert.strictEqual(g2.setMode('chaos').ok, false);
  // autopilot: a live non-trusted process goes to the reviewer; its verdict is carried out
  const g3 = create({ file: null, actions, review: async () => ({ verdict: 'close', reason: 'бесконечный цикл' }) });
  g3.setMode('autopilot'); running = new Set([50]);
  let t3 = T0;
  for (let i = 0; i < 12; i++, t3 += M) {
    for (let t = t3 - M; t <= t3; t += 5000) g3.feedLoad({ cpu: 96, ram: 60 }, t);
    await g3.evaluate({ list: running.has(50) ? [{ pid: 50, parentPid: 1, name: 'loop.exe', cpu: 80, memRss: 300 * 1024, started: start }] : [], nr: new Set(), skip: () => false, totalMemMB: 16384, warn: 70, crit: 90 }, t3);
    await new Promise(r => setImmediate(r));
  }
  assert(!running.has(50), 'autopilot closed loop.exe after Claude said "close"');
  // an old rule file (v1) gets the new defaults (browsers) unless the user has a rule of their own for them
  const old = path.join(dir, 'old.json');
  fs.writeFileSync(old, JSON.stringify({ mode: 'balanced', never: ['chrome'], important: ['python'], trusted: [] }));
  const g4 = create({ file: old, actions });
  assert.strictEqual(g4.ruleFor('firefox.exe'), 'important', 'browsers are proposals-only after the upgrade');
  assert.strictEqual(g4.ruleFor('chrome.exe'), 'never', 'the user\'s own rule wins');
  assert.strictEqual(JSON.parse(fs.readFileSync(old, 'utf8')).v, 2);
  fs.rmSync(dir, { recursive: true, force: true });

  // ---- what Claude may see of a command line ----
  const r = redact('"C:\\bots\\bot.exe" --api-key=sk-ant-abcdef1234567890 --token abcd1234 --password "p a s s" --pair BTCUSDT https://user:pw@host/x');
  assert(!/sk-ant-abc|abcd1234|p a s s|user:pw/.test(r), r);
  assert(/bot\.exe/.test(r) && /BTCUSDT/.test(r), 'the program and harmless args stay');
  console.log('guardian: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });

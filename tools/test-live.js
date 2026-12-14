// Live check of the real app: node tools/test-live.js [--network]
// Starts the app from the sources with its own temporary profile (the real settings are never touched), drives the windows
// over the remote-debugging port and checks the panel, the per-process disk load, ports, the update badge and the history.
// Every step has a time limit and the whole run has one; whatever happens, every process it started is stopped and the
// temporary profile is deleted. --network also makes one real request to GitHub for the update check.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net'), http = require('http');

const root = path.resolve(__dirname, '..');
const NETWORK = process.argv.includes('--network');
const RUN_MS = 9 * 60e3, STEP_MS = 90e3, CALL_MS = 15e3, NEW_PROC_MS = 16e3, CPU_MAX = 1;
const DBG = 9333, INSPECT = 9334, PAGE = 'https://github.com/RomanBuhtiyarov/pc-monitor/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = []; let failed = 0;
const ok = (name, detail) => { results.push(['ok', name]); console.log('  ok    ' + name + (detail ? '  (' + detail + ')' : '')); };
const bad = (name, detail) => { failed++; results.push(['FAIL', name]); console.log('  FAIL  ' + name + (detail ? ': ' + detail : '')); };
const skip = (name, why) => { results.push(['skip', name]); console.log('  skip  ' + name + ': ' + why); };
const check = (name, cond, detail) => (cond ? ok(name, cond && typeof detail === 'string' ? detail : '') : bad(name, detail));

// ---- everything that has to be stopped at the end ----
const kids = new Set(); let profile = null, finished = false;
const killTree = pid => { try { execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', timeout: 10000 }); } catch { } };
const typeperfs = () => { try { return [...execFileSync('tasklist', ['/fi', 'imagename eq typeperf.exe', '/fo', 'csv', '/nh'], { timeout: 10000 }).toString().matchAll(/"typeperf\.exe","(\d+)"/g)].map(m => +m[1]); } catch { return []; } };
function cleanup() {
  if (finished) return; finished = true;
  for (const c of kids) { try { if (c.pid && c.exitCode === null) killTree(c.pid); } catch { } }
  if (profile) try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); } catch { }
}
const spawnKid = (cmd, args, o = {}) => { const c = spawn(cmd, args, { windowsHide: true, ...o }); kids.add(c); return c; };
const bye = code => { cleanup(); process.exit(code); };
const watchdog = setTimeout(() => { bad('whole run finished in time', 'over ' + RUN_MS / 1000 + ' s'); bye(1); }, RUN_MS);
process.on('SIGINT', () => bye(130)); process.on('uncaughtException', e => { bad('no unexpected error', String(e && e.stack || e)); bye(1); });
const withTimeout = (p, ms, what) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout: ' + what)), ms); p.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); }); });
const step = async (name, fn, ms = STEP_MS) => { try { await withTimeout(fn(), ms, name); } catch (e) { bad(name, String(e.message || e).split('\n')[0]); } };

// ---- remote debugging ----
const getJson = url => new Promise((res, rej) => { const r = http.get(url, x => { let s = ''; x.on('data', d => s += d); x.on('end', () => { try { res(JSON.parse(s)); } catch (e) { rej(e); } }); }); r.on('error', rej); r.setTimeout(4000, () => r.destroy(new Error('no answer'))); });
function cdp(url) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url), wait = new Map(); let id = 0;
    ws.onmessage = m => { const j = JSON.parse(m.data); const f = wait.get(j.id); if (f) { wait.delete(j.id); f(j); } };
    ws.onerror = () => rej(new Error('debug socket'));
    ws.onopen = () => {
      const call = expr => withTimeout(new Promise(r => { const n = ++id; wait.set(n, j => r(j.result && j.result.result ? j.result.result.value : j)); ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true, includeCommandLineAPI: true } })); }), CALL_MS, 'call ' + String(expr).slice(0, 60));
      call.close = () => { try { ws.close(); } catch { } }; res(call);
    };
  });
}
async function until(fn, ms, every = 250) { const t = Date.now(); while (Date.now() - t < ms) { let v; try { v = await fn(); } catch { v = null; } if (v) return Date.now() - t; await sleep(every); } return null; }
const page = async view => { let c; await until(async () => { const l = await getJson(`http://127.0.0.1:${DBG}/json/list`); const t = l.find(x => x.url.includes('view=' + view)); if (t) c = await cdp(t.webSocketDebuggerUrl); return c; }, 20000); if (!c) throw new Error('no ' + view + ' window'); return c; };
const mainProc = async () => { let c; await until(async () => { const l = await getJson(`http://127.0.0.1:${INSPECT}/json/list`); c = await cdp(l[0].webSocketDebuggerUrl); return c; }, 20000); if (!c) throw new Error('no inspector'); return c; };

const freePort = p => new Promise(res => { const s = net.createServer(); s.once('error', () => res(false)); s.listen(p, '127.0.0.1', () => s.close(() => res(true))); });
const writeSettings = extra => fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ widget: true, widgetPos: { x: 40, y: 40 }, notify: false, speedSrc: 'net', projectRoots: [], focus: { enabled: true, notify: false }, ...extra }));
const readSettings = () => JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));

async function launch() {
  const app = spawnKid(path.join(root, 'node_modules/electron/dist/electron.exe'), [root, '--user-data-dir=' + profile, `--remote-debugging-port=${DBG}`, `--inspect=${INSPECT}`], { stdio: 'ignore', env: { ...process.env, PC_MONITOR_KEEP_PANEL: '1' } });
  const m = await mainProc();
  // count the main process's https requests and keep "opened" addresses instead of opening the browser; the user's clipboard is not touched
  await m(`(() => { const r = process.mainModule.require, https = r('https'), g = https.get; global.__https = []; https.get = (...a) => { __https.push(String(a[0])); return g.apply(https, a); }; const sh = r('electron').shell; global.__opened = []; sh.openExternal = u => { __opened.push(u); return Promise.resolve(); }; const cb = r('electron').clipboard; let clip = ''; cb.writeText = t => { clip = String(t); }; cb.readText = () => clip; return 1; })()`);
  return { app, m };
}
async function quit(app, m, socks) {
  for (const s of socks) s.close();
  try { m(`setTimeout(() => process.mainModule.require('electron').app.quit(), 100); 1`).catch(() => { }); } catch { }
  await until(() => app.exitCode !== null, 15000, 500);
  m.close(); if (app.exitCode === null) killTree(app.pid);
  await sleep(1500);
}

async function main() {
  console.log('live check of PC Monitor' + (NETWORK ? ' (with the network step)' : ''));
  const busy = []; for (const p of [DBG, INSPECT]) if (!(await freePort(p))) busy.push(p);
  if (busy.length) { bad('debug ports are free', 'busy: ' + busy.join(', ') + ' (another copy of the test or app is running)'); return; }
  const before = typeperfs().length;
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-monitor-live-'));
  writeSettings({ updateCheck: false, updateAt: Date.now(), updateInfo: { version: '99.0.0', url: PAGE + 'releases/tag/v99.0.0' } });
  let { app, m } = await launch(), socks = [], server = null;
  let w, p; const startedAt = Date.now();
  await step('windows open', async () => {
    w = await page('widget'); socks.push(w); await sleep(7000);
    check('typeperf is not running while the panel is closed', typeperfs().length === before, 'running: ' + (typeperfs().length - before));
    await w('api.openPanel()'); p = await page('panel'); socks.push(p);
    ok('widget and panel open');
  });
  if (!p) return quit(app, m, socks);
  // the panel closes when it loses focus: before a step make sure it is open and the socket answers
  // (a loaded machine answers slowly, and openPanel toggles: so try a few times instead of once)
  const ensurePanel = async () => {
    for (let i = 0; i < 3; i++) {
      try { if (p && await withTimeout(p('1'), 5000, 'ping') === 1) return; } catch { }
      try { p && p.close(); } catch { }
      try { await withTimeout(w('api.openPanel()'), 5000, 'open'); } catch { }
      try { p = await withTimeout(page('panel'), 12000, 'panel'); socks.push(p); } catch { p = null; }
    }
    if (!p) throw new Error('no panel window');
  };
  const has = sel => p(`!!document.querySelector(${JSON.stringify(sel)})`);

  await step('disk load block', async () => {
    await ensurePanel();
    const t = await until(() => p(`!!(lastD && lastD.procio && lastD.procio.status === 'ok')`), 25000);
    check('block "Нагрузка на диск" gets data', t != null, t != null ? t + ' ms after opening' : 'no data in 25 s');
    check('the block is shown', await p(`document.body.textContent.includes('Нагрузка на диск')`));
    check('typeperf is running while the panel is open', typeperfs().length > before);
  });

  let writer = null;
  await step('new process appears quickly', async () => {
    await ensurePanel();
    const big = path.join(profile, 'big.bin');
    writer = spawnKid(process.execPath, ['-e', `const fs=require('fs'),c=require('crypto').randomBytes(32<<20),fd=fs.openSync(${JSON.stringify(big)},'w');const e=Date.now()+60000;while(Date.now()<e){fs.writeSync(fd,c,0,c.length,0);fs.fsyncSync(fd);}`], { stdio: 'ignore' });
    let peak = null;
    const t = await until(async () => { peak = await p(`(lastD.procio.rows.find(r => r.pid === ${writer.pid}) || null)`); return peak && peak.pid; }, 40000);
    check(`a process started after the panel appears within ${NEW_PROC_MS / 1000} s`, t != null && t <= NEW_PROC_MS, t == null ? 'did not appear in 40 s' : `${(t / 1000).toFixed(1)} s, ${(peak.write / 1048576).toFixed(0)} MB/s written`);
    if (writer.exitCode === null) killTree(writer.pid); await sleep(500); try { fs.unlinkSync(big); } catch { }
  });

  await step('typeperf CPU under process churn', async () => {
    await ensurePanel();
    // short-lived processes keep starting: the early restarts must stay inside the CPU budget
    const churn = setInterval(() => { try { spawn(process.execPath, ['-e', 'setTimeout(()=>{},4000)'], { stdio: 'ignore', windowsHide: true }).unref(); } catch { } }, 2500);
    const seen = new Map(), t1 = Date.now();
    try {
      while (Date.now() - t1 < 60000) {
        let out = ''; try { out = execFileSync('powershell', ['-NoProfile', '-Command', "Get-Process typeperf -ErrorAction SilentlyContinue | ForEach-Object { $_.Id.ToString() + ' ' + $_.CPU.ToString([cultureinfo]::InvariantCulture) }"], { timeout: 10000 }).toString(); } catch { }
        for (const l of out.trim().split(/\r?\n/).filter(Boolean)) { const [id, cpu] = l.split(' '); seen.set(id, Math.max(seen.get(id) || 0, +cpu)); }
        await sleep(1000);
      }
    } finally { clearInterval(churn); }
    const sec = [...seen.values()].reduce((a, b) => a + b, 0), span = (Date.now() - t1) / 1000, pct = sec / span / os.cpus().length * 100;
    check(`typeperf stays under ${CPU_MAX}% of the machine`, pct < CPU_MAX, `${pct.toFixed(2)} %, ${seen.size} processes in ${span.toFixed(0)} s`);
  });

  await step('ports', async () => {
    await ensurePanel();
    server = spawnKid(process.execPath, ['-e', "require('http').createServer((q,r)=>r.end('ok')).listen(5199,'127.0.0.1')"], { stdio: 'ignore' }); await sleep(500);
    const t = await until(() => has('button[data-port="5199"]'), 20000, 300);
    check('port 5199 is listed with its buttons', t != null && await has('button[data-fav="5199"]') && await has('button[data-open="5199"]') && await has('button[data-copy="5199"]'), t != null ? t + ' ms' : 'not listed');
    await p(`document.querySelector('button[data-open="5199"]').click()`); await sleep(400);
    check('"open" opens only the local address', JSON.stringify(await m('__opened')) === '["http://localhost:5199"]');
    const bads = await p(`Promise.all([api.portOpen('5199@evil.com'), api.portOpen(0), api.portCopy(70000), api.portFav(1.5, true)])`);
    check('wrong ports are refused', Array.isArray(bads) && bads.every(r => r && r.ok === false) && (await m('__opened.length')) === 1);
    await p(`document.querySelector('button[data-fav="5199"]').click()`); await sleep(1500);
    check('the pinned port is saved and shown first', JSON.stringify(readSettings().favPorts) === '[5199]' && await p(`[...document.querySelectorAll('.pn')].map(x => x.textContent)[0] === '5199'`));
    const lim = await p(`(async () => { let n = 0; for (let i = 6000; i < 6014; i++) if ((await api.portFav(i, true)).ok) n++; const last = await api.portFav(7000, true); for (let i = 6000; i < 6014; i++) await api.portFav(i, false); return { n, last }; })()`);
    check('at most 12 ports can be pinned', lim && lim.n === 11 && lim.last.ok === false, JSON.stringify(lim));
    // copying: the clipboard is the in-memory stand-in set up in launch()
    const probe = await m(`(() => { const c = process.mainModule.require('electron').clipboard; c.writeText('probe'); return c.readText(); })()`);
    if (probe !== 'probe') skip('"copy" puts the address into the clipboard', 'the clipboard is not available in this session');
    else { await p(`document.querySelector('button[data-copy="5199"]').click()`); await sleep(500); check('"copy" puts the address into the clipboard', await m(`process.mainModule.require('electron').clipboard.readText()`) === 'http://localhost:5199'); }
    killTree(server.pid); server = null;
    const t2 = await until(() => p(`document.body.textContent.includes('свободен')`), 30000, 300);
    check('a pinned port that nobody listens on is shown as free', t2 != null, t2 != null ? t2 + ' ms' : '');
  });

  await step('update badge', async () => {
    await ensurePanel();
    check('badge for a newer stored version', await has('button[data-upd]') && await p('lastD.update') === '99.0.0');
    await p(`document.querySelector('button[data-upd]').click()`); await sleep(400);
    check('the badge opens the release page', JSON.stringify(await m('__opened')) .includes(PAGE + 'releases/tag/v99.0.0'));
    check('no request while the check is switched off', JSON.stringify(await m('__https')) === '[]');
  });

  await step('history block', async () => {
    await ensurePanel();
    check('the block "История нагрузки" is in the panel', await has('details[data-k="hist"]'));
    await p(`document.querySelector('details[data-k="hist"]').open = true; document.querySelector('details[data-k="hist"]').dispatchEvent(new Event('toggle'))`);
    const t = await until(() => has('svg.hg'), 25000, 500);
    check('the graph is drawn from the data of the first minutes', t != null, t != null ? t + ' ms' : 'no graph in 25 s');
    check('the data come from the main process', await p('histData && histData.period === 1 && histData.points.some(x => x.cpu != null)'));
    await p(`(() => { const g = document.querySelector('svg.hg'), r = g.getBoundingClientRect(); g.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.left + r.width * .5, clientY: r.top + r.height * .5 })); })()`);
    check('the tooltip shows the values under the cursor', await p(`(() => { const t = document.querySelector('#histTip'); return !!t && t.style.display === 'block' && t.textContent.includes('CPU') || (t && t.textContent.includes('нет данных')); })()`));
    for (const per of [6, 24, 168]) {
      await p(`document.querySelector('button[data-hp="${per}"]').click()`);
      const k = await until(() => p(`histData && histData.period === ${per} && histData.points.length > 10`), 8000, 300);
      check(`period ${per} h gives a graph`, k != null);
    }
    await p(`document.querySelector('button[data-hp="1"]').click()`);
  });

  await step('history summary line', async () => {
    await ensurePanel();
    await p(`(() => { const d = document.querySelector('details[data-k="hist"]'); if (!d.open) { d.open = true; d.dispatchEvent(new Event('toggle')); } })()`);
    const t = await until(() => p(`!!document.querySelector('.hs') && document.querySelector('.hs').textContent.length > 10`), 20000, 500);
    // the summary needs 5 minutes of data: before that the line is absent, which is also correct
    const mins = await m(`process.mainModule.require('./src/history').count()`);
    if (t != null) check('the summary line is shown under the graph', true, await p(`document.querySelector('.hs').textContent`));
    else check('no summary line while there are fewer than 5 minutes of data', mins < 5, mins + ' minutes stored');
  });

  await step('task tracker', async () => {
    await ensurePanel();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-monitor-tasks-'));
    await m(`process.env.PC_MONITOR_TEST_DIR = ${JSON.stringify(dir)}; 1`);
    const act = (type, o) => p(`api.focus(${JSON.stringify(type)}, ${JSON.stringify(o || {})})`);
    const f = () => p('lastD.focus.tasks');
    await p(`document.querySelector('details[data-k="focus"]').open = true`);
    check('the tracker section is in the panel', await p(`document.querySelector('#app').textContent.includes('Трекер задач · ')`));
    const add = await act('taskAdd', { t: 'Live-тест А' }); await act('taskAdd', { t: 'Live-тест Б' });
    check('tasks are added', add.ok && (await until(async () => (await f()).today.length >= 2, 8000, 300)) != null);
    const id = (await f()).today.find(x => x.t === 'Live-тест А').id, id2 = (await f()).today.find(x => x.t === 'Live-тест Б').id;
    await act('taskStart', { id }); await sleep(2500);
    let s = await f();
    check('the timer runs for one task', !!s.running && s.running.id === id);
    check('the widget shows the running task', await (async () => { const wd = await until(() => w(`document.body.textContent.includes('Live-тест А')`), 12000, 400); return wd != null; })());
    await act('taskStart', { id: id2 }); s = await f();
    check('starting another task stops the first one', s.running && s.running.id === id2);
    await act('taskStop', {}); s = await f();
    check('stop leaves no timer', s.running === null);
    const r = await act('taskMin', { id, min: 25 });
    check('minutes can be added by hand', r.ok && (await f()).today.find(x => x.id === id).today >= 25 * 60e3);
    check('0 and 481 minutes are refused', (await act('taskMin', { id, min: 0 })).ok === false && (await act('taskMin', { id, min: 481 })).ok === false);
    // export / import through the test directory (no dialogs)
    const ex = await p(`api.tasksExport('json', 'all')`);
    const exFile = path.join(dir, 'export.json');
    check('JSON export is written', ex.ok && fs.existsSync(exFile) && JSON.parse(fs.readFileSync(exFile, 'utf8')).tasks.length >= 2, ex.msg);
    check('the answer shows a file name, not a path', !/[\\/]/.test(ex.msg.replace(/^Сохранено: /, '')), ex.msg);
    const cs = await p(`api.tasksExport('csv', 'today')`);
    check('CSV report is written with the BOM and the header', cs.ok && fs.readFileSync(path.join(dir, 'export.csv'), 'utf8').startsWith('﻿Дата;Задача;Статус;Минуты'));
    fs.writeFileSync(path.join(dir, 'import.txt'), '# комментарий\nИмпортированная раз\n\nИмпортированная два\n');
    const it = await p(`api.tasksImport('txt')`);
    check('TXT import adds one task per line', it.ok && (await until(async () => (await f()).today.some(x => x.t === 'Импортированная два'), 8000, 300)) != null, it.msg);
    fs.copyFileSync(exFile, path.join(dir, 'import.json'));
    const ij = await p(`api.tasksImport('json')`);
    check('importing the own backup again adds nothing twice', ij.ok && /Добавлено: 0/.test(ij.msg), ij.msg);
    fs.writeFileSync(path.join(dir, 'import.json'), '{"a":1}');
    check('a foreign JSON is refused', (await p(`api.tasksImport('json')`)).ok === false);
    await act('taskToggle', { id }); await act('taskTomorrowAll', {}); s = await f();
    check('"to tomorrow" moves the unfinished tasks away and keeps the done one', s.today.length === 1 && s.today[0].done && s.later >= 3, JSON.stringify({ today: s.today.length, later: s.later }));
    await act('taskAdd', { t: 'Live-тест П' });
    await until(async () => (await f()).today.some(x => x.t === 'Live-тест П'), 8000, 300);
    const idP = (await f()).today.find(x => x.t === 'Live-тест П').id;
    await act('taskMode', { id: idP });
    check('pomodoro mode: the widget offers a 15-minute pomodoro', await until(() => w(`!!document.querySelector('button.md.on') && document.body.textContent.includes('▶ 15:00')`), 12000, 400) != null);
    await act('taskStart', { id: idP }); await sleep(2500);
    const pm = (await f()).today.find(x => x.id === idP);
    check('the pomodoro counts down', pm.running && pm.pomo.left < 15 * 60e3 && pm.pomo.left > 14 * 60e3, JSON.stringify(pm.pomo));
    await act('taskStop', {});
    // the phrase of the day: copy without and with the translation
    const clip = () => m(`process.mainModule.require('electron').clipboard.readText()`);
    const probe2 = await m(`(() => { const c = process.mainModule.require('electron').clipboard; c.writeText('probe'); return c.readText(); })()`);
    if (probe2 !== 'probe') skip('the phrase is copied', 'the clipboard is not available in this session');
    else {
      const ph = await w('lastD.focus.phrase');
      await w(`document.querySelector('button[data-phcopy]').click()`); await sleep(500);
      check('the phrase is copied without the translation', await clip() === ph.de, await clip());
      await w(`document.querySelector('button[data-reveal="ph"]').click()`); await w(`document.querySelector('button[data-phcopy]').click()`); await sleep(500);
      check('with the translation open both are copied', (await clip()).replace(/\r/g, '') === ph.de + '\n' + ph.ru, await clip());
    }
    // switching the section off through the settings hides it and keeps the data
    await act('taskStart', { id: id2 }).catch(() => { });
    await p(`api.focusSettings({ tasks: false })`);
    const off = await until(() => p(`lastD.focus.tasks === null && !document.querySelector('#app').textContent.includes('Трекер задач · ')`), 12000, 400);
    check('switched off: no section', off != null);
    check('switched off: the running timer is stopped, the data stay', await until(() => m(`(() => { const d = process.mainModule.require('./src/focus')._db(); return d.ttimer === null && d.tasks.length >= 4; })()`), 12000, 400) != null);
    await p(`api.focusSettings({ tasks: true })`);
    check('switched on again: the data are back, the timer is off', await until(async () => { const s = await f(); return s && s.today.length >= 1 && s.running === null; }, 12000, 400) != null);
    const fj = JSON.parse(fs.readFileSync(path.join(profile, 'focus.json'), 'utf8'));
    check('tasks are kept in focus.json', Array.isArray(fj.tasks) && fj.tasks.length >= 4);
    await p(`api.focusSettings({ tasks: true })`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await step('pinned port notifications', async () => {
    await ensurePanel();
    await m(`(() => { const N = process.mainModule.require('electron').Notification; global.__notes = []; N.prototype.show = function () { __notes.push(this.title); }; return 1; })()`);
    const PORT = 5197;
    check('the test port is free', await freePort(PORT));
    await p(`api.portFav(${PORT}, true)`);
    check('the port is pinned', await until(() => p(`lastD.cfg.favPorts.includes(${PORT})`), 8000, 300) != null);
    await sleep(12000);   // one poll (10 s) must see the port free: a port that is already busy when pinned is the starting point, not news
    // the first 30 s after the start and the first poll are quiet: wait for the app to be older than that
    await sleep(Math.max(0, 40000 - (Date.now() - startedAt)));
    const srv = net.createServer(); await new Promise(r => srv.listen(PORT, '127.0.0.1', r));
    const t1 = await until(async () => (await m('__notes')).some(x => /занят/.test(x)), 35000, 1000);
    check('a notification when the pinned port gets busy', t1 != null, t1 != null ? (t1 / 1000).toFixed(0) + ' s' : 'none in 35 s');
    await sleep(65000);   // one port speaks at most once a minute
    await new Promise(r => srv.close(r));
    const t2 = await until(async () => (await m('__notes')).some(x => /освободился/.test(x)), 35000, 1000);
    check('a notification when it is free again', t2 != null, t2 != null ? (t2 / 1000).toFixed(0) + ' s' : 'none in 35 s');
    check('exactly two notifications', (await m('__notes.filter(x => /Порт ' + PORT + '/.test(x)).length')) === 2, JSON.stringify(await m('__notes')));
    await p(`api.portFav(${PORT}, false)`);
  }, 4 * 60e3);

  await step('panel closing stops typeperf', async () => {
    await ensurePanel();
    await p('api.closePanel()'); await sleep(3000);
    check('typeperf stops with the panel', typeperfs().length === before, 'left: ' + (typeperfs().length - before));
    await w('api.openPanel()'); p = await page('panel'); socks.push(p);
    check('and starts again with it', await until(() => typeperfs().length > before, 10000, 500) != null);
  });

  await quit(app, m, socks); socks = [];
  check('after quitting no typeperf is left', typeperfs().length === before, 'left: ' + (typeperfs().length - before));
  let saved = 0;
  try {
    const hj = JSON.parse(fs.readFileSync(path.join(profile, 'history.json'), 'utf8'));
    saved = hj.pts.length;
    check('history.json is written on quit and holds only numbers and short names', hj.v === 1 && saved >= 1 && hj.pts.every(x => x.length === 10 && x.slice(0, 9).every(v => v === null || typeof v === 'number') && (x[9] === null || (typeof x[9] === 'string' && !/[\\/:]/.test(x[9])))), saved + ' points');
  } catch (e) { bad('history.json is written on quit', String(e.message || e)); }

  await step('restart keeps the pinned port', async () => {
    const s = readSettings(); s.favPorts = [5199]; fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify(s));
    ({ app, m } = await launch());
    const w2 = await page('widget'); socks.push(w2); await sleep(5000);
    await w2('api.openPanel()'); const p2 = await page('panel'); socks.push(p2);
    const t = await until(() => p2(`!!lastD && JSON.stringify(lastD.cfg.favPorts) === '[5199]' && document.querySelector('#app').textContent.includes('свободен')`), 25000, 300);
    check('the pinned port is shown after a restart', t != null);
    check('the history is loaded again after a restart', (await m("process.mainModule.require('./src/history').count()")) >= saved && saved >= 1);
    await quit(app, m, socks); socks = [];
  });

  await step('history switched off', async () => {
    writeSettings({ history: false, favPorts: [] });
    const was = (() => { try { return JSON.parse(fs.readFileSync(path.join(profile, 'history.json'), 'utf8')).pts.length; } catch { return 0; } })();
    ({ app, m } = await launch());
    const w4 = await page('widget'); socks.push(w4); await sleep(4000);
    await w4('api.openPanel()'); const p4 = await page('panel'); socks.push(p4);
    check('the panel says that the history is off', await until(() => p4(`document.body.textContent.includes('История выключена')`), 15000, 300) != null && await p4('lastD.cfg.history') === false);
    await sleep(8000);
    const inMem = await m("process.mainModule.require('./src/history').count()");
    check('nothing is recorded while it is off', inMem === was, 'in memory ' + inMem + ', in the file ' + was);
    await quit(app, m, socks); socks = [];
    check('the file is not changed while it is off', (() => { try { return JSON.parse(fs.readFileSync(path.join(profile, 'history.json'), 'utf8')).pts.length; } catch { return 0; } })() === was);
  });

  if (NETWORK) {
    await step('real update check', async () => {
      writeSettings({ updateCheck: true, updateAt: 0, updateInfo: null });
      ({ app, m } = await launch());
      const w3 = await page('widget'); socks.push(w3);
      const t = await until(() => readSettings().updateAt > 0, 45000, 1000);
      const reqs = await m('__https');
      check('one request to the GitHub releases API', t != null && reqs.length === 1 && reqs[0].includes('api.github.com/repos/RomanBuhtiyarov/pc-monitor/releases/latest'), JSON.stringify(reqs));
      check('the answer holds a version', /^\d+\.\d+\.\d+$/.test((readSettings().updateInfo || {}).version || ''), JSON.stringify(readSettings().updateInfo));
      await quit(app, m, socks); socks = [];
    });
  } else skip('real update check', 'needs --network');
}

main().catch(e => bad('no unexpected error', String(e && e.stack || e))).finally(() => {
  clearTimeout(watchdog);
  cleanup();
  console.log(failed ? `live: ${failed} failed` : 'live: all checks passed');
  process.exit(failed ? 1 : 0);
});

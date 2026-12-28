const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, dialog, Notification, shell, powerMonitor, clipboard, safeStorage } = require('electron');
const path = require('path'), fs = require('fs'), os = require('os');
const { execFile } = require('child_process');
const si = require('systeminformation');
const { scan, lookup, snapshot, raw, cmdOf, PROTECTED } = require('./src/procs');
const usage = require('./src/usage');
const providers = require('./src/providers');
const speedtest = require('./src/speedtest');
const focus = require('./src/focus');
const ports = require('./src/ports');
const disk = require('./src/disk');
const diskproc = require('./src/diskproc');
const update = require('./src/update');
const history = require('./src/history');
const sustained = require('./src/sustained');
const portwatch = require('./src/portwatch');
const guardian = require('./src/guardian');
const agent = require('./src/agent');

app.disableHardwareAcceleration();           // fewer GPU-process resources
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=64');
if (!app.requestSingleInstanceLock()) app.quit();
app.setAppUserModelId('local.pcmonitor');

const DEFAULTS = { warn: 70, crit: 90, diskWarn: 85, diskCrit: 95, widget: true, widgetPos: null, projectRoots: ['D:\\project_hub'], notify: true, scanSec: 60, speedSrc: 'net', favPorts: [], history: true, sustainMin: 5, sustainLast: 5, portAlerts: true, updateCheck: true, updateAt: 0, updateInfo: null, updateSeen: '', hogCpu: 30, hogMinSec: 60, guardModel: agent.MODEL, focus: { ...focus.OPT_DEFAULTS }, budgets: { claude5h: 0, claudeDay: 0, claudeWeek: 0, anthropicMonth: 0, openaiMonth: 0 } };
let cfgFile, cfg = { ...DEFAULTS };
const saveCfg = () => { try { fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2)); } catch {} };

const SCAN_STEPS = [30, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600];   // CPU scanner interval choices, seconds
const scanSec = () => SCAN_STEPS.includes(cfg.scanSec) ? cfg.scanSec : 60;
let tray, widget, panel, dialogOpen = false;   // dialogOpen: a file dialog is shown, the panel must not close when it loses focus
let stats = { cpu: 0, ram: 0, ramUsedGB: 0, ramTotalGB: 0, disk: 0, diskName: '', disks: [], gpu: null, rx: 0, tx: 0 };
let statsSeq = 0;
const speed = { running: false, phase: null, live: null, partial: {}, result: null, history: [] };
let analysis = null, level = 0, worst = { name: 'CPU', v: 0 };
let scanning = false, lastScan = 0, lastNotify = 0, prevLevel = 0, killing = false;

// ---------- tray icon (drawn from pixels, no assets) ----------
const FONT = { 0: '111101101101111', 1: '010110010010111', 2: '111001111100111', 3: '111001111001111', 4: '101101111001001', 5: '111100111001111', 6: '111100111101111', 7: '111001001001001', 8: '111101111101111', 9: '111101111001111' };
const COLORS = [[34, 197, 94], [250, 204, 21], [239, 68, 68]];
function makeIcon(pct, lvl) {
  const S = 32, buf = Buffer.alloc(S * S * 4), [r, g, b] = COLORS[lvl], R = 7;
  const fg = lvl === 2 ? 255 : 20;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const dx = Math.max(R - x, x - (S - 1 - R), 0), dy = Math.max(R - y, y - (S - 1 - R), 0);
    if (dx * dx + dy * dy <= R * R) { const i = (y * S + x) * 4; buf[i] = b; buf[i + 1] = g; buf[i + 2] = r; buf[i + 3] = 255; }
  }
  const s = String(Math.min(99, Math.round(pct))), sc = 4, w = s.length * 3 * sc + (s.length - 1) * 2;
  let ox = Math.round((S - w) / 2); const oy = Math.round((S - 5 * sc) / 2);
  for (const ch of s) {
    for (let k = 0; k < 15; k++) if (FONT[ch][k] === '1') {
      const px = ox + (k % 3) * sc, py = oy + Math.floor(k / 3) * sc;
      for (let yy = 0; yy < sc; yy++) for (let xx = 0; xx < sc; xx++) { const i = ((py + yy) * S + px + xx) * 4; buf[i] = buf[i + 1] = buf[i + 2] = fg; buf[i + 3] = 255; }
    }
    ox += 3 * sc + 2;
  }
  return nativeImage.createFromBitmap(buf, { width: S, height: S, scaleFactor: 2 });
}

// ---------- metrics (cheap loop) ----------
const lvlOf = (v, w, c) => v >= c ? 2 : v >= w ? 1 : 0;
function evaluate() {
  const items = [
    { name: 'CPU', v: stats.cpu, l: lvlOf(stats.cpu, cfg.warn, cfg.crit) },
    { name: 'RAM', v: stats.ram, l: lvlOf(stats.ram, cfg.warn, cfg.crit) },
    { name: stats.diskName ? 'Диск ' + stats.diskName : 'Диск', v: stats.disk, l: lvlOf(stats.disk, cfg.diskWarn, cfg.diskCrit) },
  ];
  if (stats.gpu != null) items.push({ name: 'GPU', v: stats.gpu, l: lvlOf(stats.gpu, cfg.warn, cfg.crit) });
  items.sort((a, b) => b.l - a.l || b.v - a.v);
  worst = items[0]; level = worst.l;
}
let lastIconKey = '';
function updateTray() {
  if (!tray) return;
  const key = Math.round(worst.v) + ':' + level;
  if (key !== lastIconKey) { lastIconKey = key; tray.setImage(makeIcon(worst.v, level)); }
  tray.setToolTip(`PC Monitor\nCPU ${stats.cpu.toFixed(0)}%  RAM ${stats.ram.toFixed(0)}%  ${stats.disks.length > 1 ? stats.disks.map(d => `${d.id} ${d.pct.toFixed(0)}%`).join('  ') : 'Диск ' + stats.disk.toFixed(0) + '%'}` + (stats.gpu != null ? `  GPU ${stats.gpu.toFixed(0)}%` : ''));
}
function maybeNotify() {
  if (!cfg.notify || level < 2 || Date.now() - lastNotify < 10 * 60e3 || prevLevel === 2) return;
  lastNotify = Date.now();
  const t = analysis && analysis.top;
  new Notification({ title: `Перегрузка: ${worst.name} ${worst.v.toFixed(0)}%`, body: t ? `Больше всего памяти: ${t.name} (${t.memMB} МБ)${t.project ? ' — ' + t.project : ''}. Откройте PC Monitor.` : 'Откройте PC Monitor, чтобы увидеть детали.' }).show();
}
// the process to blame while the PC is loaded (name only), taken from the last scan: no extra queries
function heavyName(metric) {
  if (!analysis) return null;
  if (metric !== 'RAM' && stats.cpu >= cfg.warn) { let b = null; for (const g of analysis.groups || []) for (const p of g.procs) if (!b || p.cpu > b.cpu) b = p; if (b && b.cpu > 0) return b.name; }
  return (metric === 'RAM' || stats.ram >= cfg.warn) && analysis.top ? analysis.top.name : null;
}
// CPU or RAM at or above warn for sustainMin minutes in a row: one notification, then a pause of 30 minutes per metric
const longLoad = sustained.create();
const sustainOn = () => Number.isFinite(cfg.sustainMin) && cfg.sustainMin > 0;
function notifySustained(e) {
  if (Date.now() - lastNotify < 10 * 60e3) return;   // the overload notification has just been shown
  const who = heavyName(e.metric);
  const n = new Notification({ title: `Долгая нагрузка: ${e.metric} ${e.value}% уже ${e.minutes} мин`, body: who ? `Больше всего нагружает: ${who}. Откройте PC Monitor.` : 'Откройте PC Monitor, чтобы увидеть детали.' });
  n.on('click', () => { if (!panel || panel.isDestroyed()) togglePanel(); }); n.show();
}
const visible = w => w && !w.isDestroyed() && w.isVisible();
function focusRemind() {   // once a day, only when something is urgent; no extra timers (rides on the metrics loop)
  const done = focus.tick(), t = done || focus.reminder(cfg); if (!t) return;
  const n = new Notification({ title: done ? '🍅 Помидор' : 'Фокус', body: t }); n.on('click', () => { if (!panel || panel.isDestroyed()) togglePanel(); }); n.show();
}
// task tracker: the timer's heartbeat and the stop when the user is away; the end-of-day list once a day
function taskRemind() {
  const idle = powerMonitor.getSystemIdleTime(), stopped = focus.taskTick(cfg, new Date(), idle), day = stopped ? null : focus.taskReminder(cfg);
  const t = stopped || day; if (!t) return;
  const n = new Notification({ title: stopped ? 'Трекер задач' : 'Итог дня', body: t }); n.on('click', () => { if (!panel || panel.isDestroyed()) togglePanel(); }); n.show();
  if (stopped) broadcast();
}
const boot = { metrics: false, disk: false, gpu: false, procs: false };   // first readings after start, shown as % in the widget
const booted = k => { if (!boot[k]) { boot[k] = true; broadcast(); } };
// what the speed indicator shows; typeperf runs only while the disk is selected and the widget is on screen
const speedSrc = () => cfg.speedSrc === 'disk' ? 'disk' : 'net';
const syncDisk = () => { disk.sync(speedSrc() === 'disk' && visible(widget)); diskproc.sync(visible(panel)); };   // the per-process disk load runs only while the panel is open
// a newer release found by the last check (the stored answer is checked again against the running version)
const updateNow = () => { const i = cfg.updateInfo; return i && update.newer(i.version, app.getVersion()) && update.safeUrl(i.url) ? i : null; };
const openUpdate = () => { const i = updateNow(); if (i) shell.openExternal(i.url).catch(() => {}); };
async function updateTick(force) {
  if (cfg.updateCheck === false || (!force && Date.now() - (cfg.updateAt || 0) < update.EVERY_MS)) return;
  const r = await update.check();
  if (!r.ok || cfg.updateCheck === false) return;   // no connection: try again at the next hourly pass
  cfg.updateAt = Date.now(); cfg.updateInfo = r.info; saveCfg();
  const i = updateNow();
  if (i && cfg.updateSeen !== i.version) {   // one notification per new version
    cfg.updateSeen = i.version; saveCfg();
    const n = new Notification({ title: 'Доступна новая версия', body: `PC Monitor ${i.version} — нажмите, чтобы открыть страницу релиза.` }); n.on('click', openUpdate); n.show();
  }
  broadcast();
}
// ---------- guardian: active control of hung and greedy processes ----------
let guard = null;
const LOW = os.constants.priority.PRIORITY_BELOW_NORMAL;
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// polite = WM_CLOSE to the windows (the app may ask to save), force = /F; /T takes the children along
const taskkill = (pid, force) => new Promise(res => execFile('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true, timeout: 15000 }, e => { setTimeout(scanTick, 800); res(!e); }));
function guardNotify(title, body) {
  if (!cfg.notify) return;
  const n = new Notification({ title, body }); n.on('click', () => { if (!panel || panel.isDestroyed()) togglePanel(); }); n.show();
}
function initGuard() {
  agent.init(app.getPath('userData'), safeStorage);
  guard = guardian.create({
    file: path.join(app.getPath('userData'), 'guardian.json'),
    actions: { getPriority: pid => os.getPriority(pid), setPriority: (pid, p) => os.setPriority(pid, p), close: taskkill, alive, LOW },
    review: p => agent.review(p, { info: pid => guard.info(pid), cmd: cmdOf, top: n => guard.top(n), load: () => guard.pressure(cfg.warn, cfg.crit) }, cfg.guardModel || agent.MODEL),
    notify: guardNotify,
  });
}
async function guardTick() {
  const r = raw(); if (!guard || !r) return;
  try { await guard.evaluate({ ...r, totalMemMB: os.totalmem() / 2 ** 20, warn: cfg.warn, crit: cfg.crit }); } catch (e) { console.error(e); }
}
const broadcast = () => { for (const w of [widget, panel]) if (visible(w)) w.webContents.send('stats', { boot, stats, level, worst, analysis, seq: statsSeq, io: disk.state, procio: visible(panel) ? { status: diskproc.state.status, rows: diskproc.top(diskproc.state.rows, lookup) } : null, update: (updateNow() || {}).version || null, speedtest: speed, version: app.getVersion(), usage: usage.summary(), spend: providers.summary(), keys: providers.status(), focus: focus.summary(cfg), guard: guard ? guard.summary() : null, agent: agent.status(), cfg: { warn: cfg.warn, crit: cfg.crit, budgets: cfg.budgets, scanSec: scanSec(), scanSteps: SCAN_STEPS, speedSrc: speedSrc(), favPorts: ports.cleanFavs(cfg.favPorts), history: cfg.history !== false, updateCheck: cfg.updateCheck !== false } }); };

// CPU, RAM, network and disk must not go through PowerShell: on a busy PC those queries can hang for tens of seconds
// and freeze the whole loop (empty CPU graph, 0 B/s). RAM and disk come from Node, network totals from netstat.
let netPrev = null;
const netBytes = () => new Promise(res => execFile('netstat', ['-e'], { windowsHide: true, timeout: 4000 }, (e, out) => {
  const m = !e && String(out).match(/^\D*?\s(\d+)\s+(\d+)\s*$/m); res(m ? { rx: +m[1], tx: +m[2], t: Date.now() } : null);
}));
const rate = (now, was, sec) => { let d = now - was; if (d < 0) d = was < 2 ** 32 ? d + 2 ** 32 : 0; return sec > 0 ? d / sec : 0; };   // 32-bit counters wrap
async function fastTick() {
  try {
    const [l, n] = await Promise.all([si.currentLoad(), netBytes()]);
    const total = os.totalmem(), used = total - os.freemem();
    stats.cpu = l.currentLoad; stats.ram = used / total * 100; stats.ramUsedGB = used / 2 ** 30; stats.ramTotalGB = total / 2 ** 30;
    if (n) { if (netPrev) { const sec = (n.t - netPrev.t) / 1000; stats.rx = rate(n.rx, netPrev.rx, sec); stats.tx = rate(n.tx, netPrev.tx, sec); } netPrev = n; }
    syncDisk();
    for (const e of longLoad.feed({ cpu: stats.cpu, ram: stats.ram }, Date.now(), { warn: cfg.warn, minutes: sustainOn() ? cfg.sustainMin : 0 })) notifySustained(e);
    if (guard) guard.feedLoad({ cpu: stats.cpu, ram: stats.ram }, Date.now());
    history.record({ cpu: stats.cpu, ram: stats.ram, rx: stats.rx, tx: stats.tx, disk: stats.disk, gpu: stats.gpu, top: heavyName() }); history.flush();   // one more sample into the minute average; written to disk every 5 min
    statsSeq++; if (statsSeq >= 2) boot.metrics = true;   // two samples: network speed and the CPU graph need both
    prevLevel = level; evaluate(); updateTray(); maybeNotify(); focusRemind(); taskRemind(); broadcast();
  } catch (e) { console.error(e); }
  setTimeout(fastTick, !boot.metrics ? 1000 : visible(widget) || visible(panel) ? 2000 : 5000);
}
// pinned ports: a light netstat poll every 10 s, only while something is pinned and the alerts are on
const watch = portwatch.create(); let portPolling = false;
async function portPoll() {
  const favs = ports.cleanFavs(cfg.favPorts);
  if (portPolling || !favs.length || cfg.portAlerts === false) return;
  portPolling = true;
  try {
    const rows = await ports.listening();
    if (!rows.length) return;   // netstat failed or timed out (a PC always listens somewhere): do not read it as "everything is free"
    const map = new Map(rows.map(r => [r.port, r.pid]));
    for (const e of watch.update(favs, map)) {
      const k = lookup(e.pid), who = k ? k.name : 'PID ' + e.pid;
      const n = new Notification(e.kind === 'busy' ? { title: `Порт ${e.port} занят`, body: `${who} начал слушать порт.` } : { title: `Порт ${e.port} освободился`, body: `${who} больше не слушает порт.` });
      n.on('click', () => { if (!panel || panel.isDestroyed()) togglePanel(); }); n.show();
    }
  } catch (e) { console.error(e); } finally { portPolling = false; }
}
// Fill level of every fixed volume (internal SSD/HDD and USB hard disks; not network, optical or card-reader drives).
// The list of volumes is refreshed every 10 min with one CIM call, the fill level every minute with a cheap statfs per volume.
let driveList = null, driveListAt = 0;
function listDrives() {
  const ps = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,VolumeName | ConvertTo-Json -Compress";
  return new Promise(res => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15000, encoding: 'utf8' }, (e, out) => {
    try { const j = JSON.parse(out); res((Array.isArray(j) ? j : [j]).filter(x => x && /^[A-Za-z]:$/.test(x.DeviceID)).map(x => ({ id: x.DeviceID.toUpperCase(), label: String(x.VolumeName || '').slice(0, 30) }))); } catch { res([]); }
  }));
}
async function diskTick() {
  try {
    if (!driveList || Date.now() - driveListAt > 600e3) {
      const l = await listDrives(); driveListAt = Date.now();
      driveList = l.length ? l : [{ id: (process.env.SystemDrive || 'C:').toUpperCase(), label: '' }];
    }
    const out = [];
    for (const d of driveList) {
      try { const s = await fs.promises.statfs(d.id + '\\'); if (s.blocks) out.push({ id: d.id, label: d.label, pct: (1 - s.bfree / s.blocks) * 100, freeGB: s.bfree * s.bsize / 2 ** 30, totalGB: s.blocks * s.bsize / 2 ** 30 }); } catch { driveListAt = 0; }   // a disk disappeared: re-read the list next time
    }
    if (out.length) {
      stats.disks = out;
      const w = out.reduce((m, d) => d.pct > m.pct ? d : m, out[0]);
      stats.disk = w.pct; stats.diskName = out.length > 1 ? w.id : '';
    }
  } catch {}
  booted('disk');
  setTimeout(diskTick, 60000);
}
function gpuTick() {
  execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', String.raw`(Get-Counter '\GPU Engine(*)\Utilization Percentage' -ErrorAction Stop).CounterSamples | Where-Object {$_.InstanceName -match 'engtype_(3D|Compute|VideoDecode|VideoEncode)'} | Group-Object { $_.InstanceName -replace '^pid_\d+_','' } | ForEach-Object { ($_.Group | Measure-Object CookedValue -Sum).Sum } | Measure-Object -Maximum | ForEach-Object Maximum`],
    { windowsHide: true, timeout: 10000 }, (e, out) => {
      const v = parseFloat(String(out).replace(',', '.'));
      stats.gpu = !e && isFinite(v) ? Math.min(100, v) : null; booted('gpu');
      setTimeout(gpuTick, visible(widget) || visible(panel) ? 5000 : 20000);
    });
}
async function scanTick() {
  if (scanning) return; scanning = true;
  try { analysis = await scan(cfg); lastScan = Date.now(); diskproc.note(snapshot(), process.pid); await guardTick(); broadcast(); } catch (e) { console.error(e); }
  scanning = false; booted('procs');
}
function scanLoop() { // 6s while panel is open; 30 s while the guardian watches something (hung window, overload); otherwise the chosen interval
  const every = visible(panel) ? 6000 : (guard && guard.wantsFastScan(cfg.warn) ? Math.min(scanSec(), 30) : scanSec()) * 1000;
  if (Date.now() - lastScan > every) scanTick();
  setTimeout(scanLoop, 3000);
}

// ---------- windows ----------
const webPrefs = { preload: path.join(__dirname, 'src', 'preload.js'), contextIsolation: true, sandbox: true, spellcheck: false };
function createWidget() {
  const pos = cfg.widgetPos || (() => { const a = screen.getPrimaryDisplay().workArea; return { x: a.x + a.width - 250, y: a.y + 20 }; })();
  widget = new BrowserWindow({ width: 244, height: 234, x: pos.x, y: pos.y, frame: false, transparent: true, resizable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false, webPreferences: webPrefs });
  widget.setAlwaysOnTop(true, 'screen-saver');   // stay above the taskbar and other topmost windows
  widget.loadFile(path.join(__dirname, 'src', 'index.html'), { query: { view: 'widget' } });
  widget.webContents.on('render-process-gone', () => { if (widget && !widget.isDestroyed()) widget.reload(); });
  widget.once('ready-to-show', () => { widget.showInactive(); broadcast(); });
  widget.on('moved', () => { const [x, y] = widget.getPosition(); cfg.widgetPos = { x, y }; saveCfg(); });
  widget.on('closed', () => { widget = null; });
}
function togglePanel() {
  if (panel && !panel.isDestroyed()) { panel.close(); return; }
  const W = 410, b = tray.getBounds(), wa = screen.getDisplayNearestPoint({ x: b.x, y: b.y }).workArea;
  const h = wa.height - 16;   // full screen height: fewer rows to scroll through
  const x = Math.max(wa.x + 4, Math.min(b.x + b.width / 2 - W / 2, wa.x + wa.width - W - 4)), y = wa.y + wa.height - h - 8;
  panel = new BrowserWindow({ width: W, height: h, x: Math.round(x), y: Math.round(y), frame: false, transparent: true, resizable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false, webPreferences: webPrefs });
  panel.loadFile(path.join(__dirname, 'src', 'index.html'), { query: { view: 'panel' } });
  panel.once('ready-to-show', () => { panel.show(); panel.focus(); syncDisk(); scanTick(); usage.refresh().then(broadcast).catch(() => {}); providers.refresh(false).then(broadcast).catch(() => {}); });
  panel.on('blur', () => { if (panel && !panel.isDestroyed() && !killing && !dialogOpen && !process.env.PC_MONITOR_KEEP_PANEL) panel.close(); });   // the variable is set only by tools/test-live.js
  panel.on('closed', () => { panel = null; syncDisk(); });   // renderer freed when closed; the per-process disk counters stop with it
}
function setWidget(on) {
  cfg.widget = on; saveCfg();
  if (on) ensureWidget(true); else if (widget && !widget.isDestroyed()) widget.close();
}
// Windows can push the widget behind other windows or lose it after lock/sleep/monitor change: re-assert it.
function ensureWidget(force) {
  if (!cfg.widget && !force) return;
  if (!widget || widget.isDestroyed()) { createWidget(); return; }
  if (!widget.isVisible()) widget.showInactive();
  widget.setAlwaysOnTop(true, 'screen-saver'); widget.moveTop();
  const b = widget.getBounds(), wa = screen.getDisplayMatching(b).workArea;
  if (b.x + b.width < wa.x + 20 || b.x > wa.x + wa.width - 20 || b.y < wa.y - 5 || b.y > wa.y + wa.height - 20)
    widget.setPosition(wa.x + wa.width - b.width - 20, wa.y + 20);   // off-screen after display change
}
function setFocusOpt(k, v) { const o = focus.opts(cfg); cfg.focus = { ...o, [k]: v, enabled: k === 'enabled' ? v : v || o.enabled }; saveCfg(); broadcast(); }
// what the monitor shows: used by the tray menu and the widget's right-click menu
const focusMenu = () => { const o = focus.opts(cfg); return [['phrase', 'Мотиватор дня'], ['frogs', 'Съесть лягушку'], ['tasks', 'Трекер задач'], ['goals', 'Цели дня'], ['lang', 'Изучаем язык'], ['habits', 'Привычки']].map(([k, label]) => ({ label, type: 'checkbox', checked: o.enabled && o[k], click: i => setFocusOpt(k, i.checked) })); };
// the history is switched off together with the question what to do with what has been collected
function setHistory(on) {
  cfg.history = on; saveCfg(); history.setEnabled(on);
  if (!on && history.count()) {
    const r = dialog.showMessageBoxSync({ type: 'question', buttons: ['Удалить накопленное', 'Оставить'], defaultId: 1, cancelId: 1, title: 'История нагрузки', message: 'История больше не записывается.', detail: 'Удалить уже накопленную историю (файл history.json)?' });
    if (r === 0) history.clear();
  }
  broadcast();
}
function buildMenu() {
  return Menu.buildFromTemplate([
    { label: `PC Monitor v${app.getVersion()}`, enabled: false },
    ...(updateNow() ? [{ label: `Доступна версия ${updateNow().version} — открыть страницу`, click: openUpdate }] : []),
    { type: 'separator' },
    { label: 'Показать детали', click: togglePanel },
    { label: 'Показать виджет', click: () => setWidget(true) },
    { label: 'Скрыть виджет', click: () => setWidget(false) },
    { label: 'Уведомления о перегрузке', type: 'checkbox', checked: cfg.notify, click: i => { cfg.notify = i.checked; saveCfg(); } },
    { label: 'Страж процессов', submenu: [['advise', 'Только советы'], ['balanced', 'Баланс (рекомендуется)'], ['autopilot', 'Автопилот']].map(([m, label]) => ({ label, type: 'radio', checked: !!guard && guard.summary().mode === m, click: () => { guard.setMode(m); broadcast(); } })) },
    ...focusMenu(),
    { label: 'Блок «Фокус»', type: 'checkbox', checked: focus.opts(cfg).enabled, click: i => setFocusOpt('enabled', i.checked) },
    { label: 'Автозапуск с Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: i => app.setLoginItemSettings({ openAtLogin: i.checked }) },
    { label: `Уведомлять о долгой нагрузке (${cfg.sustainMin > 0 ? cfg.sustainMin : cfg.sustainLast || 5} мин)`, type: 'checkbox', checked: sustainOn(), click: i => { if (i.checked) cfg.sustainMin = cfg.sustainLast > 0 ? cfg.sustainLast : 5; else { if (cfg.sustainMin > 0) cfg.sustainLast = cfg.sustainMin; cfg.sustainMin = 0; } saveCfg(); } },
    { label: 'Уведомления о закреплённых портах', type: 'checkbox', checked: cfg.portAlerts !== false, click: i => { cfg.portAlerts = i.checked; saveCfg(); } },
    { label: 'Сохранять историю нагрузки', type: 'checkbox', checked: cfg.history !== false, click: i => setHistory(i.checked) },
    { label: 'Проверять обновления', type: 'checkbox', checked: cfg.updateCheck !== false, click: i => { cfg.updateCheck = i.checked; saveCfg(); if (i.checked) updateTick(true); broadcast(); } },
    { label: 'Открыть файл настроек (пороги)', click: () => shell.openPath(cfgFile) },
    { type: 'separator' },
    { label: 'Выход', click: () => app.quit() },
  ]);
}

// ---------- IPC ----------
ipcMain.handle('kill', async (_e, { pid, name, memMB, project, cpu, port }) => {
  if (port != null) {   // from the ports list: only an owner the last scan reported there, and never a locked one
    const e = analysis && (analysis.ports || []).find(x => x.port === port && x.pid === pid);
    if (!e || e.lock) return { ok: false, msg: e ? 'Этот процесс не завершается из программы' : 'Список портов устарел' };
    name = e.name; memMB = e.memMB; project = e.project;
  }
  if (!Number.isInteger(pid) || pid <= 4 || pid === process.pid || PROTECTED.test(String(name))) return { ok: false, msg: 'Системный процесс — защищён' };
  killing = true;
  const r = await dialog.showMessageBox({ type: 'warning', buttons: ['Завершить', 'Отмена'], defaultId: 1, cancelId: 1, title: 'Завершить процесс?',
    message: `${name} (PID ${pid})`, detail: `${port != null ? 'Занимает порт ' + port + '\n' : ''}${Number.isFinite(cpu) ? 'CPU: ' + cpu + '%\n' : ''}Память: ${memMB} МБ${project ? '\nПроект: ' + project : ''}\n\nПроцесс и его дочерние процессы будут принудительно закрыты. Несохранённые данные будут потеряны.` });
  killing = false;
  if (r.response !== 0) return { ok: false, msg: 'Отменено' };
  if (port != null && !(await ports.listening()).some(x => x.port === port && x.pid === pid)) { scanTick(); return { ok: false, msg: 'Порт уже освобождён или занят другим процессом' }; }
  if (port != null && !(await sameStart(pid, (analysis.ports || []).find(x => x.port === port && x.pid === pid)))) { scanTick(); return { ok: false, msg: 'PID уже занят другим процессом' }; }
  return new Promise(res => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, e => { setTimeout(scanTick, 800); res({ ok: !e, msg: e ? 'Не удалось завершить' : 'Завершён' }); }));
});
// Is the PID still the process the last scan saw? Compares start times; an unreadable start time does not block.
function sameStart(pid, row) {
  if (!row || !row.started) return Promise.resolve(true);
  const ps = `[DateTimeOffset]::new((Get-Process -Id ${Number(pid)}).StartTime).ToUnixTimeMilliseconds()`;
  return new Promise(res => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 8000 }, (e, out) => { const t = Number(String(out).trim()); res(!(t > 0) || Math.abs(t - row.started) <= 3000); }));
}
let dragOff = null;
ipcMain.on('widget-drag', (_e, { phase, x, y }) => {
  if (!widget || widget.isDestroyed()) return;
  const b = widget.getBounds();
  if (phase === 'start') { dragOff = { x: x - b.x, y: y - b.y, w: b.width, h: b.height }; return; }
  if (!dragOff) return;
  if (phase === 'move') {
    const wa = screen.getDisplayNearestPoint({ x, y }).workArea;
    const nx = Math.max(wa.x, Math.min(x - dragOff.x, wa.x + wa.width - dragOff.w));
    const ny = Math.max(wa.y, Math.min(y - dragOff.y, wa.y + wa.height - dragOff.h));
    widget.setBounds({ x: Math.round(nx), y: Math.round(ny), width: dragOff.w, height: dragOff.h });
  } else { const [px, py] = widget.getPosition(); cfg.widgetPos = { x: px, y: py }; saveCfg(); dragOff = null; }
});
ipcMain.handle('unload-model', async (_e, { runtime, model }) => {
  // only models the last scan actually reported as loaded can be unloaded
  const known = analysis && analysis.llm && analysis.llm.local.some(m => m.runtime === runtime && m.model === model);
  if (!known || runtime !== 'ollama') return { ok: false, msg: 'Выгрузка поддерживается только для Ollama' };
  const ok = await require('./src/llm').unloadOllama(model);
  setTimeout(scanTick, 800);
  return { ok, msg: ok ? 'Выгружено' : 'Не удалось выгрузить' };
});
ipcMain.handle('key-set', async (_e, { provider, key }) => { const r = providers.setKey(provider, key); if (r.ok) providers.refresh(true).then(broadcast).catch(() => {}); broadcast(); return r; });
ipcMain.handle('key-clear', async (_e, { provider }) => { const r = providers.clearKey(provider); broadcast(); return r; });
ipcMain.handle('spend-refresh', async () => { await providers.refresh(true); broadcast(); return { ok: true }; });
let speedFile = null;
async function startSpeedTest() {
  if (speed.running) return;
  Object.assign(speed, { running: true, phase: 'ping', live: null, partial: {}, result: null });
  broadcast();
  try {
    const r = await speedtest.run(p => {
      speed.phase = p.phase; speed.live = p.live == null ? null : p.live;
      for (const k of ['pingMs', 'jitterMs', 'down']) if (p[k] != null) speed.partial[k] = p[k];
      broadcast();
    });
    speed.result = r; speed.history = [r, ...speed.history].slice(0, 10);
    try { fs.writeFileSync(speedFile, JSON.stringify(speed.history)); } catch {}
  } catch (e) {
    speed.result = { at: Date.now(), error: 'Нет связи с speed.cloudflare.com — проверьте подключение' };
  } finally { speed.running = false; speed.phase = null; speed.live = null; broadcast(); }
}
ipcMain.handle('speedtest-start', () => { startSpeedTest(); return { ok: true }; });
ipcMain.on('widget-size', (_e, h) => {
  if (!widget || widget.isDestroyed() || !Number.isFinite(h)) return;
  const b = widget.getBounds(), wa = screen.getDisplayMatching(b).workArea;
  h = Math.max(150, Math.min(wa.height - 16, Math.round(h)));   // as tall as the content needs, up to the screen (was a fixed 420 cap that clipped the bottom)
  if (b.height === h || (h < b.height && b.height - h < 40)) return;   // a row that comes and goes must not make the window jump
  const y = Math.max(wa.y, Math.min(b.y, wa.y + wa.height - h));   // keep the grown window on screen
  widget.setBounds({ x: b.x, y, width: b.width, height: h });
  if (dragOff) dragOff.h = h;
});
ipcMain.handle('speed-source', (_e, src) => {
  if (src !== 'net' && src !== 'disk') return { ok: false };
  cfg.speedSrc = src; saveCfg(); syncDisk(); broadcast();
  return { ok: true };
});
// Ports: only this computer's address with a numeric port is ever opened or copied; pinned ports are cleaned and capped.
ipcMain.handle('port-open', (_e, port) => { const u = ports.localUrl(port); if (!u) return { ok: false, msg: 'Неверный порт' }; shell.openExternal(u).catch(() => {}); return { ok: true }; });
ipcMain.handle('history-get', (_e, period) => { const r = history.get(Number(period)); return r ? { ...r, summary: history.summary(Number(period), cfg.warn) } : { period: 0, win: 0, from: 0, points: [], summary: null }; });
ipcMain.handle('port-copy', (_e, port) => { const u = ports.localUrl(port); if (!u) return { ok: false, msg: 'Неверный порт' }; clipboard.writeText(u); return { ok: true }; });
ipcMain.handle('port-fav', (_e, { port, on } = {}) => {
  if (!ports.localUrl(port)) return { ok: false, msg: 'Неверный порт' };
  let next = ports.cleanFavs(cfg.favPorts).filter(p => p !== port);
  if (on) { if (next.length >= ports.MAX_FAV) return { ok: false, msg: `Можно закрепить не больше ${ports.MAX_FAV} портов` }; next.push(port); }
  cfg.favPorts = next; saveCfg(); broadcast();
  return { ok: true };
});
ipcMain.handle('open-update', () => { openUpdate(); return { ok: true }; });
ipcMain.handle('scan-interval', (_e, sec) => {
  if (!SCAN_STEPS.includes(sec)) return { ok: false };
  cfg.scanSec = sec; saveCfg(); broadcast();
  return { ok: true };
});
ipcMain.handle('focus', (_e, { type, p } = {}) => { const r = focus.act(String(type), p, cfg); broadcast(); return r; });
ipcMain.handle('focus-settings', (_e, p = {}) => {
  const cur = focus.opts(cfg), n = { ...cur };
  for (const k of ['enabled', 'frogs', 'tasks', 'lang', 'habits', 'goals', 'phrase', 'notify']) if (typeof p[k] === 'boolean') n[k] = p[k];
  if (p.endHour != null) n.endHour = p.endHour;
  if (p.taskIdleMin != null) n.taskIdleMin = p.taskIdleMin;
  if (p.frogsMax != null) n.frogsMax = p.frogsMax;
  if (p.remindHour != null) n.remindHour = p.remindHour;
  if (p.newPerDay != null) n.newPerDay = p.newPerDay;
  cfg.focus = focus.opts({ focus: n }); saveCfg(); broadcast(); return { ok: true };
});
// task tracker: files are chosen in the system dialogs (the window never sends a path); the tests set PC_MONITOR_TEST_DIR instead
const FILE_MAX = 2 * 1024 * 1024, testDirNow = () => process.env.PC_MONITOR_TEST_DIR || '';
async function withDialog(fn) { dialogOpen = true; try { return await fn(); } finally { dialogOpen = false; if (panel && !panel.isDestroyed()) panel.focus(); } }
const dialogParent = () => panel && !panel.isDestroyed() ? panel : undefined;
ipcMain.handle('tasks-export', async (_e, { format, period } = {}) => {
  const csv = format === 'csv', per = ['today', 'week', 'month', 'all'].includes(period) ? period : 'all', ext = csv ? 'csv' : 'json';
  const testDir = testDirNow(); let file = testDir ? path.join(testDir, 'export.' + ext) : null;
  if (!file) {
    const r = await withDialog(() => dialog.showSaveDialog(dialogParent(), { title: csv ? 'Отчёт по задачам (CSV)' : 'Резервная копия задач (JSON)', defaultPath: path.join(app.getPath('documents'), `pc-monitor-${csv ? 'report' : 'tasks'}-${new Date().toISOString().slice(0, 10)}.${ext}`), filters: [{ name: csv ? 'CSV' : 'JSON', extensions: [ext] }] }));
    if (r.canceled || !r.filePath) return { ok: false, msg: '', canceled: true };
    file = r.filePath;
  }
  try { fs.writeFileSync(file, csv ? focus.taskCsv(per) : JSON.stringify(focus.taskExport(), null, 1)); return { ok: true, msg: 'Сохранено: ' + path.basename(file) }; } catch { return { ok: false, msg: 'Не удалось сохранить файл' }; }
});
ipcMain.handle('tasks-import', async (_e, { format } = {}) => {
  const txt = format === 'txt';
  const testDir = testDirNow(); let file = testDir ? path.join(testDir, txt ? 'import.txt' : 'import.json') : null;
  if (!file) {
    const r = await withDialog(() => dialog.showOpenDialog(dialogParent(), { title: txt ? 'Импорт задач из текста' : 'Импорт задач из резервной копии', properties: ['openFile'], filters: [txt ? { name: 'Текст', extensions: ['txt'] } : { name: 'JSON', extensions: ['json'] }] }));
    if (r.canceled || !r.filePaths[0]) return { ok: false, msg: '', canceled: true };
    file = r.filePaths[0];
  }
  try {
    const st = fs.statSync(file); if (!st.isFile() || st.size > FILE_MAX) return { ok: false, msg: 'Файл больше 2 МБ или это не файл' };
    const text = fs.readFileSync(file, 'utf8'), r = txt ? focus.taskImportTxt(text) : focus.taskImportJson(text);
    broadcast(); return { ok: !!r.ok, msg: r.msg };
  } catch { return { ok: false, msg: 'Не удалось прочитать файл' }; }
});
ipcMain.handle('phrase-copy', (_e, withTranslation) => {
  const ph = focus.summary(cfg).phrase; if (!ph) return { ok: false };
  clipboard.writeText(withTranslation === true ? ph.de + '\n' + ph.ru : ph.de); return { ok: true };
});
ipcMain.handle('tasks-copy', () => { clipboard.writeText(focus.taskReport()); return { ok: true }; });
// guardian: every action is checked against the guardian's own last scan; closing a live process asks first, like 'kill'
ipcMain.handle('guard', async (_e, p = {}) => {
  if (!guard) return { ok: false, msg: 'Страж ещё запускается' };
  let r;
  switch (p.op) {
    case 'apply':
      r = await guard.apply(String(p.id), async x => {
        killing = true;
        const a = await dialog.showMessageBox({ type: 'warning', buttons: ['Закрыть', 'Отмена'], defaultId: 1, cancelId: 1, title: 'Закрыть процесс?', message: `${x.name} (PID ${x.pid})`,
          detail: `${x.reasons.join('\n')}\n\nСначала программе предложат закрыться самой (может спросить о сохранении), через 5 с — принудительно вместе с дочерними процессами.` });
        killing = false; return a.response === 0;
      });
      break;
    case 'dismiss': r = guard.dismiss(String(p.id), !!p.never); break;
    case 'restore': r = guard.restore(+p.pid); break;
    case 'mode': r = guard.setMode(String(p.mode)); break;
    case 'rule': r = guard.setRule(String(p.name || ''), p.list || null); break;
    case 'ask': {
      if (!agent.status().configured) return { ok: false, msg: 'Добавьте ключ Claude в блоке «Страж»' };
      const x = guard.get(String(p.id)); if (!x) return { ok: false, msg: 'Не найдено' };
      broadcast(); await guard.review(x); r = { ok: true, msg: x.verdict || 'Готово' }; break;
    }
    case 'key-set': r = agent.setKey(p.key); if (r.ok) { broadcast(); const v = await agent.verify(cfg.guardModel || agent.MODEL); r = { ok: v.ok, msg: v.ok ? 'Ключ сохранён и работает ✓' : 'Ключ сохранён, но ' + v.msg.charAt(0).toLowerCase() + v.msg.slice(1) }; } break;
    case 'key-test': r = await agent.verify(cfg.guardModel || agent.MODEL); break;
    case 'key-clear': r = agent.clearKey(); break;
    default: return { ok: false, msg: 'Неизвестная команда' };
  }
  broadcast(); return r;
});
ipcMain.on('open-panel', togglePanel);
ipcMain.on('close-panel', () => panel && !panel.isDestroyed() && panel.close());
ipcMain.on('widget-menu', () => Menu.buildFromTemplate([
  { label: 'Подробнее', click: togglePanel }, { label: 'Скрыть виджет', click: () => setWidget(false) }, { type: 'separator' }, ...focusMenu(), { type: 'separator' }, { label: 'Выход', click: () => app.quit() },
]).popup());

app.whenReady().then(() => {
  cfgFile = path.join(app.getPath('userData'), 'settings.json');
  try { cfg = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')) }; } catch { saveCfg(); }
  initGuard();
  setTimeout(() => { if (agent.status().configured) agent.verify(cfg.guardModel || agent.MODEL).then(broadcast).catch(() => {}); }, 15000);   // is the saved key still valid?
  tray = new Tray(makeIcon(0, 0)); tray.setToolTip('PC Monitor');
  tray.on('click', togglePanel); tray.on('double-click', () => setWidget(true)); tray.on('right-click', () => tray.popUpContextMenu(buildMenu()));
  if (cfg.widget) createWidget();
  setInterval(ensureWidget, 20000);
  for (const ev of ['unlock-screen', 'resume']) powerMonitor.on(ev, () => setTimeout(ensureWidget, 1500));
  for (const ev of ['lock-screen', 'suspend']) powerMonitor.on(ev, () => { focus.taskPause(); broadcast(); });   // a task timer does not run while the screen is locked or the PC sleeps
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(ev, () => setTimeout(ensureWidget, 1000));
  fastTick(); diskTick(); gpuTick(); scanTick(); setTimeout(scanLoop, 3000);
  setInterval(portPoll, 10000);
  usage.init(app.getPath('userData')); focus.init(app.getPath('userData'));
  history.init(app.getPath('userData')); history.setEnabled(cfg.history !== false);
  const usageLoop = () => usage.refresh().then(broadcast).catch(() => {}).finally(() => setTimeout(usageLoop, visible(panel) ? 30000 : 300000));
  setTimeout(usageLoop, 10000);
  speedFile = path.join(app.getPath('userData'), 'speedtests.json');
  try { speed.history = JSON.parse(fs.readFileSync(speedFile, 'utf8')).slice(0, 10); speed.result = speed.history[0] || null; } catch {}
  providers.init(app.getPath('userData'));
  const spendLoop = () => providers.refresh(false).then(broadcast).catch(() => {}).finally(() => setTimeout(spendLoop, visible(panel) ? 5 * 60e3 : 30 * 60e3));
  setTimeout(spendLoop, 15000);   // first full pass of the logs runs in the background shortly after start
  setTimeout(() => updateTick(false), 20000); setInterval(() => updateTick(false), 3600e3);   // asks GitHub at most once a day (an hourly pass retries after a failure)
});
app.on('window-all-closed', e => e.preventDefault());   // live in the tray
app.on('second-instance', togglePanel);
app.on('before-quit', () => { usage.save(); history.flush(true); disk.stop(); diskproc.stop(); });
process.on('exit', () => { disk.stop(); diskproc.stop(); history.flush(true); });

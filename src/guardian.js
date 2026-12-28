// Guardian: active control of processes that eat the PC. Keeps a short history of every process (fed by the regular scan,
// no queries of its own), scores how much each one is in the way (0..1) and acts along a ladder:
// lower the priority (reversible) -> close gently -> force. Priorities come back once the load is gone.
// Pure logic + a small engine; every OS action is injected, so tools/test-guardian.js runs without Windows.
const fs = require('fs');

const MIN = 60e3;
const MODES = ['advise', 'balanced', 'autopilot'];
const LISTS = ['never', 'important', 'trusted'];
// important: proposals only, never touched automatically (work in progress, bots, IDEs, VMs, office, calls)
// trusted: may be closed automatically when in the way (updaters, crash reporters, helpers that are known to hang)
const RULE_DEFAULTS = {
  mode: 'balanced',
  never: [],
  important: ['python', 'pythonw', 'node', 'java', 'javaw', 'dotnet', 'docker', 'com.docker.backend', 'code', 'cursor', 'windsurf', 'idea64', 'pycharm64',
    'webstorm64', 'rider64', 'devenv', 'studio64', 'claude', 'codex', 'ollama', 'lm studio', 'obs64', 'ffmpeg', 'blender', 'resolve', 'afterfx',
    'photoshop', 'winword', 'excel', 'powerpnt', 'outlook', 'ms-teams', 'teams', 'telegram', 'zoom', 'discord',
    // browsers: closing the main process (/T) takes every tab and unsent form along — the user decides
    'firefox', 'chrome', 'msedge', 'brave', 'opera', 'vivaldi'],
  trusted: ['werfault', 'wermgr', 'onedrive', 'adobearm', 'adobe_updater', 'googleupdate', 'microsoftedgeupdate', 'crashpad_handler', 'steamwebhelper'],
};
// bump when new defaults must reach rule files saved by an older version (added only where the user has no rule of their own)
const RULES_V = 2;
const OPT = {
  hungGraceMs: 2 * MIN,        // "Not Responding" this long before it is closed (gives a heavy save/load a chance)
  cpuHogPct: 25,               // % of the whole CPU, averaged over procWindowMs
  procWindowMs: 2 * MIN,
  memHogPct: 15,               // % of RAM while RAM is short
  leakMbPerMin: 30, leakMinMb: 800, leakWindowMs: 10 * MIN,   // steady growth (linear fit, R² >= 0.8)
  escalateAfterMs: 5 * MIN,    // lowered priority did not help this long -> offer to close
  restoreAfterMs: 2 * MIN,     // calm this long -> priorities back
  reviewMin: 0.6,              // autopilot: live processes from this score go to Claude
  dupCount: 15, dupMb: 3000,   // many copies of one app: advice only
  snoozeMs: 30 * MIN,
};

const norm = n => String(n || '').trim().toLowerCase().replace(/\.exe$/, '');
const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const r2d = x => Math.round(x * 100) / 100;
const r1 = x => Math.round(x * 10) / 10;

// ---------- pure logic ----------
function avgCpu(samples, since) {
  const s = samples.filter(x => x.at >= since);
  return s.length ? s.reduce((a, b) => a + b.cpu, 0) / s.length : 0;
}
// least squares slope of memory in MB/min and R² (how steady the growth is: a one-off jump or a saw does not count)
function memTrend(samples, since) {
  const s = samples.filter(x => x.at >= since);
  if (s.length < 6) return { slope: 0, r2: 0, spanMs: 0 };
  const xs = s.map(x => (x.at - s[0].at) / MIN), ys = s.map(x => x.memMB), n = s.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; }
  if (!sxx) return { slope: 0, r2: 0, spanMs: 0 };
  return { slope: sxy / sxx, r2: syy ? sxy * sxy / (sxx * syy) : 0, spanMs: s[n - 1].at - s[0].at };
}

// Everything wrong with one process, each with a score. [] = fine.
// t: { firstSeen, samples: [{ at, cpu, memMB }] }, p: { cpu, mem, cpuAvg, memAvg } (system pressure), hungMs: null or how long "Not Responding"
function analyze(t, now, p, hungMs, totalMemMB, o = OPT) {
  const out = [], last = t.samples[t.samples.length - 1];
  if (!last) return out;
  const age = now - t.firstSeen, young = age < 2 * MIN ? 0.5 : 1;   // load right after start is normal
  const gap = t.samples.length > 1 ? last.at - t.samples[t.samples.length - 2].at : 0;   // the scan interval may be 30 s .. 10 min

  if (hungMs != null) {
    const score = clamp(0.5 + 0.4 * hungMs / o.hungGraceMs + (p.cpu || p.mem ? 0.1 : 0));
    out.push({ kind: 'hung', score: r2d(score), reasons: [`не отвечает ${Math.round(hungMs / 1000)} с`].concat(last.memMB > 500 ? [`держит ${last.memMB} МБ`] : []), metrics: { hungSec: Math.round(hungMs / 1000), memMB: last.memMB } });
  }
  const win = Math.max(o.procWindowMs, gap * 2.2), cpu = avgCpu(t.samples, now - win), nCpu = t.samples.filter(x => x.at >= now - win).length;
  if (cpu >= o.cpuHogPct && nCpu >= 2) {
    const score = clamp((0.35 + 0.45 * clamp((cpu - o.cpuHogPct) / (100 - o.cpuHogPct)) + (p.cpu ? 0.2 : -0.2)) * young);
    out.push({ kind: 'cpu_hog', score: r2d(score), reasons: [`в среднем ${r1(cpu)}% CPU за ${Math.round(win / MIN)} мин`, p.cpu ? 'компьютер нагружен' : 'компьютер справляется'], metrics: { cpu: r1(cpu) } });
  }
  const memPct = last.memMB / totalMemMB * 100;
  if (memPct >= o.memHogPct && p.mem) {
    const score = clamp((0.4 + 0.4 * clamp((memPct - o.memHogPct) / 35) + (p.ram >= 95 ? 0.15 : 0)) * young);
    out.push({ kind: 'mem_hog', score: r2d(score), reasons: [`${last.memMB} МБ (${r1(memPct)}% памяти)`, 'свободной памяти мало'], metrics: { memMB: last.memMB, memPct: r1(memPct) } });
  }
  const lw = Math.max(o.leakWindowMs, gap * 6), tr = memTrend(t.samples, now - lw);
  if (tr.spanMs >= lw * 0.8 && tr.slope >= o.leakMbPerMin && tr.r2 >= 0.8 && last.memMB >= o.leakMinMb) {
    const score = clamp(0.45 + 0.3 * clamp(tr.slope / (o.leakMbPerMin * 4)) + (p.mem ? 0.2 : 0));
    out.push({ kind: 'leak', score: r2d(score), reasons: [`память растёт ~${Math.round(tr.slope)} МБ/мин уже ${Math.round(tr.spanMs / MIN)} мин`, `сейчас ${last.memMB} МБ`], metrics: { slope: Math.round(tr.slope), r2: r1(tr.r2), memMB: last.memMB } });
  }
  return out;
}

// What to do with one finding. rule: never | important | trusted | null, loweredMs: how long it already runs with a lowered priority.
function decide(f, mode, rule, loweredMs, hungMs, o = OPT) {
  if (rule === 'never') return 'ignore';
  const manual = mode === 'advise' || rule === 'important';
  if (f.kind === 'hung') return (hungMs || 0) < o.hungGraceMs ? 'ignore' : manual ? 'propose_close' : 'auto_close';
  if (f.score < 0.5) return 'ignore';
  if (f.kind === 'cpu_hog') {
    if (loweredMs == null) return manual ? 'propose_lower' : 'auto_lower';
    if (loweredMs < o.escalateAfterMs) return 'ignore';   // wait for the lower priority to work
  }
  if (manual || mode === 'balanced') return 'propose_close';
  if (rule === 'trusted' && f.score >= o.reviewMin) return 'auto_close';
  return f.score >= o.reviewMin ? 'review' : 'propose_close';   // a live process may hold unsaved work: Claude decides
}

// ---------- engine ----------
// actions: { getPriority(pid), setPriority(pid, prio), close(pid, force) -> Promise<bool>, alive(pid) -> bool, LOW }
// review(proposal, info) -> Promise<{ verdict: 'close'|'lower'|'keep', reason }> (optional), notify(title, body) (optional)
function create({ file, actions, review = null, notify = () => {}, opts = {} }) {
  const o = { ...OPT, ...opts };
  let rules = { ...RULE_DEFAULTS, never: [...RULE_DEFAULTS.never], important: [...RULE_DEFAULTS.important], trusted: [...RULE_DEFAULTS.trusted] };
  const save = () => { try { if (file) fs.writeFileSync(file, JSON.stringify({ v: RULES_V, ...rules }, null, 1)); } catch {} };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (MODES.includes(j.mode)) rules.mode = j.mode;
    for (const l of LISTS) if (Array.isArray(j[l])) rules[l] = j[l].map(norm).filter(Boolean);
    if ((j.v || 1) < RULES_V) {
      const has = n => LISTS.some(l => rules[l].includes(n));
      for (const l of LISTS) for (const n of RULE_DEFAULTS[l]) if (!has(n)) rules[l].push(n);
      save();
    }
  } catch {}

  const tracks = new Map();         // "pid:started" -> { pid, name, started, firstSeen, samples }
  const hungSince = new Map();      // "pid:started" -> first scan that saw it "Not Responding"
  const lowered = new Map();        // pid -> { pid, key, name, original, at }
  const snoozed = new Map();        // "kind:name" -> until
  const log = [];                   // last actions, newest first
  let proposals = [], load = [], calmSince = null, reviewing = false, lastEval = 0;

  const ruleFor = name => { const n = norm(name); return LISTS.find(l => rules[l].includes(n)) || null; };
  const note = (kind, msg) => { log.unshift({ at: Date.now(), kind, msg }); log.length = Math.min(log.length, 40); };
  const snooze = (kind, name, ms = o.snoozeMs) => snoozed.set(kind + ':' + norm(name), Date.now() + ms);
  const snoozedNow = (kind, name, now) => (snoozed.get(kind + ':' + norm(name)) || 0) > now;

  // system load from the fast metrics loop (every 2-5 s): the last minute is what counts
  function feedLoad(s, now) {
    load.push({ at: now, cpu: s.cpu, ram: s.ram });
    while (load.length && load[0].at < now - MIN) load.shift();
  }
  function pressure(warn, crit) {
    if (!load.length) return { cpu: false, mem: false, cpuAvg: 0, ram: 0 };
    const cpu = load.reduce((a, b) => a + b.cpu, 0) / load.length, ram = load.reduce((a, b) => a + b.ram, 0) / load.length;
    return { cpu: cpu >= warn, mem: ram >= crit, cpuAvg: r1(cpu), ram: r1(ram) };   // CPU: "busy" is enough; RAM: only when really short
  }

  function lower(pid, name, key) {
    if (lowered.has(pid)) return { ok: true, msg: `${name}: приоритет уже понижен` };
    try {
      const original = actions.getPriority(pid);
      if (original >= actions.LOW) return { ok: false, msg: `${name}: приоритет уже низкий` };
      actions.setPriority(pid, actions.LOW);
      lowered.set(pid, { pid, key, name, original, at: Date.now() });
      return { ok: true, msg: `Понижен приоритет: ${name}` };
    } catch (e) { return { ok: false, msg: `Не удалось понизить приоритет ${name}: ${e.message}` }; }
  }
  function restore(pid) {
    const l = lowered.get(pid); if (!l) return { ok: false, msg: 'Приоритет не менялся' };
    lowered.delete(pid);
    if (!actions.alive(pid)) return { ok: true, msg: `${l.name} уже закрыт` };
    try { actions.setPriority(pid, l.original); return { ok: true, msg: `Приоритет возвращён: ${l.name}` }; } catch (e) { return { ok: false, msg: `Не удалось вернуть приоритет ${l.name}: ${e.message}` }; }
  }
  async function close(pid, name, hung) {
    // a hung window ignores a polite close; anything else first gets the chance to save and exit
    if (!hung && await actions.close(pid, false)) {
      for (let i = 0; i < 10 && actions.alive(pid); i++) await new Promise(r => setTimeout(r, 500));
      if (!actions.alive(pid)) return { ok: true, msg: `Закрыт: ${name}` };
    }
    const ok = await actions.close(pid, true);
    return { ok, msg: ok ? `Закрыт${hung ? '' : ' принудительно'}: ${name}` : `Не удалось закрыть ${name}` };
  }

  function upsert(p, seen) {
    seen.add(p.key);
    const ex = proposals.find(x => x.key === p.key && (x.status === 'open' || x.status === 'review'));
    if (ex) { Object.assign(ex, { score: p.score, reasons: p.reasons, metrics: p.metrics, action: p.action, upd: Date.now() }); return ex; }
    const n = { ...p, id: p.key + '@' + Date.now(), status: p.status || 'open', at: Date.now(), upd: Date.now() };
    proposals.unshift(n); proposals.length = Math.min(proposals.length, 60);
    if (n.status === 'open' && n.action === 'close') notify(`Страж: ${n.name} мешает работе`, `${n.reasons[0]}. Откройте PC Monitor, чтобы решить.`);
    return n;
  }
  function done(p, seen, status, msg) {
    const n = upsert({ ...p, status }, seen); n.status = status; n.result = msg; note(status === 'failed' ? 'fail' : p.action, msg + ' — ' + p.reasons[0]);
    if (status === 'failed') snooze(p.kind, p.name);   // do not retry every scan
    if (status === 'auto' && p.action === 'close') notify('Страж закрыл процесс', `${p.name}: ${p.reasons[0]}`);
  }

  async function runReview(p) {
    if (!review || reviewing) return;
    reviewing = true; p.status = 'review';
    try {
      const v = await review(p, info(p.pid));
      p.verdict = v.reason ? `${v.verdict}: ${v.reason}` : v.verdict;
      const t = tracks.get(p.tkey);
      if (rules.mode !== 'autopilot' || !t || !actions.alive(p.pid)) { p.status = 'open'; return; }
      if (v.verdict === 'close') { const r = await close(p.pid, p.name, false); p.status = r.ok ? 'auto' : 'failed'; p.result = r.msg; note('close', `${r.msg} — решение Claude: ${v.reason}`); if (r.ok) notify('Страж закрыл процесс', `${p.name}: ${v.reason}`); }
      else if (v.verdict === 'lower') { const r = lower(p.pid, p.name, p.tkey); p.status = r.ok ? 'auto' : 'failed'; p.result = r.msg; note('lower', `${r.msg} — решение Claude: ${v.reason}`); }
      else { p.status = 'dismissed'; snooze(p.kind, p.name); note('keep', `Claude оставил ${p.name}: ${v.reason}`); }
    } catch (e) { p.status = 'open'; p.verdict = 'ошибка: ' + e.message; }
    finally { reviewing = false; }
  }

  // Called after every process scan. s: { list: [{ pid, parentPid, name, cpu, memRss(KB), started }], nr: Set of "Not Responding" pids,
  // skip(p) -> true for protected / own / background-service processes, totalMemMB, warn, crit }
  async function evaluate(s, now = Date.now()) {
    lastEval = now;
    const p = pressure(s.warn, s.crit), seen = new Set(), live = new Set();
    for (const x of s.list) {
      const key = x.pid + ':' + x.started; live.add(key);
      let t = tracks.get(key);
      if (!t) tracks.set(key, t = { pid: x.pid, name: x.name, started: x.started, ppid: x.parentPid, firstSeen: x.started && x.started < now ? x.started : now, samples: [] });
      t.samples.push({ at: now, cpu: x.cpu, memMB: Math.round(x.memRss / 1024) });
      const keep = Math.max(o.leakWindowMs, o.procWindowMs) * 3;
      while (t.samples.length > 2 && t.samples[0].at < now - keep) t.samples.shift();
      if (s.nr.has(x.pid)) { if (!hungSince.has(key)) hungSince.set(key, now); } else hungSince.delete(key);
    }
    for (const k of tracks.keys()) if (!live.has(k)) { tracks.delete(k); hungSince.delete(k); }
    for (const [pid, l] of lowered) if (!live.has(l.key)) lowered.delete(pid);

    for (const x of s.list) {
      if (s.skip(x)) continue;
      const key = x.pid + ':' + x.started, t = tracks.get(key), rule = ruleFor(x.name);
      if (rule === 'never') continue;
      const hungMs = hungSince.has(key) ? now - hungSince.get(key) : null, low = lowered.get(x.pid);
      const found = analyze(t, now, p, hungMs, s.totalMemMB, o).sort((a, b) => b.score - a.score);
      for (const f of found) {
        if (snoozedNow(f.kind, x.name, now)) continue;
        const d = decide(f, rules.mode, rule, low ? now - low.at : null, hungMs, o);
        if (d === 'ignore') continue;
        const action = d.endsWith('lower') ? 'lower' : 'close';
        const reasons = f.reasons.concat(low && action === 'close' ? [`пониженный приоритет не помог за ${Math.round((now - low.at) / MIN)} мин`] : [], rule ? [rule === 'important' ? 'в списке «только предлагать»' : 'в списке «можно закрывать»'] : []);
        const base = { key: f.kind + ':' + key, tkey: key, pid: x.pid, name: x.name, kind: f.kind, action, score: f.score, reasons, metrics: f.metrics };
        if (d === 'auto_lower') { const r = lower(x.pid, x.name, key); done(base, seen, r.ok ? 'auto' : 'failed', r.msg); }
        else if (d === 'auto_close') { const r = await close(x.pid, x.name, f.kind === 'hung'); done(base, seen, r.ok ? 'auto' : 'failed', r.msg); }
        else { const n = upsert(base, seen); if (d === 'review' && n.status === 'open' && !n.verdict) runReview(n); }
        break;   // one action per process per scan
      }
    }

    // many copies of one app (browser tabs, forgotten dev servers): advice, there is no single process to blame
    const groups = new Map();
    for (const x of s.list) { if (s.skip(x)) continue; const g = groups.get(x.name) || { n: 0, mb: 0, cpu: 0 }; g.n++; g.mb += x.memRss / 1024; g.cpu += x.cpu; groups.set(x.name, g); }
    for (const [name, g] of groups) {
      if (g.n < o.dupCount || g.mb < o.dupMb || ruleFor(name) === 'never' || snoozedNow('dup', name, now)) continue;
      upsert({ key: 'dup:' + norm(name), pid: 0, name, kind: 'dup', action: 'advice', score: r2d(clamp(g.mb / (s.totalMemMB * 0.4))), reasons: [`${g.n} копий, вместе ${Math.round(g.mb)} МБ и ${r1(g.cpu)}% CPU`, 'много вкладок или расширений, либо забытые фоновые копии'], metrics: { count: g.n, memMB: Math.round(g.mb) } }, seen);
    }

    // a problem that went away takes its proposal with it
    for (const x of proposals) if (x.status === 'open' && !seen.has(x.key)) x.status = 'gone';
    proposals = proposals.filter(x => !(['gone', 'dismissed'].includes(x.status) && now - x.upd > 10 * MIN));

    // calm long enough: priorities back
    calmSince = !p.cpu && !p.mem ? (calmSince || now) : null;
    if (calmSince && now - calmSince >= o.restoreAfterMs) for (const pid of [...lowered.keys()]) note('restore', restore(pid).msg);
  }

  async function apply(id, confirm) {
    const p = proposals.find(x => x.id === id);
    if (!p || p.action === 'advice') return { ok: false, msg: 'Это совет, а не действие' };
    if (!tracks.get(p.tkey) || !actions.alive(p.pid)) { p.status = 'gone'; return { ok: false, msg: `${p.name} уже не работает` }; }
    if (p.action === 'close' && confirm && !(await confirm(p))) return { ok: false, msg: 'Отменено' };
    const r = p.action === 'lower' ? lower(p.pid, p.name, p.tkey) : await close(p.pid, p.name, p.kind === 'hung');
    p.status = r.ok ? 'applied' : 'failed'; p.result = r.msg; note(r.ok ? p.action : 'fail', r.msg + ' (вручную)');
    return r;
  }
  function dismiss(id, never) {
    const p = proposals.find(x => x.id === id); if (!p) return { ok: false, msg: 'Не найдено' };
    p.status = 'dismissed'; p.upd = Date.now(); snooze(p.kind, p.name);
    if (never) setRule(p.name, 'never');
    return { ok: true, msg: never ? `${p.name}: больше не трогаю` : 'Скрыто на 30 мин' };
  }
  function setMode(m) { if (!MODES.includes(m)) return { ok: false }; rules.mode = m; save(); return { ok: true }; }
  function setRule(name, list) {
    const n = norm(name); if (!n || (list && !LISTS.includes(list))) return { ok: false, msg: 'Неверное правило' };
    for (const l of LISTS) rules[l] = rules[l].filter(x => x !== n);
    if (list) rules[list].push(n);
    save(); return { ok: true, msg: list ? `${name} → ${{ never: 'никогда не трогать', important: 'только предлагать', trusted: 'можно закрывать самому' }[list]}` : `${name}: правило снято` };
  }
  // what Claude may look at for one process: name, age, history; the command line is added (redacted) by the agent
  function info(pid) {
    const t = [...tracks.values()].find(x => x.pid === pid); if (!t) return null;
    const parent = [...tracks.values()].find(x => x.pid === t.ppid);
    const kids = [...tracks.values()].filter(x => x.ppid === pid).length;
    return { pid, name: t.name, parent: parent ? parent.name : null, children: kids, ageMin: Math.round((Date.now() - t.firstSeen) / MIN), hung: [...hungSince.keys()].some(k => k.startsWith(pid + ':')), lowered: lowered.has(pid), rule: ruleFor(t.name),
      history: t.samples.slice(-15).map(x => ({ minAgo: Math.round((Date.now() - x.at) / MIN), cpu: r1(x.cpu), memMB: x.memMB })) };
  }
  function top(n = 10) {
    return [...tracks.values()].map(t => { const l = t.samples[t.samples.length - 1]; return { pid: t.pid, name: t.name, cpu: r1(l.cpu), memMB: l.memMB }; })
      .sort((a, b) => b.cpu - a.cpu || b.memMB - a.memMB).slice(0, n);
  }
  // scan faster while something needs watching (a hung window, a lowered process, an overload)
  const wantsFastScan = (warn = 70) => hungSince.size > 0 || lowered.size > 0 || proposals.some(x => x.status === 'open' || x.status === 'review') || pressure(warn, 101).cpu;

  const summary = () => ({
    mode: rules.mode, rules: { never: rules.never, important: rules.important, trusted: rules.trusted },
    proposals: proposals.filter(x => x.status !== 'gone').slice(0, 20).map(({ tkey, ...x }) => x),
    lowered: [...lowered.values()].map(({ key, original, ...l }) => l), log: log.slice(0, 15), tracked: tracks.size, reviewing, lastEval,
  });

  return { feedLoad, evaluate, apply, dismiss, restore, setMode, setRule, ruleFor, info, top, summary, wantsFastScan, pressure, review: runReview, get: id => proposals.find(x => x.id === id) };
}

module.exports = { create, analyze, decide, memTrend, norm, OPT, MODES, RULE_DEFAULTS };

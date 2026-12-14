// Focus block: frogs of the day, daily habits (German by default), goals with subtasks, motivation.
// Local only: state lives in focus.json next to settings.json. All input is validated here (main process).
const fs = require('fs'), path = require('path');
const { WORDS, PHRASES, SENTENCES } = require('./focus-data');
const isPhraseHabit = h => /фраз|phrase|satz|sätze/i.test(h.t);   // such a habit button opens a German sentence

const EST = [15, 20, 25, 30, 40];   // pomodoro length choices for a frog, minutes
const TASK_POMO = 15 * 60e3;         // one pomodoro of a tracker task in "pomodoro" mode
const LIM = { goals: 20, subs: 50, habits: 8, text: 120, keepDays: 60, tasks: 500, log: 200, taskText: 200, taskKeepDays: 90 };
const OPT_DEFAULTS = { enabled: true, frogs: true, lang: true, habits: true, goals: true, phrase: true, frogsMax: 2, remindHour: 14, notify: true, newPerDay: 5, tasks: true, endHour: 18, taskIdleMin: 15 };
const STEPS = [1, 3, 7, 14, 30];   // spaced repetition: days until the next review after the 1st..5th "know"
const MIGRATED_STEP = 3;           // words ticked before 0.12 continue from the 7-day interval
const opts = cfg => {
  const o = { ...OPT_DEFAULTS, ...((cfg && cfg.focus) || {}) };
  o.frogsMax = Math.max(1, Math.min(5, Math.round(+o.frogsMax) || 2));
  o.remindHour = Math.max(0, Math.min(23, Math.round(+o.remindHour) || 14));
  o.newPerDay = Math.max(1, Math.min(20, Math.round(+o.newPerDay) || 5));
  const eh = Math.round(+o.endHour), im = Math.round(+o.taskIdleMin);
  o.endHour = Number.isFinite(eh) ? Math.max(0, Math.min(23, eh)) : 18;          // end-of-day list of the task tracker
  o.taskIdleMin = Number.isFinite(im) ? Math.max(0, Math.min(120, im)) : 15;     // minutes without input after which the timer stops (0 = never)
  return o;
};

let file = null, db = null;
const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayNum = d => Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5);
let uidSeq = 0;
const uid = () => Date.now().toString(36) + (uidSeq++ % 1296).toString(36).padStart(2, '0') + Math.random().toString(36).slice(2, 5);
const str = (s, n = LIM.text) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const minutes = v => Math.max(1, Math.min(240, Math.round(+v) || 15));
const fresh = () => ({ frogs: [], goals: [], habits: [{ id: 'de', t: 'Немецкий', min: 15, word: true, days: {} }], known: [], cards: null, intro: {}, lapses: 0, shift: { day: '', phrase: 0, sentence: 0, skip: [] }, notified: '', learned: {}, pomo: {}, timer: null, tasks: [], ttimer: null, taskNotified: '' });

function init(dir) {
  file = path.join(dir, 'focus.json'); db = fresh();
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const k of ['frogs', 'goals', 'habits', 'known']) if (Array.isArray(j[k])) db[k] = j[k];
    if (j.shift && typeof j.shift === 'object') db.shift = { ...db.shift, ...j.shift, skip: Array.isArray(j.shift.skip) ? j.shift.skip : [] };
    if (j.cards && typeof j.cards === 'object') db.cards = j.cards;
    if (j.intro && typeof j.intro === 'object') db.intro = j.intro;
    if (Number.isFinite(j.lapses)) db.lapses = j.lapses;
    if (typeof j.notified === 'string') db.notified = j.notified;
    for (const k of ['learned', 'pomo']) if (j[k] && typeof j[k] === 'object') db[k] = j[k];
    if (j.timer && Number.isFinite(j.timer.end)) db.timer = j.timer;
    if (Array.isArray(j.tasks)) db.tasks = j.tasks.map(cleanTask).filter(Boolean).slice(0, LIM.tasks);
    if (j.ttimer && typeof j.ttimer.id === 'string' && Number.isFinite(j.ttimer.start)) db.ttimer = { id: j.ttimer.id, start: j.ttimer.start, beat: Number.isFinite(j.ttimer.beat) ? j.ttimer.beat : j.ttimer.start, ...(Number.isFinite(j.ttimer.end) ? { end: j.ttimer.end } : {}) };
    if (typeof j.taskNotified === 'string') db.taskNotified = j.taskNotified;
    for (const h of db.habits) if (!h.days || typeof h.days !== 'object') h.days = {};
    recoverTimer(Date.now());   // the app was closed while a task timer ran
  } catch {}
}
function save() { if (file) try { fs.writeFileSync(file, JSON.stringify(db, null, 1)); } catch {} }
const reset = () => { db = fresh(); };   // tests

const shiftFor = now => { const k = dayKey(now); if (db.shift.day !== k) db.shift = { day: k, phrase: 0, sentence: 0, skip: [] }; return db.shift; };
const streakOf = (h, now) => {
  let n = 0; const d = new Date(now);
  if (!h.days[dayKey(d)]) d.setDate(d.getDate() - 1);   // today not done yet: the streak is still alive until midnight
  while (h.days[dayKey(d)]) { n++; d.setDate(d.getDate() - 1); }
  return n;
};
const weekOf = (h, now) => { const a = []; const d = new Date(now); d.setDate(d.getDate() - 6); for (let i = 0; i < 7; i++) { a.push(!!h.days[dayKey(d)]); d.setDate(d.getDate() + 1); } return a; };
const addDays = (now, n) => { const d = new Date(now); d.setDate(d.getDate() + n); return dayKey(d); };

// cards: word -> { step, due, again } (step = successful reviews so far; done = learned; again = order of "don't know")
function ensureCards(now) {
  if (db.cards) return;
  db.cards = {};
  db.known.forEach((w, i) => { db.cards[w] = { step: MIGRATED_STEP, due: addDays(now, Math.floor(i / 5)) }; });   // 5 a day, not all at once
  if (db.known.length) save();
}

// Today's queue: reviews that are due, then new words (daily limit), then today's "don't know" ones;
// skipped words go to the end. -> { word | null, isNew, due: reviews waiting, newLeft }
function wordQueue(o, now) {
  ensureCards(now);
  const key = dayKey(now), skip = shiftFor(now).skip;
  const mine = WORDS.filter(w => { const c = db.cards[w]; return c && !c.done && c.due <= key; });
  const today = w => !!db.cards[w].again && db.cards[w].due === key;   // "don't know" from an earlier day is an ordinary review
  const due = mine.filter(w => !today(w)).sort((a, b) => db.cards[a].due.localeCompare(db.cards[b].due));
  const again = mine.filter(today).sort((a, b) => db.cards[a].again - db.cards[b].again);
  const unseen = WORDS.filter(w => !db.cards[w]);
  const newLeft = Math.max(0, Math.min(unseen.length, o.newPerDay - (db.intro[key] || 0)));
  const all = [...due, ...(newLeft ? unseen : []), ...again];
  const q = all.filter(w => !skip.includes(w)).concat(skip.filter(w => all.includes(w)));
  const word = q[0] || null;
  return { word, isNew: !!word && !db.cards[word], due: mine.length, newLeft };
}

function grade(know, p, o, now) {
  const q = wordQueue(o, now), w = q.word, key = dayKey(now);
  if (!w || (p.id && p.id !== w.split('|')[0])) return;   // a second click on a card that is already graded
  if (!db.cards[w]) db.intro[key] = (db.intro[key] || 0) + 1;
  const c = db.cards[w] || { step: 0, due: key };
  if (!know) db.cards[w] = { step: 0, due: key, again: ++db.lapses };
  else if (c.step >= STEPS.length) { db.cards[w] = { step: c.step, due: c.due, done: key }; db.learned[key] = (db.learned[key] || 0) + 1; }
  else db.cards[w] = { step: c.step + 1, due: addDays(now, STEPS[c.step]) };
  const sh = shiftFor(now); sh.skip = sh.skip.filter(x => x !== w);
}

// Pure: one most important direct recommendation. st = { frogs, carry, habits, goals }, o = options, hour = 0..23
function recommend(st, o, hour) {
  const late = hour >= o.remindHour;
  if (o.frogs) {
    if (st.carry.length) return { text: `Вчерашняя лягушка «${st.carry[0].t}» не съедена. Перенеси на сегодня или убери.`, urgent: late };
    const open = st.frogs.filter(f => !f.done);
    if (!st.frogs.length) return { text: `Лягушки на сегодня не выбраны. Выбери 1–${o.frogsMax} самые неприятные задачи.`, urgent: late };
    if (open.length && late) return { text: `Уже ${hour}:00, а лягушка «${open[0].t}» не съедена. Сделай её сейчас: 25 минут без отвлечений.`, urgent: true };
    if (open.length) return { text: `Начни с лягушки «${open[0].t}» — до почты и чатов.`, urgent: false };
  }
  if (o.habits) {
    const h = st.habits.find(x => !x.doneToday);
    if (h) return { text: `${h.t} сегодня не отмечен. Хватит ${h.min} минут${h.streak ? ` — не прерывай серию из ${h.streak} дн.` : '.'}`, urgent: hour >= 18 };
  }
  if (o.goals) {
    const g = st.goals.find(x => x.total === 0);
    if (g) return { text: `У цели «${g.t}» нет шагов. Разбей её на подзадачи — первая должна быть смешно простой.`, urgent: false };
    const n = st.goals.find(x => x.next);
    if (n && !st.frogs.length) return { text: `Следующий шаг по цели «${n.t}»: ${n.subs.find(s => s.id === n.next).t}.`, urgent: false };
  }
  const best = st.habits.reduce((m, h) => Math.max(m, h.streak), 0);
  return { text: best > 1 ? `Главное на сегодня сделано. Серия ${best} дн. — так держать.` : 'Главное на сегодня сделано. Можно отдохнуть.', urgent: false };
}

function summary(cfg, now = new Date()) {
  const o = opts(cfg); if (!db) return { opts: o, enabled: false };
  const key = dayKey(now), weekAgo = new Date(now); weekAgo.setDate(weekAgo.getDate() - 6);
  const frogs = db.frogs.filter(f => f.day === key);
  const carry = db.frogs.filter(f => f.day < key && !f.done);
  const habits = db.habits.map(h => ({ id: h.id, t: h.t, min: h.min, word: !!h.word, phrases: isPhraseHabit(h), doneToday: !!h.days[key], streak: streakOf(h, now), total: Object.keys(h.days).length, week: weekOf(h, now) }));
  const active = new Set(frogs.filter(f => !f.done).map(f => f.subId).filter(Boolean));
  const goals = db.goals.map(g => {
    const done = g.subs.filter(s => s.done).length, nx = g.subs.find(s => !s.done);
    return { id: g.id, t: g.t, subs: g.subs.map(s => ({ id: s.id, t: s.t, done: !!s.done, frog: active.has(s.id) })), done, total: g.subs.length, pct: g.subs.length ? Math.round(done / g.subs.length * 100) : 0, next: nx ? nx.id : null };
  });
  const wq = wordQueue(o, now), raw = wq.word && wq.word.split('|');
  const ph = PHRASES[(dayNum(now) + shiftFor(now).phrase) % PHRASES.length].split('|');
  const sn = SENTENCES[(dayNum(now) + (shiftFor(now).sentence || 0)) % SENTENCES.length].split('|');
  const rec = recommend({ frogs, carry, habits, goals }, o, now.getHours());
  return {
    opts: o, enabled: o.enabled, day: key,
    frogs: frogs.map(f => ({ id: f.id, t: f.t, done: !!f.done, est: f.est || 25, pomo: f.pomo || 0 })),
    timer: db.timer, pomoToday: db.pomo[key] || 0,
    learned: { day: db.learned[key] || 0, month: Object.entries(db.learned).reduce((a, [k, n]) => a + (k.startsWith(key.slice(0, 7)) ? n : 0), 0) }, carry: carry.map(f => ({ id: f.id, t: f.t })),
    frogsWeek: db.frogs.filter(f => f.done && f.doneDay >= dayKey(weekAgo)).length,
    tasks: o.tasks ? taskView(key, now) : null,
    habits, goals, word: raw ? { de: raw[0], ru: raw[1], isNew: wq.isNew } : null, words: { due: wq.due, newLeft: wq.newLeft }, phrase: { de: ph[0], ru: ph[1] }, sentence: { de: sn[0], ru: sn[1] }, rec,
  };
}

// Returns a reminder text at most once a day (only when something is urgent), or null.
function reminder(cfg, now = new Date()) {
  const o = opts(cfg); if (!db || !o.enabled || !o.notify || db.notified === dayKey(now)) return null;
  const s = summary(cfg, now); if (!s.rec.urgent) return null;
  db.notified = dayKey(now); save(); return s.rec.text;
}

// Pomodoro finished? Returns a notification text (once), or null. A timer that ran out long ago (PC asleep, app closed) is dropped.
function tick(now = new Date()) {
  const tm = db && db.timer; if (!tm || now.getTime() < tm.end) return null;
  db.timer = null; let msg = null;
  const f = db.frogs.find(x => x.id === tm.id);
  if (f && now.getTime() - tm.end < 10 * 60e3) {
    const key = dayKey(now); db.pomo[key] = (db.pomo[key] || 0) + 1; f.pomo = (f.pomo || 0) + 1;
    msg = `Помидор ${tm.min} мин готов: «${f.t}». Сделай перерыв 5 минут. Если лягушка съедена — отметь ✓.`;
  }
  save(); return msg;
}
const stopTimer = id => { if (db.timer && db.timer.id === id) db.timer = null; };

const NO = msg => ({ ok: false, msg });
const OK = { ok: true };

const goalOf = id => db.goals.find(g => g.id === id);
function frogAdd(t, o, now, link, est) {
  t = str(t); if (!t) return NO('Пустая задача');
  const key = dayKey(now);
  if (db.frogs.filter(f => f.day === key).length >= o.frogsMax) return NO(`Лимит: ${o.frogsMax} на день. Убери одну или увеличь лимит в настройках.`);
  db.frogs.push({ id: uid(), t, day: key, done: false, est: EST.includes(+est) ? +est : 25, ...(link || {}) });
  return OK;
}
// ---- task tracker: tasks of the day, time kept as intervals [start, end] in ms, end-of-day list, export / import ----
const validDay = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00')) && s >= '2000-01-01' && s <= '2099-12-31';
const okInterval = a => Array.isArray(a) && a.length === 2 && Number.isFinite(a[0]) && Number.isFinite(a[1]) && a[0] > 9.46e11 && a[1] > a[0] && a[1] < 4.1e12 && a[1] - a[0] <= 72 * 3600e3;
function cleanTask(x) {   // anything that comes from a file is rebuilt field by field
  if (!x || typeof x !== 'object') return null;
  const id = typeof x.id === 'string' && /^[\w-]{1,40}$/.test(x.id) ? x.id : null, t = str(x.t, LIM.taskText);
  if (!id || !t || !validDay(x.day)) return null;
  const task = { id, t, day: x.day, done: !!x.done, log: (Array.isArray(x.log) ? x.log : []).filter(okInterval).slice(0, LIM.log).map(a => [Math.round(a[0]), Math.round(a[1])]) };
  if (x.mode === 'pomo') task.mode = 'pomo';
  if (task.done) task.doneDay = validDay(x.doneDay) ? x.doneDay : x.day;
  return task;
}
const bounds = key => { const [y, m, d] = key.split('-').map(Number); return [new Date(y, m - 1, d).getTime(), new Date(y, m - 1, d + 1).getTime()]; };
const capEnd = (tm, ms) => tm.end ? Math.min(ms, tm.end) : ms;   // a pomodoro never counts past its 15 minutes
const taskLog = (t, ms) => db.ttimer && db.ttimer.id === t.id ? t.log.concat([[db.ttimer.start, Math.max(capEnd(db.ttimer, ms), db.ttimer.start)]]) : t.log;
const spentOn = (t, key, ms) => { const [s, e] = bounds(key); return taskLog(t, ms).reduce((a, [x, y]) => a + Math.max(0, Math.min(y, e) - Math.max(x, s)), 0); };
const spentAll = (t, ms) => taskLog(t, ms).reduce((a, [x, y]) => a + Math.max(0, y - x), 0);
const durText = ms => { const m = Math.round(ms / 60e3), h = Math.floor(m / 60); return h ? `${h} ч ${m % 60} мин` : `${m} мин`; };
// when the running pomodoro of this task ends: what is left of the current 15 minutes, counted from now
function setPomoEnd(t, ms) {
  const tm = db.ttimer; if (!tm || tm.id !== t.id) return;
  delete tm.end;
  if (t.mode === 'pomo') tm.end = ms + TASK_POMO - spentAll(t, ms) % TASK_POMO;
}
const clockText = ms => { const m = Math.round(ms / 60e3); return Math.floor(m / 60) + ':' + pad(m % 60); };

// more than LIM.log intervals: everything before today is folded into one interval per day (the daily totals stay exact)
function compactLog(t, now) {
  const today = bounds(dayKey(new Date(now)))[0], old = new Map(), keep = [];
  for (const [a, b] of t.log) { if (b <= today) { const k = dayKey(new Date(a)); old.set(k, (old.get(k) || 0) + b - a); } else keep.push([a, b]); }
  t.log = [...old].sort().map(([k, ms]) => { const s = bounds(k)[0]; return [s, s + ms]; }).concat(keep);
  while (t.log.length > LIM.log) { const [x, y] = t.log.splice(0, 2); t.log.unshift([x[0], x[0] + (x[1] - x[0]) + (y[1] - y[0])]); }   // still too many today: the oldest pairs are summed, nothing is dropped
}
// a closed interval joins the previous one when the pause between them is under a minute
function pushInterval(t, start, end, now) {
  if (!(end - start >= 1000)) return;
  const last = t.log[t.log.length - 1];
  if (last && start >= last[1] && start - last[1] < 60e3) last[1] = end; else t.log.push([start, end]);
  if (t.log.length > LIM.log) compactLog(t, now);
}
let lastBeatSave = 0;
function stopTaskTimer(end, now) {
  const tm = db.ttimer; if (!tm) return null;
  db.ttimer = null; const t = db.tasks.find(x => x.id === tm.id);
  if (t) pushInterval(t, tm.start, Math.max(tm.start, capEnd(tm, end)), now);
  return t || null;
}
// every metrics tick: the timer's heartbeat, and the stop when the user has been away (idleSec = seconds without input)
function taskTick(cfg, now = new Date(), idleSec = 0) {
  const tm = db && db.ttimer; if (!tm) return null;
  const o = opts(cfg), ms = now.getTime();
  if (!o.enabled || !o.tasks) { stopTaskTimer(ms, ms); save(); return null; }   // a hidden section does not keep counting
  if (o.taskIdleMin > 0 && idleSec >= o.taskIdleMin * 60 && !(tm.end && ms - idleSec * 1000 >= tm.end)) {
    const end = Math.max(tm.start, ms - idleSec * 1000), t = stopTaskTimer(end, ms); save();
    return t ? `Таймер остановлен: ${o.taskIdleMin} мин без клавиатуры и мыши. По задаче «${t.t}» записано ${durText(end - tm.start)}.` : null;
  }
  if (tm.end && ms >= tm.end) {
    const t = stopTaskTimer(tm.end, ms); save();
    if (!t || ms - tm.end >= 10 * 60e3) return null;   // ran out long ago (PC asleep): no stale notification
    return `Помидорка 15 мин готова: «${t.t}» (всего ${Math.floor(spentAll(t, ms) / TASK_POMO)}). Сделай перерыв 5 минут.`;
  }
  tm.beat = ms; if (ms - lastBeatSave >= 60e3) { lastBeatSave = ms; save(); }
  return null;
}
// screen locked / sleep: the interval ends now
function taskPause(now = new Date()) { if (db && db.ttimer) { stopTaskTimer(now.getTime(), now.getTime()); save(); } }
// the app was closed while a timer ran: the interval ends at the last heartbeat (at most 12 hours)
function recoverTimer(ms) {
  const tm = db.ttimer; if (!tm) return;
  stopTaskTimer(Math.min(Number.isFinite(tm.beat) ? tm.beat : tm.start, tm.start + 12 * 3600e3), ms); save();
}

function taskAdd(t, now) {
  t = str(t, LIM.taskText); if (!t) return NO('Пустая задача');
  if (db.tasks.length >= LIM.tasks) return NO(`Лимит: ${LIM.tasks} задач. Удали старые.`);
  db.tasks.push({ id: uid(), t, day: dayKey(now), done: false, log: [] }); return OK;
}
function taskAct(type, p, key, now) {
  const ms = now.getTime(), t = db.tasks.find(x => x.id === p.id);
  switch (type) {
    case 'taskAdd': return taskAdd(p.t, now);
    case 'taskStop': stopTaskTimer(ms, ms); return OK;
    case 'taskCarryAll': for (const x of db.tasks) if (x.day < key && !x.done) x.day = key; return OK;
    case 'taskTomorrowAll': {
      const next = addDays(now, 1);
      for (const x of db.tasks) if (x.day === key && !x.done) { if (db.ttimer && db.ttimer.id === x.id) stopTaskTimer(ms, ms); x.day = next; }
      return OK;
    }
  }
  if (!t) return NO('Не найдено');
  switch (type) {
    case 'taskStart':
      if (t.done) return NO('Задача уже выполнена');
      if (db.ttimer && db.ttimer.id === t.id) return OK;
      stopTaskTimer(ms, ms); db.ttimer = { id: t.id, start: ms, beat: ms }; setPomoEnd(t, ms); t.day = key; lastBeatSave = ms; return OK;   // one timer at a time; starting an old task brings it to today
    case 'taskToggle':
      t.done = !t.done; if (t.done) { if (db.ttimer && db.ttimer.id === t.id) stopTaskTimer(ms, ms); t.doneDay = key; } else delete t.doneDay;
      return OK;
    case 'taskRemove': if (db.ttimer && db.ttimer.id === t.id) stopTaskTimer(ms, ms); db.tasks = db.tasks.filter(x => x !== t); return OK;
    case 'taskMin': {   // forgot to start the timer: add minutes that ended just now
      const m = Math.round(+p.min); if (!(m >= 1 && m <= 480)) return NO('Минуты: от 1 до 480');
      t.log.push([ms - m * 60e3, ms]); if (t.log.length > LIM.log) compactLog(t, ms); setPomoEnd(t, ms); return OK;
    }
    case 'taskMode': if (t.mode === 'pomo') delete t.mode; else t.mode = 'pomo'; setPomoEnd(t, ms); return OK;
    case 'taskCarry': if (!t.done) t.day = key; return OK;
    case 'taskTomorrow': if (db.ttimer && db.ttimer.id === t.id) stopTaskTimer(ms, ms); if (!t.done) t.day = addDays(now, 1); return OK;
  }
  return NO('Неизвестное действие');
}
const TASK_ACTS = new Set(['taskAdd', 'taskStart', 'taskStop', 'taskToggle', 'taskRemove', 'taskMin', 'taskMode', 'taskCarry', 'taskCarryAll', 'taskTomorrow', 'taskTomorrowAll']);

function taskView(key, now) {
  const ms = now.getTime();
  const pomoOf = (t, total, running) => t.mode !== 'pomo' ? null : { done: Math.floor(total / TASK_POMO), left: running && db.ttimer.end ? Math.max(0, db.ttimer.end - ms) : TASK_POMO - total % TASK_POMO };
  const row = t => { const total = spentAll(t, ms), running = !!(db.ttimer && db.ttimer.id === t.id); return { id: t.id, t: t.t, done: !!t.done, today: spentOn(t, key, ms), total, running, pomo: pomoOf(t, total, running) }; };
  const today = db.tasks.filter(t => t.day === key).map(row).sort((a, b) => a.done - b.done);
  const run = db.ttimer && db.tasks.find(t => t.id === db.ttimer.id);
  return {
    today, carry: db.tasks.filter(t => t.day < key && !t.done).map(t => ({ id: t.id, t: t.t, day: t.day })),
    later: db.tasks.filter(t => t.day > key && !t.done).length, doneCount: today.filter(t => t.done).length,
    tracked: db.tasks.reduce((a, t) => a + spentOn(t, key, ms), 0), running: run ? { id: run.id, t: run.t, since: db.ttimer.start } : null,
  };
}
// tasks that belong to the day or have time recorded on it
const dayRows = (key, ms) => db.tasks.filter(t => t.day === key || spentOn(t, key, ms) > 0);
function taskReport(now = new Date()) {
  const key = dayKey(now), ms = now.getTime(), rows = dayRows(key, ms), [y, m, d] = key.split('-');
  const lines = [`Итог за ${d}.${m}.${y}`, ...rows.map(t => `${t.done ? '✓' : '○'} ${t.t} — ${clockText(spentOn(t, key, ms))}`)];
  if (!rows.length) lines.push('Задач нет.');
  lines.push(`Всего: ${clockText(rows.reduce((a, t) => a + spentOn(t, key, ms), 0))} · выполнено ${rows.filter(t => t.done).length} из ${rows.length}`);
  return lines.join('\n');
}
// once a day from endHour: the day in one line (null when there is nothing to sum up)
function taskReminder(cfg, now = new Date()) {
  const o = opts(cfg); if (!db || !o.enabled || !o.tasks || !o.notify) return null;
  const key = dayKey(now), ms = now.getTime(); if (db.taskNotified === key || now.getHours() < o.endHour) return null;
  const rows = dayRows(key, ms); if (!rows.length) return null;
  const left = rows.filter(t => !t.done), total = rows.reduce((a, t) => a + spentOn(t, key, ms), 0);
  db.taskNotified = key; save();
  return `Итог дня: выполнено ${rows.length - left.length} из ${rows.length}, ${durText(total)}.` + (left.length ? ` Не закрыты: ${left.slice(0, 3).map(t => '«' + t.t + '»').join(', ')}${left.length > 3 ? ` и ещё ${left.length - 3}` : ''}.` : ' Всё закрыто.');
}

// export: a backup (JSON, everything) and a report (CSV, minutes per task and day)
function taskExport(now = new Date()) {
  const ms = now.getTime();
  return { app: 'pc-monitor', kind: 'tasks', v: 1, exportedAt: now.toISOString(), tasks: db.tasks.map(t => ({ id: t.id, t: t.t, day: t.day, done: !!t.done, ...(t.done ? { doneDay: t.doneDay } : {}), ...(t.mode ? { mode: t.mode } : {}), log: taskLog(t, ms).map(a => [a[0], a[1]]) })) };
}
// a cell never starts like a formula (= + - @), so a task title cannot turn into one in a spreadsheet
const csvCell = v => { let s = String(v == null ? '' : v).replace(/\r?\n/g, ' '); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
function taskCsv(period, now = new Date()) {
  const ms = now.getTime(), end = dayKey(now);
  const from = period === 'today' ? end : period === 'week' ? addDays(now, -6) : period === 'month' ? addDays(now, -29) : '0000-00-00';
  const rows = [];
  for (const t of db.tasks) {
    const days = new Map();
    for (const [a, b] of taskLog(t, ms)) {
      let s = a, guard = 0;
      while (s < b && guard++ < 400) { const k = dayKey(new Date(s)), e = Math.min(b, bounds(k)[1]); days.set(k, (days.get(k) || 0) + e - s); s = e; }
    }
    let any = false;
    for (const [k, v] of days) if (k >= from && k <= end) { any = true; rows.push([k, t.t, t.done ? 'выполнена' : 'открыта', Math.round(v / 60e3)]); }
    if (!any && t.day >= from && t.day <= end) rows.push([t.day, t.t, t.done ? 'выполнена' : 'открыта', 0]);
  }
  rows.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  return '﻿' + ['Дата;Задача;Статус;Минуты', ...rows.map(r => [csvCell(r[0]), csvCell(r[1]), csvCell(r[2]), String(r[3])].join(';'))].join('\r\n') + '\r\n';
}
// import: only our own JSON format and plain lines of text; nothing existing is changed or removed
function pruneTasks(now) {
  const cut = dayKey(new Date(now.getTime() - LIM.taskKeepDays * 864e5));
  db.tasks = db.tasks.filter(t => !t.done || (t.doneDay || t.day) >= cut);
}
function taskImportJson(text, now = new Date()) {
  let j; try { j = JSON.parse(String(text).replace(/^﻿/, '')); } catch { return NO('Файл не похож на выгрузку трекера: это не JSON'); }
  if (!j || j.app !== 'pc-monitor' || j.kind !== 'tasks' || j.v !== 1 || !Array.isArray(j.tasks)) return NO('Это не выгрузка трекера задач PC Monitor');
  if (j.tasks.length > 10000) return NO('В файле слишком много записей');
  const have = new Set(db.tasks.map(t => t.id)); let added = 0, skipped = 0, bad = 0;
  for (const x of j.tasks) {
    const t = cleanTask(x); if (!t) { bad++; continue; }
    if (have.has(t.id) || db.tasks.length >= LIM.tasks) { skipped++; continue; }
    db.tasks.push(t); have.add(t.id); added++;
  }
  pruneTasks(now); save();
  return { ok: true, added, skipped, bad, msg: `Добавлено: ${added}, пропущено: ${skipped}, с ошибками: ${bad}` };
}
function taskImportTxt(text, now = new Date()) {
  let added = 0, skipped = 0;
  for (const line of String(text).replace(/^﻿/, '').split(/\r?\n/).slice(0, 10000)) {
    const t = str(line, LIM.taskText); if (!t || t.startsWith('#')) continue;
    if (db.tasks.length >= LIM.tasks) { skipped++; continue; }
    db.tasks.push({ id: uid(), t, day: dayKey(now), done: false, log: [] }); added++;
  }
  save();
  return { ok: true, added, skipped, bad: 0, msg: `Добавлено: ${added}, пропущено: ${skipped}` };
}

function act(type, p, cfg, now = new Date()) {
  if (!db) return NO('Фокус не инициализирован'); p = p || {};
  const o = opts(cfg), key = dayKey(now);
  let r = OK;
  if (TASK_ACTS.has(type)) { r = taskAct(type, p, key, now); if (r.ok) { pruneTasks(now); save(); } return r; }
  switch (type) {
    case 'frogAdd': r = frogAdd(p.t, o, now, null, p.est); break;
    case 'frogEst': { const f = db.frogs.find(x => x.id === p.id); if (!f) return NO('Не найдено'); f.est = EST[(EST.indexOf(f.est || 25) + 1) % EST.length]; break; }
    case 'frogStart': {
      const f = db.frogs.find(x => x.id === p.id && x.day === key && !x.done); if (!f) return NO('Не найдено');
      if (db.timer && db.timer.end > now.getTime()) return NO('Помидор уже идёт — дождись конца или останови его');
      const min = f.est || 25; db.timer = { id: f.id, min, end: now.getTime() + min * 60e3 }; break;
    }
    case 'frogStop': db.timer = null; break;
    case 'frogToggle': {
      const f = db.frogs.find(x => x.id === p.id); if (!f) return NO('Не найдено');
      f.done = !f.done; if (f.done) stopTimer(f.id); if (f.done) f.doneDay = key; else delete f.doneDay;
      const g = f.goalId && goalOf(f.goalId), s = g && g.subs.find(x => x.id === f.subId); if (s) s.done = f.done;
      break;
    }
    case 'frogRemove': stopTimer(p.id); db.frogs = db.frogs.filter(x => x.id !== p.id); break;
    case 'frogCarry': {
      const f = db.frogs.find(x => x.id === p.id && x.day < key && !x.done); if (!f) return NO('Не найдено');
      if (db.frogs.filter(x => x.day === key).length >= o.frogsMax) return NO(`Лимит: ${o.frogsMax} на день`);
      f.day = key; break;
    }
    case 'goalAdd': {
      const t = str(p.t); if (!t) return NO('Пустое название'); if (db.goals.length >= LIM.goals) return NO('Слишком много целей');
      db.goals.push({ id: uid(), t, subs: [] }); break;
    }
    case 'goalRemove': db.goals = db.goals.filter(g => g.id !== p.id); break;
    case 'subAdd': {
      const g = goalOf(p.goalId), t = str(p.t); if (!g) return NO('Цель не найдена'); if (!t) return NO('Пустая подзадача'); if (g.subs.length >= LIM.subs) return NO('Слишком много подзадач');
      g.subs.push({ id: uid(), t, done: false }); break;
    }
    case 'subToggle': { const g = goalOf(p.goalId), s = g && g.subs.find(x => x.id === p.id); if (!s) return NO('Не найдено'); s.done = !s.done; break; }
    case 'subRemove': { const g = goalOf(p.goalId); if (!g) return NO('Не найдено'); g.subs = g.subs.filter(x => x.id !== p.id); break; }
    case 'subMove': {
      const g = goalOf(p.goalId), i = g ? g.subs.findIndex(x => x.id === p.id) : -1, j = i + (p.dir < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= g.subs.length) return NO('Некуда двигать');
      [g.subs[i], g.subs[j]] = [g.subs[j], g.subs[i]]; break;
    }
    case 'subToFrog': {
      const g = goalOf(p.goalId), s = g && g.subs.find(x => x.id === p.id); if (!s) return NO('Не найдено');
      if (db.frogs.some(f => f.day === key && f.subId === s.id)) return NO('Уже в лягушках на сегодня');
      r = frogAdd(`${s.t} — ${g.t}`, o, now, { goalId: g.id, subId: s.id }); break;
    }
    case 'edit': {   // rename a frog / goal / subtask / habit (habit: also minutes per day)
      const t = str(p.t, p.kind === 'habit' ? 40 : p.kind === 'task' ? LIM.taskText : LIM.text); if (!t) return NO('Пустой текст');
      const g = goalOf(p.goalId);
      const x = p.kind === 'frog' ? db.frogs.find(v => v.id === p.id) : p.kind === 'goal' ? goalOf(p.id) : p.kind === 'sub' ? g && g.subs.find(v => v.id === p.id) : p.kind === 'habit' ? db.habits.find(v => v.id === p.id) : p.kind === 'task' ? db.tasks.find(v => v.id === p.id) : null;
      if (!x) return NO('Не найдено');
      x.t = t; if (p.kind === 'habit' && p.min != null) x.min = minutes(p.min);
      break;
    }
    case 'habitAdd': {
      const t = str(p.t, 40); if (!t) return NO('Пустое название'); if (db.habits.length >= LIM.habits) return NO('Слишком много привычек');
      db.habits.push({ id: uid(), t, min: minutes(p.min), days: {} }); break;
    }
    case 'habitRemove': db.habits = db.habits.filter(h => h.id !== p.id); break;
    case 'habitToggle': { const h = db.habits.find(x => x.id === p.id); if (!h) return NO('Не найдено'); if (h.days[key]) delete h.days[key]; else h.days[key] = true; break; }
    case 'wordKnown': grade(true, p, o, now); break;
    case 'wordAgain': grade(false, p, o, now); break;
    case 'wordNext': { const w = wordQueue(o, now).word; if (w) { const sh = shiftFor(now); sh.skip = sh.skip.filter(x => x !== w).concat(w); } break; }
    case 'sentenceNext': { const sh = shiftFor(now); sh.sentence = (sh.sentence || 0) + 1; break; }
    case 'phraseNext': shiftFor(now).phrase++; break;
    default: return NO('Неизвестное действие');
  }
  const cut = dayKey(new Date(now.getTime() - LIM.keepDays * 864e5));
  db.frogs = db.frogs.filter(f => !f.done || (f.doneDay || f.day) >= cut);
  save(); return r;
}

module.exports = { init, summary, act, tick, reminder, recommend, opts, taskTick, taskPause, taskReminder, taskReport, taskExport, taskCsv, taskImportJson, taskImportTxt, OPT_DEFAULTS, STEPS, reset, _db: () => db };

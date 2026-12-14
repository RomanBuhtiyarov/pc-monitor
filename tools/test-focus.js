// Logic test for src/focus.js: node tools/test-focus.js (uses a temp dir, never touches real data)
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const focus = require('../src/focus');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-focus-'));
focus.init(dir);
const cfg = {};
const at = (d, h = 10) => new Date(2026, 0, d, h, 0, 0);
const act = (t, p, d = 5, h = 10) => focus.act(t, p, cfg, at(d, h));
const sum = (d = 5, h = 10) => focus.summary(cfg, at(d, h));

// frogs: limit 2 by default, configurable up to 5
assert(act('frogAdd', { t: 'A' }).ok && act('frogAdd', { t: 'B' }).ok);
assert(!act('frogAdd', { t: 'C' }).ok, 'third frog must be refused');
cfg.focus = { frogsMax: 3 }; assert(act('frogAdd', { t: 'C' }).ok); cfg.focus = { frogsMax: 1 };
assert(!act('frogAdd', { t: 'D' }).ok); cfg.focus = {};
assert(!act('frogAdd', { t: '   ' }).ok, 'empty text refused');
cfg.focus = { frogsMax: 3 };

// goals/subtasks, frog link, edit
assert(act('goalAdd', { t: 'Сдать A1' }).ok);
let g = sum().goals[0]; assert(act('subAdd', { goalId: g.id, t: 'Купить учебник' }).ok && act('subAdd', { goalId: g.id, t: 'Выучить 100 слов' }).ok);
g = sum().goals[0]; assert.strictEqual(g.total, 2); assert.strictEqual(g.next, g.subs[0].id);
act('frogRemove', { id: sum().frogs[2].id });   // free a slot
assert(act('subToFrog', { goalId: g.id, id: g.subs[0].id }).ok);
assert(!act('subToFrog', { goalId: g.id, id: g.subs[0].id }).ok, 'same subtask twice refused');
const fl = sum().frogs.find(f => f.t.startsWith('Купить'));
act('frogToggle', { id: fl.id }); assert(sum().goals[0].subs[0].done, 'done frog completes its subtask'); assert.strictEqual(sum().goals[0].pct, 50);
assert(act('edit', { kind: 'goal', id: g.id, t: 'Сдать A2' }).ok); assert.strictEqual(sum().goals[0].t, 'Сдать A2');
assert(act('edit', { kind: 'sub', goalId: g.id, id: g.subs[1].id, t: 'Выучить 200 слов' }).ok);
assert(act('edit', { kind: 'frog', id: sum().frogs[0].id, t: 'Новая A' }).ok);
assert(!act('edit', { kind: 'sub', goalId: g.id, id: 'nope', t: 'x' }).ok);
act('subMove', { goalId: g.id, id: g.subs[1].id, dir: -1 }); assert.strictEqual(sum().goals[0].subs[0].t, 'Выучить 200 слов');

// habits: streak, edit, add/remove
const de = sum().habits[0]; assert.strictEqual(de.t, 'Немецкий'); assert(de.word);
for (const d of [3, 4, 5]) act('habitToggle', { id: de.id }, d);
assert.strictEqual(sum(5).habits[0].streak, 3);
assert.strictEqual(sum(6).habits[0].streak, 3, 'streak survives until midnight of the missed day');
assert.strictEqual(sum(7).habits[0].streak, 0, 'streak breaks after a missed day');
act('habitToggle', { id: de.id }, 5); assert.strictEqual(sum(5).habits[0].streak, 2);
act('habitToggle', { id: de.id }, 5);
assert(act('edit', { kind: 'habit', id: de.id, t: 'Deutsch', min: 20 }).ok); assert.strictEqual(sum().habits[0].min, 20);
assert(act('habitAdd', { t: 'Английский', min: 10 }).ok && sum().habits.length === 2);
act('habitRemove', { id: sum().habits[1].id }); assert.strictEqual(sum().habits.length, 1);

// a «phrases» habit gets a German sentence that can be changed
act('habitAdd', { t: 'Немецкие фразы' }); assert(sum().habits[1].phrases && !sum().habits[0].phrases);
const s1 = sum().sentence.de; assert(sum().sentence.ru); act('sentenceNext', {}); assert.notStrictEqual(sum().sentence.de, s1);
act('habitRemove', { id: sum().habits[1].id });

// carry-over of unfinished frogs
const open = sum(5).frogs.find(f => !f.done);
const next = sum(6); assert(next.carry.some(c => c.id === open.id) && next.frogs.length === 0);
assert(act('frogCarry', { id: open.id }, 6).ok && sum(6).frogs.length === 1);

// phrases rotate; "skip" moves a word to the end of the queue without grading it
const p1 = sum().phrase.de; act('phraseNext', {}); assert.notStrictEqual(sum().phrase.de, p1); assert(sum().phrase.ru);
const w1 = sum().word.de; act('wordNext', {}); assert.notStrictEqual(sum().word.de, w1); assert.deepStrictEqual(sum().words, { due: 0, newLeft: 5 });

// pomodoro
const fp = sum(6).frogs[0]; assert.strictEqual(fp.est, 25);
act('frogEst', { id: fp.id }, 6); assert.strictEqual(sum(6).frogs[0].est, 30);
assert(act('frogStart', { id: fp.id }, 6).ok); assert(!act('frogStart', { id: fp.id }, 6).ok, 'one timer at a time');
assert.strictEqual(focus.tick(at(6, 10)), null, 'still running');
assert(/Помидор 30/.test(focus.tick(new Date(at(6).getTime() + 31 * 60e3)))); assert.strictEqual(sum(6).pomoToday, 1); assert.strictEqual(sum(6).frogs[0].pomo, 1); assert.strictEqual(sum(6).timer, null);
act('frogStart', { id: fp.id }, 6); assert.strictEqual(focus.tick(at(6, 15)), null, 'stale timer dropped'); assert.strictEqual(sum(6).pomoToday, 1);
act('frogStart', { id: fp.id }, 6); act('frogStop', {}, 6); assert.strictEqual(sum(6).timer, null);
act('frogStart', { id: fp.id }, 6); act('frogToggle', { id: fp.id }, 6); assert.strictEqual(sum(6).timer, null, 'eaten frog stops its timer');

// recommendations
const R = focus.recommend, o = focus.opts({});
const base = { frogs: [], carry: [], habits: [{ t: 'Немецкий', min: 15, doneToday: false, streak: 4 }], goals: [] };
assert(/Лягушки на сегодня не выбраны/.test(R(base, o, 9).text) && !R(base, o, 9).urgent && R(base, o, 15).urgent);
assert(/не съедена/.test(R({ ...base, frogs: [{ t: 'X', done: false }] }, o, 15).text));
assert(/серию из 4/.test(R({ ...base, frogs: [{ t: 'X', done: true }] }, o, 12).text));
assert(/нет шагов/.test(R({ frogs: [{ t: 'X', done: true }], carry: [], habits: [], goals: [{ t: 'Цель', total: 0, subs: [] }] }, o, 12).text));
assert(/сделано/.test(R({ frogs: [{ t: 'X', done: true }], carry: [], habits: [], goals: [] }, o, 12).text));

// reminder: once per day, only when urgent, respects switches
focus.reset(); focus.init(fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-focus-')));
assert.strictEqual(focus.reminder({}, at(5, 9)), null, 'before remindHour');
assert(focus.reminder({}, at(5, 15))); assert.strictEqual(focus.reminder({}, at(5, 16)), null, 'only once a day');
assert.strictEqual(focus.reminder({ focus: { notify: false } }, at(6, 15)), null);
assert.strictEqual(focus.reminder({ focus: { enabled: false } }, at(6, 15)), null);

// persistence
focus.act('frogAdd', { t: 'persist' }, {}, at(5)); focus.reset(); const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-focus-'));
focus.init(d2); focus.act('frogAdd', { t: 'persist' }, {}, at(5)); focus.reset(); focus.init(d2);
assert.strictEqual(focus.summary({}, at(5)).frogs[0].t, 'persist');
// spaced repetition
const fresh = () => { focus.reset(); focus.init(fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-focus-'))); };
const day = n => new Date(2026, 0, n, 10, 0, 0);   // n may run past the end of January
const s = (n, c = {}) => focus.summary(c, day(n));
const w = (type, n, c = {}) => focus.act(type, {}, c, day(n));

// intervals 1, 3, 7, 14, 30 days, then the word counts as learned
fresh(); const one = { focus: { newPerDay: 1 } };
const first = s(1, one).word.de; assert(s(1, one).word.isNew);
w('wordKnown', 1, one); assert.strictEqual(s(1, one).word, null, 'one new word a day, nothing else due');
const card = () => Object.entries(focus._db().cards).find(([k]) => k.startsWith(first + '|'))[1];
let n = 1;
for (const gap of focus.STEPS) {
  assert.strictEqual(card().due, new Date(Date.UTC(2026, 0, n + gap)).toISOString().slice(0, 10), 'interval ' + gap);
  n += gap;
  assert.strictEqual(s(n, one).word.de, first, 'a due review comes before new words'); assert.strictEqual(s(n, one).words.due >= 1, true);
  assert.strictEqual(s(n, one).learned.month, 0);
  if (gap !== 30) w('wordKnown', n, one);
}
w('wordKnown', n, one); assert(card().done, 'learned after the 30-day review'); assert.strictEqual(s(n, one).learned.day, 1);
assert.notStrictEqual((s(n + 60, one).word || {}).de, first, 'a learned word never returns');

// daily limit of new words, "don't know" returns the same day after the others
fresh(); const two = { focus: { newPerDay: 2 } };
const a = s(1, two).word.de; w('wordAgain', 1, two);
const b = s(1, two).word.de; assert.notStrictEqual(b, a, 'the others go first'); assert.deepStrictEqual(s(1, two).words, { due: 1, newLeft: 1 });
w('wordKnown', 1, two);
assert.strictEqual(s(1, two).word.de, a, 'the unknown word comes back'); assert.strictEqual(s(1, two).words.newLeft, 0);
w('wordAgain', 1, two); assert.strictEqual(s(1, two).word.de, a, 'and stays until known');
w('wordKnown', 1, two); assert.strictEqual(s(1, two).word, null);
assert.strictEqual(s(2, two).words.due, 2); assert.strictEqual(s(2, two).words.newLeft, 2);
focus.act('wordKnown', { id: 'stale card' }, two, day(2)); assert.strictEqual(s(2, two).words.due, 2, 'a click on an old card changes nothing');
assert.strictEqual(focus.opts({ focus: { newPerDay: 99 } }).newPerDay, 20);

// data from 0.11: ticked words continue at the 7-day step, 5 a day; counters survive
const old = fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-focus-'));
const { WORDS } = require('../src/focus-data');
fs.writeFileSync(path.join(old, 'focus.json'), JSON.stringify({ known: WORDS.slice(0, 12), shift: { day: '2026-01-01', word: 3, phrase: 1 }, learned: { '2026-01-01': 12 } }));
focus.reset(); focus.init(old);
assert.strictEqual(s(1).words.due, 5); assert.strictEqual(s(2).words.due, 10); assert.strictEqual(s(3).words.due, 12); assert.strictEqual(s(3).learned.month, 12);
w('wordKnown', 3); assert.strictEqual(focus._db().cards[WORDS[0]].due, '2026-01-17', 'next interval after 7 days is 14');
focus.reset(); focus.init(old); assert.strictEqual(s(3).words.due, 11, 'progress survives a restart');

// ---- task tracker ----
{
  const tdir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-tasks-')), tc = { focus: {} };
  const fresh = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-tasks-')); focus.reset(); focus.init(d); return d; };
  focus.reset(); focus.init(tdir);
  const T = (y, mo, d, h = 10, mi = 0, se = 0) => new Date(y, mo - 1, d, h, mi, se);
  const ta = (type, p, now) => focus.act(type, p, tc, now), tv = now => focus.summary(tc, now).tasks, MIN = 60e3;
  const n0 = T(2026, 3, 10, 9);
  assert(ta('taskAdd', { t: '  Отчёт   для  клиента ' }, n0).ok && ta('taskAdd', { t: 'Письмо' }, n0).ok);
  assert(!ta('taskAdd', { t: '   ' }, n0).ok, 'empty title refused');
  let v = tv(n0), A = v.today[0], B = v.today[1];
  assert.strictEqual(A.t, 'Отчёт для клиента', 'spaces are tidied');
  // one timer at a time; the interval of the first closes when the second starts
  assert(ta('taskStart', { id: A.id }, T(2026, 3, 10, 10)).ok);
  assert.strictEqual(tv(T(2026, 3, 10, 10, 30)).running.id, A.id);
  assert.strictEqual(tv(T(2026, 3, 10, 10, 30)).today.find(x => x.id === A.id).today, 30 * MIN, 'a running task counts up to now');
  assert(ta('taskStart', { id: B.id }, T(2026, 3, 10, 10, 20)).ok);
  v = tv(T(2026, 3, 10, 10, 20)); assert.strictEqual(v.running.id, B.id);
  assert.strictEqual(v.today.find(x => x.id === A.id).today, 20 * MIN, 'starting another task stops the first one');
  assert(ta('taskStop', {}, T(2026, 3, 10, 10, 50)).ok); assert.strictEqual(tv(T(2026, 3, 10, 11)).running, null);
  assert.strictEqual(tv(T(2026, 3, 10, 11)).today.find(x => x.id === B.id).today, 30 * MIN);
  assert.strictEqual(tv(T(2026, 3, 10, 11)).tracked, 50 * MIN, 'the day total is the sum of the tasks');
  // a pause shorter than a minute is glued into one interval; a longer one stays separate
  ta('taskStart', { id: A.id }, T(2026, 3, 10, 12)); ta('taskStop', {}, T(2026, 3, 10, 12, 10));
  ta('taskStart', { id: A.id }, T(2026, 3, 10, 12, 10, 30)); ta('taskStop', {}, T(2026, 3, 10, 12, 20));
  assert.strictEqual(focus._db().tasks.find(x => x.id === A.id).log.length, 2, '10:00-10:20 and 12:00-12:20 (the two short ones are glued)');
  // minutes added by hand
  assert(!ta('taskMin', { id: A.id, min: 0 }, T(2026, 3, 10, 13)).ok && !ta('taskMin', { id: A.id, min: 481 }, T(2026, 3, 10, 13)).ok);
  const beforeMin = tv(T(2026, 3, 10, 13)).today.find(x => x.id === A.id).today; assert(ta('taskMin', { id: A.id, min: 25 }, T(2026, 3, 10, 13)).ok);
  assert.strictEqual(tv(T(2026, 3, 10, 13)).today.find(x => x.id === A.id).today - beforeMin, 25 * MIN);
  // idle: the interval ends when the user left, not when the check noticed it
  tc.focus = { taskIdleMin: 15 }; ta('taskStart', { id: B.id }, T(2026, 3, 10, 14));
  assert.strictEqual(focus.taskTick(tc, T(2026, 3, 10, 14, 10), 60), null, 'active user: only a heartbeat');
  const msg = focus.taskTick(tc, T(2026, 3, 10, 14, 25), 16 * 60); assert(msg && msg.includes('Таймер остановлен') && msg.includes('9 мин'), msg);
  assert.strictEqual(tv(T(2026, 3, 10, 15)).running, null);
  assert.strictEqual(tv(T(2026, 3, 10, 15)).today.find(x => x.id === B.id).today, 39 * MIN, '30 min earlier + 9 min until the user left (14:25 minus 16 min)');
  tc.focus = { taskIdleMin: 0 }; ta('taskStart', { id: B.id }, T(2026, 3, 10, 16));
  assert.strictEqual(focus.taskTick(tc, T(2026, 3, 10, 18), 7200), null, 'idle limit 0 = never'); assert(tv(T(2026, 3, 10, 18)).running);
  focus.taskPause(T(2026, 3, 10, 16, 7)); assert.strictEqual(tv(T(2026, 3, 10, 18)).running, null, 'lock / sleep ends the interval now');
  // the section switched off: a running timer stops
  tc.focus = {}; ta('taskStart', { id: B.id }, T(2026, 3, 10, 17)); tc.focus = { tasks: false };
  focus.taskTick(tc, T(2026, 3, 10, 17, 5), 0); assert.strictEqual(focus._db().ttimer, null, 'a hidden section does not count'); assert.strictEqual(focus.summary(tc, n0).tasks, null);
  tc.focus = {};
  // closed app: the interval ends at the last heartbeat, at most 12 h
  ta('taskStart', { id: B.id }, T(2026, 3, 10, 19)); focus.taskTick(tc, T(2026, 3, 10, 19, 10), 0);
  const file = path.join(tdir, 'focus.json'), saved = JSON.parse(fs.readFileSync(file, 'utf8')); assert(saved.ttimer, 'the running timer is on disk');
  saved.ttimer.beat = saved.ttimer.start + 20 * 3600e3; fs.writeFileSync(file, JSON.stringify(saved)); focus.reset(); focus.init(tdir);
  assert.strictEqual(focus._db().ttimer, null); const bb = focus._db().tasks.find(x => x.id === B.id), last = bb.log[bb.log.length - 1];
  assert.strictEqual(last[1] - last[0], 12 * 3600e3, 'a forgotten timer is cut at 12 hours');
  ta('taskRemove', { id: B.id }, T(2026, 3, 10, 20)); ta('taskAdd', { t: 'B2' }, T(2026, 3, 10, 20)); B = tv(T(2026, 3, 10, 20)).today.find(x => x.t === 'B2');
  // done / carry / tomorrow
  assert(ta('taskToggle', { id: A.id }, T(2026, 3, 10, 20)).ok); assert.strictEqual(tv(T(2026, 3, 10, 20)).doneCount, 1);
  assert(!ta('taskStart', { id: A.id }, T(2026, 3, 10, 20)).ok, 'a finished task does not start');
  assert.strictEqual(tv(T(2026, 3, 11)).carry.length, 1, 'yesterday open task is offered'); assert.strictEqual(tv(T(2026, 3, 11)).carry[0].t, 'B2');
  assert(ta('taskCarry', { id: B.id }, T(2026, 3, 11)).ok); assert.strictEqual(tv(T(2026, 3, 11)).carry.length, 0); assert.strictEqual(tv(T(2026, 3, 11)).today.length, 1);
  ta('taskAdd', { t: 'C' }, T(2026, 3, 11)); ta('taskAdd', { t: 'D' }, T(2026, 3, 11));
  assert(ta('taskTomorrowAll', {}, T(2026, 3, 11, 18)).ok); v = tv(T(2026, 3, 11, 18)); assert.strictEqual(v.today.length, 0); assert.strictEqual(v.later, 3, 'moved to tomorrow');
  assert.strictEqual(tv(T(2026, 3, 12)).today.length, 3);
  // end of day: the list and the reminder
  tc.focus = { endHour: 18 }; fresh();
  assert.strictEqual(focus.taskReminder(tc, T(2026, 3, 10, 19)), null, 'no tasks, nothing to sum up');
  ta('taskAdd', { t: 'Первая' }, T(2026, 3, 10, 9)); ta('taskAdd', { t: 'Вторая' }, T(2026, 3, 10, 9)); const ids = tv(T(2026, 3, 10, 9)).today.map(x => x.id);
  ta('taskStart', { id: ids[0] }, T(2026, 3, 10, 9, 30)); ta('taskToggle', { id: ids[0] }, T(2026, 3, 10, 10, 15));
  assert.strictEqual(focus.taskReminder(tc, T(2026, 3, 10, 17, 59)), null, 'not before endHour');
  const rem = focus.taskReminder(tc, T(2026, 3, 10, 18)); assert(rem && rem.includes('выполнено 1 из 2') && rem.includes('45 мин') && rem.includes('«Вторая»'), rem);
  assert.strictEqual(focus.taskReminder(tc, T(2026, 3, 10, 19)), null, 'once a day');
  tc.focus = { endHour: 18, notify: false }; assert.strictEqual(focus.taskReminder(tc, T(2026, 3, 12, 19)), null, 'notifications off'); tc.focus = {};
  assert.strictEqual(focus.taskReport(T(2026, 3, 10, 20)), 'Итог за 10.03.2026\n✓ Первая — 0:45\n○ Вторая — 0:00\nВсего: 0:45 · выполнено 1 из 2');
  // 90 days
  ta('taskAdd', { t: 'Старая' }, T(2026, 3, 10)); ta('taskToggle', { id: tv(T(2026, 3, 10)).today.find(x => x.t === 'Старая').id }, T(2026, 3, 10, 12));
  ta('taskAdd', { t: 'Новая' }, T(2026, 6, 20)); assert(!focus._db().tasks.some(x => x.t === 'Старая') && focus._db().tasks.some(x => x.t === 'Новая'), 'finished tasks older than 90 days go away');
  // the log is folded, not truncated
  fresh(); ta('taskAdd', { t: 'Много' }, T(2026, 3, 10)); const mid = tv(T(2026, 3, 10)).today[0].id;
  for (let i = 0; i < 230; i++) ta('taskMin', { id: mid, min: 1 }, T(2026, 3, 10, 12, 0, 0));
  const lg = focus._db().tasks[0].log; assert(lg.length <= 200); assert.strictEqual(lg.reduce((a, [x, y]) => a + y - x, 0), 230 * MIN, 'no minute is lost when intervals are merged');
  // export / import
  fresh(); ta('taskAdd', { t: 'Экспорт' }, T(2026, 3, 10)); const eid = tv(T(2026, 3, 10)).today[0].id; ta('taskStart', { id: eid }, T(2026, 3, 10, 23, 30)); ta('taskStop', {}, T(2026, 3, 11, 0, 30));
  ta('taskAdd', { t: '=HYPERLINK("http://evil","x")' }, T(2026, 3, 11)); ta('taskAdd', { t: 'Кавычки "в" тексте' }, T(2026, 3, 11));
  const ex = focus.taskExport(T(2026, 3, 11, 9));
  assert.strictEqual(ex.kind, 'tasks'); assert.strictEqual(ex.tasks.length, 3); assert.deepStrictEqual(Object.keys(ex.tasks[0]).sort(), ['day', 'done', 'id', 'log', 't']);
  const csv = focus.taskCsv('all', T(2026, 3, 11, 9)), rowsCsv = csv.split('\r\n');
  assert(csv.startsWith('﻿Дата;Задача;Статус;Минуты'));
  assert(rowsCsv.includes('"2026-03-10";"Экспорт";"открыта";30') && rowsCsv.includes('"2026-03-11";"Экспорт";"открыта";30'), 'one interval over midnight is split between the two days');
  assert(csv.includes('"\'=HYPERLINK(""http://evil"",""x"")"'), 'a title that looks like a formula is neutralised and quotes are doubled'); assert(csv.includes('"Кавычки ""в"" тексте"'));
  assert(!focus.taskCsv('today', T(2026, 3, 11, 9)).includes('"2026-03-10"'), 'the period limits the rows');
  fresh();
  let r = focus.taskImportJson(JSON.stringify(ex), T(2026, 3, 11, 9)); assert.deepStrictEqual([r.ok, r.added, r.skipped, r.bad], [true, 3, 0, 0]);
  assert.strictEqual(tv(T(2026, 3, 11, 9)).tracked, 30 * MIN, 'the time comes back with the tasks');
  r = focus.taskImportJson(JSON.stringify(ex), T(2026, 3, 11, 9)); assert.deepStrictEqual([r.added, r.skipped], [0, 3], 'the same file twice adds nothing');
  assert(!focus.taskImportJson('not json at all', new Date()).ok); assert(!focus.taskImportJson('{"app":"x","kind":"tasks","v":1,"tasks":[]}', new Date()).ok); assert(!focus.taskImportJson('{"app":"pc-monitor","kind":"tasks","v":2,"tasks":[]}', new Date()).ok);
  const evil = { app: 'pc-monitor', kind: 'tasks', v: 1, tasks: [{ id: 'a b', t: 'x', day: '2026-03-10' }, { id: 'ok1', t: 'Ok', day: '2026-13-40' }, { id: 'ok2', t: '', day: '2026-03-10' }, { id: 'ok3', t: 'Годная', day: '2026-03-10', log: [[1, 2], [1.7e12, 1.7e12 + 99 * 3600e3], [1.7e12, 1.7e12 + 600e3], 'x', null] }, 5, null, { id: 'ok4', t: 'P', day: '2026-03-10' }] };
  r = focus.taskImportJson(JSON.stringify(evil), T(2026, 3, 11, 9)); assert.deepStrictEqual([r.added, r.bad], [2, 5], 'broken entries are counted, good ones come through');
  assert.deepStrictEqual(focus._db().tasks.find(x => x.id === 'ok3').log, [[1.7e12, 1.7e12 + 600e3]], 'only sane intervals are kept');
  const big = { app: 'pc-monitor', kind: 'tasks', v: 1, tasks: Array.from({ length: 600 }, (_, i) => ({ id: 'n' + i, t: 'T' + i, day: '2026-03-11' })) };
  fresh(); r = focus.taskImportJson(JSON.stringify(big), T(2026, 3, 11)); assert.strictEqual(focus._db().tasks.length, 500, 'at most 500 tasks'); assert.strictEqual(r.skipped, 100);
  fresh(); r = focus.taskImportTxt('﻿Первая\r\n\r\n# комментарий\n  Вторая  \n' + 'х'.repeat(300) + '\n', T(2026, 3, 11)); assert.deepStrictEqual([r.ok, r.added], [true, 3]);
  assert.deepStrictEqual(tv(T(2026, 3, 11)).today.map(x => x.t.length), [6, 6, 200], 'one task per line, comments and empty lines skipped, long lines cut'); assert(tv(T(2026, 3, 11)).today.every(x => !x.done && x.today === 0));
  assert.strictEqual(new Set(focus._db().tasks.map(x => x.id)).size, 3, 'ids made in one millisecond differ');
}
// pomodoro mode of a tracker task: 15-minute pieces, the timer stops by itself, nothing is lost
{
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pcm-pomo-')), cfg = { focus: {} }, MIN = 60e3;
  const T = (h, m = 0) => new Date(2026, 2, 10, h, m), ta = (type, p, now) => focus.act(type, p, cfg, now), row = now => focus.summary(cfg, now).tasks.today[0];
  focus.reset(); focus.init(dir);
  ta('taskAdd', { t: 'П' }, T(9)); const id = row(T(9)).id;
  assert.strictEqual(row(T(9)).pomo, null, 'plain timer by default');
  ta('taskMin', { id, min: 20 }, T(9, 30)); assert(ta('taskMode', { id }, T(9, 30)).ok);
  assert.deepStrictEqual(row(T(9, 30)).pomo, { done: 1, left: 10 * MIN }, 'time already spent is cut into pomodoros');
  ta('taskStart', { id }, T(10)); assert.strictEqual(row(T(10, 4)).pomo.left, 6 * MIN);
  assert.strictEqual(focus.taskTick(cfg, T(10, 9), 0), null);
  const msg = focus.taskTick(cfg, T(10, 11), 0); assert(msg && msg.includes('Помидорка') && msg.includes('всего 2'), msg);
  assert.strictEqual(focus._db().ttimer, null); assert.strictEqual(row(T(11)).total, 30 * MIN, 'stops exactly at the boundary');
  assert.deepStrictEqual(row(T(11)).pomo, { done: 2, left: 15 * MIN });
  // switching the mode while running; idle before the end is still an idle stop
  ta('taskStart', { id }, T(12)); ta('taskMode', { id }, T(12, 5)); assert(!focus._db().ttimer.end, 'plain timer has no end');
  ta('taskMode', { id }, T(12, 5)); assert.strictEqual(row(T(12, 5)).pomo.left, 10 * MIN);
  cfg.focus = { taskIdleMin: 5 }; assert(focus.taskTick(cfg, T(12, 14), 6 * 60).includes('Таймер остановлен')); cfg.focus = {};
  assert.strictEqual(row(T(13)).total, 38 * MIN);
  // closed app: restored from disk, never counts past the end of the pomodoro
  ta('taskStart', { id }, T(14)); focus.taskTick(cfg, T(14, 2), 0);
  const file = path.join(dir, 'focus.json'), j = JSON.parse(fs.readFileSync(file, 'utf8'));
  j.ttimer.beat = j.ttimer.start + 60 * MIN; fs.writeFileSync(file, JSON.stringify(j)); focus.reset(); focus.init(dir);
  assert.strictEqual(row(T(16)).total, 45 * MIN); assert.strictEqual(row(T(16)).pomo.done, 3, 'the mode survives a restart');
  const ex = focus.taskExport(T(16)); focus.reset(); assert.strictEqual(focus.taskImportJson(JSON.stringify(ex), T(16)).added, 1);
  assert.strictEqual(focus._db().tasks[0].mode, 'pomo', 'the mode survives export and import');
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('focus: all checks passed');

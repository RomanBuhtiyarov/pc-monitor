// Long load: CPU or RAM at or above the warning level for several minutes in a row. Pure logic fed from the metrics loop
// (no queries of its own, works with the history switched off). The minute average is what counts, so a short spike never fires.
const MINUTE = 60e3, PAUSE_MS = 30 * MINUTE;

function create() {
  let minute = null, acc = null;
  const streak = { cpu: 0, ram: 0 }, lastAt = { cpu: 0, ram: 0 }, prevMinute = { v: null };
  const finish = (o, now) => {
    const events = [], consecutive = prevMinute.v !== null && minute - prevMinute.v === MINUTE;   // a gap (sleep, closed app) breaks the run
    for (const k of ['cpu', 'ram']) {
      const avg = acc[k] / acc.n;
      if (avg >= o.warn) streak[k] = consecutive ? streak[k] + 1 : 1; else streak[k] = 0;
      if (streak[k] >= o.minutes && now - lastAt[k] >= PAUSE_MS) { lastAt[k] = now; events.push({ metric: k === 'cpu' ? 'CPU' : 'RAM', value: Math.round(avg), minutes: streak[k] }); }
    }
    prevMinute.v = minute;
    return events;
  };
  return {
    // s: { cpu, ram } in %, o: { warn, minutes } (minutes 0 = switched off). Returns the events that fired at the end of a minute.
    feed(s, now, o) {
      if (!(o.minutes > 0)) { streak.cpu = streak.ram = 0; minute = null; acc = null; prevMinute.v = null; return []; }
      const m = Math.floor(now / MINUTE) * MINUTE; let events = [];
      if (minute !== null && m !== minute && acc && acc.n) events = finish(o, now);
      if (minute !== m) { minute = m; acc = { n: 0, cpu: 0, ram: 0 }; }
      acc.n++; acc.cpu += s.cpu; acc.ram += s.ram;
      return events;
    },
  };
}

module.exports = { create, PAUSE_MS };

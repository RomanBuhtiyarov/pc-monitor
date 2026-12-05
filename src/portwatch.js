// Notifications for pinned ports: "port 3000 is taken by node.exe" / "port 3000 is free again". Pure state machine:
// the caller feeds it the listening ports every few seconds and gets the events worth showing.
// A change counts only when two polls in a row agree, so a restarting server does not flicker; the first seconds after
// the start stay quiet, one port speaks at most once a minute, and all ports together at most five times in ten minutes.
const QUIET_MS = 30e3, PER_PORT_MS = 60e3, CAP = 5, CAP_MS = 10 * 60e3, CONFIRM = 2;

function create(startedAt = Date.now()) {
  const ports = new Map();   // port -> { up, pid, pend: { up, n }, spokeAt }
  let spoken = [];
  return {
    // favs: [port], listening: Map(port -> pid). Returns [{ port, kind: 'busy' | 'free', pid }].
    update(favs, listening, now = Date.now()) {
      const events = [], want = new Set(favs);
      for (const p of [...ports.keys()]) if (!want.has(p)) ports.delete(p);   // unpinned: forgotten
      spoken = spoken.filter(t => now - t < CAP_MS);
      for (const p of favs) {
        const up = listening.has(p), pid = listening.get(p) || 0, s = ports.get(p);
        if (!s) { ports.set(p, { up, pid, pend: null, spokeAt: 0 }); continue; }   // newly pinned: its present state is the starting point
        if (up === s.up) { s.pend = null; if (up) s.pid = pid; continue; }          // nothing changed (another process taking over silently is not news)
        s.pend = s.pend && s.pend.up === up ? { up, n: s.pend.n + 1 } : { up, n: 1 };
        if (s.pend.n < CONFIRM) continue;
        const was = s.pid; s.up = up; s.pid = up ? pid : was; s.pend = null;
        if (now - startedAt < QUIET_MS || now - s.spokeAt < PER_PORT_MS || spoken.length >= CAP) continue;   // the state is updated, nothing is said
        s.spokeAt = now; spoken.push(now);
        events.push({ port: p, kind: up ? 'busy' : 'free', pid: up ? pid : was });
      }
      return events;
    },
  };
}

module.exports = { create, QUIET_MS, PER_PORT_MS, CAP, CAP_MS };

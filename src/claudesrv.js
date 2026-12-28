// Dev servers left running by Claude sessions. Two sources, both read-only for the server itself:
//  1) optional notes a session leaves in ~/.claude/pc-monitor/servers/<pid>.json (who started the server and why);
//  2) a fallback rule without files: node/python listener under claude.exe, older than 2 h, no connections, no CPU.
// Nothing is closed automatically. Note contents are display data only: clipped, never executed.
const fs = require('fs'), path = require('path'), os = require('os');

const DIR = path.join(os.homedir(), '.claude', 'pc-monitor', 'servers');
const SERVER = /^(node|python|pythonw|deno|bun)(\.exe)?$/i;
const CLAUDE = /^claude(\.exe)?$/i;
const OLD_MS = 2 * 3600e3;
const START_TOL_MS = 5000;   // startedAt in the note vs the real process start

const text = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n) : '';

// Pure: one note file -> clean record, or null when it is not a valid v1 note.
function parseNote(raw) {
  let j; try { j = JSON.parse(String(raw).replace(/^﻿/, '')); } catch { return null; }
  if (!j || j.v !== 1 || !Number.isInteger(j.pid) || j.pid <= 4 || !Number.isInteger(j.port) || j.port < 1 || j.port > 65535) return null;
  const startedAt = Date.parse(j.startedAt);
  if (!Number.isFinite(startedAt)) return null;
  const keepUntil = Date.parse(j.keepUntil);
  return { pid: j.pid, port: j.port, startedAt, keepUntil: Number.isFinite(keepUntil) ? keepUntil : null, session: text(j.session, 80), project: text(j.project, 200), purpose: text(j.purpose, 120) };
}

// Notes of live processes. A note whose PID is gone is deleted (only <pid>.json files, only with a real process list,
// and not ones written in the last minute: the server may have started after the list was taken).
function readNotes(list, dir = DIR, now = Date.now()) {
  let names; try { names = fs.readdirSync(dir).filter(f => /^\d+\.json$/.test(f)).slice(0, 200); } catch { return []; }
  const alive = new Set(list.map(p => p.pid)), notes = [];
  for (const f of names) {
    try {
      const file = path.join(dir, f), st = fs.statSync(file), pid = parseInt(f, 10);
      if (!st.isFile()) continue;
      if (list.length && !alive.has(pid)) { if (now - st.mtimeMs > 60e3) fs.unlinkSync(file); continue; }
      if (st.size > 4096) continue;
      const n = parseNote(fs.readFileSync(file, 'utf8'));
      if (n && n.pid === pid) notes.push(n);
    } catch {}
  }
  return notes;
}

function underClaude(p, all) {
  for (let x = all.get(p.parentPid), i = 0; x && i < 8; x = all.get(x.parentPid), i++) if (CLAUDE.test(x.name)) return true;
  return false;
}

// Pure: adds .claude {session, purpose, project} and .forgotten (label) to the port rows.
function annotate(rows, list, notes, now = Date.now()) {
  const all = new Map(list.map(p => [p.pid, p]));
  for (const r of rows) {
    const p = all.get(r.pid); if (!p) continue;
    const n = notes.find(x => x.pid === r.pid && x.port === r.port && Math.abs(x.startedAt - p.started) <= START_TOL_MS);
    if (n) {
      r.claude = { session: n.session, purpose: n.purpose, project: n.project };
      if (n.keepUntil != null) { if (n.keepUntil < now) r.forgotten = 'забытый сервер Claude'; continue; }
    }
    if (SERVER.test(p.name) && p.started && now - p.started > OLD_MS && !r.conns && p.cpu < 1 && underClaude(p, all)) r.forgotten = 'возможно забытый сервер Claude';
  }
  return rows;
}

module.exports = { DIR, parseNote, readNotes, annotate };

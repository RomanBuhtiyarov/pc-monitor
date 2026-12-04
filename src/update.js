// "Is there a newer release?": one small request to the project's public GitHub release page, at most once a day.
// Nothing about the user, the PC or the settings is sent (generic User-Agent, no version, no token), and nothing is downloaded or installed.
const https = require('https');

const REPO = 'RomanBuhtiyarov/pc-monitor';
const PAGE = `https://github.com/${REPO}/`;
const API = `https://api.github.com/repos/${REPO}/releases/latest`;   // the "latest" release is never a draft or a pre-release
const EVERY_MS = 24 * 3600e3;

// "v0.13.0" -> [0, 13, 0]; anything that is not x.y.z (pre-releases like 0.13.0-beta included) -> null
const parseVer = v => { const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v == null ? '' : v).trim()); return m ? [+m[1], +m[2], +m[3]] : null; };
function newer(latest, current) {
  const a = parseVer(latest), b = parseVer(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}
// The page that may be opened: only the project's own GitHub pages.
const safeUrl = u => typeof u === 'string' && u.startsWith(PAGE) && !/\s/.test(u) ? u : null;
// Pure: API answer -> { version, url } or null
function fromRelease(j) {
  if (!j || j.draft || j.prerelease || !parseVer(j.tag_name)) return null;
  return { version: String(j.tag_name).replace(/^v/, ''), url: safeUrl(j.html_url) || PAGE + 'releases/latest' };
}

const get = () => new Promise((res, rej) => {
  const r = https.get(API, { headers: { 'User-Agent': 'PC-Monitor', Accept: 'application/vnd.github+json' }, timeout: 8000 }, s => {
    let body = ''; s.setEncoding('utf8'); s.on('data', d => { if (body.length < 2e6) body += d; });
    s.on('end', () => { try { res(s.statusCode === 200 ? JSON.parse(body) : null); } catch { res(null); } });
  });
  r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', rej);
});

// -> { ok: true, info: {version, url} | null } or { ok: false } when GitHub could not be reached (retry later)
async function check(fetchJson = get) {
  try { const j = await fetchJson(); return j ? { ok: true, info: fromRelease(j) } : { ok: false }; } catch { return { ok: false }; }
}

module.exports = { parseVer, newer, safeUrl, fromRelease, check, EVERY_MS, PAGE };

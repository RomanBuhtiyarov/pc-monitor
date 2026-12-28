// Claude as the guardian's judge: decides what to do with a process in the grey zone (close / lower / keep) and explains why.
// Plain Messages API with tool use, no SDK. The key is a regular API key (not the Admin key of the spend block),
// encrypted with Windows DPAPI like the other keys; it never leaves the main process and goes only to api.anthropic.com.
const fs = require('fs'), path = require('path');

const MODEL = 'claude-haiku-5-5';
const MAX_PER_HOUR = 20;            // cost guard: one review is ~2-4 small requests
let safe = null, keyFile = null, key = null;
const calls = [];                   // timestamps of reviews in the last hour
let lastError = null, lastUsage = { in: 0, out: 0, reviews: 0 };
let verified = null;              // 'ok' | 'bad' | null (not checked yet)

function init(dir, safeStorage) {
  safe = safeStorage; keyFile = path.join(dir, 'agent-key.json');
  try { if (safe.isEncryptionAvailable()) key = safe.decryptString(Buffer.from(JSON.parse(fs.readFileSync(keyFile, 'utf8')).key, 'base64')); } catch {}
}
function setKey(k) {
  k = String(k || '').trim();
  if (/^sk-ant-admin/.test(k)) return { ok: false, msg: 'Это Admin-ключ. Для Claude нужен обычный API-ключ (sk-ant-api…)' };
  if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(k)) return { ok: false, msg: 'Ключ Anthropic начинается с sk-ant-' };
  if (!safe || !safe.isEncryptionAvailable()) return { ok: false, msg: 'Шифрование Windows недоступно — ключ не сохранён' };
  key = k; fs.writeFileSync(keyFile, JSON.stringify({ key: safe.encryptString(k).toString('base64') })); lastError = null; verified = null;
  return { ok: true, msg: 'Ключ Claude сохранён (зашифрован средствами Windows)' };
}
function clearKey() { key = null; verified = null; try { fs.unlinkSync(keyFile); } catch {} return { ok: true, msg: 'Ключ Claude удалён' }; }
const status = () => ({ configured: !!key, hint: key ? '…' + key.slice(-4) : null, verified, error: lastError, usage: lastUsage, left: Math.max(0, MAX_PER_HOUR - calls.filter(t => Date.now() - t < 3600e3).length) });

// Command lines can carry tokens and passwords: keep the program and the shape of the arguments, drop the secrets.
function redact(cmd) {
  return String(cmd || '').slice(0, 400)
    .replace(/((?:--?|\/)(?:[\w-]*(?:token|key|secret|pass(?:word)?|pwd|auth|cookie|session)[\w-]*))([=\s:]+)("[^"]*"|\S+)/gi, '$1$2***')
    .replace(/\b(sk-[\w-]{8,}|gh[pousr]_[\w]{10,}|xox[abp]-[\w-]{10,}|eyJ[\w-]{10,}\.[\w-]+\.[\w-]+)/g, '***')
    .replace(/[A-Za-z0-9+/_-]{40,}={0,2}/g, '***')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1***@');
}

const TOOLS = [
  { name: 'process_info', description: 'Детали процесса: имя, родитель, число дочерних, возраст, зависание, история CPU/памяти по сканам, правило пользователя, командная строка (секреты скрыты).', input_schema: { type: 'object', properties: { pid: { type: 'integer' } }, required: ['pid'] } },
  { name: 'top_processes', description: 'Самые тяжёлые процессы сейчас (CPU %, память МБ).', input_schema: { type: 'object', properties: { limit: { type: 'integer' } } } },
  { name: 'system_load', description: 'Загрузка компьютера за последнюю минуту: CPU %, RAM %.', input_schema: { type: 'object', properties: {} } },
];
const SYSTEM = `Ты — судья «стража» в приложении PC Monitor на Windows. Страж нашёл процесс, который мешает работе, и спрашивает, что с ним сделать.
Сначала посмотри факты инструментами, потом реши. Отвечай по-русски, кратко.
- close — закрыть: только если почти уверен, что это аномалия (зависание, утечка, бесконечный цикл, забытый фоновый процесс, апдейтер) и потеря несохранённой работы маловероятна.
- lower — понизить приоритет: процесс делает полезную работу (сборка, рендер, индексация, торговый бот, загрузка), но мешает интерактивной работе.
- keep — не трогать: нагрузка оправдана, процесс важен, или данных недостаточно.
Редакторы, IDE, офис, браузер с вкладками, торговые и рабочие скрипты — по умолчанию не close. Неизвестный процесс из странного пути с высокой нагрузкой — отметь подозрение на вредонос в reason.
Последней строкой выведи ТОЛЬКО JSON: {"verdict":"close|lower|keep","reason":"одно предложение"}`;

async function call(body) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { if (r.status === 401 || r.status === 403) verified = 'bad'; const e = new Error(r.status === 401 ? 'ключ Claude отклонён (401)' : r.status === 429 ? 'лимит запросов Claude (429)' : (j.error && j.error.message) || 'HTTP ' + r.status); e.status = r.status; throw e; }
  if (j.usage) { lastUsage.in += j.usage.input_tokens || 0; lastUsage.out += j.usage.output_tokens || 0; }
  verified = 'ok';
  return j;
}
// one tiny request (1 output token) to learn whether the key works at all; 401/403 = the key is wrong
async function verify(model = MODEL) {
  if (!key) return { ok: false, msg: 'Ключ Claude не задан' };
  try { await call({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }); lastError = null; return { ok: true, msg: 'Ключ Claude работает ✓' }; }
  catch (e) {
    if (e.status === 401 || e.status === 403) verified = 'bad';
    lastError = e.message;
    return { ok: false, msg: e.status === 401 || e.status === 403 ? 'Ключ Claude отклонён: проверьте, что он скопирован целиком и не отозван в console.anthropic.com' : 'Не удалось проверить ключ: ' + e.message };
  }
}

// ctx: { info(pid), cmd(pid), top(n), load() } — read-only views of the guardian and the last scan
async function review(p, ctx, model = MODEL) {
  if (!key) throw new Error('нет ключа Claude');
  const now = Date.now(); while (calls.length && now - calls[0] > 3600e3) calls.shift();
  if (calls.length >= MAX_PER_HOUR) throw new Error(`лимит ${MAX_PER_HOUR} проверок в час исчерпан`);
  calls.push(now); lastUsage.reviews++;
  const run = name => input => {
    if (name === 'process_info') { const i = ctx.info(input.pid); return i ? { ...i, cmd: redact(ctx.cmd(input.pid)) } : { error: 'процесс уже не работает' }; }
    if (name === 'top_processes') return ctx.top(Math.min(20, input.limit || 10));
    if (name === 'system_load') return ctx.load();
    return { error: 'нет такого инструмента' };
  };
  const messages = [{ role: 'user', content: `Процесс: ${p.name} (PID ${p.pid}). Проблема: ${p.kind}, оценка ${p.score}. Причины: ${p.reasons.join('; ')}. Метрики: ${JSON.stringify(p.metrics)}. Что сделать?` }];
  try {
    for (let round = 0; round < 5; round++) {
      const res = await call({ model, max_tokens: 700, system: SYSTEM, tools: TOOLS, messages });
      messages.push({ role: 'assistant', content: res.content });
      const uses = (res.content || []).filter(b => b.type === 'tool_use');
      if (res.stop_reason !== 'tool_use' || !uses.length) {
        const text = (res.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
        const all = text.match(/\{[^{}]*"verdict"\s*:\s*"(close|lower|keep)"[^{}]*\}/g);
        lastError = null;
        if (!all) return { verdict: 'keep', reason: 'Claude не дал однозначного ответа — решать вам' };
        const v = JSON.parse(all[all.length - 1]);
        return { verdict: v.verdict, reason: String(v.reason || '').slice(0, 300) };
      }
      messages.push({ role: 'user', content: uses.map(u => ({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(run(u.name)(u.input || {})).slice(0, 6000) })) });
    }
    return { verdict: 'keep', reason: 'Claude не уложился в 5 шагов — решать вам' };
  } catch (e) { lastError = e.message; throw e; }
}

module.exports = { init, setKey, clearKey, status, verify, review, redact, MODEL };

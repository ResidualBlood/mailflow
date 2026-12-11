import { query, withTransaction } from './db.js';
import { encrypt, decrypt, isEncrypted } from './encryption.js';
import { AUTO_SUMMARY_DEFAULTS, completeText, loadAiConfig } from './aiProvider.js';
import { aiFeatureEnabled, getUserAiAccess } from './aiAccess.js';
import { buildSummaryPrompt, sanitizeSummaryLine } from './summarize.js';
import { aiLanguageInstruction } from './aiLanguage.js';
import { webhookText } from './webhookText.js';
import { storeFetchedBody } from './messageBodyStore.js';
import { snippetFromBody } from './messageParser.js';
import { composeHtmlToText } from './emailSanitizer.js';
import { getMailEngine } from '../plugins/mailEngine.js';

export const TELEGRAM_TEXT_LIMIT = 4096;
export const SPLIT_AT = 3500;
export const PART_GAP_MS = 600;
const SUMMARY_MAX_LEN = 200;
const LINE_SUMMARY_TIMEOUT_MS = 10_000;
const AI_ACTION_CONTENT_MAX = 30_000;
const MAX_ATTEMPTS = 3;
const MAX_DESTINATIONS = 20;
const BODY_FETCH_TIMEOUT_MS = 8000;
const DELIVERY_BUDGET_MS = 30_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bad = message => Object.assign(new Error(message), { status: 400 });
const notFound = () => Object.assign(new Error('Telegram destination not found'), { status: 404 });
const own = (o, key) => Object.prototype.hasOwnProperty.call(o, key);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Telegram measures text in UTF-16 code units; never split a surrogate pair.
export function clip(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > max - 1) break;
    out += ch;
  }
  return `${out}…`;
}

const CODE_KEYWORDS = /验证码|驗證碼|校验码|校驗碼|动态码|動態碼|动态密码|動態密碼|确认码|確認碼|安全码|安全碼|登录码|登入碼|\bpasscode\b|\bOTP\b|\bcode\b/gi;
const CODE_CANDIDATES = /(?<![A-Za-z0-9#$¥￥€£.,/-])(?=[A-Z]{0,7}\d)[A-Z0-9]{4,8}(?![A-Za-z0-9%]|[.,/-]\d)/g;
const NOT_A_LOGIN_CODE = /(?:promo|coupon|discount|voucher|gift|referral|zip|postal)\s*$/i;
const NOT_A_CODE_LABEL = /(?:订单号?|訂單號?|单号|單號|金额|金額|order|invoice|tracking|amount|total|price|no\.?)\s*[:：#]?\s*$/i;
const YEAR = /^(?:19|20)\d\d$/;

export function extractVerificationCode(text) {
  const source = String(text || '').slice(0, 20_000);
  const candidates = [...source.matchAll(CODE_CANDIDATES)]
    .filter(c => !YEAR.test(c[0]) && !NOT_A_CODE_LABEL.test(source.slice(Math.max(0, c.index - 16), c.index)));
  let best = null;
  for (const keyword of source.matchAll(CODE_KEYWORDS)) {
    const start = keyword.index;
    const end = start + keyword[0].length;
    if (/^code$/i.test(keyword[0]) && NOT_A_LOGIN_CODE.test(source.slice(Math.max(0, start - 16), start))) continue;
    for (const candidate of candidates) {
      const at = candidate.index;
      const after = at >= end;
      const distance = after ? at - end : start - (at + candidate[0].length);
      if (distance < 0 || distance > (after ? 60 : 40)) continue;
      if (!best || distance < best.distance) best = { code: candidate[0], distance };
    }
  }
  return best?.code || null;
}

const flat = (value, max) => clip(String(value ?? '').replace(/\s+/g, ' ').trim(), max);

const locales = {
  en: { continued: '(continued)', part: 'Part {n}', summaryFailed: 'AI summary failed', analysisFailed: 'AI analysis failed: {reason}' },
  zhCN: { continued: '（未完待续）', part: '第 {n} 部分', summaryFailed: 'AI 摘要失败', analysisFailed: 'AI 解读失败：{reason}' },
  de: { continued: '(Fortsetzung folgt)', part: 'Teil {n}', summaryFailed: 'KI-Zusammenfassung fehlgeschlagen', analysisFailed: 'KI-Auswertung fehlgeschlagen: {reason}' },
  fr: { continued: '(à suivre)', part: 'Partie {n}', summaryFailed: 'Échec du résumé IA', analysisFailed: 'Échec de l’analyse IA : {reason}' },
  es: { continued: '(continúa)', part: 'Parte {n}', summaryFailed: 'Falló el resumen de IA', analysisFailed: 'Falló el análisis de IA: {reason}' },
  it: { continued: '(continua)', part: 'Parte {n}', summaryFailed: 'Riepilogo IA non riuscito', analysisFailed: 'Analisi IA non riuscita: {reason}' },
  ru: { continued: '(продолжение следует)', part: 'Часть {n}', summaryFailed: 'Не удалось получить сводку ИИ', analysisFailed: 'Не удалось выполнить разбор ИИ: {reason}' },
  pl: { continued: '(ciąg dalszy nastąpi)', part: 'Część {n}', summaryFailed: 'Podsumowanie AI nie powiodło się', analysisFailed: 'Analiza AI nie powiodła się: {reason}' },
  cs: { continued: '(pokračování příště)', part: 'Část {n}', summaryFailed: 'Shrnutí AI selhalo', analysisFailed: 'Rozbor AI selhal: {reason}' },
  ptBR: { continued: '(continua)', part: 'Parte {n}', summaryFailed: 'Falha no resumo de IA', analysisFailed: 'Falha na análise de IA: {reason}' },
  ko: { continued: '(계속)', part: '{n}부', summaryFailed: 'AI 요약 실패', analysisFailed: 'AI 분석 실패: {reason}' },
};
const localeText = language => locales[Object.hasOwn(locales, language) ? language : 'en'];

export function cleanAiText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\*\*/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function telegramMessage({ label, account, sender, subject, excerpt, excerptLength = 1500, code, summary, summaryFailed, language }) {
  const lines = [];
  if (label) lines.push(`🏷 <b>${escapeHtml(flat(label, 60))}</b>`);
  lines.push(`📥 <b>${escapeHtml(flat(account || 'MailFlow', 200))}</b>`);
  if (sender) lines.push(`👤 ${escapeHtml(flat(sender, 320))}`);
  lines.push(`✉️ <b>${escapeHtml(flat(subject || '(no subject)', 400))}</b>`);
  if (code) lines.push(`🔑 <code>${escapeHtml(code)}</code>`);
  if (summary) lines.push(`🤖 <i>${escapeHtml(flat(summary, 300))}</i>`);
  if (summaryFailed) lines.push(`🤖 ⚠️ <i>${escapeHtml(localeText(language).summaryFailed)}</i>`);
  if (excerpt && excerptLength > 0) lines.push('', `<blockquote>${escapeHtml(flat(excerpt, excerptLength))}</blockquote>`);
  return lines.join('\n');
}

export function analysisMessage({ title, text, error, language }) {
  if (error) return `🤖 ⚠️ <i>${escapeHtml(localeText(language).analysisFailed.replace('{reason}', flat(error, 300)))}</i>`;
  return `🤖 <b>${escapeHtml(flat(title, 60))}</b>\n${escapeHtml(text)}`;
}

const HTML_TOKEN = /<(\/?)([a-z][a-z0-9-]*)[^>]*>|&#?[a-z0-9]+;|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S]/gi;
const closeTags = tags => tags.map(t => `</${t.name}>`).reverse().join('');
const openTags = tags => tags.map(t => t.tag).join('');

// Cuts at the last line break that fits, or anywhere between tokens when a single line is too
// long, and closes the tags open at the cut and reopens them in the next piece, so each piece is
// well-formed on its own. Lengths include the markup.
export function splitTelegramHtml(html, max = SPLIT_AT) {
  const pieces = [];
  let stack = [];
  let current = '';
  let prefix = 0;
  let cut = null;
  const flush = (at, tags) => {
    pieces.push(current.slice(0, at).replace(/\n+$/, '') + closeTags(tags));
    const rest = current.slice(at).replace(/^\n+/, '');
    current = openTags(tags) + rest;
    prefix = openTags(tags).length;
    cut = null;
  };
  for (const match of String(html).matchAll(HTML_TOKEN)) {
    const [token, closing, name] = match;
    let next = stack;
    if (name) next = closing ? stack.slice(0, -1) : [...stack, { name: name.toLowerCase(), tag: token }];
    if (current.length + token.length + closeTags(next).length > max) {
      if (cut && cut.at > prefix) flush(cut.at, cut.tags);
      if (current.length + token.length + closeTags(next).length > max && current.length > prefix) flush(current.length, stack);
    }
    current += token;
    stack = next;
    if (token === '\n') cut = { at: current.length, tags: stack };
  }
  if (current.length > prefix || !pieces.length) pieces.push(current + closeTags(stack));
  return pieces;
}

export function telegramParts(html, { split = true, language } = {}) {
  if (!split) {
    const [first, ...rest] = splitTelegramHtml(html, TELEGRAM_TEXT_LIMIT - 2);
    return [rest.length ? `${first}\n…` : first];
  }
  const pieces = splitTelegramHtml(html, SPLIT_AT);
  if (pieces.length === 1) return pieces;
  const text = localeText(language);
  return pieces.map((piece, i) => [
    i > 0 ? `<i>${escapeHtml(text.part.replace('{n}', String(i + 1)))}</i>\n` : '',
    piece,
    i < pieces.length - 1 ? `\n<i>${escapeHtml(text.continued)}</i>` : '',
  ].join(''));
}

async function attemptSend(token, payload, attempt, deadline) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.max(1, Math.min(10_000, deadline - Date.now()))),
    });
  } catch (err) {
    return { error: err?.name === 'TimeoutError' ? 'Telegram request timed out' : 'Telegram request failed', retryIn: 1000 * attempt };
  }
  const data = await response.json().catch(() => null);
  if (response.ok && data?.ok) return { result: data.result };
  const error = `Telegram returned HTTP ${response.status}${data?.description ? `: ${flat(data.description, 200)}` : ''}`;
  if (response.status === 429) return { error, retryIn: Math.min(Number(data?.parameters?.retry_after) || 1, 30) * 1000 };
  if (response.status >= 500) return { error, retryIn: 1000 * attempt };
  return { error };
}

// Network errors, 429 and 5xx are retried within the deadline; other rejections (bad token,
// unknown chat) are final.
export async function sendTelegram(token, payload, deadline = Date.now() + DELIVERY_BUDGET_MS) {
  for (let attempt = 1; ; attempt++) {
    const outcome = await attemptSend(token, payload, attempt, deadline);
    if (outcome.result) return outcome.result;
    if (!outcome.retryIn || attempt >= MAX_ATTEMPTS || Date.now() + outcome.retryIn >= deadline) throw new Error(outcome.error);
    console.warn(`Telegram delivery attempt ${attempt} failed, retrying: ${outcome.error}`);
    await sleep(outcome.retryIn);
  }
}

export function publicDestination(row) {
  return {
    id: row.id, name: row.name, isDefault: row.is_default, receivesCodes: row.receives_codes, enabled: row.enabled,
    tokenConfigured: !!row.bot_token, chatId: row.chat_id || '',
    threadId: row.message_thread_id == null ? null : Number(row.message_thread_id),
    excerptLength: row.excerpt_length, splitLong: row.split_long, batchLimit: row.batch_limit,
    failures: row.failures ?? 0, lastError: row.last_error || null,
  };
}

export async function getTelegram(userId) {
  const { rows } = await query('SELECT * FROM telegram_destinations WHERE user_id = $1 ORDER BY is_default DESC, created_at, id', [userId]);
  return { destinations: rows.map(publicDestination) };
}

const FIELDS = {
  name: ['name', v => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 60, 'Invalid destination name', v => v.trim()],
  enabled: ['enabled', v => typeof v === 'boolean', 'Invalid Telegram settings'],
  token: ['bot_token', v => typeof v === 'string' && /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/.test(v), 'Invalid Telegram bot token', v => {
    const encrypted = encrypt(v);
    if (!isEncrypted(encrypted)) throw new Error('Credential encryption unavailable');
    return encrypted;
  }],
  chatId: ['chat_id', v => typeof v === 'string' && /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/.test(v), 'Invalid Telegram chat ID'],
  threadId: ['message_thread_id', v => v === null || (Number.isInteger(v) && v > 0 && v <= 2_147_483_647), 'Invalid Telegram topic ID'],
  excerptLength: ['excerpt_length', v => Number.isInteger(v) && v >= 0 && v <= 3000, 'Excerpt length must be a whole number from 0 to 3000'],
  splitLong: ['split_long', v => typeof v === 'boolean', 'Invalid Telegram settings'],
  batchLimit: ['batch_limit', v => Number.isInteger(v) && v >= 1 && v <= 20, 'Messages per sync must be a whole number from 1 to 20'],
  isDefault: [null, v => typeof v === 'boolean', 'Invalid Telegram settings'],
  receivesCodes: ['receives_codes', v => typeof v === 'boolean', 'Invalid Telegram settings'],
  botFrom: [null, v => typeof v === 'string' && UUID_RE.test(v), 'Invalid bot source'],
};

function destinationChanges(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('Invalid Telegram settings');
  const columns = {};
  for (const [key, value] of Object.entries(input)) {
    if (!own(FIELDS, key)) throw bad('Unknown Telegram setting');
    const [column, valid, message, convert] = FIELDS[key];
    if (!valid(value)) throw bad(message);
    if (column) columns[column] = convert ? convert(value) : value;
  }
  return columns;
}

function requireReady(row) {
  if (!row.enabled) return;
  if (!row.bot_token) throw bad('Configure a bot token before enabling Telegram');
  if (!row.chat_id) throw bad('Configure a chat ID before enabling Telegram');
}

// botFrom names another of the user's destinations whose bot to use: its encrypted token is copied.
async function resolveBot(client, userId, input, columns) {
  if (input.botFrom === undefined) return;
  if (input.token !== undefined) throw bad('Give either a bot token or a destination to share one with');
  const source = (await client.query('SELECT bot_token FROM telegram_destinations WHERE id = $1 AND user_id = $2', [input.botFrom, userId])).rows[0];
  if (!source?.bot_token) throw bad('Invalid bot source');
  columns.bot_token = source.bot_token;
}

async function ownedDestination(client, userId, id) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw notFound();
  const row = (await client.query('SELECT * FROM telegram_destinations WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, userId])).rows[0];
  if (!row) throw notFound();
  return row;
}

export async function createDestination(userId, input) {
  const columns = destinationChanges(input);
  if (!columns.name) throw bad('Invalid destination name');
  if (input.botFrom === undefined) requireReady({ enabled: false, ...columns });
  return withTransaction(async client => {
    await resolveBot(client, userId, input, columns);
    requireReady({ enabled: false, ...columns });
    const { rows } = await client.query('SELECT id, is_default FROM telegram_destinations WHERE user_id = $1 FOR UPDATE', [userId]);
    if (rows.length >= MAX_DESTINATIONS) throw bad('Too many Telegram destinations');
    const isDefault = rows.length === 0 || input.isDefault === true;
    if (isDefault) await client.query('UPDATE telegram_destinations SET is_default = false WHERE user_id = $1 AND is_default', [userId]);
    if (columns.receives_codes) await client.query('UPDATE telegram_destinations SET receives_codes = false WHERE user_id = $1 AND receives_codes', [userId]);
    const names = Object.keys(columns);
    const result = await client.query(
      `INSERT INTO telegram_destinations (user_id, is_default, ${names.join(', ')})
       VALUES ($1, $2, ${names.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING *`,
      [userId, isDefault, ...Object.values(columns)],
    );
    return publicDestination(result.rows[0]);
  });
}

export async function updateDestination(userId, id, input) {
  const columns = destinationChanges(input);
  return withTransaction(async client => {
    const existing = await ownedDestination(client, userId, id);
    await resolveBot(client, userId, input, columns);
    requireReady({ ...existing, ...columns });
    if (input.isDefault === false && existing.is_default) throw bad('Make another destination the default instead');
    if (input.isDefault === true && !existing.is_default) {
      await client.query('UPDATE telegram_destinations SET is_default = false WHERE user_id = $1 AND is_default', [userId]);
    }
    if (columns.receives_codes && !existing.receives_codes) {
      await client.query('UPDATE telegram_destinations SET receives_codes = false WHERE user_id = $1 AND receives_codes', [userId]);
    }
    const names = Object.keys(columns);
    const result = await client.query(
      `UPDATE telegram_destinations SET
         ${names.map((name, i) => `${name} = $${i + 5}, `).join('')}
         is_default = is_default OR $3,
         failures = CASE WHEN $4 THEN 0 ELSE failures END,
         last_error = CASE WHEN $4 THEN NULL ELSE last_error END,
         revision = gen_random_uuid()
       WHERE id = $1 AND user_id = $2 RETURNING *`,
      [id, userId, input.isDefault === true, columns.enabled === true, ...Object.values(columns)],
    );
    return publicDestination(result.rows[0]);
  });
}

export async function deleteDestination(userId, id) {
  await withTransaction(async client => {
    const existing = await ownedDestination(client, userId, id);
    if (existing.is_default) {
      const others = await client.query('SELECT 1 FROM telegram_destinations WHERE user_id = $1 AND id <> $2 LIMIT 1', [userId, id]);
      if (others.rows.length) throw bad('Make another destination the default before deleting this one');
    }
    await client.query('DELETE FROM telegram_destinations WHERE id = $1 AND user_id = $2', [id, userId]);
  });
}

async function userDestinations(userId) {
  const { rows } = await query(`SELECT d.*, u.preferences->>'language' AS language, u.preferences->'aiActions' AS ai_actions
    FROM telegram_destinations d JOIN users u ON u.id = d.user_id WHERE d.user_id = $1`, [userId]);
  return rows;
}

function ready(row) {
  if (!row?.enabled || !row.bot_token || !row.chat_id) return null;
  const token = decrypt(row.bot_token);
  if (!token) throw new Error('Invalid stored credential');
  return { row, token };
}

// Revision guards keep an old in-flight delivery from disabling a newly saved destination.
async function recordDelivery(id, revision, error) {
  await query(`UPDATE telegram_destinations SET
    failures = CASE WHEN $3::text IS NULL THEN 0 ELSE failures + 1 END,
    last_error = $3,
    enabled = CASE WHEN $3::text IS NOT NULL AND failures + 1 >= 5 THEN false ELSE enabled END
    WHERE id = $1 AND revision = $2 AND enabled = true`, [id, revision, error]);
}

async function sendParts({ row, token }, text, { parseMode, split = true, language, replyTo, deadline }) {
  const parts = parseMode ? telegramParts(text, { split, language }) : [clip(text, TELEGRAM_TEXT_LIMIT)];
  const sent = [];
  for (const [i, part] of parts.entries()) {
    if (i > 0) await sleep(PART_GAP_MS);
    sent.push(await sendTelegram(token, {
      chat_id: row.chat_id, ...(row.message_thread_id == null ? {} : { message_thread_id: Number(row.message_thread_id) }),
      text: part, ...(parseMode ? { parse_mode: parseMode } : {}), link_preview_options: { is_disabled: true },
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    }, deadline));
  }
  return sent;
}

// firstIds[i] is the id of the first Telegram message texts[i] went out as, for replies to it.
async function deliver(userId, target, texts, { deadline = Date.now() + DELIVERY_BUDGET_MS, ...options } = {}) {
  const { row } = target;
  let error = null;
  const sent = [];
  const firstIds = [];
  for (const text of texts) {
    try {
      const parts = await sendParts(target, text, { ...options, deadline });
      firstIds.push(parts[0]?.message_id);
      sent.push(...parts);
    } catch (err) {
      error = err.message;
      console.warn(`Telegram notification to destination ${row.id} failed for user ${userId}: ${error}`);
      break;
    }
  }
  await recordDelivery(row.id, row.revision, error);
  return { result: error ? { id: row.id, error, sent } : { id: row.id, sent }, firstIds };
}

// Each analysis goes out when it is ready, as a reply to the notification it belongs to.
async function deliverReplies(userId, target, replies, options) {
  const { row } = target;
  const sent = [];
  let error = null;
  for (const { replyTo, analysis } of replies) {
    const outcome = await analysis;
    if (!outcome) continue;
    if (!replyTo) {
      console.warn(`Telegram AI analysis for destination ${row.id} not sent: its notification was not delivered`);
      continue;
    }
    try {
      sent.push(...await sendParts(target, analysisMessage({ ...outcome, language: options.language }), { ...options, replyTo, deadline: Date.now() + DELIVERY_BUDGET_MS }));
    } catch (err) {
      error = err.message;
      console.warn(`Telegram AI analysis to destination ${row.id} failed for user ${userId}: ${error}`);
      break;
    }
  }
  if (sent.length || error) await recordDelivery(row.id, row.revision, error);
  return { sent, error };
}

function settleWithin(promise, ms) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({ error: new Error('timed out') }), ms); });
  return Promise.race([promise.then(value => ({ value }), error => ({ error })), timeout]).finally(() => clearTimeout(timer));
}

const bodyText = ({ text, html }) => text || (html ? composeHtmlToText(String(html).slice(0, 200_000)) : '');

async function storedRows(ids) {
  if (!ids.length) return new Map();
  try {
    const { rows } = await query('SELECT id, account_id, uid, folder, body_text, body_html, snippet FROM messages WHERE id = ANY($1::uuid[])', [ids]);
    return new Map(rows.map(r => [r.id, r]));
  } catch (err) {
    console.warn('Telegram notification body lookup failed:', err.message);
    return new Map();
  }
}

// Providers whose profile skips bodies during sync leave nothing to excerpt or summarize, so the
// body is fetched here the way a view fetches it, and stored for that view. A fetch that outlasts
// the timeout still stores its body; the notification goes out without it.
async function fetchBody(row) {
  let engine, account;
  try {
    engine = getMailEngine();
    account = (await query('SELECT * FROM email_accounts WHERE id = $1', [row.account_id])).rows[0];
  } catch (err) {
    console.warn(`Telegram notification body fetch for message ${row.id} failed:`, err.message);
    return null;
  }
  if (!account || engine.prefetchBodyVerdict(account) !== 'yes') return null;
  const job = (async () => {
    const body = await engine.fetchMessageBody(account, row.uid, row.folder, { background: true });
    await storeFetchedBody(row.id, body);
    return body;
  })();
  const { value, error } = await settleWithin(job, BODY_FETCH_TIMEOUT_MS);
  if (error) {
    console.warn(`Telegram notification body fetch for message ${row.id} failed:`, error.message);
    return null;
  }
  return value;
}

async function messageContent(message, row) {
  if (row?.body_text || row?.body_html) return { text: bodyText({ text: row.body_text, html: row.body_html }), snippet: row.snippet };
  const fetched = row?.uid && row.folder ? await fetchBody(row) : null;
  if (fetched && (fetched.text || fetched.html)) return { text: bodyText(fetched), snippet: snippetFromBody(fetched.text, fetched.html) };
  return { text: '', snippet: row?.snippet || message.snippet || '' };
}

async function summariesAllowed(userId) {
  try {
    const { status, allowed } = await getUserAiAccess(userId);
    return allowed && aiFeatureEnabled(status, 'summarize');
  } catch (err) {
    console.warn(`Telegram AI summary unavailable for user ${userId}:`, err.message);
    return false;
  }
}

async function autoSummaryLimits() {
  try {
    return (await loadAiConfig())?.autoSummary || AUTO_SUMMARY_DEFAULTS;
  } catch (err) {
    console.warn('Telegram AI summary limits unavailable, using the defaults:', err.message);
    return AUTO_SUMMARY_DEFAULTS;
  }
}

async function aiRequest(userId, messages, { maxTokens, timeoutMs, kind }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`AI ${kind} timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
  try {
    return { response: await completeText(messages, { maxTokens, signal: controller.signal }) };
  } catch (err) {
    console.warn(`Telegram AI ${kind} failed for user ${userId}:`, err.message);
    return { error: err.message || 'AI request failed' };
  } finally {
    clearTimeout(timer);
  }
}

async function lineSummary(userId, language, { subject, from, content }) {
  const { response } = await aiRequest(userId, [
    { role: 'system', content: aiLanguageInstruction(language) },
    { role: 'user', content: buildSummaryPrompt({ subject, from, content, maxLen: SUMMARY_MAX_LEN }) },
  ], { maxTokens: SUMMARY_MAX_LEN, timeoutMs: LINE_SUMMARY_TIMEOUT_MS, kind: 'summary' });
  const summary = sanitizeSummaryLine(response, SUMMARY_MAX_LEN);
  return summary ? { summary } : { summaryFailed: true };
}

async function actionAnalysis(userId, language, limits, action, { subject, from, content }) {
  const { response, error } = await aiRequest(userId, [
    { role: 'system', content: aiLanguageInstruction(language) },
    { role: 'user', content: `${action.prompt}\n\nFrom: ${from || '(unknown)'}\nSubject: ${String(subject || '').slice(0, 200)}\n\n${content.slice(0, AI_ACTION_CONTENT_MAX)}` },
  ], { maxTokens: limits.maxTokens, timeoutMs: limits.timeoutSeconds * 1000, kind: 'analysis' });
  if (error) return { error };
  const text = cleanAiText(response);
  return text ? { title: action.label, text } : { error: 'The AI returned no text' };
}

const usable = row => !!(row?.enabled && row.bot_token && row.chat_id);
const chatKey = row => `${row.chat_id}|${row.message_thread_id ?? ''}`;
const CODE_SCAN_LIMIT = 20;

const aiMode = route => (route.ai === 'on' || route.ai === 'off' ? route.ai : 'global');

// Each message goes once to every chat or topic its notify rules name, a rule without one meaning
// the default destination; mail no rule routed goes to the default. Where two rules send a message
// to the same chat and topic, the first rule's settings apply.
function plan(destinations, alertMessages, routes) {
  const byId = new Map(destinations.map(d => [d.id, d]));
  const fallback = destinations.find(d => d.is_default);
  const plans = new Map();
  const chats = alertMessages.map(() => new Set());
  alertMessages.forEach((message, index) => {
    const seen = chats[index];
    for (const route of routes[index]?.length ? routes[index] : [{}]) {
      let target = route.destinationId ? byId.get(route.destinationId) : fallback;
      if (route.destinationId && !target) {
        console.warn(`Telegram destination ${route.destinationId} named by a notify rule no longer exists; using the default`);
        target = fallback;
      }
      if (!usable(target)) continue;
      const chat = chatKey(target);
      if (seen.has(chat)) continue;
      seen.add(chat);
      if (!plans.has(target.id)) plans.set(target.id, { row: target, items: [] });
      plans.get(target.id).items.push({ message, index, route });
    }
  });
  return { plans, chats };
}

// alertMessages are the arrivals that already passed the inbox rules' notification settings, the
// same set Web Push and the webhook announce; routes[i] are the notify rule settings that matched
// alertMessages[i], in rule order.
export async function notifyTelegram({ userId, accountName, alertMessages, routes = [] }) {
  const deadline = Date.now() + DELIVERY_BUDGET_MS;
  const destinations = await userDestinations(userId);
  const { plans, chats } = plan(destinations, alertMessages, routes);
  const codeRow = destinations.find(d => d.receives_codes && usable(d));
  if (!plans.size && !codeRow) return { skipped: 'disabled' };
  const language = destinations[0].language || 'en';
  const aiActions = Array.isArray(destinations[0].ai_actions) ? destinations[0].ai_actions : [];

  const scanned = codeRow ? alertMessages.slice(-CODE_SCAN_LIMIT).map((_, i) => Math.max(0, alertMessages.length - CODE_SCAN_LIMIT) + i) : [];
  const needed = [...new Set([...[...plans.values()].flatMap(p => p.items.slice(-p.row.batch_limit).map(item => item.index)), ...scanned])];
  const rows = await storedRows(needed.map(i => alertMessages[i].id).filter(Boolean));
  const contents = new Map(await Promise.all(needed.map(async i => [i, await messageContent(alertMessages[i], rows.get(alertMessages[i].id))])));
  const codes = new Map(needed.map(i => {
    const { text, snippet } = contents.get(i);
    return [i, extractVerificationCode(`${alertMessages[i].subject || ''}\n${text || snippet}`)];
  }));

  // Mail with a verification code also goes to the code destination, unless it already goes to that
  // chat and topic. Those go out as a batch of their own, so no summary for other mail holds them up.
  const batches = [...plans.values()];
  const codeItems = scanned
    .filter(index => codes.get(index) && !chats[index].has(chatKey(codeRow)))
    .map(index => ({ message: alertMessages[index], index, route: { ai: 'off' } }));
  if (codeItems.length) batches.unshift({ row: codeRow, items: codeItems });
  const targets = [];
  for (const { row, items } of batches) {
    let target;
    try {
      target = ready(row);
    } catch (err) {
      console.warn(`Telegram destination ${row.id} skipped for user ${userId}: ${err.message}`);
      continue;
    }
    targets.push({ ...target, items, latest: items.slice(-row.batch_limit) });
  }
  if (!targets.length) return { skipped: 'disabled' };
  const senders = alertMessages.map(m => m.fromName && m.fromEmail ? `${m.fromName} <${m.fromEmail}>` : m.fromName || m.fromEmail || '');

  let access, limits;
  const allowed = () => (access ??= summariesAllowed(userId));
  const cache = new Map();
  const once = (key, run) => {
    if (!cache.has(key)) cache.set(key, run());
    return cache.get(key);
  };
  // A one-line summary goes in the notification; an AI action's analysis follows as a reply to it.
  const aiFor = ({ index, route }) => {
    const mode = aiMode(route);
    const content = contents.get(index).text || contents.get(index).snippet;
    if (mode === 'off' || !content) return {};
    const input = { subject: alertMessages[index].subject, from: senders[index], content };
    let action = null;
    if (route.aiActionId) {
      action = aiActions.find(a => a?.id === route.aiActionId && a.prompt) || null;
      if (!action) console.warn(`Telegram notify rule uses AI action ${route.aiActionId}, which no longer exists; sending a one-line summary`);
    }
    if (action) {
      return { analysis: once(`analysis|${index}|${mode}|${action.id}`, async () => {
        if (!await allowed()) {
          if (mode !== 'on') return null;
          console.warn(`Telegram AI analysis requested by a notify rule is unavailable for user ${userId}`);
          return { error: 'AI is not available to this user' };
        }
        limits ??= autoSummaryLimits();
        return actionAnalysis(userId, language, await limits, action, input);
      }) };
    }
    return { line: once(`line|${index}|${mode}`, async () => {
      if (!await allowed()) {
        if (mode === 'on') console.warn(`Telegram AI summary requested by a notify rule is unavailable for user ${userId}`);
        return mode === 'on' ? { summaryFailed: true } : null;
      }
      return lineSummary(userId, language, input);
    }) };
  };

  const results = await Promise.all(targets.map(async target => {
    const { row } = target;
    const ai = target.latest.map(aiFor);
    const lines = await Promise.all(ai.map(a => a.line));
    const texts = [];
    if (target.items.length > target.latest.length) {
      texts.push(`📥 ${escapeHtml(webhookText(language, { account: flat(accountName || 'MailFlow', 200), count: target.items.length }).title)}`);
    }
    const offset = texts.length;
    target.latest.forEach(({ index, route }, i) => {
      const { text, snippet } = contents.get(index);
      texts.push(telegramMessage({
        label: route.label, account: accountName, sender: senders[index], subject: alertMessages[index].subject,
        excerpt: snippet || text, excerptLength: row.excerpt_length, code: codes.get(index), ...lines[i], language,
      }));
    });
    const options = { parseMode: 'HTML', split: row.split_long, language };
    const { result, firstIds } = await deliver(userId, target, texts, { ...options, deadline });
    const replies = ai.flatMap((a, i) => a.analysis ? [{ analysis: a.analysis, replyTo: firstIds[offset + i] }] : []);
    if (!replies.length) return result;
    const { sent, error } = await deliverReplies(userId, target, replies, options);
    return { ...result, replies: sent, ...(error ? { replyError: error } : {}) };
  }));
  return { destinations: results };
}

// Plain text, no parse mode, so callers never need to escape anything. Without a destination id it
// goes to the default destination.
export async function sendTelegramAlert(userId, text, destinationId) {
  const destinations = await userDestinations(userId);
  const row = destinationId ? destinations.find(d => d.id === destinationId) : destinations.find(d => d.is_default);
  if (destinationId && !row) throw notFound();
  const target = ready(row);
  if (!target) return { skipped: 'disabled' };
  return (await deliver(userId, target, [text])).result;
}

import { query, withTransaction } from './db.js';
import { encrypt, decrypt, isEncrypted } from './encryption.js';
import { AUTO_SUMMARY_DEFAULTS, completeTextLimited, loadAiConfig } from './aiProvider.js';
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
const BODY_FETCH_LIMIT = 20;
const DELIVERY_BUDGET_MS = 30_000;
const MINIMAL_MESSAGE_MARGIN_MS = 3000;
const REQUEST_TIMEOUT_MS = 10_000;
const LIMITS_TIMEOUT_MS = 5000;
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
  en: { continued: '(continued)', part: 'Part {n}', truncated: '(truncated)', analysisFailed: 'AI analysis failed: {reason}', junkFolder: '{account} Junk', junkVerdict: 'MailFlow marked as spam', fromJunk: 'From Junk' },
  zhCN: { continued: '（未完待续）', part: '第 {n} 部分', truncated: '（已截断）', analysisFailed: 'AI 解读失败：{reason}', junkFolder: '{account} 垃圾箱', junkVerdict: 'MailFlow 判为垃圾', fromJunk: '来自垃圾箱' },
  de: { continued: '(Fortsetzung folgt)', part: 'Teil {n}', truncated: '(gekürzt)', analysisFailed: 'KI-Auswertung fehlgeschlagen: {reason}', junkFolder: '{account} Spam-Ordner', junkVerdict: 'Von MailFlow als Spam erkannt', fromJunk: 'Aus dem Spam-Ordner' },
  fr: { continued: '(à suivre)', part: 'Partie {n}', truncated: '(tronqué)', analysisFailed: 'Échec de l’analyse IA : {reason}', junkFolder: 'Indésirables {account}', junkVerdict: 'Classé comme spam par MailFlow', fromJunk: 'Depuis les indésirables' },
  es: { continued: '(continúa)', part: 'Parte {n}', truncated: '(truncado)', analysisFailed: 'Falló el análisis de IA: {reason}', junkFolder: 'Correo no deseado de {account}', junkVerdict: 'MailFlow lo marcó como spam', fromJunk: 'Del correo no deseado' },
  it: { continued: '(continua)', part: 'Parte {n}', truncated: '(troncato)', analysisFailed: 'Analisi IA non riuscita: {reason}', junkFolder: 'Posta indesiderata {account}', junkVerdict: 'Segnato come spam da MailFlow', fromJunk: 'Dalla posta indesiderata' },
  ru: { continued: '(продолжение следует)', part: 'Часть {n}', truncated: '(обрезано)', analysisFailed: 'Не удалось выполнить разбор ИИ: {reason}', junkFolder: 'Спам {account}', junkVerdict: 'MailFlow счёл это спамом', fromJunk: 'Из папки «Спам»' },
  pl: { continued: '(ciąg dalszy nastąpi)', part: 'Część {n}', truncated: '(obcięto)', analysisFailed: 'Analiza AI nie powiodła się: {reason}', junkFolder: 'Spam {account}', junkVerdict: 'MailFlow uznał to za spam', fromJunk: 'Z folderu Spam' },
  cs: { continued: '(pokračování příště)', part: 'Část {n}', truncated: '(zkráceno)', analysisFailed: 'Rozbor AI selhal: {reason}', junkFolder: 'Nevyžádaná pošta {account}', junkVerdict: 'MailFlow to označil jako spam', fromJunk: 'Z nevyžádané pošty' },
  ptBR: { continued: '(continua)', part: 'Parte {n}', truncated: '(truncado)', analysisFailed: 'Falha na análise de IA: {reason}', junkFolder: 'Lixo eletrônico de {account}', junkVerdict: 'O MailFlow marcou como spam', fromJunk: 'Do lixo eletrônico' },
  ko: { continued: '(계속)', part: '{n}부', truncated: '(잘림)', analysisFailed: 'AI 분석 실패: {reason}', junkFolder: '{account} 스팸함', junkVerdict: 'MailFlow가 스팸으로 판단', fromJunk: '스팸함에서' },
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

export function telegramMessage({ label, account, sender, subject, excerpt, excerptLength = 1500, code, summary }) {
  const lines = [];
  if (label) lines.push(`🏷 <b>${escapeHtml(flat(label, 60))}</b>`);
  lines.push(`📥 <b>${escapeHtml(flat(account || 'MailFlow', 200))}</b>`);
  if (sender) lines.push(`👤 ${escapeHtml(flat(sender, 320))}`);
  lines.push(`✉️ <b>${escapeHtml(flat(subject || '(no subject)', 400))}</b>`);
  if (code) lines.push(`🔑 <code>${escapeHtml(code)}</code>`);
  if (summary) lines.push(`🤖 <i>${escapeHtml(flat(summary, 300))}</i>`);
  if (excerpt && excerptLength > 0) lines.push('', `<blockquote>${escapeHtml(flat(excerpt, excerptLength))}</blockquote>`);
  return lines.join('\n');
}

export function analysisMessage({ title, text, truncated, error, language }) {
  if (error) return `🤖 ⚠️ <i>${escapeHtml(localeText(language).analysisFailed.replace('{reason}', flat(error, 300)))}</i>`;
  return `🤖 <b>${escapeHtml(flat(title, 60))}</b>\n${escapeHtml(text)}${truncated ? `\n<i>${escapeHtml(localeText(language).truncated)}</i>` : ''}`;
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

const TOKEN_LIKE = /\d{1,20}:[A-Za-z0-9_-]{20,}/g;
export const redactTokens = value => String(value ?? '').replace(TOKEN_LIKE, '[redacted]');

async function callTelegram(token, method, payload) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    return { error: err?.name === 'TimeoutError' ? 'Telegram request timed out' : 'Telegram request failed', retry: true };
  }
  const data = await response.json().catch(() => null);
  if (response.ok && data?.ok) return { result: data.result };
  const error = `Telegram returned HTTP ${response.status}${data?.description ? `: ${flat(redactTokens(data.description), 200)}` : ''}`;
  if (response.status === 429) return { error, retryAfter: Math.max(1, Number(data?.parameters?.retry_after) || 1) * 1000 };
  if (response.status >= 500) return { error, retry: true };
  return { error };
}

// One queue per bot: Telegram's flood limits are per bot, so a retry_after holds every chat and
// topic the bot posts to, and what waits is sent once it passes, however late. Verification codes
// go to the front. The queue lives in this process; a restart loses what was waiting.
const bots = new Map();

async function drain(token, queue) {
  if (queue.running) return;
  queue.running = true;
  try {
    while (queue.jobs.length) {
      const wait = queue.pausedUntil - Date.now();
      if (wait > 0) {
        await sleep(wait);
        continue;
      }
      const job = queue.jobs.shift();
      if (job.check && !await job.check()) {
        job.reject(Object.assign(new Error('Destination changed before sending'), { cancelled: true }));
        continue;
      }
      job.attempt++;
      const outcome = await callTelegram(token, job.method, job.payload);
      if (own(outcome, 'result')) {
        job.resolve(outcome.result);
      } else if (outcome.retryAfter) {
        queue.pausedUntil = Date.now() + outcome.retryAfter;
        console.warn(`Telegram rate limit: holding this bot's messages for ${outcome.retryAfter / 1000} s`);
        queue.jobs.unshift(job);
      } else if (outcome.retry && job.attempt < MAX_ATTEMPTS) {
        console.warn(`Telegram delivery attempt ${job.attempt} failed, retrying: ${outcome.error}`);
        queue.pausedUntil = Date.now() + 1000 * job.attempt;
        queue.jobs.unshift(job);
      } else {
        job.reject(new Error(outcome.error));
      }
    }
  } finally {
    queue.running = false;
    if (!queue.jobs.length) bots.delete(token);
  }
}

export function clearTelegramQueues() {
  bots.clear();
}

export function sendTelegram(token, payload, { method = 'sendMessage', urgent = false, check } = {}) {
  return new Promise((resolve, reject) => {
    if (!bots.has(token)) bots.set(token, { jobs: [], pausedUntil: 0, running: false });
    const queue = bots.get(token);
    const job = { method, payload, urgent, check, attempt: 0, resolve, reject };
    const at = urgent ? queue.jobs.findIndex(j => !j.urgent) : -1;
    if (at === -1) queue.jobs.push(job);
    else queue.jobs.splice(at, 0, job);
    drain(token, queue);
  });
}

export function publicDestination(row) {
  return {
    id: row.id, name: row.name, isDefault: row.is_default, receivesCodes: row.receives_codes, receivesJunk: row.receives_junk, enabled: row.enabled,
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
  chatId: ['chat_id', v => typeof v === 'string' && (NUMERIC_CHAT.test(v) || !!publicChatName(v)), 'Invalid Telegram chat ID'],
  threadId: ['message_thread_id', v => v === null || (Number.isInteger(v) && v > 0 && v <= 2_147_483_647), 'Invalid Telegram topic ID'],
  excerptLength: ['excerpt_length', v => Number.isInteger(v) && v >= 0 && v <= 3000, 'Excerpt length must be a whole number from 0 to 3000'],
  splitLong: ['split_long', v => typeof v === 'boolean', 'Invalid Telegram settings'],
  batchLimit: ['batch_limit', v => Number.isInteger(v) && v >= 1 && v <= 20, 'Messages per sync must be a whole number from 1 to 20'],
  isDefault: [null, v => typeof v === 'boolean', 'Invalid Telegram settings'],
  receivesCodes: ['receives_codes', v => typeof v === 'boolean', 'Invalid Telegram settings'],
  receivesJunk: ['receives_junk', v => typeof v === 'boolean', 'Invalid Telegram settings'],
  botFrom: [null, v => typeof v === 'string' && UUID_RE.test(v), 'Invalid bot source'],
};

const NUMERIC_CHAT = /^-?\d{1,20}$/;
const PUBLIC_CHAT = /^(?:@|(?:https?:\/\/)?t\.me\/)([A-Za-z][A-Za-z0-9_]{4,31})\/?$/i;
const publicChatName = value => PUBLIC_CHAT.exec(String(value).trim())?.[1] || null;

// Destinations are keyed by Telegram's numeric chat id, so one chat named two ways is still one chat.
async function numericChatId(token, chatId) {
  if (!token) throw bad('Configure a bot token before entering a chat by name');
  let chat;
  try {
    chat = await sendTelegram(token, { chat_id: `@${publicChatName(chatId)}` }, { method: 'getChat' });
  } catch (err) {
    throw bad(`Telegram could not find that chat: ${err.message}`);
  }
  if (!Number.isSafeInteger(chat?.id)) throw bad('Telegram could not find that chat: no chat id in its answer');
  return String(chat.id);
}

async function plainToken(userId, id, input) {
  if (input.token !== undefined) return input.token;
  const source = input.botFrom ?? id;
  if (!source) return null;
  const row = (await query('SELECT bot_token FROM telegram_destinations WHERE id = $1 AND user_id = $2', [source, userId])).rows[0];
  return row?.bot_token ? decrypt(row.bot_token) : null;
}

async function resolveChat(userId, id, input, columns) {
  if (columns.chat_id === undefined || NUMERIC_CHAT.test(columns.chat_id)) return;
  columns.chat_id = await numericChatId(await plainToken(userId, id, input), columns.chat_id);
}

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
  await resolveChat(userId, null, input, columns);
  return withTransaction(async client => {
    await resolveBot(client, userId, input, columns);
    requireReady({ enabled: false, ...columns });
    const { rows } = await client.query('SELECT id, is_default FROM telegram_destinations WHERE user_id = $1 FOR UPDATE', [userId]);
    if (rows.length >= MAX_DESTINATIONS) throw bad('Too many Telegram destinations');
    const isDefault = rows.length === 0 || input.isDefault === true;
    if (isDefault) await client.query('UPDATE telegram_destinations SET is_default = false WHERE user_id = $1 AND is_default', [userId]);
    if (columns.receives_codes) await client.query('UPDATE telegram_destinations SET receives_codes = false WHERE user_id = $1 AND receives_codes', [userId]);
    if (columns.receives_junk) await client.query('UPDATE telegram_destinations SET receives_junk = false WHERE user_id = $1 AND receives_junk', [userId]);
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
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw notFound();
  await resolveChat(userId, id, input, columns);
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
    if (columns.receives_junk && !existing.receives_junk) {
      await client.query('UPDATE telegram_destinations SET receives_junk = false WHERE user_id = $1 AND receives_junk', [userId]);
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
    const rules = await client.query(
      `SELECT name FROM inbox_rules WHERE user_id = $1 AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(actions) = 'array' THEN actions ELSE '[]'::jsonb END) a
         WHERE a->>'type' = 'notify' AND lower(a->>'destinationId') = $2)
       ORDER BY priority, created_at`,
      [userId, id.toLowerCase()],
    );
    if (rules.rows.length) {
      throw Object.assign(new Error(`Telegram destination is used by inbox rules: ${rules.rows.map(r => r.name || '?').join(', ')}`), { status: 409 });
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
  try {
    await query(`UPDATE telegram_destinations SET
      failures = CASE WHEN $3::text IS NULL THEN 0 ELSE failures + 1 END,
      last_error = $3,
      enabled = CASE WHEN $3::text IS NOT NULL AND failures + 1 >= 5 THEN false ELSE enabled END
      WHERE id = $1 AND revision = $2 AND enabled = true`, [id, revision, error]);
  } catch (err) {
    console.warn(`Telegram delivery status for destination ${id} not saved:`, err.message);
  }
}

const chatFields = row => ({ chat_id: row.chat_id, ...(row.message_thread_id == null ? {} : { message_thread_id: Number(row.message_thread_id) }) });

async function sendParts({ row, token }, text, { parseMode, split = true, language, replyTo, urgent = false, check } = {}) {
  const parts = parseMode ? telegramParts(text, { split, language }) : [clip(text, TELEGRAM_TEXT_LIMIT)];
  const sent = [];
  for (const [i, part] of parts.entries()) {
    if (i > 0) await sleep(PART_GAP_MS);
    try {
      sent.push(await sendTelegram(token, {
        ...chatFields(row), text: part, ...(parseMode ? { parse_mode: parseMode } : {}), link_preview_options: { is_disabled: true },
        ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      }, { urgent, check }));
    } catch (err) {
      return { sent, error: err.message, ...(err.cancelled ? { cancelled: true } : {}) };
    }
  }
  return { sent };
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
// the time it is given still stores its body; the notification goes out without it.
async function fetchBody(row, ms) {
  const job = (async () => {
    const engine = getMailEngine();
    const account = (await query('SELECT * FROM email_accounts WHERE id = $1', [row.account_id])).rows[0];
    if (!account || engine.prefetchBodyVerdict(account) !== 'yes') return null;
    const body = await engine.fetchMessageBody(account, row.uid, row.folder, { background: true });
    await storeFetchedBody(row.id, body);
    return body;
  })();
  const { value, error } = await settleWithin(job, ms);
  if (error) {
    console.warn(`Telegram notification body fetch for message ${row.id} failed:`, error.message);
    return null;
  }
  return value;
}

async function messageContent(message, row, fetchMs) {
  if (row?.body_text || row?.body_html) return { text: bodyText({ text: row.body_text, html: row.body_html }), snippet: row.snippet };
  const fetched = fetchMs > 0 && row?.uid && row.folder ? await fetchBody(row, fetchMs) : null;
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
  const { value, error } = await settleWithin(loadAiConfig(), LIMITS_TIMEOUT_MS);
  if (error) console.warn('Telegram AI analysis limits unavailable, using the defaults:', error.message);
  return value?.autoSummary || AUTO_SUMMARY_DEFAULTS;
}

// The whole job, access check and provider setup included, has to finish within the time limit.
async function withinLimit(userId, kind, ms, run) {
  const controller = new AbortController();
  const message = `AI ${kind} timed out after ${Math.round(ms / 1000)} s`;
  const { value, error } = await settleWithin(run(controller.signal), ms);
  if (error) {
    controller.abort(new Error(message));
    const reason = error.message === 'timed out' ? message : error.message || 'AI request failed';
    console.warn(`Telegram AI ${kind} failed for user ${userId}: ${reason}`);
    return { error: reason };
  }
  return value;
}

const aiPrompt = (language, content) => [{ role: 'system', content: aiLanguageInstruction(language) }, { role: 'user', content }];

function lineSummary(userId, language, mode, { subject, from, content }) {
  return withinLimit(userId, 'summary', LINE_SUMMARY_TIMEOUT_MS, async signal => {
    if (!await summariesAllowed(userId)) {
      if (mode === 'on') throw new Error('AI is not available to this user');
      return null;
    }
    const { text } = await completeTextLimited(aiPrompt(language, buildSummaryPrompt({ subject, from, content, maxLen: SUMMARY_MAX_LEN })),
      { maxTokens: SUMMARY_MAX_LEN, signal });
    const summary = sanitizeSummaryLine(text, SUMMARY_MAX_LEN);
    if (!summary) throw new Error('The AI returned no text');
    return { summary };
  });
}

async function actionAnalysis(userId, language, mode, action, { subject, from, content }) {
  const limits = await autoSummaryLimits();
  return withinLimit(userId, 'analysis', limits.timeoutSeconds * 1000, async signal => {
    if (!await summariesAllowed(userId)) {
      if (mode === 'on') throw new Error('AI is not available to this user');
      return null;
    }
    const prompt = `${action.prompt}\n\nFrom: ${from || '(unknown)'}\nSubject: ${String(subject || '').slice(0, 200)}\n\n${content.slice(0, AI_ACTION_CONTENT_MAX)}`;
    const { text, truncated } = await completeTextLimited(aiPrompt(language, prompt), { maxTokens: limits.maxTokens, signal });
    const cleaned = cleanAiText(text);
    if (!cleaned) throw new Error('The AI returned no text');
    return { title: action.label, text: cleaned, truncated };
  });
}

const usable = row => !!(row?.enabled && row.bot_token && row.chat_id);
const chatKey = row => `${String(row.chat_id).toLowerCase()}|${row.message_thread_id ?? ''}`;

const aiMode = route => (route.ai === 'on' || route.ai === 'off' ? route.ai : 'global');

// Each message goes once to every chat or topic its notify rules name, a rule without one meaning
// the default destination; mail no rule routed goes to the default. A destination a rule names that
// no longer exists is skipped, never replaced by the default. Where two rules send a message
// to the same chat and topic, the first rule's settings apply.
function plan(userId, destinations, alertMessages, routes) {
  const targets = new Map();
  const target = row => {
    if (!usable(row)) return null;
    if (!targets.has(row.id)) {
      try {
        targets.set(row.id, ready(row));
      } catch (err) {
        console.warn(`Telegram destination ${row.id} skipped for user ${userId}: ${err.message}`);
        targets.set(row.id, null);
      }
    }
    return targets.get(row.id);
  };
  const byId = new Map(destinations.map(d => [String(d.id).toLowerCase(), d]));
  const fallback = destinations.find(d => d.is_default);
  const plans = new Map();
  const chats = alertMessages.map(() => new Set());
  alertMessages.forEach((message, index) => {
    for (const route of routes[index]?.length ? routes[index] : [{}]) {
      const row = route.destinationId ? byId.get(String(route.destinationId).toLowerCase()) : fallback;
      if (route.destinationId && !row) {
        console.warn(`Telegram destination ${route.destinationId} named by a notify rule no longer exists; skipping it`);
        continue;
      }
      const ok = row && target(row);
      if (!ok || chats[index].has(chatKey(row))) continue;
      chats[index].add(chatKey(row));
      if (!plans.has(row.id)) plans.set(row.id, { target: ok, items: [] });
      plans.get(row.id).items.push({ index, route });
    }
  });
  const codeRow = destinations.find(d => d.receives_codes);
  return { plans, chats, codeTarget: codeRow ? target(codeRow) : null };
}

// Checked again right before each queued send or retry, since a message can wait long behind a 429.
function stillCurrent(userId, row) {
  return async () => {
    let fresh;
    try {
      fresh = (await query('SELECT * FROM telegram_destinations WHERE id = $1 AND user_id = $2', [row.id, userId])).rows[0];
    } catch (err) {
      console.warn(`Telegram destination ${row.id} could not be checked before sending: ${err.message}`);
      return true;
    }
    const current = !!fresh?.enabled && chatKey(fresh) === chatKey(row);
    if (!current) console.warn(`Telegram message to destination ${row.id} dropped: it was disabled, deleted or moved to another chat`);
    return current;
  };
}

async function currentDestination(userId, row) {
  const fresh = (await query('SELECT * FROM telegram_destinations WHERE id = $1 AND user_id = $2', [row.id, userId])).rows[0];
  if (!fresh?.enabled || chatKey(fresh) !== chatKey(row)) return null;
  return ready(fresh);
}

// What already went out from Junk, and which codes already reached the code destination, by
// account and Message-ID. Mail MailFlow judged spam and then moved to Junk turns up from both
// sources, and a code in Inbox mail judged spam turns up from the Inbox and from Junk; each goes
// out once. Mail without a Message-ID is never matched up, so it is never held back.
const ANNOUNCED_TTL_MS = 24 * 60 * 60 * 1000;
const ANNOUNCED_MAX = 5000;
const announced = new Map();

function firstAnnouncement(kind, userId, message) {
  const messageId = String(message?.messageId || '').trim().toLowerCase();
  if (!message?.accountId || !messageId) return true;
  const key = `${kind}|${userId}|${message.accountId}|${messageId}`;
  const now = Date.now();
  if ((announced.get(key) || 0) > now) return false;
  announced.delete(key);
  announced.set(key, now + ANNOUNCED_TTL_MS);
  for (const [old, until] of announced) {
    if (announced.size <= ANNOUNCED_MAX && until > now) break;
    announced.delete(old);
  }
  return true;
}

export function clearTelegramAnnouncements() {
  announced.clear();
}

const SPAM_VERDICT_WAIT_MS = 5000;

// With a junk destination, Inbox mail MailFlow judges spam goes there (notifyTelegramJunk) and
// not out as ordinary mail, its code included. A verdict not stored within the wait counts as
// not spam, so mail is never held back on a classifier that is slow or failing.
async function withoutSpam(userId, destinations, alertMessages, routes, spamVerdicts) {
  const pending = alertMessages.map(m => spamVerdicts?.get(m.id));
  if (!pending.some(Boolean) || !usable(destinations.find(d => d.receives_junk))) return { alertMessages, routes };
  const { value: verdicts, error } = await settleWithin(Promise.all(pending), SPAM_VERDICT_WAIT_MS);
  if (error) {
    console.warn(`Telegram notification for user ${userId} sent without waiting longer for the spam verdict: ${error.message}`);
    return { alertMessages, routes };
  }
  const keep = verdicts.map(v => v !== 'spam');
  return { alertMessages: alertMessages.filter((_, i) => keep[i]), routes: alertMessages.map((_, i) => routes[i]).filter((_, i) => keep[i]) };
}

// alertMessages are the arrivals that already passed the inbox rules' notification settings, the
// same set Web Push and the webhook announce; routes[i] are the notify rule settings that matched
// alertMessages[i], in rule order. Every message goes out on its own: the notification first, from
// what is stored and whatever part of the body arrives in time, and AI results after it.
export async function notifyTelegram({ userId, accountName, alertMessages: arrivals, routes: arrivalRoutes = [], spamVerdicts }) {
  const started = Date.now();
  const deadline = started + DELIVERY_BUDGET_MS;
  const destinations = await userDestinations(userId);
  const { alertMessages, routes } = await withoutSpam(userId, destinations, arrivals, arrivalRoutes, spamVerdicts);
  if (!alertMessages.length) return { skipped: 'spam' };
  const { plans, chats, codeTarget } = plan(userId, destinations, alertMessages, routes);
  if (!plans.size && !codeTarget) return { skipped: 'disabled' };
  const language = destinations[0].language || 'en';
  const aiActions = Array.isArray(destinations[0].ai_actions) ? destinations[0].ai_actions : [];
  const rows = await storedRows(alertMessages.map(m => m.id).filter(Boolean));
  const senders = alertMessages.map(m => m.fromName && m.fromEmail ? `${m.fromName} <${m.fromEmail}>` : m.fromName || m.fromEmail || '');

  const fetchFrom = Math.max(0, alertMessages.length - BODY_FETCH_LIMIT);
  const contents = new Map();
  const contentOf = index => {
    if (!contents.has(index)) {
      const fetchMs = index >= fetchFrom ? Math.min(BODY_FETCH_TIMEOUT_MS, deadline - MINIMAL_MESSAGE_MARGIN_MS - Date.now()) : 0;
      contents.set(index, messageContent(alertMessages[index], rows.get(alertMessages[index].id), fetchMs).then(content => ({
        ...content,
        code: extractVerificationCode(`${alertMessages[index].subject || ''}\n${content.text || content.snippet}`),
      })));
    }
    return contents.get(index);
  };

  const aiResults = new Map();
  const once = (key, run) => {
    if (!aiResults.has(key)) aiResults.set(key, run());
    return aiResults.get(key);
  };

  const followUp = async (target, item, content, fields, sent) => {
    const mode = aiMode(item.route);
    const text = content.text || content.snippet;
    if (mode === 'off' || !text) return {};
    const input = { subject: alertMessages[item.index].subject, from: senders[item.index], content: text };
    let action = null;
    if (item.route.aiActionId) {
      action = aiActions.find(a => a?.id === item.route.aiActionId && a.prompt) || null;
      if (!action) console.warn(`Telegram notify rule uses AI action ${item.route.aiActionId}, which no longer exists; sending a one-line summary`);
    }
    if (!action) {
      const outcome = await once(`line|${item.index}|${mode}`, () => lineSummary(userId, language, mode, input));
      if (!outcome?.summary) return {};
      const parts = telegramParts(telegramMessage({ ...fields, summary: outcome.summary }), { split: target.row.split_long, language });
      if (sent.length !== 1 || parts.length !== 1) {
        console.warn(`Telegram summary for message ${alertMessages[item.index].id} not added: the notification went out in parts`);
        return {};
      }
      try {
        await sendTelegram(target.token, { chat_id: target.row.chat_id, message_id: sent[0].message_id, text: parts[0], parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
          { method: 'editMessageText', check: stillCurrent(userId, target.row) });
        return { edited: true };
      } catch (err) {
        console.warn(`Telegram summary for message ${alertMessages[item.index].id} not added: ${err.message}`);
        return {};
      }
    }
    const analysis = await once(`analysis|${item.index}|${mode}|${action.id}`, () => actionAnalysis(userId, language, mode, action, input));
    if (!analysis) return {};
    let current;
    try {
      current = await currentDestination(userId, target.row);
    } catch (err) {
      console.warn(`Telegram AI analysis for message ${alertMessages[item.index].id} not sent: ${err.message}`);
      return {};
    }
    if (!current) {
      console.warn(`Telegram AI analysis for message ${alertMessages[item.index].id} not sent: destination ${target.row.id} was disabled, deleted or moved`);
      return {};
    }
    const reply = await sendParts(current, analysisMessage({ ...analysis, language }), { parseMode: 'HTML', split: current.row.split_long, language, replyTo: sent[0].message_id, check: stillCurrent(userId, current.row) });
    if (reply.error) console.warn(`Telegram AI analysis to destination ${target.row.id} failed for user ${userId}: ${reply.error}`);
    return { replies: reply.sent, ...(reply.error ? { replyError: reply.error } : {}) };
  };

  const deliverOne = async (target, item, { aiFollowUp = true } = {}) => {
    const { row } = target;
    const message = alertMessages[item.index];
    const content = await contentOf(item.index);
    const fields = {
      label: item.route.label, account: accountName, sender: senders[item.index], subject: message.subject,
      excerpt: content.snippet || content.text, excerptLength: row.excerpt_length, code: content.code,
    };
    const { sent, error, cancelled } = await sendParts(target, telegramMessage(fields),
      { parseMode: 'HTML', split: row.split_long, language, urgent: !!content.code, check: stillCurrent(userId, row) });
    const elapsed = Date.now() - started;
    if (error) console.warn(`Telegram notification for message ${message.id} to destination ${row.id} failed for user ${userId} after ${elapsed} ms: ${error}`);
    else console.info(`Telegram notification for message ${message.id} reached destination ${row.id} after ${elapsed} ms`);
    const recorded = cancelled ? null : recordDelivery(row.id, row.revision, error || null);
    const result = { destinationId: row.id, messageId: message.id, sent, ...(error ? { error } : {}) };
    const ai = sent.length && aiFollowUp ? await followUp(target, item, content, fields, sent) : {};
    await recorded;
    return { ...result, ...ai };
  };

  // Above a destination's message limit, mail without a code that is not among the latest is
  // counted in one message instead; mail with a code always goes out on its own.
  const deliverDestination = async ({ target, items }) => {
    const limit = target.row.batch_limit;
    const latest = items.slice(-limit);
    const older = items.slice(0, Math.max(0, items.length - limit));
    const sends = latest.map(item => deliverOne(target, item));
    sends.push(...older.map(async item => ((await contentOf(item.index)).code ? deliverOne(target, item) : null)));
    sends.push((async () => {
      const contents = await Promise.all(items.map(item => contentOf(item.index)));
      if (!older.some(item => !contents[items.indexOf(item)].code)) return null;
      const total = contents.filter(c => !c.code).length;
      const count = await sendParts(target, `📥 ${escapeHtml(webhookText(language, { account: flat(accountName || 'MailFlow', 200), count: total }).title)}`,
        { parseMode: 'HTML', language, check: stillCurrent(userId, target.row) });
      if (count.error) console.warn(`Telegram message count to destination ${target.row.id} failed for user ${userId}: ${count.error}`);
      return { destinationId: target.row.id, count: total, sent: count.sent, ...(count.error ? { error: count.error } : {}) };
    })());
    return (await Promise.all(sends)).filter(Boolean);
  };

  const codeDeliveries = codeTarget ? alertMessages.map(async (_, index) => {
    if (!(await contentOf(index)).code) return null;
    const first = firstAnnouncement('code', userId, alertMessages[index]);
    if (chats[index].has(chatKey(codeTarget.row)) || !first) return null;
    return deliverOne(codeTarget, { index, route: { ai: 'off' } }, { aiFollowUp: false });
  }) : [];
  const results = await Promise.all([...codeDeliveries, ...[...plans.values()].map(deliverDestination)]);
  return { deliveries: results.flat().filter(Boolean) };
}

const JUNK_EXCERPT_MAX = 300;

// Mail that reached Junk (source 'folder') or that MailFlow judged spam (source 'verdict'), sent
// to the destination chosen for it, without AI: the source, sender, subject and a short excerpt.
// A code found in it also goes to the code destination, first in that bot's queue. With no junk
// destination nothing is sent, not even the code.
export async function notifyTelegramJunk({ userId, accountName, source, messages }) {
  const started = Date.now();
  const deadline = started + DELIVERY_BUDGET_MS;
  const destinations = await userDestinations(userId);
  const target = row => {
    if (!usable(row)) return null;
    try {
      return ready(row);
    } catch (err) {
      console.warn(`Telegram destination ${row.id} skipped for user ${userId}: ${err.message}`);
      return null;
    }
  };
  const junkTarget = target(destinations.find(d => d.receives_junk));
  if (!junkTarget) return { skipped: 'disabled' };
  const codeRow = destinations.find(d => d.receives_codes);
  const codeTarget = codeRow && chatKey(codeRow) !== chatKey(junkTarget.row) ? target(codeRow) : null;
  const fresh = messages.filter(m => firstAnnouncement('junk', userId, m));
  if (!fresh.length) return { skipped: 'duplicate' };

  const language = destinations[0].language || 'en';
  const text = localeText(language);
  const label = source === 'verdict' ? text.junkVerdict : text.junkFolder.replace('{account}', flat(accountName || 'MailFlow', 40));
  const codeLabel = source === 'verdict' ? text.junkVerdict : text.fromJunk;
  const rows = await storedRows(fresh.map(m => m.id).filter(Boolean));
  const fetchFrom = Math.max(0, fresh.length - BODY_FETCH_LIMIT);
  const contents = fresh.map((message, index) => {
    const fetchMs = index >= fetchFrom ? Math.min(BODY_FETCH_TIMEOUT_MS, deadline - MINIMAL_MESSAGE_MARGIN_MS - Date.now()) : 0;
    return messageContent(message, rows.get(message.id), fetchMs).then(content => ({
      ...content, code: extractVerificationCode(`${message.subject || ''}\n${content.text || content.snippet}`),
    }));
  });

  const deliver = async ({ row, token }, message, content, fieldLabel) => {
    const sender = message.fromName && message.fromEmail ? `${message.fromName} <${message.fromEmail}>` : message.fromName || message.fromEmail || '';
    const { sent, error, cancelled } = await sendParts({ row, token }, telegramMessage({
      label: fieldLabel, account: accountName, sender, subject: message.subject,
      excerpt: content.snippet || content.text, excerptLength: Math.min(row.excerpt_length, JUNK_EXCERPT_MAX), code: content.code,
    }), { parseMode: 'HTML', split: row.split_long, language, urgent: !!content.code, check: stillCurrent(userId, row) });
    if (error) console.warn(`Telegram junk notification for message ${message.id} to destination ${row.id} failed for user ${userId} after ${Date.now() - started} ms: ${error}`);
    else console.info(`Telegram junk notification for message ${message.id} reached destination ${row.id} after ${Date.now() - started} ms`);
    if (!cancelled) await recordDelivery(row.id, row.revision, error || null);
    return { destinationId: row.id, messageId: message.id, sent, ...(error ? { error } : {}) };
  };

  // As for new mail: above the destination's message limit, older mail without a code is counted.
  const limit = junkTarget.row.batch_limit;
  const results = await Promise.all(fresh.map(async (message, index) => {
    const content = await contents[index];
    const out = [];
    const firstCode = !!content.code && firstAnnouncement('code', userId, message);
    if (index >= fresh.length - limit || content.code) out.push(deliver(junkTarget, message, content, label));
    if (firstCode && codeTarget) out.push(deliver(codeTarget, message, content, codeLabel));
    return Promise.all(out);
  }));
  const deliveries = results.flat();
  const counted = (await Promise.all(contents)).filter((c, index) => !c.code && index < fresh.length - limit).length;
  if (counted) {
    const count = await sendParts(junkTarget, `🗑 ${escapeHtml(webhookText(language, { account: flat(label, 200), count: counted }).title)}`,
      { parseMode: 'HTML', language, check: stillCurrent(userId, junkTarget.row) });
    if (count.error) console.warn(`Telegram junk count to destination ${junkTarget.row.id} failed for user ${userId}: ${count.error}`);
    deliveries.push({ destinationId: junkTarget.row.id, count: counted, sent: count.sent, ...(count.error ? { error: count.error } : {}) });
  }
  return { deliveries };
}

// Plain text, no parse mode, so callers never need to escape anything. Without a destination id it
// goes to the default destination.
export async function sendTelegramAlert(userId, text, destinationId) {
  const destinations = await userDestinations(userId);
  const row = destinationId ? destinations.find(d => d.id === destinationId) : destinations.find(d => d.is_default);
  if (destinationId && !row) throw notFound();
  const target = ready(row);
  if (!target) return { skipped: 'disabled' };
  const { sent, error } = await sendParts(target, text);
  if (error) console.warn(`Telegram alert to destination ${row.id} failed for user ${userId}: ${error}`);
  await recordDelivery(row.id, row.revision, error || null);
  return error ? { id: row.id, error, sent } : { id: row.id, sent };
}

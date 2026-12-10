import { query } from './db.js';
import { encrypt, decrypt, isEncrypted } from './encryption.js';
import { completeText } from './aiProvider.js';
import { aiFeatureEnabled, getUserAiAccess } from './aiAccess.js';
import { buildSummaryPrompt, sanitizeSummaryLine } from './summarize.js';
import { aiLanguageInstruction } from './aiLanguage.js';
import { webhookText } from './webhookText.js';
import { storeFetchedBody } from './messageBodyStore.js';
import { snippetFromBody } from './messageParser.js';
import { composeHtmlToText } from './emailSanitizer.js';
import { getMailEngine } from '../plugins/mailEngine.js';

export const TELEGRAM_TEXT_LIMIT = 4096;
const MAX_MESSAGES_PER_SYNC = 5;
const SUMMARY_MAX_LEN = 200;
const MAX_ATTEMPTS = 3;
const BODY_FETCH_TIMEOUT_MS = 8000;
const SUMMARY_TIMEOUT_MS = 10_000;
const DELIVERY_BUDGET_MS = 30_000;
const bad = message => Object.assign(new Error(message), { status: 400 });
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

export function telegramMessage({ account, sender, subject, excerpt, code, summary }) {
  const lines = [`📥 <b>${escapeHtml(flat(account || 'MailFlow', 200))}</b>`];
  if (sender) lines.push(`👤 ${escapeHtml(flat(sender, 320))}`);
  lines.push(`✉️ <b>${escapeHtml(flat(subject || '(no subject)', 400))}</b>`);
  if (code) lines.push(`🔑 <code>${escapeHtml(code)}</code>`);
  if (summary) lines.push(`🤖 <i>${escapeHtml(flat(summary, 300))}</i>`);
  if (excerpt) lines.push('', `<blockquote>${escapeHtml(flat(excerpt, 1500))}</blockquote>`);
  return lines.join('\n');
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

export function publicTelegram(row) {
  return { enabled: row?.enabled ?? false, tokenConfigured: !!row?.bot_token, chatId: row?.chat_id || '',
    failures: row?.failures ?? 0, lastError: row?.last_error || null };
}

export async function getTelegram(userId) {
  const { rows } = await query('SELECT * FROM notification_telegram WHERE user_id = $1', [userId]);
  return publicTelegram(rows[0]);
}

export async function removeTelegram(userId) {
  await query('DELETE FROM notification_telegram WHERE user_id = $1', [userId]);
}

export async function saveTelegram(userId, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('Invalid Telegram settings');
  for (const key of Object.keys(input)) if (!['enabled', 'token', 'chatId'].includes(key)) throw bad('Unknown Telegram setting');
  if (own(input, 'enabled') && typeof input.enabled !== 'boolean') throw bad('Invalid Telegram settings');
  if (own(input, 'token') && (typeof input.token !== 'string' || !/^\d{1,20}:[A-Za-z0-9_-]{20,100}$/.test(input.token))) throw bad('Invalid Telegram bot token');
  if (own(input, 'chatId') && (typeof input.chatId !== 'string' || !/^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/.test(input.chatId))) throw bad('Invalid Telegram chat ID');
  let token = null;
  if (own(input, 'token')) {
    token = encrypt(input.token);
    if (!isEncrypted(token)) throw new Error('Credential encryption unavailable');
  }
  const existing = (await query('SELECT * FROM notification_telegram WHERE user_id = $1', [userId])).rows[0];
  if (input.enabled && !(token || existing?.bot_token)) throw bad('Configure a bot token before enabling Telegram');
  if (input.enabled && !(input.chatId || existing?.chat_id)) throw bad('Configure a chat ID before enabling Telegram');
  const result = await query(`INSERT INTO notification_telegram (user_id, enabled, bot_token, chat_id)
    VALUES ($1, COALESCE($2,false), $3, $4)
    ON CONFLICT (user_id) DO UPDATE SET
      enabled = COALESCE($2, notification_telegram.enabled),
      bot_token = COALESCE($3, notification_telegram.bot_token),
      chat_id = COALESCE($4, notification_telegram.chat_id),
      failures = CASE WHEN $2 = true THEN 0 ELSE notification_telegram.failures END,
      last_error = CASE WHEN $2 = true THEN NULL ELSE notification_telegram.last_error END,
      revision = gen_random_uuid()
    RETURNING *`, [userId, input.enabled ?? null, token, input.chatId ?? null]);
  return publicTelegram(result.rows[0]);
}

async function destination(userId) {
  const { rows } = await query(`SELECT t.*, u.preferences->>'language' AS language
    FROM notification_telegram t JOIN users u ON u.id = t.user_id WHERE t.user_id = $1`, [userId]);
  const row = rows[0];
  if (!row?.enabled || !row.bot_token || !row.chat_id) return null;
  const token = decrypt(row.bot_token);
  if (!token) throw new Error('Invalid stored credential');
  return { row, token };
}

// Revision guards keep an old in-flight delivery from disabling a newly saved destination.
async function recordDelivery(userId, revision, error) {
  await query(`UPDATE notification_telegram SET
    failures = CASE WHEN $3::text IS NULL THEN 0 ELSE failures + 1 END,
    last_error = $3,
    enabled = CASE WHEN $3::text IS NOT NULL AND failures + 1 >= 5 THEN false ELSE enabled END
    WHERE user_id = $1 AND revision = $2 AND enabled = true`, [userId, revision, error]);
}

async function deliver(userId, { row, token }, texts, parseMode, deadline = Date.now() + DELIVERY_BUDGET_MS) {
  let error = null;
  const sent = [];
  for (const text of texts) {
    try {
      sent.push(await sendTelegram(token, { chat_id: row.chat_id, text, ...(parseMode ? { parse_mode: parseMode } : {}), link_preview_options: { is_disabled: true } }, deadline));
    } catch (err) {
      error = err.message;
      console.warn(`Telegram notification failed for user ${userId}: ${error}`);
      break;
    }
  }
  await recordDelivery(userId, row.revision, error);
  return error ? { error, sent } : { sent };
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

async function aiSummary(userId, language, { subject, from, content }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('AI summary timed out')), SUMMARY_TIMEOUT_MS);
  try {
    const response = await completeText(
      [
        { role: 'system', content: aiLanguageInstruction(language) },
        { role: 'user', content: buildSummaryPrompt({ subject, from, content, maxLen: SUMMARY_MAX_LEN }) },
      ],
      { maxTokens: SUMMARY_MAX_LEN, signal: controller.signal },
    );
    return sanitizeSummaryLine(response, SUMMARY_MAX_LEN);
  } catch (err) {
    console.warn(`Telegram AI summary failed for user ${userId}:`, err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// alertMessages are the arrivals that already passed the inbox rules' notification
// settings, the same set Web Push and the webhook announce.
export async function notifyTelegram({ userId, accountName, alertMessages, alertCount }) {
  const deadline = Date.now() + DELIVERY_BUDGET_MS;
  const target = await destination(userId);
  if (!target) return { skipped: 'disabled' };
  const latest = alertMessages.slice(-MAX_MESSAGES_PER_SYNC);
  const rows = await storedRows(latest.map(m => m.id).filter(Boolean));
  const contents = await Promise.all(latest.map(m => messageContent(m, rows.get(m.id))));
  const summarize = contents.some(c => c.text || c.snippet) && await summariesAllowed(userId);
  const senders = latest.map(m => m.fromName && m.fromEmail ? `${m.fromName} <${m.fromEmail}>` : m.fromName || m.fromEmail || '');
  const summaries = await Promise.all(latest.map((m, i) => {
    const content = contents[i].text || contents[i].snippet;
    return summarize && content ? aiSummary(userId, target.row.language || 'en', { subject: m.subject, from: senders[i], content }) : null;
  }));
  const texts = [];
  if (alertCount > latest.length) {
    texts.push(`📥 ${escapeHtml(webhookText(target.row.language, { account: flat(accountName || 'MailFlow', 200), count: alertCount }).title)}`);
  }
  latest.forEach((message, i) => {
    const { text, snippet } = contents[i];
    texts.push(telegramMessage({
      account: accountName, sender: senders[i], subject: message.subject,
      excerpt: snippet || text, code: extractVerificationCode(`${message.subject || ''}\n${text || snippet}`),
      summary: summaries[i],
    }));
  });
  return deliver(userId, target, texts, 'HTML', deadline);
}

// Plain text, no parse mode, so callers never need to escape anything.
export async function sendTelegramAlert(userId, text) {
  const target = await destination(userId);
  if (!target) return { skipped: 'disabled' };
  return deliver(userId, target, [clip(text, TELEGRAM_TEXT_LIMIT)]);
}

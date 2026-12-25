import { query, withTransaction } from './db.js';
import { encrypt, decrypt, isEncrypted } from './encryption.js';
import { AUTO_SUMMARY_DEFAULTS, completeTextLimited, loadAiConfig } from './aiProvider.js';
import { aiFeatureEnabled, getUserAiAccess } from './aiAccess.js';
import { buildSummaryPrompt, sanitizeSummaryLine } from './summarize.js';
import { aiLanguageInstruction } from './aiLanguage.js';
import { webhookText } from './webhookText.js';
import { webhookLink } from './webhooks.js';
import { storeFetchedBody } from './messageBodyStore.js';
import { snippetFromBody } from './messageParser.js';
import { composeHtmlToText } from './emailSanitizer.js';
import { getMailEngine } from '../plugins/mailEngine.js';
import { markdownToTelegramHtml, telegramHtmlToPlain } from './telegramMarkdown.js';
import { telegramExcerpt } from './telegramExcerpt.js';
import { pageLink } from './telegramPageLink.js';

export const TELEGRAM_TEXT_LIMIT = 4096;
export const SPLIT_AT = 3500;
// The Bot API refuses a text over this many UTF-8 bytes before it reads any markup. A part is cut
// at SPLIT_BYTES, which leaves room for the part and continuation marks added around it.
export const TELEGRAM_TEXT_BYTES = 32768;
export const SPLIT_BYTES = TELEGRAM_TEXT_BYTES - 768;
export const PART_GAP_MS = 600;
const SUMMARY_MAX_LEN = 200;
// How much of a body the excerpt shows: what the stored snippet it replaces held. The destination's
// excerpt length can only lower it.
const EXCERPT_BODY_CHARS = 200;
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

// Only decides what AI may not see, so it errs towards yes: a miss hands a code to a provider, a
// false alarm costs a summary. Topic and the code shown stay with extractVerificationCode.
// A digit or a CJK character may touch a keyword, as in text taken from HTML; a Latin letter may not.
const MAYBE_KEYWORDS = new RegExp(`${CODE_KEYWORDS.source}|安全代码|安全代碼|\\bPIN\\b`.replace(/\\b(\w+)\\b/g, '(?<![A-Za-z])$1s?(?![A-Za-z])'), 'gi');
const MAYBE_CODE = /\p{Nd}(?:[ \p{Pd}\u2212]*\p{Nd}){3,}|(?=[A-Z]{0,3}\p{Nd})[A-Z\p{Nd}]{4}/gu;
const MAYBE_CODE_REACH = 200;

// As the AI may read it: a line summary closes up white space before it cuts, and a model reads
// full-width letters and sees past invisible characters. Not NFKC, which takes quadratic time over
// a run of combining marks.
const asRead = (value, max, gap) => String(value || '')
  .replace(/\p{M}+/gu, '')
  .replace(/\p{Cf}+/gu, gap)
  .replace(/\s+/g, ' ')
  .slice(0, max)
  .replace(/[\uff01-\uff5e]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

function keywordNearCode(text) {
  const keywords = [...text.matchAll(MAYBE_KEYWORDS)];
  let next = 0;
  return [...text.matchAll(MAYBE_CODE)].some(({ 0: code, index }) => {
    while (next < keywords.length && keywords[next].index + keywords[next][0].length < index - MAYBE_CODE_REACH) next++;
    return next < keywords.length && keywords[next].index <= index + code.length + MAYBE_CODE_REACH;
  });
}

// An invisible character may sit inside a keyword or stand where a space would, so both are read.
export function mayCarryCode(subject, body) {
  return ['', ' '].some(gap => keywordNearCode(`${asRead(subject, 200, gap)}\n${asRead(body, AI_ACTION_CONTENT_MAX, gap)}`));
}

const flat = (value, max) => clip(String(value ?? '').replace(/\s+/g, ' ').trim(), max);

const locales = {
  en: { openOriginal: 'Open original mail', unlisted: '…and {n} more not listed', continued: '(continued)', part: 'Part {n}', truncated: '(truncated)', analysisFailed: 'AI analysis failed: {reason}', junkFolder: '{account} Junk', junkVerdict: 'MailFlow marked as spam', fromJunk: 'From Junk', junkCodeWarning: 'From Junk: may be phishing. Check the sender before using it.', spamCodeWarning: 'Marked as spam: may be phishing. Check the sender before using it.' },
  zhCN: { openOriginal: '打开原邮件', unlisted: '…还有 {n} 封未列出', continued: '（未完待续）', part: '第 {n} 部分', truncated: '（已截断）', analysisFailed: 'AI 解读失败：{reason}', junkFolder: '{account} 垃圾箱', junkVerdict: 'MailFlow 判为垃圾', fromJunk: '来自垃圾箱', junkCodeWarning: '来自垃圾箱，可能是钓鱼，核对发件人后再用', spamCodeWarning: '被判为垃圾，可能是钓鱼，核对发件人后再用' },
  de: { openOriginal: 'Originalmail öffnen', unlisted: '…und {n} weitere nicht aufgeführt', continued: '(Fortsetzung folgt)', part: 'Teil {n}', truncated: '(gekürzt)', analysisFailed: 'KI-Auswertung fehlgeschlagen: {reason}', junkFolder: '{account} Spam-Ordner', junkVerdict: 'Von MailFlow als Spam erkannt', fromJunk: 'Aus dem Spam-Ordner', junkCodeWarning: 'Aus dem Spam-Ordner: möglicherweise Phishing. Prüfen Sie den Absender, bevor Sie ihn verwenden.', spamCodeWarning: 'Als Spam erkannt: möglicherweise Phishing. Prüfen Sie den Absender, bevor Sie ihn verwenden.' },
  fr: { openOriginal: 'Ouvrir l’e-mail d’origine', unlisted: '…et {n} autres non affichés', continued: '(à suivre)', part: 'Partie {n}', truncated: '(tronqué)', analysisFailed: 'Échec de l’analyse IA : {reason}', junkFolder: 'Indésirables {account}', junkVerdict: 'Classé comme spam par MailFlow', fromJunk: 'Depuis les indésirables', junkCodeWarning: 'Depuis les indésirables : peut-être de l’hameçonnage. Vérifiez l’expéditeur avant de l’utiliser.', spamCodeWarning: 'Classé comme spam : peut-être de l’hameçonnage. Vérifiez l’expéditeur avant de l’utiliser.' },
  es: { openOriginal: 'Abrir el correo original', unlisted: '…y {n} más sin listar', continued: '(continúa)', part: 'Parte {n}', truncated: '(truncado)', analysisFailed: 'Falló el análisis de IA: {reason}', junkFolder: 'Correo no deseado de {account}', junkVerdict: 'MailFlow lo marcó como spam', fromJunk: 'Del correo no deseado', junkCodeWarning: 'Del correo no deseado: puede ser phishing. Comprueba el remitente antes de usarlo.', spamCodeWarning: 'Marcado como spam: puede ser phishing. Comprueba el remitente antes de usarlo.' },
  it: { openOriginal: 'Apri l’email originale', unlisted: '…e altri {n} non elencati', continued: '(continua)', part: 'Parte {n}', truncated: '(troncato)', analysisFailed: 'Analisi IA non riuscita: {reason}', junkFolder: 'Posta indesiderata {account}', junkVerdict: 'Segnato come spam da MailFlow', fromJunk: 'Dalla posta indesiderata', junkCodeWarning: 'Dalla posta indesiderata: potrebbe essere phishing. Controlla il mittente prima di usarlo.', spamCodeWarning: 'Segnato come spam: potrebbe essere phishing. Controlla il mittente prima di usarlo.' },
  ru: { openOriginal: 'Открыть исходное письмо', unlisted: '…и ещё не показано: {n}', continued: '(продолжение следует)', part: 'Часть {n}', truncated: '(обрезано)', analysisFailed: 'Не удалось выполнить разбор ИИ: {reason}', junkFolder: 'Спам {account}', junkVerdict: 'MailFlow счёл это спамом', fromJunk: 'Из папки «Спам»', junkCodeWarning: 'Из папки «Спам»: возможно, фишинг. Проверьте отправителя, прежде чем использовать код.', spamCodeWarning: 'Признано спамом: возможно, фишинг. Проверьте отправителя, прежде чем использовать код.' },
  pl: { openOriginal: 'Otwórz oryginalną wiadomość', unlisted: '…oraz niewymienione: {n}', continued: '(ciąg dalszy nastąpi)', part: 'Część {n}', truncated: '(obcięto)', analysisFailed: 'Analiza AI nie powiodła się: {reason}', junkFolder: 'Spam {account}', junkVerdict: 'MailFlow uznał to za spam', fromJunk: 'Z folderu Spam', junkCodeWarning: 'Z folderu Spam: może to być phishing. Sprawdź nadawcę przed użyciem.', spamCodeWarning: 'Uznane za spam: może to być phishing. Sprawdź nadawcę przed użyciem.' },
  cs: { openOriginal: 'Otevřít původní zprávu', unlisted: '…a další neuvedené: {n}', continued: '(pokračování příště)', part: 'Část {n}', truncated: '(zkráceno)', analysisFailed: 'Rozbor AI selhal: {reason}', junkFolder: 'Nevyžádaná pošta {account}', junkVerdict: 'MailFlow to označil jako spam', fromJunk: 'Z nevyžádané pošty', junkCodeWarning: 'Z nevyžádané pošty: může jít o phishing. Před použitím ověřte odesílatele.', spamCodeWarning: 'Označeno jako spam: může jít o phishing. Před použitím ověřte odesílatele.' },
  ptBR: { openOriginal: 'Abrir o e-mail original', unlisted: '…e mais {n} não listadas', continued: '(continua)', part: 'Parte {n}', truncated: '(truncado)', analysisFailed: 'Falha na análise de IA: {reason}', junkFolder: 'Lixo eletrônico de {account}', junkVerdict: 'O MailFlow marcou como spam', fromJunk: 'Do lixo eletrônico', junkCodeWarning: 'Do lixo eletrônico: pode ser phishing. Confira o remetente antes de usar.', spamCodeWarning: 'Marcado como spam: pode ser phishing. Confira o remetente antes de usar.' },
  ko: { openOriginal: '원본 메일 열기', unlisted: '…그 밖에 {n}개는 표시되지 않음', continued: '(계속)', part: '{n}부', truncated: '(잘림)', analysisFailed: 'AI 분석 실패: {reason}', junkFolder: '{account} 스팸함', junkVerdict: 'MailFlow가 스팸으로 판단', fromJunk: '스팸함에서', junkCodeWarning: '스팸함에서 온 메일: 피싱일 수 있습니다. 사용하기 전에 보낸 사람을 확인하세요.', spamCodeWarning: '스팸으로 판단된 메일: 피싱일 수 있습니다. 사용하기 전에 보낸 사람을 확인하세요.' },
};
const localeText = language => locales[Object.hasOwn(locales, language) ? language : 'en'];

export function cleanAiText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// excerptHtml is an excerpt already made into Telegram HTML (see telegramExcerpt.js); it replaces excerpt.
export function telegramMessage({ label, account, sender, subject, link, original, language, excerpt, excerptHtml, excerptLength = 1500, code, warning, summary }) {
  const lines = [];
  if (label) lines.push(`🏷 <b>${escapeHtml(flat(label, 60))}</b>`);
  lines.push(`📥 <b>${escapeHtml(flat(account || 'MailFlow', 200))}</b>`);
  if (sender) lines.push(`👤 ${escapeHtml(flat(sender, 320))}`);
  const title = `<b>${escapeHtml(flat(subject || '(no subject)', 400))}</b>`;
  lines.push(`✉️ ${link ? `<a href="${escapeHtml(link)}">${title}</a>` : title}`);
  if (code) lines.push(`🔑 <code>${escapeHtml(code)}</code>`);
  if (code && warning) lines.push(`⚠️ ${escapeHtml(flat(warning, 200))}`);
  if (original) lines.push(`🔗 <a href="${escapeHtml(original)}">${escapeHtml(localeText(language).openOriginal)}</a>`);
  if (summary) lines.push(`🤖 <i>${escapeHtml(flat(summary, 300))}</i>`);
  if (excerptHtml) lines.push('', `<blockquote>${excerptHtml}</blockquote>`);
  else if (excerpt && excerptLength > 0) lines.push('', `<blockquote>${escapeHtml(flat(excerpt, excerptLength))}</blockquote>`);
  return lines.join('\n');
}

export function analysisMessage({ title, text, truncated, error, language }) {
  if (error) return `🤖 ⚠️ <i>${escapeHtml(localeText(language).analysisFailed.replace('{reason}', flat(error, 300)))}</i>`;
  return `🤖 <b>${escapeHtml(flat(title, 60))}</b>\n${markdownToTelegramHtml(text)}${truncated ? `\n<i>${escapeHtml(localeText(language).truncated)}</i>` : ''}`;
}

const HTML_TOKEN = /<(\/?)([a-z][a-z0-9-]*)[^>]*>|&#?[a-z0-9]+;|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S]/gi;
// What Telegram counts against its limit is the text it shows once the markup is parsed: a tag
// counts nothing and an entity one character (two for a character outside the BMP).
const shownLength = (token, name) => {
  if (name) return 0;
  const numeric = /^&#(x[0-9a-f]+|\d+);$/i.exec(token);
  if (numeric) {
    const code = numeric[1][0].toLowerCase() === 'x' ? parseInt(numeric[1].slice(1), 16) : Number(numeric[1]);
    return code > 0xFFFF ? 2 : 1;
  }
  return token.startsWith('&') && token.length > 1 ? 1 : token.length;
};
export function visibleLength(html) {
  let length = 0;
  for (const [token, , name] of String(html).matchAll(HTML_TOKEN)) length += shownLength(token, name);
  return length;
}
const closeTags = tags => tags.map(t => `</${t.name}>`).reverse().join('');
const openTags = tags => tags.map(t => t.tag).join('');

// Cuts at the last line break that fits, or anywhere between tokens when a single line is too
// long, and closes the tags open at the cut and reopens them in the next piece, so each piece is
// well-formed on its own. A piece shows at most max characters (see shownLength; the markup does
// not count) and is at most maxBytes of source, the tags that close and reopen it included; a tag
// or an entity is never cut.
export function splitTelegramHtml(html, max = SPLIT_AT, maxBytes = SPLIT_BYTES) {
  const pieces = [];
  let stack = [];
  let current = '';
  let prefix = 0;
  let shown = 0;
  let bytes = 0;
  let cut = null;
  const flush = (at, tags, shownAtCut) => {
    pieces.push(current.slice(0, at).replace(/\n+$/, '') + closeTags(tags));
    const rest = current.slice(at).replace(/^\n+/, '');
    current = openTags(tags) + rest;
    prefix = openTags(tags).length;
    shown -= shownAtCut;
    bytes = Buffer.byteLength(current);
    cut = null;
  };
  for (const match of String(html).matchAll(HTML_TOKEN)) {
    const [token, closing, name] = match;
    let next = stack;
    if (name) next = closing ? stack.slice(0, -1) : [...stack, { name: name.toLowerCase(), tag: token }];
    const add = shownLength(token, name);
    const tokenBytes = Buffer.byteLength(token);
    const over = () => shown + add > max || bytes + tokenBytes + Buffer.byteLength(closeTags(next)) > maxBytes;
    if (over()) {
      if (cut && cut.at > prefix) flush(cut.at, cut.tags, cut.shown);
      if (over() && current.length > prefix) flush(current.length, stack, shown);
    }
    current += token;
    shown += add;
    bytes += tokenBytes;
    stack = next;
    if (token === '\n') cut = { at: current.length, tags: stack, shown };
  }
  if (current.length > prefix || !pieces.length) pieces.push(current + closeTags(stack));
  return pieces;
}

export function telegramParts(html, { split = true, language } = {}) {
  if (!split) {
    const [first, ...rest] = splitTelegramHtml(html, TELEGRAM_TEXT_LIMIT - 2, TELEGRAM_TEXT_BYTES - 16);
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

// MailFlow's own page for a mail: by Message-ID, which still finds it after a move, else by row id
// (also for a Message-ID too long to put in a link). None without a usable APP_URL.
function originalLink(message, row, byId = false) {
  const root = webhookLink();
  const messageId = byId ? null : row?.message_id || message.messageId;
  const ref = messageId && messageId.length <= 500 ? messageId : message.id;
  return root && ref ? `${root}?m=${encodeURIComponent(String(ref).toWellFormed())}` : null;
}

// The one message standing for the mail above a destination's limit: the count, then the sender and
// subject of as many as fit in a single message. listed are the messages with a line in it, the only
// ones that count as delivered on their own. Each listed subject links to its mail, and the markup
// never costs a line: by row id, and by Message-ID where the Bot API's byte limit leaves room.
function overflowMessage(title, messages, language, linkOf) {
  const rest = n => `<i>${escapeHtml(localeText(language).unlisted.replace('{n}', String(n)))}</i>`;
  const room = TELEGRAM_TEXT_LIMIT - 2 - (visibleLength(rest(messages.length)) + 1);
  const lines = [];
  let shown = visibleLength(title);
  const listed = [];
  for (const message of messages) {
    const sender = flat(message.fromName || message.fromEmail, 60);
    const line = { head: escapeHtml(`• ${sender ? `${sender}: ` : ''}`), subject: escapeHtml(flat(message.subject || '(no subject)', 150)) };
    const length = visibleLength(line.head + line.subject) + 1;
    if (shown + length > room) break;
    lines.push(line);
    shown += length;
    listed.push(message);
  }
  const tail = listed.length < messages.length ? [rest(messages.length - listed.length)] : [];
  const join = () => [title, ...lines.map(l => l.head + l.subject), ...tail].join('\n');
  let spare = TELEGRAM_TEXT_BYTES - 16 - Buffer.byteLength(join());
  const subjects = lines.map(l => l.subject);
  // Puts the link on line i when the bytes it adds over what is there now still fit.
  const link = (i, url) => {
    if (!url) return;
    const linked = `<a href="${escapeHtml(url)}">${subjects[i]}</a>`;
    const cost = Buffer.byteLength(linked) - Buffer.byteLength(lines[i].subject);
    if (cost > spare) return;
    spare -= cost;
    lines[i].subject = linked;
  };
  listed.forEach((message, i) => link(i, linkOf(message, true)));
  listed.forEach((message, i) => link(i, linkOf(message)));
  return { text: join(), listed };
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
  return { error, status: response.status };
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
        // Out of attempts on a timeout, a transport error or a 5xx: the request may well have been carried out.
        job.reject(Object.assign(new Error(outcome.error), outcome.status ? { status: outcome.status } : { unconfirmed: true }));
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
    excerptLength: row.excerpt_length, splitLong: row.split_long, batchLimit: row.batch_limit, markReadAfterPush: row.mark_read_after_push,
    archiveAfterDays: row.archive_after_days ?? null,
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
  markReadAfterPush: ['mark_read_after_push', v => typeof v === 'boolean', 'Invalid Telegram settings'],
  archiveAfterDays: ['archive_after_days', v => v === null || (Number.isInteger(v) && v >= 1 && v <= 3650), 'Archive after must be a whole number of days from 1 to 3650'],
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

const CANNOT_PARSE = /can't parse entities/i;
const NOT_MODIFIED = /message is not modified/i;

async function sendParts({ row, token }, text, { parseMode, split = true, language, replyTo, urgent = false, check } = {}) {
  const parts = parseMode ? telegramParts(text, { split, language }) : [clip(text, TELEGRAM_TEXT_LIMIT)];
  const sent = [];
  for (const [i, part] of parts.entries()) {
    if (i > 0) await sleep(PART_GAP_MS);
    const payload = {
      ...chatFields(row), text: part, ...(parseMode ? { parse_mode: parseMode } : {}), link_preview_options: { is_disabled: true },
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    };
    try {
      try {
        sent.push(await sendTelegram(token, payload, { urgent, check }));
      } catch (err) {
        if (parseMode !== 'HTML' || err.status !== 400 || !CANNOT_PARSE.test(err.message)) throw err;
        // Telegram refused the markup, not the message: say the same thing without it rather than lose it.
        console.warn(`Telegram could not parse part ${i + 1} of a message to destination ${row.id}, resending it as plain text: ${err.message}`);
        const plain = { ...payload, text: clip(telegramHtmlToPlain(part), TELEGRAM_TEXT_LIMIT) };
        delete plain.parse_mode;
        sent.push(await sendTelegram(token, plain, { urgent, check }));
      }
    } catch (err) {
      return { sent, error: err.message, ...(err.cancelled ? { cancelled: true } : {}), ...(err.status ? { status: err.status } : {}) };
    }
  }
  return { sent };
}

// Once Telegram accepted a message's notification (its first part, when split) at a destination
// set to mark it read, the mail is marked read the way a click marks it. The setting is read again
// then, since the notification can wait long in the queue and the user may have turned it off.
// A failure is logged, not retried, and never holds up the push.
async function markReadAfterPush(userId, row, message, sent) {
  if (!sent.length || !row.mark_read_after_push || !message.id) return;
  try {
    const fresh = (await query('SELECT mark_read_after_push FROM telegram_destinations WHERE id = $1 AND user_id = $2', [row.id, userId])).rows[0];
    if (!fresh?.mark_read_after_push) return;
    await getMailEngine().markReadAfterPush(message.id);
  } catch (err) {
    console.warn(`Telegram destination ${row.id}: marking message ${message.id} read after its push failed: ${err.message}`);
  }
}

// Where each message's own notification was accepted, which the daily auto-archive goes by
// (telegramAutoArchive.js). A failure is logged and never holds up the push.
async function recordPush(row, message, sent) {
  if (!sent.length || !message.id) return;
  try {
    await query(`INSERT INTO telegram_pushes (message_id, destination_id) VALUES ($1, $2)
      ON CONFLICT (message_id, destination_id) DO UPDATE SET delivered_at = NOW()`, [message.id, row.id]);
  } catch (err) {
    console.warn(`Telegram destination ${row.id}: recording the push of message ${message.id} failed: ${err.message}`);
  }
}

// Once Telegram accepted the overflow message, each mail it lists is treated as pushed: recorded for
// the auto-archive and marked read where the destination says so. One at a time, as there can be many.
async function settleListed(userId, row, listed, sent) {
  for (const message of listed) {
    await recordPush(row, message, sent);
    await markReadAfterPush(userId, row, message, sent);
  }
}

// Refused (a 4xx other than 429, which waits in the queue) or dropped before sending: retrying cannot help.
const refusedForGood = ({ sent, cancelled, status }) => !sent.length && (!!cancelled || (status >= 400 && status < 500));

function settleWithin(promise, ms) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({ error: new Error('timed out') }), ms); });
  return Promise.race([promise.then(value => ({ value }), error => ({ error })), timeout]).finally(() => clearTimeout(timer));
}

const bodyText = ({ text, html }) => text || (html ? composeHtmlToText(String(html).slice(0, 200_000)) : '');

async function storedRows(ids) {
  if (!ids.length) return new Map();
  try {
    const { rows } = await query('SELECT id, account_id, uid, folder, message_id, body_text, body_html, snippet FROM messages WHERE id = ANY($1::uuid[])', [ids]);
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
  if (row?.body_text || row?.body_html) return { text: bodyText({ text: row.body_text, html: row.body_html }), snippet: row.snippet, plain: row.body_text, html: row.body_html };
  const fetched = fetchMs > 0 && row?.uid && row.folder ? await fetchBody(row, fetchMs) : null;
  if (fetched && (fetched.text || fetched.html)) return { text: bodyText(fetched), snippet: snippetFromBody(fetched.text, fetched.html), plain: fetched.text, html: fetched.html };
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

// The excerpt of a notification comes from the body, with its links; messages.snippet, a list
// preview that drops them, is only the fallback when no body is at hand.
const bodyExcerpt = (content, length) => telegramExcerpt(
  { text: content.plain, html: content.html, snippet: content.snippet || content.text },
  content.plain || content.html ? Math.min(length, EXCERPT_BODY_CHARS) : length,
);

const usable = row => !!(row?.enabled && row.bot_token && row.chat_id);
const chatKey = row => `${String(row.chat_id).toLowerCase()}|${row.message_thread_id ?? ''}`;

const aiMode = route => (route.ai === 'on' || route.ai === 'off' ? route.ai : 'global');

// Each message goes once to every chat or topic its notify rules name, a rule without one meaning
// the default destination; mail no rule routed goes to the default. A destination a rule names that
// no longer exists is skipped, never replaced by the default. Where two rules send a message
// to the same chat and topic, the first rule's settings apply. routed[i] lists where message i
// goes, in rule order.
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
  const routed = alertMessages.map(() => []);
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
      const item = { index, route };
      plans.get(row.id).items.push(item);
      routed[index].push({ target: ok, item });
    }
  });
  const codeRow = destinations.find(d => d.receives_codes);
  return { plans, routed, codeTarget: codeRow ? target(codeRow) : null };
}

const ROLES = { junk: 'receives_junk', code: 'receives_codes' };

// Checked again right before each queued send or retry, since a message can wait long behind a 429.
// A send for a role (the junk or the code destination) is dropped once the destination lost it.
function stillCurrent(userId, row, role) {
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
    else if (role && !fresh[ROLES[role]]) {
      console.warn(`Telegram message to destination ${row.id} dropped: it is no longer the ${role} destination`);
      return false;
    }
    return current;
  };
}

async function currentDestination(userId, row) {
  const fresh = (await query('SELECT * FROM telegram_destinations WHERE id = $1 AND user_id = $2', [row.id, userId])).rows[0];
  if (!fresh?.enabled || chatKey(fresh) !== chatKey(row)) return null;
  return ready(fresh);
}

// What already went out from Junk, and which codes already reached the code destination, used
// only while a junk destination is in use. A message is one account, folder and UID (and its
// Message-ID), so two deliveries sharing a Message-ID stay two. A message the verdict sent from
// the Inbox and, after a timed-out verdict, the ordinary notification sent there too is the same
// message; one moved into Junk is matched up by the sync instead, which does not take it for new.
// Only a delivery that reached Telegram is kept; while one is under way the other source waits
// its turn out, and a failed one leaves the message free for the next source.
const ANNOUNCED_TTL_MS = 24 * 60 * 60 * 1000;
const ANNOUNCED_MAX = 5000;
const announced = new Map();

function announcementKey(kind, userId, message) {
  if (!message?.accountId || !message.folder || message.uid == null) return null;
  return `${kind}|${userId}|${message.accountId}|${message.folder}|${message.uid}|${String(message.messageId || '').trim().toLowerCase()}`;
}

function keepAnnouncement(key) {
  const now = Date.now();
  announced.delete(key);
  announced.set(key, { until: now + ANNOUNCED_TTL_MS });
  for (const [old, held] of announced) {
    if (announced.size <= ANNOUNCED_MAX && (held.sending || held.until > now)) break;
    announced.delete(old);
  }
}

// null when the message already went out, or is going out, for this kind. Otherwise a function to
// call with whether it reached Telegram; only the first call counts.
function claimAnnouncement(kind, userId, message) {
  const key = announcementKey(kind, userId, message);
  if (!key) return () => {};
  const held = announced.get(key);
  if (held && (held.sending || held.until > Date.now())) return null;
  announced.set(key, { sending: true });
  let settled = false;
  return delivered => {
    if (settled) return;
    settled = true;
    if (delivered) keepAnnouncement(key);
    else announced.delete(key);
  };
}

function recordAnnouncement(kind, userId, message) {
  const key = announcementKey(kind, userId, message);
  if (key) keepAnnouncement(key);
}

export function clearTelegramAnnouncements() {
  announced.clear();
}

const SPAM_VERDICT_WAIT_MS = 2000;

// alertMessages are the arrivals that already passed the inbox rules' notification settings, the
// same set Web Push and the webhook announce; routes[i] are the notify rule settings that matched
// alertMessages[i], in rule order. Every message goes out on its own: the notification first, from
// what is stored and whatever part of the body arrives in time, and AI results after it.
//
// spamVerdicts maps a message id to the promise of its antispam verdict. With a junk destination,
// Inbox mail MailFlow judges spam goes there (notifyTelegramJunk) and not out as ordinary mail,
// its code included. Only a message with a verdict still to come waits, for at most 2 seconds;
// the others go at once. A verdict not in by then counts as not spam, so mail is never held back
// on a classifier that is slow or failing.
export async function notifyTelegram({ userId, accountName, alertMessages, routes = [], spamVerdicts }) {
  const started = Date.now();
  const destinations = await userDestinations(userId);
  const junkOn = usable(destinations.find(d => d.receives_junk));
  const verdicts = junkOn ? alertMessages.map(m => spamVerdicts?.get(m.id)) : [];
  if (!verdicts.some(Boolean)) return deliverNewMail({ userId, accountName, started, destinations, junkOn, alertMessages, routes });
  const send = indices => deliverNewMail({
    userId, accountName, started, destinations, junkOn,
    alertMessages: indices.map(i => alertMessages[i]), routes: indices.map(i => routes[i]),
  });
  const now = alertMessages.map((_, i) => i).filter(i => !verdicts[i]);
  const runs = now.length ? [send(now)] : [];
  verdicts.forEach((verdict, i) => {
    if (!verdict) return;
    runs.push((async () => {
      const { value, error } = await settleWithin(verdict, SPAM_VERDICT_WAIT_MS);
      if (value === 'spam') return { deliveries: [] };
      if (error) console.warn(`Telegram notification for message ${alertMessages[i].id} sent without its spam verdict: ${error.message}`);
      return send([i]);
    })());
  });
  const results = await Promise.all(runs);
  return { deliveries: results.flatMap(r => r.deliveries || []) };
}

async function deliverNewMail({ userId, accountName, started, destinations, junkOn, alertMessages, routes }) {
  const deadline = started + DELIVERY_BUDGET_MS;
  const { plans, routed, codeTarget } = plan(userId, destinations, alertMessages, routes);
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

  // whole: the notification went out complete, as the one message that an edit can then replace.
  // Mail that has, or may have, a verification code is never given to an AI provider, whatever its
  // rule asks.
  const followUp = async (target, item, content, fields, sent, whole) => {
    const mode = aiMode(item.route);
    const text = content.text || content.snippet;
    if (content.code || mode === 'off' || !text) return {};
    if (mayCarryCode(alertMessages[item.index].subject, text)) {
      console.info(`Telegram AI skipped for message ${alertMessages[item.index].id}: it may carry a verification code`);
      return {};
    }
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
    // The notification itself is rewritten to carry the result, so each mail stays one message: the
    // same header without the excerpt and the analysis under it, or, when the AI failed, the whole
    // notification and the reason at its end. Message ids do not change under an edit, so the push
    // record, mark-as-read and auto-archive keep working. What cannot be done that way (the text
    // would pass Telegram's limit, the notification went out in parts, the edit failed) goes out
    // as a reply to it, as before.
    const messageId = alertMessages[item.index].id;
    const merged = analysis.error
      ? `${telegramMessage(fields)}\n\n${analysisMessage({ error: analysis.error, language })}`
      : `${telegramMessage({ ...fields, excerpt: '', excerptHtml: '' })}\n\n${analysisMessage({ ...analysis, language })}`;
    let why;
    if (!whole || sent.length !== 1) why = 'the notification went out in parts';
    else if (visibleLength(merged) > TELEGRAM_TEXT_LIMIT) why = `it would show ${visibleLength(merged)} characters, over Telegram's limit of ${TELEGRAM_TEXT_LIMIT}`;
    else if (Buffer.byteLength(merged) > TELEGRAM_TEXT_BYTES) why = `its markup would be ${Buffer.byteLength(merged)} bytes, over Telegram's limit of ${TELEGRAM_TEXT_BYTES}`;
    else {
      try {
        await sendTelegram(current.token, { chat_id: current.row.chat_id, message_id: sent[0].message_id, text: merged, parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
          { method: 'editMessageText', check: stillCurrent(userId, current.row) });
        return { edited: true };
      } catch (err) {
        if (err.cancelled) {
          console.warn(`Telegram AI analysis for message ${messageId} not sent: destination ${current.row.id} was disabled, deleted or moved`);
          return {};
        }
        // Telegram answers an edit that changes nothing with this, which is what a retry gets after
        // an answer that was lost: the first attempt did happen.
        if (err.status === 400 && NOT_MODIFIED.test(err.message)) return { edited: true };
        why = `editing it failed: ${err.message}${err.unconfirmed ? ' (the edit result is unconfirmed, 编辑结果未确认; a reply may repeat it)' : ''}`;
      }
    }
    console.warn(`Telegram AI analysis for message ${messageId} not merged into its notification (${why}); sending it as a reply`);
    const reply = await sendParts(current, analysisMessage({ ...analysis, language }), { parseMode: 'HTML', split: current.row.split_long, language, replyTo: sent[0].message_id, check: stillCurrent(userId, current.row) });
    if (reply.error) console.warn(`Telegram AI analysis to destination ${target.row.id} failed for user ${userId}: ${reply.error}`);
    return { replies: reply.sent, ...(reply.error ? { replyError: reply.error } : {}) };
  };

  const deliverOne = async (target, item, { reportRefusal = false } = {}) => {
    const { row } = target;
    const message = alertMessages[item.index];
    const content = await contentOf(item.index);
    const fields = {
      label: item.route.label, account: accountName, sender: senders[item.index], subject: message.subject,
      excerptHtml: bodyExcerpt(content, row.excerpt_length), code: content.code,
      link: pageLink({ subject: message.subject, fromEmail: message.fromEmail, html: content.html, text: content.plain }),
      original: originalLink(message, rows.get(message.id)), language,
    };
    const { sent, error, cancelled, status } = await sendParts(target, telegramMessage(fields),
      { parseMode: 'HTML', split: row.split_long, language, urgent: !!content.code, check: stillCurrent(userId, row) });
    const elapsed = Date.now() - started;
    if (error) console.warn(`Telegram notification for message ${message.id} to destination ${row.id} failed for user ${userId} after ${elapsed} ms: ${error}`);
    else console.info(`Telegram notification for message ${message.id} reached destination ${row.id} after ${elapsed} ms`);
    const recorded = cancelled ? null : recordDelivery(row.id, row.revision, error || null);
    const marked = markReadAfterPush(userId, row, message, sent);
    const pushed = recordPush(row, message, sent);
    const result = { destinationId: row.id, messageId: message.id, sent, ...(error ? { error } : {}) };
    if (reportRefusal && refusedForGood({ sent, cancelled, status })) {
      await recorded;
      return { ...result, refused: true };
    }
    const ai = sent.length ? await followUp(target, item, content, fields, sent, !error) : {};
    await Promise.all([recorded, marked, pushed]);
    return { ...result, ...ai };
  };

  // Above a destination's message limit, mail without a code that is not among the latest is
  // counted and listed in one message instead; mail with a code always goes out on its own, and
  // only to the code destination while there is one.
  const deliverDestination = async ({ target, items }) => {
    const limit = target.row.batch_limit;
    const latest = items.slice(-limit);
    const older = items.slice(0, Math.max(0, items.length - limit));
    const sends = latest.map(async item => (codeTarget && (await contentOf(item.index)).code ? null : deliverOne(target, item)));
    sends.push(...older.map(async item => ((await contentOf(item.index)).code && !codeTarget ? deliverOne(target, item) : null)));
    sends.push((async () => {
      const contents = await Promise.all(items.map(item => contentOf(item.index)));
      const overflow = older.filter((_, i) => !contents[i].code).map(item => alertMessages[item.index]);
      if (!overflow.length) return null;
      const total = contents.filter(c => !c.code).length;
      const { text, listed } = overflowMessage(`📥 ${escapeHtml(webhookText(language, { account: flat(accountName || 'MailFlow', 200), count: total }).title)}`, overflow, language,
        (message, byId) => originalLink(message, rows.get(message.id), byId));
      const count = await sendParts(target, text, { parseMode: 'HTML', split: false, language, check: stillCurrent(userId, target.row) });
      if (count.error) console.warn(`Telegram message count to destination ${target.row.id} failed for user ${userId}: ${count.error}`);
      if (count.sent.length) await settleListed(userId, target.row, listed, count.sent);
      return { destinationId: target.row.id, count: total, sent: count.sent, ...(count.error ? { error: count.error } : {}) };
    })());
    return (await Promise.all(sends)).filter(Boolean);
  };

  // Mail with a code goes only to the code destination, with the label of where it was routed (the
  // entry for the code topic itself first, else the first rule's), or with none when nothing routed
  // it, and never with AI (followUp). Should the code destination refuse it for good, it goes where
  // it was routed.
  const deliverCode = async index => {
    const codeChat = chatKey(codeTarget.row);
    const others = routed[index].filter(r => chatKey(r.target.row) !== codeChat);
    const item = (routed[index].find(r => chatKey(r.target.row) === codeChat) || others[0])?.item || { index, route: { ai: 'off' } };
    const { refused, ...result } = await deliverOne(codeTarget, item, { reportRefusal: true });
    if (!refused || !others.length) return result;
    console.warn(`Telegram notification for message ${alertMessages[index].id} could not go to code destination ${codeTarget.row.id}; sending it where it was routed instead`);
    return [result, ...await Promise.all(others.map(r => deliverOne(r.target, r.item)))];
  };
  const codeDeliveries = codeTarget ? alertMessages.map(async (_, index) => {
    if (!(await contentOf(index)).code) return null;
    if (!junkOn) return deliverCode(index);
    const claim = claimAnnouncement('code', userId, alertMessages[index]);
    if (!claim) return null;
    let result = null;
    try {
      result = await deliverCode(index);
      return result;
    } finally {
      claim(!![result].flat()[0]?.sent.length);
    }
  }) : [];
  const results = await Promise.all([...codeDeliveries, ...[...plans.values()].map(deliverDestination)]);
  return { deliveries: results.flat().filter(Boolean) };
}

const JUNK_EXCERPT_MAX = 300;

// Mail that reached Junk (source 'folder') or that MailFlow judged spam (source 'verdict'), sent
// to the destination chosen for it, without AI: the source, sender, subject and a short excerpt.
// Mail with a code goes instead to the code destination alone, first in that bot's queue, marked
// with its source and a phishing warning; to the junk destination only when the code destination
// refuses it for good or already announced it. With no junk destination nothing is sent, not even
// the code.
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
  const codeInJunkChat = usable(codeRow) && chatKey(codeRow) === chatKey(junkTarget.row);
  const codeTarget = codeRow && !codeInJunkChat ? target(codeRow) : null;
  const claims = messages.map(m => claimAnnouncement('junk', userId, m));
  const fresh = messages.filter((_, i) => claims[i]);
  const freshClaims = claims.filter(Boolean);
  if (!fresh.length) return { skipped: 'duplicate' };

  try {
    const language = destinations[0].language || 'en';
    const text = localeText(language);
    const label = source === 'verdict' ? text.junkVerdict : text.junkFolder.replace('{account}', flat(accountName || 'MailFlow', 40));
    const codeLabel = source === 'verdict' ? text.junkVerdict : text.fromJunk;
    const warning = source === 'verdict' ? text.spamCodeWarning : text.junkCodeWarning;
    const rows = await storedRows(fresh.map(m => m.id).filter(Boolean));
    const fetchFrom = Math.max(0, fresh.length - BODY_FETCH_LIMIT);
    const contents = fresh.map((message, index) => {
      const fetchMs = index >= fetchFrom ? Math.min(BODY_FETCH_TIMEOUT_MS, deadline - MINIMAL_MESSAGE_MARGIN_MS - Date.now()) : 0;
      return messageContent(message, rows.get(message.id), fetchMs).then(content => ({
        ...content, code: extractVerificationCode(`${message.subject || ''}\n${content.text || content.snippet}`),
      }));
    });

    const deliver = async ({ row, token }, message, content, fieldLabel, role) => {
      const sender = message.fromName && message.fromEmail ? `${message.fromName} <${message.fromEmail}>` : message.fromName || message.fromEmail || '';
      const { sent, error, cancelled, status } = await sendParts({ row, token }, telegramMessage({
        label: fieldLabel, account: accountName, sender, subject: message.subject,
        original: originalLink(message, rows.get(message.id)), language,
        excerpt: content.snippet || content.text, excerptLength: Math.min(row.excerpt_length, JUNK_EXCERPT_MAX), code: content.code, warning,
      }), { parseMode: 'HTML', split: row.split_long, language, urgent: !!content.code, check: stillCurrent(userId, row, role) });
      if (error) console.warn(`Telegram junk notification for message ${message.id} to destination ${row.id} failed for user ${userId} after ${Date.now() - started} ms: ${error}`);
      else console.info(`Telegram junk notification for message ${message.id} reached destination ${row.id} after ${Date.now() - started} ms`);
      if (!cancelled) await recordDelivery(row.id, row.revision, error || null);
      await markReadAfterPush(userId, row, message, sent);
      await recordPush(row, message, sent);
      const result = { destinationId: row.id, messageId: message.id, sent, ...(error ? { error } : {}) };
      return role === 'code' && refusedForGood({ sent, cancelled, status }) ? { ...result, refused: true } : result;
    };

    // As for new mail: above the destination's message limit, older mail without a code is counted
    // and listed.
    const limit = junkTarget.row.batch_limit;
    const results = await Promise.all(fresh.map(async (message, index) => {
      const content = await contents[index];
      if (!content.code && index < fresh.length - limit) return [];
      const toJunk = () => deliver(junkTarget, message, content, label, 'junk').then(result => {
        freshClaims[index](result.sent.length > 0);
        if (content.code && codeInJunkChat && result.sent.length) recordAnnouncement('code', userId, message);
        return result;
      });
      const codeClaim = content.code && codeTarget ? claimAnnouncement('code', userId, message) : null;
      if (!codeClaim) return [await toJunk()];
      try {
        const { refused, ...result } = await deliver(codeTarget, message, content, codeLabel, 'code');
        codeClaim(result.sent.length > 0);
        if (!refused) {
          freshClaims[index](result.sent.length > 0);
          return [result];
        }
        console.warn(`Telegram junk notification for message ${message.id} could not go to code destination ${codeTarget.row.id}; sending it to the junk destination instead`);
        return [result, await toJunk()];
      } finally {
        codeClaim(false);
      }
    }));
    const deliveries = results.flat();
    const counted = (await Promise.all(contents)).map((c, index) => (!c.code && index < fresh.length - limit ? index : -1)).filter(i => i >= 0);
    if (counted.length) {
      const { text: list, listed } = overflowMessage(`🗑 ${escapeHtml(webhookText(language, { account: flat(label, 200), count: counted.length }).title)}`,
        counted.map(index => fresh[index]), language, (message, byId) => originalLink(message, rows.get(message.id), byId));
      const count = await sendParts(junkTarget, list, { parseMode: 'HTML', split: false, language, check: stillCurrent(userId, junkTarget.row, 'junk') });
      if (count.error) console.warn(`Telegram junk count to destination ${junkTarget.row.id} failed for user ${userId}: ${count.error}`);
      for (const index of counted) freshClaims[index](count.sent.length > 0);
      if (count.sent.length) await settleListed(userId, junkTarget.row, listed, count.sent);
      deliveries.push({ destinationId: junkTarget.row.id, count: counted.length, sent: count.sent, ...(count.error ? { error: count.error } : {}) });
    }
    return { deliveries };
  } finally {
    // A message that did not settle above (an error on the way) did not reach Telegram.
    for (const claim of freshClaims) claim(false);
  }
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

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./db.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock('./encryption.js', () => ({ isEncrypted: value => value?.startsWith('encrypted:'), encrypt: value => value ? `encrypted:${value}` : value, decrypt: value => value?.replace(/^encrypted:/, '') }));
vi.mock('./aiProvider.js', () => ({ completeTextLimited: vi.fn(), loadAiConfig: vi.fn(), AUTO_SUMMARY_DEFAULTS: { maxTokens: 2048, timeoutSeconds: 60 } }));
vi.mock('../plugins/mailEngine.js', () => ({ getMailEngine: vi.fn() }));
vi.mock('./messageBodyStore.js', () => ({ storeFetchedBody: vi.fn() }));
vi.mock('./aiAccess.js', () => ({ getUserAiAccess: vi.fn(), aiFeatureEnabled: (status, feature) => status?.features?.[feature] !== false }));
import { query, withTransaction } from './db.js';
import { completeTextLimited, loadAiConfig } from './aiProvider.js';
import { getUserAiAccess } from './aiAccess.js';
import { getMailEngine } from '../plugins/mailEngine.js';
import { storeFetchedBody } from './messageBodyStore.js';
import { aiLanguageInstruction } from './aiLanguage.js';
import { telegramHtmlToPlain } from './telegramMarkdown.js';
import { snippetFromBody } from './messageParser.js';
import {
  clearTelegramAnnouncements, clearTelegramQueues, clip, cleanAiText, createDestination, deleteDestination, escapeHtml, extractVerificationCode, getTelegram, mayCarryCode, notifyTelegram, notifyTelegramJunk,
  PART_GAP_MS, redactTokens, sendTelegram, sendTelegramAlert, splitTelegramHtml, telegramMessage, telegramParts, TELEGRAM_TEXT_BYTES, TELEGRAM_TEXT_LIMIT, updateDestination, visibleLength,
} from './telegram.js';

const completeText = vi.fn();
const TOKEN = `1:${'test-token-'.repeat(3)}`;
const VIP_TOKEN = `2:${'vip-token-x'.repeat(3)}`;
const DEFAULT_ID = '00000000-0000-4000-8000-000000000001';
const VIP_ID = '00000000-0000-4000-8000-000000000002';
let row, dests, prefs, bodies, fetchMock, engine;
const account = { id: 'acct-1', user_id: 'u1', imap_host: 'imap.qiye.aliyun.com' };
const ok = (id = 1) => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: id } }) });
const fail = (status, extra = {}) => ({ ok: false, status, json: async () => ({ ok: false, error_code: status, description: 'nope', ...extra }) });
const promptOf = ([messages]) => messages.find(m => m.role === 'user').content;
const sentTexts = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
const sentTo = token => fetchMock.mock.calls.filter(([url]) => url === `https://api.telegram.org/bot${token}/sendMessage`).map(([, init]) => JSON.parse(init.body));
const destination = (fields = {}) => ({
  id: DEFAULT_ID, user_id: 'u1', name: 'Telegram', is_default: true, receives_codes: false, receives_junk: false, enabled: true, bot_token: `encrypted:${TOKEN}`, chat_id: '42', message_thread_id: null,
  excerpt_length: 1500, split_long: true, batch_limit: 5, mark_read_after_push: false, archive_after_days: null, revision: 'rev-1', failures: 0, last_error: null, ...fields,
});

let logs;
beforeEach(() => {
  vi.clearAllMocks();
  logs = quiet();
  row = destination();
  dests = null;
  prefs = { language: 'en', ai_actions: null };
  bodies = [];
  query.mockImplementation(async (sql, params) => ({
    rows: sql.includes('FROM messages') ? bodies
      : sql.includes('FROM email_accounts') ? [account]
        : sql.includes('JOIN users') ? (dests || (row ? [row] : [])).map(d => ({ ...d, ...prefs }))
          : sql.includes('FROM telegram_destinations WHERE id = $1') ? (dests || (row ? [row] : [])).filter(d => d.id === params[0])
            : sql.startsWith('SELECT') ? (dests || (row ? [row] : [])) : [],
  }));
  engine = { prefetchBodyVerdict: vi.fn().mockReturnValue('yes'), fetchMessageBody: vi.fn() };
  getMailEngine.mockReturnValue(engine);
  storeFetchedBody.mockResolvedValue({ stored: true });
  getUserAiAccess.mockResolvedValue({ status: { enabled: true, features: {} }, allowed: true });
  loadAiConfig.mockResolvedValue(null);
  completeText.mockReset();
  completeText.mockResolvedValue('Alice asks for the Q3 numbers by Friday.');
  completeTextLimited.mockImplementation(async (...args) => ({ text: await completeText(...args), truncated: false }));
  fetchMock = vi.fn().mockResolvedValue(ok());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { logs.restore(); clearTelegramQueues(); clearTelegramAnnouncements(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const mail = { id: 'm1', fromName: 'Alice', fromEmail: 'alice@example.com', subject: 'Your login', snippet: 'Your verification code is 482913. It expires in 10 minutes.' };
// The same mail without a code, for everything that expects AI: mail with a code gets none.
const note = { ...mail, snippet: 'Please send the Q3 numbers by Friday.' };
const send = (alertMessages = [mail], routes = []) => notifyTelegram({ userId: 'u1', accountName: 'Work <me@work.example>', alertMessages, routes });
const messagesSent = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/sendMessage')).map(([, init]) => JSON.parse(init.body));
const edits = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/editMessageText')).map(([, init]) => JSON.parse(init.body));
const counting = () => fetchMock.mockImplementation(async () => ok(fetchMock.mock.calls.length));
const pending = () => {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release: value => release(value) };
};
const quiet = () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  return { warn, info, restore: () => { warn.mockRestore(); info.mockRestore(); } };
};

const ALLOWED_TAGS = new Set(['b', 'i', 'code', 'blockquote', 'a', 'pre', 's', 'u']);
function telegramHtmlProblem(text) {
  const stack = [];
  for (const [token, closing, name] of text.matchAll(/<(\/?)([a-z]+)[^>]*>|&[^;\s]*;?|[<>]/g)) {
    if (token === '<' || token === '>') return `bare ${token}`;
    if (token.startsWith('&')) { if (!/^&(lt|gt|amp|quot|#\d+);$/.test(token)) return `bad entity ${token}`; continue; }
    if (!ALLOWED_TAGS.has(name)) return `unsupported tag ${token}`;
    if (!closing) stack.push(name);
    else if (stack.pop() !== name) return `misnested ${token}`;
  }
  if (stack.length) return `unclosed ${stack.join(',')}`;
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)) return 'split surrogate pair';
  return null;
}

describe('verification codes', () => {
  it('finds numeric and alphanumeric codes near English and Chinese keywords', () => {
    expect(extractVerificationCode('Your verification code is 482913.')).toBe('482913');
    expect(extractVerificationCode('482913 is your Microsoft account security code')).toBe('482913');
    expect(extractVerificationCode('Use code G7K2QX to sign in')).toBe('G7K2QX');
    expect(extractVerificationCode('您的验证码为：8391，5分钟内有效')).toBe('8391');
    expect(extractVerificationCode('【某银行】動態密碼 667788，請勿告訴他人')).toBe('667788');
    expect(extractVerificationCode('Your OTP: 90210')).toBe('90210');
  });
  it('ignores order numbers, amounts, years, dates and numbers next to verified', () => {
    expect(extractVerificationCode('Your account was verified 482913 times')).toBeNull();
    expect(extractVerificationCode('Verify your order 48291733 before Friday')).toBeNull();
    expect(extractVerificationCode('One-time payment of 1299 received')).toBeNull();
    expect(extractVerificationCode('Code of conduct updated in 2026')).toBeNull();
    expect(extractVerificationCode('Your code expires on 2026-12-10')).toBeNull();
    expect(extractVerificationCode('code: order #48291733, total $1299.00, ¥5,800')).toBeNull();
    expect(extractVerificationCode('验证码已发送，订单号 20261210 金额 ¥3999')).toBeNull();
    expect(extractVerificationCode('Order #48291733 · your verification code is 3851')).toBe('3851');
  });
  it('ignores mail without a code, plain words, promotions and short numbers', () => {
    expect(extractVerificationCode('Meeting moved to room 4012 tomorrow')).toBeNull();
    expect(extractVerificationCode('Please verify your ORDER details')).toBeNull();
    expect(extractVerificationCode('Use promo code SAVE20 at checkout')).toBeNull();
    expect(extractVerificationCode('Your code expires in 10 minutes')).toBeNull();
    expect(extractVerificationCode('')).toBeNull();
  });
});

describe('message formatting', () => {
  it('escapes HTML in every field', () => {
    const text = telegramMessage({ account: 'A&B', sender: 'Eve <eve@x.example>', subject: '<b>hi</b>', excerpt: '1 < 2 & 3 > 2', code: 'AB12', summary: '<script>' });
    expect(text).toContain('A&amp;B');
    expect(text).toContain('Eve &lt;eve@x.example&gt;');
    expect(text).toContain('&lt;b&gt;hi&lt;/b&gt;');
    expect(text).toContain('1 &lt; 2 &amp; 3 &gt; 2');
    expect(text).toContain('<code>AB12</code>');
    expect(text).toContain('<i>&lt;script&gt;</i>');
    expect(escapeHtml('&amp;')).toBe('&amp;amp;');
  });
  it('stays within the Telegram limit when every field is huge, without splitting surrogate pairs', () => {
    const huge = '😀'.repeat(5000);
    const text = telegramMessage({ account: huge, sender: huge, subject: huge, excerpt: huge, code: 'AB12', summary: huge });
    expect(text.replace(/<[^>]+>/g, '').length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(clip('abcdef', 4)).toBe('abc…');
    expect(clip('😀😀😀', 4)).toBe('😀…');
  });
});


describe('new mail delivery', () => {
  it('sends account, sender, subject and excerpt at once, then adds the one-line summary by editing the message', async () => {
    counting();
    const result = await send([note]);
    const [main] = messagesSent();
    expect(fetchMock.mock.calls[0][0]).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(main).toMatchObject({ chat_id: '42', parse_mode: 'HTML' });
    expect(main.text).toContain('<b>Work &lt;me@work.example&gt;</b>');
    expect(main.text).toContain('Alice &lt;alice@example.com&gt;');
    expect(main.text).toContain('<b>Your login</b>');
    expect(main.text).toContain('<blockquote>Please send the Q3 numbers by Friday.');
    expect(main.text).not.toContain('🤖');
    const [edit] = edits();
    expect(edit).toMatchObject({ chat_id: '42', message_id: 1, parse_mode: 'HTML' });
    expect(edit.text).toContain('<i>Alice asks for the Q3 numbers by Friday.</i>');
    expect(edit.text).toContain('<blockquote>Please send the Q3 numbers by Friday.');
    expect(result).toEqual({ deliveries: [{ destinationId: DEFAULT_ID, messageId: 'm1', sent: [{ message_id: 1 }], edited: true }] });
    expect(promptOf(completeText.mock.calls[0])).toContain('Please send the Q3 numbers');
    expect(completeText.mock.calls[0][1].maxTokens).toBe(200);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), [DEFAULT_ID, 'rev-1', null]);
    expect(logs.info).toHaveBeenCalledWith(expect.stringMatching(/^Telegram notification for message m1 reached destination .* after \d+ ms$/));
  });
  it('uses the stored body for the summary', async () => {
    bodies = [{ id: 'm1', body_text: 'Hello,\n\nThe report is due on Friday.' }];
    await send([{ ...mail, snippet: 'Hello,' }]);
    expect(promptOf(completeText.mock.calls[0])).toContain('The report is due on Friday.');
  });
  it('asks for the summary in the user\'s interface language', async () => {
    prefs.language = 'zhCN';
    await send([note]);
    expect(completeText.mock.calls[0][0][0]).toEqual({ role: 'system', content: aiLanguageInstruction('zhCN') });
  });
  it('leaves the notification as sent when AI is unavailable or fails, and logs the failure', async () => {
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    await send([note]);
    expect(completeText).not.toHaveBeenCalled();
    expect(edits()).toEqual([]);
    getUserAiAccess.mockResolvedValue({ status: { enabled: true, features: {} }, allowed: true });
    completeText.mockRejectedValue(new Error('provider down'));
    await send([note]);
    expect(edits()).toEqual([]);
    expect(messagesSent()).toHaveLength(2);
    expect(logs.warn).toHaveBeenCalledWith('Telegram AI summary failed for user u1: provider down');
  });
  it('does nothing while disabled or unconfigured', async () => {
    row.enabled = false;
    expect(await send()).toEqual({ skipped: 'disabled' });
    row = null;
    expect(await send()).toEqual({ skipped: 'disabled' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('sends one message per mail and a count for the rest above the destination\'s limit', async () => {
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    const many = Array.from({ length: 7 }, (_, i) => ({ ...mail, id: `m${i}`, subject: `Mail ${i}`, snippet: 'Lunch on Friday?' }));
    await send(many);
    const texts = messagesSent().map(b => b.text);
    expect(texts).toHaveLength(6);
    expect(texts).toContain('📥 Work &lt;me@work.example&gt; · 7 new messages\n• Alice: Mail 0\n• Alice: Mail 1');
    for (const i of [2, 3, 4, 5, 6]) expect(texts.some(t => t.includes(`Mail ${i}</b>`))).toBe(true);
    expect(texts.some(t => t.includes('Mail 1</b>'))).toBe(false);
  });
});

describe('bodies not fetched during sync', () => {
  const bare = { id: 'm1', accountId: 'acct-1', uid: 77, folder: 'INBOX', fromName: 'Aliyun', fromEmail: 'noreply@aliyun.example', subject: 'Sign-in notice', snippet: '' };
  beforeEach(() => { bodies = [{ id: 'm1', account_id: 'acct-1', uid: 77, folder: 'INBOX', body_text: null, body_html: null, snippet: '' }]; });
  it('fetches the body once through the engine, stores it, and sends excerpt and code', async () => {
    engine.fetchMessageBody.mockResolvedValue({ html: '<p>Hello,</p><p>Your verification code is <b>604218</b>.</p>', text: null, attachments: [] });
    await send([bare]);
    expect(engine.fetchMessageBody).toHaveBeenCalledWith(account, 77, 'INBOX', { background: true });
    expect(storeFetchedBody).toHaveBeenCalledWith('m1', expect.objectContaining({ html: expect.stringContaining('604218') }));
    const [main] = messagesSent();
    expect(main.text).toMatch(/<blockquote>Hello, Your verification code is 604218 ?\.<\/blockquote>/);
    expect(main.text).toContain('<code>604218</code>');
    expect(completeText).not.toHaveBeenCalled();
  });
  it('summarizes the fetched body, and keeps its excerpt under the summary', async () => {
    engine.fetchMessageBody.mockResolvedValue({ html: '<p>Hello,</p><p>The report is due on Friday.</p>', text: null, attachments: [] });
    await send([bare]);
    expect(promptOf(completeText.mock.calls[0])).toContain('The report is due on Friday.');
    expect(edits()).toEqual([expect.objectContaining({ text: expect.stringContaining('The report is due on Friday.') })]);
  });
  it('does not fetch when the stored row already has a body or the engine declines', async () => {
    engine.prefetchBodyVerdict.mockReturnValue('never');
    await send([bare]);
    expect(engine.fetchMessageBody).not.toHaveBeenCalled();
    expect(messagesSent()).toHaveLength(1);
    bodies[0].body_text = 'Already here';
    engine.prefetchBodyVerdict.mockReturnValue('yes');
    await send([bare]);
    expect(engine.fetchMessageBody).not.toHaveBeenCalled();
    expect(messagesSent()[1].text).toContain('<blockquote>Already here</blockquote>');
  });
  it('sends without an excerpt when the body fetch takes more than 8 seconds', async () => {
    vi.useFakeTimers();
    engine.fetchMessageBody.mockReturnValue(new Promise(() => {}));
    const result = send([bare]);
    await vi.advanceTimersByTimeAsync(7999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await result;
    const [main] = messagesSent();
    expect(main.text).toContain('<b>Sign-in notice</b>');
    expect(main.text).not.toContain('<blockquote>');
    expect(completeText).not.toHaveBeenCalled();
    expect(logs.warn).toHaveBeenCalledWith('Telegram notification body fetch for message m1 failed:', 'timed out');
  });
  it('logs a failed body fetch and still sends', async () => {
    engine.fetchMessageBody.mockRejectedValue(new Error('Command failed'));
    await send([bare]);
    expect(logs.warn).toHaveBeenCalledWith('Telegram notification body fetch for message m1 failed:', 'Command failed');
    expect(messagesSent()).toHaveLength(1);
  });
  it('sends the smallest message at once when the lookups used up the 30 second budget', async () => {
    vi.useFakeTimers();
    const slow = query.getMockImplementation();
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('JOIN users')) await new Promise(resolve => setTimeout(resolve, 31_000));
      return slow(sql, params);
    });
    engine.fetchMessageBody.mockResolvedValue({ text: 'Your verification code is 604218.' });
    const result = send([bare]);
    await vi.advanceTimersByTimeAsync(31_000);
    await result;
    expect(engine.fetchMessageBody).not.toHaveBeenCalled();
    const [main] = messagesSent();
    expect(main.text).toContain('<b>Sign-in notice</b>');
    expect(logs.info).toHaveBeenCalledWith(expect.stringMatching(/reached destination .* after 310\d\d ms$/));
  });
  it('gives the body fetch only what is left of the budget', async () => {
    vi.useFakeTimers();
    const slow = query.getMockImplementation();
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('JOIN users')) await new Promise(resolve => setTimeout(resolve, 24_000));
      return slow(sql, params);
    });
    engine.fetchMessageBody.mockReturnValue(new Promise(() => {}));
    const result = send([bare]);
    await vi.advanceTimersByTimeAsync(24_000 + 2_999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(messagesSent()).toHaveLength(1);
  });
});

describe('AI after the notification', () => {
  const action = { id: 'act-research', label: 'Research note', prompt: 'Explain this options research in structured Chinese: thesis, tickers, levels, catalysts, links.' };
  const report = { ...mail, id: 'm2', subject: 'SPY weekly options', snippet: 'SPY 600C into CPI, support 590' };
  const GROUP = '-1001234567890';
  beforeEach(() => { prefs.ai_actions = [action]; });

  it('sends every notification before any AI call returns, whatever the rules ask of AI', async () => {
    counting();
    const ai = pending();
    completeText.mockReturnValue(ai.promise);
    const third = { ...mail, id: 'm3', subject: 'Lunch', snippet: 'Lunch on Friday?' };
    const result = send([note, report, third], [[], [{ aiActionId: 'act-research' }], [{ ai: 'off' }]]);
    await vi.waitFor(() => expect(messagesSent()).toHaveLength(3));
    expect(messagesSent().map(b => b.text).join('\n')).not.toContain('🤖');
    await vi.waitFor(() => expect(completeText).toHaveBeenCalledTimes(2));
    ai.release('Done.');
    await result;
    expect(edits()).toHaveLength(2);
    expect(messagesSent().filter(b => b.reply_parameters)).toHaveLength(0);
  });

  it('merges the analysis into the notification, in the same topic, when it is ready', async () => {
    dests = [destination({ chat_id: GROUP, message_thread_id: '7' })];
    loadAiConfig.mockResolvedValue({ autoSummary: { maxTokens: 3072, timeoutSeconds: 60 } });
    counting();
    const ai = pending();
    completeText.mockReturnValue(ai.promise);
    const result = send([report], [[{ aiActionId: 'act-research', label: 'VIP' }]]);
    await vi.waitFor(() => expect(completeText).toHaveBeenCalled());
    const [main] = messagesSent();
    expect(main).toMatchObject({ chat_id: GROUP, message_thread_id: 7 });
    expect(main).not.toHaveProperty('reply_parameters');
    expect(main.text).toMatch(/^🏷 <b>VIP<\/b>\n📥/);
    const [messages, options] = completeText.mock.calls[0];
    expect(messages[1].content.startsWith(`${action.prompt}\n\n`)).toBe(true);
    expect(options.maxTokens).toBe(3072);
    ai.release('**核心观点**：看多 SPY\n- 支撑 590 & 阻力 <610>');
    expect(await result).toEqual({ deliveries: [{ destinationId: DEFAULT_ID, messageId: 'm2', sent: [{ message_id: 1 }], edited: true }] });
    expect(messagesSent()).toHaveLength(1);
    const [edit] = edits();
    expect(edit).toMatchObject({ chat_id: GROUP, message_id: 1, parse_mode: 'HTML' });
    expect(edit.text).toBe([
      '🏷 <b>VIP</b>', '📥 <b>Work &lt;me@work.example&gt;</b>', '👤 Alice &lt;alice@example.com&gt;', '✉️ <b>SPY weekly options</b>', '',
      '🤖 <b>Research note</b>', '<b>核心观点</b>：看多 SPY', '• 支撑 590 &amp; 阻力 &lt;610&gt;',
    ].join('\n'));
    expect(telegramHtmlProblem(edit.text)).toBeNull();
  });

  describe('Markdown in an AI reply', () => {
    const samples = ['nvda', 'nbis'].map(name => [name, readFileSync(new URL(`./__fixtures__/ai-markdown/sample-${name}.md`, import.meta.url), 'utf8')]);
    const LINK = '<a href="https://club.example.test/calendar">';
    const refusal = { description: "Bad Request: can't parse entities: Unsupported start tag at byte offset 7" };

    it.each(samples)('is sent as Telegram HTML, not as Markdown symbols (%s)', async (_, markdown) => {
      completeText.mockResolvedValue(markdown);
      await send([report], [[{ aiActionId: 'act-research' }]]);
      const reply = edits()[0];
      expect(reply.parse_mode).toBe('HTML');
      expect(reply.text).not.toMatch(/###|^\s*\* |^---|\]\(http/m);
      expect(reply.text).toContain('•');
      expect(reply.text).toContain(LINK);
      expect(reply.text).toContain('<b>');
      expect(telegramHtmlProblem(reply.text)).toBeNull();
    });

    // These three go through the reply, which is where an edit that failed ends up.
    const editRefused = fail(400, { description: 'Bad Request: message to edit not found' });

    it('resends a reply Telegram cannot parse as plain text, with a warning', async () => {
      completeText.mockResolvedValue(samples[1][1]);
      fetchMock.mockResolvedValueOnce(ok(1)).mockResolvedValueOnce(editRefused).mockResolvedValueOnce(fail(400, refusal)).mockResolvedValue(ok(3));
      const result = await send([report], [[{ aiActionId: 'act-research' }]]);
      const [, tried, resent] = messagesSent();
      expect(tried.parse_mode).toBe('HTML');
      expect(resent).not.toHaveProperty('parse_mode');
      expect(resent.reply_parameters).toEqual(tried.reply_parameters);
      expect(resent.text).toBe(telegramHtmlToPlain(tried.text));
      expect(resent.text).toContain('Riverbend Garden Calendar');
      expect(resent.text).not.toMatch(/[<>]|###|^\s*\* |\]\(http/m);
      expect(result.deliveries[0].replies).toEqual([{ message_id: 3 }]);
      expect(result.deliveries[0]).not.toHaveProperty('replyError');
      expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining("resending it as plain text: Telegram returned HTTP 400: Bad Request: can't parse entities"));
    });

    it('reports any other Telegram refusal as before, without a plain-text resend', async () => {
      completeText.mockResolvedValue(samples[1][1]);
      fetchMock.mockResolvedValueOnce(ok(1)).mockResolvedValueOnce(editRefused).mockResolvedValueOnce(fail(400, { description: 'Bad Request: message is too long' }));
      const result = await send([report], [[{ aiActionId: 'act-research' }]]);
      expect(messagesSent()).toHaveLength(2);
      expect(result.deliveries[0].replyError).toBe('Telegram returned HTTP 400: Bad Request: message is too long');
    });

    it('reports a refusal of the plain-text resend itself', async () => {
      completeText.mockResolvedValue(samples[1][1]);
      fetchMock.mockResolvedValueOnce(ok(1)).mockResolvedValueOnce(editRefused).mockResolvedValueOnce(fail(400, refusal)).mockResolvedValueOnce(fail(403, { description: 'Forbidden: bot was kicked' }));
      const result = await send([report], [[{ aiActionId: 'act-research' }]]);
      expect(messagesSent()).toHaveLength(3);
      expect(result.deliveries[0].replyError).toBe('Telegram returned HTTP 403: Forbidden: bot was kicked');
    });
  });

  it('marks an analysis cut at the output limit', async () => {
    completeTextLimited.mockResolvedValue({ text: 'Thesis: long SPY', truncated: true });
    prefs.language = 'zhCN';
    await send([report], [[{ aiActionId: 'act-research' }]]);
    expect(edits()[0].text.endsWith('🤖 <b>Research note</b>\nThesis: long SPY\n<i>（已截断）</i>')).toBe(true);
  });

  it('adds the reason to the notification when the analysis runs out of time', async () => {
    vi.useFakeTimers();
    dests = [destination({ chat_id: GROUP, message_thread_id: '7' })];
    loadAiConfig.mockResolvedValue({ autoSummary: { maxTokens: 2048, timeoutSeconds: 45 } });
    counting();
    completeText.mockImplementation((_messages, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    const result = send([report], [[{ aiActionId: 'act-research' }]]);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(messagesSent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(messagesSent()).toHaveLength(1);
    expect(edits()[0]).toMatchObject({ chat_id: GROUP, message_id: 1 });
    expect(edits()[0].text.endsWith('\n\n🤖 ⚠️ <i>AI analysis failed: AI analysis timed out after 45 s</i>')).toBe(true);
  });

  it('counts the AI access check against the time limit', async () => {
    vi.useFakeTimers();
    loadAiConfig.mockResolvedValue({ autoSummary: { maxTokens: 2048, timeoutSeconds: 20 } });
    getUserAiAccess.mockReturnValue(new Promise(() => {}));
    const result = send([report], [[{ aiActionId: 'act-research' }]]);
    await vi.advanceTimersByTimeAsync(20_000);
    await result;
    expect(edits()[0].text).toContain('AI analysis timed out after 20 s');
  });

  it('adds the failure, in the user\'s language, to the notification when the provider fails', async () => {
    prefs.language = 'zhCN';
    counting();
    completeText.mockRejectedValue(new Error('provider down'));
    await send([report], [[{ aiActionId: 'act-research' }]]);
    expect(messagesSent()).toHaveLength(1);
    expect(edits()[0].text).toContain('<blockquote>SPY 600C into CPI, support 590</blockquote>');
    expect(edits()[0].text.endsWith('\n\n🤖 ⚠️ <i>AI 解读失败：provider down</i>')).toBe(true);
  });

  it('says AI is unavailable only when the rule turned it on', async () => {
    getUserAiAccess.mockResolvedValue({ status: { enabled: true, features: {} }, allowed: false });
    await send([report], [[{ aiActionId: 'act-research' }]]);
    expect(messagesSent()).toHaveLength(1);
    fetchMock.mockClear();
    await send([report], [[{ aiActionId: 'act-research', ai: 'on' }]]);
    expect(edits()[0].text).toContain('AI analysis failed: AI is not available to this user');
    expect(completeText).not.toHaveBeenCalled();
  });

  it('sends each analysis when it is ready, not behind a slower one', async () => {
    counting();
    const slow = pending();
    completeText.mockImplementation(messages => promptOf([messages]).includes('SPY') ? slow.promise : Promise.resolve('Quick one.'));
    const other = { ...mail, id: 'm4', subject: 'Earnings', snippet: 'Revenue up' };
    const result = send([report, other], [[{ aiActionId: 'act-research' }], [{ aiActionId: 'act-research' }]]);
    await vi.waitFor(() => expect(edits()).toHaveLength(1));
    expect(edits()[0].text).toContain('Quick one.');
    slow.release('Slow one.');
    await result;
    expect(edits()).toHaveLength(2);
    expect(edits()[1].text).toContain('Slow one.');
  });

  it('drops an analysis whose destination was disabled while it ran', async () => {
    const ai = pending();
    completeText.mockReturnValue(ai.promise);
    const result = send([report], [[{ aiActionId: 'act-research' }]]);
    await vi.waitFor(() => expect(completeText).toHaveBeenCalled());
    row = destination({ enabled: false });
    ai.release('Late.');
    await result;
    expect(messagesSent()).toHaveLength(1);
    expect(logs.warn).toHaveBeenCalledWith(`Telegram AI analysis for message m2 not sent: destination ${DEFAULT_ID} was disabled, deleted or moved`);
    row = destination();
    const moved = pending();
    completeText.mockReturnValue(moved.promise);
    const again = send([report], [[{ aiActionId: 'act-research' }]]);
    await vi.waitFor(() => expect(completeText).toHaveBeenCalledTimes(2));
    row = destination({ chat_id: '-100999' });
    moved.release('Late again.');
    await again;
    expect(messagesSent()).toHaveLength(2);
    expect(messagesSent().some(b => b.reply_parameters)).toBe(false);
  });

  it('uses the default output limit when the AI settings predate it, and the one-line summary without an action', async () => {
    loadAiConfig.mockResolvedValue({ enabled: true, features: {} });
    await send([report], [[{ aiActionId: 'act-research' }]]);
    expect(completeText.mock.calls[0][1].maxTokens).toBe(2048);
    await send([report]);
    expect(completeText.mock.calls[1][1].maxTokens).toBe(200);
    expect(promptOf(completeText.mock.calls[1])).toContain('Condense this email into ONE line');
  });

  it('falls back to the one-line summary, with a warning, when the action was deleted', async () => {
    prefs.ai_actions = [];
    await send([report], [[{ aiActionId: 'act-research' }]]);
    expect(logs.warn).toHaveBeenCalledWith('Telegram notify rule uses AI action act-research, which no longer exists; sending a one-line summary');
    expect(edits()[0].text).toContain('<i>Alice asks for the Q3 numbers by Friday.</i>');
  });

  it('gives up on a one-line summary after 10 seconds, whatever the AI settings say', async () => {
    vi.useFakeTimers();
    loadAiConfig.mockResolvedValue({ autoSummary: { maxTokens: 2048, timeoutSeconds: 120 } });
    completeText.mockImplementation((_messages, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    const result = send([report]);
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesSent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
    expect(edits()).toEqual([]);
    expect(logs.warn).toHaveBeenCalledWith('Telegram AI summary failed for user u1: AI summary timed out after 10 s');
  });

  it('normalizes line breaks and leaves Markdown for the converter', () => {
    expect(cleanAiText('**a < b** and snake__case\r\n\r\n\r\n**d**')).toBe('**a < b** and snake__case\n\n**d**');
    expect(cleanAiText(null)).toBe('');
  });
});

describe('second review', () => {
  const GROUP = '-1001234567890';
  const action = { id: 'act-research', label: 'Research note', prompt: 'Explain' };
  const plain = i => ({ ...mail, id: `p${i}`, subject: `Plain ${i}`, snippet: 'Lunch on Friday?' });

  it('sends the count without waiting for the AI of the mail it does not cover', async () => {
    prefs.ai_actions = [action];
    dests = [destination({ batch_limit: 1 })];
    const ai = pending();
    completeText.mockReturnValue(ai.promise);
    const result = send([plain(1), plain(2)], [[], [{ aiActionId: 'act-research' }]]);
    await vi.waitFor(() => expect(messagesSent().map(b => b.text)).toContain('📥 Work &lt;me@work.example&gt; · 2 new messages\n• Alice: Plain 1'));
    ai.release('Done.');
    await result;
  });

  it('drops a queued code message once its destination is disabled and moved during a 429', async () => {
    vi.useFakeTimers();
    const codes = destination({ id: VIP_ID, is_default: false, receives_codes: true, chat_id: GROUP, message_thread_id: '9' });
    dests = [codes];
    fetchMock.mockResolvedValueOnce(fail(429, { parameters: { retry_after: 60 } }));
    const result = send([mail]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    dests = [{ ...codes, enabled: false, chat_id: '-100999' }];
    await vi.advanceTimersByTimeAsync(60_000);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logs.warn).toHaveBeenCalledWith(`Telegram message to destination ${VIP_ID} dropped: it was disabled, deleted or moved to another chat`);
  });

  it('drops a queued summary edit once its destination is disabled during a 429', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async url => (url.endsWith('/editMessageText') && edits().length === 1 ? fail(429, { parameters: { retry_after: 30 } }) : ok()));
    const result = send([note]);
    await vi.advanceTimersByTimeAsync(0);
    expect(edits()).toHaveLength(1);
    row = destination({ enabled: false });
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(edits()).toHaveLength(1);
  });

  it('drops a queued analysis edit once its destination is disabled during a 429, without sending it as a reply', async () => {
    vi.useFakeTimers();
    prefs.ai_actions = [action];
    fetchMock.mockImplementation(async url => (url.endsWith('/editMessageText') && edits().length === 1 ? fail(429, { parameters: { retry_after: 30 } }) : ok()));
    const result = send([note], [[{ aiActionId: 'act-research' }]]);
    await vi.advanceTimersByTimeAsync(0);
    expect(edits()).toHaveLength(1);
    row = destination({ enabled: false });
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(edits()).toHaveLength(1);
    expect(messagesSent()).toHaveLength(1);
    expect(logs.warn).toHaveBeenCalledWith(`Telegram AI analysis for message m1 not sent: destination ${DEFAULT_ID} was disabled, deleted or moved`);
  });

  it('starts AI without waiting for the delivery status to be saved', async () => {
    const lookups = query.getMockImplementation();
    query.mockImplementation((sql, params) => (sql.includes('failures + 1 >= 5') ? new Promise(() => {}) : lookups(sql, params)));
    send([note]);
    await vi.waitFor(() => expect(completeText).toHaveBeenCalled());
  });
});

describe('failures and rate limits', () => {
  // A header wide enough that, with a 3000-character excerpt, the notification passes the 3500 where it is split.
  const wide = { subject: 'S'.repeat(400), fromName: 'N'.repeat(280) };
  const longAnalysis = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行：SPY <支撑> & 阻力，**要点** ${'数据'.repeat(20)}`).join('\n');
  const second = { ...mail, id: 'm9', subject: 'Second mail', snippet: 'Lunch on Friday?' };

  it('keeps the parts already sent when a later part is refused, and still delivers the next mail', async () => {
    vi.useFakeTimers();
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    const long = { ...mail, ...wide, snippet: longAnalysis };
    dests = [destination({ excerpt_length: 3000 })];
    let n = 0;
    fetchMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init.body);
      n += 1;
      if (body.text.startsWith('<i>Part 2</i>')) return fail(400, { description: 'Bad Request: message is too long' });
      return ok(40 + n);
    });
    const result = send([long, second]);
    await vi.runAllTimersAsync();
    const { deliveries } = await result;
    const first = deliveries.find(d => d.messageId === 'm1');
    expect(first).toMatchObject({ sent: [{ message_id: 41 }], error: 'Telegram returned HTTP 400: Bad Request: message is too long' });
    expect(deliveries.find(d => d.messageId === 'm9').sent).toHaveLength(1);
    expect(messagesSent().filter(b => b.text.startsWith('<i>Part 2</i>'))).toHaveLength(1);
  });

  it('anchors the analysis on the first part when a later part failed', async () => {
    vi.useFakeTimers();
    prefs.ai_actions = [{ id: 'a', label: 'Analysis', prompt: 'Explain' }];
    dests = [destination({ excerpt_length: 3000 })];
    completeText.mockResolvedValue('Short analysis.');
    fetchMock.mockImplementation(async (_url, init) => JSON.parse(init.body).text.startsWith('<i>Part 2</i>')
      ? fail(400) : ok(41));
    const result = send([{ ...mail, ...wide, snippet: longAnalysis }], [[{ aiActionId: 'a' }]]);
    await vi.runAllTimersAsync();
    await result;
    expect(messagesSent().find(b => b.reply_parameters)).toMatchObject({ reply_parameters: { message_id: 41 } });
    expect(edits()).toEqual([]);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('not merged into its notification (the notification went out in parts)'));
  });

  it('holds every send of a bot after a 429, in any topic, and sends them all once it passes', async () => {
    vi.useFakeTimers();
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    const GROUP = '-1001234567890';
    const RESEARCH = '00000000-0000-4000-8000-0000000000a1';
    dests = [destination({ chat_id: GROUP, message_thread_id: '6' }), destination({ id: RESEARCH, is_default: false, chat_id: GROUP, message_thread_id: '2', revision: 'rev-r' })];
    let limited = false;
    fetchMock.mockImplementation(async () => {
      if (!limited) { limited = true; return fail(429, { parameters: { retry_after: 60 } }); }
      return ok(fetchMock.mock.calls.length);
    });
    const report = { ...mail, id: 'm2', subject: 'SPY weekly', snippet: 'SPY 600C' };
    const result = send([second, report], [[], [{ destinationId: RESEARCH }]]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const { deliveries } = await result;
    expect(deliveries.map(d => d.sent.length)).toEqual([1, 1]);
    expect(messagesSent().slice(1).map(b => b.message_thread_id).sort()).toEqual([2, 6]);
    expect(logs.warn).toHaveBeenCalledWith("Telegram rate limit: holding this bot's messages for 60 s");
  });

  it('puts verification codes at the front of a bot\'s queue', async () => {
    vi.useFakeTimers();
    let limited = false;
    fetchMock.mockImplementation(async () => {
      if (!limited) { limited = true; return fail(429, { parameters: { retry_after: 5 } }); }
      return ok();
    });
    const first = sendTelegram(TOKEN, { chat_id: '42', text: 'first' });
    await vi.advanceTimersByTimeAsync(0);
    const later = sendTelegram(TOKEN, { chat_id: '42', text: 'later' });
    const code = sendTelegram(TOKEN, { chat_id: '42', text: 'code' }, { urgent: true });
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all([first, later, code]);
    expect(sentTexts().map(b => b.text)).toEqual(['first', 'code', 'first', 'later']);
  });

  it('retries network errors three times, records the error and never logs the token', async () => {
    vi.useFakeTimers();
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    fetchMock.mockResolvedValue(fail(502));
    const result = send();
    await vi.runAllTimersAsync();
    expect((await result).deliveries[0]).toMatchObject({ sent: [], error: 'Telegram returned HTTP 502: nope' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), [DEFAULT_ID, 'rev-1', 'Telegram returned HTTP 502: nope']);
    expect(JSON.stringify([...logs.warn.mock.calls, ...logs.info.mock.calls])).not.toContain(TOKEN.split(':')[1]);
  });

  it('does not retry other refusals', async () => {
    fetchMock.mockResolvedValue(fail(401, { description: 'Unauthorized' }));
    await expect(sendTelegram(TOKEN, { chat_id: '42', text: 'x' })).rejects.toThrow('Telegram returned HTTP 401: Unauthorized');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('hides anything shaped like a bot token in Telegram\'s error text', async () => {
    fetchMock.mockResolvedValue(fail(400, { description: `Bad Request: bot ${TOKEN} cannot post here` }));
    const result = await sendTelegramAlert('u1', 'MailFlow test notification');
    expect(result.error).toBe('Telegram returned HTTP 400: Bad Request: bot [redacted] cannot post here');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), [DEFAULT_ID, 'rev-1', result.error]);
    expect(JSON.stringify(logs.warn.mock.calls)).not.toContain(TOKEN.split(':')[1]);
    expect(redactTokens('id 123456789:AAAAAAAAAAAAAAAAAAAAAAAA ok')).toBe('id [redacted] ok');
  });
});

describe('plain text alerts', () => {
  it('sends unescaped text without a parse mode, clipped to the limit', async () => {
    await sendTelegramAlert('u1', `IMAP <sync> stalled & ${'x'.repeat(5000)}`);
    const [body] = sentTexts();
    expect(body.parse_mode).toBeUndefined();
    expect(body.text.startsWith('IMAP <sync> stalled & ')).toBe(true);
    expect(body.text.length).toBe(TELEGRAM_TEXT_LIMIT);
  });
});

describe('rule routing', () => {
  const vip = () => destination({ id: VIP_ID, name: 'Research', is_default: false, bot_token: `encrypted:${VIP_TOKEN}`, chat_id: '-100777', revision: 'rev-2' });
  beforeEach(() => { dests = [row, vip()]; });
  const report = { ...mail, id: 'm2', fromEmail: 'research@broker.example', subject: 'SPY weekly options', snippet: 'SPY 600C into CPI' };

  it('sends mail a rule routes to its destination there, and other mail to the default', async () => {
    await send([mail, report], [[], [{ destinationId: VIP_ID, label: 'VIP' }]]);
    expect(sentTo(TOKEN).filter(b => b.text.includes('Your login'))).toHaveLength(1);
    const [vipBody] = sentTo(VIP_TOKEN);
    expect(vipBody.chat_id).toBe('-100777');
    expect(vipBody.text).toMatch(/^🏷 <b>VIP<\/b>\n📥/);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), [VIP_ID, 'rev-2', null]);
  });
  it('sends a message once per chat however many rules name it', async () => {
    await send([report], [[{ destinationId: VIP_ID, label: 'First' }, { destinationId: VIP_ID, label: 'Second' }, {}, { label: 'Default again' }]]);
    expect(sentTo(VIP_TOKEN).filter(b => b.text.includes('📥'))).toHaveLength(1);
    expect(sentTo(VIP_TOKEN)[0].text).toContain('First');
    expect(sentTo(TOKEN).filter(b => b.text.includes('📥'))).toHaveLength(1);
  });
  it('skips, with a warning, a destination a rule names that no longer exists, instead of the default', async () => {
    const result = await send([report], [[{ destinationId: '00000000-0000-4000-8000-00000000dead' }]]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: 'disabled' });
    expect(logs.warn).toHaveBeenCalledWith('Telegram destination 00000000-0000-4000-8000-00000000dead named by a notify rule no longer exists; skipping it');
    await send([mail, report], [[], [{ destinationId: '00000000-0000-4000-8000-00000000dead' }]]);
    expect(sentTo(TOKEN).filter(b => b.text.includes('📥'))).toEqual([expect.objectContaining({ text: expect.stringContaining('Your login') })]);
  });
  it('finds a destination a rule names in upper case', async () => {
    const id = 'abcdef00-0000-4000-8000-00000000beef';
    dests = [row, { ...vip(), id }];
    await send([report], [[{ destinationId: id.toUpperCase() }]]);
    expect(sentTo(VIP_TOKEN)).toHaveLength(1);
    expect(sentTo(TOKEN)).toHaveLength(0);
  });
  it('skips a disabled destination, or one whose token cannot be read, without touching the others', async () => {
    dests[1].enabled = false;
    await send([mail, report], [[], [{ destinationId: VIP_ID }]]);
    expect(sentTo(VIP_TOKEN)).toHaveLength(0);
    dests = [row, vip()];
    dests[1].bot_token = 'encrypted:';
    const result = await send([mail, report], [[], [{ destinationId: VIP_ID }]]);
    expect(result.deliveries.map(d => d.destinationId)).toEqual([DEFAULT_ID]);
    expect(logs.warn).toHaveBeenCalledWith(`Telegram destination ${VIP_ID} skipped for user u1: Invalid stored credential`);
  });
  it('does not call AI for mail a rule turned AI off for', async () => {
    await send([report], [[{ destinationId: VIP_ID, ai: 'off' }]]);
    expect(completeText).not.toHaveBeenCalled();
    expect(getUserAiAccess).not.toHaveBeenCalled();
  });
  it('applies each destination\'s excerpt length', async () => {
    dests = [destination({ excerpt_length: 10 })];
    await send([{ ...mail, snippet: 'abcdefghijklmnopqrstuvwxyz' }]);
    expect(messagesSent()[0].text).toContain('<blockquote>abcdefghi…</blockquote>');
  });
});

describe('long messages', () => {
  const longAnalysis = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行：SPY <支撑> & 阻力，**要点** ${'数据'.repeat(20)}`).join('\n');

  it('splits a long analysis by line into replies under the limit, each valid HTML with continuation marks', async () => {
    vi.useFakeTimers();
    dests = [destination({ chat_id: '-1001234567890', message_thread_id: '77' })];
    prefs.ai_actions = [{ id: 'a', label: 'Analysis', prompt: 'Explain' }];
    completeText.mockResolvedValue(longAnalysis);
    counting();
    const result = send([note], [[{ aiActionId: 'a' }]]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(PART_GAP_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    expect((await result).deliveries[0].replies.length).toBeGreaterThan(1);
    const [, ...replies] = messagesSent();
    expect(replies.every(b => b.message_thread_id === 77 && b.reply_parameters.message_id === 1)).toBe(true);
    replies.map(b => b.text).forEach((text, i, texts) => {
      expect(visibleLength(text)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
      expect(telegramHtmlProblem(text)).toBeNull();
      if (i < texts.length - 1) expect(text.endsWith('\n<i>(continued)</i>')).toBe(true);
      if (i > 0) expect(text.startsWith(`<i>Part ${i + 1}</i>\n`)).toBe(true);
    });
  });
  it('labels the parts in the user\'s language', () => {
    const parts = telegramParts(`<b>${'中'.repeat(3000)}</b>\n${'文'.repeat(3000)}`, { language: 'zhCN' });
    expect(parts).toHaveLength(2);
    expect(parts[0].endsWith('\n<i>（未完待续）</i>')).toBe(true);
    expect(parts[1].startsWith('<i>第 2 部分</i>\n')).toBe(true);
  });

  it('closes and reopens tags cut across parts, and never cuts an entity or a surrogate pair', () => {
    const html = `<blockquote>${'a &amp; 😀 '.repeat(800)}</blockquote>\n<b>${'x'.repeat(5000)}</b>`;
    const pieces = splitTelegramHtml(html, 1000);
    expect(pieces.length).toBeGreaterThan(5);
    for (const piece of pieces) {
      expect(visibleLength(piece)).toBeLessThanOrEqual(1000);
      expect(telegramHtmlProblem(piece)).toBeNull();
    }
    expect(pieces.join('').replace(/<\/?[a-z]+>/g, '')).toBe(html.replace(/<\/?[a-z]+>/g, '').replace(/\n/g, ''));
  });

  it('cuts at a line break when one fits', () => {
    const pieces = splitTelegramHtml(`${'a'.repeat(60)}\n${'b'.repeat(60)}`, 100);
    expect(pieces).toEqual(['a'.repeat(60), 'b'.repeat(60)]);
    expect(splitTelegramHtml('short')).toEqual(['short']);
  });

  it('sends one clipped reply when the destination does not split', async () => {
    dests = [destination({ split_long: false })];
    prefs.ai_actions = [{ id: 'a', label: 'Analysis', prompt: 'Explain' }];
    completeText.mockResolvedValue(longAnalysis);
    await send([note], [[{ aiActionId: 'a' }]]);
    expect(messagesSent()).toHaveLength(2);
    const reply = messagesSent()[1].text;
    expect(visibleLength(reply)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    expect(reply.endsWith('\n…')).toBe(true);
    expect(telegramHtmlProblem(reply)).toBeNull();
  });
});

describe('forum topics', () => {
  const GROUP = '-1001234567890';
  const topic = (id, thread, fields = {}) => destination({ id, is_default: false, chat_id: GROUP, message_thread_id: thread, revision: `rev-${id}`, ...fields });
  const RESEARCH = '00000000-0000-4000-8000-0000000000a1';
  const CODES = '00000000-0000-4000-8000-0000000000a2';
  const report = { ...mail, id: 'm2', subject: 'SPY weekly options', snippet: 'SPY 600C' };
  beforeEach(() => { getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false }); });

  it('sends to the destination\'s topic, and to the main chat without one', async () => {
    dests = [destination({ chat_id: GROUP }), topic(RESEARCH, '15')];
    await send([mail, report], [[], [{ destinationId: RESEARCH }]]);
    expect(messagesSent().find(b => b.text.includes('Your login'))).not.toHaveProperty('message_thread_id');
    expect(messagesSent().find(b => b.text.includes('SPY weekly'))).toMatchObject({ chat_id: GROUP, message_thread_id: 15 });
  });
  it('sends once per chat and topic, even through two destinations sharing them', async () => {
    dests = [destination({ chat_id: GROUP }), topic(RESEARCH, '15'), topic(CODES, '15', { name: 'Copy' }), topic('00000000-0000-4000-8000-0000000000a3', '16')];
    await send([report], [[{ destinationId: RESEARCH }, { destinationId: CODES }, { destinationId: '00000000-0000-4000-8000-0000000000a3' }]]);
    expect(messagesSent().map(b => b.message_thread_id).sort()).toEqual([15, 16]);
  });
  it('a disabled destination does not take the place of an enabled one for the same topic', async () => {
    dests = [destination({ chat_id: GROUP }), topic(RESEARCH, '15', { enabled: false }), topic(CODES, '15')];
    await send([report], [[{ destinationId: RESEARCH }, { destinationId: CODES }]]);
    expect(messagesSent()).toEqual([expect.objectContaining({ message_thread_id: 15 })]);
  });
  it('does not retry a missing topic, records it on that destination only, and still delivers elsewhere', async () => {
    dests = [destination({ chat_id: GROUP }), topic(RESEARCH, '999')];
    fetchMock.mockImplementation(async (_url, init) => JSON.parse(init.body).message_thread_id === 999
      ? fail(400, { description: 'Bad Request: message thread not found' }) : ok());
    await send([mail, report], [[], [{ destinationId: RESEARCH }]]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), [RESEARCH, `rev-${RESEARCH}`, 'Telegram returned HTTP 400: Bad Request: message thread not found']);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), [DEFAULT_ID, 'rev-1', null]);
  });
  it('sends the test message to the topic and returns Telegram\'s error', async () => {
    dests = [destination({ chat_id: GROUP }), topic(RESEARCH, '999')];
    fetchMock.mockResolvedValue(fail(400, { description: 'Bad Request: message thread not found' }));
    expect(await sendTelegramAlert('u1', 'MailFlow test notification', RESEARCH))
      .toEqual({ id: RESEARCH, error: 'Telegram returned HTTP 400: Bad Request: message thread not found', sent: [] });
    expect(sentTexts()[0]).toMatchObject({ chat_id: GROUP, message_thread_id: 999 });
  });
  it('saves a topic id and clears it with null', async () => {
    const client = { query: vi.fn(async sql => ({ rows: sql.startsWith('SELECT') ? [row] : sql.includes('RETURNING') ? [{ ...row, message_thread_id: '15' }] : [] })) };
    withTransaction.mockImplementation(fn => fn(client));
    expect((await updateDestination('u1', DEFAULT_ID, { chatId: GROUP, threadId: 15 })).threadId).toBe(15);
    expect(client.query.mock.calls.find(([sql]) => sql.trim().startsWith('UPDATE'))[1]).toEqual([DEFAULT_ID, 'u1', false, false, GROUP, 15]);
    await updateDestination('u1', DEFAULT_ID, { threadId: null });
    expect(client.query.mock.calls.filter(([sql]) => sql.trim().startsWith('UPDATE'))[1][0]).toContain('message_thread_id = $5');
  });
});


describe('no AI for mail with a verification code', () => {
  const CODES = '00000000-0000-4000-8000-0000000000c1';
  const action = { id: 'act-research', label: 'Research note', prompt: 'Explain' };
  const codes = () => destination({ id: CODES, name: 'Codes', is_default: false, receives_codes: true, message_thread_id: '9', revision: 'rev-codes' });
  const noAi = () => {
    expect(getUserAiAccess).not.toHaveBeenCalled();
    expect(completeText).not.toHaveBeenCalled();
    expect(edits()).toEqual([]);
  };
  beforeEach(() => { prefs.ai_actions = [action]; counting(); });

  for (const [name, route] of [
    ['the one-line summary', {}],
    ['a rule that turned AI on', { ai: 'on' }],
    ['a rule\'s AI action', { ai: 'on', aiActionId: 'act-research' }],
  ]) {
    it(`sends the code and skips ${name}`, async () => {
      await send([mail], [[route]]);
      expect(messagesSent()).toHaveLength(1);
      expect(messagesSent()[0].text).toContain('<code>482913</code>');
      noAi();
    });
  }
  it('finds the code in the stored body and skips the AI action', async () => {
    bodies = [{ id: 'm1', body_text: 'Please sign in with code 7Q4ZK9 below.' }];
    await send([{ ...mail, snippet: 'Hello,' }], [[{ aiActionId: 'act-research' }]]);
    expect(messagesSent()[0].text).toContain('<code>7Q4ZK9</code>');
    noAi();
  });
  it('skips AI for the code destination\'s copy of mail a rule routes with an AI action', async () => {
    dests = [destination(), codes()];
    await send([mail], [[{ ai: 'on', aiActionId: 'act-research' }]]);
    expect(messagesSent().map(b => b.message_thread_id)).toEqual([9]);
    noAi();
  });
  it('skips AI too when the code destination refuses the mail and it goes where it was routed', async () => {
    dests = [destination(), codes()];
    fetchMock.mockImplementation(async (url, init) => (JSON.parse(init.body).message_thread_id === 9
      ? fail(400, { description: 'Bad Request: message thread not found' }) : ok()));
    await send([mail], [[{ ai: 'on', aiActionId: 'act-research' }]]);
    expect(messagesSent().map(b => b.message_thread_id ?? null)).toEqual([9, null]);
    noAi();
  });
  it('still runs AI for the mail without a code in the same batch', async () => {
    const plain = { ...mail, id: 'm2', subject: 'Weekly digest', snippet: 'Markets were calm this week.' };
    await send([mail, plain]);
    expect(completeText).toHaveBeenCalledTimes(1);
    expect(promptOf(completeText.mock.calls[0])).toContain('Markets were calm');
    expect(edits()).toEqual([expect.objectContaining({ text: expect.stringContaining('Weekly digest') })]);
  });
});

describe('no AI for mail that may carry a code split in groups', () => {
  const action = { id: 'act-research', label: 'Research note', prompt: 'Explain' };
  const codes = () => destination({ id: '00000000-0000-4000-8000-0000000000c1', name: 'Codes', is_default: false, receives_codes: true, message_thread_id: '9', revision: 'rev-codes' });
  const withAction = [[{ ai: 'on', aiActionId: 'act-research' }]];
  const sentFor = async (snippet, routes) => {
    fetchMock.mockClear();
    clearTelegramQueues();
    clearTelegramAnnouncements();
    await send([{ ...mail, snippet }], routes);
    return messagesSent();
  };
  beforeEach(() => { prefs.ai_actions = [action]; counting(); dests = [destination(), codes()]; });

  it.each([
    'Your verification code is 482 913.',
    'Your verification code is 482-913',
    'Your security code: 1234 5678',
    'Your code is\u00a0482\u00a0913',
    'Login code: 482\u202f913',
    'Your code is 48 29 13',
    '验证码：482 913，5分钟内有效',
    '您的验证码是 482–913',
    '验证码：482 913 5分钟内有效',
    '验证码：1234 5678 5分钟内有效',
    '验证码：482\t913',
    '验证码：482  913',
    '验证码\u3000482\u3000913',
    '验证码：482 913 15:30 前有效',
    'OTP: 482 913 30 sec remaining',
    '您的验证码：482 913（5分钟内有效）',
    'Enter this code to sign in.\n\n482 913\n\nIt expires soon.',
    'Your one-time passcode\n  1234 5678  \nDo not share it.',
    '482 913 is your Google verification code',
    '482-913 是您的登录码',
    '482 913\nUse this code to continue.',
    'Use the code below to sign in to your account:\n482 913',
    'Your login code: **** 1234 5678 ****',
    '验证码：482 913。客服电话：010-1234 5678',
    'Your security code for card ending in 1234 is 482 913',
    'Your OTP is 482 913 for card XXXX 1234.',
    'Your verification code is 482 913. Total: USD 1250.',
    '您的安全代码是 482913',
    '您的安全代碼：482 913',
    'Enter the confirmation PIN below: 482913',
    'Your verification pin is 482-913.',
    'Security PIN: 123456',
    '个人识别码 (PIN) 482913',
  ])('gives %j to no AI and sends it as before', async snippet => {
    const before = await sentFor(snippet, [[{ ai: 'off' }]]);
    for (const routes of [[[{}]], withAction]) {
      expect(await sentFor(snippet, routes)).toEqual(before);
    }
    expect(completeText).not.toHaveBeenCalled();
    expect(edits()).toEqual([]);
  });

  it('looks at everything an AI action reads, past where the code search stops', async () => {
    for (const code of ['482913', '482 913']) {
      bodies = [{ id: 'm1', body_text: `${'word '.repeat(4_400)}Your verification code is ${code}.` }];
      await sentFor('Hello,', withAction);
    }
    expect(completeText).not.toHaveBeenCalled();
  });

  // What a line summary reads once white space is closed up, and what a model makes of full-width
  // digits, invisible characters and a number the code search passes over.
  it.each([
    ['a split padded past the reach', `Your verification code: 482${' '.repeat(300)}913`],
    ['padding between keyword and code', `Your verification code${'\u00a0\n'.repeat(300)}482 913`],
    ['padding past what an AI action reads', `${' '.repeat(30_000)}Your verification code is 482 913`],
    ['full-width digits', '您的验证码：４８２　９１３'],
    ['zero-width spaces', 'Your verification code is 4\u200b8\u200b2\u200b9\u200b1\u200b3'],
    ['soft hyphens', 'Your verification code is 48\u00ad29\u00ad13'],
    ['a number after # far down', `${'word '.repeat(4_400)}Your verification code: #482913`],
    ['a zero-width space between keyword and code', 'Your verification code\u200b482 913'],
    ['a byte order mark between keyword and code', 'Your verification code\ufeff482-913'],
    ['combining joiners as padding', `Your verification code${' \u034f\u200c'.repeat(300)}482 913`],
    ['digits of another script', 'OTP: \u0664\u0668\u0662 \u0669\u0661\u0663'],
    ['a full-width keyword', '\uff2f\uff34\uff30 482 913'],
    ['a soft hyphen inside the keyword', 'Your co\u00adde is 482 913'],
    ['a zero-width space as the only gap before the keyword', 'Your\u200bcode\u200b482913x'],
    ['a plural keyword', 'Your recovery codes: 4829 1375'],
    ['a full-width PIN keyword', '\uff30\uff29\uff2e 482913'],
    ['a soft hyphen inside PIN', 'Your P\u00adIN is 482913'],
    ['a PIN touching digits in HTML text', '个人识别码PIN482913'],
    ['a plural PIN keyword', 'Your backup PINs: 4829 1375'],
    ['a zero-width space inside 安全代码', '您的安\u200b全\u200b代\u200b码是 482913'],
  ])('keeps from AI a code hidden by %s', async (_, body) => {
    bodies = [{ id: 'm1', body_text: body }];
    for (const routes of [[[{}]], withAction]) await sentFor('Hello,', routes);
    expect(completeText).not.toHaveBeenCalled();
  });

  it.each([
    ['keywords and numbers apart', `${'OTP '.repeat(3_000)}${'x'.repeat(300)}!${'1234!'.repeat(3_000)}`],
    ['combining marks', '\u0315\u0300'.repeat(15_000)],
  ])('reads 30 000 characters of %s quickly', (_, body) => {
    const started = performance.now();
    mayCarryCode('s', body);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('counts a keyword in the subject for a number that opens the body', async () => {
    await send([{ ...mail, subject: 'Your sign-in code', snippet: 'Here it is: 482 913' }], withAction);
    expect(completeText).not.toHaveBeenCalled();
  });

  it('counts 安全代码 in the subject for a code that opens the body', async () => {
    await send([{ ...mail, subject: '个人 Microsoft 帐户安全代码', snippet: '使用下面的内容进行验证：4829137' }], withAction);
    expect(completeText).not.toHaveBeenCalled();
  });

  it.each([
    'Please send the Q3 numbers by Friday.',
    'Call us on 400 820 8820 before Friday.',
    'The code review is on Friday, room 12.',
    `Use the code of conduct. ${'word '.repeat(60)}Call 400 820 8820.`,
    'The footprint and Unicode notes: room 4829.',
    'Your shipping tracking 482913 is ready.',
    'Message pinned at 14:30, ref 482913.',
    'Let us spin up build 482913 today.',
    'Share your opinion on ticket 482913.',
    'Your shopping cart has 482913 points.',
    'Pioneer model 482913 release notes.',
    '请妥善保管您的安全代码，切勿透露给他人。',
    'Your confirmation PIN is required to continue.',
    `Your PIN policy changed. ${'word '.repeat(60)}Call 400 820 8820.`,
  ])('still summarizes %j', async snippet => {
    await sentFor(snippet, withAction);
    expect(completeText).toHaveBeenCalledTimes(1);
  });
});

describe('verification code destination', () => {
  const GROUP = '-1001234567890';
  const CODES = '00000000-0000-4000-8000-0000000000c1';
  const VIP = '00000000-0000-4000-8000-0000000000c2';
  const codes = (fields = {}) => destination({ id: CODES, name: 'Codes', is_default: false, receives_codes: true, chat_id: GROUP, message_thread_id: '9', revision: 'rev-codes', ...fields });
  const newsletter = { ...mail, id: 'm3', subject: 'Weekly digest', snippet: 'Nothing to verify here.' };

  it('sends mail with a code that no rule routes once to the code topic and not to the default', async () => {
    dests = [destination({ chat_id: GROUP }), codes()];
    await send([mail]);
    expect(messagesSent()).toHaveLength(1);
    expect(messagesSent()[0]).toMatchObject({ chat_id: GROUP, message_thread_id: 9 });
  });
  it('gives that code message everything the default one had: source, sender, subject, excerpt and code', async () => {
    dests = [destination({ chat_id: GROUP }), codes()];
    await send([mail]);
    const [codeBody] = messagesSent();
    expect(codeBody.message_thread_id).toBe(9);
    expect(codeBody.text).toContain('<b>Work &lt;me@work.example&gt;</b>');
    expect(codeBody.text).toContain('Alice &lt;alice@example.com&gt;');
    expect(codeBody.text).toContain('<b>Your login</b>');
    expect(codeBody.text).toContain('<code>482913</code>');
    expect(codeBody.text).toContain('<blockquote>Your verification code is 482913.');
  });
  it('sends that mail to the default once, with a warning, when the code topic refuses it for good', async () => {
    dests = [destination({ chat_id: GROUP }), codes()];
    fetchMock.mockImplementation(async (url, init) => (JSON.parse(init.body).message_thread_id === 9
      ? fail(400, { description: 'Bad Request: message thread not found' }) : ok()));
    await send([mail]);
    const fallback = messagesSent().filter(b => b.message_thread_id === undefined);
    expect(fallback).toEqual([expect.objectContaining({ chat_id: GROUP, text: expect.stringContaining('<code>482913</code>') })]);
    expect(messagesSent().filter(b => b.message_thread_id === 9)).toHaveLength(1);
    expect(edits()).toEqual([]);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('sending it where it was routed instead'));
  });
  it('sends that mail to the default once when the code destination is disabled before it goes out', async () => {
    dests = [destination({ chat_id: GROUP }), codes()];
    const base = query.getMockImplementation();
    query.mockImplementation(async (sql, params) => (sql.includes('FROM telegram_destinations WHERE id = $1') && params[0] === CODES ? { rows: [] } : base(sql, params)));
    await send([mail]);
    expect(messagesSent()).toEqual([expect.objectContaining({ chat_id: GROUP, text: expect.stringContaining('<code>482913</code>') })]);
    expect(messagesSent()[0]).not.toHaveProperty('message_thread_id');
  });
  it('keeps waiting out a 429 on the code topic instead of sending that mail to the default', async () => {
    vi.useFakeTimers();
    dests = [destination({ chat_id: GROUP }), codes()];
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    fetchMock.mockResolvedValueOnce(fail(429, { parameters: { retry_after: 60 } }));
    const result = send([mail]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await result;
    expect(messagesSent().map(b => b.message_thread_id)).toEqual([9, 9]);
  });
  describe('mail a rule routes elsewhere', () => {
    const work = () => destination({ id: VIP, name: 'Work', is_default: false, chat_id: GROUP, message_thread_id: '5', revision: 'rev-work' });
    beforeEach(() => { dests = [destination({ chat_id: GROUP }), codes(), work()]; });

    it('sends mail with a code only to the code topic, once, headed by the rule\'s label', async () => {
      await send([mail], [[{ destinationId: VIP, label: '公司' }]]);
      expect(messagesSent()).toHaveLength(1);
      expect(messagesSent()[0]).toMatchObject({ chat_id: GROUP, message_thread_id: 9 });
      expect(messagesSent()[0].text.split('\n')[0]).toBe('🏷 <b>公司</b>');
      expect(messagesSent()[0].text).toContain('<code>482913</code>');
    });
    it('sends it to the rule\'s topic once instead when the code topic refuses it for good', async () => {
      fetchMock.mockImplementation(async (url, init) => (JSON.parse(init.body).message_thread_id === 9
        ? fail(400, { description: 'Bad Request: message thread not found' }) : ok()));
      await send([mail], [[{ destinationId: VIP, label: '公司' }]]);
      expect(messagesSent().map(b => b.message_thread_id ?? null)).toEqual([9, 5]);
      expect(messagesSent()[1].text.split('\n')[0]).toBe('🏷 <b>公司</b>');
      expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('sending it where it was routed instead'));
    });
    it('keeps waiting out a 429 on the code topic instead of sending it to the rule\'s topic', async () => {
      vi.useFakeTimers();
      getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
      fetchMock.mockResolvedValueOnce(fail(429, { parameters: { retry_after: 60 } }));
      const result = send([mail], [[{ destinationId: VIP, label: '公司' }]]);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await result;
      expect(messagesSent().map(b => b.message_thread_id)).toEqual([9, 9]);
    });
    it('sends it to the rule\'s topic as before while there is no code destination', async () => {
      dests = [destination({ chat_id: GROUP }), work()];
      await send([mail], [[{ destinationId: VIP, label: '公司' }]]);
      expect(messagesSent()).toEqual([expect.objectContaining({ message_thread_id: 5, text: expect.stringContaining('<code>482913</code>') })]);
    });
    it('sends mail without a code to the rule\'s topic as before', async () => {
      await send([newsletter], [[{ destinationId: VIP, label: '公司' }]]);
      expect(messagesSent()).toEqual([expect.objectContaining({ message_thread_id: 5, text: expect.stringContaining('Weekly digest') })]);
    });
  });
  it('sends mail with a code to the default as before while there is no code destination', async () => {
    dests = [destination({ chat_id: GROUP })];
    await send([mail]);
    expect(messagesSent()).toHaveLength(1);
    expect(messagesSent()[0]).toMatchObject({ chat_id: GROUP });
    expect(messagesSent()[0]).not.toHaveProperty('message_thread_id');
    expect(messagesSent()[0].text).toContain('<code>482913</code>');
  });
  it('does not call AI for the code destination\'s copy', async () => {
    dests = [codes()];
    await send([mail, newsletter]);
    expect(messagesSent()).toHaveLength(1);
    expect(messagesSent()[0].text).toContain('Your login');
    expect(completeText).not.toHaveBeenCalled();
    expect(getUserAiAccess).not.toHaveBeenCalled();
  });
  it('sends nothing there for mail without a code', async () => {
    dests = [destination({ chat_id: GROUP }), codes()];
    await send([newsletter]);
    expect(messagesSent()).toHaveLength(1);
    expect(messagesSent()[0]).not.toHaveProperty('message_thread_id');
  });
  it('sends once when the mail already goes to the same chat and topic with its code', async () => {
    dests = [destination({ chat_id: GROUP, message_thread_id: '9' }), codes()];
    await send([mail]);
    expect(messagesSent()).toHaveLength(1);
    expect(messagesSent()[0].text).toContain('<code>482913</code>');
    dests = [destination({ chat_id: GROUP }), codes(), destination({ id: VIP, is_default: false, chat_id: GROUP, message_thread_id: '9' })];
    fetchMock.mockClear();
    await send([mail], [[{ destinationId: VIP }]]);
    expect(messagesSent().map(b => b.message_thread_id)).toEqual([9]);
  });
  it('sends every code on its own and counts only the other mail when the default is also the code destination', async () => {
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    dests = [codes({ is_default: true, batch_limit: 1 })];
    const code = (i, n) => ({ ...mail, id: `c${i}`, subject: `Code ${i}`, snippet: `Your verification code is ${n}.` });
    const plain = i => ({ ...newsletter, id: `n${i}`, subject: `Plain ${i}` });
    await send([code(1, '111111'), plain(1), plain(2), code(2, '222222'), plain(3)]);
    const texts = messagesSent().map(b => b.text);
    expect(texts.filter(t => t.includes('<code>111111</code>'))).toHaveLength(1);
    expect(texts.filter(t => t.includes('<code>222222</code>'))).toHaveLength(1);
    const count = texts.find(t => t.startsWith('📥 Work &lt;me@work.example&gt; · 3 new messages'));
    expect(count.split('\n').slice(1).map(line => line.split(': ').at(-1))).toEqual(['Plain 1', 'Plain 2']);
    expect(texts.filter(t => t.includes('Plain') && t !== count)).toEqual([expect.stringContaining('Plain 3')]);
    expect(texts).toHaveLength(4);
  });
  it('scans every new message for codes, not only the latest', async () => {
    dests = [destination({ chat_id: GROUP }), codes()];
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    const many = [mail, ...Array.from({ length: 30 }, (_, i) => ({ ...newsletter, id: `n${i}` }))];
    await send(many);
    expect(messagesSent().filter(b => b.message_thread_id === 9)).toEqual([expect.objectContaining({ text: expect.stringContaining('<code>482913</code>') })]);
  });
  it('keeps one code destination per user', async () => {
    const client = { query: vi.fn(async sql => ({ rows: sql.startsWith('SELECT') ? [row] : sql.includes('RETURNING') ? [{ ...row, receives_codes: true }] : [] })) };
    withTransaction.mockImplementation(fn => fn(client));
    expect((await updateDestination('u1', DEFAULT_ID, { receivesCodes: true })).receivesCodes).toBe(true);
    const updates = client.query.mock.calls.filter(([sql]) => sql.trim().startsWith('UPDATE'));
    expect(updates[0][0]).toContain('SET receives_codes = false');
    expect(updates[1][0]).toContain('receives_codes = $5');
  });
});

describe('junk destination', () => {
  const JUNK = '00000000-0000-4000-8000-0000000000d1';
  const CODES = '00000000-0000-4000-8000-0000000000c1';
  const JUNK_TOKEN = `3:${'junk-token-'.repeat(3)}`;
  const junk = (fields = {}) => destination({ id: JUNK, name: 'Junk', is_default: false, receives_junk: true, bot_token: `encrypted:${JUNK_TOKEN}`, chat_id: '-100555', excerpt_length: 1500, revision: 'rev-junk', ...fields });
  const codes = (fields = {}) => destination({ id: CODES, name: 'Codes', is_default: false, receives_codes: true, chat_id: '-100999', revision: 'rev-codes', ...fields });
  const spam = { id: 'j1', accountId: 'acct-1', folder: 'Junk', uid: 51, messageId: '<offer-1@spam.example>', fromName: 'Deals', fromEmail: 'deals@spam.example', subject: 'You won', snippet: `Claim your prize now. ${'Lorem ipsum dolor sit amet. '.repeat(40)}` };
  const codeMail = { id: 'j2', accountId: 'acct-1', folder: 'INBOX', uid: 7, messageId: '<code-1@new.example>', fromName: 'New Service', fromEmail: 'no-reply@new.example', subject: 'Sign in', snippet: 'Your verification code is 731904.' };
  const junkMail = (messages, source = 'folder') => notifyTelegramJunk({ userId: 'u1', accountName: 'Gmail', source, messages });
  const junkSends = () => sentTo(JUNK_TOKEN);
  beforeEach(() => { prefs = { language: 'zhCN', ai_actions: null }; });

  it('sends new mail in Junk to the junk destination, headed by its source, with a short excerpt and no AI', async () => {
    dests = [destination(), junk()];
    await junkMail([spam]);
    expect(messagesSent()).toHaveLength(1);
    const [body] = junkSends();
    expect(body.chat_id).toBe('-100555');
    expect(body.text.split('\n')[0]).toBe('🏷 <b>Gmail 垃圾箱</b>');
    expect(body.text).toContain('Deals &lt;deals@spam.example&gt;');
    expect(body.text).toContain('<b>You won</b>');
    expect(body.text).toContain('Claim your prize now.');
    expect(body.text.length).toBeLessThan(600);
    expect(completeText).not.toHaveBeenCalled();
    expect(getUserAiAccess).not.toHaveBeenCalled();
  });

  it('heads mail MailFlow judged spam as such', async () => {
    dests = [destination(), junk()];
    await junkMail([spam], 'verdict');
    expect(junkSends()[0].text.split('\n')[0]).toBe('🏷 <b>MailFlow 判为垃圾</b>');
  });

  it('sends nothing, not even a code, while no junk destination is chosen', async () => {
    dests = [destination(), codes()];
    expect(await junkMail([spam, codeMail])).toEqual({ skipped: 'disabled' });
    dests = [destination(), codes(), junk({ enabled: false })];
    await junkMail([codeMail]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a code from Junk only to the code destination, marked as from Junk, with the phishing warning', async () => {
    dests = [destination(), codes(), junk()];
    await junkMail([codeMail]);
    expect(junkSends()).toHaveLength(0);
    expect(messagesSent()).toHaveLength(1);
    const [codeBody] = messagesSent();
    expect(codeBody.chat_id).toBe('-100999');
    expect(codeBody.text.split('\n')[0]).toBe('🏷 <b>来自垃圾箱</b>');
    expect(codeBody.text).toContain('<code>731904</code>');
    expect(codeBody.text).toContain('⚠️ 来自垃圾箱，可能是钓鱼，核对发件人后再用');
  });

  it('sends a code from Junk to the junk destination once instead when the code destination refuses it for good', async () => {
    dests = [destination(), codes(), junk()];
    fetchMock.mockImplementation(async url => (url.includes(TOKEN) ? fail(400, { description: 'Bad Request: chat not found' }) : ok()));
    await junkMail([codeMail]);
    expect(junkSends()).toEqual([expect.objectContaining({ text: expect.stringContaining('<code>731904</code>') })]);
    expect(junkSends()[0].text).toContain('⚠️ 来自垃圾箱，可能是钓鱼');
  });

  it('keeps waiting out a 429 on the code destination instead of sending a code from Junk to the junk destination', async () => {
    vi.useFakeTimers();
    dests = [destination(), codes(), junk()];
    fetchMock.mockResolvedValueOnce(fail(429, { parameters: { retry_after: 60 } }));
    const result = junkMail([codeMail]);
    await vi.advanceTimersByTimeAsync(60_000);
    await result;
    expect(junkSends()).toHaveLength(0);
    expect(sentTo(TOKEN).map(b => b.chat_id)).toEqual(['-100999', '-100999']);
  });

  it('warns that a code from Junk or judged spam may be phishing, in the user\'s language', async () => {
    dests = [destination(), codes(), junk()];
    await junkMail([codeMail, spam]);
    const warning = '⚠️ 来自垃圾箱，可能是钓鱼，核对发件人后再用';
    expect(sentTo(TOKEN).find(b => b.chat_id === '-100999').text).toContain(warning);
    expect(junkSends().map(b => b.text)).toEqual([expect.stringContaining('You won')]);
    expect(junkSends()[0].text).not.toContain('⚠️');
    clearTelegramAnnouncements();
    fetchMock.mockClear();
    prefs = { language: 'en', ai_actions: null };
    await junkMail([codeMail], 'verdict');
    expect(sentTo(TOKEN).find(b => b.chat_id === '-100999').text).toContain('⚠️ Marked as spam: may be phishing. Check the sender before using it.');
  });

  it('sends a message once whichever source reports it, and two messages sharing a Message-ID each', async () => {
    dests = [destination(), codes(), junk()];
    await junkMail([codeMail], 'verdict');
    await junkMail([codeMail], 'verdict');
    expect(junkSends()).toHaveLength(0);
    expect(sentTo(TOKEN).filter(b => b.chat_id === '-100999')).toHaveLength(1);
    await junkMail([{ ...codeMail, id: 'j3', uid: 8, snippet: 'Your verification code is 158291.' }], 'verdict');
    expect(junkSends()).toHaveLength(0);
    expect(sentTo(TOKEN).filter(b => b.chat_id === '-100999').map(b => b.text))
      .toEqual([expect.stringContaining('731904'), expect.stringContaining('158291')]);
  });

  it('sends again from the next source when a delivery failed', async () => {
    dests = [destination(), junk()];
    fetchMock.mockResolvedValueOnce(fail(400));
    const first = await junkMail([spam], 'verdict');
    expect(first.deliveries[0]).toMatchObject({ sent: [], error: expect.stringContaining('400') });
    const second = await junkMail([spam], 'folder');
    expect(second.deliveries[0].sent).toHaveLength(1);
  });

  it('records nothing for codes while no junk destination is chosen: the code path is as before', async () => {
    dests = [destination(), codes()];
    await send([codeMail]);
    await send([codeMail]);
    expect(sentTo(TOKEN).filter(b => b.chat_id === '-100999')).toHaveLength(2);
  });

  it('drops a queued junk message, with a warning, once its destination is no longer the junk destination', async () => {
    const junkRow = junk();
    dests = [destination(), junkRow];
    const gate = pending();
    fetchMock.mockImplementationOnce(() => gate.promise);
    const head = sendTelegram(JUNK_TOKEN, { chat_id: '-100555', text: 'queue head' });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const queued = junkMail([spam]);
    await vi.waitFor(() => expect(query.mock.calls.some(([sql]) => sql.includes('FROM messages'))).toBe(true));
    junkRow.receives_junk = false;
    gate.release(ok());
    await Promise.all([head, queued]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('no longer the junk destination'));
  });

  it('drops a queued code message once its destination is no longer the code destination, and sends it to the junk destination instead', async () => {
    const codeRow = codes();
    dests = [destination(), codeRow, junk()];
    const gate = pending();
    fetchMock.mockImplementation(async url => (url.includes(TOKEN) && fetchMock.mock.calls.length === 1 ? gate.promise : ok()));
    const head = sendTelegram(TOKEN, { chat_id: '-100999', text: 'queue head' });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const queued = junkMail([codeMail]);
    await vi.waitFor(() => expect(query.mock.calls.some(([sql]) => sql.includes('FROM messages'))).toBe(true));
    codeRow.receives_codes = false;
    gate.release(ok());
    await Promise.all([head, queued]);
    expect(sentTo(TOKEN)).toHaveLength(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('no longer the code destination'));
    expect(junkSends()).toEqual([expect.objectContaining({ text: expect.stringContaining('<code>731904</code>') })]);
  });

  it('does not send a code to the code destination twice when the Inbox notification already did', async () => {
    dests = [destination(), codes(), junk()];
    await send([codeMail]);
    expect(sentTo(TOKEN).filter(b => b.chat_id === '-100999')).toHaveLength(1);
    await junkMail([codeMail], 'verdict');
    expect(junkSends()).toHaveLength(1);
    expect(sentTo(TOKEN).filter(b => b.chat_id === '-100999')).toHaveLength(1);
  });

  it('sends once when the junk destination is also the code destination', async () => {
    dests = [destination(), junk({ receives_codes: true })];
    await junkMail([codeMail]);
    expect(messagesSent()).toHaveLength(1);
    expect(junkSends()[0].text).toContain('<code>731904</code>');
  });

  describe('Inbox mail MailFlow judges spam', () => {
    const ham = { ...spam, id: 'h1', messageId: '<ham-1@ok.example>', subject: 'Lunch', snippet: 'See you at noon.' };
    const inbox = (alertMessages, verdicts) => notifyTelegram({ userId: 'u1', accountName: 'Gmail', alertMessages, routes: [], spamVerdicts: new Map(Object.entries(verdicts)) });

    it('goes only to the junk destination: no ordinary notification, and its code comes from there', async () => {
      dests = [destination(), codes(), junk()];
      await inbox([codeMail, ham], { j2: Promise.resolve('spam'), h1: Promise.resolve('ham') });
      expect(messagesSent().map(b => b.text)).toEqual([expect.stringContaining('Lunch')]);
      expect(sentTo(TOKEN).filter(b => b.chat_id === '-100999')).toHaveLength(0);
      await junkMail([codeMail], 'verdict');
      expect(sentTo(TOKEN).filter(b => b.chat_id === '-100999')).toEqual([expect.objectContaining({ text: expect.stringContaining('<code>731904</code>') })]);
      expect(junkSends()).toHaveLength(0);
    });

    it('keeps the ordinary notification while no junk destination is chosen', async () => {
      dests = [destination(), codes()];
      await inbox([codeMail, { ...spam, folder: 'INBOX' }], { j2: Promise.resolve('spam'), j1: Promise.resolve('spam') });
      expect(sentTo(TOKEN).map(b => b.chat_id).sort()).toEqual(['-100999', '42']);
    });

    it('sends other mail at once, and waits at most 2 seconds for a message\'s own verdict', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      dests = [destination(), junk()];
      const result = inbox([codeMail, ham], { j2: new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(0);
      expect(messagesSent().map(b => b.text)).toEqual([expect.stringContaining('Lunch')]);
      await vi.advanceTimersByTimeAsync(1999);
      expect(messagesSent()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(messagesSent().map(b => b.text)).toEqual([expect.stringContaining('Lunch'), expect.stringContaining('Sign in')]);
      expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('spam verdict'));
    });

    it('never sends mail already judged spam as ordinary mail when another verdict times out', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      dests = [destination(), junk()];
      const result = inbox([codeMail, ham], { j2: Promise.resolve('spam'), h1: new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(2000);
      await result;
      expect(messagesSent().map(b => b.text)).toEqual([expect.stringContaining('Lunch')]);
    });
  });

  it('keeps one junk destination per user', async () => {
    const client = { query: vi.fn(async sql => ({ rows: sql.startsWith('SELECT') ? [row] : sql.includes('RETURNING') ? [{ ...row, receives_junk: true }] : [] })) };
    withTransaction.mockImplementation(fn => fn(client));
    expect((await updateDestination('u1', DEFAULT_ID, { receivesJunk: true })).receivesJunk).toBe(true);
    const updates = client.query.mock.calls.filter(([sql]) => sql.trim().startsWith('UPDATE'));
    expect(updates[0][0]).toContain('SET receives_junk = false');
    expect(updates[1][0]).toContain('receives_junk = $5');
  });
});

describe('destination settings', () => {
  let client;
  beforeEach(() => {
    client = { query: vi.fn(async sql => ({ rows: sql.startsWith('SELECT') ? (dests || [row]) : sql.includes('RETURNING') ? [{ ...row, id: VIP_ID }] : [] })) };
    withTransaction.mockImplementation(fn => fn(client));
  });
  const sqlCalls = prefix => client.query.mock.calls.filter(([sql]) => sql.trim().startsWith(prefix));

  it('lists destinations without their tokens', async () => {
    const settings = await getTelegram('u1');
    expect(settings).toEqual({ destinations: [{
      id: DEFAULT_ID, name: 'Telegram', isDefault: true, receivesCodes: false, receivesJunk: false, enabled: true, tokenConfigured: true, chatId: '42', threadId: null,
      excerptLength: 1500, splitLong: true, batchLimit: 5, markReadAfterPush: false, archiveAfterDays: null, failures: 0, lastError: null,
    }] });
    expect(JSON.stringify(settings)).not.toContain(TOKEN.split(':')[1]);
  });

  it('saves the days after which read mail it announced is archived, or none', async () => {
    await updateDestination('u1', DEFAULT_ID, { archiveAfterDays: 7 });
    expect(sqlCalls('UPDATE').at(-1)[0]).toContain('archive_after_days = $5');
    expect(sqlCalls('UPDATE').at(-1)[1].at(-1)).toBe(7);
    await updateDestination('u1', DEFAULT_ID, { archiveAfterDays: null });
    expect(sqlCalls('UPDATE').at(-1)[1].at(-1)).toBe(null);
    for (const bad of [0, -1, 1.5, '7', 3651]) {
      await expect(updateDestination('u1', DEFAULT_ID, { archiveAfterDays: bad })).rejects.toThrow('Archive after must be a whole number of days from 1 to 3650');
    }
  });

  it('encrypts the token of a new destination, and makes the first one the default', async () => {
    dests = [];
    await createDestination('u1', { name: ' Research ', enabled: true, token: VIP_TOKEN, chatId: '-100777', excerptLength: 800 });
    const [[sql, params]] = sqlCalls('INSERT');
    expect(sql).toContain('name, enabled, bot_token, chat_id, excerpt_length');
    expect(params).toEqual(['u1', true, 'Research', true, `encrypted:${VIP_TOKEN}`, '-100777', 800]);
  });

  it('adds later destinations as non-default unless asked, then moves the default', async () => {
    await createDestination('u1', { name: 'Research', token: VIP_TOKEN, chatId: '-100777' });
    expect(sqlCalls('INSERT')[0][1][1]).toBe(false);
    expect(sqlCalls('UPDATE')).toHaveLength(0);
    await createDestination('u1', { name: 'Main', isDefault: true });
    expect(sqlCalls('UPDATE')[0][0]).toContain('SET is_default = false');
    expect(sqlCalls('INSERT')[1][1][1]).toBe(true);
  });

  it('can use the bot of another of the user\'s destinations instead of a new token', async () => {
    await createDestination('u1', { name: 'Research', enabled: true, chatId: '-100777', threadId: 15, botFrom: DEFAULT_ID });
    expect(sqlCalls('SELECT').find(([sql]) => sql.includes('SELECT bot_token'))[1]).toEqual([DEFAULT_ID, 'u1']);
    const [[sql, params]] = sqlCalls('INSERT');
    expect(sql).toContain('bot_token');
    expect(params).toContain(`encrypted:${TOKEN}`);
    await expect(createDestination('u1', { name: 'x', token: TOKEN, botFrom: DEFAULT_ID })).rejects.toThrow('either a bot token');
    await expect(createDestination('u1', { name: 'x', botFrom: 'not-an-id' })).rejects.toThrow('Invalid bot source');
    dests = [];
    await expect(createDestination('u1', { name: 'x', enabled: true, chatId: '1', botFrom: VIP_ID })).rejects.toThrow('Invalid bot source');
    expect(sqlCalls('INSERT')).toHaveLength(1);
  });

  it('rejects malformed settings and enabling without a token or chat', async () => {
    for (const input of [null, [], { name: '' }, { name: 'x', token: 'not a token' }, { name: 'x', chatId: '42; DROP' },
      { name: 'x', enabled: 'yes' }, { name: 'x', url: 'x' }, { name: 'x', threadId: 0 }, { name: 'x', threadId: '5' }, { name: 'x', threadId: 1.5 }, { name: 'x', excerptLength: 5000 }, { name: 'x', batchLimit: 0 }, { token: TOKEN }]) {
      await expect(createDestination('u1', input)).rejects.toMatchObject({ status: 400 });
    }
    await expect(createDestination('u1', { name: 'x', enabled: true, chatId: '42' })).rejects.toThrow('bot token');
    await expect(createDestination('u1', { name: 'x', enabled: true, token: TOKEN })).rejects.toThrow('chat ID');
    expect(sqlCalls('INSERT')).toHaveLength(0);
  });

  it('updates only the caller\'s own destination and resets failures when enabled', async () => {
    await updateDestination('u1', DEFAULT_ID, { enabled: true, splitLong: false });
    expect(sqlCalls('SELECT')[0][1]).toEqual([DEFAULT_ID, 'u1']);
    const [[sql, params]] = sqlCalls('UPDATE');
    expect(sql).toContain('enabled = $5, split_long = $6');
    expect(params).toEqual([DEFAULT_ID, 'u1', false, true, true, false]);
    dests = [];
    await expect(updateDestination('u1', VIP_ID, { name: 'x' })).rejects.toMatchObject({ status: 404 });
    await expect(updateDestination('u1', 'not-an-id', { name: 'x' })).rejects.toMatchObject({ status: 404 });
  });

  it('moves the default only by choosing another one', async () => {
    await expect(updateDestination('u1', DEFAULT_ID, { isDefault: false })).rejects.toThrow('another destination the default');
    dests = [destination({ id: VIP_ID, is_default: false })];
    await updateDestination('u1', VIP_ID, { isDefault: true });
    const updates = sqlCalls('UPDATE');
    expect(updates[0][0]).toContain('SET is_default = false');
    expect(updates[1][1].slice(0, 3)).toEqual([VIP_ID, 'u1', true]);
  });

  it('keeps the default while other destinations remain', async () => {
    await expect(deleteDestination('u1', DEFAULT_ID)).rejects.toThrow('before deleting');
    expect(sqlCalls('DELETE')).toHaveLength(0);
    client.query.mockImplementation(async sql => ({ rows: sql.includes('FOR UPDATE') ? [row] : [] }));
    await deleteDestination('u1', DEFAULT_ID);
    expect(sqlCalls('DELETE')[0][1]).toEqual([DEFAULT_ID, 'u1']);
  });

  it('sends a test alert to the named destination', async () => {
    dests = [row, destination({ id: VIP_ID, is_default: false, bot_token: `encrypted:${VIP_TOKEN}` })];
    await sendTelegramAlert('u1', 'MailFlow test notification', VIP_ID);
    expect(sentTo(VIP_TOKEN)).toHaveLength(1);
    expect(sentTo(TOKEN)).toHaveLength(0);
    await expect(sendTelegramAlert('u1', 'x', '00000000-0000-4000-8000-00000000dead')).rejects.toMatchObject({ status: 404 });
  });
});


describe('chat identity', () => {
  let client;
  beforeEach(() => {
    client = { query: vi.fn(async sql => ({ rows: sql.startsWith('SELECT') ? (dests || [row]) : sql.includes('RETURNING') ? [{ ...row, id: VIP_ID }] : [] })) };
    withTransaction.mockImplementation(fn => fn(client));
  });
  const insertParams = () => client.query.mock.calls.find(([sql]) => sql.trim().startsWith('INSERT'))[1];

  it('stores a chat named by @username or public link under its numeric id', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, result: { id: -1001234567890, type: 'supergroup' } }) });
    await createDestination('u1', { name: 'Group', enabled: true, token: TOKEN, chatId: '@mailflow_group' });
    expect(fetchMock.mock.calls[0][0]).toBe(`https://api.telegram.org/bot${TOKEN}/getChat`);
    expect(sentTexts()[0]).toEqual({ chat_id: '@mailflow_group' });
    expect(insertParams()).toContain('-1001234567890');
    expect(insertParams()).not.toContain('@mailflow_group');
    await updateDestination('u1', DEFAULT_ID, { chatId: 'https://t.me/mailflow_group' });
    expect(sentTexts()[1]).toEqual({ chat_id: '@mailflow_group' });
    expect(fetchMock.mock.calls[1][0]).toBe(`https://api.telegram.org/bot${TOKEN}/getChat`);
  });
  it('keeps a numeric chat id without asking Telegram', async () => {
    await createDestination('u1', { name: 'Group', token: TOKEN, chatId: '-1001234567890' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('refuses a chat Telegram cannot find', async () => {
    fetchMock.mockResolvedValue(fail(400, { description: 'Bad Request: chat not found' }));
    await expect(createDestination('u1', { name: 'Group', token: TOKEN, chatId: '@nobody_here' }))
      .rejects.toMatchObject({ status: 400, message: 'Telegram could not find that chat: Telegram returned HTTP 400: Bad Request: chat not found' });
    expect(client.query).not.toHaveBeenCalled();
    await expect(createDestination('u1', { name: 'Group', chatId: '@nobody_here' })).rejects.toThrow('Configure a bot token');
  });
  it('sends once to a chat saved once by name and once by number', async () => {
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, result: { id: -1001234567890 } }) });
    await createDestination('u1', { name: 'By name', token: TOKEN, chatId: '@mailflow_group' });
    const saved = insertParams()[insertParams().indexOf('-1001234567890')];
    fetchMock.mockResolvedValue(ok());
    fetchMock.mockClear();
    dests = [destination({ chat_id: '-1001234567890' }), destination({ id: VIP_ID, is_default: false, chat_id: saved })];
    await send([mail], [[{}, { destinationId: VIP_ID }]]);
    expect(messagesSent()).toHaveLength(1);
  });
});

describe('deleting a destination', () => {
  it('refuses while inbox rules send to it, naming them', async () => {
    const client = { query: vi.fn(async sql => ({ rows: sql.includes('FROM inbox_rules') ? [{ name: 'Broker research' }, { name: 'VIP' }] : sql.startsWith('SELECT') ? [destination({ id: VIP_ID, is_default: false })] : [] })) };
    withTransaction.mockImplementation(fn => fn(client));
    await expect(deleteDestination('u1', VIP_ID)).rejects.toMatchObject({ status: 409, message: 'Telegram destination is used by inbox rules: Broker research, VIP' });
    const rulesQuery = client.query.mock.calls.find(([sql]) => sql.includes('FROM inbox_rules'));
    expect(rulesQuery[1]).toEqual(['u1', VIP_ID]);
    expect(client.query.mock.calls.some(([sql]) => sql.startsWith('DELETE'))).toBe(false);
  });
});

describe('mark read after push', () => {
  const wide = { subject: 'S'.repeat(400), fromName: 'N'.repeat(280) };
  const GROUP = '-1001234567890';
  const CODES = '00000000-0000-4000-8000-0000000000c1';
  const JUNK = '00000000-0000-4000-8000-0000000000d1';
  const codes = (fields = {}) => destination({ id: CODES, name: 'Codes', is_default: false, receives_codes: true, chat_id: GROUP, message_thread_id: '9', revision: 'rev-codes', ...fields });
  const junk = (fields = {}) => destination({ id: JUNK, name: 'Junk', is_default: false, receives_junk: true, chat_id: '-100555', revision: 'rev-junk', ...fields });
  const plain = i => ({ ...mail, id: `p${i}`, subject: `Plain ${i}`, snippet: 'Lunch on Friday?' });
  const spam = { id: 'j1', accountId: 'acct-1', folder: 'Junk', uid: 51, messageId: '<offer-1@spam.example>', fromName: 'Deals', fromEmail: 'deals@spam.example', subject: 'You won', snippet: 'Claim your prize now.' };
  const marked = () => engine.markReadAfterPush.mock.calls.map(([id]) => id);
  beforeEach(() => {
    engine.markReadAfterPush = vi.fn().mockResolvedValue(undefined);
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
  });

  it('marks the mail read once Telegram accepted the notification, when the destination says so', async () => {
    dests = [destination({ mark_read_after_push: true })];
    await send([plain(1)]);
    expect(marked()).toEqual(['p1']);
  });
  it('leaves the mail unread when the destination does not say so', async () => {
    dests = [destination({ mark_read_after_push: false })];
    await send([plain(1)]);
    expect(messagesSent()).toHaveLength(1);
    expect(marked()).toEqual([]);
  });
  it('leaves the mail unread when Telegram refused the notification', async () => {
    dests = [destination({ mark_read_after_push: true })];
    fetchMock.mockResolvedValue(fail(400));
    await send([plain(1)]);
    expect(marked()).toEqual([]);
  });
  it('marks it read when only the first of several parts went out', async () => {
    vi.useFakeTimers();
    dests = [destination({ mark_read_after_push: true, excerpt_length: 3000 })];
    fetchMock.mockResolvedValueOnce(ok(1)).mockResolvedValue(fail(400));
    const result = send([{ ...plain(1), ...wide, snippet: '&'.repeat(3000) }]);
    await vi.runAllTimersAsync();
    const [delivery] = (await result).deliveries;
    expect(delivery.sent).toHaveLength(1);
    expect(delivery.error).toBeTruthy();
    expect(marked()).toEqual(['p1']);
  });
  it('does not wait for the AI summary, and an edit is not what marks it', async () => {
    getUserAiAccess.mockResolvedValue({ status: { enabled: true, features: {} }, allowed: true });
    dests = [destination({ mark_read_after_push: true })];
    const ai = pending();
    completeText.mockReturnValue(ai.promise);
    const result = send([plain(1)]);
    await vi.waitFor(() => expect(marked()).toEqual(['p1']));
    expect(edits()).toHaveLength(0);
    ai.release('Lunch.');
    await result;
    expect(edits()).toHaveLength(1);
    expect(marked()).toEqual(['p1']);
  });
  it('marks the mail listed in the count message once, along with the mail sent on its own', async () => {
    dests = [destination({ mark_read_after_push: true, batch_limit: 1 })];
    await send([plain(1), plain(2), plain(3)]);
    expect(messagesSent().map(b => b.text)).toContain('📥 Work &lt;me@work.example&gt; · 3 new messages\n• Alice: Plain 1\n• Alice: Plain 2');
    await vi.waitFor(() => expect(marked().sort()).toEqual(['p1', 'p2', 'p3']));
  });
  it('leaves the mail unread when the destination was set not to mark it while the notification waited', async () => {
    dests = [destination({ mark_read_after_push: true })];
    fetchMock.mockImplementation(async () => {
      dests = [destination({ mark_read_after_push: false })];
      return ok();
    });
    await send([plain(1)]);
    expect(messagesSent()).toHaveLength(1);
    expect(marked()).toEqual([]);
    const reread = query.mock.calls.filter(([sql]) => sql.includes('mark_read_after_push FROM telegram_destinations'));
    expect(reread.map(([, params]) => params)).toEqual([[DEFAULT_ID, 'u1']]);
  });
  it('rereads the switch of the destination the code mail actually reached', async () => {
    dests = [destination({ chat_id: GROUP, mark_read_after_push: true }), codes({ mark_read_after_push: true })];
    fetchMock.mockImplementation(async () => {
      dests = [destination({ chat_id: GROUP, mark_read_after_push: true }), codes({ mark_read_after_push: false })];
      return ok();
    });
    await send([mail]);
    expect(messagesSent()).toEqual([expect.objectContaining({ message_thread_id: 9 })]);
    expect(marked()).toEqual([]);
  });
  it('rereads the junk destination\'s switch too', async () => {
    dests = [destination(), junk({ mark_read_after_push: true })];
    fetchMock.mockImplementation(async () => {
      dests = [destination(), junk({ mark_read_after_push: false })];
      return ok();
    });
    await notifyTelegramJunk({ userId: 'u1', accountName: 'Gmail', source: 'folder', messages: [spam] });
    expect(marked()).toEqual([]);
  });
  it('logs a failed mark and still delivers', async () => {
    dests = [destination({ mark_read_after_push: true })];
    engine.markReadAfterPush.mockRejectedValue(new Error('db down'));
    const { deliveries } = await send([plain(1)]);
    expect(deliveries).toEqual([expect.objectContaining({ messageId: 'p1', sent: [{ message_id: 1 }] })]);
    expect(engine.markReadAfterPush).toHaveBeenCalledTimes(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });

  it('follows the code destination for mail that went only to the code topic', async () => {
    dests = [destination({ chat_id: GROUP, mark_read_after_push: false }), codes({ mark_read_after_push: true })];
    await send([mail]);
    expect(messagesSent()).toEqual([expect.objectContaining({ message_thread_id: 9 })]);
    expect(marked()).toEqual(['m1']);
  });
  it('leaves code mail unread when the code destination does not say so, whatever the default says', async () => {
    dests = [destination({ chat_id: GROUP, mark_read_after_push: true }), codes({ mark_read_after_push: false })];
    await send([mail]);
    expect(messagesSent()).toEqual([expect.objectContaining({ message_thread_id: 9 })]);
    expect(marked()).toEqual([]);
  });
  it('follows the destination code mail fell back to when the code topic refused it', async () => {
    const refuseTopic = async (url, init) => (JSON.parse(init.body).message_thread_id === 9 ? fail(400, { description: 'Bad Request: message thread not found' }) : ok());
    fetchMock.mockImplementation(refuseTopic);
    dests = [destination({ chat_id: GROUP, mark_read_after_push: true }), codes({ mark_read_after_push: false })];
    await send([mail]);
    expect(messagesSent().filter(b => b.message_thread_id === undefined)).toHaveLength(1);
    expect(marked()).toEqual(['m1']);

    clearTelegramQueues();
    engine.markReadAfterPush.mockClear();
    fetchMock.mockClear();
    dests = [destination({ chat_id: GROUP, mark_read_after_push: false }), codes({ mark_read_after_push: true })];
    await send([mail]);
    expect(messagesSent().filter(b => b.message_thread_id === undefined)).toHaveLength(1);
    expect(marked()).toEqual([]);
  });

  it('follows the junk destination for mail from Junk, and may mark it read there', async () => {
    dests = [destination({ mark_read_after_push: false }), junk({ mark_read_after_push: true })];
    await notifyTelegramJunk({ userId: 'u1', accountName: 'Gmail', source: 'folder', messages: [spam] });
    expect(marked()).toEqual(['j1']);
  });
  it('leaves mail from Junk unread when the junk destination does not say so', async () => {
    dests = [destination({ mark_read_after_push: true }), junk({ mark_read_after_push: false })];
    await notifyTelegramJunk({ userId: 'u1', accountName: 'Gmail', source: 'verdict', messages: [{ ...spam, folder: 'INBOX' }] });
    expect(marked()).toEqual([]);
  });
  it('marks the junk mail listed in the count message too', async () => {
    dests = [destination(), junk({ mark_read_after_push: true, batch_limit: 1 })];
    const many = [1, 2, 3].map(i => ({ ...spam, id: `j${i}`, uid: 50 + i, messageId: `<offer-${i}@spam.example>` }));
    await notifyTelegramJunk({ userId: 'u1', accountName: 'Gmail', source: 'folder', messages: many });
    expect(messagesSent().map(b => b.text)).toContain('🗑 Gmail Junk · 2 new messages\n• Deals: You won\n• Deals: You won');
    expect(marked().sort()).toEqual(['j1', 'j2', 'j3']);
  });
});

describe('mail above the message limit', () => {
  const CODES = '00000000-0000-4000-8000-0000000000c1';
  const JUNK = '00000000-0000-4000-8000-0000000000d1';
  const limited = (fields = {}) => destination({ batch_limit: 1, mark_read_after_push: true, ...fields });
  const junk = (fields = {}) => destination({ id: JUNK, name: 'Junk', is_default: false, receives_junk: true, chat_id: '-100555', batch_limit: 1, mark_read_after_push: true, ...fields });
  const plain = (i, fields = {}) => ({ ...mail, id: `p${i}`, subject: `Plain ${i}`, snippet: 'Lunch on Friday?', ...fields });
  const spam = (i, fields = {}) => ({ id: `j${i}`, accountId: 'acct-1', folder: 'Junk', uid: 50 + i, messageId: `<offer-${i}@spam.example>`, fromName: 'Deals', fromEmail: 'deals@spam.example', subject: `Offer ${i}`, snippet: 'Claim your prize now.', ...fields });
  const marked = () => engine.markReadAfterPush.mock.calls.map(([id]) => id).sort();
  const pushed = () => query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO telegram_pushes')).map(([, params]) => params[0]).sort();
  const summaries = () => messagesSent().map(b => b.text).filter(t => /^(📥|🗑)[^\n]*new messages/.test(t));
  const run = {
    'new mail': (messages) => send(messages),
    junk: (messages) => notifyTelegramJunk({ userId: 'u1', accountName: 'Gmail', source: 'folder', messages }),
  };
  const make = { 'new mail': plain, junk: spam };
  const destinationsFor = { 'new mail': fields => [limited(fields)], junk: fields => [destination(), junk(fields)] };

  beforeEach(() => {
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    engine.markReadAfterPush = vi.fn().mockResolvedValue();
    counting();
  });

  for (const path of ['new mail', 'junk']) {
    describe(path, () => {
      const batch = (n, fields) => Array.from({ length: n }, (_, i) => make[path](i + 1, fields?.(i + 1)));

      it('escapes sender and subject and keeps each on one line', async () => {
        dests = destinationsFor[path]();
        await run[path]([
          make[path](1, { fromName: 'A <b>&', subject: 'first\r\nsecond </i>' }),
          make[path](2, { fromName: '', fromEmail: 'x@y.example', subject: '' }),
          make[path](3),
        ]);
        expect(summaries()[0].split('\n').slice(1)).toEqual([
          '• A &lt;b&gt;&amp;: first second &lt;/i&gt;', '• x@y.example: (no subject)',
        ]);
      });

      it('marks and records nothing from the list when Telegram refuses it', async () => {
        dests = destinationsFor[path]();
        fetchMock.mockImplementation(async (url, init) => (/new messages/.test(JSON.parse(init.body).text) ? fail(400) : ok()));
        await run[path](batch(3));
        expect(summaries()).toHaveLength(1);
        expect(marked()).toEqual([path === 'junk' ? 'j3' : 'p3']);
        expect(pushed()).toEqual([path === 'junk' ? 'j3' : 'p3']);
      });

      it('says how many did not fit, and leaves those unread and unrecorded', async () => {
        dests = destinationsFor[path]();
        const long = '长'.repeat(400);
        await run[path](batch(60, i => ({ subject: `${i} ${long}`, fromName: `😀${long}` })));
        const [summary] = summaries();
        expect(summaries()).toHaveLength(1);
        expect(visibleLength(summary)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
        const lines = summary.split('\n');
        const listed = lines.filter(l => l.startsWith('• ')).length;
        expect(listed).toBeGreaterThan(5);
        expect(listed).toBeLessThan(59);
        expect(lines.at(-1)).toBe(`<i>…and ${59 - listed} more not listed</i>`);
        const prefix = path === 'junk' ? 'j' : 'p';
        const expected = [...Array.from({ length: listed }, (_, i) => `${prefix}${i + 1}`), `${prefix}60`].sort();
        expect(marked()).toEqual(expected);
        expect(pushed()).toEqual(expected);
      });

      it('records the list but marks nothing when the destination does not mark mail read', async () => {
        dests = destinationsFor[path]({ mark_read_after_push: false });
        await run[path](batch(3));
        expect(marked()).toEqual([]);
        expect(pushed()).toHaveLength(3);
      });

      it('goes on to the next listed message when marking one fails', async () => {
        dests = destinationsFor[path]();
        engine.markReadAfterPush.mockRejectedValue(new Error('db down'));
        await run[path](batch(3));
        expect(engine.markReadAfterPush).toHaveBeenCalledTimes(3);
      });
    });
  }

  it('still sends mail with a code on its own and leaves it out of the list', async () => {
    dests = [limited()];
    await send([plain(1, { snippet: mail.snippet }), plain(2), plain(3)]);
    expect(summaries()).toEqual(['📥 Work &lt;me@work.example&gt; · 2 new messages\n• Alice: Plain 2']);
    expect(messagesSent().filter(b => b.text.includes('<code>482913</code>'))).toHaveLength(1);
    expect(marked()).toEqual(['p1', 'p2', 'p3']);
  });
  it('keeps code mail on the code destination while the rest is listed', async () => {
    dests = [limited(), destination({ id: CODES, name: 'Codes', is_default: false, receives_codes: true, chat_id: '-1009', mark_read_after_push: false })];
    await send([plain(1, { snippet: mail.snippet }), plain(2), plain(3)]);
    expect(summaries()[0]).not.toContain('Plain 1');
    expect(marked()).toEqual(['p2', 'p3']);
  });
});

describe('where a push was accepted', () => {
  const GROUP = '-1001234567890';
  const CODES = '00000000-0000-4000-8000-0000000000c1';
  const JUNK = '00000000-0000-4000-8000-0000000000d1';
  const codes = (fields = {}) => destination({ id: CODES, name: 'Codes', is_default: false, receives_codes: true, chat_id: GROUP, message_thread_id: '9', revision: 'rev-codes', ...fields });
  const junk = (fields = {}) => destination({ id: JUNK, name: 'Junk', is_default: false, receives_junk: true, chat_id: '-100555', revision: 'rev-junk', ...fields });
  const plain = i => ({ ...mail, id: `p${i}`, subject: `Plain ${i}`, snippet: 'Lunch on Friday?' });
  const spam = { id: 'j1', accountId: 'acct-1', folder: 'INBOX', uid: 51, messageId: '<offer-1@spam.example>', fromName: 'Deals', fromEmail: 'deals@spam.example', subject: 'You won', snippet: 'Claim your prize now.' };
  const pushed = () => query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO telegram_pushes')).map(([, params]) => params);
  beforeEach(() => {
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
  });

  it('records the destination once Telegram accepted the notification', async () => {
    await send([plain(1)]);
    expect(pushed()).toEqual([['p1', DEFAULT_ID]]);
  });
  it('records nothing when Telegram refused it', async () => {
    fetchMock.mockResolvedValue(fail(400));
    await send([plain(1)]);
    expect(pushed()).toEqual([]);
  });
  it('records each destination a message reached', async () => {
    dests = [destination(), destination({ id: VIP_ID, is_default: false, chat_id: '43', revision: 'rev-vip' })];
    await send([plain(1)], [[{}, { destinationId: VIP_ID }]]);
    expect(pushed()).toEqual(expect.arrayContaining([['p1', DEFAULT_ID], ['p1', VIP_ID]]));
    expect(pushed()).toHaveLength(2);
  });
  it('records the mail listed in the count message', async () => {
    dests = [destination({ batch_limit: 1 })];
    await send([plain(1), plain(2), plain(3)]);
    expect(pushed().sort()).toEqual([['p1', DEFAULT_ID], ['p2', DEFAULT_ID], ['p3', DEFAULT_ID]]);
  });
  it('records the code destination for mail that went only to the code topic', async () => {
    dests = [destination({ chat_id: GROUP }), codes()];
    await send([mail]);
    expect(pushed()).toEqual([['m1', CODES]]);
  });
  it('records the destination code mail fell back to, not the code topic that refused it', async () => {
    fetchMock.mockImplementation(async (url, init) => (JSON.parse(init.body).message_thread_id === 9 ? fail(400, { description: 'Bad Request: message thread not found' }) : ok()));
    dests = [destination({ chat_id: GROUP }), codes()];
    await send([mail]);
    expect(pushed()).toEqual([['m1', DEFAULT_ID]]);
  });
  it('records the junk destination for mail judged spam, the listed mail included', async () => {
    dests = [destination(), junk({ batch_limit: 1 })];
    const many = [1, 2, 3].map(i => ({ ...spam, id: `j${i}`, uid: 50 + i, messageId: `<offer-${i}@spam.example>` }));
    await notifyTelegramJunk({ userId: 'u1', accountName: 'Gmail', source: 'verdict', messages: many });
    expect(pushed().sort()).toEqual([['j1', JUNK], ['j2', JUNK], ['j3', JUNK]]);
  });
  it('logs a record that fails and still delivers', async () => {
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('INSERT INTO telegram_pushes')) throw new Error('db down');
      return { rows: sql.includes('JOIN users') ? [{ ...row, ...prefs }] : sql.includes('FROM telegram_destinations WHERE id = $1') ? [row].filter(d => d.id === params[0]) : [] };
    });
    const { deliveries } = await send([plain(1)]);
    expect(deliveries).toEqual([expect.objectContaining({ messageId: 'p1', sent: [{ message_id: 1 }] })]);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });
});

describe('one message per AI-analysed mail', () => {
  const action = { id: 'act-research', label: '研报解读', prompt: 'Explain.' };
  const report = { ...mail, id: 'm2', subject: 'SPY weekly options', snippet: 'SPY 600C into CPI, support 590' };
  const html = '<p>SPY 600C into CPI, support 590. <a href="https://research.example.test/feed">Live feed</a></p>';
  const route = [[{ aiActionId: 'act-research', label: '研报' }]];
  beforeEach(() => {
    prefs.ai_actions = [action];
    bodies = [{ id: 'm2', body_text: 'SPY 600C into CPI, support 590. Live feed https://research.example.test/feed', body_html: html, snippet: report.snippet }];
    counting();
  });

  it('sends the excerpt first, then turns that message into its header and the analysis', async () => {
    const ai = pending();
    completeText.mockReturnValue(ai.promise);
    const result = send([report], route);
    await vi.waitFor(() => expect(completeText).toHaveBeenCalled());
    expect(messagesSent()).toHaveLength(1);
    expect(messagesSent()[0].text).toContain('<blockquote>SPY 600C into CPI, support 590. <a href="https://research.example.test/feed">Live feed</a></blockquote>');
    expect(edits()).toEqual([]);
    ai.release('**核心观点**：看多');
    await result;
    expect(messagesSent()).toHaveLength(1);
    expect(edits()).toHaveLength(1);
    expect(edits()[0]).toMatchObject({ chat_id: '42', message_id: 1, parse_mode: 'HTML' });
    expect(edits()[0].text).toBe([
      '🏷 <b>研报</b>', '📥 <b>Work &lt;me@work.example&gt;</b>', '👤 Alice &lt;alice@example.com&gt;', '✉️ <b>SPY weekly options</b>', '',
      '🤖 <b>研报解读</b>', '<b>核心观点</b>：看多',
    ].join('\n'));
    expect(edits()[0].text).not.toContain('blockquote');
  });

  it('keeps the message id, so the push record, mark-as-read and auto-archive still find the mail', async () => {
    engine.markReadAfterPush = vi.fn().mockResolvedValue(undefined);
    dests = [destination({ mark_read_after_push: true, archive_after_days: 30 })];
    const result = await send([report], route);
    expect(result.deliveries).toEqual([{ destinationId: DEFAULT_ID, messageId: 'm2', sent: [{ message_id: 1 }], edited: true }]);
    expect(edits()[0].message_id).toBe(1);
    expect(query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO telegram_pushes')).map(([, params]) => params)).toEqual([['m2', DEFAULT_ID]]);
    expect(engine.markReadAfterPush.mock.calls.map(([id]) => id)).toEqual(['m2']);
  });

  it('sends the analysis as a reply, with a warning, when the merged text would pass the limit', async () => {
    completeText.mockResolvedValue(`${'行情点评，'.repeat(40)}\n`.repeat(30));
    const result = await send([report], route);
    expect(edits()).toEqual([]);
    const [notice, ...rest] = messagesSent();
    expect(notice.text).toContain('<blockquote>');
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.every(b => b.reply_parameters.message_id === 1)).toBe(true);
    expect(result.deliveries[0].replies).toHaveLength(rest.length);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringMatching(/^Telegram AI analysis for message m2 not merged into its notification \(it would show \d+ characters, over Telegram's limit of 4096\); sending it as a reply$/));
  });

  it('sends the analysis as a reply, with a warning, when the edit fails, and leaves the notification as it was', async () => {
    fetchMock.mockImplementation(async url => (url.endsWith('/editMessageText') ? fail(400, { description: 'Bad Request: message can\'t be edited' }) : ok(fetchMock.mock.calls.length)));
    completeText.mockResolvedValue('核心观点：看多');
    const result = await send([report], route);
    expect(edits()).toHaveLength(1);
    const [notice, reply] = messagesSent();
    expect(notice.text).toContain('<blockquote>');
    expect(reply).toMatchObject({ reply_parameters: { message_id: 1 }, text: '🤖 <b>研报解读</b>\n核心观点：看多' });
    expect(result.deliveries[0]).toMatchObject({ messageId: 'm2', replies: [{ message_id: 3 }] });
    expect(result.deliveries[0]).not.toHaveProperty('edited');
    expect(logs.warn).toHaveBeenCalledWith("Telegram AI analysis for message m2 not merged into its notification (editing it failed: Telegram returned HTTP 400: Bad Request: message can't be edited); sending it as a reply");
  });

  it('keeps the excerpt and adds the reason at its end when the AI fails', async () => {
    completeText.mockRejectedValue(new Error('provider down'));
    await send([report], route);
    expect(messagesSent()).toHaveLength(1);
    expect(edits()).toHaveLength(1);
    expect(edits()[0].text).toBe([
      '🏷 <b>研报</b>', '📥 <b>Work &lt;me@work.example&gt;</b>', '👤 Alice &lt;alice@example.com&gt;', '✉️ <b>SPY weekly options</b>', '',
      '<blockquote>SPY 600C into CPI, support 590. <a href="https://research.example.test/feed">Live feed</a></blockquote>', '',
      '🤖 ⚠️ <i>AI analysis failed: provider down</i>',
    ].join('\n'));
    expect(telegramHtmlProblem(edits()[0].text)).toBeNull();
  });

  it('falls back to the failure reply when that edit fails too', async () => {
    fetchMock.mockImplementation(async url => (url.endsWith('/editMessageText') ? fail(400) : ok(fetchMock.mock.calls.length)));
    completeText.mockRejectedValue(new Error('provider down'));
    await send([report], route);
    expect(messagesSent()[1]).toMatchObject({ reply_parameters: { message_id: 1 }, text: '🤖 ⚠️ <i>AI analysis failed: provider down</i>' });
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('not merged into its notification (editing it failed'));
  });

  it('leaves a destination without an AI action as it was: the excerpt, no edit, no reply', async () => {
    await send([report], [[{ ai: 'off', label: '其他' }]]);
    expect(messagesSent()).toHaveLength(1);
    expect(edits()).toEqual([]);
    expect(completeText).not.toHaveBeenCalled();
    expect(messagesSent()[0].text).toContain('<blockquote>');
  });
});

describe('excerpt from the body', () => {
  const read = name => readFileSync(new URL(`./__fixtures__/telegram-format/${name}`, import.meta.url), 'utf8');
  beforeEach(() => { getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false }); });

  it('keeps the link of a plain-text mail that the stored snippet lost', async () => {
    const text = read('company-password.txt');
    const snippet = snippetFromBody(text, '');
    bodies = [{ id: 'm1', body_text: text, body_html: null, snippet }];
    await send([{ ...mail, subject: '【公司系统】登录密码现在可以自己修改了', snippet }]);
    const sent = messagesSent()[0].text;
    expect(snippet).toContain('1. 打开 ，用户名');
    expect(sent).toContain('1. 打开 <a href="https://auth.example.test">https://auth.example.test</a> ，用户名 user01');
    expect(sent).not.toContain('打开 ，');
    expect(telegramHtmlProblem(sent)).toBeNull();
  });

  it.each(['redmine-update', 'gitea-comment'])('shows %s from its HTML, without Markdown symbols', async name => {
    const text = read(`${name}.txt`);
    const htmlBody = read(`${name}.html`);
    const snippet = snippetFromBody(text, htmlBody);
    bodies = [{ id: 'm1', body_text: text, body_html: htmlBody, snippet }];
    await send([{ ...mail, snippet }]);
    const quote = messagesSent()[0].text.split('<blockquote>')[1];
    expect(quote).toBeTruthy();
    expect(quote).not.toMatch(/#{2}|\*/);
    expect(quote.length).toBeLessThan(900);
    expect(telegramHtmlProblem(messagesSent()[0].text)).toBeNull();
  });

  it('shows a body excerpt of at most 200 characters, as the snippet did, and honours a shorter destination length', async () => {
    bodies = [{ id: 'm1', body_text: 'word '.repeat(300), body_html: null, snippet: 'x' }];
    await send([mail]);
    const shown = text => text.split('<blockquote>')[1].replace('</blockquote>', '');
    expect(shown(messagesSent()[0].text)).toHaveLength(200);
    dests = [destination({ excerpt_length: 50 })];
    await send([mail]);
    expect(shown(messagesSent()[1].text)).toHaveLength(50);
    dests = [destination({ excerpt_length: 0 })];
    await send([mail]);
    expect(messagesSent()[2].text).not.toContain('blockquote');
  });
});

describe('length counted as Telegram counts it', () => {
  const visible = html => html.replace(/<[^>]+>/g, '').replace(/&(?:amp|lt|gt|quot);/g, 'x').length; // measured separately from the code under test
  const action = { id: 'act-research', label: '研报解读', prompt: 'Explain.' };
  const report = { ...mail, id: 'm2', subject: 'SPY weekly options', snippet: 'x' };
  const route = [[{ aiActionId: 'act-research', label: '研报' }]];
  const linkBody = query => `<p>${[1, 2, 3].map(n => `<a href="https://example.test/${n}?${query}">Ref ${n}</a>`).join(' ')}</p>`;
  beforeEach(() => { prefs.ai_actions = [action]; counting(); });

  it('sends a short notification with long links as one message, and merges a short analysis into it', async () => {
    bodies = [{ id: 'm2', body_text: null, body_html: linkBody(`${'a=1&'.repeat(140)}b=2`), snippet: 'x' }];
    completeText.mockResolvedValue('短解读');
    await send([report], route);
    expect(messagesSent()).toHaveLength(1);
    expect(messagesSent()[0].text.match(/<a href=/g)).toHaveLength(3);
    expect(edits()).toHaveLength(1);
    expect(edits()[0].text).toContain('短解读');
  });

  it('keeps every link of the excerpt when the destination does not split', async () => {
    dests = [destination({ split_long: false })];
    bodies = [{ id: 'm2', body_text: null, body_html: linkBody(`${'x&'.repeat(280)}y`), snippet: 'x' }];
    prefs.ai_actions = [];
    await send([report], [[{ ai: 'off' }]]);
    const text = messagesSent()[0].text;
    expect(text.match(/<a href=/g)).toHaveLength(3);
    expect(text).toContain('Ref 1</a> <a href=');
    expect(text).not.toMatch(/…<\/blockquote>/);
  });

  it('merges an analysis whose markup is long but whose visible text fits', async () => {
    dests = [destination({ split_long: false })];
    completeText.mockResolvedValue('A & B, '.repeat(400));
    const result = await send([report], route);
    expect(edits()).toHaveLength(1);
    expect(visible(edits()[0].text)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    expect(edits()[0].text.match(/A &amp; B,/g)).toHaveLength(400);
    expect(messagesSent()).toHaveLength(1);
    expect(result.deliveries[0].edited).toBe(true);
  });

  it('cuts parts by what Telegram shows, not by the markup or entities', () => {
    const html = `<b>${'A &amp; B, '.repeat(900)}</b>\n${'<a href="https://example.test/x?q=1&amp;r=2">link</a> '.repeat(300)}`;
    const pieces = splitTelegramHtml(html, 3500);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.length).toBeLessThan(5);
    expect(visibleLength('a &amp; &#128512; <b>😀</b>\n')).toBe(1 + 1 + 1 + 1 + 2 + 1 + 2 + 1);
    for (const piece of pieces) {
      expect(visible(piece)).toBeLessThanOrEqual(3500);
      expect(telegramHtmlProblem(piece)).toBeNull();
    }
    expect(telegramParts(`<a href="https://example.test/${'q'.repeat(2000)}">x</a> short`)).toHaveLength(1);
  });
});

describe('an edit whose answer was lost', () => {
  const action = { id: 'act-research', label: '研报解读', prompt: 'Explain.' };
  const report = { ...mail, id: 'm2', subject: 'SPY weekly options', snippet: 'SPY 600C' };
  const route = [[{ aiActionId: 'act-research', label: '研报' }]];
  const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  beforeEach(() => { prefs.ai_actions = [action]; completeText.mockResolvedValue('核心观点：看多'); vi.useFakeTimers(); });
  const run = async () => {
    const result = send([report], route);
    await vi.runAllTimersAsync();
    return result;
  };
  const respond = editAnswers => {
    let n = 0;
    fetchMock.mockImplementation(async url => {
      if (!url.endsWith('/editMessageText')) return ok(fetchMock.mock.calls.length);
      const answer = editAnswers[Math.min(n++, editAnswers.length - 1)];
      if (answer === 'timeout') throw timeout();
      return answer;
    });
  };
  const notModified = () => fail(400, { description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message' });

  it('counts "message is not modified" after a timeout as the edit having happened, and sends no reply', async () => {
    respond(['timeout', notModified()]);
    const result = await run();
    expect(edits()).toHaveLength(2);
    expect(messagesSent()).toHaveLength(1);
    expect(result.deliveries[0]).toMatchObject({ edited: true });
    expect(result.deliveries[0]).not.toHaveProperty('replies');
    expect(logs.warn).not.toHaveBeenCalledWith(expect.stringContaining('not merged into its notification'));
  });

  it('sends the analysis as a reply, saying the edit is unconfirmed, when every attempt only timed out or failed on the server', async () => {
    respond(['timeout', fail(502), 'timeout']);
    const result = await run();
    expect(edits()).toHaveLength(3);
    expect(messagesSent()).toHaveLength(2);
    expect(messagesSent()[1]).toMatchObject({ reply_parameters: { message_id: 1 }, text: '🤖 <b>研报解读</b>\n核心观点：看多' });
    expect(result.deliveries[0].replies).toHaveLength(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('编辑结果未确认'));
  });

  it('still sends a reply, without the unconfirmed note, when Telegram refused the edit outright', async () => {
    respond([fail(400, { description: "Bad Request: message can't be edited" })]);
    await run();
    expect(edits()).toHaveLength(1);
    expect(messagesSent()).toHaveLength(2);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('not merged into its notification'));
    expect(logs.warn).not.toHaveBeenCalledWith(expect.stringContaining('编辑结果未确认'));
  });
});

describe('the Bot API byte limit', () => {
  const BYTES = 32768;
  const bytes = text => Buffer.byteLength(text);
  const action = { id: 'act-research', label: '研报解读', prompt: 'Explain.' };
  const report = { ...mail, id: 'm2', subject: 'SPY weekly options', snippet: 'x' };
  const refs = Array.from({ length: 40 }, (_, i) => `[Ref ${i + 1}](https://example.test/${'q'.repeat(900)})`).join('\n');
  beforeEach(() => {
    prefs.ai_actions = [action];
    dests = [destination({ chat_id: '-1001234567890', message_thread_id: '77' })];
    // Telegram refuses the text of a message over 32768 bytes before it reads any markup.
    fetchMock.mockImplementation(async (url, init) => {
      const body = JSON.parse(init.body);
      if (typeof body.text === 'string' && bytes(body.text) > BYTES) return fail(400, { description: 'Bad Request: text is too long' });
      return ok(fetchMock.mock.calls.length);
    });
    completeText.mockResolvedValue(refs);
  });

  it('delivers a link-heavy analysis whose markup is long though little of it shows', async () => {
    vi.useFakeTimers();
    const result = send([report], [[{ aiActionId: 'act-research', label: '研报' }]]);
    await vi.runAllTimersAsync();
    const { deliveries } = await result;
    const posted = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).text).filter(Boolean);
    expect(posted.every(text => bytes(text) <= BYTES)).toBe(true);
    expect(deliveries[0]).not.toHaveProperty('error');
    expect(deliveries[0]).not.toHaveProperty('replyError');
    const seen = new Set(posted.flatMap(text => [...text.matchAll(/>Ref (\d+)<\/a>/g)].map(m => m[1])));
    expect(seen.size).toBe(40);
    expect(posted.every(text => telegramHtmlProblem(text) === null)).toBe(true);
  });

  it('keeps every part of a split text under the byte limit, closing and reopening tags included', () => {
    const html = `<b><a href="https://example.test/${'q'.repeat(900)}">${'link '.repeat(3)}</a></b>\n`.repeat(300);
    const pieces = splitTelegramHtml(html, 3500);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(bytes(piece)).toBeLessThanOrEqual(BYTES - 512);
      expect(telegramHtmlProblem(piece)).toBeNull();
    }
    for (const part of telegramParts(html, { language: 'zhCN' })) expect(bytes(part)).toBeLessThanOrEqual(BYTES);
    for (const part of telegramParts(html, { split: false })) expect(bytes(part)).toBeLessThanOrEqual(BYTES);
  });
});

describe('links in the message header', () => {
  const PAGE = 'https://example.com/acme/app/issues/12';
  const action = { id: 'act-gist', label: 'Gist', prompt: 'Sum up.' };
  const issue = {
    ...mail, id: 'm7', messageId: '<acme/app/issues/12@example.com>', fromName: 'Git', fromEmail: 'git@example.com',
    subject: '[acme/app] Keep <tags> & "quotes" (#12)', snippet: 'Please send the Q3 numbers by Friday.',
  };
  const stored = { id: 'm7', message_id: issue.messageId, body_html: `<p>Please send the Q3 numbers.</p><a href="${PAGE}?email_token=SECRET">view it</a>` };
  const ORIGINAL = `🔗 <a href="https://mail.example.org/?m=${encodeURIComponent(issue.messageId)}">Open original mail</a>`;
  const TITLE = `✉️ <a href="${PAGE}"><b>[acme/app] Keep &lt;tags&gt; &amp; "quotes" (#12)</b></a>`;
  beforeEach(() => {
    prefs.ai_actions = [action];
    bodies = [stored];
    vi.stubEnv('APP_URL', 'https://mail.example.org/');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('links the subject to its page and the mail to MailFlow, and keeps both once AI rewrote the message', async () => {
    completeText.mockResolvedValue('Done.');
    await send([issue], [[{ aiActionId: 'act-gist' }]]);
    const [main] = messagesSent();
    const [edit] = edits();
    for (const { text } of [main, edit]) {
      expect(text).toContain(`${TITLE}\n${ORIGINAL}`);
      // The excerpt shows the body's own links as before; the header holds only the bare page.
      expect(text.split('<blockquote>')[0]).not.toContain('SECRET');
      expect(telegramHtmlProblem(text)).toBeNull();
    }
    expect(edit.text).not.toContain('<blockquote>');
  });

  it('keeps both under a one-line summary', async () => {
    await send([issue]);
    expect(edits()[0].text).toContain(`${TITLE}\n${ORIGINAL}`);
    expect(edits()[0].text).toContain('🤖');
  });

  it('adds only the original-mail line to other mail, and nothing without a usable APP_URL', async () => {
    bodies = [];
    await send([note], [[{ ai: 'off' }]]);
    vi.stubEnv('APP_URL', '');
    await send([note], [[{ ai: 'off' }]]);
    vi.stubEnv('APP_URL', 'ftp://mail.example.org');
    await send([note], [[{ ai: 'off' }]]);
    const [linked, unset, unusable] = messagesSent().map(b => b.text);
    expect(unset).toBe(unusable);
    expect(unset).not.toContain('🔗');
    expect(linked.split('\n').filter(line => !line.startsWith('🔗')).join('\n')).toBe(unset);
    expect(linked).toContain('?m=m1">');
  });

  it('refers to a mail by Message-ID, safely encoded, and by row id without one', async () => {
    bodies = [];
    const odd = '<a b"&#%+=?@example.com>';
    await send([{ ...note, messageId: odd }], [[{ ai: 'off' }]]);
    await send([{ ...note, messageId: null }], [[{ ai: 'off' }]]);
    await send([{ ...note, messageId: `<${'x'.repeat(600)}@example.com>` }], [[{ ai: 'off' }]]);
    const refs = messagesSent().map(b => new URL(/🔗 <a href="([^"]+)"/.exec(b.text)[1]).searchParams.get('m'));
    expect(refs).toEqual([odd, 'm1', 'm1']);
    expect(telegramHtmlProblem(messagesSent()[0].text)).toBeNull();
  });

  it('links mail with a code, and mail from Junk', async () => {
    bodies = [];
    await send([{ ...mail, messageId: '<code@example.com>' }]);
    dests = [destination(), destination({ id: VIP_ID, is_default: false, receives_junk: true, chat_id: '-100555' })];
    await notifyTelegramJunk({ userId: 'u1', accountName: 'Gmail', source: 'folder', messages: [{ ...note, id: 'j9', messageId: '<junk@example.com>', accountId: 'acct-1', folder: 'Junk', uid: 3 }] });
    const [code, junk] = messagesSent().map(b => b.text);
    expect(code).toContain('🔑 <code>482913</code>\n🔗 <a href="https://mail.example.org/?m=%3Ccode%40example.com%3E">Open original mail</a>');
    expect(junk).toContain('?m=%3Cjunk%40example.com%3E">Open original mail</a>');
  });

  it('links each listed subject of the overflow message to its mail', async () => {
    dests = [destination({ batch_limit: 1 })];
    bodies = [];
    counting();
    await send([1, 2, 3].map(i => ({ ...note, id: `p${i}`, messageId: `<p${i}@example.com>`, subject: `Plain <${i}>` })), [1, 2, 3].map(() => [{ ai: 'off' }]));
    const list = messagesSent().map(b => b.text).find(t => t.includes('new messages'));
    expect(list.split('\n').slice(1)).toEqual([1, 2].map(i => `• Alice: <a href="https://mail.example.org/?m=%3Cp${i}%40example.com%3E">Plain &lt;${i}&gt;</a>`));
    expect(telegramHtmlProblem(list)).toBeNull();
  });

  it('lists as many mails when their links would not all fit in the byte limit', async () => {
    dests = [destination({ batch_limit: 1 })];
    bodies = [];
    counting();
    const many = Array.from({ length: 200 }, (_, i) => ({ ...note, id: `p${i}`, messageId: `<${'é'.repeat(400)}${i}@example.com>`, fromName: 'A', subject: `S${i}` }));
    const list = async () => {
      fetchMock.mockClear();
      await send(many, many.map(() => [{ ai: 'off' }]));
      return messagesSent().map(b => b.text).find(t => t.includes('new messages'));
    };
    const linked = await list();
    vi.stubEnv('APP_URL', '');
    const bare = await list();
    expect(linked.split('\n')).toHaveLength(bare.split('\n').length);
    expect(linked.replace(/<\/?a[^>]*>/g, '')).toBe(bare);
    const hrefs = [...linked.matchAll(/<a href="([^"]+)">/g)].map(m => new URL(m[1]).searchParams.get('m'));
    expect(hrefs).toHaveLength(linked.split('\n').filter(line => line.startsWith('• ')).length);
    expect(hrefs.some(ref => ref.startsWith('<')) && hrefs.some(ref => /^p\d+$/.test(ref))).toBe(true);
    expect(Buffer.byteLength(linked)).toBeLessThanOrEqual(TELEGRAM_TEXT_BYTES - 16);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./encryption.js', () => ({ isEncrypted: value => value?.startsWith('encrypted:'), encrypt: value => value ? `encrypted:${value}` : value, decrypt: value => value?.replace(/^encrypted:/, '') }));
vi.mock('./aiProvider.js', () => ({ completeText: vi.fn() }));
vi.mock('../plugins/mailEngine.js', () => ({ getMailEngine: vi.fn() }));
vi.mock('./messageBodyStore.js', () => ({ storeFetchedBody: vi.fn() }));
vi.mock('./aiAccess.js', () => ({ getUserAiAccess: vi.fn(), aiFeatureEnabled: (status, feature) => status?.features?.[feature] !== false }));
import { query } from './db.js';
import { completeText } from './aiProvider.js';
import { getUserAiAccess } from './aiAccess.js';
import { getMailEngine } from '../plugins/mailEngine.js';
import { storeFetchedBody } from './messageBodyStore.js';
import { aiLanguageInstruction } from './aiLanguage.js';
import { clip, escapeHtml, extractVerificationCode, notifyTelegram, saveTelegram, getTelegram, sendTelegram, sendTelegramAlert, telegramMessage, TELEGRAM_TEXT_LIMIT } from './telegram.js';

const TOKEN = `1:${'test-token-'.repeat(3)}`;
let row, bodies, fetchMock, engine;
const account = { id: 'acct-1', user_id: 'u1', imap_host: 'imap.qiye.aliyun.com' };
const ok = (id = 1) => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: id } }) });
const fail = (status, extra = {}) => ({ ok: false, status, json: async () => ({ ok: false, error_code: status, description: 'nope', ...extra }) });
const promptOf = ([messages]) => messages.find(m => m.role === 'user').content;
const sentTexts = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  vi.clearAllMocks();
  row = { enabled: true, bot_token: `encrypted:${TOKEN}`, chat_id: '42', revision: 'rev-1', failures: 0, language: 'en' };
  bodies = [];
  query.mockImplementation(async sql => ({ rows: sql.includes('FROM messages') ? bodies : sql.includes('FROM email_accounts') ? [account] : sql.startsWith('SELECT') ? (row ? [row] : []) : [] }));
  engine = { prefetchBodyVerdict: vi.fn().mockReturnValue('yes'), fetchMessageBody: vi.fn() };
  getMailEngine.mockReturnValue(engine);
  storeFetchedBody.mockResolvedValue({ stored: true });
  getUserAiAccess.mockResolvedValue({ status: { enabled: true, features: {} }, allowed: true });
  completeText.mockResolvedValue('Alice asks for the Q3 numbers by Friday.');
  fetchMock = vi.fn().mockResolvedValue(ok());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const mail = { id: 'm1', fromName: 'Alice', fromEmail: 'alice@example.com', subject: 'Your login', snippet: 'Your verification code is 482913. It expires in 10 minutes.' };
const send = (alertMessages = [mail], alertCount = alertMessages.length) => notifyTelegram({ userId: 'u1', accountName: 'Work <me@work.example>', alertMessages, alertCount });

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
  it('sends account, sender, subject, excerpt, code and AI summary as HTML', async () => {
    expect(await send()).toEqual({ sent: [{ message_id: 1 }] });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    const [body] = sentTexts();
    expect(body).toMatchObject({ chat_id: '42', parse_mode: 'HTML' });
    expect(body.text).toContain('<b>Work &lt;me@work.example&gt;</b>');
    expect(body.text).toContain('Alice &lt;alice@example.com&gt;');
    expect(body.text).toContain('<b>Your login</b>');
    expect(body.text).toContain('<blockquote>Your verification code is 482913.');
    expect(body.text).toContain('<code>482913</code>');
    expect(body.text).toContain('<i>Alice asks for the Q3 numbers by Friday.</i>');
    expect(promptOf(completeText.mock.calls[0])).toContain('Your verification code is 482913');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('SET'), ['u1', 'rev-1', null]);
  });
  it('uses the stored body for the code and the summary when the sync already fetched it', async () => {
    bodies = [{ id: 'm1', body_text: 'Hello,\n\nPlease sign in with code 7Q4ZK9 below.' }];
    await send([{ ...mail, snippet: 'Hello,' }]);
    expect(sentTexts()[0].text).toContain('<code>7Q4ZK9</code>');
    expect(promptOf(completeText.mock.calls[0])).toContain('7Q4ZK9');
  });
  it('asks for the summary in the user\'s interface language', async () => {
    row.language = 'zhCN';
    await send();
    const [messages] = completeText.mock.calls[0];
    expect(messages[0]).toEqual({ role: 'system', content: aiLanguageInstruction('zhCN') });
    expect(messages[0].content).toContain('Simplified Chinese');
    expect(messages[1].role).toBe('user');
  });
  it('falls back to English for the summary when the user has no language set', async () => {
    row.language = null;
    await send();
    expect(completeText.mock.calls[0][0][0]).toEqual({ role: 'system', content: aiLanguageInstruction('en') });
  });
  it('omits the summary and still sends when AI is not available to the user', async () => {
    getUserAiAccess.mockResolvedValue({ status: { enabled: false }, allowed: false });
    await send();
    expect(completeText).not.toHaveBeenCalled();
    expect(sentTexts()[0].text).not.toContain('🤖');
    expect(sentTexts()[0].text).toContain('<code>482913</code>');
  });
  it('logs an AI failure, omits the summary and still sends', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    completeText.mockRejectedValue(new Error('provider down'));
    await send();
    expect(warn).toHaveBeenCalledWith('Telegram AI summary failed for user u1:', 'provider down');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentTexts()[0].text).not.toContain('🤖');
    warn.mockRestore();
  });
  it('does nothing while disabled or unconfigured', async () => {
    row.enabled = false;
    expect(await send()).toEqual({ skipped: 'disabled' });
    row = null;
    expect(await send()).toEqual({ skipped: 'disabled' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('sends one message per eligible mail and a count for the rest', async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ ...mail, id: `m${i}`, subject: `Mail ${i}` }));
    await send(many);
    const texts = sentTexts().map(b => b.text);
    expect(texts).toHaveLength(6);
    expect(texts[0]).toBe('📥 Work &lt;me@work.example&gt; · 7 new messages');
    expect(texts[1]).toContain('Mail 2');
    expect(texts[5]).toContain('Mail 6');
  });
  it('retries network errors and 429 with retry_after, then succeeds', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(fail(429, { parameters: { retry_after: 3 } }))
      .mockResolvedValueOnce(ok(9));
    const result = send();
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toEqual({ sent: [{ message_id: 9 }] });
    expect(warn).toHaveBeenCalledWith('Telegram delivery attempt 1 failed, retrying: Telegram request failed');
    expect(warn).toHaveBeenCalledWith('Telegram delivery attempt 2 failed, retrying: Telegram returned HTTP 429: nope');
    warn.mockRestore();
  });
  it('gives up after three attempts, records the error and never logs the token', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValue(fail(502));
    const result = send();
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ error: 'Telegram returned HTTP 502: nope', sent: [] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), ['u1', 'rev-1', 'Telegram returned HTTP 502: nope']);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN.split(':')[1]);
    warn.mockRestore();
  });
  it('does not retry a rejected token or chat', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValue(fail(401, { description: 'Unauthorized' }));
    await expect(sendTelegram(TOKEN, { chat_id: '42', text: 'x' })).rejects.toThrow('Telegram returned HTTP 401: Unauthorized');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('bodies not fetched during sync', () => {
  const bare = { id: 'm1', accountId: 'acct-1', uid: 77, folder: 'INBOX', fromName: 'Aliyun', fromEmail: 'noreply@aliyun.example', subject: 'Sign-in notice', snippet: '' };
  beforeEach(() => { bodies = [{ id: 'm1', account_id: 'acct-1', uid: 77, folder: 'INBOX', body_text: null, body_html: null, snippet: '' }]; });
  it('fetches the body once through the engine, stores it, and sends excerpt, code and summary', async () => {
    engine.fetchMessageBody.mockResolvedValue({ html: '<p>Hello,</p><p>Your verification code is <b>604218</b>.</p>', text: null, attachments: [] });
    await send([bare]);
    expect(engine.fetchMessageBody).toHaveBeenCalledWith(account, 77, 'INBOX', { background: true });
    expect(storeFetchedBody).toHaveBeenCalledWith('m1', expect.objectContaining({ html: expect.stringContaining('604218') }));
    const [body] = sentTexts();
    expect(body.text).toMatch(/<blockquote>Hello, Your verification code is 604218 ?\.<\/blockquote>/);
    expect(body.text).toContain('<code>604218</code>');
    expect(body.text).toContain('🤖');
    expect(promptOf(completeText.mock.calls[0])).toContain('604218');
  });
  it('does not fetch when the stored row already has a body or the engine declines', async () => {
    engine.prefetchBodyVerdict.mockReturnValue('never');
    await send([bare]);
    expect(engine.fetchMessageBody).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    bodies[0].body_text = 'Already here';
    engine.prefetchBodyVerdict.mockReturnValue('yes');
    await send([bare]);
    expect(engine.fetchMessageBody).not.toHaveBeenCalled();
    expect(sentTexts()[1].text).toContain('<blockquote>Already here</blockquote>');
  });
  it('sends without excerpt and summary when the body fetch times out', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    engine.fetchMessageBody.mockReturnValue(new Promise(() => {}));
    const result = send([bare]);
    await vi.advanceTimersByTimeAsync(7999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ sent: [{ message_id: 1 }] });
    const [body] = sentTexts();
    expect(body.text).toContain('<b>Sign-in notice</b>');
    expect(body.text).not.toContain('<blockquote>');
    expect(body.text).not.toContain('🤖');
    expect(completeText).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Telegram notification body fetch for message m1 failed:', 'timed out');
    warn.mockRestore();
  });
  it('logs a failed body fetch and still sends', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    engine.fetchMessageBody.mockRejectedValue(new Error('Command failed'));
    await send([bare]);
    expect(warn).toHaveBeenCalledWith('Telegram notification body fetch for message m1 failed:', 'Command failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
  it('gives up on a hanging AI summary and still sends within the budget', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    engine.fetchMessageBody.mockResolvedValue({ html: null, text: 'Quarterly numbers attached.', attachments: [] });
    completeText.mockImplementation((_messages, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('AI request aborted')))));
    const result = send([bare]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toEqual({ sent: [{ message_id: 1 }] });
    expect(sentTexts()[0].text).toContain('<blockquote>Quarterly numbers attached.</blockquote>');
    expect(sentTexts()[0].text).not.toContain('🤖');
    expect(warn).toHaveBeenCalledWith('Telegram AI summary failed for user u1:', 'AI request aborted');
    warn.mockRestore();
  });
  it('stops retrying once the 30 second delivery budget is spent', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValue(fail(429, { parameters: { retry_after: 30 } }));
    const result = sendTelegram(TOKEN, { chat_id: '42', text: 'x' });
    const rejected = expect(result).rejects.toThrow('HTTP 429');
    await vi.runAllTimersAsync();
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    warn.mockRestore();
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

describe('settings', () => {
  it('encrypts the token and never reads it back', async () => {
    await saveTelegram('u1', { enabled: true, token: TOKEN, chatId: '-1001234567890' });
    const params = query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO notification_telegram'))[1];
    expect(params).toEqual(['u1', true, `encrypted:${TOKEN}`, '-1001234567890']);
    const settings = await getTelegram('u1');
    expect(settings).toEqual({ enabled: true, tokenConfigured: true, chatId: '42', failures: 0, lastError: null });
    expect(JSON.stringify(settings)).not.toContain(TOKEN);
  });
  it('rejects malformed settings and enabling without a destination', async () => {
    for (const input of [null, [], { token: 'not a token' }, { chatId: '42; DROP' }, { enabled: 'yes' }, { url: 'x' }]) {
      await expect(saveTelegram('u1', input)).rejects.toMatchObject({ status: 400 });
    }
    row = null;
    await expect(saveTelegram('u1', { enabled: true, chatId: '42' })).rejects.toThrow('bot token');
    await expect(saveTelegram('u1', { enabled: true, token: TOKEN })).rejects.toThrow('chat ID');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./db.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock('./encryption.js', () => ({ isEncrypted: value => value?.startsWith('encrypted:'), encrypt: value => value ? `encrypted:${value}` : value, decrypt: value => value?.replace(/^encrypted:/, '') }));
vi.mock('./aiProvider.js', () => ({ completeText: vi.fn(), loadAiConfig: vi.fn(), AUTO_SUMMARY_DEFAULTS: { maxTokens: 2048, timeoutSeconds: 60 } }));
vi.mock('../plugins/mailEngine.js', () => ({ getMailEngine: vi.fn() }));
vi.mock('./messageBodyStore.js', () => ({ storeFetchedBody: vi.fn() }));
vi.mock('./aiAccess.js', () => ({ getUserAiAccess: vi.fn(), aiFeatureEnabled: (status, feature) => status?.features?.[feature] !== false }));
import { query, withTransaction } from './db.js';
import { completeText, loadAiConfig } from './aiProvider.js';
import { getUserAiAccess } from './aiAccess.js';
import { getMailEngine } from '../plugins/mailEngine.js';
import { storeFetchedBody } from './messageBodyStore.js';
import { aiLanguageInstruction } from './aiLanguage.js';
import {
  clip, cleanAiText, createDestination, deleteDestination, escapeHtml, extractVerificationCode, getTelegram, notifyTelegram,
  PART_GAP_MS, sendTelegram, sendTelegramAlert, splitTelegramHtml, telegramMessage, telegramParts, TELEGRAM_TEXT_LIMIT, updateDestination,
} from './telegram.js';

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
const sentTo = token => fetchMock.mock.calls.filter(([url]) => url.includes(`/bot${token}/`)).map(([, init]) => JSON.parse(init.body));
const destination = (fields = {}) => ({
  id: DEFAULT_ID, user_id: 'u1', name: 'Telegram', is_default: true, receives_codes: false, enabled: true, bot_token: `encrypted:${TOKEN}`, chat_id: '42', message_thread_id: null,
  excerpt_length: 1500, split_long: true, batch_limit: 5, revision: 'rev-1', failures: 0, last_error: null, ...fields,
});

beforeEach(() => {
  vi.clearAllMocks();
  row = destination();
  dests = null;
  prefs = { language: 'en', ai_actions: null };
  bodies = [];
  query.mockImplementation(async sql => ({
    rows: sql.includes('FROM messages') ? bodies
      : sql.includes('FROM email_accounts') ? [account]
        : sql.includes('JOIN users') ? (dests || (row ? [row] : [])).map(d => ({ ...d, ...prefs }))
          : sql.startsWith('SELECT') ? (dests || (row ? [row] : [])) : [],
  }));
  engine = { prefetchBodyVerdict: vi.fn().mockReturnValue('yes'), fetchMessageBody: vi.fn() };
  getMailEngine.mockReturnValue(engine);
  storeFetchedBody.mockResolvedValue({ stored: true });
  getUserAiAccess.mockResolvedValue({ status: { enabled: true, features: {} }, allowed: true });
  loadAiConfig.mockResolvedValue(null);
  completeText.mockResolvedValue('Alice asks for the Q3 numbers by Friday.');
  fetchMock = vi.fn().mockResolvedValue(ok());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const mail = { id: 'm1', fromName: 'Alice', fromEmail: 'alice@example.com', subject: 'Your login', snippet: 'Your verification code is 482913. It expires in 10 minutes.' };
const send = (alertMessages = [mail], routes = []) => notifyTelegram({ userId: 'u1', accountName: 'Work <me@work.example>', alertMessages, routes });
const sentOnce = result => ({ destinations: [{ id: DEFAULT_ID, sent: result }] });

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
  it('sends account, sender, subject, excerpt, code and AI summary as HTML', async () => {
    expect(await send()).toEqual(sentOnce([{ message_id: 1 }]));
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
    expect(query).toHaveBeenCalledWith(expect.stringContaining('SET'), [DEFAULT_ID, 'rev-1', null]);
  });
  it('uses the stored body for the code and the summary when the sync already fetched it', async () => {
    bodies = [{ id: 'm1', body_text: 'Hello,\n\nPlease sign in with code 7Q4ZK9 below.' }];
    await send([{ ...mail, snippet: 'Hello,' }]);
    expect(sentTexts()[0].text).toContain('<code>7Q4ZK9</code>');
    expect(promptOf(completeText.mock.calls[0])).toContain('7Q4ZK9');
  });
  it('asks for the summary in the user\'s interface language', async () => {
    prefs.language = 'zhCN';
    await send();
    const [messages] = completeText.mock.calls[0];
    expect(messages[0]).toEqual({ role: 'system', content: aiLanguageInstruction('zhCN') });
    expect(messages[0].content).toContain('Simplified Chinese');
    expect(messages[1].role).toBe('user');
  });
  it('falls back to English for the summary when the user has no language set', async () => {
    prefs.language = null;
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
  it('logs an AI failure, marks the summary as failed and still sends', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    completeText.mockRejectedValue(new Error('provider down'));
    await send();
    expect(warn).toHaveBeenCalledWith('Telegram AI summary failed for user u1:', 'provider down');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentTexts()[0].text).toContain('🤖 ⚠️ <i>AI summary failed</i>');
    expect(sentTexts()[0].text).toContain('<code>482913</code>');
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
    expect(await result).toEqual(sentOnce([{ message_id: 9 }]));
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
    expect(await result).toEqual({ destinations: [{ id: DEFAULT_ID, error: 'Telegram returned HTTP 502: nope', sent: [] }] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), [DEFAULT_ID, 'rev-1', 'Telegram returned HTTP 502: nope']);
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
    expect(await result).toEqual(sentOnce([{ message_id: 1 }]));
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
  it('gives up on a hanging one-line summary after 10 seconds, whatever the AI settings say, and still sends', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    loadAiConfig.mockResolvedValue({ autoSummary: { maxTokens: 2048, timeoutSeconds: 120 } });
    engine.fetchMessageBody.mockResolvedValue({ html: null, text: 'Quarterly numbers attached.', attachments: [] });
    completeText.mockImplementation((_messages, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('AI request aborted')))));
    const result = send([bare]);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual(sentOnce([{ message_id: 1 }]));
    expect(sentTexts()[0].text).toContain('<blockquote>Quarterly numbers attached.</blockquote>');
    expect(sentTexts()[0].text).toContain('AI summary failed');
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


describe('rule routing', () => {
  const vip = () => destination({ id: VIP_ID, name: 'Research', is_default: false, bot_token: `encrypted:${VIP_TOKEN}`, chat_id: '-100777', revision: 'rev-2' });
  beforeEach(() => { dests = [row, vip()]; });
  const report = { ...mail, id: 'm2', fromEmail: 'research@broker.example', subject: 'SPY weekly options', snippet: 'SPY 600C into CPI' };

  it('sends mail a rule routes to its destination there, and other mail to the default', async () => {
    const result = await send([mail, report], [[], [{ destinationId: VIP_ID, label: 'VIP' }]]);
    expect(sentTo(TOKEN).map(b => b.text)).toEqual([expect.stringContaining('Your login')]);
    const [vipBody] = sentTo(VIP_TOKEN);
    expect(vipBody.chat_id).toBe('-100777');
    expect(vipBody.text).toMatch(/^🏷 <b>VIP<\/b>\n📥/);
    expect(vipBody.text).toContain('SPY weekly options');
    expect(result.destinations.map(d => d.id).sort()).toEqual([DEFAULT_ID, VIP_ID]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), [VIP_ID, 'rev-2', null]);
  });

  it('sends a message once per destination however many rules name it', async () => {
    await send([report], [[{ destinationId: VIP_ID, label: 'First' }, { destinationId: VIP_ID, label: 'Second' }, {}, { label: 'Default again' }]]);
    expect(sentTo(VIP_TOKEN)).toHaveLength(1);
    expect(sentTo(VIP_TOKEN)[0].text).toContain('First');
    expect(sentTo(TOKEN)).toHaveLength(1);
    expect(sentTo(TOKEN)[0].text).not.toContain('🏷');
  });

  it('sends to the default when the rules name no destination', async () => {
    await send([report], [[{ label: 'Notify' }]]);
    expect(sentTo(VIP_TOKEN)).toHaveLength(0);
    expect(sentTo(TOKEN)[0].text).toContain('🏷 <b>Notify</b>');
  });

  it('falls back to the default, with a warning, when a rule names a deleted destination', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await send([report], [[{ destinationId: '00000000-0000-4000-8000-00000000dead' }]]);
    expect(sentTo(TOKEN)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no longer exists; using the default'));
    warn.mockRestore();
  });

  it('skips a disabled destination without touching the others', async () => {
    dests = [row, vip()];
    dests[1].enabled = false;
    await send([mail, report], [[], [{ destinationId: VIP_ID }]]);
    expect(sentTo(VIP_TOKEN)).toHaveLength(0);
    expect(sentTo(TOKEN)).toHaveLength(1);
  });

  it('skips a destination whose stored token cannot be read and still delivers the others', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    dests = [row, vip()];
    dests[1].bot_token = 'encrypted:';
    const result = await send([mail, report], [[], [{ destinationId: VIP_ID }]]);
    expect(result.destinations.map(d => d.id)).toEqual([DEFAULT_ID]);
    expect(warn).toHaveBeenCalledWith(`Telegram destination ${VIP_ID} skipped for user u1: Invalid stored credential`);
    warn.mockRestore();
  });

  it('does not summarize mail a rule turned AI off for', async () => {
    await send([report], [[{ destinationId: VIP_ID, ai: 'off' }]]);
    expect(completeText).not.toHaveBeenCalled();
    expect(sentTo(VIP_TOKEN)[0].text).not.toContain('🤖');
  });

  it('marks the summary as failed when a rule turned AI on but the user has no AI', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getUserAiAccess.mockResolvedValue({ status: { enabled: true, features: {} }, allowed: false });
    await send([report, mail], [[{ destinationId: VIP_ID, ai: 'on' }], []]);
    expect(completeText).not.toHaveBeenCalled();
    expect(sentTo(VIP_TOKEN)[0].text).toContain('AI summary failed');
    expect(sentTo(TOKEN)[0].text).not.toContain('🤖');
    warn.mockRestore();
  });

  it('applies each destination\'s excerpt length and message count limit', async () => {
    dests = [destination({ batch_limit: 2, excerpt_length: 10 }), vip()];
    const many = Array.from({ length: 3 }, (_, i) => ({ ...mail, id: `m${i}`, subject: `Mail ${i}`, snippet: 'abcdefghijklmnopqrstuvwxyz' }));
    await send(many);
    const texts = sentTo(TOKEN).map(b => b.text);
    expect(texts).toHaveLength(3);
    expect(texts[0]).toBe('📥 Work &lt;me@work.example&gt; · 3 new messages');
    expect(texts[1]).toContain('<blockquote>abcdefghi…</blockquote>');
  });
});

describe('AI actions', () => {
  const action = { id: 'act-research', label: 'Research note', prompt: 'Explain this options research in structured Chinese: thesis, tickers, levels, catalysts, links.' };
  const report = { ...mail, id: 'm2', subject: 'SPY weekly options', snippet: 'SPY 600C into CPI, support 590' };
  beforeEach(() => { prefs.ai_actions = [action]; });

  const GROUP = '-1001234567890';
  const counting = () => fetchMock.mockImplementation(async () => ok(fetchMock.mock.calls.length));

  it('sends the notification at once and the analysis later as a reply in the same topic', async () => {
    dests = [destination({ chat_id: GROUP, message_thread_id: '7' })];
    loadAiConfig.mockResolvedValue({ autoSummary: { maxTokens: 3072, timeoutSeconds: 60 } });
    counting();
    let release;
    completeText.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const result = send([report], [[{ aiActionId: 'act-research', label: 'VIP' }]]);
    await vi.waitFor(() => expect(sentTexts()).toHaveLength(1));
    const [main] = sentTexts();
    expect(main).toMatchObject({ chat_id: GROUP, message_thread_id: 7 });
    expect(main).not.toHaveProperty('reply_parameters');
    expect(main.text).toContain('🏷 <b>VIP</b>');
    expect(main.text).toContain('SPY weekly options');
    expect(main.text).toContain('<blockquote>SPY 600C into CPI');
    expect(main.text).not.toContain('🤖');
    const [messages, options] = completeText.mock.calls[0];
    expect(messages[0]).toEqual({ role: 'system', content: aiLanguageInstruction('en') });
    expect(messages[1].content.startsWith(`${action.prompt}\n\n`)).toBe(true);
    expect(messages[1].content).toContain('SPY 600C into CPI');
    expect(options.maxTokens).toBe(3072);
    release('**核心观点**：看多 SPY\n- 标的：**SPY**\n- 支撑 590 & 阻力 <610>');
    expect(await result).toEqual({ destinations: [{ id: DEFAULT_ID, sent: [{ message_id: 1 }], replies: [{ message_id: 2 }] }] });
    const reply = sentTexts()[1];
    expect(reply).toMatchObject({ chat_id: GROUP, message_thread_id: 7, parse_mode: 'HTML', reply_parameters: { message_id: 1, allow_sending_without_reply: true } });
    expect(reply.text).toBe('🤖 <b>Research note</b>\n核心观点：看多 SPY\n- 标的：SPY\n- 支撑 590 &amp; 阻力 &lt;610&gt;');
    expect(telegramHtmlProblem(reply.text)).toBeNull();
  });

  it('replies with the reason when the analysis runs out of time', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    dests = [destination({ chat_id: GROUP, message_thread_id: '7' })];
    loadAiConfig.mockResolvedValue({ autoSummary: { maxTokens: 2048, timeoutSeconds: 45 } });
    counting();
    completeText.mockImplementation((_messages, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    const result = send([report], [[{ aiActionId: 'act-research' }]]);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(sentTexts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    const reply = sentTexts()[1];
    expect(reply).toMatchObject({ message_thread_id: 7, reply_parameters: { message_id: 1, allow_sending_without_reply: true } });
    expect(reply.text).toBe('🤖 ⚠️ <i>AI analysis failed: AI analysis timed out after 45 s</i>');
    warn.mockRestore();
  });

  it('replies with the failure in the user\'s language when the provider fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    prefs.language = 'zhCN';
    counting();
    completeText.mockRejectedValue(new Error('provider down'));
    expect(await send([report], [[{ aiActionId: 'act-research' }]])).toEqual({ destinations: [{ id: DEFAULT_ID, sent: [{ message_id: 1 }], replies: [{ message_id: 2 }] }] });
    expect(sentTexts()[0].text).not.toContain('🤖');
    expect(sentTexts()[1].text).toBe('🤖 ⚠️ <i>AI 解读失败：provider down</i>');
    warn.mockRestore();
  });

  it('replies that AI is unavailable only when the rule turned it on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getUserAiAccess.mockResolvedValue({ status: { enabled: true, features: {} }, allowed: false });
    await send([report], [[{ aiActionId: 'act-research' }]]);
    expect(sentTexts()).toHaveLength(1);
    fetchMock.mockClear();
    await send([report], [[{ aiActionId: 'act-research', ai: 'on' }]]);
    expect(sentTexts()[1].text).toContain('AI analysis failed: AI is not available to this user');
    expect(completeText).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('uses the default output limit when the AI settings predate it', async () => {
    loadAiConfig.mockResolvedValue({ enabled: true, features: {} });
    await send([report], [[{ aiActionId: 'act-research' }]]);
    expect(completeText.mock.calls[0][1].maxTokens).toBe(2048);
    loadAiConfig.mockResolvedValue(null);
    await send([report], [[{ aiActionId: 'act-research' }]]);
    expect(completeText.mock.calls[1][1].maxTokens).toBe(2048);
  });

  it('keeps the one-line summary and its 200 token cap without an AI action', async () => {
    loadAiConfig.mockResolvedValue({ autoSummary: { maxTokens: 3072, timeoutSeconds: 60 } });
    await send([report]);
    expect(completeText.mock.calls[0][1].maxTokens).toBe(200);
    expect(promptOf(completeText.mock.calls[0])).toContain('Condense this email into ONE line');
  });

  it('falls back to the one-line summary, with a warning, when the action was deleted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    prefs.ai_actions = [];
    await send([report], [[{ aiActionId: 'act-research' }]]);
    expect(warn).toHaveBeenCalledWith('Telegram notify rule uses AI action act-research, which no longer exists; sending a one-line summary');
    expect(promptOf(completeText.mock.calls[0])).toContain('Condense this email into ONE line');
    expect(completeText.mock.calls[0][1].maxTokens).toBe(200);
    expect(sentTexts()[0].text).toContain('<i>Alice asks for the Q3 numbers by Friday.</i>');
    warn.mockRestore();
  });

  it('strips Markdown bold before escaping', () => {
    expect(cleanAiText('**a < b** and snake__case\r\n\r\n\r\n**d**')).toBe('a < b and snake__case\n\nd');
    expect(cleanAiText(null)).toBe('');
  });
});

describe('long messages', () => {
  const longAnalysis = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行：SPY <支撑> & 阻力，**要点** ${'数据'.repeat(20)}`).join('\n');

  it('splits a long message by line into parts under the limit, each valid HTML with continuation marks', async () => {
    vi.useFakeTimers();
    dests = [destination({ chat_id: '-1001234567890', message_thread_id: '77' })];
    prefs.ai_actions = [{ id: 'a', label: 'Analysis', prompt: 'Explain' }];
    completeText.mockResolvedValue(longAnalysis);
    fetchMock.mockImplementation(async () => ok(fetchMock.mock.calls.length));
    const result = send([mail], [[{ aiActionId: 'a' }]]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(PART_GAP_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    const parts = (await result).destinations[0].replies;
    expect(parts.length).toBeGreaterThan(1);
    const [main, ...replies] = sentTexts();
    expect(main.text).toContain('Your login');
    expect(replies.every(b => b.chat_id === '-1001234567890' && b.message_thread_id === 77 && b.reply_parameters.message_id === 1)).toBe(true);
    const texts = replies.map(b => b.text);
    texts.forEach((text, i) => {
      expect(text.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
      expect(telegramHtmlProblem(text)).toBeNull();
      if (i < texts.length - 1) expect(text.endsWith('\n<i>(continued)</i>')).toBe(true);
      if (i > 0) expect(text.startsWith(`<i>Part ${i + 1}</i>\n`)).toBe(true);
    });
    const joined = texts.join('\n');
    for (const n of [1, 60, 120]) expect(joined).toContain(`第 ${n} 行`);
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
      expect(piece.length).toBeLessThanOrEqual(1000);
      expect(telegramHtmlProblem(piece)).toBeNull();
    }
    expect(pieces.join('').replace(/<\/?[a-z]+>/g, '')).toBe(html.replace(/<\/?[a-z]+>/g, '').replace(/\n/g, ''));
  });

  it('cuts at a line break when one fits', () => {
    const pieces = splitTelegramHtml(`${'a'.repeat(60)}\n${'b'.repeat(60)}`, 100);
    expect(pieces).toEqual(['a'.repeat(60), 'b'.repeat(60)]);
    expect(splitTelegramHtml('short')).toEqual(['short']);
  });

  it('sends one clipped message when the destination does not split', async () => {
    dests = [destination({ split_long: false })];
    prefs.ai_actions = [{ id: 'a', label: 'Analysis', prompt: 'Explain' }];
    completeText.mockResolvedValue(longAnalysis);
    await send([mail], [[{ aiActionId: 'a' }]]);
    const [, body] = sentTexts();
    expect(sentTexts()).toHaveLength(2);
    expect(body.text.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    expect(body.text.endsWith('\n…')).toBe(true);
    expect(telegramHtmlProblem(body.text)).toBeNull();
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
      id: DEFAULT_ID, name: 'Telegram', isDefault: true, receivesCodes: false, enabled: true, tokenConfigured: true, chatId: '42', threadId: null,
      excerptLength: 1500, splitLong: true, batchLimit: 5, failures: 0, lastError: null,
    }] });
    expect(JSON.stringify(settings)).not.toContain(TOKEN.split(':')[1]);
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

describe('forum topics', () => {
  const GROUP = '-1001234567890';
  const topic = (id, thread, fields = {}) => destination({ id, is_default: false, chat_id: GROUP, message_thread_id: thread, revision: `rev-${id}`, ...fields });
  const RESEARCH = '00000000-0000-4000-8000-0000000000a1';
  const CODES = '00000000-0000-4000-8000-0000000000a2';
  const report = { ...mail, id: 'm2', subject: 'SPY weekly options', snippet: 'SPY 600C' };

  it('sends to the destination\'s topic, and to the main chat without one', async () => {
    dests = [destination({ chat_id: GROUP }), topic(RESEARCH, '15')];
    await send([mail, report], [[], [{ destinationId: RESEARCH }]]);
    const bodies = sentTexts();
    expect(bodies.find(b => b.text.includes('Your login'))).not.toHaveProperty('message_thread_id');
    expect(bodies.find(b => b.text.includes('SPY weekly'))).toMatchObject({ chat_id: GROUP, message_thread_id: 15 });
  });

  it('sends once per chat and topic, even through two destinations sharing them', async () => {
    dests = [destination({ chat_id: GROUP }), topic(RESEARCH, '15'), topic(CODES, '15', { name: 'Copy' }), topic('00000000-0000-4000-8000-0000000000a3', '16')];
    await send([report], [[{ destinationId: RESEARCH }, { destinationId: CODES }, { destinationId: '00000000-0000-4000-8000-0000000000a3' }]]);
    expect(sentTexts().map(b => b.message_thread_id).sort()).toEqual([15, 16]);
  });

  it('a disabled destination does not take the place of an enabled one for the same topic', async () => {
    dests = [destination({ chat_id: GROUP }), topic(RESEARCH, '15', { enabled: false }), topic(CODES, '15')];
    await send([report], [[{ destinationId: RESEARCH }, { destinationId: CODES }]]);
    expect(sentTexts()).toEqual([expect.objectContaining({ message_thread_id: 15 })]);
  });

  it('does not retry a missing topic, records it on that destination only, and still delivers elsewhere', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    dests = [destination({ chat_id: GROUP }), topic(RESEARCH, '999')];
    fetchMock.mockImplementation(async (_url, init) => JSON.parse(init.body).message_thread_id === 999
      ? fail(400, { description: 'Bad Request: message thread not found' }) : ok());
    const result = await send([mail, report], [[], [{ destinationId: RESEARCH }]]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.destinations).toEqual(expect.arrayContaining([
      { id: RESEARCH, error: 'Telegram returned HTTP 400: Bad Request: message thread not found', sent: [] },
      { id: DEFAULT_ID, sent: [{ message_id: 1 }] },
    ]));
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), [RESEARCH, `rev-${RESEARCH}`, 'Telegram returned HTTP 400: Bad Request: message thread not found']);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('failures + 1 >= 5'), [DEFAULT_ID, 'rev-1', null]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('message thread not found'));
    warn.mockRestore();
  });

  it('sends the test message to the topic and returns Telegram\'s error', async () => {
    dests = [destination({ chat_id: GROUP }), topic(RESEARCH, '999')];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValue(fail(400, { description: 'Bad Request: message thread not found' }));
    expect(await sendTelegramAlert('u1', 'MailFlow test notification', RESEARCH))
      .toEqual({ id: RESEARCH, error: 'Telegram returned HTTP 400: Bad Request: message thread not found', sent: [] });
    expect(sentTexts()[0]).toMatchObject({ chat_id: GROUP, message_thread_id: 999 });
    warn.mockRestore();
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

describe('verification code destination', () => {
  const GROUP = '-1001234567890';
  const CODES = '00000000-0000-4000-8000-0000000000c1';
  const VIP = '00000000-0000-4000-8000-0000000000c2';
  const codes = (fields = {}) => destination({ id: CODES, name: 'Codes', is_default: false, receives_codes: true, chat_id: GROUP, message_thread_id: '9', revision: 'rev-codes', ...fields });
  const newsletter = { ...mail, id: 'm3', subject: 'Weekly digest', snippet: 'Nothing to verify here.' };

  it('also sends mail with a code there, without waiting for an AI summary', async () => {
    dests = [destination({ chat_id: GROUP }), codes()];
    let release;
    completeText.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const result = send([mail]);
    await vi.waitFor(() => expect(sentTexts().map(b => b.message_thread_id)).toEqual([9]));
    const [codeBody] = sentTexts();
    expect(codeBody.text).toContain('<code>482913</code>');
    expect(codeBody.text).not.toContain('🤖');
    release('Your login code.');
    await result;
    expect(sentTexts()).toHaveLength(2);
    expect(sentTexts()[1]).not.toHaveProperty('message_thread_id');
  });

  it('sends nothing there for mail without a code', async () => {
    dests = [destination({ chat_id: GROUP }), codes()];
    await send([newsletter]);
    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).not.toHaveProperty('message_thread_id');
  });

  it('sends once when the mail already goes to the same chat and topic', async () => {
    dests = [destination({ chat_id: GROUP, message_thread_id: '9' }), codes()];
    await send([mail]);
    expect(sentTexts()).toHaveLength(1);
    dests = [destination({ chat_id: GROUP }), codes(), destination({ id: VIP, is_default: false, chat_id: GROUP, message_thread_id: '9' })];
    fetchMock.mockClear();
    await send([mail], [[{ destinationId: VIP }]]);
    expect(sentTexts().map(b => b.message_thread_id)).toEqual([9]);
  });

  it('sends codes even without a default destination', async () => {
    dests = [codes()];
    getUserAiAccess.mockClear();
    expect(await send([mail, newsletter])).toEqual({ destinations: [{ id: CODES, sent: [{ message_id: 1 }] }] });
    expect(sentTexts()[0].text).toContain('Your login');
    expect(completeText).not.toHaveBeenCalled();
    expect(getUserAiAccess).not.toHaveBeenCalled();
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

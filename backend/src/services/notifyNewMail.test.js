import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./webhooks.js', () => ({ notifyWebhook: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('./telegram.js', () => ({ notifyTelegram: vi.fn(), notifyTelegramJunk: vi.fn() }));
import { notifyWebhook } from './webhooks.js';
import { query } from './db.js';
import { sendPushToUser } from './pushNotifications.js';
import { notifyTelegram } from './telegram.js';
import { applyInboxRules, newMailAlerts } from './inboxRules.js';
import { notifyNewMail } from './notifyNewMail.js';
const settle = () => new Promise(resolve => setImmediate(resolve));
beforeEach(() => {
  vi.resetAllMocks();
  query.mockResolvedValue({ rows: [{ total: 7 }] });
  sendPushToUser.mockResolvedValue();
  notifyWebhook.mockResolvedValue({ sent: true });
  notifyTelegram.mockResolvedValue({ sent: [] });
});
describe('new mail Web Push', () => {
  it('uses the last eligible message and the user-wide unread badge', async () => {
    notifyNewMail({ userId: 'u', alertMessages: [{ subject: 'old' }, { id: 'm', fromName: 'Alice', subject: 'Hello' }], alertCount: 2 });
    await settle();
    expect(query.mock.calls[0][1]).toEqual(['u']);
    expect(sendPushToUser).toHaveBeenCalledWith('u', {
      title: 'Alice', body: '2 new messages', icon: '/icon-512.png', badge: '/badge-96.png', url: '/?m=m', unreadCount: 7,
    });
  });
  it('preserves upstream quick actions for a single-message notification', async () => {
    notifyNewMail({ userId: 'u', alertMessages: [{ id: 'm', subject: 'Hello' }], alertCount: 1 });
    await settle();
    expect(sendPushToUser).toHaveBeenCalledWith('u', expect.objectContaining({ messageId: 'm', url: '/?m=m' }));
  });
  it('still sends when badge lookup fails, preserving fallbacks', async () => {
    query.mockRejectedValue(new Error('database unavailable'));
    notifyNewMail({ userId: 'u', alertMessages: [{}], alertCount: 1 });
    await settle();
    expect(sendPushToUser).toHaveBeenCalledWith('u', {
      title: 'New mail', body: '(no subject)', icon: '/icon-512.png', badge: '/badge-96.png', url: '/',
    });
  });
  it('contains asynchronous delivery errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sendPushToUser.mockRejectedValue(new Error('offline'));
    expect(notifyNewMail({ userId: 'u', alertMessages: [{ fromEmail: 'a@example.com', subject: 'Hi' }], alertCount: 1 })).toBeUndefined();
    await settle();
    expect(warn).toHaveBeenCalledWith('Push notification error:', 'offline');
    warn.mockRestore();
  });
});

it('starts webhook delivery independently of badge lookup and contains its errors', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  query.mockReturnValue(new Promise(() => {}));
  notifyWebhook.mockRejectedValue(new Error('secret URL must never be logged'));
  const latest = { subject: 'Hello' };
  notifyNewMail({ userId: 'u', accountName: 'Work', alertMessages: [latest], alertCount: 1 });
  expect(notifyWebhook).toHaveBeenCalledWith({ userId: 'u', accountName: 'Work', count: 1, latest });
  await settle();
  expect(warn).toHaveBeenCalledWith('Webhook notification unavailable');
  expect(sendPushToUser).not.toHaveBeenCalled();
  warn.mockRestore();
});

describe('new mail Telegram', () => {
  it('announces exactly the alert set: rule-muted mail left out, notify-rule mail kept', async () => {
    const kept = { id: 'a', subject: 'Kept' };
    const muted = { id: 'b', subject: 'Muted by a mark_read rule' };
    const filed = { id: 'c', folder: 'Receipts', subject: 'Filed by a notify rule' };
    const { alertMessages, alertCount } = newMailAlerts({ remaining: [kept, muted], mutedIds: new Set(['b']), notifyMessages: [filed] });
    notifyNewMail({ userId: 'u', accountName: 'Work', alertMessages, alertCount });
    await settle();
    expect(notifyTelegram).toHaveBeenCalledWith({ userId: 'u', accountName: 'Work', alertMessages: [kept, filed], routes: [[], []] });
    expect(sendPushToUser).toHaveBeenCalledWith('u', expect.objectContaining({ messages: [{ id: 'c', folder: 'Receipts' }] }));
  });
  it('passes on the Telegram settings of the notify rules each message matched', async () => {
    const vip = { id: 'v', fromEmail: 'research@broker.example', subject: 'SPY weekly' };
    const other = { id: 'o', fromEmail: 'friend@example.com', subject: 'Lunch' };
    query.mockResolvedValueOnce({ rows: [{
      id: 'r1', enabled: true, conditions: [{ field: 'from', operator: 'contains', value: 'broker.example' }],
      actions: [{ type: 'notify', destinationId: 'dest-vip', aiActionId: 'act-1', label: 'VIP' }],
    }] });
    const rules = await applyInboxRules([vip, other], { id: 'acct', user_id: 'u' }, {});
    const { alertMessages, alertCount } = newMailAlerts(rules);
    notifyNewMail({ userId: 'u', accountName: 'Work', alertMessages, alertCount });
    await settle();
    expect(notifyTelegram).toHaveBeenCalledWith({
      userId: 'u', accountName: 'Work', alertMessages: [vip, other],
      routes: [[{ destinationId: 'dest-vip', aiActionId: 'act-1', label: 'VIP' }], []],
    });
  });
  it('hands Telegram the spam verdicts still being worked out', async () => {
    const spamVerdicts = new Map([['m', Promise.resolve('spam')]]);
    notifyNewMail({ userId: 'u', accountName: 'Work', alertMessages: [{ id: 'm', subject: 'Hi' }], alertCount: 1, spamVerdicts });
    await settle();
    expect(notifyTelegram.mock.calls[0][0].spamVerdicts).toBe(spamVerdicts);
  });
  it('contains Telegram errors without delaying the other channels', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    notifyTelegram.mockRejectedValue(new Error('database unavailable'));
    notifyNewMail({ userId: 'u', accountName: 'Work', alertMessages: [{ id: 'm', subject: 'Hi' }], alertCount: 1 });
    await settle();
    expect(warn).toHaveBeenCalledWith('Telegram notification error:', 'database unavailable');
    expect(notifyWebhook).toHaveBeenCalled();
    expect(sendPushToUser).toHaveBeenCalled();
    warn.mockRestore();
  });
});

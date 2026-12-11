import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, res, next) => {
    if (!req.headers['x-user']) return res.status(401).json({ error: 'Not authenticated' });
    req.session = { userId: req.headers['x-user'] };
    next();
  },
}));
vi.mock('../services/telegram.js', () => ({ getTelegram: vi.fn(), createDestination: vi.fn(), updateDestination: vi.fn(), deleteDestination: vi.fn(), sendTelegramAlert: vi.fn() }));
import express from 'express';
import router from './telegram.js';
import { createDestination, deleteDestination, getTelegram, sendTelegramAlert, updateDestination } from '../services/telegram.js';
const ID = '00000000-0000-4000-8000-000000000002';
let server, base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.apiToken = req.headers['x-token']; next(); });
  app.use('/api/telegram', router);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/telegram`;
});
afterAll(async () => { await new Promise(resolve => server.close(resolve)); });
beforeEach(() => { vi.clearAllMocks(); getTelegram.mockResolvedValue({ destinations: [] }); });
const request = (path = '', options = {}) => fetch(base + path, { ...options, headers: { 'content-type': 'application/json', 'x-user': 'u1', ...options.headers } });
it('requires a session and rejects API tokens', async () => {
  expect((await fetch(base)).status).toBe(401);
  expect((await request('', { headers: { 'x-token': 'yes' } })).status).toBe(403);
  expect(getTelegram).not.toHaveBeenCalled();
});
it('reads, creates, updates and removes the caller’s own destinations', async () => {
  expect(await (await request()).json()).toEqual({ destinations: [] });
  createDestination.mockResolvedValue({ id: ID });
  let res = await request('/destinations', { method: 'POST', body: JSON.stringify({ name: 'Research' }) });
  expect([res.status, await res.json()]).toEqual([201, { id: ID }]);
  expect(createDestination).toHaveBeenCalledWith('u1', { name: 'Research' });
  updateDestination.mockResolvedValue({ id: ID, enabled: true });
  expect((await request(`/destinations/${ID}`, { method: 'PUT', body: JSON.stringify({ enabled: true }) })).status).toBe(200);
  expect(updateDestination).toHaveBeenCalledWith('u1', ID, { enabled: true });
  expect((await request(`/destinations/${ID}`, { method: 'DELETE' })).status).toBe(204);
  expect(deleteDestination).toHaveBeenCalledWith('u1', ID);
});
it('returns validation and not-found messages but hides internal errors', async () => {
  updateDestination.mockRejectedValueOnce(Object.assign(new Error('Invalid Telegram chat ID'), { status: 400 }));
  let res = await request(`/destinations/${ID}`, { method: 'PUT', body: '{}' });
  expect([res.status, await res.json()]).toEqual([400, { error: 'Invalid Telegram chat ID' }]);
  deleteDestination.mockRejectedValueOnce(Object.assign(new Error('Telegram destination not found'), { status: 404 }));
  res = await request(`/destinations/${ID}`, { method: 'DELETE' });
  expect([res.status, await res.json()]).toEqual([404, { error: 'Telegram destination not found' }]);
  createDestination.mockRejectedValueOnce(new Error('connection to 10.0.0.1 refused'));
  res = await request('/destinations', { method: 'POST', body: '{}' });
  expect([res.status, await res.json()]).toEqual([500, { error: 'Unable to update Telegram settings' }]);
});
it('maps test delivery outcomes to status codes', async () => {
  sendTelegramAlert.mockResolvedValueOnce({ id: ID, sent: [{ message_id: 5 }] });
  expect((await request(`/destinations/${ID}/test`, { method: 'POST' })).status).toBe(200);
  expect(sendTelegramAlert).toHaveBeenCalledWith('u1', 'MailFlow test notification', ID);
  sendTelegramAlert.mockResolvedValueOnce({ skipped: 'disabled' });
  let res = await request(`/destinations/${ID}/test`, { method: 'POST', headers: { 'x-user': 'u2' } });
  expect([res.status, await res.json()]).toEqual([403, { error: 'Telegram notifications are disabled' }]);
  sendTelegramAlert.mockResolvedValueOnce({ id: ID, error: 'Telegram returned HTTP 400: Bad Request: chat not found', sent: [] });
  res = await request(`/destinations/${ID}/test`, { method: 'POST', headers: { 'x-user': 'u3' } });
  expect([res.status, await res.json()]).toEqual([502, { error: 'Telegram returned HTTP 400: Bad Request: chat not found' }]);
});
it('lets each user test a destination once every 10 seconds', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    sendTelegramAlert.mockResolvedValue({ id: ID, sent: [{ message_id: 5 }] });
    const OTHER = '00000000-0000-4000-8000-000000000003';
    expect((await request(`/destinations/${OTHER}/test`, { method: 'POST', headers: { 'x-user': 'u9' } })).status).toBe(200);
    const res = await request(`/destinations/${OTHER}/test`, { method: 'POST', headers: { 'x-user': 'u9' } });
    expect([res.status, await res.json()]).toEqual([429, { error: 'Wait a few seconds before sending another test' }]);
    expect((await request(`/destinations/${OTHER}/test`, { method: 'POST', headers: { 'x-user': 'u8' } })).status).toBe(200);
    expect(sendTelegramAlert).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 10_000);
    expect((await request(`/destinations/${OTHER}/test`, { method: 'POST', headers: { 'x-user': 'u9' } })).status).toBe(200);
  } finally {
    vi.useRealTimers();
  }
});
it('refuses to delete a destination inbox rules still use', async () => {
  deleteDestination.mockRejectedValueOnce(Object.assign(new Error('Telegram destination is used by inbox rules: VIP'), { status: 409 }));
  const res = await request(`/destinations/${ID}`, { method: 'DELETE' });
  expect([res.status, await res.json()]).toEqual([409, { error: 'Telegram destination is used by inbox rules: VIP' }]);
});

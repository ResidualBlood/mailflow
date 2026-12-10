import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, res, next) => {
    if (!req.headers['x-user']) return res.status(401).json({ error: 'Not authenticated' });
    req.session = { userId: req.headers['x-user'] };
    next();
  },
}));
vi.mock('../services/telegram.js', () => ({ getTelegram: vi.fn(), removeTelegram: vi.fn(), saveTelegram: vi.fn(), sendTelegramAlert: vi.fn() }));
import express from 'express';
import router from './telegram.js';
import { getTelegram, removeTelegram, saveTelegram, sendTelegramAlert } from '../services/telegram.js';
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
beforeEach(() => { vi.clearAllMocks(); getTelegram.mockResolvedValue({ enabled: false }); });
const request = (path = '', options = {}) => fetch(base + path, { ...options, headers: { 'content-type': 'application/json', 'x-user': 'u1', ...options.headers } });
it('requires a session and rejects API tokens', async () => {
  expect((await fetch(base)).status).toBe(401);
  expect((await request('', { headers: { 'x-token': 'yes' } })).status).toBe(403);
  expect(getTelegram).not.toHaveBeenCalled();
});
it('reads, saves and removes the caller’s own settings', async () => {
  expect(await (await request()).json()).toEqual({ enabled: false });
  saveTelegram.mockResolvedValue({ enabled: true });
  expect((await request('', { method: 'PUT', body: JSON.stringify({ enabled: true }) })).status).toBe(200);
  expect(saveTelegram).toHaveBeenCalledWith('u1', { enabled: true });
  expect((await request('', { method: 'DELETE' })).status).toBe(204);
  expect(removeTelegram).toHaveBeenCalledWith('u1');
});
it('returns validation messages but hides internal errors', async () => {
  saveTelegram.mockRejectedValueOnce(Object.assign(new Error('Invalid Telegram chat ID'), { status: 400 }));
  let res = await request('', { method: 'PUT', body: '{}' });
  expect([res.status, await res.json()]).toEqual([400, { error: 'Invalid Telegram chat ID' }]);
  saveTelegram.mockRejectedValueOnce(new Error('connection to 10.0.0.1 refused'));
  res = await request('', { method: 'PUT', body: '{}' });
  expect([res.status, await res.json()]).toEqual([500, { error: 'Unable to update Telegram settings' }]);
});
it('maps test delivery outcomes to status codes', async () => {
  sendTelegramAlert.mockResolvedValueOnce({ sent: [{ message_id: 5 }] });
  expect((await request('/test', { method: 'POST' })).status).toBe(200);
  expect(sendTelegramAlert).toHaveBeenCalledWith('u1', 'MailFlow test notification');
  sendTelegramAlert.mockResolvedValueOnce({ skipped: 'disabled' });
  let res = await request('/test', { method: 'POST' });
  expect([res.status, await res.json()]).toEqual([403, { error: 'Telegram notifications are disabled' }]);
  sendTelegramAlert.mockResolvedValueOnce({ error: 'Telegram returned HTTP 400: Bad Request: chat not found', sent: [] });
  res = await request('/test', { method: 'POST' });
  expect([res.status, await res.json()]).toEqual([502, { error: 'Telegram returned HTTP 400: Bad Request: chat not found' }]);
});

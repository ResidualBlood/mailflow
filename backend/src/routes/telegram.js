import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { getTelegram, removeTelegram, saveTelegram, sendTelegramAlert } from '../services/telegram.js';

const router = Router();
router.use((req, res, next) => req.apiToken ? res.status(403).json({ error: 'Session authentication required' }) : next());
router.use(requireAuth);
const handle = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (err) { res.status(err.status === 400 ? 400 : 500).json({ error: err.status === 400 ? err.message : 'Unable to update Telegram settings' }); }
};
router.get('/', handle(async (req, res) => res.json(await getTelegram(req.session.userId))));
router.put('/', handle(async (req, res) => res.json(await saveTelegram(req.session.userId, req.body))));
router.delete('/', handle(async (req, res) => { await removeTelegram(req.session.userId); res.sendStatus(204); }));
router.post('/test', handle(async (req, res) => {
  const result = await sendTelegramAlert(req.session.userId, 'MailFlow test notification');
  if (result.skipped) return res.status(403).json({ error: 'Telegram notifications are disabled' });
  res.status(result.error ? 502 : 200).json(result.error ? { error: result.error } : { sent: true });
}));
export default router;

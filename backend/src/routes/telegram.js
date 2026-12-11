import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { createDestination, deleteDestination, getTelegram, sendTelegramAlert, updateDestination } from '../services/telegram.js';

const router = Router();
router.use((req, res, next) => req.apiToken ? res.status(403).json({ error: 'Session authentication required' }) : next());
router.use(requireAuth);
const handle = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.status === 400 || err.status === 404) return res.status(err.status).json({ error: err.message });
    res.status(500).json({ error: 'Unable to update Telegram settings' });
  }
};
router.get('/', handle(async (req, res) => res.json(await getTelegram(req.session.userId))));
router.post('/destinations', handle(async (req, res) => res.status(201).json(await createDestination(req.session.userId, req.body))));
router.put('/destinations/:id', handle(async (req, res) => res.json(await updateDestination(req.session.userId, req.params.id, req.body))));
router.delete('/destinations/:id', handle(async (req, res) => { await deleteDestination(req.session.userId, req.params.id); res.sendStatus(204); }));
router.post('/destinations/:id/test', handle(async (req, res) => {
  const result = await sendTelegramAlert(req.session.userId, 'MailFlow test notification', req.params.id);
  if (result.skipped) return res.status(403).json({ error: 'Telegram notifications are disabled' });
  res.status(result.error ? 502 : 200).json(result.error ? { error: result.error } : { sent: true });
}));
export default router;

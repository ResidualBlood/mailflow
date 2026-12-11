import { newMailPushPayload, notifyRoutesOf } from './inboxRules.js';
import { inboxUnreadTotal } from './notificationReconcile.js';
import { sendPushToUser } from './pushNotifications.js';
import { notifyWebhook } from './webhooks.js';
import { notifyTelegram, notifyTelegramJunk } from './telegram.js';

// Called only for alert-eligible INBOX arrivals. Delivery never blocks mail sync.
// spamVerdicts: message id -> promise of the antispam verdict of that message, for those still
// being classified; Telegram leaves mail judged spam to the junk destination.
export function notifyNewMail({ userId, accountName, alertMessages, alertCount, spamVerdicts }) {
  const latest = alertMessages[alertMessages.length - 1];
  // Each channel starts independently; webhook failures must never delay Web Push.
  notifyWebhook({ userId, accountName, count: alertCount, latest })
    .catch(() => console.warn('Webhook notification unavailable'));
  notifyTelegram({ userId, accountName, alertMessages, routes: alertMessages.map(notifyRoutesOf), spamVerdicts })
    .catch(err => console.warn('Telegram notification error:', err.message));
  const basePayload = newMailPushPayload(alertMessages, alertCount);
  // Try to include the total unread count for the home screen badge.
  // If the query fails for any reason, send the push without it so
  // notifications are never silently dropped.
  inboxUnreadTotal(userId).then(unreadCount => {
    sendPushToUser(userId, { ...basePayload, unreadCount })
      .catch(err => console.warn('Push notification error:', err.message));
  }).catch(() => {
    sendPushToUser(userId, basePayload)
      .catch(err => console.warn('Push notification error:', err.message));
  });
}

// Mail that reached Junk ('folder') or that MailFlow judged spam ('verdict'). Only Telegram
// announces it, and only to a destination chosen for it; Web Push and webhooks stay quiet.
export function notifyJunkMail({ userId, accountName, source, messages }) {
  if (!messages.length) return;
  notifyTelegramJunk({ userId, accountName, source, messages })
    .catch(err => console.warn('Telegram junk notification error:', err.message));
}

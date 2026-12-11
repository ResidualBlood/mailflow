import { query } from './db.js';
import { archiveInboxCopy } from './archiveInbox.js';
import { resolveArchiveFolder } from '../utils/mailUtils.js';

// Archives, once a day, the read mail whose Telegram notification went out long enough ago: each
// destination's archive_after_days, counted from the push telegram_pushes records. Mail that
// reached several destinations waits until every one of them has a number of days and all have
// passed, so a destination without one keeps it. Starred mail stays. Each message is archived
// alone through archiveInboxCopy, the move every archive takes (Gmail's All Mail included, and a
// Tencent account's move, which never expunges). Its record goes once it is archived, so mail
// moved back to INBOX later stays there.
export const AUTO_ARCHIVE_LIMIT = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 10 * 60 * 1000;

export async function runTelegramAutoArchive(imapManager, { limit = AUTO_ARCHIVE_LIMIT } = {}) {
  const { rows } = await query(
    `SELECT m.id, m.uid, m.account_id
       FROM (SELECT p.message_id, max(p.delivered_at) AS pushed_at
               FROM telegram_pushes p JOIN telegram_destinations d ON d.id = p.destination_id
              GROUP BY p.message_id
             HAVING bool_and(d.archive_after_days IS NOT NULL
                             AND p.delivered_at <= NOW() - make_interval(days => d.archive_after_days))) due
       JOIN messages m ON m.id = due.message_id
       JOIN email_accounts a ON a.id = m.account_id
      WHERE m.folder = 'INBOX' AND m.is_read = true AND m.is_starred IS NOT TRUE AND m.is_deleted IS NOT TRUE
        AND a.enabled = true AND a.protocol = 'imap'
      ORDER BY due.pushed_at, m.id
      LIMIT $1`,
    [limit]
  );
  const byAccount = new Map();
  for (const row of rows) {
    if (!byAccount.has(row.account_id)) byAccount.set(row.account_id, []);
    byAccount.get(row.account_id).push(row);
  }
  let archived = 0;
  let failed = 0;
  let skipped = 0;
  for (const [accountId, messages] of byAccount) {
    const account = (await query('SELECT * FROM email_accounts WHERE id = $1', [accountId])).rows[0];
    if (!account) continue;
    if (!await resolveArchiveFolder(accountId, account.folder_mappings)) {
      console.warn(`Telegram auto-archive: account ${accountId} has no archive folder; ${messages.length} message(s) left in INBOX`);
      skipped += messages.length;
      continue;
    }
    for (const message of messages) {
      try {
        const result = await archiveInboxCopy(imapManager, account, message);
        if (!result.archived) continue;
        archived++;
        await query('DELETE FROM telegram_pushes WHERE message_id = $1', [message.id]);
      } catch (err) {
        failed++;
        console.warn(`Telegram auto-archive: message ${message.id} of account ${accountId} not archived: ${err.message}`);
      }
    }
  }
  if (rows.length) console.log(`Telegram auto-archive: ${archived} archived, ${failed} failed, ${skipped} skipped of ${rows.length} due`);
  return { due: rows.length, archived, failed, skipped };
}

// In process: the first run shortly after startup, then one a day after each run ends.
export function startTelegramAutoArchive(imapManager) {
  const tick = async () => {
    try {
      await runTelegramAutoArchive(imapManager);
    } catch (err) {
      console.error('Telegram auto-archive run failed:', err.message);
    }
    setTimeout(tick, DAY_MS).unref();
  };
  setTimeout(tick, FIRST_RUN_DELAY_MS).unref();
}

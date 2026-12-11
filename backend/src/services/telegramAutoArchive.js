import { query } from './db.js';
import { archiveCheckedInboxCopy } from './archiveInbox.js';
import { isAllMailFolder, resolveArchiveFolder } from '../utils/mailUtils.js';

// Archives, once a day, the read mail whose Telegram notification went out long enough ago: each
// destination's archive_after_days, counted from the push telegram_pushes records. Mail that
// reached several destinations waits until every one of them has a number of days and all have
// passed, so a destination without one keeps it. Starred mail stays.
//
// No one watches it, so it acts only where it can be sure. Accounts with no archive folder, and
// accounts whose server has no MOVE (where a move is a COPY and a \Deleted flag that can half
// succeed), are left out before the limit is applied, with a log line. Each message is checked
// again in the database right before its move, and the move itself checks the folder's
// UIDVALIDITY and the uid under the mailbox lock (archiveCheckedInboxCopy). A message's record
// goes once it is archived, so mail moved back to INBOX later stays there.
export const AUTO_ARCHIVE_LIMIT = 500;
export const LAST_RUN_KEY = 'telegram_auto_archive:last_run';
const HOUR_MS = 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 10 * 60 * 1000;

// Messages due now, from INBOX rows chosen in the same generation as their folder: f.uid_validity
// is the UIDVALIDITY the rows were read in, and a folder without one is never touched.
const DUE = `
  FROM (SELECT p.message_id, max(p.delivered_at) AS pushed_at
          FROM telegram_pushes p JOIN telegram_destinations d ON d.id = p.destination_id
         GROUP BY p.message_id
        HAVING bool_and(d.archive_after_days IS NOT NULL
                        AND p.delivered_at <= NOW() - make_interval(days => d.archive_after_days))) due
  JOIN messages m ON m.id = due.message_id
  JOIN email_accounts a ON a.id = m.account_id
  JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder
  WHERE m.folder = 'INBOX' AND m.is_read = true AND m.is_starred IS NOT TRUE AND m.is_deleted IS NOT TRUE
    AND a.enabled = true AND a.protocol = 'imap' AND f.uid_validity IS NOT NULL`;

// The accounts with due mail that can be archived: an archive folder, and MOVE on the server.
async function workableAccounts(imapManager) {
  const { rows } = await query(`SELECT DISTINCT m.account_id ${DUE}`);
  const workable = new Map();
  for (const { account_id: accountId } of rows) {
    const account = (await query('SELECT * FROM email_accounts WHERE id = $1', [accountId])).rows[0];
    if (!account) continue;
    const archiveFolder = await resolveArchiveFolder(accountId, account.folder_mappings);
    if (!archiveFolder) {
      console.warn(`Telegram auto-archive: account ${accountId} has no archive folder; its mail stays in INBOX`);
      continue;
    }
    if (!await imapManager.supportsMove(account)) {
      console.warn(`Telegram auto-archive: account ${accountId} has no MOVE on its server; its mail stays in INBOX`);
      continue;
    }
    workable.set(accountId, { account, archiveFolder, allMail: await isAllMailFolder(accountId, archiveFolder) });
  }
  return workable;
}

export async function runTelegramAutoArchive(imapManager, { limit = AUTO_ARCHIVE_LIMIT } = {}) {
  const workable = await workableAccounts(imapManager);
  if (!workable.size) return { due: 0, archived: 0, failed: 0, skipped: 0 };
  const { rows } = await query(
    `SELECT m.id, m.uid, m.account_id, f.uid_validity ${DUE} AND m.account_id = ANY($1::uuid[])
      ORDER BY due.pushed_at, m.id LIMIT $2`,
    [[...workable.keys()], limit]
  );
  let archived = 0;
  let failed = 0;
  let skipped = 0;
  for (const row of rows) {
    const message = { ...row, uid: Number(row.uid) };
    const { account, archiveFolder, allMail } = workable.get(message.account_id);
    try {
      // The user may have starred it, marked it unread or changed a destination since it was chosen.
      const still = await query(`SELECT 1 ${DUE} AND m.id = $1 AND m.account_id = $2 AND m.uid = $3 AND f.uid_validity = $4`,
        [message.id, message.account_id, message.uid, message.uid_validity]);
      if (!still.rows.length) {
        skipped++;
        continue;
      }
      const result = await archiveCheckedInboxCopy(imapManager, account, message, { archiveFolder, allMail });
      if (!result.archived) {
        skipped++;
        console.warn(`Telegram auto-archive: message ${message.id} of account ${account.id} not archived: ${result.reason}`);
        continue;
      }
      archived++;
      await query('DELETE FROM telegram_pushes WHERE message_id = $1', [message.id]);
    } catch (err) {
      failed++;
      console.warn(`Telegram auto-archive: message ${message.id} of account ${account.id} not archived: ${err.message}`);
    }
  }
  if (rows.length) console.log(`Telegram auto-archive: ${archived} archived, ${failed} failed, ${skipped} skipped of ${rows.length} due`);
  return { due: rows.length, archived, failed, skipped };
}

// Runs at most once a day (the database's date) across restarts and processes: the day is
// claimed in kv_store before the run, so a run that fails partway is not repeated that day.
export async function runTelegramAutoArchiveDaily(imapManager) {
  const { rowCount } = await query(
    `INSERT INTO kv_store (key, value, expires_at) VALUES ($1, CURRENT_DATE::text, NULL)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = NULL
     WHERE kv_store.value IS DISTINCT FROM EXCLUDED.value`,
    [LAST_RUN_KEY]
  );
  if (!rowCount) return { skipped: 'ran today' };
  return runTelegramAutoArchive(imapManager);
}

// In process: the first check shortly after startup, then one an hour.
export function startTelegramAutoArchive(imapManager) {
  const tick = async () => {
    try {
      await runTelegramAutoArchiveDaily(imapManager);
    } catch (err) {
      console.error('Telegram auto-archive run failed:', err.message);
    }
    setTimeout(tick, HOUR_MS).unref();
  };
  setTimeout(tick, FIRST_RUN_DELAY_MS).unref();
}

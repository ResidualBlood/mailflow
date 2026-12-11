import { notifyMessageRowsDeleted } from './messageRowsDeleted.js';
import { query } from './db.js';
import { rememberDroppedRows } from './movedRowCarry.js';
import { relocateRow } from './relocateRows.js';
import { resolveArchiveFolder, isAllMailFolder, adjustFolderCounts } from '../utils/mailUtils.js';

// Archive a single INBOX copy of a message: the one guarded per-copy archive move, shared
// by any route that needs "move this INBOX row to the account's Archive and repoint the DB".
// The GTD /done handler owns the surrounding orchestration (mark-read → strip labels →
// archive, plus the partial-success response contract); this primitive owns ONLY the archive
// move itself so that archive semantics — the guard protocol, the Gmail All-Mail branch, the
// race-safe DB repoint, and the count adjustments — live in exactly one place.
//
// Contract, mirroring the move paths in mail.js and imapManager.js:
//   • No Archive folder configured is a SOFT outcome, not a failure: returns
//     { archived: false, noArchiveFolder: true } so the caller can leave the row alone
//     without treating it as an error (in /done the labels are already gone, so the thread
//     has left the rail regardless).
//   • A concurrent /done can move + repoint this same INBOX row between the caller's load
//     and our write. moveMessage is then a silent server-side no-op (the uid no longer lives
//     in INBOX) and returns without throwing. Every DB write is scoped to WHERE folder =
//     'INBOX' and its rowCount is the authority: the loser of that race applies nothing, so
//     we skip the count adjustments and return archived:false rather than double-decrementing
//     INBOX.
//   • Gmail's All Mail is excluded from sync/backfill and the relocate guard, so archiving
//     there just strips the INBOX row from our view: DELETE, not move+repoint, and no
//     destination count (All Mail counts aren't tracked).
//   • IMAP move / DB write failures THROW. The caller maps that to its own failure contract
//     (in /done: HTTP 200 { archived:false, archiveFailed:true } so a mostly-successful action
//     isn't misreported as a 500 and the id stays retryable).
//
// Guard protocol (ref-counted _guardMoveUid/_unguardMoveUid, byte-equivalent to the move
// paths): the source (INBOX, uid) is guarded for the whole move so reconcileDeletes can't
// treat the row as an orphan mid-flight; released in the finally so it is freed even when the
// move or write throws. On a non-UIDPLUS server the new destination uid is unknown, and the
// source uid at the destination can belong to another message (or to none, hiding the moved
// one). So the row is dropped instead of kept on that uid, and a sync of the destination files
// the message under its real uid; the destination's counts come from that sync.
// `fromFolder` defaults to INBOX. GTD's /done also passes a label folder, to archive a copy that
// is the message's only one instead of deleting it. The counts move the row's own unread, read
// back from the guarded write, so an unread copy archives unread.
export async function archiveInboxCopy(imapManager, account, inboxCopy, fromFolder = 'INBOX') {
  const accountId = account.id;
  const archiveFolder = await resolveArchiveFolder(accountId, account.folder_mappings);
  if (!archiveFolder) return { archived: false, noArchiveFolder: true };

  const allMail = await isAllMailFolder(accountId, archiveFolder);
  imapManager._guardMoveUid(accountId, fromFolder, inboxCopy.uid);
  try {
    const newUid = await imapManager.moveMessage(account, inboxCopy.uid, fromFolder, archiveFolder);
    let applied;
    let write;
    if (allMail) {
      write = await query('DELETE FROM messages WHERE id = $1 AND folder = $2 RETURNING is_read, account_id, folder, thread_key', [inboxCopy.id, fromFolder]);
      applied = write.rowCount > 0;
    } else if (newUid != null) {
      write = await query('UPDATE messages SET folder = $1, uid = $2 WHERE id = $3 AND folder = $4 RETURNING is_read', [archiveFolder, newUid, inboxCopy.id, fromFolder]);
      applied = write.rowCount > 0;
    } else {
      write = await query('DELETE FROM messages WHERE id = $1 AND folder = $2 RETURNING *', [inboxCopy.id, fromFolder]);
      applied = write.rowCount > 0;
      rememberDroppedRows(archiveFolder, write.rows);
    }
    const uidKnown = allMail || newUid != null;
    if (applied) {
      const unread = write.rows?.[0]?.is_read === false ? 1 : 0;
      await adjustFolderCounts(accountId, fromFolder, -1, unread ? -1 : 0);
      if (!allMail && uidKnown) await adjustFolderCounts(accountId, archiveFolder, 1, unread);
      if (!uidKnown) {
        imapManager.syncFolderOnDemand(account, archiveFolder)
          .catch(err => console.warn(`Archive: sync of ${archiveFolder} after a move without UIDPLUS failed: ${err.message}`));
      }
    }
    if (allMail || newUid == null) notifyMessageRowsDeleted(account, write.rows, fromFolder);
    // uidKnown: whether the server named the moved message's new uid. Without it the row was
    // dropped and waits for the destination's sync.
    return { archived: applied, noArchiveFolder: false, uidKnown };
  } finally {
    imapManager._unguardMoveUid(accountId, fromFolder, inboxCopy.uid);
  }
}

// The Telegram auto-archive's archive of one INBOX row (telegramAutoArchive.js), which runs with
// no one watching and so takes nothing on trust. `copy` is the row's id, uid and the UIDVALIDITY
// its folder had when the row was chosen; `archiveFolder` and `allMail` the account's archive,
// already resolved. The move is moveMessageChecked: nothing is sent for a changed UIDVALIDITY, a
// server without MOVE or a uid no longer in INBOX. Only a move whose new uid the server named
// counts; any other outcome leaves the row and the counts as they are, for the sync to put right.
// The row is written back only where it still is (account, INBOX, id and uid): relocateRow, the
// bulk routes' re-insert and conflict merge, with a fresh synced_at, or for Gmail's All Mail a
// DELETE. The new uid belongs to the archive's UIDVALIDITY in the COPYUID answer; where the
// archive's rows are of another generation, or either is unknown, that uid can name another
// message among them, so the INBOX row is only dropped and the archive's sync files the message.
export async function archiveCheckedInboxCopy(imapManager, account, copy, { archiveFolder, allMail }) {
  const accountId = account.id;
  imapManager._guardMoveUid(accountId, 'INBOX', copy.uid);
  try {
    const moved = await imapManager.moveMessageChecked(account, copy.uid, 'INBOX', archiveFolder, { expectUidValidity: copy.uid_validity });
    if (moved.newUid == null) return { archived: false, reason: moved.reason };
    let row;
    if (allMail) {
      const write = await query(
        `DELETE FROM messages WHERE id = $1 AND account_id = $2 AND folder = 'INBOX' AND uid = $3
         RETURNING is_read, account_id, folder, thread_key`, [copy.id, accountId, copy.uid]);
      row = write.rows[0] ?? null;
      if (row) notifyMessageRowsDeleted(account, write.rows, 'INBOX');
    } else if (await sameGeneration(accountId, archiveFolder, moved.uidValidity)) {
      row = await relocateRow(copy.id, moved.newUid, archiveFolder, { accountId, folder: 'INBOX', uid: copy.uid });
    } else {
      const write = await query(
        `DELETE FROM messages WHERE id = $1 AND account_id = $2 AND folder = 'INBOX' AND uid = $3 RETURNING *`,
        [copy.id, accountId, copy.uid]);
      row = write.rows[0] ?? null;
      if (!row) return { archived: false, reason: 'rowChanged' };
      rememberDroppedRows(archiveFolder, write.rows);
      notifyMessageRowsDeleted(account, write.rows, 'INBOX');
      await adjustFolderCounts(accountId, 'INBOX', -1, row.is_read === false ? -1 : 0);
      imapManager.syncFolderOnDemand(account, archiveFolder)
        .catch(err => console.warn(`Archive: sync of ${archiveFolder} after a move into another UIDVALIDITY failed: ${err.message}`));
      return { archived: true, uidKnown: false };
    }
    if (!row) return { archived: false, reason: 'rowChanged' };
    const unread = row.is_read === false ? 1 : 0;
    await adjustFolderCounts(accountId, 'INBOX', -1, unread ? -1 : 0);
    if (!allMail) await adjustFolderCounts(accountId, archiveFolder, 1, unread);
    return { archived: true, uidKnown: true };
  } finally {
    imapManager._unguardMoveUid(accountId, 'INBOX', copy.uid);
  }
}

async function sameGeneration(accountId, folder, uidValidity) {
  if (uidValidity == null) return false;
  const stored = (await query('SELECT uid_validity FROM folders WHERE account_id = $1 AND path = $2', [accountId, folder])).rows[0]?.uid_validity;
  return stored != null && String(stored) === String(uidValidity);
}

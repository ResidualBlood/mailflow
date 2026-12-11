import { query } from './db.js';
import { CARRIED_COLUMNS, rememberDroppedRows } from './movedRowCarry.js';

// Columns copied verbatim when a message row is relocated to a new folder/UID via the
// DELETE + reinsert CTE used by the bulk trash / move / archive paths on UIDPLUS servers.
// The destination uid comes from the UIDPLUS map (u.new_uid) and the destination folder is
// always bound as $4; everything else is carried over from the deleted row (d.*).
//
// Excluded on purpose:
//   - id, synced_at        -> use their column defaults (a fresh UUID and timestamp), which
//                             preserves the historical "row gets a new id on move" behavior.
//   - normalized_subject,
//     search_vector,
//     thread_key           -> GENERATED ALWAYS columns; Postgres computes them, and inserting
//                             an explicit value (even NULL) errors.
//   - is_deleted,
//     snippet_attempted_at -> never carried; left at their defaults. The reasons are with the
//                             exclusion list in mail.relocate.test.js.
//
// IMPORTANT: when a migration adds a data column to `messages`, add it to RELOCATE_COPY_COLS
// or a relocate will silently reset it to its default. This list has gone stale twice, dropping
// delivery_addresses (0037), plugin_annotations (0044) and sender_name/sender_email (0050), and
// then forwarded_from_name/forwarded_from_email/forwarded_via (0059). mail.relocate.test.js now
// reads every migration and fails on any messages column that is neither here nor excluded.
const RELOCATE_COPY_COLS = [
  'message_id', 'provider_msgid', 'subject', 'from_name', 'from_email', 'to_addresses', 'cc_addresses',
  'reply_to', 'in_reply_to', 'date', 'snippet', 'is_read', 'is_starred', 'has_attachments',
  'flags', 'body_html', 'body_text', 'attachments', 'thread_references', 'thread_id', 'is_bulk',
  'read_changed_at', 'star_changed_at', 'spam_score_sa', 'spam_score_ml', 'spam_verdict',
  'spam_analyzed_at', 'spam_details', 'spam_user_override', 'category', 'list_unsubscribe',
  'list_unsubscribe_post', 'unsubscribed_at', 'delivery_addresses', 'plugin_annotations',
  'sender_name', 'sender_email', 'forwarded_from_name', 'forwarded_from_email', 'forwarded_via',
  'bcc_addresses',
];
// INSERT target list and the matching SELECT projection. account_id + the carried columns come
// from the deleted row; uid is the UIDPLUS-mapped new uid; folder is the destination ($4).
export const RELOCATE_INSERT_COLS = ['account_id', 'uid', 'folder', ...RELOCATE_COPY_COLS].join(', ');
export const RELOCATE_SELECT_COLS = ['d.account_id', 'u.new_uid', '$4', ...RELOCATE_COPY_COLS.map(c => `d.${c}`)].join(', ');

// On a uid a sync already filed, the synced row is kept with what it read from the server, and
// takes from the moved row what only MailFlow knew (a "Not spam" decision, the category, an
// unsubscribe), which the sync had no carry to restore from. A column the moved row never had
// keeps the synced row's value.
const RELOCATE_CONFLICT_SET = CARRIED_COLUMNS.map(c => `${c} = COALESCE(EXCLUDED.${c}, messages.${c})`).join(', ');

// Move rows to `folder` in one statement: each row whose new uid the server named is re-inserted
// there with every carried column; if a sync already inserted that uid, its row is kept (above). A row
// without a new uid is dropped for the folder's sync to file again (#665), and kept in
// movedRowCarry for that sync to give back what only MailFlow knew about it.
export async function relocateRows(ids, newUids, folder) {
  return (await relocate(ids, newUids, folder)).dropped;
}

// One row, moved from `from` (account, folder and uid) to `folder` under `newUid`. Only the row
// still in that place is taken: one a sync rebuilt, or that went elsewhere meanwhile, is left
// alone. Resolves the source row as it was, or null when nothing was moved.
export async function relocateRow(id, newUid, folder, from) {
  const { moved } = await relocate([id], new Map([[id, newUid]]), folder, from);
  return moved[0] ?? null;
}

async function relocate(ids, newUids, folder, from) {
  const withUid = ids.filter(id => newUids.has(id));
  const params = [ids, withUid, withUid.map(id => newUids.get(id)), folder];
  let source = 'DELETE FROM messages WHERE id = ANY($1::uuid[]) RETURNING *';
  if (from) {
    params.push(from.accountId, from.folder, from.uid);
    source = 'DELETE FROM messages WHERE id = ANY($1::uuid[]) AND account_id = $5 AND folder = $6 AND uid = $7 RETURNING *';
  }
  const result = await query(`
    WITH deleted AS (
      ${source}
    ),
    uid_map(src_id, new_uid) AS (
      SELECT * FROM unnest($2::uuid[], $3::bigint[])
    ),
    relocated AS (
      INSERT INTO messages (${RELOCATE_INSERT_COLS})
      SELECT ${RELOCATE_SELECT_COLS}
      FROM deleted d
      JOIN uid_map u ON d.id = u.src_id
      ON CONFLICT (account_id, uid, folder) DO UPDATE SET ${RELOCATE_CONFLICT_SET}
    )
    SELECT d.*, d.id = ANY($2::uuid[]) AS relocated_ FROM deleted d
  `, params);
  const dropped = [];
  const moved = [];
  for (const { relocated_: relocated, ...row } of result?.rows || []) (relocated ? moved : dropped).push(row);
  rememberDroppedRows(folder, dropped);
  return { dropped, moved };
}

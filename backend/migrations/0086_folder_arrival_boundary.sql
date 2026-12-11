-- The UIDNEXT a folder's first sync in its current UID epoch saw (imapManager syncMessages). Mail
-- below it was already in the folder when MailFlow first looked, so it is not announced as new
-- mail. Folders synced before this migration get 0: all their mail counts as before, and an
-- account that is already connected keeps its notifications across the upgrade.
ALTER TABLE folders
  ADD COLUMN IF NOT EXISTS arrival_uid_next bigint,
  ADD COLUMN IF NOT EXISTS arrival_uid_validity bigint;
UPDATE folders SET arrival_uid_next = 0, arrival_uid_validity = uid_validity
  WHERE arrival_uid_next IS NULL;

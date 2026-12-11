-- A delete into Trash gives the message row a new id in place (routes/mail.js deleteMessage), and
-- 0087's telegram_pushes key, ON DELETE CASCADE only, refused that UPDATE, so the request failed.
-- The record now follows the row to its new id, as message_search's key does (0080). A record
-- still goes when its row is deleted, as before.
ALTER TABLE telegram_pushes
  DROP CONSTRAINT IF EXISTS telegram_pushes_message_id_fkey,
  ADD CONSTRAINT telegram_pushes_message_id_fkey
    FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE ON UPDATE CASCADE;

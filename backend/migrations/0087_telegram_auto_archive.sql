-- Auto-archive by Telegram destination (services/telegramAutoArchive.js). A destination's
-- archive_after_days is how long after its push mail it announced, once read, leaves INBOX;
-- NULL never archives anything. telegram_pushes holds where each message's notification was
-- accepted: only a message's own notification counts, never one counting several messages.
ALTER TABLE telegram_destinations ADD COLUMN IF NOT EXISTS archive_after_days INTEGER
  CHECK (archive_after_days BETWEEN 1 AND 3650);

CREATE TABLE IF NOT EXISTS telegram_pushes (
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  destination_id UUID NOT NULL REFERENCES telegram_destinations(id) ON DELETE CASCADE,
  delivered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (message_id, destination_id)
);
CREATE INDEX IF NOT EXISTS idx_telegram_pushes_destination ON telegram_pushes(destination_id);

-- Whether mail a destination announces is marked read once Telegram accepts the notification.
-- Off by default, so nothing changes until a user turns it on.
ALTER TABLE telegram_destinations ADD COLUMN IF NOT EXISTS mark_read_after_push BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS telegram_destinations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT false,
  receives_codes BOOLEAN NOT NULL DEFAULT false,
  enabled BOOLEAN NOT NULL DEFAULT false,
  bot_token TEXT,
  chat_id TEXT,
  message_thread_id BIGINT CHECK (message_thread_id > 0),
  excerpt_length INTEGER NOT NULL DEFAULT 1500 CHECK (excerpt_length BETWEEN 0 AND 3000),
  split_long BOOLEAN NOT NULL DEFAULT true,
  batch_limit INTEGER NOT NULL DEFAULT 5 CHECK (batch_limit BETWEEN 1 AND 20),
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  revision UUID NOT NULL DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_telegram_destinations_user ON telegram_destinations (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_telegram_destinations_one_default ON telegram_destinations (user_id) WHERE is_default;
CREATE UNIQUE INDEX IF NOT EXISTS idx_telegram_destinations_one_code ON telegram_destinations (user_id) WHERE receives_codes;

-- notification_telegram stays in place so the previous release still finds its settings after a rollback.
INSERT INTO telegram_destinations (user_id, name, is_default, enabled, bot_token, chat_id, failures, last_error)
SELECT user_id, 'Telegram', true, enabled, bot_token, chat_id, failures, last_error
FROM notification_telegram
WHERE bot_token IS NOT NULL OR chat_id IS NOT NULL;

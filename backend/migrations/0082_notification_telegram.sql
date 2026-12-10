CREATE TABLE IF NOT EXISTS notification_telegram (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT false,
  bot_token TEXT,
  chat_id TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  revision UUID NOT NULL DEFAULT gen_random_uuid()
);

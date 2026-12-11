-- The destination that gets mail from Junk and mail MailFlow judges spam. None by default, so
-- nothing changes until a user chooses one.
ALTER TABLE telegram_destinations ADD COLUMN IF NOT EXISTS receives_junk BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS idx_telegram_destinations_one_junk ON telegram_destinations (user_id) WHERE receives_junk;

// Gmail tells the session with INBOX selected about new mail up to half a minute late (IDLE, and
// NOOP and STATUS there alike); a session that selects the folder again sees it at once. This one
// only looks: it EXAMINEs the folders every few seconds and says when a UIDNEXT grew. It never
// fetches, and never sends CLOSE, which would expunge.
import { extractImapError } from './imapError.js';

const BACKOFF_MS = 60_000;
const BACKOFF_MAX_MS = 5 * 60_000;

// connect() resolves to a connected client, or null when the account is gone. onNewMail resolves
// false while it cannot take the mail, and is asked again the next round. Any failure, here or
// there, closes the session and backs off. backoff is the caller's, so it outlives this watch.
export function startMailboxWatch({ label, intervalMs, connect, folders, open, paused, onNewMail, backoff = { ms: 0, until: 0 } }) {
  const seen = new Map(); // path -> { validity, uidNext } taken by onNewMail
  let client = null;
  let timer = null;
  let stopped = false;
  let syncing = false;

  const close = () => {
    try { client?.close(); } catch { /* already closed */ }
    client = null;
  };

  const look = async () => {
    // The provider is limiting the account: give the session back, the sync needs it more.
    if (paused()) return close();
    if (!client) {
      const next = await connect();
      if (next === null) stopped = true;
      client = next;
      if (stopped) return close();
    }
    for (const [index, path] of (await folders()).entries()) {
      if (stopped) return;
      let mailbox;
      try {
        mailbox = await open(client, path);
      } catch (err) {
        // A Junk folder renamed or deleted must not take INBOX down with it.
        if (!index || !['NONEXISTENT', 'TRYCREATE'].includes(err.serverResponseCode)) throw err;
        continue;
      }
      if (stopped) return;
      // Without both there is no telling new mail apart, and every round would sync.
      if (!mailbox?.uidNext || !mailbox.uidValidity) throw new Error('EXAMINE gave no UIDNEXT or UIDVALIDITY');
      const now = { validity: String(mailbox.uidValidity), uidNext: mailbox.uidNext };
      const before = seen.get(path);
      // The first look is reported too: only the caller knows what the last sync had seen.
      if (before?.validity === now.validity && now.uidNext <= before.uidNext) continue;
      syncing = true;
      if (await onNewMail(path, now)) seen.set(path, now);
      syncing = false;
    }
    backoff.ms = 0;
  };

  const run = async () => {
    try {
      await look();
    } catch (err) {
      close();
      // stop() fails the look it interrupts. A sync it does not touch, so that failure counts.
      if (stopped && !syncing) return;
      syncing = false;
      backoff.ms = Math.min(backoff.ms * 2 || BACKOFF_MS, BACKOFF_MAX_MS);
      backoff.until = Date.now() + backoff.ms;
      console.warn(`New mail watch for ${label} failed, next try in ${backoff.ms / 1000} s: ${extractImapError(err)}`);
    }
    if (!stopped) timer = setTimeout(run, backoff.ms || intervalMs);
  };

  timer = setTimeout(run, Math.max(intervalMs, backoff.until - Date.now()));
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      close();
    },
  };
}

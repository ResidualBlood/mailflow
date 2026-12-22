// Gmail tells the session with INBOX selected about new mail up to half a minute late (IDLE, and
// NOOP and STATUS there alike); a session that selects the folder again sees it at once. This one
// only looks: it EXAMINEs the folders every few seconds and says when a UIDNEXT grew. It never
// fetches, and never sends CLOSE, which would expunge.
import { extractImapError } from './imapError.js';

const BACKOFF_MS = 60_000;
const BACKOFF_MAX_MS = 5 * 60_000;

// connect() resolves to a connected client, or null when the account is gone. onNewMail resolves
// false while it cannot take the mail, and is asked again the next round. Any failure, here or
// there, closes the session and backs off.
export function startMailboxWatch({ label, intervalMs, connect, folders, open, paused, onNewMail }) {
  const seen = new Map(); // path -> { validity, uidNext } taken by onNewMail
  let client = null;
  let timer = null;
  let stopped = false;
  let backoffMs = 0;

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
      if (!mailbox) throw new Error('The session is gone');
      const now = { validity: String(mailbox.uidValidity), uidNext: mailbox.uidNext };
      const before = seen.get(path);
      // The first look is reported too: only the caller knows what the last sync had seen.
      if (before?.validity === now.validity && now.uidNext <= before.uidNext) continue;
      if (await onNewMail(path, now)) seen.set(path, now);
    }
    backoffMs = 0;
  };

  const run = async () => {
    try {
      await look();
    } catch (err) {
      close();
      if (stopped) return;
      backoffMs = Math.min(backoffMs * 2 || BACKOFF_MS, BACKOFF_MAX_MS);
      console.warn(`New mail watch for ${label} failed, next try in ${backoffMs / 1000} s: ${extractImapError(err)}`);
    }
    if (!stopped) timer = setTimeout(run, backoffMs || intervalMs);
  };

  timer = setTimeout(run, intervalMs);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      close();
    },
  };
}

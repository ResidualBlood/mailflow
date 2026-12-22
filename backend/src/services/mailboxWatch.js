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

  const close = () => {
    try { client?.close(); } catch { /* already closed */ }
    client = null;
  };

  const look = async () => {
    // Limited by the provider, or still backing off (a replaced watch may report a failure late).
    if (paused() || Date.now() < backoff.until) return close();
    if (!client) {
      const next = await connect();
      if (next === null) stopped = true;
      client = next;
      if (stopped) return close();
      if (!client) return; // a backoff began while connecting
    }
    let owed = false;
    for (const [index, path] of (await folders()).entries()) {
      if (stopped) return;
      let mailbox;
      try {
        mailbox = await open(client, path);
      } catch (err) {
        if (stopped) return; // stop() closed the session under it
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
      if (await onNewMail(path, now)) seen.set(path, now);
      else owed = true;
    }
    // A sync still owed is no success yet: the next failure waits longer.
    if (!owed && Date.now() >= backoff.until) backoff.ms = 0;
  };

  const schedule = () => setTimeout(run, Math.max(intervalMs, backoff.until - Date.now()));

  const run = async () => {
    try {
      await look();
    } catch (err) {
      close();
      backoff.ms = Math.min(backoff.ms * 2 || BACKOFF_MS, BACKOFF_MAX_MS);
      backoff.until = Date.now() + backoff.ms;
      console.warn(`New mail watch for ${label} failed, next try in ${backoff.ms / 1000} s: ${extractImapError(err)}`);
    }
    if (!stopped) timer = schedule();
  };

  timer = schedule();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      close();
    },
  };
}

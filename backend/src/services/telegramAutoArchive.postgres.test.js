// Auto-archive by Telegram destination (migration 0087) on PostgreSQL: which mail the daily run
// takes out of INBOX, how it writes the move back, and how a push is recorded in telegram_pushes.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'crypto';
import pg from 'pg';

const h = vi.hoisted(() => ({ pool: null }));

vi.mock('./db.js', () => ({
  pool: { connect: (...a) => h.pool.connect(...a), query: (...a) => h.pool.query(...a) },
  query: (text, params) => h.pool.query(text, params),
  withTransaction: async fn => {
    const client = await h.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },
}));

import { runMigrations } from './migrations.js';
import { LAST_RUN_KEY, runTelegramAutoArchive, runTelegramAutoArchiveDaily } from './telegramAutoArchive.js';
import { notifyTelegram } from './telegram.js';

const ADMIN_URL = process.env.MAILFLOW_TEST_DATABASE_URL;
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!ADMIN_URL)('Telegram auto-archive on PostgreSQL', () => {
  const name = `mailflow_autoarchive_${randomBytes(4).toString('hex')}`;
  let admin, user, accounts, dests, warn;
  let nextUid = 100;

  // The mail engine as the run sees it. moveMessageChecked stands for the checked IMAP move, whose
  // own checks imapTencentDelete.test.js covers against a fake server; here it names a new uid in
  // the archive's generation 1, which is what the folders rows hold.
  const engine = ({ noMove = [], move } = {}) => {
    const mgr = {
      moves: [],
      _guardMoveUid: vi.fn(),
      _unguardMoveUid: vi.fn(),
      syncFolderOnDemand: vi.fn(async () => {}),
      supportsMove: vi.fn(async account => !noMove.includes(account.email_address)),
      moveMessageChecked: vi.fn(async (account, uid, from, to, { expectUidValidity }) => {
        mgr.moves.push([account.email_address, Number(uid), from, to, String(expectUidValidity)]);
        return move ? move(account, Number(uid)) : { newUid: 900 + Number(uid), uidValidity: 1n };
      }),
    };
    // The unchecked move the first version used, so its runs meet the same server.
    mgr.moveMessage = vi.fn(async (account, uid, from, to) => (await mgr.moveMessageChecked(account, uid, from, to, {})).newUid ?? null);
    return mgr;
  };

  const account = async (email, host, folders) => {
    const { rows: [a] } = await h.pool.query(
      "INSERT INTO email_accounts (user_id, name, email_address, imap_host) VALUES ($1, $2, $2, $3) RETURNING *", [user, email, host]);
    for (const [path, special] of [['INBOX', null], ...folders]) {
      await h.pool.query('INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES ($1, $2, $2, $3, 1)', [a.id, path, special]);
    }
    return a;
  };
  const destination = async (label, days) => (await h.pool.query(
    'INSERT INTO telegram_destinations (user_id, name, archive_after_days) VALUES ($1, $2, $3) RETURNING id', [user, label, days])).rows[0].id;
  // A message in INBOX of `acct`, pushed to each destination `daysAgo` days ago.
  const message = async (acct, pushes, { read = true, starred = false, folder = 'INBOX' } = {}) => {
    const uid = nextUid++;
    const { rows: [m] } = await h.pool.query(
      `INSERT INTO messages (account_id, uid, folder, subject, is_read, is_starred, body_text) VALUES ($1, $2, $3, $4, $5, $6, 'Hello')
       RETURNING id, uid, subject`, [acct.id, uid, folder, `m${uid}`, read, starred]);
    for (const [dest, daysAgo] of pushes) {
      await h.pool.query('INSERT INTO telegram_pushes (message_id, destination_id, delivered_at) VALUES ($1, $2, $3)',
        [m.id, dest, new Date(Date.now() - daysAgo * DAY)]);
    }
    return { ...m, uid: Number(m.uid) };
  };
  // A relocated row gets a new id, so rows are found by their subject.
  const rowsOf = async m => (await h.pool.query('SELECT folder, uid::int AS uid, synced_at FROM messages WHERE subject = $1 ORDER BY folder', [m.subject])).rows;
  const folderOf = async m => (await rowsOf(m)).map(r => r.folder).join(',') || null;
  const pushesOf = async m => (await h.pool.query('SELECT destination_id FROM telegram_pushes WHERE message_id = $1', [m.id])).rows;
  const countsOf = async (acct, path) => (await h.pool.query('SELECT total_count, unread_count FROM folders WHERE account_id = $1 AND path = $2', [acct.id, path])).rows[0];

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    h.pool = new pg.Pool({ connectionString: url.toString() });
    await runMigrations();
    user = (await h.pool.query("INSERT INTO users (username) VALUES ('ann') RETURNING id")).rows[0].id;
    accounts = {
      work: await account('ann@example.com', 'imap.example.com', [['Archive', '\\Archive']]),
      gmail: await account('ann@gmail.com', 'imap.gmail.com', [['[Gmail]/All Mail', '\\All']]),
      qq: await account('ann@qq.com', 'imap.qq.com', [['Archive', '\\Archive']]),
      bare: await account('ann@bare.example', 'imap.bare.example', [['Sent', '\\Sent']]),
      old: await account('ann@old.example', 'imap.old.example', [['Archive', '\\Archive']]),
    };
    dests = { codes: await destination('Codes', 1), ads: await destination('Ads', 7), bills: await destination('Bills', 30), work: await destination('Work', null) };
  }, 60_000);

  afterAll(async () => {
    await h.pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.end();
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    await h.pool.query('DELETE FROM messages');
    await h.pool.query('UPDATE folders SET total_count = 10, unread_count = 0, uid_validity = 1');
    await h.pool.query('UPDATE telegram_destinations SET archive_after_days = CASE name WHEN $1 THEN 1 WHEN $2 THEN 7 WHEN $3 THEN 30 ELSE NULL END', ['Codes', 'Ads', 'Bills']);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('migration 0087 adds the setting, empty by default and limited to 1 to 3650 days', async () => {
    const { rows: [d] } = await h.pool.query("INSERT INTO telegram_destinations (user_id, name) VALUES ($1, 'Plain') RETURNING archive_after_days", [user]);
    expect(d.archive_after_days).toBe(null);
    for (const bad of [0, 3651]) {
      await expect(h.pool.query("INSERT INTO telegram_destinations (user_id, name, archive_after_days) VALUES ($1, 'Bad', $2)", [user, bad]))
        .rejects.toThrow(/check constraint/);
    }
    await h.pool.query("DELETE FROM telegram_destinations WHERE name = 'Plain'");
  });

  it('archives read mail once its destination\'s days have passed, and nothing else', async () => {
    const due = await message(accounts.work, [[dests.ads, 8]]);
    const code = await message(accounts.work, [[dests.codes, 2]]);
    const unread = await message(accounts.work, [[dests.ads, 8]], { read: false });
    const starred = await message(accounts.work, [[dests.ads, 8]], { starred: true });
    const recent = await message(accounts.work, [[dests.bills, 29]]);
    const never = await message(accounts.work, [[dests.work, 400]]);
    const unpushed = await message(accounts.work, []);
    const alsoNever = await message(accounts.work, [[dests.ads, 8], [dests.work, 8]]);
    const notYetEverywhere = await message(accounts.work, [[dests.codes, 2], [dests.bills, 2]]);
    const elsewhere = await message(accounts.work, [[dests.ads, 8]], { folder: 'Archive' });

    const mgr = engine();
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 2, failed: 0 });

    // The uid and the UIDVALIDITY its folder had when the rows were chosen.
    expect(mgr.moves.map(([, uid, from, to, validity]) => [uid, from, to, validity]).sort())
      .toEqual([[due.uid, 'INBOX', 'Archive', '1'], [code.uid, 'INBOX', 'Archive', '1']].sort());
    expect(await rowsOf(due)).toEqual([expect.objectContaining({ folder: 'Archive', uid: 900 + due.uid })]);
    expect(await folderOf(code)).toBe('Archive');
    for (const m of [unread, starred, recent, never, unpushed, alsoNever, notYetEverywhere]) expect(await folderOf(m)).toBe('INBOX');
    expect(await folderOf(elsewhere)).toBe('Archive');
    // Done with: a message moved back to INBOX later is not archived again.
    expect(await pushesOf(due)).toEqual([]);
    expect(await pushesOf(recent)).toHaveLength(1);
    expect(await countsOf(accounts.work, 'INBOX')).toEqual({ total_count: 8, unread_count: 0 });
    expect(await countsOf(accounts.work, 'Archive')).toEqual({ total_count: 12, unread_count: 0 });
    expect(mgr._guardMoveUid).toHaveBeenCalledWith(accounts.work.id, 'INBOX', due.uid);

    const again = engine();
    expect(await runTelegramAutoArchive(again)).toMatchObject({ archived: 0 });
    expect(again.moves).toEqual([]);
  });

  it('archives Gmail mail to All Mail, dropping the INBOX row', async () => {
    const m = await message(accounts.gmail, [[dests.ads, 8]]);
    const mgr = engine();
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 1 });
    expect(mgr.moves).toEqual([['ann@gmail.com', m.uid, 'INBOX', '[Gmail]/All Mail', '1']]);
    expect(await folderOf(m)).toBe(null);
    expect((await h.pool.query('SELECT count(*)::int AS n FROM telegram_pushes WHERE message_id = $1', [m.id])).rows[0].n).toBe(0);
  });

  it('archives Tencent mail too, through the same checked move', async () => {
    const m = await message(accounts.qq, [[dests.codes, 2]]);
    const mgr = engine();
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 1 });
    expect(mgr.moves).toEqual([['ann@qq.com', m.uid, 'INBOX', 'Archive', '1']]);
    expect(await folderOf(m)).toBe('Archive');
  });

  it('leaves INBOX alone while its UIDVALIDITY is unknown', async () => {
    await h.pool.query("UPDATE folders SET uid_validity = NULL WHERE account_id = $1 AND path = 'INBOX'", [accounts.work.id]);
    const m = await message(accounts.work, [[dests.ads, 8]]);
    const mgr = engine();
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 0 });
    expect(mgr.moves).toEqual([]);
    expect(await folderOf(m)).toBe('INBOX');
  });

  it('checks each message again before its move: starred, marked unread, its days cleared or its folder regenerated since it was chosen', async () => {
    const first = await message(accounts.work, [[dests.ads, 50]]);
    const clearedLater = await message(accounts.work, [[dests.bills, 40]]);
    const starredLater = await message(accounts.work, [[dests.ads, 19]]);
    const unreadLater = await message(accounts.work, [[dests.ads, 18]]);
    const regenerated = await message(accounts.qq, [[dests.ads, 17]]);
    const mgr = engine({
      move: async (account, uid) => {
        await h.pool.query('UPDATE messages SET is_starred = true WHERE id = $1', [starredLater.id]);
        await h.pool.query('UPDATE messages SET is_read = false WHERE id = $1', [unreadLater.id]);
        await h.pool.query('UPDATE telegram_destinations SET archive_after_days = NULL WHERE id = $1', [dests.bills]);
        await h.pool.query("UPDATE folders SET uid_validity = 2 WHERE account_id = $1 AND path = 'INBOX'", [accounts.qq.id]);
        return { newUid: 900 + uid, uidValidity: 1n };
      },
    });
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ due: 5, archived: 1, skipped: 4 });
    expect(mgr.moves.map(([, uid]) => uid)).toEqual([first.uid]);
    expect(await folderOf(first)).toBe('Archive');
    for (const m of [clearedLater, starredLater, unreadLater, regenerated]) expect(await folderOf(m)).toBe('INBOX');
  });

  it('leaves the row and the counts alone when the move did not happen or was not confirmed', async () => {
    const gone = await message(accounts.work, [[dests.ads, 8]]);
    const unconfirmed = await message(accounts.work, [[dests.ads, 7.5]]);
    const mgr = engine({ move: async (account, uid) => ({ reason: uid === gone.uid ? 'gone' : 'unconfirmed' }) });
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 0, skipped: 2 });
    expect(await folderOf(gone)).toBe('INBOX');
    expect(await folderOf(unconfirmed)).toBe('INBOX');
    expect(await countsOf(accounts.work, 'INBOX')).toEqual({ total_count: 10, unread_count: 0 });
    expect(await countsOf(accounts.work, 'Archive')).toEqual({ total_count: 10, unread_count: 0 });
    expect(await pushesOf(gone)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not archived: gone'));
  });

  it('writes the move back only to the row still at that account, folder and uid', async () => {
    const m = await message(accounts.work, [[dests.ads, 8]]);
    // A sync rebuilt INBOX while the move ran, and the row now has another uid.
    const mgr = engine({ move: async (account, uid) => {
      await h.pool.query('UPDATE messages SET uid = 5000 WHERE id = $1', [m.id]);
      return { newUid: 900 + uid, uidValidity: 1n };
    } });
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 0, skipped: 1 });
    expect(await rowsOf(m)).toEqual([expect.objectContaining({ folder: 'INBOX', uid: 5000 })]);
    expect(await countsOf(accounts.work, 'INBOX')).toEqual({ total_count: 10, unread_count: 0 });
  });

  it('writes back as the bulk archive does: a fresh synced_at, and a merge with a row the sync already filed', async () => {
    const plain = await message(accounts.work, [[dests.ads, 9]]);
    const filed = await message(accounts.work, [[dests.ads, 8]]);
    await h.pool.query("UPDATE messages SET spam_user_override = 'ham' WHERE id = $1", [filed.id]);
    await h.pool.query(`INSERT INTO messages (account_id, uid, folder, subject, is_read, synced_at)
      VALUES ($1, $2, 'Archive', $3, true, NOW() - interval '1 hour')`, [accounts.work.id, 900 + filed.uid, filed.subject]);
    const before = new Date(Date.now() - 1000);
    expect(await runTelegramAutoArchive(engine())).toMatchObject({ archived: 2, failed: 0 });
    const [moved] = await rowsOf(plain);
    expect(moved).toMatchObject({ folder: 'Archive', uid: 900 + plain.uid });
    expect(moved.synced_at.getTime()).toBeGreaterThanOrEqual(before.getTime());
    const merged = (await h.pool.query('SELECT folder, uid::int AS uid, spam_user_override FROM messages WHERE subject = $1', [filed.subject])).rows;
    expect(merged).toEqual([{ folder: 'Archive', uid: 900 + filed.uid, spam_user_override: 'ham' }]);
  });

  it('leaves accounts with no archive folder or no MOVE out before the limit, saying so in the log', async () => {
    for (let i = 0; i < 3; i++) await message(accounts.bare, [[dests.ads, 30 + i]]);
    for (let i = 0; i < 3; i++) await message(accounts.old, [[dests.ads, 30 + i]]);
    const ready = await message(accounts.work, [[dests.ads, 8]]);
    const mgr = engine({ noMove: ['ann@old.example'] });
    expect(await runTelegramAutoArchive(mgr, { limit: 2 })).toEqual({ due: 1, archived: 1, failed: 0, skipped: 0 });
    expect(mgr.moves.map(([email]) => email)).toEqual(['ann@example.com']);
    expect(await folderOf(ready)).toBe('Archive');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`account ${accounts.bare.id} has no archive folder`)));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`account ${accounts.old.id} has no MOVE`)));
  });

  it('takes at most the limit in one run, the longest due first, and logs a move that fails', async () => {
    const older = await message(accounts.work, [[dests.ads, 20]]);
    const newer = await message(accounts.work, [[dests.ads, 9]]);
    expect(await runTelegramAutoArchive(engine(), { limit: 1 })).toMatchObject({ archived: 1 });
    expect(await folderOf(older)).toBe('Archive');
    expect(await folderOf(newer)).toBe('INBOX');

    const failing = engine({ move: async () => { throw new Error('connection lost'); } });
    expect(await runTelegramAutoArchive(failing)).toMatchObject({ archived: 0, failed: 1 });
    expect(await folderOf(newer)).toBe('INBOX');
    expect(await pushesOf(newer)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection lost'));
  });

  it('runs once a day, also across a restart, remembered in the database', async () => {
    await h.pool.query('DELETE FROM kv_store WHERE key = $1', [LAST_RUN_KEY]);
    const m = await message(accounts.work, [[dests.ads, 8]]);
    const first = engine();
    expect(await runTelegramAutoArchiveDaily(first)).toMatchObject({ archived: 1 });
    // A restart: a new process, the same database.
    await message(accounts.work, [[dests.ads, 8]]);
    const second = engine();
    expect(await runTelegramAutoArchiveDaily(second)).toEqual({ skipped: 'ran today' });
    expect(second.supportsMove).not.toHaveBeenCalled();
    expect(second.moves).toEqual([]);
    expect(await folderOf(m)).toBe('Archive');

    await h.pool.query("UPDATE kv_store SET value = '2000-01-01' WHERE key = $1", [LAST_RUN_KEY]);
    expect(await runTelegramAutoArchiveDaily(engine())).toMatchObject({ archived: 1 });
  });

  it('records the destination a notification reached in telegram_pushes', async () => {
    const m = await message(accounts.work, [], { read: false });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) });
    vi.stubGlobal('fetch', fetchMock);
    const oldKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = 'cd'.repeat(32);
    try {
      const { encrypt } = await import('./encryption.js');
      await h.pool.query("UPDATE telegram_destinations SET enabled = true, is_default = true, bot_token = $2, chat_id = '42' WHERE id = $1",
        [dests.ads, encrypt(`1:${'test-token-'.repeat(3)}`)]);
      await notifyTelegram({ userId: user, accountName: 'Work', alertMessages: [{ id: m.id, subject: 'Hello', fromEmail: 'a@example.com' }], routes: [[{ ai: 'off' }]] });
    } finally {
      vi.unstubAllGlobals();
      if (oldKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = oldKey;
      await h.pool.query('UPDATE telegram_destinations SET enabled = false, is_default = false, bot_token = NULL, chat_id = NULL WHERE id = $1', [dests.ads]);
    }
    expect(fetchMock).toHaveBeenCalled();
    const rows = (await h.pool.query('SELECT destination_id, delivered_at FROM telegram_pushes WHERE message_id = $1', [m.id])).rows;
    expect(rows).toEqual([{ destination_id: dests.ads, delivered_at: expect.any(Date) }]);
    expect(Date.now() - rows[0].delivered_at.getTime()).toBeLessThan(60_000);
  });

  it('drops the INBOX row when the archive\'s rows are of another generation than COPYUID named, for its sync to file the message', async () => {
    const m = await message(accounts.work, [[dests.ads, 8]]);
    await h.pool.query("UPDATE messages SET spam_user_override = 'ham' WHERE id = $1", [m.id]);
    await h.pool.query("INSERT INTO messages (account_id, uid, folder, subject, spam_user_override) VALUES ($1, $2, 'Archive', 'old occupant', 'spam')", [accounts.work.id, 900 + m.uid]);
    const mgr = engine({ move: (_account, uid) => ({ newUid: 900 + uid, uidValidity: 2n }) });
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 1, failed: 0 });
    expect(await folderOf(m)).toBe(null);
    expect((await h.pool.query("SELECT subject, spam_user_override FROM messages WHERE account_id = $1 AND folder = 'Archive'", [accounts.work.id])).rows)
      .toEqual([{ subject: 'old occupant', spam_user_override: 'spam' }]);
    expect(await countsOf(accounts.work, 'INBOX')).toEqual({ total_count: 9, unread_count: 0 });
    expect(await countsOf(accounts.work, 'Archive')).toEqual({ total_count: 10, unread_count: 0 });
    expect(mgr.syncFolderOnDemand).toHaveBeenCalledWith(expect.objectContaining({ id: accounts.work.id }), 'Archive');
    expect(mgr.moves).toHaveLength(1);
  });

  // Moved from the second independent review (review-auto-archive.md, round two, A), unchanged.
  it('independent round two: retains a stale destination row without merging data from a different generation', async () => {
    const source = await message(accounts.qq, [[dests.ads, 8]]);
    await h.pool.query("UPDATE messages SET spam_user_override = 'ham' WHERE id = $1", [source.id]);
    await h.pool.query("INSERT INTO messages (account_id, uid, folder, subject, spam_user_override) VALUES ($1, $2, 'Archive', 'old occupant', 'spam')", [accounts.qq.id, 900 + source.uid]);
    const result = await runTelegramAutoArchive(engine({
      move: (_account, uid) => ({ newUid: 900 + uid, uidValidity: 2n }),
    }));
    const { rows } = await h.pool.query("SELECT subject, spam_user_override FROM messages WHERE account_id = $1 AND folder = 'Archive' AND uid = $2", [accounts.qq.id, 900 + source.uid]);
    expect(rows, JSON.stringify(result)).toEqual([{ subject: 'old occupant', spam_user_override: 'spam' }]);
  });

  it('independent round two: atomically claims the day across two concurrent callers', async () => {
    await h.pool.query('DELETE FROM kv_store WHERE key = $1', [LAST_RUN_KEY]);
    const first = engine();
    const second = engine();
    const item = await message(accounts.qq, [[dests.ads, 8]]);
    const outcomes = await Promise.all([runTelegramAutoArchiveDaily(first), runTelegramAutoArchiveDaily(second)]);
    expect(outcomes).toEqual(expect.arrayContaining([{ skipped: 'ran today' }, expect.objectContaining({ archived: 1 })]));
    expect([...first.moves, ...second.moves]).toEqual([[accounts.qq.email_address, item.uid, 'INBOX', 'Archive', '1']]);
  });
});

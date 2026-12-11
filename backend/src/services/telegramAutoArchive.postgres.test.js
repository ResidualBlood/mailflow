// Auto-archive by Telegram destination (migration 0087) on PostgreSQL: which mail the daily run
// takes out of INBOX, and how a push is recorded in telegram_pushes.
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
import { runTelegramAutoArchive } from './telegramAutoArchive.js';
import { notifyTelegram } from './telegram.js';

const ADMIN_URL = process.env.MAILFLOW_TEST_DATABASE_URL;
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!ADMIN_URL)('Telegram auto-archive on PostgreSQL', () => {
  const name = `mailflow_autoarchive_${randomBytes(4).toString('hex')}`;
  let admin, user, accounts, dests, warn;
  let nextUid = 100;

  const engine = () => {
    const mgr = {
      moves: [],
      _guardMoveUid: vi.fn(),
      _unguardMoveUid: vi.fn(),
      syncFolderOnDemand: vi.fn(async () => {}),
      moveMessage: vi.fn(async (account, uid, from, to) => {
        mgr.moves.push([account.email_address, Number(uid), from, to]);
        return 900 + Number(uid);
      }),
    };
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
       RETURNING id, uid`, [acct.id, uid, folder, `m${uid}`, read, starred]);
    for (const [dest, daysAgo] of pushes) {
      await h.pool.query('INSERT INTO telegram_pushes (message_id, destination_id, delivered_at) VALUES ($1, $2, $3)',
        [m.id, dest, new Date(Date.now() - daysAgo * DAY)]);
    }
    return m;
  };
  const folderOf = async id => (await h.pool.query('SELECT folder FROM messages WHERE id = $1', [id])).rows[0]?.folder ?? null;
  const pushesOf = async id => (await h.pool.query('SELECT destination_id FROM telegram_pushes WHERE message_id = $1', [id])).rows;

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

    expect(mgr.moves.map(([, uid, from, to]) => [uid, from, to]).sort()).toEqual([[due.uid, 'INBOX', 'Archive'], [code.uid, 'INBOX', 'Archive']].map(([u, f, t]) => [Number(u), f, t]).sort());
    expect(await folderOf(due.id)).toBe('Archive');
    expect(await folderOf(code.id)).toBe('Archive');
    for (const m of [unread, starred, recent, never, unpushed, alsoNever, notYetEverywhere]) expect(await folderOf(m.id)).toBe('INBOX');
    expect(await folderOf(elsewhere.id)).toBe('Archive');
    // Done with: a message moved back to INBOX later is not archived again.
    expect(await pushesOf(due.id)).toEqual([]);
    expect(await pushesOf(recent.id)).toHaveLength(1);
    expect(mgr._guardMoveUid).toHaveBeenCalledWith(accounts.work.id, 'INBOX', due.uid);

    const again = engine();
    expect(await runTelegramAutoArchive(again)).toMatchObject({ archived: 0 });
    expect(again.moves).toEqual([]);
  });

  it('archives Gmail mail to All Mail, dropping the INBOX row', async () => {
    const m = await message(accounts.gmail, [[dests.ads, 8]]);
    const mgr = engine();
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 1 });
    expect(mgr.moves).toEqual([['ann@gmail.com', Number(m.uid), 'INBOX', '[Gmail]/All Mail']]);
    expect(await folderOf(m.id)).toBe(null);
    expect((await h.pool.query('SELECT count(*)::int AS n FROM telegram_pushes WHERE message_id = $1', [m.id])).rows[0].n).toBe(0);
  });

  it('archives Tencent mail too, through the same move', async () => {
    const m = await message(accounts.qq, [[dests.codes, 2]]);
    const mgr = engine();
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 1 });
    expect(mgr.moves).toEqual([['ann@qq.com', Number(m.uid), 'INBOX', 'Archive']]);
    expect(await folderOf(m.id)).toBe('Archive');
  });

  it('skips an account with no archive folder, saying so in the log', async () => {
    const m = await message(accounts.bare, [[dests.ads, 8]]);
    const other = await message(accounts.work, [[dests.ads, 8]]);
    const mgr = engine();
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 1, skipped: 1 });
    expect(mgr.moves.map(([email]) => email)).toEqual(['ann@example.com']);
    expect(await folderOf(m.id)).toBe('INBOX');
    expect(await folderOf(other.id)).toBe('Archive');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`account ${accounts.bare.id} has no archive folder`)));
  });

  it('takes at most the limit in one run, the longest due first, and logs a move that fails', async () => {
    const older = await message(accounts.work, [[dests.ads, 20]]);
    const newer = await message(accounts.work, [[dests.ads, 9]]);
    const mgr = engine();
    expect(await runTelegramAutoArchive(mgr, { limit: 1 })).toMatchObject({ archived: 1 });
    expect(await folderOf(older.id)).toBe('Archive');
    expect(await folderOf(newer.id)).toBe('INBOX');

    const failing = engine();
    failing.moveMessage.mockRejectedValue(new Error('connection lost'));
    expect(await runTelegramAutoArchive(failing)).toMatchObject({ archived: 0, failed: 1 });
    expect(await folderOf(newer.id)).toBe('INBOX');
    expect(await pushesOf(newer.id)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection lost'));
  });

  it('records the destination a notification reached in telegram_pushes', async () => {
    await h.pool.query("UPDATE telegram_destinations SET enabled = true, is_default = true, bot_token = $2, chat_id = '42' WHERE id = $1",
      [dests.ads, 'unused']);
    const m = await message(accounts.work, [], { read: false });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) });
    vi.stubGlobal('fetch', fetchMock);
    const oldKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = 'cd'.repeat(32);
    try {
      const { encrypt } = await import('./encryption.js');
      await h.pool.query('UPDATE telegram_destinations SET bot_token = $2 WHERE id = $1', [dests.ads, encrypt(`1:${'test-token-'.repeat(3)}`)]);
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
});

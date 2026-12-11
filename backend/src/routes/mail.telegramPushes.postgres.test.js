// A message with a Telegram push record (telegram_pushes, migration 0087) through the routes that
// delete or move it, on PostgreSQL with every migration: the delete into Trash gives the row a new
// id (mail.js deleteMessage), and the record has to follow it or go, never fail the request.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'crypto';
import pg from 'pg';

const h = vi.hoisted(() => ({ pool: null, user: null }));

vi.mock('../services/db.js', () => ({
  pool: { connect: (...a) => h.pool.connect(...a), query: (...a) => h.pool.query(...a) },
  query: (text, params) => h.pool.query(text, params),
}));
vi.mock('../middleware/auth.js', () => ({ requireAuth: (req, _res, next) => { req.session = { userId: h.user }; next(); } }));
vi.mock('../index.js', () => ({
  imapManager: {
    _guardMoveUid: vi.fn(), _unguardMoveUid: vi.fn(), syncFolderOnDemand: vi.fn(async () => {}),
    broadcast: vi.fn(), scheduleCountRefresh: vi.fn(),
    moveMessage: vi.fn(async (_account, uid) => 900 + Number(uid)),
    permanentDeleteMessage: vi.fn(async () => true),
    bulkMoveMessages: vi.fn(async (_account, uids) => ({
      uidMap: new Map(uids.map(u => [Number(u), 500 + Number(u)])), succeeded: uids.map(Number), failed: [],
    })),
  },
}));

import express from 'express';
import { runMigrations } from '../services/migrations.js';
import { runTelegramAutoArchive } from '../services/telegramAutoArchive.js';
import mailRoutes from './mail.js';

const ADMIN_URL = process.env.MAILFLOW_TEST_DATABASE_URL;
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!ADMIN_URL)('Telegram push records through delete and move, on PostgreSQL', () => {
  const name = `mailflow_pushes_${randomBytes(4).toString('hex')}`;
  let admin, server, base, account, ads;
  let nextUid = 100;

  // The auto-archive's mail engine: every account has MOVE, and a move names a new uid.
  const engine = () => ({
    moved: [],
    _guardMoveUid: vi.fn(), _unguardMoveUid: vi.fn(), syncFolderOnDemand: vi.fn(async () => {}),
    supportsMove: vi.fn(async () => true),
    async moveMessageChecked(_account, uid) {
      this.moved.push(Number(uid));
      return { newUid: 700 + Number(uid), uidValidity: 1n };
    },
  });

  const message = async ({ folder = 'INBOX', pushedDaysAgo = 8 } = {}) => {
    const uid = nextUid++;
    const { rows: [m] } = await h.pool.query(
      `INSERT INTO messages (account_id, uid, folder, subject, message_id, is_read) VALUES ($1, $2, $3, $4, $5, true) RETURNING id, uid, subject`,
      [account.id, uid, folder, `m${uid}`, `<m${uid}@example.com>`]);
    await h.pool.query('INSERT INTO telegram_pushes (message_id, destination_id, delivered_at) VALUES ($1, $2, $3)',
      [m.id, ads, new Date(Date.now() - pushedDaysAgo * DAY)]);
    return { ...m, uid: Number(m.uid) };
  };
  const rowOf = async m => (await h.pool.query('SELECT id, folder, uid::int AS uid FROM messages WHERE subject = $1', [m.subject])).rows[0] ?? null;
  const pushes = async () => (await h.pool.query('SELECT message_id FROM telegram_pushes ORDER BY message_id')).rows.map(r => r.message_id);
  const call = (method, path, body) => fetch(`${base}/api/mail${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  });

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    h.pool = new pg.Pool({ connectionString: url.toString() });
    await runMigrations();
    h.user = (await h.pool.query("INSERT INTO users (username) VALUES ('ann') RETURNING id")).rows[0].id;
    account = (await h.pool.query(
      "INSERT INTO email_accounts (user_id, name, email_address, imap_host) VALUES ($1, 'Ann', 'ann@example.com', 'imap.example.com') RETURNING *", [h.user])).rows[0];
    for (const [path, special] of [['INBOX', null], ['Trash', '\\Trash'], ['Archive', '\\Archive']]) {
      await h.pool.query('INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES ($1, $2, $2, $3, 1)', [account.id, path, special]);
    }
    ads = (await h.pool.query("INSERT INTO telegram_destinations (user_id, name, archive_after_days) VALUES ($1, 'Ads', 7) RETURNING id", [h.user])).rows[0].id;
    const app = express();
    app.use(express.json());
    app.use('/api/mail', mailRoutes);
    await new Promise(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  }, 60_000);

  afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await h.pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.end();
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    await h.pool.query('DELETE FROM messages');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('deletes a pushed message into Trash, its record following the row to its new id', async () => {
    const m = await message();
    const response = await call('DELETE', `/messages/${m.id}`);
    expect(response.status, await response.text()).toBe(200);
    const trashed = await rowOf(m);
    expect(trashed).toMatchObject({ folder: 'Trash', uid: 900 + m.uid });
    expect(trashed.id).not.toBe(m.id);
    expect(await pushes()).toEqual([trashed.id]);
  });

  it('deletes it for good from Trash, and its record goes with it', async () => {
    const m = await message();
    expect((await call('DELETE', `/messages/${m.id}`)).status).toBe(200);
    const trashed = await rowOf(m);
    const response = await call('DELETE', `/messages/${trashed.id}`);
    expect(response.status, await response.text()).toBe(200);
    expect(await rowOf(m)).toBe(null);
    expect(await pushes()).toEqual([]);
  });

  it('keeps the auto-archive\'s choice right after a delete and a move back', async () => {
    const trashedLater = await message();
    const movedOut = await message();
    const stays = await message();
    expect((await call('DELETE', `/messages/${trashedLater.id}`)).status).toBe(200);
    const moveOut = await call('POST', '/messages/bulk-move', { ids: [movedOut.id], folder: 'Archive' });
    expect(moveOut.status, await moveOut.text()).toBe(200);

    // Neither is in INBOX any more: only the message that stayed is archived.
    const first = engine();
    expect(await runTelegramAutoArchive(first)).toMatchObject({ archived: 1, failed: 0 });
    expect(first.moved).toEqual([stays.uid]);

    // Back from Trash by a move: the move re-inserts the row and its record is gone, so the
    // message is not archived again behind the user's back.
    const back = await call('POST', '/messages/bulk-move', { ids: [(await rowOf(trashedLater)).id], folder: 'INBOX' });
    expect(back.status, await back.text()).toBe(200);
    expect(await rowOf(trashedLater)).toMatchObject({ folder: 'INBOX' });
    const second = engine();
    expect(await runTelegramAutoArchive(second)).toMatchObject({ archived: 0, failed: 0 });
    expect(second.moved).toEqual([]);
    expect(await pushes()).toEqual([]);
  });
});

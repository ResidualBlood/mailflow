import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.mock('./db.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));
import { query, withTransaction } from './db.js';
import { decrypt, encrypt } from './encryption.js';
import { createDestination, deleteDestination, getTelegram, notifyTelegram, updateDestination } from './telegram.js';

const TOKEN = `1:${'test-token-'.repeat(3)}`;
const migration = name => readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');

// Explicit opt-in databases only. A unique schema isolates this suite; cleanup removes only that schema.
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('Telegram destinations on PostgreSQL', () => {
  let database, oldKey;
  const schema = `telegram_test_${randomUUID().replaceAll('-', '')}`;
  const users = { configured: randomUUID(), chatOnly: randomUUID(), empty: randomUUID(), fresh: randomUUID(), junk: randomUUID() };
  const rows = async userId => (await database.query('SELECT * FROM telegram_destinations WHERE user_id = $1 ORDER BY created_at, name', [userId])).rows;

  beforeAll(async () => {
    oldKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = 'cd'.repeat(32);
    database = new pg.Pool({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL, options: `-c search_path=${schema},public` });
    await database.query(`CREATE SCHEMA ${schema}`);
    await database.query("CREATE TABLE users (id uuid PRIMARY KEY, preferences jsonb DEFAULT '{}'::jsonb)");
    await database.query(`CREATE TABLE inbox_rules (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, name text NOT NULL,
      actions jsonb NOT NULL DEFAULT '[]'::jsonb, priority integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT NOW())`);
    await database.query(await migration('0082_notification_telegram.sql'));
    for (const id of Object.values(users)) await database.query('INSERT INTO users (id) VALUES ($1)', [id]);
    await database.query(`INSERT INTO notification_telegram (user_id, enabled, bot_token, chat_id, failures, last_error) VALUES
      ($1, true, $2, '-1001234567890', 2, 'Telegram returned HTTP 502'),
      ($3, false, NULL, '42', 0, NULL),
      ($4, false, NULL, NULL, 0, NULL)`, [users.configured, encrypt(TOKEN), users.chatOnly, users.empty]);
    await database.query(await migration('0083_telegram_destinations.sql'));
    await database.query(await migration('0084_telegram_junk_destination.sql'));
    await database.query(await migration('0085_telegram_mark_read_after_push.sql'));
    query.mockImplementation((sql, params) => database.query(sql, params));
    withTransaction.mockImplementation(async fn => {
      const client = await database.connect();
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
    });
  });
  afterAll(async () => {
    if (database) {
      await database.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await database.end();
    }
    if (oldKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = oldKey;
  });

  it('turns each saved Telegram setup into that user\'s default destination, unchanged', async () => {
    const [migrated] = await rows(users.configured);
    expect(migrated).toMatchObject({ name: 'Telegram', is_default: true, enabled: true, chat_id: '-1001234567890', message_thread_id: null, receives_codes: false, receives_junk: false, mark_read_after_push: false, failures: 2,
      last_error: 'Telegram returned HTTP 502', excerpt_length: 1500, split_long: true, batch_limit: 5 });
    expect(decrypt(migrated.bot_token)).toBe(TOKEN);
    expect(await rows(users.chatOnly)).toEqual([expect.objectContaining({ is_default: true, enabled: false, chat_id: '42', bot_token: null })]);
    expect(await rows(users.empty)).toEqual([]);
    expect((await database.query('SELECT count(*)::int AS n FROM notification_telegram')).rows[0].n).toBe(3);
  });

  it('delivers to the migrated destination as before', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await notifyTelegram({ userId: users.configured, accountName: 'Work', alertMessages: [{ subject: 'Hello', fromEmail: 'a@example.com' }] });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).chat_id).toBe('-1001234567890');
    expect((await rows(users.configured))[0]).toMatchObject({ failures: 0, last_error: null });
  });

  it('keeps one default per user through creating, switching and deleting destinations', async () => {
    const first = await createDestination(users.fresh, { name: 'Main', enabled: true, token: TOKEN, chatId: '1' });
    const second = await createDestination(users.fresh, { name: 'Research', enabled: true, token: TOKEN, chatId: '-1002', threadId: 15, batchLimit: 3 });
    expect(second.threadId).toBe(15);
    const third = await createDestination(users.fresh, { name: 'Codes', enabled: true, chatId: '-1002', threadId: 16, botFrom: second.id });
    expect(decrypt((await database.query('SELECT bot_token FROM telegram_destinations WHERE id = $1', [third.id])).rows[0].bot_token)).toBe(TOKEN);
    await expect(createDestination(users.fresh, { name: 'Theirs', botFrom: (await rows(users.configured))[0].id })).rejects.toThrow('Invalid bot source');
    await deleteDestination(users.fresh, third.id);
    expect([first.isDefault, second.isDefault]).toEqual([true, false]);
    await updateDestination(users.fresh, second.id, { isDefault: true });
    await updateDestination(users.fresh, first.id, { receivesCodes: true });
    await updateDestination(users.fresh, second.id, { receivesCodes: true });
    expect((await rows(users.fresh)).map(r => [r.name, r.receives_codes])).toEqual([['Main', false], ['Research', true]]);
    expect((await getTelegram(users.fresh)).destinations.map(d => [d.name, d.isDefault, d.batchLimit, d.threadId])).toEqual([['Research', true, 3, 15], ['Main', false, 5, null]]);
    expect((await updateDestination(users.fresh, second.id, { threadId: null })).threadId).toBeNull();
    await expect(deleteDestination(users.fresh, second.id)).rejects.toMatchObject({ status: 400 });
    await database.query(`INSERT INTO inbox_rules (user_id, name, actions) VALUES ($1, 'Broker research', $2), ($1, 'Other', $3)`,
      [users.fresh, JSON.stringify([{ type: 'move', value: 'X' }, { type: 'notify', destinationId: first.id, label: 'VIP' }]), JSON.stringify([{ type: 'notify' }])]);
    await expect(deleteDestination(users.fresh, first.id)).rejects.toMatchObject({ status: 409, message: 'Telegram destination is used by inbox rules: Broker research' });
    await database.query('DELETE FROM inbox_rules WHERE user_id = $1', [users.fresh]);
    await database.query(`INSERT INTO inbox_rules (user_id, name, actions) VALUES ($1, 'Upper case', $2)`,
      [users.fresh, JSON.stringify([{ type: 'notify', destinationId: first.id.toUpperCase() }])]);
    await expect(deleteDestination(users.fresh, first.id)).rejects.toMatchObject({ status: 409, message: 'Telegram destination is used by inbox rules: Upper case' });
    await database.query('DELETE FROM inbox_rules WHERE user_id = $1', [users.fresh]);
    await deleteDestination(users.fresh, first.id);
    await deleteDestination(users.fresh, second.id);
    expect(await rows(users.fresh)).toEqual([]);
    await expect(database.query(`INSERT INTO telegram_destinations (user_id, name, is_default) VALUES ($1, 'a', true), ($1, 'b', true)`, [users.fresh]))
      .rejects.toThrow(/duplicate key/);
    await expect(database.query(`INSERT INTO telegram_destinations (user_id, name, receives_codes) VALUES ($1, 'a', true), ($1, 'b', true)`, [users.fresh]))
      .rejects.toThrow(/duplicate key/);
    await expect(database.query(`INSERT INTO telegram_destinations (user_id, name, batch_limit) VALUES ($1, 'a', 0)`, [users.fresh]))
      .rejects.toThrow(/check constraint/);
  });

  it('keeps one junk destination per user, none by default', async () => {
    const main = await createDestination(users.junk, { name: 'Main', enabled: true, token: TOKEN, chatId: '1' });
    const junk = await createDestination(users.junk, { name: 'Junk', enabled: true, chatId: '-1003', botFrom: main.id, receivesJunk: true });
    expect([main.receivesJunk, junk.receivesJunk]).toEqual([false, true]);
    await updateDestination(users.junk, main.id, { receivesJunk: true });
    expect((await rows(users.junk)).map(r => [r.name, r.receives_junk])).toEqual([['Main', true], ['Junk', false]]);
    await updateDestination(users.junk, main.id, { receivesJunk: false });
    expect((await getTelegram(users.junk)).destinations.map(d => d.receivesJunk)).toEqual([false, false]);
    await expect(database.query(`INSERT INTO telegram_destinations (user_id, name, receives_junk) VALUES ($1, 'a', true), ($1, 'b', true)`, [users.junk]))
      .rejects.toThrow(/duplicate key/);
  });

  it('leaves mail unread after a push unless the destination is set to mark it read', async () => {
    const column = (await database.query(`SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'telegram_destinations' AND column_name = 'mark_read_after_push'`, [schema])).rows;
    expect(column).toEqual([{ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' }]);
    const main = await createDestination(users.junk, { name: 'Codes', enabled: true, token: TOKEN, chatId: '-1004' });
    expect(main.markReadAfterPush).toBe(false);
    expect((await updateDestination(users.junk, main.id, { markReadAfterPush: true })).markReadAfterPush).toBe(true);
    expect((await rows(users.junk)).find(r => r.id === main.id).mark_read_after_push).toBe(true);
    await expect(updateDestination(users.junk, main.id, { markReadAfterPush: 'yes' })).rejects.toMatchObject({ status: 400 });
  });

  it('never lets one user touch another user\'s destination', async () => {
    const [theirs] = await rows(users.configured);
    await expect(updateDestination(users.fresh, theirs.id, { name: 'Mine now' })).rejects.toMatchObject({ status: 404 });
    await expect(deleteDestination(users.fresh, theirs.id)).rejects.toMatchObject({ status: 404 });
    expect((await rows(users.configured))[0].name).toBe('Telegram');
  });
});

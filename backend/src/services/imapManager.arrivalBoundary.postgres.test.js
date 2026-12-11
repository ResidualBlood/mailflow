// The folders arrival boundary (migration 0086) on PostgreSQL: what the migration gives folders
// that already exist (0, kept for good), and how syncMessages' folders statements set, keep and
// replace the boundary of a folder that appears after it.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'crypto';
import pg from 'pg';

const h = vi.hoisted(() => ({ pool: null, upTo: null }));

vi.mock('./db.js', () => ({
  pool: { connect: (...a) => h.pool.connect(...a), query: (...a) => h.pool.query(...a) },
  query: (text, params) => h.pool.query(text, params),
}));
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal();
  const readdir = async (...args) => {
    const files = await real.readdir(...args);
    return h.upTo ? files.filter(f => f.slice(0, 4) <= h.upTo) : files;
  };
  return { ...real, readdir, default: { ...real, readdir } };
});
vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(v => v), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn((p) => p) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./notifyNewMail.js', () => ({ notifyNewMail: vi.fn(), notifyJunkMail: vi.fn() }));

import { runMigrations } from './migrations.js';
import { ImapManager } from './imapManager.js';
import { parseMessage } from './messageParser.js';
import { notifyNewMail } from './notifyNewMail.js';

const ADMIN_URL = process.env.MAILFLOW_TEST_DATABASE_URL;

describe.skipIf(!ADMIN_URL)('folder arrival boundary on PostgreSQL', () => {
  const name = `mailflow_arrival_${randomBytes(4).toString('hex')}`;
  let admin, account;
  const other = {};

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    h.pool = new pg.Pool({ connectionString: url.toString() });
  });

  afterAll(async () => {
    await h.pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.end();
    vi.restoreAllMocks();
  });

  const boundaryOf = async (path, of = account) => (await h.pool.query(
    'SELECT arrival_uid_next, arrival_uid_validity FROM folders WHERE account_id = $1 AND path = $2', [of.id, path])).rows[0];
  const pushed = () => notifyNewMail.mock.calls.map(([a]) => a.alertMessages.map(m => m.uid));

  function server(uids, { uidNext = Math.max(0, ...uids) + 1, validity = 7 } = {}) {
    const state = { uids: [...uids], uidNext, validity };
    const client = {
      get mailbox() { return { path: 'x', exists: state.uids.length, uidValidity: BigInt(state.validity), uidNext: state.uidNext, highestModseq: null }; },
      noop: async () => true,
      getMailboxLock: async () => ({ release() {} }),
      search: async () => [],
      fetch: (range, q, opts) => (async function* () {
        const [lo, hi] = String(range).split(':');
        const picked = opts?.uid
          ? (hi === undefined ? String(range).split(',').map(Number) : state.uids.filter(u => u >= Number(lo)))
          : state.uids.slice(Number(lo) - 1, hi === '*' ? undefined : Number(hi));
        for (const uid of picked) yield { uid, flags: new Set(), internalDate: new Date() };
      })(),
    };
    return { state, client };
  }

  const sync = (client, folder, of = account) => {
    const mgr = new ImapManager({ clients: new Set() });
    mgr.backfillMessages = vi.fn().mockResolvedValue();
    mgr.broadcast = vi.fn();
    mgr.prefetchNewMessageBodies = vi.fn(async () => {});
    return mgr.syncMessages(of, client, folder, 20, false, true);
  };

  it('gives every folder that existed before 0086 boundary 0, and nothing else', async () => {
    h.upTo = '0085';
    await runMigrations();
    const { rows: [user] } = await h.pool.query("INSERT INTO users (username) VALUES ('ann') RETURNING id");
    const addAccount = async (label, inboxValidity) => {
      const { rows: [row] } = await h.pool.query(
        "INSERT INTO email_accounts (user_id, name, email_address, imap_host) VALUES ($1, $2, $3, 'imap.example.com') RETURNING *", [user.id, label, `${label}@example.com`]);
      await h.pool.query("INSERT INTO folders (account_id, path, name, uid_validity) VALUES ($1, 'INBOX', 'INBOX', $2)", [row.id, inboxValidity]);
      return row;
    };
    account = await addAccount('ann', 7);
    other.six = await addAccount('six', 6);
    other.none = await addAccount('none', null);
    await h.pool.query("INSERT INTO folders (account_id, path, name, uid_validity) VALUES ($1, 'Listed', 'Listed', NULL)", [account.id]);
    h.upTo = null;
    await runMigrations();
    expect(await boundaryOf('INBOX')).toEqual({ arrival_uid_next: '0', arrival_uid_validity: null });
    expect(await boundaryOf('Listed')).toEqual({ arrival_uid_next: '0', arrival_uid_validity: null });
    await runMigrations();
  }, 60000);

  it('keeps boundary 0 for such a folder, so all its new mail is announced', async () => {
    parseMessage.mockImplementation(async msg => ({ uid: msg.uid, messageId: `<i${msg.uid}@x>`, subject: 's', to: [], cc: [], replyTo: [], isRead: false, flags: [], parsedHeaders: {} }));
    notifyNewMail.mockClear();
    const { client } = server([40, 41]);
    await sync(client, 'INBOX');
    expect(await boundaryOf('INBOX')).toEqual({ arrival_uid_next: '0', arrival_uid_validity: null });
    expect(pushed()).toEqual([[40, 41]]);
  });

  it.each([['six', '6'], ['none', 'no']])(
    'keeps boundary 0 for an INBOX that had UIDVALIDITY %s before, so mail that reached it during the upgrade is announced', async label => {
      parseMessage.mockImplementation(async msg => ({ uid: msg.uid, messageId: `<${label}${msg.uid}@x>`, subject: 's', to: [], cc: [], replyTo: [], isRead: false, flags: [], parsedHeaders: {} }));
      notifyNewMail.mockClear();
      const { client } = server([40]);
      await sync(client, 'INBOX', other[label]);
      await sync(client, 'INBOX', other[label]);
      expect(await boundaryOf('INBOX', other[label])).toEqual({ arrival_uid_next: '0', arrival_uid_validity: null });
      expect(pushed()).toEqual([[40]]);
    });

  it('sets a new folder\'s boundary on its first sync, keeps it, and replaces it in a new UIDVALIDITY', async () => {
    parseMessage.mockImplementation(async msg => ({ uid: msg.uid, messageId: `<a${msg.uid}@x>`, subject: 's', to: [], cc: [], replyTo: [], isRead: false, flags: [], parsedHeaders: {} }));
    const { state, client } = server([11, 12]);
    await sync(client, 'Archive');
    expect(await boundaryOf('Archive')).toEqual({ arrival_uid_next: '13', arrival_uid_validity: '7' });
    state.uids.push(13);
    state.uidNext = 14;
    await sync(client, 'Archive');
    expect(await boundaryOf('Archive')).toEqual({ arrival_uid_next: '13', arrival_uid_validity: '7' });
    Object.assign(state, { uids: [1, 2], uidNext: 3, validity: 8 });
    await sync(client, 'Archive');
    expect(await boundaryOf('Archive')).toEqual({ arrival_uid_next: '3', arrival_uid_validity: '8' });
  });

  it('sets the boundary of a folder listed after the upgrade on its first sync, even an empty one', async () => {
    await h.pool.query("INSERT INTO folders (account_id, path, name) VALUES ($1, 'Empty', 'Empty')", [account.id]);
    await sync(server([], { uidNext: 5 }).client, 'Empty');
    expect(await boundaryOf('Empty')).toEqual({ arrival_uid_next: '5', arrival_uid_validity: '7' });
  });

  it('never replaces boundary 0, not even in a new UIDVALIDITY', async () => {
    await sync(server([], { uidNext: 9 }).client, 'Listed');
    expect(await boundaryOf('Listed')).toEqual({ arrival_uid_next: '0', arrival_uid_validity: null });
    await sync(server([], { uidNext: 4, validity: 9 }).client, 'Listed');
    expect(await boundaryOf('Listed')).toEqual({ arrival_uid_next: '0', arrival_uid_validity: null });
  });
});

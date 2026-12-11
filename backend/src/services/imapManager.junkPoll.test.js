// Junk is not watched by IDLE and on a large account waits 10-30 minutes for its turn in the
// folder-status rotation. For a user with a Telegram junk destination it joins every folder-status
// cycle instead: one STATUS a minute over the pooled session, and a sync when it changed. The
// folders query below honours the rotation, so Junk is only checked when the cycle asks for it.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn((p) => p) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(() => 'pw') }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn(() => 'a***@example.com') }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn(async () => null) }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));
vi.mock('./notifyNewMail.js', () => ({ notifyNewMail: vi.fn(), notifyJunkMail: vi.fn() }));

import { ImapManager, evictPool } from './imapManager.js';
import { ImapFlow } from 'imapflow';
import { query } from './db.js';
import { parseMessage } from './messageParser.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { notifyJunkMail } from './notifyNewMail.js';

const JUNK = 'Junk';
let server, account, junkDestination, mgr;

const folder = uids => ({ uids, unread: new Set(), uidNext: Math.max(0, ...uids) + 1 });

// An in-memory server that logs every command a session sends. Sequence numbers are positions in
// the UID list, as on a real server.
function connection() {
  const log = (...cmd) => server.commands.push(cmd);
  const seqRange = (range, uids) => {
    const [a, b = a] = String(range).split(':').map(x => (x === '*' ? uids.length : Number(x)));
    return uids.slice(Math.min(a, b) - 1, Math.max(a, b));
  };
  const uidRange = (range, uids) => String(range).split(',').flatMap(part => {
    const [a, b = a] = part.split(':').map(x => (x === '*' ? Math.max(0, ...uids) : Number(x)));
    return uids.filter(u => u >= Math.min(a, b) && u <= Math.max(a, b));
  });
  const client = Object.assign(new EventEmitter(), {
    usable: true,
    capabilities: new Map(server.capabilities.map(c => [c, true])),
    mailbox: false,
    connect: vi.fn(async () => {}),
    logout: vi.fn(async () => { log('LOGOUT'); }),
    close: vi.fn(function () { this.usable = false; this.emit('close'); }),
    noop: vi.fn(async () => { log('NOOP'); return true; }),
    async status(path) {
      log('STATUS', path);
      const f = server.folders[path];
      return { path, messages: f.uids.length, unseen: f.unread.size, uidNext: f.uidNext, uidValidity: 7n };
    },
    async getMailboxLock(path) {
      log('SELECT', path);
      const f = server.folders[path];
      this.mailbox = { path, exists: f.uids.length, uidValidity: 7n, uidNext: f.uidNext, highestModseq: null };
      return { release: () => {} };
    },
    async mailboxClose() { log('CLOSE', this.mailbox?.path); return true; },
    async messageDelete(range) { log('EXPUNGE', String(range)); return true; },
    async messageMove(range, to) { log('MOVE', String(range), to); return true; },
    async search(q, opts) {
      const f = server.folders[this.mailbox.path];
      log('SEARCH', JSON.stringify(q));
      let uids = f.uids;
      if (q.uid) uids = uidRange(q.uid, f.uids);
      if (q.seen === false) uids = uids.filter(u => f.unread.has(u));
      return opts?.uid ? uids : uids.map(u => f.uids.indexOf(u) + 1);
    },
    fetch(range, _q, opts) {
      const f = server.folders[this.mailbox.path];
      log(opts?.uid ? 'UID FETCH' : 'FETCH', String(range));
      const uids = opts?.uid ? uidRange(range, f.uids) : seqRange(range, f.uids);
      return (async function* () {
        for (const uid of uids) yield { uid, flags: new Set(f.unread.has(uid) ? [] : ['\\Seen']), internalDate: new Date() };
      })();
    },
  });
  return client;
}

// The database: which folders exist, what is cached, and the folder-status rotation, which here
// has always just visited Junk, so only a pinned Junk is checked.
function arrangeDb() {
  const cached = { INBOX: new Set(server.folders.INBOX.uids), [JUNK]: new Set(server.folders[JUNK].uids) };
  const folderRow = path => ({
    path, status_synced_at: new Date(), status_synced_uid_validity: '7',
    status_synced_uid_next: server.folders[path].uidNext, status_synced_modseq: null,
    cached_total: String(cached[path].size), cached_unread: '0',
  });
  const synced = { INBOX: folderRow('INBOX'), [JUNK]: folderRow(JUNK) };
  query.mockImplementation(async (sql, params = []) => {
    if (sql.startsWith('SELECT * FROM email_accounts')) return { rows: [account] };
    if (sql.includes('receives_junk')) return { rows: junkDestination ? [{ id: account.id, junk_path: JUNK }] : [] };
    if (sql.includes("special_use = '\\Junk'")) return { rows: [{ path: JUNK }] };
    if (sql.includes("nextval('folder_status_revision')")) return { rows: [{ revision: String(Date.now()), started_at: new Date() }] };
    if (sql.startsWith('SELECT f.*')) return { rows: [synced.INBOX, ...(params[2].includes(JUNK) ? [synced[JUNK]] : [])] };
    if (sql.includes('UPDATE folders SET server_total_count')) return { rows: [{ id: 1 }] };
    if (sql.includes('SELECT uid_validity, highest_modseq')) return { rows: [{ uid_validity: '7', highest_modseq: null }] };
    if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: Math.max(0, ...cached[params[1]]) }] };
    if (sql.includes('COUNT(*) FILTER')) return { rows: [{ n: 0 }] };
    if (sql.includes('AND uid = ANY')) return { rows: params[2].filter(u => cached[params[1]].has(u)).map(uid => ({ uid })) };
    if (sql.includes('ON CONFLICT (account_id, uid, folder)')) {
      const isNew = !cached[params[2]].has(params[1]);
      cached[params[2]].add(params[1]);
      return { rows: [{ id: `row-${params[1]}`, is_new: isNew }] };
    }
    if (sql.includes('SELECT uid, synced_at, is_read, is_deleted FROM messages')) {
      return { rows: [...cached[params[1]]].map(uid => ({ uid, synced_at: new Date(0), is_read: true, is_deleted: false })) };
    }
    if (sql.includes('UPDATE folders SET status_synced_uid_next')) {
      Object.assign(synced[params[1]], { status_synced_uid_next: params[2], status_synced_at: new Date() });
    }
    return { rows: [], rowCount: 0 };
  });
}

function arrange(host, { capabilities = ['IMAP4rev1', 'IDLE', 'UIDPLUS', 'MOVE'] } = {}) {
  account = { id: `acct-junk-${host}`, user_id: 'u1', name: 'Mail', protocol: 'imap', enabled: true, imap_host: host, imap_port: 993, imap_tls: true, email_address: 'me@example.test', auth_user: 'me', auth_pass: 'enc', folder_mappings: {} };
  server = { capabilities, commands: [], folders: { INBOX: folder([1, 2, 3]), [JUNK]: folder([30, 31]) } };
  ImapFlow.mockImplementation(function () { return connection(); });
  parseMessage.mockImplementation(async msg => ({
    uid: msg.uid, messageId: `<junk-${msg.uid}@x>`, subject: `Your code ${msg.uid}`, fromEmail: 'f@x', fromName: 'F',
    to: [], cc: [], replyTo: [], date: new Date(), isRead: msg.flags.has('\\Seen'), isStarred: false, flags: [], parsedHeaders: {},
  }));
  arrangeDb();
  mgr = new ImapManager({ clients: new Set() });
  mgr.broadcast = vi.fn();
  mgr.backfillMessages = vi.fn(async () => {});
  mgr.prefetchNewMessageBodies = vi.fn(async () => {});
}

function deliverToJunk(uid) {
  const f = server.folders[JUNK];
  f.uids.push(uid);
  f.unread.add(uid);
  f.uidNext = uid + 1;
}

const statusOf = path => server.commands.filter(([c, p]) => c === 'STATUS' && p === path);
const sent = name => server.commands.filter(([c]) => c === name);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  junkDestination = true;
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
  resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
});

afterEach(() => {
  clearInterval(mgr?._folderStatusTimer);
  vi.clearAllTimers();
  vi.useRealTimers();
  if (account) evictPool(account.id);
});

describe('Junk is checked every minute for a user with a junk destination', () => {
  it('asks STATUS of Junk each cycle, and syncs it when new mail shows up', async () => {
    arrange('imap.example.com');
    mgr._refreshObservedFolder = vi.fn(async () => true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(statusOf(JUNK)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(statusOf(JUNK)).toHaveLength(2);
    expect(mgr._refreshObservedFolder).not.toHaveBeenCalled();

    deliverToJunk(32);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mgr._refreshObservedFolder).toHaveBeenCalledWith(expect.objectContaining({ id: account.id }), JUNK, expect.objectContaining({ uidNext: 33 }));
  });

  it('leaves Junk to the rotation for a user without one', async () => {
    junkDestination = false;
    arrange('imap.example.com');
    mgr._refreshObservedFolder = vi.fn(async () => true);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(statusOf('INBOX').length).toBeGreaterThan(1);
    expect(statusOf(JUNK)).toHaveLength(0);
  });
});

describe('Tencent Junk', () => {
  it('announces new Junk mail within 90 seconds, found by sequence number, without EXPUNGE or CLOSE', async () => {
    arrange('imap.qq.com', { capabilities: ['IMAP4', 'IMAP4rev1', 'XLIST', 'MOVE', 'IDLE', 'NAMESPACE', 'CHILDREN', 'ID', 'UIDPLUS'] });
    await vi.advanceTimersByTimeAsync(10_000);
    deliverToJunk(32);
    for (let waited = 0; waited < 90_000 && !notifyJunkMail.mock.calls.length; waited += 1000) await vi.advanceTimersByTimeAsync(1000);

    expect(notifyJunkMail).toHaveBeenCalledTimes(1);
    expect(notifyJunkMail.mock.calls[0][0]).toMatchObject({ source: 'folder', messages: [expect.objectContaining({ uid: 32, folder: JUNK, messageId: '<junk-32@x>' })] });
    expect(server.commands).toContainEqual(['SEARCH', JSON.stringify({ uid: '32:*' })]);
    expect(server.commands).toContainEqual(['FETCH', '3:*']);
    expect(sent('EXPUNGE')).toEqual([]);
    expect(sent('CLOSE')).toEqual([]);
  });
});

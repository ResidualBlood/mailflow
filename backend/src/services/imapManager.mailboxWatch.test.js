// Gmail announces mail late to the session with INBOX selected, so one more session EXAMINEs INBOX
// and Junk every few seconds (mailboxWatch.js), and what it sees is synced on a fresh login.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn((p) => p) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(() => 'pw') }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn(() => 'a***@example.com') }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));
vi.mock('./notifyNewMail.js', () => ({ notifyNewMail: vi.fn(), notifyJunkMail: vi.fn() }));

import { ImapFlow } from 'imapflow';
import { ImapManager } from './imapManager.js';
import { query } from './db.js';
import { parseMessage } from './messageParser.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { classifyAndTagMessage } from './spamPipeline.js';
import { notifyNewMail, notifyJunkMail } from './notifyNewMail.js';

const JUNK = '[Gmail]/Spam';
const gmail = { id: 'acct-g', user_id: 'u1', name: 'Gmail', imap_host: 'imap.gmail.com', imap_port: 993, imap_tls: true, enabled: true, protocol: 'imap', auth_user: 'u', auth_pass: 'enc', folder_mappings: {} };

let server, cached, boundary, clients, mgr, account, junkDestination, enabled;
let changes; // columns changed in the database since the watch started

function session() {
  let selected = null;
  const box = path => ({ path, exists: server[path].length, uidValidity: 7n, uidNext: Math.max(0, ...server[path]) + 1, highestModseq: null });
  const client = Object.assign(new EventEmitter(), {
    usable: true,
    connect: vi.fn(async () => {}),
    close: vi.fn(),
    mailboxClose: vi.fn(),
    list: vi.fn(async () => []),
    noop: vi.fn(async () => true),
    search: vi.fn(async () => [...server[selected]]),
    mailboxOpen: vi.fn(async path => { selected = path; return box(path); }),
    getMailboxLock: vi.fn(async path => { selected = path; return { release: vi.fn() }; }),
    fetch: vi.fn((range, q, opts) => (async function* () {
      let uids;
      if (!opts?.uid) {
        const [a, b = a] = String(range).split(':').map(x => (x === '*' ? server[selected].length : Number(x)));
        uids = server[selected].slice(a - 1, b);
      } else {
        const [lo, hi] = String(range).split(':');
        uids = hi === undefined ? lo.split(',').map(Number).filter(u => server[selected].includes(u))
          : server[selected].filter(u => u >= Number(lo) && u <= (hi === '*' ? Infinity : Number(hi)));
      }
      for (const uid of uids) yield { uid, flags: new Set(), internalDate: new Date() };
    })()),
  });
  Object.defineProperty(client, 'mailbox', { configurable: true, get: () => (selected ? box(selected) : false) });
  return client;
}

// What a completed sync of the folder leaves behind, as the connect's own sync does.
const synced = (path, uidNext) => (mgr._syncedUidNext ??= new Map()).set(`${account.id}\n${path}`, { validity: '7', uidNext });
const pushed = () => notifyNewMail.mock.calls.flatMap(([arg]) => arg.alertMessages.map(m => m.uid));
const round = () => vi.advanceTimersByTimeAsync(5000);
// The watch's session is the one that EXAMINEs; every sync it asks for logs in anew.
const watchers = () => clients.filter(c => c.mailboxOpen.mock.calls.length);
const logins = () => clients.filter(c => !c.mailboxOpen.mock.calls.length);
const open = () => clients.filter(c => !c.close.mock.calls.length);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  server = { INBOX: [1, 2], [JUNK]: [5] };
  cached = { INBOX: new Set([1, 2]), [JUNK]: new Set([5]) };
  boundary = { INBOX: 0, [JUNK]: 0 };
  junkDestination = true;
  enabled = true;
  clients = [];
  account = { ...gmail };
  changes = {};
  ImapFlow.mockImplementation(function () { const client = session(); clients.push(client); return client; });
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: false, allowInsecureTls: false });
  resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
  classifyAndTagMessage.mockResolvedValue({ verdict: 'ham' });
  query.mockImplementation(async (sql, params) => {
    if (sql.startsWith('SELECT * FROM email_accounts WHERE id')) return { rows: enabled || !sql.includes('AND enabled') ? [{ ...gmail, ...changes, enabled }] : [] };
    if (sql.includes('receives_junk')) return { rows: junkDestination ? [{ junk_path: JUNK }] : [] };
    if (sql.includes('SELECT uid_validity, highest_modseq')) return { rows: [{ uid_validity: '7', highest_modseq: null }] };
    if (sql.includes('INSERT INTO folders')) return { rows: [{ arrival_uid_next: boundary[params[1]] ?? 0 }] };
    if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: Math.max(0, ...cached[params[1]]) }] };
    if (sql.includes('COUNT(*) FILTER')) return { rows: [{ n: 0 }] };
    if (sql.includes('AND uid = ANY')) return { rows: params[2].filter(u => cached[params[1]].has(u)).map(uid => ({ uid })) };
    if (sql.includes("special_use = '\\Junk'") && sql.includes('AS path')) return { rows: [{ path: JUNK }] };
    if (sql.includes('ON CONFLICT (account_id, uid, folder)')) {
      const isNew = !cached[params[2]].has(params[1]);
      cached[params[2]].add(params[1]);
      return { rows: [{ id: `${params[2]}-${params[1]}`, is_new: isNew }] };
    }
    return { rows: [], rowCount: 0 };
  });
  parseMessage.mockImplementation(async msg => ({
    uid: msg.uid, messageId: `<m${msg.uid}@x>`, subject: `Subject ${msg.uid}`, snippet: 'Text', fromEmail: 'f@x', fromName: 'F',
    to: [], cc: [], replyTo: [], date: new Date(), isRead: false, isStarred: false, flags: [], parsedHeaders: {},
  }));
  mgr = new ImapManager({ clients: new Set() });
  clearInterval(mgr._healthCheckTimer);
  clearInterval(mgr._snippetSchedulerTimer);
  clearInterval(mgr._folderStatusTimer);
  mgr.broadcast = vi.fn();
  mgr.prefetchNewMessageBodies = vi.fn(async () => {});
  synced('INBOX', 3);
  synced(JUNK, 6);
});
afterEach(async () => { await mgr.disconnectAccount(account.id); vi.restoreAllMocks(); vi.useRealTimers(); ImapFlow.mockReset(); });

const persistent = () => {
  const client = session();
  mgr.connections.set(account.id, client);
  return client;
};

describe('Gmail new mail watch', () => {
  it.each(['imap.qq.com', 'imap.aliyun.com', 'imap.mail.me.com', 'outlook.office365.com', 'imap.purelymail.com', 'imap.example.com'])('opens no session for %s', async host => {
    mgr._startMailboxWatch({ ...account, imap_host: host });
    await round();
    expect(clients).toEqual([]);
  });

  it('starts watching when the sync tick is what gets the account connected', async () => {
    await mgr._syncTick(account);
    server.INBOX.push(3);
    await round();
    expect(watchers()).toHaveLength(1);
  });

  it('opens none for a poll-only account', async () => {
    mgr._pollOnlyAccounts.add(account.id);
    mgr._startMailboxWatch(account);
    await round();
    expect(clients).toEqual([]);
  });

  it('only examines on its own session, and syncs new Inbox mail on a login it then closes', async () => {
    const idle = persistent();
    mgr._startMailboxWatch(account);
    mgr._startMailboxWatch(account);
    await round();
    expect(clients).toHaveLength(1); // one watch session, however often it is started
    server.INBOX.push(3);
    await round();
    const [watcher] = watchers();
    expect(watcher.mailboxOpen.mock.calls.every(([, options]) => options.readOnly === true)).toBe(true);
    for (const method of ['getMailboxLock', 'fetch', 'search', 'mailboxClose']) expect(watcher[method]).not.toHaveBeenCalled();
    expect(logins()).toHaveLength(1);
    expect(logins()[0].close).toHaveBeenCalled();
    expect(idle.fetch).not.toHaveBeenCalled();
    expect(pushed()).toEqual([3]);
  });

  it('syncs what arrived between the last sync and its first look', async () => {
    server.INBOX.push(3);
    mgr._startMailboxWatch(account);
    await round();
    expect(pushed()).toEqual([3]);
  });

  it('pushes a mail once when IDLE announces it after the watch has synced it', async () => {
    persistent();
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    await round();
    await mgr._syncTick(account);
    expect(pushed()).toEqual([3]);
  });

  it('does not log in for mail a sync has already seen', async () => {
    persistent();
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    await mgr._syncTick(account);
    const login = vi.spyOn(mgr, '_syncInboxWithFreshLogin');
    await round();
    expect(pushed()).toEqual([3]);
    expect(login).not.toHaveBeenCalled();
  });

  // A session that has had INBOX selected for a while still reports the UIDNEXT of its SELECT.
  it('logs in once more, and pushes nothing again, when the sync that was first could not say how far it saw', async () => {
    const idle = persistent();
    const live = Object.getOwnPropertyDescriptor(idle, 'mailbox').get;
    Object.defineProperty(idle, 'mailbox', { get: () => live() && { ...live(), uidNext: 3 } });
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    await mgr._syncTick(account);
    const login = vi.spyOn(mgr, '_syncInboxWithFreshLogin');
    await round();
    await round();
    expect(login).toHaveBeenCalledTimes(1);
    expect(pushed()).toEqual([3]);
  });

  it('pushes a mail once when IDLE announces it while the watch is syncing it', async () => {
    const idle = persistent();
    mgr._attachIdleListeners(idle, account);
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    const resolved = { host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null };
    resolveForConnection.mockImplementationOnce(async () => {
      idle.emit('exists', { count: 3, prevCount: 2 });
      return resolved;
    });
    await round();
    await vi.advanceTimersByTimeAsync(100);
    expect(pushed()).toEqual([3]);
    expect(idle.fetch).toHaveBeenCalled(); // the announcement was not dropped
  });

  it('waits out a running sync and then takes the mail', async () => {
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    mgr.syncingAccounts.add(account.id);
    await round();
    expect(pushed()).toEqual([]);
    mgr.syncingAccounts.delete(account.id);
    await round();
    expect(pushed()).toEqual([3]);
  });

  it('syncs new Junk mail when Junk is pushed, and waits while the folder is held', async () => {
    mgr._startMailboxWatch(account);
    await round();
    server[JUNK].push(6);
    expect(mgr._tryClaimFolderSync(account.id, JUNK)).toBe(true);
    await round();
    expect(notifyJunkMail).not.toHaveBeenCalled();
    mgr._releaseFolderSync(account.id, JUNK);
    await round();
    expect(notifyJunkMail.mock.calls.flatMap(([arg]) => arg.messages.map(m => m.uid))).toEqual([6]);
    expect(mgr.broadcast).toHaveBeenCalledWith({ type: 'folders_synced', accountId: account.id }, 'u1');
    expect(mgr._tryClaimFolderSync(account.id, JUNK)).toBe(true);
    expect(logins().at(-1).close).toHaveBeenCalled();
  });

  it('leaves Junk alone when no destination takes it', async () => {
    junkDestination = false;
    mgr._startMailboxWatch(account);
    await round();
    await round();
    expect(watchers()[0].mailboxOpen.mock.calls.map(([path]) => path)).toEqual(['INBOX', 'INBOX']);
  });

  it('pauses without logging in while the account is backed off', async () => {
    mgr._connectCooldown.set(account.id, { until: Date.now() + 30_000, failures: 1 });
    mgr._startMailboxWatch(account);
    await round();
    expect(clients).toEqual([]);
  });

  it('gives the staleness check no start time to call its sync hung by', async () => {
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    let startedAt = 'not asked';
    resolveForConnection.mockImplementationOnce(async () => {
      startedAt = mgr.syncStartedAt.get(account.id);
      return { host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null };
    });
    await round();
    expect(startedAt).toBeUndefined();
    expect(pushed()).toEqual([3]);
  });
});

describe('the login for a watch sync', () => {
  const resolved = { host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null };
  const started = async () => {
    persistent();
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
  };

  it('leaves the sync on IDLE free while it hangs', async () => {
    await started();
    resolveForConnection.mockImplementationOnce(() => new Promise(() => {}));
    await round();
    await mgr._syncTick(account);
    expect(pushed()).toEqual([3]);
  });

  it('syncs nothing, and leaves the other sync its claim, when one started meanwhile', async () => {
    await started();
    resolveForConnection.mockImplementationOnce(async () => { mgr.syncingAccounts.add(account.id); return resolved; });
    await round();
    expect(pushed()).toEqual([]);
    expect(mgr.syncingAccounts.has(account.id)).toBe(true);
    expect(logins().every(c => c.close.mock.calls.length)).toBe(true);
    mgr.syncingAccounts.delete(account.id);
    await round();
    expect(pushed()).toEqual([3]);
  });

  const onAccountRead = effect => {
    const base = query.getMockImplementation();
    query.mockImplementation(async (sql, params) => {
      if (sql.startsWith('SELECT * FROM email_accounts WHERE id')) {
        query.mockImplementation(base);
        effect();
      }
      return base(sql, params);
    });
  };

  it('is not made when another sync starts while the account is read', async () => {
    await started();
    const login = vi.spyOn(mgr, '_syncInboxWithFreshLogin');
    onAccountRead(() => mgr.syncingAccounts.add(account.id));
    await round();
    expect(login).not.toHaveBeenCalled();
    mgr.syncingAccounts.delete(account.id);
    await round();
    expect(pushed()).toEqual([3]);
  });

  it('is not made with old settings when the account cannot be read', async () => {
    await started();
    const login = vi.spyOn(mgr, '_syncInboxWithFreshLogin');
    onAccountRead(() => { throw new Error('database down'); });
    await round();
    expect(login).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(pushed()).toEqual([3]);
  });

  it('syncs with the settings the database has by then', async () => {
    await started();
    const sync = vi.spyOn(mgr, 'syncMessages');
    changes = { antispam_enabled: true };
    await round();
    expect(sync.mock.calls[0][0]).toMatchObject({ antispam_enabled: true });
  });

  it('is not tried for an account the database already has as disabled', async () => {
    await started();
    enabled = false;
    const login = vi.spyOn(mgr, '_syncInboxWithFreshLogin');
    await round();
    expect(login).not.toHaveBeenCalled();
  });
});

describe('a failed sync for the watch', () => {
  const failLogins = error => {
    const fresh = ImapFlow.getMockImplementation();
    ImapFlow.mockImplementation(function () {
      const client = fresh();
      client.getMailboxLock.mockRejectedValue(error);
      return client;
    });
    return () => ImapFlow.mockImplementation(fresh);
  };

  it('keeps its backoff when a reconnect starts the watch again', async () => {
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    const restore = failLogins(new Error('THROTTLED'));
    await round();
    restore();
    await mgr.disconnectAccount(account.id);
    mgr._startMailboxWatch(account);
    const count = clients.length;
    await vi.advanceTimersByTimeAsync(55_000);
    expect(clients).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pushed()).toEqual([3]);
  });

  // The sync login of a watch that has been replaced is still on its way when the next one starts.
  const replacedMidLogin = async () => {
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    const late = {};
    resolveForConnection.mockImplementationOnce(() => {
      mgr._startMailboxWatch(account);
      return new Promise((_, reject) => { late.fail = async () => {
        reject(new Error('LIMIT Rate limit hit'));
        for (let i = 0; i < 50; i++) await null;
      }; });
    });
    await round();
    return late;
  };
  const waitsItOut = async () => {
    const count = clients.length;
    await vi.advanceTimersByTimeAsync(55_000);
    expect(clients).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pushed()).toEqual([3]);
  };

  it('keeps the next watch from its sync login when it is reported during that watch\'s round', async () => {
    const late = await replacedMidLogin();
    const fresh = ImapFlow.getMockImplementation();
    ImapFlow.mockImplementationOnce(function () {
      const client = fresh();
      const examine = client.mailboxOpen.getMockImplementation();
      client.mailboxOpen.mockImplementationOnce(async (...args) => { await late.fail(); return examine(...args); });
      return client;
    });
    const count = clients.length;
    await round();
    expect(clients).toHaveLength(count + 1); // the next watch's own session, and no sync login
    expect(pushed()).toEqual([]);
    await waitsItOut();
  });

  it('keeps the next watch from its own login when it is reported while that one is set up', async () => {
    const late = await replacedMidLogin();
    resolveForConnection.mockImplementationOnce(async () => {
      await late.fail();
      return { host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null };
    });
    const count = clients.length;
    await round();
    expect(clients).toHaveLength(count);
    await waitsItOut();
  });

  it('is waited out by the watch that replaced the one it failed for', async () => {
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    const restore = failLogins(new Error('THROTTLED'));
    resolveForConnection.mockImplementationOnce(async () => {
      mgr._startMailboxWatch(account);
      await new Promise(resolve => setTimeout(resolve, 1000));
      return { host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null };
    });
    await round();
    await vi.advanceTimersByTimeAsync(1000);
    restore();
    const count = clients.length;
    await vi.advanceTimersByTimeAsync(55_000);
    expect(clients).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pushed()).toEqual([3]);
  });

  it.each([
    ['throttled', new Error('THROTTLED')],
    ['refused', Object.assign(new Error('Command failed'), { serverResponseCode: 'LIMIT', responseText: 'Rate limit hit' })],
    ['dropped', new Error('Connection not available')],
  ])('%s: backs the watch off a minute or more, and leaves the persistent connection be', async (_, error) => {
    const idle = persistent();
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    const fresh = ImapFlow.getMockImplementation();
    ImapFlow.mockImplementation(function () {
      const client = fresh();
      client.getMailboxLock.mockRejectedValue(error);
      return client;
    });
    await round();
    ImapFlow.mockImplementation(fresh);
    expect(mgr.syncThrottleSkips.get(account.id) || 0).toBe(0);
    expect(mgr._connectCooldown.has(account.id)).toBe(false);
    expect(mgr.syncingAccounts.has(account.id)).toBe(false);
    expect(mgr.connections.get(account.id)).toBe(idle);
    expect(idle.close).not.toHaveBeenCalled();
    expect(open()).toEqual([]);
    const count = clients.length;
    await vi.advanceTimersByTimeAsync(55_000);
    expect(clients).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pushed()).toEqual([3]);
  });
});

describe('an account disabled or deleted', () => {
  const during = action => {
    const resolved = { host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null };
    resolveForConnection.mockImplementationOnce(async () => { await action(); return resolved; });
  };
  const disable = async () => { enabled = false; await mgr.disconnectAccount(account.id); };

  it('closes the watch session', async () => {
    mgr._startMailboxWatch(account);
    await round();
    await disable();
    await round();
    expect(open()).toEqual([]);
    expect(watchers()[0].mailboxOpen).toHaveBeenCalledTimes(2);
  });

  it('logs in for none that the database already has as disabled', async () => {
    mgr._startMailboxWatch(account);
    enabled = false;
    await round();
    await round();
    expect(clients).toEqual([]);
  });

  it('keeps no session when it happens during the watch login', async () => {
    mgr._startMailboxWatch(account);
    during(disable);
    await round();
    await round();
    expect(clients).toHaveLength(1);
    expect(open()).toEqual([]);
  });

  it('syncs nothing and keeps no session when it happens during the sync login', async () => {
    mgr._startMailboxWatch(account);
    await round();
    server.INBOX.push(3);
    during(disable);
    await round();
    await round();
    expect(pushed()).toEqual([]);
    expect(mgr.prefetchNewMessageBodies).not.toHaveBeenCalled();
    expect(open()).toEqual([]);
  });
});

// A session with the folder already selected shows new mail late, so a pass that prunes rows on
// its word must not take a row only just added.
describe('pruning rows another session may not see yet', () => {
  const stale = () => ({ rows: [{ uid: 1, synced_at: new Date(Date.now() - 3600_000) }, { uid: 2, synced_at: new Date(Date.now() - 10_000) }] });

  it.each([['imap.gmail.com', []], ['imap.example.com', [2]]])('%s: reconcile deletes %j of a session that does not see the newest', async (host, expected) => {
    const deleted = [];
    server.INBOX = [1];
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('SELECT DISTINCT m.folder')) return { rows: [{ folder: 'INBOX' }] };
      if (sql.startsWith('SELECT uid FROM messages WHERE account_id')) return { rows: stale().rows.filter(r => r.synced_at < params[2]) };
      if (sql.trim().startsWith('DELETE FROM messages')) { deleted.push(...params[2]); return { rows: [], rowCount: params[2].length }; }
      return { rows: [], rowCount: 0 };
    });
    await mgr.reconcileDeletes({ ...account, id: `acct-${host}`, imap_host: host });
    expect(deleted).toEqual(expected);
  });

  it.each([['imap.gmail.com', 0], ['imap.example.com', 1]])('%s: the integrity pass issues %i deletes for such a row', async (host, expected) => {
    query.mockImplementation(async sql => (sql.startsWith('SELECT uid, synced_at') ? stale() : { rows: [], rowCount: 0 }));
    const client = { mailbox: { exists: 1, uidValidity: 8n }, noop: async () => true, getMailboxLock: async () => ({ release() {} }),
      search: async () => [1], fetch: async function* () { yield { uid: 1, flags: new Set() }; } };
    Object.assign(mgr, { _withCountClient: async (_a, fn) => fn(client), syncMessages: vi.fn(async () => ({})), _applyFlagUpdates: vi.fn(async () => 0), backfillMessages: vi.fn() });
    await mgr._refreshObservedFolder({ ...account, imap_host: host }, 'INBOX', { uidValidity: 8n, uidNext: 3, highestModseq: 22n });
    expect(query.mock.calls.filter(([sql]) => sql.startsWith('DELETE FROM messages'))).toHaveLength(expected);
  });
});

// New mail in Junk, and new Inbox mail MailFlow judges spam, go to the Telegram junk destination
// (notifyJunkMail). Mail that only now reaches the cache without having just arrived does not: the
// first sync of a folder, and a message a later pass fills in below the highest UID already held.
import { describe, it, expect, vi, beforeEach } from 'vitest';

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

import { ImapManager } from './imapManager.js';
import { query } from './db.js';
import { parseMessage } from './messageParser.js';
import { classifyAndTagMessage } from './spamPipeline.js';
import { notifyJunkMail, notifyNewMail } from './notifyNewMail.js';
import { clearCarries, rememberDroppedRows } from './movedRowCarry.js';

const account = { id: 'acct-junk', user_id: 'u1', name: 'Gmail', imap_host: 'imap.gmail.com', email_address: 'me@example.test', antispam_enabled: true, folder_mappings: {} };

// A server folder (UIDs on the server, UIDs already cached) and the folders table saying which
// path is flagged \Junk. A folder with cached mail was synced before its arrival boundary existed
// (boundary 0); an empty one is new, and its first sync sets the boundary.
function arrange({ folder = 'Junk', serverUids, cachedUids, junkPath = 'Junk', uidNext, read = [] }) {
  const cached = new Set(cachedUids);
  const server = { uids: [...serverUids], uidNext };
  let boundary = cachedUids.length ? 0 : null;
  const recordBoundary = next => { if (boundary === null) boundary = next; };
  query.mockImplementation(async (sql, params) => {
    if (sql.includes('SELECT uid_validity, highest_modseq')) return { rows: [{ uid_validity: '7', highest_modseq: null }] };
    if (sql.includes('SET total_count=0')) { recordBoundary(params[3]); return { rows: [], rowCount: 1 }; }
    if (sql.includes('INSERT INTO folders')) { recordBoundary(params[5]); return { rows: [{ arrival_uid_next: boundary }] }; }
    if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: cached.size ? Math.max(...cached) : 0 }] };
    if (sql.includes('COUNT(*) FILTER')) return { rows: [{ n: 0 }] };
    if (sql.includes('AND uid = ANY')) return { rows: params[2].filter(u => cached.has(u)).map(uid => ({ uid })) };
    if (sql.includes("special_use = '\\Junk'")) return { rows: [{ path: junkPath }] };
    if (sql.includes('ON CONFLICT (account_id, uid, folder)')) {
      const isNew = !cached.has(params[1]);
      cached.add(params[1]);
      return { rows: [{ id: `row-${params[1]}`, is_new: isNew }] };
    }
    return { rows: [], rowCount: 0 };
  });
  parseMessage.mockImplementation(async msg => ({
    uid: msg.uid, messageId: `<m${msg.uid}@x>`, subject: `Subject ${msg.uid}`, snippet: `Original text of ${msg.uid}`, fromEmail: 'f@x', fromName: 'F',
    to: [], cc: [], replyTo: [], date: new Date(), isRead: read.includes(msg.uid), isStarred: false,
    flags: [], parsedHeaders: {},
  }));
  const uidsIn = range => {
    const [lo, hi] = String(range).split(':');
    if (hi === undefined) return String(range).split(',').map(Number).filter(u => server.uids.includes(u));
    const top = hi === '*' ? Infinity : Number(hi);
    const picked = server.uids.filter(u => u >= Number(lo) && u <= top);
    // RFC 3501: n:* with n above the highest UID still returns the highest message.
    return picked.length || hi !== '*' || !server.uids.length ? picked : [Math.max(...server.uids)];
  };
  const client = {
    get mailbox() {
      return { path: folder, exists: server.uids.length, uidValidity: 7n, uidNext: server.uidNext ?? Math.max(0, ...server.uids) + 1, highestModseq: null };
    },
    noop: vi.fn(async () => true),
    getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
    search: vi.fn(async () => []),
    fetch: vi.fn((range, q, opts) => (async function* () {
      const uids = opts?.uid
        ? uidsIn(range)
        : (() => {
          const [a, b = a] = String(range).split(':').map(x => (x === '*' ? server.uids.length : Number(x)));
          return server.uids.slice(a - 1, b);
        })();
      for (const uid of uids) yield { uid, flags: new Set(), internalDate: new Date() };
    })()),
  };
  const mgr = new ImapManager({ clients: new Set() });
  mgr.backfillMessages = vi.fn().mockResolvedValue();
  mgr.broadcast = vi.fn();
  mgr.prefetchNewMessageBodies = vi.fn(async () => {});
  return { mgr, client, server, cached };
}

const junkCalls = () => notifyJunkMail.mock.calls.map(([arg]) => ({ source: arg.source, uids: arg.messages.map(m => m.uid) }));

beforeEach(() => {
  vi.clearAllMocks();
  clearCarries();
  classifyAndTagMessage.mockResolvedValue({ verdict: 'ham' });
});

describe('new mail in Junk', () => {
  it('announces unread mail above the highest UID already held, once per sync', async () => {
    const { mgr, client } = arrange({ serverUids: [28, 30, 31, 32], cachedUids: [28, 30], read: [32] });
    await mgr.syncMessages(account, client, 'Junk', 50, false, true);
    expect(junkCalls()).toEqual([{ source: 'folder', uids: [31] }]);
    const [[{ userId, accountName, messages }]] = notifyJunkMail.mock.calls;
    expect({ userId, accountName }).toEqual({ userId: 'u1', accountName: 'Gmail' });
    expect(messages[0]).toMatchObject({ id: 'row-31', accountId: 'acct-junk', messageId: '<m31@x>', subject: 'Subject 31', folder: 'Junk' });
  });

  it('finds Junk by its \\Junk flag whatever its name', async () => {
    const { mgr, client } = arrange({ folder: '[Gmail]/垃圾邮件', junkPath: '[Gmail]/垃圾邮件', serverUids: [5, 6], cachedUids: [5] });
    await mgr.syncMessages(account, client, '[Gmail]/垃圾邮件', 50, false, true);
    expect(junkCalls()).toEqual([{ source: 'folder', uids: [6] }]);
  });

  it('says nothing about new mail in a folder that is not Junk', async () => {
    const { mgr, client } = arrange({ folder: 'Archive', junkPath: 'Junk', serverUids: [5, 6], cachedUids: [5] });
    await mgr.syncMessages(account, client, 'Archive', 50, false, true);
    expect(notifyJunkMail).not.toHaveBeenCalled();
  });

  it('announces nothing on the first sync of Junk, only what arrives after it', async () => {
    const { mgr, client, server } = arrange({ serverUids: [28, 29, 30], cachedUids: [] });
    await mgr.syncMessages(account, client, 'Junk', 50, false, true);
    expect(notifyJunkMail).not.toHaveBeenCalled();
    server.uids.push(31);
    await mgr.syncMessages(account, client, 'Junk', 50, false, true);
    expect(junkCalls()).toEqual([{ source: 'folder', uids: [31] }]);
  });

  it('announces nothing for older mail filled in below the highest UID held', async () => {
    const { mgr, client } = arrange({ serverUids: [27, 28, 29, 30, 31], cachedUids: [27, 30] });
    await mgr.syncMessages(account, client, 'Junk', 50, false, true);
    expect(client.fetch).toHaveBeenCalledWith('28,29', expect.anything(), { uid: true });
    expect(junkCalls()).toEqual([{ source: 'folder', uids: [31] }]);
  });

  it('does not take the floor back when the highest cached message is deleted', async () => {
    // 31 is older mail the narrow scan left out; 32 is then deleted from the server and the cache.
    const { mgr, client, server, cached } = arrange({ serverUids: [30, 31, 32], cachedUids: [30, 32], uidNext: 33 });
    await mgr.syncMessages(account, client, 'Junk', 1, false, true);
    server.uids.pop();
    cached.delete(32);
    await mgr.syncMessages(account, client, 'Junk', 1, false, true);
    expect(client.fetch).toHaveBeenCalledWith('31:*', expect.anything(), { uid: true });
    server.uids.push(33);
    server.uidNext = 34;
    await mgr.syncMessages(account, client, 'Junk', 1, false, true);
    expect(junkCalls()).toEqual([{ source: 'folder', uids: [33] }]);
  });

  it('does not announce from Junk mail the auto-move filed there', async () => {
    rememberDroppedRows('Junk', [{ account_id: account.id, message_id: '<m31@x>', date: null, spam_verdict: 'spam' }]);
    const { mgr, client } = arrange({ serverUids: [30, 31, 32], cachedUids: [30] });
    await mgr.syncMessages(account, client, 'Junk', 50, false, true);
    expect(junkCalls()).toEqual([{ source: 'folder', uids: [32] }]);
  });

  it('announces the first mail to reach a Junk folder that was empty when last synced', async () => {
    const { mgr, client, server } = arrange({ serverUids: [], cachedUids: [], uidNext: 40 });
    await mgr.syncMessages(account, client, 'Junk', 50, false, true);
    server.uids.push(40);
    await mgr.syncMessages(account, client, 'Junk', 50, false, true);
    expect(junkCalls()).toEqual([{ source: 'folder', uids: [40] }]);
  });
});

describe('Inbox mail MailFlow judges spam', () => {
  it('is announced from the verdict, for new mail only', async () => {
    classifyAndTagMessage.mockImplementation(async (id, opts) => {
      const verdict = id === 'row-12' || id === 'row-9' ? 'spam' : 'ham';
      opts.onVerdict(verdict);
      return { verdict };
    });
    const { mgr, client } = arrange({ folder: 'INBOX', serverUids: [8, 9, 10, 11, 12], cachedUids: [8, 10] });
    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);
    await vi.waitFor(() => expect(classifyAndTagMessage).toHaveBeenCalledTimes(3));
    await new Promise(resolve => setImmediate(resolve));
    expect(junkCalls()).toEqual([{ source: 'verdict', uids: [12] }]);
    expect(notifyJunkMail.mock.calls[0][0].messages[0]).toMatchObject({ id: 'row-12', accountId: 'acct-junk', messageId: '<m12@x>' });
  });

  it('hands the notification each new message\'s verdict as soon as it is stored, before any auto-move ends', async () => {
    classifyAndTagMessage.mockImplementation((id, opts) => {
      opts.onVerdict?.(id === 'row-12' ? 'spam' : 'ham');
      return new Promise(() => {});
    });
    const { mgr, client } = arrange({ folder: 'INBOX', serverUids: [8, 11, 12], cachedUids: [8] });
    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);
    expect(notifyNewMail).toHaveBeenCalledTimes(1);
    const { alertMessages, spamVerdicts } = notifyNewMail.mock.calls[0][0];
    expect(alertMessages.map(m => m.id)).toEqual(['row-11', 'row-12']);
    expect(await spamVerdicts.get('row-12')).toBe('spam');
    expect(await spamVerdicts.get('row-11')).toBe('ham');
  });

  it('sends the junk notification as soon as the verdict is stored, with the original message, before any auto-move ends', async () => {
    classifyAndTagMessage.mockImplementation((id, opts) => {
      opts.onVerdict('spam');
      return new Promise(() => {});
    });
    const { mgr, client } = arrange({ folder: 'INBOX', serverUids: [10, 11], cachedUids: [10] });
    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);
    expect(junkCalls()).toEqual([{ source: 'verdict', uids: [11] }]);
    expect(notifyJunkMail.mock.calls[0][0].messages[0]).toMatchObject({ id: 'row-11', folder: 'INBOX', uid: 11, snippet: 'Original text of 11', subject: 'Subject 11' });
  });

  it('settles a verdict that cannot be had as unknown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    classifyAndTagMessage.mockRejectedValue(new Error('model unavailable'));
    const { mgr, client } = arrange({ folder: 'INBOX', serverUids: [8, 11], cachedUids: [8] });
    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);
    expect(await notifyNewMail.mock.calls[0][0].spamVerdicts.get('row-11')).toBeNull();
    warn.mockRestore();
  });
});

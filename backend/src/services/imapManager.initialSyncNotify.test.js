// The first sync of a new account's INBOX takes in mail that was already there. None of it is
// announced: no Telegram push (which could also mark it read on the server), no Web Push, no
// webhook. Mail that arrives after that sync is, and so is mail that arrived while MailFlow was
// down, once it knows where the account's INBOX stood.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn((p) => p) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(() => 'pw') }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn(async () => {}) }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn(() => 'a***@example.com') }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn(async () => ({ verdict: 'ham' })) }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));
vi.mock('./telegram.js', () => ({ notifyTelegram: vi.fn(async () => {}), notifyTelegramJunk: vi.fn(async () => {}) }));
vi.mock('./webhooks.js', () => ({ notifyWebhook: vi.fn(async () => {}) }));

import { ImapManager } from './imapManager.js';
import { query } from './db.js';
import { parseMessage } from './messageParser.js';
import { notifyTelegram } from './telegram.js';
import { notifyWebhook } from './webhooks.js';
import { sendPushToUser } from './pushNotifications.js';

const outlook = { id: 'acct-new', user_id: 'u1', name: 'Outlook', imap_host: 'outlook.office365.com', email_address: 'me@example.test', folder_mappings: {} };
const qq = { ...outlook, id: 'acct-qq', name: 'QQ', imap_host: 'imap.qq.com' };

// One INBOX on the server and its cached rows. `checkpoint` is the UIDNEXT a verified reconcile
// stored in the folders row (status_synced_uid_next), in UIDVALIDITY 7.
function arrange({ serverUids, cachedUids = [], read = [], checkpoint = null }) {
  const cached = new Set(cachedUids);
  const server = { uids: [...serverUids] };
  query.mockImplementation(async (sql, params) => {
    if (sql.includes('SELECT uid_validity, highest_modseq')) return { rows: [{ uid_validity: '7', highest_modseq: null }] };
    if (sql.includes('INSERT INTO folders')) {
      return { rows: [{ status_synced_uid_next: checkpoint, status_synced_uid_validity: checkpoint ? '7' : null }] };
    }
    if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: cached.size ? Math.max(...cached) : 0 }] };
    if (sql.includes('COUNT(*) FILTER')) return { rows: [{ n: 0 }] };
    if (sql.includes('AND uid = ANY')) return { rows: params[2].filter(u => cached.has(u)).map(uid => ({ uid })) };
    if (sql.includes('ON CONFLICT (account_id, uid, folder)')) {
      const isNew = !cached.has(params[1]);
      cached.add(params[1]);
      return { rows: [{ id: `row-${params[1]}`, is_new: isNew }] };
    }
    return { rows: [], rowCount: 0 };
  });
  parseMessage.mockImplementation(async msg => ({
    uid: msg.uid, messageId: `<m${msg.uid}@x>`, subject: `Subject ${msg.uid}`, snippet: '', fromEmail: 'f@x', fromName: 'F',
    to: [], cc: [], replyTo: [], date: new Date('2026-10-10'), isRead: read.includes(msg.uid), isStarred: false,
    flags: [], parsedHeaders: {},
  }));
  const bySeq = range => {
    const [a, b = a] = String(range).split(':').map(x => (x === '*' ? server.uids.length : Number(x)));
    return server.uids.slice(a - 1, b);
  };
  const byUid = range => {
    const [lo, hi] = String(range).split(':');
    if (hi === undefined) return String(range).split(',').map(Number).filter(u => server.uids.includes(u));
    const picked = server.uids.filter(u => u >= Number(lo) && (hi === '*' || u <= Number(hi)));
    // RFC 3501: n:* with n above the highest UID still returns the highest message.
    return picked.length || hi !== '*' || !server.uids.length ? picked : [Math.max(...server.uids)];
  };
  const client = {
    get mailbox() {
      return { path: 'INBOX', exists: server.uids.length, uidValidity: 7n, uidNext: Math.max(0, ...server.uids) + 1, highestModseq: null };
    },
    noop: vi.fn(async () => true),
    getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
    search: vi.fn(async (q, opts) => {
      const from = Number(String(q.uid).split(':')[0]);
      const hits = server.uids.filter(u => u >= from);
      return opts?.uid ? hits : hits.map(u => server.uids.indexOf(u) + 1);
    }),
    fetch: vi.fn((range, q, opts) => (async function* () {
      for (const uid of opts?.uid ? byUid(range) : bySeq(range)) yield { uid, flags: new Set(), internalDate: new Date() };
    })()),
    messageDelete: vi.fn(),
    messageFlagsAdd: vi.fn(),
    mailboxClose: vi.fn(),
  };
  const mgr = new ImapManager({ clients: new Set() });
  mgr.backfillMessages = vi.fn().mockResolvedValue();
  mgr.broadcast = vi.fn();
  mgr.prefetchNewMessageBodies = vi.fn(async () => {});
  mgr.markReadAfterPush = vi.fn(async () => {});
  return { mgr, client, server };
}

const pushedUids = () => notifyTelegram.mock.calls.map(([arg]) => arg.alertMessages.map(m => m.uid));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('first sync of a new account', () => {
  it('pushes none of the unread mail already in INBOX, and marks none of it read', async () => {
    const { mgr, client } = arrange({ serverUids: [11, 12, 13, 14, 15, 16, 17, 18], read: [12, 15] });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(notifyTelegram).not.toHaveBeenCalled();
    expect(notifyWebhook).not.toHaveBeenCalled();
    expect(sendPushToUser).not.toHaveBeenCalled();
    expect(mgr.markReadAfterPush).not.toHaveBeenCalled();
  });

  it('pushes the mail that arrives after it', async () => {
    const { mgr, client, server } = arrange({ serverUids: [11, 12, 13] });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    server.uids.push(14);
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[14]]);
    expect(notifyTelegram.mock.calls[0][0].alertMessages[0]).toMatchObject({ id: 'row-14', folder: 'INBOX', accountId: 'acct-new' });
  });

  it('pushes nothing of a first sync whose INBOX was empty, then the first mail to reach it', async () => {
    const { mgr, client, server } = arrange({ serverUids: [] });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    server.uids.push(1);
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[1]]);
  });
});

describe('an account MailFlow already knows, after a restart or reconnect', () => {
  it('pushes the mail that arrived meanwhile, and none of it twice', async () => {
    const { mgr, client } = arrange({ serverUids: [11, 12, 13, 14, 15], cachedUids: [11, 12, 13] });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[14, 15]]);
  });

  it('pushes the mail that reached an INBOX left empty, from the UIDNEXT its last reconcile stored', async () => {
    const { mgr, client } = arrange({ serverUids: [40, 41], checkpoint: 40 });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[40, 41]]);
  });
});

describe('Tencent, new mail fetched by sequence number', () => {
  it('pushes nothing on the first sync, then the mail that arrives, without EXPUNGE or CLOSE', async () => {
    const { mgr, client, server } = arrange({ serverUids: [101, 102, 103] });
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);
    expect(notifyTelegram).not.toHaveBeenCalled();
    server.uids.push(104);
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);
    expect(client.search).toHaveBeenCalledWith({ uid: '104:*' });
    expect(pushedUids()).toEqual([[104]]);
    expect(client.messageDelete).not.toHaveBeenCalled();
    expect(client.mailboxClose).not.toHaveBeenCalled();
  });

  it('after a restart pushes the mail that arrived meanwhile', async () => {
    const { mgr, client } = arrange({ serverUids: [101, 102, 103, 104], cachedUids: [101, 102] });
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[103, 104]]);
    expect(client.messageDelete).not.toHaveBeenCalled();
    expect(client.mailboxClose).not.toHaveBeenCalled();
  });
});

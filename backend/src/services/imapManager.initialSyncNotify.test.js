// Mail already in INBOX when MailFlow first syncs it is taken in without being announced: no
// Telegram push (which could also mark it read on the server), no Web Push, no webhook. The
// boundary is the UIDNEXT that first sync saw, stored in the folders row before any mail is
// written, so it holds across a failed first sync and a restart, and mail that arrives while the
// first sync runs is announced. Folders that existed before the boundary hold 0 for good.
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
vi.mock('./inboxRules.js', async importOriginal => ({
  ...(await importOriginal()),
  applyInboxRules: vi.fn(async messages => ({ remaining: messages, mutedIds: new Set(), notifyMessages: [] })),
}));

import { ImapManager } from './imapManager.js';
import { query } from './db.js';
import { parseMessage } from './messageParser.js';
import { notifyTelegram } from './telegram.js';
import { notifyWebhook } from './webhooks.js';
import { sendPushToUser } from './pushNotifications.js';
import { applyInboxRules } from './inboxRules.js';

const outlook = { id: 'acct-new', user_id: 'u1', name: 'Outlook', imap_host: 'outlook.office365.com', email_address: 'me@example.test', folder_mappings: {} };
const qq = { ...outlook, id: 'acct-qq', name: 'QQ', imap_host: 'imap.qq.com' };

// One INBOX on the server, its cached rows and its folders row. A new account's folder has no
// boundary; one that existed before migration 0086 has boundary 0. The folders statements are
// played the way their SQL reads: the boundary is set when there is none, or when it is above 0
// and belongs to another UIDVALIDITY, and kept otherwise.
function arrange({ serverUids, cachedUids = [], read = [], validity = 7, folderRow = { uidValidity: null, boundary: null, boundaryValidity: null } }) {
  const cached = new Set(cachedUids);
  const server = { uids: [...serverUids], uidNext: Math.max(0, ...serverUids) + 1, validity, failAfter: null, onCount: null };
  const row = { ...folderRow };
  const recordBoundary = (uidNext, uidValidity) => {
    const v = uidValidity == null ? null : String(uidValidity);
    if (row.boundary === null || (row.boundary > 0 && row.boundaryValidity !== v)) {
      row.boundary = uidNext ?? null;
      row.boundaryValidity = v;
    }
    if (v !== null) row.uidValidity = v;
  };
  query.mockImplementation(async (sql, params) => {
    if (sql.includes('SELECT uid_validity, highest_modseq')) return { rows: row.uidValidity === null ? [] : [{ uid_validity: row.uidValidity, highest_modseq: null }] };
    if (sql.includes('DELETE FROM messages')) { cached.clear(); return { rows: [], rowCount: 0 }; }
    if (sql.includes('SET total_count=0')) { recordBoundary(params[3], params[2]); return { rows: [], rowCount: 1 }; }
    if (sql.includes('INSERT INTO folders')) {
      recordBoundary(params[5], params[4]);
      return { rows: [{ arrival_uid_next: row.boundary }] };
    }
    if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: cached.size ? Math.max(...cached) : 0 }] };
    if (sql.includes('COUNT(*) FILTER')) {
      server.onCount?.();
      server.onCount = null;
      return { rows: [{ n: 0 }] };
    }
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
      return { path: 'INBOX', exists: server.uids.length, uidValidity: BigInt(server.validity), uidNext: server.uidNext, highestModseq: null };
    },
    noop: vi.fn(async () => true),
    getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
    search: vi.fn(async (q, opts) => {
      const from = Number(String(q.uid).split(':')[0]);
      const hits = server.uids.filter(u => u >= from);
      return opts?.uid ? hits : hits.map(u => server.uids.indexOf(u) + 1);
    }),
    fetch: vi.fn((range, q, opts) => (async function* () {
      let fetched = 0;
      for (const uid of opts?.uid ? byUid(range) : bySeq(range)) {
        if (fetched++ === server.failAfter) throw new Error('connection dropped mid-fetch');
        yield { uid, flags: new Set(), internalDate: new Date() };
      }
    })()),
    messageDelete: vi.fn(),
    messageFlagsAdd: vi.fn(),
    mailboxClose: vi.fn(),
  };
  const manager = () => {
    const mgr = new ImapManager({ clients: new Set() });
    mgr.backfillMessages = vi.fn().mockResolvedValue();
    mgr.broadcast = vi.fn();
    mgr.prefetchNewMessageBodies = vi.fn(async () => {});
    mgr.markReadAfterPush = vi.fn(async () => {});
    return mgr;
  };
  // Mail delivered after the sync's SELECT, before its fetch.
  const arriveDuringSync = uid => { server.onCount = () => { server.uids.push(uid); server.uidNext = uid + 1; }; };
  const arrive = uid => { server.uids.push(uid); server.uidNext = uid + 1; };
  return { mgr: manager(), manager, client, server, cached, row, arrive, arriveDuringSync };
}

// A folder that existed before migration 0086, which gave it boundary 0 and no boundary UIDVALIDITY.
const migrated = (uidValidity = '7') => ({ uidValidity, boundary: 0, boundaryValidity: null });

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

  it('records the boundary before it writes any mail', async () => {
    const { mgr, client } = arrange({ serverUids: [11, 12] });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    const sqls = query.mock.calls.map(([sql]) => sql);
    const boundary = sqls.findIndex(sql => sql.includes('INSERT INTO folders'));
    expect(sqls[boundary]).toMatch(/arrival_uid_next/);
    expect(query.mock.calls[boundary][1]).toEqual(['acct-new', 'INBOX', 0, 0, 7, 13]);
    expect(boundary).toBeLessThan(sqls.findIndex(sql => sql.includes('ON CONFLICT (account_id, uid, folder)')));
  });

  it('pushes the mail that arrives after it', async () => {
    const { mgr, client, arrive } = arrange({ serverUids: [11, 12, 13] });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    arrive(14);
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[14]]);
    expect(notifyTelegram.mock.calls[0][0].alertMessages[0]).toMatchObject({ id: 'row-14', folder: 'INBOX', accountId: 'acct-new' });
  });

  it('pushes the mail that arrives while it runs, and none of what was there', async () => {
    const { mgr, client, arriveDuringSync } = arrange({ serverUids: [11, 12] });
    arriveDuringSync(13);
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[13]]);
  });

  it('pushes none of the mail that was there when a first sync that failed halfway is retried', async () => {
    const { mgr, client, server, cached } = arrange({ serverUids: [11, 12, 13] });
    server.failAfter = 1;
    await expect(mgr.syncMessages(outlook, client, 'INBOX', 20, false, true)).rejects.toThrow(/dropped/);
    expect([...cached]).toEqual([11]);
    server.failAfter = null;
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect([...cached].sort()).toEqual([11, 12, 13]);
    expect(notifyTelegram).not.toHaveBeenCalled();
  });

  it('keeps the boundary of a first sync that found INBOX empty across a restart', async () => {
    const { mgr, manager, client, arrive } = arrange({ serverUids: [] });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    arrive(1);
    await manager().syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[1]]);
  });
});

describe('a new UIDVALIDITY', () => {
  it('takes a new boundary, and pushes the mail that arrives while its first sync runs', async () => {
    const { mgr, client, arriveDuringSync, row } = arrange({ serverUids: [11, 12], cachedUids: [1, 2],
      folderRow: { uidValidity: '6', boundary: 3, boundaryValidity: '6' } });
    arriveDuringSync(13);
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(row).toMatchObject({ boundary: 13, boundaryValidity: '7' });
    expect(pushedUids()).toEqual([[13]]);
  });
});

describe('an account MailFlow already knew before the boundary existed', () => {
  it('after a restart pushes the mail that arrived meanwhile, and none of it twice', async () => {
    const { mgr, client } = arrange({ serverUids: [11, 12, 13, 14, 15], cachedUids: [11, 12, 13], folderRow: migrated() });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[14, 15]]);
  });

  it('after a restart pushes the mail that reached an INBOX left empty', async () => {
    const { mgr, client } = arrange({ serverUids: [40, 41], folderRow: migrated() });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[40, 41]]);
  });

  it.each([['7', 'the same'], [null, 'no'], ['6', 'another']])(
    'after the upgrade pushes mail that reached an empty INBOX meanwhile, whose stored UIDVALIDITY was %s (%s)', async uidValidity => {
      const { mgr, client, row } = arrange({ serverUids: [40], folderRow: migrated(uidValidity) });
      await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
      await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
      expect(pushedUids()).toEqual([[40]]);
      expect(row.boundary).toBe(0);
    });

  it('still pushes unread mail a later scan fills in below the highest UID held', async () => {
    const { mgr, client } = arrange({ serverUids: [11, 12, 13], cachedUids: [11, 13], folderRow: migrated() });
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[12]]);
  });
});

describe('inbox rules that move mail and notify', () => {
  it('push the mail that arrived, by its Inbox UID, with where the rule filed it', async () => {
    // Old 11 and new 13 both go to Archive, as UIDs 100 and 2, and both are marked for an alert.
    applyInboxRules.mockImplementationOnce(async messages => {
      const moved = messages.filter(m => m.uid === 11 || m.uid === 13);
      for (const m of moved) Object.assign(m, { folder: 'Archive', uid: m.uid === 11 ? 100 : 2 });
      return { remaining: messages.filter(m => m.folder === 'INBOX'), mutedIds: new Set(), notifyMessages: moved };
    });
    const { mgr, client, arriveDuringSync } = arrange({ serverUids: [11, 12] });
    arriveDuringSync(13);
    await mgr.syncMessages(outlook, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[2]]);
    expect(notifyTelegram.mock.calls[0][0].alertMessages[0]).toMatchObject({ id: 'row-13', folder: 'Archive', uid: 2 });
  });
});

describe('Tencent, new mail fetched by sequence number', () => {
  it('pushes nothing on the first sync, then the mail that arrives, without EXPUNGE or CLOSE', async () => {
    const { mgr, client, arrive } = arrange({ serverUids: [101, 102, 103] });
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);
    expect(notifyTelegram).not.toHaveBeenCalled();
    arrive(104);
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);
    expect(client.search).toHaveBeenCalledWith({ uid: '104:*' });
    expect(pushedUids()).toEqual([[104]]);
    expect(client.messageDelete).not.toHaveBeenCalled();
    expect(client.mailboxClose).not.toHaveBeenCalled();
  });

  it('after a restart pushes the mail that arrived meanwhile', async () => {
    const { mgr, client } = arrange({ serverUids: [101, 102, 103, 104], cachedUids: [101, 102], folderRow: migrated() });
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[103, 104]]);
    expect(client.messageDelete).not.toHaveBeenCalled();
    expect(client.mailboxClose).not.toHaveBeenCalled();
  });
});

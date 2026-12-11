// Deleting on a Tencent account (imap.qq.com, imap.exmail.qq.com) never expunges.
//
// On imap.qq.com a UID STORE +FLAGS \Deleted and UID EXPUNGE over UIDs 8362-8367 removed only
// 8362, left 8363-8367 flagged \Deleted in INBOX, and removed UID 2, which was not in the set and
// never reached Deleted Messages. So every delete there is a MOVE to the server's Trash, a delete
// from Trash is refused, and no EXPUNGE, UID EXPUNGE or CLOSE is sent (providers.js noExpunge).
//
// The fake connection below is an in-memory server that logs every command MailFlow sends. Its
// messageMove is imapflow's own move command, as in imapMoveFallback.test.js, so a server without
// MOVE gets imapflow's real COPY + EXPUNGE fallback unless MailFlow avoids it.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import imapflowMove from 'imapflow/lib/commands/move.js';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageParser.js', () => ({ MAX_HEADER_FIELD: 500, parseMessage: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn((p) => p) }));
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

import { ImapManager, evictPool, TRASH_DELETE_UNSUPPORTED } from './imapManager.js';
import { runTelegramAutoArchive, runTelegramAutoArchiveDaily, startTelegramAutoArchive } from './telegramAutoArchive.js';
import { ImapFlow } from 'imapflow';
import { classifyAndTagMessage } from './spamPipeline.js';
import { query } from './db.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';

const TRASH = 'Deleted Messages';
const qq = { id: 'qq', user_id: 'u1', imap_host: 'imap.qq.com', imap_port: 993, imap_tls: true, auth_user: 'u', auth_pass: 'enc', enabled: true };
const exmail = { ...qq, id: 'exmail', imap_host: 'imap.exmail.qq.com' };
const other = { ...qq, id: 'other', imap_host: 'imap.example.com' };

// QQ's CAPABILITY, measured (qq-status-poll T1.log): MOVE and UIDPLUS, no CONDSTORE.
const QQ_CAPS = ['IMAP4', 'IMAP4rev1', 'XLIST', 'MOVE', 'IDLE', 'NAMESPACE', 'CHILDREN', 'ID', 'UIDPLUS'];

function makeServer({ capabilities = QQ_CAPS, trashFlagged = true } = {}) {
  const folder = (uids, extra = {}) => ({ uids, uidNext: Math.max(0, ...uids) + 1, uidValidity: 1n, deleted: new Set(), ...extra });
  return {
    capabilities,
    trashFlagged,
    folders: {
      INBOX: folder([2, 8362, 8363]),
      Drafts: folder([7, 8]),
      Junk: folder([30, 31, 32]),
      Label: folder([40, 41]),
      [TRASH]: folder([90]),
    },
    content: new Map(),
    commands: [],
  };
}

function contentOf(server, folder, uid) {
  const key = `${folder}:${uid}`;
  if (!server.content.has(key)) server.content.set(key, { messageId: `<${folder.replace(/ /g, '-').toLowerCase()}-${uid}@example.com>`, subject: `${folder} ${uid}` });
  return server.content.get(key);
}

function uidSet(range, present) {
  const max = present.length ? Math.max(...present) : 0;
  const out = new Set();
  for (const part of String(range).split(',')) {
    const [a, b = a] = part.split(':').map(v => (v === '*' ? max : Number(v)));
    for (let u = Math.min(a, b); u <= Math.max(a, b); u++) out.add(u);
  }
  return present.filter(u => out.has(u));
}

function relocate(server, from, to, uids) {
  const src = server.folders[from];
  const dst = server.folders[to];
  const uidMap = new Map(uids.map(u => [u, dst.uidNext++]));
  dst.uids.push(...uidMap.values());
  for (const [s, d] of uidMap) server.content.set(`${to}:${d}`, contentOf(server, from, s));
  return { src, uidMap };
}

function connectionTo(server) {
  const log = (...cmd) => server.commands.push(cmd);
  return Object.assign(new EventEmitter(), {
    capabilities: new Map(server.capabilities.map(c => [c, true])),
    enabled: new Set(),
    states: { NOT_AUTHENTICATED: 1, AUTHENTICATED: 2, SELECTED: 3, LOGOUT: 4 },
    state: 2,
    mailbox: false,
    connect: vi.fn(async () => {}),
    close: vi.fn(function () { this.emit('close'); }),
    logout: vi.fn(async () => { log('LOGOUT'); }),
    noop: vi.fn(async () => true),

    async getMailboxLock(path) {
      log('SELECT', path);
      this.mailbox = { path, exists: server.folders[path].uids.length, uidValidity: server.folders[path].uidValidity };
      this.state = this.states.SELECTED;
      return { release: () => {} };
    },
    // imapflow sends CLOSE for these, and CLOSE expunges every \Deleted message in the folder.
    async mailboxClose() { log('CLOSE', this.mailbox?.path); return true; },
    async list() {
      log('LIST');
      return Object.keys(server.folders).map(path => ({
        path, flags: new Set(),
        specialUse: path === TRASH && server.trashFlagged ? '\\Trash' : path === 'Junk' ? '\\Junk' : path === 'Drafts' ? '\\Drafts' : undefined,
      }));
    },
    async status(path) { return { path, uidNext: server.folders[path].uidNext }; },
    async *fetch(range, _query, options) {
      if (!options?.uid) throw new Error('FETCH by sequence number');
      const path = this.mailbox.path;
      for (const uid of uidSet(range, server.folders[path].uids)) {
        const c = contentOf(server, path, uid);
        yield { uid, size: 100, envelope: { messageId: c.messageId, subject: c.subject, from: [{ address: 'sender@example.com' }], date: new Date('2026-12-01T10:00:00Z') } };
      }
    },
    async search(q) {
      const f = server.folders[this.mailbox.path];
      if (q.all) return [...f.uids];
      if (q.deleted) return f.uids.filter(u => f.deleted.has(u));
      if (q.header?.['Message-ID']) return f.uids.filter(u => contentOf(server, this.mailbox.path, u).messageId.includes(q.header['Message-ID']));
      return uidSet(q.uid, f.uids);
    },
    async messageFlagsAdd(range, flags, options) {
      if (!options?.uid) throw new Error('STORE by sequence number');
      log('STORE +FLAGS', flags.join(' '), String(range));
      const f = server.folders[this.mailbox.path];
      if (flags.includes('\\Deleted')) uidSet(range, f.uids).forEach(u => f.deleted.add(u));
      return true;
    },
    async messageFlagsRemove(range, flags, options) {
      if (!options?.uid) throw new Error('STORE by sequence number');
      log('STORE -FLAGS', flags.join(' '), String(range));
      const f = server.folders[this.mailbox.path];
      if (flags.includes('\\Deleted')) uidSet(range, f.uids).forEach(u => f.deleted.delete(u));
      return true;
    },
    async messageCopy(range, destination, options) {
      if (!options?.uid) throw new Error('COPY by sequence number');
      const uids = uidSet(range, server.folders[this.mailbox.path].uids);
      log('COPY', uids, destination);
      const { uidMap } = relocate(server, this.mailbox.path, destination, uids);
      const res = { path: this.mailbox.path, destination };
      if (this.capabilities.has('UIDPLUS')) Object.assign(res, { uidValidity: 1n, uidMap });
      return res;
    },
    // imapflow's expunge.js: STORE +FLAGS \Deleted, then UID EXPUNGE with UIDPLUS, else EXPUNGE.
    async messageDelete(range, options) {
      if (!options?.uid) throw new Error('EXPUNGE by sequence number');
      const src = server.folders[this.mailbox.path];
      await this.messageFlagsAdd(range, ['\\Deleted'], options);
      const uidplus = this.capabilities.has('UIDPLUS');
      const uids = (uidplus ? uidSet(range, src.uids) : src.uids).filter(u => src.deleted.has(u));
      log(uidplus ? 'UID EXPUNGE' : 'EXPUNGE', uids);
      src.uids = src.uids.filter(u => !uids.includes(u));
      return true;
    },
    async exec(command, attributes) {
      if (command !== 'UID MOVE') throw new Error(`unexpected ${command}`);
      const from = this.mailbox.path;
      const to = attributes[1].value;
      const uids = uidSet(attributes[0].value, server.folders[from].uids);
      log('UID MOVE', uids, to);
      const { src, uidMap } = relocate(server, from, to, uids);
      src.uids = src.uids.filter(u => !uids.includes(u));
      // With UIDPLUS the tagged OK carries COPYUID (RFC 4315), as imap.qq.com's does.
      const copyUid = this.capabilities.has('UIDPLUS') && uids.length
        ? [{ section: ['COPYUID', String(server.folders[to].uidValidity), [...uidMap.keys()].join(','), [...uidMap.values()].join(',')].map(value => ({ value })) }] : [];
      return { next: () => {}, response: { attributes: copyUid } };
    },
    messageMove(range, destination, options) {
      return imapflowMove(this, [].concat(range).join(','), destination, options);
    },
  });
}

const sent = name => server.commands.filter(([c]) => c === name);
// What must never reach a Tencent server.
function expectNothingExpunged() {
  expect(sent('EXPUNGE')).toEqual([]);
  expect(sent('UID EXPUNGE')).toEqual([]);
  expect(sent('CLOSE')).toEqual([]);
}
const row = (folder, uid) => ({ message_id: contentOf(server, folder, uid).messageId, subject: `${folder} ${uid}`, from_email: 'sender@example.com', date: '2026-12-01T10:00:00Z' });

let server;
let mgr;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  for (const a of [qq, exmail, other]) evictPool(a.id);
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
  resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
  // The folders table: Deleted Messages is the Trash by its special-use flag (mailUtils.js).
  query.mockImplementation(async (sql) => (sql.includes("special_use = '\\Trash'") ? { rows: [{ path: TRASH }] } : { rows: [] }));
  ImapFlow.mockImplementation(function () { return connectionTo(server); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  mgr = new ImapManager(null);
  vi.clearAllTimers();
  mgr.syncFolderOnDemand = vi.fn(async () => {});
  server = makeServer();
});

afterEach(() => {
  for (const a of [qq, exmail, other]) evictPool(a.id);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a Tencent delete outside Trash is a MOVE to the server Trash', () => {
  it('permanentDeleteMessage (a draft, a label copy) moves the one uid and expunges nothing', async () => {
    expect(await mgr.permanentDeleteMessage(qq, 7, 'Drafts', { expectRow: row('Drafts', 7) })).toBe(true);
    expect(sent('UID MOVE')).toEqual([['UID MOVE', [7], TRASH]]);
    expect(sent('STORE +FLAGS')).toEqual([]);
    expect(server.folders.Drafts.uids).toEqual([8]);
    expect(server.folders[TRASH].uids).toEqual([90, 91]);
    expectNothingExpunged();
  });

  it('permanentDeleteMessage by Message-ID (draft replace, sent draft) moves too', async () => {
    expect(await mgr.permanentDeleteMessage(exmail, 8, 'Drafts', { expectMessageId: contentOf(server, 'Drafts', 8).messageId })).toBe(true);
    expect(sent('UID MOVE')).toEqual([['UID MOVE', [8], TRASH]]);
    expectNothingExpunged();
  });

  it('bulkPermanentDelete moves the batch it checked and expunges nothing', async () => {
    const r = await mgr.bulkPermanentDelete(qq, [7, 8], 'Drafts', { expectRows: new Map([[7, row('Drafts', 7)], [8, row('Drafts', 8)]]) });
    expect(r).toEqual({ succeeded: [7, 8], failed: [], mismatched: [] });
    expect(sent('UID MOVE')).toEqual([['UID MOVE', [7, 8], TRASH]]);
    expect(server.folders.INBOX.uids).toEqual([2, 8362, 8363]);
    expectNothingExpunged();
  });

  it('expungeMovedCopy (removeMessageCopy) moves the copy it found', async () => {
    expect(await mgr.expungeMovedCopy(qq, 'Label', row('Label', 41), 40)).toBe(41);
    expect(sent('UID MOVE')).toEqual([['UID MOVE', [41], TRASH]]);
    expectNothingExpunged();
  });

  it('emptyFolder on Junk moves every message to Trash', async () => {
    await mgr.emptyFolder(qq, 'Junk');
    expect(sent('UID MOVE')).toEqual([['UID MOVE', [30, 31, 32], TRASH]]);
    expect(server.folders.Junk.uids).toEqual([]);
    expect(server.folders[TRASH].uids).toEqual([90, 91, 92, 93]);
    expectNothingExpunged();
  });

  it('finds Trash from the folder mapping when LIST flags none', async () => {
    server = makeServer({ trashFlagged: false });
    query.mockImplementation(async (sql, params) => (sql.includes('no_select = false') && params[1] === TRASH ? { rows: [{ 1: 1 }] } : { rows: [] }));
    expect(await mgr.permanentDeleteMessage({ ...qq, folder_mappings: { trash: TRASH } }, 7, 'Drafts')).toBe(true);
    expect(sent('UID MOVE')).toEqual([['UID MOVE', [7], TRASH]]);
    expectNothingExpunged();
  });

  it('fails loudly, deleting nothing, when there is no Trash at all', async () => {
    server = makeServer({ trashFlagged: false });
    query.mockResolvedValue({ rows: [] });
    await expect(mgr.permanentDeleteMessage(qq, 7, 'Drafts')).rejects.toThrow('No Trash folder');
    expect(server.folders.Drafts.uids).toEqual([7, 8]);
    expectNothingExpunged();
  });
});

describe('a Tencent server without MOVE gets COPY and a \\Deleted flag, never EXPUNGE', () => {
  beforeEach(() => { server = makeServer({ capabilities: QQ_CAPS.filter(c => c !== 'MOVE') }); });

  it('permanentDeleteMessage copies to Trash and flags the source', async () => {
    expect(await mgr.permanentDeleteMessage(exmail, 7, 'Drafts')).toBe(true);
    expect(sent('COPY')).toEqual([['COPY', [7], TRASH]]);
    expect(sent('STORE +FLAGS')).toEqual([['STORE +FLAGS', '\\Deleted', '7']]);
    expectNothingExpunged();
  });

  it('moveMessage (delete to Trash from INBOX, archive) does not run the COPY + EXPUNGE fallback', async () => {
    await mgr.moveMessage(exmail, 8363, 'INBOX', TRASH);
    expect(sent('COPY')).toEqual([['COPY', [8363], TRASH]]);
    expectNothingExpunged();
    expect(server.folders.INBOX.uids).toContain(2);
  });

  it('bulkMoveMessages does not either', async () => {
    const r = await mgr.bulkMoveMessages(exmail, [8362, 8363], 'INBOX', TRASH);
    expect(r.succeeded).toEqual([8362, 8363]);
    expectNothingExpunged();
    expect(server.folders.INBOX.uids).toContain(2);
  });
});

describe('a Tencent delete from Trash is refused before anything is changed', () => {
  const refused = { code: TRASH_DELETE_UNSUPPORTED };

  it('permanentDeleteMessage', async () => {
    await expect(mgr.permanentDeleteMessage(qq, 90, TRASH, { expectRow: row(TRASH, 90) })).rejects.toMatchObject(refused);
    expect(server.folders[TRASH].uids).toEqual([90]);
    expect(sent('STORE +FLAGS')).toEqual([]);
    expectNothingExpunged();
  });

  it('bulkPermanentDelete', async () => {
    await expect(mgr.bulkPermanentDelete(qq, [90], TRASH, { expectRows: new Map([[90, row(TRASH, 90)]]) })).rejects.toMatchObject(refused);
    expect(server.folders[TRASH].uids).toEqual([90]);
    expectNothingExpunged();
  });

  it('emptyFolder on Trash, which does not report the refusal as an empty folder', async () => {
    await expect(mgr.emptyFolder(qq, TRASH)).rejects.toMatchObject(refused);
    expect(server.folders[TRASH].uids).toEqual([90]);
    expectNothingExpunged();
  });

  it('a folder only the folder table counts as Trash', async () => {
    server = makeServer({ trashFlagged: false });
    await expect(mgr.emptyFolder(qq, TRASH)).rejects.toMatchObject(refused);
    expectNothingExpunged();
  });
});

describe('other providers are unchanged', () => {
  it('permanentDeleteMessage still expunges the uid', async () => {
    expect(await mgr.permanentDeleteMessage(other, 90, TRASH, { expectRow: row(TRASH, 90) })).toBe(true);
    expect(sent('UID EXPUNGE')).toEqual([['UID EXPUNGE', [90]]]);
    expect(sent('UID MOVE')).toEqual([]);
    expect(sent('LIST')).toEqual([]);
  });

  it('emptyFolder still expunges the folder', async () => {
    await mgr.emptyFolder(other, TRASH);
    expect(sent('UID EXPUNGE')).toEqual([['UID EXPUNGE', [90]]]);
    expect(server.folders[TRASH].uids).toEqual([]);
  });
});

// Telegram's "mark read after push" on a Tencent account: the mark-read path's STORE and nothing else.
describe('marking a message read after its Telegram push', () => {
  const markQueries = (stored) => query.mockImplementation(async (sql) => {
    if (sql.startsWith('UPDATE messages')) return { rows: stored ? [stored] : [] };
    if (sql.includes('FROM email_accounts')) return { rows: [qq] };
    return { rows: [] };
  });
  beforeEach(() => { mgr.broadcast = vi.fn(); });

  it('stores \\Seen on the unread message, updates the row, and expunges nothing', async () => {
    markQueries({ id: 'm1', account_id: 'qq', uid: 8362, folder: 'INBOX', uid_validity: '1' });
    await mgr.markReadAfterPush('m1');
    expect(sent('STORE +FLAGS')).toEqual([['STORE +FLAGS', '\\Seen', '8362']]);
    expect(server.commands.filter(([c]) => !['SELECT', 'STORE +FLAGS', 'LOGOUT'].includes(c))).toEqual([]);
    expectNothingExpunged();
    const [sql, params] = query.mock.calls.find(([s]) => s.startsWith('UPDATE messages'));
    expect(sql).toContain('is_read = true');
    expect(sql).toContain('read_changed_at = NOW()');
    expect(sql).toMatch(/is_read = false/);
    expect(params).toEqual(['m1']);
    expect(mgr.broadcast).toHaveBeenCalledWith({ type: 'message_flags', accountId: 'qq', changes: [{ id: 'm1', is_read: true }] }, 'u1');
  });

  it('marks a message in Junk the same way', async () => {
    markQueries({ id: 'j1', account_id: 'qq', uid: 31, folder: 'Junk' });
    await mgr.markReadAfterPush('j1');
    expect(sent('SELECT')).toEqual([['SELECT', 'Junk']]);
    expect(sent('STORE +FLAGS')).toEqual([['STORE +FLAGS', '\\Seen', '31']]);
    expectNothingExpunged();
  });

  it('stores nothing when the folder\'s UIDVALIDITY no longer matches the row, and leaves it to the sync', async () => {
    server.folders.Junk.uidValidity = 2n;
    markQueries({ id: 'j1', account_id: 'qq', uid: 31, folder: 'Junk', uid_validity: '1' });
    await mgr.markReadAfterPush('j1');
    expect(sent('SELECT')).toEqual([['SELECT', 'Junk']]);
    expect(sent('STORE +FLAGS')).toEqual([]);
    expectNothingExpunged();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('UIDVALIDITY'));
  });

  it('checks UIDVALIDITY on the persistent INBOX session too', async () => {
    server.folders.INBOX.uidValidity = 5n;
    const persistent = connectionTo(server);
    mgr.connections.set('qq', persistent);
    markQueries({ id: 'm1', account_id: 'qq', uid: 8362, folder: 'INBOX', uid_validity: '1' });
    await mgr.markReadAfterPush('m1');
    expect(sent('STORE +FLAGS')).toEqual([]);
    expectNothingExpunged();
    mgr.connections.delete('qq');
  });

  it('reads the row\'s UIDVALIDITY from its folder in the same statement that marks it', async () => {
    markQueries({ id: 'm1', account_id: 'qq', uid: 8362, folder: 'INBOX', uid_validity: '1' });
    await mgr.markReadAfterPush('m1');
    const [sql] = query.mock.calls.find(([s]) => s.startsWith('UPDATE messages'));
    expect(sql).toMatch(/SELECT uid_validity FROM folders/);
  });

  it('sends nothing for a message that is already read', async () => {
    markQueries(null);
    await mgr.markReadAfterPush('m1');
    expect(server.commands).toEqual([]);
    expect(mgr.broadcast).not.toHaveBeenCalled();
  });

  it('only logs a STORE that fails, without queuing a retry', async () => {
    markQueries({ id: 'm1', account_id: 'qq', uid: 8362, folder: 'INBOX' });
    mgr.setFlag = vi.fn().mockRejectedValue(new Error('NO STORE failed'));
    const enqueue = vi.spyOn(mgr, '_enqueueFlagPush');
    await expect(mgr.markReadAfterPush('m1')).resolves.toBeUndefined();
    expect(mgr.setFlag).toHaveBeenCalledTimes(1);
    expect(mgr.setFlag).toHaveBeenCalledWith(qq, 8362, 'INBOX', '\\Seen', true, { expectUidValidity: undefined });
    expect(enqueue).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('NO STORE failed'));
  });
});

// The antispam auto-move hands the engine only the account's id, address and host (spamPipeline.js).
describe('a Tencent spam auto-move without MOVE', () => {
  const autoMove = async () => {
    mgr.maybeClassifyNewMessage({ ...qq, antispam_enabled: true }, 'm1', {}, {});
    const { imap } = classifyAndTagMessage.mock.calls.at(-1)[1];
    return imap.moveMessage({ id: 'qq', email_address: 'u@qq.com' }, 8362, 'INBOX', 'Junk');
  };
  beforeEach(() => { classifyAndTagMessage.mockResolvedValue({ verdict: 'spam' }); });

  for (const caps of [QQ_CAPS.filter(c => c !== 'MOVE'), QQ_CAPS.filter(c => c !== 'MOVE' && c !== 'UIDPLUS')]) {
    it(`copies to Junk and flags the source \\Deleted, never expunging (${caps.includes('UIDPLUS') ? 'with' : 'without'} UIDPLUS)`, async () => {
      server = makeServer({ capabilities: caps });
      await autoMove();
      expectNothingExpunged();
      expect(sent('COPY')).toEqual([['COPY', [8362], 'Junk']]);
      expect(sent('STORE +FLAGS')).toEqual([['STORE +FLAGS', '\\Deleted', '8362']]);
    });
  }
});

// The daily auto-archive by Telegram destination (telegramAutoArchive.js) archives Tencent mail
// with MOVE alone: a server without it is left out, so there is no COPY and \Deleted flag to half
// succeed. The move checks UIDVALIDITY and the uid under the INBOX lock, and only a move the
// server confirmed with COPYUID is written back.
describe('the Telegram auto-archive on a Tencent account', () => {
  let writes;
  const run = async ({ uidValidity = '1', eligible = true, archiveValidity = '1' } = {}) => {
    server.folders.Archive = { uids: [5], uidNext: 6, uidValidity: 1n, deleted: new Set() };
    writes = [];
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('SELECT DISTINCT m.account_id')) return { rows: [{ account_id: 'qq' }] };
      if (sql.includes('ORDER BY due.pushed_at')) return { rows: [{ id: 'm1', uid: 8362, account_id: 'qq', uid_validity: uidValidity }] };
      if (sql.includes('SELECT 1') && sql.includes('FROM telegram_pushes')) return { rows: eligible ? [{}] : [] };
      if (sql.includes('FROM email_accounts')) return { rows: [qq] };
      if (sql.includes("special_use = '\\Archive'")) return { rows: [{ path: 'Archive' }] };
      if (sql.includes('uid_validity FROM folders')) return { rows: archiveValidity == null ? [] : [{ uid_validity: archiveValidity }] };
      if (sql.includes('WITH deleted AS')) {
        writes.push(params);
        return { rows: [{ id: 'm1', is_read: true, relocated_: true }], rowCount: 1 };
      }
      if (/^\s*(UPDATE|DELETE|INSERT)/.test(sql) && sql.includes('messages')) {
        writes.push(params);
        if (sql.startsWith('DELETE FROM messages')) return { rows: [{ id: 'm1', account_id: 'qq', folder: 'INBOX', uid: 8362, is_read: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    return runTelegramAutoArchive(mgr);
  };

  it('moves the message with MOVE, writes it back under the uid COPYUID named, and expunges nothing', async () => {
    expect(await run()).toMatchObject({ archived: 1, failed: 0 });
    expect(sent('UID MOVE')).toEqual([['UID MOVE', [8362], 'Archive']]);
    expect(sent('COPY')).toEqual([]);
    expect(sent('STORE +FLAGS')).toEqual([]);
    expectNothingExpunged();
    expect(server.folders.INBOX.uids).toEqual([2, 8363]);
    // ids, ids with a new uid, the new uids, the archive, then account, folder and uid of the source.
    expect(writes).toEqual([[['m1'], ['m1'], [6], 'Archive', 'qq', 'INBOX', 8362]]);
    expect(query.mock.calls.filter(([sql]) => sql.includes('UPDATE folders')).map(([, p]) => p.slice(2))).toEqual([['qq', 'INBOX'], ['qq', 'Archive']]);
  });

  for (const caps of [QQ_CAPS.filter(c => c !== 'MOVE'), QQ_CAPS.filter(c => c !== 'MOVE' && c !== 'UIDPLUS')]) {
    it(`leaves a server without MOVE out, sending it nothing (${caps.includes('UIDPLUS') ? 'with' : 'without'} UIDPLUS)`, async () => {
      server = makeServer({ capabilities: caps });
      expect(await run()).toEqual({ due: 0, archived: 0, failed: 0, skipped: 0 });
      expect(sent('COPY')).toEqual([]);
      expect(sent('STORE +FLAGS')).toEqual([]);
      expect(sent('UID MOVE')).toEqual([]);
      expect(sent('SELECT')).toEqual([]);
      expectNothingExpunged();
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('account qq has no MOVE on its server'));
    });
  }

  it('sends no move when INBOX is in another UIDVALIDITY generation than the row', async () => {
    server.folders.INBOX.uidValidity = 2n;
    server.content.set('INBOX:8362', { messageId: '<unrelated@example.com>', subject: 'Unrelated replacement' });
    expect(await run()).toMatchObject({ archived: 0, skipped: 1 });
    expect(sent('UID MOVE')).toEqual([]);
    expect(server.folders.INBOX.uids).toContain(8362);
    expect(writes).toEqual([]);
  });

  it('sends no move when the row\'s UIDVALIDITY is unknown', async () => {
    expect(await run({ uidValidity: null })).toMatchObject({ archived: 0, skipped: 1 });
    expect(sent('UID MOVE')).toEqual([]);
  });

  it('sends no move for a uid no longer in INBOX, and leaves the row and the counts alone', async () => {
    server.folders.INBOX.uids = [2, 8363];
    expect(await run()).toMatchObject({ archived: 0, skipped: 1 });
    expect(sent('UID MOVE')).toEqual([]);
    expect(writes).toEqual([]);
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE folders'))).toBe(false);
  });

  it('writes nothing back for a move without COPYUID', async () => {
    server = makeServer({ capabilities: QQ_CAPS.filter(c => c !== 'UIDPLUS') });
    expect(await run()).toMatchObject({ archived: 0, skipped: 1 });
    expect(sent('UID MOVE')).toEqual([['UID MOVE', [8362], 'Archive']]);
    expect(writes).toEqual([]);
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE folders'))).toBe(false);
    expectNothingExpunged();
  });

  for (const [label, archiveValidity] of [['of another UIDVALIDITY generation than the server named', '7'], ['of an unknown UIDVALIDITY', null]]) {
    it(`drops the INBOX row without a second move when the archive's rows are ${label}, for its sync to file the message`, async () => {
      query.mockClear();
      const result = await run({ archiveValidity });
      expect(result).toMatchObject({ archived: 1, failed: 0 });
      expect(sent('UID MOVE')).toEqual([['UID MOVE', [8362], 'Archive']]);
      expect(writes).toEqual([['m1', 'qq', 8362]]);
      expect(query.mock.calls.some(([sql]) => sql.includes('WITH deleted AS'))).toBe(false);
      expect(query.mock.calls.filter(([sql]) => sql.includes('UPDATE folders')).map(([, p]) => p.slice(2))).toEqual([['qq', 'INBOX']]);
      expect(mgr.syncFolderOnDemand).toHaveBeenCalledWith(qq, 'Archive');
      expectNothingExpunged();
    });
  }

  it('sends no move for a message starred or marked unread after it was chosen', async () => {
    expect(await run({ eligible: false })).toMatchObject({ archived: 0, skipped: 1 });
    expect(sent('UID MOVE')).toEqual([]);
    expect(writes).toEqual([]);
  });
});

// Moved from the second independent review (review-auto-archive.md, round two, A). Its seed now
// also answers the archive's stored UIDVALIDITY (1, as the fake server's), which the write-back reads.
describe('independent review round two', () => {
  const oldUid = 8362;
  function seed({ rows, still = () => true, relocateRow, onClaim } = {}) {
    const candidate = { id: 'm1', uid: oldUid, account_id: qq.id, uid_validity: '1' };
    const data = rows ?? [candidate];
    server.folders.Archive = { uids: [5], uidNext: 6, uidValidity: 1n, deleted: new Set() };
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('INSERT INTO kv_store')) return { rowCount: onClaim?.() ?? 1 };
      if (sql.includes('SELECT DISTINCT m.account_id')) return { rows: [...new Set(data.map(m => m.account_id))].map(account_id => ({ account_id })) };
      if (sql.includes('ORDER BY due.pushed_at')) return { rows: data.filter(m => params[0].includes(m.account_id)).slice(0, params[1]) };
      if (sql.includes('SELECT 1') && sql.includes('FROM telegram_pushes')) return { rows: still(params) ? [{}] : [] };
      if (sql.includes('SELECT * FROM email_accounts')) return { rows: [params[0] === qq.id ? qq : { ...qq, id: params[0] }] };
      if (sql.includes('SELECT path FROM folders')) return { rows: params[0] === qq.id ? [{ path: 'Archive' }] : [] };
      if (sql.includes('uid_validity FROM folders')) return { rows: [{ uid_validity: '1' }] };
      if (sql.includes('WITH deleted AS')) return relocateRow?.(sql, params) ?? { rows: [{ id: 'm1', is_read: true, relocated_: true }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    return candidate;
  }

  it('R1 UID generation: never moves the unrelated replacement', async () => {
    seed();
    server.folders.INBOX.uidValidity = 2n;
    server.content.set('INBOX:8362', { messageId: '<unrelated@example.com>', subject: 'Unrelated replacement' });
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 0, skipped: 1 });
    expect(sent('UID MOVE')).toEqual([]);
    expect(server.content.get('Archive:6')).toBeUndefined();
  });

  it('R1 missing UID: leaves accounting and the source row alone', async () => {
    seed();
    server.folders.INBOX.uids = [2, 8363];
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 0, skipped: 1 });
    expect(sent('UID MOVE')).toEqual([]);
    expect(query.mock.calls.some(([sql]) => sql.includes('DELETE FROM messages') || sql.includes('UPDATE folders'))).toBe(false);
  });

  it('R1 changed eligibility: simulates an intervening star after selecting', async () => {
    let starred = false;
    seed({ still: () => !starred });
    const previous = query.getMockImplementation();
    query.mockImplementation(async (sql, params) => {
      const result = await previous(sql, params);
      if (sql.includes('ORDER BY due.pushed_at')) starred = true;
      return result;
    });
    expect(await runTelegramAutoArchive(mgr)).toMatchObject({ archived: 0, skipped: 1 });
    expect(sent('UID MOVE')).toEqual([]);
  });

  it('R1 no MOVE: no COPY or STORE across two attempts', async () => {
    server = makeServer({ capabilities: QQ_CAPS.filter(c => c !== 'MOVE') });
    seed();
    for (let run = 0; run < 2; run++) expect((await runTelegramAutoArchive(mgr)).archived).toBe(0);
    expect(sent('COPY')).toEqual([]);
    expect(sent('STORE +FLAGS')).toEqual([]);
    expectNothingExpunged();
  });

  it('R1 restart: one candidate sweep across two starts with a retained date claim', async () => {
    let claims = 0;
    seed({ rows: [], onClaim: () => Number(++claims === 1) });
    startTelegramAutoArchive(mgr);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    vi.clearAllTimers();
    startTelegramAutoArchive(mgr);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(claims).toBe(2);
    expect(query.mock.calls.filter(([sql]) => sql.includes('SELECT DISTINCT m.account_id'))).toHaveLength(1);
    expect(await runTelegramAutoArchiveDaily(mgr)).toEqual({ skipped: 'ran today' });
  });

  it('R1 no archive: another account still moves after 500 skipped rows', async () => {
    const oldest = Array.from({ length: 500 }, (_, n) => ({ id: 'old-' + n, uid: n + 1, account_id: 'bare', uid_validity: '1' }));
    seed({ rows: [...oldest, { id: 'm1', uid: oldUid, account_id: qq.id, uid_validity: '1' }] });
    expect(await runTelegramAutoArchive(mgr)).toEqual({ due: 1, archived: 1, failed: 0, skipped: 0 });
    expect(sent('UID MOVE')).toEqual([['UID MOVE', [oldUid], 'Archive']]);
    expectNothingExpunged();
  });

  it('R1 old reconcile snapshot: does not delete the freshly reinserted row', async () => {
    const item = { id: 'm1', uid: oldUid, account_id: qq.id, uid_validity: '1', folder: 'INBOX', syncedAt: new Date(0) };
    seed({ rows: [item], relocateRow: (_sql, params) => {
      Object.assign(item, { folder: params[3], uid: params[2][0], syncedAt: new Date() });
      return { rows: [{ is_read: true, relocated_: true }], rowCount: 1 };
    } });
    const previous = query.getMockImplementation();
    let reconcilerWillDelete = false;
    let didMove = false;
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('SELECT DISTINCT m.folder')) return { rows: [{ folder: 'Archive' }] };
      if (sql.startsWith('SELECT uid FROM messages')) {
        if (!didMove) {
          didMove = true;
          expect((await runTelegramAutoArchive(mgr)).archived).toBe(1);
        }
        return { rows: item.syncedAt < params[2] ? [{ uid: item.uid }] : [] };
      }
      if (/^DELETE FROM messages/.test(sql) && sql.includes('synced_at')) reconcilerWillDelete = true;
      return previous(sql, params);
    });
    mgr.broadcast = vi.fn();
    await mgr.reconcileDeletes(qq);
    expect(didMove).toBe(true);
    expect(server.folders.Archive.uids).toEqual([5, 6]);
    expect(reconcilerWillDelete).toBe(false);
  });

  it('does not relocate into a stale cached destination generation', async () => {
    const writes = [];
    seed({ relocateRow: (sql, params) => {
      writes.push({ sql, params });
      return { rows: [{ id: 'm1', is_read: true, relocated_: true }], rowCount: 1 };
    } });
    const previous = query.getMockImplementation();
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('uid_validity FROM folders') && params[1] === 'Archive') return { rows: [{ uid_validity: '1' }] };
      return previous(sql, params);
    });
    server.folders.Archive.uidValidity = 2n;
    await runTelegramAutoArchive(mgr);
    expect(sent('UID MOVE')).toEqual([['UID MOVE', [oldUid], 'Archive']]);
    expect(writes).toHaveLength(0);
  });
});

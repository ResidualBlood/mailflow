// Two ways QQ Mail's IMAP answers differ from what MailFlow expected, run with a REAL ImapFlow
// against a fake server that answers the way imap.qq.com was seen to (2026-12-11), because both
// problems live in how imapflow reads those answers:
//
//   - LIST marks the parent folder "其他文件夹" \NoSelect, not \Noselect. Attribute names are
//     case-insensitive (RFC 3501), so it is not selectable, and STATUS on it returns "()".
//   - ENVELOPE carries a Message-ID such as <1.JavaMail."a@b"@host> with its quotes unescaped.
//     imapflow cannot parse that FETCH line and drops it without an error, so the message never
//     reached the database and a new one was never pushed.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import net from 'node:net';

vi.mock('./db.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(() => 'pw') }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn(async () => {}) }));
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

import { ImapFlow } from 'imapflow';
import { ImapManager, fetchBackfillBatch, noteUnfetchable } from './imapManager.js';
import { FolderStatusMonitor } from './folderStatus.js';
import { query } from './db.js';
import { notifyTelegram } from './telegram.js';

const qq = { id: 'acct-qq', user_id: 'u1', name: 'QQ', imap_host: 'imap.qq.com', email_address: '1174821150@qq.com', folder_mappings: {} };

// The Message-ID of the Tmall surveys QQ could not hand over, quotes and all.
const QUOTED_ID = '<426820120.1511591.1670723528706.JavaMail."aliux@surveys.tmall.com"@uone-crowd-batch033004170022.center.na610>';
const address = (name, mailbox, host) => `(("${name}" NIL "${mailbox}" "${host}"))`;

function message(uid, { messageId = `<m${uid}@x.test>`, refuseContent = false, seen = false } = {}) {
  const from = address('=?utf-8?B?5aSp54yr?=', 'alidl', 'surveys.tmall.com');
  const to = address('1174821150', '1174821150', 'qq.com');
  return {
    uid, seen, refuseContent,
    // As QQ sends it: the Message-ID is put between quotes as it is, so its own quotes end the string early.
    envelope: `("Sun, 07 Dec 2025 10:52:10 +0800" "=?utf-8?B?5aSp54yr5Zu96ZmF5ruh5oSP5bqm6LCD5p+l?=" ${from} ${from} ${from} ${to} NIL NIL NIL "${messageId}")`,
    header: [
      'Date: Sun, 07 Dec 2025 10:52:10 +0800',
      'From: =?UTF-8?B?5aSp54yr?= <alidl@surveys.tmall.com>',
      'To: 1174821150 <1174821150@qq.com>',
      `Message-ID: ${messageId}`,
      'Subject: =?UTF-8?B?5aSp54yr5Zu96ZmF5ruh5oSP5bqm6LCD5p+l?=',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=UTF-8',
      '', '',
    ].join('\r\n'),
  };
}

function startFakeQq() {
  // uidIndexMax: like QQ just after a delivery, UID FETCH sees nothing above it; SEARCH and FETCH by
  // sequence number already do (qq-status-poll.md).
  const state = { folders: [], inbox: [], commands: [], statusAsked: [], uidIndexMax: Infinity };
  const seqSet = (set, max) => new Set(set.split(',').flatMap(part => {
    const [a, b = a] = part.split(':').map(x => (x === '*' ? max : Number(x)));
    const out = [];
    for (let n = Math.min(a, b); n <= Math.max(a, b); n++) out.push(n);
    return out;
  }));
  const fetchLine = (seq, m, items) => {
    const wantsContent = /ENVELOPE|BODYSTRUCTURE|BODY/.test(items);
    // QQ hands over nothing but FLAGS, INTERNALDATE and RFC822.SIZE for a message whose content it lost.
    if (m.refuseContent && wantsContent) return null;
    const parts = [`UID ${m.uid}`];
    if (/FLAGS/.test(items)) parts.push(`FLAGS (${m.seen ? '\\Seen' : ''})`);
    if (/INTERNALDATE/.test(items)) parts.push('INTERNALDATE "07-Dec-2025 10:52:10 +0800"');
    if (/RFC822\.SIZE/.test(items)) parts.push('RFC822.SIZE 4000');
    if (/ENVELOPE/.test(items)) parts.push(`ENVELOPE ${m.envelope}`);
    if (/BODYSTRUCTURE/.test(items)) parts.push('BODYSTRUCTURE ("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "QUOTED-PRINTABLE" 100 3 NIL NIL NIL)');
    let literal = null;
    if (/BODY(\.PEEK)?\[HEADER\]/.test(items)) {
      literal = Buffer.from(m.header, 'utf8');
      parts.push(`BODY[HEADER] {${literal.length}}`);
    }
    const head = Buffer.from(`* ${seq} FETCH (${parts.join(' ')}`, 'utf8');
    return literal ? Buffer.concat([head, Buffer.from('\r\n'), literal, Buffer.from(')\r\n')]) : Buffer.concat([head, Buffer.from(')\r\n')]);
  };
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.write('* OK [CAPABILITY IMAP4 IMAP4rev1 XLIST MOVE IDLE CHILDREN UIDPLUS] fake QQMail ready\r\n');
    let buffered = '';
    socket.on('data', chunk => {
      buffered += chunk.toString('utf8');
      for (;;) {
        const end = buffered.indexOf('\r\n');
        if (end < 0) return;
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        state.commands.push(line);
        const tag = line.split(' ')[0];
        const rest = line.slice(tag.length + 1);
        const verb = rest.split(' ')[0].toUpperCase();
        const ok = text => socket.write(`${tag} OK ${text || 'done'}\r\n`);
        if (verb === 'LIST' || verb === 'XLIST') {
          if (/ ""$/.test(rest)) { socket.write(`* ${verb} (\\Noselect) "/" ""\r\n`); ok(); continue; }
          for (const f of state.folders) socket.write(`* ${verb} (${f.attrs}) "/" "${f.path}"\r\n`);
          ok();
        } else if (verb === 'STATUS') {
          const name = rest.match(/^STATUS "?([^"(]+?)"? \(/)[1];
          state.statusAsked.push(name);
          const f = state.folders.find(x => x.path === name);
          if (f && /noselect/i.test(f.attrs)) socket.write(`* STATUS ${name} ()\r\n`);
          else {
            const box = name === 'INBOX' ? state.inbox : [];
            const uidNext = (box.at(-1)?.uid || 0) + 1;
            socket.write(`* STATUS "${name}" (MESSAGES ${box.length} UNSEEN ${box.filter(m => !m.seen).length} UIDNEXT ${uidNext} UIDVALIDITY 1763355956)\r\n`);
          }
          ok('STATUS completed');
        } else if (verb === 'SELECT' || verb === 'EXAMINE') {
          const box = state.inbox;
          socket.write(`* ${box.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 1763355956] UID validity status\r\n`
            + `* OK [UIDNEXT ${(box.at(-1)?.uid || 0) + 1}] Predicted next UID\r\n* FLAGS (\\Answered \\Flagged \\Deleted \\Draft \\Seen)\r\n`);
          ok(verb === 'SELECT' ? '[READ-WRITE] SELECT complete' : '[READ-ONLY] EXAMINE complete');
        } else if (verb === 'SEARCH' || (verb === 'UID' && /^UID SEARCH/i.test(rest))) {
          const byUid = verb === 'UID';
          const range = rest.match(/UID (\S+)\s*$/i)?.[1];
          const lo = range ? Number(range.split(':')[0]) : 1;
          const hits = state.inbox.map((m, i) => ({ m, seq: i + 1 })).filter(({ m }) => m.uid >= lo);
          socket.write(`* SEARCH${hits.map(h => ` ${byUid ? h.m.uid : h.seq}`).join('')}\r\n`);
          ok('SEARCH completed');
        } else if (verb === 'FETCH' || (verb === 'UID' && /^UID FETCH/i.test(rest))) {
          const byUid = verb === 'UID';
          const [, set, items] = rest.match(/FETCH (\S+) \((.*)\)$/i);
          const box = state.inbox;
          const ids = seqSet(set, byUid ? (box.at(-1)?.uid || 0) : box.length);
          box.forEach((m, i) => {
            if (!ids.has(byUid ? m.uid : i + 1) || (byUid && m.uid > state.uidIndexMax)) return;
            const out = fetchLine(i + 1, m, items.toUpperCase());
            if (out) socket.write(out);
          });
          ok('FETCH Completed');
        } else if (verb === 'LOGOUT') {
          socket.end(`* BYE LOGOUT received\r\n${tag} OK LOGOUT Completed\r\n`);
        } else {
          ok();
        }
      }
    });
  });
  return { server, state };
}

let fake;
let port;
let clients = [];
const connect = async () => {
  const client = new ImapFlow({ host: '127.0.0.1', port, secure: false, auth: { user: 'u', pass: 'p' }, logger: false, disableAutoIdle: true });
  await client.connect();
  clients.push(client);
  return client;
};

beforeAll(async () => {
  fake = startFakeQq();
  await new Promise(resolve => fake.server.listen(0, '127.0.0.1', resolve));
  port = fake.server.address().port;
});
afterAll(() => new Promise(resolve => fake.server.close(resolve)));
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(fake.state, { folders: [], inbox: [], commands: [], statusAsked: [], uidIndexMax: Infinity });
});
afterEach(async () => {
  for (const c of clients) await c.logout().catch(() => {});
  clients = [];
});

// What a fetch may never send to QQ: a write, an expunge, a close, or a body read that sets \Seen.
const forbidden = () => fake.state.commands.filter(c =>
  /\b(STORE|EXPUNGE|CLOSE|MOVE|COPY|APPEND)\b/i.test(c) || /BODY\[/i.test(c) || /\bRFC822\b(?!\.SIZE)/i.test(c));

describe('a parent folder QQ lists as \\NoSelect', () => {
  it.each(['\\NoSelect', '\\noselect'])('is stored as not selectable, and its STATUS is never asked (%s)', async attr => {
    fake.state.folders = [
      { path: 'INBOX', attrs: '\\HasNoChildren' },
      { path: 'Other', attrs: `${attr} \\HasChildren` },
      { path: 'Other/Archive', attrs: '\\HasNoChildren' },
    ];
    const table = new Map();
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('INSERT INTO folders') && sql.includes('no_select')) {
        table.set(params[1], { path: params[1], no_select: params[5], cached_total: 0, cached_unread: 0 });
        return { rows: [] };
      }
      if (sql.includes('FROM folders f WHERE f.account_id=$1 AND NOT f.no_select')) return { rows: [...table.values()].filter(r => !r.no_select) };
      if (sql.includes('nextval')) return { rows: [{ revision: '1', started_at: new Date() }] };
      if (sql.includes('UPDATE folders SET server_total_count')) return { rows: [{ id: 1 }] };
      return { rows: [], rowCount: 0 };
    });
    const client = await connect();
    const mgr = new ImapManager({ clients: new Set() });
    await mgr.syncFolders(qq, client);
    expect(table.get('Other')?.no_select).toBe(true);
    expect(table.get('Other/Archive')?.no_select).toBe(false);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const monitor = new FolderStatusMonitor({ withClient: (acct, fn) => fn(client), enqueueSync: () => false, broadcast: () => {} });
    await monitor.refresh(qq, { force: true });
    expect(fake.state.statusAsked.sort()).toEqual(['INBOX', 'Other/Archive']);
    expect(warn.mock.calls.flat().join('\n')).not.toMatch(/Incomplete folder STATUS response/);
    warn.mockRestore();
  });
});

// One INBOX, its cached rows and its folders row, played the way initialSyncNotify's arrange() does.
function arrangeInbox({ cachedUids = [], boundary = 0 }) {
  const cached = new Set(cachedUids);
  const upserts = new Map();
  query.mockImplementation(async (sql, params) => {
    if (sql.includes('SELECT uid_validity, highest_modseq')) return { rows: [{ uid_validity: '1763355956', highest_modseq: null }] };
    if (sql.includes('INSERT INTO folders')) return { rows: [{ arrival_uid_next: boundary }] };
    if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: cached.size ? Math.max(...cached) : 0 }] };
    if (sql.includes('COUNT(*) FILTER')) return { rows: [{ n: 0 }] };
    if (sql.includes('AND uid = ANY')) return { rows: params[2].filter(u => cached.has(Number(u))).map(uid => ({ uid })) };
    if (sql.includes('ON CONFLICT (account_id, uid, folder)')) {
      const isNew = !cached.has(params[1]);
      cached.add(params[1]);
      upserts.set(params[1], { messageId: params[3], subject: params[4], fromName: params[5], fromEmail: params[6], isRead: params[13] });
      return { rows: [{ id: `row-${params[1]}`, is_new: isNew }] };
    }
    return { rows: [], rowCount: 0 };
  });
  const mgr = new ImapManager({ clients: new Set() });
  mgr.backfillMessages = vi.fn().mockResolvedValue();
  mgr.broadcast = vi.fn();
  mgr.prefetchNewMessageBodies = vi.fn(async () => {});
  mgr.markReadAfterPush = vi.fn(async () => {});
  return { mgr, cached, upserts };
}

const pushedUids = () => notifyTelegram.mock.calls.map(([arg]) => arg.alertMessages.map(m => m.uid));

describe('a message whose ENVELOPE imapflow cannot parse', () => {
  it('arriving new is taken in from its header block and pushed, with no write, expunge or close', async () => {
    fake.state.inbox = [message(101), message(102), message(103, { messageId: QUOTED_ID })];
    fake.state.uidIndexMax = 102;
    const { mgr, upserts } = arrangeInbox({ cachedUids: [101, 102] });
    const client = await connect();
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);

    expect(upserts.get(103)).toEqual({ messageId: QUOTED_ID, subject: '天猫国际满意度调查', fromName: '天猫', fromEmail: 'alidl@surveys.tmall.com', isRead: false });
    expect(pushedUids()).toEqual([[103]]);
    // The header block is read with BODY.PEEK[HEADER], which leaves \Seen alone.
    expect(fake.state.commands.some(c => /FETCH .*BODY\.PEEK\[HEADER\]/.test(c) && !/ENVELOPE/.test(c))).toBe(true);
    expect(forbidden()).toEqual([]);
  });

  it('already in INBOX at the first sync is taken in, and not pushed', async () => {
    fake.state.inbox = [message(101), message(102, { messageId: QUOTED_ID }), message(103)];
    const { mgr, upserts } = arrangeInbox({ boundary: 104 });
    const client = await connect();
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);

    expect(upserts.get(102)?.messageId).toBe(QUOTED_ID);
    expect([...upserts.keys()].sort()).toEqual([101, 102, 103]);
    expect(notifyTelegram).not.toHaveBeenCalled();
    expect(forbidden()).toEqual([]);
  });

  it('is handed over by a backfill batch; a message QQ gives no content for still is not', async () => {
    fake.state.inbox = [message(36, { refuseContent: true }), message(2696, { messageId: QUOTED_ID, seen: true }), message(2697)];
    const client = await connect();
    await client.mailboxOpen('INBOX', { readOnly: true });
    const got = [];
    for await (const msg of fetchBackfillBatch(client, [36, 2696, 2697], {
      uid: true, flags: true, envelope: true, bodyStructure: true, size: true, internalDate: true, headers: true,
    })) got.push(msg);

    expect(got.map(m => m.uid).sort((a, b) => a - b)).toEqual([2696, 2697]);
    expect(got.find(m => m.uid === 2696).envelope).toMatchObject({ messageId: QUOTED_ID, from: [{ address: 'alidl@surveys.tmall.com' }] });
    expect(forbidden()).toEqual([]);
  });
});

describe('a UID the backfill gives up on', () => {
  it('is named in a warning, with the account masked the usual way and the folder', async () => {
    query.mockResolvedValueOnce({ rows: [{ uid: '36', attempts: 3 }, { uid: '7719', attempts: 2 }] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await noteUnfetchable(qq, 'INBOX', [36, 7719], 1763355956n);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/^Backfill 1\*\*\*@qq\.com\/INBOX: giving up on UID 36,/);
    expect(warn.mock.calls[0][0]).not.toMatch(/7719|1174821150/);
    warn.mockRestore();
  });

  it('says nothing while the UID is still below the threshold', async () => {
    query.mockResolvedValueOnce({ rows: [{ uid: '36', attempts: 1 }] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await noteUnfetchable(qq, 'INBOX', [36], 1763355956n);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

// From the second review: a folder already in use, boundary 0 (it predates migration 0086).
describe('a message filled in from its header block in a folder already in use', () => {
  it('below the UIDs the folder held is taken in, unread, and not pushed', async () => {
    fake.state.inbox = [message(101), message(102, { messageId: QUOTED_ID }), message(103)];
    const { mgr, upserts } = arrangeInbox({ cachedUids: [101, 103], boundary: 0 });
    const client = await connect();
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);
    expect(upserts.get(102)).toMatchObject({ messageId: QUOTED_ID, isRead: false });
    expect(fake.state.commands.some(c => /UID FETCH 102 .*BODY\.PEEK\[HEADER\]/.test(c) && !/ENVELOPE/.test(c))).toBe(true);
    expect(pushedUids()).toEqual([]);
    expect(forbidden()).toEqual([]);
  });

  it('above them has just arrived: it is pushed once, and not again on the next sync', async () => {
    fake.state.inbox = [message(101), message(102), message(103, { messageId: QUOTED_ID })];
    fake.state.uidIndexMax = 102;
    const { mgr } = arrangeInbox({ cachedUids: [101, 102] });
    const client = await connect();
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);
    fake.state.uidIndexMax = 103;
    await mgr.syncMessages(qq, client, 'INBOX', 20, false, true);
    expect(pushedUids()).toEqual([[103]]);
    expect(forbidden()).toEqual([]);
  });
});

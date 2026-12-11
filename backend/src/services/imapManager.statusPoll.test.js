import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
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

const POLL_MS = 4000;
let ImapManager, parseStatusPollMs, STATUS_POLL_DEGRADED_MS, STATUS_POLL_RECOVER_AFTER, providerProfile, PROVIDERS, makeClientCfg, persistentClientOpts, AUTO_IDLE_DELAY_MS, RealImapFlow;

beforeAll(async () => {
  vi.stubEnv('IMAP_STATUS_POLL_MS', String(POLL_MS));
  ({ ImapManager, parseStatusPollMs, STATUS_POLL_DEGRADED_MS, STATUS_POLL_RECOVER_AFTER, providerProfile, makeClientCfg, persistentClientOpts, AUTO_IDLE_DELAY_MS } = await import('./imapManager.js'));
  ({ ImapFlow: RealImapFlow } = await vi.importActual('imapflow'));
  ({ PROVIDERS } = await import('./providers.js'));
  vi.unstubAllEnvs();
});

let seq = 0;
function setup(host, { selected = null, noopBringsExists = true } = {}) {
  const account = { id: `acct-802-${++seq}`, user_id: 'u1', imap_host: host, email_address: 'me@example.test' };
  const server = { messages: 5, uidNext: 10, fail: null };
  const client = new EventEmitter();
  client.usable = true;
  client.mailbox = selected ? { path: selected, exists: server.messages } : false;
  const announce = () => {
    if (client.mailbox?.path === 'INBOX' && client.mailbox.exists !== server.messages) {
      const prevCount = client.mailbox.exists;
      client.mailbox.exists = server.messages;
      client.emit('exists', { path: 'INBOX', count: server.messages, prevCount });
    }
  };
  // A selected mailbox learns of new mail from an untagged EXISTS, which a NOOP brings. Tencent's
  // never does (noopBringsExists: false).
  client.noop = vi.fn(async () => {
    if (server.fail) throw server.fail;
    if (noopBringsExists) announce();
    return true;
  });
  // imapflow also applies STATUS of the selected mailbox to it, and emits 'exists' for the change.
  client.status = vi.fn(async () => {
    if (server.fail) throw server.fail;
    announce();
    return { path: 'INBOX', messages: server.messages, uidNext: server.uidNext };
  });
  const mgr = new ImapManager({ clients: new Set() });
  mgr.broadcast = vi.fn();
  mgr._syncTick = vi.fn(async () => {});
  mgr._attachIdleListeners(client, account);
  mgr.connections.set(account.id, client);
  return { mgr, account, client, server };
}
const degradedAlerts = mgr => mgr.broadcast.mock.calls.filter(([e]) => e.type === 'status_poll_degraded');
const recoveredEvents = mgr => mgr.broadcast.mock.calls.filter(([e]) => e.type === 'status_poll_recovered');

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('statusPolled provider profile (#802)', () => {
  it.each([
    'imap.126.com', 'imap.163.com', 'imap.qiye.163.com',
    'imap.yeah.net', 'imap.aliyun.com', 'imap.qiye.aliyun.com', 'imap.mxhichina.com',
  ])('%s polls STATUS with IDLE off', host => {
    const profile = providerProfile({ imap_host: host });
    expect(profile).toBe(PROVIDERS.statusPolled);
    expect(profile.usesIdle).toBe(false);
    expect(profile.statusPoll).toBe(true);
    expect(profile.statusPollSelected).toBeFalsy();
    expect(profile.newMailBySequence).toBeFalsy();
  });

  it.each(['imap.qq.com', 'imap.exmail.qq.com'])('%s is Tencent: polled the same way, with STATUS also while INBOX is selected', host => {
    const profile = providerProfile({ imap_host: host });
    expect(profile).toBe(PROVIDERS.tencent);
    expect(profile.usesIdle).toBe(false);
    expect(profile.statusPoll).toBe(true);
    expect(profile.statusPollSelected).toBe(true);
    expect(profile.newMailBySequence).toBe(true);
  });

  it.each(['qq.com.example.org', 'notqq.com', 'imap.qq.co', 'aliyun.com.example.org', 'imap.gmail.com', 'imap.example.com'])(
    '%s does not', host => {
      expect(providerProfile({ imap_host: host }).statusPoll).toBeFalsy();
    });

  it('reads the interval from IMAP_STATUS_POLL_MS, defaulting to 10s', () => {
    expect(parseStatusPollMs('4000')).toBe(4000);
    expect(parseStatusPollMs(undefined)).toBe(10000);
    expect(parseStatusPollMs('')).toBe(10000);
    expect(parseStatusPollMs('500')).toBe(10000);
  });
});

describe('auto-IDLE on the persistent connection', () => {
  const resolved = { host: '127.0.0.1', servername: null };
  const cfgFor = host => makeClientCfg({ imap_host: host, imap_port: 993, imap_tls: true, auth_user: 'me', auth_pass: 'enc' }, resolved, persistentClientOpts({ imap_host: host }, {}));
  // autoidle() and idleStartTimer are imapflow internals: this runs the real library so an
  // upgrade that renames them fails here instead of silently re-enabling IDLE.
  const armsIdle = cfg => {
    const client = new RealImapFlow(cfg);
    client.state = client.states.SELECTED;
    client.autoidle();
    const armed = !!client.idleStartTimer;
    clearTimeout(client.idleStartTimer);
    return armed;
  };

  it('is off entirely for a statusPolled provider', () => {
    const cfg = cfgFor('imap.qq.com');
    expect(cfg.disableAutoIdle).toBe(true);
    expect(cfg.autoIdleDelay).toBeUndefined();
    expect(armsIdle(cfg)).toBe(false);
  });

  it('stays on for a provider that pushes over IDLE', () => {
    const cfg = cfgFor('imap.gmail.com');
    expect(cfg.disableAutoIdle).toBeUndefined();
    expect(cfg.autoIdleDelay).toBe(AUTO_IDLE_DELAY_MS);
    expect(armsIdle(cfg)).toBe(true);
  });
});

describe('INBOX polling on the persistent connection (#802)', () => {
  it.each(['imap.gmail.com', 'imap.example.com', 'imap.mail.me.com'])('%s: a provider with reliable IDLE is never polled', async host => {
    const { mgr, account, client } = setup(host);
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(60000);
    expect(client.status).not.toHaveBeenCalled();
    expect(mgr._statusPolls.has(account.id)).toBe(false);
  });

  it('polls an unreliable provider on the configured interval, over the persistent connection', async () => {
    const { mgr, account, client } = setup('imap.qiye.aliyun.com');
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect(client.status).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.status).toHaveBeenCalledTimes(1);
    expect(client.status).toHaveBeenCalledWith('INBOX', { messages: true, uidNext: true });
    await vi.advanceTimersByTimeAsync(2 * POLL_MS);
    expect(client.status).toHaveBeenCalledTimes(3);
    expect(mgr._syncTick).not.toHaveBeenCalled();
  });

  it('hands new mail found by STATUS to the sync, with an exists_hint', async () => {
    const { mgr, account, server } = setup('imap.qq.com');
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    server.messages = 6; server.uidNext = 11;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(mgr._syncTick).toHaveBeenCalledTimes(1);
    expect(mgr.broadcast).toHaveBeenCalledWith({ type: 'exists_hint', accountId: account.id, delta: 1 }, account.user_id);
  });

  it('syncs when UIDNEXT grows though the count does not (one delivered, one expunged)', async () => {
    const { mgr, account, server } = setup('imap.163.com');
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    server.uidNext = 11;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(mgr._syncTick).toHaveBeenCalledTimes(1);
  });

  it('with INBOX selected sends NOOP, never STATUS, and the EXISTS it brings starts one sync', async () => {
    const { mgr, account, client, server } = setup('imap.qiye.aliyun.com', { selected: 'INBOX' });
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    server.messages = 6; server.uidNext = 11;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(client.status).not.toHaveBeenCalled();
    expect(client.noop).toHaveBeenCalledTimes(2);
    expect(mgr._syncTick).toHaveBeenCalledTimes(1);
    expect(mgr.broadcast).toHaveBeenCalledWith({ type: 'exists_hint', accountId: account.id, delta: 1 }, account.user_id);
  });

  it('with another mailbox selected asks STATUS INBOX, not NOOP', async () => {
    const { mgr, account, client, server } = setup('imap.qq.com', { selected: 'Sent' });
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    server.messages = 6;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(client.noop).not.toHaveBeenCalled();
    expect(client.status).toHaveBeenCalledTimes(2);
    expect(mgr._syncTick).toHaveBeenCalledTimes(1);
  });

  it('catches mail that arrives between a NOOP poll and a STATUS poll', async () => {
    const { mgr, account, client, server } = setup('imap.qiye.aliyun.com', { selected: 'INBOX' });
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    client.mailbox = { path: 'Sent', exists: 0 };
    server.messages = 6;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(mgr._syncTick).toHaveBeenCalledTimes(1);
  });

  it('a failed NOOP degrades like a failed STATUS', async () => {
    const { mgr, account, server } = setup('imap.qiye.aliyun.com', { selected: 'INBOX' });
    server.fail = new Error('Connection not available');
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(degradedAlerts(mgr)).toHaveLength(1);
  });

  it('a NO response slows polling to 30s and raises one status_poll_degraded event', async () => {
    const { mgr, account, client, server } = setup('imap.qq.com');
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    server.fail = Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'Too many commands' });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(client.status).toHaveBeenCalledTimes(2);
    expect(degradedAlerts(mgr)).toEqual([[
      { type: 'status_poll_degraded', accountId: account.id, intervalMs: STATUS_POLL_DEGRADED_MS, error: expect.any(String) },
      account.user_id,
    ]]);
    await vi.advanceTimersByTimeAsync(STATUS_POLL_DEGRADED_MS - 1);
    expect(client.status).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.status).toHaveBeenCalledTimes(3);
    expect(degradedAlerts(mgr)).toHaveLength(1);
  });

  it('a dropped persistent connection degrades too, and a new connection polls at the normal interval again', async () => {
    const { mgr, account, client } = setup('imap.exmail.qq.com');
    mgr._startStatusPoll(account);
    mgr.connections.delete(account.id);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(degradedAlerts(mgr)).toHaveLength(1);
    mgr.connections.set(account.id, client);
    mgr._startStatusPoll(account);
    expect(recoveredEvents(mgr)).toEqual([[{ type: 'status_poll_recovered', accountId: account.id, intervalMs: POLL_MS }, account.user_id]]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(client.status).toHaveBeenCalledTimes(1);
  });

  it(`recovers the normal interval after ${3} polls in a row succeed, with one status_poll_recovered`, async () => {
    const { mgr, account, client, server } = setup('imap.qq.com');
    mgr._startStatusPoll(account);
    server.fail = new Error('Connection not available');
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(degradedAlerts(mgr)).toHaveLength(1);
    server.fail = null;
    await vi.advanceTimersByTimeAsync(STATUS_POLL_RECOVER_AFTER * STATUS_POLL_DEGRADED_MS);
    expect(client.status).toHaveBeenCalledTimes(1 + STATUS_POLL_RECOVER_AFTER);
    expect(recoveredEvents(mgr)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(client.status).toHaveBeenCalledTimes(2 + STATUS_POLL_RECOVER_AFTER);
  });

  it('a failure in the streak starts the count again', async () => {
    const { mgr, account, server } = setup('imap.qq.com');
    mgr._startStatusPoll(account);
    server.fail = new Error('Connection not available');
    await vi.advanceTimersByTimeAsync(POLL_MS);
    server.fail = null;
    await vi.advanceTimersByTimeAsync((STATUS_POLL_RECOVER_AFTER - 1) * STATUS_POLL_DEGRADED_MS);
    server.fail = new Error('Connection not available');
    await vi.advanceTimersByTimeAsync(STATUS_POLL_DEGRADED_MS);
    server.fail = null;
    await vi.advanceTimersByTimeAsync((STATUS_POLL_RECOVER_AFTER - 1) * STATUS_POLL_DEGRADED_MS);
    expect(recoveredEvents(mgr)).toHaveLength(0);
    expect(degradedAlerts(mgr)).toHaveLength(1);
  });

  it('the sync tick reconnect path restarts polling at the normal interval', async () => {
    const { query } = await import('./db.js');
    const { ImapFlow } = await import('imapflow');
    const { getConnectionPolicy } = await import('./connectionPolicy.js');
    const { resolveForConnection } = await import('./hostValidation.js');
    const { mgr, account, client } = setup('imap.qq.com');
    mgr._syncTick = ImapManager.prototype._syncTick;
    mgr.syncMessages = vi.fn(async () => ({}));
    mgr.syncFolders = vi.fn(async () => {});
    mgr._startStatusPoll(account);
    mgr.connections.delete(account.id);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(degradedAlerts(mgr)).toHaveLength(1);
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockResolvedValue({ rows: [{ ...account, enabled: true, imap_port: 993, imap_tls: true, auth_user: 'me', auth_pass: 'enc' }] });
    client.connect = vi.fn(async () => {});
    ImapFlow.mockImplementation(function () { return client; });
    await mgr._syncTick(account).catch(() => {});
    query.mockResolvedValue({ rows: [] });
    expect(mgr.connections.get(account.id)).toBe(client);
    expect(recoveredEvents(mgr)).toHaveLength(1);
    const before = client.status.mock.calls.length + client.noop.mock.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(client.status.mock.calls.length + client.noop.mock.calls.length).toBe(before + 1);
  });

  it('a poll that times out closes the connection and hands it to the reconnect at once', async () => {
    const { mgr, account, client } = setup('imap.qiye.aliyun.com', { selected: 'INBOX' });
    client.close = vi.fn();
    client.noop = vi.fn(() => new Promise(() => {}));
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS + 15000);
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(mgr.connections.has(account.id)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(mgr._syncTick).toHaveBeenCalledTimes(1);
  });

  it('a poll held off by a running sync runs as soon as the sync ends', async () => {
    const { mgr, account, client, server } = setup('imap.qq.com');
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    mgr.syncingAccounts.add(account.id);
    server.messages = 6;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(client.status).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    mgr.syncingAccounts.delete(account.id);
    mgr._syncAgainIfMailArrived(account);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.status).toHaveBeenCalledTimes(2);
    expect(mgr._syncTick).toHaveBeenCalledTimes(1);
  });

  it('leaves the connection to a running sync, and does not resync because of it', async () => {
    const { mgr, account, client } = setup('imap.qq.com');
    mgr.syncingAccounts.add(account.id);
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(client.status).not.toHaveBeenCalled();
    expect(degradedAlerts(mgr)).toHaveLength(0);
    mgr.syncingAccounts.delete(account.id);
    mgr._syncAgainIfMailArrived(account);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.status).toHaveBeenCalledTimes(1);
    expect(mgr._syncTick).not.toHaveBeenCalled();
  });

  it('stops when the account is disconnected', async () => {
    const { mgr, account, client } = setup('imap.qq.com');
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await mgr.disconnectAccount(account.id);
    await vi.advanceTimersByTimeAsync(5 * POLL_MS);
    expect(client.status).toHaveBeenCalledTimes(1);
    expect(mgr._statusPolls.has(account.id)).toBe(false);
  });
});

// Measured on imap.qq.com: NOOP on a session with INBOX selected never brought EXISTS for new
// mail, while STATUS INBOX on that same session counted it within seconds. The poll used to send
// that NOOP, so it never reported a QQ message at all.
describe('Tencent: INBOX polling while INBOX is selected', () => {
  it('asks STATUS INBOX, not NOOP, and new mail starts exactly one sync', async () => {
    const { mgr, account, client, server } = setup('imap.qq.com', { selected: 'INBOX', noopBringsExists: false });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    server.messages = 6;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(client.noop).not.toHaveBeenCalled();
    expect(client.status).toHaveBeenCalledTimes(2);
    // imapflow's own 'exists' event for the same STATUS must not start a second sync.
    expect(mgr._syncTick).toHaveBeenCalledTimes(1);
    expect(mgr.broadcast).toHaveBeenCalledWith({ type: 'exists_hint', accountId: account.id, delta: 1 }, account.user_id);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^IMAP STATUS: new mail .*\(5 → 6\)$/));
    log.mockRestore();
  });

  it('the first poll measures against the session count, so mail since the last sync is not taken as the baseline', async () => {
    const { mgr, account, server } = setup('imap.qq.com', { selected: 'INBOX', noopBringsExists: false });
    server.messages = 6;
    mgr._startStatusPoll(account);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(mgr._syncTick).toHaveBeenCalledTimes(1);
  });
});

// Measured on imap.qq.com: UID FETCH of a UID range left a message out for 55-110s after it was
// delivered, while SEARCH and FETCH by sequence number returned it within 5s. The sync fetched
// new mail with UID FETCH maxUid+1:*, so even a sync started at once found nothing.
describe('Tencent: new mail is fetched by sequence number', () => {
  let query, parseMessage;
  beforeAll(async () => {
    ({ query } = await import('./db.js'));
    ({ parseMessage } = await import('./messageParser.js'));
  });
  afterEach(() => {
    query.mockImplementation(async () => ({ rows: [] }));
    parseMessage.mockReset();
  });

  // 25 synced messages (UIDs 101-125) and one just delivered (UID 126, sequence number 26). The
  // session's own count is still 25: Tencent's NOOP never told it otherwise.
  function arrange() {
    const uids = Array.from({ length: 26 }, (_, i) => 101 + i);
    const indexedMax = 125; // what Tencent resolves a UID range against, a minute behind
    const cached = new Set(uids.slice(0, 25));
    const upserts = [];
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('SELECT uid_validity, highest_modseq')) return { rows: [{ uid_validity: '7', highest_modseq: null }] };
      if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: Math.max(...cached) }] };
      if (sql.includes('COUNT(*) FILTER')) return { rows: [{ n: 0 }] };
      if (sql.includes('AND uid = ANY')) return { rows: params[2].filter(u => cached.has(u)).map(uid => ({ uid })) };
      if (sql.includes('ON CONFLICT (account_id, uid, folder)')) {
        upserts.push(params[1]);
        cached.add(params[1]);
        return { rows: [{ id: `row-${params[1]}`, is_new: true }] };
      }
      return { rows: [], rowCount: 0 };
    });
    parseMessage.mockImplementation(async msg => ({
      uid: msg.uid, messageId: `<m${msg.uid}@x>`, subject: 's', fromEmail: 'f@x', fromName: 'F',
      to: [], cc: [], replyTo: [], date: new Date('2026-12-11'), isRead: true, isStarred: false,
      flags: [], parsedHeaders: {},
    }));
    const seqSet = range => {
      const out = new Set();
      for (const part of String(range).split(',')) {
        const [a, b = a] = part.split(':').map(x => (x === '*' ? uids.length : Number(x)));
        for (let n = Math.min(a, b); n <= Math.max(a, b); n++) if (n >= 1 && n <= uids.length) out.add(n);
      }
      return [...out].sort((x, y) => x - y);
    };
    const client = {
      mailbox: { path: 'INBOX', exists: 25, uidValidity: 7n, highestModseq: null },
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      search: vi.fn(async (q, opts) => {
        const from = Number(String(q.uid).split(':')[0]);
        const hits = uids.filter(u => u >= from);
        return opts?.uid ? hits : hits.map(u => uids.indexOf(u) + 1);
      }),
      fetch: vi.fn((range, q, opts) => (async function* () {
        let picked;
        if (!opts?.uid) picked = seqSet(range).map(n => uids[n - 1]);
        else if (String(range).includes(':')) {
          // 126:* came back empty, not even echoing UID 125 the way RFC 3501 reads n:*.
          const [lo, hi] = String(range).split(':');
          const top = Math.min(hi === '*' ? Infinity : Number(hi), indexedMax);
          picked = uids.filter(u => u >= Number(lo) && u <= top);
        } else picked = String(range).split(',').map(Number).filter(u => uids.includes(u));
        for (const uid of picked) yield { uid, seq: uids.indexOf(uid) + 1, flags: new Set() };
      })()),
    };
    const mgr = new ImapManager({ clients: new Set() });
    mgr.backfillMessages = vi.fn().mockResolvedValue();
    mgr.broadcast = vi.fn();
    return { mgr, client, upserts };
  }

  it('a sync takes in the message that UID FETCH n:* still leaves out', async () => {
    const { mgr, client, upserts } = arrange();
    const account = { id: 'acct-qq-seq', user_id: 'u1', imap_host: 'imap.qq.com', email_address: 'me@example.test', name: 'Me' };
    await mgr.syncMessages(account, client, 'INBOX', 20, false, true);
    expect(upserts).toEqual([126]);
  });

  it('a provider without newMailBySequence keeps UID FETCH n:*', async () => {
    const { mgr, client } = arrange();
    const account = { id: 'acct-163-seq', user_id: 'u1', imap_host: 'imap.163.com', email_address: 'me@example.test', name: 'Me' };
    await mgr.syncMessages(account, client, 'INBOX', 20, false, true);
    expect(client.search).not.toHaveBeenCalled();
    expect(client.fetch).toHaveBeenCalledWith('126:*', expect.anything(), { uid: true });
  });
});

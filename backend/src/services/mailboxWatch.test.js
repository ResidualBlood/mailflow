import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { startMailboxWatch } from './mailboxWatch.js';

const INTERVAL = 5000;
let server, client, deps, watch, logs;

const newClient = () => ({ close: vi.fn() });
const next = () => vi.advanceTimersByTimeAsync(INTERVAL);
const examined = () => deps.open.mock.calls.map(([, path]) => path);

beforeEach(() => {
  vi.useFakeTimers();
  logs = [vi.spyOn(console, 'warn').mockImplementation(() => {}), vi.spyOn(console, 'log').mockImplementation(() => {})];
  server = { INBOX: 10, Junk: 3 };
  deps = {
    label: 'a@example.test',
    intervalMs: INTERVAL,
    connect: vi.fn(async () => (client = newClient())),
    folders: vi.fn(async () => ['INBOX', 'Junk']),
    open: vi.fn(async (c, path) => ({ uidValidity: 1n, uidNext: server[path] })),
    paused: vi.fn(() => false),
    onNewMail: vi.fn(async () => true),
  };
  watch = startMailboxWatch(deps);
});
afterEach(() => { watch.stop(); logs.forEach(spy => spy.mockRestore()); vi.useRealTimers(); });

describe('new mail watch', () => {
  const firstLook = async () => {
    await next();
    deps.onNewMail.mockClear();
  };

  it('examines the folders in turn on one session, and reports each on the first look only', async () => {
    await next();
    await next();
    expect(deps.connect).toHaveBeenCalledTimes(1);
    expect(examined()).toEqual(['INBOX', 'Junk', 'INBOX', 'Junk']);
    // What arrived between the folder's last sync and the first look is the caller's to find.
    expect(deps.onNewMail.mock.calls).toEqual([['INBOX', { validity: '1', uidNext: 10 }], ['Junk', { validity: '1', uidNext: 3 }]]);
  });

  it('reports a folder whose UIDNEXT grew, once, and never hands its session over', async () => {
    await firstLook();
    server.Junk = 4;
    await next();
    await next();
    expect(deps.onNewMail.mock.calls).toEqual([['Junk', { validity: '1', uidNext: 4 }]]);
  });

  it('asks again while the mail cannot be taken', async () => {
    await firstLook();
    deps.onNewMail.mockResolvedValueOnce(false);
    server.INBOX = 11;
    await next();
    await next();
    await next();
    expect(deps.onNewMail).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the sync it asked for', () => deps.onNewMail.mockRejectedValueOnce(new Error('login failed'))],
    ['its own look', () => deps.open.mockRejectedValueOnce(new Error('socket closed'))],
    ['a limit on Junk', () => deps.open.mockImplementationOnce(deps.open.getMockImplementation())
      .mockRejectedValueOnce(Object.assign(new Error('Command failed'), { responseStatus: 'NO', serverResponseCode: 'OVERQUOTA' }))],
    ['a NOOP or FETCH refused without a code', () => deps.onNewMail.mockRejectedValueOnce(new Error('Command failed'))],
  ])('closes its session and waits a minute when %s fails', async (_, fail) => {
    await firstLook();
    const first = client;
    server.INBOX = 11;
    fail();
    await next();
    expect(first.close).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(deps.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.connect).toHaveBeenCalledTimes(2);
  });

  it('waits longer each time, up to five minutes, and starts over after a good round', async () => {
    deps.connect.mockRejectedValue(new Error('Too many simultaneous connections'));
    const after = async ms => {
      const calls = deps.connect.mock.calls.length;
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(deps.connect).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(deps.connect).toHaveBeenCalledTimes(calls + 1);
    };
    await next();
    for (const ms of [60_000, 120_000, 240_000, 300_000]) await after(ms);
    deps.connect.mockImplementation(async () => (client = newClient()));
    await after(300_000);
    deps.open.mockRejectedValueOnce(new Error('socket closed'));
    await next();
    await after(60_000);
  });

  it.each([['UIDNEXT', { uidValidity: 1n }], ['UIDVALIDITY', { uidNext: 5 }], ['mailbox', undefined]])('takes an EXAMINE without a %s for a failure', async (_, mailbox) => {
    deps.open.mockResolvedValue(mailbox);
    await next();
    await next();
    await next();
    expect(deps.onNewMail).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalled();
    expect(deps.open).toHaveBeenCalledTimes(1);
  });

  it('keeps counting failures while the sync it owes cannot run', async () => {
    await firstLook();
    server.INBOX = 11;
    deps.onNewMail.mockRejectedValueOnce(new Error('login failed')).mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('login failed'));
    await next();
    await vi.advanceTimersByTimeAsync(60_000);
    await next();
    expect(deps.onNewMail).toHaveBeenCalledTimes(3);
    const calls = deps.connect.mock.calls.length;
    await vi.advanceTimersByTimeAsync(119_999);
    expect(deps.connect).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.connect).toHaveBeenCalledTimes(calls + 1);
  });

  it('does not take the EXAMINE that stop() cut off for a failure', async () => {
    const warn = vi.spyOn(console, 'warn');
    deps.open.mockImplementation(async () => { watch.stop(); throw new Error('closed'); });
    await next();
    expect(warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['NONEXISTENT', 'TRYCREATE'])('keeps watching INBOX when the server says Junk is %s', async code => {
    const gone = Object.assign(new Error('Command failed'), { responseStatus: 'NO', serverResponseCode: code });
    deps.open.mockImplementation(async (c, path) => { if (path === 'Junk') throw gone; return { uidValidity: 1n, uidNext: server[path] }; });
    await firstLook();
    server.INBOX = 11;
    await next();
    expect(deps.onNewMail).toHaveBeenCalledTimes(1);
    expect(client.close).not.toHaveBeenCalled();
  });

  it('gives its session back while the provider is limiting the account', async () => {
    await next();
    const first = client;
    deps.paused.mockReturnValue(true);
    await next();
    expect(first.close).toHaveBeenCalled();
    await next();
    expect(deps.connect).toHaveBeenCalledTimes(1);
    deps.paused.mockReturnValue(false);
    await next();
    expect(deps.connect).toHaveBeenCalledTimes(2);
  });

  it('ends when the account is gone', async () => {
    deps.connect.mockResolvedValue(null);
    await next();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(deps.connect).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes its session and its timer when stopped, even mid-connect', async () => {
    let finish;
    deps.connect.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await next();
    watch.stop();
    const late = newClient();
    finish(late);
    await next();
    expect(late.close).toHaveBeenCalled();
    expect(deps.open).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

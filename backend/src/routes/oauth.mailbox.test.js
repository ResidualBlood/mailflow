import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  imapManager: { clearConnectCooldown: vi.fn(), connectAccount: vi.fn() },
  query: vi.fn(),
  withTransaction: vi.fn(),
  jwtVerify: vi.fn(),
  checkImapLogin: vi.fn(),
}));

vi.mock('../index.js', () => ({ imapManager: mocks.imapManager }));
vi.mock('../services/db.js', () => ({ query: mocks.query, withTransaction: mocks.withTransaction }));
vi.mock('../services/encryption.js', () => ({ encrypt: (v) => v, decrypt: (v) => v }));
vi.mock('jose', () => ({ createRemoteJWKSet: vi.fn(() => ({})), jwtVerify: mocks.jwtVerify }));
vi.mock('../services/microsoftBuiltinApp.js', () => ({ MAILFLOW_MS_CLIENT_ID: 'builtin-app-id' }));
vi.mock('../services/imapManager.js', async (importOriginal) => ({
  ...(await importOriginal()),
  checkImapLogin: mocks.checkImapLogin,
}));

import express from 'express';
import oauthRoutes from './oauth.js';

const realFetch = globalThis.fetch;
const ENV_KEYS = ['MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MS_TENANT_ID', 'MS_REDIRECT_URI', 'MS_BUILTIN_APP'];
// The tenant id Microsoft puts in tokens for personal Microsoft accounts.
const MSA_TID = '9188040d-6c67-4c5b-b112-36a304b66dad';

const QQ_ROW = { id: '99999999-9999-4999-8999-999999999999', user_id: 'user-1', email_address: '1174821150@qq.com', imap_host: 'imap.qq.com', oauth_provider: null };
const ALIAS_ROW = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', user_id: 'user-1', email_address: 'tao.second@outlook.com', auth_user: 'tao.second@outlook.com', imap_host: 'outlook.office365.com', oauth_provider: 'microsoft', oauth_client_id: 'builtin-app-id', oauth_tenant_id: 'consumers' };
const ROWS = [QQ_ROW, ALIAS_ROW];

let session;
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.session = session; next(); });
  app.use('/oauth', oauthRoutes);
  return app;
}

function answer(sql, params) {
  const byId = sql.match(/SELECT ([\w\s,*]+?) FROM email_accounts WHERE id = \$1 AND user_id = \$2/);
  if (byId) {
    const row = ROWS.find(r => r.id === params[0] && r.user_id === params[1]);
    if (!row) return { rows: [] };
    const cols = byId[1].split(',').map(c => c.trim());
    return { rows: [cols.includes('*') ? row : Object.fromEntries(cols.map(c => [c, row[c]]))] };
  }
  if (/FROM email_accounts WHERE user_id = \$1 AND email_address = \$2/.test(sql)) {
    return { rows: ROWS.filter(r => r.user_id === params[0] && r.email_address === params[1]) };
  }
  return null;
}

// A personal Microsoft account whose sign-in name is not an Outlook address (1174821150@qq.com)
// has an Outlook mailbox under another address (taoluyun23@outlook.com). The sign-in names the
// mailbox to connect; Outlook accepting a login to it with this account's token is the proof it
// is this account's.
describe('connecting a Microsoft mailbox whose address is not the account\'s sign-in name', () => {
  let server;
  let base;
  let statements;
  let claims;
  const saved = {};

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    await new Promise(resolve => { server = buildApp().listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    session = { userId: 'user-1', save: (cb) => cb() };
    statements = [];
    claims = { email: '1174821150@qq.com', preferred_username: '1174821150@qq.com', name: 'Tao', tid: MSA_TID };
    mocks.query.mockReset().mockImplementation(async (sql, params) => answer(sql, params) || { rows: [] });
    const client = {
      query: vi.fn(async (sql, params) => {
        statements.push([sql, params]);
        if (/INSERT INTO email_accounts/.test(sql)) return { rows: [{ id: 'new-1' }] };
        if (/^SELECT \* FROM email_accounts WHERE id = \$1$/.test(sql)) {
          return { rows: [ROWS.find(r => r.id === params[0]) || { id: params[0], email_address: statements.find(([s]) => /INSERT/.test(s))?.[1][2] }] };
        }
        return answer(sql, params) || { rows: [] };
      }),
    };
    mocks.withTransaction.mockReset().mockImplementation(fn => fn(client));
    mocks.jwtVerify.mockReset().mockImplementation(async () => ({ payload: claims }));
    mocks.imapManager.connectAccount.mockReset().mockResolvedValue(true);
    mocks.imapManager.clearConnectCooldown.mockReset();
    mocks.checkImapLogin.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/devicecode')) {
        return { ok: true, json: async () => ({ device_code: 'dc', user_code: 'K7QWZP2M', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 }) };
      }
      return { ok: true, json: async () => ({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, id_token: 'idt' }) };
    }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const writes = () => statements.filter(([sql]) => /UPDATE email_accounts|INSERT INTO email_accounts/.test(sql));
  const startDevice = (body) => realFetch(`${base}/oauth/microsoft/device`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const poll = async () => (await realFetch(`${base}/oauth/microsoft/device/poll`)).json();

  it('adds the named Outlook mailbox, not the QQ account that shares the sign-in name', async () => {
    expect((await startDevice({ kind: 'personal', mailbox: ' taoluyun23@outlook.com ' })).status).toBe(200);
    expect(await poll()).toEqual({ status: 'checking', accountId: 'new-1', email: 'taoluyun23@outlook.com' });

    // Outlook was asked to log in to the named mailbox with this sign-in's token, before anything was stored.
    expect(mocks.checkImapLogin).toHaveBeenCalledTimes(1);
    expect(mocks.checkImapLogin.mock.calls[0][0]).toMatchObject({
      email_address: 'taoluyun23@outlook.com', auth_user: 'taoluyun23@outlook.com',
      imap_host: 'outlook.office365.com', imap_port: 993, imap_tls: true,
      oauth_provider: 'microsoft', oauth_access_token: 'at',
    });
    // One new account under the Outlook address, logging in with it; the QQ account is untouched.
    const [[sql, params], ...rest] = writes();
    expect(rest).toEqual([]);
    expect(sql).toMatch(/INSERT INTO email_accounts/);
    expect(params[2]).toBe('taoluyun23@outlook.com');
    expect(sql).toMatch(/auth_user,[\s\S]*VALUES[\s\S]*'smtp.office365.com', 587, 'STARTTLS',\s*\$3,/);
    expect(statements.some(([, p]) => p?.includes(QQ_ROW.id))).toBe(false);
    // Logged with the address redacted as elsewhere.
    expect(console.log.mock.calls.flat().join('\n')).toContain('t***@outlook.com');
  });

  it('without a mailbox, says what the account\'s address is and asks for the Outlook one', async () => {
    await startDevice({ kind: 'personal' });
    const res = await poll();
    expect(res).toEqual({
      status: 'mailbox_needed', signedInAs: '1174821150@qq.com',
      error: 'This Microsoft account\'s main address is 1174821150@qq.com. Enter the Outlook address you want to connect.',
    });
    expect(res.error).not.toMatch(/non-Microsoft/);
    expect(writes()).toEqual([]);
    expect(mocks.checkImapLogin).not.toHaveBeenCalled();
    expect(mocks.imapManager.connectAccount).not.toHaveBeenCalled();
  });

  it('refuses an address Outlook does not let this account log in to, and stores nothing', async () => {
    mocks.checkImapLogin.mockRejectedValue(new Error('AUTHENTICATE failed.'));
    await startDevice({ kind: 'personal', mailbox: 'someone.else@outlook.com' });
    expect(await poll()).toEqual({
      status: 'error',
      error: 'Could not log in to someone.else@outlook.com with this Microsoft account: the address does not belong to it, or IMAP login with it failed.',
    });
    // Only the named address is tried: a login as the account's own sign-in name would succeed
    // and prove nothing about the address.
    expect(mocks.checkImapLogin).toHaveBeenCalledTimes(1);
    expect(mocks.checkImapLogin.mock.calls[0][0].auth_user).toBe('someone.else@outlook.com');
    expect(writes()).toEqual([]);
    expect(mocks.imapManager.connectAccount).not.toHaveBeenCalled();
  });

  it('accepts a mailbox Outlook authenticated even though IMAP is turned off for it', async () => {
    // Outlook says this after a successful XOAUTH2 login; the account then shows how to turn IMAP on.
    mocks.checkImapLogin.mockRejectedValue(new Error('User is authenticated but not connected.'));
    await startDevice({ kind: 'personal', mailbox: 'taoluyun23@outlook.com' });
    expect((await poll()).status).toBe('checking');
    expect(writes()).toHaveLength(1);
  });

  it('with no mailbox named, an account signed in as an Outlook address connects as before', async () => {
    claims = { email: 'new.person@outlook.com', preferred_username: 'new.person@outlook.com', tid: MSA_TID };
    await startDevice({ kind: 'personal' });
    expect(await poll()).toEqual({ status: 'checking', accountId: 'new-1', email: 'new.person@outlook.com' });
    expect(mocks.checkImapLogin).not.toHaveBeenCalled();
    expect(writes()[0][1][2]).toBe('new.person@outlook.com');
  });

  it('a mailbox equal to the sign-in name, in other case, needs no extra login', async () => {
    claims = { email: 'new.person@outlook.com', tid: MSA_TID };
    await startDevice({ kind: 'personal', mailbox: 'New.Person@Outlook.com' });
    expect((await poll()).status).toBe('checking');
    expect(mocks.checkImapLogin).not.toHaveBeenCalled();
    expect(writes()[0][1][2]).toBe('new.person@outlook.com');
  });

  it('a work account on its own domain is not asked for a mailbox', async () => {
    process.env.MS_CLIENT_ID = 'own-app-id';
    process.env.MS_TENANT_ID = 'organizations';
    claims = { email: 'j.smith@contoso.example', tid: '72f988bf-86f1-41af-91ab-2d7cd011db47' };
    expect((await startDevice({ kind: 'work' })).status).toBe(200);
    expect((await poll()).status).toBe('checking');
    expect(mocks.checkImapLogin).not.toHaveBeenCalled();
  });

  it('signing in again for such a mailbox logs in to the address it was connected with', async () => {
    await startDevice({ accountId: ALIAS_ROW.id });
    expect(await poll()).toEqual({ status: 'checking', accountId: ALIAS_ROW.id, email: 'tao.second@outlook.com' });
    expect(mocks.checkImapLogin.mock.calls[0][0].auth_user).toBe('tao.second@outlook.com');
    const [[sql, params]] = writes();
    expect(sql).toMatch(/^\s*UPDATE email_accounts SET/);
    expect(params[5]).toBe(ALIAS_ROW.id);
  });

  it.each([['not an address', 'taoluyun23'], ['not a string', 42]])('refuses a mailbox that is %s', async (_l, mailbox) => {
    const res = await startDevice({ kind: 'personal', mailbox });
    expect(res.status).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

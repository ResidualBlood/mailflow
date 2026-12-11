import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({ imapManager: { deleteFolder: vi.fn(), broadcast: vi.fn() } }));

import express from 'express';
import mailRoutes from './mail.js';
import { query } from '../services/db.js';
import { imapManager } from '../index.js';

const ACCOUNT_ID = 'd4d4d4d4-4444-4444-8444-d4d4d4d4d4d4';
const ACCOUNT = { id: ACCOUNT_ID, user_id: 'user-1', imap_host: 'imap.qq.com' };

describe('POST /api/mail/folders/delete', () => {
  let server, base;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/mail', mailRoutes);
    await new Promise(r => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise(r => server.close(r)); });
  beforeEach(() => {
    query.mockReset();
    imapManager.deleteFolder.mockReset().mockResolvedValue(undefined);
    query.mockImplementation(async sql => ({
      rows: sql.includes('FROM email_accounts WHERE id = $1 AND user_id = $2') ? [ACCOUNT] : [], rowCount: 0,
    }));
  });

  const remove = path => fetch(`${base}/api/mail/folders/delete`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: ACCOUNT_ID, path }),
  });

  // Deleting a selected mailbox makes the library CLOSE it first, which expunges it.
  it.each(['INBOX', 'inbox', 'Inbox'])('refuses %s before it reaches the server or the cache', async path => {
    const res = await remove(path);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'INBOX cannot be deleted' });
    expect(imapManager.deleteFolder).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([sql]) => sql.startsWith('DELETE'))).toBe(false);
  });

  it('still deletes any other folder', async () => {
    const res = await remove('INBOX/Old');
    expect(res.status).toBe(200);
    expect(imapManager.deleteFolder).toHaveBeenCalledWith(ACCOUNT, 'INBOX/Old');
  });
});

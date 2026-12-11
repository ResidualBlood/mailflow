import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trashDeleteRefusalBody } from './trashDeleteRefusal.js';

const t = key => `t:${key}`;

test('a refused single delete says to empty Trash in the web mail', () => {
  const err = Object.assign(new Error('refused'), { status: 409, code: 'trash_delete_unsupported' });
  assert.equal(trashDeleteRefusalBody(t, { err }), 't:messageList.deleted.trashUnsupported');
});

test('a bulk delete that left ids in such a Trash says so too', () => {
  assert.equal(trashDeleteRefusalBody(t, { result: { ok: true, deleted: [], trashDeleteUnsupported: ['id-1'] } }),
    't:messageList.deleted.trashUnsupported');
});

test('any other failure keeps the generic message', () => {
  assert.equal(trashDeleteRefusalBody(t, { err: Object.assign(new Error('x'), { status: 500 }) }), null);
  assert.equal(trashDeleteRefusalBody(t, { result: { ok: true, deleted: [] } }), null);
  assert.equal(trashDeleteRefusalBody(t), null);
});

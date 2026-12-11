import { describe, it, expect, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({ requireAuth: vi.fn() }));

import { query } from '../services/db.js';
import {
  normalizeActions,
  notifyDestinationError,
  validateActions,
  validateConditions,
} from './rules.js';

describe('validateConditions', () => {
  it('returns null for a well-formed condition', () => {
    expect(validateConditions([{ field: 'subject', operator: 'contains', value: 'invoice' }])).toBeNull();
  });

  it('returns null for has_attachment which has no value', () => {
    expect(validateConditions([{ field: 'has_attachment', operator: 'equals', value: '' }])).toBeNull();
  });

  it('returns an error when a string-match condition has a blank value', () => {
    expect(validateConditions([{ field: 'from', operator: 'contains', value: '' }])).toBeTruthy();
    expect(validateConditions([{ field: 'subject', operator: 'contains', value: '   ' }])).toBeTruthy();
    expect(validateConditions([{ field: 'body', operator: 'contains', value: '' }])).toBeTruthy();
  });

  it('returns an error for a null condition entry', () => {
    expect(validateConditions([null])).toBeTruthy();
  });

  it('returns an error when field is not a string', () => {
    expect(validateConditions([{ field: 42, operator: 'contains', value: 'x' }])).toBeTruthy();
  });

  it('returns null for an empty conditions array', () => {
    expect(validateConditions([])).toBeNull();
  });

  it('returns null for a read_status condition with value "read"', () => {
    expect(validateConditions([{ field: 'read_status', value: 'read' }])).toBeNull();
  });

  it('returns null for a read_status condition with value "unread"', () => {
    expect(validateConditions([{ field: 'read_status', value: 'unread' }])).toBeNull();
  });

  it('returns an error for a read_status condition with a missing or invalid value', () => {
    expect(validateConditions([{ field: 'read_status' }])).toBeTruthy();
    expect(validateConditions([{ field: 'read_status', value: '' }])).toBeTruthy();
    expect(validateConditions([{ field: 'read_status', value: 'maybe' }])).toBeTruthy();
  });
});

describe('normalizeActions', () => {
  it('returns actions unchanged when there are no destination actions', () => {
    const actions = [{ type: 'mark_read', value: '' }, { type: 'star', value: '' }];
    expect(normalizeActions(actions)).toEqual(actions);
  });

  it('returns actions unchanged when there is exactly one destination action', () => {
    const actions = [{ type: 'mark_read', value: '' }, { type: 'move', value: 'INBOX/Work' }];
    expect(normalizeActions(actions)).toEqual(actions);
  });

  it('keeps only the first destination action when move and archive are both present', () => {
    const actions = [{ type: 'move', value: 'INBOX/Work' }, { type: 'archive', value: '' }];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 'INBOX/Work' }]);
  });

  it('keeps only the first destination action when archive and delete are both present', () => {
    const actions = [{ type: 'archive', value: '' }, { type: 'delete', value: '' }];
    expect(normalizeActions(actions)).toEqual([{ type: 'archive', value: '' }]);
  });

  it('keeps only the first destination action when all three are present', () => {
    const actions = [
      { type: 'move', value: 'INBOX/Work' },
      { type: 'archive', value: '' },
      { type: 'delete', value: '' },
    ];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 'INBOX/Work' }]);
  });

  it('preserves non-destination actions that appear after the first destination action', () => {
    const actions = [
      { type: 'mark_read', value: '' },
      { type: 'move', value: 'INBOX/Work' },
      { type: 'star', value: '' },
      { type: 'archive', value: '' },
    ];
    expect(normalizeActions(actions)).toEqual([
      { type: 'mark_read', value: '' },
      { type: 'move', value: 'INBOX/Work' },
      { type: 'star', value: '' },
    ]);
  });

  it('returns an empty array for an empty input', () => {
    expect(normalizeActions([])).toEqual([]);
  });

  it('trims whitespace from move destination values', () => {
    const actions = [{ type: 'move', value: '  INBOX/Work  ' }];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 'INBOX/Work' }]);
  });

  it('does not modify non-move action values', () => {
    const actions = [{ type: 'mark_read', value: '  ' }, { type: 'star', value: '' }];
    expect(normalizeActions(actions)).toEqual(actions);
  });

  it('drops null entries without throwing', () => {
    const actions = [null, { type: 'move', value: 'INBOX/Work' }];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 'INBOX/Work' }]);
  });

  it('drops entries with a non-string type without throwing', () => {
    const actions = [{ type: 42 }, { type: 'move', value: 'INBOX/Work' }];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 'INBOX/Work' }]);
  });

  it('handles a non-string move value without throwing', () => {
    const actions = [{ type: 'move', value: 123 }];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 123 }]);
  });
});

describe('forward actions', () => {
  it('trims one valid forwarding recipient', () => {
    expect(normalizeActions([
      { type: 'forward', value: '  recipient@example.com  ' },
    ])).toEqual([
      { type: 'forward', value: 'recipient@example.com' },
    ]);
    expect(validateActions(normalizeActions([
      { type: 'forward', value: 'recipient@example.com' },
    ]))).toBeNull();
  });

  it.each([
    '',
    'not-an-address',
    'first@example.com,second@example.com',
    'recipient@example.com\r\nBcc: hidden@example.com',
  ])('rejects invalid forward recipient %j', value => {
    expect(validateActions([{ type: 'forward', value }]))
      .toBe('Forward action requires one valid email address');
  });

  it('keeps only the first forward action from a direct API payload', () => {
    expect(normalizeActions([
      { type: 'forward', value: 'first@example.com' },
      { type: 'forward', value: 'second@example.com' },
    ])).toEqual([
      { type: 'forward', value: 'first@example.com' },
    ]);
  });
});

describe('set_category actions (#489)', () => {
  it('requires one of the five categories', () => {
    expect(validateActions([{ type: 'set_category', value: 'automated' }])).toBeNull();
    expect(validateActions([{ type: 'set_category', value: 'primary' }])).toBeNull();
    expect(validateActions([{ type: 'set_category', value: '' }])).toMatch(/category/);
    expect(validateActions([{ type: 'set_category', value: 'spam' }])).toMatch(/category/);
    expect(validateActions([{ type: 'set_category' }])).toMatch(/category/);
  });

  it('keeps only the first set_category in a rule', () => {
    expect(normalizeActions([
      { type: 'set_category', value: 'social' },
      { type: 'mark_read', value: '' },
      { type: 'set_category', value: 'promotion' },
    ])).toEqual([{ type: 'set_category', value: 'social' }, { type: 'mark_read', value: '' }]);
  });
});

describe('apply_label actions (D#751)', () => {
  it('needs a usable label name, and is allowed in an all-account rule', () => {
    expect(validateActions([{ type: 'apply_label', value: 'Receipt' }])).toBeNull();
    expect(validateActions([{ type: 'apply_label', value: 'Receipts/2026' }])).toBeNull();
    expect(validateActions([{ type: 'apply_label', value: '' }])).toBe('Apply label needs a label name');
    expect(validateActions([{ type: 'apply_label' }])).toBe('Apply label needs a label name');
    expect(validateActions([{ type: 'apply_label', value: 'INBOX' }])).toBe('A label cannot be named INBOX');
    expect(validateActions([{ type: 'apply_label', value: 'a%b' }])).toMatch(/cannot contain/);
  });

  it('keeps one label per rule, trimmed, beside the other actions', () => {
    expect(normalizeActions([
      { type: 'apply_label', value: '  Receipt ' },
      { type: 'archive', value: '' },
      { type: 'apply_label', value: 'Other' },
    ])).toEqual([{ type: 'apply_label', value: 'Receipt' }, { type: 'archive', value: '' }]);
  });
});

describe('notify actions with Telegram settings', () => {
  const DEST = '6f1c1a2e-3b4d-4c5e-8f90-123456789abc';

  it('stores the destination id in lower case', () => {
    expect(normalizeActions([{ type: 'notify', destinationId: DEST.toUpperCase() }])).toEqual([{ type: 'notify', destinationId: DEST }]);
  });

  it('keeps the given settings, trimmed, and drops blank ones and the global default', () => {
    expect(normalizeActions([{ type: 'notify', value: '', destinationId: ` ${DEST} `, ai: 'off', aiActionId: 'act-1', label: ' VIP ' }]))
      .toEqual([{ type: 'notify', destinationId: DEST, ai: 'off', aiActionId: 'act-1', label: 'VIP' }]);
    expect(normalizeActions([{ type: 'notify', value: '', destinationId: '', ai: 'global', aiActionId: '', label: '  ' }]))
      .toEqual([{ type: 'notify' }]);
  });

  it('accepts a plain notify and well-formed settings', () => {
    expect(validateActions(normalizeActions([{ type: 'notify', value: '' }]))).toBeNull();
    expect(validateActions([{ type: 'notify', destinationId: DEST, ai: 'on', aiActionId: 'act-1', label: 'Research' }])).toBeNull();
  });

  it('rejects malformed settings', () => {
    for (const bad of [
      { destinationId: 'not-a-uuid' }, { destinationId: 42 }, { ai: 'sometimes' }, { aiActionId: 'x'.repeat(65) },
      { aiActionId: 7 }, { label: 'x'.repeat(61) }, { label: 'two\nlines' },
    ]) {
      expect(validateActions([{ type: 'notify', ...bad }]), JSON.stringify(bad)).toBeTruthy();
    }
  });

  it('only allows the user\'s own destinations', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    expect(await notifyDestinationError('u1', [{ type: 'notify', destinationId: DEST }])).toBe('Notify action Telegram destination not found');
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('user_id = $1'), ['u1', [DEST]]);
    query.mockResolvedValueOnce({ rows: [{ id: DEST }] });
    expect(await notifyDestinationError('u1', [{ type: 'notify', destinationId: DEST }])).toBeNull();
    query.mockClear();
    expect(await notifyDestinationError('u1', [{ type: 'notify' }, { type: 'star' }])).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
});

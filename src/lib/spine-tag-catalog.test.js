/**
 * Spine tag catalog mapping — board_get's board.tags → the board's tag-catalog
 * shape ({ id, name, color }, the shape the local store keeps). Pure module, no
 * SDK import, so this file loads without node_modules.
 *
 * Run:  node --test src/lib/spine-tag-catalog.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toBoardTags, defaultTagColor, isTierTag, TAG_COLOR_KEYS } from './spine-tag-catalog.js';

test('missing or malformed tags field → empty catalog, never a throw', () => {
  for (const raw of [undefined, null, 'needs-erick', 42, true, {}, { id: 'needs-erick' }]) {
    assert.deepEqual(toBoardTags(raw), [], `raw=${JSON.stringify(raw)}`);
  }
  assert.deepEqual(toBoardTags([]), []);
});

test('spec-shaped entries map to { id, name: id, color } in server order', () => {
  const out = toBoardTags([
    { id: 'chat-ops', name: 'chat-ops', color: '' },
    { id: 'needs-erick', name: 'needs-erick', color: '' },
  ]);
  assert.deepEqual(out.map((t) => t.id), ['chat-ops', 'needs-erick']);
  for (const t of out) {
    assert.deepEqual(Object.keys(t).sort(), ['color', 'id', 'name']);
    assert.equal(t.name, t.id, 'label is the tag id');
    assert.ok(TAG_COLOR_KEYS.includes(t.color), `color ${t.color} is a palette key`);
  }
});

test('label is the id even when the server sends a different name', () => {
  const [t] = toBoardTags([{ id: 'needs-erick', name: 'Needs Erick' }]);
  assert.equal(t.name, 'needs-erick');
});

test('bare string entries are accepted too', () => {
  assert.deepEqual(toBoardTags(['needs-erick']), [{ id: 'needs-erick', name: 'needs-erick', color: defaultTagColor('needs-erick') }]);
});

test('tier:N tags are left out of the catalog; tier-like free-form ids are kept', () => {
  const out = toBoardTags([
    { id: 'needs-erick' }, { id: 'tier:1' }, { id: 'tier:2' }, { id: 'tier:3' }, { id: 'tier:4' }, 'tier:12', { id: 'tier-1' },
  ]);
  assert.deepEqual(out.map((t) => t.id), ['needs-erick', 'tier-1']);
  assert.equal(isTierTag('tier:4'), true);
  assert.equal(isTierTag('tier:0'), false);
  assert.equal(isTierTag('tier-4'), false);
  assert.equal(isTierTag(null), false);
});

test('a board.tags of only tier tags yields an empty catalog', () => {
  assert.deepEqual(toBoardTags([{ id: 'tier:1' }, { id: 'tier:2' }, { id: 'tier:3' }, { id: 'tier:4' }]), []);
});

test('entries without a non-empty string id are skipped; duplicates keep the first', () => {
  const out = toBoardTags([
    null, undefined, 7, '', {}, { id: '' }, { id: 5 }, { name: 'x' }, ['a'],
    { id: 'a', color: 'green' }, { id: 'a', color: 'red' }, 'a', 'b',
  ]);
  assert.deepEqual(out, [
    { id: 'a', name: 'a', color: 'green' },
    { id: 'b', name: 'b', color: defaultTagColor('b') },
  ]);
});

test('server color is kept only when it is a palette key; otherwise a deterministic default', () => {
  assert.equal(toBoardTags([{ id: 'x', color: 'purple' }])[0].color, 'purple');
  for (const bad of ['#ff0000', 'Purple', '', null, undefined, 3]) {
    assert.equal(toBoardTags([{ id: 'x', color: bad }])[0].color, defaultTagColor('x'), `color=${String(bad)}`);
  }
});

test('default color is deterministic and always a palette key', () => {
  const ids = ['needs-erick', 'chat-ops', 'chat-general', 'a', 'z9', 'x'.repeat(64)];
  for (const id of ids) {
    const c = defaultTagColor(id);
    assert.ok(TAG_COLOR_KEYS.includes(c), `${id} → ${c}`);
    assert.equal(defaultTagColor(id), c, 'same id → same color');
  }
  // Two calls over the same raw list give identical catalogs (poll-to-poll stable).
  const raw = ids.map((id) => ({ id }));
  assert.deepEqual(toBoardTags(raw), toBoardTags(raw));
  // Not degenerate: a spread of ids does not collapse onto one color.
  const spread = new Set(Array.from({ length: 40 }, (_, i) => defaultTagColor(`tag-${i}`)));
  assert.ok(spread.size > 3, `expected several colors, got ${[...spread].join(',')}`);
});

test('does not mutate the input', () => {
  const raw = [{ id: 'needs-erick', name: 'Needs', color: '#123' }, { id: 'tier:2' }];
  const snap = JSON.parse(JSON.stringify(raw));
  toBoardTags(raw);
  assert.deepEqual(raw, snap);
});

/**
 * The local-edit wrapper against the real card store (KBT-TS1-S2, KBT-TS1-S3): an edit is
 * reported exactly when the store's contents changed, in the same synchronous turn.
 *
 * Run:  node --test src/lib/local-edit.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createStore } from './card-store.js';
import { trackLocalEdits } from './local-edit.js';

function setup() {
  const data = new Map();
  const disk = { full: false };
  const store = createStore({
    storage: {
      getItem: (k) => (data.has(k) ? data.get(k) : null),
      setItem: (k, v) => { if (disk.full) throw new Error('quota'); data.set(k, v); },
      removeItem: (k) => data.delete(k),
    },
  });
  store.load();
  store.tagCreate({ id: 'tag-a', name: 'a', color: 'blue' });
  const card = store.create({ title: 'T', column_id: 'todo' });
  const seen = { reports: 0 };
  const localWrite = trackLocalEdits(() => store.snapshot(), () => { seen.reports += 1; });
  return { store, card, disk, seen, localWrite };
}

test('KBT-TS1-S3: a real change is reported once, before the handler returns to its caller; arguments and result pass through', () => {
  const { store, card, seen, localWrite } = setup();
  const rename = localWrite((id, title) => store.update(id, { title }, { force: true }).title);
  assert.equal(rename(card.id, 'New'), 'New');
  assert.equal(seen.reports, 1);
});

test('KBT-TS1-S3: actions that change nothing are not reported (unchanged save, empty title, missing card, deleted card)', () => {
  const { store, card, seen, localWrite } = setup();
  const save = localWrite((task) => {
    if (!task.title.trim()) return;
    const cur = store.get(task.id);
    if (!cur || cur.deleted_at) return;
    if (task.title !== cur.title) store.update(task.id, { title: task.title }, { expected_version: cur.version });
  });
  save({ id: card.id, title: 'T' });
  assert.equal(seen.reports, 0, 'unchanged save');
  save({ id: card.id, title: '  ' });
  assert.equal(seen.reports, 0, 'empty title');
  save({ id: 'missing', title: 'X' });
  assert.equal(seen.reports, 0, 'missing card');
  store.delete(card.id, { force: true });
  save({ id: card.id, title: 'X' });
  assert.equal(seen.reports, 0, 'deleted card');

  const badWrite = localWrite((id) => store.update(id, { title: 'X' }, { force: true }));
  assert.throws(() => badWrite('missing'), { code: 'not_found' });
  assert.throws(() => badWrite(card.id), { code: 'conflict' });
  assert.equal(seen.reports, 0, 'a write the store refused');
});

test('KBT-TS1-S3: a two-part save whose second part throws is reported, and the error still reaches the caller', () => {
  const { store, card, seen, localWrite } = setup();
  const save = localWrite(() => {
    store.update(card.id, { title: 'New' }, { expected_version: card.version });
    store.move(card.id, { column_id: 'done' }, { expected_version: card.version }); // now stale
  });
  assert.throws(save, { code: 'conflict' });
  assert.equal(store.get(card.id).title, 'New', 'the first part stands');
  assert.equal(store.get(card.id).column_id, 'todo', 'the second did not happen');
  assert.equal(seen.reports, 1);
});

test('KBT-TS1-S3: where the snapshot reference and the contents disagree, the contents decide', () => {
  const { store, disk, seen, localWrite } = setup();
  const tag = store.getSnapshot().tags[0];
  let ref = store.getSnapshot();
  localWrite(() => store.tagUpdate(tag.id, { color: tag.color }))();
  assert.notEqual(store.getSnapshot(), ref, 'writing the same colour makes a new snapshot');
  assert.equal(seen.reports, 0, 'but changes nothing');

  ref = store.getSnapshot();
  disk.full = true;
  assert.throws(localWrite(() => store.tagUpdate(tag.id, { name: 'renamed' })), /quota/);
  assert.equal(store.getSnapshot(), ref, 'a failed save makes no new snapshot');
  assert.equal(store.snapshot().tags[0].name, 'renamed', 'but the change is in memory, and the next save writes it');
  assert.equal(seen.reports, 1);
});

test('KBT-TS1-S3: a change that arrives from Drive sync is not reported, and does not make the next action count', () => {
  const { store, card, seen, localWrite } = setup();
  const noop = localWrite(() => {});
  noop();
  const incoming = store.snapshot();
  incoming.cards[0].title = 'From Drive';
  store.hydrate(incoming);
  assert.equal(store.get(card.id).title, 'From Drive');
  noop();
  assert.equal(seen.reports, 0);
});

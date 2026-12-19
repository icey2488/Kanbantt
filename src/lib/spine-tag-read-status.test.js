/**
 * spine-tag-read-status.js — validation of board_get's optional tag-catalog keys
 * and the notice/marker data the MCP board renders from them (owner condition
 * 2026-12-18: show WHICH cards were skipped, not just a flag).
 *
 * Pure module, no SDK: Run  node --test src/lib/spine-tag-read-status.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readTagCatalogKeys,
  withTagCatalogKeys,
  tagsNotReadIds,
  tagCatalogNotice,
  moreLabel,
  unidentifiedLabel,
  NOTICE_LIST_CAP,
} from './spine-tag-read-status.js';

const U1 = { rowid: 7, id_repr: "'bad id'", data_id_repr: "'c-9'" };
const U2 = { rowid: 12, id_repr: 'None', data_id_repr: null };

/* ---------------- readTagCatalogKeys: each key absent / present / wrong type ---------------- */

test('normal response (no keys) → {}', () => {
  assert.deepEqual(readTagCatalogKeys({ board: {}, kanbantt_schema_version: 1 }), {});
});

test('non-object input → {} (never throws)', () => {
  for (const v of [undefined, null, 0, 'x', true]) assert.deepEqual(readTagCatalogKeys(v), {});
});

test('flag only → { tag_catalog_incomplete: true }', () => {
  assert.deepEqual(readTagCatalogKeys({ tag_catalog_incomplete: true }), { tag_catalog_incomplete: true });
});

test('flag wrong type → absent', () => {
  for (const v of ['true', 1, false, null, {}, []]) {
    assert.deepEqual(readTagCatalogKeys({ tag_catalog_incomplete: v }), {}, `value ${JSON.stringify(v)}`);
  }
});

test('tag_read_skipped present → kept in server order', () => {
  const out = readTagCatalogKeys({ tag_catalog_incomplete: true, tag_read_skipped: ['a1', 'b2', 'c3'] });
  assert.deepEqual(out, { tag_catalog_incomplete: true, tag_read_skipped: ['a1', 'b2', 'c3'] });
});

test('tag_read_skipped ids are kept exactly as sent (no trimming or case change)', () => {
  const out = readTagCatalogKeys({ tag_read_skipped: [' A b ', 'X'] });
  assert.deepEqual(out.tag_read_skipped, [' A b ', 'X']);
});

test('tag_read_skipped wrong type → absent', () => {
  for (const v of ['a1', 5, null, { 0: 'a1' }, true]) {
    assert.deepEqual(readTagCatalogKeys({ tag_read_skipped: v }), {}, `value ${JSON.stringify(v)}`);
  }
});

test('tag_read_skipped drops non-string/empty/duplicate entries; all-bad or empty list → absent', () => {
  assert.deepEqual(readTagCatalogKeys({ tag_read_skipped: ['a1', 3, '', null, 'a1', { id: 'x' }, 'b2'] }).tag_read_skipped, ['a1', 'b2']);
  assert.deepEqual(readTagCatalogKeys({ tag_read_skipped: [1, null, ''] }), {});
  assert.deepEqual(readTagCatalogKeys({ tag_read_skipped: [] }), {});
});

test('tag_read_skipped_unidentified present → entries kept (only the three fields)', () => {
  const out = readTagCatalogKeys({ tag_read_skipped_unidentified: [{ ...U1, extra: 'drop me' }, U2] });
  assert.deepEqual(out, { tag_read_skipped_unidentified: [U1, U2] });
});

test('tag_read_skipped_unidentified wrong type → absent', () => {
  for (const v of ['x', 1, null, { rowid: 1, id_repr: 'a' }, true]) {
    assert.deepEqual(readTagCatalogKeys({ tag_read_skipped_unidentified: v }), {}, `value ${JSON.stringify(v)}`);
  }
});

test('tag_read_skipped_unidentified drops malformed entries; data_id_repr of a wrong type → null', () => {
  const out = readTagCatalogKeys({
    tag_read_skipped_unidentified: [
      null, 'str', [1],
      { rowid: '7', id_repr: 'a' },      // rowid not a number
      { rowid: 1.5, id_repr: 'a' },      // rowid not an integer
      { rowid: 2, id_repr: 42 },         // id_repr not a string
      { rowid: 3, id_repr: 'ok', data_id_repr: 9 },   // data_id_repr wrong type → null
      { rowid: 4, id_repr: 'ok2' },                    // data_id_repr missing → null
    ],
  });
  assert.deepEqual(out.tag_read_skipped_unidentified, [
    { rowid: 3, id_repr: 'ok', data_id_repr: null },
    { rowid: 4, id_repr: 'ok2', data_id_repr: null },
  ]);
  assert.deepEqual(readTagCatalogKeys({ tag_read_skipped_unidentified: [null, { rowid: 'x' }] }), {});
});

test('both lists present → both kept', () => {
  const out = readTagCatalogKeys({ tag_catalog_incomplete: true, tag_read_skipped: ['a1'], tag_read_skipped_unidentified: [U1] });
  assert.deepEqual(out, { tag_catalog_incomplete: true, tag_read_skipped: ['a1'], tag_read_skipped_unidentified: [U1] });
});

test('validation is idempotent (validating a validated object gives the same keys)', () => {
  const once = readTagCatalogKeys({ tag_catalog_incomplete: true, tag_read_skipped: ['a1', 2], tag_read_skipped_unidentified: [U1, null] });
  assert.deepEqual(readTagCatalogKeys(once), once);
});

/* ---------------- withTagCatalogKeys: the provider seam ---------------- */

test('withTagCatalogKeys: a normal response is returned as the SAME object', () => {
  const out = { board: { columns: [] }, kanbantt_schema_version: 1 };
  assert.equal(withTagCatalogKeys(out), out);
});

test('withTagCatalogKeys: valid keys kept, invalid keys removed, other keys untouched', () => {
  const out = withTagCatalogKeys({
    board: { tags: [] }, kanbantt_schema_version: 1,
    tag_catalog_incomplete: 'yes', tag_read_skipped: ['a1'], tag_read_skipped_unidentified: 'nope',
  });
  assert.deepEqual(out, { board: { tags: [] }, kanbantt_schema_version: 1, tag_read_skipped: ['a1'] });
});

test('withTagCatalogKeys: non-object passes through', () => {
  assert.equal(withTagCatalogKeys(null), null);
  assert.equal(withTagCatalogKeys(undefined), undefined);
});

/* ---------------- tagsNotReadIds: the card-marker set ---------------- */

test('tagsNotReadIds → Set of skipped ids; empty for a complete or bad model', () => {
  assert.deepEqual([...tagsNotReadIds({ tag_read_skipped: ['a1', 'b2'] })], ['a1', 'b2']);
  assert.equal(tagsNotReadIds({}).size, 0);
  assert.equal(tagsNotReadIds(null).size, 0);
  assert.equal(tagsNotReadIds({ tag_read_skipped: 'a1' }).size, 0);
});

/* ---------------- tagCatalogNotice: what the board shows ---------------- */

test('complete catalog → no notice', () => {
  assert.equal(tagCatalogNotice({ cards: [] }, []), null);
  assert.equal(tagCatalogNotice(null, []), null);
  assert.equal(tagCatalogNotice({ tag_catalog_incomplete: false }, []), null);
});

test('2a: skipped list → count, ids split into on-board (marked) and not-on-board', () => {
  const model = { tag_catalog_incomplete: true, tag_read_skipped: ['a1', 'ghost', 'b2'] };
  const n = tagCatalogNotice(model, ['a1', 'b2', 'c3']);
  assert.equal(n.skipped.total, 3);
  assert.match(n.skipped.message, /^Tags could not be read for 3 cards\./);
  assert.deepEqual(n.skipped.onBoard, { items: ['a1', 'b2'], more: 0 });
  assert.deepEqual(n.skipped.notOnBoard, { items: ['ghost'], more: 0 });
  assert.equal(n.skipped.notOnBoardLabel, 'Not on the board:');
  assert.deepEqual([...n.markIds], ['a1', 'b2'], 'only on-board ids get the card marker');
  assert.equal(n.unidentified, null);
  assert.equal(n.unread, null);
});

test('2a: singular wording for one card', () => {
  const n = tagCatalogNotice({ tag_catalog_incomplete: true, tag_read_skipped: ['a1'] }, ['a1']);
  assert.match(n.skipped.message, /^Tags could not be read for 1 card\. Its free-form tags/);
});

test('2b: unidentified list → each entry as rowid + stored values, labelled as not card ids', () => {
  const n = tagCatalogNotice({ tag_catalog_incomplete: true, tag_read_skipped_unidentified: [U1, U2] }, []);
  assert.equal(n.skipped, null);
  assert.equal(n.unread, null);
  assert.equal(n.unidentified.total, 2);
  assert.match(n.unidentified.message, /stored values, not card ids/);
  assert.deepEqual(n.unidentified.items, [
    { key: '0:7', label: "rowid 7 · stored id: 'bad id' · stored data id: 'c-9'" },
    { key: '1:12', label: 'rowid 12 · stored id: None · stored data id: (null)' },
  ]);
  assert.equal(n.markIds.size, 0, 'unidentified rows never mark a card');
});

test('2b: an unidentified id_repr that equals a board card id still does NOT mark that card', () => {
  const n = tagCatalogNotice({ tag_catalog_incomplete: true, tag_read_skipped_unidentified: [{ rowid: 1, id_repr: 'a1', data_id_repr: 'a1' }] }, ['a1']);
  assert.equal(n.markIds.size, 0);
});

test('2c: flag only → catalog-unread message, no lists', () => {
  const n = tagCatalogNotice({ tag_catalog_incomplete: true }, ['a1']);
  assert.equal(n.skipped, null);
  assert.equal(n.unidentified, null);
  assert.equal(n.unread.message, 'The tag catalog could not be read, so only tier tags are shown. Kanbantt will retry on the next poll.');
  assert.equal(n.markIds.size, 0);
});

test('both lists → both sections, no catalog-unread message', () => {
  const n = tagCatalogNotice({ tag_catalog_incomplete: true, tag_read_skipped: ['a1'], tag_read_skipped_unidentified: [U1] }, ['a1']);
  assert.ok(n.skipped);
  assert.ok(n.unidentified);
  assert.equal(n.unread, null);
});

test('a skipped list without the flag still shows (the list alone means tags were not read)', () => {
  const n = tagCatalogNotice({ tag_read_skipped: ['a1'] }, ['a1']);
  assert.equal(n.skipped.total, 1);
  assert.equal(n.unread, null);
});

test('wrong-typed keys on the model → treated as absent (no notice, no throw)', () => {
  assert.equal(tagCatalogNotice({ tag_catalog_incomplete: 'true', tag_read_skipped: 'a1', tag_read_skipped_unidentified: {} }, []), null);
});

test(`each visible list is capped at ${NOTICE_LIST_CAP} with "and N more"`, () => {
  const onBoard = Array.from({ length: 25 }, (_, i) => `on-${String(i).padStart(2, '0')}`);
  const offBoard = Array.from({ length: 23 }, (_, i) => `off-${String(i).padStart(2, '0')}`);
  const rows = Array.from({ length: 30 }, (_, i) => ({ rowid: i + 1, id_repr: `r${i}`, data_id_repr: null }));
  const n = tagCatalogNotice(
    { tag_catalog_incomplete: true, tag_read_skipped: [...offBoard, ...onBoard], tag_read_skipped_unidentified: rows },
    onBoard,
  );
  assert.equal(n.skipped.total, 48);
  assert.equal(n.skipped.onBoard.items.length, 20);
  assert.equal(n.skipped.onBoard.more, 5);
  assert.equal(n.skipped.notOnBoard.items.length, 20);
  assert.equal(n.skipped.notOnBoard.more, 3);
  assert.equal(n.markIds.size, 25, 'every on-board skipped card is marked, not only the 20 listed');
  assert.equal(n.unidentified.items.length, 20);
  assert.equal(n.unidentified.more, 10);
  assert.equal(moreLabel(5), 'and 5 more');
  assert.equal(moreLabel(0), null);
});

test('server strings pass through verbatim as plain text (React renders them as text)', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const n = tagCatalogNotice({ tag_catalog_incomplete: true, tag_read_skipped: [evil], tag_read_skipped_unidentified: [{ rowid: 1, id_repr: evil, data_id_repr: evil }] }, []);
  assert.deepEqual(n.skipped.notOnBoard.items, [evil]);
  assert.equal(n.unidentified.items[0].label, unidentifiedLabel({ rowid: 1, id_repr: evil, data_id_repr: evil }));
  assert.ok(n.unidentified.items[0].label.includes(evil));
});

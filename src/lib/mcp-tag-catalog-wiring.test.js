/**
 * Tag-catalog wiring through the MCP connection controller: the model the poll
 * builds (buildModel) KEEPS board_get's board.tags, mapped to the catalog shape,
 * and a missing/malformed field gives an empty catalog rather than an error.
 *
 * Driven with a minimal fake provider (connect/getBoard/list/disconnect) so the
 * test controls the exact board_get payload. mcp-connection.js imports the MCP
 * SDK transitively (via spine-mcp-provider.js), so this file needs node_modules
 * to LOAD even though it never opens a real transport.
 *
 * Run:  node --test src/lib/mcp-tag-catalog-wiring.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMcpConnection, reconcileSpineModel } from './mcp-connection.js';
import { defaultTagColor } from './spine-tag-catalog.js';

const COLUMNS = [{ id: 'todo', name: 'To Do', color: 'textDim', order: 'a' }];
const CARDS = [
  { id: 'c1', title: 'T1', column_id: 'todo', tags: ['needs-erick', 'tier:2'] },
  { id: 'c2', title: 'T2', column_id: 'todo', tags: ['chat-ops'] },
];

/** Manual scheduler — the recurring poll only fires when the test says so. */
function manualScheduler() {
  let items = [];
  return {
    schedule: (fn, ms) => { const h = { fn, ms, cancelled: false }; items.push(h); return h; },
    cancel: (h) => { if (h) h.cancelled = true; },
    async fireNext() {
      const live = items.filter((h) => !h.cancelled);
      const h = live[live.length - 1];
      items = items.filter((x) => x !== h);
      if (h) await h.fn();
      return !!h;
    },
  };
}

/** A fake provider whose board_get returns whatever `boardRef.board` holds. */
function fakeProviderFactory(boardRef, cards = CARDS) {
  return () => ({
    async connect() {
      return { server: { name: 'Fake' }, capabilities: { canWrite: false, escalations: false, artifacts: false, columns: false, tags: false, realtime: false } };
    },
    async getBoard() { return { board: boardRef.board, kanbantt_schema_version: 1 }; },
    async list() { return { cards: cards.map((c) => ({ ...c })), sync_token: 't' }; },
    disconnect() {},
  });
}

async function connectWith(board) {
  const boardRef = { board };
  const sched = manualScheduler();
  const models = [];
  const conn = createMcpConnection({
    config: { data_source: 'mcp', mcp: { url: 'http://fake.test/mcp' } },
    makeProvider: fakeProviderFactory(boardRef),
    applyModel: (m) => { models.push(m); },
    schedule: sched.schedule,
    cancel: sched.cancel,
  });
  const st = await conn.connect();
  return { conn, st, sched, models, boardRef };
}

test('board.tags from board_get is kept on the polled model, mapped to { id, name, color }', async () => {
  const { conn, st, models } = await connectWith({
    columns: COLUMNS,
    tags: [{ id: 'chat-ops', name: 'chat-ops', color: '' }, { id: 'needs-erick', name: 'needs-erick', color: '' }, { id: 'tier:1' }, { id: 'tier:2' }, { id: 'tier:3' }, { id: 'tier:4' }],
  });
  assert.equal(st.provider, 'mcp');
  assert.equal(models.length, 1, 'immediate first paint');
  assert.deepEqual(models[0].tags, [
    { id: 'chat-ops', name: 'chat-ops', color: defaultTagColor('chat-ops') },
    { id: 'needs-erick', name: 'needs-erick', color: defaultTagColor('needs-erick') },
  ]);
  // Cards keep their raw tag ids (tier:2 included) — the catalog, not the card, decides display.
  assert.deepEqual(models[0].cards.find((c) => c.id === 'c1').tags, ['needs-erick', 'tier:2']);
  conn.disconnect();
});

for (const [label, board] of [
  ['tags field missing', { columns: COLUMNS }],
  ['tags is null', { columns: COLUMNS, tags: null }],
  ['tags is a string', { columns: COLUMNS, tags: 'needs-erick' }],
  ['tags is an object', { columns: COLUMNS, tags: { id: 'needs-erick' } }],
  ['board itself missing', undefined],
]) {
  test(`${label} → empty catalog, poll still applies a model (no error)`, async () => {
    const { conn, st, models } = await connectWith(board);
    assert.equal(st.provider, 'mcp', 'no degrade');
    assert.equal(st.error, null);
    assert.equal(models.length, 1);
    assert.deepEqual(models[0].tags, []);
    assert.equal(models[0].cards.length, 2, 'cards still painted');
    conn.disconnect();
  });
}

test('the catalog is re-read every poll tick: a newly appearing tag shows up on the next poll', async () => {
  const { conn, sched, models, boardRef } = await connectWith({ columns: COLUMNS, tags: [{ id: 'chat-ops' }] });
  assert.deepEqual(models[0].tags.map((t) => t.id), ['chat-ops']);
  boardRef.board = { columns: COLUMNS, tags: [{ id: 'chat-ops' }, { id: 'needs-erick' }] };
  assert.ok(await sched.fireNext(), 'a recurring poll was scheduled');
  assert.deepEqual(models[1].tags.map((t) => t.id), ['chat-ops', 'needs-erick']);
  conn.disconnect();
});

test('reconcileSpineModel carries the new model\'s tag catalog through (archived retention path)', () => {
  const prev = { cards: [{ id: 'old', column_id: 'done', archived_at: '2026-12-01T00:00:00Z' }], tags: [] };
  const next = { cards: [], tags: [{ id: 'needs-erick', name: 'needs-erick', color: 'blue' }], includedArchived: false };
  const out = reconcileSpineModel(prev, next);
  assert.deepEqual(out.tags, next.tags);
  assert.equal(out.cards.length, 1, 'archived card retained');
});

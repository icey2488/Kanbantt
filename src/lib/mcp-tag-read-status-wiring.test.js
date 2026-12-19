/**
 * Tag-catalog READ STATUS wiring: board_get's optional top-level keys
 * (tag_catalog_incomplete, tag_read_skipped, tag_read_skipped_unidentified) reach
 * the model the poll builds — validated (a wrong type is absent, never a throw) —
 * and a later complete poll drops them, so the board's notice clears on its own.
 * Owner condition 2026-12-18.
 *
 * Two layers:
 *  - a minimal fake provider (same style as mcp-tag-catalog-wiring.test.js) that
 *    hands the controller RAW, unvalidated keys — proves buildModel validates;
 *  - the REAL MCPProvider against the in-process spine-mcp-test-server
 *    (boardGetExtras) — proves the keys survive the SDK round trip and getBoard.
 * mcp-connection.js imports the MCP SDK transitively, so this file needs
 * node_modules to LOAD.
 *
 * Run:  node --test src/lib/mcp-tag-read-status-wiring.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMcpConnection, reconcileSpineModel } from './mcp-connection.js';
import { createMCPProvider } from './spine-mcp-provider.js';
import { createMcpTestServer } from './spine-mcp-test-server.js';

const COLUMNS = [{ id: 'todo', name: 'To Do', color: 'textDim', order: 'a' }];
const CARDS = [
  { id: 'c1', title: 'T1', column_id: 'todo', tags: ['needs-erick'] },
  { id: 'c2', title: 'T2', column_id: 'todo', tags: [] },
];
const U1 = { rowid: 7, id_repr: "'bad id'", data_id_repr: null };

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

/** A fake provider whose board_get returns { board, kanbantt_schema_version, ...ref.extras }. */
function fakeProviderFactory(ref) {
  return () => ({
    async connect() {
      return { server: { name: 'Fake' }, capabilities: { canWrite: false, escalations: false, artifacts: false, columns: false, tags: false, realtime: false } };
    },
    async getBoard() { return { board: { columns: COLUMNS, tags: [{ id: 'needs-erick' }] }, kanbantt_schema_version: 1, ...ref.extras }; },
    async list() { return { cards: CARDS.map((c) => ({ ...c })), sync_token: 't' }; },
    disconnect() {},
  });
}

async function connectFake(extras) {
  const ref = { extras };
  const sched = manualScheduler();
  const models = [];
  const conn = createMcpConnection({
    config: { data_source: 'mcp', mcp: { url: 'http://fake.test/mcp' } },
    makeProvider: fakeProviderFactory(ref),
    applyModel: (m) => { models.push(m); },
    schedule: sched.schedule,
    cancel: sched.cancel,
  });
  const st = await conn.connect();
  return { conn, st, sched, models, ref };
}

const KEYS = ['tag_catalog_incomplete', 'tag_read_skipped', 'tag_read_skipped_unidentified'];
const pick = (m) => Object.fromEntries(KEYS.filter((k) => k in m).map((k) => [k, m[k]]));

/* ---------------- fake provider: raw keys → validated model ---------------- */

test('normal board_get → the model carries none of the keys (unchanged shape)', async () => {
  const { conn, st, models } = await connectFake({});
  assert.equal(st.provider, 'mcp');
  assert.equal(models.length, 1);
  assert.deepEqual(pick(models[0]), {});
  assert.deepEqual(Object.keys(models[0]).sort(), ['cards', 'columns', 'flags', 'includedArchived', 'tags']);
  conn.disconnect();
});

for (const [label, extras, expected] of [
  ['flag only', { tag_catalog_incomplete: true }, { tag_catalog_incomplete: true }],
  ['skipped list', { tag_catalog_incomplete: true, tag_read_skipped: ['c2', 'ghost'] }, { tag_catalog_incomplete: true, tag_read_skipped: ['c2', 'ghost'] }],
  ['unidentified list', { tag_catalog_incomplete: true, tag_read_skipped_unidentified: [U1] }, { tag_catalog_incomplete: true, tag_read_skipped_unidentified: [U1] }],
  ['both lists', { tag_catalog_incomplete: true, tag_read_skipped: ['c2'], tag_read_skipped_unidentified: [U1] },
    { tag_catalog_incomplete: true, tag_read_skipped: ['c2'], tag_read_skipped_unidentified: [U1] }],
  ['every key wrong type', { tag_catalog_incomplete: 'true', tag_read_skipped: 'c2', tag_read_skipped_unidentified: { rowid: 1 } }, {}],
  ['mixed valid/invalid entries', { tag_catalog_incomplete: true, tag_read_skipped: ['c2', 9, null], tag_read_skipped_unidentified: [U1, { rowid: 'x' }] },
    { tag_catalog_incomplete: true, tag_read_skipped: ['c2'], tag_read_skipped_unidentified: [U1] }],
]) {
  test(`${label} → validated keys on the polled model, poll not degraded`, async () => {
    const { conn, st, models } = await connectFake(extras);
    assert.equal(st.provider, 'mcp', 'no degrade');
    assert.equal(st.error, null);
    assert.equal(models.length, 1);
    assert.deepEqual(pick(models[0]), expected);
    assert.equal(models[0].cards.length, 2, 'cards still painted');
    assert.deepEqual(models[0].tags.map((t) => t.id), ['needs-erick'], 'catalog mapping unchanged');
    conn.disconnect();
  });
}

test('a later complete poll drops the keys (the notice clears on its own)', async () => {
  const { conn, sched, models, ref } = await connectFake({ tag_catalog_incomplete: true, tag_read_skipped: ['c2'] });
  assert.deepEqual(pick(models[0]), { tag_catalog_incomplete: true, tag_read_skipped: ['c2'] });
  ref.extras = {};
  assert.ok(await sched.fireNext(), 'a recurring poll was scheduled');
  assert.equal(models.length, 2);
  assert.deepEqual(pick(models[1]), {});
  conn.disconnect();
});

test('reconcileSpineModel: keys follow the NEW model (carried when present, gone when absent)', () => {
  const archived = { id: 'old', column_id: 'done', archived_at: '2026-12-01T00:00:00Z' };
  const prev = { cards: [archived], tag_catalog_incomplete: true, tag_read_skipped: ['old'] };
  const nextIncomplete = { cards: [], includedArchived: false, tag_catalog_incomplete: true, tag_read_skipped: ['c9'] };
  assert.deepEqual(pick(reconcileSpineModel(prev, nextIncomplete)), { tag_catalog_incomplete: true, tag_read_skipped: ['c9'] });
  const nextComplete = { cards: [], includedArchived: false };
  const out = reconcileSpineModel(prev, nextComplete);
  assert.deepEqual(pick(out), {}, 'prev keys never leak into a complete model');
  assert.equal(out.cards.length, 1, 'archived card still retained');
});

/* ---------------- real provider over the in-process MCP test server ---------------- */

async function connectReal(boardGetExtras) {
  const harness = createMcpTestServer({
    seed: (s) => s.create({ id: 'c1', title: 'T', column_id: 'todo', priority: 'med' }),
    boardGetExtras,
  });
  const sched = manualScheduler();
  const models = [];
  const conn = createMcpConnection({
    config: { data_source: 'mcp', mcp: { url: harness.url } },
    makeProvider: () => createMCPProvider({ baseUrl: harness.url, fetchFn: harness.fetchFn }),
    applyModel: (m) => { models.push(m); },
    schedule: sched.schedule,
    cancel: sched.cancel,
  });
  const st = await conn.connect();
  return { harness, conn, st, sched, models };
}

test('real provider: board_get keys reach the polled model; switching to complete clears them', async () => {
  const extras = { tag_catalog_incomplete: true, tag_read_skipped: ['c1', 'gone'], tag_read_skipped_unidentified: [U1] };
  const { harness, conn, st, sched, models } = await connectReal(extras);
  assert.equal(st.provider, 'mcp');
  assert.deepEqual(pick(models[0]), extras);
  harness.setBoardGetExtras(null);
  assert.ok(await sched.fireNext());
  assert.deepEqual(pick(models[1]), {});
  conn.disconnect();
  await harness.close();
});

test('real provider: getBoard validates — wrong types removed, normal fields untouched', async () => {
  const harness = createMcpTestServer({ boardGetExtras: { tag_catalog_incomplete: 1, tag_read_skipped: ['c1', 2], tag_read_skipped_unidentified: 'x' } });
  const p = createMCPProvider({ baseUrl: harness.url, fetchFn: harness.fetchFn });
  await p.connect();
  const out = await p.getBoard();
  assert.deepEqual(pick(out), { tag_read_skipped: ['c1'] });
  assert.ok(out.board && Array.isArray(out.board.columns));
  assert.equal(out.kanbantt_schema_version, 1);
  await p.disconnect();
  await harness.close();
});

test('real provider: a normal board_get carries none of the keys', async () => {
  const harness = createMcpTestServer();
  const p = createMCPProvider({ baseUrl: harness.url, fetchFn: harness.fetchFn });
  await p.connect();
  const out = await p.getBoard();
  assert.deepEqual(Object.keys(out).sort(), ['board', 'kanbantt_schema_version']);
  await p.disconnect();
  await harness.close();
});

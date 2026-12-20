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
import { tagCatalogNotice, visibleBoardCardIds } from './spine-tag-read-status.js';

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

const boardResult = (extras) => ({ board: { columns: COLUMNS, tags: [{ id: 'needs-erick' }] }, kanbantt_schema_version: 1, ...extras });

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * A fake provider whose board_get returns { board, kanbantt_schema_version, ...ref.extras }.
 * Controls (all optional, read per call):
 *  - ref.gates: an array → each getBoard parks on a new deferred pushed there, so a
 *    test decides when (and with what) each in-flight poll's board_get resolves;
 *  - ref.fail: true → getBoard raises an 'unreachable' fatal through onFatal (like
 *    the real provider's call() choke point) and throws;
 *  - ref.archivedCards: extra cards card_list returns only for include_archived.
 */
function fakeProviderFactory(ref) {
  return (hooks = {}) => ({
    async connect() {
      return { server: { name: 'Fake' }, capabilities: { canWrite: false, escalations: false, artifacts: false, columns: false, tags: false, realtime: false } };
    },
    async getBoard() {
      if (ref.fail) {
        const err = Object.assign(new Error('fake unreachable'), { fatalKind: 'unreachable' });
        if (typeof hooks.onFatal === 'function') hooks.onFatal(err);
        throw err;
      }
      if (Array.isArray(ref.gates)) {
        const d = deferred();
        ref.gates.push(d);
        return d.promise;
      }
      return boardResult(ref.extras);
    },
    async list({ includeArchived } = {}) {
      const extra = includeArchived ? (ref.archivedCards || []) : [];
      return { cards: [...CARDS, ...extra].map((c) => ({ ...c })), sync_token: 't' };
    },
    disconnect() {},
  });
}

async function connectFake(extras, { archivedCards, showArchived = false } = {}) {
  const ref = { extras, archivedCards, showArchived };
  const sched = manualScheduler();
  const models = [];
  // `held` mirrors App.jsx's spineModel: applyModel is wired as
  // setSpineModel(prev => reconcileSpineModel(prev, next)).
  const view = { held: null };
  const conn = createMcpConnection({
    config: { data_source: 'mcp', mcp: { url: 'http://fake.test/mcp' } },
    makeProvider: fakeProviderFactory(ref),
    applyModel: (m) => { models.push(m); view.held = reconcileSpineModel(view.held, m); },
    schedule: sched.schedule,
    cancel: sched.cancel,
    includeArchived: () => ref.showArchived,
  });
  const st = await conn.connect();
  return { conn, st, sched, models, ref, view };
}

/**
 * What App.jsx renders from a held model (KBT-SC-S5): the notice built with the
 * board's visible card set, and the "tags not read" marker set (the notice's
 * markIds; empty when there is no notice).
 */
function rendered(model, showArchived) {
  const notice = model ? tagCatalogNotice(model, visibleBoardCardIds(model.cards, showArchived)) : null;
  return { notice, marked: notice ? [...notice.markIds].sort() : [] };
}

const KEYS = ['tag_catalog_incomplete', 'tag_read_skipped', 'tag_read_skipped_unidentified', 'tag_read_details_dropped'];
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

/* ---------------- KBT-SC-S1: only the newest started poll publishes ---------------- */

test('overlapping polls: newer complete poll B finishes first, older incomplete poll A later → A is NOT applied', async () => {
  const { conn, models, ref, view } = await connectFake({});
  assert.equal(models.length, 1, 'first paint');
  ref.gates = [];
  const pollA = conn.pollNow();   // e.g. the scheduled poll, in flight
  const pollB = conn.pollNow();   // e.g. the "Show archived" toggle's nudge
  assert.equal(ref.gates.length, 2, 'both polls are waiting on board_get');

  ref.gates[1].resolve(boardResult({}));   // B (newer) returns a complete catalog, first
  await pollB;
  assert.equal(models.length, 2);
  assert.deepEqual(pick(models[1]), {});

  ref.gates[0].resolve(boardResult({ tag_catalog_incomplete: true, tag_read_skipped: ['c2'] }));  // A (older), last
  await pollA;
  assert.equal(models.length, 2, 'the superseded poll A did not call applyModel');
  assert.deepEqual(pick(view.held), {}, 'the model ends complete');
  assert.deepEqual(rendered(view.held, false), { notice: null, marked: [] });
  assert.equal(conn.getState().provider, 'mcp', 'no degrade');
  conn.disconnect();
});

test('overlapping polls finishing in start order → A is still superseded, newer B publishes', async () => {
  const { conn, models, ref, view } = await connectFake({});
  ref.gates = [];
  const pollA = conn.pollNow();
  const pollB = conn.pollNow();
  ref.gates[0].resolve(boardResult({}));
  await pollA;
  assert.equal(models.length, 1, 'A finished first but B had already started, so A does not publish');
  ref.gates[1].resolve(boardResult({ tag_catalog_incomplete: true, tag_read_skipped: ['c2'] }));
  await pollB;
  assert.equal(models.length, 2);
  assert.deepEqual(pick(view.held), { tag_catalog_incomplete: true, tag_read_skipped: ['c2'] }, 'the newest poll wins');
  conn.disconnect();
});

/* ---------------- KBT-SC-S5: what App.jsx renders from, across polls ---------------- */

test('rendered: incomplete poll → notice + marker; later complete poll → no notice, no marked cards', async () => {
  const { conn, sched, ref, view } = await connectFake({ tag_catalog_incomplete: true, tag_read_skipped: ['c2', 'ghost'] });
  const before = rendered(view.held, false);
  assert.ok(before.notice);
  assert.deepEqual(before.notice.skipped.onBoard.items, ['c2']);
  assert.deepEqual(before.notice.skipped.notOnBoard.items, ['ghost']);
  assert.deepEqual(before.marked, ['c2']);
  ref.extras = {};
  assert.ok(await sched.fireNext());
  assert.deepEqual(rendered(view.held, false), { notice: null, marked: [] });
  conn.disconnect();
});

test('rendered: a supplied list with every entry malformed → "details could not be shown", not the 2c line', async () => {
  const { conn, view } = await connectFake({ tag_catalog_incomplete: true, tag_read_skipped_unidentified: [{ rowid: 1, id_repr: 'x' }] });
  assert.deepEqual(pick(view.held), { tag_catalog_incomplete: true, tag_read_details_dropped: true });
  const { notice } = rendered(view.held, false);
  assert.equal(notice.unread, null);
  assert.ok(notice.dropped);
  conn.disconnect();
});

test('rendered: archived skipped card retained by reconcile is "not on the board" once Show archived is off (KBT-SC-S2)', async () => {
  const ARCH = { id: 'a1', title: 'Old', column_id: 'todo', archived_at: '2026-12-01T00:00:00Z' };
  const { conn, ref, view } = await connectFake(
    { tag_catalog_incomplete: true, tag_read_skipped: ['a1', 'c2'] },
    { archivedCards: [ARCH], showArchived: true },
  );
  let r = rendered(view.held, true);
  assert.deepEqual(r.notice.skipped.onBoard.items, ['a1', 'c2'], 'Show archived on: the archived card is on the board');
  assert.deepEqual(r.marked, ['a1', 'c2']);

  ref.showArchived = false;          // the toggle, then its nudged poll (default fetch)
  await conn.pollNow();
  assert.ok(view.held.cards.some((c) => c.id === 'a1'), 'purge guard keeps the archived card in the model');
  r = rendered(view.held, false);
  assert.deepEqual(r.notice.skipped.onBoard.items, ['c2']);
  assert.deepEqual(r.notice.skipped.notOnBoard.items, ['a1'], 'hidden archived card is not on the board');
  assert.deepEqual(r.marked, ['c2'], 'and is not marked');
  conn.disconnect();
});

test('rendered: through a reconnect — last incomplete model kept while reconnecting, cleared by the first complete poll after', async () => {
  const { conn, sched, ref, view } = await connectFake({ tag_catalog_incomplete: true, tag_read_skipped: ['c2'] });
  const warn = console.warn;
  console.warn = () => {};   // the tolerated strikes log a warning each
  try {
    ref.fail = true;
    for (let i = 0; i < 3 && !conn.isReconnecting(); i += 1) assert.ok(await sched.fireNext());
    assert.equal(conn.isReconnecting(), true, 'strike limit reached → reconnecting');
    assert.equal(conn.getState().provider, 'mcp', 'board keeps last-known data');
    assert.deepEqual(rendered(view.held, false).marked, ['c2'], 'last model still rendered while reconnecting');

    ref.fail = false;
    ref.extras = {};
    assert.ok(await sched.fireNext(), 'the backoff reconnect fires');
    assert.equal(conn.isReconnecting(), false);
    assert.deepEqual(rendered(view.held, false), { notice: null, marked: [] });
  } finally {
    console.warn = warn;
    conn.disconnect();
  }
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

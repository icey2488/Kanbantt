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

import { createMcpConnection, reconcileSpineModel, AUTH_REJECTED_INDICATOR } from './mcp-connection.js';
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
    /** Pending (armed, not cancelled) timers, with their delays. */
    pendingMs: () => items.filter((h) => !h.cancelled).map((h) => h.ms),
  };
}

const boardResult = (extras) => ({ board: { columns: COLUMNS, tags: [{ id: 'needs-erick' }] }, kanbantt_schema_version: 1, ...extras });

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** Resolve a gate with this to make that parked board_get fail as unreachable. */
const FAIL = Symbol('fail-unreachable');
/** Resolve a gate with this to make that parked board_get fail with a 401 ('auth' fatal). */
const FAIL_AUTH = Symbol('fail-auth');

/**
 * A fake provider whose board_get returns { board, kanbantt_schema_version, ...ref.extras }.
 * Every makeProvider call builds a NEW provider object (so a reconnect yields a
 * distinct one), recorded in ref.providers.
 * Controls (all optional, read per call):
 *  - ref.gates: an array → each getBoard parks on a new deferred pushed there, so a
 *    test decides when (and with what) each in-flight poll's board_get resolves;
 *    resolving a gate with FAIL makes that call fail as unreachable (below);
 *  - ref.fail: true → getBoard raises an 'unreachable' fatal through onFatal (like
 *    the real provider's call() choke point) and throws;
 *  - ref.archivedCards: extra cards card_list returns only for include_archived.
 * opFatal() simulates a user-initiated op (a write) failing as unreachable; opAuth()
 * the same op failing with a 401.
 */
function fakeProviderFactory(ref) {
  return (hooks = {}) => {
    const fatal = (kind) => {
      const err = Object.assign(new Error(`fake ${kind}`), { fatalKind: kind });
      if (typeof hooks.onFatal === 'function') hooks.onFatal(err);
      throw err;
    };
    const unreachable = () => fatal('unreachable');
    const p = {
      async connect() {
        return { server: { name: 'Fake' }, capabilities: { canWrite: false, escalations: false, artifacts: false, columns: false, tags: false, realtime: false } };
      },
      async getBoard() {
        if (ref.fail) unreachable();
        if (Array.isArray(ref.gates)) {
          const d = deferred();
          ref.gates.push(d);
          const out = await d.promise;
          if (out === FAIL) unreachable();
          if (out === FAIL_AUTH) fatal('auth');
          return out;
        }
        return boardResult(ref.extras);
      },
      async list({ includeArchived } = {}) {
        const extra = includeArchived ? (ref.archivedCards || []) : [];
        return { cards: [...CARDS, ...extra].map((c) => ({ ...c })), sync_token: 't' };
      },
      async opFatal() { unreachable(); },
      async opAuth() { fatal('auth'); },
      disconnect() {},
    };
    (ref.providers ||= []).push(p);
    return p;
  };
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

/* ------- KBT-SC2-S2 / S3: late results from superseded and retired polls ------- */

/** Run `fn` with console.warn silenced (tolerated strikes log a warning each). */
async function quietly(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
}

/**
 * Probe the strike count without reaching inside: from here on every poll fails as
 * unreachable; count the scheduled polls it takes to enter RECONNECTING. The limit is
 * 3, so 3 means no strike was pending before the probe.
 */
async function pollsToReconnect(conn, sched, ref) {
  ref.gates = null;
  ref.fail = true;
  let n = 0;
  while (!conn.isReconnecting() && n < 5) {
    assert.ok(await sched.fireNext(), 'a poll timer is armed');
    n += 1;
  }
  return n;
}

test('KBT-SC2-S2: older poll A fails as unreachable AFTER newer poll B succeeded → still MCP, no strike, B\'s model', async () => {
  const { conn, sched, models, ref, view } = await connectFake({});
  ref.gates = [];
  const pollA = conn.pollNow();   // e.g. the scheduled poll, in flight
  const pollB = conn.pollNow();   // e.g. the nudge after a write / the archive toggle
  ref.gates[1].resolve(boardResult({ tag_catalog_incomplete: true, tag_read_skipped: ['c2'] }));
  await pollB;
  assert.equal(models.length, 2, 'B published');

  ref.gates[0].resolve(FAIL);     // A, superseded, now fails as unreachable
  await assert.rejects(pollA);
  const st = conn.getState();
  assert.equal(st.provider, 'mcp', 'no fallback to Local');
  assert.equal(st.fallback, false);
  assert.equal(st.reconnecting, false);
  assert.equal(conn.isPolling(), true, 'the poll loop is still armed');
  assert.equal(models.length, 2, 'A applied nothing');
  assert.deepEqual(pick(view.held), { tag_catalog_incomplete: true, tag_read_skipped: ['c2'] }, 'the model is B\'s');
  assert.equal(await quietly(() => pollsToReconnect(conn, sched, ref)), 3, 'A counted no strike');
  conn.disconnect();
});

test('KBT-SC2-S2: older poll A fails while newer poll B is in flight, then B fails → one strike (B\'s), not two', async () => {
  const { conn, sched, ref } = await connectFake({});
  ref.gates = [];
  const pollA = conn.pollNow();
  const pollB = conn.pollNow();
  ref.gates[0].resolve(FAIL);     // A is superseded by B: no strike
  await assert.rejects(pollA);
  assert.equal(conn.getState().provider, 'mcp');
  ref.gates[1].resolve(FAIL);     // B is the newest: strike 1
  await assert.rejects(pollB);
  assert.equal(conn.getState().provider, 'mcp');
  assert.equal(conn.isReconnecting(), false);
  assert.equal(await quietly(() => pollsToReconnect(conn, sched, ref)), 2,
    'only B struck: two more failures reach the limit of 3');
  conn.disconnect();
});

/**
 * Drive: scheduled poll A parks on board_get; three newer polls fail as unreachable
 * (each the newest → strikes 1..3) → RECONNECTING; the backoff reconnect builds a NEW
 * provider, paints and arms its poll timer — all while A is still pending.
 */
async function reconnectWhileAPending() {
  const ctx = await connectFake({});
  const { conn, sched, ref } = ctx;
  ref.gates = [];
  const tickA = sched.fireNext();             // the scheduled poll fires and parks
  const gates = ref.gates;
  assert.equal(gates.length, 1, 'poll A is waiting on board_get');
  ref.gates = null;
  ref.fail = true;
  await quietly(async () => {
    for (let i = 1; i <= 3; i += 1) {
      await assert.rejects(conn.pollNow());
      // KBT-SC2-S2 part (c): the newest poll's failures still count, with A pending.
      assert.equal(conn.isReconnecting(), i === 3, `strike ${i}: reconnecting only at the limit`);
      assert.equal(conn.getState().provider, 'mcp', `strike ${i}: never Local`);
    }
  });
  ref.fail = false;
  assert.ok(await sched.fireNext(), 'the backoff reconnect fires');
  assert.equal(conn.isReconnecting(), false, 'reconnected');
  assert.equal(ref.providers.length, 2, 'a new provider replaced the old one');
  assert.notEqual(conn.getProvider(), ref.providers[0]);
  assert.deepEqual(sched.pendingMs(), [5000], 'the new connection armed exactly one poll timer');
  return { ...ctx, tickA, gateA: gates[0] };
}

test('KBT-SC2-S3: poll A from the retired connection RESOLVES after reconnect → one poll timer, A not applied, no state change', async () => {
  const { conn, sched, models, view, tickA, gateA } = await reconnectWhileAPending();
  const before = { st: conn.getState(), models: models.length, held: view.held };
  gateA.resolve(boardResult({ tag_catalog_incomplete: true, tag_read_skipped: ['c2'] }));
  await tickA;
  assert.deepEqual(sched.pendingMs(), [5000], 'still exactly one pending poll timer');
  assert.equal(models.length, before.models, 'A\'s snapshot not applied');
  assert.equal(view.held, before.held);
  assert.deepEqual(conn.getState(), before.st, 'no state change from A');
  conn.disconnect();
});

test('KBT-SC2-S3: poll A from the retired connection REJECTS after reconnect → one poll timer, still MCP, no strike', async () => {
  const { conn, sched, models, ref, tickA, gateA } = await reconnectWhileAPending();
  const before = { st: conn.getState(), models: models.length };
  gateA.resolve(FAIL);
  await quietly(() => tickA);
  assert.deepEqual(sched.pendingMs(), [5000], 'still exactly one pending poll timer');
  assert.equal(models.length, before.models);
  assert.deepEqual(conn.getState(), before.st, 'no state change from A (no fallback to Local)');
  assert.equal(await quietly(() => pollsToReconnect(conn, sched, ref)), 3, 'A counted no strike');
  conn.disconnect();
});

/*
 * KBT-SC3-S5: the two tests above pass even without the loop guard, because the
 * successor already has a poll timer pending when A is released, so idempotent arming
 * hides a stray re-arm. Here the successor's scheduled poll is IN FLIGHT (no timer
 * pending) when A is released: only the loop guard stops A from arming one.
 */
for (const [label, outcome] of [['RESOLVES', () => boardResult({ tag_catalog_incomplete: true })], ['REJECTS', () => FAIL]]) {
  test(`KBT-SC3-S5: retired poll A ${label} while the successor's scheduled poll is in flight → A arms no timer; exactly one after the successor's poll`, async () => {
    const { conn, sched, models, ref, view, tickA, gateA } = await reconnectWhileAPending();
    ref.gates = [];
    const tickB = sched.fireNext();               // the successor's scheduled poll fires and parks
    assert.equal(ref.gates.length, 1, 'successor poll B is waiting on board_get');
    assert.deepEqual(sched.pendingMs(), [], 'no poll timer pending while B is in flight');
    const before = { st: conn.getState(), models: models.length, held: view.held };

    gateA.resolve(outcome());
    await quietly(() => tickA);
    assert.deepEqual(sched.pendingMs(), [], 'the retired poll A armed no timer');
    assert.deepEqual(conn.getState(), before.st, 'no state change from A');
    assert.equal(models.length, before.models, 'A applied nothing');
    assert.equal(view.held, before.held);

    ref.gates[0].resolve(boardResult({}));
    await tickB;
    assert.deepEqual(sched.pendingMs(), [5000], 'exactly one poll timer, armed by the successor');
    assert.equal(models.length, before.models + 1, 'B painted');
    assert.equal(conn.getState().provider, 'mcp');
    conn.disconnect();
  });
}

test('KBT-SC2-S2 (kept): a user-op unreachable on the new provider still falls back to Local at once, even with a retired poll pending', async () => {
  const { conn, ref, tickA, gateA } = await reconnectWhileAPending();
  await assert.rejects(ref.providers[1].opFatal());
  const st = conn.getState();
  assert.equal(st.provider, 'local', 'user op → immediate fallback');
  assert.equal(st.fallback, true);
  assert.equal(st.reconnecting, false);
  assert.equal(conn.isPolling(), false);
  gateA.resolve(boardResult({}));
  await tickA;
  assert.equal(conn.getState().provider, 'local', 'the late retired poll does not revive anything');
  assert.equal(conn.isPolling(), false);
  conn.disconnect();
});

/* ------- KBT-SC3-S2: a retired provider's late 401 never touches the replacement ------- */

test('KBT-SC3-S2: the retired provider\'s poll A fails with a late 401 after the replacement is live → replacement stays connected and polling', async () => {
  const { conn, sched, models, ref, tickA, gateA } = await reconnectWhileAPending();
  const before = { st: conn.getState(), models: models.length };
  gateA.resolve(FAIL_AUTH);
  await quietly(() => tickA);
  const st = conn.getState();
  assert.deepEqual(st, before.st, 'no state change: not auth-rejected, still connected');
  assert.equal(st.provider, 'mcp');
  assert.notEqual(st.indicator, AUTH_REJECTED_INDICATOR);
  assert.equal(conn.getProvider(), ref.providers[1], 'the replacement is still the provider');
  assert.deepEqual(sched.pendingMs(), [5000], 'its poll timer is still armed');
  assert.ok(await sched.fireNext(), 'and the replacement keeps polling');
  assert.equal(models.length, before.models + 1, 'its next snapshot painted');
  assert.equal(conn.getState().provider, 'mcp');
  conn.disconnect();
});

test('KBT-SC3-S2: a late 401 from a user op on the retired provider → ignored; the current provider\'s 401 → auth rejected at once, as before', async () => {
  const { conn, sched, ref } = await reconnectWhileAPending();
  const before = conn.getState();
  await assert.rejects(ref.providers[0].opAuth());
  assert.deepEqual(conn.getState(), before, 'retired provider\'s 401: no state change');
  assert.deepEqual(sched.pendingMs(), [5000]);

  await assert.rejects(ref.providers[1].opAuth());
  const st = conn.getState();
  assert.equal(st.provider, 'local');
  assert.equal(st.authRejected, true);
  assert.equal(st.indicator, AUTH_REJECTED_INDICATOR);
  assert.equal(st.error.code, 'auth');
  assert.equal(conn.isPolling(), false, 'poll loop stopped');
  assert.equal(conn.isReconnecting(), false, 'no retry loop');
  assert.equal(conn.getProvider(), null);
  assert.deepEqual(sched.pendingMs(), [], 'no timers at all');
  conn.disconnect();
});

test('KBT-SC3-S2: the current provider\'s POLL fails with a 401 → auth rejected at once, as before', async () => {
  const { conn, sched, ref } = await connectFake({});
  ref.gates = [];
  const tick = sched.fireNext();
  ref.gates[0].resolve(FAIL_AUTH);
  await quietly(() => tick);
  const st = conn.getState();
  assert.equal(st.provider, 'local');
  assert.equal(st.indicator, AUTH_REJECTED_INDICATOR);
  assert.equal(conn.isPolling(), false);
  assert.deepEqual(sched.pendingMs(), []);
  conn.disconnect();
});

/* ------- KBT-SC3-S1: recovery stays active until the first poll after reconnect ------- */

test('KBT-SC3-S1: handshake succeeds but the first poll rejects → still reconnecting, retry scheduled; a later attempt whose first poll succeeds → connected, one poll timer', async () => {
  const { conn, sched, models, ref } = await connectFake({});
  ref.fail = true;
  await quietly(async () => {
    for (let i = 0; i < 3; i += 1) assert.ok(await sched.fireNext());
  });
  assert.equal(conn.isReconnecting(), true, 'strike limit → reconnecting');
  const paints = models.length;
  const emitted = [];
  conn.subscribe((st) => emitted.push(st));

  // The backoff attempt: connect() succeeds (ref.fail only breaks board_get), the first poll fails.
  await quietly(async () => { assert.ok(await sched.fireNext(), 'the backoff reconnect fires'); });
  assert.equal(ref.providers.length, 2, 'the attempt built a new provider and its handshake succeeded');
  const st = conn.getState();
  assert.equal(conn.isReconnecting(), true, 'recovery still active');
  assert.equal(st.provider, 'mcp', 'board keeps last-known MCP data');
  assert.equal(st.reconnecting, true, 'shows the reconnecting state');
  assert.match(st.indicator, /reconnecting/);
  assert.equal(conn.isPolling(), false, 'no poll timer for a provider that never went live');
  const pending = sched.pendingMs();
  assert.equal(pending.length, 1, 'exactly one timer: the next backoff attempt');
  assert.ok(pending[0] >= 9000 && pending[0] <= 11000, `second backoff step (~10 s), got ${pending[0]}`);
  assert.ok(emitted.every((s) => s.reconnecting), 'never emitted "connected" during the failed attempt');
  assert.equal(models.length, paints, 'nothing painted');

  // The next attempt's first poll succeeds → connected, exactly one poll timer.
  ref.fail = false;
  assert.ok(await sched.fireNext(), 'the next backoff attempt fires');
  const ok = conn.getState();
  assert.equal(conn.isReconnecting(), false);
  assert.equal(ok.provider, 'mcp');
  assert.equal(ok.reconnecting, false, 'success of the first poll ends reconnecting');
  assert.equal(ok.indicator, 'MCP: Fake (read-only)');
  assert.equal(conn.getProvider(), ref.providers[2]);
  assert.deepEqual(sched.pendingMs(), [5000], 'exactly one pending poll timer');
  assert.equal(models.length, paints + 1, 'the first snapshot painted');
  assert.equal(emitted[emitted.length - 1].reconnecting, false, 'connected emitted after the first snapshot');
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

/**
 * MCP connection LIFECYCLE tests (KBT-SC3-S1 redesign): one attempt owns connect →
 * first snapshot → polling; the candidate stays private until its first snapshot is
 * applied; Retry now is a no-op while an attempt is live; auth and strike attribution.
 *
 * Driven by a gated fake provider (each connect()/getBoard() can park on a deferred the
 * test resolves) and a manual scheduler that tells timers apart by delay: poll timers
 * use POLL_MS, the ping timeout PING_MS, and everything else is a backoff timer.
 *
 * The controller is imported as a namespace so a missing export (e.g. retryControl on
 * an older controller) fails only the tests that use it.
 *
 * Run:  node --test src/lib/mcp-connection-lifecycle.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';

import * as mc from './mcp-connection.js';

const POLL_MS = 1000;
const PING_MS = 777;
const CONFIG = { data_source: 'mcp', mcp: { url: 'http://fake.test/mcp' } };
const COLUMNS = [{ id: 'todo', name: 'To Do', order: 'a' }];
const FULL_CAPS = Object.freeze({
  canWrite: true, canRetier: true, canArchive: true, canUnarchive: true, canResolve: true, canTargetProjects: true,
  hasCardCreate: true, hasCardUpdate: true, hasCardMove: true, hasCardDelete: true,
  escalations: true, artifacts: false, columns: false, tags: false, realtime: false,
});
/** The App.jsx write paths and the capability gate each one checks. */
const WRITE_OPS = { escalationResolve: 'canResolve', cardArchive: 'canArchive', cardUnarchive: 'canUnarchive', retier: 'canRetier', update: 'canWrite', move: 'canWrite', create: 'canWrite', delete: 'canWrite' };

const FAIL = Symbol('fail-unreachable');
const FAIL_AUTH = Symbol('fail-auth');
const FAIL_LATE = Symbol('fail-unreachable-late-throw');

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
const turn = () => new Promise((r) => setTimeout(r, 0));
async function settle(cond = () => false, max = 20) { for (let i = 0; i < max && !cond(); i += 1) await turn(); }

async function quietly(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
}

function scheduler() {
  let items = [];
  let made = 0;
  const kindOf = (ms) => (ms === POLL_MS ? 'poll' : ms === PING_MS ? 'ping' : 'backoff');
  return {
    schedule: (fn, ms) => { made += 1; const h = { fn, ms, kind: kindOf(ms), cancelled: false }; items.push(h); return h; },
    /** How many timers were ever armed (fired, cancelled or still pending). */
    made: () => made,
    cancel: (h) => { if (h) h.cancelled = true; },
    count: (kind) => items.filter((h) => !h.cancelled && h.kind === kind).length,
    /** Fire the newest live timer of `kind`; returns its callback's promise (not awaited). */
    fire(kind) {
      const h = items.filter((x) => !x.cancelled && x.kind === kind).pop();
      assert.ok(h, `a ${kind} timer is armed`);
      items = items.filter((x) => x !== h);
      return Promise.resolve(h.fn());
    },
  };
}

/**
 * Gated fake provider factory. Every makeProvider call builds a NEW provider, recorded
 * in ref.providers. Controls, read per call:
 *  - ref.connectGates (array) → connect() parks on a deferred pushed there; resolving it
 *    with an Error makes connect() throw it;
 *  - ref.failConnect ('auth' | 'unreachable') → connect() throws (no onFatal, like the
 *    real provider's handshake);
 *  - ref.boardGates (array) → getBoard() parks; FAIL / FAIL_AUTH make it fail through
 *    onFatal (the real provider's call() choke point: onFatal BEFORE the throw);
 *    FAIL_LATE fires onFatal at once but throws only when the test resolves the deferred
 *    it pushes onto ref.throwGates (a parked fatal its poll claims later);
 *  - ref.failBoard ('auth' | 'unreachable') → getBoard() fails through onFatal at once;
 *  - ref.listGates / ref.failList → the same for list() (card_list);
 *  - ref.fatalOnBuild → onFatal fires during makeProvider, before it returns.
 * Write ops (WRITE_OPS keys) record their name in p.writes; opFatal(kind) is a user op
 * failing through onFatal.
 */
function factory(ref, caps) {
  return (hooks = {}) => {
    // ref.fatalOnBuild ('auth' | 'unreachable') → onFatal fires WHILE the provider is
    // being built (the controller's candidate variable is still null then).
    if (ref.fatalOnBuild && typeof hooks.onFatal === 'function') {
      hooks.onFatal(Object.assign(new Error(`early ${ref.fatalOnBuild}`), { code: ref.fatalOnBuild, fatalKind: ref.fatalOnBuild }));
    }
    const fatal = (kind) => {
      const err = Object.assign(new Error(`fake ${kind}`), { code: kind, fatalKind: kind });
      if (typeof hooks.onFatal === 'function') hooks.onFatal(err);
      throw err;
    };
    const p = { n: ref.providers.length, disconnects: 0, writes: [], boardCalls: 0 };
    p.connect = async () => {
      ref.inFlightConnects += 1;
      ref.maxConnects = Math.max(ref.maxConnects, ref.inFlightConnects);
      try {
        if (Array.isArray(ref.connectGates)) {
          const d = deferred();
          ref.connectGates.push(d);
          const out = await d.promise;
          if (out instanceof Error) throw out;
        }
        if (ref.failConnect) throw Object.assign(new Error(`connect ${ref.failConnect}`), { code: ref.failConnect });
        return { ok: true, server: { name: 'Fake' }, capabilities: { ...caps } };
      } finally {
        ref.inFlightConnects -= 1;
      }
    };
    p.getBoard = async () => {
      p.boardCalls += 1;
      if (ref.failBoard) fatal(ref.failBoard);
      if (Array.isArray(ref.boardGates)) {
        const d = deferred();
        ref.boardGates.push(d);
        const out = await d.promise;
        if (out === FAIL) fatal('unreachable');
        if (out === FAIL_AUTH) fatal('auth');
        if (out === FAIL_LATE) {
          // onFatal fires now (the controller parks it); the throw waits on ref.throwGates,
          // so the poll's own catch claims it only when the test releases it.
          const err = Object.assign(new Error('fake unreachable (late throw)'), { code: 'unreachable', fatalKind: 'unreachable' });
          if (typeof hooks.onFatal === 'function') hooks.onFatal(err);
          const t = deferred();
          ref.throwGates.push(t);
          await t.promise;
          throw err;
        }
      }
      return { board: { columns: COLUMNS } };
    };
    p.list = async () => {
      p.listCalls = (p.listCalls || 0) + 1;
      if (ref.failList) fatal(ref.failList);
      if (Array.isArray(ref.listGates)) {
        const d = deferred();
        ref.listGates.push(d);
        const out = await d.promise;
        if (out === FAIL) fatal('unreachable');
        if (out === FAIL_AUTH) fatal('auth');
      }
      ref.snap += 1;
      return { cards: [{ id: `snap-${ref.snap}`, title: 'T', column_id: 'todo' }] };
    };
    for (const op of Object.keys(WRITE_OPS)) p[op] = async () => { p.writes.push(op); return {}; };
    p.opFatal = async (kind) => fatal(kind);
    p.disconnect = () => { p.disconnects += 1; };
    ref.providers.push(p);
    return p;
  };
}

function setup({ caps = FULL_CAPS, includeArchived } = {}) {
  const ref = { providers: [], connectGates: null, boardGates: null, listGates: null, throwGates: [], failConnect: null, failBoard: null, failList: null, fatalOnBuild: null, inFlightConnects: 0, maxConnects: 0, snap: 0 };
  const sched = scheduler();
  const log = [];
  const conn = mc.createMcpConnection({
    config: CONFIG,
    makeProvider: factory(ref, caps),
    applyModel: (m) => log.push({ type: 'apply', model: m }),
    schedule: sched.schedule,
    cancel: sched.cancel,
    pollIntervalMs: POLL_MS,
    pingTimeoutMs: PING_MS,
    ...(includeArchived ? { includeArchived } : {}),
  });
  conn.subscribe((st) => log.push({ type: 'state', st }));
  return { ref, sched, log, conn };
}

const applies = (log) => log.filter((e) => e.type === 'apply').length;
const isConnected = (st) => st.provider === 'mcp' && !st.reconnecting;
const last = (arr) => arr[arr.length - 1];

/** Connected, then three failing scheduled polls → RECONNECTING with one backoff timer. */
async function reconnectingCtx(opts) {
  const ctx = setup(opts);
  const { conn, sched, ref } = ctx;
  await conn.connect();
  assert.ok(isConnected(conn.getState()), 'connected first');
  ref.failBoard = 'unreachable';
  await quietly(async () => { for (let i = 0; i < 3; i += 1) await sched.fire('poll'); });
  ref.failBoard = null;
  assert.equal(conn.isReconnecting(), true, 'strike limit → reconnecting');
  assert.equal(sched.count('backoff'), 1, 'one backoff timer');
  return ctx;
}

/** From RECONNECTING: fire the backoff; the handshake succeeds and the FIRST POLL parks. */
async function firstPollWindow(opts) {
  const ctx = await reconnectingCtx(opts);
  const { sched, ref } = ctx;
  ref.boardGates = [];
  const run = sched.fire('backoff');
  await settle(() => ref.boardGates.length === 1);
  assert.equal(ref.boardGates.length, 1, 'handshake done, first poll parked on board_get');
  return { ...ctx, run, candidate: last(ref.providers) };
}

/** The board is never "connected with no poll timer and no retry". */
function assertNotStranded(conn, sched, label) {
  const st = conn.getState();
  if (isConnected(st)) assert.ok(conn.isPolling(), `${label}: a connected board has a poll timer`);
  else if (st.reconnecting) assert.ok(sched.count('backoff') === 1 || conn.isAttempting?.(), `${label}: a reconnecting board has a retry armed or running`);
}

/* ---------------- KBT-SC3-S1: a failed first poll keeps recovering ---------------- */

test('KBT-SC3-S1: first poll after a successful reconnect handshake fails → still reconnecting, candidate closed, next backoff armed; the next attempt recovers', async () => {
  const { conn, sched, ref, log, run, candidate } = await firstPollWindow();
  ref.boardGates[0].resolve(FAIL);
  await quietly(() => run);

  const st = conn.getState();
  assert.equal(st.provider, 'mcp', 'board keeps last-known data');
  assert.equal(st.reconnecting, true, 'still reconnecting — no connected board without a snapshot');
  assert.equal(conn.isReconnecting(), true);
  assert.equal(conn.getProvider(), null, 'the failed candidate is not the provider');
  assert.equal(conn.isPolling(), false, 'no poll timer');
  assert.equal(sched.count('backoff'), 1, 'the next backoff attempt is scheduled');
  assert.ok(candidate.disconnects >= 1, 'the failed candidate was disconnected');
  assertNotStranded(conn, sched, 'after the failed first poll');

  ref.boardGates = null;
  const before = applies(log);
  await sched.fire('backoff');
  assert.ok(isConnected(conn.getState()), 'recovered');
  assert.equal(conn.getProvider(), last(ref.providers));
  assert.equal(sched.count('poll'), 1, 'exactly one poll timer');
  assert.equal(sched.count('backoff'), 0, 'no backoff left');
  assert.equal(applies(log), before + 1, 'a fresh snapshot was applied');
  conn.disconnect();
});

/* ---------------- acceptance (i): Retry now during the attempt ---------------- */

test('acceptance (i): Retry now during the first-poll window is a no-op, and the failed first poll still leaves a retry armed (never connected without polling)', async () => {
  const { conn, sched, ref, run } = await firstPollWindow();
  const made = ref.providers.length;
  await conn.retryNow();
  assert.equal(ref.providers.length, made, 'Retry now started no second attempt');
  assert.equal(ref.boardGates.length, 1, 'and no second first-poll');
  assert.equal(sched.count('backoff'), 0, 'and armed no timer');
  assert.equal(conn.getProvider(), null);
  assert.equal(conn.getState().reconnecting, true);

  ref.boardGates[0].resolve(FAIL);
  await quietly(() => run);
  assert.equal(conn.getState().reconnecting, true, 'still reconnecting');
  assert.equal(conn.isPolling(), false);
  assert.equal(sched.count('backoff'), 1, 'retry armed');
  assertNotStranded(conn, sched, 'after Retry now + failed first poll');

  // Once the attempt has ended, Retry now works again.
  ref.boardGates = null;
  await conn.retryNow();
  assert.ok(isConnected(conn.getState()), 'Retry now after the attempt recovers');
  assert.equal(sched.count('poll'), 1, 'exactly one poll timer');
  assert.equal(sched.count('backoff'), 0);
  conn.disconnect();
});

test('KBT-SC3-S3: Retry now while the reconnect HANDSHAKE is in flight starts no second attempt', async () => {
  const { conn, sched, ref } = await reconnectingCtx();
  ref.connectGates = [];
  const made = ref.providers.length;
  const run = sched.fire('backoff');
  await settle(() => ref.connectGates.length === 1);
  await conn.retryNow();
  await settle();
  assert.equal(ref.connectGates.length, 1, 'one handshake in flight');
  assert.equal(ref.providers.length, made + 1, 'one candidate made');

  ref.connectGates[0].resolve();
  await run;
  assert.ok(isConnected(conn.getState()));
  assert.equal(sched.count('poll'), 1, 'exactly one poll timer');
  conn.disconnect();
});

test('KBT-SC3-S3 / KBT-SC4-S4: overlapping automatic handshakes cannot happen; no provider is replaced without being closed', async () => {
  const { conn, sched, ref } = await reconnectingCtx();
  const first = ref.providers[0];
  ref.connectGates = [];
  const runs = [sched.fire('backoff')];                   // automatic handshake A, parked
  await settle(() => ref.connectGates.length === 1);
  runs.push(conn.retryNow());                             // Retry now while A is live
  await settle();
  // An older controller starts a second handshake here; fail it so its own backoff
  // re-arms, and fire that timer: a THIRD (automatic) handshake while A is still live.
  if (ref.connectGates.length > 1) {
    ref.connectGates[1].resolve(Object.assign(new Error('down'), { code: 'unreachable' }));
    await settle();
    if (sched.count('backoff')) runs.push(sched.fire('backoff'));
    await settle();
  }
  // Release every handshake still parked, in start order.
  for (const g of ref.connectGates) g.resolve();
  await quietly(() => Promise.all(runs));
  await settle();

  assert.equal(ref.maxConnects, 1, 'never more than one handshake in flight');
  assert.ok(isConnected(conn.getState()));
  const current = conn.getProvider();
  for (const p of ref.providers) {
    if (p === current) continue;
    assert.ok(p.disconnects >= 1, `provider #${p.n}${p === first ? ' (retired)' : ''} was closed, not orphaned`);
  }
  assert.equal(sched.count('poll'), 1, 'exactly one poll timer');
  conn.disconnect();
});

test('acceptance (i): the Retry now button is disabled and reads "reconnecting…" exactly while an attempt is live', async () => {
  const { conn, sched, ref, log } = await reconnectingCtx();
  const control = () => mc.retryControl(conn.getState());
  assert.deepEqual(control(), { visible: true, disabled: false, label: 'retry' }, 'waiting for backoff: enabled');

  ref.connectGates = [];
  let run = sched.fire('backoff');
  await settle(() => ref.connectGates.length === 1);
  assert.deepEqual(control(), { visible: true, disabled: true, label: mc.RETRY_BUSY_LABEL }, 'attempt live: disabled, reconnecting label');
  assert.equal(last(log).st.attempting, true, 'the attempt start was emitted');

  ref.connectGates[0].resolve(Object.assign(new Error('down'), { code: 'unreachable' }));
  await quietly(() => run);
  assert.deepEqual(control(), { visible: true, disabled: false, label: 'retry' }, 'attempt failed, waiting for backoff: enabled again');
  assert.equal(last(log).st.attempting, false, 'the attempt end was emitted');

  ref.connectGates = [];
  run = sched.fire('backoff');
  await settle(() => ref.connectGates.length === 1);
  assert.equal(control().disabled, true);
  ref.connectGates[0].resolve(Object.assign(new Error('Unauthorized'), { code: 'auth' }));
  await run;
  assert.equal(conn.getState().indicator, mc.AUTH_REJECTED_INDICATOR);
  assert.deepEqual(control(), { visible: true, disabled: false, label: 'retry' }, 'auth-rejected: enabled (explicit retry)');

  ref.connectGates = null;
  await conn.retryNow();
  assert.ok(isConnected(conn.getState()));
  assert.equal(control().visible, false, 'connected: no retry control');
  conn.disconnect();
});

/* ---------------- acceptance (ii): the candidate stays private ---------------- */

/** What App.jsx's write paths would do right now: each handler reads conn.getProvider()
 *  and bails when it is null; each affordance gates on state.capabilities. */
async function tryAppWrites(conn) {
  const st = conn.getState();
  const caps = st.capabilities || {};
  const openGates = Object.values(WRITE_OPS).filter((g) => caps[g] === true);
  const provider = conn.getProvider();
  if (provider) for (const op of Object.keys(WRITE_OPS)) await provider[op]();
  return { provider, openGates, connected: isConnected(st) };
}

test('acceptance (ii): during the reconnect first-poll window no write path can reach the candidate; it is exposed only after its snapshot is applied', async () => {
  const { conn, ref, log, run, candidate } = await firstPollWindow();
  const mark = log.length;
  const during = await tryAppWrites(conn);
  assert.equal(during.provider, null, 'getProvider() is null');
  assert.deepEqual(during.openGates, [], 'no operation capability is open while reconnecting (no stale capabilities)');
  assert.equal(during.connected, false, 'not connected');
  assert.deepEqual(candidate.writes, [], 'no write reached the candidate');

  ref.boardGates[0].resolve();
  await run;
  const after = log.slice(mark);
  const applyAt = after.findIndex((e) => e.type === 'apply');
  const connectedAt = after.findIndex((e) => e.type === 'state' && isConnected(e.st));
  assert.ok(applyAt >= 0 && connectedAt > applyAt, 'connected state is emitted only after the first snapshot is applied');
  assert.equal(conn.getProvider(), candidate, 'then the candidate is the provider');
  await tryAppWrites(conn);
  assert.equal(candidate.writes.length, Object.keys(WRITE_OPS).length, 'and writes reach it');
  conn.disconnect();
});

test('acceptance (ii): during the INITIAL connect first poll no write path can reach the candidate, and no connected state is emitted before the snapshot', async () => {
  const { conn, ref, log } = setup();
  ref.boardGates = [];
  const p = conn.connect();
  await settle(() => ref.boardGates.length === 1);
  const candidate = ref.providers[0];
  const during = await tryAppWrites(conn);
  assert.equal(during.provider, null, 'getProvider() is null');
  assert.deepEqual(during.openGates, []);
  assert.equal(during.connected, false);
  assert.deepEqual(candidate.writes, []);
  assert.equal(log.some((e) => e.type === 'state' && isConnected(e.st)), false, 'no connected state yet');

  ref.boardGates[0].resolve();
  await p;
  const applyAt = log.findIndex((e) => e.type === 'apply');
  const connectedAt = log.findIndex((e) => e.type === 'state' && isConnected(e.st));
  assert.ok(applyAt >= 0 && connectedAt > applyAt, 'connected only after the snapshot is applied');
  assert.equal(conn.getProvider(), candidate);
  conn.disconnect();
});

/* ---------------- acceptance (iii): pollNow cannot complete recovery ---------------- */

test('acceptance (iii): pollNow / the Show archived toggle during the first-poll window cannot complete recovery', async () => {
  let showArchived = false;
  const { conn, sched, ref, log, run } = await firstPollWindow({ includeArchived: () => showArchived });
  const before = applies(log);
  showArchived = true;                     // the toggle flips, then nudges a poll
  await conn.pollNow();
  await conn.pollNow();
  assert.equal(ref.boardGates.length, 1, 'pollNow did not poll the candidate');
  assert.equal(applies(log), before, 'nothing applied');
  assert.equal(conn.getState().reconnecting, true, 'still reconnecting');
  assert.equal(conn.getProvider(), null);

  ref.boardGates[0].resolve(FAIL);
  await quietly(() => run);
  await conn.pollNow();
  assert.equal(conn.getState().reconnecting, true, 'the failed first poll left it reconnecting');
  assert.equal(conn.isPolling(), false);
  assert.equal(sched.count('backoff'), 1);
  assertNotStranded(conn, sched, 'after pollNow + failed first poll');

  ref.boardGates = null;
  await sched.fire('backoff');
  assert.ok(isConnected(conn.getState()));
  assert.equal(last(log.filter((e) => e.type === 'apply')).model.includedArchived, true, 'the recovery snapshot honours the toggle');
  conn.disconnect();
});

/* ---------------- KBT-SC4-S4: auth ---------------- */

test('KBT-SC4-S4: a reconnect HANDSHAKE rejected with 401 → auth-rejected at once (token error shown), no backoff', async () => {
  const { conn, sched, ref } = await reconnectingCtx();
  ref.failConnect = 'auth';
  await sched.fire('backoff');
  const st = conn.getState();
  assert.equal(st.indicator, mc.AUTH_REJECTED_INDICATOR);
  assert.equal(st.error && st.error.code, 'auth');
  assert.equal(st.reconnecting, false);
  assert.equal(conn.isReconnecting(), false);
  assert.equal(sched.count('backoff'), 0, 'no generic backoff hiding the token error');
  assert.equal(conn.getProvider(), null);
  conn.disconnect();
});

test('KBT-SC4-S4: the live attempt\'s FIRST POLL fails with 401 → auth-rejected at once, candidate closed', async () => {
  const { conn, sched, ref, run, candidate } = await firstPollWindow();
  ref.boardGates[0].resolve(FAIL_AUTH);
  await quietly(() => run);
  const st = conn.getState();
  assert.equal(st.indicator, mc.AUTH_REJECTED_INDICATOR);
  assert.equal(sched.count('backoff'), 0);
  assert.equal(sched.count('poll'), 0);
  assert.equal(conn.getProvider(), null);
  assert.ok(candidate.disconnects >= 1);
  conn.disconnect();
});

test('KBT-SC4-S4: a retired provider\'s late 401 BEFORE any replacement exists → ignored; recovery continues and succeeds', async () => {
  const { conn, sched, ref } = setup();
  await conn.connect();
  ref.boardGates = [];
  const tickA = sched.fire('poll');                     // scheduled poll A parks
  await settle(() => ref.boardGates.length === 1);
  const gateA = ref.boardGates[0];
  ref.boardGates = null;
  ref.failBoard = 'unreachable';
  await quietly(async () => { for (let i = 0; i < 3; i += 1) await assert.rejects(conn.pollNow()); });
  ref.failBoard = null;
  assert.equal(conn.isReconnecting(), true, 'reconnecting, no replacement yet');
  assert.equal(conn.getProvider(), null);

  gateA.resolve(FAIL_AUTH);                              // the retired provider's late 401
  await quietly(() => tickA);
  const st = conn.getState();
  assert.notEqual(st.indicator, mc.AUTH_REJECTED_INDICATOR, 'not auth-rejected');
  assert.equal(st.reconnecting, true, 'still reconnecting');
  assert.equal(sched.count('backoff'), 1, 'the backoff attempt is still armed');

  await sched.fire('backoff');
  assert.ok(isConnected(conn.getState()), 'and recovery succeeds');
  assert.equal(sched.count('poll'), 1);
  conn.disconnect();
});

test('superseded attempt: teardown during the reconnect first poll → the late snapshot is discarded and the candidate disconnected', async () => {
  const { conn, sched, ref, log, run, candidate } = await firstPollWindow();
  const before = applies(log);
  conn.disconnect();
  ref.boardGates[0].resolve();
  await run;
  assert.equal(applies(log), before, 'late snapshot not applied');
  assert.ok(candidate.disconnects >= 1, 'candidate disconnected');
  assert.equal(conn.getProvider(), null);
  assert.equal(conn.getState().provider, 'local');
  assert.equal(sched.count('poll') + sched.count('backoff'), 0, 'no timers');
});

/* ---------------- KBT-SC3-S4 / KBT-SC4-S5: attribution ---------------- */

test('KBT-SC3-S4: a SUPERSEDED successful poll does not reset strikes; the newest poll\'s failure is the 3rd strike', async () => {
  const { conn, sched, ref } = setup();
  await conn.connect();
  ref.failBoard = 'unreachable';
  await quietly(async () => { await sched.fire('poll'); await sched.fire('poll'); });   // strikes 1, 2
  ref.failBoard = null;
  assert.equal(conn.isReconnecting(), false);
  ref.boardGates = [];
  const pollA = conn.pollNow();
  const pollB = conn.pollNow();
  await settle(() => ref.boardGates.length === 2);
  ref.boardGates[0].resolve();          // A (superseded by B) succeeds
  await pollA;
  ref.boardGates[1].resolve(FAIL);      // B (newest) fails
  await quietly(() => assert.rejects(pollB));
  assert.equal(conn.isReconnecting(), true, 'B is strike 3: A\'s superseded success did not clear strikes 1-2');
  conn.disconnect();
});

test('KBT-SC4-S5: a user op\'s unreachable while a poll is in flight is attributed to the op (Local), not absorbed by the poll', async () => {
  const { conn, sched, ref } = setup();
  await conn.connect();
  ref.boardGates = [];
  const tick = sched.fire('poll');
  await settle(() => ref.boardGates.length === 1);
  await assert.rejects(conn.getProvider().opFatal('unreachable'));   // a write fails
  ref.boardGates[0].resolve();                                         // the poll succeeds
  await tick;
  const st = conn.getState();
  assert.equal(st.provider, 'local', 'the user op\'s failure degrades to Local');
  assert.equal(st.fallback, true);
  assert.equal(st.error && st.error.code, 'unreachable');
  assert.equal(conn.isPolling(), false);
  conn.disconnect();
});

test('KBT-SC4-S5: user op unreachable while a poll is in flight that ALSO fails → still the user-op verdict (Local), not one tolerated strike', async () => {
  const { conn, sched, ref } = setup();
  await conn.connect();
  ref.boardGates = [];
  const tick = sched.fire('poll');
  await settle(() => ref.boardGates.length === 1);
  await assert.rejects(conn.getProvider().opFatal('unreachable'));
  ref.boardGates[0].resolve(FAIL);
  await quietly(() => tick);
  assert.equal(conn.getState().provider, 'local');
  assert.equal(conn.getState().reconnecting, false);
  assert.equal(conn.isPolling(), false);
  conn.disconnect();
});

/* ---------------- item 6: initial load and switchToMcp ---------------- */

test('initial load: the first poll after a successful handshake fails → Local retrying, candidate closed and never exposed, backoff armed; recovery via switchToMcp', async () => {
  const { conn, sched, ref } = setup();
  ref.boardGates = [];
  const p = conn.connect();
  await settle(() => ref.boardGates.length === 1);
  const candidate = ref.providers[0];
  assert.equal(conn.getProvider(), null, 'candidate private during the first poll');
  ref.boardGates[0].resolve(FAIL);
  await quietly(() => p);

  const st = conn.getState();
  assert.equal(st.provider, 'local');
  assert.equal(st.reconnecting, true);
  assert.equal(st.indicator, mc.LOCAL_RETRYING_INDICATOR);
  assert.equal(conn.getProvider(), null, 'the failed candidate is not the provider');
  assert.ok(candidate.disconnects >= 1, 'and it was closed');
  assert.equal(conn.isPolling(), false);
  assert.equal(sched.count('backoff'), 1, 'the retry loop runs');

  ref.boardGates = null;
  await sched.fire('backoff');
  assert.equal(conn.getState().serverReachable, true, 'server reachable → App decides');
  await conn.switchToMcp();
  assert.ok(isConnected(conn.getState()));
  assert.equal(sched.count('poll'), 1);
  conn.disconnect();
});

test('switchToMcp: the parked provider stays private through its first poll; a failed first poll returns to the retry loop', async () => {
  const { conn, sched, ref } = setup();
  ref.failConnect = 'unreachable';
  await quietly(() => conn.connect());
  ref.failConnect = null;
  await sched.fire('backoff');
  assert.equal(conn.getState().serverReachable, true);
  const parked = last(ref.providers);

  ref.boardGates = [];
  const sw = conn.switchToMcp();
  await settle(() => ref.boardGates.length === 1);
  assert.equal(conn.getProvider(), null, 'private during the switch first poll');
  assert.equal(isConnected(conn.getState()), false);
  assert.equal(mc.retryControl(conn.getState()).disabled, true, 'Retry now disabled while the switch attempt runs');
  ref.boardGates[0].resolve(FAIL);
  await quietly(() => sw);

  const st = conn.getState();
  assert.equal(st.provider, 'local');
  assert.equal(st.reconnecting, true, 'back in the retry loop');
  assert.equal(conn.getProvider(), null);
  assert.ok(parked.disconnects >= 1, 'the parked candidate was closed');
  assert.equal(conn.isPolling(), false);
  assert.equal(sched.count('backoff'), 1);
  conn.disconnect();
});

/* ======================= KBT-LH1 (lifecycle hardening, round 2) ======================= */

const ENABLED = Object.freeze({ visible: true, disabled: false, label: 'retry' });
const states = (log, from = 0) => log.slice(from).filter((e) => e.type === 'state').map((e) => e.st);
const downErr = () => Object.assign(new Error('down'), { code: 'unreachable' });

/** After a timed-out first poll of a MID-SESSION reconnect: the full sequence. */
function assertTimedOutReconnect(conn, sched, candidate, label) {
  const st = conn.getState();
  assert.equal(st.provider, 'mcp', `${label}: the board keeps its last-known MCP data`);
  assert.equal(st.reconnecting, true, `${label}: still reconnecting`);
  assert.equal(st.attempting, false, `${label}: the attempt has ended`);
  assert.equal(conn.isAttempting(), false, `${label}: no live attempt`);
  assert.ok(candidate.disconnects >= 1, `${label}: the timed-out candidate was closed`);
  assert.equal(conn.getProvider(), null, `${label}: the candidate never became the provider`);
  assert.equal(conn.isPolling(), false, `${label}: no poll timer`);
  assert.equal(sched.count('poll'), 0, `${label}: no poll timer armed`);
  assert.equal(sched.count('backoff'), 1, `${label}: exactly one backoff timer armed`);
  assert.equal(sched.count('ping'), 0, `${label}: no timeout left pending`);
  assert.deepEqual(mc.retryControl(st), ENABLED, `${label}: Retry now re-enabled`);
}

/** The next backoff attempt succeeds: connected, one poll timer, a fresh snapshot. */
async function assertRecoversOnNextBackoff(conn, sched, ref, log) {
  ref.boardGates = null;
  ref.listGates = null;
  const before = applies(log);
  await sched.fire('backoff');
  assert.ok(isConnected(conn.getState()), 'the next attempt recovers');
  assert.equal(conn.getProvider(), last(ref.providers));
  assert.equal(sched.count('poll'), 1, 'exactly one poll timer');
  assert.equal(sched.count('backoff'), 0, 'no backoff left');
  assert.equal(applies(log), before + 1, 'a fresh snapshot was applied');
}

/* ---- item 1: KBT-LH1-N2 — the first poll has the handshake's timeout ---- */

test('KBT-LH1-N2: a HANGING first-poll board_get times out → candidate closed, still reconnecting, exactly one backoff, Retry now re-enabled; the next attempt recovers with one poll timer', async () => {
  const { conn, sched, ref, log, run, candidate } = await firstPollWindow();
  assert.deepEqual(mc.retryControl(conn.getState()), { visible: true, disabled: true, label: mc.RETRY_BUSY_LABEL }, 'attempt live: Retry now disabled');
  assert.equal(sched.count('ping'), 1, 'the hanging board_get carries a timeout');
  const before = applies(log);

  await quietly(async () => { await sched.fire('ping'); await run; });
  assertTimedOutReconnect(conn, sched, candidate, 'board_get timeout');

  // The hung call answering late changes nothing.
  ref.boardGates[0].resolve();
  await settle();
  assert.equal(applies(log), before, 'the late board_get result is not applied');
  assert.equal(conn.getState().reconnecting, true);
  assert.equal(sched.count('backoff'), 1, 'still exactly one backoff timer');

  await assertRecoversOnNextBackoff(conn, sched, ref, log);
  conn.disconnect();
});

test('KBT-LH1-N2: a HANGING first-poll card_list (board_get answered) times out → the same sequence; the next attempt recovers with one poll timer', async () => {
  const { conn, sched, ref, log } = await reconnectingCtx();
  ref.listGates = [];
  const run = sched.fire('backoff');
  await settle(() => ref.listGates.length === 1);
  assert.equal(ref.listGates.length, 1, 'handshake and board_get done, card_list parked');
  const candidate = last(ref.providers);
  assert.equal(candidate.boardCalls, 1, 'board_get answered');
  assert.equal(conn.isAttempting(), true);
  assert.equal(mc.retryControl(conn.getState()).disabled, true, 'attempt live: Retry now disabled');
  assert.equal(sched.count('ping'), 1, 'the hanging card_list carries a timeout');
  const before = applies(log);

  await quietly(async () => { await sched.fire('ping'); await run; });
  assertTimedOutReconnect(conn, sched, candidate, 'card_list timeout');

  ref.listGates[0].resolve();
  await settle();
  assert.equal(applies(log), before, 'the late card_list result is not applied');

  await assertRecoversOnNextBackoff(conn, sched, ref, log);
  conn.disconnect();
});

test('KBT-LH1-N2: initial connect whose first-poll board_get hangs times out → Local retrying, one backoff, Retry now enabled; recovery via the switch', async () => {
  const { conn, sched, ref } = setup();
  ref.boardGates = [];
  const p = conn.connect();
  await settle(() => ref.boardGates.length === 1);
  const candidate = ref.providers[0];
  assert.equal(sched.count('ping'), 1, 'the first poll carries a timeout');
  await quietly(async () => { await sched.fire('ping'); await p; });

  const st = conn.getState();
  assert.equal(st.provider, 'local');
  assert.equal(st.reconnecting, true);
  assert.equal(st.indicator, mc.LOCAL_RETRYING_INDICATOR);
  assert.equal(st.error && st.error.code, 'timeout');
  assert.ok(candidate.disconnects >= 1, 'candidate closed');
  assert.equal(conn.getProvider(), null);
  assert.equal(sched.count('backoff'), 1, 'exactly one backoff timer');
  assert.equal(sched.count('poll'), 0);
  assert.deepEqual(mc.retryControl(st), ENABLED, 'Retry now re-enabled');

  ref.boardGates = null;
  await sched.fire('backoff');
  assert.equal(conn.getState().serverReachable, true);
  await conn.switchToMcp();
  assert.ok(isConnected(conn.getState()));
  assert.equal(sched.count('poll'), 1, 'exactly one poll timer');
  conn.disconnect();
});

/** On the Local path after a timed-out first poll: Local retrying, the full sequence. */
function assertTimedOutLocal(conn, sched, candidate, label) {
  const st = conn.getState();
  assert.equal(st.provider, 'local', `${label}: Local`);
  assert.equal(st.reconnecting, true, `${label}: in the Local retry loop`);
  assert.equal(st.indicator, mc.LOCAL_RETRYING_INDICATOR, `${label}: Local retrying`);
  assert.equal(st.error && st.error.code, 'timeout', `${label}: the timeout is the error`);
  assert.equal(st.attempting, false, `${label}: the attempt has ended`);
  assert.equal(conn.isAttempting(), false, `${label}: no live attempt`);
  assert.ok(candidate.disconnects >= 1, `${label}: the timed-out candidate was closed`);
  assert.equal(conn.getProvider(), null, `${label}: never the provider`);
  assert.equal(sched.count('poll'), 0, `${label}: no poll timer`);
  assert.equal(sched.count('backoff'), 1, `${label}: exactly one backoff timer`);
  assert.equal(sched.count('ping'), 0, `${label}: no timeout left pending`);
  assert.deepEqual(mc.retryControl(st), ENABLED, `${label}: Retry now re-enabled`);
}

test('KBT-LH1-N2: initial connect whose first-poll card_list hangs (board_get answered) times out → the full Local sequence; a hanging switch first poll too; then recovery with one poll timer and a fresh snapshot', async () => {
  const { conn, sched, ref, log } = setup();
  ref.listGates = [];
  const p = conn.connect();
  await settle(() => ref.listGates.length === 1);
  const candidate = ref.providers[0];
  assert.equal(candidate.boardCalls, 1, 'board_get answered');
  assert.equal(sched.count('ping'), 1, 'the hanging card_list carries a timeout');
  await quietly(async () => { await sched.fire('ping'); await p; });
  assertTimedOutLocal(conn, sched, candidate, 'initial card_list timeout');
  ref.listGates[0].resolve();
  await settle();
  assert.equal(applies(log), 0, 'the late card_list result is not applied');

  // The background attempt parks the server as reachable; the SWITCH's first poll hangs.
  ref.listGates = null;
  await sched.fire('backoff');
  assert.equal(conn.getState().serverReachable, true);
  const parked = last(ref.providers);
  ref.boardGates = [];
  const sw = conn.switchToMcp();
  await settle(() => ref.boardGates.length === 1);
  assert.equal(sched.count('ping'), 1, 'the switch first poll carries a timeout');
  assert.deepEqual(mc.retryControl(conn.getState()), { visible: true, disabled: true, label: mc.RETRY_CONNECTING_LABEL }, 'switch live: disabled');
  await quietly(async () => { await sched.fire('ping'); await sw; });
  assertTimedOutLocal(conn, sched, parked, 'switch board_get timeout');

  // Recovery: the next background attempt finds it reachable, the switch succeeds.
  ref.boardGates = null;
  await sched.fire('backoff');
  assert.equal(conn.getState().serverReachable, true);
  await conn.switchToMcp();
  assert.ok(isConnected(conn.getState()), 'connected');
  assert.equal(conn.getProvider(), last(ref.providers));
  assert.equal(sched.count('poll'), 1, 'exactly one poll timer');
  assert.equal(sched.count('backoff'), 0, 'no backoff left');
  assert.equal(applies(log), 1, 'a fresh snapshot was applied');
  conn.disconnect();
});

/* ---- item 2: KBT-LH1-S5/N1 — Retry now from Local (MCP unavailable); button ⇔ action ---- */

/** Local (MCP unavailable): connected, then a user op fails unreachable (no poll in flight). */
async function localUnavailableCtx() {
  const ctx = setup();
  await ctx.conn.connect();
  await assert.rejects(ctx.conn.getProvider().opFatal('unreachable'));
  const st = ctx.conn.getState();
  assert.equal(st.indicator, mc.MCP_UNAVAILABLE_INDICATOR, 'Local (MCP unavailable)');
  assert.equal(st.reconnecting, false);
  assert.equal(ctx.sched.count('backoff'), 0, 'no automatic retry loop');
  return ctx;
}

test('KBT-LH1-S5/N1: in Local (MCP unavailable) Retry now starts a fresh single attempt; a second Retry now while it runs does nothing; success connects with one poll timer', async () => {
  const { conn, sched, ref } = await localUnavailableCtx();
  assert.deepEqual(mc.retryControl(conn.getState()), ENABLED, 'the button is enabled');
  const made = ref.providers.length;
  ref.connectGates = [];
  const p = conn.retryNow();
  await settle(() => ref.connectGates.length === 1);
  assert.equal(ref.providers.length, made + 1, 'Retry now started an attempt');
  assert.equal(conn.isAttempting(), true);
  assert.deepEqual(mc.retryControl(conn.getState()), { visible: true, disabled: true, label: mc.RETRY_CONNECTING_LABEL });
  await conn.retryNow();
  await conn.retry();
  await settle();
  assert.equal(ref.providers.length, made + 1, 'no second attempt');
  assert.equal(ref.maxConnects, 1, 'never two handshakes');
  ref.connectGates[0].resolve();
  await p;
  assert.ok(isConnected(conn.getState()));
  assert.equal(sched.count('poll'), 1, 'exactly one poll timer');
  conn.disconnect();
});

/* Button ⇔ action, per controller state (KBT-LH1-S5/N1). */

/** Enabled, and Retry now starts exactly one attempt (parked on its handshake).
 *  Returns { p } — the attempt's promise WRAPPED: an async function returning the bare
 *  promise would adopt it, and awaiting the helper would wait for the parked attempt. */
async function retryActs(ctx, label) {
  const { conn, ref } = ctx;
  assert.deepEqual(mc.retryControl(conn.getState()), ENABLED, `${label}: enabled`);
  const made = ref.providers.length;
  ref.connectGates = [];
  const p = conn.retryNow();
  await settle(() => ref.connectGates.length === 1);
  assert.equal(ref.providers.length, made + 1, `${label}: Retry now started one attempt`);
  assert.equal(conn.isAttempting(), true, `${label}: the attempt is live`);
  return { p };
}
/** Not enabled, and Retry now changes nothing. */
async function retryInert(ctx, label, expectControl) {
  const { conn, ref } = ctx;
  const ctl = mc.retryControl(conn.getState());
  if (expectControl) assert.deepEqual(ctl, expectControl, `${label}: control`);
  else assert.deepEqual(ctl, { visible: false, disabled: true, label: 'retry' }, `${label}: no control`);
  const made = ref.providers.length;
  const before = conn.getState();
  await conn.retryNow();
  await settle();
  const after = conn.getState();
  assert.equal(ref.providers.length, made, `${label}: Retry now started nothing`);
  for (const k of ['provider', 'reconnecting', 'attempting', 'indicator', 'serverReachable', 'fallback']) {
    assert.deepEqual(after[k], before[k], `${label}: ${k} unchanged`);
  }
}
const BUSY_MCP = Object.freeze({ visible: true, disabled: true, label: 'reconnecting…' });
const BUSY_LOCAL = Object.freeze({ visible: true, disabled: true, label: 'connecting…' });

test('KBT-LH1-S5/N1 button ⇔ action: no MCP target → no control, Retry now inert', async () => {
  const sched = scheduler();
  const conn = mc.createMcpConnection({ config: { data_source: 'auto' }, makeProvider: () => { throw new Error('never'); }, schedule: sched.schedule, cancel: sched.cancel });
  await conn.connect();
  await retryInert({ conn, ref: { providers: [] } }, 'no MCP target');
});

test('KBT-LH1-S5/N1 button ⇔ action: pristine, first connect live, connected, disposed → no control, Retry now inert', async () => {
  {
    const ctx = setup();
    await retryInert(ctx, 'pristine before connect');
    ctx.ref.connectGates = [];
    const p = ctx.conn.connect();
    await settle(() => ctx.ref.connectGates.length === 1);
    await retryInert(ctx, 'first connect from pristine Local');
    ctx.ref.connectGates[0].resolve();
    await p;
    ctx.ref.connectGates = null;
    await retryInert(ctx, 'connected');
    ctx.conn.disconnect();
    await retryInert(ctx, 'disposed');
  }
});

test('KBT-LH1-S5/N1 button ⇔ action: mid-session reconnecting — waiting: enabled and acts; attempt live: disabled "reconnecting…" and inert', async () => {
  const ctx = await reconnectingCtx();
  const { p } = await retryActs(ctx, 'mid-session reconnecting, waiting');
  await retryInert(ctx, 'mid-session reconnect attempt live', BUSY_MCP);
  ctx.ref.connectGates[0].resolve(downErr());
  await quietly(() => p);
  assert.deepEqual(mc.retryControl(ctx.conn.getState()), ENABLED, 'failed → waiting again: enabled');
  ctx.conn.disconnect();
});

test('KBT-LH1-S5/N1 button ⇔ action: Local retry loop — waiting acts; attempt live, server reachable and switch live are inert', async () => {
  const ctx = setup();
  ctx.ref.failConnect = 'unreachable';
  await quietly(() => ctx.conn.connect());
  ctx.ref.failConnect = null;
  const { p } = await retryActs(ctx, 'Local retry loop, waiting');
  await retryInert(ctx, 'Local retry-loop attempt live', BUSY_LOCAL);
  ctx.ref.connectGates[0].resolve();
  await p;
  ctx.ref.connectGates = null;
  assert.equal(ctx.conn.getState().serverReachable, true);
  await retryInert(ctx, 'server reachable (the switch is the action)');
  ctx.ref.boardGates = [];
  const sw = ctx.conn.switchToMcp();
  await settle(() => ctx.ref.boardGates.length === 1);
  await retryInert(ctx, 'switch attempt live', BUSY_LOCAL);
  ctx.ref.boardGates[0].resolve();
  await sw;
  assert.ok(isConnected(ctx.conn.getState()));
  ctx.conn.disconnect();
});

test('KBT-LH1-S5/N1 button ⇔ action: auth-rejected acts; its attempt live is inert', async () => {
  const ctx = setup();
  ctx.ref.failConnect = 'auth';
  await ctx.conn.connect();
  ctx.ref.failConnect = null;
  assert.equal(ctx.conn.getState().indicator, mc.AUTH_REJECTED_INDICATOR);
  const { p } = await retryActs(ctx, 'auth-rejected');
  await retryInert(ctx, 'attempt from auth-rejected live', BUSY_LOCAL);
  ctx.ref.connectGates[0].resolve();
  await p;
  assert.ok(isConnected(ctx.conn.getState()));
  ctx.conn.disconnect();
});

test('KBT-LH1-S5/N1 button ⇔ action: Local (MCP unavailable) acts; its attempt live is inert', async () => {
  const ctx = await localUnavailableCtx();
  const { p } = await retryActs(ctx, 'Local (MCP unavailable)');
  await retryInert(ctx, 'attempt from Local (MCP unavailable) live', BUSY_LOCAL);
  ctx.ref.connectGates[0].resolve();
  await p;
  assert.ok(isConnected(ctx.conn.getState()));
  ctx.conn.disconnect();
});

/* ---- item 3: KBT-LH1-S6/N5 — a connecting indicator; one label ---- */

test('KBT-LH1-S6/N5: the initial connect from pristine Local shows "Local (MCP connecting…)" until the first snapshot is applied', async () => {
  const { conn, ref, log } = setup();
  ref.boardGates = [];
  const p = conn.connect();
  await settle(() => ref.boardGates.length === 1);
  const st = conn.getState();
  assert.equal(st.indicator, mc.LOCAL_CONNECTING_INDICATOR, 'connecting indicator while the attempt runs');
  assert.equal(st.attempting, true);
  assert.equal(st.provider, 'local');
  assert.equal(last(log).type, 'state', 'the connecting state was emitted');
  assert.equal(last(log).st.indicator, mc.LOCAL_CONNECTING_INDICATOR);
  assert.equal(mc.retryControl(st).visible, false, 'no retry control: nothing has failed yet');

  ref.boardGates[0].resolve();
  await p;
  const applyAt = log.findIndex((e) => e.type === 'apply');
  const before = log.slice(0, applyAt).filter((e) => e.type === 'state');
  assert.ok(before.length >= 1, 'a state was emitted before the snapshot');
  for (const e of before) assert.equal(e.st.indicator, mc.LOCAL_CONNECTING_INDICATOR, 'connecting until the snapshot is applied');
  assert.equal(conn.getState().indicator, mc.mcpIndicator('Fake'), 'then connected');
  conn.disconnect();
});

test('KBT-LH1-S6/N5: during the switch and every Local-origin attempt the indicator and the Retry now button use ONE label ("connecting…"), never "reconnecting…" beside it', async () => {
  const { conn, sched, ref } = setup();
  const view = () => { const st = conn.getState(); return { st, ctl: mc.retryControl(st) }; };
  const assertOneLabel = (label) => {
    const { st, ctl } = view();
    assert.equal(st.indicator, mc.LOCAL_CONNECTING_INDICATOR, `${label}: indicator`);
    assert.equal(ctl.label, mc.RETRY_CONNECTING_LABEL, `${label}: button label`);
    assert.doesNotMatch(`${st.indicator} ${ctl.label}`, /reconnecting/, `${label}: no "reconnecting…" beside "connecting"`);
  };
  ref.failConnect = 'unreachable';
  await quietly(() => conn.connect());
  ref.failConnect = null;
  ref.connectGates = [];
  const run = sched.fire('backoff');                     // Local retry-loop attempt
  await settle(() => ref.connectGates.length === 1);
  assertOneLabel('Local retry-loop attempt');
  ref.connectGates[0].resolve();
  await run;
  ref.connectGates = null;
  assert.equal(conn.getState().serverReachable, true);
  ref.boardGates = [];
  const sw = conn.switchToMcp();                         // the switch
  await settle(() => ref.boardGates.length === 1);
  assertOneLabel('switch');
  ref.boardGates[0].resolve();
  await sw;
  assert.ok(isConnected(conn.getState()));
  conn.disconnect();
});

/* ---- item 4: KBT-LH1-S1/N4 — a parked user-op failure outranks a poll's third strike ---- */

test('KBT-LH1-S1/N4: with two prior strikes, a user op\'s unreachable parked behind a poll that then fails (3rd strike) → Local (MCP unavailable), not reconnecting', async () => {
  const { conn, sched, ref } = setup();
  await conn.connect();
  ref.failBoard = 'unreachable';
  await quietly(async () => { await sched.fire('poll'); await sched.fire('poll'); });   // strikes 1, 2
  ref.failBoard = null;
  assert.equal(conn.isReconnecting(), false, 'two strikes tolerated');
  ref.boardGates = [];
  const tick = sched.fire('poll');
  await settle(() => ref.boardGates.length === 1);
  await assert.rejects(conn.getProvider().opFatal('unreachable'));   // the user op fails, parked
  ref.boardGates[0].resolve(FAIL);                                     // the poll fails: strike 3
  await quietly(() => tick);
  const st = conn.getState();
  assert.equal(st.provider, 'local', 'the user op\'s verdict wins');
  assert.equal(st.indicator, mc.MCP_UNAVAILABLE_INDICATOR);
  assert.equal(st.reconnecting, false, 'not reconnecting');
  assert.equal(conn.isReconnecting(), false);
  assert.equal(sched.count('backoff'), 0, 'no reconnect loop');
  assert.equal(sched.count('poll'), 0, 'no poll timer');
  assert.deepEqual(mc.retryControl(st), ENABLED, 'Retry now offered (and works — see S5/N1)');
  conn.disconnect();
});

/* ---- item 5: KBT-LH1-N3 — no flip between Local and MCP-reconnecting ---- */

test('KBT-LH1-N3: a retry from auth-rejected (after a mid-session 401) that fails stays on the Local retry path — no MCP-reconnecting state, no MCP model — through the next backoff ticks', async () => {
  const { conn, sched, ref, log } = setup();
  await conn.connect();
  ref.failBoard = 'auth';
  await quietly(() => sched.fire('poll'));
  ref.failBoard = null;
  assert.equal(conn.getState().indicator, mc.AUTH_REJECTED_INDICATOR, 'auth-rejected after being connected');
  const mark = log.length;
  const appliesBefore = applies(log);

  ref.failConnect = 'unreachable';
  await quietly(() => conn.retryNow());
  assert.equal(conn.getState().indicator, mc.LOCAL_RETRYING_INDICATOR, 'the failed retry → Local retrying');
  assert.equal(sched.count('backoff'), 1);
  await quietly(() => sched.fire('backoff'));            // the next tick fails too
  assert.equal(conn.getState().indicator, mc.LOCAL_RETRYING_INDICATOR, 'still Local retrying after the tick');
  assert.equal(sched.count('backoff'), 1);
  ref.failConnect = null;
  await sched.fire('backoff');                           // the server is back
  assert.equal(conn.getState().serverReachable, true, 'reachable → the App decides (Local path)');

  for (const st of states(log, mark)) {
    assert.equal(st.provider, 'local', `never an MCP state on the Local path (saw "${st.indicator}")`);
    assert.doesNotMatch(st.indicator, /^MCP:/);
  }
  assert.equal(applies(log), appliesBefore, 'no MCP model was applied');
  conn.disconnect();
});

test('KBT-LH1-N3: a retry from Local (MCP unavailable) that fails stays on the Local retry path through the next backoff tick', async () => {
  const { conn, sched, ref, log } = await localUnavailableCtx();
  const mark = log.length;
  const appliesBefore = applies(log);
  ref.failConnect = 'unreachable';
  await quietly(() => conn.retryNow());
  assert.equal(conn.getState().indicator, mc.LOCAL_RETRYING_INDICATOR);
  await quietly(() => sched.fire('backoff'));
  assert.equal(conn.getState().indicator, mc.LOCAL_RETRYING_INDICATOR, 'still Local retrying after the tick');
  for (const st of states(log, mark)) assert.equal(st.provider, 'local', `never an MCP state (saw "${st.indicator}")`);
  assert.equal(applies(log), appliesBefore, 'no MCP model applied');
  conn.disconnect();
});

test('KBT-LH1-N3: conn.retry() during mid-session reconnecting is a no-op while an attempt is live, never collapses to Local (also when it fails), and the next tick stays MCP-reconnecting', async () => {
  const { conn, sched, ref, log } = await reconnectingCtx();
  const mark = log.length;
  // retry() while an attempt is live → nothing
  ref.connectGates = [];
  const run = sched.fire('backoff');
  await settle(() => ref.connectGates.length === 1);
  const made = ref.providers.length;
  await conn.retry();
  await conn.connect();
  await settle();
  assert.equal(ref.providers.length, made, 'retry()/connect() started no second attempt');
  ref.connectGates[0].resolve(downErr());
  await quietly(() => run);
  ref.connectGates = null;
  // retry() in the backoff wait → the next reconnect attempt now; it fails
  ref.failConnect = 'unreachable';
  await quietly(() => conn.retry());
  let st = conn.getState();
  assert.equal(st.provider, 'mcp', 'still the MCP board');
  assert.equal(st.reconnecting, true, 'still reconnecting');
  assert.equal(sched.count('backoff'), 1, 'one backoff timer');
  await quietly(() => sched.fire('backoff'));            // the next tick fails too
  st = conn.getState();
  assert.equal(st.provider, 'mcp');
  assert.equal(st.reconnecting, true);
  for (const s of states(log, mark)) assert.equal(s.provider, 'mcp', `never collapsed to Local (saw "${s.indicator}")`);
  ref.failConnect = null;
  await conn.retry();
  assert.ok(isConnected(conn.getState()), 'retry() recovers once the server is back');
  assert.equal(sched.count('poll'), 1);
  conn.disconnect();
});

/* ---- item 6: Neon one-liners ---- */

test('KBT-LH1 (Neon): degradeOnFatal ignores a fatal with no current provider — a 401 raised while a candidate is still being built does not auth-reject', async () => {
  const { conn, sched, ref } = setup();
  ref.fatalOnBuild = 'auth';
  await conn.connect();
  ref.fatalOnBuild = null;
  const st = conn.getState();
  assert.notEqual(st.indicator, mc.AUTH_REJECTED_INDICATOR, 'not auth-rejected by a source-less fatal');
  assert.ok(isConnected(st), 'the attempt completed');
  assert.equal(sched.count('poll'), 1);
  // and the same during a mid-session reconnect attempt (no current provider)
  ref.failBoard = 'unreachable';
  await quietly(async () => { for (let i = 0; i < 3; i += 1) await sched.fire('poll'); });
  ref.failBoard = null;
  ref.fatalOnBuild = 'auth';
  await sched.fire('backoff');
  ref.fatalOnBuild = null;
  assert.ok(isConnected(conn.getState()), 'the reconnect completed');
  conn.disconnect();
});

test('KBT-LH1 (Neon): promote() arms the poll timer before "connected" is emitted (initial connect and recovery)', async () => {
  const { conn, sched, ref } = setup();
  const seen = [];
  conn.subscribe((st) => { if (isConnected(st)) seen.push({ polling: conn.isPolling(), timers: sched.count('poll') }); });
  await conn.connect();
  ref.failBoard = 'unreachable';
  await quietly(async () => { for (let i = 0; i < 3; i += 1) await sched.fire('poll'); });
  ref.failBoard = null;
  await sched.fire('backoff');
  assert.equal(seen.length, 2, 'connected twice');
  for (const s of seen) assert.deepEqual(s, { polling: true, timers: 1 }, 'a subscriber seeing connected sees one poll timer');
  conn.disconnect();
});

/* ---- Neon's missing paths ---- */

test('switchToMcp: the switch attempt\'s first poll fails with 401 → auth-rejected at once, parked candidate closed, no backoff, no poll timer', async () => {
  const { conn, sched, ref } = setup();
  ref.failConnect = 'unreachable';
  await quietly(() => conn.connect());
  ref.failConnect = null;
  await sched.fire('backoff');
  assert.equal(conn.getState().serverReachable, true);
  const parked = last(ref.providers);
  ref.boardGates = [];
  const sw = conn.switchToMcp();
  await settle(() => ref.boardGates.length === 1);
  ref.boardGates[0].resolve(FAIL_AUTH);
  await quietly(() => sw);
  const st = conn.getState();
  assert.equal(st.indicator, mc.AUTH_REJECTED_INDICATOR);
  assert.equal(st.error && st.error.code, 'auth');
  assert.equal(conn.getProvider(), null);
  assert.ok(parked.disconnects >= 1, 'the parked candidate was closed');
  assert.equal(sched.count('backoff'), 0, 'no backoff hiding the token error');
  assert.equal(sched.count('poll'), 0);
  assert.deepEqual(mc.retryControl(st), ENABLED, 'explicit retry offered');
  conn.disconnect();
});

test('list() failing after getBoard() succeeds — in a reconnect first poll: candidate closed, still reconnecting, backoff armed, then recovery', async () => {
  const { conn, sched, ref, log } = await reconnectingCtx();
  ref.failList = 'unreachable';
  await quietly(() => sched.fire('backoff'));
  const candidate = last(ref.providers);
  assert.equal(candidate.boardCalls, 1, 'board_get succeeded');
  assert.equal(candidate.listCalls, 1, 'card_list was called and failed');
  const st = conn.getState();
  assert.equal(st.provider, 'mcp');
  assert.equal(st.reconnecting, true);
  assert.ok(candidate.disconnects >= 1);
  assert.equal(conn.getProvider(), null);
  assert.equal(sched.count('backoff'), 1);
  assert.equal(sched.count('poll'), 0);
  ref.failList = null;
  await assertRecoversOnNextBackoff(conn, sched, ref, log);
  conn.disconnect();
});

test('list() failing after getBoard() succeeds — at initial connect → Local retrying; in background polls → strikes, the 3rd enters reconnecting', async () => {
  {
    const { conn, sched, ref } = setup();
    ref.failList = 'unreachable';
    await quietly(() => conn.connect());
    const st = conn.getState();
    assert.equal(st.provider, 'local');
    assert.equal(st.indicator, mc.LOCAL_RETRYING_INDICATOR);
    assert.ok(ref.providers[0].disconnects >= 1);
    assert.equal(sched.count('backoff'), 1);
    conn.disconnect();
  }
  {
    const { conn, sched, ref } = setup();
    await conn.connect();
    ref.failList = 'unreachable';
    await quietly(async () => { await sched.fire('poll'); await sched.fire('poll'); });
    assert.equal(conn.isReconnecting(), false, 'two list() strikes tolerated');
    assert.ok(isConnected(conn.getState()));
    await quietly(() => sched.fire('poll'));
    assert.equal(conn.isReconnecting(), true, 'the 3rd list() failure enters reconnecting');
    assert.equal(sched.count('backoff'), 1);
    ref.failList = null;
    await sched.fire('backoff');
    assert.ok(isConnected(conn.getState()));
    assert.equal(sched.count('poll'), 1);
    conn.disconnect();
  }
});

/* ======================= KBT-LH2 (lifecycle hardening, round 3) ======================= */

test('KBT-LH2-N2: a newer successful poll clears the strike-limit mark — older poll with a parked fatal, newer poll hits strike 3, a third poll succeeds, then the older poll settles → still connected', async () => {
  const { conn, sched, ref, log } = setup();
  await conn.connect();
  ref.failBoard = 'unreachable';
  await quietly(async () => { await sched.fire('poll'); await sched.fire('poll'); });   // strikes 1, 2
  ref.failBoard = null;
  assert.equal(conn.isReconnecting(), false, 'two strikes tolerated');
  ref.boardGates = [];
  const pollA = conn.pollNow();                       // the OLDER poll
  await settle(() => ref.boardGates.length === 1);
  ref.boardGates[0].resolve(FAIL_LATE);               // its fatal is parked; its throw waits
  await settle(() => ref.throwGates.length === 1);
  const pollB = conn.pollNow();                       // newer: its failure is strike 3
  await settle(() => ref.boardGates.length === 2);
  ref.boardGates[1].resolve(FAIL);
  await quietly(() => assert.rejects(pollB));
  assert.equal(conn.isReconnecting(), false, 'strike 3 waits on the parked fatal');
  const before = applies(log);
  const pollC = conn.pollNow();                       // newest: succeeds
  await settle(() => ref.boardGates.length === 3);
  ref.boardGates[2].resolve();
  await pollC;
  assert.equal(applies(log), before + 1, 'the newest poll published');
  ref.throwGates[0].resolve();                        // the older poll now throws and settles
  await quietly(() => assert.rejects(pollA));
  await settle();
  const st = conn.getState();
  assert.ok(isConnected(st), `the board stays connected (saw "${st.indicator}")`);
  assert.equal(conn.isReconnecting(), false, 'no reconnecting from a strike limit a newer clean poll cleared');
  assert.ok(conn.getProvider(), 'the provider is still current');
  assert.equal(sched.count('backoff'), 0, 'no backoff armed');
  assert.equal(sched.count('poll'), 1, 'still one poll timer');
  conn.disconnect();
});

test('KBT-LH2-N1: a first-poll board_get parked across a disconnect, then released → no card_list request and no new timer (reconnect and initial connect)', async () => {
  {
    const { conn, sched, ref, log, run, candidate } = await firstPollWindow();
    ref.listGates = [];                       // a card_list, if sent, would park (and keep its timeout armed)
    const before = applies(log);
    conn.disconnect();
    const made = sched.made();
    ref.boardGates[0].resolve();
    await settle();                           // (not `await run`: a sent card_list would park it)
    assert.equal(candidate.listCalls || 0, 0, 'reconnect: no card_list sent by the torn-down attempt');
    assert.equal(ref.listGates.length, 0, 'reconnect: nothing parked on card_list');
    assert.equal(sched.made(), made, 'reconnect: no new timer armed');
    assert.equal(sched.count('poll') + sched.count('backoff') + sched.count('ping'), 0, 'reconnect: no timers left');
    assert.equal(applies(log), before, 'reconnect: nothing applied');
    assert.ok(candidate.disconnects >= 1, 'reconnect: the candidate was closed');
    await run;                                // the attempt has ended
  }
  {
    const { conn, sched, ref, log } = setup();
    ref.boardGates = [];
    ref.listGates = [];
    const p = conn.connect();
    await settle(() => ref.boardGates.length === 1);
    const candidate = ref.providers[0];
    conn.disconnect();
    const made = sched.made();
    ref.boardGates[0].resolve();
    await settle();
    assert.equal(candidate.listCalls || 0, 0, 'initial: no card_list sent');
    assert.equal(sched.made(), made, 'initial: no new timer armed');
    assert.equal(sched.count('poll') + sched.count('backoff') + sched.count('ping'), 0, 'initial: no timers left');
    assert.equal(applies(log), 0, 'initial: nothing applied');
    assert.ok(candidate.disconnects >= 1, 'initial: the candidate was closed');
    await p;
  }
});

test('KBT-LH2-S4: a subscriber that disconnects on the pristine "connecting" notification → no provider built, no handshake, no timer; on the switch\'s notification → the parked provider is closed, never polled', async () => {
  {
    const { conn, sched, ref, log } = setup();
    conn.subscribe((st) => { if (st.attempting) conn.disconnect(); });
    await conn.connect();
    await settle();
    assert.equal(ref.providers.length, 0, 'no provider constructed');
    assert.equal(ref.maxConnects, 0, 'no handshake sent');
    assert.equal(sched.made(), 0, 'no timer armed');
    assert.equal(applies(log), 0);
    assert.equal(conn.isAttempting(), false, 'no live attempt left');
    assert.equal(conn.getProvider(), null);
  }
  {
    const { conn, sched, ref, log } = setup();
    ref.failConnect = 'unreachable';
    await quietly(() => conn.connect());
    ref.failConnect = null;
    await sched.fire('backoff');
    assert.equal(conn.getState().serverReachable, true);
    const parked = last(ref.providers);
    const made = ref.providers.length;
    const timers = sched.made();
    conn.subscribe((st) => { if (st.attempting) conn.disconnect(); });
    await conn.switchToMcp();
    await settle();
    assert.equal(parked.boardCalls, 0, 'switch: the parked provider was never polled');
    assert.ok(parked.disconnects >= 1, 'switch: the parked provider was closed');
    assert.equal(ref.providers.length, made, 'switch: no new provider');
    assert.equal(sched.made(), timers, 'switch: no new timer');
    assert.equal(applies(log), 0);
    assert.equal(conn.isAttempting(), false);
  }
});

/* ======================= KBT-LH1-S3: teardown while an attempt is live ======================= */

const timersLeft = (sched) => sched.count('ping') + sched.count('poll') + sched.count('backoff');

/** Disconnect while the live attempt's call is parked on `gate`: the candidate is closed at
 *  once and the attempt ends; the call answering late (with `late`) then changes nothing. */
async function assertTeardownClosesCandidate({ conn, sched, ref, log }, run, gate, late, label) {
  const candidate = last(ref.providers);
  const requests = () => `${ref.providers.length} providers, ${candidate.boardCalls} board_get, ${candidate.listCalls || 0} card_list`;
  const sent = requests();
  const rejections = [];
  const onRejection = (e) => rejections.push(e);
  process.on('unhandledRejection', onRejection);
  try {
    assert.equal(candidate.disconnects, 0, `${label}: the candidate is open`);
    assert.equal(sched.count('ping'), 1, `${label}: the pending call carries a timeout`);
    let ended = false;
    run.then(() => { ended = true; });

    conn.disconnect();
    assert.equal(candidate.disconnects, 1, `${label}: closed at once, its call still pending`);
    assert.equal(timersLeft(sched), 0, `${label}: no timer left`);
    await settle(() => ended);
    assert.equal(ended, true, `${label}: the attempt ended without waiting for its call`);

    const before = { notified: log.length, made: sched.made(), state: conn.getState() };
    gate.resolve(late);
    await settle();
    assert.deepEqual({ notified: log.length, made: sched.made(), state: conn.getState() }, before, `${label}: the late answer changed nothing`);
    assert.equal(candidate.disconnects, 1, `${label}: and closed nothing again`);
    assert.equal(requests(), sent, `${label}: no request after the disconnect`);
    assert.equal(conn.getProvider(), null, `${label}: no provider`);
    assert.deepEqual(rejections, [], `${label}: no unhandled rejection`);
  } finally {
    process.off('unhandledRejection', onRejection);
  }
}

/** Park a call of a live attempt (gates: 'connectGates' | 'boardGates' | 'listGates'), from
 *  the initial connect and from a mid-session reconnect, then tear it down. */
async function teardownDuring(gates, lateAnswers, label) {
  for (const late of lateAnswers) {
    for (const from of ['initial connect', 'mid-session reconnect']) {
      const ctx = from === 'initial connect' ? setup() : await reconnectingCtx();
      ctx.ref[gates] = [];
      const run = from === 'initial connect' ? ctx.conn.connect() : ctx.sched.fire('backoff');
      await settle(() => ctx.ref[gates].length === 1);
      const how = late === undefined ? 'late success' : 'late failure';
      await assertTeardownClosesCandidate(ctx, run, ctx.ref[gates][0], late, `${from}, ${label}, ${how}`);
    }
  }
}

test('KBT-LH1-S3: disconnect during the handshake closes the candidate at once', async () => {
  await teardownDuring('connectGates', [undefined, downErr()], 'handshake');
});

test('KBT-LH1-S3: disconnect during the first poll closes the candidate at once', async () => {
  await teardownDuring('boardGates', [undefined, FAIL, FAIL_AUTH], 'board_get');
  await teardownDuring('listGates', [undefined, FAIL, FAIL_AUTH], 'card_list');
});

/* ======================= KBT-LH1-S4: a local edit during the switch ======================= */

/** In the Local retry loop with the server back: the next backoff finds it reachable.
 *  `automatic` adds a subscriber that asks for the automatic switch on every server-reachable
 *  state, as App.jsx does. */
async function recoveredServerCtx({ automatic }) {
  const ctx = setup();
  const { conn, ref } = ctx;
  ref.failConnect = 'unreachable';
  await quietly(() => conn.connect());
  ref.failConnect = null;
  if (automatic) conn.subscribe((st) => { if (st.serverReachable) conn.switchToMcp({ automatic: true }); });
  return ctx;
}

/** An automatic switch, parked on its board_get or card_list. */
async function automaticSwitch(gates) {
  const ctx = await recoveredServerCtx({ automatic: true });
  ctx.ref[gates] = [];
  await ctx.sched.fire('backoff');
  await settle(() => ctx.ref[gates].length === 1);
  assert.equal(ctx.conn.isAttempting(), true, 'the automatic switch is running');
  return { ...ctx, gate: ctx.ref[gates][0], candidate: last(ctx.ref.providers) };
}

/** The switch was stopped: still Local, the switch offered, nothing open, nothing running. */
function assertStoppedSwitch({ conn, sched, ref, log, candidate }, st, label) {
  for (const s of states(log)) assert.equal(s.provider, 'local', `${label}: no MCP state is shown (saw "${s.indicator}")`);
  assert.equal(applies(log), 0, `${label}: no MCP snapshot replaced the board`);
  assert.equal(st.serverReachable, true, `${label}: the switch is offered (saw "${st.indicator}")`);
  assert.equal(st.indicator, mc.LOCAL_SERVER_REACHABLE_INDICATOR, `${label}: indicator`);
  assert.equal(st.attempting, false, `${label}: no attempt shown`);
  assert.equal(mc.retryControl(st).visible, false, `${label}: the switch is the action, not Retry now`);
  assert.equal(candidate.disconnects, 1, `${label}: the candidate was closed`);
  assert.equal(last(ref.providers), candidate, `${label}: no new provider: the switch did not start again`);
  assert.equal(conn.isAttempting(), false, `${label}: no attempt runs`);
  assert.equal(conn.getProvider(), null, `${label}: no provider`);
  assert.equal(timersLeft(sched), 0, `${label}: no timer left`);
}

test('KBT-LH1-S4: a local edit during an automatic switch stops it and offers the switch', async () => {
  for (const [label, gates] of [['during board_get', 'boardGates'], ['during card_list', 'listGates']]) {
    const ctx = await automaticSwitch(gates);
    ctx.conn.notifyLocalEdited();
    const atOnce = ctx.conn.getState();
    const closedAtOnce = ctx.candidate.disconnects;
    ctx.gate.resolve();                                  // the call answers after the edit
    await settle();
    assertStoppedSwitch(ctx, ctx.conn.getState(), label);
    assertStoppedSwitch(ctx, atOnce, `${label}, at once`);
    assert.equal(closedAtOnce, 1, `${label}: closed at once`);
    if (gates === 'boardGates') assert.equal(ctx.candidate.listCalls || 0, 0, `${label}: no card_list sent`);
    ctx.conn.disconnect();
  }
  // Just before the snapshot is applied: card_list has answered, and the edit arrives any
  // number of microtasks later, up to the last one before the snapshot lands.
  let steps = 0;
  for (;; steps += 1) {
    const ctx = await automaticSwitch('listGates');
    ctx.gate.resolve();
    for (let i = 0; i < steps; i += 1) await Promise.resolve();
    if (applies(ctx.log)) { ctx.conn.disconnect(); break; }
    ctx.conn.notifyLocalEdited();
    await settle();
    assertStoppedSwitch(ctx, ctx.conn.getState(), `${steps} microtasks after card_list answered`);
    ctx.conn.disconnect();
  }
  assert.ok(steps > 1, `the edit was tried at several moments before the snapshot (${steps})`);
});

test('KBT-LH1-S4: a switch the user chose carries on after an edit', async () => {
  for (const gates of ['boardGates', 'listGates']) {
    const { conn, sched, ref, log } = await recoveredServerCtx({ automatic: false });
    await sched.fire('backoff');
    const parked = last(ref.providers);
    ref[gates] = [];
    const sw = conn.switchToMcp();
    await settle(() => ref[gates].length === 1);
    conn.notifyLocalEdited();
    assert.equal(conn.isAttempting(), true, `${gates}: the switch is still running`);
    ref[gates][0].resolve();
    await sw;
    assert.ok(isConnected(conn.getState()), `${gates}: connected`);
    assert.equal(conn.getProvider(), parked, `${gates}: on the server found reachable`);
    assert.equal(applies(log), 1, `${gates}: its snapshot was applied`);
    assert.equal(sched.count('poll'), 1, `${gates}: one poll timer`);
    conn.disconnect();
  }
});

test('KBT-LH1-S4: a Switch click after a stopped automatic switch connects', async () => {
  const ctx = await automaticSwitch('boardGates');
  const { conn, sched, ref, log, candidate } = ctx;
  conn.notifyLocalEdited();
  ctx.gate.resolve();
  await settle();
  assertStoppedSwitch(ctx, conn.getState(), 'stopped');

  const sw = conn.switchToMcp();                         // the banner's Switch button
  await settle(() => ref.boardGates.length === 2);
  assert.equal(conn.getState().indicator, mc.LOCAL_CONNECTING_INDICATOR, 'the click connects');
  conn.notifyLocalEdited();                              // the user chose it: an edit does not stop it
  ref.boardGates[1].resolve();
  await sw;
  assert.ok(isConnected(conn.getState()), 'connected');
  assert.notEqual(conn.getProvider(), candidate, 'on a new provider, not the closed one');
  assert.equal(conn.getProvider().disconnects, 0, 'which is open');
  assert.equal(applies(log), 1, 'its snapshot was applied');
  assert.equal(sched.count('poll'), 1, 'one poll timer');
  conn.disconnect();
});

test('KBT-LH1-S4: a Switch click after a stopped automatic switch that fails returns to the Local retry loop', async () => {
  const { conn, sched, ref, gate } = await automaticSwitch('boardGates');
  conn.notifyLocalEdited();
  gate.resolve();
  await settle();
  ref.boardGates = null;
  ref.failConnect = 'unreachable';
  await quietly(() => conn.switchToMcp());
  assert.equal(conn.getState().indicator, mc.LOCAL_RETRYING_INDICATOR);
  assert.equal(sched.count('backoff'), 1, 'one backoff timer');
  assert.equal(conn.isAttempting(), false);
  conn.disconnect();
});

/* ======================= KBT-TS1-S1: the protection outlives a failed Switch click ======================= */

/** An edit stopped the running automatic switch; the switch is offered. */
async function editStoppedSwitch() {
  const ctx = await automaticSwitch('boardGates');
  ctx.conn.notifyLocalEdited();
  ctx.gate.resolve();
  await settle();
  ctx.ref.boardGates = null;
  return ctx;
}
/** An edit was made in the Local retry loop before the server came back; the switch is offered. */
async function editInRetryLoop() {
  const ctx = await recoveredServerCtx({ automatic: true });
  assert.equal(ctx.conn.getState().indicator, mc.LOCAL_RETRYING_INDICATOR, 'in the Local retry loop');
  ctx.conn.notifyLocalEdited();
  await ctx.sched.fire('backoff');
  await settle();
  return ctx;
}
const EDITS = [['an edit that stopped an automatic switch', editStoppedSwitch], ['an edit in the Local retry loop', editInRetryLoop]];

/** Still Local with the switch offered: nothing switched, nothing runs. */
function assertSwitchOffered({ conn, log }, label) {
  const st = conn.getState();
  assert.equal(st.indicator, mc.LOCAL_SERVER_REACHABLE_INDICATOR, `${label}: the switch is offered`);
  assert.equal(conn.isAttempting(), false, `${label}: no switch runs`);
  assert.equal(applies(log), 0, `${label}: no MCP snapshot replaced the board`);
}

test('KBT-TS1-S1: after a failed Switch click the next successful retry offers the switch and does not switch by itself', async () => {
  for (const [label, edited] of EDITS) {
    for (const fail of ['failConnect', 'failBoard']) {
      // After a stopped automatic switch the click connects a new provider, so failConnect
      // fails it at the handshake. After an edit in the retry loop it adopts the parked
      // provider, whose handshake is done: it fails at the first poll in both cases, and
      // failConnect only makes the retry after it fail at the handshake.
      const phase = fail === 'failConnect' && edited === editStoppedSwitch ? 'handshake' : 'first poll';
      const failed = `click failed at the ${phase}${fail === 'failConnect' ? ', then a retry at the handshake' : ''}`;
      const ctx = await edited();
      const { conn, sched, ref } = ctx;
      assertSwitchOffered(ctx, `${label}, before the click`);
      ref.failConnect = fail === 'failConnect' ? 'unreachable' : null;
      ref.failBoard = 'unreachable';
      await quietly(() => conn.switchToMcp());                // the click fails
      assert.equal(conn.getState().indicator, mc.LOCAL_RETRYING_INDICATOR, `${label}: the retry loop goes on`);
      await quietly(async () => { if (ref.failConnect) await sched.fire('backoff'); }); // and a retry fails too
      assert.equal(sched.count('backoff'), 1, `${label}: with one backoff timer`);
      ref.failConnect = null;
      ref.failBoard = null;
      await sched.fire('backoff');                            // the server is back
      await settle();
      assertSwitchOffered(ctx, `${label}, ${failed}`);

      await conn.switchToMcp();                               // the next click works
      assert.ok(isConnected(conn.getState()), `${label}: connected`);
      conn.disconnect();
    }
  }
});

test('KBT-TS1-S1: a successful switch ends the protection: a later recovery on Local switches by itself again', async () => {
  for (const [label, edited] of EDITS) {
    const { conn, sched, ref } = await edited();
    await conn.switchToMcp();
    assert.ok(isConnected(conn.getState()), `${label}: connected`);
    await assert.rejects(conn.getProvider().opFatal('unreachable'));   // back to Local
    ref.failConnect = 'unreachable';
    await quietly(() => conn.retryNow());
    assert.equal(conn.getState().indicator, mc.LOCAL_RETRYING_INDICATOR, `${label}: in the Local retry loop`);
    ref.failConnect = null;
    await sched.fire('backoff');
    await settle(() => isConnected(conn.getState()));
    assert.ok(isConnected(conn.getState()), `${label}: switched by itself, no edit since the switch`);
    conn.disconnect();
  }
});

test('KBT-LH1-S4: outside an automatic switch a reported edit changes nothing (first connect, Local retry loop, server reachable, connected)', async () => {
  const { conn, ref, sched, log } = setup();
  const reportEdit = (label) => {
    const before = { log: log.length, state: conn.getState(), attempting: conn.isAttempting(), made: sched.made() };
    conn.notifyLocalEdited();
    assert.deepEqual({ log: log.length, state: conn.getState(), attempting: conn.isAttempting(), made: sched.made() }, before, label);
    assert.ok(ref.providers.every((p) => p.disconnects === 0 || p !== last(ref.providers)), `${label}: nothing was closed`);
  };
  ref.connectGates = [];
  const first = conn.connect();
  await settle(() => ref.connectGates.length === 1);
  reportEdit('first connect');
  ref.connectGates[0].resolve(downErr());
  await quietly(() => first);
  const retry = sched.fire('backoff');
  await settle(() => ref.connectGates.length === 2);
  reportEdit('Local retry-loop attempt');
  ref.connectGates[1].resolve();
  await retry;
  assert.equal(conn.getState().serverReachable, true);
  reportEdit('server reachable');
  await conn.switchToMcp();
  assert.ok(isConnected(conn.getState()));
  reportEdit('connected');
  conn.disconnect();
});

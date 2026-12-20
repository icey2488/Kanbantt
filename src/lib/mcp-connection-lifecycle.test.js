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
  const kindOf = (ms) => (ms === POLL_MS ? 'poll' : ms === PING_MS ? 'ping' : 'backoff');
  return {
    schedule: (fn, ms) => { const h = { fn, ms, kind: kindOf(ms), cancelled: false }; items.push(h); return h; },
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
 *  - ref.failBoard ('auth' | 'unreachable') → getBoard() fails through onFatal at once.
 * Write ops (WRITE_OPS keys) record their name in p.writes; opFatal(kind) is a user op
 * failing through onFatal.
 */
function factory(ref, caps) {
  return (hooks = {}) => {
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
      }
      return { board: { columns: COLUMNS } };
    };
    p.list = async () => {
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
  const ref = { providers: [], connectGates: null, boardGates: null, failConnect: null, failBoard: null, inFlightConnects: 0, maxConnects: 0, snap: 0 };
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

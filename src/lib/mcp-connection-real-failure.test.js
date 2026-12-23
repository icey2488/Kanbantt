/**
 * KBT-LH1 part B — REAL-FAILURE lifecycle tests. The real controller
 * (createMcpConnection) and the real provider (createMCPProvider, Streamable HTTP +
 * Bearer) against a real SCRATCH spine started by the parity harness
 * (parity-lifecycle.js spawnRealSpine): a fresh temp DB, an ephemeral port, a
 * throwaway token. The spine is stopped and restarted on the SAME port with the SAME
 * DB and token through the harness's own API — never any other process.
 *
 * Safety: each test fails fast, BEFORE anything connects, if the scratch spine is on
 * the live port 8848 or its DB is not a fresh temporary file; the scratch spine is
 * always stopped (and its DB deleted) in a finally.
 *
 * Timers: real timers. Poll timers (POLL_MS) and the handshake/first-poll timeout
 * (each harness's own pingMs) run as given; backoff timers (every other delay — the
 * controller's steps are 5 s and up) are shortened to BACKOFF_FAST_MS so recovery is quick. Timer
 * ownership is asserted at scheduling transitions, not sampled (see harness()).
 *
 * Needs CLAUNKER_SPINE_REPO_PATH (the spine checkout, read only) like the parity probe.
 *
 * Run:  node --test src/lib/mcp-connection-real-failure.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import process from 'node:process';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { createMcpConnection } from './mcp-connection.js';
import { createMCPProvider } from './spine-mcp-provider.js';
import { HELPER_LIMITS } from './parity-job-group.js';
import { spawnRealSpine, LIVE_SPINE_PORT, PORT_FREE_MS, PROTECTED_ROOTS_ENV, protectedRoots } from './parity-lifecycle.js';

const POLL_MS = 200;
const PING_MS = 3000;
const BACKOFF_FAST_MS = 100;
const WAIT_MS = 20_000;
const TEST_TIMEOUT_MS = 90_000;

/** The limits of the harness that a slow stop runs through, one after another, while its
 *  helper keeps answering (KBT-SG1-S3). */
const STOP_LIMITS_MS = [
  HELPER_LIMITS.stopReplyMs, // the helper answers that the group is empty
  PORT_FREE_MS, // the port is seen free
  HELPER_LIMITS.queryMs, // the last look at the listener table overruns that
  HELPER_LIMITS.helperExitMs, // the helper exits once its stdin closes
  HELPER_LIMITS.helperExitMs, // or else after the kill
].reduce((a, b) => a + b);

/** The handshake/first-poll timeout of the test that stops the spine INSIDE the first poll:
 *  derived from those limits, so it stays above them when they change. The margin is for the
 *  poll itself, which fails on the dead port only after the stop. */
const FIRST_POLL_PING_MS = STOP_LIMITS_MS + 5000;
/** That test's own limit: its wait for the attempt to end (FIRST_POLL_PING_MS + WAIT_MS), and
 *  the 43 s that TEST_TIMEOUT_MS left for the rest when the first-poll timeout was 27 s. */
const FIRST_POLL_TEST_TIMEOUT_MS = FIRST_POLL_PING_MS + WAIT_MS + 43_000;

const hermesRepoPath = process.env.CLAUNKER_SPINE_REPO_PATH;

/** Refuse anything but a scratch spine: not the live port, a fresh temp DB. Throws. */
export function assertScratchSpine(real) {
  assert.ok(real && Number.isInteger(real.port), 'the harness exposes the port');
  assert.notEqual(real.port, LIVE_SPINE_PORT, `refusing: the spine under test is on the live port ${LIVE_SPINE_PORT}`);
  assert.equal(real.host, '127.0.0.1', 'loopback only');
  assert.equal(real.url, `http://127.0.0.1:${real.port}/mcp`, 'the URL is the scratch port');
  assert.equal(real.dbFresh, true, 'refusing: the database is not a fresh file');
  const db = resolve(real.dbPath).toLowerCase();
  // The harness uses the resolved temp folder; the plain path counts too.
  const tmps = [resolve(tmpdir()), realpathSync.native(tmpdir())].map((p) => p.toLowerCase() + sep);
  assert.ok(tmps.some((tmp) => db.startsWith(tmp)), `refusing: the database is not under the OS temp dir (${real.dbPath})`);
  assert.match(basename(dirname(real.dbPath)), /^spine_probe_/, 'refusing: not a harness temp directory');
  // The protected roots (e.g. the live Spine data folder) come from KANBANTT_PROTECTED_ROOTS.
  for (const root of protectedRoots()) {
    const p = resolve(root).toLowerCase();
    assert.ok(db !== p && !db.startsWith(p.endsWith(sep) ? p : p + sep), `refusing: a database under the protected root ${root}`);
  }
}

const isConnected = (st) => st.provider === 'mcp' && !st.reconnecting;

async function waitFor(cond, label, ms = WAIT_MS) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * The real controller + real provider on `real`, with timer bookkeeping (KBT-LH2-S6/N4).
 *
 * Timer ownership is asserted at SCHEDULING TRANSITIONS, never by sampling: a poll timer
 * is briefly absent while its poll is in flight, so `livePolls.size` / isPolling() read
 * at an arbitrary moment can be 0 on a healthy board. Instead:
 *  - `transitions` records, at each emitted change of mode (connected / reconnecting /
 *    other), how many poll timers were armed at that moment (promote arms the timer
 *    before it emits connected; enterReconnecting stops polling before it emits);
 *  - `timers.maxPolls` is the most poll timers ever armed at once (must stay ≤ 1);
 *  - `timers.armedWhileReconnecting` counts poll timers armed while the state was
 *    reconnecting (must stay 0);
 *  - `timers.pingTimeouts` counts the handshake/first-poll timeouts that ran out. They run
 *    at the length given (KBT-LH3-S4), so a test can say an attempt did not end that way.
 * That polling continues is checked separately: a new snapshot arrives.
 *
 * `gate.hold` (a promise) holds every backoff timer that fires meanwhile until it
 * settles, so a test can finish a spine stop before the next attempt runs.
 */
function harness(real, { pingMs = PING_MS } = {}) {
  const livePolls = new Set();
  const applies = [];
  const states = [];
  const providers = [];
  const transitions = [];
  const timers = { maxPolls: 0, armedWhileReconnecting: 0, pingTimeouts: 0 };
  const gate = { hold: null };
  const backoffs = new Map();
  const hooks = { onFirstPoll: null }; // one-shot, runs inside a candidate's first board_get
  let conn = null;
  const schedule = (run, ms) => {
    // Counted whichever branch runs it, so a pingMs timer mistaken for a backoff shows.
    const fn = ms === pingMs ? () => { timers.pingTimeouts += 1; run(); } : run;
    if (ms === POLL_MS) {
      const h = setTimeout(() => { livePolls.delete(h); fn(); }, ms);
      livePolls.add(h);
      timers.maxPolls = Math.max(timers.maxPolls, livePolls.size);
      if (conn && conn.getState().reconnecting) timers.armedWhileReconnecting += 1;
      return h;
    }
    // Before the backoff rule: a long pingMs is not a backoff and is never shortened.
    if (ms === pingMs) return setTimeout(fn, ms);
    if (ms >= 4000) {
      const rec = { cancelled: false };
      const h = setTimeout(async () => {
        backoffs.delete(h);
        if (gate.hold) await gate.hold.catch(() => {});
        if (!rec.cancelled) fn();
      }, BACKOFF_FAST_MS);
      backoffs.set(h, rec);
      return h;
    }
    return setTimeout(fn, ms);
  };
  const cancel = (h) => {
    livePolls.delete(h);
    const rec = backoffs.get(h);
    if (rec) { rec.cancelled = true; backoffs.delete(h); }
    clearTimeout(h);
  };
  const makeProvider = (h = {}) => {
    const p = createMCPProvider({ baseUrl: real.url, authToken: real.token, onFatal: h.onFatal });
    const getBoard = p.getBoard;
    let first = true;
    p.getBoard = async () => {
      if (first) {
        first = false;
        const hook = hooks.onFirstPoll;
        if (hook) { hooks.onFirstPoll = null; await hook(); }
      }
      return getBoard();
    };
    providers.push(p);
    return p;
  };
  conn = createMcpConnection({
    config: { data_source: 'mcp', mcp: { url: real.url } },
    makeProvider,
    applyModel: (m) => applies.push(m),
    schedule,
    cancel,
    pollIntervalMs: POLL_MS,
    pingTimeoutMs: pingMs,
  });
  let mode = null;
  conn.subscribe((st) => {
    states.push(st);
    const m = isConnected(st) ? 'connected' : st.reconnecting ? 'reconnecting' : 'other';
    if (m !== mode) {
      mode = m;
      transitions.push({ mode: m, polls: livePolls.size, polling: conn.isPolling(), indicator: st.indicator });
    }
  });
  return { conn, livePolls, applies, states, providers, hooks, transitions, timers, gate, schedule, cancel };
}

const lastTransition = (h, mode) => [...h.transitions].reverse().find((t) => t.mode === mode);

/** At the moment the board turned connected: exactly one poll timer, polling. */
function assertConnectedTransition(h, label) {
  const t = lastTransition(h, 'connected');
  assert.ok(t, `${label}: a connected transition was emitted`);
  assert.equal(t.polls, 1, `${label}: exactly one poll timer armed when connected was emitted`);
  assert.equal(t.polling, true, `${label}: polling when connected was emitted`);
}

/** Over the whole run: never two poll timers, none armed while reconnecting. */
function assertTimerOwnership(h) {
  assert.ok(h.timers.maxPolls <= 1, `never more than one poll timer at once (saw ${h.timers.maxPolls})`);
  assert.equal(h.timers.armedWhileReconnecting, 0, 'no poll timer armed while reconnecting');
}

async function silenced(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
}

function requireRepo() {
  assert.ok(hermesRepoPath, 'CLAUNKER_SPINE_REPO_PATH must name the spine checkout (read only)');
}

test('KBT-LH1 part B: the scratch guard refuses the live port and a non-temporary or reused database', () => {
  const ok = { port: 51234, host: '127.0.0.1', url: 'http://127.0.0.1:51234/mcp', dbFresh: true, dbPath: resolve(tmpdir(), 'spine_probe_abc', 'spine.db') };
  assert.doesNotThrow(() => assertScratchSpine(ok));
  assert.throws(() => assertScratchSpine({ ...ok, port: LIVE_SPINE_PORT, url: `http://127.0.0.1:${LIVE_SPINE_PORT}/mcp` }), /live port/);
  assert.throws(() => assertScratchSpine({ ...ok, dbFresh: false }), /not a fresh file/);
  assert.throws(() => assertScratchSpine({ ...ok, dbPath: resolve(tmpdir(), 'other', 'spine.db') }), /harness temp directory/);
  // A fake protected root set through KANBANTT_PROTECTED_ROOTS (never a real folder): a
  // spine_probe_* folder under the OS temp folder, so only the protected-root rule refuses.
  const fakeProtected = resolve(tmpdir(), 'spine_probe_kbt_fake_protected_root');
  const had = Object.prototype.hasOwnProperty.call(process.env, PROTECTED_ROOTS_ENV);
  const prev = process.env[PROTECTED_ROOTS_ENV];
  try {
    delete process.env[PROTECTED_ROOTS_ENV];
    assert.doesNotThrow(() => assertScratchSpine({ ...ok, dbPath: join(fakeProtected, 'spine.db') }), 'unset: only the other rules apply');
    process.env[PROTECTED_ROOTS_ENV] = fakeProtected;
    assert.doesNotThrow(() => assertScratchSpine(ok), 'outside the protected root');
    assert.throws(() => assertScratchSpine({ ...ok, dbPath: join(fakeProtected, 'spine.db') }), /protected root/);
  } finally {
    if (had) process.env[PROTECTED_ROOTS_ENV] = prev;
    else delete process.env[PROTECTED_ROOTS_ENV];
  }
});

test('KBT-SG1-S3: the first-poll timeout is above the sum of the limits a slow stop runs through (no Spine needed)', (t) => {
  t.diagnostic(`first-poll timeout ${FIRST_POLL_PING_MS} ms, stop limits ${STOP_LIMITS_MS} ms`);
  assert.ok(FIRST_POLL_PING_MS > STOP_LIMITS_MS, `the first-poll timeout (${FIRST_POLL_PING_MS} ms) must be above the stop limits (${STOP_LIMITS_MS} ms)`);
});

test('KBT-LH3-S4: the test scheduler runs the first-poll timeout at its full length, longer than a slow stop, and shortens every backoff, however close to it (no Spine needed)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ url: 'http://127.0.0.1:1/mcp', token: 'unused' }, { pingMs: FIRST_POLL_PING_MS }); // never connects
  const ran = [];
  h.schedule(() => ran.push('first-poll timeout'), FIRST_POLL_PING_MS);
  const backoffs = [FIRST_POLL_PING_MS - 0.5, FIRST_POLL_PING_MS + 0.5, 4000, 29_500, 61_000];
  for (const ms of backoffs) h.schedule(() => ran.push(ms), ms);
  t.mock.timers.tick(BACKOFF_FAST_MS);
  assert.deepEqual(ran, backoffs, 'every backoff ran early, the first-poll timeout did not');
  t.mock.timers.tick(STOP_LIMITS_MS - BACKOFF_FAST_MS);
  assert.equal(h.timers.pingTimeouts, 0, `no first-poll timeout after ${STOP_LIMITS_MS} ms, the longest stop`);
  t.mock.timers.tick(FIRST_POLL_PING_MS - STOP_LIMITS_MS);
  assert.deepEqual([h.timers.pingTimeouts, ran.at(-1)], [1, 'first-poll timeout'], 'it runs at the length it states');
  h.conn.disconnect();
});

test('KBT-LH1 part B: real Spine stopped mid-session → MCP reconnecting; restarted on the same scratch port → recovered with exactly one poll timer and a fresh snapshot from the same DB', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  requireRepo();
  const real = await spawnRealSpine({ hermesRepoPath, seedProjects: ['kbt-lh1-real-failure'] });
  let conn = null;
  try {
    assertScratchSpine(real); // before anything connects
    t.diagnostic(`scratch spine on 127.0.0.1:${real.port} (live port ${LIVE_SPINE_PORT} refused), fresh temp DB`);
    const port = real.port;
    const h = harness(real);
    conn = h.conn;
    await silenced(async () => {
      await conn.connect();
      await waitFor(() => isConnected(conn.getState()), 'connected');
      assertConnectedTransition(h, 'initial connect');

      // A card written through the real provider: after the restart it proves the
      // same DB (it is still there) and the same token (no 401).
      const title = `kbt-lh1-persist-${Date.now()}`;
      await conn.getProvider().cardCreate({ title }, { project_id: real.seededProjects[0].id });
      await waitFor(() => h.applies.some((m) => m.cards.some((c) => c.title === title)), 'the card in a polled snapshot');

      // Outage: the harness stops ITS spine, keeping the DB.
      await real.stopKeepDb();
      assert.equal(real.isRunning(), false);
      await waitFor(() => conn.getState().reconnecting, 'reconnecting after the strikes');
      let st = conn.getState();
      assert.equal(st.provider, 'mcp', 'the board keeps its last-known MCP data');
      assert.match(st.indicator, /reconnecting/);
      assert.equal(conn.getProvider(), null, 'no current provider while reconnecting');
      const toReconnecting = lastTransition(h, 'reconnecting');
      assert.equal(toReconnecting.polls, 0, 'no poll timer armed when reconnecting was emitted');
      assert.equal(toReconnecting.polling, false);
      // A few failed backoff attempts against the dead port: still MCP-reconnecting.
      const made = h.providers.length;
      await waitFor(() => h.providers.length >= made + 2, 'failed backoff attempts');
      st = conn.getState();
      assert.equal(st.provider, 'mcp');
      assert.equal(st.reconnecting, true);

      // Restart on the SAME port, same DB and token.
      const appliesBefore = h.applies.length;
      const statesBefore = h.states.length;
      await real.restart();
      assert.equal(real.port, port, 'restarted on the same scratch port');
      assert.notEqual(real.port, LIVE_SPINE_PORT);
      await waitFor(() => isConnected(conn.getState()), 'recovered after the restart');

      st = conn.getState();
      assert.match(st.indicator, /^MCP: /, 'an MCP indicator');
      assert.doesNotMatch(st.indicator, /reconnecting/, 'no longer reconnecting');
      assert.equal(conn.isReconnecting(), false);
      assert.ok(conn.getProvider(), 'a current provider again');
      assertConnectedTransition(h, 'recovery');
      assert.ok(h.applies.length > appliesBefore, 'a fresh snapshot was applied');
      assert.ok(h.applies[appliesBefore].cards.some((c) => c.title === title), 'the fresh snapshot comes from the same DB');
      const after = h.states.slice(statesBefore);
      assert.ok(after.some(isConnected), 'connected was emitted');
      for (const s of after.slice(0, after.findIndex(isConnected))) assert.equal(s.provider, 'mcp', `never Local on the way back (saw "${s.indicator}")`);
      // And it keeps polling (checked separately from timer ownership): later snapshots arrive.
      const n = h.applies.length;
      await waitFor(() => h.applies.length >= n + 2, 'two later polls');
      assert.ok(isConnected(conn.getState()), 'still connected');
      assertTimerOwnership(h);
    });
  } finally {
    if (conn) conn.disconnect();
    await real.stop();
  }
});

test('KBT-LH1 part B: real Spine stops AGAIN during the first poll after the reconnect handshake → still reconnecting, candidate dropped; recovers on the next start', { timeout: FIRST_POLL_TEST_TIMEOUT_MS }, async (t) => {
  requireRepo();
  const real = await spawnRealSpine({ hermesRepoPath });
  let conn = null;
  try {
    assertScratchSpine(real); // before anything connects
    t.diagnostic(`scratch spine on 127.0.0.1:${real.port} (live port ${LIVE_SPINE_PORT} refused), fresh temp DB`);
    const port = real.port;
    // The hook stops the spine INSIDE the first board_get, so the stop's own time counts
    // against that call's timeout. FIRST_POLL_PING_MS is above the harness's stop limits, so
    // the attempt fails because the spine is gone, not because the timer won the race
    // (KBT-LH2-S6/N4); the test asserts that no such timer ran out (KBT-LH3-S4). The
    // scheduler knows it by its exact value, so it need not lie between the backoff steps.
    const h = harness(real, { pingMs: FIRST_POLL_PING_MS });
    conn = h.conn;
    await silenced(async () => {
      await conn.connect();
      await waitFor(() => isConnected(conn.getState()), 'connected');
      assertConnectedTransition(h, 'initial connect');

      await real.stopKeepDb();
      await waitFor(() => conn.getState().reconnecting, 'reconnecting');

      // The next attempt's handshake succeeds on the restarted spine; inside its first
      // board_get the harness stops the spine again (a real outage mid first poll).
      // Backoff timers that fire meanwhile are held until that stop has finished, so no
      // later attempt can reach the spine before it is down.
      let stoppedInFirstPoll = 0;
      let stopMs = null;
      let candidate = null;
      h.hooks.onFirstPoll = async () => {
        candidate = h.providers[h.providers.length - 1];
        stoppedInFirstPoll += 1;
        const t0 = Date.now();
        h.gate.hold = real.stopKeepDb();
        try { await h.gate.hold; } finally { h.gate.hold = null; stopMs = Date.now() - t0; }
      };
      // A stop cancels a restart that is still running (KBT-LH3-S6), so no attempt may reach
      // the spine before restart() has resolved: none is in flight, and backoffs are held.
      await waitFor(() => !conn.isAttempting(), 'no attempt in flight');
      h.gate.hold = real.restart();
      try { await h.gate.hold; } finally { h.gate.hold = null; }
      assert.equal(real.port, port, 'same scratch port');
      await waitFor(() => stoppedInFirstPoll === 1 && stopMs != null && !conn.isAttempting(), 'the first-poll attempt ended', FIRST_POLL_PING_MS + WAIT_MS);
      assert.equal(h.timers.pingTimeouts, 0, 'the attempt did not end by timeout: the spine was gone');
      assert.ok(stopMs < FIRST_POLL_PING_MS, `the stop (${stopMs} ms) finished inside the first-poll timeout`);
      t.diagnostic(`stop inside the first poll took ${stopMs} ms (first-poll timeout ${FIRST_POLL_PING_MS} ms)`);
      let st = conn.getState();
      assert.equal(st.provider, 'mcp', 'still the last-known MCP board');
      assert.equal(st.reconnecting, true, 'still reconnecting — the failed first poll did not end recovery');
      assert.equal(conn.getProvider(), null, 'the candidate never became the provider');
      assert.ok(candidate, 'the hook saw the candidate');
      assert.equal(real.isRunning(), false);
      assert.equal(h.transitions.filter((x) => x.mode === 'connected').length, 1, 'no connected state since the initial connect');

      // The next start recovers.
      const appliesBefore = h.applies.length;
      await real.restart();
      assert.equal(real.port, port);
      await waitFor(() => isConnected(conn.getState()), 'recovered on the next start');
      st = conn.getState();
      assert.doesNotMatch(st.indicator, /reconnecting/, 'no longer reconnecting');
      assert.notEqual(conn.getProvider(), candidate, 'a new provider, not the dropped candidate');
      assertConnectedTransition(h, 'recovery');
      assert.ok(h.applies.length > appliesBefore, 'a fresh snapshot was applied');
      assert.equal(stoppedInFirstPoll, 1, 'the hook ran once');
      // Polling continues (checked separately): a later snapshot arrives.
      const n = h.applies.length;
      await waitFor(() => h.applies.length > n, 'a later poll');
      assertTimerOwnership(h);
    });
  } finally {
    if (conn) conn.disconnect();
    await real.stop();
  }
});

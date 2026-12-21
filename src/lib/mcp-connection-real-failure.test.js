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
 * (PING_MS) run as given; backoff timers (every other delay — the controller's steps
 * are 5 s and up) are shortened to BACKOFF_FAST_MS so recovery is quick.
 *
 * Needs CLAUNKER_SPINE_REPO_PATH (the spine checkout, read only) like the parity probe.
 *
 * Run:  node --test src/lib/mcp-connection-real-failure.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import process from 'node:process';
import { basename, dirname, resolve, sep } from 'node:path';

import { createMcpConnection } from './mcp-connection.js';
import { createMCPProvider } from './spine-mcp-provider.js';
import { spawnRealSpine, LIVE_SPINE_PORT } from './parity-lifecycle.js';

const POLL_MS = 200;
const PING_MS = 3000;
const BACKOFF_FAST_MS = 100;
const WAIT_MS = 20_000;
const TEST_TIMEOUT_MS = 90_000;

const hermesRepoPath = process.env.CLAUNKER_SPINE_REPO_PATH;

/** Refuse anything but a scratch spine: not the live port, a fresh temp DB. Throws. */
export function assertScratchSpine(real) {
  assert.ok(real && Number.isInteger(real.port), 'the harness exposes the port');
  assert.notEqual(real.port, LIVE_SPINE_PORT, `refusing: the spine under test is on the live port ${LIVE_SPINE_PORT}`);
  assert.equal(real.host, '127.0.0.1', 'loopback only');
  assert.equal(real.url, `http://127.0.0.1:${real.port}/mcp`, 'the URL is the scratch port');
  assert.equal(real.dbFresh, true, 'refusing: the database is not a fresh file');
  const db = resolve(real.dbPath).toLowerCase();
  const tmp = resolve(tmpdir()).toLowerCase();
  assert.ok(db.startsWith(tmp + sep), `refusing: the database is not under the OS temp dir (${real.dbPath})`);
  assert.match(basename(dirname(real.dbPath)), /^spine_probe_/, 'refusing: not a harness temp directory');
  assert.ok(!db.startsWith(`d:${sep}claunker`), 'refusing: a database under D:\\claunker');
}

const isConnected = (st) => st.provider === 'mcp' && !st.reconnecting;

async function waitFor(cond, label, ms = WAIT_MS) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The real controller + real provider on `real`, with timer bookkeeping. */
function harness(real) {
  const livePolls = new Set();
  const applies = [];
  const states = [];
  const providers = [];
  const hooks = { onFirstPoll: null }; // one-shot, runs inside a candidate's first board_get
  const schedule = (fn, ms) => {
    if (ms === POLL_MS) {
      const h = setTimeout(() => { livePolls.delete(h); fn(); }, ms);
      livePolls.add(h);
      return h;
    }
    return setTimeout(fn, ms >= 4000 ? BACKOFF_FAST_MS : ms);
  };
  const cancel = (h) => { livePolls.delete(h); clearTimeout(h); };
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
  const conn = createMcpConnection({
    config: { data_source: 'mcp', mcp: { url: real.url } },
    makeProvider,
    applyModel: (m) => applies.push(m),
    schedule,
    cancel,
    pollIntervalMs: POLL_MS,
    pingTimeoutMs: PING_MS,
  });
  conn.subscribe((st) => states.push(st));
  return { conn, livePolls, applies, states, providers, hooks };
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
  assert.throws(() => assertScratchSpine({ ...ok, dbPath: resolve('D:/claunker/spine-data/spine.db') }), /temp dir|claunker/);
  assert.throws(() => assertScratchSpine({ ...ok, dbPath: resolve(tmpdir(), 'other', 'spine.db') }), /harness temp directory/);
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
      assert.equal(h.livePolls.size, 1, 'connected with exactly one poll timer');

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
      assert.equal(h.livePolls.size, 0, 'no poll timer while reconnecting');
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
      assert.equal(h.livePolls.size, 1, 'exactly one poll timer after recovery');
      assert.equal(conn.isPolling(), true);
      assert.ok(h.applies.length > appliesBefore, 'a fresh snapshot was applied');
      assert.ok(h.applies[appliesBefore].cards.some((c) => c.title === title), 'the fresh snapshot comes from the same DB');
      const after = h.states.slice(statesBefore);
      assert.ok(after.length >= 1 && isConnected(after[after.length - 1]), 'connected was emitted');
      for (const s of after.slice(0, -1)) assert.equal(s.provider, 'mcp', `never Local on the way back (saw "${s.indicator}")`);
      // And it keeps polling: one more snapshot, still one timer.
      const n = h.applies.length;
      await waitFor(() => h.applies.length > n, 'a later poll');
      assert.equal(h.livePolls.size, 1, 'still exactly one poll timer');
    });
  } finally {
    if (conn) conn.disconnect();
    await real.stop();
  }
});

test('KBT-LH1 part B: real Spine stops AGAIN during the first poll after the reconnect handshake → still reconnecting, candidate dropped; recovers on the next start', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  requireRepo();
  const real = await spawnRealSpine({ hermesRepoPath });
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
      assert.equal(h.livePolls.size, 1);

      await real.stopKeepDb();
      await waitFor(() => conn.getState().reconnecting, 'reconnecting');

      // The next attempt's handshake succeeds on the restarted spine; inside its first
      // board_get the harness stops the spine again (a real outage mid first poll).
      let stoppedInFirstPoll = 0;
      let candidate = null;
      h.hooks.onFirstPoll = async () => {
        candidate = h.providers[h.providers.length - 1];
        stoppedInFirstPoll += 1;
        await real.stopKeepDb();
      };
      await real.restart();
      assert.equal(real.port, port, 'same scratch port');
      await waitFor(() => stoppedInFirstPoll === 1 && !conn.isAttempting(), 'the first-poll attempt ended');
      let st = conn.getState();
      assert.equal(st.provider, 'mcp', 'still the last-known MCP board');
      assert.equal(st.reconnecting, true, 'still reconnecting — the failed first poll did not end recovery');
      assert.equal(st.attempting, false);
      assert.equal(conn.getProvider(), null, 'the candidate never became the provider');
      assert.ok(candidate, 'the hook saw the candidate');
      assert.equal(h.livePolls.size, 0, 'no poll timer');
      assert.equal(real.isRunning(), false);

      // The next start recovers.
      const appliesBefore = h.applies.length;
      await real.restart();
      assert.equal(real.port, port);
      await waitFor(() => isConnected(conn.getState()), 'recovered on the next start');
      st = conn.getState();
      assert.doesNotMatch(st.indicator, /reconnecting/, 'no longer reconnecting');
      assert.notEqual(conn.getProvider(), candidate, 'a new provider, not the dropped candidate');
      assert.equal(h.livePolls.size, 1, 'exactly one poll timer');
      assert.ok(h.applies.length > appliesBefore, 'a fresh snapshot was applied');
      assert.equal(stoppedInFirstPoll, 1, 'the hook ran once');
    });
  } finally {
    if (conn) conn.disconnect();
    await real.stop();
  }
});

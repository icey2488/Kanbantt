/**
 * KBT-LH2 part A — the parity harness's real-spine LIFECYCLE (parity-lifecycle.js):
 *  - S2/N6: start, stop, stopKeepDb and restart are serialised; stop is terminal before
 *    its first await; a stop cancels a restart's retry loop;
 *  - S1/N6: readiness is the harness's OWN spine (its process group owns the port, then
 *    token identity), so a foreign listener on the port fails clearly, naming the holder,
 *    on initial start and on restart;
 *  - N5: a stop ends only the process group the harness started, with time limits, and
 *    waits for the port to be free;
 *  - S3: the scratch database is validated inside the harness; port 8848 is refused.
 * The process group itself is tested against a stub in parity-process-group.test.js.
 *
 * Every real spine here is a SCRATCH spine on an ephemeral port with a fresh temp DB;
 * nothing points at the live spine, its database or its port. Needs
 * CLAUNKER_SPINE_REPO_PATH (the spine checkout, read only) like the parity probe.
 *
 * Run:  node --test src/lib/parity-lifecycle.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import process from 'node:process';

import {
  spawnRealSpine, assertScratchDbPath, verifySpineIdentity, LIVE_SPINE_PORT,
  PROTECTED_ROOTS_ENV, protectedRoots,
} from './parity-lifecycle.js';

const hermesRepoPath = process.env.CLAUNKER_SPINE_REPO_PATH;
const REAL_TIMEOUT_MS = 90_000;

function requireRepo() {
  assert.ok(hermesRepoPath, 'CLAUNKER_SPINE_REPO_PATH must name the spine checkout (read only)');
}

/** Whether a PID is alive (signal 0 only checks; it never signals). */
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function portAccepts(port) {
  return new Promise((r) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); r(true); });
    s.once('error', () => { s.destroy(); r(false); });
  });
}

async function waitUntil(cond, label, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A FOREIGN listener on 127.0.0.1:`port` (0 = ephemeral). `mode` 'accept-all' answers
 *  200 with MCP serverInfo to any request (any token); 'reject-all' answers 401. */
function foreignListener(port = 0, mode = 'accept-all') {
  const srv = http.createServer((req, res) => {
    req.resume();
    if (mode === 'reject-all') { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{},"serverInfo":{"name":"impostor","version":"0"}}}');
  });
  return new Promise((r, reject) => {
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => r({ srv, port: srv.address().port, close: () => new Promise((c) => srv.close(() => c())) }));
  });
}

async function assertStoppedForGood(real, label) {
  assert.equal(real.isRunning(), false, `${label}: not running`);
  for (const pid of real.spawnedPids()) assert.equal(alive(pid), false, `${label}: spawned pid ${pid} is gone`);
  assert.equal(await portAccepts(real.port), false, `${label}: the scratch port no longer accepts`);
  assert.equal(existsSync(real.dbDir), false, `${label}: the temp DB folder was removed`);
}

/* ---------------- S3: the scratch database is validated by the harness ---------------- */

/** Run `fn` with KANBANTT_PROTECTED_ROOTS set to `value` (undefined = unset), then restore
 *  it. Only fake folders under the OS temp folder are ever named here; nothing is created. */
function withProtectedRoots(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, PROTECTED_ROOTS_ENV);
  const prev = process.env[PROTECTED_ROOTS_ENV];
  if (value === undefined) delete process.env[PROTECTED_ROOTS_ENV];
  else process.env[PROTECTED_ROOTS_ENV] = value;
  try { return fn(); } finally {
    if (had) process.env[PROTECTED_ROOTS_ENV] = prev;
    else delete process.env[PROTECTED_ROOTS_ENV];
  }
}

test('KBT-LH2-S3: protectedRoots reads the delimiter-separated list from KANBANTT_PROTECTED_ROOTS, trimmed, empty entries dropped', () => {
  assert.equal(PROTECTED_ROOTS_ENV, 'KANBANTT_PROTECTED_ROOTS');
  const a = resolve(tmpdir(), 'kbt_fake_protected_a');
  const b = resolve(tmpdir(), 'kbt_fake_protected_b');
  assert.deepEqual(protectedRoots({}), [], 'unset: none');
  assert.deepEqual(protectedRoots({ [PROTECTED_ROOTS_ENV]: '' }), [], 'empty: none');
  assert.deepEqual(protectedRoots({ [PROTECTED_ROOTS_ENV]: ` ${a} ${delimiter}${delimiter}${b}${delimiter} ` }), [a, b]);
  assert.deepEqual(withProtectedRoots(a, () => protectedRoots()), [a], 'defaults to process.env, read at call time');
});

test('KBT-LH2-S3: the harness refuses a scratch database outside a fresh spine_probe_ temp dir, under a protected root (KANBANTT_PROTECTED_ROOTS) or under the Spine checkout', () => {
  const ok = resolve(tmpdir(), 'spine_probe_kbtlh2_never_created', 'spine.db');
  const fakeCheckout = resolve(tmpdir(), 'kbt_fake_spine_checkout');
  // A fake protected root that passes every OTHER rule (a spine_probe_* folder directly
  // under the OS temp folder), so only the protected-root rule can refuse it.
  const fakeProtected = resolve(tmpdir(), 'spine_probe_kbt_fake_protected_root');
  const underProtected = join(fakeProtected, 'spine.db');
  const otherFake = resolve(tmpdir(), 'kbt_fake_protected_other');
  withProtectedRoots(undefined, () => {
    assert.doesNotThrow(() => assertScratchDbPath(ok, { hermesRepoPath: fakeCheckout }));
    assert.doesNotThrow(() => assertScratchDbPath(underProtected), 'unset: only the other rules apply');
  });
  withProtectedRoots(`${otherFake}${delimiter}${fakeProtected}`, () => {
    assert.doesNotThrow(() => assertScratchDbPath(ok, { hermesRepoPath: fakeCheckout }), 'outside every protected root');
    assert.throws(() => assertScratchDbPath(underProtected), /protected root .*KANBANTT_PROTECTED_ROOTS/, 'any listed root counts');
  });
  if (process.platform === 'win32') {
    withProtectedRoots(fakeProtected.toUpperCase(), () => {
      assert.throws(() => assertScratchDbPath(underProtected), /protected root/, 'case-insensitive on Windows');
    });
  }
  withProtectedRoots(undefined, () => {
    assert.throws(() => assertScratchDbPath(join(fakeCheckout, 'spine_probe_x', 'spine.db'), { hermesRepoPath: fakeCheckout }), /Spine checkout/);
    assert.throws(() => assertScratchDbPath(resolve(tmpdir(), 'other', 'spine.db')), /harness temp directory/);
    assert.throws(() => assertScratchDbPath(resolve(tmpdir(), 'nested', 'spine_probe_x', 'spine.db')), /directly under the OS temp folder/);
    assert.throws(() => assertScratchDbPath(''), /no path/);
    const dir = mkdtempSync(join(tmpdir(), 'spine_probe_'));
    try {
      const existing = join(dir, 'spine.db');
      writeFileSync(existing, '');
      assert.throws(() => assertScratchDbPath(existing), /already exists/, 'a reused database is refused');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('KBT-LH2-S3: spawnRealSpine refuses the live port 8848 before creating or spawning anything', async () => {
  await assert.rejects(spawnRealSpine({ hermesRepoPath: hermesRepoPath || 'D:/nowhere', port: LIVE_SPINE_PORT }), /live port 8848/);
});

test('KBT-LH2-S3: spawnRealSpine refuses an OS temp folder under a protected root before creating or spawning anything', async () => {
  // The protected root is the OS temp folder itself (a fake setting: nothing protected
  // lives there); the refusal comes before mkdtemp, so no spine_probe_ folder is made.
  const fakeCheckout = resolve(tmpdir(), 'kbt_fake_spine_checkout_never_created');
  const pending = withProtectedRoots(tmpdir(), () => spawnRealSpine({ hermesRepoPath: fakeCheckout }));
  await assert.rejects(pending, /OS temp folder .* is under the protected root .*KANBANTT_PROTECTED_ROOTS/);
});

/* ---------------- S1: readiness is the harness's own spine ---------------- */

test('KBT-LH2-S1: the identity check refuses a foreign listener that accepts any token and one that refuses every token', async () => {
  for (const mode of ['accept-all', 'reject-all']) {
    const f = await foreignListener(0, mode);
    try {
      await assert.rejects(verifySpineIdentity({ host: '127.0.0.1', port: f.port, token: 'kbt-lh2-test-token' }), /not as the harness's spine/, mode);
    } finally {
      await f.close();
    }
  }
});

/** A failed start names the process that holds the port: this test process, by its PID and
 *  file name (never a path). Windows only: elsewhere there is no listener table to read. */
function assertNamesThisHolder(err, port, label) {
  if (process.platform !== 'win32') return;
  assert.deepEqual(err.portHolder, { pid: process.pid, name: basename(process.execPath) }, `${label}: the holder`);
  assert.ok(err.message.includes(`port ${port} is held by pid ${process.pid} (${basename(process.execPath)})`), `${label}: named in the message (${err.message})`);
}

test('KBT-LH2-S1: initial start with a FOREIGN listener on the chosen port fails clearly; the child is gone and the temp DB removed', { timeout: REAL_TIMEOUT_MS }, async () => {
  requireRepo();
  for (const mode of ['accept-all', 'reject-all']) {
    const f = await foreignListener(0, mode);
    try {
      let err = null;
      await spawnRealSpine({ hermesRepoPath, port: f.port }).then(
        async (real) => { await real.stop(); assert.fail(`${mode}: spawnRealSpine returned an endpoint while a foreign process held the port`); },
        (e) => { err = e; },
      );
      assert.match(err.message, /spine-unavailable: .*(not as the harness's spine|exited)/, `${mode}: a clear failure (${err.message})`);
      assertNamesThisHolder(err, f.port, mode);
      assert.ok(err.spawnedPids.length >= 1, `${mode}: a child was spawned`);
      for (const pid of err.spawnedPids) assert.equal(alive(pid), false, `${mode}: spawned pid ${pid} is gone`);
      assert.equal(existsSync(err.dbDir), false, `${mode}: the temp DB folder was removed`);
    } finally {
      await f.close();
    }
  }
});

test('KBT-LH2-S1: restart with a FOREIGN listener on the scratch port fails clearly (no endpoint, nothing running); once the port is free the restart succeeds', { timeout: REAL_TIMEOUT_MS }, async () => {
  requireRepo();
  const real = await spawnRealSpine({ hermesRepoPath });
  let f = null;
  try {
    await real.stopKeepDb();
    f = await foreignListener(real.port, 'accept-all');
    const before = real.spawnedPids().length;
    const err = await real.restart({ attempts: 2, retryDelayMs: 100 }).then(() => null, (e) => e);
    assert.match(err?.message ?? 'it restarted', /spine-unavailable: .*(not as the harness's spine|exited)/);
    assertNamesThisHolder(err, real.port, 'restart');
    assert.equal(existsSync(real.dbDir), true, 'a failed restart keeps the temp DB folder');
    assert.equal(real.isRunning(), false, 'nothing running after the failed restart');
    assert.equal(real.spawnedPids().length, before + 2, 'two attempts, each spawned once');
    for (const pid of real.spawnedPids()) assert.equal(alive(pid), false, `spawned pid ${pid} is gone`);
    await f.close();
    f = null;
    await real.restart();
    assert.equal(real.isRunning(), true, 'the restart succeeds once the port is free');
    await verifySpineIdentity({ host: real.host, port: real.port, token: real.token });
  } finally {
    if (f) await f.close();
    await real.stop();
  }
  await assertStoppedForGood(real, 'after stop');
});

/* ---------------- S2: serialised lifecycle ---------------- */

test('KBT-LH2-S2: stop, then restart before stop resolves → the restart is refused and never spawns; stop kills the child and removes the DB', { timeout: REAL_TIMEOUT_MS }, async () => {
  requireRepo();
  const real = await spawnRealSpine({ hermesRepoPath });
  const spawned = real.spawnedPids().length;
  const s = real.stop();
  const r = real.restart();
  await assert.rejects(r, /stopped for good/);
  await s;
  await assert.rejects(real.restart(), /stopped for good/, 'and after stop resolved');
  await new Promise((x) => setTimeout(x, 500));
  assert.equal(real.spawnedPids().length, spawned, 'no child spawned after the stop');
  await assertStoppedForGood(real, 'stop then restart');
});

test('KBT-LH2-S2: restart, then stop → the stop waits for the starting child and kills it; nothing left running, the DB removed after the child exited', { timeout: REAL_TIMEOUT_MS }, async () => {
  requireRepo();
  {
    // restart() and stop() back to back: the restart has not started yet → it never spawns.
    const real = await spawnRealSpine({ hermesRepoPath });
    await real.stopKeepDb();
    const spawned = real.spawnedPids().length;
    const r = real.restart();
    const s = real.stop();
    const [rr, ss] = await Promise.allSettled([r, s]);
    assert.equal(ss.status, 'fulfilled', 'stop succeeded');
    assert.equal(rr.status, 'rejected', 'the queued restart is refused');
    assert.match(rr.reason.message, /stopped for good/);
    assert.equal(real.spawnedPids().length, spawned, 'never spawned');
    await assertStoppedForGood(real, 'restart+stop back to back');
  }
  {
    // stop() while the restart's child is STARTING.
    const real = await spawnRealSpine({ hermesRepoPath });
    await real.stopKeepDb();
    const spawned = real.spawnedPids().length;
    const r = real.restart();
    await waitUntil(() => real.spawnedPids().length === spawned + 1, 'the restart spawned its child');
    const starting = real.spawnedPids()[spawned];
    const s = real.stop();
    const [rr, ss] = await Promise.allSettled([r, s]);
    assert.equal(ss.status, 'fulfilled', `stop succeeded${ss.reason ? `: ${ss.reason.message}` : ''}`);
    if (rr.status === 'rejected') assert.match(rr.reason.message, /spine-unavailable/);
    assert.equal(alive(starting), false, 'the starting child was killed');
    await new Promise((x) => setTimeout(x, 500));
    assert.equal(real.spawnedPids().length, spawned + 1, 'no further spawn');
    await assertStoppedForGood(real, 'stop during a starting restart');
  }
});

test('KBT-LH2-S2: a stop during a restart\'s RETRY LOOP cancels the loop: restart rejects as cancelled, no further spawn, child gone, DB removed', { timeout: REAL_TIMEOUT_MS }, async () => {
  requireRepo();
  const real = await spawnRealSpine({ hermesRepoPath });
  let f = null;
  try {
    await real.stopKeepDb();
    f = await foreignListener(real.port, 'accept-all'); // every attempt fails → the loop retries
    const before = real.spawnedPids().length;
    const r = real.restart({ attempts: 100, retryDelayMs: 100 });
    await waitUntil(() => real.spawnedPids().length >= before + 2, 'the restart is retrying');
    const s = real.stop();
    await assert.rejects(r, /restart cancelled by a stop/);
    await s;
    const n = real.spawnedPids().length;
    assert.ok(n < before + 100, 'the loop did not run to its end');
    await new Promise((x) => setTimeout(x, 800));
    assert.equal(real.spawnedPids().length, n, 'no spawn after the stop');
    assert.equal(real.isRunning(), false);
    for (const pid of real.spawnedPids()) assert.equal(alive(pid), false, `spawned pid ${pid} is gone`);
    assert.equal(existsSync(real.dbDir), false, 'the temp DB folder was removed');
  } finally {
    if (f) await f.close();
    await real.stop();
  }
});

/* ---------------- N5: a stop ends exactly the harness's tree ---------------- */

test('KBT-LH2-N5: stopKeepDb/stop end the spawned spine (pid gone, port closed) and leave an unrelated process alone', { timeout: REAL_TIMEOUT_MS }, async () => {
  requireRepo();
  // A bystander: another child of this test process, never spawned by the harness.
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const real = await spawnRealSpine({ hermesRepoPath });
  try {
    const [pid] = real.spawnedPids();
    assert.ok(alive(pid), 'the spine runs');
    await real.stopKeepDb();
    assert.equal(alive(pid), false, 'the spawned pid is gone after stopKeepDb');
    assert.equal(await portAccepts(real.port), false, 'its port is closed');
    assert.ok(existsSync(real.dbDir), 'stopKeepDb keeps the DB folder');
    assert.equal(alive(bystander.pid), true, 'the unrelated process is untouched');
    await real.restart();
    assert.equal(real.isRunning(), true);
  } finally {
    await real.stop();
    assert.equal(alive(bystander.pid), true, 'still untouched after stop');
    bystander.kill();
  }
  await assertStoppedForGood(real, 'after stop');
});

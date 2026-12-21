import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import { createMcpTestServer } from './spine-mcp-test-server.js';

/**
 * D1 — HARNESS LIFECYCLE half of the two-step-category split: spawning the
 * real spine (temp DB, ephemeral port), resetting mock memory, teardown.
 * ASYMMETRIC BY NATURE, never diffed — nothing exported here returns a
 * StepResult ({ status, contentType, body }); only parity-wire-step.js does.
 * The mock's reset existing where the real spine has none is not a parity
 * violation because lifecycle is not a wire step.
 */

/** The LIVE spine's port (claunker-hermes spine_server on 127.0.0.1). The harness never
 *  spawns, restarts or points anything at it (KBT-LH1 part B). */
export const LIVE_SPINE_PORT = 8848;

function findFreePortOnce() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function findFreePort() {
  // An ephemeral port is never 8848 while the live spine holds it, but never rely on that.
  for (let i = 0; i < 5; i += 1) {
    const port = await findFreePortOnce();
    if (port !== LIVE_SPINE_PORT) return port;
  }
  throw new Error(`could not reserve an ephemeral port other than ${LIVE_SPINE_PORT}`);
}

function waitForPort(host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect({ host, port }, () => {
        sock.end();
        resolve();
      });
      sock.on('error', () => {
        sock.destroy();
        if (Date.now() > deadline) {
          reject(new Error(`spine-unavailable: nothing listening on ${host}:${port} after ${timeoutMs}ms`));
        } else {
          setTimeout(attempt, 100);
        }
      });
    };
    attempt();
  });
}

/** FIXTURE ARRANGEMENT, not a wire step (D1's own category boundary): the real
 * spine advertises NO tool that creates a Project — `project_list` is
 * read-only, and `card_create` REQUIRES a live `project_id` it enumerates.
 * There is no MCP route to a project, so build-2 coverage seeds one directly
 * against the temp DB file, exactly the way the spine's OWN test suite does
 * (tests/spine_server/_util.py's `seed()`: `Spine(Store(path)).create_project`)
 * — before the server process starts, so there is no concurrent writer. This
 * mirrors the mock's existing `opts.projects` fixture option; it does not
 * touch, call, or diff a wire step and is never itself a diffed StepResult. */
function seedRealSpineProjects(pythonPath, hermesRepoPath, dbPath, names) {
  const script = [
    'import json, sys',
    'from spine import Spine, Store',
    'spine = Spine(Store(sys.argv[1]))',
    'out = []',
    'try:',
    '    for name in json.loads(sys.argv[2]):',
    '        p = spine.create_project(name)',
    '        out.append({"id": p.id, "name": p.name})',
    'finally:',
    '    spine.store.close()',
    'print(json.dumps(out))',
  ].join('\n');
  const stdout = execFileSync(pythonPath, ['-c', script, dbPath, JSON.stringify(names)], {
    cwd: hermesRepoPath,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, // read-only use of the checkout
  });
  return JSON.parse(stdout);
}

/** Start ONE spine server process on `port` against `dbPath` with `token` and wait for
 *  its port to open. Rejects with a spine-unavailable Error (the process is killed) if
 *  it exits or errors first, or its port never opens. Resolves with
 *  { child, exited() } — exited() is null while the process runs. */
async function launchSpineProcess({ resolvedPython, hermesRepoPath, host, port, dbPath, token, readyTimeoutMs }) {
  if (port === LIVE_SPINE_PORT) throw new Error(`spine-unavailable: refusing to start a spine on the live port ${LIVE_SPINE_PORT}`);
  const child = spawn(resolvedPython, ['-m', 'spine_server.server'], {
    cwd: hermesRepoPath,
    env: {
      ...process.env,
      // Read-only use of the spine checkout: no __pycache__ written into it.
      PYTHONDONTWRITEBYTECODE: '1',
      // A scratch spine never backs up anywhere: its Drive backup key points at a file
      // that does not exist beside the temp DB, so the backup stays DORMANT even when the
      // environment names a real key.
      CLAUNKER_SPINE_SA_KEY: join(dirname(dbPath), 'no-sa-key-scratch.json'),
      CLAUNKER_SPINE_TOKEN: token,
      CLAUNKER_SPINE_DB: dbPath,
      CLAUNKER_SPINE_HOST: host,
      CLAUNKER_SPINE_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Drain the pipes so a chatty server can never block on a full pipe buffer.
  child.stdout.resume();
  child.stderr.resume();

  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  // A spawn failure (bad python path, ENOENT, EACCES) fires 'error', never
  // 'exit' — left unhandled it crashes the whole process instead of surfacing
  // as the D6 spine-unavailable rejection, so both events race the port wait.
  child.on('error', () => { /* observed via the race below; never left unhandled */ });

  try {
    await Promise.race([
      waitForPort(host, port, readyTimeoutMs),
      new Promise((_, reject) => {
        child.once('exit', (code, signal) => {
          reject(new Error(`spine-unavailable: real spine process exited before it opened its port (code=${code}, signal=${signal})`));
        });
        child.once('error', (err) => {
          reject(new Error(`spine-unavailable: could not spawn the real spine process: ${err.message}`, { cause: err }));
        });
      }),
    ]);
  } catch (e) {
    if (exited === null) { try { child.kill(); } catch { /* best effort */ } }
    throw e;
  }
  return { child, exited: () => exited };
}

/** Resolves true once nothing accepts connections on host:port, false at the deadline. */
function waitForPortClosed(host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const sock = net.connect({ host, port });
      sock.once('connect', () => {
        sock.destroy();
        if (Date.now() > deadline) resolve(false);
        else setTimeout(attempt, 50);
      });
      sock.once('error', () => { sock.destroy(); resolve(true); });
    };
    attempt();
  });
}

/** Stop a process launchSpineProcess started (and only that one). Resolves once it has
 *  exited AND its port no longer accepts connections: on Windows the venv python.exe is
 *  a launcher whose real interpreter child dies just after the launcher's own exit, so
 *  the exit event alone does not mean the server is gone. Resolves with whether the
 *  port closed within `closeTimeoutMs`. */
async function stopSpineProcess(proc, { host, port, closeTimeoutMs = 10_000 } = {}) {
  if (proc && proc.exited() === null) {
    const done = new Promise((resolve) => proc.child.once('exit', resolve));
    proc.child.kill();
    await done;
  }
  if (!proc || port == null) return true;
  return waitForPortClosed(host, port, closeTimeoutMs);
}

/** Spawn a freshly-provisioned real spine: temp DB, ephemeral port, a
 * throwaway Bearer token (never logged, never persisted, never the token of
 * any already-running spine — this never touches an existing process or its
 * default db). D6 — SPAWN DISCIPLINE: any failure (bad python path, process
 * exits before its port opens, port never opens) throws an explicit
 * spine-unavailable Error. There is no skip state. `seedProjects` (optional,
 * default none) is a list of project names to seed before the server starts —
 * see `seedRealSpineProjects` above for why this exists at all.
 *
 * The returned target (KBT-LH1 part B) also exposes `host`, `port`, `dbPath` and
 * `dbFresh` (the DB file did not exist before this call: a new mkdtemp directory), and:
 *  - stop()        — stop the process AND delete the temp DB (unchanged behaviour);
 *  - stopKeepDb()  — stop the process, keep the DB (a mid-session outage);
 *  - restart()     — start the server again on the SAME port with the SAME DB and
 *                    token (after stopKeepDb); retries briefly while the port frees;
 *  - isRunning()   — whether the harness's process is up.
 * Every one of these acts only on the process this harness itself started. */
export async function spawnRealSpine({
  hermesRepoPath,
  pythonPath,
  readyTimeoutMs = 10_000,
  seedProjects = [],
} = {}) {
  if (!hermesRepoPath) throw new Error('spine-unavailable: hermesRepoPath is required');
  const resolvedPython = pythonPath || join(hermesRepoPath, '.venv', 'Scripts', 'python.exe');
  const dbDir = mkdtempSync(join(tmpdir(), 'spine_probe_'));
  const dbPath = join(dbDir, 'spine.db');
  const dbFresh = !existsSync(dbPath);
  const token = randomUUID();
  const host = '127.0.0.1';

  let seededProjects = [];
  if (seedProjects.length) {
    try {
      seededProjects = seedRealSpineProjects(resolvedPython, hermesRepoPath, dbPath, seedProjects);
    } catch (e) {
      rmSync(dbDir, { recursive: true, force: true });
      throw new Error(`spine-unavailable: could not seed a fixture project: ${e.message}`, { cause: e });
    }
  }

  let port;
  try {
    port = await findFreePort();
  } catch (e) {
    rmSync(dbDir, { recursive: true, force: true });
    throw new Error(`spine-unavailable: could not reserve an ephemeral port: ${e.message}`, { cause: e });
  }

  const launchOpts = { resolvedPython, hermesRepoPath, host, port, dbPath, token, readyTimeoutMs };
  let proc;
  try {
    proc = await launchSpineProcess(launchOpts);
  } catch (e) {
    rmSync(dbDir, { recursive: true, force: true });
    throw e;
  }

  let removed = false;
  // A restart in progress: its process may already serve requests before restart()
  // resolves, so every stop first waits for it — a stop never misses the process.
  let starting = null;
  const settled = async () => { if (starting) await starting.catch(() => {}); };
  return {
    kind: 'real',
    url: `http://${host}:${port}/mcp`,
    token,
    seededProjects,
    host,
    port,
    dbPath,
    dbFresh,
    isRunning: () => !!proc && proc.exited() === null,
    async stop() {
      await settled();
      await stopSpineProcess(proc, { host, port }); // best effort: the DB goes either way
      proc = null;
      if (!removed) { removed = true; rmSync(dbDir, { recursive: true, force: true }); }
    },
    async stopKeepDb() {
      await settled();
      const closed = await stopSpineProcess(proc, { host, port });
      proc = null;
      if (!closed) throw new Error(`spine-unavailable: the harness spine's port ${port} still accepts connections after stop`);
    },
    restart({ attempts = 5, retryDelayMs = 300 } = {}) {
      if (removed) return Promise.reject(new Error('spine-unavailable: restart after stop() — the temp DB is gone'));
      if (starting) return Promise.reject(new Error('spine-unavailable: a restart is already in progress'));
      if (proc && proc.exited() === null) return Promise.reject(new Error('spine-unavailable: restart while the harness spine is still running (stopKeepDb first)'));
      starting = (async () => {
        let lastErr = null;
        for (let i = 0; i < attempts; i += 1) {
          try {
            proc = await launchSpineProcess(launchOpts);
            return;
          } catch (e) {
            lastErr = e; // e.g. the port not yet released by the stopped process
            await new Promise((r) => setTimeout(r, retryDelayMs));
          }
        }
        throw lastErr;
      })().finally(() => { starting = null; });
      return starting;
    },
  };
}

/** The board's mock spine, in-memory (no port, no process, no temp dir). */
export function createMockTarget(opts = {}) {
  const server = createMcpTestServer(opts);
  return { kind: 'mock', url: server.url, fetchFn: server.fetchFn, _server: server };
}

/** "Resetting mock memory" (D1): close the old in-memory server and mint a
 * fresh one in its place, mutating `target` so any wire-step session bound to
 * it observes the new instance. There is no real-spine analogue for this call
 * — the real spine has no reset route, which is expected asymmetry, not a
 * parity gap. */
export async function resetMockTarget(target, opts = {}) {
  await target._server.close();
  const fresh = createMockTarget(opts);
  target.fetchFn = fresh.fetchFn;
  target.url = fresh.url;
  target._server = fresh._server;
  return target;
}

export async function stopMockTarget(target) {
  await target._server.close();
}

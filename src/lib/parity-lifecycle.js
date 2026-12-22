import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve, sep } from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import process from 'node:process';
import { createMcpTestServer } from './spine-mcp-test-server.js';

/**
 * D1 — HARNESS LIFECYCLE half of the two-step-category split: spawning the
 * real spine (temp DB, ephemeral port), resetting mock memory, teardown.
 * ASYMMETRIC BY NATURE, never diffed — nothing exported here returns a
 * StepResult ({ status, contentType, body }); only parity-wire-step.js does.
 * The mock's reset existing where the real spine has none is not a parity
 * violation because lifecycle is not a wire step.
 */

/** The LIVE spine's port (the Spine server on 127.0.0.1). The harness never
 *  spawns, restarts or points anything at it (KBT-LH1 part B). */
export const LIVE_SPINE_PORT = 8848;
/** Names the folders no scratch database may live under (KBT-LH2-S3), e.g. the live Spine
 *  data folder and the agent runtime: a list separated by the OS path delimiter (`;` on
 *  Windows, `:` elsewhere). The paths are configuration, never hardcoded here. Unset or
 *  empty, the other rules still hold: a fresh `spine_probe_*` folder directly under the OS
 *  temp folder, outside the Spine checkout, never port 8848. */
export const PROTECTED_ROOTS_ENV = 'KANBANTT_PROTECTED_ROOTS';

/** The protected roots named by KANBANTT_PROTECTED_ROOTS in `env` (read at call time),
 *  trimmed, empty entries dropped. */
export function protectedRoots(env = process.env) {
  const raw = env[PROTECTED_ROOTS_ENV];
  if (typeof raw !== 'string') return [];
  return raw.split(delimiter).map((s) => s.trim()).filter((s) => s !== '');
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- KBT-LH2-S3: the scratch database, validated in the harness ---------------- */

const normPath = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
/** `child` is `parent` itself or inside it (case-insensitive on Windows). */
function isWithin(child, parent) {
  const c = normPath(child);
  const p = normPath(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}
function tempRoots() {
  const t = tmpdir();
  const roots = [t];
  try { roots.push(realpathSync(t)); } catch { /* the plain path still counts */ }
  return roots;
}

/** Refuse a temp ROOT that is itself under a protected root (KANBANTT_PROTECTED_ROOTS) or
 *  the Spine checkout, BEFORE anything is created there. Throws a spine-unavailable Error. */
function assertScratchRoot(root, { hermesRepoPath } = {}) {
  for (const p of protectedRoots()) {
    if (isWithin(root, p)) throw new Error(`spine-unavailable: refusing a scratch database: the OS temp folder ${root} is under the protected root ${p} (${PROTECTED_ROOTS_ENV})`);
  }
  if (hermesRepoPath && isWithin(root, hermesRepoPath)) throw new Error(`spine-unavailable: refusing a scratch database: the OS temp folder ${root} is under the Spine checkout`);
}

/** KBT-LH2-S3: the harness's own check, run before seeding or spawning. The scratch DB
 *  must be a file that does not exist yet, in a harness `spine_probe_*` directory directly
 *  under the OS temp folder, never under a protected root (KANBANTT_PROTECTED_ROOTS, e.g.
 *  the live Spine data folder) nor the Spine checkout. Throws a spine-unavailable Error
 *  naming the reason. */
export function assertScratchDbPath(dbPath, { hermesRepoPath } = {}) {
  const refuse = (why) => { throw new Error(`spine-unavailable: refusing the scratch database ${dbPath}: ${why}`); };
  if (typeof dbPath !== 'string' || dbPath === '') refuse('no path');
  const dir = dirname(resolve(dbPath));
  for (const p of protectedRoots()) {
    if (isWithin(dbPath, p)) refuse(`it is under the protected root ${p} (${PROTECTED_ROOTS_ENV})`);
  }
  if (hermesRepoPath && isWithin(dbPath, hermesRepoPath)) refuse('it is under the Spine checkout');
  if (!tempRoots().some((t) => normPath(dirname(dir)) === normPath(t))) refuse('its directory is not directly under the OS temp folder');
  if (!/^spine_probe_/.test(basename(dir))) refuse('its directory is not a harness temp directory (spine_probe_*)');
  if (existsSync(dbPath)) refuse('the file already exists (not a fresh database)');
}

function assertScratchPort(port) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`spine-unavailable: invalid port ${port}`);
  if (port === LIVE_SPINE_PORT) throw new Error(`spine-unavailable: refusing to start a spine on the live port ${LIVE_SPINE_PORT}`);
}

/* ---------------- KBT-LH2-S1: readiness is the harness's OWN spine answering ---------------- */

/** One MCP `initialize` POST on its own connection (no pooling). Resolves
 *  { status, body, session } once the body names serverInfo, ends, or fails the status;
 *  rejects on a network error or after `timeoutMs`. */
function mcpInitialize({ host, port, token, timeoutMs }) {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'kanbantt-parity-harness', version: '0' } },
  });
  return new Promise((resolvePromise, reject) => {
    let done = false;
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); req.destroy(); } };
    const req = http.request({
      host,
      port,
      path: '/mcp',
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        connection: 'close',
        'content-length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      const out = () => ({ status: res.statusCode, body, session: res.headers['mcp-session-id'] || null });
      if (res.statusCode !== 200) { res.resume(); res.on('end', () => finish(resolvePromise, out())); return; }
      res.on('data', (chunk) => { body += chunk; if (body.includes('"serverInfo"')) finish(resolvePromise, out()); });
      res.on('end', () => finish(resolvePromise, out()));
      res.on('error', (e) => finish(reject, e));
    });
    const timer = setTimeout(() => finish(reject, new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
    req.on('error', (e) => finish(reject, e));
    req.end(payload);
  });
}

function mcpDeleteSession({ host, port, token, session }) {
  return new Promise((resolvePromise) => {
    const req = http.request({
      host, port, path: '/mcp', method: 'DELETE', agent: false,
      headers: { authorization: `Bearer ${token}`, 'mcp-session-id': session, connection: 'close' },
    }, (res) => { res.resume(); res.on('end', resolvePromise); });
    req.setTimeout(2000, () => req.destroy());
    req.on('error', () => resolvePromise());
    req.on('close', resolvePromise);
    req.end();
  });
}

/** KBT-LH2-S1: the server on host:port is the spine THIS harness started — an answer only
 *  it can give: a request with a random WRONG token is refused with 401 (a server that
 *  accepts anything is not it), and an MCP initialize with the harness's own throwaway
 *  token returns 200 with MCP serverInfo (a server that refuses everything is not it).
 *  Only a process holding the harness's token can pass both. Network-level errors are
 *  retried briefly; a wrong answer fails at once. Throws a spine-unavailable Error (the
 *  token never appears in it). */
export async function verifySpineIdentity({ host, port, token, timeoutMs = 3000, tries = 3 }) {
  let lastErr = null;
  for (let i = 0; i < tries; i += 1) {
    let wrong;
    let right;
    try {
      wrong = await mcpInitialize({ host, port, token: randomUUID(), timeoutMs });
      if (wrong.status === 401) right = await mcpInitialize({ host, port, token, timeoutMs });
    } catch (e) {
      lastErr = e;
      await delay(100);
      continue;
    }
    if (wrong.status !== 401) {
      throw new Error(`spine-unavailable: port ${port} answered, but not as the harness's spine: a request with a wrong token got HTTP ${wrong.status}, not 401 (another process holds the port?)`);
    }
    if (right.status !== 200 || !right.body.includes('"serverInfo"')) {
      throw new Error(`spine-unavailable: port ${port} answered, but not as the harness's spine: an MCP initialize with the harness's token got HTTP ${right.status}${right.status === 200 ? ' without MCP serverInfo' : ''} (another process holds the port?)`);
    }
    if (right.session) await mcpDeleteSession({ host, port, token, session: right.session });
    return;
  }
  throw new Error(`spine-unavailable: port ${port} answered, but the identity check could not complete: ${lastErr && lastErr.message}`);
}

/* ---------------- KBT-LH2-N5: stopping kills ONLY the spawned PID's tree ---------------- */

/** The ONE kill command the harness runs on Windows: taskkill on the PID the harness itself
 *  spawned, with its tree (/T: the venv python.exe launcher's interpreter child) and force
 *  (/F). Never an image name (/IM), never a port: the live spine (port 8848, the live
 *  Spine data folder) cannot be matched. Refuses anything but a positive integer PID other than this process. */
export function treeKillCommand(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) throw new Error(`spine-unavailable: refusing to kill pid ${pid}`);
  const root = process.env.SystemRoot || 'C:\\Windows';
  return { file: join(root, 'System32', 'taskkill.exe'), args: ['/PID', String(pid), '/T', '/F'] };
}

/** Kill the harness-spawned child (and on Windows its tree) with a time limit. */
function killSpawnedTree(child, timeoutMs) {
  return new Promise((resolvePromise) => {
    if (process.platform !== 'win32') {
      try { child.kill('SIGKILL'); resolvePromise({ ok: true }); } catch (e) { resolvePromise({ ok: false, message: e.message }); }
      return;
    }
    let cmd;
    try { cmd = treeKillCommand(child.pid); } catch (e) { resolvePromise({ ok: false, message: e.message }); return; }
    execFile(cmd.file, cmd.args, { timeout: timeoutMs, windowsHide: true }, (err, _stdout, stderr) => {
      resolvePromise(err ? { ok: false, message: `${err.message}${stderr ? ` ${String(stderr).trim()}` : ''}` } : { ok: true });
    });
  });
}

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

/** Resolves once host:port accepts a connection; rejects at the deadline, or quietly stops
 *  polling once `abandoned()` is true (the caller has already failed for another reason). */
function waitForPort(host, port, timeoutMs, abandoned = () => false) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolvePromise, reject) => {
    const attempt = () => {
      if (abandoned()) { reject(new Error('spine-unavailable: port wait abandoned')); return; }
      const sock = net.connect({ host, port }, () => {
        sock.end();
        resolvePromise();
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

/** Start ONE spine server process on `port` against `dbPath` with `token` and wait until
 *  it is ready: its port answers, the answer is this spine (verifySpineIdentity), and the
 *  child is still alive. Rejects with a spine-unavailable Error (the child's tree is
 *  killed; `childAlive` set if it would not die) if it exits or errors first, its port
 *  never opens, or another process answers. Resolves with { child, pid, exited() } —
 *  exited() is null while the process runs. */
async function launchSpineProcess({ resolvedPython, hermesRepoPath, host, port, dbPath, token, readyTimeoutMs, onSpawn }) {
  assertScratchPort(port);
  if (host !== '127.0.0.1') throw new Error(`spine-unavailable: refusing a non-loopback host ${host}`);
  const child = spawn(resolvedPython, ['-m', 'spine_server.server'], {
    cwd: hermesRepoPath,
    // These variable names are read by the spine server (a separate repository),
    // so they are kept exactly as it expects them (risk register C10).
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
  const proc = { child, pid: child.pid, exited: () => exited };
  if (typeof onSpawn === 'function') onSpawn(proc);

  // KBT-LH2-S1: readiness is tied to THIS child: the port answers, the answer is the
  // harness's own spine (verifySpineIdentity: only a holder of this throwaway token can
  // pass), and the child is still alive afterwards. A foreign process on the port, or a
  // child that exits (e.g. it could not bind because the port is taken), fails clearly.
  let failed = false;
  try {
    await Promise.race([
      (async () => {
        await waitForPort(host, port, readyTimeoutMs, () => failed || exited !== null);
        await verifySpineIdentity({ host, port, token });
      })(),
      new Promise((_, reject) => {
        child.once('exit', (code, signal) => {
          reject(new Error(`spine-unavailable: the harness's spine process exited before it was ready on port ${port} (code=${code}, signal=${signal}; another process holding the port makes its bind fail)`));
        });
        child.once('error', (err) => {
          reject(new Error(`spine-unavailable: could not spawn the real spine process: ${err.message}`, { cause: err }));
        });
      }),
    ]);
    if (exited !== null) {
      throw new Error(`spine-unavailable: the harness's spine process exited after port ${port} answered (code=${exited.code}); another process holds the port`);
    }
  } catch (e) {
    failed = true;
    // Kill only this child's tree (it may still be starting); the port may be a foreign
    // holder's, so do not wait for it to close.
    const r = await stopSpineProcess(proc, { host, port: null });
    if (!r.exited) {
      e.childAlive = true;
      e.message += ` — and the harness's child (pid ${proc.pid}) did not exit after the kill: ${r.problems.join('; ')}`;
    }
    throw e;
  }
  return proc;
}

/** Resolves true once nothing accepts connections on host:port, false at the deadline. */
function waitForPortClosed(host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolvePromise) => {
    const attempt = () => {
      const sock = net.connect({ host, port });
      sock.once('connect', () => {
        sock.destroy();
        if (Date.now() > deadline) resolvePromise(false);
        else setTimeout(attempt, 50);
      });
      sock.once('error', () => { sock.destroy(); resolvePromise(true); });
    };
    attempt();
  });
}

/** Resolves true when `proc` has exited, false after `ms`. */
function waitForExit(proc, ms) {
  if (proc.exited() !== null) return Promise.resolve(true);
  return new Promise((resolvePromise) => {
    const t = setTimeout(() => { proc.child.removeListener('exit', onExit); resolvePromise(proc.exited() !== null); }, ms);
    function onExit() { clearTimeout(t); resolvePromise(true); }
    proc.child.once('exit', onExit);
  });
}

/** KBT-LH2-N5: stop a process launchSpineProcess started — and only that one — with time
 *  limits. On Windows: taskkill /PID <the spawned pid> /T /F (treeKillCommand), which also
 *  ends the venv python.exe launcher's interpreter child; never by name, image or port.
 *  Then wait (up to `exitTimeoutMs`) for the exit, and (up to `closeTimeoutMs`, when a
 *  port is given) until the port stops accepting connections. Resolves
 *  { exited, closed, problems } — never throws; callers report `problems`. */
async function stopSpineProcess(proc, { host, port, exitTimeoutMs = 5_000, closeTimeoutMs = 10_000 } = {}) {
  const problems = [];
  if (!proc) return { exited: true, closed: true, problems };
  if (proc.exited() === null) {
    const k = await killSpawnedTree(proc.child, exitTimeoutMs);
    const exited = await waitForExit(proc, exitTimeoutMs);
    if (!exited) {
      problems.push(`the harness's spine process (pid ${proc.pid}) did not exit within ${exitTimeoutMs} ms of the kill${k.ok ? '' : ` (kill failed: ${k.message})`}`);
      return { exited: false, closed: false, problems };
    }
  }
  if (port == null) return { exited: true, closed: true, problems };
  const closed = await waitForPortClosed(host, port, closeTimeoutMs);
  if (!closed) problems.push(`port ${port} still accepts connections ${closeTimeoutMs} ms after the harness's spine (pid ${proc.pid}) exited`);
  return { exited: true, closed, problems };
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
 *  - stop()        — stop the process AND delete the temp DB; TERMINAL;
 *  - stopKeepDb()  — stop the process, keep the DB (a mid-session outage);
 *  - restart()     — start the server again on the SAME port with the SAME DB and
 *                    token (after stopKeepDb); retries briefly while the port frees;
 *  - isRunning()   — whether the harness's process is up;
 *  - spawnedPids() — every PID this target spawned (tests prove a stop killed them).
 * Every one of these acts only on the process this harness itself started.
 *
 * KBT-LH2-S2: the lifecycle operations are SERIALISED (one queue): none overlaps another.
 * stop() marks the target terminal synchronously, before its first await, so a restart
 * requested during or after a stop never spawns a child; the DB folder is removed only in
 * stop's own turn, after the child it may have to wait for has been killed and has exited,
 * never while a child is starting. A stop (either kind) issued while a restart is in its
 * retry loop cancels the loop: no further spawn; restart() rejects as cancelled (an
 * attempt already starting finishes first and the stop then kills it).
 *
 * KBT-LH2-S3: `dbPath` is validated by the harness itself (assertScratchDbPath) before
 * anything is seeded or spawned. `port` (optional, tests only) asks for a specific port
 * instead of an ephemeral one; 8848 is always refused. */
export async function spawnRealSpine({
  hermesRepoPath,
  pythonPath,
  readyTimeoutMs = 10_000,
  seedProjects = [],
  port: requestedPort,
} = {}) {
  if (!hermesRepoPath) throw new Error('spine-unavailable: hermesRepoPath is required');
  if (requestedPort != null) assertScratchPort(requestedPort);
  const resolvedPython = pythonPath || join(hermesRepoPath, '.venv', 'Scripts', 'python.exe');
  assertScratchRoot(tmpdir(), { hermesRepoPath }); // before anything is created there
  const dbDir = mkdtempSync(join(tmpdir(), 'spine_probe_'));
  const dbPath = join(dbDir, 'spine.db');
  try {
    assertScratchDbPath(dbPath, { hermesRepoPath });
  } catch (e) {
    rmSync(dbDir, { recursive: true, force: true }); // the empty directory mkdtemp just made
    throw e;
  }
  const dbFresh = !existsSync(dbPath);
  const token = randomUUID();
  const host = '127.0.0.1';
  const pids = [];
  // A failed start says which temp dir and which spawned PIDs it used (tests prove both gone).
  const fail = (e) => { e.dbDir = dbDir; e.spawnedPids = pids.slice(); return e; };

  let seededProjects = [];
  if (seedProjects.length) {
    try {
      seededProjects = seedRealSpineProjects(resolvedPython, hermesRepoPath, dbPath, seedProjects);
    } catch (e) {
      rmSync(dbDir, { recursive: true, force: true });
      throw fail(new Error(`spine-unavailable: could not seed a fixture project: ${e.message}`, { cause: e }));
    }
  }

  let port;
  try {
    port = requestedPort != null ? requestedPort : await findFreePort();
  } catch (e) {
    rmSync(dbDir, { recursive: true, force: true });
    throw fail(new Error(`spine-unavailable: could not reserve an ephemeral port: ${e.message}`, { cause: e }));
  }

  const launchOpts = { resolvedPython, hermesRepoPath, host, port, dbPath, token, readyTimeoutMs, onSpawn: (p) => pids.push(p.pid) };
  let proc;
  try {
    proc = await launchSpineProcess(launchOpts);
  } catch (e) {
    // The DB folder goes only once the child is known to have exited (never under a
    // live or starting child).
    if (!e.childAlive) rmSync(dbDir, { recursive: true, force: true });
    throw fail(e);
  }

  let removed = false;
  let terminal = false;      // set by stop() synchronously: no spawn after it, ever
  let activeRestart = null;  // { cancelled, wake } while a restart's loop runs
  let queue = Promise.resolve();
  /** Run `op` after every lifecycle operation queued before it (KBT-LH2-S2). */
  const enqueue = (op) => {
    const run = queue.then(op);
    queue = run.catch(() => {});
    return run;
  };
  const cancelRestart = () => {
    if (activeRestart) { activeRestart.cancelled = true; activeRestart.wake(); }
  };
  const stopErr = (r) => new Error(`spine-unavailable: stopping the harness spine failed: ${r.problems.join('; ')}`);

  return {
    kind: 'real',
    url: `http://${host}:${port}/mcp`,
    token,
    seededProjects,
    host,
    port,
    dbPath,
    dbDir,
    dbFresh,
    isRunning: () => !!proc && proc.exited() === null,
    spawnedPids: () => pids.slice(),
    stop() {
      // Terminal BEFORE the first await: a restart requested from here on never spawns.
      terminal = true;
      cancelRestart();
      return enqueue(async () => {
        const r = await stopSpineProcess(proc, { host, port });
        if (r.exited) proc = null;
        // Never remove the DB under a child that is still alive.
        if (r.exited && !removed) { removed = true; rmSync(dbDir, { recursive: true, force: true }); }
        if (r.problems.length) throw stopErr(r);
      });
    },
    stopKeepDb() {
      cancelRestart();
      return enqueue(async () => {
        const r = await stopSpineProcess(proc, { host, port });
        if (r.exited) proc = null;
        if (r.problems.length) throw stopErr(r);
      });
    },
    restart({ attempts = 5, retryDelayMs = 300 } = {}) {
      if (terminal) return Promise.reject(new Error('spine-unavailable: restart after stop() — the harness spine is stopped for good'));
      return enqueue(async () => {
        if (terminal) throw new Error('spine-unavailable: restart after stop() — the harness spine is stopped for good');
        if (proc && proc.exited() === null) throw new Error('spine-unavailable: restart while the harness spine is still running (stopKeepDb first)');
        const ctl = { cancelled: false, wake: () => {} };
        activeRestart = ctl;
        try {
          let lastErr = null;
          for (let i = 0; i < attempts; i += 1) {
            if (terminal || ctl.cancelled) {
              throw new Error(`spine-unavailable: restart cancelled by a stop${lastErr ? ` (last attempt: ${lastErr.message})` : ''}`);
            }
            try {
              proc = await launchSpineProcess(launchOpts);
              return;
            } catch (e) {
              lastErr = e; // e.g. the port not yet released, or held by another process
              if (e.childAlive) throw e; // a child that would not die: never spawn another
            }
            if (i < attempts - 1) {
              await new Promise((r) => {
                const t = setTimeout(r, retryDelayMs);
                ctl.wake = () => { clearTimeout(t); r(); };
              });
            }
          }
          throw lastErr;
        } finally {
          if (activeRestart === ctl) activeRestart = null;
        }
      });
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

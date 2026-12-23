import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import process from 'node:process';
import { setTimeout as pause } from 'node:timers/promises';
import { createMcpTestServer } from './spine-mcp-test-server.js';
import { HAS_JOB_OBJECTS, JobGroup, startGroup } from './parity-job-group.js';
import { ScratchFolder } from './parity-scratch-folder.js';

export { PROTECTED_ROOTS_ENV, protectedRoots, assertScratchDbPath } from './parity-scratch-folder.js';

/**
 * D1 — HARNESS LIFECYCLE half of the two-step-category split: spawning the
 * real spine (temp DB, ephemeral port), resetting mock memory, teardown.
 * ASYMMETRIC BY NATURE, never diffed — nothing exported here returns a
 * StepResult ({ status, contentType, body }); only parity-wire-step.js does.
 * The mock's reset existing where the real spine has none is not a parity
 * violation because lifecycle is not a wire step.
 *
 * How a scratch Spine is started, judged ready, stopped and deleted is specified in
 * docs/scratch-spine-process-group.md (KBT-LH3): one process group per start, readiness
 * by the group owning the port, one cleanup order for every path.
 */

/** The LIVE spine's port (the Spine server on 127.0.0.1). The harness never
 *  spawns, restarts or points anything at it (KBT-LH1 part B). */
export const LIVE_SPINE_PORT = 8848;

const HOST = '127.0.0.1';
/** How long a stop waits for the port to be free. Its last look at the listener table may
 *  start just before this runs out, and then take HELPER_LIMITS.queryMs more. */
export const PORT_FREE_MS = 10_000;
const SEED_MS = 60_000;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** `promise`'s value, or undefined after `ms`; leaves no timer behind. */
async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((r) => { timer = setTimeout(r, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

function assertScratchPort(port) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`spine-unavailable: invalid port ${port}`);
  if (port === LIVE_SPINE_PORT) throw new Error(`spine-unavailable: refusing to start a spine on the live port ${LIVE_SPINE_PORT}`);
}

/* ---------------- KBT-LH2-S1: the identity check ---------------- */

/** The MCP `initialize` result with a `serverInfo` object in a JSON or event-stream body,
 *  or null: parsed, never searched for as text (KBT-LH3-S5). */
function initializeResult(contentType, body) {
  const texts = /text\/event-stream/i.test(contentType)
    ? body.split(/\r?\n\r?\n/).map((event) => event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n'))
    : [body];
  for (const text of texts) {
    let message;
    try { message = JSON.parse(text); } catch { continue; }
    const info = message?.id === 1 ? message.result?.serverInfo : null;
    if (info && typeof info === 'object' && !Array.isArray(info)) return message.result;
  }
  return null;
}

/** One MCP `initialize` POST on its own connection (no pooling). Resolves
 *  { status, result, session } once the body holds an initialize result, ends, or fails the
 *  status; rejects on a network error, after `timeoutMs`, or once `signal` aborts. The
 *  request is destroyed whichever way it ends. */
function mcpInitialize({ host, port, token, timeoutMs, signal }) {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'kanbantt-parity-harness', version: '0' } },
  });
  return new Promise((resolvePromise, reject) => {
    let done = false;
    const onAbort = () => finish(reject, new Error('cancelled'));
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(v);
      req.destroy();
    };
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
      const out = () => ({
        status: res.statusCode,
        result: res.statusCode === 200 ? initializeResult(res.headers['content-type'] || '', body) : null,
        session: res.headers['mcp-session-id'] || null,
      });
      if (res.statusCode !== 200) { res.resume(); res.on('end', () => finish(resolvePromise, out())); return; }
      // An event stream may stay open after its answer, so each chunk is tried.
      res.on('data', (chunk) => { body += chunk; const o = out(); if (o.result) finish(resolvePromise, o); });
      res.on('end', () => finish(resolvePromise, out()));
      res.on('error', (e) => finish(reject, e));
    });
    const timer = setTimeout(() => finish(reject, new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
    signal?.addEventListener('abort', onAbort);
    req.on('error', (e) => finish(reject, e));
    req.end(payload);
  });
}

/** Closes the identity check's session, best effort, within `timeoutMs` IN TOTAL: a server
 *  that keeps trickling bytes cannot hold it open (KBT-LH3-S5), nor past `signal`. */
function mcpDeleteSession({ host, port, token, session, timeoutMs, signal }) {
  return new Promise((resolvePromise) => {
    const req = http.request({
      host, port, path: '/mcp', method: 'DELETE', agent: false,
      headers: { authorization: `Bearer ${token}`, 'mcp-session-id': session, connection: 'close' },
    }, (res) => { res.resume(); res.on('end', done); res.on('error', done); });
    const timer = setTimeout(done, timeoutMs);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolvePromise(); req.destroy(); }
    signal?.addEventListener('abort', done);
    req.on('error', done);
    req.on('close', done);
    req.end();
  });
}

/** KBT-LH2-S1: the server on host:port is the spine THIS harness started — an answer only
 *  it can give: a request with a random WRONG token is refused with 401 (a server that
 *  accepts anything is not it), and an MCP initialize with the harness's own throwaway
 *  token returns 200 with a parsed result holding serverInfo (a server that refuses
 *  everything is not it). Only a process holding the harness's token can pass both.
 *  Network-level errors are retried briefly; a wrong answer fails at once. Throws a
 *  spine-unavailable Error (the token never appears in it).
 *
 *  KBT-SG1-S2, both optional: once `signal` aborts, the request in flight is destroyed and
 *  no other is sent. `beforeRequest` runs immediately before EVERY request, retries and the
 *  session delete included; if it throws, that request is not sent and the check fails with
 *  its error, without a retry. */
export async function verifySpineIdentity({ host, port, token, timeoutMs = 3000, tries = 3, signal, beforeRequest }) {
  const assertNotCancelled = () => {
    if (signal?.aborted) throw new Error(`spine-unavailable: the identity check on port ${port} was cancelled`);
  };
  const mayConnect = async () => {
    assertNotCancelled();
    await beforeRequest?.();
    assertNotCancelled();
  };
  /** The answer, or { error } for a network-level failure, which may be retried. */
  const initialize = async (bearer) => {
    await mayConnect();
    return mcpInitialize({ host, port, token: bearer, timeoutMs, signal }).catch((error) => ({ error }));
  };
  let lastErr = null;
  for (let i = 0; i < tries; i += 1) {
    const wrong = await initialize(randomUUID());
    const right = wrong.status === 401 ? await initialize(token) : null;
    const error = wrong.error ?? right?.error;
    if (error) {
      lastErr = error;
      await pause(100, undefined, { signal }).catch(() => { /* cancelled: thrown just below */ });
      assertNotCancelled();
      continue;
    }
    if (wrong.status !== 401) {
      throw new Error(`spine-unavailable: port ${port} answered, but not as the harness's spine: a request with a wrong token got HTTP ${wrong.status}, not 401 (another process holds the port?)`);
    }
    if (right.result === null) {
      throw new Error(`spine-unavailable: port ${port} answered, but not as the harness's spine: an MCP initialize with the harness's token got HTTP ${right.status}${right.status === 200 ? ' without MCP serverInfo' : ''} (another process holds the port?)`);
    }
    if (right.session) {
      await mayConnect();
      await mcpDeleteSession({ host, port, token, session: right.session, timeoutMs: 2000, signal });
    }
    assertNotCancelled();
    return;
  }
  throw new Error(`spine-unavailable: port ${port} answered, but the identity check could not complete: ${lastErr && lastErr.message}`);
}

/* ---------------- ports ---------------- */

function findFreePortOnce() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, HOST, () => {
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

/** Binds and releases the port. Resolves null when that worked, else why it did not. */
function bindFailure(port) {
  return new Promise((r) => {
    const srv = net.createServer();
    srv.once('error', (e) => r(`port ${port} cannot be bound (${e.code})`));
    srv.listen({ port, host: HOST, exclusive: true }, () => srv.close(() => r(null)));
  });
}

/** Whether something accepts connections on the port. */
function portAccepts(port) {
  return new Promise((r) => {
    const sock = net.connect({ host: HOST, port });
    sock.once('connect', () => { sock.destroy(); r(true); });
    sock.once('error', () => { sock.destroy(); r(false); });
  });
}

/** The listeners that a connection to 127.0.0.1 reaches: those bound to it exactly, or else
 *  those on all addresses. */
function reachable(listeners) {
  const exact = listeners.filter((l) => l.address === HOST);
  return exact.length ? exact : listeners;
}

const describeHolder = (l) => `pid ${l.pid} (${l.name ?? 'name unavailable'})`;

/* ---------------- one scratch spine: its state, start and cleanup ---------------- */

/** FIXTURE ARRANGEMENT, not a wire step (D1's own category boundary): the real
 * spine advertises NO tool that creates a Project — `project_list` is
 * read-only, and `card_create` REQUIRES a live `project_id` it enumerates.
 * There is no MCP route to a project, so build-2 coverage seeds one directly
 * against the temp DB file, exactly the way the spine's OWN test suite does
 * (tests/spine_server/_util.py's `seed()`: `Spine(Store(path)).create_project`)
 * — before the server process starts, so there is no concurrent writer. This
 * mirrors the mock's existing `opts.projects` fixture option; it does not
 * touch, call, or diff a wire step and is never itself a diffed StepResult. */
const SEED_SCRIPT = [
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

/** The state of one scratch spine. `group` is the record of a process group that is not yet
 *  confirmed ended (KBT-LH3-S1); `portOwed` says a start owned the port and no check has
 *  yet seen it free again; `recordOwed` says an ended group may have written a database that
 *  is not recorded yet (KBT-SG1-S4); `unknown` is final: a group nobody can count any more. */
class ScratchSpine {
  constructor({ hermesRepoPath, pythonPath, readyTimeoutMs, seedTimeoutMs, helperScript, limits }) {
    this.hermesRepoPath = hermesRepoPath;
    this.pythonPath = pythonPath || join(hermesRepoPath, '.venv', 'Scripts', 'python.exe');
    this.readyTimeoutMs = readyTimeoutMs;
    this.seedTimeoutMs = seedTimeoutMs;
    this.helperScript = helperScript;
    this.limits = limits;
    this.folder = new ScratchFolder({ hermesRepoPath }); // refuses before anything is created
    this.token = randomUUID();
    this.port = null;
    this.group = null;
    this.portOwed = false;
    this.recordOwed = null; // { emptyAt, retry }
    this.unknown = null;
    this.pids = [];
    this.helperPids = [];
  }

  _noteHelper(group) {
    if (group.helperPid !== null) this.helperPids.push(group.helperPid);
  }

  /** Starts `args` under the checkout's Python as a new group, recorded before any wait. */
  _open(args, { env = {}, capture = false } = {}) {
    this.folder.check();
    if (this.folder.dbIdentity === null) this.folder.assertNoDatabase();
    this.group = startGroup({
      pythonPath: this.pythonPath,
      script: this.helperScript,
      command: [this.pythonPath, ...args],
      cwd: this.hermesRepoPath,
      // Read-only use of the spine checkout: no __pycache__ written into it.
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...env },
      port: this.port ?? 0,
      capture,
      limits: this.limits,
    });
    this._noteHelper(this.group);
    return this.group;
  }

  /** Seeds projects in a group of its own, ended and cleaned up before this resolves. */
  async seed(names) {
    const group = this._open(['-c', SEED_SCRIPT, this.folder.dbPath, JSON.stringify(names)], { capture: true });
    await group.start();
    const exit = await within(Promise.race([group.exited, group.helperGone]), this.seedTimeoutMs);
    if (!exit) throw new Error(group.helperExited ? 'the job helper exited first' : `the seeder did not finish within ${this.seedTimeoutMs} ms`);
    if (exit.code !== 0) throw new Error(`the seeder exited with code ${exit.code}: ${exit.stderr.trim()}`);
    await this.cleanUp({ remove: false });
    return JSON.parse(exit.stdout);
  }

  /** Starts ONE server process and resolves once it is ready: a process of ITS group owns
   *  the port, and then the identity check passes. Any failure rejects with a
   *  spine-unavailable Error and leaves the group recorded for cleanUp. */
  async launch(cancel = null) {
    const { port, token, folder } = this;
    const group = this._open(['-m', 'spine_server.server'], {
      // These variable names are read by the spine server (a separate repository),
      // so they are kept exactly as it expects them (risk register C10).
      env: {
        // A scratch spine never backs up anywhere: its Drive backup key points at a file
        // that does not exist beside the temp DB, so the backup stays DORMANT even when the
        // environment names a real key.
        CLAUNKER_SPINE_SA_KEY: join(folder.dir, 'no-sa-key-scratch.json'),
        CLAUNKER_SPINE_TOKEN: token,
        CLAUNKER_SPINE_DB: folder.dbPath,
        CLAUNKER_SPINE_HOST: HOST,
        CLAUNKER_SPINE_PORT: String(port),
      },
    });
    const over = new AbortController();
    const exitedEarly = () => new Error(`spine-unavailable: the harness's spine process exited before it was ready on port ${port} (code=${group.exit.code}; another process holding the port makes its bind fail)`);
    try {
      try { await group.start(); } finally { if (group.pid) this.pids.push(group.pid); }
      // Nothing is sent to the port unless our own group holds it, checked before every
      // request, nor once this start is over (KBT-SG1-S2).
      const ready = (async () => {
        if (!(await this._waitForOwnPort(group, () => over.signal.aborted))) return;
        const beforeRequest = HAS_JOB_OBJECTS ? () => this._assertOwnPort(group) : undefined;
        await verifySpineIdentity({ host: HOST, port, token, signal: over.signal, beforeRequest });
      })();
      const racers = [ready, group.exited.then(() => { throw exitedEarly(); })];
      if (cancel) racers.push(cancel.requested.then(() => { throw cancelledError(); }));
      try {
        await Promise.race(racers);
      } finally {
        over.abort();
        await ready.catch(() => { /* the race already has this start's error */ });
      }
      if (group.exit) throw exitedEarly();
      if (cancel?.cancelled) throw cancelledError();
      this.portOwed = true;
    } catch (e) {
      const holder = this.portOwed ? null : await this._foreignHolder(group);
      if (holder) {
        e.portHolder = { pid: holder.pid, name: holder.name };
        e.message += ` — port ${port} is held by ${describeHolder(holder)}`;
      }
      throw e;
    }
  }

  /** Whether the port has a listener and every one that 127.0.0.1 reaches is in `group`. */
  async _ownsPort(group) {
    const owners = reachable(await group.listeners());
    return owners.length > 0 && owners.every((l) => l.member);
  }

  /** Throws unless `group` holds the port now: a snapshot, like every look at the table. */
  async _assertOwnPort(group) {
    if (!(await this._ownsPort(group))) throw new Error(`spine-unavailable: port ${this.port} is no longer held by the harness's own processes, so nothing more is sent to it`);
  }

  /** Readiness, first half: resolves true once the port's listener is a member of `group`,
   *  false if `over()` first. */
  async _waitForOwnPort(group, over) {
    const deadline = Date.now() + this.readyTimeoutMs;
    while (!over()) {
      if (HAS_JOB_OBJECTS) {
        if (await this._ownsPort(group)) {
          this.portOwed = true;
          return !over();
        }
      } else if (await portAccepts(this.port)) {
        return !over();
      }
      if (Date.now() > deadline) throw new Error(`spine-unavailable: the harness's spine was not listening on port ${this.port} after ${this.readyTimeoutMs} ms`);
      await delay(50);
    }
    return false;
  }

  /** A process outside the group that holds the port, or null (also when nobody can tell). */
  async _foreignHolder(group) {
    if (!HAS_JOB_OBJECTS || group.lost) return null;
    try {
      return reachable(await group.listeners()).find((l) => !l.member) ?? null;
    } catch {
      return null;
    }
  }

  /** Waits until the port is free: no listener in the system's table and a test bind works.
   *  Resolves null, or why it is not (naming the holder) once the time is up. */
  async _portHeldBecause() {
    const deadline = Date.now() + (this.limits.portFreeMs ?? PORT_FREE_MS);
    for (;;) {
      const own = this.group !== null && !this.group.lost;
      let why;
      try {
        if (HAS_JOB_OBJECTS) {
          const [holder] = own ? await this.group.listeners() : await this._listenersOnce();
          why = holder ? `port ${this.port} is still held by ${describeHolder(holder)}` : await bindFailure(this.port);
        } else {
          why = await portAccepts(this.port) ? `port ${this.port} still accepts connections` : null;
        }
      } catch (e) {
        why = `port ${this.port} could not be checked: ${e.message}`;
      }
      if (why === null || Date.now() >= deadline) return why;
      await delay(own ? 50 : 500);
    }
  }

  _listenersOnce() {
    return JobGroup.listenersOnce({
      pythonPath: this.pythonPath, script: this.helperScript, port: this.port, limits: this.limits, onSpawn: (g) => this._noteHelper(g),
    });
  }

  /** The ONE cleanup, in the order of the design note's section 2.2; a repeated call does
   *  only what is outstanding. Any failure keeps the folder and throws, naming the step. */
  async cleanUp({ remove }) {
    const { folder } = this;
    const failed = (step, why) => new Error(`spine-unavailable: cleaning up the harness spine failed at "${step}": ${why}; the scratch folder is kept: ${folder.dir}`);
    const attempt = (step, fn) => { try { return fn(); } catch (e) { throw failed(step, e.message); } };
    if (this.unknown !== null) throw failed('stop the group', this.unknown);
    if (folder.deleted) return;

    if (this.group) {
      let empty;
      try {
        empty = await this.group.stop();
      } catch (e) {
        // Windows ends the group with the helper's last job handle, but nobody can count it.
        const gone = await this.group.kill();
        this.unknown = `its state is unknown for good: ${e.message}${gone ? '' : '; the helper did not exit after the kill either'}`;
        throw failed('stop the group', this.unknown);
      }
      if (!empty) throw failed('stop the group', `${this.group.active} process(es) still active`);
      if (this.group.mayHaveRun) this.recordOwed ??= { emptyAt: Date.now(), retry: false };
    }

    // From here on the group is empty, so a problem never skips the helper's shutdown.
    const problems = [];
    if (this.recordOwed) {
      try {
        folder.recordDatabase(this.recordOwed.retry ? this.recordOwed.emptyAt : null);
        this.recordOwed = null;
      } catch (e) {
        this.recordOwed.retry = true;
        problems.push(['record the database', e.message]);
      }
    }
    if (this.portOwed) {
      const why = await this._portHeldBecause();
      if (why === null) this.portOwed = false;
      else problems.push(['confirm the port is free', why]);
    }
    if (this.group) {
      if (await this.group.shutdown()) this.group = null;
      else problems.push(['shut down the helper', `the helper (pid ${this.group.helperPid}) did not exit after the kill`]);
    }
    if (problems.length) throw failed(problems.map(([step]) => step).join('" and "'), problems.map(([, why]) => why).join('; '));

    attempt('re-check the scratch folder', () => folder.check());
    if (remove) attempt('delete the folder', () => folder.remove());
  }

  /** cleanUp after `error`: a cleanup failure is added to it, never hidden behind it.
   *  Resolves whether the cleanup succeeded. */
  async cleanUpAfter(error, options) {
    try {
      await this.cleanUp(options);
      return true;
    } catch (e) {
      error.message += ` — and ${e.message}`;
      return false;
    }
  }
}

const cancelledError = (last) => new Error(`spine-unavailable: restart cancelled by a stop${last ? ` (last attempt: ${last.message})` : ''}`);
const terminalError = () => new Error('spine-unavailable: restart after stop() — the harness spine is stopped for good');

/** Spawn a freshly-provisioned real spine: temp DB, ephemeral port, a
 * throwaway Bearer token (never logged, never persisted, never the token of
 * any already-running spine — this never touches an existing process or its
 * default db). D6 — SPAWN DISCIPLINE: any failure (bad python path, process
 * exits before its port opens, port never opens) throws an explicit
 * spine-unavailable Error. There is no skip state. `seedProjects` (optional,
 * default none) is a list of project names to seed before the server starts —
 * see SEED_SCRIPT above for why this exists at all.
 *
 * The returned target (KBT-LH1 part B) also exposes `host`, `port`, `dbPath` and
 * `dbFresh` (the DB file did not exist before this call: a new mkdtemp directory), and:
 *  - stop()        — stop the process group AND delete the temp DB; TERMINAL;
 *  - stopKeepDb()  — stop the process group, keep the DB (a mid-session outage);
 *  - restart()     — start the server again on the SAME port with the SAME DB and
 *                    token (after stopKeepDb); retries briefly;
 *  - isRunning()   — whether a process group is recorded (not yet confirmed ended);
 *  - spawnedPids() — the first process of every server start;
 *  - helperPids()  — every helper process used (the owners of the groups).
 * Every one of these acts only on processes this harness itself started. On Windows they
 * live in one job object per start, so a stop ends all of them, launcher or not
 * (KBT-LH3-S2), and a stop that cannot confirm that keeps the folder and says so.
 *
 * KBT-LH2-S2: the lifecycle operations are SERIALISED (one queue): none overlaps another.
 * stop() marks the target terminal synchronously, before its first await, so a restart
 * requested during or after it never spawns. A stop of EITHER kind cancels every restart
 * called before it, running or queued, even one whose server is starting: it rejects as
 * cancelled. A restart called after stopKeepDb() runs.
 *
 * A failed first start has no target to return, so its error carries `dbDir`,
 * `dbDirIdentity` (which folder the harness created, as on the target), `spawnedPids`, `helperPids`, `portHolder` when another process holds the port, and
 * `cleanup()`, which retries what its own cleanup left outstanding.
 *
 * `port` (tests only) asks for a specific port instead of an ephemeral one; 8848 is always
 * refused. `helperScript`, `limits` and `seedTimeoutMs` are for tests only too. */
export async function spawnRealSpine({
  hermesRepoPath,
  pythonPath,
  readyTimeoutMs = 10_000,
  seedProjects = [],
  port: requestedPort,
  seedTimeoutMs = SEED_MS,
  helperScript,
  limits = {},
} = {}) {
  if (!hermesRepoPath) throw new Error('spine-unavailable: hermesRepoPath is required');
  if (requestedPort != null) assertScratchPort(requestedPort);
  const spine = new ScratchSpine({ hermesRepoPath, pythonPath, readyTimeoutMs, seedTimeoutMs, helperScript, limits });
  const { folder } = spine;
  const dbFresh = !existsSync(folder.dbPath);

  let queue = Promise.resolve();
  /** Run `op` after every lifecycle operation queued before it (KBT-LH2-S2). */
  const enqueue = (op) => {
    const run = queue.then(op);
    queue = run.catch(() => {});
    return run;
  };

  let seededProjects = [];
  try {
    if (seedProjects.length) {
      try {
        seededProjects = await spine.seed(seedProjects);
      } catch (e) {
        throw new Error(`spine-unavailable: could not seed a fixture project: ${e.message}`, { cause: e });
      }
    }
    try {
      spine.port = requestedPort ?? await findFreePort();
    } catch (e) {
      throw new Error(`spine-unavailable: could not reserve an ephemeral port: ${e.message}`, { cause: e });
    }
    await spine.launch();
  } catch (e) {
    await spine.cleanUpAfter(e, { remove: true });
    throw Object.assign(e, {
      dbDir: folder.dir,
      dbDirIdentity: folder.identity,
      spawnedPids: spine.pids.slice(),
      helperPids: spine.helperPids.slice(),
      cleanup: () => enqueue(() => spine.cleanUp({ remove: true })),
    });
  }

  let terminal = false;       // set by stop() synchronously: no spawn after it, ever
  const restarts = new Set(); // the cancellation of every restart not yet settled
  const cancelRestarts = () => { for (const c of restarts) c.request(); };

  return {
    kind: 'real',
    url: `http://${HOST}:${spine.port}/mcp`,
    token: spine.token,
    seededProjects,
    host: HOST,
    port: spine.port,
    dbPath: folder.dbPath,
    dbDir: folder.dir,
    dbDirIdentity: folder.identity,
    dbFresh,
    isRunning: () => spine.group !== null,
    spawnedPids: () => spine.pids.slice(),
    helperPids: () => spine.helperPids.slice(),
    stop() {
      // Terminal BEFORE the first await: a restart requested from here on never spawns.
      terminal = true;
      cancelRestarts();
      return enqueue(() => spine.cleanUp({ remove: true }));
    },
    stopKeepDb() {
      cancelRestarts();
      return enqueue(() => spine.cleanUp({ remove: false }));
    },
    restart({ attempts = 5, retryDelayMs = 300 } = {}) {
      if (terminal) return Promise.reject(terminalError());
      const cancel = { cancelled: false };
      cancel.requested = new Promise((r) => { cancel.request = () => { cancel.cancelled = true; r(); }; });
      restarts.add(cancel);
      return enqueue(async () => {
        try {
          if (terminal) throw terminalError();
          if (cancel.cancelled) throw cancelledError();
          if (spine.group) throw new Error('spine-unavailable: restart while the harness spine is still running or not confirmed ended (stopKeepDb first)');
          if (spine.portOwed) throw new Error(`spine-unavailable: restart refused: port ${spine.port} has not been seen free since the last start owned it (stopKeepDb or stop first)`);
          if (spine.recordOwed) throw new Error('spine-unavailable: restart refused: the database of the last start is not recorded yet (stopKeepDb or stop first)');
          let last = null;
          for (let i = 0; i < attempts; i += 1) {
            if (cancel.cancelled) throw cancelledError(last);
            try {
              await spine.launch(cancel);
              return;
            } catch (e) {
              last = e; // e.g. the port is held by another process
              if (!(await spine.cleanUpAfter(e, { remove: false }))) throw e; // never start another
            }
            if (i < attempts - 1) await within(cancel.requested, retryDelayMs);
          }
          throw last;
        } finally {
          restarts.delete(cancel);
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

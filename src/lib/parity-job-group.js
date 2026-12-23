import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

/**
 * Node's side of scripts/parity-job-host.py: one JobGroup is one helper process that owns
 * one Windows Job Object holding every process a scratch Spine (or its seeder) starts.
 * Design: docs/scratch-spine-process-group.md, section 1. Elsewhere a DirectGroup stands
 * in: one process, no helper.
 */

export const HELPER_SCRIPT = fileURLToPath(new URL('../../scripts/parity-job-host.py', import.meta.url));

/** How long Node waits for the helper. stopReplyMs covers the helper's own 5 s wait for an
 *  empty group; helperExitMs applies twice (after stdin closes, then after the kill). */
export const HELPER_LIMITS = Object.freeze({
  helloMs: 15_000,
  startedMs: 15_000,
  stopReplyMs: 15_000,
  queryMs: 5_000,
  helperExitMs: 5_000,
});

const STDERR_TAIL = 600;

/** The base interpreter behind `pythonPath`: the `home` line of its venv's pyvenv.cfg, or
 *  `pythonPath` itself when it belongs to no venv. */
export function baseInterpreter(pythonPath) {
  const cfg = join(dirname(dirname(pythonPath)), 'pyvenv.cfg');
  let text;
  try {
    text = readFileSync(cfg, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return pythonPath;
    throw new Error(`spine-unavailable: could not read ${cfg}: ${e.message}`, { cause: e });
  }
  const home = /^[ \t]*home[ \t]*=[ \t]*(\S.*?)[ \t]*$/m.exec(text);
  if (!home) throw new Error(`spine-unavailable: ${cfg} has no home line`);
  return join(home[1], 'python.exe');
}

/** The helper died, stopped answering, sent something that is no answer (KBT-SG1-S6) or is not
 *  the process Node spawned. */
export class HelperLostError extends Error {}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPid = (v) => Number.isInteger(v) && v >= 0;
const isText = (v) => typeof v === 'string';
const isListener = (l) => isObject(l) && isPid(l.pid) && isText(l.address) && (l.name === null || isText(l.name)) && typeof l.member === 'boolean';

/** Every event the helper may send, and whether a message has the fields that event needs. */
const EVENTS = new Map([
  ['hello', (e) => isPid(e.pid)],
  ['started', (e) => isPid(e.pid)],
  ['failed', (e) => isText(e.step) && Number.isInteger(e.code) && (e.pid === null || isPid(e.pid))],
  ['exited', (e, capture) => Number.isInteger(e.code) && (!capture || (isText(e.stdout) && isText(e.stderr)))],
  ['empty', () => true],
  ['not-empty', (e) => Number.isInteger(e.active)],
  ['members', (e) => Array.isArray(e.pids) && e.pids.every(isPid)],
  ['port-owner', (e) => (Array.isArray(e.listeners) ? e.listeners.every(isListener) : Number.isInteger(e.error))],
]);

/** What is wrong with a parsed message whenever it comes, or null. */
function malformed(e, capture) {
  if (!isObject(e)) return 'a message that is not an object';
  const hasFields = EVENTS.get(e.event);
  if (!hasFields) return `an unknown event ${JSON.stringify(e.event ?? null).slice(0, 60)}`;
  return hasFields(e, capture) ? null : `"${e.event}" without the fields it needs`;
}

export class JobGroup {
  /** Spawns the helper at once. `command` ([exe, ...args]) runs in `cwd` with `env`; without
   *  a command the helper only reads the listener table once. */
  constructor({ pythonPath, script = HELPER_SCRIPT, command = null, cwd, env, port = 0, capture = false, limits = {} }) {
    this.limits = { ...HELPER_LIMITS, ...limits };
    this.pid = null;          // the first process of the group
    this.exit = null;         // its { code, stdout?, stderr? } once it has exited
    this.mayHaveRun = false;  // some of the group's code may have run
    this.empty = command === null; // confirmed: no process is left in the group
    this.helperExited = false;
    this.lost = null;
    this._capture = capture;
    this._due = ['hello'];    // the events that may come next without being asked for
    this._afterHello = command === null ? ['port-owner'] : ['started', 'failed'];
    this._inbox = [];         // those that came before anyone waited for them
    this._waiter = null;
    this._requests = 0;
    this._turn = Promise.resolve();
    this._stderr = '';
    this.exited = new Promise((r) => { this._onExited = r; });
    this.helperGone = new Promise((r) => { this._onHelperGone = r; });

    const args = ['-I', '-B', script, '--port', String(port)];
    if (command === null) args.push('--once');
    else args.push(...(capture ? ['--capture'] : []), '--cwd', cwd, '--', ...command);
    this.child = spawn(baseInterpreter(pythonPath), args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.helperPid = this.child.pid ?? null;
    this.child.stdin.on('error', () => { /* a dead helper is reported by its exit */ });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (s) => { this._stderr = (this._stderr + s).slice(-STDERR_TAIL); });
    let buffered = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (s) => {
      const lines = (buffered + s).split('\n');
      buffered = lines.pop();
      for (const line of lines) if (line.trim()) this._onLine(line);
    });
    this.child.once('exit', () => { this.helperExited = true; this._onHelperGone(); });
    // 'close' comes after the last output line, so an answer already written still counts.
    this.child.once('close', (code, signal) => this._lose(`the job helper (pid ${this.helperPid}) exited (code=${code}, signal=${signal})${this._stderr ? `: ${this._stderr.trim()}` : ''}`));
    this.child.once('error', (e) => {
      if (this.helperPid !== null) return;
      this.empty = true; // never spawned: there is no group
      this.helperExited = true;
      this._onHelperGone();
      this._lose(`could not spawn the job helper: ${e.message}`);
    });
  }

  /** Whether a well-formed message comes at its proper point: it is due by itself, or it
   *  answers the request that is waiting, by number. Type alone would not do: a stray reply
   *  can already be on its way when the command is sent (KBT-SG1-S6). A due message is used
   *  up here: it is replaced by what may follow it. */
  _inTurn(e) {
    if (this._due.includes(e.event)) {
      if (e.event === 'hello') this._due = this._afterHello;
      else this._due = e.event === 'started' ? ['exited'] : [];
      return true;
    }
    const w = this._waiter;
    return w !== null && w.request !== null && w.request === e.request && w.types.includes(e.event);
  }

  /** Takes one line of the helper's output. Never throws: anything but a well-formed message
   *  at its proper point makes the helper lost. */
  _onLine(line) {
    let e;
    try { e = JSON.parse(line); } catch { this._lose('the job helper wrote something that is not JSON'); return; }
    const wrong = malformed(e, this._capture) ?? (this._inTurn(e) ? null : `"${e.event}" out of turn`);
    if (wrong) { this._lose(`the job helper (pid ${this.helperPid}) sent ${wrong}`); return; }
    if (e.event === 'exited') { this.exit = e; this._onExited(e); return; }
    const w = this._waiter;
    if (w && w.types.includes(e.event)) { this._waiter = null; clearTimeout(w.timer); w.resolve(e); } else if (!this.lost) this._inbox.push(e);
  }

  _lose(why) {
    this.lost ??= why;
    const w = this._waiter;
    if (w) { this._waiter = null; clearTimeout(w.timer); w.reject(new HelperLostError(this.lost)); }
  }

  /** The next event of one of `types`; with a `request` number, only that request's answer. */
  _expect(types, ms, request = null) {
    const i = this._inbox.findIndex((e) => types.includes(e.event));
    if (i >= 0) return Promise.resolve(this._inbox.splice(i, 1)[0]);
    if (this.lost) return Promise.reject(new HelperLostError(this.lost));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this._lose(`the job helper (pid ${this.helperPid}) did not answer within ${ms} ms (waiting for ${types.join(' or ')})`), ms);
      this._waiter = { types, request, resolve, reject, timer };
    });
  }

  /** One command at a time, each with a number of its own that its answer carries back. */
  _request(command, types, ms) {
    const run = this._turn.then(() => {
      if (this.lost) throw new HelperLostError(this.lost);
      const request = this._requests += 1;
      this.child.stdin.write(`${command} ${request}\n`);
      return this._expect(types, ms, request);
    });
    this._turn = run.catch(() => {});
    return run;
  }

  async _hello() {
    const { pid } = await this._expect(['hello'], this.limits.helloMs);
    if (pid !== this.helperPid) {
      this._lose(`the job helper reports pid ${pid}, but Node spawned pid ${this.helperPid}`);
      throw new HelperLostError(this.lost);
    }
  }

  /** Resolves once the group's first process runs inside the job. */
  async start() {
    await this._hello();
    const e = await this._expect(['started', 'failed'], this.limits.startedMs);
    this.pid = e.pid;
    this.mayHaveRun = e.event === 'started' || e.step === 'resume' || e.step === 'report-started';
    if (e.event === 'failed') {
      throw Object.assign(new Error(`spine-unavailable: job object unavailable (${e.step}, ${e.code})`), { step: e.step, code: e.code });
    }
  }

  /** Ends the group. Resolves true once it is confirmed empty, false if it is not. */
  async stop() {
    if (this.empty) return true;
    const e = await this._request('stop', ['empty', 'not-empty'], this.limits.stopReplyMs);
    this.active = e.active ?? 0;
    this.empty = e.event === 'empty';
    return this.empty;
  }

  async members() {
    return (await this._request('members', ['members'], this.limits.queryMs)).pids;
  }

  /** The listeners on the port that 127.0.0.1 reaches: [{ pid, address, name, member }]. */
  async listeners() {
    return JobGroup._readListeners(await this._request('port-owner', ['port-owner'], this.limits.queryMs));
  }

  static _readListeners(e) {
    if (!e.listeners) throw new Error(`spine-unavailable: could not read the TCP listener table (code ${e.error})`);
    return e.listeners;
  }

  _helperGoneWithin(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.helperExited), ms);
      this.helperGone.then(() => { clearTimeout(timer); resolve(true); });
    });
  }

  /** Ends the helper through the handle Node holds. Its last job handle closes with it. */
  async kill() {
    if (!this.helperExited) this.child.kill('SIGKILL');
    return this._helperGoneWithin(this.limits.helperExitMs);
  }

  /** Normal shutdown, for an empty group only: close stdin, then end the helper if it stays. */
  async shutdown() {
    this.child.stdin.end();
    if (await this._helperGoneWithin(this.limits.helperExitMs)) return true;
    return this.kill();
  }

  /** One read of the listener table by a helper of its own. `onSpawn` gets that helper. */
  static async listenersOnce({ pythonPath, script, port, limits, onSpawn = () => {} }) {
    const g = new JobGroup({ pythonPath, script, port, limits });
    onSpawn(g);
    let listeners;
    let gone;
    try {
      await g._hello();
      listeners = JobGroup._readListeners(await g._expect(['port-owner'], g.limits.queryMs));
    } finally {
      gone = await g.shutdown();
    }
    if (!gone) throw new Error(`spine-unavailable: the listener-table helper (pid ${g.helperPid}) did not exit`);
    return listeners;
  }
}

/** Platforms without job objects: the "group" is the one process Node spawns, ended by its
 *  handle, with no helper. Same shape as JobGroup, minus members() and listeners(). */
export class DirectGroup {
  constructor({ command, cwd, env, capture = false, limits = {} }) {
    this.limits = { ...HELPER_LIMITS, ...limits };
    this.helperPid = null;
    this.exit = null;
    this.lost = null;
    this.helperGone = new Promise(() => {});
    const output = { stdout: '', stderr: '' };
    this.child = spawn(command[0], command.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.pid = this.child.pid ?? null;
    this.mayHaveRun = this.pid !== null;
    // Read even when nobody asks for the output: a full pipe would block the process.
    for (const name of ['stdout', 'stderr']) this.child[name].setEncoding('utf8').on('data', (s) => { if (capture) output[name] += s; });
    this.exited = new Promise((r) => {
      this.child.once(capture ? 'close' : 'exit', (code) => { this.exit = { code, ...output }; r(this.exit); });
    });
    this._spawnError = new Promise((r) => { this.child.once('error', r); });
  }

  get empty() { return this.pid === null || this.exit !== null; }

  async start() {
    if (this.pid !== null) return;
    const e = await this._spawnError;
    throw new Error(`spine-unavailable: could not spawn the real spine process: ${e.message}`, { cause: e });
  }

  async stop() {
    if (!this.empty) {
      this.child.kill('SIGKILL');
      let timer;
      await Promise.race([this.exited, new Promise((r) => { timer = setTimeout(r, this.limits.helperExitMs); })]);
      clearTimeout(timer);
    }
    this.active = this.empty ? 0 : 1;
    return this.empty;
  }

  async kill() { return this.stop(); }

  async shutdown() { return true; }
}

export const HAS_JOB_OBJECTS = process.platform === 'win32';

/** Starts `command` as one group: a job object on Windows, the process itself elsewhere. */
export const startGroup = (options) => (HAS_JOB_OBJECTS ? new JobGroup(options) : new DirectGroup(options));

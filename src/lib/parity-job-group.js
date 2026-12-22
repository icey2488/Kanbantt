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

/** The helper died, stopped answering or is not the process Node spawned. */
export class HelperLostError extends Error {}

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
    this._inbox = [];
    this._waiter = null;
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

  _onLine(line) {
    let event;
    try { event = JSON.parse(line); } catch { this._lose('the job helper wrote something that is not JSON'); return; }
    if (event.event === 'exited') { this.exit = event; this._onExited(event); return; }
    const w = this._waiter;
    if (w && w.types.includes(event.event)) { this._waiter = null; clearTimeout(w.timer); w.resolve(event); } else this._inbox.push(event);
  }

  _lose(why) {
    this.lost ??= why;
    const w = this._waiter;
    if (w) { this._waiter = null; clearTimeout(w.timer); w.reject(new HelperLostError(this.lost)); }
  }

  _expect(types, ms) {
    const i = this._inbox.findIndex((e) => types.includes(e.event));
    if (i >= 0) return Promise.resolve(this._inbox.splice(i, 1)[0]);
    if (this.lost) return Promise.reject(new HelperLostError(this.lost));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this._lose(`the job helper (pid ${this.helperPid}) did not answer within ${ms} ms (waiting for ${types.join(' or ')})`), ms);
      this._waiter = { types, resolve, reject, timer };
    });
  }

  /** One command at a time; its answer is the next event of one of `types`. */
  _request(command, types, ms) {
    const run = this._turn.then(() => {
      if (this.lost) throw new HelperLostError(this.lost);
      this.child.stdin.write(`${command}\n`);
      return this._expect(types, ms);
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

/**
 * KBT-LH3 — one process group per scratch Spine (docs/scratch-spine-process-group.md).
 *
 * No real Spine starts here. The harness (parity-lifecycle.js) runs against a STUB CHECKOUT
 * in a temp folder: a tiny `spine_server` package that answers the identity check, records
 * its PIDs and follows flag files. Only the Python interpreter is real: the venv launcher
 * named by CLAUNKER_SPINE_REPO_PATH (read only), so the launcher/interpreter split is real.
 *
 * Every test registers its fixtures with `defer` inside withFixtures, whose `finally` runs
 * every cleanup even when setup, a stop or another cleanup fails (KBT-LH3-S8). Stub
 * processes are ended by a flag file they all watch, never by PID, name or port; a 60 s
 * self-exit is only a backstop.
 *
 * Run:  node --test src/lib/parity-process-group.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import process from 'node:process';

import { HELPER_SCRIPT, JobGroup } from './parity-job-group.js';
import { spawnRealSpine, PROTECTED_ROOTS_ENV } from './parity-lifecycle.js';

const TIMEOUT_MS = 90_000;
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows job objects only';
const checkout = process.env.CLAUNKER_SPINE_REPO_PATH;
const pythonPath = checkout ? join(checkout, '.venv', 'Scripts', 'python.exe') : null;

// This file never looks at the configured protected roots, not even to resolve them: every
// test runs with a fake one (a name under the temp folder that does not exist).
process.env[PROTECTED_ROOTS_ENV] = join(tmpdir(), 'kbt_fake_protected_default');

/* ---------------- fixtures ---------------- */

const STUB_SPINE = `
import os

HERE = os.getcwd()


class Store:
    def __init__(self, path):
        self.path = path
        open(os.path.join(HERE, "pids", f"seeder-{os.getpid()}"), "w").close()
        with open(path, "ab") as db:
            db.write(b"seed")

    def close(self):
        pass


class Project:
    def __init__(self, name):
        self.id, self.name = "id-" + name, name


class Spine:
    def __init__(self, store):
        self.store = store

    def create_project(self, name):
        if name == "refuse":
            raise RuntimeError("the stub refuses this project")
        return Project(name)
`;

const STUB_SERVER = `
import json, os, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler
from socketserver import ThreadingTCPServer

HERE = os.getcwd()


def flag(name):
    return os.path.exists(os.path.join(HERE, "flags", name))


def record(role):
    open(os.path.join(HERE, "pids", f"{role}-{os.getpid()}"), "w").close()


def watch():
    end = time.monotonic() + 60
    while time.monotonic() < end and not flag("die"):
        time.sleep(0.03)
    os._exit(0)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        if self.headers.get("authorization") != "Bearer " + os.environ["CLAUNKER_SPINE_TOKEN"]:
            self.reply(401, {"error": "unauthorized"})
        else:
            info = {"serverInfo": {"name": "stub", "version": "0"}, "capabilities": {}}
            self.reply(200, {"jsonrpc": "2.0", "id": 1, "result": info})


class Server(ThreadingTCPServer):
    allow_reuse_address = False
    daemon_threads = True


def serve():
    address = (os.environ["CLAUNKER_SPINE_HOST"], int(os.environ["CLAUNKER_SPINE_PORT"]))
    server = Server(address, Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()


def main():
    grandchild = "--grandchild" in sys.argv
    record("grandchild" if grandchild else "server")
    threading.Thread(target=watch, daemon=True).start()
    mode = open(os.path.join(HERE, "mode")).read()
    if not grandchild:
        with open(os.environ["CLAUNKER_SPINE_DB"], "ab") as db:
            db.write(b"stub")
    if grandchild or mode == "serve":
        serve()
    elif mode == "grandchild":
        subprocess.Popen(
            [sys._base_executable, "-m", "spine_server.server", "--grandchild"],
            cwd=HERE, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)
    while grandchild or not flag("server-exit"):
        time.sleep(0.03)


main()
`;

/** Runs \`body(defer)\`, then every deferred cleanup, last first, whatever failed before. */
async function withFixtures(body) {
  const cleanups = [];
  const failures = [];
  let result;
  try {
    result = await body((fn) => cleanups.push(fn));
  } catch (e) {
    failures.push(e);
  } finally {
    for (const fn of cleanups.reverse()) {
      try { await fn(); } catch (e) { failures.push(e); }
    }
  }
  if (failures.length) throw failures[0];
  return result;
}

/** Whether a PID is alive (signal 0 only checks; it never signals). */
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

async function waitUntil(cond, label, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function freePort() {
  return new Promise((r, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => r(port)); });
  });
}

const removeTree = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

/** A stub checkout in a temp folder. Its cleanup ends every stub process, then removes it. */
function makeStub(defer, mode = 'serve') {
  assert.ok(pythonPath, 'CLAUNKER_SPINE_REPO_PATH must name the spine checkout (its venv python is used, read only)');
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'kbt_stub_checkout_')));
  const stub = {
    dir,
    mode: (m) => writeFileSync(join(dir, 'mode'), m),
    flag: (name) => writeFileSync(join(dir, 'flags', name), ''),
    unflag: (name) => rmSync(join(dir, 'flags', name), { force: true }),
    pids: (role = '') => readdirSync(join(dir, 'pids')).filter((n) => n.startsWith(role)).map((n) => Number(n.split('-')[1])),
  };
  defer(async () => {
    stub.flag('die');
    await waitUntil(() => !stub.pids().some(alive), 'every stub process to exit', 70_000);
    removeTree(dir);
  });
  for (const d of ['spine_server', 'spine', 'flags', 'pids']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'spine_server', '__init__.py'), '');
  writeFileSync(join(dir, 'spine_server', 'server.py'), STUB_SERVER);
  writeFileSync(join(dir, 'spine', '__init__.py'), STUB_SPINE);
  stub.mode(mode);
  return stub;
}

/** Sets environment variables (undefined = unset); returns the restore, also deferred. */
function setEnv(defer, values) {
  const before = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const apply = (vars) => {
    for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  };
  const restore = () => apply(before);
  defer(restore);
  apply(values);
  return restore;
}

/** Replaces functions of node:fs for every module that imports them; returns the restore. */
function patchFs(defer, wrap) {
  const names = Object.keys(wrap);
  const original = Object.fromEntries(names.map((n) => [n, fs[n]]));
  const restore = () => { Object.assign(fs, original); syncBuiltinESMExports(); };
  defer(restore);
  for (const n of names) fs[n] = wrap[n](original[n]);
  syncBuiltinESMExports();
  return restore;
}

/** Records \`observe()\` at the moment the harness starts deleting \`dir\`. */
function atDeletionOf(defer, dir, observe) {
  const seen = [];
  patchFs(defer, { rmSync: (rm) => (path, options) => { if (path === dir) seen.push(observe()); return rm(path, options); } });
  return seen;
}

const tempFolder = (defer, prefix) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  defer(() => removeTree(dir));
  return dir;
};

/** Removes a scratch folder a test left on purpose, and nothing else. */
const removeScratch = (dir) => { if (dir && /spine_probe_[^\\/]+$/.test(dir)) removeTree(dir); };

/** Starts the harness on a stub checkout; stops it (and removes its folder) at the end. */
async function startStub(defer, stub, options = {}) {
  const real = await spawnRealSpine({ hermesRepoPath: stub.dir, pythonPath, ...options });
  defer(() => removeScratch(real.dbDir));
  defer(() => real.stop().catch(() => { /* the test itself asserts what a stop does */ }));
  return real;
}

/** The error of a start that must fail; its folder is removed at the end if it was kept. */
async function failedStart(defer, stub, options = {}) {
  const e = await spawnRealSpine({ hermesRepoPath: stub.dir, pythonPath, ...options }).then(
    async (real) => { await real.stop(); return null; },
    (error) => error,
  );
  assert.ok(e, 'the start must fail');
  defer(() => removeScratch(e.dbDir));
  return e;
}

/** A helper script that runs the real one with \`patch\` (Python) applied to it as \`host\`. */
function patchedHelper(stub, patch) {
  const file = join(stub.dir, 'patched-helper.py');
  writeFileSync(file, `
import importlib.util, os, sys, time

spec = importlib.util.spec_from_file_location("parity_job_host", ${JSON.stringify(HELPER_SCRIPT)})
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
flag = lambda name: os.path.exists(os.path.join(${JSON.stringify(stub.dir)}, "flags", name))
${patch}
host.main()
sys.stdout.flush()
os._exit(0)
`);
  return file;
}

/** The stub server in a JobGroup of its own, without the harness around it. */
async function stubGroup(defer, stub, options = {}) {
  const port = await freePort();
  const group = new JobGroup({
    pythonPath,
    command: [pythonPath, '-m', 'spine_server.server'],
    cwd: stub.dir,
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: '1',
      CLAUNKER_SPINE_TOKEN: 'kbt-lh3-stub-token',
      CLAUNKER_SPINE_DB: join(stub.dir, 'direct.db'),
      CLAUNKER_SPINE_HOST: '127.0.0.1',
      CLAUNKER_SPINE_PORT: String(port),
    },
    port,
    ...options,
  });
  defer(() => group.kill());
  return group;
}

/* ---------------- the named tests (note, section 4.1) ---------------- */

test('KBT-LH3-S1: a restart that fails with its child still alive stays tracked, and stop() ends it before deleting the folder', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, (t) => withFixtures(async (defer) => {
  const stub = makeStub(defer);
  const real = await startStub(defer, stub, { readyTimeoutMs: 4000 });
  await real.stopKeepDb();
  stub.mode('idle'); // the next server runs but never listens
  const known = stub.pids('server');
  let child = null;
  const aliveAtDeletion = atDeletionOf(defer, real.dbDir, () => alive(child));

  const restart = real.restart({ attempts: 1 });
  restart.catch(() => { /* asserted below */ });
  await waitUntil(() => { child = stub.pids('server').find((p) => !known.includes(p)) ?? null; return child !== null; }, 'the restarted child to record its PID');
  const restoreEnv = setEnv(defer, { SystemRoot: tempFolder(defer, 'kbt_empty_system_root_') });
  await assert.rejects(restart, /spine-unavailable/);
  restoreEnv();
  const aliveAfterRestart = alive(child);

  const stopError = await real.stop().then(() => null, (e) => e);
  t.diagnostic(`child ${child}: alive after the failed restart: ${aliveAfterRestart}; alive when the folder was deleted: ${aliveAtDeletion}; alive after stop(): ${alive(child)}; stop(): ${stopError ? stopError.message : 'succeeded'}; folder exists: ${existsSync(real.dbDir)}`);
  assert.deepEqual(aliveAtDeletion, [false], `the folder was deleted once, after the restarted child (pid ${child}) was gone`);
  assert.equal(stopError, null, 'stop() succeeds');
  assert.equal(alive(child), false, 'the child is gone');
  assert.equal(existsSync(real.dbDir), false, 'the folder is gone');
}));

test('KBT-LH3-S2: stop() ends a descendant that outlives the launcher', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, (t) => withFixtures(async (defer) => {
  const stub = makeStub(defer, 'grandchild');
  const real = await startStub(defer, stub); // returned ready: the grandchild serves
  const tracked = real.spawnedPids().at(-1);
  const [grandchild] = stub.pids('grandchild');
  const aliveAtDeletion = atDeletionOf(defer, real.dbDir, () => alive(grandchild));

  stub.flag('server-exit');
  await waitUntil(() => !alive(tracked), 'the tracked process to exit');
  const owners = (await JobGroup.listenersOnce({ pythonPath, port: real.port })).map((l) => l.pid);
  assert.deepEqual(owners, [grandchild], 'the grandchild is still the listener after the tracked process exited');

  const stopError = await real.stop().then(() => null, (e) => e);
  t.diagnostic(`tracked ${tracked} exited; grandchild ${grandchild}: alive when the folder was deleted: ${aliveAtDeletion}; alive after stop(): ${alive(grandchild)}; stop(): ${stopError ? stopError.message : 'succeeded'}; folder exists: ${existsSync(real.dbDir)}`);
  assert.deepEqual(aliveAtDeletion, [false], `the folder was deleted once, after the grandchild (pid ${grandchild}) was gone`);
  assert.equal(stopError, null, 'stop() succeeds');
  assert.equal(alive(grandchild), false, 'the grandchild is gone');
  assert.equal(existsSync(real.dbDir), false, 'the folder is gone');
}));

test('KBT-LH3-S3: a temp folder that is a junction into a protected root is refused before anything is created', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, (t) => withFixtures(async (defer) => {
  const stub = makeStub(defer);
  const protectedRoot = tempFolder(defer, 'kbt_fake_protected_');
  const inside = join(protectedRoot, 'inside');
  mkdirSync(inside);
  const link = join(tempFolder(defer, 'kbt_links_'), 'temp');
  symlinkSync(inside, link, 'junction');
  defer(() => unlinkSync(link));

  const created = [];
  // Recorded, then refused: on code without the check nothing is created either.
  const record = (name) => () => (path) => { created.push(`${name} ${path}`); throw new Error(`${name} blocked by the test`); };
  setEnv(defer, { TEMP: link, TMP: link, [PROTECTED_ROOTS_ENV]: protectedRoot });
  const restoreFs = patchFs(defer, Object.fromEntries(['mkdtempSync', 'mkdirSync', 'mkdtemp', 'mkdir'].map((n) => [n, record(n)])));
  const error = await spawnRealSpine({ hermesRepoPath: stub.dir, pythonPath }).then(() => null, (e) => e);
  restoreFs();
  t.diagnostic(`folder-creation calls: ${created.length}; error: ${error && error.message.replaceAll(tmpdir(), '<temp>')}`);
  assert.deepEqual(created.map((c) => c.split(' ')[0]), [], 'no folder-creation call was made');
  assert.match(error.message, /spine-unavailable: .*protected root .*KANBANTT_PROTECTED_ROOTS/);
  assert.deepEqual(readdirSync(inside), [], 'nothing was created inside the protected root');
}));

test('KBT-LH3-HELPER: every stop leaves no helper process behind', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const stub = makeStub(defer);
  const real = await startStub(defer, stub, { seedProjects: ['one'] });
  const [seeder, server] = real.helperPids();
  assert.equal(real.helperPids().length, 2, 'one helper for the seeder, one for the server');
  assert.equal(alive(seeder), false, 'after seeding: the seeder helper is gone');
  assert.equal(alive(server), true, 'the server helper runs while the server does');
  await real.stopKeepDb();
  assert.deepEqual(real.helperPids().filter(alive), [], 'after stopKeepDb()');
  await real.restart();
  assert.equal(real.helperPids().filter(alive).length, 1, 'one helper after the restart');
  await real.stop();
  assert.deepEqual(real.helperPids().filter(alive), [], 'after stop()');

  stub.mode('idle');
  const e = await failedStart(defer, stub, { readyTimeoutMs: 1000 });
  assert.equal(e.helperPids.length, 1, 'the failed start used one helper');
  assert.deepEqual(e.helperPids.filter(alive), [], 'after a failed start');
}));

test('KBT-LH3-HELPER: a helper that reports empty and then refuses to exit is ended within the time limit', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, (t) => withFixtures(async (defer) => {
  const stub = makeStub(defer);
  const helperScript = patchedHelper(stub, `
serve = host.JobHost.serve


def stuck(self):
    serve(self)
    time.sleep(60)


host.JobHost.serve = stuck
`);
  const real = await startStub(defer, stub, { helperScript });
  const [helper] = real.helperPids();
  const t0 = Date.now();
  await real.stop();
  const ms = Date.now() - t0;
  t.diagnostic(`stop() with a stuck helper took ${ms} ms`);
  assert.equal(alive(helper), false, 'the stuck helper is gone');
  assert.ok(ms >= 4500 && ms < 15_000, `ended by the 5 s limit, not by itself (${ms} ms)`);
  assert.equal(existsSync(real.dbDir), false, 'the group was empty, so the folder is deleted');
}));

/* ---------------- membership under the real job runner ---------------- */

test('KBT-LH3-S2: the interpreter behind the venv launcher and a detached grandchild are members of the group, and ending the group ends both', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, (t) => withFixtures(async (defer) => {
  const stub = makeStub(defer, 'grandchild');
  const group = await stubGroup(defer, stub);
  await group.start();
  await waitUntil(async () => (await group.listeners()).length > 0, 'the grandchild to listen');
  const [interpreter] = stub.pids('server');
  const [grandchild] = stub.pids('grandchild');
  const members = await group.members();
  t.diagnostic(`helper ${group.helperPid}, launcher ${group.pid}, interpreter ${interpreter}, grandchild ${grandchild}, members ${members.join(' ')}`);
  assert.notEqual(interpreter, group.pid, 'the interpreter is not the launcher Node asked for');
  for (const [name, pid] of Object.entries({ launcher: group.pid, interpreter, grandchild })) {
    assert.ok(members.includes(pid), `the ${name} (pid ${pid}) is a member`);
  }
  assert.ok(!members.includes(group.helperPid), 'the helper is not a member of its own job');
  assert.deepEqual((await group.listeners()).map((l) => [l.pid, l.member]), [[grandchild, true]], 'the grandchild owns the port');

  assert.equal(await group.stop(), true, 'the group is confirmed empty');
  for (const pid of [group.pid, interpreter, grandchild]) assert.equal(alive(pid), false, `pid ${pid} is gone`);
  assert.equal(await group.shutdown(), true, 'the helper exits');
  assert.equal(alive(group.helperPid), false, 'the helper is gone');
}));

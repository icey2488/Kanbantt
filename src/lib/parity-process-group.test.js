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
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import net from 'node:net';
import process from 'node:process';

import { HELPER_SCRIPT, JobGroup } from './parity-job-group.js';
import { spawnRealSpine, verifySpineIdentity, PROTECTED_ROOTS_ENV } from './parity-lifecycle.js';
import { ScratchFolder, identityAt } from './parity-scratch-folder.js';
import { alive, endScratch, endTargets, removeSameFolder, removeTree, withFixtures } from './parity-test-fixtures.js';

const TIMEOUT_MS = 90_000;
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows job objects only';
const checkout = process.env.CLAUNKER_SPINE_REPO_PATH;
const pythonPath = checkout ? join(checkout, '.venv', 'Scripts', 'python.exe') : null;

// This file never looks at the configured protected roots, not even to resolve them: every
// test runs with a fake one (a name under the temp folder that does not exist).
process.env[PROTECTED_ROOTS_ENV] = join(tmpdir(), 'kbt_fake_protected_default');

/* ---------------- fixtures ---------------- */

const TEMP = realpathSync.native(tmpdir());
/** A message for the test output: no temp path, so no account name. */
const plain = (e) => (e ? e.message.replaceAll(TEMP, '<temp>') : 'succeeded');

const STUB_SPINE = `
import os, subprocess, sys, time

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
        idle = "[time.sleep(0.05) for _ in range(1200) if not os.path.exists('flags/die')]"
        if name == "hang":
            exec(idle)
        if name == "leave-child":
            code = "import os, time; open(f'pids/leftover-{os.getpid()}', 'w').close(); "
            subprocess.Popen(
                [sys._base_executable, "-c", code + idle],
                cwd=HERE, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)
            while not any(n.startswith("leftover-") for n in os.listdir("pids")):
                time.sleep(0.03)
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

    def hold(self):
        """Never answers: gives up the port, then this request, when each flag is set."""
        record("held")
        while not flag("give-up-port"):
            time.sleep(0.01)
        self.server.shutdown()
        self.server.server_close()
        while not flag("drop-request"):
            time.sleep(0.01)
        self.close_connection = True

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        if self.server.holds_requests:
            self.hold()
        elif self.headers.get("authorization") != "Bearer " + os.environ["CLAUNKER_SPINE_TOKEN"]:
            self.reply(401, {"error": "unauthorized"})
        else:
            info = {"serverInfo": {"name": "stub", "version": "0"}, "capabilities": {}}
            self.reply(200, {"jsonrpc": "2.0", "id": 1, "result": info})


class Server(ThreadingTCPServer):
    allow_reuse_address = False
    daemon_threads = True
    holds_requests = False


def serve(mode):
    address = (os.environ["CLAUNKER_SPINE_HOST"], int(os.environ["CLAUNKER_SPINE_PORT"]))
    server = Server(address, Handler)
    server.holds_requests = mode == "hold"
    threading.Thread(target=server.serve_forever, daemon=True).start()


def main():
    grandchild = "--grandchild" in sys.argv
    record("grandchild" if grandchild else "server")
    threading.Thread(target=watch, daemon=True).start()
    mode = open(os.path.join(HERE, "mode")).read()
    if not grandchild:
        with open(os.environ["CLAUNKER_SPINE_DB"], "ab") as db:
            db.write(b"stub")
    if grandchild or mode in ("serve", "hold"):
        serve(mode)
    elif mode == "grandchild":
        subprocess.Popen(
            [sys._base_executable, "-m", "spine_server.server", "--grandchild"],
            cwd=HERE, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)
    while grandchild or not flag("server-exit"):
        time.sleep(0.03)


main()
`;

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
    await removeTree(dir);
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

/** Starts the harness on a stub checkout and registers its teardown (endScratch), whether the
 *  start succeeds or fails. Resolves { real } or { error }. `teardown` is endScratch's:
 *  { unknownGroup: true } only where the test itself makes the group \`unknown\`. */
async function tryStart(defer, stub, options, teardown) {
  const outcome = await spawnRealSpine({ hermesRepoPath: stub.dir, pythonPath, ...options }).then((real) => ({ real }), (error) => ({ error }));
  const { real, error } = outcome;
  if (real) defer(() => endScratch({ ...real, pids: () => [...stub.pids(), ...real.spawnedPids(), ...real.helperPids()] }, teardown));
  // An error without cleanup() is a refusal before anything was started.
  else if (error.cleanup) defer(() => endScratch({ ...error, stop: error.cleanup, pids: () => [...stub.pids(), ...error.spawnedPids, ...error.helperPids] }, teardown));
  return outcome;
}

/** A started harness on a stub checkout. */
async function startStub(defer, stub, options = {}, teardown = {}) {
  const { real, error } = await tryStart(defer, stub, options, teardown);
  if (error) throw error;
  return real;
}

/** The error of a start that must fail. */
async function failedStart(defer, stub, options = {}, teardown = {}) {
  const { error } = await tryStart(defer, stub, options, teardown);
  assert.ok(error, 'the start must fail');
  return error;
}

/** A helper script that runs the real one with \`patch\` (Python) applied to it as \`host\`. */
function patchedHelper(stub, patch) {
  const file = join(stub.dir, 'patched-helper.py');
  writeFileSync(file, `
import importlib.util, os, sys, time

spec = importlib.util.spec_from_file_location("parity_job_host", ${JSON.stringify(HELPER_SCRIPT)})
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
STUB = ${JSON.stringify(stub.dir)}
flag = lambda name: os.path.exists(os.path.join(STUB, "flags", name))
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
  t.diagnostic(`child ${child}: alive after the failed restart: ${aliveAfterRestart}; alive when the folder was deleted: ${aliveAtDeletion}; alive after stop(): ${alive(child)}; stop(): ${plain(stopError)}; folder exists: ${existsSync(real.dbDir)}`);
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
  t.diagnostic(`tracked ${tracked} exited; grandchild ${grandchild}: alive when the folder was deleted: ${aliveAtDeletion}; alive after stop(): ${alive(grandchild)}; stop(): ${plain(stopError)}; folder exists: ${existsSync(real.dbDir)}`);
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
  t.diagnostic(`folder-creation calls: ${created.length}; error: ${plain(error)}`);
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

/** While the flag \`refuse-stop\` is set, the helper ends nothing and reports \`not-empty\`. */
const REFUSE_STOP = `
stop_group = host.JobHost.stop_group
host.JobHost.stop_group = lambda self: (
    {"event": "not-empty", "active": 1, "code": 5} if flag("refuse-stop") else stop_group(self))
`;

test('KBT-SG1-S1: a stop that fails during test cleanup fails the test and keeps the scratch folder while its process is alive', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, (t) => withFixtures(async (defer) => {
  for (const bodyError of [null, new Error('the body failed')]) {
    const stub = makeStub(defer);
    const helperScript = patchedHelper(stub, REFUSE_STOP);
    let real = null;
    const ran = [];
    defer(() => { stub.unflag('refuse-stop'); return real?.stop(); });
    // A test of its own: started the way every test here starts one, its stop then fails.
    const result = await withFixtures(async (inner) => {
      inner(() => { ran.push('the cleanup after it'); });
      real = await startStub(inner, stub, { helperScript });
      stub.flag('refuse-stop');
      if (bodyError) throw bodyError;
    }).then(() => null, (e) => e);
    const [pid] = stub.pids('server');
    const seen = { processAlive: alive(pid), folderKept: existsSync(real.dbDir) };
    t.diagnostic(`body ${bodyError ? 'failed' : 'passed'}: process alive ${seen.processAlive}, folder kept ${seen.folderKept}; the test: ${plain(result)}`);
    assert.deepEqual(seen, { processAlive: true, folderKept: true }, 'the folder is kept while its process is alive');
    if (bodyError) assert.equal(result, bodyError, 'the body\'s own error is reported first');
    else assert.match(result?.message ?? 'the test passed', /"stop the group": 1 process\(es\) still active/, 'the failed stop fails the test');
    assert.deepEqual(ran, ['the cleanup after it'], 'the remaining cleanups ran');
    stub.unflag('refuse-stop');
    await real.stop();
    assert.equal(existsSync(real.dbDir), false, 'once the group is empty, stop() deletes the folder');
  }
}));

test('KBT-SG1-S1: teardown deletes a folder itself only for a test that opted in to an unknown group, once every recorded process is gone, and only the same folder', { timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const parent = tempFolder(defer, 'kbt_teardown_');
  const unknown = 'its state is unknown for good: the helper is gone';
  // [case, the stop's error, options, recorded PIDs, replace the folder?, expected failure]
  const cases = [
    ['not opted in', unknown, {}, [], false, /unknown for good/],
    ['another failure', '1 process(es) still active', { unknownGroup: true }, [], false, /still active/],
    ['a recorded process is alive', unknown, { unknownGroup: true, goneMs: 100 }, [process.pid], false, new RegExp(`still alive: pid ${process.pid}$`)],
    ['the folder was replaced', unknown, { unknownGroup: true }, [], true, /not the folder the harness created/],
    ['all gone', unknown, { unknownGroup: true }, [], false, null],
  ];
  for (const [name, stopError, options, pids, replaced, failure] of cases) {
    const dbDir = join(parent, `spine_probe_${name.replaceAll(' ', '_')}`);
    mkdirSync(dbDir);
    const scratch = { dbDir, dbDirIdentity: identityAt(dbDir), stop: async () => { throw new Error(stopError); }, pids: () => pids };
    if (replaced) { renameSync(dbDir, `${dbDir}_aside`); mkdirSync(dbDir); }
    const result = await endScratch(scratch, options).then(() => null, (e) => e);
    if (failure) assert.match(result?.message ?? 'it passed', failure, name);
    else assert.equal(result, null, name);
    assert.equal(existsSync(dbDir), failure !== null, `${name}: the folder`);
  }
}));

test('KBT-SG2-S1: a folder replaced between two delete tries is kept and the teardown fails', { timeout: TIMEOUT_MS }, (t) => withFixtures(async (defer) => {
  const parent = tempFolder(defer, 'kbt_teardown_'); // its cleanup deletes both folders
  const dbDir = join(parent, 'spine_probe_swapped');
  const file = join(dbDir, 'not-ours.txt');
  mkdirSync(dbDir);
  const scratch = { dbDir, dbDirIdentity: identityAt(dbDir), stop: async () => { throw new Error('its state is unknown for good'); }, pids: () => [] };
  let swaps = 0;
  const restore = patchFs(defer, { rmSync: (rm) => (path, options) => {
    if (path !== dbDir || swaps > 0) return rm(path, options);
    renameSync(dbDir, `${dbDir}_aside`);
    mkdirSync(dbDir);
    writeFileSync(file, 'a stranger\'s');
    swaps += 1;
    throw new Error('EBUSY for the test');
  } });
  const result = await endScratch(scratch, { unknownGroup: true }).then(() => null, (e) => e);
  restore();
  t.diagnostic(`folders swapped: ${swaps}; replacement kept: ${existsSync(file)}; the teardown: ${plain(result)}`);
  assert.equal(swaps, 1, 'the first try failed and the folder was replaced');
  assert.equal(existsSync(dbDir), true, 'the replacement folder is kept');
  assert.equal(existsSync(file), true, 'the file in the replacement folder is kept');
  assert.match(result?.message ?? 'the teardown passed', /is not the folder the harness created/);
}));

/* ---------------- tracking, and losing the helper (section 1.5) ---------------- */

test('KBT-LH3-S1: a group that is not confirmed empty stays recorded: the folder is kept, no restart starts, and a later stop() that confirms zero deletes it', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const stub = makeStub(defer);
  const real = await startStub(defer, stub, { helperScript: patchedHelper(stub, REFUSE_STOP), readyTimeoutMs: 700 });
  await real.stopKeepDb();
  const known = stub.pids('server');
  const started = real.spawnedPids().length;
  stub.mode('idle');
  stub.flag('refuse-stop');
  defer(() => stub.unflag('refuse-stop'));

  await assert.rejects(real.restart({ attempts: 5, retryDelayMs: 10 }), /not listening on port .* — and .*"stop the group": 1 process\(es\) still active; the scratch folder is kept: .*spine_probe_/);
  const [child] = stub.pids('server').filter((p) => !known.includes(p));
  assert.equal(real.spawnedPids().length, started + 1, 'no further attempt after a group that is not empty');
  assert.equal(alive(child), true, 'the child is alive');
  assert.equal(real.isRunning(), true, 'the group is still recorded');
  await assert.rejects(real.restart(), /not confirmed ended/);
  assert.equal(real.spawnedPids().length, started + 1, 'the refused restart started nothing');
  await assert.rejects(real.stop(), /1 process\(es\) still active/);
  assert.equal(existsSync(real.dbDir), true, 'the folder is kept under a live child');

  stub.unflag('refuse-stop');
  await real.stop();
  assert.equal(alive(child), false, 'the child is gone');
  assert.equal(real.isRunning(), false);
  assert.equal(existsSync(real.dbDir), false, 'the folder is gone');
}));

test('KBT-LH3-S1: a failed first start whose group is not confirmed empty keeps the folder, and its error\'s cleanup() finishes the job', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const stub = makeStub(defer, 'idle');
  stub.flag('refuse-stop');
  const e = await failedStart(defer, stub, { helperScript: patchedHelper(stub, REFUSE_STOP), readyTimeoutMs: 700 });
  defer(() => stub.unflag('refuse-stop'));
  const [child] = stub.pids('server');
  assert.equal(alive(child), true);
  assert.equal(existsSync(e.dbDir), true, 'the folder is kept');
  await assert.rejects(e.cleanup(), /still active/, 'a cleanup() that cannot confirm zero fails too');
  assert.equal(existsSync(e.dbDir), true);
  stub.unflag('refuse-stop');
  await e.cleanup();
  assert.equal(alive(child), false, 'the child is gone');
  assert.equal(existsSync(e.dbDir), false, 'the folder is gone');
}));

test('KBT-LH3-S1: a helper lost before the group is confirmed empty ends the whole group, and the state stays unknown: the folder is kept for good', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const stub = makeStub(defer, 'grandchild');
  const real = await startStub(defer, stub, {}, { unknownGroup: true });
  process.kill(real.helperPids()[0]); // the helper this test's own harness started
  await waitUntil(() => !stub.pids().some(alive), 'Windows to end the group with its helper');
  assert.equal(real.isRunning(), true, 'still recorded: nobody confirmed the group empty');
  const kept = (e) => /unknown for good: /.test(e.message) && e.message.includes(real.dbDir);
  await assert.rejects(real.restart(), /not confirmed ended/);
  await assert.rejects(real.stopKeepDb(), kept);
  await assert.rejects(real.restart(), /not confirmed ended/, 'nor after a stopKeepDb()');
  await assert.rejects(real.stop(), kept);
  await assert.rejects(real.stop(), kept, 'a repeated stop() does not succeed either');
  assert.equal(real.spawnedPids().length, 1, 'nothing was started again');
  assert.equal(existsSync(real.dbDir), true, 'the folder is kept');
}));

test('KBT-LH3-S1: a helper that dies early, is not the process Node spawned, or stops answering fails the start with the folder kept for good', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const cases = {
    'dies before starting anything': ['host.JobHost.start = lambda self, *args: os._exit(3)', /exited \(code=3/],
    'reports another PID': ['host.os.getpid = lambda: 4', /reports pid 4, but Node spawned pid \d+/],
    'stops answering': ['host.JobHost.stop_group = lambda self: time.sleep(60)', /did not answer within 400 ms/],
  };
  for (const [name, [patch, message]] of Object.entries(cases)) {
    const stub = makeStub(defer, 'idle');
    const e = await failedStart(defer, stub, { helperScript: patchedHelper(stub, patch), readyTimeoutMs: 300, limits: { stopReplyMs: 400 } }, { unknownGroup: true });
    assert.match(e.message, message, name);
    assert.match(e.message, /unknown for good/, name);
    await waitUntil(() => ![...stub.pids(), ...e.helperPids].some(alive), `${name}: the group and its helper to end`);
    await assert.rejects(e.cleanup(), /unknown for good/, `${name}: cleanup() never succeeds`);
    assert.equal(existsSync(e.dbDir), true, `${name}: the folder is kept`);
  }
}));

/** After \`started\`, the helper writes \`line\` as it is. It ends nothing while \`refuse-stop\` is
 *  set, so only a message nobody should believe can say that the group is empty. */
const strayLine = (line) => `${REFUSE_STOP}
start = host.JobHost.start


def stray(self, *args):
    start(self, *args)
    sys.stdout.write(${JSON.stringify(line)} + "\\n")
    sys.stdout.flush()


host.JobHost.start = stray
`;

test('KBT-SG1-S6: a malformed or unrequested helper message never counts as a reply', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, async (t) => {
  // [case, the helper's patch, what makes Node read it, the reason the helper is lost]
  const cases = [
    ['null', strayLine('null'), null, /a message that is not an object/],
    ['an array', strayLine('["empty"]'), null, /a message that is not an object/],
    ['an unknown event', strayLine('{"event":"vacant"}'), null, /an unknown event "vacant"/],
    ['`empty` with no stop requested', strayLine('{"event":"empty"}'), null, /"empty" out of turn/],
    ['a second `started`', strayLine('{"event":"started","pid":4}'), null, /"started" out of turn/],
    ['`exited` without its code', strayLine('{"event":"exited"}'), null, /"exited" without the fields it needs/],
    ['`members` without a pids list', `${REFUSE_STOP}
emit = host.JobHost.emit
host.JobHost.emit = lambda self, event, **fields: emit(
    self, event, **{k: v for k, v in fields.items() if k != "pids"})
`, (group) => group.members(), /"members" without the fields it needs/],
    // Already on its way when the stop is sent: Node reads it while it waits for the answer.
    ['`empty` just before the answer to a stop', `${REFUSE_STOP}
command = host.JobHost.command


def early(self, line):
    if line.startswith("stop"):
        self.emit("empty")
    command(self, line)


host.JobHost.command = early
`, (group) => group.stop(), /"empty" out of turn/],
  ];
  for (const [name, patch, ask, reason] of cases) {
    await t.test(name, (tt) => withFixtures(async (defer) => {
      const stub = makeStub(defer, 'idle');
      stub.flag('refuse-stop');
      const group = await stubGroup(defer, stub, { script: patchedHelper(stub, patch) });
      const settle = (promise) => promise.then((v) => `resolved ${JSON.stringify(v)}`, (e) => `rejected: ${e.message}`);
      const start = await settle(group.start());
      const asked = ask ? await settle(ask(group)) : 'nothing asked';
      if (!ask) await waitUntil(() => group.lost !== null, 'the helper to be lost', 2000).catch(() => { /* asserted below */ });
      const seen = { lost: group.lost, stop: await settle(group.stop()), empty: group.empty, processAlive: alive(group.pid ?? stub.pids('server')[0]) };
      tt.diagnostic(`${name}: start: ${start}; asked: ${asked}; lost: ${seen.lost}; stop(): ${seen.stop}; empty: ${seen.empty}; process alive: ${seen.processAlive}`);
      assert.match(seen.lost ?? 'not lost', reason);
      if (ask) assert.match(asked, reason, 'it is not taken as the answer');
      assert.match(seen.stop, reason, 'a later stop() does not succeed');
      assert.equal(seen.empty, false, 'the group is not confirmed empty');
    }));
  }

  await t.test('an early `empty` and the scratch folder: stop() does not succeed and the folder is kept while the process is alive', (tt) => withFixtures(async (defer) => {
    const stub = makeStub(defer);
    // While \`early-empty\` is set the job has no kill-on-close either, so the process outlives
    // its helper: whether the folder is kept then depends on the message alone.
    const helperScript = patchedHelper(stub, `${REFUSE_STOP}
start, set_limits = host.JobHost.start, host.set_limits
host.set_limits = lambda job: None if flag("early-empty") else set_limits(job)


def early(self, *args):
    start(self, *args)
    if flag("early-empty"):
        self.emit("empty")


host.JobHost.start = early
`);
    const real = await startStub(defer, stub, { helperScript, readyTimeoutMs: 1000 }, { unknownGroup: true });
    defer(() => stub.flag('die')); // runs before the teardown, which waits for the process
    await real.stopKeepDb();
    const known = stub.pids('server');
    stub.mode('idle'); // it never owns the port, so no port check is owed that would keep the folder
    for (const name of ['refuse-stop', 'early-empty']) stub.flag(name);
    const restart = await real.restart({ attempts: 1 }).then(() => null, (e) => e);
    let child = null;
    await waitUntil(() => { child = stub.pids('server').find((p) => !known.includes(p)) ?? null; return child !== null; }, 'the restarted child to record its PID');
    const stop = await real.stop().then(() => null, (e) => e);
    const seen = { processAlive: alive(child), folderKept: existsSync(real.dbDir) };
    tt.diagnostic(`restart: ${plain(restart)}; stop(): ${plain(stop)}; process alive ${seen.processAlive}, folder kept ${seen.folderKept}`);
    assert.deepEqual(seen, { processAlive: true, folderKept: true });
    assert.match(stop?.message ?? 'stop() succeeded', /"stop the group": .*unknown for good: .*"empty" out of turn/);
  }));
});

/* ---------------- the helper's setup steps (section 1.2) ---------------- */

test('KBT-LH3-S2: a failure at any helper step refuses the start: before the resume none of the code ran, after it the whole group is gone', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const fail = (step) => `
def fail(*args):
    raise host.StepError("${step}", 1234)
`;
  // [step, code, patch, whether the group's code ran]
  const cases = [
    ['create-job', 1234, `${fail('create-job')}\nhost.create_job = fail`, false],
    ['set-limits', 1234, `${fail('set-limits')}\nhost.set_limits = fail`, false],
    // The read-back itself refuses: the flag it finds set is declared a breakaway flag.
    ['read-limits', 0, 'host.BREAKAWAY_FLAGS = host.KILL_ON_JOB_CLOSE', false],
    // Windows itself refuses: 6 is ERROR_INVALID_HANDLE, for a job list naming no job.
    ['create-process', 6, 'create = host.create_suspended\nhost.create_suspended = lambda job, *rest: create(0x7FFFFFF0, *rest)', false],
    ['confirm-member', 1234, `${fail('confirm-member')}\nhost.confirm_member = fail`, false],
    ['resume', 1234, `${fail('resume')}\nhost.resume = fail`, false],
    ['report-started', 1234, `${fail('report-started')}
def late(running):
    while not any(n.startswith("grandchild") for n in os.listdir(os.path.join(STUB, "pids"))):
        time.sleep(0.02)
    fail()


host.report_started = late`, true],
  ];
  for (const [step, code, patch, ran] of cases) {
    const stub = makeStub(defer, 'grandchild');
    const e = await failedStart(defer, stub, { helperScript: patchedHelper(stub, patch) });
    assert.match(e.message, new RegExp(`^spine-unavailable: job object unavailable \\(${step}, ${code}\\)`), step);
    assert.equal(stub.pids().length > 0, ran, `${step}: the group's code ${ran ? 'ran' : 'never ran'}`);
    assert.deepEqual([...stub.pids(), ...e.spawnedPids, ...e.helperPids].filter(alive), [], `${step}: nothing is left`);
    assert.equal(existsSync(e.dbDir), false, `${step}: the folder is deleted`);
  }
}));

/* ---------------- who holds the port (sections 2.1 and 2.2) ---------------- */

/** A listener in THIS process (another process, as far as the harness's group goes) that
 *  counts its connections. */
async function holdPort(defer, port = 0) {
  const holder = { connections: 0 };
  const srv = net.createServer((s) => { holder.connections += 1; s.destroy(); });
  let open = true;
  holder.close = () => (open ? new Promise((r) => { open = false; srv.close(r); }) : undefined);
  await new Promise((r, reject) => { srv.once('error', reject); srv.listen(port, '127.0.0.1', r); });
  defer(holder.close);
  holder.port = srv.address().port;
  return holder;
}

test('KBT-LH3-S5: another process holding the port fails the start, naming its PID and process name; nothing is sent to it and the folder is deleted', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const holder = await holdPort(defer);
  const nameless = 'host.process_name = lambda pid: None';
  for (const [mode, patch, name] of [['idle', '', basename(process.execPath)], ['idle', nameless, null], ['serve', '', basename(process.execPath)]]) {
    const stub = makeStub(defer, mode); // idle never listens; serve fails its bind and exits
    const e = await failedStart(defer, stub, { port: holder.port, helperScript: patchedHelper(stub, patch), readyTimeoutMs: 800, limits: { portFreeMs: 400 } });
    assert.ok(e.message.includes(`port ${holder.port} is held by pid ${process.pid} (${name ?? 'name unavailable'})`), plain(e));
    assert.deepEqual(e.portHolder, { pid: process.pid, name });
    assert.equal(holder.connections, 0, 'nothing was sent to the holder');
    assert.ok(stub.pids('server').length > 0, 'our server did run');
    assert.deepEqual([...stub.pids(), ...e.spawnedPids, ...e.helperPids].filter(alive), [], 'the group is gone');
    assert.equal(existsSync(e.dbDir), false, 'a port our group never owned does not block the deletion');
  }
}));

test('KBT-LH3-S2: a port taken after our server owned it stays owed: the folder is kept and nothing starts until a later stop() sees the port free', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const stub = makeStub(defer);
  const real = await startStub(defer, stub, { limits: { portFreeMs: 400 } });
  stub.flag('server-exit');
  await waitUntil(() => !stub.pids().some(alive), 'our server to exit');
  const holder = await holdPort(defer, real.port);
  const held = new RegExp(`"confirm the port is free": port ${real.port} is still held by pid ${process.pid} \\(.*the scratch folder is kept`);
  await assert.rejects(real.stopKeepDb(), held);
  assert.deepEqual(real.helperPids().filter(alive), [], 'the group is empty, so its helper is shut down anyway');
  await assert.rejects(real.restart(), /restart refused: port \d+ has not been seen free/);
  assert.equal(real.spawnedPids().length, 1, 'no new attempt');
  await assert.rejects(real.stop(), held, 'still owed, checked again by a one-shot helper');
  assert.equal(existsSync(real.dbDir), true, 'the folder is kept');
  await holder.close();
  await real.stop();
  assert.equal(existsSync(real.dbDir), false, 'the folder is deleted once the port is free');
  assert.deepEqual(real.helperPids().filter(alive), [], 'no one-shot helper is left');
}));

test('KBT-LH3-S2: a port taken after stopKeepDb() saw it free does not block stop()', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const real = await startStub(defer, makeStub(defer), { limits: { portFreeMs: 400 } });
  await real.stopKeepDb();
  await holdPort(defer, real.port);
  await real.stop();
  assert.equal(existsSync(real.dbDir), false);
}));

/** A stranger that takes \`port\` as soon as it is free: an HTTP server of this test process
 *  that refuses a wrong token with 401, as Spine does, and records every connection and
 *  authorization header. It notes only WHETHER a header holds the real token. */
async function takePort(defer, port, token) {
  const seen = { connections: 0, authorizations: [] };
  const srv = http.createServer((req, res) => {
    req.resume();
    const real = req.headers.authorization === `Bearer ${token}`;
    seen.authorizations.push(`${req.method} with ${real ? 'THE REAL TOKEN' : 'a wrong token'}`);
    if (!real) { res.writeHead(401); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'stand-in' });
    res.end('{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"stand-in","version":"0"}}}');
  });
  srv.on('connection', () => { seen.connections += 1; });
  const deadline = Date.now() + 10_000;
  for (;;) {
    srv.listen(port, '127.0.0.1');
    try { await once(srv, 'listening'); break; } catch (e) { if (e.code !== 'EADDRINUSE' || Date.now() > deadline) throw e; }
    await new Promise((r) => setTimeout(r, 1));
  }
  const close = () => (srv.listening ? new Promise((r) => { srv.close(r); srv.closeAllConnections(); }) : undefined);
  defer(close);
  return { seen, close, port: srv.address().port };
}

/** After the stranger has the port: one attempt still running (3 s limit) and the pause
 *  before the next one, so every retry the identity check could make falls inside. */
const RETRIES_MS = 3500;

/** A restart whose identity request is held by our own server; \`leave\` then takes the port
 *  away from it and resolves with the stranger that has it. The stranger must get nothing. */
async function assertStrangerGetsNothing(t, defer, leave, message) {
  const stub = makeStub(defer);
  const real = await startStub(defer, stub, { limits: { portFreeMs: 400 } });
  await real.stopKeepDb();
  stub.mode('hold');
  const restart = real.restart({ attempts: 1 }).then(() => 'it restarted', (e) => e.message);
  await waitUntil(() => stub.pids('held').length > 0, 'the identity check to be under way');
  const stranger = await leave({ stub, real, stranger: () => takePort(defer, real.port, real.token) });
  const outcome = await restart;
  await new Promise((r) => setTimeout(r, RETRIES_MS));
  t.diagnostic(`the stranger received ${stranger.seen.connections} connection(s): ${stranger.seen.authorizations.join(', ') || 'no request'}; restart: ${plain({ message: outcome })}`);
  assert.deepEqual(stranger.seen, { connections: 0, authorizations: [] }, 'the stranger got no request and no token');
  assert.match(outcome, message, 'the start failed');
  await stranger.close();
  await real.stop();
  assert.equal(existsSync(real.dbDir), false, 'the folder is deleted once the port is free');
}

test('KBT-SG1-S2: after a cancelled start, a stand-in that takes the port receives no request and no token', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, (t) => withFixtures((defer) => assertStrangerGetsNothing(t, defer, async ({ real, stranger }) => {
  // The cancelling stop may see the stranger on the port, or see the port free just before.
  const stopped = real.stopKeepDb().then(() => 'free', (e) => e.message);
  const taken = await stranger();
  assert.match(await stopped, /^free$|"confirm the port is free"/);
  return taken;
}, /restart cancelled by a stop/)));

test('KBT-SG1-S2: after Spine exits by itself during the identity check, a stand-in that takes the port receives no request and no token', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, (t) => withFixtures((defer) => assertStrangerGetsNothing(t, defer, ({ stub, stranger }) => {
  stub.flag('server-exit');
  return stranger();
}, /spine-unavailable: /)));

test('KBT-SG1-S2: after Spine gives up the port but keeps running, a stand-in that takes it receives no request and no token, and the start fails', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, (t) => withFixtures((defer) => assertStrangerGetsNothing(t, defer, async ({ stub, stranger }) => {
  stub.flag('give-up-port');
  const taken = await stranger();
  stub.flag('drop-request'); // only now can the identity check go on to its next request
  return taken;
}, /spine-unavailable: .*no longer held by the harness's own processes/)));

test('KBT-SG1-S2: the identity check asks before every request, the session delete and each retry included, and a refusal or a cancel sends nothing more', { timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const token = 'kbt-sg1-identity-token';
  const all = ['POST with a wrong token', 'POST with THE REAL TOKEN', 'DELETE with THE REAL TOKEN'];
  /** Runs the check; `beforeRequest` number `last` + 1 does `then`. Resolves [calls, error]. */
  const check = async (port, last, then, signal) => {
    let calls = 0;
    const beforeRequest = async () => { calls += 1; if (calls > last) then(); };
    const error = await verifySpineIdentity({ host: '127.0.0.1', port, token, signal, beforeRequest }).then(() => null, (e) => e.message);
    return [calls, error];
  };
  const refuse = () => { throw new Error('not ours any more'); };
  for (let sent = 0; sent <= all.length; sent += 1) {
    const server = await takePort(defer, 0, token);
    const passes = sent === all.length;
    assert.deepEqual(await check(server.port, sent, refuse), passes ? [3, null] : [sent + 1, 'not ours any more']);
    assert.deepEqual(server.seen, { connections: sent, authorizations: all.slice(0, sent) });

    const cancelled = await takePort(defer, 0, token);
    const controller = new AbortController();
    const [calls, error] = await check(cancelled.port, sent, () => controller.abort(), controller.signal);
    assert.equal(calls, passes ? 3 : sent + 1);
    assert.match(error ?? 'passed', passes ? /^passed$/ : /identity check on port \d+ was cancelled/);
    assert.deepEqual(cancelled.seen, { connections: sent, authorizations: all.slice(0, sent) });
  }
  for (const sent of [1, 2]) { // a server that drops every connection: each retry asks again
    const dropper = await holdPort(defer);
    assert.deepEqual(await check(dropper.port, sent, refuse), [sent + 1, 'not ours any more']);
    assert.equal(dropper.connections, sent);
  }
}));

/** An in-process server that knows \`token\`; \`answer(res)\` writes the reply to the holder of it. */
async function identityServer(defer, answer, remove = (res) => res.end()) {
  const token = 'kbt-lh3-identity-token';
  const srv = http.createServer((req, res) => {
    req.resume();
    if (req.method === 'DELETE') { remove(res); return; }
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); res.end(); return; }
    answer(res);
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  defer(() => { srv.closeAllConnections(); return new Promise((r) => { srv.close(r); }); });
  return { host: '127.0.0.1', port: srv.address().port, token };
}

test('KBT-LH3-S5: the identity check parses the initialize result: the word serverInfo somewhere in the body is not enough', { timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const json = (body) => (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); };
  const stream = (body) => (res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(body); /* left open */ };
  const good = '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"spine","version":"0"}}}';
  for (const answer of [json(good), stream(`event: message\r\ndata: ${good}\r\n\r\n`)]) await verifySpineIdentity(await identityServer(defer, answer));
  for (const body of ['this body mentions "serverInfo"', '{"jsonrpc":"2.0","id":1,"error":{"message":"no \\"serverInfo\\""}}', '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":"text"}}', '{"jsonrpc":"2.0","id":2,"result":{"serverInfo":{}}}']) {
    await assert.rejects(identityServer(defer, json(body)).then(verifySpineIdentity), /not as the harness's spine: .*without MCP serverInfo/, body);
  }
}));

test('KBT-LH3-S5: closing the identity check\'s session has a total time limit, even when the server keeps trickling bytes', { timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const answer = (res) => { res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's' }); res.end('{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{}}}'); };
  let trickling = 0;
  const target = await identityServer(defer, answer, (res) => {
    res.writeHead(200);
    const timer = setInterval(() => { trickling += 1; res.write('.'); }, 100);
    defer(() => clearInterval(timer));
  });
  const t0 = Date.now();
  const outcome = await Promise.race([verifySpineIdentity(target).then(() => 'done'), new Promise((r) => { setTimeout(r, 5000, 'still waiting').unref(); })]);
  assert.equal(outcome, 'done');
  assert.ok(trickling > 5, 'the server was trickling');
  assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`);
}));

/* ---------------- seeding (section 1.4) ---------------- */

test('KBT-LH3-S2: the seeder runs in a group of its own that is gone before the server starts, even a child it left behind', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const stub = makeStub(defer);
  const real = await startStub(defer, stub, { seedProjects: ['one', 'leave-child'] });
  assert.deepEqual(real.seededProjects, [{ id: 'id-one', name: 'one' }, { id: 'id-leave-child', name: 'leave-child' }]);
  const left = [...stub.pids('seeder'), ...stub.pids('leftover')];
  assert.equal(left.length, 2, 'the seeder and the child it left both ran');
  assert.deepEqual(left.filter(alive), [], 'both are gone');
}));

test('KBT-LH3-S2: a seeder that fails or never finishes fails the start, ends and leaves no folder', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  for (const [project, message] of [['refuse', /could not seed a fixture project: .*the stub refuses this project/s], ['hang', /did not finish within 1500 ms/]]) {
    const stub = makeStub(defer);
    const e = await failedStart(defer, stub, { seedProjects: [project], seedTimeoutMs: 1500 });
    assert.match(e.message, message, project);
    assert.equal(stub.pids('seeder').length, 1, `${project}: the seeder ran`);
    assert.deepEqual([...stub.pids(), ...e.helperPids].filter(alive), [], `${project}: nothing is left`);
    assert.deepEqual(stub.pids('server'), [], `${project}: no server started`);
    assert.equal(existsSync(e.dbDir), false, `${project}: the folder is deleted`);
  }
}));

/* ---------------- the path check (section 3) ---------------- */

/** Asserts that a start is refused with \`message\` before any folder is created. */
async function assertRefusedPlace(defer, options, env, message, label) {
  let created = 0;
  const restoreEnv = setEnv(defer, env);
  const restoreFs = patchFs(defer, { mkdtempSync: () => () => { created += 1; throw new Error('mkdtempSync blocked by the test'); } });
  const e = await spawnRealSpine({ pythonPath, ...options }).then(() => null, (error) => error);
  restoreFs();
  restoreEnv();
  assert.equal(created, 0, `${label}: nothing was created`);
  assert.match(e.message, message, label);
}

test('KBT-LH3-S3: a checkout or protected root that is a junction is resolved, and a link with a missing target or a relative entry refuses the start', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const real = tempFolder(defer, 'kbt_real_');
  mkdirSync(join(real, 'temp'));
  mkdirSync(join(real, 'gone'));
  const links = tempFolder(defer, 'kbt_links_');
  const link = (name, target) => { symlinkSync(target, join(links, name), 'junction'); defer(() => unlinkSync(join(links, name))); return join(links, name); };
  const toReal = link('to-real', real);
  const dangling = link('dangling', join(real, 'gone'));
  rmSync(join(real, 'gone'), { recursive: true });
  const inside = { TEMP: join(real, 'temp'), TMP: join(real, 'temp') };
  const elsewhere = join(links, 'no-checkout-here');

  await assertRefusedPlace(defer, { hermesRepoPath: toReal }, inside, /under the Spine checkout/, 'the checkout is a junction');
  await assertRefusedPlace(defer, { hermesRepoPath: elsewhere }, { ...inside, [PROTECTED_ROOTS_ENV]: toReal }, /under the protected root/, 'the protected root is a junction');
  await assertRefusedPlace(defer, { hermesRepoPath: elsewhere }, { [PROTECTED_ROOTS_ENV]: dangling }, /cannot be used: .*link whose target is missing/, 'a protected root with a missing target');
  await assertRefusedPlace(defer, { hermesRepoPath: elsewhere }, { [PROTECTED_ROOTS_ENV]: join(dangling, 'deeper') }, /cannot be used: .*link whose target is missing/, 'a missing target further up');
  await assertRefusedPlace(defer, { hermesRepoPath: dangling }, {}, /link whose target is missing/, 'a checkout with a missing target');
  for (const entry of ['relative\\root', '\\rooted-without-drive', 'C:drive-relative']) {
    await assertRefusedPlace(defer, { hermesRepoPath: elsewhere }, { [PROTECTED_ROOTS_ENV]: entry }, /cannot be used: it is not a full absolute path/, entry);
  }
}));

test('KBT-LH3-S3: with no protected roots configured the harness warns once per run and still applies the other rules', { timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const warnings = [];
  const { warn } = console;
  defer(() => { console.warn = warn; });
  console.warn = (text) => warnings.push(text);
  setEnv(defer, { [PROTECTED_ROOTS_ENV]: undefined });
  for (let i = 0; i < 2; i += 1) {
    const folder = new ScratchFolder({ hermesRepoPath: join(TEMP, 'kbt_no_checkout') });
    defer(() => removeSameFolder(folder.dir, folder.identity)); // no process ever used it
    folder.remove();
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no protected roots are configured/);
  assert.throws(() => new ScratchFolder({ hermesRepoPath: TEMP }), /under the Spine checkout/);
}));

test('KBT-LH3-S3: a database or side file that already exists before the first writer refuses the start', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  for (const name of ['spine.db', 'spine.db-wal', 'spine.db-shm', 'spine.db-journal']) {
    const stub = makeStub(defer);
    let created = null;
    const restore = patchFs(defer, { mkdtempSync: (make) => (prefix) => { const dir = make(prefix); created = { dir, identity: identityAt(dir) }; writeFileSync(join(dir, name), 'old'); return dir; } });
    const e = await failedStart(defer, stub);
    restore();
    assert.match(e.message, /already exists|not the database/, name);
    assert.deepEqual(stub.pids(), [], `${name}: nothing ran`);
    assert.deepEqual(e.helperPids ?? [], [], `${name}: not even a helper`);
    await removeSameFolder(created.dir, created.identity); // so no process can be using it
  }
}));

test('KBT-LH3-S3: a hard-linked or replaced database, or a replaced folder, refuses restart() and stop() and is kept', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const stub = makeStub(defer);
  const real = await startStub(defer, stub);
  await real.stopKeepDb();
  const aside = join(tempFolder(defer, 'kbt_aside_'), 'moved');
  const { dbDir, dbPath } = real;
  // [what, change, undo, message]; undone each time, so one target serves every case.
  const cases = [
    ['a hard-linked database', () => linkSync(dbPath, aside), () => unlinkSync(aside), /spine\.db has 2 hard links/],
    ['a hard-linked side file', () => { writeFileSync(`${dbPath}-wal`, ''); linkSync(`${dbPath}-wal`, aside); }, () => { unlinkSync(aside); unlinkSync(`${dbPath}-wal`); }, /spine\.db-wal has 2 hard links/],
    ['a side file that is a folder', () => mkdirSync(`${dbPath}-shm`), () => fs.rmdirSync(`${dbPath}-shm`), /spine\.db-shm is not an ordinary file/],
    ['a replaced database', () => { renameSync(dbPath, aside); writeFileSync(dbPath, 'stub'); }, () => { unlinkSync(dbPath); renameSync(aside, dbPath); }, /not the database the harness's own processes wrote/],
    ['a missing database', () => renameSync(dbPath, aside), () => renameSync(aside, dbPath), /its database no longer exists/],
    ['a replaced folder', () => { renameSync(dbDir, aside); mkdirSync(dbDir); }, () => { fs.rmdirSync(dbDir); renameSync(aside, dbDir); }, /not the folder the harness created/],
    ['a folder replaced by a junction', () => { renameSync(dbDir, aside); symlinkSync(aside, dbDir, 'junction'); }, () => { unlinkSync(dbDir); renameSync(aside, dbDir); }, /it is not a real folder/],
  ];
  const started = real.spawnedPids().length;
  const changed = [];
  defer(() => changed.forEach((undo) => undo()));
  for (const [what, change, undo, message] of cases) {
    change();
    changed.push(undo);
    await assert.rejects(real.restart(), message, `${what}: restart()`);
    await assert.rejects(real.stopKeepDb(), message, `${what}: stopKeepDb()`);
    changed.pop();
    undo();
    assert.equal(existsSync(dbPath), true, `${what}: nothing was deleted`);
  }
  assert.equal(real.spawnedPids().length, started, 'nothing was started');

  for (const [what, change, undo, message] of [cases[0], cases[3], cases[5], cases[6]]) {
    change();
    changed.push(undo);
    await assert.rejects(real.stop(), message, `${what}: stop()`);
    changed.pop();
    undo();
    assert.equal(existsSync(dbPath), true, `${what}: stop() deleted nothing`);
  }
  await real.stop();
  assert.equal(existsSync(dbDir), false, 'the harness\'s own folder and database are deleted');
}));

test('KBT-LH3-S6: a folder counts as deleted only after the deletion succeeded, so a later stop() deletes it', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const real = await startStub(defer, makeStub(defer));
  const restore = patchFs(defer, { rmSync: (rm) => (path, options) => { if (path === real.dbDir) { unlinkSync(real.dbPath); throw new Error('EBUSY for the test'); } return rm(path, options); } });
  await assert.rejects(real.stop(), /"delete the folder": EBUSY for the test; the scratch folder is kept/);
  restore();
  assert.equal(existsSync(real.dbDir), true);
  await real.stop();
  assert.equal(existsSync(real.dbDir), false, 'the later stop() finished the deletion');
}));

test('KBT-SG1-S4: a database-check error still shuts down the helper, keeps the folder, and a later stop() finishes', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, (t) => withFixtures(async (defer) => {
  const real = await startStub(defer, makeStub(defer), { limits: { portFreeMs: 400 } });
  let injected = 0;
  const restore = patchFs(defer, { lstatSync: (lstat) => (path, options) => {
    if (path === real.dbPath && injected === 0) { injected += 1; throw Object.assign(new Error('EIO for the test'), { code: 'EIO' }); }
    return lstat(path, options);
  } });
  const error = await real.stop().then(() => null, (e) => e);
  restore();
  const helpers = real.helperPids().filter(alive);
  t.diagnostic(`errors injected: ${injected}; helper PIDs alive after the failed stop(): ${helpers.length}; stop(): ${plain(error)}`);
  assert.equal(injected, 1);
  assert.deepEqual(helpers, [], 'no helper PID is alive');
  assert.match(error?.message ?? 'it stopped', /"record the database": EIO for the test; the scratch folder is kept: /);
  assert.equal(existsSync(real.dbPath), true, 'the folder and its database are kept');
  assert.equal(real.isRunning(), false, 'the group is confirmed ended');
  await assert.rejects(real.restart(), /restart after stop\(\)/);

  await holdPort(defer, real.port); // the port check was passed by the failed stop(): not owed any more
  await real.stop();
  assert.equal(existsSync(real.dbDir), false, 'the later stop() recorded the database and finished');
  assert.deepEqual(real.helperPids().filter(alive), []);
}));

test('KBT-SG1-S4: while the database is not recorded nothing starts, and a file changed after the group ended is neither recorded nor deleted', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const real = await startStub(defer, makeStub(defer));
  const restore = patchFs(defer, { lstatSync: (lstat) => (path, options) => { if (path === real.dbPath) throw new Error('EIO for the test'); return lstat(path, options); } });
  for (let i = 0; i < 2; i += 1) await assert.rejects(real.stopKeepDb(), /"record the database": EIO for the test/, 'still owed');
  restore();
  await assert.rejects(real.restart(), /restart refused: the database of the last start is not recorded yet/);
  assert.equal(real.spawnedPids().length, 1, 'nothing was started');
  await real.stopKeepDb();
  await real.restart();

  const folder = new ScratchFolder({ hermesRepoPath: join(TEMP, 'kbt_no_checkout') });
  defer(() => removeSameFolder(folder.dir, folder.identity)); // no process ever used it
  writeFileSync(folder.dbPath, 'ours');
  await new Promise((r) => setTimeout(r, 50));
  const emptyAt = Date.now();
  await new Promise((r) => setTimeout(r, 50));
  unlinkSync(folder.dbPath);
  writeFileSync(folder.dbPath, 'a stranger\'s');
  assert.throws(() => folder.recordDatabase(emptyAt), /spine\.db changed after the harness's own processes had ended/);
  assert.throws(() => folder.remove(), /not the database the harness's own processes wrote/);
  assert.equal(existsSync(folder.dbPath), true, 'the stranger\'s file is kept');
}));

test('KBT-LH3-S8: withFixtures runs every cleanup, last first, after a failed body and after a failed cleanup, and reports the first failure', async () => {
  const ran = [];
  await assert.rejects(withFixtures(async (defer) => {
    defer(() => { ran.push('first'); });
    defer(async () => { ran.push('second'); throw new Error('cleanup'); });
    defer(() => { ran.push('third'); throw new Error('another cleanup'); });
    throw new Error('body');
  }), /^Error: body$/);
  assert.deepEqual(ran, ['third', 'second', 'first']);
  await assert.rejects(withFixtures((defer) => { defer(() => { throw new Error('only a cleanup'); }); }), /^Error: only a cleanup$/);
});

test('KBT-TC-1: a failed session close still stops Spine and fails the cleanup', async (t) => {
  const all = ['close real', 'close mock', 'stop real', 'stop mock'];
  const bodyError = new Error('the body failed');
  // [case, the steps that fail, was the real target started, the body's error, expected calls, expected error]
  const cases = [
    ['the real close fails', ['close real'], true, null, all, 'close real'],
    ['the mock close fails', ['close mock'], true, null, all, 'close mock'],
    ['every step fails', all, true, null, all, 'close real'],
    ['the body failed first', ['close real', 'stop real'], true, bodyError, all, bodyError.message],
    ['Spine was never started', ['close mock'], false, null, ['close mock', 'stop mock'], 'close mock'],
    ['nothing fails', [], true, null, all, null],
  ];
  const wrong = [];
  for (const [name, failing, started, body, expectedCalls, expectedError] of cases) {
    const calls = [];
    const step = (what) => async () => { calls.push(what); if (failing.includes(what)) throw new Error(what); };
    const real = started ? { kind: 'real', close: step('close real'), stop: step('stop real') } : undefined;
    const mock = { kind: 'mock', close: step('close mock'), _server: { close: step('stop mock') } };
    const error = await withFixtures((defer) => {
      defer(() => endTargets([real, mock], (target) => target.close()));
      if (body) throw body;
    }).then(() => null, (e) => e.message);
    t.diagnostic(`${name}: calls: ${calls.join(', ')}; the test: ${error ?? 'passed'}`);
    try { assert.deepEqual({ calls, error }, { calls: expectedCalls, error: expectedError }, name); } catch (e) { wrong.push(e); }
  }
  if (wrong.length) throw wrong[0];
});

/* ---------------- overlapping calls (section 2.3) and bystanders ---------------- */

test('KBT-LH3-S6: restart() then stopKeepDb() back to back never spawns, and a restart() called after the stopKeepDb() runs', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const real = await startStub(defer, makeStub(defer));
  await real.stopKeepDb();
  const [first, second, stopped] = await Promise.allSettled([real.restart(), real.restart(), real.stopKeepDb()]);
  assert.equal(stopped.status, 'fulfilled');
  for (const r of [first, second]) assert.match(r.reason?.message ?? 'it restarted', /restart cancelled by a stop/);
  assert.equal(real.spawnedPids().length, 1, 'neither restart spawned');
  await real.restart();
  assert.equal(real.spawnedPids().length, 2, 'the later restart runs');
}));

test('KBT-LH3-S6: a stop of either kind cancels a restart whose server is starting, and one waiting between attempts, without waiting for either', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const stub = makeStub(defer);
  const LONG_MS = 8000; // both waits a cancelled restart must not sit through
  const real = await startStub(defer, stub, { readyTimeoutMs: LONG_MS });
  for (const [mode, stop] of [['idle', 'stopKeepDb'], ['serve', 'stopKeepDb'], ['idle', 'stop']]) {
    if (real.isRunning()) await real.stopKeepDb();
    stub.unflag('server-exit');
    stub.mode(mode);
    if (mode === 'serve') await holdPort(defer, real.port); // every bind fails, so it waits to retry
    const n = real.spawnedPids().length;
    const restart = real.restart({ attempts: 2, retryDelayMs: LONG_MS });
    restart.catch(() => { /* asserted below */ });
    await waitUntil(() => real.spawnedPids().length === n + 1, 'the attempt to start');
    if (mode === 'serve') await waitUntil(() => !real.isRunning(), 'the failed attempt to be cleaned up');
    const t0 = Date.now();
    await real[stop]();
    await assert.rejects(restart, /restart cancelled by a stop/, `${mode}, ${stop}`);
    assert.ok(Date.now() - t0 < LONG_MS - 3000, `${mode}, ${stop}: not waited out (${Date.now() - t0} ms)`);
    assert.equal(real.spawnedPids().length, n + 1, `${mode}, ${stop}: no further attempt`);
    assert.deepEqual([...real.spawnedPids(), ...stub.pids()].filter(alive), [], `${mode}, ${stop}: nothing runs`);
    assert.equal(existsSync(real.dbDir), stop === 'stopKeepDb', `${mode}, ${stop}: the folder`);
  }
}));

test('KBT-LH3-S2: a stop leaves an unrelated process alone', { skip: WINDOWS_ONLY, timeout: TIMEOUT_MS }, () => withFixtures(async (defer) => {
  const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  defer(() => bystander.kill());
  const real = await startStub(defer, makeStub(defer));
  await real.stopKeepDb();
  await real.restart();
  await real.stop();
  assert.deepEqual(real.spawnedPids().filter(alive), [], 'ours are gone');
  assert.equal(alive(bystander.pid), true, 'the bystander runs');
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

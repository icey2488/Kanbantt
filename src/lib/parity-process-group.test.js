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
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import process from 'node:process';

import { JobGroup } from './parity-job-group.js';

const TIMEOUT_MS = 90_000;
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows job objects only';
const checkout = process.env.CLAUNKER_SPINE_REPO_PATH;
const pythonPath = checkout ? join(checkout, '.venv', 'Scripts', 'python.exe') : null;

/* ---------------- fixtures ---------------- */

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
  stub.mode(mode);
  return stub;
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

import { rmSync } from 'node:fs';
import process from 'node:process';
import { identityAt } from './parity-scratch-folder.js';

/** Test support for the parity harness's lifecycle tests. */

/** Runs `body(defer)`, then every deferred cleanup, last first, whatever failed before: a
 *  failed setup, stop or other cleanup never skips the rest (KBT-LH3-S8). Throws the first
 *  failure, the body's own if it had one. */
export async function withFixtures(body) {
  const cleanups = [];
  const failures = [];
  try {
    await body((fn) => cleanups.push(fn));
  } catch (e) {
    failures.push(e);
  } finally {
    for (const fn of cleanups.reverse()) {
      try { await fn(); } catch (e) { failures.push(e); }
    }
  }
  if (failures.length) throw failures[0];
}

/** Whether a PID is alive (signal 0 only checks; it never signals). */
export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Deletes a folder whose processes are gone. Windows can hold a process's working folder for
 *  a moment after its PID is gone (60 to 90 ms measured), and rmSync's own retries do not
 *  cover that refusal, so it is tried again here for up to 5 s, then thrown. */
export async function removeTree(dir) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try { rmSync(dir, { recursive: true, force: true }); return; } catch (e) { if (Date.now() > deadline) throw e; }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Deletes `dir` only if it is still the folder with `identity`, never on its name alone
 *  (KBT-SG1-S1). For a folder no process uses any more; an absent one is fine. */
export async function removeSameFolder(dir, identity) {
  const now = identityAt(dir);
  if (now === null) return;
  if (now !== identity) throw new Error(`the scratch folder is kept: ${dir} is not the folder the harness created`);
  await removeTree(dir);
}

/** The teardown of one scratch spine (KBT-SG1-S1). `stop` is the target's stop() or a failed
 *  start's cleanup(): it deletes the folder itself, after the group is confirmed empty. If it
 *  fails, this fails and the folder stays.
 *
 *  `unknownGroup` is only for a test that makes its group `unknown` on purpose: no stop can
 *  succeed there, because nothing can count the group any more. Then every process in
 *  `pids()` must be gone within `goneMs` before the folder is deleted here. */
export async function endScratch({ dbDir, dbDirIdentity, stop, pids }, { unknownGroup = false, goneMs = 10_000 } = {}) {
  try {
    await stop();
    return;
  } catch (e) {
    if (!unknownGroup || !/unknown for good/.test(e.message)) throw e;
  }
  const deadline = Date.now() + goneMs;
  for (;;) {
    const left = pids().filter(alive);
    if (left.length === 0) break;
    if (Date.now() > deadline) throw new Error(`the scratch folder is kept: ${dbDir}: still alive: pid ${left.join(', ')}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  await removeSameFolder(dbDir, dbDirIdentity);
}

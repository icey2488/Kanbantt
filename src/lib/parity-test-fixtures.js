import process from 'node:process';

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

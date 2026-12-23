# Design note: one process group per scratch Spine

Status: revision 3, approved for building. Base: 581cc42.

## Problem

| Finding | What happens on 581cc42 |
|---|---|
| KBT-LH3-S1 | `proc` is assigned only when `launchSpineProcess` resolves. If a restart fails and its child survives the kill, nothing records the child. The next `stop()` sees no process, deletes the folder and reports success. |
| KBT-LH3-S2 | `stopSpineProcess` treats the launcher's exit as the whole tree's exit. If the launcher has already exited, it sends no kill at all. `stop()` then deletes the folder even when the port is still open. |
| KBT-LH3-S3 | The temp folder, checkout and protected roots are compared as text. A junction or symlink into a protected root passes. |

## 1. Process group

On Windows, every process a scratch Spine starts belongs to one Job Object with kill-on-close and is stopped as one group. If the group cannot be set up, the test setup refuses to start. Nothing falls back to killing a launcher or a PID.

### 1.1 The helper

Node has no Job Object API, so a small Python script does it: `scripts/parity-job-host.py`, standard library only.

Node starts it with the **base interpreter**, not a venv launcher. The path comes from the `home` line of the `pyvenv.cfg` that belongs to `pythonPath` (the folder above the one holding that python), read only. If there is no such file, `pythonPath` itself is used. The checkout does not need a venv of its own, so tests can pair a stub checkout with a real `pythonPath`. The server and the seeder still run with `pythonPath`, in the checkout, with today's environment. The helper runs with `-I -B`.

The helper's first message carries its own PID. Node refuses to continue unless that equals the PID Node spawned, so Node's process handle is known to be the job's owner. The helper does not wait for Node's answer, so on a mismatch the server may already run: the state is then `unknown` (1.5). The helper is not a member of the job it creates.

Node's side is `src/lib/parity-job-group.js`; the path check of section 3 is `src/lib/parity-scratch-folder.js`; `src/lib/parity-lifecycle.js` uses both.

### 1.2 Starting the server

1. Create an unnamed job with a non-inheritable handle and `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. Set neither breakaway flag. Read the limits back.
2. Create the server process **suspended** (`CREATE_SUSPENDED`) and **already in the job** (`PROC_THREAD_ATTRIBUTE_JOB_LIST`). There is no moment when it exists outside the group, so if the helper dies here Windows still ends it.
3. Pass exactly three handles to it, by explicit list (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`): its standard input, output and error. The job handle and the helper's control pipes are never on the list.
4. Confirm with `IsProcessInJob` that the process is in this job.
5. Resume it and report `started`.

A failure up to step 4 ends the suspended process, and none of its code has run. A failure from step 5 on, including a failure to report `started`, ends the whole group. Either way the helper reports the step and the Windows error code, and Node throws `spine-unavailable: job object unavailable (<step>, <code>)`.

### 1.3 Messages

The helper writes one JSON line per event. Node sends commands on stdin: `stop`, `members`, `port-owner`. End of input means `stop`, so the group ends if the test process dies. The token travels only in the environment and is never printed.

**What counts as a message (KBT-SG1-S6).** Each command carries a number and its answer carries it back. A reply (`empty`, `not-empty`, `members`, `port-owner`) counts only while a request with that number waits for it. Matching by type alone would not be sound: a stray `empty` can already be on its way when `stop` is sent. The unprompted messages count once each, in order: `hello`, then `started` or `failed`, then after `started` one `exited`. The one-shot listener helper gets no command, so its single `port-owner` is due right after `hello`. Anything else makes the helper lost (1.5), with the reason: a message that is not an object, an unknown event, one without the fields it needs, or one out of turn.

### 1.4 Seeding

The project-seeding Python runs through the helper in its own group with a time limit. That group must be confirmed empty, and its helper gone, before the server is started.

### 1.5 Tracking, helper shutdown, and losing the helper

The harness records the group as soon as the helper is spawned, before any wait. While the record exists, `restart()` refuses to start another group and `isRunning()` is true.

**Normal shutdown.** Once the group is confirmed empty and the port check is done, Node closes the helper's stdin and waits up to 5 s for it to exit. If it does not, Node ends it through the process handle it already holds and waits up to 5 s more. That is safe because the group is already empty. The record is cleared only when the helper has exited. A helper that still will not exit is an error, and the record stays.

**Lost helper.** If the helper dies, stops answering or sends something that does not count as a message (1.3) before the group is confirmed empty, Node ends it through its handle. Windows then closes the last job handle and kills the group, but nobody can count the members any more. That state is `unknown`, and it is final: the operation throws, the folder is kept and named in the error, and no later `stop()`, `restart()` or `cleanup()` may report success or delete anything.

### 1.6 Removed

`treeKillCommand`, `killSpawnedTree`, every use of `taskkill`, and the test that pins its arguments.

Platforms other than Windows still start one process and end it through its handle, with no helper, no listener table and no holder in the error. They share the cleanup order in 2.2, so a port that does not close now keeps the folder there too.

## 2. Ready, and cleanup

### 2.1 What ready means

Readiness is judged by our own process, never by the port answering. The helper reads the system's TCP listener table (`GetExtendedTcpTable`) and finds which PID is listening on the port, on 127.0.0.1 or on all addresses. A start is **ready** only when:

1. that PID is a member of this group; and
2. the existing identity check passes: a wrong token gets 401, our token gets a parsed MCP `initialize` result with a `serverInfo` object.

If the port has listeners both on 127.0.0.1 and on all addresses, the ones on 127.0.0.1 count, because they get the connection; all of them must be members.

The identity check is not sent until (1) holds. As soon as (1) has held once, the start is marked `owned-port`.

**Before every request** of the identity check (the wrong token, our token, the session delete, and each retry) (1) is confirmed again. If it no longer holds, that request is not sent and the start fails, without a retry (KBT-SG1-S2).

**The check ends with its start.** Once the start is cancelled, its first process exits or it fails, the request in flight is destroyed and no other is sent. The start does not settle until the check has ended. Platforms without job objects have no listener table, so there only this rule applies.

**Accepted risk.** The listener table is a snapshot. If our server exits and another process takes the port in the moment between that confirmation and its request, that request, and the scratch token in it, can reach the other process. This is accepted: the token is random, made for one run, and opens only a scratch database that is about to be deleted.

### 2.2 Cleanup order

One function does all cleanup:

1. **Stop the group** with `TerminateJobObject`.
2. **Wait, up to 5 s,** until the job's active process count is zero. Within that time the helper also waits for the members it knew to exit, because the count can reach zero a moment earlier; the count alone decides.
3. **Confirm the port is free, up to 10 s:** the listener table shows no listener on it, and a test bind succeeds and is released.
4. **Shut down the helper** (1.5).
5. **Re-check the scratch folder** (section 3).
6. **Delete the folder,** for `stop()` and a failed first start only. It is marked deleted only after the delete succeeds.

A failure at any step keeps the folder and throws an error naming the step and the folder. If step 3 fails, the group is already empty, so the helper is still shut down. A later `stop()` repeats what is outstanding, using a one-shot helper call for the listener table if needed.

**Recording the database** (section 3) happens right after step 2. If it fails, steps 3 and 4 are still carried out, then the error is thrown and the folder is kept (KBT-SG1-S4). The recording stays owed: `restart()` refuses, and a later stop of either kind tries again. By then the file could have been swapped, so a retry refuses a database whose change time is later than the moment the group was confirmed empty. Such a file is never recorded, so it is never deleted.

**Exception to step 3.** If the start being cleaned up never reached `owned-port`, a port held by someone else does not block deletion. Every group, including the seeder, must still be confirmed empty and step 5 must still pass. The start still fails loudly, and the error names the holder's PID and process name (file name only, never the full path, or `name unavailable`).

**Across retries.** Each start that reached `owned-port` owes one passed port check. No further attempt starts while one is owed, and a later start that never owned the port does not cancel it. If our server exits and a stranger takes the port before the check passes, the check stays owed and the folder is kept until a later `stop()` sees the port free. Once `stopKeepDb()` has passed the check, a stranger taking the port afterwards does not block `stop()`.

A failed `restart()` never deletes the folder. A failed first start has no target to return, so its error carries the folder path and a `cleanup()` that retries, within the limits of 1.5.

### 2.3 Overlapping calls

Operations stay in one queue. Each stop, of either kind, cancels every restart called before it, whether running or still queued, including one waiting between attempts. A restart called after `stopKeepDb()` runs. A restart called after `stop()` never does.

## 3. Path check

Resolve first, then compare whole path parts, ignoring case on Windows.

**Resolving.** Use the operating system's resolved path (`fs.realpathSync.native`). If a path does not exist, walk up its parts with `lstat`. A part that is truly absent is appended to its resolved parent. A link whose target is missing is a refusal, as is any other error.

**Protected roots.** Each `KANBANTT_PROTECTED_ROOTS` entry must be a full absolute path, with a drive letter or network share on Windows. An entry that is not, or that cannot be resolved, refuses the start. If the variable is unset, the other rules still apply and the harness prints one warning per run saying no protected roots are configured. The live location is private configuration, so the public code cannot know it.

**At creation:**
1. Resolve the temp folder, the checkout and the protected roots. Refuse if the temp folder is inside the checkout or a protected root. Nothing has been created yet.
2. Create the `spine_probe_*` folder under the resolved temp folder and use that resolved path from then on.
3. Refuse unless the new folder is a real folder, not a link, directly under the resolved temp folder and outside the checkout and every protected root.
4. Record the folder's identity (volume and file ID).
5. Immediately before the first writer, the seeder or the server, confirm that the database and its side files (`-wal`, `-shm`, `-journal`) do not exist.

**Between groups, before every restart and before deletion:** repeat the checks in 3 and compare the folder's identity. The database's identity is recorded the first time a group that wrote it is confirmed empty, then compared as well. The database, and any side file present, must be an ordinary file, not a link, with a single hard link. A database that is missing after it was recorded, or present when no group is known to have written one, is a mismatch. Any mismatch is a refusal and keeps the folder. Once a deletion has begun, a missing database is expected, so a later `stop()` can finish a deletion that failed half way.

Port 8848 stays refused, and only 127.0.0.1 is used.

This guards against mistakes and leftovers. It does not claim to stop someone swapping a folder in the instant between a check and its use.

## 4. Tests

The tests use a **stub checkout** in a temp folder: a tiny `spine_server` package that answers the identity check, records its PIDs and follows a control file. Every test creates its fixtures inside an outer `try`, and the `finally` ends each process it started even if setup, a stop or another cleanup step fails. A 60 s self-exit in the stub is only a backstop.

**Teardown (KBT-SG1-S1).** Each start on the stub is ended by `endScratch` in `src/lib/parity-test-fixtures.js`. It calls the harness's own `stop()`, or a failed start's `cleanup()`, which deletes the folder once the group is confirmed empty. If that call fails, the test fails and the folder stays; the remaining cleanups still run, and the body's own error is still reported first.

A test that makes its group `unknown` on purpose can never have a successful stop. It opts in with `unknownGroup: true`. Teardown then waits until every PID the stub recorded, every PID the harness spawned and every helper is gone, checks that the folder is still the one the harness created (volume and file ID, exposed as `dbDirIdentity`), and deletes it. If either cannot be confirmed, the folder stays and the test fails. The folder is checked again before every delete try (KBT-SG2-S1). Only the two "helper lost" tests of 4.2 and the folder case of `KBT-SG1-S6` opt in.

**Tests with sessions (KBT-TC-1).** The boundary, coverage, manifest and probe tests end their targets with `endTargets` in the same file: every session close is attempted, then every target is stopped, whatever failed before, and the first failure is thrown. A target that was never started is left out. The body's own error is still reported first.

### 4.1 Named tests

**`KBT-LH3-S1: a restart that fails with its child still alive stays tracked, and stop() ends it before deleting the folder`.** Start, `stopKeepDb()`, then restart with the stub told to run but never listen. Once its PID is recorded, point `SystemRoot` at an empty folder so `taskkill` cannot be found. On 581cc42 the restart fails, the child survives, and `stop()` succeeds and deletes the folder while that PID is alive. On the new code the failed restart's own cleanup already ends the child; the first tracking test in 4.2 covers a child that survives it.

**`KBT-LH3-S2: stop() ends a descendant that outlives the launcher`.** The stub starts a detached grandchild that serves the port. The target must be returned ready first. Only then is the first process told to exit, and the test waits for two facts: the exact PID the harness tracks has exited, and the grandchild is still the port's listener. On 581cc42 `stop()` sends no kill, deletes the folder and throws while the grandchild is alive. On the new code the grandchild must be gone before the folder is.

**`KBT-LH3-S3: a temp folder that is a junction into a protected root is refused before anything is created`.** `TEMP` and `TMP` point at a junction whose target is inside a fake protected root. The test records every folder-creation call the harness makes, by wrapping the `fs` creation functions and calling `syncBuiltinESMExports()`, and asserts the protected-root refusal and zero calls. On 581cc42 `mkdtempSync` is called.

**`KBT-LH3-HELPER: every stop leaves no helper process behind`.** After `stopKeepDb()`, after `stop()`, after a failed start and after seeding, every helper PID the harness spawned has exited. A second case uses a helper that reports `empty` and then refuses to exit: it is ended within the time limit.

**`KBT-SG1-S2: after a cancelled start, a stand-in that takes the port receives no request and no token`.** The stub owns the port and holds the identity request. The start is cancelled, and an HTTP server of the test binds the port as soon as it is free. The test then waits longer than one attempt and the pause after it, and asserts zero connections. On 46268c8 the stand-in received three requests, two of them with the real token. Two more cases: Spine exits by itself, and Spine gives up the port but keeps running, which only the confirmation before each request can catch.

**`KBT-SG1-S1: a stop that fails during test cleanup fails the test and keeps the scratch folder while its process is alive`.** A test inside the test has a stop that cannot confirm an empty group. With the teardown of 46268c8 the inner test passed and its folder was deleted under the live process.

**`KBT-SG1-S4: a database-check error still shuts down the helper, keeps the folder, and a later stop() finishes`.** The first look at the database after the group ended throws once. On 46268c8 the helper was still alive after that `stop()`.

**`KBT-SG1-S6: a malformed or unrequested helper message never counts as a reply`.** One case per kind of message in 1.3, and one for the folder: a job without kill-on-close, whose helper sends an early `empty`, keeps its process alive whatever the harness does. On ba46bc3 a JSON `null` threw inside the output callback, and that early `empty` made `stop()` succeed and delete the folder under the live process.

### 4.2 Other new tests

- **Tracking:** starting from a failed restart, a helper that reports `not-empty` keeps the folder and the record, blocks `restart()`, and a later `stop()` that confirms zero deletes the folder.
- **Helper lost:** ending the helper early ends the whole group, the state is `unknown`, and the folder is kept for good.
- **Refusal at each helper step,** injected. Before resume, the stub's PID file shows its code never ran. After resume, the whole group is gone.
- **Membership under the real job runner:** the interpreter and a grandchild both appear in `members`.
- **Foreign port holder:** another process holds the port while our stub runs without listening. The start fails, the error carries the holder's PID and process name, nothing is sent to the holder, the group is empty and the folder is deleted.
- **Port taken after ownership:** our server exits and a bystander takes the port. The folder is kept, no new attempt starts, and once the port is free `stop()` succeeds.
- **Paths:** a checkout that is a junction, a protected root that is a junction, a link with a missing target, a relative entry, a hard-linked database, and a folder or database replaced between `stopKeepDb()` and `restart()` or `stop()`.
- **Overlap:** `restart()` then `stopKeepDb()` back to back never spawns.
- **Bystander:** an unrelated process survives a stop.

### 4.3 Existing tests

The initial-start and restart tests with a foreign listener are updated to the rule in 2.2: same folder outcome as before, plus the holder's PID and process name in the error. The retry-loop test keeps its expectations.

## 5. Round-3 Mediums and Low

- **KBT-LH3-S4:** the real-failure test's scheduler must run the first-poll timeout at the length it states instead of 100 ms, and assert the attempt did not end by timeout. The timeout is derived from the harness's own limits (KBT-SG1-S3): the wait for the helper's stop reply (15 s), the port wait (10 s) and one listener query that overruns it (5 s), two helper-exit waits (5 s each), and a margin of 5 s, so 45 s today. That covers a stop whose helper keeps answering; one whose helper goes silent during the port check can take longer. The scheduler knows the timeout by its exact value, not by a range. Because a stop now cancels a restart that is still running (2.3), the test also holds every connection attempt until `restart()` has resolved. A case that needs no Spine proves the scheduler rule on its own.
- **KBT-LH3-S5:** closed by 2.1. The session delete also gets a total time limit.
- **KBT-LH3-S6:** closed by 2.2 step 6 and 2.3.
- **KBT-LH3-S8:** closed by the outer `finally` in 4, shared as `withFixtures` in `src/lib/parity-test-fixtures.js`. The real-Spine tests in `parity-lifecycle.test.js` use it too.

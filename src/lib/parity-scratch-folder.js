import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';

/**
 * The scratch folder of the parity test setup: where it may be, and proof that it is still
 * the same folder. Design: docs/scratch-spine-process-group.md, section 3. Paths are
 * resolved by the operating system first and compared by whole parts, never as text. This
 * guards against mistakes and leftovers, not against someone swapping a folder in the
 * instant between a check and its use.
 */

/** Names the folders no scratch database may live under (KBT-LH2-S3), e.g. the live Spine
 *  data folder and the agent runtime: a list separated by the OS path delimiter (`;` on
 *  Windows, `:` elsewhere). The paths are configuration, never hardcoded here. Unset or
 *  empty, the other rules still hold, and the harness warns once per run. */
export const PROTECTED_ROOTS_ENV = 'KANBANTT_PROTECTED_ROOTS';

const WINDOWS = process.platform === 'win32';
/** The database and the files SQLite keeps beside it. */
const DATABASE_SUFFIXES = ['', '-wal', '-shm', '-journal'];

/** The protected roots named by KANBANTT_PROTECTED_ROOTS in `env` (read at call time),
 *  trimmed, empty entries dropped. */
export function protectedRoots(env = process.env) {
  const raw = env[PROTECTED_ROOTS_ENV];
  if (typeof raw !== 'string') return [];
  return raw.split(delimiter).map((s) => s.trim()).filter((s) => s !== '');
}

/** lstat with exact (bigint) IDs, or null when the path is truly absent. */
function lstatOrNull(path) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** The operating system's resolved path. Parts that are truly absent are appended to their
 *  resolved parent; a link whose target is missing, or any other error, throws. */
export function resolveReal(path) {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (lstatOrNull(full)) throw new Error(`${full} is a link whose target is missing`);
  const parent = dirname(full);
  if (parent === full) throw new Error(`${full} does not exist`);
  return join(resolveReal(parent), basename(full));
}

function pathParts(path) {
  const parts = path.split(WINDOWS ? /[\\/]+/ : '/').filter(Boolean);
  return WINDOWS ? parts.map((s) => s.toLowerCase()) : parts;
}

/** `child` is `parent` itself or inside it; both already resolved. */
function isWithin(child, parent) {
  const c = pathParts(child);
  return pathParts(parent).every((part, i) => c[i] === part);
}
const isSamePath = (a, b) => isWithin(a, b) && isWithin(b, a);

/** A drive letter or a network share on Windows; an absolute path elsewhere. */
const isFullPath = (p) => (WINDOWS ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/])/i.test(p) : isAbsolute(p));

/** Why the resolved `path` may not hold a scratch database, or null. Resolves the protected
 *  roots and the checkout anew, so a retargeted link counts. */
function forbiddenReason(path, { roots, hermesRepoPath }) {
  for (const root of roots) {
    let real;
    try {
      if (!isFullPath(root)) throw new Error('it is not a full absolute path');
      real = resolveReal(root);
    } catch (e) {
      return `the protected root ${root} (${PROTECTED_ROOTS_ENV}) cannot be used: ${e.message}`;
    }
    if (isWithin(path, real)) return `it is under the protected root ${root} (${PROTECTED_ROOTS_ENV})`;
  }
  if (hermesRepoPath && isWithin(path, resolveReal(hermesRepoPath))) return 'it is under the Spine checkout';
  return null;
}

/** Why the resolved `dir` is not a place for a scratch folder, or null. */
function locationReason(dir, { roots, hermesRepoPath, tempRoot }) {
  const why = forbiddenReason(dir, { roots, hermesRepoPath });
  if (why) return why;
  if (!isSamePath(dirname(dir), tempRoot)) return 'its directory is not directly under the OS temp folder';
  if (!/^spine_probe_/.test(basename(dir))) return 'its directory is not a harness temp directory (spine_probe_*)';
  return null;
}

/** KBT-LH2-S3: the scratch database must be a file that does not exist yet (nor its side
 *  files), in a harness `spine_probe_*` directory directly under the OS temp folder, never
 *  under a protected root nor the Spine checkout. Throws a spine-unavailable Error naming
 *  the reason. */
export function assertScratchDbPath(dbPath, { hermesRepoPath, roots = protectedRoots(), tempRoot } = {}) {
  const refuse = (why) => { throw new Error(`spine-unavailable: refusing the scratch database ${dbPath}: ${why}`); };
  if (typeof dbPath !== 'string' || dbPath === '') refuse('no path');
  let why;
  try {
    why = locationReason(dirname(resolveReal(dbPath)), { roots, hermesRepoPath, tempRoot: tempRoot ?? resolveReal(tmpdir()) });
  } catch (e) {
    refuse(e.message);
  }
  if (why) refuse(why);
  for (const suffix of DATABASE_SUFFIXES) {
    if (lstatOrNull(dbPath + suffix)) refuse(`the file ${basename(dbPath)}${suffix} already exists (not a fresh database)`);
  }
}

let warnedNoRoots = false;

const identityOf = (st) => `${st.dev}:${st.ino}`;

/** The identity (volume and file ID) of what is at `path` now, or null when it is absent. */
export function identityAt(path) {
  const st = lstatOrNull(path);
  return st && identityOf(st);
}

export class ScratchFolder {
  /** Checks the places first, then makes a new `spine_probe_*` folder. Synchronous, so the
   *  environment is read in the caller's own turn. */
  constructor({ hermesRepoPath }) {
    this.hermesRepoPath = hermesRepoPath;
    this.roots = protectedRoots();
    this.identity = null;
    this.dbIdentity = null;
    this.deleting = false;
    this.deleted = false;
    if (this.roots.length === 0 && !warnedNoRoots) {
      warnedNoRoots = true;
      console.warn(`parity harness: no protected roots are configured (${PROTECTED_ROOTS_ENV} is not set); only the other scratch-folder rules apply`);
    }
    let why;
    try {
      this.tempRoot = resolveReal(tmpdir());
      why = forbiddenReason(this.tempRoot, this);
    } catch (e) {
      throw new Error(`spine-unavailable: refusing a scratch database: ${e.message}`, { cause: e });
    }
    if (why) throw new Error(`spine-unavailable: refusing a scratch database: the OS temp folder ${this.tempRoot}: ${why}`);
    this.dir = mkdtempSync(join(this.tempRoot, 'spine_probe_'));
    this.dbPath = join(this.dir, 'spine.db');
    this.check();
    this.identity = identityOf(lstatSync(this.dir, { bigint: true }));
  }

  _refuse(why) {
    throw new Error(`spine-unavailable: refusing the scratch folder ${this.dir}: ${why}`);
  }

  /** Still the same real folder in an allowed place, holding the same ordinary database. */
  check() {
    let st;
    let why;
    try {
      st = lstatOrNull(this.dir);
      if (st === null) why = 'it no longer exists';
      else if (st.isSymbolicLink() || !st.isDirectory() || !isSamePath(resolveReal(this.dir), this.dir)) why = 'it is not a real folder';
      else why = locationReason(this.dir, this);
    } catch (e) {
      why = e.message;
    }
    if (why) this._refuse(why);
    if (this.identity !== null && identityOf(st) !== this.identity) this._refuse('it is not the folder the harness created');
    for (const suffix of DATABASE_SUFFIXES) this._checkFile(suffix);
  }

  _checkFile(suffix) {
    const name = `spine.db${suffix}`;
    const st = lstatOrNull(this.dbPath + suffix);
    if (st === null) {
      // Once a deletion has begun, some of the files may already be gone.
      if (suffix === '' && this.dbIdentity !== null && !this.deleting) this._refuse('its database no longer exists');
      return;
    }
    if (st.isSymbolicLink() || !st.isFile()) this._refuse(`${name} is not an ordinary file`);
    if (st.nlink !== 1n) this._refuse(`${name} has ${st.nlink} hard links`);
    if (suffix === '' && identityOf(st) !== this.dbIdentity) this._refuse(`${name} is not the database the harness's own processes wrote`);
  }

  /** Before the first writer: no database and no side file. */
  assertNoDatabase() {
    assertScratchDbPath(this.dbPath, this);
  }

  /** Called when a group that may have written the database is confirmed empty; the first
   *  database seen then is the one every later check compares with. A retry after an error
   *  (KBT-SG1-S4) passes `emptyAt`, the time (ms) that group was confirmed empty: a file
   *  changed or put there since is not known to be the group's, so it is refused. */
  recordDatabase(emptyAt = null) {
    const st = this.dbIdentity === null ? lstatOrNull(this.dbPath) : null;
    if (st === null) return;
    if (emptyAt !== null && st.ctimeNs > BigInt(emptyAt + 1) * 1_000_000n) {
      this._refuse('spine.db changed after the harness\'s own processes had ended, before it was recorded');
    }
    this.dbIdentity = identityOf(st);
  }

  /** Checks once more, then deletes. Marked deleted only when the folder is really gone. */
  remove() {
    this.check();
    this.deleting = true;
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (lstatOrNull(this.dir)) throw new Error(`${this.dir} still exists after its deletion`);
    this.deleted = true;
  }
}

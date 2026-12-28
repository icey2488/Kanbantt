#!/usr/bin/env node
// Build a dashboard snapshot from local, already-exported files.
//
//   node scripts/dashboard/build-snapshot.mjs --config <builder.json> --out <snapshot.json> [--no-git] [--now <iso>]
//
// Read-only by design:
//   - reads the files the config names; writes only the --out file;
//   - runs only read-only git commands on local clones (for-each-ref, branch
//     --merged, rev-list --count, log -1, rev-parse --verify, worktree list)
//     with optional locks off, so not even the index stat cache is touched;
//   - no network, no credentials, no environment variables, no services.
// The output can hold private text. Keep the config and the snapshot out of
// public repositories (see docs/DASHBOARD-ADAPTERS.md); --out inside this
// repository is refused.
//
// Every error that goes into a snapshot (a feed's source.error) goes through
// sanitizeError(): one line, home-directory names replaced with <USER>
// wherever they appear, JSON excerpts dropped (review round 1). The console
// gets less: a fixed error code from CLI_ERRORS and counts, never input text,
// paths or ids (review round 2).
import { readFileSync, writeFileSync, statSync, lstatSync, realpathSync } from 'node:fs';
import path, { dirname, resolve, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  csvObjects, parseDriftReport, applyDriftReport, reviewRowsFromLog,
  findingRowsFromLog, requestsFromStatusLines, branchesFromGit, carryDriftState,
} from '../../src/lib/dash-adapters.js';
import { validateSnapshot, parseSnapshotText, SNAPSHOT_KIND, DATA_CLASSES } from '../../src/lib/dash-schema.js';
import { redactText, sanitizeError } from '../../src/lib/dash-redact.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// The only error text the CLI prints. Bounded: no input text, no paths.
export const CLI_ERRORS = {
  'bad-argument': 'an argument was not recognized (see --help)',
  'out-inside-repo': '--out is inside the Kanbantt repository; write snapshots to a private location',
  'out-unresolvable': '--out could not be resolved to a real path; refused',
  'config-unreadable': 'the config file could not be read',
  'config-not-json': 'the config file is not valid JSON',
  'config-data-class': `the config must set data_class to one of ${DATA_CLASSES.join(', ')}`,
  'snapshot-refused': 'the validator refused the snapshot',
  'out-write-failed': 'the snapshot file could not be written',
  'previous-unreadable': 'the previous snapshot named in the config could not be read, is not JSON, or is not a valid snapshot',
  internal: 'the build failed',
};

// An error that carries one of the codes above.
export class BuildError extends Error {
  constructor(code) { super(CLI_ERRORS[code] || CLI_ERRORS.internal); this.code = CLI_ERRORS[code] ? code : 'internal'; }
}

export const USAGE = [
  'usage: build-snapshot.mjs --config <builder.json> --out <snapshot.json> [--no-git] [--now <iso>]',
  '  --out inside this repository is refused, checked on the real path before the build.',
  '  The check assumes the folders on that path do not change while the builder runs',
  '  (a local tool the owner runs); it is not a guard against a concurrent writer.',
].join('\n');

function args(argv) {
  const out = { git: true };
  // An option that takes a value needs one; a missing value or another
  // option in its place is a bad argument (review round 3).
  const value = (i) => {
    const v = argv[i];
    if (typeof v !== 'string' || !v || v.startsWith('--')) throw new BuildError('bad-argument');
    return v;
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') out.config = value(++i);
    else if (a === '--out') out.out = value(++i);
    else if (a === '--no-git') out.git = false;
    else if (a === '--now') out.now = value(++i);
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new BuildError('bad-argument');
  }
  return out;
}

// Home-directory names never leave the machine, wherever they sit in a string.
export const redactPath = redactText;

// True when `p` is inside `root` (or is root), compared by whole path
// segments: a child named "..private" is inside (review round 2: a prefix
// test on ".." called it outside). On Windows the comparison ignores case.
// `P` is the path module (path.win32 or path.posix), injectable for tests.
export function isInside(root, p, P = path) {
  const fold = (s) => (P === path.win32 ? s.toLowerCase() : s);
  const rel = P.relative(fold(P.resolve(root)), fold(P.resolve(p)));
  if (rel === '') return true;
  if (P.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${P.sep}`);
}

// The real location a path refers to: the nearest existing ancestor is
// resolved through symlinks and junctions, and the parts that do not exist
// yet are appended. Returns null when the real path cannot be determined
// (for example a dangling link): the caller must then refuse.
export function realLocation(p, fs = { lstatSync, realpathSync: realpathSync.native }) {
  let cur = resolve(p);
  const rest = [];
  for (;;) {
    let exists = false;
    try { fs.lstatSync(cur); exists = true; } catch (e) { if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') return null; }
    if (exists) {
      try { return join(fs.realpathSync(cur), ...rest.reverse()); } catch { return null; }
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    rest.push(basename(cur));
    cur = parent;
  }
}

// The --out guard (spec "Private data"): refuse a destination inside this
// repository, by lexical path and by real path (so a symlink or junction
// outside the checkout that points into it is caught). If either real path
// cannot be resolved, refuse. Returns null when allowed, else an error code.
// The check runs once, before the build, and the write follows the same
// path later. The guarantee assumes the folders on that path do not change
// while the builder runs (review round 3); this is a local CLI the owner
// runs, not a guard against a concurrent writer (spec "Private data").
export function outRefusal(root, out, fs) {
  if (isInside(root, out)) return 'out-inside-repo';
  const realRoot = realLocation(root, fs);
  const realOut = realLocation(out, fs);
  if (!realRoot || !realOut) return 'out-unresolvable';
  return isInside(realRoot, realOut) ? 'out-inside-repo' : null;
}

function git(cwd, argv) {
  return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
}
function gitOk(cwd, argv) {
  try { git(cwd, argv); return true; } catch { return false; }
}

function compile(rules) {
  return (rules || []).map((r) => ({ ...r, re: {
    packet: r.packet ? new RegExp(r.packet, 'i') : null,
    line: r.line ? new RegExp(r.line, 'i') : null,
    branch: r.branch ? new RegExp(r.branch, 'i') : null,
    card: r.card ? new RegExp(r.card, 'i') : null,
  } }));
}
function matcher(rules, key) {
  return (...texts) => {
    for (const r of rules) if (r.re[key] && texts.some((t) => t && r.re[key].test(t))) return r.component;
    return null;
  };
}

function readText(base, p) { return readFileSync(resolve(base, p), 'utf8'); }
// When an export was written: the config's fetched_at, else the file's own
// modification time. Never the builder's clock, so rebuilding from an old
// export does not make it look fresh (review round 1).
function exportTime(base, spec) {
  if (spec.fetched_at) return spec.fetched_at;
  try { return statSync(resolve(base, spec.path)).mtime.toISOString(); } catch { return null; }
}

// A feed the config marks "partial": true (an excerpt, a time window) shows as
// partial, so every count built on it is marked partial too.
// A source's `covers` lists snapshot TOPICS ("governance", "reviews", ...).
// A config may override them with `topics`; a list of copies or anything else
// never becomes a topic list (review round 2: the drift feed's configured
// copies were written here, so the Governance feed read as missing).
function source(spec, defaults, fetchedAt, extra = {}) {
  const topics = Array.isArray(spec.topics) && spec.topics.length ? spec.topics : defaults.covers;
  return { id: spec.id || defaults.id, label: spec.label || defaults.label, mode: 'live', status: spec.partial ? 'partial' : 'ok', covers: topics, fetched_at: fetchedAt ?? null, stale_after_hours: spec.stale_after_hours ?? defaults.stale_after_hours ?? 24, ...extra };
}

function repoFromClone(r, at, forBranch) {
  const cwd = r.path;
  const base = r.default_branch || 'main';
  const remote = r.remote || 'origin';
  // Compare against the remote's base when it exists locally, else the local
  // base (a clone with no remote, or one never fetched). Neither: an error.
  let baseRef = `${remote}/${base}`;
  if (!gitOk(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${base}`])) {
    if (!gitOk(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${base}`])) throw new Error(`base branch ${base} not found locally or on ${remote}`);
    baseRef = base;
  }
  const refs = git(cwd, ['for-each-ref', '--format=%(refname)|%(committerdate:iso-strict)', 'refs/heads', `refs/remotes/${remote}`]);
  const merged = git(cwd, ['branch', '-a', '--merged', baseRef]).split(/\r?\n/).filter(Boolean);
  const branches = branchesFromGit({ refs, merged, remote, base });
  const worktrees = new Map();
  let wt = null;
  for (const line of git(cwd, ['worktree', 'list', '--porcelain']).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) wt = line.slice(9);
    else if (line.startsWith('branch refs/heads/') && wt) worktrees.set(line.slice(18), wt);
  }
  for (const b of branches) {
    const comp = forBranch(`${r.id}:${b.name}`, b.name);
    b.linked = comp ? [comp] : [];
    if (b.name === base) continue;
    const ref = b.local ? b.name : `${remote}/${b.name}`;
    try {
      const [behind, ahead] = git(cwd, ['rev-list', '--left-right', '--count', `${baseRef}...${ref}`]).trim().split(/\s+/).map(Number);
      b.ahead = ahead; b.behind = behind;
    } catch { b.ahead = null; b.behind = null; }
    const path = worktrees.get(b.name);
    b.worktree = path ? redactPath(path) : null;
    // Dirty status would need `git status` inside each worktree; that is left
    // to the adapter on the owner's machine and shown as unknown here.
    b.dirty = null;
  }
  const [sha, when, ...subj] = git(cwd, ['log', '-1', '--format=%h%x09%cI%x09%s', baseRef]).trim().split('\t');
  return {
    id: r.id, name: r.name || r.id, default_branch: base, base_ref: baseRef,
    latest: { sha, at: when, subject: subj.join('\t') },
    checks: r.checks ?? null,
    // PR data is not fetched (it would need a network credential). Absent in
    // the config means unknown, not "none open".
    prs: Array.isArray(r.prs) ? r.prs : null,
    branches,
    fetched_at: at,
  };
}

// `findingStats`, when given, receives the findings adapter's counts
// (repeated_ids) for the console; they are not written to the snapshot.
export function buildSnapshot(config, { base = '.', now = new Date().toISOString(), useGit = true, findingStats } = {}) {
  // Required, no default (spec "Top level"; review round 2): an unlabeled
  // config could be synthetic data published without its banner.
  if (!DATA_CLASSES.includes(config?.data_class)) throw new BuildError('config-data-class');
  const rules = compile(config.component_match);
  const forPacket = matcher(rules, 'packet');
  const forLine = matcher(rules, 'line');
  const forBranch = matcher(rules, 'branch');
  const forCard = matcher(rules, 'card');
  const inputs = config.inputs || {};
  const sources = [];
  const snap = {
    kind: SNAPSHOT_KIND, schema_version: '1.0', generated_at: now,
    data_class: config.data_class, title: config.title || 'System',
    revision: config.revision ?? null, owner: config.owner || { id: 'me' },
    groups: config.groups || [], components: config.components || [], edges: config.edges || [],
    requests: [...(config.requests || [])], reviews: [], findings: [],
    cards: (config.cards || []).map((c) => (c && !c.component ? { ...c, component: forCard(c.id, c.title) } : c)),
    events: config.events || [],
    repos: [], governance: { documents: config.governance?.documents || [], pointers: config.governance?.pointers || [] },
    sources,
  };
  const attempt = (spec, defaults, fetchedAt, fn) => {
    if (!spec) return;
    try { fn(); sources.push(source(spec, defaults, fetchedAt)); }
    catch (e) { sources.push(source(spec, defaults, fetchedAt, { status: 'error', error: sanitizeError(e) })); }
  };
  // Drift check (review round 2). Three lists stay distinct:
  //   - enrollment: `enrolled` in the config (the copies the checker is meant
  //     to check). Shown as "checked N of M"; never marks a copy verified and
  //     never clears a condition.
  //   - observed coverage: copies the checker named in this run (report).
  //   - feed topics: the source's covers, always ["governance"] unless the
  //     config sets `topics`.
  // Copies are verified only with the checker's own run time (report.at).
  // The feed's fetched_at (its freshness) is the checker's run time, else the
  // config's fetched_at, else the export file's modification time; never the
  // builder's clock.
  // Rebuilds (review round 6: keeping only the evidence times turned
  // "drifted" and "evidence conflicted" into "checked, revision unbound"
  // when an older export was ignored). inputs.previous_snapshot names the
  // last snapshot; each matching copy's full applied drift state
  // (DRIFT_STATE_FIELDS) is carried onto the config's copies before the new
  // report is applied, so an ignored older export leaves the state exactly
  // as it was. A previous snapshot that cannot be read or does not validate
  // stops the build: silently starting from the config would lose that
  // state. It is only read, never written.
  const prev = inputs.previous_snapshot;
  if (prev) {
    if (typeof prev.path !== 'string' || !prev.path) throw new BuildError('previous-unreadable');
    let parsed;
    try { parsed = parseSnapshotText(readText(base, prev.path)); } catch { throw new BuildError('previous-unreadable'); }
    if (!parsed.ok) throw new BuildError('previous-unreadable');
    snap.governance.documents = carryDriftState(snap.governance.documents, parsed.snapshot.governance.documents).documents;
  }
  const dr = inputs.drift_report;
  let driftAt = dr ? exportTime(base, dr) : null;
  attempt(dr, { id: 'drift-check', label: 'Drift check report', covers: ['governance'], stale_after_hours: 24 }, null, () => {
    const report = parseDriftReport(readText(base, dr.path));
    if (report.at) driftAt = report.at;
    // Copies whose config already carries newer evidence than this run keep
    // it; their keys are recorded in drift_report.ignored, and the reader
    // warns about them (review round 4). Copies where this run met
    // disagreeing evidence of the same time, and copies this run could not
    // verify because it is dated in the future (against the build clock),
    // are recorded too (review round 5).
    // Ordering across rebuilds: a run is compared with the evidence the
    // copies carry, which is the config's, or the previous snapshot's full
    // applied drift state when inputs.previous_snapshot is set (carried
    // above; docs/DASHBOARD.md, docs/DASHBOARD-ADAPTERS.md).
    const ignored = [];
    const conflicted = [];
    const future = [];
    // Copies this run named only under another document (review round 6).
    const unmatched = [];
    snap.governance.documents = applyDriftReport(
      snap.governance.documents.map((d) => ({ ...d, copies: d.copies || [] })),
      report,
      { ignored, conflicted, future, unmatched, now },
    );
    const enrolled = Array.isArray(dr.enrolled) ? dr.enrolled.filter((x) => typeof x === 'string' && x) : [];
    snap.governance.drift_report = { exit: report.exit, exit_name: report.exit_name, at: report.at, conditions: report.conditions, covered: report.covered, enrolled, ignored, conflicted, future, unmatched, clean: report.clean };
  });
  if (dr) sources[sources.length - 1].fetched_at = driftAt;
  const rl = inputs.review_log;
  attempt(rl, { id: 'review-log', label: 'Review log', covers: ['reviews'], stale_after_hours: 48 }, rl && exportTime(base, rl), () => {
    snap.reviews = reviewRowsFromLog(csvObjects(readText(base, rl.path)), { componentFor: forPacket, source: rl.id || 'review-log', ...(rl.seats || {}) });
  });
  const fi = inputs.findings;
  attempt(fi, { id: 'findings', label: 'Review findings', covers: ['findings'], stale_after_hours: 48 }, fi && exportTime(base, fi), () => {
    snap.findings = findingRowsFromLog(csvObjects(readText(base, fi.path)), { componentFor: forPacket, source: fi.id || 'findings', includeText: fi.include_text === true, stats: findingStats });
  });
  const sl = inputs.status_lines;
  attempt(sl, { id: 'status-lines', label: 'Work line status', covers: ['requests'], stale_after_hours: 12 }, sl && exportTime(base, sl), () => {
    snap.requests.push(...requestsFromStatusLines(csvObjects(readText(base, sl.path)), {
      owner: snap.owner.id, componentFor: forLine, source: sl.id || 'status-lines',
      includeText: sl.include_text === true, columns: sl.columns,
    }));
  });
  if (config.requests?.length) sources.push(source({}, { id: 'hand-entered', label: 'Requests entered in the builder config', covers: ['requests'] }, config.requests_at || null));
  if (useGit) {
    for (const r of inputs.repos || []) {
      attempt({ ...r, id: `git:${r.id}`, label: `Git: ${r.name || r.id}` }, { covers: ['repos'], stale_after_hours: 24 }, now, () => {
        snap.repos.push(repoFromClone({ ...r, path: resolve(base, r.path) }, now, forBranch));
      });
    }
  }
  return snap;
}

// Counts by error code only: no ids, titles, questions or paths on the console.
export function describeRefusal(result) {
  const counts = new Map();
  for (const c of result.error_codes || []) counts.set(c, (counts.get(c) || 0) + 1);
  return [...counts].map(([c, n]) => `${c} x${n}`).join(', ') || 'unspecified';
}

// The CLI. Returns the exit code; writes through `io` so tests can run it
// without a process exit. Every stderr line is "error <code>: <fixed text>"
// from CLI_ERRORS, or a validator refusal as error-code counts: never input
// text, a path or an id (review round 2).
export function runCli(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }, { root = REPO_ROOT, fs } = {}) {
  const fail = (code, exit = 2, detail = '') => { io.err(`error ${code}: ${CLI_ERRORS[code] || CLI_ERRORS.internal}${detail}\n`); return exit; };
  try {
    const a = args(argv);
    if (a.help || !a.config || !a.out) {
      io.out(`${USAGE}\n`);
      return a.help ? 0 : 2;
    }
    const outPath = resolve(a.out);
    const refusal = outRefusal(root, outPath, fs);
    if (refusal) return fail(refusal);
    const cfgPath = resolve(a.config);
    let text;
    try { text = readFileSync(cfgPath, 'utf8'); } catch { return fail('config-unreadable'); }
    let config;
    try { config = JSON.parse(text); } catch { return fail('config-not-json'); }
    const findingStats = { repeated_ids: 0 };
    const snap = buildSnapshot(config, { base: dirname(cfgPath), now: a.now || new Date().toISOString(), useGit: a.git, findingStats });
    const result = validateSnapshot(snap);
    if (!result.ok) return fail('snapshot-refused', 1, ` (${describeRefusal(result)})`);
    try { writeFileSync(outPath, JSON.stringify(snap, null, 2)); } catch { return fail('out-write-failed', 1); }
    const bad = snap.sources.filter((s) => s.status !== 'ok');
    // Counts only: no titles, questions or paths in the console output.
    io.out(`wrote snapshot: ${snap.components.length} components, ${snap.requests.length} requests, ${snap.reviews.length} review rows, ${snap.repos.length} repos, ${snap.sources.length} sources (${bad.length} not ok), ${result.warnings.length} warnings\n`);
    if (findingStats.repeated_ids) io.out(`finding rows with a repeated id, given a distinct one: ${findingStats.repeated_ids}\n`);
    return 0;
  } catch (e) {
    return fail(e instanceof BuildError ? e.code : 'internal', e instanceof BuildError ? 2 : 1);
  }
}

// Run only when this file is the entry script, compared as whole paths
// (review round 3: a suffix test also matched another file whose name ends
// the same way). isInside both ways is path equality, case-insensitive on
// Windows. A link to this file is followed (Node loads modules by real path).
export function isEntryScript(argv1, self = fileURLToPath(import.meta.url)) {
  if (typeof argv1 !== 'string' || argv1 === '') return false;
  const same = (p) => isInside(self, p) && isInside(p, self);
  if (same(argv1)) return true;
  try { return same(realpathSync.native(argv1)); } catch { return false; }
}
if (isEntryScript(process.argv[1])) {
  process.exitCode = runCli(process.argv);
}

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
// Every error that leaves the builder (a feed's source.error in the snapshot,
// a line on stderr) goes through sanitizeError(): one line, home-directory
// names replaced with <USER> wherever they appear, JSON excerpts dropped
// (review round 1).
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  csvObjects, parseDriftReport, applyDriftReport, reviewRowsFromLog,
  findingRowsFromLog, requestsFromStatusLines, branchesFromGit,
} from '../../src/lib/dash-adapters.js';
import { validateSnapshot, SNAPSHOT_KIND } from '../../src/lib/dash-schema.js';
import { redactText, sanitizeError } from '../../src/lib/dash-redact.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function args(argv) {
  const out = { git: true };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') out.config = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--no-git') out.git = false;
    else if (a === '--now') out.now = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

// Home-directory names never leave the machine, wherever they sit in a string.
export const redactPath = redactText;

// True when `p` is inside `root` (or is root).
export function isInside(root, p) {
  const rel = relative(resolve(root), resolve(p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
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
function source(spec, defaults, fetchedAt, extra = {}) {
  return { id: spec.id || defaults.id, label: spec.label || defaults.label, mode: 'live', status: spec.partial ? 'partial' : 'ok', covers: spec.covers || defaults.covers, fetched_at: fetchedAt ?? null, stale_after_hours: spec.stale_after_hours ?? defaults.stale_after_hours ?? 24, ...extra };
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

export function buildSnapshot(config, { base = '.', now = new Date().toISOString(), useGit = true } = {}) {
  const rules = compile(config.component_match);
  const forPacket = matcher(rules, 'packet');
  const forLine = matcher(rules, 'line');
  const forBranch = matcher(rules, 'branch');
  const forCard = matcher(rules, 'card');
  const inputs = config.inputs || {};
  const sources = [];
  const snap = {
    kind: SNAPSHOT_KIND, schema_version: '1.0', generated_at: now,
    data_class: config.data_class || 'live', title: config.title || 'System',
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
  const dr = inputs.drift_report;
  let driftAt = dr?.fetched_at || null;
  attempt(dr, { id: 'drift-check', label: 'Drift check report', covers: ['governance'], stale_after_hours: 24 }, null, () => {
    const report = parseDriftReport(readText(base, dr.path));
    // The checker's own run time: from the report, else the config. Never the
    // builder's clock (review round 1).
    driftAt = report.at || dr.fetched_at || null;
    snap.governance.documents = applyDriftReport(
      snap.governance.documents.map((d) => ({ ...d, copies: d.copies || [] })),
      report,
      { at: driftAt, covers: Array.isArray(dr.covers) ? dr.covers : [] },
    );
    snap.governance.drift_report = { exit: report.exit, exit_name: report.exit_name, at: driftAt, conditions: report.conditions, covered: report.covered, clean: report.clean };
  });
  if (dr) sources[sources.length - 1].fetched_at = driftAt;
  const rl = inputs.review_log;
  attempt(rl, { id: 'review-log', label: 'Review log', covers: ['reviews'], stale_after_hours: 48 }, rl && exportTime(base, rl), () => {
    snap.reviews = reviewRowsFromLog(csvObjects(readText(base, rl.path)), { componentFor: forPacket, source: rl.id || 'review-log', ...(rl.seats || {}) });
  });
  const fi = inputs.findings;
  attempt(fi, { id: 'findings', label: 'Review findings', covers: ['findings'], stale_after_hours: 48 }, fi && exportTime(base, fi), () => {
    snap.findings = findingRowsFromLog(csvObjects(readText(base, fi.path)), { componentFor: forPacket, source: fi.id || 'findings', includeText: fi.include_text === true });
  });
  const sl = inputs.status_lines;
  attempt(sl, { id: 'status-lines', label: 'Work line status', covers: ['requests'], stale_after_hours: 12 }, sl && exportTime(base, sl), () => {
    snap.requests.push(...requestsFromStatusLines(csvObjects(readText(base, sl.path)), {
      owner: snap.owner.id, componentFor: forLine, source: sl.id || 'status-lines',
      includeText: sl.include_text === true, columns: sl.columns,
    }));
  });
  if (config.requests?.length) sources.push(source({ id: 'hand-entered', label: 'Requests entered in the builder config', covers: ['requests'] }, {}, config.requests_at || null));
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

function main() {
  const a = args(process.argv);
  if (a.help || !a.config || !a.out) {
    process.stdout.write('usage: build-snapshot.mjs --config <builder.json> --out <snapshot.json> [--no-git] [--now <iso>]\n');
    process.exit(a.help ? 0 : 2);
  }
  const outPath = resolve(a.out);
  if (isInside(REPO_ROOT, outPath)) {
    process.stderr.write('refused: --out is inside the Kanbantt repository; write snapshots to a private location\n');
    process.exit(2);
  }
  const cfgPath = resolve(a.config);
  let config;
  try { config = JSON.parse(readFileSync(cfgPath, 'utf8')); }
  catch (e) { process.stderr.write(`config not read: ${sanitizeError(e)}\n`); process.exit(2); }
  const snap = buildSnapshot(config, { base: dirname(cfgPath), now: a.now || new Date().toISOString(), useGit: a.git });
  const result = validateSnapshot(snap);
  if (!result.ok) {
    process.stderr.write(`snapshot refused by the validator: ${describeRefusal(result)}\n`);
    process.exit(1);
  }
  writeFileSync(outPath, JSON.stringify(snap, null, 2));
  const bad = snap.sources.filter((s) => s.status !== 'ok');
  // Counts only: no titles, questions or paths in the console output.
  process.stdout.write(`wrote snapshot: ${snap.components.length} components, ${snap.requests.length} requests, ${snap.reviews.length} review rows, ${snap.repos.length} repos, ${snap.sources.length} sources (${bad.length} not ok), ${result.warnings.length} warnings\n`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('build-snapshot.mjs')) {
  try { main(); } catch (e) { process.stderr.write(`build failed: ${sanitizeError(e)}\n`); process.exit(1); }
}

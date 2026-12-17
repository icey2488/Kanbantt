#!/usr/bin/env node
// Build a dashboard snapshot from local, already-exported files.
//
//   node scripts/dashboard/build-snapshot.mjs --config <builder.json> --out <snapshot.json> [--no-git] [--now <iso>]
//
// Read-only by design:
//   - reads the files the config names; writes only the --out file;
//   - runs only read-only git commands on local clones (for-each-ref, branch
//     --merged, rev-list --count, log -1, worktree list) with optional locks
//     off, so not even the index stat cache is touched;
//   - no network, no credentials, no environment variables, no services.
// The output can hold private text. Keep the config and the snapshot out of
// public repositories (see docs/DASHBOARD-ADAPTERS.md).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  csvObjects, parseDriftReport, applyDriftReport, reviewRowsFromLog,
  findingRowsFromLog, requestsFromStatusLines, branchesFromGit,
} from '../../src/lib/dash-adapters.js';
import { validateSnapshot, SNAPSHOT_KIND } from '../../src/lib/dash-schema.js';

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

// Home-directory names never leave the machine: C:\Users\<name>\..., /home/<name>/..., /Users/<name>/...
export function redactPath(p) {
  if (typeof p !== 'string') return p;
  return p
    .replace(/^([A-Za-z]:[\\/]Users[\\/])[^\\/]+/i, '$1<USER>')
    .replace(/^(\/(?:home|Users)\/)[^/]+/, '$1<USER>');
}

function git(cwd, argv) {
  return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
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

// A feed the config marks "partial": true (an excerpt, a time window) shows as
// partial, so every count built on it is marked partial too.
function source(spec, defaults, at, extra = {}) {
  return { id: spec.id || defaults.id, label: spec.label || defaults.label, mode: 'live', status: spec.partial ? 'partial' : 'ok', covers: spec.covers || defaults.covers, fetched_at: spec.fetched_at || at, stale_after_hours: spec.stale_after_hours ?? defaults.stale_after_hours ?? 24, ...extra };
}

function repoFromClone(r, at) {
  const cwd = r.path;
  const base = r.default_branch || 'main';
  const remote = r.remote || 'origin';
  const refs = git(cwd, ['for-each-ref', '--format=%(refname)|%(committerdate:iso-strict)', 'refs/heads', `refs/remotes/${remote}`]);
  const merged = git(cwd, ['branch', '-a', '--merged', `${remote}/${base}`]).split(/\r?\n/).filter(Boolean);
  const branches = branchesFromGit({ refs, merged, remote, base });
  const worktrees = new Map();
  let wt = null;
  for (const line of git(cwd, ['worktree', 'list', '--porcelain']).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) wt = line.slice(9);
    else if (line.startsWith('branch refs/heads/') && wt) worktrees.set(line.slice(18), wt);
  }
  for (const b of branches) {
    if (b.name === base) continue;
    const ref = b.local ? b.name : `${remote}/${b.name}`;
    try {
      const [behind, ahead] = git(cwd, ['rev-list', '--left-right', '--count', `${remote}/${base}...${ref}`]).trim().split(/\s+/).map(Number);
      b.ahead = ahead; b.behind = behind;
    } catch { b.ahead = null; b.behind = null; }
    const path = worktrees.get(b.name);
    b.worktree = path ? redactPath(path) : null;
    // Dirty status would need `git status` inside each worktree; that is left
    // to the adapter on the owner's machine and shown as unknown here.
    b.dirty = null;
  }
  const [sha, when, ...subj] = git(cwd, ['log', '-1', '--format=%h%x09%cI%x09%s', `${remote}/${base}`]).trim().split('\t');
  return {
    id: r.id, name: r.name || r.id, default_branch: base,
    latest: { sha, at: when, subject: subj.join('\t') },
    checks: r.checks ?? null, prs: r.prs || [], branches,
    fetched_at: at,
  };
}

export function buildSnapshot(config, { base = '.', now = new Date().toISOString(), useGit = true } = {}) {
  const rules = compile(config.component_match);
  const forPacket = matcher(rules, 'packet');
  const forLine = matcher(rules, 'line');
  const inputs = config.inputs || {};
  const sources = [];
  const snap = {
    kind: SNAPSHOT_KIND, schema_version: '1.0', generated_at: now,
    data_class: config.data_class || 'live', title: config.title || 'System',
    revision: config.revision ?? null, owner: config.owner || { id: 'me' },
    groups: config.groups || [], components: config.components || [], edges: config.edges || [],
    requests: [...(config.requests || [])], reviews: [], findings: [], cards: config.cards || [], events: config.events || [],
    repos: [], governance: { documents: config.governance?.documents || [], pointers: config.governance?.pointers || [] },
    sources,
  };
  const attempt = (spec, defaults, fn) => {
    if (!spec) return;
    try { fn(); sources.push(source(spec, defaults, spec.fetched_at || now)); }
    catch (e) { sources.push(source(spec, defaults, spec.fetched_at || now, { status: 'error', error: String(e.message || e).split('\n')[0].slice(0, 200) })); }
  };
  attempt(inputs.drift_report, { id: 'drift-check', label: 'Drift check report', covers: ['governance'], stale_after_hours: 24 }, () => {
    const report = parseDriftReport(readText(base, inputs.drift_report.path));
    snap.governance.drift_report = report;
    snap.governance.documents = applyDriftReport(snap.governance.documents.map((d) => ({ ...d, copies: d.copies || [] })), report, inputs.drift_report.fetched_at || now);
  });
  attempt(inputs.review_log, { id: 'review-log', label: 'Review log', covers: ['reviews'], stale_after_hours: 48 }, () => {
    snap.reviews = reviewRowsFromLog(csvObjects(readText(base, inputs.review_log.path)), { componentFor: forPacket, source: inputs.review_log.id || 'review-log', ...(inputs.review_log.seats || {}) });
  });
  attempt(inputs.findings, { id: 'findings', label: 'Review findings', covers: ['findings'], stale_after_hours: 48 }, () => {
    snap.findings = findingRowsFromLog(csvObjects(readText(base, inputs.findings.path)), { componentFor: forPacket, source: inputs.findings.id || 'findings', includeText: inputs.findings.include_text === true });
  });
  attempt(inputs.status_lines, { id: 'status-lines', label: 'Work line status', covers: ['requests'], stale_after_hours: 12 }, () => {
    snap.requests.push(...requestsFromStatusLines(csvObjects(readText(base, inputs.status_lines.path)), { owner: snap.owner.id, componentFor: forLine, source: inputs.status_lines.id || 'status-lines' }));
  });
  if (config.requests?.length) sources.push(source({ id: 'hand-entered', label: 'Requests entered in the builder config', covers: ['requests'] }, {}, now));
  if (useGit) {
    for (const r of inputs.repos || []) {
      attempt({ ...r, id: `git:${r.id}`, label: `Git: ${r.name || r.id}` }, { covers: ['repos'], stale_after_hours: 24 }, () => {
        snap.repos.push(repoFromClone({ ...r, path: resolve(base, r.path) }, now));
      });
    }
  }
  return snap;
}

function main() {
  const a = args(process.argv);
  if (a.help || !a.config || !a.out) {
    process.stdout.write('usage: build-snapshot.mjs --config <builder.json> --out <snapshot.json> [--no-git] [--now <iso>]\n');
    process.exit(a.help ? 0 : 2);
  }
  const cfgPath = resolve(a.config);
  const config = JSON.parse(readFileSync(cfgPath, 'utf8'));
  const snap = buildSnapshot(config, { base: dirname(cfgPath), now: a.now || new Date().toISOString(), useGit: a.git });
  const result = validateSnapshot(snap);
  if (!result.ok) {
    process.stderr.write(`snapshot refused by the validator:\n  ${result.errors.join('\n  ')}\n`);
    process.exit(1);
  }
  writeFileSync(resolve(a.out), JSON.stringify(snap, null, 2));
  const bad = snap.sources.filter((s) => s.status !== 'ok');
  // Counts only: no titles, questions or paths in the console output.
  process.stdout.write(`wrote snapshot: ${snap.components.length} components, ${snap.requests.length} requests, ${snap.reviews.length} review rows, ${snap.repos.length} repos, ${snap.sources.length} sources (${bad.length} not ok), ${result.warnings.length} warnings\n`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('build-snapshot.mjs')) main();

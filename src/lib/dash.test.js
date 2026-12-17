// Dashboard data layer: snapshot contract, derivations, map, links, adapters,
// and board regressions. Runs on the synthetic demo plus small inline cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseSnapshotText, validateSnapshot, migrateSnapshot, MAX_SNAPSHOT_BYTES } from './dash-schema.js';
import {
  waitingOnMe, dedupeRequests, reviewRounds, lifecycle, openFindings, feedState, governanceRows,
  pointerRows, classifyBranch, repoRows, staleWork, changesSince, componentSummary, scoreRequest, hashId, sourceHealth,
} from './dash-derive.js';
import { layout, trace, decisionImpact, allEdges, fitView, zoomAt, zoomLevel, searchComponents } from './dash-graph.js';
import { parseDashHash, buildDashHash } from './dash-links.js';
import { demoSnapshot } from './dash-demo.js';
import {
  parseCsv, csvObjects, parseDriftReport, applyDriftReport, reviewRowsFromLog, requestsFromStatusLines,
  requestsFromBoard, branchesFromGit, toIso,
} from './dash-adapters.js';
import { VIEW_IDS, BOARD_VIEWS, restoreView } from './views.js';

const NOW = Date.parse('2026-12-17T18:00:00Z');
const load = (rev = 1) => {
  const r = validateSnapshot(demoSnapshot(rev, NOW));
  assert.equal(r.ok, true, r.errors.join('; '));
  return r.snapshot;
};
const minimal = (extra = {}) => ({ kind: 'claunker-dashboard-snapshot', schema_version: '1.0', generated_at: new Date(NOW).toISOString(), data_class: 'synthetic', ...extra });

// ------------------------------------------------------------ contract -----

test('demo snapshot validates and is labeled synthetic end to end', () => {
  const s = load();
  assert.equal(s.data_class, 'synthetic');
  assert.ok(s.sources.every((x) => x.mode === 'synthetic'));
});

test('unknown fields survive validation untouched', () => {
  const r = validateSnapshot(minimal({ future_field: { a: 1 }, components: [{ id: 'X', extra: 'keep' }] }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.snapshot.future_field, { a: 1 });
  assert.equal(r.snapshot.components[0].extra, 'keep');
});

test('a newer major schema refuses the whole load, visibly', () => {
  const r = validateSnapshot(minimal({ schema_version: '2.0', components: [{ id: 'A' }] }));
  assert.equal(r.ok, false);
  assert.equal(r.snapshot, null);
  assert.match(r.errors[0], /newer than this dashboard supports/);
});

test('migration hook runs as a no-op for v1', () => {
  const doc = minimal();
  assert.equal(migrateSnapshot(doc), doc);
});

test('malformed imports are refused with a reason, never thrown', () => {
  assert.equal(parseSnapshotText('{not json').ok, false);
  assert.equal(parseSnapshotText(JSON.stringify({ kind: 'other' })).ok, false);
  assert.equal(parseSnapshotText('x'.repeat(MAX_SNAPSHOT_BYTES + 1)).ok, false);
  const dup = validateSnapshot(minimal({ components: [{ id: 'A' }, { id: 'A' }] }));
  assert.equal(dup.ok, false);
  assert.match(dup.errors.join(), /duplicate component id A/);
});

test('dangling references are warnings, kept, not stripped', () => {
  const r = validateSnapshot(minimal({ components: [{ id: 'A', depends_on: ['GHOST'] }] }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.snapshot.components[0].depends_on, ['GHOST']);
  assert.ok(r.warnings.some((w) => /unknown GHOST/.test(w)));
});

// ------------------------------------------------------- waiting on me -----

test('waiting on me: only explicit owner assignments, ranked, duplicates merged', () => {
  const w = waitingOnMe(load(), NOW);
  const ids = w.mine.map((r) => r.id);
  // DEC-101 appears once although it came from the board and a chat line.
  assert.equal(ids.filter((i) => i.startsWith('DEC-101')).length, 1);
  assert.ok(w.duplicatesMerged >= 1);
  const merged = w.mine.find((r) => r.card_id === 'card-42');
  assert.equal(merged.sources.length, 2);
  // Overdue DEC-102 outranks the rest; the resolved DEC-099 is not listed.
  assert.equal(w.mine[0].id, 'DEC-102');
  assert.ok(!ids.includes('DEC-099'));
  // Question, options, recommendation, requester, deadline, unblocks survive.
  assert.ok(merged.options.length === 2 && merged.recommendation && merged.requester && merged.deadline);
  assert.deepEqual(w.mine.find((r) => r.id === 'DEC-102').unblocks.sort(), ['CMP-AUDIT', 'CMP-INDEX']);
});

test('uncertain ownership and other people\'s blockers are kept apart from mine', () => {
  const w = waitingOnMe(load(), NOW);
  assert.deepEqual(w.uncertain.map((r) => r.id), ['REQ-201']);
  assert.deepEqual(w.general.map((r) => r.id), ['BLK-301']);
  assert.ok(!w.mine.some((r) => r.id === 'REQ-201' || r.id === 'BLK-301'));
});

test('resolving a decision at its source clears it on refresh', () => {
  const before = waitingOnMe(load(1), NOW);
  const after = waitingOnMe(load(2), NOW);
  assert.ok(before.mine.some((r) => r.card_id === 'card-42'));
  assert.ok(!after.mine.some((r) => r.card_id === 'card-42'));
  assert.ok(after.resolved.some((r) => r.card_id === 'card-42'));
});

test('a stale open copy does not reopen a later resolution, but a later re-raise does', () => {
  const base = { kind: 'decision', affects: [], options: [], sources: [], assignee: 'me', card_id: 'c1', question: 'q' };
  const resolved = dedupeRequests([
    { ...base, id: 'a', status: 'open', created_at: '2026-12-01T00:00:00Z' },
    { ...base, id: 'b', status: 'resolved', resolved_at: '2026-12-02T00:00:00Z' },
  ]);
  assert.equal(resolved[0].status, 'resolved');
  const reopened = dedupeRequests([
    { ...base, id: 'b', status: 'resolved', resolved_at: '2026-12-02T00:00:00Z' },
    { ...base, id: 'c', status: 'open', created_at: '2026-12-03T00:00:00Z' },
  ]);
  assert.equal(reopened[0].status, 'open');
});

test('ranking parts are bounded and explainable', () => {
  const r = { kind: 'decision', affects: ['a', 'b', 'c', 'd', 'e'], created_at: new Date(NOW - 100 * 86400000).toISOString(), deadline: new Date(NOW - 1).toISOString() };
  const s = scoreRequest(r, ['x', 'y'], NOW);
  assert.equal(s.urgency, 100);
  assert.equal(s.impact, 40);
  assert.equal(s.age, 30);
});

// ------------------------------------------------------------- rounds ------

test('rounds: three reviewers on one revision are one round; retries and comments excluded', () => {
  const r = reviewRounds(load(), 'CMP-WORKER', NOW);
  assert.equal(r.design, 2);
  assert.deepEqual(r.design_rounds.map((x) => x.revision), ['v1', 'v2']);
  assert.deepEqual(r.design_rounds[0].seats.sort(), ['seat-A', 'seat-B', 'seat-C']);
  const reasons = r.excluded.map((e) => e.reason).sort();
  assert.deepEqual(reasons, ['comment', 'job', 'pending', 'retry']);
});

test('rounds: implementation reviews are counted separately', () => {
  const r = reviewRounds(load(), 'CMP-WORKER', NOW);
  assert.equal(r.implementation, 1);
});

test('rounds: duplicate rows for the same revision do not inflate the count', () => {
  const s = load();
  const dup = { ...s, reviews: [...s.reviews, ...s.reviews.filter((x) => x.component === 'CMP-WORKER' && x.kind === 'review')] };
  assert.equal(reviewRounds(dup, 'CMP-WORKER', NOW).design, 2);
});

test('rounds: a review with no revision makes the count partial, not bigger', () => {
  const r = reviewRounds(load(), 'CMP-STORE', NOW);
  assert.equal(r.design, 1);
  assert.equal(r.partial, true);
});

test('rounds and findings are unknown (null) when the review feed is missing', () => {
  const s = load();
  const noFeed = { ...s, sources: s.sources.filter((x) => x.id !== 'demo-reviews') };
  assert.equal(reviewRounds(noFeed, 'CMP-WORKER', NOW).design, null);
  assert.equal(openFindings(noFeed, 'CMP-WORKER', NOW).counts, null);
});

test('open findings by severity skip closed dispositions', () => {
  const f = openFindings(load(), 'CMP-WORKER', NOW);
  assert.deepEqual(f.counts, { critical: 0, high: 1, medium: 0, low: 1, unknown: 0 });
});

// ---------------------------------------------------------- lifecycle ------

test('lifecycle stage comes from evidence only and gaps are reported, not filled', () => {
  const s = load();
  const byId = Object.fromEntries(s.components.map((c) => [c.id, c]));
  assert.equal(lifecycle(byId['CMP-GATEWAY'], NOW).stage, 'verified');
  assert.equal(lifecycle(byId['CMP-STORE'], NOW).stage, 'deployed');
  assert.equal(lifecycle(byId['CMP-AUDIT'], NOW).stage, null);
  const webui = lifecycle(byId['CMP-WEBUI'], NOW);
  assert.equal(webui.stage, 'merged');
  assert.deepEqual(webui.gaps, ['built']);
});

test('component summary ties cards, branches, docs and blockers together', () => {
  const s = load();
  const c = s.components.find((x) => x.id === 'CMP-WORKER');
  const sum = componentSummary(s, c, NOW);
  assert.ok(sum.cards.some((k) => k.id === 'card-42'));
  assert.ok(sum.branches.some((b) => b.branch.name === 'feat/worker-retry'));
  assert.equal(sum.docs[0].id, 'DOC-WORKER-RETRY');
  assert.ok(sum.blockers.some((b) => b.kind === 'request'));
  assert.equal(sum.tests.status, 'fail');
});

// ------------------------------------------------------------- feeds -------

test('stale feeds are flagged; failed feeds read as error; absent topics read as missing', () => {
  const s = load(1);
  assert.equal(feedState(s, 'repos', NOW).state, 'stale');
  assert.equal(feedState(load(2), 'repos', NOW).state, 'ok');
  assert.equal(feedState(s, 'deploys', NOW).state, 'error');
  assert.equal(feedState(s, 'nothing-covers-this', NOW).state, 'missing');
});

test('a source with no fetch time is never treated as fresh', () => {
  const s = validateSnapshot(minimal({ sources: [{ id: 'x', status: 'ok', covers: ['repos'] }] })).snapshot;
  assert.equal(feedState(s, 'repos', NOW).state, 'stale');
});

// --------------------------------------------------------- governance ------

test('governance flags drift, missing copies, pins, amendments and supersession', () => {
  const rows = Object.fromEntries(governanceRows(load(), NOW).map((d) => [d.id, d]));
  assert.ok(rows['DOC-POLICY'].flags.includes('drifted'));
  assert.ok(rows['DOC-POLICY'].flags.includes('pin behind'));
  assert.ok(rows['DOC-API'].flags.includes('missing'));
  assert.ok(rows['DOC-API'].flags.includes('pending amendment'));
  assert.ok(rows['DOC-RUNBOOK-OLD'].flags.includes('superseded'));
});

test('governance never infers ratification', () => {
  const rows = Object.fromEntries(governanceRows(load(), NOW).map((d) => [d.id, d]));
  assert.equal(rows['DOC-STYLE'].approval.status, 'unknown');
  assert.ok(rows['DOC-STYLE'].flags.includes('approval unknown'));
  const bare = validateSnapshot(minimal({ governance: { documents: [{ id: 'D', copies: [] }] } })).snapshot;
  assert.equal(bare.governance.documents[0].approval.status, 'unknown');
});

test('copies never verified, or verified too long ago, are unverified', () => {
  const doc = governanceRows(load(), NOW).find((d) => d.id === 'DOC-STYLE');
  assert.ok(doc.copies[0].flags.includes('unverified'));
  const ptr = pointerRows(load(), NOW).find((p) => p.repo === 'orchard-cli');
  assert.ok(ptr.flags.includes('missing pointer') && ptr.flags.includes('unverified'));
});

// ------------------------------------------------------------ branches -----

test('branch classes: local-only, remote-only, unmerged, merged leftover', () => {
  assert.equal(classifyBranch({ local: true, remote: false }), 'local-only');
  assert.equal(classifyBranch({ local: false, remote: true }), 'remote-only');
  assert.equal(classifyBranch({ local: true, remote: true }), 'unmerged');
  assert.equal(classifyBranch({ local: null, remote: true }), 'unmerged');
  assert.equal(classifyBranch({ local: true, remote: true, merged: true }), 'merged-leftover');
  const core = repoRows(load(), NOW).find((r) => r.id === 'orchard-core');
  assert.deepEqual(core.counts, { 'local-only': 1, 'remote-only': 1, unmerged: 1, 'merged-leftover': 1 });
});

test('stale work lists idle components and old unmerged branches', () => {
  const st = staleWork(load(), NOW);
  assert.ok(st.some((x) => x.id === 'orchard-core:exp/queue-sharding'));
  assert.ok(st.some((x) => x.id === 'CMP-AUDIT')); // no activity at all
  assert.ok(!st.some((x) => x.id === 'orchard-core:fix/queue-timeout')); // merged leftover is not "stale work"
});

test('changes since last visit include the resolution and the merge', () => {
  const ch = changesSince(load(2), new Date(NOW - 2 * 3600000).toISOString(), NOW);
  const kinds = ch.items.map((i) => i.kind);
  assert.ok(kinds.includes('request resolved'));
  assert.ok(kinds.includes('merged'));
  assert.equal(changesSince(load(2), null, NOW).first_visit, true);
});

// ------------------------------------------------------------- map ---------

test('decision links through the map to its component, doc and branch', () => {
  const s = load();
  const dec = waitingOnMe(s, NOW).mine.find((r) => r.card_id === 'card-42');
  const impact = decisionImpact(s, dec);
  assert.deepEqual(impact.direct, ['CMP-WORKER']);
  assert.ok(impact.downstream.includes('CMP-STORE'));
  const comp = s.components.find((c) => c.id === impact.direct[0]);
  assert.ok(comp.docs.some((d) => d.id === dec.doc));
  const sum = componentSummary(s, comp, NOW);
  assert.ok(sum.branches.some(({ repo, branch }) => `${repo.id}:${branch.name}` === dec.branch));
});

test('trace follows directed edges; upstream and downstream differ', () => {
  const s = load();
  const down = trace(s, 'CMP-QUEUE', 'downstream');
  const up = trace(s, 'CMP-QUEUE', 'upstream');
  assert.ok(down.includes('CMP-WORKER') && down.includes('CMP-INDEX'));
  assert.ok(up.includes('CMP-GATEWAY') && up.includes('CMP-WEBUI'));
  assert.ok(!up.includes('CMP-WORKER'));
  assert.deepEqual(trace(s, 'CMP-QUEUE', 'downstream', ['data']), []);
});

test('work edges come from depends_on and stay distinct from runtime edges', () => {
  const e = allEdges(load());
  assert.ok(e.some((x) => x.kind === 'work' && x.from === 'CMP-POLICY' && x.to === 'CMP-WORKER'));
  assert.ok(e.some((x) => x.kind === 'runtime' && x.from === 'CMP-POLICY' && x.to === 'CMP-WORKER'));
  assert.ok(e.some((x) => x.planned && x.from === 'CMP-SCHED'));
});

test('collapsing a group folds its edges onto the group without self-loops', () => {
  const s = load();
  const open = layout(s);
  const shut = layout(s, { collapsed: new Set(['data']) });
  assert.ok(open.nodes.some((n) => n.id === 'CMP-STORE'));
  assert.ok(!shut.nodes.some((n) => n.id === 'CMP-STORE'));
  assert.ok(shut.edges.some((e) => e.to === 'data'));
  assert.ok(!shut.edges.some((e) => e.from === e.to));
  for (const n of open.nodes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y));
});

test('fit, zoom and semantic levels stay in bounds', () => {
  const v = fitView({ width: 2000, height: 1000 }, { width: 400, height: 300 });
  assert.ok(v.k > 0 && v.k <= 2);
  assert.equal(zoomAt({ k: 3.9, x: 0, y: 0 }, 2, 0, 0).k, 4);
  assert.equal(zoomLevel(0.3), 'system');
  assert.equal(zoomLevel(0.6), 'subsystem');
  assert.equal(zoomLevel(1.2), 'component');
  assert.deepEqual(searchComponents(load(), 'retry'), ['CMP-WORKER']);
});

// ------------------------------------------------------------ links --------

test('deep links round-trip and never carry free text', () => {
  const h = buildDashHash({ tab: 'architecture', component: 'CMP-WORKER', stage: 'built', view: { k: 1.25, x: 10, y: -4 } });
  const p = parseDashHash(h);
  assert.equal(p.tab, 'architecture');
  assert.equal(p.component, 'CMP-WORKER');
  assert.deepEqual(p.view, { k: 1.25, x: 10, y: -4 });
  assert.equal(buildDashHash({ component: 'has spaces and secrets' }).includes('secrets'), false);
  const bad = parseDashHash('#dash=../../etc&c=<script>&stage=hacked&z=99,0,0');
  assert.equal(bad.tab, 'overview');
  assert.equal(bad.component, null);
  assert.equal(bad.stage, 'any');
  assert.equal(bad.view, null);
  assert.equal(parseDashHash('#something-else'), null);
});

test('seen markers are hashed ids, not readable text', () => {
  assert.match(hashId('DEC-101'), /^[0-9a-z]+$/);
  assert.notEqual(hashId('DEC-101'), 'DEC-101');
});

// ----------------------------------------------------------- adapters ------

test('CSV parser handles quotes, commas and newlines inside fields', () => {
  const rows = parseCsv('a,b\n"x, y","line1\nline2"\n"he said ""hi""",3\r\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'line1\nline2'], ['he said "hi"', '3']]);
});

test('drift report parses conditions with spaced values and the exit line', () => {
  const r = parseDriftReport([
    '=== drift-check report ===',
    'DRIFT doc=repo-a:SPEC.md copy=repo-b:docs/SPEC.md reason=accepted-gap fingerprint mismatch',
    'MISSING_COPY doc=repo-a:SPEC.md copy=repo-c:SPEC.md',
    'exit: 1 (DRIFT)',
    '===========================',
  ].join('\n'));
  assert.equal(r.exit, 1);
  assert.equal(r.conditions[0].reason, 'accepted-gap fingerprint mismatch');
  assert.equal(r.conditions[1].copy, 'repo-c:SPEC.md');
  const clean = parseDriftReport('=== drift-check report ===\nno conditions detected\nexit: 0 (CLEAN)\n');
  assert.equal(clean.clean, true);
  assert.equal(clean.conditions.length, 0);
});

test('drift report applied to documents marks copies, and a config error verifies nothing', () => {
  const docs = [{ id: 'D', copies: [{ repo: 'repo-b', path: 'docs/SPEC.md' }, { repo: 'repo-c', path: 'SPEC.md' }] }];
  const rep = parseDriftReport('DRIFT doc=a copy=repo-b:docs/SPEC.md\nexit: 1 (DRIFT)');
  const out = applyDriftReport(docs, rep, '2026-12-17T00:00:00Z');
  assert.equal(out[0].copies[0].condition, 'DRIFT');
  assert.equal(out[0].copies[1].condition, null);
  assert.equal(out[0].copies[1].last_verified, '2026-12-17T00:00:00Z');
  const cfg = applyDriftReport(docs, parseDriftReport('exit: 9 (CONFIG_ERROR)'), '2026-12-17T00:00:00Z');
  assert.equal(cfg[0].copies[0].last_verified, undefined);
});

test('review log rows: placeholder, retry, owner and job rows never become rounds', () => {
  const csv = [
    'Date,Task ID,Packet,Commit,Subject,Seat,Verdict,Design round',
    '12/1/2026 10:00:00,t1,feat-x-design-aaaaaa,,Design review DSN-1,GPT,Sent,',
    '12/1/2026 11:00:00,t1,feat-x-design-aaaaaa,,Design review DSN-1,GPT,Approve,',
    '12/1/2026 11:05:00,t2,feat-x-design-aaaaaa,,Design review DSN-1,Gemini,Findings,',
    '12/1/2026 12:00:00,t3,feat-x-design-aaaaaa,,Design review DSN-1,GPT,Approve,',
    '12/1/2026 12:30:00,t4,feat-x-design-aaaaaa,,owner note,Owner,Accepted,',
    '12/1/2026 13:00:00,t5,feat-x-design-bbbbbb,,Design review DSN-1 v2,GPT,Approve,',
    '12/2/2026 09:00:00,t6,feat-x-impl-cccccc,abc1234,Implementation review,GPT,Approve,',
    '12/2/2026 09:30:00,t7,feat-x-impl-cccccc,abc1234,Job run,Job,Done,',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { componentFor: () => 'CMP-X' });
  assert.deepEqual(rows.map((r) => r.kind), ['pending', 'review', 'review', 'retry', 'owner', 'review', 'review', 'job']);
  const snap = validateSnapshot(minimal({
    sources: [{ id: 'review-log', status: 'ok', covers: ['reviews'], fetched_at: new Date(NOW).toISOString() }],
    components: [{ id: 'CMP-X' }],
    reviews: rows,
  })).snapshot;
  const rounds = reviewRounds(snap, 'CMP-X', NOW);
  assert.equal(rounds.design, 2); // aaaaaa (GPT+Gemini) and bbbbbb
  assert.equal(rounds.implementation, 1);
});

test('status lines: newest row per line wins; cleared waits resolve', () => {
  const csv = [
    'Timestamp (PT),Line,Owner chat,Waiting on Sam',
    '12/10/2026 09:00:00,line-a,chat A,Pick option 1 or 2',
    '12/11/2026 09:00:00,line-a,chat A,',
    '12/12/2026 09:00:00,line-b,chat B,Approve the merge?',
    '12/12/2026 08:00:00,line-c,chat C,',
  ].join('\n');
  const reqs = requestsFromStatusLines(csvObjects(csv), { owner: 'me' });
  const a = reqs.find((r) => r.id === 'line:line-a');
  const b = reqs.find((r) => r.id === 'line:line-b');
  assert.equal(a.status, 'resolved');
  assert.equal(a.resolved_at, toIso('12/11/2026 09:00:00'));
  assert.equal(b.status, 'open');
  assert.equal(b.assignee, 'me');
  assert.ok(!reqs.some((r) => r.id === 'line:line-c'));
});

test('live board: only escalations and the owner tag become requests', () => {
  const reqs = requestsFromBoard([
    { id: 'k1', title: 'Escalated thing', badge: { kind: 'escalation', id: 'e1', reason: 'Approve tool use?', status: 'unresolved' } },
    { id: 'k2', title: 'Tagged', tags: ['needs-me'] },
    { id: 'k3', title: 'Urgent sounding title about Sam', tags: [] },
    { id: 'k4', title: 'Denied', badge: { kind: 'escalation', id: 'e2', status: 'denied' } },
  ]);
  assert.deepEqual(reqs.map((r) => r.card_id), ['k1', 'k2']);
  assert.equal(reqs[0].question, 'Approve tool use?');
});

test('git refs classify local, remote and merged branches', () => {
  const b = branchesFromGit({
    refs: [
      'refs/heads/main|2026-12-10T00:00:00Z', 'refs/remotes/origin/main|2026-12-10T00:00:00Z',
      'refs/heads/local-only|2026-12-01T00:00:00Z',
      'refs/remotes/origin/remote-only|2026-11-01T00:00:00Z',
      'refs/heads/done|2026-10-01T00:00:00Z', 'refs/remotes/origin/done|2026-10-01T00:00:00Z',
      'refs/remotes/origin/HEAD|2026-12-10T00:00:00Z',
    ].join('\n'),
    merged: ['* main', '  done', '  remotes/origin/done'],
  });
  const cls = Object.fromEntries(b.map((x) => [x.name, classifyBranch(x)]));
  assert.equal(cls['local-only'], 'local-only');
  assert.equal(cls['remote-only'], 'remote-only');
  assert.equal(cls.done, 'merged-leftover');
  assert.ok(!('HEAD' in cls));
});

// ------------------------------------------------------ board regressions --

test('the four board views still restore from a stored preference', () => {
  for (const v of BOARD_VIEWS) assert.equal(restoreView(JSON.stringify(v)), v);
  assert.equal(restoreView(JSON.stringify('dashboard')), 'dashboard');
  assert.equal(restoreView(JSON.stringify('removed-view')), 'board');
  assert.equal(restoreView('not json'), 'board');
  assert.equal(restoreView(null), 'board');
});

test('header still offers Board, Calendar, Timeline and Matrix, and the board views still render', () => {
  const app = readFileSync(new URL('../App.jsx', import.meta.url), 'utf8');
  for (const v of BOARD_VIEWS) {
    assert.ok(app.includes(`{ id: '${v}'`), `tab ${v} missing`);
    assert.ok(app.includes(`view === '${v}' &&`), `render branch ${v} missing`);
  }
  assert.ok(VIEW_IDS.includes('dashboard'));
  // The storage modes the app offers are untouched by the dashboard.
  for (const marker of ['mcpActive', 'syncEnabled', 'K_VIEW']) assert.ok(app.includes(marker));
});

test('dashboard modules hold no network or storage writes of their own', () => {
  for (const f of ['dash-schema.js', 'dash-derive.js', 'dash-graph.js', 'dash-links.js', 'dash-adapters.js', 'dash-demo.js']) {
    const src = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    assert.ok(!/\bfetch\(|XMLHttpRequest|WebSocket|localStorage|sessionStorage|navigator\.sendBeacon/.test(src), `${f} reaches out`);
  }
});

test('adapters: sheet timestamps read as Pacific time, with daylight time; spaced headers match', () => {
  assert.equal(toIso('2026-12-13 08:16 PT'), '2026-12-13T16:16:00.000Z');
  assert.equal(toIso('2026-12-12 21:45'), '2026-12-13T05:45:00.000Z');
  assert.equal(toIso('2026-07-04 09:00 PT'), '2026-07-04T16:00:00.000Z');
  assert.equal(toIso('2026-12-17T10:00:00Z'), '2026-12-17T10:00:00.000Z');
  assert.equal(toIso('not a date'), null);
  const rows = csvObjects('Timestamp (PT),Line,Owner chat,Repo / worktree / branch,Waiting on Sam\n2026-12-15 10:00,L1,chat-a,repo:feat/x,Pick A or B\n');
  const r = requestsFromStatusLines(rows, { componentFor: (line, where) => (where === 'repo:feat/x' ? 'CMP-X' : null) });
  assert.deepEqual(r[0].affects, ['CMP-X']);
  assert.equal(r[0].created_at, '2026-12-15T18:00:00.000Z');
});

test('adapters: a status cell that says "Nothing until ..." is not an ask, and clears an earlier one', () => {
  const rows = csvObjects('Timestamp (PT),Line,Waiting on Sam\n2026-12-13 19:45,L2,Decide 1-8\n2026-12-13 20:35,L2,Nothing until Neon replies.\n2026-12-13 20:00,L3,None until the fix lands\n');
  const r = requestsFromStatusLines(rows);
  assert.equal(r.length, 1);
  assert.equal(r[0].status, 'resolved');
  assert.equal(r[0].question, 'Decide 1-8');
});

test('adapters: real review-log shapes (commit with notes, queued/running verdicts) count correctly', () => {
  const csv = [
    'Date,Packet,Commit,Seat,Verdict,Round',
    '2026-12-15 19:21 PT,pkt-r1,5db9fc4 (diff f750176..5db9fc4 part 1),Gemini,No verdict line (0 critical),1',
    '2026-12-15 19:22 PT,pkt-r1-tests,5db9fc4 (diff f750176..5db9fc4 part 2),Gemini,No verdict line,1',
    '2026-12-15 19:43 PT,pkt-r1,5db9fc4,GPT,Sent (no watcher heartbeat at send),1',
    '2026-12-15 19:44 PT,pkt-r1,5db9fc4,Gemini,Queued (runner idle),1',
    '2026-12-15 22:01 PT,pkt-r3,c3687c3,GPT,Running (started 06:01Z),3',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { componentFor: () => 'CMP-B' });
  assert.deepEqual(rows.map((r) => r.kind), ['review', 'review', 'pending', 'pending', 'pending']);
  assert.equal(rows[0].revision, '5db9fc4');
  const snap = validateSnapshot({ ...minimal(), sources: [{ id: 'review-log', covers: ['reviews'], status: 'ok', mode: 'live', fetched_at: '2026-12-16T00:00:00Z' }], components: [{ id: 'CMP-B' }], reviews: rows }).snapshot;
  assert.equal(reviewRounds(snap, 'CMP-B', Date.parse('2026-12-16T01:00:00Z')).implementation, 1, 'two packets on one commit are one round; pending rows do not count');
});

test('sources: a fetch time ahead of the clock is flagged, never a negative age', () => {
  const snap = validateSnapshot(minimal({ sources: [{ id: 'a', covers: ['requests'], status: 'ok', mode: 'live', fetched_at: new Date(NOW + 2 * 3600000).toISOString() }] })).snapshot;
  const [h] = sourceHealth(snap, NOW);
  assert.equal(h.age_hours, 0);
  assert.equal(h.clock_skew, true);
});

// ---- snapshot builder (scripts/dashboard/build-snapshot.mjs) ----
import { buildSnapshot, redactPath } from '../../scripts/dashboard/build-snapshot.mjs';
import { mkdtempSync, writeFileSync as writeTmp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('builder: home-directory names are redacted from paths', () => {
  assert.equal(redactPath('C:\\Users\\someone\\code\\x'), 'C:\\Users\\<USER>\\code\\x');
  assert.equal(redactPath('/home/someone/code/x'), '/home/<USER>/code/x');
  assert.equal(redactPath('/Users/someone/x'), '/Users/<USER>/x');
  assert.equal(redactPath('D:\\work\\x'), 'D:\\work\\x');
});

test('builder: files become a valid snapshot; a broken feed is an error source, not a crash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dash-build-'));
  writeTmp(join(dir, 'drift.txt'), '=== drift-check report ===\nDRIFT copy=r2:docs/P.md canonical=r1:P.md\nexit: 1 (DRIFT)\n');
  writeTmp(join(dir, 'reviews.csv'), 'Date,Task ID,Packet,Seat,Verdict,Commit\n12/10/2026,T1,cmp-a-impl,GPT,Approve,abc123\n12/10/2026,T1,cmp-a-impl,Gemini,Approve,abc123\n12/11/2026,T1,cmp-a-impl,GPT,Approve,abc123\n');
  const config = {
    title: 'Test', owner: { id: 'me' },
    components: [{ id: 'CMP-A', name: 'A' }],
    component_match: [{ component: 'CMP-A', packet: '^cmp-a' }],
    governance: { documents: [{ id: 'DOC-P', canonical: { repo: 'r1', path: 'P.md' }, copies: [{ repo: 'r2', path: 'docs/P.md', required: true }] }] },
    inputs: { drift_report: { path: 'drift.txt' }, review_log: { path: 'reviews.csv' }, status_lines: { path: 'missing.csv' } },
  };
  const snap = buildSnapshot(config, { base: dir, now: '2026-12-17T00:00:00Z', useGit: false });
  const v = validateSnapshot(snap);
  assert.equal(v.ok, true, v.errors.join(';'));
  assert.equal(snap.governance.documents[0].copies[0].condition, 'DRIFT');
  const rounds = reviewRounds(v.snapshot, 'CMP-A', Date.parse('2026-12-17T01:00:00Z'));
  assert.equal(rounds.implementation, 1, 'two seats on one commit = one round');
  assert.ok(rounds.excluded.some((x) => x.reason === 'retry'), 'a repeat GPT row is a retry');
  const lines = snap.sources.find((s) => s.id === 'status-lines');
  assert.equal(lines.status, 'error');
  assert.equal(snap.sources.find((s) => s.id === 'review-log').status, 'ok');
});

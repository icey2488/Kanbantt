// Dashboard data layer: snapshot contract, derivations, map, links, adapters,
// builder, and board regressions. Runs on the synthetic demo plus small inline
// cases. Every name, seat, hash and status text below is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  parseSnapshotText, validateSnapshot, migrateSnapshot, MAX_SNAPSHOT_BYTES, SNAPSHOT_KIND, groupCycles, isIsoDateTime,
  normalizeThread,
} from './dash-schema.js';
import {
  waitingOnMe, dedupeRequests, reviewRounds, lifecycle, openFindings, feedState, governanceRows,
  pointerRows, classifyBranch, repoRows, staleWork, changesSince, componentSummary, scoreRequest, sourceHealth,
  groupAncestors, driftReportLabel,
} from './dash-derive.js';
import { layout, trace, decisionImpact, allEdges, fitView, zoomAt, zoomLevel, searchComponents } from './dash-graph.js';
import { parseDashHash, buildDashHash, clearDashHash, safeHref } from './dash-links.js';
import { redactText, sanitizeError } from './dash-redact.js';
import { demoSnapshot } from './dash-demo.js';
import {
  parseCsv, csvObjects, parseDriftReport, applyDriftReport, reviewRowsFromLog, findingRowsFromLog, requestsFromStatusLines,
  requestsFromBoard, branchesFromGit, toIso, classifyVerdict, normalizeRevision, artifactOf, isDriftTime,
} from './dash-adapters.js';
import { VIEW_IDS, BOARD_VIEWS, restoreView } from './views.js';
import { applyLiveOverlay, uniqueIds } from './dash-overlay.js';
import { edgeKindsFor } from './dash-graph.js';

const NOW = Date.parse('2026-12-17T18:00:00Z');
const load = (rev = 1) => {
  const r = validateSnapshot(demoSnapshot(rev, NOW));
  assert.equal(r.ok, true, r.errors.join('; '));
  return r.snapshot;
};
const minimal = (extra = {}) => ({ kind: SNAPSHOT_KIND, schema_version: '1.0', generated_at: new Date(NOW).toISOString(), data_class: 'synthetic', ...extra });
const reviewFeed = (at = NOW) => [{ id: 'review-log', status: 'ok', mode: 'synthetic', covers: ['reviews'], fetched_at: new Date(at).toISOString() }];

// ------------------------------------------------------------ contract -----

test('demo snapshot validates and is labeled synthetic end to end', () => {
  const s = load();
  assert.equal(s.kind, 'kanbantt-dashboard-snapshot');
  assert.equal(s.data_class, 'synthetic');
  assert.ok(s.sources.every((x) => x.mode === 'synthetic'));
});

test('unknown fields survive validation untouched', () => {
  const r = validateSnapshot(minimal({ future_field: { a: 1 }, components: [{ id: 'X', extra: 'keep' }] }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.snapshot.future_field, { a: 1 });
  assert.equal(r.snapshot.components[0].extra, 'keep');
});

test('a newer major schema refuses the whole load, visibly; a newer minor loads with a warning', () => {
  const r = validateSnapshot(minimal({ schema_version: '2.0', components: [{ id: 'A' }] }));
  assert.equal(r.ok, false);
  assert.equal(r.snapshot, null);
  assert.match(r.errors[0], /newer than this dashboard supports/);
  const minor = validateSnapshot(minimal({ schema_version: '1.3' }));
  assert.equal(minor.ok, true);
  assert.ok(minor.warnings.some((w) => /1\.3 is newer than this reader/.test(w)));
});

test('schema_version must be a "MAJOR.MINOR" string and data_class is required', () => {
  assert.equal(validateSnapshot(minimal({ schema_version: 1 })).ok, false);
  assert.equal(validateSnapshot(minimal({ schema_version: '1' })).ok, false);
  const noClass = minimal();
  delete noClass.data_class;
  const r = validateSnapshot(noClass);
  assert.equal(r.ok, false);
  assert.ok(r.error_codes.includes('bad-data-class'));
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

test('duplicate ids refuse the document in every list that carries ids', () => {
  const cases = {
    source: { sources: [{ id: 's' }, { id: 's' }] },
    request: { requests: [{ id: 'r' }, { id: 'r' }] },
    card: { cards: [{ id: 'k' }, { id: 'k' }] },
    finding: { findings: [{ id: 'f' }, { id: 'f' }] },
    review: { reviews: [{ id: 'v' }, { id: 'v' }] },
    document: { governance: { documents: [{ id: 'd' }, { id: 'd' }] } },
    branch: { repos: [{ id: 'r', branches: [{ name: 'b' }, { name: 'b' }] }] },
  };
  for (const [label, extra] of Object.entries(cases)) {
    const r = validateSnapshot(minimal(extra));
    assert.equal(r.ok, false, label);
    assert.ok(r.error_codes.includes(`duplicate-id:${label}`), `${label}: ${r.error_codes}`);
  }
});

test('dangling references are warnings, kept, not stripped', () => {
  const r = validateSnapshot(minimal({ components: [{ id: 'A', depends_on: ['GHOST'] }] }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.snapshot.components[0].depends_on, ['GHOST']);
  assert.ok(r.warnings.some((w) => /unknown GHOST/.test(w)));
});

// --------------------------------------------- must-fix 1: group cycles -----

test('group parent cycles (self and longer) refuse the snapshot', () => {
  const self = validateSnapshot(minimal({ groups: [{ id: 'g1', parent: 'g1' }] }));
  assert.equal(self.ok, false);
  assert.match(self.errors.join(), /group parent cycle: g1 -> g1/);
  const loop = validateSnapshot(minimal({ groups: [{ id: 'a', parent: 'b' }, { id: 'b', parent: 'c' }, { id: 'c', parent: 'a' }, { id: 'ok' }] }));
  assert.equal(loop.ok, false);
  assert.equal(loop.error_codes.filter((c) => c === 'group-cycle').length, 1);
  assert.deepEqual(groupCycles([{ id: 'x', parent: 'y' }, { id: 'y' }]), []);
});

test('group traversals terminate on a cycle even without the validator', () => {
  const raw = {
    groups: [{ id: 'a', parent: 'b' }, { id: 'b', parent: 'a' }, { id: 's', parent: 's' }, { id: 'top' }],
    components: [{ id: 'C1', group: 'a', depends_on: [] }, { id: 'C2', group: 's', depends_on: [] }, { id: 'C3', group: 'top', depends_on: [] }],
    edges: [],
  };
  assert.deepEqual(groupAncestors(raw, 'a'), ['a', 'b']);
  assert.deepEqual(groupAncestors(raw, 's'), ['s']);
  const L = layout(raw);
  for (const id of ['C1', 'C2', 'C3', 'a', 'b', 's']) assert.ok(L.nodes.some((n) => n.id === id), `${id} is drawn`);
  const folded = layout(raw, { collapsed: new Set(['a']) });
  assert.ok(!folded.nodes.some((n) => n.id === 'C1'));
});

test('fields the views consume are type-checked: a numeric diff is dropped, not split', () => {
  const r = validateSnapshot(minimal({
    title: { not: 'text' },
    components: [{ id: 'A', name: 42, owner: ['x'], next_milestone: { label: { x: 1 }, due: 'soon' }, tests: { status: 7, failed: 'two' } }],
    requests: [{ id: 'R', question: { q: 1 }, options: ['ok', 3], assignee: 'me' }],
    governance: { documents: [{ id: 'D', copies: [{ repo: 'r', path: 'p', diff: 12345 }, { repo: 'r', path: 'q', diff: '-a\n+b' }] }] },
    repos: [{ id: 'R1', latest: { sha: 1, subject: {} }, branches: [{ name: 'b', ahead: '3' }] }],
  }));
  assert.equal(r.ok, true, r.errors.join());
  const s = r.snapshot;
  assert.equal(s.title, null);
  assert.equal(s.components[0].name, '42');
  assert.equal(s.components[0].owner, null);
  assert.equal(s.components[0].next_milestone.label, null);
  assert.equal(s.components[0].next_milestone.due, null);
  assert.equal(s.components[0].tests.failed, null);
  assert.equal(s.requests[0].question, null);
  assert.deepEqual(s.requests[0].options, ['ok']);
  const [bad, good] = s.governance.documents[0].copies;
  assert.equal(bad.diff, null);
  assert.equal(typeof good.diff, 'string');
  assert.equal(s.repos[0].latest.subject, null);
  assert.equal(s.repos[0].branches[0].ahead, null);
  assert.ok(r.warnings.some((w) => /diff is not text/.test(w)));
  for (const d of governanceRows(s, NOW)) for (const c of d.copies) if (c.diff != null) assert.equal(typeof c.diff.split, 'function');
});

// ----------------------------------------------------- waiting on me -------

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

// ------------------------------------------- must-fix 6: request dedupe -----

const req = (extra) => ({ kind: 'decision', affects: [], options: [], sources: [], assignee: 'me', status: 'open', ...extra });

test('dedupe: two cards with the same question are never merged; the open one stays', () => {
  const s = validateSnapshot(minimal({
    requests: [
      req({ id: 'A', card_id: 'card-1', question: 'Approve the release window for Friday?', created_at: '2026-12-10T00:00:00Z' }),
      req({ id: 'B', card_id: 'card-2', question: 'Approve the release window for Friday?', status: 'resolved', resolved_at: '2026-12-11T00:00:00Z' }),
    ],
  })).snapshot;
  const w = waitingOnMe(s, NOW);
  assert.deepEqual(w.mine.map((r) => r.id), ['A']);
  assert.equal(w.duplicatesMerged, 0);
});

// Review round 2, must-fix A1: question text is never an identity.
test('dedupe: identity-free requests never merge on question text, long or short', () => {
  for (const q of ['Approve?', 'Pick the retry policy for the worker pool']) {
    const out = dedupeRequests([
      req({ id: 'card', card_id: 'k1', question: q, created_at: '2026-12-10T00:00:00Z' }),
      req({ id: 'loose', question: q, status: 'resolved', resolved_at: '2026-12-11T00:00:00Z' }),
      req({ id: 'loose2', question: q, created_at: '2026-12-09T00:00:00Z' }),
    ]);
    assert.equal(out.length, 3, q);
    assert.equal(out.find((r) => r.id === 'card').status, 'open', `${q}: a resolved row without an identity closes nothing`);
  }
  // The round-2 reproduction: a resolved status-line row with no card id and
  // the same question as an open card hid the card.
  const s = validateSnapshot(minimal({
    requests: [
      req({ id: 'OPEN', card_id: 'card-7', question: 'Approve the release window for Friday?', created_at: '2026-12-10T00:00:00Z' }),
      req({ id: 'line:L1', question: 'Approve the release window for Friday?', status: 'resolved', resolved_at: '2026-12-12T00:00:00Z', sources: [{ source: 'status-lines', ref: 'L1' }] }),
    ],
  })).snapshot;
  assert.deepEqual(waitingOnMe(s, NOW).mine.map((r) => r.id), ['OPEN']);
});

test('dedupe: a shared source identity links rows; two card candidates are ambiguous and merge nothing', () => {
  const src = [{ source: 'status-lines', ref: 'L9' }];
  const linked = dedupeRequests([
    req({ id: 'card', card_id: 'k1', question: 'a', created_at: '2026-12-10T00:00:00Z', sources: src }),
    req({ id: 'line', question: 'b', status: 'resolved', resolved_at: '2026-12-11T00:00:00Z', sources: src }),
  ]);
  assert.equal(linked.length, 1);
  assert.equal(linked[0].status, 'resolved', 'the same source row resolved it');
  const ambiguous = dedupeRequests([
    req({ id: 'k1', card_id: 'k1', sources: src }),
    req({ id: 'k2', card_id: 'k2', sources: src }),
    req({ id: 'line', status: 'resolved', resolved_at: '2026-12-11T00:00:00Z', sources: src }),
  ]);
  assert.equal(ambiguous.length, 3);
  assert.equal(ambiguous.filter((r) => r.status === 'open').length, 2);
  const loose = dedupeRequests([
    req({ id: 'a', sources: [{ source: 's', ref: '1' }] }),
    req({ id: 'b', sources: [{ source: 's', ref: '1' }], status: 'resolved', resolved_at: '2026-12-11T00:00:00Z' }),
  ]);
  assert.equal(loose.length, 1, 'rows without a card id merge on a shared source');
});

test('dedupe: on equal timestamps the resolved copy wins', () => {
  const at = '2026-12-10T10:00:00Z';
  for (const order of [['open', 'resolved'], ['resolved', 'open']]) {
    const out = dedupeRequests(order.map((st, i) => req({ id: `x${i}`, card_id: 'k', question: 'q', status: st, created_at: at, ...(st === 'resolved' ? { resolved_at: at } : {}) })));
    assert.equal(out[0].status, 'resolved', order.join('>'));
  }
});

test('dedupe: a whitespace-only assignee is "ownership unclear", never dropped', () => {
  const s = validateSnapshot(minimal({ requests: [req({ id: 'W', assignee: '   ', question: 'Who owns the runbook?' })] })).snapshot;
  const w = waitingOnMe(s, NOW);
  assert.deepEqual(w.uncertain.map((r) => r.id), ['W']);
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
  assert.deepEqual(r.partial, { design: false, implementation: false });
});

test('rounds: implementation reviews are counted separately', () => {
  assert.equal(reviewRounds(load(), 'CMP-WORKER', NOW).implementation, 1);
});

test('rounds: duplicate rows for the same revision do not inflate the count', () => {
  const s = load();
  const dup = { ...s, reviews: [...s.reviews, ...s.reviews.filter((x) => x.component === 'CMP-WORKER' && x.kind === 'review')] };
  assert.equal(reviewRounds(dup, 'CMP-WORKER', NOW).design, 2);
});

test('rounds: a review with no revision makes that phase partial, not bigger', () => {
  const r = reviewRounds(load(), 'CMP-STORE', NOW);
  assert.equal(r.design, 1);
  assert.equal(r.partial.design, true);
  assert.equal(r.partial.implementation, false);
});

test('rounds and findings are unknown (null) when the review feed is missing', () => {
  const s = load();
  const noFeed = { ...s, sources: s.sources.filter((x) => x.id !== 'demo-reviews') };
  assert.equal(reviewRounds(noFeed, 'CMP-WORKER', NOW).design, null);
  assert.equal(openFindings(noFeed, 'CMP-WORKER', NOW).counts, null);
});

test('open findings by severity skip closed dispositions; suggestions get their own bucket', () => {
  const f = openFindings(load(), 'CMP-WORKER', NOW);
  assert.deepEqual(f.counts, { critical: 0, high: 1, medium: 0, low: 1, suggestion: 0, unknown: 0 });
  const s = validateSnapshot(minimal({
    sources: [{ id: 'f', status: 'ok', covers: ['findings'], fetched_at: new Date(NOW).toISOString() }],
    findings: [{ id: 'S1', component: 'A', severity: 'Suggestion', disposition: 'Pending' }],
  })).snapshot;
  assert.equal(openFindings(s, 'A', NOW).counts.suggestion, 1);
  assert.equal(openFindings(s, 'A', NOW).counts.unknown, 0);
});

// --------------------------------------------- must-fix 4: review rounds ----

test('verdict classes: only completed verdicts are reviews', () => {
  const cls = (v) => classifyVerdict(v);
  for (const v of ['Approve', 'Approve with required changes', 'Do not proceed', 'Proceed with fixes', 'Findings', 'Changes requested', 'No verdict line (0 critical)']) assert.equal(cls(v), 'review', v);
  for (const v of ['', 'Sent', 'Queued (synthetic)', 'Running (since 06:00)']) assert.equal(cls(v), 'pending', v);
  for (const v of ['Error: runner exited', 'Timeout after 30m', 'Timed out', 'Aborted']) assert.equal(cls(v), 'error', v);
  for (const v of ['Comment', 'Note to owner']) assert.equal(cls(v), 'comment', v);
  assert.equal(cls('Something new'), 'unclassified');
});

test('review log: comments, errors, timeouts and placeholders never count; unknown seats and phases mark the count partial', () => {
  const csv = [
    'Date,Packet,Commit,Subject,Seat,Verdict,Design round',
    '12/1/2026 10:00:00,alpha-design,,Design review,seat-A,Comment,1',
    '12/1/2026 10:05:00,alpha-design,,Design review,seat-B,Timeout after 30m,1',
    '12/1/2026 10:10:00,alpha-design,,Design review,seat-A,Sent,1',
    '12/1/2026 11:00:00,alpha-design,,Design review,seat-A,Approve,1',
    '12/2/2026 09:00:00,alpha-impl,1111111,Implementation review,seat-Z,Approve,',
    '12/2/2026 09:30:00,alpha-notes,,Notes,seat-B,Approve,',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A', 'seat-B'], componentFor: () => 'CMP-A' });
  assert.deepEqual(rows.map((r) => r.kind), ['comment', 'error', 'pending', 'review', 'unclassified', 'review']);
  assert.equal(rows[5].phase, 'unknown');
  const snap = validateSnapshot(minimal({ sources: reviewFeed(), components: [{ id: 'CMP-A' }], reviews: rows })).snapshot;
  const r = reviewRounds(snap, 'CMP-A', NOW);
  assert.equal(r.design, 1);
  assert.equal(r.implementation, 0);
  // seat-Z is unclassified (implementation) and the unknown-phase review marks both.
  assert.deepEqual(r.partial, { design: true, implementation: true });
  assert.ok(r.partial_reasons.implementation.includes('unclassified row'));
  assert.ok(r.partial_reasons.design.includes('review with unknown phase'));
});

test('review rounds are keyed by artifact plus normalized revision, not revision alone', () => {
  assert.equal(normalizeRevision('R1'), 'r1');
  assert.equal(normalizeRevision('v1'), 'r1');
  assert.equal(normalizeRevision('Round 1'), 'r1');
  assert.equal(normalizeRevision('ABCDEF1234567'), 'abcdef1234567', 'full commit identity is kept');
  assert.equal(artifactOf('widget-design-r2-a1b2c3'), 'widget-design');
  const csv = [
    'Date,Packet,Subject,Seat,Verdict,Design round',
    '12/1/2026 10:00:00,widget-design-r1,Design review,seat-A,Approve,R1',
    '12/1/2026 10:30:00,widget-design-r1,Design review,seat-B,Approve,1',
    '12/2/2026 10:00:00,gadget-design-r1,Design review,seat-A,Approve,R1',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A', 'seat-B'], componentFor: () => 'CMP-A' });
  const snap = validateSnapshot(minimal({ sources: reviewFeed(), components: [{ id: 'CMP-A' }], reviews: rows })).snapshot;
  const r = reviewRounds(snap, 'CMP-A', NOW);
  assert.equal(r.design, 2, 'two designs that both reuse R1 are two rounds');
  assert.equal(r.design_rounds.find((x) => x.artifact === 'widget-design').seats.length, 2, '"R1" and "1" are one revision');
});

test('undated reviews by the same seat are not reclassified as retries', () => {
  const csv = [
    'Date,Packet,Subject,Seat,Verdict',
    '12/1/2026 10:00:00,beta-design,Design review,seat-A,Approve',
    '12/1/2026 12:00:00,beta-design,Design review,seat-A,Findings',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A'], componentFor: () => 'CMP-B' });
  assert.deepEqual(rows.map((r) => r.kind), ['review', 'review']);
  assert.equal(new Set(rows.map((r) => r.id)).size, 2, 'row ids are unique');
  const snap = validateSnapshot(minimal({ sources: reviewFeed(), components: [{ id: 'CMP-B' }], reviews: rows })).snapshot;
  const r = reviewRounds(snap, 'CMP-B', NOW);
  assert.equal(r.excluded.filter((e) => e.reason === 'no revision recorded').length, 2);
  assert.equal(r.partial.design, true);
});

test('a fresh feed does not mask a stale one covering the same topic', () => {
  const s = validateSnapshot(minimal({
    sources: [
      { id: 'fresh', status: 'ok', covers: ['reviews'], fetched_at: new Date(NOW).toISOString() },
      { id: 'old', status: 'ok', covers: ['reviews'], fetched_at: new Date(NOW - 10 * 86400000).toISOString() },
    ],
    components: [{ id: 'A' }],
  })).snapshot;
  assert.equal(feedState(s, 'reviews', NOW).state, 'partial');
  assert.deepEqual(reviewRounds(s, 'A', NOW).partial, { design: true, implementation: true });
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
  assert.equal(rows['DOC-POLICY'].approval.status, 'ratified', 'the demo record is fully bound');
  const bare = validateSnapshot(minimal({ governance: { documents: [{ id: 'D', copies: [] }] } })).snapshot;
  assert.equal(bare.governance.documents[0].approval.status, 'unknown');
});

// ---------------------------------------- must-fix 8: ratification evidence -

test('ratified shows as ratified only when bound to document id, exact revision, date and evidence', () => {
  const doc = (approval) => validateSnapshot(minimal({ governance: { documents: [{ id: 'D', canonical: { repo: 'r', path: 'P.md', revision: '2222222' }, approval, copies: [] }] } }));
  const full = { status: 'ratified', document_id: 'D', revision: '2222222', at: '2026-12-01T00:00:00Z', evidence: 'record R-1' };
  assert.equal(doc(full).snapshot.governance.documents[0].approval.status, 'ratified');
  const cases = {
    'bare status': { status: 'ratified' },
    'other document': { ...full, document_id: 'OTHER' },
    'older revision': { ...full, revision: '1111111' },
    'no decision date': { ...full, at: undefined },
    'no evidence': { ...full, evidence: '' },
  };
  for (const [label, a] of Object.entries(cases)) {
    const r = doc(a);
    const ap = r.snapshot.governance.documents[0].approval;
    assert.equal(ap.status, 'unknown', label);
    assert.equal(ap.claimed, 'ratified', label);
    assert.ok(r.warnings.some((w) => /ratification is not bound/.test(w)), label);
    assert.ok(governanceRows(r.snapshot, NOW)[0].flags.includes('approval unknown'), label);
  }
  // A document with no canonical revision cannot be ratified at all.
  const noRev = validateSnapshot(minimal({ governance: { documents: [{ id: 'D', approval: full, copies: [] }] } }));
  assert.equal(noRev.snapshot.governance.documents[0].approval.status, 'unknown');
});

test('copies never verified, or verified too long ago, are unverified; pointer flags carry it', () => {
  const doc = governanceRows(load(), NOW).find((d) => d.id === 'DOC-STYLE');
  assert.ok(doc.copies[0].flags.includes('unverified'));
  const ptr = pointerRows(load(), NOW).find((p) => p.repo === 'orchard-cli');
  assert.ok(ptr.flags.includes('missing pointer') && ptr.flags.includes('unverified'));
  const current = validateSnapshot(minimal({ governance: { pointers: [{ repo: 'x', outcome: 'CURRENT', last_verified: '2026-11-01T00:00:00Z' }] } })).snapshot;
  assert.deepEqual(pointerRows(current, NOW)[0].flags, ['unverified'], 'a CURRENT pointer verified weeks ago is flagged');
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
  assert.ok(st.some((x) => x.id === 'CMP-AUDIT'));
  assert.ok(!st.some((x) => x.id === 'orchard-core:fix/queue-timeout'));
});

test('changes since last visit include the resolution and the merge', () => {
  const ch = changesSince(load(2), new Date(NOW - 2 * 3600000).toISOString(), NOW);
  const kinds = ch.items.map((i) => i.kind);
  assert.ok(kinds.includes('request resolved'));
  assert.ok(kinds.includes('merged'));
  assert.equal(changesSince(load(2), null, NOW).first_visit, true);
});

test('repos: absent PR data stays unknown (null); an empty list is a known "none open"', () => {
  const s = validateSnapshot(minimal({ repos: [{ id: 'a' }, { id: 'b', prs: [] }] })).snapshot;
  assert.equal(s.repos[0].prs, null);
  assert.deepEqual(s.repos[1].prs, []);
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

test('an unknown edge kind is kept as "unknown", never read as a runtime call', () => {
  const r = validateSnapshot(minimal({ components: [{ id: 'A' }, { id: 'B' }], edges: [{ from: 'A', to: 'B', kind: 'telemetry' }] }));
  assert.equal(r.snapshot.edges[0].kind, 'unknown');
  assert.ok(r.warnings.some((w) => /unknown kind telemetry/.test(w)));
  assert.deepEqual(trace(r.snapshot, 'A', 'downstream'), []);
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

test('deep links round-trip enums and the map view, and never carry free text', () => {
  const h = buildDashHash({ tab: 'architecture', component: 'CMP-WORKER', stage: 'built', view: { k: 1.25, x: 10, y: -4 } });
  const p = parseDashHash(h);
  assert.equal(p.tab, 'architecture');
  assert.equal(p.stage, 'built');
  assert.deepEqual(p.view, { k: 1.25, x: 10, y: -4 });
  assert.equal(buildDashHash({ component: 'has spaces and secrets' }, { share: true }).includes('secrets'), false);
  const bad = parseDashHash('#dash=../../etc&c=<script>&stage=hacked&z=99,0,0');
  assert.equal(bad.tab, 'overview');
  assert.equal(bad.component, null);
  assert.equal(bad.stage, 'any');
  assert.equal(bad.view, null);
  assert.equal(parseDashHash('#something-else'), null);
});

// ------------------------------------------------- must-fix 7: URL privacy --

test('imported component and group ids stay out of the URL unless the user shares a link', () => {
  const state = { tab: 'components', component: 'CMP-PRIVATE-NAME', group: 'secret-group', stage: 'built' };
  const auto = buildDashHash(state);
  assert.ok(!auto.includes('CMP-PRIVATE-NAME') && !auto.includes('secret-group'));
  assert.ok(!/[&#]c=/.test(auto) && !auto.includes('group='));
  const shared = parseDashHash(buildDashHash(state, { share: true }));
  assert.equal(shared.component, 'CMP-PRIVATE-NAME');
  assert.equal(shared.group, 'secret-group');
});

test('a map view with a non-finite coordinate is not written', () => {
  assert.ok(!buildDashHash({ tab: 'architecture', view: { k: 1, x: NaN, y: 0 } }).includes('z='));
  assert.ok(!buildDashHash({ tab: 'architecture', view: { k: 1, x: 0, y: Infinity } }).includes('z='));
});

test('outbound source links: https only, no credentials; everything else is plain text', () => {
  assert.equal(safeHref('https://example.invalid/board#card-1'), 'https://example.invalid/board#card-1');
  for (const u of ['http://example.invalid/x', 'javascript:alert(1)', 'https://user:pw@example.invalid/', 'https://token@example.invalid/', 'file:///etc/passwd', 'data:text/html,x', '//example.invalid', 42, null]) {
    assert.equal(safeHref(u), null, String(u));
  }
});

// ----------------------------------------------- must-fix 5: #dash= cleanup -

test('leaving the dashboard clears its fragment so the stored view restores on reload', () => {
  const calls = [];
  const hist = { state: { keep: 1 }, replaceState: (...a) => calls.push(a) };
  assert.equal(clearDashHash({ hash: '#dash=overview&stage=built', pathname: '/app/', search: '?b=1' }, hist), true);
  assert.deepEqual(calls[0], [{ keep: 1 }, '', '/app/?b=1']);
  // After the clear, the app's initial-view rule falls through to storage.
  assert.equal(parseDashHash(''), null);
  assert.equal(restoreView(JSON.stringify('calendar')), 'calendar');
  // A fragment that is not a dashboard link is left alone.
  assert.equal(clearDashHash({ hash: '#other', pathname: '/', search: '' }, hist), false);
  assert.equal(calls.length, 1);
});

// ------------------------------------------------- must-fix 2: redaction ----

test('home-directory names are redacted anywhere in a string, Windows and POSIX', () => {
  assert.equal(redactText('C:\\Users\\someone\\code\\x'), 'C:\\Users\\<USER>\\code\\x');
  assert.equal(redactText("ENOENT: no such file or directory, open 'C:\\Users\\someone\\exports\\a.csv'"), "ENOENT: no such file or directory, open 'C:\\Users\\<USER>\\exports\\a.csv'");
  assert.equal(redactText('failed at d:/users/someone/x and /home/other/y'), 'failed at d:/users/<USER>/x and /home/<USER>/y');
  assert.equal(redactText('open "/Users/someone/x" (cwd /home/b/c)'), 'open "/Users/<USER>/x" (cwd /home/<USER>/c)');
  assert.equal(redactText('file:///C:/Users/someone/x'), 'file:///C:/Users/<USER>/x');
  assert.equal(redactText('D:\\work\\x'), 'D:\\work\\x');
});

test('import errors never echo the file: a JSON syntax error is reported by position only', () => {
  const r = parseSnapshotText('{"title": "private-project-name", oops}');
  assert.equal(r.ok, false);
  assert.ok(!r.errors.join().includes('private-project-name'));
  assert.match(r.errors[0], /^not valid JSON/);
  assert.equal(sanitizeError(new Error('line one\nline two /home/someone/x')), 'line one');
  assert.ok(sanitizeError('x'.repeat(500)).length <= 200);
});

// ----------------------------------------------------------- adapters ------

test('CSV parser handles quotes, commas and newlines inside fields', () => {
  const rows = parseCsv('a,b\n"x, y","line1\nline2"\n"he said ""hi""",3\r\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'line1\nline2'], ['he said "hi"', '3']]);
});

// A representative checker export: header and trailer lines, a run time, two
// conditions on one copy, a missing copy, a covered clean copy, the exit line.
const DRIFT_REPORT = [
  '=== drift-check report ===',
  'at: 2026-12-17T08:00:00Z',
  'DRIFT doc=repo-a:SPEC.md copy=repo-b:docs/SPEC.md canonical=repo-a:SPEC.md reason=fingerprint mismatch after edit',
  'PIN_MISMATCH doc=repo-a:SPEC.md copy=repo-b:docs/SPEC.md pinned=1111111 canonical_rev=2222222',
  'MISSING_COPY doc=repo-a:SPEC.md copy=repo-c:SPEC.md',
  'CHECKED copy=repo-d:SPEC.md',
  'exit: 1 (DRIFT)',
  '===========================',
].join('\n');

test('drift report: one wire contract (exit, exit_name, at, conditions, covered)', () => {
  const r = parseDriftReport(DRIFT_REPORT);
  assert.equal(r.exit, 1);
  assert.equal(r.exit_name, 'DRIFT');
  assert.equal(r.at, '2026-12-17T08:00:00.000Z');
  assert.equal(r.conditions.length, 3);
  assert.equal(r.conditions[0].reason, 'fingerprint mismatch after edit');
  assert.equal(r.conditions[0].condition, 'DRIFT');
  assert.deepEqual(r.covered.sort(), ['repo-b:docs/SPEC.md', 'repo-c:SPEC.md', 'repo-d:SPEC.md']);
  assert.ok(!('condition' in r), 'the exit name is exit_name, not condition');
  const clean = parseDriftReport('=== drift-check report ===\nno conditions detected\nexit: 0 (CLEAN)\n');
  assert.equal(clean.clean, true);
  assert.equal(clean.conditions.length, 0);
  // The parsed report rides through the validator and the view's fields.
  const s = validateSnapshot(minimal({ governance: { drift_report: r } })).snapshot;
  assert.equal(s.governance.drift_report.exit_name, 'DRIFT');
  assert.equal(s.governance.drift_report.at, '2026-12-17T08:00:00.000Z');
});

test('drift report applied: only covered copies change, every condition is kept, clean covered copies clear', () => {
  const old = '2026-11-01T00:00:00Z';
  const docs = [{ id: 'D', copies: [
    { repo: 'repo-b', path: 'docs/SPEC.md' },
    { repo: 'repo-c', path: 'SPEC.md' },
    { repo: 'repo-d', path: 'SPEC.md', condition: 'DRIFT', present: false, last_verified: old },
    { repo: 'repo-e', path: 'SPEC.md', condition: 'STALENESS', last_verified: old },
  ] }];
  const [b, c, d, e] = applyDriftReport(docs, parseDriftReport(DRIFT_REPORT))[0].copies;
  assert.deepEqual(b.conditions, ['DRIFT', 'PIN_MISMATCH']);
  assert.equal(b.last_verified, '2026-12-17T08:00:00.000Z');
  assert.equal(c.present, false);
  assert.equal(d.condition, null, 'a covered clean copy clears its old condition');
  assert.equal('present' in d, false);
  assert.deepEqual(e, docs[0].copies[3], 'an uncovered copy is untouched');
  const flags = governanceRows(validateSnapshot(minimal({ governance: { documents: [{ id: 'D', copies: [b] }] } })).snapshot, Date.parse('2026-12-17T09:00:00Z'))[0].copies[0].flags;
  assert.ok(flags.includes('drifted') && flags.includes('pin behind'));
});

// Review round 2, must-fix A7: enrollment is never evidence.
test('drift report: a clean run with no per-copy result verifies nothing; config enrollment never does', () => {
  const docs = [{ id: 'D', copies: [{ repo: 'r', path: 'p', condition: 'DRIFT', last_verified: '2026-11-01T00:00:00Z', diff: '-a\n+b' }] }];
  const clean = parseDriftReport('at: 2026-12-17T08:00:00Z\nexit: 0 (CLEAN)');
  assert.deepEqual(applyDriftReport(docs, clean)[0].copies[0], docs[0].copies[0]);
  // The old opts.covers / enrolled list is ignored: no clearing, no date.
  assert.deepEqual(applyDriftReport(docs, clean, { covers: ['r:p'], enrolled: ['r:p'] })[0].copies[0], docs[0].copies[0]);
  // A checker-emitted CHECKED line does cover it, with the checker's time,
  // and a clean covered copy also drops its stale diff.
  const checked = applyDriftReport(docs, parseDriftReport('at: 2026-12-17T08:00:00Z\nCHECKED copy=r:p\nexit: 0 (CLEAN)'))[0].copies[0];
  assert.equal(checked.condition, null);
  assert.equal(checked.last_verified, '2026-12-17T08:00:00.000Z');
  assert.equal('diff' in checked, false);
  const flags = governanceRows(validateSnapshot(minimal({ governance: { documents: [{ id: 'D', copies: [{ ...checked, pinned_revision: 'a1', current_revision: 'a1' }] }] } })).snapshot, Date.parse('2026-12-17T09:00:00Z'))[0].copies[0].flags;
  assert.ok(!flags.includes('drifted'), 'no drifted badge from a stale diff');
});

test('drift report: exit must be an integer 0..255 and exit lines must agree, else a feed failure', () => {
  const docs = [{ id: 'D', copies: [{ repo: 'r', path: 'p' }] }];
  for (const text of ['CHECKED copy=r:p\nexit: -1 (CLEAN)', 'CHECKED copy=r:p\nexit: 1.5', 'CHECKED copy=r:p\nexit: 300 (X)', 'CHECKED copy=r:p\nexit: zero', 'CHECKED copy=r:p\nexit: 9 (CONFIG_ERROR)\nexit: 0 (CLEAN)', 'CHECKED copy=r:p\nexit: 0 (CLEAN)\nexit: 0 (DRIFT)']) {
    const rep = parseDriftReport(text);
    assert.equal(rep.exit, null, text);
    assert.throws(() => applyDriftReport(docs, rep), /unreadable|did not complete/, text);
  }
  assert.equal(parseDriftReport('exit: 0 (CLEAN)\nexit: 0 (CLEAN)').exit, 0, 'a repeated identical exit line is fine');
  assert.equal(parseDriftReport('exit: 0').exit, 0, 'the name is optional');
  // The reader applies the same range check to an imported report.
  const r = validateSnapshot(minimal({ governance: { drift_report: { exit: 4096, covered: ['a:b', 3], enrolled: 'x' } } }));
  assert.equal(r.snapshot.governance.drift_report.exit, null);
  assert.deepEqual(r.snapshot.governance.drift_report.covered, ['a:b']);
  assert.deepEqual(r.snapshot.governance.drift_report.enrolled, []);
  assert.ok(r.warnings.some((w) => /not an exit code/.test(w)));
});

// Review round 3 replaced the round-2 rule ("no run time leaves
// last_verified alone"): an undated run verifies nothing, and an earlier
// date is not carried over to make the copy look current.
test('drift report: no run time verifies nothing and carries no earlier date over (no clock substituted)', () => {
  const docs = [{ id: 'D', copies: [{ repo: 'r', path: 'p', last_verified: '2026-11-01T00:00:00Z' }] }];
  const out = applyDriftReport(docs, parseDriftReport('CHECKED copy=r:p\nexit: 0 (CLEAN)'))[0].copies[0];
  assert.equal(out.last_verified, null);
});

test('drift report: a checker failure (exit >= 9 or no exit) is a feed failure and changes no copy', () => {
  const docs = [{ id: 'D', copies: [{ repo: 'r', path: 'p' }] }];
  assert.throws(() => applyDriftReport(docs, parseDriftReport('DRIFT copy=r:p\nexit: 9 (CONFIG_ERROR)')), /did not complete/);
  assert.throws(() => applyDriftReport(docs, parseDriftReport('DRIFT copy=r:p\n')), /no exit line/);
  assert.equal(docs[0].copies[0].condition, undefined);
});

test('review log rows: placeholder, retry, owner and job rows never become rounds', () => {
  const csv = [
    'Date,Task ID,Packet,Commit,Subject,Seat,Verdict,Design round',
    '12/1/2026 10:00:00,t1,feat-x-design-aaaaaa,,Design review DSN-1,seat-A,Sent,',
    '12/1/2026 11:00:00,t1,feat-x-design-aaaaaa,,Design review DSN-1,seat-A,Approve,',
    '12/1/2026 11:05:00,t2,feat-x-design-aaaaaa,,Design review DSN-1,seat-B,Findings,',
    '12/1/2026 12:00:00,t3,feat-x-design-aaaaaa,,Design review DSN-1,seat-A,Approve,',
    '12/1/2026 12:30:00,t4,feat-x-design-aaaaaa,,owner note,Owner,Accepted,',
    '12/1/2026 13:00:00,t5,feat-x-design-bbbbbb,,Design review DSN-1 v2,seat-A,Approve,',
    '12/2/2026 09:00:00,t6,feat-x-impl-cccccc,abc1234,Implementation review,seat-A,Approve,',
    '12/2/2026 09:30:00,t7,feat-x-impl-cccccc,abc1234,Job run,Job,Done,',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A', 'seat-B'], componentFor: () => 'CMP-X' });
  assert.deepEqual(rows.map((r) => r.kind), ['pending', 'review', 'review', 'retry', 'owner', 'review', 'review', 'job']);
  const snap = validateSnapshot(minimal({ sources: reviewFeed(), components: [{ id: 'CMP-X' }], reviews: rows })).snapshot;
  const rounds = reviewRounds(snap, 'CMP-X', NOW);
  assert.equal(rounds.design, 2); // aaaaaa (seat-A + seat-B) and bbbbbb
  assert.equal(rounds.implementation, 1);
});

test('review log: commit cells with notes and pending verdicts count correctly', () => {
  const csv = [
    'Date,Packet,Commit,Seat,Verdict,Round',
    '2026-12-15 19:21 PT,pkt-r1,1a2b3c4 (part 1 of 2),seat-B,No verdict line (0 critical),1',
    '2026-12-15 19:22 PT,pkt-r1-tests,1a2b3c4 (part 2 of 2),seat-B,No verdict line,1',
    '2026-12-15 19:43 PT,pkt-r1,1a2b3c4,seat-A,Sent (awaiting runner),1',
    '2026-12-15 19:44 PT,pkt-r1,1a2b3c4,seat-B,Queued (synthetic),1',
    '2026-12-15 22:01 PT,pkt-r3,9f8e7d6,seat-A,Running (synthetic),3',
    '2026-12-15 22:30 PT,pkt-r4,not a hash,seat-A,Approve,4',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A', 'seat-B'], componentFor: () => 'CMP-B' });
  // A bare "No verdict line" with no finding counts is not evidence of a
  // completed review (review round 2); "(0 critical)" is.
  assert.deepEqual(rows.map((r) => r.kind), ['review', 'unclassified', 'pending', 'pending', 'pending', 'review']);
  assert.equal(rows[0].revision, '1a2b3c4');
  assert.equal(rows[5].revision, null, 'free text is not a commit identity');
  assert.equal(rows[5].phase, 'unknown');
  const snap = validateSnapshot(minimal({ sources: reviewFeed(Date.parse('2026-12-16T00:00:00Z')), components: [{ id: 'CMP-B' }], reviews: rows })).snapshot;
  const r = reviewRounds(snap, 'CMP-B', Date.parse('2026-12-16T01:00:00Z'));
  assert.equal(r.implementation, 1, 'two packets on one commit are one round; pending rows do not count');
  assert.equal(r.partial.implementation, true, 'the unknown-phase review marks the count partial');
});

test('status lines: newest row per line wins; cleared waits resolve', () => {
  const csv = [
    'Timestamp,Line,Requester,Waiting on owner',
    '12/10/2026 09:00:00,line-a,chat A,Pick option 1 or 2',
    '12/11/2026 09:00:00,line-a,chat A,',
    '12/12/2026 09:00:00,line-b,chat B,Approve the merge?',
    '12/12/2026 08:00:00,line-c,chat C,',
  ].join('\n');
  const reqs = requestsFromStatusLines(csvObjects(csv), { owner: 'me', includeText: true });
  const a = reqs.find((r) => r.id === 'line:line-a');
  const b = reqs.find((r) => r.id === 'line:line-b');
  assert.equal(a.status, 'resolved');
  assert.equal(a.resolved_at, toIso('12/11/2026 09:00:00'));
  assert.equal(b.status, 'open');
  assert.equal(b.assignee, 'me');
  assert.equal(b.question, 'Approve the merge?');
  assert.equal(b.requester, 'chat B');
  assert.ok(!reqs.some((r) => r.id === 'line:line-c'));
  const noText = requestsFromStatusLines(csvObjects(csv), { owner: 'me' });
  assert.ok(noText.every((r) => r.question === null && r.requester === null), 'free text is copied only on request');
});

test('status lines: an unreadable timestamp never becomes the newest row', () => {
  const rows = csvObjects('Timestamp,Line,Waiting on owner\n2026-12-13 19:45,L1,Choose A or B\nnot a time,L1,\n');
  const r = requestsFromStatusLines(rows, { includeText: true });
  assert.equal(r.length, 1);
  assert.equal(r[0].status, 'open');
});

test('status lines: a wait raised again after it cleared is dated from the new raise', () => {
  const rows = csvObjects([
    'Timestamp,Line,Waiting on owner',
    '2026-12-01 09:00,L1,First ask',
    '2026-12-02 09:00,L1,',
    '2026-12-10 09:00,L1,Second ask',
    '2026-12-11 09:00,L1,Second ask',
  ].join('\n'));
  const [r] = requestsFromStatusLines(rows, { includeText: true });
  assert.equal(r.status, 'open');
  assert.equal(r.created_at, toIso('2026-12-10 09:00'));
});

test('status lines: "nothing", "none" and dash placeholders are not asks, and clear an earlier one', () => {
  const rows = csvObjects('Timestamp,Line,Waiting on owner\n2026-12-13 19:45,L2,Choose plan A or B\n2026-12-13 20:35,L2,Nothing yet.\n2026-12-13 20:00,L3,None pending\n2026-12-13 20:00,L4,-\n2026-12-13 20:00,L5,—\n');
  const r = requestsFromStatusLines(rows, { includeText: true });
  assert.equal(r.length, 1);
  assert.equal(r[0].status, 'resolved');
  assert.equal(r[0].question, 'Choose plan A or B');
});

test('status lines: timestamps read as Pacific time with daylight time; columns map by config', () => {
  assert.equal(toIso('2026-12-13 08:16 PT'), '2026-12-13T16:16:00.000Z');
  assert.equal(toIso('2026-12-12 21:45'), '2026-12-13T05:45:00.000Z');
  assert.equal(toIso('2026-07-04 09:00 PT'), '2026-07-04T16:00:00.000Z');
  assert.equal(toIso('2026-12-17T10:00:00Z'), '2026-12-17T10:00:00.000Z');
  assert.equal(toIso('not a date'), null);
  const rows = csvObjects('Timestamp (local),Line,Asked by,Repo / branch,Waiting on owner\n2026-12-15 10:00,L1,chat-a,repo:feat/x,Pick A or B\n');
  const r = requestsFromStatusLines(rows, { includeText: true, columns: { requester: 'Asked by', where: 'Repo / branch' }, componentFor: (line, where) => (where === 'repo:feat/x' ? 'CMP-X' : null) });
  assert.deepEqual(r[0].affects, ['CMP-X']);
  assert.equal(r[0].requester, 'chat-a');
  assert.equal(r[0].created_at, '2026-12-15T18:00:00.000Z');
});

test('live board: only unresolved escalations and the owner tag are open; archived and deleted cards are skipped', () => {
  const reqs = requestsFromBoard([
    { id: 'k1', title: 'Escalated thing', badge: { kind: 'escalation', id: 'e1', reason: 'Approve tool use?', status: 'unresolved' } },
    { id: 'k2', title: 'Tagged', tags: ['needs-me'] },
    { id: 'k3', title: 'Urgent sounding title', tags: [] },
    { id: 'k4', title: 'Denied', badge: { kind: 'escalation', id: 'e2', status: 'denied' }, updated_at: '2026-12-12T00:00:00Z' },
    { id: 'k5', title: 'Archived', tags: ['needs-me'], archived_at: '2026-12-01T00:00:00Z' },
    { id: 'k6', title: 'Archived escalation', badge: { kind: 'escalation', id: 'e3', status: 'unresolved' }, archived_at: '2026-12-01T00:00:00Z' },
    { id: 'k7', title: 'Deleted', tags: ['needs-me'], deleted_at: '2026-12-01T00:00:00Z' },
    { id: 'k8', title: 'Odd badge', badge: { kind: 'escalation', id: 'e4', status: 'mystery' } },
  ]);
  assert.deepEqual(reqs.filter((r) => r.status === 'open').map((r) => r.card_id), ['k1', 'k2']);
  assert.deepEqual(reqs.filter((r) => r.status === 'resolved').map((r) => r.card_id), ['k4']);
  assert.equal(reqs[0].question, 'Approve tool use?');
});

test('live board: a resolved escalation clears an imported open copy of the same card', () => {
  const imported = req({ id: 'I', card_id: 'k4', question: 'Approve tool use?', created_at: '2026-12-10T00:00:00Z' });
  const live = requestsFromBoard([{ id: 'k4', badge: { kind: 'escalation', id: 'e2', status: 'approved' }, updated_at: '2026-12-12T00:00:00Z' }]);
  const s = validateSnapshot(minimal({ requests: [imported, ...live] })).snapshot;
  assert.equal(waitingOnMe(s, NOW).mine.length, 0);
});

test('git refs: merge state is kept per ref, so a merged remote ref does not hide unmerged local work', () => {
  const b = branchesFromGit({
    refs: [
      'refs/heads/main|2026-12-10T00:00:00Z', 'refs/remotes/origin/main|2026-12-10T00:00:00Z',
      'refs/heads/local-only|2026-12-01T00:00:00Z',
      'refs/remotes/origin/remote-only|2026-11-01T00:00:00Z',
      'refs/heads/done|2026-10-01T00:00:00Z', 'refs/remotes/origin/done|2026-10-01T00:00:00Z',
      'refs/heads/half|2026-12-05T00:00:00Z', 'refs/remotes/origin/half|2026-11-05T00:00:00Z',
      'refs/remotes/origin/HEAD|2026-12-10T00:00:00Z',
      'refs/heads/bad-date|not a date',
    ].join('\n'),
    merged: ['* main', '  done', '  remotes/origin/done', '  remotes/origin/half'],
  });
  const cls = Object.fromEntries(b.map((x) => [x.name, classifyBranch(x)]));
  assert.equal(cls['local-only'], 'local-only');
  assert.equal(cls['remote-only'], 'remote-only');
  assert.equal(cls.done, 'merged-leftover');
  assert.equal(cls.half, 'unmerged');
  assert.ok(!('HEAD' in cls));
  assert.equal(b.find((x) => x.name === 'bad-date').last_commit_at, null);
});

// ------------------------------------------------------ board regressions --

test('the four board views still restore from a stored preference', () => {
  for (const v of BOARD_VIEWS) assert.equal(restoreView(JSON.stringify(v)), v);
  assert.equal(restoreView(JSON.stringify('dashboard')), 'dashboard');
  assert.equal(restoreView(JSON.stringify('removed-view')), 'board');
  assert.equal(restoreView('not json'), 'board');
  assert.equal(restoreView(null), 'board');
});

// Static check only: React is not loaded in this test runner, so this reads
// App.jsx as text. It proves the four tabs and their render branches are still
// declared and that leaving the dashboard clears its fragment; it does not
// render a view or switch storage modes.
test('App source still declares the four board tabs and render branches (static check)', () => {
  const app = readFileSync(new URL('../App.jsx', import.meta.url), 'utf8');
  for (const v of BOARD_VIEWS) {
    assert.ok(app.includes(`{ id: '${v}'`), `tab ${v} missing`);
    assert.ok(app.includes(`view === '${v}' &&`), `render branch ${v} missing`);
  }
  assert.ok(VIEW_IDS.includes('dashboard'));
  assert.match(app, /view !== 'dashboard'[^\n]*clearDashHash\(window\.location, window\.history\)/);
});

test('dashboard code holds no network calls; only the shell touches device storage', () => {
  const NET = /\bfetch\(|XMLHttpRequest|WebSocket|navigator\.sendBeacon|EventSource|from 'node:(?:http|https|net|tls|dgram)'/;
  const STORE = /localStorage|sessionStorage|indexedDB/;
  const libs = ['dash-schema.js', 'dash-derive.js', 'dash-graph.js', 'dash-links.js', 'dash-adapters.js', 'dash-demo.js', 'dash-redact.js', 'dash-overlay.js'];
  for (const f of libs) {
    const src = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    assert.ok(!NET.test(src) && !STORE.test(src), `${f} reaches out`);
  }
  const viewsDir = new URL('../dashboard/', import.meta.url);
  for (const f of readdirSync(viewsDir).filter((x) => /\.(jsx?|mjs)$/.test(x))) {
    const src = readFileSync(new URL(f, viewsDir), 'utf8');
    assert.ok(!NET.test(src), `${f} makes a network call`);
    if (f !== 'DashboardView.jsx') assert.ok(!STORE.test(src), `${f} touches storage`);
  }
  const builder = readFileSync(new URL('../../scripts/dashboard/build-snapshot.mjs', import.meta.url), 'utf8');
  assert.ok(!NET.test(builder), 'the builder makes a network call');
});

// Static check (the view is JSX and these tests do not render it): losing the
// board connection still drops the live opt-in, and the reset runs during
// render on the connected -> disconnected change, not in an effect.
test('dashboard: a board disconnect drops the live opt-in, without setState in an effect', () => {
  const view = readFileSync(new URL('../dashboard/DashboardView.jsx', import.meta.url), 'utf8');
  assert.match(view, /if \(wasConnected !== boardConnected\) \{\s*setWasConnected\(boardConnected\);\s*if \(!boardConnected\) setLiveOn\(false\);\s*\}/);
  assert.doesNotMatch(view, /useEffect\([^\n]*setLiveOn/);
  // The overlay still requires both the opt-in and a live connection.
  assert.match(view, /if \(!liveOn \|\| !boardConnected\) return baseSnap;/);
});

test('sources: a fetch time ahead of the clock is flagged, never a negative age', () => {
  const snap = validateSnapshot(minimal({ sources: [{ id: 'a', covers: ['requests'], status: 'ok', mode: 'live', fetched_at: new Date(NOW + 2 * 3600000).toISOString() }] })).snapshot;
  const [h] = sourceHealth(snap, NOW);
  assert.equal(h.age_hours, 0);
  assert.equal(h.clock_skew, true);
});

// ---- snapshot builder (scripts/dashboard/build-snapshot.mjs) ----
import { buildSnapshot, redactPath, describeRefusal, isInside, outRefusal, runCli, isEntryScript } from '../../scripts/dashboard/build-snapshot.mjs';
import { mkdtempSync, writeFileSync as writeTmp, rmSync, utimesSync, mkdirSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join, dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

const withTmp = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dash-build-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('builder: home-directory names are redacted from paths', () => {
  assert.equal(redactPath('C:\\Users\\someone\\code\\x'), 'C:\\Users\\<USER>\\code\\x');
  assert.equal(redactPath('/home/someone/code/x'), '/home/<USER>/code/x');
  assert.equal(redactPath('/Users/someone/x'), '/Users/<USER>/x');
  assert.equal(redactPath('D:\\work\\x'), 'D:\\work\\x');
});

test('builder: a failed feed records a redacted one-line error, never the home directory', () => {
  const home = process.platform === 'win32' ? 'C:\\Users\\someone-private\\exports\\lines.csv' : '/home/someone-private/exports/lines.csv';
  const snap = buildSnapshot({ data_class: 'live', components: [], inputs: { status_lines: { path: home } } }, { base: '.', now: '2026-12-17T00:00:00Z', useGit: false });
  const src = snap.sources.find((s) => s.id === 'status-lines');
  assert.equal(src.status, 'error');
  assert.ok(!src.error.includes('someone-private'), src.error);
  assert.ok(src.error.includes('<USER>'), src.error);
  assert.ok(!src.error.includes('\n'));
});

test('builder: validator refusals print error codes only, never ids', () => {
  const r = validateSnapshot(minimal({ components: [{ id: 'PRIVATE-ID' }, { id: 'PRIVATE-ID' }] }));
  const line = describeRefusal(r);
  assert.equal(line, 'duplicate-id:component x1');
  assert.ok(!line.includes('PRIVATE-ID'));
});

test('builder: --out inside the repository is refused', () => {
  const root = resolvePath(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  assert.equal(isInside(root, join(root, 'snapshot.json')), true);
  assert.equal(isInside(root, join(root, '..', 'elsewhere', 'snapshot.json')), false);
});

test('builder: files become a valid snapshot; a broken feed is an error source, not a crash', () => withTmp((dir) => {
  writeTmp(join(dir, 'drift.txt'), '=== drift-check report ===\nat: 2026-12-16T22:00:00Z\nDRIFT copy=r2:docs/P.md canonical=r1:P.md\nexit: 1 (DRIFT)\n');
  writeTmp(join(dir, 'reviews.csv'), 'Date,Task ID,Packet,Seat,Verdict,Commit\n12/10/2026,T1,cmp-a-impl,seat-A,Approve,abc1234\n12/10/2026,T1,cmp-a-impl,seat-B,Approve,abc1234\n12/11/2026,T1,cmp-a-impl,seat-A,Approve,abc1234\n');
  const old = new Date('2026-12-01T00:00:00Z');
  utimesSync(join(dir, 'reviews.csv'), old, old);
  const config = {
    data_class: 'synthetic', title: 'Test', owner: { id: 'me' },
    components: [{ id: 'CMP-A', name: 'A' }],
    cards: [{ id: 'card-9', title: 'A card' }],
    component_match: [{ component: 'CMP-A', packet: '^cmp-a', card: '^card-9$' }],
    governance: { documents: [{ id: 'DOC-P', canonical: { repo: 'r1', path: 'P.md' }, copies: [{ repo: 'r2', path: 'docs/P.md', required: true }, { repo: 'r3', path: 'P.md', last_verified: '2026-11-01T00:00:00Z' }] }] },
    inputs: { drift_report: { path: 'drift.txt' }, review_log: { path: 'reviews.csv', seats: { reviewSeats: ['seat-A', 'seat-B'] } }, status_lines: { path: 'missing.csv' } },
  };
  const snap = buildSnapshot(config, { base: dir, now: '2026-12-17T00:00:00Z', useGit: false });
  const v = validateSnapshot(snap);
  assert.equal(v.ok, true, v.errors.join(';'));
  const [covered, uncovered] = snap.governance.documents[0].copies;
  assert.equal(covered.condition, 'DRIFT');
  assert.equal(covered.last_verified, '2026-12-16T22:00:00.000Z', 'the checker run time, not the builder clock');
  assert.equal(uncovered.last_verified, '2026-11-01T00:00:00Z', 'a copy the run did not cover is unchanged');
  assert.equal(snap.governance.drift_report.exit_name, 'DRIFT');
  assert.equal(snap.governance.drift_report.at, '2026-12-16T22:00:00.000Z');
  assert.equal(snap.sources.find((s) => s.id === 'drift-check').fetched_at, '2026-12-16T22:00:00.000Z');
  assert.equal(snap.sources.find((s) => s.id === 'review-log').fetched_at, old.toISOString(), 'an export is dated by its file, not by the build');
  assert.equal(snap.cards[0].component, 'CMP-A', 'card component_match rules apply');
  const rounds = reviewRounds(v.snapshot, 'CMP-A', Date.parse('2026-12-17T01:00:00Z'));
  assert.equal(rounds.implementation, 1, 'two seats on one commit = one round');
  assert.ok(rounds.excluded.some((x) => x.reason === 'retry'), 'a repeat seat-A row is a retry');
  const lines = snap.sources.find((s) => s.id === 'status-lines');
  assert.equal(lines.status, 'error');
  assert.equal(snap.sources.find((s) => s.id === 'review-log').status, 'ok');
}));

test('builder: a drift checker failure is a feed error and leaves copies unchanged', () => withTmp((dir) => {
  writeTmp(join(dir, 'drift.txt'), 'DRIFT copy=r2:docs/P.md\nexit: 9 (CONFIG_ERROR)\n');
  const copy = { repo: 'r2', path: 'docs/P.md', condition: null, last_verified: '2026-11-01T00:00:00Z' };
  const snap = buildSnapshot({ data_class: 'live', governance: { documents: [{ id: 'D', copies: [copy] }] }, inputs: { drift_report: { path: 'drift.txt' } } }, { base: dir, now: '2026-12-17T00:00:00Z', useGit: false });
  const src = snap.sources.find((s) => s.id === 'drift-check');
  assert.equal(src.status, 'error');
  assert.match(src.error, /CONFIG_ERROR/);
  assert.deepEqual(snap.governance.documents[0].copies[0], copy);
  assert.equal(snap.governance.drift_report, undefined);
}));

// =====================================================================
// Review round 2 must-fix and follow-up behavior tests. Section names cite
// the round-3 packet items (A1..A10, B).
// =====================================================================

// An object String() cannot convert (JSON allows {"toString": 1}).
const EVIL = { toString: 1 };
const isoAt = (ms) => new Date(ms).toISOString();

// ---- A2: render safety ----------------------------------------------------

test('A2 render safety: a snapshot that validates cannot throw in a view', () => {
  const doc = minimal({
    revision: { r: 1 },
    sources: [{ id: 's', status: EVIL, covers: ['requests', 'governance', 'reviews', 'findings', 'repos', 'events'], fetched_at: isoAt(NOW) }, 7],
    components: [{ id: 'A', name: 'A', tests: { status: 'flaky', at: 'soon', source: { x: 1 }, failed: '2' }, evidence: [{ kind: 'built', at: '2026-12-01T00:00:00Z' }, 'junk'] }],
    edges: [{ from: 'A', to: 'A', kind: EVIL }],
    requests: [{ id: 'R', status: EVIL, kind: EVIL, assignee: 'me', card_id: 42, question: 'q?', created_at: '2026-12-16T00:00:00Z', sources: [{ source: 's', ref: 'x' }, 'bad'] }],
    events: [{ at: '2026-12-17T10:00:00Z', summary: 'no kind' }, { at: '2026-12-17T11:00:00Z', kind: { x: 1 } }, 'junk'],
    repos: [{ id: 'P', prs: [{ number: 1, state: 'open', reviews: { approved: 'two' } }, { number: 2, state: 'open', reviews: {} }] }],
    governance: {
      documents: [
        { id: 'D', canonical: { revision: 'abc1234' }, approval: { status: 'ratified', unbound: { not: 'a list' }, claimed: { x: 1 } }, copies: [] },
        { id: 'E', approval: { status: 'draft', unbound: { not: 'a list' }, claimed: 'ratified', raw: { x: 1 } }, copies: [] },
      ],
      pointers: [{ repo: 'p1' }, { repo: 'p2', outcome: { x: 1 } }, { repo: 'p3', outcome: 42 }, { repo: 'p4', outcome: ' current ' }],
      drift_report: { exit: '1', covered: [1] },
    },
  });
  let r;
  assert.doesNotThrow(() => { r = validateSnapshot(doc); });
  assert.equal(r.ok, true, r.errors.join());
  const s = r.snapshot;
  assert.equal(s.revision, null, 'top-level revision is text or null');
  assert.equal(validateSnapshot(minimal({ revision: 3 })).snapshot.revision, '3');
  const [rq] = s.requests;
  assert.equal(rq.status, 'open');
  assert.equal(rq.kind, 'decision');
  assert.equal(rq.card_id, '42', 'a numeric card id is kept as text');
  assert.equal(rq.sources.length, 1);
  assert.ok(r.warnings.some((w) => /unknown status \(object\)/.test(w)), 'the warning describes, never converts, the value');
  // Approval diagnostics come from the validator, never from the import.
  const [dD, dE] = s.governance.documents;
  assert.equal(dD.approval.status, 'unknown');
  assert.ok(Array.isArray(dD.approval.unbound));
  assert.equal(dD.approval.claimed, 'ratified');
  assert.equal('unbound' in dE.approval, false);
  assert.equal('claimed' in dE.approval, false);
  assert.equal('raw' in dE.approval, false);
  // Pointer outcome is always text.
  assert.deepEqual(s.governance.pointers.map((p) => p.outcome), ['VERIFICATION_UNAVAILABLE', 'VERIFICATION_UNAVAILABLE', 'VERIFICATION_UNAVAILABLE', 'CURRENT']);
  assert.equal(s.governance.drift_report.exit, null);
  assert.deepEqual(s.governance.drift_report.covered, []);
  // Component test fields.
  const c = s.components[0];
  assert.equal(c.tests.status, 'unknown');
  assert.equal(c.tests.at, null);
  assert.equal(c.tests.source, null);
  assert.equal(c.tests.failed, null);
  assert.equal(c.evidence.length, 1);
  // PR review counts: missing or malformed stays null, never 0.
  assert.deepEqual(s.repos[0].prs.map((p) => p.reviews), [{ approved: null, changes_requested: null }, { approved: null, changes_requested: null }]);
  // Every expression a view evaluates on these fields runs without throwing.
  assert.doesNotThrow(() => {
    for (const d of governanceRows(s, NOW)) {
      d.approval.status.replace('_', ' ');
      (d.approval.unbound || []).join(', ');
      for (const cp of d.copies) if (cp.diff) cp.diff.split('\n');
    }
    for (const p of pointerRows(s, NOW)) p.flags.filter((f) => f !== p.outcome.toLowerCase().replace(/_/g, ' '));
    for (const it of changesSince(s, '2026-12-01T00:00:00Z', NOW).items) it.kind.includes('resolved');
    waitingOnMe(s, NOW);
    staleWork(s, NOW);
    repoRows(s, NOW);
    sourceHealth(s, NOW);
    layout(s);
    for (const comp of s.components) componentSummary(s, comp, NOW);
  });
  assert.ok(s.events.every((e) => typeof e.kind === 'string' && e.kind));
  assert.equal(s.events.length, 2);
});

test('A2 render safety: a deep acyclic group chain lays out without overflowing, with a warning', () => {
  const N = 20000;
  const groups = Array.from({ length: N }, (_, i) => (i ? { id: `g${i}`, parent: `g${i - 1}` } : { id: 'g0' }));
  const r = validateSnapshot(minimal({ groups, components: [{ id: 'C', group: `g${N - 1}` }] }));
  assert.equal(r.ok, true, r.errors.join());
  assert.ok(r.warnings.some((w) => /nested deeper than 24 levels/.test(w)));
  let L;
  assert.doesNotThrow(() => { L = layout(r.snapshot); });
  assert.equal(L.nodes.filter((n) => n.kind === 'group').length, N, 'every group is drawn');
  assert.ok(L.nodes.some((n) => n.id === 'C'));
  assert.ok(Math.max(...L.nodes.filter((n) => n.kind === 'group').map((n) => n.depth)) <= 25, 'nesting is bounded');
  assert.equal(groupAncestors(r.snapshot, `g${N - 1}`).length, N, 'the filter still sees every ancestor');
  assert.ok(Number.isFinite(L.width) && Number.isFinite(L.height));
});

test('B validator: skipped malformed list entries are reported, and a non-text group parent warns', () => {
  const r = validateSnapshot(minimal({
    groups: [{ id: 'g', parent: 5 }],
    components: [{ id: 'A', evidence: ['x', { kind: 'built' }], docs: [1] }],
    reviews: [5], findings: ['x'], events: [3],
    repos: [{ id: 'P', prs: [1], branches: [{}] }],
    governance: { documents: [{ id: 'D', copies: [2] }], pointers: ['p'] },
  }));
  assert.equal(r.ok, true, r.errors.join());
  for (const where of ['reviews', 'findings', 'events', 'component A.evidence', 'component A.docs', 'repo P.prs', 'repo P.branches', 'document D.copies', 'governance.pointers']) {
    assert.ok(r.warnings.some((w) => w.startsWith(`${where}: skipped`)), where);
  }
  assert.ok(r.warnings.some((w) => /group g: parent is not text/.test(w)));
  assert.equal(r.snapshot.groups[0].parent, null);
});

// ---- A3 / A4: live overlay -------------------------------------------------

test('A3 live overlay: the same esc:<id> in the snapshot and on the board merges by card; the resolved badge closes the imported ask', () => {
  const base = validateSnapshot(minimal({
    requests: [req({ id: 'esc:e1', card_id: 'k1', question: 'Approve tool use?', created_at: '2026-12-10T00:00:00Z' })],
    sources: [{ id: 'live-board', status: 'ok', covers: ['requests'], fetched_at: isoAt(NOW) }],
  })).snapshot;
  const out = applyLiveOverlay(base, { cards: [{ id: 'k1', badge: { kind: 'escalation', id: 'e1', status: 'approved' }, updated_at: '2026-12-12T00:00:00Z' }], ownerTag: 'needs-me', now: NOW });
  const live = out.sources.filter((s) => s.id === 'live-board');
  assert.equal(live.length, 1, 'one live-board source, the imported one replaced');
  assert.equal(live[0].status, 'ok');
  assert.equal(new Set(out.requests.map((x) => x.id)).size, out.requests.length);
  assert.ok(out.requests.some((x) => x.id === 'live:esc:e1'));
  const w = waitingOnMe(out, NOW);
  assert.equal(w.mine.length, 0, 'the approved badge closed the imported ask');
  assert.ok(w.resolved.some((x) => x.card_id === 'k1'));
  assert.deepEqual(uniqueIds([{ id: 'a' }, { id: 'live:a' }], [{ id: 'a' }, { id: 'a' }]).map((x) => x.id), ['live:a:2', 'live:a:3']);
});

test('A3 live overlay: reconnecting and error paths keep exactly one live-board source', () => {
  const base = validateSnapshot(minimal({ requests: [req({ id: 'R1', question: 'q' })], sources: [{ id: 'live-board', status: 'ok', covers: ['requests'] }] })).snapshot;
  const waiting = applyLiveOverlay(base, { cards: [], active: false, now: NOW });
  assert.deepEqual(waiting.sources.filter((s) => s.id === 'live-board').map((s) => s.status), ['missing']);
  const failing = () => ({ ok: false, errors: ['boom at C:\\Users\\someone-private\\x'] });
  const err = applyLiveOverlay(base, { cards: [{ id: 'k1', tags: ['needs-me'] }], now: NOW }, failing);
  const src = err.sources.filter((s) => s.id === 'live-board');
  assert.equal(src.length, 1);
  assert.equal(src[0].status, 'error');
  assert.ok(!src[0].error.includes('someone-private'));
  assert.deepEqual(err.requests.map((x) => x.id), ['R1'], 'the snapshot stays as imported');
});

test('A4 live board: a resolved escalation and the owner tag on one card are two asks; the resolution never clears the tag ask', () => {
  const card = { id: 'k9', title: 'Follow up on the rollout', tags: ['needs-me'], badge: { kind: 'escalation', id: 'e9', status: 'approved' }, updated_at: '2026-12-12T00:00:00Z' };
  assert.deepEqual(requestsFromBoard([card]).map((x) => [x.id, x.status, x.thread || null]), [['esc:e9', 'resolved', null], ['tag:k9', 'open', 'owner-tag']]);
  const imported = req({ id: 'tag:k9', card_id: 'k9', thread: 'owner-tag', kind: 'action', question: 'Follow up on the rollout', created_at: '2026-12-01T00:00:00Z' });
  const base = validateSnapshot(minimal({ requests: [imported] })).snapshot;
  const withTag = waitingOnMe(applyLiveOverlay(base, { cards: [card], now: NOW }), NOW);
  assert.deepEqual(withTag.mine.map((x) => [x.card_id, x.kind]), [['k9', 'action']]);
  const noTag = waitingOnMe(applyLiveOverlay(base, { cards: [{ ...card, tags: [] }], now: NOW }), NOW);
  assert.deepEqual(noTag.mine.map((x) => x.id), ['tag:k9'], 'the resolved escalation did not close the imported owner-tag ask');
});

// ---- A5: ratification evidence ------------------------------------------

test('A5 ratification needs nonblank evidence and revision and an ISO date-time with a zone', () => {
  const doc = (approval) => validateSnapshot(minimal({ governance: { documents: [{ id: 'D', canonical: { repo: 'r', path: 'P.md', revision: '2222222' }, approval, copies: [] }] } })).snapshot.governance.documents[0].approval;
  const full = { status: 'ratified', document_id: 'D', revision: '2222222', at: '2026-12-01T09:30:00Z', evidence: 'record R-1' };
  for (const at of ['2026-12-01T09:30:00Z', '2026-12-01T09:30Z', '2026-12-01T09:30:00.123+01:00']) assert.equal(doc({ ...full, at }).status, 'ratified', at);
  const cases = {
    'whitespace evidence': [{ evidence: '   ' }, 'evidence reference'],
    'whitespace revision': [{ revision: '  ' }, 'exact revision'],
    'year only': [{ at: '2026' }, 'decision date'],
    'date without time': [{ at: '2026-12-01' }, 'decision date'],
    'time without zone': [{ at: '2026-12-01T09:30' }, 'decision date'],
    'not a date': [{ at: 'yesterday' }, 'decision date'],
  };
  for (const [label, [patch, missing]] of Object.entries(cases)) {
    const ap = doc({ ...full, ...patch });
    assert.equal(ap.status, 'unknown', label);
    assert.ok(ap.unbound.includes(missing), `${label}: ${ap.unbound}`);
  }
});

// ---- A6: data_class -----------------------------------------------------

test('A6 builder: data_class must be set explicitly and validly in the config; there is no default', () => {
  for (const dc of [undefined, '', 'LIVE', 'real', 1]) {
    assert.throws(() => buildSnapshot({ data_class: dc }, { useGit: false, now: '2026-12-17T00:00:00Z' }), (e) => e.code === 'config-data-class', String(dc));
  }
  const snap = buildSnapshot({ data_class: 'synthetic' }, { useGit: false, now: '2026-12-17T00:00:00Z' });
  assert.equal(snap.data_class, 'synthetic');
  assert.equal(validateSnapshot(snap).ok, true);
});

// ---- A7: drift coverage, builder side -----------------------------------

test('A7 builder: enrollment, observed coverage and feed topics stay distinct', () => withTmp((dir) => {
  writeTmp(join(dir, 'drift.txt'), 'at: 2026-12-16T22:00:00Z\nCHECKED copy=r2:a.md\nexit: 0 (CLEAN)\n');
  const config = {
    data_class: 'live',
    governance: { documents: [{ id: 'D', copies: [
      { repo: 'r2', path: 'a.md', condition: 'DRIFT', last_verified: '2026-11-01T00:00:00Z' },
      { repo: 'r3', path: 'b.md', condition: 'DRIFT', last_verified: '2026-11-01T00:00:00Z' },
    ] }] },
    inputs: { drift_report: { path: 'drift.txt', enrolled: ['r2:a.md', 'r3:b.md'], covers: ['r2:a.md', 'r3:b.md'] } },
  };
  const snap = buildSnapshot(config, { base: dir, now: '2026-12-17T00:00:00Z', useGit: false });
  const [checked, enrolledOnly] = snap.governance.documents[0].copies;
  assert.equal(checked.condition, null);
  assert.equal(checked.last_verified, '2026-12-16T22:00:00.000Z');
  assert.equal(enrolledOnly.condition, 'DRIFT', 'enrollment does not clear a condition');
  assert.equal(enrolledOnly.last_verified, '2026-11-01T00:00:00Z', 'enrollment does not verify');
  assert.deepEqual(snap.sources.find((s) => s.id === 'drift-check').covers, ['governance'], 'copies never become feed topics');
  const hand = buildSnapshot({ data_class: 'live', requests: [{ id: 'H1' }] }, { useGit: false, now: '2026-12-17T00:00:00Z' });
  assert.deepEqual(hand.sources.find((s) => s.id === 'hand-entered').covers, ['requests']);
  const custom = buildSnapshot({ ...config, inputs: { drift_report: { ...config.inputs.drift_report, topics: ['governance', 'events'] } } }, { base: dir, now: '2026-12-17T00:00:00Z', useGit: false });
  assert.deepEqual(custom.sources.find((s) => s.id === 'drift-check').covers, ['governance', 'events'], 'topics is the only override');
  assert.deepEqual(snap.governance.drift_report.covered, ['r2:a.md']);
  assert.deepEqual(snap.governance.drift_report.enrolled, ['r2:a.md', 'r3:b.md']);
  const v = validateSnapshot(snap);
  assert.equal(v.ok, true, v.errors.join());
  assert.notEqual(feedState(v.snapshot, 'governance', Date.parse('2026-12-17T00:00:00Z')).state, 'missing');
}));

// ---- A8: review rows ----------------------------------------------------

test('A8 review log: dates are read before retries; an unreadable row never turns a later valid row into a retry', () => {
  const csv = [
    'Date,Packet,Commit,Seat,Verdict',
    'not a date,cmp-impl,abc1234,seat-A,Approve',
    '12/10/2026 10:00:00,cmp-impl,abc1234,seat-A,Approve',
    'also bad,cmp-impl,abc1234,Job,Done',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A'], componentFor: () => 'CMP-A' });
  assert.deepEqual(rows.map((x) => x.kind), ['unclassified', 'review'], 'the review row is a review; the undated job row is dropped');
  assert.equal(rows[0].reason, 'unreadable date');
  const snap = validateSnapshot(minimal({ sources: reviewFeed(), components: [{ id: 'CMP-A' }], reviews: rows })).snapshot;
  const r = reviewRounds(snap, 'CMP-A', NOW);
  assert.equal(r.implementation, 1);
  assert.equal(r.partial.implementation, true);
  assert.ok(r.partial_reasons.implementation.includes('review row with an unreadable date'));
});

test('A8 review log: the retry key includes the phase', () => {
  const csv = [
    'Date,Artifact,Packet,Commit,Subject,Seat,Verdict',
    '12/1/2026 10:00:00,widget,widget-design,abc1234,Design review,seat-A,Approve',
    '12/2/2026 10:00:00,widget,widget-impl,abc1234,Implementation review,seat-A,Approve',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A'] });
  assert.deepEqual(rows.map((x) => [x.phase, x.kind]), [['design', 'review'], ['implementation', 'review']]);
});

test('A8 verdicts: "Failed ..." runner or transport failures are errors, not reviews', () => {
  for (const v of ['Failed (timeout)', 'Failed: runner crashed', 'Failed - 502', 'Failed with a connection error', 'failed']) assert.equal(classifyVerdict(v), 'error', v);
  assert.equal(classifyVerdict('Fail'), 'review');
  assert.equal(classifyVerdict('No verdict line'), 'unclassified');
  assert.equal(classifyVerdict('No verdict line', { hasCounts: true }), 'review');
});

test('A8 rounds: a review naming a component not in the snapshot marks that phase partial, with a warning', () => {
  const r = validateSnapshot(minimal({
    sources: reviewFeed(),
    components: [{ id: 'A' }],
    reviews: [{ id: 'x', component: 'GHOST', kind: 'review', phase: 'design', revision: 'r1', artifact: 'w', at: isoAt(NOW - 3600000) }],
  }));
  assert.ok(r.warnings.some((w) => /names a component not in this snapshot/.test(w)));
  const rounds = reviewRounds(r.snapshot, 'A', NOW);
  assert.deepEqual(rounds.partial, { design: true, implementation: false });
});

test('A8 rounds: imported rows use the adapter revision rule; full commit identity is kept', () => {
  const at = (h) => isoAt(NOW - h * 3600000);
  const row = (extra) => ({ component: 'A', kind: 'review', at: at(5), ...extra });
  const s = validateSnapshot(minimal({
    sources: reviewFeed(),
    components: [{ id: 'A' }],
    reviews: [
      row({ id: '1', phase: 'design', artifact: 'w', revision: 'R1', seat: 'a' }),
      row({ id: '2', phase: 'design', artifact: 'w', revision: 'Round 1', seat: 'b' }),
      row({ id: '3', phase: 'design', artifact: 'w', revision: '1', seat: 'c', at: null }),
      row({ id: '4', phase: 'implementation', revision: 'abc1234aaaa0000', seat: 'a' }),
      row({ id: '5', phase: 'implementation', revision: 'ABC1234AAAA0000', seat: 'b' }),
      row({ id: '6', phase: 'implementation', revision: 'abc1234bbbb0000', seat: 'a' }),
      row({ id: '7', phase: 'implementation', revision: 'abc1234a', seat: 'c' }),
    ],
  })).snapshot;
  const r = reviewRounds(s, 'A', NOW);
  assert.equal(r.design, 1, '"R1", "Round 1" and "1" are one revision');
  assert.equal(r.design_rounds[0].seats.length, 3);
  assert.equal(r.implementation, 2, 'two commits that share 7 hex digits are two rounds; a unique short hash joins its commit');
  assert.equal(r.partial.implementation, false);
  const withAmbiguous = { ...s, reviews: [...s.reviews, { id: '8', component: 'A', kind: 'review', phase: 'implementation', revision: 'abc1234', seat: 'd', at: at(1) }] };
  const amb = reviewRounds(withAmbiguous, 'A', NOW);
  assert.equal(amb.implementation, 2, 'an ambiguous short hash adds no round');
  assert.equal(amb.partial.implementation, true);
  // first_at is the earliest readable time even when the first row has none.
  const late = { ...s, reviews: [row({ id: 'n', phase: 'design', artifact: 'z', revision: 'r1', seat: 'a', at: null }), row({ id: 'm', phase: 'design', artifact: 'z', revision: 'r1', seat: 'b', at: at(2) })] };
  assert.equal(reviewRounds(late, 'A', NOW).design_rounds[0].first_at, at(2));
});

test('B review log: phase words are whole words, and an implementation word wins', () => {
  const csv = [
    'Date,Packet,Commit,Seat,Verdict',
    '12/1/2026 10:00:00,redesign-impl,1111111,seat-A,Approve',
    '12/1/2026 10:00:00,design-system-impl,2222222,seat-A,Approve',
    '12/1/2026 10:00:00,widget-design,,seat-A,Approve',
    '12/1/2026 10:00:00,redesigned-widget,3333333,seat-A,Approve',
  ].join('\n');
  assert.deepEqual(reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A'] }).map((x) => x.phase), ['implementation', 'implementation', 'design', 'implementation']);
});

// ---- findings log: repeated Finding IDs ------------------------------------

const findingsCsv = (...rows) => ['Finding ID,Date,Packet,Seat,Severity,Disposition,Summary', ...rows].join('\n');

test('findings log: a repeated ID keeps every row; the first keeps its ID and later ones get distinct, repeatable IDs', () => {
  const csv = findingsCsv(
    'EX-1,12/1/2026,widget-r1,seat-A,High,Pending,first',
    'EX-2,12/1/2026,widget-r1,seat-A,Low,Pending,other',
    'EX-1,12/2/2026,widget-r2,seat-B,Medium,Pending,second',
    'EX-1,12/3/2026,widget-r3,seat-A,Low,Pending,third',
  );
  const stats = {};
  const rows = findingRowsFromLog(csvObjects(csv), { includeText: true, stats });
  assert.deepEqual(rows.map((f) => [f.id, f.summary]), [['EX-1', 'first'], ['EX-2', 'other'], ['EX-1#2', 'second'], ['EX-1#3', 'third']]);
  assert.equal(stats.repeated_ids, 2);
  assert.deepEqual(findingRowsFromLog(csvObjects(csv), { includeText: true }), rows, 'same input, same ids');
  const r = validateSnapshot(minimal({ findings: rows }));
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.equal(r.snapshot.findings.length, 4);
});

test('findings log: a new ID never collides with a real ID in the same input, before or after it, even on a skipped row', () => {
  const rows = findingRowsFromLog(csvObjects(findingsCsv(
    'EX-1#2,12/1/2026,w,seat-A,High,Pending,real suffix before',
    'EX-1,12/1/2026,w,seat-A,High,Pending,first',
    'EX-1,12/2/2026,w,seat-A,High,Pending,second',
    'EX-1#2,12/2/2026,w,seat-A,High,Pending,real suffix again',
    'EX-1#3,12/3/2026,w,seat-A,High,Pending,real suffix after',
    'EX-1#4,not a date,w,seat-A,High,Pending,skipped row',
  )), { includeText: true });
  assert.deepEqual(rows.map((f) => f.id), ['EX-1#2', 'EX-1', 'EX-1#5', 'EX-1#2#2', 'EX-1#3']);
});

test('findings log: new IDs are local to one snapshot; an appended row whose real ID equals one moves the renamed row, even if skipped', () => {
  const log = ['EX-1,12/1/2026,w,seat-A,High,Pending,first', 'EX-1,12/2/2026,w,seat-A,High,Pending,second'];
  const idsBySummary = (...rows) => {
    const found = findingRowsFromLog(csvObjects(findingsCsv(...rows)), { includeText: true });
    assert.equal(new Set(found.map((f) => f.id)).size, found.length, 'ids stay distinct');
    return found.map((f) => [f.summary, f.id]);
  };
  assert.deepEqual(idsBySummary(...log), [['first', 'EX-1'], ['second', 'EX-1#2']]);
  assert.deepEqual(idsBySummary(...log, 'EX-1#2,12/3/2026,w,seat-A,High,Pending,appended'), [['first', 'EX-1'], ['second', 'EX-1#3'], ['appended', 'EX-1#2']]);
  assert.deepEqual(idsBySummary(...log, 'EX-1#2,,w,seat-A,High,Pending,appended undated'), [['first', 'EX-1'], ['second', 'EX-1#3']]);
});

test('findings log: a skipped row does not take the ID from the first kept row; unique IDs are unchanged and count zero', () => {
  const stats = {};
  const rows = findingRowsFromLog(csvObjects(findingsCsv(
    'EX-1,not a date,w,seat-A,High,Pending,skipped',
    'EX-1,12/2/2026,w,seat-A,High,Pending,kept',
    'EX-2,12/2/2026,w,seat-A,High,Pending,kept',
  )), { stats });
  assert.deepEqual(rows.map((f) => f.id), ['EX-1', 'EX-2']);
  assert.equal(stats.repeated_ids, 0);
});

test('findings log builder CLI: repeated IDs build a snapshot and print a count only; unique IDs print no such line', () => withTmp((dir) => {
  const out = join(dir, 'snap.json');
  const build = (csv) => {
    writeTmp(join(dir, 'findings.csv'), csv);
    writeTmp(join(dir, 'cfg.json'), JSON.stringify({ data_class: 'synthetic', inputs: { findings: { path: 'findings.csv', include_text: true } } }));
    const o = { out: '', err: '' };
    const code = runCli(['node', 'build-snapshot.mjs', '--config', join(dir, 'cfg.json'), '--out', out, '--no-git'], { out: (s) => { o.out += s; }, err: (s) => { o.err += s; } });
    return { code, ...o };
  };
  const row = (id, day) => `${id},12/${day}/2026,packet-text,seat-text,High,Pending,summary-text`;
  const repeated = build(findingsCsv(row('EX-1', 1), row('EX-1', 2), row('EX-1', 3)));
  assert.equal(repeated.code, 0, repeated.err);
  assert.match(repeated.out, /^finding rows with a repeated id, given a distinct one: 2$/m);
  for (const text of ['EX-1', 'packet-text', 'seat-text', 'summary-text']) assert.ok(!(repeated.out + repeated.err).includes(text), text);
  const snap = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(snap.findings.length, 3);
  assert.equal(validateSnapshot(snap).ok, true);
  const unique = build(findingsCsv(row('EX-1', 1), row('EX-2', 2)));
  assert.equal(unique.code, 0, unique.err);
  assert.ok(!unique.out.includes('repeated'));
  // The validator is not loosened: the same IDs written by hand are refused.
  const hand = validateSnapshot({ ...snap, findings: snap.findings.map((f) => ({ ...f, id: 'EX-1' })) });
  assert.equal(hand.ok, false);
  assert.ok(hand.error_codes.includes('duplicate-id:finding'));
}));

// ---- A9: redaction and bounded CLI errors --------------------------------

test('A9 redaction: user names with spaces, lowercase /users/, UNC shares in both slash styles, bare CR', () => {
  const cases = [
    ["open 'C:\\Users\\Sample Person\\exports\\a.csv'", "open 'C:\\Users\\<USER>\\exports\\a.csv'"],
    ['C:\\Users\\Sample Person\\x', 'C:\\Users\\<USER>\\x'],
    ['open "/Users/Sample Person/x"', 'open "/Users/<USER>/x"'],
    ['/users/someone/x', '/users/<USER>/x'],
    ['\\\\host\\C$\\Users\\someone\\x', '\\\\host\\C$\\Users\\<USER>\\x'],
    ['\\\\host\\Users\\someone\\x', '\\\\host\\Users\\<USER>\\x'],
    ['//host/C$/Users/someone/x', '//host/C$/Users/<USER>/x'],
    ['//host/Users/someone/x', '//host/Users/<USER>/x'],
    ['file:///C:/Users/someone/x', 'file:///C:/Users/<USER>/x'],
  ];
  for (const [input, want] of cases) assert.equal(redactText(input), want, input);
  assert.ok(!redactText('cannot open C:\\Users\\Sample Person').includes('Person'), 'unquoted with no separator after the name');
  assert.equal(sanitizeError('line one\rline two /home/someone/x'), 'line one');
  assert.equal(sanitizeError('a\u2028b'), 'a');
  assert.equal(sanitizeError({ message: EVIL }), 'unknown error');
});

test('A9 builder CLI: errors are fixed codes, never input text, paths or ids', () => withTmp((dir) => {
  const run = (argv) => {
    const o = { out: '', err: '' };
    const code = runCli(['node', 'build-snapshot.mjs', ...argv], { out: (s) => { o.out += s; }, err: (s) => { o.err += s; } });
    return { code, ...o };
  };
  const bad = run(['--private-name-arg']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /^error bad-argument: /);
  assert.ok(!bad.err.includes('private-name-arg'));
  const out = join(dir, 'out', 'snap.json');
  const missing = run(['--config', join(dir, 'someone-private', 'cfg.json'), '--out', out]);
  assert.match(missing.err, /^error config-unreadable: /);
  assert.ok(!missing.err.includes('someone-private') && !missing.err.includes(dir));
  writeTmp(join(dir, 'bad.json'), '{"title": "private-project-name", oops}');
  const notJson = run(['--config', join(dir, 'bad.json'), '--out', out]);
  assert.match(notJson.err, /^error config-not-json: /);
  assert.ok(!notJson.err.includes('private-project-name'));
  writeTmp(join(dir, 'noclass.json'), JSON.stringify({ title: 'private-project-name' }));
  const noClass = run(['--config', join(dir, 'noclass.json'), '--out', out]);
  assert.equal(noClass.code, 2);
  assert.match(noClass.err, /^error config-data-class: /);
  assert.equal(existsSync(out), false, 'nothing written');
  writeTmp(join(dir, 'dup.json'), JSON.stringify({ data_class: 'synthetic', components: [{ id: 'PRIVATE-ID' }, { id: 'PRIVATE-ID' }] }));
  const refused = run(['--config', join(dir, 'dup.json'), '--out', out, '--no-git']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /^error snapshot-refused: .*duplicate-id:component x1/);
  assert.ok(!refused.err.includes('PRIVATE-ID'));
  const inside = run(['--config', join(dir, 'dup.json'), '--out', join(resolvePath(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..private', 'x.json')]);
  assert.match(inside.err, /^error out-inside-repo: /);
}));

// ---- A10: --out guard ------------------------------------------------------

test('A10 --out guard: whole-segment containment, case-insensitive on Windows', () => {
  assert.equal(isInside('/r', '/r/..private/x', path.posix), true, 'a child named ..private is inside');
  assert.equal(isInside('/r', '/r/...', path.posix), true);
  assert.equal(isInside('/r', '/r/../x', path.posix), false);
  assert.equal(isInside('/r', '/r', path.posix), true);
  assert.equal(isInside('/r', '/rx/y', path.posix), false);
  assert.equal(isInside('C:\\Repo', 'c:\\repo\\snap.json', path.win32), true);
  assert.equal(isInside('C:\\Repo', 'C:\\Repo2\\x', path.win32), false);
  assert.equal(isInside('C:\\Repo', 'D:\\Repo\\x', path.win32), false);
});

test('A10 --out guard: a link outside the repository that points into it is refused; an unresolvable path is refused', (t) => withTmp((dir) => {
  const root = join(dir, 'root');
  mkdirSync(join(root, 'sub'), { recursive: true });
  assert.equal(outRefusal(root, join(dir, 'elsewhere', 'snap.json')), null);
  assert.equal(outRefusal(root, join(root, 'sub', 'snap.json')), 'out-inside-repo');
  const fsDenied = { lstatSync: () => ({}), realpathSync: () => { const e = new Error('denied'); e.code = 'EACCES'; throw e; } };
  assert.equal(outRefusal(root, join(dir, 'elsewhere', 'snap.json'), fsDenied), 'out-unresolvable');
  const link = join(dir, 'link');
  try { symlinkSync(join(root, 'sub'), link, 'junction'); } catch { t.skip('cannot create a link in this environment'); return; }
  assert.equal(outRefusal(root, join(link, 'snap.json')), 'out-inside-repo');
  assert.equal(outRefusal(root, join(link, 'new-dir', 'snap.json')), 'out-inside-repo');
}));

// ---- B: links, map, status lines ------------------------------------------

test('B links: only a fragment that starts with dash= is a dashboard link; others are left alone', () => {
  assert.equal(parseDashHash('#section&dash=overview'), null);
  const calls = [];
  assert.equal(clearDashHash({ hash: '#section&dash=overview', pathname: '/', search: '' }, { state: null, replaceState: (...a) => calls.push(a) }), false);
  assert.equal(calls.length, 0);
  assert.equal(parseDashHash('#dash=repos').tab, 'repos');
});

test('B map: the default (All) trace never follows an unknown-kind edge', () => {
  const s = validateSnapshot(minimal({ components: [{ id: 'A' }, { id: 'B' }, { id: 'C' }], edges: [{ from: 'A', to: 'B', kind: 'telemetry' }, { from: 'A', to: 'C', kind: 'data' }] })).snapshot;
  const k = edgeKindsFor('all');
  assert.ok(k.draw.includes('unknown'), 'drawn in All');
  assert.ok(!k.trace.includes('unknown'), 'never traced');
  assert.deepEqual(trace(s, 'A', 'downstream', k.trace), ['C']);
  assert.deepEqual(trace(s, 'A', 'downstream', [...k.trace, 'unknown']), ['C'], 'even when a caller asks for it');
  assert.deepEqual(edgeKindsFor('data'), { draw: ['data'], trace: ['data'] });
});

test('B status lines: values are trimmed, blank column names are ignored, and "None of ..." is a real ask', () => {
  const rows = [
    { Timestamp: '2026-12-13 10:00', Line: ' line-a ', 'Waiting on owner': 'Pick A or B' },
    { Timestamp: '2026-12-13 11:00', Line: 'line-a', 'Waiting on owner': '' },
  ];
  const r = requestsFromStatusLines(rows, { includeText: true });
  assert.equal(r.length, 1, '"line-a " and "line-a" are one line');
  assert.equal(r[0].status, 'resolved');
  const viaEmpty = requestsFromStatusLines(rows, { includeText: true, columns: { line: '', time: ['  '] } });
  assert.equal(viaEmpty.length, 1, 'an empty override keeps the default column');
  const none = requestsFromStatusLines(csvObjects('Timestamp,Line,Waiting on owner\n2026-12-13 10:00,L1,None of the options work; pick C\n2026-12-13 10:00,L2,None pending\n'), { includeText: true });
  assert.deepEqual(none.map((x) => [x.id, x.status]), [['line:L1', 'open']]);
});

// ============================ review round 3 ================================
// Every name, hash, card id and path below is invented.

const permutations = (list) => (list.length <= 1 ? [list] : list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((p) => [x, ...p])));

// ---- R3-1: request identity keys and order ----------------------------------

test('R3-1 request keys: two distinct source/ref pairs that read the same when joined stay apart; the open ask stays open', () => {
  const s = validateSnapshot(minimal({
    requests: [
      req({ id: 'OPEN', question: 'Pick the queue size', created_at: '2026-12-10T00:00:00Z', sources: [{ source: 'feed:a', ref: 'b' }] }),
      req({ id: 'DONE', question: 'Pick the queue size', status: 'resolved', resolved_at: '2026-12-12T00:00:00Z', sources: [{ source: 'feed', ref: 'a:b' }] }),
    ],
  })).snapshot;
  const w = waitingOnMe(s, NOW);
  assert.deepEqual(w.mine.map((r) => r.id), ['OPEN'], 'the resolved row with a different source/ref closed nothing');
  assert.equal(w.duplicatesMerged, 0);
});

test('R3-1 request keys: card ids and sources containing "#" or ":" never collide with another card, thread or source', () => {
  const out = dedupeRequests([
    req({ id: 'A', card_id: 'k#owner-tag', created_at: '2026-12-10T00:00:00Z' }),
    req({ id: 'B', card_id: 'k', thread: 'owner-tag', status: 'resolved', resolved_at: '2026-12-12T00:00:00Z' }),
    req({ id: 'C', card_id: 'x:1', created_at: '2026-12-10T00:00:00Z' }),
    req({ id: 'D', card_id: 'x', thread: '1', status: 'resolved', resolved_at: '2026-12-12T00:00:00Z' }),
    req({ id: 'E', created_at: '2026-12-10T00:00:00Z', sources: [{ source: 'a#b', ref: 'c' }] }),
    req({ id: 'F', status: 'resolved', resolved_at: '2026-12-12T00:00:00Z', sources: [{ source: 'a', ref: 'b#c' }] }),
  ]);
  assert.equal(out.length, 6);
  assert.deepEqual(out.filter((r) => r.status === 'open').map((r) => r.id).sort(), ['A', 'C', 'E']);
});

test('R3-1 request grouping: the same rows in every order give the same result; a row linking two groups merges them, two cards are ambiguous', () => {
  const s1 = { source: 'lines', ref: 'L1' };
  const s2 = { source: 'lines', ref: 'L2' };
  const rows = [
    req({ id: 'a', created_at: '2026-12-10T00:00:00Z', sources: [s1] }),
    req({ id: 'b', created_at: '2026-12-11T00:00:00Z', sources: [s2] }),
    req({ id: 'c', status: 'resolved', resolved_at: '2026-12-12T00:00:00Z', sources: [s1, s2] }),
  ];
  const results = permutations(rows).map((p) => JSON.stringify(dedupeRequests(p)));
  assert.equal(new Set(results).size, 1, 'order-independent');
  const merged = dedupeRequests(rows);
  assert.equal(merged.length, 1, 'the linking row merges both groups');
  assert.equal(merged[0].status, 'resolved');
  // Two cards, one source each, and a loose row that links both sources:
  // ambiguous, so it stays apart and closes neither card, in any order.
  const withCards = [
    req({ id: 'k1', card_id: 'k1', created_at: '2026-12-10T00:00:00Z', sources: [s1] }),
    req({ id: 'k2', card_id: 'k2', created_at: '2026-12-10T00:00:00Z', sources: [s2] }),
    ...rows,
  ];
  const cardResults = permutations(withCards).map((p) => JSON.stringify(dedupeRequests(p)));
  assert.equal(new Set(cardResults).size, 1, 'order-independent with cards');
  const amb = dedupeRequests(withCards);
  assert.deepEqual(amb.filter((r) => r.card_id).map((r) => [r.card_id, r.status]).sort(), [['k1', 'open'], ['k2', 'open']]);
  assert.equal(amb.filter((r) => r.ambiguous).length, 1);
});

// ---- R3-2: legacy owner-tag rows ------------------------------------------

test('R3-2 a pre-round-3 "tag:<card>" row with no thread is the owner-tag ask; an approved escalation through the overlay never closes it', () => {
  // The round-1 adapter's exact shape: card id, no thread, source live-board + card.
  const legacy = { id: 'tag:k9', card_id: 'k9', requester: null, assignee: 'me', affects: [], sources: [{ source: 'live-board', ref: 'k9' }], kind: 'action', question: 'Follow up on the rollout', status: 'open', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', deadline: null };
  const base = validateSnapshot(minimal({ requests: [legacy] })).snapshot;
  assert.equal(base.requests[0].thread, 'owner-tag');
  const card = { id: 'k9', title: 'Follow up on the rollout', tags: [], badge: { kind: 'escalation', id: 'e9', status: 'approved' }, updated_at: '2026-12-12T00:00:00Z' };
  const w = waitingOnMe(applyLiveOverlay(base, { cards: [card], now: NOW }), NOW);
  assert.deepEqual(w.mine.map((x) => x.id), ['tag:k9'], 'the resolved escalation did not close the legacy owner-tag ask');
  assert.ok(w.resolved.some((x) => x.id === 'esc:e9'));
  // The same rule holds before validation (dedupeRequests on raw rows).
  const raw = dedupeRequests([{ ...legacy }, { id: 'esc:e9', card_id: 'k9', kind: 'decision', affects: [], status: 'resolved', resolved_at: '2026-12-12T00:00:00Z', sources: [{ source: 'live-board', ref: 'k9#escalation' }] }]);
  assert.equal(raw.find((r) => r.id === 'tag:k9').status, 'open');
  // An escalation row keeps its implicit no-thread identity.
  assert.equal(validateSnapshot(minimal({ requests: [req({ id: 'esc:e1', card_id: 'k1' })] })).snapshot.requests[0].thread, null);
});

// ---- R3-3: dates ----------------------------------------------------------

test('R3-3 dates: a date-time must be full ISO with a zone and a real calendar day', () => {
  for (const v of ['2026-12-01T09:30:00Z', '2026-12-01T09:30Z', '2028-02-29T00:00:00+01:00', '2026-12-31T23:59:59.5-08:00']) assert.equal(isIsoDateTime(v), true, v);
  for (const v of ['2026-02-30T12:00:00Z', '2026-02-31T09:30:00Z', '2026-02-29T00:00:00Z', '2026-04-31T00:00:00Z', '2026-13-01T00:00:00Z', '2026', '2026-12-01', '2026-12-01T09:30', 'Dec 1 2026 09:30 UTC']) assert.equal(isIsoDateTime(v), false, v);
});

test('R3-3 dates: an impossible ratification date does not bind', () => {
  const doc = (at) => validateSnapshot(minimal({ governance: { documents: [{ id: 'D', canonical: { repo: 'r', path: 'P.md', revision: '2222222' }, approval: { status: 'ratified', document_id: 'D', revision: '2222222', at, evidence: 'record R-1' }, copies: [] }] } })).snapshot.governance.documents[0].approval;
  for (const at of ['2026-02-30T12:00:00Z', '2026-02-31T09:30:00Z']) {
    const ap = doc(at);
    assert.equal(ap.status, 'unknown', at);
    assert.ok(ap.unbound.includes('decision date'), at);
  }
  assert.equal(doc('2026-02-28T12:00:00Z').status, 'ratified');
});

// Review round 4 replaced the round-3 rule ("a malformed at: leaves the run
// undated"): every run-time line must be valid, else the report is a feed
// failure. Only a report with no run-time line is undated.
test('R3-3 dates: a drift report at: must be a full ISO date-time; a bare year, a date alone or an impossible day is a feed failure', () => {
  const docs = [{ id: 'D', copies: [{ repo: 'r', path: 'p' }] }];
  for (const at of ['2026', '2026-12-17', '2026-02-30T08:00:00Z', 'yesterday']) {
    const rep = parseDriftReport(`at: ${at}\nCHECKED copy=r:p\nexit: 0 (CLEAN)`);
    assert.equal(rep.at, null, at);
    assert.equal(rep.exit_problem, 'time', at);
    assert.throws(() => applyDriftReport(docs, rep), /unreadable/, at);
  }
  assert.equal(parseDriftReport('ran_at: 2026-12-17T08:00:00+01:00\nexit: 0').at, '2026-12-17T07:00:00.000Z');
});

test('R3-3 dates: other time fields and the adapters use the same rule', () => {
  const r = validateSnapshot(minimal({
    // A date-only deadline is a calendar day since risk register C06; a day
    // that does not exist is still refused.
    requests: [req({ id: 'R', created_at: '2026-02-31T09:30:00Z', deadline: '2026-02-30' })],
    events: [{ at: '2026-12-01', kind: 'x' }, { at: '2026-12-01T00:00:00Z', kind: 'y' }],
    sources: [{ id: 's', status: 'ok', covers: ['requests'], fetched_at: '2026' }],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.requests[0].created_at, null);
  assert.equal(r.snapshot.requests[0].deadline, null);
  assert.deepEqual(r.snapshot.events.map((e) => e.kind), ['y']);
  assert.equal(r.snapshot.sources[0].fetched_at, null);
  assert.ok(r.warnings.some((w) => /created_at is not an ISO 8601 time/.test(w)));
  assert.equal(validateSnapshot(minimal({ generated_at: '2026-02-30T00:00:00Z' })).ok, false, 'generated_at refuses an impossible day');
  assert.equal(toIso('2026-02-30T10:00:00Z'), null);
  assert.equal(toIso('2/30/2026 10:00:00'), null);
  assert.equal(toIso('2026-02-29 10:00'), null);
  assert.equal(toIso('2/28/2026 10:00:00'), '2026-02-28T18:00:00.000Z');
});

// ---- R3-4: drift green flag -----------------------------------------------

test('R3-4 drift: an undated CHECKED line on a previously drifted copy stays not-green; its condition and diff stay', () => {
  const recent = isoAt(NOW - 2 * 86400000);
  const docs = [{ id: 'D', copies: [{ repo: 'r', path: 'p', pinned_revision: 'a1', current_revision: 'a1', condition: 'DRIFT', conditions: ['DRIFT'], diff: '-a\n+b', last_verified: recent }] }];
  for (const text of ['CHECKED copy=r:p\nexit: 0 (CLEAN)', 'CHECKED copy=r:p\nexit: 0']) {
    const c = applyDriftReport(docs, parseDriftReport(text))[0].copies[0];
    assert.equal(c.condition, 'DRIFT', text);
    assert.equal(c.diff, '-a\n+b', text);
    assert.equal(c.last_verified, null, `${text}: the earlier date is not carried over`);
    const flags = governanceRows(validateSnapshot(minimal({ governance: { documents: [{ id: 'D', copies: [c] }] } })).snapshot, NOW)[0].copies[0].flags;
    assert.ok(flags.includes('drifted') && flags.includes('unverified'), `${text}: ${flags}`);
  }
  // Since review round 4 a malformed at: line is a feed failure, not undated.
  for (const text of ['at: 2026-12-17\nCHECKED copy=r:p\nexit: 0 (CLEAN)', 'at: 2026\nCHECKED copy=r:p\nexit: 0']) {
    assert.throws(() => applyDriftReport(docs, parseDriftReport(text)), /unreadable/, text);
  }
  // An undated run's condition lines are added, never dropped.
  const added = applyDriftReport([{ id: 'D', copies: [{ repo: 'r', path: 'p', condition: 'STALENESS' }] }], parseDriftReport('DRIFT copy=r:p\nexit: 1 (DRIFT)'))[0].copies[0];
  assert.deepEqual(added.conditions, ['STALENESS', 'DRIFT']);
  // A dated CHECKED line still verifies and clears.
  const dated = applyDriftReport(docs, parseDriftReport('at: 2026-12-17T08:00:00Z\nCHECKED copy=r:p\nexit: 0 (CLEAN)'))[0].copies[0];
  assert.equal(dated.condition, null);
  assert.equal(dated.last_verified, '2026-12-17T08:00:00.000Z');
});

test('R3-4 drift: exit 0 with DRIFT lines is not clean and is a feed failure; two run times that disagree are too', () => {
  const docs = [{ id: 'D', copies: [{ repo: 'r', path: 'p', condition: 'DRIFT' }] }];
  const rep = parseDriftReport('at: 2026-12-17T08:00:00Z\nDRIFT copy=r:p\nexit: 0 (CLEAN)');
  assert.equal(rep.clean, false);
  assert.equal(rep.exit_problem, 'conflict');
  assert.throws(() => applyDriftReport(docs, rep), /contradictory/);
  // Called directly with a hand-made report object, the same rule holds.
  assert.throws(() => applyDriftReport(docs, { exit: 0, at: '2026-12-17T08:00:00Z', conditions: [{ condition: 'DRIFT', copy: 'r:p' }], covered: ['r:p'] }), /contradictory/);
  const times = parseDriftReport('at: 2026-12-17T08:00:00Z\nat: 2026-12-18T08:00:00Z\nCHECKED copy=r:p\nexit: 0');
  assert.equal(times.exit_problem, 'conflict');
  assert.equal(parseDriftReport('at: 2026-12-17T08:00:00Z\nexit: 0').clean, true);
  // An imported report that claims clean against its own exit or conditions is not clean.
  const v = validateSnapshot(minimal({ governance: { drift_report: { exit: 0, clean: true, conditions: [{ condition: 'DRIFT', copy: 'r:p' }] } } }));
  assert.equal(v.snapshot.governance.drift_report.clean, false);
  assert.ok(v.warnings.some((w) => /drift_report.clean is true/.test(w)));
});

test('R3-4 builder: exit 0 with condition lines is a feed error and leaves copies unchanged', () => withTmp((dir) => {
  writeTmp(join(dir, 'drift.txt'), 'at: 2026-12-16T22:00:00Z\nDRIFT copy=r2:a.md\nexit: 0 (CLEAN)\n');
  const copy = { repo: 'r2', path: 'a.md', condition: 'DRIFT', last_verified: '2026-11-01T00:00:00Z' };
  const snap = buildSnapshot({ data_class: 'live', governance: { documents: [{ id: 'D', copies: [copy] }] }, inputs: { drift_report: { path: 'drift.txt' } } }, { base: dir, now: '2026-12-17T00:00:00Z', useGit: false });
  assert.equal(snap.sources.find((s) => s.id === 'drift-check').status, 'error');
  assert.deepEqual(snap.governance.documents[0].copies[0], copy);
}));

// ---- R3-5: short hashes ---------------------------------------------------

test('R3-5 short hashes: never rebound across components; an ambiguous short hash stays as written and is never a retry', () => {
  const csv = [
    'Date,Packet,Commit,Seat,Verdict',
    '12/1/2026 10:00:00,alpha-impl,abc1234,seat-A,Approve',
    '12/1/2026 10:00:00,beta-impl,abc1234ffff0000,seat-A,Approve',
  ].join('\n');
  const comp = (p) => (p.startsWith('alpha') ? 'CMP-ALPHA' : 'CMP-BETA');
  const cross = reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A'], componentFor: comp });
  assert.deepEqual(cross.map((r) => [r.component, r.revision]), [['CMP-ALPHA', 'abc1234'], ['CMP-BETA', 'abc1234ffff0000']]);
  const amb = [
    'Date,Packet,Commit,Seat,Verdict',
    '12/1/2026 10:00:00,alpha-impl,abc1234aaaa0000,seat-B,Approve',
    '12/1/2026 11:00:00,alpha-impl,abc1234bbbb0000,seat-B,Approve',
    '12/2/2026 10:00:00,alpha-impl,abc1234,seat-A,Approve',
    '12/3/2026 10:00:00,alpha-impl,abc1234,seat-A,Approve',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(amb), { reviewSeats: ['seat-A', 'seat-B'], componentFor: () => 'CMP-ALPHA' });
  assert.deepEqual(rows.slice(2).map((r) => [r.revision, r.kind]), [['abc1234', 'review'], ['abc1234', 'review']], 'kept as written, never a retry');
  const snap = validateSnapshot(minimal({ sources: reviewFeed(), components: [{ id: 'CMP-ALPHA' }], reviews: rows })).snapshot;
  const r = reviewRounds(snap, 'CMP-ALPHA', NOW);
  assert.equal(r.implementation, 2);
  assert.equal(r.partial.implementation, true);
  assert.equal(r.excluded.filter((x) => x.reason === 'ambiguous short hash').length, 2);
});

// ---- R3-6: implementation phase -------------------------------------------

test('R3-6 a completed "impl" review with an empty Commit cell is an implementation round', () => {
  const csv = [
    'Date,Packet,Commit,Subject,Seat,Verdict',
    '12/1/2026 10:00:00,plan-impl-abcdef1,,Review,seat-A,Approve',
    '12/1/2026 10:00:00,widget-r2,,Code review,seat-B,Approve',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A', 'seat-B'], componentFor: () => 'CMP-A' });
  assert.deepEqual(rows.map((r) => r.phase), ['implementation', 'implementation']);
  assert.equal(rows[0].revision, 'abcdef1');
  const snap = validateSnapshot(minimal({ sources: reviewFeed(), components: [{ id: 'CMP-A' }], reviews: [rows[0]] })).snapshot;
  const r = reviewRounds(snap, 'CMP-A', NOW);
  assert.equal(r.implementation, 1);
  assert.equal(r.partial.implementation, false);
});

// ---- R3-7: approval diagnostics survive revalidation ----------------------

test('R3-7 approval diagnostics survive the live overlay and a second validation; imported diagnostics are never trusted', () => {
  const gov = (approval) => ({ governance: { documents: [{ id: 'D', canonical: { repo: 'r', path: 'P.md', revision: '2222222' }, approval, copies: [] }] } });
  const claim = { status: 'ratified', document_id: 'D', revision: '2222222', at: '2026-12-01', evidence: 'record R-1' };
  const first = validateSnapshot(minimal(gov(claim))).snapshot;
  const ap = (s) => s.governance.documents[0].approval;
  assert.deepEqual([ap(first).status, ap(first).claimed, ap(first).unbound], ['unknown', 'ratified', ['decision date']]);
  const overlaid = applyLiveOverlay(first, { cards: [{ id: 'k1', tags: ['needs-me'] }], now: NOW });
  assert.ok(overlaid.requests.length > 0, 'the overlay revalidated');
  assert.deepEqual([ap(overlaid).status, ap(overlaid).claimed, ap(overlaid).unbound], ['unknown', 'ratified', ['decision date']]);
  const again = validateSnapshot(first).snapshot;
  assert.deepEqual([ap(again).status, ap(again).claimed, ap(again).unbound], ['unknown', 'ratified', ['decision date']]);
  const reloaded = parseSnapshotText(JSON.stringify(first)).snapshot;
  assert.deepEqual(ap(reloaded).unbound, ['decision date'], 'a remembered snapshot reloads with the explanation');
  // Unknown status text survives as raw.
  const odd = validateSnapshot(validateSnapshot(minimal(gov({ status: 'Approved-ish' }))).snapshot).snapshot;
  assert.deepEqual([ap(odd).status, ap(odd).raw], ['unknown', 'Approved-ish']);
  // Imported diagnostic fields are recomputed, never taken as given.
  const forged = validateSnapshot(minimal(gov({ status: 'unknown', claimed: 'ratified', unbound: { x: 1 }, raw: 7 }))).snapshot;
  assert.deepEqual(ap(forged).unbound, ['document id', 'exact revision', 'decision date', 'evidence reference']);
  assert.equal('raw' in ap(forged), false);
});

// ---- R3-8: redaction -------------------------------------------------------

test('R3-8 redaction: the whole profile segment goes, including commas, apostrophes, parentheses and spaces', () => {
  const cases = [
    ['C:\\Users\\Sample, Person\\x', 'C:\\Users\\<USER>\\x'],
    ["C:\\Users\\O'Sample\\x", 'C:\\Users\\<USER>\\x'],
    ['C:\\Users\\Sample (Work)\\x', 'C:\\Users\\<USER>\\x'],
    ['/home/sample,person/x', '/home/<USER>/x'],
    ["/Users/o'sample (two)/x", '/Users/<USER>/x'],
    ['\\\\host\\Users\\Sample, Person\\x', '\\\\host\\Users\\<USER>\\x'],
  ];
  for (const [input, want] of cases) assert.equal(redactText(input), want, input);
  for (const s of ["open 'C:\\Users\\Sample, Person'", 'cannot open C:\\Users\\Sample (Work); retry']) {
    const out = redactText(s);
    assert.ok(!/Person|Work|Sample/.test(out), out);
  }
  const two = redactText("copy 'C:\\Users\\first, one' to 'D:\\Users\\second\\x'");
  assert.ok(!/first|one'|second/.test(two), two);
});

// ---- R3-9 and Lows: builder CLI ---------------------------------------------

test('R3-9 builder CLI: help states the stable-folder assumption; options need values; the entry check compares whole paths', () => {
  const run = (argv) => {
    const o = { out: '', err: '' };
    const code = runCli(['node', 'build-snapshot.mjs', ...argv], { out: (s) => { o.out += s; }, err: (s) => { o.err += s; } });
    return { code, ...o };
  };
  const help = run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /do not change while the builder runs/);
  for (const argv of [['--config'], ['--out', '--config', 'x.json'], ['--config', 'x.json', '--now']]) {
    const r = run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /^error bad-argument: /, argv.join(' '));
  }
  const self = fileURLToPath(new URL('../../scripts/dashboard/build-snapshot.mjs', import.meta.url));
  assert.equal(isEntryScript(self, self), true);
  assert.equal(isEntryScript(join(dirname(self), 'other-build-snapshot.mjs'), self), false);
  assert.equal(isEntryScript(undefined, self), false);
});

// ---- Neon round-3 Low: validator warnings ----------------------------------

test('R3 validator: imported unblocks is ignored, title is text-checked, and falsy or unknown statuses and malformed drift lists warn', () => {
  const r = validateSnapshot(minimal({
    sources: [{ id: 's0', status: 0, covers: ['requests'] }],
    requests: [req({ id: 'R', unblocks: ['X'], title: { a: 1 } })],
    governance: {
      documents: [{ id: 'D', approval: { status: 7 }, copies: [] }],
      pointers: [{ repo: 'p', outcome: '   ' }],
      drift_report: { exit: 1, covered: ['a:b', 3], enrolled: 'x' },
    },
  }));
  assert.equal(r.ok, true);
  assert.equal('unblocks' in r.snapshot.requests[0], false);
  assert.equal(r.snapshot.requests[0].title, null);
  const has = (re) => r.warnings.some((w) => re.test(w));
  assert.ok(has(/source s0: unknown status 0/));
  assert.ok(has(/request R\.title is not text/));
  assert.ok(has(/approval: unknown status 7/));
  assert.ok(has(/drift_report\.covered: skipped 1 entry/));
  assert.ok(has(/drift_report\.enrolled is not a list/));
  assert.ok(!has(/outcome is not text/), 'blank outcome is absent, not "not text"');
  assert.equal(r.snapshot.governance.pointers[0].outcome, 'VERIFICATION_UNAVAILABLE');
  assert.ok(validateSnapshot(minimal({ governance: { drift_report: 'x' } })).warnings.some((w) => /drift_report is not an object/.test(w)));
});

// ---- R4-1: out-of-order drift evidence -------------------------------------

test('R4-1 drift: an older report never overwrites newer evidence; Dec 18 DRIFT then Dec 16 CHECKED stays drifted with the Dec 18 time', () => {
  const docs = [{ id: 'D', copies: [{ repo: 'r', path: 'p', pinned_revision: 'a1', current_revision: 'a1', diff: '-a\n+b' }] }];
  const dec18 = applyDriftReport(docs, parseDriftReport('at: 2026-12-18T08:00:00Z\nDRIFT copy=r:p\nexit: 1 (DRIFT)'));
  const c18 = dec18[0].copies[0];
  assert.deepEqual([c18.condition, c18.last_verified, c18.evidence_at, c18.diff], ['DRIFT', '2026-12-18T08:00:00.000Z', '2026-12-18T08:00:00.000Z', '-a\n+b']);
  const warnings = [];
  const ignored = [];
  const after = applyDriftReport(dec18, parseDriftReport('at: 2026-12-16T08:00:00Z\nCHECKED copy=r:p\nexit: 0 (CLEAN)'), { warnings, ignored })[0].copies[0];
  assert.deepEqual(after, c18, 'the older CHECKED changed nothing: condition, diff and last_verified stay');
  assert.deepEqual(ignored, ['r:p']);
  assert.ok(warnings.some((w) => /older than the evidence already applied/.test(w)), warnings.join());
  const now = Date.parse('2026-12-19T00:00:00Z');
  const v = validateSnapshot(minimal({ governance: { documents: [{ id: 'D', copies: [after] }], drift_report: { exit: 0, at: '2026-12-16T08:00:00Z', covered: ['r:p'], ignored } } }));
  const copy = governanceRows(v.snapshot, now)[0].copies[0];
  assert.ok(copy.flags.includes('drifted'), copy.flags.join());
  assert.equal(copy.last_verified, '2026-12-18T08:00:00.000Z');
  assert.equal(copy.evidence_at, '2026-12-18T08:00:00.000Z');
  assert.ok(v.warnings.some((w) => /older than evidence already applied for 1 copy/.test(w)), v.warnings.join());
  // A copy written before evidence_at existed: its last_verified is the bar.
  const legacy = [{ id: 'D', copies: [{ repo: 'r', path: 'p', condition: 'DRIFT', last_verified: '2026-12-18T08:00:00Z', diff: 'x' }] }];
  assert.deepEqual(applyDriftReport(legacy, parseDriftReport('at: 2026-12-16T08:00:00Z\nCHECKED copy=r:p\nexit: 0'))[0].copies[0], legacy[0].copies[0]);
  // Newer evidence still applies and clears. The same instant with a
  // different result keeps every problem and is marked conflicted (round 5).
  const dec19 = applyDriftReport(dec18, parseDriftReport('at: 2026-12-19T08:00:00Z\nCHECKED copy=r:p\nexit: 0 (CLEAN)'))[0].copies[0];
  assert.deepEqual([dec19.condition, dec19.last_verified, dec19.evidence_at, 'diff' in dec19], [null, '2026-12-19T08:00:00.000Z', '2026-12-19T08:00:00.000Z', false]);
  const same = applyDriftReport(dec18, parseDriftReport('at: 2026-12-18T09:00:00+01:00\nDRIFT copy=r:p\nPIN_MISMATCH copy=r:p\nexit: 1'))[0].copies[0];
  assert.deepEqual([same.conditions, same.evidence_conflict], [['DRIFT', 'PIN_MISMATCH'], 'conflicted']);
  // "In step" needs current evidence: a check older than the newest evidence
  // is unverified. Since round 5 it also needs revision evidence that binds.
  const H40 = 'a1'.padEnd(40, '0');
  const bound = { doc: null, canonical_sha: H40, recorded_sha: H40, copy_sha: H40 };
  const behind = { repo: 'r', path: 'p', pinned_revision: H40, current_revision: H40, last_verified: '2026-12-18T00:00:00Z', evidence_at: '2026-12-18T08:00:00Z', evidence_revisions: bound };
  const flags = (c) => governanceRows(validateSnapshot(minimal({ governance: { documents: [{ id: 'D', canonical: { repo: 'c', path: 'D.md', revision: H40 }, copies: [c] }] } })).snapshot, now)[0].copies[0].flags;
  assert.deepEqual(flags(behind), ['unverified']);
  assert.deepEqual(flags({ ...behind, last_verified: '2026-12-18T08:00:00Z' }), [], 'current, bound evidence: in step');
});

test('R4-1 builder: a drift export older than the evidence in the config leaves that copy unchanged and is recorded', () => withTmp((dir) => {
  writeTmp(join(dir, 'drift.txt'), 'at: 2026-12-16T08:00:00Z\nCHECKED copy=r2:a.md\nCHECKED copy=r3:b.md\nexit: 0 (CLEAN)\n');
  const newer = { repo: 'r2', path: 'a.md', condition: 'DRIFT', conditions: ['DRIFT'], diff: '-a\n+b', last_verified: '2026-12-18T08:00:00Z', evidence_at: '2026-12-18T08:00:00Z' };
  const older = { repo: 'r3', path: 'b.md', condition: 'DRIFT', last_verified: '2026-12-01T00:00:00Z' };
  const snap = buildSnapshot({ data_class: 'live', governance: { documents: [{ id: 'D', copies: [newer, older] }] }, inputs: { drift_report: { path: 'drift.txt' } } }, { base: dir, now: '2026-12-19T00:00:00Z', useGit: false });
  const [a, b] = snap.governance.documents[0].copies;
  assert.deepEqual(a, newer);
  assert.equal(b.condition, null);
  assert.equal(b.last_verified, '2026-12-16T08:00:00.000Z');
  assert.deepEqual(snap.governance.drift_report.ignored, ['r2:a.md']);
  assert.equal(snap.sources.find((s) => s.id === 'drift-check').status, 'ok');
  const v = validateSnapshot(snap);
  assert.equal(v.ok, true, v.errors.join());
  assert.ok(v.warnings.some((w) => /older than evidence already applied for 1 copy/.test(w)));
}));

// ---- R4-2: undated latest result -------------------------------------------

test('R4-2 drift: when the newest result is undated the copy is unverified, and the previous valid check is kept as history only', () => {
  const docs = [{ id: 'D', copies: [{ repo: 'r', path: 'p', pinned_revision: 'a1', current_revision: 'a1' }] }];
  const dated = applyDriftReport(docs, parseDriftReport('at: 2026-12-17T08:00:00Z\nCHECKED copy=r:p\nexit: 0'));
  const undated = applyDriftReport(dated, parseDriftReport('CHECKED copy=r:p\nexit: 0'))[0].copies[0];
  assert.equal(undated.last_verified, null);
  assert.equal(undated.previous_verified, '2026-12-17T08:00:00.000Z');
  const twice = applyDriftReport([{ id: 'D', copies: [undated] }], parseDriftReport('CHECKED copy=r:p\nexit: 0'))[0].copies[0];
  assert.equal(twice.previous_verified, '2026-12-17T08:00:00.000Z', 'a second undated run keeps the same history');
  const v = validateSnapshot(minimal({ governance: { documents: [{ id: 'D', copies: [twice] }] } })).snapshot;
  assert.equal(v.governance.documents[0].copies[0].previous_verified, '2026-12-17T08:00:00.000Z');
  assert.deepEqual(governanceRows(v, Date.parse('2026-12-17T09:00:00Z'))[0].copies[0].flags, ['unverified'], 'previous_verified never verifies');
  // An older dated run after the undated one is still ignored.
  assert.deepEqual(applyDriftReport([{ id: 'D', copies: [twice] }], parseDriftReport('at: 2026-12-16T08:00:00Z\nCHECKED copy=r:p\nexit: 0'))[0].copies[0], twice);
  // A newer dated run verifies again and drops the history.
  const again = applyDriftReport([{ id: 'D', copies: [twice] }], parseDriftReport('at: 2026-12-18T08:00:00Z\nCHECKED copy=r:p\nexit: 0'))[0].copies[0];
  assert.equal(again.last_verified, '2026-12-18T08:00:00.000Z');
  assert.equal('previous_verified' in again, false);
  // A copy never verified has no history to keep.
  assert.equal('previous_verified' in applyDriftReport(docs, parseDriftReport('CHECKED copy=r:p\nexit: 0'))[0].copies[0], false);
  const bad = validateSnapshot(minimal({ governance: { documents: [{ id: 'D', copies: [{ repo: 'r', path: 'p', previous_verified: '2026-12-17', evidence_at: 5 }] }] } }));
  assert.equal(bad.snapshot.governance.documents[0].copies[0].previous_verified, null);
  assert.equal(bad.snapshot.governance.documents[0].copies[0].evidence_at, null);
  assert.ok(bad.warnings.some((w) => /previous_verified is not an ISO 8601 time/.test(w)));
});

// ---- R4-3: run-time lines --------------------------------------------------

test('R4-3 drift: every run-time line is validated, and times are compared to the millisecond the wire format allows', () => {
  const docs = [{ id: 'D', copies: [{ repo: 'r', path: 'p' }] }];
  for (const text of [
    'at: 2026-12-17T08:00:00Z\nran_at: not a time\nCHECKED copy=r:p\nexit: 0',
    'at: 2026-12-17T08:00:00Z\ngenerated_at:\nCHECKED copy=r:p\nexit: 0',
    'at: 2026-12-17T08:00:00Z (local)\nCHECKED copy=r:p\nexit: 0',
    'at: 2026-12-17T08:00:00.0001Z\nCHECKED copy=r:p\nexit: 0',
    'at: 2026-12-17T08:00:00.0001Z\nat: 2026-12-17T08:00:00.0002Z\nCHECKED copy=r:p\nexit: 0',
  ]) {
    const rep = parseDriftReport(text);
    assert.equal(rep.exit_problem, 'time', text);
    assert.equal(rep.at, null, text);
    assert.equal(rep.clean, false, text);
    assert.throws(() => applyDriftReport(docs, rep), /unreadable/, text);
  }
  assert.equal(isDriftTime('2026-12-17T08:00:00.123Z'), true);
  assert.equal(isDriftTime('2026-12-17T08:00:00.1234Z'), false);
  assert.equal(parseDriftReport('at: 2026-12-17T08:00:00.123Z\nran_at: 2026-12-17T09:00:00.123+01:00\nexit: 0').at, '2026-12-17T08:00:00.123Z', 'one instant written two ways agrees');
  assert.equal(parseDriftReport('at: 2026-12-17T08:00:00.123Z\nat: 2026-12-17T08:00:00.124Z\nexit: 0').exit_problem, 'conflict');
  // A hand-made report object follows the same rule.
  assert.throws(() => applyDriftReport(docs, { exit: 0, at: '2026-12-17T08:00:00.0001Z', conditions: [], covered: ['r:p'] }), /unreadable/);
  assert.throws(() => applyDriftReport(docs, { exit: 0, at: '2026-12-17', conditions: [], covered: ['r:p'] }), /unreadable/);
});

// ---- R4-4: malformed imported conditions -----------------------------------

test('R4-4 imported drift report: malformed condition entries are an unreadable result, never clean; the label comes from the validated outcome', () => {
  const v = (rep) => validateSnapshot(minimal({ governance: { drift_report: rep } }));
  const rep = (x) => v(x).snapshot.governance.drift_report;
  const sol = v({ exit: 0, clean: true, exit_name: 'CLEAN', conditions: ['DRIFT'] });
  const r = sol.snapshot.governance.drift_report;
  assert.deepEqual([r.clean, r.outcome], [false, 'unreadable']);
  assert.match(driftReportLabel(r), /^result unreadable/);
  assert.ok(sol.warnings.some((w) => /malformed condition entr/.test(w)));
  for (const conditions of [[{ copy: 'r:p' }], [{ condition: '  ', copy: 'r:p' }], [{ condition: 'DRIFT', copy: 7 }], [{ condition: 'DRIFT', doc: {} }], [null], 'DRIFT']) {
    const x = rep({ exit: 1, clean: true, conditions });
    assert.deepEqual([x.outcome, x.clean], ['unreadable', false], JSON.stringify(conditions));
  }
  // The imported exit_name and clean never become the label.
  assert.equal(driftReportLabel(rep({ exit: 1, exit_name: 'CLEAN', clean: true, conditions: [{ condition: 'DRIFT', copy: 'r:p' }] })), 'exit 1: DRIFT');
  assert.equal(driftReportLabel(rep({ exit: 0, exit_name: 'DRIFT', conditions: [] })), 'CLEAN');
  assert.equal(rep({ exit: 0, clean: false, conditions: [] }).clean, true, 'clean follows the validated outcome');
  assert.equal(driftReportLabel(rep({ exit: 0, conditions: [{ condition: 'DRIFT', copy: 'r:p' }] })), 'contradictory result (exit 0 with conditions)');
  assert.equal(driftReportLabel(rep({ exit: 9, exit_name: 'CLEAN' })), 'checker failed (exit 9)');
  assert.equal(driftReportLabel(rep({ exit_name: 'CLEAN', clean: true })), 'result unknown');
  // A parser problem carried in the file is unreadable; a forged outcome is recomputed.
  assert.equal(rep({ exit: null, exit_problem: 'conflict' }).outcome, 'unreadable');
  const forged = rep({ exit: 1, conditions: [{ condition: 'DRIFT', copy: 'r:p' }], outcome: 'clean', problem: 'x' });
  assert.deepEqual([forged.outcome, forged.problem, forged.clean], ['conditions', null, false]);
  // The parser's own output still reads as itself.
  assert.equal(rep(parseDriftReport(DRIFT_REPORT)).outcome, 'conditions');
  assert.equal(rep(parseDriftReport('at: 2026-12-17T08:00:00Z\nexit: 0 (CLEAN)')).outcome, 'clean');
});

// ---- R4-5: thread normalization --------------------------------------------

test('R4-5 request threads: one normalization, so an open thread-7 ask and a resolved threadless ask on one card stay separate on both paths', () => {
  assert.deepEqual([7, ' 7 ', '', '  ', null, {}, true].map(normalizeThread), ['7', '7', null, null, null, null, null]);
  const open7 = req({ id: 'A', card_id: 'k1', thread: 7, status: 'open', created_at: '2026-12-10T00:00:00Z', updated_at: '2026-12-10T00:00:00Z' });
  const resolved = req({ id: 'B', card_id: 'k1', status: 'resolved', created_at: '2026-12-01T00:00:00Z', resolved_at: '2026-12-15T00:00:00Z' });
  const check = (list, path) => {
    assert.equal(list.length, 2, path);
    assert.equal(list.find((x) => x.id === 'A').status, 'open', path);
    assert.equal(list.find((x) => x.id === 'B').status, 'resolved', path);
  };
  check(dedupeRequests([open7, resolved]), 'raw');
  check(dedupeRequests([resolved, open7]), 'raw, reversed');
  const v = validateSnapshot(minimal({ requests: [open7, resolved] }));
  assert.equal(v.snapshot.requests.find((x) => x.id === 'A').thread, '7');
  check(dedupeRequests(v.snapshot.requests), 'validated');
  assert.deepEqual(waitingOnMe(v.snapshot, NOW).mine.map((x) => x.id), ['A']);
  // 7 and "7" are one thread on both paths.
  const text7 = { ...open7, id: 'C', thread: '7' };
  assert.equal(dedupeRequests([open7, text7]).length, 1);
  assert.equal(dedupeRequests(validateSnapshot(minimal({ requests: [open7, text7] })).snapshot.requests).length, 1);
  // A thread that is neither text nor a number warns and is no thread.
  const odd = validateSnapshot(minimal({ requests: [req({ id: 'D', card_id: 'k2', thread: { x: 1 } })] }));
  assert.equal(odd.snapshot.requests[0].thread, null);
  assert.ok(odd.warnings.some((w) => /request D\.thread is not text/.test(w)));
});

// ---- R4-6: approval status -------------------------------------------------

test('R4-6 approval: an explicit "unknown" stays unknown beside claimed "ratified" and complete binding fields; diagnostics are recomputed', () => {
  const gov = (approval) => ({ governance: { documents: [{ id: 'D', canonical: { repo: 'r', path: 'P.md', revision: '2222222' }, approval, copies: [] }] } });
  const ap = (s) => s.governance.documents[0].approval;
  const bound = { document_id: 'D', revision: '2222222', at: '2026-12-01T09:30:00Z', evidence: 'record R-1' };
  const r = validateSnapshot(minimal(gov({ status: 'unknown', claimed: 'ratified', unbound: ['x'], ...bound })));
  assert.deepEqual([ap(r.snapshot).status, ap(r.snapshot).claimed, ap(r.snapshot).unbound], ['unknown', 'ratified', []]);
  assert.ok(r.warnings.some((w) => /a ratification claim beside it is not a ratification/.test(w)));
  assert.ok(governanceRows(r.snapshot, NOW)[0].flags.includes('approval unknown'));
  // Revalidation, a JSON round trip and the live overlay keep it unknown.
  for (const s of [validateSnapshot(r.snapshot).snapshot, parseSnapshotText(JSON.stringify(r.snapshot)).snapshot, applyLiveOverlay(r.snapshot, { cards: [], now: NOW })]) {
    assert.deepEqual([ap(s).status, ap(s).unbound], ['unknown', []]);
  }
  // Ratified only when the record's own status is ratified and it binds.
  assert.equal(ap(validateSnapshot(minimal(gov({ status: 'ratified', ...bound }))).snapshot).status, 'ratified');
  // A claim other than "ratified" is not carried.
  const other = ap(validateSnapshot(minimal(gov({ status: 'unknown', claimed: 'proposed', ...bound }))).snapshot);
  assert.deepEqual(['claimed' in other, 'unbound' in other, other.status], [false, false, 'unknown']);
  // A partly bound claim still lists exactly what is missing.
  const part = ap(validateSnapshot(minimal(gov({ status: 'unknown', claimed: 'ratified', ...bound, evidence: ' ' }))).snapshot);
  assert.deepEqual([part.status, part.unbound], ['unknown', ['evidence reference']]);
});

// ---- R4-7: phase precedence across packet and subject ----------------------

test('R4-7 phase: the packet name decides before the subject; with a blank Commit cell a design packet with a "Code review" subject is design', () => {
  const csv = [
    'Date,Packet,Commit,Subject,Seat,Verdict',
    '12/1/2026 10:00:00,widget-design-r2,,Code review,seat-A,Approve',
    '12/1/2026 10:00:00,widget-r2,,Code review,seat-A,Approve',
    '12/1/2026 10:00:00,widget-impl-r2,,Design review,seat-A,Approve',
    '12/1/2026 10:00:00,widget-r3,,Design review,seat-A,Approve',
    '12/1/2026 10:00:00,widget-design-impl,,Design review,seat-A,Approve',
  ].join('\n');
  const rows = reviewRowsFromLog(csvObjects(csv), { reviewSeats: ['seat-A'], componentFor: () => 'CMP-A' });
  assert.deepEqual(rows.map((x) => x.phase), ['design', 'implementation', 'implementation', 'design', 'implementation']);
});

// ---- Round 5 ---------------------------------------------------------------

import { DRIFT_PROBLEMS, sameRevision, preciseInstant, compareInstants, FUTURE_TOLERANCE_MS } from './dash-schema.js';
import { revisionBound, REVISION_UNBOUND } from './dash-derive.js';

// Invented full hashes: canonical, pinned (recorded; a copy in step pins
// the canonical revision), copy content.
const C40 = 'c0ffee'.padEnd(40, '1');
const P40 = C40;
const X40 = 'face00'.padEnd(40, '3');
const T0 = '2026-12-17T08:00:00Z';
const R5_NOW = Date.parse('2026-12-17T09:00:00Z');
const canon = { repo: 'src', path: 'POLICY.md', revision: C40 };
const r5doc = (copies, canonical = canon) => [{ id: 'D', canonical, copies }];
const r5copy = (extra = {}) => ({ repo: 'r', path: 'p', pinned_revision: P40, current_revision: P40, ...extra });
const checkedLine = (keys = {}) => ['CHECKED copy=r:p', ...Object.entries({ doc: 'src:POLICY.md', canonical_sha: C40, recorded_sha: P40, copy_sha: X40, ...keys }).filter(([, v]) => v != null).map(([k, v]) => `${k}=${v}`)].join(' ');
const driftText = (lines, at = T0, exit = 0) => [`at: ${at}`, ...[].concat(lines), `exit: ${exit}`].join('\n');
// Flags for documents after validation, read at R5_NOW.
const copyFlags = (docs, now = R5_NOW) => {
  const v = validateSnapshot(minimal({ governance: { documents: docs } }));
  assert.equal(v.ok, true, v.errors.join());
  return governanceRows(v.snapshot, now)[0].copies[0].flags;
};

test('R5-1 an unreadable drift report stays unreadable after a JSON round trip, a second validation and the live overlay', () => {
  const unreadableCases = {
    // Sol's two reproductions:
    'exit 0 with a malformed condition entry': { exit: 0, clean: true, exit_name: 'CLEAN', conditions: [{ copy: 'r:p' }] },
    'exit 0 with a parser exit_problem': { exit: 0, clean: true, conditions: [], exit_problem: 'conflict' },
    'conditions null': { exit: 0, clean: true, conditions: null },
    'conditions not a list': { exit: 0, conditions: { condition: 'DRIFT' } },
    'an unknown exit_problem value': { exit: 0, conditions: [], exit_problem: { why: 'x' } },
    'the parser output for two disagreeing run times': parseDriftReport('at: 2026-12-17T08:00:00Z\nat: 2026-12-17T09:00:00Z\nCHECKED copy=r:p\nexit: 0'),
    'the parser output for a bad time line': parseDriftReport('at: 2026-12-17\nCHECKED copy=r:p\nexit: 0'),
  };
  const card = { id: 'k1', title: 'Needs a look', tags: ['needs-me'], updated_at: '2026-12-17T08:00:00Z' };
  for (const [label, rep] of Object.entries(unreadableCases)) {
    const check = (snap, path) => {
      const r = snap.governance.drift_report;
      assert.deepEqual([r.outcome, r.clean], ['unreadable', false], `${label}: ${path}`);
      assert.ok(DRIFT_PROBLEMS.includes(r.exit_problem), `${label}: ${path}: marker ${r.exit_problem}`);
      assert.match(driftReportLabel(r), /^result unreadable \(/, `${label}: ${path}`);
    };
    const first = validateSnapshot(minimal({ governance: { drift_report: rep } }));
    assert.equal(first.ok, true, label);
    check(first.snapshot, 'first reading');
    // A remembered snapshot is stored as JSON and validated again on load
    // (DashboardView); a third reading must not change it either.
    const again = validateSnapshot(JSON.parse(JSON.stringify(first.snapshot)));
    check(again.snapshot, 'JSON round trip and second validation');
    assert.ok(again.warnings.some((w) => /result unreadable, not clean/.test(w)), `${label}: the second reading still warns`);
    check(validateSnapshot(again.snapshot).snapshot, 'third validation');
    // The live overlay validates the merged snapshot once more.
    const overlaid = applyLiveOverlay(again.snapshot, { cards: [card], now: NOW });
    assert.ok(overlaid.requests.some((x) => x.card_id === 'k1'), `${label}: the overlay ran`);
    check(overlaid, 'live overlay');
    check(validateSnapshot(JSON.parse(JSON.stringify(overlaid))).snapshot, 'overlay, then a round trip');
  }
  // The marker is the code, kept as written; the problem text follows it.
  const kept = validateSnapshot(minimal({ governance: { drift_report: { exit: 0, conditions: [{ copy: 'r:p' }, { condition: 'DRIFT', copy: 'r:p' }] } } }));
  const r = kept.snapshot.governance.drift_report;
  assert.deepEqual([r.exit_problem, r.conditions.length], ['conditions', 1]);
  assert.ok(kept.warnings.some((w) => /1 malformed condition entry/.test(w)));
  const back = validateSnapshot(JSON.parse(JSON.stringify(kept.snapshot))).snapshot.governance.drift_report;
  assert.deepEqual([back.exit_problem, back.problem, back.outcome], ['conditions', r.problem, 'unreadable']);
  // exit_problem false is no problem; a readable report stays readable on every pass.
  const fine = validateSnapshot(minimal({ governance: { drift_report: { exit: 0, conditions: [], exit_problem: false } } })).snapshot;
  const fineAgain = applyLiveOverlay(validateSnapshot(JSON.parse(JSON.stringify(fine))).snapshot, { cards: [card], now: NOW });
  assert.deepEqual([fineAgain.governance.drift_report.outcome, fineAgain.governance.drift_report.exit_problem], ['clean', null]);
});

test('R5-7 conditions: omitted with exit 0 is an empty list; null is malformed (unreadable) in the reader and the adapter', () => {
  const rep = (x) => validateSnapshot(minimal({ governance: { drift_report: x } }));
  const omitted = rep({ exit: 0, at: T0 });
  assert.deepEqual([omitted.snapshot.governance.drift_report.outcome, omitted.snapshot.governance.drift_report.conditions], ['clean', []]);
  const omittedFailing = rep({ exit: 1 }).snapshot.governance.drift_report;
  assert.deepEqual([omittedFailing.outcome, driftReportLabel(omittedFailing)], ['conditions', 'exit 1 (no condition lines)']);
  const nul = rep({ exit: 0, conditions: null });
  assert.equal(nul.snapshot.governance.drift_report.outcome, 'unreadable');
  assert.ok(nul.warnings.some((w) => /conditions is null/.test(w)), nul.warnings.join());
  // The adapter follows the same rule for a report object.
  const docs = r5doc([r5copy()]);
  const applied = applyDriftReport(docs, { exit: 0, at: T0, covered: ['r:p'] }, { now: R5_NOW })[0].copies[0];
  assert.equal(applied.last_verified, '2026-12-17T08:00:00.000Z', 'omitted conditions: a clean run');
  for (const conditions of [null, 'DRIFT', [{ copy: 'r:p' }], [null]]) {
    assert.throws(() => applyDriftReport(docs, { exit: 1, at: T0, covered: ['r:p'], conditions }, { now: R5_NOW }), /unreadable/, JSON.stringify(conditions));
  }
});

test('R5-2 in step is bound to the revisions the checker compared: matching, mismatched and missing revisions', () => {
  // The parser reads the CHECKED revision keys, lowercased.
  const parsed = parseDriftReport(driftText(checkedLine({ canonical_sha: C40.toUpperCase() })));
  assert.deepEqual(parsed.checked, [{ copy: 'r:p', doc: 'src:POLICY.md', canonical_sha: C40, recorded_sha: P40, copy_sha: X40 }]);
  assert.deepEqual(parsed.covered, ['r:p']);
  const run = (line, copy = r5copy(), canonical = canon) => applyDriftReport(r5doc([copy], canonical), parseDriftReport(driftText(line)), { now: R5_NOW })[0];
  // Matching: in step, with the compared revisions stored on the copy.
  const match = run(checkedLine());
  assert.deepEqual(match.copies[0].evidence_revisions, { doc: 'src:POLICY.md', canonical_sha: C40, recorded_sha: P40, copy_sha: X40 });
  assert.deepEqual(copyFlags([match]), [], 'matching revisions: in step');
  // The evidence survives a JSON round trip and a second validation.
  const twice = validateSnapshot(JSON.parse(JSON.stringify(validateSnapshot(minimal({ governance: { documents: [match] } })).snapshot)));
  assert.deepEqual(governanceRows(twice.snapshot, R5_NOW)[0].copies[0].flags, []);
  // Mismatched, missing or unusable revisions: checked, never green.
  const unbound = {
    'canonical revision differs': run(checkedLine({ canonical_sha: 'dead00'.padEnd(40, '4') })),
    'recorded (pinned) revision differs': run(checkedLine({ recorded_sha: 'dead00'.padEnd(40, '4') })),
    'older export: no revision keys': run('CHECKED copy=r:p'),
    'only canonical_sha given': run(checkedLine({ recorded_sha: null, copy_sha: null })),
    'a revision that is not a hash': run(checkedLine({ canonical_sha: 'main' })),
    'two CHECKED lines that disagree': run([checkedLine(), checkedLine({ recorded_sha: X40 })]),
    'the snapshot pins another revision now': run(checkedLine(), r5copy({ pinned_revision: X40 })),
    'two full hashes that share a prefix': run(checkedLine(), r5copy(), { ...canon, revision: `${C40.slice(0, 39)}9` }),
    'a short canonical revision that is not a prefix': run(checkedLine(), r5copy(), { ...canon, revision: 'c0ffee2' }),
  };
  for (const [label, d] of Object.entries(unbound)) {
    const flags = copyFlags([d]);
    assert.ok(flags.includes(REVISION_UNBOUND), `${label}: ${flags.join()}`);
    assert.ok(flags.every((f) => f === REVISION_UNBOUND || f === 'pin behind'), `${label}: ${flags.join()}`);
  }
  assert.equal(unbound['older export: no revision keys'].copies[0].evidence_revisions, null);
  // A line naming another document changes nothing on this copy (review
  // round 6 moved document matching before any change; see R6-3).
  assert.deepEqual(run(checkedLine({ doc: 'src:OTHER.md' })).copies[0], r5copy());
  // A short hash in the snapshot matches the full hash it abbreviates (and a
  // short pin is not "behind" a longer form of the same hash).
  assert.deepEqual(copyFlags([run(checkedLine(), r5copy({ pinned_revision: P40.slice(0, 7) }), { ...canon, revision: C40.slice(0, 10) })]), []);
  // The rule itself.
  assert.equal(sameRevision(C40, C40.toUpperCase()), true);
  assert.equal(sameRevision(C40, `${C40.slice(0, 39)}9`), false, 'two full hashes compare exactly');
  assert.equal(sameRevision(C40.slice(0, 7), C40), true);
  assert.equal(sameRevision('c0ffee2', C40), false);
  assert.equal(sameRevision(null, C40), false);
  // Imported evidence is type-checked: a bad hash never binds and warns.
  const forged = validateSnapshot(minimal({ governance: { documents: [{ ...match, copies: [{ ...match.copies[0], evidence_revisions: { canonical_sha: 'HEAD', recorded_sha: P40 } }] }] } }));
  assert.ok(forged.warnings.some((w) => /evidence_revisions\.canonical_sha is not a commit hash/.test(w)));
  assert.equal(revisionBound(forged.snapshot.governance.documents[0], forged.snapshot.governance.documents[0].copies[0]), false);
  // A copy with no evidence record at all (written before round 5) is unbound.
  assert.deepEqual(copyFlags(r5doc([r5copy({ last_verified: T0 })])), [REVISION_UNBOUND]);
  // PIN_MISMATCH from the real checker is manifest-wide (declared=, actual=,
  // no copy=): it is a report condition that attaches to no copy.
  const manifest = parseDriftReport(driftText(['PIN_MISMATCH declared=1111111 actual=2222222', checkedLine()], T0, 1));
  assert.deepEqual([manifest.conditions.length, manifest.conditions[0].copy], [1, undefined]);
  const mdoc = applyDriftReport(r5doc([r5copy()]), manifest, { now: R5_NOW })[0];
  assert.deepEqual(mdoc.copies[0].conditions, []);
  assert.equal(driftReportLabel(validateSnapshot(minimal({ governance: { drift_report: manifest } })).snapshot.governance.drift_report), 'exit 1: PIN_MISMATCH');
  // The synthetic demo shows both: a bound copy in step, an older-export copy unbound.
  const demo = Object.fromEntries(governanceRows(load(), NOW).map((x) => [x.id, x]));
  assert.deepEqual(demo['DOC-POLICY'].copies[0].flags, []);
  assert.deepEqual(demo['DOC-API'].copies[0].flags, [REVISION_UNBOUND]);
});

test('R5-3 same-instant results: an identical replay changes nothing; a disagreeing one keeps the problem and is marked conflicted', () => {
  const bound = applyDriftReport(r5doc([r5copy()]), parseDriftReport(driftText(checkedLine())), { now: R5_NOW });
  const conflicted = [];
  const replay = applyDriftReport(bound, parseDriftReport(driftText(checkedLine())), { now: R5_NOW, conflicted });
  assert.deepEqual(replay, bound, 'identical replay');
  assert.deepEqual(conflicted, []);
  // Sol's case: a dated DRIFT, then a CHECKED at the same instant.
  const drift = applyDriftReport(r5doc([r5copy({ diff: '-a\n+b' })]), parseDriftReport(driftText('DRIFT copy=r:p', T0, 1)), { now: R5_NOW });
  const warnings = [];
  const after = applyDriftReport(drift, parseDriftReport(driftText(checkedLine())), { now: R5_NOW, conflicted, warnings })[0];
  const c = after.copies[0];
  assert.deepEqual([c.condition, c.conditions, c.diff, c.evidence_conflict, c.evidence_revisions], ['DRIFT', ['DRIFT'], '-a\n+b', 'conflicted', null]);
  assert.deepEqual(conflicted, ['r:p']);
  assert.ok(warnings.some((w) => /disagrees with evidence of the same time/.test(w)));
  const flags = copyFlags([after]);
  assert.ok(flags.includes('drifted') && flags.includes('evidence conflicted'), flags.join());
  // The other order: CHECKED, then DRIFT at the same instant.
  const other = applyDriftReport(bound, parseDriftReport(driftText('DRIFT copy=r:p', '2026-12-17T09:00:00+01:00', 1)), { now: R5_NOW })[0].copies[0];
  assert.deepEqual([other.conditions, other.evidence_conflict], [['DRIFT'], 'conflicted']);
  // Two clean results that compared different revisions disagree too.
  const revs = applyDriftReport(bound, parseDriftReport(driftText(checkedLine({ recorded_sha: X40 }))), { now: R5_NOW })[0];
  assert.deepEqual([revs.copies[0].conditions, revs.copies[0].evidence_revisions, revs.copies[0].evidence_conflict], [[], null, 'conflicted']);
  assert.deepEqual(copyFlags([revs]), ['evidence conflicted']);
  // The marker survives validation; a newer run replaces it.
  const v = validateSnapshot(JSON.parse(JSON.stringify(validateSnapshot(minimal({ governance: { documents: [revs] } })).snapshot)));
  assert.equal(v.snapshot.governance.documents[0].copies[0].evidence_conflict, 'conflicted');
  const newer = applyDriftReport([revs], parseDriftReport(driftText(checkedLine(), '2026-12-17T08:30:00Z')), { now: R5_NOW })[0];
  assert.equal('evidence_conflict' in newer.copies[0], false);
  assert.deepEqual(copyFlags([newer]), []);
  // An unknown imported marker reads as conflicted.
  const odd = validateSnapshot(minimal({ governance: { documents: r5doc([r5copy({ last_verified: T0, evidence_conflict: 'maybe' })]) } }));
  assert.equal(odd.snapshot.governance.documents[0].copies[0].evidence_conflict, 'conflicted');
});

test('R5-4 future check times are flagged, never current, and never become the evidence cutoff', () => {
  const ahead = '2026-12-18T00:00:00Z'; // 15 hours after R5_NOW
  const future = [];
  const warnings = [];
  const prior = r5copy({ last_verified: T0, evidence_at: T0, evidence_revisions: { doc: 'src:POLICY.md', canonical_sha: C40, recorded_sha: P40, copy_sha: X40 } });
  const d = applyDriftReport(r5doc([prior]), parseDriftReport(driftText(checkedLine(), ahead)), { now: R5_NOW, future, warnings })[0];
  const c = d.copies[0];
  assert.deepEqual([c.last_verified, c.previous_verified, c.future_verified, c.evidence_at], [null, T0, '2026-12-18T00:00:00.000Z', T0]);
  assert.deepEqual(future, ['r:p']);
  assert.ok(warnings.some((w) => /dated in the future/.test(w)));
  const flags = copyFlags([d]);
  assert.ok(flags.includes('future check time') && flags.includes('unverified'), flags.join());
  // A future-dated DRIFT still keeps the problem.
  const drift = applyDriftReport(r5doc([r5copy()]), parseDriftReport(driftText('DRIFT copy=r:p', ahead, 1)), { now: R5_NOW })[0].copies[0];
  assert.deepEqual([drift.conditions, drift.last_verified], [['DRIFT'], null]);
  // Within the tolerance a run is current.
  const near = new Date(R5_NOW + FUTURE_TOLERANCE_MS - 60000).toISOString();
  const ok = applyDriftReport(r5doc([r5copy()]), parseDriftReport(driftText(checkedLine(), near)), { now: R5_NOW })[0];
  assert.equal(ok.copies[0].last_verified, near);
  assert.deepEqual(copyFlags([ok]), []);
  // A stored future time never blocks a correctly dated report.
  const stuck = r5copy({ condition: 'DRIFT', conditions: ['DRIFT'], evidence_at: '2027-01-01T00:00:00Z', last_verified: '2027-01-01T00:00:00Z' });
  const ignored = [];
  const fixed = applyDriftReport(r5doc([stuck]), parseDriftReport(driftText(checkedLine())), { now: R5_NOW, ignored })[0];
  assert.deepEqual(ignored, []);
  assert.deepEqual([fixed.copies[0].condition, fixed.copies[0].last_verified, fixed.copies[0].evidence_at], [null, '2026-12-17T08:00:00.000Z', '2026-12-17T08:00:00.000Z']);
  // The reader: an imported future last_verified is flagged, even when bound.
  const imported = copyFlags(r5doc([{ ...prior, last_verified: '2027-01-01T00:00:00Z', evidence_at: '2027-01-01T00:00:00Z' }]));
  assert.ok(imported.includes('future check time') && imported.includes('unverified'), imported.join());
  // A later correct run clears future_verified.
  const later = applyDriftReport([d], parseDriftReport(driftText(checkedLine(), '2026-12-17T08:45:00Z')), { now: R5_NOW })[0];
  assert.equal('future_verified' in later.copies[0], false);
  assert.deepEqual(copyFlags([later]), []);
});

test('R5-5 stored sub-millisecond times keep their precision; a same-millisecond report is ambiguous and keeps the problem', () => {
  const fine = '2026-12-17T08:00:00.0009Z';
  assert.deepEqual(preciseInstant(fine), [Date.parse(T0), 900000]);
  assert.equal(compareInstants(preciseInstant(fine), preciseInstant('2026-12-17T08:00:00.000Z')), 1);
  assert.equal(compareInstants(preciseInstant('2026-12-17T09:00:00.0009+01:00'), preciseInstant(fine)), 0);
  // Sol's case: legacy DRIFT evidence at .0009Z, then a report at .000Z.
  const legacy = r5copy({ condition: 'DRIFT', conditions: ['DRIFT'], diff: '-a\n+b', last_verified: fine, evidence_at: fine });
  const conflicted = [];
  const c = applyDriftReport(r5doc([legacy]), parseDriftReport(driftText(checkedLine(), '2026-12-17T08:00:00.000Z')), { now: R5_NOW, conflicted })[0].copies[0];
  assert.deepEqual([c.conditions, c.diff, c.evidence_conflict, c.last_verified, c.evidence_at], [['DRIFT'], '-a\n+b', 'ambiguous', fine, fine]);
  assert.deepEqual(conflicted, ['r:p']);
  const flags = copyFlags(r5doc([c]));
  assert.ok(flags.includes('drifted') && flags.includes('evidence order ambiguous'), flags.join());
  // Agreeing results in an undecidable order are still marked (conservative).
  const clean = r5copy({ last_verified: fine, evidence_at: fine, evidence_revisions: { doc: 'src:POLICY.md', canonical_sha: C40, recorded_sha: P40, copy_sha: X40 } });
  const same = applyDriftReport(r5doc([clean]), parseDriftReport(driftText(checkedLine(), '2026-12-17T08:00:00.000Z')), { now: R5_NOW })[0].copies[0];
  assert.equal(same.evidence_conflict, 'ambiguous');
  // A report in an earlier millisecond is older; one in a later millisecond is newer.
  const ignored = [];
  assert.deepEqual(applyDriftReport(r5doc([legacy]), parseDriftReport(driftText(checkedLine(), '2026-12-17T07:59:59.999Z')), { now: R5_NOW, ignored })[0].copies[0], legacy);
  assert.deepEqual(ignored, ['r:p']);
  const next = applyDriftReport(r5doc([c]), parseDriftReport(driftText(checkedLine(), '2026-12-17T08:00:00.001Z')), { now: R5_NOW })[0];
  assert.deepEqual([next.copies[0].condition, 'evidence_conflict' in next.copies[0]], [null, false]);
  assert.deepEqual(copyFlags([next]), []);
  // The reader compares last_verified and evidence_at at full precision too.
  const behind = r5copy({ last_verified: '2026-12-17T08:00:00.000Z', evidence_at: '2026-12-17T08:00:00.0005Z', evidence_revisions: clean.evidence_revisions });
  assert.ok(copyFlags(r5doc([behind])).includes('unverified'));
});

test('R5 builder: conflicted and future-dated copies are recorded in drift_report and the reader warns', () => withTmp((dir) => {
  writeTmp(join(dir, 'same.txt'), `at: ${T0}\n${checkedLine()}\nexit: 0 (CLEAN)\n`);
  const drifted = r5copy({ condition: 'DRIFT', conditions: ['DRIFT'], last_verified: T0, evidence_at: T0 });
  const cfg = (file) => ({ data_class: 'live', governance: { documents: r5doc([drifted]) }, inputs: { drift_report: { path: file } } });
  const snap = buildSnapshot(cfg('same.txt'), { base: dir, now: '2026-12-17T09:00:00Z', useGit: false });
  assert.deepEqual([snap.governance.drift_report.conflicted, snap.governance.documents[0].copies[0].conditions], [['r:p'], ['DRIFT']]);
  const v = validateSnapshot(snap);
  assert.equal(v.ok, true, v.errors.join());
  assert.ok(v.warnings.some((w) => /disagreed with, or could not be ordered against, evidence of the same time for 1 copy/.test(w)), v.warnings.join());
  writeTmp(join(dir, 'ahead.txt'), `at: 2026-12-18T00:00:00Z\n${checkedLine()}\nexit: 0 (CLEAN)\n`);
  const ahead = buildSnapshot(cfg('ahead.txt'), { base: dir, now: '2026-12-17T09:00:00Z', useGit: false });
  assert.deepEqual(ahead.governance.drift_report.future, ['r:p']);
  assert.equal(ahead.governance.documents[0].copies[0].future_verified, '2026-12-18T00:00:00.000Z');
  assert.ok(validateSnapshot(ahead).warnings.some((w) => /dated in the future; it verified none of 1 copy/.test(w)));
}));

// ---- Round 6 ---------------------------------------------------------------

import { COPY_CONDITIONS, UNRECOGNIZED_CONDITION, conflictNote } from './dash-derive.js';
import { DRIFT_STATE_FIELDS, carryDriftState } from './dash-adapters.js';

// A copy whose current CHECKED evidence is bound: in step unless something
// else is wrong.
const R6_REVS = { doc: 'src:POLICY.md', canonical_sha: C40, recorded_sha: P40, copy_sha: X40 };
const r6bound = (extra = {}) => r5copy({ last_verified: T0, evidence_at: T0, evidence_revisions: R6_REVS, ...extra });
const r6rows = (docs, now = R5_NOW) => {
  const v = validateSnapshot(minimal({ governance: { documents: docs } }));
  assert.equal(v.ok, true, v.errors.join());
  return { rows: governanceRows(v.snapshot, now), warnings: v.warnings, snapshot: v.snapshot };
};

test('R6-1 a condition the reader does not recognize is flagged on the copy and never in step', () => {
  assert.deepEqual(copyFlags(r5doc([r6bound()])), [], 'the baseline copy is in step');
  // Sol's reproduction: current, bound evidence and conditions ["NEW_CONDITION"].
  const { rows } = r6rows(r5doc([r6bound({ conditions: ['NEW_CONDITION'] })]));
  const c = rows[0].copies[0];
  assert.deepEqual([c.flags, c.unrecognized_conditions], [[UNRECOGNIZED_CONDITION], ['NEW_CONDITION']]);
  assert.ok(rows[0].flags.includes(UNRECOGNIZED_CONDITION), 'the document carries the flag too');
  // The legacy single `condition` field, beside known ones, and lowercase text.
  assert.ok(copyFlags(r5doc([r6bound({ condition: 'SOMETHING_ELSE' })])).includes(UNRECOGNIZED_CONDITION));
  const mixed = r6rows(r5doc([r6bound({ conditions: ['DRIFT', 'brand_new'] })])).rows[0].copies[0];
  assert.ok(mixed.flags.includes('drifted') && mixed.flags.includes(UNRECOGNIZED_CONDITION), mixed.flags.join());
  assert.deepEqual(mixed.unrecognized_conditions, ['BRAND_NEW']);
  // Every known copy condition is recognized, in any case.
  for (const name of COPY_CONDITIONS) {
    for (const text of [name, name.toLowerCase()]) {
      const f = copyFlags(r5doc([r6bound({ conditions: [text] })]));
      assert.ok(!f.includes(UNRECOGNIZED_CONDITION) && f.length > 0, `${text}: ${f.join()}`);
    }
  }
  // Through the adapter: a dated run reports a new condition name for the copy.
  const applied = applyDriftReport(r5doc([r5copy()]), parseDriftReport(driftText('NEW_CONDITION doc=src:POLICY.md copy=r:p detail=x', T0, 1)), { now: R5_NOW });
  assert.deepEqual(applied[0].copies[0].conditions, ['NEW_CONDITION']);
  assert.deepEqual(copyFlags(applied), [UNRECOGNIZED_CONDITION]);
  // The view tones the flag as bad and names the conditions (static check).
  const view = readFileSync(new URL('../dashboard/GovernanceView.jsx', import.meta.url), 'utf8');
  assert.match(view, /\[UNRECOGNIZED_CONDITION\]: 'bad'/);
  assert.match(view, /unrecognized_conditions\.join/);
});

test('R6-2 rebuild: the full applied drift state is carried forward, so an ignored older export changes nothing', () => withTmp((dir) => {
  const now = '2026-12-17T09:00:00Z';
  writeTmp(join(dir, 'drift1.txt'), `at: ${T0}\nDRIFT doc=src:POLICY.md copy=r:p\nMISSING_COPY doc=src:POLICY.md copy=r:q\nexit: 1 (DRIFT)\n`);
  writeTmp(join(dir, 'drift2.txt'), `at: ${T0}\n${checkedLine()}\nexit: 0 (CLEAN)\n`);
  const older = '2026-12-16T08:00:00Z';
  writeTmp(join(dir, 'older.txt'), `at: ${older}\n${checkedLine()}\n${checkedLine().replace('copy=r:p', 'copy=r:q')}\nexit: 0 (CLEAN)\n`);
  const base = { data_class: 'live', governance: { documents: r5doc([r5copy({ diff: '-a\n+b' }), r5copy({ path: 'q' })]) } };
  const build = (inputs, config = base) => buildSnapshot({ ...config, inputs }, { base: dir, now, useGit: false });
  // Build 1: DRIFT on r:p, MISSING_COPY on r:q.
  const snap1 = build({ drift_report: { path: 'drift1.txt' } });
  writeTmp(join(dir, 'snap1.json'), JSON.stringify(snap1));
  // Build 2 from build 1: a CHECKED at the same instant disagrees with the DRIFT.
  const snap2 = build({ previous_snapshot: { path: 'snap1.json' }, drift_report: { path: 'drift2.txt' } });
  writeTmp(join(dir, 'snap2.json'), JSON.stringify(snap2));
  const state = (snap) => {
    const v = validateSnapshot(JSON.parse(JSON.stringify(snap)));
    assert.equal(v.ok, true, v.errors.join());
    const copies = v.snapshot.governance.documents[0].copies;
    return {
      fields: JSON.parse(JSON.stringify(copies.map((c) => Object.fromEntries(DRIFT_STATE_FIELDS.filter((f) => c[f] !== undefined).map((f) => [f, c[f]]))))),
      flags: governanceRows(v.snapshot, R5_NOW)[0].copies.map((c) => c.flags),
    };
  };
  const before = state(snap2);
  assert.ok(before.flags[0].includes('drifted') && before.flags[0].includes('evidence conflicted'), before.flags[0].join());
  assert.ok(before.flags[1].includes('missing'), before.flags[1].join());
  assert.deepEqual([before.fields[0].diff, before.fields[0].evidence_conflict, before.fields[1].present], ['-a\n+b', 'conflicted', false]);
  // Build 3 from build 2 with an older export: ignored for both copies, state unchanged.
  const snap3 = build({ previous_snapshot: { path: 'snap2.json' }, drift_report: { path: 'older.txt' } });
  assert.deepEqual([...snap3.governance.drift_report.ignored].sort(), ['r:p', 'r:q']);
  assert.deepEqual(state(snap3), before, 'builder carry: the state and the flags are unchanged');
  // The documented manual procedure: copy every DRIFT_STATE_FIELDS field of
  // each copy from the last snapshot into the config. Same result.
  const manual = { ...base, governance: { documents: r5doc(base.governance.documents[0].copies.map((c, i) => {
    const next = { ...c };
    for (const f of DRIFT_STATE_FIELDS) delete next[f];
    return { ...next, ...before.fields[i] };
  })) } };
  const snap4 = build({ drift_report: { path: 'older.txt' } }, manual);
  assert.deepEqual([...snap4.governance.drift_report.ignored].sort(), ['r:p', 'r:q']);
  assert.deepEqual(state(snap4), before, 'manual carry: the state and the flags are unchanged');
  // A newer export that names r:p only under another document changes nothing and is recorded.
  writeTmp(join(dir, 'foreign.txt'), `at: 2026-12-17T08:30:00Z\n${checkedLine({ doc: 'src:OTHER.md' })}\nexit: 0 (CLEAN)\n`);
  const snap5 = build({ previous_snapshot: { path: 'snap2.json' }, drift_report: { path: 'foreign.txt' } });
  assert.deepEqual(snap5.governance.drift_report.unmatched, ['r:p']);
  assert.deepEqual(state(snap5), before, 'a foreign-document export leaves the state unchanged');
  // Without the carried state the older export is applied: the guard above is real.
  const bare = state(build({ drift_report: { path: 'older.txt' } }));
  assert.ok(!bare.flags[0].includes('drifted'), bare.flags[0].join());
  // A previous snapshot that cannot be read or does not validate stops the build.
  writeTmp(join(dir, 'broken.json'), '{ not json');
  writeTmp(join(dir, 'wrong-kind.json'), JSON.stringify({ ...snap2, kind: 'something-else' }));
  for (const p of ['broken.json', 'wrong-kind.json', 'absent.json', '']) {
    assert.throws(() => build({ previous_snapshot: { path: p }, drift_report: { path: 'older.txt' } }), (e) => e.code === 'previous-unreadable', p);
  }
}));

test('R6-2 carryDriftState: every state field is carried or removed; newer config evidence and unmatched copies are kept', () => {
  const prevCopy = {
    repo: 'r', path: 'p', pinned_revision: 'old-pin', condition: 'DRIFT', conditions: ['DRIFT'], drift_detail: [{ condition: 'DRIFT', copy: 'r:p' }],
    diff: '-a\n+b', present: false, last_verified: null, previous_verified: T0, evidence_at: T0, future_verified: '2026-12-18T00:00:00.000Z',
    evidence_revisions: null, evidence_conflict: 'ambiguous',
  };
  const cfgCopy = r5copy({ evidence_revisions: R6_REVS, required: false });
  const { documents, carried } = carryDriftState(r5doc([cfgCopy, r5copy({ path: 'other' })]), [{ id: 'D', copies: [prevCopy] }, { id: 'E', copies: [{ repo: 'r', path: 'other', condition: 'DRIFT' }] }]);
  const c = documents[0].copies[0];
  for (const f of DRIFT_STATE_FIELDS) assert.deepEqual(c[f], prevCopy[f], f);
  assert.deepEqual([c.pinned_revision, c.required], [P40, false], 'definitions come from the config');
  assert.deepEqual(documents[0].copies[1], r5copy({ path: 'other' }), 'a copy of another document is not matched');
  assert.deepEqual(carried, ['D r:p']);
  // A field the previous copy lacks is removed from the config copy.
  const dropped = carryDriftState(r5doc([r5copy({ diff: 'stale', evidence_conflict: 'conflicted' })]), r5doc([r5copy({ conditions: [] })])).documents[0].copies[0];
  assert.deepEqual(['diff' in dropped, 'evidence_conflict' in dropped, dropped.conditions], [false, false, []]);
  // Config evidence strictly newer than the previous snapshot's is kept.
  const newer = r5copy({ evidence_at: '2026-12-17T08:30:00Z', last_verified: '2026-12-17T08:30:00Z', conditions: [] });
  assert.deepEqual(carryDriftState(r5doc([newer]), r5doc([prevCopy])).documents[0].copies[0], newer);
});

test('R6-3 document matching comes before any change: a CHECKED or condition naming another document changes nothing on this copy', () => {
  // Sol's reproduction: DRIFT and a diff on the src:POLICY.md copy, then a newer CHECKED for src:OTHER.md.
  const drifted = r5copy({ condition: 'DRIFT', conditions: ['DRIFT'], diff: '-a\n+b', last_verified: T0, evidence_at: T0 });
  const later = '2026-12-17T08:30:00Z';
  const unmatched = [];
  const warnings = [];
  const foreign = applyDriftReport(r5doc([drifted]), parseDriftReport(driftText(checkedLine({ doc: 'src:OTHER.md' }), later)), { now: R5_NOW, unmatched, warnings })[0];
  assert.deepEqual(foreign.copies[0], drifted);
  assert.ok(copyFlags([foreign]).includes('drifted'));
  // The copy left unchanged is recorded, so a checker that spells the
  // document differently from the config shows up instead of going quiet.
  assert.deepEqual(unmatched, ['r:p']);
  assert.ok(warnings.some((w) => /named it only under another document; not applied/.test(w)), warnings.join());
  const rep = validateSnapshot(minimal({ governance: { documents: [foreign], drift_report: { exit: 0, at: later, unmatched } } }));
  assert.deepEqual(rep.snapshot.governance.drift_report.unmatched, ['r:p']);
  assert.ok(rep.warnings.some((w) => /named 1 copy only under another document/.test(w)), rep.warnings.join());
  // A copy the run matched for its own document is not unmatched.
  const none = [];
  applyDriftReport(r5doc([drifted]), parseDriftReport(driftText(checkedLine(), later)), { now: R5_NOW, unmatched: none });
  assert.deepEqual(none, []);
  // A condition line for another document does not attach either.
  const otherDrift = applyDriftReport(r5doc([r6bound()]), parseDriftReport(driftText('DRIFT doc=src:OTHER.md copy=r:p', later, 1)), { now: R5_NOW })[0];
  assert.deepEqual(otherDrift.copies[0], r6bound());
  // Two documents with a copy at the same path: only the named document's copy changes.
  const both = [
    { id: 'A', canonical: canon, copies: [drifted] },
    { id: 'B', canonical: { repo: 'src', path: 'OTHER.md', revision: C40 }, copies: [drifted] },
  ];
  const bothUnmatched = [];
  const [a, b] = applyDriftReport(both, parseDriftReport(driftText(checkedLine({ doc: 'src:OTHER.md' }), later)), { now: R5_NOW, unmatched: bothUnmatched });
  assert.deepEqual(a.copies[0], drifted);
  assert.deepEqual(bothUnmatched, [], 'applied to the other document\'s copy, so not unmatched');
  assert.deepEqual([b.copies[0].conditions, b.copies[0].last_verified, 'diff' in b.copies[0]], [[], '2026-12-17T08:30:00.000Z', false]);
  // A doc that is present but blank, or not text in a report object, names no document.
  const blank = applyDriftReport(r5doc([drifted]), parseDriftReport(driftText(checkedLine({ doc: '' }), later)), { now: R5_NOW })[0];
  assert.deepEqual(blank.copies[0], drifted);
  const objectDoc = applyDriftReport(r5doc([drifted]), { exit: 0, at: later, covered: ['r:p'], checked: [{ copy: 'r:p', doc: { id: 'x' }, canonical_sha: C40, recorded_sha: P40 }] }, { now: R5_NOW })[0];
  assert.deepEqual(objectDoc.copies[0], drifted);
  // A report object's `covered` list does not stand in for a line naming another document.
  const listed = applyDriftReport(r5doc([drifted]), { exit: 0, at: later, covered: ['r:p'], checked: [{ copy: 'r:p', doc: 'src:OTHER.md' }] }, { now: R5_NOW })[0];
  assert.deepEqual(listed.copies[0], drifted);
  // A line with no doc still applies (older exports), and so does the matching doc.
  const docless = applyDriftReport(r5doc([drifted]), parseDriftReport(driftText('CHECKED copy=r:p', later)), { now: R5_NOW })[0];
  assert.deepEqual(docless.copies[0].conditions, []);
  const mine = applyDriftReport(r5doc([drifted]), parseDriftReport(driftText(checkedLine(), later)), { now: R5_NOW })[0];
  assert.deepEqual(copyFlags([mine]), []);
});

test('R6-4 a supplied but malformed evidence document id invalidates the binding, on every reading', () => {
  for (const doc of [{ id: 'src:POLICY.md' }, '', '   ', 5, ['src:POLICY.md']]) {
    const { rows, warnings, snapshot } = r6rows(r5doc([r6bound({ evidence_revisions: { ...R6_REVS, doc } })]));
    assert.deepEqual(rows[0].copies[0].flags, [REVISION_UNBOUND], JSON.stringify(doc));
    assert.ok(warnings.some((w) => /evidence_revisions\.doc is blank or not text/.test(w)), JSON.stringify(doc));
    const stored = snapshot.governance.documents[0].copies[0].evidence_revisions;
    assert.deepEqual([stored.doc, stored.doc_invalid], [null, true]);
    // A JSON round trip and a second validation keep the marker.
    const again = validateSnapshot(JSON.parse(JSON.stringify(snapshot)));
    assert.equal(again.snapshot.governance.documents[0].copies[0].evidence_revisions.doc_invalid, true);
    assert.deepEqual(governanceRows(again.snapshot, R5_NOW)[0].copies[0].flags, [REVISION_UNBOUND]);
  }
  // The reader refuses a malformed doc read directly, without the validator.
  const d = { canonical: canon };
  assert.equal(revisionBound(d, { pinned_revision: P40, evidence_revisions: { ...R6_REVS, doc: { id: 'x' } } }), false);
  assert.equal(revisionBound(d, { pinned_revision: P40, evidence_revisions: { ...R6_REVS, doc: '' } }), false);
  // An omitted doc, and the matching one, still bind.
  assert.equal(revisionBound(d, { pinned_revision: P40, evidence_revisions: { ...R6_REVS, doc: undefined } }), true);
  assert.equal(revisionBound(d, { pinned_revision: P40, evidence_revisions: R6_REVS }), true);
});

test('R6-5 full revisions that disagree with each other fail the binding even when each matches the short pin', () => {
  const short = C40.slice(0, 7);
  const A = short.padEnd(40, 'a');
  const B = short.padEnd(40, 'b');
  const doc = (canonRev) => ({ canonical: { ...canon, revision: canonRev } });
  const copy = (pin, canonical_sha, recorded_sha) => ({ pinned_revision: pin, evidence_revisions: { doc: 'src:POLICY.md', canonical_sha, recorded_sha } });
  // Sol's reproduction: a short canonical revision and pin, two different full hashes.
  assert.equal(revisionBound(doc(short), copy(short, A, B)), false);
  assert.deepEqual(copyFlags(r5doc([r6bound({ pinned_revision: short, evidence_revisions: { ...R6_REVS, canonical_sha: A, recorded_sha: B } })], { ...canon, revision: short })), [REVISION_UNBOUND]);
  // A full pin that disagrees with the full canonical_sha, both extending the short canonical revision.
  assert.equal(revisionBound(doc(short), copy(B, A, B)), false);
  // When the full revisions agree, the short forms still bind.
  assert.equal(revisionBound(doc(short), copy(short, A, A)), true);
  assert.deepEqual(copyFlags(r5doc([r6bound({ pinned_revision: short, evidence_revisions: { ...R6_REVS, canonical_sha: A, recorded_sha: A } })], { ...canon, revision: short })), []);
  // A pin that is really behind: the checker's two revisions differ as the snapshot's do. Bound, and flagged pin behind.
  assert.equal(revisionBound({ canonical: canon }, copy(X40, C40, X40)), true);
  assert.deepEqual(copyFlags(r5doc([r6bound({ pinned_revision: X40, evidence_revisions: { ...R6_REVS, recorded_sha: X40 } })])), ['pin behind']);
});

test('R6-6 the future-time cutoff is compared at full precision in the reader and the adapter', () => {
  const limitIso = new Date(R5_NOW + FUTURE_TOLERANCE_MS).toISOString(); // 09:05:00.000Z
  const past = limitIso.replace('.000Z', '.000000001Z'); // one nanosecond past the limit
  assert.equal(isIsoDateTime(past), true);
  // The reader: one nanosecond past the limit is a future check time; the limit itself is not.
  const at = (v) => copyFlags(r5doc([r6bound({ last_verified: v, evidence_at: v })]));
  assert.ok(at(past).includes('future check time') && at(past).includes('unverified'), at(past).join());
  assert.deepEqual(at(limitIso), []);
  const evidenceOnly = copyFlags(r5doc([r6bound({ evidence_at: past })]));
  assert.ok(evidenceOnly.includes('future check time'), evidenceOnly.join());
  // The adapter: a stored time one nanosecond past the limit never becomes the cutoff.
  const stuck = r5copy({ condition: 'DRIFT', conditions: ['DRIFT'], last_verified: past, evidence_at: past });
  const ignored = [];
  const fixed = applyDriftReport(r5doc([stuck]), parseDriftReport(driftText(checkedLine(), '2026-12-17T08:30:00Z')), { now: R5_NOW, ignored })[0];
  assert.deepEqual(ignored, []);
  assert.deepEqual([fixed.copies[0].conditions, fixed.copies[0].evidence_at], [[], '2026-12-17T08:30:00.000Z']);
  // A stored time exactly at the limit is still a valid cutoff.
  const atLimit = r5copy({ condition: 'DRIFT', conditions: ['DRIFT'], last_verified: limitIso, evidence_at: limitIso });
  const kept = [];
  applyDriftReport(r5doc([atLimit]), parseDriftReport(driftText(checkedLine(), '2026-12-17T08:30:00Z')), { now: R5_NOW, ignored: kept });
  assert.deepEqual(kept, ['r:p']);
});

test('R6-7 the drift card and the reader warning do not call an undecidable order a disagreement', () => {
  assert.equal(conflictNote(1), 'disagreed with, or could not be ordered against, same-time evidence for 1 copy (problems kept)');
  assert.match(conflictNote(2), /for 2 copies/);
  // The ambiguous case end to end: agreeing results in an undecidable order.
  const fine = '2026-12-17T08:00:00.0009Z';
  const conflicted = [];
  const docs = applyDriftReport(r5doc([r6bound({ last_verified: fine, evidence_at: fine })]), parseDriftReport(driftText(checkedLine(), '2026-12-17T08:00:00.000Z')), { now: R5_NOW, conflicted });
  assert.equal(docs[0].copies[0].evidence_conflict, 'ambiguous');
  const v = validateSnapshot(minimal({ governance: { documents: docs, drift_report: { exit: 0, at: '2026-12-17T08:00:00.000Z', conflicted } } }));
  assert.ok(v.warnings.some((w) => /disagreed with, or could not be ordered against, evidence of the same time for 1 copy/.test(w)), v.warnings.join());
  const view = readFileSync(new URL('../dashboard/GovernanceView.jsx', import.meta.url), 'utf8');
  assert.match(view, /conflictNote\(rep\.conflicted\.length\)/);
  assert.doesNotMatch(view, /disagreed with same-time evidence/);
});

test('R6-8 drift-check outputs: DRIFT reason=pin not on canonical attaches to the copy; REMOTE_MISMATCH repo=<repo> attaches to none', () => {
  // An unreachable pin is DRIFT with a reason.
  const pin = parseDriftReport(driftText('DRIFT doc=src:POLICY.md copy=r:p reason=pin not on canonical', T0, 1));
  assert.deepEqual([pin.conditions[0].condition, pin.conditions[0].reason, pin.conditions[0].copy], ['DRIFT', 'pin not on canonical', 'r:p']);
  const pinned = applyDriftReport(r5doc([r6bound()]), pin, { now: R5_NOW })[0];
  const pc = pinned.copies[0];
  assert.deepEqual([pc.conditions, pc.drift_detail[0].reason], [['DRIFT'], 'pin not on canonical']);
  const pf = copyFlags([pinned]);
  assert.ok(pf.includes('drifted') && !pf.includes(UNRECOGNIZED_CONDITION), pf.join());
  // A copy repo with the wrong origin is REMOTE_MISMATCH repo=<repo>: a report condition on no copy.
  const remote = parseDriftReport(driftText(['REMOTE_MISMATCH repo=r', checkedLine()], T0, 7));
  assert.deepEqual([remote.exit, remote.conditions.length, remote.conditions[0].repo, remote.conditions[0].copy], [7, 1, 'r', undefined]);
  const rdocs = applyDriftReport(r5doc([r5copy()]), remote, { now: R5_NOW });
  assert.deepEqual([rdocs[0].copies[0].conditions, rdocs[0].copies[0].condition], [[], null]);
  assert.ok(!copyFlags(rdocs).includes(UNRECOGNIZED_CONDITION));
  const rep = validateSnapshot(minimal({ governance: { documents: rdocs, drift_report: remote } })).snapshot.governance.drift_report;
  assert.deepEqual([rep.outcome, driftReportLabel(rep)], ['conditions', 'exit 7: REMOTE_MISMATCH']);
  // Alone, with no CHECKED line, it changes no copy.
  const alone = applyDriftReport(r5doc([r6bound()]), parseDriftReport(driftText('REMOTE_MISMATCH repo=r', T0, 7)), { now: R5_NOW });
  assert.deepEqual(alone[0].copies[0], r6bound());
  // Both in one run: the exit follows the checker's precedence; the label names both.
  const both = parseDriftReport(driftText(['DRIFT doc=src:POLICY.md copy=r:p reason=pin not on canonical', 'REMOTE_MISMATCH repo=r'], T0, 1));
  const bothDocs = applyDriftReport(r5doc([r5copy()]), both, { now: R5_NOW });
  assert.deepEqual(bothDocs[0].copies[0].conditions, ['DRIFT']);
  assert.equal(driftReportLabel(validateSnapshot(minimal({ governance: { drift_report: both } })).snapshot.governance.drift_report), 'exit 1: DRIFT, REMOTE_MISMATCH');
});

// ------------------------------------------- drift-check contract (real) ----

// Contract test (risk register J04: no real drift-check output had been
// parsed). The four dash-drift-sample-*.txt files are reports written by
// the drift checker itself, from its fixtures, copied here unchanged. Each
// runs through parseDriftReport, applyDriftReport and the reader
// (governanceRows) against a snapshot whose revisions match the reports'
// canonical_sha and recorded_sha (spec "Governance"; adapter guide "Drift
// check").
const CT_CANON = 'c6e365c054fc0eb77342b198ead19dd702ae303a';
const CT_COPY = '5fde7e760350003ede75dd7eb4828501bbf578cc';
const CT_AT = '2026-12-20T12:08:59.000Z';
const CT_NOW = Date.parse('2026-12-20T12:15:00Z'); // shortly after the reports' at:
const CT_PATH = 'docs/GOVERNED-DOC.md';
const CT_DOC = `src:${CT_PATH}`;
const ctFixture = (name) => readFileSync(new URL(`./dash-drift-sample-${name}.txt`, import.meta.url), 'utf8');
// One governed document with four copies; every copy pins `rev`, which is
// also the canonical revision.
const ctDocs = (rev = CT_CANON, extra = {}) => [{
  id: 'GOVERNED-DOC',
  canonical: { repo: 'src', path: CT_PATH, revision: rev },
  copies: ['copy-a', 'copy-b', 'copy-c', 'copy-side'].map((repo) => ({ repo, path: CT_PATH, pinned_revision: rev, ...(extra[repo] || {}) })),
}];
const ctRows = (documents, report) => {
  const v = validateSnapshot(minimal({ generated_at: new Date(CT_NOW).toISOString(), governance: { documents, drift_report: report } }));
  assert.equal(v.ok, true, v.errors.join());
  const row = governanceRows(v.snapshot, CT_NOW)[0];
  return { snap: v.snapshot, row, copies: Object.fromEntries(row.copies.map((c) => [c.repo, c])) };
};
const ctRun = (name, docs = ctDocs()) => {
  const report = parseDriftReport(ctFixture(name));
  const opts = { now: CT_NOW, ignored: [], conflicted: [], future: [], unmatched: [], warnings: [] };
  const applied = applyDriftReport(docs, report, opts);
  for (const k of ['ignored', 'conflicted', 'future', 'unmatched', 'warnings']) assert.deepEqual(opts[k], [], `${name}: opts.${k}`);
  const byRepo = Object.fromEntries(applied[0].copies.map((c) => [c.repo, c]));
  return { report, applied, byRepo, ...ctRows(applied, report) };
};
const CT_REVS = { doc: CT_DOC, canonical_sha: CT_CANON, recorded_sha: CT_CANON, copy_sha: CT_COPY };
// A copy the run checked with no condition: verified at the run's time,
// revisions stored, bound to the snapshot, shown in step (no flags).
const ctInStep = (run, repo) => {
  const c = run.byRepo[repo];
  assert.deepEqual([c.condition, c.conditions, c.last_verified, c.evidence_at], [null, [], CT_AT, CT_AT], repo);
  assert.deepEqual(c.evidence_revisions, CT_REVS, repo);
  assert.equal(revisionBound(run.applied[0], c), true, repo);
  assert.deepEqual(run.copies[repo].flags, [], `${repo}: ${run.copies[repo].flags.join()}`);
};
// A copy the run did not name: left exactly as it was, so not verified.
const ctUntouched = (run, repo, docs = ctDocs()) => {
  assert.deepEqual(run.byRepo[repo], docs[0].copies.find((c) => c.repo === repo), repo);
  assert.ok(run.copies[repo].flags.includes('unverified'), repo);
};

test('drift-check contract: clean report, every listed copy checked, revision bound, in step', () => {
  const run = ctRun('clean');
  assert.deepEqual([run.report.exit, run.report.exit_name, run.report.at, run.report.clean, run.report.exit_problem], [0, 'CLEAN', CT_AT, true, null]);
  assert.deepEqual(run.report.conditions, []);
  assert.deepEqual(run.report.checked.map((e) => e.copy), [`copy-a:${CT_PATH}`, `copy-b:${CT_PATH}`]);
  for (const e of run.report.checked) assert.deepEqual({ ...e, copy: undefined }, { ...CT_REVS, copy: undefined });
  ctInStep(run, 'copy-a');
  ctInStep(run, 'copy-b');
  // Copies the run did not list are not covered by it (enrollment is not evidence).
  ctUntouched(run, 'copy-c');
  ctUntouched(run, 'copy-side');
  assert.equal(driftReportLabel(run.snap.governance.drift_report), 'CLEAN');
});

test('drift-check contract: drift report, copy-c drifted, copy-a and copy-b in step', () => {
  const run = ctRun('drift');
  assert.deepEqual([run.report.exit, run.report.exit_name, run.report.at, run.report.clean], [1, 'DRIFT', CT_AT, false]);
  assert.deepEqual(run.report.conditions, [{ doc: CT_DOC, copy: `copy-c:${CT_PATH}`, condition: 'DRIFT' }]);
  const c = run.byRepo['copy-c'];
  assert.deepEqual([c.condition, c.conditions, c.last_verified, c.evidence_revisions], ['DRIFT', ['DRIFT'], CT_AT, null]);
  assert.deepEqual(run.copies['copy-c'].flags, ['drifted']);
  ctInStep(run, 'copy-a');
  ctInStep(run, 'copy-b');
  ctUntouched(run, 'copy-side');
  assert.ok(run.row.flags.includes('drifted'), 'the document shows the drift');
  assert.equal(driftReportLabel(run.snap.governance.drift_report), 'exit 1: DRIFT');
});

test('drift-check contract: unreachable pin is DRIFT with reason "pin not on canonical", never green; copy-a in step', () => {
  const run = ctRun('unreachable-pin');
  assert.deepEqual([run.report.exit, run.report.exit_name, run.report.at], [1, 'DRIFT', CT_AT]);
  assert.deepEqual(run.report.conditions, [{ doc: CT_DOC, copy: `copy-side:${CT_PATH}`, reason: 'pin not on canonical', condition: 'DRIFT' }]);
  const side = run.byRepo['copy-side'];
  assert.deepEqual([side.conditions, side.drift_detail[0].reason, side.last_verified], [['DRIFT'], 'pin not on canonical', CT_AT]);
  const flags = run.copies['copy-side'].flags;
  assert.ok(flags.includes('drifted'), flags.join());
  assert.ok(flags.length > 0 && !flags.includes(UNRECOGNIZED_CONDITION), `never green, and DRIFT is a known condition: ${flags.join()}`);
  ctInStep(run, 'copy-a');
  ctUntouched(run, 'copy-b');
  ctUntouched(run, 'copy-c');
});

test('drift-check contract: config error is a feed failure; nothing verified, nothing cleared', () => {
  const report = parseDriftReport(ctFixture('config-error'));
  // The CONFIG_ERROR: line is a message, not a copy condition.
  assert.deepEqual([report.exit, report.exit_name, report.at, report.clean, report.exit_problem], [9, 'CONFIG_ERROR', CT_AT, false, null]);
  assert.deepEqual([report.conditions, report.checked, report.covered], [[], [], []]);
  // Prior state: copy-a verified earlier, copy-c drifted earlier.
  const earlier = '2026-12-19T12:00:00Z';
  const docs = ctDocs(CT_CANON, {
    'copy-a': { last_verified: earlier, evidence_at: earlier, evidence_revisions: CT_REVS },
    'copy-c': { condition: 'DRIFT', conditions: ['DRIFT'], last_verified: earlier, evidence_at: earlier, diff: '-a\n+b' },
  });
  const before = structuredClone(docs);
  assert.throws(() => applyDriftReport(docs, report, { now: CT_NOW }), /did not complete \(exit 9 CONFIG_ERROR\); copies left unchanged/);
  assert.deepEqual(docs, before, 'no copy changed');
  // The reader shows the failure and keeps the earlier state as it was.
  const { snap, copies } = ctRows(docs, report);
  assert.equal(snap.governance.drift_report.outcome, 'failed');
  assert.equal(driftReportLabel(snap.governance.drift_report), 'checker failed (exit 9)');
  assert.deepEqual(copies['copy-c'].flags, ['drifted'], 'the earlier drift is not cleared');
  assert.equal(copies['copy-a'].last_verified, earlier, 'nothing newly verified');
  assert.ok(copies['copy-b'].flags.includes('unverified') && copies['copy-side'].flags.includes('unverified'));
});

test('drift-check contract: snapshot revisions that differ from the report: checked, revision unbound', () => {
  const other = 'b'.repeat(40);
  const docs = ctDocs(other);
  const run = ctRun('clean', docs);
  for (const repo of ['copy-a', 'copy-b']) {
    const c = run.byRepo[repo];
    assert.deepEqual([c.conditions, c.last_verified, c.evidence_revisions], [[], CT_AT, CT_REVS], repo);
    assert.equal(revisionBound(run.applied[0], c), false, repo);
    assert.deepEqual(run.copies[repo].flags, [REVISION_UNBOUND], repo);
  }
  ctUntouched(run, 'copy-c', docs);
  assert.ok(run.row.flags.includes(REVISION_UNBOUND), 'the document is not shown in step');
});

// ------------------------------------------------ calendar-day deadlines ----

// Risk register C06: the board stores due dates as YYYY-MM-DD and they were
// dropped. Spec "Calendar-day fields": a calendar day falls due at the end of
// that day in the viewer's local time. Expectations are built with local
// Date constructors, so these hold in any time zone.
import { deadlineTime, isCalendarDay } from './dash-schema.js';
import { fmtDate } from '../dashboard/format.js';

const localMs = (y, mo, d, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();

test('C06 calendar day: deadline and next_milestone.due keep YYYY-MM-DD; impossible or partial dates are refused', () => {
  assert.equal(isCalendarDay('2026-12-24'), true);
  for (const bad of ['2026-02-30', '2026-12-24T09:00', '2026-12', ' 2026-12-24', '2026-12-24Z', 20261224, null]) assert.equal(isCalendarDay(bad), false, String(bad));
  const r = validateSnapshot(minimal({
    requests: [req({ id: 'A', deadline: '2026-12-24' }), req({ id: 'B', deadline: '2026-02-30' }), req({ id: 'C', deadline: '2026-12-24T09:00' }), req({ id: 'D', deadline: '2026-12-24T09:00:00Z' })],
    components: [{ id: 'X', next_milestone: { label: 'ship', due: '2026-12-31' } }, { id: 'Y', next_milestone: { label: 'ship', due: '2026-13-01' } }],
  }));
  assert.equal(r.ok, true, r.errors.join());
  assert.deepEqual(r.snapshot.requests.map((x) => x.deadline), ['2026-12-24', null, null, '2026-12-24T09:00:00Z']);
  assert.deepEqual(r.snapshot.components.map((c) => c.next_milestone.due), ['2026-12-31', null]);
  assert.ok(!r.warnings.some((w) => /request A\.deadline|component X/.test(w)), r.warnings.join());
  assert.ok(r.warnings.some((w) => /request B\.deadline is not an ISO 8601 time or a calendar date/.test(w)), r.warnings.join());
  // Other time fields still refuse a date alone (spec "Field types").
  assert.equal(validateSnapshot(minimal({ requests: [req({ id: 'E', created_at: '2026-12-24' })] })).snapshot.requests[0].created_at, null);
});

test('C06 calendar day: falls due at the end of that local day; overdue only after it', () => {
  assert.equal(deadlineTime('2026-12-24'), localMs(2026, 12, 25) - 1);
  assert.equal(deadlineTime('2026-12-31'), localMs(2027, 1, 1) - 1, 'year rollover');
  assert.equal(deadlineTime('2026-12-24T09:00:00Z'), Date.parse('2026-12-24T09:00:00Z'));
  assert.ok(Number.isNaN(deadlineTime('2026-02-30')) && Number.isNaN(deadlineTime(null)));
  const snap = validateSnapshot(minimal({ requests: [req({ id: 'A', created_at: '2026-12-01T00:00:00Z', deadline: '2026-12-24' })] })).snapshot;
  const at = (now) => waitingOnMe(snap, now).mine[0];
  const lastMs = at(localMs(2026, 12, 24, 23, 59, 59, 999));
  assert.deepEqual([lastMs.overdue, lastMs.deadline, lastMs.deadline_ms], [false, '2026-12-24', localMs(2026, 12, 25) - 1], 'due, not overdue, on the day itself');
  assert.equal(at(localMs(2026, 12, 24, 0, 0)).overdue, false, 'not overdue at the start of the day (no UTC-midnight reading)');
  const next = at(localMs(2026, 12, 25, 0, 0));
  assert.deepEqual([next.overdue, next.score.urgency], [true, 100], 'overdue once the local day is over');
  assert.equal(at(localMs(2026, 12, 24, 12)).score.urgency, 80, 'less than a day left at local noon');
});

test('C06 calendar day: ordering and merging use the end-of-day instant; the day is kept as given', () => {
  const card = (id, deadline) => req({ id, card_id: 'k1', deadline, created_at: '2026-12-01T00:00:00Z' });
  // Two days: the earlier day wins and stays a calendar day.
  const [days] = dedupeRequests([card('a', '2026-12-26'), card('b', '2026-12-24')]);
  assert.equal(days.deadline, '2026-12-24');
  // A timed deadline earlier on the same local day comes first.
  const nine = new Date(localMs(2026, 12, 24, 9)).toISOString();
  assert.equal(dedupeRequests([card('a', '2026-12-24'), card('b', nine)])[0].deadline, nine);
  // A timed deadline later than the day's end does not.
  const lateNext = new Date(localMs(2026, 12, 25, 9)).toISOString();
  assert.equal(dedupeRequests([card('a', lateNext), card('b', '2026-12-24')])[0].deadline, '2026-12-24');
  // Ranking: the nearer calendar day ranks first.
  const snap = validateSnapshot(minimal({ requests: [req({ id: 'far', deadline: '2026-12-30', created_at: '2026-12-20T00:00:00Z' }), req({ id: 'near', deadline: '2026-12-24', created_at: '2026-12-20T00:00:00Z' })] })).snapshot;
  const mine = waitingOnMe(snap, localMs(2026, 12, 23, 12)).mine;
  assert.deepEqual(mine.map((r) => [r.id, r.score.urgency]), [['near', 50], ['far', 5]]);
});

test('C06 calendar day: a board card due date survives the board adapter and the validator, and is shown as that day', () => {
  const rows = requestsFromBoard([{ id: 'k7', title: 'Sign off', tags: ['needs-me'], due: '2026-12-24', created_at: '2026-12-01T00:00:00Z' }]);
  assert.equal(rows[0].deadline, '2026-12-24');
  const v = validateSnapshot(minimal({ requests: rows }));
  assert.equal(v.snapshot.requests[0].deadline, '2026-12-24');
  assert.ok(!v.warnings.some((w) => /deadline/.test(w)), v.warnings.join());
  // Display: the date alone, on that day, in any zone.
  assert.equal(fmtDate('2026-12-24'), new Date(2026, 11, 24).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  assert.notEqual(fmtDate('2026-12-24'), fmtDate('2026-12-23'));
  // The view's "overdue by" reads the reader's deadline instant, not Date.parse of the text.
  const view = readFileSync(new URL('../dashboard/OverviewView.jsx', import.meta.url), 'utf8');
  assert.match(view, /now - r\.deadline_ms/);
  assert.doesNotMatch(view, /Date\.parse\(r\.deadline\)/);
});

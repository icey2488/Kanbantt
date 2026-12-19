// Pure derivations over a validated dashboard snapshot (see dash-schema.js).
// Nothing here fetches, writes or guesses: every number traces back to rows in
// the snapshot, and a number with no rows behind it comes back as null so the
// views can print "unknown" instead of a zero that looks like a fact.

import { LIFECYCLE, SEVERITIES, EDGE_KINDS } from './dash-schema.js';

const DAY = 86400000;
const HOUR = 3600000;
const t = (v) => (v ? Date.parse(v) : NaN);
const ok = (n) => Number.isFinite(n);

// ---------------------------------------------------------------- feeds ----

// Each source lists the topics it covers ("requests", "reviews", "findings",
// "repos", "governance", "cards", "components", "events"). A topic with no
// covering source is 'missing'; one whose only sources failed is 'error'; one
// older than its source's stale_after_hours (default 24) is 'stale'.
export function feedState(snap, topic, now = Date.now()) {
  const covering = snap.sources.filter((s) => Array.isArray(s.covers) && s.covers.includes(topic));
  if (!covering.length) return { state: 'missing', sources: [] };
  const usable = covering.filter((s) => s.status === 'ok' || s.status === 'partial');
  if (!usable.length) return { state: 'error', sources: covering };
  const staleCount = usable.filter((s) => isStale(s, now)).length;
  // A fresh feed does not mask a stale one covering the same topic: one stale
  // feed among fresh ones makes the topic partial (review round 1).
  const partial = staleCount > 0 || usable.some((s) => s.status === 'partial') || usable.length < covering.length;
  return { state: staleCount === usable.length ? 'stale' : (partial ? 'partial' : 'ok'), sources: covering };
}

export function isStale(source, now = Date.now()) {
  const at = t(source.fetched_at);
  if (!ok(at)) return true; // no fetch time = cannot vouch for freshness
  const hours = ok(source.stale_after_hours) ? source.stale_after_hours : 24;
  return now - at > hours * HOUR;
}

export function sourceHealth(snap, now = Date.now()) {
  return snap.sources.map((s) => ({
    ...s,
    stale: isStale(s, now),
    // A fetch time ahead of this device's clock (by more than 5 minutes) is
    // flagged instead of showing a negative age.
    clock_skew: ok(t(s.fetched_at)) && t(s.fetched_at) - now > 5 * 60000,
    age_hours: ok(t(s.fetched_at)) ? Math.max(0, Math.round((now - t(s.fetched_at)) / HOUR)) : null,
  }));
}

// --------------------------------------------------------------- groups ----

// A group and its ancestors, nearest first. Stops at a repeat, so a parent
// cycle (refused by the validator, but this runs on whatever it is given)
// cannot loop.
export function groupAncestors(snap, groupId) {
  const parent = new Map(snap.groups.map((g) => [g.id, g.parent || null]));
  const out = [];
  const seen = new Set();
  let g = groupId;
  while (g && !seen.has(g)) { seen.add(g); out.push(g); g = parent.get(g) || null; }
  return out;
}

// ------------------------------------------------------------ dependencies --

// Reverse dependency index: who depends on X. Work dependencies come from
// component.depends_on; runtime/data edges also make a downstream consumer.
export function dependents(snap) {
  const rev = new Map(snap.components.map((c) => [c.id, new Set()]));
  for (const c of snap.components) for (const d of c.depends_on) rev.get(d)?.add(c.id);
  // Edges of an unknown kind are drawn but never read as a dependency.
  for (const e of snap.edges) if (EDGE_KINDS.includes(e.kind) && rev.has(e.from) && rev.has(e.to)) rev.get(e.from).add(e.to);
  return rev;
}

// Components transitively unblocked by settling something that affects `ids`.
export function downstreamOf(snap, ids) {
  const rev = dependents(snap);
  const seen = new Set();
  const queue = [...ids];
  while (queue.length) {
    const id = queue.shift();
    for (const n of rev.get(id) || []) if (!seen.has(n) && !ids.includes(n)) { seen.add(n); queue.push(n); }
  }
  return [...seen];
}

// ------------------------------------------------------------- requests -----

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Stable identity for "the same ask seen in two places". A board card id wins
// (a board escalation and a status-log row can both point at the same card);
// otherwise the first source+ref; otherwise the normalized question text;
// otherwise the request's own id.
export function requestKey(r) {
  if (r.card_id) return `card:${r.card_id}`;
  const s = r.sources.find((x) => x.source && x.ref);
  if (s) return `src:${s.source}:${s.ref}`;
  const q = norm(r.question);
  return q ? `q:${q}` : `id:${r.id}`;
}

const MIN_Q = 12; // shorter questions ("Approve?") are too generic to match on

// Merge duplicates. Later evidence wins for status: a copy resolved after the
// newest open sighting resolves the whole request (so a refresh clears it),
// while a re-raise after a resolution reopens it. On equal times the resolved
// copy wins (minute-precision logs often tie).
export function dedupeRequests(requests) {
  const groups = new Map();
  for (const r of requests) {
    const k = requestKey(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  // Question matching is a fallback only, for a group that carries no card
  // id (review round 1). Two groups with different explicit card ids never
  // merge, whatever their questions say. A group without a card id folds
  // into the one card group that asks the same question; a group with no
  // identity at all may also fold into the one source group that does. Two
  // or more candidates is ambiguous, and nothing is merged.
  const qOf = (list) => new Set(list.map((r) => norm(r.question)).filter((q) => q.length > MIN_Q));
  const entries = [...groups.entries()].map(([k, list]) => ({ k, list, qs: qOf(list) }));
  for (const g of entries) {
    if (g.k.startsWith('card:') || !g.qs.size || !groups.has(g.k)) continue;
    const shares = (h) => h !== g && groups.has(h.k) && [...g.qs].some((q) => h.qs.has(q));
    let cands = entries.filter((h) => h.k.startsWith('card:') && shares(h));
    if (!cands.length && (g.k.startsWith('q:') || g.k.startsWith('id:'))) cands = entries.filter((h) => h.k.startsWith('src:') && shares(h));
    if (cands.length !== 1) continue;
    groups.get(cands[0].k).push(...g.list);
    groups.delete(g.k);
  }
  const out = [];
  for (const [key, list] of groups) {
    const stamp = (r) => Math.max(t(r.resolved_at) || 0, t(r.updated_at) || 0, t(r.created_at) || 0);
    const sorted = [...list].sort((a, b) => stamp(b) - stamp(a) || (b.status === 'resolved') - (a.status === 'resolved'));
    const latest = sorted[0];
    const firstSeen = Math.min(...list.map((r) => t(r.created_at)).filter(ok));
    const deadlines = list.map((r) => t(r.deadline)).filter(ok);
    const pick = (f) => sorted.find((r) => r[f] && (!Array.isArray(r[f]) || r[f].length))?.[f];
    out.push({
      ...latest,
      key,
      status: latest.status,
      created_at: ok(firstSeen) ? new Date(firstSeen).toISOString() : latest.created_at,
      deadline: deadlines.length ? new Date(Math.min(...deadlines)).toISOString() : null,
      question: pick('question') || latest.question,
      options: pick('options') || [],
      recommendation: pick('recommendation') || null,
      requester: pick('requester') || null,
      doc: pick('doc') || null,
      branch: pick('branch') || null,
      assignee: pick('assignee') || null,
      affects: [...new Set(list.flatMap((r) => r.affects))],
      sources: dedupeSources(list.flatMap((r) => r.sources)),
      duplicates: list.length - 1,
    });
  }
  return out;
}

function dedupeSources(list) {
  const seen = new Set();
  return list.filter((s) => {
    const k = `${s.source}|${s.ref}|${s.url || ''}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function isOwner(snap, assignee) {
  if (!assignee) return false;
  const ids = [snap.owner.id, ...(Array.isArray(snap.owner.aliases) ? snap.owner.aliases : [])].map(norm);
  return ids.includes(norm(assignee));
}

// Urgency + impact + age, each capped so one factor can't swamp the others.
// Returned with its parts so the view can say why something ranks first.
export function scoreRequest(r, unblocks, now = Date.now()) {
  const due = t(r.deadline);
  let urgency = 0;
  if (ok(due)) {
    const left = due - now;
    if (left < 0) urgency = 100;
    else if (left < DAY) urgency = 80;
    else if (left < 3 * DAY) urgency = 50;
    else if (left < 7 * DAY) urgency = 25;
    else urgency = 5;
  }
  const impact = Math.min(40, 10 * (r.affects.length + unblocks.length)) + (r.kind === 'blocker' ? 10 : 0);
  const created = t(r.created_at);
  const ageDays = ok(created) ? (now - created) / DAY : 0;
  const age = Math.min(30, Math.round(ageDays * 2));
  return { total: urgency + impact + age, urgency, impact, age };
}

// The Overview's lead section. Requests explicitly assigned to the owner go in
// `mine`, ranked; open asks with no assignee go to `uncertain` (never guessed
// onto the owner); open blockers that belong to someone else go to `general`.
export function waitingOnMe(snap, now = Date.now()) {
  const all = dedupeRequests(snap.requests);
  const open = all.filter((r) => r.status === 'open');
  const enrich = (r) => {
    const unblocks = downstreamOf(snap, r.affects);
    const score = scoreRequest(r, unblocks, now);
    const created = t(r.created_at);
    return {
      ...r, unblocks, score,
      waiting_ms: ok(created) ? now - created : null,
      overdue: ok(t(r.deadline)) && t(r.deadline) < now,
    };
  };
  const rank = (a, b) => b.score.total - a.score.total || (a.waiting_ms == null) - (b.waiting_ms == null) || (b.waiting_ms || 0) - (a.waiting_ms || 0);
  const mine = open.filter((r) => isOwner(snap, r.assignee)).map(enrich).sort(rank);
  const uncertain = open.filter((r) => !r.assignee || norm(r.assignee) === 'unknown').map(enrich).sort(rank);
  const general = open.filter((r) => r.assignee && norm(r.assignee) !== 'unknown' && !isOwner(snap, r.assignee) && r.kind === 'blocker').map(enrich).sort(rank);
  const resolved = all.filter((r) => r.status === 'resolved');
  return { mine, uncertain, general, resolved, duplicatesMerged: all.reduce((n, r) => n + r.duplicates, 0) };
}

// ------------------------------------------------------------- lifecycle ----

// Stage comes only from explicit, dated evidence. A component with a "merged"
// record but no "built" record is still shown as merged (the record is real),
// with the missing earlier stage flagged rather than back-filled.
export function lifecycle(component, now = Date.now()) {
  const stages = Object.fromEntries(LIFECYCLE.map((s) => [s, null]));
  for (const e of component.evidence) {
    if (!LIFECYCLE.includes(e.kind)) continue;
    const prev = stages[e.kind];
    if (!prev || t(e.at) > t(prev.at)) stages[e.kind] = e;
  }
  let current = null;
  for (const s of LIFECYCLE) if (stages[s]) current = s;
  const gaps = current ? LIFECYCLE.slice(0, LIFECYCLE.indexOf(current)).filter((s) => !stages[s]) : [];
  const since = current ? t(stages[current].at) : NaN;
  return {
    stage: current, // null = no lifecycle evidence = "unknown", never "designed"
    stages,
    gaps,
    time_in_stage_ms: ok(since) ? now - since : null,
  };
}

// ---------------------------------------------------------------- rounds ----

// A design round is one distinct revision of one design artifact that went to
// review and came back with a completed verdict. Three seats reviewing the
// same revision is one round. Retries, pending placeholders, errors and
// timeouts, comments, owner notes and job rows never count; they stay in the
// evidence trail with the reason they were excluded. Implementation reviews
// are counted separately. If the review feed is missing, the count is null.
//
// Round identity (review round 1): artifact id + normalized revision, so two
// designs that both call their first revision "R1" are two rounds. An
// implementation revision that is a commit hash is globally unique, so it
// stands alone (two packets on one commit are one round).
//
// Partial, per phase (review round 1): a phase's count is partial when a row
// for it could not be placed (no revision, no artifact, an unclassified
// verdict or seat), when a review row's phase is unknown (both phases), or
// when the review feed is partial or stale (both phases). A count that is not
// partial had complete coverage.
const IS_HASH = /^[0-9a-f]{7,40}$/;
export function reviewRounds(snap, componentId, now = Date.now()) {
  const feed = feedState(snap, 'reviews', now);
  const rows = snap.reviews.filter((r) => r.component === componentId);
  const excluded = [];
  const counted = { design: new Map(), implementation: new Map() };
  const reasons = { design: new Set(), implementation: new Set() };
  const mark = (phase, why) => {
    if (phase === 'design' || phase === 'implementation') reasons[phase].add(why);
    else { reasons.design.add(why); reasons.implementation.add(why); }
  };
  for (const r of rows) {
    if (r.kind === 'unclassified') { mark(r.phase, 'unclassified row'); excluded.push({ row: r, reason: 'unclassified' }); continue; }
    if (r.kind !== 'review') { excluded.push({ row: r, reason: r.kind }); continue; }
    if (r.phase !== 'design' && r.phase !== 'implementation') { mark('unknown', 'review with unknown phase'); excluded.push({ row: r, reason: 'phase unknown' }); continue; }
    const rev = r.revision ? String(r.revision).trim().toLowerCase() : null;
    if (!rev) { mark(r.phase, 'review with no revision'); excluded.push({ row: r, reason: 'no revision recorded' }); continue; }
    const artifact = r.artifact || r.packet || null;
    let key;
    if (r.phase === 'implementation' && IS_HASH.test(rev)) key = `commit:${rev.slice(0, 7)}`;
    else if (artifact) key = `${String(artifact).toLowerCase()}|${rev}`;
    else { mark(r.phase, 'review with no artifact id'); key = `?|${rev}`; }
    const m = counted[r.phase];
    if (!m.has(key)) m.set(key, { key, artifact, revision: r.revision, first_at: r.at, seats: [], rows: [] });
    const round = m.get(key);
    round.rows.push(r);
    if (r.seat && !round.seats.includes(r.seat)) round.seats.push(r.seat);
    if (t(r.at) < t(round.first_at)) round.first_at = r.at;
  }
  if (feed.state === 'partial' || feed.state === 'stale') mark('unknown', `review feed ${feed.state}`);
  const list = (m) => [...m.values()].sort((a, b) => (t(a.first_at) || 0) - (t(b.first_at) || 0));
  const unknown = feed.state === 'missing' || feed.state === 'error';
  return {
    design: unknown ? null : counted.design.size,
    implementation: unknown ? null : counted.implementation.size,
    design_rounds: list(counted.design),
    implementation_rounds: list(counted.implementation),
    excluded,
    partial: { design: reasons.design.size > 0, implementation: reasons.implementation.size > 0 },
    partial_reasons: { design: [...reasons.design], implementation: [...reasons.implementation] },
    feed: feed.state,
  };
}

// ------------------------------------------------------------- findings -----

const CLOSED_DISPOSITIONS = ['fixed', 'rejected', 'no code change', 'accepted risk', 'superseded'];
export const isOpenFinding = (f) => !CLOSED_DISPOSITIONS.includes(norm(f.disposition));

export function openFindings(snap, componentId, now = Date.now()) {
  const feed = feedState(snap, 'findings', now);
  if (feed.state === 'missing' || feed.state === 'error') return { counts: null, rows: [], feed: feed.state };
  const rows = snap.findings.filter((f) => f.component === componentId && isOpenFinding(f));
  const buckets = [...SEVERITIES, 'suggestion'];
  const counts = Object.fromEntries([...buckets, 'unknown'].map((s) => [s, 0]));
  for (const f of rows) counts[buckets.includes(f.severity) ? f.severity : 'unknown'] += 1;
  return { counts, rows, feed: feed.state };
}

// --------------------------------------------------------- component view ---

export function componentActivity(snap, c) {
  const stamps = [
    ...c.evidence.map((e) => ({ at: e.at, what: e.kind, ref: e.ref, source: e.source })),
    ...snap.reviews.filter((r) => r.component === c.id).map((r) => ({ at: r.at, what: `review ${r.kind}`, ref: r.packet, source: r.source })),
    ...snap.findings.filter((f) => f.component === c.id).map((f) => ({ at: f.at, what: `finding ${f.severity}`, ref: f.id, source: f.source })),
    ...snap.cards.filter((k) => k.component === c.id).map((k) => ({ at: k.updated_at, what: 'card', ref: k.id, source: 'board' })),
    ...snap.events.filter((e) => e.component === c.id).map((e) => ({ at: e.at, what: e.kind, ref: e.ref, source: e.source })),
    ...branchesFor(snap, c).map(({ branch, repo }) => ({ at: branch.last_commit_at, what: 'branch', ref: `${repo.id}:${branch.name}`, source: 'git' })),
  ].filter((x) => ok(t(x.at)));
  stamps.sort((a, b) => t(b.at) - t(a.at));
  return stamps;
}

export function branchesFor(snap, c) {
  const out = [];
  for (const repo of snap.repos) {
    for (const b of repo.branches) {
      const linked = (b.linked || []).includes(c.id) || c.aliases.branches.includes(b.name) || c.aliases.branches.includes(`${repo.id}:${b.name}`);
      if (linked) out.push({ repo, branch: b });
    }
  }
  return out;
}

export function componentSummary(snap, c, now = Date.now()) {
  const life = lifecycle(c, now);
  const rounds = reviewRounds(snap, c.id, now);
  const findings = openFindings(snap, c.id, now);
  const activity = componentActivity(snap, c);
  const open = dedupeRequests(snap.requests).filter((r) => r.status === 'open' && r.affects.includes(c.id));
  const blockedBy = c.depends_on.filter((d) => {
    const dep = snap.components.find((x) => x.id === d);
    if (!dep) return true; // dangling dependency is shown as a blocker
    const s = lifecycle(dep, now).stage;
    return !s || LIFECYCLE.indexOf(s) < LIFECYCLE.indexOf('merged');
  });
  return {
    id: c.id,
    life,
    rounds,
    findings,
    last_activity: activity[0] || null,
    activity,
    requests: open,
    blockers: [...open.filter((r) => r.kind === 'blocker' || r.kind === 'decision').map((r) => ({ kind: 'request', id: r.id, label: r.question || r.id })),
      ...blockedBy.map((d) => ({ kind: 'dependency', id: d, label: d }))],
    tests: c.tests && c.tests.status ? c.tests : { status: 'unknown' },
    cards: snap.cards.filter((k) => k.component === c.id || c.aliases.cards.includes(k.id)),
    branches: branchesFor(snap, c),
    docs: c.docs,
  };
}

// --------------------------------------------------------- stale work -------

export function staleWork(snap, now = Date.now(), { componentDays = 14, branchDays = 30 } = {}) {
  const out = [];
  for (const c of snap.components) {
    if (c.planned) continue;
    const life = lifecycle(c, now);
    if (life.stage === 'verified') continue;
    const last = componentActivity(snap, c)[0];
    const idle = last ? now - t(last.at) : null;
    if (idle == null || idle > componentDays * DAY) out.push({ kind: 'component', id: c.id, label: c.name || c.id, idle_ms: idle, stage: life.stage });
  }
  for (const repo of snap.repos) {
    for (const b of repo.branches) {
      if (b.name === repo.default_branch) continue;
      const idle = ok(t(b.last_commit_at)) ? now - t(b.last_commit_at) : null;
      if (classifyBranch(b) !== 'merged-leftover' && idle != null && idle > branchDays * DAY) {
        out.push({ kind: 'branch', id: `${repo.id}:${b.name}`, label: `${repo.name || repo.id} ${b.name}`, idle_ms: idle });
      }
    }
  }
  return out.sort((a, b) => (b.idle_ms ?? Infinity) - (a.idle_ms ?? Infinity));
}

// --------------------------------------------------------- changes ---------

export function changesSince(snap, since, now = Date.now()) {
  const from = t(since);
  if (!ok(from)) return { first_visit: true, items: [] };
  const items = [];
  for (const e of snap.events) if (t(e.at) > from) items.push({ at: e.at, kind: e.kind, summary: e.summary, component: e.component || null, ref: e.ref || null });
  for (const r of dedupeRequests(snap.requests)) {
    if (r.status === 'open' && t(r.created_at) > from) items.push({ at: r.created_at, kind: 'request opened', summary: r.question || r.id, component: r.affects[0] || null, ref: r.id });
    if (r.status === 'resolved' && t(r.resolved_at) > from) items.push({ at: r.resolved_at, kind: 'request resolved', summary: r.question || r.id, component: r.affects[0] || null, ref: r.id });
  }
  for (const c of snap.components) {
    for (const e of c.evidence) if (LIFECYCLE.includes(e.kind) && t(e.at) > from) items.push({ at: e.at, kind: e.kind, summary: `${c.name || c.id} ${e.kind}`, component: c.id, ref: e.ref || null });
  }
  items.sort((a, b) => t(b.at) - t(a.at));
  return { first_visit: false, items: items.filter((i) => t(i.at) <= now + DAY) };
}

// --------------------------------------------------------- governance ------

// Flags per document, using the drift-check and pointer-outcome vocabulary
// verbatim. Approval is reported exactly as recorded: a document with no
// ratification evidence is "unknown", never "ratified". Nothing here proposes
// a sync; the view only shows the diff the snapshot already carries.
export function governanceRows(snap, now = Date.now(), { verifyHours = 168 } = {}) {
  return snap.governance.documents.map((d) => {
    const flags = new Set();
    if (d.approval.status === 'superseded') flags.add('superseded');
    if (d.approval.status === 'pending_amendment' || d.amendment?.status === 'pending') flags.add('pending amendment');
    if (d.approval.status === 'unknown') flags.add('approval unknown');
    const copies = d.copies.map((c) => {
      const cf = new Set();
      // Every condition the check reported for this copy, not only the first.
      const conds = new Set([c.condition, ...(c.conditions || [])].filter(Boolean).map((x) => String(x).toUpperCase()));
      if (c.present === false || conds.has('MISSING_COPY')) cf.add('missing');
      if (conds.has('DRIFT') || (c.current_revision && c.pinned_revision && c.diff)) cf.add('drifted');
      if (conds.has('STALENESS')) cf.add('stale');
      if (conds.has('PIN_MISMATCH') || (c.pinned_revision && d.canonical?.revision && c.pinned_revision !== d.canonical.revision)) cf.add('pin behind');
      if (conds.has('HEADER_UNPARSEABLE')) cf.add('header unparseable');
      const ver = t(c.last_verified);
      if (!ok(ver) || now - ver > verifyHours * HOUR) cf.add('unverified');
      return { ...c, flags: [...cf] };
    });
    for (const c of copies) if (c.required !== false) for (const f of c.flags) flags.add(f);
    return { ...d, copies, flags: [...flags] };
  });
}

export function pointerRows(snap, now = Date.now(), { verifyHours = 168 } = {}) {
  return snap.governance.pointers.map((p) => {
    const flags = [];
    const outcome = String(p.outcome || 'VERIFICATION_UNAVAILABLE').toUpperCase();
    if (outcome !== 'CURRENT') flags.push(outcome.toLowerCase().replace(/_/g, ' '));
    const ver = t(p.last_verified);
    if (!ok(ver) || now - ver > verifyHours * HOUR) flags.push('unverified');
    return { ...p, outcome, flags };
  });
}

// ------------------------------------------------------------ branches -----

// Local-only: exists in a checkout but not on the remote. Remote-only: on the
// remote, no local checkout seen. Merged leftovers: fully merged into base but
// not deleted. Everything else is unmerged. A field the source could not see
// (local === null when only the remote was read) is reported, not assumed.
export function classifyBranch(b) {
  if (b.merged === true) return 'merged-leftover';
  if (b.local === true && b.remote === false) return 'local-only';
  if (b.remote === true && b.local === false) return 'remote-only';
  return 'unmerged';
}

export function repoRows(snap, now = Date.now()) {
  return snap.repos.map((r) => {
    const branches = r.branches
      .filter((b) => b.name !== r.default_branch)
      .map((b) => ({ ...b, class: classifyBranch(b), age_ms: ok(t(b.created_at || b.last_commit_at)) ? now - t(b.created_at || b.last_commit_at) : null }))
      .sort((a, b) => (t(b.last_commit_at) || 0) - (t(a.last_commit_at) || 0));
    const counts = { 'local-only': 0, 'remote-only': 0, unmerged: 0, 'merged-leftover': 0 };
    for (const b of branches) counts[b.class] += 1;
    return { ...r, branches, counts };
  });
}

// ---------------------------------------------------------- formatting -----

export function formatAge(ms) {
  if (ms == null || !ok(ms)) return 'unknown';
  const neg = ms < 0;
  const a = Math.abs(ms);
  let s;
  if (a < HOUR) s = `${Math.max(1, Math.round(a / 60000))}m`;
  else if (a < DAY) s = `${Math.round(a / HOUR)}h`;
  else s = `${Math.round(a / DAY)}d`;
  return neg ? `in ${s}` : s;
}

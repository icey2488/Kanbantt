// Pure derivations over a validated dashboard snapshot (see dash-schema.js).
// Nothing here fetches, writes or guesses: every number traces back to rows in
// the snapshot, and a number with no rows behind it comes back as null so the
// views can print "unknown" instead of a zero that looks like a fact.

import {
  LIFECYCLE, SEVERITIES, EDGE_KINDS, normalizeRevision, canonicalHashes, isHashRevision, requestThread,
  sameRevision, preciseInstant, compareInstants, FUTURE_TOLERANCE_MS, deadlineTime, isCalendarDay,
} from './dash-schema.js';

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

// Identities of one ask (spec "Request", review rounds 1 to 3). Only these
// make two rows "the same ask"; question text never does, because two
// unrelated asks can share a question ("Approve?") and a resolution of one
// must not hide the other.
//   - card identity: card_id plus thread. A board escalation and a status-log
//     row about the same card share it. A different thread on the same card
//     ("owner-tag") is a different ask; a legacy "tag:<card>" row without a
//     thread is the owner-tag thread (requestThread). A numeric thread is
//     the same thread as its text (normalizeThread, the validator's rule;
//     review round 4).
//   - source identities: each source + ref the row was read from.
// Every key is the JSON encoding of the full field tuple (review round 3:
// joining fields with ":" or "#" let "a:b"+"c" and "a"+"b:c" collide and
// hide an open ask), so two keys are equal only when every field is.
const idKey = (...parts) => JSON.stringify(parts);
export function cardIdentity(r) {
  if (r.card_id === null || r.card_id === undefined || String(r.card_id).trim() === '') return null;
  return idKey('card', String(r.card_id).trim(), requestThread(r));
}
export function sourceIdentities(r) {
  const list = Array.isArray(r.sources) ? r.sources : [];
  return [...new Set(list.filter((x) => x && x.source && x.ref).map((x) => idKey('src', String(x.source), String(x.ref))))].sort();
}
// The group key a row starts in: its card identity, else its first source
// identity, else its own id.
export function requestKey(r) {
  return cardIdentity(r) || sourceIdentities(r)[0] || idKey('id', String(r.id ?? ''));
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// A total order on rows that does not depend on where they came from: id,
// identities, then the whole row. Grouping and the "latest" pick run in this
// order, so the same rows in any input order give the same result.
function rowOrder(r) {
  let whole = '';
  try { whole = JSON.stringify(r) ?? ''; } catch { whole = ''; }
  return [String(r.id ?? ''), cardIdentity(r) || '', sourceIdentities(r).join('\n'), whole];
}
function sortRows(rows) {
  return rows.map((r) => ({ r, k: rowOrder(r) }))
    .sort((a, b) => a.k.reduce((n, x, i) => n || cmp(x, b.k[i]), 0))
    .map((x) => x.r);
}

// Merge duplicates. Rows merge only on a shared identity:
//   1. rows with the same card identity form one group; two different card
//      identities never merge, whatever else they share;
//   2. rows without a card id that share a source identity, directly or
//      through other such rows, form one cluster (review round 3: a row
//      that shared one source with each of two groups joined whichever came
//      first; a cluster is the same whatever the order);
//   3. a cluster joins the one card group that carries one of its source
//      identities; when two or more card groups do, it is ambiguous and
//      stays apart as its own group, marked `ambiguous: true`, so it can
//      close neither card;
//   4. a row with no card id and no source is its own group.
// Later evidence wins for status: a copy resolved after the newest open
// sighting resolves the whole request (so a refresh clears it), while a
// re-raise after a resolution reopens it. On equal times the resolved copy
// wins (minute-precision logs often tie).
export function dedupeRequests(requests) {
  const rows = sortRows([...requests]);
  const groups = new Map();
  const ambiguousKeys = new Set();
  const add = (k, r) => { if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); };
  const cardOfSource = new Map(); // source identity -> Set of card keys
  const loose = [];
  for (const r of rows) {
    const ck = cardIdentity(r);
    if (!ck) { loose.push(r); continue; }
    add(ck, r);
    for (const s of sourceIdentities(r)) {
      if (!cardOfSource.has(s)) cardOfSource.set(s, new Set());
      cardOfSource.get(s).add(ck);
    }
  }
  // Clusters of loose rows: union-find over source identities, each root
  // the smallest identity in its cluster.
  const parent = new Map();
  const find = (x) => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    while (parent.get(x) !== root) { const next = parent.get(x); parent.set(x, root); x = next; }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent.set(rb, ra); else parent.set(ra, rb);
  };
  let solo = 0;
  const clustered = [];
  for (const r of loose) {
    const ids = sourceIdentities(r);
    if (!ids.length) { add(idKey('row', String(r.id ?? ''), solo), r); solo += 1; continue; }
    for (const s of ids) if (!parent.has(s)) parent.set(s, s);
    for (const s of ids.slice(1)) union(ids[0], s);
    clustered.push({ r, ids });
  }
  const clusters = new Map(); // root -> { rows, cards }
  for (const { r, ids } of clustered) {
    const root = find(ids[0]);
    if (!clusters.has(root)) clusters.set(root, { rows: [], cards: new Set() });
    const c = clusters.get(root);
    c.rows.push(r);
    for (const s of ids) for (const k of cardOfSource.get(s) || []) c.cards.add(k);
  }
  for (const [root, c] of clusters) {
    if (c.cards.size === 1) { const [k] = c.cards; for (const r of c.rows) add(k, r); continue; }
    for (const r of c.rows) add(root, r);
    if (c.cards.size > 1) ambiguousKeys.add(root);
  }
  const out = [];
  for (const [key, list] of [...groups].sort((a, b) => cmp(a[0], b[0]))) {
    const stamp = (r) => Math.max(t(r.resolved_at) || 0, t(r.updated_at) || 0, t(r.created_at) || 0);
    const sorted = [...list].sort((a, b) => stamp(b) - stamp(a) || (b.status === 'resolved') - (a.status === 'resolved'));
    const latest = sorted[0];
    const firstSeen = list.map((r) => t(r.created_at)).filter(ok).reduce((m, x) => Math.min(m, x), Infinity);
    // The earliest deadline (deadlineTime: a calendar day falls due at the
    // end of that local day, spec "Calendar-day fields"). A calendar day is
    // kept as given, so each viewer reads it in their own day (risk register
    // C06); a time is written as an ISO time, as before.
    let deadline = Infinity;
    let deadlineValue = null;
    for (const r of list) {
      const d = deadlineTime(r.deadline);
      if (ok(d) && d < deadline) { deadline = d; deadlineValue = isCalendarDay(r.deadline) ? r.deadline : new Date(d).toISOString(); }
    }
    const pick = (f) => sorted.find((r) => r[f] && (!Array.isArray(r[f]) || r[f].length))?.[f];
    out.push({
      ...latest,
      key,
      status: latest.status,
      created_at: ok(firstSeen) ? new Date(firstSeen).toISOString() : latest.created_at,
      deadline: deadlineValue,
      question: pick('question') || latest.question,
      options: pick('options') || [],
      recommendation: pick('recommendation') || null,
      requester: pick('requester') || null,
      doc: pick('doc') || null,
      branch: pick('branch') || null,
      assignee: pick('assignee') || null,
      affects: [...new Set(list.flatMap((r) => r.affects))],
      sources: dedupeSources(list.flatMap((r) => r.sources || [])),
      duplicates: list.length - 1,
      ...(ambiguousKeys.has(key) ? { ambiguous: true } : {}),
    });
  }
  return out;
}

function dedupeSources(list) {
  const seen = new Set();
  return list.filter((s) => {
    const k = idKey(s?.source ?? null, s?.ref ?? null, s?.url || '');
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
  const due = deadlineTime(r.deadline);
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
    const due = deadlineTime(r.deadline);
    return {
      ...r, unblocks, score,
      waiting_ms: ok(created) ? now - created : null,
      // When the deadline falls due (spec "Calendar-day fields"), for the
      // view's "overdue by"; null when there is none.
      deadline_ms: ok(due) ? due : null,
      overdue: ok(due) && due < now,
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
//
// Review round 2: revisions go through the same normalizeRevision rule the
// adapter uses (an imported snapshot's "R1" and "Round 1" are one revision);
// commit hashes keep their full identity, and a short hash joins the one
// longer hash it abbreviates (an ambiguous short hash marks the phase
// partial). A review row whose date could not be read, or that names a
// component not in the snapshot, also marks its phase partial.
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
  const compIds = new Set(snap.components.map((c) => c.id));
  for (const r of snap.reviews) {
    if (r.component && !compIds.has(r.component) && (r.kind === 'review' || r.kind === 'unclassified')) mark(r.phase, 'review row names a component not in this snapshot');
  }
  const revOf = (r) => normalizeRevision(r.revision);
  const { map: canon, ambiguous } = canonicalHashes(rows.map(revOf).filter(Boolean));
  for (const r of rows) {
    if (r.kind === 'unclassified') {
      mark(r.phase, r.reason === 'unreadable date' ? 'review row with an unreadable date' : 'unclassified row');
      excluded.push({ row: r, reason: r.reason || 'unclassified' });
      continue;
    }
    if (r.kind !== 'review') { excluded.push({ row: r, reason: r.kind }); continue; }
    if (r.phase !== 'design' && r.phase !== 'implementation') { mark('unknown', 'review with unknown phase'); excluded.push({ row: r, reason: 'phase unknown' }); continue; }
    let rev = revOf(r);
    if (!rev) { mark(r.phase, 'review with no revision'); excluded.push({ row: r, reason: 'no revision recorded' }); continue; }
    if (isHashRevision(rev)) {
      // Partial means "may be low": an ambiguous short hash is not counted
      // as a round of its own.
      if (ambiguous.has(rev)) { mark(r.phase, 'short commit hash matches more than one commit'); excluded.push({ row: r, reason: 'ambiguous short hash' }); continue; }
      rev = canon.get(rev) || rev;
    }
    const artifact = r.artifact || r.packet || null;
    let key;
    if (r.phase === 'implementation' && isHashRevision(rev)) key = `commit:${rev}`;
    else if (artifact) key = `${String(artifact).toLowerCase()}|${rev}`;
    else { mark(r.phase, 'review with no artifact id'); key = `?|${rev}`; }
    const m = counted[r.phase];
    if (!m.has(key)) m.set(key, { key, artifact, revision: r.revision, first_at: null, seats: [], rows: [] });
    const round = m.get(key);
    round.rows.push(r);
    if (r.seat && !round.seats.includes(r.seat)) round.seats.push(r.seat);
    // The earliest readable time, whatever order the rows arrive in (review
    // round 2: a first row without a time left first_at null).
    if (ok(t(r.at)) && (!ok(t(round.first_at)) || t(r.at) < t(round.first_at))) round.first_at = r.at;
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

// True when a copy's latest CHECKED evidence is bound to the revisions in
// this snapshot (review round 5, spec "Governance"): its canonical_sha is the
// document's canonical revision and its recorded_sha is the copy's pinned
// revision (sameRevision: full hashes compare exactly, a short hash matches
// the hash it abbreviates), and a doc it names is this document's canonical
// repo:path. Evidence without revisions never binds.
// Review round 6:
//   - a doc that was supplied but is blank or not text (doc_invalid from the
//     validator, or such a value read directly) never binds;
//   - when the snapshot says the pin is the canonical revision, all four
//     revisions (canonical, pin, canonical_sha, recorded_sha) must be one
//     revision pairwise. Two different full hashes that both extend a short
//     pin each pass a one-to-one prefix test, but they disagree with each
//     other, so the binding fails.
export function revisionBound(d, c) {
  const r = c.evidence_revisions;
  if (!r || typeof r !== 'object') return false;
  if (r.doc_invalid !== undefined && r.doc_invalid !== null && r.doc_invalid !== false) return false;
  if (r.doc !== undefined && r.doc !== null && (typeof r.doc !== 'string' || !r.doc.trim())) return false;
  if (!sameRevision(r.canonical_sha, d.canonical?.revision) || !sameRevision(r.recorded_sha, c.pinned_revision)) return false;
  if (sameRevision(d.canonical?.revision, c.pinned_revision)) {
    const all = [d.canonical.revision, c.pinned_revision, r.canonical_sha, r.recorded_sha];
    for (let i = 0; i < all.length; i += 1) for (let j = i + 1; j < all.length; j += 1) if (!sameRevision(all[i], all[j])) return false;
  }
  const canonKey = d.canonical?.repo && d.canonical?.path ? `${d.canonical.repo}:${d.canonical.path}` : null;
  return !r.doc || !canonKey || r.doc.trim() === canonKey;
}
export const REVISION_UNBOUND = 'checked, revision unbound';
// The copy conditions this reader knows (the drift checker's per-copy
// names). Any other condition on a copy is flagged UNRECOGNIZED_CONDITION and
// the copy is never in step (review round 6: conditions ["NEW_CONDITION"]
// produced no flag and showed green). Report-level names that carry no
// copy= (REMOTE_MISMATCH, UNMANIFESTED_DUPLICATE, FRESHNESS_ABORT, the
// manifest-wide PIN_MISMATCH) attach to no copy, so they never reach here.
export const COPY_CONDITIONS = ['DRIFT', 'MISSING_COPY', 'STALENESS', 'PIN_MISMATCH', 'HEADER_UNPARSEABLE'];
export const UNRECOGNIZED_CONDITION = 'unrecognized condition';
// The drift card's note for drift_report.conflicted (review round 6: it
// said "disagreed" also for copies whose results agreed but whose order
// could not be decided).
export function conflictNote(n) {
  return `disagreed with, or could not be ordered against, same-time evidence for ${n} ${n === 1 ? 'copy' : 'copies'} (problems kept)`;
}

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
      // One revision rule (sameRevision, review round 5): a short pin is not
      // "behind" the full hash it abbreviates.
      if (conds.has('PIN_MISMATCH') || (c.pinned_revision && d.canonical?.revision && !sameRevision(c.pinned_revision, d.canonical.revision))) cf.add('pin behind');
      if (conds.has('HEADER_UNPARSEABLE')) cf.add('header unparseable');
      const unrecognized = [...conds].filter((x) => !COPY_CONDITIONS.includes(x));
      if (unrecognized.length) cf.add(UNRECOGNIZED_CONDITION);
      // "In step" needs current evidence (review round 4): a dated check in
      // the window that is not older than the newest evidence applied to the
      // copy, compared at full precision (review round 5). previous_verified
      // is history only and never verifies.
      // A check time later than now plus FUTURE_TOLERANCE_MS, or a newest
      // result that was future-dated (future_verified), is flagged and never
      // current (review round 5).
      // The cutoff is compared at full precision (review round 6: a time
      // one nanosecond past it was read in milliseconds and counted).
      const limit = now + FUTURE_TOLERANCE_MS;
      const beyond = (v) => {
        const p = preciseInstant(v);
        if (p) return compareInstants(p, [limit, 0]) > 0;
        return ok(t(v)) && t(v) > limit;
      };
      const ver = t(c.last_verified);
      const future = beyond(c.last_verified) || beyond(c.evidence_at) || !!c.future_verified;
      if (future) cf.add('future check time');
      const behind = compareInstants(preciseInstant(c.evidence_at), preciseInstant(c.last_verified)) > 0;
      if (!ok(ver) || now - ver > verifyHours * HOUR || future || behind) cf.add('unverified');
      // Equal-time evidence that disagreed, or an order that could not be
      // decided (review round 5).
      if (c.evidence_conflict === 'ambiguous') cf.add('evidence order ambiguous');
      else if (c.evidence_conflict) cf.add('evidence conflicted');
      // A current check with no condition is in step only when it is bound
      // to this snapshot's revisions (review round 5).
      if (!cf.has('unverified') && !conds.size && !c.evidence_conflict && !revisionBound(d, c)) cf.add(REVISION_UNBOUND);
      return { ...c, flags: [...cf], unrecognized_conditions: unrecognized };
    });
    for (const c of copies) if (c.required !== false) for (const f of c.flags) flags.add(f);
    return { ...d, copies, flags: [...flags] };
  });
}

// The drift report's shown label, from the validated outcome only (review
// round 4: the view showed an imported exit_name, and CLEAN followed an
// imported `clean`). The imported exit_name is never shown as the label.
export function driftReportLabel(rep) {
  if (!rep) return null;
  const names = [...new Set((rep.conditions || []).map((c) => c.condition))];
  switch (rep.outcome) {
    case 'clean': return 'CLEAN';
    case 'unreadable': return `result unreadable (${rep.problem || 'malformed report'})`;
    case 'contradictory': return 'contradictory result (exit 0 with conditions)';
    case 'failed': return `checker failed (exit ${rep.exit})`;
    case 'conditions': return names.length ? `exit ${rep.exit}: ${names.join(', ')}` : `exit ${rep.exit} (no condition lines)`;
    default: return 'result unknown';
  }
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

// Dashboard snapshot contract (docs/DASHBOARD-SNAPSHOT-SPEC.md is normative).
//
// A snapshot is a versioned, read-only JSON document assembled OUTSIDE the
// browser (scripts/dashboard/build-snapshot.mjs, or any adapter that follows the
// spec) and imported by the user. The dashboard never fetches private feeds by
// itself: every byte it shows arrived through an explicit import, the labeled
// synthetic demo, or the already-authorized live board connection.
//
// Rules mirrored from the Kanbantt MCP spec's Schema Versioning section:
//   - unknown fields are preserved, never stripped, never an error;
//   - a document whose MAJOR schema version is newer than this client refuses
//     to load, whole and visibly (never a partial load); a newer MINOR loads
//     with a warning (minors are additive only, spec "Versioning");
//   - the migration hook exists from day one (v1 -> v1 is a tested no-op).
// Missing data stays missing: the validator never invents a value, so the
// views can say "unknown" instead of a fabricated zero.
//
// Every field a view renders or calls a method on is type-checked here
// (review round 1: a numeric copies[].diff passed validation and the
// Governance view called .split() on it). A field of the wrong type is set to
// null with a warning; the rest of the record is kept.

import { sanitizeError } from './dash-redact.js';

export const SNAPSHOT_KIND = 'kanbantt-dashboard-snapshot';
export const SNAPSHOT_SCHEMA_MAJOR = 1;
export const SNAPSHOT_SCHEMA_MINOR = 0;
// Import ceiling, checked on the raw text before JSON.parse. Large enough for a
// year of review rows, small enough that a wrong file is refused quickly.
export const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

export const DATA_CLASSES = ['live', 'synthetic', 'mixed'];
export const SOURCE_STATUSES = ['ok', 'partial', 'error', 'missing'];
export const LIFECYCLE = ['designed', 'built', 'merged', 'deployed', 'verified'];
// 'unknown' is what an unrecognized edge kind becomes: drawn neutral, never
// reinterpreted as a runtime call (spec "Edge").
export const EDGE_KINDS = ['runtime', 'data', 'work'];
export const SEVERITIES = ['critical', 'high', 'medium', 'low'];
export const FINDING_SEVERITIES = [...SEVERITIES, 'suggestion'];
export const REVIEW_PHASES = ['design', 'implementation', 'unknown'];
// How a review row counts. Only 'review' rows can make a round; the rest are
// kept for the evidence trail. 'unclassified' rows (a verdict or seat the
// adapter could not place) make the count partial (spec "ReviewRow").
export const REVIEW_ROW_KINDS = ['review', 'retry', 'comment', 'pending', 'error', 'job', 'owner', 'unclassified', 'other'];
export const REQUEST_KINDS = ['decision', 'action', 'blocker', 'info'];
export const APPROVAL_STATUSES = ['ratified', 'proposed', 'draft', 'pending_amendment', 'superseded', 'unknown'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string';
const isIso = (v) => isStr(v) && !Number.isNaN(Date.parse(v));
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// Migration hook. Keyed by the document's major version; each step returns a
// document one major newer. Only v1 exists, so the table is empty and the hook
// is a no-op — but it runs on every load so the path is real and tested.
const MIGRATIONS = {};
export function migrateSnapshot(doc) {
  let cur = doc;
  let major = parseMajor(cur.schema_version);
  while (major < SNAPSHOT_SCHEMA_MAJOR) {
    const step = MIGRATIONS[major];
    if (!step) throw new Error(`no migration from schema ${major}`);
    cur = step(cur);
    major = parseMajor(cur.schema_version);
  }
  return cur;
}

// schema_version is the string "MAJOR.MINOR" (spec "Versioning"). Numbers and
// other shapes are malformed.
export function parseVersion(v) {
  const m = isStr(v) ? v.match(/^(\d{1,4})\.(\d{1,4})$/) : null;
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}
export function parseMajor(v) {
  const p = parseVersion(v);
  return p ? p.major : NaN;
}

function byteLength(text) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length;
}

// Parse + validate raw import text. Never throws; returns { ok, errors,
// error_codes, warnings, snapshot }. `errors` refuse the load; `warnings` are
// shown next to the data. A JSON syntax error is reported by position only:
// the parser's message quotes the input, which may be private text.
export function parseSnapshotText(text) {
  if (!isStr(text)) return fail([['not-text', 'import is not text']]);
  if (byteLength(text) > MAX_SNAPSHOT_BYTES) {
    return fail([['too-large', `snapshot is larger than ${MAX_SNAPSHOT_BYTES} bytes`]]);
  }
  let doc;
  try { doc = JSON.parse(text); } catch (e) { return fail([['bad-json', sanitizeError(e)]]); }
  return validateSnapshot(doc);
}

function fail(pairs) {
  return { ok: false, errors: pairs.map((p) => p[1]), error_codes: pairs.map((p) => p[0]), warnings: [], snapshot: null };
}

export function validateSnapshot(doc) {
  const errs = [];
  const err = (code, msg) => errs.push([code, msg]);
  const warnings = [];
  if (!isObj(doc)) return fail([['not-object', 'snapshot must be a JSON object']]);
  if (doc.kind !== SNAPSHOT_KIND) err('bad-kind', `kind must be "${SNAPSHOT_KIND}"`);
  const ver = parseVersion(doc.schema_version);
  if (!ver) err('bad-version', 'schema_version must be a "MAJOR.MINOR" string');
  else if (ver.major > SNAPSHOT_SCHEMA_MAJOR) {
    // Refuse whole and visibly: a newer major may change meanings we'd misread.
    return fail([['newer-major', `snapshot schema ${ver.major}.${ver.minor} is newer than this dashboard supports (${SNAPSHOT_SCHEMA_MAJOR}.x); update the app`]]);
  } else if (ver.major === SNAPSHOT_SCHEMA_MAJOR && ver.minor > SNAPSHOT_SCHEMA_MINOR) {
    warnings.push(`snapshot schema ${ver.major}.${ver.minor} is newer than this reader (${SNAPSHOT_SCHEMA_MAJOR}.${SNAPSHOT_SCHEMA_MINOR}); fields this reader does not know are kept but not shown`);
  }
  if (!isIso(doc.generated_at)) err('bad-generated-at', 'generated_at must be an ISO 8601 time');
  // Required, no default (spec "Top level"): an unlabeled file could be
  // synthetic data shown without its banner.
  if (!DATA_CLASSES.includes(doc.data_class)) err('bad-data-class', `data_class must be one of ${DATA_CLASSES.join(', ')}`);
  if (errs.length) return fail(errs);

  let migrated;
  try { migrated = migrateSnapshot(doc); } catch (e) { return fail([['migration', sanitizeError(e)]]); }

  // Shallow copy so normalization never mutates the caller's object; unknown
  // top-level keys ride along untouched.
  const w = warnings;
  const s = { ...migrated };
  s.title = txt(s.title, 'title', w);
  s.owner = isObj(s.owner) ? { ...s.owner, id: txt(s.owner.id, 'owner.id', w) || 'me', aliases: strList(s.owner.aliases), label: txt(s.owner.label, 'owner.label', w) } : { id: 'me', aliases: [] };
  s.sources = arr(s.sources, 'sources', w).map((x, i) => normSource(x, i, w));
  s.groups = arr(s.groups, 'groups', w).filter((g) => hasId(g, 'groups', w)).map((g) => normGroup(g, w));
  s.components = arr(s.components, 'components', w).filter((c) => hasId(c, 'components', w)).map((c) => normComponent(c, w));
  s.edges = arr(s.edges, 'edges', w).map((e) => normEdge(e, w)).filter(Boolean);
  s.requests = arr(s.requests, 'requests', w).filter((r) => hasId(r, 'requests', w)).map((r) => normRequest(r, w));
  s.reviews = arr(s.reviews, 'reviews', w).map((r) => normReview(r, w));
  s.findings = arr(s.findings, 'findings', w).map((f) => normFinding(f, w));
  s.cards = arr(s.cards, 'cards', w).filter((c) => hasId(c, 'cards', w)).map((c) => normCard(c, w));
  s.events = arr(s.events, 'events', w).filter((e) => isObj(e) && isIso(e.at)).map((e) => normEvent(e, w));
  s.repos = arr(s.repos, 'repos', w).filter((r) => hasId(r, 'repos', w)).map((r) => normRepo(r, w));
  s.governance = normGovernance(s.governance, w);

  // Duplicate ids refuse the document, in every list that carries ids (spec
  // "Errors"). Rows whose id is optional (reviews, findings) are checked when
  // they have one.
  dupIds(s.sources, 'source', err);
  dupIds(s.components, 'component', err);
  dupIds(s.groups, 'group', err);
  dupIds(s.requests, 'request', err);
  dupIds(s.reviews.filter((r) => r.id != null), 'review', err);
  dupIds(s.findings.filter((f) => f.id != null), 'finding', err);
  dupIds(s.cards, 'card', err);
  dupIds(s.repos, 'repo', err);
  dupIds(s.governance.documents, 'document', err);
  for (const r of s.repos) dupIds(r.branches.map((b) => ({ id: b.name })), `branch in repo ${r.id}:`, err);

  // Group ancestry must be a tree. A cycle (a group that is its own parent, or
  // a longer loop) refuses the document (spec "Group"): every traversal of
  // groups[].parent would otherwise loop or drop the groups from the map.
  for (const c of groupCycles(s.groups)) err('group-cycle', `group parent cycle: ${c.join(' -> ')}`);
  if (errs.length) return fail(errs);

  // Dangling references are warnings, never stripped (same stance as the board
  // spec's dangling depends_on: rendered greyed, kept in storage).
  const compIds = new Set(s.components.map((c) => c.id));
  const groupIds = new Set(s.groups.map((g) => g.id));
  for (const c of s.components) {
    if (c.group && !groupIds.has(c.group)) w.push(`component ${c.id}: unknown group ${c.group}`);
    for (const d of c.depends_on) if (!compIds.has(d)) w.push(`component ${c.id}: depends on unknown ${d}`);
  }
  for (const g of s.groups) if (g.parent && !groupIds.has(g.parent)) w.push(`group ${g.id}: unknown parent ${g.parent}`);
  for (const e of s.edges) {
    for (const end of [e.from, e.to]) if (!compIds.has(end) && !groupIds.has(end)) w.push(`edge ${e.from}->${e.to}: unknown node ${end}`);
  }
  for (const r of s.requests) for (const a of r.affects) if (!compIds.has(a)) w.push(`request ${r.id}: affects unknown ${a}`);
  const unlinked = s.reviews.filter((r) => !r.component).length;
  if (unlinked) w.push(`${unlinked} review row${unlinked === 1 ? ' is' : 's are'} not linked to any component and count toward no round`);

  return { ok: true, errors: [], error_codes: [], warnings: w, snapshot: s };
}

// Every cycle in the parent graph, each listed once, as [a, b, ..., a].
export function groupCycles(groups) {
  const parent = new Map(groups.map((g) => [g.id, g.parent || null]));
  const done = new Set();
  const cycles = [];
  for (const g of groups) {
    const path = [];
    const onPath = new Set();
    let cur = g.id;
    while (cur && parent.has(cur) && !done.has(cur)) {
      if (onPath.has(cur)) { cycles.push([...path.slice(path.indexOf(cur)), cur]); break; }
      onPath.add(cur);
      path.push(cur);
      cur = parent.get(cur);
    }
    for (const p of path) done.add(p);
  }
  return cycles;
}

function arr(v, name, warnings) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) { warnings.push(`${name} is not a list; ignored`); return []; }
  return v;
}
function hasId(x, name, warnings) {
  if (isObj(x) && isStr(x.id) && x.id) return true;
  warnings.push(`${name}: an entry without an id was skipped`);
  return false;
}
function dupIds(list, label, err) {
  const seen = new Set();
  const reported = new Set();
  for (const x of list) {
    if (seen.has(x.id) && !reported.has(x.id)) { err(`duplicate-id:${label.split(' ')[0]}`, `duplicate ${label} id ${x.id}`); reported.add(x.id); }
    seen.add(x.id);
  }
}
const strList = (v) => (Array.isArray(v) ? v.filter((x) => isStr(x) && x.trim()) : []);

// Text a view renders: a string, or a finite number shown as text. Anything
// else (object, array, boolean) would crash or mislead a view, so it becomes
// null with a warning. Absent stays absent (undefined).
function txt(v, where, warnings) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (isStr(v)) return v;
  if (isNum(v)) return String(v);
  warnings.push(`${where} is not text; ignored`);
  return null;
}
function iso(v, where, warnings) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (isIso(v)) return v;
  warnings.push(`${where} is not an ISO 8601 time; ignored`);
  return null;
}
function num(v, where, warnings) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (isNum(v)) return v;
  warnings.push(`${where} is not a number; ignored`);
  return null;
}
const bool = (v) => (v === true ? true : v === false ? false : null);
// Apply txt() to the named fields, keeping every other field untouched.
function texts(o, fields, where, w) {
  const out = { ...o };
  for (const f of fields) if (f in o) out[f] = txt(o[f], `${where}.${f}`, w);
  return out;
}
function isos(o, fields, where, w) {
  const out = { ...o };
  for (const f of fields) if (f in o) out[f] = iso(o[f], `${where}.${f}`, w);
  return out;
}

function normSource(x, i, w) {
  if (!isObj(x)) return { id: `source-${i}`, label: 'unnamed source', status: 'missing', mode: 'unknown', covers: [] };
  const id = isStr(x.id) && x.id ? x.id : `source-${i}`;
  const status = SOURCE_STATUSES.includes(x.status) ? x.status : 'missing';
  if (x.status && status !== x.status) w.push(`source ${id}: unknown status ${String(x.status)}`);
  const out = texts(x, ['label', 'error', 'coverage'], `source ${id}`, w);
  return {
    ...out,
    id,
    status,
    mode: x.mode === 'synthetic' ? 'synthetic' : (x.mode === 'live' ? 'live' : 'unknown'),
    covers: strList(x.covers),
    fetched_at: iso(x.fetched_at, `source ${id}.fetched_at`, w) ?? null,
    stale_after_hours: num(x.stale_after_hours, `source ${id}.stale_after_hours`, w) ?? undefined,
  };
}

function normGroup(g, w) {
  return { ...texts(g, ['label'], `group ${g.id}`, w), parent: isStr(g.parent) && g.parent ? g.parent : null };
}

function normComponent(c, w) {
  const where = `component ${c.id}`;
  const aliases = isObj(c.aliases) ? c.aliases : {};
  const ms = isObj(c.next_milestone) ? { ...c.next_milestone, label: txt(c.next_milestone.label, `${where}.next_milestone.label`, w) ?? null, due: iso(c.next_milestone.due, `${where}.next_milestone.due`, w) ?? null } : null;
  const tests = isObj(c.tests)
    ? { ...c.tests, status: txt(c.tests.status, `${where}.tests.status`, w) || 'unknown', failed: num(c.tests.failed, `${where}.tests.failed`, w), passed: num(c.tests.passed, `${where}.tests.passed`, w) }
    : { status: 'unknown' };
  return {
    ...texts(c, ['name', 'purpose', 'owner'], where, w),
    group: isStr(c.group) && c.group ? c.group : null,
    depends_on: strList(c.depends_on),
    aliases: {
      ...aliases,
      cards: strList(aliases.cards), branches: strList(aliases.branches),
      packets: strList(aliases.packets), repos: strList(aliases.repos), paths: strList(aliases.paths),
    },
    evidence: Array.isArray(c.evidence) ? c.evidence.filter((e) => isObj(e) && isIso(e.at)).map((e) => texts(e, ['kind', 'ref', 'source'], `${where}.evidence`, w)) : [],
    docs: Array.isArray(c.docs) ? c.docs.filter(isObj).map((d) => texts(d, ['id', 'title', 'repo', 'path'], `${where}.docs`, w)) : [],
    planned: c.planned === true,
    next_milestone: ms,
    tests,
  };
}

function normEdge(e, w) {
  if (!isObj(e) || !isStr(e.from) || !isStr(e.to)) { w.push('edges: an edge without from/to was skipped'); return null; }
  const kind = EDGE_KINDS.includes(e.kind) ? e.kind : 'unknown';
  if (e.kind !== undefined && kind !== e.kind) w.push(`edge ${e.from}->${e.to}: unknown kind ${String(e.kind)}, drawn as unknown`);
  return { ...texts(e, ['label'], `edge ${e.from}->${e.to}`, w), kind, planned: e.planned === true };
}

function normRequest(r, w) {
  const where = `request ${r.id}`;
  const kind = REQUEST_KINDS.includes(r.kind) ? r.kind : 'decision';
  if (r.kind !== undefined && kind !== r.kind) w.push(`${where}: unknown kind ${String(r.kind)}, shown as decision`);
  // Unknown status stays visible as open (an ask that might need the owner is
  // never hidden), with a warning (spec "Request").
  const status = r.status === 'resolved' ? 'resolved' : 'open';
  if (r.status !== undefined && r.status !== 'open' && r.status !== 'resolved') w.push(`${where}: unknown status ${String(r.status)}, shown as open`);
  const assignee = isStr(r.assignee) && r.assignee.trim() ? r.assignee.trim() : null;
  return {
    ...isos(texts(r, ['question', 'recommendation', 'requester', 'doc', 'branch', 'card_id'], where, w), ['created_at', 'updated_at', 'resolved_at', 'deadline'], where, w),
    kind,
    status,
    card_id: isStr(r.card_id) && r.card_id.trim() ? r.card_id.trim() : null,
    options: strList(r.options),
    affects: strList(r.affects),
    sources: Array.isArray(r.sources) ? r.sources.filter(isObj).map((s) => texts(s, ['source', 'ref', 'url'], `${where}.sources`, w)) : [],
    assignee,
  };
}

function normReview(r, w) {
  if (!isObj(r)) return { kind: 'other', phase: 'unknown' };
  return {
    ...texts(r, ['id', 'revision', 'artifact', 'packet', 'seat', 'verdict', 'model'], 'review', w),
    at: iso(r.at, 'review.at', w) ?? null,
    component: isStr(r.component) && r.component ? r.component : null,
    kind: REVIEW_ROW_KINDS.includes(r.kind) ? r.kind : 'other',
    phase: REVIEW_PHASES.includes(r.phase) ? r.phase : 'unknown',
  };
}

function normFinding(f, w) {
  if (!isObj(f)) return { severity: 'unknown' };
  const sev = isStr(f.severity) ? f.severity.toLowerCase() : '';
  return {
    ...texts(f, ['id', 'summary', 'disposition', 'packet', 'seat'], 'finding', w),
    at: iso(f.at, 'finding.at', w) ?? null,
    component: isStr(f.component) && f.component ? f.component : null,
    severity: FINDING_SEVERITIES.includes(sev) ? sev : 'unknown',
  };
}

function normCard(c, w) {
  return { ...texts(c, ['title', 'column', 'component'], `card ${c.id}`, w), updated_at: iso(c.updated_at, `card ${c.id}.updated_at`, w) ?? null };
}

function normEvent(e, w) {
  return texts(e, ['kind', 'summary', 'component', 'ref', 'source'], 'event', w);
}

function normRepo(r, w) {
  const where = `repo ${r.id}`;
  const latest = isObj(r.latest) ? { ...texts(r.latest, ['sha', 'subject'], `${where}.latest`, w), at: iso(r.latest.at, `${where}.latest.at`, w) ?? null } : null;
  const checks = isObj(r.checks) ? texts(r.checks, ['status'], `${where}.checks`, w) : null;
  // Absent PR data stays null ("not in this snapshot"); an empty list is a
  // known "none open" (review round 1: the two looked the same).
  const prs = Array.isArray(r.prs)
    ? r.prs.filter(isObj).map((p) => ({
      ...texts(p, ['number', 'title', 'branch', 'state', 'checks', 'url'], `${where}.prs`, w),
      draft: p.draft === true,
      reviews: isObj(p.reviews) ? { approved: num(p.reviews.approved, `${where}.prs.reviews`, w) ?? 0, changes_requested: num(p.reviews.changes_requested, `${where}.prs.reviews`, w) ?? 0 } : null,
    }))
    : null;
  return {
    ...texts(r, ['name', 'default_branch'], where, w),
    latest,
    checks,
    prs,
    branches: Array.isArray(r.branches) ? r.branches.filter((b) => isObj(b) && isStr(b.name) && b.name).map((b) => ({
      ...isos(texts(b, ['base', 'worktree', 'pr'], `${where}.branch`, w), ['last_commit_at', 'created_at'], `${where}.branch`, w),
      ahead: num(b.ahead, `${where}.branch.ahead`, w) ?? null,
      behind: num(b.behind, `${where}.branch.behind`, w) ?? null,
      local: bool(b.local), remote: bool(b.remote), merged: bool(b.merged), dirty: bool(b.dirty),
      linked: strList(b.linked),
    })) : [],
  };
}

// A ratified status is shown as ratified only when the record binds it to this
// document id, the exact canonical revision, a decision date and an evidence
// reference (review round 1, spec "Governance"). Otherwise it is unknown, with
// what was claimed and what was missing kept for the view.
function normApproval(a, doc, w) {
  if (!isObj(a)) return { status: 'unknown' };
  const status = APPROVAL_STATUSES.includes(a.status) ? a.status : 'unknown';
  const out = {
    ...a,
    status,
    document_id: txt(a.document_id, `document ${doc.id}.approval.document_id`, w) ?? null,
    revision: txt(a.revision, `document ${doc.id}.approval.revision`, w) ?? null,
    at: iso(a.at, `document ${doc.id}.approval.at`, w) ?? null,
    evidence: txt(a.evidence, `document ${doc.id}.approval.evidence`, w) ?? null,
  };
  if (status !== a.status) out.raw = isStr(a.status) ? a.status : null;
  if (status === 'ratified') {
    const missing = [];
    if (out.document_id !== doc.id) missing.push('document id');
    if (!doc.canonical?.revision || out.revision !== doc.canonical.revision) missing.push('exact revision');
    if (!out.at) missing.push('decision date');
    if (!out.evidence) missing.push('evidence reference');
    if (missing.length) {
      w.push(`document ${doc.id}: ratification is not bound to ${missing.join(', ')}; shown as unknown`);
      return { ...out, status: 'unknown', claimed: 'ratified', unbound: missing };
    }
  }
  return out;
}

function normCopy(c, docId, w) {
  const where = `document ${docId} copy`;
  let diff = c.diff;
  if (diff !== undefined && diff !== null && !isStr(diff)) { w.push(`${where}: diff is not text; ignored`); diff = null; }
  return {
    ...isos(texts(c, ['repo', 'path', 'pinned_revision', 'current_revision', 'condition'], where, w), ['last_verified'], where, w),
    conditions: strList(c.conditions),
    diff,
    required: c.required === false ? false : (c.required === true ? true : undefined),
    present: c.present === false ? false : (c.present === true ? true : undefined),
  };
}

function normDriftReport(r, w) {
  if (!isObj(r)) return undefined;
  return {
    ...r,
    exit: Number.isInteger(r.exit) ? r.exit : null,
    exit_name: txt(r.exit_name, 'drift_report.exit_name', w) ?? null,
    at: iso(r.at, 'drift_report.at', w) ?? null,
    conditions: Array.isArray(r.conditions) ? r.conditions.filter(isObj) : [],
    clean: r.clean === true,
  };
}

function normGovernance(g, w) {
  if (!isObj(g)) return { documents: [], pointers: [] };
  const documents = arr(g.documents, 'governance.documents', w).filter((d) => hasId(d, 'governance.documents', w)).map((d) => {
    const canonical = isObj(d.canonical) ? texts(d.canonical, ['repo', 'path', 'revision'], `document ${d.id}.canonical`, w) : null;
    const base = { ...texts(d, ['title'], `document ${d.id}`, w), canonical };
    return {
      ...base,
      approval: normApproval(d.approval, base, w),
      affects: strList(d.affects),
      amendment: isObj(d.amendment) ? texts(d.amendment, ['id', 'status', 'branch'], `document ${d.id}.amendment`, w) : null,
      copies: Array.isArray(d.copies) ? d.copies.filter(isObj).map((c) => normCopy(c, d.id, w)) : [],
    };
  });
  const pointers = arr(g.pointers, 'governance.pointers', w).filter(isObj)
    .map((p) => isos(texts(p, ['repo', 'file', 'pinned', 'ratified', 'outcome', 'note'], 'pointer', w), ['last_verified'], 'pointer', w));
  const out = { ...g, documents, pointers };
  const rep = normDriftReport(g.drift_report, w);
  if (rep) out.drift_report = rep; else delete out.drift_report;
  return out;
}

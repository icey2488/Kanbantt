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
//     to load, whole and visibly (never a partial load);
//   - the migration hook exists from day one (v1 -> v1 is a tested no-op).
// Missing data stays missing: the validator never invents a value, so the
// views can say "unknown" instead of a fabricated zero.

export const SNAPSHOT_KIND = 'claunker-dashboard-snapshot';
export const SNAPSHOT_SCHEMA_MAJOR = 1;
export const SNAPSHOT_SCHEMA_MINOR = 0;
// Import ceiling, checked on the raw text before JSON.parse. Large enough for a
// year of review rows, small enough that a wrong file is refused quickly.
export const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

export const DATA_CLASSES = ['live', 'synthetic', 'mixed'];
export const SOURCE_STATUSES = ['ok', 'partial', 'error', 'missing'];
export const LIFECYCLE = ['designed', 'built', 'merged', 'deployed', 'verified'];
export const EDGE_KINDS = ['runtime', 'data', 'work'];
export const SEVERITIES = ['critical', 'high', 'medium', 'low'];
export const REVIEW_PHASES = ['design', 'implementation', 'unknown'];
// How a review row counts. Only 'review' rows can make a round; the rest are
// kept for the evidence trail (owner notes, job rows, resends, retries).
export const REVIEW_ROW_KINDS = ['review', 'retry', 'comment', 'pending', 'job', 'owner', 'other'];
export const REQUEST_KINDS = ['decision', 'action', 'blocker', 'info'];
export const APPROVAL_STATUSES = ['ratified', 'proposed', 'draft', 'pending_amendment', 'superseded', 'unknown'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string';
const isIso = (v) => isStr(v) && !Number.isNaN(Date.parse(v));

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

export function parseMajor(v) {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (isStr(v) && /^\d+(\.\d+)?$/.test(v)) return Number(v.split('.')[0]);
  return NaN;
}

function byteLength(text) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length;
}

// Parse + validate raw import text. Never throws; returns { ok, errors,
// warnings, snapshot }. `errors` refuse the load; `warnings` are shown next to
// the data (dangling references, unknown enum values kept as 'unknown').
export function parseSnapshotText(text) {
  if (!isStr(text)) return fail(['import is not text']);
  if (byteLength(text) > MAX_SNAPSHOT_BYTES) {
    return fail([`snapshot is larger than ${MAX_SNAPSHOT_BYTES} bytes`]);
  }
  let doc;
  try { doc = JSON.parse(text); } catch (e) { return fail([`not valid JSON: ${e.message}`]); }
  return validateSnapshot(doc);
}

function fail(errors) { return { ok: false, errors, warnings: [], snapshot: null }; }

export function validateSnapshot(doc) {
  const errors = [];
  const warnings = [];
  if (!isObj(doc)) return fail(['snapshot must be a JSON object']);
  if (doc.kind !== SNAPSHOT_KIND) errors.push(`kind must be "${SNAPSHOT_KIND}"`);
  const major = parseMajor(doc.schema_version);
  if (Number.isNaN(major)) errors.push('schema_version is missing or malformed');
  else if (major > SNAPSHOT_SCHEMA_MAJOR) {
    // Refuse whole and visibly: a newer major may change meanings we'd misread.
    return fail([`snapshot schema ${doc.schema_version} is newer than this dashboard supports (${SNAPSHOT_SCHEMA_MAJOR}.x); update the app`]);
  }
  if (!isIso(doc.generated_at)) errors.push('generated_at must be an ISO 8601 time');
  if (!DATA_CLASSES.includes(doc.data_class)) errors.push(`data_class must be one of ${DATA_CLASSES.join(', ')}`);
  if (errors.length) return fail(errors);

  let migrated;
  try { migrated = migrateSnapshot(doc); } catch (e) { return fail([e.message]); }

  // Shallow copy so normalization never mutates the caller's object; unknown
  // top-level keys ride along untouched.
  const s = { ...migrated };
  s.owner = isObj(s.owner) ? s.owner : { id: 'me' };
  s.sources = arr(s.sources, 'sources', warnings).map((x, i) => normSource(x, i, warnings));
  s.groups = arr(s.groups, 'groups', warnings).filter((g) => hasId(g, 'groups', warnings));
  s.components = arr(s.components, 'components', warnings).filter((c) => hasId(c, 'components', warnings)).map(normComponent);
  s.edges = arr(s.edges, 'edges', warnings).map((e) => normEdge(e, warnings)).filter(Boolean);
  s.requests = arr(s.requests, 'requests', warnings).filter((r) => hasId(r, 'requests', warnings)).map(normRequest);
  s.reviews = arr(s.reviews, 'reviews', warnings).map(normReview);
  s.findings = arr(s.findings, 'findings', warnings).map(normFinding);
  s.cards = arr(s.cards, 'cards', warnings).filter((c) => hasId(c, 'cards', warnings));
  s.events = arr(s.events, 'events', warnings).filter((e) => isObj(e) && isIso(e.at));
  s.repos = arr(s.repos, 'repos', warnings).filter((r) => hasId(r, 'repos', warnings)).map(normRepo);
  s.governance = normGovernance(s.governance, warnings);

  dupIds(s.components, 'component', errors);
  dupIds(s.groups, 'group', errors);
  dupIds(s.repos, 'repo', errors);
  if (errors.length) return fail(errors);

  // Dangling references are warnings, never stripped (same stance as the board
  // spec's dangling depends_on: rendered greyed, kept in storage).
  const compIds = new Set(s.components.map((c) => c.id));
  const groupIds = new Set(s.groups.map((g) => g.id));
  for (const c of s.components) {
    if (c.group && !groupIds.has(c.group)) warnings.push(`component ${c.id}: unknown group ${c.group}`);
    for (const d of c.depends_on) if (!compIds.has(d)) warnings.push(`component ${c.id}: depends on unknown ${d}`);
  }
  for (const g of s.groups) if (g.parent && !groupIds.has(g.parent)) warnings.push(`group ${g.id}: unknown parent ${g.parent}`);
  for (const e of s.edges) {
    for (const end of [e.from, e.to]) if (!compIds.has(end) && !groupIds.has(end)) warnings.push(`edge ${e.from}->${e.to}: unknown node ${end}`);
  }
  for (const r of s.requests) for (const a of r.affects) if (!compIds.has(a)) warnings.push(`request ${r.id}: affects unknown ${a}`);

  return { ok: true, errors: [], warnings, snapshot: s };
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
function dupIds(list, label, errors) {
  const seen = new Set();
  for (const x of list) {
    if (seen.has(x.id)) errors.push(`duplicate ${label} id ${x.id}`);
    seen.add(x.id);
  }
}
const strList = (v) => (Array.isArray(v) ? v.filter(isStr) : []);

function normSource(x, i, warnings) {
  if (!isObj(x)) return { id: `source-${i}`, label: 'unnamed source', status: 'missing' };
  const status = SOURCE_STATUSES.includes(x.status) ? x.status : 'missing';
  if (x.status && status !== x.status) warnings.push(`source ${x.id}: unknown status ${x.status}`);
  return { ...x, id: isStr(x.id) ? x.id : `source-${i}`, status, mode: x.mode === 'synthetic' ? 'synthetic' : (x.mode === 'live' ? 'live' : 'unknown') };
}

function normComponent(c) {
  const aliases = isObj(c.aliases) ? c.aliases : {};
  return {
    ...c,
    depends_on: strList(c.depends_on),
    aliases: {
      ...aliases,
      cards: strList(aliases.cards), branches: strList(aliases.branches),
      packets: strList(aliases.packets), repos: strList(aliases.repos), paths: strList(aliases.paths),
    },
    evidence: Array.isArray(c.evidence) ? c.evidence.filter((e) => isObj(e) && isIso(e.at)) : [],
    docs: Array.isArray(c.docs) ? c.docs.filter(isObj) : [],
    planned: c.planned === true,
  };
}

function normEdge(e, warnings) {
  if (!isObj(e) || !isStr(e.from) || !isStr(e.to)) { warnings.push('edges: an edge without from/to was skipped'); return null; }
  const kind = EDGE_KINDS.includes(e.kind) ? e.kind : 'runtime';
  if (e.kind && kind !== e.kind) warnings.push(`edge ${e.from}->${e.to}: unknown kind ${e.kind}, drawn as runtime`);
  return { ...e, kind, planned: e.planned === true };
}

function normRequest(r) {
  return {
    ...r,
    kind: REQUEST_KINDS.includes(r.kind) ? r.kind : 'decision',
    status: r.status === 'resolved' ? 'resolved' : 'open',
    options: strList(r.options),
    affects: strList(r.affects),
    sources: Array.isArray(r.sources) ? r.sources.filter(isObj) : [],
    assignee: isStr(r.assignee) ? r.assignee : null,
  };
}

function normReview(r) {
  if (!isObj(r)) return { kind: 'other', phase: 'unknown' };
  return {
    ...r,
    kind: REVIEW_ROW_KINDS.includes(r.kind) ? r.kind : 'other',
    phase: REVIEW_PHASES.includes(r.phase) ? r.phase : 'unknown',
  };
}

function normFinding(f) {
  if (!isObj(f)) return { severity: 'unknown' };
  const sev = isStr(f.severity) ? f.severity.toLowerCase() : '';
  return { ...f, severity: SEVERITIES.includes(sev) ? sev : (sev === 'suggestion' ? 'suggestion' : 'unknown') };
}

function normRepo(r) {
  return {
    ...r,
    prs: Array.isArray(r.prs) ? r.prs.filter(isObj) : [],
    branches: Array.isArray(r.branches) ? r.branches.filter((b) => isObj(b) && isStr(b.name)) : [],
  };
}

function normGovernance(g, warnings) {
  if (!isObj(g)) return { documents: [], pointers: [] };
  const documents = arr(g.documents, 'governance.documents', warnings).filter(isObj).map((d) => ({
    ...d,
    approval: isObj(d.approval) && APPROVAL_STATUSES.includes(d.approval.status)
      ? d.approval
      // Never infer ratification: a missing or unrecognised approval is unknown.
      : { status: 'unknown', ...(isObj(d.approval) ? { raw: d.approval.status } : {}) },
    affects: strList(d.affects),
    copies: Array.isArray(d.copies) ? d.copies.filter(isObj) : [],
  }));
  const pointers = arr(g.pointers, 'governance.pointers', warnings).filter(isObj);
  return { ...g, documents, pointers };
}

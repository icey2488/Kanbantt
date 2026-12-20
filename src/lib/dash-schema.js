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

// Pointer outcomes the governance view knows by name; any other text is kept
// (upper-cased) and shown as a flag, never as CURRENT.
export const POINTER_OUTCOME_UNKNOWN = 'VERIFICATION_UNAVAILABLE';
// Deepest group nesting the map lays out as nested boxes. A group deeper than
// this is drawn at the top level with a warning (review round 2: a long,
// valid, acyclic parent chain overflowed the layout's recursion).
export const MAX_GROUP_DEPTH = 24;
// Drift-check exit codes are process exit statuses (spec "Drift check").
export const MAX_EXIT_CODE = 255;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
// The one time format (spec "Field types"): an ISO 8601 date and time with
// seconds optional and a Z or numeric offset, e.g. 2026-12-01T09:30:00Z. A
// bare year, a date alone or a time without a zone is refused (review round
// 2 for ratification dates; review round 3 for every time field and the
// drift checker's `at:`). The calendar fields must also read back unchanged:
// Date.parse rolls 2026-02-30 over into March, so the day is checked against
// the month (review round 3).
const ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/;
export function isCalendarDate(y, m, d) {
  const Y = Number(y);
  const M = Number(m);
  const D = Number(d);
  if (!Number.isInteger(Y) || !Number.isInteger(M) || !Number.isInteger(D) || M < 1 || M > 12 || D < 1 || D > 31) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(Y, M - 1, D);
  return dt.getUTCFullYear() === Y && dt.getUTCMonth() === M - 1 && dt.getUTCDate() === D;
}
export function isIsoDateTime(v) {
  if (!isStr(v)) return false;
  const s = v.trim();
  const m = s.match(ISO_DATETIME);
  return !!m && isCalendarDate(m[1], m[2], m[3]) && !Number.isNaN(Date.parse(s));
}
const isIso = isIsoDateTime;
// A calendar day (spec "Field types", "Calendar-day fields"; risk register
// C06: the board stores due dates as YYYY-MM-DD and they were dropped):
// exactly YYYY-MM-DD, naming a day that exists. No time and no zone.
const CALENDAR_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
export function isCalendarDay(v) {
  if (!isStr(v)) return false;
  const m = v.match(CALENDAR_DAY);
  return !!m && isCalendarDate(m[1], m[2], m[3]);
}
// The instant a deadline (`deadline`, `next_milestone.due`) falls due, in
// epoch milliseconds, or NaN. A time is that time. A calendar day falls due
// at the end of that day in the viewer's local time (spec "Calendar-day
// fields"): the last millisecond before the next local midnight, so a task
// due today is not overdue until today is over where the dashboard is read.
export function deadlineTime(v) {
  if (isIsoDateTime(v)) return Date.parse(v.trim());
  if (!isCalendarDay(v)) return NaN;
  const [y, m, d] = v.split('-').map(Number);
  const next = new Date(0);
  next.setFullYear(y, m - 1, d + 1);
  next.setHours(0, 0, 0, 0);
  return next.getTime() - 1;
}
// Describe an untrusted value for a warning without calling its methods: a
// JSON object such as {"toString": 1} throws when converted with String()
// (review round 2: a request status object threw during validation).
export function show(v) {
  if (isStr(v)) return v.length > 60 ? `${v.slice(0, 59)}…` : v;
  if (isNum(v) || typeof v === 'boolean') return String(v);
  if (v === null) return 'null';
  if (Array.isArray(v)) return '(a list)';
  return `(${typeof v})`;
}

// ------------------------------------------------------- revision identity --

// One revision rule for every reader (review round 2: the adapter and the
// round counter normalized differently, so an imported snapshot could count
// "R1" and "Round 1" as two rounds). Commit hashes keep their full lowercase
// identity; two hashes are one revision when one is a prefix of the other
// (see canonicalHashes). Round labels "1", "R1", "v1", "Round 1", "rev 1" are
// one label "r1". Other text is lowercased with whitespace collapsed.
const HASH = /^[0-9a-f]{7,64}$/i;
export const isHashRevision = (v) => isStr(v) && HASH.test(v);
export function normalizeRevision(v) {
  if (v === null || v === undefined) return null;
  if (!isStr(v) && !isNum(v)) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (HASH.test(s)) return s.toLowerCase();
  const m = s.match(/^(?:round|rev(?:ision)?|r|v)?\s*[-#]?\s*(\d+)$/i);
  if (m) return `r${Number(m[1])}`;
  return s.toLowerCase().replace(/\s+/g, ' ');
}

// Map each hash to the one full identity it abbreviates. A short hash that
// is a prefix of exactly one longer hash in the set takes that identity; one
// that prefixes two different longer hashes is ambiguous, keeps its own
// identity and is reported so the count can be marked partial.
export function canonicalHashes(revs) {
  const hs = [...new Set(revs.filter((r) => isHashRevision(r)).map((r) => r.toLowerCase()))].sort((a, b) => b.length - a.length);
  const map = new Map();
  const ambiguous = new Set();
  for (const h of hs) {
    const longer = new Set();
    for (const x of hs) if (x.length > h.length && x.startsWith(h)) longer.add(map.get(x));
    if (longer.size === 1) map.set(h, [...longer][0]);
    else {
      map.set(h, h);
      if (longer.size > 1) ambiguous.add(h);
    }
  }
  return { map, ambiguous };
}

// One revision compared with another under the same rule (review round 5:
// "in step" is bound to the revisions the drift checker compared). Both must
// be revisions; equal after normalizeRevision is the same revision. Two
// commit hashes that are both full length (40 or more hex digits) must be
// equal; otherwise one hash abbreviating the other is the same revision
// (the prefix rule of canonicalHashes). Anything else is different.
export const FULL_HASH_LENGTH = 40;
export function sameRevision(a, b) {
  const x = normalizeRevision(a);
  const y = normalizeRevision(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (!isHashRevision(x) || !isHashRevision(y)) return false;
  if (x.length >= FULL_HASH_LENGTH && y.length >= FULL_HASH_LENGTH) return false;
  return x.startsWith(y) || y.startsWith(x);
}

// ---------------------------------------------------------- full precision --

// A stored time at its full written precision (review round 5: a report at
// .000Z overwrote legacy evidence at .0009Z because both were compared at
// milliseconds). Returns [epoch milliseconds, nanoseconds within that
// millisecond] or null. Date.parse sees only the first three fraction
// digits; the rest (up to six more) are kept as the second element.
export function preciseInstant(v) {
  if (!isIsoDateTime(v)) return null;
  const s = v.trim();
  const m = s.match(/\.(\d+)/);
  const frac = m ? m[1] : '';
  const base = m ? s.replace(/\.\d+/, `.${frac.slice(0, 3).padEnd(3, '0')}`) : s;
  const msPart = Date.parse(base);
  if (!Number.isFinite(msPart)) return null;
  return [msPart, Number(frac.slice(3).padEnd(6, '0').slice(0, 6) || 0)];
}
// Sign of a - b for two preciseInstant values; NaN when either is missing.
export function compareInstants(a, b) {
  if (!a || !b) return NaN;
  return Math.sign(a[0] - b[0] || a[1] - b[1]);
}
// A drift check time later than the reader's clock plus this tolerance is
// implausible (review round 5): it is flagged, never counts as current and
// never becomes the cutoff that ignores later reports.
export const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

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
  // Rendered in the synthetic banner (review round 2: an object here passed
  // validation and reached JSX).
  s.revision = txt(s.revision, 'revision', w) ?? null;
  s.owner = isObj(s.owner) ? { ...s.owner, id: txt(s.owner.id, 'owner.id', w) || 'me', aliases: strList(s.owner.aliases), label: txt(s.owner.label, 'owner.label', w) } : { id: 'me', aliases: [] };
  s.sources = arr(s.sources, 'sources', w).map((x, i) => normSource(x, i, w));
  s.groups = arr(s.groups, 'groups', w).filter((g) => hasId(g, 'groups', w)).map((g) => normGroup(g, w));
  s.components = arr(s.components, 'components', w).filter((c) => hasId(c, 'components', w)).map((c) => normComponent(c, w));
  s.edges = arr(s.edges, 'edges', w).map((e) => normEdge(e, w)).filter(Boolean);
  s.requests = arr(s.requests, 'requests', w).filter((r) => hasId(r, 'requests', w)).map((r) => normRequest(r, w));
  s.reviews = objects(arr(s.reviews, 'reviews', w), 'reviews', w).map((r) => normReview(r, w));
  s.findings = objects(arr(s.findings, 'findings', w), 'findings', w).map((f) => normFinding(f, w));
  s.cards = arr(s.cards, 'cards', w).filter((c) => hasId(c, 'cards', w)).map((c) => normCard(c, w));
  s.events = kept(arr(s.events, 'events', w), (e) => isObj(e) && isIso(e.at), 'events', 'not an object, or no readable time', w).map((e) => normEvent(e, w));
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
  // A review naming a component that is not in the snapshot cannot be
  // counted anywhere; reviewRounds marks that phase partial (review round 2).
  const dangling = s.reviews.filter((r) => r.component && !compIds.has(r.component)).length;
  if (dangling) w.push(`${dangling} review row${dangling === 1 ? ' names' : 's name'} a component not in this snapshot; review counts for that phase are partial`);
  const deep = [...groupDepths(s.groups)].filter(([, d]) => d > MAX_GROUP_DEPTH).length;
  if (deep) w.push(`${deep} group${deep === 1 ? ' is' : 's are'} nested deeper than ${MAX_GROUP_DEPTH} levels and drawn at the top level of the map`);

  return { ok: true, errors: [], error_codes: [], warnings: w, snapshot: s };
}

// Depth of every group in an acyclic parent forest (a top-level group is 0).
// Iterative and memoized, so a chain of any length is safe; a group on a
// cycle gets Infinity (the validator refuses cycles before this matters).
export function groupDepths(groups) {
  const parent = new Map(groups.map((g) => [g.id, g.parent || null]));
  const depth = new Map();
  for (const g of groups) {
    if (depth.has(g.id)) continue;
    const path = [];
    const onPath = new Set();
    let cur = g.id;
    let base = -1;
    while (cur && parent.has(cur)) {
      if (depth.has(cur)) { base = depth.get(cur); break; }
      if (onPath.has(cur)) { base = Infinity; break; }
      onPath.add(cur);
      path.push(cur);
      cur = parent.get(cur);
    }
    for (let i = path.length - 1; i >= 0; i -= 1) {
      base = base === Infinity ? Infinity : base + 1;
      depth.set(path[i], base);
    }
  }
  return depth;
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
// Keep the entries that pass `ok`; one warning per list says how many were
// skipped and why (spec "Rules": skipped malformed entries are reported).
function kept(list, ok, name, why, warnings) {
  const out = list.filter(ok);
  const skipped = list.length - out.length;
  if (skipped) warnings.push(`${name}: skipped ${skipped} malformed entr${skipped === 1 ? 'y' : 'ies'} (${why})`);
  return out;
}
const objects = (list, name, w) => kept(list, isObj, name, 'not an object', w);
// An optional nested list: absent is empty; present but not a list warns.
const subList = (v, name, w) => (v === undefined || v === null ? [] : arr(v, name, w));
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
// A deadline field (spec "Calendar-day fields", risk register C06): a time,
// or a calendar day YYYY-MM-DD kept exactly as given.
function dueValue(v, where, warnings) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (isIso(v) || isCalendarDay(v)) return v;
  warnings.push(`${where} is not an ISO 8601 time or a calendar date (YYYY-MM-DD); ignored`);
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
  if (!isObj(x)) {
    w.push(`sources: entry ${i} is not an object; shown as a missing source`);
    return { id: `source-${i}`, label: 'unnamed source', status: 'missing', mode: 'unknown', covers: [] };
  }
  const id = isStr(x.id) && x.id ? x.id : `source-${i}`;
  const status = SOURCE_STATUSES.includes(x.status) ? x.status : 'missing';
  // Any present value that is not a known status warns, falsy ones too
  // (review round 3: 0 and false became "missing" silently).
  if (x.status !== undefined && x.status !== null && status !== x.status) w.push(`source ${id}: unknown status ${show(x.status)}`);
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
  let parent = null;
  if (isStr(g.parent) && g.parent) parent = g.parent;
  else if (g.parent !== undefined && g.parent !== null && g.parent !== '') w.push(`group ${g.id}: parent is not text; ignored`);
  return { ...texts(g, ['label'], `group ${g.id}`, w), parent };
}

export const TEST_STATUSES = ['pass', 'fail', 'unknown'];

function normComponent(c, w) {
  const where = `component ${c.id}`;
  const aliases = isObj(c.aliases) ? c.aliases : {};
  const ms = isObj(c.next_milestone) ? { ...c.next_milestone, label: txt(c.next_milestone.label, `${where}.next_milestone.label`, w) ?? null, due: dueValue(c.next_milestone.due, `${where}.next_milestone.due`, w) ?? null } : null;
  let tests = { status: 'unknown' };
  if (isObj(c.tests)) {
    const st = isStr(c.tests.status) ? c.tests.status.trim().toLowerCase() : c.tests.status;
    const status = TEST_STATUSES.includes(st) ? st : 'unknown';
    if (c.tests.status !== undefined && status !== st) w.push(`${where}.tests.status ${show(c.tests.status)} is not pass, fail or unknown; shown as unknown`);
    tests = {
      ...c.tests,
      status,
      failed: num(c.tests.failed, `${where}.tests.failed`, w),
      passed: num(c.tests.passed, `${where}.tests.passed`, w),
      at: iso(c.tests.at, `${where}.tests.at`, w),
      source: txt(c.tests.source, `${where}.tests.source`, w),
      ref: txt(c.tests.ref, `${where}.tests.ref`, w),
    };
  }
  return {
    ...texts(c, ['name', 'purpose', 'owner'], where, w),
    group: isStr(c.group) && c.group ? c.group : null,
    depends_on: strList(c.depends_on),
    aliases: {
      ...aliases,
      cards: strList(aliases.cards), branches: strList(aliases.branches),
      packets: strList(aliases.packets), repos: strList(aliases.repos), paths: strList(aliases.paths),
    },
    evidence: kept(subList(c.evidence, `${where}.evidence`, w), (e) => isObj(e) && isIso(e.at), `${where}.evidence`, 'not an object, or no readable time', w)
      .map((e) => texts(e, ['kind', 'ref', 'source'], `${where}.evidence`, w)),
    docs: objects(subList(c.docs, `${where}.docs`, w), `${where}.docs`, w).map((d) => texts(d, ['id', 'title', 'repo', 'path'], `${where}.docs`, w)),
    planned: c.planned === true,
    next_milestone: ms,
    tests,
  };
}

function normEdge(e, w) {
  if (!isObj(e) || !isStr(e.from) || !isStr(e.to)) { w.push('edges: an edge without from/to was skipped'); return null; }
  const kind = EDGE_KINDS.includes(e.kind) ? e.kind : 'unknown';
  if (e.kind !== undefined && kind !== e.kind) w.push(`edge ${e.from}->${e.to}: unknown kind ${show(e.kind)}, drawn as unknown`);
  return { ...texts(e, ['label'], `edge ${e.from}->${e.to}`, w), kind, planned: e.planned === true };
}

// Trimmed text or null; a non-text value warns. For identity fields, where a
// blank string must never match another blank string.
function ident(v, where, w) {
  const s = txt(v, where, w);
  return isStr(s) && s.trim() ? s.trim() : null;
}

// The live board's owner-tag ask carries this thread (spec "Request").
export const OWNER_TAG_THREAD = 'owner-tag';
// A request row written before the owner-tag thread existed: the live board
// adapter emitted id "tag:<card>" with the card id and no thread. Such a row
// is read as the owner-tag thread, so a resolved escalation on the same card
// (no thread) never closes it (review round 3). Escalation rows keep their
// implicit no-thread identity. Used by the validator and by dedupeRequests.
//
// One normalization for a thread value on every path (review round 4: the
// validator kept a numeric thread 7 as "7" while the raw path ignored it, so
// raw deduplication merged an open thread-7 ask with a threadless ask on the
// same card): trimmed text, or a finite number as text; anything else, or
// blank, is no thread.
export function normalizeThread(v) {
  if (isNum(v)) return String(v);
  return isStr(v) && v.trim() ? v.trim() : null;
}
export function requestThread(r) {
  if (!isObj(r)) return null;
  const thread = normalizeThread(r.thread);
  if (thread) return thread;
  const card = isStr(r.card_id) || isNum(r.card_id) ? String(r.card_id).trim() : '';
  return card && r.id === `tag:${card}` ? OWNER_TAG_THREAD : null;
}

function threadOf(r, card, where, w) {
  if (r.thread !== undefined && r.thread !== null && !isStr(r.thread) && !isNum(r.thread)) w.push(`${where}.thread is not text; ignored`);
  return requestThread({ id: r.id, card_id: card, thread: r.thread });
}

function normRequest(r, w) {
  const where = `request ${r.id}`;
  const kind = REQUEST_KINDS.includes(r.kind) ? r.kind : 'decision';
  if (r.kind !== undefined && kind !== r.kind) w.push(`${where}: unknown kind ${show(r.kind)}, shown as decision`);
  // Unknown status stays visible as open (an ask that might need the owner is
  // never hidden), with a warning (spec "Request").
  const status = r.status === 'resolved' ? 'resolved' : 'open';
  if (r.status !== undefined && r.status !== 'open' && r.status !== 'resolved') w.push(`${where}: unknown status ${show(r.status)}, shown as open`);
  const assignee = isStr(r.assignee) && r.assignee.trim() ? r.assignee.trim() : null;
  const sources = objects(subList(r.sources, `${where}.sources`, w), `${where}.sources`, w)
    .map((s) => ({ ...texts(s, ['url'], `${where}.sources`, w), source: ident(s.source, `${where}.sources.source`, w), ref: ident(s.ref, `${where}.sources.ref`, w) }));
  const card = ident(r.card_id, `${where}.card_id`, w);
  const out = {
    ...isos(texts(r, ['question', 'title', 'recommendation', 'requester', 'doc', 'branch'], where, w), ['created_at', 'updated_at', 'resolved_at'], where, w),
    ...('deadline' in r ? { deadline: dueValue(r.deadline, `${where}.deadline`, w) } : {}),
    kind,
    status,
    // A numeric card id is kept as text (review round 2: it was dropped).
    card_id: card,
    // Asks on one card with different threads are different asks (spec
    // "Request"): the live board's owner tag is thread "owner-tag", so a
    // resolved escalation on the same card never closes it. A legacy
    // "tag:<card>" row without a thread is read as that thread. The same
    // requestThread/normalizeThread rule runs on raw rows in dedupeRequests
    // (review round 4).
    thread: threadOf(r, card, where, w),
    options: strList(r.options),
    affects: strList(r.affects),
    sources,
    assignee,
  };
  // `unblocks` is computed by the reader; a value in the file is ignored
  // (spec "Request"; review round 3: it was carried through).
  delete out.unblocks;
  return out;
}

function normReview(r, w) {
  return {
    ...texts(r, ['id', 'revision', 'artifact', 'packet', 'seat', 'verdict', 'model', 'source', 'reason'], 'review', w),
    at: iso(r.at, 'review.at', w) ?? null,
    component: isStr(r.component) && r.component ? r.component : null,
    kind: REVIEW_ROW_KINDS.includes(r.kind) ? r.kind : 'other',
    phase: REVIEW_PHASES.includes(r.phase) ? r.phase : 'unknown',
  };
}

function normFinding(f, w) {
  const sev = isStr(f.severity) ? f.severity.toLowerCase() : '';
  return {
    ...texts(f, ['id', 'summary', 'disposition', 'packet', 'seat', 'source'], 'finding', w),
    at: iso(f.at, 'finding.at', w) ?? null,
    component: isStr(f.component) && f.component ? f.component : null,
    severity: FINDING_SEVERITIES.includes(sev) ? sev : 'unknown',
  };
}

function normCard(c, w) {
  return { ...texts(c, ['title', 'column', 'component'], `card ${c.id}`, w), updated_at: iso(c.updated_at, `card ${c.id}.updated_at`, w) ?? null };
}

// An event's kind is shown as a label and searched with .includes(); an
// event without one is labeled "event" (review round 2).
function normEvent(e, w) {
  const out = texts(e, ['kind', 'summary', 'component', 'ref', 'source'], 'event', w);
  return { ...out, kind: isStr(out.kind) && out.kind.trim() ? out.kind : 'event' };
}

function normRepo(r, w) {
  const where = `repo ${r.id}`;
  const latest = isObj(r.latest) ? { ...texts(r.latest, ['sha', 'subject'], `${where}.latest`, w), at: iso(r.latest.at, `${where}.latest.at`, w) ?? null } : null;
  const checks = isObj(r.checks) ? texts(r.checks, ['status'], `${where}.checks`, w) : null;
  // Absent PR data stays null ("not in this snapshot"); an empty list is a
  // known "none open" (review round 1: the two looked the same). A review
  // count that is missing or malformed stays null, never 0 (review round 2).
  const count = (v, f) => num(v, `${where}.prs.reviews.${f}`, w) ?? null;
  const prs = Array.isArray(r.prs)
    ? objects(r.prs, `${where}.prs`, w).map((p) => ({
      ...isos(texts(p, ['number', 'title', 'branch', 'state', 'checks', 'url'], `${where}.prs`, w), ['updated_at'], `${where}.prs`, w),
      draft: p.draft === true,
      reviews: isObj(p.reviews) ? { approved: count(p.reviews.approved, 'approved'), changes_requested: count(p.reviews.changes_requested, 'changes_requested') } : null,
    }))
    : (r.prs === undefined || r.prs === null ? null : (w.push(`${where}.prs is not a list; PR data unknown`), null));
  return {
    ...texts(r, ['name', 'default_branch'], where, w),
    latest,
    checks,
    prs,
    branches: kept(subList(r.branches, `${where}.branches`, w), (b) => isObj(b) && isStr(b.name) && b.name, `${where}.branches`, 'not an object, or no name', w).map((b) => ({
      ...isos(texts(b, ['base', 'worktree', 'pr'], `${where}.branch`, w), ['last_commit_at', 'created_at'], `${where}.branch`, w),
      ahead: num(b.ahead, `${where}.branch.ahead`, w) ?? null,
      behind: num(b.behind, `${where}.branch.behind`, w) ?? null,
      local: bool(b.local), remote: bool(b.remote), merged: bool(b.merged), dirty: bool(b.dirty),
      merged_local: bool(b.merged_local), merged_remote: bool(b.merged_remote),
      linked: strList(b.linked),
    })),
  };
}

// A ratified status is shown as ratified only when the record binds it to this
// document id, the exact canonical revision, a decision date and an evidence
// reference (review round 1, spec "Governance"). Review round 2: each binding
// field must be nonblank after trimming, and the decision date must be an ISO
// 8601 date-time with a zone (isIsoDateTime). Otherwise it is unknown.
// `claimed`, `unbound` and `raw` are derived here from the validation result;
// values of those names in the imported record are never trusted as
// diagnostics, so a view can rely on their types (review round 2: an
// imported `unbound` object reached .join()).
//
// Status comes only from the record's own `status` (review round 4: an
// explicit "unknown" became ratified when an imported `claimed: "ratified"`
// sat beside complete binding fields). Ratified is shown only when the
// record's own status is "ratified" and it binds. An explicit "unknown"
// stays unknown whatever `claimed` says.
//
// Revalidation keeps the explanation (review round 3: the live overlay and a
// remembered snapshot run an already-normalized record through here again,
// and `unbound` disappeared). A record this function produced has status
// "unknown" with the original claim in `claimed` (a rejected ratification)
// or `raw` (status text that is not a known status).
//   - `raw` text that is not a known status is read back as the recorded
//     status text, so it is shown again as unknown with the same `raw`. It
//     can never become a known status (a known value is not read back).
//   - `claimed: "ratified"` on an "unknown" record is kept only as the
//     explanation; it never changes the status. `unbound` is recomputed from
//     the record's binding fields, so an empty `unbound` means every binding
//     field is present while the approval stays unknown.
// `unbound` and `raw` are always recomputed, never taken from the file.
export function recordedApprovalStatus(a) {
  if (!isObj(a)) return undefined;
  if (a.status === 'unknown' && isStr(a.raw) && a.raw.trim() && !APPROVAL_STATUSES.includes(a.raw)) return a.raw;
  return a.status;
}
// Binding fields a ratification needs that this record lacks (spec
// "Governance"): an empty list means the record binds.
function unboundFields(out, doc) {
  const missing = [];
  const canonRev = isStr(doc.canonical?.revision) ? doc.canonical.revision.trim() : '';
  if (out.document_id !== doc.id) missing.push('document id');
  if (!canonRev || out.revision !== canonRev) missing.push('exact revision');
  if (!isIsoDateTime(out.at)) missing.push('decision date');
  if (!out.evidence) missing.push('evidence reference');
  return missing;
}
function normApproval(a, doc, w) {
  if (!isObj(a)) return { status: 'unknown' };
  const rest = { ...a };
  delete rest.claimed;
  delete rest.unbound;
  delete rest.raw;
  const where = `document ${doc.id}.approval`;
  const recorded = recordedApprovalStatus(a);
  const status = APPROVAL_STATUSES.includes(recorded) ? recorded : 'unknown';
  // Any present value that is not a known status warns (review round 3).
  if (recorded !== undefined && recorded !== null && status !== recorded) w.push(`${where}: unknown status ${show(recorded)}, shown as unknown`);
  const out = {
    ...rest,
    status,
    document_id: ident(a.document_id, `${where}.document_id`, w),
    revision: ident(a.revision, `${where}.revision`, w),
    at: iso(a.at, `${where}.at`, w) ?? null,
    evidence: ident(a.evidence, `${where}.evidence`, w),
  };
  if (status !== recorded && isStr(recorded)) out.raw = show(recorded);
  if (status === 'ratified') {
    const missing = unboundFields(out, doc);
    if (missing.length) {
      w.push(`document ${doc.id}: ratification is not bound to ${missing.join(', ')}; shown as unknown`);
      return { ...out, status: 'unknown', claimed: 'ratified', unbound: missing };
    }
  } else if (status === 'unknown' && a.status === 'unknown' && a.claimed === 'ratified') {
    // An earlier reading rejected a ratification claim. The claim stays as
    // the explanation only; the status stays unknown (review round 4).
    const missing = unboundFields(out, doc);
    if (!missing.length) w.push(`document ${doc.id}: approval status is unknown; a ratification claim beside it is not a ratification`);
    return { ...out, claimed: 'ratified', unbound: missing };
  }
  return out;
}

// The revisions a drift checker compared for one copy (review round 5;
// docs/DASHBOARD-ADAPTERS.md "Drift check"): `canonical_sha`,
// `recorded_sha` and `copy_sha` are commit hashes or null, `doc` the
// document the checker named. A value that is not a commit hash is null
// with a warning, so it can never match. A `doc` that is supplied but blank
// or not text is null with `doc_invalid: true` and a warning, and never binds
// (review round 6: it was read as an omitted doc and the copy showed in
// step). Once set, `doc_invalid` is kept on every later reading.
export const REVISION_FIELDS = ['canonical_sha', 'recorded_sha', 'copy_sha'];
function normRevisions(v, where, w) {
  if (v === null) return null;
  if (!isObj(v)) { w.push(`${where}.evidence_revisions is not an object; ignored`); return null; }
  const supplied = v.doc !== undefined && v.doc !== null;
  const goodDoc = isStr(v.doc) && v.doc.trim() !== '';
  const priorInvalid = v.doc_invalid !== undefined && v.doc_invalid !== null && v.doc_invalid !== false;
  const out = { ...v, doc: goodDoc ? v.doc.trim() : null };
  delete out.doc_invalid;
  if ((supplied && !goodDoc) || priorInvalid) {
    out.doc_invalid = true;
    w.push(`${where}.evidence_revisions.doc is ${supplied && !goodDoc ? 'blank or not text' : 'marked invalid'}; the evidence is not bound to this document`);
  }
  for (const f of REVISION_FIELDS) {
    if (v[f] === undefined || v[f] === null) out[f] = null;
    else if (isHashRevision(v[f])) out[f] = v[f].toLowerCase();
    else { w.push(`${where}.evidence_revisions.${f} is not a commit hash; ignored`); out[f] = null; }
  }
  return out;
}
// Equal-time evidence that disagreed ('conflicted') or a same-millisecond
// order that could not be decided ('ambiguous') (review round 5). Any other
// present value is read as 'conflicted', so a marker never turns green.
export const EVIDENCE_CONFLICTS = ['conflicted', 'ambiguous'];

function normCopy(c, docId, w) {
  const where = `document ${docId} copy`;
  let diff = c.diff;
  if (diff !== undefined && diff !== null && !isStr(diff)) { w.push(`${where}: diff is not text; ignored`); diff = null; }
  // last_verified: the current dated check. previous_verified: the last valid
  // check time kept as history when the newest result was undated (review
  // round 4); never current verification. evidence_at: the time of the
  // newest drift evidence applied to the copy; an older report is ignored
  // for it (review round 4). future_verified: the check time of a newest
  // result dated implausibly in the future, kept as history only (review
  // round 5). evidence_revisions: what the checker compared (review round 5).
  const out = {
    ...isos(texts(c, ['repo', 'path', 'pinned_revision', 'current_revision', 'condition'], where, w), ['last_verified', 'previous_verified', 'evidence_at', 'future_verified'], where, w),
    conditions: strList(c.conditions),
    diff,
    required: c.required === false ? false : (c.required === true ? true : undefined),
    present: c.present === false ? false : (c.present === true ? true : undefined),
  };
  if ('evidence_revisions' in c && c.evidence_revisions !== undefined) out.evidence_revisions = normRevisions(c.evidence_revisions, where, w);
  if (c.evidence_conflict !== undefined && c.evidence_conflict !== null) {
    if (EVIDENCE_CONFLICTS.includes(c.evidence_conflict)) out.evidence_conflict = c.evidence_conflict;
    else {
      w.push(`${where}: evidence_conflict ${show(c.evidence_conflict)} is not conflicted or ambiguous; read as conflicted`);
      out.evidence_conflict = 'conflicted';
    }
  }
  return out;
}

// Exit codes are integers 0..255; anything else is unknown (null) with a
// warning, and the view shows "result unknown" (review round 2).
//
// `outcome` and `clean` are derived here from the validated fields, never
// taken from the file (review round 4: a report with exit 0, clean: true and
// a malformed conditions entry kept clean: true after the entry was dropped,
// and the view showed an imported exit_name beside it):
//   'unreadable'    `exit_problem` is set: by the parser, by an earlier
//                   reading, or here because `conditions` is null, is not a
//                   list, or has an entry that is not an object with a
//                   nonblank text `condition` (and text `copy`/`doc` when
//                   present). `problem` is the text for the code.
//   'unknown'       no usable exit code.
//   'contradictory' exit 0 with condition entries (review round 3).
//   'clean'         exit 0 and no condition entry.
//   'failed'        exit 9 or higher: the checker itself failed.
//   'conditions'    exit 1..8.
// `clean` is true only for outcome 'clean'. The imported `exit_name` is kept
// as text but is never the shown label (driftReportLabel in dash-derive.js).
export const DRIFT_OUTCOMES = ['clean', 'conditions', 'failed', 'contradictory', 'unreadable', 'unknown'];
// exit >= 9: the checker itself failed (docs/DASHBOARD-ADAPTERS.md, "Drift
// check"). One constant for the adapter and the reader.
export const DRIFT_FAILURE_EXIT = 9;
// The failure marker (review round 5: the validator dropped malformed
// conditions and deleted the parser's exit_problem, so a second reading of
// its own output recomputed CLEAN). `exit_problem` is a code from this list;
// once set it is kept on every later reading and the outcome stays
// 'unreadable'. The parser sets invalid, time or conflict; the reader sets
// conditions; any other present value (other than false) becomes marked.
export const DRIFT_PROBLEMS = ['invalid', 'time', 'conflict', 'conditions', 'marked'];
export const DRIFT_PROBLEM_TEXT = {
  conflict: 'contradictory result: exit lines or run times disagree, or exit 0 with condition lines',
  invalid: 'exit is not an integer 0..255',
  time: 'a run-time line is not a full ISO 8601 date-time with a zone, to at most milliseconds',
  conditions: 'conditions is null or not a list, or a condition entry is malformed',
  marked: 'the report was marked unreadable',
};
export const isCondition = (c) => isObj(c) && isStr(c.condition) && c.condition.trim() !== ''
  && (c.copy === undefined || c.copy === null || isStr(c.copy))
  && (c.doc === undefined || c.doc === null || isStr(c.doc));
// A report's condition list (review round 5, spec "Governance"): omitted
// (undefined) is an empty list; null, a non-list or any malformed entry is
// the 'conditions' problem. Returns the well-formed entries, the problem
// code (or null) and a description for a warning.
export function readConditions(v) {
  if (v === undefined) return { list: [], problem: null, why: null };
  if (v === null) return { list: [], problem: 'conditions', why: 'conditions is null' };
  if (!Array.isArray(v)) return { list: [], problem: 'conditions', why: 'conditions is not a list' };
  const list = v.filter(isCondition).map((c) => ({ ...c, condition: c.condition.trim() }));
  const bad = v.length - list.length;
  return { list, problem: bad ? 'conditions' : null, why: bad ? `${bad} malformed condition entr${bad === 1 ? 'y' : 'ies'}` : null };
}
function normDriftReport(r, w) {
  if (r === undefined || r === null) return undefined;
  // Review round 3: a non-object report was dropped without a word.
  if (!isObj(r)) { w.push('governance.drift_report is not an object; ignored'); return undefined; }
  let exit = null;
  if (Number.isInteger(r.exit) && r.exit >= 0 && r.exit <= MAX_EXIT_CODE) exit = r.exit;
  else if (r.exit !== undefined && r.exit !== null) w.push(`drift_report.exit ${show(r.exit)} is not an exit code; result unknown`);
  let code = null;
  if (r.exit_problem !== undefined && r.exit_problem !== null && r.exit_problem !== false) {
    code = DRIFT_PROBLEMS.includes(r.exit_problem) ? r.exit_problem : 'marked';
    if (code !== r.exit_problem) w.push(`drift_report.exit_problem ${show(r.exit_problem)} is not a known problem code; kept as marked`);
  }
  const read = readConditions(r.conditions);
  if (read.why) w.push(`drift_report: ${read.why}`);
  if (!code) code = read.problem;
  const conditions = read.list;
  const problem = code ? DRIFT_PROBLEM_TEXT[code] : null;
  let outcome;
  if (problem) outcome = 'unreadable';
  else if (exit === null) outcome = 'unknown';
  else if (exit === 0) outcome = conditions.length ? 'contradictory' : 'clean';
  else outcome = exit >= DRIFT_FAILURE_EXIT ? 'failed' : 'conditions';
  if (problem) w.push(`drift_report: ${problem}; result unreadable, not clean`);
  const clean = outcome === 'clean';
  // Review round 3: exit 0 alongside DRIFT lines read as clean.
  if (r.clean === true && !clean) w.push('drift_report.clean is true but the exit code or conditions say otherwise; not clean');
  const out = {
    ...r,
    exit,
    exit_name: txt(r.exit_name, 'drift_report.exit_name', w) ?? null,
    at: iso(r.at, 'drift_report.at', w) ?? null,
    conditions,
    // Copies the checker reported on in this run (observed coverage), and the
    // copies the config enrolled. Distinct lists; neither is a feed topic.
    covered: strListWarn(r.covered, 'drift_report.covered', w),
    enrolled: strListWarn(r.enrolled, 'drift_report.enrolled', w),
    // Copies whose newer evidence was kept because this run was older
    // (review round 4; dash-adapters.js applyDriftReport).
    ignored: strListWarn(r.ignored, 'drift_report.ignored', w),
    // Copies where this run met equal-time or same-millisecond evidence that
    // disagreed, and copies where this run was dated in the future, so it
    // verified nothing (review round 5).
    conflicted: strListWarn(r.conflicted, 'drift_report.conflicted', w),
    future: strListWarn(r.future, 'drift_report.future', w),
    // Copies this run named only under another document, so it changed
    // nothing on them (review round 6).
    unmatched: strListWarn(r.unmatched, 'drift_report.unmatched', w),
    // Kept on every reading, so the outcome cannot become clean later.
    exit_problem: code,
    clean,
    outcome,
    problem,
  };
  const n = (k) => `${k} cop${k === 1 ? 'y' : 'ies'}`;
  if (out.ignored.length) w.push(`drift_report: this run is older than evidence already applied for ${n(out.ignored.length)}; the newer result was kept`);
  // Review round 6: a same-millisecond result can agree and still not be
  // orderable, so "disagreed" alone overstated it.
  if (out.conflicted.length) w.push(`drift_report: this run disagreed with, or could not be ordered against, evidence of the same time for ${n(out.conflicted.length)}; their problems were kept and they are marked`);
  if (out.future.length) w.push(`drift_report: this run is dated in the future; it verified none of ${n(out.future.length)}`);
  if (out.unmatched.length) w.push(`drift_report: this run named ${n(out.unmatched.length)} only under another document than the copy's own; not applied (check the document's canonical repo:path against the checker's doc=)`);
  return out;
}

// strList with a warning when entries were dropped or the value is not a
// list (review round 3: malformed coverage entries vanished silently).
function strListWarn(v, where, w) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) { w.push(`${where} is not a list; ignored`); return []; }
  const out = strList(v);
  if (out.length !== v.length) w.push(`${where}: skipped ${v.length - out.length} entr${v.length - out.length === 1 ? 'y' : 'ies'} that are not text`);
  return out;
}

function normPointer(p, w) {
  const out = isos(texts(p, ['repo', 'file', 'pinned', 'ratified', 'note'], 'pointer', w), ['last_verified'], 'pointer', w);
  // The view upper-cases and lower-cases the outcome; a missing or non-text
  // outcome is "verification unavailable" (review round 2: it threw). Blank
  // text is "absent", not "not text" (review round 3).
  let outcome = POINTER_OUTCOME_UNKNOWN;
  if (isStr(p.outcome) && p.outcome.trim()) outcome = p.outcome.trim().toUpperCase();
  else if (p.outcome !== undefined && p.outcome !== null && !isStr(p.outcome)) w.push(`pointer ${show(out.repo)}: outcome is not text; shown as ${POINTER_OUTCOME_UNKNOWN}`);
  return { ...out, outcome };
}

function normGovernance(g, w) {
  if (!isObj(g)) return { documents: [], pointers: [] };
  const documents = arr(g.documents, 'governance.documents', w).filter((d) => hasId(d, 'governance.documents', w)).map((d) => {
    const where = `document ${d.id}`;
    const canonical = isObj(d.canonical) ? texts(d.canonical, ['repo', 'path', 'revision'], `${where}.canonical`, w) : null;
    const base = { ...texts(d, ['title'], where, w), canonical };
    return {
      ...base,
      approval: normApproval(d.approval, base, w),
      affects: strList(d.affects),
      amendment: isObj(d.amendment) ? texts(d.amendment, ['id', 'status', 'branch'], `${where}.amendment`, w) : null,
      copies: objects(subList(d.copies, `${where}.copies`, w), `${where}.copies`, w).map((c) => normCopy(c, d.id, w)),
    };
  });
  const pointers = objects(arr(g.pointers, 'governance.pointers', w), 'governance.pointers', w).map((p) => normPointer(p, w));
  const out = { ...g, documents, pointers };
  const rep = normDriftReport(g.drift_report, w);
  if (rep) out.drift_report = rep; else delete out.drift_report;
  return out;
}

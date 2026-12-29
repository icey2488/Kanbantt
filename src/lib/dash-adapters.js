// Read-only adapters that turn existing records into snapshot rows. They take
// text or plain objects that the caller already has (a drift-check report, a
// CSV export of a review log, `git` output, board cards) and return rows; they
// never open a file, a socket or a URL themselves. docs/DASHBOARD-ADAPTERS.md
// is the spec each adapter follows.

import {
  normalizeRevision, canonicalHashes, isHashRevision, MAX_EXIT_CODE, isIsoDateTime, isCalendarDate, OWNER_TAG_THREAD,
  DRIFT_FAILURE_EXIT, DRIFT_PROBLEM_TEXT, readConditions, preciseInstant, compareInstants, FUTURE_TOLERANCE_MS,
  REVISION_FIELDS,
} from './dash-schema.js';

// One revision rule for the adapter and the reader (review round 2).
export { normalizeRevision, OWNER_TAG_THREAD, DRIFT_FAILURE_EXIT };

// ------------------------------------------------------------------ CSV ----

// RFC 4180: quoted fields, doubled quotes, CRLF or LF, embedded newlines.
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let q = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else q = false;
      } else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c !== ''));
}

// Rows -> objects keyed by header. Header names are matched case-insensitively
// so a renamed or reordered sheet column still lines up.
export function csvObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

const get = (row, ...names) => {
  for (const n of names) {
    const want = n.toLowerCase().replace(/\s+/g, '');
    const k = Object.keys(row).find((x) => x.toLowerCase().replace(/\s+/g, '') === want);
    if (k && row[k] !== '') return row[k];
  }
  return '';
};

// ----------------------------------------------------------- drift-check ----

// The drift-check report wire contract (docs/DASHBOARD-ADAPTERS.md, "Drift
// check"). Plain text, one item per line:
//   NAME key=value ...        a condition; values may contain spaces (a value
//                             runs until the next " key=" token)
//   CHECKED copy=repo:path doc=repo:path canonical_sha=<hex> recorded_sha=<hex> copy_sha=<hex>
//                             a copy the run covered with no condition, and
//                             the revisions it compared (review round 5; the
//                             revision keys are optional, for older exports)
//   at: <ISO 8601>            when the checker ran (also ran_at:/generated_at:)
//   exit: N (NAME)            the checker's exit code and name (name optional)
// Output: { exit, exit_name, at, conditions: [{ condition, copy, ... }],
// covered: ['repo:path', ...], checked: [{ copy, doc, canonical_sha,
// recorded_sha, copy_sha }], clean, exit_problem }. One field-name set, used
// by the builder, the snapshot and the Governance view (review round 1).
// A revision value that is not a commit hash (7..64 hex digits) is null, so
// it never binds a copy.
// `covered` is observed coverage only: copies the checker itself named in
// this run. A config's enrolled copies are a separate list and never count as
// covered (review round 2).
// `exit_problem` is set when the result cannot be trusted, and is a feed
// failure in applyDriftReport:
//   'invalid'   an exit line that is not an integer 0..255 (review round 2);
//   'time'      a run-time line (at:, ran_at:, generated_at:) whose value is
//               not a drift time (isDriftTime) (review round 4: one valid
//               time beside a malformed one was accepted);
//   'conflict'  two exit lines that disagree (review round 2), two run times
//               that disagree, or exit 0 alongside condition lines (review
//               round 3: that read as clean).
// `clean` is true only for exit 0 with no condition line.
// `at` is set only when every run-time line is a drift time and they all
// name the same instant. A report with no run-time line is undated.

// A drift time: a full ISO 8601 date-time with a zone whose calendar fields
// are real (isIsoDateTime, review round 3), with at most millisecond
// precision. The wire format stops at milliseconds because that is the
// precision times are compared at (review round 4: two different
// sub-millisecond times compared as equal), so a longer fraction is refused
// rather than silently rounded.
export function isDriftTime(v) {
  return isIsoDateTime(v) && !/\.\d{4,}/.test(String(v));
}

const hashOrNull = (v) => (isHashRevision(v) ? v.toLowerCase() : null);
// A doc that is supplied but blank (or not text) is kept as given, so
// document matching can refuse it (review round 6); an absent doc is null.
function checkedEntry(e) {
  const doc = e.doc === undefined || e.doc === null ? null : (typeof e.doc === 'string' && e.doc.trim() ? e.doc.trim() : e.doc);
  const out = { copy: e.copy, doc };
  for (const f of REVISION_FIELDS) out[f] = hashOrNull(e[f]);
  return out;
}

export function parseDriftReport(text) {
  const conditions = [];
  const checked = [];
  const covered = new Set();
  const exits = [];
  const times = new Set();
  let badTime = false;
  for (const raw of String(text).split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    const e = line.match(/^exit:\s*(.*)$/i);
    if (e) {
      const m = e[1].trim().match(/^(\d{1,3})(?:\s*\(([A-Za-z_]+)\))?$/);
      const code = m ? Number(m[1]) : NaN;
      exits.push(m && code <= MAX_EXIT_CODE ? { exit: code, name: m[2] ? m[2].toUpperCase() : null } : { invalid: true });
      continue;
    }
    // Every run-time line is validated, whatever follows the colon.
    const t = line.match(/^(?:at|ran_at|generated_at):(.*)$/i);
    if (t) {
      const v = t[1].trim();
      if (isDriftTime(v)) times.add(new Date(Date.parse(v)).toISOString());
      else badTime = true;
      continue;
    }
    const c = line.match(/^([A-Z_]{4,})\s+(.*)$/);
    if (!c) continue;
    const detail = {};
    const re = /([a-z_]+)=((?:(?!\s[a-z_]+=).)*)/g;
    let kv;
    while ((kv = re.exec(c[2]))) detail[kv[1]] = kv[2].trim();
    if (detail.copy) covered.add(detail.copy);
    if (c[1] === 'CHECKED') {
      if (detail.copy) checked.push(checkedEntry(detail));
      continue;
    }
    conditions.push({ ...detail, condition: c[1] });
  }
  let exit = null;
  let exitName = null;
  let problem = null;
  if (exits.some((x) => x.invalid)) problem = 'invalid';
  else if (badTime) problem = 'time';
  else if (new Set(exits.map((x) => x.exit)).size > 1) problem = 'conflict';
  else if (exits.length) {
    exit = exits[0].exit;
    const names = [...new Set(exits.map((x) => x.name).filter(Boolean))];
    if (names.length > 1) problem = 'conflict';
    else exitName = names[0] || null;
  }
  if (!problem && times.size > 1) problem = 'conflict';
  if (!problem && exit === 0 && conditions.length) problem = 'conflict';
  if (problem) { exit = null; exitName = null; }
  const at = !badTime && times.size === 1 ? [...times][0] : null;
  return { exit, exit_name: exitName, at, conditions, covered: [...covered], checked, clean: !problem && exit === 0 && conditions.length === 0, exit_problem: problem };
}

// Attach a drift-check run to the copies of governance documents.
//   - A run that did not finish or cannot be read is a feed failure: no exit
//     line, an exit >= 9, an exit that is not an integer 0..255, or exit lines
//     that contradict each other. This throws, the builder records the feed
//     as an error, and no copy changes.
//   - Only copies the checker named in this run change (a condition line or a
//     CHECKED line). Enrollment from the builder config (opts.enrolled) is
//     never evidence: an enrolled copy the run did not name keeps its prior
//     condition and last_verified untouched (review round 2).
//   - A covered copy gets every condition the run reported for it (a copy can
//     be both DRIFT and PIN_MISMATCH); a covered copy with none is cleared,
//     including any stored diff from an earlier drifted run.
//   - Only a dated run verifies (review round 3). With a valid checker time
//     (report.at), a named copy takes exactly the conditions this run
//     reported; one with none is cleared, including its old diff, and
//     last_verified is set to report.at.
//   - An undated run (no run-time line at all) verifies nothing: a named
//     copy keeps its old conditions and diff and gains any condition this
//     run reported (problems are never dropped). Its last_verified is
//     cleared, so an earlier run's date never makes it look current, and
//     the earlier valid check time moves to previous_verified, kept as
//     history only (review round 4). Neither the builder's clock nor a
//     config date is substituted. A run-time line that is present but not a
//     drift time is a feed failure (exit_problem 'time'), not an undated run.
//   - Evidence never goes backwards (review round 4: a December 16 CHECKED
//     cleared a December 18 DRIFT, its diff and its last_verified). Each copy
//     keeps evidence_at, the time of the newest dated evidence applied to it
//     (else its last_verified or previous_verified, for a copy written before
//     evidence_at existed). Times are compared at their full written
//     precision (review round 5: a .000Z report overwrote .0009Z evidence).
//     A dated run older than that is ignored for that copy: nothing on the
//     copy changes, and the copy key is recorded in opts.ignored (when
//     given) and a warning in opts.warnings (when given).
//   - Equal times (review round 5). A run at the same instant whose result
//     for the copy is identical (same condition names, same compared
//     revisions) is a replay and changes nothing. One that disagrees keeps
//     every condition from both, drops the compared revisions, and marks the
//     copy evidence_conflict 'conflicted'. A run in the same millisecond as
//     a stored time with finer digits cannot be ordered: it is handled the
//     same way, even when the results agree, and marked 'ambiguous'. Both
//     record the copy key in opts.conflicted (when given).
//   - Future times (review round 5). A run dated later than opts.now (default
//     the current clock) plus FUTURE_TOLERANCE_MS verifies nothing: it is
//     applied like an undated run, its time is kept as future_verified, and
//     the copy key is recorded in opts.future (when given). A stored time in
//     the future is never the cutoff that ignores a later report.
//   - Revisions (review round 5). A dated run stores, as evidence_revisions,
//     the revisions from the run's CHECKED line for the copy (report.checked)
//     that names this document (below). No such line, lines that disagree,
//     or a line without revision keys store null. Whether the copy is in
//     step is decided by the reader (governanceRows), which compares them
//     with the snapshot's revisions.
//   - Document matching comes first (review round 6: a newer CHECKED for
//     src:OTHER.md cleared the DRIFT, diff and verification time of the
//     src:POLICY.md copy at the same path). A condition or CHECKED line
//     belongs to this document when its doc is absent, or is text naming the
//     document's canonical repo:path (any doc, when the document has no
//     canonical location). A doc that is present but blank or not text names
//     no document. A copy is changed only by lines that belong to its
//     document; a copy named only by lines for another document is left
//     exactly as it was, and its key is recorded in opts.unmatched (when
//     given) with a warning. A hand-made report's `covered` list counts only
//     for a copy that no condition or CHECKED line names.
// The newest evidence time already applied to a copy, at full precision
// (preciseInstant), or null. A stored time later than `futureLimit` (a
// preciseInstant, or epoch milliseconds) is skipped: it never becomes the
// cutoff. The comparison is at full precision (review round 6: evidence one
// nanosecond past the limit was compared in milliseconds and counted).
export function copyEvidenceInstant(c, futureLimit = Infinity) {
  const limit = Array.isArray(futureLimit) ? futureLimit : [futureLimit, 0];
  let best = null;
  for (const v of [c.evidence_at, c.last_verified, c.previous_verified]) {
    const p = preciseInstant(v);
    if (!p || compareInstants(p, limit) > 0) continue;
    if (!best || compareInstants(p, best) > 0) best = p;
  }
  return best;
}

// The applied drift state of one copy (review round 6: a rebuild that kept
// only the evidence times turned "drifted" and "evidence conflicted" into
// "checked, revision unbound"). Everything applyDriftReport writes on a copy;
// carrying all of it forward is what keeps a rebuild from changing a copy's
// state when the older export is ignored (docs/DASHBOARD-ADAPTERS.md, "Drift
// check").
export const DRIFT_STATE_FIELDS = [
  'condition', 'conditions', 'drift_detail', 'diff', 'present',
  'last_verified', 'previous_verified', 'evidence_at', 'future_verified',
  'evidence_revisions', 'evidence_conflict',
];

// Carry the applied drift state from an earlier snapshot's documents onto the
// builder config's documents, before a new drift report is applied. Copies
// are matched by document id and repo:path. For a matched copy the earlier
// snapshot's state replaces the config's whole drift state (every field in
// DRIFT_STATE_FIELDS; a field the earlier copy lacks is removed), unless the
// config's own copy carries strictly newer evidence (copyEvidenceInstant), in
// which case the config's copy is kept. Definitions (repo, path, pins,
// required, canonical, approval) always come from the config. Returns
// { documents, carried: ['<doc id> <repo:path>', ...] }.
export function carryDriftState(documents, previousDocuments) {
  const prevCopies = new Map();
  for (const d of Array.isArray(previousDocuments) ? previousDocuments : []) {
    if (!d || typeof d !== 'object') continue;
    for (const c of Array.isArray(d.copies) ? d.copies : []) {
      if (c && typeof c === 'object') prevCopies.set(JSON.stringify([d.id, `${c.repo}:${c.path}`]), c);
    }
  }
  const carried = [];
  const out = (documents || []).map((d) => ({
    ...d,
    copies: (d.copies || []).map((c) => {
      const prev = prevCopies.get(JSON.stringify([d.id, `${c.repo}:${c.path}`]));
      if (!prev) return c;
      if (compareInstants(copyEvidenceInstant(c), copyEvidenceInstant(prev)) > 0) return c;
      const next = { ...c };
      for (const f of DRIFT_STATE_FIELDS) {
        if (prev[f] !== undefined) next[f] = prev[f];
        else delete next[f];
      }
      carried.push(`${d.id} ${c.repo}:${c.path}`);
      return next;
    }),
  }));
  return { documents: out, carried };
}
const presentDoc = (v) => v !== undefined && v !== null;
// True when a line's doc names this document (see "Document matching").
function docMatches(doc, canonKey) {
  if (!presentDoc(doc)) return true;
  if (typeof doc !== 'string' || !doc.trim()) return false;
  return !canonKey || doc.trim() === canonKey;
}
const condNames = (c) => [...new Set([c.condition, ...(Array.isArray(c.conditions) ? c.conditions : [])].filter(Boolean))];
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const revKey = (r) => JSON.stringify(r ? [r.doc ?? null, ...REVISION_FIELDS.map((f) => r[f] ?? null)] : null);
// The CHECKED entries of a report that name one copy of one document.
function checkedFor(report, key, canonKey) {
  return (Array.isArray(report.checked) ? report.checked : [])
    .filter((e) => e && typeof e === 'object' && e.copy === key && docMatches(e.doc, canonKey));
}
// The revisions one dated run compared for one copy of one document.
function checkedRevisions(report, key, canonKey) {
  const sets = new Map();
  for (const e of checkedFor(report, key, canonKey)) {
    const r = checkedEntry(e);
    delete r.copy;
    sets.set(revKey(r), r);
  }
  if (sets.size !== 1) return null;
  const r = [...sets.values()][0];
  return REVISION_FIELDS.some((f) => r[f]) ? r : null;
}
function unreadable(code) {
  return new Error(`drift check result unreadable (${DRIFT_PROBLEM_TEXT[code] || DRIFT_PROBLEM_TEXT.marked}); copies left unchanged`);
}
// opts.now as a preciseInstant: an epoch-millisecond number, an ISO time kept
// at its full written precision, else the current clock.
function nowInstant(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return [v, 0];
  const precise = typeof v === 'string' ? preciseInstant(v) : null;
  if (precise) return precise;
  const p = typeof v === 'string' ? Date.parse(v) : NaN;
  return [Number.isFinite(p) ? p : Date.now(), 0];
}
export function applyDriftReport(documents, report, opts = {}) {
  if (report.exit_problem) throw unreadable(report.exit_problem);
  if (!Number.isInteger(report.exit) || report.exit < 0 || report.exit >= DRIFT_FAILURE_EXIT) {
    throw new Error(`drift check did not complete (${report.exit === null || report.exit === undefined ? 'no exit line' : `exit ${report.exit} ${report.exit_name || ''}`.trim()}); copies left unchanged`);
  }
  // Omitted conditions are an empty list; null, a non-list or a malformed
  // entry is unreadable (review round 5: the reader's rule, spec
  // "Governance").
  const read = readConditions(report.conditions);
  if (read.problem) throw unreadable(read.problem);
  const conditions = read.list;
  if (report.exit === 0 && conditions.length) throw unreadable('conflict');
  // A hand-made report object follows the same time rule as the text.
  if (report.at !== undefined && report.at !== null && !isDriftTime(report.at)) throw unreadable('time');
  const at = report.at ? new Date(Date.parse(report.at)).toISOString() : null;
  const atP = at ? preciseInstant(at) : null;
  const now = nowInstant(opts.now);
  const futureLimit = [now[0] + FUTURE_TOLERANCE_MS, now[1]];
  const future = !!atP && compareInstants(atP, futureLimit) > 0;
  const listed = new Set(Array.isArray(report.covered) ? report.covered : []);
  const checkedAll = Array.isArray(report.checked) ? report.checked : [];
  // Copies some condition or CHECKED line names, for any document.
  const named = new Set([...conditions, ...checkedAll].filter((x) => x && typeof x === 'object').map((x) => x.copy));
  const record = (name, key) => { if (Array.isArray(opts[name])) opts[name].push(key); };
  const warn = (text) => { if (Array.isArray(opts.warnings)) opts.warnings.push(text); };
  // Copies of these documents, and those this run changed or could change.
  const copyKeys = new Set();
  const matched = new Set();
  const out = documents.map((d) => {
    const canonKey = d.canonical?.repo && d.canonical?.path ? `${d.canonical.repo}:${d.canonical.path}` : null;
    return {
      ...d,
      copies: (d.copies || []).map((c) => {
        const key = `${c.repo}:${c.path}`;
        copyKeys.add(key);
        // Document matching before any change (review round 6).
        const hits = conditions.filter((x) => x.copy === key && docMatches(x.doc, canonKey));
        const coveredHere = hits.length > 0 || checkedFor(report, key, canonKey).length > 0 || (!named.has(key) && listed.has(key));
        if (!coveredHere) return c;
        matched.add(key);
        const names = [...new Set(hits.map((h) => h.condition))];
        const missing = names.includes('MISSING_COPY');
        const kept = condNames(c);
        if (!at || future) {
          // Undated or future-dated: verifies nothing, drops no problem.
          const all = [...new Set([...kept, ...names])];
          const previous = isIsoDateTime(c.last_verified) ? c.last_verified : (isIsoDateTime(c.previous_verified) ? c.previous_verified : null);
          const out = {
            ...c,
            condition: all[0] || null,
            conditions: all,
            drift_detail: hits.length ? hits : (c.drift_detail ?? null),
            last_verified: null,
          };
          if (previous) out.previous_verified = previous; else delete out.previous_verified;
          if (future) {
            out.future_verified = at;
            record('future', key);
            warn(`copy ${key}: drift result from ${at} is dated in the future; it verifies nothing`);
          } else delete out.future_verified;
          if (missing) out.present = false;
          return out;
        }
        const revs = checkedRevisions(report, key, canonKey);
        const prior = copyEvidenceInstant(c, futureLimit);
        const cmp = compareInstants(atP, prior);
        if (cmp < 0 && atP[0] !== prior[0]) {
          record('ignored', key);
          warn(`copy ${key}: drift result from ${at} is older than the evidence already applied (${new Date(prior[0]).toISOString()}); ignored`);
          return c;
        }
        if (cmp <= 0) {
          // Same instant (cmp 0), or the same millisecond as a stored time
          // with finer digits (cmp < 0): the order cannot be decided.
          const kind = cmp === 0 ? 'conflicted' : 'ambiguous';
          const sameResult = sameSet(kept, names) && revKey(c.evidence_revisions ?? null) === revKey(revs);
          if (kind === 'conflicted' && sameResult) return c; // an identical replay
          const all = [...new Set([...kept, ...names])];
          const detail = [...(Array.isArray(c.drift_detail) ? c.drift_detail : []), ...hits];
          const out = {
            ...c,
            condition: all[0] || null,
            conditions: all,
            drift_detail: detail.length ? detail : null,
            evidence_revisions: sameResult ? (c.evidence_revisions ?? null) : null,
            evidence_conflict: kind === 'conflicted' || c.evidence_conflict === 'conflicted' ? 'conflicted' : 'ambiguous',
          };
          if (missing) out.present = false;
          record('conflicted', key);
          warn(`copy ${key}: drift result from ${at} ${kind === 'conflicted' ? 'disagrees with evidence of the same time' : 'falls in the same millisecond as finer-grained evidence'}; problems kept, marked ${out.evidence_conflict}`);
          return out;
        }
        const out = {
          ...c,
          condition: names[0] || null,
          conditions: names,
          drift_detail: hits.length ? hits : null,
          last_verified: at,
          evidence_at: at,
          evidence_revisions: revs,
        };
        delete out.previous_verified; // current evidence replaces the history
        delete out.future_verified;
        delete out.evidence_conflict;
        if (!names.length) delete out.diff; // clean now: an old diff is stale
        if (missing) out.present = false;
        else if (c.present === false) delete out.present; // the run saw it
        return out;
      }),
    };
  });
  // A copy this run named only under a document other than its own changed
  // nothing. That is recorded (opts.unmatched, a warning), so a checker that
  // spells the document differently from the config's canonical repo:path
  // shows up instead of silently leaving copies as they were.
  for (const key of named) {
    if (typeof key !== 'string' || !copyKeys.has(key) || matched.has(key)) continue;
    record('unmatched', key);
    warn(`copy ${key}: this run named it only under another document; not applied`);
  }
  return out;
}

// ------------------------------------------------------------- reviews -----

// Verdict classes. Only a COMPLETED review verdict can make a round (review
// round 1: comments, errors and timeouts were being counted). Anything that
// matches none of these is 'unclassified' and makes the count partial.
const VERDICT_PENDING = /^(sent|queued|running|in progress|waiting|started)\b/i;
// "Failed ..." is a runner or transport failure ("Failed (timeout)", "Failed:
// runner crashed", "Failed - 502"), not a review verdict (review round 2).
// The single word "Fail" stays a verdict.
const VERDICT_ERROR = /^(error|errored|failed|failure|timeout|timed out|aborted|cancel+ed|crashed|no response|no reply)\b/i;
const VERDICT_COMMENT = /^(comment|commented|note|fyi|question)\b/i;
const VERDICT_DONE = /^(approve|approved|lgtm|accept|accepted|proceed|do not proceed|don't proceed|findings|changes requested|request changes|requested changes|reject|rejected|block|blocked|pass|passed|fail)\b/i;
// "No verdict line" is a review that came back without its closing verdict
// line. It counts as completed only with evidence that findings came back: a
// finding count in the text ("No verdict line (0 critical)") or in the row's
// severity columns (review round 2: the label alone was being counted).
const NO_VERDICT = /^no verdict line\b/i;
const COUNT_IN_TEXT = /\(\s*\d+\s+(critical|high|medium|low|findings?)\b/i;

export function classifyVerdict(verdict, { hasCounts = false } = {}) {
  const v = String(verdict || '').trim();
  if (!v || VERDICT_PENDING.test(v)) return 'pending';
  if (VERDICT_ERROR.test(v)) return 'error';
  if (VERDICT_COMMENT.test(v)) return 'comment';
  if (NO_VERDICT.test(v)) return hasCounts || COUNT_IN_TEXT.test(v) ? 'review' : 'unclassified';
  if (VERDICT_DONE.test(v)) return 'review';
  return 'unclassified';
}

// Stable artifact id for a review: an explicit Artifact / Doc ID column, else
// the packet name with its per-send suffixes removed (a trailing hash and
// round tokens such as -r2, -v3, -round4), so every revision of one design
// shares an artifact id and two designs that both reuse "R1" do not.
export function artifactOf(packet, explicit) {
  if (explicit) return explicit.trim();
  const p = String(packet || '').trim().toLowerCase();
  if (!p) return null;
  return p.replace(/-[0-9a-f]{6,}$/, '').replace(/-(?:r|v|round|rev)\d+(?=-|$)/g, '') || p;
}

// Packet and subject words that mark a phase. Whole words only (review round
// 2: /design/ matched "redesign" and "design-system-impl"); within one text,
// an implementation word wins over a design word. Across the two texts the
// packet name comes first (see reviewRowsFromLog).
const words = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const IMPL_WORDS = ['impl', 'implementation', 'code'];
function phaseWords(text) {
  const w = words(text);
  if (w.some((x) => IMPL_WORDS.includes(x))) return 'implementation';
  if (w.includes('design') || /\bDSN-/i.test(String(text || ''))) return 'design';
  return null;
}

// A review-log row -> snapshot review row. `opts.reviewSeats` lists the seat
// names that are reviews (no default: an unconfigured seat is unclassified,
// which marks the count partial rather than silently zero);
// `opts.componentFor(packet, subject)` maps a row to a component id.
// Classification:
//   - a row whose date cannot be read: a review-seat row stays, as
//     unclassified with reason "unreadable date" (it marks its phase partial
//     and never makes a later row a retry); any other seat's row is dropped.
//     Dates are read before any retry is decided (review round 2).
//   - seat in ownerSeats -> owner; seat in jobSeats -> job
//   - seat in reviewSeats: verdict pending/error/comment/unclassified per
//     classifyVerdict; a completed verdict is a review, or a retry when the
//     same seat already reviewed the same artifact + phase + revision. A row
//     with no revision is never a retry (it cannot be placed).
//   - any other seat -> unclassified
//   - phase: the design-round column means design; otherwise the packet
//     name's phase words; only when the packet name has none, the subject's
//     phase words (within one text an implementation word wins over a
//     design word, with or without a Commit cell: review round 3). So a
//     design word in the packet name wins over "Code review" in the subject
//     (review round 4 asked that the docs, packet and code agree on this).
//     Otherwise implementation when a commit hash is recorded; otherwise
//     unknown.
// Revisions keep their full identity (normalizeRevision). A short hash takes
// the identity of the one longer hash it abbreviates among rows of the same
// component (review round 3: never a hash from another component or repo).
// A short hash that abbreviates two or more stays as written, is ambiguous,
// and is never a retry; reviewRounds excludes it and marks the phase partial.
export function reviewRowsFromLog(rows, opts = {}) {
  const lower = (l) => (l || []).map((s) => String(s).toLowerCase());
  const reviewSeats = lower(opts.reviewSeats);
  const ownerSeats = lower(opts.ownerSeats || ['Owner']);
  const jobSeats = lower(opts.jobSeats || ['Job']);
  const otherSeats = lower(opts.otherSeats);
  const componentFor = opts.componentFor || (() => null);
  // Pass 1: read every row, dates and revisions first.
  const parsed = [];
  rows.forEach((r, index) => {
    const seat = get(r, 'Seat');
    const s = seat.toLowerCase();
    const at = toIso(get(r, 'Date', 'Timestamp'));
    const isReviewSeat = reviewSeats.includes(s) && !ownerSeats.includes(s) && !jobSeats.includes(s) && !otherSeats.includes(s);
    if (!at && !isReviewSeat) return;
    const verdict = get(r, 'Verdict');
    const packet = get(r, 'Packet');
    // A commit cell may carry notes after the hash ("abc1234 (part 1 of 2)");
    // the revision is the leading hash. A cell with no hash is not a commit.
    const commitRaw = get(r, 'Commit').replace(/^'/, '');
    const commit = (commitRaw.match(/^([0-9a-f]{7,64})\b/i) || [])[1] || '';
    const designRound = get(r, 'Design round');
    const subject = get(r, 'Subject');
    const named = phaseWords(packet) || phaseWords(subject);
    const isDesign = !!designRound || named === 'design';
    const phase = isDesign ? 'design' : (named === 'implementation' || commit ? 'implementation' : 'unknown');
    // A design revision is the design round label when present; otherwise the
    // commit; otherwise the packet's hash suffix (packets are named per sent
    // revision, so a new packet hash means a new revision).
    const hash = (packet.match(/-([0-9a-f]{6,})$/i) || [])[1] || '';
    const revision = normalizeRevision(isDesign ? (designRound || commit || hash) : (commit || hash));
    const counts = { critical: num(get(r, 'Critical')), high: num(get(r, 'High')), medium: num(get(r, 'Medium')), low: num(get(r, 'Low')) };
    const component = componentFor(packet, subject);
    parsed.push({ r, index, seat, s, at, verdict, packet, subject, phase, revision, counts, isReviewSeat, component });
  });
  // Short hashes resolve within one component only (rows with no component
  // form their own pool).
  const pools = new Map();
  for (const p of parsed) {
    const k = p.component ?? null;
    if (!pools.has(k)) pools.set(k, []);
    pools.get(k).push(p.revision);
  }
  const canonByPool = new Map([...pools].map(([k, revs]) => [k, canonicalHashes(revs)]));
  const ident = (rev, component) => {
    if (!isHashRevision(rev)) return { rev, ambiguous: false };
    const { map, ambiguous } = canonByPool.get(component ?? null);
    const h = rev.toLowerCase();
    if (ambiguous.has(h)) return { rev, ambiguous: true };
    return { rev: map.get(h) || rev, ambiguous: false };
  };
  // Pass 2: classify, in log order.
  const seen = new Set();
  return parsed.map((p) => {
    const artifact = artifactOf(p.packet, get(p.r, 'Artifact', 'Artifact ID', 'Doc ID'));
    const resolved = p.revision ? ident(p.revision, p.component) : { rev: null, ambiguous: false };
    const revision = resolved.rev;
    let kind;
    let reason;
    if (ownerSeats.includes(p.s)) kind = 'owner';
    else if (jobSeats.includes(p.s)) kind = 'job';
    else if (otherSeats.includes(p.s)) kind = 'other';
    else if (!p.isReviewSeat) kind = 'unclassified';
    else if (!p.at) { kind = 'unclassified'; reason = 'unreadable date'; }
    else {
      const hasCounts = Object.values(p.counts).some((n) => n !== null);
      kind = classifyVerdict(p.verdict, { hasCounts });
      // An ambiguous short hash could name either commit, so it is never a
      // retry of anything (review round 3).
      if (kind === 'review' && revision && !resolved.ambiguous) {
        const key = JSON.stringify([p.component ?? null, artifact, p.phase, revision, p.s]);
        if (seen.has(key)) kind = 'retry';
        seen.add(key);
      }
    }
    return {
      // Row position keeps ids unique when one seat has two rows on one date.
      id: `${get(p.r, 'Task ID') || p.packet || 'row'}|${p.seat}|${get(p.r, 'Date', 'Timestamp')}|${p.index}`,
      at: p.at,
      component: p.component,
      artifact, packet: p.packet, revision, seat: p.seat, model: get(p.r, 'Model'), phase: p.phase, kind, verdict: p.verdict,
      ...(reason ? { reason } : {}),
      round: get(p.r, 'Round') || null,
      counts: p.counts,
      source: opts.source || 'review-log',
    };
  });
}

// A log may reuse a Finding ID, for example across two review rounds. The
// first kept row keeps the ID; each later row gets "<ID>#2", "<ID>#3", ...,
// skipping any value that is itself a Finding ID anywhere in the input
// (skipped rows included). No row is dropped for a repeated ID.
// opts.stats, when given, receives repeated_ids: how many rows were renamed.
export function findingRowsFromLog(rows, opts = {}) {
  const componentFor = opts.componentFor || (() => null);
  const taken = new Set(rows.map((r) => String(get(r, 'Finding ID'))));
  const lastSuffix = new Map(); // ID -> last suffix used (1 = the ID itself)
  let repeated = 0;
  const distinctId = (id) => {
    const key = String(id);
    if (!lastSuffix.has(key)) { lastSuffix.set(key, 1); return id; }
    let n = lastSuffix.get(key) + 1;
    while (taken.has(`${key}#${n}`)) n += 1;
    lastSuffix.set(key, n);
    taken.add(`${key}#${n}`);
    repeated += 1;
    return `${key}#${n}`;
  };
  const findings = rows.map((r) => ({
    id: get(r, 'Finding ID'),
    at: toIso(get(r, 'Date')),
    component: componentFor(get(r, 'Packet'), get(r, 'Area')),
    packet: get(r, 'Packet'),
    seat: get(r, 'Seat'),
    severity: get(r, 'Severity'),
    disposition: get(r, 'Disposition') || 'Pending',
    summary: opts.includeText ? get(r, 'Summary') : undefined,
    source: opts.source || 'review-log',
  })).filter((f) => f.id && f.at).map((f) => ({ ...f, id: distinctId(f.id) }));
  if (opts.stats) opts.stats.repeated_ids = repeated;
  return findings;
}

// Status-line log (append-only; newest row per line wins). A line whose newest
// row still waits on the owner is an open request assigned to the owner; a line
// that waited earlier and no longer does is that request resolved, dated by
// the row that cleared it. Older rows are never re-read as current.
// A status cell that says there is nothing to do ("Nothing yet", "None
// pending", "n/a", "-") is not an ask, even though the cell is filled in.
// "None of the options work; pick C" is a real ask (review round 2), so a
// placeholder word followed by "of" is not a placeholder.
const NO_WAIT = /^\s*(?:(?:nothing|none|n\/a|no action)\b(?!\s+of\b)|[-–—]+\s*$)/i;
// Column names. Defaults are generic; a builder config maps its own sheet's
// headers with opts.columns ({ time, line, requester, where }). A header
// matches when it equals the name or starts with it ("Timestamp (UTC)"
// matches "Timestamp"), ignoring case and spaces. The wait column is any
// header that starts "Waiting on", so no person's name lives in this code.
const DEFAULT_COLUMNS = { time: ['Timestamp', 'Time'], line: ['Line'], requester: ['Requester', 'Requested by'], where: ['Where', 'Branch'] };
const squash = (s) => String(s).toLowerCase().replace(/\s+/g, '');
// Values are trimmed ("line-a " and "line-a" are one line); a blank or
// missing configured name is skipped, so it can never match the first column
// by prefix (review round 2).
function col(row, names) {
  const keys = Object.keys(row || {});
  for (const n of [].concat(names || [])) {
    if (typeof n !== 'string' || !n.trim()) continue;
    const want = squash(n);
    const k = keys.find((x) => squash(x) === want) || keys.find((x) => squash(x).startsWith(want));
    const v = k ? String(row[k] ?? '').trim() : '';
    if (v) return v;
  }
  return '';
}
const waitColumn = (row) => Object.keys(row || {}).find((k) => /^\s*waiting\s+on\b/i.test(k));
const waitText = (row) => {
  const c = waitColumn(row);
  const v = c ? String(row[c] ?? '').trim() : '';
  return v && !NO_WAIT.test(v) ? v : '';
};

// opts.includeText (default false, spec "Private text stays local"): copy the
// wait text and requester into the snapshot. Without it the request carries
// only its line reference, and the view says the question was not included.
export function requestsFromStatusLines(rows, opts = {}) {
  const owner = opts.owner || 'me';
  const cols = { ...DEFAULT_COLUMNS };
  // An empty override keeps the default instead of matching nothing.
  for (const [k, v] of Object.entries(opts.columns || {})) {
    const list = [].concat(v || []).filter((x) => typeof x === 'string' && x.trim());
    if (list.length) cols[k] = list;
  }
  const includeText = opts.includeText === true;
  const when = (r) => toIso(col(r, cols.time));
  const byLine = new Map();
  for (const r of rows) {
    const line = col(r, cols.line);
    if (!line) continue;
    // A row whose time cannot be read cannot be ordered against the others,
    // so it never decides the line's current state (review round 1: a NaN
    // comparator let it become "newest").
    if (!when(r)) continue;
    if (!byLine.has(line)) byLine.set(line, []);
    byLine.get(line).push(r);
  }
  const out = [];
  for (const [line, list] of byLine) {
    const sorted = list.map((r, i) => ({ r, i, t: Date.parse(when(r)) })).sort((a, b) => a.t - b.t || a.i - b.i).map((x) => x.r);
    const newest = sorted[sorted.length - 1];
    const waiting = waitText(newest);
    let lastIdx = -1;
    for (let i = sorted.length - 1; i >= 0; i -= 1) if (waitText(sorted[i])) { lastIdx = i; break; }
    if (lastIdx < 0) continue;
    // The ask starts where its current waiting streak starts, not at the
    // line's first-ever wait: a wait cleared and later raised again is a new
    // ask with its own age.
    let startIdx = lastIdx;
    while (startIdx > 0 && waitText(sorted[startIdx - 1])) startIdx -= 1;
    const base = {
      id: `line:${line}`,
      kind: 'decision',
      requester: includeText ? (col(newest, cols.requester) || null) : null,
      assignee: owner,
      created_at: when(sorted[startIdx]),
      affects: opts.componentFor ? [opts.componentFor(line, col(newest, cols.where))].filter(Boolean) : [],
      sources: [{ source: opts.source || 'status-lines', ref: line }],
    };
    const q = (row) => (includeText ? waitText(row) : null);
    if (waiting) {
      out.push({ ...base, question: q(newest), status: 'open', updated_at: when(newest) });
    } else {
      const cleared = sorted[lastIdx + 1] || newest;
      out.push({ ...base, question: q(sorted[lastIdx]), status: 'resolved', resolved_at: when(cleared) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- board ----

// Live board cards (already authorized and on screen) -> requests. Only two
// signals count as "waiting on the owner": an unresolved escalation badge
// (the board's human-decision marker) and a card carrying the owner tag. A
// card is never assigned to the owner because of its title or column.
// Board rules (review round 1): deleted and archived cards are skipped; an
// escalation is open only while its badge status is 'unresolved' (the same
// test the board uses for its resolve control); an approved, denied or
// resolved badge becomes a resolved row, so an imported open copy of the same
// card clears; any other badge status is not read as an ask.
// The escalation and the owner tag are two separate asks (review round 2): a
// card can carry a resolved escalation and still be tagged for a follow-up.
// Both are emitted, and the tag ask carries thread "owner-tag" so the
// escalation's resolution never merges with it or closes it (spec "Request").
// Sources name the card and the signal (`<card>#escalation`,
// `<card>#owner-tag`) for the same reason.
// OWNER_TAG_THREAD is defined beside the validator (dash-schema.js), which
// also reads a legacy "tag:<card>" row without a thread as that thread.
const ESC_RESOLVED = ['approved', 'denied', 'resolved'];
export function requestsFromBoard(cards, { ownerTag = 'needs-me', owner = 'me', componentFor = () => null } = {}) {
  const out = [];
  const tag = String(ownerTag || '').toLowerCase();
  for (const c of cards || []) {
    if (!c || c.id == null || c.deleted_at || c.archived_at != null) continue;
    const id = String(c.id);
    const comp = componentFor(c);
    const base = { card_id: id, requester: c.created_by?.agent || c.created_by?.actor || null, assignee: owner, affects: comp ? [comp] : [] };
    const esc = c.badge && c.badge.kind === 'escalation' ? c.badge : null;
    const escBase = { ...base, id: `esc:${esc?.id || id}`, kind: 'decision', question: esc?.reason || c.title, title: c.title, sources: [{ source: 'live-board', ref: `${id}#escalation` }] };
    if (esc && esc.status === 'unresolved') {
      out.push({ ...escBase, options: ['Approve', 'Deny'], status: 'open', created_at: esc.created_at || c.updated_at || null, updated_at: c.updated_at || null });
    } else if (esc && ESC_RESOLVED.includes(esc.status)) {
      out.push({ ...escBase, status: 'resolved', created_at: esc.created_at || null, resolved_at: esc.resolved_at || c.updated_at || null });
    }
    if (tag && Array.isArray(c.tags) && c.tags.some((t) => String(t).toLowerCase() === tag)) {
      out.push({ ...base, id: `tag:${id}`, thread: OWNER_TAG_THREAD, kind: 'action', question: c.title, status: 'open', created_at: c.created_at || c.updated_at || null, updated_at: c.updated_at || null, deadline: c.due || c.dueDate || null, sources: [{ source: 'live-board', ref: `${id}#${OWNER_TAG_THREAD}` }] });
    }
  }
  return out;
}

// --------------------------------------------------------------- git -------

// `git for-each-ref --format='%(refname)|%(committerdate:iso-strict)|%(upstream:track)'`
// lines for refs/heads and refs/remotes/<remote>, plus the merged list from
// `git branch -a --merged <base>`, -> branch rows with local/remote/merged.
// Merge state is kept per ref (review round 1): a branch is a merged leftover
// only when every ref that exists for it (local and/or remote) is merged. A
// merged remote ref never makes an unmerged local counterpart look merged.
export function branchesFromGit({ refs, merged = [], remote = 'origin', base = 'main' }) {
  const map = new Map();
  for (const line of String(refs).split(/\r?\n/)) {
    const [ref, date] = line.split('|');
    if (!ref) continue;
    let name;
    let side;
    if (ref.startsWith('refs/heads/')) { name = ref.slice(11); side = 'local'; }
    else if (ref.startsWith(`refs/remotes/${remote}/`)) { name = ref.slice(14 + remote.length); side = 'remote'; }
    else continue;
    if (name === 'HEAD') continue;
    if (!map.has(name)) map.set(name, { name, base, local: false, remote: false, last_commit_at: null });
    const b = map.get(name);
    b[side] = true;
    const p = date ? Date.parse(date) : NaN;
    if (!Number.isNaN(p) && (!b.last_commit_at || p > Date.parse(b.last_commit_at))) b.last_commit_at = new Date(p).toISOString();
  }
  const mergedLocal = new Set();
  const mergedRemote = new Set();
  const remotePrefix = `remotes/${remote}/`;
  for (const m of merged) {
    const n = m.replace(/^[*+]?\s*/, '').trim();
    if (n.startsWith(remotePrefix)) mergedRemote.add(n.slice(remotePrefix.length));
    else if (!n.startsWith('remotes/')) mergedLocal.add(n);
  }
  for (const b of map.values()) {
    b.merged_local = b.local ? mergedLocal.has(b.name) : null;
    b.merged_remote = b.remote ? mergedRemote.has(b.name) : null;
    b.merged = b.name !== base && (b.local || b.remote)
      && (!b.local || b.merged_local) && (!b.remote || b.merged_remote);
  }
  return [...map.values()];
}

// ---------------------------------------------------------------- utils ----

function num(v) { const n = Number(v); return Number.isFinite(n) && v !== '' ? n : null; }

// Accepts ISO strings and the sheet's "M/D/YYYY H:MM:SS" style (taken as given
// in `tzOffset`, default Pacific standard -08:00). Returns ISO or null.
// Offset of an IANA zone at a given local date, as "-08:00". Exported for tests.
export function zoneOffset(zone, y, mo, d) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'shortOffset' })
      .formatToParts(new Date(Date.UTC(+y, +mo - 1, +d, 12)));
    const name = parts.find((p) => p.type === 'timeZoneName')?.value || '';
    const m = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
    if (!m) return '+00:00';
    return `${m[1]}${m[2].padStart(2, '0')}:${m[3] || '00'}`;
  } catch {
    return '-08:00';
  }
}

// Sheet and log timestamps carry no offset ("2026-12-13 08:16 PT",
// "2026-12-12 21:45", "12/10/2026"). They are read in `zone` (default Pacific,
// with daylight time) unless the text has its own Z or offset.
export function toIso(v, zone = 'America/Los_Angeles') {
  if (!v) return null;
  const text = String(v).trim();
  // Text with its own zone must be a full, real ISO date-time (review round
  // 3: Date.parse rolled 2026-02-30 into March).
  if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
    return isIsoDateTime(text) ? new Date(Date.parse(text)).toISOString() : null;
  }
  let y; let mo; let d; let h; let mi; let sec;
  let m = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\s*(?:PT|PST|PDT))?$/i);
  if (m) [, y, mo, d, h = '12', mi = '00', sec = '00'] = m;
  else {
    m = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\s*(?:PT|PST|PDT))?$/i);
    if (!m) return null;
    [, mo, d, y, h = '12', mi = '00', sec = '00'] = m;
  }
  // The day must exist in its month and the clock must be a real time.
  if (!isCalendarDate(y, mo, d) || Number(h) > 23 || Number(mi) > 59 || Number(sec || 0) > 59) return null;
  const off = /^[+-]\d{2}:\d{2}$/.test(zone) ? zone : zoneOffset(zone, y, mo, d);
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${mi}:${sec || '00'}${off}`;
  const p = Date.parse(iso);
  return Number.isNaN(p) ? null : new Date(p).toISOString();
}

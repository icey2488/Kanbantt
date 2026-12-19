// Read-only adapters that turn existing records into snapshot rows. They take
// text or plain objects that the caller already has (a drift-check report, a
// CSV export of a review log, `git` output, board cards) and return rows; they
// never open a file, a socket or a URL themselves. docs/DASHBOARD-ADAPTERS.md
// is the spec each adapter follows.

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
//   CHECKED copy=repo:path    a copy the run covered with no condition
//   at: <ISO 8601>            when the checker ran (also ran_at:/generated_at:)
//   exit: N (NAME)            the checker's exit code and name
// Output: { exit, exit_name, at, conditions: [{ condition, copy, ... }],
// covered: ['repo:path', ...], clean }. One field-name set, used by the
// builder, the snapshot and the Governance view (review round 1).
export const DRIFT_FAILURE_EXIT = 9; // exit >= 9: the checker itself failed

export function parseDriftReport(text) {
  const conditions = [];
  const covered = new Set();
  let exit = null;
  let exitName = null;
  let at = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.match(/^exit:\s*(\d+)\s*\(([A-Z_]+)\)/);
    if (m) { exit = Number(m[1]); exitName = m[2]; continue; }
    const t = line.match(/^(?:at|ran_at|generated_at):\s*(\S+)\s*$/i);
    if (t) { const p = Date.parse(t[1]); if (!Number.isNaN(p)) at = new Date(p).toISOString(); continue; }
    const c = line.match(/^([A-Z_]{4,})\s+(.*)$/);
    if (!c) continue;
    const detail = {};
    const re = /([a-z_]+)=((?:(?!\s[a-z_]+=).)*)/g;
    let kv;
    while ((kv = re.exec(c[2]))) detail[kv[1]] = kv[2].trim();
    if (detail.copy) covered.add(detail.copy);
    if (c[1] === 'CHECKED') continue;
    conditions.push({ ...detail, condition: c[1] });
  }
  return { exit, exit_name: exitName, at, conditions, covered: [...covered], clean: exit === 0 };
}

// Attach a drift-check run to the copies of governance documents.
//   - A run that did not finish (no exit line, or exit >= 9) is a feed
//     failure: this throws, the builder records the feed as an error, and no
//     copy changes.
//   - Only copies the run covered change: a copy named on any line of the
//     report, or listed in opts.covers (the checker's enrolled copies, from the
//     builder config). Every other copy keeps its prior condition and
//     last_verified untouched.
//   - A covered copy gets every condition the run reported for it (a copy can
//     be both DRIFT and PIN_MISMATCH); a covered copy with none is cleared.
//   - last_verified is set to the checker's own run time (report.at, else
//     opts.at from the config). With no run time it is left unchanged, never
//     filled with the builder's clock.
export function applyDriftReport(documents, report, opts = {}) {
  if (report.exit === null || report.exit >= DRIFT_FAILURE_EXIT) {
    throw new Error(`drift check did not complete (${report.exit === null ? 'no exit line' : `exit ${report.exit} ${report.exit_name || ''}`.trim()}); copies left unchanged`);
  }
  const at = report.at || opts.at || null;
  const covered = new Set([...(report.covered || []), ...(opts.covers || [])]);
  return documents.map((d) => ({
    ...d,
    copies: (d.copies || []).map((c) => {
      const key = `${c.repo}:${c.path}`;
      const hits = report.conditions.filter((x) => x.copy === key);
      if (!hits.length && !covered.has(key)) return c;
      const names = [...new Set(hits.map((h) => h.condition))];
      const missing = names.includes('MISSING_COPY');
      const out = {
        ...c,
        condition: names[0] || null,
        conditions: names,
        drift_detail: hits.length ? hits : null,
        last_verified: at || c.last_verified,
      };
      if (missing) out.present = false;
      else if (c.present === false) delete out.present; // the run saw it
      return out;
    }),
  }));
}

// ------------------------------------------------------------- reviews -----

// Verdict classes. Only a COMPLETED review verdict can make a round (review
// round 1: comments, errors and timeouts were being counted). Anything that
// matches none of these is 'unclassified' and makes the count partial.
const VERDICT_PENDING = /^(sent|queued|running|in progress|waiting|started)\b/i;
const VERDICT_ERROR = /^(error|errored|failed to|failure|timeout|timed out|aborted|cancel+ed|crashed|no response|no reply)\b/i;
const VERDICT_COMMENT = /^(comment|commented|note|fyi|question)\b/i;
// "No verdict line" is a review that came back with findings but without the
// closing verdict line; it is a completed review.
const VERDICT_DONE = /^(approve|approved|lgtm|accept|accepted|proceed|do not proceed|don't proceed|findings|changes requested|request changes|requested changes|reject|rejected|block|blocked|pass|passed|fail|failed|no verdict line)\b/i;

export function classifyVerdict(verdict) {
  const v = String(verdict || '').trim();
  if (!v || VERDICT_PENDING.test(v)) return 'pending';
  if (VERDICT_ERROR.test(v)) return 'error';
  if (VERDICT_COMMENT.test(v)) return 'comment';
  if (VERDICT_DONE.test(v)) return 'review';
  return 'unclassified';
}

const HASH = /^[0-9a-f]{7,40}$/i;
// Revision identity: commit hashes compare on their first 7 hex digits,
// lowercased (a short and a full hash are one revision); round labels "1",
// "R1", "v1", "Round 1", "rev 1" are one label "r1"; other text is
// lowercased with whitespace collapsed.
export function normalizeRevision(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (HASH.test(s)) return s.slice(0, 7).toLowerCase();
  const m = s.match(/^(?:round|rev(?:ision)?|r|v)?\s*[-#]?\s*(\d+)$/i);
  if (m) return `r${Number(m[1])}`;
  return s.toLowerCase().replace(/\s+/g, ' ');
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

// A review-log row -> snapshot review row. `opts.reviewSeats` lists the seat
// names that are reviews (no default: an unconfigured seat is unclassified,
// which marks the count partial rather than silently zero);
// `opts.componentFor(packet, subject)` maps a row to a component id.
// Classification:
//   - seat in ownerSeats -> owner; seat in jobSeats -> job
//   - seat in reviewSeats: verdict pending/error/comment/unclassified per
//     classifyVerdict; a completed verdict is a review, or a retry when the
//     same seat already reviewed the same artifact + revision. A row with no
//     revision is never a retry (it cannot be placed, so it is undated).
//   - any other seat -> unclassified
//   - phase design when the design-round column, subject or packet says so,
//     else implementation when a commit hash is recorded, else unknown.
export function reviewRowsFromLog(rows, opts = {}) {
  const lower = (l) => (l || []).map((s) => String(s).toLowerCase());
  const reviewSeats = lower(opts.reviewSeats);
  const ownerSeats = lower(opts.ownerSeats || ['Owner']);
  const jobSeats = lower(opts.jobSeats || ['Job']);
  const otherSeats = lower(opts.otherSeats);
  const componentFor = opts.componentFor || (() => null);
  const seen = new Set();
  const out = [];
  rows.forEach((r, index) => {
    const seat = get(r, 'Seat');
    const verdict = get(r, 'Verdict');
    const packet = get(r, 'Packet');
    // A commit cell may carry notes after the hash ("abc1234 (part 1 of 2)");
    // the revision is the leading hash. A cell with no hash is not a commit.
    const commitRaw = get(r, 'Commit').replace(/^'/, '');
    const commit = (commitRaw.match(/^([0-9a-f]{7,40})\b/i) || [])[1] || '';
    const designRound = get(r, 'Design round');
    const subject = get(r, 'Subject');
    const isDesign = !!designRound || /\bdesign\b|\bDSN-/i.test(subject) || /design/i.test(packet);
    const phase = isDesign ? 'design' : (commit ? 'implementation' : 'unknown');
    // A design revision is the design round label when present; otherwise the
    // commit; otherwise the packet's hash suffix (packets are named per sent
    // revision, so a new packet hash means a new revision).
    const hash = (packet.match(/-([0-9a-f]{6,})$/i) || [])[1] || '';
    const revision = normalizeRevision(isDesign ? (designRound || commit || hash) : (commit || hash));
    const artifact = artifactOf(packet, get(r, 'Artifact', 'Artifact ID', 'Doc ID'));
    let kind;
    const s = seat.toLowerCase();
    if (ownerSeats.includes(s)) kind = 'owner';
    else if (jobSeats.includes(s)) kind = 'job';
    else if (otherSeats.includes(s)) kind = 'other';
    else if (!reviewSeats.includes(s)) kind = 'unclassified';
    else {
      kind = classifyVerdict(verdict);
      if (kind === 'review' && revision) {
        const key = `${artifact}|${revision}|${s}`;
        if (seen.has(key)) kind = 'retry';
        seen.add(key);
      }
    }
    out.push({
      // Row position keeps ids unique when one seat has two rows on one date.
      id: `${get(r, 'Task ID') || packet || 'row'}|${seat}|${get(r, 'Date', 'Timestamp')}|${index}`,
      at: toIso(get(r, 'Date', 'Timestamp')),
      component: componentFor(packet, subject),
      artifact, packet, revision, seat, model: get(r, 'Model'), phase, kind, verdict,
      round: get(r, 'Round') || null,
      counts: { critical: num(get(r, 'Critical')), high: num(get(r, 'High')), medium: num(get(r, 'Medium')), low: num(get(r, 'Low')) },
      source: opts.source || 'review-log',
    });
  });
  return out.filter((x) => x.at);
}

export function findingRowsFromLog(rows, opts = {}) {
  const componentFor = opts.componentFor || (() => null);
  return rows.map((r) => ({
    id: get(r, 'Finding ID'),
    at: toIso(get(r, 'Date')),
    component: componentFor(get(r, 'Packet'), get(r, 'Area')),
    packet: get(r, 'Packet'),
    seat: get(r, 'Seat'),
    severity: get(r, 'Severity'),
    disposition: get(r, 'Disposition') || 'Pending',
    summary: opts.includeText ? get(r, 'Summary') : undefined,
    source: opts.source || 'review-log',
  })).filter((f) => f.id && f.at);
}

// Status-line log (append-only; newest row per line wins). A line whose newest
// row still waits on the owner is an open request assigned to the owner; a line
// that waited earlier and no longer does is that request resolved, dated by
// the row that cleared it. Older rows are never re-read as current.
// A status cell that says there is nothing to do ("Nothing yet", "None
// pending", "n/a", "-") is not an ask, even though the cell is filled in.
const NO_WAIT = /^\s*(?:(?:nothing|none|n\/a|no action)\b|[-–—]+\s*$)/i;
// Column names. Defaults are generic; a builder config maps its own sheet's
// headers with opts.columns ({ time, line, requester, where }). A header
// matches when it equals the name or starts with it ("Timestamp (UTC)"
// matches "Timestamp"), ignoring case and spaces. The wait column is any
// header that starts "Waiting on", so no person's name lives in this code.
const DEFAULT_COLUMNS = { time: ['Timestamp', 'Time'], line: ['Line'], requester: ['Requester', 'Requested by'], where: ['Where', 'Branch'] };
const squash = (s) => String(s).toLowerCase().replace(/\s+/g, '');
function col(row, names) {
  const keys = Object.keys(row || {});
  for (const n of [].concat(names || [])) {
    const want = squash(n);
    const k = keys.find((x) => squash(x) === want) || keys.find((x) => squash(x).startsWith(want));
    if (k && row[k] !== '') return row[k];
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
  const cols = { ...DEFAULT_COLUMNS, ...(opts.columns || {}) };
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
const ESC_RESOLVED = ['approved', 'denied', 'resolved'];
export function requestsFromBoard(cards, { ownerTag = 'needs-me', owner = 'me', componentFor = () => null } = {}) {
  const out = [];
  const tag = String(ownerTag || '').toLowerCase();
  for (const c of cards || []) {
    if (!c || c.deleted_at || c.archived_at != null) continue;
    const comp = componentFor(c);
    const base = { card_id: c.id, requester: c.created_by?.agent || c.created_by?.actor || null, assignee: owner, affects: comp ? [comp] : [], sources: [{ source: 'live-board', ref: c.id }] };
    const esc = c.badge && c.badge.kind === 'escalation' ? c.badge : null;
    if (esc && esc.status === 'unresolved') {
      out.push({ ...base, id: `esc:${esc.id || c.id}`, kind: 'decision', question: esc.reason || c.title, options: ['Approve', 'Deny'], status: 'open', created_at: esc.created_at || c.updated_at || null, updated_at: c.updated_at || null, title: c.title });
    } else if (esc && ESC_RESOLVED.includes(esc.status)) {
      out.push({ ...base, id: `esc:${esc.id || c.id}`, kind: 'decision', question: esc.reason || c.title, status: 'resolved', created_at: esc.created_at || null, resolved_at: esc.resolved_at || c.updated_at || null, title: c.title });
    } else if (tag && Array.isArray(c.tags) && c.tags.some((t) => String(t).toLowerCase() === tag)) {
      out.push({ ...base, id: `tag:${c.id}`, kind: 'action', question: c.title, status: 'open', created_at: c.created_at || c.updated_at || null, updated_at: c.updated_at || null, deadline: c.due || c.dueDate || null });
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
  if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
    const p = Date.parse(text);
    return Number.isNaN(p) ? null : new Date(p).toISOString();
  }
  let y; let mo; let d; let h; let mi; let sec;
  let m = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\s*(?:PT|PST|PDT))?$/i);
  if (m) [, y, mo, d, h = '12', mi = '00', sec = '00'] = m;
  else {
    m = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\s*(?:PT|PST|PDT))?$/i);
    if (!m) return null;
    [, mo, d, y, h = '12', mi = '00', sec = '00'] = m;
  }
  const off = /^[+-]\d{2}:\d{2}$/.test(zone) ? zone : zoneOffset(zone, y, mo, d);
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${mi}:${sec || '00'}${off}`;
  const p = Date.parse(iso);
  return Number.isNaN(p) ? null : new Date(p).toISOString();
}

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

// The drift-check report format: one "CONDITION key=value ..." line per
// finding, then "exit: N (NAME)". Values may contain spaces (reason=...), so a
// value runs until the next " key=" token.
export function parseDriftReport(text) {
  const conditions = [];
  let exit = null;
  let exitName = null;
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^exit:\s*(\d+)\s*\(([A-Z_]+)\)/);
    if (m) { exit = Number(m[1]); exitName = m[2]; continue; }
    const c = line.match(/^([A-Z_]{4,})\s+(.*)$/);
    if (!c) continue;
    const detail = {};
    const re = /([a-z_]+)=((?:(?!\s[a-z_]+=).)*)/g;
    let kv;
    while ((kv = re.exec(c[2]))) detail[kv[1]] = kv[2].trim();
    conditions.push({ condition: c[1], ...detail });
  }
  return { exit, condition: exitName, conditions, clean: exit === 0 };
}

// Attach drift-check conditions to the copies of governance documents. A copy
// the report does not mention keeps its condition null and is marked verified
// at the report time — only when the report itself ran clean or failed for
// unrelated copies (exit < 9). A CONFIG_ERROR verifies nothing.
export function applyDriftReport(documents, report, at) {
  const verified = report.exit !== null && report.exit < 9;
  return documents.map((d) => ({
    ...d,
    copies: d.copies.map((c) => {
      const key = `${c.repo}:${c.path}`;
      const hit = report.conditions.find((x) => x.copy === key);
      return {
        ...c,
        condition: hit ? hit.condition : (c.condition ?? null),
        drift_detail: hit || null,
        present: hit?.condition === 'MISSING_COPY' ? false : c.present,
        last_verified: verified ? at : c.last_verified,
      };
    }),
  }));
}

// ------------------------------------------------------------- reviews -----

// A review-log row -> snapshot review row. `opts.reviewSeats` lists the seat
// names that are reviews; `opts.componentFor(packet)` maps a packet to a
// stable component id (null when unmapped). Classification:
//   - verdict "Sent" (or empty) -> pending placeholder (never a round)
//   - seat in ownerSeats -> owner; seat in jobSeats -> job
//   - a later verdict row from the same seat on the same packet+revision -> retry
//   - phase design when the subject/design-round column says so, else
//     implementation when a commit is recorded, else unknown
export function reviewRowsFromLog(rows, opts = {}) {
  const reviewSeats = (opts.reviewSeats || ['GPT', 'Gemini']).map((s) => s.toLowerCase());
  const ownerSeats = (opts.ownerSeats || ['Owner']).map((s) => s.toLowerCase());
  const jobSeats = (opts.jobSeats || ['Job', 'Verification', 'Handoff']).map((s) => s.toLowerCase());
  const componentFor = opts.componentFor || (() => null);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const seat = get(r, 'Seat');
    const verdict = get(r, 'Verdict');
    const packet = get(r, 'Packet');
    // Real logs write "5db9fc4 (diff f750176..5db9fc4, part 1 of 2)"; the
    // revision is the leading hash. Free text with no hash is kept as is.
    const commitRaw = get(r, 'Commit').replace(/^'/, '');
    const commit = (commitRaw.match(/^([0-9a-f]{7,40})\b/i) || [])[1] || commitRaw;
    const designRound = get(r, 'Design round');
    const subject = get(r, 'Subject');
    const isDesign = !!designRound || /\bdesign\b|\bDSN-/i.test(subject) || /design/i.test(packet);
    const phase = isDesign ? 'design' : (commit ? 'implementation' : 'unknown');
    // A design revision is the design round label when present; otherwise the
    // commit; otherwise the packet's hash suffix (packets are named per sent
    // revision, so a new packet hash means a new revision).
    const hash = (packet.match(/-([0-9a-f]{6,})$/) || [])[1] || '';
    const revision = (isDesign ? (designRound || commit || hash) : (commit || hash)) || null;
    let kind;
    const s = seat.toLowerCase();
    if (ownerSeats.includes(s)) kind = 'owner';
    else if (jobSeats.includes(s)) kind = 'job';
    else if (!reviewSeats.includes(s)) kind = 'other';
    // "Sent", "Sent; queued (...)", "Queued (...)", "Running (...)": a review
    // that has not come back yet is a placeholder, not a round.
    else if (!verdict || /^(sent|queued|running)\b/i.test(verdict)) kind = 'pending';
    else {
      const key = `${packet}|${revision}|${s}`;
      kind = seen.has(key) ? 'retry' : 'review';
      seen.add(key);
    }
    out.push({
      id: `${get(r, 'Task ID') || packet}|${seat}|${get(r, 'Date')}`,
      at: toIso(get(r, 'Date', 'Timestamp')),
      component: componentFor(packet, subject),
      packet, revision, seat, model: get(r, 'Model'), phase, kind, verdict,
      round: get(r, 'Round') || null,
      counts: { critical: num(get(r, 'Critical')), high: num(get(r, 'High')), medium: num(get(r, 'Medium')), low: num(get(r, 'Low')) },
      source: opts.source || 'review-log',
    });
  }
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
// A status cell that says there is nothing to do ("Nothing until Neon
// replies", "None until the fix round lands", "-") is not an ask, even though
// the cell is filled in. Seen in real status logs; counted as no wait.
const NO_WAIT = /^\s*(nothing|none|n\/a|no action|-+)\b/i;
// The wait column is any header that starts "Waiting on" (named for the owner
// in a real log), so no person's name has to live in this code.
const waitColumn = (row) => Object.keys(row || {}).find((k) => /^\s*waiting\s+on\b/i.test(k));
const waitText = (row) => {
  const col = waitColumn(row);
  const v = col ? String(row[col] ?? '').trim() : '';
  return v && !NO_WAIT.test(v) ? v : '';
};

export function requestsFromStatusLines(rows, opts = {}) {
  const owner = opts.owner || 'me';
  const byLine = new Map();
  for (const r of rows) {
    const line = get(r, 'Line');
    if (!line) continue;
    if (!byLine.has(line)) byLine.set(line, []);
    byLine.get(line).push(r);
  }
  const out = [];
  for (const [line, list] of byLine) {
    const sorted = [...list].sort((a, b) => Date.parse(toIso(get(a, 'Timestamp (PT)', 'Timestamp'))) - Date.parse(toIso(get(b, 'Timestamp (PT)', 'Timestamp'))));
    const newest = sorted[sorted.length - 1];
    const waiting = waitText(newest);
    const lastWaitingRow = [...sorted].reverse().find((r) => waitText(r));
    if (!lastWaitingRow) continue;
    const firstWaitingRow = sorted.find((r) => waitText(r));
    const base = {
      id: `line:${line}`,
      kind: 'decision',
      requester: get(newest, 'Owner chat') || line,
      assignee: owner,
      created_at: toIso(get(firstWaitingRow, 'Timestamp (PT)', 'Timestamp')),
      affects: opts.componentFor ? [opts.componentFor(line, get(newest, 'Repo/worktree/branch'))].filter(Boolean) : [],
      sources: [{ source: opts.source || 'status-lines', ref: line }],
    };
    if (waiting) {
      out.push({ ...base, question: waiting, status: 'open', updated_at: toIso(get(newest, 'Timestamp (PT)', 'Timestamp')) });
    } else {
      const cleared = sorted[sorted.indexOf(lastWaitingRow) + 1] || newest;
      out.push({ ...base, question: waitText(lastWaitingRow), status: 'resolved', resolved_at: toIso(get(cleared, 'Timestamp (PT)', 'Timestamp')) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- board ----

// Live board cards (already authorized and on screen) -> requests. Only two
// signals count as "waiting on the owner": an unresolved escalation badge
// (the spec's human-decision marker) and a card carrying the owner tag. A card
// is never assigned to the owner because of its title or column.
export function requestsFromBoard(cards, { ownerTag = 'needs-me', owner = 'me', componentFor = () => null } = {}) {
  const out = [];
  for (const c of cards || []) {
    if (c.deleted_at) continue;
    const comp = componentFor(c);
    const base = { card_id: c.id, requester: c.created_by?.agent || c.created_by?.actor || null, assignee: owner, affects: comp ? [comp] : [], sources: [{ source: 'live-board', ref: c.id }] };
    if (c.badge && c.badge.kind === 'escalation' && c.badge.status !== 'approved' && c.badge.status !== 'denied') {
      out.push({ ...base, id: `esc:${c.badge.id || c.id}`, kind: 'decision', question: c.badge.reason || c.title, options: ['Approve', 'Deny'], status: 'open', created_at: c.badge.created_at || c.updated_at || null, title: c.title });
    } else if (Array.isArray(c.tags) && c.tags.some((t) => String(t).toLowerCase() === ownerTag.toLowerCase())) {
      out.push({ ...base, id: `tag:${c.id}`, kind: 'action', question: c.title, status: 'open', created_at: c.created_at || c.updated_at || null, deadline: c.due || c.dueDate || null });
    }
  }
  return out;
}

// --------------------------------------------------------------- git -------

// `git for-each-ref --format='%(refname)|%(committerdate:iso-strict)|%(upstream:track)'`
// lines for refs/heads and refs/remotes/<remote>, plus the merged list from
// `git branch -a --merged <base>`, -> branch rows with local/remote/merged.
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
    if (date && (!b.last_commit_at || Date.parse(date) > Date.parse(b.last_commit_at))) b.last_commit_at = new Date(date).toISOString();
  }
  const mergedSet = new Set(merged.map((m) => m.replace(/^\*?\s*/, '').replace(/^remotes\/[^/]+\//, '').trim()));
  for (const b of map.values()) b.merged = b.name !== base && mergedSet.has(b.name);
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

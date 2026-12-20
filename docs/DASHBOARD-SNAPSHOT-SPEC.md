# Dashboard snapshot format — v1.0

Status: **draft**, proposed with the Dashboard tab. Normative for
`src/lib/dash-schema.js`. Not ratified and not under any cross-repo
governance; changes are made here, beside the validator. Round-2 to
round-5 review changes (request identity and its encoding, legacy owner-tag
rows, thread normalization, field normalization, the one time format,
ratification format and status, drift coverage, dating and evidence order,
the derived drift outcome and its kept failure marker, revision-bound
verification, review revisions) were made to 1.0 in place,
because no consumer of 1.0 outside this repository was found. That has not
been confirmed with the owner; if one exists, these changes need a version
decision.

A snapshot is one JSON document that the Dashboard tab imports. It is assembled
**outside the browser** by a builder (`scripts/dashboard/build-snapshot.mjs`, or
any adapter that follows `docs/DASHBOARD-ADAPTERS.md`). The browser never fetches
these feeds itself.

## Rules

1. **Read-only.** Nothing in the dashboard writes back to any source. Importing
   a snapshot changes nothing outside the browser tab.
2. **Opt-in storage.** An imported snapshot is held in memory. It is saved to
   the device only when the user ticks "Remember on this device".
3. **Versioning** mirrors the Kanbantt MCP spec:
   - `schema_version` is the string `"MAJOR.MINOR"` (for example `"1.0"`). A
     number, or any other shape, is malformed and refuses the document.
   - A document whose major is newer than the reader is refused whole, with a
     visible error. No partial load.
   - A newer minor of the same major loads, with a warning. **Minors are
     additive only**: a minor may add optional fields and may add values to
     the enums listed under "Unknown enum values" below; it may not change the
     meaning of an existing field or value. Anything else is a new major.
   - Unknown fields are preserved, never stripped, never an error.
   - A migration hook runs on every load (v1 → v1 is a tested no-op).
4. **Missing stays missing.** The validator never invents a value. Absent data
   shows as "unknown", never as zero.
5. **No inference of approval.** See "Governance": a ratified status is shown
   only with a bound approval record.
6. **Synthetic data is labeled.** `data_class` is required (`live`,
   `synthetic` or `mixed`); there is no default, because an unlabeled file
   could be synthetic data shown without its banner. Synthetic and mixed
   snapshots show a banner on every tab.
7. **Size limit.** 8 MiB of text, checked before parsing.
8. **Private data.** A snapshot may hold private text. It must never be
   committed to a public repository, put in a URL, or logged. Where each
   kind of data may go:

   | Output | What may appear |
   |---|---|
   | Address bar (written automatically) | tab name, enum filters, the map's numeric view. Nothing from the snapshot. |
   | "Copy link" (clipboard, or a field to copy by hand) | the above plus the selected component and group ids, which must match `^[A-Za-z0-9._:-]{1,80}$`. Search text never. |
   | Import alert, live-overlay error | one line of error text, home-directory names replaced by `<USER>`; a JSON syntax error by position only, never an excerpt. |
   | Builder console (stdout/stderr) | counts, and a fixed error code with fixed text (`error <code>: ...`). Never input text, a path, an id, a title or a question. |
   | `sources[].error` inside the snapshot file | one line of error text, home-directory names replaced by `<USER>`. The rest of a path may remain; the snapshot file is private. |
   | The exported snapshot file | everything in this document. Question and requester text from status lines only when the builder config asks for it (`include_text`). |
   | Device storage | the snapshot only after "Remember on this device"; the owner-tag setting; the last-visit time. |

   - The builder refuses an `--out` destination inside this repository,
     checked by whole path segments on the real path (symlinks and junctions
     followed, case ignored on Windows). If the real path cannot be
     determined, it refuses. The check runs once, before the build, and the
     write follows the same path afterwards, so the guarantee assumes the
     folders on that path do not change while the builder runs. The builder
     is a local CLI the owner runs; it is not a guard against a concurrent
     writer replacing a folder with a link mid-run.
   - Public fixtures, tests and the demo are synthetic only.

Errors (refuse the document): not a JSON object, wrong `kind`, malformed or
newer-major `schema_version`, invalid `generated_at`, missing or unknown
`data_class`, duplicate IDs within one list (see each list below), and a cycle
in `groups[].parent`.

Warnings (load, but list them in the Sources panel): dangling references,
skipped malformed entries (one warning per list, with the count), unknown enum
values, fields of the wrong type (set to null), a newer minor version, a
ratified status without a bound record, review rows linked to no component or
to a component not in the snapshot, groups nested deeper than 24 levels.

### Field types

Every field a view renders or calls a method on is type-checked, so a snapshot
that validates cannot make a view throw. Text fields accept a string (a
finite number is shown as text); anything else becomes `null` with a warning,
and the rest of the record is kept. Time fields (every field below
documented as a time, including `generated_at`, `fetched_at`, `at`,
`created_at`, `deadline`, `due`, `last_verified`, `previous_verified`,
`evidence_at` and `future_verified`) accept one format: an
ISO 8601 date and time with a zone, seconds optional,
`YYYY-MM-DDTHH:MM[:SS[.fff]](Z|±HH:MM)`, whose calendar fields are real (the
day exists in its month: `2026-02-30` is refused rather than rolled into
March). A bare year, a date alone, a time without a zone or any other text
becomes `null` with a warning (`generated_at` refuses the document; an event
or evidence entry without a valid `at` is skipped). The one exception is the
two deadline fields, which also accept a calendar day (below). Counts accept finite
numbers only; a missing or malformed count stays `null`, never 0. A warning
describes a bad value by its type, without converting it. A longer fraction
than milliseconds is accepted here. Drift evidence times on a copy
(`evidence_at`, `last_verified`, `previous_verified`) are compared at their
full written precision (up to nine fraction digits), so `.0009Z` is later
than `.000Z`; other times are compared to the millisecond. The drift
checker's wire format allows at most milliseconds
(`docs/DASHBOARD-ADAPTERS.md`). Fields the reader derives
(`approval.claimed`, `approval.unbound`, `approval.raw`,
`drift_report.clean`, `drift_report.outcome`, `drift_report.problem`) are
computed by the validator and never taken from the file as given; see
"Governance" for how a recorded claim is read back. `drift_report.exit_problem`
is the exception: it is a failure marker that is kept once set, so a
report that was unreadable stays unreadable on every later reading.

### Calendar-day fields

`requests[].deadline` and `components[].next_milestone.due` accept either a
time (above) or a calendar day: exactly `YYYY-MM-DD`, a day that exists
(`2026-02-30` is refused), with no time and no zone. This is the form the
board stores a card's due date in. A calendar day is kept exactly as given,
also when requests merge; anything else becomes `null` with a warning.

A calendar day means the whole of that day where the dashboard is read. It
falls due at the **end of that day in the viewer's local time** (the last
millisecond before the next local midnight):

- **Overdue.** A request due on a calendar day is overdue only once that day
  has ended for the viewer; on the day itself it is due, not overdue.
- **Ordering and urgency.** The earliest deadline of a merged request, and
  the urgency part of the ranking, use that end-of-day instant. A timed
  deadline earlier on the same day therefore comes first.
- **Display.** A calendar day is shown as the date alone, never with a time
  and never shifted to a neighboring day.

Why local end of day: the board's date carries no zone, it was picked on the
owner's own calendar, and the dashboard is read by that owner. Reading it as
UTC midnight would make a task overdue (and show it on the previous date)
for a viewer west of UTC before their day has begun. Two viewers in
different zones can see a calendar-day deadline fall due at different
instants; a deadline that must be one instant everywhere is written as a
time with a zone.

### Unknown enum values

| Field | Unknown value becomes |
|---|---|
| `sources[].status` | `missing` (warning, for any present value including `0` and `false`) |
| `edges[].kind` | `unknown`: drawn in a neutral style, never read as a runtime, data or work dependency (warning) |
| `requests[].kind` | `decision` (warning) |
| `requests[].status` | `open` (warning). An ask that might need the owner is never hidden |
| `reviews[].kind` | `other` |
| `reviews[].phase` | `unknown` |
| `findings[].severity` | `unknown` |
| `components[].tests.status` | `unknown` (warning) |
| `governance.documents[].approval.status` | `unknown` (warning; a text raw value is kept as `approval.raw`) |
| `governance.pointers[].outcome` | kept, upper-cased, shown as a flag; absent, blank or not text → `VERIFICATION_UNAVAILABLE` (warning only when not text) |
| `governance.documents[].copies[].evidence_conflict` | `conflicted` (warning); never green |
| `governance.drift_report.exit_problem` | `marked` (warning); the report stays unreadable |

## Top level

| Field | Type | Notes |
|---|---|---|
| `kind` | `"kanbantt-dashboard-snapshot"` | required |
| `schema_version` | `"1.0"` | required string |
| `generated_at` | ISO 8601 | required; when the builder ran |
| `data_class` | `live` \| `synthetic` \| `mixed` | required |
| `title` | string | system name shown in the header |
| `revision` | string or number | builder's own counter; shown as text, never interpreted. Anything else becomes `null` with a warning |
| `owner` | `{ id, aliases[], label }` | who "Waiting on me" means. `assignee` values equal to `id` or an alias count as mine |
| `sources` | Source[] | one per feed; drives freshness and coverage. IDs unique |
| `groups` | Group[] | subsystems for the map. IDs unique |
| `components` | Component[] | stable IDs, unique |
| `edges` | Edge[] | runtime and data flow |
| `requests` | Request[] | asks, decisions, blockers. IDs unique |
| `reviews` | ReviewRow[] | raw review log rows. IDs unique when present |
| `findings` | Finding[] | review findings. IDs unique when present |
| `cards` | `{ id, title, column, component, updated_at }[]` | board cards linked to components. IDs unique |
| `events` | `{ at, kind, component, summary, ref, source }[]` | change feed for "since your last visit". An event without a readable `at` is skipped (warning); one without a `kind` is labeled `event` |
| `repos` | Repo[] | IDs unique |
| `governance` | `{ documents[], pointers[], drift_report? }` | document IDs unique |

## Source

`{ id, label, mode: live|synthetic, status: ok|partial|error|missing, covers: string[], fetched_at, stale_after_hours?, error?, coverage? }`

`covers` names the topics the feed supplies (`requests`, `cards`, `reviews`,
`findings`, `repos`, `governance`, `events`, `deploys`). It is a topic list
only: it never lists documents or copies. A topic with no source
covering it shows "no feed". A source is stale when `now - fetched_at` exceeds
`stale_after_hours` (default 24), or when `fetched_at` is absent. For a topic:

- every covering source failed → `error`;
- every usable covering source is stale → `stale`;
- some usable covering source is stale, partial or failed → `partial` (a fresh
  feed never masks a stale one covering the same topic);
- otherwise `ok`.

`fetched_at` is when the data was produced (the export's or checker's own
time), not when the builder ran.

## Group

`{ id, label, parent }` — `parent` is another group's ID or absent. Group
ancestry must be a tree: a group that is its own parent, or a longer loop,
refuses the document. An unknown `parent` is a warning and the group is drawn
at the top level; so is a `parent` that is not text. A group nested deeper
than 24 levels is drawn at the top level of the map with a warning (the
component filter still sees its full ancestry).

## Component

`{ id, name, group, purpose, owner, depends_on[], next_milestone, planned, tests, aliases, evidence[], docs[] }`

- `id` is the stable ID across cards, repos and branches (e.g. `CMP-WORKER`).
- `aliases`: `{ cards[], branches[], packets[], repos[], paths[] }` — how other
  feeds refer to this component. Branch aliases are `repo:branch`.
- `depends_on`: work dependencies. The map draws them as dotted `work` edges
  from prerequisite to dependent, labeled "unblocks".
- `next_milestone`: `{ label, due }` (`due` a time, a calendar day
  `YYYY-MM-DD` (see "Calendar-day fields"), or absent).
- `tests`: `{ status: pass|fail|unknown, at, source, ref, passed, failed }`.
  `status` is compared case-insensitively; any other value is `unknown`.
- `evidence[]`: `{ kind: designed|built|merged|deployed|verified, at, ref, source }`.
  The lifecycle track shows only stages with evidence. A later stage with an
  earlier stage missing is shown as a gap, not filled in.
- `docs[]`: `{ id, title, repo, path }`.
- `planned: true` draws the node dashed.

## Edge

`{ from, to, kind: runtime|data|work, label, planned }` — directed. An unknown
`kind` becomes `unknown` (see above): drawn when the map shows all edges, never
followed by upstream/downstream tracing or the dependency index.

## Request

`{ id, kind: decision|action|blocker|info, status: open|resolved, question, options[], recommendation, requester, assignee, created_at, updated_at, resolved_at, deadline, affects[], doc, branch, card_id, thread, sources: [{ source, ref, url }] }`

- `question` and `requester` may be absent when the builder was not asked to
  copy free text; the view then says the question was not included.
- `assignee` is trimmed; an empty or whitespace-only assignee is no assignee.
- `card_id`, `thread`, `sources[].source` and `sources[].ref` are trimmed text
  (a number is kept as text); blank is absent. `thread` is normalized by one
  rule on every path, the validator's and the reader's merge of raw rows
  alike: thread `7` and thread `"7"` are one thread, and a thread that is
  neither text nor a number is no thread (with a warning).
- **Legacy owner-tag rows.** A row with `id` `tag:<card_id>`, a `card_id`
  and no `thread` was written by the live-board adapter before the owner-tag
  thread existed. It is read as `thread: "owner-tag"`, before any merging,
  so a resolved escalation on the same card never closes it. Escalation rows
  keep their implicit no-thread identity.
- `title` is text. `unblocks` is computed by the reader from the dependency
  graph; a value in the file is dropped.
- `deadline` is a time or a calendar day `YYYY-MM-DD` ("Calendar-day
  fields"). The live board's owner-tag ask carries the card's due date as
  the board stores it.
- **Identity.** Two rows are the same ask only when they share an identity:
  - the card identity, `card_id` plus `thread`. `thread` is optional; asks on
    one card with different threads are different asks. The live board's
    owner-tag ask uses thread `owner-tag`, so a resolved escalation on the
    same card never closes it;
  - a source identity, `source + ref`.
  Identities are compared field by field (the reader encodes the whole tuple,
  never a separator-joined string), so `source "a:b", ref "c"` and
  `source "a", ref "b:c"` are different, and so are card `k#x` and card `k`
  with thread `x`. Question text is never an identity: two rows with the
  same question and no shared identity stay apart, however long or short the
  question.
- **Merging.** Rows with the same card identity merge; two different card
  identities never merge. Rows without a `card_id` that share a source
  identity, directly or through other such rows, form one cluster. A cluster
  joins the one card group that carries one of its source identities; when
  two or more card groups do, it is ambiguous and stays apart (marked
  `ambiguous`), closing neither card. A row with neither a `card_id` nor a
  source is its own ask. The result does not depend on the order of the
  rows.
- Within a merged request, the newest of `resolved_at`/`updated_at`/
  `created_at` decides the status; on a tie, resolved wins. So a resolution in
  any feed clears the request on the next import, and a later re-raise
  reopens it.
- No `assignee` → "Ownership unclear". A `blocker` assigned to someone else →
  "Blockers owned by others".
- Links: only `https:` URLs with no user name or password are rendered as
  links, opened with no referrer. Anything else is shown as plain text.

## ReviewRow

`{ id, component, phase: design|implementation|unknown, kind, artifact, revision, seat, at, verdict, packet, source, reason? }`

`kind` is one of `review`, `retry`, `comment`, `pending`, `error`, `job`,
`owner`, `unclassified`, `other`. `reason` explains an `unclassified` row
(for example `unreadable date`).

- Only `review` rows make rounds. A `review` row is a **completed** review
  verdict from a review seat. Pending placeholders (sent, queued, running),
  errors and timeouts (including runner or transport failures written as
  "Failed ..."), comments, retries, job and owner rows never count; they are
  kept in the evidence trail with the reason. "No verdict line" counts only
  with evidence that findings came back (a finding count in the text or the
  row's severity columns); without it the row is `unclassified`.
- A **round** is one distinct (`artifact`, normalized `revision`) pair with at
  least one `review` row, counted per phase. Three reviewers on one revision
  are one round. Two designs that both call a revision "R1" are two rounds.
  **Exception:** an implementation revision that is a commit hash is a round
  on its own, whatever the artifact (two packets reviewing one commit are one
  round).
- **Revision rule** (one rule, used by the adapter and by the reader for
  every snapshot, imported or built): commit hashes keep their full
  lowercase identity; a shorter hash is the same revision as the one longer
  hash it is a prefix of, and a short hash that is a prefix of two different
  commits is ambiguous (not counted, and the phase is partial). Short hashes
  are resolved among rows of the same component only, never against another
  component's commits. Two commits
  that only share their first 7 digits are two revisions. Round labels `1`,
  `R1`, `v1`, `Round 1`, `rev 1` are one label. Other text is compared
  lowercased with whitespace collapsed.
- A retry is a second completed review by the same seat of the same artifact,
  phase and revision. Dates are read before retries are decided, so a row
  with an unreadable date never makes a later row a retry.
- A count is **partial**, per phase, when the evidence for it is incomplete:
  a review row with no revision or no artifact, an `unclassified` row
  (including one with an unreadable date), an ambiguous short hash, a review
  row whose phase is `unknown` (partial for both phases), a review row that
  names a component not in the snapshot (partial for that phase on every
  component, with a warning), or a review feed that is partial or stale (both
  phases). The view shows a partial count as `N+?` with the reasons. A count
  that is not partial had complete coverage; a zero is shown as a fact only
  then.
- With no reviews feed (missing or error) the count is `unknown`, not 0.

## Finding

`{ id, component, severity: critical|high|medium|low|suggestion, disposition, summary, at, source }`

Open unless `disposition` is one of `fixed`, `rejected`, `no code change`,
`accepted risk`, `superseded`. Counts are kept per severity, with
`suggestion` and `unknown` in their own buckets.

## Repo

`{ id, name, default_branch, latest: { sha, at, subject }, checks: { status }, prs[] | null, branches[] }`

- `prs`: a list, or absent/`null` when PR data is not in the snapshot. Absent
  is shown as "unknown"; an empty list is a known "none open".
- PR: `{ number, title, branch, state, draft, checks, reviews: { approved, changes_requested }, updated_at, url }`
  (`checks` is a status string). A review count that is absent or not a
  number is `null` and shown as `?`, never 0.
- Branch: `{ name, base, last_commit_at, created_at, local, remote, merged, merged_local?, merged_remote?, ahead, behind, worktree, dirty, pr, linked[] }`.
  Branch names are unique within a repo.
  - `local`/`remote` booleans give local-only, remote-only or both; `null`
    means "not visible from this feed".
  - `merged` is true only when every ref that exists for the branch (local
    and/or remote) is merged into the base.
  - Classes: `local-only`, `remote-only`, `unmerged`, `merged-leftover`. The
    default branch is not classed. A PR is shown as an attribute of a branch,
    not as a class.

## Governance

- Document: `{ id, title, canonical: { repo, path, revision }, approval, affects[], amendment: { id, status, branch }, copies[] }`
  - `approval`: `{ status, document_id, revision, at, evidence }`.
    `status` is `ratified`, `proposed`, `draft`, `pending_amendment`,
    `superseded` or `unknown`.
  - **Ratified is shown only when bound.** Status comes only from the
    record's own `status`. A `ratified` status is displayed
    as ratified only when the record names this document (`document_id`
    equals the document's `id`), the exact canonical revision (`revision`
    equals `canonical.revision`, which must be present), a decision date
    (`at`) and an evidence reference (`evidence`). `document_id`, `revision`
    and `evidence` are compared after trimming and must not be blank. `at`
    must be a valid time ("Field types"), for example
    `2026-12-01T09:30:00Z`; a bare year, a date alone, a time without a
    zone or a day that does not exist (`2026-02-30`) does not bind.
    Otherwise the status is shown as `unknown`, with what was claimed
    (`claimed: "ratified"`) and what was missing (`unbound: [...]`), both
    computed by the validator.
  - **Revalidation.** The live overlay and a remembered snapshot run an
    already-validated record through the validator again. A record with
    status `unknown` stays `unknown`, whatever else it carries:
    - `claimed: "ratified"` beside it is kept as the explanation only, and
      `unbound` is recomputed from the record's binding fields. An empty
      `unbound` means every binding field is present but the record's own
      status is unknown (with a warning); it is still shown as unknown.
    - a `raw` text that is not a known status is read back as the recorded
      status text, so it is shown as unknown with the same `raw`.
    `unbound` and `raw` are always recomputed, never taken from the file; a
    `claimed` value other than `"ratified"` is dropped. An unknown `status`
    value warns. Which source may authoritatively assert ratification is an
    open owner decision.
  - Copy: `{ repo, path, required, present, pinned_revision, current_revision, last_verified, previous_verified, evidence_at, future_verified, evidence_revisions, evidence_conflict, condition, conditions[], diff }`.
    `condition` is the first drift-check condition for the copy and
    `conditions` lists all of them (drift-check names: `DRIFT`,
    `MISSING_COPY`, `STALENESS`, `PIN_MISMATCH`, `HEADER_UNPARSEABLE`;
    compared without regard to case). Any other condition name on a copy
    is kept, flagged "unrecognized condition" and listed as not
    recognized, and the copy is never in step.
    `diff` is text or absent; a copy the checker reports clean has its old
    `diff` removed, so a stale diff never shows as drifted.
    `last_verified` is the current dated check, or `null` when the newest
    result for the copy was undated. `previous_verified` is the last valid
    check time kept as history when the newest result was undated; it is
    shown labeled as a previous check and never counts as verification.
    `evidence_at` is the time of the newest dated drift evidence applied to
    the copy; a drift report older than it is ignored for that copy.
    `future_verified` is the check time of a newest result that was dated
    more than 5 minutes after the builder's clock; such a result verified
    nothing, and the time is kept as history only.
    `evidence_revisions` is `{ doc, canonical_sha, recorded_sha, copy_sha }`
    or `null`: the revisions the drift checker's `CHECKED` line compared for
    this copy in the newest applied run (`null` when the line carried none).
    Each sha is a commit hash (7 to 64 hex digits, kept lowercase); any other
    value is `null` with a warning. `doc` is the document the checker named
    (`repo:path`). A `doc` that is present but blank or not text is `null`
    with `doc_invalid: true` and a warning; such evidence never binds, and
    the marker is kept on every later reading. `evidence_conflict` is `conflicted` (a result at the same
    instant as the stored evidence disagreed with it) or `ambiguous` (a
    result in the same millisecond as finer-grained stored evidence, whose
    order cannot be decided); any other present value is read as
    `conflicted` with a warning. In both cases every condition from both
    results is kept and `evidence_revisions` is `null` unless the results
    agreed.
  - Flags shown: missing, drifted, stale, pin behind, superseded, pending
    amendment, approval unknown, header unparseable, unverified (no
    verification in the last 7 days, a `last_verified` older than
    `evidence_at` at full precision, or a future check time), future check
    time (`last_verified` or `evidence_at` more than 5 minutes after the
    reader's clock, compared at full precision, or a `future_verified`),
    evidence conflicted, evidence order ambiguous, unrecognized condition,
    and checked, revision unbound. "Pin behind" uses the
    revision rule below, so a short pin is not behind the full hash it
    abbreviates.
  - **In step** is shown only with no flag. Besides a current dated check,
    that needs revision-bound evidence: the copy has no condition and its
    `evidence_revisions` has a `canonical_sha` that is the document's
    `canonical.revision` and a `recorded_sha` that is the copy's
    `pinned_revision`, and its `doc`, when present, is the document's
    canonical `repo:path`. Revisions compare by one rule: two full hashes
    (40 or more hex digits) must be equal; otherwise a hash is the same
    revision as a longer hash it abbreviates; non-hash text must be equal
    after normalization. When the snapshot's pin is the canonical revision
    by that rule, all four revisions (canonical, pin, `canonical_sha`,
    `recorded_sha`) must also be the same revision pairwise, so two
    different full hashes that each extend a short pin do not bind. A
    `doc_invalid` marker never binds. A copy with a current check and no condition whose
    evidence has no revisions, other revisions, or none at all (a copy
    written before this field existed) is flagged "checked, revision
    unbound" and is never green. The comparison is made when the snapshot
    is read, against the revisions in the snapshot, so a later change to the
    canonical revision or the pin unbinds older evidence.
- Pointer: `{ repo, file, pinned, ratified, outcome, last_verified, note }`
  with `outcome` from the amendment-governance checker (`CURRENT`,
  `STALE_PIN`, `AHEAD_OF_RATIFIED`, `DIVERGED_HISTORY`,
  `VERIFICATION_UNAVAILABLE`, `MISSING_POINTER`, `INVALID_PIN`,
  `FETCH_FAILURE`). An absent or non-text `outcome` is
  `VERIFICATION_UNAVAILABLE`. A pointer not verified in the last 7 days is
  flagged `unverified`, including a `CURRENT` one.
- `drift_report`: `{ exit, exit_name, at, conditions[], covered[], enrolled[], ignored[], conflicted[], future[], unmatched[], exit_problem, clean, outcome, problem }` —
  the parsed drift-check run (wire contract in `docs/DASHBOARD-ADAPTERS.md`).
  `exit` is an integer 0..255 or `null` (anything else is `null` with a
  warning). `at` is the checker's own run time, or `null` when unknown.
  `conditions` is a list of objects, each with a nonblank text `condition`
  and, when present, text `copy` and `doc`. An omitted `conditions` is an
  empty list (so exit 0 with no `conditions` is clean). `conditions: null`
  is malformed, like a non-list. A condition with no `copy` (for example
  the real checker's manifest-wide `PIN_MISMATCH declared=... actual=...`,
  or the repo-level `REMOTE_MISMATCH repo=...`) belongs to the report and
  attaches to no copy. A condition or `CHECKED` line whose `doc` names
  another document attaches to no copy of this one (the copy is listed in
  `unmatched` when no document's copy took the line).
  `exit_problem` is the failure marker: `null`, or one of `invalid`, `time`,
  `conflict` (set by the parser), `conditions` (set by the reader when
  `conditions` is null, not a list or has a malformed entry; the malformed
  entries are dropped, with a warning giving their number) or `marked` (any
  other present value except `false`, with a warning). Once set it is kept
  on every later reading (a JSON round trip, a second validation, the live
  overlay), so an unreadable report never becomes clean because its bad
  entries were dropped. `outcome`, `problem` and `clean` are derived by the
  validator from those fields, never read from the file:
  - `unreadable`: `exit_problem` is set; `problem` is the text for the code,
    with a warning;
  - `unknown`: no usable `exit`;
  - `contradictory`: `exit` 0 with condition entries;
  - `clean`: `exit` 0 and no condition entry;
  - `failed`: `exit` 9 or higher (the checker itself failed);
  - `conditions`: `exit` 1..8.
  `clean` is true only for outcome `clean`; a file `clean: true` that
  disagrees warns. The shown label comes from `outcome`, `exit` and the
  condition names (`CLEAN`, `exit 1: DRIFT`, `result unreadable (...)`, ...);
  the file's `exit_name` is kept as text but is never the label. A report
  that is not an object, or `covered`/`enrolled`/`ignored` entries that are
  not text, warn. The lists stay distinct: `covered` is observed coverage
  (copies the checker named in this run); `enrolled` is the builder config's
  list of copies the checker is meant to check, shown as "checked N of M" and
  never evidence that a copy was verified; `ignored` lists covered copies
  that already had newer evidence, so this run was not applied to them (a
  warning); `conflicted` lists covered copies where this run disagreed with
  evidence of the same time or could not be ordered against it (a
  warning; the drift card and the warning name both cases, so an
  undecidable order is not reported as a disagreement); `future` lists
  covered copies this run did not verify because it is dated in the future
  (a warning); `unmatched` lists copies this run named only under a
  document other than their own, so it changed nothing on them (a
  warning); none is a feed topic.
- A copy's `last_verified` comes only from a checker-emitted result for that
  copy in a run, dated with the checker's own run time, and never moves
  backwards: a run older than the copy's `evidence_at` is ignored for that
  copy. A run with no run time, or one dated more than 5 minutes after the
  builder's clock, verifies nothing (see `docs/DASHBOARD-ADAPTERS.md`).
  "In step" is also bound to the revisions the checker compared (above).
- Ordering across rebuilds: a drift report is compared with the drift
  state the copies carry when the builder starts. The builder carries a
  copy's whole applied drift state (`condition`, `conditions`,
  `drift_detail`, `diff`, `present`, `last_verified`, `previous_verified`,
  `evidence_at`, `future_verified`, `evidence_revisions`,
  `evidence_conflict`) from the previous snapshot named in its config, or
  the owner copies those fields into the config; an older export is then
  ignored and the copy's state is unchanged. Without either, a rebuild can
  apply an older export (see `docs/DASHBOARD.md` and
  `docs/DASHBOARD-ADAPTERS.md`).

The dashboard never syncs, advances a pin or marks anything ratified.

## Minimal example

```json
{
  "kind": "kanbantt-dashboard-snapshot",
  "schema_version": "1.0",
  "generated_at": "2026-12-17T12:00:00Z",
  "data_class": "synthetic",
  "owner": { "id": "me" },
  "sources": [{ "id": "board", "label": "Board", "mode": "synthetic", "status": "ok", "covers": ["requests"], "fetched_at": "2026-12-17T11:58:00Z" }],
  "components": [{ "id": "CMP-A", "name": "Thing A", "evidence": [{ "kind": "designed", "at": "2026-12-01T00:00:00Z", "ref": "doc", "source": "board" }] }],
  "requests": [{ "id": "DEC-1", "question": "Ship A now or after review?", "assignee": "me", "created_at": "2026-12-16T00:00:00Z", "affects": ["CMP-A"], "sources": [{ "source": "board", "ref": "card-1" }] }]
}
```

The full labeled demo is `src/lib/dash-demo.js`.

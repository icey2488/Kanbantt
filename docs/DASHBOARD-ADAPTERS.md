# Dashboard adapters — spec

Status: **draft**, proposed with the Dashboard tab. Not ratified and not under
cross-repo governance.

An adapter turns one existing feed into parts of a snapshot
(`docs/DASHBOARD-SNAPSHOT-SPEC.md`). Adapters are pure functions in
`src/lib/dash-adapters.js`: they take text or objects and return plain data.
They never open a file, a socket or a URL themselves. File and git access
happens only in the builder, `scripts/dashboard/build-snapshot.mjs`, which runs
on the owner's machine.

## Rules for every adapter

- **Read-only.** No adapter writes to its source, marks anything read, moves a
  card, advances a pin or syncs a copy.
- **Reuse what is already authorized.** Adapters read exports and reports the
  owner already produces (board cards, review records, drift-check reports,
  manifests, git refs). They add no new credential, scope or service.
- **Opt-in per feed.** A feed is in a snapshot only when the builder config
  names it. The live-board adapter in the browser runs only after the user
  ticks "Add asks from the live board", on a board that is connected now. The
  tick is kept in memory for that visit and dropped when the board
  disconnects.
- **Report failure, don't hide it.** A feed that cannot be read becomes a
  source with `status: "error"` and a one-line reason. Every metric that
  depends on it shows "unknown" or carries a stale/error mark.
- **No invented values.** Missing fields stay missing. A feed's `fetched_at`
  is the time its data was produced, never the builder's clock:
  - file feeds (review log, findings, status lines): the config's
    `fetched_at`, else the export file's modification time;
  - the drift check: the checker's own run time from the report (`at:`), else
    the config's `fetched_at`, else the export file's modification time;
  - git feeds, read live, use the build time.
- **Private text stays local.** Free text (status-line questions and
  requesters, finding summaries) is copied only when the config asks for it
  (`include_text: true`).
- **Bounded console output.** The builder's console gets counts, and on
  failure one fixed line `error <code>: <fixed text>` (codes:
  `bad-argument`, `out-inside-repo`, `out-unresolvable`, `config-unreadable`,
  `config-not-json`, `config-data-class`, `snapshot-refused` with the
  validator's error-code counts, `out-write-failed`, `internal`). It never
  prints input text, a path, an id, a title or a question.
- **Errors inside the snapshot.** A feed's `sources[].error` is one line with
  home-directory names replaced by `<USER>` wherever they appear; the rest of
  a path can remain, which is why the snapshot file itself is private.
- **Output location.** `--out` inside this repository is refused. The check
  compares whole path segments (a folder named `..private` inside the repo is
  inside), on the real path (symlinks and junctions followed for the part of
  the path that exists; case ignored on Windows). If the real path cannot be
  determined, the builder refuses. The check runs before the build and the
  write follows later, so the guarantee assumes the folders on that path do
  not change while the builder runs (a local CLI the owner runs; `--help`
  says so).
- **Arguments.** `--config`, `--out` and `--now` need a value; a missing
  value, or another option in its place, is `bad-argument`.

## Adapters

### Drift check → governance

`parseDriftReport(text)` reads the plain-text report. Wire contract, one item
per line (other lines, such as header and trailer rules, are ignored):

```
=== drift-check report ===
at: 2026-12-17T08:00:00Z
DRIFT doc=repo:path copy=repo:path canonical=repo:path reason=free text
PIN_MISMATCH declared=<40-hex> actual=<40-hex>
MISSING_COPY doc=repo:path copy=repo:path
CHECKED copy=<copy repo>:<path> doc=<source repo>:<path> canonical_sha=<40-hex> recorded_sha=<40-hex> copy_sha=<40-hex>
exit: 1 (DRIFT)
```

- `NAME key=value ...` is a condition. A value may contain spaces; the next
  ` key=` ends it. A condition with a `copy=` key attaches to that copy; one
  without (see `PIN_MISMATCH` below) belongs to the report only.
- `CHECKED copy=... doc=... canonical_sha=... recorded_sha=... copy_sha=...`
  names a copy the run covered with no condition, and the revisions the
  checker compared for it: `canonical_sha` the canonical document's
  revision, `recorded_sha` the revision the copy's manifest records (its
  pin), `copy_sha` the copy's own content revision. This is the form the
  drift-check tool is being changed to emit, one line per clean copy; that
  change is in the drift-check tool's own repository, not yet merged,
  and is under review separately. This reader does not depend on the order of the keys. A
  `CHECKED copy=repo:path` line without the revision keys (an older export)
  is still accepted: the copy counts as covered and checked, but it can
  never show "in step" (below). A revision value that is not a commit hash
  (7 to 64 hex digits) is read as absent; hashes are kept lowercase. The
  parser's output carries them as `checked: [{ copy, doc, canonical_sha,
  recorded_sha, copy_sha }]`.
- `PIN_MISMATCH` from the real drift-check tool is manifest-wide: it carries
  `declared=` and `actual=` (the pin the manifest declares and the revision
  actually found) and no `copy=`. It is not a per-copy result. It counts as
  a condition of the report (so exit 0 beside it is a contradiction, and the
  drift card shows `exit N: PIN_MISMATCH`) and attaches to no copy. A copy's
  own pin state comes from its `CHECKED` revisions and from the snapshot's
  `pinned_revision` against the canonical revision ("pin behind").
- A pin that is not reachable on the canonical branch is reported as
  `DRIFT doc=... copy=... reason=pin not on canonical`: an ordinary `DRIFT`
  on that copy, with the reason kept in `drift_detail`.
- `REMOTE_MISMATCH repo=<repo>` (a repository whose origin is not the
  manifest's) is repo-level, like `UNMANIFESTED_DUPLICATE repo=... path=...`
  and `FRESHNESS_ABORT repo=...`: no `copy=`, so it is a condition of the
  report (`exit 7: REMOTE_MISMATCH` on the drift card) and attaches to no
  copy.
- The reader knows these copy conditions: `DRIFT`, `MISSING_COPY`,
  `STALENESS`, `PIN_MISMATCH`, `HEADER_UNPARSEABLE`. Any other name that
  reaches a copy is kept and flagged "unrecognized condition", and the
  copy is never shown in step.
- `at:` (also `ran_at:` or `generated_at:`) is when the checker ran. Every
  such line is validated. Its whole value must be a full ISO 8601 date and
  time with a zone whose day exists, with at most millisecond precision
  (`2026-12-17T08:00:00Z`, `2026-12-17T08:00:00.123+01:00`). A bare year, a
  date alone, `2026-02-30`, trailing text, an empty value or a fraction
  longer than three digits (`08:00:00.0001Z`) makes the whole report
  unreadable (a feed failure), even when another time line is valid. The
  format stops at milliseconds because times are compared to the
  millisecond; a finer fraction is refused instead of rounded. Several time
  lines are allowed only if they name the same instant (an offset may
  differ). A report with no time line at all is undated.
- `exit: N (NAME)` is the checker's exit code and name; the name is optional.
  `N` must be an integer 0..255. Several exit lines are allowed only if they
  agree.

Output: `{ exit, exit_name, at, conditions: [{ condition, copy, ...details }], covered: ['repo:path'], checked: [{ copy, doc, canonical_sha, recorded_sha, copy_sha }], clean, exit_problem }`.
`covered` is observed coverage only: the copies the checker named in this
run. `clean` is true only when the exit is 0 and no condition line is
present. `exit_problem` is `invalid` (an exit that is not an integer
0..255), `time` (a time line that is not a valid drift time, above) or
`conflict` (exit lines or run times that disagree, or exit 0 alongside
condition lines); `exit` is then `null`. The same field names are used in
the snapshot's `governance.drift_report` and read by the Governance view,
which derives the result and its label again from the validated fields
(`docs/DASHBOARD-SNAPSHOT-SPEC.md` "Governance"). A report object's
`exit_problem`, once set, is kept by the reader on every later reading.

`applyDriftReport(documents, report, opts)`:

- A run that did not finish or cannot be read is a feed failure: no exit
  line, exit 9 or higher, an exit that is not an integer 0..255, a malformed
  time line, exit lines or run times that contradict each other, or exit 0
  with condition lines. A report object whose `at` is present but not a
  valid drift time is refused the same way, and so is one whose
  `conditions` is `null`, not a list, or has an entry that is not an object
  with a nonblank text `condition` (an omitted `conditions` is an empty
  list). It throws; the builder records the feed as an error and no copy
  changes.
- Only copies the checker named in this run change (a condition line or a
  `CHECKED` line). Every other copy keeps its prior condition, diff and
  `last_verified`.
- **Evidence never goes backwards.** Each copy keeps `evidence_at`, the time
  of the newest dated drift evidence applied to it (for a copy written
  before `evidence_at` existed, its `last_verified` or `previous_verified`
  stands in). A dated run older than that is ignored for that copy: its
  condition, diff and `last_verified` stay as they are. The copy's key is
  added to `opts.ignored` and a warning to `opts.warnings` when those lists
  are given; the builder records the keys as `drift_report.ignored`, and the
  reader warns about them. So a December 16 `CHECKED` never clears a
  December 18 `DRIFT`. Stored times are compared at their full written
  precision: a run at `.000Z` is older than stored evidence at `.0009Z` in
  an earlier millisecond, and cannot be ordered against it in the same
  millisecond (next bullet).
- **Equal times.** A run at the same instant as the copy's evidence whose
  result is identical (the same condition names and the same compared
  revisions) is a replay and changes nothing. One that disagrees keeps
  every condition from both results (a problem is never dropped), keeps the
  diff, sets `evidence_revisions` to `null`, and marks the copy
  `evidence_conflict: "conflicted"`. A run in the same millisecond as a
  stored time with finer digits (only a legacy copy can have one, since the
  wire format stops at milliseconds) is handled the same way, whether or
  not the results agree, and marked `"ambiguous"`. Both add the copy's key
  to `opts.conflicted` (the builder writes `drift_report.conflicted`) and a
  warning to `opts.warnings`. Either marker keeps the copy from showing in
  step until a strictly newer run replaces it.
- **Future times.** A run dated more than 5 minutes after `opts.now` (the
  builder passes its own `--now` or clock; the default is the current
  clock) verifies nothing. It is applied like an undated run (next bullet),
  its time is kept on the copy as `future_verified` (history only), and the
  copy's key goes to `opts.future` (the builder writes
  `drift_report.future`). A stored evidence time more than 5 minutes in the
  future is skipped when deciding whether a run is older, so it never
  blocks a correctly dated report. These comparisons are made at full
  precision: a stored time one nanosecond past the limit is past it. The
  reader flags a copy whose
  `last_verified` or `evidence_at` is more than 5 minutes after its own
  clock, or that has a `future_verified`, as "future check time" and
  unverified.
- **Only a dated run verifies.** A run with no time line verifies nothing:
  a copy it names keeps its old condition, conditions and diff, gains any
  condition this run reported (a problem is never dropped), and has its
  `last_verified` cleared, so an earlier run's date never makes it look
  current. The earlier valid check time is kept as `previous_verified`,
  shown labeled as a previous check, never as current verification. Such a
  copy shows as unverified. Its `evidence_at` is unchanged, so an older
  dated run that arrives later is still ignored.
- **Enrollment is not evidence.** The builder config's
  `inputs.drift_report.enrolled` lists the copies the checker is meant to
  check. It is recorded as `drift_report.enrolled` and shown as "checked N of
  M enrolled copies"; it never marks a copy verified and never clears a
  condition. (Round 1 let a configured list stand in for coverage; round-2
  review found that could turn an unchecked copy green.)
- In a dated run, a covered copy gets exactly the conditions the run
  reported for it (`conditions[]`, with `condition` the first). A covered
  copy with none has its old condition and any stored `diff` cleared, and a
  copy the run saw is no longer marked absent. `MISSING_COPY` marks it
  absent.
- `last_verified` and `evidence_at` are set only to the checker's own run
  time (`report.at`), and `previous_verified`, `future_verified` and
  `evidence_conflict` are removed, when a dated run is applied. Neither the
  builder's clock nor a config date is used as a check time. The feed's
  `fetched_at` (its freshness) may still come from the config or the export
  file's modification time; that never verifies a copy.
- **Document matching comes first.** A condition or `CHECKED` line belongs
  to a document when its `doc` is absent, or is text naming the document's
  canonical `repo:path` (any `doc`, when the document has no canonical
  location). A `doc` that is present but blank or not text names no
  document. Only lines that belong to a copy's document change that copy;
  a copy named only by lines for another document is left exactly as it
  was (review round 6: a newer `CHECKED` for `src:OTHER.md` cleared the
  `DRIFT`, diff and verification time of the `src:POLICY.md` copy at the
  same path). Such a copy's key goes to `opts.unmatched` (the builder writes
  `drift_report.unmatched`) with a warning, so a checker that spells the
  document differently from the config's canonical `repo:path` is visible
  on the drift card instead of silently leaving copies as they were. A
  report object's `covered` list counts only for a copy that no condition
  or `CHECKED` line names.
- **Revisions.** When a dated run is applied, the copy's
  `evidence_revisions` is set from the run's `CHECKED` line for that copy:
  `{ doc, canonical_sha, recorded_sha, copy_sha }`. Only lines that belong
  to the document (above) are used. No such line, two lines that disagree,
  or a line with no revision keys gives `null`. The adapter does not decide whether the copy is in step; the
  reader does (`governanceRows`, `docs/DASHBOARD-SNAPSHOT-SPEC.md`
  "Governance"): only evidence whose `canonical_sha` is the document's
  canonical revision and whose `recorded_sha` is the copy's pinned revision
  in the snapshot is green. Anything else, including an older export with no
  revision keys, shows "checked, revision unbound".
- The drift source's `covers` (its feed topics) is always `["governance"]`
  unless the config sets `topics`. Copy names never become topics.
- **Ordering across rebuilds: carry the whole drift state.** Each build
  starts from the copies in the builder config, so "evidence never goes
  backwards" holds only against the drift state those copies carry. That
  state is every field `applyDriftReport` writes on a copy
  (`DRIFT_STATE_FIELDS`): `condition`, `conditions`, `drift_detail`,
  `diff`, `present`, `last_verified`, `previous_verified`, `evidence_at`,
  `future_verified`, `evidence_revisions` and `evidence_conflict`. Carrying
  only the times keeps the cutoff but loses the conditions, the diff and
  the markers, so an ignored older export would still turn "drifted" or
  "evidence conflicted" into "checked, revision unbound" (review round 6).
  Two ways to carry it:
  - `inputs.previous_snapshot: { "path": ... }` names the last snapshot.
    The builder reads and validates it (it never writes it) and, before
    applying the new report, `carryDriftState` replaces each matching
    copy's drift state (matched by document id and `repo:path`) with the
    snapshot's, field for field (a field the snapshot's copy lacks is
    removed), unless the config's own copy carries strictly newer
    evidence. Definitions (pins, `required`, canonical, approval) always
    come from the config. A previous snapshot that cannot be read, is not
    JSON or does not validate stops the build (`previous-unreadable`),
    because silently starting from the config would lose the state. It may
    be the same file as `--out`; it is read before the build writes.
  - By hand: copy all of the fields above for each copy from the last
    snapshot into the config.
  Without either, rebuilding from a config that does not carry the newer
  result can apply an older export, and the new snapshot replaces the old
  one on import; build only from the newest export.

The canonical documents, their required copies, pins and **approval records**
come from the builder config, never from the report. The report says whether
copies match; it does not say whether anything was ratified.

### Review log CSV → reviews

`reviewRowsFromLog(rows, opts)` reads rows with these columns (extra columns
are ignored): `Date`, `Task ID`, `Packet`, `Artifact` (optional), `Commit`,
`Subject`, `Round`, `Seat`, `Model`, `Verdict`, `Critical`, `High`, `Medium`,
`Low`, `Design round`.

- Dates are read first. A review-seat row whose date cannot be read is kept
  as `unclassified` with `reason: "unreadable date"` (its phase is then
  partial) and never takes part in retry detection; a row from any other
  seat with an unreadable date is dropped.
- Seats: `reviewSeats` (no default; the config must list them),
  `ownerSeats` (default `Owner`), `jobSeats` (default `Job`), `otherSeats`.
  A seat in none of the lists is `unclassified`, which marks the count
  partial instead of silently counting zero.
- Verdicts from a review seat (`classifyVerdict`):
  - empty, `Sent`, `Queued`, `Running`, `In progress` → `pending`;
  - `Error`, `Failed…` (runner or transport failures such as "Failed
    (timeout)"), `Failure`, `Timeout`, `Timed out`, `Aborted`, `Cancelled`,
    `No response` → `error`;
  - `Comment`, `Note`, `FYI`, `Question` → `comment`;
  - `Approve…`, `Proceed…`, `Do not proceed`, `Findings`, `Changes
    requested`, `Reject…`, `Block…`, `Pass`, `Fail` → `review`;
  - `No verdict line` → `review` only with evidence that findings came back:
    a count in the text ("No verdict line (0 critical)") or a number in the
    row's `Critical`/`High`/`Medium`/`Low` columns; otherwise `unclassified`;
  - anything else → `unclassified`.
- The same seat again with a completed verdict on the same component,
  artifact, phase and revision is a `retry`. A row with no revision, or with
  an ambiguous short hash, is never a retry.
- Phase is design when `Design round` is set. Otherwise the packet name
  decides when it has a phase word, and the subject is read only when the
  packet name has none (packet first). Within one text, a whole word `impl`,
  `implementation` or `code` means implementation, with or without a
  `Commit` cell, and wins over `design` in the same text
  (`design-system-impl` is implementation; `redesign` is not a design word);
  a whole word `design` (or a `DSN-` id) means design. Across the two texts
  the packet name wins: with a blank `Commit` cell, packet
  `widget-design-r2` with subject `Code review` is design, and packet
  `widget-r2` with subject `Code review` is implementation. With no phase
  word in either, implementation when a commit hash is recorded; otherwise
  unknown. A `Commit` cell must start with a 7–64 digit hex hash
  (notes may follow it); other text is not a commit.
- Revision is the design round label, else the commit, else the packet's hash
  suffix, normalized by the one revision rule in
  `docs/DASHBOARD-SNAPSHOT-SPEC.md` "ReviewRow" (`normalizeRevision`, shared
  with the reader): full commit identity is kept, and a short hash that
  abbreviates exactly one longer hash among rows of the same component takes
  its identity. It is never matched against another component's hashes. A
  short hash that abbreviates two or more stays as written, is ambiguous and
  is never a retry; the round counter excludes it and marks the phase
  partial.
- Artifact is the `Artifact` column, else the packet name with its per-send
  suffixes removed: a trailing hash and round tokens such as `-r2`, `-v3`
  (`artifactOf`).
- Row ids include the row position, so two rows from one seat on one date
  stay distinct.
- `componentFor(packet, subject)` maps a row to a component ID. The builder
  builds it from `component_match[].packet` rules in its config.

`findingRowsFromLog(rows, opts)` reads `Finding ID`, `Date`, `Packet`, `Seat`,
`Area`, `Severity`, `Disposition`, and `Summary` only with `includeText`.
Rows without a `Finding ID` or a readable `Date` are skipped. A log may reuse
an ID, for example across two review rounds: the first row keeps it, and each
later row gets the ID plus `#2`, `#3` and so on in log order, skipping any
value that is itself a `Finding ID` in the same log. These generated IDs are
local to one snapshot: a row added to the log later, even one that is skipped,
can change them in the next snapshot, so do not store them as references. No
row is dropped for a repeated ID, so each one counts as its own finding. With `opts.stats` the
adapter sets `stats.repeated_ids` to the number of rows renamed, and the
builder prints that number when it is not zero (a count only, never an ID).
The validator is unchanged: a snapshot that itself holds duplicate finding IDs
is still refused.

### Status lines CSV → requests

`requestsFromStatusLines(rows, opts)` reads an append-only log. Columns are
matched by name, ignoring case and spaces, and a header matches when it
starts with the name (`Timestamp (UTC)` matches `Timestamp`). Defaults:

| Role | Default names | Config key |
|---|---|---|
| time | `Timestamp`, `Time` | `columns.time` |
| line | `Line` | `columns.line` |
| requester | `Requester`, `Requested by` | `columns.requester` |
| where (for `component_match[].line`) | `Where`, `Branch` | `columns.where` |
| wait | any header starting `Waiting on` | — |

- Cell values are trimmed (`line-a ` and `line-a` are one line). A blank
  name in `columns` is ignored, and an override with no usable name keeps the
  default.
- Rows whose time cannot be read are skipped: they cannot be ordered.
- The newest row per line wins. A non-empty wait is an open request assigned
  to the owner; a wait that was later cleared becomes a resolved request,
  dated by the row that cleared it, so it drops off "Waiting on me" on the
  next import.
- A wait cell that says there is nothing to do (`Nothing…`, `None…`, `n/a`,
  `No action`, or only dashes) is not an ask. A placeholder word followed by
  "of" is a real ask ("None of the options work; pick C").
- Each request carries the source identity `status-lines` + line, which is
  how it merges with the same ask from another feed. Question text is never
  used to merge.
- `created_at` is the start of the current waiting streak: a wait cleared and
  raised again later is dated from the new raise.
- The wait text and requester are copied only with `includeText`
  (`include_text: true` in the config).

### Board cards → requests (in the browser, opt-in)

`requestsFromBoard(cards, { ownerTag })` reads cards already loaded from the
user's connected board. Deleted and archived cards are skipped.

- A card whose escalation badge status is `unresolved` is an open decision
  (the same test the board uses for its resolve control).
- A badge that is `approved`, `denied` or `resolved` becomes a resolved
  request, so an imported open copy of the same card clears.
- A card tagged with the owner tag (default `needs-me`) is an open action
  with `thread: "owner-tag"`. It is emitted whatever the escalation badge
  says: a resolved escalation and an owner tag on one card are two asks, and
  the escalation's resolution never closes the tag ask (different card
  identity, see the snapshot spec "Request"). An older snapshot's
  `tag:<card>` row with no thread is read as this thread by the validator.
  The card's due date becomes the ask's `deadline` as stored: a date-only
  `YYYY-MM-DD` is kept as a calendar day and falls due at the end of that
  day in the viewer's local time (snapshot spec "Calendar-day fields").
- Nothing else on the board is treated as an ask; any other badge status is
  ignored.

A card maps to a component through `components[].aliases.cards` or the
snapshot's `cards[].component`.

Merging into the loaded snapshot (`applyLiveOverlay` in
`src/lib/dash-overlay.js`):

- Any `live-board` source already in the snapshot is replaced, so there is
  always exactly one (also while reconnecting and on failure).
- A live request whose id is already used in the snapshot (for example an
  imported `esc:<id>`) gets a fresh `live:` id. Ids are labels only: live and
  imported rows of the same ask merge by card identity or source identity,
  so an approved live badge closes the imported ask.
- If the merged snapshot does not validate, the snapshot stays as imported
  and the live source shows `error` with a one-line, redacted reason.

### Git refs → branches (builder only)

`branchesFromGit({ refs, merged, remote, base })` reads
`git for-each-ref --format=%(refname)|%(committerdate:iso-strict)` output and
`git branch -a --merged` output. Merge state is kept per ref
(`merged_local`, `merged_remote`); a branch is merged only when every ref that
exists for it is merged. The builder compares against `<remote>/<base>` when
that ref exists locally, else the local `<base>`, else records an error. It
adds ahead/behind from `git rev-list --left-right --count` and worktree paths
(home directory redacted) from `git worktree list --porcelain`, and links each
branch to a component with `component_match[].branch` rules (matched against
`repo:branch` and the branch name). All git calls use `--no-optional-locks`
so the index is not touched. Dirty state is not collected by the builder; it
shows as unknown.

Open PRs and checks are not fetched by the builder (that would need a network
credential). Supply them in the config's `repos[].prs` from an export, or leave
them out and they show as unknown.

## Builder config

```json
{
  "title": "My system",
  "data_class": "live",
  "owner": { "id": "me", "aliases": ["my-handle"] },
  "groups": [{ "id": "core", "label": "Core" }],
  "components": [{ "id": "CMP-A", "name": "Thing A", "group": "core", "depends_on": [] }],
  "edges": [{ "from": "CMP-A", "to": "CMP-B", "kind": "runtime", "label": "calls" }],
  "cards": [{ "id": "card-1", "title": "Thing A work" }],
  "component_match": [{ "component": "CMP-A", "packet": "^cmp-a", "line": "thing-a", "branch": "thing-a", "card": "^card-1$" }],
  "governance": { "documents": [], "pointers": [] },
  "requests": [],
  "inputs": {
    "previous_snapshot": { "path": "snapshot.json" },
    "drift_report": { "path": "exports/drift.txt", "fetched_at": "2026-12-17T08:00:00Z", "enrolled": ["repo-b:docs/SPEC.md"] },
    "review_log":   { "path": "exports/review-log.csv", "seats": { "reviewSeats": ["seat-A", "seat-B"], "jobSeats": ["Job"] } },
    "findings":     { "path": "exports/findings.csv", "include_text": false },
    "status_lines": { "path": "exports/lines.csv", "include_text": false, "columns": { "requester": "Requester", "where": "Where" } },
    "repos": [{ "id": "repo-a", "path": "../repo-a", "default_branch": "main", "remote": "origin" }]
  }
}
```

Paths are relative to the config file. Keep the config, the exports and the
snapshot in a private location, never in this repository.

- `data_class` is required, with no default: `live`, `synthetic` or `mixed`.
  A config without a valid value is refused (`config-data-class`), so
  synthetic data is never published as `live`.
- On any input, `topics` overrides the feed topics written to its source's
  `covers`; without it each input has fixed topics (drift check:
  `governance`; review log: `reviews`; findings: `findings`; status lines:
  `requests`; repos: `repos`). An older config's `drift_report.covers` list
  of copies is ignored: it is neither topics nor coverage.
- `previous_snapshot` (optional) is the last snapshot, read only to carry
  each copy's drift state forward ("Drift check", ordering across
  rebuilds). It is not a feed and adds no source.

## Writing a new adapter

1. Add a pure function to `src/lib/dash-adapters.js` that takes text or
   objects and returns snapshot rows.
2. Add a test in `src/lib/dash.test.js` with a small synthetic sample,
   including a malformed row and a missing column.
3. Wire it into the builder behind a new `inputs.<name>` key, wrapped in the
   builder's `attempt()` so a failure becomes an error source.
4. Give it fixed default topics (its source's `covers`); a config may
   override them only with `topics`.

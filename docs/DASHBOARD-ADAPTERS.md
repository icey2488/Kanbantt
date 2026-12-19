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
  is the time its data was produced (the config's `fetched_at`, else the
  export file's modification time, else the time the checker reports), never
  the builder's clock. Git feeds, read live, use the build time.
- **Private text stays local.** Free text (status-line questions and
  requesters, finding summaries) is copied only when the config asks for it
  (`include_text: true`). The builder prints counts and error codes only,
  never ids, titles, questions or paths. Every error it records or prints is
  one line with home-directory names replaced by `<USER>` wherever they
  appear. `--out` inside this repository is refused.

## Adapters

### Drift check → governance

`parseDriftReport(text)` reads the plain-text report. Wire contract, one item
per line (other lines, such as header and trailer rules, are ignored):

```
=== drift-check report ===
at: 2026-12-17T08:00:00Z
DRIFT doc=repo:path copy=repo:path canonical=repo:path reason=free text
PIN_MISMATCH doc=repo:path copy=repo:path pinned=1111111
MISSING_COPY doc=repo:path copy=repo:path
CHECKED copy=repo:path
exit: 1 (DRIFT)
```

- `NAME key=value ...` is a condition. A value may contain spaces; the next
  ` key=` ends it.
- `CHECKED copy=repo:path` names a copy the run covered with no condition.
- `at:` (also `ran_at:` or `generated_at:`) is when the checker ran.
- `exit: N (NAME)` is the checker's exit code and name.

Output: `{ exit, exit_name, at, conditions: [{ condition, copy, ...details }], covered: ['repo:path'], clean }`.
The same field names are used in the snapshot's `governance.drift_report` and
read by the Governance view.

`applyDriftReport(documents, report, { at, covers })`:

- A run that did not finish — no exit line, or exit 9 or higher — is a feed
  failure. It throws; the builder records the feed as an error and no copy
  changes.
- Only covered copies change. A copy is covered when the report names it on
  any line, or when it is listed in `covers` (the builder config's
  `inputs.drift_report.covers`, the copies enrolled in the checker). Every
  other copy keeps its prior condition and `last_verified`.
- A covered copy gets every condition the run reported for it
  (`conditions[]`, with `condition` the first). A covered copy with none has
  its old condition cleared, and a copy the run saw is no longer marked
  absent. `MISSING_COPY` marks it absent.
- `last_verified` is set to the checker's run time (`report.at`, else
  `inputs.drift_report.fetched_at`). With neither, it is left unchanged.

The canonical documents, their required copies, pins and **approval records**
come from the builder config, never from the report. The report says whether
copies match; it does not say whether anything was ratified.

### Review log CSV → reviews

`reviewRowsFromLog(rows, opts)` reads rows with these columns (extra columns
are ignored): `Date`, `Task ID`, `Packet`, `Artifact` (optional), `Commit`,
`Subject`, `Round`, `Seat`, `Model`, `Verdict`, `Critical`, `High`, `Medium`,
`Low`, `Design round`.

- Seats: `reviewSeats` (no default; the config must list them),
  `ownerSeats` (default `Owner`), `jobSeats` (default `Job`), `otherSeats`.
  A seat in none of the lists is `unclassified`, which marks the count
  partial instead of silently counting zero.
- Verdicts from a review seat (`classifyVerdict`):
  - empty, `Sent`, `Queued`, `Running`, `In progress` → `pending`;
  - `Error`, `Failure`, `Timeout`, `Timed out`, `Aborted`, `Cancelled`,
    `No response` → `error`;
  - `Comment`, `Note`, `FYI`, `Question` → `comment`;
  - `Approve…`, `Proceed…`, `Do not proceed`, `Findings`, `Changes
    requested`, `Reject…`, `Block…`, `Pass`, `Fail`, `No verdict line` (a
    review that came back without its closing line) → `review`;
  - anything else → `unclassified`.
- The same seat again with a completed verdict on the same artifact and
  revision is a `retry`. A row with no revision is never a retry.
- Phase is design when `Design round` is set, or the subject or packet says
  design; otherwise implementation when a commit hash is recorded; otherwise
  unknown. A `Commit` cell must start with a 7–40 digit hex hash (notes may
  follow it); other text is not a commit.
- Revision is the design round label, else the commit, else the packet's hash
  suffix, normalized (`normalizeRevision`).
- Artifact is the `Artifact` column, else the packet name with its per-send
  suffixes removed: a trailing hash and round tokens such as `-r2`, `-v3`
  (`artifactOf`).
- Row ids include the row position, so two rows from one seat on one date
  stay distinct.
- `componentFor(packet, subject)` maps a row to a component ID. The builder
  builds it from `component_match[].packet` rules in its config.

`findingRowsFromLog(rows, opts)` reads `Finding ID`, `Date`, `Packet`, `Seat`,
`Area`, `Severity`, `Disposition`, and `Summary` only with `includeText`.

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

- Rows whose time cannot be read are skipped: they cannot be ordered.
- The newest row per line wins. A non-empty wait is an open request assigned
  to the owner; a wait that was later cleared becomes a resolved request,
  dated by the row that cleared it, so it drops off "Waiting on me" on the
  next import.
- A wait cell that says there is nothing to do (`Nothing…`, `None…`, `n/a`,
  `No action`, or only dashes) is not an ask.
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
- A card tagged with the owner tag (default `needs-me`) is an open action.
- Nothing else on the board is treated as an ask; any other badge status is
  ignored.

A card maps to a component through `components[].aliases.cards` or the
snapshot's `cards[].component`.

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
    "drift_report": { "path": "exports/drift.txt", "fetched_at": "2026-12-17T08:00:00Z", "covers": ["repo-b:docs/SPEC.md"] },
    "review_log":   { "path": "exports/review-log.csv", "seats": { "reviewSeats": ["seat-A", "seat-B"], "jobSeats": ["Job"] } },
    "findings":     { "path": "exports/findings.csv", "include_text": false },
    "status_lines": { "path": "exports/lines.csv", "include_text": false, "columns": { "requester": "Requester", "where": "Where" } },
    "repos": [{ "id": "repo-a", "path": "../repo-a", "default_branch": "main", "remote": "origin" }]
  }
}
```

Paths are relative to the config file. Keep the config, the exports and the
snapshot in a private location, never in this repository.

## Writing a new adapter

1. Add a pure function to `src/lib/dash-adapters.js` that takes text or
   objects and returns snapshot rows.
2. Add a test in `src/lib/dash.test.js` with a small synthetic sample,
   including a malformed row and a missing column.
3. Wire it into the builder behind a new `inputs.<name>` key, wrapped in the
   builder's `attempt()` so a failure becomes an error source.
4. Name the topics it covers in its source's `covers`.

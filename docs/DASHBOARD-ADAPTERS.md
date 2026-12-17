# Dashboard adapters — spec

Status: draft, proposed with the Dashboard tab.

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
  ticks "Add asks from the live board", on a board they already connected.
- **Report failure, don't hide it.** A feed that cannot be read becomes a
  source with `status: "error"` and a one-line reason. Every metric that
  depends on it shows "unknown" or carries a stale/error mark.
- **No invented values.** Missing fields stay missing.
- **Private text stays local.** Free text (questions, finding summaries) is
  copied only when the config asks for it (`include_text` for findings). The
  builder prints counts only, never titles, questions or paths. Home-directory
  names in paths are replaced with `<USER>`.

## Adapters

### Drift-check report → governance

`parseDriftReport(text)` reads the plain-text report:

```
=== drift-check report ===
DRIFT copy=repo:path canonical=repo:path ...
MISSING_COPY copy=repo:path ...
no conditions detected
exit: 0 (CLEAN)
```

Each condition line is `NAME key=value ...`; a value may contain spaces (the
next ` key=` ends it). `applyDriftReport(documents, report, at)` attaches each
condition to the copy whose `repo:path` matches `copy=`, marks `MISSING_COPY`
copies as not present, and sets `last_verified` to `at` — unless the run ended
in a configuration error (exit 9 or higher), which verifies nothing.

The canonical documents, their required copies, pins and **approval records**
come from the builder config, never from the report. The report says whether
copies match; it does not say whether anything was ratified.

### Review log CSV → reviews

`reviewRowsFromLog(rows, opts)` reads rows with these columns (extra columns
are ignored): `Date`, `Task ID`, `Packet`, `Commit`, `Subject`, `Round`, `Seat`,
`Model`, `Verdict`, `Critical`, `High`, `Medium`, `Low`, `Design round`.

- Seats in `reviewSeats` (default `GPT`, `Gemini`) are reviews. `Owner` rows
  are owner notes; `Job`, `Verification`, `Handoff` rows are job rows; any
  other seat is `other`. None of those count as rounds.
- A review row with no verdict, or verdict `Sent`, is a pending placeholder.
- The same seat again on the same packet and revision is a `retry`.
- Phase is design when `Design round` is set, or the subject or packet says
  design; otherwise implementation when a commit is recorded; otherwise
  unknown.
- Revision is the design round label, else the commit, else the packet's hash
  suffix.
- `componentFor(packet, subject)` maps a row to a component ID. The builder
  builds it from `component_match` rules in its config.

`findingRowsFromLog(rows, opts)` reads `Finding ID`, `Date`, `Packet`, `Seat`,
`Area`, `Severity`, `Disposition`, and `Summary` only with `includeText`.

### Status lines CSV → requests

`requestsFromStatusLines(rows, opts)` reads an append-only log with
`Timestamp`, `Line`, `Owner chat`, `Repo/worktree/branch` and a
`Waiting on <owner>` column. The newest row per line wins. A non-empty wait is
an open request assigned to the owner; a wait that was later cleared becomes a
resolved request, so it drops off "Waiting on me" on the next import.

### Board cards → requests (in the browser, opt-in)

`requestsFromBoard(cards, { ownerTag })` reads cards already loaded from the
user's connected board. Two kinds count: cards with an unresolved escalation
badge, and cards tagged with the owner tag (default `needs-me`). Nothing else
on the board is treated as an ask.

### Git refs → branches (builder only)

`branchesFromGit({ refs, merged, remote, base })` reads
`git for-each-ref --format=%(refname)|%(committerdate:iso-strict)` output and
`git branch -a --merged` output. The builder adds ahead/behind from
`git rev-list --left-right --count` and worktree paths from
`git worktree list --porcelain`. All git calls use `--no-optional-locks` so the
index is not touched. Dirty state is not collected by the builder; it shows as
unknown.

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
  "component_match": [{ "component": "CMP-A", "packet": "^cmp-a", "line": "thing-a", "branch": "thing-a" }],
  "governance": { "documents": [], "pointers": [] },
  "requests": [],
  "inputs": {
    "drift_report": { "path": "exports/drift.txt", "fetched_at": "2026-12-17T08:00:00Z" },
    "review_log":   { "path": "exports/review-log.csv" },
    "findings":     { "path": "exports/findings.csv", "include_text": false },
    "status_lines": { "path": "exports/lines.csv" },
    "repos": [{ "id": "repo-a", "path": "../repo-a", "default_branch": "main", "remote": "origin" }]
  }
}
```

Paths are relative to the config file. Keep the config, the exports and the
snapshot in a private location, never in this repository.

## Writing a new adapter

1. Add a pure function to `src/lib/dash-adapters.js` that takes text or
   objects and returns snapshot rows.
2. Add a test in `src/lib/dash.test.js` with a small inline sample, including
   a malformed row and a missing column.
3. Wire it into the builder behind a new `inputs.<name>` key, wrapped in the
   builder's `attempt()` so a failure becomes an error source.
4. Name the topics it covers in its source's `covers`.

# Dashboard snapshot format — v1.0

Status: **draft**, proposed with the Dashboard tab. Normative for
`src/lib/dash-schema.js`. Not ratified and not under any cross-repo
governance; changes are made here, beside the validator.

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
   committed to a public repository, put in a URL, or logged.
   - The address bar carries only the tab name, enum filters and the map's
     numeric view. Component and group ids come from the snapshot and may
     name private work, so they go into a link only when the user chooses
     "Copy link"; such ids must match `^[A-Za-z0-9._:-]{1,80}$`. Search text
     never goes into a link.
   - Error text shown in the import alert, written into `sources[].error`, or
     printed by the builder is one line, with home-directory names replaced by
     `<USER>` wherever they appear in it; a JSON syntax error is reported by
     position only, never with an excerpt of the file.
   - Public fixtures, tests and the demo are synthetic only.

Errors (refuse the document): not a JSON object, wrong `kind`, malformed or
newer-major `schema_version`, invalid `generated_at`, missing or unknown
`data_class`, duplicate IDs within one list (see each list below), and a cycle
in `groups[].parent`.

Warnings (load, but list them in the Sources panel): dangling references,
skipped malformed entries, unknown enum values, fields of the wrong type
(set to null), a newer minor version, a ratified status without a bound
record, review rows linked to no component.

### Field types

Every field a view renders is type-checked. Text fields accept a string (a
finite number is shown as text); anything else becomes `null` with a warning,
and the rest of the record is kept. Time fields accept an ISO 8601 string;
anything else becomes `null`. Counts accept finite numbers only.

### Unknown enum values

| Field | Unknown value becomes |
|---|---|
| `sources[].status` | `missing` (warning) |
| `edges[].kind` | `unknown`: drawn in a neutral style, never read as a runtime, data or work dependency (warning) |
| `requests[].kind` | `decision` (warning) |
| `requests[].status` | `open` (warning). An ask that might need the owner is never hidden |
| `reviews[].kind` | `other` |
| `reviews[].phase` | `unknown` |
| `findings[].severity` | `unknown` |
| `governance.documents[].approval.status` | `unknown` (the raw value is kept as `approval.raw`) |

## Top level

| Field | Type | Notes |
|---|---|---|
| `kind` | `"kanbantt-dashboard-snapshot"` | required |
| `schema_version` | `"1.0"` | required string |
| `generated_at` | ISO 8601 | required; when the builder ran |
| `data_class` | `live` \| `synthetic` \| `mixed` | required |
| `title` | string | system name shown in the header |
| `revision` | any | builder's own counter; shown, never interpreted |
| `owner` | `{ id, aliases[], label }` | who "Waiting on me" means. `assignee` values equal to `id` or an alias count as mine |
| `sources` | Source[] | one per feed; drives freshness and coverage. IDs unique |
| `groups` | Group[] | subsystems for the map. IDs unique |
| `components` | Component[] | stable IDs, unique |
| `edges` | Edge[] | runtime and data flow |
| `requests` | Request[] | asks, decisions, blockers. IDs unique |
| `reviews` | ReviewRow[] | raw review log rows. IDs unique when present |
| `findings` | Finding[] | review findings. IDs unique when present |
| `cards` | `{ id, title, column, component, updated_at }[]` | board cards linked to components. IDs unique |
| `events` | `{ at, kind, component, summary, ref, source }[]` | change feed for "since your last visit" |
| `repos` | Repo[] | IDs unique |
| `governance` | `{ documents[], pointers[], drift_report? }` | document IDs unique |

## Source

`{ id, label, mode: live|synthetic, status: ok|partial|error|missing, covers: string[], fetched_at, stale_after_hours?, error?, coverage? }`

`covers` names the topics the feed supplies (`requests`, `cards`, `reviews`,
`findings`, `repos`, `governance`, `events`, `deploys`). A topic with no source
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
at the top level.

## Component

`{ id, name, group, purpose, owner, depends_on[], next_milestone, planned, tests, aliases, evidence[], docs[] }`

- `id` is the stable ID across cards, repos and branches (e.g. `CMP-WORKER`).
- `aliases`: `{ cards[], branches[], packets[], repos[], paths[] }` — how other
  feeds refer to this component. Branch aliases are `repo:branch`.
- `depends_on`: work dependencies. The map draws them as dotted `work` edges
  from prerequisite to dependent, labeled "unblocks".
- `next_milestone`: `{ label, due }` (`due` ISO 8601 or absent).
- `tests`: `{ status: pass|fail|unknown, at, source, passed, failed }`.
- `evidence[]`: `{ kind: designed|built|merged|deployed|verified, at, ref, source }`.
  The lifecycle track shows only stages with evidence. A later stage with an
  earlier stage missing is shown as a gap, not filled in.
- `docs[]`: `{ id, title, repo, path }`.
- `planned: true` draws the node dashed.

## Edge

`{ from, to, kind: runtime|data|work, label, planned }` — directed. An unknown
`kind` becomes `unknown` (see above).

## Request

`{ id, kind: decision|action|blocker|info, status: open|resolved, question, options[], recommendation, requester, assignee, created_at, updated_at, resolved_at, deadline, affects[], unblocks[], doc, branch, card_id, sources: [{ source, ref, url }] }`

- `question` and `requester` may be absent when the builder was not asked to
  copy free text; the view then says the question was not included.
- `assignee` is trimmed; an empty or whitespace-only assignee is no assignee.
- Duplicates across feeds merge by `card_id`, else by `source + ref`. Two
  requests with different `card_id` values are never merged. Matching on the
  normalized question text is a fallback only: a request with no `card_id`
  folds into the one `card_id` group that asks the same question (more than
  12 characters after normalizing); a request with no identity at all may
  fold into the one `source + ref` group that does. More than one candidate is
  ambiguous and nothing merges.
- Within a merged request, the newest of `resolved_at`/`updated_at`/
  `created_at` decides the status; on a tie, resolved wins. So a resolution in
  any feed clears the request on the next import, and a later re-raise
  reopens it.
- No `assignee` → "Ownership unclear". A `blocker` assigned to someone else →
  "Blockers owned by others".
- Links: only `https:` URLs with no user name or password are rendered as
  links, opened with no referrer. Anything else is shown as plain text.

## ReviewRow

`{ id, component, phase: design|implementation|unknown, kind, artifact, revision, seat, at, verdict, packet, source }`

`kind` is one of `review`, `retry`, `comment`, `pending`, `error`, `job`,
`owner`, `unclassified`, `other`.

- Only `review` rows make rounds. A `review` row is a **completed** review
  verdict from a review seat. Pending placeholders (sent, queued, running),
  errors and timeouts, comments, retries, job and owner rows never count;
  they are kept in the evidence trail with the reason.
- A **round** is one distinct (`artifact`, normalized `revision`) pair with at
  least one `review` row, counted per phase. Three reviewers on one revision
  are one round. Two designs that both call a revision "R1" are two rounds.
  An implementation revision that is a commit hash is a round on its own (two
  packets reviewing one commit are one round). Revisions are normalized:
  hashes compare on their first 7 hex digits, lowercased; round labels `1`,
  `R1`, `v1`, `Round 1` are one label.
- A count is **partial**, per phase, when the evidence for it is incomplete:
  a review row with no revision or no artifact, an `unclassified` row, a
  review row whose phase is `unknown` (partial for both phases), or a review
  feed that is partial or stale (both phases). The view shows a partial count
  as `N+?` with the reasons. A count that is not partial had complete
  coverage; a zero is shown as a fact only then.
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
  (`checks` is a status string).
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
  - **Ratified is shown only when bound.** A `ratified` status is displayed
    as ratified only when the record names this document (`document_id`
    equals the document's `id`), the exact canonical revision (`revision`
    equals `canonical.revision`, which must be present), a decision date
    (`at`) and an evidence reference (`evidence`). Otherwise the status is
    shown as `unknown`, with what was claimed and what was missing.
  - Copy: `{ repo, path, required, present, pinned_revision, current_revision, last_verified, condition, conditions[], diff }`.
    `condition` is the first drift-check condition for the copy and
    `conditions` lists all of them (drift-check names: `DRIFT`,
    `MISSING_COPY`, `STALENESS`, `PIN_MISMATCH`, `HEADER_UNPARSEABLE`, ...).
    `diff` is text or absent.
  - Flags shown: missing, drifted, stale, pin behind, superseded, pending
    amendment, approval unknown, header unparseable, unverified (no
    verification in the last 7 days).
- Pointer: `{ repo, file, pinned, ratified, outcome, last_verified, note }`
  with `outcome` from the amendment-governance checker (`CURRENT`,
  `STALE_PIN`, `AHEAD_OF_RATIFIED`, `DIVERGED_HISTORY`,
  `VERIFICATION_UNAVAILABLE`, `MISSING_POINTER`, `INVALID_PIN`,
  `FETCH_FAILURE`). A pointer not verified in the last 7 days is flagged
  `unverified`, including a `CURRENT` one.
- `drift_report`: `{ exit, exit_name, at, conditions[], covered[], clean }` —
  the parsed drift-check run (wire contract in `docs/DASHBOARD-ADAPTERS.md`).
  `at` is the checker's own run time, or `null` when unknown.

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

# Dashboard snapshot format — v1.0

Status: draft, proposed with the Dashboard tab. Normative for `src/lib/dash-schema.js`.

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
   - `schema_version` is `"MAJOR.MINOR"`. A document whose major is newer than
     the client is refused whole, with a visible error. No partial load.
   - Unknown fields are preserved, never stripped, never an error.
   - A migration hook runs on every load (v1 → v1 is a tested no-op).
4. **Missing stays missing.** The validator never invents a value. Absent data
   shows as "unknown", never as zero.
5. **No inference of approval.** `approval.status` must come from a record.
   Anything absent or unrecognized becomes `unknown`.
6. **Synthetic data is labeled.** `data_class` is `live`, `synthetic` or
   `mixed`. Synthetic and mixed snapshots show a banner on every tab.
7. **Size limit.** 8 MiB of text, checked before parsing.
8. **Private data.** A snapshot may hold private text. It must never be
   committed to a public repository, put in a URL, or logged. Deep links carry
   only tab names, enum filters and IDs that match `^[A-Za-z0-9._:-]{1,80}$`.

Errors (refuse the document): wrong `kind`, unparseable or newer major
`schema_version`, missing `generated_at`, duplicate IDs within one list.
Warnings (load, but list them in the Sources panel): dangling references,
skipped malformed entries, unrecognized enum values.

## Top level

| Field | Type | Notes |
|---|---|---|
| `kind` | `"claunker-dashboard-snapshot"` | required |
| `schema_version` | `"1.0"` | required |
| `generated_at` | ISO 8601 | required; when the builder ran |
| `data_class` | `live` \| `synthetic` \| `mixed` | default `live` |
| `title` | string | system name shown in the header |
| `revision` | any | builder's own counter; shown, never interpreted |
| `owner` | `{ id, aliases[], label }` | who "Waiting on me" means. `assignee` values equal to `id` or an alias count as mine |
| `sources` | Source[] | one per feed; drives freshness and coverage |
| `groups` | `{ id, label }[]` | subsystems for the map |
| `components` | Component[] | stable IDs |
| `edges` | Edge[] | runtime and data flow |
| `requests` | Request[] | asks, decisions, blockers |
| `reviews` | ReviewRow[] | raw review log rows |
| `findings` | Finding[] | review findings |
| `cards` | `{ id, title, column, component, updated_at }[]` | board cards linked to components |
| `events` | `{ at, kind, component, summary, source }[]` | change feed for "since your last visit" |
| `repos` | Repo[] | |
| `governance` | `{ documents[], pointers[], drift_report? }` | |

## Source

`{ id, label, mode: live|synthetic, status: ok|partial|error|missing, covers: string[], fetched_at, stale_after_hours?, error? }`

`covers` names the topics the feed supplies (`requests`, `cards`, `reviews`,
`findings`, `repos`, `governance`, `events`, `deploys`). A topic with no source
covering it shows "no feed". A source is stale when `now - fetched_at` exceeds
`stale_after_hours` (default 24). Stale and errored sources stay visible and
mark every metric that depends on them.

## Component

`{ id, name, group, purpose, owner, depends_on[], next_milestone, planned, tests, aliases, evidence[], docs[] }`

- `id` is the stable ID across cards, repos and branches (e.g. `CMP-WORKER`).
- `aliases`: `{ cards[], branches[], packets[], repos[], paths[] }` — how other
  feeds refer to this component. Branch aliases are `repo:branch`.
- `depends_on`: work dependencies. The map draws them as dotted `work` edges
  from prerequisite to dependent, labeled "unblocks".
- `tests`: `{ status: pass|fail|unknown, at, source }`.
- `evidence[]`: `{ kind: designed|built|merged|deployed|verified, at, ref, source }`.
  The lifecycle track shows only stages with evidence. A later stage with an
  earlier stage missing is shown as a gap, not filled in.
- `docs[]`: `{ id, title, repo, path }`.
- `planned: true` draws the node dashed.

## Edge

`{ from, to, kind: runtime|data|work, label, planned }` — directed. Unknown
`kind` becomes `runtime` with a warning.

## Request

`{ id, kind: decision|action|blocker|info, status: open|resolved, question, options[], recommendation, requester, assignee, created_at, updated_at, resolved_at, deadline, affects[], unblocks[], doc, branch, card_id, sources: [{ source, ref, url }] }`

- Duplicates across feeds merge by `card_id`, then by `source + ref`, then by
  normalized question text. The newest `updated_at` decides the status, so a
  resolution in any feed clears the request on the next import, and a later
  re-raise reopens it.
- No `assignee` → "Ownership unclear". A `blocker` assigned to someone else →
  "Blockers owned by others".
- Only `http:` and `https:` URLs are rendered as links.

## ReviewRow

`{ id, component, phase: design|implementation|unknown, kind, revision, seat, at, verdict, packet, source }`

`kind` is one of `review`, `retry`, `comment`, `pending`, `job`, `owner`, `other`.
Only `review` rows make rounds. A **round** is one distinct `revision` with at
least one `review` row, counted per phase. Three reviewers on one revision are
one round. Retries, comments, pending placeholders, job and owner rows are kept
in the evidence trail but never counted. A row with no `revision` cannot be
placed in a round and makes the count "partial". With no reviews feed the count
is `unknown`, not 0.

## Finding

`{ id, component, severity: critical|high|medium|low|suggestion, disposition, summary, at, source }`

Open unless `disposition` is one of `fixed`, `rejected`, `no code change`,
`accepted risk`, `superseded`.

## Repo

`{ id, name, default_branch, latest: { sha, at, subject }, checks, prs[], branches[] }`

- PR: `{ number, title, branch, state, draft, checks, reviews, updated_at, url }`
- Branch: `{ name, base, last_commit_at, created_at, local, remote, merged, ahead, behind, worktree, dirty, pr, linked }`
  - `local`/`remote` booleans give local-only, remote-only or both; `null`
    means "not visible from this feed".
  - Classes: `default`, `open PR`, `unmerged`, `merged leftover`,
    `local only`, `remote only`.

## Governance

- Document: `{ id, title, canonical: { repo, path, revision }, approval: { status, at, evidence }, affects[], amendment, copies[] }`
  - `approval.status`: `ratified`, `proposed`, `draft`, `pending_amendment`,
    `superseded`, `unknown`.
  - Copy: `{ repo, path, required, present, pinned_revision, current_revision, last_verified, condition, diff }`.
    `condition` uses drift-check names (`DRIFT`, `MISSING_COPY`, `STALENESS`,
    `PIN_MISMATCH`, `HEADER_UNPARSEABLE`, ...).
  - Flags shown: missing, drifted, stale, pin behind, superseded, pending
    amendment, approval unknown, header unparseable, unverified (no
    verification in the last 7 days).
- Pointer: `{ repo, file, pinned, ratified, outcome, last_verified }` with
  `outcome` from the amendment-governance checker (`CURRENT`, `STALE_PIN`,
  `AHEAD_OF_RATIFIED`, `DIVERGED_HISTORY`, `VERIFICATION_UNAVAILABLE`,
  `MISSING_POINTER`, `INVALID_PIN`, `FETCH_FAILURE`).
- `drift_report`: the parsed drift-check report (`{ exit, exit_name, conditions[], clean }`).

The dashboard never syncs, advances a pin or marks anything ratified.

## Minimal example

```json
{
  "kind": "claunker-dashboard-snapshot",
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

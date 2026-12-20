# Dashboard tab

The Dashboard tab answers four questions in under a minute: what needs me,
what is being built, how it fits together, and what changed since my last
visit. Board, Calendar, Timeline and Matrix are unchanged; the dashboard is a
fifth tab, loaded only when opened.

## Data rules

- **Opt-in.** The tab shows nothing until you import a snapshot or open the
  labeled demo. The only live feed it can read in the browser is the board you
  already connected, and only after you tick "Add asks from the live board".
- **Read-only.** Nothing in the tab writes to any source. "Respond at" links
  open the source where you answer (https links only, sent with no referrer).
- **Capability-gated.** The live-board option appears only while a board is
  connected over MCP, reads nothing while it is reconnecting, and is turned
  off when the board disconnects. The tick is not stored on the device.
  Archived and deleted cards are never read as asks.
- **Private data stays out of URLs, logs and public assets.** The address bar
  holds only the tab, enum filters and the map view; nothing is written to it
  until a snapshot is loaded, and leaving the Dashboard tab removes it, so a
  reload returns to the view you chose. Component and group IDs go into a
  link only when you choose **Copy link**. Search text is kept in memory and
  never put in a link. Error messages are one line with home-directory names
  replaced by `<USER>`. The last-visit marker stores only a time, per data
  source (demo or import). An imported snapshot is kept in memory unless you
  tick "Remember on this device".
- **Freshness is always visible.** The Sources panel lists every feed with its
  mode (live or synthetic), status, age, what it covers and any error. Stale
  and failed feeds mark the metrics that rely on them, and missing data shows
  as "unknown".

## Tabs

- **Overview.** "Waiting on me" first: each open request assigned to you, with
  the question, options, recommendation (or "No recommendation documented"),
  requester, wait time, deadline, what it affects and unblocks, and links to
  respond at the source. Ranked by urgency, impact and age; the score breakdown
  is shown. The same ask seen in two feeds is merged when both name the same
  card (and thread; a thread written as a number is the same thread as its
  text) or the same source record; asks are never merged because
  their questions read the same. Resolved requests drop off on refresh.
  Blockers owned by others and requests with no owner are listed
  separately, followed by changes since your last visit, work active in the
  last 7 days, and stale work.
- **Components.** One row per stable component ID: purpose, owner, lifecycle
  (designed, built, merged, deployed, verified, from evidence only), next
  milestone, dependencies, blockers, time in stage, last activity, design and
  implementation review rounds, open findings by severity and test status.
  Each opens a detail panel with the dated evidence trail. A round count
  marked `+?` may be low: some review evidence for that phase could not be
  classified or placed, and the panel says why.
- **Architecture.** An interactive map: pan, zoom from system to subsystem to
  component, fit and reset, search, collapsible groups, upstream and
  downstream tracing. Edges are directed and labeled; runtime, data flow and
  work dependencies are drawn differently; planned parts are dashed. An edge
  of a kind this version does not know is drawn in "All" but never followed
  by tracing. Groups nested more than 24 deep are drawn at the top level (the
  Sources panel says so). "Show on
  map" from a decision highlights the nodes it affects. Mouse, touch and
  keyboard all work (arrows pan, + and − zoom, 0 fits), and a list view is
  offered for screen readers and small screens.
- **Governance.** Canonical documents with repo, path, revision and approval
  status, the components they affect, every required copy with pinned and
  current versions, last verification and diffs. Copies are flagged missing,
  drifted, superseded, pending amendment or unverified. A copy counts as
  verified only when the drift checker reported on it in a run, dated with
  the checker's own run time (a full date and time with a zone); being
  listed as enrolled in the builder config is not enough, and the drift card
  shows how many enrolled copies the run actually checked. A run with no
  time line verifies nothing: a copy it names keeps its old condition and
  diff and shows as unverified, with the earlier check time shown only as
  "previous check". A time line that is not a full date and time with a zone
  (to at most milliseconds) makes the whole report a failed feed. A report
  older than the evidence a copy already has is ignored for that copy, so an
  older "checked" result never clears a newer drift; the drift card says how
  many copies kept their newer result. "In step" needs a check in the last
  7 days that is not older than the copy's newest evidence, and that check
  must name the revisions it compared: the checker's `CHECKED` line must
  give the document's canonical revision and the copy's pinned revision as
  they are in the snapshot. A check from an older export without those
  revisions, or one that compared other revisions, shows "checked, revision
  unbound", never green; the row shows what the checker compared. Two
  results with the same time that disagree keep every problem and show
  "evidence conflicted"; a result that cannot be ordered against older
  finer-grained timestamps shows "evidence order ambiguous". A check time
  more than 5 minutes in the future shows "future check time" and does not
  count. A report that
  says exit 0 but lists conditions is treated as a failed feed, not as
  clean; an imported report with malformed condition entries, or with
  `conditions: null`, shows as unreadable, and stays unreadable after a
  remembered snapshot is reopened or the live board is added. A
  `PIN_MISMATCH` from the checker that names no copy is shown on the drift
  card only. The drift card's label comes from the checked result (exit
  code and conditions), never from the report's own exit name. A document
  shows as ratified only when its own approval status is ratified and the
  record names the document, the exact revision, a real decision date and
  time with a zone, and a non-blank evidence reference; otherwise it shows
  as unknown, with what was missing, also after the live board is added or a
  remembered snapshot is reopened. An approval recorded as unknown stays
  unknown even when a ratification claim sits beside it. Pointers show their
  checker outcome and an unverified flag when not checked in the last 7
  days. Copies are never synced from here.
- **Repositories.** Default branch, latest change, open PRs with checks and
  reviews (or "unknown" when the snapshot has no PR data; a missing review
  count shows as `?`), and outstanding
  branches with base, ahead/behind, age, last activity, linked work, PR and
  worktree status. Branches are classed as local only, remote only, unmerged
  or merged leftover.

Filters (search, stage, group, attention) are shared across tabs. The stage
and attention filters and the map view are kept in the URL fragment. The
group filter and the selected component are not; **Copy link** adds those two
to the link it copies. Search text is never put in any link, including the
one **Copy link** makes; it stays in memory on this device.

Only a fragment that starts with `#dash=` is read as a dashboard link, and
only such a fragment is removed when you leave the tab; any other fragment is
left alone.

## Getting data in

1. Build a snapshot on your own machine:
   `node scripts/dashboard/build-snapshot.mjs --config <private>/builder.json --out <private>/snapshot.json`
   (see `docs/DASHBOARD-ADAPTERS.md`). The config must say whether the data
   is `live`, `synthetic` or `mixed`; the builder refuses a config that does
   not. Errors print as a fixed code (`error config-unreadable: ...`), never
   with your paths or text. An `--out` inside this repository is refused;
   the check runs before the build and assumes the folders on that path do
   not change while the builder runs.
2. In the Dashboard tab, choose **Import snapshot** and pick the file.
3. To update, build again and choose **Import newer**. Requests resolved since
   the last import drop off, and the change list shows what moved.
   Drift results are ordered against the drift state the copies carry. To
   keep that state across builds, name the last snapshot in the config as
   `inputs.previous_snapshot` (`{ "path": "snapshot.json" }`): the builder
   reads it (it never writes it), and carries each copy's whole applied
   drift state onto the config's copies before applying the new export, so
   an older export is ignored and nothing about the copy changes ("drifted"
   stays drifted, "evidence conflicted" stays conflicted). If that file
   cannot be read or does not validate, the build stops
   (`error previous-unreadable`). Without it, either build only from the
   newest export, or copy every drift state field of each copy from the
   last snapshot into the config: `condition`, `conditions`,
   `drift_detail`, `diff`, `present`, `last_verified`,
   `previous_verified`, `evidence_at`, `future_verified`,
   `evidence_revisions` and `evidence_conflict` (copying only the times
   loses the conditions and markers). See `docs/DASHBOARD-ADAPTERS.md`,
   "Drift check".

Format: `docs/DASHBOARD-SNAPSHOT-SPEC.md`.

## Demo and preview

**Load demo data** opens an invented system ("Orchard"), labeled synthetic on
every tab. **Refresh** in the demo advances it one revision so you can watch a
decision resolve, a review round land and a stale feed recover.

`npm run build:dashboard-preview` builds a standalone page with only the demo,
`dist-dashboard-preview/dashboard-preview.single.html`, for review without
running the app.

## Code map

| Path | What |
|---|---|
| `src/lib/dash-schema.js` | snapshot validation and versioning |
| `src/lib/dash-derive.js` | ranking, dedupe, rounds, lifecycle, governance flags, branch classes |
| `src/lib/dash-graph.js` | map layout, tracing, zoom |
| `src/lib/dash-links.js` | deep links |
| `src/lib/dash-adapters.js` | feed adapters |
| `src/lib/dash-overlay.js` | live board overlay merge |
| `src/lib/dash-redact.js` | one-line, home-path-redacted error text |
| `src/lib/dash-demo.js` | synthetic demo |
| `src/lib/dash.test.js` | tests, including board-view regressions |
| `src/dashboard/` | the views |
| `scripts/dashboard/build-snapshot.mjs` | local, read-only snapshot builder |

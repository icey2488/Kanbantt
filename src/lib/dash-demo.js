// LABELED SYNTHETIC DEMO DATA. Every name, person, repo and number below is
// invented ("Orchard" is a fictional system). It exists so the dashboard can be
// reviewed, tested and demonstrated without any private feed. The snapshot
// says so itself (data_class: "synthetic", every source mode: "synthetic") and
// the UI shows a banner whenever it is loaded.
//
// demoSnapshot(1) is the "before" state; demoSnapshot(2) is the same system one
// refresh later, after the owner answered decision DEC-101 at its source. The
// pair drives the walkthrough: decision -> map -> component -> doc -> branch,
// then refresh and the decision drops out of "Waiting on me".

const H = 3600000;
const D = 24 * H;

export function demoSnapshot(revision = 1, now = Date.now()) {
  const at = (ms) => new Date(now + ms).toISOString();
  const r2 = revision >= 2;
  const ev = (kind, ago, ref, source = 'demo-git') => ({ kind, at: at(-ago), ref, source });

  return {
    kind: 'kanbantt-dashboard-snapshot',
    schema_version: '1.0',
    generated_at: at(0),
    data_class: 'synthetic',
    title: 'Orchard demo system (synthetic)',
    revision,
    owner: { id: 'me', aliases: ['owner', 'demo-owner'], label: 'You (demo owner)' },
    sources: [
      { id: 'demo-board', label: 'Demo board cards', mode: 'synthetic', status: 'ok', covers: ['requests', 'cards'], fetched_at: at(-0.2 * H), stale_after_hours: 6 },
      { id: 'demo-chat', label: 'Demo chat status lines', mode: 'synthetic', status: 'ok', covers: ['requests', 'events'], fetched_at: at(-0.5 * H), stale_after_hours: 6 },
      { id: 'demo-reviews', label: 'Demo review log', mode: 'synthetic', status: 'ok', covers: ['reviews', 'findings'], fetched_at: at(-2 * H), stale_after_hours: 24 },
      // Deliberately stale in revision 1 so the freshness banner and the
      // stale-feed test have something to show; refreshed in revision 2.
      { id: 'demo-git', label: 'Demo git and PR scan', mode: 'synthetic', status: 'ok', covers: ['repos'], fetched_at: r2 ? at(-0.1 * H) : at(-30 * H), stale_after_hours: 24 },
      { id: 'demo-drift', label: 'Demo drift check', mode: 'synthetic', status: 'ok', covers: ['governance'], fetched_at: at(-1 * H), stale_after_hours: 24 },
      { id: 'demo-deploy', label: 'Demo deploy log', mode: 'synthetic', status: 'error', covers: ['deploys'], fetched_at: at(-3 * H), error: 'demo: deploy log unreachable (simulated failure)' },
    ],
    groups: [
      { id: 'edge', label: 'Edge' },
      { id: 'core', label: 'Core services' },
      { id: 'data', label: 'Data' },
      { id: 'ops', label: 'Operations' },
    ],
    components: [
      comp('CMP-WEBUI', 'Web console', 'edge', 'Operator UI for jobs and records', 'UI team', [], [ev('merged', 12 * D, 'pr#7'), ev('designed', 40 * D, 'design v1', 'demo-reviews')], { status: 'pass', at: at(-12 * D), passed: 88, failed: 0 }),
      comp('CMP-GATEWAY', 'API gateway', 'edge', 'Authenticated entry point for clients', 'Platform', [], [ev('designed', 60 * D, 'design v2', 'demo-reviews'), ev('built', 45 * D, 'a1b2c3d'), ev('merged', 44 * D, 'pr#3'), ev('deployed', 40 * D, 'release 1.4', 'demo-deploy'), ev('verified', 39 * D, 'smoke run 118', 'demo-ci')], { status: 'pass', at: at(-3 * D), passed: 140, failed: 0 }),
      comp('CMP-QUEUE', 'Job queue', 'core', 'Durable queue between gateway and workers', 'Platform', [], [ev('designed', 50 * D, 'design v1', 'demo-reviews'), ev('built', 30 * D, 'd4e5f6a'), ev('merged', 29 * D, 'pr#5')], { status: 'pass', at: at(-29 * D), passed: 64, failed: 0 }),
      {
        ...comp('CMP-WORKER', 'Worker pool', 'core', 'Runs jobs; owns retry and failure handling', 'Worker lead', ['CMP-QUEUE', 'CMP-POLICY'],
          [ev('designed', 9 * D, 'design v2', 'demo-reviews'), ev('built', 2 * D, 'b7c8d9e'), ...(r2 ? [ev('merged', 0.5 * H, 'pr#12')] : [])],
          r2 ? { status: 'pass', at: at(-0.5 * H), passed: 212, failed: 0 } : { status: 'fail', at: at(-5 * H), passed: 207, failed: 2, ref: 'ci run 431' }),
        aliases: { cards: ['card-42'], branches: ['feat/worker-retry'], packets: ['worker-retry-design'], repos: ['orchard-core'], paths: ['src/worker/'] },
        docs: [{ id: 'DOC-WORKER-RETRY', title: 'Worker retry design', repo: 'orchard-docs', path: 'design/worker-retry.md' }],
        next_milestone: { label: 'Retry policy merged', due: at(3 * D) },
      },
      comp('CMP-SCHED', 'Scheduler', 'core', 'Planned: timed and recurring jobs', 'Platform', ['CMP-QUEUE'], [ev('designed', 4 * D, 'design v1', 'demo-reviews')], null, true),
      {
        ...comp('CMP-STORE', 'Record store', 'data', 'System of record for job results', 'Data team', [], [ev('designed', 70 * D, 'design v3', 'demo-reviews'), ev('built', 55 * D, 'f0e1d2c'), ev('merged', 54 * D, 'pr#4'), ev('deployed', 50 * D, 'release 1.3', 'demo-deploy')], { status: 'pass', at: at(-6 * D), passed: 97, failed: 0 }),
        next_milestone: { label: 'Schema v2 migration', due: at(-1 * D) },
      },
      comp('CMP-INDEX', 'Search index', 'data', 'Full-text search over records', 'Data team', ['CMP-STORE'], [ev('designed', 20 * D, 'design v1', 'demo-reviews')], null),
      comp('CMP-POLICY', 'Policy engine', 'ops', 'Evaluates job policies before dispatch', 'Ops', [], [ev('designed', 90 * D, 'design v1', 'demo-reviews'), ev('built', 80 * D, '9a8b7c6'), ev('merged', 79 * D, 'pr#2'), ev('deployed', 75 * D, 'release 1.2', 'demo-deploy'), ev('verified', 74 * D, 'smoke run 97', 'demo-ci')], { status: 'pass', at: at(-20 * D), passed: 51, failed: 0 }),
      comp('CMP-AUDIT', 'Audit trail', 'ops', 'Append-only record of job events', null, ['CMP-STORE'], [], null),
    ],
    edges: [
      { from: 'CMP-WEBUI', to: 'CMP-GATEWAY', kind: 'runtime', label: 'HTTPS' },
      { from: 'CMP-GATEWAY', to: 'CMP-QUEUE', kind: 'runtime', label: 'enqueue' },
      { from: 'CMP-QUEUE', to: 'CMP-WORKER', kind: 'runtime', label: 'dispatch' },
      { from: 'CMP-POLICY', to: 'CMP-WORKER', kind: 'runtime', label: 'policy verdicts' },
      { from: 'CMP-WORKER', to: 'CMP-STORE', kind: 'data', label: 'writes results' },
      { from: 'CMP-STORE', to: 'CMP-INDEX', kind: 'data', label: 'change feed' },
      { from: 'CMP-WORKER', to: 'CMP-AUDIT', kind: 'data', label: 'job events' },
      { from: 'CMP-SCHED', to: 'CMP-QUEUE', kind: 'runtime', label: 'enqueue (planned)', planned: true },
    ],
    requests: [
      // DEC-101 is seen twice: as a board card and as a chat status line. The
      // two copies share card_id, so they collapse into one row.
      {
        id: 'DEC-101', kind: 'decision', card_id: 'card-42',
        question: 'Should failed worker jobs retry with backoff, or park for manual review?',
        options: ['Retry with backoff, 3 tries', 'Park every failure for manual review'],
        recommendation: 'Retry with backoff and park after the third failure; the design review found no blocker to this.',
        requester: 'Worker lead', assignee: 'me',
        created_at: at(-3 * D), deadline: at(20 * H),
        affects: ['CMP-WORKER'],
        doc: 'DOC-WORKER-RETRY', branch: 'orchard-core:feat/worker-retry',
        status: r2 ? 'resolved' : 'open',
        resolved_at: r2 ? at(-1 * H) : undefined,
        updated_at: r2 ? at(-1 * H) : at(-3 * D),
        sources: [{ source: 'demo-board', ref: 'card-42', url: 'https://example.invalid/board#card-42' }],
      },
      {
        id: 'DEC-101-chat', kind: 'decision', card_id: 'card-42',
        question: 'Worker retry: backoff or park? (needs owner)',
        requester: 'Worker lead', assignee: 'me', created_at: at(-2.5 * D), updated_at: at(-2.5 * D), status: 'open',
        affects: ['CMP-WORKER'],
        sources: [{ source: 'demo-chat', ref: 'line-worker-7' }],
      },
      {
        id: 'DEC-102', kind: 'decision',
        question: 'Approve the record-store schema v2 migration window?',
        options: ['Saturday 02:00 to 04:00', 'Defer one week'],
        recommendation: null,
        requester: 'Data team', assignee: 'me', created_at: at(-6 * D), deadline: at(-1 * D), status: 'open',
        affects: ['CMP-STORE'],
        sources: [{ source: 'demo-board', ref: 'card-51', url: 'https://example.invalid/board#card-51' }],
      },
      {
        id: 'ACT-103', kind: 'action',
        question: 'Ratify or reject the proposed API contract amendment',
        options: ['Ratify', 'Send back with changes'],
        recommendation: 'Send back: the copy in orchard-ui is missing, so drift cannot be checked yet.',
        requester: 'Platform', assignee: 'me', created_at: at(-1 * D), deadline: at(5 * D), status: 'open',
        affects: ['CMP-GATEWAY'],
        sources: [{ source: 'demo-chat', ref: 'line-platform-3' }],
      },
      {
        id: 'REQ-201', kind: 'decision',
        question: 'Who owns the search index reindex runbook?',
        requester: 'Data team', assignee: null, created_at: at(-4 * D), status: 'open',
        affects: ['CMP-INDEX'],
        sources: [{ source: 'demo-chat', ref: 'line-data-9' }],
      },
      {
        id: 'BLK-301', kind: 'blocker',
        question: 'Index cluster quota increase is still pending with the hosting provider',
        requester: 'Data team', assignee: 'Data team', created_at: at(-8 * D), status: 'open',
        affects: ['CMP-INDEX'],
        sources: [{ source: 'demo-board', ref: 'card-60' }],
      },
      {
        id: 'DEC-099', kind: 'decision', question: 'Keep the gateway rate limit at 50 requests per second?',
        requester: 'Platform', assignee: 'me', created_at: at(-12 * D), status: 'resolved', resolved_at: at(-10 * D), affects: ['CMP-GATEWAY'],
        sources: [{ source: 'demo-board', ref: 'card-30' }],
      },
    ],
    reviews: [
      // Worker design: revision v1 had a placeholder "sent" row, three seats
      // (one round), and a retry from seat B. Revision v2 had two seats (round
      // 2). Implementation review is separate. One row has no revision.
      rv('CMP-WORKER', 'design', 'pending', 'v1', 'seat-A', 9.5 * D),
      rv('CMP-WORKER', 'design', 'review', 'v1', 'seat-A', 9 * D, 'Approve with required changes'),
      rv('CMP-WORKER', 'design', 'review', 'v1', 'seat-B', 9 * D, 'Findings'),
      rv('CMP-WORKER', 'design', 'review', 'v1', 'seat-C', 8.9 * D, 'Approve'),
      rv('CMP-WORKER', 'design', 'retry', 'v1', 'seat-B', 8.8 * D, 'Approve (retry after timeout)'),
      rv('CMP-WORKER', 'design', 'comment', 'v1', 'owner', 8.5 * D, 'Owner note'),
      rv('CMP-WORKER', 'design', 'review', 'v2', 'seat-A', 6 * D, 'Approve'),
      rv('CMP-WORKER', 'design', 'review', 'v2', 'seat-B', 6 * D, 'Approve'),
      rv('CMP-WORKER', 'design', 'job', 'v2', 'job', 5.9 * D, 'Job run'),
      rv('CMP-WORKER', 'implementation', 'review', 'b7c8d9e', 'seat-A', 1.5 * D, 'Findings'),
      rv('CMP-WORKER', 'implementation', 'review', 'b7c8d9e', 'seat-B', 1.5 * D, 'Approve'),
      rv('CMP-STORE', 'design', 'review', 'v3', 'seat-A', 70 * D, 'Approve'),
      rv('CMP-STORE', 'design', 'review', null, 'seat-B', 69 * D, 'Approve'),
      rv('CMP-INDEX', 'design', 'review', 'v1', 'seat-C', 20 * D, 'Do not proceed'),
    ],
    findings: [
      fd('F-1', 'CMP-WORKER', 'high', r2 ? 'Fixed' : 'Pending', 'Retry loop has no upper bound', 1.5 * D),
      fd('F-2', 'CMP-WORKER', 'medium', 'Fixed', 'Backoff jitter missing', 8.9 * D),
      fd('F-3', 'CMP-WORKER', 'low', 'Deferred', 'Log line names the wrong queue', 8.9 * D),
      fd('F-4', 'CMP-STORE', 'critical', 'Held for owner', 'Migration has no rollback step', 69 * D),
      fd('F-5', 'CMP-INDEX', 'high', 'Pending', 'Reindex blocks writes for the whole run', 20 * D),
    ],
    cards: [
      { id: 'card-42', title: 'Worker retry policy', column: r2 ? 'done' : 'doing', component: 'CMP-WORKER', updated_at: r2 ? at(-1 * H) : at(-2 * D) },
      { id: 'card-51', title: 'Store schema v2 migration', column: 'blocked', component: 'CMP-STORE', updated_at: at(-6 * D) },
      { id: 'card-60', title: 'Index quota', column: 'blocked', component: 'CMP-INDEX', updated_at: at(-8 * D) },
    ],
    events: [
      { at: at(-2 * D), kind: 'built', component: 'CMP-WORKER', summary: 'Worker retry branch built and tested', source: 'demo-chat' },
      { at: at(-1 * D), kind: 'amendment proposed', component: 'CMP-GATEWAY', summary: 'API contract amendment proposed', source: 'demo-chat' },
      ...(r2 ? [
        { at: at(-1 * H), kind: 'decision answered', component: 'CMP-WORKER', summary: 'Owner chose retry with backoff, park after third failure', ref: 'DEC-101', source: 'demo-board' },
        { at: at(-0.5 * H), kind: 'merged', component: 'CMP-WORKER', summary: 'feat/worker-retry merged', ref: 'pr#12', source: 'demo-git' },
      ] : []),
    ],
    repos: [
      {
        id: 'orchard-core', name: 'orchard-core', default_branch: 'main',
        latest: r2 ? { sha: 'c0ffee1', at: at(-0.5 * H), subject: 'Merge pr#12 worker retry' } : { sha: 'b7c8d9e', at: at(-2 * D), subject: 'worker: retry with backoff' },
        checks: { status: r2 ? 'pass' : 'fail' },
        prs: r2 ? [] : [{ number: 12, title: 'Worker retry with backoff', branch: 'feat/worker-retry', state: 'open', draft: false, checks: 'fail', reviews: { approved: 1, changes_requested: 1 }, updated_at: at(-5 * H), url: 'https://example.invalid/orchard-core/pull/12' }],
        branches: [
          { name: 'main', base: null, last_commit_at: r2 ? at(-0.5 * H) : at(-2 * D), local: true, remote: true, merged: false },
          { name: 'feat/worker-retry', base: 'main', ahead: r2 ? 0 : 6, behind: r2 ? 0 : 1, created_at: at(-4 * D), last_commit_at: at(-2 * D), local: true, remote: true, merged: r2, worktree: 'wt-retry', dirty: !r2, pr: r2 ? null : 12, linked: ['CMP-WORKER'] },
          { name: 'spike/index-tuning', base: 'main', ahead: 3, behind: 14, created_at: at(-15 * D), last_commit_at: at(-15 * D), local: true, remote: false, merged: false, worktree: null, dirty: false, linked: ['CMP-INDEX'] },
          { name: 'exp/queue-sharding', base: 'main', ahead: 9, behind: 40, created_at: at(-60 * D), last_commit_at: at(-45 * D), local: false, remote: true, merged: false, linked: ['CMP-QUEUE'] },
          { name: 'fix/queue-timeout', base: 'main', ahead: 0, behind: 12, created_at: at(-31 * D), last_commit_at: at(-30 * D), local: true, remote: true, merged: true, linked: ['CMP-QUEUE'] },
        ],
      },
      {
        id: 'orchard-docs', name: 'orchard-docs', default_branch: 'main',
        latest: { sha: 'a11ce55', at: at(-1 * D), subject: 'Propose API contract amendment' },
        checks: { status: 'unknown' },
        prs: [{ number: 8, title: 'API contract amendment 3', branch: 'amend/api-contract-3', state: 'open', draft: true, checks: 'none', reviews: { approved: 0, changes_requested: 0 }, updated_at: at(-1 * D), url: 'https://example.invalid/orchard-docs/pull/8' }],
        branches: [
          { name: 'main', last_commit_at: at(-1 * D), local: null, remote: true, merged: false },
          { name: 'amend/api-contract-3', base: 'main', ahead: 1, behind: 0, created_at: at(-1 * D), last_commit_at: at(-1 * D), local: null, remote: true, merged: false, pr: 8, linked: ['CMP-GATEWAY'] },
        ],
      },
    ],
    governance: {
      drift_report: {
        at: at(-1 * H), exit: 1, exit_name: 'DRIFT', clean: false, source: 'demo-drift',
        conditions: [{ condition: 'DRIFT', copy: 'orchard-ui:docs/POLICY.md' }, { condition: 'MISSING_COPY', copy: 'orchard-ui:docs/API-CONTRACT.md' }],
      },
      documents: [
        {
          id: 'DOC-POLICY', title: 'Job policy', canonical: { repo: 'orchard-docs', path: 'POLICY.md', revision: 'abc1234' },
          // Bound record: document id, exact revision, decision date, evidence.
          approval: { status: 'ratified', document_id: 'DOC-POLICY', revision: 'abc1234', at: at(-74 * D), evidence: 'demo: ratification record R-7' },
          affects: ['CMP-POLICY', 'CMP-WORKER'],
          copies: [
            // In step: the checker's CHECKED line named the canonical and
            // pinned revisions in this snapshot (spec "Governance").
            { repo: 'orchard-core', path: 'docs/POLICY.md', required: true, pinned_revision: 'abc1234', current_revision: 'abc1234', last_verified: at(-1 * H), evidence_at: at(-1 * H), condition: null,
              evidence_revisions: { doc: 'orchard-docs:POLICY.md', canonical_sha: 'abc1234'.padEnd(40, 'e'), recorded_sha: 'abc1234'.padEnd(40, 'e'), copy_sha: 'abc1234'.padEnd(40, 'e') } },
            { repo: 'orchard-ui', path: 'docs/POLICY.md', required: true, pinned_revision: '9f00001', current_revision: '9f00001', last_verified: at(-1 * H), condition: 'DRIFT', diff: '@@ -12,3 +12,3 @@\n-Retries: none\n+Retries: up to 3 with backoff\n' },
          ],
        },
        {
          id: 'DOC-API', title: 'API contract', canonical: { repo: 'orchard-docs', path: 'API-CONTRACT.md', revision: 'a11ce55' },
          approval: { status: 'pending_amendment', evidence: 'demo: amendment 3 proposed, not ratified' },
          amendment: { status: 'pending', id: 'amendment 3', branch: 'amend/api-contract-3' },
          affects: ['CMP-GATEWAY', 'CMP-WEBUI'],
          copies: [
            // Checked by an older export with no revision keys: "checked,
            // revision unbound", never green.
            { repo: 'orchard-core', path: 'docs/API-CONTRACT.md', required: true, pinned_revision: 'a11ce55', current_revision: 'a11ce55', last_verified: at(-1 * H), evidence_revisions: null },
            { repo: 'orchard-ui', path: 'docs/API-CONTRACT.md', required: true, present: false, condition: 'MISSING_COPY', last_verified: at(-1 * H) },
          ],
        },
        {
          id: 'DOC-RUNBOOK-OLD', title: 'Legacy runbook', canonical: { repo: 'orchard-docs', path: 'RUNBOOK.md', revision: '0ld0001' },
          approval: { status: 'superseded', evidence: 'demo: replaced by ops handbook' },
          affects: [], copies: [],
        },
        {
          id: 'DOC-STYLE', title: 'Style guide', canonical: { repo: 'orchard-docs', path: 'STYLE.md', revision: '5ty1e00' },
          approval: { status: 'mystery' }, // unrecognized -> shown as unknown, never ratified
          affects: [], copies: [{ repo: 'orchard-ui', path: 'STYLE.md', required: false, pinned_revision: '5ty1e00', current_revision: '5ty1e00' }],
        },
      ],
      pointers: [
        { repo: 'orchard-core', file: 'AGENTS.md', pinned: 'abc1234', ratified: 'abc1234', outcome: 'CURRENT', last_verified: at(-1 * H) },
        { repo: 'orchard-ui', file: 'AGENTS.md', pinned: '9f00001', ratified: 'abc1234', outcome: 'STALE_PIN', last_verified: at(-1 * H) },
        { repo: 'orchard-cli', file: 'AGENTS.md', pinned: null, ratified: 'abc1234', outcome: 'MISSING_POINTER' },
      ],
    },
  };

  function comp(id, name, group, purpose, owner, depends_on, evidence, tests, planned = false) {
    return { id, name, group, purpose, owner, depends_on, evidence, tests: tests || { status: 'unknown' }, planned, aliases: {}, docs: [] };
  }
  function rv(component, phase, kind, revision, seat, ago, verdict = null) {
    return { id: `${component}-${phase}-${revision}-${seat}-${kind}`, component, phase, kind, revision, seat, at: at(-ago), verdict, source: 'demo-reviews', packet: `${component.toLowerCase()}-${phase}` };
  }
  function fd(id, component, severity, disposition, summary, ago) {
    return { id, component, severity, disposition, summary, at: at(-ago), source: 'demo-reviews' };
  }
}

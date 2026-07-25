/**
 * McpProvider BOUNDARY-ADAPTATION coverage — the board's reaction when the spine
 * REJECTS a request, not merely when it accepts one.
 *
 * CONTEXT: the parity probe (PRs #10-13) proved the harness mirrors the board's
 * permissive LocalProvider, not the strict spine — but every existing MCP test
 * (spine-snapback.test.js, spine-field-writes-convergence.test.js,
 * spine-unarchive-classify-convergence.test.js, spine-mcp-provider.test.js) already
 * drives the harness's `errorOn` map to force `conflict` and `rate_limited` domain
 * errors and asserts the board's reaction (snapBackCards convergence / provider
 * error codes). `conflict` (the spec's version-conflict class) is therefore ALREADY
 * exhaustively covered across every mutation op — this file does not repeat it.
 *
 * This file closes the remaining gaps against the spec's reserved codes
 * (kanbantt-mcp-spec.md line 327): `validation_failed`, `payload_too_large`, and
 * `not_found` generalized past escalation_resolve (F10, spine-mcp-test-server.js
 * ~:181/:533) to the other card mutation targets.
 *
 * MECHANISM: no new harness toggle. `errorOn` (spine-mcp-test-server.js ~:179,
 * checked first in `dispatch`, ~:291) is ALREADY a generic default-OFF ({}),
 * per-test, per-tool opt-in — the exact seam F10 established for a narrower,
 * conditional case. Reusing it here (rather than adding parallel boolean flags)
 * is the point: the harness stays permissive by default; a test opts ONE tool
 * into ONE spec-shaped rejection. The `not_found`-on-unknown-id tests below need
 * no toggle at all — gateMutable/store.update already 404 a genuinely unknown id
 * unconditionally (card-store.js:706/726/745), so the harness is spine-conformant
 * there BY CONSTRUCTION; the gap was test coverage, not harness behavior.
 *
 * Run:  node --test src/lib/spine-mcp-pushback.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { snapBackCards, failureTruth } from './spine-snapback.js';
import { createMcpTestServer } from './spine-mcp-test-server.js';
import { createMCPProvider, MCPProviderError } from './spine-mcp-provider.js';
import { createMcpConnection } from './mcp-connection.js';

async function connected(opts = {}) {
  const harness = createMcpTestServer(opts);
  const provider = createMCPProvider({ baseUrl: harness.url, fetchFn: harness.fetchFn });
  await provider.connect();
  return { provider, harness };
}

const seedCard = (s) => s.create({ id: 'c1', title: 'First', column_id: 'todo', priority: 'med' });
const tieredCard = (s) => s.create({ id: 'c1', title: 'First', column_id: 'todo', tags: ['tier:2'] });

function manualScheduler() {
  let items = [];
  return {
    schedule: (fn, ms) => { const h = { fn, ms, cancelled: false }; items.push(h); return h; },
    cancel: (h) => { if (h) h.cancelled = true; },
    async fireNext() {
      const live = items.filter((h) => !h.cancelled);
      const h = live[live.length - 1];
      items = items.filter((x) => x !== h);
      if (h) await h.fn();
      return !!h;
    },
  };
}

/* ================================================================== */
/* validation_failed — generalizes the existing rate_limited "in-band, */
/* non-conflict ⇒ unknown truth ⇒ restore prior" coverage to the class  */
/* the spec actually uses for input/invariant rejection.                */
/* ================================================================== */

test('validation_failed / card_update: in-band domain error reverts to prior (unknown truth)', async () => {
  const { provider, harness } = await connected({
    seed: seedCard,
    errorOn: { card_update: { code: 'validation_failed', message: 'card.title must be a non-empty string' } },
  });
  const cur = harness.store.get('c1');
  const model = [{ ...cur, title: '' }]; // optimistic edit
  try {
    await provider.cardUpdate('c1', { title: '' }, { expected_version: cur.version });
    assert.fail('forced validation_failed must throw');
  } catch (e) {
    assert.ok(e instanceof MCPProviderError && e.code === 'validation_failed');
    assert.equal(failureTruth(e), 'unknown', 'validation_failed proves nothing about server truth — same class as rate_limited');
    const out = snapBackCards(model, { id: 'c1', error: e, prior: cur });
    assert.deepEqual(out, [cur], 'restored to the captured prior — never crashes, never adopts the rejected edit');
  }
  await provider.disconnect();
  await harness.close();
});

test('validation_failed / card_create budget-cap pushback (ratified KNOWN_DEBT): the board sends an over-budget write and the spine 400s — provider surfaces it verbatim, never crashes, never silently accepts', async () => {
  // The real spine's write-boundary budget caps (description 16384 chars etc,
  // parity-register.js 'budget-cap-non-enforcement', PR #13 0dff1af) are
  // deliberately NOT duplicated on the board (server-side enforcement ruling).
  // The board WILL occasionally send an over-budget create; this proves the
  // spine's rejection (validation_failed, per parity-probe.test.js T11a's exact
  // wording) reaches the caller as a typed error rather than an unhandled
  // exception or a false success.
  const { provider, harness } = await connected({
    errorOn: { card_create: { code: 'validation_failed', message: 'card.description exceeds 16384 chars', meta: { field: 'description' } } },
  });
  try {
    await provider.cardCreate({ id: 'c1', title: 'Big', description: 'x'.repeat(20000) });
    assert.fail('an over-budget create must be rejected, not silently accepted');
  } catch (e) {
    assert.ok(e instanceof MCPProviderError);
    assert.equal(e.code, 'validation_failed');
    assert.match(e.message, /exceeds 16384 chars/);
  }
  await provider.disconnect();
  await harness.close();
});

/* ================================================================== */
/* not_found — generalizes F10 (escalation_resolve) and the existing    */
/* move/delete "unknown id" snapback coverage to the other three        */
/* mutation targets. No harness toggle: an unseeded id already 404s.    */
/* ================================================================== */

test('not_found / card_update on an unknown id: no toggle needed (store.update 404s unconditionally); snap-back drops the ghost', async () => {
  const { provider, harness } = await connected({ seed: seedCard });
  const ghost = { id: 'ghost', title: 'Ghost', column_id: 'todo', order: 'm', version: 'v0' };
  try {
    await provider.cardUpdate('ghost', { title: 'edited' }, { expected_version: 'v0' });
    assert.fail('updating an unknown card must not_found');
  } catch (e) {
    assert.equal(e.code, 'not_found');
    assert.equal(failureTruth(e), 'gone');
    assert.deepEqual(snapBackCards([ghost], { id: 'ghost', error: e, prior: ghost }), [], 'the ghost is dropped');
  }
  await provider.disconnect();
  await harness.close();
});

test('not_found / card_archive on an unknown id: gateMutable 404s before the archive invariants; snap-back drops the ghost', async () => {
  const { provider, harness } = await connected({ seed: seedCard });
  const ghost = { id: 'ghost', title: 'Ghost', column_id: 'todo', order: 'm', version: 'v0' };
  try {
    await provider.cardArchive('ghost', 'v0');
    assert.fail('archiving an unknown card must not_found');
  } catch (e) {
    assert.equal(e.code, 'not_found');
    assert.equal(failureTruth(e), 'gone');
    assert.deepEqual(snapBackCards([ghost], { id: 'ghost', error: e, prior: ghost }), [], 'the ghost is dropped');
  }
  await provider.disconnect();
  await harness.close();
});

test('not_found / card_retier on an unknown id: gateMutable 404s before the tier invariants; snap-back drops the ghost', async () => {
  const { provider, harness } = await connected({ seed: tieredCard });
  const ghost = { id: 'ghost', title: 'Ghost', column_id: 'todo', order: 'm', version: 'v0' };
  try {
    await provider.cardRetier('ghost', 'tier-3', 'v0', 'escalate');
    assert.fail('retiering an unknown card must not_found');
  } catch (e) {
    assert.equal(e.code, 'not_found');
    assert.equal(failureTruth(e), 'gone');
    assert.deepEqual(snapBackCards([ghost], { id: 'ghost', error: e, prior: ghost }), [], 'the ghost is dropped');
  }
  await provider.disconnect();
  await harness.close();
});

test('not_found / card_unarchive on an unknown id: gateMutable 404s before the idempotency check; snap-back drops the ghost', async () => {
  const { provider, harness } = await connected({ seed: seedCard });
  const ghost = { id: 'ghost', title: 'Ghost', column_id: 'todo', order: 'm', version: 'v0' };
  try {
    await provider.cardUnarchive('ghost', 'v0');
    assert.fail('unarchiving an unknown card must not_found');
  } catch (e) {
    assert.equal(e.code, 'not_found');
    assert.equal(failureTruth(e), 'gone');
    assert.deepEqual(snapBackCards([ghost], { id: 'ghost', error: e, prior: ghost }), [], 'the ghost is dropped');
  }
  await provider.disconnect();
  await harness.close();
});

/* ================================================================== */
/* payload_too_large — the spec reserves this for the QUERY boundary    */
/* ("Servers MUST return complete results for any query, or fail with   */
/* payload_too_large", kanbantt-mcp-spec.md:251), not for writes (the    */
/* budget-cap write rejection above is validation_failed, matching the   */
/* real spine per parity-probe.test.js T11a) — so it is exercised on     */
/* card_list, both at the provider seam and at the poll boundary.        */
/* ================================================================== */

test('payload_too_large / provider.list(): a query-boundary rejection surfaces as a typed error, never a silent empty page', async () => {
  const { provider, harness } = await connected({
    seed: seedCard,
    errorOn: { card_list: { code: 'payload_too_large', message: 'card_list result exceeds the payload cap' } },
  });
  try {
    await provider.list({ includeDeleted: false });
    assert.fail('an oversized card_list result must be rejected, not silently truncated or emptied');
  } catch (e) {
    assert.ok(e instanceof MCPProviderError);
    assert.equal(e.code, 'payload_too_large');
  }
  await provider.disconnect();
  await harness.close();
});

test('payload_too_large / poll boundary: mcp-connection does not crash or degrade on a query-boundary rejection, and recovers on the next clean tick', async () => {
  // A mutable errorOn handle (spine-mcp-test-server.js closes over the SAME
  // object reference passed in) lets one test toggle a rejection mid-session
  // without a new harness flag — on for one poll tick, off for the next.
  const errorOn = {};
  const harness = createMcpTestServer({ seed: seedCard, errorOn });
  const sched = manualScheduler();
  let model = null;
  const conn = createMcpConnection({
    config: { data_source: 'mcp', mcp: { url: harness.url } },
    makeProvider: () => createMCPProvider({ baseUrl: harness.url, fetchFn: harness.fetchFn }),
    applyModel: (m) => { model = m; },
    schedule: sched.schedule,
    cancel: sched.cancel,
  });
  const st = await conn.connect(); // clean first poll
  assert.equal(st.provider, 'mcp');
  assert.equal(model.cards.find((c) => c.id === 'c1').title, 'First');

  errorOn.card_list = { code: 'payload_too_large', message: 'card_list result exceeds the payload cap' };
  await sched.fireNext(); // the poll tick that hits the rejection
  assert.equal(conn.getState().provider, 'mcp', 'payload_too_large is not a fatal class — no degrade to Local');
  assert.equal(conn.getState().reconnecting, false, 'not a connection-teardown class either — no reconnect loop');
  assert.equal(model.cards.find((c) => c.id === 'c1').title, 'First', 'the rejected poll never applied a truncated/empty model — last-known state stands');

  delete errorOn.card_list;
  harness.store.update('c1', { title: 'Recovered' }, { expected_version: harness.store.get('c1').version });
  await sched.fireNext(); // the next clean tick heals it
  assert.equal(model.cards.find((c) => c.id === 'c1').title, 'Recovered', 'polling resumes normally once the rejection clears');

  conn.disconnect();
  await harness.close();
});

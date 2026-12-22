/**
 * C5 — LIVENESS GUARD, in the DEFAULT board unit suite (matched by
 * `src/lib/*.test.js`, `npm test`'s glob — this file needs no real spine and
 * runs on every invocation). It proves the SOMETIMES-running probe
 * (parity-receipt-write.mjs, which needs a real spine) actually ran against
 * the CURRENT content of the watched mock/provider-wire files: it recomputes
 * their digest and reds the instant it differs from the committed receipt's
 * — i.e. one of those files changed since the last recorded green run.
 *
 * RESIDUAL (see build report): this watches the BOARD side of the wire only
 * (parity-receipt.js's WATCHED_PATHS). A spine-side change is invisible to
 * this guard; a mirror guard in the spine repo is the later fix.
 *
 * Run:  node --test src/lib/parity-receipt-guard.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { WATCHED_PATHS, computeWatchedPathDigest, readReceipt, digestContents, normalizeEol } from './parity-receipt.js';

const here = dirname(fileURLToPath(import.meta.url));
const toLf = (s) => s.replace(/\r\n/g, '\n');
const toCrlf = (s) => toLf(s).replace(/\n/g, '\r\n');

test('KBT-LH1-S2: the same content with LF and with CRLF line endings gives the same digest', () => {
  const lf = 'line one\nline two\n\nlast — ü\n';
  const crlf = 'line one\r\nline two\r\n\r\nlast — ü\r\n';
  const entries = (content) => [{ rel: 'a.js', content: Buffer.from(content, 'utf8') }];
  assert.equal(digestContents(entries(lf)), digestContents(entries(crlf)));
  assert.equal(normalizeEol(Buffer.from(crlf, 'utf8')).toString('utf8'), lf);
  // Real content changes still change the digest; a lone CR is content, not an EOL.
  assert.notEqual(digestContents(entries(lf)), digestContents(entries(lf.replace('two', 'TWO'))));
  assert.notEqual(digestContents(entries('a\rb\n')), digestContents(entries('a\nb\n')));
});

test('KBT-LH1-S2: the watched files digest the same whether checked out with LF or CRLF', () => {
  const read = (rel) => readFileSync(join(here, rel), 'utf8');
  const asLf = WATCHED_PATHS.map((rel) => ({ rel, content: Buffer.from(toLf(read(rel)), 'utf8') }));
  const asCrlf = WATCHED_PATHS.map((rel) => ({ rel, content: Buffer.from(toCrlf(read(rel)), 'utf8') }));
  const current = computeWatchedPathDigest();
  assert.equal(digestContents(asLf), current, 'an LF checkout digests like this one');
  assert.equal(digestContents(asCrlf), current, 'a CRLF checkout digests like this one');
});

test('the watched path set is non-empty and pinned by count (an empty set cannot pass vacuously)', () => {
  assert.ok(WATCHED_PATHS.length > 0);
  assert.equal(WATCHED_PATHS.length, 4);
  assert.deepEqual([...WATCHED_PATHS].sort(), [
    'card-store.js', 'mcp-connection.js', 'spine-mcp-provider.js', 'spine-mcp-test-server.js',
  ].sort());
});

test('the watched mock/provider-wire files match the last recorded green probe run', () => {
  const receipt = readReceipt();
  assert.equal(receipt.result, 'green', 'the last recorded receipt was not itself a green run');
  const currentDigest = computeWatchedPathDigest();
  assert.equal(
    currentDigest,
    receipt.watched_path_digest,
    'a watched mock/provider-wire file changed since the last green parity-probe run — '
    + 're-run it (node src/lib/parity-receipt-write.mjs) before trusting mock-vs-real parity again',
  );
});

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * C5 — RECEIPT + LIVENESS GUARD. The watched set is the board-side
 * "mock/provider-wire" surface: the files whose content determines what the
 * mock advertises/returns (spine-mcp-test-server.js, its backing data model
 * card-store.js) and how the board's REAL MCP client speaks the wire
 * (spine-mcp-provider.js, its connection/polling wrapper mcp-connection.js).
 * A change to any of these can silently invalidate the last probe run's
 * verdict — that is exactly what the guard test (parity-receipt-guard.test.js,
 * in the ALWAYS-running default suite) exists to catch. Pinned by name AND
 * by count so renaming/moving this set can never make the guard pass
 * vacuously (an empty watched set would always digest-match trivially).
 *
 * RESIDUAL (see build report): this watches the BOARD side only. A spine-side
 * wire change (the upstream spine repository's spine_server/server.py,
 * spine/entity.py) is
 * NOT covered by this guard — a mirror guard in the spine repo is the later,
 * out-of-scope fix.
 */
export const WATCHED_PATHS = Object.freeze([
  'spine-mcp-test-server.js',
  'card-store.js',
  'spine-mcp-provider.js',
  'mcp-connection.js',
]);

/**
 * Line-ending normalisation (KBT-LH1-S2): every CRLF pair becomes LF before hashing, so
 * the SAME committed content digests the same in any checkout — core.autocrlf=true
 * (CRLF working files), an LF checkout, or a file an editor rewrote with LF. Shared by
 * the writer (writeReceipt) and the guard (computeWatchedPathDigest), so they can never
 * disagree on the rule. Byte-level, no decoding: only a 0x0D directly followed by 0x0A
 * is dropped; a lone CR and every other byte are kept.
 */
export function normalizeEol(buf) {
  const src = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  if (!src.includes(0x0d)) return src;
  const out = Buffer.allocUnsafe(src.length);
  let n = 0;
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === 0x0d && src[i + 1] === 0x0a) continue;
    out[n] = src[i];
    n += 1;
  }
  return out.subarray(0, n);
}

/** The digest of [{ rel, content }] in order, each content EOL-normalised. Pure. */
export function digestContents(entries) {
  const hash = createHash('sha256');
  for (const { rel, content } of entries) {
    hash.update(rel);
    hash.update('\0');
    hash.update(normalizeEol(content));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function computeWatchedPathDigest(baseDir = __dirname) {
  return digestContents(WATCHED_PATHS.map((rel) => ({ rel, content: readFileSync(join(baseDir, rel)) })));
}

export const RECEIPT_PATH = join(__dirname, 'parity-receipt.json');

export function writeReceipt({ timestamp, spine_sha, spine_dirty, board_sha, board_dirty, result }) {
  const receipt = {
    timestamp,
    spine_sha,
    spine_dirty,
    board_sha,
    board_dirty,
    result,
    watched_paths: WATCHED_PATHS,
    watched_path_digest: computeWatchedPathDigest(),
  };
  writeFileSync(RECEIPT_PATH, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

export function readReceipt() {
  if (!existsSync(RECEIPT_PATH)) {
    throw new Error(`parity-receipt: no committed receipt at ${RECEIPT_PATH} — run the probe (node src/lib/parity-receipt-write.mjs) at least once`);
  }
  return JSON.parse(readFileSync(RECEIPT_PATH, 'utf8'));
}

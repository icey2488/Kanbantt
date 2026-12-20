#!/usr/bin/env node
/**
 * Whole-tree private-name check (risk register C10).
 *
 * Scans the content (and path) of EVERY tracked file at HEAD — not only
 * unpushed commits — and exits non-zero on any hit. Two sources of names:
 *
 *   1. The Windows account name, derived at runtime from USERNAME, else the
 *      last part of USERPROFILE, else the last part of os.homedir(). It is
 *      never stored in any file and never printed: hits say "<account name>".
 *      It matches case-insensitively when not touching another letter or digit
 *      (so "C:\Users\<name>\x" and "/home/<name>/" hit, a longer word does not).
 *
 *   2. A local JSON file, named by the env var PRIVATE_NAMES_FILE, falling back
 *      to .private-names.local in the repo root (gitignored by the *.local rule):
 *
 *        { "words": [...], "patterns": [...], "exclude_paths": [...] }
 *
 *      words          whole word, case-insensitive
 *      patterns       case-insensitive literal substrings
 *      exclude_paths  repo-relative paths or simple globs (*, **, ?) to skip;
 *                     a trailing "/" excludes a whole directory
 *
 *      With no file, only the account name is checked (a one-line note says so).
 *      A malformed file is an error (exit 2), never a silent pass.
 *
 * Options:  --index   scan the staged (index) content instead of HEAD.
 * Exit:     0 clean, 1 hits found, 2 configuration or git error.
 *
 * Run:  npm run check:private-names
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { join, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_NAMES_FILE = '.private-names.local';
export const ACCOUNT_LABEL = '<account name>';

export class NamesConfigError extends Error {}

const lastPathPart = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';

/** The account name, from USERNAME, USERPROFILE's last part, or the home folder's. */
export function deriveAccountName(env = process.env, homedir = osHomedir) {
  const fromUser = (env.USERNAME || '').trim();
  if (fromUser) return fromUser;
  const fromProfile = lastPathPart(env.USERPROFILE).trim();
  if (fromProfile) return fromProfile;
  try {
    return lastPathPart(homedir()).trim();
  } catch {
    return '';
  }
}

function assertStringArray(value, key, source) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.length === 0)) {
    throw new NamesConfigError(`${source}: "${key}" must be an array of non-empty strings`);
  }
  return value;
}

/** Parse and validate the names file's text. Throws NamesConfigError when malformed. */
export function parseNamesConfig(text, source = 'names file') {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new NamesConfigError(`${source}: not valid JSON (${e.message})`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new NamesConfigError(`${source}: must be a JSON object with "words", "patterns" and/or "exclude_paths"`);
  }
  const known = new Set(['words', 'patterns', 'exclude_paths']);
  const unknown = Object.keys(data).filter((k) => !known.has(k));
  if (unknown.length) {
    throw new NamesConfigError(`${source}: unknown key(s) ${unknown.map((k) => JSON.stringify(k)).join(', ')}`);
  }
  return {
    words: assertStringArray(data.words, 'words', source),
    patterns: assertStringArray(data.patterns, 'patterns', source),
    excludePaths: assertStringArray(data.exclude_paths, 'exclude_paths', source),
  };
}

/**
 * Locate and load the names file. Returns { config, source, note }: config is
 * null (with a note) when there is no file. Throws NamesConfigError on a
 * malformed or unreadable file.
 */
export function loadNamesConfig({ env = process.env, repoRoot }) {
  const fromEnv = (env.PRIVATE_NAMES_FILE || '').trim();
  const file = fromEnv
    ? (isAbsolute(fromEnv) ? fromEnv : resolve(repoRoot, fromEnv))
    : join(repoRoot, DEFAULT_NAMES_FILE);
  const label = fromEnv ? 'PRIVATE_NAMES_FILE' : DEFAULT_NAMES_FILE;
  if (!existsSync(file)) {
    return {
      config: null,
      source: null,
      note: fromEnv
        ? `note: PRIVATE_NAMES_FILE points at a file that does not exist; checking the account name only.`
        : `note: no ${DEFAULT_NAMES_FILE} (or PRIVATE_NAMES_FILE); checking the account name only.`,
    };
  }
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw new NamesConfigError(`${label}: cannot read the names file (${e.code || e.message})`);
  }
  return { config: parseNamesConfig(text, label), source: label, note: null };
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Simple glob → RegExp over "/"-separated repo paths. */
export function globToRegExp(glob) {
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  if (g.endsWith('/')) return new RegExp(`^${escapeRegExp(g)}`);
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      out += '.*';
      i++;
      if (g[i + 1] === '/') i++; // "**/" also matches zero directories
    } else if (c === '*') {
      out += '[^/]*';
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += escapeRegExp(c);
    }
  }
  return new RegExp(`^${out}$`);
}

export function isExcluded(path, excludePaths) {
  const p = path.replace(/\\/g, '/');
  return excludePaths.some((glob) => globToRegExp(glob).test(p));
}

const accountRegExp = (accountName, flags) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(accountName)}(?![\\p{L}\\p{N}])`, flags);

/** Replace the account name in text that will be printed (e.g. a file path). */
export function redactAccount(text, accountName) {
  return accountName ? text.replace(accountRegExp(accountName, 'giu'), ACCOUNT_LABEL) : text;
}

/** Build the matchers once. Each: { kind, test(line) → boolean }. */
export function buildMatchers({ accountName = '', words = [], patterns = [] } = {}) {
  const matchers = [];
  if (accountName) {
    const re = accountRegExp(accountName, 'iu');
    matchers.push({ kind: ACCOUNT_LABEL, test: (s) => re.test(s) });
  }
  for (const w of words) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(w)}(?![\\p{L}\\p{N}_])`, 'iu');
    matchers.push({ kind: `word ${JSON.stringify(w)}`, test: (s) => re.test(s) });
  }
  for (const p of patterns) {
    const needle = p.toLowerCase();
    matchers.push({ kind: `pattern ${JSON.stringify(p)}`, test: (s) => s.toLowerCase().includes(needle) });
  }
  return matchers;
}

const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

/**
 * Scan files: [{ path, content: Buffer|string }]. Returns hits
 * [{ path, line, kind }] — line is a 1-based number, 'path' for a hit in the
 * file's own path, or 'binary' for a hit inside a binary file.
 */
export function scanFiles(files, { accountName = '', words = [], patterns = [], excludePaths = [] } = {}) {
  const matchers = buildMatchers({ accountName, words, patterns });
  const hits = [];
  let scanned = 0;
  for (const { path, content } of files) {
    if (isExcluded(path, excludePaths)) continue;
    scanned++;
    for (const m of matchers) if (m.test(path)) hits.push({ path, line: 'path', kind: m.kind });
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    if (isBinary(buf)) {
      const text = buf.toString('latin1');
      for (const m of matchers) if (m.test(text)) hits.push({ path, line: 'binary', kind: m.kind });
      continue;
    }
    const lines = buf.toString('utf8').split(/\r?\n/);
    lines.forEach((text, i) => {
      for (const m of matchers) if (m.test(text)) hits.push({ path, line: i + 1, kind: m.kind });
    });
  }
  return { hits, scanned };
}

/** Tracked paths (git ls-files) with their content at HEAD, or staged with --index. */
export function listTrackedFiles({ cwd, index = false }) {
  const git = (args, input) => execFileSync('git', args, { cwd, input, maxBuffer: 512 * 1024 * 1024 });
  const paths = git(['ls-files', '-z']).toString('utf8').split('\0').filter(Boolean);
  const specs = paths.map((p) => (index ? `:${p}` : `HEAD:${p}`));
  const out = git(['cat-file', '--batch'], `${specs.join('\n')}\n`);
  const files = [];
  let pos = 0;
  for (let i = 0; i < paths.length; i++) {
    const nl = out.indexOf(0x0a, pos);
    const header = out.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    if (header.endsWith(' missing')) {
      // Tracked but not in HEAD yet (newly added): fall back to the staged content.
      files.push({ path: paths[i], content: git(['cat-file', 'blob', `:${paths[i]}`]) });
      continue;
    }
    const size = Number(header.split(' ')[2]);
    files.push({ path: paths[i], content: out.subarray(pos, pos + size) });
    pos += size + 1; // content + trailing LF
  }
  return files;
}

/** CLI body; returns the exit code. Everything external is injectable for tests. */
export function run({
  argv = [],
  env = process.env,
  repoRoot,
  homedir = osHomedir,
  listFiles = (opts) => listTrackedFiles(opts),
  log = (s) => console.log(s),
  error = (s) => console.error(s),
} = {}) {
  const index = argv.includes('--index');
  let loaded;
  try {
    loaded = loadNamesConfig({ env, repoRoot });
  } catch (e) {
    if (e instanceof NamesConfigError) {
      error(`check-private-names: ${e.message}`);
      return 2;
    }
    throw e;
  }
  if (loaded.note) log(loaded.note);
  const config = loaded.config || { words: [], patterns: [], excludePaths: [] };

  const accountName = deriveAccountName(env, homedir);
  if (!accountName) log('note: could not derive the account name; skipping that check.');

  let files;
  try {
    files = listFiles({ cwd: repoRoot, index });
  } catch (e) {
    error(`check-private-names: could not read tracked files from git (${e.message.split('\n')[0]})`);
    return 2;
  }

  const { hits, scanned } = scanFiles(files, { accountName, ...config });
  const where = index ? 'staged content' : 'HEAD';
  if (hits.length === 0) {
    log(`check-private-names: clean (${scanned} tracked files at ${where}).`);
    return 0;
  }
  // A path can itself contain the account name, so printed paths are redacted.
  for (const h of hits) error(`${redactAccount(h.path, accountName)}:${h.line}: ${h.kind}`);
  error(`check-private-names: ${hits.length} hit(s) in ${new Set(hits.map((h) => h.path)).size} file(s) (${scanned} tracked files at ${where}).`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  process.exitCode = run({ argv: process.argv.slice(2), repoRoot });
}

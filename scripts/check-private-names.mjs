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
 *      to .private-names.local in the repo root (gitignored by the *.local rule).
 *      It uses the shared names-file format (the same file can serve several
 *      repositories; only the entries for this run's repo id apply):
 *
 *        {
 *          "words":         [...],
 *          "patterns":      [...],
 *          "exclude_paths": { "<repo id>": [paths or simple globs] },
 *          "allow_tokens":  { "<repo id>": { "<repo-relative path>": ["exact token", ...] } }
 *        }
 *
 *      words          whole word, case-insensitive
 *      patterns       case-insensitive literal substrings
 *      exclude_paths  per repo id: repo-relative paths or simple globs (*, **, ?)
 *                     of files to skip entirely; a trailing "/" skips a directory
 *      allow_tokens   per repo id, per exact repo-relative path: tokens matched
 *                     exactly (case-sensitive). In that one file, a hit is ignored
 *                     only when the matched text lies entirely inside an
 *                     occurrence of one of the tokens on the same line; any other
 *                     hit on that line or elsewhere in the file still counts.
 *                     Tokens apply to text lines only, not to the file's path or
 *                     to binary files.
 *
 *      Every key is optional. With no file, only the account name is checked (a
 *      one-line note says so). A malformed file is an error (exit 2), never a
 *      silent pass.
 *
 * Options:  --index        scan the staged (index) content instead of HEAD.
 *           --repo <id>    repo id used to pick exclude_paths and allow_tokens
 *                          entries (default "kanbantt-app"); --repo=<id> works too.
 * Exit:     0 clean, 1 hits found, 2 usage, configuration or git error.
 *
 * Run:  npm run check:private-names
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { join, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_NAMES_FILE = '.private-names.local';
export const DEFAULT_REPO_ID = 'kanbantt-app';
export const ACCOUNT_LABEL = '<account name>';

export class NamesConfigError extends Error {}
export class UsageError extends Error {}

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

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStringArray = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string' && s.length > 0);

/** Repo-relative path in one canonical spelling: "/" separators, no leading "./". */
const normalizePath = (p) => p.replace(/\\/g, '/').replace(/^(\.\/)+/, '');

function assertStringArray(value, key, source) {
  if (value === undefined) return [];
  if (!isStringArray(value)) {
    throw new NamesConfigError(`${source}: "${key}" must be an array of non-empty strings`);
  }
  return value;
}

function parseExcludePaths(value, source) {
  if (value === undefined) return {};
  const shape = `"exclude_paths" must be an object mapping repo ids to arrays of non-empty path strings`;
  if (!isPlainObject(value)) throw new NamesConfigError(`${source}: ${shape}`);
  for (const [repo, paths] of Object.entries(value)) {
    if (!isStringArray(paths)) {
      throw new NamesConfigError(`${source}: ${shape} (bad entry for repo ${JSON.stringify(repo)})`);
    }
  }
  return value;
}

function parseAllowTokens(value, source) {
  if (value === undefined) return {};
  const shape = `"allow_tokens" must be an object mapping repo ids to objects mapping repo-relative paths to arrays of non-empty token strings`;
  if (!isPlainObject(value)) throw new NamesConfigError(`${source}: ${shape}`);
  const out = {};
  for (const [repo, byPath] of Object.entries(value)) {
    if (!isPlainObject(byPath)) {
      throw new NamesConfigError(`${source}: ${shape} (bad entry for repo ${JSON.stringify(repo)})`);
    }
    out[repo] = {};
    for (const [path, tokens] of Object.entries(byPath)) {
      if (!path || !isStringArray(tokens)) {
        throw new NamesConfigError(`${source}: ${shape} (bad entry for ${JSON.stringify(repo)} path ${JSON.stringify(path)})`);
      }
      const key = normalizePath(path);
      out[repo][key] = [...(out[repo][key] || []), ...tokens];
    }
  }
  return out;
}

/**
 * Parse and validate the names file's text. Throws NamesConfigError when
 * malformed. Returns { words, patterns, excludePaths, allowTokens }, the last
 * two still keyed by repo id (see forRepo).
 */
export function parseNamesConfig(text, source = 'names file') {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new NamesConfigError(`${source}: not valid JSON (${e.message})`);
  }
  if (!isPlainObject(data)) {
    throw new NamesConfigError(`${source}: must be a JSON object with "words", "patterns", "exclude_paths" and/or "allow_tokens"`);
  }
  const known = new Set(['words', 'patterns', 'exclude_paths', 'allow_tokens']);
  const unknown = Object.keys(data).filter((k) => !known.has(k));
  if (unknown.length) {
    throw new NamesConfigError(`${source}: unknown key(s) ${unknown.map((k) => JSON.stringify(k)).join(', ')}`);
  }
  return {
    words: assertStringArray(data.words, 'words', source),
    patterns: assertStringArray(data.patterns, 'patterns', source),
    excludePaths: parseExcludePaths(data.exclude_paths, source),
    allowTokens: parseAllowTokens(data.allow_tokens, source),
  };
}

/** The scan options for one repo id: { words, patterns, excludePaths: [...], allowTokens: { path: [...] } }. */
export function forRepo(config, repoId) {
  const own = (obj) => (Object.prototype.hasOwnProperty.call(obj, repoId) ? obj[repoId] : undefined);
  return {
    words: config.words,
    patterns: config.patterns,
    excludePaths: own(config.excludePaths) || [],
    allowTokens: own(config.allowTokens) || {},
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
  const g = normalizePath(glob);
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
  const p = normalizePath(path);
  return excludePaths.some((glob) => globToRegExp(glob).test(p));
}

const accountRegExp = (accountName, flags) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(accountName)}(?![\\p{L}\\p{N}])`, flags);

/** Replace the account name in text that will be printed (e.g. a file path). */
export function redactAccount(text, accountName) {
  return accountName ? text.replace(accountRegExp(accountName, 'giu'), ACCOUNT_LABEL) : text;
}

/**
 * Build the matchers once. Each: { kind, find(text) → [[start, end], ...] },
 * the spans (UTF-16 offsets, end exclusive) of every match in the text.
 */
export function buildMatchers({ accountName = '', words = [], patterns = [] } = {}) {
  const fromRegExp = (kind, re) => ({
    kind,
    find: (s) => Array.from(s.matchAll(re), (m) => [m.index, m.index + m[0].length]),
  });
  const matchers = [];
  if (accountName) matchers.push(fromRegExp(ACCOUNT_LABEL, accountRegExp(accountName, 'giu')));
  for (const w of words) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(w)}(?![\\p{L}\\p{N}_])`, 'giu');
    matchers.push(fromRegExp(`word ${JSON.stringify(w)}`, re));
  }
  for (const p of patterns) {
    matchers.push(fromRegExp(`pattern ${JSON.stringify(p)}`, new RegExp(escapeRegExp(p), 'giu')));
  }
  return matchers;
}

/** Spans of every (possibly overlapping) exact occurrence of each token in the line. */
function tokenSpans(line, tokens) {
  const spans = [];
  for (const t of tokens) {
    for (let at = line.indexOf(t); at !== -1; at = line.indexOf(t, at + 1)) spans.push([at, at + t.length]);
  }
  return spans;
}

/** True when some match of the matcher in the line is not wholly inside an allowed token occurrence. */
function lineHasHit(matcher, line, tokens) {
  const matches = matcher.find(line);
  if (matches.length === 0) return false;
  if (tokens.length === 0) return true;
  const allowed = tokenSpans(line, tokens);
  return matches.some(([a, b]) => !allowed.some(([s, e]) => s <= a && b <= e));
}

const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

/**
 * Scan files: [{ path, content: Buffer|string }]. excludePaths and allowTokens
 * are the entries for one repo (see forRepo). Returns hits [{ path, line, kind }]
 * — line is a 1-based number, 'path' for a hit in the file's own path, or
 * 'binary' for a hit inside a binary file.
 */
export function scanFiles(files, { accountName = '', words = [], patterns = [], excludePaths = [], allowTokens = {} } = {}) {
  const matchers = buildMatchers({ accountName, words, patterns });
  const hits = [];
  let scanned = 0;
  for (const { path, content } of files) {
    if (isExcluded(path, excludePaths)) continue;
    scanned++;
    for (const m of matchers) if (m.find(path).length) hits.push({ path, line: 'path', kind: m.kind });
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    if (isBinary(buf)) {
      const text = buf.toString('latin1');
      for (const m of matchers) if (m.find(text).length) hits.push({ path, line: 'binary', kind: m.kind });
      continue;
    }
    const key = normalizePath(path);
    const tokens = Object.prototype.hasOwnProperty.call(allowTokens, key) ? allowTokens[key] : [];
    const lines = buf.toString('utf8').split(/\r?\n/);
    lines.forEach((text, i) => {
      for (const m of matchers) if (lineHasHit(m, text, tokens)) hits.push({ path, line: i + 1, kind: m.kind });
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

/** Parse the CLI options. Throws UsageError on an unknown option or a missing --repo value. */
export function parseArgs(argv) {
  let index = false;
  let repo = DEFAULT_REPO_ID;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--index') {
      index = true;
    } else if (a === '--repo' || a.startsWith('--repo=')) {
      const value = a === '--repo' ? argv[++i] : a.slice('--repo='.length);
      if (!value || value.startsWith('--')) throw new UsageError('--repo needs a repo id, e.g. --repo kanbantt-app');
      repo = value;
    } else {
      throw new UsageError(`unknown option ${JSON.stringify(a)} (known: --index, --repo <id>)`);
    }
  }
  return { index, repo };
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
  let index;
  let repo;
  let loaded;
  try {
    ({ index, repo } = parseArgs(argv));
    loaded = loadNamesConfig({ env, repoRoot });
  } catch (e) {
    if (e instanceof NamesConfigError || e instanceof UsageError) {
      error(`check-private-names: ${e.message}`);
      return 2;
    }
    throw e;
  }
  if (loaded.note) log(loaded.note);
  const config = forRepo(loaded.config || { words: [], patterns: [], excludePaths: {}, allowTokens: {} }, repo);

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
  const where = `${index ? 'staged content' : 'HEAD'}, repo ${repo}`;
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

/**
 * scripts/check-private-names.mjs (risk register C10). Every name here is
 * invented; no real private name belongs in this file.
 *
 * Run:  node --test src/lib/check-private-names.test.js
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  run, scanFiles, parseNamesConfig, deriveAccountName, isExcluded,
  NamesConfigError, ACCOUNT_LABEL, DEFAULT_NAMES_FILE,
} from '../../scripts/check-private-names.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'check-private-names-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const file = (path, content) => ({ path, content: Buffer.from(content, 'utf8') });
const writeTmp = (name, text) => {
  const p = join(tmp, name);
  writeFileSync(p, text);
  return p;
};
/** run() with captured output, fake tracked files and a fixed fake account name. */
function runWith({ files, env = {}, repoRoot = tmp, argv = [] }) {
  const out = [];
  const err = [];
  const code = run({
    argv,
    env: { USERNAME: 'qwyxtaccount', ...env },
    repoRoot,
    homedir: () => join('C:', 'Users', 'unused'),
    listFiles: () => files,
    log: (s) => out.push(s),
    error: (s) => err.push(s),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('words: whole word, case-insensitive; no hit inside a longer word or identifier', () => {
  const words = ['Zorblax'];
  const hitLines = (text) => scanFiles([file('a.txt', text)], { words }).hits.map((h) => h.line);
  assert.deepEqual(hitLines('the Zorblax server'), [1]);
  assert.deepEqual(hitLines('line one\nZORBLAX.'), [2]);
  assert.deepEqual(hitLines('(zorblax)'), [1]);
  assert.deepEqual(hitLines('Zorblaxian'), []);
  assert.deepEqual(hitLines('preZorblax'), []);
  assert.deepEqual(hitLines('zorblax_state'), []);
  const [hit] = scanFiles([file('a.txt', 'Zorblax')], { words }).hits;
  assert.equal(hit.kind, 'word "Zorblax"');
});

test('patterns: case-insensitive literal substrings, special characters taken literally', () => {
  const patterns = ['Q:\\vault\\', 'host.invalid:9999'];
  const { hits } = scanFiles([
    file('a.txt', 'see q:\\VAULT\\x\nnothing here\nconnect HOST.INVALID:9999/api\nhostXinvalid:9999'),
  ], { patterns });
  assert.deepEqual(hits.map((h) => [h.line, h.kind]), [
    [1, 'pattern "Q:\\\\vault\\\\"'],
    [3, 'pattern "host.invalid:9999"'],
  ]);
});

test('exclude_paths: exact paths, simple globs and directories are skipped', () => {
  const excludePaths = ['lock.json', 'docs/*.md', '**/fixtures/**', 'vendor/'];
  assert.equal(isExcluded('lock.json', excludePaths), true);
  assert.equal(isExcluded('docs/spec.md', excludePaths), true);
  assert.equal(isExcluded('docs/deep/spec.md', excludePaths), false, '* stays within one folder');
  assert.equal(isExcluded('src/a/fixtures/x.txt', excludePaths), true);
  assert.equal(isExcluded('vendor/lib/y.js', excludePaths), true);
  assert.equal(isExcluded('src/lock.json', excludePaths), false, 'exact path is repo-relative');
  const files = [file('docs/spec.md', 'Zorblax'), file('src/app.js', 'Zorblax')];
  const { hits, scanned } = scanFiles(files, { words: ['Zorblax'], excludePaths });
  assert.deepEqual(hits.map((h) => h.path), ['src/app.js']);
  assert.equal(scanned, 1);
});

test('account name: hits in content and paths are reported as "<account name>", never the name', () => {
  const files = [
    file('src/ok.js', 'qwyxtaccountant is a longer word, not a hit'),
    file('src/bad.js', "const p = 'C:\\\\Users\\\\QwyxtAccount\\\\code';"),
    file('notes/qwyxtaccount/readme.txt', 'clean'),
  ];
  const { code, err } = runWith({ files, env: { PRIVATE_NAMES_FILE: join(tmp, 'absent.json') } });
  assert.equal(code, 1);
  assert.ok(err.includes(`src/bad.js:1: ${ACCOUNT_LABEL}`), err);
  assert.ok(err.includes(`notes/${ACCOUNT_LABEL}/readme.txt:path: ${ACCOUNT_LABEL}`), 'printed paths are redacted too');
  assert.doesNotMatch(err, /src\/ok\.js/);
  assert.doesNotMatch(err, /qwyxtaccount(?!ant)/i, 'the account name is never printed');
});

test('account name is derived from USERNAME, else USERPROFILE, else the home folder', () => {
  assert.equal(deriveAccountName({ USERNAME: 'zed' }, () => '/home/other'), 'zed');
  assert.equal(deriveAccountName({ USERPROFILE: 'C:\\Users\\Zed Q\\' }, () => '/home/other'), 'Zed Q');
  assert.equal(deriveAccountName({}, () => '/home/other'), 'other');
});

test('missing names file: account name only, with a one-line note, exit 0 when clean', () => {
  const files = [file('a.txt', 'Zorblax lives here')];
  const viaEnv = runWith({ files, env: { PRIVATE_NAMES_FILE: join(tmp, 'does-not-exist.json') } });
  assert.equal(viaEnv.code, 0);
  assert.match(viaEnv.out, /does not exist; checking the account name only/);
  const noFile = runWith({ files, repoRoot: mkdtempSync(join(tmp, 'empty-')) });
  assert.equal(noFile.code, 0);
  assert.match(noFile.out, new RegExp(`no \\${DEFAULT_NAMES_FILE}`));
});

test('names file: PRIVATE_NAMES_FILE wins; otherwise the repo-root default file is used', () => {
  const files = [file('a.txt', 'Zorblax\nQuuxon')];
  const envFile = writeTmp('names.json', JSON.stringify({ words: ['Quuxon'] }));
  const viaEnv = runWith({ files, env: { PRIVATE_NAMES_FILE: envFile } });
  assert.equal(viaEnv.code, 1);
  assert.match(viaEnv.err, /a\.txt:2: word "Quuxon"/);
  assert.doesNotMatch(viaEnv.err, /Zorblax/);

  const root = mkdtempSync(join(tmp, 'root-'));
  writeFileSync(join(root, DEFAULT_NAMES_FILE), JSON.stringify({ words: ['Zorblax'], exclude_paths: {} }));
  const viaDefault = runWith({ files, repoRoot: root });
  assert.equal(viaDefault.code, 1);
  assert.match(viaDefault.err, /a\.txt:1: word "Zorblax"/);
});

test('malformed names file: exit 2 with a clear message, never a silent pass', () => {
  const files = [file('a.txt', 'Zorblax')];
  const cases = [
    ['bad-json.json', '{ "words": ["Zorblax", }', /not valid JSON/],
    ['not-object.json', '["Zorblax"]', /must be a JSON object/],
    ['words-string.json', '{ "words": "Zorblax" }', /"words" must be an array of non-empty strings/],
    ['empty-pattern.json', '{ "patterns": [""] }', /"patterns" must be an array of non-empty strings/],
    ['unknown-key.json', '{ "wrods": ["Zorblax"] }', /unknown key\(s\) "wrods"/],
    ['exclude-array.json', '{ "exclude_paths": ["lock.json"] }', /"exclude_paths" must be an object mapping repo ids/],
    ['exclude-entry.json', '{ "exclude_paths": { "demo-repo": "lock.json" } }', /"exclude_paths" .* \(bad entry for repo "demo-repo"\)/],
    ['allow-array.json', '{ "allow_tokens": ["zorblax-tools"] }', /"allow_tokens" must be an object mapping repo ids/],
    ['allow-repo-array.json', '{ "allow_tokens": { "demo-repo": ["zorblax-tools"] } }', /"allow_tokens" .* \(bad entry for repo "demo-repo"\)/],
    ['allow-tokens-string.json', '{ "allow_tokens": { "demo-repo": { "src/a.js": "zorblax-tools" } } }', /"allow_tokens" .* \(bad entry for "demo-repo" path "src\/a\.js"\)/],
    ['allow-empty-token.json', '{ "allow_tokens": { "demo-repo": { "src/a.js": [""] } } }', /"allow_tokens" .* path "src\/a\.js"/],
  ];
  for (const [name, text, message] of cases) {
    const { code, err } = runWith({ files, env: { PRIVATE_NAMES_FILE: writeTmp(name, text) } });
    assert.equal(code, 2, name);
    assert.match(err, /^check-private-names: PRIVATE_NAMES_FILE: /, name);
    assert.match(err, message, name);
  }
  assert.throws(() => parseNamesConfig('nope'), NamesConfigError);
});

test('allow_tokens: a hit wholly inside an allowed token is ignored, in that one path only', () => {
  const allowTokens = { 'src/tools.js': ['zorblax-tools'] };
  const words = ['Zorblax'];
  const files = [
    file('src/tools.js', "import x from 'zorblax-tools';\nconst y = 'zorblax-tools'; // Zorblax again\nZorblax"),
    file('src/other.js', "import x from 'zorblax-tools';"),
  ];
  const { hits } = scanFiles(files, { words, allowTokens });
  assert.deepEqual(hits.map((h) => [h.path, h.line]), [
    ['src/tools.js', 2], // a bare Zorblax on the same line as the token still counts
    ['src/tools.js', 3], // elsewhere in the file still counts
    ['src/other.js', 1], // the token is allowed in src/tools.js only
  ]);
});

test('allow_tokens: tokens are exact (case-sensitive) and must cover the whole match', () => {
  const words = ['Zorblax'];
  const patterns = ['blax-tools-x'];
  const hitsFor = (text, tokens) =>
    scanFiles([file('src/a.js', text)], { words, patterns, allowTokens: { 'src/a.js': tokens } }).hits.map((h) => h.kind);
  assert.deepEqual(hitsFor('zorblax-tools', ['zorblax-tools']), []);
  assert.deepEqual(hitsFor('ZORBLAX-TOOLS', ['zorblax-tools']), ['word "Zorblax"'], 'token match is case-sensitive');
  assert.deepEqual(hitsFor('zorblax-tools-x', ['zorblax-tools']), ['pattern "blax-tools-x"'], 'a match running past the token counts');
  assert.deepEqual(hitsFor('a zorblax-tools b zorblax-tools', ['zorblax-tools']), [], 'every occurrence of the token is allowed');
});

test('names file: exclude_paths and allow_tokens apply only to the --repo id (default kanbantt-app)', () => {
  const files = [
    file('notes.md', 'Zorblax'),
    file('src/tools.js', "import x from 'zorblax-tools';"),
  ];
  const names = writeTmp('shared.json', JSON.stringify({
    words: ['Zorblax'],
    exclude_paths: { 'kanbantt-app': ['notes.md'], 'demo-repo': ['src/'] },
    allow_tokens: { 'kanbantt-app': { 'src/tools.js': ['zorblax-tools'] } },
  }));
  const env = { PRIVATE_NAMES_FILE: names };

  const byDefault = runWith({ files, env });
  assert.equal(byDefault.code, 0, byDefault.err);
  assert.match(byDefault.out, /clean \(1 tracked files at HEAD, repo kanbantt-app\)/);

  const demo = runWith({ files, env, argv: ['--repo', 'demo-repo'] });
  assert.equal(demo.code, 1);
  assert.match(demo.err, /^notes\.md:1: word "Zorblax"$/m);
  assert.doesNotMatch(demo.err, /src\/tools\.js/, 'demo-repo excludes src/');

  const other = runWith({ files, env, argv: ['--repo=unlisted-repo'] });
  assert.equal(other.code, 1);
  assert.match(other.err, /notes\.md:1: word "Zorblax"/);
  assert.match(other.err, /src\/tools\.js:1: word "Zorblax"/);
});

test('options: --repo without a value and unknown options exit 2', () => {
  const files = [file('a.txt', 'clean')];
  const env = { PRIVATE_NAMES_FILE: join(tmp, 'absent.json') };
  for (const argv of [['--repo'], ['--repo', '--index'], ['--repo='], ['--indx']]) {
    const { code, err } = runWith({ files, env, argv });
    assert.equal(code, 2, argv.join(' '));
    assert.match(err, /^check-private-names: /, argv.join(' '));
  }
});

test('binary files are scanned too and reported as "binary"', () => {
  const content = Buffer.concat([Buffer.from([0x89, 0x50, 0x00, 0x01]), Buffer.from('xxZorblaxyy Zorblax', 'latin1')]);
  const { hits } = scanFiles([{ path: 'img.png', content }], { words: ['Zorblax'] });
  assert.deepEqual(hits, [{ path: 'img.png', line: 'binary', kind: 'word "Zorblax"' }]);
});

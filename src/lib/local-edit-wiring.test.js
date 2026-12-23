/**
 * Local-edit wiring in App.jsx (KBT-TS1-S1, S2, S3). App.jsx is JSX and is not rendered
 * here. Its source is read as text, two ways:
 *  - static: every store write sits in a handler wrapped by localWrite, and the app keeps
 *    no local-edit flag of its own;
 *  - behavioural: the local write handlers, which hold no JSX, are cut out of the source
 *    and run against the real card store, counting what reaches the connection's
 *    notifyLocalEdited().
 *
 * Run:  node --test src/lib/local-edit-wiring.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import { createStore, orderBetween, compareCards } from './card-store.js';
import { trackLocalEdits } from './local-edit.js';

const APP = readFileSync(new URL('../App.jsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const LINES = APP.split('\n');

const HANDLERS = [
  'saveTask', 'deleteTask', 'quickAdd', 'moveTask', 'classifyTask',
  'createTag', 'addTag', 'renameTag', 'recolorTag', 'deleteTag',
  'addColumn', 'renameColumn', 'recolorColumn', 'reorderColumn', 'deleteColumn',
];
const STORE_READS = ['get', 'list', 'getSnapshot', 'snapshot', 'subscribe', 'isLoaded', 'orderBetween'];

/* ---------------- static ---------------- */

test('KBT-TS1-S2: every store write in App.jsx is inside a handler wrapped by localWrite', () => {
  const writers = new Map(); // handler name → wrapped?
  let current = null;
  const code = APP.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, '')).replace(/(^|\s)\/\/.*$/gm, '$1');
  code.split('\n').forEach((line, i) => {
    const decl = line.match(/^ {2}const (\w+) = (localWrite\()?/);
    if (decl) current = { name: decl[1], wrapped: !!decl[2] };
    else if (/^ {2}[^\s})\]]/.test(line)) current = null; // another statement
    for (const [, method] of line.matchAll(/(?<![\w-])store\b(?:\s*\??\.\s*(\w+))?/g)) {
      if (STORE_READS.includes(method)) continue;
      if (/^import \{ store, .* from '\.\/lib\/store-instance\.js';$/.test(line)) continue;
      assert.ok(method, `App.jsx:${i + 1} uses the store other than by calling a method on it`);
      assert.ok(current, `App.jsx:${i + 1} calls store.${method} outside a named handler`);
      writers.set(current.name, current.wrapped);
    }
  });
  const unwrapped = [...writers].filter(([, wrapped]) => !wrapped).map(([name]) => name);
  assert.deepEqual(unwrapped, [], 'store writes that do not report the edit');
  assert.deepEqual([...writers.keys()].sort(), [...HANDLERS].sort(), 'the handlers this file covers');
});

test('KBT-TS1-S2: only App.jsx and the Drive sync wiring use the app\'s card store', () => {
  const src = new URL('../', import.meta.url);
  const users = readdirSync(src, { recursive: true })
    .map((f) => String(f).replaceAll('\\', '/'))
    .filter((f) => /\.jsx?$/.test(f) && !f.endsWith('.test.js'))
    .filter((f) => /from '[^']*store-instance\.js'/.test(readFileSync(new URL(f, src), 'utf8')));
  assert.deepEqual(users.sort(), ['App.jsx', 'lib/sync-instance.js']);
});

test('KBT-TS1-S1: App.jsx keeps no local-edit flag of its own; the connection decides about an automatic switch', () => {
  assert.equal(APP.includes('localEditedRef'), false, 'no flag in App.jsx');
  assert.ok(/if \(st\.serverReachable\) conn\.switchToMcp\(\{ automatic: true \}\)/.test(APP), 'asks for the automatic switch on every reachable server');
});

/* ---------------- behavioural ---------------- */

/** The source of one declaration, up to the line that closes it at its own indentation. */
function declaration(name) {
  const start = LINES.findIndex((l) => new RegExp(`^ *(?:const|function) ${name}\\b`).test(l));
  assert.ok(start >= 0, `App.jsx declares ${name}`);
  if (/;\s*(\/\/.*)?$/.test(LINES[start])) return LINES[start];
  const indent = LINES[start].match(/^ */)[0];
  const end = LINES.findIndex((l, i) => i > start && l.startsWith(indent) && /^[})\]]/.test(l.slice(indent.length)));
  return LINES.slice(start, end + 1).join('\n');
}

// What the handlers use, then the handlers.
const PARTS = [
  'COLUMN_ACCENTS', 'TAG_PALETTE', 'TAG_COLOR_CYCLE', 'EDITABLE_FIELDS',
  'iso', 'addDays', 'uid', 'diffPatch', 'liveColumnCards',
  'localWrite', 'lastOrderOf', 'computeDropOrder', 'withConflict',
  ...HANDLERS,
].map(declaration).join('\n');

/** The handlers of one render on a Local board, on a fresh store. */
function render({ isNew = false } = {}) {
  const data = new Map();
  const store = createStore({ storage: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) } });
  store.load();
  store.tagCreate({ id: 'tag-a', name: 'a', color: 'blue' });
  const card = store.create({ title: 'T', column_id: 'todo', tags: [], checklist: [], effort: 'low', impact: 'low' });
  const seen = { reports: 0, notices: [] };
  const { columns, tags } = store.getSnapshot();
  const scope = {
    store, columns, tags, isNew, orderBetween, compareCards, trackLocalEdits,
    getSnapshot: store.getSnapshot,
    mcpActive: false, mcpWritable: false,
    spineConnRef: { current: { notifyLocalEdited: () => { seen.reports += 1; } } },
    surface: (msg) => seen.notices.push(msg),
    setEditing: () => {},
  };
  const run = new Function(...Object.keys(scope), `${PARTS}\nreturn { ${HANDLERS.join(', ')} };`);
  return { store, card, columns, tags, seen, app: run(...Object.values(scope)), task: { ...card, status: card.column_id } };
}

const CHANGES = {
  saveTask: ({ app, task }) => app.saveTask({ ...task, title: 'New' }),
  deleteTask: ({ app, card }) => app.deleteTask(card.id),
  quickAdd: ({ app }) => app.quickAdd('todo', 'Quick'),
  moveTask: ({ app, card }) => app.moveTask(card.id, { type: 'col', id: 'done' }),
  classifyTask: ({ app, card }) => app.classifyTask(card.id, { effort: 'high', impact: 'high' }),
  createTag: ({ app }) => app.createTag({ id: 'tag-x', name: 'x', color: 'blue' }),
  addTag: ({ app }) => app.addTag('new'),
  renameTag: ({ app, tags }) => app.renameTag(tags[0].id, 'renamed'),
  recolorTag: ({ app, tags }) => app.recolorTag(tags[0].id, 'pink'),
  deleteTag: ({ app, tags }) => app.deleteTag(tags[0].id),
  addColumn: ({ app }) => app.addColumn('New'),
  renameColumn: ({ app, columns }) => app.renameColumn(columns[0].id, 'Renamed'),
  recolorColumn: ({ app, columns }) => app.recolorColumn(columns[0].id, 'coral'),
  reorderColumn: ({ app, columns }) => app.reorderColumn(columns[0].id, 1),
  deleteColumn: ({ app, columns }) => app.deleteColumn(columns[0].id),
};
for (const name of HANDLERS) {
  test(`KBT-TS1-S2: ${name} reports its edit`, () => {
    const ctx = render();
    const before = JSON.stringify(ctx.store.snapshot());
    CHANGES[name](ctx);
    assert.notEqual(JSON.stringify(ctx.store.snapshot()), before, 'the store changed');
    assert.equal(ctx.seen.reports, 1, 'edits reported');
  });
}
test('KBT-TS1-S2: saveTask reports a newly created card', () => {
  const { app, task, store, seen } = render({ isNew: true });
  app.saveTask({ ...task, id: 'new', title: 'Second' });
  assert.equal(store.list().cards.length, 2);
  assert.equal(seen.reports, 1);
});

const removed = (ctx) => { ctx.store.delete(ctx.card.id, { force: true }); return ctx; };
const NO_CHANGE = {
  'saveTask with an empty title': ({ app, task }) => app.saveTask({ ...task, title: '  ' }),
  'saveTask without changes': ({ app, task }) => app.saveTask(task),
  'saveTask on a missing card': ({ app, task }) => app.saveTask({ ...task, id: 'missing' }),
  'saveTask on a deleted card': (ctx) => removed(ctx).app.saveTask({ ...ctx.task, title: 'New' }),
  'deleteTask on a missing card': ({ app }) => app.deleteTask('missing'),
  'deleteTask on a deleted card': (ctx) => removed(ctx).app.deleteTask(ctx.card.id),
  'moveTask on a deleted card': (ctx) => removed(ctx).app.moveTask(ctx.card.id, { type: 'col', id: 'done' }),
  'moveTask onto a missing card': ({ app, card }) => app.moveTask(card.id, { type: 'card', id: 'missing' }),
  'classifyTask on a missing card': ({ app }) => app.classifyTask('missing', { effort: 'high' }),
  'recolorColumn to the same colour': ({ app, columns }) => app.recolorColumn(columns[0].id, columns[0].accentKey),
  'renameTag to the same name': ({ app, tags }) => app.renameTag(tags[0].id, tags[0].name),
  'reorderColumn past the edge': ({ app, columns }) => app.reorderColumn(columns[0].id, -1),
  'addColumn with an empty name': ({ app }) => app.addColumn('  '),
  'addTag with an empty name': ({ app }) => app.addTag('  '),
};
for (const [label, act] of Object.entries(NO_CHANGE)) {
  test(`KBT-TS1-S3: ${label} reports no edit`, () => {
    const ctx = render();
    act(ctx);
    assert.equal(ctx.seen.reports, 0, 'edits reported');
  });
}

/** Classify a card: the edits reported, the patches written and the card before and after. */
function classify({ app, store, seen }, card, update) {
  const patches = [];
  const write = store.update;
  store.update = (id, patch, opts) => { patches.push(patch); return write(id, patch, opts); };
  const before = store.get(card.id);
  app.classifyTask(card.id, update);
  return { reports: seen.reports, patches, before, after: store.get(card.id) };
}
const UNCHANGED = {
  'classifyTask with the same effort and impact': [{ effort: 'low', impact: 'low' }, { effort: 'low', impact: 'low' }],
  'classifyTask to null and null on a card with neither value set': [{}, { effort: null, impact: null }],
};
for (const [label, [values, update]] of Object.entries(UNCHANGED)) {
  test(`KBT-TS2-S2: ${label} reports no edit and keeps the version`, () => {
    const ctx = render();
    const card = ctx.store.create({ title: 'U', column_id: 'todo', ...values });
    const { reports, patches, before, after } = classify(ctx, card, update);
    assert.deepEqual({ reports, writes: patches.length, version: after.version }, { reports: 0, writes: 0, version: before.version });
  });
}
test('KBT-TS2-S2: classifyTask that changes only one of effort and impact writes that one and reports the edit', () => {
  for (const [update, changed] of [[{ effort: 'high', impact: 'low' }, { effort: 'high' }], [{ effort: 'low', impact: 'high' }, { impact: 'high' }]]) {
    const ctx = render();
    const { reports, patches, before, after } = classify(ctx, ctx.card, update);
    assert.deepEqual({ effort: after.effort, impact: after.impact }, update, 'the card has the new values');
    assert.equal(after.version, before.version + 1, 'one write');
    assert.equal(reports, 1, 'edits reported');
    assert.deepEqual(patches, [changed], 'only the changed value is written');
  }
});

test('KBT-TS1-S3: saveTask whose content is saved and whose move then throws reports the edit', () => {
  const { app, task, store, card, seen } = render();
  store.move = () => { throw new Error('move failed'); };
  const error = console.error;
  console.error = () => {}; // withConflict logs it
  try { app.saveTask({ ...task, title: 'New', status: 'done' }); } finally { console.error = error; }
  assert.equal(store.get(card.id).title, 'New', 'the first part stands');
  assert.equal(store.get(card.id).column_id, 'todo');
  assert.deepEqual(seen.notices, ['Something went wrong']);
  assert.equal(seen.reports, 1);
});

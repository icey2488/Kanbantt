/**
 * An open card never loses its text (KBT-TS2-S3), on the shipped save path: the real App.jsx
 * (transformed by the repo's own Vite) with the real card store and the real connection
 * controller. Two things are stand-ins: the MCP server, and the DOM. The DOM one only keeps
 * the node tree React builds; "press" and "type" call the handler React attached to the
 * element. So layout, focus, real browser events and what is painted on top are not covered.
 *
 * Run:  node --test src/lib/open-card-app.test.js
 */
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { transformWithOxc } from 'vite';

/* ---------------- stand-in DOM ---------------- */

class FakeNode {
  constructor(nodeType, nodeName, ownerDocument) {
    Object.assign(this, { nodeType, nodeName, tagName: nodeName, ownerDocument, childNodes: [], parentNode: null, attributes: {}, data: '' });
    this.namespaceURI = 'http://www.w3.org/1999/xhtml';
    this.style = { setProperty() {} };
  }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes.at(-1) || null; }
  get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] || null; }
  get options() { return all(this, (n) => n.nodeName === 'OPTION'); }
  get nodeValue() { return this.data; }
  set nodeValue(v) { this.data = v; }
  get textContent() { return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { this.childNodes = []; if (v !== '') this.appendChild(this.ownerDocument.createTextNode(v)); }
  insertBefore(node, ref) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) { this.childNodes.splice(this.childNodes.indexOf(node), 1); node.parentNode = null; return node; }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  removeAttribute(k) { delete this.attributes[k]; }
  getAttribute(k) { return this.attributes[k] ?? null; }
  hasAttribute(k) { return k in this.attributes; }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
}
function all(root, match, out = []) {
  for (const n of root.childNodes) { if (match(n)) out.push(n); all(n, match, out); }
  return out;
}
const document = new FakeNode(9, '#document', null);
Object.assign(document, {
  createElement: (name) => new FakeNode(1, name.toUpperCase(), document),
  createElementNS: (ns, name) => Object.assign(new FakeNode(1, name, document), { namespaceURI: ns }),
  createTextNode: (text) => Object.assign(new FakeNode(3, '#text', document), { data: String(text) }),
  getElementById: () => null,
});
document.documentElement = document.appendChild(document.createElement('html'));
document.head = document.documentElement.appendChild(document.createElement('head'));
document.body = document.documentElement.appendChild(document.createElement('body'));
document.activeElement = document.body;

const data = new Map();
let storageFull = false;
let narrowScreen = false; // a phone: cards are moved with a long press
const localStorage = {
  getItem: (k) => data.get(k) ?? null,
  setItem: (k, v) => { if (storageFull && k === 'kanbantt_data_v1') throw new Error('storage is full'); data.set(k, String(v)); },
  removeItem: (k) => data.delete(k),
};
document.defaultView = {
  document, localStorage, HTMLIFrameElement: class {}, event: undefined,
  location: { origin: 'http://board.test', protocol: 'http:', search: '', hash: '', pathname: '/' },
  history: { replaceState() {} },
  matchMedia: (query) => ({ matches: narrowScreen && query.startsWith('(max-width'), addEventListener() {}, removeEventListener() {} }),
  addEventListener() {}, removeEventListener() {},
};
Object.assign(globalThis, {
  window: document.defaultView, document, localStorage, sessionStorage: localStorage,
  IS_REACT_ACT_ENVIRONMENT: true, __APP_VERSION__: 'test', __GIT_COMMIT__: 'test',
});

/* ---------------- loading App.jsx ---------------- */

let React; let createRoot; let App; let store;
before(async () => {
  const file = new URL('../App.jsx', import.meta.url);
  const source = readFileSync(file, 'utf8').replaceAll('import.meta.env.', "({ VITE_GOOGLE_CLIENT_ID: 'test' }).");
  const { code } = await transformWithOxc(source, 'App.jsx', { jsx: { runtime: 'automatic' } });
  // App.jsx gets the real controller, built with the stand-in server's provider.
  const connection = `import { createMcpConnection } from './mcp-connection.js';
    export { reconcileSpineModel } from './mcp-connection.js';
    export const createMcpConnectionFromConfig = (o) => globalThis.connectToTestServer(createMcpConnection, o);`;
  registerHooks({
    resolve: (specifier, context, next) => (specifier === './lib/mcp-connection.js'
      ? { url: new URL('./mcp-connection.js?app', import.meta.url).href, shortCircuit: true } : next(specifier, context)),
    load: (url, context, next) => {
      if (url === file.href) return { format: 'module', source: code, shortCircuit: true };
      if (url.endsWith('mcp-connection.js?app')) return { format: 'module', source: connection, shortCircuit: true };
      return next(url, context);
    },
  });
  await import('./mcp-connection.js'); // loaded now, so App.jsx's own import() of it is quick
  React = (await import('react')).default;
  ({ createRoot } = await import('react-dom/client'));
  ({ store } = await import('./store-instance.js'));
  ({ default: App } = await import('../App.jsx'));
});

/* ---------------- stand-in server ---------------- */

const LIVE_COLUMNS = [{ id: 'created', name: 'Created', order: 'a' }, { id: 'delivered', name: 'Delivered', order: 'b' }];
const liveCard = (id, title, more) => ({ id, title, description: 'live notes', column_id: 'created', order: id, version: 1, tags: [], tier: null, ...more });
const deferred = () => { let release; const promise = new Promise((r) => { release = r; }); return { promise, release }; };
const failure = (code, message, meta) => Object.assign(new Error(message), { code, meta });

function testServer({ canWrite = true, up = true, caps = {} } = {}) {
  const s = {
    cards: new Map([['L1', liveCard('L1', 'Live one')], ['L2', liveCard('L2', 'Live two')]]),
    writes: [], down: up ? null : 'unreachable', gate: null, hold: null, failWrite: null, edits: 0,
    polls: 0, refuseArchive: true,
    boardKeys: {}, // more keys of the board_get answer
    holdAnswer: null, holdPoll: null, // `hold` is before the write, `holdAnswer` after it
  };
  const guarded = (hooks, fn) => async (...args) => {
    if (s.down) { const e = failure(s.down, `server ${s.down}`); hooks.onFatal?.(e); throw e; }
    return fn(...args);
  };
  const write = (hooks, op, apply) => guarded(hooks, async (id, { expected_version, ...patch } = {}) => {
    s.writes.push({ op, id, patch, expected_version });
    await s.hold?.promise;
    if (s.failWrite) throw s.failWrite;
    const cur = s.cards.get(id);
    if (!cur) throw failure('not_found', 'no such card');
    if (cur.version !== expected_version) throw failure('conflict', 'version conflict', { current: { ...cur } });
    const out = apply(cur, patch);
    await s.holdAnswer?.promise;
    return out;
  });
  const change = (cur, patch) => {
    const next = { ...cur, ...patch, version: cur.version + 1 };
    s.cards.set(cur.id, next);
    return { ...next };
  };
  s.makeProvider = (hooks) => ({
    connect: async () => {
      await s.gate?.promise;
      if (s.down) throw failure(s.down, `server ${s.down}`);
      return { server: { name: 'Test server' }, capabilities: { canWrite, ...caps } };
    },
    disconnect() {},
    getBoard: guarded(hooks, async () => { s.polls += 1; await s.holdPoll?.promise; return { board: { columns: LIVE_COLUMNS, tags: ['live-tag'] }, ...s.boardKeys }; }),
    list: guarded(hooks, ({ includeArchived } = {}) => ({
      cards: [...s.cards.values()].filter((c) => includeArchived || !c.archived_at).map((c) => ({ ...c })),
    })),
    cardUpdate: write(hooks, 'update', change),
    cardMove: (id, column_id, more) => write(hooks, 'move', change)(id, { column_id, ...more }),
    cardDelete: write(hooks, 'delete', (cur) => { s.cards.delete(cur.id); return { ok: true }; }),
    cardArchive: async (id, expected_version) => {
      if (s.refuseArchive) throw failure('escalation_unresolved', 'unresolved escalation');
      return write(hooks, 'archive', (cur) => change(cur, { archived_at: '2026-01-02' }))(id, { expected_version });
    },
    cardUnarchive: (id, expected_version) => write(hooks, 'unarchive', (cur) => change(cur, { archived_at: null }))(id, { expected_version }),
    cardRetier: (id, tier, expected_version, reason) => write(hooks, 'retier', (cur) => change(cur, { tier }))(id, { tier, reason, expected_version }),
    escalationResolve: guarded(hooks, async (id, patch) => {
      s.writes.push({ op: 'resolve', id, patch });
      await s.hold?.promise;
      if (s.failWrite) throw s.failWrite;
      for (const c of s.cards.values()) if (c.badge?.id === id) c.badge = null;
      return {};
    }),
  });
  return s;
}

/* ---------------- the mounted app ---------------- */

let mounted = null;
const propsOf = (el) => el[Object.keys(el).find((k) => k.startsWith('__reactProps$'))] || {};
const plain = (el) => el.textContent.trim();
const settle = () => React.act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => { setTimeout(r, 0); }); });

const SERVER_URL = 'http://server.test/mcp';
const OTHER_URL = 'http://other.test/mcp';

/** The app (in StrictMode, as main.jsx mounts it) with local cards `local`; with a `server`,
 *  also connecting to it. `other` is a second server, reached through Settings. */
async function mount({ local = ['Local one'], server = null, other = null, config = {} } = {}) {
  data.clear();
  storageFull = false;
  store.load();
  store.tagCreate({ id: 'tag-local', name: 'local-tag', color: 'blue' });
  for (const title of local) store.create({ title, description: '', column_id: 'todo', priority: 'med', tags: [], checklist: [], startDate: '2026-01-01', dueDate: '2099-01-01' });
  if (server) localStorage.setItem('kanbantt_config', JSON.stringify({ ...config, mcp: { url: SERVER_URL } }));
  const timers = new Set();
  let conn = null;
  let connections = 0;
  globalThis.connectToTestServer = (createMcpConnection, o) => {
    connections += 1;
    const target = o.config.mcp.url === OTHER_URL ? other : server;
    conn = createMcpConnection({
      ...o, makeProvider: target.makeProvider,
      schedule: (fn, ms) => { const t = { fn, ms }; timers.add(t); return t; },
      cancel: (t) => timers.delete(t),
    });
    const notify = conn.notifyLocalEdited;
    conn.notifyLocalEdited = () => { target.edits += 1; notify(); };
    return conn;
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  mounted = async () => { await React.act(async () => root.unmount()); document.body.removeChild(container); };
  await React.act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(App))));
  await settle();

  /** The open card's frame (its backdrop), or null. */
  const modal = () => {
    const head = all(container, (n) => n.nodeName === 'DIV' && /^(New|Edit|View) task$/.test(plain(n)))[0];
    let el = head;
    while (el && el.style.position !== 'fixed') el = el.parentNode;
    return el || null;
  };
  const reachable = (el) => {
    for (let n = el; n; n = n.parentNode) assert.ok(!propsOf(n).disabled, `"${plain(el) || el.nodeName}" is disabled`);
    return el;
  };
  const button = (name, within = modal()) => all(within, (n) => n.nodeName === 'BUTTON' && plain(n) === name)[0];
  const field = (label) => {
    const l = all(modal(), (n) => n.nodeName === 'LABEL' && plain(n).startsWith(label))[0];
    assert.ok(l, `the open card has a field "${label}"`);
    for (let n = l.parentNode; n; n = n.parentNode) {
      const found = all(n, (e) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.nodeName))[0];
      if (found) return found;
    }
    return null;
  };
  const click = async (el) => {
    await React.act(async () => { propsOf(reachable(el)).onClick({ target: el, stopPropagation() {}, preventDefault() {} }); });
    await settle();
  };
  /** An input by its placeholder, in the open card unless `within` says otherwise. */
  const box = (placeholder, within = modal()) => all(within, (n) => propsOf(n).placeholder === placeholder)[0];
  const typeInto = (el, value) => React.act(async () => { propsOf(reachable(el)).onChange({ target: { value } }); });
  return {
    server, modal, button, field, click, box, typeInto, conn: () => conn, connections: () => connections,
    /** Point the app at a server in Settings, as a user does; Settings is closed again. */
    async connectTo(url, token = '') {
      await click(all(container, (n) => propsOf(n).title === 'Settings')[0]);
      await click(button('Connection', container));
      await typeInto(box('http://localhost:8848/mcp', container), url);
      await typeInto(box('optional — Bearer token', container), token);
      await click(button('Save & reconnect', container) || button('Connect', container));
      await settle();
      const tab = button('Connection', container);
      let frame = tab;
      while (frame.style.position !== 'fixed') frame = frame.parentNode;
      await click(frame); // its backdrop
    },
    /** Call the button's handler even if it is disabled: what a click that slips through does. */
    async force(name) {
      const el = button(name);
      await React.act(async () => { propsOf(el).onClick({ target: el, stopPropagation() {}, preventDefault() {} }); });
      await settle();
    },
    shows: (text) => container.textContent.includes(text),
    /** The open card's title text; null when no card is open. */
    title: () => (modal() ? propsOf(field('Title')).value : null),
    /** The message inside the open card: "role: text", or null. */
    message: () => {
      const el = modal() && all(modal(), (n) => ['status', 'alert'].includes(propsOf(n).role))[0];
      return el ? `${propsOf(el).role}: ${plain(el)}` : null;
    },
    /** The app's notice, outside the card. */
    notice: () => all(container, (n) => n.style.position === 'fixed' && !modal()?.contains(n)).map(plain).join(' | '),
    async open(title) {
      const el = all(container, (n) => n.nodeType === 1 && plain(n) === title && !modal()?.contains(n)).at(-1);
      assert.ok(el, `the board shows "${title}"`);
      let n = el;
      while (!propsOf(n).onClick) n = n.parentNode;
      await click(n);
    },
    openNew: () => click(all(container, (n) => propsOf(n)['aria-label'] === 'New task')[0]),
    async type(label, value) {
      const el = reachable(field(label));
      await React.act(async () => { propsOf(el).onChange({ target: { value } }); });
    },
    async press(name, within) {
      const el = button(name, within);
      assert.ok(el, `there is a button "${name}"`);
      await click(el);
    },
    /** Fire the pending poll or reconnect timer (not the 3 s call timeouts). */
    async tick() {
      const due = [...timers].filter((t) => t.ms > 3000);
      await React.act(async () => { for (const t of due) { timers.delete(t); t.fn(); } });
      await settle();
    },
  };
}
afterEach(async () => { await mounted?.(); mounted = null; narrowScreen = false; });

const quietly = async (fn) => {
  const { error, warn } = console;
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { Object.assign(console, { error, warn }); }
};
const localCards = () => store.list().cards;
const persisted = () => JSON.parse(localStorage.getItem('kanbantt_data_v1')).cards.filter((c) => !c.deleted_at);

/** On Local while the first connect is still pending; goLive() lets it finish. */
async function mountThenSwitch(options = {}) {
  const server = testServer(options);
  server.gate = deferred();
  const app = await mount({ server });
  const goLive = async () => {
    server.gate.release();
    await settle();
    assert.ok(app.shows('Live one'), 'the live board is shown now');
  };
  return { app, server, goLive };
}
async function mountLive(options) {
  const server = testServer(options);
  const app = await mount({ server });
  assert.ok(app.shows('Live one'), 'the live board is shown');
  return { app, server };
}
/** Three failed polls in a row: the live board stays, reconnecting. */
async function dropConnection(app) {
  app.server.down = 'unreachable';
  await quietly(async () => { for (let i = 0; i < 3; i += 1) await app.tick(); });
  assert.ok(app.conn().isReconnecting() && app.shows('Connection lost'), 'reconnecting');
}
/** A rejected credential: the app falls back to the Local board. */
async function fallBackToLocal(app) {
  app.server.down = 'auth';
  await quietly(() => app.tick());
  assert.equal(app.conn().getState().provider, 'local', 'fell back to Local');
}

/** The card is open and shows `text`; a failure also says what the app did instead. */
function stillOpen(app, text) {
  assert.equal(app.title(), text, `the card is still open with its text (the app's notice: "${app.notice()}")`);
}

const SAVED_LOCAL ='status: Saved to the local board. This card is not on the live board.';
const OFFLINE = 'alert: There is no live connection. Nothing was saved. Your text is still here.';
const LOCAL_FAILED = 'alert: The local board could not save all of this card. Your text is still here. Try Save again.';

/* ---------------- rule 2: a card opened on Local stays a Local card ---------------- */

test('KBT-TS2-S3: switch to live mid-edit, press Save, and the text is still there', async () => {
  const { app, server, goLive } = await mountThenSwitch();
  await app.open('Local one');
  await app.type('Title', 'My long text');
  await goLive();
  const edits = server.edits;
  await app.press('Save');
  stillOpen(app, 'My long text');
  assert.equal(app.message(), SAVED_LOCAL);
  assert.deepEqual(persisted().map((c) => c.title), ['My long text'], 'saved to the local board');
  assert.deepEqual(server.writes, [], 'nothing was sent to the live board');
  assert.equal(server.edits, edits + 1, 'reported as one local edit');
  await app.press('Save');
  assert.equal(server.edits, edits + 1, 'a save that changes nothing is no local edit');
  await app.press('Cancel');
  assert.equal(app.title(), null, 'the user closes it');
});

test('KBT-TS2-S3: a new local card saved twice after the switch is one card with the latest text', async () => {
  const { app, server, goLive } = await mountThenSwitch();
  await app.openNew();
  await app.type('Title', 'New card');
  await goLive();
  await app.press('Save');
  stillOpen(app, 'New card');
  assert.equal(app.message(), SAVED_LOCAL);
  await app.type('Title', 'New card, second text');
  assert.equal(app.message(), `${SAVED_LOCAL} What you typed since then is not saved.`);
  await app.press('Save');
  assert.equal(app.title(), 'New card, second text');
  assert.equal(app.message(), SAVED_LOCAL);
  assert.deepEqual(persisted().map((c) => c.title).sort(), ['Local one', 'New card, second text']);
  assert.deepEqual(server.writes, []);
});

for (const canWrite of [true, false]) {
  test(`KBT-TS2-S3: an open Local card keeps the Local columns and tags and can be saved while the live board is ${canWrite ? 'writable' : 'read-only'}`, async () => {
    const { app, server, goLive } = await mountThenSwitch({ canWrite, caps: { canArchive: true } });
    await app.open('Local one');
    await goLive();
    assert.deepEqual(app.field('Status').options.map(plain), ['Backlog', 'To Do', 'In Progress', 'Done']);
    assert.ok(app.modal().textContent.includes('local-tag') && !app.modal().textContent.includes('live-tag'), 'the Local tags');
    assert.equal(app.button('Archive'), undefined, 'no live-only action on a Local card');
    await app.type('Title', 'Edited');
    await app.type('Status', 'done');
    await app.press('Save');
    stillOpen(app, 'Edited');
    assert.equal(app.message(), SAVED_LOCAL);
    assert.deepEqual(persisted().map((c) => [c.title, c.column_id]), [['Edited', 'done']]);
    assert.deepEqual(server.writes, []);
  });
}

test('KBT-TS2-S3: a new tag made inside a Local card goes to the Local board after the switch', async () => {
  const { app, goLive } = await mountThenSwitch();
  await app.open('Local one');
  await goLive();
  await app.press('new');
  const input = all(app.modal(), (n) => propsOf(n).placeholder === 'tag name')[0];
  await React.act(async () => { propsOf(input).onChange({ target: { value: 'fresh' } }); });
  await React.act(async () => { propsOf(all(app.modal(), (n) => propsOf(n).placeholder === 'tag name')[0]).onKeyDown({ key: 'Enter' }); });
  const tag = store.snapshot().tags.find((t) => t.name === 'fresh');
  assert.ok(tag, 'the tag is on the Local board');
  await app.press('Save');
  assert.deepEqual(persisted()[0].tags, [tag.id]);
});

test('KBT-TS2-S3: a Local card deleted while the live board is shown is deleted from the Local board, and the app says so', async () => {
  const { app, server, goLive } = await mountThenSwitch();
  await app.open('Local one');
  await goLive();
  await app.press('Delete');
  assert.deepEqual(persisted(), [], 'deleted from the Local board');
  assert.equal(app.title(), null, 'the card closes');
  assert.equal(app.notice(), 'Deleted from the local board.');
  assert.deepEqual(server.writes, []);
});

test('KBT-TS2-S3: a delete on the Local board that fails keeps the card open', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  storageFull = true;
  await quietly(() => app.press('Delete'));
  stillOpen(app, 'Typed');
  assert.equal(app.message(), 'alert: The local board could not delete this card. Your text is still here.');
});

/* ---------------- rule 1: a failed save never closes the card ---------------- */

test('KBT-TS2-S3: a Local save whose store call throws keeps the card open, and the next Save really saves', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  storageFull = true;
  await quietly(() => app.press('Save'));
  stillOpen(app, 'Typed');
  assert.equal(app.message(), LOCAL_FAILED);
  assert.equal(persisted()[0].title, 'Local one');
  storageFull = false;
  await app.press('Save');
  assert.equal(app.title(), null, 'closed by the successful save');
  assert.equal(persisted()[0].title, 'Typed');
});

test('KBT-TS2-S3: a Local save whose second part throws keeps the card open, and the next Save finishes it', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  await app.type('Status', 'done');
  const move = store.move;
  store.move = () => { throw new Error('move failed'); };
  try { await quietly(() => app.press('Save')); } finally { store.move = move; }
  stillOpen(app, 'Typed');
  assert.equal(app.message(), LOCAL_FAILED);
  assert.deepEqual(persisted().map((c) => [c.title, c.column_id]), [['Typed', 'todo']], 'the first part stands');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual(persisted().map((c) => [c.title, c.column_id]), [['Typed', 'done']]);
});

test('KBT-TS2-S3: a new Local card whose first save throws is saved once by the next Save, with the latest text', async () => {
  const app = await mount({ local: [] });
  await app.openNew();
  await app.type('Title', 'First');
  storageFull = true;
  // An error that escapes the handler is not the point here: the card then has no message.
  await quietly(() => app.press('Save').catch(() => {}));
  stillOpen(app, 'First');
  assert.equal(app.message(), LOCAL_FAILED);
  await app.type('Title', 'Second');
  await app.type('Effort', 'high');
  storageFull = false;
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual(persisted().map((c) => [c.title, c.effort]), [['Second', 'high']]);
});

test('KBT-TS2-S3: a Local card deleted elsewhere keeps its text when it is saved', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  await React.act(async () => { store.delete(localCards()[0].id, { force: true }); });
  await app.press('Save');
  stillOpen(app, 'Typed');
  assert.equal(app.message(), 'alert: This card is no longer on the local board. Nothing was saved. Your text is still here.');
});

test('KBT-TS2-S3: a live save that gets no answer keeps the card open with its text', async () => {
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  server.failWrite = failure('timeout', 'network error');
  await app.press('Save');
  stillOpen(app, 'Typed');
  assert.equal(app.message(), 'alert: The live board did not confirm this save (network error). Your text is still here.');
  server.failWrite = null;
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.equal(server.cards.get('L1').title, 'Typed');
});

test('KBT-TS2-S3: a live save that loses the whole connection keeps the card open and writes nothing locally', async () => {
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  const before = localStorage.getItem('kanbantt_data_v1');
  server.down = 'unreachable';
  await quietly(() => app.press('Save'));
  assert.equal(app.conn().getState().provider, 'local', 'the app fell back to Local');
  stillOpen(app, 'Typed');
  assert.equal(app.message(), 'alert: The live board did not confirm this save (server unreachable). Your text is still here.');
  assert.equal(localStorage.getItem('kanbantt_data_v1'), before);
});

test('KBT-TS2-S3: a live conflict keeps the text; the board takes the server\'s card and a second Save uses its version', async () => {
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  server.cards.set('L1', liveCard('L1', 'Changed elsewhere', { version: 7 }));
  await app.press('Save');
  stillOpen(app, 'Typed');
  assert.equal(app.message(), 'alert: This card changed on the live board while it was open. Nothing was saved. Your text is still here; Save again to write it over the newer card.');
  assert.ok(app.shows('Changed elsewhere'), 'the board adopted the server\'s card');
  await app.press('Save');
  assert.equal(server.writes.at(-1).expected_version, 7);
  assert.equal(app.title(), null);
  assert.equal(server.cards.get('L1').title, 'Typed');
});

test('KBT-TS2-S3: saving a live card that is gone says so and keeps the text', async () => {
  const GONE = 'alert: This card is no longer on the live board. Nothing was saved. Your text is still here.';
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  server.cards.delete('L1');
  await app.press('Save'); // the server answers not_found
  stillOpen(app, 'Typed');
  assert.equal(app.message(), GONE);
  await app.press('Save'); // the board no longer has it either
  stillOpen(app, 'Typed');
  assert.equal(app.message(), GONE);
  assert.equal(server.writes.length, 1);
});

test('KBT-TS2-S3: a card without a title is not saved, and the card says so', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', '  ');
  await app.press('Save');
  assert.equal(app.title(), '  ');
  assert.equal(app.message(), 'alert: A card needs a title. Nothing was saved. Your text is still here.');
});

test('KBT-TS2-S3: deleting a live card keeps its confirm step, and a failed delete keeps the card open', async () => {
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  server.failWrite = failure('timeout', 'network error');
  await app.press('Delete');
  assert.deepEqual(server.writes, [], 'the first press only asks');
  await app.press('Delete');
  stillOpen(app, 'Typed');
  assert.equal(app.message(), 'alert: The live board did not confirm this delete (network error). Your text is still here.');
  server.failWrite = null;
  await app.press('Delete');
  await app.press('Delete');
  assert.equal(app.title(), null, 'a successful delete closes the card');
  assert.equal(server.cards.has('L1'), false);
});

/* ---------------- a live save that is still pending ---------------- */

/** A live card with a save in flight. */
async function pendingSave() {
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Sent');
  server.hold = deferred();
  await app.press('Save');
  stillOpen(app, 'Sent'); // until the server has answered
  const answer = async () => { server.hold.release(); server.hold = null; await settle(); };
  return { app, server, answer };
}

test('KBT-TS2-S3: while a live save runs, Save cannot be pressed twice', async () => {
  const { app, server, answer } = await pendingSave();
  const saving = app.button('Saving…');
  assert.ok(saving && propsOf(saving).disabled, 'Save is disabled');
  await React.act(async () => { propsOf(saving).onClick({ stopPropagation() {} }); });
  assert.equal(server.writes.length, 1);
  await answer();
  assert.equal(app.title(), null, 'closed after the answer');
});

test('KBT-TS2-S3: text typed while a live save runs is kept, and the next Save sends it', async () => {
  const { app, server, answer } = await pendingSave();
  await app.type('Title', 'Sent, and more');
  await answer();
  assert.equal(app.title(), 'Sent, and more');
  assert.equal(app.message(), 'status: Saved to the live board. What you typed since then is not saved.');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual([server.cards.get('L1').title, server.writes.at(-1).expected_version], ['Sent, and more', 2]);
});

test('KBT-TS2-S3: a card closed while its live save runs stays closed; a late failure is told in the app\'s notice', async () => {
  const { app, server, answer } = await pendingSave();
  await app.press('Cancel');
  server.failWrite = failure('timeout', 'network error');
  await answer();
  assert.equal(app.title(), null);
  assert.equal(app.notice(), "Couldn't save — reverted. (network error)");
});

for (const outcome of ['success', 'failure']) {
  test(`KBT-TS2-S3: a late ${outcome} does not touch another card opened meanwhile`, async () => {
    const { app, server, answer } = await pendingSave();
    await app.press('Cancel');
    await app.open('Live two');
    await app.type('Title', 'Other text');
    if (outcome === 'failure') server.failWrite = failure('timeout', 'network error');
    await answer();
    assert.equal(app.title(), 'Other text');
    assert.equal(app.message(), null);
    assert.ok(app.button('Save'), 'the other card can be saved');
  });
}

test('KBT-TS2-S3: a card opened from the app\'s notice does not replace the open one', async () => {
  const server = testServer({ caps: { canArchive: true } });
  server.cards.set('L3', liveCard('L3', 'Stuck', { column_id: 'delivered' }));
  const app = await mount({ server });
  const sweep = all(document.body, (n) => n.nodeName === 'BUTTON' && /archive all/i.test(`${propsOf(n).title} ${propsOf(n)['aria-label']} ${plain(n)}`))[0];
  await app.click(sweep);
  await app.open('Live one');
  await app.type('Title', 'Typed');
  await app.click(all(document.body, (n) => propsOf(n).title === 'Open "Stuck"')[0]);
  stillOpen(app, 'Typed');
  await app.press('Save');
  assert.deepEqual(server.writes.map((w) => [w.id, w.patch]), [['L1', { title: 'Typed' }]]);
});

/* ---------------- rule 3: a live card is never written to the local store ---------------- */

const LOST = { 'the app fell back to Local': fallBackToLocal, 'the connection is reconnecting': dropConnection };
for (const [label, lose] of Object.entries(LOST)) {
  test(`KBT-TS2-S3: a live card saved while ${label} is not saved anywhere and keeps its text`, async () => {
    const { app, server } = await mountLive();
    await app.open('Live one');
    await app.type('Title', 'Typed');
    await app.type('Acceptance criteria', 'Must hold');
    await lose(app);
    const before = localStorage.getItem('kanbantt_data_v1');
    assert.equal(propsOf(app.field('Acceptance criteria')).value, 'Must hold', 'the text stays on screen');
    await app.press('Save');
    stillOpen(app, 'Typed');
    assert.equal(app.message(), OFFLINE);
    await app.press('Delete');
    await app.press('Delete');
    stillOpen(app, 'Typed');
    assert.equal(app.message(), 'alert: There is no live connection. Nothing was deleted. Your text is still here.');
    assert.equal(localStorage.getItem('kanbantt_data_v1'), before, 'the local store is untouched');
    assert.equal(server.edits, 0, 'no local edit');
    assert.deepEqual(server.writes, []);

    // The live board is back, with a newer version of the card.
    server.down = null;
    server.cards.set('L1', liveCard('L1', 'Live one', { version: 5 }));
    await React.act(async () => { await app.conn().retryNow(); });
    await settle();
    stillOpen(app, 'Typed');
    await app.press('Save');
    assert.equal(app.title(), null);
    assert.deepEqual(server.writes, [{ op: 'update', id: 'L1', patch: { title: 'Typed', acceptance_criteria: 'Must hold' }, expected_version: 5 }]);
  });
}

test('KBT-TS2-S3: a live card seen read-only keeps the live columns and tags after the fall back to Local', async () => {
  const { app } = await mountLive({ canWrite: false });
  await app.open('Live one');
  await fallBackToLocal(app);
  assert.deepEqual(app.field('Status').options.map(plain), ['Created', 'Delivered']);
  assert.ok(app.modal().textContent.includes('live-tag') && !app.modal().textContent.includes('local-tag'), 'the live tags');
  assert.equal(app.button('Save'), undefined, 'still a read-only view');
});

/* ---------------- rule 4: a successful save closes the card ---------------- */

test('KBT-TS2-S3: a successful save closes the card, on Local and on live', async () => {
  const local = await mount();
  await local.open('Local one');
  await local.type('Title', 'Typed');
  await local.press('Save');
  assert.equal(local.title(), null);
  assert.equal(persisted()[0].title, 'Typed');
  await mounted();

  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.equal(server.cards.get('L1').title, 'Typed');
});

/* ================ KBT-OC1: what Save stores, and what it leaves alone ================ */

const stale = (board) => `alert: This card changed on the ${board} board while it was open. Nothing was saved. Your text is still here; Save again to write it over the newer card.`;
const ELSEWHERE = 'alert: The app is now connected to a different live board. Nothing was saved. Your text is still here.';
const NO_COLUMN = 'alert: That column no longer exists on the local board. Nothing was saved. Your text is still here; pick another column under Status and save again.';

/** Drive sync adopts a board on which someone else changed something. */
const adopt = (edit) => React.act(async () => {
  const blob = store.snapshot();
  edit(blob, blob.cards[0]);
  store.hydrate(blob);
});
const theirs = (more) => adopt((_blob, card) => Object.assign(card, more, { version: card.version + 1 }));
const dropColumn = (id, to) => adopt((blob) => {
  blob.columns = blob.columns.filter((c) => c.id !== id);
  for (const c of blob.cards) if (c.column_id === id) c.column_id = to;
});
const dropTag = (id) => adopt((blob) => {
  blob.tags = blob.tags.filter((t) => t.id !== id);
  for (const c of blob.cards) c.tags = c.tags.filter((t) => t !== id);
});
const enter = (el) => React.act(async () => { propsOf(el).onKeyDown({ key: 'Enter' }); });
const pressable = (app, text) => all(app.modal(), (n) => propsOf(n).onClick && plain(n).endsWith(text)).at(-1);
const reloaded = () => { store.load(); return localCards(); };
const ITEM = 'Add item, press Enter';

/* ---------------- A: "saved" is true (KBT-OC1-S4) ---------------- */

test('KBT-OC1-S4: Effort and Impact changed on an existing Local card are stored', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Effort', 'high');
  await app.type('Impact', 'low');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual(reloaded().map((c) => [c.effort, c.impact]), [['high', 'low']]);
  await app.open('Local one');
  await app.type('Effort', '');
  await app.press('Save');
  assert.deepEqual(reloaded().map((c) => [c.effort, c.impact]), [[null, 'low']], 'cleared again');
});

test('KBT-OC1-S4: every field the Local form can edit is stored', async () => {
  const app = await mount({ local: ['Local one', 'Local two'] });
  await app.open('Local one');
  const values = { Title: 'T', Notes: 'N', Start: '2026-02-01', Due: '2026-03-01', Status: 'done', Priority: 'high', Effort: 'med', Impact: 'high' };
  for (const [label, value] of Object.entries(values)) await app.type(label, value);
  await app.typeInto(app.box('Search cards to add…'), 'two');
  await app.click(pressable(app, 'Local two'));
  await app.click(pressable(app, 'local-tag'));
  await app.typeInto(app.box(ITEM), 'an item');
  await enter(app.box(ITEM));
  await app.press('Save');
  const [one, two] = ['T', 'Local two'].map((title) => reloaded().find((c) => c.title === title));
  assert.deepEqual(
    [one.description, one.startDate, one.dueDate, one.column_id, one.priority, one.effort, one.impact, one.depends_on, one.tags, one.checklist.map((i) => [i.text, i.done])],
    ['N', '2026-02-01', '2026-03-01', 'done', 'high', 'med', 'high', [two.id], ['tag-local'], [['an item', false]]],
  );
});

test('KBT-OC1-S4: every field the live form can edit is sent', async () => {
  const { app, server } = await mountLive();
  await app.open('Live one');
  const values = { Title: 'T', Description: 'D', 'Acceptance criteria': 'A', Tier: 'tier-2', Due: '2026-03-01', Effort: 'med', Impact: 'high' };
  for (const [label, value] of Object.entries(values)) await app.type(label, value);
  await app.typeInto(app.box('Search cards to add…'), 'two');
  await app.click(pressable(app, 'Live two'));
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual(server.writes.map((w) => w.patch), [{
    title: 'T', description: 'D', acceptance_criteria: 'A', tier: 'tier-2', due: '2026-03-01', effort: 'med', impact: 'high', depends_on: ['L2'],
  }]);
});

test('KBT-OC1-S4: text still in the checklist box is stored by Save, once', async () => {
  const { app, goLive } = await mountThenSwitch();
  await app.open('Local one');
  await goLive(); // so that the card stays open after a Save
  await app.typeInto(app.box(ITEM), ' pending item ');
  await app.press('Save');
  const items = () => persisted()[0].checklist.map((i) => [i.text, i.done]);
  assert.deepEqual(items(), [['pending item', false]]);
  assert.equal(propsOf(app.box(ITEM)).value, '', 'the box is empty, as after Enter');
  assert.equal(app.message(), SAVED_LOCAL);
  await app.press('Save');
  assert.deepEqual(items(), [['pending item', false]], 'not added again');
});

test('KBT-OC1-S4: checklist text whose Save fails is stored once by the next Save, which closes the card', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  await app.typeInto(app.box(ITEM), 'pending item');
  storageFull = true;
  await quietly(() => app.press('Save'));
  stillOpen(app, 'Typed');
  storageFull = false;
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual(persisted()[0].checklist.map((i) => i.text), ['pending item']);
});

for (const blurFirst of [false, true]) {
  test(`KBT-OC1-S4: text still in the tag box is stored by Save, once${blurFirst ? ', also when the box lost focus first' : ''}`, async () => {
    const { app, goLive } = await mountThenSwitch();
    await app.open('Local one');
    await goLive();
    await app.press('new');
    await app.typeInto(app.box('tag name'), 'Fresh Tag');
    if (blurFirst) await React.act(async () => { propsOf(app.box('tag name')).onBlur(); });
    await app.press('Save');
    const fresh = () => store.snapshot().tags.filter((t) => t.name === 'fresh-tag').map((t) => t.id);
    assert.equal(fresh().length, 1);
    assert.deepEqual(persisted()[0].tags, fresh());
    await app.press('Save');
    assert.equal(fresh().length, 1, 'not made again');
    assert.deepEqual(persisted()[0].tags, fresh());
  });
}

test('KBT-OC1-S4: tag text whose Save fails is kept, and the next Save makes that tag once', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  await app.press('new');
  await app.typeInto(app.box('tag name'), 'fresh');
  storageFull = true;
  await quietly(() => app.press('Save'));
  stillOpen(app, 'Typed');
  storageFull = false;
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.equal(reloaded()[0].title, 'Typed');
  const fresh = store.snapshot().tags.filter((t) => t.name === 'fresh').map((t) => t.id);
  assert.equal(fresh.length, 1);
  assert.deepEqual(persisted()[0].tags, fresh);
});

test('KBT-OC1-S4: a tag name corrected after a failed Save is the name that is stored', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.press('new');
  await app.typeInto(app.box('tag name'), 'frehs');
  storageFull = true;
  await quietly(() => app.press('Save'));
  storageFull = false;
  await app.typeInto(app.box('tag name'), 'fresh');
  await app.press('Save');
  assert.equal(app.title(), null);
  const [id] = persisted()[0].tags;
  assert.deepEqual(store.snapshot().tags.filter((t) => t.id === id || /^fr/.test(t.name)).map((t) => t.name), ['fresh']);
});

const ESCALATION = { kind: 'escalation', id: 'E1', status: 'unresolved', reason: 'why', control_diff: null };
const ALL_CAPS = { canRetier: true, canResolve: true, canArchive: true, canUnarchive: true };
const governed = (id, title, more) => liveCard(id, title, { tier: 'tier-2', badge: { ...ESCALATION }, ...more });

for (const [name, prepare, label] of [
  ['re-tier reason', (app) => app.press('Unlock to re-tier'), 'Reason (required)'],
  ['rationale', () => {}, 'Rationale'],
]) {
  test(`KBT-OC1-S4: a ${name} that Save does not send keeps the card open, and the card says so`, async () => {
    const server = testServer({ caps: ALL_CAPS });
    server.cards.set('L1', governed('L1', 'Live one'));
    const app = await mount({ server });
    await app.open('Live one');
    await app.type('Title', 'Typed');
    await prepare(app);
    await app.type(label, 'Because of this');
    await app.press('Save');
    assert.equal(server.cards.get('L1').title, 'Typed', 'the save itself is done');
    stillOpen(app, 'Typed');
    assert.equal(propsOf(app.field(label)).value, 'Because of this');
    assert.equal(app.message(), `status: Saved to the live board. The ${name} you typed was not sent.`);
  });
}

/* ---------------- B: Save leaves other people's changes alone (KBT-OC1-S2) ---------------- */

const THEIR_LIVE = { description: 'theirs', acceptance_criteria: 'theirs', effort: 'high', due: '2026-05-05', depends_on: ['L2'], version: 5 };

test('KBT-OC1-S2: live fields changed by a poll while the card is open are left alone by Save', async () => {
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  server.cards.set('L1', liveCard('L1', 'Live one', THEIR_LIVE));
  await app.tick();
  await app.press('Save');
  assert.deepEqual(server.writes, [{ op: 'update', id: 'L1', patch: { title: 'Typed' }, expected_version: 5 }]);
  assert.equal(app.title(), null);
  assert.equal(server.cards.get('L1').description, 'theirs');
});

test('KBT-OC1-S2: live fields that arrive with a conflict answer are left alone by the next Save', async () => {
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  server.cards.set('L1', liveCard('L1', 'Live one', THEIR_LIVE));
  await app.press('Save');
  stillOpen(app, 'Typed');
  assert.equal(app.message(), stale('live'));
  await app.press('Save');
  assert.deepEqual(server.writes.at(-1), { op: 'update', id: 'L1', patch: { title: 'Typed' }, expected_version: 5 });
  assert.equal(app.title(), null);
  assert.equal(server.cards.get('L1').description, 'theirs');
});

test('KBT-OC1-S2: Local fields changed by Drive sync while the card is open are left alone by Save', async () => {
  const app = await mount({ local: ['Local one', 'Local two'] });
  const { id } = localCards().find((c) => c.title === 'Local one');
  await app.open('Local one');
  await app.type('Title', 'Typed');
  const more = { description: 'theirs', priority: 'high', dueDate: '2026-05-05', tags: ['tag-local'], checklist: [{ id: 'i', text: 'theirs', done: true }], depends_on: ['x'] };
  await adopt((blob) => Object.assign(blob.cards.find((c) => c.id === id), more, { version: 9 }));
  await app.press('Save');
  assert.equal(app.title(), null);
  const now = store.get(id);
  assert.deepEqual({ title: now.title, ...Object.fromEntries(Object.keys(more).map((k) => [k, now[k]])) }, { title: 'Typed', ...more });
});

test('KBT-OC1-S2: a Local column changed by Drive sync while the card is open is left alone by Save', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  await theirs({ column_id: 'doing' });
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual(persisted().map((c) => [c.title, c.column_id]), [['Typed', 'doing']]);
});

for (const [label, field, mine, changes] of [['Title', 'title', 'Typed', ['Theirs', 'Theirs again']], ['Status', 'column_id', 'done', ['doing', 'backlog']]]) {
  test(`KBT-OC1-S2: ${label} changed on both sides of a Local card: Save stops, says so, and the next Save writes it`, async () => {
    const app = await mount();
    await app.open('Local one');
    await app.type(label, mine);
    for (const newer of changes) { // a second change stops it again
      await theirs({ [field]: newer });
      await app.press('Save');
      assert.equal(persisted()[0][field], newer, 'nothing was written');
      assert.equal(propsOf(app.field(label)).value, mine);
      assert.equal(app.message(), stale('local'));
    }
    await app.press('Save');
    assert.equal(app.title(), null);
    assert.equal(persisted()[0][field], mine);
  });
}

test('KBT-OC1-S2: a field changed on both sides of a live card: Save stops, says so, and the next Save writes it', async () => {
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  for (const [title, version] of [['Theirs', 5], ['Theirs again', 6]]) {
    server.cards.set('L1', liveCard('L1', title, { version }));
    await app.tick();
    await app.press('Save');
    assert.deepEqual(server.writes, [], 'nothing was sent');
    stillOpen(app, 'Typed');
    assert.equal(app.message(), stale('live'));
  }
  await app.press('Save');
  assert.deepEqual(server.writes.map((w) => [w.patch, w.expected_version]), [[{ title: 'Typed' }, 6]]);
  assert.equal(app.title(), null);
});

test('KBT-OC1-S2: the same change on both sides is no clash', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Same');
  await theirs({ title: 'Same' });
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.equal(persisted()[0].title, 'Same');
});

test('KBT-OC1-S2: after a live save that leaves the card open, the next Save sends only what was typed since', async () => {
  const { app, server, answer } = await pendingSave();
  await app.type('Description', 'Typed since');
  await answer();
  stillOpen(app, 'Sent');
  server.cards.set('L1', { ...server.cards.get('L1'), title: 'Theirs', version: 9 });
  await app.tick();
  await app.press('Save');
  assert.deepEqual(server.writes.at(-1).patch, { description: 'Typed since' });
  assert.equal(app.title(), null);
  assert.equal(server.cards.get('L1').title, 'Theirs');
});

test('KBT-OC1-S2: after a Local save that leaves the card open, the next Save stores only what was typed since', async () => {
  const { app, goLive } = await mountThenSwitch();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  await goLive();
  await app.press('Save');
  await theirs({ title: 'Theirs' });
  await app.type('Notes', 'Typed since');
  await app.press('Save');
  assert.equal(app.message(), SAVED_LOCAL);
  assert.deepEqual(persisted().map((c) => [c.title, c.description]), [['Theirs', 'Typed since']]);
});

test('KBT-OC1-S2: a Local save that failed part-way is completed by the next Save, with newer text and without a false "changed"', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  await app.type('Status', 'done');
  const move = store.move;
  store.move = () => { throw new Error('move failed'); };
  try { await quietly(() => app.press('Save')); } finally { store.move = move; }
  await app.type('Title', 'Typed more');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual(persisted().map((c) => [c.title, c.column_id]), [['Typed more', 'done']]);
});

test('KBT-OC1-S2: text put back after a failed Local save is what the next Save stores', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  storageFull = true;
  await quietly(() => app.press('Save'));
  storageFull = false;
  await app.type('Title', 'Local one');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.equal(store.get(localCards()[0].id).title, 'Local one');
});

/* ---------------- C: an unconfirmed save (KBT-OC1-S6) ---------------- */

test('KBT-OC1-S6: text put back after a live save without an answer is sent, not taken as already stored', async () => {
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  server.failWrite = failure('timeout', 'network error');
  await app.press('Save');
  server.failWrite = null;
  server.cards.set('L1', liveCard('L1', 'Typed', { version: 2 })); // it did land
  await app.type('Title', 'Live one');
  await app.press('Save');
  stillOpen(app, 'Live one'); // the server's version check stopped it
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.equal(server.cards.get('L1').title, 'Live one');
});

/* ---------------- D: a live card belongs to its server (KBT-OC1-S1) ---------------- */

/** Two servers that both have a card L1; the app shows the first. */
async function mountTwo({ first = {}, second = {}, config } = {}) {
  const [server, other] = [testServer({ caps: ALL_CAPS }), testServer({ caps: ALL_CAPS })];
  for (const s of [server, other]) s.refuseArchive = false;
  server.cards.set('L1', governed('L1', 'Live one', first));
  other.cards.set('L1', governed('L1', 'Other one', second));
  const app = await mount({ server, other, config });
  const moveAway = async () => {
    await app.connectTo(OTHER_URL);
    assert.ok(app.shows('Other one'), 'the second board is shown');
  };
  return { app, server, other, moveAway };
}

const ACTIONS = {
  Save: (app) => app.press('Save'),
  Delete: async (app) => { await app.press('Delete'); await app.press('Delete'); },
  Archive: (app) => app.press('Archive'),
  Unarchive: (app) => app.press('Unarchive'),
  'Re-tier': (app) => app.press('Confirm re-tier'),
  Resolve: (app) => app.press('Submit decision'),
};
const fillRetier = async (app) => {
  await app.press('Unlock to re-tier');
  await app.type('New tier', 'tier-3');
  await app.type('Reason (required)', 'Because of this');
};
for (const [name, press] of Object.entries(ACTIONS)) {
  test(`KBT-OC1-S1: ${name} on a card from another server sends nothing, and the card says so`, async () => {
    const more = name === 'Unarchive' ? { archived_at: '2026-01-02' } : {};
    const { app, server, other, moveAway } = await mountTwo({ first: more, second: more, config: { archive: { showArchived: true } } });
    await app.open('Live one');
    await app.type('Title', 'Typed');
    await fillRetier(app);
    await app.press('approve');
    await app.type('Rationale', 'Because of that');
    await moveAway();
    const { polls } = other;
    await quietly(() => press(app));
    assert.deepEqual([server.writes, other.writes], [[], []]);
    assert.equal(other.polls, polls);
    stillOpen(app, 'Typed');
    assert.equal(app.message(), name === 'Delete' ? ELSEWHERE.replace('saved', 'deleted') : ELSEWHERE);
    assert.equal(propsOf(app.field('Reason (required)')).value, 'Because of this');
    assert.equal(propsOf(app.field('Rationale')).value, 'Because of that');
    assert.ok(app.shows('Other one'));
  });
}

for (const action of ['Save', 'Delete', 'Archive', 'Re-tier']) {
  for (const outcome of ['success', 'failure']) {
    test(`KBT-OC1-S1: a late ${outcome} of ${action} changes nothing on the board of another server`, async () => {
      const { app, server, other, moveAway } = await mountTwo();
      await app.open('Live one');
      if (action === 'Save') await app.type('Title', 'Sent');
      if (action === 'Re-tier') await fillRetier(app);
      server.hold = deferred();
      await ACTIONS[action](app);
      await moveAway();
      const { polls } = other;
      if (outcome === 'failure') server.failWrite = failure('timeout', 'network error');
      server.hold.release();
      await quietly(settle);
      assert.equal(server.writes.length, 1);
      assert.equal(other.polls, polls, 'no poll');
      assert.ok(app.shows('Other one') && !app.shows('Live one') && !app.shows('Sent'), 'the second board is as it was');
      if (outcome === 'failure') assert.match(app.message(), /^alert: The live board did not confirm this .* \(network error\)\. Your text is still here\.$/);
      else if (action !== 'Re-tier') assert.equal(app.title(), null, 'the card is told');
      if (app.title() !== null) await app.press('Cancel');
      await app.open('Other one');
      assert.ok(app.modal().textContent.includes('tier-2'), 'not re-tiered there');
      assert.ok(app.button('Archive'), 'not archived there');
    });
  }
}

test('KBT-OC1-S1: a card from another server keeps its own columns, tags and cards', async () => {
  const { app, other, moveAway } = await mountTwo();
  other.cards.set('L2', liveCard('L2', 'Other two'));
  await app.open('Live one');
  await moveAway();
  await app.typeInto(app.box('Search cards to add…'), 'two');
  assert.ok(app.modal().textContent.includes('Live two') && !app.modal().textContent.includes('Other two'));
});

test('KBT-OC1-S1: a new token or a reconnect to the same server keeps the card working', async () => {
  const { app, server } = await mountTwo();
  await app.open('Live one');
  await app.type('Title', 'Typed');
  await app.connectTo(`  ${SERVER_URL} `, 'stand-in');
  assert.equal(app.connections(), 2, 'a new connection');
  stillOpen(app, 'Typed');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.equal(server.cards.get('L1').title, 'Typed');
});

/* ---------------- E: columns and tags that are gone (KBT-OC1-S3) ---------------- */

test('KBT-OC1-S3: a picked column that is gone is not written; the card says so and the board still loads', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  await app.type('Status', 'doing');
  await dropColumn('doing', 'todo');
  await app.press('Save');
  assert.deepEqual(reloaded().map((c) => [c.title, c.column_id]), [['Local one', 'todo']], 'nothing was written');
  stillOpen(app, 'Typed');
  assert.equal(app.message(), NO_COLUMN);
  const status = app.field('Status');
  const shown = status.options.find((o) => propsOf(o).value === propsOf(status).value);
  assert.equal(shown && plain(shown), '(column removed)', 'no other column looks selected');
  await app.type('Status', 'done');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual(reloaded().map((c) => [c.title, c.column_id]), [['Typed', 'done']]);
});

test('KBT-OC1-S3: a new card whose column is gone is not written; the card says so and the board still loads', async () => {
  const app = await mount({ local: [] });
  await app.openNew();
  await app.type('Title', 'New card');
  await dropColumn('todo', 'backlog');
  await app.press('Save');
  assert.deepEqual(reloaded(), []);
  stillOpen(app, 'New card');
  assert.equal(app.message(), NO_COLUMN);
  await app.type('Status', 'backlog');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual(reloaded().map((c) => [c.title, c.column_id]), [['New card', 'backlog']]);
});

test('KBT-OC1-S3: saving a card whose own column was removed leaves it where the board put it', async () => {
  const app = await mount();
  await app.open('Local one');
  await app.type('Title', 'Typed');
  await dropColumn('todo', 'backlog');
  await app.press('Save');
  assert.deepEqual(reloaded().map((c) => [c.title, c.column_id]), [['Typed', 'backlog']]);
});

for (const isNew of [false, true]) {
  test(`KBT-OC1-S3: a tag that is gone is left out of ${isNew ? 'a new' : 'an existing'} card, and the board still loads`, async () => {
    const app = await mount({ local: isNew ? [] : ['Local one'] });
    await React.act(async () => { store.tagCreate({ id: 'tag-kept', name: 'kept-tag', color: 'red' }); });
    if (isNew) await app.openNew(); else await app.open('Local one');
    await app.type('Title', 'Typed');
    await app.click(pressable(app, 'local-tag'));
    await app.click(pressable(app, 'kept-tag'));
    await dropTag('tag-local');
    await app.press('Save');
    assert.deepEqual(reloaded().map((c) => [c.title, c.tags]), [['Typed', ['tag-kept']]]);
    assert.equal(app.title(), null);
  });
}

test('KBT-OC1-S3: a tag added to a card that had a removed tag is no clash', async () => {
  const app = await mount();
  await React.act(async () => {
    store.tagCreate({ id: 'tag-kept', name: 'kept-tag', color: 'red' });
    store.update(localCards()[0].id, { tags: ['tag-local'] }, { force: true });
  });
  await app.open('Local one');
  await app.click(pressable(app, 'kept-tag'));
  await dropTag('tag-local');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.deepEqual(reloaded()[0].tags, ['tag-kept']);
});

/* ---------------- F: Archive, Resolve, unexpected errors ---------------- */

async function mountArchiver() {
  const { app, server } = await mountLive({ caps: { canArchive: true, canUnarchive: true } });
  server.refuseArchive = false;
  await app.open('Live one');
  return { app, server };
}

test('KBT-OC1-S7: Archive with nothing typed closes the card', async () => {
  const { app, server } = await mountArchiver();
  await app.press('Archive');
  assert.equal(app.title(), null);
  assert.deepEqual(server.writes.map((w) => w.op), ['archive']);
});

test('KBT-OC1-S7: Archive with typed text keeps the card open and says so; Save still works', async () => {
  const { app, server } = await mountArchiver();
  await app.type('Title', 'Typed');
  await app.press('Archive');
  assert.deepEqual(server.writes.map((w) => w.op), ['archive']);
  stillOpen(app, 'Typed');
  assert.equal(app.message(), 'status: Archived on the live board. What you typed is not saved.');
  assert.ok(app.button('Unarchive') && !app.button('Archive'), 'the card is archived now');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.equal(server.cards.get('L1').title, 'Typed');
});

test('KBT-OC1-S7: Unarchive with typed text keeps the card open and says so', async () => {
  const server = testServer({ caps: ALL_CAPS });
  server.cards.set('L1', liveCard('L1', 'Live one', { archived_at: '2026-01-02' }));
  const app = await mount({ server, config: { archive: { showArchived: true } } });
  await app.open('Live one');
  await app.type('Title', 'Typed');
  await app.press('Unarchive');
  assert.equal(server.cards.get('L1').archived_at, null);
  stillOpen(app, 'Typed');
  assert.equal(app.message(), 'status: Unarchived on the live board. What you typed is not saved.');
});

test('KBT-OC1-S7: Archive cannot run while Save runs', async () => {
  const { app, server } = await mountArchiver();
  await app.type('Title', 'Typed');
  server.hold = deferred();
  await app.press('Save');
  await app.force('Archive');
  assert.deepEqual(server.writes.map((w) => w.op), ['update']);
  assert.ok(propsOf(app.button('Archive')).disabled);
  server.hold.release();
  await settle();
  assert.equal(app.title(), null);
});

test('KBT-OC1-S7: Save and Delete cannot run while Archive runs, and text typed meanwhile is kept', async () => {
  const { app, server } = await mountArchiver();
  server.hold = deferred();
  await app.press('Archive');
  await app.type('Title', 'Typed');
  await app.force('Save');
  assert.deepEqual(server.writes.map((w) => w.op), ['archive']);
  assert.ok(propsOf(app.button('Save')).disabled && propsOf(app.button('Delete')).disabled);
  server.hold.release();
  await settle();
  stillOpen(app, 'Typed');
  assert.equal(app.message(), 'status: Archived on the live board. What you typed since then is not saved.');
});

test('KBT-OC1-S7: an Archive that sent nothing does not close the card', async () => {
  const { app, server } = await mountArchiver();
  server.cards.delete('L1');
  await app.tick();
  await app.press('Archive');
  assert.deepEqual(server.writes, []);
  stillOpen(app, 'Live one');
  assert.equal(app.message(), 'alert: This card is no longer on the live board. Nothing was saved. Your text is still here.');
});

test('KBT-OC1-S7: a refused Archive keeps the card open with its text', async () => {
  const { app, server } = await mountArchiver();
  await app.type('Title', 'Typed');
  server.refuseArchive = true;
  await quietly(() => app.press('Archive'));
  stillOpen(app, 'Typed');
  assert.equal(app.message(), 'alert: The live board did not confirm this archive (unresolved escalation). Your text is still here.');
});

test('KBT-OC1-S8: Resolve is not offered on a Local card while the live board can resolve', async () => {
  const { app, goLive } = await mountThenSwitch({ caps: ALL_CAPS });
  await theirs({ badge: { ...ESCALATION } });
  await app.open('Local one');
  await goLive();
  assert.ok(!app.button('Submit decision') && !app.button('approve'), 'no decision buttons');
});

test('KBT-OC1-S8: Resolve on a live card still sends the decision, and the sent rationale does not hold the card open', async () => {
  const { app, server } = await mountTwo();
  await app.open('Live one');
  await app.press('approve');
  await app.type('Rationale', 'Because of that');
  await app.press('Submit decision');
  assert.deepEqual(server.writes, [{ op: 'resolve', id: 'E1', patch: { resolution: 'approve', resolution_rationale: 'Because of that' } }]);
  assert.ok(!app.button('Submit decision'), 'decided');
  await app.press('Save');
  assert.equal(app.title(), null);
});

test('KBT-OC1-S4: Re-tier still sends the tier and reason, and a later Save does not send the tier', async () => {
  const { app, server } = await mountTwo();
  await app.open('Live one');
  await fillRetier(app);
  await app.press('Confirm re-tier');
  assert.deepEqual(server.writes.map((w) => [w.op, w.patch]), [['retier', { tier: 'tier-3', reason: 'Because of this' }]]);
  assert.equal(app.message(), null);
  await app.type('Title', 'Typed');
  await app.press('Save');
  assert.deepEqual(server.writes.at(-1).patch, { title: 'Typed' });
  assert.equal(app.title(), null);
});

for (const action of ['save', 'delete']) {
  test(`KBT-OC1-S9: a ${action} that fails in an unexpected way does not claim that nothing was ${action}d`, async () => {
    const app = await mount();
    await app.open('Local one');
    await app.type('Title', 'Typed');
    const { snapshot } = store;
    store.snapshot = () => { throw new Error('unexpected'); };
    const press = propsOf(app.button(action === 'save' ? 'Save' : 'Delete')).onClick;
    // An error that escapes the handler is caught here; the card then has no message.
    try { await quietly(() => React.act(async () => { await press().catch(() => {}); })); } finally { store.snapshot = snapshot; }
    stillOpen(app, 'Typed');
    assert.equal(app.message(), `alert: This ${action} could not be confirmed. Your text is still here.`);
    await app.press('Save');
    assert.equal(app.title(), null, 'the card can be saved afterwards');
  });
}

/* ================ KBT-OC2: late answers ================ */

/* ---------------- a card whose action waits cannot be opened (KBT-OC3) ---------------- */

const TIMEOUT = failure('timeout', 'network error');
const WAITING = 'An earlier change to this card is still on its way to the live board. You can open it when that is done.';
/** The open card is closed by its backdrop: a re-tier form has a Cancel of its own. */
const closeCard = (app) => app.click(app.modal());
/** Try to open a card whose action waits, on the board or by `route`. */
async function staysClosed(app, title, route = (a) => a.open(title)) {
  await route(app);
  assert.equal(app.title(), null, 'the card does not open');
  assert.equal(app.notice(), WAITING);
}

/** The card "Live one" was closed while its action `name` waits; a poll then shows the card
 *  as the server still has it. */
async function closedWaiting(name) {
  const { app, server, other, moveAway } = await mountTwo({
    first: name === 'Unarchive' ? { archived_at: '2026-01-02' } : {}, config: { archive: { showArchived: true } },
  });
  await app.open('Live one');
  if (name === 'Save') await app.type('Description', 'Sent');
  if (name === 'Re-tier') await fillRetier(app);
  if (name === 'Resolve') { await app.press('approve'); await app.type('Rationale', 'Because of that'); }
  const held = deferred();
  server.hold = held;
  await ACTIONS[name](app);
  server.hold = null; // only this action waits
  assert.equal(server.writes.length, 1);
  await closeCard(app);
  await app.tick();
  return { app, server, other, moveAway, answer: async () => { held.release(); await settle(); } };
}

const NOT_DECIDED = 'The live board did not confirm this decision (network error).';
for (const name of Object.keys(ACTIONS)) {
  for (const outcome of ['success', 'failure']) {
    test(`KBT-OC3: a card closed while its ${name} waits cannot be opened until the answer (${outcome})`, async () => {
      const { app, server, answer } = await closedWaiting(name);
      await staysClosed(app, 'Live one');
      if (outcome === 'failure') server.failWrite = TIMEOUT;
      await answer();
      server.failWrite = null;
      if (outcome === 'failure') assert.equal(app.notice(), name === 'Resolve' ? NOT_DECIDED : `Couldn't ${name.toLowerCase()} — reverted. (network error)`);
      if (name === 'Delete' && outcome === 'success') {
        assert.ok(!app.shows('Live one'), 'there is no card to open');
        return;
      }
      await app.open('Live one');
      stillOpen(app, 'Live one');
      assert.equal(app.message(), null);
      await app.type('Title', 'Typed');
      await app.press('Save');
      assert.deepEqual(server.writes.slice(1).map((w) => w.patch), [{ title: 'Typed' }], 'only the edited field is sent');
      assert.equal(app.title(), null);
      assert.equal(server.cards.get('L1').tier, name === 'Re-tier' && outcome === 'success' ? 'tier-3' : 'tier-2');
    });
  }
}

const SAVES = {
  succeeds: ['Sent', () => {}],
  'conflicts with another user\'s title': ['Theirs', (server) => server.cards.set('L1', liveCard('L1', 'Theirs', { version: 5 }))],
  fails: ['Live one', (server) => { server.failWrite = TIMEOUT; }],
  'is stored but gets no answer': ['Sent', (server) => { server.failWrite = TIMEOUT; server.cards.set('L1', liveCard('L1', 'Sent', { version: 2 })); }],
};
for (const [outcome, [stored, happen]] of Object.entries(SAVES)) {
  test(`KBT-OC3-S1: a description edited after a title save that ${outcome} is sent alone`, async () => {
    const { app, server, answer } = await pendingSave();
    await closeCard(app);
    await staysClosed(app, 'Sent'); // the board shows the title being saved
    happen(server);
    await answer();
    server.failWrite = null;
    await app.tick();
    await app.open(stored);
    stillOpen(app, stored);
    await app.type('Description', 'Typed');
    await app.press('Save');
    assert.deepEqual(server.writes.map((w) => w.patch), [{ title: 'Sent' }, { description: 'Typed' }]);
    assert.equal(server.cards.get('L1').title, stored);
    assert.equal(app.title(), null);
  });
}

test('KBT-OC3-S2: after a save that sets the first tier, the card opens with that tier and no picker', async () => {
  const { app, server } = await mountLive();
  await app.open('Live one');
  await app.type('Tier', 'tier-1');
  const held = deferred();
  server.hold = held;
  await app.press('Save');
  await closeCard(app);
  await staysClosed(app, 'Live one');
  held.release();
  await settle();
  await app.open('Live one');
  assert.ok(app.modal().textContent.includes('write-once (set)tier-1'), 'locked at the stored tier');
  await app.type('Title', 'Typed');
  await app.press('Save');
  assert.deepEqual(server.writes.map((w) => w.patch), [{ tier: 'tier-1' }, { title: 'Typed' }]);
  assert.equal(app.title(), null);
});

for (const decision of ['approve', 'deny']) {
  test(`KBT-OC3-S4: after a decision (${decision}) the card opens without offering it again`, async () => {
    const { app, server, answer } = await pendingDecision(decision);
    await closeCard(app);
    await staysClosed(app, 'Live one');
    // The stand-in server clears the badge for any decision; a denied one keeps it on the board.
    server.holdPoll = deferred();
    await answer();
    await app.open('Live one');
    stillOpen(app, 'Live one');
    assert.ok(!app.button('Submit decision') && !app.button('approve'), 'decided');
    server.holdPoll.release();
  });
}

test('KBT-OC3: another card can be opened and saved meanwhile, and each card waits for its own answer', async () => {
  const { app, server, answer } = await closedWaiting('Save');
  await app.open('Live two');
  await app.type('Title', 'Saved');
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.equal(server.cards.get('L2').title, 'Saved');
  await app.open('Saved');
  await app.type('Title', 'Second');
  server.hold = deferred();
  await app.press('Save');
  await closeCard(app);
  await staysClosed(app, 'Second');
  await answer(); // its poll shows the second card as the server still has it
  await staysClosed(app, 'Saved');
  await app.open('Live one');
  stillOpen(app, 'Live one');
  server.hold.release();
  await settle();
});

for (const outcome of ['success', 'failure']) {
  test(`KBT-OC3: the same card id on another server can be opened, and a late ${outcome} does not touch it`, async () => {
    const { app, server, other, moveAway, answer } = await closedWaiting('Save');
    await moveAway();
    await app.open('Other one');
    await app.type('Title', 'Typed');
    if (outcome === 'failure') server.failWrite = TIMEOUT;
    await answer();
    stillOpen(app, 'Typed');
    assert.equal(app.message(), null);
    await app.press('Save');
    assert.equal(app.title(), null);
    assert.deepEqual([server.writes.length, other.writes.map((w) => w.patch)], [1, [{ title: 'Typed' }]]);
  });
}

test('KBT-OC3: on its own server a card still waits after the app went to another server and back', async () => {
  const { app, moveAway, answer } = await closedWaiting('Save');
  await moveAway();
  await app.connectTo(SERVER_URL);
  await staysClosed(app, 'Live one');
  await answer();
  await app.open('Live one');
  stillOpen(app, 'Live one');
});

test('KBT-OC3: a Local card with the same id can be opened and saved while the live one waits', async () => {
  const { app, server, answer } = await closedWaiting('Save');
  await React.act(async () => { store.create({ id: 'L1', title: 'Local twin', column_id: 'todo', priority: 'med', tags: [] }); });
  await fallBackToLocal(app);
  await app.open('Local twin');
  await app.type('Title', 'Typed');
  await answer();
  stillOpen(app, 'Typed');
  assert.equal(app.message(), null);
  await app.press('Save');
  assert.equal(app.title(), null);
  assert.equal(store.get('L1').title, 'Typed');
  assert.equal(server.writes.length, 1);
});

/* ---------------- every way to open a card (KBT-OC3) ---------------- */

const anywhere = (match) => all(document.body, match)[0];
const showView = (app, label) => app.click(anywhere((n) => propsOf(n)['aria-label'] === label));
const openOnBoard = (app) => app.open('Live one');
const SWEPT = 'the notice about a sweep that skipped it';
const ROUTES = {
  'the board': [() => {}, openOnBoard],
  'the calendar by month': [(app) => showView(app, 'Calendar'), openOnBoard],
  'the calendar by day': [async (app) => { await showView(app, 'Calendar'); await app.press('Day', document.body); }, openOnBoard],
  'the timeline': [(app) => showView(app, 'Timeline'), (app) => {
    const name = anywhere((n) => n.nodeName === 'SPAN' && plain(n) === 'Live one');
    return app.click(all(name.parentNode.parentNode, (n) => propsOf(n).onClick)[0]);
  }],
  'the matrix': [(app) => showView(app, 'Matrix'), openOnBoard],
  'the list of cards whose tags were not read': [() => {}, (app) => app.click(anywhere((n) => propsOf(n).title === 'Open this card'))],
  [SWEPT]: [(app) => app.press('Archive all', document.body), (app) => app.click(anywhere((n) => propsOf(n).title === 'Open "Live one"'))],
};
for (const [name, [prepare, route]] of Object.entries(ROUTES)) {
  test(`KBT-OC3: a card whose save waits is not opened from ${name}`, async () => {
    const server = testServer({ caps: { canArchive: true } });
    // The day that the calendar shows as today.
    const due = new Date(new Date().setHours(0, 0, 0, 0)).toISOString().slice(0, 10);
    server.cards.set('L1', liveCard('L1', 'Live one', { column_id: 'delivered', due }));
    server.boardKeys = { tag_catalog_incomplete: true, tag_read_skipped: ['L1'] };
    const app = await mount({ server });
    await prepare(app);
    await route(app);
    stillOpen(app, 'Live one');
    await app.type('Description', 'Sent');
    server.hold = deferred();
    await app.press('Save');
    await closeCard(app);
    await staysClosed(app, 'Live one', route);
    server.hold.release();
    await settle();
    // The message took the place of the sweep's notice, so there the board is used.
    await (name === SWEPT ? openOnBoard : route)(app);
    stillOpen(app, 'Live one');
  });
}

/* ---------------- the wait always ends (KBT-OC3) ---------------- */

/** The app on the real provider and the real MCP SDK; only the network is a stand-in, and it
 *  never answers a card_update. A save of the title "Sent" waits. */
async function pendingOnSdk(t) {
  const { createMCPProvider } = await import('./spine-mcp-provider.js');
  const { createMcpTestServer } = await import('./spine-mcp-test-server.js');
  const server = testServer();
  let sent = 0;
  server.makeProvider = (hooks) => {
    const mcp = createMcpTestServer({ seed: (s) => s.create({ id: 'L1', title: 'Live one', column_id: 'todo' }) });
    t.after(() => mcp.close());
    const fetchFn = async (url, init) => {
      if (server.down === 'auth') return new Response('', { status: 401 });
      if (server.down) throw new TypeError('Failed to fetch');
      if (String(init.body).includes('"card_update"')) { sent += 1; return new Promise(() => {}); }
      return mcp.fetchFn(url, init);
    };
    return createMCPProvider({ baseUrl: mcp.url, fetchFn, onFatal: hooks.onFatal });
  };
  const app = await mount({ server });
  const liveShown = async () => {
    for (let i = 0; i < 100 && !app.shows('Live one'); i += 1) await settle();
    assert.ok(app.shows('Live one'), 'the live board is shown');
  };
  await liveShown();
  // The SDK's limits for one request, to be run out by the test.
  const limits = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms !== 60000) return real(fn, ms, ...rest);
    limits.push(fn);
    return real(() => {}, 0);
  };
  try {
    await app.open('Live one');
    await app.type('Title', 'Sent');
    await app.press('Save');
  } finally { globalThis.setTimeout = real; }
  assert.deepEqual([sent, limits.length], [1, 1], 'one request, with one limit of 60 s');
  const runOut = async () => { await React.act(async () => limits[0]()); await settle(); };
  return { app, server, liveShown, runOut };
}

const CLOSED = 'MCP error -32000: Connection closed';
const ENDINGS = {
  'no answer comes for 60 seconds': ['MCP error -32001: Request timed out', ({ runOut }) => runOut()],
  'the connection drops': [CLOSED, ({ app }) => dropConnection(app)],
  'the connection is replaced': [CLOSED, async ({ app, liveShown }) => { await app.connectTo(SERVER_URL, 'stand-in'); await liveShown(); }],
  'the app falls back to Local': [CLOSED, async ({ app, server, liveShown }) => {
    await fallBackToLocal(app);
    server.down = null;
    await React.act(async () => { await app.conn().retryNow(); });
    await liveShown();
  }],
};
for (const [ending, [reason, end]] of Object.entries(ENDINGS)) {
  test(`KBT-OC3: when ${ending}, the wait ends, the user is told, and the card can be opened`, async (t) => {
    const pending = await pendingOnSdk(t);
    const { app } = pending;
    await closeCard(app);
    await staysClosed(app, 'Sent');
    await quietly(() => end(pending));
    assert.equal(app.notice(), `Couldn't save — reverted. (${reason})`);
    await app.open('Live one');
    stillOpen(app, 'Live one');
  });
}

test('KBT-OC3: a save without an answer for 60 seconds keeps an open card\'s text and does not call it saved', async (t) => {
  const { app, runOut } = await pendingOnSdk(t);
  await quietly(runOut);
  stillOpen(app, 'Sent');
  assert.equal(app.message(), 'alert: The live board did not confirm this save (MCP error -32001: Request timed out). Your text is still here.');
  assert.ok(!propsOf(app.button('Save')).disabled, 'it can be saved again');
});

/* ---------------- text typed while a re-tier or a decision waits (KBT-OC2-S2) ---------------- */

/** A re-tier that waits for its answer. */
async function pendingRetier() {
  const { app, server } = await mountTwo();
  await app.open('Live one');
  await fillRetier(app);
  server.hold = deferred();
  await app.press('Confirm re-tier');
  return { app, server, answer: async () => { server.hold.release(); server.hold = null; await settle(); } };
}
/** A decision that waits for its answer. */
async function pendingDecision(decision = 'approve') {
  const { app, server } = await mountTwo();
  await app.open('Live one');
  await app.press(decision);
  await app.type('Rationale', 'Because of that');
  server.hold = deferred();
  await app.press('Submit decision');
  return { app, server, answer: async () => { server.hold.release(); server.hold = null; await settle(); } };
}

test('KBT-OC2-S2: a reason typed while a re-tier waits stays on screen, and the card says it is not sent', async () => {
  const { app, server, answer } = await pendingRetier();
  await app.type('Reason (required)', 'Another reason');
  await answer();
  assert.equal(server.cards.get('L1').tier, 'tier-3');
  assert.equal(server.writes[0].patch.reason, 'Because of this');
  assert.ok(app.button('Confirm re-tier'), 'the form is still open');
  assert.equal(propsOf(app.field('Reason (required)')).value, 'Another reason');
  assert.equal(app.message(), 'status: The tier was changed on the live board. What you typed since then is not sent.');
});

for (const decision of ['approve', 'deny']) {
  test(`KBT-OC2-S2: a rationale typed while a decision (${decision}) waits stays on screen, and the card says it is not sent`, async () => {
    const { app, server, answer } = await pendingDecision(decision);
    const box = app.field('Rationale');
    await app.type('Rationale', 'Second thoughts');
    await answer();
    assert.equal(server.writes[0].patch.resolution_rationale, 'Because of that');
    assert.equal(propsOf(app.field('Rationale')).value, 'Second thoughts');
    assert.equal(app.field('Rationale'), box, 'the same box, so it keeps the focus');
    assert.equal(app.message(), 'status: The decision was recorded on the live board. What you typed since then is not sent.');
    assert.ok(!app.button('Submit decision') && !app.button('approve'), 'decided: it cannot be sent again');
    assert.ok(!app.modal().textContent.includes('needs human review'));
  });
}

test('KBT-OC2-S2: with nothing typed meanwhile, or its box emptied, a done re-tier closes its form without a message', async () => {
  for (const meanwhile of [() => {}, (app) => app.type('Reason (required)', ''), (app) => app.press('Cancel')]) {
    const { app, answer } = await pendingRetier();
    await meanwhile(app);
    await answer();
    assert.ok(!app.button('Confirm re-tier') && app.button('Unlock to re-tier'), 'the form is closed');
    assert.equal(app.message(), null);
    await mounted();
  }
  mounted = null;
});

/* ---------------- an answer that belongs to a replaced connection (KBT-OC2-S3) ---------------- */

for (const action of ['Save', 'Delete', 'Archive', 'Re-tier', 'Save (conflict)']) {
  test(`KBT-OC2-S3: a late answer to ${action} leaves the board of a new connection to the same server alone`, async () => {
    const { app, server } = await mountTwo();
    const conflict = action.endsWith('(conflict)');
    await app.open('Live one');
    if (action.startsWith('Save')) await app.type('Title', 'Sent');
    if (action === 'Re-tier') await fillRetier(app);
    const held = deferred();
    server[conflict ? 'hold' : 'holdAnswer'] = held;
    await ACTIONS[action.split(' ')[0]](app);
    server.cards.set('L1', governed('L1', 'Newest', { version: 9 }));
    await app.connectTo(SERVER_URL, 'stand-in');
    assert.equal(app.connections(), 2, 'a new connection');
    assert.ok(app.shows('Newest'));
    const { polls } = server;
    server.holdPoll = deferred(); // so that a poll cannot hide what the answer did to the board
    if (conflict) server.failWrite = failure('conflict', 'version conflict', { current: governed('L1', 'Older', { version: 3 }) });
    held.release();
    await settle();
    assert.ok(app.shows('Newest') && !app.shows('Older'), 'the board is as it was');
    assert.equal(server.polls, polls + 1, 'the new connection is asked for one poll');
    server.holdPoll.release();
    await settle();
    if (conflict) assert.equal(app.message(), stale('live'), 'the card is told');
    else if (action === 'Re-tier') assert.ok(!app.button('Confirm re-tier'), 'the card is told');
    else assert.equal(app.title(), null, 'the card is told');
  });
}

test('KBT-OC2-S3: the board of a new connection catches up with a write that lands after it was loaded', async () => {
  const { app, server, answer } = await pendingSave();
  await app.connectTo(SERVER_URL, 'stand-in');
  assert.ok(app.shows('Live one'), 'loaded before the write landed');
  server.cards.set('L2', liveCard('L2', 'Live two, changed'));
  await answer();
  assert.equal(app.title(), null);
  assert.ok(app.shows('Sent') && app.shows('Live two, changed'), 'both come from a poll');
});

test('KBT-OC2-S3: after a reconnect of the same connection a late answer still reaches the board', async () => {
  const { app, server, answer } = await pendingSave();
  await dropConnection(app);
  server.down = null;
  await React.act(async () => { await app.conn().retryNow(); });
  await settle();
  assert.ok(app.shows('Live one') && !app.conn().isReconnecting());
  const { polls } = server;
  await answer();
  assert.equal(app.connections(), 1);
  assert.equal(server.polls, polls + 1);
  assert.ok(app.shows('Sent'));
  assert.equal(app.title(), null);
});

/* ---------------- a decision that fails after the card was closed (KBT-OC2-S4) ---------------- */

test('KBT-OC2-S4: a decision that fails after the card was closed is told in the app\'s notice', async () => {
  const { app, server, answer } = await pendingDecision();
  await closeCard(app);
  server.failWrite = TIMEOUT;
  await answer();
  assert.equal(app.notice(), NOT_DECIDED);
});

test('KBT-OC2-S4: a decision that fails while the card is open is told in the card only', async () => {
  const { app, server, answer } = await pendingDecision();
  server.failWrite = TIMEOUT;
  await answer();
  assert.equal(app.message(), `alert: ${NOT_DECIDED} Your text is still here.`);
  assert.equal(propsOf(app.field('Rationale')).value, 'Because of that');
  assert.ok(!app.notice().includes('did not confirm'));
});

/* ================ KBT-OC4-S1: Confirm re-tier goes only from the tier that was shown ================ */

const tierNow = (tier) => `alert: The tier of this card changed to ${tier} on the live board while it was open. Nothing was saved. Your text is still here; confirm again if you still want to change the tier.`;
/** The re-tier form, filled in to change tier-2 to tier-3. `theirs` changes the card on the server. */
async function retierForm() {
  const { app, server } = await mountTwo();
  await app.open('Live one');
  await fillRetier(app);
  const theirs = (more) => server.cards.set('L1', governed('L1', 'Live one', more));
  return { app, server, theirs, sent: () => server.writes.map((w) => [w.op, w.patch.tier, w.patch.reason, w.expected_version]) };
}
/** The form is open and shows `tier` as the card's tier, and the picked tier and the reason as they were typed. */
function formKept(app, tier) {
  assert.ok(app.button('Confirm re-tier'), 'the form is still open');
  const label = all(app.modal(), (n) => n.nodeName === 'LABEL' && plain(n).startsWith('Tier'))[0];
  assert.equal(plain(label.nextSibling.firstChild), tier, 'the tier the card shows');
  assert.equal(propsOf(app.field('New tier')).value, 'tier-3');
  assert.equal(propsOf(app.field('Reason (required)')).value, 'Because of this');
}

test('KBT-OC4-S1: a tier changed by a poll while the form is open stops Confirm, which says so; the next Confirm sends', async () => {
  const { app, server, theirs, sent } = await retierForm();
  for (const [tier, version] of [['tier-4', 5], ['tier-1', 6]]) { // a second change stops it again
    theirs({ tier, version });
    await app.tick();
    await app.press('Confirm re-tier');
    assert.deepEqual(sent(), [], 'nothing was sent');
    assert.equal(app.message(), tierNow(tier));
    formKept(app, tier);
  }
  await app.press('Confirm re-tier');
  assert.deepEqual(sent(), [['retier', 'tier-3', 'Because of this', 6]]);
  assert.equal(server.cards.get('L1').tier, 'tier-3');
  assert.ok(!app.button('Confirm re-tier') && app.message() === null, 'the form is closed');
});

test('KBT-OC4-S1: other text typed in the card stays when a changed tier stops Confirm, and Save still sends it', async () => {
  const { app, server, theirs, sent } = await retierForm();
  await app.type('Title', 'Typed');
  await app.type('Rationale', 'Because of that');
  theirs({ tier: 'tier-4', version: 5 });
  await app.tick();
  await app.press('Confirm re-tier');
  assert.deepEqual(sent(), []);
  stillOpen(app, 'Typed');
  formKept(app, 'tier-4');
  assert.equal(propsOf(app.field('Rationale')).value, 'Because of that');
  await app.press('Save');
  assert.deepEqual(server.writes.map((w) => [w.op, w.patch, w.expected_version]), [['update', { title: 'Typed' }, 5]]);
});

test('KBT-OC4-S1: an unrelated change brought by a poll does not stop Confirm', async () => {
  const { app, server, theirs, sent } = await retierForm();
  theirs({ title: 'Theirs', description: 'theirs', version: 5 });
  await app.tick();
  await app.press('Confirm re-tier');
  assert.deepEqual(sent(), [['retier', 'tier-3', 'Because of this', 5]]);
  assert.deepEqual([server.cards.get('L1').tier, server.cards.get('L1').title], ['tier-3', 'Theirs']);
  assert.ok(!app.button('Confirm re-tier') && app.message() === null, 'the form is closed');
});

test('KBT-OC4-S1: a changed tier that arrives with a conflict answer is told at once, and the next Confirm sends', async () => {
  const { app, theirs, sent } = await retierForm();
  theirs({ tier: 'tier-4', version: 5 });
  await app.press('Confirm re-tier');
  assert.equal(app.message(), tierNow('tier-4'));
  formKept(app, 'tier-4');
  await app.press('Confirm re-tier');
  assert.deepEqual(sent().map(([, tier, , version]) => [tier, version]), [['tier-3', 1], ['tier-3', 5]]);
  assert.ok(!app.button('Confirm re-tier'), 'the form is closed');
});

test('KBT-OC4-S1: an unrelated change that arrives with a conflict answer keeps the form, and the next Confirm sends', async () => {
  const { app, theirs, sent } = await retierForm();
  theirs({ title: 'Theirs', version: 5 });
  await app.press('Confirm re-tier');
  assert.equal(app.message(), 'alert: This card changed on the live board while it was open. Nothing was saved. Your text is still here; confirm again to re-tier the newer card.');
  formKept(app, 'tier-2');
  await app.press('Confirm re-tier');
  assert.deepEqual(sent().map(([, tier, , version]) => [tier, version]), [['tier-3', 1], ['tier-3', 5]]);
});

test('KBT-OC4-S1: when the board already has the picked tier, nothing is sent and Confirm waits for another choice', async () => {
  const { app, theirs, sent } = await retierForm();
  theirs({ tier: 'tier-3', version: 5 });
  await app.tick();
  await app.press('Confirm re-tier');
  assert.deepEqual(sent(), []);
  assert.equal(app.message(), tierNow('tier-3'));
  formKept(app, 'tier-3');
  assert.ok(propsOf(app.button('Confirm re-tier')).disabled, 'nothing to change');
});

const TIER_GONE = 'alert: This card no longer has a tier on the live board. Nothing was saved. Your text is still here.';
/** The form shows that the card has no tier, keeps what was typed, and cannot be confirmed. */
async function noTierLeft(app, sent) {
  const before = sent().length;
  assert.equal(app.message(), TIER_GONE);
  formKept(app, '— untiered');
  assert.ok(!app.modal().textContent.includes('Tier · set'));
  assert.ok(propsOf(app.button('Confirm re-tier')).disabled, 'there is no tier to change');
  await app.type('New tier', 'tier-4');
  assert.ok(propsOf(app.button('Confirm re-tier')).disabled, 'whichever tier is picked');
  await app.force('Confirm re-tier');
  assert.equal(sent().length, before, 'nothing more was sent');
}

test('KBT-OC4-S1, KBT-RM1-S3: a tier that was taken away stops Confirm; the form shows no tier and keeps its reason', async () => {
  const { app, theirs, sent } = await retierForm();
  theirs({ tier: null, version: 5 });
  await app.tick();
  await app.press('Confirm re-tier');
  assert.deepEqual(sent(), []);
  await noTierLeft(app, sent);
  await app.press('Cancel', app.button('Confirm re-tier').parentNode);
  assert.equal(app.button('Unlock to re-tier'), undefined, 'a re-tier is not offered again');
});

test('KBT-RM1-S3: a tier taken away that arrives with a conflict answer shows no tier; Save then sends only the edited field', async () => {
  const { app, server, theirs, sent } = await retierForm();
  theirs({ tier: null, version: 5 });
  await app.press('Confirm re-tier');
  assert.deepEqual(sent().map(([, tier, , version]) => [tier, version]), [['tier-3', 1]]);
  await noTierLeft(app, sent);
  await app.type('Title', 'Typed');
  await app.press('Save');
  assert.deepEqual(server.writes.at(-1), { op: 'update', id: 'L1', patch: { title: 'Typed' }, expected_version: 5 });
  assert.equal(propsOf(app.field('Reason (required)')).value, 'Because of this', 'Save keeps the reason too');
});

/* ================ KBT-OC3-S6: a move picker belongs to the board it was opened on ================ */

const OTHER_BOARD = 'The app switched to another board while this was open. The card was not moved.';
/** The open move picker, or null. */
const picker = () => {
  let el = anywhere((n) => n.nodeName === 'SPAN' && plain(n) === 'Move to…');
  while (el && el.style.position !== 'fixed') el = el.parentNode;
  return el || null;
};
/** The columns the open picker offers; its last button is Done. */
const offered = () => all(picker(), (n) => n.nodeName === 'BUTTON').slice(0, -1);
/** Long-press the card on the board; the time it takes is skipped. */
async function openPicker(title) {
  let el = all(document.body, (n) => n.nodeType === 1 && plain(n) === title).at(-1);
  while (!propsOf(el).onPointerDown) el = el.parentNode;
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 450 ? 0 : ms, ...rest);
  try { propsOf(el).onPointerDown({ clientX: 0, clientY: 0 }); } finally { globalThis.setTimeout = real; }
  await settle();
  assert.ok(picker()?.textContent.includes(title), 'the picker is open for that card');
}
/** Local, still connecting, and a live card with the id of the Local one. */
async function twinsOnLocal(options) {
  const { app, server, goLive } = await mountThenSwitch(options);
  const { id } = localCards()[0];
  server.cards.set(id, liveCard(id, 'Live twin'));
  return { app, servers: [server], title: 'Local one', go: goLive };
}
/** The live board, with a card that has the id of the Local one. */
async function twinsOnLive(go) {
  const { app, server } = await mountLive();
  const { id } = localCards()[0];
  server.cards.set(id, liveCard(id, 'Live twin'));
  await app.tick();
  return { app, servers: [server], title: 'Live twin', go: () => go(app) };
}
/** Two live boards that both have a card L1. */
async function twinsOnTwoServers() {
  const { app, server, other, moveAway } = await mountTwo();
  return { app, server, other, servers: [server, other], title: 'Live one', go: moveAway };
}
const BOARD_CHANGES = {
  'an automatic switch to the live board': () => twinsOnLocal(),
  'an automatic switch to a read-only live board': () => twinsOnLocal({ canWrite: false }),
  'a fallback to Local': () => twinsOnLive(fallBackToLocal),
  'a switch to another server in Settings': twinsOnTwoServers,
  'a disconnect in Settings': () => twinsOnLive(async (app) => {
    await app.click(anywhere((n) => propsOf(n).title === 'Settings'));
    await app.press('Connection', document.body);
    await app.press('Disconnect', document.body);
    assert.ok(app.shows('Local one'), 'the Local board is shown');
  }),
  'the Switch button': async () => {
    const server = testServer({ up: false });
    const app = await quietly(() => mount({ server }));
    const { id } = localCards()[0];
    server.cards.set(id, liveCard(id, 'Live twin'));
    await React.act(async () => { app.conn().notifyLocalEdited(); }); // so it does not switch by itself
    server.down = null;
    await app.tick();
    return { app, servers: [server], title: 'Local one', go: async () => {
      await app.press('Switch', document.body);
      assert.ok(app.shows('Live twin'), 'the live board is shown');
    } };
  },
};
for (const [change, prepare] of Object.entries(BOARD_CHANGES)) {
  test(`KBT-OC3-S6: after ${change} an open move picker moves nothing, and says why`, async () => {
    narrowScreen = true;
    const { app, servers, title, go } = await prepare();
    const columnsOf = () => localCards().map((c) => c.column_id);
    const before = columnsOf();
    await openPicker(title);
    await go();
    // The last column is not the one either card is in.
    if (picker() && offered().length) await app.click(offered().at(-1));
    assert.deepEqual(servers.flatMap((s) => s.writes), [], 'no live card was moved');
    assert.deepEqual(columnsOf(), before, 'no Local card was moved');
    assert.ok(picker()?.textContent.includes(title), 'the picker still names its card');
    assert.ok(picker().textContent.includes(OTHER_BOARD), 'it says why');
    assert.deepEqual(offered(), [], 'no column is offered');
    await app.press('Done', picker());
    assert.equal(picker(), null);
  });
}

test('KBT-OC3-S6: after a board change a new picker moves the card of the board that is shown', async () => {
  narrowScreen = true;
  const { app, server, other, go } = await twinsOnTwoServers();
  await openPicker('Live one');
  await go();
  await app.press('Done', picker());
  await openPicker('Other one');
  await app.press('Delivered', picker());
  assert.deepEqual(server.writes, []);
  assert.deepEqual(other.writes.map((w) => [w.op, w.id, w.patch.column_id]), [['move', 'L1', 'delivered']]);
});

test('KBT-OC3-S6: a new connection to the same server keeps the picker working', async () => {
  narrowScreen = true;
  const { app, server } = await twinsOnTwoServers();
  await openPicker('Live one');
  await app.connectTo(SERVER_URL, 'stand-in');
  assert.equal(app.connections(), 2, 'a new connection');
  await app.press('Delivered', picker());
  assert.deepEqual(server.writes.map((w) => [w.op, w.id, w.patch.column_id]), [['move', 'L1', 'delivered']]);
  assert.equal(picker(), null);
});

test('KBT-OC3-S6: a normal move on the Local board still works, and the picker closes', async () => {
  narrowScreen = true;
  const app = await mount();
  await openPicker('Local one');
  const target = store.snapshot().columns.at(-1);
  await app.click(offered().at(-1));
  assert.deepEqual(persisted().map((c) => c.column_id), [target.id]);
  assert.equal(picker(), null);
});

/* ================ KBT-RM1-S4: a move picker shows where the card is now ================ */

/** The columns marked as the card's own: those with the check mark. */
const marked = () => offered().filter((b) => all(b, (n) => n.nodeName === 'svg').length > 0).map(plain);
/** The picker for "Live one", which is in the column Created. */
async function livePicker() {
  narrowScreen = true;
  const { app, server } = await mountLive();
  await openPicker('Live one');
  assert.deepEqual([marked(), offered().map(plain)], [['Created'], ['Created', 'Delivered']]);
  return { app, server };
}

test('KBT-RM1-S4: a card moved by a poll while the picker is open is marked in its new column, and can be moved back', async () => {
  const { app, server } = await livePicker();
  server.cards.set('L1', liveCard('L1', 'Live one', { column_id: 'delivered', version: 5 }));
  await app.tick();
  assert.deepEqual([marked(), offered().map(plain)], [['Delivered'], ['Created', 'Delivered']]);
  await app.press('Created', picker());
  assert.deepEqual(server.writes.map((w) => [w.op, w.id, w.patch.column_id, w.expected_version]), [['move', 'L1', 'created', 5]]);
  assert.equal(picker(), null);
});

test('KBT-RM1-S4: pressing the column that a poll moved the card to sends nothing', async () => {
  const { app, server } = await livePicker();
  server.cards.set('L1', liveCard('L1', 'Live one', { column_id: 'delivered', version: 5 }));
  await app.tick();
  await app.press('Delivered', picker());
  assert.deepEqual(server.writes, []);
  assert.equal(picker(), null);
});

test('KBT-RM1-S4: when a poll no longer has the card, the picker offers no column and says so', async () => {
  const { app, server } = await livePicker();
  server.cards.delete('L1');
  await app.tick();
  assert.deepEqual(offered().map(plain), []);
  assert.ok(picker().textContent.includes('This card is no longer on the board. The card was not moved.'));
  await app.press('Done', picker());
  assert.equal(picker(), null);
  assert.deepEqual(server.writes, []);
});

test('KBT-RM1-S4: a Local card moved or deleted by Drive sync while the picker is open is followed too', async () => {
  narrowScreen = true;
  await mount();
  await openPicker('Local one');
  assert.deepEqual(marked(), ['To Do']);
  await theirs({ column_id: 'done' });
  await settle();
  assert.deepEqual(marked(), ['Done']);
  await React.act(async () => { store.delete(localCards()[0].id, { force: true }); });
  await settle();
  assert.deepEqual(offered().map(plain), []);
  assert.ok(picker().textContent.includes('This card is no longer on the board.'));
});

/* ================ KBT-RM1-S2: a drag belongs to the board it started on ================ */

const DROPPED_ELSEWHERE = 'The app switched to another board during the drag. The card was not changed.';
/** A drag event on `el`, which bubbles as in a browser. Returns whether it was accepted. */
async function dragEvent(type, el) {
  let [accepted, stopped] = [false, false];
  const e = { dataTransfer: { setData() {} }, preventDefault() { accepted = true; }, stopPropagation() { stopped = true; } };
  await React.act(async () => { for (let n = el; n && !stopped; n = n.parentNode) propsOf(n)[type]?.({ ...e, currentTarget: n }); });
  await settle();
  return accepted;
}
/** The element of a card that is dragged. */
const cardOf = (title) => {
  let el = all(document.body, (n) => n.nodeType === 1 && plain(n) === title).at(-1);
  while (el && propsOf(el).draggable === undefined) el = el.parentNode;
  assert.ok(el, `the board shows the card "${title}"`);
  return el;
};
async function startDrag(title) {
  const el = cardOf(title);
  assert.equal(propsOf(el).draggable, true);
  await dragEvent('onDragStart', el);
  assert.equal(propsOf(el).style.opacity, 0.35, 'the dragged card is marked');
  return el;
}
/** Let go over `el`: a browser drops only where the dragover was accepted, and tells the
 *  dragged element afterwards if it is still there. */
async function dropOn(el, source) {
  if (await dragEvent('onDragOver', el)) await dragEvent('onDrop', el);
  if (document.body.contains(source)) await dragEvent('onDragEnd', source);
}
const look = (el) => JSON.stringify(propsOf(el).style);
/** For each view: how to get there, a place to drop a card that is not there yet, and what that changes. */
const placeAt = (i) => all(document.body, (n) => propsOf(n).onDrop && propsOf(n).draggable === undefined).at(i);
const DRAG_VIEWS = {
  board: { go: () => {}, place: () => placeAt(-1), op: 'move', live: { column_id: 'delivered' }, local: { column_id: 'done' } },
  matrix: { go: (app) => showView(app, 'Matrix'), place: () => placeAt(3), op: 'update', live: { effort: 'low', impact: 'high' }, local: { effort: 'low', impact: 'high' } },
};
/** What was written to a server, without the order that a move also sends. */
const dragWrites = (server) => server.writes.map(({ op, id, patch: { order: _order, ...patch } }) => ({ op, id, patch }));

for (const [name, view] of Object.entries(DRAG_VIEWS)) {
  for (const [change, prepare] of Object.entries(BOARD_CHANGES)) {
    test(`KBT-RM1-S2: in the ${name} view a card dropped after ${change} changes nothing, and the app says why`, async () => {
      const { app, servers, title, go } = await prepare();
      await view.go(app);
      const before = JSON.stringify(localCards());
      const source = await startDrag(title);
      await dragEvent('onDragOver', view.place());
      await go();
      const twin = cardOf(title === 'Local one' ? 'Live twin' : title === 'Live twin' ? 'Local one' : 'Other one');
      const { opacity } = propsOf(twin).style;
      const place = view.place();
      const unmarked = look(place);
      await dragEvent('onDragOver', place);
      const hovered = look(place);
      await dropOn(place, source);
      assert.deepEqual(servers.flatMap((s) => s.writes), [], 'no live card was changed');
      assert.equal(JSON.stringify(localCards()), before, 'no Local card was changed');
      assert.ok(app.notice().includes(DROPPED_ELSEWHERE), `it says why (the app's notice: "${app.notice()}")`);
      assert.equal(opacity, 1, 'the card with the same id was not marked');
      assert.equal(hovered, unmarked, 'no place to drop was marked');
      assert.equal(look(place), unmarked);
    });
  }

  test(`KBT-RM1-S2: in the ${name} view a normal drag still works on the Local board`, async () => {
    const app = await mount();
    await view.go(app);
    const source = await startDrag('Local one');
    const place = view.place();
    const unmarked = look(place);
    await dragEvent('onDragOver', place);
    assert.notEqual(look(place), unmarked, 'the place to drop is marked');
    await dropOn(place, source);
    const [card] = persisted();
    assert.deepEqual(Object.fromEntries(Object.keys(view.local).map((k) => [k, card[k]])), view.local);
    assert.equal(propsOf(cardOf('Local one')).style.opacity, 1);
    assert.equal(look(view.place()), unmarked);
    assert.equal(app.notice(), '');
  });

  test(`KBT-RM1-S2: in the ${name} view a normal drag still works on a live board`, async () => {
    const { app, server } = await mountLive();
    await view.go(app);
    await dropOn(view.place(), await startDrag('Live one'));
    assert.deepEqual(dragWrites(server), [{ op: view.op, id: 'L1', patch: view.live }]);
    assert.equal(app.notice(), '');
  });

  test(`KBT-RM1-S2: in the ${name} view a drag goes on after a new connection to the same server`, async () => {
    const { app, server } = await twinsOnTwoServers();
    await view.go(app);
    const source = await startDrag('Live one');
    await app.connectTo(SERVER_URL, 'stand-in');
    assert.equal(app.connections(), 2, 'a new connection');
    await dropOn(view.place(), source);
    assert.deepEqual(dragWrites(server), [{ op: view.op, id: 'L1', patch: view.live }]);
  });

  test(`KBT-RM1-S2: in the ${name} view a drag that starts after a board change changes the card of the board that is shown`, async () => {
    const { app, server, other, go } = await twinsOnTwoServers();
    await view.go(app);
    await startDrag('Live one'); // never dropped
    await go();
    await dropOn(view.place(), await startDrag('Other one'));
    assert.deepEqual(server.writes, []);
    assert.deepEqual(dragWrites(other), [{ op: view.op, id: 'L1', patch: view.live }]);
  });
}

test('KBT-RM1-S2: a card dropped on another card moves there, but not after a board change', async () => {
  const { app, server, other, go } = await twinsOnTwoServers();
  for (const s of [server, other]) s.cards.set('L3', liveCard('L3', 'Live three', { column_id: 'delivered' }));
  await app.tick();
  await dropOn(cardOf('Live three'), await startDrag('Live one'));
  assert.deepEqual(dragWrites(server), [{ op: 'move', id: 'L1', patch: { column_id: 'delivered' } }]);
  const source = await startDrag('Live one');
  await go();
  await dropOn(cardOf('Live three'), source);
  assert.deepEqual([server.writes.length, other.writes], [1, []]);
  assert.ok(app.notice().includes(DROPPED_ELSEWHERE));
});

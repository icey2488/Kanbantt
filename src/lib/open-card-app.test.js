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
const localStorage = {
  getItem: (k) => data.get(k) ?? null,
  setItem: (k, v) => { if (storageFull && k === 'kanbantt_data_v1') throw new Error('storage is full'); data.set(k, String(v)); },
  removeItem: (k) => data.delete(k),
};
document.defaultView = {
  document, localStorage, HTMLIFrameElement: class {}, event: undefined,
  location: { origin: 'http://board.test', protocol: 'http:', search: '', hash: '', pathname: '/' },
  history: { replaceState() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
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
    return apply(cur, patch);
  });
  s.makeProvider = (hooks) => ({
    connect: async () => {
      await s.gate?.promise;
      if (s.down) throw failure(s.down, `server ${s.down}`);
      return { server: { name: 'Test server' }, capabilities: { canWrite, ...caps } };
    },
    disconnect() {},
    getBoard: guarded(hooks, () => ({ board: { columns: LIVE_COLUMNS, tags: ['live-tag'] } })),
    list: guarded(hooks, () => ({ cards: [...s.cards.values()].map((c) => ({ ...c })) })),
    cardUpdate: write(hooks, 'update', (cur, patch) => {
      const next = { ...cur, ...patch, version: cur.version + 1 };
      s.cards.set(cur.id, next);
      return { ...next };
    }),
    cardDelete: write(hooks, 'delete', (cur) => { s.cards.delete(cur.id); return { ok: true }; }),
    cardArchive: async () => { throw failure('escalation_unresolved', 'unresolved escalation'); },
  });
  return s;
}

/* ---------------- the mounted app ---------------- */

let mounted = null;
const propsOf = (el) => el[Object.keys(el).find((k) => k.startsWith('__reactProps$'))] || {};
const plain = (el) => el.textContent.trim();
const settle = () => React.act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => { setTimeout(r, 0); }); });

/** The app with local cards `local`; with a `server`, also connecting to it. */
async function mount({ local = ['Local one'], server = null } = {}) {
  data.clear();
  storageFull = false;
  store.load();
  store.tagCreate({ id: 'tag-local', name: 'local-tag', color: 'blue' });
  for (const title of local) store.create({ title, description: '', column_id: 'todo', priority: 'med', tags: [], checklist: [], startDate: '2026-01-01', dueDate: '2099-01-01' });
  if (server) localStorage.setItem('kanbantt_config', JSON.stringify({ mcp: { url: 'http://server.test/mcp' } }));
  const timers = new Set();
  let conn = null;
  globalThis.connectToTestServer = (createMcpConnection, o) => {
    conn = createMcpConnection({
      ...o, makeProvider: server.makeProvider,
      schedule: (fn, ms) => { const t = { fn, ms }; timers.add(t); return t; },
      cancel: (t) => timers.delete(t),
    });
    const notify = conn.notifyLocalEdited;
    conn.notifyLocalEdited = () => { server.edits += 1; notify(); };
    return conn;
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  mounted = async () => { await React.act(async () => root.unmount()); document.body.removeChild(container); };
  await React.act(async () => root.render(React.createElement(App)));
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
  return {
    server, modal, button, field, click, conn: () => conn,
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
afterEach(async () => { await mounted?.(); mounted = null; });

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

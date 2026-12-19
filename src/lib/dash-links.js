// Deep links for the dashboard, kept in the URL fragment (never sent to a
// server, never in a request log).
//
// What may appear in the address bar (spec "Private data"; review round 1):
//   - by default, only the tab name, enum filters and the map's numeric view:
//       #dash=architecture&stage=built&edges=data&z=1.25,40,-12
//   - component and group ids come from the imported snapshot and can name
//     private work, so they are written only when the user asks for a link
//     to share (buildDashHash(state, { share: true })):
//       #dash=components&c=CMP-INGEST&group=core
// Free text such as a search query is never put in a link. Reading a link
// accepts the id fields (the user opened a shared link on purpose), and
// anything else in the fragment is ignored, not echoed.

export const DASH_TABS = ['overview', 'components', 'architecture', 'governance', 'repos'];
export const STAGE_FILTERS = ['any', 'unknown', 'designed', 'built', 'merged', 'deployed', 'verified'];
export const ATTENTION_FILTERS = ['all', 'needs-me', 'blocked', 'stale'];
export const EDGE_FILTERS = ['all', 'runtime', 'data', 'work'];

const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;

export const DEFAULT_DASH_STATE = Object.freeze({
  tab: 'overview', component: null, stage: 'any', group: null, attention: 'all', edges: 'all', view: null,
});

const pickEnum = (v, list, d) => (list.includes(v) ? v : d);
const pickId = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : null);
const finite = (n) => typeof n === 'number' && Number.isFinite(n);

// A dashboard link is a fragment whose FIRST parameter is dash= (that is how
// buildDashHash writes it). A fragment that merely contains "&dash=" further
// on belongs to something else and is left alone (review round 2: an
// unrelated "#section&dash=overview" was read, then cleared in full).
export function parseDashHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  if (!raw.startsWith('dash=')) return null;
  const p = new URLSearchParams(raw);
  let view = null;
  const z = p.get('z');
  if (z && /^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(z)) {
    const [k, x, y] = z.split(',').map(Number);
    if (k >= 0.15 && k <= 4 && Math.abs(x) < 1e6 && Math.abs(y) < 1e6) view = { k, x, y };
  }
  return {
    tab: pickEnum(p.get('dash'), DASH_TABS, 'overview'),
    component: pickId(p.get('c')),
    stage: pickEnum(p.get('stage'), STAGE_FILTERS, 'any'),
    group: pickId(p.get('group')),
    attention: pickEnum(p.get('attn'), ATTENTION_FILTERS, 'all'),
    edges: pickEnum(p.get('edges'), EDGE_FILTERS, 'all'),
    view,
  };
}

export function buildDashHash(state, { share = false } = {}) {
  const s = { ...DEFAULT_DASH_STATE, ...state };
  const p = new URLSearchParams();
  p.set('dash', pickEnum(s.tab, DASH_TABS, 'overview'));
  if (share) {
    const c = pickId(s.component);
    if (c) p.set('c', c);
  }
  if (s.stage !== 'any') p.set('stage', pickEnum(s.stage, STAGE_FILTERS, 'any'));
  if (share) {
    const g = pickId(s.group);
    if (g) p.set('group', g);
  }
  if (s.attention !== 'all') p.set('attn', pickEnum(s.attention, ATTENTION_FILTERS, 'all'));
  if (s.edges !== 'all') p.set('edges', pickEnum(s.edges, EDGE_FILTERS, 'all'));
  const v = s.view;
  if (v && finite(v.k) && finite(v.x) && finite(v.y)) p.set('z', `${round(v.k, 3)},${round(v.x, 1)},${round(v.y, 1)}`);
  return `#${p.toString()}`;
}

const round = (n, d) => Number(Number(n).toFixed(d));

// Remove a dashboard fragment from the address bar, keeping path and query.
// Called when the user leaves the Dashboard tab, so a reload restores the
// stored view instead of reopening the dashboard (review round 1). A fragment
// that is not a dashboard link is left alone. Returns true when it changed.
export function clearDashHash(loc, hist) {
  if (!loc || !hist || !parseDashHash(loc.hash)) return false;
  hist.replaceState(hist.state ?? null, '', `${loc.pathname}${loc.search}`);
  return true;
}

// Outbound links to a source record (spec "Request"): https only, with no
// user name or password in the URL. Anything else is shown as plain text.
// The link opens with rel="noopener noreferrer", so no referrer is sent.
export function safeHref(url) {
  if (typeof url !== 'string' || url.length > 2048) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  return u.href;
}

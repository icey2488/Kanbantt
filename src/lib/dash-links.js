// Deep links for the dashboard, kept in the URL fragment (never sent to a
// server, never in a request log). Only enumerated values and id-shaped
// tokens are written or read: free text such as a search query is never put
// in a link, and anything else in the fragment is ignored, not echoed.
//
//   #dash=components&c=CMP-INGEST&stage=built&group=core&feed=stale&z=1.25,40,-12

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

export function parseDashHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  const p = new URLSearchParams(raw);
  if (!p.has('dash')) return null;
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

export function buildDashHash(state) {
  const s = { ...DEFAULT_DASH_STATE, ...state };
  const p = new URLSearchParams();
  p.set('dash', pickEnum(s.tab, DASH_TABS, 'overview'));
  const c = pickId(s.component);
  if (c) p.set('c', c);
  if (s.stage !== 'any') p.set('stage', pickEnum(s.stage, STAGE_FILTERS, 'any'));
  const g = pickId(s.group);
  if (g) p.set('group', g);
  if (s.attention !== 'all') p.set('attn', pickEnum(s.attention, ATTENTION_FILTERS, 'all'));
  if (s.edges !== 'all') p.set('edges', pickEnum(s.edges, EDGE_FILTERS, 'all'));
  if (s.view && Number.isFinite(s.view.k)) p.set('z', `${round(s.view.k, 3)},${round(s.view.x, 1)},${round(s.view.y, 1)}`);
  return `#${p.toString()}`;
}

const round = (n, d) => Number(Number(n).toFixed(d));

// Architecture map: deterministic layout, edge aggregation for collapsed
// groups, upstream/downstream tracing and decision impact. Pure functions —
// the SVG view (src/dashboard/ArchitectureView.jsx) only draws what comes out.
//
// Edge direction convention (also printed in the map legend):
//   runtime / data edges: from = producer or caller, to = consumer or callee.
//   work edges (from component.depends_on): from = prerequisite, to = the
//   component that waits on it. So "downstream" always means "affected next".

import { downstreamOf } from './dash-derive.js';
import { groupDepths, MAX_GROUP_DEPTH, EDGE_KINDS } from './dash-schema.js';

// Edge kinds for a map filter. `draw` is what the map shows; `trace` is what
// upstream/downstream tracing follows. An edge of unknown kind is drawn in
// "All" but never traced (review round 2: the view passed 'unknown' to the
// traversal, so an unrecognized edge joined the default trace).
export function edgeKindsFor(filter) {
  if (filter === 'all' || !EDGE_KINDS.includes(filter)) return { draw: [...EDGE_KINDS, 'unknown'], trace: [...EDGE_KINDS] };
  return { draw: [filter], trace: [filter] };
}

export const NODE_W = 172;
export const NODE_H = 58;
const PAD = 18;
const HEAD = 30;
const GAP = 22;
const MAX_COLS = 3;

// Every drawable edge: declared runtime/data/work edges plus work edges
// implied by depends_on (unless the same pair is already declared as work).
export function allEdges(snap) {
  const out = snap.edges.map((e) => ({ ...e }));
  const have = new Set(out.filter((e) => e.kind === 'work').map((e) => `${e.from}>${e.to}`));
  for (const c of snap.components) {
    for (const d of c.depends_on) {
      if (!have.has(`${d}>${c.id}`)) out.push({ from: d, to: c.id, kind: 'work', label: 'unblocks', planned: c.planned });
    }
  }
  return out;
}

// Group tree. A group whose parent chain loops (the validator refuses such a
// snapshot; this stays safe on any input) is placed at the top level instead
// of under its parent, so it is neither dropped from the map nor recursed
// into forever. So is a group nested deeper than MAX_GROUP_DEPTH (review
// round 2: a long acyclic chain overflowed the recursive layout); the
// validator warns about those. Layout recursion is therefore bounded by
// MAX_GROUP_DEPTH whatever the input.
function childrenOf(snap) {
  const groups = new Map(snap.groups.map((g) => [g.id, { group: g, groups: [], comps: [] }]));
  const roots = { group: null, groups: [], comps: [] };
  const depth = groupDepths(snap.groups);
  const nested = (g) => g.parent && groups.has(g.parent) && depth.get(g.id) <= MAX_GROUP_DEPTH;
  for (const g of snap.groups) (nested(g) ? groups.get(g.parent) : roots).groups.push(g.id);
  for (const c of snap.components) (groups.get(c.group) || roots).comps.push(c.id);
  return { groups, roots };
}

// Recursive box packing. A collapsed group is drawn as one node-sized box.
export function layout(snap, { collapsed = new Set() } = {}) {
  const { groups, roots } = childrenOf(snap);
  const nodes = new Map(); // id -> {id, kind, x, y, w, h, depth, group}
  const owner = new Map(); // component/group id -> visible ancestor id

  const visiting = new Set(); // recursion guard: a group is measured once per path
  function measure(entry, depth) {
    // Returns {w, h, place(x, y)}.
    const items = [
      ...entry.groups.filter((gid) => !visiting.has(gid)).map((gid) => {
        const g = groups.get(gid);
        if (collapsed.has(gid)) return { id: gid, kind: 'group', collapsed: true, w: NODE_W, h: NODE_H, inner: g };
        visiting.add(gid);
        const m = measure(g, depth + 1);
        visiting.delete(gid);
        return { id: gid, kind: 'group', collapsed: false, w: m.w, h: m.h, m };
      }),
      ...entry.comps.map((cid) => ({ id: cid, kind: 'component', w: NODE_W, h: NODE_H })),
    ];
    const cols = Math.max(1, Math.min(MAX_COLS, Math.ceil(Math.sqrt(items.length))));
    const rows = [];
    for (let i = 0; i < items.length; i += cols) rows.push(items.slice(i, i + cols));
    const rowH = rows.map((r) => Math.max(...r.map((i) => i.h)));
    const rowW = rows.map((r) => r.reduce((s, i) => s + i.w, 0) + GAP * (r.length - 1));
    // reduce, not spread: a large snapshot would exceed the argument limit.
    const innerW = rowW.reduce((m, x) => Math.max(m, x), NODE_W);
    const innerH = rowH.reduce((s, h) => s + h, 0) + GAP * Math.max(0, rows.length - 1);
    const isBox = entry.group !== null;
    const w = innerW + (isBox ? PAD * 2 : 0);
    const h = innerH + (isBox ? PAD + HEAD : 0);
    return {
      w, h,
      place(x0, y0, parentVisible) {
        let y = y0 + (isBox ? HEAD : 0);
        rows.forEach((row, ri) => {
          let x = x0 + (isBox ? PAD : 0);
          for (const it of row) {
            if (it.kind === 'component') {
              nodes.set(it.id, { id: it.id, kind: 'component', x, y, w: it.w, h: it.h, depth, group: entry.group?.id || null });
              owner.set(it.id, parentVisible || it.id);
            } else if (it.collapsed) {
              nodes.set(it.id, { id: it.id, kind: 'group', collapsed: true, x, y, w: it.w, h: it.h, depth, group: entry.group?.id || null });
              owner.set(it.id, parentVisible || it.id);
              // Everything inside a collapsed group is represented by it.
              const stack = [it.inner];
              const folded = new Set([it.id]);
              while (stack.length) {
                const e = stack.pop();
                for (const c of e.comps) owner.set(c, parentVisible || it.id);
                for (const g of e.groups) {
                  if (folded.has(g)) continue;
                  folded.add(g);
                  owner.set(g, parentVisible || it.id);
                  stack.push(groups.get(g));
                }
              }
            } else {
              nodes.set(it.id, { id: it.id, kind: 'group', collapsed: false, x, y, w: it.w, h: it.h, depth, group: entry.group?.id || null });
              owner.set(it.id, parentVisible || it.id);
              it.m.place(x, y, parentVisible);
            }
            x += it.w + GAP;
          }
          y += rowH[ri] + GAP;
        });
      },
    };
  }

  // Top level: lay groups out left to right so the system reads as a flow.
  const top = measure(roots, 0);
  top.place(0, 0, null);
  const all = [...nodes.values()];
  const width = all.reduce((m, n) => Math.max(m, n.x + n.w), 0);
  const height = all.reduce((m, n) => Math.max(m, n.y + n.h), 0);

  // Aggregate edges onto visible endpoints; drop self-loops created by folding.
  const agg = new Map();
  for (const e of allEdges(snap)) {
    const a = owner.get(e.from) || (nodes.has(e.from) ? e.from : null);
    const b = owner.get(e.to) || (nodes.has(e.to) ? e.to : null);
    if (!a || !b || a === b) continue;
    const key = `${a}>${b}>${e.kind}`;
    if (!agg.has(key)) agg.set(key, { from: a, to: b, kind: e.kind, labels: [], planned: true, members: [] });
    const g = agg.get(key);
    if (e.label && !g.labels.includes(e.label)) g.labels.push(e.label);
    g.planned = g.planned && e.planned === true;
    g.members.push(e);
  }
  const edges = [...agg.values()].map((e) => ({
    ...e,
    label: e.members.length > 1 ? `${e.labels[0] || e.kind} +${e.members.length - 1}` : (e.labels[0] || e.kind),
    path: edgePath(nodes.get(e.from), nodes.get(e.to)),
  }));
  return { nodes: all, edges, width, height, owner };
}

// Orthogonal-ish cubic from the right/bottom side of `a` to the left/top of `b`.
export function edgePath(a, b) {
  if (!a || !b) return null;
  const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  const bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const horizontal = Math.abs(bc.x - ac.x) >= Math.abs(bc.y - ac.y);
  let p1;
  let p2;
  if (horizontal) {
    const dir = bc.x >= ac.x ? 1 : -1;
    p1 = { x: ac.x + dir * a.w / 2, y: ac.y };
    p2 = { x: bc.x - dir * b.w / 2, y: bc.y };
    const mx = (p1.x + p2.x) / 2;
    return { d: `M${p1.x},${p1.y} C${mx},${p1.y} ${mx},${p2.y} ${p2.x},${p2.y}`, mid: { x: mx, y: (p1.y + p2.y) / 2 } };
  }
  const dir = bc.y >= ac.y ? 1 : -1;
  p1 = { x: ac.x, y: ac.y + dir * a.h / 2 };
  p2 = { x: bc.x, y: bc.y - dir * b.h / 2 };
  const my = (p1.y + p2.y) / 2;
  return { d: `M${p1.x},${p1.y} C${p1.x},${my} ${p2.x},${my} ${p2.x},${p2.y}`, mid: { x: (p1.x + p2.x) / 2, y: my } };
}

// BFS over component-level edges. kinds: which edge kinds to follow. An
// unknown-kind edge is never followed, even if a caller lists 'unknown'.
export function trace(snap, id, direction, kinds = EDGE_KINDS) {
  const edges = allEdges(snap).filter((e) => e.kind !== 'unknown' && kinds.includes(e.kind));
  const next = new Map();
  for (const e of edges) {
    const [a, b] = direction === 'upstream' ? [e.to, e.from] : [e.from, e.to];
    if (!next.has(a)) next.set(a, []);
    next.get(a).push(b);
  }
  const seen = new Set();
  const queue = [id];
  while (queue.length) {
    const cur = queue.shift();
    for (const n of next.get(cur) || []) if (!seen.has(n) && n !== id) { seen.add(n); queue.push(n); }
  }
  return [...seen];
}

// Nodes a decision touches: what it names directly, plus what that unblocks.
export function decisionImpact(snap, request) {
  const direct = request.affects.filter((a) => snap.components.some((c) => c.id === a));
  return { direct, downstream: downstreamOf(snap, direct) };
}

// Fit a world-rect into a viewport, with margin. Returns {x, y, k}.
export function fitView(world, viewport, margin = 24) {
  const w = Math.max(1, world.width);
  const h = Math.max(1, world.height);
  const k = Math.max(0.15, Math.min(2, Math.min((viewport.width - margin * 2) / w, (viewport.height - margin * 2) / h)));
  return { k, x: (viewport.width - w * k) / 2, y: (viewport.height - h * k) / 2 };
}

// Zoom around a screen point, clamped.
export function zoomAt(view, factor, px, py, min = 0.15, max = 4) {
  const k = Math.max(min, Math.min(max, view.k * factor));
  const f = k / view.k;
  return { k, x: px - (px - view.x) * f, y: py - (py - view.y) * f };
}

// Semantic zoom level shown in the toolbar: system -> subsystem -> component.
export function zoomLevel(k) {
  if (k < 0.45) return 'system';
  if (k < 0.9) return 'subsystem';
  return 'component';
}

// Text search over component ids, names, owners and aliases. Runs in memory;
// the query is never written to the URL or storage.
export function searchComponents(snap, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  return snap.components.filter((c) => [c.id, c.name, c.owner, c.purpose, ...c.aliases.cards, ...c.aliases.branches, ...c.aliases.packets]
    .filter(Boolean).some((v) => String(v).toLowerCase().includes(q))).map((c) => c.id);
}

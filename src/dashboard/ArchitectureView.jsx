import { useMemo, useRef, useState, useEffect, useCallback } from 'react';
import { ZoomIn, ZoomOut, Maximize2, List, Network, ChevronRight, ChevronDown, ArrowUpLeft, ArrowDownRight, X } from 'lucide-react';
import { useTheme, F, useNarrow } from '../theme.js';
import { layout, trace, fitView, zoomAt, zoomLevel, searchComponents, allEdges, edgeKindsFor } from '../lib/dash-graph.js';
import { lifecycle } from '../lib/dash-derive.js';
import { Btn, Pill, Muted, Select } from './ui.jsx';

const EDGE_STYLE = {
  runtime: { dash: '', key: 'ice', label: 'runtime call' },
  data: { dash: '6 4', key: 'mint', label: 'data flow' },
  work: { dash: '2 4', key: 'amber', label: 'work dependency' },
  // An edge kind this reader does not know (a newer snapshot minor): drawn,
  // never read as one of the kinds above.
  unknown: { dash: '1 3', key: 'textMuted', label: 'unknown kind' },
};

export default function ArchitectureView({
  snap, now, matches, selected, onOpenComponent, highlight, onClearHighlight,
  mapState, setMapState,
}) {
  const C = useTheme();
  const narrow = useNarrow(900);
  const wrapRef = useRef(null);
  const svgRef = useRef(null);
  const [size, setSize] = useState({ width: 800, height: 520 });
  const [query, setQuery] = useState(''); // in memory only; never in the URL
  const [traceDir, setTraceDir] = useState(null);
  const { collapsed, edges: edgeFilter, view, list } = mapState;
  const collapsedSet = useMemo(() => new Set(collapsed), [collapsed]);
  const L = useMemo(() => layout(snap, { collapsed: collapsedSet }), [snap, collapsedSet]);
  // Unknown-kind edges are drawn in "All" but never traced (edgeKindsFor).
  const { draw: kinds, trace: traceKinds } = useMemo(() => edgeKindsFor(edgeFilter), [edgeFilter]);
  const hits = useMemo(() => new Set(searchComponents(snap, query)), [snap, query]);
  const traced = useMemo(() => (selected && traceDir ? new Set(trace(snap, selected, traceDir, traceKinds)) : null), [snap, selected, traceDir, traceKinds]);
  const stageOf = useMemo(() => Object.fromEntries(snap.components.map((c) => [c.id, lifecycle(c, now).stage])), [snap, now]);
  const compById = useMemo(() => Object.fromEntries(snap.components.map((c) => [c.id, c])), [snap]);
  const groupById = useMemo(() => Object.fromEntries(snap.groups.map((g) => [g.id, g])), [snap]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([e]) => setSize({ width: Math.max(280, e.contentRect.width), height: Math.max(320, e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [list]);

  const setView = useCallback((v) => setMapState((m) => ({ ...m, view: typeof v === 'function' ? v(m.view) : v })), [setMapState]);
  const fit = useCallback(() => setView(fitView(L, size)), [L, size, setView]);
  useEffect(() => { if (!view) fit(); }, [view, fit]);
  const v = view || fitView(L, size);
  const level = zoomLevel(v.k);

  // Bring a node into view (search, decision highlight, deep link).
  const focusNode = useCallback((id) => {
    const owner = L.owner.get(id) || id;
    const n = L.nodes.find((x) => x.id === owner);
    if (!n) return;
    const k = Math.max(v.k, 0.95);
    setView({ k, x: size.width / 2 - (n.x + n.w / 2) * k, y: size.height / 2 - (n.y + n.h / 2) * k });
  }, [L, v.k, size, setView]);
  useEffect(() => { if (highlight?.direct?.[0]) focusNode(highlight.direct[0]); }, [highlight]); // eslint-disable-line react-hooks/exhaustive-deps

  // Pointer pan + pinch zoom. Two active pointers = pinch around their midpoint.
  const pts = useRef(new Map());
  const last = useRef(null);
  const onPointerDown = (e) => {
    if (e.target.closest?.('[data-node]')) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    last.current = null;
  };
  const onPointerMove = (e) => {
    if (!pts.current.has(e.pointerId)) return;
    const prev = pts.current.get(e.pointerId);
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const rect = svgRef.current.getBoundingClientRect();
    if (pts.current.size === 1) {
      setView((cur) => { const b = cur || v; return { ...b, x: b.x + e.clientX - prev.x, y: b.y + e.clientY - prev.y }; });
    } else if (pts.current.size === 2) {
      const [a, b] = [...pts.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top };
      if (last.current) setView((cur) => zoomAt(cur || v, dist / last.current, mid.x, mid.y));
      last.current = dist;
    }
  };
  const onPointerUp = (e) => { pts.current.delete(e.pointerId); last.current = null; };
  // The wheel listener is attached once per SVG element (it only exists in map
  // mode) and reads the current view through a ref, instead of being removed
  // and re-added on every render (review round 1).
  const vRef = useRef(v);
  useEffect(() => { vRef.current = v; });
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      setView((cur) => zoomAt(cur || vRef.current, Math.exp(-e.deltaY * 0.0015), e.clientX - rect.left, e.clientY - rect.top));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [setView, list]);
  const onKeyDown = (e) => {
    const step = 60;
    const map = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (map[e.key] && e.target === svgRef.current) { e.preventDefault(); setView({ ...v, x: v.x + map[e.key][0], y: v.y + map[e.key][1] }); }
    else if (e.key === '+' || e.key === '=') setView(zoomAt(v, 1.2, size.width / 2, size.height / 2));
    else if (e.key === '-') setView(zoomAt(v, 1 / 1.2, size.width / 2, size.height / 2));
    else if (e.key === '0') fit();
  };

  const toggleGroup = (id) => setMapState((m) => ({ ...m, collapsed: m.collapsed.includes(id) ? m.collapsed.filter((x) => x !== id) : [...m.collapsed, id] }));
  const zoomToGroup = (n) => {
    const k = Math.min(2, Math.max(0.5, Math.min((size.width - 40) / n.w, (size.height - 40) / n.h)));
    setView({ k, x: size.width / 2 - (n.x + n.w / 2) * k, y: size.height / 2 - (n.y + n.h / 2) * k });
  };

  const emphasis = (id) => {
    if (highlight && (highlight.direct.includes(id) || highlight.direct.some((d) => L.owner.get(d) === id))) return 'decision';
    if (highlight && (highlight.downstream.includes(id) || highlight.downstream.some((d) => L.owner.get(d) === id))) return 'affected';
    if (traced && traced.has(id)) return 'traced';
    if (query && hits.has(id)) return 'hit';
    return null;
  };
  const dimmed = (id) => {
    const c = compById[id];
    if (c && !matches(id)) return true;
    if (traced && id !== selected && !traced.has(id)) return true;
    if (query && hits.size && !hits.has(id) && compById[id]) return true;
    return false;
  };

  const toolbar = (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
      <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a component"
        aria-label="Find a component on the map"
        onKeyDown={(e) => { if (e.key === 'Enter' && hits.size) focusNode([...hits][0]); }}
        style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 7, padding: '6px 9px', fontFamily: F.body, fontSize: 12.5, minHeight: 32, width: narrow ? '100%' : 200 }} />
      <Select label="Edges" value={edgeFilter} onChange={(x) => setMapState((m) => ({ ...m, edges: x }))}
        options={[{ value: 'all', label: 'All' }, { value: 'runtime', label: 'Runtime' }, { value: 'data', label: 'Data flow' }, { value: 'work', label: 'Work deps' }]} />
      {!list && <>
        <Btn small onClick={() => setView(zoomAt(v, 1.25, size.width / 2, size.height / 2))} title="Zoom in"><ZoomIn size={13} /></Btn>
        <Btn small onClick={() => setView(zoomAt(v, 0.8, size.width / 2, size.height / 2))} title="Zoom out"><ZoomOut size={13} /></Btn>
        <Btn small onClick={fit} title="Fit to screen"><Maximize2 size={13} /> Fit</Btn>
        <Btn small onClick={() => { setMapState((m) => ({ ...m, collapsed: [], edges: 'all', view: null })); setTraceDir(null); setQuery(''); onClearHighlight?.(); }} title="Reset map">Reset</Btn>
        <Pill title="Semantic zoom level">{level}</Pill>
      </>}
      <span style={{ flex: 1 }} />
      <Btn small pressed={!!list} onClick={() => setMapState((m) => ({ ...m, list: !m.list }))} title={list ? 'Show map' : 'Show as list'}>
        {list ? <><Network size={13} /> Map</> : <><List size={13} /> List</>}
      </Btn>
    </div>
  );

  const selBar = (selected || highlight) && (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8, fontFamily: F.body, fontSize: 12.5, color: C.textMuted }}>
      {highlight && <><Pill tone="bad">decision {highlight.id}</Pill><Muted>touches {highlight.direct.length}, affects {highlight.downstream.length} downstream</Muted><Btn small onClick={onClearHighlight} title="Clear decision highlight"><X size={12} /></Btn></>}
      {selected && <>
        <span>Trace from <b style={{ color: C.text }}>{compById[selected]?.name || selected}</b>:</span>
        <Btn small pressed={traceDir === 'upstream'} onClick={() => setTraceDir(traceDir === 'upstream' ? null : 'upstream')} title="Highlight what this depends on or is fed by"><ArrowUpLeft size={12} /> Upstream</Btn>
        <Btn small pressed={traceDir === 'downstream'} onClick={() => setTraceDir(traceDir === 'downstream' ? null : 'downstream')} title="Highlight what this feeds or unblocks"><ArrowDownRight size={12} /> Downstream</Btn>
        {traced && <Muted>{traced.size} node{traced.size === 1 ? '' : 's'}</Muted>}
      </>}
    </div>
  );

  if (list) {
    const edges = allEdges(snap).filter((e) => kinds.includes(e.kind));
    return (
      <div>
        {toolbar}{selBar}
        <ul aria-label="Components and their connections" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
          {snap.components.filter((c) => matches(c.id) && (!query || hits.has(c.id))).map((c) => {
            const out = edges.filter((e) => e.from === c.id);
            const inc = edges.filter((e) => e.to === c.id);
            const em = emphasis(c.id);
            return (
              <li key={c.id} style={{ background: C.surface, border: `1px solid ${em === 'decision' ? C.coral : em ? C.amber : C.border}`, borderRadius: 8, padding: 10 }}>
                <button type="button" onClick={() => onOpenComponent(c.id)} style={{ background: 'none', border: 'none', padding: 0, color: C.ice, cursor: 'pointer', fontFamily: F.body, fontSize: 14 }}>{c.name || c.id}</button>
                <span style={{ marginLeft: 8 }}><Pill>{groupById[c.group]?.label || 'ungrouped'}</Pill> <Pill>{stageOf[c.id] || 'stage unknown'}</Pill> {c.planned && <Pill tone="plan">planned</Pill>}</span>
                <div style={{ fontFamily: F.body, fontSize: 12.5, color: C.textMuted, marginTop: 4 }}>
                  {out.length > 0 && <div>Out: {out.map((e) => `${e.label || e.kind} → ${compById[e.to]?.name || e.to} (${e.kind}${e.planned ? ', planned' : ''})`).join('; ')}</div>}
                  {inc.length > 0 && <div>In: {inc.map((e) => `${compById[e.from]?.name || e.from} → ${e.label || e.kind} (${e.kind}${e.planned ? ', planned' : ''})`).join('; ')}</div>}
                  {!out.length && !inc.length && <div>No connections of this kind.</div>}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  const groups = L.nodes.filter((n) => n.kind === 'group' && !n.collapsed).sort((a, b) => a.depth - b.depth);
  const leaves = L.nodes.filter((n) => n.kind === 'component' || n.collapsed);
  const color = (key) => C[key];

  return (
    <div>
      {toolbar}{selBar}
      <div ref={wrapRef} style={{ position: 'relative', height: narrow ? '62vh' : 'calc(100vh - 290px)', minHeight: 360, border: `1px solid ${C.border}`, borderRadius: 10, background: C.surface, overflow: 'hidden', touchAction: 'none' }}>
        <svg ref={svgRef} width={size.width} height={size.height} tabIndex={0} role="application"
          aria-label="Architecture map. Arrow keys pan, plus and minus zoom, 0 fits. Tab moves between components; Enter opens one."
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
          onKeyDown={onKeyDown}
          style={{ display: 'block', cursor: 'grab', outline: 'none' }}>
          <defs>
            {Object.entries(EDGE_STYLE).map(([k, s]) => (
              <marker key={k} id={`arr-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" fill={color(s.key)} />
              </marker>
            ))}
          </defs>
          <g transform={`translate(${v.x},${v.y}) scale(${v.k})`}>
            {groups.map((n) => {
              const g = groupById[n.id];
              return (
                <g key={n.id}>
                  <rect x={n.x} y={n.y} width={n.w} height={n.h} rx={12} fill={`${C.ice}08`} stroke={C.border} strokeWidth={1 / Math.max(0.5, v.k)} />
                  <g data-node={n.id} role="button" tabIndex={0} aria-label={`Collapse group ${g?.label || n.id}`} style={{ cursor: 'pointer' }}
                    onClick={() => toggleGroup(n.id)} onDoubleClick={() => zoomToGroup(n)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleGroup(n.id); } }}>
                    <rect x={n.x + 6} y={n.y + 4} width={Math.min(n.w - 12, 220)} height={22} fill="transparent" />
                    <text x={n.x + 12} y={n.y + 20} fill={C.textMuted} fontFamily={F.mono} fontSize={level === 'system' ? 22 : 12}>
                      ▾ {g?.label || n.id}
                    </text>
                  </g>
                </g>
              );
            })}
            {L.edges.filter((e) => kinds.includes(e.kind) && e.path).map((e) => {
              const st = EDGE_STYLE[e.kind];
              const faded = (traced && !(traced.has(e.to) || traced.has(e.from) || e.from === selected || e.to === selected)) || dimmed(e.from) || dimmed(e.to);
              return (
                <g key={`${e.from}>${e.to}>${e.kind}`} opacity={faded ? 0.15 : (e.planned ? 0.55 : 0.9)}>
                  <path d={e.path.d} fill="none" stroke={color(st.key)} strokeWidth={1.4} strokeDasharray={e.planned ? '10 6' : st.dash} markerEnd={`url(#arr-${e.kind})`} />
                  {level !== 'system' && (
                    <text x={e.path.mid.x} y={e.path.mid.y - 4} textAnchor="middle" fill={color(st.key)} fontFamily={F.mono} fontSize={10}
                      stroke={C.surface} strokeWidth={3} paintOrder="stroke">{e.label}{e.planned ? ' (planned)' : ''}</text>
                  )}
                </g>
              );
            })}
            {leaves.map((n) => {
              const c = compById[n.id];
              const g = groupById[n.id];
              const stage = c ? stageOf[n.id] : null;
              const em = emphasis(n.id);
              const ring = em === 'decision' ? C.coral : em === 'affected' ? C.amber : em === 'traced' ? C.frost : em === 'hit' ? C.ice : (selected === n.id ? C.ice : C.borderHi);
              const planned = c?.planned;
              const label = c ? (c.name || c.id) : `${g?.label || n.id} (collapsed)`;
              return (
                <g key={n.id} data-node={n.id} role="button" tabIndex={0} opacity={dimmed(n.id) ? 0.3 : 1}
                  aria-label={c ? `${label}, ${stage || 'stage unknown'}${planned ? ', planned' : ''}${em === 'decision' ? ', touched by decision' : em === 'affected' ? ', affected downstream' : ''}` : `Expand group ${label}`}
                  onClick={() => (c ? onOpenComponent(n.id) : toggleGroup(n.id))}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (c) onOpenComponent(n.id); else toggleGroup(n.id); } }}
                  style={{ cursor: 'pointer' }}>
                  <rect x={n.x} y={n.y} width={n.w} height={n.h} rx={9} fill={c ? C.bgGrain : `${C.ice}14`}
                    stroke={ring} strokeWidth={em || selected === n.id ? 2.5 : 1.2} strokeDasharray={planned ? '6 4' : ''} />
                  {c && <rect x={n.x} y={n.y} width={5} height={n.h} rx={2} fill={stage === 'verified' || stage === 'deployed' ? C.mint : stage ? C.ice : C.textDim} />}
                  <text x={n.x + 14} y={n.y + 24} fill={C.text} fontFamily={F.body} fontSize={13.5}>{trunc(label, 22)}</text>
                  <text x={n.x + 14} y={n.y + 42} fill={C.textMuted} fontFamily={F.mono} fontSize={10}>
                    {c ? `${stage || 'unknown'}${planned ? ' · planned' : ''}` : 'group ▸ click to expand'}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
        <Legend C={C} narrow={narrow} />
      </div>
      <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {snap.groups.filter((g) => !g.parent).map((g) => (
          <Btn small key={g.id} onClick={() => toggleGroup(g.id)} pressed={collapsedSet.has(g.id)} title={`${collapsedSet.has(g.id) ? 'Expand' : 'Collapse'} ${g.label || g.id}`}>
            {collapsedSet.has(g.id) ? <ChevronRight size={12} /> : <ChevronDown size={12} />} {g.label || g.id}
          </Btn>
        ))}
      </div>
    </div>
  );
}

function Legend({ C, narrow }) {
  return (
    <div style={{ position: 'absolute', left: 10, bottom: 10, background: `${C.bgGrain}ee`, border: `1px solid ${C.border}`, borderRadius: 8, padding: '6px 9px', fontFamily: F.mono, fontSize: 10, color: C.textMuted, display: 'grid', gap: 3, pointerEvents: 'none', maxWidth: narrow ? 180 : 'none' }}>
      {Object.entries(EDGE_STYLE).map(([k, s]) => (
        <span key={k} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <svg width="26" height="6" aria-hidden="true"><line x1="0" y1="3" x2="26" y2="3" stroke={C[s.key]} strokeWidth="2" strokeDasharray={s.dash} /></svg>{s.label}
        </span>
      ))}
      <span>dashed box = planned · arrow = direction of flow</span>
      <span><span style={{ color: C.coral }}>■</span> decision · <span style={{ color: C.amber }}>■</span> affected</span>
    </div>
  );
}

const trunc = (s, n) => { const v = String(s ?? ''); return v.length > n ? `${v.slice(0, n - 1)}…` : v; };

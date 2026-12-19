// Dashboard shell: data source, shared filters, sub-views, deep links.
//
// Data rules (see docs/DASHBOARD.md):
//   - Nothing loads until the user picks a source: the labeled synthetic demo,
//     or a snapshot file they import. No feed is fetched from here.
//   - An imported snapshot lives in memory. It is kept on this device only if
//     the user ticks "Remember on this device" (opt-in), and cleared by Forget.
//   - Live board asks (escalations and the owner tag from the board already on
//     screen) are added only when the user turns that on, and only while the
//     board is connected. The opt-in lives in memory for this visit and is
//     dropped when the board disconnects, so it never carries over to another
//     connection. That path is read-only: it never resolves anything.
//   - The URL fragment carries the tab, filter enums and the map view only.
//     Component and group ids from the snapshot go into a link only through
//     "Copy link" (an explicit share). Search text never does.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Upload, FlaskConical, RefreshCw, Trash2, AlertTriangle, Info, Search, Link2 } from 'lucide-react';
import { useTheme, F, useNarrow } from '../theme.js';
import { parseSnapshotText, validateSnapshot } from '../lib/dash-schema.js';
import { lifecycle, sourceHealth, waitingOnMe, staleWork, componentSummary, groupAncestors } from '../lib/dash-derive.js';
import { decisionImpact } from '../lib/dash-graph.js';
import { parseDashHash, buildDashHash, DEFAULT_DASH_STATE, DASH_TABS } from '../lib/dash-links.js';
import { requestsFromBoard } from '../lib/dash-adapters.js';
import { sanitizeError } from '../lib/dash-redact.js';
import { demoSnapshot } from '../lib/dash-demo.js';
import { Btn, Pill, Muted, Select, Empty, Card } from './ui.jsx';
import { ago } from './format.js';
import OverviewView from './OverviewView.jsx';
import ComponentsView, { ComponentDetail } from './ComponentsView.jsx';
import ArchitectureView from './ArchitectureView.jsx';
import GovernanceView from './GovernanceView.jsx';
import ReposView from './ReposView.jsx';

const K_SOURCE = 'kanbantt:dash:source:v1';
const K_SNAPSHOT = 'kanbantt:dash:snapshot:v1';
const K_LAST = 'kanbantt:dash:last-visit:v1';
// Earlier builds persisted the live-board opt-in here; it is now in memory
// only, and the old key is removed on load.
const K_LIVE_LEGACY = 'kanbantt:dash:live-board:v1';
const K_OWNER_TAG = 'kanbantt:dash:owner-tag:v1';

const read = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const write = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked: stay in memory */ } };

// Last-visit writes are deferred one tick and cancelled if the view mounts
// again at once. React StrictMode mounts, unmounts and remounts on first load;
// without this the dev/preview build recorded "visited now" immediately and
// the changes panel was always empty (review round 1).
const pendingVisit = new Map();

const TAB_LABEL = { overview: 'Overview', components: 'Components', architecture: 'Architecture', governance: 'Governance', repos: 'Repositories' };

export default function DashboardView({ liveCards, liveActive, initialSource }) {
  const C = useTheme();
  const narrow = useNarrow(900);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 60000); return () => clearInterval(t); }, []);

  // ---- source -------------------------------------------------------------
  const [source, setSource] = useState(() => initialSource ?? read(K_SOURCE)); // 'demo' | 'import' | null
  const [demoRev, setDemoRev] = useState(1);
  const [imported, setImported] = useState(() => {
    const stored = read(K_SNAPSHOT);
    if (!stored) return null;
    const r = validateSnapshot(stored);
    return r.ok ? { snapshot: r.snapshot, warnings: r.warnings, remembered: true, at: Date.now() } : null;
  });
  const [importError, setImportError] = useState(null);
  const [remember, setRemember] = useState(() => !!read(K_SNAPSHOT));
  const fileRef = useRef(null);
  const boardConnected = liveCards != null;
  const [liveOn, setLiveOn] = useState(false);
  const [ownerTag, setOwnerTag] = useState(() => read(K_OWNER_TAG) || 'needs-me');
  useEffect(() => write(K_SOURCE, source), [source]);
  useEffect(() => write(K_LIVE_LEGACY, null), []);
  // Dropping the connection drops the opt-in: a later connection (possibly to
  // another board) has to be opted into again.
  useEffect(() => { if (!boardConnected) setLiveOn(false); }, [boardConnected]);
  useEffect(() => write(K_OWNER_TAG, ownerTag === 'needs-me' ? null : ownerTag), [ownerTag]);

  const demo = useMemo(() => (source === 'demo' ? validateSnapshot(demoSnapshot(demoRev, now)) : null), [source, demoRev, now]);
  const baseSnap = source === 'demo' ? demo?.snapshot : source === 'import' ? imported?.snapshot : null;
  const warnings = source === 'demo' ? demo?.warnings || [] : imported?.warnings || [];

  // Live board overlay: opt-in, read-only, only while connected.
  const snap = useMemo(() => {
    if (!baseSnap) return null;
    if (!liveOn || !boardConnected) return baseSnap;
    if (!liveActive) {
      return { ...baseSnap, sources: [...baseSnap.sources, { id: 'live-board', label: 'Live board (reconnecting)', mode: 'live', status: 'missing', covers: ['requests'], fetched_at: null }] };
    }
    // A card maps to a component through the component's card aliases or the
    // snapshot's own card rows ({ id, component }).
    const cardComp = new Map(baseSnap.cards.filter((k) => k.component).map((k) => [k.id, k.component]));
    const componentFor = (card) => baseSnap.components.find((c) => c.aliases.cards.includes(card.id))?.id || cardComp.get(card.id) || null;
    const extra = requestsFromBoard(liveCards || [], { ownerTag, owner: baseSnap.owner.id, componentFor });
    const liveSource = { id: 'live-board', label: 'Live board (escalations and owner tag)', mode: 'live', status: 'ok', covers: ['requests'], fetched_at: new Date(now).toISOString(), stale_after_hours: 1 };
    const merged = validateSnapshot({
      ...baseSnap,
      requests: [...baseSnap.requests, ...extra],
      sources: [...baseSnap.sources, liveSource],
      data_class: baseSnap.data_class === 'live' ? 'live' : 'mixed',
    });
    if (merged.ok) return merged.snapshot;
    // Report failure, don't hide it: the snapshot stays as imported and the
    // live feed shows as an error with the reason.
    return { ...baseSnap, sources: [...baseSnap.sources, { ...liveSource, status: 'error', error: `live board asks not added: ${sanitizeError(merged.errors[0] || 'validation failed')}` }] };
  }, [baseSnap, liveOn, boardConnected, liveActive, liveCards, ownerTag, now]);

  const onFile = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    const r = parseSnapshotText(await f.text());
    if (!r.ok) { setImportError(r.errors.map((x) => sanitizeError(x))); return; }
    setImportError(null);
    setImported({ snapshot: r.snapshot, warnings: r.warnings, remembered: remember, at: Date.now() });
    if (remember) write(K_SNAPSHOT, r.snapshot);
    setSource('import');
  };
  const forget = () => { write(K_SNAPSHOT, null); setImported(null); setRemember(false); setSource(null); };
  const toggleRemember = (on) => {
    setRemember(on);
    if (on && imported) write(K_SNAPSHOT, imported.snapshot);
    if (!on) write(K_SNAPSHOT, null);
  };

  // ---- last visit ---------------------------------------------------------
  const lastKey = `${K_LAST}:${source || 'none'}`;
  // The demo starts "three days after your last visit" so the panel has
  // something to show on first load. Real sources start empty.
  const initialVisit = (key, src) => read(key)?.at || (src === 'demo' ? new Date(Date.now() - 3 * 86400000).toISOString() : null);
  const [visit, setVisit] = useState(() => ({ key: lastKey, at: initialVisit(lastKey, source) }));
  if (visit.key !== lastKey) setVisit({ key: lastKey, at: initialVisit(lastKey, source) });
  const lastVisit = visit.at;
  // Leaving the dashboard (or switching source) records the visit.
  useEffect(() => {
    clearTimeout(pendingVisit.get(lastKey));
    pendingVisit.delete(lastKey);
    return () => {
      const at = new Date().toISOString();
      pendingVisit.set(lastKey, setTimeout(() => { pendingVisit.delete(lastKey); write(lastKey, { at }); }, 0));
    };
  }, [lastKey]);
  const markSeen = () => { const at = new Date().toISOString(); setVisit({ key: lastKey, at }); write(lastKey, { at }); };

  // ---- view state + deep links -------------------------------------------
  const [ds, setDs] = useState(() => ({ ...DEFAULT_DASH_STATE, ...(parseDashHash(typeof location !== 'undefined' ? location.hash : '') || {}) }));
  const [mapState, setMapState] = useState(() => ({ collapsed: [], edges: ds.edges || 'all', view: ds.view || null, list: false }));
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(null);
  const [linkNote, setLinkNote] = useState(null);
  const loaded = !!snap;
  const linkState = { ...ds, edges: mapState.edges, view: ds.tab === 'architecture' ? mapState.view : null };
  // The address bar follows the view only once a snapshot is loaded (nothing
  // is written while the dashboard is empty), and never carries ids.
  useEffect(() => {
    if (!loaded || typeof history === 'undefined') return;
    const h = buildDashHash({ ...ds, edges: mapState.edges, view: ds.tab === 'architecture' ? mapState.view : null });
    if (location.hash !== h) history.replaceState(history.state ?? null, '', `${location.pathname}${location.search}${h}`);
  }, [loaded, ds, mapState.edges, mapState.view]);
  useEffect(() => {
    const onHash = () => {
      const p = parseDashHash(location.hash);
      if (!p) return;
      // The address bar never carries ids, so a fragment without them keeps
      // the current selection instead of clearing it.
      setDs((cur) => ({ ...cur, ...p, component: p.component ?? cur.component, group: p.group ?? cur.group }));
      // Back/forward to a map link restores its edge filter and view too.
      setMapState((m) => ({ ...m, edges: p.edges, view: p.view || m.view }));
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  // Sharing ids is an explicit action: the link with the selected component
  // and group goes to the clipboard (or is shown to copy by hand); the
  // address bar is not changed.
  const copyLink = async () => {
    const url = `${location.origin}${location.pathname}${location.search}${buildDashHash(linkState, { share: true })}`;
    try { await navigator.clipboard.writeText(url); setLinkNote({ ok: true, url }); }
    catch { setLinkNote({ ok: false, url }); }
  };
  const setTab = (tab) => setDs((s) => ({ ...s, tab }));
  const openComponent = useCallback((id) => setDs((s) => ({ ...s, component: id })), []);
  const closeComponent = useCallback(() => setDs((s) => ({ ...s, component: null })), []);
  const showOnMap = useCallback((id) => { setDs((s) => ({ ...s, tab: 'architecture', component: id })); }, []);
  const showDecision = useCallback((req) => {
    if (!snap) return;
    const impact = decisionImpact(snap, req);
    setHighlight({ id: req.id, ...impact });
    setDs((s) => ({ ...s, tab: 'architecture', component: impact.direct[0] || null }));
  }, [snap]);

  // ---- shared filters -----------------------------------------------------
  const matchSet = useMemo(() => {
    if (!snap) return new Set();
    const q = query.trim().toLowerCase();
    const mine = ds.attention === 'needs-me' ? new Set(waitingOnMe(snap, now).mine.flatMap((r) => r.affects)) : null;
    const stale = ds.attention === 'stale' ? new Set(staleWork(snap, now).filter((x) => x.kind === 'component').map((x) => x.id)) : null;
    const groupOf = (c) => groupAncestors(snap, c.group);
    return new Set(snap.components.filter((c) => {
      if (q && ![c.id, c.name, c.owner, c.purpose].filter(Boolean).some((v) => String(v).toLowerCase().includes(q))) return false;
      if (ds.group && !groupOf(c).includes(ds.group)) return false;
      if (ds.stage !== 'any') { const st = lifecycle(c, now).stage; if ((st || 'unknown') !== ds.stage) return false; }
      if (mine && !mine.has(c.id)) return false;
      if (stale && !stale.has(c.id)) return false;
      if (ds.attention === 'blocked' && !componentSummary(snap, c, now).blockers.length) return false;
      return true;
    }).map((c) => c.id));
  }, [snap, query, ds.group, ds.stage, ds.attention, now]);
  const matches = useCallback((id) => matchSet.has(id), [matchSet]);
  const filtersOn = !!query || ds.group || ds.stage !== 'any' || ds.attention !== 'all';

  // ---- no source yet ------------------------------------------------------
  const fileInput = <input ref={fileRef} type="file" accept="application/json,.json" onChange={onFile} style={{ display: 'none' }} aria-hidden="true" tabIndex={-1} />;
  const pad = narrow ? '16px max(16px, env(safe-area-inset-right)) 48px max(16px, env(safe-area-inset-left))' : '22px 28px 60px';
  if (!snap) {
    return (
      <main style={{ padding: pad, maxWidth: 760 }}>
        {fileInput}
        <h1 style={{ fontFamily: F.display, fontWeight: 400, fontSize: 28, color: C.text, margin: '6px 0 8px' }}>Dashboard</h1>
        <p style={{ fontFamily: F.body, fontSize: 14, color: C.textMuted, lineHeight: 1.5 }}>
          The dashboard shows what is waiting on you, what is being built, how it fits together and what changed. It reads a snapshot you import; it does not connect to anything by itself.
        </p>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', margin: '16px 0' }}>
          <Btn tone="primary" onClick={() => fileRef.current?.click()} title="Import a snapshot file"><Upload size={14} /> Import snapshot</Btn>
          <Btn onClick={() => { setDemoRev(1); setSource('demo'); }} title="Load invented demo data"><FlaskConical size={14} /> Load demo data</Btn>
        </div>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontFamily: F.body, fontSize: 13, color: C.textMuted }}>
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember an imported snapshot on this device
        </label>
        {importError && <ImportError C={C} errors={importError} />}
        <p style={{ fontFamily: F.body, fontSize: 12.5, color: C.textDim, marginTop: 18 }}>
          Snapshot format: docs/DASHBOARD-SNAPSHOT-SPEC.md. The demo is invented and labeled as such everywhere it shows.
        </p>
      </main>
    );
  }

  const health = sourceHealth(snap, now);
  const troubled = health.filter((s) => s.status === 'error' || s.status === 'missing' || s.stale);
  const component = ds.component && snap.components.some((c) => c.id === ds.component) ? ds.component : null;

  return (
    <main style={{ padding: pad }}>
      {fileInput}
      {snap.data_class !== 'live' && (
        <div role="note" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 12px', borderRadius: 8, marginBottom: 12, background: `${C.frost}16`, border: `1px solid ${C.frost}55`, fontFamily: F.body, fontSize: 12.5, color: C.text }}>
          <FlaskConical size={14} color={C.frost} />
          {snap.data_class === 'synthetic'
            ? <span><b>Demo data.</b> Everything here is invented to show how the dashboard works. Revision {snap.revision || 1}.</span>
            : <span><b>Mixed data.</b> Some sources are live and some are simulated; each source below says which.</span>}
        </div>
      )}

      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
        <h1 style={{ fontFamily: F.display, fontWeight: 400, fontSize: 26, color: C.text, margin: 0, marginRight: 'auto' }}>{snap.title || 'Dashboard'}</h1>
        <Muted>snapshot {ago(snap.generated_at, now)} old</Muted>
        {source === 'demo' && (demoRev === 1
          ? <Btn small tone="primary" onClick={() => setDemoRev(2)} title="Refresh: load the next demo revision"><RefreshCw size={12} /> Refresh</Btn>
          : <Btn small onClick={() => setDemoRev(1)} title="Go back to the first demo revision"><RefreshCw size={12} /> Restart demo</Btn>)}
        <Btn small onClick={() => fileRef.current?.click()} title={source === 'import' ? 'Import a newer snapshot' : 'Import a snapshot'}><Upload size={12} /> {source === 'import' ? 'Import newer' : 'Import'}</Btn>
        {source === 'import' && (
          <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontFamily: F.body, fontSize: 12, color: C.textMuted }}>
            <input type="checkbox" checked={remember} onChange={(e) => toggleRemember(e.target.checked)} /> Remember on this device
          </label>
        )}
        <Btn small onClick={copyLink} title="Copy a link to this view, including the selected component and group"><Link2 size={12} /> Copy link</Btn>
        <Btn small onClick={forget} title="Unload the snapshot and forget it on this device"><Trash2 size={12} /> {source === 'demo' ? 'Close demo' : 'Forget'}</Btn>
      </div>
      {linkNote && (
        <div role="status" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '0 0 12px', fontFamily: F.body, fontSize: 12.5, color: C.textMuted }}>
          {linkNote.ok ? 'Link copied. It names the selected component and group; share it only with people who may see them.' : 'Copy this link by hand. It names the selected component and group:'}
          {!linkNote.ok && <input readOnly value={linkNote.url} aria-label="Link to this view" onFocus={(e) => e.target.select()} style={{ flex: '1 1 260px', fontFamily: F.mono, fontSize: 11, background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 5, padding: '3px 6px' }} />}
          <Btn small onClick={() => setLinkNote(null)} title="Dismiss">OK</Btn>
        </div>
      )}
      {importError && <ImportError C={C} errors={importError} />}

      <details style={{ marginBottom: 12 }} open={troubled.length > 0 && !narrow}>
        <summary style={{ cursor: 'pointer', fontFamily: F.body, fontSize: 12.5, color: troubled.length ? C.amber : C.textMuted, display: 'flex', alignItems: 'center', gap: 6 }}>
          {troubled.length ? <AlertTriangle size={13} /> : <Info size={13} />}
          {health.length} source{health.length === 1 ? '' : 's'}{troubled.length ? `, ${troubled.length} need attention` : ', all fresh'}{warnings.length ? ` · ${warnings.length} snapshot warning${warnings.length === 1 ? '' : 's'}` : ''}
        </summary>
        <div style={{ display: 'grid', gridTemplateColumns: narrow ? '1fr' : 'repeat(auto-fill, minmax(260px, 1fr))', gap: 8, marginTop: 8 }}>
          {health.map((s) => (
            <Card key={s.id} style={{ padding: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                <span style={{ fontFamily: F.body, fontSize: 12.5, color: C.text }}>{s.label || s.id}</span>
                <Pill tone={s.mode === 'live' ? 'info' : s.mode === 'synthetic' ? 'plan' : 'neutral'}>{s.mode}</Pill>
              </div>
              <div style={{ marginTop: 4, display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                <Pill tone={s.status === 'ok' ? 'ok' : s.status === 'partial' ? 'warn' : 'bad'}>{s.status}</Pill>
                {s.stale && s.status !== 'missing' && <Pill tone="warn">stale</Pill>}
                <Muted>{s.age_hours == null ? 'fetch time unknown' : s.clock_skew ? 'fetch time is ahead of this clock' : `${s.age_hours}h old`}</Muted>
              </div>
              {s.coverage && <div><Muted>{s.coverage}</Muted></div>}
              {s.error && <div><Muted style={{ color: C.coral }}>{sanitizeError(s.error, 300)}</Muted></div>}
            </Card>
          ))}
        </div>
        {warnings.length > 0 && (
          <ul style={{ fontFamily: F.mono, fontSize: 11, color: C.textMuted, margin: '8px 0 0', paddingLeft: 18 }}>
            {warnings.slice(0, 20).map((w) => <li key={w}>{w}</li>)}
          </ul>
        )}
        {/* Capability gate: offered only while a board is connected over MCP.
            Disconnecting turns it off. */}
        {boardConnected && (
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 10, fontFamily: F.body, fontSize: 12.5, color: C.textMuted }}>
          <input type="checkbox" checked={liveOn} onChange={(e) => setLiveOn(e.target.checked)} />
          Add asks from the live board (escalations and cards tagged
          <input value={ownerTag} onChange={(e) => setOwnerTag(e.target.value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40))} aria-label="Owner tag"
            style={{ width: 110, background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 5, padding: '2px 6px', fontFamily: F.mono, fontSize: 11.5 }} />)
          {liveOn && !liveActive && <Pill tone="warn">board reconnecting</Pill>}
        </label>
        )}
      </details>

      <nav aria-label="Dashboard sections" style={{ display: 'flex', gap: 4, overflowX: 'auto', borderBottom: `1px solid ${C.border}`, marginBottom: 12 }}>
        {DASH_TABS.map((t) => (
          <button key={t} type="button" onClick={() => setTab(t)} aria-current={ds.tab === t ? 'page' : undefined}
            style={{
              padding: '8px 12px', minHeight: 38, background: 'transparent', border: 'none', borderBottom: `2px solid ${ds.tab === t ? C.ice : 'transparent'}`,
              color: ds.tab === t ? C.text : C.textMuted, fontFamily: F.body, fontSize: 13.5, cursor: 'pointer', whiteSpace: 'nowrap',
            }}>{TAB_LABEL[t]}</button>
        ))}
      </nav>

      <div role="search" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
        <span style={{ position: 'relative', flex: narrow ? '1 1 100%' : '0 1 240px' }}>
          <Search size={13} color={C.textDim} style={{ position: 'absolute', left: 8, top: 9 }} />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter components" aria-label="Filter components by name, id or owner"
            style={{ width: '100%', boxSizing: 'border-box', background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 7, padding: '6px 9px 6px 26px', fontFamily: F.body, fontSize: 12.5, minHeight: 32 }} />
        </span>
        <Select label="Stage" value={ds.stage} onChange={(v) => setDs((s) => ({ ...s, stage: v }))}
          options={['any', 'unknown', 'designed', 'built', 'merged', 'deployed', 'verified'].map((v) => ({ value: v, label: v }))} />
        <Select label="Group" value={ds.group || ''} onChange={(v) => setDs((s) => ({ ...s, group: v || null }))}
          options={[{ value: '', label: 'all' }, ...snap.groups.map((g) => ({ value: g.id, label: g.label || g.id }))]} />
        <Select label="Show" value={ds.attention} onChange={(v) => setDs((s) => ({ ...s, attention: v }))}
          options={[{ value: 'all', label: 'everything' }, { value: 'needs-me', label: 'waiting on me' }, { value: 'blocked', label: 'blocked' }, { value: 'stale', label: 'stale' }]} />
        {filtersOn && <Btn small onClick={() => { setQuery(''); setDs((s) => ({ ...s, stage: 'any', group: null, attention: 'all' })); }} title="Clear filters">Clear</Btn>}
        {filtersOn && <Muted>{matchSet.size} of {snap.components.length} components</Muted>}
      </div>

      {ds.tab === 'overview' && <OverviewView snap={snap} now={now} lastVisit={lastVisit} onMarkSeen={markSeen} onOpenComponent={openComponent} onShowDecision={showDecision} matches={matches} />}
      {ds.tab === 'components' && <ComponentsView snap={snap} now={now} matches={matches} onOpenComponent={openComponent} selected={component} />}
      {ds.tab === 'architecture' && (
        <ArchitectureView snap={snap} now={now} matches={matches} selected={component} onOpenComponent={openComponent}
          highlight={highlight} onClearHighlight={() => setHighlight(null)} mapState={mapState} setMapState={setMapState} />
      )}
      {ds.tab === 'governance' && <GovernanceView snap={snap} now={now} matches={matches} onOpenComponent={openComponent} />}
      {ds.tab === 'repos' && <ReposView snap={snap} now={now} matches={matches} onOpenComponent={openComponent} />}
      {snap.components.length === 0 && <Empty>This snapshot has no components.</Empty>}

      {component && <ComponentDetail snap={snap} now={now} id={component} onClose={closeComponent} onOpenComponent={openComponent} onShowOnMap={showOnMap} />}
    </main>
  );
}

function ImportError({ C, errors }) {
  return (
    <div role="alert" style={{ margin: '10px 0', padding: '8px 12px', borderRadius: 8, border: `1px solid ${C.coral}66`, background: `${C.coral}12`, fontFamily: F.body, fontSize: 12.5, color: C.text }}>
      <b>Snapshot not loaded.</b> Nothing was changed.
      <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{errors.slice(0, 8).map((e) => <li key={e}>{e}</li>)}</ul>
    </div>
  );
}

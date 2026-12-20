import { useMemo, useEffect, useRef } from 'react';
import { X, MapPin } from 'lucide-react';
import { useTheme, F, useNarrow } from '../theme.js';
import { componentSummary, formatAge, dependents, classifyBranch } from '../lib/dash-derive.js';
import { Section, Pill, Card, Empty, Btn, Muted, Stat, StageTrack, Severity, SourceLink } from './ui.jsx';
import { fmtDate, ago, STAGE_TONE } from './format.js';

// "+?" marks a count that may be low: some evidence for that phase could not
// be classified or placed (spec "ReviewRow"). Each phase carries its own mark.
const roundsLabel = (n, partial) => (n == null ? null : `${n}${partial ? '+?' : ''}`);
const partialHint = (r, phase) => (r.partial[phase] ? `Partial: ${r.partial_reasons[phase].join('; ')}` : undefined);

export default function ComponentsView({ snap, now, matches, onOpenComponent, selected }) {
  const C = useTheme();
  const narrow = useNarrow(900);
  const rows = useMemo(() => snap.components.filter((c) => matches(c.id)).map((c) => ({ c, s: componentSummary(snap, c, now) })), [snap, now, matches]);
  if (!rows.length) return <Empty>No components match the current filters.</Empty>;

  if (narrow) {
    return (
      <div style={{ display: 'grid', gap: 8 }}>
        {rows.map(({ c, s }) => (
          <Card key={c.id} onClick={() => onOpenComponent(c.id)} selected={selected === c.id} label={`Open ${c.name || c.id}`}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: F.mono, fontSize: 10.5, color: C.textDim }}>{c.id}</div>
                <div style={{ fontFamily: F.body, fontSize: 14.5, color: C.text }}>{c.name || c.id}</div>
              </div>
              <Pill tone={STAGE_TONE[s.life.stage] || 'neutral'}>{s.life.stage || 'stage unknown'}</Pill>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 10 }}>
              <Stat label="Owner" value={c.owner || null} />
              <Stat label="In stage" value={s.life.time_in_stage_ms == null ? null : formatAge(s.life.time_in_stage_ms)} />
              <Stat label="Rounds (design / impl)" value={s.rounds.design == null ? null : `${roundsLabel(s.rounds.design, s.rounds.partial.design)} / ${roundsLabel(s.rounds.implementation, s.rounds.partial.implementation)}`} />
              <Stat label="Tests" value={s.tests.status === 'unknown' ? null : s.tests.status} tone={s.tests.status === 'fail' ? 'bad' : s.tests.status === 'pass' ? 'ok' : undefined} />
            </div>
            <div style={{ marginTop: 8 }}><Severity counts={s.findings.counts} /></div>
          </Card>
        ))}
      </div>
    );
  }

  const th = { textAlign: 'left', fontFamily: F.mono, fontSize: 10, fontWeight: 500, color: C.textDim, textTransform: 'uppercase', letterSpacing: '0.05em', padding: '8px 10px', borderBottom: `1px solid ${C.border}`, whiteSpace: 'nowrap' };
  const td = { padding: '9px 10px', borderBottom: `1px solid ${C.border}`, fontFamily: F.body, fontSize: 13, color: C.text, verticalAlign: 'top' };
  return (
    <div style={{ overflowX: 'auto', border: `1px solid ${C.border}`, borderRadius: 10, background: C.surface }}>
      <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 1040 }}>
        <caption style={{ position: 'absolute', left: -9999 }}>Components with lifecycle, review and test status</caption>
        <thead><tr>
          <th style={th}>Component</th><th style={th}>Owner</th><th style={th}>Stage</th><th style={th}>In stage</th>
          <th style={th}>Next milestone</th><th style={th}>Rounds (design / impl)</th><th style={th}>Open findings</th>
          <th style={th}>Tests</th><th style={th}>Blockers</th><th style={th}>Last activity</th>
        </tr></thead>
        <tbody>
          {rows.map(({ c, s }) => (
            <tr key={c.id} tabIndex={0} onClick={() => onOpenComponent(c.id)}
              onKeyDown={(e) => { if (e.key === 'Enter') onOpenComponent(c.id); }}
              aria-label={`Open ${c.name || c.id}`}
              style={{ cursor: 'pointer', background: selected === c.id ? C.surfaceHi : 'transparent' }}>
              <td style={td}>
                <div>{c.name || c.id}{c.planned && <span style={{ marginLeft: 6 }}><Pill tone="plan">planned</Pill></span>}</div>
                <div style={{ fontFamily: F.mono, fontSize: 10.5, color: C.textDim }}>{c.id}</div>
              </td>
              <td style={td}>{c.owner || <Muted>unknown</Muted>}</td>
              <td style={td}><Pill tone={STAGE_TONE[s.life.stage] || 'neutral'}>{s.life.stage || 'unknown'}</Pill>{s.life.gaps.length > 0 && <div><Muted>gap: {s.life.gaps.join(', ')}</Muted></div>}</td>
              <td style={td}>{s.life.time_in_stage_ms == null ? <Muted>unknown</Muted> : formatAge(s.life.time_in_stage_ms)}</td>
              <td style={td}>{c.next_milestone ? <>{c.next_milestone.label}<div><Muted>{c.next_milestone.due ? `due ${fmtDate(c.next_milestone.due)}` : 'no date'}</Muted></div></> : <Muted>none recorded</Muted>}</td>
              <td style={td}>{s.rounds.design == null ? <Muted>unknown</Muted> : (
                <span title={[partialHint(s.rounds, 'design'), partialHint(s.rounds, 'implementation')].filter(Boolean).join(' · ') || undefined}>
                  {roundsLabel(s.rounds.design, s.rounds.partial.design)} / {roundsLabel(s.rounds.implementation, s.rounds.partial.implementation)}
                </span>
              )}</td>
              <td style={td}><Severity counts={s.findings.counts} /></td>
              <td style={td}>{s.tests.status === 'unknown' ? <Muted>unknown</Muted> : <Pill tone={s.tests.status === 'pass' ? 'ok' : s.tests.status === 'fail' ? 'bad' : 'neutral'}>{s.tests.status}</Pill>}</td>
              <td style={td}>{s.blockers.length ? <Pill tone="warn">{s.blockers.length}</Pill> : <Muted>none</Muted>}</td>
              <td style={td}>{s.last_activity ? <>{ago(s.last_activity.at, now)} ago<div><Muted>{s.last_activity.what}</Muted></div></> : <Muted>none on record</Muted>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Detail drawer, shared by every view (Overview, Components, Architecture).
export function ComponentDetail({ snap, now, id, onClose, onOpenComponent, onShowOnMap }) {
  const C = useTheme();
  const narrow = useNarrow(900);
  const ref = useRef(null);
  const c = snap.components.find((x) => x.id === id);
  const s = useMemo(() => (c ? componentSummary(snap, c, now) : null), [snap, c, now]);
  const usedBy = useMemo(() => (c ? [...(dependents(snap).get(c.id) || [])] : []), [snap, c]);
  useEffect(() => { ref.current?.focus(); }, [id]);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  if (!c) return null;
  const nameOf = (x) => snap.components.find((k) => k.id === x)?.name || x;
  const link = (x) => (
    <button type="button" key={x} onClick={() => onOpenComponent(x)} style={{ background: 'none', border: 'none', color: C.ice, cursor: 'pointer', padding: 0, fontFamily: F.body, fontSize: 13 }}>{nameOf(x)}</button>
  );

  return (
    <aside ref={ref} tabIndex={-1} role="dialog" aria-modal="false" aria-label={`${c.name || c.id} details`}
      style={{
        position: 'fixed', top: narrow ? 0 : 67, right: 0, bottom: 0, width: narrow ? '100%' : 520, zIndex: 30,
        background: C.bgGrain, borderLeft: `1px solid ${C.border}`, boxShadow: C.shadow, overflowY: 'auto', outline: 'none',
        padding: narrow ? '16px max(16px, env(safe-area-inset-right)) 32px max(16px, env(safe-area-inset-left))' : '20px 22px 40px',
      }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
        <div>
          <div style={{ fontFamily: F.mono, fontSize: 11, color: C.textDim }}>{c.id}{c.group ? ` · ${snap.groups.find((g) => g.id === c.group)?.label || c.group}` : ''}</div>
          <h2 style={{ margin: '2px 0 4px', fontFamily: F.display, fontWeight: 400, fontSize: 24, color: C.text }}>{c.name || c.id}</h2>
          <div style={{ fontFamily: F.body, fontSize: 13.5, color: C.textMuted }}>{c.purpose || 'No purpose recorded.'}</div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <Btn small onClick={() => onShowOnMap(c.id)} title="Show on map"><MapPin size={12} /></Btn>
          <Btn small onClick={onClose} title="Close details"><X size={12} /></Btn>
        </div>
      </div>

      <div style={{ margin: '14px 0' }}><StageTrack life={s.life} /></div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 12, marginBottom: 18 }}>
        <Stat label="Owner" value={c.owner || null} />
        <Stat label="Stage" value={s.life.stage} />
        <Stat label="In stage" value={s.life.time_in_stage_ms == null ? null : formatAge(s.life.time_in_stage_ms)} />
        <Stat label="Design rounds" value={roundsLabel(s.rounds.design, s.rounds.partial.design)} hint={partialHint(s.rounds, 'design') || 'Distinct design revisions reviewed'} />
        <Stat label="Impl. rounds" value={roundsLabel(s.rounds.implementation, s.rounds.partial.implementation)} hint={partialHint(s.rounds, 'implementation') || 'Distinct implementation revisions reviewed'} />
        <Stat label="Tests" value={s.tests.status === 'unknown' ? null : `${s.tests.status}${s.tests.failed ? ` (${s.tests.failed} failing)` : ''}`} tone={s.tests.status === 'fail' ? 'bad' : s.tests.status === 'pass' ? 'ok' : undefined} />
        <Stat label="Next milestone" value={c.next_milestone ? `${c.next_milestone.label}${c.next_milestone.due ? `, ${fmtDate(c.next_milestone.due)}` : ''}` : null} />
        <Stat label="Last activity" value={s.last_activity ? `${ago(s.last_activity.at, now)} ago` : null} />
        <Stat label="Feeds" value={`reviews ${s.rounds.feed}`} tone={s.rounds.feed === 'ok' ? undefined : 'warn'} />
      </div>

      <Section id="cd-blockers" title="Blockers and asks" count={s.blockers.length}>
        {s.blockers.length === 0 ? <Muted>None recorded.</Muted> : s.blockers.map((b) => (
          <div key={`${b.kind}${b.id}`} style={{ fontFamily: F.body, fontSize: 13, color: C.text, padding: '3px 0' }}>
            <Pill tone="warn">{b.kind === 'dependency' ? 'needs' : 'ask'}</Pill> {b.kind === 'dependency' ? link(b.id) : b.label}
          </div>
        ))}
      </Section>

      <Section id="cd-deps" title="Dependencies">
        <div style={{ fontFamily: F.body, fontSize: 13, color: C.textMuted, display: 'grid', gap: 4 }}>
          <div>Needs: {c.depends_on.length ? c.depends_on.map((d, i) => <span key={d}>{i ? ', ' : ''}{link(d)}</span>) : 'nothing recorded'}</div>
          <div>Used by: {usedBy.length ? usedBy.map((d, i) => <span key={d}>{i ? ', ' : ''}{link(d)}</span>) : 'nothing recorded'}</div>
        </div>
      </Section>

      <Section id="cd-rounds" title="Review rounds" right={(s.rounds.partial.design || s.rounds.partial.implementation) ? <Pill tone="warn">partial</Pill> : null}>
        {s.rounds.design == null ? <Muted>Unknown: no review feed in this snapshot.</Muted> : (
          <>
            {[['design', s.rounds.design_rounds], ['implementation', s.rounds.implementation_rounds]].map(([phase, list]) => (
              <div key={phase} style={{ marginBottom: 8 }}>
                <div style={{ fontFamily: F.mono, fontSize: 10.5, color: C.textDim, textTransform: 'uppercase' }}>
                  {phase}: {roundsLabel(list.length, s.rounds.partial[phase])}
                  {s.rounds.partial[phase] && <span style={{ textTransform: 'none', marginLeft: 6 }}><Pill tone="warn" title={partialHint(s.rounds, phase)}>partial</Pill></span>}
                </div>
                {s.rounds.partial[phase] && <div><Muted>{s.rounds.partial_reasons[phase].join('; ')}</Muted></div>}
                {list.map((r, i) => (
                  <div key={r.key} style={{ fontFamily: F.body, fontSize: 12.5, color: C.text, padding: '2px 0' }}>
                    Round {i + 1} · {r.artifact ? <><code style={{ fontFamily: F.mono }}>{r.artifact}</code> </> : null}revision <code style={{ fontFamily: F.mono }}>{r.revision}</code> · {fmtDate(r.first_at)} · {r.seats.length} reviewer{r.seats.length === 1 ? '' : 's'} ({r.seats.join(', ')})
                  </div>
                ))}
              </div>
            ))}
            {s.rounds.excluded.length > 0 && (
              <details>
                <summary style={{ fontFamily: F.body, fontSize: 12, color: C.textMuted, cursor: 'pointer' }}>{s.rounds.excluded.length} rows not counted</summary>
                {s.rounds.excluded.map((e, i) => (
                  <div key={i} style={{ fontFamily: F.mono, fontSize: 11, color: C.textMuted, padding: '2px 0' }}>{fmtDate(e.row.at)} · {e.row.seat || '?'} · {e.reason}</div>
                ))}
              </details>
            )}
          </>
        )}
      </Section>

      <Section id="cd-findings" title="Open findings" right={<Severity counts={s.findings.counts} />}>
        {s.findings.rows.length === 0 ? <Muted>{s.findings.counts ? 'None open.' : 'Unknown: no findings feed.'}</Muted> : s.findings.rows.map((f) => (
          <div key={f.id} style={{ fontFamily: F.body, fontSize: 12.5, color: C.text, padding: '3px 0' }}>
            <Pill tone={f.severity === 'critical' || f.severity === 'high' ? 'bad' : 'neutral'}>{f.severity}</Pill> {f.summary || f.id} <Muted>· {f.disposition} · {fmtDate(f.at)}</Muted>
          </div>
        ))}
      </Section>

      <Section id="cd-links" title="Cards, branches and docs">
        <div style={{ display: 'grid', gap: 6, fontFamily: F.body, fontSize: 13, color: C.text }}>
          {s.cards.map((k) => <div key={k.id}><Pill>card</Pill> {k.title || k.id} <Muted>· {k.column || 'column unknown'}</Muted></div>)}
          {s.branches.map(({ repo, branch }) => (
            <div key={`${repo.id}${branch.name}`}><Pill tone="info">branch</Pill> <code style={{ fontFamily: F.mono, fontSize: 12 }}>{repo.name || repo.id}:{branch.name}</code> <Muted>· {classifyBranch(branch)}{branch.pr ? ` · PR ${branch.pr}` : ''}</Muted></div>
          ))}
          {s.docs.map((d) => <div key={d.id || d.path}><Pill tone="plan">doc</Pill> {d.title || d.path} <Muted>· {d.repo}:{d.path}</Muted></div>)}
          {!s.cards.length && !s.branches.length && !s.docs.length && <Muted>None linked.</Muted>}
        </div>
      </Section>

      <Section id="cd-trail" title="Evidence trail" count={s.activity.length}>
        {s.activity.length === 0 ? <Muted>No dated evidence.</Muted> : (
          <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {s.activity.slice(0, 40).map((a, i) => (
              <li key={i} style={{ display: 'flex', gap: 10, padding: '4px 0', borderBottom: `1px solid ${C.border}`, fontFamily: F.body, fontSize: 12.5, color: C.text }}>
                <span style={{ fontFamily: F.mono, fontSize: 10.5, color: C.textDim, minWidth: 92 }}>{fmtDate(a.at)}</span>
                <span style={{ flex: 1 }}>{a.what}{a.ref ? <Muted> · {a.ref}</Muted> : null}</span>
                {a.source && <SourceLink source={{ source: a.source }} />}
              </li>
            ))}
          </ol>
        )}
      </Section>
    </aside>
  );
}

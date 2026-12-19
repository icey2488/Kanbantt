import { useMemo } from 'react';
import { AlertTriangle, MapPin, ArrowRight } from 'lucide-react';
import { useTheme, F, useNarrow } from '../theme.js';
import { waitingOnMe, changesSince, staleWork, componentSummary, formatAge } from '../lib/dash-derive.js';
import { Section, Pill, Card, Empty, Btn, Muted, SourceLink } from './ui.jsx';
import { fmtDate, ago, STAGE_TONE } from './format.js';

export default function OverviewView({ snap, now, lastVisit, onMarkSeen, onOpenComponent, onShowDecision, matches }) {
  const C = useTheme();
  const narrow = useNarrow(900);
  const w = useMemo(() => waitingOnMe(snap, now), [snap, now]);
  const changes = useMemo(() => changesSince(snap, lastVisit, now), [snap, lastVisit, now]);
  const stale = useMemo(() => staleWork(snap, now), [snap, now]);
  const building = useMemo(() => snap.components
    .filter((c) => matches(c.id))
    .map((c) => ({ c, s: componentSummary(snap, c, now) }))
    .filter(({ s }) => s.life.stage !== 'verified' && s.last_activity && now - Date.parse(s.last_activity.at) < 7 * 86400000)
    .sort((a, b) => Date.parse(b.s.last_activity.at) - Date.parse(a.s.last_activity.at)), [snap, now, matches]);
  const nameOf = (id) => snap.components.find((c) => c.id === id)?.name || id;
  const mine = w.mine.filter((r) => !r.affects.length || r.affects.some(matches));

  return (
    <div>
      <Section id="dash-waiting" title="Waiting on me" count={mine.length}
        right={w.duplicatesMerged ? <Muted>{w.duplicatesMerged} duplicate{w.duplicatesMerged === 1 ? '' : 's'} merged</Muted> : null}>
        {mine.length === 0 ? <Empty>Nothing in this snapshot is assigned to you right now.</Empty> : (
          <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 10 }}>
            {mine.map((r, i) => (
              <li key={r.key}>
                <Card style={{ borderLeft: `3px solid ${r.overdue ? C.coral : r.score.urgency >= 50 ? C.amber : C.ice}` }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                    <div style={{ minWidth: 0, flex: '1 1 320px' }}>
                      <div style={{ fontFamily: F.mono, fontSize: 10.5, color: C.textDim, marginBottom: 4 }}>
                        #{i + 1} · {r.kind} · {r.id}
                      </div>
                      <div style={{ fontFamily: F.body, fontSize: 15, color: C.text, lineHeight: 1.35 }}>{r.question || <Muted>Question text not included in this snapshot; open the source to read it.</Muted>}</div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {r.overdue && <Pill tone="bad">overdue {formatAge(now - Date.parse(r.deadline))}</Pill>}
                      {!r.overdue && r.deadline && <Pill tone={r.score.urgency >= 50 ? 'warn' : 'neutral'}>due {fmtDate(r.deadline)}</Pill>}
                      <Pill title="Time since first seen in any source">waiting {formatAge(r.waiting_ms)}</Pill>
                      <Pill title={`urgency ${r.score.urgency} + impact ${r.score.impact} + age ${r.score.age}`}>score {r.score.total}</Pill>
                    </div>
                  </div>
                  {r.options.length > 0 && (
                    <ul style={{ margin: '10px 0 0', paddingLeft: 18, fontFamily: F.body, fontSize: 13, color: C.text }}>
                      {r.options.map((o) => <li key={o}>{o}</li>)}
                    </ul>
                  )}
                  {r.recommendation ? (
                    <div style={{ marginTop: 10, padding: '8px 10px', background: `${C.mint}12`, border: `1px solid ${C.mint}44`, borderRadius: 7, fontFamily: F.body, fontSize: 13, color: C.text }}>
                      <span style={{ fontFamily: F.mono, fontSize: 10, color: C.mint, marginRight: 6 }}>RECOMMENDED</span>{r.recommendation}
                    </div>
                  ) : <div style={{ marginTop: 8 }}><Muted>No recommendation documented.</Muted></div>}
                  <div style={{ display: 'grid', gridTemplateColumns: narrow ? '1fr' : 'repeat(3, minmax(0, 1fr))', gap: 8, marginTop: 10, fontFamily: F.body, fontSize: 12.5, color: C.textMuted }}>
                    <div>Asked by <span style={{ color: C.text }}>{r.requester || 'unknown'}</span></div>
                    <div>Affects <span style={{ color: C.text }}>{r.affects.length ? r.affects.map(nameOf).join(', ') : 'unknown'}</span></div>
                    <div>Unblocks <span style={{ color: C.text }}>{r.unblocks.length ? r.unblocks.map(nameOf).join(', ') : 'nothing further recorded'}</span></div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
                    <Muted>Respond at:</Muted>
                    {r.sources.map((s) => <SourceLink key={`${s.source}${s.ref}`} source={s} />)}
                    <span style={{ flex: 1 }} />
                    {r.affects.length > 0 && <Btn small onClick={() => onShowDecision(r)} title="Show this decision on the architecture map"><MapPin size={12} /> Show on map</Btn>}
                    {r.affects[0] && <Btn small onClick={() => onOpenComponent(r.affects[0])} title="Open the component this affects"><ArrowRight size={12} /> {nameOf(r.affects[0])}</Btn>}
                  </div>
                </Card>
              </li>
            ))}
          </ol>
        )}
      </Section>

      <div style={{ display: 'grid', gridTemplateColumns: narrow ? '1fr' : '1fr 1fr', gap: 16 }}>
        <Section id="dash-blockers" title="Blockers owned by others" count={w.general.length}>
          {w.general.length === 0 ? <Empty>No open blockers assigned to someone else.</Empty> : w.general.map((r) => (
            <Card key={r.key} style={{ marginBottom: 8 }}>
              <div style={{ fontFamily: F.body, fontSize: 13.5, color: C.text }}>{r.question || <Muted>Question text not included.</Muted>}</div>
              <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <Pill>{r.assignee}</Pill><Pill>waiting {formatAge(r.waiting_ms)}</Pill>
                {r.affects.map((a) => <Pill key={a} tone="info">{nameOf(a)}</Pill>)}
              </div>
            </Card>
          ))}
        </Section>
        <Section id="dash-unclear" title="Ownership unclear" count={w.uncertain.length}>
          {w.uncertain.length === 0 ? <Empty>Every open ask has an owner on record.</Empty> : w.uncertain.map((r) => (
            <Card key={r.key} style={{ marginBottom: 8 }}>
              <div style={{ fontFamily: F.body, fontSize: 13.5, color: C.text }}>{r.question || <Muted>Question text not included.</Muted>}</div>
              <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <Pill tone="warn">no assignee recorded</Pill><Pill>from {r.requester || 'unknown'}</Pill>
                {r.sources.map((s) => <SourceLink key={`${s.source}${s.ref}`} source={s} />)}
              </div>
            </Card>
          ))}
        </Section>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: narrow ? '1fr' : '1fr 1fr', gap: 16 }}>
        <Section id="dash-changes" title="Changed since your last visit" count={changes.first_visit ? null : changes.items.length}
          right={<Btn small onClick={onMarkSeen} title="Mark everything as seen">Mark seen</Btn>}>
          {changes.first_visit ? <Empty>First visit on this device. Changes will show from your next visit.</Empty>
            : changes.items.length === 0 ? <Empty>Nothing new since {fmtDate(lastVisit)}.</Empty> : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {changes.items.slice(0, 12).map((it, i) => (
                  <li key={`${it.at}${i}`} style={{ display: 'flex', gap: 10, padding: '6px 0', borderBottom: `1px solid ${C.border}`, fontFamily: F.body, fontSize: 13, color: C.text, alignItems: 'baseline' }}>
                    <span style={{ fontFamily: F.mono, fontSize: 10.5, color: C.textDim, minWidth: 44 }}>{ago(it.at, now)}</span>
                    <span style={{ flex: 1, minWidth: 0 }}>{it.summary}</span>
                    <Pill tone={it.kind.includes('resolved') || it.kind === 'merged' ? 'ok' : 'neutral'}>{it.kind}</Pill>
                  </li>
                ))}
              </ul>
            )}
        </Section>
        <Section id="dash-building" title="Being built now" count={building.length}>
          {building.length === 0 ? <Empty>No component had activity in the last 7 days.</Empty> : building.map(({ c, s }) => (
            <Card key={c.id} onClick={() => onOpenComponent(c.id)} label={`Open ${c.name || c.id}`} style={{ marginBottom: 8, padding: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                <span style={{ fontFamily: F.body, fontSize: 13.5, color: C.text }}>{c.name || c.id}</span>
                <Pill tone={STAGE_TONE[s.life.stage] || 'neutral'}>{s.life.stage || 'stage unknown'}</Pill>
              </div>
              <Muted>{s.last_activity.what} {ago(s.last_activity.at, now)} ago{c.next_milestone ? ` · next: ${c.next_milestone.label}` : ''}</Muted>
            </Card>
          ))}
        </Section>
      </div>

      <Section id="dash-stale" title="Stale work" count={stale.length}>
        {stale.length === 0 ? <Empty>Nothing idle past its threshold.</Empty> : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {stale.map((s) => (
              <Pill key={s.id} tone="warn" title={s.kind === 'component' ? 'No dated activity in 14 days' : 'Unmerged branch idle for 30 days'}>
                <AlertTriangle size={10} /> {s.label} · {s.idle_ms == null ? 'no activity on record' : `idle ${formatAge(s.idle_ms)}`}
              </Pill>
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}

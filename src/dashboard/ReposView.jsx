import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, GitBranch, GitPullRequest } from 'lucide-react';
import { useTheme, F, useNarrow } from '../theme.js';
import { repoRows, feedState, formatAge } from '../lib/dash-derive.js';
import { Section, Pill, Card, Empty, Muted, Btn } from './ui.jsx';
import { ago } from './format.js';
import { safeHref } from '../lib/dash-links.js';

const CLASS_TONE = { 'local-only': 'warn', 'remote-only': 'info', unmerged: 'neutral', 'merged-leftover': 'plan' };
const CHECK_TONE = { pass: 'ok', fail: 'bad', pending: 'warn' };

export default function ReposView({ snap, now, matches, onOpenComponent }) {
  const C = useTheme();
  const narrow = useNarrow(900);
  const repos = useMemo(() => repoRows(snap, now), [snap, now]);
  const feed = feedState(snap, 'repos', now);
  const [open, setOpen] = useState(() => new Set());
  const [cls, setCls] = useState('all');
  const toggle = (id) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const nameOf = (id) => snap.components.find((c) => c.id === id)?.name || id;

  if (!repos.length) return <Empty>No repositories in this snapshot.</Empty>;
  return (
    <div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        <Pill tone={feed.state === 'ok' ? 'ok' : 'warn'}>repo feed {feed.state}</Pill>
        {['all', 'local-only', 'remote-only', 'unmerged', 'merged-leftover'].map((k) => (
          <Btn small key={k} pressed={cls === k} onClick={() => setCls(k)} title={`Show ${k} branches`}>{k}</Btn>
        ))}
      </div>
      {repos.map((r) => {
        const branches = r.branches.filter((b) => (cls === 'all' || b.class === cls) && (!(b.linked || []).length || b.linked.some(matches)));
        const isOpen = open.has(r.id);
        return (
          <Section key={r.id} id={`repo-${r.id}`} title={r.name || r.id}
            right={<Pill tone={CHECK_TONE[r.checks?.status] || 'neutral'}>checks {r.checks?.status || 'unknown'}</Pill>}>
            <Card>
              <div style={{ display: 'grid', gridTemplateColumns: narrow ? '1fr' : '1fr 2fr', gap: 10, fontFamily: F.body, fontSize: 13, color: C.text }}>
                <div>Default branch <code style={{ fontFamily: F.mono }}>{r.default_branch || 'unknown'}</code></div>
                <div>Latest: {r.latest ? <><code style={{ fontFamily: F.mono }}>{r.latest.sha}</code> {r.latest.subject} <Muted>· {ago(r.latest.at, now)} ago</Muted></> : <Muted>unknown</Muted>}</div>
              </div>
              <div style={{ marginTop: 10 }}>
                {/* prs null = PR data not in this snapshot (unknown); [] = known, none open. */}
                <div style={{ fontFamily: F.mono, fontSize: 10.5, color: C.textDim, marginBottom: 4 }}>OPEN PULL REQUESTS · {r.prs == null ? '?' : openPrs(r).length}</div>
                {r.prs == null ? <Muted>Unknown: no PR data in this snapshot.</Muted> : openPrs(r).length === 0 ? <Muted>None open.</Muted> : openPrs(r).map((p, i) => (
                  <div key={`${p.number ?? ''}-${i}`} style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', padding: '3px 0', fontFamily: F.body, fontSize: 13, color: C.text }}>
                    <GitPullRequest size={13} color={C.textMuted} />
                    {safeHref(p.url) ? <a href={safeHref(p.url)} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" style={{ color: C.ice }}>#{p.number}</a> : <span>#{p.number}</span>}
                    <span>{p.title}</span>
                    {p.draft && <Pill>draft</Pill>}
                    <Pill tone={CHECK_TONE[p.checks] || 'neutral'}>checks {p.checks || 'unknown'}</Pill>
                    {/* A missing count stays unknown, never 0 (review round 2). */}
                    {p.reviews && <Muted>{p.reviews.approved ?? '?'} approved, {p.reviews.changes_requested ?? '?'} changes requested</Muted>}
                  </div>
                ))}
              </div>
              <div style={{ marginTop: 10, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <Btn small onClick={() => toggle(r.id)} pressed={isOpen} title={isOpen ? 'Hide outstanding branches' : 'Show outstanding branches'}>
                  {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />} {r.branches.length} outstanding branch{r.branches.length === 1 ? '' : 'es'}
                </Btn>
                {Object.entries(r.counts).filter(([, n]) => n).map(([k, n]) => <Pill key={k} tone={CLASS_TONE[k]}>{n} {k}</Pill>)}
              </div>
              {isOpen && (
                <div style={{ marginTop: 10, overflowX: 'auto' }}>
                  {branches.length === 0 ? <Muted>No branches match.</Muted> : (
                    <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 760 }}>
                      <thead><tr>{['Branch', 'Class', 'Base', 'Ahead / behind', 'Age', 'Last activity', 'Linked work', 'PR', 'Worktree'].map((h) => (
                        <th key={h} style={{ textAlign: 'left', fontFamily: F.mono, fontSize: 10, fontWeight: 500, color: C.textDim, padding: '4px 6px', borderBottom: `1px solid ${C.border}` }}>{h}</th>
                      ))}</tr></thead>
                      <tbody>
                        {branches.map((b) => (
                          <tr key={b.name}>
                            <td style={td(C)}><GitBranch size={11} color={C.textMuted} /> <code style={{ fontFamily: F.mono, fontSize: 11.5 }}>{b.name}</code></td>
                            <td style={td(C)}><Pill tone={CLASS_TONE[b.class]}>{b.class}</Pill></td>
                            <td style={td(C)}>{b.base || <Muted>unknown</Muted>}</td>
                            <td style={td(C)}>{b.ahead == null ? <Muted>unknown</Muted> : `${b.ahead} / ${b.behind ?? '?'}`}</td>
                            <td style={td(C)}>{b.age_ms == null ? <Muted>unknown</Muted> : formatAge(b.age_ms)}</td>
                            <td style={td(C)}>{b.last_commit_at ? `${ago(b.last_commit_at, now)} ago` : <Muted>unknown</Muted>}</td>
                            <td style={td(C)}>{(b.linked || []).length ? b.linked.map((id) => (
                              <button key={id} type="button" onClick={() => onOpenComponent(id)} style={{ background: 'none', border: 'none', padding: 0, color: C.ice, cursor: 'pointer', fontFamily: F.body, fontSize: 12, marginRight: 6 }}>{nameOf(id)}</button>
                            )) : <Muted>none</Muted>}</td>
                            <td style={td(C)}>{b.pr ? `#${b.pr}` : <Muted>none</Muted>}</td>
                            <td style={td(C)}>{b.local === null ? <Muted>not visible</Muted> : b.worktree ? <>{b.worktree}{b.dirty ? <> <Pill tone="warn">dirty</Pill></> : null}</> : <Muted>none</Muted>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
            </Card>
          </Section>
        );
      })}
    </div>
  );
}

const openPrs = (r) => (r.prs || []).filter((p) => p.state === 'open');

const td = (C) => ({ padding: '6px', borderBottom: `1px solid ${C.border}`, fontFamily: F.body, fontSize: 12.5, color: C.text, verticalAlign: 'top', whiteSpace: 'nowrap' });

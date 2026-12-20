import { useMemo } from 'react';
import { useTheme, F, useNarrow } from '../theme.js';
import { governanceRows, pointerRows, feedState, driftReportLabel, conflictNote, UNRECOGNIZED_CONDITION } from '../lib/dash-derive.js';
import { Section, Pill, Card, Empty, Muted } from './ui.jsx';
import { fmtDate, ago } from './format.js';

const FLAG_TONE = {
  drifted: 'bad', missing: 'bad', 'pin behind': 'warn', stale: 'warn', unverified: 'warn', superseded: 'neutral',
  'pending amendment': 'plan', 'approval unknown': 'warn', 'header unparseable': 'bad',
  'checked, revision unbound': 'warn', 'evidence conflicted': 'bad', 'evidence order ambiguous': 'warn', 'future check time': 'warn',
  [UNRECOGNIZED_CONDITION]: 'bad',
};
// The revisions the checker compared, shown beside an unbound copy so the
// reader can see why it is not in step (review round 5).
const short = (h) => (typeof h === 'string' && h ? h.slice(0, 12) : 'none');
const comparedText = (r) => (r ? `checker compared canonical ${short(r.canonical_sha)}, pinned ${short(r.recorded_sha)}` : 'checker reported no revisions');
const APPROVAL_TONE = { ratified: 'ok', proposed: 'plan', draft: 'neutral', pending_amendment: 'plan', superseded: 'neutral', unknown: 'warn' };

// Read-only. Shows what the policy and the drift check recorded; it never
// proposes a sync, never edits a pin, and never treats a document as ratified
// without a recorded approval.
export default function GovernanceView({ snap, now, matches, onOpenComponent }) {
  const C = useTheme();
  const narrow = useNarrow(900);
  const docs = useMemo(() => governanceRows(snap, now).filter((d) => !d.affects.length || d.affects.some(matches)), [snap, now, matches]);
  const pointers = useMemo(() => pointerRows(snap, now), [snap, now]);
  const feed = feedState(snap, 'governance', now);
  const rep = snap.governance.drift_report;
  const nameOf = (id) => snap.components.find((c) => c.id === id)?.name || id;
  // The label comes from the validated outcome, never from an imported
  // exit_name or clean (review round 4).
  const repLabel = driftReportLabel(rep);

  return (
    <div>
      <Card style={{ marginBottom: 16, display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        <span style={{ fontFamily: F.body, fontSize: 13, color: C.text }}>
          Drift check: {rep ? <><b>{repLabel}</b> {rep.at ? <Muted>· ran {ago(rep.at, now)} ago</Muted> : <Muted>· run time unknown</Muted>}
            {/* Enrollment is not evidence: only copies the checker named in this run are verified. */}
            {rep.enrolled.length > 0 && <Muted> · checked {rep.enrolled.filter((k) => rep.covered.includes(k)).length} of {rep.enrolled.length} enrolled copies</Muted>}
            {rep.ignored.length > 0 && <Muted> · older than newer evidence for {rep.ignored.length} {rep.ignored.length === 1 ? 'copy' : 'copies'} (kept the newer result)</Muted>}
            {rep.conflicted.length > 0 && <Muted> · {conflictNote(rep.conflicted.length)}</Muted>}
            {rep.future.length > 0 && <Muted> · dated in the future; verified none of {rep.future.length} {rep.future.length === 1 ? 'copy' : 'copies'}</Muted>}
            {rep.unmatched.length > 0 && <Muted> · named {rep.unmatched.length} {rep.unmatched.length === 1 ? 'copy' : 'copies'} only under another document (not applied)</Muted>}</> : <Muted>no report in this snapshot</Muted>}
        </span>
        <Pill tone={feed.state === 'ok' ? 'ok' : 'warn'}>governance feed {feed.state}</Pill>
        <Muted>Copies are never synced from here. Approval shows only what was recorded.</Muted>
      </Card>

      <Section id="gov-docs" title="Governing documents" count={docs.length}>
        {docs.length === 0 ? <Empty>No governing documents in this snapshot.</Empty> : docs.map((d) => (
          <Card key={d.id} style={{ marginBottom: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: F.body, fontSize: 15, color: C.text }}>{d.title || d.id}</div>
                <div style={{ fontFamily: F.mono, fontSize: 11, color: C.textMuted, marginTop: 2, wordBreak: 'break-all' }}>
                  {d.canonical ? `${d.canonical.repo}:${d.canonical.path} @ ${d.canonical.revision || 'revision unknown'}` : 'canonical location unknown'}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'flex-start' }}>
                <Pill tone={APPROVAL_TONE[d.approval.status] || 'warn'} title={approvalTitle(d.approval)}>
                  {d.approval.status.replace('_', ' ')}{d.approval.status === 'ratified' && d.approval.at ? ` ${fmtDate(d.approval.at)}` : ''}
                </Pill>
                {d.flags.map((f) => <Pill key={f} tone={FLAG_TONE[f] || 'warn'}>{f}</Pill>)}
              </div>
            </div>
            {d.approval.status === 'ratified' && <div style={{ marginTop: 6 }}><Muted>Ratified revision {d.approval.revision} · evidence: {d.approval.evidence}</Muted></div>}
            {d.approval.status !== 'ratified' && d.approval.evidence && <div style={{ marginTop: 6 }}><Muted>Approval record: {d.approval.evidence}</Muted></div>}
            {d.approval.claimed === 'ratified' && <div style={{ marginTop: 4 }}><Muted style={{ color: C.amber }}>{approvalClaimText(d.approval)}</Muted></div>}
            {d.amendment && <div style={{ marginTop: 4 }}><Muted>Amendment: {d.amendment.id || 'unnamed'} ({d.amendment.status}){d.amendment.branch ? ` on ${d.amendment.branch}` : ''}</Muted></div>}
            {d.affects.length > 0 && (
              <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <Muted>Affects</Muted>
                {d.affects.map((a) => (
                  <button key={a} type="button" onClick={() => onOpenComponent(a)} style={{ background: 'none', border: `1px solid ${C.border}`, borderRadius: 999, color: C.ice, cursor: 'pointer', padding: '1px 8px', fontFamily: F.body, fontSize: 12 }}>{nameOf(a)}</button>
                ))}
              </div>
            )}
            {d.copies.length > 0 && (
              <div style={{ marginTop: 10, overflowX: 'auto' }}>
                <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: narrow ? 560 : 0 }}>
                  <thead><tr>{['Copy', 'Required', 'Pinned', 'Current', 'Last verified', 'Status'].map((h) => (
                    <th key={h} style={{ textAlign: 'left', fontFamily: F.mono, fontSize: 10, color: C.textDim, fontWeight: 500, padding: '4px 6px', borderBottom: `1px solid ${C.border}` }}>{h}</th>
                  ))}</tr></thead>
                  <tbody>
                    {d.copies.map((c) => (
                      <tr key={`${c.repo}${c.path}`}>
                        <td style={tdS(C)}><code style={{ fontFamily: F.mono, fontSize: 11 }}>{c.repo}:{c.path}</code></td>
                        <td style={tdS(C)}>{c.required === false ? 'optional' : 'required'}</td>
                        <td style={tdS(C)}><code style={{ fontFamily: F.mono, fontSize: 11 }}>{c.pinned_revision || '—'}</code></td>
                        <td style={tdS(C)}><code style={{ fontFamily: F.mono, fontSize: 11 }}>{c.present === false ? 'absent' : (c.current_revision || '—')}</code></td>
                        <td style={tdS(C)}>{c.future_verified ? <Muted>not verified (latest result dated in the future: {fmtDate(c.future_verified)})</Muted>
                          : c.last_verified ? `${ago(c.last_verified, now)} ago`
                            : c.previous_verified ? <Muted>not verified (latest result undated); previous check {ago(c.previous_verified, now)} ago</Muted>
                              : <Muted>never</Muted>}</td>
                        <td style={tdS(C)}>{c.flags.length ? c.flags.map((f) => <Pill key={f} tone={FLAG_TONE[f] || 'warn'}>{f}</Pill>) : <Pill tone="ok">in step</Pill>}
                          {c.conditions?.length > 1 && <div><Muted>{c.conditions.join(', ')}</Muted></div>}
                          {c.unrecognized_conditions?.length > 0 && <div><Muted>not recognized by this reader: {c.unrecognized_conditions.join(', ')}</Muted></div>}
                          {c.flags.includes('checked, revision unbound') && <div><Muted>{comparedText(c.evidence_revisions)}</Muted></div>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {d.copies.filter((c) => typeof c.diff === 'string' && c.diff).map((c) => (
                  <details key={`diff${c.repo}${c.path}`} style={{ marginTop: 6 }}>
                    <summary style={{ fontFamily: F.body, fontSize: 12, color: C.textMuted, cursor: 'pointer' }}>Diff for {c.repo}:{c.path}</summary>
                    <pre style={{ margin: '6px 0 0', padding: 10, background: C.bg, border: `1px solid ${C.border}`, borderRadius: 6, fontFamily: F.mono, fontSize: 11, color: C.text, overflowX: 'auto' }}>
                      {c.diff.split('\n').map((ln, i) => <div key={i} style={{ color: ln.startsWith('+') ? C.mint : ln.startsWith('-') ? C.coral : C.textMuted }}>{ln || ' '}</div>)}
                    </pre>
                  </details>
                ))}
              </div>
            )}
          </Card>
        ))}
      </Section>

      <Section id="gov-pointers" title="Foundation pointers in dependent repos" count={pointers.length}>
        {pointers.length === 0 ? <Empty>No pointer checks in this snapshot.</Empty> : (
          <div style={{ display: 'grid', gridTemplateColumns: narrow ? '1fr' : 'repeat(auto-fill, minmax(300px, 1fr))', gap: 10 }}>
            {pointers.map((p) => (
              <Card key={`${p.repo}${p.file}`}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  <code style={{ fontFamily: F.mono, fontSize: 12, color: C.text }}>{p.repo}:{p.file || 'pointer file'}</code>
                  <span style={{ display: 'flex', gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    <Pill tone={p.outcome === 'CURRENT' && !p.flags.includes('unverified') ? 'ok' : 'warn'}>{p.outcome}</Pill>
                    {p.flags.filter((f) => f !== p.outcome.toLowerCase().replace(/_/g, ' ')).map((f) => <Pill key={f} tone={FLAG_TONE[f] || 'warn'}>{f}</Pill>)}
                  </span>
                </div>
                <div style={{ marginTop: 6, fontFamily: F.body, fontSize: 12.5, color: C.textMuted, display: 'grid', gap: 2 }}>
                  <span>Pinned: <code style={{ fontFamily: F.mono }}>{p.pinned || '—'}</code> · Ratified: <code style={{ fontFamily: F.mono }}>{p.ratified || 'unknown'}</code></span>
                  <span>Last verified: {p.last_verified ? `${ago(p.last_verified, now)} ago` : 'never'}</span>
                  {p.note && <span>{p.note}</span>}
                </div>
              </Card>
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}

// An empty `unbound` means every binding field is present but the record's
// own status is unknown (review round 4), so the claim is still not shown as
// ratified.
function approvalClaimText(a) {
  const missing = a.unbound || [];
  return missing.length
    ? `Marked ratified, but the record is not bound to ${missing.join(', ')}; shown as unknown.`
    : "Marked ratified, but the record's own status is unknown; shown as unknown.";
}

function approvalTitle(a) {
  if (a.status === 'ratified') return `Ratified revision ${a.revision} on ${fmtDate(a.at)}; evidence: ${a.evidence}`;
  if (a.claimed === 'ratified') return approvalClaimText(a);
  return a.evidence || 'No approval record';
}

const tdS = (C) => ({ padding: '5px 6px', borderBottom: `1px solid ${C.border}`, fontFamily: F.body, fontSize: 12, color: C.text, verticalAlign: 'top' });

// Small shared pieces for the dashboard views. Inline styles and the shared
// theme, matching the rest of Kanbantt.
import { useTheme, F } from '../theme.js';
import { fmtDate } from './format.js';
import { safeHref } from '../lib/dash-links.js';

export function Section({ title, count, right, children, id }) {
  const C = useTheme();
  return (
    <section aria-labelledby={id} style={{ marginBottom: 22 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, marginBottom: 10 }}>
        <h2 id={id} style={{ margin: 0, fontFamily: F.display, fontWeight: 400, fontSize: 19, color: C.text, letterSpacing: '-0.01em' }}>
          {title}{count != null && <span style={{ fontFamily: F.mono, fontSize: 12, color: C.textMuted, marginLeft: 8 }}>{count}</span>}
        </h2>
        {right}
      </div>
      {children}
    </section>
  );
}

const TONES = {
  neutral: (C) => [C.textMuted, C.border],
  ok: (C) => [C.mint, `${C.mint}55`],
  warn: (C) => [C.amber, `${C.amber}66`],
  bad: (C) => [C.coral, `${C.coral}66`],
  info: (C) => [C.ice, `${C.ice}55`],
  plan: (C) => [C.frost, `${C.frost}55`],
};

export function Pill({ tone = 'neutral', children, title }) {
  const C = useTheme();
  const [fg, bd] = TONES[tone](C);
  return (
    <span title={title} style={{
      display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 7px', borderRadius: 999,
      border: `1px solid ${bd}`, color: fg, fontFamily: F.mono, fontSize: 10.5, letterSpacing: '0.03em',
      whiteSpace: 'nowrap', lineHeight: '17px',
    }}>{children}</span>
  );
}

export function Card({ children, style, onClick, selected, label }) {
  const C = useTheme();
  const clickable = !!onClick;
  return (
    <div
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-label={label}
      onClick={onClick}
      onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(e); } } : undefined}
      style={{
        background: C.surface, border: `1px solid ${selected ? C.ice : C.border}`, borderRadius: 10,
        padding: 14, cursor: clickable ? 'pointer' : 'default', ...style,
      }}>
      {children}
    </div>
  );
}

export function Stat({ label, value, tone, hint }) {
  const C = useTheme();
  const color = tone === 'bad' ? C.coral : tone === 'warn' ? C.amber : tone === 'ok' ? C.mint : C.text;
  return (
    <div title={hint} style={{ minWidth: 0 }}>
      <div style={{ fontFamily: F.mono, fontSize: 10, color: C.textDim, textTransform: 'uppercase', letterSpacing: '0.06em' }}>{label}</div>
      <div style={{ fontFamily: F.body, fontSize: 14, color: value == null ? C.textDim : color, marginTop: 2 }}>{value == null ? 'unknown' : value}</div>
    </div>
  );
}

export function Muted({ children, style }) {
  const C = useTheme();
  return <span style={{ color: C.textMuted, fontFamily: F.body, fontSize: 12, ...style }}>{children}</span>;
}

export function Empty({ children }) {
  const C = useTheme();
  return <div style={{ padding: '14px 16px', border: `1px dashed ${C.border}`, borderRadius: 10, color: C.textMuted, fontFamily: F.body, fontSize: 13 }}>{children}</div>;
}

export function Btn({ children, onClick, tone, title, disabled, pressed, small }) {
  const C = useTheme();
  const color = tone === 'primary' ? C.ice : C.textMuted;
  return (
    <button type="button" onClick={onClick} title={title} aria-label={title} disabled={disabled} aria-pressed={pressed}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 6, padding: small ? '3px 8px' : '6px 11px', minHeight: small ? 26 : 32,
        background: pressed ? C.surfaceHi : 'transparent', color: disabled ? C.textDim : color,
        border: `1px solid ${pressed ? C.ice : C.border}`, borderRadius: 7, cursor: disabled ? 'default' : 'pointer',
        fontFamily: F.body, fontSize: 12.5, whiteSpace: 'nowrap',
      }}>{children}</button>
  );
}

export function Select({ label, value, onChange, options }) {
  const C = useTheme();
  return (
    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: F.body, fontSize: 12, color: C.textMuted }}>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)} style={{
        background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: '4px 6px',
        fontFamily: F.body, fontSize: 12, minHeight: 30,
      }}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

export function StageTrack({ life }) {
  const C = useTheme();
  const steps = ['designed', 'built', 'merged', 'deployed', 'verified'];
  return (
    <div role="list" aria-label="Lifecycle" style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
      {steps.map((s) => {
        const ev = life.stages[s];
        const gap = life.gaps.includes(s);
        return (
          <span role="listitem" key={s} title={ev ? `${s}: ${fmtDate(ev.at)}${ev.ref ? ` (${ev.ref})` : ''}` : gap ? `${s}: no evidence recorded` : `${s}: not yet`}
            style={{
              fontFamily: F.mono, fontSize: 10, padding: '2px 6px', borderRadius: 4,
              border: `1px ${gap ? 'dashed' : 'solid'} ${ev ? C.ice : C.border}`,
              color: ev ? C.ice : gap ? C.amber : C.textDim, background: ev ? `${C.ice}14` : 'transparent',
            }}>{s}{gap ? ' ?' : ''}</span>
        );
      })}
    </div>
  );
}

export function Severity({ counts }) {
  if (!counts) return <Pill title="No review feed">findings unknown</Pill>;
  const parts = [['critical', 'bad'], ['high', 'bad'], ['medium', 'warn'], ['low', 'neutral'], ['suggestion', 'neutral'], ['unknown', 'neutral']].filter(([k]) => counts[k]);
  if (!parts.length) return <Pill tone="ok">no open findings</Pill>;
  return <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>{parts.map(([k, tone]) => <Pill key={k} tone={tone}>{counts[k]} {k}</Pill>)}</span>;
}

// External link to a source record. Only an https URL with no credentials in
// it is rendered as a link (safeHref, spec "Request"); anything else is shown
// as plain text. No referrer is sent.
export function SourceLink({ source }) {
  const C = useTheme();
  const label = `${source.source}${source.ref ? ` ${source.ref}` : ''}`;
  const href = safeHref(source.url);
  if (!href) return <span style={{ fontFamily: F.mono, fontSize: 11, color: C.textMuted }}>{label}</span>;
  return <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" style={{ fontFamily: F.mono, fontSize: 11, color: C.ice }}>{label} ↗</a>;
}

// Shell for the standalone dashboard preview: theme picker plus the dashboard
// in demo mode. Kept apart from preview-main.jsx so fast refresh works.
import { useState } from 'react';
import { THEMES, F, ThemeContext } from '../theme.js';
import DashboardView from './DashboardView.jsx';

export default function Preview() {
  const [theme, setTheme] = useState(() => (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
  const C = THEMES[theme];
  return (
    <ThemeContext.Provider value={C}>
      <div style={{ minHeight: '100vh', background: C.bg, color: C.text }}>
        <header style={{ position: 'sticky', top: 0, zIndex: 10, height: 67, boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: 12, padding: '0 max(16px, env(safe-area-inset-left))', borderBottom: `1px solid ${C.border}`, background: C.bgGrain }}>
          <span style={{ fontFamily: F.display, fontStyle: 'italic', fontSize: 20 }}>Kanbantt</span>
          <span style={{ fontFamily: F.mono, fontSize: 11, color: C.textMuted }}>dashboard preview · demo data only</span>
          <span style={{ flex: 1 }} />
          <label style={{ fontFamily: F.body, fontSize: 12, color: C.textMuted }}>
            Theme{' '}
            <select value={theme} onChange={(e) => setTheme(e.target.value)} style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6 }}>
              {Object.entries(THEMES).map(([k, t]) => <option key={k} value={k}>{t.name}</option>)}
            </select>
          </label>
        </header>
        <DashboardView initialSource="demo" liveCards={null} liveActive={false} />
      </div>
    </ThemeContext.Provider>
  );
}

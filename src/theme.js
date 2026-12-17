// Shared theme tokens, fonts and responsive hook. Extracted verbatim from
// App.jsx so the dashboard modules (src/dashboard/*) can share one palette and
// one ThemeContext with the board views. No values changed in the move.
import { createContext, useContext, useEffect, useState } from 'react';

/* ============================================================
   THEMES
   ============================================================ */
export const THEMES = {
  dark: {
    name: 'Dark', isLight: false,
    bg: '#070b14', bgGrain: '#0a101c',
    surface: '#111827', surfaceHi: '#161f30', surfaceDrop: '#1e2a3f',
    border: '#1f2a3d', borderHi: '#2a3651',
    text: '#e4e9f2', textMuted: '#8b95a8', textDim: '#5a6478',
    ice: '#7dd3fc', iceDeep: '#0ea5e9',
    frost: '#a5b4fc', amber: '#fbbf24', coral: '#fb7185', mint: '#6ee7b7',
    eventText: '#a5b4fc',
    shadow: '0 8px 24px -8px rgba(0,0,0,0.5)',
    modalBackdrop: 'rgba(4, 6, 12, 0.7)',
  },
  light: {
    name: 'Light', isLight: true,
    bg: '#f5f5f4', bgGrain: '#fafaf9',
    surface: '#ffffff', surfaceHi: '#f9fafb', surfaceDrop: '#eef2f7',
    border: '#e5e7eb', borderHi: '#cbd5e1',
    // textDim darkened #94a3b8 -> #6b7687 so card date/footer/priority text hits
    // 4.60:1 on the #ffffff card (was 2.56:1). textMuted is 4.76:1 (body, unchanged);
    // textDim stays below it to keep body more prominent than metadata.
    text: '#0f172a', textMuted: '#64748b', textDim: '#6b7687',
    ice: '#0369a1', iceDeep: '#075985',
    frost: '#6d28d9', amber: '#b45309', coral: '#dc2626', mint: '#047857',
    eventText: '#6d28d9',
    shadow: '0 4px 16px -4px rgba(15, 23, 42, 0.1)',
    modalBackdrop: 'rgba(15, 23, 42, 0.4)',
    // Matrix quadrant fills (light only): the shared QUADRANT_DEFS.tintAlpha values
    // read as near-white on this theme's near-white bg — too faint to separate the
    // four quadrants from the page or each other. Bumped here (not in QUADRANT_DEFS,
    // which stays the dark-theme default) so hue semantics are untouched.
    quadrantTintAlpha: { avoid: '30', plan: '28', deprioritize: '38', do: '30' },
  },
  mist: {
    name: 'Mist', isLight: true,
    bg: '#aab7c8', bgGrain: '#b4c0cf',
    surface: '#cdd5e0', surfaceHi: '#e0e5ec', surfaceDrop: '#b8c3d2',
    border: '#7a849a', borderHi: '#5b6679',
    text: '#1a1f2e', textMuted: '#3d4659', textDim: '#5b6679',
    ice: '#1e40af', iceDeep: '#1e3a8a',
    frost: '#5b21b6', amber: '#92400e', coral: '#991b1b', mint: '#166534',
    eventText: '#5b21b6',
    shadow: '0 6px 20px -6px rgba(26, 31, 46, 0.25)',
    modalBackdrop: 'rgba(26, 31, 46, 0.5)',
    // Matrix quadrant fills (mist only): see light theme's quadrantTintAlpha note —
    // same faintness against mist's mid-gray bg, bumped a bit further since the
    // page itself is more saturated than light's near-white.
    quadrantTintAlpha: { avoid: '3d', plan: '33', deprioritize: '47', do: '3d' },
  },
};

export const F = {
  display: '"Fraunces", "Iowan Old Style", Georgia, serif',
  body: '"Geist", -apple-system, BlinkMacSystemFont, sans-serif',
  mono: '"Geist Mono", "JetBrains Mono", ui-monospace, monospace',
};

export const ThemeContext = createContext(THEMES.dark);
export const useTheme = () => useContext(ThemeContext);

// Track narrow viewports so the header Connect control can collapse to an icon.
export function useNarrow(maxWidth = 600) {
  const [narrow, setNarrow] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(`(max-width:${maxWidth}px)`).matches,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia(`(max-width:${maxWidth}px)`);
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [maxWidth]);
  return narrow;
}

// Display helpers shared by the dashboard views (kept out of ui.jsx so that
// file exports components only).
import { formatAge } from '../lib/dash-derive.js';

export const fmtDate = (iso) => {
  if (!iso) return 'unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};

export const ago = (iso, now = Date.now()) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 'unknown' : formatAge(now - t);
};

export const STAGE_TONE = { verified: 'ok', deployed: 'ok', merged: 'info', built: 'info', designed: 'plan' };

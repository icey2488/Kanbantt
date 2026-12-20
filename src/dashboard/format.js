// Display helpers shared by the dashboard views (kept out of ui.jsx so that
// file exports components only).
import { formatAge } from '../lib/dash-derive.js';
import { isCalendarDay } from '../lib/dash-schema.js';

// A calendar day (spec "Calendar-day fields") is shown as that day, with no
// time: new Date('2026-12-24') is UTC midnight, which a viewer west of UTC
// would see as the day before (risk register C06).
export const fmtDate = (iso) => {
  if (!iso) return 'unknown';
  if (isCalendarDay(iso)) {
    const [y, m, d] = iso.split('-').map(Number);
    const day = new Date(0);
    day.setFullYear(y, m - 1, d);
    day.setHours(0, 0, 0, 0);
    return day.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};

export const ago = (iso, now = Date.now()) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 'unknown' : formatAge(now - t);
};

export const STAGE_TONE = { verified: 'ok', deployed: 'ok', merged: 'info', built: 'info', designed: 'plan' };

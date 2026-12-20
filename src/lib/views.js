// Top-level view ids. Kept in one place so the header tabs, the persisted
// view preference and the regression tests agree. The four board views are
// the original set and must keep loading from a stored preference; 'dashboard'
// is additive.
export const BOARD_VIEWS = ['board', 'calendar', 'gantt', 'matrix'];
export const VIEW_IDS = [...BOARD_VIEWS, 'dashboard'];

// Stored value -> view id. Anything unknown (absent, corrupt, a removed view)
// falls back to Board, exactly as before.
export function restoreView(raw) {
  try {
    const v = JSON.parse(raw);
    return VIEW_IDS.includes(v) ? v : 'board';
  } catch { return 'board'; }
}

/**
 * The "Retry now" control's view of an MCP connection state — pure, dependency-free
 * (App.jsx imports it statically; mcp-connection.js, which pulls in the MCP SDK, is
 * loaded lazily and re-exports it).
 *
 *  - visible: in any retry-loop state — mid-session reconnecting, initial-load
 *    retrying, auth-rejected (explicit retry only) — and while an attempt runs from one.
 *  - disabled, labelled RETRY_BUSY_LABEL, while a connection attempt is live
 *    (state.attempting): Retry now does nothing then (owner decision, KBT-SC3-S3), and
 *    the button says so.
 *  - enabled again when the attempt ends: failure waiting for backoff, or auth-rejected.
 *    (On success the board is connected and the control is not shown.)
 */
export const RETRY_LABEL = 'retry';
export const RETRY_BUSY_LABEL = 'reconnecting…';

export function retryControl(state) {
  if (!state) return { visible: false, disabled: true, label: RETRY_LABEL };
  const attempting = !!state.attempting;
  const visible = !!(state.reconnecting || (state.fallback && !state.serverReachable));
  return { visible, disabled: attempting, label: attempting ? RETRY_BUSY_LABEL : RETRY_LABEL };
}

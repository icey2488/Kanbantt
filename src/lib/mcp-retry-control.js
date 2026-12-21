/**
 * The "Retry now" control's view of an MCP connection state — pure, dependency-free
 * (App.jsx imports it statically; mcp-connection.js, which pulls in the MCP SDK, is
 * loaded lazily and re-exports it).
 *
 * The button is ENABLED exactly in the states where the controller's retryNow() starts
 * an attempt (KBT-LH1-S5/N1):
 *  - mid-session reconnecting, waiting for the next backoff;
 *  - the Local retry loop (initial load / after a failed switch), waiting for backoff;
 *  - auth-rejected (explicit retry only);
 *  - Local (MCP unavailable) after a user operation's unreachable failure.
 * It is shown DISABLED while a connection attempt that started from one of those states
 * is live (state.attempting): Retry now does nothing then (owner decision, KBT-SC3-S3).
 * Its busy label matches the indicator: `reconnecting…` while a mid-session board
 * (provider 'mcp') reconnects, `connecting…` for every attempt from a Local board
 * (KBT-LH1-S6/N5 — never "connecting" and "reconnecting…" side by side).
 * It is HIDDEN where Retry does nothing and nothing has failed: pristine Local, the
 * first connect from pristine Local, connected, and server-reachable (the switch is the
 * action there).
 */
export const RETRY_LABEL = 'retry';
export const RETRY_BUSY_LABEL = 'reconnecting…';
export const RETRY_CONNECTING_LABEL = 'connecting…';

export function retryControl(state) {
  if (!state) return { visible: false, disabled: true, label: RETRY_LABEL };
  const attempting = !!state.attempting;
  const visible = !!(state.reconnecting || (state.fallback && !state.serverReachable));
  if (!visible) return { visible: false, disabled: true, label: RETRY_LABEL };
  if (attempting) return { visible: true, disabled: true, label: state.provider === 'mcp' ? RETRY_BUSY_LABEL : RETRY_CONNECTING_LABEL };
  return { visible: true, disabled: false, label: RETRY_LABEL };
}

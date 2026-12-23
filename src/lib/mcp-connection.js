/**
 * MCP connection controller — auto-detect provider selection + the polling loop
 * that renders live spine state on the board. PURE and injectable, the same
 * shape as drive-sync.js: every ambient (provider factory, timers, the board
 * refresh path) is injected, so it runs in Node against a conforming in-process
 * MCP server with zero live network.
 *
 * It is the SELECTION SEAM, not a board rewrite. The board consumes the active
 * provider's data unchanged: the controller polls board_get + card_list and
 * pushes the result through the injected `applyModel` ({ columns, tags, cards, flags })
 * — the same role drive-sync's `applyBlob` plays.
 *
 * Connection flow:
 *   - no MCP URL                             → LocalProvider, "Local" indicator
 *   - URL + reachable + required tools       → MCPProvider, "MCP: <name>", flags
 *   - URL + unreachable/incompatible/timeout → retries with exponential backoff;
 *                                              shows "Local (MCP unavailable ·
 *                                              retrying…)" meanwhile; auto-switches
 *                                              to MCP on success if no local edits
 *                                              (otherwise surfaces a switch affordance;
 *                                              a local edit during the automatic switch
 *                                              stops it and does the same, KBT-LH1-S4)
 *   - mid-session poll strikes ≥ limit       → RECONNECTING state: keeps rendering
 *                                              last-known MCP cards with stale banner;
 *                                              retries with backoff; resumes polling on
 *                                              success. NEVER collapses to the empty
 *                                              local dataset while reconnecting.
 *
 * CONNECTION ATTEMPTS (KBT-SC3-S1 redesign). Every connect — the initial connect,
 * each backoff/"Retry now" reconnect, and the switch to a server found reachable
 * during initial-load recovery — is ONE attempt object with its own id. The attempt
 * owns its handshake, its CANDIDATE provider, the first poll and the arming of the
 * poll timer, through completion. At most one attempt is live; while it is, Retry now
 * and connect()/retry() do nothing. The candidate stays PRIVATE until its first
 * snapshot has been applied: getProvider() returns null, the state is not connected,
 * and the reconnecting state carries no operation capabilities. Only an applied first
 * snapshot ends recovery; a failed handshake or first poll disconnects the candidate
 * and schedules the next backoff attempt (a 401 from the live attempt instead goes
 * straight to auth-rejected). A superseded attempt (teardown) has its candidate closed and
 * its timeout cancelled at once, and its late result is discarded (KBT-LH1-S3).
 *
 * KBT-LH1: each first-poll call (board_get, card_list) carries the same timeout as the
 * handshake (pingTimeoutMs), so a hanging first poll fails the attempt instead of
 * holding it live forever. The recovery PATH is the board's current mode: a board that
 * shows MCP data (mid-session) recovers as `MCP: <name> (reconnecting…)`; a board on
 * Local (initial load, after a user op's unreachable fallback, after auth-rejected)
 * recovers on the Local retry path and never shows an MCP state until a snapshot is
 * applied. Retry now / retry() work in every state where they can do something.
 *
 * realtime:false (v1 is tools-only) → NO subscription. The board POLLS
 * board_get/card_list at a configurable interval; the server's `column_id` rides
 * through untouched (the provider never recomputes it).
 */

import { createMCPProvider } from './spine-mcp-provider.js';
import { toBoardTags } from './spine-tag-catalog.js';
import { readTagCatalogKeys } from './spine-tag-read-status.js';

// The "Retry now" control's state view (disabled + "reconnecting…" / "connecting…" while
// an attempt is live). Kept dependency-free so App.jsx can import it without loading the SDK.
export { retryControl, RETRY_LABEL, RETRY_BUSY_LABEL, RETRY_CONNECTING_LABEL } from './mcp-retry-control.js';

export const LOCAL_INDICATOR = 'Local';
export const MCP_UNAVAILABLE_INDICATOR = 'Local (MCP unavailable)';
export const LOCAL_RETRYING_INDICATOR = 'Local (MCP unavailable · retrying…)';
export const LOCAL_SERVER_REACHABLE_INDICATOR = 'Local (MCP unavailable · server reachable)';
export const LOCAL_CONNECTING_INDICATOR = 'Local (MCP connecting…)';
export const AUTH_REJECTED_INDICATOR = 'Local (MCP auth rejected)';
export const mcpIndicator = (name) => `MCP: ${name}`;
export const mcpReconnectingIndicator = (name) => `MCP: ${name} (reconnecting…)`;

const DEFAULT_POLL_MS = 5000;
const DEFAULT_PING_TIMEOUT_MS = 3000;

/** Background-poll tolerance for a fatal 'unreachable' (FIX C): ride out the first
 *  STRIKE_LIMIT-1 consecutive poll failures (board stays live, possibly stale), enter
 *  RECONNECTING on the STRIKE_LIMIT-th consecutive. A clean poll resets the count.
 *  'auth' and user-initiated ops never wait — they degrade on the first fatal. */
const POLL_UNREACHABLE_STRIKE_LIMIT = 3;

/** Reconnect backoff schedule (ms). Capped at the last value; small jitter applied. */
const BACKOFF_STEPS = [5000, 10000, 30000, 60000];
const BACKOFF_JITTER_MS = 2000; // ±1 s around each step

function backoffMs(attempt) {
  const base = BACKOFF_STEPS[Math.min(attempt, BACKOFF_STEPS.length - 1)];
  return base + (Math.random() * BACKOFF_JITTER_MS - BACKOFF_JITTER_MS / 2);
}

/** Defensive fallback if a server returns a board with no columns (a real board
 *  always carries its own). Reserved semantic-state ids per spec §Reserved IDs. */
export const SPINE_BOARD_COLUMNS = [
  { id: 'todo', label: 'To Do', accentKey: 'textDim' },
  { id: 'in_progress', label: 'In Progress', accentKey: 'ice' },
  { id: 'blocked', label: 'Blocked', accentKey: 'coral' },
  { id: 'done', label: 'Done', accentKey: 'mint' },
];

/** LocalProvider feature flags — the optional MCP features don't apply. */
const LOCAL_FLAGS = Object.freeze({ escalations: false, artifacts: false, columns: false, tags: false, realtime: false });

/** Theme accent keys the board understands; a server column `color` naming one
 *  is used directly, otherwise a sensible accent is derived from the column id. */
const ACCENT_KEYS = ['textDim', 'frost', 'ice', 'amber', 'mint', 'coral'];
const RESERVED_ACCENT = { backlog: 'textDim', todo: 'textDim', in_progress: 'ice', blocked: 'coral', done: 'mint' };

/**
 * Map a server Board's columns ({ id, name, color, order }) onto the board's
 * render shape ({ id, label, accentKey }), sorted by the LexoRank `order`. The
 * `id` is preserved verbatim so polled cards (carrying `column_id`) land in the
 * right column. This is the one site that adapts the spec board shape — flagged
 * in the provider's divergence notes.
 */
export function toBoardColumns(columns) {
  if (!Array.isArray(columns) || columns.length === 0) return SPINE_BOARD_COLUMNS;
  return columns
    .slice()
    .sort((a, b) => (a.order > b.order ? 1 : a.order < b.order ? -1 : 0))
    .map((c, i) => ({
      id: c.id,
      label: c.name ?? c.label ?? c.id,
      accentKey: ACCENT_KEYS.includes(c.color) ? c.color : (RESERVED_ACCENT[c.id] || ACCENT_KEYS[i % ACCENT_KEYS.length]),
    }));
}

/** One provider call of attempt `a`, bounded by `ms`. While it is pending, a.abort() ends
 *  the wait at once: timer cancelled, the call's own late answer ignored (KBT-LH1-S3). */
function withTimeout(a, promise, ms, schedule, cancel, message = 'mcp ping timeout') {
  return new Promise((resolve, reject) => {
    const h = schedule(() => reject(Object.assign(new Error(message), { code: 'timeout' })), ms);
    a.abort = () => { cancel(h); reject(new Error('mcp attempt superseded')); };
    promise.then(
      (v) => { cancel(h); resolve(v); },
      (e) => { cancel(h); reject(e); },
    );
  });
}

/** Best-effort provider close; the real provider's disconnect() is async. */
function closeProvider(p) {
  if (!p || typeof p.disconnect !== 'function') return;
  try {
    const r = p.disconnect();
    if (r && typeof r.catch === 'function') r.catch(() => {});
  } catch { /* best effort */ }
}

function flagsOf(caps) {
  return { escalations: !!caps.escalations, artifacts: !!caps.artifacts, columns: !!caps.columns, tags: !!caps.tags, realtime: !!caps.realtime };
}

/** Last-known capabilities with every OPERATION gate (can*, has*) switched off: what the
 *  reconnecting state carries, so no capability-gated op runs on stale capabilities while
 *  there is no live provider (KBT-SC3-S1 early exposure). Read flags are kept. */
function withoutOperations(caps) {
  if (!caps) return null;
  const out = { ...caps };
  for (const k of Object.keys(out)) if (/^(can|has)[A-Z]/.test(k)) out[k] = false;
  return out;
}

const fatalKindOf = (err) => (err && (err.fatalKind || err.code)) || 'unreachable';

/**
 * @param {object}   opts
 * @param {object}   opts.config        kanbantt_config: { data_source, mcp:{url,auth_token}, poll_interval_ms }
 * @param {()=>object} opts.makeProvider factory → an UNCONNECTED MCPProvider (controller owns connect()/timeout)
 * @param {(model)=>void} [opts.applyModel] the board refresh path (gets { columns, tags, cards, flags })
 * @param {(fn,ms)=>any}  [opts.schedule] / [opts.cancel]   timer injection
 * @param {number}   [opts.pollIntervalMs] / [opts.pingTimeoutMs]
 * @param {boolean|()=>boolean} [opts.includeArchived]  whether the poll's card_list
 *        asks for archived cards (spec v0.4.0 include_archived). A FUNCTION is
 *        re-read every tick, so a UI "Show archived" toggle changes the very next
 *        poll without reconnecting. The built model carries which mode produced it
 *        (`includedArchived`) — the consumer's PURGE GUARD keys off that flag (see
 *        reconcileSpineModel).
 */
export function createMcpConnection({
  config = {},
  makeProvider,
  applyModel = () => {},
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (h) => clearTimeout(h),
  pollIntervalMs,
  pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS,
  includeArchived = false,
} = {}) {
  const interval = pollIntervalMs || config.poll_interval_ms || DEFAULT_POLL_MS;
  const mcpUrl = config.mcp && config.mcp.url;
  const wantsMcp = !!mcpUrl && config.data_source !== 'local';

  let state = localState(false, null);
  // The CURRENT provider: set only when an attempt's first snapshot has been applied
  // (promote), cleared on reconnect/degrade/teardown. getProvider() and every write
  // path see only this — never an attempt's candidate.
  let provider = null;
  let pollHandle = null;
  const listeners = new Set();
  // Teardown guard (FIX A): once disposed, EVERY async continuation — a late-resolving
  // connect, an in-flight poll, a subscriber notify, applyModel, degradeOnFatal — early-
  // returns, so a connection torn down (config switch / StrictMode double-unmount) can
  // neither resurrect itself nor clobber the successor session's React state. Idempotent.
  let disposed = false;
  // Poll attribution (FIX C, KBT-SC2-S2, KBT-SC3-S4/SC4-S5). pollsInFlight holds one
  // record ({ generation, provider }) per poll whose provider calls are pending — polls
  // can overlap. A fatal 'unreachable' from the current provider while one of its polls
  // is in flight cannot yet be told apart from a user op's failure (onFatal fires before
  // the throw), so it is parked in pendingFatals, waiting on the polls in flight at that
  // moment. The poll whose own call failed CLAIMS its error in its catch (countPollStrike);
  // an error no poll claimed once those polls settle was a user operation's, and gets
  // the user-op verdict (instant Local) — never silently absorbed by an unrelated poll.
  const pollsInFlight = new Set();
  let pendingFatals = []; // { err, source, waitFor: Set<rec> }
  let unreachableStrikes = 0;
  // A poll's STRIKE_LIMIT-th strike was counted, but entering reconnecting waits until no
  // parked fatal of the current provider is still unresolved: a parked user operation's
  // unreachable takes precedence (instant Local) over the poll's strike (KBT-LH1-S1/N4).
  let strikeLimitReached = false;
  // Poll generation (KBT-SC-S1): bumped each time a poll STARTS (and on promotion).
  // ONE rule for publishing, recording and clearing strikes: only the newest started
  // poll of the current provider counts (KBT-SC3-S4).
  let pollGeneration = 0;
  // Poll loop token (KBT-SC2-S3): bumped by every stopPolling, so it changes whenever the
  // loop is stopped or restarted (reconnect, degrade, a promotion). A scheduled poll that
  // was already running when its loop was retired must not re-arm the timer.
  let pollLoop = 0;

  // Reconnect state: the controller cycles through a backoff retry loop on both
  // mid-session poll failures and initial-load failures. wasConnected distinguishes
  // which recovery path applies (resume polling vs surface "switch?" affordance): it is
  // true only while the board holds a live-or-last-known MCP model, and is reset when
  // the board falls to Local (auth-rejected, a user op's unreachable fallback,
  // teardown), so recovery never flips between Local and MCP-reconnecting (KBT-LH1-N3).
  // `reconnecting` stays true through every attempt of the loop — only an applied
  // first snapshot (promote) or the initial-load park ends it (KBT-SC3-S1).
  let reconnecting = false;       // are we in a backoff retry loop?
  let reconnectAttempt = 0;       // how many backoff steps have elapsed
  let reconnectHandle = null;     // the pending backoff timer handle
  let savedServer = null;         // last successfully negotiated server info
  let savedCaps = null;           // last capabilities (operation gates off while reconnecting)
  let savedFlags = null;          // last featureFlags
  let wasConnected = false;       // did we ever reach a live MCP state?
  let authRejected = false;       // true while in AUTH_REJECTED state (no auto-retry; explicit only)
  // Initial-load recovery: when the background retry's handshake succeeds, the
  // handshaken provider is parked here (never exposed) and serverReachable is emitted.
  // App.jsx asks for the automatic switch, which a local edit prevents (localEdited); its
  // "switch?" affordance stays up then. switchToMcp() runs a 'switch' attempt that adopts
  // it as its candidate.
  let pendingMcpProvider = null;
  let pendingMcpResult = null;    // { server, caps } for pendingMcpProvider
  // The ONE live connection attempt, or null (KBT-SC3-S3/SC4-S4).
  let liveAttempt = null;
  let attemptSeq = 0;
  // A local edit was made in the Local retry loop or stopped an automatic switch: no
  // automatic switch starts until a switch or connect has succeeded (promote), so a failed
  // Switch click keeps the protection (KBT-LH1-S4, KBT-TS1-S1). The one place that holds it.
  let localEdited = false;

  function localState(fallback, error) {
    return {
      provider: 'local',
      reconnecting: false,
      attempting: false,
      serverReachable: false,
      indicator: fallback ? MCP_UNAVAILABLE_INDICATOR : LOCAL_INDICATOR,
      fallback: !!fallback,
      server: null,
      capabilities: null,
      featureFlags: LOCAL_FLAGS,
      error: error || null,
    };
  }

  function authRejectedState(error) {
    return {
      provider: 'local',
      reconnecting: false,
      attempting: false,
      authRejected: true,
      serverReachable: false,
      indicator: AUTH_REJECTED_INDICATOR,
      fallback: true,
      server: null,
      capabilities: null,
      featureFlags: LOCAL_FLAGS,
      error: error || null,
    };
  }

  function reconnectingMcpState() {
    return {
      provider: 'mcp',
      reconnecting: true,
      attempting: false,
      serverReachable: false,
      indicator: savedServer ? mcpReconnectingIndicator(savedServer.name) : 'MCP: (reconnecting…)',
      fallback: false,
      server: savedServer,
      capabilities: withoutOperations(savedCaps),
      featureFlags: savedFlags || LOCAL_FLAGS,
      error: null,
    };
  }

  function initialRetryingState(error) {
    return {
      provider: 'local',
      reconnecting: true,
      attempting: false,
      serverReachable: false,
      indicator: LOCAL_RETRYING_INDICATOR,
      fallback: true,
      server: null,
      capabilities: null,
      featureFlags: LOCAL_FLAGS,
      error: error || null,
    };
  }

  // A connection attempt from a Local board is live (KBT-LH1-S6/N5): the initial connect,
  // a Local retry-loop attempt, the switch, an explicit retry from auth-rejected or from
  // Local (MCP unavailable). ONE label for all of them — "connecting…" — on the indicator
  // and on the (disabled) Retry now button. `reconnecting` stays true inside the Local
  // retry loop; `fallback` is false only for the first connect from a pristine Local
  // board (no retry control shown there: nothing has failed yet).
  function connectingState({ reconnecting: inLoop = false, fallback = true, error = null } = {}) {
    return {
      provider: 'local',
      reconnecting: inLoop,
      attempting: true,
      serverReachable: false,
      indicator: LOCAL_CONNECTING_INDICATOR,
      fallback,
      server: null,
      capabilities: null,
      featureFlags: LOCAL_FLAGS,
      error,
    };
  }

  function connectedState(server, caps, flags) {
    return {
      provider: 'mcp',
      reconnecting: false,
      attempting: false,
      serverReachable: false,
      // A server advertising the read pair but not all four card_* write tools is a
      // valid read-only backend (caps.canWrite === false): "MCP: <name> (read-only)".
      indicator: caps.canWrite ? mcpIndicator(server.name) : `${mcpIndicator(server.name)} (read-only)`,
      fallback: false,
      server,
      capabilities: caps,
      featureFlags: flags,
      error: null,
    };
  }

  const getState = () => ({ ...state });
  const emit = () => { if (disposed) return; for (const fn of listeners) fn(getState()); };

  function setLocal(fallback, error) {
    stopPolling();
    provider = null;
    state = localState(fallback, error);
    emit();
  }

  function stopReconnect() {
    if (reconnectHandle != null) { cancel(reconnectHandle); reconnectHandle = null; }
    reconnecting = false;
    reconnectAttempt = 0;
  }

  function discardPending() {
    if (pendingMcpProvider) closeProvider(pendingMcpProvider);
    pendingMcpProvider = null;
    pendingMcpResult = null;
  }

  // Enter reconnect loop after mid-session poll strike limit.
  // Keeps provider === 'mcp' (so mcpActive stays true, board keeps last-known data).
  function enterReconnecting() {
    if (disposed || reconnecting) return;
    reconnecting = true;
    reconnectAttempt = 0;
    stopPolling();
    closeProvider(provider);
    provider = null;
    state = reconnectingMcpState();
    emit();
    scheduleReconnect();
  }

  // Enter retry loop after a failed initial connect (or a failed switch).
  // Stays provider === 'local' (no MCP data to preserve); the board renders local store.
  function enterInitialFailureRetrying(error) {
    if (disposed) return;
    reconnecting = true;
    reconnectAttempt = 0;
    state = initialRetryingState(error);
    emit();
    scheduleReconnect();
  }

  function scheduleReconnect() {
    if (disposed || !reconnecting || liveAttempt) return;
    if (reconnectHandle != null) cancel(reconnectHandle); // at most one backoff timer
    reconnectHandle = schedule(() => {
      reconnectHandle = null;
      if (disposed || !reconnecting || liveAttempt) return undefined;
      return runAttempt('reconnect');
    }, backoffMs(reconnectAttempt));
  }

  /* ---- a 401: deterministic, a rejected token never heals ---- */
  function authReject(err) {
    supersedeAttempt();
    stopReconnect();
    unreachableStrikes = 0;
    strikeLimitReached = false;
    pendingFatals = [];
    stopPolling();
    discardPending();
    closeProvider(provider);
    provider = null;
    authRejected = true;
    // The board is Local now (no MCP model is kept): a later retry that fails recovers on
    // the Local retry path, never as MCP-reconnecting (KBT-LH1-N3).
    wasConnected = false;
    state = authRejectedState({ code: 'auth', message: (err && err.message) || 'authentication failed' });
    emit();
  }

  /* ---- connection attempts ---- */
  const isLive = (a) => !disposed && liveAttempt === a;
  function endAttempt(a) { if (liveAttempt === a) liveAttempt = null; }

  // Supersede the live attempt, if any: close its candidate and cancel its pending timeout
  // now, not when its call settles (KBT-LH1-S3). Its continuation sees it is no longer live.
  function supersedeAttempt() {
    const a = liveAttempt;
    if (!a) return;
    liveAttempt = null;
    closeProvider(a.candidate);
    a.candidate = null; // closed: the continuation has nothing left to close
    if (a.abort) a.abort();
  }

  function readIncludeArchived() {
    return typeof includeArchived === 'function' ? !!includeArchived() : !!includeArchived;
  }

  // Show that an attempt is running (the Retry now button disables on state.attempting).
  // A mid-session reconnect keeps showing the last-known MCP board as reconnecting; every
  // attempt from a Local board shows "Local (MCP connecting…)" until its snapshot is
  // applied or it fails — including the first connect from a pristine Local board
  // (KBT-LH1-S6/N5).
  function showAttemptStart(a) {
    if (a.kind === 'reconnect' && wasConnected) {
      state = { ...reconnectingMcpState(), attempting: true };
    } else if (a.kind === 'reconnect') {
      state = connectingState({ reconnecting: true, error: state.error });
    } else if (a.kind === 'switch') {
      state = connectingState();
    } else {
      // 'connect': pristine Local (nothing failed yet) → no retry control; from auth-
      // rejected or Local (MCP unavailable) the control stays shown, disabled.
      const pristine = state.provider === 'local' && !state.fallback && !state.reconnecting && !state.serverReachable;
      state = connectingState({ fallback: !pristine });
    }
    emit();
  }

  /**
   * One connection attempt: kind 'connect' (activate), 'reconnect' (backoff timer or
   * Retry now while `reconnecting`) or 'switch' (switchToMcp, adopting the parked
   * provider whose handshake already succeeded, if there is one). `automatic`: a switch
   * the user did not choose, which a local edit stops. Never throws.
   */
  async function runAttempt(kind, adopted = null, automatic = false) {
    const a = { id: ++attemptSeq, kind, automatic, candidate: adopted ? adopted.provider : null };
    liveAttempt = a;
    showAttemptStart(a);
    // A subscriber of that notification may have torn the connection down (or superseded
    // this attempt): construct no provider and send no handshake; an adopted (parked)
    // provider is closed instead of used (KBT-LH2-S4).
    if (!isLive(a)) { closeProvider(a.candidate); endAttempt(a); return; }
    let res = adopted ? adopted.result : null;
    try {
      if (!a.candidate) {
        let p = null;
        // onFatal names its source provider: a candidate's (or retired provider's)
        // fatal is never the current provider's, so degradeOnFatal ignores it — the
        // attempt classifies its own failure below.
        p = makeProvider({ onFatal: (err) => degradeOnFatal(err, p) });
        a.candidate = p;
        // connect() runs the MCP initialize handshake + tools/list and rejects a
        // server missing any REQUIRED_TOOLS (incompatible_server).
        res = await withTimeout(a, p.connect(), pingTimeoutMs, schedule, cancel);
        // Superseded while the handshake was in flight (teardown): discard, close.
        if (!isLive(a)) { closeProvider(a.candidate); return; }
        if (kind === 'reconnect' && !wasConnected) { parkPending(a, res); return; }
      }
      // The first poll, on the PRIVATE candidate. Nothing can reach it meanwhile:
      // getProvider() is null and pollNow() is a no-op without a current provider.
      // Each first-poll call has the handshake's timeout (KBT-LH1-N2): a hanging
      // board_get or card_list fails the attempt (candidate closed, next backoff armed)
      // instead of holding it live — and Retry now disabled — forever.
      const flags = flagsOf(res.capabilities);
      const incArch = readIncludeArchived();
      const boardOut = await withTimeout(a, a.candidate.getBoard(), pingTimeoutMs, schedule, cancel, 'mcp first poll timeout (board_get)');
      // Superseded or torn down while board_get was in flight: send no card_list and arm
      // no timeout for it (KBT-LH2-N1).
      if (!isLive(a)) { closeProvider(a.candidate); return; }
      const { cards } = await withTimeout(
        a, a.candidate.list({ includeDeleted: false, includeArchived: incArch }),
        pingTimeoutMs, schedule, cancel, 'mcp first poll timeout (card_list)',
      );
      if (!isLive(a)) { closeProvider(a.candidate); return; }
      // Apply the first snapshot BEFORE the candidate becomes the provider.
      applyModel(buildModel(boardOut && boardOut.board, cards, incArch, boardOut, flags));
      if (!isLive(a)) { closeProvider(a.candidate); return; }
      promote(a, res, flags);
    } catch (e) {
      closeProvider(a.candidate);
      if (!isLive(a)) return;
      failAttempt(a, e);
    } finally {
      endAttempt(a);
    }
  }

  // The attempt succeeded: its candidate becomes the current provider, the board
  // turns connected, and the attempt arms the (single) poll timer.
  function promote(a, res, flags) {
    endAttempt(a);
    stopReconnect();
    stopPolling();
    const caps = res.capabilities;
    wasConnected = true;
    authRejected = false;
    localEdited = false;
    savedServer = res.server;
    savedCaps = caps;
    savedFlags = flags;
    unreachableStrikes = 0;
    strikeLimitReached = false;
    pollGeneration += 1; // anything older still in flight is superseded
    const p = a.candidate;
    provider = p;
    state = connectedState(res.server, caps, flags);
    // Arm the poll timer BEFORE notifying (KBT-LH1 Neon): a subscriber that sees
    // "connected" always sees a polling board.
    scheduleNext(pollLoop, p);
    emit();
  }

  // Initial-load recovery: park the handshaken provider and let App.jsx decide.
  function parkPending(a, res) {
    endAttempt(a);
    stopReconnect();
    discardPending();
    pendingMcpProvider = a.candidate;
    pendingMcpResult = { server: res.server, caps: res.capabilities };
    showServerReachable();
  }

  function showServerReachable() {
    state = {
      provider: 'local',
      reconnecting: false,
      attempting: false,
      serverReachable: true,
      indicator: LOCAL_SERVER_REACHABLE_INDICATOR,
      fallback: true,
      server: null,
      capabilities: null,
      featureFlags: LOCAL_FLAGS,
      error: null,
    };
    emit();
  }

  // The live attempt failed (its candidate is already closed).
  function failAttempt(a, e) {
    endAttempt(a);
    // A 401 from the live attempt — handshake or first poll — surfaces at once
    // (KBT-SC4-S4): retrying with the same credential cannot succeed.
    if (fatalKindOf(e) === 'auth') { authReject(e); return; }
    const error = { code: (e && e.code) || 'unreachable', message: (e && e.message) || 'connect failed' };
    if (a.kind === 'reconnect') {
      // Stay in the loop; only an applied snapshot ends recovery (KBT-SC3-S1).
      reconnectAttempt += 1;
      state = wasConnected ? reconnectingMcpState() : initialRetryingState(error);
      emit();
      scheduleReconnect();
      return;
    }
    // 'connect' or 'switch': back to the initial-load retry loop (Local stays usable).
    if (a.kind === 'connect') console.warn('MCP connect failed; entering retry loop:', error.message, e);
    enterInitialFailureRetrying(error);
  }

  /**
   * Mid-session degrade sink. A FATAL auth/connection failure on ANY provider op —
   * poll, card write, re-tier, escalation resolve; every op funnels through the
   * provider's call() choke point — can tear the WHOLE connection down. Wired into
   * the provider as `onFatal`. setLocal emits, so the subscribe→setSpineModel(null)
   * cascade fires and the board UI snaps to disconnected. ONLY the provider's fatal
   * classes ('auth' → 401, 'unreachable' → network/CORS) reach here;
   * validation_failed/conflict are op-level (isError results) and stay with the
   * caller's loud-revert.
   *
   *   source is not the CURRENT provider (a retired provider — with or without a
   *     replacement yet —, an attempt's private candidate, a parked or superseded one)
   *     → ignore, any kind, 401 included (KBT-SC2-S2, KBT-SC3-S2, KBT-SC4-S4). An
   *     attempt classifies its own candidate's failures (failAttempt).
   *   'auth' from the current provider → AUTH_REJECTED at once, no retry loop.
   *   already reconnecting / already Local → ignore.
   *   'unreachable' from the current provider:
   *     no poll of it in flight → a USER-INITIATED op → instant Local;
   *     a poll of it in flight → parked until those polls settle: the poll whose own
   *     call failed claims it as a (possible) strike; unclaimed → the user-op verdict.
   */
  function degradeOnFatal(err, source) {
    if (disposed) return;
    // Only the CURRENT provider's fatal counts (KBT-LH1 Neon): with no current provider
    // (an attempt running, reconnecting, Local) or an unnamed/other source — including a
    // fatal raised while a candidate was still being built (source still null) — ignore.
    if (!provider || source !== provider) return;
    if (fatalKindOf(err) === 'auth') { authReject(err); return; }
    if (reconnecting) return;
    if (state.provider !== 'mcp' || !provider) return;
    const waitFor = new Set([...pollsInFlight].filter((rec) => rec.provider === provider));
    if (waitFor.size && err && typeof err === 'object') {
      pendingFatals.push({ err, source: provider, waitFor });
      return;
    }
    userOpUnreachable(err);
  }

  function userOpUnreachable(err) {
    // Strike tolerance is poll-only per spec; a user-op failure is synchronous
    // evidence the spine is gone, not a transient network blip.
    unreachableStrikes = 0;
    strikeLimitReached = false;
    pendingFatals = [];
    // The board is Local (MCP unavailable) now: an explicit retry from here recovers on
    // the Local retry path (KBT-LH1-S5/N1, KBT-LH1-N3).
    wasConnected = false;
    closeProvider(provider);
    setLocal(true, { code: 'unreachable', message: (err && err.message) || 'connection lost' });
  }

  /* ---- polling (only while a CURRENT provider is live; realtime:false ⇒ poll) ---- */
  function buildModel(board, cards, includedArchived, boardOut, flags = state.featureFlags) {
    return {
      columns: toBoardColumns(board && board.columns),
      // The board's tag catalog (board_get → board.tags), mapped to the local
      // catalog shape { id, name, color }; tier:N left out, a missing/malformed
      // field → []. Re-fetched every tick, so a tag that first appears on a card
      // gains its chip on the next poll (see spine-tag-catalog.js).
      tags: toBoardTags(board && board.tags),
      cards: (cards || []).filter((c) => c && c.column_id != null),
      flags,
      // Which fetch mode produced this model (spec v0.4.0): only a model built from
      // an include_archived:true fetch carries PURGE AUTHORITY over archived cards —
      // the consumer's reconcile (reconcileSpineModel) keys off this flag.
      includedArchived: !!includedArchived,
      // board_get's optional tag-catalog keys (tag_catalog_incomplete,
      // tag_read_skipped, tag_read_skipped_unidentified), validated again here
      // because makeProvider is injectable. Present only when valid, so a
      // complete catalog builds the same model as before and a later complete
      // poll clears the board's notice on its own.
      ...readTagCatalogKeys(boardOut),
    };
  }
  async function pollOnce() {
    // No current provider (an attempt is running, reconnecting, Local, torn down) →
    // nothing to poll: a pollNow() here (e.g. the Show archived toggle) can never
    // complete recovery (KBT-SC3-S1).
    if (disposed || state.provider !== 'mcp' || state.reconnecting || !provider) return;
    const active = provider;
    const generation = ++pollGeneration;
    // Full snapshot each tick: board_get for columns + tags, card_list for the live
    // cards. The server's `column_id` is authoritative — never recomputed here.
    const rec = { generation, provider: active };
    pollsInFlight.add(rec);
    try {
      // Re-read per tick so a "Show archived" toggle flips the NEXT poll's fetch.
      const incArch = readIncludeArchived();
      let boardOut;
      let cards;
      try {
        boardOut = await active.getBoard();
        ({ cards } = await active.list({ includeDeleted: false, includeArchived: incArch }));
      } catch (e) {
        countPollStrike(e, generation, active);
        throw e;
      }
      const { board } = boardOut;
      // Re-check AFTER the awaits (FIX A): a teardown or a mid-poll degrade can land
      // while these were in flight.
      if (disposed || state.provider !== 'mcp' || state.reconnecting) return;
      // ONE generation rule (KBT-SC3-S4): only the newest started poll of the current
      // provider publishes AND clears strikes. A retired provider's poll or a
      // superseded one changes nothing (KBT-SC-S1, KBT-SC2-S3).
      if (active !== provider || generation !== pollGeneration) return;
      unreachableStrikes = 0;
      // The same rule clears a strike limit still waiting on a parked fatal: a newer
      // clean poll means the spine answers, so that older limit must not later enter
      // reconnecting when the parked fatal's poll settles (KBT-LH2-N2).
      strikeLimitReached = false;
      applyModel(buildModel(board, cards, incArch, boardOut));
    } finally {
      pollsInFlight.delete(rec);
      settlePendingFatals(rec);
    }
  }
  /**
   * A poll's provider call failed. Claim the error if degradeOnFatal parked it (an
   * 'unreachable' of the current provider while this poll was in flight); count it as a
   * strike ONLY when this poll is still the newest started and its provider still the
   * current one (the same generation rule as publishing). At the limit → RECONNECTING.
   */
  function countPollStrike(err, generation, active) {
    const i = pendingFatals.findIndex((f) => f.err === err);
    if (i < 0) return; // not a fatal routed through degradeOnFatal (or ignored there)
    pendingFatals.splice(i, 1);
    if (disposed || reconnecting || state.provider !== 'mcp' || state.reconnecting) return;
    if (active !== provider || generation !== pollGeneration) return; // superseded
    unreachableStrikes += 1;
    if (unreachableStrikes < POLL_UNREACHABLE_STRIKE_LIMIT) return;
    unreachableStrikes = 0;
    // Not reconnecting YET: the poll's settle decides, after any parked user-op fatal
    // (which wins) has had its verdict (KBT-LH1-S1/N4).
    strikeLimitReached = true;
  }
  /** A poll settled: a parked fatal no poll claimed, once every poll it waited on has
   *  settled, was a user operation's failure → the user-op verdict (KBT-SC4-S5). That
   *  verdict takes precedence over a strike limit reached by the same polls: only when
   *  no parked fatal of the current provider is left does the strike limit enter
   *  RECONNECTING (KBT-LH1-S1/N4). */
  function settlePendingFatals(rec) {
    const ready = [];
    pendingFatals = pendingFatals.filter((f) => {
      f.waitFor.delete(rec);
      if (f.waitFor.size) return true;
      ready.push(f);
      return false;
    });
    for (const f of ready) {
      if (disposed || reconnecting || state.provider !== 'mcp' || f.source !== provider) continue;
      userOpUnreachable(f.err);
      return;
    }
    if (!strikeLimitReached) return;
    if (pendingFatals.some((f) => f.source === provider)) return; // still undecided
    strikeLimitReached = false;
    if (disposed || reconnecting || state.provider !== 'mcp' || !provider) return;
    enterReconnecting();
  }
  function scheduleNext(loop, loopProvider) {
    // Guard: do not re-arm during reconnect (state.reconnecting true) or after teardown.
    if (disposed || state.provider !== 'mcp' || state.reconnecting) return;
    // Only the current connection's loop may re-arm (KBT-SC2-S3): a scheduled poll whose
    // loop was stopped/restarted, or whose provider was replaced, while it ran is stale.
    if (loop !== pollLoop || loopProvider !== provider || !provider) return;
    // Idempotent: at most one pending poll timer, ever. Keep the one already armed.
    if (pollHandle != null) return;
    pollHandle = schedule(async () => {
      pollHandle = null;
      if (disposed) return; // a timer that fired after teardown does nothing (FIX A)
      try {
        await pollOnce();
      } catch (e) {
        // The poll threw: (1) a fatal that ENTERED RECONNECTING (the STRIKE_LIMIT-th
        // consecutive 'unreachable') — the guard below stops the loop cleanly; (2) a
        // TOLERATED strike left state 'mcp', !reconnecting — keep polling so a recovery
        // heals it; (3) a non-fatal poll error must NOT silently kill the loop.
        if (disposed || state.provider !== 'mcp' || state.reconnecting) return;
        console.warn('MCP poll error (non-fatal or tolerated strike); continuing to poll:', (e && e.message) || e);
      }
      scheduleNext(loop, loopProvider);
    }, interval);
  }
  function stopPolling() {
    pollLoop += 1; // retires the running loop: its in-flight poll will not re-arm (KBT-SC2-S3)
    if (pollHandle != null) { cancel(pollHandle); pollHandle = null; }
  }

  /* ---- the auto-detect activation (connect / retry) ---- */
  async function activate() {
    // One live attempt at a time; an already-connected controller keeps its provider.
    if (disposed || liveAttempt || provider) return getState();
    // Reset any backoff loop (manual retry or fresh connect).
    stopReconnect();
    authRejected = false;
    // Discard any pending initial-load provider that the user hasn't accepted yet.
    discardPending();
    if (!wantsMcp) { setLocal(false, null); return getState(); }
    await runAttempt('connect');
    return getState();
  }

  /** Local (MCP unavailable): a user op's unreachable dropped the board to Local; there
   *  is no retry loop, so only an explicit retry reconnects (KBT-LH1-S5/N1). */
  const isLocalUnavailable = () => wantsMcp && !reconnecting && !authRejected && !provider
    && !pendingMcpProvider && state.provider === 'local' && state.fallback && !state.serverReachable;

  /**
   * Manual "retry now" affordance — the ONE retry action, the same in every state:
   *  - an attempt is live → nothing (owner decision: no second attempt, no cancel; the
   *    button is disabled meanwhile);
   *  - a backoff wait (mid-session reconnecting OR the Local retry loop) → cancel the
   *    pending timer and run the attempt now, resetting the step count; the attempt
   *    keeps the loop's path (never collapses MCP-reconnecting to Local) (KBT-LH1-N3);
   *  - auth-rejected or Local (MCP unavailable) → a fresh connect attempt (the token may
   *    have been updated in memory); on failure it enters the Local retry loop;
   *  - anything else (pristine Local, connected, server reachable) → nothing; the
   *    button is not shown there (see retryControl).
   * Resolves with the state after.
   */
  function retryNow() {
    if (disposed || liveAttempt) return Promise.resolve(getState());
    if (reconnecting) {
      if (reconnectHandle != null) { cancel(reconnectHandle); reconnectHandle = null; }
      reconnectAttempt = 0;
      return runAttempt('reconnect').then(getState);
    }
    if (authRejected || isLocalUnavailable()) return activate();
    return Promise.resolve(getState());
  }

  /** connect()/retry(): a fresh connect attempt (from Local, the Local retry loop,
   *  auth-rejected or Local (MCP unavailable)). During MID-SESSION reconnecting it is
   *  the same as retryNow — a no-op while an attempt is live, otherwise the next
   *  reconnect attempt now — so it never collapses the board to Local (KBT-LH1-N3).
   *  KNOWN DIFFERENCE (KBT-LH2-S8/N3, kept): in the LOCAL retry loop this is a fresh
   *  connect attempt (activate) that connects at once on success, whereas Retry now runs
   *  the loop's next attempt, which parks a reachable provider for the switch decision.
   *  Routing this through retryNow breaks the existing test "retry: manual retry after
   *  initial connect failure recovers when server comes up", so it stays as is. */
  function connectOrRetry() {
    if (disposed || liveAttempt) return Promise.resolve(getState());
    if (reconnecting && wasConnected) return retryNow();
    return activate();
  }

  return {
    connect: connectOrRetry,
    retry: connectOrRetry,
    disconnect() {
      // Idempotent teardown (FIX A): flip disposed FIRST so every in-flight continuation
      // (attempt, poll, subscriber notify, applyModel, degradeOnFatal) early-returns,
      // then release the provider and snap state to Local. A live attempt is superseded:
      // its candidate is closed now and its late result is discarded.
      if (disposed) return;
      disposed = true;
      authRejected = false;
      supersedeAttempt();
      pendingFatals = [];
      stopReconnect();
      discardPending();
      closeProvider(provider);
      setLocal(false, null); // stopPolling + provider=null + state→Local(clean); emit is disposed-gated (no notify)
    },
    getState,
    /** The CURRENT MCP provider (board writes go through it; a stale-version write
     *  surfaces the SAME code:'conflict' shape as a local conflict — parity). null
     *  while an attempt's candidate has not yet had its first snapshot applied. */
    getProvider: () => provider,
    supportsRealtime: () => !!(state.capabilities && state.capabilities.realtime),
    /** Manual sync affordance (board "refresh" button) — one poll cycle, no timer. */
    pollNow: pollOnce,
    isPolling: () => pollHandle != null,
    isReconnecting: () => reconnecting,
    /** True while a connection attempt is live (Retry now does nothing then). */
    isAttempting: () => liveAttempt != null,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    /** Manual "retry now" affordance (see retryNow above). */
    retryNow,

    /** Called by App.jsx for every edit that changed the local store. In the Local retry loop
     *  it prevents the automatic switch. While an AUTOMATIC switch runs, it stops it, up to
     *  the moment its first snapshot is applied: the candidate is closed and the board stays
     *  Local with the switch offered (KBT-LH1-S4). At any other time it does nothing. */
    notifyLocalEdited() {
      if (disposed) return;
      if (state.provider === 'local' && state.reconnecting) localEdited = true;
      if (!liveAttempt || !liveAttempt.automatic) return;
      localEdited = true;
      supersedeAttempt();
      showServerReachable();
    },

    /** Switch to the server found reachable and to MCP mode. Called by App.jsx either
     *  automatically ({ automatic: true }; does nothing after a local edit) or because the
     *  user chose it (the "switch?" affordance). Runs a 'switch' attempt — the same
     *  lifecycle as a reconnect: the provider stays private until its first snapshot is applied; a failure returns to
     *  the retry loop. It adopts the parked provider; after a stopped automatic switch there
     *  is none left, so the user's switch connects a new one. Resolves once the attempt has
     *  finished. */
    async switchToMcp({ automatic = false } = {}) {
      if (disposed || !state.serverReachable || liveAttempt) return;
      if (automatic && localEdited) return;
      const adopted = pendingMcpProvider && { provider: pendingMcpProvider, result: { server: pendingMcpResult.server, capabilities: pendingMcpResult.caps } };
      pendingMcpProvider = null;
      pendingMcpResult = null;
      await runAttempt('switch', adopted, automatic);
    },
  };
}

/**
 * PURGE-RULE GUARD (spec v0.4.0 §Archive, "Full-fetch purge interaction"): reconcile
 * a freshly polled model onto the previously held one WITHOUT letting a default
 * fetch purge archived cards. Archived cards are absent from a default full fetch
 * BY DESIGN — absence there is NOT deletion — so a locally-held card with non-null
 * `archived_at` that the new model omits is RETAINED (carried over verbatim). Purge
 * authority over archived cards requires an include_archived:true fetch: a model
 * built from one (`includedArchived`) replaces outright, and absence THERE is
 * authoritative. A card the new model DOES carry always takes the server copy
 * (fresh version/flags win — retention only fills absence, never overrides).
 * Non-archived cards keep the existing semantics: absent from any full fetch ⇒ gone.
 *
 * Pure and side-effect free — the board wires it as
 * `applyModel: (next) => setSpineModel(prev => reconcileSpineModel(prev, next))`.
 */
export function reconcileSpineModel(prev, next) {
  if (!prev || !next || next.includedArchived) return next;
  const seen = new Set((next.cards || []).map((c) => c.id));
  const retained = (prev.cards || []).filter((c) => c && c.archived_at != null && !seen.has(c.id));
  return retained.length ? { ...next, cards: [...(next.cards || []), ...retained] } : next;
}

/**
 * Production entry: build the controller from kanbantt_config with a real MCP
 * provider (Streamable HTTP + Bearer auth from config). The board's boot wiring
 * passes its refresh path as `applyModel` — no board component changes.
 */
export function createMcpConnectionFromConfig({ config, applyModel, authToken, fetchFn, schedule, cancel, pollIntervalMs, includeArchived } = {}) {
  // The controller passes its degrade sink as `hooks.onFatal` when it builds the
  // provider (see runAttempt); thread it through so a mid-session fatal error on any op
  // routes back to degradeOnFatal.
  const makeProvider = (hooks = {}) => createMCPProvider({
    baseUrl: config.mcp.url,
    // Auth v1: an explicit in-memory token (remember_token: false) takes precedence;
    // falls back to the stored config token (remember_token: true path).
    authToken: authToken != null ? authToken : (config.mcp && config.mcp.auth_token),
    fetchFn,
    onFatal: hooks.onFatal,
  });
  return createMcpConnection({ config, makeProvider, applyModel, schedule, cancel, pollIntervalMs, includeArchived });
}

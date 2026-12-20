// Live board overlay: merge asks read from the connected board into an
// imported (or demo) snapshot, in memory only. Pure; the view decides when
// it runs (connected, opted in this visit, not reconnecting).
//
// Review round 2: the overlay used to append live rows and a "live-board"
// source and re-validate. A live request id that the snapshot already used
// (an imported "esc:<id>" or "tag:<card>") or an existing "live-board"
// source failed duplicate-id validation and discarded every live ask; the
// error path then appended a second "live-board" source. Now:
//   - any existing "live-board" source is replaced, never duplicated (also on
//     the reconnecting and error paths);
//   - a live request whose id is already taken gets a fresh "live:" id. Ids
//     are only labels here: live and imported rows of the same ask still
//     merge in dedupeRequests by card identity or source identity, so a
//     resolved live badge closes the imported ask.
import { validateSnapshot } from './dash-schema.js';
import { requestsFromBoard } from './dash-adapters.js';
import { sanitizeError } from './dash-redact.js';

export const LIVE_SOURCE_ID = 'live-board';

const withoutLive = (sources) => sources.filter((s) => s.id !== LIVE_SOURCE_ID);

export function liveSource(status, now, extra = {}) {
  return {
    id: LIVE_SOURCE_ID,
    label: status === 'missing' ? 'Live board (reconnecting)' : 'Live board (escalations and owner tag)',
    mode: 'live',
    status,
    covers: ['requests'],
    fetched_at: status === 'missing' ? null : new Date(now).toISOString(),
    stale_after_hours: 1,
    ...extra,
  };
}

// Give every live row an id no other row uses.
export function uniqueIds(base, extra) {
  const taken = new Set(base.map((r) => r.id));
  return extra.map((r) => {
    let id = r.id;
    if (taken.has(id)) {
      id = `live:${r.id}`;
      for (let n = 2; taken.has(id); n += 1) id = `live:${r.id}:${n}`;
    }
    taken.add(id);
    return id === r.id ? r : { ...r, id };
  });
}

// base: a validated snapshot. cards: the board's cards. Returns a validated
// snapshot (never throws). `validate` is injectable for tests of the error
// path.
export function applyLiveOverlay(base, { cards, ownerTag, active = true, now = Date.now() } = {}, validate = validateSnapshot) {
  if (!active) {
    return { ...base, sources: [...withoutLive(base.sources), liveSource('missing', now)] };
  }
  // A card maps to a component through the component's card aliases or the
  // snapshot's own card rows ({ id, component }).
  const cardComp = new Map(base.cards.filter((k) => k.component).map((k) => [k.id, k.component]));
  const componentFor = (card) => base.components.find((c) => c.aliases.cards.includes(String(card.id)))?.id || cardComp.get(String(card.id)) || null;
  let extra;
  try {
    extra = uniqueIds(base.requests, requestsFromBoard(cards || [], { ownerTag, owner: base.owner.id, componentFor }));
  } catch (e) {
    return { ...base, sources: [...withoutLive(base.sources), liveSource('error', now, { error: `live board asks not read: ${sanitizeError(e)}` })] };
  }
  const merged = validate({
    ...base,
    requests: [...base.requests, ...extra],
    sources: [...withoutLive(base.sources), liveSource('ok', now)],
    data_class: base.data_class === 'live' ? 'live' : 'mixed',
  });
  if (merged.ok) return merged.snapshot;
  // Report failure, don't hide it: the snapshot stays as imported and the
  // live feed shows as an error with the reason (one live source only).
  return { ...base, sources: [...withoutLive(base.sources), liveSource('error', now, { error: `live board asks not added: ${sanitizeError(merged.errors[0] || 'validation failed')}` })] };
}

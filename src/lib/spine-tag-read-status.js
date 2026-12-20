/**
 * Spine tag-catalog read status — validates the OPTIONAL top-level keys the
 * spine's board_get returns next to `board` / `kanbantt_schema_version` when it
 * could not read every card's tags into board.tags, and turns them into the
 * plain-text notice the MCP board shows (owner condition 2026-12-18: Kanbantt
 * must show WHICH cards were skipped, not just a flag).
 *
 * The wire keys (spec §board_get tag-catalog keys):
 *  - tag_catalog_incomplete: true — absent when the catalog is complete.
 *  - tag_read_skipped: sorted card ids, each exactly as card_list returns it.
 *    Present only when non-empty. A listed card's free-form tags are missing
 *    from board.tags. A listed id is NOT guaranteed to be in card_list.
 *  - tag_read_skipped_unidentified: [{ rowid, id_repr, data_id_repr }] sorted by
 *    rowid — stored rows the spine could not turn into a card id. id_repr and
 *    data_id_repr are DISPLAY strings (data_id_repr may be null), never card ids.
 *    Present only when non-empty. Ratified Spine-side 2026-12-19; optional here.
 *  - incomplete with neither list: the whole catalog read failed and board.tags
 *    holds only the tier tags.
 *
 * Validation rule: a wrong type becomes ABSENT, never a throw. Entries inside a
 * list that have the wrong shape are dropped (an unidentified entry needs an
 * integer rowid, a string id_repr, and data_id_repr present as a string or null);
 * a list left empty is absent. When a supplied non-empty list loses EVERY entry,
 * the internal key tag_read_details_dropped: true records it, so the notice does
 * not mistake it for the whole-catalog failure. Validated output carries the SAME
 * key names, so it is idempotent (validating an already-validated object gives
 * the same keys back).
 *
 * Pure and dependency-free (no SDK import), so it loads under plain `node --test`.
 */

export const TAG_CATALOG_KEYS = Object.freeze([
  'tag_catalog_incomplete',
  'tag_read_skipped',
  'tag_read_skipped_unidentified',
]);

/** Visible-list cap for each list in the notice; the rest is "and N more". */
export const NOTICE_LIST_CAP = 20;

function validSkipped(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  const seen = new Set();
  for (const id of v) {
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length ? out : null;
}

/**
 * KBT-SC-S3: an entry is valid only when rowid is an integer, id_repr is a
 * string, and data_id_repr is a string or EXPLICITLY null (key present, value
 * null). A missing or wrong-typed data_id_repr drops the entry — never coerced.
 */
function isValidUnidentified(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
  if (!Number.isSafeInteger(e.rowid) || typeof e.id_repr !== 'string') return false;
  if (!Object.prototype.hasOwnProperty.call(e, 'data_id_repr')) return false;
  return typeof e.data_id_repr === 'string' || e.data_id_repr === null;
}

function validUnidentified(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const e of v) {
    if (!isValidUnidentified(e)) continue;
    out.push({ rowid: e.rowid, id_repr: e.id_repr, data_id_repr: e.data_id_repr });
  }
  return out.length ? out : null;
}

/**
 * Kanbantt-internal key (NOT a wire key): true when the server sent a non-empty
 * tag_read_skipped or tag_read_skipped_unidentified list and validation dropped
 * EVERY entry. The notice then says unreadable rows were reported but their
 * details could not be shown, instead of the whole-catalog-failure line (KBT-SC-S3).
 * Carried on the validated output so re-validating the polled model keeps it.
 */
export const TAG_READ_DETAILS_DROPPED = 'tag_read_details_dropped';

const allDropped = (raw, valid) => Array.isArray(raw) && raw.length > 0 && !valid;

/**
 * Read the three keys off a board_get result (or a polled model) and return ONLY
 * the valid ones — `{}` when none is present or valid (a complete catalog) —
 * plus the internal `tag_read_details_dropped: true` when a supplied list lost
 * every entry to validation.
 * @param {unknown} src
 * @returns {{ tag_catalog_incomplete?: true, tag_read_skipped?: string[],
 *   tag_read_skipped_unidentified?: { rowid: number, id_repr: string, data_id_repr: string|null }[],
 *   tag_read_details_dropped?: true }}
 */
export function readTagCatalogKeys(src) {
  if (!src || typeof src !== 'object') return {};
  const out = {};
  if (src.tag_catalog_incomplete === true) out.tag_catalog_incomplete = true;
  const skipped = validSkipped(src.tag_read_skipped);
  if (skipped) out.tag_read_skipped = skipped;
  const unidentified = validUnidentified(src.tag_read_skipped_unidentified);
  if (unidentified) out.tag_read_skipped_unidentified = unidentified;
  if (src[TAG_READ_DETAILS_DROPPED] === true
    || allDropped(src.tag_read_skipped, skipped)
    || allDropped(src.tag_read_skipped_unidentified, unidentified)) {
    out[TAG_READ_DETAILS_DROPPED] = true;
  }
  return out;
}

/**
 * Provider seam: return the board_get result with the three keys replaced by
 * their validated form (invalid ones removed). A result carrying none of the
 * keys is returned AS-IS (same object) — normal responses are unchanged. The
 * internal tag_read_details_dropped key is never accepted from the server: it is
 * stripped before validation and only set by validation itself.
 */
export function withTagCatalogKeys(out) {
  if (!out || typeof out !== 'object') return out;
  const owned = [...TAG_CATALOG_KEYS, TAG_READ_DETAILS_DROPPED];
  if (!owned.some((k) => k in out)) return out;
  const rest = { ...out };
  for (const k of owned) delete rest[k];
  const wire = {};
  for (const k of TAG_CATALOG_KEYS) if (k in out) wire[k] = out[k];
  return { ...rest, ...readTagCatalogKeys(wire) };
}

/**
 * The board's archive visibility rule (KBT-SC-S2) — the ONE rule both the board
 * filter (App.jsx filteredTasks) and the notice's on-board split use: a deleted
 * card is never shown, and an archived card (non-null archived_at) is shown only
 * while "Show archived" is on. Cards without archived_at (local mode) are visible.
 */
export function isCardArchiveVisible(card, showArchived) {
  if (!card || card.deleted_at) return false;
  return card.archived_at == null || !!showArchived;
}

/** Ids of the cards the board shows under the archive visibility rule. */
export function visibleBoardCardIds(cards, showArchived) {
  return (cards || []).filter((c) => isCardArchiveVisible(c, showArchived)).map((c) => c.id);
}

/** The card ids whose tags were not read (every skipped id, visibility not applied). */
export function tagsNotReadIds(model) {
  return new Set(readTagCatalogKeys(model).tag_read_skipped || []);
}

const plural = (n, one, many) => (n === 1 ? one : many);

function capped(list, cap) {
  return { items: list.slice(0, cap), more: Math.max(0, list.length - cap) };
}

/** "and N more" label for a capped list (null when nothing is hidden). */
export function moreLabel(more) {
  return more > 0 ? `and ${more} more` : null;
}

/** One unidentified entry as display text: rowid plus the two stored values. */
export function unidentifiedLabel(e) {
  const dataId = e.data_id_repr == null ? '(null)' : e.data_id_repr;
  return `rowid ${e.rowid} · stored id: ${e.id_repr} · stored data id: ${dataId}`;
}

/**
 * Build the notice the MCP board shows, or null when the catalog is complete.
 * Every string in the result is plain text for React to render as text.
 *
 * A notice is shown when the model says the catalog is incomplete, and also
 * when a skipped list arrives without the flag (the list alone already means
 * some tags were not read — showing it is the safer reading).
 *
 * `boardCardIds` must be the cards the board actually SHOWS (KBT-SC-S2) — build
 * it with visibleBoardCardIds so an archived card hidden by "Show archived" off
 * is listed as not on the board and gets no marker. `markIds` is the set the
 * board uses for the per-card "tags not read" marker.
 *
 * @param {object|null} model        the polled spine model
 * @param {Iterable<string>} boardCardIds  ids of the cards visible on the board
 * @param {number} [cap]             visible entries per list
 */
export function tagCatalogNotice(model, boardCardIds, cap = NOTICE_LIST_CAP) {
  const keys = readTagCatalogKeys(model);
  const skipped = keys.tag_read_skipped || null;
  const unidentified = keys.tag_read_skipped_unidentified || null;
  const detailsDropped = !!keys[TAG_READ_DETAILS_DROPPED];
  if (!keys.tag_catalog_incomplete && !skipped && !unidentified && !detailsDropped) return null;

  const onBoardSet = new Set(boardCardIds || []);
  const notice = { skipped: null, unidentified: null, dropped: null, unread: null, markIds: new Set() };

  if (skipped) {
    const onBoard = skipped.filter((id) => onBoardSet.has(id));
    const notOnBoard = skipped.filter((id) => !onBoardSet.has(id));
    for (const id of onBoard) notice.markIds.add(id);
    const n = skipped.length;
    notice.skipped = {
      total: n,
      message: `Tags could not be read for ${n} ${plural(n, 'card', 'cards')}. `
        + `${plural(n, 'Its', 'Their')} free-form tags are missing from the tag list and filters.`,
      // "On the board" = the card can be opened (it passes the archive/deletion
      // visibility rule), not that it is in the current view: filters may hide it
      // (KBT-SC2-S4, owner decision — the split stays, the label says so).
      onBoardLabel: 'On the board (marked "tags not read"; may be hidden by your filters):',
      onBoard: capped(onBoard, cap),
      notOnBoardLabel: 'Not on the board:',
      notOnBoard: capped(notOnBoard, cap),
    };
  }

  if (unidentified) {
    const n = unidentified.length;
    const shown = capped(unidentified, cap);
    notice.unidentified = {
      total: n,
      message: `Tags could not be read for ${n} stored ${plural(n, 'row', 'rows')} that could not be matched to a card. `
        + 'The values below are stored values, not card ids.',
      // key carries the index too, so a repeated rowid can't collide as a React key.
      items: shown.items.map((e, i) => ({ key: `${i}:${e.rowid}`, label: unidentifiedLabel(e) })),
      more: shown.more,
    };
  }

  if (detailsDropped) {
    // A list WAS supplied, so this is not the whole-catalog failure (2c).
    notice.dropped = {
      message: 'Spine reported rows whose tags could not be read, but their details could not be shown.',
    };
  }

  if (!skipped && !unidentified && !detailsDropped) {
    notice.unread = {
      message: 'The tag catalog could not be read, so only tier tags are shown. Kanbantt will retry on the next poll.',
    };
  }

  return notice;
}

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
 * list that have the wrong shape are dropped; a list left empty is absent.
 * Validated output carries the SAME key names, so it is idempotent (validating
 * an already-validated object gives the same keys back).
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

function validUnidentified(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const e of v) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    if (!Number.isSafeInteger(e.rowid) || typeof e.id_repr !== 'string') continue;
    out.push({
      rowid: e.rowid,
      id_repr: e.id_repr,
      data_id_repr: typeof e.data_id_repr === 'string' ? e.data_id_repr : null,
    });
  }
  return out.length ? out : null;
}

/**
 * Read the three keys off a board_get result (or a polled model) and return ONLY
 * the valid ones — `{}` when none is present or valid (a complete catalog).
 * @param {unknown} src
 * @returns {{ tag_catalog_incomplete?: true, tag_read_skipped?: string[],
 *   tag_read_skipped_unidentified?: { rowid: number, id_repr: string, data_id_repr: string|null }[] }}
 */
export function readTagCatalogKeys(src) {
  if (!src || typeof src !== 'object') return {};
  const out = {};
  if (src.tag_catalog_incomplete === true) out.tag_catalog_incomplete = true;
  const skipped = validSkipped(src.tag_read_skipped);
  if (skipped) out.tag_read_skipped = skipped;
  const unidentified = validUnidentified(src.tag_read_skipped_unidentified);
  if (unidentified) out.tag_read_skipped_unidentified = unidentified;
  return out;
}

/**
 * Provider seam: return the board_get result with the three keys replaced by
 * their validated form (invalid ones removed). A result carrying none of the
 * keys is returned AS-IS (same object) — normal responses are unchanged.
 */
export function withTagCatalogKeys(out) {
  if (!out || typeof out !== 'object') return out;
  if (!TAG_CATALOG_KEYS.some((k) => k in out)) return out;
  const rest = { ...out };
  for (const k of TAG_CATALOG_KEYS) delete rest[k];
  return { ...rest, ...readTagCatalogKeys(out) };
}

/** The card ids whose tags were not read (for the per-card marker). */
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
 * @param {object|null} model        the polled spine model
 * @param {Iterable<string>} boardCardIds  ids of the cards on the board
 * @param {number} [cap]             visible entries per list
 */
export function tagCatalogNotice(model, boardCardIds, cap = NOTICE_LIST_CAP) {
  const keys = readTagCatalogKeys(model);
  const skipped = keys.tag_read_skipped || null;
  const unidentified = keys.tag_read_skipped_unidentified || null;
  if (!keys.tag_catalog_incomplete && !skipped && !unidentified) return null;

  const onBoardSet = new Set(boardCardIds || []);
  const notice = { skipped: null, unidentified: null, unread: null, markIds: new Set() };

  if (skipped) {
    const onBoard = skipped.filter((id) => onBoardSet.has(id));
    const notOnBoard = skipped.filter((id) => !onBoardSet.has(id));
    for (const id of onBoard) notice.markIds.add(id);
    const n = skipped.length;
    notice.skipped = {
      total: n,
      message: `Tags could not be read for ${n} ${plural(n, 'card', 'cards')}. `
        + `${plural(n, 'Its', 'Their')} free-form tags are missing from the tag list and filters.`,
      onBoardLabel: 'On the board (marked "tags not read"):',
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

  if (!skipped && !unidentified) {
    notice.unread = {
      message: 'The tag catalog could not be read, so only tier tags are shown. Kanbantt will retry on the next poll.',
    };
  }

  return notice;
}

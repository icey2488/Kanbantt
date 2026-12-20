/**
 * Spine tag catalog — maps a server Board's `tags` (board_get → board.tags) onto
 * the board's tag-catalog shape, the SAME shape the local store keeps
 * ({ id, name, color }, where `color` is a TAG_PALETTE key in App.jsx). With this
 * catalog the MCP board renders free-form card tags (e.g. `needs-erick`,
 * `chat-*`) as chips on cards and in the filter bar, and the existing filter
 * logic (which already keys off `card.tags`) can filter on them.
 *
 * Pure and dependency-free (no SDK import), so it loads under plain `node --test`.
 *
 * Rules:
 *  - A missing or malformed `tags` field (not an array) is an EMPTY catalog,
 *    never an error — the board keeps rendering, it just shows no tag chips.
 *  - Entries may be objects ({ id, name?, color? } per spec §Board) or bare id
 *    strings; anything without a non-empty string id is skipped. Duplicate ids
 *    keep the first occurrence; server order (the spine sorts by id) is kept.
 *  - Tier tags ("tier:N") are LEFT OUT. The tier is derived separately from the
 *    card's tags (spine-mcp-provider.js tierFromTags) and edited through the
 *    modal's Tier control / card_retier; listing it again as a free-form chip
 *    would duplicate it. A card's tier:N tag then has no catalog entry, so the
 *    views drop it from display exactly as they did before this catalog existed.
 *  - The label (`name`) is the tag id itself — spine free-form tags are already
 *    human-readable slugs (a-z0-9-), and search matches on it.
 *  - `color` is the server's color when it is one of the board's palette keys,
 *    otherwise a DETERMINISTIC default derived from the id (same id → same
 *    color on every poll and every device).
 */

/** The board's tag palette keys (App.jsx TAG_PALETTE / TAG_COLOR_CYCLE order).
 *  Kept in sync by hand; an unknown key would still render (TagChip falls back
 *  to slate), so drift is cosmetic, not a crash. */
export const TAG_COLOR_KEYS = Object.freeze(['blue', 'green', 'red', 'purple', 'amber', 'cyan', 'pink', 'orange', 'slate']);

/** A spine tier tag on the wire ("tier:3"); mirrors spine-mcp-provider TIER_WIRE_RE. */
const TIER_TAG_RE = /^tier:([1-9][0-9]*)$/;

export const isTierTag = (id) => typeof id === 'string' && TIER_TAG_RE.test(id);

/** Deterministic palette key for a tag id (FNV-1a 32-bit over UTF-16 code units). */
export function defaultTagColor(id) {
  let h = 0x811c9dc5;
  const s = String(id);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return TAG_COLOR_KEYS[h % TAG_COLOR_KEYS.length];
}

/**
 * Map board.tags → [{ id, name, color }] (the local catalog shape).
 * @param {unknown} tags  the raw `board.tags` value from board_get
 * @returns {{ id: string, name: string, color: string }[]}
 */
export function toBoardTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of tags) {
    const id = typeof entry === 'string' ? entry
      : entry && typeof entry === 'object' && typeof entry.id === 'string' ? entry.id
      : null;
    if (!id || seen.has(id) || isTierTag(id)) continue;
    seen.add(id);
    const serverColor = entry && typeof entry === 'object' ? entry.color : null;
    out.push({
      id,
      name: id,
      color: TAG_COLOR_KEYS.includes(serverColor) ? serverColor : defaultTagColor(id),
    });
  }
  return out;
}

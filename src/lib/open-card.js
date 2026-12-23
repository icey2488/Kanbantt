/**
 * What the buttons inside an open card do (KBT-TS2-S3, KBT-OC1). Pure: App.jsx carries it out.
 *
 * A card belongs to the board it was opened on, 'local' or 'live', and a live card to the
 * server it came from, also after the app has switched. Only a successful action closes it,
 * and only if no typed text would be lost; everything else stays on screen with a message
 * inside the card.
 */
export const LOCAL = 'local';
export const LIVE = 'live';

/** Where an action on a card goes: its own board, or why it goes nowhere ('offline' |
 *  'elsewhere' | 'readonly'). `live` is the app's connection now; `server` is the one the
 *  card was opened from. */
export function cardTarget(board, live, server) {
  if (board === LOCAL) return LOCAL;
  if (!live.active) return 'offline';
  if (live.server !== server) return 'elsewhere';
  if (live.reconnecting) return 'offline';
  return live.canWrite ? LIVE : 'readonly';
}

/* ---- what the user changed ---- */

const SHARED = ['title', 'description', 'effort', 'impact', 'depends_on'];
const LOCAL_FIELDS = [...SHARED, 'status', 'priority', 'startDate', 'dueDate', 'tags', 'checklist'];
const LIVE_FIELDS = [...SHARED, 'acceptance_criteria', 'tier', 'due'];
const TEXTS = ['title', 'description', 'acceptance_criteria'];
const LISTS = ['depends_on', 'tags', 'checklist'];
const UNORDERED = ['depends_on', 'tags'];

/** A field's value, with one form for "empty" whatever the card uses. */
const valueOf = (f, card) => {
  const v = card[f];
  if (TEXTS.includes(f)) return v || '';
  return LISTS.includes(f) ? v || [] : v ?? null;
};
const same = (f, a, b) => {
  const [x, y] = [a, b].map((card) => valueOf(f, card));
  const text = (v) => JSON.stringify(UNORDERED.includes(f) ? [...v].sort() : v);
  return text(x) === text(y);
};
const pick = (fields, card) => Object.fromEntries(fields.map((f) => [f, valueOf(f, card)]));
const omit = (card, fields) => Object.fromEntries(Object.entries(card).filter(([f]) => !(f in fields)));

/**
 * What is known about a card since it was opened:
 *   base    the card as opened, plus what a Save has stored since; null for a new card
 *   tried   what a Save tried to store without a confirmation
 *   triedAt the card's version at that time (live only)
 *   told    newer values on the board that the user was told about
 * `before`, `sent`: the fields that an action still on its way writes, as they were and as sent.
 * Where the card shows what was sent, no answer has confirmed that value yet.
 */
export const openedAs = (task, before = {}, sent = task) => ({ base: task && { ...task, ...whereShown(before, sent, task) }, tried: {}, told: {} });

/** The part of `values` for the fields where the card `task` shows the value in `sent`. */
const whereShown = (values, sent, task) => Object.fromEntries(Object.entries(values).filter(([f]) => same(f, sent, task)));

/** A tier that is set cannot be edited in the form (only re-tiered). */
export const tierLocked = (opened) => opened.base?.tier != null;

/** The fields the user changed since the card was opened, with their values. A field that a
 *  Save tried in vain still counts, also when it was put back: the attempt may have landed. */
export function changesSince(board, opened, draft) {
  const { base, tried } = opened;
  const fields = (board === LOCAL ? LOCAL_FIELDS : LIVE_FIELDS).filter((f) => {
    if (f === 'tier' && tierLocked(opened)) return false;
    return base ? f in tried || !same(f, base, draft) : draft[f] !== undefined;
  });
  return pick(fields, draft);
}

/**
 * What Save does with a titled card. `current`: the card on its board now, if it is there;
 * `columns` and `tags`: the ids the Local board has now.
 * Returns `changes` (the user's), and either
 *   result 'column'  the chosen column is gone
 *   result 'stale'   the board changed the same field; `told` has its newer values
 *   patch            the changes that the board does not certainly have already
 */
export function planSave(board, opened, draft, { current = null, columns = [], tags = [] } = {}) {
  // Tags that are gone from the Local board are left out, everywhere.
  const known = (card) => (board === LOCAL && card?.tags ? { ...card, tags: card.tags.filter((t) => tags.includes(t)) } : card);
  const [base, tried, told] = [opened.base, opened.tried, opened.told].map(known);
  const changes = changesSince(board, { base, tried }, known(draft));
  const fields = Object.keys(changes);
  if (board === LOCAL && 'status' in changes && !columns.includes(changes.status)) return { result: 'column', changes };
  if (!current) return { changes, patch: changes };
  const expected = (f) => (base && same(f, base, current)) || [changes, tried, told].some((c) => f in c && same(f, c, current));
  const clash = fields.filter((f) => !expected(f));
  if (clash.length) return { result: 'stale', told: pick(clash, current), changes };
  // While the version has not moved, an unconfirmed attempt may still have landed.
  const unsure = (f) => f in tried && opened.triedAt === current.version;
  return { changes, patch: pick(fields.filter((f) => unsure(f) || !same(f, changes, current)), changes) };
}

/** `opened` after an action. `changes`: the fields it wrote or tried to write. `reopened`: the
 *  card as its form showed it at opening, if the action was started before that. A field where
 *  it showed another value stays as it was, so it never counts as changed (KBT-OC2-S1). */
export function openedAfter(opened, { result, changes = {}, told = {}, version }, reopened = null) {
  if (reopened) [changes, told] = [whereShown(changes, changes, reopened), {}];
  if (result === 'done') {
    return { ...opened, base: { ...opened.base, ...changes }, tried: omit(opened.tried, changes), told: omit(opened.told, changes) };
  }
  if (result === 'unknown') return { ...opened, tried: { ...opened.tried, ...changes }, triedAt: version };
  return { ...opened, told: { ...opened.told, ...told } };
}

/** The newer values that a conflict answer brought, for the fields the user changed. */
export const toldBy = (changes, current) => pick(Object.keys(changes), current);

/* ---- what the card says ---- */

export const STILL_SENDING = 'An earlier change to this card is still on its way to the live board. You can save when it is done.';

const DONE = { save: 'Saved to', delete: 'Deleted from', archive: 'Archived on', unarchive: 'Unarchived on' };
const AGAIN = {
  save: 'Save again to write it over the newer card.',
  delete: 'Delete again to delete the newer card.',
  archive: 'Archive again to archive the newer card.',
  unarchive: 'Unarchive again to unarchive the newer card.',
  retier: 'confirm again to re-tier the newer card.',
};
const NAMES = { retier: 're-tier', resolve: 'decision' };

/**
 * The answer to an action (save, delete, archive, unarchive, retier, resolve) on a card of
 * `board`. `result`: 'done', 'untitled', what cardTarget() or planSave() said, what a failed
 * write proves (failureTruth in spine-snapback.js): 'stale' | 'gone' | 'unknown', or 'unsure'
 * after an unexpected error.
 * `liveShown`: the app shows the live board. `reason`: the error's text. `notice`: what the
 * app's notice says about a failure if the user has closed the card by then. `unsent`: names
 * of typed texts that Save does not send. `unsaved`: the form has changes.
 */
export function cardAnswer(action, board, result, { liveShown = false, reason = 'error', notice = null, unsent = [], unsaved = false } = {}) {
  const save = action === 'save';
  if (result === 'done') {
    if (!DONE[action]) return { done: true, close: false, text: null, notice: null }; // the card shows it
    const unseen = board === LOCAL && liveShown; // the user cannot see the board it went to
    const text = `${DONE[action]} the ${board} board.`;
    const archive = action === 'archive' || action === 'unarchive';
    const lost = archive && (unsaved || unsent.length > 0);
    const more = [
      save && unseen && 'This card is not on the live board.',
      save && unsent.length > 0 && `The ${unsent.join(' and the ')} you typed ${unsent.length > 1 ? 'were' : 'was'} not sent.`,
      lost && 'What you typed is not saved.',
    ].filter(Boolean);
    return {
      done: true,
      close: more.length === 0,
      text: [text, ...more].join(' '),
      notice: action === 'delete' && unseen ? text : null,
      ...(lost ? { lost } : {}),
    };
  }
  const name = NAMES[action] || action;
  const kept = 'Your text is still here.';
  const nothing = `Nothing was ${action === 'delete' ? 'deleted' : 'saved'}. ${kept}`;
  if (result === 'unsure') {
    const text = `This ${name} could not be confirmed.`;
    return { done: false, close: false, text: `${text} ${kept}`, notice: text };
  }
  const text = {
    untitled: `A card needs a title. ${nothing}`,
    offline: `There is no live connection. ${nothing}`,
    elsewhere: `The app is now connected to a different live board. ${nothing}`,
    readonly: `The live board is read-only. ${nothing}`,
    gone: `This card is no longer on the ${board} board. ${nothing}`,
    column: `That column no longer exists on the ${board} board. ${nothing.slice(0, -1)}; pick another column under Status and save again.`,
    stale: `This card changed on the ${board} board while it was open. ${nothing.slice(0, -1)}; ${AGAIN[action]}`,
  }[result] || (board === LOCAL
    // A two-part save may have stored its first part, so this does not say "nothing".
    ? `The local board could not ${save ? 'save all of' : 'delete'} this card. ${kept}${save ? ' Try Save again.' : ''}`
    : `The live board did not confirm this ${name} (${reason}). ${kept}`);
  return { done: false, close: false, text, notice };
}

const SENT = { retier: 'The tier was changed on the live board.', resolve: 'The decision was recorded on the live board.' };

/** The answer to a re-tier or a decision, whose box held `sent` then and holds `now` now. A text
 *  typed since stays in the card (`kept`), and the card says so (KBT-OC2-S2). */
export const withTypedSince = (action, answer, sent, now) => (
  answer.done && SENT[action] && now !== sent && now.trim()
    ? { ...answer, kept: true, lost: true, text: `${SENT[action]} What you typed since then is not sent.` } : answer);

/** What to do with an answer when it arrives. `open`: that card is still on screen;
 *  `changed`: something was typed after the button was pressed. */
export function onAnswer(answer, { open, changed }) {
  const close = open && answer.close && !changed;
  const show = open && !close && !!answer.text;
  return { close, show, notice: show ? null : answer.notice };
}

/** The message in the card; `changed`: something was typed since that answer's action. */
export const answerText = (answer, changed) => (answer.done && changed && !answer.lost
  ? `${answer.text} What you typed since then is not saved.` : answer.text);

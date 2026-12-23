/**
 * What Save and Delete inside an open card do (KBT-TS2-S3). Pure: App.jsx carries it out.
 *
 * A card belongs to the board it was opened on, 'local' or 'live', also after the app has
 * switched to the other one. Only a successful action closes it, and only if nothing was
 * typed meanwhile; everything else stays on screen with a message inside the card.
 */
export const LOCAL = 'local';
export const LIVE = 'live';

/** Where an action on a card goes: its own board, or why it goes nowhere
 *  ('offline' | 'readonly'). `live` is the app's connection now. */
export function cardTarget(board, live) {
  if (board === LOCAL) return LOCAL;
  if (!live.active || live.reconnecting) return 'offline';
  return live.canWrite ? LIVE : 'readonly';
}

/**
 * The answer to an action ('save' | 'delete') on a card of `board`.
 * `result`: 'done', 'untitled', what cardTarget() said, or what a failed write proves
 * (failureTruth in spine-snapback.js): 'stale' | 'gone' | 'unknown'.
 * `liveShown`: the app shows the live board. `reason`: the error's text. `notice`: what the
 * app's notice says about a failure if the user has closed the card by then.
 */
export function cardAnswer(action, board, result, { liveShown = false, reason = 'error', notice = null } = {}) {
  const save = action === 'save';
  if (result === 'done') {
    const unseen = board === LOCAL && liveShown; // the user cannot see the board it went to
    const text = `${save ? 'Saved to' : 'Deleted from'} the ${board} board.`;
    return {
      done: true,
      close: !(save && unseen),
      text: save && unseen ? `${text} This card is not on the live board.` : text,
      notice: !save && unseen ? text : null,
    };
  }
  const kept = 'Your text is still here.';
  const nothing = `Nothing was ${save ? 'saved' : 'deleted'}. ${kept}`;
  const again = save ? 'Save again to write it over the newer card.' : 'Delete again to delete the newer card.';
  const text = {
    untitled: `A card needs a title. ${nothing}`,
    offline: `There is no live connection. ${nothing}`,
    readonly: `The live board is read-only. ${nothing}`,
    gone: `This card is no longer on the ${board} board. ${nothing}`,
  }[result] || (board === LOCAL
    // A two-part save may have stored its first part, so this does not say "nothing".
    ? `The local board could not ${save ? 'save all of' : 'delete'} this card. ${kept}${save ? ' Try Save again.' : ''}`
    : result === 'stale'
      ? `This card changed on the live board while it was open. ${nothing.slice(0, -1)}; ${again}`
      : `The live board did not confirm this ${action} (${reason}). ${kept}`);
  return { done: false, close: false, text, notice };
}

/** What to do with an answer when it arrives. `open`: that card is still on screen;
 *  `changed`: something was typed after the button was pressed. */
export function onAnswer(answer, { open, changed }) {
  const close = open && answer.close && !changed;
  const show = open && !close;
  return { close, show, notice: show ? null : answer.notice };
}

/** The message in the card; `changed`: something was typed since that answer's action. */
export const answerText = (answer, changed) => (answer.done && changed
  ? `${answer.text} What you typed since then is not saved.` : answer.text);

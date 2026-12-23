/**
 * The decision about an open card (KBT-TS2-S3): which board, what happens to the card, which
 * message. The shipped save path is tested in open-card-app.test.js.
 *
 * Run:  node --test src/lib/open-card.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LOCAL, LIVE, cardTarget, cardAnswer, onAnswer, answerText } from './open-card.js';

const CONNECTIONS = {
  'Local board': { active: false, reconnecting: false, canWrite: false },
  'live, writable': { active: true, reconnecting: false, canWrite: true },
  'live, read-only': { active: true, reconnecting: false, canWrite: false },
  reconnecting: { active: true, reconnecting: true, canWrite: false },
  'reconnecting, stale capability': { active: true, reconnecting: true, canWrite: true },
};

test('KBT-TS2-S3: a Local card always goes to the local board', () => {
  for (const [name, live] of Object.entries(CONNECTIONS)) assert.equal(cardTarget(LOCAL, live), LOCAL, name);
});

test('KBT-TS2-S3: a live card goes to the live board or nowhere, never to the local board', () => {
  assert.deepEqual(Object.values(CONNECTIONS).map((live) => cardTarget(LIVE, live)), ['offline', LIVE, 'readonly', 'offline', 'offline']);
});

test('KBT-TS2-S3: only a done action closes the card, except a local save while the live board is shown', () => {
  for (const action of ['save', 'delete']) {
    for (const board of [LOCAL, LIVE]) {
      for (const liveShown of [true, false]) {
        const label = `${action} ${board} ${liveShown}`;
        for (const result of ['untitled', 'offline', 'readonly', 'gone', 'stale', 'unknown']) {
          const answer = cardAnswer(action, board, result, { liveShown });
          assert.equal(answer.close, false, `${label} ${result}`);
          assert.equal(answer.done, false);
          assert.match(answer.text, /Your text is still here/, `${label} ${result}`);
        }
        const stays = action === 'save' && board === LOCAL && liveShown;
        assert.equal(cardAnswer(action, board, 'done', { liveShown }).close, !stays, label);
      }
    }
  }
});

test('KBT-TS2-S3: the messages name the board and never claim more than happened', () => {
  const text = (...args) => cardAnswer(...args).text;
  assert.equal(text('save', LOCAL, 'done', { liveShown: true }), 'Saved to the local board. This card is not on the live board.');
  assert.equal(text('save', LIVE, 'readonly'), 'The live board is read-only. Nothing was saved. Your text is still here.');
  assert.equal(text('delete', LIVE, 'stale'), 'This card changed on the live board while it was open. Nothing was deleted. Your text is still here; Delete again to delete the newer card.');
  assert.equal(text('delete', LOCAL, 'gone'), 'This card is no longer on the local board. Nothing was deleted. Your text is still here.');
  // A local save can fail half way, and a live one can land without its answer arriving.
  for (const answer of [text('save', LOCAL, 'unknown'), text('save', LIVE, 'unknown', { reason: 'timeout' })]) assert.doesNotMatch(answer, /Nothing was/);
});

test('KBT-TS2-S3: an answer closes only its own card, and only if nothing was typed since', () => {
  const done = cardAnswer('save', LIVE, 'done');
  const failed = cardAnswer('save', LIVE, 'unknown', { notice: 'save failed' });
  assert.deepEqual(onAnswer(done, { open: true, changed: false }), { close: true, show: false, notice: null });
  assert.deepEqual(onAnswer(done, { open: true, changed: true }), { close: false, show: true, notice: null });
  assert.deepEqual(onAnswer(done, { open: false, changed: false }), { close: false, show: false, notice: null });
  assert.deepEqual(onAnswer(failed, { open: true, changed: false }), { close: false, show: true, notice: null });
  assert.deepEqual(onAnswer(failed, { open: false, changed: false }), { close: false, show: false, notice: 'save failed' });
});

test('KBT-TS2-S3: a Local card deleted while the live board is shown closes, and the app\'s notice says where', () => {
  const answer = cardAnswer('delete', LOCAL, 'done', { liveShown: true });
  assert.deepEqual(onAnswer(answer, { open: true, changed: false }), { close: true, show: false, notice: 'Deleted from the local board.' });
  assert.equal(cardAnswer('delete', LOCAL, 'done').notice, null);
});

test('KBT-TS2-S3: a "saved" message does not cover text typed after it', () => {
  const saved = cardAnswer('save', LOCAL, 'done', { liveShown: true });
  assert.equal(answerText(saved, false), saved.text);
  assert.equal(answerText(saved, true), `${saved.text} What you typed since then is not saved.`);
  const failed = cardAnswer('save', LIVE, 'offline');
  assert.equal(answerText(failed, true), failed.text);
});

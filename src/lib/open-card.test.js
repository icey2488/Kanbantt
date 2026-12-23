/**
 * The decisions about an open card (KBT-TS2-S3, KBT-OC1): which board, what is saved, what
 * happens to the card, which message. The shipped path is tested in open-card-app.test.js.
 *
 * Run:  node --test src/lib/open-card.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  LOCAL, LIVE, cardTarget, openedAs, openedAfter, tierLocked, changesSince, planSave, toldBy,
  cardAnswer, onAnswer, answerText,
} from './open-card.js';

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

test('KBT-OC1-S1: a live card goes only to the server it was opened from', () => {
  const live = { active: true, reconnecting: false, canWrite: true, server: 'one' };
  assert.equal(cardTarget(LIVE, live, 'one'), LIVE);
  assert.equal(cardTarget(LIVE, live, 'two'), 'elsewhere');
  assert.equal(cardTarget(LIVE, { ...live, reconnecting: true }, 'two'), 'elsewhere');
  assert.equal(cardTarget(LIVE, { ...live, active: false }, 'two'), 'offline');
  assert.equal(cardTarget(LOCAL, live, null), LOCAL);
  const text = (action) => cardAnswer(action, LIVE, 'elsewhere').text;
  assert.equal(text('save'), 'The app is now connected to a different live board. Nothing was saved. Your text is still here.');
  assert.equal(text('delete'), 'The app is now connected to a different live board. Nothing was deleted. Your text is still here.');
});

const localCard = (more) => ({
  id: 'c1', title: 'One', description: 'text', status: 'todo', priority: 'med', startDate: '2026-01-01',
  dueDate: '2026-01-02', effort: 'low', impact: null, tags: ['t1'], checklist: [], depends_on: [], ...more,
});
const BOARD = { columns: ['todo', 'done'], tags: ['t1', 't2'] };

test('KBT-OC1-S2: only the fields that differ from the card as opened count as changed', () => {
  const opened = openedAs(localCard());
  assert.deepEqual(changesSince(LOCAL, opened, localCard()), {});
  const changed = {
    title: 'Two', description: '', status: 'done', priority: 'high', startDate: null, dueDate: '2026-01-05',
    effort: 'high', impact: 'low', tags: [], checklist: [{ id: 'k', text: 'x', done: false }], depends_on: ['c2'],
  };
  assert.deepEqual(changesSince(LOCAL, opened, localCard(changed)), changed, 'every Local field');
  // Empty is empty in every form, and the order of tags and dependencies means nothing.
  const bare = openedAs({ id: 'c1', title: 'One', tags: ['a', 'b'] });
  assert.deepEqual(changesSince(LOCAL, bare, { title: 'One', description: '', effort: null, tags: ['b', 'a'], depends_on: [], checklist: [] }), {});
});

test('KBT-OC1-S2: what is only shown on a live card is never sent', () => {
  const task = { id: 'c1', title: 'One', due: null, startDate: '2026-01-01', dueDate: '2026-01-01', status: 'todo', priority: 'med' };
  const draft = { ...task, startDate: 'x', dueDate: 'x', status: 'x', priority: 'x', due: '2026-02-02' };
  assert.deepEqual(changesSince(LIVE, openedAs(task), draft), { due: '2026-02-02' });
});

test('KBT-OC1-S2: a tier can be sent only while the card had none', () => {
  const none = openedAs({ id: 'c1', title: 'One', tier: null });
  const set = openedAs({ id: 'c1', title: 'One', tier: 'tier-1' });
  assert.deepEqual([none, set].map(tierLocked), [false, true]);
  assert.deepEqual([none, set].map((o) => changesSince(LIVE, o, { title: 'One', tier: 'tier-2' })), [{ tier: 'tier-2' }, {}]);
  assert.equal(tierLocked(openedAfter(none, { result: 'done', changes: { tier: 'tier-2' } })), true);
});

test('KBT-OC1-S2: a new card stores all its fields', () => {
  const draft = localCard();
  const { id: _id, ...fields } = draft;
  assert.deepEqual(planSave(LOCAL, openedAs(null), draft, BOARD).patch, fields);
});

test('KBT-OC1-S2: a field changed on both sides stops the save once for each newer value', () => {
  let opened = openedAs(localCard());
  const draft = localCard({ title: 'Mine' });
  const save = (current) => planSave(LOCAL, opened, draft, { ...BOARD, current: localCard(current) });
  assert.deepEqual(save({ description: 'theirs' }).patch, { title: 'Mine' }, 'another field is no clash');
  assert.deepEqual(save({ title: 'Mine' }).patch, {}, 'the same change is no clash');

  const stop = save({ title: 'Theirs', description: 'theirs' });
  assert.deepEqual([stop.result, stop.told, stop.patch], ['stale', { title: 'Theirs' }, undefined]);
  opened = openedAfter(opened, stop);
  assert.deepEqual(save({ title: 'Theirs' }).patch, { title: 'Mine' }, 'the next Save writes it');
  assert.equal(save({ title: 'Theirs again' }).result, 'stale', 'a newer change stops it again');
});

test('KBT-OC1-S2: a conflict answer counts as told only for the fields the user changed', () => {
  assert.deepEqual(toldBy({ title: 'Mine' }, localCard({ title: 'Theirs', description: 'theirs' })), { title: 'Theirs' });
});

test('KBT-OC1-S2: what was saved is the new "as opened"', () => {
  const opened = openedAfter({ ...openedAs(localCard()), tried: { title: 'Two' }, told: { title: 'x' } }, { result: 'done', changes: { title: 'Two' } });
  assert.deepEqual([opened.base, opened.tried, opened.told], [localCard({ title: 'Two' }), {}, {}]);
  assert.deepEqual(changesSince(LOCAL, opened, localCard({ title: 'Two' })), {});
});

test('KBT-OC1-S2: a save that failed part-way is tried again and is no clash with itself', () => {
  const opened = openedAfter(openedAs(localCard()), { result: 'unknown', changes: { title: 'Two', status: 'done' } });
  const plan = (draft, current) => planSave(LOCAL, opened, localCard(draft), { ...BOARD, current: localCard(current) });
  assert.deepEqual(plan({ title: 'Three', status: 'done' }, { title: 'Two' }).patch, { title: 'Three', status: 'done' });
  assert.deepEqual(plan({}, { title: 'Two' }).patch.title, 'One', 'text put back is stored too');
});

test('KBT-OC1-S6: an unconfirmed live value is sent again until the version of the card has moved', () => {
  const task = { id: 'c1', title: 'One', version: 'v1' };
  const opened = openedAfter(openedAs(task), { result: 'unknown', changes: { title: 'Two' }, version: 'v1' });
  const plan = (current) => planSave(LIVE, opened, task, { current: { ...task, ...current } }).patch;
  assert.deepEqual(plan({}), { title: 'One' }, 'the attempt may still have landed');
  assert.deepEqual(plan({ version: 'v2' }), {}, 'the board has the text for certain');
  assert.deepEqual(plan({ version: 'v2', title: 'Two' }), { title: 'One' });
});

test('KBT-OC1-S6: a card opened while a save is on its way starts from the confirmed values', () => {
  const opened = openedAs({ id: 'c1', title: 'Two' }, { title: 'One' });
  assert.deepEqual(changesSince(LIVE, opened, { id: 'c1', title: 'Two' }), { title: 'Two' });
});

test('KBT-OC2-S1: a card opened again takes from an earlier action only the fields where it shows what was sent', () => {
  const task = { id: 'c1', title: 'Theirs', description: 'sent' };
  const [before, sent] = [{ title: 'One', description: 'old' }, { title: 'Two', description: 'sent' }];
  const opened = openedAs(task, before, sent);
  assert.deepEqual(opened.base, { ...task, description: 'old' });
  const after = (out) => openedAfter(opened, { changes: sent, ...out }, task);
  assert.deepEqual(after({ result: 'done' }).base, task);
  assert.deepEqual(after({ result: 'unknown', version: 1 }).tried, { description: 'sent' });
  assert.deepEqual(after({ result: 'stale', told: { title: 'x' } }).told, {}, 'this form was not told');
});

test('KBT-OC1-S3: a column that is gone is never written, and an untouched one is not looked at', () => {
  const at = (board, status, current) => planSave(LOCAL, board, localCard({ status }), { ...BOARD, current });
  assert.equal(at(openedAs(localCard()), 'gone', localCard()).result, 'column');
  assert.equal(at(openedAs(null), 'gone', null).result, 'column');
  assert.deepEqual(at(openedAs(localCard({ status: 'gone' })), 'gone', localCard()).patch, {});
  assert.equal(cardAnswer('save', LOCAL, 'column').text, 'That column no longer exists on the local board. Nothing was saved. Your text is still here; pick another column under Status and save again.');
});

test('KBT-OC1-S3: a tag that is gone is left out, and its removal is no change of the user', () => {
  const opened = openedAs(localCard({ tags: ['t1', 'gone'] }));
  const plan = (tags) => planSave(LOCAL, opened, localCard({ tags }), { ...BOARD, current: localCard() });
  assert.deepEqual(plan(['t1', 'gone']).patch, {});
  assert.deepEqual(plan(['t1', 'gone', 't2']).patch, { tags: ['t1', 't2'] });
});

test('KBT-OC1-S4: a save that leaves typed text unsent stays open and names it', () => {
  const save = (unsent) => cardAnswer('save', LIVE, 'done', { unsent });
  assert.equal(save([]).close, true);
  assert.deepEqual([save(['rationale']).done, save(['rationale']).close], [true, false]);
  assert.equal(save(['re-tier reason']).text, 'Saved to the live board. The re-tier reason you typed was not sent.');
  assert.equal(save(['re-tier reason', 'rationale']).text, 'Saved to the live board. The re-tier reason and the rationale you typed were not sent.');
});

test('KBT-OC1-S7: archiving closes the card only if no typed text would be lost', () => {
  const archive = (action, options) => cardAnswer(action, LIVE, 'done', options);
  assert.equal(archive('archive').close, true);
  const kept = archive('archive', { unsaved: true });
  assert.equal(kept.close, false);
  assert.equal(kept.text, 'Archived on the live board. What you typed is not saved.');
  assert.equal(answerText(kept, true), kept.text, 'not said twice');
  assert.equal(answerText(archive('archive'), true), 'Archived on the live board. What you typed since then is not saved.');
  assert.equal(archive('unarchive', { unsent: ['rationale'] }).text, 'Unarchived on the live board. What you typed is not saved.');
  for (const result of ['offline', 'gone', 'stale', 'unknown']) assert.equal(cardAnswer('archive', LIVE, result).close, false, result);
});

test('KBT-OC1-S7: a re-tier or a decision that is done neither closes the card nor adds a message', () => {
  for (const action of ['retier', 'resolve']) {
    const answer = cardAnswer(action, LIVE, 'done');
    assert.deepEqual(onAnswer(answer, { open: true, changed: false }), { close: false, show: false, notice: null });
  }
});

test('KBT-OC1-S9: an unexpected error never claims that nothing happened', () => {
  for (const action of ['save', 'delete']) {
    const answer = cardAnswer(action, null, 'unsure');
    assert.equal(answer.text, `This ${action} could not be confirmed. Your text is still here.`);
    assert.deepEqual([answer.done, answer.close], [false, false]);
    assert.equal(onAnswer(answer, { open: false, changed: false }).notice, `This ${action} could not be confirmed.`);
  }
});

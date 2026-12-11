// Chat messages from peers (public/assets/js/room/chat.js): what is believed of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Chat, MAX_CHAT_SKEW_MS } from '../public/assets/js/room/chat.js';

function room(now = 1_700_000_000_000) {
  const r = Object.create(Chat.prototype);
  r.id = 'me';
  r.signaling = { now: () => now };
  r.profileOf = () => ({ name: 'Bob' });
  return { r, now };
}

test('chat: a timestamp far in the future is replaced by now (it would pin the message and hide later ones)', () => {
  const { r, now } = room();
  const peer = { id: 'bob' };
  for (const ts of [8.64e15 - 1, now + MAX_CHAT_SKEW_MS + 1, 1e300]) {
    assert.equal(r._cleanChat({ id: 'x', text: 'hi', ts }, peer).ts, now, String(ts));
    assert.equal(r._cleanChat({ id: 'x', text: 'hi', ts }, null).ts, now, `${ts} in relayed history`);
  }
  assert.equal(r._cleanChat({ text: 'hi', ts: now + MAX_CHAT_SKEW_MS }, peer).ts, now + MAX_CHAT_SKEW_MS, 'a clock a little ahead is fine');
  assert.equal(r._cleanChat({ text: 'hi', ts: now - 5000 }, null).ts, now - 5000, 'history keeps its time');
});

test('chat: missing, negative or non-numeric timestamps are now', () => {
  const { r, now } = room();
  for (const ts of [undefined, null, -1, 0, 'soon', NaN, Infinity]) assert.equal(r._cleanChat({ text: 'x', ts }, { id: 'b' }).ts, now, String(ts));
});

test('chat: relayed history never counts as my own message, and fields are bounded', () => {
  const { r } = room();
  const m = r._cleanChat({ id: 'i'.repeat(100), from: 'me', name: 'n'.repeat(100), text: 't'.repeat(3000), ts: 1 }, null);
  assert.equal(m.from, '');
  assert.equal(m.id.length, 40);
  assert.equal(m.name.length, 40);
  assert.equal(m.text.length, 2000);
  assert.equal(r._cleanChat({ from: 'me', name: 'Eve', text: 'x' }, { id: 'eve' }).name, 'Bob', 'a live message is named by its sender');
});

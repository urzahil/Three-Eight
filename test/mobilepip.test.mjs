// Pure helpers of room/mobilepip.js: which devices get automatic PiP, and who it shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { wantsMobilePip, pickSpeaker } from '../public/assets/js/room/mobilepip.js';

const fakeWindow = ({ pip = true, docPip = false, coarse = true, fine = false } = {}) => {
  const win = {
    document: { pictureInPictureEnabled: pip },
    matchMedia: (q) => ({ matches: q === '(pointer: coarse)' ? coarse : q === '(any-pointer: fine)' ? fine : false }),
  };
  if (docPip) win.documentPictureInPicture = {};
  return win;
};

test('wantsMobilePip: phones and tablets only', () => {
  assert.equal(wantsMobilePip(fakeWindow()), true, 'touch-only with video PiP');
  assert.equal(wantsMobilePip(fakeWindow({ coarse: false, fine: true })), false, 'computer');
  assert.equal(wantsMobilePip(fakeWindow({ fine: true })), false, 'touch screen with a mouse or trackpad');
  assert.equal(wantsMobilePip(fakeWindow({ docPip: true })), false, 'browser with the floating window');
  assert.equal(wantsMobilePip(fakeWindow({ pip: false })), false, 'no PiP at all');
});

const fresh = () => ({ id: null, lastSpoke: new Map(), talkStart: new Map() });
const people = (speaking = [], video = ['a', 'b', 'c']) => ['a', 'b', 'c'].map((id) => ({ id, speaking: speaking.includes(id), video: video.includes(id) }));

test('pickSpeaker: before anyone talks, someone with a camera', () => {
  assert.equal(pickSpeaker(fresh(), people([], ['b']), 0), 'b');
  assert.equal(pickSpeaker(fresh(), people([], []), 0), 'a');
  assert.equal(pickSpeaker(fresh(), [], 0), null, 'alone in the room');
});

test('pickSpeaker: a short sound does not switch, talking does', () => {
  const s = fresh();
  assert.equal(pickSpeaker(s, people(), 0), 'a');
  assert.equal(pickSpeaker(s, people(['c']), 100), 'a');
  assert.equal(pickSpeaker(s, people([]), 200), 'a', 'c only coughed');
  pickSpeaker(s, people(['c']), 1000);
  assert.equal(pickSpeaker(s, people(['c']), 1400), 'c', 'c talked long enough');
});

test('pickSpeaker: the speaker is held through short pauses, and kept when everyone is quiet', () => {
  const s = fresh();
  pickSpeaker(s, people(['b']), 0);
  assert.equal(pickSpeaker(s, people(['b']), 400), 'b');
  pickSpeaker(s, people(['c']), 500);
  assert.equal(pickSpeaker(s, people(['c']), 1000), 'b', 'b only paused');
  assert.equal(pickSpeaker(s, people(['c']), 2000), 'c', 'b stopped, c talks');
  assert.equal(pickSpeaker(s, people([]), 9000), 'c', 'silence keeps the last speaker');
});

test('pickSpeaker: someone who leaves is replaced', () => {
  const s = fresh();
  pickSpeaker(s, people(['b']), 0);
  assert.equal(pickSpeaker(s, people(['b']), 400), 'b');
  const without = people([], ['c']).filter((p) => p.id !== 'b');
  assert.equal(pickSpeaker(s, without, 500), 'c');
});

// CompactPip: a failed or interrupted open always ends with 'close', so the room never stays locked out of PiP.
import test from 'node:test';
import assert from 'node:assert/strict';
import './browser-globals.mjs';
import { CompactPip } from '../public/assets/js/player/compactpip.js';

function fakeDom({ captureFails = false, gate = null } = {}) {
  const doc = {
    pictureInPictureElement: null,
    exits: 0,
    created: [],
    body: { append() {} },
    documentElement: {},
    async exitPictureInPicture() {
      this.exits++;
      this.pictureInPictureElement = null;
    },
    createElement(tag) {
      const el = { tag, style: {}, listeners: {}, setAttribute() {}, remove() {}, addEventListener(t, fn) { this.listeners[t] = fn; } };
      if (tag === 'canvas') {
        el.getContext = () => ({ fillRect() {} });
        el.captureStream = () => {
          if (captureFails) throw new Error('captureStream not supported');
          return { getTracks: () => [] };
        };
      }
      if (tag === 'video') {
        el.paused = true;
        el.play = async () => { el.paused = false; };
        el.requestPictureInPicture = async () => {
          if (gate) await gate;
          doc.pictureInPictureElement = el;
        };
      }
      doc.created.push(el);
      return el;
    },
  };
  globalThis.document = doc;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  return doc;
}

const player = () => ({ video: { videoWidth: 640, videoHeight: 360, readyState: 0 } });
const scene = () => true;

test('a PiP that cannot capture the canvas still says it closed', async () => {
  fakeDom({ captureFails: true });
  const pip = new CompactPip(player(), { scene });
  let closes = 0;
  pip.addEventListener('close', () => closes++);
  await assert.rejects(pip.open());
  pip.close(); // what the room does after a failure
  assert.equal(closes, 1, "exactly one 'close', so the owner forgets it");
});

test('closed while the window was opening: the window that opens late is closed', async (t) => {
  let release;
  const doc = fakeDom({ gate: new Promise((r) => (release = r)) });
  const pip = new CompactPip(player(), { scene });
  t.after(() => pip.close());
  const opening = pip.open();
  await new Promise((r) => setImmediate(r));
  pip.close();
  release();
  await opening;
  assert.equal(pip.active, false);
  assert.equal(doc.exits, 1, 'the PiP that opened after close() was ended');
  assert.equal(doc.pictureInPictureElement, null);
});

test('a second open while the first is still opening does nothing', async (t) => {
  let release;
  const doc = fakeDom({ gate: new Promise((r) => (release = r)) });
  const pip = new CompactPip(player(), { scene });
  t.after(() => pip.close());
  const a = pip.open();
  const b = pip.open();
  release();
  await Promise.all([a, b]);
  assert.equal(doc.created.filter((el) => el.tag === 'video').length, 1, 'one proxy video');
});

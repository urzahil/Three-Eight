// MseEngine's wake-up bookkeeping (no MediaSource needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import './browser-globals.mjs';

globalThis.window ??= {}; // mse.js reads window.MediaSource when it is loaded
const { MseEngine } = await import('../public/assets/js/player/mse.js');

test('waitWake: a wait that times out leaves no waker behind', async () => {
  const e = new MseEngine({}, {});
  for (let i = 0; i < 50; i++) await e.waitWake(1);
  assert.equal(e._wakers.length, 0);
  // several at once, then they all time out
  await Promise.all([e.waitWake(2), e.waitWake(3), e.waitWake(4)]);
  assert.equal(e._wakers.length, 0);
});

test('waitWake: wake() releases every waiter and empties the list; a timer that fires later does nothing', async () => {
  const e = new MseEngine({}, {});
  const done = [e.waitWake(10000), e.waitWake(10000)];
  assert.equal(e._wakers.length, 2);
  e.wake();
  assert.equal(e._wakers.length, 0);
  await Promise.all(done);
  // a waiter added after the wake-up is its own
  const late = e.waitWake(5);
  assert.equal(e._wakers.length, 1);
  await late;
  assert.equal(e._wakers.length, 0);
});

test('waitWake: timing out one waiter keeps the others', async () => {
  const e = new MseEngine({}, {});
  const long = e.waitWake(10000);
  await e.waitWake(1);
  assert.equal(e._wakers.length, 1);
  e.wake();
  await long;
  assert.equal(e._wakers.length, 0);
});

// ---- bounded SourceBuffer waits ----------------------------------------------

const { Feeder, waitUpdate } = await import('../public/assets/js/player/mse.js');

/** A SourceBuffer stand-in: `updating` and the events are driven by the test. */
function fakeSourceBuffer() {
  const sb = new EventTarget();
  sb.updating = false;
  sb.aborts = 0;
  sb.abort = () => { sb.aborts++; };
  return sb;
}
function feederOn(sb, ms = { readyState: 'open' }) {
  const f = new Feeder({ destroyed: false, ms }, { id: 1, type: 'audio' });
  f.sb = sb;
  f.updateTimeoutMs = 20;
  return f;
}

test('waitUpdate: resolves on updateend, rejects on error or after the timeout, and removes its listeners', async () => {
  const sb = fakeSourceBuffer();
  const p = waitUpdate(sb, 1000);
  sb.dispatchEvent(new Event('updateend'));
  await p;
  const q = waitUpdate(sb, 1000);
  sb.dispatchEvent(new Event('error'));
  await assert.rejects(q, /SourceBuffer error/);
  await assert.rejects(waitUpdate(sb, 5), { name: 'TimeoutError' });
});

test('_whenIdle: an update that never ends is aborted, and then the wait is over', async () => {
  const sb = fakeSourceBuffer();
  sb.updating = true;
  sb.abort = () => {
    sb.aborts++;
    sb.updating = false; // abort() ends the operation, as the spec says
  };
  const f = feederOn(sb);
  await f._whenIdle();
  assert.equal(sb.aborts, 1);
});

test('_whenIdle: a SourceBuffer that stays busy even after abort() fails instead of hanging', async () => {
  const sb = fakeSourceBuffer();
  sb.updating = true; // stuck for good
  const f = feederOn(sb);
  await assert.rejects(f._whenIdle(), { name: 'TimeoutError' });
  assert.equal(sb.aborts, 1);
});

test('_whenIdle: repeated error events on a busy buffer end in an error, not a loop', async () => {
  const sb = fakeSourceBuffer();
  sb.updating = true;
  const f = feederOn(sb);
  f.updateTimeoutMs = 10_000;
  const p = f._whenIdle();
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    sb.dispatchEvent(new Event('error'));
  }
  await assert.rejects(p, /SourceBuffer error/);
});

test('_append: an append that never completes is reported as an error', async () => {
  const sb = fakeSourceBuffer();
  sb.appendBuffer = () => { sb.updating = true; }; // and no updateend ever comes
  const f = feederOn(sb);
  await assert.rejects(f._append(new Uint8Array(4), f.gen), { name: 'TimeoutError' });
});

test('setAudioTrack: a switch on a broken buffer answers false, so the player rebuilds the pipeline', async () => {
  const e = new MseEngine({ currentTime: 30 }, {});
  e.ms = { readyState: 'open' };
  const sb = fakeSourceBuffer();
  sb.updating = true;
  const f = new Feeder(e, { id: 2, type: 'audio', mime: 'audio/mp4; codecs="mp4a.40.2"' });
  f.sb = sb;
  f.mime = 'audio/mp4; codecs="mp4a.40.2"';
  f.updateTimeoutMs = 10;
  e.feeders.push(f);
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await e.setAudioTrack({ id: 3, type: 'audio', mime: f.mime }), false);
  } finally {
    console.warn = warn;
  }
});

// ---- buffered ranges: eviction ahead, merged ranges ----------------------------------------------------

/** A TimeRanges stand-in. */
const ranges = (...rs) => ({ length: rs.length, start: (i) => rs[i][0], end: (i) => rs[i][1] });

function rangeFeeder(buffered, { currentTime = 0, duration = 1000 } = {}) {
  const sb = fakeSourceBuffer();
  sb.buffered = buffered;
  sb.removed = [];
  sb.remove = (a, b) => {
    sb.removed.push([a, b]);
    sb.updating = true;
    setTimeout(() => { sb.updating = false; sb.dispatchEvent(new Event('updateend')); }, 0);
  };
  const seeks = [];
  const engine = {
    destroyed: false,
    ms: { readyState: 'open', duration },
    video: { currentTime },
    demux: { createCursor: () => ({ seek: (t) => seeks.push(t) }) },
    wake() {},
  };
  const f = new Feeder(engine, { id: 1, type: 'video' });
  f.sb = sb;
  f.updateTimeoutMs = 1000;
  return { f, sb, seeks, engine };
}

test('QuotaExceededError: ranges far ahead of the playhead are freed too, not only what is behind it', async () => {
  // Watched near the start after seeking around: [10, 30] being filled, [600, 640] and [900, 940] left by earlier seeks.
  const { f, sb } = rangeFeeder(ranges([10, 30], [600, 640], [900, 940]), { currentTime: 12 });
  f.lastEnd = 30;
  let calls = 0;
  sb.appendBuffer = () => {
    if (++calls === 1) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
    sb.updating = true;
    setTimeout(() => { sb.updating = false; sb.dispatchEvent(new Event('updateend')); }, 0);
  };
  assert.equal(await f._append(new Uint8Array(4), f.gen), true);
  const ahead = sb.removed.find(([a, b]) => b === Infinity);
  assert.ok(ahead, `removed ${JSON.stringify(sb.removed)}`);
  assert.ok(ahead[0] > 30 && ahead[0] < 600, 'keeps what is being filled, frees the far ranges');
});

test('a range that merged with older data: the feeder continues from its end, once', () => {
  // We appended up to 30; the browser merged [10, 30] with [30, 80] appended before a seek back.
  const { f, seeks } = rangeFeeder(ranges([10, 80]), { currentTime: 25 });
  f.cursor = {};
  f.lastEnd = 30;
  assert.equal(f.continuousAt(50), true, 'a small seek inside the merged range needs no reposition');
  f._skipMerged();
  assert.deepEqual(seeks, [80 - 10], 'cursor moved to the merged end (movie time = element time - SHIFT)');
  // The first fragment from the keyframe before 80 ends at 76: no second jump to the same place.
  f.lastEnd = 76;
  f._skipMerged();
  assert.deepEqual(seeks, [70]);
  // Our own appends extending the range do not count as a merge.
  f.lastEnd = 80;
  f._skipMerged();
  assert.deepEqual(seeks, [70]);
});

test('a separate range elsewhere is not continuous with ours', () => {
  const { f } = rangeFeeder(ranges([10, 30], [600, 640]), { currentTime: 25 });
  f.lastEnd = 30;
  assert.equal(f.continuousAt(20), true);
  assert.equal(f.continuousAt(610), false);
});

// ---- review fixes: track switch, buffer accounting, quota, start, run errors -----------------------------------------

test('switchTrack: the old track\'s cursor is gone at once, so run() cannot append its fragments after changeType()', () => {
  const { f } = rangeFeeder(ranges([10, 30]), { currentTime: 12 });
  f.cursor = { old: true };
  f.lastEnd = 30;
  f.mime = 'a';
  f.engine.ms.readyState = 'closed'; // the rest of the switch is not what this checks
  const p = f.switchTrack({ id: 2, type: 'audio', mime: 'b' }, 2).catch(() => {});
  assert.equal(f.cursor, null, 'synchronously');
  assert.equal(f.lastEnd, -1);
  return p;
});

test('bufferedAhead: what we appended counts even when the first frame starts after the playhead', () => {
  // started at element time 10, the first frame is at 10.2 (a gap larger than GAP); we appended up to 45
  const { f } = rangeFeeder(ranges([10.2, 45]), { currentTime: 10 });
  f.lastEnd = 45;
  assert.equal(f.bufferedAhead(10), 35);
  f.lastEnd = -1; // nothing appended since a reposition: only the ranges count
  assert.equal(f.bufferedAhead(10), 0);
});

test('QuotaExceededError: our own fill ahead is cut too, and the feeder continues from the cut', async () => {
  const { f, sb, seeks } = rangeFeeder(ranges([10, 60]), { currentTime: 12 });
  f.lastEnd = 60; // filled 48 s ahead
  f.cursor = {};
  const gen = f.gen;
  sb.appendBuffer = () => { throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); };
  assert.equal(await f._append(new Uint8Array(4), gen), false, 'the append is dropped: a new generation goes on');
  const cut = sb.removed.find(([, b]) => b === Infinity);
  assert.ok(cut && cut[0] < 60, `removed ${JSON.stringify(sb.removed)}`);
  assert.equal(seeks.length, 1);
  assert.ok(Math.abs(seeks[0] - (cut[0] - 10)) < 1e-9, 'continues from the cut (movie time)');
  assert.ok(f.ahead < 40);
});

test('the amount kept ahead may shrink below 10 s on a small quota', async () => {
  const { f, sb } = rangeFeeder(ranges([10, 14]), { currentTime: 12 });
  f.lastEnd = 14;
  let n = 0;
  sb.appendBuffer = () => {
    if (++n < 8) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
    sb.updating = true;
    setTimeout(() => { sb.updating = false; sb.dispatchEvent(new Event('updateend')); }, 0);
  };
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => realSetTimeout(fn, Math.min(ms, 1)); // no 500 ms waits
  try {
    await f._append(new Uint8Array(4), f.gen);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.ok(f.ahead < 10, `ahead ${f.ahead}`);
  assert.ok(f.ahead >= 3);
});

test('start(): destroyed before the MediaSource opens, or the element fails: start() ends instead of waiting for good', async () => {
  const realWindow = globalThis.window;
  const realURL = globalThis.URL.createObjectURL;
  class FakeMS extends EventTarget {}
  globalThis.window = { MediaSource: FakeMS };
  globalThis.URL.createObjectURL = () => 'blob:x';
  try {
    const { MseEngine: Engine } = await import(`../public/assets/js/player/mse.js?fresh=${Date.now()}`);
    const video = Object.assign(new EventTarget(), { removeAttribute() {} });
    const e = new Engine(video, { duration: 0 });
    const p = e.start({ id: 1, mime: 'video/mp4' }, null);
    await new Promise((r) => setTimeout(r, 5));
    e.destroy();
    assert.equal(await Promise.race([p.then(() => 'ended'), new Promise((r) => setTimeout(() => r('hung'), 200))]), 'ended');
    const e2 = new Engine(video, { duration: 0 });
    const p2 = e2.start({ id: 1, mime: 'video/mp4' }, null);
    await new Promise((r) => setTimeout(r, 5));
    video.dispatchEvent(new Event('error'));
    await assert.rejects(p2, /could not open/);
  } finally {
    globalThis.window = realWindow;
    globalThis.URL.createObjectURL = realURL;
  }
});

test('run(): an unexpected error is reported to the engine, not left as an unhandled rejection', async () => {
  const errors = [];
  const engine = { destroyed: false, video: { currentTime: 0 }, fail: (e) => { errors.push(e); engine.destroyed = true; } };
  const f = new Feeder(engine, { id: 1, type: 'video' });
  f.sb = { get buffered() { throw new Error('the SourceBuffer was removed'); } };
  f.cursor = {};
  await f.run();
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /removed/);
});

test('run(): a seek while a fragment is being appended does not leave the old position\'s end as lastEnd', async () => {
  // Filling around element time 100 when the viewer jumps back to movie time 20 (element 30), during the append.
  const engine = {
    destroyed: false,
    ms: { readyState: 'open', duration: 200 },
    video: { currentTime: 90 },
    demux: { createCursor: () => cursor },
    wake() {},
    waitWake: () => new Promise((r) => setTimeout(r, 1)),
    fail(err) { throw err; },
    checkEnd() {},
  };
  let nexts = 0;
  const cursor = {
    seek() {},
    async next() {
      nexts++;
      // the first read: a fragment far ahead (old position); after the seek: nothing more, to end the test
      if (nexts > 1) { engine.destroyed = true; return null; }
      return { timescale: 1000, samples: [{ dts: 96000, pts: 96000, duration: 40, key: true, data: new Uint8Array(4) }] };
    },
  };
  const sb = new EventTarget();
  sb.updating = false;
  sb.buffered = ranges([80, 96]);
  sb.appendBuffer = () => {
    sb.updating = true;
    setTimeout(() => {
      engine.video.currentTime = 30;
      f.reposition(20); // the seek handler runs while the SourceBuffer is still updating
      sb.updating = false;
      sb.dispatchEvent(new Event('updateend'));
    }, 0);
  };
  const f = new Feeder(engine, { id: 1, type: 'video' });
  f.sb = sb;
  f.updateTimeoutMs = 1000;
  f.cursor = cursor;
  // (a feeder that thinks it is full never reads again: end the run after a while, and see where it stands)
  const stop = setTimeout(() => { engine.destroyed = true; }, 1000);
  await f.run();
  clearTimeout(stop);
  assert.equal(nexts, 2, 'it read on from the new position');
  assert.equal(f.lastEnd, -1, 'nothing appended at the new position yet');
  assert.equal(f.bufferedAhead(30), 0, 'so the feeder goes on filling from the playhead');
});

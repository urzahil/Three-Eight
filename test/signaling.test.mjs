// Clock synchronization with the server: which samples are believed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addClockSample, bestOffset } from '../public/assets/js/signaling.js';

const feed = (list) => list.reduce((samples, s) => addClockSample(samples, s), []);

test('the sample with the shortest round trip gives the offset', () => {
  const samples = feed([{ rtt: 80, offset: 1000 }, { rtt: 20, offset: 1010 }, { rtt: 60, offset: 990 }]);
  assert.equal(samples.length, 3, 'consistent samples are all kept');
  assert.equal(bestOffset(samples), 1010);
});

test('at most 12 samples are kept, the oldest go first', () => {
  const samples = feed(Array.from({ length: 20 }, (_, i) => ({ rtt: 100 + i, offset: 0 })));
  assert.equal(samples.length, 12);
  assert.equal(samples[0].rtt, 108);
});

test('after the local clock jumped (the device slept), samples from before are dropped', () => {
  // Before the sleep: good Wi-Fi, short round trips. After it the local clock is 5 minutes behind (the offset grows
  // by 300 s) and the network is slower: the old, faster samples must not win.
  const before = feed([{ rtt: 15, offset: 2000 }, { rtt: 12, offset: 2003 }, { rtt: 18, offset: 1998 }]);
  const after = addClockSample(before, { rtt: 70, offset: 302000 });
  assert.deepEqual(after, [{ rtt: 70, offset: 302000 }]);
  assert.equal(bestOffset(after), 302000);
  assert.equal(bestOffset(addClockSample(after, { rtt: 40, offset: 302010 })), 302010, 'new samples refine it as usual');
});

test('a slow sample that still overlaps the fast ones does not throw them away', () => {
  const samples = feed([{ rtt: 10, offset: 500 }, { rtt: 400, offset: 650 }]);
  assert.equal(samples.length, 2, '650 ± 200 overlaps 500 ± 5');
  assert.equal(bestOffset(samples), 500);
});

// ---- Connection handling, with a fake WebSocket and fake timers ----

import { mock } from 'node:test';
import { Signaling, SILENCE_MS } from '../public/assets/js/signaling.js';

class FakeWs {
  static OPEN = 1;
  static all = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closed = false;
    FakeWs.all.push(this);
  }
  send(data) {
    if (this.throwOnSend) throw new Error('socket is closing');
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(msg) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

function setup(t) {
  FakeWs.all = [];
  const prev = globalThis.WebSocket;
  globalThis.WebSocket = FakeWs;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const tick = (ms) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  t.after(() => {
    globalThis.WebSocket = prev;
  });
  return { tick };
}

async function joined(t) {
  const env = setup(t);
  const sig = new Signaling('ws://x/ws');
  const p = sig.join({ room: 'r', id: 'a', secret: 's', name: 'A' });
  const ws = FakeWs.all[0];
  ws.open();
  ws.receive({ type: 'welcome', id: 'a', peers: [] });
  await p;
  return { ...env, sig, ws };
}

test('a socket the server went silent on is dropped and reconnected', async (t) => {
  const { sig, ws, tick } = await joined(t);
  const events = [];
  sig.addEventListener('disconnected', () => events.push('disconnected'));
  // The server answers pings for a while: nothing happens.
  for (let i = 0; i < 3; i++) {
    tick(20000);
    ws.receive({ type: 'time', c: 0, s: 0 });
  }
  assert.equal(ws.closed, false);
  assert.equal(sig.joined, true);
  // Then the socket dies without a 'close' event.
  tick(SILENCE_MS + 20000);
  assert.equal(ws.closed, true, 'the dead socket is closed');
  assert.deepEqual(events, ['disconnected']);
  tick(20000);
  assert.equal(FakeWs.all.length, 2, 'a new connection is opened');
  sig.close();
});

test('reconnect delays are jittered and capped', async (t) => {
  const { sig, ws, tick } = await joined(t);
  const delays = [];
  sig.addEventListener('retrying', (e) => delays.push(e.detail.delay));
  t.mock.method(Math, 'random', () => 0);
  sig.retry = 20; // after many failed attempts
  ws.onclose({ code: 1006 });
  assert.equal(delays[0], 15000 * 0.75, 'capped, then jittered');
  tick(15000);
  Math.random.mock.mockImplementation(() => 0.999);
  FakeWs.all[1].onclose({ code: 1006 });
  assert.ok(delays[1] > 15000 && delays[1] <= 15000 * 1.25);
  sig.close();
});

test('an unknown error code fails the first join at once', async (t) => {
  setup(t);
  const sig = new Signaling('ws://x/ws');
  const p = sig.join({ room: 'r', id: 'a', secret: 's', name: 'A' });
  FakeWs.all[0].open();
  FakeWs.all[0].receive({ type: 'error', code: 'something-new', message: 'Nope.' });
  await assert.rejects(p, { code: 'something-new', message: 'Nope.' });
  assert.equal(FakeWs.all[0].closed, true);
});

test('close() clears every timer and ends a pending join', async (t) => {
  const { tick } = setup(t);
  const sig = new Signaling('ws://x/ws');
  const p = sig.join({ room: 'r', id: 'a', secret: 's', name: 'A' });
  const ws = FakeWs.all[0];
  ws.open(); // schedules six clock-sync pings
  ws.onclose({ code: 1006 }); // lost: schedules a reconnect
  sig.close();
  await assert.rejects(p, { code: 'closed' });
  tick(120000);
  assert.equal(FakeWs.all.length, 1, 'no reconnect after close()');
  assert.equal(ws.sent.filter((m) => m.type === 'time').length, 0, 'the scheduled clock-sync pings never go out');
});

test('a socket that throws on send does not break the caller', async (t) => {
  const { sig, ws } = await joined(t);
  ws.throwOnSend = true;
  assert.equal(sig.send({ type: 'rename', name: 'B' }), false);
  assert.doesNotThrow(() => sig.signal('b', {}));
  ws.throwOnSend = false;
  sig.close();
});

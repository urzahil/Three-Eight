// Unit tests for how sync.js accepts a peer's playback state (no DOM needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import './browser-globals.mjs';
import { cleanState, emptyState, MovieSync, sameMovie, MAX_SUB_TOTAL } from '../public/assets/js/sync.js';

const good = (over = {}) => ({ seq: 3, by: 'peer-aaaaaaaa', movie: { name: 'A.mkv', size: 100, duration: 60 }, paused: false, pos: 12.5, at: 1700000000000, audio: 1, sub: 'e0', subFiles: [{ id: 'x1', name: 'a.srt' }], ...over });

test('a well-formed state passes through unchanged', () => {
  assert.deepEqual(cleanState(good()), good());
});

test('unusable core fields reject the message', () => {
  for (const bad of [
    { seq: -1 }, { seq: 1.5 }, { seq: '3' }, { seq: Infinity }, { seq: NaN }, { seq: 2 ** 53 }, { seq: Number.MAX_SAFE_INTEGER },
    { by: 5 }, { by: '' }, { by: 'x'.repeat(65) },
    { paused: 'no' }, { paused: undefined },
    { pos: -1 }, { pos: NaN }, { pos: '1' }, { pos: Infinity }, { pos: 1e7 + 1 }, { pos: 1e300 },
    { at: NaN }, { at: Infinity }, { at: '5' }, { at: -1 }, { at: 1e14 + 1 }, { at: 1e300 },
    { movie: 'film' }, { movie: [] }, { movie: { size: 5 } }, { movie: { name: 7 } },
  ]) assert.equal(cleanState(good(bad)), null, JSON.stringify(bad));
  assert.equal(cleanState(null), null);
  assert.equal(cleanState('x'), null);
});

test('pos and at may reach their limits', () => {
  assert.equal(cleanState(good({ pos: 1e7, at: 1e14 })).pos, 1e7);
  assert.equal(cleanState(good({ pos: 0, at: 0 })).at, 0);
});

test('the other fields are clamped', () => {
  const s = cleanState(good({ audio: -4, sub: 5, movie: { name: 'n'.repeat(1000), size: -1, duration: NaN, extra: 1 } }));
  assert.equal(s.audio, 0);
  assert.equal(s.sub, null);
  assert.deepEqual(s.movie, { name: 'n'.repeat(300), size: 0, duration: 0 });
  assert.equal(cleanState(good({ audio: 1e9 })).audio, 64);
  assert.equal(cleanState(good({ movie: null })).movie, null);
});

test('there is no playback speed: a rate from an older client is dropped, and the film runs at normal speed', () => {
  for (const rate of [2, 0.5, 4, 'fast']) {
    const s = cleanState(good({ rate }));
    assert.equal('rate' in s, false, String(rate));
  }
  assert.equal('rate' in emptyState(), false);
  const { sync } = makeSync(1700000010000);
  const s = cleanState(good({ rate: 2, pos: 100, at: 1700000000000, paused: false, movie: { name: 'A.mkv', size: 100, duration: 0 } }));
  assert.equal(sync.expectedPosition(s), 110, '10 s later the film is 10 s further, whatever rate was sent');
  sync.destroy();
});

test('subtitle files: only {id, name} strings, bounded', () => {
  const files = [{ id: 'a', name: 'A' }, null, { id: 5, name: 'x' }, { id: 'b' }, { id: 'c'.repeat(300), name: 'n'.repeat(300), junk: 1 }];
  const s = cleanState(good({ subFiles: files }));
  assert.deepEqual(s.subFiles, [{ id: 'a', name: 'A' }, { id: 'c'.repeat(100), name: 'n'.repeat(120) }]);
  assert.deepEqual(cleanState(good({ subFiles: 'nope' })).subFiles, []);
  assert.equal(cleanState(good({ subFiles: Array.from({ length: 80 }, (_, i) => ({ id: 'i' + i, name: 'n' })) })).subFiles.length, 50);
});

test('the Google Drive reference is still validated', () => {
  const ok = cleanState(good({ movie: { name: 'A', size: 1, duration: 1, drive: { id: 'abcdefghij12', folder: 'abcdefghij34', evil: 1 } } }));
  assert.deepEqual(ok.movie.drive, { id: 'abcdefghij12', folder: 'abcdefghij34' });
  const bad = cleanState(good({ movie: { name: 'A', size: 1, duration: 1, drive: { id: '../x' } } }));
  assert.equal(bad.movie.drive, undefined);
});

test('MovieSync ignores an invalid state and a huge seq can not lock local commits', () => {
  const mesh = new EventTarget();
  mesh.broadcast = () => {};
  const player = new EventTarget();
  player.loaded = false;
  const sync = new MovieSync({ mesh, signaling: { now: () => 1000 }, player, selfId: 'me-me-me-me' });
  const peer = { id: 'peer-aaaaaaaa', send() {} };
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 2 ** 60 }) });
  assert.equal(sync.state.seq, 0);
  sync._onMessage(peer, { type: 'sync-state', state: good({ pos: -5 }) });
  assert.equal(sync.state.seq, 0);
  sync._onMessage(peer, { type: 'sync-state', state: good() });
  assert.equal(sync.state.seq, 3);
  sync.pause();
  assert.equal(sync.state.seq, 4);
  assert.deepEqual(Object.keys(emptyState()).sort(), Object.keys(sync.state).sort());
  sync.destroy();
});

function makeSync(now = 1700000000000, selfId = 'me-me-me-me') {
  const mesh = new EventTarget();
  const sent = [];
  mesh.broadcast = (m) => sent.push(m);
  const player = new EventTarget();
  player.loaded = false;
  const sync = new MovieSync({ mesh, signaling: { now: () => now }, player, selfId });
  return { sync, sent };
}
const peer = { id: 'peer-aaaaaaaa', send() {} };

test('a newcomer at seq 0 accepts any state up to the absolute cap, however far ahead', () => {
  const { sync } = makeSync();
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 5_000_000 }) });
  assert.equal(sync.state.seq, 5_000_000);
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 1e12 }) });
  assert.equal(sync.state.seq, 1e12);
  sync.destroy();
});

test('states above the absolute cap are rejected', () => {
  const { sync } = makeSync();
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: Number.MAX_SAFE_INTEGER }) });
  assert.equal(sync.state.seq, 0);
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 2 ** 60 }) });
  assert.equal(sync.state.seq, 0);
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: Number.MAX_SAFE_INTEGER - 1 }) });
  assert.equal(sync.state.seq, Number.MAX_SAFE_INTEGER - 1, 'the cap itself is accepted');
  sync.destroy();
});

test('a commit at the cap does not exceed it and peers accept it', () => {
  const { sync, sent } = makeSync();
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: Number.MAX_SAFE_INTEGER - 1 }) });
  sync.pause();
  assert.equal(sync.state.seq, Number.MAX_SAFE_INTEGER - 1);
  assert.equal(sync.state.by, 'me-me-me-me');
  assert.ok(cleanState(sent.at(-1).state));
  sync.destroy();
});

test('Mesh rebuild attempts decay after five minutes without a rebuild', async () => {
  const { Mesh } = await import('../public/assets/js/mesh.js');
  const realNow = Date.now;
  let t = 1e12;
  Date.now = () => t;
  try {
    const fake = { _attempts: new Map(), _lastRebuild: new Map(), rebuilt: 0, rebuildPeer() { this.rebuilt++; this._lastRebuild.set('p', t); return {}; } };
    fake._attemptCount = Mesh.prototype._attemptCount;
    const limited = () => Mesh.prototype._rebuildLimited.call(fake, 'p');
    for (let i = 0; i < 6; i++) { assert.ok(limited()); t += 1500; }
    assert.equal(limited(), null, 'capped');
    t += 150_000;
    assert.equal(limited(), null, 'still capped within five minutes');
    t += 151_000;
    assert.ok(limited(), 'allowed again after the counter decayed');
    assert.equal(fake._attempts.get('p'), 1);
    assert.equal(limited(), null, 'the 1 s minimum interval still applies');
  } finally {
    Date.now = realNow;
  }
});

test('local commits stay inside the ranges peers accept, even with bad inputs', () => {
  const { sync, sent } = makeSync();
  sync.state = { ...sync.state, seq: Number.MAX_SAFE_INTEGER - 1, movie: { name: 'A.mkv', size: 100, duration: 60 } };
  sync.seek(Infinity);
  sync.seek(NaN);
  sync.seek(1e300);
  sync.seek(-5);
  assert.equal(sent.length, 4);
  for (const { state } of sent) assert.ok(cleanState(state), JSON.stringify(state));
  assert.equal(sync.state.seq, Number.MAX_SAFE_INTEGER - 1, 'never above what cleanState allows');
  const late = makeSync(Infinity);
  late.sync.state = { ...late.sync.state, movie: { name: 'A.mkv', size: 100, duration: 60 } };
  late.sync.seek(10);
  assert.ok(cleanState(late.sync.state), 'a broken clock does not produce an invalid state');
  sync.destroy();
  late.sync.destroy();
});

test('expectedPosition is finite for every accepted state', () => {
  const { sync } = makeSync(1e14);
  const s = cleanState(good({ paused: false, pos: 1e7, at: 0, movie: null }));
  assert.ok(s);
  assert.ok(Number.isFinite(sync.expectedPosition(s)));
  sync.destroy();
});

test('at the seq cap the arriving state wins: honest peers accept each other in both id orders', () => {
  const CAP = Number.MAX_SAFE_INTEGER - 1;
  for (const [low, high] of [['aaaa-low-id', 'zzzz-high-id'], ['zzzz-high-id', 'aaaa-low-id']]) {
    const a = makeSync(1700000000000, low);
    const b = makeSync(1700000000000, high);
    a.sync.state = { ...a.sync.state, seq: CAP, by: low, movie: { name: 'A.mkv', size: 100, duration: 60 } };
    b.sync.state = { ...b.sync.state, seq: CAP, by: high, movie: { name: 'A.mkv', size: 100, duration: 60 } };
    a.sync.seek(10);
    assert.equal(a.sync.state.seq, CAP);
    b.sync._onMessage({ id: low, send() {} }, a.sent.at(-1));
    assert.equal(b.sync.state.by, low);
    assert.equal(b.sync.state.pos, 10);
    b.sync.seek(20);
    assert.equal(b.sync.state.seq, CAP);
    a.sync._onMessage({ id: high, send() {} }, b.sent.at(-1));
    assert.equal(a.sync.state.by, high);
    assert.equal(a.sync.state.pos, 20);
    a.sync.destroy();
    b.sync.destroy();
  }
});

test('a hostile state at the cap with the highest possible id does not freeze the room', () => {
  const CAP = Number.MAX_SAFE_INTEGER - 1;
  const members = ['aaaa-peer-one', 'bbbb-peer-two'].map((id) => makeSync(1700000000000, id));
  const hostile = good({ seq: CAP, by: '\uffff'.repeat(64) });
  for (const m of members) m.sync._onMessage({ id: 'evil', send() {} }, { type: 'sync-state', state: hostile });
  for (const m of members) assert.equal(m.sync.state.by, hostile.by);
  members[0].sync.seek(42);
  assert.equal(members[0].sync.state.seq, CAP);
  members[1].sync._onMessage({ id: 'aaaa-peer-one', send() {} }, members[0].sent.at(-1));
  assert.equal(members[1].sync.state.by, 'aaaa-peer-one');
  assert.equal(members[1].sync.state.pos, 42);
  for (const m of members) m.sync.destroy();
});

test('sameMovie: equal sizes match even when renamed, unless both durations are known and differ by 2 s or more', () => {
  const m = (o) => ({ name: 'A.mkv', size: 1000, duration: 60, ...o });
  assert.equal(sameMovie(m(), m()), true);
  assert.equal(sameMovie(m(), m({ name: 'Renamed copy.mkv' })), true, 'a renamed copy of the same file');
  assert.equal(sameMovie(m(), m({ duration: 61.9 })), true, 'durations within 2 s');
  assert.equal(sameMovie(m(), m({ duration: 62 })), false, 'a different film of the same size');
  assert.equal(sameMovie(m(), m({ duration: 5400, name: 'Other.mkv' })), false);
  assert.equal(sameMovie(m({ duration: 0 }), m({ duration: 5400 })), true, 'a duration that is not known does not count');
  assert.equal(sameMovie(m(), m({ duration: undefined })), true);
});

test('sameMovie: without a usable size the name and the duration decide', () => {
  const m = (o) => ({ name: 'A.mkv', size: 0, duration: 60, ...o });
  assert.equal(sameMovie(m(), m()), true);
  assert.equal(sameMovie(m(), m({ duration: 61 })), true);
  assert.equal(sameMovie(m(), m({ duration: 70 })), false);
  assert.equal(sameMovie(m(), m({ name: 'B.mkv' })), false);
  assert.equal(sameMovie(m({ size: 1000 }), m({ size: 2000 })), true, 'sizes that differ fall back to name and duration');
  assert.equal(sameMovie(m({ size: 1000 }), m({ size: 2000, name: 'B.mkv' })), false);
  assert.equal(sameMovie(null, m()), false);
  assert.equal(sameMovie(m(), undefined), false);
});

test('sameMovie: a content fingerprint on both sides decides; the movie keeps only a well-formed one', () => {
  const fp1 = 'a'.repeat(32);
  const fp2 = 'b'.repeat(32);
  const m = (o) => ({ name: 'A.mkv', size: 1000, duration: 60, ...o });
  assert.equal(sameMovie(m({ fp: fp1 }), m({ fp: fp1, name: 'renamed.mkv', duration: 0 })), true);
  assert.equal(sameMovie(m({ fp: fp1 }), m({ fp: fp2 })), false, 'same size, same name, same duration, other bytes');
  assert.equal(sameMovie(m({ fp: fp1 }), m()), true, 'one side without a fingerprint: size and duration');
  assert.equal(cleanState(good({ movie: { name: 'A', size: 5, duration: 1, fp: fp1 } })).movie.fp, fp1);
  for (const bad of ['xyz', 'A'.repeat(32), fp1 + 'a', 5, null, {}]) assert.equal('fp' in cleanState(good({ movie: { name: 'A', size: 5, duration: 1, fp: bad } })).movie, false, String(bad));
});

function subSync(t) {
  const mesh = new EventTarget();
  mesh.broadcast = () => {};
  const player = new EventTarget();
  player.loaded = false;
  player.subs = new Map();
  player.addExternalSubtitle = (id, name, text) => player.subs.set(id, { name, text });
  player.removeExternalSubtitle = (id) => player.subs.delete(id);
  const sync = new MovieSync({ mesh, signaling: { now: () => 1000 }, player, selfId: 'me-me-me-me' });
  t.after(() => sync.destroy());
  const sent = [];
  const peer = { id: 'peer-aaaaaaaa', send: (m) => sent.push(m) };
  return { sync, player, peer, sent };
}

test('a shared subtitle file that arrives before the state listing it is kept, and not asked for again', (t) => {
  const { sync, player, peer, sent } = subSync(t);
  sync._onMessage(peer, { type: 'sub-file', id: 'x1', name: 'a.srt', text: '1\n00:00:01,000 --> 00:00:02,000\nHi\n' });
  assert.equal(player.subs.size, 0, 'not shared yet');
  sync._onMessage(peer, { type: 'sync-state', state: good() }); // lists x1
  assert.deepEqual([...player.subs.keys()], ['x1']);
  assert.equal(sent.filter((m) => m.type === 'sub-request').length, 0);
});

test('a missing subtitle file is asked of every member that sends the same state, once each', (t) => {
  const { sync, player } = subSync(t);
  const sent = { a: [], b: [] };
  const a = { id: 'peer-aaaaaaaa', send: (m) => sent.a.push(m) };
  const b = { id: 'peer-bbbbbbbb', send: (m) => sent.b.push(m) };
  sync._onMessage(a, { type: 'sync-state', state: good() }); // lists x1; a has not received the file itself yet
  sync._onMessage(a, { type: 'sync-state', state: good() }); // a repeat from the same peer asks nothing new
  assert.deepEqual(sent.a.filter((m) => m.type === 'sub-request').map((m) => m.id), ['x1']);
  sync._onMessage(b, { type: 'sync-state', state: good() }); // the same state from the sharer
  assert.deepEqual(sent.b.filter((m) => m.type === 'sub-request').map((m) => m.id), ['x1']);
  sync._onMessage(b, { type: 'sub-file', id: 'x1', name: 'a.srt', text: '1\n00:00:01,000 --> 00:00:02,000\nHi\n' });
  assert.deepEqual([...player.subs.keys()], ['x1']);
  const c = { id: 'peer-cccccccc', send: (m) => assert.fail(`nothing to ask once we have it: ${m.type}`) };
  sync._onMessage(c, { type: 'sync-state', state: good() });
});

test('subtitle files nobody shares are bounded, and a new movie drops the old one\'s files', (t) => {
  const { sync, player, peer } = subSync(t);
  for (let i = 0; i < 100; i++) sync._onMessage(peer, { type: 'sub-file', id: 'junk' + i, name: 'j.srt', text: 'x' });
  assert.equal(player.subs.size, 0);
  assert(sync.subEarly.size <= 4);
  sync._onMessage(peer, { type: 'sub-file', id: 'y'.repeat(101), name: 'j.srt', text: 'x' });
  assert(![...sync.subEarly.keys()].some((k) => k.length > 100));
  sync._onMessage(peer, { type: 'sync-state', state: good() });
  sync._onMessage(peer, { type: 'sub-file', id: 'x1', name: 'a.srt', text: 'x' });
  assert.deepEqual([...player.subs.keys()], ['x1']);
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 4, movie: { name: 'B.mkv', size: 200, duration: 90 }, sub: null, subFiles: [] }) });
  assert.equal(player.subs.size, 0, 'the previous movie\'s file is gone');
  assert.equal(sync.subTexts.size, 0);
});

test('seek latency: one listener per seek, and a seek that took ages is not learned', (t) => {
  const { sync, player } = subSync(t);
  let listeners = 0;
  const add = player.addEventListener.bind(player);
  const remove = player.removeEventListener.bind(player);
  player.addEventListener = (t, f) => { if (t === 'seeked') listeners++; add(t, f); };
  player.removeEventListener = (t, f) => { if (t === 'seeked') listeners--; remove(t, f); };
  player.seek = () => {};
  player.pause = () => {};
  player.play = async () => {};
  let now = 0;
  sync._clock = () => now; // (performance.now itself is read-only on some Node versions)
  sync._seekTo(10);
  sync._seekTo(20);
  assert.equal(listeners, 1, 'the earlier seek stops being measured');
  now = 60_000; // e.g. the tab was in the background
  player.dispatchEvent(new Event('seeked'));
  assert.equal(listeners, 0);
  assert.equal(sync.seekLatency, 0.15, 'unchanged');
  sync._seekTo(30);
  now += 500;
  player.dispatchEvent(new Event('seeked'));
  assert(Math.abs(sync.seekLatency - (0.15 * 0.6 + 0.5 * 0.4)) < 1e-9);
});

/** A sync whose player has the room's movie loaded, with subtitle tracks e0, e1 and file x1. */
function loadedSync(t) {
  const r = subSync(t);
  const { sync, player, peer } = r;
  Object.assign(player, { loaded: true, time: 12.5, playbackRate: 1, audioIndex: 1, audioTracks: [{}, {}], subtitleId: null });
  player.subtitles = new Map([['e0', {}], ['e1', {}], ['x1', {}]]);
  player.setSubtitle = (id) => { player.subtitleId = id; };
  player.seek = () => {};
  player.pause = () => {};
  player.play = async () => {};
  player.video = { readyState: 4 };
  sync.localFile = { name: 'A.mkv', size: 100, duration: 60 };
  sync._onMessage(peer, { type: 'sync-state', state: good() }); // the room shows e0
  return r;
}

test('own subtitle choice: off or another track just here, never sent to the room', (t) => {
  const { sync, player } = loadedSync(t);
  const sent = [];
  sync.mesh.broadcast = (m) => sent.push(m);
  assert.equal(player.subtitleId, 'e0');
  sync.setMySubtitle(null);
  assert.equal(player.subtitleId, null);
  sync.setMySubtitle('e1');
  assert.equal(player.subtitleId, 'e1');
  assert.equal(sync.state.sub, 'e0', 'the room keeps its track');
  assert.equal(sent.length, 0);
  sync.setMySubtitle(undefined);
  assert.equal(player.subtitleId, 'e0', 'following the room again');
  sync.setMySubtitle('e1');
  sync.setMySubtitle('e0'); // the room's own track: same as following it
  assert.equal(sync.mySub, undefined);
});

test('own subtitle choice survives other room changes, and resets when the room picks another subtitle', (t) => {
  const { sync, player, peer } = loadedSync(t);
  let reset = null;
  sync.addEventListener('remote-change', (e) => { reset = e.detail.resetMine; });
  sync.setMySubtitle(null);
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 4, paused: true }) });
  assert.equal(reset, false);
  assert.equal(player.subtitleId, null, 'a pause keeps it');
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 5, sub: 'e1' }) });
  assert.equal(reset, true);
  assert.equal(sync.mySub, undefined);
  assert.equal(player.subtitleId, 'e1', 'the room\'s new choice shows here too');
  sync.setMySubtitle('x1');
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 6, sub: 'e1', movie: { name: 'B.mkv', size: 200, duration: 90 } }) });
  assert.equal(sync.mySub, undefined, 'another movie resets it');
});

test('choosing a subtitle for the room also clears our own choice', (t) => {
  const { sync, player } = loadedSync(t);
  sync.setMySubtitle('e1');
  sync.setSubtitle('x1');
  assert.equal(sync.mySub, undefined);
  assert.equal(player.subtitleId, 'x1');
  sync.setMySubtitle(null);
  sync.addSubtitleFile({ id: 'x2', name: 'b.srt', text: '' }); // sharing a file turns it on for everyone, us included
  assert.equal(sync.mySub, undefined);
});

test('a subtitle file loaded just for us is shown here only, kept while the room changes subtitles, dropped with the movie', (t) => {
  const { sync, player, peer } = loadedSync(t);
  const sent = [];
  sync.mesh.broadcast = (m) => sent.push(m);
  player.addExternalSubtitle = (id, name, text, source) => { player.subs.set(id, { name, text, source }); player.subtitles.set(id, {}); };
  player.removeExternalSubtitle = (id) => { player.subs.delete(id); player.subtitles.delete(id); };
  sync.addMySubtitleFile({ id: 'p1', name: 'mine.srt', text: 'x' });
  assert.equal(player.subs.get('p1').source, 'private');
  assert.equal(player.subtitleId, 'p1');
  assert.equal(sent.length, 0, 'nothing sent to the room');
  assert.equal(sync.state.subFiles.some((f) => f.id === 'p1'), false);
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 4, sub: 'e1' }) });
  assert.equal(player.subtitleId, 'e1', 'the room\'s new choice replaces ours');
  assert(player.subs.has('p1'), 'but the file stays available to pick again');
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 5, sub: null, subFiles: [], movie: { name: 'B.mkv', size: 200, duration: 90 } }) });
  assert.equal(player.subs.has('p1'), false, 'another movie drops it');
  assert.equal(sync.myFiles.size, 0);
});

test('end of the film: our copy ended short of the stated duration, so Play starts over from 0', (t) => {
  const { sync, player } = loadedSync(t); // movie of 60 s
  player.time = 59.2; // the last frame came 0.8 s before the duration the container claims
  player.video.ended = true;
  assert.equal(sync.atEnd(), true);
  sync.toggle();
  assert.equal(sync.state.paused, false);
  assert.equal(sync.state.pos, 0, 'starts over, rather than "playing" from where the copy stopped');
});

test('atEnd: not before the end, and by the room clock without a copy of our own', (t) => {
  const { sync, player } = loadedSync(t);
  player.time = 30;
  player.video.ended = false;
  assert.equal(sync.atEnd(), false);
  sync.toggle(); // pauses: the film is still playing
  assert.equal(sync.state.paused, true);
  sync.localFile = null;
  sync.state = { ...sync.state, paused: true, pos: 59.8 };
  assert.equal(sync.atEnd(), true);
});

// ---- seeks made with the browser's own controls -----------------------------------------------------------------

/** A MovieSync whose player has the room's film loaded and paused at `time`. */
function seekSync({ systemControls = true } = {}) {
  const { sync, sent } = makeSync(1700000000000);
  const movie = { name: 'A.mkv', size: 100, duration: 600 };
  const player = sync.player;
  Object.assign(player, {
    loaded: true, time: 50, paused: true, duration: 600, audioIndex: 0, audioTracks: [], subtitles: new Map(), subtitleId: null,
    video: { seeking: false, readyState: 4, ended: false }, playbackRate: 1, systemControls, own: null,
    atOwnSeek() { return this.own !== null && Math.abs(this.time - this.own) < 0.3; },
    seek(t) { this.own = t; this.time = t; }, pause() {}, setSubtitle(id) { this.subtitleId = id; },
  });
  sync.state = { ...sync.state, seq: 1, by: 'peer-aaaaaaaa', movie, paused: true, pos: 50, at: 1700000000000 };
  sync.localFile = movie;
  return { sync, sent, player };
}
const settle = () => new Promise((r) => setTimeout(r, 450));

test('a seek in the system player (PiP, iPhone full screen) becomes a seek for the room instead of being undone', async () => {
  const { sync, sent, player } = seekSync();
  player.time = 300; // scrubbed in the system's controls
  player.dispatchEvent(new Event('seeking'));
  sync._tick(); // drift correction holds off until the seek has settled
  assert.equal(player.time, 300);
  await settle();
  assert.equal(sent.at(-1)?.state.pos, 300, 'shared with the room');
  assert.equal(sync.state.by, 'me-me-me-me');
  sync.destroy();
});

test('our own seeks, and seeks while the page controls are in charge, are not shared again', async () => {
  const { sync, sent, player } = seekSync();
  player.seek(120); // e.g. drift correction or another member's seek being applied
  player.dispatchEvent(new Event('seeking'));
  await settle();
  assert.equal(sent.length, 0);
  sync.destroy();
  const page = seekSync({ systemControls: false });
  page.player.time = 300;
  page.player.dispatchEvent(new Event('seeking'));
  await settle();
  assert.equal(page.sent.length, 0, 'in the page every seek goes through our controls already');
  page.sync.destroy();
});

test('a seek never goes past the end of the film', () => {
  const { sync } = makeSync();
  sync.state = { ...sync.state, movie: { name: 'A.mkv', size: 100, duration: 600 } };
  sync.seek(590 + 30);
  assert.equal(sync.state.pos, 600);
  sync.seek(-10);
  assert.equal(sync.state.pos, 0);
  sync.state = { ...sync.state, movie: { name: 'B.mkv', size: 100, duration: 0 } }; // length not known: as asked
  sync.seek(1234);
  assert.equal(sync.state.pos, 1234);
  sync.destroy();
});

// ---- fixes: position before the start, departed peers, subtitle budget, overlapping applies, the end, phones ------

test('expectedPosition is never negative (our clock behind the sender\'s, or `at` in the future)', () => {
  const { sync } = makeSync(1700000000000);
  const s = cleanState(good({ paused: false, pos: 2, at: 1700000010000 })); // 10 s in our future
  assert.equal(sync.expectedPosition(s), 0);
  sync.destroy();
});

test('a peer that left mid-transfer is asked again for a subtitle file when it comes back', (t) => {
  const { sync } = subSync(t);
  const sent = [];
  const a = { id: 'peer-aaaaaaaa', send: (m) => sent.push(m) };
  sync._onMessage(a, { type: 'sync-state', state: good() }); // lists x1: asked of a
  sync.mesh.dispatchEvent(new CustomEvent('peer-removed', { detail: { peer: a } }));
  sync._onMessage(a, { type: 'sync-state', state: good() }); // a is back with the same state
  assert.deepEqual(sent.filter((m) => m.type === 'sub-request').map((m) => m.id), ['x1', 'x1']);
});

test('shared subtitle files are bounded in total, not only one by one', (t) => {
  const { sync, player, peer } = subSync(t);
  const files = Array.from({ length: 6 }, (_, i) => ({ id: 'f' + i, name: i + '.srt' }));
  sync._onMessage(peer, { type: 'sync-state', state: good({ subFiles: files, sub: null }) });
  const big = 'x'.repeat(5 * 1024 * 1024);
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const f of files) sync._onMessage(peer, { type: 'sub-file', id: f.id, name: f.name, text: big });
  } finally {
    console.warn = warn;
  }
  assert.equal(player.subs.size, Math.floor(MAX_SUB_TOTAL / big.length));
  assert(sync._subChars() <= MAX_SUB_TOTAL);
});

test('subtitle files no state lists give way to shared ones, and go when their sender or the movie does', (t) => {
  const { sync, player, peer } = subSync(t);
  sync._onMessage(peer, { type: 'sync-state', state: good({ subFiles: [{ id: 'ok', name: 'ok.srt' }], sub: null }) });
  const four = 'x'.repeat(4 * 1024 * 1024);
  for (let i = 0; i < 4; i++) sync._onMessage(peer, { type: 'sub-file', id: 'u' + i, name: i + '.srt', text: four });
  assert.equal(sync.subEarly.size, 4);
  sync._onMessage(peer, { type: 'sub-file', id: 'ok', name: 'ok.srt', text: 'y'.repeat(1024) });
  assert(player.subs.has('ok'), 'a listed file is not refused because unlisted ones filled the budget');
  assert(sync._subChars() <= MAX_SUB_TOTAL);
  // the sender leaves: what it sent early goes with it
  sync.mesh.dispatchEvent(new CustomEvent('peer-removed', { detail: { peer } }));
  assert.equal(sync.subEarly.size, 0);
  // the movie closes: early files are dropped too
  sync._onMessage(peer, { type: 'sub-file', id: 'u9', name: '9.srt', text: 'z' });
  assert.equal(sync.subEarly.size, 1);
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 4, movie: null, subFiles: [], sub: null }) });
  assert.equal(sync.subEarly.size, 0);
});

test('sharing a subtitle file that peers would refuse (over the total) shares nothing', (t) => {
  const { sync, player } = subSync(t);
  const big = 'x'.repeat(5 * 1024 * 1024);
  let n = 0;
  while (sync.addSubtitleFile({ id: 's' + n, name: n + '.srt', text: big })) n++;
  assert.equal(n, Math.floor(MAX_SUB_TOTAL / big.length));
  assert.equal(player.subs.has('s' + n), false);
  assert.equal(sync.state.subFiles.length, n);
});

/** A loaded, matching player whose audio switch waits until `finish()` is called. */
function slowAudioSync(t) {
  const r = loadedSync(t);
  const { player } = r;
  const pending = [];
  player.setAudioTrack = (i) => new Promise((resolve) => pending.push(() => { player.audioIndex = i; resolve(); }));
  player.paused = true;
  player.duration = 60;
  player.video = { readyState: 4, seeking: false, ended: false };
  return { ...r, finish: () => { for (const f of pending.splice(0)) f(); } };
}

test('an _apply() that waited for an audio switch stops when the state changed meanwhile', async (t) => {
  const { sync, player, peer, finish } = slowAudioSync(t);
  let plays = 0;
  player.play = async () => { plays++; };
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 4, audio: 0, paused: false, at: 1000 }) }); // play
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 5, audio: 0, paused: true, pos: 40 }) }); // then pause
  finish();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(plays, 0, 'the room paused meanwhile: the older apply must not start playback');
});

test('a pause that comes while an audio switch rebuilds the player is applied once the switch is done', async (t) => {
  const { sync, player, peer } = slowAudioSync(t);
  const pending = [];
  // As the real player: the index changes at once, and a rebuild resumes the playback it found.
  player.setAudioTrack = (i) => {
    const wasPaused = player.paused;
    player.audioIndex = i;
    return new Promise((resolve) => pending.push(() => { if (!wasPaused) player.paused = false; resolve(); }));
  };
  player.paused = false;
  player.time = 12.5;
  player.play = async () => { player.paused = false; };
  player.pause = () => { player.paused = true; };
  player.seek = () => {};
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 4, audio: 0, paused: false, at: 1000 }) });
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 5, audio: 0, paused: true, pos: 12.5 }) });
  assert.equal(player.paused, true);
  for (const f of pending.splice(0)) f();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(player.paused, true, 'the room is paused: the finished switch must not leave the film playing');
});

test('_tick does not start an _apply() while one still waits for the player', async (t) => {
  const { sync, player, peer, finish } = slowAudioSync(t);
  let applies = 0;
  const real = sync._applyNow.bind(sync);
  sync._applyNow = (...a) => { applies++; return real(...a); };
  sync._onMessage(peer, { type: 'sync-state', state: good({ seq: 4, audio: 0, paused: false, at: 1000 }) });
  for (let i = 0; i < 5; i++) sync._tick();
  assert.equal(applies, 1);
  finish();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sync._applying, false);
});

test('at the end of the film the room keeps "playing", but the player is not restarted nor its Play buttons muted', (t) => {
  const { sync, player, peer } = loadedSync(t);
  player.paused = true;
  player.video = { readyState: 4, seeking: false, ended: true };
  player.duration = 59.9; // our copy is a little shorter than the room's 60 s
  player.time = 59.9;
  let applies = 0;
  sync._apply = () => { applies++; };
  sync.state = { ...sync.state, paused: false, pos: 60, at: 1000 };
  sync._selfUntil = 0;
  for (let i = 0; i < 5; i++) sync._tick();
  assert.equal(applies, 0, 'no replay of the last frames every tick');
  void peer;
});

test('a Firefox phone that leaves the browser does not pause the film for everyone', (t) => {
  const { sync, player } = loadedSync(t);
  player.video = { readyState: 4, seeking: false, ended: false };
  sync.state = { ...sync.state, paused: false };
  const saved = { document: globalThis.document, matchMedia: globalThis.matchMedia };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.document = { visibilityState: 'hidden', pictureInPictureElement: null }; // no pictureInPictureEnabled
  let paused = 0;
  sync.pause = () => { paused++; };
  sync._selfUntil = 0;
  globalThis.matchMedia = () => ({ matches: true }); // a touch screen
  sync._onMediaEvent('pause');
  assert.equal(paused, 0, 'a phone: hidden means the app was left');
  globalThis.matchMedia = () => ({ matches: false }); // desktop Firefox: its own PiP window may be showing the video
  sync._onMediaEvent('pause');
  assert.equal(paused, 1);
});

test('destroy() removes the listeners on the mesh and the player', () => {
  const { sync } = makeSync();
  let handled = 0;
  sync._onMessage = () => { handled++; };
  sync.destroy();
  sync.mesh.dispatchEvent(new CustomEvent('message', { detail: { peer, msg: { type: 'sync-state' } } }));
  assert.equal(handled, 0);
});

test('without a film, play, pause and seek tell the room nothing (the controls behind "Movie closed")', () => {
  const { sync, sent } = makeSync();
  sync.state = { ...sync.state, movie: null };
  sync.play();
  sync.toggle();
  sync.pause();
  sync.seek(30);
  assert.equal(sent.length, 0);
  assert.equal(sync.state.movie, null);
  sync.destroy();
});

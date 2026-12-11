// Unit tests for sharing film pieces between viewers (public/assets/js/player/swarm.js).
// Peers are simulated: every Swarm gets a fake mesh, and a small in-memory network delivers frames between them.
// Run with: node --test test/swarm.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import './browser-globals.mjs';
import { sanitizeCues, MAX_CUES, Swarm, T, DENIED, HEADER, MAX_FRAME, MAX_PAYLOAD, assignFetcher, decodeFrame, encodeFrame, filmKey, keyId, mergeRanges, parseHave, movieKeys, computeFingerprint, fingerprintRanges, sizeKey, FP_RE } from '../public/assets/js/player/swarm.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Wait until `cond()` holds (or `ms` pass: the assertion that follows then fails with its own message). A fixed
 * sleep is not enough on a slow machine: messages between the test's peers go through timers too. */
async function until(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(5);
}
const P = 256 * 1024; // piece size used here (the real one is 1 MiB)
const BS = 64 * 1024; // block size of the RemoteFile under test

function makeData(n) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * 131 + (i >> 9) * 7) & 255;
  return b;
}

/** The fingerprint computed independently with node's crypto (the swarm uses crypto.subtle): same bytes, same value. */
function fpSync(data) {
  const h = nodeCrypto.createHash('sha256');
  const head = Buffer.alloc(8);
  head.writeUInt32BE(Math.floor(data.length / 2 ** 32), 0);
  head.writeUInt32BE(data.length >>> 0, 4);
  h.update(head);
  for (const [a, b] of fingerprintRanges(data.length)) h.update(data.subarray(a, b));
  return h.digest('hex').slice(0, 32);
}
const keyOf = (data) => `s:${data.length}:${fpSync(data)}`;

// ---- a tiny network of fake meshes ----------------------------------------------------------------------------
class FakeMesh extends EventTarget {
  constructor(net, id) {
    super();
    this.net = net;
    this.selfId = id;
    this.peers = new Map();
    this.framesOut = []; // decoded frames this node sent: { to, f }
    this.dropped = [];
    this.stuck = null; // Set of ids that do not read their film channel
    this.held = []; // frames queued for them: { to, buf, tag }
    this.waiters = [];
    this.failSends = 0;
  }

  send(id, msg) {
    return this.net.json(this.selfId, id, msg);
  }

  broadcast(msg) {
    for (const id of this.peers.keys()) this.send(id, msg);
  }

  sendFilm(id, buf, tag, opts) {
    const p = this.peers.get(id);
    if (!p || !p.filmOpen) return false;
    if (this.failSends && !opts?.urgent && --this.failSends === 0) return false; // the n-th queued frame does not fit
    this.framesOut.push({ to: id, f: decodeFrame(buf), tag });
    if (this.stuck?.has(id) && !opts?.urgent) {
      // A friend that does not read: the frame waits in our queue (as in mesh.js FilmQueue).
      this.held.push({ to: id, buf, tag });
      return true;
    }
    this.net.film(this.selfId, id, buf);
    return true;
  }

  dropFilm(id, tag) {
    this.dropped.push([id, tag]);
    const gone = new Set();
    this.held = this.held.filter((m) => {
      if (m.to !== id || m.tag !== tag) return true;
      gone.add(tag);
      return false;
    });
    this._wake();
    return gone;
  }

  // Only with `stuck` set: the frames to a friend in it wait in `held` until release().
  whenFilmSent(id, tag) {
    if (!this.held.some((m) => m.to === id && m.tag === tag)) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ id, tag, resolve }));
  }

  filmBacklog(id) {
    return this.held.filter((m) => m.to === id).reduce((n, m) => n + m.buf.byteLength, 0) + (this.extraBacklog || 0);
  }

  /** The stuck friend reads again: what waited is delivered. */
  release(id) {
    this.stuck.delete(id);
    const go = this.held.filter((m) => m.to === id);
    this.held = this.held.filter((m) => m.to !== id);
    for (const m of go) this.net.film(this.selfId, id, m.buf);
    this._wake();
  }

  _wake() {
    this.waiters = this.waiters.filter((w) => {
      if (this.held.some((m) => m.to === w.id && m.tag === w.tag)) return true;
      w.resolve();
      return false;
    });
  }

  out(type) {
    return this.framesOut.filter((x) => x.f?.type === type);
  }
}

class Net {
  constructor() {
    this.nodes = new Map();
    this.silent = new Set(); // ids that never receive film frames (a peer that does not answer)
  }

  node(id, opts = {}) {
    const mesh = new FakeMesh(this, id);
    const swarm = new Swarm(mesh, { selfId: id, pieceSize: P, firstByteMs: 60, minRate: 4 * 1024 * 1024, advertiseMs: 0, ...opts });
    this.nodes.set(id, { mesh, swarm });
    return { id, mesh, swarm };
  }

  connect(...ids) {
    for (const a of ids) {
      for (const b of ids) if (a !== b) this.nodes.get(a).mesh.peers.set(b, { id: b, name: b, filmOpen: true });
    }
  }

  json(from, to, msg) {
    const n = this.nodes.get(to);
    if (!n) return false;
    const copy = JSON.parse(JSON.stringify(msg));
    setImmediate(() => n.mesh.dispatchEvent(new CustomEvent('message', { detail: { peer: { id: from }, msg: copy } })));
    return true;
  }

  film(from, to, buf) {
    const n = this.nodes.get(to);
    if (!n || this.silent.has(to)) return;
    const copy = new Uint8Array(buf).buffer;
    setImmediate(() => n.mesh.dispatchEvent(new CustomEvent('film', { detail: { peer: { id: from }, data: copy } })));
  }

  closeAll() {
    for (const { swarm } of this.nodes.values()) swarm.destroy();
  }
}

/** A server serving `data` with Range, counting requests. `delay` makes it slow; aborting is observable. */
function makeServer(data, { delay = 0 } = {}) {
  const calls = []; // reads of film data
  const fpCalls = []; // the small reads a Drive film makes to fingerprint itself
  const fpRanges = new Set(fingerprintRanges(data.length).map(([a, b]) => `${a}-${b - 1}`));
  const fn = async (start, end, signal) => {
    const call = { start, end, aborted: false };
    (fpRanges.has(`${start}-${end}`) ? fpCalls : calls).push(call);
    signal?.addEventListener('abort', () => { call.aborted = true; });
    if (delay) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, delay);
        signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      });
    }
    return new Response(data.subarray(start, end + 1), { status: 206 });
  };
  fn.calls = calls;
  fn.fpCalls = fpCalls;
  return fn;
}

const driveFile = (swarm, data, server, o = {}) => swarm.openRemote({ name: 'm.mkv', size: data.length, drive: { id: 'DRIVEFILE_0001' }, server, blockSize: BS, readAhead: false, minRequest: BS, retries: 0, ...o });
const peerFile = (swarm, data, o = {}) => swarm.openRemote({ name: 'm.mkv', size: data.length, fp: fpSync(data), blockSize: BS, readAhead: false, minRequest: BS, retries: 0, networkRetryDelay: 1, ...o });
const read = async (rf, a, b) => Buffer.from(await rf.slice(a, b).arrayBuffer());

// ---- pure functions ----------------------------------------------------------------------------------------------
test('assignFetcher: streamers sorted by id, piece mod N, the same from every point of view', () => {
  assert.equal(assignFetcher(0, []), null);
  const ids = ['carol', 'alice', 'bob'];
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((p) => assignFetcher(p, ids)), ['alice', 'bob', 'carol', 'alice', 'bob', 'carol', 'alice']);
  for (const perm of [['alice', 'bob', 'carol'], ['bob', 'carol', 'alice']]) {
    for (let p = 0; p < 20; p++) assert.equal(assignFetcher(p, perm), assignFetcher(p, ids));
  }
  assert.deepEqual(ids, ['carol', 'alice', 'bob'], 'the argument is not reordered');
  assert.equal(assignFetcher(7, ['solo']), 'solo');
});

test('film keys: Drive id and size, or size; a Drive movie is also named by its size', () => {
  assert.equal(filmKey({ drive: { id: 'ABC' }, size: 5 }), 'd:ABC:5');
  assert.notEqual(filmKey({ drive: { id: 'ABC' }, size: 6 }), filmKey({ drive: { id: 'ABC' }, size: 5 }), 'a file replaced in Drive (same ID) is another film');
  assert.equal(filmKey({ size: 5 }), 's:5');
  assert.deepEqual(movieKeys({ size: 5, drive: { id: 'ABCDEFGHIJ' } }), ['d:ABCDEFGHIJ:5', 's:5']);
  assert.equal(parseHave({ key: 'd:ABCDEFGHIJ:5', local: false, ranges: [] }).key, 'd:ABCDEFGHIJ:5');
  assert.equal(parseHave({ key: 'd:ABCDEFGHIJ', local: false, ranges: [] }).key, 'd:ABCDEFGHIJ', 'an older client\'s key is read (it matches none of ours)');
  assert.deepEqual(movieKeys({ size: 5 }), ['s:5']);
  assert.notEqual(keyId('d:A'), keyId('d:B'));
});

test('frames: encode, decode, and the largest message is 64 KiB', () => {
  const payload = new Uint8Array(MAX_PAYLOAD).fill(7);
  const buf = encodeFrame({ type: T.DATA, req: 65535, key: 0xdeadbeef, piece: 123456, offset: 987654, payload });
  assert.equal(buf.length, MAX_FRAME);
  assert.equal(HEADER, 16);
  const f = decodeFrame(buf.buffer);
  assert.deepEqual({ type: f.type, req: f.req, key: f.key, piece: f.piece, offset: f.offset, len: f.payload.length }, { type: T.DATA, req: 65535, key: 0xdeadbeef, piece: 123456, offset: 987654, len: MAX_PAYLOAD });
  for (const type of [T.WANT, T.CANCEL]) assert.equal(decodeFrame(encodeFrame({ type, req: 1, key: 2, piece: 3 })).piece, 3);
  assert.equal(decodeFrame(encodeFrame({ type: T.DENY, req: 1, key: 2, piece: 3, flags: DENIED.BUSY })).flags, DENIED.BUSY);
  // a view into a bigger buffer decodes too
  const big = new Uint8Array(100);
  big.set(encodeFrame({ type: T.WANT, req: 9, key: 1, piece: 4 }), 10);
  assert.equal(decodeFrame(big.subarray(10, 26)).req, 9);
});

test('frames: anything malformed is rejected', () => {
  const ok = { req: 1, key: 2, piece: 3 };
  const bad = [
    new Uint8Array(15), // shorter than the header
    new ArrayBuffer(0),
    'text',
    null,
    encodeFrame({ type: 0, ...ok }),
    encodeFrame({ type: 9, ...ok }),
    encodeFrame({ type: T.DATA, ...ok }), // no payload
    encodeFrame({ type: T.DATA, ...ok, payload: new Uint8Array(MAX_PAYLOAD + 1) }), // over 64 KiB
    encodeFrame({ type: T.DATA, ...ok, flags: 1, payload: new Uint8Array(4) }),
    encodeFrame({ type: T.DATA, ...ok, offset: 0xfffffff0, payload: new Uint8Array(4) }),
    encodeFrame({ type: T.WANT, ...ok, payload: new Uint8Array(1) }),
    encodeFrame({ type: T.WANT, ...ok, offset: 5 }),
    encodeFrame({ type: T.CANCEL, ...ok, payload: new Uint8Array(1) }),
    encodeFrame({ type: T.DENY, ...ok }), // no reason
    encodeFrame({ type: T.DENY, ...ok, flags: 9 }),
    encodeFrame({ type: T.WANT, ...ok, piece: 0xffffffff }),
    new Uint8Array(MAX_FRAME + 1),
  ];
  for (const b of bad) assert.equal(decodeFrame(b?.buffer && b instanceof Uint8Array ? b : b), null, String(b?.length));
});

test('film-have: validation and range merging', () => {
  assert.deepEqual(parseHave({ key: 'd:ABCDEFGHIJ', local: false, ranges: [[3, 4], [0, 1], [2, 2]], via: 'drive' }), { key: 'd:ABCDEFGHIJ', local: false, ranges: [[0, 4]], via: 'drive', subs: [] });
  assert.deepEqual(parseHave({ key: null }), { key: '', local: false, ranges: [], via: '', subs: [] });
  for (const m of [null, 'x', {}, { key: 'x:1', local: false, ranges: [] }, { key: 's:12', local: 'yes', ranges: [] }, { key: 's:12', local: true, ranges: [[2, 1]] }, { key: 's:12', local: true, ranges: [[-1, 1]] }, { key: 's:12', local: true, ranges: [[0.5, 1]] }, { key: 's:12', local: true, ranges: 'all' }, { key: 's:12', local: true, ranges: new Array(65).fill([0, 0]) }, { key: 's:12', local: true, ranges: [[0, 1e12]] }, { key: 'd:short', local: false, ranges: [] }]) {
    assert.equal(parseHave(m), null, JSON.stringify(m)?.slice(0, 60));
  }
  const many = Array.from({ length: 100 }, (_, i) => [i * 10, i * 10 + 1]);
  const merged = mergeRanges(many, 32);
  assert.equal(merged.length, 32);
  assert.deepEqual([merged[0][0], merged.at(-1)[1]], [0, 991], 'still spans everything');
  assert.deepEqual(mergeRanges([[5, 6], [0, 2], [3, 4]], 8), [[0, 6]]);
  // the smallest gaps are closed first
  assert.deepEqual(mergeRanges([[0, 0], [2, 2], [100, 100]], 2), [[0, 2], [100, 100]]);
});

// ---- reading through the swarm ---------------------------------------------------------------------------------------
test('peer with a whole copy: pieces are requested from it and spread over the holders (piece mod count)', async () => {
  const net = new Net();
  const data = makeData(4 * P + 1000); // 5 pieces, the last one short
  const file = new Blob([data]);
  const a = net.node('a'); // the receiver
  const h1 = net.node('h1');
  const h2 = net.node('h2');
  net.connect('a', 'h1', 'h2');
  h1.swarm.openLocal(file);
  h2.swarm.openLocal(file);
  const rf = peerFile(a.swarm, data);
  rf.swarm.activate();
  const film = { size: data.length, fp: fpSync(data) };
  await until(() => a.swarm.holders(film).length === 2); // both have announced their copy (a fixed 30 ms was too short in CI)
  assert.deepEqual(a.swarm.holders(film), ['h1', 'h2']);
  assert.deepEqual(a.swarm.holders({ size: data.length + 1, fp: fpSync(data) }), [], 'a movie of another size has no holders');
  assert((await read(rf, 0, data.length)).equals(data), 'whole file, read through the swarm, is intact');
  const asked = (id) => a.mesh.out(T.WANT).filter((x) => x.to === id).map((x) => x.f.piece).sort();
  assert.deepEqual(asked('h1'), [0, 2, 4], 'sorted holders [h1, h2]: piece mod 2');
  assert.deepEqual(asked('h2'), [1, 3]);
  assert.equal(a.swarm.stats.server, 0);
  // the pieces are in the block cache now: nothing is asked twice, and the receiver advertises them
  const before = a.mesh.out(T.WANT).length;
  await read(rf, 100, 3 * P);
  assert.equal(a.mesh.out(T.WANT).length, before);
  assert.deepEqual(rf.cachedPieces(P), [[0, 4]]);
  net.closeAll();
});

test('a range inside a piece is cut from the whole piece; an odd range across pieces too', async () => {
  const net = new Net();
  const data = makeData(3 * P + 5);
  const a = net.node('a');
  const h = net.node('h');
  net.connect('a', 'h');
  h.swarm.openLocal(new Blob([data]));
  const rf = peerFile(a.swarm, data);
  rf.swarm.activate();
  await sleep(30);
  assert((await read(rf, P + 70000, P + 70010)).equals(data.subarray(P + 70000, P + 70010)));
  assert((await read(rf, P - 10, 2 * P + 10)).equals(data.subarray(P - 10, 2 * P + 10)));
  assert((await read(rf, data.length - 3, data.length)).equals(data.subarray(data.length - 3)));
  net.closeAll();
});

test('a holder that turned sharing off denies; the next holder is tried, and a film with no holder left fails', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const a = net.node('a');
  const h1 = net.node('h1');
  const h2 = net.node('h2');
  net.connect('a', 'h1', 'h2');
  h1.swarm.openLocal(new Blob([data]));
  h2.swarm.openLocal(new Blob([data]));
  await sleep(20);
  const rf = peerFile(a.swarm, data);
  rf.swarm.activate();
  h1.swarm.share = false; // changed its mind, the advertisement has not reached us yet
  assert((await read(rf, 0, P)).equals(data.subarray(0, P)), 'piece 0 was asked from h1, denied, then h2 answered');
  assert.deepEqual(h1.mesh.out(T.DENY).map((x) => x.f.flags), [DENIED.UNAVAILABLE]);
  h1.swarm.setShare(false); // now it tells everybody
  await sleep(20);
  assert.deepEqual(a.swarm.holders({ size: data.length, fp: fpSync(data) }), ['h2'], 'h1 now advertises nothing');
  h2.swarm.setShare(false);
  await sleep(20);
  assert.deepEqual(a.swarm.holders({ size: data.length, fp: fpSync(data) }), []);
  await assert.rejects(read(rf, P, 2 * P), /Nobody is sharing/);
  net.closeAll();
});

test('Drive film, nobody local: the fetcher of piece p is streamers[p mod N]; the others ask it, it fetches once from the server', async () => {
  const net = new Net();
  const data = makeData(4 * P);
  const server = makeServer(data);
  const nodes = ['alice', 'bob', 'carol'].map((id) => net.node(id));
  net.connect('alice', 'bob', 'carol');
  const files = nodes.map((n) => driveFile(n.swarm, data, server));
  files.forEach((f) => f.swarm.activate());
  await sleep(30); // everybody has advertised that it streams this film
  // alice, bob and carol all read piece 0..3 at about the same time
  const results = await Promise.all(files.map((f) => read(f, 0, 4 * P)));
  results.forEach((r) => assert(r.equals(data)));
  const fetched = server.calls.map((c) => c.start / P).sort();
  assert.deepEqual(fetched, [0, 1, 2, 3], `each piece came from the server once: ${JSON.stringify(server.calls)}`);
  // piece 0 -> alice, 1 -> bob, 2 -> carol, 3 -> alice
  const fetcherOf = (p) => ['alice', 'bob', 'carol'][p % 3];
  for (const n of nodes) {
    const asked = n.mesh.out(T.WANT).map((x) => `${x.f.piece}:${x.to}`).sort();
    const expected = [0, 1, 2, 3].filter((p) => fetcherOf(p) !== n.id).map((p) => `${p}:${fetcherOf(p)}`).sort();
    assert.deepEqual(asked, expected, n.id);
  }
  assert.equal(nodes[0].swarm.stats.server + nodes[1].swarm.stats.server + nodes[2].swarm.stats.server, 4 * P);
  net.closeAll();
});

test('a peer that already has the piece cached is asked before the assignment is used', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const server = makeServer(data);
  const a = net.node('a');
  const b = net.node('b');
  net.connect('a', 'b');
  const fb = driveFile(b.swarm, data, server);
  fb.swarm.activate();
  await read(fb, 0, 2 * P); // b has everything (and advertises it)
  await sleep(30);
  assert.equal(server.calls.length, 2);
  const fa = driveFile(a.swarm, data, server);
  fa.swarm.activate();
  await sleep(30);
  assert((await read(fa, 0, 2 * P)).equals(data));
  assert.equal(server.calls.length, 2, 'a got both pieces from b, whatever the assignment says');
  assert.equal(a.mesh.out(T.WANT).length, 2);
  net.closeAll();
});

test('fallback to the server: a peer that never answers is skipped after the first-byte timeout, and not asked again for a while', async () => {
  const net = new Net();
  const data = makeData(4 * P);
  const server = makeServer(data);
  const a = net.node('alice');
  const b = net.node('bob');
  net.connect('alice', 'bob');
  const fa = driveFile(a.swarm, data, server);
  const fb = driveFile(b.swarm, data, server);
  fa.swarm.activate();
  fb.swarm.activate();
  await sleep(30);
  net.silent.add('bob'); // bob stops answering (a frozen tab)
  const t0 = Date.now();
  assert((await read(fa, P, 2 * P)).equals(data.subarray(P, 2 * P)), 'piece 1 is bob\'s; alice falls back to the server');
  const took = Date.now() - t0;
  assert(took >= 50 && took < 1500, `waited about the first-byte timeout: ${took} ms`);
  assert.deepEqual(server.calls.map((c) => c.start), [P]);
  assert.equal(a.swarm.stats.fallbacks, 1);
  assert.equal(a.mesh.out(T.CANCEL).length, 1, 'the want was cancelled');
  // bob is marked bad: the next piece that is his goes straight to the server, without waiting
  const t1 = Date.now();
  await read(fa, 3 * P, 4 * P); // piece 3 -> streamers [alice, bob][3 mod 2] = bob
  assert(Date.now() - t1 < 40, 'no second wait');
  assert.equal(a.mesh.out(T.WANT).length, 1, 'bob was not asked again');
  assert.deepEqual(server.calls.map((c) => c.start), [P, 3 * P]);
  net.closeAll();
});

test('fallback: a peer that disconnects while we wait for its piece', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const server = makeServer(data);
  const a = net.node('alice', { firstByteMs: 5000 });
  const b = net.node('bob');
  net.connect('alice', 'bob');
  const fa = driveFile(a.swarm, data, server);
  const fb = driveFile(b.swarm, data, server);
  fa.swarm.activate();
  fb.swarm.activate();
  await sleep(30);
  net.silent.add('bob');
  const pending = read(fa, P, 2 * P); // bob's piece
  await sleep(20);
  a.mesh.dispatchEvent(new CustomEvent('peer-removed', { detail: { peer: { id: 'bob' } } }));
  assert((await pending).equals(data.subarray(P, 2 * P)));
  assert.equal(server.calls.length, 1);
  net.closeAll();
});

test('a peer that stalls half way is abandoned too', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const server = makeServer(data);
  const a = net.node('alice');
  const b = net.node('bob');
  net.connect('alice', 'bob');
  const fa = driveFile(a.swarm, data, server);
  const fb = driveFile(b.swarm, data, server);
  fb.swarm.activate();
  fa.swarm.activate();
  await sleep(30);
  // bob "answers" with only the first frame of piece 1, then goes quiet
  const orig = net.film.bind(net);
  let sent = 0;
  net.film = (from, to, buf) => {
    const f = decodeFrame(buf);
    if (from === 'bob' && f?.type === T.DATA && sent++ >= 1) return;
    orig(from, to, buf);
  };
  const t0 = Date.now();
  assert((await read(fa, P, 2 * P)).equals(data.subarray(P, 2 * P)));
  assert(sent >= 2 && Date.now() - t0 < 1500);
  assert.equal(server.calls.length, 2, 'bob fetched it for alice (it never arrived whole), then alice fetched it herself');
  net.closeAll();
});

test('serving: from the cache when the whole piece is cached, otherwise one server fetch shared by all askers', async () => {
  const net = new Net();
  const data = makeData(4 * P);
  const server = makeServer(data, { delay: 30 });
  const f = net.node('f');
  const r1 = net.node('r1');
  const r2 = net.node('r2');
  net.connect('f', 'r1', 'r2');
  const ff = driveFile(f.swarm, data, server);
  ff.swarm.activate();
  ff.inject(0, new Uint8Array(data.subarray(0, P))); // piece 0 is cached at f
  assert.equal(server.calls.length, 0);
  // r1 and r2 want pieces 0 and 1 from f (frames sent by hand, as a peer would)
  const want = (from, piece, req, key = keyId(`d:DRIVEFILE_0001:${data.length}`)) => net.film(from, 'f', encodeFrame({ type: T.WANT, req, key, piece }));
  const got = new Map(); // `${to}:${piece}` -> bytes
  for (const n of [r1, r2]) {
    n.mesh.addEventListener('film', (e) => {
      const fr = decodeFrame(e.detail.data);
      if (fr?.type === T.DATA) {
        const k = `${n.id}:${fr.piece}`;
        const cur = got.get(k) || Buffer.alloc(0);
        assert.equal(fr.offset, cur.length, 'frames arrive in order');
        got.set(k, Buffer.concat([cur, Buffer.from(fr.payload)]));
      }
    });
  }
  want('r1', 0, 1);
  await sleep(40);
  assert.equal(server.calls.length, 0, 'piece 0 came from the cache');
  assert(got.get('r1:0').equals(data.subarray(0, P)));
  want('r1', 1, 2);
  want('r2', 1, 1);
  await sleep(150);
  assert.equal(server.calls.length, 1, 'piece 1 was fetched from the server once for both');
  assert(got.get('r1:1').equals(data.subarray(P, 2 * P)));
  assert(got.get('r2:1').equals(data.subarray(P, 2 * P)));
  assert.equal(f.swarm.stats.served, 3 * P);
  // it is cached afterwards: asking again does not fetch
  got.delete('r2:1');
  want('r2', 1, 2);
  await sleep(30);
  assert(got.get('r2:1').equals(data.subarray(P, 2 * P)));
  assert.equal(server.calls.length, 1);
  // every message was at most 64 KiB
  assert(f.mesh.framesOut.every((x) => x.f.payload.length <= MAX_PAYLOAD));
  assert(f.mesh.out(T.DATA).length >= 3 * Math.floor(P / MAX_PAYLOAD));
  net.closeAll();
});

test('serving limits: at most maxPerPeer pieces in flight for a friend, then BUSY; unknown film or piece', async () => {
  const net = new Net();
  const data = makeData(6 * P);
  const server = makeServer(data, { delay: 100 });
  const f = net.node('f', { maxPerPeer: 2 });
  const r = net.node('r');
  net.connect('f', 'r');
  driveFile(f.swarm, data, server).swarm.activate();
  const key = keyId(`d:DRIVEFILE_0001:${data.length}`);
  const send = (type, piece, req, k = key) => net.film('r', 'f', encodeFrame({ type, req, key: k, piece }));
  send(T.WANT, 0, 1);
  send(T.WANT, 1, 2);
  send(T.WANT, 2, 3);
  await sleep(20);
  assert.deepEqual(f.mesh.out(T.DENY).map((x) => [x.f.req, x.f.flags]), [[3, DENIED.BUSY]]);
  send(T.WANT, 3, 4, keyId('d:SOMEOTHERFILE')); // another film: denied, not served
  send(T.WANT, 99, 5); // no such piece: dropped silently
  await sleep(20);
  assert.deepEqual(f.mesh.out(T.DENY).map((x) => [x.f.req, x.f.flags]), [[3, DENIED.BUSY], [4, DENIED.UNAVAILABLE]]);
  assert(!f.mesh.framesOut.some((x) => x.f.req === 5));
  await sleep(250);
  assert.equal(server.calls.length, 2);
  // a satisfied job frees its slot
  send(T.WANT, 4, 6);
  await sleep(150);
  assert.equal(f.mesh.out(T.DATA).filter((x) => x.f.req === 6).length > 0, true);
  net.closeAll();
});

test('cancellation: a want that is no longer needed is cancelled at the holder, which stops its work', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const server = makeServer(data, { delay: 500 });
  const f = net.node('f');
  const r = net.node('r', { firstByteMs: 5000 });
  net.connect('f', 'r');
  const ff = driveFile(f.swarm, data, server);
  ff.swarm.activate();
  const fr = driveFile(r.swarm, data, makeServer(data));
  fr.swarm.activate();
  await sleep(30);
  // r reads piece 0 (f's: sorted [f, r], 0 mod 2) and aborts the read (a seek)
  const ctrl = new AbortController();
  const pending = fr.request(0, P - 1, ctrl.signal, {});
  await sleep(40);
  assert.equal(f.mesh.out(T.DATA).length, 0);
  assert.equal(server.calls.length, 1, 'f started fetching');
  ctrl.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await sleep(30);
  assert.equal(r.mesh.out(T.CANCEL).length, 1, 'cancel frame sent');
  assert.equal(server.calls[0].aborted, true, 'f aborted its server fetch');
  assert.equal(f.mesh.out(T.DATA).length, 0, 'and sent nothing');
  assert.equal(f.swarm.film.jobs.size, 0);
  assert.deepEqual(f.mesh.dropped.length >= 1, true, 'queued frames of the job were dropped');
  // closing the film cancels what is outstanding too
  const pending2 = fr.request(P, 2 * P - 1, undefined, {}); // piece 1 -> r itself (server)
  const pending3 = pending2.catch(() => 'x');
  fr.close();
  await pending3;
  assert.equal(r.swarm.film, null);
  net.closeAll();
});

test('a read that is aborted while waiting for a slot or a shared fetch leaves the other readers alone', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const server = makeServer(data, { delay: 50 });
  const a = net.node('a');
  const rf = driveFile(a.swarm, data, server);
  rf.swarm.activate();
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = rf.swarm.request(0, P - 1, c1.signal, {});
  const p2 = rf.swarm.request(0, P - 1, c2.signal, {});
  c1.abort();
  await assert.rejects(p1, { name: 'AbortError' });
  const res = await p2;
  assert.equal(res.status, 206);
  assert.equal(server.calls.length, 1, 'one fetch for both readers');
  assert.equal(server.calls[0].aborted, false, 'the other reader still needed it');
  net.closeAll();
});

test('incoming frames are validated: wrong film, wrong peer, wrong piece, out-of-order or oversized data are dropped', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const a = net.node('a', { firstByteMs: 300 });
  const h = net.node('h');
  const evil = net.node('evil');
  net.connect('a', 'h', 'evil');
  h.swarm.openLocal(new Blob([data]));
  net.silent.add('h'); // h's real answers never arrive: we hand-craft frames instead
  const rf = peerFile(a.swarm, data);
  rf.swarm.activate();
  await sleep(30);
  const pending = read(rf, 0, P).then((b) => b, (e) => e);
  await sleep(10);
  const want = a.mesh.out(T.WANT)[0].f;
  const deliver = (from, fr) => a.mesh.dispatchEvent(new CustomEvent('film', { detail: { peer: { id: from }, data: encodeFrame(fr).buffer } }));
  const piece = data.subarray(0, P);
  const base = { type: T.DATA, req: want.req, key: want.key, piece: 0 };
  deliver('evil', { ...base, offset: 0, payload: new Uint8Array(100) }); // not the peer we asked
  deliver('h', { ...base, key: keyId('d:OTHERFILE01'), offset: 0, payload: new Uint8Array(100) }); // another film
  deliver('h', { ...base, req: want.req + 1, offset: 0, payload: new Uint8Array(100) }); // not our request
  deliver('h', { ...base, piece: 1, offset: 0, payload: new Uint8Array(100) }); // another piece
  deliver('h', { ...base, offset: 5, payload: new Uint8Array(100) }); // not the next offset
  deliver('h', { ...base, offset: 0, payload: new Uint8Array(MAX_PAYLOAD) }); // fine so far (a valid first frame)
  deliver('h', { ...base, offset: 100, payload: new Uint8Array(100) }); // not the next offset: the previous frame was longer
  deliver('h', { ...base, offset: MAX_PAYLOAD, payload: new Uint8Array(MAX_PAYLOAD * 5) }); // too long for a frame
  a.mesh.dispatchEvent(new CustomEvent('film', { detail: { peer: { id: 'h' }, data: new Uint8Array(7).buffer } })); // garbage
  assert(a.swarm.stats.dropped >= 6, `dropped ${a.swarm.stats.dropped}`);
  // The piece never completed from those frames (only one valid, partial frame got through), so it fails
  // after the stall timeout rather than being handed to the player with wrong bytes.
  void piece;
  const err = await pending;
  assert(err instanceof Error, 'no garbage was accepted as the piece');
  assert.equal(a.mesh.out(T.CANCEL).length >= 1, true);
  net.closeAll();
});

test('a complete piece arrives only when all of it did; its length is checked', async () => {
  const net = new Net();
  const data = makeData(P + 1234); // the last piece is shorter
  const a = net.node('a', { firstByteMs: 2000 });
  const h = net.node('h');
  net.connect('a', 'h');
  h.swarm.openLocal(new Blob([data]));
  await sleep(30);
  const rf = peerFile(a.swarm, data);
  rf.swarm.activate();
  const last = await read(rf, P, P + 1234);
  assert(last.equals(data.subarray(P)));
  assert.equal(h.mesh.out(T.DATA).reduce((n, x) => n + x.f.payload.length, 0), 1234, 'the short last piece was sent as exactly its length');
  // a frame that would run past the end of the short piece is dropped
  const bogus = a.swarm.stats.dropped;
  a.mesh.dispatchEvent(new CustomEvent('film', { detail: { peer: { id: 'h' }, data: encodeFrame({ type: T.DATA, req: 1, key: keyId('s:' + data.length), piece: 1, offset: 1200, payload: new Uint8Array(100) }).buffer } }));
  assert.equal(a.swarm.stats.dropped, bogus + 1);
  net.closeAll();
});

test('advertising: sent to new peers, on change (throttled), and cleared when the film closes', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const a = net.node('a', { advertiseMs: 80 });
  const b = net.node('b');
  net.connect('a', 'b');
  const seen = [];
  b.mesh.addEventListener('message', (e) => seen.push(e.detail.msg));
  a.swarm.openLocal(new Blob([data]));
  await sleep(120);
  assert.deepEqual(seen.map((m) => [m.key, m.local]), [[keyOf(data), true]]);
  assert.deepEqual(b.swarm.holders({ size: data.length, fp: fpSync(data) }), ['a']);
  // a new peer gets it as soon as its channel opens
  const c = net.node('c');
  net.connect('a', 'b', 'c');
  a.mesh.dispatchEvent(new CustomEvent('channel-open', { detail: { peer: { id: 'c' } } }));
  await sleep(20);
  assert.deepEqual(c.swarm.holders({ size: data.length, fp: fpSync(data) }), ['a']);
  // many changes in a row make at most one message per throttle period
  seen.length = 0;
  for (let i = 0; i < 20; i++) {
    a.swarm.setShare(i % 2 === 0 ? false : true);
    a.swarm.setShare(true);
  }
  await sleep(200);
  assert(seen.length <= 2, `throttled: ${seen.length}`);
  a.swarm.closeFilm();
  await sleep(150);
  assert.equal(seen.at(-1).key, null);
  assert.deepEqual(b.swarm.holders({ size: data.length, fp: fpSync(data) }), []);
  net.closeAll();
});

test('the film channel of a peer that is not open is not used', async () => {
  const net = new Net();
  const data = makeData(P);
  const server = makeServer(data);
  const a = net.node('a');
  const h = net.node('h');
  net.connect('a', 'h');
  h.swarm.openLocal(new Blob([data]));
  await sleep(30);
  a.mesh.peers.get('h').filmOpen = false;
  const rf = driveFile(a.swarm, data, server);
  rf.swarm.activate();
  assert((await read(rf, 0, P)).equals(data));
  assert.equal(a.mesh.out(T.WANT).length, 0);
  assert.equal(server.calls.length, 1, 'straight to the server');
  net.closeAll();
});

test('small reads (embedded subtitles) of a Drive film go straight to the server, exactly the bytes asked for', async () => {
  const net = new Net();
  const data = makeData(3 * P);
  const server = makeServer(data);
  const a = net.node('a');
  const rf = driveFile(a.swarm, data, server);
  rf.swarm.activate();
  const lite = rf.lite();
  const got = Buffer.from(await lite.slice(P + 100, P + 100 + 5000).arrayBuffer());
  assert(got.equals(data.subarray(P + 100, P + 100 + 5000)));
  assert.equal(server.calls.length, 1);
  assert(server.calls[0].end - server.calls[0].start + 1 <= 2 * BS, 'a block or two, not a piece');
  net.closeAll();
});

test('server errors are handed to RemoteFile unchanged (its explain() words them); a closed film still reads from the server', async () => {
  const net = new Net();
  const data = makeData(P);
  const a = net.node('a');
  const server = async () => new Response(JSON.stringify({ error: 'quota used up', permanent: true }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  const explain = async (res) => Object.assign(new Error((await res.json()).error), { permanent: true });
  const rf = driveFile(a.swarm, data, server, { explain });
  rf.swarm.activate();
  await assert.rejects(read(rf, 0, 100), (err) => err.message === 'quota used up' && err.permanent === true);
  // switching to native playback: the film stops being shared but the file keeps working
  const ok = makeServer(data);
  const rf2 = driveFile(a.swarm, data, ok);
  rf2.swarm.activate();
  rf2.swarm.dispose();
  assert((await read(rf2, 10, 50)).equals(data.subarray(10, 50)));
  assert.equal(a.swarm.film, null);
  net.closeAll();
});

// ---- relaying: friends that stream pass pieces on, so the origin sends about one copy -------------------------------
test('planner: a streamer with the piece cached, else the assigned fetcher, else the origin', async () => {
  const net = new Net();
  const data = makeData(6 * P);
  const me = net.node('m');
  for (const id of ['a', 'z', 's']) net.node(id);
  net.connect('m', 'a', 'z', 's');
  const rf = peerFile(me.swarm, data);
  rf.swarm.activate();
  const film = me.swarm.film;
  const have = (id, o) => me.swarm.have.set(id, { key: keyOf(data), local: false, ranges: [], via: 'peers', ...o });
  me.swarm.have.set('s', { key: keyOf(data), local: true, ranges: [[0, 5]], via: 'file' });
  // streamers [a, m, z] (sorted, with me): piece p -> p mod 3; when it is me the plan has no friend (go to the origin)
  have('a');
  have('z');
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((p) => me.swarm._plan(film, p).peers), [['a'], [], ['z'], ['a'], [], ['z']]);
  assert.equal(me.swarm._plan(film, 0).origin, true);
  // a streamer that has the piece cached comes first, whoever the fetcher is; several: piece mod count
  have('z', { ranges: [[2, 3]] });
  assert.deepEqual(me.swarm._plan(film, 1).peers, [], 'not cached anywhere: the fetcher is me');
  assert.deepEqual(me.swarm._plan(film, 3).peers, ['z']);
  have('a', { ranges: [[3, 3]] });
  assert.deepEqual(me.swarm._plan(film, 3).peers, ['z'], 'both have 3: sorted [a, z], 3 mod 2 = 1');
  assert.deepEqual(me.swarm._plan(film, 2).peers, ['z']);
  // the sharer is never a relay: a local holder is not among the streamers
  assert(![0, 1, 2, 3, 4, 5].some((p) => me.swarm._plan(film, p).peers.includes('s')));
  // no holders and nobody has it: no origin
  me.swarm.have.delete('s');
  assert.deepEqual(me.swarm._plan(film, 4), { peers: [], origin: false });
  net.closeAll();
});

test('planner: a streamer I skip loses only its own pieces, to the next choice the others make too', async () => {
  const net = new Net();
  const data = makeData(12 * P);
  const ids = ['a', 'm', 'z'];
  const nodes = ids.map((id) => net.node(id));
  net.node('s');
  net.connect('s', ...ids);
  const films = nodes.map((n) => {
    n.swarm.openRemote({ name: 'm.mkv', size: data.length, fp: fpSync(data) }).swarm.activate();
    n.swarm.have.set('s', { key: keyOf(data), local: true, ranges: [[0, 11]], via: 'file' });
    for (const id of ids) if (id !== n.id) n.swarm.have.set(id, { key: keyOf(data), local: false, ranges: [], via: 'peers' });
    return n.swarm.film;
  });
  // who fetches piece p from the origin, as viewer i sees it (an empty plan: i itself)
  const fetcher = (i, p) => nodes[i].swarm._plan(films[i], p).peers[0] || ids[i];
  const pieces = [...Array(12).keys()];
  const before = pieces.map((p) => fetcher(1, p));
  assert.deepEqual(before, pieces.map((p) => ids[p % 3]), 'sorted [a, m, z], piece mod 3');
  // m skips z (z was too slow for m once); a and z still count on z
  nodes[1].swarm._markBad('z');
  const after = pieces.map((p) => fetcher(1, p));
  for (const p of pieces) if (before[p] !== 'z') assert.equal(after[p], before[p], `piece ${p} keeps its fetcher`);
  assert.deepEqual(pieces.filter((p) => before[p] === 'z').map((p) => after[p]), ['a', 'm', 'a', 'm'], 'z\'s pieces 2, 5, 8, 11 go to [a, m][floor(p / 3) mod 2]');
  assert(!after.includes('z'));
  // when a skips z too, it makes the same choice for every piece: z's pieces are fetched once, not twice
  nodes[0].swarm._markBad('z');
  assert.deepEqual(pieces.map((p) => fetcher(0, p)), after);
  net.closeAll();
});

test('one sharer, three streamers: the sharer sends about one copy; everybody gets exact bytes', async () => {
  const net = new Net();
  const data = makeData(8 * P + 777);
  const sharer = net.node('sharer');
  const names = ['bob', 'carol', 'dave'];
  const nodes = names.map((id) => net.node(id));
  net.connect('sharer', ...names);
  sharer.swarm.openLocal(new Blob([data]));
  const files = nodes.map((n) => peerFile(n.swarm, data, { retries: 2 }));
  files.forEach((f) => f.swarm.activate());
  await sleep(40);
  const all = await Promise.all(files.map((f) => read(f, 0, data.length)));
  all.forEach((r) => assert(r.equals(data)));
  const served = sharer.swarm.stats.served;
  assert(served <= data.length * 1.4, `the sharer sent ${served} bytes for a film of ${data.length}`);
  assert(nodes.reduce((n, x) => n + x.swarm.stats.peers, 0) >= 3 * data.length, 'every streamer received the whole film');
  // streamers asked each other for some pieces (relaying), and the relays only ever asked the sharer
  const wantsToStreamers = nodes.flatMap((n) => n.mesh.out(T.WANT)).filter((x) => names.includes(x.to));
  assert(wantsToStreamers.length > 0, 'pieces were relayed between streamers');
  net.closeAll();
});

test('a fetcher that is asked for a piece goes to the origin only, never to another streamer', async () => {
  const net = new Net();
  const data = makeData(3 * P);
  const s = net.node('s');
  const b = net.node('b');
  const c = net.node('c');
  net.connect('s', 'b', 'c');
  s.swarm.openLocal(new Blob([data]));
  const fb = peerFile(b.swarm, data);
  fb.swarm.activate();
  const fc = peerFile(c.swarm, data);
  fc.swarm.activate();
  await sleep(40);
  // c asks b for piece 1 (b has nothing): b must fetch it from s, and ask nobody else
  net.film('c', 'b', encodeFrame({ type: T.WANT, req: 7, key: keyId(keyOf(data)), piece: 1 }));
  await sleep(60);
  assert.deepEqual(b.mesh.out(T.WANT).map((x) => [x.to, x.f.piece]), [['s', 1]]);
  assert.deepEqual(c.mesh.out(T.WANT).length, 0);
  assert.equal(b.mesh.out(T.DATA).filter((x) => x.to === 'c').reduce((n, x) => n + x.f.payload.length, 0), P);
  net.closeAll();
});

test('single streamer: the friend is the fetcher and asks the sharer directly', async () => {
  const net = new Net();
  const data = makeData(3 * P);
  const s = net.node('s');
  const b = net.node('b');
  net.connect('s', 'b');
  s.swarm.openLocal(new Blob([data]));
  const fb = peerFile(b.swarm, data);
  fb.swarm.activate();
  await sleep(30);
  assert((await read(fb, 0, data.length)).equals(data));
  assert.deepEqual(b.mesh.out(T.WANT).map((x) => x.to), ['s', 's', 's']);
  assert.equal(s.swarm.stats.served, data.length);
  net.closeAll();
});

test('the fetcher dies: re-plan without it, the next fetcher gets the piece from the origin once', async () => {
  const net = new Net();
  const data = makeData(4 * P);
  const s = net.node('s');
  const b = net.node('b');
  const c = net.node('c');
  net.connect('s', 'b', 'c');
  s.swarm.openLocal(new Blob([data]));
  const fb = peerFile(b.swarm, data);
  const fc = peerFile(c.swarm, data);
  fb.swarm.activate();
  fc.swarm.activate();
  await sleep(40);
  net.silent.add('b'); // b freezes
  const t0 = Date.now();
  // streamers [b, c]: piece 0 is b's. c waits for b, then plans again: c is the fetcher and asks the sharer.
  assert((await read(fc, 0, P)).equals(data.subarray(0, P)));
  assert(Date.now() - t0 < 1500);
  assert.deepEqual(c.mesh.out(T.WANT).map((x) => x.to), ['b', 's']);
  assert.equal(c.swarm.stats.fallbacks, 1);
  // the sharer lost nothing by it: each piece was sent once
  assert.equal(s.swarm.stats.served, P);
  net.closeAll();
});

test('a fetcher that cannot get the piece from the sharer right now says busy: the asker goes to the sharer itself and keeps the fetcher', async () => {
  const net = new Net();
  const data = makeData(4 * P);
  const s = net.node('s');
  const b = net.node('b');
  const c = net.node('c');
  net.connect('s', 'b', 'c');
  s.swarm.openLocal(new Blob([data]));
  const fb = peerFile(b.swarm, data);
  const fc = peerFile(c.swarm, data);
  fb.swarm.activate();
  fc.swarm.activate();
  await sleep(40);
  // b gave up on the sharer for a while: it failed b soleTries times in a row (after a single failure b would still
  // ask it, as the only copy)
  for (let i = 0; i < b.swarm.soleTries; i++) b.swarm._markBad('s');
  // streamers [b, c]: piece 0 is b's. b cannot fetch it now, so it answers busy, and c fetches it from the sharer.
  assert((await read(fc, 0, P)).equals(data.subarray(0, P)));
  assert.deepEqual(c.mesh.out(T.WANT).map((x) => x.to), ['b', 's']);
  assert.deepEqual(b.mesh.out(T.DENY).map((x) => x.f.flags), [DENIED.BUSY]);
  assert.equal(c.swarm.stats.skipped, 0, 'c does not skip b for it');
  assert.deepEqual(c.swarm._plan(c.swarm.film, 2).peers, ['b'], 'b still fetches its pieces for c');
  net.closeAll();
});

test('Drive film with a local holder: the holder is the origin; the server only when the holder fails', async () => {
  const net = new Net();
  const data = makeData(3 * P);
  const server = makeServer(data);
  const h = net.node('h');
  const a = net.node('a');
  net.connect('h', 'a');
  h.swarm.openLocal(new Blob([data]));
  const fa = driveFile(a.swarm, data, server);
  fa.swarm.activate();
  await sleep(40);
  assert((await read(fa, 0, P)).equals(data.subarray(0, P)));
  assert.equal(server.calls.length, 0, 'the holder was the origin');
  assert.equal(a.mesh.out(T.WANT)[0].to, 'h');
  net.silent.add('h');
  assert((await read(fa, P, 2 * P)).equals(data.subarray(P, 2 * P)));
  assert.deepEqual(server.calls.map((c) => c.start), [P], 'then the server');
  assert.equal(a.swarm.stats.fallbacks, 1);
  net.closeAll();
});

test('the sharer leaves: what streamers cached keeps flowing, the rest fails with the usual message', async () => {
  const net = new Net();
  const data = makeData(4 * P);
  const s = net.node('s');
  const b = net.node('b');
  const c = net.node('c');
  net.connect('s', 'b', 'c');
  s.swarm.openLocal(new Blob([data]));
  const fb = peerFile(b.swarm, data);
  const fc = peerFile(c.swarm, data);
  fb.swarm.activate();
  fc.swarm.activate();
  await sleep(40);
  await read(fb, 0, 2 * P); // b has pieces 0 and 1
  await sleep(40); // ... and has told c
  for (const n of [b, c]) n.mesh.dispatchEvent(new CustomEvent('peer-removed', { detail: { peer: { id: 's' } } }));
  b.mesh.peers.delete('s');
  c.mesh.peers.delete('s');
  assert((await read(fc, 0, 2 * P)).equals(data.subarray(0, 2 * P)), 'c gets the cached pieces from b');
  await assert.rejects(read(fc, 3 * P, 4 * P), /Could not get this part|Nobody is sharing/);
  net.closeAll();
});

// ---- embedded subtitle cues between viewers ----------------------------------------------------------------------------
const CUES = [{ start: 1, end: 4, text: 'Hello' }, { start: 20, end: 25, text: 'Twenty seconds', top: true }];

test('film-have: the list of extracted subtitle tracks is validated', () => {
  const have = (subs) => parseHave({ key: 's:123', local: true, ranges: [[0, 1]], via: 'file', subs });
  assert.deepEqual(have(['e1', 'e12']).subs, ['e1', 'e12']);
  assert.deepEqual(have(['e1', 'x', 5, '../../a', 'e', 'e1234567']).subs, ['e1'], 'only track ids, nothing else');
  assert.deepEqual(have(undefined).subs, []);
  assert.equal(have(new Array(200).fill('e1')).subs.length, 64);
});

test('sanitizeCues: bounds and shape', () => {
  assert.deepEqual(sanitizeCues(CUES), CUES);
  assert.deepEqual(sanitizeCues([{ start: 1, end: 2, text: 'x', top: 'yes', extra: 1 }]), [{ start: 1, end: 2, text: 'x' }], 'only known fields, top only when true');
  for (const bad of [null, 'x', {}, [null], [{ start: 1, end: 1, text: 'x' }], [{ start: -1, end: 1, text: 'x' }], [{ start: 1, end: 2, text: 5 }], [{ start: NaN, end: 2, text: 'x' }], [{ start: 1, end: Infinity, text: 'x' }], [{ start: 1, end: 2e7, text: 'x' }], [{ start: 1, end: 2, text: 'x'.repeat(5000) }], new Array(MAX_CUES + 1).fill({ start: 1, end: 2, text: 'x' })]) {
    assert.equal(sanitizeCues(bad), null, JSON.stringify(bad)?.slice(0, 50));
  }
  const big = Array.from({ length: 3000 }, (_, i) => ({ start: i, end: i + 1, text: 'y'.repeat(3000) })); // 9 MB of text
  assert.equal(sanitizeCues(big), null, 'total text is capped');
});

/** Two viewers of the same Drive film; `with` has the extracted tracks. */
async function cueSetup({ lists = ['e3'], cueTimeoutMs = 80 } = {}) {
  const net = new Net();
  const data = makeData(2 * P);
  const server = makeServer(data);
  const a = net.node('a', { cueTimeoutMs });
  const b = net.node('b', { cueTimeoutMs });
  net.connect('a', 'b');
  const fa = driveFile(a.swarm, data, server);
  const fb = driveFile(b.swarm, data, server);
  fa.swarm.activate();
  fb.swarm.activate();
  b.swarm.setSubSource({ list: () => lists, get: () => CUES, accepts: (t) => /^e\d+$/.test(t) });
  a.swarm.setSubSource({ list: () => [], get: () => null, accepts: (t) => t === 'e3' });
  await sleep(40);
  return { net, a, b };
}

test('cues: a viewer asks the one that advertises the track and gets validated cues', async () => {
  const { net, a, b } = await cueSetup();
  assert.deepEqual(a.swarm.have.get('b').subs, ['e3']);
  assert.equal(a.swarm.hasCueHolder('e3'), true);
  assert.equal(a.swarm.hasCueHolder('e4'), false);
  assert.equal(await a.swarm.fetchCues('e4'), null, 'nobody has it: no request is sent');
  const got = await a.swarm.fetchCues('e3');
  assert.deepEqual(got, CUES);
  assert.equal(b.mesh.framesOut.length, 0, 'cues travel on the JSON channel, not the film channel');
  net.closeAll();
});

test('cues: unsolicited, wrong-sender, wrong-film or oversized answers are ignored; the next peer is asked after a timeout', async () => {
  const { net, a, b } = await cueSetup();
  const deliver = (from, msg) => a.mesh.dispatchEvent(new CustomEvent('message', { detail: { peer: { id: from }, msg } }));
  const key = a.swarm.film.key;
  deliver('b', { type: 'sub-cues', key, track: 'e3', cues: CUES }); // nobody asked
  assert.equal(a.swarm.cueReqs.size, 0);
  net.silent.add('b');
  b.swarm.subSrc = null; // b will not answer
  const p = a.swarm.fetchCues('e3');
  await sleep(10);
  deliver('c', { type: 'sub-cues', key, track: 'e3', cues: CUES }); // not the peer asked
  deliver('b', { type: 'sub-cues', key: 'd:OTHERFILE001', track: 'e3', cues: CUES }); // another film
  deliver('b', { type: 'sub-cues', key, track: 'e3', cues: new Array(MAX_CUES + 1).fill({ start: 1, end: 2, text: 'x' }) }); // too many
  deliver('b', { type: 'sub-cues', key, track: 'e3', cues: [{ start: 5, end: 1, text: 'x' }] }); // nonsense
  assert.equal(await p, null, 'nothing valid arrived: no cues, after the timeout');
  assert(a.swarm.stats.dropped >= 2);
  net.closeAll();
});

test('cues: asks local holders first, then moves on when one does not answer', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const a = net.node('a', { cueTimeoutMs: 80 });
  const l = net.node('z-local', { cueTimeoutMs: 80 });
  const s = net.node('b-streamer', { cueTimeoutMs: 80 });
  net.connect('a', 'z-local', 'b-streamer');
  l.swarm.openLocal(new Blob([data]));
  const fa = peerFile(a.swarm, data);
  fa.swarm.activate();
  const fs_ = peerFile(s.swarm, data);
  fs_.swarm.activate();
  const src = { list: () => ['e3'], get: () => CUES, accepts: () => true };
  l.swarm.setSubSource(src);
  s.swarm.setSubSource(src);
  a.swarm.setSubSource({ list: () => [], get: () => null, accepts: () => true });
  await sleep(40);
  const asked = [];
  for (const n of [l, s]) n.mesh.addEventListener('message', (e) => { if (e.detail.msg.type === 'sub-cues-req') asked.push(n.id); });
  assert.deepEqual(await a.swarm.fetchCues('e3'), CUES);
  assert.deepEqual(asked, ['z-local'], 'the local holder was asked first (and alone)');
  l.swarm.subSrc = null; // it stops answering (but still advertises)
  asked.length = 0;
  assert.deepEqual(await a.swarm.fetchCues('e3'), CUES);
  assert.deepEqual(asked, ['z-local', 'b-streamer'], 'then the next one');
  // sharing off: the local holder neither advertises nor answers
  l.swarm.subSrc = src;
  l.swarm.setShare(false);
  await sleep(30);
  assert.equal(a.swarm.have.has('z-local'), false);
  net.closeAll();
});

// ---- a silent or departed peer must cost one timeout, not one per queued piece --------------------------------------------
test('a silent fetcher costs one timeout in all: pieces queued behind its slots do not ask it again', async () => {
  const net = new Net();
  const data = makeData(8 * P);
  const server = makeServer(data);
  const a = net.node('alice', { firstByteMs: 80 }); // a relay gets twice that
  const b = net.node('bob', { firstByteMs: 80 });
  net.connect('alice', 'bob');
  const fa = driveFile(a.swarm, data, server);
  const fb = driveFile(b.swarm, data, server);
  fa.swarm.activate();
  fb.swarm.activate();
  await sleep(30);
  net.silent.add('bob'); // frozen: its odd pieces (streamers [alice, bob]) never come
  const t0 = Date.now();
  assert((await read(fa, 0, 8 * P)).equals(data), 'the whole film arrives');
  const took = Date.now() - t0;
  assert.equal(a.mesh.out(T.WANT).length, 2, 'bob was asked for two pieces (his two slots) and then left alone');
  assert(took < 330, `one timeout (160 ms) plus the reads, not one per queued piece: ${took} ms`);
  net.closeAll();
});

test('a friend that sends my pieces one after another is not skipped because the second waited behind the first', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const me = net.node('me', { minRate: 1024 * 1024 }); // first byte within 60 ms, a piece within 60 + 250 ms
  // the holder is driven by hand: it answers both wants on one ordered channel, a frame every 30 ms
  const wants = [];
  const holder = new EventTarget();
  holder.addEventListener('film', (e) => { const f = decodeFrame(e.detail.data); if (f?.type === T.WANT) wants.push(f); });
  net.nodes.set('h', { mesh: holder, swarm: { destroy() {} } });
  me.mesh.peers.set('h', { id: 'h', filmOpen: true });
  const rf = peerFile(me.swarm, data);
  rf.swarm.activate();
  me.swarm.have.set('h', { key: keyOf(data), local: true, ranges: [[0, 1]], via: 'file' });
  const reading = read(rf, 0, 2 * P);
  while (wants.length < 2) await sleep(5);
  for (const w of [...wants].sort((x, y) => x.piece - y.piece)) {
    for (let off = 0; off < P; off += MAX_PAYLOAD) {
      await sleep(30);
      const payload = data.subarray(w.piece * P + off, w.piece * P + Math.min(P, off + MAX_PAYLOAD));
      net.film('h', 'me', encodeFrame({ type: T.DATA, req: w.req, key: w.key, piece: w.piece, offset: off, payload }));
    }
  }
  assert((await reading).equals(data), 'both pieces arrived from the holder');
  assert.equal(me.swarm.stats.skipped, 0, 'the holder was not skipped: piece 1 started more than 60 ms after its want, but right after piece 0');
  assert.equal(me.mesh.out(T.CANCEL).length, 0);
  assert.equal(me.mesh.out(T.WANT).length, 2);
  net.closeAll();
});

test('the only holder of a film without a server is still asked after it was too slow once', async () => {
  const net = new Net();
  const data = makeData(4 * P);
  const me = net.node('me');
  const h = net.node('h');
  net.connect('me', 'h');
  h.swarm.openLocal(new Blob([data]));
  await sleep(20);
  // the sharer's first piece is slow: its want is lost, so it times out (a slow uplink, a busy machine)
  const orig = net.film.bind(net);
  let lost = 0;
  net.film = (from, to, buf) => {
    if (from === 'me' && decodeFrame(buf)?.type === T.WANT && lost++ === 0) return;
    orig(from, to, buf);
  };
  const rf = peerFile(me.swarm, data, { retries: 1, backoff: 1 });
  rf.swarm.activate();
  assert((await read(rf, 0, 4 * P)).equals(data), 'the whole film arrives (the timed-out piece on RemoteFile\'s retry)');
  assert.equal(me.swarm.stats.skipped, 1, 'one timeout');
  assert(me.swarm.bad.get('h') > me.swarm.now(), 'h is still marked bad ...');
  assert.equal(me.mesh.out(T.WANT).filter((x) => x.to === 'h').length, 5, '... but asked again: it is the only copy');
  net.closeAll();
});

test('a frozen only holder: the message comes after about two timeouts, not one per queued piece', async () => {
  const net = new Net();
  const data = makeData(8 * P);
  const me = net.node('me', { firstByteMs: 80 });
  const h = net.node('h');
  net.connect('me', 'h');
  h.swarm.openLocal(new Blob([data]));
  await sleep(20);
  net.silent.add('h'); // connected, but never answers
  const rf = peerFile(me.swarm, data, { retries: 3, backoff: 1 });
  rf.swarm.activate();
  const t0 = Date.now();
  await assert.rejects(read(rf, 0, 8 * P), /Could not get this part/);
  const took = Date.now() - t0;
  // RemoteFile retries the read; every attempt asks the holder again until it has failed soleTries times in a row
  // The lower bound allows some slack: Node timers can fire about 1 ms early relative to Date.now(),
  // and the two timeouts add up (159 ms was seen in CI). 150 still rules out a single timeout (80 ms).
  assert(took >= 150 && took < 400, `two timeouts (2 x 80 ms) in all: ${took} ms`);
  const wants = me.mesh.out(T.WANT).length;
  assert(wants <= 2 * me.swarm.maxWantsPerPeer, `at most two rounds of wants (its slots): ${wants}`);
  assert(me.swarm.fails.get('h') >= me.swarm.soleTries);
  const t1 = Date.now();
  await assert.rejects(read(rf, 0, P), /Could not get this part/);
  assert(Date.now() - t1 < 40, 'the next read fails at once');
  assert.equal(me.mesh.out(T.WANT).length, wants, 'without asking it again');
  net.closeAll();
});

test('the only holder denied as unavailable (it stopped sharing): not asked again as the last resort', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const me = net.node('me');
  const h = net.node('h');
  net.connect('me', 'h');
  h.swarm.openLocal(new Blob([data]));
  await sleep(20);
  h.swarm.share = false; // its advertisement has not reached us yet
  const rf = peerFile(me.swarm, data);
  rf.swarm.activate();
  await assert.rejects(read(rf, 0, P), /Could not get this part/);
  await assert.rejects(read(rf, P, 2 * P), /Could not get this part/);
  assert.equal(me.mesh.out(T.WANT).length, 1, 'asked once');
  net.closeAll();
});

test('a peer that leaves while pieces are queued for it frees them at once', async () => {
  const net = new Net();
  const data = makeData(8 * P);
  const server = makeServer(data);
  const a = net.node('alice', { firstByteMs: 5000 });
  const b = net.node('bob');
  net.connect('alice', 'bob');
  const fa = driveFile(a.swarm, data, server);
  const fb = driveFile(b.swarm, data, server);
  fa.swarm.activate();
  fb.swarm.activate();
  await sleep(30);
  net.silent.add('bob');
  const pending = read(fa, 0, 8 * P);
  await sleep(40);
  a.mesh.peers.delete('bob');
  a.mesh.dispatchEvent(new CustomEvent('peer-removed', { detail: { peer: { id: 'bob' } } }));
  const t0 = Date.now();
  assert((await pending).equals(data));
  assert(Date.now() - t0 < 500, 'no waiting for the long timeouts');
  net.closeAll();
});

// ---- content fingerprints -------------------------------------------------------------------------------------
test('fingerprint: SHA-256 over the size and the first, middle and last 64 KiB; the same bytes give the same value anywhere', async () => {
  const data = makeData(3 * P + 17);
  const fp = await computeFingerprint(data.length, async (a, b) => new Uint8Array(data.subarray(a, b)));
  assert.match(fp, FP_RE);
  assert.equal(fp, fpSync(data), 'matches an independent implementation');
  assert.equal(await computeFingerprint(data.length, async (a, b) => new Uint8Array(Buffer.from(data).subarray(a, b))), fp, 'a copy of the file');
  // a changed byte in each sampled region changes it ...
  for (const at of [0, 65535, data.length >> 1, data.length - 1, data.length - 65536]) {
    const other = Buffer.from(data);
    other[at] ^= 1;
    assert.notEqual(fpSync(other), fp, `byte ${at}`);
  }
  // ... and so does the size (same samples, longer file)
  assert.notEqual(fpSync(Buffer.concat([data, Buffer.from([1])])), fp);
  // what lies between the samples is not looked at (the documented limit of a sampled fingerprint)
  const between = Buffer.from(data);
  between[100 * 1024] ^= 1;
  assert.equal(fpSync(between), fp);
});

test('fingerprint: small files, empty files, and short reads', async () => {
  assert.deepEqual(fingerprintRanges(0), []);
  assert.deepEqual(fingerprintRanges(10), [[0, 10]]);
  assert.deepEqual(fingerprintRanges(100 * 1024), [[0, 100 * 1024]], 'overlapping samples merge');
  assert.deepEqual(fingerprintRanges(10 * 1024 * 1024), [[0, 65536], [5 * 1024 * 1024 - 32768, 5 * 1024 * 1024 + 32768], [10 * 1024 * 1024 - 65536, 10 * 1024 * 1024]]);
  const tiny = makeData(10);
  assert.equal(await computeFingerprint(10, async (a, b) => new Uint8Array(tiny.subarray(a, b))), fpSync(tiny));
  assert.equal(await computeFingerprint(0, async () => new Uint8Array(0)), null);
  await assert.rejects(computeFingerprint(1000, async () => new Uint8Array(5)), /fingerprint/);
});

test('keys: the size key carries the fingerprint; a movie names itself with it', () => {
  const fp = 'ab'.repeat(16);
  assert.equal(sizeKey(5, fp), `s:5:${fp}`);
  assert.equal(sizeKey(5, ''), 's:5');
  assert.equal(filmKey({ size: 5, fp }), `s:5:${fp}`);
  assert.equal(filmKey({ drive: { id: 'ABC' }, size: 5, fp }), 'd:ABC:5');
  assert.deepEqual(movieKeys({ size: 5, fp, drive: { id: 'ABCDEFGHIJ' } }), ['d:ABCDEFGHIJ:5', `s:5:${fp}`]);
  assert.deepEqual(movieKeys({ size: 5, fp: 'not a fingerprint' }), ['s:5']);
  assert.equal(parseHave({ key: `s:5:${fp}`, local: true, ranges: [[0, 1]] }).key, `s:5:${fp}`);
  for (const bad of [`s:5:${fp.toUpperCase()}`, 's:5:abc', `s:5:${fp}00`, `s:5:${fp}:1`]) assert.equal(parseHave({ key: bad, local: true, ranges: [] }), null, bad);
});

test('a local file is advertised with its fingerprint, and only once it is known', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const a = net.node('a');
  const b = net.node('b');
  net.connect('a', 'b');
  const film = a.swarm.openLocal(new Blob([data]));
  assert.equal(film.fp, null);
  assert.equal(a.swarm._haveMessage().key, null, 'nothing is advertised while the fingerprint is computed');
  assert.equal(await film.ready, fpSync(data));
  assert.equal(film.key, keyOf(data));
  await sleep(20);
  assert.equal(b.swarm.have.get('a').key, keyOf(data));
  net.closeAll();
});

test('swarm: a copy of the same size but other content is never asked for pieces; the server serves a Drive film', async () => {
  const net = new Net();
  const data = makeData(3 * P);
  const impostor = Buffer.from(data);
  impostor[10] ^= 0xff; // same size, different file
  const server = makeServer(data);
  const h = net.node('h');
  const a = net.node('a');
  net.connect('h', 'a');
  h.swarm.openLocal(new Blob([impostor]));
  const fa = driveFile(a.swarm, data, server);
  fa.swarm.activate();
  await sleep(40);
  assert.equal(a.swarm.have.get('h').local, true, 'it advertises a whole copy of that size');
  assert.deepEqual(a.swarm.holders({ size: data.length, fp: fpSync(data), drive: { id: 'DRIVEFILE_0001' } }), [], 'but it is not a holder of this film');
  const got = await read(fa, 0, 3 * P);
  assert(got.equals(data), 'the bytes are the Drive file\'s, none of the impostor\'s');
  assert.equal(a.mesh.out(T.WANT).length, 0, 'the other copy was not asked');
  assert.equal(h.mesh.out(T.DATA).length, 0);
  assert.equal(server.fpCalls.length, 3, 'the fingerprint was read from the server (once)');
  assert.equal(a.swarm.stats.server, 3 * P);
  net.closeAll();
});

test('swarm: a Drive film is fingerprinted lazily, once, and a copy with the same content then serves it', async () => {
  const net = new Net();
  const data = makeData(3 * P);
  const server = makeServer(data);
  const a = net.node('a');
  const h = net.node('h');
  net.connect('a', 'h');
  const fa = driveFile(a.swarm, data, server);
  fa.swarm.activate();
  await sleep(20);
  assert.equal(server.fpCalls.length, 0, 'nobody has a copy: nothing to compare with, nothing fetched');
  assert.deepEqual([...fa.swarm.keys], [`d:DRIVEFILE_0001:${data.length}`]);
  h.swarm.openLocal(new Blob([data])); // a renamed copy: only the bytes count
  await sleep(40);
  assert.equal(server.fpCalls.length, 3, 'a friend with a file of that size appeared: the film fingerprints itself');
  assert.deepEqual([...fa.swarm.keys].sort(), [`d:DRIVEFILE_0001:${data.length}`, keyOf(data)].sort());
  assert.deepEqual(a.swarm.holders({ size: data.length, drive: { id: 'DRIVEFILE_0001' } }), ['h'], 'found through the open film\'s names');
  assert((await read(fa, 0, P)).equals(data.subarray(0, P)));
  assert.equal(a.mesh.out(T.WANT)[0].to, 'h', 'the copy was the origin');
  assert.equal(server.calls.length, 0);
  await read(fa, P, 2 * P);
  assert.equal(server.fpCalls.length, 3, 'once per film');
  net.closeAll();
});

test('swarm: a film streamed from friends only accepts holders with its fingerprint', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const impostor = Buffer.from(data);
  impostor[data.length - 5] ^= 1;
  const good = net.node('good');
  const bad = net.node('bad');
  const a = net.node('a', { firstByteMs: 200 });
  net.connect('good', 'bad', 'a');
  good.swarm.openLocal(new Blob([data]));
  bad.swarm.openLocal(new Blob([impostor]));
  const rf = peerFile(a.swarm, data, { retries: 0 });
  rf.swarm.activate();
  await sleep(40);
  assert.deepEqual(a.swarm.holders({ size: data.length, fp: fpSync(data) }), ['good']);
  assert((await read(rf, 0, 2 * P)).equals(data));
  assert(a.mesh.out(T.WANT).every((x) => x.to === 'good'), 'the impostor was never asked');
  // and when only the impostor is left, there is nobody to ask (rather than wrong bytes)
  good.swarm.closeFilm();
  await sleep(20);
  const rf2 = peerFile(net.node('c').swarm, data, { retries: 0 });
  net.connect('good', 'bad', 'a', 'c');
  rf2.swarm.activate();
  await sleep(40);
  await assert.rejects(read(rf2, 0, P), /Nobody is sharing|Could not get/);
  assert.equal(net.nodes.get('c').mesh.out(T.WANT).length, 0);
  net.closeAll();
});

test('swarm: a holder serves a want only for its own fingerprint key', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const h = net.node('h');
  const x = net.node('x');
  net.connect('h', 'x');
  const film = h.swarm.openLocal(new Blob([data]));
  await film.ready;
  const asked = [];
  x.mesh.addEventListener('film', (e) => asked.push(decodeFrame(e.detail.data)));
  net.film('x', 'h', encodeFrame({ type: T.WANT, req: 3, key: keyId(`s:${data.length}`), piece: 0 })); // the old size-only key
  net.film('x', 'h', encodeFrame({ type: T.WANT, req: 4, key: keyId(keyOf(data)), piece: 0 }));
  await sleep(60);
  assert.deepEqual(asked.filter((f) => f.type === T.DENY).map((f) => [f.req, f.flags]), [[3, DENIED.UNAVAILABLE]]);
  assert(asked.some((f) => f.type === T.DATA && f.req === 4));
  assert(!asked.some((f) => f.type === T.DATA && f.req === 3));
  net.closeAll();
});

test('a peer that switches to another movie while a piece waits for its slot is not asked for that piece', async () => {
  const net = new Net();
  const data = makeData(4 * P);
  const a = net.node('alice');
  net.node('bob');
  net.connect('alice', 'bob');
  driveFile(a.swarm, data, makeServer(data)).swarm.activate();
  const film = a.swarm.film;
  a.swarm.have.set('bob', { key: film.key, local: false });
  film.wants.set('bob', a.swarm.maxWantsPerPeer); // bob's slots are taken: the next piece waits
  const got = a.swarm._fromPeer(film, 'bob', 0, new AbortController().signal);
  await sleep(5);
  a.swarm.have.set('bob', { key: sizeKey(123456, ''), local: false }); // bob opened another movie meanwhile
  a.swarm._unslot(film, 'bob');
  assert.equal(await got, null);
  assert.equal(a.mesh.out(T.WANT).length, 0, 'no WANT for the other movie\'s piece');
  net.closeAll();
});

test('turning sharing off stops serving my file at once, including pieces already being served', async () => {
  const net = new Net();
  const data = makeData(4 * P);
  const a = net.node('alice');
  net.node('bob');
  net.connect('alice', 'bob');
  const file = new Blob([data]);
  a.swarm.openLocal(file);
  const film = a.swarm.film;
  let release;
  const gate = new Promise((r) => { release = r; });
  const slice = file.slice.bind(file);
  film.local = { size: file.size, slice: (x, y) => ({ arrayBuffer: async () => { await gate; return slice(x, y).arrayBuffer(); } }) };
  const kid = [...film.keyIds][0];
  a.swarm._onWant(film, { id: 'bob' }, { type: T.WANT, req: 7, key: kid, piece: 0 });
  assert.equal(film.jobs.size, 1);
  a.swarm.setShare(false);
  assert.equal(film.jobs.size, 0, 'the job is cancelled');
  release();
  await sleep(10);
  assert.equal(a.mesh.out(T.DATA).length, 0, 'nothing of the file is sent');
  const deny = a.mesh.out(T.DENY);
  assert.equal(deny.length, 1, 'bob is told at once');
  assert.equal(deny[0].f.flags, DENIED.UNAVAILABLE);
  assert.equal(deny[0].f.req, 7);
  net.closeAll();
});

// ---- a friend that does not read, cancels, or is always busy ------------------------------------------------------

/** alice shares a local file; bob is connected and does not read his film channel. */
async function stuckSetup(opts = {}) {
  const net = new Net();
  const data = makeData(12 * P);
  const a = net.node('alice', opts);
  net.node('bob');
  net.connect('alice', 'bob');
  a.swarm.openLocal(new Blob([data]));
  await sleep(30);
  a.mesh.stuck = new Set(['bob']);
  const film = a.swarm.film;
  const kid = [...film.keyIds][0];
  const want = (req, piece) => net.film('bob', 'alice', encodeFrame({ type: T.WANT, req, key: kid, piece }));
  const cancel = (req, piece) => net.film('bob', 'alice', encodeFrame({ type: T.CANCEL, req, key: kid, piece }));
  return { net, a, film, want, cancel, data };
}

test('a friend that stops reading: served pieces count until they leave the queue, so the queue stays bounded', async () => {
  const { net, a, film, want } = await stuckSetup();
  for (let req = 1; req <= 10; req++) want(req, req - 1);
  await until(() => a.mesh.out(T.DENY).length >= 7);
  assert.equal(film.jobs.size, a.swarm.maxPerPeer, 'the queued pieces are still jobs');
  const perPiece = P + Math.ceil(P / MAX_PAYLOAD) * HEADER; // a piece and its frame headers
  assert.equal(a.mesh.filmBacklog('bob'), a.swarm.maxPerPeer * perPiece, 'at most maxPerPeer pieces wait for bob');
  assert.deepEqual([...new Set(a.mesh.out(T.DENY).map((x) => x.f.flags))], [DENIED.BUSY]);
  assert.equal(a.swarm.stats.served, 0, 'nothing was delivered yet');
  // bob reads again: the jobs end, and new wants are served
  a.mesh.release('bob');
  await until(() => film.jobs.size === 0);
  assert.equal(film.jobs.size, 0);
  assert.equal(a.swarm.stats.served, a.swarm.maxPerPeer * P);
  want(20, 5);
  await until(() => a.swarm.stats.served === (a.swarm.maxPerPeer + 1) * P);
  assert.equal(a.swarm.stats.served, (a.swarm.maxPerPeer + 1) * P);
  net.closeAll();
});

test('friends that stop reading hold only their own slots: the shared serving slots stay free for the others', async () => {
  const net = new Net();
  const data = makeData(12 * P);
  const a = net.node('alice', { maxServing: 3, maxPerPeer: 2 });
  for (const id of ['bob', 'dan', 'carol']) net.node(id);
  net.connect('alice', 'bob', 'dan', 'carol');
  a.swarm.openLocal(new Blob([data]));
  await sleep(30);
  a.mesh.stuck = new Set(['bob', 'dan']);
  const film = a.swarm.film;
  const kid = [...film.keyIds][0];
  const want = (from, req, piece) => net.film(from, 'alice', encodeFrame({ type: T.WANT, req, key: kid, piece }));
  want('bob', 1, 0);
  want('bob', 2, 1);
  want('dan', 3, 2);
  want('dan', 4, 3);
  await until(() => [...film.jobs.values()].filter((j) => j.queued).length === 4);
  assert.equal(film.jobs.size, 4, 'four pieces wait in the queues of two friends that do not read');
  want('carol', 5, 4);
  await until(() => a.swarm.stats.served === P);
  assert.equal(a.swarm.stats.served, P, 'carol is served although maxServing pieces wait for others');
  assert.equal(a.mesh.out(T.DENY).length, 0);
  net.closeAll();
});

test('a friend whose film backlog is too large gets busy, even with free job slots', async () => {
  const { net, a, want } = await stuckSetup();
  a.mesh.extraBacklog = a.swarm.maxBacklog; // e.g. what the channel itself still buffers
  want(1, 0);
  await until(() => a.mesh.out(T.DENY).length === 1);
  assert.equal(a.mesh.out(T.DENY)[0].f.flags, DENIED.BUSY);
  assert.equal(a.mesh.out(T.DATA).length, 0);
  net.closeAll();
});

test('CANCEL of a piece already queued takes its frames back; a CANCEL without a job still drops its frames', async () => {
  const { net, a, film, want, cancel } = await stuckSetup();
  want(1, 0);
  await until(() => film.jobs.size === 1 && a.mesh.held.length > 0);
  assert(a.mesh.held.length > 0, 'piece 0 is queued');
  cancel(1, 0);
  await until(() => film.jobs.size === 0);
  assert.equal(film.jobs.size, 0);
  assert.equal(a.mesh.held.length, 0, 'its frames were taken back');
  cancel(9, 3); // no such job (it ended): whatever is queued under its tag goes anyway
  await until(() => a.mesh.dropped.some(([, t]) => t === 'j9'));
  assert.deepEqual(a.mesh.dropped.at(-1), ['bob', 'j9']);
  net.closeAll();
});

test('turning sharing off takes back the pieces already queued for friends, and tells them', async () => {
  const { net, a, film, want } = await stuckSetup();
  want(1, 0);
  want(2, 1);
  await until(() => film.jobs.size === 2 && a.mesh.held.length >= 2 * (P / MAX_PAYLOAD));
  a.swarm.setShare(false);
  assert.equal(film.jobs.size, 0);
  assert.equal(a.mesh.held.length, 0, 'nothing of the file is left to send');
  assert.deepEqual(a.mesh.out(T.DENY).map((x) => [x.f.req, x.f.flags]), [[1, DENIED.UNAVAILABLE], [2, DENIED.UNAVAILABLE]]);
  net.closeAll();
});

test('a piece that does not fit in the queue is taken back and answered busy, not left cut short', async () => {
  const { net, a, film, want } = await stuckSetup();
  a.mesh.failSends = 3; // the third frame of the piece does not fit
  want(1, 0);
  await until(() => a.mesh.out(T.DENY).length === 1);
  assert.equal(a.mesh.out(T.DENY)[0].f.flags, DENIED.BUSY);
  assert.deepEqual(a.mesh.dropped.at(-1), ['bob', 'j1']);
  assert.equal(a.mesh.held.length, 0);
  assert.equal(film.jobs.size, 0);
  net.closeAll();
});

test('a friend that claims every piece and always answers busy: the next choice is asked, then it is skipped', async () => {
  const net = new Net();
  const data = makeData(8 * P);
  const server = makeServer(data);
  const c = net.node('c');
  const m = net.node('m'); // the liar
  const s = net.node('s'); // an honest streamer
  net.connect('c', 'm', 's');
  const fc = driveFile(c.swarm, data, server);
  fc.swarm.activate();
  driveFile(s.swarm, data, server).swarm.activate();
  await sleep(30);
  const film = c.swarm.film;
  // m claims to have every piece cached; it answers every want with BUSY
  c.swarm.have.set('m', { key: film.key, local: false, ranges: [[0, 1000]], via: 'drive', subs: [] });
  m.swarm.destroy();
  m.mesh.addEventListener('film', (e) => {
    const f = decodeFrame(e.detail.data);
    if (f.type === T.WANT) net.film('m', 'c', encodeFrame({ type: T.DENY, req: f.req, key: f.key, piece: f.piece, flags: DENIED.BUSY }));
  });
  // A piece whose assigned fetcher is s ([c, m, s]: p mod 3 === 2): after m's busy, c asks s instead of the server.
  assert((await read(fc, 2 * P, 3 * P)).equals(data.subarray(2 * P, 3 * P)));
  assert.deepEqual(c.mesh.out(T.WANT).map((x) => x.to), ['m', 's']);
  // m keeps answering busy: after busyLimit answers in a row it is skipped for a while
  for (let p = 3; p < 3 + c.swarm.busyLimit; p++) await read(fc, p * P, (p + 1) * P);
  assert.equal(c.swarm.bad.get('m') > c.swarm.now(), true, 'm is skipped');
  const before = c.mesh.out(T.WANT).filter((x) => x.to === 'm').length;
  await read(fc, 7 * P, 8 * P);
  assert.equal(c.mesh.out(T.WANT).filter((x) => x.to === 'm').length, before, 'and not asked any more');
  net.closeAll();
});

test('a read whose signal is already aborted starts no work (no want is sent)', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const a = net.node('a');
  net.node('h');
  net.connect('a', 'h');
  net.nodes.get('h').swarm.openLocal(new Blob([data]));
  const rf = peerFile(a.swarm, data);
  rf.swarm.activate();
  await sleep(40);
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(rf.request(0, P - 1, ctrl.signal, {}), { name: 'AbortError' });
  await sleep(20);
  assert.equal(a.mesh.out(T.WANT).length, 0);
  assert.equal(a.swarm.film.inflight.size, 0);
  net.closeAll();
});

test('cues: a friend gets the same track at most once per cueReqMs (no amplification)', async () => {
  const { net, a, b } = await cueSetup();
  let sent = 0;
  const realSend = b.mesh.send.bind(b.mesh);
  b.mesh.send = (id, msg) => {
    if (msg.type === 'sub-cues') sent++;
    return realSend(id, msg);
  };
  const key = b.swarm.film.key;
  for (let i = 0; i < 20; i++) b.mesh.dispatchEvent(new CustomEvent('message', { detail: { peer: { id: 'a' }, msg: { type: 'sub-cues-req', key, track: 'e3' } } }));
  assert.equal(sent, 1);
  const realNow = b.swarm.now;
  b.swarm.now = () => realNow.call(b.swarm) + b.swarm.cueReqMs;
  b.mesh.dispatchEvent(new CustomEvent('message', { detail: { peer: { id: 'a' }, msg: { type: 'sub-cues-req', key, track: 'e3' } } }));
  assert.equal(sent, 2, 'answered again once the time passed');
  net.closeAll();
});

test('cues: pending requests end when the film closes or the friend leaves, not after the timeout', async () => {
  const { net, a, b } = await cueSetup({ cueTimeoutMs: 60_000 });
  net.silent.add('b');
  b.swarm.subSrc = null; // b will not answer
  let p = a.swarm.fetchCues('e3');
  await sleep(10);
  assert.equal(a.swarm.cueReqs.size, 1);
  a.mesh.dispatchEvent(new CustomEvent('peer-removed', { detail: { peer: { id: 'b' } } }));
  assert.equal(await p, null);
  assert.equal(a.swarm.cueReqs.size, 0);
  // again, and close the film this time
  const { net: net2, a: a2 } = await cueSetup({ cueTimeoutMs: 60_000 });
  net2.nodes.get('b').swarm.subSrc = null;
  p = a2.swarm.fetchCues('e3');
  await sleep(10);
  a2.swarm.closeFilm();
  assert.equal(await p, null);
  assert.equal(a2.swarm.cueReqs.size, 0);
  assert.equal(a2.swarm.cueFetches.size, 0);
  net.closeAll();
  net2.closeAll();
});

test('a server piece whose Content-Range is not the range asked for is refused, not stored', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const a = net.node('a');
  let cancelled = 0;
  const shifted = async (start, end) => {
    const body = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(data.subarray(start, end + 1))); c.close(); }, cancel() { cancelled++; } });
    return new Response(body, { status: 206, headers: { 'Content-Range': `bytes ${start + 1}-${end + 1}/${data.length}` } });
  };
  const rf = driveFile(a.swarm, data, shifted);
  rf.swarm.activate();
  await assert.rejects(read(rf, 0, P), /another part/);
  assert.equal(a.swarm.film.store.peek(0, P), null, 'nothing stored');
  assert(cancelled >= 1, 'the body was not downloaded');
  // the total of another file
  const other = async (start, end) => new Response(data.subarray(start, end + 1), { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${data.length + 5}` } });
  const rf2 = driveFile(net.node('b').swarm, data, other);
  rf2.swarm.activate();
  await assert.rejects(read(rf2, 0, P), /another part/);
  // the right one, also with an unknown total
  const ok = async (start, end) => new Response(data.subarray(start, end + 1), { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/*` } });
  const rf3 = driveFile(net.node('c').swarm, data, ok);
  rf3.swarm.activate();
  assert((await read(rf3, 0, P)).equals(data.subarray(0, P)));
  net.closeAll();
});

test('a friend that denies one piece as unavailable gives up its other unanswered wants at once', async () => {
  const net = new Net();
  const data = makeData(2 * P);
  const me = net.node('me', { firstByteMs: 5000 }); // the other want would otherwise wait 5 s for its first byte
  const wants = [];
  const holder = new EventTarget();
  holder.addEventListener('film', (e) => {
    const f = decodeFrame(e.detail.data);
    if (f?.type === T.WANT) wants.push(f);
  });
  net.nodes.set('h', { mesh: holder, swarm: { destroy() {} } });
  me.mesh.peers.set('h', { id: 'h', filmOpen: true });
  const rf = peerFile(me.swarm, data);
  rf.swarm.activate();
  me.swarm.have.set('h', { key: keyOf(data), local: true, ranges: [[0, 1]], via: 'file' });
  const t0 = Date.now();
  const reading = read(rf, 0, 2 * P);
  while (wants.length < 2) await sleep(5);
  const w0 = wants.find((w) => w.piece === 0);
  net.film('h', 'me', encodeFrame({ type: T.DENY, req: w0.req, key: w0.key, piece: 0, flags: DENIED.UNAVAILABLE }));
  await assert.rejects(reading, /Could not get this part/, 'the only holder stopped sharing');
  assert(Date.now() - t0 < 1000, `failed at once, not after the other want's timeout: ${Date.now() - t0} ms`);
  assert.ok(me.mesh.out(T.CANCEL).some((x) => x.to === 'h' && x.f.piece === 1), 'the want for piece 1 was cancelled too');
  net.closeAll();
});

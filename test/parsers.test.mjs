// Unit tests for the browser-side subtitle parsers and fMP4 writer (pure functions).
import { test } from 'node:test';
import assert from 'node:assert';
import { parseSrt, parseVtt, parseAss, normalizeEmbeddedCue, activeCues, cueToVtt, closeGaps, NativeCaptions, decodeSubtitleBytes, renderMarkup } from '../public/assets/js/player/subtitles.js';
import { fragment, initSegment } from '../public/assets/js/player/fmp4.js';
import { avcCodecString, aacCodecString, makeAsc, mp4TrackFromMatroska, dOpsFromOpusHead } from '../public/assets/js/player/codecs.js';

test('SRT', () => {
  const cues = parseSrt('1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Hi</i> <font color="red">there</font>\r\n\r\n2\n00:01:00,000 --> 00:01:01,000\nA &amp; B\n');
  assert.deepStrictEqual(cues, [
    { start: 1, end: 2.5, text: '<i>Hi</i> there' },
    { start: 60, end: 61, text: 'A & B' },
  ]);
});

test('SRT strips script tags', () => {
  const [c] = parseSrt('1\n00:00:01,000 --> 00:00:02,000\n<script>alert(1)</script><img src=x onerror=alert(1)>ok\n');
  assert.strictEqual(c.text, 'alert(1)ok');
});

test('WebVTT', () => {
  const cues = parseVtt('WEBVTT\n\n00:01.000 --> 00:02.000 line:10%\n<v Bob>Top</v>\n\n00:03.000 --> 00:04.000\n<b>Bold</b>\n');
  assert.deepStrictEqual(cues, [
    { start: 1, end: 2, text: 'Top', top: true },
    { start: 3, end: 4, text: '<b>Bold</b>', top: false },
  ]);
});

test('ASS', () => {
  const cues = parseAss('[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:02.00,0:00:06.50,Default,,0,0,0,,Ciao, {\\i1}mondo{\\i0}\\Nriga\nDialogue: 0,0:00:10.00,0:00:14.00,Default,,0,0,0,,{\\an8}Top\nDialogue: 0,0:00:10.00,0:00:14.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}\n');
  assert.deepStrictEqual(cues, [
    { start: 2, end: 6.5, text: 'Ciao, <i>mondo</i>\nriga', top: false },
    { start: 10, end: 14, text: 'Top', top: true },
  ]);
  const block = normalizeEmbeddedCue('ass-block', { start: 1, end: 2, raw: '3,0,Default,,0,0,0,,Hello, world' });
  assert.strictEqual(block.text, 'Hello, world');
});

test('activeCues handles overlaps', () => {
  const cues = [{ start: 0, end: 10, text: 'a' }, { start: 2, end: 3, text: 'b' }, { start: 5, end: 6, text: 'c' }];
  assert.deepStrictEqual(activeCues(cues, 2.5).map((c) => c.text), ['a', 'b']);
  assert.deepStrictEqual(activeCues(cues, 7).map((c) => c.text), ['a']);
  assert.deepStrictEqual(activeCues(cues, 11), []);
});

test('codec strings', () => {
  assert.strictEqual(avcCodecString(new Uint8Array([1, 0x64, 0x00, 0x1f])), 'avc1.64001F');
  assert.strictEqual(aacCodecString(makeAsc(48000, 2)), 'mp4a.40.2');
  assert.strictEqual(aacCodecString(new Uint8Array([0x2b, 0x92])), 'mp4a.40.5');
});

test('fMP4 boxes are well formed', () => {
  const init = initSegment({ id: 1, type: 'audio', timescale: 48000, sampleEntry: new Uint8Array([0, 0, 0, 8, 0x6d, 0x70, 0x34, 0x61]) });
  const dv = new DataView(init.buffer);
  const ftyp = dv.getUint32(0);
  assert.strictEqual(dv.getUint32(ftyp) + ftyp, init.length, 'ftyp + moov cover the segment');
  const frag = fragment(7, [{ dts: 100, pts: 100, duration: 1024, key: true, data: new Uint8Array(10) }, { dts: 1124, pts: 1124, duration: 1024, key: true, data: new Uint8Array(5) }]);
  const fdv = new DataView(frag.buffer);
  const moof = fdv.getUint32(0);
  assert.strictEqual(String.fromCharCode(...frag.subarray(moof + 4, moof + 8)), 'mdat');
  assert.strictEqual(fdv.getUint32(moof), 8 + 15);
});

test('cue text is escaped for native WebVTT tracks', () => {
  assert.strictEqual(cueToVtt('<i>Tom & Jerry</i>\n1 < 2 > 0'), '<i>Tom &amp; Jerry</i>\n1 &lt; 2 &gt; 0');
  assert.strictEqual(cueToVtt('<b><u>x</u></b>'), '<b><u>x</u></b>');
});

test('MKV blocks(): BlockGroup children in any order, filtered by track', async () => {
  const { MkvDemuxer } = await import('../public/assets/js/player/mkv.js');
  const el = (id, body) => [...id, 0x80 | body.length, ...body]; // 1-byte sizes are enough here
  const block = (track, rel, payload) => [0x80 | track, rel >> 8, rel & 0xff, 0x00, ...payload];
  const cluster = [
    ...el([0xe7], [0x00]), // Timecode 0
    ...el([0xa0], [...el([0x9b], [0x05]), ...el([0xa1], block(3, 10, [0x68, 0x69]))]), // BlockDuration before Block
    ...el([0xa0], [...el([0xfb], [0x01]), ...el([0xa1], block(1, 20, [0x01]))]), // ReferenceBlock before Block, other track
    ...el([0xa0], [...el([0xa1], block(3, 30, [0x6f])), ...el([0x9b], [0x07])]), // Block first
    ...el([0xa3], [0x81, 0x00, 40, 0x80, 0x02]), // SimpleBlock (keyframe), other track
  ];
  const bytes = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x80 | cluster.length, ...cluster]);
  const d = new MkvDemuxer(new Blob([bytes]));
  d.segEnd = bytes.length;
  const got = [];
  for await (const b of d.blocks(0, new Set([3]))) got.push({ track: b.track, pts: b.pts, duration: b.duration, text: String.fromCharCode(...b.frames[0]) });
  assert.deepStrictEqual(got, [
    { track: 3, pts: 10, duration: 5, text: 'hi' },
    { track: 3, pts: 30, duration: 7, text: 'o' },
  ]);
  const all = [];
  for await (const b of d.blocks(0, null)) all.push(b.track);
  assert.deepStrictEqual(all, [3, 1, 3, 1]);
});

test('MP4: a truncated 64-bit box header at the end of the file is not a RangeError', async () => {
  const { Mp4Demuxer } = await import('../public/assets/js/player/mp4.js');
  const bytes = new Uint8Array([0, 0, 0, 1, 0x6d, 0x64, 0x61, 0x74, 0, 0, 0, 0]); // size=1 "mdat", 12 bytes
  await assert.rejects(Mp4Demuxer.open(new Blob([bytes])), /No moov box found/);
});

test('MKV blocks(): truncated or corrupt laced blocks are skipped, not turned into garbage frames', async () => {
  const { MkvDemuxer } = await import('../public/assets/js/player/mkv.js');
  const el = (id, body) => [...id, 0x80 | body.length, ...body];
  const simple = (body) => el([0xa3], body);
  const cluster = [
    ...el([0xe7], [0x00]), // Timecode 0
    ...simple([0x81, 0x00]), // too short for timecode and flags
    ...simple([0x81, 0x00, 0x01, 0x02, 0x02, 0xff, 0xff]), // Xiph lacing, sizes run off the end
    ...simple([0x81, 0x00, 0x02, 0x06, 0x01, 0x00]), // EBML lacing, first size is not a valid number
    ...simple([0x81, 0x00, 0x03, 0x02, 0x01, 0x10, 0xaa]), // Xiph lacing, a frame larger than the block
    ...simple([0x81, 0x00, 0x04, 0x04, 0x05, 0xaa]), // fixed lacing, 6 frames in 1 byte
    ...simple([0x81, 0x00, 0x32, 0x80, 0x42]), // a good one
  ];
  const bytes = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x80 | cluster.length, ...cluster]);
  const d = new MkvDemuxer(new Blob([bytes]));
  d.segEnd = bytes.length;
  const got = [];
  for await (const b of d.blocks(0, null)) got.push({ pts: b.pts, frames: b.frames.map((f) => [...f]) });
  assert.deepStrictEqual(got, [{ pts: 50, frames: [[0x42]] }]);
});

test('MKV video: decode times keep increasing when a later GOP needs a deeper reorder delay', async () => {
  const { MkvDemuxer } = await import('../public/assets/js/player/mkv.js');
  const t = { id: 1, number: 1, type: 'video' };
  const demux = { tracks: [t], timescale: 1000, outTimescale: 1000, reorderDelay: new Map(), frameDuration: () => 10 };
  const cur = MkvDemuxer.prototype.createCursor.call(demux, 1);
  const blk = (pts, key = false) => ({ track: 1, pts, key, frames: [new Uint8Array([pts & 0xff])] });
  // GOP 1 has no B-frames; GOP 2 (in decode order I P B B) does.
  cur.iter = (function* () {
    yield* [blk(0, true), blk(10), blk(20), blk(30, true), blk(60), blk(40), blk(50)];
  })();
  const all = [];
  for (let s; (s = await cur.next());) all.push(...s.samples);
  assert.strictEqual(all.length, 7);
  for (let i = 1; i < all.length; i++) assert(all[i].dts > all[i - 1].dts, `dts ${all[i].dts} after ${all[i - 1].dts}`);
  for (const f of all) assert(f.dts <= f.pts, `dts ${f.dts} <= pts ${f.pts}`);
});

/** A cursor over hand-made blocks of one track (no file). */
async function mkvSamples(type, blocks, { timescale = 1000, outTimescale = timescale, frameDuration = () => 10 } = {}) {
  const { MkvDemuxer } = await import('../public/assets/js/player/mkv.js');
  const t = { id: 1, number: 1, type };
  const demux = { tracks: [t], timescale, outTimescale, reorderDelay: new Map(), frameDuration };
  const cur = MkvDemuxer.prototype.createCursor.call(demux, 1);
  cur.iter = (function* () { yield* blocks; })();
  const all = [];
  let scale;
  for (let s; (s = await cur.next());) {
    all.push(...s.samples);
    scale = s.timescale;
  }
  return { all, scale };
}

test('MKV video: an open GOP whose leading frames present before the previous decode time still decodes in order', async () => {
  const blk = (pts, key = false) => ({ track: 1, pts, key, frames: [new Uint8Array([1])] });
  const { all } = await mkvSamples('video', [blk(0, true), blk(10), blk(20), blk(30), blk(40, true), blk(25), blk(35)]);
  for (let i = 1; i < all.length; i++) assert(all[i].dts > all[i - 1].dts, `dts ${all.map((f) => f.dts)}`);
});

test('MKV: a TimecodeScale that gives no whole number of ticks per second is handed out in microseconds', async () => {
  // TimecodeScale 3 ms: 333.33 ticks per second; a frame every 2 ticks (6 ms)
  const blk = (pts, key = false) => ({ track: 1, pts, key, frames: [new Uint8Array([1])] });
  const { all, scale } = await mkvSamples('video', [blk(0, true), blk(2), blk(4)], { timescale: 1e9 / 3e6, outTimescale: 1e6, frameDuration: () => 2 });
  assert.strictEqual(scale, 1e6);
  assert.deepStrictEqual(all.map((f) => Math.round(f.pts)), [0, 6000, 12000]);
  assert.deepStrictEqual(all.map((f) => Math.round(f.duration)), [6000, 6000, 6000]);
});

test('fMP4: fractional sample times are rounded as times, so laced audio does not drift', async () => {
  const { fragment } = await import('../public/assets/js/player/fmp4.js');
  const d = 1024 / 48; // 21.33 ms per AAC frame, in a 1000/s timescale
  const samples = Array.from({ length: 300 }, (_, i) => ({ dts: i * d, pts: i * d, duration: d, key: true, data: new Uint8Array(1) }));
  const f = fragment(1, samples);
  const dv = new DataView(f.buffer, f.byteOffset);
  // moof(8) mfhd(16) traf(8) tfhd(16) tfdt(20) trun header(20): then 16 bytes per sample
  let o = 8 + 16 + 8 + 16 + 20 + 20;
  let total = 0;
  for (let i = 0; i < samples.length; i++, o += 16) total += dv.getUint32(o);
  assert.strictEqual(total, Math.round(300 * d), 'the durations add up to the real length (6400 ms), not 300 x 21');
});

test('AAC config: eight channels (7.1) are channel configuration 7, not the reserved 8', () => {
  const asc = makeAsc(48000, 8);
  assert.strictEqual((asc[1] >> 3) & 0xf, 7);
  assert.strictEqual((makeAsc(48000, 6)[1] >> 3) & 0xf, 6);
  assert.strictEqual((makeAsc(48000, 2)[1] >> 3) & 0xf, 2);
});

test('MKV: a child element that claims more bytes than its parent holds is cut, not read past', async () => {
  const { MkvDemuxer } = await import('../public/assets/js/player/mkv.js');
  const INFO = 0x1549a966;
  const d = Object.create(MkvDemuxer.prototype);
  d.timecodeScale = 1000000;
  // Info { TimecodeScale = 1000000 (3 bytes), Duration: claims 8 bytes, 3 are there }
  const info = new Uint8Array([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40, 0x44, 0x89, 0x88, 1, 2, 3]);
  d._handleTop({ id: INFO, data: info }, new Map());
  assert.strictEqual(d.timecodeScale, 1000000);
  assert.strictEqual(d.duration, 0, 'no duration rather than a RangeError or garbage');
  // a TimecodeScale cut short reads as missing (the default), not as NaN
  d._handleTop({ id: INFO, data: new Uint8Array([0x2a, 0xd7, 0xb1, 0x84, 0x0f, 0x42]) }, new Map());
  assert.strictEqual(d.timecodeScale, 1000000);
});

// ---- Sizes from the file are not trusted --------------------------------------------------------------------------
/** A file of `size` bytes whose content is `bytes` (zeros after them), failing any read larger than `maxRead`. */
function guardedFile(bytes, size, maxRead = 4 * 1024 * 1024) {
  return {
    size,
    slice(a, b) {
      if (b - a > maxRead) throw new Error(`read of ${b - a} bytes`);
      const out = new Uint8Array(Math.max(0, Math.min(b, size) - a));
      if (a < bytes.length) out.set(bytes.subarray(a, Math.min(b, bytes.length)));
      return new Blob([out]);
    },
  };
}

test('MKV blocks(): a block with an impossible size is skipped to the next cluster, not read into memory', async () => {
  const { MkvDemuxer } = await import('../public/assets/js/player/mkv.js');
  const el = (id, body) => [...id, 0x80 | body.length, ...body];
  const GiB = [0x01, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00]; // an 8-byte EBML size of 1 GiB
  const bytes = new Uint8Array([
    0x1f, 0x43, 0xb6, 0x75, 0xff, // Cluster of unknown size
    ...el([0xe7], [0x00]),
    0xa3, ...GiB, 0x81, 0x00, 0x00, 0x80, // a SimpleBlock that claims 1 GiB
    0x1f, 0x43, 0xb6, 0x75, 0xff,
    0xe7, 0x89, 0, 0, 0, 0, 0, 0, 0, 0, 0, // a Timecode of 9 bytes (at most 8 exist)
    0x1f, 0x43, 0xb6, 0x75, 0xff,
    ...el([0xe7], [0x05]),
    ...el([0xa3], [0x81, 0x00, 0x02, 0x80, 0x42]), // a good block
  ]);
  const d = new MkvDemuxer(guardedFile(bytes, 4 * 1024 ** 3)); // the file claims 4 GiB, so the block "fits"
  d.segEnd = bytes.length;
  const got = [];
  for await (const b of d.blocks(0, null)) got.push({ pts: b.pts, frames: b.frames.map((f) => [...f]) });
  assert.deepStrictEqual(got, [{ pts: 7, frames: [[0x42]] }]);
});

test('MKV inflate: corrupt data and decompression bombs give null, real blocks their bytes', async () => {
  const { inflate } = await import('../public/assets/js/player/mkv.js');
  const zlib = await import('node:zlib');
  const text = new TextEncoder().encode('Hello, subtitles');
  assert.deepStrictEqual([...(await inflate(zlib.deflateSync(text)))], [...text]);
  assert.strictEqual(await inflate(new Uint8Array([1, 2, 3, 4, 5])), null, 'not zlib');
  const bomb = zlib.deflateSync(Buffer.alloc(8 * 1024 * 1024)); // 8 MiB of zeros in a few KB
  assert(bomb.length < 64 * 1024);
  assert.strictEqual(await inflate(bomb), null, 'stops at the limit');
});

// ---- tiny MP4 files built by hand -------------------------------------------------------------------------------
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const ascii = (t) => [...t].map((c) => c.charCodeAt(0));
const mbox = (type, ...body) => {
  const flat = body.flat();
  return [...u32(8 + flat.length), ...ascii(type), ...flat];
};
const zeros = (n) => new Array(n).fill(0);
const mdhd = (timescale = 1000) => mbox('mdhd', zeros(12), u32(timescale), zeros(8));
const hdlr = (h = 'vide') => mbox('hdlr', zeros(8), ascii(h), zeros(13));
/** A moov with one track of handler `h` and sample table `stbl` (byte arrays), and optional extra moov children. */
const trak = (stbl, { h = 'vide', timescale = 1000 } = {}) => mbox('trak', mbox('tkhd', zeros(84)), mbox('mdia', mdhd(timescale), hdlr(h), mbox('minf', mbox('stbl', stbl))));
const moovOf = (...traks) => mbox('moov', ...traks);
const mp4 = (...parts) => new Blob([new Uint8Array(parts.flat())]);
/** Open, collecting console.warn lines. */
async function openMp4(blob) {
  const { Mp4Demuxer } = await import('../public/assets/js/player/mp4.js');
  const warn = console.warn;
  const logged = [];
  console.warn = (...a) => logged.push(a.map(String).join(' '));
  try {
    return { d: await Mp4Demuxer.open(blob).catch((e) => e), logged: logged.join('\n') };
  } finally {
    console.warn = warn;
  }
}
/** A minimal sample table: n samples of `size` bytes, one chunk at offset 0, every sample 1 tick long. */
const stblOf = (n, size, { stsc = [1, n, 1], stts = [n, 1] } = {}) => [
  ...mbox('stsz', zeros(4), u32(size), u32(n)),
  ...mbox('stco', zeros(4), u32(1), u32(0)),
  ...mbox('stsc', zeros(4), u32(stsc.length / 3), stsc.flatMap(u32)),
  ...mbox('stts', zeros(4), u32(stts.length / 2), stts.flatMap(u32)),
];

test('MP4: sample counts the file cannot hold make the track unusable instead of allocating them', async () => {
  const cases = {
    'fixed sample size, 50 million samples in a tiny file': mbox('stsz', [0, 0, 0, 0], u32(1), u32(50_000_000)),
    'a table of 100 million entries in a 20-byte box': mbox('stsz', [0, 0, 0, 0], u32(0), u32(100_000_000)),
    'a chunk table larger than its box': [...mbox('stsz', [0, 0, 0, 0], u32(0), u32(0)), ...mbox('co64', [0, 0, 0, 0], u32(30_000_000))],
  };
  for (const [name, stbl] of Object.entries(cases)) {
    const { d, logged } = await openMp4(mp4(moovOf(trak(stbl))));
    assert.match(String(d), /No tracks/, name);
    assert.match(logged, /impossible (sample|entry) count/, name);
  }
});

test('MP4: an stsc run with zero samples per chunk up to chunk 4 billion ends at once', async () => {
  // first chunk 1, 0 samples per chunk; next run starts at chunk 0xFFFFFFFF: billions of empty chunks
  const stbl = stblOf(10, 4, { stsc: [1, 0, 1, 0xffffffff, 10, 1] });
  const t0 = Date.now();
  const { d } = await openMp4(mp4(moovOf(trak(stbl))));
  assert(Date.now() - t0 < 1000, 'no 4-billion-step loop');
  assert.equal(d.tracks.length, 1);
  // and a first chunk of 0 (chunks count from 1) does not index chunk -1
  const { d: d2 } = await openMp4(mp4(moovOf(trak(stblOf(3, 4, { stsc: [0, 3, 1] })))));
  assert.deepEqual([...d2.tracks[0].offsets], [0, 4, 8]);
});

test('MP4: a moov with a 64-bit size header still finds its tracks', async () => {
  const body = [...trak(stblOf(2, 4))];
  const size = 16 + body.length;
  const moov64 = [...u32(1), ...ascii('moov'), ...u32(0), ...u32(size), ...body];
  const { d } = await openMp4(mp4(moov64));
  assert.equal(d.tracks?.length, 1, String(d));
  assert.equal(d.tracks[0].count, 2);
});

test('MP4: a track with timescale 0 is skipped (it would divide by zero)', async () => {
  const { d, logged } = await openMp4(mp4(moovOf(trak(stblOf(2, 4), { timescale: 0 }), trak(stblOf(2, 4)))));
  assert.equal(d.tracks.length, 1);
  assert.match(logged, /timescale 0/);
});

test('MP4: a file of endless tiny top-level boxes is given up on', async () => {
  const many = [];
  for (let i = 0; i < 5000; i++) many.push(...mbox('free'));
  const { d } = await openMp4(mp4(many, moovOf(trak(stblOf(1, 4)))));
  assert.match(String(d), /No moov box found/);
});

test('MP4: a sample larger than any real frame is refused, not read into memory', async () => {
  const { MAX_SAMPLE_BYTES } = await import('../public/assets/js/player/mp4.js');
  const { d } = await openMp4(mp4(moovOf(trak(stblOf(1, 4)))));
  const t = d.tracks[0];
  t.sizes[0] = MAX_SAMPLE_BYTES + 1;
  await assert.rejects(d.readSamples(t, 0, 1), /impossible size/);
});

test('MP4: audio samples with zero durations are read in bounded batches', async () => {
  const n = 10_000;
  const { d } = await openMp4(mp4(moovOf(trak(stblOf(n, 1, { stts: [n, 0] }), { h: 'soun' })), zeros(n)));
  const t = d.tracks[0];
  const c = d.createCursor(t.id);
  const batch = await c.next();
  assert(batch.samples.length < n, 'not every sample at once');
  assert(batch.samples.length > 1);
});

test('MP4: the video sample entry gets data reference 1 (a MOV file may carry another)', async () => {
  const avcC = mbox('avcC', [1, 0x64, 0, 0x28, 0xff, 0xe0, 0]);
  const head = zeros(78);
  head[7] = 7; // data_reference_index 7
  const stsd = mbox('stsd', zeros(4), u32(1), mbox('avc1', head, avcC));
  const { d } = await openMp4(mp4(moovOf(trak([...stsd, ...stblOf(1, 4)]))));
  const se = d.tracks[0].sampleEntry;
  assert.equal(d.tracks[0].codecString, 'avc1.640028');
  assert.equal((se[8 + 6] << 8) | se[8 + 7], 1);
  // an avcC too short for its profile bytes gives no codec string
  const short = mbox('stsd', zeros(4), u32(1), mbox('avc1', zeros(78), mbox('avcC', [1, 0x64])));
  const { d: d2 } = await openMp4(mp4(moovOf(trak([...short, ...stblOf(1, 4)]))));
  assert.match(d2.tracks[0].unsupported, /video codec/);
});

test('closeGaps: only a guessed end is trimmed, to the next cue that starts later', () => {
  const s = { cues: [{ start: 10, end: 14, guessed: true }, { start: 11, end: 12 }] };
  closeGaps(s);
  assert.strictEqual(s.cues[0].end, 11);
  const real = { cues: [{ start: 0, end: 4 }, { start: 1, end: 2 }] }; // a cue that really lasts 4 s is left alone
  closeGaps(real);
  assert.strictEqual(real.cues[0].end, 4);
  // two lines of one moment start together: neither is cut to nothing, both end when the next moment starts
  const together = { cues: [{ start: 5, end: 9, guessed: true }, { start: 5, end: 9, guessed: true }, { start: 7, end: 8 }] };
  closeGaps(together);
  assert.deepStrictEqual(together.cues.map((c) => c.end), [7, 7, 8]);
  // the flag comes from the MKV demuxer (no BlockDuration) through normalizeEmbeddedCue
  assert.strictEqual(normalizeEmbeddedCue('srt', { start: 1, end: 5, raw: 'x', guessed: true }).guessed, true);
  assert.strictEqual('guessed' in normalizeEmbeddedCue('srt', { start: 1, end: 5, raw: 'x' }), false);
  assert.strictEqual(normalizeEmbeddedCue('ass-block', { start: 1, end: 5, raw: '0,0,Default,,0,0,0,,Hi', guessed: true }).guessed, true);
});

test('WebVTT: NOTE, STYLE and REGION blocks are not cues, even with "-->" in them', () => {
  const vtt = 'WEBVTT\n\nNOTE timing 00:00:01.000 --> 00:00:02.000 was fixed\n\nSTYLE\n::cue { color: red } /* --> */\n\n00:00:03.000 --> 00:00:04.000\nReal\n';
  assert.deepStrictEqual(parseVtt(vtt).map((c) => c.text), ['Real']);
});

test('activeCues: under a long cue, frames between cue changes do not scan the cues again', () => {
  let reads = 0;
  const cues = [{ start: 0, end: 1000, text: 'sign' }];
  for (let i = 0; i < 5000; i++) cues.push({ start: 1 + i * 0.19, end: 1.1 + i * 0.19, text: 'line ' + i });
  const counted = cues.map((c) => new Proxy(c, { get: (o, k) => { reads++; return o[k]; } }));
  const first = activeCues(counted, 900.0).map((c) => c.text);
  const one = reads;
  reads = 0;
  for (let k = 1; k <= 5; k++) assert.deepStrictEqual(activeCues(counted, 900.0 + k * 0.005).map((c) => c.text), first);
  assert(reads < one / 10, `${reads} reads for 5 frames, ${one} for the first`);
  // and the answer still changes when a cue starts or ends, or the time goes back
  assert.deepStrictEqual(activeCues(counted, 1001).map((c) => c.text), []);
  assert.deepStrictEqual(activeCues(counted, 900.0).map((c) => c.text), first);
  const s = { cues: [{ start: 0, end: 4, text: 'a', guessed: true }, { start: 1, end: 2, text: 'b' }] };
  assert.deepStrictEqual(activeCues(s.cues, 0.5).map((c) => c.text), ['a']);
  closeGaps(s);
  assert.deepStrictEqual(activeCues(s.cues, 3).map((c) => c.text), [], 'ends trimmed by closeGaps count');
});

test('an escaped tag in subtitle text stays text: &lt;i&gt; is not italics', () => {
  const [c] = parseSrt('1\n00:00:01,000 --> 00:00:02,000\n&lt;i&gt;literal&lt;/i&gt; and <i>real</i>\n');
  assert.doesNotMatch(c.text, /<i>literal/);
  assert.match(c.text, /<i>real<\/i>/);
  assert.strictEqual(cueToVtt(c.text), '&lt;i&gt;literal&lt;/i&gt; and <i>real</i>');
});

test('activeCues: a long cue is found under any number of short ones', () => {
  const cues = [{ start: 0, end: 100, text: 'sign' }];
  for (let i = 0; i < 200; i++) cues.push({ start: 1 + i * 0.4, end: 1.3 + i * 0.4, text: 'line ' + i });
  const act = activeCues(cues, 70.0);
  assert.deepStrictEqual(act.map((c) => c.text), ['sign', 'line 172']);
  assert.deepStrictEqual(activeCues(cues, 101).map((c) => c.text), [], 'and gone after its end');
});

/** Just enough DOM for renderMarkup(). */
function fakeDom() {
  const el = (tag) => ({ tagName: tag.toUpperCase(), children: [], appendChild(c) { this.children.push(c); return c; } });
  return { createElement: el, createTextNode: (t) => ({ text: t }) };
}
const depth = (n) => 1 + Math.max(0, ...(n.children || []).map(depth));
const show = (n) => (n.text !== undefined ? n.text : n.tagName === 'BR' ? '\n' : `<${n.tagName.toLowerCase()}>${n.children.map(show).join('')}</${n.tagName.toLowerCase()}>`);

test('renderMarkup: thousands of opening tags do not nest thousands deep; overlapping tags close', () => {
  const had = globalThis.document;
  globalThis.document = fakeDom();
  try {
    const root = document.createElement('span');
    renderMarkup('<i>'.repeat(1300) + 'deep' + '</i>'.repeat(1300), root);
    assert(depth(root) <= 5, `depth ${depth(root)}`);
    const r2 = document.createElement('span');
    renderMarkup('<i><b>x</i></b>y\n<u>z</u>', r2);
    assert.strictEqual(r2.children.map(show).join(''), '<i><b>x</b></i>y\n<u>z</u>', 'y is plain again');
  } finally {
    globalThis.document = had;
  }
});

test('codec records too short for their codec string are not turned into garbage', () => {
  const t = (codecId, cp) => mp4TrackFromMatroska({ type: 'video', codecId, codecPrivate: cp, width: 640, height: 360 }, null);
  assert.ok(!/undefined|NaN/.test(t('V_MPEG4/ISO/AVC', new Uint8Array([1, 0x64])).codecString || ''));
  assert.ok(!/undefined|NaN/.test(t('V_MPEGH/ISO/HEVC', new Uint8Array([1, 1, 0x60])).codecString || ''));
  assert.match(t('V_MPEG4/ISO/AVC', new Uint8Array([1, 0x64, 0, 0x1f, 0xff])).codecString, /^avc1\.64001F$/);
});

test('dOpsFromOpusHead: a channel mapping table cut short is rejected', () => {
  const head = new Uint8Array(21); // family 1 with 6 channels needs 21 + 6 bytes
  head.set([...'OpusHead'].map((c) => c.charCodeAt(0)));
  head[9] = 6;
  head[18] = 1;
  assert.strictEqual(dOpsFromOpusHead(head, 6), null);
  const full = new Uint8Array(27);
  full.set(head);
  assert.strictEqual(dOpsFromOpusHead(full, 6).channels, 6);
});

test('MKV: a SeekHead that points to a second SeekHead (which lists the Cues) is followed', async () => {
  const { MkvDemuxer } = await import('../public/assets/js/player/mkv.js');
  const el = (id, body) => [...id, 0x80 | body.length, ...body];
  const u32 = (n) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  const SEEKHEAD = 0x114d9b74, CUES = 0x1c53bb6b;
  const seek = (id, pos) => el([0x4d, 0xbb], [...el([0x53, 0xab], u32(id)), ...el([0x53, 0xac], u32(pos))]);
  const seekHead = (...entries) => ({ id: SEEKHEAD, data: new Uint8Array(entries.flat()) });
  const elements = new Map([
    [5000, seekHead(seek(CUES, 9000), seek(SEEKHEAD, 100))], // the second one lists the Cues and itself again (a loop)
    [9000, { id: CUES, data: new Uint8Array(0) }],
  ]);
  const d = Object.create(MkvDemuxer.prototype);
  d.segStart = 0;
  const reads = [];
  d._readElement = async (pos) => { reads.push(pos); return elements.get(pos) ?? null; };
  const handled = [];
  const real = d._handleTop;
  d._handleTop = function (e, ...rest) { handled.push(e.id); return real.call(this, e, ...rest); };
  // The walk before the first cluster read the first SeekHead (at 100), which points only to the second one.
  const seeks = new Map();
  const heads = new Set();
  d._handleTop(seekHead(seek(SEEKHEAD, 5000)), seeks, heads);
  handled.length = 0;
  await d._followSeeks(seeks, heads, new Set(), new Set([100]));
  assert.deepStrictEqual(reads, [5000, 9000], 'the second SeekHead, then the Cues it lists; nothing twice');
  assert.deepStrictEqual(handled, [SEEKHEAD, CUES]);
});

test('NativeCaptions: the caption track shows in iPhone full screen (the system player), and hides again after', () => {
  const hadDocument = 'document' in globalThis;
  const hadCue = 'VTTCue' in globalThis;
  globalThis.document ??= { pictureInPictureElement: null };
  globalThis.VTTCue ??= class { constructor(start, end, text) { Object.assign(this, { start, end, text }); } };
  try {
    const video = new EventTarget();
    video.addTextTrack = () => ({ mode: 'disabled', cues: [], addCue(c) { this.cues.push(c); }, removeCue(c) { this.cues.splice(this.cues.indexOf(c), 1); } });
    const nc = new NativeCaptions(video);
    nc.set([{ start: 1, end: 2, text: 'Hi' }], 0, true);
    assert.strictEqual(nc.track.mode, 'hidden', 'in the page our own overlay draws the lines');
    video.dispatchEvent(new Event('webkitbeginfullscreen'));
    assert.strictEqual(nc.track.mode, 'showing');
    video.dispatchEvent(new Event('webkitendfullscreen'));
    assert.strictEqual(nc.track.mode, 'hidden');
    // The browser disabled the track (its own captions menu): a disabled track lists no cues, so the old ones
    // must not survive the next rebuild.
    nc.track.mode = 'disabled';
    const real = nc.track.cues;
    Object.defineProperty(nc.track, 'cues', { get() { return this.mode === 'disabled' ? null : real; } });
    nc.set([{ start: 5, end: 6, text: 'New' }], 0, true);
    assert.deepStrictEqual(real.map((c) => c.text), ['New']);
  } finally {
    if (!hadDocument) delete globalThis.document;
    if (!hadCue) delete globalThis.VTTCue;
  }
});

// ---- subtitle file encodings -------------------------------------------------------------------------------------

/** Text in a one-byte code page (what older subtitle files are). */
function legacyBytes(text, enc) {
  const map = new Map();
  for (let i = 0; i < 256; i++) {
    const c = new TextDecoder(enc).decode(new Uint8Array([i]));
    if (c !== '�' && !map.has(c)) map.set(c, i);
  }
  return new Uint8Array([...text].map((c) => map.get(c)));
}
const srtOf = (line) => `1\r\n00:00:01,000 --> 00:00:03,000\r\n${line}\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,000\r\n${line}\r\n`;

test('subtitle encodings: UTF-8 and UTF-16, with or without a byte-order mark', () => {
  const text = srtOf('Ciao è così — Привет — 你好');
  assert.strictEqual(decodeSubtitleBytes(new TextEncoder().encode(text)).text, text);
  assert.strictEqual(decodeSubtitleBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)])).text, text, 'the BOM is dropped');
  const le = Buffer.from(text, 'utf16le');
  const be = Buffer.from(le).swap16();
  for (const [bytes, enc] of [[Buffer.concat([Buffer.from([0xff, 0xfe]), le]), 'utf-16le'], [Buffer.concat([Buffer.from([0xfe, 0xff]), be]), 'utf-16be'], [le, 'utf-16le'], [be, 'utf-16be']]) {
    const r = decodeSubtitleBytes(new Uint8Array(bytes));
    assert.strictEqual(r.encoding, enc);
    assert.strictEqual(r.text, text);
    assert.strictEqual(parseSrt(r.text).length, 2, `${enc}: its cues are read`);
  }
});

test('subtitle encodings: an old code page is recognised by its script, whatever the browser language', () => {
  for (const [enc, line] of [
    ['windows-1252', 'Ciao, è così bello vederti qui. Perché non resti un po\' in città?'],
    ['windows-1252', '¿Dónde está el niño? ¡Llegó tarde otra vez, señor!'],
    ['windows-1251', 'Привет, как дела? Я не знаю, что сказать тебе сегодня вечером.'],
    ['windows-1253', 'Καλημέρα, τι κάνεις; Είμαι πολύ καλά, ευχαριστώ πολύ.'],
    ['windows-1254', 'Günaydın, nasılsın? Bugün çok güzel bir gün, değil mi? Şimdi gidiyorum.'],
    ['windows-1255', 'שלום, מה שלומך היום? אני מאוד שמח לראות אותך.'],
    ['windows-1256', 'مرحبا، كيف حالك اليوم؟ أنا سعيد جدا برؤيتك.'],
    ['windows-1250', 'Zażółć gęślą jaźń. Dzień dobry, jak się masz?'],
  ]) {
    for (const lang of ['', 'en-US', 'it-IT', 'ru-RU']) {
      const r = decodeSubtitleBytes(legacyBytes(srtOf(line), enc), { lang });
      assert.strictEqual(r.encoding, enc, `${line.slice(0, 20)} (${lang || 'no language'})`);
      assert(r.text.includes(line));
    }
  }
});

test('subtitle encodings: the browser language and the setting decide what the text cannot', () => {
  const czech = srtOf('Dobrý den, jak se máš? Příliš žluťoučký kůň úpěl ďábelské ódy.');
  assert.strictEqual(decodeSubtitleBytes(legacyBytes(czech, 'windows-1250'), { lang: 'cs-CZ' }).encoding, 'windows-1250');
  const hu = srtOf('Árvíztűrő tükörfúrógép.');
  assert.strictEqual(decodeSubtitleBytes(legacyBytes(hu, 'windows-1250'), { lang: 'it-IT', encoding: 'windows-1250' }).encoding, 'windows-1250', 'the setting');
  assert(decodeSubtitleBytes(legacyBytes(hu, 'windows-1250'), { encoding: 'windows-1250' }).text.includes('Árvíztűrő'));
  const utf8 = new TextEncoder().encode(srtOf('è così'));
  assert.strictEqual(decodeSubtitleBytes(utf8, { encoding: 'windows-1251' }).encoding, 'utf-8', 'the setting is only for files that are not Unicode');
});

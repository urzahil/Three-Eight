// Browser test: someone who joins with the camera off and the microphone on is heard at once. A <video> whose
// stream has a video track does not start before the first frame in Chrome, so the camera's (muted) track must stay
// out of the tile's stream until frames come. Starts its own server. No fixtures needed.
// Usage: node test/audio-check.js   (PORT, default 4754)
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const PORT = Number(process.env.PORT || 4754);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'test-admin-password';
const ROOM = 'audio-' + Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = (page, fn, arg, timeout = 15000) => page.waitForFunction(fn, arg, { timeout, polling: 100 });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'te-audio-'));

// The other person's tile: is it playing, and with which tracks?
const peerTile = () => {
  const v = document.querySelector('.tile:not(.self) video');
  return v && { playing: !v.paused && v.readyState >= 2, w: v.videoWidth, kinds: (v.srcObject?.getTracks() || []).map((t) => t.kind).sort() };
};

// Chrome does not pass what a <video> plays from a WebRTC stream to Web Audio, so the sound is checked in two parts:
// the element plays (the bug: it never started), and the audio track it plays carries sound (Chrome's fake
// microphone beeps every second). The element's currentTime says nothing: with a video track it follows the frames,
// and stops with the camera while the sound goes on.
const meter = () => {
  const v = document.querySelector('.tile:not(.self) video');
  const ac = new AudioContext();
  const an = ac.createAnalyser();
  an.fftSize = 2048;
  ac.createMediaStreamSource(new MediaStream(v.srcObject.getAudioTracks())).connect(an);
  const buf = new Float32Array(an.fftSize);
  window.__peaks = [];
  setInterval(() => {
    an.getFloatTimeDomainData(buf);
    window.__peaks.push([performance.now(), Math.max(...buf.map(Math.abs))]);
  }, 20);
};
const loudness = (ms) => Math.max(0, ...window.__peaks.filter(([t]) => t > performance.now() - ms).map(([, p]) => p));
/** Is Bob heard on Alice's side: her tile for him plays, and his sound arrives? */
const heard = async (page) => {
  await sleep(2500);
  const { playing } = await page.evaluate(peerTile);
  return { playing, peak: await page.evaluate(loudness, 2000) };
};
const LOUD = 0.05;
const ok = (h) => h.playing && h.peak > LOUD;

(async () => {
  const server = spawn(process.execPath, [path.resolve(__dirname, '..', 'server', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dir, ADMIN_PASSWORD: ADMIN, TRUST_PROXY: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let browser;
  try {
    for (let i = 0; ; i++) {
      try {
        if ((await fetch(BASE + '/healthz')).ok) break;
      } catch { /* not up yet */ }
      if (i > 50) throw new Error('server did not start');
      await sleep(100);
    }
    const login = await fetch(BASE + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const made = await fetch(BASE + '/api/admin/rooms', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ name: ROOM }) });
    assert.equal(made.status, 201);

    browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    const pages = {};
    for (const [name, cam] of [['Alice', true], ['Bob', false]]) {
      const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => console.log(`[${name} pageerror]`, e.message));
      await page.goto(`${BASE}/${ROOM}?debug`);
      await page.waitForSelector('#lobby:not([hidden])');
      await waitFor(page, () => !!document.getElementById('lobby-cam') && !document.getElementById('lobby-cam').disabled);
      if (!cam) {
        await page.click('#lobby-cam');
        await waitFor(page, () => document.getElementById('lobby-cam').classList.contains('off'));
      }
      await page.fill('#lobby-name', name);
      await page.click('#lobby-join');
      await page.waitForSelector('#room:not([hidden])');
      pages[name] = page;
    }
    const { Alice, Bob } = pages;
    assert.strictEqual(await Bob.evaluate(() => !!room.media.audioTrack && !room.media.videoTrack), true, 'Bob joined with the microphone only');

    // Alice hears Bob: his tile plays (audio only) without his camera ever being on.
    await waitFor(Alice, () => {
      const v = document.querySelector('.tile:not(.self) video');
      return v?.srcObject?.getAudioTracks().length === 1;
    });
    await Alice.evaluate(meter);
    const events = () => Alice.evaluate(() => {
      const v = document.querySelector('.tile:not(.self) video');
      return `readyState ${v.readyState}, paused ${v.paused}, tracks ${v.srcObject?.getTracks().map((t) => t.kind + (t.muted ? ' (muted)' : '')).join(', ')}`;
    });
    let h = await heard(Alice);
    assert.ok(ok(h), `Bob is heard with his camera off (${JSON.stringify(h)}; ${await events()})`);
    assert.deepStrictEqual((await Alice.evaluate(peerTile)).kinds, ['audio'], 'no camera track while it sends no frames');
    console.log('camera off, microphone on: heard from the start');

    // His camera on: the picture comes, the sound goes on.
    await Bob.click('#t-cam');
    await waitFor(Alice, () => {
      const v = document.querySelector('.tile:not(.self) video');
      return v && !v.paused && v.videoWidth > 0 && v.srcObject?.getTracks().length === 2;
    });
    h = await heard(Alice);
    assert.ok(ok(h), `Bob is heard with his camera on (${JSON.stringify(h)}; ${await events()})`);
    console.log('camera on: picture and sound');

    // And off again: the sound goes on.
    await Bob.click('#t-cam');
    await sleep(1000);
    h = await heard(Alice);
    assert.ok(ok(h), `Bob is heard after his camera went off (${JSON.stringify(h)}; ${await events()})`);
    assert.ok((await Alice.evaluate(peerTile)).kinds.includes('audio'));
    console.log('camera off again: sound goes on');
    console.log('AUDIO CHECK PASSED');
  } finally {
    await browser?.close();
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

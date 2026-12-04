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

// The other person's tile: is it playing (time moves), and with which tracks?
const peerTile = () => {
  const v = document.querySelector('.tile:not(.self) video');
  return v && { playing: !v.paused && v.readyState >= 2, t: v.currentTime, w: v.videoWidth, kinds: (v.srcObject?.getTracks() || []).map((t) => t.kind).sort() };
};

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
      return v && !v.paused && v.readyState >= 2 && v.currentTime > 1 && v.srcObject?.getAudioTracks().length === 1;
    });
    assert.deepStrictEqual((await Alice.evaluate(peerTile)).kinds, ['audio'], 'no camera track while it sends no frames');
    console.log('camera off, microphone on: heard from the start');
    // What the element and Bob's camera track do from now on, for the messages below.
    await Alice.evaluate(() => {
      const v = document.querySelector('.tile:not(.self) video');
      const log = (n) => window.__log.push(`${n}@${v.currentTime.toFixed(2)}`);
      window.__log = [];
      for (const n of ['emptied', 'loadstart', 'waiting', 'playing', 'pause']) v.addEventListener(n, () => log(n));
      for (const t of room.mesh.peers.values().next().value._videoBySid.values()) {
        t.addEventListener('mute', () => log('camera-mute'));
        t.addEventListener('unmute', () => log('camera-unmute'));
      }
    });
    const events = () => Alice.evaluate(() => window.__log.join(' '));

    // His camera on: the picture comes, the sound goes on.
    await Bob.click('#t-cam');
    await waitFor(Alice, () => {
      const v = document.querySelector('.tile:not(.self) video');
      return v && !v.paused && v.videoWidth > 0 && v.srcObject?.getTracks().length === 2;
    });
    console.log('camera on: picture and sound');

    // And off again: the sound keeps playing (Chrome may restart the element's clock when the camera track goes, so
    // what counts is that the time runs once things have settled).
    await Bob.click('#t-cam');
    await sleep(3000);
    const t1 = await Alice.evaluate(peerTile);
    await sleep(1000);
    const t2 = await Alice.evaluate(peerTile);
    assert.ok(t2.playing && t2.t > t1.t + 0.7, `still playing after the camera went off: ${JSON.stringify([t1, t2])}; ${await events()}`);
    assert.ok(t2.kinds.includes('audio'));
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

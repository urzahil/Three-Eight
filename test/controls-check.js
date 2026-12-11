// Browser test for the movie's controls: while the film plays they hide a few seconds after it starts, a mouse
// brings them back only near the bottom of the picture (elsewhere it only shows the cursor), they stay while the
// mouse rests on them, and a pause shows them. Starts its own server.
// Usage: node test/controls-check.js   (PORT, default 4757)
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const PORT = Number(process.env.PORT || 4757);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'test-admin-password';
const ROOM = 'controls-' + Date.now().toString(36);
const MOVIE = path.resolve(__dirname, 'fixtures', 'multi.mkv');
const HIDE_MS = 3000; // CONTROLS_HIDE_MS in room/movie.js
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = (page, fn, arg, timeout = 15000) => page.waitForFunction(fn, arg, { timeout, polling: 100 });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'te-controls-'));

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
    const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));
    await page.goto(`${BASE}/${ROOM}?debug`);
    await page.waitForSelector('#lobby:not([hidden])');
    await page.fill('#lobby-name', 'Alice');
    await page.click('#lobby-join');
    await page.waitForSelector('#room:not([hidden])');
    await page.setInputFiles('#movie-file', MOVIE);
    await waitFor(page, () => !document.getElementById('stage').hidden && document.getElementById('movie').readyState >= 2, null, 20000);

    const box = await page.locator('#movie-box').boundingBox();
    const top = { x: box.x + box.width / 2, y: box.y + box.height / 4 };
    const bottom = { x: box.x + box.width / 2, y: box.y + box.height - 10 };
    const classes = () => page.evaluate(() => {
      const b = document.getElementById('movie-box');
      return { idle: b.classList.contains('idle'), cursorIdle: b.classList.contains('cursor-idle'), paused: document.getElementById('movie').paused };
    });

    // Paused: the controls show.
    assert.strictEqual((await classes()).idle, false, 'controls show while paused');

    // Started by someone (here from code, with the mouse away): the controls hide a few seconds later.
    await page.mouse.move(box.x + box.width + 50, box.y + box.height + 50);
    await page.evaluate(() => room.sync.toggle());
    await waitFor(page, () => !document.getElementById('movie').paused);
    assert.strictEqual((await classes()).idle, false, 'controls still show just after the start');
    await sleep(HIDE_MS + 700);
    assert.strictEqual((await classes()).idle, true, 'controls hidden a few seconds after the start');
    console.log('controls hide a few seconds after the film starts');

    // The mouse over the upper part of the picture: the cursor shows, the controls stay hidden.
    await page.mouse.move(top.x, top.y);
    await page.mouse.move(top.x + 20, top.y + 10, { steps: 4 });
    let c = await classes();
    assert.deepStrictEqual([c.idle, c.cursorIdle], [true, false], `upper part: cursor back, controls hidden (${JSON.stringify(c)})`);
    await sleep(HIDE_MS + 700);
    assert.strictEqual((await classes()).cursorIdle, true, 'the cursor hides again when the mouse rests');
    console.log('the mouse over the picture shows the cursor, not the controls');

    // The mouse at the bottom: the controls show, and stay while it rests there.
    await page.mouse.move(bottom.x, bottom.y, { steps: 4 });
    c = await classes();
    assert.deepStrictEqual([c.idle, c.cursorIdle], [false, false], `bottom: controls show (${JSON.stringify(c)})`);
    await sleep(HIDE_MS * 2);
    c = await classes();
    assert.deepStrictEqual([c.idle, c.cursorIdle], [false, false], `bottom: controls stay while the mouse rests on them (${JSON.stringify(c)})`);
    console.log('the mouse at the bottom shows the controls and keeps them');

    // Back up: they hide again.
    await page.mouse.move(top.x, top.y, { steps: 4 });
    await sleep(HIDE_MS * 2 + 700); // at most one more check (the mouse was on them) and then the hide
    assert.strictEqual((await classes()).idle, true, 'controls hide once the mouse left them');
    console.log('controls hide again once the mouse moved away');

    // A pause shows them, wherever the mouse is.
    await page.evaluate(() => room.sync.toggle());
    await waitFor(page, () => document.getElementById('movie').paused);
    c = await classes();
    assert.deepStrictEqual([c.idle, c.cursorIdle], [false, false], `paused: controls and cursor show (${JSON.stringify(c)})`);
    await sleep(HIDE_MS + 700);
    assert.strictEqual((await classes()).idle, false, 'controls stay while paused');
    console.log('a pause shows the controls');

    console.log('CONTROLS OK');
  } finally {
    await browser?.close();
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error('CONTROLS FAILED', err);
  process.exit(1);
});

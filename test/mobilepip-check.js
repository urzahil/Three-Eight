// Picture-in-picture of the room on phones (Chromium, with a phone's pointer emulated): the Float button, and leaving
// the browser where the browser offers it, float the person speaking, or the movie when one is loaded; computers get
// none of it.
// Usage: node test/mobilepip-check.js   (server on BASE, default http://localhost:4567, ADMIN_PASSWORD=test-admin-password)
const { chromium } = require('playwright');
const path = require('path');
const assert = require('assert');

const BASE = process.env.BASE || 'http://localhost:4567';
const ADMIN = process.env.ADMIN_PASSWORD || 'test-admin-password';
const MOVIE = path.resolve(__dirname, 'fixtures', 'multi.mkv');
const waitFor = (page, fn, arg, timeout = 15000) => page.waitForFunction(fn, arg, { timeout, polling: 200 });

// A phone: touch only, and no Document PiP. Keeps the handler the page gives to Media Session, which Chrome would
// call when the user leaves the tab.
const PHONE = () => {
  delete window.documentPictureInPicture;
  const mm = window.matchMedia.bind(window);
  window.matchMedia = (q) => {
    if (q === '(pointer: coarse)' || q === '(any-pointer: fine)') return { matches: q === '(pointer: coarse)', media: q, addEventListener() {}, removeEventListener() {} };
    return mm(q);
  };
  const set = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
  window.__pipHandler = null;
  navigator.mediaSession.setActionHandler = (action, fn) => {
    if (action === 'enterpictureinpicture') {
      window.__pipHandler = fn;
      return;
    }
    set(action, fn);
  };
};

async function createRoom(browser, name) {
  const ctx = await browser.newContext();
  const admin = await ctx.newPage();
  await admin.goto(BASE + '/admin');
  await admin.fill('#login-password', ADMIN);
  await admin.click('#login-form button');
  await admin.waitForSelector('#panel:not([hidden])');
  await admin.fill('#create-name', name);
  await admin.fill('#create-password', 'secret');
  await admin.click('#create-form button');
  await admin.waitForSelector(`#rooms a[href$="/${name}"]`);
  await ctx.close();
}

async function join(browser, room, name, init) {
  const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${name} pageerror]`, e.message));
  await page.goto(`${BASE}/${room}?debug`);
  await page.fill('#lobby-name', name);
  await page.fill('#lobby-password', 'secret');
  await page.click('#lobby-join');
  await page.waitForSelector('#room:not([hidden])');
  return page;
}

// What Chrome does when the user leaves: call the handler, with the right to open PiP (a click stands in for it).
async function leaveBrowser(page) {
  await page.evaluate(() => {
    const b = document.createElement('button');
    b.id = '__leave';
    b.style.cssText = 'position:fixed;left:0;top:0;width:40px;height:40px;z-index:99999';
    b.onclick = () => window.__pipHandler();
    document.body.append(b);
  });
  await page.click('#__leave');
  await page.evaluate(() => document.getElementById('__leave').remove());
}

/** Share of non-black pixels of the PiP canvas, and of near-white pixels in the bottom-left name band. */
const canvasStats = (page) => page.evaluate(() => {
  const c = room.roomPip.canvas;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let lit = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 60) lit++;
  return { lit: lit / (d.length / 4), w: c.width, h: c.height };
});

(async () => {
  const browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const room = `mpip-${Date.now().toString(36)}`;
  await createRoom(browser, room);
  const alice = await join(browser, room, 'Alice', PHONE);
  const bob = await join(browser, room, 'Bob');

  console.log('--- a computer gets no automatic PiP');
  assert.strictEqual(await bob.evaluate(() => room.mobilePip), false);
  assert.strictEqual(await bob.isVisible('#t-pip'), false, 'no Float button on a computer');
  assert.strictEqual(await bob.evaluate(() => document.querySelectorAll('[autopictureinpicture]').length), 0);

  console.log('--- a phone: Bob (the only other person) is the one to float');
  assert.strictEqual(await alice.evaluate(() => room.mobilePip), true);
  assert.strictEqual(await alice.isVisible('#t-pip'), true, 'Float button on a phone');
  assert(await alice.evaluate(() => typeof window.__pipHandler === 'function'), 'handler given to Media Session');
  const bobId = await bob.evaluate(() => room.id);
  await waitFor(alice, (id) => room._speakerState.id === id && room.tiles.get(id).video.readyState >= 2, bobId);
  await waitFor(alice, (id) => room.tiles.get(id).video.hasAttribute('autopictureinpicture'), bobId);
  assert.strictEqual(await alice.evaluate(() => document.querySelectorAll('[autopictureinpicture]').length), 1);

  await alice.click('#t-pip');
  await waitFor(alice, () => !!room.roomPip && document.pictureInPictureElement === room.roomPip.proxy, null, 8000);
  await waitFor(alice, () => document.getElementById('t-pip').classList.contains('active'));
  assert.strictEqual(await alice.evaluate(() => document.querySelector('#t-pip use').getAttribute('href')), '#i-pip-exit');
  const cam = await canvasStats(alice);
  console.log('camera in PiP:', cam);
  assert(cam.lit > 0.2, 'the canvas shows Bob\'s camera');

  console.log('--- Bob turns his camera off: his initials and name');
  await bob.click('#t-cam');
  await waitFor(alice, (id) => !room.profileOf(id).video, bobId);
  await new Promise((r) => setTimeout(r, 500));
  const avatar = await canvasStats(alice);
  console.log('avatar in PiP:', avatar);
  assert(avatar.lit > 0.03 && avatar.lit < cam.lit, 'a circle and a name on a dark background');
  await bob.click('#t-cam');

  console.log('--- a movie is loaded: the same PiP switches to it');
  await alice.setInputFiles('#movie-file', MOVIE);
  await waitFor(alice, () => room.player.loaded && document.getElementById('movie').readyState >= 2, null, 20000);
  await waitFor(alice, () => document.getElementById('movie').hasAttribute('autopictureinpicture'));
  assert.strictEqual(await alice.evaluate(() => document.querySelectorAll('[autopictureinpicture]').length), 1);
  assert(await alice.evaluate(() => document.pictureInPictureElement === room.roomPip?.proxy), 'still the same PiP window');
  await alice.evaluate(() => room.sync.play());
  await waitFor(alice, () => !document.getElementById('movie').paused, null, 8000);
  // The PiP pause button reaches the room's movie.
  await new Promise((r) => setTimeout(r, 700));
  await alice.evaluate(() => document.pictureInPictureElement.pause());
  await waitFor(alice, () => room.sync.state.paused, null, 5000);
  console.log('PiP pause paused the room');

  console.log('--- the Float button closes it; the browser asking (automatic PiP) opens it again');
  await alice.click('#t-pip');
  await waitFor(alice, () => !room.roomPip && !document.pictureInPictureElement);
  assert.strictEqual(await alice.evaluate(() => document.querySelectorAll('body > video[aria-hidden]').length), 0, 'proxy removed');
  assert.strictEqual(await alice.evaluate(() => document.getElementById('t-pip').classList.contains('active')), false);
  await leaveBrowser(alice);
  await waitFor(alice, () => !!room.roomPip && document.pictureInPictureElement === room.roomPip.proxy, null, 8000);

  console.log('--- the movie\'s own PiP is open: Float closes it');
  await alice.evaluate(() => room.togglePip()); // closes the room's PiP (opened by the browser)
  await waitFor(alice, () => !room.roomPip && !document.pictureInPictureElement);
  await alice.evaluate(() => document.getElementById('movie').requestPictureInPicture()).catch(() => {});
  if (await alice.evaluate(() => !!document.pictureInPictureElement)) {
    await alice.click('#t-pip');
    await waitFor(alice, () => !document.pictureInPictureElement && !room.roomPip);
  }
  await alice.click('#t-pip');
  await waitFor(alice, () => !!room.roomPip && document.pictureInPictureElement === room.roomPip.proxy, null, 8000);

  console.log('--- leaving the room closes it');
  await alice.click('#t-leave');
  await waitFor(alice, () => !room.roomPip && !document.pictureInPictureElement);
  assert.strictEqual(await alice.evaluate(() => document.querySelectorAll('[autopictureinpicture]').length), 0);

  await browser.close();
  console.log('MOBILE PIP OK');
})().catch((err) => {
  console.error('MOBILE PIP FAILED', err);
  process.exit(1);
});

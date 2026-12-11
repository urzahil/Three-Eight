// Pure helpers of room/util.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { initials, trimUrl, roomFromPath } from '../public/assets/js/room/util.js';

test('initials: by code point, so an emoji is never split', () => {
  assert.equal(initials('Ada Lovelace'), 'AL');
  assert.equal(initials('ada'), 'A');
  assert.equal(initials('😀 Party'), '😀P');
  assert.equal(initials('Bob 🎬'), 'B🎬');
  assert.equal(initials(''), '?');
  assert.equal(initials('   '), '?');
});

test('trimUrl: sentence punctuation after a link is not part of it', () => {
  assert.equal(trimUrl('https://x.org/a.'), 'https://x.org/a');
  assert.equal(trimUrl('https://x.org/a,'), 'https://x.org/a');
  assert.equal(trimUrl('https://x.org/a?!'), 'https://x.org/a');
  assert.equal(trimUrl('https://x.org/a?q=1'), 'https://x.org/a?q=1');
  assert.equal(trimUrl('https://x.org/a)'), 'https://x.org/a', '(see https://x.org/a)');
  assert.equal(trimUrl('https://en.wikipedia.org/wiki/Foo_(bar)'), 'https://en.wikipedia.org/wiki/Foo_(bar)');
  assert.equal(trimUrl('https://en.wikipedia.org/wiki/Foo_(bar)).'), 'https://en.wikipedia.org/wiki/Foo_(bar)');
  assert.equal(trimUrl('https://x.org/'), 'https://x.org/');
});

test('roomFromPath: decodes the room name, and a broken escape gives null instead of throwing', () => {
  assert.equal(roomFromPath('/Movie%20night'), 'Movie night');
  assert.equal(roomFromPath('/'), '');
  assert.equal(roomFromPath('/a/'), 'a');
  assert.equal(roomFromPath('/%ZZ'), null);
  assert.equal(roomFromPath('/%E0%A4%A'), null);
});

test('selectDevice: a device list never shows blank when the device in use is not listed (device off)', async () => {
  const { selectDevice } = await import('../public/assets/js/room/settings.js');
  const fakeSelect = (values) => {
    const sel = {
      options: values.map((value) => ({ value })),
      selectedIndex: -1,
      set value(v) { this.selectedIndex = this.options.findIndex((o) => o.value === v); },
      get value() { return this.options[this.selectedIndex]?.value ?? ''; },
    };
    return sel;
  };
  const sel = fakeSelect(['default', 'usb']);
  selectDevice(sel, 'usb');
  assert.equal(sel.value, 'usb');
  selectDevice(sel, '');
  assert.equal(sel.value, 'default', 'the first entry (the default) instead of nothing');
  const empty = fakeSelect([]);
  selectDevice(empty, 'x');
  assert.equal(empty.selectedIndex, -1);
});

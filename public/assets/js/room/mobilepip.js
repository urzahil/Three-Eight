// Picture-in-picture of the room on phones and tablets: the movie when one is loaded, otherwise the camera of the
// person speaking. Computers keep the movie's PiP button only (room/pip.js).
// Methods of the Room (installed on its prototype by app.js); `this` is the Room.
//
// The toolbar's Float button opens it: a phone browser opens PiP only from a tap (Chrome on Android does not offer
// automatic PiP to a page whose video is not in full screen). The picture is a canvas (see player/compactpip.js) that
// switches between the movie and the speaker without closing.
// Where the browser offers it, it also opens by itself when the user leaves: Chrome asks through the Media Session
// 'enterpictureinpicture' action, and on Safari the `autopictureinpicture` attribute marks the element that may
// float (the movie, or the speaker's own tile).

import { CompactPip } from '../player/compactpip.js';
import { $, store, toast, setIcon, initials, colorFor } from './util.js';

const TICK_MS = 250;
const HOLD_MS = 1500; // the speaker shown stays this long after they stop, before someone else who talks takes over
const MIN_TALK_MS = 300; // someone must talk this long to be shown: a cough does not switch the picture
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';

/** A touch-only device whose browser has the video PiP but not the floating window (Document PiP) of computers. */
export function wantsMobilePip(win = window) {
  const doc = win.document;
  return !!doc.pictureInPictureEnabled
    && !('documentPictureInPicture' in win)
    && win.matchMedia('(pointer: coarse)').matches
    && !win.matchMedia('(any-pointer: fine)').matches;
}

/**
 * Who to show, from who is talking now. `state` is kept between calls: { id, lastSpoke: Map, talkStart: Map }.
 * `people`: the other participants in tile order, each { id, speaking, video }. Returns the id to show, or null.
 */
export function pickSpeaker(state, people, now) {
  const ids = new Set(people.map((p) => p.id));
  for (const id of [...state.talkStart.keys()]) if (!ids.has(id)) state.talkStart.delete(id);
  for (const id of [...state.lastSpoke.keys()]) if (!ids.has(id)) state.lastSpoke.delete(id);
  for (const p of people) {
    if (p.speaking) {
      state.lastSpoke.set(p.id, now);
      if (!state.talkStart.has(p.id)) state.talkStart.set(p.id, now);
    } else state.talkStart.delete(p.id);
  }
  if (state.id && !ids.has(state.id)) state.id = null;
  const holding = state.lastSpoke.has(state.id) && now - state.lastSpoke.get(state.id) < HOLD_MS;
  if (!holding) {
    let best = null;
    for (const p of people) {
      if (p.id === state.id) continue;
      const since = state.talkStart.get(p.id);
      if (since !== undefined && now - since >= MIN_TALK_MS && (!best || since < state.talkStart.get(best))) best = p.id;
    }
    if (best) state.id = best;
  }
  // Nobody has talked yet: someone with their camera on, else anyone.
  if (!state.id) state.id = (people.find((p) => p.video) || people[0])?.id || null;
  return state.id;
}

export class MobilePip {
  _initMobilePip() {
    this.mobilePip = wantsMobilePip();
    $('t-pip').hidden = !this.mobilePip;
    if (!this.mobilePip) return;
    $('t-pip').onclick = () => this.toggleRoomPip();
    this.roomPip = null;
    this._speakerState = { id: null, lastSpoke: new Map(), talkStart: new Map() };
    this._autoPipEl = null;
    this._speakerTimer = setInterval(() => this._tickMobilePip(), TICK_MS);
    try {
      navigator.mediaSession?.setActionHandler('enterpictureinpicture', () => this._openRoomPip());
    } catch {
      /* this browser does not offer automatic PiP */
    }
  }

  /** The people other than us, in tile order, for pickSpeaker. */
  _pipPeople() {
    const out = [];
    for (const [id, t] of this.tiles) {
      if (id === this.id) continue;
      out.push({ id, speaking: t.el.classList.contains('speaking'), video: !!this.profileOf(id).video });
    }
    return out;
  }

  _tickMobilePip() {
    if (this.left) return;
    pickSpeaker(this._speakerState, this._pipPeople(), performance.now());
    // Safari: only one element may float on its own when the user leaves.
    const el = this.player.loaded ? this.player.video : this.tiles.get(this._speakerState.id)?.video || null;
    if (el !== this._autoPipEl) {
      this._autoPipEl?.removeAttribute('autopictureinpicture');
      el?.setAttribute('autopictureinpicture', '');
      this._autoPipEl = el;
    }
  }

  /** The Float button. Must run inside the tap: the browser opens PiP only then. */
  toggleRoomPip() {
    if (this.roomPip) return this._closeRoomPip();
    // The movie's own PiP (its button in the movie controls) is open: the Float button closes it too.
    if (document.pictureInPictureElement) return document.exitPictureInPicture().catch(() => {});
    return this._openRoomPip({ tapped: true });
  }

  /**
   * Opens the room's PiP. Called from the Float button, or by the browser (Media Session) when the user leaves the
   * tab, which also allows opening PiP from here.
   */
  async _openRoomPip({ tapped = false } = {}) {
    if (this.left || this.roomPip || this.compactPip || document.pictureInPictureElement) return;
    this._tickMobilePip();
    const pip = new CompactPip(this.player, {
      subScale: store.get('subScale', 1),
      scene: (ctx, w, h) => !this.player.loaded && this._drawSpeaker(ctx, w, h),
    });
    this.roomPip = pip;
    pip.addEventListener('close', () => {
      if (this.roomPip === pip) this.roomPip = null;
      this._refreshPip();
      this._updatePlaybackState();
    });
    // The PiP play/pause button: the room's movie when there is one; with a camera, keep the picture going.
    pip.addEventListener('userpause', () => {
      if (this.player.loaded && !this.sync.state.paused) this._userAction(() => this.sync.pause());
      pip.resume();
    });
    pip.addEventListener('userplay', () => {
      if (this.player.loaded && this.sync.state.paused) this._userAction(() => this.sync.play());
    });
    try {
      await pip.open();
    } catch (err) {
      console.warn('Could not open picture-in-picture', err);
      pip.close();
      if (this.roomPip === pip) this.roomPip = null; // or the Float button would only ever try to close it
      this._refreshPip();
      if (tapped) toast('Picture-in-picture is not available here.', 'warn');
      return;
    }
    this._refreshPip();
    this._updatePlaybackState(); // the PiP window's play/pause button shows the room's state
  }

  /** The Float button shows whether the room's PiP is open. Called by _refreshPip. */
  _refreshRoomPipButton() {
    const btn = this.mobilePip && $('t-pip');
    if (!btn) return;
    const on = !!this.roomPip && document.pictureInPictureElement === this.roomPip.proxy;
    btn.classList.toggle('active', on);
    setIcon(btn, on ? 'pip-exit' : 'pip');
    btn.title = on ? 'Close the small window' : 'Float the movie, or the person speaking, in a small window';
  }

  _closeRoomPip() {
    this.roomPip?.close();
  }

  /** Leaving the room: no more automatic PiP. */
  _stopMobilePip() {
    if (!this.mobilePip) return;
    clearInterval(this._speakerTimer);
    this._closeRoomPip();
    this._autoPipEl?.removeAttribute('autopictureinpicture');
    this._autoPipEl = null;
    try {
      navigator.mediaSession?.setActionHandler('enterpictureinpicture', null);
    } catch {
      /* not supported */
    }
  }

  /** One frame of the speaker's camera (or their initials) with their name. Always draws: returns true. */
  _drawSpeaker(ctx, w, h) {
    const id = this._speakerState.id;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (!id) {
      ctx.fillStyle = '#fff';
      ctx.font = `600 ${Math.round(h * 0.06)}px ${FONT}`;
      ctx.fillText('No one else is here yet', w / 2, h / 2);
      return true;
    }
    const p = this.profileOf(id);
    const v = this.tiles.get(id)?.video;
    if (p.video && v && v.videoWidth && v.videoHeight && v.readyState >= 2) {
      const scale = Math.min(w / v.videoWidth, h / v.videoHeight);
      const dw = v.videoWidth * scale, dh = v.videoHeight * scale;
      try {
        ctx.drawImage(v, (w - dw) / 2, (h - dh) / 2, dw, dh);
      } catch {
        /* frame not available */
      }
    } else {
      const r = Math.round(h * 0.2);
      ctx.fillStyle = this._avatarColor(id);
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = `600 ${Math.round(r * 0.8)}px ${FONT}`;
      ctx.fillText(initials(p.name), w / 2, h / 2);
    }
    // Name in the bottom-left corner, on a dark band so it reads over any picture.
    const fs = Math.round(h * 0.055);
    ctx.font = `600 ${fs}px ${FONT}`;
    const pad = Math.round(fs * 0.5);
    const tw = ctx.measureText(p.name).width;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(pad, h - pad - fs * 1.6, tw + pad * 2, fs * 1.6);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'left';
    ctx.fillText(p.name, pad * 2, h - pad - fs * 0.8);
    return true;
  }

  /**
   * The tile's avatar colour, read from the CSS palette (a canvas cannot use var()). Remembered per interface style:
   * reading computed styles 30 times a second costs a style recalculation each time.
   */
  _avatarColor(id) {
    const name = /var\((--[\w-]+)\)/.exec(colorFor(id))?.[1];
    if (!name) return '#555';
    const el = document.documentElement;
    const key = `${el.dataset.ui || ''}|${el.className}|${matchMedia('(prefers-color-scheme: light)').matches}|${name}`;
    this._avatarColors ??= new Map();
    let c = this._avatarColors.get(key);
    if (c === undefined) {
      c = getComputedStyle(el).getPropertyValue(name).trim() || '#555';
      if (this._avatarColors.size > 64) this._avatarColors.clear();
      this._avatarColors.set(key, c);
    }
    return c;
  }
}

// Local camera / microphone handling.

const VIDEO_CONSTRAINTS = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } };
// Plugging in a headset can fire 'devicechange' several times in a row: one 'devices' event after it settles.
const DEVICE_CHANGE_DEBOUNCE_MS = 300;
// A device whose new track ends again this soon after being reopened automatically is left closed (no loop).
const REOPEN_COOLDOWN_MS = 10000;

export class LocalMedia extends EventTarget {
  constructor(prefs = {}) {
    super();
    this.audioTrack = null;
    this.videoTrack = null;
    this.micOn = prefs.mic !== false;
    this.camOn = prefs.cam !== false;
    this.deviceIds = { audio: prefs.audioDevice || '', video: prefs.videoDevice || '' };
    this.processing = prefs.processing !== false;
    this.errors = { audio: null, video: null };
    this._reopenedAt = { audio: -Infinity, video: -Infinity };
    // A device plugged in or removed: 'devices' tells the device lists to refill (see devices()).
    this._onDeviceChange = () => {
      clearTimeout(this._deviceTimer);
      this._deviceTimer = setTimeout(() => {
        if (!this.stopped) this.dispatchEvent(new CustomEvent('devices'));
      }, DEVICE_CHANGE_DEBOUNCE_MS);
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', this._onDeviceChange);
  }

  /** `ended`: the device's track ended (unplugged) while it was on; it was replaced, or there is none now. */
  _emit(kind, ended = false) {
    this.dispatchEvent(new CustomEvent('change', { detail: { kind, ended } }));
  }

  _audioConstraints() {
    const c = { echoCancellation: this.processing, noiseSuppression: this.processing, autoGainControl: this.processing };
    if (this.deviceIds.audio) c.deviceId = { exact: this.deviceIds.audio };
    return c;
  }

  _videoConstraints() {
    const c = { ...VIDEO_CONSTRAINTS };
    if (this.deviceIds.video) c.deviceId = { exact: this.deviceIds.video };
    return c;
  }

  /** `fallback`: if the chosen device is gone, open the default one instead of failing. */
  async _get(kind, fallback = true) {
    if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('Camera and microphone need HTTPS.'), { name: 'NotSupportedError' });
    const constraints = kind === 'audio' ? { audio: this._audioConstraints() } : { video: this._videoConstraints() };
    try {
      const s = await navigator.mediaDevices.getUserMedia(constraints);
      return s.getTracks()[0];
    } catch (err) {
      if (fallback && err.name === 'OverconstrainedError' && this.deviceIds[kind]) {
        // Saved device is gone: fall back to the default one.
        this.deviceIds[kind] = '';
        return this._get(kind);
      }
      throw err;
    }
  }

  /**
   * Acquire devices according to the current on/off preferences. A device that is switched off is not
   * requested at all (no permission prompt, no recording indicator); setMic()/setCam() acquire it on demand.
   */
  async init() {
    if (this.micOn || this.camOn) {
      // Ask for both at once so the browser shows a single permission prompt.
      try {
        const s = await navigator.mediaDevices.getUserMedia({
          audio: this.micOn ? this._audioConstraints() : false,
          video: this.camOn ? this._videoConstraints() : false,
        });
        this._adopt('audio', s.getAudioTracks()[0]);
        this._adopt('video', s.getVideoTracks()[0]);
      } catch {
        // Try separately: maybe only one device exists or is allowed.
        if (this.micOn) await this._acquire('audio');
        if (this.camOn) await this._acquire('video');
      }
    }
    // The page may have been left while the permission prompt was open: don't keep the devices then.
    if (this.stopped) {
      this.stop();
      return;
    }
    if (this.audioTrack) this.audioTrack.enabled = this.micOn;
    // No camera came (blocked, missing, busy): show it as off, as setCam() does, so one press turns it on.
    if (!this.videoTrack) this.camOn = false;
    this._watchEnded();
    this._emit('audio');
    this._emit('video');
  }

  /**
   * Keep a track that getUserMedia delivered, or stop it. The settings may have changed while the request was
   * pending (the room's toolbar is live during the permission prompt): after leaving, or with the camera
   * switched off, the track is dropped; if another request already delivered one, so is the extra (unless
   * `replace`, which swaps the current track for the new one). Returns the kept track or null.
   */
  _adopt(kind, t, replace = false) {
    if (!t) return null;
    const prop = kind === 'audio' ? 'audioTrack' : 'videoTrack';
    if (this.stopped || (kind === 'video' && !this.camOn) || (this[prop] && !replace)) {
      t.stop();
      return null;
    }
    if (this[prop]) this[prop].stop();
    this[prop] = t;
    if (kind === 'audio') t.enabled = this.micOn;
    return t;
  }

  async _acquire(kind, replace = false, fallback = true) {
    try {
      const t = await this._get(kind, fallback);
      this.errors[kind] = null;
      return this._adopt(kind, t, replace);
    } catch (err) {
      this.errors[kind] = err;
      return null;
    }
  }

  /**
   * The browser ends a track when its device is unplugged (or taken away). A microphone or camera that is on is
   * then reopened, once per ended track: the saved device if it is still there, else the default one (see _get).
   * Only an ended track does this, never 'devicechange' alone: on iOS, opening a camera ends the one that runs.
   */
  _watchEnded() {
    for (const t of [this.audioTrack, this.videoTrack]) {
      if (t && !t._watched) {
        t._watched = true;
        t.addEventListener('ended', () => {
          if (t === this.videoTrack) {
            this.videoTrack = null;
            this._reopen('video');
          } else if (t === this.audioTrack) {
            this.audioTrack = null;
            this._reopen('audio');
          }
        });
      }
    }
  }

  async _reopen(kind) {
    const on = kind === 'audio' ? this.micOn : this.camOn;
    const now = Date.now();
    // A device whose reopened track ended right away again (it keeps failing) stays closed: no loop.
    if (on && !this.stopped && now - this._reopenedAt[kind] >= REOPEN_COOLDOWN_MS) {
      this._reopenedAt[kind] = now;
      await this._acquire(kind);
    }
    if (kind === 'video' && !this.videoTrack) this.camOn = false; // as before: a camera that is gone is off
    this._watchEnded();
    this._emit(kind, on && !this.stopped); // with the new track (the mesh sends it), or none
  }

  /** The microphone is on and has a track: what the buttons show as "on". */
  get micActive() {
    return this.micOn && !!this.audioTrack;
  }

  /**
   * Mute or unmute, from what the buttons show. Toggling `micOn` itself would be wrong when it is on without a
   * track (access was blocked, or the device was unplugged): the button says "Unmute", and the first press would
   * only switch the preference off.
   */
  toggleMic() {
    return this.setMic(!this.micActive);
  }

  /**
   * Resolves to false if the microphone could not be turned on. A call overtaken by a newer one while it waited
   * for the device resolves to true: the newer call decides, and reports its own failure.
   */
  async setMic(on) {
    const seq = (this._micSeq = (this._micSeq || 0) + 1);
    this.micOn = on;
    if (on && !this.audioTrack) await this._acquire('audio');
    if (this.audioTrack) this.audioTrack.enabled = this.micOn;
    this._watchEnded();
    this._emit('audio');
    if (seq !== this._micSeq) return true;
    return !!this.audioTrack || !on;
  }

  /** Like setMic(): false if the camera could not be turned on, true for a call a newer one overtook. */
  async setCam(on) {
    const seq = (this._camSeq = (this._camSeq || 0) + 1);
    this.camOn = on;
    if (on) {
      if (!this.videoTrack) await this._acquire('video');
      if (seq !== this._camSeq) {
        // Turned off (or on again) meanwhile: _adopt() kept or dropped the track by the current camOn.
        this._watchEnded();
        this._emit('video');
        return true;
      }
      if (!this.videoTrack) this.camOn = false;
    } else if (this.videoTrack) {
      this.videoTrack.stop(); // turn the camera light off
      this.videoTrack = null;
    }
    this._watchEnded();
    this._emit('video');
    return this.camOn === on;
  }

  /**
   * Switch to another microphone or camera. Resolves to false if that device could not be opened: the previous
   * one is then reopened (if that fails too, the device is off). With the camera off, the choice is only
   * remembered for when it is turned on. Switches run one after another.
   */
  setDevice(kind, deviceId) {
    const run = () => this._setDevice(kind, deviceId);
    const done = (this._deviceSwitch || Promise.resolve()).then(run, run);
    this._deviceSwitch = done.catch(() => {});
    return done;
  }

  async _setDevice(kind, deviceId) {
    const prop = kind === 'audio' ? 'audioTrack' : 'videoTrack';
    const old = this[prop];
    const previousId = this.currentDeviceId(kind);
    this.deviceIds[kind] = deviceId;
    let ok = true;
    // A device that is off is only remembered for later: a muted microphone without a track is not opened (no
    // permission prompt, no recording indicator), nor a camera that is off.
    if (!this.stopped && (kind === 'audio' ? this.micOn || !!old : this.camOn)) {
      // Stop the current device before opening the new one: phones (and some drivers) can't run two cameras at
      // once, so opening the new one first fails (NotReadableError on Android) or ends the current one (iOS).
      // Until the new track is in, the stopped one stays in place (no "camera off" flicker for anyone).
      old?.stop();
      await this._acquire(kind, true, false); // no silent fallback to the default device: go back to the previous one
      ok = !this.errors[kind];
      if (!ok) {
        this.deviceIds[kind] = previousId;
        if (old && this[prop] === old) {
          await this._acquire(kind, true);
          if (this[prop] === old) {
            this[prop] = null;
            if (kind === 'video') this.camOn = false;
          }
        }
      }
    }
    this._watchEnded();
    this._emit(kind);
    return ok;
  }

  async setProcessing(on) {
    this.processing = on;
    if (this.audioTrack) {
      try {
        await this.audioTrack.applyConstraints(this._audioConstraints());
      } catch {
        await this.setDevice('audio', this.deviceIds.audio);
      }
    }
  }

  async devices() {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      return {
        audio: list.filter((d) => d.kind === 'audioinput'),
        video: list.filter((d) => d.kind === 'videoinput'),
        output: list.filter((d) => d.kind === 'audiooutput'),
      };
    } catch {
      return { audio: [], video: [], output: [] };
    }
  }

  currentDeviceId(kind) {
    const t = kind === 'audio' ? this.audioTrack : this.videoTrack;
    return t?.getSettings?.().deviceId || this.deviceIds[kind] || '';
  }

  stop() {
    this.stopped = true;
    clearTimeout(this._deviceTimer);
    navigator.mediaDevices?.removeEventListener?.('devicechange', this._onDeviceChange);
    this.audioTrack?.stop();
    this.videoTrack?.stop();
    this.audioTrack = null;
    this.videoTrack = null;
  }
}

// ---- Speakers / headphones -----------------------------------------------------
// Where call audio and the movie play. Chrome, Edge and Firefox can choose (setSinkId); Safari plays through the
// system's output. Chrome lists the outputs once the microphone is allowed; Firefox lists only those picked in its own
// chooser (navigator.mediaDevices.selectAudioOutput, from a click).

/** Can this browser send a media element's sound to a chosen output? */
export function outputSupported(proto = globalThis.HTMLMediaElement?.prototype) {
  return !!proto && 'setSinkId' in proto;
}

// Chrome and Edge list the system's default device twice: once as an extra entry with the id 'default' ("Default -
// Headset"), once under its own id ("Headset"); on Windows also as 'communications' ("Communications - Headset").
const SYSTEM_ENTRIES = ['default', 'communications'];

/**
 * The devices of one kind (MediaDeviceInfo) with each device listed once: [{ id, label, aliases? }]. The 'default'
 * entry stays (it follows the system) and the device it stands for is left out; the 'communications' entry is left
 * out, its device stays. `aliases`: the ids of the entries left out that the kept one stands for, so a choice saved
 * as one of them still shows as that entry. An extra entry is matched to its device by label (the browser names it
 * "<word> - <device's label>", in the browser's language) and, when both have one, by groupId.
 */
export function deviceEntries(devices) {
  const real = devices.filter((d) => !SYSTEM_ENTRIES.includes(d.deviceId));
  const deviceOf = (extra) =>
    extra && real.find((d) => d.deviceId && d.label && extra.label?.endsWith(` - ${d.label}`) && (!extra.groupId || !d.groupId || extra.groupId === d.groupId));
  const def = devices.find((d) => d.deviceId === 'default');
  const comm = devices.find((d) => d.deviceId === 'communications');
  const defDevice = deviceOf(def);
  const commDevice = deviceOf(comm);
  const entries = [];
  for (const d of devices) {
    if (d === defDevice || (d === comm && commDevice)) continue;
    const aliases = [];
    if (d === def && defDevice) aliases.push(defDevice.deviceId);
    if (commDevice && d === (commDevice === defDevice ? def : commDevice)) aliases.push('communications');
    entries.push(aliases.length ? { id: d.deviceId, label: d.label, aliases } : { id: d.deviceId, label: d.label });
  }
  return entries;
}

/** The microphones or cameras as choices [{ id, label, aliases? }], each device once (see deviceEntries). */
export function inputOptions(devices, noun) {
  return deviceEntries(devices).map((e, i) => ({ ...e, label: e.label || `${noun} ${i + 1}` }));
}

/** The value of the choice in `options` that stands for the device `id` (itself, or the entry it was merged into). */
export function optionFor(options, id) {
  return options.find((o) => o.id === id)?.id ?? options.find((o) => o.aliases?.includes(id))?.id ?? id;
}

/**
 * The outputs the browser lists (MediaDeviceInfo of kind 'audiooutput') as choices [{ id, label, aliases? }], each
 * device once (see deviceEntries), the system's default first. The default is '' (setSinkId('') follows the system),
 * labelled as the browser names it ("Default - Speakers") when it lists one. Entries without an id (listed before any
 * permission) are left out.
 */
export function outputOptions(outputs) {
  const entries = deviceEntries(outputs.filter((d) => d.deviceId));
  const def = entries.find((e) => e.id === 'default');
  const list = [def?.aliases ? { id: '', label: def.label || 'System default', aliases: def.aliases } : { id: '', label: def?.label || 'System default' }];
  for (const e of entries) if (e !== def) list.push({ ...e, label: e.label || `Speakers ${list.length}` });
  return list;
}

/**
 * Which output to use for the choice `wanted`, given the choices the browser lists (outputOptions): { id, missing }.
 * The choice itself when it is listed, or when nothing is listed to compare with (Firefox before its chooser was
 * used: setSinkId then says whether it exists); the default when it is not in the list (unplugged), with `missing`.
 */
export function pickOutput(wanted, options) {
  if (!wanted) return { id: '', missing: false };
  const ids = options.flatMap((o) => [o.id, ...(o.aliases || [])]).filter(Boolean);
  if (!ids.length || ids.includes(wanted)) return { id: wanted, missing: false };
  return { id: '', missing: true };
}

/**
 * The output that attached media elements play through. `wanted` is the choice (from Settings), `id` the output in
 * use: the choice, or the default ('') while the choice cannot be used. Events: 'change' (id changed), 'fallback'
 * (the choice could not be used, the default plays instead). Changes run one after another.
 */
export class AudioOutput extends EventTarget {
  constructor(wanted = '') {
    super();
    this.wanted = typeof wanted === 'string' ? wanted : '';
    this.id = '';
    this.elements = new Set();
    this._queue = Promise.resolve();
  }

  static get supported() {
    return outputSupported();
  }

  /** Firefox: the browser's own chooser lists the outputs. */
  static get canChoose() {
    return !!navigator.mediaDevices?.selectAudioOutput;
  }

  _run(fn) {
    const done = this._queue.then(fn, fn);
    this._queue = done.catch(() => {});
    return done;
  }

  /** Play `el` through the output in use, now and after every change. */
  attach(el) {
    if (this.elements.has(el)) return this._queue;
    this.elements.add(el);
    return this._run(async () => {
      if (!this.id || !this.elements.has(el)) return;
      try {
        await el.setSinkId(this.id);
      } catch (err) {
        await this._fallBack(err);
      }
    });
  }

  detach(el) {
    this.elements.delete(el);
  }

  /** The choice from Settings ('' = the system's default). Resolves to true if it is in use. */
  choose(id) {
    const wanted = typeof id === 'string' ? id : '';
    this.wanted = wanted;
    return this._run(() => this._use(wanted));
  }

  /** At start and after a device change: use the choice if the browser lists it (again), else the default. */
  refresh(options) {
    return this._run(() => {
      const { id, missing } = pickOutput(this.wanted, options);
      return missing ? this._fallBack(null) : this._use(id);
    });
  }

  async _use(id) {
    if (id === this.id) return true;
    try {
      await Promise.all([...this.elements].map((el) => el.setSinkId(id)));
    } catch (err) {
      if (!id) {
        console.warn('the default audio output was refused:', err.name || err); // nothing to fall back to
        return false;
      }
      return this._fallBack(err);
    }
    this.id = id;
    this.dispatchEvent(new CustomEvent('change'));
    return true;
  }

  /** The choice cannot be used (NotFoundError: unplugged; NotAllowedError: not exposed to this page): the default. */
  async _fallBack(err) {
    if (err) console.warn('audio output not available:', err.name || err);
    await Promise.allSettled([...this.elements].map((el) => el.setSinkId('')));
    const changed = this.id !== '';
    this.id = '';
    if (changed) this.dispatchEvent(new CustomEvent('change'));
    this.dispatchEvent(new CustomEvent('fallback'));
    return false;
  }
}

// ---- Screen sharing ---------------------------------------------------------
// The browser's own picker chooses what is shared: the entire screen, one window (an app) or a tab.
// Video only: an audio track the browser hands over anyway is stopped at once.
const SCREEN_CONSTRAINTS = {
  video: { frameRate: { ideal: 15, max: 30 }, width: { max: 1920 }, height: { max: 1080 } },
  audio: false,
  selfBrowserSurface: 'exclude', // not this tab: it would show the call inside itself
  surfaceSwitching: 'include',
  monitorTypeSurfaces: 'include',
};

export class ScreenShare extends EventTarget {
  constructor() {
    super();
    this.track = null;
    this.pending = false; // the picker is open
    this.stopped = false;
  }

  static get supported() {
    return !!navigator.mediaDevices?.getDisplayMedia;
  }

  get active() {
    return !!this.track;
  }

  _emit() {
    this.dispatchEvent(new CustomEvent('change'));
  }

  /** Open the picker (needs a user gesture). Resolves to the track, or null if the share was dropped meanwhile. */
  async start() {
    if (this.track || this.pending || this.stopped) return this.track;
    this.pending = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia(SCREEN_CONSTRAINTS);
    } finally {
      this.pending = false;
    }
    for (const t of stream.getAudioTracks()) t.stop();
    const t = stream.getVideoTracks()[0];
    if (!t || this.stopped || this.track) {
      t?.stop();
      return this.track;
    }
    try {
      t.contentHint = 'detail'; // keep text sharp
    } catch {
      /* not supported */
    }
    // The browser's own "Stop sharing" button ends the track.
    t.addEventListener('ended', () => {
      if (this.track === t) this.stop();
    });
    this.track = t;
    this._emit();
    return t;
  }

  stop() {
    const t = this.track;
    if (!t) return;
    this.track = null;
    t.stop();
    this._emit();
  }

  /** Leaving the room: stop, and refuse a picker that is still open. */
  destroy() {
    this.stopped = true;
    this.stop();
  }
}

// ---- Audio level metering (speaking indicators) ---------------------------
let ctx = null;
export function audioContext() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}

/** Leaving the room: close the shared AudioContext (its audio thread runs until then). A later call makes a new one. */
export function closeAudioContext() {
  const c = ctx;
  ctx = null;
  c?.close?.().catch(() => {});
}

/** Calls cb(level 0..1) ~15 times a second. Returns a stop function. */
export function watchLevel(track, cb) {
  const ac = audioContext();
  if (!ac || !track) return () => {};
  let src;
  try {
    src = ac.createMediaStreamSource(new MediaStream([track]));
  } catch {
    return () => {};
  }
  const an = ac.createAnalyser();
  an.fftSize = 512;
  src.connect(an);
  const buf = new Uint8Array(an.fftSize);
  const timer = setInterval(() => {
    an.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    cb(Math.min(1, Math.sqrt(sum / buf.length) * 4));
  }, 66);
  return () => {
    clearInterval(timer);
    try {
      src.disconnect();
    } catch {
      /* ignore */
    }
  };
}

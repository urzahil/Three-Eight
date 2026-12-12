// MoviePlayer: plays a local file, chooses between native playback and the
// MSE remuxer, and exposes audio / subtitle track selection.

import { MkvDemuxer } from './mkv.js';
import { Mp4Demuxer } from './mp4.js';
import { MseEngine, SHIFT, mseAvailable, mseSupports } from './mse.js';
import { NativeCaptions, SubtitleRenderer, closeGaps, normalizeEmbeddedCue, parseSubtitleFile, sortCues } from './subtitles.js';
import { humanCodec } from './codecs.js';

const LANG_NAMES = (() => {
  try {
    return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' });
  } catch {
    return null;
  }
})();

const ISO2 = { eng: 'en', ita: 'it', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es', por: 'pt', jpn: 'ja', chi: 'zh', zho: 'zh', kor: 'ko', rus: 'ru', dut: 'nl', nld: 'nl', swe: 'sv', nor: 'no', dan: 'da', fin: 'fi', pol: 'pl', cze: 'cs', ces: 'cs', hun: 'hu', gre: 'el', ell: 'el', tur: 'tr', ara: 'ar', heb: 'he', hin: 'hi', tha: 'th', vie: 'vi', ukr: 'uk', rum: 'ro', ron: 'ro', bul: 'bg', hrv: 'hr', srp: 'sr', slv: 'sl', slo: 'sk', slk: 'sk', ind: 'id', may: 'ms', msa: 'ms', cat: 'ca', baq: 'eu', eus: 'eu', glg: 'gl', ice: 'is', isl: 'is', per: 'fa', fas: 'fa' };

export function languageName(code) {
  if (!code || code === 'und') return '';
  const c = ISO2[code] || code;
  try {
    return (LANG_NAMES && LANG_NAMES.of(c)) || code;
  } catch {
    return code;
  }
}

function trackLabel(t, n, kind) {
  const lang = languageName(t.language);
  const parts = [];
  if (t.name) parts.push(t.name);
  if (lang && !(t.name || '').toLowerCase().includes(lang.toLowerCase())) parts.push(lang);
  if (kind === 'audio') {
    const codec = humanCodec(t.codecString) || (t.codecId || '').replace(/^A_/, '');
    const ch = t.channels ? (t.channels === 6 ? '5.1' : t.channels === 8 ? '7.1' : t.channels === 2 ? 'stereo' : t.channels === 1 ? 'mono' : `${t.channels}ch`) : '';
    const tech = [codec, ch].filter(Boolean).join(' ');
    if (tech) parts.push(tech);
  }
  if (kind === 'subtitle' && t.isForced) parts.push('forced');
  return parts.length ? parts.join(' · ') : `Track ${n}`;
}

// Close gaps for cues without durations (end = next start).
async function openDemuxer(file) {
  try {
    if (await MkvDemuxer.probe(file)) return await MkvDemuxer.open(file);
    if (await Mp4Demuxer.probe(file)) return await Mp4Demuxer.open(file);
  } catch (err) {
    if (err?.remote) throw err; // a failed download is not an unknown container
    console.warn('Could not parse container, falling back to native playback:', err);
  }
  return null;
}

/**
 * Containers that no browser plays, recognised by their first bytes: a message saying so (and how to convert the film)
 * instead of the browser's own "cannot play" error after it tried.
 */
async function unsupportedContainer(file) {
  let b;
  try {
    b = new Uint8Array(await file.slice(0, 192).arrayBuffer());
  } catch (err) {
    if (err?.remote) throw err;
    return '';
  }
  const ascii = (from, to) => String.fromCharCode(...b.subarray(from, to));
  let format = '';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ') format = 'AVI';
  else if (b[0] === 0x30 && b[1] === 0x26 && b[2] === 0xb2 && b[3] === 0x75) format = 'WMV';
  else if (ascii(0, 3) === 'FLV') format = 'FLV';
  else if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0xba) format = 'MPEG';
  else if (ascii(0, 4) === '.RMF') format = 'RealMedia';
  else if (b.length > 188 && b[0] === 0x47 && b[188] === 0x47) format = 'MPEG-TS';
  if (!format) return '';
  return `${format} files can't be played in a browser. Convert the film to MP4 or MKV (H.264 video, AAC audio), for example with HandBrake or ffmpeg, and open that copy.`;
}

function nativeContainerSupport(file, demux) {
  const v = document.createElement('video');
  const name = file.name.toLowerCase();
  if (demux?.container === 'matroska') {
    if (demux.docType === 'webm') return v.canPlayType('video/webm') !== '';
    return v.canPlayType('video/x-matroska') !== '' || v.canPlayType('video/mkv') !== '';
  }
  if (demux?.container === 'mp4') return v.canPlayType(name.endsWith('.mov') ? 'video/quicktime' : 'video/mp4') !== '' || v.canPlayType('video/mp4') !== '';
  return true; // unknown container: let the browser try
}

export class MoviePlayer extends EventTarget {
  constructor(video, overlay) {
    super();
    this.video = video;
    this.overlay = overlay;
    this.renderer = new SubtitleRenderer(overlay, video);
    this.nativeCaptions = new NativeCaptions(video);
    this.file = null;
    this.demux = null;
    this.engine = null;
    this.mode = null;
    this.audioIndex = 0;
    this.subtitleId = null;
    this.subtitles = new Map(); // id -> {id, label, cues, source, progress, unsupported}
    this._raf = 0;
    this._loadToken = 0;
    this.video.controls = false;
    this.video.playsInline = true;
    this.video.preload = 'auto';
    for (const ev of ['play', 'pause', 'seeking', 'seeked', 'waiting', 'playing', 'ended', 'timeupdate', 'ratechange', 'volumechange', 'loadedmetadata', 'canplay', 'durationchange']) {
      video.addEventListener(ev, () => this.dispatchEvent(new Event(ev)));
    }
    video.addEventListener('error', () => this._onVideoError());
    // The overlay can live in a Document Picture-in-Picture window while the
    // main tab is hidden (its rAF stops), so frames follow the overlay's window.
    this._runLoop = () => this.kickRenderLoop(); // one callback for every frame, not a new closure each time
    document.addEventListener('visibilitychange', this._runLoop);
    // While paused the loop rests: the text changes only when the picture moves (a seek) or playback resumes.
    for (const ev of ['play', 'playing', 'pause', 'seeking', 'seeked', 'loadeddata']) video.addEventListener(ev, this._runLoop);
    this.kickRenderLoop();
  }

  /**
   * (Re)start the subtitle render loop on the window that owns the overlay. It draws the current text once, then
   * keeps running only while a film with subtitles plays: paused, or without subtitles, it is kicked again by the
   * video's events (play, seek), a change of subtitles or delay (_showCues), or the overlay moving to another window.
   */
  kickRenderLoop() {
    this._stopRenderLoop();
    if (!this.file) return;
    const run = this._runLoop;
    try {
      this.renderer.update(this.time);
    } catch (err) {
      console.warn('Subtitle render failed', err);
    }
    const win = this.overlay.ownerDocument.defaultView;
    this._renderWin = win; // the window the loop follows (the floating window while the movie is in it)
    if (!this.renderer.cues.length || (this.video.paused && !this.video.seeking)) return;
    if (win && typeof win.requestAnimationFrame === 'function' && win.document.visibilityState === 'visible') {
      this._rafWin = win;
      this._raf = win.requestAnimationFrame(run);
      this._frameTimer = setTimeout(run, 250); // safety net if that window goes away
    } else {
      this._frameTimer = setTimeout(run, 100);
    }
  }

  _stopRenderLoop() {
    if (this._rafWin) this._rafWin.cancelAnimationFrame(this._raf);
    this._rafWin = null;
    clearTimeout(this._frameTimer);
    this._frameTimer = 0;
  }

  /** 'hidden' | 'showing': how the native caption track (used by system PiP) is displayed. */
  setNativeCaptionsMode(mode) {
    this.nativeCaptions.setMode(mode);
  }

  _showCues(immediate = false) {
    const s = this.subtitleId ? this.subtitles.get(this.subtitleId) : null;
    const cues = s ? s.cues : [];
    this.renderer.setCues(cues);
    this.nativeCaptions.set(cues, this.renderer.delay + (this.mode === 'mse' ? SHIFT : 0), immediate);
    this.kickRenderLoop(); // the loop may be resting (paused, or there were no cues)
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  get loaded() {
    return !!this.file && this.mode != null;
  }

  get time() {
    const t = this.video.currentTime || 0;
    return this.mode === 'mse' ? Math.max(0, t - SHIFT) : t;
  }

  get duration() {
    const d = this.demux?.duration;
    if (d && Number.isFinite(d)) return d;
    const vd = this.video.duration;
    if (!Number.isFinite(vd)) return 0;
    return this.mode === 'mse' ? Math.max(0, vd - SHIFT) : vd;
  }

  get paused() {
    return this.video.paused;
  }

  get ended() {
    return this.video.ended;
  }

  /** Buffered ranges in movie time. */
  get buffered() {
    const b = this.video.buffered;
    const off = this.mode === 'mse' ? SHIFT : 0;
    const out = [];
    for (let i = 0; i < b.length; i++) out.push([Math.max(0, b.start(i) - off), b.end(i) - off]);
    return out;
  }

  async play() {
    return this.video.play();
  }

  pause() {
    this.video.pause();
  }

  seek(t) {
    const d = this.duration;
    const clamped = Math.max(0, d ? Math.min(t, d - 0.05) : t);
    this._ownSeek = clamped;
    this.video.currentTime = this.mode === 'mse' ? clamped + SHIFT : clamped;
  }

  /**
   * Is the element at the position our own code last asked for (a seek, or where a (re)start began)? A 'seeking'
   * event elsewhere came from the browser's own controls (system PiP, iPhone full screen, Firefox's PiP window).
   */
  atOwnSeek() {
    return this._ownSeek != null && Math.abs(this.time - this._ownSeek) < 0.3;
  }

  /** Are the browser's own controls in front of the user (where they can seek without us)? */
  get systemControls() {
    const v = this.video;
    if (typeof document === 'undefined') return false;
    // Firefox has no PiP API for pages, but its own PiP window has a seek bar.
    return document.pictureInPictureElement === v || this.nativeCaptions.systemFullscreen || !('pictureInPictureEnabled' in document);
  }

  set playbackRate(r) {
    this.video.playbackRate = r;
  }

  get playbackRate() {
    return this.video.playbackRate;
  }

  get info() {
    if (!this.file) return null;
    return {
      name: this.file.name,
      size: this.file.size,
      duration: this.duration,
      mode: this.mode,
      audioTracks: this.audioTracks,
      subtitleTracks: [...this.subtitles.values()].map((s) => ({ id: s.id, label: s.label, source: s.source, progress: s.progress, unsupported: s.unsupported, waiting: !!s.idle })),
      audioIndex: this.audioIndex,
      subtitleId: this.subtitleId,
    };
  }

  unload() {
    this._loadToken++;
    this.extractAbort?.abort();
    this.extracting = null;
    this.engine?.destroy();
    this.engine = null;
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
    this.video.removeAttribute('src');
    this.video.load();
    this.file?.close?.(); // remote files: stop downloading
    this.file = null;
    this._emit('unloaded'); // not 'unload': Chrome treats any listener by that name as a page-unload listener (Permissions-Policy "unload")
    this.demux = null;
    this.mode = null;
    for (const [id, s] of this.subtitles) if (s.source === 'embedded') this.subtitles.delete(id);
    this.renderer.setCues([]);
    this.renderer.update(0); // clear the lines on screen: the loop stops with no film
    this._stopRenderLoop();
    this.nativeCaptions.clear();
    this._emit('tracks');
  }

  async load(file, { audioIndex = 0, startTime = 0 } = {}) {
    this.unload();
    const token = ++this._loadToken;
    this.file = file;
    this.kickRenderLoop();
    this.triedModes = new Set();
    this.diagnosed = false;
    this.sessionRetried = false;
    this._emit('status', { text: file.peerOnly ? 'Connecting to your friend…' : file.remote ? 'Connecting to Google Drive…' : 'Reading file…' });
    const demux = await openDemuxer(file);
    if (token !== this._loadToken) return;
    if (!demux) {
      const why = await unsupportedContainer(file);
      if (token !== this._loadToken) return;
      if (why) throw Object.assign(new Error(why), { userMessage: why, permanent: true });
    }
    this.demux = demux;
    this.videoTrack = demux?.tracks.find((t) => t.type === 'video' && t.codecString) || null;
    const audio = demux ? demux.tracks.filter((t) => t.type === 'audio') : [];
    this.audioTrackList = audio;
    this.nativeAudioApi = 'audioTracks' in HTMLMediaElement.prototype;
    const mseOk = mseAvailable() && this.videoTrack && mseSupports(this.videoTrack.mime);
    this.audioTracks = audio.map((t, i) => {
      const mseSupported = !!t.mime && mseSupports(t.mime);
      // `supported` is what the current mode can play; `mseSupported` stays what the built-in player can.
      return { index: i, label: trackLabel(t, i + 1, 'audio'), supported: mseSupported, mseSupported, codec: humanCodec(t.codecString) || t.codecId || '' };
    });
    this.mseOk = !!mseOk;
    if (audioIndex >= audio.length) audioIndex = 0;
    this.audioIndex = audioIndex;

    const nativeOk = nativeContainerSupport(file, demux);
    const needSwitching = audio.length > 1 && !this.nativeAudioApi;
    let mode = 'native';
    if (mseOk && (!nativeOk || needSwitching)) mode = 'mse';
    if (file.swarm && mseOk) {
      // Pieces that come from friends can't feed a <video src>: the remuxer reads them through the swarm.
      mode = 'mse';
    } else if (file.swarm && file.peerOnly) {
      throw Object.assign(new Error('This browser can’t stream a movie from a friend’s copy. Use your own copy of the file instead.'), { remote: true, permanent: true });
    } else if (file.swarm) {
      // No MSE (old iOS): a Drive film plays natively from our server, without sharing.
      file.swarm.dispose();
    } else if (file.remote && !file.nativeUrl) {
      // The <video> element can't send the headers this file needs, so only our own reader can fetch it.
      if (!mseOk) throw new Error('This file can only be streamed with the built-in player, which your browser cannot use for it.');
      mode = 'mse';
    }
    if (!mseOk && needSwitching) {
      // Can't remux: only the default track will play natively.
      this.audioTracks.forEach((t, i) => {
        if (i === 0) {
          t.supported = true; // the default track plays natively
        } else {
          t.supported = false;
          t.note = 'switching unavailable';
        }
      });
      this.audioIndex = 0;
    }

    // Subtitle tracks from the container.
    if (demux) {
      let n = 0;
      for (const t of demux.tracks.filter((x) => x.type === 'subtitle')) {
        n++;
        const id = `e${t.id}`;
        this.subtitles.set(id, { id, label: trackLabel(t, n, 'subtitle'), cues: [], source: 'embedded', progress: t.subFormat ? 0 : 1, unsupported: t.subFormat ? null : t.unsupported, format: t.subFormat, idle: !!(file.remote && t.subFormat) });
      }
    }

    // Errors while the film first opens are handled here, awaited, rather than by the element's error listener:
    // load() resolves once the film plays (in whichever mode worked) and rejects when none does, so the caller
    // never announces a film that cannot play.
    this._recovering = token; // the film whose errors are being handled; a stale recovery cannot clear it
    try {
      if (!(await this._start(mode, startTime)) && token === this._loadToken) {
        const fatal = await this._recover(startTime);
        if (fatal) throw Object.assign(new Error(fatal.text), { userMessage: fatal.text, permanent: fatal.long });
      }
    } finally {
      if (this._recovering === token) this._recovering = null;
    }
    if (token !== this._loadToken) return;
    this._emit('tracks');
    this._extractSubtitles(token);
  }

  /** Start playing the film in `mode`. Resolves false when the element reported an error instead of loading. */
  async _start(mode, startTime) {
    // Swapping the source pauses the element; let listeners know it's not the user.
    this._emit('reloading');
    this.engine?.destroy();
    this.engine = null;
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.mode = mode;
    this._ownSeek = startTime || 0; // the element starts there: not a seek by the user
    this.triedModes = this.triedModes || new Set();
    this.triedModes.add(mode);
    if (mode === 'native' && this.file.remote && this.file.prepareNative) {
      // The <video> element authenticates with a cookie that has to be in place before it asks for the file.
      const loadToken = this._loadToken;
      try {
        await this.file.prepareNative();
      } catch {
        /* the element's own request will fail the same way and the error handling takes over */
      }
      if (loadToken !== this._loadToken) return false; // another film was loaded (or this one unloaded) meanwhile
    }
    let endWait;
    const metadata = new Promise((resolve) => {
      let timer;
      const done = (ok) => {
        clearTimeout(timer);
        this.video.removeEventListener('loadedmetadata', loaded);
        this.video.removeEventListener('error', failed);
        resolve(ok);
      };
      const loaded = () => done(true);
      const failed = () => done(false);
      this.video.addEventListener('loadedmetadata', loaded);
      this.video.addEventListener('error', failed);
      timer = setTimeout(loaded, 15000); // slow, not failed: carry on and let a later error take over
      endWait = failed;
    });
    try {
      return await this._startIn(mode, startTime, metadata);
    } finally {
      endWait(); // a start that threw (engine.start) must not leave the listeners and the 15 s timer behind
    }
  }

  async _startIn(mode, startTime, metadata) {
    if (mode === 'native') {
      if (this.file.remote) this.video.src = this.file.nativeUrl; // the browser streams it by itself
      else {
        this.objectUrl = URL.createObjectURL(this.file);
        this.video.src = this.objectUrl;
      }
      // The element picks its own audio decoder: every track counts as playable when it can be selected (or is the only one).
      if (this.nativeAudioApi || this.audioTracks.length <= 1) for (const t of this.audioTracks) t.supported = true;
      if (!(await metadata)) return false;
      if (startTime) this.video.currentTime = startTime;
      this._applyNativeAudio();
      for (const tt of this.video.textTracks || []) if (tt !== this.nativeCaptions.track) tt.mode = 'disabled';
    } else {
      const engine = new MseEngine(this.video, this.demux);
      this.engine = engine;
      engine.addEventListener('error', (e) => this._onEngineError(e.detail));
      const at = this.audioTrackList[this.audioIndex];
      // The built-in player can only use tracks it supports itself, whatever native playback could do.
      for (const t of this.audioTracks) t.supported = t.mseSupported;
      const audio = at && this.audioTracks[this.audioIndex]?.mseSupported ? at : null;
      this.mseAudio = audio;
      await engine.start(this.videoTrack, audio, startTime);
      if (!(await metadata)) return false;
      if (this.audioTrackList.length && !audio) this._emit('notice', { text: 'This audio track cannot be played in your browser — playing without sound.' });
    }
    this._emit('status', { text: '' });
    this._showCues(true); // native caption times depend on the mode
    this._emit('modechange', { mode });
    return true;
  }

  _applyNativeAudio() {
    const at = this.video.audioTracks;
    if (!at || !at.length) return;
    for (let i = 0; i < at.length; i++) at[i].enabled = i === this.audioIndex;
  }

  async setAudioTrack(index) {
    if (index === this.audioIndex && this.loaded) return;
    this.audioIndex = index;
    if (!this.loaded) return;
    const token = this._loadToken; // another film loaded (or this one unloaded) while waiting: leave it alone
    if (this.mode === 'native') {
      this._applyNativeAudio();
    } else {
      const t = this.audioTrackList[index];
      const supported = t && this.audioTracks[index]?.mseSupported;
      const wasPaused = this.video.paused;
      const time = this.time;
      if (supported && this.mseAudio && this.engine && (await this.engine.setAudioTrack(t))) {
        if (token !== this._loadToken) return;
        this.mseAudio = t;
      } else {
        if (token !== this._loadToken) return;
        // Different set of source buffers: rebuild the pipeline.
        await this._start('mse', time);
        if (token !== this._loadToken) return;
        if (!wasPaused) this.video.play().catch(() => {});
      }
      if (!supported && this.mseAudio) this._emit('notice', { text: 'This audio track cannot be played in your browser — playing without sound.' });
    }
    this._emit('tracks');
  }

  setSubtitle(id) {
    this.subtitleId = id;
    if (this.extracting && this.extracting.id !== id) this._cancelExtract();
    if (id && this.file?.remote) this._extractTrack(id);
    this._showCues(true);
    this._emit('tracks');
  }

  set subtitleDelay(v) {
    this.renderer.delay = v;
    this.renderer.key = null;
    this._showCues();
  }

  get subtitleDelay() {
    return this.renderer.delay;
  }

  /** Add an external subtitle file (text): 'external' if the room shares it, 'private' if only we see it. Returns its id. */
  addExternalSubtitle(id, name, text, source = 'external') {
    if (this.subtitles.has(id)) return id;
    const cues = parseSubtitleFile(name, text);
    const label = name.replace(/\.(srt|vtt|ass|ssa|sub|txt)$/i, '');
    this.subtitles.set(id, { id, label, cues, source, progress: 1 });
    if (this.subtitleId === id) this._showCues(true);
    this._emit('tracks');
    return id;
  }

  /** Forget an external or private subtitle file (no longer shared, or the room moved on to another movie). */
  removeExternalSubtitle(id) {
    const source = this.subtitles.get(id)?.source;
    if (source !== 'external' && source !== 'private') return;
    this.subtitles.delete(id);
    if (this.subtitleId === id) this._showCues(true);
    this._emit('tracks');
  }

  async _extractSubtitles(token) {
    const pending = [...this.subtitles.values()].filter((s) => s.source === 'embedded' && s.format);
    if (!pending.length || !this.demux) return;
    // Streaming: every request counts, so a track is only read once it is selected (see _extractTrack).
    if (this.file.remote) return;
    const remote = false;
    this.extractAbort = new AbortController();
    const byId = new Map(pending.map((s) => [Number(s.id.slice(1)), s]));
    let lastEmit = 0;
    let skipped = [];
    try {
      skipped = await this.demux.extractSubtitles(
        (trackId, cues) => {
          const s = byId.get(trackId);
          if (!s) return;
          for (const c of cues) {
            const n = normalizeEmbeddedCue(s.format, c);
            if (n) s.cues.push(n);
          }
          s.cues = sortCues(s.cues);
          if (this.subtitleId === s.id) this._showCues();
        },
        (p) => {
          for (const s of pending) s.progress = p;
          const now = performance.now();
          if (now - lastEmit > 500 || p >= 1) {
            lastEmit = now;
            this._emit('tracks');
          }
        },
        this.extractAbort.signal,
        { remote },
      ) || [];
    } catch (err) {
      console.warn('Subtitle extraction failed', err);
    }
    if (token !== this._loadToken) return;
    for (const s of pending) {
      s.progress = 1;
      closeGaps(s);
      s.complete = !s.unsupported;
    }
    if (this.subtitleId && byId.has(Number(this.subtitleId.slice(1)))) this._showCues(true);
    this._emit('tracks');
  }

  _cancelExtract() {
    const cur = this.extracting;
    if (!cur) return;
    this.extracting = null;
    cur.ctl.abort(); // _extractTrack resets the track when it notices
  }

  /**
   * Streaming: read one embedded subtitle track, only when it is selected. Sequential, with a pause
   * between downloads, so a long track trickles in instead of bursting requests at the server.
   */
  async _extractTrack(id) {
    const s = this.subtitles.get(id);
    if (!s || s.source !== 'embedded' || !s.idle || !this.demux) return;
    if (this.cueGate && !s.gated) {
      // Ask the room first (cues from a friend who has the track), and read it ourselves only if nobody has it.
      s.gated = true;
      const token = this._loadToken;
      try {
        await this.cueGate(id);
      } catch {
        /* extract it ourselves */
      }
      s.gated = false;
      if (token !== this._loadToken || this.subtitleId !== id || !s.idle) return; // installed meanwhile, or no longer wanted
    }
    this._cancelExtract();
    s.idle = false;
    s.progress = 0;
    s.cues = [];
    const token = this._loadToken;
    const ctl = new AbortController();
    this.extractAbort = ctl;
    const me = (this.extracting = { id, ctl });
    let skipped = [];
    let failure = null;
    let lastEmit = 0;
    this._emit('tracks');
    try {
      skipped = await this.demux.extractSubtitles(
        (trackId, cues) => {
          if (ctl.signal.aborted) return;
          for (const c of cues) {
            const n = normalizeEmbeddedCue(s.format, c);
            if (n) s.cues.push(n);
          }
          s.cues = sortCues(s.cues);
          if (this.subtitleId === s.id) this._showCues();
        },
        (p) => {
          s.progress = p;
          const now = performance.now();
          if (now - lastEmit > 500) {
            lastEmit = now;
            this._emit('tracks');
          }
        },
        ctl.signal,
        { remote: true, only: Number(id.slice(1)), pace: 150 },
      ) || [];
    } catch (err) {
      failure = err;
    }
    if (token !== this._loadToken) return;
    if (this.extracting === me) this.extracting = null;
    if (ctl.signal.aborted && s.complete) {
      // installCues() stopped us: it filled the track with a friend's cues, which stay.
    } else if (ctl.signal.aborted) {
      // Another subtitle was chosen meanwhile: forget the partial result, a later selection starts over.
      s.idle = true;
      s.progress = 0;
      s.cues = [];
    } else if (failure) {
      console.warn('Subtitle extraction failed', failure);
      s.progress = 1;
      s.unsupported = 'could not be loaded';
      this._emit('notice', { text: failure.remote ? failure.message : 'Could not read the embedded subtitles.', long: !!failure.blocked });
    } else if (skipped.length) {
      s.progress = 1;
      s.unsupported = 'not available when streaming';
      this._emit('notice', { text: `Subtitles \u201c${s.label}\u201d aren\u2019t available for you yet, they appear once someone in the room has loaded them. Or add an .srt and load it from the subtitle menu.` });
    } else {
      s.progress = 1;
      closeGaps(s);
      s.complete = true;
    }
    if (this.subtitleId === id) this._showCues(true);
    this._emit('tracks');
  }

  /** Embedded subtitle tracks that are completely extracted here (ids like 'e3'): what we can give friends. */
  completeSubtitles() {
    return [...this.subtitles.values()].filter((s) => s.source === 'embedded' && s.complete && !s.unsupported).map((s) => s.id);
  }

  /** The cues of a complete embedded track, in the player's own format. */
  subtitleCues(id) {
    const s = this.subtitles.get(id);
    return s && s.source === 'embedded' && s.complete && !s.unsupported ? s.cues.map((c) => (c.top ? { start: c.start, end: c.end, text: c.text, top: true } : { start: c.start, end: c.end, text: c.text })) : null;
  }

  isEmbeddedTrack(id) {
    return this.subtitles.get(id)?.source === 'embedded';
  }

  /** Is this embedded track one that a friend's cues could fill in (selectable but not loaded here)? */
  needsCues(id) {
    const s = this.subtitles.get(id);
    return !!s && s.source === 'embedded' && !s.complete && !!s.format;
  }

  /**
   * Cues for an embedded track that a friend extracted: the track becomes complete, selectable, and shown if
   * selected. A running on-demand extraction of it is stopped.
   */
  installCues(id, cues) {
    const s = this.subtitles.get(id);
    if (!s || s.source !== 'embedded' || !this.file) return false;
    if (this.extracting?.id === id) this._cancelExtract();
    s.cues = sortCues(cues.map((c) => ({ ...c })));
    s.progress = 1;
    s.idle = false;
    s.unsupported = null;
    s.complete = true;
    if (this.subtitleId === id) this._showCues(true);
    this._emit('tracks');
    return true;
  }

  /** The element (or the MSE engine) failed while playing. Ignored while load() or another recovery handles it. */
  async _onVideoError() {
    const token = this._loadToken;
    if (!this.file || this._recovering === token) return;
    this._recovering = token;
    let fatal;
    try {
      fatal = await this._recover(this.time);
    } finally {
      if (this._recovering === token) this._recovering = null;
    }
    if (fatal && token === this._loadToken) this._emit('fatal', fatal);
  }

  /**
   * After a playback error, try what may still work, in order, until something plays: renew the Drive cookie,
   * ask the server why it failed, switch to the other player. Resolves null once playing again (or when another
   * film was loaded meanwhile), else { text, long } to tell the user.
   */
  async _recover(time) {
    const token = this._loadToken;
    for (;;) {
      const err = this.video.error;
      if (err) console.warn('Video error', err);
      const step = await this._nextStep(err);
      if (token !== this._loadToken) return null;
      if (step.fatal) return step.fatal;
      if (step.notice) this._emit('notice', { text: step.notice });
      let ok;
      try {
        ok = await this._start(step.mode, time);
      } catch (e) {
        console.warn(`Could not switch to ${step.mode} playback`, e);
        ok = false;
      }
      if (token !== this._loadToken) return null;
      if (ok) {
        this._emit('tracks');
        return null;
      }
    }
  }

  /** What to try after error `err`: { mode, notice? } to start again, or { fatal: { text, long } }. */
  async _nextStep(err) {
    const file = this.file;
    const net = err?.code === 2 || err?.code === 4;
    if (this.mode === 'native' && file.prepareNative && !this.sessionRetried && net) {
      // The cookie may be missing or expired: renew it once and try again before looking for other causes.
      this.sessionRetried = true;
      try {
        await file.prepareNative(true);
        return { mode: 'native' };
      } catch {
        /* go on below */
      }
    }
    if (this.mode === 'native' && file.remote && !this.diagnosed && net) {
      // The element downloads by itself and only says "network error". Find out whether the server is
      // refusing us (or we are offline) before trying anything else.
      this.diagnosed = true;
      const why = await file.diagnoseFailure?.();
      if (why) return { fatal: { text: why.message, long: !!why.permanent } };
    }
    if (this.mode === 'native' && this.mseOk && !this.triedModes.has('mse')) {
      return { mode: 'mse', notice: 'Native playback failed, switching to the built-in player…' };
    }
    if (this.mode === 'mse' && !this.triedModes.has('native') && (!file.remote || file.nativeUrl)) return { mode: 'native' };
    return { fatal: { text: 'Your browser cannot play this file' + (err?.message ? `: ${err.message}` : '.'), long: false } };
  }

  _onEngineError(err) {
    if (err?.remote) {
      // Reading the remote file failed (quota, network...). Switching players would not help
      // and would only repeat the failing requests: tell the user; the feeder retries on its own.
      this._emit('notice', { text: err.message, long: !!err.blocked });
      return;
    }
    this._onVideoError();
  }
}

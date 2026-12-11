// Media Source Extensions engine: remuxes the selected video + audio track of a
// local file into fragmented MP4 on the fly, so any audio track can be chosen
// in any browser (Chrome and Firefox don't expose HTMLMediaElement.audioTracks).
//
// All media timestamps are shifted by SHIFT seconds so that decode timestamps
// (which can be slightly negative with B-frames / edit lists) stay positive.
// The Player converts between movie time and element time.

import { initSegment, fragment } from './fmp4.js';

export const SHIFT = 10;
const AHEAD = 40; // seconds buffered ahead of the playhead
const BEHIND = 20; // seconds kept behind the playhead
// How far before the start of a buffered range the playhead may be and still count as inside it. A seek that
// lands in a larger gap (the start of what is left after old data was evicted) never gets data by waiting,
// so the feeder must reposition there; a browser only plays over gaps of about a frame.
const GAP = 0.05;
const MIN_AHEAD = 3; // the least kept ahead when the browser's buffer quota is small

const MS = window.ManagedMediaSource || window.MediaSource;

export function mseAvailable() {
  return !!MS;
}

export function mseSupports(mime) {
  try {
    return !!MS && MS.isTypeSupported(mime);
  } catch {
    return false;
  }
}

// A SourceBuffer operation takes milliseconds; one that has not ended after this is stuck (a browser or MediaSource
// failure), and waiting longer would leave the feeder hanging for good.
export const UPDATE_TIMEOUT_MS = 15_000;

/** Resolves on the SourceBuffer's next updateend; rejects on its error event, or with a TimeoutError. */
export function waitUpdate(sb, ms = UPDATE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(new Error('SourceBuffer error')); };
    const timer = setTimeout(() => {
      cleanup();
      reject(Object.assign(new Error('The SourceBuffer did not finish updating.'), { name: 'TimeoutError' }));
    }, ms);
    const cleanup = () => {
      clearTimeout(timer);
      sb.removeEventListener('updateend', ok);
      sb.removeEventListener('error', bad);
    };
    sb.addEventListener('updateend', ok);
    sb.addEventListener('error', bad);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Feeder {
  constructor(engine, track) {
    this.engine = engine;
    this.track = track;
    this.sb = null;
    this.cursor = null;
    this.seq = 1;
    this.gen = 0;
    this.eos = false;
    this.ahead = AHEAD;
    this.lastEnd = -1; // element time of the end of the last appended fragment
    this.updateTimeoutMs = UPDATE_TIMEOUT_MS;
    this._skippedTo = -1; // element time of the merged range end we last continued from (_skipMerged)
  }

  /**
   * Waits until the SourceBuffer is not updating. An operation that never ends is aborted once; if the buffer
   * is still busy after that, it is broken and this throws instead of waiting (or looping) forever.
   */
  async _whenIdle() {
    let aborted = false;
    for (let errors = 0; this.sb.updating && !this.engine.destroyed; ) {
      try {
        await waitUpdate(this.sb, this.updateTimeoutMs);
      } catch (err) {
        if (err.name !== 'TimeoutError') {
          // An error event normally ends the operation; one that keeps the buffer busy repeatedly is not normal.
          if (++errors > 3) throw err;
          continue;
        }
        if (aborted) throw err;
        aborted = true;
        try {
          if (this.engine.ms?.readyState === 'open') this.sb.abort();
        } catch {
          /* the MediaSource is gone */
        }
      }
    }
  }

  async _append(data, gen) {
    for (let attempt = 0; ; attempt++) {
      await this._whenIdle();
      if (gen !== this.gen || this.engine.destroyed) return false;
      try {
        this.sb.appendBuffer(data);
        await waitUpdate(this.sb, this.updateTimeoutMs);
        return true;
      } catch (err) {
        if (err.name !== 'QuotaExceededError' || attempt > 20) throw err;
        // Buffer full: drop what's behind the playhead and keep less ahead (down to a few seconds: a device with a
        // small quota and a high bitrate may not hold 10). Also drop what lies beyond that: ranges left far ahead by
        // earlier seeks, or our own linear fill. If that cut into what we appended, continue from the cut, so the
        // buffer has no hole.
        this.ahead = Math.max(MIN_AHEAD, this.ahead * 0.7);
        const t = this.engine.video.currentTime;
        await this._remove(0, Math.max(0, t - 3));
        const keep = t + this.ahead + 1;
        if (!(keep < this.engine.ms.duration)) {
          await sleep(500);
          continue;
        }
        await this._remove(keep, Infinity);
        if (this.lastEnd > keep && gen === this.gen) {
          this.reposition(keep - SHIFT); // a new generation: this append is dropped, run() goes on from `keep`
          return false;
        }
        await sleep(500);
      }
    }
  }

  async _remove(start, end) {
    if (end <= start) return;
    try {
      await this._whenIdle(); // a stuck buffer: nothing to remove from it, and nothing to throw about here
      this.sb.remove(start, end);
      await waitUpdate(this.sb, this.updateTimeoutMs);
    } catch {
      /* ignore */
    }
  }

  bufferedAhead(t) {
    const b = this.sb.buffered;
    let ahead = 0;
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) - GAP <= t && b.end(i) >= t) ahead = b.end(i) - t;
    }
    // What we appended since the last reposition counts too, even while the playhead is not inside it yet: a file
    // whose first frame comes a little after the position we start at (B-frames, an edit list) leaves a gap there,
    // and the buffer would otherwise look empty and be filled until the quota runs out.
    if (this.lastEnd > t) ahead = Math.max(ahead, this.lastEnd - t);
    return ahead;
  }

  /**
   * Is element-time t inside the range we are currently extending? That range may have grown past our last
   * append by merging with data appended earlier (see _skipMerged): it is still ours if it holds that append.
   */
  continuousAt(t) {
    const b = this.sb.buffered;
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) - GAP <= t && b.end(i) >= t) return this.eos || (this.lastEnd >= b.start(i) - GAP && this.lastEnd <= b.end(i) + 1.5);
    }
    return false;
  }

  /**
   * The range we are extending reached data appended earlier (after a seek back) and the browser merged them:
   * the cursor is still at our last append, but everything up to the merged range's end is already there.
   * Continue from that end, rather than demux (and download) again what is buffered.
   */
  _skipMerged() {
    if (this.lastEnd < 0 || this.eos || !this.cursor) return;
    const b = this.sb.buffered;
    for (let i = 0; i < b.length; i++) {
      if (this.lastEnd < b.start(i) - GAP || this.lastEnd > b.end(i) + GAP) continue;
      // Once per end: the cursor restarts at the keyframe before it, and the first fragments from there may still
      // end before it; jumping again would restart at the same keyframe forever.
      if (b.end(i) > this.lastEnd + 1.5 && Math.abs(b.end(i) - this._skippedTo) > 0.5) {
        this._skippedTo = b.end(i);
        this.reposition(b.end(i) - SHIFT);
      }
      return;
    }
  }

  reposition(movieTime) {
    this.gen++;
    this.cursor = this.engine.demux.createCursor(this.track.id);
    this.cursor.seek(Math.max(0, movieTime));
    this.eos = false;
    this.failed = false;
    this.lastEnd = -1;
    this.positionedAt = movieTime;
    this.engine.wake();
  }

  async switchTrack(track, movieTime) {
    this.gen++;
    const gen = this.gen;
    this.track = track;
    // At once: run() must not read the old track's cursor (with the new generation) while we wait below, or it
    // would append the old codec's fragments after changeType().
    this.cursor = null;
    this.lastEnd = -1;
    this.eos = false;
    await this._whenIdle();
    try {
      if (this.engine.ms.readyState === 'open') this.sb.abort();
    } catch {
      /* ignore */
    }
    await this._remove(0, Infinity);
    if (gen !== this.gen) return;
    if (track.mime !== this.mime) {
      this.sb.changeType(track.mime);
      this.mime = track.mime;
    }
    this.seq = 1;
    await this._append(initSegment(track), gen);
    if (gen !== this.gen) return;
    this.reposition(movieTime);
  }

  async run() {
    try {
      await this._run();
    } catch (err) {
      // Anything unexpected (a SourceBuffer that went away, a broken demuxer): report it rather than leave an
      // unhandled rejection and a feeder that silently stopped.
      this.engine.fail(err);
    }
  }

  async _run() {
    const engine = this.engine;
    while (!engine.destroyed) {
      this._skipMerged();
      const gen = this.gen;
      const t = engine.video.currentTime;
      if (!this.cursor || this.eos || this.failed || this.bufferedAhead(t) > this.ahead) {
        await engine.waitWake(250);
        continue;
      }
      let batch;
      try {
        batch = await this.cursor.next();
      } catch (err) {
        if (gen !== this.gen) continue; // we moved on (seek); the error belongs to the old position
        if (!err?.remote) {
          engine.fail(err);
          return;
        }
        // Reading the remote file failed even after the file's own retries. Tell the user, then
        // try again from the playhead (a few times, unless retrying cannot help). A seek
        // retries too, because reposition() clears the failed state.
        engine.fail(err);
        this.failures = (this.failures || 0) + 1;
        if (err.permanent || this.failures > 2) this.failed = true;
        else {
          await engine.waitWake(4000);
          if (gen === this.gen) this.reposition(Math.max(0, engine.video.currentTime - SHIFT));
        }
        continue;
      }
      this.failures = 0;
      if (gen !== this.gen) continue;
      if (!batch || !batch.samples.length) {
        this.eos = true;
        engine.checkEnd();
        continue;
      }
      const shift = SHIFT * batch.timescale;
      const samples = batch.samples.map((s) => ({ ...s, dts: s.dts + shift, pts: s.pts + shift }));
      try {
        const ok = await this._append(fragment(this.seq++, samples), gen);
        if (!ok) continue;
      } catch (err) {
        engine.fail(err);
        return;
      }
      // A seek (reposition) while the append was in progress: this fragment belongs to the old position. Its end must
      // not become the new generation's lastEnd, or bufferedAhead() would count the old fill as buffered ahead of the
      // new playhead, and the feeder would wait for good with nothing there.
      if (gen !== this.gen) continue;
      const last = samples[samples.length - 1];
      this.lastEnd = (last.pts + last.duration) / batch.timescale;
      // Evict old data behind the playhead.
      const now = engine.video.currentTime;
      const b = this.sb.buffered;
      if (b.length && now - b.start(0) > BEHIND + 10) await this._remove(0, now - BEHIND);
    }
  }
}

export class MseEngine extends EventTarget {
  constructor(video, demux) {
    super();
    this.video = video;
    this.demux = demux;
    this.destroyed = false;
    this.feeders = [];
    this._wakers = [];
    this._onSeeking = () => this._seeking();
  }

  wake() {
    const w = this._wakers;
    this._wakers = [];
    for (const f of w) f();
  }

  waitWake(ms) {
    return new Promise((resolve) => {
      const waker = () => {
        clearTimeout(timer);
        resolve();
      };
      // A wait that times out takes its waker with it: wake() only ever clears the ones still waiting, so a
      // feeder that keeps polling would otherwise grow the list without bound.
      const timer = setTimeout(() => {
        const i = this._wakers.indexOf(waker);
        if (i >= 0) this._wakers.splice(i, 1);
        resolve();
      }, ms);
      this._wakers.push(waker);
    });
  }

  /** Open the MediaSource and start streaming. Resolves once ready to seek. */
  async start(videoTrack, audioTrack, movieTime = 0) {
    this.ms = new MS();
    if (window.ManagedMediaSource && this.ms instanceof window.ManagedMediaSource) this.video.disableRemotePlayback = true;
    this.url = URL.createObjectURL(this.ms);
    this.video.removeAttribute('src');
    this.video.src = this.url;
    // Until the MediaSource opens; or not at all, when we are destroyed first or the element fails to load it
    // (then start() would wait for good).
    const opened = await new Promise((resolve) => {
      const done = (ok) => {
        this.ms.removeEventListener('sourceopen', onOpen);
        this.video.removeEventListener('error', onError);
        this._stopStart = null;
        resolve(ok);
      };
      const onOpen = () => done(true);
      const onError = () => done(false);
      this.ms.addEventListener('sourceopen', onOpen);
      this.video.addEventListener('error', onError);
      this._stopStart = () => done(false);
    });
    if (this.destroyed) return;
    if (!opened) throw new Error('The browser could not open the media stream.');
    const tracks = [videoTrack, audioTrack].filter(Boolean);
    for (const t of tracks) {
      const f = new Feeder(this, t);
      this.feeders.push(f);
    }
    // Add every SourceBuffer before appending anything (required by Safari).
    for (const f of this.feeders) {
      f.mime = f.track.mime;
      f.sb = this.ms.addSourceBuffer(f.track.mime);
    }
    // Without a known duration (some files do not say) the browser works it out from what is appended: a duration
    // of SHIFT would make it a film of 0 s.
    if (this.demux.duration > 0) this.ms.duration = this.demux.duration + SHIFT;
    for (const f of this.feeders) await f._append(initSegment(f.track), f.gen);
    if (this.destroyed) return; // replaced while the init segments were appended: attach nothing to the element
    for (const f of this.feeders) f.reposition(movieTime);
    this.video.addEventListener('seeking', this._onSeeking);
    this.video.currentTime = movieTime + SHIFT;
    for (const f of this.feeders) f.run();
  }

  _seeking() {
    const t = this.video.currentTime;
    const movie = t - SHIFT;
    for (const f of this.feeders) {
      if (f.positionedAt != null && f.lastEnd < 0 && Math.abs(f.positionedAt - movie) < 0.05) continue;
      if (f.failed || !f.continuousAt(t)) f.reposition(movie);
    }
    this.wake();
  }

  get audioFeeder() {
    return this.feeders.find((f) => f.track.type === 'audio');
  }

  async setAudioTrack(track) {
    const f = this.audioFeeder;
    if (!f) return false;
    if (track.mime !== f.mime && !('changeType' in SourceBuffer.prototype)) return false;
    try {
      await f.switchTrack(track, this.video.currentTime - SHIFT);
    } catch (err) {
      // The buffer is stuck or broken: the player rebuilds the whole pipeline instead (false).
      console.warn('MSE audio switch failed', err);
      return false;
    }
    return true;
  }

  checkEnd() {
    if (this.feeders.every((f) => f.eos) && this.ms.readyState === 'open' && this.feeders.every((f) => !f.sb.updating)) {
      try {
        this.ms.endOfStream();
      } catch {
        /* ignore */
      }
    }
  }

  fail(err) {
    if (this.destroyed) return;
    console.error('MSE error', err);
    this.dispatchEvent(new CustomEvent('error', { detail: err }));
  }

  destroy() {
    this.destroyed = true;
    this._stopStart?.();
    this.wake();
    this.video.removeEventListener('seeking', this._onSeeking);
    try {
      if (this.ms && this.ms.readyState === 'open') this.ms.endOfStream();
    } catch {
      /* ignore */
    }
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

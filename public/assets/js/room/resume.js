// Resume where you left off: this browser quietly remembers how far the room got in each movie; whoever presses Play
// near the start of that movie later is asked whether to resume there or start from the beginning.
// Methods of the Room (installed on its prototype by app.js); `this` is the Room.

import { $, store, fmtTime } from './util.js';

const RESUME_MOVIES = 50; // movies whose position is remembered
const RESUME_SAVE_MS = 15000; // how often the position is saved while the room plays

export class Resume {
  _initResume() {
    // Not worth resuming: the first `start` seconds, and the last `end` (credits; there the movie counts as watched).
    // Tests shorten them through `room.resumeLimits` (the room is window.room with ?debug).
    this.resumeLimits = { start: 120, end: 300 };
    this._resumeLast = null; // { key, pos, duration }: where the room's movie was at the last look
    this._resumeSavedAt = 0;
    // Each state change: a pause or seek is saved at once; a movie that was closed or replaced keeps where it was.
    this.sync.addEventListener('state', () => this._resumeTrack(this.sync.state.paused));
    this.sync.askPlay = (pos) => this._askResume(pos);
    this._resumeTimer = setInterval(() => this._resumeTrack(false), 1000);
  }

  _savedPositions() {
    const list = store.get('positions', []);
    return Array.isArray(list)
      ? list.filter((e) => Array.isArray(e) && typeof e[0] === 'string' && Number.isFinite(e[1]) && e[1] >= 0 && Number.isFinite(e[2]))
      : [];
  }

  /** The position saved for the room's current movie, or 0. */
  _savedPosition() {
    const key = this._movieKey();
    return (key && this._savedPositions().find((e) => e[0] === key)?.[1]) || 0;
  }

  /**
   * Look at where the room's movie is. Saved now when `now` is true (pause, seek, leaving), every RESUME_SAVE_MS while
   * it plays, and, when the room switched to another movie (or none), the previous one's last position.
   */
  _resumeTrack(now) {
    const key = this._movieKey();
    const last = this._resumeLast;
    if (last && last.key !== key) this._resumeWrite(last); // closed or replaced: keep where it was
    if (last?.key !== key) this._resumeAsked = null; // another movie, or the same one opened again: ask again
    if (!key) {
      this._resumeLast = null;
      return;
    }
    const duration = this.sync.state.movie.duration || this.player.duration || 0;
    this._resumeLast = { key, pos: this.sync.expectedPosition(), duration }; // the room's position, also right after a seek
    if (this.sync.atEnd()) {
      this._resumeWrite({ key, pos: duration, duration }); // watched to the end: forget it
      return;
    }
    const playing = !this.sync.state.paused;
    if (now || (playing && Date.now() - this._resumeSavedAt >= RESUME_SAVE_MS)) this._resumeWrite(this._resumeLast);
  }

  /** Save `{ key, pos }` as this movie's resume position; at the start nothing is saved, near the end it is dropped. */
  _resumeWrite({ key, pos, duration }) {
    this._resumeSavedAt = Date.now();
    if (!key || !Number.isFinite(pos) || pos < this.resumeLimits.start) return; // nothing to resume (yet)
    const list = this._savedPositions().filter((e) => e[0] !== key);
    if (!(duration > 0 && pos > duration - this.resumeLimits.end)) list.push([key, Math.floor(pos), Date.now()]);
    store.set('positions', list.length ? list.slice(-RESUME_MOVIES) : null);
  }

  /**
   * Play was pressed (`sync.askPlay`, see MovieSync.play) at `pos`. Near the start of a movie this browser has a
   * position saved for, ask once whether to resume there or start from the beginning; true when we took over.
   */
  _askResume(pos) {
    const key = this._movieKey();
    const saved = this._savedPosition();
    const d = $('resume-dialog');
    if (d.open) return true; // already asking
    if (!saved || pos >= this.resumeLimits.start || saved <= pos || this._resumeAsked === key) return false;
    this._resumeAsked = key; // once per opening of the movie: after an answer, Play just plays
    $('resume-text').textContent = `You stopped “${this.sync.state.movie.name}” at ${fmtTime(saved)} last time.`;
    $('resume-resume').textContent = `Resume at ${fmtTime(saved)}`;
    d.returnValue = ''; // Esc (or the back gesture) closes without a choice: nothing plays
    d.addEventListener('close', () => {
      if (this._movieKey() !== key) return; // the movie changed meanwhile
      if (d.returnValue === 'resume') this.sync.play(saved);
      else if (d.returnValue === 'start') this.sync.play(0);
      else this._resumeAsked = null; // not answered: ask again on the next Play
    }, { once: true });
    d.showModal();
    return true;
  }
}

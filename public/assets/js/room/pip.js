// Picture-in-picture: Document PiP (floating window), compact PiP and native video PiP, and the cameras' floating
// window (Document PiP only: Chrome and Edge on computers).
// Methods of the Room (installed on its prototype by app.js); `this` is the Room.

import { CompactPip } from '../player/compactpip.js';
import { $, store, toast, icon, setIcon, pipState, setLabel } from './util.js';

export class Pip {
  _initPip() {
    const video = this.player.video;
    const documentPip = 'documentPictureInPicture' in window;
    const nativePip = !!document.pictureInPictureEnabled;
    this.pipMode = documentPip ? 'document' : nativePip ? 'native' : null;
    $('m-pip').hidden = !this.pipMode;
    $('m-pip').onclick = () => this.togglePip();
    // The cameras' floating window: only one Document PiP window per tab, so it and the movie's take turns.
    $('m-pip-cams').hidden = this.pipMode !== 'document';
    $('m-pip-cams').onclick = () => this.toggleCamsPip();
    if (!documentPip && !('pictureInPictureEnabled' in document)) {
      // Firefox: its own PiP button renders the caption track, so keep it
      // showing, but hide Firefox's in-page rendering (our overlay draws it).
      document.documentElement.classList.add('native-cue-hidden');
      this.player.setNativeCaptionsMode('showing');
    }
    video.addEventListener('enterpictureinpicture', () => this._refreshPip());
    video.addEventListener('leavepictureinpicture', () => this._refreshPip());
    // Compact mode puts a proxy <video> in PiP, not the movie element.
    document.addEventListener('enterpictureinpicture', () => this._refreshPip(), { capture: true, signal: this.life });
    document.addEventListener('leavepictureinpicture', () => this._refreshPip(), { capture: true, signal: this.life });
    this._initMobilePip();
  }

  togglePip() {
    if (this.roomPip) return this._closeRoomPip(); // opened on its own when the user left the browser
    if (pipState.kind === 'cams') return; // the cameras have the floating window: its button brings them back
    if (pipState.kind === 'movie' || this.compactPip) return this.closePip();
    if (!this.player.loaded) return;
    if (this.pipMode === 'document') return store.get('pipStyle', 'floating') === 'compact' ? this._openCompactPip() : this._openDocumentPip();
    if (this.pipMode === 'native') return this._toggleNativePip();
  }

  /** Closes the movie's PiP (not the cameras' window: it stays open when the movie closes). */
  closePip() {
    if (pipState.kind === 'movie') {
      const win = pipState.window;
      // Bring the movie box back now: the window's 'pagehide' comes later (or not at all once the room is gone).
      this._onPipClosed();
      win.close();
    }
    this.compactPip?.close();
    // Native PiP (Safari) belongs to the movie's own <video>: it would otherwise float on after the movie or the room.
    if (document.pictureInPictureElement === this.player.video) document.exitPictureInPicture().catch(() => {});
  }

  /** Canvas-based native PiP: no browser title bar, play/pause only. Must run inside the click handler. */
  async _openCompactPip() {
    if (this._pipOpening) return;
    this._pipOpening = true;
    const pip = new CompactPip(this.player, { subScale: store.get('subScale', 1) });
    this.compactPip = pip;
    pip.addEventListener('close', () => {
      if (this.compactPip === pip) this.compactPip = null;
      this._refreshPip();
      this._updatePlaybackState();
    });
    // The PiP buttons may toggle the proxy <video> directly (outside Media Session handlers).
    pip.addEventListener('userpause', () => {
      if (!this.sync.state.paused) this._userAction(() => this.sync.pause());
      pip.resume(); // keep the PiP picture updating
    });
    pip.addEventListener('userplay', () => {
      if (this.sync.state.paused) this._userAction(() => this.sync.play());
    });
    try {
      await pip.open();
    } catch (err) {
      console.warn('Could not open compact picture-in-picture', err);
      pip.close();
      if (this.compactPip === pip) this.compactPip = null; // or the PiP button would only ever try to close it
      this._refreshPip();
      toast('Picture-in-picture is not available for this video.', 'warn');
      return;
    } finally {
      this._pipOpening = false;
    }
    this._refreshPip();
    this._updatePlaybackState();
  }

  async _toggleNativePip() {
    const v = this.player.video;
    try {
      if (document.pictureInPictureElement === v) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch (err) {
      console.warn('Picture-in-picture failed', err);
      toast('Picture-in-picture is not available for this video.', 'warn');
    }
  }

  async _openDocumentPip() {
    if (this._pipOpening) return;
    const box = $('movie-box');
    const v = this.player.video;
    const aspect = v.videoWidth && v.videoHeight ? v.videoWidth / v.videoHeight : 16 / 9;
    const width = 480;
    const height = Math.max(200, Math.min(600, Math.round(width / aspect)));
    const win = await this._requestPipWindow(width, height, this.sync.localFile?.name || document.title);
    // Leaving the room or closing the movie while the window was being set up: don't move the movie box into it.
    if (!win) return;
    if (win.closed || this.left || !this.player.loaded) {
      win.close();
      return;
    }

    const placeholder = document.createElement('div');
    placeholder.id = 'pip-placeholder';
    placeholder.className = 'pip-placeholder';
    placeholder.append(this._overlay('Playing in a floating window', 'The movie, its subtitles and the controls are in their own window.', 'Bring it back', () => this.closePip()));

    pipState.window = win;
    pipState.document = win.document;
    pipState.kind = 'movie';
    $('stage').append(placeholder);
    this._moveMovieBox(() => pipState.document.body.append(box), win);
    this._listenInPip(win);
    win.addEventListener('resize', () => this.player.renderer.layout());
    win.setInterval(() => this._renderTime(), 250); // the main tab's timers may be throttled
    win.addEventListener('pagehide', () => this._onPipClosed(), { once: true });
    this._refreshPip();
  }

  /**
   * Opens a Document PiP window that looks like the page, or returns null (after a message) when it can't. Must run
   * inside the click handler. `_pipOpening` is set until it is ready.
   */
  async _requestPipWindow(width, height, title) {
    this._pipOpening = true;
    let win;
    try {
      win = await documentPictureInPicture.requestWindow({ width, height });
      await this._preparePipDocument(win.document, title);
      return win;
    } catch (err) {
      console.warn('Could not open the floating window', err);
      win?.close();
      toast('Could not open the floating window.', 'warn');
      return null;
    } finally {
      this._pipOpening = false;
    }
  }

  /** The keyboard shortcuts and the menus' outside click also work in the floating window. */
  _listenInPip(win) {
    for (const [type, fn] of [['keydown', this._onKeydown], ['click', this._onDocClick]]) win.document.addEventListener(type, fn);
  }

  /** Make the PiP document look like the page: same styles and icon sprite. */
  async _preparePipDocument(doc, title) {
    doc.title = title;
    doc.body.className = 'pip-window';
    if (document.documentElement.dataset.ui) doc.documentElement.dataset.ui = document.documentElement.dataset.ui;
    const sprite = document.body.querySelector(':scope > svg');
    if (sprite) doc.body.prepend(doc.importNode(sprite, true));
    const loads = [...document.querySelectorAll('link[rel="stylesheet"]')].map((link) => {
      const copy = link.cloneNode(true);
      copy.href = link.href; // absolute: the new document's base URL is not ours
      doc.head.append(copy);
      return new Promise((resolve) => {
        copy.addEventListener('load', resolve);
        copy.addEventListener('error', resolve);
      });
    });
    await Promise.race([Promise.all(loads), new Promise((r) => setTimeout(r, 1500))]);
  }

  /**
   * Moving a <video> between documents can pause it: don't let that look like a
   * user action, then resume if the room is playing.
   */
  _moveMovieBox(move, win) {
    this.sync.expectMediaChange(2000);
    move();
    this.player.renderer.layout();
    this.player.kickRenderLoop();
    if (win) win.requestAnimationFrame?.(() => this.player.renderer.layout());
    if (!this.left && !this.sync.state.paused && this.player.paused) this.player.play().catch(() => {});
  }

  _onPipClosed() {
    if (pipState.kind !== 'movie') return;
    const box = $('movie-box');
    pipState.window = null;
    pipState.document = null;
    pipState.kind = null;
    document.getElementById('pip-placeholder')?.remove();
    this._moveMovieBox(() => $('stage').prepend(box));
    this.sync.expectMediaChange(2000);
    this._refreshPip();
  }

  /** The cameras' button: open or close the cameras' floating window. Must run inside the click handler. */
  toggleCamsPip() {
    if (pipState.kind === 'cams') return this.closeCamsPip();
    if (this._moviePipActive() || this._pipOpening || this.pipMode !== 'document') return; // the movie has PiP: its button is the way back
    return this._openCamsPip();
  }

  closeCamsPip() {
    if (pipState.kind !== 'cams') return;
    const win = pipState.window;
    // Bring the cameras back now: the window's 'pagehide' comes later (or not at all once the room is gone).
    this._onCamsPipClosed();
    win.close();
  }

  /** Moves the camera grid into a floating window; a placeholder takes its place in the page. */
  async _openCamsPip() {
    const n = Math.max(1, this.tiles.size);
    const cols = Math.ceil(Math.sqrt(n));
    const rows = Math.ceil(n / cols);
    const width = Math.min(800, 320 * cols);
    const height = Math.max(180, Math.min(700, Math.round((width / cols) * 9 / 16) * rows + 20));
    const win = await this._requestPipWindow(width, height, 'Cameras');
    if (!win) return;
    // Left the room, or the movie took the window first: keep the cameras in the page.
    if (win.closed || this.left || pipState.window) {
      if (pipState.window !== win) win.close();
      return;
    }
    const grid = $('grid');
    const placeholder = document.createElement('div');
    placeholder.id = 'cams-placeholder';
    placeholder.className = 'pip-placeholder cams-placeholder';
    placeholder.append(this._overlay('Cameras in a floating window', 'Everyone’s camera is in its own window.', 'Bring them back', () => this.closeCamsPip()));

    pipState.window = win;
    pipState.document = win.document;
    pipState.kind = 'cams';
    win.document.body.classList.add('cams-pip');
    grid.before(placeholder);
    this._moveTiles(() => win.document.body.append(grid));
    $('room').classList.add('cams-floating');
    this._listenInPip(win);
    win.document.addEventListener('pointerdown', this._onTileOutsideTap); // closes a tile's volume control
    win.addEventListener('resize', () => this._layout());
    win.addEventListener('pagehide', () => this._onCamsPipClosed(), { once: true });
    this._layout();
    this._refreshPip();
  }

  _onCamsPipClosed() {
    if (pipState.kind !== 'cams') return;
    const grid = $('grid');
    pipState.window = null;
    pipState.document = null;
    pipState.kind = null;
    const placeholder = document.getElementById('cams-placeholder');
    this._moveTiles(() => (placeholder ? placeholder.replaceWith(grid) : $('main').append(grid)));
    document.getElementById('room').classList.remove('cams-floating');
    this._layout();
    this._refreshPip();
  }

  /** Moving a <video> to another document can pause it: the cameras (and the voices they play) go on. */
  _moveTiles(move) {
    move();
    for (const t of this.tiles.values()) if (t.video.srcObject) t.video.play().catch(() => {});
  }

  /** Is the movie in a picture-in-picture of its own (floating window, compact or native)? */
  _moviePipActive() {
    const pe = document.pictureInPictureElement;
    return pipState.kind === 'movie' || !!this.compactPip || (!!pe && pe === this.player.video);
  }

  _refreshPip() {
    const pe = document.pictureInPictureElement;
    const cams = pipState.kind === 'cams';
    const active = pipState.kind === 'movie' || (!!pe && (pe === this.player.video || pe === this.compactPip?.proxy || pe === this.roomPip?.proxy));
    const btn = $('m-pip');
    btn.classList.toggle('active', active);
    btn.disabled = cams;
    setIcon(btn, active ? 'pip-exit' : 'pip');
    setLabel(btn, cams ? 'The cameras are in the floating window' : active ? (pipState.kind === 'movie' ? 'Return to page (p)' : 'Exit picture-in-picture (p)') : 'Picture-in-picture (p)');
    const camsBtn = $('m-pip-cams');
    const movieBusy = this._moviePipActive();
    camsBtn.classList.toggle('active', cams);
    camsBtn.disabled = movieBusy;
    setIcon(camsBtn, cams ? 'pip-exit' : 'pip-cams');
    setLabel(camsBtn, movieBusy ? 'The movie is in picture-in-picture' : cams ? 'Bring the cameras back' : 'Cameras in a floating window');
    this._refreshRoomPipButton();
  }
}

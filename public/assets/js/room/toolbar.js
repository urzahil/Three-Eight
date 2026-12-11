// Toolbar buttons, the sidebar and its tabs.
// Methods of the Room (installed on its prototype by app.js); `this` is the Room.

import { $, store, showMessage, toast, setIcon } from './util.js';

export class Toolbar {
  _initToolbar() {
    $('t-mic').onclick = () => this.toggleMic();
    $('t-cam').onclick = () => this.toggleCam();
    $('t-chat').onclick = () => this.toggleSidebar('chat');
    $('t-movie').onclick = () => this.openMovieDialog();
    $('t-settings').onclick = () => this.openSettings();
    $('t-leave').onclick = () => {
      this.leave(true);
      showMessage('You left the room', 'Thanks for hanging out!');
      this._offerRejoin();
    };
    $('copy-link').onclick = async () => {
      const url = location.origin + '/' + encodeURIComponent(this.roomName);
      try {
        await navigator.clipboard.writeText(url);
        toast('Room link copied. Share the password separately.');
      } catch {
        prompt('Room link', url);
      }
    };
    // A microphone or camera that was unplugged while on is replaced by the default one (see LocalMedia._reopen).
    this.media.addEventListener('change', (e) => {
      if (!e.detail.ended) return;
      const audio = e.detail.kind === 'audio';
      const what = audio ? 'microphone' : 'camera';
      const track = audio ? this.media.audioTrack : this.media.videoTrack;
      if (track) toast(`Your ${what} was disconnected. Now using ${track.label ? `“${track.label}”` : 'the default one'}.`);
      else toast(`Your ${what} was disconnected.`, 'warn');
    });
    $('sidebar-close').onclick = () => this.toggleSidebar(null);
    for (const tab of document.querySelectorAll('.tab')) {
      tab.onclick = () => this._selectTab(tab.dataset.tab);
      // A tablist: the arrows (and Home / End) move between the tabs. They must not reach the room's shortcuts,
      // where Left / Right would seek the movie for everyone.
      tab.onkeydown = (e) => {
        const tabs = [...document.querySelectorAll('.tab')];
        const i = tabs.indexOf(tab);
        const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (to === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        e.stopPropagation();
        const next = tabs[(to + tabs.length) % tabs.length];
        this._selectTab(next.dataset.tab);
        next.focus();
      };
    }
    this._refreshToolbar();
    this._initPanelToggles();
  }

  /**
   * The arrows that hide the toolbar and the column of cameras while a movie (or a shared screen) is on the stage.
   * Outside full screen the choice is remembered; full screen starts with both hidden, and leaving it brings back
   * the choice made outside.
   */
  _initPanelToggles() {
    const saved = { bar: !!store.get('hideToolbar', false), cams: !!store.get('hideCams', false) };
    let full = null; // the full-screen choice while in full screen, else null
    const apply = () => {
      const hide = full || saved;
      const room = $('room');
      room.classList.toggle('hide-bar', hide.bar);
      room.classList.toggle('hide-cams', hide.cams);
      for (const [id, hidden, what] of [['bar-toggle', hide.bar, 'toolbar'], ['cams-toggle', hide.cams, 'cameras']]) {
        const b = $(id);
        b.title = `${hidden ? 'Show' : 'Hide'} the ${what}`;
        b.setAttribute('aria-label', b.title);
        b.setAttribute('aria-expanded', String(!hidden));
      }
    };
    const toggle = (key) => {
      const hide = full || saved;
      hide[key] = !hide[key];
      if (!full) store.set(key === 'bar' ? 'hideToolbar' : 'hideCams', hide[key] || null);
      apply();
    };
    $('bar-toggle').onclick = () => toggle('bar');
    $('cams-toggle').onclick = () => toggle('cams');
    const onFs = () => {
      const fs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (fs === !!full) return;
      full = fs ? { bar: true, cams: true } : null;
      apply();
    };
    document.addEventListener('fullscreenchange', onFs, { signal: this.life });
    document.addEventListener('webkitfullscreenchange', onFs, { signal: this.life });
    apply();
  }

  /** A "Rejoin" button on the message screen (the lobby of this room again). */
  _offerRejoin() {
    $('message-rejoin')?.remove();
    const again = document.createElement('a');
    again.id = 'message-rejoin';
    again.className = 'btn primary';
    again.href = location.pathname;
    again.textContent = 'Rejoin';
    $('message-text').after(again);
  }

  _refreshToolbar() {
    const micOn = this.media.micOn && !!this.media.audioTrack;
    $('t-mic').classList.toggle('off', !micOn);
    setIcon($('t-mic'), micOn ? 'mic' : 'mic-off');
    $('t-mic').querySelector('span').textContent = micOn ? 'Mute' : 'Unmute';
    const camOn = !!this.media.videoTrack;
    $('t-cam').classList.toggle('off', !camOn);
    setIcon($('t-cam'), camOn ? 'cam' : 'cam-off');
    $('t-cam').querySelector('span').textContent = camOn ? 'Stop video' : 'Start video';
    $('t-chat').classList.toggle('active', !$('sidebar').hidden);
    $('t-movie').classList.toggle('active', !$('stage').hidden);
  }

  async toggleMic() {
    const ok = await this.media.toggleMic();
    if (!ok) toast('Could not access a microphone.', 'warn');
    store.set('media', { ...store.get('media', {}), mic: this.media.micOn });
  }

  async toggleCam() {
    const ok = await this.media.setCam(!this.media.camOn);
    if (!ok) toast('Could not start the camera.', 'warn');
    store.set('media', { ...store.get('media', {}), cam: this.media.camOn });
  }

  toggleSidebar(tab) {
    const sb = $('sidebar');
    if (!tab || (!sb.hidden && this.tab === tab)) sb.hidden = true;
    else {
      sb.hidden = false;
      this._selectTab(tab);
    }
    this._refreshToolbar();
    this._layout();
  }

  _selectTab(tab) {
    this.tab = tab;
    for (const t of document.querySelectorAll('.tab')) {
      t.classList.toggle('active', t.dataset.tab === tab);
      t.setAttribute('aria-selected', String(t.dataset.tab === tab));
      t.tabIndex = t.dataset.tab === tab ? 0 : -1; // only the shown tab is in the Tab order
    }
    $('tab-chat').hidden = tab !== 'chat';
    $('tab-people').hidden = tab !== 'people';
    if (tab === 'chat') {
      this.unread = 0;
      $('chat-badge').hidden = true;
      $('chat-log').scrollTop = $('chat-log').scrollHeight;
      if (matchMedia('(pointer: fine)').matches) $('chat-input').focus();
    }
    if (tab === 'people') this._renderPeople();
  }
}

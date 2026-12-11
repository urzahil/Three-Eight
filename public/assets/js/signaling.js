// WebSocket client for the signaling server: room join, WebRTC signal relay,
// automatic reconnection and clock synchronization.

const localNow = () => performance.timeOrigin + performance.now();

// A join attempt that has not been welcomed by then is abandoned and tried again: on mobile networks a
// socket can die without ever firing 'close', and nothing else would ever end the wait.
const ATTEMPT_MS = 10000;
// The first join gives up (and tells the user) after this long without a welcome.
const JOIN_GIVE_UP_MS = 45000;
// Clock samples kept; the one with the shortest round trip gives the offset.
const MAX_CLOCK_SAMPLES = 12;
// How far two samples of an unchanged clock may disagree beyond their margins (drift over the minutes they span).
const CLOCK_SLACK_MS = 50;
// Clock-sync pings go out this often once joined; the server answers each one.
const PING_MS = 20000;
// Nothing heard from the server for this long (about two unanswered pings): the socket died without a 'close'
// (a mobile network handoff does that), so drop it and reconnect instead of waiting forever.
export const SILENCE_MS = 35000;
// Errors that end the session: the user (or the admin) has to act.
const FATAL_CODES = ['bad-password', 'no-room', 'room-full', 'rate-limited', 'room-deleted', 'kicked', 'bad-request', 'server-error', 'id-taken'];

/**
 * The clock samples to keep after `sample` ({ rtt, offset } in ms) arrived. A sample bounds the true offset to
 * offset ± rtt/2 (the server read its clock somewhere during the round trip), so two samples of the same clock
 * always overlap. One that does not overlap a newer one was taken before our clock jumped: performance.now() stands
 * still while the device sleeps on most systems, and an old sample with a short round trip would otherwise win for
 * minutes and put playback (ours, and everyone's after we press play) off by the length of the sleep.
 */
export function addClockSample(samples, sample) {
  const kept = samples.filter((x) => Math.abs(x.offset - sample.offset) <= (x.rtt + sample.rtt) / 2 + CLOCK_SLACK_MS);
  kept.push(sample);
  while (kept.length > MAX_CLOCK_SAMPLES) kept.shift();
  return kept;
}

/** The offset of the sample with the shortest round trip (the tightest bound). */
export function bestOffset(samples) {
  return samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
}

export class Signaling extends EventTarget {
  constructor(url) {
    super();
    this.url = url;
    this.ws = null;
    this.joinInfo = null;
    this.joined = false;
    this.closed = false;
    this.retry = 0;
    this.samples = [];
    this.offset = 0; // serverTime - localTime (ms)
    this._timeTimer = null;
    this._busy = 0; // join attempts the server answered "busy" since the last welcome
    this._lastHeard = 0; // localNow() of the last message from the server
    this._syncTimers = new Set();
  }

  /** Estimated server clock (ms since epoch). Shared by every participant. */
  now() {
    return localNow() + this.offset;
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  /**
   * Connect and join. Resolves with the welcome message; rejects on auth errors, or when the server
   * could not be reached for JOIN_GIVE_UP_MS. Emits 'retrying' ({attempt}) before each new attempt.
   */
  join(info) {
    this.joinInfo = info;
    return new Promise((resolve, reject) => {
      clearTimeout(this._giveUpTimer);
      const giveUp = (this._giveUpTimer = setTimeout(() => {
        this._failPending(Object.assign(new Error('Could not connect to the server. Check your connection and try again.'), { code: 'unreachable' }));
      }, JOIN_GIVE_UP_MS));
      this._pending = {
        resolve: (msg) => { clearTimeout(giveUp); resolve(msg); },
        reject: (err) => { clearTimeout(giveUp); reject(err); },
      };
      this._open();
    });
  }

  /** The first join failed for good: stop reconnecting and report it. */
  _failPending(err) {
    if (!this._pending) return;
    const { reject } = this._pending;
    this._pending = null;
    this.close();
    reject(err);
  }

  _open() {
    if (this.closed) return;
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this._failPending(err);
      return;
    }
    this.ws = ws;
    this._armAttempt(ws);
    ws.onopen = () => {
      this._lastHeard = localNow();
      this._syncClock(6);
      this._sendOn(ws, { type: 'join', ...this.joinInfo });
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this._lastHeard = localNow();
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      this._handle(msg);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      // Replaced by a newer connection of ours (another tab with our id and secret, e.g. a duplicated tab). Only a
      // joined socket can be replaced; while our first join is still waiting, keep trying rather than wait forever.
      if (ev.code === 4000 && !this._pending) {
        this.joined = false;
        this._fatal = true; // the other tab has the room now: never reconnect from here
        clearInterval(this._timeTimer);
        clearTimeout(this._attemptTimer);
        this._emit('replaced');
        return;
      }
      this._lost(ws);
    };
  }

  /** No welcome on `ws` within ATTEMPT_MS (stalled connect, or a socket that died silently): drop it and reconnect. */
  _armAttempt(ws) {
    clearTimeout(this._attemptTimer);
    this._attemptTimer = setTimeout(() => {
      if (this.ws === ws && !this.joined) this._lost(ws);
    }, ATTEMPT_MS);
  }

  /**
   * The server is busy checking other passwords (it says so instead of making us wait): ask again on the same
   * connection shortly, a little later each time, instead of waiting for the attempt to time out.
   */
  _retryBusy() {
    const ws = this.ws;
    if (!ws || this.joined || this.closed || this._fatal) return;
    clearTimeout(this._attemptTimer);
    const delay = Math.min(10000, 1000 * 2 ** Math.min(this._busy++, 4)) * (0.75 + Math.random() * 0.5);
    this._emit('retrying', { attempt: this._busy, delay, busy: true });
    clearTimeout(this._busyTimer);
    this._busyTimer = setTimeout(() => {
      if (this.ws !== ws || this.joined || this.closed || ws.readyState !== WebSocket.OPEN) return;
      this._armAttempt(ws);
      this._sendOn(ws, { type: 'join', ...this.joinInfo });
    }, delay);
  }

  /** The connection ws is gone (or given up on): reconnect after a backoff. */
  _lost(ws) {
    if (this.ws !== ws || ws._lost) return;
    ws._lost = true;
    ws.onopen = ws.onmessage = ws.onclose = null;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    const wasJoined = this.joined;
    this.joined = false;
    clearInterval(this._timeTimer);
    clearTimeout(this._attemptTimer);
    clearTimeout(this._busyTimer);
    this._clearSyncTimers();
    if (this.closed || this._fatal) return;
    if (wasJoined) this._emit('disconnected');
    // Jittered, so a room full of clients does not reconnect in lockstep after a server restart.
    const delay = Math.min(15000, 500 * 2 ** Math.min(this.retry++, 5)) * (0.75 + Math.random() * 0.5);
    this._emit('retrying', { attempt: this.retry, delay });
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => this._open(), delay);
  }

  /** Called every PING_MS while joined: give up on a socket the server has gone silent on, else ping it. */
  _heartbeat() {
    const ws = this.ws;
    if (!ws || !this.joined) return;
    if (localNow() - this._lastHeard > SILENCE_MS) {
      this._lost(ws);
      return;
    }
    this._syncClock(1);
  }

  _handle(msg) {
    switch (msg.type) {
      case 'time': {
        if (typeof msg.c !== 'number' || typeof msg.s !== 'number') break;
        const t1 = localNow();
        const rtt = t1 - msg.c;
        if (!(rtt >= 0)) break; // not one of ours
        this.samples = addClockSample(this.samples, { rtt, offset: msg.s - (msg.c + rtt / 2) });
        this.offset = bestOffset(this.samples);
        break;
      }
      case 'welcome':
        this.joined = true;
        this.retry = 0;
        this._busy = 0;
        clearTimeout(this._attemptTimer);
        this.id = msg.id;
        clearInterval(this._timeTimer);
        this._timeTimer = setInterval(() => this._heartbeat(), PING_MS);
        if (this._pending) {
          this._pending.resolve(msg);
          this._pending = null;
        } else this._emit('reconnected', msg);
        break;
      case 'error':
        if (msg.code === 'busy' && !this.joined) {
          this._retryBusy();
          break;
        }
        if (msg.code === 'server-error' && !this._pending && !this.joined) {
          // Rejoining after a lost connection failed on the server's side: not the user's to fix, so try again
          // (with the usual backoff) rather than end the session. A first join reports it: the user can retry.
          this._lost(this.ws);
          break;
        }
        if (FATAL_CODES.includes(msg.code) || (this._pending && !this.joined)) {
          // An error we do not know, in answer to our first join: report it now rather than after JOIN_GIVE_UP_MS.
          this._fatal = true;
          if (this._pending) {
            clearTimeout(this._giveUpTimer);
            this._pending.reject(Object.assign(new Error(msg.message || 'The server refused to join the room.'), { code: msg.code }));
            this._pending = null;
          } else this._emit('fatal', msg);
          try {
            this.ws?.close();
          } catch {
            /* ignore */
          }
        }
        break;
      case 'drive':
        // The admin attached, changed or removed the room's Google Drive folder.
        this._emit('drive', msg.drive || null);
        break;
      case 'ice':
        // Fresh TURN credentials, sent before the ones from the welcome expire.
        if (Array.isArray(msg.iceServers)) this._emit('ice', msg.iceServers);
        break;
      case 'peer-joined':
        this._emit('peer-joined', msg);
        break;
      case 'peer-left':
        this._emit('peer-left', msg);
        break;
      case 'signal':
        this._emit('signal', msg);
        break;
      default:
        break;
    }
  }

  _syncClock(n) {
    for (let i = 0; i < n; i++) {
      const timer = setTimeout(() => {
        this._syncTimers.delete(timer);
        this.send({ type: 'time', c: localNow() });
      }, i * 150);
      this._syncTimers.add(timer);
    }
  }

  _clearSyncTimers() {
    for (const timer of this._syncTimers) clearTimeout(timer);
    this._syncTimers.clear();
  }

  /** Send on `ws` if it is open. A socket that is closing can still throw: that is no reason to fail the caller. */
  _sendOn(ws, msg) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  send(msg) {
    return this._sendOn(this.ws, msg);
  }

  signal(to, data) {
    this.send({ type: 'signal', to, data });
  }

  rename(name) {
    if (this.joinInfo) this.joinInfo.name = name;
    this.send({ type: 'rename', name });
  }

  close() {
    this.closed = true;
    clearInterval(this._timeTimer);
    clearTimeout(this._attemptTimer);
    clearTimeout(this._busyTimer);
    clearTimeout(this._reconnectTimer);
    clearTimeout(this._giveUpTimer);
    this._clearSyncTimers();
    if (this._pending) {
      // Closed while the first join was still waiting: end that wait too (its give-up timer is gone).
      const { reject } = this._pending;
      this._pending = null;
      reject(Object.assign(new Error('Joining was cancelled.'), { code: 'closed' }));
    }
    try {
      this.send({ type: 'leave' });
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

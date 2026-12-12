// Full-mesh WebRTC: one RTCPeerConnection per remote participant.
// Audio/video and data (chat, movie sync) go directly browser-to-browser;
// the server only relays the initial handshake.

const CHUNK = 12 * 1024;

// Limits for chunked JSON messages on the data channel. A peer is not trusted: everything it sends is
// bounded, so a malicious one cannot make us allocate or loop without limit.
// sync.js accepts subtitle text up to 5 MiB; JSON escaping can inflate it, so the cap sits well above that.
const MAX_MESSAGE = 12 * 1024 * 1024; // chars of one reassembled message
const MAX_CHUNKS = Math.ceil(MAX_MESSAGE / CHUNK);
const MAX_MID = 32; // chars of a message id
const MAX_ASSEMBLIES = 12; // messages being reassembled at once, per peer
const MAX_BUFFERED = 2 * MAX_MESSAGE; // chars held by all unfinished messages of a peer
// Chars waiting in a ChunkSender queue. A peer that stops reading would otherwise make it grow without end;
// past this the link is treated as stuck (see ChunkSender.onoverflow).
export const MAX_QUEUED = 2 * MAX_MESSAGE;
const ASSEMBLY_TIMEOUT_MS = 30 * 1000; // an unfinished message is dropped when its last chunk is this old

// The JSON channel queues outgoing chunks while more than DATA_HIGH bytes are buffered, like the film channel.
const DATA_HIGH = 1024 * 1024;
const DATA_LOW = 256 * 1024;

// The film channel carries binary film pieces only, so they never queue up in front of chat and sync
// messages on the JSON channel. Sends wait in a queue while more than FILM_HIGH bytes are buffered; small
// control messages (`urgent`: a request, a refusal, a cancel) skip that queue, so they wait behind at most
// FILM_HIGH bytes of pieces, not behind every piece queued for that friend.
const FILM_HIGH = 1024 * 1024;
const FILM_LOW = 256 * 1024;
// Film bytes that may wait in one peer's queue. The swarm serves a few pieces of 1 MiB at once per friend (and
// waits for them to leave the queue before it takes more); this is the hard limit behind that.
export const MAX_FILM_QUEUED = 16 * 1024 * 1024;
// ICE candidates kept while the remote description is not set yet.
const MAX_PENDING_CANDIDATES = 128;

// Rebuilding a link: at most MAX_REBUILDS in a row without the channel opening, at least MIN_REBUILD_MS apart.
const MAX_REBUILDS = 6;
const MIN_REBUILD_MS = 1000;
// The attempt counter decays: when the last rebuild of a peer is older than this, it starts from zero again.
// Longer than the longest backoff delay (8000 * 2**3 = 64 s on the higher-id side), or that side would reset before the cap.
const REBUILD_DECAY_MS = 5 * 60 * 1000;
// Watchdog of a link that does not connect: ICE restarts WATCHDOG_FIRST_MS, then 4 s more each time up to
// WATCHDOG_MAX_MS, after its start (8, 20, 36, 56, 76 and 96 s with these values); after MAX_ICE_RESTARTS, a rebuild.
// Two phones on mobile data (both behind the carrier's NAT, both relayed) can take several restarts.
const WATCHDOG_FIRST_MS = 8000;
const WATCHDOG_STEP_MS = 4000;
const WATCHDOG_MAX_MS = 20000;
const MAX_ICE_RESTARTS = 6;
// A local offer that is still unanswered after this long is considered lost (a normal answer takes a round trip).
const OFFER_STALE_MS = 3000;
// Offers from one peer that we take per OFFER_WINDOW_MS; more are ignored. A peer offers when the link is set up or
// rebuilt, when it first shares its screen, and when ICE restarts: a few times a minute, up to about 10 on a link that
// keeps failing (MAX_REBUILDS rebuilds, a few watchdog restarts). Each answer (and the candidates after it) counts
// against our signaling budget on the server, so a peer that kept offering could otherwise make us send more than the
// budget allows, and have our signals to everyone dropped. At 20 a minute, the others of a full room of 12 cannot.
export const MAX_OFFERS_PER_PEER = 20;
export const OFFER_WINDOW_MS = 60 * 1000;

// Upload budget per outgoing video stream, by number of remote peers:
// in a mesh every participant uploads one copy per peer.
function videoBudget(peerCount, lowPower) {
  let kbps;
  if (peerCount <= 1) kbps = 1500;
  else if (peerCount === 2) kbps = 1000;
  else if (peerCount <= 4) kbps = 600;
  else kbps = 350;
  if (lowPower) kbps = Math.min(kbps, 400);
  return kbps * 1000;
}

// A shared screen gets most of the upload while it is on (text needs bits), and the sharer's camera less.
export function screenBudget(peerCount, lowPower) {
  let kbps;
  if (peerCount <= 1) kbps = 2500;
  else if (peerCount === 2) kbps = 1800;
  else if (peerCount <= 4) kbps = 1000;
  else kbps = 600;
  if (lowPower) kbps = Math.min(kbps, 800);
  return kbps * 1000;
}
const CAMERA_WHILE_SHARING = 250 * 1000;

/**
 * Tell a peer's camera from its shared screen. Both arrive as video tracks; the sender puts its camera and
 * microphone in one stream and the screen in another, so the camera is the video track of the stream that
 * also carries the audio. `videoBySid` maps stream id -> video track, in arrival order (latest last).
 * Returns { camera, screen } (tracks or null).
 */
export function routeVideo(audioSid, videoBySid) {
  let cameraSid;
  if (audioSid !== null && audioSid !== undefined) cameraSid = audioSid;
  else cameraSid = videoBySid.keys().next().value; // no audio seen yet: the first video is the camera
  let camera = null;
  let screen = null;
  for (const [sid, track] of videoBySid) {
    if (sid === cameraSid) camera = track;
    else screen = track; // the latest other stream
  }
  return { camera, screen };
}

/**
 * Puts the chunks of one message back together. Strict on purpose: the first chunk of a message id fixes its
 * chunk count, every chunk must be in range with a bounded size, and unfinished messages are limited in
 * number, in total size and in age (the oldest are dropped first).
 */
export class Reassembler {
  constructor() {
    this.parts = new Map(); // mid -> { n, parts: string[], got, chars, last }
    this.total = 0; // chars held in all assemblies
  }

  _drop(mid) {
    const a = this.parts.get(mid);
    if (!a) return;
    this.total -= a.chars;
    this.parts.delete(mid);
  }

  /** Drop assemblies whose last chunk is older than the timeout. */
  sweep(now = Date.now()) {
    for (const [mid, a] of this.parts) if (now - a.last > ASSEMBLY_TIMEOUT_MS) this._drop(mid);
  }

  clear() {
    this.parts.clear();
    this.total = 0;
  }

  /** Take one `_chunk` message. Returns the complete string when this chunk finished a message, else null. */
  add(msg, now = Date.now()) {
    this.sweep(now);
    const { mid, n, i, d } = msg;
    if (typeof mid !== 'string' || !mid || mid.length > MAX_MID) return null;
    const ok = Number.isInteger(n) && Number.isInteger(i) && n > 1 && n <= MAX_CHUNKS && i >= 0 && i < n && typeof d === 'string' && d.length <= CHUNK;
    let a = this.parts.get(mid);
    if (!ok || (a && a.n !== n)) {
      this._drop(mid); // a violation spoils the whole message
      return null;
    }
    if (!a) {
      a = { n, parts: new Array(n), got: 0, chars: 0, last: now };
      this.parts.set(mid, a);
      while (this.parts.size > MAX_ASSEMBLIES) this._drop(this.parts.keys().next().value);
    }
    a.last = now;
    if (a.parts[i] !== undefined) return null; // a repeated chunk changes nothing
    if (a.chars + d.length > MAX_MESSAGE) {
      this._drop(mid);
      return null;
    }
    a.parts[i] = d;
    a.got++;
    a.chars += d.length;
    this.total += d.length;
    if (a.got === a.n) {
      this._drop(mid);
      return a.parts.join('');
    }
    // Over the total budget: the oldest messages go (the current one is alone at most MAX_MESSAGE).
    while (this.total > MAX_BUFFERED) this._drop(this.parts.keys().next().value);
    return null;
  }
}

/**
 * Sends strings on a data channel, splitting long ones into chunks. A long message is queued and handed to
 * the channel while its buffer is below DATA_HIGH; anything sent while the queue is not empty waits behind
 * it, so messages keep their order. At most MAX_QUEUED chars wait: a message that would go past that empties the
 * queue, is not sent, and calls onoverflow (the peer is not reading, so the link is stuck).
 */
export class ChunkSender {
  constructor(dc, maxQueued = MAX_QUEUED) {
    this.dc = dc;
    this.queue = []; // { s, mid, n, i } — i is the next chunk to send; mid is null for a short message
    this.queued = 0; // chars of the messages in the queue
    this.maxQueued = maxQueued;
    /** @type {(() => void)|null} */
    this.onoverflow = null;
    dc.bufferedAmountLowThreshold = DATA_LOW;
  }

  /** Returns false if the channel is not open, or the message did not fit in the queue. */
  send(s) {
    if (this.dc.readyState !== 'open') return false;
    // The shortcut is only taken while the channel is draining: otherwise short messages too wait in the bounded
    // queue, so a channel that stays open but stops draining ends in onoverflow (a reconnect) instead of growing
    // the browser's buffer without limit.
    if (s.length <= CHUNK && !this.queue.length && this.dc.bufferedAmount <= DATA_HIGH) {
      try {
        this.dc.send(s);
      } catch (err) {
        console.warn('data channel send failed', err);
        this.clear();
        return false;
      }
      return true;
    }
    if (this.queued + s.length > this.maxQueued) {
      this.clear();
      this.onoverflow?.();
      return false;
    }
    if (s.length <= CHUNK) {
      this.queue.push({ s, mid: null, n: 1, i: 0 });
    } else {
      const mid = Math.random().toString(36).slice(2);
      this.queue.push({ s, mid, n: Math.ceil(s.length / CHUNK), i: 0 });
    }
    this.queued += s.length;
    this.pump();
    return true;
  }

  pump() {
    const dc = this.dc;
    while (this.queue.length && dc.readyState === 'open' && dc.bufferedAmount <= DATA_HIGH) {
      const m = this.queue[0];
      try {
        dc.send(m.mid === null ? m.s : JSON.stringify({ type: '_chunk', mid: m.mid, i: m.i, n: m.n, d: m.s.slice(m.i * CHUNK, (m.i + 1) * CHUNK) }));
      } catch (err) {
        console.warn(`data channel send failed: ${this.queue.length} queued messages dropped`, err);
        this.clear();
        return;
      }
      if (++m.i >= m.n) {
        this.queue.shift();
        this.queued -= m.s.length;
      }
    }
  }

  clear() {
    this.queue = [];
    this.queued = 0;
  }
}

/**
 * Binary film messages for one peer's film channel. A message goes to the channel while its buffer is at or below
 * FILM_HIGH, otherwise it waits here. Every message carries a tag, so drop() can take back what was not yet handed
 * to the channel, and whenSent(tag) tells when the last message with that tag left the queue (or was dropped).
 * At most `maxQueued` bytes wait: a peer that stops reading cannot make us buffer without end.
 */
export class FilmQueue {
  constructor(ch, maxQueued = MAX_FILM_QUEUED) {
    this.ch = ch;
    this.queue = []; // [{ buf, tag }]
    this.queued = 0; // bytes in queue
    this.maxQueued = maxQueued;
    this.tags = new Map(); // tag -> messages with it in the queue
    this.waiters = new Map(); // tag -> [resolve]
  }

  /** Returns false if the channel is not open, or the message does not fit in the queue. */
  send(buf, tag = '', { urgent = false } = {}) {
    if (this.ch.readyState !== 'open') return false;
    if (urgent) {
      try {
        this.ch.send(buf);
        return true;
      } catch {
        return false;
      }
    }
    if (this.queued + buf.byteLength > this.maxQueued) return false;
    this.queue.push({ buf, tag });
    this.queued += buf.byteLength;
    this.tags.set(tag, (this.tags.get(tag) || 0) + 1);
    this.pump();
    return true;
  }

  pump() {
    const ch = this.ch;
    while (this.queue.length && ch.readyState === 'open' && ch.bufferedAmount <= FILM_HIGH) {
      const m = this.queue.shift();
      this.queued -= m.buf.byteLength;
      try {
        ch.send(m.buf);
      } catch {
        this.queue.unshift(m); // counted as dropped by clear()
        this.queued += m.buf.byteLength;
        this.clear();
        return;
      }
      this._left(m.tag);
    }
  }

  /** Remove the queued (not yet handed to the channel) messages with this tag, or for which `tag(t)` is true. Returns the tags dropped. */
  drop(tag) {
    const match = typeof tag === 'function' ? tag : (t) => t === tag;
    const gone = new Set();
    if (!this.queue.length) return gone;
    this.queue = this.queue.filter((m) => {
      if (!match(m.tag)) return true;
      this.queued -= m.buf.byteLength;
      gone.add(m.tag);
      this._left(m.tag);
      return false;
    });
    return gone;
  }

  /** Resolves when no message with this tag waits in the queue any more (sent, dropped, or the queue cleared). */
  whenSent(tag) {
    if (!this.tags.get(tag)) return Promise.resolve();
    return new Promise((resolve) => {
      const list = this.waiters.get(tag) || [];
      list.push(resolve);
      this.waiters.set(tag, list);
    });
  }

  /** Bytes not yet delivered to the network: queued here or buffered by the channel. */
  get backlog() {
    return this.queued + (this.ch.readyState === 'open' ? this.ch.bufferedAmount : 0);
  }

  clear() {
    this.queue = [];
    this.queued = 0;
    this.tags.clear();
    const waiters = [...this.waiters.values()].flat();
    this.waiters.clear();
    for (const w of waiters) w();
  }

  _left(tag) {
    const n = (this.tags.get(tag) || 1) - 1;
    if (n > 0) {
      this.tags.set(tag, n);
      return;
    }
    this.tags.delete(tag);
    const list = this.waiters.get(tag);
    if (!list) return;
    this.waiters.delete(tag);
    for (const w of list) w();
  }
}

class Peer {
  constructor(mesh, id, name) {
    this.mesh = mesh;
    this.id = id;
    this.name = name;
    this.polite = mesh.selfId < id;
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.stream = new MediaStream(); // camera and microphone
    this.screenStream = new MediaStream(); // a shared screen (its track stays, without frames, after a share ends)
    this._audioSid = null; // stream id of the incoming audio
    this._videoBySid = new Map(); // stream id -> incoming video track
    this.media = { audio: false, video: false };
    this.chunks = new Reassembler();
    this.pendingCandidates = [];
    this.open = false;
    this.closed = false; // set by close()
    // Names this RTCPeerConnection in every signal we send, so the other side can tell a rebuilt connection of
    // ours from the one it knows (and drop candidates meant for an old one). `remoteConn` is theirs, once known.
    this.connId = Math.random().toString(36).slice(2, 14);
    this.remoteConn = null;
    this.startedAt = Date.now(); // for the times in ICE reports
    this._candidates = null; // own candidates by type, counted while gathering (ICE reports)
    this._candidateErrors = new Set(); // reported once each

    const pc = new RTCPeerConnection(mesh.rtcConfig());
    this.pc = pc;
    // Our own outgoing tracks get dedicated send-only transceivers, so turning
    // the camera on/off later is just a replaceTrack() — no renegotiation.
    this.audioTx = pc.addTransceiver('audio', { direction: 'sendonly', streams: [mesh.outStream] });
    this.videoTx = pc.addTransceiver('video', { direction: 'sendonly', streams: [mesh.outStream] });
    this.audioTx.sender.replaceTrack(mesh.tracks.audio || null).catch(() => {});
    this.videoTx.sender.replaceTrack(mesh.tracks.video || null).catch(() => {});
    // The screen gets its transceiver the first time we share (a renegotiation), so a room where nobody shares
    // has no extra media section. A link built during a share starts with it.
    this.screenTx = null;
    if (mesh.tracks.screen) this._addScreenTx();
    this._preferCodecs();

    this.dc = pc.createDataChannel('data', { negotiated: true, id: 0, ordered: true });
    this.dc.binaryType = 'arraybuffer';
    this.writer = new ChunkSender(this.dc);
    // The other side has stopped reading: drop the link (onclose then rebuilds it) rather than buffer without end.
    this.writer.onoverflow = () => {
      console.warn(`data channel to ${this.id} is not draining: reconnecting`);
      try {
        this.dc.close();
      } catch { /* already closing */ }
    };
    // Unfinished incoming messages are dropped when they go stale, even if no further chunk arrives.
    this._sweepTimer = setInterval(() => this.chunks.sweep(), ASSEMBLY_TIMEOUT_MS / 3);
    this.dc.onopen = () => {
      this.open = true;
      this.mesh._applyBitrates();
      this.mesh._attempts.delete(this.id); // the link works: forget earlier rebuild attempts
      this.mesh._emit('channel-open', { peer: this });
    };
    this.dc.onbufferedamountlow = () => this.writer.pump();
    this.dc.onclose = () => {
      this.open = false;
      this.writer.clear();
      this.chunks.clear();
      // Closed by the other side (or the network), not by us: a negotiated channel never reopens.
      if (!this.closed) this.mesh._channelClosed(this);
    };
    this.dc.onmessage = (ev) => this._onData(ev.data);

    // Second negotiated channel (id 1): film pieces. Reliable and ordered, like the first.
    this.filmOpen = false;
    this.film = pc.createDataChannel('film', { negotiated: true, id: 1, ordered: true });
    this.film.binaryType = 'arraybuffer';
    this.filmOut = new FilmQueue(this.film);
    this.film.bufferedAmountLowThreshold = FILM_LOW;
    this.film.onopen = () => {
      this.filmOpen = true;
      this.mesh._emit('film-open', { peer: this });
    };
    this.film.onclose = () => {
      const was = this.filmOpen;
      this.filmOpen = false;
      this.filmOut.clear();
      // A peer we closed ourselves is reported by 'peer-removed'; a stale one must not disturb its replacement.
      if (was && !this.closed) this.mesh._emit('film-close', { peer: this });
    };
    this.film.onbufferedamountlow = () => this.filmOut.pump();
    this.film.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) this.mesh._emit('film', { peer: this, data: ev.data });
    };

    pc.ontrack = (ev) => {
      const sid = ev.streams[0]?.id ?? '';
      if (ev.track.kind === 'audio') {
        this._audioSid = sid;
        this._setTrack(this.stream, 'audio', ev.track);
      } else {
        this._videoBySid.delete(sid); // re-insert: the latest stays last
        this._videoBySid.set(sid, ev.track);
        // A camera that is off sends no frames: its track is muted. See _route.
        ev.track.addEventListener('mute', () => this._route());
        ev.track.addEventListener('unmute', () => this._route());
      }
      this._route();
    };
    // Encodings can be missing until a negotiation is done (e.g. for a screen transceiver just added).
    pc.onsignalingstatechange = () => {
      if (pc.signalingState === 'stable' && !this.closed) this.mesh._applyBitrates();
    };
    pc.onnegotiationneeded = async () => {
      if (this.closed) return;
      try {
        this.makingOffer = true;
        // Set before the await: the signaling state is already have-local-offer while it runs, and an offer of
        // theirs in that moment must not find an offer time of 0 (or an old one) and think ours long lost.
        this.offerSentAt = Date.now();
        await pc.setLocalDescription();
        if (this.closed) return;
        if (pc.localDescription?.type === 'offer') this.offerSentAt = Date.now();
        mesh.signaling.signal(id, { description: pc.localDescription, conn: this.connId });
      } catch (err) {
        console.warn('negotiation failed', err);
      } finally {
        this.makingOffer = false;
      }
    };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) mesh.signaling.signal(id, { candidate, conn: this.connId });
      if (candidate && this._candidates && candidate.type) this._candidates[candidate.type] = (this._candidates[candidate.type] || 0) + 1;
    };
    // ICE reports: what this browser found for the link (a missing relay means it could not reach the TURN server),
    // and the errors the STUN/TURN servers gave it.
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'gathering') this._candidates = {};
      else if (pc.iceGatheringState === 'complete') this._reportCandidates(true);
    };
    pc.onicecandidateerror = (e) => {
      const key = `${e.errorCode} ${e.url}`;
      if (this._candidateErrors.has(key) || this._candidateErrors.size >= 20) return;
      this._candidateErrors.add(key);
      this._report({ event: 'candidate-error', code: e.errorCode, url: e.url });
    };
    this._report({ event: 'start' });
    // Watchdog: if the connection doesn't come up, restart ICE (fresh
    // candidates). Covers rare negotiation races and network changes.
    this._attempts = 0;
    const watchdog = () => {
      this._watchdog = setTimeout(() => {
        this._watchdog = 0;
        if (this.closed || pc.connectionState === 'connected' || pc.connectionState === 'closed') return;
        if (++this._attempts > MAX_ICE_RESTARTS) {
          // Never got the data channel open: ICE restarts did not help, a fresh connection may (rate-limited).
          if (!this.open && this.dc.readyState !== 'open') this.mesh._channelClosed(this);
          return;
        }
        this._reportCandidates(false); // a TURN server that does not answer can hold gathering open for long
        this._report({ event: 'restart', attempt: this._attempts });
        if (pc.signalingState === 'have-local-offer') {
          // Our offer (first or ICE restart) got no answer: lost on the way, e.g. while a socket reconnected. restartIce() does nothing
          // until the negotiation is over, so send the same offer again: answering it twice is harmless.
          if (mesh.signaling.joined && pc.localDescription) mesh.signaling.signal(id, { description: pc.localDescription, conn: this.connId });
        } else {
          try {
            pc.restartIce();
          } catch {
            /* ignore */
          }
        }
        watchdog();
      }, Math.min(WATCHDOG_FIRST_MS + this._attempts * WATCHDOG_STEP_MS, WATCHDOG_MAX_MS));
    };
    watchdog();
    this._rearmWatchdog = () => {
      if (this._watchdog || this.closed) return;
      this._attempts = 0;
      watchdog();
    };
    pc.onconnectionstatechange = () => {
      if (this.closed) return;
      const s = pc.connectionState;
      this.mesh._emit('peer-state', { peer: this, state: s });
      if (s === 'connected' || s === 'failed') this._reportCandidates(false);
      this._report({ event: 'state', state: s });
      if (s === 'connected' && (this.mesh.debug || this.mesh.reportIce)) this._logRoute();
      // A link that worked and drops (network change): the watchdog stopped once it was up, so start it again.
      if (s === 'disconnected' || s === 'failed') this._rearmWatchdog();
      if ((s === 'failed' || s === 'closed') && this.orphaned) {
        this.mesh.removePeer(this.id); // gone while we were offline: nothing to restore
        return;
      }
      if (s === 'failed') {
        try {
          pc.restartIce();
        } catch {
          /* ignore */
        }
      }
      if (s === 'disconnected') {
        clearTimeout(this._restartTimer);
        this._restartTimer = setTimeout(() => {
          if (pc.connectionState === 'disconnected') pc.restartIce?.();
        }, 4000);
      }
    };
  }

  /** The route this link's traffic takes (see selectedRoute()), or null before one is chosen. */
  async route() {
    try {
      return selectedRoute(await this.pc.getStats());
    } catch {
      return null; // closed
    }
  }

  /** Report this gathering round's own candidates once: when it completes (`done`), or earlier when it matters. */
  _reportCandidates(done) {
    if (!this._candidates) return;
    this._report({ event: 'gathered', candidates: this._candidates, done });
    this._candidates = null;
  }

  /** Send one ICE report to the server, when it asked for them (ICE_LOG): it logs how links connect. */
  _report(event) {
    if (!this.mesh.reportIce || this.closed) return;
    this.mesh.reportIce({ ...event, peer: this.id, t: Math.round((Date.now() - this.startedAt) / 100) / 10 });
  }

  /**
   * Which way this link goes once it connects, and again whenever ICE picks another pair (an ICE restart, a network
   * change): in the console with `?debug`, to the server when it asked (ICE_LOG). TURN traffic never passes
   * through our server, so only the browsers know.
   */
  async _logRoute() {
    const route = await this.route();
    if (this.closed || !route) return;
    const text = describeRoute(route);
    if (text !== this._loggedRoute) {
      if (this.mesh.debug) console.info(`[ice] ${this.name || this.id}: ${text}`);
      const { local, remote, protocol, relayProtocol, url } = route;
      this._report({ event: 'route', local, remote, protocol, relayProtocol, url });
    }
    this._loggedRoute = text;
    // Chrome tells us when the pair changes; elsewhere the next 'connected' logs it.
    const ice = this.pc.sctp?.transport?.iceTransport;
    if (ice && !this._routeWatch) {
      this._routeWatch = true;
      ice.addEventListener?.('selectedcandidatepairchange', () => !this.closed && this._logRoute());
    }
  }

  /**
   * Put the incoming tracks in their streams and tell the tiles ('track'). The camera's track is left out of
   * `stream` while it is muted (no frames: the camera is off, or nothing arrived yet): a <video> whose stream has a
   * video track does not start before the first frame in Chrome, so the microphone would stay silent until the
   * camera is turned on once.
   */
  _route() {
    if (this.closed) return;
    const { camera, screen } = routeVideo(this._audioSid, this._videoBySid);
    this._setTrack(this.stream, 'video', camera && !camera.muted ? camera : null);
    this._setTrack(this.screenStream, 'video', screen);
    this.mesh._emit('track', { peer: this });
  }

  /** Keep at most one track of `kind` in `stream`: `track`, or none. */
  _setTrack(stream, kind, track) {
    for (const t of stream.getTracks()) if (t.kind === kind && t !== track) stream.removeTrack(t);
    if (track && !stream.getTracks().includes(track)) stream.addTrack(track);
  }

  _addScreenTx() {
    this.screenTx = this.pc.addTransceiver('video', { direction: 'sendonly', streams: [this.mesh.screenStream] });
    this.screenTx.sender.replaceTrack(this.mesh.tracks.screen || null).catch(() => {});
    this._preferCodecs(this.screenTx);
  }

  _preferCodecs(tx = this.videoTx) {
    // Prefer VP8/H.264 for video (hardware support everywhere), Opus for audio.
    if (!tx.setCodecPreferences) return;
    const rank = (c) => (/vp8/i.test(c.mimeType) ? 0 : /h264/i.test(c.mimeType) ? 1 : /vp9/i.test(c.mimeType) ? 2 : 3);
    // Our video transceivers only send, so the codecs this browser can send are the ones to list. Some browsers
    // (older Chrome) only accept the receiver's list, and a device that can decode a codec it cannot encode (AV1,
    // HEVC) makes the receiver's list fail elsewhere: try the sender's first, then the receiver's.
    for (const Kind of [globalThis.RTCRtpSender, globalThis.RTCRtpReceiver]) {
      try {
        const caps = Kind?.getCapabilities?.('video');
        if (!caps) continue;
        tx.setCodecPreferences([...caps.codecs].sort((a, b) => rank(a) - rank(b)));
        return;
      } catch {
        /* this list was refused: try the next, else keep the defaults */
      }
    }
  }

  handleSignal(data) {
    // Process signaling messages strictly in order.
    this._queue = (this._queue || Promise.resolve()).then(() => this._handleSignal(data));
    return this._queue;
  }

  async _handleSignal(data) {
    const pc = this.pc;
    try {
      if (data.description) {
        const d = data.description;
        // "Perfect negotiation": https://w3c.github.io/webrtc-pc/#perfect-negotiation-example
        const readyForOffer = !this.makingOffer && (pc.signalingState === 'stable' || this.settingRemoteAnswer);
        const collision = d.type === 'offer' && !readyForOffer;
        this.ignoreOffer = !this.polite && collision;
        if (this.ignoreOffer) return;
        // An answer is only valid while our offer waits for it. One that arrives otherwise is a duplicate (the watchdog
        // re-sends an offer that looks lost, and both copies get answered) or late (the offer was rolled back): drop it,
        // or setRemoteDescription throws InvalidStateError ("Called in wrong state: stable").
        if (d.type === 'answer' && pc.signalingState !== 'have-local-offer') return;
        // From now on this is the connection of theirs we negotiate with: candidates of any other one are dropped.
        if (data.conn) this.remoteConn = data.conn;
        this.settingRemoteAnswer = d.type === 'answer';
        await pc.setRemoteDescription(d);
        this.settingRemoteAnswer = false;
        for (const c of this.pendingCandidates.splice(0)) await pc.addIceCandidate(c).catch(() => {});
        if (d.type === 'offer') {
          await pc.setLocalDescription();
          this.mesh.signaling.signal(this.id, { description: pc.localDescription, conn: this.connId });
        }
      } else if (data.candidate) {
        if (!pc.remoteDescription) {
          // Bounded: a peer could send candidates without ever sending a description.
          if (this.pendingCandidates.length < MAX_PENDING_CANDIDATES) this.pendingCandidates.push(data.candidate);
          return;
        }
        try {
          await pc.addIceCandidate(data.candidate);
        } catch (err) {
          if (!this.ignoreOffer) console.warn('addIceCandidate failed', err);
        }
      }
    } catch (err) {
      this.settingRemoteAnswer = false;
      console.warn('signal handling failed', err);
    }
  }

  send(msg) {
    return this.writer.send(JSON.stringify(msg));
  }

  /**
   * Send one binary film message (an ArrayBuffer or typed array); see FilmQueue. An `urgent` message (a few bytes)
   * goes to the channel at once, ahead of the queue; it cannot be dropped. Returns false if the film channel is not
   * open, or the queue is full.
   */
  sendFilm(buf, tag = '', opts = {}) {
    if (!this.filmOpen) return false;
    return this.filmOut.send(buf, tag, opts);
  }

  /** Remove queued (not yet handed to the channel) film messages with this tag (or matching it, a function). */
  dropFilm(tag) {
    return this.filmOut.drop(tag);
  }

  /** Resolves once no film message with this tag waits to be handed to the channel. */
  whenFilmSent(tag) {
    return this.filmOut.whenSent(tag);
  }

  /** Bytes of film data not yet delivered to the network (queued or buffered). */
  get filmBacklog() {
    return this.filmOut.backlog;
  }

  _onData(raw) {
    if (typeof raw !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg && msg.type === '_chunk') {
      const whole = this.chunks.add(msg);
      if (whole === null) return;
      try {
        msg = JSON.parse(whole);
      } catch {
        return;
      }
      if (msg && msg.type === '_chunk') return; // chunks do not nest
    }
    if (msg && typeof msg.type === 'string') this.mesh._emit('message', { peer: this, msg });
  }

  close() {
    this.closed = true;
    clearTimeout(this._restartTimer);
    clearTimeout(this._rebuildTimer);
    clearTimeout(this._watchdog);
    clearTimeout(this._staleCheck);
    clearInterval(this._sweepTimer);
    this.writer.clear();
    this.filmOut.clear();
    this.chunks.clear();
    this.pendingCandidates = [];
    try {
      this.dc.close();
      this.film.close();
    } catch {
      /* ignore */
    }
    this.pc.close();
  }
}

/**
 * The candidate pair a link uses, from its getStats() report: { relayed, local, remote, protocol, relayProtocol,
 * url }, where local and remote are candidate types (host, srflx, prflx, relay) and url is the TURN server our
 * relay candidate came from (Chrome only). Null while no pair is selected.
 */
export function selectedRoute(report) {
  if (!report) return null;
  let pair = null;
  for (const s of report.values()) {
    if (s.type === 'transport' && s.selectedCandidatePairId) pair = report.get(s.selectedCandidatePairId) || pair;
  }
  // Firefox has no transport stats: it marks the pair itself.
  if (!pair) for (const s of report.values()) if (s.type === 'candidate-pair' && s.selected) pair = s;
  if (!pair) return null;
  const local = report.get(pair.localCandidateId);
  const remote = report.get(pair.remoteCandidateId);
  if (!local || !remote) return null;
  return {
    relayed: local.candidateType === 'relay' || remote.candidateType === 'relay',
    local: local.candidateType || '?',
    remote: remote.candidateType || '?',
    protocol: local.protocol || '?',
    relayProtocol: local.relayProtocol || null,
    url: local.url || null,
  };
}

/** One line for the console: "TURN relay (ours, via turn:host:3478, udp) · local relay ↔ remote srflx". */
export function describeRoute(r) {
  const pairText = `local ${r.local} ↔ remote ${r.remote}, ${r.protocol}`;
  if (!r.relayed) return `direct (${pairText})`;
  const side = r.local === 'relay' ? (r.remote === 'relay' ? 'both sides' : 'ours') : 'theirs';
  const via = r.local === 'relay' ? [r.url && `via ${r.url}`, r.relayProtocol && `to TURN over ${r.relayProtocol}`].filter(Boolean) : [];
  return `TURN relay (${[side, ...via].join(', ')}) · ${pairText}`;
}

/**
 * The ICE servers this browser accepts. A browser refuses to create any RTCPeerConnection when one server in the
 * list is unusable to it (a malformed URL, a TURN server without credentials): every call would fail. The server
 * checks its settings at startup, but a browser can be stricter, so the servers are tried here too and the refused
 * ones left out (direct connections still work on most networks).
 */
export function usableIceServers(servers) {
  if (!Array.isArray(servers)) return [];
  if (!servers.length || typeof RTCPeerConnection !== 'function') return servers;
  const accepts = (list) => {
    try {
      new RTCPeerConnection({ iceServers: list, bundlePolicy: 'max-bundle' }).close();
      return true;
    } catch {
      return false;
    }
  };
  if (accepts(servers)) return servers;
  const ok = servers.filter((s) => accepts([s]));
  console.warn(`This browser refused ${servers.length - ok.length} of ${servers.length} ICE servers; using the others.`);
  return ok;
}

/** Set the upload limit of a sender (and how it degrades), if it changed. */
function capSender(sender, maxBitrate, degradation) {
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) return;
    const enc = params.encodings[0];
    if (enc.maxBitrate === maxBitrate && (!degradation || params.degradationPreference === degradation)) return;
    enc.maxBitrate = maxBitrate;
    if (degradation) params.degradationPreference = degradation;
    sender.setParameters(params).catch(() => {
      if (!degradation) return;
      // Not every browser takes degradationPreference: set the bitrate at least.
      const p = sender.getParameters();
      if (!p.encodings?.length) return;
      p.encodings[0].maxBitrate = maxBitrate;
      sender.setParameters(p).catch(() => {});
    });
  } catch {
    /* ignore */
  }
}

export class Mesh extends EventTarget {
  constructor(signaling, selfId, iceServers) {
    super();
    this.signaling = signaling;
    this.selfId = selfId;
    this.iceServers = usableIceServers(iceServers);
    this.peers = new Map();
    this.tracks = { audio: null, video: null, screen: null };
    this.outStream = new MediaStream(); // camera and microphone
    this.screenStream = new MediaStream(); // our shared screen, in a stream of its own (see routeVideo)
    this.lowPower = false;
    this.debug = false; // log each link's route (see Peer._logRoute)
    this.reportIce = null; // (report) => void, when the server asked for ICE reports (see Peer._report)
    this.relayOnly = false; // test switch: candidates through TURN only, so a link connects through it or not at all

    // The newcomer initiates connections to everyone already in the room;
    // existing members wait for its offer. Avoiding simultaneous offers
    // ("glare") keeps the first connection fast and reliable.
    this.names = new Map();
    signaling.addEventListener('peer-joined', (e) => {
      this.names.set(e.detail.id, e.detail.name);
      const known = this.peers.get(e.detail.id);
      if (known) known.orphaned = false; // a member again
      this._emit('peer-announced', { id: e.detail.id, name: e.detail.name });
    });
    signaling.addEventListener('peer-left', (e) => this.removePeer(e.detail.id));
    signaling.addEventListener('signal', (e) => {
      const { from } = e.detail;
      let { data } = e.detail;
      if (!data || typeof data !== 'object') return;
      if (data.description?.type === 'offer' && !this._takeOffer(from)) return;
      // Which RTCPeerConnection of theirs this belongs to (older clients send none).
      const conn = typeof data.conn === 'string' && data.conn && data.conn.length <= 32 ? data.conn : null;
      if (data.conn !== undefined && conn !== data.conn) data = { ...data, conn: undefined };
      let peer = this.peers.get(from);
      if (!peer) peer = this.addPeer(from, this.names.get(from) || '');
      else if (data.description?.type === 'offer' && (this._isNewRemoteConn(peer, conn) || this._needsFreshPeer(peer))) {
        // An offer from a rebuilt connection of theirs (a different conn id: our link may still look open while
        // theirs is gone, and its description could never be applied to ours), or one our link cannot take:
        // only a fresh RTCPeerConnection of ours can get the negotiated channels open again.
        peer = this._rebuildLimited(from);
      } else if (data.description?.type !== 'offer' && conn && peer.remoteConn && conn !== peer.remoteConn) {
        // An answer or a candidate of a connection of theirs that this link does not (or no longer) negotiate with:
        // a late answer from an old one would otherwise make us drop every candidate of the current one.
        return;
      }
      if (peer) peer.handleSignal(data);
    });
    // Our own connection to the server was lost and is back. The server may have told the others that we
    // left (they then closed their side of our links) or not (it restarted, or it was a short blip).
    // Which one it was is visible in the links themselves, so judge each peer by its link state.
    signaling.addEventListener('reconnected', (e) => {
      const ids = new Set(e.detail.peers.map((p) => p.id));
      for (const p of e.detail.peers) {
        const have = this.peers.get(p.id);
        if (!have) this.addPeer(p.id, p.name);
        else if (!this._linkHealthy(have)) this.rebuildPeer(p.id, p.name); // we initiate, as a newcomer does
      }
      for (const [id, peer] of [...this.peers]) {
        if (ids.has(id)) {
          peer.orphaned = false;
          continue;
        }
        // Not in the room any more. A link that still works is kept for now (the server may just not list them
        // yet), but marked: when it drops, the peer is removed instead of rebuilt.
        if (peer.pc.connectionState !== 'connected') this.removePeer(id);
        else peer.orphaned = true;
      }
    });
    this._attempts = new Map(); // peerId -> rebuilds since its data channel was last open
    this._lastRebuild = new Map(); // peerId -> time of the last rebuild
    this._offers = new Map(); // peerId -> { times: when we took its offers within OFFER_WINDOW_MS, warned: when we last said we ignore it }
  }

  /** May we take (and so answer) another offer from this peer? Counts it when we may. Kept across rebuilds of the link. */
  _takeOffer(id) {
    const now = Date.now();
    const seen = this._offers.get(id) || { times: [], warned: 0 };
    seen.times = seen.times.filter((t) => now - t < OFFER_WINDOW_MS);
    this._offers.set(id, seen);
    if (seen.times.length >= MAX_OFFERS_PER_PEER) {
      if (now - seen.warned >= OFFER_WINDOW_MS) {
        seen.warned = now;
        console.warn(`ignoring offers from ${id}: more than ${MAX_OFFERS_PER_PEER} in a minute`);
      }
      return false;
    }
    seen.times.push(now);
    return true;
  }

  /** Does this offer come from another RTCPeerConnection of theirs than the one our link negotiated with? */
  _isNewRemoteConn(peer, conn) {
    return !!conn && !!peer.remoteConn && conn !== peer.remoteConn;
  }

  /**
   * Can this peer not take a new offer from the other side? Either its data channel is dead, or we are the
   * impolite side and our own first offer got no answer for a long time (it was lost, e.g. the other side's
   * socket was down): we would ignore their offer and nobody would retry, so we yield. Only the impolite side
   * does this; the polite side already rolls back on a collision, so the two sides cannot both rebuild. A
   * young unanswered offer may just be a normal collision: the other side's rollback sorts that out, but if it
   * is still unanswered when it turns stale we rebuild then (our new offer is handled by the polite side).
   */
  _needsFreshPeer(peer) {
    if (peer.dc.readyState === 'closed') return true;
    const pc = peer.pc;
    if (peer.open || peer.polite || peer.makingOffer || pc.signalingState !== 'have-local-offer' || pc.remoteDescription) return false;
    const wait = OFFER_STALE_MS - (Date.now() - (peer.offerSentAt ?? Date.now()));
    if (wait <= 0) return true;
    if (peer._staleCheck) return false; // one pending check is enough
    peer._staleCheck = setTimeout(() => {
      peer._staleCheck = null;
      if (this.peers.get(peer.id) !== peer || peer.closed || peer.open || pc.signalingState !== 'have-local-offer' || pc.remoteDescription) return;
      this._rebuildLimited(peer.id);
    }, wait + 50);
    return false;
  }

  /**
   * rebuildPeer() for rebuilds that a timer or the other side asked for: they share one attempt counter (reset
   * when the channel opens, or when the last rebuild is over a minute old) and keep a minimum distance, so a
   * member that keeps closing its channel and sending offers cannot make us rebuild without limit. Returns
   * null when it holds back.
   */
  _rebuildLimited(id) {
    const n = this._attemptCount(id);
    if (n >= MAX_REBUILDS || Date.now() - (this._lastRebuild.get(id) || 0) < MIN_REBUILD_MS) return null;
    this._attempts.set(id, n + 1);
    return this.rebuildPeer(id);
  }

  /** Rebuilds since the channel last opened; forgotten when the last one is over REBUILD_DECAY_MS ago. */
  _attemptCount(id) {
    if (Date.now() - (this._lastRebuild.get(id) || 0) > REBUILD_DECAY_MS) this._attempts.delete(id);
    return this._attempts.get(id) || 0;
  }

  _linkHealthy(peer) {
    const s = peer.pc.connectionState;
    return peer.dc.readyState === 'open' && s !== 'closed' && s !== 'failed';
  }

  /**
   * The data channel of a peer closed while we still consider the person a member: rebuild the connection.
   * Only one side may start it, or both would offer at once and keep replacing each other's connections.
   * The side with the lower id goes first (soon). The other side normally gets that offer and rebuilds when it
   * arrives (see the 'signal' handler); it only acts on its own after a long wait, in case the other side
   * does not know that the link is dead (e.g. it still holds a stale half-open channel).
   */
  _channelClosed(peer) {
    const id = peer.id;
    if (peer.orphaned) {
      this.removePeer(id); // they left while we were offline: no one to rebuild the link with
      return;
    }
    const n = this._attemptCount(id);
    if (n >= MAX_REBUILDS) return; // keeps failing: leave it to the user (reload) instead of looping forever
    const delay = (this.selfId < id ? 1000 : 8000) * 2 ** Math.min(n, 3);
    clearTimeout(peer._rebuildTimer);
    peer._rebuildTimer = setTimeout(() => {
      if (this.peers.get(id) !== peer || peer.closed || peer.dc.readyState === 'open') return;
      if (!this.signaling.joined) return; // 'reconnected' sorts the peers out once we are back
      this._rebuildLimited(id);
    }, delay);
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  addPeer(id, name) {
    if (id === this.selfId) return null;
    let peer = this.peers.get(id);
    if (peer) {
      if (name) peer.name = name;
      return peer;
    }
    peer = new Peer(this, id, name);
    this.peers.set(id, peer);
    this._emit('peer-added', { peer });
    this._applyBitrates();
    return peer;
  }

  removePeer(id) {
    this.names.delete(id);
    this._attempts.delete(id);
    this._lastRebuild.delete(id);
    this._offers.delete(id);
    const peer = this.peers.get(id);
    if (!peer) return;
    peer.close();
    this.peers.delete(id);
    this._emit('peer-removed', { peer });
    this._applyBitrates();
  }

  /**
   * Replace the connection to a member with a fresh one (same person). 'peer-removed' / 'peer-added' carry
   * `rebuilding` / `rebuilt`, so listeners reset what they know about the link but keep what they know about
   * the person (tile, profile) and don't announce a leave and a join.
   */
  rebuildPeer(id, name) {
    const old = this.peers.get(id);
    if (!old) return this.addPeer(id, name);
    old.close();
    this._lastRebuild.set(id, Date.now());
    const peer = new Peer(this, id, name || old.name);
    this.peers.set(id, peer);
    this._emit('peer-removed', { peer: old, rebuilding: true });
    this._emit('peer-added', { peer, rebuilt: true });
    this._applyBitrates();
    return peer;
  }

  /** Set (or clear) the outgoing audio/video track for every peer. */
  async setTrack(kind, track) {
    const old = this.tracks[kind];
    if (old) this.outStream.removeTrack(old);
    this.tracks[kind] = track;
    if (track) this.outStream.addTrack(track);
    await Promise.all([...this.peers.values()].map((p) => (kind === 'audio' ? p.audioTx : p.videoTx).sender.replaceTrack(track).catch(() => {})));
    this._applyBitrates();
  }

  /** Set (or clear) the shared screen for every peer. The first share adds a transceiver to each link. */
  async setScreenTrack(track) {
    const old = this.tracks.screen;
    if (old) this.screenStream.removeTrack(old);
    this.tracks.screen = track;
    if (track) this.screenStream.addTrack(track);
    await Promise.all([...this.peers.values()].map((p) => {
      if (!p.screenTx) {
        if (track) p._addScreenTx(); // it takes the track itself
        return null;
      }
      return p.screenTx.sender.replaceTrack(track).catch(() => {});
    }));
    this._applyBitrates();
  }

  /**
   * New ICE servers (renewed TURN credentials): new links use them, and existing ones for their next ICE restart
   * (a TURN allocation made with expired credentials cannot be renewed).
   */
  setIceServers(list) {
    this.iceServers = usableIceServers(list);
    for (const p of this.peers.values()) {
      try {
        p.pc.setConfiguration(this.rtcConfig()); // as the link was created (see Peer)
      } catch {
        /* closed, or the browser refuses the change: the link keeps its servers */
      }
    }
  }

  /** The RTCPeerConnection configuration of every link. */
  rtcConfig() {
    return { iceServers: this.iceServers, bundlePolicy: 'max-bundle', iceTransportPolicy: this.relayOnly ? 'relay' : 'all' };
  }

  /** Debug: the route of every link, by name (`await room.mesh.routes()` in the console with `?debug`). */
  async routes() {
    const out = {};
    for (const p of this.peers.values()) {
      const r = await p.route();
      out[p.name || p.id] = r ? describeRoute(r) : 'not connected';
    }
    return out;
  }

  setLowPower(v) {
    this.lowPower = v;
    this._applyBitrates();
  }

  _applyBitrates() {
    const n = this.peers.size;
    const sharing = !!this.tracks.screen;
    const camera = sharing ? Math.min(CAMERA_WHILE_SHARING, videoBudget(n, this.lowPower)) : videoBudget(n, this.lowPower);
    const screen = screenBudget(n, this.lowPower);
    for (const p of this.peers.values()) {
      capSender(p.videoTx.sender, camera);
      // Shared text must stay readable: on a slow link, drop frames rather than resolution.
      if (p.screenTx) capSender(p.screenTx.sender, screen, 'maintain-resolution');
    }
  }

  send(id, msg) {
    return this.peers.get(id)?.send(msg) || false;
  }

  /** Send a binary film message to one peer (see Peer.sendFilm). */
  sendFilm(id, buf, tag, opts) {
    return this.peers.get(id)?.sendFilm(buf, tag, opts) || false;
  }

  /** Take back film messages queued for a peer (see Peer.dropFilm). Returns the tags dropped. */
  dropFilm(id, tag) {
    return this.peers.get(id)?.dropFilm(tag) || new Set();
  }

  /** Resolves once no film message with this tag waits in the queue for that peer. */
  whenFilmSent(id, tag) {
    return this.peers.get(id)?.whenFilmSent(tag) || Promise.resolve();
  }

  /** Bytes of film data not yet delivered to a peer (or to all of them, without an id). */
  filmBacklog(id) {
    if (id !== undefined) return this.peers.get(id)?.filmBacklog || 0;
    let n = 0;
    for (const p of this.peers.values()) n += p.filmBacklog;
    return n;
  }

  broadcast(msg) {
    for (const p of this.peers.values()) p.send(msg);
  }

  close() {
    for (const id of [...this.peers.keys()]) this.removePeer(id);
  }
}

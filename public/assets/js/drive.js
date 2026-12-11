// The room's Google Drive folder, as seen from the browser: a thin client for
// our own server (the server reads Drive as a service account; the browser
// never contacts Google). Requests carry the room token that the server sent
// in the welcome message. Used by the room page.
// A <video> element cannot send headers, so for native playback the token also goes to the server once (and again
// whenever it is renewed) as a cookie that only our Drive endpoints read: see DriveClient.ensureSession().

import { RemoteFile } from './player/remotefile.js';

const ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const NETWORK_MESSAGE = 'Could not reach the server.';
const CACHE_MS = 45 * 1000; // a folder listing is reused for this long (files appear in Drive while the room is open)

function checkId(id) {
  if (!ID_RE.test(String(id))) throw new Error('That is not a valid Google Drive ID.');
  return encodeURIComponent(id);
}

/** An Error for a failed response: the server answers with JSON { error } (and `permanent: true` when retrying is pointless). */
async function serverError(res) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* not JSON */
  }
  const message = typeof body?.error === 'string' && body.error ? body.error : `The server answered with an error (${res.status}).`;
  return Object.assign(new Error(message), {
    remote: true,
    status: res.status,
    // A 401 is a token that was just replaced (password or folder change): the new one arrives over the WebSocket, so retrying can help.
    permanent: body?.permanent === true ? true : res.status === 401 ? false : undefined,
  });
}

export const networkError = (cause) => Object.assign(new Error(NETWORK_MESSAGE), { remote: true, cause });
// A session request that was cancelled: replaced by a newer token's, or the room was left.
const abortError = () => Object.assign(new Error('The Drive session request was cancelled.'), { name: 'AbortError' });

// ISO 639-2 codes that subtitle files use next to the 2-letter ones.
const LANG3 = { en: ['eng'], it: ['ita'], fr: ['fre', 'fra'], de: ['ger', 'deu'], es: ['spa'], pt: ['por'], nl: ['dut', 'nld'], ru: ['rus'], ja: ['jpn'], zh: ['chi', 'zho'], ko: ['kor'], pl: ['pol'], sv: ['swe'], tr: ['tur'], cs: ['cze', 'ces'], da: ['dan'], fi: ['fin'], no: ['nor'], hu: ['hun'], el: ['gre', 'ell'], he: ['heb'], ar: ['ara'], uk: ['ukr'], ro: ['rum', 'ron'] };
const baseName = (name) => String(name).replace(/\.[^./]+$/, '').toLowerCase();

const LANG_NAMES = { en: 'english', it: 'italian', fr: 'french', de: 'german', es: 'spanish', pt: 'portuguese', nl: 'dutch', ru: 'russian', ja: 'japanese', zh: 'chinese', ko: 'korean', pl: 'polish', sv: 'swedish', tr: 'turkish', cs: 'czech', da: 'danish', fi: 'finnish', no: 'norwegian', hu: 'hungarian', el: 'greek', he: 'hebrew', ar: 'arabic', uk: 'ukrainian', ro: 'romanian' };
// Words that may follow a movie's name in a subtitle file's name without making it another film's file.
const TAGS = new Set(['forced', 'sdh', 'hi', 'cc', 'full', 'default', ...Object.keys(LANG3), ...Object.values(LANG3).flat(), ...Object.values(LANG_NAMES)]);
const TOKEN_SPLIT = /[\s_\-.()[\]]+/;

/** The part of a subtitle's base name after the movie's, as tokens; null if it is not this movie's subtitle. */
function subtitleSuffix(movieName, subName) {
  const mb = baseName(movieName);
  const sb = baseName(subName);
  if (sb === mb) return [];
  if (!sb.startsWith(mb)) return null;
  const rest = sb.slice(mb.length);
  const tokens = rest.split(TOKEN_SPLIT).filter(Boolean);
  if (rest[0] === '.') return tokens; // Movie.en.srt, Movie.2016.srt: whatever follows the dot
  // Movie ENG.srt, Movie_ita.srt, Movie - English.srt, Movie (SDH).srt: only known tags, never more words
  // (that would be "Alien 3" for "Alien", or "Aliens" for "Alien").
  if (!/^[\s_\-([]/.test(rest) || !tokens.length || !tokens.every((t) => TAGS.has(t))) return null;
  return tokens;
}

/** Is this subtitle file for this movie (rather than for another film in the same folder)? */
export function subtitleMatches(movieName, subName) {
  return subtitleSuffix(movieName, subName) !== null;
}

/**
 * Which subtitle file next to a movie should load automatically? See subtitleMatches for the names that
 * count. Preference: no suffix, then the browser's language, then not "forced", then by name.
 * Returns a file or null.
 */
export function pickSubtitle(movieName, files, lang = '') {
  const l = String(lang).toLowerCase().split(/[-_]/)[0];
  const codes = new Set([l, LANG_NAMES[l], ...(LANG3[l] || [])].filter(Boolean));
  const cands = [];
  for (const f of files) {
    if (f.kind !== 'subtitle') continue;
    const parts = subtitleSuffix(movieName, f.name);
    if (!parts) continue;
    cands.push({ f, exact: !parts.length, lang: parts.some((p) => codes.has(p)), forced: parts.includes('forced') });
  }
  const rank = (c) => [c.exact ? 0 : 1, c.lang ? 0 : 1, c.forced ? 1 : 0];
  cands.sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    for (let i = 0; i < 3; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return a.f.name.localeCompare(b.f.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  return cands.length ? cands[0].f : null;
}

export class DriveClient {
  /**
   * @param {{room: string, token: string, folder: string, replaces?: DriveClient|null}} o  the room, its Drive token
   * and the root folder's ID; `replaces` is the room's previous client (another folder), which is retired: its
   * pending session request is aborted and ours is sent after it, since both set the same cookie.
   */
  constructor({ room, token, folder, replaces = null }) {
    this.room = room;
    this.token = token;
    this.folder = folder;
    this.cache = new Map(); // folder id ('root' for the room's folder) -> { p: Promise of its listing, at: when it was asked }
    this.session = null; // Promise of the cookie session for the current token
    this._inflight = replaces?._retire() ?? null; // the session request still on the wire, if any
    this._startSession();
  }

  /** Stops this client from setting the cookie, without clearing it (a newer client takes it over). */
  _retire() {
    this.ended = true;
    this._abort?.abort();
    return this._inflight;
  }

  /**
   * A reconnect or a periodic renewal brings a fresh token: files already open pick it up on their next request,
   * and the cookie is renewed in place, so a video that is playing natively keeps working without a new src.
   */
  setToken(token) {
    this.token = token;
    this._startSession();
  }

  /**
   * Posts the current token for the cookie. Session requests are serialized: a newer one aborts the one still
   * pending and is sent only once that has settled, so an older response can never set the cookie after a newer
   * one (nor after endSession()). Whoever awaits a superseded request gets the outcome of the newest instead.
   */
  _startSession() {
    if (this.ended) return this.session; // left the room: the cookie must stay cleared
    const token = this.token;
    const prev = this._inflight;
    this._abort?.abort();
    const ctrl = new AbortController();
    this._abort = ctrl;
    const p = (async () => {
      if (prev) await prev.catch(() => {});
      if (ctrl.signal.aborted) throw abortError();
      let res;
      try {
        res = await fetch(`${this.base}/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: ctrl.signal });
      } catch (err) {
        if (ctrl.signal.aborted) throw abortError();
        throw networkError(err);
      }
      if (!res.ok) throw await serverError(res);
    })();
    // The raw request, which the next one waits for; `session` below is what callers see.
    const inflight = p.finally(() => {
      if (this._inflight === inflight) this._inflight = null;
    });
    inflight.catch(() => {});
    this._inflight = inflight;
    const session = p.catch((err) => {
      // Superseded by a newer token: answer with that one (unless we left, which makes it final).
      if (err?.name === 'AbortError' && this.session !== session && !this.ended) return this.session;
      throw err;
    });
    session.catch(() => {}); // nobody may be waiting for it; ensureSession() reports it to whoever is
    session.failed = false;
    session.catch(() => { session.failed = true; });
    this.session = session;
    return session;
  }

  /**
   * Clears the cookie (it would otherwise outlive the page, up to the token's lifetime) and stops later calls from
   * setting it again. `keepalive` lets the request finish while the page is being closed. A session request still
   * pending is aborted, and since its response may already be on the way, the cookie is cleared again once it has
   * settled.
   */
  endSession() {
    if (this.ended) return;
    this.ended = true;
    this._abort?.abort();
    const clear = () => fetch(`${this.base}/session`, { method: 'DELETE', keepalive: true, cache: 'no-store' }).catch(() => {});
    clear();
    this._inflight?.catch(() => {}).then(clear);
  }

  /**
   * Resolves when the server has set the cookie for the current token (what a native <video> request needs).
   * A failed attempt is not final: the next call tries again (`force` also replaces one that succeeded earlier,
   * e.g. after a media error that may mean the cookie is gone).
   */
  ensureSession(force = false) {
    // Left the room (or retired for another folder): the cookie was cleared, so an earlier success no longer holds.
    if (this.ended) return Promise.reject(abortError());
    if (force || this.session.failed) this._startSession();
    return this.session;
  }

  get base() {
    return `/api/rooms/${encodeURIComponent(this.room)}/drive`;
  }

  _headers() {
    return { Authorization: `Bearer ${this.token}` };
  }

  async _getJson(path) {
    let res;
    try {
      res = await fetch(this.base + path, { headers: this._headers(), cache: 'no-store' });
    } catch (err) {
      throw networkError(err);
    }
    if (!res.ok) throw await serverError(res);
    try {
      return await res.json();
    } catch (err) {
      throw networkError(err);
    }
  }

  _folder(folderId) {
    const id = !folderId || folderId === this.folder ? 'root' : folderId;
    if (id !== 'root') checkId(id);
    let e = this.cache.get(id);
    if (e && Date.now() - e.at > CACHE_MS) e = null;
    if (!e) {
      e = { p: this._getJson(`/folders/${id}`), at: Date.now() };
      this.cache.set(id, e);
      e.p.catch(() => { if (this.cache.get(id) === e) this.cache.delete(id); }); // let the user retry
    }
    return e.p;
  }

  /** Drop what is remembered about a folder (the room's folder when omitted), so the next list() asks the server again. */
  refresh(folderId = 'root') {
    this.cache.delete(!folderId || folderId === this.folder ? 'root' : folderId);
  }

  /** Folders, videos and subtitle files in a folder ({ id, name, kind, size, durationMs }): folders first, then by name. Cached for 45 s. */
  async list(folderId = 'root') {
    return (await this._folder(folderId)).items;
  }

  /** Like list(), as { items, truncated }: `truncated` when the folder is larger than the server lists. */
  async listing(folderId = 'root') {
    const f = await this._folder(folderId);
    return { items: f.items, truncated: f.truncated === true };
  }

  /** Name of the room's folder. */
  async folderInfo() {
    const f = await this._folder('root');
    return { id: f.id, name: f.name };
  }

  /** One Range request to our server for the file with this ID (`end` inclusive). */
  _range(id, start, end, signal) {
    return fetch(`${this.base}/files/${checkId(id)}`, { headers: { ...this._headers(), Range: `bytes=${start}-${end}` }, signal });
  }

  /**
   * A Blob-like object the player can read with Range requests. With a `swarm` (swarm.js) the other viewers
   * of the room provide pieces too, and our server is asked only for what nobody else has.
   */
  remoteFile(file, swarm = null) {
    if (!(file.size > 0)) throw new Error('The size of this file is not known.');
    const url = `${this.base}/files/${checkId(file.id)}`;
    const common = {
      name: file.name,
      size: file.size,
      nativeUrl: url, // authorized by the session cookie, never by a token in the URL (it would end up in access logs)
      explain: serverError,
      networkError,
      retries: 2,
    };
    const drive = { id: file.id, folder: file.folder || '' };
    let rf;
    if (swarm) {
      rf = swarm.openRemote({ ...common, drive, server: (start, end, signal) => this._range(file.id, start, end, signal) });
    } else {
      rf = new RemoteFile({
        ...common,
        url,
        headers: () => this._headers(), // read per request, so a refreshed token is used
      });
    }
    rf.drive = drive;
    rf.prepareNative = (force) => this.ensureSession(force); // the player awaits this before it sets video.src
    return rf;
  }

  /** Download a small file (subtitles) completely. */
  async downloadText(file, maxBytes = 5 * 1024 * 1024) {
    if (file.size > maxBytes) throw new Error('That file is too large.');
    let res;
    try {
      res = await fetch(`${this.base}/files/${checkId(file.id)}`, { headers: this._headers() });
    } catch (err) {
      throw networkError(err);
    }
    if (!res.ok) throw await serverError(res);
    const tooLarge = () => new Error('That file is too large.');
    if (Number(res.headers.get('content-length')) > maxBytes) {
      res.body?.cancel().catch(() => {});
      throw tooLarge();
    }
    // Read it piece by piece and stop at the limit: the listing's size may be wrong (the file was replaced since),
    // and the whole answer must not be held in memory first.
    const reader = res.body?.getReader();
    if (!reader) {
      let buf;
      try {
        buf = new Uint8Array(await res.arrayBuffer());
      } catch (err) {
        throw networkError(err);
      }
      if (buf.length > maxBytes) throw tooLarge();
      return buf;
    }
    const parts = [];
    let total = 0;
    for (;;) {
      let step;
      try {
        step = await reader.read();
      } catch (err) {
        throw networkError(err);
      }
      if (step.done) break;
      total += step.value.length;
      if (total > maxBytes) {
        reader.cancel().catch(() => {});
        throw tooLarge();
      }
      parts.push(step.value);
    }
    const buf = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      buf.set(part, at);
      at += part.length;
    }
    return buf;
  }
}

// Helpers shared by the lobby and the parts of the room (see room/*.js).

// While the movie is in a Document Picture-in-Picture window, its controls live in that document:
// `$` looks there too. Set and cleared by room/pip.js.
// The Document PiP window, if open. kind: 'movie' (the movie box is in it) or 'cams' (the camera grid is), else null.
export const pipState = { window: null, document: null, kind: null };
export const $ = (id) => document.getElementById(id) || pipState.document?.getElementById(id);
export const store = {
  get(k, d = null) {
    try {
      const v = localStorage.getItem('te.' + k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      if (v == null) localStorage.removeItem('te.' + k);
      else localStorage.setItem('te.' + k, JSON.stringify(v));
    } catch {
      /* private mode */
    }
  },
};

let volumeWorks = null;
/** Does `volume` work on media elements? iOS Safari ignores it (always 1): only mute is offered there. */
export function canSetVolume() {
  if (volumeWorks === null) {
    const a = document.createElement('audio');
    try {
      a.volume = 0.5;
    } catch {
      /* read-only */
    }
    volumeWorks = a.volume === 0.5;
  }
  return volumeWorks;
}

/** The room named by a path such as "/Movie%20night", or null when its escapes are broken ("/%ZZ"). */
export function roomFromPath(pathname) {
  try {
    return decodeURIComponent(pathname.replace(/^\/+|\/+$/g, ''));
  } catch {
    return null; // URIError
  }
}
/** Name an icon-only control: its tooltip, and what a screen reader says (kept equal when the state changes). */
export function setLabel(el, text) {
  el.title = text;
  el.setAttribute('aria-label', text);
}

export function show(screen) {
  for (const id of ['landing', 'lobby', 'message', 'room']) $(id).hidden = id !== screen;
}

export function showMessage(title, text) {
  $('message-title').textContent = title;
  $('message-text').textContent = text;
  show('message');
}

/**
 * A short message at the top of the page. `action` ({ label, onClick }) adds a button, which also closes the toast.
 * Returns the toast's element (remove() takes it away early).
 */
export function toast(text, kind = '', ms = 0, action = null) {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = text;
  if (action) {
    el.classList.add('has-action');
    const b = document.createElement('button');
    b.className = 'btn primary toast-action';
    b.textContent = action.label;
    b.onclick = () => {
      el.remove();
      action.onClick();
    };
    el.appendChild(b);
  }
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), ms || (kind === 'warn' ? 6000 : 3500));
  while ($('toasts').children.length > 4) $('toasts').firstChild.remove();
  return el;
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.appendChild(use);
  return svg;
}

export function setIcon(btn, name) {
  btn.querySelector('use').setAttribute('href', '#i-' + name);
}

export function fmtTime(s) {
  if (!Number.isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

export function fmtSize(b) {
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i >= 3 ? 2 : i ? 1 : 0)} ${u[i]}`;
}

export function colorFor(id) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `var(--avatar-${(h % 10) + 1})`; // palette lives in style.css (:root)
}
export function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  // By code point, not UTF-16 unit: a name that starts with an emoji must not show half a surrogate pair.
  const first = (w) => (w ? [...w][0] : '') || '';
  return ((first(parts[0]) || '?') + (parts.length > 1 ? first(parts[parts.length - 1]) : '')).toUpperCase();
}

export function randomId() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(36).padStart(2, '0')).join('').slice(0, 20);
}

/** 32 characters of base64url (192 random bits): a secret, unlike randomId() which is shown to others. */
export function randomSecret() {
  const a = new Uint8Array(24);
  crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function hashText(text) {
  try {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return (h >>> 0).toString(16) + text.length.toString(16);
  }
}

/**
 * A URL found in text without the sentence punctuation that follows it ("see https://x.org/a." links to /a). A
 * closing bracket stays when the URL itself opened one, as in https://en.wikipedia.org/wiki/Foo_(bar).
 */
export function trimUrl(url) {
  for (;;) {
    const c = url.at(-1);
    if ('.,;:!?\'"'.includes(c)) url = url.slice(0, -1);
    else if (c === ')' || c === ']') {
      const open = c === ')' ? '(' : '[';
      const count = (ch) => url.split(ch).length - 1;
      if (count(c) > count(open)) url = url.slice(0, -1);
      else return url;
    } else return url;
  }
}

export function linkify(text, parent) {
  const re = /\bhttps?:\/\/[^\s<>"']+/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    const url = trimUrl(m[0]);
    parent.append(text.slice(last, m.index));
    const a = document.createElement('a');
    a.href = url;
    a.textContent = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    parent.append(a);
    last = m.index + url.length;
    re.lastIndex = last;
  }
  parent.append(text.slice(last));
}

/** Copy the methods of `Source` (a class) onto the prototype of `Target`: how room/*.js join the Room. */
export function mixin(Target, Source) {
  for (const key of Reflect.ownKeys(Source.prototype)) {
    if (key === 'constructor') continue;
    if (Object.prototype.hasOwnProperty.call(Target.prototype, key)) throw new Error(`Room method ${String(key)} is defined twice`);
    Object.defineProperty(Target.prototype, key, Object.getOwnPropertyDescriptor(Source.prototype, key));
  }
}

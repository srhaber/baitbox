/* Bait Box: a Dropbox music player. Static app, Dropbox OAuth (PKCE), no server, no secrets. */
'use strict';

// ---------------------------------------------------------------- config
// The Dropbox "App key" is public by design with PKCE (there is no secret). Set it in config.js
// or in Settings on first launch.
const CFG = Object.assign({
  appKey: 'dpabhf3r4bzxcug',
  // Where playlists are synced in Dropbox (a small JSON file).
  stateFile: '/Music/.baitbox/playlists.json',
  // Folder path segments to skip while indexing (case-insensitive). Logic/Pro Tools stems etc.
  exclude: ['audio files', 'freeze files', '.logicx', '.band', 'samples',
            'apple loops', 'raw tracks', 'stems', '.baitbox'],
}, window.BAITBOX_CONFIG || {});

const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'flac', 'wav', 'aif', 'aiff', 'ogg', 'oga', 'opus', 'alac', 'mp4a', 'caf'];
const PREFETCH_MAX = 120 * 1024 * 1024; // bytes: download the next track fully if smaller than this
const REDIRECT = location.origin + location.pathname;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ext = (n) => (n.match(/\.([^.]+)$/) || [, ''])[1].toLowerCase();
const stripExt = (n) => n.replace(/\.[^.]+$/, '');
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const natSort = (a, b) => collator.compare(a, b);
const fmtTime = (s) => { if (!isFinite(s)) return '0:00'; s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

// ---------------------------------------------------------------- storage (IndexedDB)
const DB = (() => {
  let dbp;
  function open() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open('baitbox', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('tracks', { keyPath: 'id' }); r.result.createObjectStore('kv'); };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode); const s = t.objectStore(store); let out;
      Promise.resolve(fn(s)).then((v) => { out = v; });
      t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  }
  const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  return {
    get: (k) => tx('kv', 'readonly', (s) => req(s.get(k))),
    set: (k, v) => tx('kv', 'readwrite', (s) => { s.put(v, k); }),
    del: (k) => tx('kv', 'readwrite', (s) => { s.delete(k); }),
    allTracks: () => tx('tracks', 'readonly', (s) => req(s.getAll())),
    putTracks: (arr) => tx('tracks', 'readwrite', (s) => { arr.forEach((t) => s.put(t)); }),
    delTracks: (ids) => tx('tracks', 'readwrite', (s) => { ids.forEach((id) => s.delete(id)); }),
    clearTracks: () => tx('tracks', 'readwrite', (s) => { s.clear(); }),
  };
})();

// ---------------------------------------------------------------- Dropbox auth (PKCE)
const Auth = {
  tok: null,
  async init() { this.tok = await DB.get('token'); },
  get signedIn() { return !!(this.tok && this.tok.refresh_token); },
  async appKey() { return CFG.appKey || (await DB.get('appKey')) || ''; },
  async start() {
    const key = await this.appKey();
    if (!key) { alertMsg('Add your Dropbox App key in Settings first.'); return; }
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const state = uid();
    sessionStorage.setItem('pkce', JSON.stringify({ verifier, state }));
    localStorage.setItem('pkce', JSON.stringify({ verifier, state })); // iOS home-screen apps may lose sessionStorage
    const u = new URL('https://www.dropbox.com/oauth2/authorize');
    u.search = new URLSearchParams({ client_id: key, response_type: 'code', code_challenge: challenge,
      code_challenge_method: 'S256', token_access_type: 'offline', redirect_uri: REDIRECT, state }).toString();
    location.href = u.toString();
  },
  async finishIfReturning() {
    const p = new URLSearchParams(location.search);
    if (!p.get('code')) return false;
    const saved = JSON.parse(sessionStorage.getItem('pkce') || localStorage.getItem('pkce') || 'null');
    history.replaceState(null, '', REDIRECT);
    if (!saved || saved.state !== p.get('state')) { alertMsg('Sign-in did not match. Please try again.'); return false; }
    const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body: new URLSearchParams({
      code: p.get('code'), grant_type: 'authorization_code', code_verifier: saved.verifier,
      client_id: await this.appKey(), redirect_uri: REDIRECT }) });
    sessionStorage.removeItem('pkce'); localStorage.removeItem('pkce');
    if (!r.ok) { alertMsg('Dropbox sign-in failed: ' + (await r.text())); return false; }
    const j = await r.json();
    this.tok = { access_token: j.access_token, refresh_token: j.refresh_token, expires: Date.now() + (j.expires_in - 120) * 1000, account_id: j.account_id };
    await DB.set('token', this.tok);
    return true;
  },
  async access() {
    if (!this.tok) throw new Error('not signed in');
    if (Date.now() < this.tok.expires) return this.tok.access_token;
    if (!this._refreshing) this._refreshing = (async () => {
      const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body: new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: this.tok.refresh_token, client_id: await this.appKey() }) });
      if (!r.ok) { if (r.status === 400 || r.status === 401) { await this.signOut(); } throw new Error('token refresh failed'); }
      const j = await r.json();
      this.tok.access_token = j.access_token; this.tok.expires = Date.now() + (j.expires_in - 120) * 1000;
      await DB.set('token', this.tok);
    })().finally(() => { this._refreshing = null; });
    await this._refreshing;
    return this.tok.access_token;
  },
  async signOut() { this.tok = null; await DB.del('token'); },
};
function b64url(bytes) { let s = ''; bytes.forEach((b) => { s += String.fromCharCode(b); }); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

// ---------------------------------------------------------------- Dropbox API
const Dbx = {
  async rpc(endpoint, body, retry = 2) {
    const r = await fetch('https://api.dropboxapi.com/2/' + endpoint, { method: 'POST',
      headers: { Authorization: 'Bearer ' + (await Auth.access()), 'Content-Type': 'application/json' },
      body: body === undefined ? 'null' : JSON.stringify(body) });
    if (r.status === 401 && retry) { Auth.tok.expires = 0; return this.rpc(endpoint, body, retry - 1); }
    if (r.status === 429 && retry) { await sleep((+r.headers.get('Retry-After') || 3) * 1000); return this.rpc(endpoint, body, retry - 1); }
    if (!r.ok) { const t = await r.text(); const e = new Error(endpoint + ': ' + t); e.status = r.status; e.body = t; throw e; }
    return r.json();
  },
  async download(path) {
    const r = await fetch('https://content.dropboxapi.com/2/files/download', { method: 'POST',
      headers: { Authorization: 'Bearer ' + (await Auth.access()), 'Dropbox-API-Arg': apiArg({ path }) } });
    if (r.status === 409) return null;
    if (!r.ok) throw new Error('download failed ' + r.status);
    return r.text();
  },
  async upload(path, text) {
    const r = await fetch('https://content.dropboxapi.com/2/files/upload', { method: 'POST',
      headers: { Authorization: 'Bearer ' + (await Auth.access()), 'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': apiArg({ path, mode: 'overwrite', mute: true }) }, body: text });
    if (!r.ok) throw new Error('upload failed ' + r.status);
  },
  link: (id) => Dbx.rpc('files/get_temporary_link', { path: id }).then((j) => j.link),
};
// Dropbox-API-Arg must be ASCII: escape non-ASCII chars.
const apiArg = (o) => JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- library index
const Lib = {
  tracks: new Map(), // id -> track
  tree: null,
  async load() {
    (await DB.allTracks()).forEach((t) => this.tracks.set(t.id, t));
    this.rebuild();
  },
  excluded(pathLower) {
    const segs = pathLower.split('/');
    const joined = pathLower;
    return CFG.exclude.some((x) => {
      x = x.toLowerCase();
      if (x.includes('/')) return joined.includes('/' + x + '/');
      if (x.startsWith('.')) return segs.some((s) => s.endsWith(x));
      return segs.slice(0, -1).includes(x);
    });
  },
  isAudio(e) { return e['.tag'] === 'file' && AUDIO_EXT.includes(ext(e.name)) && e.is_downloadable !== false; },
  // Apply a page of list_folder entries. Moves show up as delete(old path) + file(same id, new path).
  async apply(entries) {
    const put = [], del = [];
    for (const e of entries) {
      if (e['.tag'] === 'deleted') {
        const p = e.path_lower;
        for (const t of this.tracks.values()) if (t.p === p || t.p.startsWith(p + '/')) { this.tracks.delete(t.id); del.push(t.id); }
      } else if (e['.tag'] === 'file') {
        const keep = this.isAudio(e) && !this.excluded(e.path_lower);
        if (keep) {
          const t = { id: e.id, p: e.path_lower, d: e.path_display, n: e.name, s: e.size, m: e.server_modified };
          this.tracks.set(t.id, t); put.push(t);
        } else if (this.tracks.has(e.id)) { this.tracks.delete(e.id); del.push(e.id); }
      }
    }
    if (put.length) await DB.putTracks(put);
    if (del.length) await DB.delTracks(del);
    return put.length + del.length;
  },
  rebuild() {
    const root = { name: 'Dropbox', path: '', dirs: new Map(), files: [], count: 0 };
    for (const t of this.tracks.values()) {
      const parts = t.d.split('/').filter(Boolean); parts.pop();
      let node = root; node.count++;
      let path = '';
      for (const part of parts) {
        path += '/' + part;
        const k = part.toLowerCase();
        if (!node.dirs.has(k)) node.dirs.set(k, { name: part, path, dirs: new Map(), files: [], count: 0, parent: node });
        node = node.dirs.get(k); node.count++;
      }
      node.files.push(t);
    }
    this.tree = root;
  },
  node(path) {
    let node = this.tree;
    for (const part of path.split('/').filter(Boolean)) { node = node && node.dirs.get(part.toLowerCase()); }
    return node || null;
  },
  sortedFiles(node) { return node.files.slice().sort((a, b) => natSort(a.n, b.n)); },
  sortedDirs(node) { return [...node.dirs.values()].sort((a, b) => natSort(a.name, b.name)); },
  // All tracks under a folder: each folder's own files first, then its subfolders in name order.
  deep(node) { const out = []; const walk = (n) => { out.push(...this.sortedFiles(n)); this.sortedDirs(n).forEach(walk); }; walk(node); return out; },

  scanning: false,
  async sync({ full = false } = {}) {
    if (this.scanning || !Auth.signedIn) return;
    this.scanning = true;
    try {
      let cursor = full ? null : await DB.get('cursor');
      let changed = 0, seen = 0, pages = 0;
      if (!cursor) {
        setStatus('Scanning Dropbox…');
        this.tracks.clear(); await DB.clearTracks();
        let j = await Dbx.rpc('files/list_folder', { path: '', recursive: true, include_non_downloadable_files: false, limit: 2000 });
        for (;;) {
          seen += j.entries.length; changed += await this.apply(j.entries);
          setStatus(`Scanning… ${seen.toLocaleString()} items, ${this.tracks.size.toLocaleString()} songs`);
          if (++pages % 10 === 0) { this.rebuild(); if (tab === 'browse') render(); }
          await DB.set('cursor', j.cursor); // resume point if the app is closed mid-scan
          if (!j.has_more) break;
          j = await Dbx.rpc('files/list_folder/continue', { cursor: j.cursor });
        }
      } else {
        setStatus('Checking for changes…');
        for (;;) {
          let j;
          try { j = await Dbx.rpc('files/list_folder/continue', { cursor }); }
          catch (e) { if (e.status === 409 && /reset/.test(e.body)) { await DB.del('cursor'); this.scanning = false; return this.sync({ full: true }); } throw e; }
          changed += await this.apply(j.entries); cursor = j.cursor; await DB.set('cursor', cursor);
          if (!j.has_more) break;
        }
      }
      await DB.set('lastSync', Date.now());
      this.rebuild();
      setStatus(changed ? `${changed} change${changed === 1 ? '' : 's'}` : '');
      setTimeout(() => setStatus(''), 4000);
      if (changed) UI.refresh();
    } catch (e) {
      console.error(e); setStatus('Sync failed');
    } finally { this.scanning = false; }
  },
};

// ---------------------------------------------------------------- playlists (synced to a JSON file in Dropbox)
const Lists = {
  data: { playlists: [] }, // {id, name, items:[trackId], updated, deleted?}
  async load() { this.data = (await DB.get('playlists')) || { playlists: [] }; },
  live() { return this.data.playlists.filter((p) => !p.deleted).sort((a, b) => natSort(a.name, b.name)); },
  get(id) { return this.data.playlists.find((p) => p.id === id); },
  async save(p) { p.updated = Date.now(); await DB.set('playlists', this.data); this.push(); },
  async create(name) { const p = { id: uid(), name, items: [], updated: Date.now() }; this.data.playlists.push(p); await this.save(p); return p; },
  async add(p, ids) { p.items.push(...ids); await this.save(p); },
  async remove(p) { p.deleted = true; p.items = []; await this.save(p); },
  merge(remote) {
    const byId = new Map(this.data.playlists.map((p) => [p.id, p]));
    for (const r of (remote && remote.playlists) || []) { const l = byId.get(r.id); if (!l || r.updated > l.updated) byId.set(r.id, r); }
    this.data.playlists = [...byId.values()];
  },
  async pull() {
    try { const txt = await Dbx.download(CFG.stateFile); if (txt) { this.merge(JSON.parse(txt)); await DB.set('playlists', this.data); } }
    catch (e) { console.warn('playlist pull', e); }
  },
  push() {
    clearTimeout(this._t);
    this._t = setTimeout(async () => {
      try { await this.pull(); await Dbx.upload(CFG.stateFile, JSON.stringify(this.data, null, 1)); }
      catch (e) { console.warn('playlist push', e); setStatus('Playlist sync failed'); }
    }, 1500);
  },
};

// ---------------------------------------------------------------- player
const audio = $('#audio');
const Player = {
  queue: [], order: [], pos: -1, shuffle: false, label: '',
  pre: null, // {id, url, blob?, controller}
  linkCache: new Map(), // id -> {url, t}
  get cur() { return this.order.length ? Lib.tracks.get(this.queue[this.order[this.pos]]) || null : null; },
  idAt(i) { return i >= 0 && i < this.order.length ? this.queue[this.order[i]] : null; },
  // Position and length of the current track, also after a restart when the track isn't loaded into <audio> yet.
  get time() { return audio.src && !this._failed ? audio.currentTime || 0 : this._resumeAt || 0; },
  get duration() { return isFinite(audio.duration) && audio.duration ? audio.duration : this._resumeDur || 0; },
  seek(t) {
    if (!this.cur) return;
    const d = this.duration; t = Math.max(0, d ? Math.min(t, d - 0.5) : t);
    if (audio.src && !this._failed) audio.currentTime = t; else this._resumeAt = t;
    UI.progress(); this.saveState();
  },
  skipBy(s) { this.seek(this.time + s); },

  async link(id) {
    const c = this.linkCache.get(id);
    if (c && Date.now() - c.t < 3.5 * 3600 * 1000) return c.url; // temporary links last 4 hours
    const url = await Dbx.link(id); this.linkCache.set(id, { url, t: Date.now() }); return url;
  },
  setQueue(ids, startId, { shuffle = this.shuffle, label = '' } = {}) {
    this.queue = ids.filter((id) => Lib.tracks.has(id)); this.label = label; this.shuffle = shuffle;
    this.order = this.queue.map((_, i) => i);
    const start = Math.max(0, startId ? this.queue.indexOf(startId) : 0);
    if (shuffle) { shuffleArr(this.order); if (startId) { const k = this.order.indexOf(start); [this.order[0], this.order[k]] = [this.order[k], this.order[0]]; } this.pos = 0; }
    else this.pos = start;
    this.dropPre();
  },
  play(ids, startId, opts) { this.setQueue(ids, startId, opts); return this.load(0, true); },
  toggleShuffle() {
    const curIdx = this.order[this.pos];
    this.shuffle = !this.shuffle;
    this.order = this.queue.map((_, i) => i);
    if (this.shuffle) { this.order.splice(curIdx, 1); shuffleArr(this.order); this.order.unshift(curIdx); this.pos = 0; }
    else this.pos = Math.max(0, curIdx);
    this.dropPre(); this.prefetch(); this.saveState(); UI.updatePlayer();
  },
  async load(startAt = 0, autoplay = true) {
    const t = this.cur; if (!t) return;
    let src;
    if (this.pre && this.pre.id === t.id) { src = this.pre.blob ? URL.createObjectURL(this.pre.blob) : this.pre.url; this.pre.used = true; }
    try { src = src || await this.link(t.id); }
    catch (e) { console.error(e); setStatus('Could not open ' + t.n); return this.skipBroken(); }
    if (this._objUrl && this._objUrl !== src) URL.revokeObjectURL(this._objUrl);
    this._objUrl = src.startsWith('blob:') ? src : null;
    this._startAt = startAt; this._failed = false; this._resumeAt = 0; this._resumeDur = 0;
    audio.src = src;
    if (startAt) { const seek = () => { audio.currentTime = startAt; audio.removeEventListener('loadedmetadata', seek); }; audio.addEventListener('loadedmetadata', seek); }
    this.setMeta(t);
    if (autoplay) { try { await audio.play(); } catch (e) { console.warn('play()', e); } }
    this.logHistory(t); this.saveState(); UI.updatePlayer(); UI.markPlaying();
    this.prefetch();
  },
  skipBroken() { if (this.pos < this.order.length - 1) { this.pos++; return this.load(0, true); } },
  next(auto = false) {
    if (this.pos < this.order.length - 1) { this.pos++; return this.load(0, true); }
    if (auto) { this.saveState(); UI.updatePlayer(); }
  },
  prev() {
    if (this.time > 4 || this.pos === 0) return this.seek(0);
    this.pos--; return this.load(0, true);
  },
  jump(i) { this.pos = i; return this.load(0, true); },
  dropPre() { if (this.pre && this.pre.controller) this.pre.controller.abort(); this.pre = null; },
  // Fetch the next track into memory so the switch is instant (and works with the screen locked).
  async prefetch() {
    const id = this.idAt(this.pos + 1);
    if (!id || (this.pre && this.pre.id === id)) return;
    this.dropPre();
    const t = Lib.tracks.get(id); const pre = { id, controller: new AbortController() }; this.pre = pre;
    try {
      pre.url = await this.link(id);
      if (t.s <= PREFETCH_MAX) {
        const r = await fetch(pre.url, { signal: pre.controller.signal });
        if (r.ok) pre.blob = new Blob([await r.blob()], { type: mimeFor(t.n) });
      }
    } catch (e) { if (e.name !== 'AbortError') console.warn('prefetch', e); }
  },
  setMeta(t) {
    document.title = stripExt(t.n);
    if (!('mediaSession' in navigator)) return;
    const parts = t.d.split('/'); const folder = parts[parts.length - 2] || ''; const up = parts[parts.length - 3] || '';
    navigator.mediaSession.metadata = new MediaMetadata({ title: prettyName(t.n), artist: up || folder, album: folder,
      artwork: [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }] });
  },
  async logHistory(t) {
    const h = (await DB.get('history')) || [];
    if (h[0] && h[0].id === t.id && Date.now() - h[0].at < 60000) return;
    h.unshift({ id: t.id, at: Date.now() }); h.length = Math.min(h.length, 500);
    await DB.set('history', h);
  },
  saveState() {
    DB.set('player', { queue: this.queue, order: this.order, pos: this.pos, shuffle: this.shuffle, label: this.label, time: this.time, dur: this.duration });
  },
  async restore() {
    const s = await DB.get('player'); if (!s || !s.queue || !s.queue.length) return;
    // Drop tracks that disappeared from Dropbox.
    const keep = s.queue.map((id) => Lib.tracks.has(id));
    if (keep.every(Boolean)) { Object.assign(this, { queue: s.queue, order: s.order, pos: s.pos, shuffle: s.shuffle, label: s.label }); }
    else { const curId = s.queue[s.order[s.pos]]; this.setQueue(s.queue, curId, { shuffle: false, label: s.label }); }
    if (this.cur) { this._resumeAt = s.time || 0; this._resumeDur = s.dur || 0; this.setMeta(this.cur); UI.updatePlayer(); UI.progress(); }
  },
  async toggle() {
    if (!this.cur) return;
    if (!audio.src || this._failed) { const at = this._resumeAt || 0; this._resumeAt = 0; return this.load(at, true); }
    if (audio.paused) { try { await audio.play(); } catch (e) { this.load(audio.currentTime, true); } } else audio.pause();
  },
};
function shuffleArr(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function mimeFor(n) { return ({ mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', ogg: 'audio/ogg', opus: 'audio/ogg', caf: 'audio/x-caf' })[ext(n)] || 'audio/mpeg'; }
function prettyName(n) { return stripExt(n).replace(/_/g, ' '); }

audio.addEventListener('ended', () => Player.next(true));
audio.addEventListener('play', () => UI.updatePlayer());
audio.addEventListener('pause', () => { UI.updatePlayer(); Player.saveState(); });
audio.addEventListener('error', async () => {
  // Most often an expired temporary link: get a fresh one and continue where we were.
  const t = Player.cur; if (!t || Player._failed) return;
  Player._failed = true; Player.linkCache.delete(t.id);
  const at = audio.currentTime || Player._startAt || 0;
  try { await Player.link(t.id); Player._failed = false; Player.load(at, true); } catch (e) { setStatus('Playback error'); }
});
let lastSave = 0;
audio.addEventListener('timeupdate', () => {
  UI.progress();
  if (Date.now() - lastSave > 5000) { lastSave = Date.now(); Player.saveState(); }
  if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && isFinite(audio.duration)) {
    try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: 1 }); } catch (e) { /* ignore */ }
  }
});
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const h = (a, f) => { try { ms.setActionHandler(a, f); } catch (e) { /* unsupported */ } };
  h('play', () => Player.toggle()); h('pause', () => audio.pause());
  h('nexttrack', () => Player.next()); h('previoustrack', () => Player.prev());
  h('seekto', (d) => Player.seek(d.seekTime));
  h('seekbackward', null); h('seekforward', null); // show next/prev on the lock screen instead of ±10s
}

// ---------------------------------------------------------------- UI
let tab = 'browse', browsePath = '', searchQ = '', listView = null;
const view = $('#view');
function setStatus(s) { $('#status').textContent = s; }
function alertMsg(s) { openSheet(`<div class="sheet-title"><span>Bait Box</span><button class="btn" data-close>OK</button></div><div class="pad">${esc(s)}</div>`); }

const UI = {
  refresh() { render(); this.updatePlayer(); },
  markPlaying() { const id = Player.cur && Player.cur.id; view.querySelectorAll('.row[data-id]').forEach((r) => r.classList.toggle('playing', r.dataset.id === id)); },
  progress() {
    const t = Player.time, d = Player.duration;
    $('#mini-progress div').style.width = (d ? (t / d) * 100 : 0).toFixed(2) + '%';
    const r = document.querySelector('#seek'); if (r && !r._drag) { r.max = d; r.value = t; seekFill(r); }
    const a = document.querySelector('#t-cur'); if (a && !(r && r._drag)) a.textContent = fmtTime(t);
    const b = document.querySelector('#t-dur'); if (b) b.textContent = d ? fmtTime(d) : '–:––';
  },
  updatePlayer() {
    const t = Player.cur; $('#mini').hidden = !t; if (!t) return;
    $('#mini-title').textContent = prettyName(t.n);
    $('#mini-sub').textContent = t.d.split('/').slice(-3, -1).join(' / ');
    $('#mini-play').textContent = audio.paused ? '▶' : '⏸';
    if (sheetKind === 'player') renderPlayerSheet();
  },
};

function trackRow(t, extra = '') {
  return `<div class="row" data-id="${esc(t.id)}"><span class="kind">♪</span><div class="main" data-act="play">
    <div class="name">${esc(prettyName(t.n))}</div><div class="sub">${extra || esc(t.d.split('/').slice(1, -1).join(' / '))}</div></div>
    <button class="more" data-act="track-menu" aria-label="More">⋯</button></div>`;
}

function render() {
  $('#back').hidden = true;
  if (!Auth.signedIn && tab !== 'settings') return renderWelcome();
  if (tab === 'browse') return renderBrowse();
  if (tab === 'search') return renderSearch();
  if (tab === 'playlists') return listView ? renderPlaylist(listView) : renderPlaylists();
  if (tab === 'recent') return renderRecent();
  if (tab === 'settings') return renderSettings();
}

async function renderWelcome() {
  $('#title').textContent = 'Bait Box';
  const key = await Auth.appKey();
  view.innerHTML = `<div class="pad"><p>Plays the music stored anywhere in your Dropbox.</p>
    ${key ? '<button class="btn primary" id="signin">Sign in with Dropbox</button>'
          : '<p class="note">First, paste your Dropbox App key in Settings.</p><button class="btn primary" data-tab-go="settings">Open Settings</button>'}</div>`;
  const b = $('#signin'); if (b) b.onclick = () => Auth.start();
}

let currentFolderIds = [];
function renderBrowse() {
  const node = Lib.node(browsePath);
  if (!node) { browsePath = ''; return renderBrowse(); }
  $('#title').textContent = node === Lib.tree ? 'Dropbox' : node.name;
  $('#back').hidden = node === Lib.tree;
  if (!Lib.tracks.size) { view.innerHTML = `<div class="pad note">${Lib.scanning ? 'Scanning your Dropbox for music. The first scan takes a few minutes; songs appear when it finishes.' : 'No music found yet. Pull Settings → Rescan.'}</div>`; return; }
  const dirs = Lib.sortedDirs(node), files = Lib.sortedFiles(node);
  currentFolderIds = files.map((t) => t.id);
  let h = `<div class="actions"><button class="btn primary" data-act="play-folder">▶ Play</button><button class="btn" data-act="shuffle-folder">Shuffle</button><button class="btn" data-act="add-folder">+ Playlist</button><span class="note" style="align-self:center">${node.count.toLocaleString()} song${node.count === 1 ? "" : "s"}</span></div>`;
  h += dirs.map((d) => `<div class="row" data-dir="${esc(d.path)}"><span class="kind">▸</span><div class="main"><div class="name">${esc(d.name)}</div><div class="sub">${d.count.toLocaleString()} song${d.count === 1 ? '' : 's'}</div></div></div>`).join('');
  h += files.map((t) => trackRow(t, fmtSize(t.s))).join('');
  view.innerHTML = h; UI.markPlaying();
  view.scrollTop = scrollMem.get('b:' + browsePath) || 0;
}
const scrollMem = new Map();
view.addEventListener('scroll', () => { if (tab === 'browse') scrollMem.set('b:' + browsePath, view.scrollTop); }, { passive: true });
function fmtSize(b) { return b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : (b / 1e6).toFixed(1) + ' MB'; }

let searchHits = [];
function renderSearch() {
  $('#title').textContent = 'Search';
  view.innerHTML = `<div class="pad"><input id="q" type="search" placeholder="Song, folder, show date…" value="${esc(searchQ)}" autocomplete="off"></div><div id="results"></div>`;
  const q = $('#q'); q.oninput = () => { searchQ = q.value; runSearch(); }; runSearch();
  if (!searchQ) q.focus();
}
function runSearch() {
  const words = searchQ.toLowerCase().split(/\s+/).filter(Boolean); const out = $('#results');
  if (!words.length) { out.innerHTML = ''; searchHits = []; return; }
  const hits = []; const folders = new Map();
  for (const t of Lib.tracks.values()) {
    if (words.every((w) => t.p.includes(w))) {
      hits.push(t);
      const dir = t.d.slice(0, t.d.lastIndexOf('/'));
      if (words.every((w) => dir.toLowerCase().includes(w))) folders.set(dir.toLowerCase(), dir);
    }
  }
  hits.sort((a, b) => natSort(a.d, b.d)); searchHits = hits.slice(0, 300).map((t) => t.id);
  const fl = [...folders.values()].sort(natSort).filter((f, i, a) => !a.some((g) => g !== f && f.toLowerCase().startsWith(g.toLowerCase() + '/'))).slice(0, 30);
  out.innerHTML = (fl.length ? '<div class="section">Folders</div>' + fl.map((f) => `<div class="row" data-dir="${esc(f)}" data-jump="1"><span class="kind">▸</span><div class="main"><div class="name">${esc(f.split('/').pop())}</div><div class="sub">${esc(f.split('/').slice(1, -1).join(' / '))}</div></div></div>`).join('') : '')
    + `<div class="section">Songs (${hits.length.toLocaleString()}${hits.length > 300 ? ', first 300' : ''})</div>` + hits.slice(0, 300).map((t) => trackRow(t)).join('');
  UI.markPlaying();
}

function renderPlaylists() {
  $('#title').textContent = 'Playlists';
  const ls = Lists.live();
  view.innerHTML = `<div class="actions"><button class="btn primary" data-act="new-list">+ New playlist</button></div>`
    + (ls.length ? ls.map((p) => `<div class="row" data-list="${esc(p.id)}"><span class="kind">≡</span><div class="main"><div class="name">${esc(p.name)}</div><div class="sub">${p.items.length} song${p.items.length === 1 ? '' : 's'}</div></div></div>`).join('')
      : '<div class="pad note">No playlists yet. Use “+ Playlist” on a folder or “⋯” on a song.</div>');
}
function renderPlaylist(id) {
  const p = Lists.get(id); if (!p || p.deleted) { listView = null; return renderPlaylists(); }
  $('#title').textContent = p.name; $('#back').hidden = false;
  const missing = p.items.filter((i) => !Lib.tracks.has(i)).length;
  view.innerHTML = `<div class="actions"><button class="btn primary" data-act="play-list">▶ Play</button><button class="btn" data-act="shuffle-list">Shuffle</button><button class="btn" data-act="edit-list">Edit</button></div>`
    + (missing ? `<div class="pad note">${missing} song${missing === 1 ? ' is' : 's are'} no longer in Dropbox (or not indexed yet).</div>` : '')
    + p.items.map((i, k) => { const t = Lib.tracks.get(i); return t ? trackRow(t).replace('class="row"', `class="row" data-k="${k}"`) : ''; }).join('');
  UI.markPlaying();
}
async function renderRecent() {
  $('#title').textContent = 'Recently played';
  const h = ((await DB.get('history')) || []).filter((x) => Lib.tracks.has(x.id));
  const fmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  view.innerHTML = h.length ? h.slice(0, 200).map((x) => trackRow(Lib.tracks.get(x.id), esc(fmt.format(x.at)) + ' · ' + esc(Lib.tracks.get(x.id).d.split('/').slice(-3, -1).join(' / ')))).join('') : '<div class="pad note">Nothing played yet.</div>';
  UI.markPlaying();
}
async function renderSettings() {
  $('#title').textContent = 'Settings';
  const key = await Auth.appKey(); const last = await DB.get('lastSync');
  view.innerHTML = `<div class="pad">
    <div class="section" style="padding-left:0">Dropbox</div>
    ${Auth.signedIn ? `<p>Signed in. ${Lib.tracks.size.toLocaleString()} songs indexed${last ? ', last checked ' + new Date(last).toLocaleString() : ''}.</p>
      <div class="actions" style="padding-left:0"><button class="btn" data-act="sync">Check for changes</button><button class="btn" data-act="rescan">Full rescan</button><button class="btn danger" data-act="signout">Sign out</button></div>`
      : `<p class="note">App key (from your Dropbox app's settings page):</p><input id="appkey" value="${esc(key)}" placeholder="e.g. abcd1234efgh567" autocapitalize="off" autocorrect="off">
      <div class="actions" style="padding-left:0"><button class="btn primary" data-act="save-key">Save and sign in</button></div>
      <p class="note">Redirect URI to register in the Dropbox app: <code>${esc(REDIRECT)}</code></p>`}
    <div class="section" style="padding-left:0">Skipped folders</div>
    <p class="note">Audio inside folders with these names is not listed (recording-project stems and the like). One per line. Changes apply on the next full rescan.</p>
    <textarea id="excl">${esc(CFG.exclude.join('\n'))}</textarea>
    <div class="actions" style="padding-left:0"><button class="btn" data-act="save-excl">Save and rescan</button></div>
    <div class="section" style="padding-left:0">Playback support</div>
    <p class="note">What this browser can do, to plan gapless playback. Open on each device and use Copy to share.</p>
    <pre id="support">${esc(playbackSupport())}</pre>
    <div class="actions" style="padding-left:0"><button class="btn" data-act="copy-support">Copy</button></div>
    <div class="section" style="padding-left:0">About</div>
    <p class="note">Playlists sync to <code>${esc(CFG.stateFile)}</code> in your Dropbox. Songs are streamed from Dropbox; the next song is downloaded ahead of time for a quick switch.</p>
  </div>`;
}

// Report for planning gapless playback: which formats <audio> and Media Source Extensions accept here,
// and which file types the library actually holds.
function playbackSupport() {
  const MS = window.ManagedMediaSource || window.MediaSource;
  const msName = window.ManagedMediaSource ? 'ManagedMediaSource' : window.MediaSource ? 'MediaSource' : 'none';
  const types = [['MP3', 'audio/mpeg'], ['AAC in MP4', 'audio/mp4; codecs="mp4a.40.2"'], ['AAC (ADTS)', 'audio/aac'],
    ['ALAC in MP4', 'audio/mp4; codecs="alac"'], ['FLAC in MP4', 'audio/mp4; codecs="flac"'], ['FLAC', 'audio/flac'],
    ['Opus in MP4', 'audio/mp4; codecs="opus"'], ['Opus in WebM', 'audio/webm; codecs="opus"'],
    ['PCM in MP4', 'audio/mp4; codecs="lpcm"'], ['WAV', 'audio/wav'], ['AIFF', 'audio/aiff']];
  const yn = (b) => (b ? 'yes' : '-');
  const lines = [navigator.userAgent, '', `Media Source API: ${msName}`,
    `Audio Session API: ${yn('audioSession' in navigator)}   Web Audio: ${yn(window.AudioContext || window.webkitAudioContext)}   WebCodecs AudioDecoder: ${yn(window.AudioDecoder)}`,
    '', 'format        <audio>     MSE'];
  for (const [name, type] of types) {
    let mse = false; try { mse = !!(MS && MS.isTypeSupported(type)); } catch (e) { /* unsupported */ }
    lines.push(`${name.padEnd(14)}${(audio.canPlayType(type) || '-').padEnd(12)}${yn(mse)}`);
  }
  const byExt = new Map(); let bytes = 0;
  for (const t of Lib.tracks.values()) { const e = ext(t.n); const c = byExt.get(e) || { n: 0, s: 0 }; c.n++; c.s += t.s; bytes += t.s; byExt.set(e, c); }
  lines.push('', `Library: ${Lib.tracks.size.toLocaleString()} songs, ${fmtSize(bytes)}`);
  [...byExt.entries()].sort((a, b) => b[1].n - a[1].n).forEach(([e, c]) => lines.push(`  .${e.padEnd(6)}${String(c.n).padStart(7)}  ${fmtSize(c.s)}`));
  return lines.join('\n');
}

// ---- sheets (track menu, add to playlist, full player)
let sheetKind = null;
function openSheet(html, kind = 'misc') { sheetKind = kind; $('#sheet-body').innerHTML = html; $('#sheet').hidden = false; }
function closeSheet() { sheetKind = null; $('#sheet').hidden = true; $('#sheet-body').innerHTML = ''; }
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet' || e.target.closest('[data-close]')) closeSheet(); });

function renderPlayerSheet() {
  const t = Player.cur; if (!t) return closeSheet();
  const upcoming = [];
  for (let i = Player.pos + 1; i < Math.min(Player.order.length, Player.pos + 51); i++) { const x = Lib.tracks.get(Player.idAt(i)); if (x) upcoming.push([i, x]); }
  const html = `<div class="sheet-title"><span>${esc(Player.label || 'Now playing')}</span><button class="btn" data-close>Done</button></div>
    <div class="player"><div class="t">${esc(prettyName(t.n))}</div><div class="s">${esc(t.d.split('/').slice(1, -1).join(' / '))}</div>
    <input id="seek" type="range" min="0" step="1" value="0" max="0" aria-label="Position">
    <div class="times"><span id="t-cur"></span><span id="t-dur"></span></div>
    <div class="controls"><button class="icon skip" data-act="back15" aria-label="Back 15 seconds">−15</button><button class="icon" data-act="prev" aria-label="Previous">⏮</button>
      <button class="icon big" data-act="toggle" aria-label="${audio.paused ? 'Play' : 'Pause'}">${audio.paused ? '▶' : '⏸'}</button><button class="icon" data-act="next" aria-label="Next">⏭</button><button class="icon skip" data-act="fwd30" aria-label="Forward 30 seconds">+30</button></div>
    <div class="controls sub"><button class="toggle ${Player.shuffle ? 'on' : ''}" data-act="toggle-shuffle">Shuffle</button><span class="note">${Player.pos + 1} of ${Player.order.length}</span><button class="toggle" data-act="track-menu" data-id="${esc(t.id)}" aria-label="More">⋯</button></div></div>
    <div class="section">Up next</div>` + upcoming.map(([i, x]) => trackRow(x).replace('class="row"', `class="row" data-q="${i}"`)).join('');
  const body = $('#sheet-body'); const st = body.scrollTop; body.innerHTML = html; body.scrollTop = st;
  const seek = $('#seek');
  // While dragging, show the target time and leave playback alone; seek once on release.
  seek.addEventListener('input', () => { seek._drag = true; seekFill(seek); $('#t-cur').textContent = fmtTime(+seek.value); });
  seek.addEventListener('change', () => { seek._drag = false; Player.seek(+seek.value); });
  UI.progress();
}
function seekFill(r) { r.style.setProperty('--fill', (r.max > 0 ? (r.value / r.max) * 100 : 0) + '%'); }

function trackMenu(id) {
  const t = Lib.tracks.get(id); if (!t) return;
  const ls = Lists.live();
  openSheet(`<div class="sheet-title"><span>${esc(prettyName(t.n))}</span><button class="btn" data-close>Close</button></div>
    <div class="row" data-act="play-next" data-id="${esc(id)}"><div class="main">Play next</div></div>
    <div class="row" data-act="go-folder" data-id="${esc(id)}"><div class="main">Go to folder</div><div class="sub">${esc(t.d.split('/').slice(1, -1).join(' / '))}</div></div>
    <div class="section">Add to playlist</div>
    <div class="row" data-act="new-list-with" data-ids="${esc(id)}"><div class="main">+ New playlist…</div></div>
    ${ls.map((p) => `<div class="row" data-act="add-to" data-list="${esc(p.id)}" data-ids="${esc(id)}"><div class="main">${esc(p.name)}</div></div>`).join('')}`);
}
function addMenu(ids, label) {
  const ls = Lists.live();
  pendingIds = ids;
  openSheet(`<div class="sheet-title"><span>Add ${ids.length} song${ids.length === 1 ? '' : 's'} from ${esc(label)}</span><button class="btn" data-close>Close</button></div>
    <div class="row" data-act="new-list-with" data-pending="1"><div class="main">+ New playlist…</div></div>
    ${ls.map((p) => `<div class="row" data-act="add-to" data-list="${esc(p.id)}" data-pending="1"><div class="main">${esc(p.name)}</div></div>`).join('')}`);
}
let pendingIds = [];
function editList(p) {
  openSheet(`<div class="sheet-title"><span>Edit “${esc(p.name)}”</span><button class="btn" data-close>Done</button></div>
    <div class="actions"><button class="btn" data-act="rename-list" data-list="${esc(p.id)}">Rename</button><button class="btn danger" data-act="delete-list" data-list="${esc(p.id)}">Delete playlist</button></div>
    <div id="edit-rows">${p.items.map((i, k) => { const t = Lib.tracks.get(i); return `<div class="row" data-k="${k}"><div class="main"><div class="name">${esc(t ? prettyName(t.n) : '(missing song)')}</div><div class="sub">${esc(t ? t.d.split('/').slice(1, -1).join(' / ') : '')}</div></div>
      <button class="icon" data-act="mv-up" data-list="${esc(p.id)}" data-k="${k}">↑</button><button class="icon" data-act="mv-down" data-list="${esc(p.id)}" data-k="${k}">↓</button><button class="icon btn danger" style="border:0" data-act="rm-item" data-list="${esc(p.id)}" data-k="${k}">✕</button></div>`; }).join('')}</div>`, 'edit');
}

// ---- event delegation
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act],[data-dir],[data-list],[data-tab],[data-tab-go]'); if (!el) return;
  const act = el.dataset.act;
  if (el.dataset.tab || el.dataset.tabGo) { tab = el.dataset.tab || el.dataset.tabGo; listView = null; document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab)); view.scrollTop = 0; return render(); }
  if (!act && el.dataset.dir) { browsePath = el.dataset.dir; if (el.dataset.jump) { tab = 'browse'; document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === 'browse')); } return render(); }
  if (!act && el.dataset.list) { listView = el.dataset.list; view.scrollTop = 0; return render(); }
  const row = el.closest('.row'); const id = el.dataset.id || (row && row.dataset.id);
  switch (act) {
    case 'play': {
      if (row && row.dataset.q) { Player.jump(+row.dataset.q); return; }
      if (tab === 'playlists' && listView) {
        const p = Lists.get(listView); const k = +row.dataset.k;
        Player.setQueue(p.items, null, { shuffle: false, label: p.name });
        Player.pos = p.items.slice(0, k).filter((i) => Lib.tracks.has(i)).length; return Player.load(0, true);
      }
      if (tab === 'browse') return Player.play(currentFolderIds, id, { shuffle: false, label: Lib.node(browsePath).name });
      if (tab === 'search') return Player.play(searchHits, id, { shuffle: false, label: 'Search: ' + searchQ });
      return Player.play([id], id, { shuffle: false, label: 'Recent' });
    }
    case 'track-menu': return trackMenu(id);
    case 'play-folder': case 'shuffle-folder': { const n = Lib.node(browsePath); return Player.play(Lib.deep(n).map((t) => t.id), null, { shuffle: act === 'shuffle-folder', label: n.name }); }
    case 'add-folder': { const n = Lib.node(browsePath); return addMenu(Lib.deep(n).map((t) => t.id), n.name); }
    case 'play-list': case 'shuffle-list': { const p = Lists.get(listView); return Player.play(p.items, null, { shuffle: act === 'shuffle-list', label: p.name }); }
    case 'edit-list': return editList(Lists.get(listView));
    case 'new-list': { const n = prompt('Playlist name'); if (n) { await Lists.create(n.trim()); render(); } return; }
    case 'new-list-with': { const n = prompt('Playlist name'); if (!n) return; const p = await Lists.create(n.trim()); await Lists.add(p, el.dataset.pending ? pendingIds : [el.dataset.ids]); closeSheet(); setStatus('Added to ' + p.name); render(); return; }
    case 'add-to': { const p = Lists.get(el.dataset.list); await Lists.add(p, el.dataset.pending ? pendingIds : [el.dataset.ids]); closeSheet(); setStatus('Added to ' + p.name); setTimeout(() => setStatus(''), 2500); if (tab === 'playlists') render(); return; }
    case 'rename-list': { const p = Lists.get(el.dataset.list); const n = prompt('New name', p.name); if (n) { p.name = n.trim(); await Lists.save(p); closeSheet(); render(); } return; }
    case 'delete-list': { const p = Lists.get(el.dataset.list); if (confirm(`Delete playlist “${p.name}”? The songs stay in Dropbox.`)) { await Lists.remove(p); listView = null; closeSheet(); render(); } return; }
    case 'mv-up': case 'mv-down': case 'rm-item': {
      const p = Lists.get(el.dataset.list); const k = +el.dataset.k;
      if (act === 'rm-item') p.items.splice(k, 1);
      else { const j = act === 'mv-up' ? k - 1 : k + 1; if (j < 0 || j >= p.items.length) return; [p.items[k], p.items[j]] = [p.items[j], p.items[k]]; }
      await Lists.save(p); editList(p); render(); return;
    }
    case 'play-next': {
      if (!Player.cur) { closeSheet(); return Player.play([id], id, { label: 'Queue' }); }
      Player.queue.push(id); Player.order.splice(Player.pos + 1, 0, Player.queue.length - 1);
      Player.dropPre(); Player.prefetch(); Player.saveState(); closeSheet(); setStatus('Playing next'); setTimeout(() => setStatus(''), 2000); return;
    }
    case 'go-folder': { const t = Lib.tracks.get(id); browsePath = t.d.slice(0, t.d.lastIndexOf('/')); tab = 'browse'; closeSheet(); document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === 'browse')); return render(); }
    case 'toggle': return Player.toggle();
    case 'next': return Player.next();
    case 'prev': return Player.prev();
    case 'back15': return Player.skipBy(-15);
    case 'fwd30': return Player.skipBy(30);
    case 'toggle-shuffle': return Player.toggleShuffle();
    case 'sync': await Lib.sync(); await Lists.pull(); return render();
    case 'rescan': if (confirm('Rescan all of Dropbox? This takes a few minutes.')) { await DB.del('cursor'); Lib.sync({ full: true }).then(render); render(); } return;
    case 'signout': if (confirm('Sign out of Dropbox on this device?')) { await Auth.signOut(); render(); } return;
    case 'copy-support': {
      const txt = $('#support').textContent;
      try { await navigator.clipboard.writeText(txt); setStatus('Copied'); }
      catch (err) { getSelection().selectAllChildren($('#support')); setStatus('Selected; copy it'); }
      setTimeout(() => setStatus(''), 2500); return;
    }
    case 'save-key': { const k = $('#appkey').value.trim(); if (!k) return; await DB.set('appKey', k); return Auth.start(); }
    case 'save-excl': { CFG.exclude = $('#excl').value.split('\n').map((s) => s.trim()).filter(Boolean); await DB.set('exclude', CFG.exclude); await DB.del('cursor'); Lib.sync({ full: true }).then(render); render(); return; }
  }
});
$('#back').onclick = () => {
  if (tab === 'playlists') { listView = null; return render(); }
  const n = Lib.node(browsePath); browsePath = n && n.parent ? n.parent.path : ''; render();
};
$('#mini-play').onclick = () => Player.toggle();
$('#mini-next').onclick = () => Player.next();
$('#mini-prev').onclick = () => Player.prev();
$('#mini-info').onclick = () => { sheetKind = 'player'; $('#sheet').hidden = false; renderPlayerSheet(); };

// ---------------------------------------------------------------- boot
(async function boot() {
  const ex = await DB.get('exclude'); if (ex) CFG.exclude = ex;
  await Auth.init();
  await Auth.finishIfReturning();
  await Lists.load();
  await Lib.load();
  await Player.restore();
  render();
  if (Auth.signedIn) {
    Lists.pull().then(() => { if (tab === 'playlists') render(); });
    await Lib.sync();
    render();
  }
  // Check Dropbox for moved/new files whenever the app comes back to the foreground, and every 10 minutes.
  // Going to the background is the last reliable moment before iOS may kill the app: save the position then.
  document.addEventListener('visibilitychange', () => { if (document.hidden) Player.saveState(); else { Lib.sync(); Lists.pull(); } });
  window.addEventListener('pagehide', () => Player.saveState());
  setInterval(() => { if (!document.hidden) Lib.sync(); }, 10 * 60 * 1000);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();

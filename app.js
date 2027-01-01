/* Bait Box: a Dropbox music player. Static app, Dropbox OAuth (PKCE), no server, no secrets. */
'use strict';

// Bump with every change to the app (YYYY.MM.DD-n). Shown in Settings → About and at the top of Diagnostics, so a
// pasted report says which code produced it.
const APP_VERSION = '2026.12.31-3';

// ---------------------------------------------------------------- config
// The Dropbox "App key" is public by design with PKCE (there is no secret). Set it here; if it's empty,
// Settings asks for one on first launch.
const CFG = {
  appKey: 'dpabhf3r4bzxcug',
  // Where playlists are synced in Dropbox (a small JSON file).
  stateFile: '/Music/.baitbox/playlists.json',
  // Folder path segments to skip while indexing (case-insensitive). Logic/Pro Tools stems etc.
  exclude: ['audio files', 'freeze files', '.logicx', '.band', 'samples',
            'apple loops', 'raw tracks', 'stems', '.baitbox'],
};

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
    let r;
    try { r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body: new URLSearchParams({
      code: p.get('code'), grant_type: 'authorization_code', code_verifier: saved.verifier,
      client_id: await this.appKey(), redirect_uri: REDIRECT }) }); }
    catch (e) { alertMsg('Could not reach Dropbox to finish signing in. Please try again.'); return false; }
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
          const t = { id: e.id, p: e.path_lower, d: e.path_display, n: e.name, s: e.size, m: e.server_modified, h: e.content_hash };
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
      await Saved.prune();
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
  async load() {
    this.data = (await DB.get('playlists')) || { playlists: [] };
    this.base = new Map(((await DB.get('playlistsBase')) || []).map((p) => [p.id, p]));
  },
  live() { return this.data.playlists.filter((p) => !p.deleted).sort((a, b) => natSort(a.name, b.name)); },
  get(id) { return this.data.playlists.find((p) => p.id === id); },
  async save(p) { p.updated = Date.now(); await DB.set('playlists', this.data); this.push(); },
  async create(name) { const p = { id: uid(), name, items: [], updated: Date.now() }; this.data.playlists.push(p); await this.save(p); return p; },
  async add(p, ids) { p.items.push(...ids); await this.save(p); },
  async remove(p) { p.deleted = true; p.items = []; await this.save(p); },
  // Three-way merge per playlist against the last version both sides shared (`base`), so edits made on two devices
  // at once are all kept. Without a base, or when one side deleted the playlist, the later edit wins.
  base: new Map(), // id -> playlist as last seen in Dropbox
  merge(remote) {
    const byId = new Map(this.data.playlists.map((p) => [p.id, p]));
    for (const r of (remote && remote.playlists) || []) {
      const l = byId.get(r.id), b = this.base.get(r.id);
      if (!l) { byId.set(r.id, r); continue; }
      if (l.updated === r.updated) continue;
      const [late, early] = r.updated > l.updated ? [r, l] : [l, r];
      const bothEdited = b && l.updated !== b.updated && r.updated !== b.updated;
      if (!bothEdited || l.deleted || r.deleted || b.deleted) { byId.set(r.id, late); continue; }
      byId.set(r.id, { ...late, name: late.name !== b.name ? late.name : early.name,
        items: mergeItems(b.items, late.items, early.items), updated: late.updated + 1 });
    }
    this.data.playlists = [...byId.values()];
  },
  async setBase(playlists) { this.base = new Map(playlists.map((p) => [p.id, structuredClone(p)])); await DB.set('playlistsBase', [...this.base.values()]); },
  // Returns true if this device has edits that Dropbox doesn't. Throws if Dropbox can't be read.
  async fetchMerge() {
    const txt = await Dbx.download(CFG.stateFile); if (!txt) return false;
    const remote = JSON.parse(txt); this.merge(remote);
    await DB.set('playlists', this.data); await this.setBase(remote.playlists || []);
    return this.data.playlists.some((p) => { const b = this.base.get(p.id); return !b || b.updated !== p.updated; });
  },
  async pull() {
    try { if (await this.fetchMerge()) this.push(); } // merged or made offline: send it back
    catch (e) { console.warn('playlist pull', e); }
  },
  push() {
    clearTimeout(this._t);
    this._t = setTimeout(async () => {
      try {
        await this.fetchMerge(); // if this fails, don't upload: that would overwrite another device's edits
        const txt = JSON.stringify(this.data, null, 1);
        await Dbx.upload(CFG.stateFile, txt); await this.setBase(JSON.parse(txt).playlists);
      } catch (e) { console.warn('playlist push', e); setStatus('Playlist sync failed'); }
    }, 1500);
  },
};
// Apply to `main` the songs that `other` added or removed since `base`, keeping main's order. Songs can repeat, so
// this works on counts; the same change made on both sides counts once.
function mergeItems(base, main, other) {
  const count = (a) => a.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map());
  const B = count(base), M = count(main), O = count(other), out = main.slice();
  for (const id of new Set([...base, ...main, ...other])) {
    const b = B.get(id) || 0, dm = (M.get(id) || 0) - b, d = (O.get(id) || 0) - b;
    let n = dm * d > 0 ? (Math.abs(d) > Math.abs(dm) ? d - dm : 0) : d; // change still to make in `out`
    for (; n < 0; n++) { const k = out.lastIndexOf(id); if (k < 0) break; out.splice(k, 1); }
    M.set(id, n); // copies to add
  }
  other.forEach((id, k) => { // put each added song after the song it follows on the other device
    const left = M.get(id); // of repeated songs, the last copies count as the added ones
    if (left < 1 || left < other.slice(k).filter((x) => x === id).length) return;
    M.set(id, left - 1);
    const at = k ? out.lastIndexOf(other[k - 1]) : -1;
    if (k && at < 0) out.push(id); else out.splice(at + 1, 0, id);
  });
  return out;
}

// ---------------------------------------------------------------- songs saved on the device
// Whole files in the Cache API, keyed by Dropbox file id. Two kinds: songs the user downloaded (`keep`, never evicted
// here) and recently played ones, which are dropped least recently used first once they pass `max`.
const SAVED_CACHE = 'baitbox-audio'; // sw.js must not delete this one
const SAVED_SIZES = [[0, 'Off'], [500e6, '500 MB'], [1e9, '1 GB'], [2e9, '2 GB'], [5e9, '5 GB']];
const Saved = {
  index: new Map(), // id -> {h, m, s, at, keep}
  max: 1e9, ok: 'caches' in window, job: null, lastError: null,
  key: (id) => REDIRECT + '__audio/' + encodeURIComponent(id),
  async load() {
    const max = await DB.get('savedMax'); if (max != null) this.max = max;
    if (!this.ok) return;
    try {
      this.index = new Map((await DB.get('saved')) || []);
      // Files without an index entry (app closed mid-save) and entries whose file iOS has cleared.
      const c = await caches.open(SAVED_CACHE), have = new Set((await c.keys()).map((r) => r.url));
      for (const id of [...this.index.keys()]) if (!have.delete(this.key(id))) this.index.delete(id);
      for (const url of have) await c.delete(url);
    } catch (e) { console.warn('saved songs', e); this.ok = false; }
  },
  flush() { return DB.set('saved', [...this.index]); },
  // True if the saved copy is of the file's current contents (moves and renames don't matter).
  has(t) { const e = t && this.index.get(t.id); return !!e && (e.h && t.h ? e.h === t.h : e.m === t.m && e.s === t.s); },
  kept(t) { return this.has(t) && !!this.index.get(t.id).keep; },
  usage() { let n = 0, s = 0, keepN = 0, keepS = 0; for (const e of this.index.values()) { n++; s += e.s; if (e.keep) { keepN++; keepS += e.s; } } return { n, s, keepN, keepS }; },
  async blob(id) {
    const t = Lib.tracks.get(id); if (!this.has(t)) return null;
    try {
      const r = await (await caches.open(SAVED_CACHE)).match(this.key(id));
      if (!r) { this.index.delete(id); await this.flush(); return null; }
      this.index.get(id).at = Date.now(); this.flush();
      const b = await r.blob(); return b.type ? b : b.slice(0, b.size, mimeFor(t.n));
    } catch (e) { console.warn('saved song', e); return null; }
  },
  async write(t, body, keep) {
    const c = await caches.open(SAVED_CACHE);
    await c.put(this.key(t.id), new Response(body, { headers: { 'Content-Type': mimeFor(t.n) } }));
    const old = this.index.get(t.id);
    this.index.set(t.id, { h: t.h, m: t.m, s: t.s, at: Date.now(), keep: keep || !!(old && old.keep) });
    await this.evict();
  },
  // Keep a song the player has just downloaded anyway. Never throws: playback doesn't depend on it.
  async remember(id, blob) {
    const t = Lib.tracks.get(id), old = this.index.get(id);
    if (!this.ok || !t || this.has(t) || blob.size !== t.s || (!(old && old.keep) && t.s > this.max)) return;
    try { await this.write(t, blob, false); } catch (e) { this.lastError = `${e.name}: ${e.message}`; console.warn('save song', e); }
  },
  async evict() {
    const c = await caches.open(SAVED_CACHE), u = this.usage(); let size = u.s - u.keepS;
    for (const [id, e] of [...this.index].filter(([, x]) => !x.keep).sort((a, b) => a[1].at - b[1].at)) {
      if (size <= this.max) break;
      size -= e.s; this.index.delete(id); await c.delete(this.key(id));
    }
    await this.flush();
  },
  async remove(ids) {
    const c = await caches.open(SAVED_CACHE);
    for (const id of ids) if (this.index.delete(id)) await c.delete(this.key(id));
    await this.flush();
  },
  // Forget songs that are no longer in the library. Only call after a complete sync.
  async prune() { const gone = [...this.index.keys()].filter((id) => !Lib.tracks.has(id)); if (gone.length) await this.remove(gone); },
  // Download songs for offline use, one at a time. Songs already saved are only marked to be kept.
  async download(ids) {
    if (this.job) return;
    const job = this.job = { ctl: new AbortController() };
    const todo = [...new Set(ids)].map((id) => Lib.tracks.get(id)).filter((t) => t && !this.kept(t));
    let done = 0, failed = 0, stop = '';
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    if (tab === 'browse' || tab === 'playlists') render();
    for (const t of todo) {
      if (job.ctl.signal.aborted) break;
      setStatus(`Downloading ${done + failed + 1} of ${todo.length}…`);
      try {
        if (this.has(t)) { this.index.get(t.id).keep = true; await this.flush(); }
        else {
          const get = async () => fetch(await Player.link(t.id), { signal: job.ctl.signal });
          let r = await get(); if (!r.ok) { Player.linkCache.delete(t.id); r = await get(); }
          if (!r.ok) throw new Error(`download ${r.status}`);
          await this.write(t, r.body, true); // streamed to disk, so big files don't sit in memory
        }
        done++;
      } catch (e) {
        if (job.ctl.signal.aborted) break;
        this.lastError = `${e.name}: ${e.message}`; console.warn('download', t.n, e); failed++;
        if (e.name === 'QuotaExceededError') { stop = 'This device is out of space for songs.'; break; }
        if (!navigator.onLine) { stop = 'The connection dropped.'; break; }
      }
    }
    const stopped = job.ctl.signal.aborted; this.job = null;
    setStatus(stopped ? 'Download stopped' : failed ? '' : 'Downloaded'); setTimeout(() => { if (!this.job) setStatus(''); }, 2500);
    if (failed && !stopped) alertMsg(`${stop || 'Some songs could not be downloaded.'} ${done} of ${todo.length} downloaded. Tap Download again to get the rest.`);
    if (tab === 'browse' || tab === 'playlists') render();
  },
};
// Checked on every render, so it stops at the first song that isn't saved rather than listing the whole folder.
const folderKept = (node) => node.files.every((t) => Saved.kept(t)) && [...node.dirs.values()].every(folderKept);
function downloadButton(any, allKept) {
  if (!Saved.ok || !any) return '';
  if (Saved.job) return '<button class="btn" data-act="stop-download">Stop download</button>';
  return allKept ? '<button class="btn on" data-act="remove-offline">✓ Offline</button>'
    : '<button class="btn" data-act="download">Download</button>';
}

// ---------------------------------------------------------------- data saver
// With "Save data" on, the next song is downloaded near the end of the current one instead of at its start, so skipped
// songs cost nothing. Safari can't tell cellular from Wi-Fi, so it's a setting; how early to start follows the speed
// of recent downloads.
const Net = {
  saver: false, rate: 0, // rate: bytes/s, 0 until something has been measured
  async blob(r) {
    const t0 = performance.now(), b = await r.blob(), s = (performance.now() - t0) / 1000;
    if (b.size > 256 * 1024 && s > 0) { const v = b.size / s; this.rate = this.rate ? (this.rate + v) / 2 : v; }
    return b;
  },
  // Seconds before the end at which to start downloading t: twice the expected time plus 30 s, at least a minute.
  lead(t) { return Math.max(60, 30 + (2 * t.s) / (this.rate || 1e6)); },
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
  get time() {
    if (Seamless.active) return Seamless.trackTime();
    if (Gapless.active) return Gapless.trackTime();
    return audio.src && !this._failed ? audio.currentTime || 0 : this._resumeAt || 0;
  },
  get duration() {
    if (Seamless.active) return Seamless.trackDur() || this._resumeDur || 0;
    if (Gapless.active) return Gapless.trackDur() || this._resumeDur || 0;
    return isFinite(audio.duration) && audio.duration ? audio.duration : this._resumeDur || 0;
  },
  seek(t) {
    if (!this.cur) return;
    const d = this.duration; t = Math.max(0, d ? Math.min(t, d - 0.5) : t);
    if (Seamless.active) Seamless.seek(t);
    else if (Gapless.active) { if (!Gapless.seek(t)) return this.load(t, !audio.paused); }
    else if (audio.src && !this._failed) audio.currentTime = t; else this._resumeAt = t;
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
  get paused() { return Seamless.active ? Seamless.paused : audio.paused; },
  pause() { if (Seamless.active) Seamless.pause(); else audio.pause(); },
  play(ids, startId, opts) { this.setQueue(ids, startId, opts); return this.load(0, true); },
  toggleShuffle() {
    const curIdx = this.order[this.pos];
    this.shuffle = !this.shuffle;
    this.order = this.queue.map((_, i) => i);
    if (this.shuffle) { this.order.splice(curIdx, 1); shuffleArr(this.order); this.order.unshift(curIdx); this.pos = 0; }
    else this.pos = Math.max(0, curIdx);
    Gapless.reorder(); Seamless.reorder(); this.dropPre(); this.prefetch(); this.saveState(); UI.updatePlayer();
  },
  async load(startAt = 0, autoplay = true) {
    const t = this.cur; if (!t) return;
    this._switching = true; // until started(): time and duration may still be the previous track's
    this._startAt = startAt; this._failed = false; this._resumeAt = 0; this._resumeDur = 0;
    if (Seamless.handles(t)) {
      Gapless.stop(); audio.pause(); audio.removeAttribute('src');
      try { await Seamless.start(this.pos, startAt, autoplay); return this.started(t, autoplay); }
      catch (e) { if (e.name === 'AbortError') return; Seamless.lastError = `${e.name}: ${e.message}`; console.warn('seamless start failed, using plain playback', e); }
    }
    Seamless.stop();
    if (Gapless.handles(t)) {
      try { await Gapless.start(this.pos, startAt); return this.started(t, autoplay); }
      catch (e) { if (e.name === 'AbortError') return; Gapless.lastError = `start: ${e.name}: ${e.message}`; console.warn('gapless start failed, using plain playback', e); }
    }
    Gapless.stop();
    let src;
    if (this.pre && this.pre.id === t.id && this._badCopy !== t.id && (this.pre.blob || this.pre.url)) { src = this.pre.blob ? URL.createObjectURL(this.pre.blob) : this.pre.url; this.pre.used = true; }
    if (!src && this._badCopy !== t.id) { const b = await Saved.blob(t.id); if (this.cur !== t) return; if (b) src = URL.createObjectURL(b); }
    try { src = src || await this.link(t.id); }
    catch (e) { console.error(e); setStatus('Could not open ' + t.n); return this.skipBroken(); }
    if (this._objUrl && this._objUrl !== src) URL.revokeObjectURL(this._objUrl);
    this._objUrl = src.startsWith('blob:') ? src : null;
    audio.src = src;
    if (startAt) { const seek = () => { audio.currentTime = startAt; audio.removeEventListener('loadedmetadata', seek); }; audio.addEventListener('loadedmetadata', seek); }
    return this.started(t, autoplay);
  },
  async started(t, autoplay) {
    this._switching = false;
    this.setMeta(t);
    if (autoplay && !Seamless.active) { try { await audio.play(); } catch (e) { console.warn('play()', e); } }
    this.logHistory(t); this.saveState(); UI.updatePlayer(); UI.markPlaying();
    if (Gapless.active || Seamless.active) this.dropPre(); else this.prefetch();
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
  // Whether it's time to download the next track (always, unless "Save data" is on).
  nextDue(t) {
    if (!Net.saver || Saved.has(t)) return true;
    const d = this.duration; return d > 0 && d - this.time <= Net.lead(t);
  },
  // Fetch the next track into memory so the switch is instant (and works with the screen locked).
  async prefetch() {
    const id = this.idAt(this.pos + 1);
    const nt = Lib.tracks.get(id);
    if (!id || (this.pre && this.pre.id === id) || Gapless.handles(nt) || Seamless.handles(nt)) return; // gapless loads it instead
    if (!this.nextDue(nt)) return; // onTick asks again
    this.dropPre();
    const t = Lib.tracks.get(id); const pre = { id, controller: new AbortController() }; this.pre = pre;
    try {
      pre.blob = this._badCopy !== id && await Saved.blob(id); if (pre.blob) return;
      pre.url = await this.link(id);
      if (t.s <= PREFETCH_MAX) {
        const r = await fetch(pre.url, { signal: pre.controller.signal });
        if (r.ok) { pre.blob = new Blob([await Net.blob(r)], { type: mimeFor(t.n) }); Saved.remember(id, pre.blob); }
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
    if (Seamless.active) return Seamless.toggle();
    if (!audio.src || this._failed) { const at = this._resumeAt || 0; this._resumeAt = 0; return this.load(at, true); }
    if (audio.paused) { try { await audio.play(); } catch (e) { this.load(this.time, true); } } else audio.pause();
  },
};
function shuffleArr(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function mimeFor(n) { return ({ mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', ogg: 'audio/ogg', opus: 'audio/ogg', caf: 'audio/x-caf' })[ext(n)] || 'audio/mpeg'; }
function prettyName(n) { return stripExt(n).replace(/_/g, ' '); }

// ---------------------------------------------------------------- MP3 header parsing (for gapless)
const Mp3 = {
  // Layer III frame header at b[i], or null.
  frame(b, i) {
    if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
    const ver = (b[i + 1] >> 3) & 3, layer = (b[i + 1] >> 1) & 3, bri = b[i + 2] >> 4, sri = (b[i + 2] >> 2) & 3;
    if (ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) return null;
    const v1 = ver === 3;
    const br = (v1 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
                   : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[bri] * 1000;
    const sr = [44100, 48000, 32000][sri] / (v1 ? 1 : ver === 2 ? 2 : 4);
    const spf = v1 ? 1152 : 576;
    return { v1, sr, br, spf, len: Math.floor((spf / 8) * br / sr) + ((b[i + 2] >> 1) & 1), mono: b[i + 3] >> 6 === 3 };
  },
  // First offset in b (from `from`) where two consecutive valid frames start; -1 if none.
  sync(b, from = 0) {
    for (let i = from; i < b.length - 4; i++) { const f = this.frame(b, i); if (f && (i + f.len + 4 > b.length || this.frame(b, i + f.len))) return i; }
    return -1;
  },
  id3Size(b) { return b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33 ? 10 + ((b[6] & 127) << 21 | (b[7] & 127) << 14 | (b[8] & 127) << 7 | (b[9] & 127)) + (b[5] & 0x10 ? 10 : 0) : 0; },
  // Audio layout from the start of a file: where frames begin, and from the Xing/Info + LAME tag (if present)
  // the frame count, seek table and encoder delay/padding needed to trim the join between tracks.
  parse(b, from) {
    const i = this.sync(b, from); if (i < 0) return null;
    const f = this.frame(b, i);
    const info = { start: i, sr: f.sr, br: f.br, spf: f.spf, frames: 0, toc: null, delay: 0, padding: 0, lame: false };
    const x = i + 4 + (f.v1 ? (f.mono ? 17 : 32) : (f.mono ? 9 : 17));
    const tag = String.fromCharCode(...b.subarray(x, x + 4));
    if (tag === 'Xing' || tag === 'Info') {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength); const flags = dv.getUint32(x + 4); let o = x + 8;
      if (flags & 1) { info.frames = dv.getUint32(o); o += 4; }
      if (flags & 2) o += 4;
      if (flags & 4) { info.toc = b.slice(o, o + 100); o += 100; }
      if (flags & 8) o += 4;
      if (/^(LAME|Lavc|Lavf|L3.9)/.test(String.fromCharCode(...b.subarray(o, o + 4)))) {
        info.lame = true; info.delay = (b[o + 21] << 4) | (b[o + 22] >> 4); info.padding = ((b[o + 22] & 15) << 8) | b[o + 23];
      }
      info.start = i + f.len; // the Xing/Info frame carries no audio: never append it
    }
    return info;
  },
  // Byte offset for a time in the track, from the Xing seek table or (CBR) proportionally.
  offsetFor(info, t) {
    if (!info.dur || t <= 0) return info.start;
    const len = info.end - info.start, p = Math.min(99.9, (t / info.dur) * 100);
    if (!info.toc) return info.start + Math.floor((p / 100) * len);
    const a = Math.floor(p), fa = info.toc[a], fb = a < 99 ? info.toc[a + 1] : 256;
    return info.start + Math.floor(((fa + (fb - fa) * (p - a)) / 256) * len);
  },
};

// Join check: MP3 decoders differ in whether they already remove their own 529-sample delay (Chrome does), so the
// right trim is measured per browser. Two halves of one test tone are joined in a separate <audio> element (the
// player's own element is never routed through Web Audio, which iOS can suspend in the background), recorded, and
// scored for silence and clicks at the join, once per candidate delay. It also reports what MSE buffered for a few
// ways of appending, to diagnose browsers that reject the engine's method.
// Probes only append (no playback) and report what was buffered. Runs are played and measured at the join; the best
// clean run sets how the player joins tracks here (Gapless.method / decoderDelay). iOS Safari drops MP3 data that
// crosses an append window, so 'overlap' trims by starting the next track early over the previous one's padding.
const JOIN_PROBES = [
  { name: 'trim + window', trim: true, window: 'both' },
  { name: 'trim + start window', trim: true, window: 'start' },
  { name: 'trim + end window', trim: true, window: 'end' },
  { name: 'frame-aligned window', trim: true, window: 'frames' },
  { name: 'trim, no window', trim: true },
  { name: 'no trim, no window', trim: false },
];
const JOIN_RUNS = [
  { method: 'window', delay: 0 }, { method: 'window', delay: 529 },
  { method: 'overlap', delay: 0 }, { method: 'overlap', delay: 529 },
  { method: 'none', delay: 0 }, // no trimming: a short gap, but nothing for the browser to get wrong
];
const runOpts = (r) => (r.method === 'window' ? { trim: true, window: 'both', decoderDelay: r.delay }
  : r.method === 'overlap' ? { trim: true, overlap: true, decoderDelay: r.delay } : { trim: false }); // 'none'
// iOS only lets audio start inside the tap, so the AudioContext and the elements that will play are made and
// unlocked synchronously in the click handler, before any await.
function prepareJoinCheck() {
  const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return { error: 'no Web Audio' };
  const ctx = new AC(); ctx.resume().catch(() => {});
  const els = JOIN_RUNS.map(() => { const el = document.createElement('audio'); el.disableRemotePlayback = true; el.setAttribute('playsinline', ''); el.play().catch(() => {}); return el; });
  return { ctx, els };
}
async function runJoinCheck(prep) {
  setStatus('Checking gapless join…');
  try { Gapless.check = await checkGaplessJoin(prep); }
  catch (err) { console.warn(err); Gapless.check = { delay: null, error: `${err.name}: ${err.message}`, at: Date.now() }; }
  Gapless.check.engineError = Gapless.lastError || null; Gapless.check.version = APP_VERSION;
  await DB.set('gaplessCheck', Gapless.check); Gapless.applyCheck();
  render(); setStatus('Check done'); setTimeout(() => setStatus(''), 3000);
  const d = $('#diag'); if (d) d.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
async function checkGaplessJoin(prep) {
  if (prep.error) throw new Error(prep.error);
  if (!Gapless.supported()) throw new Error('MSE does not accept audio/mpeg here');
  const files = await Promise.all(['test/join-a.mp3', 'test/join-b.mp3'].map(async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer())));
  try {
    const probes = [];
    for (const p of JOIN_PROBES) {
      let st;
      try { st = await joinStream(document.createElement('audio'), files, p); probes.push({ name: p.name, mode: st.mode, steps: st.steps }); }
      catch (e) { probes.push({ name: p.name, error: `${e.name}: ${e.message}` }); }
      finally { if (st) closeStream(st); }
    }
    const results = [];
    for (let k = 0; k < JOIN_RUNS.length; k++) {
      const r = JOIN_RUNS[k];
      try { results.push({ ...r, ...(await joinOnce(prep.ctx, prep.els[k], files, runOpts(r))) }); }
      catch (e) { results.push({ ...r, silenceMs: Infinity, clickRatio: Infinity, note: `${e.name}: ${e.message}` }); }
    }
    // Prefer a seamless join; otherwise the shortest gap without a click.
    const noClick = results.filter((r) => r.clickRatio < 1.6).sort((a, b) => a.silenceMs - b.silenceMs);
    const best = noClick[0] || null, clean = !!best && best.silenceMs < 1;
    return { method: best ? best.method : null, delay: best ? best.delay : null, clean, gapMs: best ? best.silenceMs : null, results, probes, at: Date.now() };
  } finally { prep.ctx.close(); }
}
const fmtRanges = (b) => [...Array(b.length)].map((_, i) => `${b.start(i).toFixed(3)}-${b.end(i).toFixed(3)}`).join(' ') || 'empty';
// Append the test files to a fresh MSE stream on `el`. `window`: which append-window edges trim the encoder
// delay/padding ('both', 'start', 'end', or 'frames' = whole decoded frames, i.e. no real trim). `overlap`: start
// each next track where the previous one's real audio ends, so its lead-in replaces the previous padding.
async function joinStream(el, files, { trim = true, window = null, overlap = false, decoderDelay = 0 } = {}) {
  el.disableRemotePlayback = true;
  const ms = new MSE(); el.src = URL.createObjectURL(ms);
  await Promise.race([new Promise((r) => ms.addEventListener('sourceopen', r, { once: true })), sleep(3000).then(() => { throw new Error('sourceopen timed out'); })]);
  const sb = ms.addSourceBuffer('audio/mpeg'); try { sb.mode = 'sequence'; } catch (e) { /* keep the default */ }
  const steps = []; let T = GAP_BASE, join = GAP_BASE;
  for (let k = 0; k < files.length; k++) {
    const bytes = files[k], info = Mp3.parse(bytes, Mp3.id3Size(bytes));
    const dur = (info.frames * info.spf - info.delay - info.padding) / info.sr, full = (info.frames * info.spf) / info.sr;
    const off = T - (trim ? (info.delay + decoderDelay) / info.sr : 0);
    if (k === 1) join = T;
    sb.appendWindowEnd = Infinity;
    sb.appendWindowStart = window === 'both' || window === 'start' ? T : window === 'frames' ? off : 0;
    sb.timestampOffset = off;
    if (window === 'both' || window === 'end') sb.appendWindowEnd = T + dur;
    else if (window === 'frames') sb.appendWindowEnd = off + full + 0.001;
    await new Promise((res, rej) => {
      sb.addEventListener('updateend', res, { once: true }); sb.addEventListener('error', () => rej(new Error('append error')), { once: true });
      sb.appendBuffer(bytes.subarray(info.start));
    });
    steps.push(fmtRanges(sb.buffered));
    T = overlap ? T + dur : sb.buffered.length ? sb.buffered.end(sb.buffered.length - 1) : T + dur;
  }
  if (ms.readyState === 'open') ms.endOfStream();
  return { el, ms, sb, join, steps, mode: sb.mode, empty: !sb.buffered.length };
}
function closeStream(st) { st.el.pause(); URL.revokeObjectURL(st.el.src); st.el.removeAttribute('src'); }
async function joinOnce(ctx, el, files, opts) {
  const st = await joinStream(el, files, opts);
  if (st.empty) { closeStream(st); return { silenceMs: Infinity, clickRatio: Infinity, note: 'nothing buffered: ' + st.steps.join(' | ') }; }
  const src = ctx.createMediaElementSource(el), proc = ctx.createScriptProcessor(4096, 1, 1), mute = ctx.createGain();
  mute.gain.value = 0; src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  const rec = []; proc.onaudioprocess = (e) => rec.push(Float32Array.from(e.inputBuffer.getChannelData(0)));
  el.currentTime = Math.max(st.sb.buffered.start(0), st.join - 0.6); // just before the join
  try {
    await el.play();
    await Promise.race([new Promise((r) => el.addEventListener('ended', r, { once: true })), sleep(4000)]);
    await sleep(150);
  } finally { proc.onaudioprocess = null; src.disconnect(); proc.disconnect(); closeStream(st); }
  const x = new Float32Array(rec.reduce((n, c) => n + c.length, 0)); let o = 0; rec.forEach((c) => { x.set(c, o); o += c.length; });
  let i0 = 0, i1 = x.length - 1; while (i0 < x.length && Math.abs(x[i0]) < 0.1) i0++; while (i1 > i0 && Math.abs(x[i1]) < 0.1) i1--;
  if (i1 - i0 < ctx.sampleRate * 0.3) return { silenceMs: Infinity, clickRatio: Infinity, note: `nothing recorded (buffered ${st.steps.join(' | ')}, ctx ${ctx.state})` };
  let run = 0, maxRun = 0, runEnd = 0, maxStep = 0, stepAt = 0;
  const edge = Math.round(ctx.sampleRate * 0.05); // skip start/stop transients of the recording itself
  for (let i = i0 + edge; i <= i1 - edge; i++) {
    const d = Math.abs(x[i] - x[i - 1]); if (d > maxStep) { maxStep = d; stepAt = i; }
    if (Math.abs(x[i]) < 0.01) { if (++run > maxRun) { maxRun = run; runEnd = i; } } else run = 0;
  }
  const smooth = (2 * Math.PI * 330 * 0.6) / ctx.sampleRate; // largest step a clean 330 Hz tone makes (MP3 peaks ~0.57)
  const at = (i) => Math.round(((i - i0) / ctx.sampleRate) * 1000); // position in the recording; the join is near 600 ms
  return { silenceMs: +((maxRun / ctx.sampleRate) * 1000).toFixed(2), silenceAt: at(runEnd), clickRatio: +(maxStep / smooth).toFixed(2), clickAt: at(stepAt) };
}

// ---------------------------------------------------------------- gapless playback (Media Source Extensions)
// Consecutive MP3 tracks are appended to one SourceBuffer on one timeline, so <audio> (and with it lock-screen
// playback and Media Session) plays straight through the join. Each track's encoder delay/padding is trimmed with
// the append window. Data is fetched in Range chunks and only GAP_AHEAD seconds ahead, which also keeps cellular
// use bounded. Anything else (other formats, errors) falls back to the plain <audio src> path in Player.load.
// ---------------------------------------------------------------- sample-exact gapless for lossless files
// WAV/AIFF/FLAC have no encoder delay or padding, so tracks bounced from one session join exactly when each starts
// on the sample where the previous one ends. Safari's Media Source Extensions take none of these formats, so they
// play through Web Audio instead: each track is downloaded whole and decoded, and the next one is scheduled to start
// at the exact end of the current one. Only the current and next tracks are held in memory.
const SEAMLESS_EXT = ['wav', 'aif', 'aiff', 'flac'];
const Seamless = {
  ctx: null, gen: 0, lastError: null,
  items: [],    // scheduled tracks, in order: {pos, id, buf, src, t0 (context time of the track's 0:00)}
  paused: false,
  get active() { return this.items.length > 0; },
  handles(t) { return Gapless.on && !!t && SEAMLESS_EXT.includes(ext(t.n)) && !!(window.AudioContext || window.webkitAudioContext); },
  // iOS starts audio only inside a tap, so the context is made and resumed from the click handler.
  unlock() {
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
    if (!this.ctx) {
      // 'playback' lets it keep sounding with the ring switch on silent and, ideally, with the screen locked.
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* ignore */ }
      this.ctx = new AC();
    }
    if (this.ctx.state === 'suspended' && !this.paused) this.ctx.resume();
  },
  cur() { return this.items[0] || null; },
  trackTime() {
    const it = this.cur(); if (!it) return 0;
    return Math.min(Math.max(0, this.ctx.currentTime - it.t0), it.buf.duration);
  },
  trackDur() { const it = this.cur(); return it ? it.buf.duration : 0; },

  cache: new Map(), // id -> Promise<AudioBuffer>, for the current and next track
  decode(id) {
    if (!this.cache.has(id)) {
      const p = (async () => {
        let blob = await Saved.blob(id);
        if (!blob) {
          const r = await fetch(await Player.link(id)); if (!r.ok) throw new Error(`download ${r.status}`);
          blob = await Net.blob(r); Saved.remember(id, blob);
        }
        return this.ctx.decodeAudioData(await blob.arrayBuffer());
      })();
      p.catch(() => this.cache.delete(id));
      this.cache.set(id, p);
    }
    return this.cache.get(id);
  },
  // Keep only the decoded tracks still needed, so long WAVs don't pile up in memory.
  prune() { const keep = new Set(this.items.map((i) => i.id)); const n = Player.idAt(Player.pos + 1); if (n) keep.add(n); for (const k of this.cache.keys()) if (!keep.has(k)) this.cache.delete(k); },

  async start(pos, at = 0, autoplay = true) {
    this.unlock(); this.stop(true);
    const gen = ++this.gen, id = Player.idAt(pos);
    setStatus('Loading…');
    let buf;
    try { buf = await this.decode(id); } finally { if (gen === this.gen) setStatus(''); }
    if (gen !== this.gen) throw new DOMException('superseded', 'AbortError');
    at = Math.min(at, Math.max(0, buf.duration - 0.5));
    this.paused = !autoplay;
    if (this.ctx.state === 'suspended' && autoplay) await this.ctx.resume();
    const when = this.ctx.currentTime + 0.05;
    this.items = [this.schedule(pos, id, buf, when - at, at)];
    if (!autoplay) await this.ctx.suspend();
    this.tick(); this.timer = setInterval(() => this.tick(), 250);
    this.setState();
  },
  schedule(pos, id, buf, t0, offset = 0) {
    const src = this.ctx.createBufferSource(); src.buffer = buf; src.connect(this.ctx.destination);
    src.start(Math.max(t0 + offset, this.ctx.currentTime), offset);
    const it = { pos, id, buf, src, t0 };
    src.onended = () => { if (this.items.includes(it) && it === this.items[this.items.length - 1]) this.finished(it); };
    return it;
  },
  // Queue the next track to start exactly where the last scheduled one ends, once it's decoded.
  async queueNext() {
    const last = this.items[this.items.length - 1]; if (!last || this.items.length > 1 || this.queueing) return;
    const pos = last.pos + 1, id = Player.idAt(pos); const t = id && Lib.tracks.get(id);
    if (!t || !this.handles(t) || !Player.nextDue(t)) return;
    this.queueing = true; const gen = this.gen;
    try {
      const buf = await this.decode(id);
      if (gen !== this.gen || this.items[this.items.length - 1] !== last || Player.idAt(pos) !== id) return;
      // If the download was too slow the start time is already past: start now, with a gap, rather than mid-track.
      const t0 = Math.max(last.t0 + last.buf.duration, this.ctx.currentTime + 0.02);
      this.items.push(this.schedule(pos, id, buf, t0));
    } catch (e) { console.warn('seamless next', e); this.lastError = `next: ${e.name}: ${e.message}`; }
    finally { this.queueing = false; }
  },
  // The last scheduled track played out: hand over to the Player (next track, or stop at the end of the queue).
  finished(it) {
    const pos = it.pos; this.stop(true); // keep a next track that's still downloading
    Player.pos = pos;
    if (pos < Player.order.length - 1) Player.next(); else { Player._resumeAt = 0; Player.saveState(); UI.updatePlayer(); }
  },
  tick() {
    if (!this.ctx) return;
    // Move on when the playhead crosses into the next scheduled track.
    while (this.items.length > 1 && this.ctx.currentTime >= this.items[1].t0) {
      this.items.shift(); Player.pos = this.items[0].pos; const t = Player.cur;
      if (t) { Player.setMeta(t); Player.logHistory(t); }
      Player.saveState(); UI.updatePlayer(); UI.markPlaying();
    }
    this.prune(); this.queueNext(); onTick();
  },
  setState() { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = this.paused ? 'paused' : 'playing'; UI.updatePlayer(); },
  async pause() { if (!this.active || this.paused) return; this.paused = true; await this.ctx.suspend(); Player.saveState(); this.setState(); },
  async resume() { if (!this.active || !this.paused) return; this.paused = false; await this.ctx.resume(); this.setState(); },
  toggle() { return this.paused ? this.resume() : this.pause(); },
  // Seeking within a decoded track is instant: start it again from the new offset.
  seek(t) {
    const it = this.cur(); if (!it) return;
    const pos = it.pos, id = it.id, buf = it.buf; this.stop(true);
    this.gen++; this.paused = this.ctx.state === 'suspended';
    const when = this.ctx.currentTime + 0.03;
    this.items = [this.schedule(pos, id, buf, when - t, t)];
    this.timer = setInterval(() => this.tick(), 250); this.tick();
  },
  // Queue order changed (shuffle, "play next"): drop a scheduled next track that's no longer next.
  reorder() {
    const it = this.cur(); if (!it) return;
    it.pos = Player.pos;
    for (const x of this.items.splice(1)) { x.src.onended = null; try { x.src.stop(); } catch (e) { /* not started */ } }
    this.queueNext();
  },
  stop(keepCache = false) {
    clearInterval(this.timer); this.timer = null;
    for (const it of this.items) { it.src.onended = null; try { it.src.stop(); } catch (e) { /* ignore */ } it.src.disconnect(); }
    if (this.items.length) this.gen++;
    this.items = [];
    if (!keepCache) this.cache.clear();
  },
};

const MSE = window.ManagedMediaSource || window.MediaSource;
// GAP_BASE: the stream timeline starts at 1 s so trimming the first track never needs a negative timestampOffset.
const GAP_AHEAD = 60, GAP_CHUNK = 512 * 1024, GAP_FIRST = 128 * 1024, GAP_BASE = 1;
const Gapless = {
  on: false, // user setting (Settings → Gapless playback)
  decoderDelay: 0, // decoder delay still in the output, in samples; Chrome removes its own (0). Measured by the join check.
  check: null,      // last join-check result
  // How encoder delay/padding is trimmed at a join, as chosen by the join check: 'window' (append window; seamless
  // in Chrome), 'overlap' (start the next track over the previous one's padding), or 'none' (no trimming: a gap of a
  // few tens of ms, but safe everywhere; iOS Safari drops MP3 data that crosses an append window).
  method: 'window',
  applyCheck() {
    const c = this.check;
    if (c && c.method) { this.method = c.method; this.decoderDelay = c.delay || 0; }
    else this.method = window.ManagedMediaSource ? 'none' : 'window';
  },
  ms: null, sb: null, url: null, ctl: null,
  segs: [], cur: 0, // tracks on the timeline: {pos, id, at, start, end?, info?, next?, done?}
  T: 0,             // timeline position where the next track will start
  get active() { return !!this.ms; },
  get managed() { return !!window.ManagedMediaSource && this.ms instanceof window.ManagedMediaSource; },
  supported() { try { return !!MSE && MSE.isTypeSupported('audio/mpeg'); } catch (e) { return false; } },
  handles(t) { return this.on && !!t && ext(t.n) === 'mp3' && this.supported(); },

  // Start a new stream at queue position `pos`, `at` seconds into that track. Resolves once audio is buffered.
  start(pos, at = 0) {
    this.stop();
    const ms = new MSE(); this.ms = ms; this.ctl = new AbortController();
    this.segs = [{ pos, id: Player.idAt(pos), at, start: GAP_BASE }]; this.cur = 0; this.T = GAP_BASE; this.cut = null; this.closed = false;
    const ready = new Promise((res, rej) => { this._ready = res; this._fail = rej; });
    if (this.managed) { audio.disableRemotePlayback = true; ms.addEventListener('startstreaming', () => this.feed()); }
    ms.addEventListener('sourceopen', () => {
      if (ms !== this.ms) return;
      try { this.sb = ms.addSourceBuffer('audio/mpeg'); this.sb.mode = 'sequence'; } catch (e) { return this._fail(e); }
      this.feed();
    }, { once: true });
    this.url = URL.createObjectURL(ms); audio.src = this.url;
    return ready;
  },
  stop() {
    if (!this.ms) return;
    if (this._fail) this._fail(new DOMException('stopped', 'AbortError'));
    this.ctl.abort(); URL.revokeObjectURL(this.url);
    this.ms = this.sb = this.url = this._ready = this._fail = null; this.segs = [];
    audio.disableRemotePlayback = false;
  },
  seg() { return this.segs[this.cur] || null; },
  trackTime() { const s = this.seg(); return s ? Math.max(0, audio.currentTime - s.start) : 0; },
  trackDur() { const s = this.seg(); return !s ? 0 : s.end != null ? s.end - s.start : (s.info && s.info.dur) || 0; },
  // Seek within the current track if that part is buffered; false means the caller should restart the stream there.
  seek(t) {
    const s = this.seg(); if (!s) return false;
    const target = s.start + t, b = audio.buffered;
    for (let i = 0; i < b.length; i++) if (target >= b.start(i) && target < b.end(i) - 0.05) { audio.currentTime = target; return true; }
    return false;
  },
  // Queue order changed (shuffle, "play next"): forget tracks appended after the current one.
  reorder() {
    const s = this.seg(); if (!s) return;
    s.pos = Player.pos;
    if (this.segs.length > this.cur + 1) {
      this.segs.length = this.cur + 1; this.ctl.abort(); this.ctl = new AbortController();
      if (s.done) { this.cut = s.end; this.T = s.end; }
      this.closed = false;
    }
    this.feed();
  },
  // Follow the playhead across track boundaries.
  onTime() {
    if (!this.ms) return;
    let k = this.cur;
    while (k + 1 < this.segs.length && audio.currentTime >= this.segs[k + 1].start) k++;
    if (k !== this.cur) {
      this.cur = k; Player.pos = this.segs[k].pos; const t = Player.cur;
      if (t) { Player.setMeta(t); Player.logHistory(t); }
      Player.saveState(); UI.updatePlayer(); UI.markPlaying();
    }
    this.feed();
  },

  // ---- feeding the SourceBuffer
  bufEnd() { const b = this.sb && this.sb.buffered; return b && b.length ? b.end(b.length - 1) : 0; },
  idle() { const sb = this.sb; return !sb || !sb.updating ? Promise.resolve() : new Promise((r) => sb.addEventListener('updateend', r, { once: true })); },
  async op(fn) {
    await this.idle();
    const sb = this.sb; if (!sb) return;
    await new Promise((res, rej) => {
      const done = () => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', bad); res(); };
      const bad = () => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', bad); rej(new Error('SourceBuffer error')); };
      sb.addEventListener('updateend', done); sb.addEventListener('error', bad);
      try { fn(sb); } catch (e) { sb.removeEventListener('updateend', done); sb.removeEventListener('error', bad); rej(e); }
    });
  },
  async feed() {
    if (this.feeding) { this.again = true; return; }
    this.feeding = true; const ms = this.ms;
    try {
      while (ms === this.ms && ms.readyState !== 'closed') {
        if (this.cut != null) { const c = this.cut; this.cut = null; await this.op((sb) => sb.remove(c, Infinity)); continue; }
        if (this.managed && !ms.streaming && !this._ready) break; // once playing, fetch only while the system wants data
        if (this.bufEnd() - audio.currentTime > GAP_AHEAD) break;
        let s = this.segs[this.segs.length - 1];
        if (s.done) {
          s = this.nextSeg();
          if (!s) { if (!this.closed && ms.readyState === 'open') { this.closed = true; await this.idle(); ms.endOfStream(); } break; }
        }
        await this.chunk(s, ms);
      }
    } catch (e) {
      if (e.name !== 'AbortError' && ms === this.ms) this.error(e);
    } finally {
      this.feeding = false;
      if (this.again) { this.again = false; if (ms === this.ms) this.feed(); }
    }
  },
  // The next track joins the stream only if it plays next in queue order and is also an MP3.
  nextSeg() {
    const last = this.segs[this.segs.length - 1], pos = last.pos + 1, t = Lib.tracks.get(Player.idAt(pos));
    if (!this.handles(t)) return null;
    const s = { pos, id: t.id, at: 0, start: this.T }; this.segs.push(s); return s;
  },
  async get(s, from, to) {
    if (s.blob === undefined) s.blob = await Saved.blob(s.id);
    if (s.blob) {
      try { return new Uint8Array(await s.blob.slice(from, to + 1).arrayBuffer()); }
      catch (e) { s.blob = null; } // copy removed or unreadable: stream it
    }
    for (let i = 0; ; i++) {
      const r = await fetch(await Player.link(s.id), { headers: { Range: `bytes=${from}-${to}` }, signal: this.ctl.signal });
      if (r.status === 206) return new Uint8Array(await r.arrayBuffer());
      if (r.ok) return new Uint8Array(await r.arrayBuffer()).subarray(from, to + 1); // server ignored Range
      if (i >= 2) throw new Error(`fetch ${r.status}`);
      Player.linkCache.delete(s.id); await sleep(500 * (i + 1)); // expired link or a blip: fresh link, retry
    }
  },
  async chunk(s, ms) {
    const t = Lib.tracks.get(s.id); if (!t) throw new Error('track gone');
    if (!s.info) {
      // Read the header: skip ID3v2 (can be large with cover art), parse Xing/LAME, work out duration and trims.
      let base = 0, head = await this.get(s, 0, Math.min(t.s, 65536) - 1);
      const id3 = Mp3.id3Size(head);
      if (id3 && id3 + 8192 > head.length && id3 < t.s) { base = id3; head = await this.get(s, id3, Math.min(t.s, id3 + 65536) - 1); }
      const info = Mp3.parse(head, base ? 0 : id3); if (!info) throw new Error('no MP3 frames');
      info.start += base; info.end = t.s;
      info.dur = info.frames ? (info.frames * info.spf - (info.lame ? info.delay + info.padding : 0)) / info.sr
        : ((info.end - info.start) * 8) / info.br;
      s.info = info; s.trim = info.lame ? (info.delay + this.decoderDelay) / info.sr : 0;
      s.next = s.at > 0 ? Mp3.offsetFor(info, s.at) : info.start; s.align = s.next > info.start; s.first = true;
      if (ms !== this.ms) return;
    }
    const to = Math.min(s.info.end, s.next + (s === this.segs[0] && s.first ? GAP_FIRST : GAP_CHUNK)) - 1;
    let bytes = await this.get(s, s.next, to);
    if (ms !== this.ms || !this.segs.includes(s)) return;
    if (!s.blob && !s.at && t.s <= PREFETCH_MAX) (s.parts = s.parts || []).push(new Blob([bytes])); // to save the song once complete
    if (s.align) { const k = Mp3.sync(bytes); if (k > 0) bytes = bytes.subarray(k); s.align = false; }
    if (s.first) {
      // Place the track on the timeline. Mid-track starts (resume, far seeks) use the estimated time, untrimmed.
      const mid = s.at > 0, d = s.info.dur;
      await this.idle(); if (ms !== this.ms) return;
      const win = this.method === 'window', lead = this.method === 'none' ? 0 : s.trim;
      this.sb.appendWindowEnd = Infinity; this.sb.appendWindowStart = win ? s.start : 0;
      this.sb.timestampOffset = mid ? s.start + s.at : s.start - lead;
      if (win && !mid && s.trim && d) this.sb.appendWindowEnd = s.start + d;
    }
    await this.trimBehind();
    await this.op((sb) => sb.appendBuffer(bytes));
    if (s.first) {
      s.first = false;
      if (this._ready && s === this.segs[0]) { audio.currentTime = s.start + s.at; this._ready(); this._ready = null; this._fail = null; }
    }
    s.next = to + 1;
    if (s.next >= s.info.end) {
      s.done = true; this.remember(s);
      // Overlap: the next track starts where this one's real audio ends and covers the padding after it.
      const exact = this.method === 'overlap' && !s.at && s.trim && s.info.dur;
      s.end = this.T = exact ? s.start + s.info.dur : this.bufEnd();
    }
  },
  // A track streamed from its start has been downloaded in full, apart from the tags before the audio: save it.
  async remember(s) {
    const parts = s.parts; s.parts = null; if (!parts) return;
    try { const head = s.info.start ? [await this.get(s, 0, s.info.start - 1)] : []; await Saved.remember(s.id, new Blob([...head, ...parts])); }
    catch (e) { /* stopped or offline: not saved */ }
  },
  // Drop audio well behind the playhead so the buffer stays small (Chrome caps audio SourceBuffers at ~12 MB).
  async trimBehind() {
    const b = this.sb.buffered, keep = audio.currentTime - 30;
    if (b.length && b.start(0) < keep - 10) await this.op((sb) => sb.remove(0, keep));
  },
  error(e) {
    console.warn('gapless', e); this.lastError = `${e.name}: ${e.message}`;
    if (this._fail) return this._fail(e); // nothing playing yet: Player.load falls back to the plain path
    // Mid-stream: end here so 'ended' moves on through Player.next, which can fall back per track.
    const last = this.segs[this.segs.length - 1];
    if (last && !last.done && last !== this.seg()) this.segs.pop();
    if (this.ms && this.ms.readyState === 'open' && !this.sb.updating) { this.closed = true; try { this.ms.endOfStream(); } catch (x) { /* ignore */ } }
  },
};

audio.addEventListener('ended', () => Player.next(true));
audio.addEventListener('play', () => UI.updatePlayer());
audio.addEventListener('pause', () => { UI.updatePlayer(); Player.saveState(); });
audio.addEventListener('error', async () => {
  // Most often an expired temporary link: get a fresh one and continue where we were.
  const t = Player.cur; if (!t || Player._failed || Seamless.active || !audio.getAttribute('src')) return;
  Player._failed = true; Player.linkCache.delete(t.id);
  if (audio.src.startsWith('blob:') && !Gapless.active) Player._badCopy = t.id; // don't retry an unplayable saved copy
  const at = Player.time || Player._startAt || 0;
  try { await Player.link(t.id); Player._failed = false; Player.load(at, true); } catch (e) { setStatus('Playback error'); }
});
let lastSave = 0;
audio.addEventListener('timeupdate', () => { Gapless.onTime(); onTick(); });
// Progress, periodic save and lock-screen position; called by <audio> timeupdate and by Seamless.
function onTick() {
  UI.progress();
  if (Net.saver && !Player._switching && !Gapless.active && !Seamless.active) Player.prefetch();
  if (Date.now() - lastSave > 5000) { lastSave = Date.now(); Player.saveState(); }
  const d = Player.duration;
  if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && d) {
    try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(Player.time, d), playbackRate: 1 }); } catch (e) { /* ignore */ }
  }
}
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const h = (a, f) => { try { ms.setActionHandler(a, f); } catch (e) { /* unsupported */ } };
  h('play', () => Player.toggle()); h('pause', () => Player.pause());
  h('nexttrack', () => Player.next()); h('previoustrack', () => Player.prev());
  h('seekto', (d) => Player.seek(d.seekTime));
  h('seekbackward', null); h('seekforward', null); // show next/prev on the lock screen instead of ±10s
}

// ---------------------------------------------------------------- UI
let miniDrag = null; // mini player scrub target in seconds, while dragging
let tab = 'browse', browsePath = '', searchQ = '', listView = null;
const view = $('#view');
function setStatus(s) { $('#status').textContent = s; }
function alertMsg(s) { openSheet(`<div class="sheet-title"><span>Bait Box</span><button class="btn" data-close>OK</button></div><div class="pad">${esc(s)}</div>`); }

const UI = {
  refresh() { render(); this.updatePlayer(); },
  markPlaying() { const id = Player.cur && Player.cur.id; view.querySelectorAll('.row[data-id]').forEach((r) => r.classList.toggle('playing', r.dataset.id === id)); },
  progress() {
    const t = Player.time, d = Player.duration;
    if (miniDrag == null) $('#mini-progress div').style.width = (d ? (t / d) * 100 : 0).toFixed(2) + '%';
    const r = document.querySelector('#seek'); if (r && !r._drag) { r.max = d; r.value = t; seekFill(r); }
    const a = document.querySelector('#t-cur'); if (a && !(r && r._drag)) a.textContent = fmtTime(t);
    const b = document.querySelector('#t-dur'); if (b) b.textContent = d ? fmtTime(d) : '–:––';
  },
  updatePlayer() {
    const t = Player.cur; $('#mini').hidden = !t; if (!t) return;
    $('#mini-title').textContent = prettyName(t.n);
    if (miniDrag == null) $('#mini-sub').textContent = t.d.split('/').slice(-3, -1).join(' / ');
    $('#mini-play').textContent = Player.paused ? '▶' : '⏸';
    if (sheetKind === 'player') renderPlayerSheet();
  },
};

function trackRow(t, extra = '') {
  return `<div class="row" data-id="${esc(t.id)}"><span class="kind"${Saved.kept(t) ? ' title="Saved offline">✓' : '>♪'}</span><div class="main" data-act="play">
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
  const b = $('#signin'); if (b) b.onclick = () => {
    b.disabled = true; b.textContent = 'Signing in…';
    Auth.start().catch((e) => { console.error(e); render(); alertMsg('Could not start sign-in: ' + e.message); });
  };
}
// Coming back from Dropbox with the Back button can restore this page with the button still disabled.
window.addEventListener('pageshow', (e) => { if (e.persisted && !Auth.signedIn) render(); });
function renderSigningIn() {
  $('#title').textContent = 'Bait Box';
  view.innerHTML = '<div class="pad note" role="status">Signing in…</div>';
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
  let h = `<div class="actions"><button class="btn primary" data-act="play-folder">▶ Play</button><button class="btn" data-act="shuffle-folder">Shuffle</button><button class="btn" data-act="add-folder">+ Playlist</button>${downloadButton(node.count, folderKept(node))}<span class="note" style="align-self:center">${node.count.toLocaleString()} song${node.count === 1 ? "" : "s"}</span></div>`;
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
  view.innerHTML = `<div class="actions"><button class="btn primary" data-act="play-list">▶ Play</button><button class="btn" data-act="shuffle-list">Shuffle</button><button class="btn" data-act="edit-list">Edit</button>${downloadButton(p.items.length > missing, p.items.every((i) => !Lib.tracks.has(i) || Saved.kept(Lib.tracks.get(i))))}</div>`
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
    <div class="section" style="padding-left:0">Save data</div>
    <p class="note">For cellular. Downloads the next song near the end of the current one instead of right away, so songs you skip don't use data. If the signal drops near the end of a song, the next one may start late.</p>
    <div class="actions" style="padding-left:0"><button class="btn ${Net.saver ? 'primary' : ''}" data-act="toggle-saver">${Net.saver ? 'On' : 'Off'}</button></div>
    <div class="section" style="padding-left:0">Songs on this device</div>
    ${Saved.ok ? `<p class="note">${savedText()} Downloaded songs stay until you remove them. Recently played songs are kept up to the limit below, then the oldest are dropped. iOS can clear both if the device runs low on space.</p>
    <label class="note" for="saved-max">Keep recently played songs, up to</label>
    <select id="saved-max">${SAVED_SIZES.map(([n, l]) => `<option value="${n}"${n === Saved.max ? ' selected' : ''}>${l}</option>`).join('')}</select>
    <div class="actions" style="padding-left:0"><button class="btn danger" data-act="clear-saved">Remove all from this device</button></div>`
      : '<p class="note">Not available in this browser.</p>'}
    <div class="section" style="padding-left:0">Gapless playback (beta)</div>
    ${Gapless.supported() ? `<p class="note">Plays consecutive tracks with no gap between them. WAV, AIFF and FLAC join sample-exactly, for bounces meant to run into each other; each is downloaded whole before it plays, so use Wi-Fi. MP3s join with a short gap on iPhone. AirPlay is off for MP3s while it's in use. Applies from the next track you start.</p>
    <div class="actions" style="padding-left:0"><button class="btn ${Gapless.on ? 'primary' : ''}" data-act="toggle-gapless">${Gapless.on ? 'On' : 'Off'}</button>${Gapless.on ? '<button class="btn" data-act="check-gapless">Check join</button>' : ''}</div>
    ${Gapless.on && Gapless.check ? `<p class="note">Last join check: ${esc(gaplessCheckText(Gapless.check).split('\n')[0])}${Gapless.check.version !== APP_VERSION ? ' That was on an older version; tap Check join again.' : ''} Details in Diagnostics.</p>` : ''}`
      : '<p class="note">Not available in this browser.</p>'}
    <div class="section" style="padding-left:0">Diagnostics</div>
    <p class="note">App version, gapless state and join check, and what this browser can play. Copy it to share.</p>
    <pre id="diag">${esc(diagnostics())}</pre>
    <div class="actions" style="padding-left:0"><button class="btn primary" data-act="copy-diag">Copy diagnostics</button></div>
    <div class="section" style="padding-left:0">About</div>
    <p class="note">Bait Box ${esc(APP_VERSION)}. Playlists sync to <code>${esc(CFG.stateFile)}</code> in your Dropbox. Songs are streamed from Dropbox; the next song is downloaded ahead of time for a quick switch.</p>
  </div>`;
}

function savedText() {
  const u = Saved.usage();
  return `${u.keepN} downloaded (${fmtSize(u.keepS)}), ${u.n - u.keepN} recently played (${fmtSize(u.s - u.keepS)}).`;
}

// Everything worth pasting back when testing on a device: version, gapless state and last join check, support report.
function diagnostics() {
  const standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  const when = (t) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const c = Gapless.check;
  const lines = [`Bait Box ${APP_VERSION}, report ${when(Date.now())}, ${standalone ? 'home-screen app' : 'browser tab'}`, '',
    `Gapless: ${!Gapless.supported() ? 'not available' : Gapless.on ? `on, method ${Gapless.method}, decoder delay ${Gapless.decoderDelay}` : 'off'}`];
  if (c) {
    const [head, ...rest] = gaplessCheckText(c).split('\n');
    lines.push(`Join check, ${when(c.at)}: ${head}`,
      c.version === APP_VERSION ? '  (ran on this version)' : `  (ran on ${c.version || 'an earlier version'}, not this one: run Check join again)`,
      ...rest.map((l) => '  ' + l));
  } else lines.push('Join check: not run yet');
  if (Gapless.lastError) lines.push(`Player's last gapless error: ${Gapless.lastError}`);
  const sc = Seamless.ctx;
  lines.push(`Lossless gapless (WAV/AIFF/FLAC): ${!Gapless.on ? 'off' : sc ? `Web Audio ${sc.sampleRate} Hz, ${sc.state}` : 'Web Audio, not started yet'}${navigator.audioSession ? `, audio session ${navigator.audioSession.type}` : ''}`);
  if (Seamless.lastError) lines.push(`  last error: ${Seamless.lastError}`);
  lines.push(`Save data: ${Net.saver ? 'on' : 'off'}${Net.rate ? `, last downloads ${(Net.rate / 1e6).toFixed(1)} MB/s` : ''}`);
  lines.push(`Songs on this device: ${Saved.ok ? `${savedText()} Limit ${fmtSize(Saved.max)}` : 'not available'}`);
  if (Saved.lastError) lines.push(`  last error: ${Saved.lastError}`);
  lines.push('', playbackSupport());
  return lines.join('\n');
}

// Which formats <audio> and Media Source Extensions accept here, and which file types the library holds.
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

function gaplessCheckText(c) {
  // First line is the headline, shown on its own in the Gapless section.
  const out = [c.error ? `failed (${c.error}).`
    : c.method && c.clean !== false ? `seamless using ${c.method}, decoder delay ${c.delay}.`
    : c.method ? `nothing seamless; using ${c.method} (gap about ${c.gapMs} ms, no click).`
    : 'no method played cleanly; using the default.'];
  if (c.results) out.push('Measured at the join (about 600 ms into each recording):', ...c.results.map((r) => `  ${(r.method + (r.method === 'none' ? '' : ' ' + r.delay)).padEnd(12)} ${r.note ? r.note : `silence ${r.silenceMs} ms @${r.silenceAt}, click ${r.clickRatio}× @${r.clickAt}`}`));
  if (c.probes && c.probes.length) out.push('Buffered after each file, per append method:', ...c.probes.map((p) => `  ${p.name.padEnd(21)} ${p.error || `[${p.mode}] ${p.steps.join(' | ')}`}`));
  if (c.engineError) out.push(`Player's gapless error at check time: ${c.engineError}`);
  return out.join('\n');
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
      <button class="icon big" data-act="toggle" aria-label="${Player.paused ? 'Play' : 'Pause'}">${Player.paused ? '▶' : '⏸'}</button><button class="icon" data-act="next" aria-label="Next">⏭</button><button class="icon skip" data-act="fwd30" aria-label="Forward 30 seconds">+30</button></div>
    <div class="controls sub"><button class="toggle ${Player.shuffle ? 'on' : ''}" data-act="toggle-shuffle">Shuffle</button><span class="note">${Player.pos + 1} of ${Player.order.length}${Seamless.active ? ' · gapless (lossless)' : Gapless.active ? ' · gapless' : ''}</span><button class="toggle" data-act="track-menu" data-id="${esc(t.id)}" aria-label="More">⋯</button></div></div>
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
    ${Saved.ok && !Saved.job ? `<div class="row" data-act="${Saved.kept(t) ? 'remove-offline' : 'download'}" data-id="${esc(id)}"><div class="main">${Saved.kept(t) ? 'Remove offline copy' : 'Download for offline'}</div><div class="sub">${fmtSize(t.s)}</div></div>` : ''}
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
  if (Gapless.on) Seamless.unlock();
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
    case 'download': case 'remove-offline': {
      const ids = id ? [id] : tab === 'playlists' ? Lists.get(listView).items : Lib.deep(Lib.node(browsePath)).map((t) => t.id);
      if (id) closeSheet();
      if (act === 'remove-offline') { if (id || confirm(`Remove the offline copies of ${new Set(ids).size} songs? They stay in Dropbox.`)) { await Saved.remove(ids); render(); } return; }
      const need = [...new Set(ids)].map((i) => Lib.tracks.get(i)).filter((t) => t && !Saved.has(t));
      if (!id && need.length && !confirm(`Download ${need.length} song${need.length === 1 ? '' : 's'} (${fmtSize(need.reduce((n, t) => n + t.s, 0))}) to this device?`)) return;
      return Saved.download(ids);
    }
    case 'stop-download': if (Saved.job) Saved.job.ctl.abort(); return;
    case 'clear-saved': if (confirm('Remove every downloaded and recently played song from this device? They stay in Dropbox.')) { if (Saved.job) Saved.job.ctl.abort(); await Saved.remove([...Saved.index.keys()]); render(); } return;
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
      Gapless.reorder(); Seamless.reorder(); Player.dropPre(); Player.prefetch(); Player.saveState(); closeSheet(); setStatus('Playing next'); setTimeout(() => setStatus(''), 2000); return;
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
    case 'toggle-saver': Net.saver = !Net.saver; await DB.set('saveData', Net.saver); if (!Net.saver && Player.pre == null && !Player.paused && !Gapless.active && !Seamless.active) Player.prefetch(); return render();
    case 'toggle-gapless': { // switching on also checks the join
      Gapless.on = !Gapless.on; const prep = Gapless.on ? prepareJoinCheck() : null;
      await DB.set('gapless', Gapless.on); render(); return prep && runJoinCheck(prep);
    }
    case 'check-gapless': return runJoinCheck(prepareJoinCheck());
    case 'copy-diag': {
      const txt = $('#diag').textContent;
      try { await navigator.clipboard.writeText(txt); setStatus('Copied'); }
      catch (err) { getSelection().selectAllChildren($('#diag')); setStatus('Selected; copy it'); }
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

document.addEventListener('change', async (e) => {
  if (e.target.id !== 'saved-max') return;
  Saved.max = +e.target.value; await DB.set('savedMax', Saved.max); await Saved.evict(); render();
});

// ---- scrubbing on the mini player's progress bar: drag or tap, seeks on release
(function miniScrub() {
  const bar = $('#mini-progress');
  const at = (e) => { const b = bar.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - b.left) / b.width)) * Player.duration; };
  const show = (t) => { miniDrag = t; bar.firstElementChild.style.width = (t / Player.duration) * 100 + '%'; $('#mini-sub').textContent = `${fmtTime(t)} / ${fmtTime(Player.duration)}`; };
  const end = () => { miniDrag = null; bar.classList.remove('drag-on'); UI.updatePlayer(); UI.progress(); };
  bar.addEventListener('pointerdown', (e) => { if (!Player.duration || !e.isPrimary || e.button) return; bar.setPointerCapture(e.pointerId); bar.classList.add('drag-on'); show(at(e)); });
  bar.addEventListener('pointermove', (e) => { if (miniDrag != null) show(at(e)); });
  bar.addEventListener('pointerup', () => { if (miniDrag == null) return; const t = miniDrag; end(); Player.seek(t); });
  bar.addEventListener('pointercancel', () => { if (miniDrag != null) end(); });
})();

// ---- keyboard (Mac): space plays/pauses, arrows skip, shift+arrows change track
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || !Player.cur || e.target.closest('textarea, select, input:not([type=range])')) return;
  const f = { ' ': () => !e.repeat && Player.toggle(),
    ArrowLeft: () => (e.shiftKey ? Player.prev() : Player.skipBy(-15)),
    ArrowRight: () => (e.shiftKey ? Player.next() : Player.skipBy(30)) }[e.key];
  if (!f) return;
  e.preventDefault(); if (Gapless.on) Seamless.unlock(); f(); // space on a focused button must not click it too
});
document.addEventListener('keyup', (e) => { if (e.key === ' ' && Player.cur && e.target.closest('button')) e.preventDefault(); });

// ---------------------------------------------------------------- boot
(async function boot() {
  const ex = await DB.get('exclude'); if (ex) CFG.exclude = ex;
  Net.saver = !!(await DB.get('saveData'));
  Gapless.on = !!(await DB.get('gapless'));
  Gapless.check = (await DB.get('gaplessCheck')) || null; Gapless.applyCheck();
  await Auth.init();
  if (new URLSearchParams(location.search).get('code')) renderSigningIn();
  await Auth.finishIfReturning();
  await Lists.load();
  await Lib.load();
  await Saved.load();
  await Player.restore();
  if (Auth.signedIn) {
    const sync = Lib.sync(); // sets Lib.scanning, so a first launch shows the scanning message right away
    render();
    Lists.pull().then(() => { if (tab === 'playlists') render(); });
    await sync;
  }
  render();
  // Check Dropbox for moved/new files whenever the app comes back to the foreground, and every 10 minutes.
  // Going to the background is the last reliable moment before iOS may kill the app: save the position then.
  document.addEventListener('visibilitychange', () => { if (document.hidden) Player.saveState(); else { Lib.sync(); Lists.pull(); } });
  window.addEventListener('pagehide', () => Player.saveState());
  setInterval(() => { if (!document.hidden) Lib.sync(); }, 10 * 60 * 1000);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();

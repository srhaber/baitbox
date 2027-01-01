# Bait Box

Personal music player for audio files anywhere in Dropbox. Static PWA on GitHub Pages
(https://srhaber.github.io/baitbox/), built mainly for iPhone Safari as a home-screen app, also used on the Mac.

**Pushing to `main` deploys the site.** There is no staging, so treat every push to `main` as a release.

**Bump `APP_VERSION`** (top of `app.js`, `YYYY.MM.DD-n`) in every commit that changes the app. It heads the
Settings → Diagnostics report, which is how results from the phone come back, so a stale version means a stale page.

## Shape

No build step, no dependencies, no server, no secrets. Everything is plain files at the repo root:

```
index.html     shell: header, #view, mini player, tab bar, #sheet, <audio>
app.js         all logic (sections below)
style.css      dark theme, iOS safe-area insets
sw.js          network-first app-shell cache; never touches Dropbox or audio requests
manifest.json  PWA manifest
icon-*.png
```

`app.js` sections, in order:

| Object | Role |
|---|---|
| `CFG` | App key (public with PKCE), playlist state file path, folder-exclude list |
| `DB` | IndexedDB `baitbox`: stores `tracks` (by Dropbox file id) and `kv` (token, cursor, playlists, history, player state) |
| `Auth` | Dropbox OAuth PKCE, offline refresh token; the PKCE verifier lives in localStorage too because iOS home-screen apps can lose sessionStorage |
| `Dbx` | `rpc`, `download`, `upload`, `link` (temporary links, valid ~4h) |
| `Lib` | Recursive `list_folder` scan plus cursor-based incremental sync; builds the folder tree |
| `Lists` | Playlists of Dropbox file ids, synced to `/Music/.baitbox/playlists.json`; per-playlist three-way merge against the last synced copy (`base`), tombstones for deletes |
| `Saved` | Songs stored on the device (Cache API `baitbox-audio`, index in `kv`): offline downloads and a size-capped recently played cache |
| `Net` | "Save data" setting: measured download speed and how early to fetch the next track (`Player.nextDue`) |
| `Player` | Queue/order/shuffle, prefetches the next track as a blob, Media Session lock-screen controls, resume state |
| `Mp3` | MP3 frame/ID3/Xing/LAME parsing: audio start, duration, encoder delay/padding, seek table |
| `Seamless` | Sample-exact gapless for WAV/AIFF/FLAC through Web Audio: decode whole tracks, schedule each at the previous one's end |
| `Gapless` | MSE stream for back-to-back MP3s (beta setting); `checkGaplessJoin` measures the decoder delay per device |
| `UI` / `render*` | Tab views, sheets, one delegated click handler keyed on `data-act` |

## Things that bite

- **Dropbox scopes:** the app is scoped Full Dropbox with `files.metadata.read`, `files.content.read`,
  `files.content.write`. Adding an endpoint that needs another scope requires changing the Dropbox app
  and having the user sign in again.
- **`Dropbox-API-Arg` must be ASCII.** Use `apiArg()`, not `JSON.stringify`, for content endpoints. Many paths have non-ASCII names.
- **Moves arrive as delete(old path) + file(same id, new path)** in `Lib.apply`. Keep using file ids, never paths, as identity.
- **Exclude list** (`CFG.exclude`) skips Logic/Pro Tools stem folders; a user's edits persist in IndexedDB and override the defaults.
- **iOS Safari is the target.** Locked-screen playback depends on `<audio>` plus Media Session; Web Audio can be suspended in the background. Check any playback change against that.
- **Prefetch memory:** `PREFETCH_MAX` holds whole tracks in memory as blobs. Large FLAC sets on iPhone risk the page being killed.
- **Three playback paths:** plain `<audio>`, `Gapless` (MSE, `audio.currentTime` is the position on the whole
  stream) and `Seamless` (Web Audio, `<audio>` is idle). Use `Player.time` / `duration` / `seek` / `paused` /
  `pause()` for the current track, never `audio.*` directly.
- **Service worker** is network-first, so deploys show up on the next launch; the `CACHE` name only matters for clearing old entries.
  It deletes every cache not listed in `KEEP`, so a new cache name must be added there.
- **Saved songs come first:** every playback path asks `Saved.blob(id)` before making a Dropbox link. Keep that in any new path, or offline play breaks.

## Testing

No test suite. Serve the folder statically (e.g. `python3 -m http.server`) and open it in a browser. Sign-in redirects to
`location.origin + location.pathname`, which must be registered as a redirect URI in the Dropbox app, so localhost
sign-in only works if that URI has been added there. Check UI changes in a narrow, phone-sized viewport.
For playback without signing in, put fake tracks in `DB`/`Lib` and override `Player.link` to point at local files served
with HTTP Range support (Python's `http.server` has none, so seeking and `Gapless` fetches fail against it).

## Testing on the phone

Device-only behavior (iOS Safari, lock screen) is checked by the user. Ask them to reload, then tap
**Copy diagnostics** in Settings and paste it: version, gapless method and join-check results, MSE/codec support and
library formats. Check the version line first.

## Planned work

`TODO.md` is the running list (gapless playback, transport controls, resume). Update it as items ship.

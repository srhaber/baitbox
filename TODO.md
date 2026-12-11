# To do

Ideas and planned work for Bait Box. Move an item to "Done" with its commit when it ships.

## Planned

### Gapless playback
Live recordings are often split into tracks at segues; today there is an audible gap between tracks because the
next track is only started from the `<audio>` `ended` event (`Player.next`).
- Likely route: Media Source Extensions (`ManagedMediaSource` on iOS 17.1+), appending the next track's data to the
  same buffer before the current one ends.
- Must keep working with the iPhone screen locked; Web Audio can be suspended in the background, so treat it as a
  fallback at most.
- Mixed formats (e.g. MP3 then FLAC) and encoder padding (MP3/AAC priming samples) affect whether the join is truly seamless.

### Transport controls
Full player has −15 / prev / play-pause / next / +30 and a large seek slider that seeks on release. Remaining:
- [ ] Decide whether the lock screen shows ±seek or previous/next. `setActionHandler('seekbackward'|'seekforward', null)`
      currently forces previous/next; iOS shows one pair or the other, not both.
- [ ] Optional: scrub or tap-to-seek on the mini player's progress bar.
- [ ] Optional: keyboard shortcuts on the Mac (space, arrows).

### Resume where I left off
Queue, track and position are saved every 5s, on pause, on seek and when the app goes to the background, and
restored on launch with the saved position and duration shown before playing. Remaining:
- [ ] Verify on iPhone (home-screen app, killed from the app switcher, reopened later), including after the
      temporary link has expired.

### Streaming and buffering on cellular
Today the current track streams (the `<audio>` element fetches byte ranges as it plays), but `Player.prefetch`
downloads the *whole* next track (up to `PREFETCH_MAX`, 120 MB) as soon as the current one starts. On cellular that
spends data on tracks that get skipped, competes with the current stream, and can hold two large tracks in memory.
- [ ] Fetch ahead in chunks (HTTP Range requests on the temporary link) and only keep a bounded amount buffered:
      enough of the current track to survive a weak signal, plus the opening of the next track for a clean switch.
- [ ] Fold this into the gapless design: with MSE the app controls exactly what is appended and when, and
      `ManagedMediaSource` tells the page when the system wants it to buffer or stop (`startstreaming` / `endstreaming`).
- [ ] Safari has no Network Information API, so the app can't tell cellular from Wi-Fi. Options: measure throughput
      and adapt, and/or a "Save data" setting.
- [ ] Check which formats iOS MSE accepts; raw `.flac`/`.wav` files may need a different path than MP3/AAC.

### Caching audio on the device
Nothing is cached between plays today: every play fetches from Dropbox again, and nothing plays without a connection.
- [ ] Keep recently played and queued tracks in local storage (Cache API or OPFS) with a size cap and least-recently-used eviction.
- [ ] "Download for offline" on a folder or playlist, ideally done on Wi-Fi so it plays on cellular or with no signal.
- [ ] Key the cache by Dropbox file id + `rev`/`content_hash`, so moved files stay cached and edited files are refetched.
- [ ] iOS can evict web storage for home-screen apps under pressure; request `navigator.storage.persist()` and show cache size in Settings.
- [ ] Cached tracks should feed the same playback path as streamed ones (and the gapless/MSE buffer), not a separate player.

## Smaller

- [ ] `CFG` comment mentions a `config.js` that does not exist.
- [ ] Playlists merge last-write-wins per playlist, so simultaneous edits on two devices drop one side.

## Done

- −15 / +30 buttons, larger seek slider, save position when the app is backgrounded, show the restored position
  before playing; fixed saving time 0 for a restored-but-not-yet-played track.

# To do

Ideas and planned work for Bait Box. Move an item to "Done" with its commit when it ships.

## Planned

### Gapless playback
Live recordings are often split into tracks at segues; today there is an audible gap between tracks because the
next track is only started from the `<audio>` `ended` event (`Player.next`).

**Design (proposed).** Keep one `<audio>` element so lock-screen playback and Media Session keep working, but feed
it from a Media Source (`ManagedMediaSource` on iOS 17.1+, `MediaSource` on the Mac) instead of a URL:
- Fetch each track in Range chunks from its temporary link and append to a single `SourceBuffer`; set
  `timestampOffset` to the end of the previous track so the next one continues on the same timeline.
- Trim encoder padding with `appendWindowStart`/`appendWindowEnd`: MP3 delay/padding from the LAME/Xing header,
  AAC from `iTunSMPB` or the MP4 edit list. Without this, MP3/AAC joins click or leave a few ms of silence.
- Formats MSE won't take directly get rewrapped in the browser: raw FLAC → fragmented MP4 (`fLaC` sample entry, same
  audio frames, no decoding). WAV/AIFF are rare enough to keep on today's non-gapless path.
- Track changes become time markers on one stream: the UI, Media Session metadata, history and resume follow the
  playhead crossing a boundary rather than the `ended` event.
- Gapless only where it matters: the next track in queue order (not after skips or in shuffle) and the same format
  family; anything else falls back to today's path.
- This also gives chunked buffering (see the cellular item): only a bounded amount ahead is fetched.
- Web Audio is not the route: decoding whole tracks costs hundreds of MB for a 20-minute jam, and iOS can suspend it
  with the screen locked.

**Steps.**
- [x] Settings → Playback support: reports what `<audio>` and MSE accept on this device, plus library formats.
- [ ] Run it on the iPhone (home-screen app) and the Mac; record results here.
- [ ] Prototype: two consecutive tracks of the main library format joined through MSE, checked by ear on the
      iPhone with the screen locked.
- [ ] Build it into `Player` with the fallback path; then FLAC rewrapping if the library needs it.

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

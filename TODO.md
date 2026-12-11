# To do

Ideas and planned work for Bait Box. Move an item to "Done" with its commit when it ships.

## Planned

### Gapless playback
Live recordings are often split into tracks at segues. Without gapless playback there is an audible gap because the
next track only starts from the `<audio>` `ended` event (`Player.next`).

**How it works (`Gapless` in app.js, MP3 only, beta switch in Settings).** One `<audio>` element is fed from a Media
Source (`ManagedMediaSource` on iOS, `MediaSource` elsewhere), so lock-screen playback and Media Session still work:
- Each track is fetched in Range chunks and appended to one `SourceBuffer` in `sequence` mode; `timestampOffset`
  places it right after the previous one, and only ~60 s ahead is fetched.
- The Xing/Info frame is never appended; LAME encoder delay/padding are trimmed with the append window.
- Track changes follow the playhead crossing a boundary (`Gapless.onTime`), not the `ended` event.
- Only the next track in queue order joins the stream, and only if it's also an MP3; otherwise the stream ends and
  `Player.next` continues on the plain path. Any failure before playback falls back to the plain path too.
- Browsers differ, so a **join check** runs on each device when gapless is switched on: two halves of
  `test/join-*.mp3` are joined in a separate `<audio>` element per method, recorded through Web Audio, and scored for
  silence and clicks. The best click-free result sets `Gapless.method` (`window`, `overlap` or `none`) and the
  decoder delay. Chrome: `window` with delay 0 is seamless; `overlap` clicks (~11 ms hole); `none` leaves ~31–38 ms.
- **iOS Safari drops all MP3 data that crosses an append window** (buffered stays empty), so `window` can't work
  there; without a window it buffers fine. Until the check finds something better, Safari uses `none`.

**Device support** (Playback support report). iOS Safari 27: MSE accepts MP3, AAC (MP4 and ADTS), ALAC in MP4 and
Opus in WebM; not FLAC (raw or in MP4), WAV, AIFF or PCM. Plain `.m4a` files are not fragmented MP4, so MSE won't
take them as they are.

**Steps.**
- [x] Settings → Playback support report.
- [x] MP3 gapless engine with fallback, join check, Settings switch. Verified in Chrome: CBR, VBR and ID3-tagged
      files join with no silence or click; fallback to a WAV, resume mid-track, far seek and "Play next" work.
- [ ] On the iPhone: run the join check and read which method wins (overlap clean? start/end/frame-aligned window
      probes non-empty?), then listen across real segues with the screen locked, including lock-screen controls and
      track titles changing at the join.
- [ ] If nothing is seamless on Safari: options are trimming whole MP3 frames at frame-aligned windows (if Safari
      accepts those) plus overlap for the remainder, or decoding just the join with WebCodecs `AudioDecoder`.
- [ ] `.m4a` (AAC/ALAC): remux to fragmented MP4 in the browser (moov → init segment, samples → fragments) and trim
      priming via the edit list / `iTunSMPB`.
- [ ] AirPlay: `ManagedMediaSource` requires `disableRemotePlayback` unless an alternate plain-URL `<source>` is
      given; add that so AirPlay works while gapless is on.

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
- [x] Gapless (MP3) already streams this way: Range chunks, ~60 s ahead, and it follows `ManagedMediaSource`'s
      `streaming` flag. Extend the same approach to the plain path.
- [ ] Safari has no Network Information API, so the app can't tell cellular from Wi-Fi. Options: measure throughput
      and adapt, and/or a "Save data" setting.

### Caching audio on the device
Nothing is cached between plays today: every play fetches from Dropbox again, and nothing plays without a connection.
- [ ] Keep recently played and queued tracks in local storage (Cache API or OPFS) with a size cap and least-recently-used eviction.
- [ ] "Download for offline" on a folder or playlist, ideally done on Wi-Fi so it plays on cellular or with no signal.
- [ ] Key the cache by Dropbox file id + `rev`/`content_hash`, so moved files stay cached and edited files are refetched.
- [ ] iOS can evict web storage for home-screen apps under pressure; request `navigator.storage.persist()` and show cache size in Settings.
- [ ] Cached tracks should feed the same playback path as streamed ones (and the gapless/MSE buffer), not a separate player.

## Smaller

- [ ] Sign-in feedback: after tapping "Sign in with Dropbox" the button disappears and nothing shows that anything is
      happening until the scan starts. Show "Signing in…" on tap and while the token is exchanged on return, then go
      straight to the scanning message.
- [ ] `CFG` comment mentions a `config.js` that does not exist.
- [ ] Playlists merge last-write-wins per playlist, so simultaneous edits on two devices drop one side.

## Done

- −15 / +30 buttons, larger seek slider, save position when the app is backgrounded, show the restored position
  before playing; fixed saving time 0 for a restored-but-not-yet-played track.

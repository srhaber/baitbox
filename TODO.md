# To do

Ideas and planned work for Bait Box. Move an item to "Done" with its commit when it ships.

## Planned

### Gapless playback
Two uses: live recordings split into tracks at segues (MP3, a short gap is acceptable), and checking an album
sequence of mix bounces where songs run into each other (WAV/AIFF/FLAC, must be sample-exact). Without gapless
playback the next track only starts from the `<audio>` `ended` event (`Player.next`), which leaves an audible gap.

**Lossless (`Seamless` in app.js, WAV/AIFF/FLAC, same Settings switch).** These formats have no encoder delay or
padding, so a join is exact if the next track starts on the sample where the previous one ends. Safari's MSE takes
none of them, so they play through Web Audio: each track is downloaded whole and decoded (`decodeAudioData`), and the
next is scheduled with `AudioBufferSourceNode.start(t0 + duration)`. Only the current and next decoded tracks are
kept. Verified in Chrome: three WAVs cut mid-cycle from one tone join with no missing samples and no click; pause,
seek, next/prev, a slow next download (starts late rather than failing) and handing over to an MP3 work.
- [ ] On the iPhone: a playlist of bounces with the screen on; then with the screen locked (Web Audio may be
      suspended in the background even with `navigator.audioSession.type = 'playback'`; lock-screen controls may not
      show since no `<audio>` element is playing).
- [ ] If locked-screen playback matters: route the Web Audio output into the `<audio>` element
      (`MediaStreamAudioDestinationNode` → `audio.srcObject`), or convert to ALAC `.m4a` and stream it through MSE,
      which iOS accepts (needs the fragmented-MP4 remux below).
- [ ] Memory: decoded audio is 32-bit float, about 100 MB for a 5-minute stereo track. Very long files on an iPhone
      could get the page killed; split or stream them if that happens.
- [ ] Space-saving format: FLAC is lossless and decodes in Safari and Chrome. `afconvert -f flac -d flac in.wav`
      converts a bounce on the Mac. AAC `.m4a` would need its priming trimmed.

**MP3 (`Gapless` in app.js, beta).** Lower priority: a short gap is fine for live sets.

**How the MP3 path works.** One `<audio>` element is fed from a Media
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
- **iOS Safari keeps only whole MP3 frames at append-window edges.** A start window mid-frame leaves the buffer
  empty; one on a frame boundary works; an end window cuts back to the last whole frame. Safari uses `none` (a gap of
  ~30 ms). Web Audio can't record an MSE `<audio>` element on iOS, so the join check can't measure joins there.

**Device support** (Playback support report). iOS Safari 27: MSE accepts MP3, AAC (MP4 and ADTS), ALAC in MP4 and
Opus in WebM; not FLAC (raw or in MP4), WAV, AIFF or PCM. Plain `.m4a` files are not fragmented MP4, so MSE won't
take them as they are.

**Steps.**
- [x] Settings → Playback support report.
- [x] MP3 gapless engine with fallback, join check, Settings switch. Verified in Chrome: CBR, VBR and ID3-tagged
      files join with no silence or click; fallback to a WAV, resume mid-track, far seek and "Play next" work.
- [x] On the iPhone: join check run (results above).
- [ ] Optional, to shrink the Safari gap to ~1 ms: cut at frame-aligned windows (dropping the first frame loses 47
      samples of audio past LAME's 1,105-sample delay) and place the next track at the previous one's exact end. Needs
      a listening test in Settings, since the phone can't record the join.
- [ ] Listen across real segues with the screen locked, including lock-screen controls and titles changing.
- [ ] `.m4a` (AAC/ALAC): remux to fragmented MP4 in the browser (moov → init segment, samples → fragments) and trim
      priming via the edit list / `iTunSMPB`.
- [ ] AirPlay: `ManagedMediaSource` requires `disableRemotePlayback` unless an alternate plain-URL `<source>` is
      given; add that so AirPlay works while gapless is on.

### Transport controls
Full player has −15 / prev / play-pause / next / +30 and a large seek slider that seeks on release. Remaining:
- [ ] Decide whether the lock screen shows ±seek or previous/next. `setActionHandler('seekbackward'|'seekforward', null)`
      currently forces previous/next; iOS shows one pair or the other, not both.

### Resume where I left off
Queue, track and position are saved every 5s, on pause, on seek and when the app goes to the background, and
restored on launch with the saved position and duration shown before playing. Remaining:
- [ ] Verify on iPhone (home-screen app, killed from the app switcher, reopened later), including after the
      temporary link has expired.

### Streaming and buffering on cellular
The current track streams (the `<audio>` element fetches byte ranges as it plays), but the *whole* next track (up to
`PREFETCH_MAX`, 120 MB, on the plain path; any size on the lossless path) downloads as soon as the current one starts.
Settings → Save data (`Net` in app.js, off by default) delays that until near the end of the current track, by a margin
based on the size and the measured download speed.
- [ ] On the iPhone with Save data on: the next track is ready in time with the screen locked, on Wi-Fi and cellular.
- [ ] Fetch ahead in chunks (HTTP Range requests on the temporary link) and only keep a bounded amount buffered:
      enough of the current track to survive a weak signal, plus the opening of the next track for a clean switch.
- [x] Gapless (MP3) already streams this way: Range chunks, ~60 s ahead, and it follows `ManagedMediaSource`'s
      `streaming` flag. Extend the same approach to the plain path.
- [x] Safari has no Network Information API, so the app can't tell cellular from Wi-Fi: "Save data" setting, with the
      margin adapted to measured throughput.

### Songs saved on the device (`Saved` in app.js)
Shipped: see Done. Remaining:
- [ ] On the iPhone: download a folder, switch to airplane mode, close and reopen the app, and play it, screen on and locked.
- [ ] A streamed song on the plain `<audio>` path (the first one started, with gapless off or an `.m4a`) is not saved,
      because the page never sees its bytes. Prefetched, gapless and downloaded songs are.

## Done

- −15 / +30 buttons, larger seek slider, save position when the app is backgrounded, show the restored position
  before playing; fixed saving time 0 for a restored-but-not-yet-played track.
- Songs saved on the device: "Download" on folders, playlists and songs for offline play, plus recently played songs up
  to a limit set in Settings (least recently used dropped first). Keyed by file id and `content_hash`. All three
  playback paths read from it.
- Playlist edits made on two devices at once are merged (three-way, against the last synced copy). A failed read no
  longer leads to overwriting the other device's edits, and edits made offline are sent at the next sync.
- Mini player: drag or tap the progress bar to seek. Keyboard: space, ←/→ (−15/+30), shift+←/→ (previous/next).
- Sign-in shows "Signing in…" on tap and on return, then goes straight to the scanning message.
- Removed the reference to a `config.js` that never existed.

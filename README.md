# Bait Box

A small web app (PWA) that plays music stored anywhere in Dropbox. No server and no secrets:
it signs in with Dropbox OAuth (PKCE) and streams with Dropbox temporary links.

- Scans all of Dropbox for audio once, then follows changes with the Dropbox cursor, so moved files are picked up.
- Browse by Dropbox folders, search, playlists (in order or shuffled), recently played, resume position.
- Download folders, playlists or songs to play them offline.
- Downloads the next song ahead of time for a near-instant switch. Lock-screen controls via the Media Session API.
- Playlists sync to `/Music/.baitbox/playlists.json` and reference Dropbox file IDs, so they survive moves.

## Setup
1. Create a Dropbox app (Scoped access, Full Dropbox) with permissions `files.metadata.read`,
   `files.content.read`, `files.content.write`, and add the redirect URI of this site
   (e.g. `https://<user>.github.io/baitbox/`).
2. Put the App key in `app.js` (`appKey`) or paste it into Settings on first launch.
3. Open the site in Safari on iPhone, Share → Add to Home Screen.

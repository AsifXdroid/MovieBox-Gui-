# Media player

Two players, picked in Settings → **Media Player**:

- **Built-in player** — Android (`builtin`) and desktop (`embedded`).
  - Android launches the system built-in player via the backend.
  - Desktop opens an in-app fullscreen overlay (`src/components/VideoPlayer.tsx`):
    HLS (`.m3u8`) through [hls.js](https://github.com/video-dev/hls.js) (MSE),
    everything else natively (`<video>`). Transmuxed streams play from
    `transmux_url` and are labelled honestly in the quality menu:
    **"Auto (≤720p, transcoded)"** — the quality shown is the quality you get.
- **MPV (external fallback)** — desktop only. Used when the embedded player
  can't prepare a stream, or when picked explicitly in Settings.

## Removed

MX Player, VLC, IINA and the "Ask" chooser are gone from the UI and from
`formatPlayerName`. A stored legacy value (`mx`/`vlc`/`iina`/`chooser`) is
normalised on load to `builtin` (Android) or `embedded` (desktop), and
`detected_players` is filtered to the allowed set
(Android: `['builtin']`; desktop: `['embedded', 'mpv']`).

## Player features (desktop embedded)

- Play/pause, seek bar with buffered display, time, volume + mute.
- Speed cycle (0.5×–2×), brightness slider (video only, CSS filter —
  it never touches the system brightness).
- Captions: on/off, theme cycle (default / yellow / large), size slider.
  Subtitles are fetched from `subtitle_vtt_url`, parsed as WebVTT
  (`parseVtt` in `src/components/CaptionOverlay.tsx`) and drawn as a
  transparent overlay with a black text outline — no black box, no `::cue`.
- Quality: HLS exposes the hls.js levels (Auto + heights); non-HLS lists the
  episode's releases and re-prepares with the chosen one at the current time.
- Resume: if history shows > 60s watched and < 90% done, a
  "Resume from M:SS?" prompt appears before autoplay.
- Progress is saved via `save_watch_progress` every ~10s and on pause/close.
- Auto-next: on ended, if auto-next is on and a next episode exists, a 10s
  countdown runs, then the next episode plays inside the same overlay.
- Any load failure shows an error card with **Retry** / **Close** — never a
  blank screen.

## Android next-episode bridge

The Android player runs outside the app, so while it is playing the frontend
polls `get_player_state` every 2s:

- `next_requested` → play the next episode (same flat season/episode list as
  the Next Ep button), `ended` → stop polling, `position_seconds` → save
  watch progress (at most once per 10s of playback). Polling stops when the
  detail view closes.
- `play_media` also receives the next episode (`next_season` /
  `next_episode`) plus `auto_next`, `caption_theme`, `brightness`, `volume`
  and `quality` from the saved player prefs, so the backend can offer
  next-episode / resume behaviour without the app in the foreground.

Player prefs (`quality`, `captions_enabled`, `caption_theme`, `caption_size`,
`brightness`, `volume`, `speed`, `auto_next`) load on mount via
`get_player_prefs` and save on every change via `save_player_prefs`.

## Dependencies

`hls.js` (`^1.5.13`) was added to `package.json`. The lock file was **not**
refreshed here — run `npm install` on the next build.

## Not verified

- No `tsc` / `npm` / cargo build was run in this batch (per instructions).
- No desktop smoke test of the embedded player and no phone test of the
  Android bridge — `get_player_prefs`, `save_player_prefs` and
  `get_player_state` are new backend commands being added in parallel, so
  the frontend calls are guarded (`.catch(() => {})`) until they exist.

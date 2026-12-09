# Media player

MovieBox GUI splits playback cleanly by platform in **Settings → Media Player**:

- **Desktop (Linux / macOS / Windows)** — external native players:
  - **MPV** (`mpv`, default): receives custom HTTP headers directly, `--force-media-title`, `--volume`, `--speed`, `--sub-visibility=no` (when captions are disabled), `--start=<resume_seconds>`, and the Lua playback tracker (`moviebox_tracker.lua`). On Linux, MPV uses `--vo=gpu --gpu-api=opengl --hwdec=no` to avoid Wayland/hybrid-GPU black frames and Vulkan stalls.
  - **VLC** (`vlc`): receives `--meta-title`, `--gain`, `--rate`, `--no-spu` (when captions are disabled), and `--start-time`. Non-local header-protected streams are routed through `LocalStreamProxy` (`127.0.0.1`) so upstream `Referer`/`User-Agent`/cookies are preserved. MPEG-DASH (`.mpd`) streams automatically route to MPV if available because VLC 3.x cannot play DASH manifests reliably.
  - `get_settings` reports only players actually detected on the machine (`player::detect()`).
- **Android** — built-in Media3 / ExoPlayer (`builtin`, `PlayerActivity.kt` / `PlayerPlugin.kt`):
  - Liquid Glass overlay UI, real quality switching, MX Player-style brightness & volume gestures, double-tap seek, captions toggle & theme styling, and 10s auto-next countdown.

## Playback state & progress tracking

While playback is active in Tauri, the frontend polls `get_player_state` every 2s:

- **Android (`builtin`):** reads live `position_seconds`, `ended`, and edge-consumed `next_requested` / `prev_requested` flags from `PlayerPlugin.getPlayerState`, saving watch progress via `save_watch_progress` every 10s of seek/playback delta.
- **Desktop (`mpv` / `vlc`):** `play_media` monitors the spawned player process in a background thread:
  - For **MPV**, `get_player_state` reads live position from the Lua tracker state file, and on exit reconciles it into `HistoryManager` (setting `next_requested` when MPV reaches EOF with `auto_next` enabled and a next episode available).
  - For **VLC**, on normal exit after ≥15s, elapsed watch time is recorded into `HistoryManager`.
  - When the player closes, the frontend refreshes watch history so Resume and History stay up to date.

## Player preferences

Player preferences (`quality`, `captions_enabled`, `caption_theme`, `caption_size`, `brightness`, `volume`, `speed`, `auto_next`) are persisted in `config.json` via `get_player_prefs` / `save_player_prefs`, configured in Settings, and forwarded to both Desktop players and the Android `PlayerActivity`.

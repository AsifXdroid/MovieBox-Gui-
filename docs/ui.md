# Batch 3 — UI polish (muse branch)

Applies the 10 UI items on top of the v0.2.1 (`com.moviebox.gui`) code and
the Batch 2 built-in player. References: the Iconly "Video App" floating
nav image and https://liquidglassdesign.com/ (liquid glass = refraction +
specular highlights + tint that adapts to what's underneath, reacting per
frame — not static glassmorphism blur + hairline border).

## Navigation (Iconly "Video App")
- Floating liquid-glass pill nav (bottom dock on mobile, top on desktop).
- Active tab is a filled white pill with a dark label; inactive tabs are
  icon-only (label shows only on the active tab).
- The separate round red `+` button is gone. In its place, a round red
  play button resumes the last video watched (MX Player style): it opens
  the newest history entry's detail view, and Play resumes from the saved
  position. Disabled with "Nothing watched yet" when history is empty.

## History
- Every history list (History page, Browse feed, and the embedded lists on
  detail/live/downloads/settings pages) has a per-entry remove button
  (trash icon, stops the row click so it never opens the title).
- History page header has "Clear all" (with a confirm).
- Backend: new Tauri commands `remove_history_item` and `clear_history`
  (`src-tauri/src/lib.rs`, via `HistoryManager::remove` / `clear`), with
  `removeHistoryItem` / `clearHistory` wrappers in `src/api/moviebox.ts`.
- Browse feed folds history in: a "History" filter tab renders the same
  history items (same `historyItems` state, so remove/sync stays in
  sync with the History page).

## Glass / black UI
- Base stays deep black (`#08090A`); surfaces are translucent liquid
  glass (SDF refraction in `src/utils/glassSdf.ts` + `LiquidGlass.tsx`).
- Batch 3 adds a live specular sheen on the nav pill on hover/focus, so
  the surface reacts instead of sitting as a static blur.

## Motion / scroll
- Page transitions eased to 0.28s; smooth scrolling with
  `overscroll-behavior: contain`; `prefers-reduced-motion` disables
  animation/transition durations.

## Search
- The ⌘K chip is hidden on mobile (Android) — it only shows on desktop.
- Home search dropdown and the command palette now show poster
  thumbnails next to each result.
- Command palette gained an empty state ("No results for …") and a
  result-count / keyboard-hint footer, matching the home dropdown.

## Player (Batch 2, verified present — no change in this batch)
- Built-in only (MX/VLC option removed); next-episode button + 10s
  auto-next countdown; quality control; volume + brightness sliders on
  Android and desktop; captions on/off with a transparent background
  (no black box); saved quality / caption theme / brightness / volume /
  auto-next settings; resume where playback left off.

## Still needs a real-phone check
- Nothing in this batch was run on a real phone/desktop. In particular:
  the Android player (Media3), the resume-play button, history remove,
  and the in-app update flow need a phone check. The Rust side was not
  fully compiled on this VM (`cargo check` is blocked by a missing
  `gdk-3.0` system library, pre-existing); the frontend (`npm run build`,
  tsc + vite) passes.

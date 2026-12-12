import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { listen } from '@tauri-apps/api/event'
import {
  AlertTriangle,
  Clock,
  Compass,
  Download,
  Film,
  FolderOpen,
  Heart,
  Home,
  List,
  Pause,
  Play,
  Plus,
  Radio,
  RotateCw,
  Search,
  Settings,
  Subtitles,
  Trash2,
  Tv,
  X,
  Check,
  ArrowUpRight,
  ChevronDown,
} from 'lucide-react'
import {
  addTvPlaylist,
  AppUpdateInfo,
  AppUpdateProgress,
  CatalogItem,
  checkAppUpdate,
  checkPreviewBuild,
  clearPreviewToken,
  clearProviderPin,
  deleteDownload,
  deleteLocalFile,
  downloadAppUpdate,
  downloadPreviewBuild,
  FavoriteItem,
  findAlternatives,
  formatBytes,
  getAddons,
  getDownloadedLibrary,
  getDownloads,
  getEpisodeStreams,
  getFavorites,
  getHistory,
  getMergedBrowseCatalog,
  getLiveChannels,
  getMediaDetails,
  getPlayerPrefs,
  getPlayerState,
  getDesktopTracks,
  desktopPlayerControl,
  DesktopPlayerTracks,
  DesktopTrack,
  getPreviewToken,
  getProviderPin,
  getSettings,
  getTorrentStreamStatus,
  installAddonPreset,
  installAppUpdate,
  IS_PREVIEW_BUILD,
  isTauriRuntime,
  getNetworkType,
  isWifiConnected,
  LiveChannelItem,
  LocalMediaFile,
  MediaDetails,
  NoProviderInfo,
  openExternalUrl,
  openInFolder,
  openInstallSettings,
  openMagnet,
  pauseDownload,
  playMedia,
  PlayerPrefs,
  PreviewBuildInfo,
  ProviderKind,
  Release,
  removeAddon,
  removeHistoryItem,
  retryDownload,
  savePlayerPrefs,
  savePreviewToken,
  saveSettings,
  saveUpdateSettings,
  saveWatchProgress,
  searchMedia,
  setAddonDebrid,
  setProviderPin,
  startDownload,
  startTorrentStream,
  stopTorrentStream,
  SubtitleOption,
  SwitchCandidate,
  toggleFavorite,
  TorrentStreamStatus,
  UiAddon,
  UiDownloadItem,
  UiHistoryItem,
} from './api/moviebox'
import apacheLicenseText from './assets/apache-2.0.txt?raw'
import { getMaxRefreshRate, setRefreshRate, type RefreshRateMode } from './api/refreshRate'
import { MOCK_MEDIA } from './data/mockMedia'
import { PosterArt } from './components/PosterArt'
import { LiquidGlass } from './components/LiquidGlass'
import { AppUpdateCard, UpdateNotificationPopup, isNewerVersion } from './components/AppUpdate'
import {
  ProminentBackButton,
  SettingsNote,
  SettingsOptionRow,
  SettingsRow,
  SettingsSection,
  SettingsSubHeader,
  SettingsSwitch,
} from './components/SettingsList'

type Page = 'home' | 'browse' | 'history' | 'live' | 'downloads' | 'settings'
type BrowseFilter = 'all' | 'movie' | 'series' | 'anime' | 'favorites' | 'live'

const SPRING_SOFT = { type: 'spring' as const, stiffness: 360, damping: 32, mass: 0.85 }
const SPRING_SNAPPY = { type: 'spring' as const, stiffness: 460, damping: 34, mass: 0.75 }
const PAGE_TRANSITION = {
  initial: { opacity: 0, y: 10 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: -6 },
  transition: { duration: 0.28, ease: [0.22, 1, 0.36, 1] as const },
}

const PROVIDERS: { id: ProviderKind; label: string }[] = [
  { id: 'moviebox', label: 'MovieBox' },
  { id: 'fourkhdhub', label: '4KHDHub' },
  { id: 'dramachi', label: 'Dramachi' },
  { id: 'addons', label: 'Stremio' },
]

const providerLabel = (id: string): string =>
  PROVIDERS.find((p) => p.id === id)?.label ?? id

// Real language name for a track tag ("hin" -> "Hindi"); falls back to
// the raw tag. Never invents a language the file does not carry.
const trackLanguageLabel = (track: DesktopTrack): string => {
  if (track.lang) {
    try {
      const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(
        track.lang,
      )
      if (name && name !== track.lang) return name
    } catch {}
    return track.lang.toUpperCase()
  }
  return track.title ?? `Track ${track.id}`
}

const formatClock = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(sec).padStart(2, '0')}`
}

function mockToCatalog(): CatalogItem[] {
  return MOCK_MEDIA.filter((m) => m.type !== 'live').map((m) => ({
    id: { provider: 'moviebox', value: m.id },
    title: m.title,
    media_type: m.type === 'movie' ? 'movie' : 'series',
    year: String(m.year),
    poster_url: null,
    season_count: m.type === 'movie' ? null : 1,
  }))
}

// True when a release's stream is a MovieBox 15-minute preview: its mirror
// URL carries a /preview/ segment (same signal the backend sort uses), or the
// backend tagged "[Preview]" onto the filename / mirror label. Mirrors
// Release::is_preview() in moviebox-core/src/providers/models.rs — keep the
// two in sync.
const isPreviewRelease = (r: Release): boolean =>
  r.mirrors.some((m) => m.resolver_url.toLowerCase().includes('/preview/')) ||
  r.filename.includes('[Preview]') ||
  r.mirrors.some((m) => m.label.includes('[Preview]'))

// True when a release's stream is a torrent (magnet) — never send it to the
// built-in player. Mirrors Release::is_torrent() in
// moviebox-core/src/providers/models.rs — keep the two in sync.
const isTorrentRelease = (r: Release): boolean =>
  r.mirrors.some((m) => m.resolver_url.startsWith('magnet:')) ||
  r.mirrors.some((m) => m.label.includes('[Torrent]'))

// Why a source cannot be downloaded, in plain words — null when it
// can. Mirrors the backend download worker (spawn_download_worker):
// it uses mirrors[0] only, torrents go through the in-app engine
// (archive files refused), 4KHDHub links are resolved server-side,
// and HLS/DASH has no Android download path (desktop uses ffmpeg).
// Preview copies are never offered as downloads: 15 minutes is not
// the movie. The sheet shows blocked sources disabled with this
// reason instead of starting a download that is doomed to fail.
const ARCHIVE_EXTS = ['rar', 'zip', '7z', 'iso', 'tar', 'gz']
const downloadBlockReason = (r: Release, android: boolean): string | null => {
  if (isPreviewRelease(r)) return 'Only a 15-minute preview, not the full video'
  const mirror = r.mirrors[0]
  const url = mirror?.resolver_url?.trim() ?? ''
  if (!url) return 'No download link for this source'
  const cleanName = r.filename.replace(/\[.*?\]/g, '').trim().toLowerCase()
  if (ARCHIVE_EXTS.some((ext) => cleanName.endsWith(`.${ext}`))) {
    return 'Archive file — it cannot be downloaded as a video'
  }
  if (url.toLowerCase().startsWith('magnet:')) {
    return /xt=urn:(btih|btmh):/i.test(url)
      ? null
      : 'Broken torrent link'
  }
  if (!/^https?:\/\//i.test(url)) return 'No direct download link for this source'
  // 4KHDHub resolver URLs are pages the backend resolves to a direct
  // file, so their shape says nothing about the final stream type.
  if (r.provider !== 'fourkhdhub' && android) {
    const clean = url.split(/[?#]/)[0].toLowerCase()
    if (clean.endsWith('.mpd') || clean.includes('/dash/') || url.toLowerCase().includes('.m3u8')) {
      return 'Streaming-only source — it cannot be downloaded on Android'
    }
  }
  return null
}

// Mobile-friendly file size: most people watch on a phone and prefer
// 2 GB, max 4–5 GB. Torrent/source files are often 50–80 GB — those stay
// reachable but never lead the list, and they never stream over mobile
// data. Unknown size counts as friendly: HTTP streams often report no
// size and are the normal playable copies.
const MOBILE_FRIENDLY_MAX_BYTES = 5 * 1024 * 1024 * 1024
// "142m" / "2h 22m" -> seconds, for bitrate-aware torrent buffering.
const parseDurationSeconds = (d: string | null | undefined): number | null => {
  if (!d) return null
  const h = d.match(/(\d+)\s*h/)
  const m = d.match(/(\d+)\s*m/)
  const total = (h ? Number(h[1]) * 3600 : 0) + (m ? Number(m[1]) * 60 : 0)
  return total > 0 ? total : null
}
// Odometer digit for the torrent countdown: one digit column.
// Unchanged digits keep the same key, so they stay perfectly
// still; a changed digit rolls down out (old) while the new one
// rolls in from above. 14 -> 13: the '1' never moves, only the
// units roll. 10 -> 9: the tens column collapses as its '1' rolls
// away and the units '0' rolls to '9'.
function RollingDigit({
  digit,
  collapseWhenBlank = false,
}: {
  digit: string | null
  collapseWhenBlank?: boolean
}) {
  return (
    <span
      className="relative inline-block h-[1em] overflow-hidden leading-none"
      style={{
        width: collapseWhenBlank && digit === null ? '0em' : '0.62em',
        transition: 'width 0.3s ease-in-out',
      }}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        {digit !== null && (
          <motion.span
            key={digit}
            initial={{ y: '-100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%' }}
            transition={{ duration: 0.3, ease: 'easeInOut' }}
            className="absolute inset-0 flex items-center justify-center"
          >
            {digit}
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  )
}

// Odometer-style countdown: tens and units are separate rolling
// columns, so only the digit that actually changes moves.
function CountdownOdometer({ value }: { value: number }) {
  const v = Math.max(0, value)
  const tens = v >= 10 ? String(Math.floor(v / 10)) : null
  const units = String(v % 10)
  return (
    <span className="mt-0.5 flex justify-center font-mono text-5xl font-semibold text-white tabular-nums leading-none">
      <RollingDigit digit={tens} collapseWhenBlank />
      <RollingDigit digit={units} />
    </span>
  )
}

// Colorful popcorn bucket with kernels popping out — same artwork
// as the Android player's loading screen, as inline SVG + CSS
// animation (see .popcorn-kernel in index.css).
function PopcornAnimation({
  size = 88,
  className = 'mx-auto block',
}: {
  size?: number
  className?: string
}) {
  const clipId = useId().replace(/:/g, '')
  // One kernel pops per beat: dx/dy set the arc out of the bucket,
  // rot the spin in the air, delay staggers them one by one.
  const kernels = [
    { cx: 34, dx: '-30px', dy: '-46px', rot: '-65deg', delay: '0s' },
    { cx: 44, dx: '-16px', dy: '-52px', rot: '-35deg', delay: '0.28s' },
    { cx: 52, dx: '0px', dy: '-56px', rot: '0deg', delay: '0.56s' },
    { cx: 60, dx: '16px', dy: '-50px', rot: '35deg', delay: '0.84s' },
    { cx: 70, dx: '30px', dy: '-44px', rot: '65deg', delay: '1.12s' },
    { cx: 39, dx: '-22px', dy: '-38px', rot: '-50deg', delay: '1.4s' },
    { cx: 65, dx: '22px', dy: '-40px', rot: '50deg', delay: '1.68s' },
  ]
  const steam = [
    { cx: 40, sx: '-6px', delay: '0s' },
    { cx: 52, sx: '0px', delay: '0.66s' },
    { cx: 64, sx: '6px', delay: '1.33s' },
  ]
  const mound: [number, number, number][] = [
    [30, 46, 8],
    [41, 41, 9.5],
    [52, 39, 10.5],
    [63, 41, 9.5],
    [74, 46, 8],
    [36, 44, 8.5],
    [68, 44, 8.5],
  ]
  const kernel = (cx: number, cy: number, r: number, key?: string) => (
    <g key={key}>
      <circle cx={cx} cy={cy + r * 0.28} r={r * 0.92} fill="#F7DFA7" />
      <circle cx={cx - r * 0.42} cy={cy - r * 0.18} r={r * 0.66} fill="#FFF6DE" />
      <circle cx={cx + r * 0.42} cy={cy - r * 0.18} r={r * 0.66} fill="#FFF6DE" />
      <circle cx={cx} cy={cy - r * 0.48} r={r * 0.72} fill="#FFF6DE" />
      <circle cx={cx} cy={cy + r * 0.1} r={r * 0.4} fill="#FFB52E" />
      <circle cx={cx - r * 0.1} cy={cy} r={r * 0.22} fill="#FFD166" />
      <circle cx={cx - r * 0.3} cy={cy - r * 0.55} r={r * 0.16} fill="#FFFFFF" opacity={0.75} />
    </g>
  )
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 104 104"
      aria-hidden="true"
      className={className}
    >
      <defs>
        <clipPath id={clipId}>
          <path d="M20 46 L84 46 L76 96 L28 96 Z" />
        </clipPath>
      </defs>
      <ellipse cx={52} cy={97} rx={30} ry={4} fill="#000000" opacity={0.35} className="popcorn-shadow" />
      {steam.map((puff, i) => (
        <circle
          key={`steam-${i}`}
          cx={puff.cx}
          cy={34}
          r={5}
          fill="#FFFFFF"
          className="popcorn-steam"
          style={
            { animationDelay: puff.delay, '--sx': puff.sx } as React.CSSProperties
          }
        />
      ))}
      {kernels.map((k, i) => (
        <g
          key={i}
          className="popcorn-kernel"
          style={
            {
              animationDelay: k.delay,
              '--dx': k.dx,
              '--dy': k.dy,
              '--rot': k.rot,
            } as React.CSSProperties
          }
        >
          {kernel(k.cx, 42, 5)}
        </g>
      ))}
      <g className="popcorn-bucket">
        {mound.map(([cx, cy, r], i) => (
          <g
            key={`mound-${i}`}
            className="popcorn-mound"
            style={{ animationDelay: `${i * 0.14}s` } as React.CSSProperties}
          >
            {kernel(cx, cy, r, `m${i}`)}
          </g>
        ))}
        <g clipPath={`url(#${clipId})`}>
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <rect
              key={i}
              x={20 + i * (64 / 7)}
              y={46}
              width={64 / 7 + 1}
              height={50}
              fill={i % 2 === 0 ? '#E50914' : '#F5F5F5'}
            />
          ))}
          <rect x={20} y={46} width={12} height={50} fill="#000000" opacity={0.2} />
          <rect x={72} y={46} width={12} height={50} fill="#000000" opacity={0.2} />
          <rect x={46} y={46} width={12} height={50} fill="#FFFFFF" opacity={0.18} />
          <rect x={20} y={88} width={64} height={8} fill="#000000" opacity={0.15} />
        </g>
        <rect x={18.5} y={43.5} width={67} height={5} rx={2.5} fill="#F5F5F5" />
        <path d="M46 63 L46 79 L60 71 Z" fill="#FFFFFF" />
      </g>
    </svg>
  )
}

// Shared popcorn loading state — used everywhere the app loads
// (Browse, Home/search, detail/sources, load-more, settings) so no
// generic spinner ever shows. `inline` for rows/buttons, block for
// a full loading area. Short label only; animation does the talking.
function PopcornLoading({
  label = 'Loading…',
  size = 72,
  inline = false,
}: {
  label?: string
  size?: number
  inline?: boolean
}) {
  if (inline) {
    return (
      <span
        role="status"
        aria-live="polite"
        className="inline-flex items-center gap-2 min-w-0 max-w-full"
      >
        <PopcornAnimation size={size} className="block shrink-0" />
        <span className="truncate">{label}</span>
      </span>
    )
  }
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-col items-center justify-center gap-1 py-6 min-w-0"
    >
      <PopcornAnimation size={size} />
      <p className="text-xs text-[#8A8F98] text-center max-w-full truncate px-2">
        {label}
      </p>
    </div>
  )
}

// Watch History card — same poster-grid card as Browse/Favorites
// (aspect-[2/3], poster-specular-frame, PosterArt, top badges, hover
// play) plus resume progress and a per-item remove. Real stored
// cover_url only; PosterArt placeholder art when none. No clear-all.
function historyRemainingLabel(item: UiHistoryItem): string | null {
  if (item.completed) return 'Finished'
  if (item.duration_seconds == null || item.duration_seconds <= item.progress_seconds)
    return null
  const remaining = item.duration_seconds - item.progress_seconds
  if (remaining < 60) return '< 1m left'
  if (remaining < 3600) return `${Math.floor(remaining / 60)}m left`
  const h = Math.floor(remaining / 3600)
  const m = Math.floor((remaining % 3600) / 60)
  return m === 0 ? `${h}h left` : `${h}h ${m}m left`
}

function historyWatchedLabel(item: UiHistoryItem): string | null {
  if (!item.timestamp) return null
  const d = new Date(item.timestamp * 1000)
  if (Number.isNaN(d.getTime())) return null
  const today = new Date()
  const sameDay = d.toDateString() === today.toDateString()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (sameDay) return 'Today'
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return d.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  })
}

function HistoryCard({
  item,
  index,
  selectionMode,
  selected,
  onOpen,
  onLongPress,
  onToggleSelect,
}: {
  item: UiHistoryItem
  index: number
  selectionMode: boolean
  selected: boolean
  onOpen: () => void
  onLongPress: () => void
  onToggleSelect: () => void
}) {
  const timerRef = useRef<number | null>(null)
  const longPressedRef = useRef(false)
  const startPosRef = useRef<{ x: number; y: number } | null>(null)
  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }
  const remaining = historyRemainingLabel(item)
  const watched = historyWatchedLabel(item)
  const pct = Math.max(0, Math.min(100, item.percent))
  return (
    <motion.div
      initial={{ opacity: 0, y: 14, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ ...SPRING_SOFT, delay: Math.min(index, 10) * 0.03 }}
      whileHover={{ y: -5, scale: 1.02 }}
      whileTap={{ scale: 0.98 }}
      role="button"
      tabIndex={0}
      aria-label={`${item.title}${selectionMode ? (selected ? ', selected' : ', not selected') : ''}`}
      onPointerDown={(e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return
        longPressedRef.current = false
        startPosRef.current = { x: e.clientX, y: e.clientY }
        clearTimer()
        timerRef.current = window.setTimeout(() => {
          longPressedRef.current = true
          onLongPress()
        }, 420)
      }}
      onPointerMove={(e) => {
        const start = startPosRef.current
        if (start && (Math.abs(e.clientX - start.x) > 10 || Math.abs(e.clientY - start.y) > 10))
          clearTimer()
      }}
      onPointerUp={clearTimer}
      onPointerCancel={clearTimer}
      onContextMenu={(e) => {
        e.preventDefault()
        if (!selectionMode) onLongPress()
      }}
      onClick={() => {
        if (longPressedRef.current) {
          longPressedRef.current = false
          return
        }
        if (selectionMode) onToggleSelect()
        else onOpen()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          if (selectionMode) onToggleSelect()
          else onOpen()
        }
      }}
      className={`group poster-specular-frame relative aspect-[2/3] rounded-[22px] overflow-hidden text-left shadow-2xl cursor-pointer select-none min-w-0 ${
        selected ? 'ring-2 ring-white' : ''
      }`}
    >
      <PosterArt
        title={item.title}
        subtitle={item.stype === 2 ? 'series' : 'movie'}
        year={item.release_year || null}
        posterUrl={item.cover_url}
        showOverlayText={false}
      />
      <div className="absolute top-2.5 inset-x-2.5 flex items-start justify-between gap-2">
        <span className="font-mono text-[10px] uppercase px-2 py-0.5 rounded-full bg-black/70 text-zinc-200 border border-white/[0.1] truncate max-w-[60%]">
          {item.stype === 2 && item.season > 0
            ? `S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')}`
            : item.stype === 2
              ? 'Series'
              : 'Movie'}
        </span>
        {/* No permanent per-card X in normal mode: delete is only via
            long-press to enter select mode (circle/check + header trash).
            The select circle appears only while selectionMode is on. */}
        {selectionMode && (
          <span
            className={`w-6 h-6 rounded-full border flex items-center justify-center shrink-0 ${
              selected
                ? 'bg-white border-white text-[#0B0E14]'
                : 'border-white/40 bg-black/60 text-transparent'
            }`}
          >
            <Check className="w-3.5 h-3.5" strokeWidth={2.6} />
          </span>
        )}
      </div>
      <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 scale-75 group-hover:scale-100 transition-[transform,opacity] duration-300 w-11 h-11 rounded-full bg-white text-[#08090A] flex items-center justify-center shadow-2xl pointer-events-none">
        <Play className="w-4 h-4 fill-current ml-0.5" />
      </div>
      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-3 pt-8 pb-3 min-w-0">
        <p className="text-sm font-medium text-white leading-snug line-clamp-2 break-words">
          {item.title}
        </p>
        <p className="font-mono text-[10px] text-zinc-300 truncate mt-1">
          {providerLabel(item.provider)}
          {watched ? ` · ${watched}` : ''}
        </p>
        {item.completed ? (
          <p className="font-mono text-[10px] text-zinc-400">Finished</p>
        ) : remaining ? (
          /* Two short lines, never truncated: the single-line
             "1h 16m left · resume 26:xx" was ~25 mono chars and clipped
             mid-time ("resume 26...") at 2-col card width. Each line
             here is <= 13 chars, so the full resume time always shows. */
          <p className="font-mono text-[10px] leading-relaxed text-zinc-400">
            <span className="block">{remaining}</span>
            <span className="block">resume {formatClock(item.progress_seconds)}</span>
          </p>
        ) : (
          <p className="font-mono text-[10px] text-zinc-400 truncate">{item.formatted_progress}</p>
        )}
        <div className="h-1 rounded-full bg-white/20 overflow-hidden mt-2">
          <div
            className={`h-full rounded-full ${item.completed ? 'bg-emerald-400' : 'bg-white'}`}
            style={{ width: `${item.completed ? 100 : pct}%` }}
          />
        </div>
      </div>
    </motion.div>
  )
}

const isMobileFriendlySize = (r: Release): boolean =>
  r.size_bytes === null || r.size_bytes <= MOBILE_FRIENDLY_MAX_BYTES

// Display order for a release list: mobile-friendly sizes first (best
// quality first, then smallest), huge files after (smallest of the huge
// ones first — closest to usable). Preview copies sink within their
// size group so a full-length copy always leads.
const sortReleasesForDisplay = (rels: Release[]): Release[] =>
  [...rels].sort((a, b) => {
    const aBig = isMobileFriendlySize(a) ? 0 : 1
    const bBig = isMobileFriendlySize(b) ? 0 : 1
    if (aBig !== bBig) return aBig - bBig
    const aPreview = isPreviewRelease(a) ? 1 : 0
    const bPreview = isPreviewRelease(b) ? 1 : 0
    if (aPreview !== bPreview) return aPreview - bPreview
    if (aBig === 0) {
      const score = sourceScore(b) - sourceScore(a)
      if (score !== 0) return score
    }
    const aSize = a.size_bytes ?? Number.MAX_SAFE_INTEGER
    const bSize = b.size_bytes ?? Number.MAX_SAFE_INTEGER
    if (aSize !== bSize) return aSize - bSize
    return qualityRank(b.quality) - qualityRank(a.quality)
  })

// Auto-pick order for a fresh stream list: a full-length HTTP stream first,
// then any non-torrent stream, then whatever is left (a magnet is better
// than nothing — handlePlay routes it to a torrent app instead of the
// player). Never auto-pick a preview or a magnet while a playable stream
// exists. Within a tier, the display order decides, so a mobile-friendly
// size is the default pick instead of an 80 GB file.
const pickRelease = (rels: Release[]): Release | null => {
  const sorted = sortReleasesForDisplay(rels)
  return (
    sorted.find((r) => !isPreviewRelease(r) && !isTorrentRelease(r)) ??
    sorted.find((r) => !isTorrentRelease(r)) ??
    sorted[0] ??
    null
  )
}

// Rank a quality label ("1080p", "720p", "4K", "480p") so a source row can
// show its best picture quality. Unknown labels rank 0, missing ranks -1.
const qualityRank = (q: string | null | undefined): number => {
  if (!q) return -1
  const s = q.toLowerCase()
  if (s.includes('2160') || s.includes('4k') || s.includes('uhd')) return 2160
  const m = s.match(/(\d{3,4})\s*p/)
  return m ? parseInt(m[1], 10) : 0
}

// Settings quality caps playback quality: "Data saver" (480p) must win
// over a 1080p release, otherwise the setting does nothing. "auto" (or an
// unknown label) leaves the release quality as picked.
const cappedQuality = (
  releaseQuality: string | null | undefined,
  pref: string,
): string => {
  if (!pref || pref === 'auto') return releaseQuality ?? 'auto'
  if (!releaseQuality) return pref
  return qualityRank(pref) < qualityRank(releaseQuality) ? pref : releaseQuality
}

// Best release of a source for display: the highest-quality full-length
// one, else the highest-quality release overall.
const bestRelease = (rels: Release[]): Release | null => {
  let best: Release | null = null
  for (const r of rels) {
    if (!best) {
      best = r
      continue
    }
    const full = isPreviewRelease(r) ? 0 : 1
    const bestFull = isPreviewRelease(best) ? 0 : 1
    if (
      full > bestFull ||
      (full === bestFull && qualityRank(r.quality) > qualityRank(best.quality))
    ) {
      best = r
    }
  }
  return best
}

// Audio languages a source actually offers, in order of trust: the
// releases' own language tags, then the title's dub options on that
// provider, then the provider's free-form "Audios:" metadata (short
// lists only). Never invented — empty when nothing is known.
const sourceAudios = (rels: Release[], d: MediaDetails | null): string[] => {
  const langs: string[] = []
  for (const r of rels) {
    if (r.language && !langs.includes(r.language)) langs.push(r.language)
  }
  if (langs.length === 0 && d) {
    for (const dub of d.dubs) {
      if (dub.language && !langs.includes(dub.language)) langs.push(dub.language)
    }
  }
  if (langs.length === 0 && d?.audios && d.audios.length <= 40) {
    for (const part of d.audios.split(',')) {
      const t = part.trim()
      if (t && t.length <= 20 && !langs.includes(t)) langs.push(t)
    }
  }
  return langs
}

// One grey meta line for a source row: "1080p · Hindi, English".
// Empty when the source has no streams at all.
// Best-source score for the all-sources compare view: full-length
// first, then picture quality, then a phone-friendly size (2–5 GB is
// the sweet spot; huge files sink, unknown size is neutral — HTTP
// streams often report none). Direct streams edge out torrents at
// equal quality/size because they start instantly.
const sourceScore = (r: Release): number => {
  let score = isPreviewRelease(r) ? 0 : 100000
  // Phone-first: 1080p is the sweet spot. Above 1080p earns nothing
  // extra — a 2160p copy must never beat a good 1080p on resolution
  // alone (it costs more data/decode on a phone for no visible gain),
  // so it carries a small penalty instead of a bonus. It can still
  // win on language, seeders, or a much better size.
  score += Math.min(qualityRank(r.quality), 1080) * 10
  if (qualityRank(r.quality) > 1080) score -= 250
  if (!isTorrentRelease(r)) score += 500
  // Seeders: a dead swarm (0 seeds) sinks below everything playable;
  // healthy swarms edge ahead. Unknown seeders stay neutral.
  if (r.seeders !== null && r.seeders !== undefined) {
    if (r.seeders === 0) score -= 50000
    else score += Math.min(900, Math.log10(r.seeders + 1) * 300)
  }
  if (r.language?.toLowerCase().includes('hindi')) score += 700
  const size = r.size_bytes
  if (size !== null && size > 0) {
    const gb = size / (1024 * 1024 * 1024)
    // Within the sweet spot, smaller is mildly better (less data,
    // faster start): a 2 GB 1080p edges a 3.84 GB 2160p.
    if (gb >= 1.5 && gb <= 5) score += 1400 - (gb - 1.5) * 60
    else if (gb < 1.5) score += 500
    else score -= Math.min(6000, (gb - 5) * 300)
  }
  return score
}

const bestOverallRelease = (groups: Release[][]): Release | null => {
  let best: Release | null = null
  for (const rels of groups) {
    for (const r of rels) {
      if (!best || sourceScore(r) > sourceScore(best)) best = r
    }
  }
  return best
}

// Release choices in display order (mobile-friendly sizes first), with
// huge files folded behind a "Show larger files" toggle so an 80 GB
// copy never leads the list but stays one tap away. When EVERY release
// is huge (e.g. 4KHDHub 10–82 GB) only the smallest few lead and the
// rest fold behind the same toggle — never a wall of huge rows.
// Module-level on purpose (see SettingsList) — no remount/focus theft.
function ReleaseOptions({
  releases,
  selectedRelease,
  onPick,
  bestReleaseRef = null,
}: {
  releases: Release[]
  selectedRelease: Release | null
  onPick: (rel: Release) => void
  /** The single best source across ALL providers — badged "Best". */
  bestReleaseRef?: Release | null
}) {
  const [showBig, setShowBig] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const sorted = sortReleasesForDisplay(releases)
  const friendlyAll = sorted.filter(isMobileFriendlySize)
  // Fold long lists (Torrentio can return 100+): first rows are the
  // best-sorted ones; the rest stay one tap away so the page is fast
  // and never a wall of rows. The selected/best row is always shown.
  const FOLD_AT = 6
  const mustShow = friendlyAll.filter(
    (r) => r === selectedRelease || r === bestReleaseRef,
  )
  const friendly =
    showAll || friendlyAll.length <= FOLD_AT
      ? friendlyAll
      : [...friendlyAll.slice(0, FOLD_AT), ...mustShow.filter((r) => !friendlyAll.slice(0, FOLD_AT).includes(r))]
  const big = sorted.filter((r) => !isMobileFriendlySize(r))
  // No friendly sizes at all: lead with the smallest few big files,
  // fold the rest. Selected/best big rows always stay visible.
  const BIG_LEAD = 3
  const bigLead =
    friendlyAll.length === 0
      ? [
          ...big.slice(0, BIG_LEAD),
          ...big
            .slice(BIG_LEAD)
            .filter((r) => r === selectedRelease || r === bestReleaseRef),
        ]
      : []
  const bigFolded = big.filter((r) => !bigLead.includes(r))
  const row = (rel: Release, idx: number) => {
    const active = selectedRelease === rel
    const label = rel.mirrors[0]?.label ?? rel.provider
    return (
      <button
        key={`${rel.filename}-${idx}`}
        onClick={() => onPick(rel)}
        className={`w-full text-left p-2.5 rounded-[14px] border transition-colors flex items-center justify-between ${
          active
            ? 'bg-emerald-400/[0.12] border-emerald-400/50 text-white shadow-[0_0_0_1px_rgba(52,211,153,0.35),0_0_18px_rgba(52,211,153,0.15)]'
            : 'bg-white/[0.02] border-white/[0.06] text-zinc-300 hover:bg-white/[0.06]'
        }`}
      >
        <div className="min-w-0 pr-2">
          <div className="flex items-center gap-2">
            <span className="font-mono text-xs font-semibold">{rel.quality ?? 'Auto'}</span>
            {isPreviewRelease(rel) && (
              <span className="text-[10px] text-amber-300 shrink-0">Preview</span>
            )}
            {isTorrentRelease(rel) && (
              <span className="text-[10px] text-[#8A8F98] shrink-0">Torrent</span>
            )}
            {rel === bestReleaseRef && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-400/15 text-emerald-300 shrink-0">
                Best
              </span>
            )}
            {active && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-400 text-black font-semibold shrink-0">
                Playing
              </span>
            )}
            <span className="text-[11px] text-[#8A8F98] truncate min-w-0">{label}</span>
          </div>
          <p className="font-mono text-[10px] text-[#8A8F98] mt-0.5 truncate">
            {rel.codec ?? 'Stream'} · {formatBytes(rel.size_bytes)}
            {rel.language ? ` · ${rel.language}` : ''}
            {rel.seeders !== null && rel.seeders !== undefined
              ? ` · ${rel.seeders} seeds`
              : ''}
          </p>
        </div>
        {active && (
          <span className="w-5 h-5 rounded-full bg-emerald-400 flex items-center justify-center shrink-0">
            <Check className="w-3.5 h-3.5 text-black" />
          </span>
        )}
      </button>
    )
  }
  return (
    <div className="space-y-1.5">
      {friendly.map(row)}
      {friendlyAll.length > FOLD_AT && (
        <button
          onClick={() => setShowAll((v) => !v)}
          className="w-full text-left px-2.5 py-2 rounded-[14px] text-[11px] text-[#8A8F98] hover:text-white hover:bg-white/[0.04] transition-colors flex items-center justify-between"
        >
          <span>
            {showAll ? 'Show fewer' : `Show all ${friendlyAll.length} options`}
          </span>
          <ChevronDown
            className={`w-3.5 h-3.5 shrink-0 transition-transform ${showAll ? 'rotate-180' : ''}`}
          />
        </button>
      )}
      {bigLead.map((rel, idx) => row(rel, friendly.length + idx))}
      {bigFolded.length > 0 && (
        <button
          onClick={() => setShowBig((v) => !v)}
          className="w-full text-left px-2.5 py-2 rounded-[14px] text-[11px] text-[#8A8F98] hover:text-white hover:bg-white/[0.04] transition-colors flex items-center justify-between"
        >
          <span>
            {showBig
              ? 'Hide larger files'
              : `Show larger files (${bigFolded.length}) — ${formatBytes(bigFolded[0].size_bytes)} and up`}
          </span>
          <ChevronDown
            className={`w-3.5 h-3.5 shrink-0 transition-transform ${showBig ? 'rotate-180' : ''}`}
          />
        </button>
      )}
      {showBig &&
        bigFolded.map((rel, idx) =>
          row(rel, friendly.length + bigLead.length + idx),
        )}
    </div>
  )
}

// ONE all-sources compare view: every provider's options in a single
// list — quality, size, language — so the user can compare and choose
// without the old options vanishing on switch. The best source overall
// (full-length, good quality, right size) is badged and its group
// leads; everything else stays folded (long lists + huge files).
// Tapping a row in another provider switches to that exact source and
// keeps the previous provider in the list. Never invents data: only
// known quality/size/language are shown.
function AllSourcesCompare({
  currentProvider,
  currentReleases,
  currentDetails,
  candidates,
  selectedRelease,
  pinnedProvider,
  loading,
  onPickCurrent,
  onPickCandidate,
  onTogglePin,
}: {
  currentProvider: string
  currentReleases: Release[]
  currentDetails: MediaDetails | null
  candidates: SwitchCandidate[]
  selectedRelease: Release | null
  pinnedProvider: string | null
  loading: boolean
  onPickCurrent: (rel: Release) => void
  onPickCandidate: (cand: SwitchCandidate, rel: Release) => void
  onTogglePin: (cand: SwitchCandidate) => void
}) {
  const best = bestOverallRelease([
    currentReleases,
    ...candidates.map((c) => c.releases),
  ])
  const groups: {
    key: string
    provider: string
    releases: Release[]
    details: MediaDetails | null
    cand: SwitchCandidate | null
  }[] = [
    {
      key: `current-${currentProvider}`,
      provider: currentProvider,
      releases: currentReleases,
      details: currentDetails,
      cand: null,
    },
    ...candidates.map((cand) => ({
      key: `${cand.provider}-${cand.details.id.value}`,
      provider: cand.provider as string,
      releases: cand.releases,
      details: cand.details,
      cand,
    })),
  ]
  // Group with the best source first, then the playing group, then rest.
  const rank = (g: (typeof groups)[number]) =>
    best && g.releases.includes(best) ? 0 : g.cand === null ? 1 : 2
  const ordered = [...groups].sort((a, b) => rank(a) - rank(b))
  // Providers start folded — one clean header row each; tap to expand
  // that provider's quality options, tap again to fold. One open at a
  // time so the list never becomes a wall. The Best suggestion stays
  // visible above the folded providers, no unfolding needed.
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  const bestGroup = best ? ordered.find((g) => g.releases.includes(best)) : null
  const pickBest = () => {
    if (!best || !bestGroup) return
    if (bestGroup.cand) onPickCandidate(bestGroup.cand, best)
    else onPickCurrent(best)
  }
  return (
    <div className="space-y-2">
      {best && bestGroup && (
        <button
          onClick={pickBest}
          className="w-full text-left p-3 rounded-[16px] border border-emerald-400/25 bg-emerald-400/[0.07] hover:bg-emerald-400/[0.11] active:bg-emerald-400/[0.14] transition-colors flex items-center justify-between gap-3 min-w-0"
        >
          <span className="min-w-0">
            <span className="flex items-center gap-2 min-w-0">
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-400/15 text-emerald-300 shrink-0">
                Best
              </span>
              <span className="font-mono text-xs font-semibold text-white truncate">
                {providerLabel(bestGroup.provider)} · {best.quality ?? 'Auto'}
              </span>
              {best === selectedRelease && (
                <span className="text-[10px] text-emerald-300 shrink-0">Playing</span>
              )}
            </span>
            <span className="block font-mono text-[10px] text-[#8A8F98] mt-1 truncate">
              {formatBytes(best.size_bytes)}
              {best.language ? ` · ${best.language}` : ''}
              {best.seeders !== null && best.seeders !== undefined
                ? ` · ${best.seeders} seeds`
                : ''}
              {isTorrentRelease(best) ? ' · Torrent' : ''}
            </span>
          </span>
          {best === selectedRelease ? (
            <Check className="w-4 h-4 text-emerald-300 shrink-0" />
          ) : (
            <span className="text-[11px] text-emerald-300 shrink-0">Use this</span>
          )}
        </button>
      )}
      {ordered.map((g) => {
        const audios = sourceAudios(g.releases, g.details)
        const groupBest = bestRelease(g.releases)
        const isCurrent = g.cand === null
        const expanded = expandedKey === g.key
        return (
          <div
            key={g.key}
            className={`rounded-[16px] border overflow-hidden ${
              isCurrent
                ? 'bg-emerald-400/[0.06] border-emerald-400/45 shadow-[0_0_0_1px_rgba(52,211,153,0.3),0_0_22px_rgba(52,211,153,0.12)]'
                : 'bg-white/[0.02] border-white/[0.06]'
            }`}
          >
            {/* Folded header: name + badges, summary below, arrow right.
                Whole row is the tap target; summary truncates so a long
                audio list can never overlap the provider name. */}
            <button
              onClick={() => setExpandedKey(expanded ? null : g.key)}
              aria-expanded={expanded}
              className="w-full min-h-[52px] px-3 py-2.5 text-left flex items-center justify-between gap-3 hover:bg-white/[0.04] active:bg-white/[0.06] transition-colors min-w-0"
            >
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 min-w-0">
                  {isCurrent && (
                    <span className="w-1.5 h-5 rounded-full bg-emerald-400 shrink-0" />
                  )}
                  <span className="text-sm font-bold tracking-wide text-white shrink-0">
                    {providerLabel(g.provider)}
                  </span>
                  {isCurrent && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-400 text-black font-semibold shrink-0">
                      Playing
                    </span>
                  )}
                  {groupBest && (
                    <span
                      className={`text-[10px] shrink-0 ${
                        isPreviewRelease(groupBest) ? 'text-amber-300' : 'text-emerald-300'
                      }`}
                    >
                      {isPreviewRelease(groupBest) ? 'Preview only' : 'Full'}
                    </span>
                  )}
                  {best && g.releases.includes(best) && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-400/15 text-emerald-300 shrink-0">
                      Best inside
                    </span>
                  )}
                </span>
                <span className="block text-[11px] text-[#8A8F98] truncate mt-0.5">
                  {isCurrent && selectedRelease
                    ? `${selectedRelease.quality ?? 'Auto'} · ${formatBytes(selectedRelease.size_bytes)}`
                    : groupBest?.quality ?? ''}
                  {audios.length > 0 ? ` · ${audios.join(', ')}` : ''}
                  {g.releases.length > 0
                    ? ` · ${g.releases.length} option${g.releases.length === 1 ? '' : 's'}`
                    : ' · No streams'}
                </span>
              </span>
              <ChevronDown
                className={`w-4 h-4 text-[#8A8F98] shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`}
              />
            </button>
            {expanded && (
              <div className="pl-5 pr-2.5 pb-2.5 border-t border-white/[0.05] pt-2.5">
                {g.releases.length > 0 ? (
                  <ReleaseOptions
                    releases={g.releases}
                    selectedRelease={isCurrent ? selectedRelease : null}
                    bestReleaseRef={best}
                    onPick={(rel) =>
                      g.cand ? onPickCandidate(g.cand, rel) : onPickCurrent(rel)
                    }
                  />
                ) : (
                  <p className="text-xs text-[#8A8F98] px-0.5">No streams found.</p>
                )}
                {g.cand && (
                  <button
                    onClick={() => onTogglePin(g.cand as SwitchCandidate)}
                    className="mt-1.5 px-0.5 py-1 text-[11px] text-[#8A8F98] hover:text-white transition-colors"
                  >
                    {pinnedProvider === g.provider
                      ? `Pinned to ${providerLabel(g.provider)} — tap to remove`
                      : `Always use ${providerLabel(g.provider)} for this title`}
                  </button>
                )}
              </div>
            )}
          </div>
        )
      })}
      {loading && (
        <p className="text-xs text-[#8A8F98] px-0.5 py-1">
          <PopcornLoading inline size={32} label="Checking sources…" />
        </p>
      )}
      {!loading && candidates.length === 0 && (
        <p className="text-xs text-[#8A8F98] px-0.5 py-1">
          No other providers found for this title.
        </p>
      )}
    </div>
  )
}

// One detail-page picker row: label left, current choice + chevron
// right, tap to expand the choices inline below. Module-level on
// purpose (see SettingsList) — no remount/focus theft.
function PickerRow({
  label,
  value,
  open,
  onToggle,
  children,
}: {
  label: string
  value: string
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  return (
    <div className="border-b border-white/[0.06] last:border-b-0">
      <button
        onClick={onToggle}
        className="w-full min-h-[48px] px-1 py-2.5 flex items-center justify-between gap-3 text-left rounded-xl hover:bg-white/[0.04] active:bg-white/[0.06] transition-colors"
      >
        <span className="text-xs font-medium text-[#8A8F98] shrink-0">{label}</span>
        <span className="flex items-center gap-1.5 min-w-0">
          <span className="text-xs text-white truncate">{value}</span>
          <ChevronDown
            className={`w-4 h-4 text-[#8A8F98] shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
          />
        </span>
      </button>
      {open && <div className="pb-3 px-1">{children}</div>}
    </div>
  )
}

// Chunk 3: one-tap Stremio addon presets. Torrentio is free with no key;
// MediaFusion and Comet need setup / a debrid key — the UI labels them so.
// Manifest URLs match the backend presets in
// moviebox-core/src/providers/addons/models.rs.
const ADDON_PRESETS: { id: string; name: string; needsSetup: boolean; blurb: string }[] = [
  {
    id: 'torrentio',
    name: 'Torrentio',
    needsSetup: false,
    blurb: 'Free, no key. Full-length torrent streams.',
  },
  {
    id: 'mediafusion',
    name: 'MediaFusion',
    needsSetup: true,
    blurb: 'Needs setup — no streams until configured.',
  },
  {
    id: 'comet',
    name: 'Comet',
    needsSetup: true,
    blurb: 'Needs setup / debrid — needs a key to serve streams.',
  },
]

const DEBRID_PROVIDERS: { id: string; label: string }[] = [
  { id: 'realdebrid', label: 'RealDebrid' },
  { id: 'premiumize', label: 'Premiumize' },
  { id: 'alldebrid', label: 'AllDebrid' },
  { id: 'debridlink', label: 'DebridLink' },
  { id: 'easydebrid', label: 'EasyDebrid' },
  { id: 'offcloud', label: 'Offcloud' },
  { id: 'torbox', label: 'TorBox' },
  { id: 'putio', label: 'Put.io' },
  { id: 'highway', label: 'HighWay' },
]

// localStorage key for the update version the user dismissed with "Not now".
// A dismissal only hides that one version: a later check that finds a newer
// latest_version no longer matches, so the notice comes back on its own.
const DISMISSED_UPDATE_KEY = 'moviebox.dismissed_update_version'
const UPDATE_NOTIFICATIONS_KEY = 'moviebox.update_notifications'
const INSTALLED_PREVIEW_KEY = 'moviebox.installed_preview_run'

// localStorage key for the smooth-scrolling mode (Track 1, Advanced).
// Persisted locally because the native set_refresh_rate command (Kotlin
// track) may not exist yet — a failed apply falls back to 'auto'.
const REFRESH_RATE_KEY = 'moviebox.refresh_rate'

// Track 1 Settings redesign: sub-screens inside the Settings view. Local
// state only — the Page type and bottom nav are untouched, except Watch
// History which navigates to the existing 'history' page. 'subtitles' is
// a child of 'advanced', so Back from it returns to 'advanced'.
type SettingsView =
  | 'main'
  | 'player'
  | 'provider'
  | 'speed'
  | 'quality'
  | 'debrid'
  | 'addons'
  | 'favorites'
  | 'storage'
  | 'updates'
  | 'advanced'
  | 'subtitles'
  | 'about'
  | 'tester'
  | 'licences'

function formatPlayerName(id: string): string {
  switch (id.toLowerCase()) {
    case 'builtin':
      return 'Built-in player'
    case 'mpv':
      return 'MPV'
    case 'vlc':
      return 'VLC'
    default:
      return id.toUpperCase()
  }
}

// Defaults for player prefs passed to native playback. Persisted via the
// backend get_player_prefs / save_player_prefs commands when available.
const DEFAULT_PLAYER_PREFS: PlayerPrefs = {
  quality: 'auto',
  captions_enabled: true,
  caption_theme: 'default',
  caption_size: 100,
  brightness: -1,
  volume: 1.0,
  speed: 1.0,
  auto_next: true,
}

export default function App() {
  const inTauri = isTauriRuntime()
  const isAndroid = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)

  const [page, setPage] = useState<Page>('home')
  const [browseFilter, setBrowseFilter] = useState<BrowseFilter>('all')
  // Browse search (design change): a magnifier icon that expands into a
  // bar on tap or swipe-down. It runs the SAME unified all-sources
  // search as Home, so both pages return identical results.
  const [browseSearchOpen, setBrowseSearchOpen] = useState(false)
  const [browseQuery, setBrowseQuery] = useState('')
  const [browseSearchResults, setBrowseSearchResults] = useState<CatalogItem[]>([])
  const [browseSearching, setBrowseSearching] = useState(false)
  const browseSearchSeqRef = useRef(0)
  const browseInputRef = useRef<HTMLInputElement>(null)
  const [browseFocused, setBrowseFocused] = useState(false)
  // Browse filters are folded into one tap-to-expand control.
  const [browseFilterOpen, setBrowseFilterOpen] = useState(false)
  const [provider, setProvider] = useState<ProviderKind>('moviebox')
  // Search provider switcher (in the search bar): 'all' = unified
  // all-sources search (default), or one provider only. Shared by
  // Home and Browse so both always search the same way.
  const [searchProvider, setSearchProvider] = useState<'all' | ProviderKind>(() => {
    try {
      const saved = localStorage.getItem('moviebox_search_provider')
      if (saved === 'all' || PROVIDERS.some((x) => x.id === saved)) {
        return saved as 'all' | ProviderKind
      }
    } catch {}
    return 'all'
  })
  const [searchProviderMenu, setSearchProviderMenu] = useState<'home' | 'browse' | null>(null)
  const searchProviderLabel =
    searchProvider === 'all' ? 'All sources' : providerLabel(searchProvider)
  const chooseSearchProvider = (next: 'all' | ProviderKind) => {
    setSearchProvider(next)
    setSearchProviderMenu(null)
    try {
      localStorage.setItem('moviebox_search_provider', next)
    } catch {}
  }
  // Pill inside the search bar + provider chips row under it.
  const renderSearchProviderPicker = (which: 'home' | 'browse') => (
    <>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() =>
          setSearchProviderMenu((v) => (v === which ? null : which))
        }
        aria-label="Search provider"
        className="shrink-0 flex items-center gap-1 text-[11px] font-medium text-white/90 bg-white/[0.08] hover:bg-white/[0.13] border border-white/[0.08] rounded-full pl-2.5 pr-1.5 py-1 transition-colors"
      >
        {searchProviderLabel}
        <ChevronDown
          className={`w-3 h-3 text-[#8A8F98] transition-transform ${
            searchProviderMenu === which ? 'rotate-180' : ''
          }`}
        />
      </button>
    </>
  )
  const renderSearchProviderChips = (which: 'home' | 'browse') =>
    searchProviderMenu === which ? (
      <div className="flex flex-wrap gap-1.5 mt-2">
        {[{ id: 'all' as const, label: 'All sources' }, ...PROVIDERS].map((opt) => (
          <button
            key={opt.id}
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => chooseSearchProvider(opt.id)}
            className={`text-[11px] font-medium rounded-full px-3 py-1.5 border transition-colors ${
              searchProvider === opt.id
                ? 'bg-white text-black border-white'
                : 'bg-white/[0.06] text-white/85 border-white/[0.08] hover:bg-white/[0.12]'
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>
    ) : null

  // Catalog & Search
  const [browseItems, setBrowseItems] = useState<CatalogItem[]>([])
  const [browseLoading, setBrowseLoading] = useState(false)
  // Browse pagination (MovieBox tab '2' only — the only paged catalog; the
  // 4KHDHub latest list and the Stremio top catalog are single-page).
  const [browsePage, setBrowsePage] = useState(1)
  const [browseHasMore, setBrowseHasMore] = useState(true)
  const [browseLoadingMore, setBrowseLoadingMore] = useState(false)
  // Honest empty-state message for providers with no browsable catalog
  // (e.g. Dramachi) — shown in place of the blank list, never a silent [].
  const [browseNotice, setBrowseNotice] = useState<string | null>(null)
  // Anime section: its own merged feed (Dramachi + 4KHDHub + Stremio
  // Animation + MovieBox genre-verified), cached so swiping back to
  // it is instant instead of a reload.
  const [animeItems, setAnimeItems] = useState<CatalogItem[]>([])
  const [animeLoading, setAnimeLoading] = useState(false)
  const [animeLoaded, setAnimeLoaded] = useState(false)
  const [animePage, setAnimePage] = useState(1)
  const [animeHasMore, setAnimeHasMore] = useState(true)
  const [animeNotice, setAnimeNotice] = useState<string | null>(null)
  const browseLoadedRef = useRef(false)
  // Feeds load once and stay: revisiting Browse shows the same list
  // instantly. Refresh only after a long absence (30+ min) or a
  // fresh app launch (refs reset). Scroll position is kept per
  // section too.
  const browseLoadedAtRef = useRef(0)
  const animeLoadedAtRef = useRef(0)
  const browseScrollRef = useRef<Partial<Record<BrowseFilter, number>>>({})
  const [showSwipeHint, setShowSwipeHint] = useState(false)
  const dismissSwipeHint = () => {
    setShowSwipeHint(false)
    try {
      localStorage.setItem('moviebox_browse_swipe_hint_seen_v2', '1')
    } catch {
      // storage unavailable: hint may show again next launch
    }
  }
  // Swipe direction for the section page-turn animation.
  const [browseSwipeDir, setBrowseSwipeDir] = useState(1)
  const browseTouchStart = useRef<{
    x: number
    y: number
    lastX: number
    lastY: number
    t: number
  } | null>(null)
  const [homeQuery, setHomeQuery] = useState('')
  const [homeResults, setHomeResults] = useState<CatalogItem[]>([])
  const [homeSearching, setHomeSearching] = useState(false)
  const [homeIndex, setHomeIndex] = useState(0)
  const [homeFocused, setHomeFocused] = useState(false)
  const homeInputRef = useRef<HTMLInputElement>(null)
  const homeListRef = useRef<HTMLDivElement>(null)
  const homeSearchSeqRef = useRef(0)
  const homeDebounceRef = useRef<number | null>(null)
  const [isMobileViewport, setIsMobileViewport] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 640,
  )
  const [visualViewportHeight, setVisualViewportHeight] = useState<number | null>(null)
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const viewportBaselineRef = useRef<{ width: number; height: number }>({
    width: typeof window !== 'undefined' ? window.innerWidth : 0,
    height: typeof window !== 'undefined' ? window.innerHeight : 0,
  })

  // Cmd+K Palette
  const [cmdOpen, setCmdOpen] = useState(false)
  const [cmdQuery, setCmdQuery] = useState('')
  const [cmdResults, setCmdResults] = useState<CatalogItem[]>([])
  const [cmdSearching, setCmdSearching] = useState(false)
  const [cmdIndex, setCmdIndex] = useState(0)
  const cmdSearchSeqRef = useRef(0)

  // Detail & Streams
  const [selectedCatalog, setSelectedCatalog] = useState<CatalogItem | null>(null)
  const [details, setDetails] = useState<MediaDetails | null>(null)
  const [detailsLoading, setDetailsLoading] = useState(false)
  const [selectedSeason, setSelectedSeason] = useState(1)
  const [selectedEpisode, setSelectedEpisode] = useState(1)
  const detailSeqRef = useRef(0)
  const streamSeqRef = useRef(0)
  const launchingPlayerRef = useRef(false)
  const browseItemsRef = useRef<CatalogItem[]>([])
  browseItemsRef.current = browseItems
  const prefsSaveTimerRef = useRef<number | null>(null)
  const [releases, setReleases] = useState<Release[]>([])
  const [subtitles, setSubtitles] = useState<SubtitleOption[]>([])
  const [streamsLoading, setStreamsLoading] = useState(false)
  const [selectedRelease, setSelectedRelease] = useState<Release | null>(null)
  // Provider actually serving the current streams — after an automatic
  // switch this differs from details.id.provider, and handlePlay must use
  // servedBy/servedId (provider IDs are not interchangeable).
  const [servedBy, setServedBy] = useState<ProviderKind>('moviebox')
  const [servedId, setServedId] = useState<string | null>(null)
  // Provider the switch moved away from (null when not switched) — drives
  // the persistent provenance chip ("Full movie · 4KHDHub").
  const [switchedFrom, setSwitchedFrom] = useState<ProviderKind | null>(null)
  // Why the switch happened ("preview_only" | "no_streams" |
  // "preferred_unreachable") — returned by the backend with every
  // StreamsResponse; drives the plain-words switched banner.
  const [switchReason, setSwitchReason] = useState<string | null>(null)
  // Inline status line in the stream area ("Checking Dramachi…"). Set by
  // the backend's switch-progress events; cleared once streams land.
  const [switchNote, setSwitchNote] = useState<string | null>(null)
  // Other providers where a match was found during the switch (drawer).
  const [alternatives, setAlternatives] = useState<SwitchCandidate[]>([])
  // Best match scored 0.70–0.89: never auto-played; ask once inline.
  const [pendingCandidate, setPendingCandidate] = useState<SwitchCandidate | null>(null)
  // §6 state when no provider has a playable full-length copy.
  const [noProvider, setNoProvider] = useState<NoProviderInfo | null>(null)
  // "Switch provider automatically" (Settings, default ON).
  const [autoSwitch, setAutoSwitch] = useState(true)
  // Drawer-lazy alternatives + per-title pin.
  const [drawerAlternatives, setDrawerAlternatives] = useState<SwitchCandidate[]>([])
  const [drawerAltLoading, setDrawerAltLoading] = useState(false)
  const [pinnedProvider, setPinnedProvider] = useState<string | null>(null)
  // Saved all-sources results for the currently open title, keyed by
  // opened provider:id:season:episode. Searched ONCE when the title
  // opens; switching source/provider reuses the saved list instantly
  // (no backend re-search, no flicker). Cleared on closeDetail /
  // openDetail, so going back and reopening searches fresh. A
  // different episode is a different key and searches fresh for it.
  const alternativesCacheRef = useRef<
    Map<string, { candidates: SwitchCandidate[]; pin: string | null }>
  >(new Map())
  const alternativesInFlightRef = useRef<Set<string>>(new Set())
  // Bumped whenever the saved sources are dropped (back / reopen), so
  // a fetch started before that can never refill the cache after it.
  const alternativesGenRef = useRef(0)
  // Key of the title/episode currently on screen; a late fetch only
  // paints state if its key still matches (it still fills the cache).
  const alternativesKeyRef = useRef<string | null>(null)
  const alternativesKey = (
    provider: string,
    id: string,
    season: number,
    episode: number,
  ) => `${provider}:${id}:${season}:${episode}`
  // Candidates the user rejected in the inline confirm ("No, keep
  // looking") — blacklisted for this title for the session, so a re-run
  // never offers the same match again.
  const rejectedCandidatesRef = useRef<Set<string>>(new Set())
  // The user explicitly accepted playing a preview-only title this once
  // (via "Play preview anyway"); reset on every stream load so each
  // episode asks again.
  const [previewAcked, setPreviewAcked] = useState(false)
  // Non-empty and every release a preview: the 15-min wall, not a playable
  // title. handlePlay refuses to auto-play these until previewAcked.
  const previewOnly = releases.length > 0 && releases.every(isPreviewRelease)
  const [selectedSubtitle, setSelectedSubtitle] = useState<SubtitleOption | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  // Detail-page picker rows (provider / quality / audio / captions):
  // which row is expanded inline. One at a time, null = all folded.
  const [pickerOpen, setPickerOpen] = useState<
    'provider' | 'quality' | 'audio' | 'captions' | null
  >(null)
  const [launchingPlayer, setLaunchingPlayer] = useState(false)

  // User data & Settings
  const [historyItems, setHistoryItems] = useState<UiHistoryItem[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [favorites, setFavorites] = useState<FavoriteItem[]>([])
  const [liveChannels, setLiveChannels] = useState<LiveChannelItem[]>([])
  const [m3uInput, setM3uInput] = useState('')
  const [addingM3u, setAddingM3u] = useState(false)
  const [downloads, setDownloads] = useState<UiDownloadItem[]>([])
  const [localLibrary, setLocalLibrary] = useState<LocalMediaFile[]>([])
  const [libFilter, setLibFilter] = useState<'all' | 'Movie' | 'Series'>('all')
  const [player, setPlayer] = useState(isAndroid ? 'builtin' : 'mpv')
  const [detectedPlayers, setDetectedPlayers] = useState<string[]>(
    isAndroid ? ['builtin'] : ['mpv']
  )
  const [downloadDir, setDownloadDir] = useState('~/Downloads/MovieBox-TUI')
  const [toast, setToast] = useState<string | null>(null)

  // Player prefs + active playback bridge (Android built-in & Desktop MPV/VLC).
  const [playerPrefs, setPlayerPrefs] = useState<PlayerPrefs>(DEFAULT_PLAYER_PREFS)
  const [playerPolling, setPlayerPolling] = useState(false)
  // Desktop embedded player (bundled mpv via IPC): real track list +
  // position, polled while playback runs. Null on Android / idle.
  const [desktopTracks, setDesktopTracks] = useState<DesktopPlayerTracks | null>(null)

  // In-app torrent streaming: true while a torrent stream feeds the
  // player. The ref mirrors the state for the polling interval, which
  // must not restart every time the status updates.
  const [torrentActive, setTorrentActive] = useState(false)
  const [torrentStatus, setTorrentStatus] = useState<TorrentStreamStatus | null>(null)
  const torrentActiveRef = useRef(false)
  // Torrent start: clean 15 s countdown plate (no peers/speed numbers).
  const [torrentStarting, setTorrentStarting] = useState(false)
  const [torrentStartElapsed, setTorrentStartElapsed] = useState(0)
  const torrentStartCancelledRef = useRef(false)
  // Generation tokens: Cancel bumps both, so a late async result from
  // the cancelled start is ignored and can never clear/kill a newer
  // launch. Without this, launchingPlayer stayed true until the
  // backend start returned (minutes), leaving Play/source rows
  // circling and unclickable after Cancel (user glitch 2026-12-12).
  const torrentStartGenRef = useRef(0)
  const launchGenRef = useRef(0)
  const [torrentNextSource, setTorrentNextSource] = useState<string | null>(null)
  const torrentTryAnotherRef = useRef<(() => void) | null>(null)
  // Countdown ended / no peers: clean sorry page with Try again.
  const [torrentStartFailed, setTorrentStartFailed] = useState(false)
  // Countdown hit 0 but the session keeps buffering behind the
  // options screen; "Wait longer" starts another 15 s round.
  const [torrentWaitExpired, setTorrentWaitExpired] = useState(false)
  const [torrentCountdownRound, setTorrentCountdownRound] = useState(0)
  // Background buffering: leaving the countdown (backdrop tap /
  // Browse while waiting) keeps the session buffering; a floating
  // glass circle shows buffering, then expands to "Ready to play".
  // Only explicit Cancel, Stop, or starting another torrent ends it.
  const [torrentBackground, setTorrentBackground] = useState(false)
  const torrentBackgroundRef = useRef(false)
  const [torrentReady, setTorrentReady] = useState(false)
  const [torrentTitle, setTorrentTitle] = useState('')
  const torrentPlayGateRef = useRef<(() => void) | null>(null)
  const setTorrentBackgroundBoth = (v: boolean) => {
    torrentBackgroundRef.current = v
    setTorrentBackground(v)
  }
  // After the stream is ready, hold here while backgrounded until
  // the user taps the Ready pill; foreground plays immediately.
  const awaitTorrentPlayGate = async () => {
    if (!torrentBackgroundRef.current) return
    setTorrentReady(true)
    await new Promise<void>((resolve) => {
      torrentPlayGateRef.current = resolve
    })
    torrentPlayGateRef.current = null
    setTorrentReady(false)
    setTorrentBackgroundBoth(false)
  }
  const torrentRetryRef = useRef<(() => void) | null>(null)
  const torrentSubtitleUrlRef = useRef<string | null>(null)
  // Mid-playback swarm death: sustained 0 peers + 0 speed while the
  // file is incomplete, counted in poll ticks (2 s each).
  const torrentDeadTicksRef = useRef(0)

  // Chunk 3: installed Stremio addons (Settings → Stream Addons).
  const [addons, setAddons] = useState<UiAddon[]>([])
  const [addonsLoading, setAddonsLoading] = useState(false)
  const [debridProvider, setDebridProvider] = useState('realdebrid')
  // The key is held only in this input while the user types it; it is sent
  // once to set_addon_debrid and never stored, logged or toasted.
  const [debridKey, setDebridKey] = useState('')
  // Track 1: Settings sub-screen state + debrid key-screen validation.
  const [settingsView, setSettingsView] = useState<SettingsView>('main')
  const [debridError, setDebridError] = useState<string | null>(null)
  // Downloaded-library totals for the "Storage used" row (loaded when
  // Settings opens; no backend cache command exists, so there is no
  // clear-cache action to wire — see the Storage sub-screen).
  const [storageInfo, setStorageInfo] = useState<{ bytes: number; files: number } | null>(null)
  // Smooth scrolling (Advanced): 'auto' | '60' | 'max'. Applied through
  // the native refresh-rate plugin (PlayerPlugin.kt); on builds without
  // it (desktop) the row hides and Auto stays selected.
  const [refreshRate, setRefreshRateState] = useState<RefreshRateMode>(() => {
    try {
      const v = window.localStorage.getItem(REFRESH_RATE_KEY)
      return v === '60' || v === 'max' ? v : 'auto'
    } catch {
      return 'auto'
    }
  })
  // False on builds without the Android refresh-rate plugin — hides the
  // Smooth scrolling row (desktop has no plugin to call).
  const [refreshRateSupported, setRefreshRateSupported] = useState(true)
  // Bug 4: shown when a magnet has nowhere to go (no torrent app).
  const [magnetNoApp, setMagnetNoApp] = useState(false)
  // One shared confirmation dialog (delete a download/file, download a
  // preview-only copy): destructive or misleading actions are never one
  // accidental tap.
  // Download options sheet: Download never starts at once — the user
  // picks provider / quality / language / size / captions first.
  const [downloadSheetOpen, setDownloadSheetOpen] = useState(false)
  const [downloadPick, setDownloadPick] = useState<{
    key: string
    cand: SwitchCandidate | null
    rel: Release
  } | null>(null)
  const [downloadLang, setDownloadLang] = useState<string | null>(null)
  const [downloadShowAll, setDownloadShowAll] = useState(false)
  const [downloadShowBlocked, setDownloadShowBlocked] = useState(false)
  const [confirmAction, setConfirmAction] = useState<{
    title: string
    body: string
    confirmLabel: string
    onConfirm: () => void
    onCancel?: () => void
  } | null>(null)
  // Episode currently playing, for progress saves on Android.
  const androidTrackRef = useRef<{
    provider: string
    subjectId: string
    season: number
    episode: number
    duration: number
    title: string
  } | null>(null)
  const androidLastSavedRef = useRef(0)
  // Latest handlePlayNextEpisode / handlePlayPrevEpisode for the polling effect.
  const handlePlayNextEpisodeRef = useRef<(() => Promise<void>) | null>(null)
  const handlePlayPrevEpisodeRef = useRef<(() => Promise<void>) | null>(null)

  // Cross-platform in-app updates (see src/components/AppUpdate.tsx).
  // Preview mode (no Tauri runtime) never checks — it just toasts.
  const [autoUpdate, setAutoUpdate] = useState(true)
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null)
  const [updateChecking, setUpdateChecking] = useState(false)
  const [updateDownloading, setUpdateDownloading] = useState(false)
  const [updateProgress, setUpdateProgress] = useState(0)
  const [downloadedUpdatePath, setDownloadedUpdatePath] = useState<string | null>(null)
  const [updateInstalling, setUpdateInstalling] = useState(false)
  const [needsInstallPermission, setNeedsInstallPermission] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<string | null>(null)
  const [updateLastChecked, setUpdateLastChecked] = useState(0)
  const updateAutoCheckedRef = useRef(false)
  // Update notification popup toggle (default on, persisted locally).
  const [updateNotifications, setUpdateNotifications] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(UPDATE_NOTIFICATIONS_KEY) !== 'off'
    } catch {
      return true
    }
  })

  // Tester-only preview channel (preview builds only — the section is
  // hidden entirely unless IS_PREVIEW_BUILD). The token is the tester's
  // GitHub token, saved on-device by the backend; the input below only
  // holds a new token while it is typed.
  const [previewToken, setPreviewToken] = useState<string | null>(null)
  const [previewTokenInput, setPreviewTokenInput] = useState('')
  const [previewTokenSaving, setPreviewTokenSaving] = useState(false)
  const [showTokenInput, setShowTokenInput] = useState(false)
  const [previewInfo, setPreviewInfo] = useState<PreviewBuildInfo | null>(null)
  const [previewChecking, setPreviewChecking] = useState(false)
  const [previewDownloading, setPreviewDownloading] = useState(false)
  const [previewProgress, setPreviewProgress] = useState(0)
  const [downloadedPreviewPath, setDownloadedPreviewPath] = useState<string | null>(null)
  const [previewInstalling, setPreviewInstalling] = useState(false)
  const [previewStatus, setPreviewStatus] = useState<string | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  // Preview-only: lets the tester see the update popup on demand. The
  // real popup never shows on preview builds (stable can't install
  // over a preview), so this renders it with sample data instead.
  const [testUpdatePopup, setTestUpdatePopup] = useState(false)
  // Version whose update notice the user dismissed ("Not now"). Read once
  // from localStorage so the dismissal survives app restarts.
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(DISMISSED_UPDATE_KEY)
    } catch {
      return null
    }
  })

  // Bug 5b: Android system Back trap — one dummy history entry while a
  // layer (search / detail / drawer) is open — plus the previous keyboard
  // state for the collapse-on-keyboard-close effect.
  const backTrapRef = useRef(false)
  const programmaticBackRef = useRef(false)
  const prevKeyboardOpenRef = useRef(false)

  const toastTimerRef = useRef<number | null>(null)
  const showToast = (msg: string) => {
    setToast(msg)
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null
      setToast(null)
    }, 3000)
  }

  // Batch 3: the last-watched title (get_history is newest-first) and the
  // history remove/clear actions. All history surfaces below read the same
  // historyItems state, so removing here stays in sync everywhere.
  const lastWatched = historyItems[0] ?? null

  const handleResumeLast = () => {
    if (!lastWatched) return
    showToast(`Resuming ${lastWatched.title}`)
    openDetail(
      {
        id: {
          provider: (lastWatched.provider as ProviderKind) || 'moviebox',
          value: lastWatched.subject_id,
        },
        title: lastWatched.title,
        media_type: lastWatched.stype === 2 ? 'series' : 'movie',
        year: lastWatched.release_year || null,
        poster_url: lastWatched.cover_url,
        season_count: null,
      },
      lastWatched.season,
      lastWatched.episode,
    )
  }

  const openHistoryEntry = (item: UiHistoryItem) =>
    openDetail(
      {
        id: {
          provider: (item.provider as ProviderKind) || 'moviebox',
          value: item.subject_id,
        },
        title: item.title,
        media_type: item.stype === 2 ? 'series' : 'movie',
        year: item.release_year || null,
        poster_url: item.cover_url,
        season_count: null,
      },
      item.season,
      item.episode,
    )

  const [selectedHistoryKeys, setSelectedHistoryKeys] = useState<string[]>([])

  const historyKeyOf = (h: UiHistoryItem) =>
    `${h.provider}:${h.subject_id}:${h.season}:${h.episode}`

  const toggleHistorySelection = (item: UiHistoryItem) => {
    const k = historyKeyOf(item)
    setSelectedHistoryKeys((prev) =>
      prev.includes(k) ? prev.filter((x) => x !== k) : [...prev, k],
    )
  }

  const startHistorySelection = (item: UiHistoryItem) => {
    const k = historyKeyOf(item)
    setSelectedHistoryKeys((prev) => (prev.includes(k) ? prev : [...prev, k]))
  }

  const deleteSelectedHistory = () => {
    if (selectedHistoryKeys.length === 0) return
    const selectedSet = new Set(selectedHistoryKeys)
    const toRemove = historyItems.filter((h) => selectedSet.has(historyKeyOf(h)))
    setHistoryItems((prev) => prev.filter((h) => !selectedSet.has(historyKeyOf(h))))
    setSelectedHistoryKeys([])
    if (!inTauri) return
    Promise.all(
      toRemove.map((item) =>
        removeHistoryItem(item.provider, item.subject_id, item.season, item.episode),
      ),
    ).catch(() => {
      getHistory().then(setHistoryItems).catch(() => {})
      showToast('Could not remove selected history entries')
    })
  }

  // Delete is select-mode only (long-press a card) — no per-card X,
  // and no clear-all (standing rule).

  // Track mobile viewport & soft keyboard height via visualViewport so the
  // Home search bar slides to the top and results remain visible above the keyboard.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const syncViewport = () => {
      const w = window.innerWidth
      const mobile = w < 640
      setIsMobileViewport(mobile)
      const vv = window.visualViewport
      const vvHeight = vv ? vv.height : window.innerHeight
      const baseline = viewportBaselineRef.current
      if (Math.abs(w - baseline.width) > 40) {
        viewportBaselineRef.current = { width: w, height: Math.max(window.innerHeight, vvHeight) }
      } else {
        baseline.height = Math.max(baseline.height, window.innerHeight, vvHeight)
      }
      if (mobile || isAndroid) {
        const kbOpen = vvHeight < viewportBaselineRef.current.height * 0.8
        setKeyboardOpen(kbOpen)
        setVisualViewportHeight(kbOpen ? Math.round(vvHeight) : null)
      } else {
        setKeyboardOpen(false)
        setVisualViewportHeight(null)
      }
    }
    syncViewport()
    window.addEventListener('resize', syncViewport)
    window.visualViewport?.addEventListener('resize', syncViewport)
    window.visualViewport?.addEventListener('scroll', syncViewport)
    return () => {
      window.removeEventListener('resize', syncViewport)
      window.visualViewport?.removeEventListener('resize', syncViewport)
      window.visualViewport?.removeEventListener('scroll', syncViewport)
    }
  }, [isAndroid])

  // Bug 5a: on Android, pressing Back only hides the keyboard — the input
  // never blurs, so the Home search stayed stretched over an empty screen.
  // When the keyboard closes with an empty query, collapse the search.
  // Same treatment for the Browse search bar (same bug, different input).
  useEffect(() => {
    if (prevKeyboardOpenRef.current && !keyboardOpen) {
      if (!homeQuery.trim() && homeFocused) {
        homeInputRef.current?.blur()
        setHomeFocused(false)
      }
      if (!browseQuery.trim() && browseFocused) {
        browseInputRef.current?.blur()
        setBrowseSearchOpen(false)
      }
    }
    prevKeyboardOpenRef.current = keyboardOpen
  }, [keyboardOpen, homeQuery, homeFocused, browseQuery, browseFocused])

  // Browse search: focus the input as soon as the bar expands (swipe-down
  // or magnifier tap) so the keyboard opens right away — no extra tap.
  // The 180ms wait lets the 0.16s open animation mount the input first.
  useEffect(() => {
    if (!browseSearchOpen) return
    const t = window.setTimeout(() => browseInputRef.current?.focus(), 180)
    return () => window.clearTimeout(t)
  }, [browseSearchOpen])

  // Initial load of settings, favorites, history
  useEffect(() => {
    if (!inTauri) {
      setBrowseItems(mockToCatalog())
      return
    }
    getSettings()
      .then((s) => {
        const allowed = isAndroid ? ['builtin'] : ['mpv', 'vlc']
        const filtered = (s.detected_players ?? []).filter((p) => allowed.includes(p))
        const available = filtered.length > 0 ? filtered : isAndroid ? ['builtin'] : []
        const fallback = isAndroid
          ? 'builtin'
          : available.includes('mpv')
            ? 'mpv'
            : available[0] ?? 'mpv'
        setPlayer(allowed.includes(s.default_player) ? s.default_player : fallback)
        setDetectedPlayers(available)
        setDownloadDir(s.download_dir)
        if (s.active_provider) {
          setProvider(
            PROVIDERS.some((p) => p.id === s.active_provider)
              ? (s.active_provider as ProviderKind)
              : 'moviebox',
          )
        }
        setAutoUpdate(s.auto_update ?? true)
        setUpdateLastChecked(s.last_update_check ?? 0)
        setAutoSwitch(s.auto_switch ?? true)
      })
      .catch(() => {})
    getPlayerPrefs()
      .then(setPlayerPrefs)
      .catch(() => {})
    getFavorites()
      .then(setFavorites)
      .catch(() => {})
    getHistory()
      .then(setHistoryItems)
      .catch(() => {})
  }, [inTauri])

  // All sources, eagerly — but searched ONCE per opened title/episode
  // and saved in alternativesCacheRef. Switching source/provider must
  // never re-search: this effect re-runs when streamsLoading toggles
  // during a switch-path loadStreams, and the cache/in-flight guards
  // make those re-runs no-ops that just repaint the saved list.
  // (Before, every streamsLoading toggle cleared + refetched
  // findAlternatives, so switching looked like a fresh source search.)
  useEffect(() => {
    if (!details || !inTauri) return
    const key = alternativesKey(
      details.id.provider,
      details.id.value,
      selectedSeason,
      selectedEpisode,
    )
    alternativesKeyRef.current = key
    const cached = alternativesCacheRef.current.get(key)
    if (cached) {
      setDrawerAlternatives(cached.candidates)
      setPinnedProvider(cached.pin)
      setDrawerAltLoading(false)
      return
    }
    if (streamsLoading || alternativesInFlightRef.current.has(key)) return
    alternativesInFlightRef.current.add(key)
    const gen = alternativesGenRef.current
    setDrawerAltLoading(true)
    const { title, year, media_type: mediaType } = details
    Promise.all([
      findAlternatives(title, year, mediaType, selectedSeason, selectedEpisode),
      getProviderPin(title, year, mediaType).catch(() => null),
    ])
      .then(([found, pin]) => {
        if (gen !== alternativesGenRef.current) return
        // Keep every candidate; providerOptions filters out whichever
        // provider is currently serving, so switching keeps the old
        // provider in the list.
        alternativesCacheRef.current.set(key, { candidates: found, pin })
        if (alternativesKeyRef.current === key) {
          setDrawerAlternatives(found)
          setPinnedProvider(pin)
        }
      })
      .catch(() => {})
      .finally(() => {
        alternativesInFlightRef.current.delete(key)
        if (gen === alternativesGenRef.current && alternativesKeyRef.current === key) {
          setDrawerAltLoading(false)
        }
      })
    // Title/episode identity only: servedBy changes on an in-place
    // source pick and must not refetch (or clear) the compare list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    details?.id.provider,
    details?.id.value,
    details?.title,
    details?.year,
    details?.media_type,
    selectedSeason,
    selectedEpisode,
    streamsLoading,
    inTauri,
  ])

  // While a torrent starts, tick the 15 s countdown. The backend
  // keeps buffering past 0 (Wait longer / background pill), so this
  // timer only drives the plate, never the session.
  useEffect(() => {
    if (!torrentStarting) return
    setTorrentWaitExpired(false)
    setTorrentStartElapsed(0)
    const startedAt = Date.now()
    const tickTimer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000)
      setTorrentStartElapsed(elapsed)
      if (elapsed >= 15) {
        // Countdown over: show options, but keep the session
        // buffering behind them so Wait longer truly resumes.
        setTorrentWaitExpired(true)
      }
    }, 250)
    return () => clearInterval(tickTimer)
  }, [torrentStarting, torrentCountdownRound])

  const cancelTorrentStart = () => {
    torrentStartCancelledRef.current = true
    torrentStartGenRef.current += 1
    launchGenRef.current += 1
    setTorrentBackgroundBoth(false)
    setTorrentReady(false)
    torrentPlayGateRef.current?.()
    torrentPlayGateRef.current = null
    setTorrentWaitExpired(false)
    setTorrentStartFailed(false)
    setTorrentStarting(false)
    // Reset the launch lock NOW, not when the in-flight backend
    // start eventually returns — rows/Play must be clickable again
    // immediately after Cancel.
    launchingPlayerRef.current = false
    setLaunchingPlayer(false)
    void stopTorrentStream().catch(() => {})
  }

  // Per-title pin ("Always use X for this title", design §5).
  const handleTogglePin = async (candidate: SwitchCandidate) => {
    if (!details) return
    try {
      if (pinnedProvider === candidate.provider) {
        await clearProviderPin(details.title, details.year, details.media_type)
        setPinnedProvider(null)
        const entry = alternativesKeyRef.current
          ? alternativesCacheRef.current.get(alternativesKeyRef.current)
          : undefined
        if (entry) entry.pin = null
      } else {
        await setProviderPin(
          details.title,
          details.year,
          details.media_type,
          candidate.provider,
        )
        setPinnedProvider(candidate.provider)
        const entry = alternativesKeyRef.current
          ? alternativesCacheRef.current.get(alternativesKeyRef.current)
          : undefined
        if (entry) entry.pin = candidate.provider
      }
    } catch (e) {
      showToast(String(e))
    }
  }

  // Active player bridge: poll the backend every 2s while Android built-in
  // or Desktop MPV/VLC is running. On Android, saves progress every 10s;
  // on Desktop, refreshes history on exit and handles MPV auto-next.
  useEffect(() => {
    if (!playerPolling || !selectedCatalog) return
    let cancelled = false
    let inFlight = false
    const timer = setInterval(() => {
      if (inFlight || cancelled) return
      inFlight = true
      getPlayerState()
        .then((st) => {
          if (cancelled) return
          // Save progress with the REAL duration the player reports.
          // (Before: duration was hardcoded 0, so duration_seconds
          // stayed null and Continue Watching could never fill.)
          const saveProgress = (force: boolean) => {
            if (!isAndroid) return
            const track = androidTrackRef.current
            if (!track || st.position_seconds <= 0) return
            const knownDuration = st.duration_seconds > 0 ? st.duration_seconds : track.duration
            const durationNewlyKnown = track.duration <= 0 && knownDuration > 0
            if (
              !force &&
              !durationNewlyKnown &&
              Math.abs(st.position_seconds - androidLastSavedRef.current) < 10
            ) {
              return
            }
            track.duration = knownDuration
            androidLastSavedRef.current = st.position_seconds
            saveWatchProgress(
              track.provider,
              track.subjectId,
              track.season,
              track.episode,
              st.position_seconds,
              knownDuration,
              track.title,
            )
              .then(() => {
                if (force) getHistory().then(setHistoryItems).catch(() => {})
              })
              .catch(() => {})
          }
          if (st.next_requested) {
            saveProgress(true)
            setPlayerPolling(false)
            void stopTorrentIfActive()
            if (!isAndroid) {
              getHistory().then(setHistoryItems).catch(() => {})
            }
            handlePlayNextEpisodeRef.current?.()
          } else if (st.prev_requested) {
            saveProgress(true)
            setPlayerPolling(false)
            void stopTorrentIfActive()
            handlePlayPrevEpisodeRef.current?.()
          } else if (st.closed) {
            // Player backed out: final save (with duration), refresh
            // the shelf, stop polling and stop the torrent.
            saveProgress(true)
            setPlayerPolling(false)
            void stopTorrentIfActive()
            if (!isAndroid) {
              getHistory().then(setHistoryItems).catch(() => {})
            }
          } else if (st.ended && !st.auto_next_pending) {
            saveProgress(true)
            setPlayerPolling(false)
            void stopTorrentIfActive()
            if (!isAndroid) {
              getHistory().then(setHistoryItems).catch(() => {})
            }
          } else if (isAndroid && st.position_seconds > 0) {
            saveProgress(false)
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false
        })
      // While a torrent stream feeds the player, poll
      // its download progress for the status line on the detail page
      // (the player itself is a separate Android activity, so the
      // frontend can't overlay onto it).
      if (torrentActiveRef.current) {
        getTorrentStreamStatus()
          .then((st) => {
            setTorrentStatus(st)
            const incomplete =
              st.file_size_bytes !== null &&
              st.downloaded_bytes < st.file_size_bytes
            if (st.active && incomplete && st.peers_connected === 0 && st.download_speed_bps === 0) {
              torrentDeadTicksRef.current += 1
              if (torrentDeadTicksRef.current >= 30) {
                // ~60 s with nobody sharing mid-playback: stop the
                // torrent behind the error and offer another source
                // on the detail page (visible when player closes).
                torrentDeadTicksRef.current = 0
                void stopTorrentIfActive()
                // Sorry page alone says it — no duplicate toast.
                setTorrentStartFailed(true)
              }
            } else {
              torrentDeadTicksRef.current = 0
            }
          })
          .catch(() => {})
      }
      if (!isAndroid) {
        getDesktopTracks()
          .then((t) => setDesktopTracks(t.running ? t : null))
          .catch(() => {})
      }
    }, 2000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [playerPolling, selectedCatalog, isAndroid])

  // Never leave player polling running after the detail view closes.
  // Closing the detail also stops any torrent stream (its cache is
  // deleted with it) so a stream never keeps running unseen.
  useEffect(() => {
    if (!selectedCatalog) {
      setPlayerPolling(false)
      if (torrentActiveRef.current) void stopTorrentIfActive()
    }
  }, [selectedCatalog])

  // Auto-check for app updates once on open (when auto-update is on).
  // Throttled to once every 6h by the backend unless forced from Settings.
  useEffect(() => {
    if (!inTauri || !autoUpdate || updateAutoCheckedRef.current) return
    updateAutoCheckedRef.current = true
    checkAppUpdate(false)
      .then((info) => {
        setUpdateInfo(info)
        setUpdateLastChecked(info.checked_at)
      })
      .catch(() => {})
  }, [inTauri, autoUpdate])

  // Browse is one merged feed: every enabled provider together,
  // balanced round-robin, duplicates merged (backend). The Anime
  // section is the same merge over each provider's real anime
  // source. Both feeds load once and stay cached while swiping
  // between sections; the search provider switcher is unaffected.
  useEffect(() => {
    if (page !== 'browse') return
    if (!inTauri) {
      if (!browseLoadedRef.current) {
        browseLoadedRef.current = true
        setBrowseItems(mockToCatalog())
        setBrowseHasMore(false)
        setAnimeItems(mockToCatalog())
        setAnimeLoaded(true)
        setAnimeHasMore(false)
      }
      return
    }
    let cancelled = false
    const STALE_MS = 30 * 60 * 1000
    if (browseFilter === 'anime') {
      if (animeLoaded && Date.now() - animeLoadedAtRef.current < STALE_MS) return
      if (animeLoaded) setAnimeLoaded(false)
      setAnimeLoading(true)
      setAnimeNotice(null)
      getMergedBrowseCatalog(1, true)
        .then((items) => {
          if (cancelled) return
          setAnimeItems(items)
          setAnimePage(1)
          setAnimeHasMore(items.length > 0)
          setAnimeLoaded(true)
          animeLoadedAtRef.current = Date.now()
        })
        .catch((e) => {
          if (cancelled) return
          setAnimeItems([])
          setAnimeHasMore(false)
          setAnimeLoaded(true)
          setAnimeNotice(String(e))
        })
        .finally(() => {
          if (!cancelled) setAnimeLoading(false)
        })
    } else if (
      !browseLoadedRef.current ||
      Date.now() - browseLoadedAtRef.current >= STALE_MS
    ) {
      browseLoadedRef.current = true
      setBrowseLoading(true)
      setBrowseNotice(null)
      getMergedBrowseCatalog(1, false)
        .then((items) => {
          if (cancelled) return
          setBrowseItems(items)
          setBrowsePage(1)
          setBrowseHasMore(items.length > 0)
          browseLoadedAtRef.current = Date.now()
        })
        .catch((e) => {
          if (cancelled) return
          browseLoadedRef.current = false
          setBrowseItems([])
          setBrowseHasMore(false)
          setBrowseNotice(String(e))
        })
        .finally(() => {
          if (!cancelled) setBrowseLoading(false)
        })
    }
    return () => {
      cancelled = true
    }
  }, [page, browseFilter, animeLoaded, inTauri])

  // One-time swipe hint for new users + per-section scroll restore.
  useEffect(() => {
    if (page !== 'browse') return
    try {
      if (!localStorage.getItem('moviebox_browse_swipe_hint_seen_v2')) {
        setShowSwipeHint(true)
      }
    } catch {
      // ignore
    }
    const saved = browseScrollRef.current[browseFilter] ?? 0
    const raf = requestAnimationFrame(() => {
      document.querySelector('main')?.scrollTo({ top: saved })
    })
    return () => cancelAnimationFrame(raf)
  }, [page, browseFilter])

  // Load the next merged page for the current feed (All or Anime).
  // Stops when a page comes back empty or repeats what we have.
  const loadMoreBrowse = () => {
    const anime = browseFilter === 'anime'
    if (browseLoadingMore || !(anime ? animeHasMore : browseHasMore)) return
    const nextPage = (anime ? animePage : browsePage) + 1
    setBrowseLoadingMore(true)
    getMergedBrowseCatalog(nextPage, anime)
      .then((items) => {
        const setItems = anime ? setAnimeItems : setBrowseItems
        const setHasMore = anime ? setAnimeHasMore : setBrowseHasMore
        setItems((prev) => {
          const seen = new Set(
            prev.map((i) => `${i.id.provider}:${i.id.value}:${i.title.toLowerCase()}`),
          )
          const fresh = items.filter(
            (i) => !seen.has(`${i.id.provider}:${i.id.value}:${i.title.toLowerCase()}`),
          )
          if (fresh.length === 0) setHasMore(false)
          return [...prev, ...fresh]
        })
        if (items.length === 0) setHasMore(false)
        else if (anime) setAnimePage(nextPage)
        else setBrowsePage(nextPage)
      })
      .catch((e) => showToast(String(e)))
      .finally(() => setBrowseLoadingMore(false))
  }

  // Design change: no Featured rows on Home — the row and its fetch are
  // gone, so Home is just the logo and the search bar.

  // Load page-specific live data
  useEffect(() => {
    if (!inTauri) return
    if (page === 'history' || page === 'settings') {
      if (page === 'history') setHistoryLoading(true)
      getHistory()
        .then(setHistoryItems)
        .catch(() => {})
        .finally(() => setHistoryLoading(false))
    }
    if (page === 'live' || (page === 'browse' && browseFilter === 'live')) {
      getLiveChannels()
        .then(setLiveChannels)
        .catch(() => {})
    }
    if (page === 'downloads') {
      getDownloads()
        .then(setDownloads)
        .catch(() => {})
      getDownloadedLibrary()
        .then(setLocalLibrary)
        .catch(() => {})
      const timer = setInterval(() => {
        getDownloads()
          .then((list) => {
            setDownloads(list)
            if (list.some((d) => d.status === 'Completed')) {
              getDownloadedLibrary().then(setLocalLibrary).catch(() => {})
            }
          })
          .catch(() => {})
      }, 1500)
      return () => clearInterval(timer)
    }
  }, [page, browseFilter, inTauri])

  const executeHomeSearch = (rawQuery: string) => {
    const q = rawQuery.trim()
    if (!q) {
      homeSearchSeqRef.current += 1
      setHomeResults([])
      setHomeSearching(false)
      return
    }
    if (!inTauri) {
      setHomeResults(
        mockToCatalog().filter((m) => m.title.toLowerCase().includes(q.toLowerCase())),
      )
      setHomeSearching(false)
      return
    }
    const seq = ++homeSearchSeqRef.current
    setHomeSearching(true)
    searchMedia(q, searchProvider === 'all' ? undefined : searchProvider)
      .then((res) => {
        if (seq === homeSearchSeqRef.current) setHomeResults(res)
      })
      .catch((e) => {
        if (seq === homeSearchSeqRef.current) showToast(String(e))
      })
      .finally(() => {
        if (seq === homeSearchSeqRef.current) setHomeSearching(false)
      })
  }

  // Debounced Home search with stale-response cancellation
  useEffect(() => {
    if (homeDebounceRef.current !== null) {
      window.clearTimeout(homeDebounceRef.current)
      homeDebounceRef.current = null
    }
    const q = homeQuery.trim()
    if (!q) {
      homeSearchSeqRef.current += 1
      setHomeResults([])
      setHomeSearching(false)
      return
    }
    if (!inTauri) {
      executeHomeSearch(q)
      return
    }
    // Same unified search as Browse — no local-catalog shortcut, or the
    // two pages would show different results for the same query.
    setHomeResults([])
    setHomeSearching(true)
    homeDebounceRef.current = window.setTimeout(() => {
      homeDebounceRef.current = null
      executeHomeSearch(q)
    }, 350)
    return () => {
      if (homeDebounceRef.current !== null) {
        window.clearTimeout(homeDebounceRef.current)
        homeDebounceRef.current = null
      }
    }
  }, [homeQuery, inTauri, searchProvider])

  useEffect(() => {
    setHomeIndex(0)
  }, [homeQuery, homeResults])

  useEffect(() => {
    const el = homeListRef.current?.children[homeIndex] as HTMLElement | undefined
    el?.scrollIntoView({ block: 'nearest' })
  }, [homeIndex])

  // Browse search: identical unified all-sources search to Home.
  useEffect(() => {
    const q = browseQuery.trim()
    if (!q) {
      browseSearchSeqRef.current += 1
      setBrowseSearchResults([])
      setBrowseSearching(false)
      return
    }
    if (!inTauri) {
      setBrowseSearchResults(
        mockToCatalog().filter((m) => m.title.toLowerCase().includes(q.toLowerCase())),
      )
      setBrowseSearching(false)
      return
    }
    const seq = ++browseSearchSeqRef.current
    setBrowseSearchResults([])
    setBrowseSearching(true)
    const timer = window.setTimeout(() => {
      searchMedia(q, searchProvider === 'all' ? undefined : searchProvider)
        .then((res) => {
          if (seq === browseSearchSeqRef.current) setBrowseSearchResults(res)
        })
        .catch((e) => {
          if (seq === browseSearchSeqRef.current) showToast(String(e))
        })
        .finally(() => {
          if (seq === browseSearchSeqRef.current) setBrowseSearching(false)
        })
    }, 350)
    return () => window.clearTimeout(timer)
  }, [browseQuery, inTauri, searchProvider])

  // Debounced Cmd+K search with stale-response cancellation
  useEffect(() => {
    if (!cmdOpen) return
    const q = cmdQuery.trim()
    if (!q) {
      cmdSearchSeqRef.current += 1
      setCmdResults(browseItemsRef.current.slice(0, 10))
      setCmdSearching(false)
      return
    }
    if (!inTauri) {
      setCmdResults(
        mockToCatalog().filter((m) => m.title.toLowerCase().includes(q.toLowerCase())),
      )
      return
    }
    const seq = ++cmdSearchSeqRef.current
    setCmdSearching(true)
    const timer = setTimeout(() => {
      searchMedia(q, searchProvider === 'all' ? undefined : searchProvider)
        .then((res) => {
          if (seq === cmdSearchSeqRef.current) setCmdResults(res)
        })
        .catch(() => {})
        .finally(() => {
          if (seq === cmdSearchSeqRef.current) setCmdSearching(false)
        })
    }, 300)
    return () => clearTimeout(timer)
  }, [cmdQuery, cmdOpen, inTauri, searchProvider])

  useEffect(() => {
    setCmdIndex(0)
  }, [cmdQuery, cmdOpen])

  const closeDetail = () => {
    detailSeqRef.current += 1
    streamSeqRef.current += 1
    setDetailsLoading(false)
    setStreamsLoading(false)
    setPickerOpen(null)
    setSelectedCatalog(null)
    // Going back drops the saved sources: reopening the title
    // searches all sources fresh.
    alternativesCacheRef.current.clear()
    alternativesInFlightRef.current.clear()
    alternativesGenRef.current += 1
    alternativesKeyRef.current = null
    setAlternatives([])
    setDrawerAlternatives([])
    setDrawerAltLoading(false)
    setPinnedProvider(null)
  }

  // Apply one getEpisodeStreams response to stream state: releases,
  // serving provider (+ id), provenance, pending confirm and §6 state.
  // The explicit full-length pick is the guard from §7 step 1.
  const applyStreamsResponse = (
    res: Awaited<ReturnType<typeof getEpisodeStreams>>,
    prov: string,
    id: string,
  ) => {
    const served = (res.served_by ?? prov) as ProviderKind
    setServedBy(served)
    setServedId(res.served_id ?? id)
    setReleases(res.releases)
    setSubtitles(res.subtitles)
    setSelectedRelease(pickRelease(res.releases))
    setSelectedSubtitle(res.subtitles[0] ?? null)
    setAlternatives(res.alternatives ?? [])
    setPendingCandidate(res.pending_candidate ?? null)
    setNoProvider(res.no_provider ?? null)
    setSwitchedFrom((res.switched_from as ProviderKind | null) ?? null)
    setSwitchReason((res.switch_reason as string | null) ?? null)
    // A landed switch clears the transient status line — the plain-words
    // banner below the action row carries it from here.
    if (res.switched_from) setSwitchNote(null)
  }

  // After the user rejects an ambiguous match ("No, keep looking"), move
  // on: a confident full-length alternative plays, else the next ambiguous
  // one asks, else the §6 not-found state.
  const advanceAfterRejection = (alts: SwitchCandidate[]) => {
    const rejected = rejectedCandidatesRef.current
    const remaining = alts.filter(
      (c) => !rejected.has(`${c.provider}:${c.details.id.value}`),
    )
    const confident = remaining.find(
      (c) => c.confidence >= 0.9 && c.releases.some((r) => !isPreviewRelease(r)),
    )
    if (confident && details) {
      const siblings = details.dubs.map((x) => x.subject_id)
      void loadStreams(confident.provider, confident.details.id.value, selectedSeason, selectedEpisode, siblings, {
        title: details.title,
        year: details.year,
        mediaType: details.media_type,
        autoSwitch: false,
      })
      return
    }
    const nextAsk = remaining.find((c) => c.confidence >= 0.7)
    if (nextAsk) {
      setPendingCandidate(nextAsk)
      setAlternatives(remaining)
      return
    }
    setPendingCandidate(null)
    setNoProvider({
      checked: [
        ...(details ? [details.id.provider] : []),
        ...alts.map((c) => c.provider),
      ].filter((v, i, a) => a.indexOf(v) === i),
      preview_only: false,
      unreachable: [],
      unchecked: [],
    })
  }

  const loadStreams = async (
    prov: string,
    id: string,
    season: number,
    episode: number,
    siblings: string[],
    opts: {
      title?: string | null
      year?: string | null
      mediaType?: string | null
      autoSwitch?: boolean | null
    } = {},
  ) => {
    if (!inTauri) return
    const seq = ++streamSeqRef.current
    setStreamsLoading(true)
    setReleases([])
    setSubtitles([])
    setSelectedRelease(null)
    setPreviewAcked(false)
    setSelectedSubtitle(null)
    setServedBy(prov as ProviderKind)
    setServedId(id)
    setSwitchedFrom(null)
    setSwitchReason(null)
    setSwitchNote(null)
    // Saved sources for this title+episode stay put while switching
    // (no empty flicker, no re-search). Only a cache miss — first
    // open or a different episode — clears the list for a fresh one.
    const savedSources = details
      ? alternativesCacheRef.current.get(
          alternativesKey(details.id.provider, details.id.value, season, episode),
        )
      : undefined
    if (savedSources) {
      setDrawerAlternatives(savedSources.candidates)
      setPinnedProvider(savedSources.pin)
      setDrawerAltLoading(false)
    } else {
      setAlternatives([])
      setDrawerAlternatives([])
    }
    setPendingCandidate(null)
    setNoProvider(null)
    // Live §4 status line: the backend emits the §1 trigger first ("Only
    // a 15-min preview on MovieBox — checking other providers…"), then one
    // event per provider tried ("Checking Dramachi…").
    let unlistenTrigger: (() => void) | null = null
    let unlistenProgress: (() => void) | null = null
    try {
      unlistenTrigger = await listen<{ reason: string; from: string }>(
        'provider-switch-trigger',
        (event) => {
          const fromLabel = providerLabel(event.payload.from)
          setSwitchNote(
            event.payload.reason === 'preview_only'
              ? `Only a 15-min preview on ${fromLabel} — checking other providers…`
              : event.payload.reason === 'preferred_unreachable'
                ? `Couldn't reach ${fromLabel} — checking other providers…`
                : `No streams on ${fromLabel} — checking other providers…`,
          )
        },
      )
      unlistenProgress = await listen<string>('provider-switch-progress', (event) => {
        setSwitchNote(`Checking ${providerLabel(event.payload)}…`)
      })
      const res = await getEpisodeStreams(prov, id, season, episode, siblings, {
        title: opts.title ?? details?.title ?? selectedCatalog?.title ?? null,
        year: opts.year ?? details?.year ?? selectedCatalog?.year ?? null,
        mediaType: opts.mediaType ?? details?.media_type ?? selectedCatalog?.media_type ?? null,
        autoSwitch: opts.autoSwitch ?? autoSwitch,
      })
      if (seq !== streamSeqRef.current) return
      applyStreamsResponse(res, prov, id)
      // A rejected candidate must never be offered again: if the backend
      // returned the same one (e.g. after Retry), advance past it.
      if (res.pending_candidate) {
        const key = `${res.pending_candidate.provider}:${res.pending_candidate.details.id.value}`
        if (rejectedCandidatesRef.current.has(key)) {
          advanceAfterRejection(res.alternatives ?? [])
        }
      }
    } catch (e) {
      if (seq === streamSeqRef.current) showToast(String(e))
    } finally {
      unlistenTrigger?.()
      unlistenProgress?.()
      if (seq === streamSeqRef.current) {
        setStreamsLoading(false)
        // The transient status line ends with the load — a landed switch
        // is carried by the plain-words banner, a pending match by the
        // confirm box, a failure by the §6 state.
        setSwitchNote(null)
      }
    }
  }

  const openDetail = async (item: CatalogItem, initialSeason?: number, initialEpisode?: number) => {
    const detailSeq = ++detailSeqRef.current
    streamSeqRef.current += 1
    setHomeFocused(false)
    homeInputRef.current?.blur()
    setSelectedCatalog(item)
    setDetails(null)
    setReleases([])
    setSubtitles([])
    setSelectedRelease(null)
    setSelectedSubtitle(null)
    setStreamsLoading(false)
    setDrawerOpen(false)
    setPickerOpen(null)
    setCmdOpen(false)
    setServedBy(item.id.provider)
    setServedId(item.id.value)
    setSwitchedFrom(null)
    setSwitchReason(null)
    setSwitchNote(null)
    setAlternatives([])
    setPendingCandidate(null)
    setNoProvider(null)
    setDrawerAlternatives([])
    setPinnedProvider(null)
    // Fresh open = fresh all-sources search, even for the same title.
    alternativesCacheRef.current.clear()
    alternativesInFlightRef.current.clear()
    alternativesGenRef.current += 1
    alternativesKeyRef.current = null
    setDrawerAltLoading(false)

    if (!inTauri) {
      setDetailsLoading(false)
      const mock = MOCK_MEDIA.find((m) => m.id === item.id.value) ?? MOCK_MEDIA[0]
      setDetails({
        id: item.id,
        title: item.title,
        media_type: item.media_type,
        year: item.year,
        description: mock.synopsis,
        tagline: mock.tagline,
        imdb_rating: mock.rating,
        director: null,
        stars: null,
        prints: null,
        audios: null,
        poster_url: item.poster_url,
        duration: mock.duration,
        genres: mock.genres,
        seasons: [],
        dubs: [],
      })
      return
    }

    setDetailsLoading(true)
    try {
      const d = await getMediaDetails(item.id.provider, item.id.value)
      if (detailSeq !== detailSeqRef.current) return
      setDetails(d)
      const isSeries = d.media_type === 'series' || d.seasons.length > 0
      const matchedSeason =
        isSeries && initialSeason !== undefined
          ? d.seasons.find((s) => s.number === initialSeason)
          : undefined
      const se = isSeries ? (matchedSeason?.number ?? d.seasons[0]?.number ?? 1) : 0
      const activeSeasonObj = isSeries
        ? d.seasons.find((s) => s.number === se) ?? d.seasons[0]
        : undefined
      const matchedEp =
        isSeries && initialEpisode !== undefined
          ? activeSeasonObj?.episodes.find((e) => e.number === initialEpisode)
          : undefined
      const ep = isSeries
        ? (matchedEp?.number ?? activeSeasonObj?.episodes[0]?.number ?? 1)
        : 0
      setSelectedSeason(se)
      setSelectedEpisode(ep)
      const siblings = d.dubs.map((x) => x.subject_id)
      loadStreams(d.id.provider, d.id.value, se, ep, siblings, {
        title: d.title,
        year: d.year,
        mediaType: d.media_type,
      })
    } catch (e) {
      if (detailSeq === detailSeqRef.current) showToast(String(e))
    } finally {
      if (detailSeq === detailSeqRef.current) setDetailsLoading(false)
    }
  }

  const handleEpisodeSelect = (se: number, ep: number) => {
    if (!details) return
    setSelectedSeason(se)
    setSelectedEpisode(ep)
    const siblings = details.dubs.map((x) => x.subject_id)
    // Episode changes re-run the switch per episode (§1 series nuance):
    // S01E01 can be full-length on MovieBox while S01E03 is preview-only.
    loadStreams(details.id.provider, details.id.value, se, ep, siblings, {
      title: details.title,
      year: details.year,
      mediaType: details.media_type,
    })
  }

  // Manual fallback (auto-switch OFF): the countermeasures Option 2
  // button. Finds the best full-length match elsewhere and plays it from
  // there; an ambiguous match asks inline instead of auto-playing.
  const handleTryAnotherProvider = async () => {
    if (!details || !inTauri) return
    setStreamsLoading(true)
    setSwitchNote('Checking other providers…')
    try {
      // Reuse the saved all-sources results for this title when we
      // already searched them; only search if there is no saved list.
      const saved = alternativesKeyRef.current
        ? alternativesCacheRef.current.get(alternativesKeyRef.current)
        : undefined
      const found =
        saved?.candidates ??
        (await findAlternatives(
          details.title,
          details.year,
          details.media_type,
          selectedSeason,
          selectedEpisode,
        ))
      const full =
        found.find(
          (c) => c.confidence >= 0.9 && c.releases.some((r) => !isPreviewRelease(r)),
        ) ?? found.find((c) => c.releases.some((r) => !isPreviewRelease(r)))
      if (full) {
        const siblings = details.dubs.map((x) => x.subject_id)
        await loadStreams(full.provider, full.details.id.value, selectedSeason, selectedEpisode, siblings, {
          title: details.title,
          year: details.year,
          mediaType: details.media_type,
          autoSwitch: false,
        })
        return
      }
      const ask = found.find((c) => c.confidence >= 0.7)
      if (ask) {
        setPendingCandidate(ask)
        setAlternatives(found)
        return
      }
      // findAlternatives walks MovieBox + Dramachi + 4KHDHub in the
      // default config (Addons only when a stream addon is installed).
      setNoProvider({
        checked: ['moviebox', 'fourkhdhub', 'dramachi'],
        preview_only: false,
        unreachable: [],
        unchecked: [],
      })
    } catch (e) {
      showToast(String(e))
    } finally {
      setStreamsLoading(false)
      setSwitchNote(null)
    }
  }

  // Next episode in the flat season/episode list (reused by handlePlayNextEpisode).
  const getAdjacentEpisode = (offset: 1 | -1, se?: number, ep?: number) => {
    const curSe = se ?? selectedSeason
    const curEp = ep ?? selectedEpisode
    const flat: { se: number; ep: number }[] = []
    for (const s of activeSeasons) {
      for (const e of s.episodes) flat.push({ se: s.number, ep: e.number })
    }
    const idx = flat.findIndex((x) => x.se === curSe && x.ep === curEp)
    const targetIdx = idx + offset
    return idx >= 0 && targetIdx >= 0 && targetIdx < flat.length ? flat[targetIdx] : null
  }

  const getNextEpisode = (se?: number, ep?: number) => getAdjacentEpisode(1, se, ep)
  const getPrevEpisode = (se?: number, ep?: number) => getAdjacentEpisode(-1, se, ep)

  // Resume position from history: only when past a minute and not nearly done.
  const computeResumeSeconds = (
    prov: string,
    id: string,
    se: number,
    ep: number,
  ): number | undefined => {
    const hit = historyItems.find(
      (h) => h.provider === prov && h.subject_id === id && h.season === se && h.episode === ep,
    )
    if (hit && hit.progress_seconds > 60 && hit.percent < 90) return hit.progress_seconds
    return undefined
  }

  // Open an external link, saying plainly when it can't open. The old
  // `void openExternalUrl(...)` call sites swallowed the rejection, so a
  // broken link (Settings → GitHub) looked like a dead button.
  const openLink = async (url: string) => {
    try {
      await openExternalUrl(url)
    } catch {
      showToast('Could not open that link — no app on this device can open it')
    }
  }

  // Bug 4: open a magnet in a torrent app; when none is installed, show
  // the install dialog (one-tap free LibreTorrent) instead of a bare toast.
  const handleOpenMagnet = async (magnet: string) => {
    try {
      showToast(await openMagnet(magnet))
    } catch (e) {
      if (String(e).includes('No torrent app installed')) setMagnetNoApp(true)
      else showToast(String(e))
    }
  }

  // Stop the active in-app torrent stream (if any) and delete everything
  // it downloaded. Safe to call when nothing is streaming.
  const stopTorrentIfActive = async () => {
    if (!torrentActiveRef.current) return
    torrentActiveRef.current = false
    setTorrentActive(false)
    setTorrentStatus(null)
    try {
      await stopTorrentStream()
    } catch {
      /* already stopped — nothing to clean up */
    }
  }

  // Start a magnet as an in-app stream and return its local stream URL,
  // or null when it fell back to the external torrent app. Size gate: a
  // torrent can eat a mobile-data plan in minutes, so huge files are
  // Wi-Fi-only — but a mobile-friendly file (2–5 GB) may stream over
  // mobile data. Unknown size counts as huge (can't prove it's small).
  // On mobile data with a big file, or when the in-app stream can't
  // start, the magnet opens in a torrent app instead — the old
  // behaviour, never a dead end.
  // Large-file mobile-data note: a small quiet toast only — never a
  // dialog, never blocks. Over 3 GB on mobile data; Wi-Fi, unknown
  // network, unknown size, or 3 GB and under stays silent.
  const notifyLargeOnMobileData = (sizeBytes: number | null) => {
    const WARN_BYTES = 3 * 1024 * 1024 * 1024
    if (!isAndroid || sizeBytes === null || sizeBytes <= WARN_BYTES) return
    void getNetworkType().then((type) => {
      if (type === 'cellular') {
        showToast(`Mobile data · ${formatBytes(sizeBytes)} file`)
      }
    })
  }

  const startInAppTorrent = async (
    magnet: string,
    sizeBytes: number | null,
    choice?: {
      fileIdx?: number | null
      season?: number | null
      episode?: number | null
      durationSeconds?: number | null
      resumeSeconds?: number | null
    },
  ) => {
    if (!inTauri) return null
    const smallEnoughForMobileData =
      sizeBytes !== null && sizeBytes <= MOBILE_FRIENDLY_MAX_BYTES
    try {
      if (!(await isWifiConnected()) && !smallEnoughForMobileData) {
        showToast(
          sizeBytes !== null
            ? `This file is ${formatBytes(sizeBytes)} — big files need Wi-Fi. Opening in a torrent app instead`
            : 'Torrent streaming needs Wi-Fi — opening in a torrent app instead',
        )
        await handleOpenMagnet(magnet)
        return null
      }
    } catch {
      if (!smallEnoughForMobileData) {
        showToast('Could not check Wi-Fi — opening in a torrent app instead')
        await handleOpenMagnet(magnet)
        return null
      }
    }
    torrentStartCancelledRef.current = false
    const startGen = ++torrentStartGenRef.current
    setTorrentStartFailed(false)
    setTorrentReady(false)
    setTorrentBackgroundBoth(false)
    setTorrentTitle(details?.title ?? '')
    setTorrentStarting(true)
    try {
      const info = await startTorrentStream(magnet, choice)
      if (startGen !== torrentStartGenRef.current) {
        // Cancelled (and possibly superseded by a newer start):
        // ignore this late result. Only stop the backend if no
        // newer start owns the session now.
        if (torrentStartCancelledRef.current) {
          void stopTorrentStream().catch(() => {})
        }
        return null
      }
      // Countdown plate stays up until the caller launches the
      // player and clears it — no silent gap.
      return info
    } catch (e) {
      if (startGen !== torrentStartGenRef.current) return null
      setTorrentStarting(false)
      if (torrentStartCancelledRef.current) return null
      // No peers within the countdown: clean sorry page with
      // Try again / another source — no dump into a torrent app.
      if (String(e).includes('No peers yet')) {
        setTorrentStartFailed(true)
        return null
      }
      // Plain refusals (archive source, not enough space) read as-is.
      if (
        String(e).includes("can't play") ||
        String(e).includes('Not enough space')
      ) {
        showToast(String(e))
        return null
      }
      showToast(`Couldn't start the in-app stream (${e}) — opening in a torrent app instead`)
      await handleOpenMagnet(magnet)
      return null
    }
  }

  const handlePlay = async (
    releaseOverride?: Release | null,
    allowPreview = false,
    internal = false,
    // Auto-recovery state (mirror resolution is flaky — 2026-12-12 a
    // 4KHDHub episode failed twice, then played on the third manual
    // try; the app must do those retries itself): retry the same
    // release twice, then fall back to the next best source, and only
    // then show an error with a Retry button.
    recovery: { sameTries: number; triedUrls: string[] } = { sameTries: 0, triedUrls: [] },
  ) => {
    if ((!internal && launchingPlayerRef.current) || detailsLoading) return
    let rel = releaseOverride ?? selectedRelease
    if (!details) {
      if (selectedCatalog) showToast('Details are still unavailable — try reopening this title')
      return
    }
    const item = details
    const title = item.title
    // Play from the provider actually serving the streams — after an
    // automatic switch this is Dramachi/4KHDHub, not the detail page's
    // provider, and the subject id is that provider's own id.
    const prov = servedBy
    const id = servedId ?? item.id.value
    if (!inTauri) {
      showToast(`Preview mode: launch via Tauri to play ${title} in ${player}`)
      return
    }

    const detailSeq = detailSeqRef.current
    const launchGen = ++launchGenRef.current
    launchingPlayerRef.current = true
    setLaunchingPlayer(true)
    // Declared outside the try so the catch can stop the stream if the
    // player fails to launch after it started.
    let directUrl: string | null = null
    let allReleases = releases
    try {
      let activeSub = selectedSubtitle
      if (!rel) {
        const siblings = item.dubs.map((x) => x.subject_id)
        const streamSeq = ++streamSeqRef.current
        const res = await getEpisodeStreams(prov, id, selectedSeason, selectedEpisode, siblings, {
          title: item.title,
          year: item.year,
          mediaType: item.media_type,
          autoSwitch,
        })
        if (detailSeq !== detailSeqRef.current || streamSeq !== streamSeqRef.current) return
        applyStreamsResponse(res, prov, id)
        allReleases = res.releases
        rel = pickRelease(res.releases)
        activeSub = res.subtitles[0] ?? null
        if (!rel && res.pending_candidate) {
          showToast(
            `Found a possible match on ${providerLabel(res.pending_candidate.provider)} — confirm it above first`,
          )
          return
        }
      }
      if (!rel) {
        showToast('No playable stream sources available')
        return
      }
      // Quiet mobile-data note (first attempt only). A huge torrent
      // on mobile data is diverted to a torrent app below, so it
      // needs no note.
      if (
        recovery.sameTries === 0 &&
        recovery.triedUrls.length === 0 &&
        !(
          isTorrentRelease(rel) &&
          rel.size_bytes !== null &&
          rel.size_bytes > MOBILE_FRIENDLY_MAX_BYTES
        )
      ) {
        notifyLargeOnMobileData(rel.size_bytes)
      }
      // Torrent release: never send a magnet to the built-in player.
      // Play it inside MovieBox (in-app torrent stream) — over Wi-Fi,
      // or over mobile data when the file is mobile-friendly sized.
      // Big files on mobile data, or a stream that can't start, open
      // in a torrent app instead (startInAppTorrent handles it).
      if (isTorrentRelease(rel)) {
        // Next best source across every provider, ready if this
        // torrent has no peers — offer it on the sorry page.
        const pools: { owner: SwitchCandidate | null; rel: Release }[] = [
          ...allReleases.map((r) => ({ owner: null, rel: r })),
          ...[...alternatives, ...drawerAlternatives]
            .filter((c) => c.provider !== prov)
            .flatMap((c) => c.releases.map((r) => ({ owner: c, rel: r }))),
        ]
        const currentUrl = rel.mirrors[0]?.resolver_url
        const nextBest = pools
          .filter((x) => x.rel.mirrors[0]?.resolver_url !== currentUrl)
          .sort((a, b) => sourceScore(b.rel) - sourceScore(a.rel))[0]
        setTorrentNextSource(
          nextBest
            ? `${providerLabel(nextBest.owner?.provider ?? prov)} · ${nextBest.rel.quality ?? 'Auto'}`
            : null,
        )
        torrentTryAnotherRef.current = nextBest
          ? () => {
              cancelTorrentStart()
              let tries = 0
              const attempt = () => {
                if (!launchingPlayerRef.current || tries++ > 10) {
                  if (nextBest.owner) handlePickCandidateRelease(nextBest.owner, nextBest.rel)
                  void handlePlay(nextBest.rel, false, true)
                } else {
                  window.setTimeout(attempt, 500)
                }
              }
              window.setTimeout(attempt, 600)
            }
          : null
        torrentRetryRef.current = () => void handlePlay(rel, false, true)
        const info = await startInAppTorrent(
          rel.mirrors[0]?.resolver_url ?? '',
          rel.size_bytes,
          {
            fileIdx: rel.file_idx,
            season: selectedSeason,
            episode: selectedEpisode,
            durationSeconds: parseDurationSeconds(item.duration),
            resumeSeconds: computeResumeSeconds(prov, id, selectedSeason, selectedEpisode),
          },
        )
        if (!info) return
        await awaitTorrentPlayGate()
        if (torrentStartCancelledRef.current) return
        directUrl = info.stream_url
        if (info.subtitle_url && !activeSub) {
          activeSub = { url: info.subtitle_url, name: 'Torrent subtitles' }
        }
      }
      // Preview-only title: never silently auto-play the 15-min preview.
      // The user must tap "Play preview anyway" in the inline warning
      // first (allowPreview) or have already accepted it (previewAcked).
      // A deliberately chosen preview when a full-length release also
      // exists is fine — this guard only fires when *all* are previews.
      // A torrent stream is always full-length, so it skips the guard.
      if (
        !directUrl &&
        !allowPreview &&
        !previewAcked &&
        isPreviewRelease(rel) &&
        allReleases.length > 0 &&
        allReleases.every(isPreviewRelease)
      ) {
        showToast('Only a 15-min preview is available — tap "Play preview anyway" to play it')
        return
      }
      const isSeries = item?.media_type === 'series' || (item?.seasons?.length ?? 0) > 0
      const next = isSeries ? getNextEpisode() : null
      const prev = isSeries ? getPrevEpisode() : null
      const resumeSeconds = computeResumeSeconds(prov, id, selectedSeason, selectedEpisode)
      const req = {
        player,
        provider: prov,
        subject_id: id,
        title,
        cover_url: item?.poster_url ?? selectedCatalog?.poster_url ?? null,
        media_type: item?.media_type ?? selectedCatalog?.media_type ?? 'movie',
        year: item?.year ?? selectedCatalog?.year ?? null,
        season: selectedSeason,
        episode: selectedEpisode,
        release: directUrl ? null : rel,
        direct_url: directUrl,
        subtitle_url: activeSub?.url ?? null,
        resume_seconds: resumeSeconds ?? null,
        next_season: next?.se ?? null,
        next_episode: next?.ep ?? null,
        prev_season: prev?.se ?? null,
        prev_episode: prev?.ep ?? null,
        auto_next: playerPrefs.auto_next,
        captions_enabled: playerPrefs.captions_enabled,
        caption_theme: playerPrefs.caption_theme,
        caption_size: playerPrefs.caption_size,
        brightness: playerPrefs.brightness,
        volume: playerPrefs.volume,
        speed: playerPrefs.speed,
        quality: cappedQuality(rel.quality, playerPrefs.quality),
        all_releases: allReleases,
      }

      const msg = await playMedia({
        ...req,
        player,
      })
      // Mark the stream active before the stale-detail check below, so
      // the stop hooks always see it — otherwise a stream started here
      // could keep running unseen if the detail changed mid-launch.
      if (directUrl) {
        torrentActiveRef.current = true
        setTorrentActive(true)
      }
      if (detailSeq !== detailSeqRef.current) return
      showToast(msg)
      if ((isAndroid && player === 'builtin') || !isAndroid) {
        const hit = historyItems.find(
          (h) =>
            h.provider === prov &&
            h.subject_id === id &&
            h.season === selectedSeason &&
            h.episode === selectedEpisode,
        )
        androidTrackRef.current = {
          provider: prov,
          subjectId: id,
          season: selectedSeason,
          episode: selectedEpisode,
          duration: hit?.duration_seconds ?? 0,
          title,
        }
        androidLastSavedRef.current = 0
        setPlayerPolling(true)
      }
    } catch (e) {
      // If the player failed to launch after the torrent stream started,
      // stop the stream so it doesn't keep downloading unseen. Direct
      // stop (not stopTorrentIfActive): the active flag is only set
      // after a successful launch, so it would no-op here.
      if (directUrl) {
        torrentActiveRef.current = false
        setTorrentActive(false)
        void stopTorrentStream().catch(() => {})
      }
      if (detailSeq !== detailSeqRef.current) return
      // Auto-recovery: never dead-end on a flaky mirror. Retry the
      // same release twice with short backoff, then the next best
      // source across providers; only then a plain error + Retry.
      const currentUrl = rel?.mirrors[0]?.resolver_url
      if (rel && !directUrl && recovery.sameTries < 2) {
        showToast('Trying again…')
        await new Promise((r) => window.setTimeout(r, 800 * (recovery.sameTries + 1)))
        if (detailSeq !== detailSeqRef.current) return
        await handlePlay(rel, allowPreview, true, {
          sameTries: recovery.sameTries + 1,
          triedUrls: recovery.triedUrls,
        })
        return
      }
      if (rel && !directUrl && recovery.triedUrls.length < 4) {
        const tried = new Set([...recovery.triedUrls, ...(currentUrl ? [currentUrl] : [])])
        const pools: { owner: SwitchCandidate | null; rel: Release }[] = [
          ...allReleases.map((r) => ({ owner: null, rel: r })),
          ...[...alternatives, ...drawerAlternatives]
            .filter((c) => c.provider !== prov)
            .flatMap((c) => c.releases.map((r) => ({ owner: c, rel: r }))),
        ]
        const nextBest = pools
          .filter(
            (x) =>
              !tried.has(x.rel.mirrors[0]?.resolver_url ?? '') &&
              (allowPreview || previewAcked || !isPreviewRelease(x.rel)),
          )
          .sort((a, b) => sourceScore(b.rel) - sourceScore(a.rel))[0]
        if (nextBest) {
          showToast(
            `That source didn't work — trying ${providerLabel(nextBest.owner?.provider ?? prov)} ${nextBest.rel.quality ?? ''}`.trim(),
          )
          if (nextBest.owner) handlePickCandidateRelease(nextBest.owner, nextBest.rel)
          else setSelectedRelease(nextBest.rel)
          await handlePlay(nextBest.rel, allowPreview, true, {
            sameTries: 0,
            triedUrls: [...tried],
          })
          return
        }
      }
      setConfirmAction({
        title: "Couldn't play this title",
        body: `${String(e)} We retried automatically and tried the other sources. Check your connection, then retry.`,
        confirmLabel: 'Retry',
        onConfirm: () => void handlePlay(rel, allowPreview),
      })
    } finally {
      // A Cancel (or newer launch) already reset/superseded this
      // launch — don't clear the newer launch's state.
      if (launchGen === launchGenRef.current) {
        launchingPlayerRef.current = false
        setLaunchingPlayer(false)
        setTorrentStarting(false)
      }
    }
  }

  const playAdjacentEpisode = async (offset: 1 | -1) => {
    if (launchingPlayerRef.current || !details || activeSeasons.length === 0) return
    const target = getAdjacentEpisode(offset)
    if (!target) return

    const detailSeq = detailSeqRef.current
    const streamSeq = ++streamSeqRef.current
    const item = details
    const launchGen = ++launchGenRef.current
    launchingPlayerRef.current = true
    setTorrentNextSource(null)
    torrentTryAnotherRef.current = null
    setSelectedSeason(target.se)
    setSelectedEpisode(target.ep)
    setPreviewAcked(false)
    setLaunchingPlayer(true)
    // Declared outside the try so the catch can stop the stream if the
    // player fails to launch after it started.
    let nextDirectUrl: string | null = null
    try {
      const siblings = item.dubs.map((x) => x.subject_id)
      // Next-episode auto-play re-runs the switch for the new episode
      // instead of assuming the same provider still serves it.
      const res = await getEpisodeStreams(item.id.provider, item.id.value, target.se, target.ep, siblings, {
        title: item.title,
        year: item.year,
        mediaType: item.media_type,
        autoSwitch,
      })
      if (detailSeq !== detailSeqRef.current || streamSeq !== streamSeqRef.current) return
      applyStreamsResponse(res, item.id.provider, item.id.value)
      const nextRel = pickRelease(res.releases)
      const nextSub = res.subtitles[0] ?? null
      if (!nextRel) {
        if (res.pending_candidate) {
          showToast(
            `Found a possible match for S${target.se}E${target.ep} on ${providerLabel(res.pending_candidate.provider)} — confirm it on the detail page`,
          )
        } else {
          showToast(`No streams found for S${target.se}E${target.ep}`)
        }
        return
      }
      // A torrent-only next episode plays in-app, same as handlePlay
      // (Wi-Fi, or mobile data for a mobile-friendly size) —
      // pickRelease only falls back to a magnet when nothing else
      // exists, and startInAppTorrent falls back to the torrent app
      // when the in-app stream can't start.
      if (isTorrentRelease(nextRel)) {
        torrentRetryRef.current = () => playAdjacentEpisode(offset)
        const info = await startInAppTorrent(
          nextRel.mirrors[0]?.resolver_url ?? '',
          nextRel.size_bytes,
          {
            fileIdx: nextRel.file_idx,
            season: target.se,
            episode: target.ep,
            durationSeconds: parseDurationSeconds(item.duration),
          },
        )
        if (!info) return
        await awaitTorrentPlayGate()
        if (torrentStartCancelledRef.current) return
        nextDirectUrl = info.stream_url
        torrentSubtitleUrlRef.current = info.subtitle_url
      }
      // Never silently auto-play a preview-only next episode — this path
      // is also the in-player auto-next. Leave the warning on the detail
      // page for the user to accept explicitly.
      if (res.releases.length > 0 && res.releases.every(isPreviewRelease)) {
        showToast(`Only a 15-min preview is available for S${target.se}E${target.ep}`)
        return
      }
      const following = getNextEpisode(target.se, target.ep)
      const preceding = getPrevEpisode(target.se, target.ep)
      const req = {
        player,
        provider: (res.served_by ?? item.id.provider) as ProviderKind,
        subject_id: res.served_id ?? item.id.value,
        title: item.title,
        cover_url: item.poster_url,
        media_type: item.media_type,
        year: item.year,
        season: target.se,
        episode: target.ep,
        release: nextDirectUrl ? null : nextRel,
        direct_url: nextDirectUrl,
        subtitle_url: nextSub?.url ?? torrentSubtitleUrlRef.current ?? null,
        resume_seconds: null,
        next_season: following?.se ?? null,
        next_episode: following?.ep ?? null,
        prev_season: preceding?.se ?? null,
        prev_episode: preceding?.ep ?? null,
        auto_next: playerPrefs.auto_next,
        captions_enabled: playerPrefs.captions_enabled,
        caption_theme: playerPrefs.caption_theme,
        caption_size: playerPrefs.caption_size,
        brightness: playerPrefs.brightness,
        volume: playerPrefs.volume,
        speed: playerPrefs.speed,
        quality: cappedQuality(nextRel.quality, playerPrefs.quality),
        all_releases: res.releases,
      }
      const msg = await playMedia({
        ...req,
        player,
      })
      // Mark the stream active before the stale-detail check, same as
      // handlePlay — the stop hooks must always see it.
      if (nextDirectUrl) {
        torrentActiveRef.current = true
        setTorrentActive(true)
      }
      if (detailSeq !== detailSeqRef.current || streamSeq !== streamSeqRef.current) return
      showToast(msg)
      if ((isAndroid && player === 'builtin') || !isAndroid) {
        androidTrackRef.current = {
          provider: (res.served_by ?? item.id.provider) as ProviderKind,
          subjectId: res.served_id ?? item.id.value,
          season: target.se,
          episode: target.ep,
          duration: 0,
          title: item.title,
        }
        androidLastSavedRef.current = 0
        setPlayerPolling(true)
      }
    } catch (e) {
      if (nextDirectUrl) {
        torrentActiveRef.current = false
        setTorrentActive(false)
        void stopTorrentStream().catch(() => {})
      }
      if (detailSeq === detailSeqRef.current) showToast(String(e))
    } finally {
      if (launchGen === launchGenRef.current) {
        launchingPlayerRef.current = false
        setLaunchingPlayer(false)
        setTorrentStarting(false)
      }
    }
  }

  const handlePlayNextEpisode = () => playAdjacentEpisode(1)
  const handlePlayPrevEpisode = () => playAdjacentEpisode(-1)

  useEffect(() => {
    handlePlayNextEpisodeRef.current = handlePlayNextEpisode
    handlePlayPrevEpisodeRef.current = handlePlayPrevEpisode
  })

  const handleDownload = async (
    releaseOverride?: Release,
    recovery: { sameTries: number; triedUrls: string[] } = { sameTries: 0, triedUrls: [] },
    opts?: { provider?: string; pool?: Release[] },
  ) => {
    if (!inTauri) {
      showToast('Launch via Tauri to download media')
      return
    }
    const rel = releaseOverride ?? selectedRelease
    if (!rel || !details) {
      showToast('Select a stream source first')
      return
    }
    // Torrent sources download in-app now (same engine as streaming)
    // — no refusal, progress shows in Downloads like any other file.
    const start = async () => {
      try {
        const isSeries = details.media_type === 'series' || details.seasons.length > 0
        const item = await startDownload({
          provider: opts?.provider ?? servedBy,
          title: details.title,
          is_series: isSeries,
          season: selectedSeason,
          episode: selectedEpisode,
          release: rel,
        })
        showToast(`Download started: ${item.title}`)
        // After the started toast so the quiet mobile-data note is
        // the one that stays visible (first attempt only).
        if (recovery.sameTries === 0 && recovery.triedUrls.length === 0) {
          notifyLargeOnMobileData(rel.size_bytes)
        }
        setPage('downloads')
      } catch (e) {
        // Same flaky-mirror recovery as Play: retry twice, then the
        // next best release, only then a plain error with Retry.
        if (recovery.sameTries < 2) {
          showToast('Trying again…')
          await new Promise((r) => window.setTimeout(r, 800 * (recovery.sameTries + 1)))
          await handleDownload(rel, { ...recovery, sameTries: recovery.sameTries + 1 }, opts)
          return
        }
        const tried = new Set([
          ...recovery.triedUrls,
          ...(rel.mirrors[0]?.resolver_url ? [rel.mirrors[0].resolver_url] : []),
        ])
        const nextBest =
          recovery.triedUrls.length < 4
            ? (opts?.pool ?? releases)
                .filter(
                  (r) =>
                    !tried.has(r.mirrors[0]?.resolver_url ?? '') &&
                    downloadBlockReason(r, isAndroid) === null,
                )
                .sort((a, b) => sourceScore(b) - sourceScore(a))[0]
            : undefined
        if (nextBest) {
          showToast(`That source didn't work — trying ${nextBest.quality ?? 'another source'}`)
          setSelectedRelease(nextBest)
          await handleDownload(nextBest, { sameTries: 0, triedUrls: [...tried] }, opts)
          return
        }
        setConfirmAction({
          title: "Couldn't download this title",
          body: `${String(e)} We retried automatically and tried the other sources. Check your connection, then retry.`,
          confirmLabel: 'Retry',
          onConfirm: () => void handleDownload(rel, undefined, opts),
        })
      }
    }
    // A preview copy is only 15 minutes — never file it as the full
    // movie without the user knowing.
    if (isPreviewRelease(rel)) {
      setConfirmAction({
        title: 'Only a 15-min preview',
        body: 'This source is a 15-minute preview, not the full movie. Download the preview anyway?',
        confirmLabel: 'Download preview',
        onConfirm: () => void start(),
      })
      return
    }
    await start()
  }

  const handleToggleFavorite = async () => {
    if (!details) return
    if (!inTauri) {
      showToast('Preview mode: favorites persist in Tauri')
      return
    }
    try {
      await toggleFavorite(details.id.provider, details)
      const updated = await getFavorites()
      setFavorites(updated)
    } catch (e) {
      showToast(String(e))
    }
  }

  const handleAddM3u = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!m3uInput.trim() || !inTauri) return
    setAddingM3u(true)
    try {
      const count = await addTvPlaylist(m3uInput.trim())
      setM3uInput('')
      showToast(`Imported ${count} Live TV channels`)
      const channels = await getLiveChannels()
      setLiveChannels(channels)
    } catch (err) {
      showToast(String(err))
    } finally {
      setAddingM3u(false)
    }
  }

  const updatePlayerPrefs = (patch: Partial<PlayerPrefs>) => {
    const next = { ...playerPrefs, ...patch }
    setPlayerPrefs(next)
    if (!inTauri) return
    if (prefsSaveTimerRef.current !== null) {
      window.clearTimeout(prefsSaveTimerRef.current)
    }
    prefsSaveTimerRef.current = window.setTimeout(() => {
      prefsSaveTimerRef.current = null
      savePlayerPrefs(next).catch((e) => showToast(String(e)))
    }, 150)
  }

  const persistSettings = (
    nextPlayer: string,
    nextProvider: ProviderKind,
    nextDir: string,
    nextAutoSwitch: boolean = autoSwitch,
  ) => {
    setPlayer(nextPlayer)
    setProvider(nextProvider)
    setDownloadDir(nextDir)
    setAutoSwitch(nextAutoSwitch)
    if (inTauri) {
      saveSettings(nextPlayer, nextProvider, nextDir, nextAutoSwitch).catch((e) =>
        showToast(String(e)),
      )
    }
  }

  // --- Track 1: Settings redesign helpers --------------------------------
  // Back from a Settings sub-screen: player options are children of 'player',
  // everything else returns straight to the main list.
  const backFromSettingsView = () =>
    setSettingsView((v) =>
      v === 'subtitles' || v === 'speed' || v === 'quality' || v === 'provider'
        ? 'player'
        : v === 'tester'
          ? 'advanced'
          : v === 'licences'
            ? 'about'
            : 'main',
    )

  // Torrentio is the one addon with a top-level switch: the switch installs
  // it when missing and removes it when installed.
  const torrentioAddon = addons.find((a) =>
    a.manifest_url.toLowerCase().includes('torrentio'),
  ) ?? null
  const torrentioInstalled = torrentioAddon !== null
  const debridStatus = torrentioAddon?.debrid_provider ? 'Connected' : 'Not connected'

  const handleToggleTorrentio = async () => {
    if (!inTauri) {
      showToast('Preview mode: install addons in the Tauri app')
      return
    }
    try {
      if (torrentioAddon) {
        setAddons(await removeAddon(torrentioAddon.manifest_url))
        showToast('Torrentio removed')
      } else {
        setAddons(await installAddonPreset('torrentio'))
        showToast('Torrentio installed')
      }
    } catch (e) {
      showToast(String(e))
    }
  }

  // Smooth scrolling (Advanced): apply the mode through the native
  // refresh-rate plugin; a failure (plugin absent) stays silent and Auto
  // remains selected — the user never sees the missing plugin.
  const handleSetRefreshRate = async (mode: RefreshRateMode) => {
    if (!inTauri) {
      setRefreshRateState('auto')
      return
    }
    try {
      await setRefreshRate(mode)
      setRefreshRateState(mode)
      try {
        window.localStorage.setItem(REFRESH_RATE_KEY, mode)
      } catch {
        /* storage unavailable — the mode still applies for this session */
      }
    } catch {
      setRefreshRateState('auto')
      try {
        window.localStorage.removeItem(REFRESH_RATE_KEY)
      } catch {
        /* nothing to clear */
      }
    }
  }

  // Favorites list screen: a FavoriteItem has no full MediaDetails, but
  // toggle_favorite only matches on provider + subject id, so a minimal
  // details object built from the item is enough to remove it.
  const favoriteToCatalog = (f: FavoriteItem): CatalogItem => ({
    id: { provider: (f.provider as ProviderKind) || 'moviebox', value: f.subject_id },
    title: f.title,
    media_type: f.stype === 2 ? 'series' : 'movie',
    year: f.release_year || null,
    poster_url: f.cover_url,
    season_count: null,
  })

  const handleRemoveFavorite = async (f: FavoriteItem) => {
    if (!inTauri) return
    try {
      await toggleFavorite(f.provider, {
        id: { provider: (f.provider as ProviderKind) || 'moviebox', value: f.subject_id },
        title: f.title,
        media_type: f.stype === 2 ? 'series' : 'movie',
        year: f.release_year || null,
        description: null,
        tagline: null,
        imdb_rating: null,
        director: null,
        stars: null,
        prints: null,
        audios: null,
        poster_url: f.cover_url,
        duration: null,
        genres: [],
        seasons: [],
        dubs: [],
      })
      setFavorites(await getFavorites())
    } catch (e) {
      showToast(String(e))
    }
  }

  // --- Stream addons (Chunk 3) ---------------------------------------------
  const refreshAddons = async () => {
    if (!inTauri) return
    setAddonsLoading(true)
    try {
      setAddons(await getAddons())
    } catch (e) {
      showToast(String(e))
    } finally {
      setAddonsLoading(false)
    }
  }

  // Load the installed addons + downloaded-library totals whenever
  // Settings opens (the totals drive the "Storage used" row).
  useEffect(() => {
    if (page === 'settings') {
      void refreshAddons()
      if (inTauri) {
        getDownloadedLibrary()
          .then((lib) => {
            setLocalLibrary(lib)
            setStorageInfo({
              bytes: lib.reduce((s, f) => s + (f.size_bytes || 0), 0),
              files: lib.length,
            })
          })
          .catch(() => setStorageInfo(null))
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page])

  // Leaving Settings always returns to the main list, never a sub-screen.
  useEffect(() => {
    if (page !== 'settings') setSettingsView('main')
  }, [page])

  // Re-apply the saved smooth-scrolling mode on launch. On builds
  // without the Android refresh-rate plugin the row hides instead.
  useEffect(() => {
    if (!inTauri) return
    void getMaxRefreshRate().then((info) => {
      if (!info) setRefreshRateSupported(false)
    })
    let saved: string | null = null
    try {
      saved = window.localStorage.getItem(REFRESH_RATE_KEY)
    } catch {
      /* storage unavailable — stay on Auto */
    }
    if (saved !== '60' && saved !== 'max') return
    setRefreshRate(saved).catch(() => {
      setRefreshRateState('auto')
      try {
        window.localStorage.removeItem(REFRESH_RATE_KEY)
      } catch {
        /* nothing to clear */
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inTauri])

  const handleInstallPreset = async (presetId: string, presetName: string) => {
    if (!inTauri) {
      showToast('Preview mode: install addons in the Tauri app')
      return
    }
    try {
      setAddons(await installAddonPreset(presetId))
      showToast(`${presetName} installed`)
    } catch (e) {
      showToast(String(e))
    }
  }

  const handleSaveDebrid = async (addon: UiAddon) => {
    if (!inTauri) return
    try {
      // The key travels once to the backend, which stores it inside the
      // manifest URL only. It is never shown, logged or toasted here.
      setAddons(await setAddonDebrid(addon.manifest_url, debridProvider, debridKey))
      setDebridKey('')
      showToast(`Debrid key saved for ${addon.name} — streams will now play in-app`)
    } catch (e) {
      showToast(String(e))
    }
  }

  const handleClearDebrid = async (addon: UiAddon) => {
    if (!inTauri) return
    try {
      setAddons(await setAddonDebrid(addon.manifest_url, debridProvider, ''))
      setDebridKey('')
      showToast(`Debrid key removed for ${addon.name}`)
    } catch (e) {
      showToast(String(e))
    }
  }

  const handleRemoveAddon = async (addon: UiAddon) => {
    if (!inTauri) return
    try {
      setAddons(await removeAddon(addon.manifest_url))
      showToast(`${addon.name} removed`)
    } catch (e) {
      showToast(String(e))
    }
  }

  // --- In-app updates -------------------------------------------------------
  const handleCheckUpdate = async () => {
    if (!inTauri) {
      showToast('Preview mode: updates check in the Tauri app')
      return
    }
    setUpdateChecking(true)
    setUpdateStatus(null)
    try {
      const info = await checkAppUpdate(true)
      setUpdateInfo(info)
      setUpdateLastChecked(info.checked_at)
    } catch (e) {
      showToast(String(e))
    } finally {
      setUpdateChecking(false)
    }
  }

  const handleToggleAutoUpdate = async (next: boolean) => {
    setAutoUpdate(next)
    if (!inTauri) return
    try {
      const saved = await saveUpdateSettings(next)
      setUpdateLastChecked(saved.last_update_check)
    } catch (e) {
      showToast(String(e))
    }
  }

  // "Not now": hide the update notice for the current latest version only.
  // A later check that finds a newer version does not match the stored one,
  // so the notice reappears on its own.
  const handleDismissUpdate = () => {
    const v = updateInfo?.latest_version
    if (!v) return
    setDismissedUpdateVersion(v)
    try {
      window.localStorage.setItem(DISMISSED_UPDATE_KEY, v)
    } catch {
      /* storage unavailable — dismissal still applies for this session */
    }
  }

  // Bring back a dismissed update notice for the current latest version.
  const handleShowUpdate = () => {
    setDismissedUpdateVersion(null)
    try {
      window.localStorage.removeItem(DISMISSED_UPDATE_KEY)
    } catch {
      /* storage unavailable — nothing to clear */
    }
  }

  const handleDownloadUpdate = async () => {
    if (!inTauri) {
      showToast('Preview mode: updates download in the Tauri app')
      return
    }
    if (!updateInfo?.apk_url) return null
    setUpdateDownloading(true)
    setUpdateProgress(0)
    setUpdateStatus(null)
    let unlisten: (() => void) | null = null
    try {
      unlisten = await listen<AppUpdateProgress>('app-update-progress', (event) => {
        const { downloaded, total } = event.payload
        setUpdateProgress(total > 0 ? downloaded / total : -1)
      })
      const dl = await downloadAppUpdate(
        updateInfo.apk_url,
        updateInfo.apk_size,
        updateInfo.sha256_url,
      )
      setDownloadedUpdatePath(dl.path)
      setUpdateStatus(`Downloaded ${dl.filename} — ready to install.`)
      return dl.path
    } catch (e) {
      showToast(String(e))
      return null
    } finally {
      setUpdateDownloading(false)
      unlisten?.()
    }
  }

  const handleInstallUpdate = async (pathOverride?: string) => {
    if (!inTauri) {
      showToast('Preview mode: install runs in the Tauri app')
      return
    }
    const path = pathOverride ?? downloadedUpdatePath
    if (!path) return
    setUpdateInstalling(true)
    try {
      const res = await installAppUpdate(path)
      if (res.status === 'needs_permission') {
        setNeedsInstallPermission(true)
      }
      setUpdateStatus(res.message)
    } catch (e) {
      showToast(String(e))
    } finally {
      setUpdateInstalling(false)
    }
  }

  // Popup "Update": download then install in one tap, reusing the updater.
  const handlePopupUpdate = async () => {
    if (downloadedUpdatePath) {
      await handleInstallUpdate()
      return
    }
    const path = await handleDownloadUpdate()
    if (path) await handleInstallUpdate(path)
  }

  const handleToggleUpdateNotifications = (next: boolean) => {
    setUpdateNotifications(next)
    try {
      window.localStorage.setItem(UPDATE_NOTIFICATIONS_KEY, next ? 'on' : 'off')
    } catch {
      /* storage unavailable — applies for this session */
    }
  }

  const handleOpenInstallSettings = async () => {
    if (!inTauri) return
    try {
      await openInstallSettings()
    } catch (e) {
      showToast(String(e))
    }
  }

  // --- Tester-only preview channel (preview builds only) ----------------
  // Load the saved GitHub token when the tester screen opens, so the
  // screen can check for a preview without asking twice.
  useEffect(() => {
    if (settingsView !== 'tester' || !IS_PREVIEW_BUILD || !inTauri) return
    getPreviewToken()
      .then((t) => {
        setPreviewToken(t)
        setShowTokenInput(!t)
      })
      .catch(() => {})
  }, [settingsView, inTauri])

  const handleCheckPreview = async () => {
    if (!inTauri) {
      showToast('Preview mode: tester builds download in the Tauri app')
      return
    }
    if (!previewToken) {
      setPreviewError('Add your GitHub token first — preview downloads need one.')
      return
    }
    setPreviewChecking(true)
    setPreviewError(null)
    setPreviewStatus(null)
    try {
      const info = await checkPreviewBuild(previewToken)
      setPreviewInfo(info)
      setDownloadedPreviewPath(null)
      const installedRun = Number(
        window.localStorage.getItem(INSTALLED_PREVIEW_KEY) ?? 0,
      )
      if (info.artifact_id && installedRun >= info.run_number && installedRun > 0) {
        setPreviewStatus(
          `Preview #${info.run_number} is already installed on this phone — no need to download it again.`,
        )
      } else if (info.artifact_id) {
        setPreviewStatus(
          `Preview #${info.run_number} found${info.artifact_size_bytes ? ` · ${formatBytes(info.artifact_size_bytes)}` : ''} — ready to download.`,
        )
      } else if (info.needs_token) {
        setPreviewError('Add your GitHub token first — preview downloads need one.')
      }
    } catch (e) {
      setPreviewError(String(e))
    } finally {
      setPreviewChecking(false)
    }
  }

  const handleSavePreviewToken = async () => {
    if (!inTauri) return
    if (!previewTokenInput.trim()) {
      setPreviewError('Paste a token first.')
      return
    }
    setPreviewTokenSaving(true)
    setPreviewError(null)
    try {
      await savePreviewToken(previewTokenInput.trim())
      setPreviewToken(previewTokenInput.trim())
      setPreviewTokenInput('')
      setShowTokenInput(false)
      setPreviewStatus('Token saved — tap “Check for preview” to make sure GitHub accepts it.')
    } catch (e) {
      setPreviewError(String(e))
    } finally {
      setPreviewTokenSaving(false)
    }
  }

  const handleRemovePreviewToken = async () => {
    if (!inTauri) return
    try {
      await clearPreviewToken()
      setPreviewToken(null)
      setPreviewInfo(null)
      setDownloadedPreviewPath(null)
      setShowTokenInput(true)
      setPreviewStatus('Token removed.')
    } catch (e) {
      setPreviewError(String(e))
    }
  }

  const handleDownloadPreview = async () => {
    if (!inTauri) {
      showToast('Preview mode: tester builds download in the Tauri app')
      return
    }
    if (!previewToken) {
      setPreviewError('Add your GitHub token first — preview downloads need one.')
      return
    }
    if (!previewInfo?.artifact_id) {
      setPreviewError('Check for a preview first.')
      return
    }
    setPreviewDownloading(true)
    setPreviewProgress(0)
    setPreviewError(null)
    setPreviewStatus(null)
    let unlisten: (() => void) | null = null
    try {
      unlisten = await listen<AppUpdateProgress>('preview-download-progress', (event) => {
        const { downloaded, total } = event.payload
        setPreviewProgress(total > 0 ? downloaded / total : -1)
      })
      const dl = await downloadPreviewBuild(previewToken, previewInfo.artifact_id)
      setDownloadedPreviewPath(dl.path)
      setPreviewStatus(`Downloaded ${dl.filename} — ready to install.`)
    } catch (e) {
      setPreviewError(String(e))
    } finally {
      setPreviewDownloading(false)
      unlisten?.()
    }
  }

  const handleInstallPreview = async () => {
    if (!inTauri) {
      showToast('Preview mode: install runs in the Tauri app')
      return
    }
    if (!downloadedPreviewPath) return
    setPreviewInstalling(true)
    try {
      const res = await installAppUpdate(downloadedPreviewPath)
      if (res.status === 'needs_permission') {
        setNeedsInstallPermission(true)
      } else if (previewInfo?.run_number) {
        // Remember which preview was installed so Check doesn't keep
        // offering to re-download the build already on the phone.
        try {
          window.localStorage.setItem(
            INSTALLED_PREVIEW_KEY,
            String(previewInfo.run_number),
          )
        } catch {
          /* storage unavailable */
        }
      }
      setPreviewStatus(res.message)
    } catch (e) {
      setPreviewError(String(e))
    } finally {
      setPreviewInstalling(false)
    }
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCmdOpen((v) => !v)
        return
      }
      if (cmdOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setCmdIndex((i) => Math.min(i + 1, Math.max(0, cmdResults.length - 1)))
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          setCmdIndex((i) => Math.max(i - 1, 0))
        } else if (e.key === 'Enter' && cmdResults[cmdIndex]) {
          e.preventDefault()
          openDetail(cmdResults[cmdIndex])
        } else if (e.key === 'Escape') {
          setCmdOpen(false)
        }
        return
      }
      if (e.key === 'Escape') {
        if (downloadSheetOpen) setDownloadSheetOpen(false)
      else if (confirmAction) { confirmAction.onCancel?.(); setConfirmAction(null) }
        else if (magnetNoApp) setMagnetNoApp(false)
        else if (drawerOpen) setDrawerOpen(false)
        else if (selectedCatalog) closeDetail()
        else if (page === 'settings' && settingsView !== 'main') backFromSettingsView()
        else if (page === 'history') setPage('settings')
        else if (
          page === 'home' &&
          (isAndroid || isMobileViewport) &&
          (homeFocused || keyboardOpen || Boolean(homeQuery.trim()))
        ) {
          // Same condition as mobileSearchActive (declared below).
          homeInputRef.current?.blur()
          setHomeFocused(false)
          setHomeQuery('')
        } else if (page === 'browse' && browseSearchOpen) {
          browseInputRef.current?.blur()
          setBrowseSearchOpen(false)
          setBrowseQuery('')
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [cmdOpen, cmdResults, cmdIndex, drawerOpen, selectedCatalog, page, settingsView, isMobileViewport, homeFocused, keyboardOpen, homeQuery, browseSearchOpen, browseFilter, magnetNoApp, confirmAction])

  const filteredBrowseItems = useMemo(() => {
    // A Browse query shows the unified all-sources search results (the
    // exact same list Home shows); the type filter still applies.
    const q = browseQuery.trim().toLowerCase()
    if (q && browseFilter !== 'favorites') {
      return browseSearchResults.filter((item) => {
        if (browseFilter === 'movie') return item.media_type === 'movie'
        if (browseFilter === 'series') return item.media_type === 'series'
        return true
      })
    }
    const byQuery = (items: CatalogItem[]) =>
      q ? items.filter((i) => i.title.toLowerCase().includes(q)) : items
    if (browseFilter === 'favorites') {
      return byQuery(
        favorites.map((f) => ({
          id: { provider: (f.provider as ProviderKind) || 'moviebox', value: f.subject_id },
          title: f.title,
          media_type: f.stype === 2 ? ('series' as const) : ('movie' as const),
          year: f.release_year || null,
          poster_url: f.cover_url,
          season_count: null,
        })),
      )
    }
    const feed = browseFilter === 'anime' ? animeItems : browseItems
    return byQuery(
      feed.filter((item) => {
        if (browseFilter === 'movie') return item.media_type === 'movie'
        if (browseFilter === 'series') return item.media_type === 'series'
        return true
      }),
    )
  }, [browseItems, animeItems, browseFilter, favorites, browseQuery, browseSearchResults])

  const isFavorited = Boolean(
    selectedCatalog &&
      favorites.some((f) => f.subject_id === selectedCatalog.id.value),
  )

  const navigateTo = (target: Page) => {
    closeDetail()
    setDrawerOpen(false)
    setPage(target)
  }

  const navLinks: { id: Page; label: string; icon: React.ReactNode }[] = isAndroid
    ? [
        { id: 'home', label: 'Home', icon: <Home className="w-5 h-5" /> },
        { id: 'browse', label: 'Browse', icon: <Compass className="w-5 h-5" /> },
        { id: 'downloads', label: 'Downloads', icon: <Download className="w-5 h-5" /> },
        { id: 'settings', label: 'Settings', icon: <Settings className="w-5 h-5" /> },
      ]
    : [
        { id: 'home', label: 'Home', icon: <Home className="w-4 h-4" /> },
        { id: 'browse', label: 'Browse', icon: <Compass className="w-4 h-4" /> },
        { id: 'history', label: 'History', icon: <Clock className="w-4 h-4" /> },
        { id: 'live', label: 'Live TV', icon: <Radio className="w-4 h-4" /> },
        { id: 'downloads', label: 'Downloads', icon: <Download className="w-4 h-4" /> },
        { id: 'settings', label: 'Settings', icon: <Settings className="w-4 h-4" /> },
      ]

  const viewKey = selectedCatalog
    ? `detail-${selectedCatalog.id.provider}-${selectedCatalog.id.value}`
    : page
  const mobileSearchActive =
    !selectedCatalog &&
    page === 'home' &&
    (isAndroid || isMobileViewport) &&
    (homeFocused || keyboardOpen || Boolean(homeQuery.trim()))
  const mobileResultsMaxHeight =
    mobileSearchActive && typeof window !== 'undefined'
      ? Math.max(160, (visualViewportHeight ?? window.innerHeight) - 112)
      : undefined

  // Bug 5b: Android system Back should collapse the topmost open layer
  // (Home search / Browse search / detail / drawer) instead of dropping
  // out of the app. While a layer is open we park one dummy history
  // entry; a back press pops it (popstate) and we collapse the layer
  // instead of exiting. (Lives here because it reads mobileSearchActive,
  // declared above.)
  useEffect(() => {
    const trapped =
      downloadSheetOpen ||
      magnetNoApp ||
      !!confirmAction ||
      drawerOpen ||
      !!selectedCatalog ||
      mobileSearchActive ||
      browseSearchOpen ||
      (page === 'settings' && settingsView !== 'main') ||
      // History (Settings page): Back must return to Settings,
      // not close the app.
      page === 'history'
    if (trapped && !backTrapRef.current) {
      window.history.pushState({ movieboxTrap: true }, '')
      backTrapRef.current = true
    } else if (!trapped && backTrapRef.current) {
      backTrapRef.current = false
      programmaticBackRef.current = true
      window.history.back()
    }
  }, [downloadSheetOpen, magnetNoApp, confirmAction, drawerOpen, selectedCatalog, mobileSearchActive, browseSearchOpen, page, settingsView, browseFilter])

  useEffect(() => {
    const onPopState = () => {
      if (programmaticBackRef.current) {
        programmaticBackRef.current = false
        backTrapRef.current = false
        return
      }
      if (!backTrapRef.current) return
      backTrapRef.current = false
      // Collapse the topmost layer; the effect above re-arms the trap if
      // another layer is still open after this one closes.
      if (confirmAction) { confirmAction.onCancel?.(); setConfirmAction(null) }
      else if (magnetNoApp) setMagnetNoApp(false)
      else if (drawerOpen) setDrawerOpen(false)
      else if (selectedCatalog) closeDetail()
      else if (page === 'settings' && settingsView !== 'main') backFromSettingsView()
      else if (page === 'history') setPage('settings')
      else if (mobileSearchActive) {
        homeInputRef.current?.blur()
        setHomeFocused(false)
        setHomeQuery('')
      } else if (browseSearchOpen) {
        browseInputRef.current?.blur()
        setBrowseSearchOpen(false)
        setBrowseQuery('')
      }
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [downloadSheetOpen, magnetNoApp, confirmAction, drawerOpen, selectedCatalog, mobileSearchActive, browseSearchOpen, page, settingsView, browseFilter])

  const activeSeasons = details?.seasons ?? []
  const currentSeasonObj = activeSeasons.find((s) => s.number === selectedSeason) ?? activeSeasons[0]

  // Detail-page picker rows (provider / quality / audio / captions).
  // Provider options: the serving provider plus every alternative found
  // (switch-time + drawer-lazy), deduped, current one excluded.
  const providerOptions = [...alternatives, ...drawerAlternatives].filter(
    (c, i, arr) =>
      c.provider !== servedBy &&
      arr.findIndex(
        (x) => x.provider === c.provider && x.details.id.value === c.details.id.value,
      ) === i,
  )
  // Audio languages the current source actually offers (never invented);
  // the row hides entirely when this is empty.
  const detailAudios = sourceAudios(releases, details)
  const currentAudio =
    selectedRelease?.language ??
    details?.dubs.find((d) => d.subject_id === servedId)?.language ??
    null

  // Pick an audio language: prefer a release already tagged with it
  // (torrent / 4KHDHub), else a MovieBox dub subject (reload streams
  // for that dub), else say plainly it isn't in the current sources.
  const handlePickAudio = (language: string) => {
    setPickerOpen(null)
    const match = sortReleasesForDisplay(releases).find((r) => r.language === language)
    if (match) {
      setSelectedRelease(match)
      return
    }
    const dub = details?.dubs.find((d) => d.language === language)
    if (dub && details) {
      const siblings = details.dubs.map((x) => x.subject_id)
      void loadStreams('moviebox', dub.subject_id, selectedSeason, selectedEpisode, siblings, {
        title: details.title,
        year: details.year,
        mediaType: details.media_type,
        autoSwitch: false,
      })
      return
    }
    showToast(`No ${language} audio in the current sources`)
  }

  // Pick an exact source from another provider in the compare view:
  // switch in place (no reload, no vanishing options) — the provider
  // we came from stays in the list as an alternative, so the user can
  // compare back and forth and choose. Subtitles for the new provider
  // are unknown here, so captions reset to Off rather than guessing.
  const handlePickCandidateRelease = (cand: SwitchCandidate, rel: Release) => {
    if (!details) return
    const previous: SwitchCandidate = {
      provider: servedBy,
      details,
      releases,
      confidence: 1,
    }
    const rest = providerOptions.filter(
      (c) => !(c.provider === cand.provider && c.details.id.value === cand.details.id.value),
    )
    const nextAlternatives = [previous, ...rest]
    setAlternatives(nextAlternatives)
    setDrawerAlternatives(nextAlternatives)
    // Keep the saved list complete (new current included) so any
    // later switch reuses it as-is; providerOptions hides the
    // currently-serving provider.
    if (alternativesKeyRef.current) {
      const entry = alternativesCacheRef.current.get(alternativesKeyRef.current)
      alternativesCacheRef.current.set(alternativesKeyRef.current, {
        candidates: [cand, ...nextAlternatives],
        pin: entry?.pin ?? pinnedProvider,
      })
    }
    setSwitchedFrom(servedBy)
    setSwitchReason(null)
    setServedBy(cand.provider)
    setServedId(cand.details.id.value)
    setReleases(cand.releases)
    setSelectedRelease(rel)
    setSubtitles([])
    setSelectedSubtitle(null)
    setPreviewAcked(false)
    showToast(
      `Source: ${providerLabel(cand.provider)} · ${rel.quality ?? 'Auto'} · ${formatBytes(rel.size_bytes)}`,
    )
  }

  // Download sheet options: every known source (current provider +
  // all alternatives), best first. Only truly downloadable sources
  // are selectable; blocked ones carry their plain reason and are
  // shown folded/disabled. Captions are only known for the serving
  // provider (its subtitle list); other providers stay "unknown" —
  // never invented. Audio is the release's own language tag only.
  type DownloadOption = {
    key: string
    provider: string
    cand: SwitchCandidate | null
    rel: Release
    captions: string[] | null
    blockReason: string | null
  }
  const currentCaptions: string[] | null = streamsLoading
    ? null
    : subtitles.length > 0
      ? subtitles.map((sub) => sub.name)
      : switchedFrom
        ? null
        : []
  const downloadOptions: DownloadOption[] = [
    ...releases.map((rel, i) => ({
      key: `cur-${i}-${rel.filename}`,
      provider: servedBy as string,
      cand: null,
      rel,
      captions: currentCaptions,
      blockReason: downloadBlockReason(rel, isAndroid),
    })),
    ...providerOptions.flatMap((cand) =>
      cand.releases.map((rel, i) => ({
        key: `${cand.provider}-${cand.details.id.value}-${i}-${rel.filename}`,
        provider: cand.provider as string,
        cand,
        rel,
        captions: null,
        blockReason: downloadBlockReason(rel, isAndroid),
      })),
    ),
  ].sort((a, b) => sourceScore(b.rel) - sourceScore(a.rel))
  const downloadableOptions = downloadOptions.filter((o) => o.blockReason === null)
  const blockedOptions = downloadOptions.filter((o) => o.blockReason !== null)
  const downloadLanguages = [
    ...new Set(
      downloadableOptions
        .map((o) => o.rel.language)
        .filter((l): l is string => !!l),
    ),
  ]

  const openDownloadSheet = () => {
    if (!details) {
      showToast('Select a stream source first')
      return
    }
    // Best downloadable source preselected; blocked ones never are.
    const best = downloadableOptions[0] ?? null
    setDownloadPick(best ? { key: best.key, cand: best.cand, rel: best.rel } : null)
    setDownloadLang(null)
    setDownloadShowAll(false)
    setDownloadShowBlocked(false)
    setDownloadSheetOpen(true)
  }

  const confirmDownloadPick = () => {
    if (!downloadPick) return
    const { cand, rel } = downloadPick
    if (downloadBlockReason(rel, isAndroid) !== null) return
    setDownloadSheetOpen(false)
    if (cand) {
      // Make the chosen source the current one, then download it
      // with its own provider + fallback pool.
      handlePickCandidateRelease(cand, rel)
      void handleDownload(rel, undefined, { provider: cand.provider, pool: cand.releases })
    } else {
      setSelectedRelease(rel)
      void handleDownload(rel, undefined, { provider: servedBy, pool: releases })
    }
  }

  // The update notice is dismissed per version: only the version the user
  // tapped "Not now" on stays hidden. A newer latest_version reappears.
  const updateDismissed =
    !!updateInfo?.latest_version && dismissedUpdateVersion === updateInfo.latest_version
  // Popup: only a strictly newer, installable release, never dismissed,
  // never on preview builds (stable can't install over a preview), and
  // only when notifications are on. One background check on open feeds it.
  const showUpdatePopup =
    updateNotifications &&
    !IS_PREVIEW_BUILD &&
    !!updateInfo?.update_available &&
    !!updateInfo.latest_version &&
    isNewerVersion(updateInfo.latest_version, updateInfo.current_version) &&
    !updateDismissed

  // Shared props for the update card in Settings. The top popup is
  // separate (UpdateNotificationPopup) and dismissible per version.
  // currentVersion is also the version shown on the About sub-screen.
  const currentVersion = updateInfo?.current_version ?? '0.2.4'
  const updateCardProps = {
    currentVersion,
    info: updateInfo,
    autoUpdate,
    onToggleAutoUpdate: handleToggleAutoUpdate,
    lastChecked: updateLastChecked,
    checking: updateChecking,
    onCheckNow: handleCheckUpdate,
    downloading: updateDownloading,
    downloadProgress: updateProgress,
    downloadedPath: downloadedUpdatePath,
    installing: updateInstalling,
    onDownload: handleDownloadUpdate,
    onInstall: handleInstallUpdate,
    onOpenInstallSettings: handleOpenInstallSettings,
    needsInstallPermission,
    status: updateStatus,
    dismissed: updateDismissed,
    onDismissUpdate: handleDismissUpdate,
    onShowUpdate: handleShowUpdate,
    isPreviewBuild: IS_PREVIEW_BUILD,
  }

  return (
    <div
      style={visualViewportHeight ? { height: `${visualViewportHeight}px` } : undefined}
      className="h-[100dvh] w-screen flex flex-col linear-canvas text-[#F7F8F8] overflow-hidden select-none relative"
    >
      {/* Drifting Subtle Ambient Light Orbs */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden z-0">
        <div
          className="ambient-orb-a absolute -top-40 left-1/2 -translate-x-1/2 w-[780px] h-[420px] rounded-full opacity-55"
          style={{
            background:
              'radial-gradient(circle, rgba(118, 128, 224, 0.22) 0%, rgba(72, 85, 160, 0.06) 48%, transparent 72%)',
            filter: 'blur(60px)',
          }}
        />
        <div
          className="ambient-orb-b absolute top-[44%] left-[18%] w-[460px] h-[460px] rounded-full opacity-40"
          style={{
            background: 'radial-gradient(circle, rgba(95, 130, 210, 0.14) 0%, transparent 68%)',
            filter: 'blur(70px)',
          }}
        />
        <div
          className="ambient-orb-a absolute top-[35%] right-[14%] w-[420px] h-[420px] rounded-full opacity-35"
          style={{
            background: 'radial-gradient(circle, rgba(160, 125, 220, 0.12) 0%, transparent 68%)',
            filter: 'blur(70px)',
          }}
        />
      </div>

      {/* Floating Liquid Glass Navigation Pill (Iconly "Video App": active tab is
          a filled pill, other tabs icon-only) + red resume-play button that
          replaces the old round + button and resumes the last video watched. */}
      <header
        className={`fixed bottom-3 inset-x-3 sm:static sm:pt-5 sm:px-6 items-center justify-center shrink-0 z-30 pointer-events-none pb-[env(safe-area-inset-bottom)] sm:pb-0 ${
          keyboardOpen ? 'hidden sm:flex' : 'flex'
        }`}
      >
        <div className="pointer-events-auto flex items-center gap-2">
          <nav
            aria-label="Main navigation"
            className="liquid-glass-pill bg-white/[0.08] border border-white/[0.16] shadow-[0_14px_40px_rgba(0,0,0,0.55)] rounded-full p-1.5 flex items-center gap-1 max-w-full overflow-x-auto"
          >
            {navLinks.map((item) => {
              const active = page === item.id && !selectedCatalog
              return (
                <button
                  key={item.id}
                  onClick={() => navigateTo(item.id)}
                  title={item.label}
                  aria-label={item.label}
                  aria-current={active ? 'page' : undefined}
                  className={`relative px-3.5 sm:px-3 py-2.5 sm:py-2 rounded-full text-xs font-medium inline-flex items-center gap-2 transition-all duration-200 z-10 shrink-0 active:scale-95 ${
                    active ? 'text-[#08090A] font-semibold' : 'text-[#A0A5B0] hover:text-zinc-100'
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="liquid-nav-pill"
                      transition={SPRING_SNAPPY}
                      className="absolute inset-0 rounded-full bg-white shadow-[0_4px_16px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,1)] -z-10"
                    />
                  )}
                  {item.icon}
                  {active && <span>{item.label}</span>}
                </button>
              )
            })}
          </nav>
          <button
            onClick={handleResumeLast}
            disabled={!lastWatched}
            title={lastWatched ? `Resume ${lastWatched.title}` : 'Nothing watched yet'}
            aria-label="Resume last watched"
            className="w-12 h-12 sm:w-14 sm:h-14 rounded-full bg-[#FF3B30] hover:bg-[#ff5147] disabled:opacity-40 disabled:pointer-events-none text-white flex items-center justify-center shadow-[0_10px_28px_rgba(255,59,48,0.45)] transition-all active:scale-95 shrink-0"
          >
            <Play className="w-5 h-5 fill-current ml-0.5" />
          </button>
        </div>
      </header>

      {/* Main Content Area */}
      <main
        onScroll={(e) => {
          if (page === 'browse' && !selectedCatalog) {
            browseScrollRef.current[browseFilter] = e.currentTarget.scrollTop
          }
        }}
        className={`flex-1 overflow-y-auto overflow-x-clip px-4 sm:px-6 pt-[max(1rem,env(safe-area-inset-top))] sm:pt-0 relative z-10 ${
          mobileSearchActive ? 'pb-3 sm:pb-10' : 'pb-[calc(8.5rem+env(safe-area-inset-bottom))] sm:pb-10'
        }`}
      >
        <AnimatePresence mode="wait">
          {selectedCatalog ? (
            /* Detail View */
            <motion.div key={viewKey} {...PAGE_TRANSITION} className="max-w-4xl w-full min-w-0 mx-auto pt-8 pb-10 sm:pb-0">
              {/* Prominent icon-only back button (global rule) — no
                  "Back" / parent-page text next to it. */}
              <div className="mb-6">
                <ProminentBackButton onBack={closeDetail} />
              </div>

              <LiquidGlass radius={34} bezelWidth={22} className="p-5 sm:p-8" refract={false}>
                {/* items-stretch (not items-center) on mobile: with a
                    column flex, items-center sizes the text column to
                    its max-content — the unwrapped single-line width of
                    the episode chip row — so many-episode series made
                    the whole page wider than the screen, clipped on
                    both sides. Stretch + w-full keeps it viewport-wide
                    and the chips wrap inside it. */}
                <div className="flex flex-col md:flex-row gap-6 sm:gap-8 items-stretch md:items-start min-w-0">
                  <motion.div
                    initial={{ opacity: 0, scale: 0.94 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={SPRING_SOFT}
                    className="w-36 sm:w-44 aspect-[2/3] rounded-[20px] poster-specular-frame shrink-0 self-center md:self-auto overflow-hidden shadow-2xl"
                  >
                    <PosterArt
                      title={details?.title ?? selectedCatalog.title}
                      year={details?.year ?? selectedCatalog.year}
                      posterUrl={details?.poster_url ?? selectedCatalog.poster_url}
                      showOverlayText={false}
                    />
                  </motion.div>

                  <div className="flex-1 min-w-0 w-full max-w-full">
                    <div className="flex items-center gap-2.5 mb-2.5">
                      {details?.imdb_rating && (
                        <span className="font-mono text-[11px] px-2.5 py-0.5 rounded-full bg-white/[0.08] text-zinc-200 border border-white/[0.1]">
                          ★ {details.imdb_rating}
                        </span>
                      )}
                      <span className="font-mono text-[11px] text-[#8A8F98]">
                        {details?.year ?? selectedCatalog.year ?? ''}
                        {details?.duration ? ` · ${details.duration}` : ''}
                      </span>
                      <span className="font-mono text-[10px] uppercase px-2 py-0.5 rounded-full bg-white/[0.06] text-[#8A8F98]">
                        {selectedCatalog.id.provider}
                      </span>
                    </div>

                    <h1 className="text-3xl font-semibold tracking-tight text-white break-words">
                      {details?.title ?? selectedCatalog.title}
                    </h1>
                    {details?.tagline && (
                      <p className="text-xs text-[#8A8F98] mt-1">{details.tagline}</p>
                    )}

                    {details?.genres && details.genres.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 mt-3.5">
                        {details.genres.slice(0, 5).map((g) => (
                          <span
                            key={g}
                            className="text-[11px] px-2.5 py-0.5 rounded-full bg-white/[0.05] border border-white/[0.08] text-zinc-300"
                          >
                            {g}
                          </span>
                        ))}
                      </div>
                    )}

                    {detailsLoading ? (
                      <div className="text-xs text-[#8A8F98] mt-5">
                        <PopcornLoading inline size={36} label="Loading…" />
                      </div>
                    ) : (
                      <p className="text-sm text-zinc-300 leading-relaxed mt-4 max-w-2xl break-words">
                        {details?.description ?? 'No synopsis available for this title.'}
                      </p>
                    )}

                    {/* Season & Episode Picker for Series */}
                    {activeSeasons.length > 0 && (
                      <div className="mt-5 space-y-2.5 min-w-0 max-w-full">
                        <div className="flex flex-wrap gap-1.5 min-w-0 max-w-full">
                          {activeSeasons.map((s) => (
                            <button
                              key={s.number}
                              onClick={() =>
                                handleEpisodeSelect(s.number, s.episodes[0]?.number ?? 1)
                              }
                              className={`px-3 py-1 rounded-full text-xs font-mono transition-colors ${
                                selectedSeason === s.number
                                  ? 'bg-white text-[#08090A] font-medium'
                                  : 'bg-white/[0.06] text-[#8A8F98] hover:text-white'
                              }`}
                            >
                              S{String(s.number).padStart(2, '0')}
                            </button>
                          ))}
                        </div>
                        {currentSeasonObj && (
                          <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto overflow-x-hidden pr-1 min-w-0 max-w-full">
                            {currentSeasonObj.episodes.map((ep) => (
                              <button
                                key={ep.number}
                                onClick={() =>
                                  handleEpisodeSelect(currentSeasonObj.number, ep.number)
                                }
                                title={ep.title ?? `Episode ${ep.number}`}
                                className={`px-2.5 py-1 rounded-[10px] text-[11px] font-mono transition-colors ${
                                  selectedEpisode === ep.number
                                    ? 'bg-white/[0.2] text-white border border-white/[0.28]'
                                    : 'bg-white/[0.04] text-[#8A8F98] hover:text-white'
                                }`}
                              >
                                E{String(ep.number).padStart(2, '0')}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Picker rows: provider / quality / audio / captions,
                        all choosable in one place above Play. Current
                        choice marked; audio row hides when the source
                        offers no known languages (never invented). */}
                    {details && !detailsLoading && (
                      <div className="mt-6 rounded-[18px] border border-white/[0.1] bg-white/[0.03] px-3 py-1 min-w-0 max-w-full overflow-hidden">
                        <PickerRow
                          label="All sources"
                          value={
                            drawerAltLoading
                              ? 'Checking all sources…'
                              : providerOptions.length > 0
                                ? `${providerOptions.length + 1} sources · Playing from ${providerLabel(servedBy)}`
                                : `Playing from ${providerLabel(servedBy)}`
                          }
                          open={pickerOpen === 'provider'}
                          onToggle={() =>
                            setPickerOpen(pickerOpen === 'provider' ? null : 'provider')
                          }
                        >
                          <div className="max-h-[55vh] overflow-y-auto pr-0.5">
                            <AllSourcesCompare
                              currentProvider={servedBy}
                              currentReleases={releases}
                              currentDetails={details}
                              candidates={providerOptions}
                              selectedRelease={selectedRelease}
                              pinnedProvider={pinnedProvider}
                              loading={drawerAltLoading}
                              onPickCurrent={(rel) => {
                                setSelectedRelease(rel)
                                setPickerOpen(null)
                              }}
                              onPickCandidate={(cand, rel) => {
                                handlePickCandidateRelease(cand, rel)
                                setPickerOpen(null)
                              }}
                              onTogglePin={(cand) => void handleTogglePin(cand)}
                            />
                          </div>
                        </PickerRow>

                        <PickerRow
                          label="Quality"
                          value={
                            streamsLoading
                              ? 'Loading streams…'
                              : selectedRelease
                                ? `${selectedRelease.quality ?? 'Auto'} · ${formatBytes(selectedRelease.size_bytes)}`
                                : 'No streams'
                          }
                          open={pickerOpen === 'quality'}
                          onToggle={() =>
                            setPickerOpen(pickerOpen === 'quality' ? null : 'quality')
                          }
                        >
                          {releases.length > 0 ? (
                            <div className="max-h-[50vh] overflow-y-auto pr-0.5">
                              <ReleaseOptions
                                releases={releases}
                                selectedRelease={selectedRelease}
                                onPick={(rel) => {
                                  setSelectedRelease(rel)
                                  setPickerOpen(null)
                                }}
                              />
                            </div>
                          ) : streamsLoading ? (
                              <p className="text-xs text-[#8A8F98] px-0.5 py-1">
                                <PopcornLoading inline size={32} label="Loading…" />
                              </p>
                            ) : (
                              <p className="text-xs text-[#8A8F98] px-0.5 py-1">
                                No streams found.
                              </p>
                            )}
                        </PickerRow>

                        {detailAudios.length > 0 && (
                          <PickerRow
                            label="Audio"
                            value={currentAudio ?? 'Choose'}
                            open={pickerOpen === 'audio'}
                            onToggle={() =>
                              setPickerOpen(pickerOpen === 'audio' ? null : 'audio')
                            }
                          >
                            <div className="flex flex-wrap gap-1.5">
                              {detailAudios.map((lang) => (
                                <button
                                  key={lang}
                                  onClick={() => handlePickAudio(lang)}
                                  className={`px-3 py-1.5 rounded-full text-xs transition-colors inline-flex items-center gap-1.5 ${
                                    currentAudio === lang
                                      ? 'bg-white text-[#08090A] font-medium'
                                      : 'bg-white/[0.06] text-zinc-200 hover:bg-white/[0.1]'
                                  }`}
                                >
                                  {currentAudio === lang && <Check className="w-3 h-3" />}
                                  {lang}
                                </button>
                              ))}
                            </div>
                          </PickerRow>
                        )}

                        {!streamsLoading && (
                          <PickerRow
                            label="Captions"
                            value={selectedSubtitle?.name ?? 'Off'}
                            open={pickerOpen === 'captions'}
                            onToggle={() =>
                              setPickerOpen(pickerOpen === 'captions' ? null : 'captions')
                            }
                          >
                            {subtitles.length > 0 ? (
                              <div className="space-y-1 max-h-[40vh] overflow-y-auto pr-0.5">
                                <button
                                  onClick={() => {
                                    setSelectedSubtitle(null)
                                    setPickerOpen(null)
                                  }}
                                  className={`w-full text-left px-3 py-2 rounded-[12px] text-xs flex items-center justify-between transition-colors ${
                                    selectedSubtitle === null
                                      ? 'bg-white/[0.12] text-white'
                                      : 'text-[#8A8F98] hover:bg-white/[0.05] hover:text-white'
                                  }`}
                                >
                                  <span>Off</span>
                                  {selectedSubtitle === null && (
                                    <Check className="w-3.5 h-3.5 text-white" />
                                  )}
                                </button>
                                {subtitles.map((sub) => (
                                  <button
                                    key={sub.url}
                                    onClick={() => {
                                      setSelectedSubtitle(sub)
                                      setPickerOpen(null)
                                    }}
                                    className={`w-full text-left px-3 py-2 rounded-[12px] text-xs flex items-center justify-between transition-colors ${
                                      selectedSubtitle?.url === sub.url
                                        ? 'bg-white/[0.12] text-white'
                                        : 'text-[#8A8F98] hover:bg-white/[0.05] hover:text-white'
                                    }`}
                                  >
                                    <span className="truncate">{sub.name}</span>
                                    {selectedSubtitle?.url === sub.url && (
                                      <Check className="w-3.5 h-3.5 text-white shrink-0" />
                                    )}
                                  </button>
                                ))}
                              </div>
                            ) : (
                              <p className="text-xs text-[#8A8F98] px-0.5 py-1">
                                {servedBy !== 'moviebox'
                                  ? `No captions for this provider (${providerLabel(servedBy)}).`
                                  : 'No captions for this title.'}
                              </p>
                            )}
                          </PickerRow>
                        )}
                      </div>
                    )}

                    {(() => {
                      const best = bestOverallRelease([
                        releases,
                        ...providerOptions.map((c) => c.releases),
                      ])
                      if (!best || best === selectedRelease) return null
                      const owner = providerOptions.find((c) =>
                        c.releases.includes(best),
                      )
                      return (
                        <button
                          onClick={() => {
                            if (owner) handlePickCandidateRelease(owner, best)
                            else setSelectedRelease(best)
                          }}
                          className="mt-4 w-full text-left rounded-[14px] border border-emerald-400/25 bg-emerald-400/[0.07] px-4 py-3 flex items-center gap-3 hover:bg-emerald-400/[0.12] transition-colors"
                        >
                          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-400/15 text-emerald-300 shrink-0">
                            Best
                          </span>
                          <span className="flex-1 min-w-0 text-xs text-emerald-100/90 truncate">
                            {providerLabel(owner?.provider ?? servedBy)} ·{' '}
                            {best.quality ?? 'Auto'} · {formatBytes(best.size_bytes)}
                            {best.language ? ` · ${best.language}` : ''}
                            {isTorrentRelease(best) ? ' · Torrent' : ''}
                          </span>
                          <span className="text-[11px] text-emerald-300 shrink-0">Use</span>
                        </button>
                      )
                    })()}

                    <div className="flex flex-wrap items-center gap-2.5 mt-7 min-w-0 max-w-full">
                      <motion.button
                        autoFocus={!isAndroid}
                        whileHover={{ scale: 1.02 }}
                        whileTap={{ scale: 0.97 }}
                        transition={SPRING_SNAPPY}
                        onClick={() => handlePlay()}
                        disabled={launchingPlayer || detailsLoading || !details}
                        className="h-9 px-5 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 disabled:opacity-60 text-xs font-medium inline-flex items-center gap-2 transition-colors shadow-lg"
                      >
                        {launchingPlayer || streamsLoading || detailsLoading ? (
                          <PopcornAnimation size={22} className="block shrink-0" />
                        ) : (
                          <Play className="w-3.5 h-3.5 fill-current" />
                        )}
                        {launchingPlayer
                          ? `Launching ${formatPlayerName(player)}...`
                          : detailsLoading
                            ? 'Loading details...'
                            : !details
                              ? 'Details unavailable'
                              : streamsLoading
                                ? 'Loading streams...'
                                : selectedRelease && isTorrentRelease(selectedRelease)
                                  ? 'Play in torrent app'
                                  : `Play in ${formatPlayerName(player)}`}
                      </motion.button>

                      {activeSeasons.length > 0 && (
                        <motion.button
                          whileHover={{ scale: 1.02 }}
                          whileTap={{ scale: 0.97 }}
                          transition={SPRING_SNAPPY}
                          onClick={handlePlayNextEpisode}
                          disabled={launchingPlayer}
                          className="h-9 px-4 rounded-full liquid-glass-pill text-xs text-zinc-100 inline-flex items-center gap-1.5"
                        >
                          <span>Next Ep →</span>
                        </motion.button>
                      )}

                      {/* Labelled "Sources" first: a bare quality ("1080p")
                          reads as a badge, not a provider switcher — the
                          user never found it. The picker rows above carry
                          the same choices; this opens the full drawer. */}
                      <motion.button
                        whileHover={{ scale: 1.02 }}
                        whileTap={{ scale: 0.97 }}
                        transition={SPRING_SNAPPY}
                        onClick={() => setDrawerOpen(true)}
                        className="h-9 px-4 rounded-full liquid-glass-pill text-xs text-zinc-100 inline-flex items-center gap-2"
                      >
                        <List className="w-3.5 h-3.5" />
                        <span>
                          Sources
                          {selectedRelease?.quality ? ` · ${selectedRelease.quality}` : ''}
                          {selectedRelease && isPreviewRelease(selectedRelease) ? ' (Preview)' : ''}
                          {selectedRelease && isTorrentRelease(selectedRelease) ? ' (Torrent)' : ''}
                          {selectedSubtitle ? ` · ${selectedSubtitle.name}` : ''}
                        </span>
                      </motion.button>

                      {/* Provenance chip: persistent, not a toast — shows
                          where the streams actually came from after a
                          switch. Tap opens the drawer (alternatives). */}
                      {switchedFrom && (
                        <motion.button
                          whileHover={{ scale: 1.02 }}
                          whileTap={{ scale: 0.97 }}
                          transition={SPRING_SNAPPY}
                          onClick={() => setDrawerOpen(true)}
                          title={`Switched from ${providerLabel(switchedFrom)} — tap for other sources`}
                          className="h-9 px-3 rounded-full bg-white/[0.08] border border-white/[0.12] text-xs text-zinc-100 inline-flex items-center gap-1.5"
                        >
                          <span>
                            Full {details?.media_type === 'series' ? 'episode' : 'movie'} ·{' '}
                            {providerLabel(servedBy)}
                          </span>
                        </motion.button>
                      )}

                      <motion.button
                        whileHover={{ scale: 1.02 }}
                        whileTap={{ scale: 0.97 }}
                        transition={SPRING_SNAPPY}
                        onClick={openDownloadSheet}
                        className="h-9 px-4 rounded-full liquid-glass-pill text-xs text-zinc-200 inline-flex items-center gap-1.5"
                      >
                        <Download className="w-3.5 h-3.5" />
                        Download
                      </motion.button>

                      <motion.button
                        whileHover={{ scale: 1.05 }}
                        whileTap={{ scale: 0.94 }}
                        transition={SPRING_SNAPPY}
                        onClick={handleToggleFavorite}
                        className={`h-9 w-9 rounded-full flex items-center justify-center transition-colors ${
                          isFavorited
                            ? 'bg-white/[0.16] border border-white/[0.28] text-white'
                            : 'liquid-glass-pill text-[#8A8F98] hover:text-white'
                        }`}
                      >
                        <Heart className={`w-3.5 h-3.5 ${isFavorited ? 'fill-current' : ''}`} />
                      </motion.button>
                    </div>

                    {/* Landed switch, in plain words (§4 visibility): the
                        transient "Checking Dramachi…" line is gone by now,
                        so this banner is the persistent proof a switch
                        happened. The provenance chip stays next to it. */}
                    {switchedFrom && !streamsLoading && (
                      <div className="mt-4 rounded-[14px] border border-emerald-400/30 bg-emerald-400/[0.08] px-4 py-3 flex flex-wrap items-center gap-3">
                        <Check className="w-4 h-4 text-emerald-300 shrink-0" />
                        <p className="flex-1 min-w-[200px] text-xs text-emerald-100/90">
                          Switched to {providerLabel(servedBy)} — full{' '}
                          {details?.media_type === 'series' ? 'episode' : 'movie'} found
                          {switchReason === 'preview_only'
                            ? ` (was only a 15-min preview on ${providerLabel(switchedFrom)})`
                            : switchReason === 'preferred_unreachable'
                              ? ` (${providerLabel(switchedFrom)} couldn't be reached)`
                              : ` (no streams on ${providerLabel(switchedFrom)} for this title)`}
                        </p>
                        <button
                          onClick={() => setDrawerOpen(true)}
                          className="h-8 px-4 rounded-full bg-emerald-300 text-[#08090A] hover:bg-emerald-200 text-xs font-medium transition-colors"
                        >
                          See other sources
                        </button>
                      </div>
                    )}

                    {selectedRelease && isTorrentRelease(selectedRelease) && !streamsLoading && (
                      <div className="mt-4 rounded-[14px] border border-white/[0.12] bg-white/[0.04] px-4 py-3 flex flex-wrap items-center gap-3">
                        <p className="flex-1 min-w-[200px] text-xs text-zinc-300">
                          Torrent stream — it plays inside MovieBox. Small files
                          (up to 5 GB) can stream over mobile data; big files
                          need Wi-Fi, and on mobile data they open in a torrent
                          app instead. With a debrid key for Torrentio in
                          Settings → Stream Addons it also plays inside MovieBox.
                        </p>
                      </div>
                    )}

                    {/* In-app torrent stream status: download progress while
                        it feeds the player, with a Stop button — the stream
                        keeps running (and downloading) until it is stopped,
                        playback ends, or this title is closed. */}
                    {torrentActive && (
                      <div className="mt-4 rounded-[14px] border border-white/[0.12] bg-white/[0.04] px-4 py-3 flex flex-wrap items-center gap-3">
                        <PopcornAnimation size={22} className="block shrink-0" />
                        <p className="flex-1 min-w-[200px] text-xs text-zinc-300">
                          Torrent stream active
                          {torrentStatus?.file_name ? ` — ${torrentStatus.file_name}` : ''}
                          {torrentStatus?.file_size_bytes
                            ? ` · ${formatBytes(torrentStatus.downloaded_bytes)} of ${formatBytes(torrentStatus.file_size_bytes)}`
                            : torrentStatus
                              ? ` · ${formatBytes(torrentStatus.downloaded_bytes)} downloaded`
                              : ''}
                          {torrentStatus && torrentStatus.download_speed_bps > 0
                            ? ` · ${formatBytes(torrentStatus.download_speed_bps)}/s`
                            : ''}
                          {torrentStatus && torrentStatus.peers_connected > 0
                            ? ` · ${torrentStatus.peers_connected} peers`
                            : ''}
                        </p>
                        <button
                          onClick={() => void stopTorrentIfActive()}
                          className="h-8 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium transition-colors"
                        >
                          Stop torrent
                        </button>
                      </div>
                    )}


                    {/* Desktop embedded player controls: real mpv track
                        list via IPC (bundled mpv in AppImage/exe, system
                        mpv fallback). Audio/captions switch live. */}
                    {!isAndroid && playerPolling && desktopTracks?.running && (
                      <div className="mt-4 rounded-[14px] border border-white/[0.12] bg-white/[0.04] px-4 py-3 space-y-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-medium text-white">
                            Now playing{desktopTracks.bundled ? ' · built-in player' : ''}
                          </span>
                          <span className="text-xs text-[#8A8F98]">
                            {formatClock(desktopTracks.position_seconds)}
                            {desktopTracks.duration_seconds > 0
                              ? ` / ${formatClock(desktopTracks.duration_seconds)}`
                              : ''}
                          </span>
                          <div className="ml-auto flex items-center gap-1.5">
                            <button
                              onClick={() => void desktopPlayerControl('seek', -10).catch(() => {})}
                              className="h-8 px-3 rounded-full bg-white/[0.07] hover:bg-white/[0.13] text-xs text-white transition-colors"
                            >
                              -10s
                            </button>
                            <button
                              onClick={() => void desktopPlayerControl('toggle-pause').catch(() => {})}
                              className="h-8 px-3 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium transition-colors"
                            >
                              {desktopTracks.paused ? 'Play' : 'Pause'}
                            </button>
                            <button
                              onClick={() => void desktopPlayerControl('seek', 10).catch(() => {})}
                              className="h-8 px-3 rounded-full bg-white/[0.07] hover:bg-white/[0.13] text-xs text-white transition-colors"
                            >
                              +10s
                            </button>
                            <button
                              onClick={() => void desktopPlayerControl('volume-down').catch(() => {})}
                              aria-label="Volume down"
                              className="h-8 px-3 rounded-full bg-white/[0.07] hover:bg-white/[0.13] text-xs text-white transition-colors"
                            >
                              Vol -
                            </button>
                            <span className="text-xs text-[#8A8F98] w-9 text-center">
                              {Math.round(desktopTracks.volume)}%
                            </span>
                            <button
                              onClick={() => void desktopPlayerControl('volume-up').catch(() => {})}
                              aria-label="Volume up"
                              className="h-8 px-3 rounded-full bg-white/[0.07] hover:bg-white/[0.13] text-xs text-white transition-colors"
                            >
                              Vol +
                            </button>
                          </div>
                        </div>
                        {desktopTracks.audio.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] uppercase tracking-wide text-[#8A8F98] mr-1">
                              Audio
                            </span>
                            {desktopTracks.audio.map((t) => (
                              <button
                                key={t.id}
                                onClick={() =>
                                  void desktopPlayerControl('set-audio', t.id)
                                    .then(() => getDesktopTracks().then(setDesktopTracks))
                                    .catch((e) => showToast(String(e)))
                                }
                                className={`h-8 px-3 rounded-full text-xs transition-colors ${
                                  t.selected
                                    ? 'bg-white text-[#08090A] font-medium'
                                    : 'bg-white/[0.07] text-white hover:bg-white/[0.13]'
                                }`}
                              >
                                {trackLanguageLabel(t)}
                                {t.channels ? ` · ${t.channels >= 6 ? '5.1' : t.channels === 2 ? 'Stereo' : `${t.channels}ch`}` : ''}
                              </button>
                            ))}
                          </div>
                        )}
                        {desktopTracks.subtitles.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] uppercase tracking-wide text-[#8A8F98] mr-1">
                              Captions
                            </span>
                            <button
                              onClick={() =>
                                void desktopPlayerControl('set-subtitle', -1)
                                  .then(() => getDesktopTracks().then(setDesktopTracks))
                                  .catch((e) => showToast(String(e)))
                              }
                              className={`h-8 px-3 rounded-full text-xs transition-colors ${
                                desktopTracks.subtitles.every((t) => !t.selected)
                                  ? 'bg-white text-[#08090A] font-medium'
                                  : 'bg-white/[0.07] text-white hover:bg-white/[0.13]'
                              }`}
                            >
                              Off
                            </button>
                            {desktopTracks.subtitles.map((t) => (
                              <button
                                key={t.id}
                                onClick={() =>
                                  void desktopPlayerControl('set-subtitle', t.id)
                                    .then(() => getDesktopTracks().then(setDesktopTracks))
                                    .catch((e) => showToast(String(e)))
                                }
                                className={`h-8 px-3 rounded-full text-xs transition-colors ${
                                  t.selected
                                    ? 'bg-white text-[#08090A] font-medium'
                                    : 'bg-white/[0.07] text-white hover:bg-white/[0.13]'
                                }`}
                              >
                                {trackLanguageLabel(t)}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {previewOnly && !previewAcked && !streamsLoading && (
                      <div className="mt-4 rounded-[14px] border border-amber-400/30 bg-amber-400/[0.08] px-4 py-3 flex flex-wrap items-center gap-3">
                        <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0" />
                        <p className="flex-1 min-w-[200px] text-xs text-amber-100/90">
                          Only a 15-min preview is available for this title on{' '}
                          {providerLabel(servedBy)} — it will stop at 15 minutes.
                        </p>
                        <button
                          onClick={() => {
                            setPreviewAcked(true)
                            void handlePlay(undefined, true)
                          }}
                          className="h-8 px-4 rounded-full bg-amber-300 text-[#08090A] hover:bg-amber-200 text-xs font-medium transition-colors"
                        >
                          Play preview anyway
                        </button>
                      </div>
                    )}

                    {/* Switch status line (§4): "Checking Dramachi…" while the walk runs. */}
                    {switchNote && streamsLoading && (
                      <div className="mt-4 flex items-center gap-2 text-xs text-[#8A8F98]">
                        <PopcornAnimation size={22} className="block shrink-0" />
                        <span>{switchNote}</span>
                      </div>
                    )}

                    {/* Ambiguous match (0.70–0.89): ask once, inline — never auto-play. */}
                    {pendingCandidate && !streamsLoading && (
                      <div className="mt-4 rounded-[14px] border border-white/[0.12] bg-white/[0.05] px-4 py-3 flex flex-wrap items-center gap-3">
                        <p className="flex-1 min-w-[200px] text-xs text-zinc-200">
                          Found {pendingCandidate.details.title}
                          {pendingCandidate.details.year
                            ? ` (${pendingCandidate.details.year})`
                            : ''}{' '}
                          on {providerLabel(pendingCandidate.provider)} — is this the same{' '}
                          {details?.media_type === 'series' ? 'show' : 'movie'}?
                        </p>
                        <button
                          onClick={() => {
                            const c = pendingCandidate
                            if (!details) return
                            const siblings = details.dubs.map((x) => x.subject_id)
                            void loadStreams(c.provider, c.details.id.value, selectedSeason, selectedEpisode, siblings, {
                              title: details.title,
                              year: details.year,
                              mediaType: details.media_type,
                              autoSwitch: false,
                            })
                          }}
                          className="h-8 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium transition-colors"
                        >
                          Yes, play
                        </button>
                        <button
                          onClick={() => {
                            rejectedCandidatesRef.current.add(
                              `${pendingCandidate.provider}:${pendingCandidate.details.id.value}`,
                            )
                            advanceAfterRejection(alternatives)
                          }}
                          className="h-8 px-4 rounded-full liquid-glass-pill text-xs text-zinc-200 transition-colors"
                        >
                          No, keep looking
                        </button>
                      </div>
                    )}

                    {/* Manual fallback when auto-switch is OFF (§8 step 2 button). */}
                    {!autoSwitch &&
                      !streamsLoading &&
                      details &&
                      !pendingCandidate &&
                      !noProvider &&
                      (previewOnly || releases.length === 0) && (
                        <div className="mt-4">
                          <button
                            onClick={() => void handleTryAnotherProvider()}
                            className="h-9 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium transition-colors"
                          >
                            Try another provider
                          </button>
                          <p className="text-[11px] text-[#8A8F98] mt-2">
                            Look for a full-length copy on Dramachi or 4KHDHub.
                          </p>
                        </div>
                      )}

                    {/* §6 empty states, in place of the stream list. */}
                    {noProvider && !streamsLoading && details && (
                      <div className="mt-4 rounded-[14px] border border-white/[0.12] bg-white/[0.04] px-4 py-3 space-y-2">
                        {noProvider.unreachable.length > 0 ? (
                          <p className="text-xs text-zinc-200">
                            Couldn&apos;t reach{' '}
                            {noProvider.unreachable.map(providerLabel).join(', ')} — its
                            results aren&apos;t in this check.
                          </p>
                        ) : noProvider.preview_only ? (
                          <p className="text-xs text-zinc-200">
                            Only a 15-min preview exists for this title.
                          </p>
                        ) : (
                          <p className="text-xs text-zinc-200">
                            Not available on any provider right now.
                          </p>
                        )}
                        <p className="text-[11px] text-[#8A8F98]">
                          Checked: {noProvider.checked.map(providerLabel).join(', ') || '—'}
                          {(noProvider.unchecked ?? []).length > 0
                            ? ` · Not checked (ran out of time): ${(noProvider.unchecked ?? []).map(providerLabel).join(', ')}`
                            : ''}
                        </p>
                        {!noProvider.preview_only && noProvider.unreachable.length === 0 && (
                          <p className="text-[11px] text-[#8A8F98]">
                            Check the spelling or year, or try again later — catalogs change.
                            Installing a Stremio stream addon would widen the search.
                          </p>
                        )}
                        {selectedRelease && !isPreviewRelease(selectedRelease) && (
                          <button
                            onClick={openDownloadSheet}
                            className="h-8 px-4 rounded-full liquid-glass-pill text-xs text-zinc-200 transition-colors"
                          >
                            Download full {selectedRelease.quality ?? 'copy'}
                          </button>
                        )}
                        <div>
                          <button
                            onClick={() => {
                              if (!details) return
                              // Explicit Retry = fresh source search.
                              if (alternativesKeyRef.current) {
                                alternativesCacheRef.current.delete(
                                  alternativesKeyRef.current,
                                )
                              }
                              const siblings = details.dubs.map((x) => x.subject_id)
                              void loadStreams(details.id.provider, details.id.value, selectedSeason, selectedEpisode, siblings, {
                                title: details.title,
                                year: details.year,
                                mediaType: details.media_type,
                              })
                            }}
                            className="h-8 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium transition-colors"
                          >
                            Retry
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </LiquidGlass>
            </motion.div>
          ) : page === 'home' ? (
            /* First Screen: Full Blank Canvas + Big MovieBox Logo + Centered Glass Search Bar
               (on mobile when keyboard opens, logo collapses and search slides to the top) */
            <motion.div
              key="home"
              {...PAGE_TRANSITION}
              className={`h-full flex flex-col items-center max-w-2xl mx-auto transition-[padding] duration-300 ${
                mobileSearchActive ? 'justify-start pt-1' : 'justify-center -mt-8'
              }`}
            >
              <motion.div
                initial={{ opacity: 0, y: 12, scale: 0.96 }}
                animate={
                  mobileSearchActive
                    ? { opacity: 0, height: 0, marginBottom: 0, scale: 0.92 }
                    : { opacity: 1, height: 'auto', marginBottom: 36, scale: 1 }
                }
                transition={SPRING_SOFT}
                className="text-center overflow-hidden pointer-events-none shrink-0"
              >
                <h1 className="text-6xl sm:text-7xl font-semibold tracking-[-0.045em] bg-gradient-to-b from-white via-white to-zinc-500 bg-clip-text text-transparent pb-1">
                  MovieBox
                </h1>
              </motion.div>

              <motion.div
                initial={{ opacity: 0, y: 14, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ ...SPRING_SOFT, delay: mobileSearchActive ? 0 : 0.05 }}
                className={`w-full relative ${
                  mobileSearchActive ? 'flex-1 min-h-0 flex flex-col' : ''
                }`}
              >
                <LiquidGlass radius={22} bezelWidth={14} refractionScale={16} refract={false} className="shrink-0">
                  <div className="px-4 h-14 flex items-center gap-3">
                    {homeSearching ? (
                      <PopcornAnimation size={22} className="block shrink-0" />
                    ) : (
                      <Search className="w-4 h-4 text-[#8A8F98] shrink-0" />
                    )}
                    <input
                      ref={homeInputRef}
                      autoFocus={!isAndroid}
                      value={homeQuery}
                      onFocus={() => setHomeFocused(true)}
                      onBlur={() => setHomeFocused(false)}
                      onChange={(e) => setHomeQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowDown') {
                          e.preventDefault()
                          setHomeIndex((i) => Math.min(i + 1, Math.max(0, homeResults.length - 1)))
                        } else if (e.key === 'ArrowUp') {
                          e.preventDefault()
                          setHomeIndex((i) => Math.max(i - 1, 0))
                        } else if (e.key === 'Enter') {
                          e.preventDefault()
                          if (homeDebounceRef.current !== null || homeSearching) {
                            if (homeDebounceRef.current !== null) {
                              window.clearTimeout(homeDebounceRef.current)
                              homeDebounceRef.current = null
                            }
                            executeHomeSearch(homeQuery)
                          } else if (homeResults[homeIndex]) {
                            openDetail(homeResults[homeIndex])
                          }
                        } else if (e.key === 'Escape' && homeQuery) {
                          e.preventDefault()
                          setHomeQuery('')
                        }
                      }}
                      placeholder={`Search ${searchProvider === 'all' ? 'all sources' : searchProviderLabel}...`}
                      className="flex-1 min-w-0 bg-transparent text-sm text-white placeholder:text-[#8A8F98] focus:outline-none"
                    />
                    {renderSearchProviderPicker('home')}
                    {homeQuery ? (
                      <button
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => setHomeQuery('')}
                        aria-label="Clear search"
                        className="text-[#8A8F98] hover:text-white transition-colors"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    ) : mobileSearchActive ? (
                      <button
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setHomeFocused(false)
                          homeInputRef.current?.blur()
                        }}
                        className="text-xs text-[#8A8F98] hover:text-white transition-colors px-1.5 py-1"
                      >
                        Cancel
                      </button>
                    ) : !isAndroid ? (
                      <kbd className="font-mono text-[10px] px-2 py-1 rounded-[8px] bg-white/[0.06] text-[#8A8F98] border border-white/[0.08]">
                        ⌘K
                      </kbd>
                    ) : null}
                  </div>
                </LiquidGlass>
                {renderSearchProviderChips('home')}

                <AnimatePresence>
                  {homeQuery.trim() && (
                    <motion.div
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -4 }}
                      transition={{ duration: 0.16, ease: 'easeOut' }}
                      className={
                        mobileSearchActive
                          ? 'mt-2.5 flex-1 min-h-0 flex flex-col z-40'
                          : 'absolute left-0 right-0 mt-2.5 z-40'
                      }
                    >
                      <LiquidGlass
                        radius={22}
                        bezelWidth={16}
                        refract={false}
                        className="p-2 bg-[#0B0C0F]/95 max-h-full overflow-hidden"
                      >
                        <div
                          ref={homeListRef}
                          style={
                            mobileResultsMaxHeight
                              ? { maxHeight: `${mobileResultsMaxHeight}px` }
                              : undefined
                          }
                          className={`space-y-1 overflow-y-auto overscroll-contain ${
                            mobileSearchActive ? '' : 'max-h-72'
                          }`}
                        >
                          {homeResults.map((item, idx) => (
                            <button
                              key={`${item.id.provider}-${item.id.value}`}
                              onMouseDown={(e) => e.preventDefault()}
                              onMouseEnter={() => setHomeIndex(idx)}
                              onClick={() => openDetail(item)}
                              className={`w-full px-3 py-2.5 rounded-[14px] flex items-center justify-between text-left transition-colors ${
                                idx === homeIndex
                                  ? 'bg-white/[0.11] text-white'
                                  : 'hover:bg-white/[0.06]'
                              }`}
                            >
                              <div className="flex items-center gap-3 min-w-0">
                                {item.poster_url ? (
                                  <img
                                    src={item.poster_url}
                                    alt=""
                                    loading="lazy"
                                    decoding="async"
                                    className="w-7 h-10 rounded-md object-cover shrink-0"
                                  />
                                ) : null}
                                <span className="font-mono text-[10px] uppercase px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98] shrink-0">
                                  {item.media_type}
                                </span>
                                <span className="text-xs font-medium text-white truncate">
                                  {item.title}
                                </span>
                              </div>
                              <div className="flex items-center gap-2 text-[#8A8F98] shrink-0 ml-2">
                                <span className="font-mono text-[11px]">{item.year ?? ''}</span>
                                <ArrowUpRight className="w-3.5 h-3.5" />
                              </div>
                            </button>
                          ))}
                          {homeSearching && homeResults.length === 0 && (
                            <div className="py-1">
                              <PopcornLoading size={56} label="Searching…" />
                              {Array.from({ length: 4 }).map((_, i) => (
                                <div
                                  key={i}
                                  className="px-3 py-2.5 flex items-center gap-3"
                                >
                                  <div className="w-7 h-10 rounded-md bg-white/[0.08] animate-pulse shrink-0" />
                                  <div className="flex-1 min-w-0 space-y-2">
                                    <div className="h-2.5 w-3/4 rounded bg-white/[0.08] animate-pulse" />
                                    <div className="h-2 w-1/3 rounded bg-white/[0.06] animate-pulse" />
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                          {!homeSearching && homeResults.length === 0 && (
                            <p className="text-xs text-[#8A8F98] text-center py-5">
                              No results for “{homeQuery}”
                            </p>
                          )}
                        </div>
                        {homeResults.length > 0 && !mobileSearchActive && (
                          <div className="px-3 pt-2 pb-1 mt-1 border-t border-white/[0.06] flex items-center justify-between text-[10px] font-mono text-[#8A8F98]">
                            <span>↑↓ Navigate</span>
                            <span>↵ Open · Esc Clear</span>
                          </div>
                        )}
                      </LiquidGlass>
                    </motion.div>
                  )}
                </AnimatePresence>
              </motion.div>

              <AnimatePresence>
                {!homeQuery.trim() && !mobileSearchActive && (
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 6 }}
                    transition={SPRING_SNAPPY}
                    className="flex items-center gap-2.5 mt-7"
                  >
                    {(
                      [
                        { id: 'browse', label: 'Browse Library' },
                        { id: 'history', label: 'Watch History' },
                        { id: 'live', label: 'Live TV' },
                      ] as const
                    ).map((pill) => (
                      <motion.button
                        key={pill.id}
                        whileHover={{ scale: 1.04, y: -1 }}
                        whileTap={{ scale: 0.96 }}
                        transition={SPRING_SNAPPY}
                        onClick={() => {
                          if (isAndroid && pill.id === 'live') {
                            setBrowseFilter('live')
                            navigateTo('browse')
                          } else if (isAndroid && pill.id === 'history') {
                            navigateTo('settings')
                          } else {
                            navigateTo(pill.id)
                          }
                        }}
                        className="px-4 py-1.5 rounded-full liquid-glass-pill text-xs text-[#8A8F98] hover:text-white transition-colors"
                      >
                        {pill.label}
                      </motion.button>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>

            </motion.div>
          ) : page === 'browse' ? (
            /* Browse Page */
            <motion.div
              key="browse"
              {...PAGE_TRANSITION}
              className="max-w-6xl mx-auto pt-8 space-y-6 [touch-action:pan-y]"
              onTouchStart={(e) => {
                const t = e.touches[0]
                browseTouchStart.current = t
                  ? {
                      x: t.clientX,
                      y: t.clientY,
                      lastX: t.clientX,
                      lastY: t.clientY,
                      t: Date.now(),
                    }
                  : null
              }}
              onTouchMove={(e) => {
                const t = e.touches[0]
                if (t && browseTouchStart.current) {
                  browseTouchStart.current.lastX = t.clientX
                  browseTouchStart.current.lastY = t.clientY
                }
              }}
              onTouchCancel={(e) => {
                // Nested scrollers (the Live TV channel list) can claim
                // the gesture and fire touchcancel instead of touchend,
                // which trapped users on Live TV — no swipe back. Run
                // the same section-turn check from the last tracked
                // position. touch-action: pan-y above keeps horizontal
                // swipes coming to us while vertical scroll stays native.
                const start = browseTouchStart.current
                browseTouchStart.current = null
                if (!start || selectedCatalog) return
                const dx = start.lastX - start.x
                const dy = start.lastY - start.y
                const dt = Date.now() - start.t
                if (
                  dt < 700 &&
                  Math.abs(dx) > 64 &&
                  Math.abs(dx) > Math.abs(dy) * 1.8 &&
                  !(e.target as HTMLElement).closest('input, textarea')
                ) {
                  const sections: BrowseFilter[] = [
                    'all',
                    'movie',
                    'series',
                    'anime',
                    'live',
                  ]
                  const idx = sections.indexOf(browseFilter)
                  const next = idx + (dx < 0 ? 1 : -1)
                  if (idx >= 0 && next >= 0 && next < sections.length) {
                    if (showSwipeHint) dismissSwipeHint()
                    setBrowseSwipeDir(dx < 0 ? 1 : -1)
                    setBrowseFilter(sections[next])
                    setBrowseFilterOpen(false)
                  }
                }
              }}
              onTouchEnd={(e) => {
                // Horizontal intent lock (like the player gestures):
                // a clear sideways thumb swipe turns the section page
                // (All → Movies → Series → Anime → Live TV, swipe
                // back returns); anything mostly vertical is scroll
                // and never switches. Swipe down at the top still
                // opens search.
                const start = browseTouchStart.current
                browseTouchStart.current = null
                const end = e.changedTouches[0]
                if (!start || !end || selectedCatalog) return
                const dx = end.clientX - start.x
                const dy = end.clientY - start.y
                const dt = Date.now() - start.t
                if (
                  dt < 700 &&
                  Math.abs(dx) > 64 &&
                  Math.abs(dx) > Math.abs(dy) * 1.8 &&
                  !(e.target as HTMLElement).closest('input, textarea')
                ) {
                  const sections: BrowseFilter[] = [
                    'all',
                    'movie',
                    'series',
                    'anime',
                    'live',
                  ]
                  const idx = sections.indexOf(browseFilter)
                  const next = idx + (dx < 0 ? 1 : -1)
                  if (idx >= 0 && next >= 0 && next < sections.length) {
                    if (showSwipeHint) dismissSwipeHint()
                    setBrowseSwipeDir(dx < 0 ? 1 : -1)
                    setBrowseFilter(sections[next])
                    setBrowseFilterOpen(false)
                  }
                  return
                }
                if (browseSearchOpen) return
                const mainEl = document.querySelector('main')
                if (dy > 60 && Math.abs(dy) > Math.abs(dx) && (!mainEl || mainEl.scrollTop <= 0)) {
                  setBrowseSearchOpen(true)
                }
              }}
            >
              {/* Design change: no top bar — a search icon and a folded
                  filter control. The search is a magnifier icon, not a bar;
                  tap it (or swipe down) to expand the bar. Favorites left
                  Browse and will live in the Settings redesign instead. */}
              <div className="flex items-center justify-between gap-3">
                <button
                  onClick={() => setBrowseSearchOpen((v) => !v)}
                  aria-label="Search browse"
                  className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors shrink-0 ${
                    browseSearchOpen
                      ? 'bg-white text-[#08090A]'
                      : 'liquid-glass-pill text-[#8A8F98] hover:text-white'
                  }`}
                >
                  <Search className="w-4 h-4" />
                </button>

                <button
                  onClick={() => setBrowseFilterOpen((v) => !v)}
                  className="h-9 px-4 rounded-full liquid-glass-pill text-xs text-white inline-flex items-center gap-1.5"
                >
                  <span>
                    {browseFilter === 'movie'
                      ? 'Movies'
                      : browseFilter === 'series'
                        ? 'Series'
                        : browseFilter === 'anime'
                          ? 'Anime'
                          : browseFilter === 'live'
                            ? 'Live TV'
                            : 'All'}
                  </span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 transition-transform ${browseFilterOpen ? 'rotate-180' : ''}`}
                  />
                </button>
              </div>

              <AnimatePresence>
                {browseSearchOpen && (
                  <motion.div
                    initial={{ opacity: 0, y: -6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }}
                    transition={{ duration: 0.16, ease: 'easeOut' }}
                  >
                    <LiquidGlass radius={22} bezelWidth={14} refractionScale={16} refract={false} className="shrink-0">
                      <div className="px-4 h-12 flex items-center gap-3">
                        <Search className="w-4 h-4 text-[#8A8F98] shrink-0" />
                        <input
                          ref={browseInputRef}
                          value={browseQuery}
                          onFocus={() => setBrowseFocused(true)}
                          onBlur={() => setBrowseFocused(false)}
                          onChange={(e) => {
                            const v = e.target.value
                            setBrowseQuery(v)
                            // Searching always searches all sources,
                            // not the Live TV / Anime section.
                            if (v && (browseFilter === 'anime' || browseFilter === 'live')) {
                              setBrowseFilter('all')
                            }
                          }}
                          placeholder={`Search ${searchProvider === 'all' ? 'all sources' : searchProviderLabel}...`}
                          className="flex-1 min-w-0 bg-transparent text-sm text-white placeholder:text-[#8A8F98] focus:outline-none"
                        />
                        {renderSearchProviderPicker('browse')}
                        <button
                          onClick={() => {
                            setBrowseQuery('')
                            setBrowseSearchOpen(false)
                          }}
                          aria-label="Close search"
                          className="text-[#8A8F98] hover:text-white transition-colors"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                    </LiquidGlass>
                    {renderSearchProviderChips('browse')}
                  </motion.div>
                )}
              </AnimatePresence>

              <AnimatePresence>
                {browseFilterOpen && (
                  <motion.div
                    initial={{ opacity: 0, y: -6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }}
                    transition={{ duration: 0.16, ease: 'easeOut' }}
                    className="flex flex-wrap gap-2"
                  >
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'movie', label: 'Movies' },
                        { id: 'series', label: 'Series' },
                        { id: 'anime', label: 'Anime' },
                        { id: 'live', label: 'Live TV' },
                      ] as const
                    ).map((tab) => {
                      const active = browseFilter === tab.id
                      return (
                        <button
                          key={tab.id}
                          onClick={() => {
                            const sections: BrowseFilter[] = [
                              'all',
                              'movie',
                              'series',
                              'anime',
                              'live',
                            ]
                            setBrowseSwipeDir(
                              sections.indexOf(tab.id) >= sections.indexOf(browseFilter)
                                ? 1
                                : -1,
                            )
                            setBrowseFilter(tab.id)
                            setBrowseFilterOpen(false)
                          }}
                          className={`relative px-4 py-1.5 rounded-full text-xs transition-colors z-10 ${
                            active
                              ? 'bg-white text-[#08090A] font-medium'
                              : 'liquid-glass-pill text-[#8A8F98] hover:text-white'
                          }`}
                        >
                          {tab.label}
                        </button>
                      )
                    })}
                  </motion.div>
                )}
              </AnimatePresence>

              <AnimatePresence>
                {showSwipeHint && (
                  <motion.div
                    key="swipe-hint"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.25 }}
                    onClick={dismissSwipeHint}
                    className="fixed inset-0 z-40 flex items-center justify-center px-6 bg-black/55 backdrop-blur-[2px]"
                    role="dialog"
                    aria-label="Swipe hint"
                  >
                    <motion.div
                      initial={{ opacity: 0, y: 24, scale: 0.94 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: 14, scale: 0.96 }}
                      transition={SPRING_SOFT}
                      onClick={(e) => e.stopPropagation()}
                      className="liquid-glass-pill w-full max-w-[320px] rounded-[28px] px-6 pt-7 pb-5 flex flex-col items-center text-center shadow-2xl"
                    >
                      <div className="flex items-center gap-4 text-white" aria-hidden>
                        <motion.span
                          animate={{ x: [0, -10, 0], opacity: [0.45, 1, 0.45] }}
                          transition={{ duration: 1.4, repeat: Infinity, ease: 'easeInOut' }}
                          className="text-2xl leading-none"
                        >
                          ←
                        </motion.span>
                        <motion.span
                          animate={{ x: [-14, 14, -14] }}
                          transition={{ duration: 1.4, repeat: Infinity, ease: 'easeInOut' }}
                          className="text-3xl leading-none"
                        >
                          ⇄
                        </motion.span>
                        <motion.span
                          animate={{ x: [0, 10, 0], opacity: [0.45, 1, 0.45] }}
                          transition={{ duration: 1.4, repeat: Infinity, ease: 'easeInOut' }}
                          className="text-2xl leading-none"
                        >
                          →
                        </motion.span>
                      </div>
                      <p className="mt-5 text-base font-semibold text-white">
                        Swipe to see Anime
                      </p>
                      <p className="mt-1.5 text-sm text-white/70">
                        Swipe left or right · Movies · Series · Anime
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          // Demo it: dismiss and actually swipe the
                          // section over to Anime so the user sees
                          // the page turn happen. Chips follow
                          // browseFilter, so they stay in sync.
                          const sections: BrowseFilter[] = [
                            'all',
                            'movie',
                            'series',
                            'anime',
                            'live',
                          ]
                          setBrowseSwipeDir(
                            sections.indexOf('anime') >=
                              sections.indexOf(browseFilter)
                              ? 1
                              : -1,
                          )
                          dismissSwipeHint()
                          setBrowseFilter('anime')
                          setBrowseFilterOpen(false)
                        }}
                        className="mt-6 w-full min-h-[48px] rounded-full bg-white text-black text-sm font-semibold active:scale-[0.98] transition-transform"
                      >
                        Okay
                      </button>
                    </motion.div>
                  </motion.div>
                )}
              </AnimatePresence>

              <motion.div
                key={browseFilter}
                initial={{ opacity: 0, x: browseSwipeDir * 28 }}
                animate={{ opacity: 1, x: 0 }}
                transition={SPRING_SOFT}
              >
              {browseFilter === 'live' ? (
                <div className="space-y-4">
                  <form onSubmit={handleAddM3u} className="flex gap-2">
                    <div className="flex-1">
                      <LiquidGlass radius={22} bezelWidth={14} refract={false}>
                        <input
                          value={m3uInput}
                          onChange={(e) => setM3uInput(e.target.value)}
                          placeholder="Paste M3U / M3U8 playlist URL..."
                          className="w-full h-11 px-4 bg-transparent text-xs text-white placeholder:text-[#8A8F98] focus:outline-none"
                        />
                      </LiquidGlass>
                    </div>
                    <button
                      type="submit"
                      disabled={addingM3u}
                      className="h-11 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 transition-colors shrink-0"
                    >
                      {addingM3u ? (
                        <PopcornAnimation size={22} className="block shrink-0" />
                      ) : (
                        <Plus className="w-3.5 h-3.5" />
                      )}
                      Add M3U
                    </button>
                  </form>

                  <LiquidGlass radius={26} bezelWidth={18} refract>
                    <div className="divide-y divide-white/[0.06] max-h-[60vh] overflow-y-auto [touch-action:pan-y]">
                      {liveChannels.map((ch) => (
                        <div
                          key={`${ch.id}-${ch.stream_url}`}
                          className="p-4 flex items-center justify-between hover:bg-white/[0.04] transition-colors"
                        >
                          <div className="min-w-0 pr-4">
                            <div className="flex items-center gap-2">
                              <p className="text-sm font-medium text-white truncate">{ch.name}</p>
                              <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.08] text-zinc-200 inline-flex items-center gap-1.5 shrink-0">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                                LIVE
                              </span>
                            </div>
                            <p className="text-xs text-[#8A8F98] mt-1 truncate">
                              {ch.group || 'General'}
                            </p>
                          </div>
                          <motion.button
                            whileHover={{ scale: 1.04 }}
                            whileTap={{ scale: 0.96 }}
                            transition={SPRING_SNAPPY}
                            onClick={() => {
                              if (!inTauri) return
                              playMedia({
                                player,
                                provider: 'live',
                                subject_id: ch.id,
                                title: ch.name,
                                cover_url: ch.logo || null,
                                media_type: 'movie',
                                year: null,
                                season: 0,
                                episode: 0,
                                release: null,
                                direct_url: ch.stream_url,
                                subtitle_url: null,
                              })
                                .then(showToast)
                                .catch((e) => showToast(String(e)))
                            }}
                            className="h-8 px-3.5 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 shrink-0"
                          >
                            <Play className="w-3 h-3 fill-current" />
                            Watch
                          </motion.button>
                        </div>
                      ))}
                      {liveChannels.length === 0 && (
                        <p className="text-xs text-[#8A8F98] text-center py-8">
                          No Live TV playlists added yet. Paste an M3U URL above.
                        </p>
                      )}
                    </div>
                  </LiquidGlass>
                </div>
              ) : browseLoading || animeLoading || (browseSearching && browseQuery.trim()) ? (
              /* Bug 6: a real loading state — skeleton cards + text, so the
                 page never sits blank while the catalog loads. */
              <div className="space-y-4">
                <PopcornLoading
                  size={76}
                  label={
                    browseSearching && browseQuery.trim()
                      ? `Searching ${searchProvider === 'all' ? 'all sources' : searchProviderLabel}…`
                      : 'Loading…'
                  }
                />
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                  {Array.from({ length: 10 }).map((_, i) => (
                    <div
                      key={i}
                      className="aspect-[2/3] rounded-[22px] bg-white/[0.06] animate-pulse"
                    />
                  ))}
                </div>
              </div>
              ) : filteredBrowseItems.length === 0 ? (
              <LiquidGlass radius={26} bezelWidth={18} refract>
                <p className="text-xs text-[#8A8F98] text-center py-10 px-4">
                  {browseQuery.trim()
                    ? `No results for “${browseQuery.trim()}”.`
                    : browseFilter === 'favorites'
                      ? 'No favorites yet.'
                      : browseFilter === 'anime'
                        ? (animeNotice ?? 'No anime found right now.')
                        : (browseNotice ?? 'No catalog items available.')}
                </p>
              </LiquidGlass>
              ) : (
              <>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                {filteredBrowseItems.map((item, idx) => (
                  <motion.button
                    key={`${item.id.provider}-${item.id.value}`}
                    initial={{ opacity: 0, y: 14, scale: 0.96 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    transition={{ ...SPRING_SOFT, delay: Math.min(idx, 10) * 0.03 }}
                    whileHover={{ y: -5, scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    onClick={() => openDetail(item)}
                    className="group poster-specular-frame relative aspect-[2/3] rounded-[22px] overflow-hidden text-left shadow-2xl"
                  >
                    <PosterArt
                      title={item.title}
                      subtitle={item.media_type}
                      year={item.year}
                      posterUrl={item.poster_url}
                    />

                    <div className="absolute top-2.5 inset-x-2.5 flex items-center justify-between pointer-events-none">
                      <span className="font-mono text-[10px] uppercase px-2 py-0.5 rounded-full bg-black/70 text-zinc-200 border border-white/[0.1]">
                        {item.media_type}
                      </span>
                      {item.year && (
                        <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-black/70 text-zinc-200 border border-white/[0.08]">
                          {item.year}
                        </span>
                      )}
                    </div>

                    <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 scale-75 group-hover:scale-100 transition-[transform,opacity] duration-300 w-11 h-11 rounded-full bg-white text-[#08090A] flex items-center justify-center shadow-2xl">
                      <Play className="w-4 h-4 fill-current ml-0.5" />
                    </div>
                  </motion.button>
                ))}
              </div>
              {!browseQuery.trim() &&
                (browseFilter === 'all' ||
                  browseFilter === 'movie' ||
                  browseFilter === 'series' ||
                  browseFilter === 'anime') &&
                (browseFilter === 'anime' ? animeHasMore : browseHasMore) && (
                  <div className="flex justify-center pt-2">
                    <button
                      onClick={loadMoreBrowse}
                      disabled={browseLoadingMore}
                      className="px-5 py-2 rounded-full liquid-glass-pill text-xs text-white hover:text-white/90 transition-colors inline-flex items-center gap-2 disabled:opacity-50"
                    >
                      {browseLoadingMore && (
                        <PopcornAnimation size={22} className="block shrink-0" />
                      )}
                      {browseLoadingMore ? 'Loading…' : 'Load more'}
                    </button>
                  </div>
                )}
              </>
              )}

              </motion.div>
            </motion.div>
          ) : page === 'history' ? (
            /* History Page */
            <motion.div
              key="history"
              {...PAGE_TRANSITION}
              /* pb-24: the last grid row must end fully above the floating
                 bottom nav at max scroll — on top of main's own bottom
                 padding, so it can never slide under the nav pill. */
              className="max-w-5xl mx-auto pt-8 pb-24 sm:pb-10 space-y-5"
            >
              {selectedHistoryKeys.length > 0 ? (
                /* Selection-mode header: three clean zones, no crowding —
                   Cancel left, count centred, red Delete right. Each
                   button is 44px tall with breathing room, so nothing
                   overlaps even at 360px wide. */
                <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 min-h-11">
                  <div className="flex justify-start">
                    <button
                      onClick={() => setSelectedHistoryKeys([])}
                      className="min-h-11 px-3 -ml-3 text-sm text-[#8A8F98] hover:text-white transition-colors"
                    >
                      Cancel
                    </button>
                  </div>
                  <span className="text-xs font-normal text-[#8A8F98] whitespace-nowrap">
                    {selectedHistoryKeys.length} selected
                  </span>
                  <div className="flex justify-end">
                    <button
                      onClick={deleteSelectedHistory}
                      title="Delete selected history"
                      aria-label="Delete selected history"
                      className="min-h-11 px-4 rounded-full bg-rose-500/15 border border-rose-500/40 text-rose-300 hover:bg-rose-500/25 flex items-center gap-1.5 text-sm font-medium transition-colors"
                    >
                      <Trash2 className="w-4 h-4" />
                      Delete
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-3 min-w-0">
                  {/* Prominent icon-only back button (global rule) — no
                      "Settings" label next to it. */}
                  <ProminentBackButton onBack={() => setPage('settings')} />
                  <h2 className="text-lg font-medium tracking-tight text-white truncate">
                    Watch History
                  </h2>
                </div>
              )}

              {historyLoading && historyItems.length === 0 ? (
                <PopcornLoading size={76} label="Loading…" />
              ) : historyItems.length === 0 ? (
                <LiquidGlass radius={26} bezelWidth={18} refract>
                  <p className="text-xs text-[#8A8F98] text-center py-10 px-4">
                    No watch history recorded yet.
                  </p>
                </LiquidGlass>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                  {historyItems.map((item, idx) => {
                    const k = historyKeyOf(item)
                    return (
                      <HistoryCard
                        key={k}
                        item={item}
                        index={idx}
                        selectionMode={selectedHistoryKeys.length > 0}
                        selected={selectedHistoryKeys.includes(k)}
                        onOpen={() => openHistoryEntry(item)}
                        onLongPress={() => startHistorySelection(item)}
                        onToggleSelect={() => toggleHistorySelection(item)}
                      />
                    )
                  })}
                </div>
              )}
            </motion.div>
          ) : page === 'live' ? (
            /* Live TV Page */
            <motion.div
              key="live"
              {...PAGE_TRANSITION}
              className="max-w-3xl mx-auto pt-8 space-y-5"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-medium tracking-tight text-white">Live TV</h2>
                <span className="font-mono text-[11px] text-[#8A8F98]">
                  {liveChannels.length} channels
                </span>
              </div>

              <form onSubmit={handleAddM3u} className="flex gap-2">
                <div className="flex-1">
                  <LiquidGlass radius={22} bezelWidth={14} refract={false}>
                    <input
                      value={m3uInput}
                      onChange={(e) => setM3uInput(e.target.value)}
                      placeholder="Paste M3U / M3U8 playlist URL..."
                      className="w-full h-11 px-4 bg-transparent text-xs text-white placeholder:text-[#8A8F98] focus:outline-none"
                    />
                  </LiquidGlass>
                </div>
                <button
                  type="submit"
                  disabled={addingM3u}
                  className="h-11 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 transition-colors shrink-0"
                >
                  {addingM3u ? (
                    <PopcornAnimation size={22} className="block shrink-0" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  Add M3U
                </button>
              </form>

              <LiquidGlass radius={26} bezelWidth={18} refract>
                <div className="divide-y divide-white/[0.06] max-h-[60vh] overflow-y-auto">
                  {liveChannels.map((ch) => (
                    <div
                      key={`${ch.id}-${ch.stream_url}`}
                      className="p-4 flex items-center justify-between hover:bg-white/[0.04] transition-colors"
                    >
                      <div className="min-w-0 pr-4">
                        <div className="flex items-center gap-2">
                          <p className="text-sm font-medium text-white truncate">{ch.name}</p>
                          <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.08] text-zinc-200 inline-flex items-center gap-1.5 shrink-0">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                            LIVE
                          </span>
                        </div>
                        <p className="text-xs text-[#8A8F98] mt-1 truncate">
                          {ch.group || 'General'}
                        </p>
                      </div>
                      <motion.button
                        whileHover={{ scale: 1.04 }}
                        whileTap={{ scale: 0.96 }}
                        transition={SPRING_SNAPPY}
                        onClick={() => {
                          if (!inTauri) return
                          playMedia({
                            player,
                            provider: 'live',
                            subject_id: ch.id,
                            title: ch.name,
                            cover_url: ch.logo || null,
                            media_type: 'movie',
                            year: null,
                            season: 0,
                            episode: 0,
                            release: null,
                            direct_url: ch.stream_url,
                            subtitle_url: null,
                          })
                            .then(showToast)
                            .catch((e) => showToast(String(e)))
                        }}
                        className="h-8 px-3.5 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 shrink-0"
                      >
                        <Play className="w-3 h-3 fill-current" /> Watch
                      </motion.button>
                    </div>
                  ))}
                  {liveChannels.length === 0 && (
                    <p className="text-xs text-[#8A8F98] text-center py-8">
                      No M3U playlists imported yet. Paste a playlist URL above to start watching.
                    </p>
                  )}
                </div>
              </LiquidGlass>
            </motion.div>
          ) : page === 'downloads' ? (
            /* Downloads Queue & Offline Library Page */
            <motion.div
              key="downloads"
              {...PAGE_TRANSITION}
              className="max-w-5xl mx-auto pt-8 space-y-8"
            >
              {/* Active Queue */}
              {downloads.length > 0 && (
                <section className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-mono uppercase tracking-wider text-[#8A8F98]">
                      Active Queue ({downloads.length})
                    </h2>
                  </div>
                  <LiquidGlass radius={26} bezelWidth={18} refract>
                    <div className="divide-y divide-white/[0.06]">
                      {downloads.map((dl) => {
                        const isDownloading = dl.status === 'Downloading'
                        const isPausedOrFailed =
                          dl.status === 'Paused' || dl.status.startsWith('Failed')
                        const isCompleted = dl.status === 'Completed'
                        return (
                          <div key={dl.id} className="p-4 flex items-center justify-between gap-4">
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-medium text-white truncate">{dl.title}</p>
                              <p className="font-mono text-[11px] text-[#8A8F98] mt-0.5 truncate">
                                {dl.subtitle} · {formatBytes(dl.downloaded)}
                                {dl.total ? ` / ${formatBytes(dl.total)}` : ''} ·{' '}
                                {dl.bytes_per_second > 0
                                  ? `${formatBytes(dl.bytes_per_second)}/s`
                                  : dl.status}
                              </p>
                            </div>

                            <div className="w-36 shrink-0">
                              <div className="flex justify-between font-mono text-[10px] text-[#8A8F98] mb-1">
                                <span>{Math.max(0, Math.min(100, dl.percent)).toFixed(0)}%</span>
                                <span className="truncate ml-2">{dl.status}</span>
                              </div>
                              <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                                <div
                                  className="h-full w-full origin-left rounded-full bg-white transition-transform duration-300"
                                  style={{ transform: `scaleX(${Math.max(0, Math.min(100, dl.percent)) / 100})` }}
                                />
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {isDownloading && (
                                <button
                                  title="Pause"
                                  onClick={() =>
                                    pauseDownload(dl.id)
                                      .then(() => getDownloads().then(setDownloads))
                                      .catch((e) => showToast(String(e)))
                                  }
                                  className="w-8 h-8 rounded-full liquid-glass-pill text-zinc-200 hover:text-white flex items-center justify-center"
                                >
                                  <Pause className="w-3.5 h-3.5" />
                                </button>
                              )}

                              {isPausedOrFailed && (
                                <button
                                  title="Resume / Retry"
                                  onClick={() =>
                                    retryDownload(dl.id)
                                      .then(() => getDownloads().then(setDownloads))
                                      .catch((e) => showToast(String(e)))
                                  }
                                  className="w-8 h-8 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 flex items-center justify-center"
                                >
                                  <RotateCw className="w-3.5 h-3.5" />
                                </button>
                              )}

                              {isCompleted && (
                                <button
                                  title={`Play in ${player}`}
                                  onClick={() =>
                                    playMedia({
                                      player,
                                      provider: 'moviebox',
                                      subject_id: '',
                                      title: dl.title,
                                      cover_url: null,
                                      media_type: 'movie',
                                      year: null,
                                      season: 0,
                                      episode: 0,
                                      release: null,
                                      direct_url: dl.path,
                                      subtitle_url: null,
                                    })
                                      .then(showToast)
                                      .catch((e) => showToast(String(e)))
                                  }
                                  className="w-8 h-8 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 flex items-center justify-center"
                                >
                                  <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                                </button>
                              )}

                              <button
                                title="Delete"
                                aria-label={`Delete ${dl.title}`}
                                onClick={() =>
                                  setConfirmAction({
                                    title: 'Delete this download?',
                                    body: `“${dl.title}” and its file will be deleted from this device.`,
                                    confirmLabel: 'Delete',
                                    onConfirm: () =>
                                      deleteDownload(dl.id, true)
                                        .then(() => {
                                          getDownloads().then(setDownloads)
                                          getDownloadedLibrary().then(setLocalLibrary)
                                        })
                                        .catch((e) => showToast(String(e))),
                                  })
                                }
                                className="w-8 h-8 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-rose-400 flex items-center justify-center"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </LiquidGlass>
                </section>
              )}

              {/* Offline Downloaded Library */}
              <section className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-medium tracking-tight text-white">
                      Downloaded Library
                    </h2>
                  </div>

                  <div className="liquid-glass-pill rounded-full p-1 flex items-center gap-1">
                    {(['all', 'Movie', 'Series'] as const).map((f) => {
                      const active = libFilter === f
                      return (
                        <button
                          key={f}
                          onClick={() => setLibFilter(f)}
                          className={`relative px-3.5 py-1 rounded-full text-xs transition-colors z-10 ${
                            active ? 'text-white' : 'text-[#8A8F98] hover:text-white'
                          }`}
                        >
                          {active && (
                            <motion.span
                              layoutId="lib-filter-pill"
                              transition={SPRING_SNAPPY}
                              className="absolute inset-0 rounded-full liquid-active-indicator -z-10"
                            />
                          )}
                          {f === 'all' ? 'All' : f === 'Movie' ? 'Movies' : 'Series'}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {localLibrary.filter((f) => libFilter === 'all' || f.category === libFilter)
                  .length > 0 ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                    {localLibrary
                      .filter((f) => libFilter === 'all' || f.category === libFilter)
                      .map((file) => (
                        <LiquidGlass
                          key={file.path}
                          radius={22}
                          bezelWidth={16}
                          className="p-4 flex flex-col justify-between gap-4"
                          refract
                        >
                          <div className="flex items-start gap-3.5">
                            <div className="w-11 h-14 rounded-[12px] overflow-hidden poster-specular-frame shrink-0">
                              <PosterArt title={file.group || file.title} showOverlayText={false} />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 mb-1">
                                <span className="font-mono text-[10px] uppercase px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98] inline-flex items-center gap-1">
                                  {file.category === 'Series' ? (
                                    <Tv className="w-2.5 h-2.5" />
                                  ) : (
                                    <Film className="w-2.5 h-2.5" />
                                  )}
                                  {file.category}
                                </span>
                                <span className="font-mono text-[10px] text-[#8A8F98]">
                                  {formatBytes(file.size_bytes)}
                                </span>
                              </div>
                              <p className="text-xs font-medium text-white line-clamp-2 leading-snug">
                                {file.title}
                              </p>
                            </div>
                          </div>

                          <div className="flex items-center justify-between pt-2 border-t border-white/[0.06]">
                            <button
                              onClick={() =>
                                playMedia({
                                  player,
                                  provider: 'moviebox',
                                  subject_id: '',
                                  title: file.title,
                                  cover_url: null,
                                  media_type: file.category === 'Series' ? 'series' : 'movie',
                                  year: null,
                                  season: 0,
                                  episode: 0,
                                  release: null,
                                  direct_url: file.path,
                                  subtitle_url: null,
                                })
                                  .then(showToast)
                                  .catch((e) => showToast(String(e)))
                              }
                              className="h-8 px-3.5 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 transition-colors"
                            >
                              <Play className="w-3 h-3 fill-current" /> Play
                            </button>

                            <div className="flex items-center gap-1.5">
                              <button
                                title="Open folder"
                                onClick={() =>
                                  openInFolder(file.path).catch((e) => showToast(String(e)))
                                }
                                className="w-8 h-8 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-white flex items-center justify-center"
                              >
                                <FolderOpen className="w-3.5 h-3.5" />
                              </button>
                              <button
                                title="Delete file"
                                aria-label={`Delete ${file.title}`}
                                onClick={() =>
                                  setConfirmAction({
                                    title: 'Delete this file?',
                                    body: `“${file.title}” will be deleted from this device.`,
                                    confirmLabel: 'Delete',
                                    onConfirm: () =>
                                      deleteLocalFile(file.path)
                                        .then(() => {
                                          showToast(`Deleted ${file.title}`)
                                          getDownloadedLibrary().then(setLocalLibrary)
                                        })
                                        .catch((e) => showToast(String(e))),
                                  })
                                }
                                className="w-8 h-8 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-rose-400 flex items-center justify-center"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        </LiquidGlass>
                      ))}
                  </div>
                ) : (
                  <LiquidGlass radius={26} bezelWidth={18} className="p-10 text-center" refract>
                    <p className="text-xs text-[#8A8F98]">
                      No downloaded movies or series yet.
                    </p>
                  </LiquidGlass>
                )}
              </section>
            </motion.div>
          ) : (
            /* Settings Page — flat Material 3 list (Track 1 redesign).
               Top level: 16 rows in 6 sections. Details live one tap away
               in sub-screens driven by settingsView (local state — the Page
               type and bottom nav are untouched), except Watch History,
               which navigates to the existing 'history' page. */
            <motion.div
              key="settings"
              {...PAGE_TRANSITION}
              className="max-w-2xl mx-auto pt-8 space-y-6"
            >
              {settingsView === 'main' ? (
                <>
                  <h2 className="text-lg font-medium tracking-tight text-white">Settings</h2>

                  {/* Your Library first: Watch history is the most-used row
                      and must be reachable without scrolling. */}
                  <SettingsSection title="Your Library">
                    <SettingsRow
                      label="Watch history"
                      value={`${historyItems.length} ${historyItems.length === 1 ? 'item' : 'items'}`}
                      chevron
                      onClick={() => setPage('history')}
                    />
                    <SettingsRow
                      label="Favorites"
                      value={`${favorites.length} saved`}
                      chevron
                      onClick={() => setSettingsView('favorites')}
                    />
                  </SettingsSection>

                  <SettingsSection title="Playback">
                    <SettingsRow
                      label="Player"
                      value={formatPlayerName(player)}
                      hint="Provider, audio, captions, quality, speed & more — all in one place"
                      chevron
                      onClick={() => setSettingsView('player')}
                    />
                  </SettingsSection>

                  <SettingsSection title="Stream Addons">
                    <SettingsRow
                      label="Torrentio"
                      value={torrentioInstalled ? 'Installed' : 'Not installed'}
                      hint="Free, no key. Full-length torrent streams."
                      right={
                        <SettingsSwitch
                          checked={torrentioInstalled}
                          onToggle={() => void handleToggleTorrentio()}
                          label="Torrentio"
                        />
                      }
                    />
                    <SettingsRow
                      label="RealDebrid"
                      value={debridStatus}
                      hint="Optional, paid — you don't need it"
                      chevron
                      onClick={() => {
                        setDebridError(null)
                        setSettingsView('debrid')
                      }}
                    />
                    <SettingsRow
                      label="More addons"
                      value={`${addons.length} installed`}
                      chevron
                      onClick={() => setSettingsView('addons')}
                    />
                  </SettingsSection>

                  <SettingsSection title="Storage & Updates">
                    <SettingsRow label="Download location" value={isAndroid ? 'Download/MovieBox' : downloadDir} />
                    <SettingsRow
                      label="Storage used"
                      value={storageInfo ? formatBytes(storageInfo.bytes) : '…'}
                      chevron
                      onClick={() => setSettingsView('storage')}
                    />
                    <SettingsRow
                      label="Check for updates"
                      value={
                        IS_PREVIEW_BUILD
                          ? 'Preview build'
                          : updateInfo?.update_available && updateInfo.latest_version
                            ? `v${updateInfo.latest_version} available`
                            : updateInfo?.latest_version &&
                                updateInfo.latest_version !== currentVersion
                              ? `v${updateInfo.latest_version} out`
                              : updateInfo
                                ? "You're up to date"
                                : `v${currentVersion}`
                      }
                      chevron
                      onClick={() => setSettingsView('updates')}
                    />
                    <SettingsRow
                      label="Update notifications"
                      hint="Popup when a new release is available"
                      right={
                        <SettingsSwitch
                          checked={updateNotifications}
                          onToggle={() => handleToggleUpdateNotifications(!updateNotifications)}
                          label="Update notifications"
                        />
                      }
                    />
                  </SettingsSection>

                  <SettingsSection title="Advanced">
                    <SettingsRow
                      label="Advanced"
                      hint={IS_PREVIEW_BUILD ? 'Smooth scrolling, tester previews' : 'Smooth scrolling'}
                      chevron
                      onClick={() => setSettingsView('advanced')}
                    />
                  </SettingsSection>

                  <SettingsSection title="About">
                    <SettingsRow
                      label="About MovieBox"
                      value={`v${currentVersion}`}
                      chevron
                      onClick={() => setSettingsView('about')}
                    />
                  </SettingsSection>
                </>
              ) : (
                <>
                  {settingsView === 'player' && (
                    <>
                      <SettingsSubHeader title="Player" onBack={backFromSettingsView} />

                      {/* Everything player-related in ONE place — no
                          hunting across Settings / Advanced / the player. */}
                      <SettingsSection title="Player">
                        {(isAndroid ? (['builtin'] as const) : (['mpv', 'vlc'] as const)).map(
                          (p) => (
                            <SettingsOptionRow
                              key={p}
                              label={formatPlayerName(p)}
                              hint={
                                isAndroid
                                  ? 'Built-in Android Media3 player'
                                  : 'External desktop player'
                              }
                              selected={player === p}
                              onSelect={() => persistSettings(p, provider, downloadDir)}
                            />
                          ),
                        )}
                      </SettingsSection>
                      {!isAndroid && (
                        <SettingsNote>
                          Detected:{' '}
                          {detectedPlayers.length > 0
                            ? detectedPlayers.map(formatPlayerName).join(', ')
                            : 'none — install MPV or VLC'}
                          .
                        </SettingsNote>
                      )}

                      <SettingsSection title="Provider">
                        <SettingsRow
                          label="Provider"
                          value={providerLabel(provider)}
                          hint="Default search & stream source"
                          chevron
                          onClick={() => setSettingsView('provider')}
                        />
                        <SettingsRow
                          label="Switch provider automatically"
                          hint="When the current provider only has a 15-min preview — or nothing at all — try another provider for the same title"
                          right={
                            <SettingsSwitch
                              checked={autoSwitch}
                              onToggle={() =>
                                persistSettings(player, provider, downloadDir, !autoSwitch)
                              }
                              label="Switch provider automatically"
                            />
                          }
                        />
                      </SettingsSection>

                      <SettingsSection title="Audio & captions">
                        <SettingsRow
                          label="Audio language"
                          hint="Hindi by default — pick another track in the player and it remembers your choice"
                        />
                        <SettingsRow
                          label="Volume boost"
                          hint="Swipe volume past 100% in the player"
                        />
                        <SettingsRow
                          label="Captions"
                          right={
                            <SettingsSwitch
                              checked={playerPrefs.captions_enabled}
                              onToggle={() =>
                                updatePlayerPrefs({
                                  captions_enabled: !playerPrefs.captions_enabled,
                                })
                              }
                              label="Captions"
                            />
                          }
                        />
                        <SettingsRow
                          label="Subtitle language"
                          hint="Comes with each stream — pick it in the player when a title has more than one"
                        />
                        <SettingsRow
                          label="Caption appearance"
                          value={
                            playerPrefs.caption_theme === 'yellow'
                              ? 'Yellow'
                              : playerPrefs.caption_theme === 'large'
                                ? 'Large'
                                : 'Default'
                          }
                          chevron
                          onClick={() => setSettingsView('subtitles')}
                        />
                      </SettingsSection>

                      <SettingsSection title="Playback defaults">
                        <SettingsRow
                          label="Video quality"
                          value={
                            playerPrefs.quality === 'auto'
                              ? 'Auto'
                              : playerPrefs.quality === '480p'
                                ? 'Data saver'
                                : playerPrefs.quality
                          }
                          hint="Data saver streams at 480p"
                          chevron
                          onClick={() => setSettingsView('quality')}
                        />
                        <SettingsRow
                          label="Playback speed"
                          value={`${playerPrefs.speed}×`}
                          chevron
                          onClick={() => setSettingsView('speed')}
                        />
                        <SettingsRow
                          label="Auto-play next episode"
                          right={
                            <SettingsSwitch
                              checked={playerPrefs.auto_next}
                              onToggle={() =>
                                updatePlayerPrefs({ auto_next: !playerPrefs.auto_next })
                              }
                              label="Auto-play next episode"
                            />
                          }
                        />
                      </SettingsSection>
                    </>
                  )}

                  {settingsView === 'provider' && (
                    <>
                      <SettingsSubHeader title="Provider" onBack={backFromSettingsView} />
                      <SettingsSection title="Provider">
                        {PROVIDERS.map((prov) => (
                          <SettingsOptionRow
                            key={prov.id}
                            label={prov.label}
                            hint={
                              prov.id === 'addons'
                                ? 'Stremio addons (Torrentio)'
                                : 'Default search & stream source'
                            }
                            selected={provider === prov.id}
                            onSelect={() => persistSettings(player, prov.id, downloadDir)}
                          />
                        ))}
                      </SettingsSection>
                    </>
                  )}

                  {settingsView === 'speed' && (
                    <>
                      <SettingsSubHeader title="Playback speed" onBack={backFromSettingsView} />
                      <SettingsSection title="Playback speed">
                        {[0.75, 1, 1.25, 1.5, 2].map((sp) => (
                          <SettingsOptionRow
                            key={sp}
                            label={`${sp}×`}
                            selected={Math.abs(playerPrefs.speed - sp) < 0.05}
                            onSelect={() => updatePlayerPrefs({ speed: sp })}
                          />
                        ))}
                      </SettingsSection>
                    </>
                  )}

                  {settingsView === 'quality' && (
                    <>
                      <SettingsSubHeader title="Video quality" onBack={backFromSettingsView} />
                      <SettingsSection title="Video quality">
                        {(
                          [
                            { value: 'auto', label: 'Auto', hint: 'Best available quality' },
                            { value: '1080p', label: '1080p' },
                            { value: '720p', label: '720p' },
                            {
                              value: '480p',
                              label: 'Data saver',
                              hint: 'Streams at 480p — uses the least data',
                            },
                          ] as { value: string; label: string; hint?: string }[]
                        ).map((opt) => (
                          <SettingsOptionRow
                            key={opt.value}
                            label={opt.label}
                            hint={opt.hint}
                            selected={playerPrefs.quality === opt.value}
                            onSelect={() => updatePlayerPrefs({ quality: opt.value })}
                          />
                        ))}
                      </SettingsSection>
                      <SettingsNote>
                        Preferred quality for new streams. A title only plays at the
                        qualities its source actually has.
                      </SettingsNote>
                    </>
                  )}

                  {settingsView === 'debrid' && (
                    <>
                      <SettingsSubHeader title="RealDebrid" onBack={backFromSettingsView} />
                      {!torrentioAddon ? (
                        <>
                          <SettingsNote>
                            RealDebrid attaches to Torrentio — install Torrentio first,
                            then add the key here.
                          </SettingsNote>
                          <button
                            type="button"
                            onClick={() => void handleInstallPreset('torrentio', 'Torrentio')}
                            className="h-10 px-5 rounded-full bg-white text-[#08090A] text-xs font-medium self-start"
                          >
                            Install Torrentio
                          </button>
                        </>
                      ) : (
                        <>
                          <SettingsSection title="Debrid key">
                            <SettingsRow label="Status" value={debridStatus} />
                            {torrentioAddon.debrid_provider && (
                              <SettingsRow
                                label="Connected as"
                                value={
                                  DEBRID_PROVIDERS.find(
                                    (p) => p.id === torrentioAddon.debrid_provider,
                                  )?.label ?? torrentioAddon.debrid_provider
                                }
                              />
                            )}
                          </SettingsSection>
                          {torrentioAddon.debrid_provider ? (
                            <button
                              type="button"
                              onClick={() => void handleClearDebrid(torrentioAddon)}
                              className="h-10 px-5 rounded-full border border-white/[0.12] text-xs text-white self-start"
                            >
                              Remove key
                            </button>
                          ) : (
                            <div className="space-y-3 px-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <select
                                  value={debridProvider}
                                  onChange={(e) => setDebridProvider(e.target.value)}
                                  className="h-10 px-3 rounded-full bg-black/30 border border-white/[0.08] text-sm text-white"
                                >
                                  {DEBRID_PROVIDERS.map((p) => (
                                    <option key={p.id} value={p.id}>
                                      {p.label}
                                    </option>
                                  ))}
                                </select>
                                <input
                                  type="password"
                                  value={debridKey}
                                  onChange={(e) => setDebridKey(e.target.value)}
                                  placeholder="Paste your debrid API key"
                                  autoComplete="off"
                                  className="h-10 flex-1 min-w-[160px] px-4 rounded-full bg-black/30 border border-white/[0.08] text-sm text-white placeholder:text-[#8A8F98] outline-none"
                                />
                              </div>
                              {debridError && (
                                <p className="text-xs text-rose-300">{debridError}</p>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  if (!debridKey.trim()) {
                                    setDebridError('Paste a key first.')
                                    return
                                  }
                                  setDebridError(null)
                                  void handleSaveDebrid(torrentioAddon)
                                }}
                                className="h-10 px-5 rounded-full bg-white text-[#08090A] text-xs font-medium"
                              >
                                Save key
                              </button>
                              <SettingsNote>
                                RealDebrid is a paid service — you don&apos;t need it. The
                                key is stored on-device only, inside the addon&apos;s
                                manifest URL. Free, keyless Torrentio keeps working
                                without it.
                              </SettingsNote>
                            </div>
                          )}
                        </>
                      )}
                    </>
                  )}

                  {settingsView === 'addons' && (
                    <>
                      <SettingsSubHeader title="Stream addons" onBack={backFromSettingsView} />
                      <SettingsSection title="Installed addons">
                        {addonsLoading && (
                          <div className="px-1 text-xs text-[#8A8F98]">
                            <PopcornLoading inline size={32} label="Loading…" />
                          </div>
                        )}
                        {!addonsLoading && addons.length === 0 && (
                          <SettingsNote>
                            No addons installed yet — install Torrentio from the main
                            Settings list.
                          </SettingsNote>
                        )}
                        {addons.map((addon) => (
                          <div
                            key={addon.manifest_url}
                            className="min-h-[56px] px-1 py-3 flex items-center justify-between gap-3"
                          >
                            <span className="min-w-0">
                              <span className="block text-sm text-white truncate">
                                {addon.name}
                                {addon.provides_stream ? '' : ' · no streams'}
                              </span>
                              <span className="block font-mono text-[11px] text-[#8A8F98] truncate">
                                {addon.manifest_url}
                              </span>
                            </span>
                            {!addon.is_core && (
                              <button
                                type="button"
                                onClick={() => void handleRemoveAddon(addon)}
                                className="text-xs text-[#8A8F98] hover:text-rose-300 transition-colors shrink-0"
                              >
                                Remove
                              </button>
                            )}
                          </div>
                        ))}
                      </SettingsSection>
                      <SettingsSection title="Add a stream addon">
                        {ADDON_PRESETS.filter((preset) => preset.id !== 'torrentio').map(
                          (preset) => {
                            const installed = addons.some(
                              (a) =>
                                a.manifest_url.toLowerCase().includes(preset.id) ||
                                a.name.toLowerCase().includes(preset.id),
                            )
                            return (
                              <SettingsRow
                                key={preset.id}
                                label={preset.name}
                                hint={preset.blurb}
                                value={installed ? 'Installed' : undefined}
                                right={
                                  !installed ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleInstallPreset(preset.id, preset.name)
                                      }
                                      className="h-8 px-4 rounded-full bg-white text-[#08090A] text-xs font-medium shrink-0"
                                    >
                                      Install
                                    </button>
                                  ) : undefined
                                }
                              />
                            )
                          },
                        )}
                      </SettingsSection>
                    </>
                  )}

                  {settingsView === 'favorites' && (
                    <>
                      <SettingsSubHeader title="Favorites" onBack={backFromSettingsView} />
                      {favorites.length === 0 ? (
                        <SettingsNote>
                          No favorites yet — tap the heart on any title to save it here.
                        </SettingsNote>
                      ) : (
                        <div className="space-y-1">
                          {favorites.map((f) => (
                            <div
                              key={`${f.provider}:${f.subject_id}`}
                              className="min-h-[56px] px-1 py-2 flex items-center gap-3 rounded-xl hover:bg-white/[0.04] transition-colors"
                            >
                              <button
                                type="button"
                                onClick={() => void openDetail(favoriteToCatalog(f))}
                                className="flex items-center gap-3 min-w-0 flex-1 text-left"
                              >
                                {f.cover_url ? (
                                  <img
                                    src={f.cover_url}
                                    alt=""
                                    className="w-8 h-12 rounded-md object-cover shrink-0"
                                  />
                                ) : (
                                  <span className="w-8 h-12 rounded-md bg-white/[0.06] flex items-center justify-center shrink-0">
                                    <Heart className="w-3.5 h-3.5 text-[#8A8F98]" />
                                  </span>
                                )}
                                <span className="min-w-0">
                                  <span className="block text-sm text-white truncate">
                                    {f.title}
                                  </span>
                                  <span className="block text-xs text-[#8A8F98]">
                                    {f.stype === 2 ? 'Series' : 'Movie'}
                                    {f.release_year ? ` · ${f.release_year}` : ''}
                                  </span>
                                </span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleRemoveFavorite(f)}
                                aria-label={`Remove ${f.title} from favorites`}
                                title="Remove from favorites"
                                className="p-2 text-white shrink-0"
                              >
                                <Heart className="w-4 h-4 fill-current" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}

                  {settingsView === 'storage' && (
                    <>
                      <SettingsSubHeader title="Storage" onBack={backFromSettingsView} />
                      <SettingsSection title="Storage">
                        <SettingsRow
                          label="Storage used"
                          value={storageInfo ? formatBytes(storageInfo.bytes) : 'Unknown'}
                        />
                        <SettingsRow
                          label="Downloaded files"
                          value={
                            storageInfo
                              ? `${storageInfo.files} ${storageInfo.files === 1 ? 'file' : 'files'}`
                              : 'Unknown'
                          }
                        />
                        <SettingsRow label="Download location" value={isAndroid ? 'Download/MovieBox' : downloadDir} />
                        <SettingsRow
                          label="Clear cache"
                          value="Not available yet"
                          disabled
                        />
                      </SettingsSection>
                      <SettingsNote>
                        There is no cache-clearing command yet — downloaded movies and
                        series in the folder above are the only storage MovieBox uses.
                      </SettingsNote>
                    </>
                  )}

                  {settingsView === 'updates' && (
                    <>
                      <SettingsSubHeader title="Updates" onBack={backFromSettingsView} />
                      <AppUpdateCard {...updateCardProps} />
                    </>
                  )}

                  {settingsView === 'tester' && IS_PREVIEW_BUILD && (
                    <>
                      <SettingsSubHeader title="Tester previews" onBack={backFromSettingsView} />
                      <SettingsSection title="Test only">
                        <SettingsNote>
                          Test only features — unstable preview builds, for testing
                          only. These builds come from the muse branch: unfinished,
                          untested, and they can break. Never share this screen —
                          regular users don&apos;t have it.
                        </SettingsNote>
                      </SettingsSection>
                      <SettingsSection title="Update popup">
                        <SettingsRow
                          label="Test update popup"
                          value="Sample only"
                          hint="Shows the update popup with sample data — nothing installs"
                          chevron
                          onClick={() => setTestUpdatePopup(true)}
                        />
                      </SettingsSection>
                      <SettingsSection title="GitHub token">
                        {previewToken && !showTokenInput ? (
                          <>
                            <SettingsRow
                              label="Token saved"
                              value="On this phone only"
                              hint="GitHub needs a token to download preview builds, even though the repo is public"
                            />
                            <div className="flex gap-2 px-1 pt-2">
                              <button
                                onClick={() => setShowTokenInput(true)}
                                className="h-9 px-4 rounded-full liquid-glass-pill text-xs text-zinc-100"
                              >
                                Replace token
                              </button>
                              <button
                                onClick={() => void handleRemovePreviewToken()}
                                className="h-9 px-4 rounded-full liquid-glass-pill text-xs text-zinc-100"
                              >
                                Remove token
                              </button>
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="px-1 pt-1">
                              <input
                                type="password"
                                value={previewTokenInput}
                                onChange={(e) => setPreviewTokenInput(e.target.value)}
                                placeholder="Paste your GitHub token here"
                                autoCapitalize="off"
                                autoCorrect="off"
                                className="w-full h-11 px-3.5 rounded-[14px] bg-white/[0.06] border border-white/[0.1] text-sm text-white placeholder:text-[#8A8F98] focus:outline-none"
                              />
                            </div>
                            <div className="flex gap-2 px-1 pt-2">
                              <button
                                onClick={() => void handleSavePreviewToken()}
                                disabled={previewTokenSaving || !previewTokenInput.trim()}
                                className="h-9 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium disabled:opacity-60"
                              >
                                {previewTokenSaving ? (
                                  <PopcornAnimation size={22} className="block shrink-0" />
                                ) : (
                                  'Save token'
                                )}
                              </button>
                              {previewToken && (
                                <button
                                  onClick={() => {
                                    setShowTokenInput(false)
                                    setPreviewTokenInput('')
                                  }}
                                  className="h-9 px-4 rounded-full liquid-glass-pill text-xs text-zinc-100"
                                >
                                  Cancel
                                </button>
                              )}
                            </div>
                            <SettingsNote>
                              Create one at github.com → Settings → Developer
                              settings → Personal access tokens → Fine-grained
                              tokens. Pick only this repo
                              (AsifXdroid/MovieBox-Gui-) and allow Actions:
                              Read. The token stays on this phone only — it is
                              never shared or sent anywhere except GitHub.
                            </SettingsNote>
                            <SettingsRow
                              label="Create a token on GitHub"
                              chevron
                              onClick={() =>
                                void openLink('https://github.com/settings/tokens?type=beta')
                              }
                            />
                          </>
                        )}
                      </SettingsSection>
                      <SettingsSection title="Latest preview">
                        <SettingsRow
                          label="Check for preview"
                          value={
                            previewInfo
                              ? `#${previewInfo.run_number} · ${previewInfo.head_sha}`
                              : 'Not checked yet'
                          }
                          chevron
                          onClick={() => void handleCheckPreview()}
                        />
                        {previewChecking && (
                          <div className="flex items-center gap-2 px-1 pt-2 text-xs text-[#8A8F98]">
                            <PopcornAnimation size={22} className="block shrink-0" />
                            Checking GitHub…
                          </div>
                        )}
                        {previewInfo && (
                          <div className="rounded-[16px] bg-white/[0.06] border border-white/[0.1] p-3.5 space-y-2.5 mt-2">
                            <p className="text-xs font-medium text-white min-w-0">
                              Preview #{previewInfo.run_number} · {previewInfo.head_sha}
                              {previewInfo.artifact_size_bytes
                                ? ` · ${formatBytes(previewInfo.artifact_size_bytes)}`
                                : ''}
                            </p>
                            <p className="text-[11px] text-[#8A8F98]">
                              Built{' '}
                              {previewInfo.created_at
                                ? new Date(previewInfo.created_at).toLocaleString()
                                : 'recently'}
                            </p>
                            {previewDownloading && (
                              <div>
                                <div className="flex justify-between font-mono text-[10px] text-[#8A8F98] mb-1">
                                  <span>Downloading…</span>
                                  <span>
                                    {previewProgress >= 0
                                      ? `${Math.round(previewProgress * 100)}%`
                                      : ''}
                                  </span>
                                </div>
                                <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                                  <div
                                    className="h-full bg-white rounded-full transition-all duration-300"
                                    style={{
                                      width: `${Math.max(0, Math.min(1, previewProgress)) * 100}%`,
                                    }}
                                  />
                                </div>
                              </div>
                            )}
                            <div className="flex flex-wrap gap-2">
                              {!downloadedPreviewPath ? (
                                <button
                                  onClick={() => void handleDownloadPreview()}
                                  disabled={previewDownloading || !previewInfo.artifact_id}
                                  className="h-9 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-60"
                                >
                                  {previewDownloading ? (
                                    <PopcornAnimation size={22} className="block shrink-0" />
                                  ) : (
                                    <Download className="w-3.5 h-3.5" />
                                  )}
                                  Download preview
                                </button>
                              ) : (
                                <button
                                  onClick={() => void handleInstallPreview()}
                                  disabled={previewInstalling}
                                  className="h-9 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-60"
                                >
                                  {previewInstalling ? (
                                    <PopcornAnimation size={22} className="block shrink-0" />
                                  ) : (
                                    <Download className="w-3.5 h-3.5" />
                                  )}
                                  Install preview
                                </button>
                              )}
                              {needsInstallPermission && (
                                <button
                                  onClick={() => void handleOpenInstallSettings()}
                                  className="h-9 px-4 rounded-full liquid-glass-pill text-xs text-zinc-100 inline-flex items-center gap-1.5"
                                >
                                  Allow installs from MovieBox
                                </button>
                              )}
                            </div>
                            <p className="text-[10px] text-[#8A8F98] leading-relaxed">
                              Android opens the system installer — tap Install
                              there. The preview installs over this app and
                              keeps your data.
                            </p>
                          </div>
                        )}
                        {previewError && (
                          <p className="text-[11px] text-amber-300 px-1 pt-2">{previewError}</p>
                        )}
                        {previewStatus && !previewError && (
                          <p className="text-[11px] text-zinc-300 px-1 pt-2">{previewStatus}</p>
                        )}
                      </SettingsSection>
                    </>
                  )}

                  {settingsView === 'advanced' && (
                    <>
                      <SettingsSubHeader title="Advanced" onBack={backFromSettingsView} />
                      {refreshRateSupported && (
                        <>
                          <SettingsSection title="Smooth scrolling">
                            {(
                              [
                                { value: 'auto', label: 'Auto', hint: 'Let the system decide' },
                                { value: '60', label: '60 Hz', hint: 'Cap at 60 Hz' },
                                { value: 'max', label: 'Max', hint: 'Highest the phone allows' },
                              ] as { value: RefreshRateMode; label: string; hint: string }[]
                            ).map((opt) => (
                              <SettingsOptionRow
                                key={opt.value}
                                label={opt.label}
                                hint={opt.hint}
                                selected={refreshRate === opt.value}
                                onSelect={() => void handleSetRefreshRate(opt.value)}
                              />
                            ))}
                          </SettingsSection>
                          <SettingsNote>
                            If this phone can&apos;t do a higher refresh rate, Auto stays
                            selected.
                          </SettingsNote>
                        </>
                      )}
                      <SettingsSection title="Updates">
                        <SettingsRow
                          label="Update channel"
                          value="Stable"
                          onClick={() =>
                            showToast('Only the stable channel is available for now')
                          }
                        />
                      </SettingsSection>
                      {/* Tester previews: preview builds ONLY (build-time gate
                          — IS_PREVIEW_BUILD). Release installs never see this
                          section. The disclaimer is part of the row, not fine
                          print: these builds are unfinished and can break. */}
                      {IS_PREVIEW_BUILD && (
                        <SettingsSection title="Tester previews">
                          <SettingsRow
                            label="Tester previews"
                            value={previewInfo ? `#${previewInfo.run_number}` : 'Check for builds'}
                            hint="Test only features — unstable preview builds, for testing only"
                            chevron
                            onClick={() => setSettingsView('tester')}
                          />
                          <SettingsNote>
                            Test only features — preview builds from the muse branch are
                            unfinished and can break. Only install them on this test phone.
                          </SettingsNote>
                        </SettingsSection>
                      )}

                      <SettingsSection title="Torrents">
                        <SettingsNote>
                          Torrents play inside MovieBox. Small files (up to 5 GB)
                          can stream over mobile data; big files need Wi-Fi and
                          open in a torrent app on mobile data instead. A debrid
                          key also plays them inside MovieBox.
                        </SettingsNote>
                      </SettingsSection>
                    </>
                  )}

                  {settingsView === 'subtitles' && (
                    <>
                      <SettingsSubHeader title="Subtitles" onBack={backFromSettingsView} />
                      <SettingsSection title="Caption style">
                        {(
                          [
                            { value: 'default', label: 'Default' },
                            { value: 'yellow', label: 'Yellow' },
                            { value: 'large', label: 'Large' },
                          ] as const
                        ).map((opt) => (
                          <SettingsOptionRow
                            key={opt.value}
                            label={opt.label}
                            selected={playerPrefs.caption_theme === opt.value}
                            onSelect={() => updatePlayerPrefs({ caption_theme: opt.value })}
                          />
                        ))}
                      </SettingsSection>
                      <SettingsSection title="Caption size">
                        {(
                          [
                            { value: 75, label: 'Small' },
                            { value: 100, label: 'Default' },
                            { value: 150, label: 'Large' },
                          ] as const
                        ).map((opt) => (
                          <SettingsOptionRow
                            key={opt.value}
                            label={opt.label}
                            selected={playerPrefs.caption_size === opt.value}
                            onSelect={() => updatePlayerPrefs({ caption_size: opt.value })}
                          />
                        ))}
                      </SettingsSection>
                      <SettingsNote>
                        Subtitle language comes with each stream — pick it in the player
                        when a title has more than one. Applies to the next stream you
                        play.
                      </SettingsNote>
                    </>
                  )}

                  {settingsView === 'about' && (
                    <>
                      <SettingsSubHeader title="About" onBack={backFromSettingsView} />
                      <SettingsSection title="About">
                        <SettingsRow label="Version" value={`v${currentVersion}`} />
                        <SettingsRow
                          label="Open source"
                          value="GitHub"
                          chevron
                          onClick={() => void openLink('https://github.com/AsifXdroid/MovieBox-Gui-')}
                        />
                        <SettingsRow
                          label="Help & feedback"
                          chevron
                          onClick={() =>
                            void openLink('https://github.com/AsifXdroid/MovieBox-Gui-/issues')
                          }
                        />
                        <SettingsRow
                          label="Licences"
                          value="Open source"
                          chevron
                          onClick={() => setSettingsView('licences')}
                        />
                      </SettingsSection>
                      <SettingsSection title="Privacy">
                        <SettingsNote>
                          No account, no tracking. Settings, history and favorites stay
                          on this device.
                        </SettingsNote>
                      </SettingsSection>
                      <SettingsSection title="Sources & subtitles">
                        <SettingsNote>
                          Sources: MovieBox, 4KHDHub, Dramachi and Stremio addons such as
                          Torrentio. Streams marked Preview play the first ~15 minutes
                          only. Subtitles come with each stream when the provider has
                          them; on providers other than MovieBox they may be unavailable.
                        </SettingsNote>
                      </SettingsSection>
                    </>
                  )}

                  {settingsView === 'licences' && (
                    <>
                      <SettingsSubHeader title="Licences" onBack={backFromSettingsView} />
                      <SettingsSection title="Torrent streaming">
                        <SettingsNote>
                          In-app torrent streaming uses rqbit (librqbit 9.1.0) by Igor
                          Katson, under the Apache License 2.0 (full text below).
                        </SettingsNote>
                      </SettingsSection>
                      <SettingsSection title="Desktop player">
                        <SettingsNote>
                          The Linux and Windows apps bundle the mpv media
                          player (mpv.io) as a separate program, controlled
                          by MovieBox. mpv is licensed under the GNU General
                          Public License v2 or later (with parts under the
                          LGPL v2.1 or later); its bundled FFmpeg libraries
                          are under the LGPL v2.1 or later (some builds GPL
                          v3). Source code: github.com/mpv-player/mpv and
                          ffmpeg.org — a written offer for the corresponding
                          source of the bundled binaries is available from
                          the MovieBox project page. The Android app does
                          not include mpv.
                        </SettingsNote>
                      </SettingsSection>
                      <SettingsSection title="Audio decoding">
                        <SettingsNote>
                          Sound formats many phones cannot decode in hardware (DTS,
                          AC-3, E-AC-3, TrueHD) are decoded by the FFmpeg audio
                          decoder for Media3, prebuilt by the Jellyfin project
                          (org.jellyfin.media3:media3-ffmpeg-decoder). FFmpeg is
                          licensed under the LGPL v2.1 or later; the Jellyfin
                          Media3 decoder artifact is distributed under the GPL
                          v3.0. Source: github.com/jellyfin/jellyfin-androidx-media3
                          and ffmpeg.org.
                        </SettingsNote>
                      </SettingsSection>
                      <pre className="mt-2 max-h-[60vh] overflow-y-auto whitespace-pre-wrap break-words rounded-xl bg-white/[0.04] border border-white/[0.08] p-3 text-[10px] leading-relaxed text-[#8A8F98]">
                        {apacheLicenseText}
                      </pre>
                    </>
                  )}
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      {/* Slide-Over Apple Liquid Glass Source & Subtitle Drawer */}
      <AnimatePresence>
        {drawerOpen && selectedCatalog && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setDrawerOpen(false)}
              className="fixed inset-0 z-30 bg-black/40 backdrop-blur-[2px]"
            />
            <motion.div
              initial={{ opacity: 0, y: 24, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 24, scale: 0.96 }}
              transition={SPRING_SOFT}
              // Definite height on mobile (h-[70vh], not max-h): with a
              // content-driven height the flex/overflow chain below never
              // gets a bound, the scroll area overshoots, and rows below
              // the cut are unreachable (the "stuck" quality list).
              className="fixed inset-x-3 bottom-20 top-auto h-[70vh] sm:inset-y-4 sm:right-4 sm:left-auto sm:w-80 sm:h-auto z-40"
            >
              <LiquidGlass radius={30} bezelWidth={18} className="h-full p-5 flex flex-col" refract>
                <div className="flex flex-col h-full min-h-0">
                  <div className="flex items-center justify-between pb-3 border-b border-white/[0.08]">
                    <span className="text-xs font-medium text-white">Sources & Subtitles</span>
                    <button
                      onClick={() => setDrawerOpen(false)}
                      className="text-[#8A8F98] hover:text-white transition-colors"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  {/* Landed switch, in plain words — the drawer states
                      where playback moved from, not just where it is. */}
                  {switchedFrom && (
                    <p className="pt-3 text-xs text-[#8A8F98]">
                      Switched from {providerLabel(switchedFrom)} — playing from{' '}
                      {providerLabel(servedBy)} instead.
                    </p>
                  )}

                  <div className="flex-1 min-h-0 overflow-y-auto py-4 space-y-5">
                    <div>
                      <p className="font-mono text-[10px] uppercase tracking-wider text-[#8A8F98] mb-2">
                        Sources
                      </p>
                      <AllSourcesCompare
                        currentProvider={servedBy}
                        currentReleases={releases}
                        currentDetails={details}
                        candidates={providerOptions}
                        selectedRelease={selectedRelease}
                        pinnedProvider={pinnedProvider}
                        loading={drawerAltLoading}
                        onPickCurrent={setSelectedRelease}
                        onPickCandidate={handlePickCandidateRelease}
                        onTogglePin={(cand) => void handleTogglePin(cand)}
                      />
                    </div>

                    <div>
                      <p className="font-mono text-[10px] uppercase tracking-wider text-[#8A8F98] mb-2 flex items-center gap-1.5">
                        <Subtitles className="w-3 h-3" /> Subtitles ({subtitles.length})
                      </p>
                      <div className="space-y-1">
                        <button
                          onClick={() => setSelectedSubtitle(null)}
                          className={`w-full text-left px-3 py-2 rounded-[12px] text-xs flex items-center justify-between transition-colors ${
                            selectedSubtitle === null
                              ? 'bg-white/[0.12] text-white'
                              : 'text-[#8A8F98] hover:bg-white/[0.05] hover:text-white'
                          }`}
                        >
                          <span>Off</span>
                          {selectedSubtitle === null && <Check className="w-3.5 h-3.5 text-white" />}
                        </button>
                        {subtitles.map((sub) => (
                          <button
                            key={sub.url}
                            onClick={() => setSelectedSubtitle(sub)}
                            className={`w-full text-left px-3 py-2 rounded-[12px] text-xs flex items-center justify-between transition-colors ${
                              selectedSubtitle?.url === sub.url
                                ? 'bg-white/[0.12] text-white'
                                : 'text-[#8A8F98] hover:bg-white/[0.05] hover:text-white'
                            }`}
                          >
                            <span className="truncate">{sub.name}</span>
                            {selectedSubtitle?.url === sub.url && (
                              <Check className="w-3.5 h-3.5 text-white shrink-0" />
                            )}
                          </button>
                        ))}
                      </div>
                      {/* Switched titles get no subtitles in v1 — disclosed, not hidden. */}
                      {servedBy !== 'moviebox' && (
                        <p className="text-[11px] text-[#8A8F98] mt-2">
                          Subtitles unavailable on {providerLabel(servedBy)}.
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              </LiquidGlass>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* Global Cmd+K Command Palette */}
      <AnimatePresence>
        {cmdOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 bg-black/60 backdrop-blur-md flex items-start justify-center pt-24 px-4"
            onClick={() => setCmdOpen(false)}
          >
            <motion.div
              initial={{ opacity: 0, y: -14, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -10, scale: 0.97 }}
              transition={SPRING_SNAPPY}
              className="w-full max-w-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <LiquidGlass radius={22} bezelWidth={14} refractionScale={16} refract>
                <div className="flex items-center gap-3 px-4 h-12 border-b border-white/[0.08]">
                  {cmdSearching ? (
                    <PopcornAnimation size={22} className="block shrink-0" />
                  ) : (
                    <Search className="w-4 h-4 text-[#8A8F98]" />
                  )}
                  <input
                    autoFocus
                    value={cmdQuery}
                    onChange={(e) => setCmdQuery(e.target.value)}
                    placeholder="Search MovieBox catalog..."
                    className="flex-1 bg-transparent text-sm text-white placeholder:text-[#8A8F98] focus:outline-none"
                  />
                  <kbd className="font-mono text-[10px] px-1.5 py-0.5 rounded-[7px] bg-white/[0.06] text-[#8A8F98]">
                    ESC
                  </kbd>
                </div>

                <div className="max-h-72 overflow-y-auto p-2 space-y-1">
                  {cmdResults.map((item, idx) => (
                    <button
                      key={`${item.id.provider}-${item.id.value}`}
                      onMouseEnter={() => setCmdIndex(idx)}
                      onClick={() => openDetail(item)}
                      className={`w-full px-3 py-2 rounded-[14px] flex items-center justify-between text-left transition-colors ${
                        idx === cmdIndex ? 'bg-white/[0.1] text-white' : 'hover:bg-white/[0.05]'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {item.poster_url ? (
                          <img
                            src={item.poster_url}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            className="w-7 h-10 rounded-md object-cover shrink-0"
                          />
                        ) : null}
                        <span className="font-mono text-[10px] uppercase px-2 py-0.5 rounded-full bg-white/[0.06] text-[#8A8F98] shrink-0">
                          {item.media_type}
                        </span>
                        <span className="text-xs font-medium text-white truncate">{item.title}</span>
                      </div>
                      <span className="font-mono text-[11px] text-[#8A8F98] shrink-0 ml-2">
                        {item.year ?? ''}
                      </span>
                    </button>
                  ))}
                  {cmdSearching && cmdResults.length === 0 && (
                    <PopcornLoading size={56} label="Searching…" />
                  )}
                  {!cmdSearching && cmdQuery.trim() && cmdResults.length === 0 && (
                    <p className="text-xs text-[#8A8F98] text-center py-5">
                      No results for &ldquo;{cmdQuery}&rdquo;
                    </p>
                  )}
                </div>
                {cmdResults.length > 0 && (
                  <div className="px-3 pt-2 pb-1 mt-1 border-t border-white/[0.06] flex items-center justify-between text-[10px] font-mono text-[#8A8F98]">
                    <span>{cmdResults.length} result{cmdResults.length === 1 ? '' : 's'}</span>
                    <span>↑↓ Navigate · ↵ Open · Esc Close</span>
                  </div>
                )}
              </LiquidGlass>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Spring Toast */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: 16, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.95 }}
            transition={SPRING_SNAPPY}
            className="fixed bottom-20 sm:bottom-6 inset-x-4 sm:inset-x-auto sm:right-6 z-50 flex justify-center sm:block"
          >
            <div className="liquid-glass-pill rounded-full px-4 py-2.5 text-xs text-white">
              {toast}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {showUpdatePopup && updateInfo && (
        <UpdateNotificationPopup
          currentVersion={currentVersion}
          info={updateInfo}
          downloading={updateDownloading}
          downloadProgress={updateProgress}
          installing={updateInstalling}
          needsInstallPermission={needsInstallPermission}
          onIgnore={handleDismissUpdate}
          onUpdate={() => void handlePopupUpdate()}
          onOpenInstallSettings={() => void handleOpenInstallSettings()}
        />
      )}

      {/* Preview-only test render of the update popup (sample data,
          clearly marked TEST). Ignore dismisses; Update never installs. */}
      {IS_PREVIEW_BUILD && testUpdatePopup && (
        <UpdateNotificationPopup
          testMode
          currentVersion={currentVersion}
          info={{
            current_version: currentVersion,
            latest_version: '9.9.9',
            tag: 'test',
            notes: [
              '- TEST popup — sample only, not a real release',
              '- Popcorn loading everywhere',
              '- Download options sheet',
              '- History as video cards',
            ].join('\n'),
            apk_url: null,
            apk_size: null,
            update_available: true,
            throttled: false,
            checked_at: 0,
          }}
          downloading={false}
          downloadProgress={0}
          installing={false}
          needsInstallPermission={false}
          onIgnore={() => setTestUpdatePopup(false)}
          onUpdate={() => {
            setTestUpdatePopup(false)
            showToast('Test only — no install')
          }}
          onOpenInstallSettings={() => {}}
        />
      )}

      {/* Torrent start: clean countdown page (user design
          2026-12-12). Big 15 → 0, no progress bar, no peer/network
          numbers. Ready sooner = plays at once; countdown over =
          sorry page with Try again. */}
      <AnimatePresence>
        {((torrentStarting && !torrentBackground) || torrentStartFailed) && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-6"
            onClick={() => {
              // Backdrop tap closes the plate; buffering continues
              // in the background behind the mini pill.
              if (!torrentStartFailed) setTorrentBackgroundBoth(true)
              else cancelTorrentStart()
            }}
          >
            <motion.div
              initial={{ opacity: 0, y: 14, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 10, scale: 0.97 }}
              transition={SPRING_SNAPPY}
              className="w-full max-w-[300px] rounded-[24px] bg-[#101114]/95 backdrop-blur-xl border border-white/[0.1] px-5 py-5 shadow-2xl text-center"
              onClick={(e) => e.stopPropagation()}
            >
              {torrentStartFailed || torrentWaitExpired ? (
                <>
                  <p className="text-sm font-medium text-white leading-relaxed">
                    Sorry, peers aren't available right now.
                  </p>
                  <p className="mt-1 text-xs text-[#8A8F98]">Try again later.</p>
                  {torrentWaitExpired && !torrentStartFailed && (
                    <button
                      onClick={() => {
                        setTorrentWaitExpired(false)
                        setTorrentCountdownRound((r) => r + 1)
                      }}
                      className="mt-4 w-full h-11 rounded-full bg-white text-[#08090A] text-sm font-medium hover:bg-zinc-200 active:scale-[0.98] transition"
                    >
                      Wait longer
                    </button>
                  )}
                  <button
                    onClick={() => {
                      setTorrentStartFailed(false)
                      setTorrentWaitExpired(false)
                      cancelTorrentStart()
                      window.setTimeout(() => torrentRetryRef.current?.(), 600)
                    }}
                    className="mt-2.5 w-full h-11 rounded-full border border-white/[0.14] text-sm text-white hover:bg-white/[0.06] active:scale-[0.98] transition"
                  >
                    Try again
                  </button>
                  {torrentNextSource && (
                    <button
                      onClick={() => {
                        setTorrentStartFailed(false)
                        setTorrentWaitExpired(false)
                        cancelTorrentStart()
                        torrentTryAnotherRef.current?.()
                      }}
                      className="mt-2.5 w-full h-11 rounded-full border border-white/[0.14] text-sm text-white hover:bg-white/[0.06] active:scale-[0.98] transition"
                    >
                      Try another source · {torrentNextSource}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      setTorrentStartFailed(false)
                      cancelTorrentStart()
                    }}
                    className="mt-2 w-full h-9 rounded-full text-xs text-[#8A8F98] hover:text-white transition-colors"
                  >
                    Cancel torrent
                  </button>
                </>
              ) : (
                <>
                  <PopcornAnimation size={84} />
                  <p className="mt-1 text-xs text-[#8A8F98]">Starting video…</p>
                  <CountdownOdometer value={Math.max(0, 15 - torrentStartElapsed)} />
                  <button
                    onClick={() => setTorrentBackgroundBoth(true)}
                    className="mt-4 w-full h-11 rounded-full bg-white text-[#08090A] text-sm font-medium hover:bg-zinc-200 active:scale-[0.98] transition"
                  >
                    Browse while waiting
                  </button>
                  <button
                    onClick={cancelTorrentStart}
                    className="mt-2 w-full h-9 rounded-full text-sm text-[#8A8F98] hover:text-white transition-colors"
                  >
                    Cancel
                  </button>
                </>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Background buffering: floating glass circle (play + spinning
          ring) while buffering; expands into a "Ready to play" pill
          when the stream is ready. Tap while buffering reopens the
          countdown plate (Cancel/Stop live there); tap when ready
          plays instantly. */}
      <AnimatePresence>
        {torrentBackground && torrentStarting && (
          <motion.div
            key="torrent-float"
            initial={{ opacity: 0, y: 16, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.92 }}
            transition={SPRING_SOFT}
            className="fixed right-4 bottom-24 sm:right-6 sm:bottom-6 z-40"
          >
            {torrentReady && (
              <motion.span
                aria-hidden
                initial={{ opacity: 0 }}
                animate={{ opacity: [0.55, 0.95, 0.55], scale: [1, 1.05, 1] }}
                transition={{ duration: 1.8, repeat: Infinity, ease: 'easeInOut' }}
                className="absolute -inset-1.5 rounded-full bg-emerald-400/25 blur-md pointer-events-none"
              />
            )}
            <motion.button
              layout
              transition={SPRING_SOFT}
              animate={{
                paddingLeft: torrentReady ? 8 : 0,
                paddingRight: torrentReady ? 20 : 0,
              }}
              onClick={() => {
                if (torrentReady) {
                  torrentPlayGateRef.current?.()
                } else {
                  setTorrentBackgroundBoth(false)
                }
              }}
              title={
                torrentReady
                  ? `Ready to play${torrentTitle ? ` · ${torrentTitle}` : ''}`
                  : `Buffering${torrentTitle ? ` · ${torrentTitle}` : ''} — tap for options`
              }
              aria-label={
                torrentReady
                  ? `Ready to play${torrentTitle ? ` ${torrentTitle}` : ''}`
                  : 'Buffering in background — tap for options'
              }
              className="relative liquid-glass-pill rounded-full h-[60px] min-w-[60px] max-w-[calc(100vw-2rem)] flex items-center justify-center overflow-hidden shadow-2xl active:scale-95"
            >
              {/* Buffering ring around the circle. */}
              <AnimatePresence initial={false}>
                {!torrentReady && (
                  <motion.svg
                    key="buffer-ring"
                    aria-hidden
                    viewBox="0 0 60 60"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.25 }}
                    className="absolute inset-0 w-[60px] h-[60px] animate-spin [animation-duration:1.4s] pointer-events-none"
                  >
                    <circle
                      cx="30"
                      cy="30"
                      r="27"
                      fill="none"
                      stroke="rgba(255,255,255,0.12)"
                      strokeWidth="2.5"
                    />
                    <circle
                      cx="30"
                      cy="30"
                      r="27"
                      fill="none"
                      stroke="rgba(255,255,255,0.85)"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeDasharray="42 128"
                    />
                  </motion.svg>
                )}
              </AnimatePresence>
              <span
                className={`relative z-10 w-11 h-11 rounded-full flex items-center justify-center shrink-0 transition-colors duration-300 ${
                  torrentReady
                    ? 'bg-emerald-400 text-[#08090A] shadow-[0_6px_20px_rgba(52,211,153,0.45)]'
                    : 'text-white'
                }`}
              >
                <Play className="w-5 h-5 fill-current ml-0.5" />
              </span>
              <AnimatePresence initial={false}>
                {torrentReady && (
                  <motion.span
                    key="ready-label"
                    initial={{ width: 0, opacity: 0 }}
                    animate={{ width: 'auto', opacity: 1 }}
                    exit={{ width: 0, opacity: 0 }}
                    transition={SPRING_SOFT}
                    className="relative z-10 overflow-hidden text-left"
                  >
                    <span className="block pl-3 text-sm font-semibold text-white whitespace-nowrap leading-tight">
                      Ready to play
                    </span>
                    {torrentTitle && (
                      <span className="block pl-3 text-xs text-[#A0A5B0] truncate max-w-[160px] leading-tight">
                        {torrentTitle}
                      </span>
                    )}
                  </motion.span>
                )}
              </AnimatePresence>
            </motion.button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Bug 4: no torrent app — one-tap install instead of a dead end. */}
      <AnimatePresence>
        {magnetNoApp && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 px-4 pb-8"
            onClick={() => setMagnetNoApp(false)}
          >
            <motion.div
              initial={{ opacity: 0, y: 16, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 12, scale: 0.97 }}
              transition={SPRING_SNAPPY}
              className="w-full max-w-sm rounded-[22px] bg-[#141518] border border-white/[0.1] p-5 space-y-3 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <p className="text-sm font-medium text-white">No torrent app installed</p>
              <p className="text-xs text-[#8A8F98] leading-relaxed">
                Torrent streams need a torrent app on this phone. LibreTorrent is
                free with no ads — one tap installs it from Google Play. Or add a
                debrid key and play inside MovieBox instead.
              </p>
              <div className="flex flex-col gap-2 pt-1">
                <button
                  onClick={async () => {
                    setMagnetNoApp(false)
                    try {
                      await openExternalUrl(
                        'https://play.google.com/store/apps/details?id=org.proniny.libretorrent',
                      )
                    } catch (e) {
                      showToast(String(e))
                    }
                  }}
                  className="h-10 rounded-full bg-white text-[#08090A] text-xs font-medium"
                >
                  Get LibreTorrent (free)
                </button>
                <button
                  onClick={() => {
                    setMagnetNoApp(false)
                    setPage('settings')
                    setSettingsView('debrid')
                  }}
                  className="h-10 rounded-full border border-white/[0.12] text-xs text-white"
                >
                  Add a debrid key instead
                </button>
                <button
                  onClick={() => setMagnetNoApp(false)}
                  className="h-9 rounded-full text-xs text-[#8A8F98] hover:text-white transition-colors"
                >
                  Not now
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>


      {/* Download options: nothing starts until the user picks
          provider / quality / language / size / captions here and
          taps the big Download button. Blocked sources are folded
          and disabled with their reason — never selectable. */}
      <AnimatePresence>
        {downloadSheetOpen && details && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 px-3 pb-3 sm:px-4 sm:pb-8"
            onClick={() => setDownloadSheetOpen(false)}
          >
            <motion.div
              initial={{ opacity: 0, y: 24, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 16, scale: 0.98 }}
              transition={SPRING_SOFT}
              className="liquid-glass-pill w-full max-w-md max-h-[86dvh] rounded-[26px] flex flex-col overflow-hidden shadow-2xl"
              onClick={(e) => e.stopPropagation()}
              role="dialog"
              aria-label="Download options"
            >
              <div className="px-5 pt-5 pb-3 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-base font-semibold text-white">Download</p>
                  <p className="text-xs text-[#8A8F98] truncate mt-0.5">
                    {details.title}
                    {details.seasons.length > 0
                      ? ` · S${selectedSeason} E${selectedEpisode}`
                      : ''}
                  </p>
                </div>
                <button
                  onClick={() => setDownloadSheetOpen(false)}
                  aria-label="Close download options"
                  className="w-8 h-8 rounded-full bg-white/[0.06] border border-white/[0.1] flex items-center justify-center text-zinc-300 hover:text-white shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {downloadLanguages.length > 0 && (
                <div className="px-5 pb-3 flex flex-nowrap gap-1.5 overflow-x-auto">
                  {[null, ...downloadLanguages].map((lang) => (
                    <button
                      key={lang ?? 'any'}
                      onClick={() => {
                        setDownloadLang(lang)
                        const pool = lang
                          ? downloadableOptions.filter((o) => o.rel.language === lang)
                          : downloadableOptions
                        if (pool.length > 0 && !pool.some((o) => o.key === downloadPick?.key)) {
                          const best = pool[0]
                          setDownloadPick({ key: best.key, cand: best.cand, rel: best.rel })
                        }
                      }}
                      className={`h-8 px-3.5 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                        downloadLang === lang
                          ? 'bg-white text-[#08090A]'
                          : 'bg-white/[0.06] border border-white/[0.1] text-zinc-300 hover:bg-white/[0.1]'
                      }`}
                    >
                      {lang ?? 'Any language'}
                    </button>
                  ))}
                </div>
              )}

              <div className="px-3 pb-2 overflow-y-auto min-h-0">
                {downloadableOptions.length === 0 ? (
                  <p className="px-2 py-4 text-sm text-zinc-200 leading-relaxed">
                    Download not available for this title right now.
                    {blockedOptions.length > 0
                      ? ' The sources found can only be streamed — see why below.'
                      : ' No sources were found yet.'}
                  </p>
                ) : (
                  (() => {
                    const filtered = downloadLang
                      ? downloadableOptions.filter((o) => o.rel.language === downloadLang)
                      : downloadableOptions
                    // Best suggestion always on top, clearly marked;
                    // everything else folded behind one clean toggle.
                    const bestOpt = filtered[0] ?? null
                    const otherOpts = filtered.slice(1)
                    const pickedOther = otherOpts.find(
                      (o) => o.key === downloadPick?.key,
                    )
                    const visibleOthers = downloadShowAll
                      ? otherOpts
                      : pickedOther
                        ? [pickedOther]
                        : []
                    const row = (o: (typeof filtered)[number], isBest: boolean) => {
                      const active = downloadPick?.key === o.key
                      return (
                        <button
                          key={o.key}
                          onClick={() =>
                            setDownloadPick({ key: o.key, cand: o.cand, rel: o.rel })
                          }
                          aria-pressed={active}
                          className={`w-full text-left p-3.5 rounded-[16px] border transition-colors flex items-start gap-3 min-w-0 ${
                            active
                              ? 'bg-emerald-400/[0.12] border-emerald-400/50 shadow-[0_0_0_1px_rgba(52,211,153,0.35),0_0_18px_rgba(52,211,153,0.15)]'
                              : 'bg-white/[0.03] border-white/[0.07] hover:bg-white/[0.06]'
                          }`}
                        >
                          <span
                            className={`mt-0.5 w-5 h-5 rounded-full flex items-center justify-center shrink-0 border ${
                              active
                                ? 'bg-emerald-400 border-emerald-400'
                                : 'border-white/[0.25]'
                            }`}
                          >
                            {active && <Check className="w-3.5 h-3.5 text-black" />}
                          </span>
                          {/* One field per line — provider, quality/size,
                              audio, captions never share a crowded line. */}
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-2 min-w-0">
                              <span className="text-sm font-bold text-white truncate min-w-0">
                                {providerLabel(o.provider)}
                              </span>
                              {isBest && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-400 text-black font-semibold shrink-0">
                                  Best
                                </span>
                              )}
                            </span>
                            <span className="block text-xs text-zinc-200 truncate mt-1">
                              {o.rel.quality ?? 'Auto'}
                              {' · '}
                              {o.rel.size_bytes
                                ? formatBytes(o.rel.size_bytes)
                                : 'Size unknown'}
                              {isTorrentRelease(o.rel) ? ' · Torrent' : ''}
                              {o.rel.seeders !== null && o.rel.seeders !== undefined
                                ? o.rel.seeders === 0
                                  ? ' · 0 seeds — may not start'
                                  : ` · ${o.rel.seeders} seeds`
                                : ''}
                            </span>
                            <span className="block text-[11px] text-[#8A8F98] truncate mt-0.5">
                              Audio: {o.rel.language ?? 'unknown'}
                            </span>
                            <span className="block text-[11px] text-[#8A8F98] truncate mt-0.5">
                              Captions:{' '}
                              {o.captions === null
                                ? 'unknown'
                                : o.captions.length > 0
                                  ? o.captions.join(', ')
                                  : 'none'}
                            </span>
                          </span>
                        </button>
                      )
                    }
                    return (
                      <div className="space-y-1.5">
                        {bestOpt && row(bestOpt, true)}
                        {otherOpts.length > 0 && (
                          <button
                            onClick={() => setDownloadShowAll((v) => !v)}
                            aria-expanded={downloadShowAll}
                            className="w-full text-left px-3 py-2.5 rounded-[14px] text-xs text-[#8A8F98] hover:text-white hover:bg-white/[0.04] transition-colors flex items-center justify-between gap-2 min-w-0"
                          >
                            <span className="truncate">
                              {downloadShowAll
                                ? 'Hide other options'
                                : `Other options (${otherOpts.length})`}
                            </span>
                            <ChevronDown
                              className={`w-3.5 h-3.5 shrink-0 transition-transform ${downloadShowAll ? 'rotate-180' : ''}`}
                            />
                          </button>
                        )}
                        {visibleOthers.map((o) => row(o, false))}
                      </div>
                    )
                  })()
                )}

                {drawerAltLoading && (
                  <p className="px-2 py-2 text-[11px] text-[#8A8F98]">
                    Checking other sources…
                  </p>
                )}

                {blockedOptions.length > 0 && (
                  <div className="mt-2">
                    <button
                      onClick={() => setDownloadShowBlocked((v) => !v)}
                      aria-expanded={downloadShowBlocked}
                      className="w-full text-left px-3 py-2 rounded-[14px] text-[11px] text-[#8A8F98] hover:text-white hover:bg-white/[0.04] transition-colors flex items-center justify-between"
                    >
                      <span>Not downloadable ({blockedOptions.length})</span>
                      <ChevronDown
                        className={`w-3.5 h-3.5 shrink-0 transition-transform ${downloadShowBlocked ? 'rotate-180' : ''}`}
                      />
                    </button>
                    {downloadShowBlocked && (
                      <div className="space-y-1.5 mt-1">
                        {blockedOptions.map((o) => (
                          <div
                            key={o.key}
                            aria-disabled="true"
                            className="w-full text-left p-3.5 rounded-[16px] border border-white/[0.05] bg-white/[0.015] opacity-55 flex items-start gap-3 min-w-0"
                          >
                            <span className="w-5 h-5 rounded-full border border-white/[0.15] shrink-0" />
                            <span className="min-w-0 flex-1">
                              <span className="block text-sm font-bold text-zinc-400 truncate">
                                {providerLabel(o.provider)}
                              </span>
                              <span className="block text-xs text-zinc-500 truncate mt-1">
                                {o.rel.quality ?? 'Auto'}
                                {' · '}
                                {o.rel.size_bytes
                                  ? formatBytes(o.rel.size_bytes)
                                  : 'Size unknown'}
                              </span>
                              <span className="block text-[11px] text-zinc-500 mt-0.5 leading-relaxed">
                                Download not available for this source — {o.blockReason}
                              </span>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="px-5 pt-2 pb-5 border-t border-white/[0.07]">
                {downloadPick && (
                  <p className="text-[11px] text-[#8A8F98] text-center truncate mb-2.5">
                    {providerLabel(downloadPick.cand?.provider ?? servedBy)} ·{' '}
                    {downloadPick.rel.quality ?? 'Auto'} ·{' '}
                    {downloadPick.rel.size_bytes
                      ? formatBytes(downloadPick.rel.size_bytes)
                      : 'Size unknown'}
                    {downloadPick.rel.language
                      ? ` · ${downloadPick.rel.language}`
                      : ''}
                  </p>
                )}
                <button
                  onClick={confirmDownloadPick}
                  disabled={!downloadPick}
                  className="w-full h-12 rounded-full bg-white text-[#08090A] text-sm font-semibold hover:bg-zinc-200 active:scale-[0.98] transition disabled:opacity-40 disabled:pointer-events-none inline-flex items-center justify-center gap-2"
                >
                  <Download className="w-4 h-4" />
                  Download
                </button>
                <button
                  onClick={() => setDownloadSheetOpen(false)}
                  className="mt-1.5 w-full h-9 rounded-full text-xs text-[#8A8F98] hover:text-white transition-colors"
                >
                  Cancel
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Shared confirmation (delete / preview download). */}
      <AnimatePresence>
        {confirmAction && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 px-4 pb-8"
            onClick={() => {
              confirmAction.onCancel?.()
              setConfirmAction(null)
            }}
          >
            <motion.div
              initial={{ opacity: 0, y: 16, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 12, scale: 0.97 }}
              transition={SPRING_SNAPPY}
              className="w-full max-w-sm rounded-[22px] bg-[#141518] border border-white/[0.1] p-5 space-y-3 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <p className="text-sm font-medium text-white">{confirmAction.title}</p>
              <p className="text-xs text-[#8A8F98] leading-relaxed">{confirmAction.body}</p>
              <div className="flex flex-col gap-2 pt-1">
                <button
                  onClick={() => {
                    const action = confirmAction.onConfirm
                    setConfirmAction(null)
                    action()
                  }}
                  className="h-10 rounded-full bg-[#FF3B30] hover:bg-[#ff5147] text-white text-xs font-medium transition-colors"
                >
                  {confirmAction.confirmLabel}
                </button>
                <button
                  onClick={() => {
                    confirmAction.onCancel?.()
                    setConfirmAction(null)
                  }}
                  className="h-9 rounded-full text-xs text-[#8A8F98] hover:text-white transition-colors"
                >
                  Cancel
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

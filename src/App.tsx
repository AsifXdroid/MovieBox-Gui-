import React, { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { listen } from '@tauri-apps/api/event'
import {
  Clock,
  Compass,
  Download,
  Film,
  Folder,
  FolderOpen,
  Heart,
  Home,
  Loader2,
  MonitorPlay,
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
} from 'lucide-react'
import {
  addTvPlaylist,
  AppUpdateInfo,
  AppUpdateProgress,
  CatalogItem,
  checkAppUpdate,
  deleteDownload,
  deleteLocalFile,
  downloadAppUpdate,
  FavoriteItem,
  formatBytes,
  getDownloadedLibrary,
  getDownloads,
  getEpisodeStreams,
  getFavorites,
  clearHistory,
  getHistory,
  getHomepageCatalog,
  getLiveChannels,
  getMediaDetails,
  getPlayerPrefs,
  getPlayerState,
  removeHistoryItem,
  getSettings,
  installAppUpdate,
  isTauriRuntime,
  LiveChannelItem,
  LocalMediaFile,
  MediaDetails,
  openInFolder,
  openInstallSettings,
  pauseDownload,
  playMedia,
  PlayerPrefs,
  PreparedStream,
  prepareEmbeddedStream,
  ProviderKind,
  Release,
  retryDownload,
  savePlayerPrefs,
  saveSettings,
  saveUpdateSettings,
  saveWatchProgress,
  searchMedia,
  startDownload,
  SubtitleOption,
  toggleFavorite,
  UiDownloadItem,
  UiHistoryItem,
} from './api/moviebox'
import { MOCK_MEDIA } from './data/mockMedia'
import { PosterArt } from './components/PosterArt'
import { LiquidGlass } from './components/LiquidGlass'
import { AppUpdateCard } from './components/AppUpdate'
import { VideoPlayer } from './components/VideoPlayer'

type Page = 'home' | 'browse' | 'history' | 'live' | 'downloads' | 'settings'
type BrowseFilter = 'all' | 'movie' | 'series' | 'favorites' | 'live' | 'history'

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

function formatPlayerName(id: string): string {
  switch (id.toLowerCase()) {
    case 'builtin':
    case 'embedded':
      return 'Built-in player'
    case 'mpv':
      return 'MPV (external fallback)'
    default:
      return id.toUpperCase()
  }
}

// Defaults for the embedded player prefs (Batch 2). Persisted via the
// backend get_player_prefs / save_player_prefs commands when available.
const DEFAULT_PLAYER_PREFS: PlayerPrefs = {
  quality: 'Auto',
  captions_enabled: true,
  caption_theme: 'default',
  caption_size: 100,
  brightness: 100,
  volume: 80,
  speed: 1,
  auto_next: true,
}

export default function App() {
  const inTauri = isTauriRuntime()
  const isAndroid = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)

  const [page, setPage] = useState<Page>('home')
  const [browseFilter, setBrowseFilter] = useState<BrowseFilter>('all')
  const [provider, setProvider] = useState<ProviderKind>('moviebox')

  // Catalog & Search
  const [browseItems, setBrowseItems] = useState<CatalogItem[]>([])
  const [browseLoading, setBrowseLoading] = useState(false)
  const [homeQuery, setHomeQuery] = useState('')
  const [homeResults, setHomeResults] = useState<CatalogItem[]>([])
  const [homeSearching, setHomeSearching] = useState(false)
  const [homeIndex, setHomeIndex] = useState(0)
  const homeListRef = useRef<HTMLDivElement>(null)

  // Cmd+K Palette
  const [cmdOpen, setCmdOpen] = useState(false)
  const [cmdQuery, setCmdQuery] = useState('')
  const [cmdResults, setCmdResults] = useState<CatalogItem[]>([])
  const [cmdSearching, setCmdSearching] = useState(false)
  const [cmdIndex, setCmdIndex] = useState(0)

  // Detail & Streams
  const [selectedCatalog, setSelectedCatalog] = useState<CatalogItem | null>(null)
  const [details, setDetails] = useState<MediaDetails | null>(null)
  const [detailsLoading, setDetailsLoading] = useState(false)
  const [selectedSeason, setSelectedSeason] = useState(1)
  const [selectedEpisode, setSelectedEpisode] = useState(1)
  const [releases, setReleases] = useState<Release[]>([])
  const [subtitles, setSubtitles] = useState<SubtitleOption[]>([])
  const [streamsLoading, setStreamsLoading] = useState(false)
  const [selectedRelease, setSelectedRelease] = useState<Release | null>(null)
  const [selectedSubtitle, setSelectedSubtitle] = useState<SubtitleOption | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [launchingPlayer, setLaunchingPlayer] = useState(false)

  // User data & Settings
  const [historyItems, setHistoryItems] = useState<UiHistoryItem[]>([])
  const [favorites, setFavorites] = useState<FavoriteItem[]>([])
  const [liveChannels, setLiveChannels] = useState<LiveChannelItem[]>([])
  const [m3uInput, setM3uInput] = useState('')
  const [addingM3u, setAddingM3u] = useState(false)
  const [downloads, setDownloads] = useState<UiDownloadItem[]>([])
  const [localLibrary, setLocalLibrary] = useState<LocalMediaFile[]>([])
  const [libFilter, setLibFilter] = useState<'all' | 'Movie' | 'Series'>('all')
  const [player, setPlayer] = useState(isAndroid ? 'builtin' : 'embedded')
  const [detectedPlayers, setDetectedPlayers] = useState<string[]>(
    isAndroid ? ['builtin'] : ['embedded', 'mpv']
  )
  const [downloadDir, setDownloadDir] = useState('~/Downloads/MovieBox-TUI')
  const [toast, setToast] = useState<string | null>(null)

  // Embedded desktop player (Batch 2) + Android next-episode bridge.
  const [embeddedStream, setEmbeddedStream] = useState<PreparedStream | null>(null)
  const [embeddedOpen, setEmbeddedOpen] = useState(false)
  const [embeddedResumeSeconds, setEmbeddedResumeSeconds] = useState<number | undefined>(undefined)
  const [playerPrefs, setPlayerPrefs] = useState<PlayerPrefs>(DEFAULT_PLAYER_PREFS)
  const [androidPlaying, setAndroidPlaying] = useState(false)
  // Episode the Android player is currently playing, for progress saves.
  const androidTrackRef = useRef<{
    provider: string
    subjectId: string
    season: number
    episode: number
    duration: number
  } | null>(null)
  const androidLastSavedRef = useRef(0)
  // Current position inside the embedded player, for quality-switch re-prepare.
  const embeddedTimeRef = useRef(0)
  // Latest handlePlayNextEpisode for the Android polling effect (assigned
  // below the function definition to avoid a use-before-declaration).
  const handlePlayNextEpisodeRef = useRef<(() => Promise<void>) | null>(null)

  // In-app updates (Android first; see src/components/AppUpdate.tsx).
  // Preview mode (no Tauri runtime) never checks — it just toasts.
  const [autoUpdate, setAutoUpdate] = useState(true)
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null)
  const [updateChecking, setUpdateChecking] = useState(false)
  const [updateDownloading, setUpdateDownloading] = useState(false)
  const [updateProgress, setUpdateProgress] = useState(0)
  const [downloadedApkPath, setDownloadedApkPath] = useState<string | null>(null)
  const [updateInstalling, setUpdateInstalling] = useState(false)
  const [needsInstallPermission, setNeedsInstallPermission] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<string | null>(null)
  const [updateLastChecked, setUpdateLastChecked] = useState(0)
  const updateAutoCheckedRef = useRef(false)

  const showToast = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(null), 3000)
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

  const handleRemoveHistory = (item: UiHistoryItem) => {
    const key = (h: UiHistoryItem) =>
      h.provider === item.provider &&
      h.subject_id === item.subject_id &&
      h.season === item.season &&
      h.episode === item.episode
    setHistoryItems((prev) => prev.filter((h) => !key(h)))
    if (!inTauri) return
    removeHistoryItem(item.provider, item.subject_id, item.season, item.episode).catch(() => {
      getHistory().then(setHistoryItems).catch(() => {})
      showToast('Could not remove that history entry')
    })
  }

  const handleClearHistory = () => {
    if (historyItems.length === 0) return
    if (!window.confirm('Clear all watch history?')) return
    setHistoryItems([])
    if (!inTauri) return
    clearHistory().catch(() => {
      getHistory().then(setHistoryItems).catch(() => {})
      showToast('Could not clear history')
    })
  }

  // Initial load of settings, favorites, history
  useEffect(() => {
    if (!inTauri) {
      setBrowseItems(mockToCatalog())
      return
    }
    getSettings()
      .then((s) => {
        // Only the built-in player (and MPV as the desktop fallback) exist
        // now — normalize any legacy stored value (mx/vlc/iina/chooser).
        const allowed = isAndroid ? ['builtin'] : ['embedded', 'mpv']
        setPlayer(
          allowed.includes(s.default_player)
            ? s.default_player
            : isAndroid
              ? 'builtin'
              : 'embedded',
        )
        const filtered = (s.detected_players ?? []).filter((p) => allowed.includes(p))
        setDetectedPlayers(filtered.length > 0 ? filtered : allowed)
        setDownloadDir(s.download_dir)
        if (s.active_provider) setProvider(s.active_provider as ProviderKind)
        setAutoUpdate(s.auto_update ?? true)
        setUpdateLastChecked(s.last_update_check ?? 0)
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

  // Android built-in player bridge: while the external player is running,
  // poll the backend every 2s. next_requested starts the next episode,
  // ended stops polling, and position updates save watch progress (at most
  // once per 10s of playback). Polling stops when the detail view closes.
  useEffect(() => {
    if (!androidPlaying || !selectedCatalog) return
    const timer = setInterval(() => {
      getPlayerState()
        .then((st) => {
          if (st.next_requested) {
            setAndroidPlaying(false)
            handlePlayNextEpisodeRef.current?.()
          } else if (st.ended) {
            setAndroidPlaying(false)
          } else if (st.position_seconds > 0) {
            const track = androidTrackRef.current
            if (!track) return
            if (st.position_seconds - androidLastSavedRef.current >= 10) {
              androidLastSavedRef.current = st.position_seconds
              saveWatchProgress(
                track.provider,
                track.subjectId,
                track.season,
                track.episode,
                st.position_seconds,
                track.duration,
              ).catch(() => {})
            }
          }
        })
        .catch(() => {})
    }, 2000)
    return () => clearInterval(timer)
  }, [androidPlaying, selectedCatalog])

  // Never leave the Android bridge running after the detail view closes.
  useEffect(() => {
    if (!selectedCatalog) setAndroidPlaying(false)
  }, [selectedCatalog])

  // Auto-check for app updates once on open (Android only, auto-update on).
  // Throttled to once every 6h by the backend unless forced from Settings.
  useEffect(() => {
    if (!inTauri || !isAndroid || !autoUpdate || updateAutoCheckedRef.current) return
    updateAutoCheckedRef.current = true
    checkAppUpdate(false)
      .then((info) => {
        setUpdateInfo(info)
        setUpdateLastChecked(info.checked_at)
      })
      .catch(() => {})
  }, [inTauri, isAndroid, autoUpdate])

  // Load Browse catalog when opening Browse or switching provider
  useEffect(() => {
    if (page !== 'browse') return
    if (!inTauri) {
      setBrowseItems(mockToCatalog())
      return
    }
    if (provider !== 'moviebox') return
    let cancelled = false
    setBrowseLoading(true)
    getHomepageCatalog('2', 1)
      .then((items) => {
        if (!cancelled) setBrowseItems(items)
      })
      .catch((e) => showToast(String(e)))
      .finally(() => {
        if (!cancelled) setBrowseLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [page, provider, inTauri])

  // Load page-specific live data
  useEffect(() => {
    if (!inTauri) return
    if (page === 'history' || page === 'settings') {
      getHistory()
        .then(setHistoryItems)
        .catch(() => {})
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

  // Debounced Home search
  useEffect(() => {
    const q = homeQuery.trim()
    if (!q) {
      setHomeResults([])
      setHomeSearching(false)
      return
    }
    if (!inTauri) {
      setHomeResults(
        mockToCatalog().filter((m) => m.title.toLowerCase().includes(q.toLowerCase())),
      )
      return
    }
    setHomeSearching(true)
    const timer = setTimeout(() => {
      searchMedia(q, provider)
        .then(setHomeResults)
        .catch((e) => showToast(String(e)))
        .finally(() => setHomeSearching(false))
    }, 280)
    return () => clearTimeout(timer)
  }, [homeQuery, provider, inTauri])

  useEffect(() => {
    setHomeIndex(0)
  }, [homeQuery, homeResults])

  useEffect(() => {
    const el = homeListRef.current?.children[homeIndex] as HTMLElement | undefined
    el?.scrollIntoView({ block: 'nearest' })
  }, [homeIndex])

  // Debounced Cmd+K search
  useEffect(() => {
    if (!cmdOpen) return
    const q = cmdQuery.trim()
    if (!q) {
      setCmdResults(browseItems.slice(0, 10))
      return
    }
    if (!inTauri) {
      setCmdResults(
        mockToCatalog().filter((m) => m.title.toLowerCase().includes(q.toLowerCase())),
      )
      return
    }
    setCmdSearching(true)
    const timer = setTimeout(() => {
      searchMedia(q, provider)
        .then(setCmdResults)
        .catch(() => {})
        .finally(() => setCmdSearching(false))
    }, 260)
    return () => clearTimeout(timer)
  }, [cmdQuery, cmdOpen, provider, browseItems, inTauri])

  useEffect(() => {
    setCmdIndex(0)
  }, [cmdQuery, cmdOpen])

  const loadStreams = async (
    prov: string,
    id: string,
    season: number,
    episode: number,
    siblings: string[],
  ) => {
    if (!inTauri) return
    setStreamsLoading(true)
    setReleases([])
    setSubtitles([])
    setSelectedRelease(null)
    setSelectedSubtitle(null)
    try {
      const res = await getEpisodeStreams(prov, id, season, episode, siblings)
      setReleases(res.releases)
      setSubtitles(res.subtitles)
      setSelectedRelease(res.releases[0] ?? null)
      setSelectedSubtitle(res.subtitles[0] ?? null)
    } catch (e) {
      showToast(String(e))
    } finally {
      setStreamsLoading(false)
    }
  }

  const openDetail = async (item: CatalogItem, initialSeason?: number, initialEpisode?: number) => {
    setSelectedCatalog(item)
    setDetails(null)
    setReleases([])
    setSubtitles([])
    setSelectedRelease(null)
    setSelectedSubtitle(null)
    setDrawerOpen(false)
    setCmdOpen(false)

    if (!inTauri) {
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
      setDetails(d)
      const isSeries = d.media_type === 'series' || d.seasons.length > 0
      const se = isSeries ? initialSeason ?? d.seasons[0]?.number ?? 1 : 0
      const ep = isSeries
        ? initialEpisode ?? d.seasons.find((s) => s.number === se)?.episodes[0]?.number ?? 1
        : 0
      setSelectedSeason(se)
      setSelectedEpisode(ep)
      const siblings = d.dubs.map((x) => x.subject_id)
      loadStreams(d.id.provider, d.id.value, se, ep, siblings)
    } catch (e) {
      showToast(String(e))
    } finally {
      setDetailsLoading(false)
    }
  }

  const handleEpisodeSelect = (se: number, ep: number) => {
    if (!details) return
    setSelectedSeason(se)
    setSelectedEpisode(ep)
    const siblings = details.dubs.map((x) => x.subject_id)
    loadStreams(details.id.provider, details.id.value, se, ep, siblings)
  }

  // Next episode in the flat season/episode list (reused by handlePlayNextEpisode).
  const getNextEpisode = (se?: number, ep?: number) => {
    const curSe = se ?? selectedSeason
    const curEp = ep ?? selectedEpisode
    const flat: { se: number; ep: number }[] = []
    for (const s of activeSeasons) {
      for (const e of s.episodes) flat.push({ se: s.number, ep: e.number })
    }
    const idx = flat.findIndex((x) => x.se === curSe && x.ep === curEp)
    return idx >= 0 && idx < flat.length - 1 ? flat[idx + 1] : null
  }

  const formatNextLabel = () => {
    const n = getNextEpisode()
    return n ? `S${String(n.se).padStart(2, '0')}E${String(n.ep).padStart(2, '0')}` : ''
  }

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

  const handlePlay = async (releaseOverride?: Release | null) => {
    let rel = releaseOverride ?? selectedRelease
    if (!details && !selectedCatalog) return
    const item = details
    const title = item?.title ?? selectedCatalog?.title ?? 'Media'
    const prov = item?.id.provider ?? selectedCatalog?.id.provider ?? 'moviebox'
    const id = item?.id.value ?? selectedCatalog?.id.value ?? ''
    if (!inTauri) {
      showToast(`Preview mode: launch via Tauri to play ${title} in ${player}`)
      return
    }

    setLaunchingPlayer(true)
    try {
      let activeSub = selectedSubtitle
      if (!rel) {
        const siblings = item?.dubs.map((x) => x.subject_id) ?? []
        const res = await getEpisodeStreams(prov, id, selectedSeason, selectedEpisode, siblings)
        setReleases(res.releases)
        setSubtitles(res.subtitles)
        rel = res.releases[0] ?? null
        activeSub = res.subtitles[0] ?? null
        setSelectedRelease(rel)
        setSelectedSubtitle(activeSub)
      }
      if (!rel) {
        showToast('No playable stream sources available')
        return
      }
      const isSeries = item?.media_type === 'series' || (item?.seasons?.length ?? 0) > 0
      const next = isSeries ? getNextEpisode() : null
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
        release: rel,
        direct_url: null,
        subtitle_url: activeSub?.url ?? null,
        resume_seconds: resumeSeconds ?? null,
        next_season: next?.se ?? null,
        next_episode: next?.ep ?? null,
        auto_next: playerPrefs.auto_next,
        caption_theme: playerPrefs.caption_theme,
        brightness: playerPrefs.brightness,
        volume: playerPrefs.volume,
        quality: playerPrefs.quality,
      }

      // Desktop embedded player: prepare in-app instead of launching externally.
      if (!isAndroid && player === 'embedded' && inTauri) {
        try {
          const prepared = await prepareEmbeddedStream(req)
          setEmbeddedStream(prepared)
          setEmbeddedResumeSeconds(resumeSeconds)
          embeddedTimeRef.current = 0
          setEmbeddedOpen(true)
          return
        } catch (e) {
          showToast(`${String(e)} — falling back to MPV`)
        }
      }

      const msg = await playMedia({
        ...req,
        player: !isAndroid && player === 'embedded' ? 'mpv' : player,
      })
      showToast(msg)
      if (isAndroid && player === 'builtin') {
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
        }
        androidLastSavedRef.current = 0
        setAndroidPlaying(true)
      }
    } catch (e) {
      showToast(String(e))
    } finally {
      setLaunchingPlayer(false)
    }
  }

  const handlePlayNextEpisode = async () => {
    if (!details || activeSeasons.length === 0) return
    const next = getNextEpisode()
    if (!next) return

    setSelectedSeason(next.se)
    setSelectedEpisode(next.ep)
    setLaunchingPlayer(true)
    try {
      const siblings = details.dubs.map((x) => x.subject_id)
      const res = await getEpisodeStreams(details.id.provider, details.id.value, next.se, next.ep, siblings)
      setReleases(res.releases)
      setSubtitles(res.subtitles)
      const nextRel = res.releases[0] ?? null
      const nextSub = res.subtitles[0] ?? null
      setSelectedRelease(nextRel)
      setSelectedSubtitle(nextSub)
      if (!nextRel) {
        showToast(`No streams found for S${next.se}E${next.ep}`)
        return
      }
      const following = getNextEpisode(next.se, next.ep)
      const req = {
        player,
        provider: details.id.provider,
        subject_id: details.id.value,
        title: details.title,
        cover_url: details.poster_url,
        media_type: details.media_type,
        year: details.year,
        season: next.se,
        episode: next.ep,
        release: nextRel,
        direct_url: null,
        subtitle_url: nextSub?.url ?? null,
        resume_seconds: null,
        next_season: following?.se ?? null,
        next_episode: following?.ep ?? null,
        auto_next: playerPrefs.auto_next,
        caption_theme: playerPrefs.caption_theme,
        brightness: playerPrefs.brightness,
        volume: playerPrefs.volume,
        quality: playerPrefs.quality,
      }
      // Desktop: stay inside the embedded player for the next episode.
      if (!isAndroid && player === 'embedded' && inTauri) {
        try {
          const prepared = await prepareEmbeddedStream(req)
          setEmbeddedStream(prepared)
          setEmbeddedResumeSeconds(undefined)
          embeddedTimeRef.current = 0
          setEmbeddedOpen(true)
          return
        } catch (e) {
          showToast(`${String(e)} — falling back to MPV`)
        }
      }
      const msg = await playMedia({
        ...req,
        player: !isAndroid && player === 'embedded' ? 'mpv' : player,
      })
      showToast(msg)
      if (isAndroid && player === 'builtin') {
        androidTrackRef.current = {
          provider: details.id.provider,
          subjectId: details.id.value,
          season: next.se,
          episode: next.ep,
          duration: 0,
        }
        androidLastSavedRef.current = 0
        setAndroidPlaying(true)
      }
    } catch (e) {
      showToast(String(e))
    } finally {
      setLaunchingPlayer(false)
    }
  }

  useEffect(() => {
    handlePlayNextEpisodeRef.current = handlePlayNextEpisode
  })

  // Embedded player: persist prefs changes and watch progress.
  const handlePlayerPrefsChange = (p: PlayerPrefs) => {
    setPlayerPrefs(p)
    savePlayerPrefs(p).catch(() => {})
  }

  const handleEmbeddedProgress = (pos: number, dur: number) => {
    if (!details) return
    embeddedTimeRef.current = pos
    saveWatchProgress(
      details.id.provider,
      details.id.value,
      selectedSeason,
      selectedEpisode,
      pos,
      dur,
    ).catch(() => {})
  }

  // Embedded player quality switch: re-prepare with the chosen release at
  // the video's current position (tracked via onProgress).
  const handleSelectReleaseForPlayer = async (r: Release) => {
    if (!details) return
    if (r.filename === selectedRelease?.filename) return
    setSelectedRelease(r)
    setLaunchingPlayer(true)
    try {
      const at = Math.floor(embeddedTimeRef.current)
      const prepared = await prepareEmbeddedStream({
        player,
        provider: details.id.provider,
        subject_id: details.id.value,
        title: details.title,
        cover_url: details.poster_url,
        media_type: details.media_type,
        year: details.year,
        season: selectedSeason,
        episode: selectedEpisode,
        release: r,
        direct_url: null,
        subtitle_url: selectedSubtitle?.url ?? null,
        resume_seconds: at > 0 ? at : null,
      })
      setEmbeddedStream(prepared)
      // Silent seek on stream change — the player only prompts on first open.
      setEmbeddedResumeSeconds(at > 0 ? at : undefined)
    } catch (e) {
      showToast(String(e))
    } finally {
      setLaunchingPlayer(false)
    }
  }

  const handleDownload = async () => {
    if (!inTauri) {
      showToast('Launch via Tauri to download media')
      return
    }
    if (!selectedRelease || !details) {
      showToast('Select a stream source first')
      return
    }
    try {
      const isSeries = details.media_type === 'series' || details.seasons.length > 0
      const item = await startDownload({
        provider: details.id.provider,
        title: details.title,
        is_series: isSeries,
        season: selectedSeason,
        episode: selectedEpisode,
        release: selectedRelease,
      })
      showToast(`Download started: ${item.title}`)
    } catch (e) {
      showToast(String(e))
    }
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

  const persistSettings = (nextPlayer: string, nextProvider: ProviderKind, nextDir: string) => {
    setPlayer(nextPlayer)
    setProvider(nextProvider)
    setDownloadDir(nextDir)
    if (inTauri) {
      saveSettings(nextPlayer, nextProvider, nextDir).catch((e) => showToast(String(e)))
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
      if (!info.update_available && !info.throttled) {
        setUpdateStatus('You are on the latest version.')
      }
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

  const handleDownloadUpdate = async () => {
    if (!inTauri) {
      showToast('Preview mode: updates download in the Tauri app')
      return
    }
    if (!updateInfo?.apk_url) return
    setUpdateDownloading(true)
    setUpdateProgress(0)
    setUpdateStatus(null)
    let unlisten: (() => void) | null = null
    try {
      unlisten = await listen<AppUpdateProgress>('app-update-progress', (event) => {
        const { downloaded, total } = event.payload
        setUpdateProgress(total > 0 ? downloaded / total : -1)
      })
      const dl = await downloadAppUpdate(updateInfo.apk_url, updateInfo.apk_size)
      setDownloadedApkPath(dl.path)
      setUpdateStatus(`Downloaded ${dl.filename} — tap Install update.`)
    } catch (e) {
      showToast(String(e))
    } finally {
      setUpdateDownloading(false)
      unlisten?.()
    }
  }

  const handleInstallUpdate = async () => {
    if (!inTauri) {
      showToast('Preview mode: install runs on Android')
      return
    }
    if (!downloadedApkPath) return
    setUpdateInstalling(true)
    try {
      const res = await installAppUpdate(downloadedApkPath)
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

  const handleOpenInstallSettings = async () => {
    if (!inTauri) return
    try {
      await openInstallSettings()
    } catch (e) {
      showToast(String(e))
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
        if (drawerOpen) setDrawerOpen(false)
        else if (selectedCatalog) setSelectedCatalog(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [cmdOpen, cmdResults, cmdIndex, drawerOpen, selectedCatalog])

  const filteredBrowseItems = useMemo(() => {
    if (browseFilter === 'favorites') {
      return favorites.map((f) => ({
        id: { provider: (f.provider as ProviderKind) || 'moviebox', value: f.subject_id },
        title: f.title,
        media_type: f.stype === 2 ? ('series' as const) : ('movie' as const),
        year: f.release_year || null,
        poster_url: f.cover_url,
        season_count: null,
      }))
    }
    return browseItems.filter((item) => {
      if (browseFilter === 'movie') return item.media_type === 'movie'
      if (browseFilter === 'series') return item.media_type === 'series'
      return true
    })
  }, [browseItems, browseFilter, favorites])

  const isFavorited = Boolean(
    selectedCatalog &&
      favorites.some((f) => f.subject_id === selectedCatalog.id.value),
  )

  const navigateTo = (target: Page) => {
    setSelectedCatalog(null)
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

  const viewKey = selectedCatalog ? `detail-${selectedCatalog.id.value}` : page
  const activeSeasons = details?.seasons ?? []
  const currentSeasonObj = activeSeasons.find((s) => s.number === selectedSeason) ?? activeSeasons[0]

  // Shared props for the update card (Home banner + Settings section).
  const updateCardProps = {
    currentVersion: updateInfo?.current_version ?? '0.2.1',
    info: updateInfo,
    autoUpdate,
    onToggleAutoUpdate: handleToggleAutoUpdate,
    lastChecked: updateLastChecked,
    checking: updateChecking,
    onCheckNow: handleCheckUpdate,
    downloading: updateDownloading,
    downloadProgress: updateProgress,
    downloadedPath: downloadedApkPath,
    installing: updateInstalling,
    onDownload: handleDownloadUpdate,
    onInstall: handleInstallUpdate,
    onOpenInstallSettings: handleOpenInstallSettings,
    needsInstallPermission,
    status: updateStatus,
  }

  return (
    <div className="h-screen w-screen flex flex-col linear-canvas text-[#F7F8F8] overflow-hidden select-none relative">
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
      <header className="fixed bottom-3 inset-x-3 sm:static sm:pt-5 sm:px-6 flex items-center justify-center shrink-0 z-30 pointer-events-none pb-[env(safe-area-inset-bottom)] sm:pb-0">
        <div className="pointer-events-auto flex items-center gap-2">
          <nav
            aria-label="Main navigation"
            className="liquid-glass-pill backdrop-blur-2xl bg-white/[0.08] border border-white/[0.16] shadow-[0_14px_40px_rgba(0,0,0,0.55)] rounded-full p-1.5 flex items-center gap-1 max-w-full overflow-x-auto"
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
      <main className="flex-1 overflow-y-auto px-4 sm:px-6 pt-[max(1rem,env(safe-area-inset-top))] sm:pt-0 pb-24 sm:pb-10 relative z-10">
        {/* Update banner: only when a newer release is available. */}
        {!selectedCatalog && updateInfo?.update_available && (
          <div className="max-w-2xl mx-auto pt-4">
            <AppUpdateCard {...updateCardProps} compact />
          </div>
        )}
        <AnimatePresence mode="wait">
          {selectedCatalog ? (
            /* Detail View */
            <motion.div key={viewKey} {...PAGE_TRANSITION} className="max-w-4xl mx-auto pt-8">
              <button
                onClick={() => setSelectedCatalog(null)}
                className="text-xs text-[#8A8F98] hover:text-white mb-6 inline-flex items-center gap-1.5 transition-colors"
              >
                ← Back
              </button>

              <LiquidGlass radius={34} bezelWidth={22} className="p-5 sm:p-8" refract>
                <div className="flex flex-col md:flex-row gap-6 sm:gap-8 items-center md:items-start">
                  <motion.div
                    initial={{ opacity: 0, scale: 0.94 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={SPRING_SOFT}
                    className="w-36 sm:w-44 aspect-[2/3] rounded-[20px] poster-specular-frame shrink-0 overflow-hidden shadow-2xl"
                  >
                    <PosterArt
                      title={details?.title ?? selectedCatalog.title}
                      year={details?.year ?? selectedCatalog.year}
                      posterUrl={details?.poster_url ?? selectedCatalog.poster_url}
                      showOverlayText={false}
                    />
                  </motion.div>

                  <div className="flex-1 min-w-0">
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

                    <h1 className="text-3xl font-semibold tracking-tight text-white">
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
                      <div className="flex items-center gap-2 text-xs text-[#8A8F98] mt-5">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Loading metadata & streams...</span>
                      </div>
                    ) : (
                      <p className="text-sm text-zinc-300 leading-relaxed mt-4 max-w-2xl">
                        {details?.description ?? 'No synopsis available for this title.'}
                      </p>
                    )}

                    {/* Season & Episode Picker for Series */}
                    {activeSeasons.length > 0 && (
                      <div className="mt-5 space-y-2.5">
                        <div className="flex flex-wrap gap-1.5">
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
                          <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto pr-1">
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

                    <div className="flex flex-wrap items-center gap-2.5 mt-7">
                      <motion.button
                        whileHover={{ scale: 1.02 }}
                        whileTap={{ scale: 0.97 }}
                        transition={SPRING_SNAPPY}
                        onClick={() => handlePlay()}
                        disabled={launchingPlayer}
                        className="h-9 px-5 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 disabled:opacity-60 text-xs font-medium inline-flex items-center gap-2 transition-colors shadow-lg"
                      >
                        {launchingPlayer || streamsLoading ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Play className="w-3.5 h-3.5 fill-current" />
                        )}
                        {launchingPlayer
                          ? player === 'chooser'
                            ? 'Opening picker...'
                            : `Launching ${formatPlayerName(player)}...`
                          : streamsLoading
                            ? 'Loading streams...'
                            : player === 'chooser'
                              ? 'Play (Ask)'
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

                      <motion.button
                        whileHover={{ scale: 1.02 }}
                        whileTap={{ scale: 0.97 }}
                        transition={SPRING_SNAPPY}
                        onClick={() => setDrawerOpen(true)}
                        className="h-9 px-4 rounded-full liquid-glass-pill text-xs text-zinc-100 inline-flex items-center gap-2"
                      >
                        <span>
                          {selectedRelease?.quality ?? 'Sources'}
                          {selectedSubtitle ? ` · ${selectedSubtitle.name}` : ''}
                        </span>
                      </motion.button>

                      <motion.button
                        whileHover={{ scale: 1.02 }}
                        whileTap={{ scale: 0.97 }}
                        transition={SPRING_SNAPPY}
                        onClick={handleDownload}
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
                  </div>
                </div>
              </LiquidGlass>

              {/* Watch History embedded inside Settings for clean mobile access */}
              <div className="pt-3 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-medium tracking-tight text-white">Watch History</h3>
                  <span className="font-mono text-[11px] text-[#8A8F98]">
                    {historyItems.length} entries
                  </span>
                </div>
                <LiquidGlass radius={26} bezelWidth={18} refract>
                  <div className="divide-y divide-white/[0.06] max-h-[45vh] overflow-y-auto">
                    {historyItems.map((item) => (
                      <div
                        key={`settings-hist-${item.subject_id}-${item.season}-${item.episode}`}
                        onClick={() =>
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
                        }
                        className="p-4 flex items-center justify-between hover:bg-white/[0.04] cursor-pointer transition-colors"
                      >
                        <div className="min-w-0 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-white truncate">
                              {item.title}
                            </span>
                            {item.stype === 2 && item.season > 0 && (
                              <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98] shrink-0">
                                S{String(item.season).padStart(2, '0')}E
                                {String(item.episode).padStart(2, '0')}
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] text-[#8A8F98] mt-1">
                            {item.formatted_progress}
                          </p>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span className="text-xs text-[#8A8F98] font-mono">Open →</span>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              handleRemoveHistory(item)
                            }}
                            title="Remove from history"
                            aria-label={`Remove ${item.title} from history`}
                            className="w-7 h-7 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-rose-400 flex items-center justify-center transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                    {historyItems.length === 0 && (
                      <p className="text-xs text-[#8A8F98] text-center py-6">
                        No watch history recorded yet.
                      </p>
                    )}
                  </div>
                </LiquidGlass>
              </div>
            </motion.div>
          ) : page === 'home' ? (
            /* First Screen: Full Blank Canvas + Big MovieBox Logo + Centered Glass Search Bar */
            <motion.div
              key="home"
              {...PAGE_TRANSITION}
              className="h-full flex flex-col items-center justify-center max-w-2xl mx-auto -mt-8"
            >
              <motion.div
                initial={{ opacity: 0, y: 12, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={SPRING_SOFT}
                className="text-center mb-9"
              >
                <h1 className="text-6xl sm:text-7xl font-semibold tracking-[-0.045em] bg-gradient-to-b from-white via-white to-zinc-500 bg-clip-text text-transparent pb-1">
                  MovieBox
                </h1>
              </motion.div>

              <motion.div
                initial={{ opacity: 0, y: 14, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ ...SPRING_SOFT, delay: 0.05 }}
                className="w-full relative"
              >
                <LiquidGlass radius={22} bezelWidth={14} refractionScale={16} refract>
                  <div className="px-4 h-14 flex items-center gap-3">
                    {homeSearching ? (
                      <Loader2 className="w-4 h-4 text-[#8A8F98] animate-spin shrink-0" />
                    ) : (
                      <Search className="w-4 h-4 text-[#8A8F98] shrink-0" />
                    )}
                    <input
                      autoFocus
                      value={homeQuery}
                      onChange={(e) => setHomeQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowDown') {
                          e.preventDefault()
                          setHomeIndex((i) => Math.min(i + 1, Math.max(0, homeResults.length - 1)))
                        } else if (e.key === 'ArrowUp') {
                          e.preventDefault()
                          setHomeIndex((i) => Math.max(i - 1, 0))
                        } else if (e.key === 'Enter' && homeResults[homeIndex]) {
                          e.preventDefault()
                          openDetail(homeResults[homeIndex])
                        } else if (e.key === 'Escape' && homeQuery) {
                          e.preventDefault()
                          setHomeQuery('')
                        }
                      }}
                      placeholder={`Search ${PROVIDERS.find((p) => p.id === provider)?.label ?? 'MovieBox'}...`}
                      className="flex-1 bg-transparent text-sm text-white placeholder:text-[#8A8F98] focus:outline-none"
                    />
                    {homeQuery ? (
                      <button
                        onClick={() => setHomeQuery('')}
                        className="text-[#8A8F98] hover:text-white transition-colors"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    ) : !isAndroid ? (
                      <kbd className="font-mono text-[10px] px-2 py-1 rounded-[8px] bg-white/[0.06] text-[#8A8F98] border border-white/[0.08]">
                        ⌘K
                      </kbd>
                    ) : null}
                  </div>
                </LiquidGlass>

                <AnimatePresence>
                  {homeQuery.trim() && (
                    <motion.div
                      initial={{ opacity: 0, y: -6, scale: 0.985 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: -6, scale: 0.985 }}
                      transition={SPRING_SNAPPY}
                      className="absolute left-0 right-0 mt-2.5 z-40"
                    >
                      <LiquidGlass
                        radius={22}
                        bezelWidth={16}
                        className="p-2 bg-[#0B0C0F]/90"
                        refract
                      >
                        <div ref={homeListRef} className="space-y-1 max-h-72 overflow-y-auto">
                          {homeResults.map((item, idx) => (
                            <button
                              key={`${item.id.provider}-${item.id.value}`}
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
                          {!homeSearching && homeResults.length === 0 && (
                            <p className="text-xs text-[#8A8F98] text-center py-5">
                              No results for “{homeQuery}”
                            </p>
                          )}
                        </div>
                        {homeResults.length > 0 && (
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
                {!homeQuery.trim() && (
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
              className="max-w-6xl mx-auto pt-8 space-y-6"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <h2 className="text-lg font-medium tracking-tight text-white">Browse</h2>
                  {browseLoading && <Loader2 className="w-4 h-4 text-[#8A8F98] animate-spin" />}
                </div>

                <div className="liquid-glass-pill rounded-full p-1 flex items-center gap-1 max-w-full overflow-x-auto">
                  {(
                    [
                      { id: 'all', label: 'All' },
                      { id: 'movie', label: 'Movies' },
                      { id: 'series', label: 'Series' },
                      { id: 'favorites', label: 'Favorites' },
                      { id: 'live', label: 'Live TV' },
                      { id: 'history', label: 'History' },
                    ] as const
                  ).map((tab) => {
                    const active = browseFilter === tab.id
                    return (
                      <button
                        key={tab.id}
                        onClick={() => setBrowseFilter(tab.id)}
                        className={`relative px-3 sm:px-3.5 py-1 rounded-full text-xs transition-colors z-10 shrink-0 ${
                          active ? 'text-white' : 'text-[#8A8F98] hover:text-white'
                        }`}
                      >
                        {active && (
                          <motion.span
                            layoutId="browse-filter-pill"
                            transition={SPRING_SNAPPY}
                            className="absolute inset-0 rounded-full liquid-active-indicator -z-10"
                          />
                        )}
                        {tab.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              {browseFilter === 'history' ? (
                <LiquidGlass radius={26} bezelWidth={18} refract>
                  <div className="divide-y divide-white/[0.06] max-h-[60vh] overflow-y-auto">
                    {historyItems.map((item) => (
                      <div
                        key={`browse-hist-${item.subject_id}-${item.season}-${item.episode}`}
                        onClick={() =>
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
                        }
                        className="p-4 flex items-center justify-between hover:bg-white/[0.04] cursor-pointer transition-colors"
                      >
                        <div className="min-w-0 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-white truncate">
                              {item.title}
                            </span>
                            {item.stype === 2 && item.season > 0 && (
                              <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98] shrink-0">
                                S{String(item.season).padStart(2, '0')}E
                                {String(item.episode).padStart(2, '0')}
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] text-[#8A8F98] mt-1">
                            {item.formatted_progress}
                          </p>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span className="text-xs text-[#8A8F98] font-mono">Open →</span>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              handleRemoveHistory(item)
                            }}
                            title="Remove from history"
                            aria-label={`Remove ${item.title} from history`}
                            className="w-7 h-7 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-rose-400 flex items-center justify-center transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                    {historyItems.length === 0 && (
                      <p className="text-xs text-[#8A8F98] text-center py-8">
                        No watch history yet — anything you play shows up here.
                      </p>
                    )}
                  </div>
                </LiquidGlass>
              ) : browseFilter === 'live' ? (
                <div className="space-y-4">
                  <form onSubmit={handleAddM3u} className="flex gap-2">
                    <div className="flex-1">
                      <LiquidGlass radius={22} bezelWidth={14} refract>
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
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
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
              ) : (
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
                      <span className="font-mono text-[10px] uppercase px-2 py-0.5 rounded-full bg-black/50 backdrop-blur-md text-zinc-200 border border-white/[0.1]">
                        {item.media_type}
                      </span>
                      {item.year && (
                        <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-black/50 backdrop-blur-md text-zinc-200 border border-white/[0.08]">
                          {item.year}
                        </span>
                      )}
                    </div>

                    <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 scale-75 group-hover:scale-100 transition-all duration-300 w-11 h-11 rounded-full bg-white text-[#08090A] flex items-center justify-center shadow-2xl">
                      <Play className="w-4 h-4 fill-current ml-0.5" />
                    </div>
                  </motion.button>
                ))}
              </div>
              )}
            </motion.div>
          ) : page === 'history' ? (
            /* History Page */
            <motion.div
              key="history"
              {...PAGE_TRANSITION}
              className="max-w-3xl mx-auto pt-8 space-y-5"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-medium tracking-tight text-white">Watch History</h2>
                <div className="flex items-center gap-3">
                  <span className="font-mono text-[11px] text-[#8A8F98]">
                    {historyItems.length} entries
                  </span>
                  {historyItems.length > 0 && (
                    <button
                      onClick={handleClearHistory}
                      className="text-[11px] font-medium text-rose-400 hover:text-rose-300 transition-colors"
                    >
                      Clear all
                    </button>
                  )}
                </div>
              </div>

              <LiquidGlass radius={26} bezelWidth={18} refract>
                <div className="divide-y divide-white/[0.06]">
                  {historyItems.map((item, idx) => (
                    <motion.div
                      key={`${item.subject_id}-${item.season}-${item.episode}`}
                      initial={{ opacity: 0, x: -8 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ ...SPRING_SOFT, delay: Math.min(idx, 10) * 0.04 }}
                      onClick={() =>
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
                      }
                      className="p-4 flex items-center justify-between hover:bg-white/[0.04] cursor-pointer transition-colors"
                    >
                      <div className="min-w-0 pr-4">
                        <div className="flex items-center gap-2.5">
                          <span className="text-sm font-medium text-white truncate">
                            {item.title}
                          </span>
                          {item.stype === 2 && item.season > 0 && (
                            <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98]">
                              S{String(item.season).padStart(2, '0')}E
                              {String(item.episode).padStart(2, '0')}
                            </span>
                          )}
                        </div>
                        <p className="font-mono text-[11px] text-[#8A8F98] mt-1">
                          {item.formatted_progress}
                        </p>
                      </div>

                      <div className="flex items-center gap-4 shrink-0">
                        <div className="w-28 h-1 rounded-full bg-white/[0.08] overflow-hidden">
                          <div
                            className="h-full bg-white rounded-full"
                            style={{ width: `${item.percent}%` }}
                          />
                        </div>
                        <span className="text-xs text-[#8A8F98] font-mono">Open →</span>
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            handleRemoveHistory(item)
                          }}
                          title="Remove from history"
                          aria-label={`Remove ${item.title} from history`}
                          className="w-7 h-7 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-rose-400 flex items-center justify-center transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </motion.div>
                  ))}
                  {historyItems.length === 0 && (
                    <p className="text-xs text-[#8A8F98] text-center py-8">
                      No watch history recorded yet.
                    </p>
                  )}
                </div>
              </LiquidGlass>

              {/* Watch History embedded inside Settings for clean mobile access */}
              <div className="pt-3 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-medium tracking-tight text-white">Watch History</h3>
                  <span className="font-mono text-[11px] text-[#8A8F98]">
                    {historyItems.length} entries
                  </span>
                </div>
                <LiquidGlass radius={26} bezelWidth={18} refract>
                  <div className="divide-y divide-white/[0.06] max-h-[45vh] overflow-y-auto">
                    {historyItems.map((item) => (
                      <div
                        key={`settings-hist-${item.subject_id}-${item.season}-${item.episode}`}
                        onClick={() =>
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
                        }
                        className="p-4 flex items-center justify-between hover:bg-white/[0.04] cursor-pointer transition-colors"
                      >
                        <div className="min-w-0 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-white truncate">
                              {item.title}
                            </span>
                            {item.stype === 2 && item.season > 0 && (
                              <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98] shrink-0">
                                S{String(item.season).padStart(2, '0')}E
                                {String(item.episode).padStart(2, '0')}
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] text-[#8A8F98] mt-1">
                            {item.formatted_progress}
                          </p>
                        </div>
<div className="flex items-center gap-3 shrink-0">
                          <span className="text-xs text-[#8A8F98] font-mono">Open →</span>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              handleRemoveHistory(item)
                            }}
                            title="Remove from history"
                            aria-label={`Remove ${item.title} from history`}
                            className="w-7 h-7 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-rose-400 flex items-center justify-center transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                    {historyItems.length === 0 && (
                      <p className="text-xs text-[#8A8F98] text-center py-6">
                        No watch history recorded yet.
                      </p>
                    )}
                  </div>
                </LiquidGlass>
              </div>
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
                  <LiquidGlass radius={22} bezelWidth={14} refract>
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
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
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

              {/* Watch History embedded inside Settings for clean mobile access */}
              <div className="pt-3 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-medium tracking-tight text-white">Watch History</h3>
                  <span className="font-mono text-[11px] text-[#8A8F98]">
                    {historyItems.length} entries
                  </span>
                </div>
                <LiquidGlass radius={26} bezelWidth={18} refract>
                  <div className="divide-y divide-white/[0.06] max-h-[45vh] overflow-y-auto">
                    {historyItems.map((item) => (
                      <div
                        key={`settings-hist-${item.subject_id}-${item.season}-${item.episode}`}
                        onClick={() =>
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
                        }
                        className="p-4 flex items-center justify-between hover:bg-white/[0.04] cursor-pointer transition-colors"
                      >
                        <div className="min-w-0 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-white truncate">
                              {item.title}
                            </span>
                            {item.stype === 2 && item.season > 0 && (
                              <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98] shrink-0">
                                S{String(item.season).padStart(2, '0')}E
                                {String(item.episode).padStart(2, '0')}
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] text-[#8A8F98] mt-1">
                            {item.formatted_progress}
                          </p>
                        </div>
<div className="flex items-center gap-3 shrink-0">
                          <span className="text-xs text-[#8A8F98] font-mono">Open →</span>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              handleRemoveHistory(item)
                            }}
                            title="Remove from history"
                            aria-label={`Remove ${item.title} from history`}
                            className="w-7 h-7 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-rose-400 flex items-center justify-center transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                    {historyItems.length === 0 && (
                      <p className="text-xs text-[#8A8F98] text-center py-6">
                        No watch history recorded yet.
                      </p>
                    )}
                  </div>
                </LiquidGlass>
              </div>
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
                                <span>{dl.percent.toFixed(0)}%</span>
                                <span className="truncate ml-2">{dl.status}</span>
                              </div>
                              <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                                <div
                                  className="h-full bg-white rounded-full transition-all duration-300"
                                  style={{ width: `${dl.percent}%` }}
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
                                onClick={() =>
                                  deleteDownload(dl.id, true)
                                    .then(() => {
                                      getDownloads().then(setDownloads)
                                      getDownloadedLibrary().then(setLocalLibrary)
                                    })
                                    .catch((e) => showToast(String(e)))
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
                    <p className="font-mono text-[11px] text-[#8A8F98] mt-0.5">{downloadDir}</p>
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
                                onClick={() =>
                                  deleteLocalFile(file.path)
                                    .then(() => {
                                      showToast(`Deleted ${file.title}`)
                                      getDownloadedLibrary().then(setLocalLibrary)
                                    })
                                    .catch((e) => showToast(String(e)))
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
                      No downloaded movies or series found in {downloadDir} yet.
                    </p>
                  </LiquidGlass>
                )}
              </section>
            </motion.div>
          ) : (
            /* Settings Page */
            <motion.div
              key="settings"
              {...PAGE_TRANSITION}
              className="max-w-2xl mx-auto pt-8 space-y-5"
            >
              <h2 className="text-lg font-medium tracking-tight text-white">Settings</h2>
              <LiquidGlass radius={26} bezelWidth={18} refract>
                <div className="divide-y divide-white/[0.06]">
                  <div className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <MonitorPlay className="w-4 h-4 text-[#8A8F98] shrink-0" />
                      <div>
                        <p className="text-xs font-medium text-white">Media Player</p>
                        <p className="text-[11px] text-[#8A8F98]">
                          Built-in player; MPV is the desktop fallback only
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1 bg-black/30 p-1 rounded-2xl sm:rounded-full border border-white/[0.08] self-start sm:self-auto max-w-full">
                      {(isAndroid
                        ? (['builtin'] as const)
                        : (['embedded', 'mpv'] as const)
                      ).map((p) => (
                        <button
                          key={p}
                          onClick={() => persistSettings(p, provider, downloadDir)}
                          className={`relative px-2.5 sm:px-3 py-1.5 sm:py-1 rounded-full text-[11px] sm:text-xs font-mono transition-colors z-10 ${
                            player === p ? 'text-white' : 'text-[#8A8F98] hover:text-white'
                          }`}
                        >
                          {player === p && (
                            <motion.span
                              layoutId="settings-player-pill"
                              transition={SPRING_SNAPPY}
                              className="absolute inset-0 rounded-full liquid-active-indicator -z-10"
                            />
                          )}
                          {formatPlayerName(p)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <p className="text-xs font-medium text-white">Active Provider</p>
                      <p className="text-[11px] text-[#8A8F98]">Default search & stream source</p>
                    </div>
                    <div className="flex flex-wrap gap-1 bg-black/30 p-1 rounded-full border border-white/[0.08] self-start sm:self-auto">
                      {PROVIDERS.map((prov) => (
                        <button
                          key={prov.id}
                          onClick={() => persistSettings(player, prov.id, downloadDir)}
                          className={`relative px-3 py-1 rounded-full text-xs transition-colors z-10 ${
                            provider === prov.id
                              ? 'text-white'
                              : 'text-[#8A8F98] hover:text-white'
                          }`}
                        >
                          {provider === prov.id && (
                            <motion.span
                              layoutId="settings-provider-pill"
                              transition={SPRING_SNAPPY}
                              className="absolute inset-0 rounded-full liquid-active-indicator -z-10"
                            />
                          )}
                          {prov.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="p-4 flex items-center justify-between">
                    <div className="flex items-center gap-3 min-w-0 pr-4">
                      <Folder className="w-4 h-4 text-[#8A8F98] shrink-0" />
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-white">Downloads Directory</p>
                        <p className="font-mono text-[11px] text-[#8A8F98] truncate">
                          {downloadDir}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              </LiquidGlass>

              {/* App updates (Android first) */}
              <AppUpdateCard {...updateCardProps} />

              {/* Watch History embedded inside Settings for clean mobile access */}
              <div className="pt-3 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-medium tracking-tight text-white">Watch History</h3>
                  <span className="font-mono text-[11px] text-[#8A8F98]">
                    {historyItems.length} entries
                  </span>
                </div>
                <LiquidGlass radius={26} bezelWidth={18} refract>
                  <div className="divide-y divide-white/[0.06] max-h-[45vh] overflow-y-auto">
                    {historyItems.map((item) => (
                      <div
                        key={`settings-hist-${item.subject_id}-${item.season}-${item.episode}`}
                        onClick={() =>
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
                        }
                        className="p-4 flex items-center justify-between hover:bg-white/[0.04] cursor-pointer transition-colors"
                      >
                        <div className="min-w-0 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-white truncate">
                              {item.title}
                            </span>
                            {item.stype === 2 && item.season > 0 && (
                              <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98] shrink-0">
                                S{String(item.season).padStart(2, '0')}E
                                {String(item.episode).padStart(2, '0')}
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] text-[#8A8F98] mt-1">
                            {item.formatted_progress}
                          </p>
                        </div>
<div className="flex items-center gap-3 shrink-0">
                          <span className="text-xs text-[#8A8F98] font-mono">Open →</span>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              handleRemoveHistory(item)
                            }}
                            title="Remove from history"
                            aria-label={`Remove ${item.title} from history`}
                            className="w-7 h-7 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-rose-400 flex items-center justify-center transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                    {historyItems.length === 0 && (
                      <p className="text-xs text-[#8A8F98] text-center py-6">
                        No watch history recorded yet.
                      </p>
                    )}
                  </div>
                </LiquidGlass>
              </div>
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
              className="fixed inset-x-3 bottom-20 top-auto max-h-[70vh] sm:inset-y-4 sm:right-4 sm:left-auto sm:w-80 sm:max-h-none z-40"
            >
              <LiquidGlass radius={30} bezelWidth={18} className="h-full p-5 flex flex-col" refract>
                <div className="flex flex-col h-full">
                  <div className="flex items-center justify-between pb-3 border-b border-white/[0.08]">
                    <span className="text-xs font-medium text-white">Sources & Subtitles</span>
                    <button
                      onClick={() => setDrawerOpen(false)}
                      className="text-[#8A8F98] hover:text-white transition-colors"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="flex-1 overflow-y-auto py-4 space-y-5">
                    <div>
                      <p className="font-mono text-[10px] uppercase tracking-wider text-[#8A8F98] mb-2">
                        Stream Quality ({releases.length})
                      </p>
                      <div className="space-y-1.5">
                        {releases.map((rel, idx) => {
                          const active = selectedRelease === rel
                          const label = rel.mirrors[0]?.label ?? rel.provider
                          return (
                            <button
                              key={`${rel.filename}-${idx}`}
                              onClick={() => setSelectedRelease(rel)}
                              className={`w-full text-left p-2.5 rounded-[14px] border transition-all flex items-center justify-between ${
                                active
                                  ? 'bg-white/[0.12] border-white/[0.24] text-white'
                                  : 'bg-white/[0.02] border-white/[0.06] text-zinc-300 hover:bg-white/[0.06]'
                              }`}
                            >
                              <div className="min-w-0 pr-2">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs font-semibold">
                                    {rel.quality ?? 'Auto'}
                                  </span>
                                  <span className="text-[11px] text-[#8A8F98] truncate">
                                    {label}
                                  </span>
                                </div>
                                <p className="font-mono text-[10px] text-[#8A8F98] mt-0.5 truncate">
                                  {rel.codec ?? 'Stream'} · {formatBytes(rel.size_bytes)}
                                </p>
                              </div>
                              {active && <Check className="w-3.5 h-3.5 text-white shrink-0" />}
                            </button>
                          )
                        })}
                        {!streamsLoading && releases.length === 0 && (
                          <p className="text-xs text-[#8A8F98]">No streams found.</p>
                        )}
                      </div>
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
                    </div>
                  </div>
                </div>
              </LiquidGlass>

              {/* Watch History embedded inside Settings for clean mobile access */}
              <div className="pt-3 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-medium tracking-tight text-white">Watch History</h3>
                  <span className="font-mono text-[11px] text-[#8A8F98]">
                    {historyItems.length} entries
                  </span>
                </div>
                <LiquidGlass radius={26} bezelWidth={18} refract>
                  <div className="divide-y divide-white/[0.06] max-h-[45vh] overflow-y-auto">
                    {historyItems.map((item) => (
                      <div
                        key={`settings-hist-${item.subject_id}-${item.season}-${item.episode}`}
                        onClick={() =>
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
                        }
                        className="p-4 flex items-center justify-between hover:bg-white/[0.04] cursor-pointer transition-colors"
                      >
                        <div className="min-w-0 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-white truncate">
                              {item.title}
                            </span>
                            {item.stype === 2 && item.season > 0 && (
                              <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98] shrink-0">
                                S{String(item.season).padStart(2, '0')}E
                                {String(item.episode).padStart(2, '0')}
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] text-[#8A8F98] mt-1">
                            {item.formatted_progress}
                          </p>
                        </div>
<div className="flex items-center gap-3 shrink-0">
                          <span className="text-xs text-[#8A8F98] font-mono">Open →</span>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              handleRemoveHistory(item)
                            }}
                            title="Remove from history"
                            aria-label={`Remove ${item.title} from history`}
                            className="w-7 h-7 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-rose-400 flex items-center justify-center transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                    {historyItems.length === 0 && (
                      <p className="text-xs text-[#8A8F98] text-center py-6">
                        No watch history recorded yet.
                      </p>
                    )}
                  </div>
                </LiquidGlass>
              </div>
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
              initial={{ opacity: 0, y: -14, scale: 0.96, filter: 'blur(8px)' }}
              animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
              exit={{ opacity: 0, y: -10, scale: 0.97, filter: 'blur(6px)' }}
              transition={SPRING_SNAPPY}
              className="w-full max-w-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <LiquidGlass radius={22} bezelWidth={14} refractionScale={16} refract>
                <div className="flex items-center gap-3 px-4 h-12 border-b border-white/[0.08]">
                  {cmdSearching ? (
                    <Loader2 className="w-4 h-4 text-[#8A8F98] animate-spin" />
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

              {/* Watch History embedded inside Settings for clean mobile access */}
              <div className="pt-3 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-medium tracking-tight text-white">Watch History</h3>
                  <span className="font-mono text-[11px] text-[#8A8F98]">
                    {historyItems.length} entries
                  </span>
                </div>
                <LiquidGlass radius={26} bezelWidth={18} refract>
                  <div className="divide-y divide-white/[0.06] max-h-[45vh] overflow-y-auto">
                    {historyItems.map((item) => (
                      <div
                        key={`settings-hist-${item.subject_id}-${item.season}-${item.episode}`}
                        onClick={() =>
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
                        }
                        className="p-4 flex items-center justify-between hover:bg-white/[0.04] cursor-pointer transition-colors"
                      >
                        <div className="min-w-0 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-white truncate">
                              {item.title}
                            </span>
                            {item.stype === 2 && item.season > 0 && (
                              <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98] shrink-0">
                                S{String(item.season).padStart(2, '0')}E
                                {String(item.episode).padStart(2, '0')}
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] text-[#8A8F98] mt-1">
                            {item.formatted_progress}
                          </p>
                        </div>
<div className="flex items-center gap-3 shrink-0">
                          <span className="text-xs text-[#8A8F98] font-mono">Open →</span>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              handleRemoveHistory(item)
                            }}
                            title="Remove from history"
                            aria-label={`Remove ${item.title} from history`}
                            className="w-7 h-7 rounded-full liquid-glass-pill text-[#8A8F98] hover:text-rose-400 flex items-center justify-center transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                    {historyItems.length === 0 && (
                      <p className="text-xs text-[#8A8F98] text-center py-6">
                        No watch history recorded yet.
                      </p>
                    )}
                  </div>
                </LiquidGlass>
              </div>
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

      {/* Embedded desktop player */}
      {embeddedOpen && embeddedStream && (
        <VideoPlayer
          stream={embeddedStream}
          title={details?.title ?? selectedCatalog?.title ?? 'Media'}
          isSeries={details?.media_type === 'series' || (details?.seasons?.length ?? 0) > 0}
          hasNext={getNextEpisode() !== null}
          nextLabel={formatNextLabel()}
          releases={releases}
          selectedRelease={selectedRelease}
          onSelectRelease={handleSelectReleaseForPlayer}
          onNextEpisode={handlePlayNextEpisode}
          onClose={() => setEmbeddedOpen(false)}
          onProgress={handleEmbeddedProgress}
          prefs={playerPrefs}
          onPrefsChange={handlePlayerPrefsChange}
          resumeSeconds={embeddedResumeSeconds}
        />
      )}
    </div>
  )
}

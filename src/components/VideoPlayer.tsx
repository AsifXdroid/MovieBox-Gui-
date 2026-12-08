import { useEffect, useRef, useState } from 'react'
import {
  Captions,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Settings,
  SkipForward,
  Sun,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import type Hls from 'hls.js'
import type { PlayerPrefs, PreparedStream, Release } from '../api/moviebox'
import { CaptionOverlay, parseVtt, type VttCue, type CaptionTheme } from './CaptionOverlay'

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2]
const AUTO_NEXT_COUNTDOWN_SECONDS = 10
const PROGRESS_REPORT_INTERVAL_SECONDS = 10

function formatTime(total: number): string {
  if (!Number.isFinite(total) || total < 0) return '0:00'
  const s = Math.floor(total)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`
}

interface VideoPlayerProps {
  stream: PreparedStream
  title: string
  isSeries: boolean
  hasNext: boolean
  nextLabel: string
  releases: Release[]
  selectedRelease: Release | null
  onSelectRelease: (r: Release) => void
  onNextEpisode: () => void
  onClose: () => void
  onProgress: (positionSeconds: number, durationSeconds: number) => void
  prefs: PlayerPrefs
  onPrefsChange: (p: PlayerPrefs) => void
  resumeSeconds?: number
}

/**
 * Desktop embedded player: fullscreen fixed overlay with an HTML <video>.
 * HLS (.m3u8) goes through hls.js (MSE); everything else plays natively
 * (transmuxed mp4 / direct mp4). A load failure never leaves a blank screen:
 * an error card with Retry / Close is shown instead.
 */
export function VideoPlayer({
  stream,
  title,
  isSeries,
  hasNext,
  nextLabel,
  releases,
  selectedRelease,
  onSelectRelease,
  onNextEpisode,
  onClose,
  onProgress,
  prefs,
  onPrefsChange,
  resumeSeconds,
}: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const controlsTimerRef = useRef<number | null>(null)
  const lastReportedRef = useRef(0)
  const progressRef = useRef({ pos: 0, dur: 0 })
  const firstInitRef = useRef(true)
  const initTokenRef = useRef(0)

  // Latest callbacks / props for use inside one-time listeners and effects.
  const onProgressRef = useRef(onProgress)
  onProgressRef.current = onProgress
  const onNextEpisodeRef = useRef(onNextEpisode)
  onNextEpisodeRef.current = onNextEpisode
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const prefsRef = useRef(prefs)
  prefsRef.current = prefs
  const hasNextRef = useRef(hasNext)
  hasNextRef.current = hasNext
  const resumeSecondsRef = useRef(resumeSeconds)
  resumeSecondsRef.current = resumeSeconds

  const [playing, setPlaying] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [bufferedEnd, setBufferedEnd] = useState(0)
  const [muted, setMuted] = useState(false)
  const [levels, setLevels] = useState<number[]>([])
  const [quality, setQuality] = useState<string>('Auto')
  const [showQualityMenu, setShowQualityMenu] = useState(false)
  const [showSettingsMenu, setShowSettingsMenu] = useState(false)
  const [controlsVisible, setControlsVisible] = useState(true)
  const [cues, setCues] = useState<VttCue[]>([])
  const [resumePending, setResumePending] = useState(
    resumeSeconds != null && resumeSeconds > 60,
  )
  const [countdown, setCountdown] = useState<number | null>(null)
  const [initAttempt, setInitAttempt] = useState(0)

  const isHlsSource =
    stream.stream_url.toLowerCase().endsWith('.m3u8') || stream.is_hls === true
  // A transmuxed stream plays from its transmux URL; otherwise the direct URL.
  const nativeSrc =
    stream.is_transmuxed && stream.transmux_url ? stream.transmux_url : stream.stream_url

  const reportProgress = (pos: number, dur: number) => {
    if (dur > 0 && pos >= 0) onProgressRef.current(pos, dur)
  }

  const reportProgressNow = () => {
    reportProgress(progressRef.current.pos, progressRef.current.dur)
  }

  const destroyHls = () => {
    if (hlsRef.current) {
      hlsRef.current.destroy()
      hlsRef.current = null
    }
  }

  // (Re)attach the source whenever the stream changes or Retry is pressed.
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const token = ++initTokenRef.current
    setError(null)
    setLoading(true)
    setCountdown(null)
    setCurrentTime(0)
    setDuration(0)
    setBufferedEnd(0)
    setLevels([])
    setQuality('Auto')
    lastReportedRef.current = 0
    progressRef.current = { pos: 0, dur: 0 }
    destroyHls()

    const resumeAt = resumeSecondsRef.current ?? 0
    const isFirstInit = firstInitRef.current
    firstInitRef.current = false
    // Only the first open asks about resuming; a quality switch seeks silently.
    setResumePending(isFirstInit && resumeAt > 60)

    const startPlayback = () => {
      if (token !== initTokenRef.current) return
      if (!isFirstInit && resumeAt > 0) {
        video.currentTime = resumeAt
      }
      if (isFirstInit && resumeAt > 60) return // wait for the resume prompt
      video.play().catch(() => {})
    }

    const fail = (message: string) => {
      if (token !== initTokenRef.current) return
      destroyHls()
      setLoading(false)
      setError(message)
    }

    if (isHlsSource) {
      import('hls.js')
        .then(({ default: HlsClass }) => {
          if (token !== initTokenRef.current) return
          if (HlsClass.isSupported()) {
            const hls = new HlsClass()
            hlsRef.current = hls
            hls.loadSource(stream.stream_url)
            hls.attachMedia(video)
            hls.on(HlsClass.Events.MANIFEST_PARSED, () => {
              if (token !== initTokenRef.current) return
              const heights = Array.from(
                new Set(hls.levels.map((l) => l.height)),
              ).sort((a, b) => b - a)
              setLevels(heights)
              startPlayback()
            })
            hls.on(HlsClass.Events.ERROR, (_event, data) => {
              if (token !== initTokenRef.current) return
              if (data.fatal) {
                fail('This stream failed to load. It may be offline or blocked.')
              }
            })
          } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
            video.src = stream.stream_url
            startPlayback()
          } else {
            fail('HLS playback is not supported in this browser.')
          }
        })
        .catch(() => fail('The video player failed to load.'))
    } else {
      video.src = nativeSrc
      startPlayback()
    }

    return () => {
      destroyHls()
    }
    // Re-run only when the stream (or a Retry) changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream.stream_url, stream.transmux_url, initAttempt])

  // Final progress report on unmount.
  useEffect(() => {
    return () => {
      reportProgress(progressRef.current.pos, progressRef.current.dur)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Fetch + parse subtitles. A bad URL is ignored — captions just stay off.
  useEffect(() => {
    const url = stream.subtitle_vtt_url
    if (!url) {
      setCues([])
      return
    }
    let cancelled = false
    fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.text()
      })
      .then((text) => {
        if (!cancelled) setCues(parseVtt(text))
      })
      .catch(() => {
        if (!cancelled) setCues([])
      })
    return () => {
      cancelled = true
    }
  }, [stream.subtitle_vtt_url])

  // Auto-next countdown.
  useEffect(() => {
    if (countdown === null) return
    if (countdown <= 0) {
      setCountdown(null)
      onNextEpisodeRef.current()
      return
    }
    const timer = window.setTimeout(() => setCountdown((c) => (c ?? 0) - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [countdown])

  // Escape closes the player without closing the detail view underneath.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        reportProgressNow()
        onCloseRef.current()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Keep the video element in sync with prefs.
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.volume = muted ? 0 : Math.max(0, Math.min(100, prefs.volume)) / 100
    video.playbackRate = prefs.speed
    video.style.filter = `brightness(${prefs.brightness}%)`
  }, [prefs.volume, prefs.speed, prefs.brightness, muted])

  const pokeControls = () => {
    setControlsVisible(true)
    if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current)
    controlsTimerRef.current = window.setTimeout(() => {
      setControlsVisible((v) => (playing ? false : v))
    }, 3500)
  }

  const handleTimeUpdate = () => {
    const video = videoRef.current
    if (!video) return
    const t = video.currentTime
    const d = video.duration || 0
    setCurrentTime(t)
    progressRef.current = { pos: t, dur: d }
    if (d > 0 && t - lastReportedRef.current >= PROGRESS_REPORT_INTERVAL_SECONDS) {
      lastReportedRef.current = t
      reportProgress(t, d)
    }
  }

  const handleLoadedMetadata = () => {
    const video = videoRef.current
    if (!video) return
    setDuration(video.duration || 0)
    progressRef.current = { pos: video.currentTime, dur: video.duration || 0 }
  }

  const handleProgress = () => {
    const video = videoRef.current
    if (!video || video.buffered.length === 0) return
    setBufferedEnd(video.buffered.end(video.buffered.length - 1))
  }

  const togglePlay = () => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      setCountdown(null)
      video.play().catch(() => {})
    } else {
      video.pause()
    }
  }

  const handlePause = () => {
    setPlaying(false)
    setControlsVisible(true)
    reportProgressNow()
  }

  const handleEnded = () => {
    setPlaying(false)
    reportProgressNow()
    if (prefsRef.current.auto_next && hasNextRef.current) {
      setCountdown(AUTO_NEXT_COUNTDOWN_SECONDS)
    }
  }

  const handleSeek = (value: number) => {
    const video = videoRef.current
    if (!video) return
    video.currentTime = value
    setCurrentTime(value)
    setCountdown(null)
  }

  const handleClose = () => {
    reportProgressNow()
    onCloseRef.current()
  }

  const handleResume = () => {
    const video = videoRef.current
    const at = resumeSecondsRef.current ?? 0
    setResumePending(false)
    if (video) {
      video.currentTime = at
      video.play().catch(() => {})
    }
  }

  const handleStartOver = () => {
    const video = videoRef.current
    setResumePending(false)
    if (video) {
      video.currentTime = 0
      video.play().catch(() => {})
    }
  }

  const cycleSpeed = () => {
    const idx = SPEEDS.indexOf(prefs.speed)
    const next = SPEEDS[(idx + 1) % SPEEDS.length]
    onPrefsChange({ ...prefs, speed: next })
  }

  const cycleCaptionTheme = () => {
    const order: CaptionTheme[] = ['default', 'yellow', 'large']
    const next = order[(order.indexOf(prefs.caption_theme as CaptionTheme) + 1) % order.length]
    onPrefsChange({ ...prefs, caption_theme: next })
  }

  const selectQuality = (height: number | 'Auto') => {
    setShowQualityMenu(false)
    if (isHlsSource) {
      const hls = hlsRef.current
      if (!hls) return
      if (height === 'Auto') {
        hls.nextLevel = -1
        setQuality('Auto')
      } else {
        const idx = hls.levels.findIndex((l) => l.height === height)
        if (idx >= 0) {
          hls.nextLevel = idx
          setQuality(String(height))
        }
      }
    }
  }

  const seekPercent = duration > 0 ? (currentTime / duration) * 100 : 0
  const bufferedPercent = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0
  const showCenterPlay = !playing && !loading && !error && !resumePending && countdown === null

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 z-[100] bg-black flex flex-col select-none"
      onMouseMove={pokeControls}
      onClick={() => {
        setShowQualityMenu(false)
        setShowSettingsMenu(false)
      }}
    >
      <video
        ref={videoRef}
        className="absolute inset-0 w-full h-full object-contain bg-black"
        playsInline
        preload="auto"
        onPlay={() => {
          setPlaying(true)
          setLoading(false)
          pokeControls()
        }}
        onPause={handlePause}
        onTimeUpdate={handleTimeUpdate}
        onLoadedMetadata={handleLoadedMetadata}
        onProgress={handleProgress}
        onWaiting={() => setLoading(true)}
        onPlaying={() => setLoading(false)}
        onCanPlay={() => setLoading(false)}
        onEnded={handleEnded}
        onSeeked={() => setCountdown(null)}
        onError={() => {
          if (!error) setError('This video could not be played in the built-in player.')
        }}
      />

      <CaptionOverlay
        cues={cues}
        currentTime={currentTime}
        theme={(prefs.caption_theme as CaptionTheme) || 'default'}
        sizePercent={prefs.caption_size}
        enabled={prefs.captions_enabled && cues.length > 0}
      />

      {/* Top bar */}
      <div
        className={`absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-3 px-4 py-3 bg-gradient-to-b from-black/80 to-transparent transition-opacity duration-300 ${
          controlsVisible || !playing ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <p className="text-sm font-medium text-white truncate">{title}</p>
        <button
          onClick={handleClose}
          aria-label="Close player"
          className="shrink-0 w-9 h-9 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {/* Loading spinner */}
      {loading && !error && !resumePending && (
        <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none">
          <Loader2 className="w-10 h-10 text-white animate-spin" />
        </div>
      )}

      {/* Center play button */}
      {showCenterPlay && (
        <button
          onClick={togglePlay}
          aria-label="Play"
          className="absolute inset-0 z-20 flex items-center justify-center"
        >
          <span className="w-16 h-16 rounded-full bg-white/90 hover:bg-white text-black flex items-center justify-center">
            <Play className="w-7 h-7 fill-current ml-1" />
          </span>
        </button>
      )}

      {/* Resume prompt */}
      {resumePending && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/70 px-4">
          <div className="bg-zinc-900 border border-white/10 rounded-2xl p-5 max-w-sm w-full text-center">
            <p className="text-sm font-medium text-white">
              Resume from {formatTime(resumeSeconds ?? 0)}?
            </p>
            <p className="text-xs text-zinc-400 mt-1">
              You left off partway through this {isSeries ? 'episode' : 'video'}.
            </p>
            <div className="flex gap-2 mt-4">
              <button
                onClick={handleResume}
                className="flex-1 h-9 rounded-full bg-white text-black text-xs font-medium"
              >
                Resume
              </button>
              <button
                onClick={handleStartOver}
                className="flex-1 h-9 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs font-medium"
              >
                Start over
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Auto-next countdown */}
      {countdown !== null && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/60 px-4">
          <div className="bg-zinc-900 border border-white/10 rounded-2xl p-5 max-w-sm w-full text-center">
            <p className="text-sm font-medium text-white">
              Next episode in {countdown}s
            </p>
            <p className="text-xs text-zinc-400 mt-1">{nextLabel}</p>
            <div className="flex gap-2 mt-4">
              <button
                onClick={() => {
                  setCountdown(null)
                  onNextEpisodeRef.current()
                }}
                className="flex-1 h-9 rounded-full bg-white text-black text-xs font-medium"
              >
                Play now
              </button>
              <button
                onClick={() => setCountdown(null)}
                className="flex-1 h-9 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs font-medium"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Error card — never a blank screen */}
      {error && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/80 px-4">
          <div className="bg-zinc-900 border border-white/10 rounded-2xl p-5 max-w-sm w-full text-center">
            <p className="text-sm font-medium text-white">Couldn&apos;t play this stream</p>
            <p className="text-xs text-zinc-400 mt-1">{error}</p>
            <div className="flex gap-2 mt-4">
              <button
                onClick={() => {
                  setError(null)
                  setInitAttempt((a) => a + 1)
                }}
                className="flex-1 h-9 rounded-full bg-white text-black text-xs font-medium inline-flex items-center justify-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Retry
              </button>
              <button
                onClick={handleClose}
                className="flex-1 h-9 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs font-medium"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bottom controls */}
      <div
        className={`absolute inset-x-0 bottom-0 z-30 bg-gradient-to-t from-black/85 to-transparent px-4 pb-3 pt-8 transition-opacity duration-300 ${
          controlsVisible || !playing ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Seek bar with buffered display */}
        <div className="relative h-4 flex items-center group/seek">
          <div className="relative w-full h-1.5 rounded-full bg-white/20 overflow-visible">
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-white/35"
              style={{ width: `${bufferedPercent}%` }}
            />
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-white"
              style={{ width: `${seekPercent}%` }}
            />
            <div
              className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-white shadow"
              style={{ left: `${seekPercent}%` }}
            />
          </div>
          <input
            type="range"
            min={0}
            max={duration || 0}
            step={0.1}
            value={currentTime}
            onChange={(e) => handleSeek(Number(e.target.value))}
            aria-label="Seek"
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          />
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 mt-1">
          <button
            onClick={togglePlay}
            aria-label={playing ? 'Pause' : 'Play'}
            className="w-9 h-9 rounded-full text-white hover:bg-white/10 flex items-center justify-center"
          >
            {playing ? (
              <Pause className="w-5 h-5 fill-current" />
            ) : (
              <Play className="w-5 h-5 fill-current ml-0.5" />
            )}
          </button>

          {isSeries && hasNext && (
            <button
              onClick={() => onNextEpisodeRef.current()}
              aria-label="Next episode"
              title={nextLabel ? `Next episode ${nextLabel}` : 'Next episode'}
              className="h-9 px-2.5 rounded-full text-white hover:bg-white/10 flex items-center gap-1 text-xs font-medium"
            >
              <SkipForward className="w-4 h-4 fill-current" />
              <span className="hidden sm:inline">Next Ep</span>
            </button>
          )}

          <span className="text-[11px] font-mono text-zinc-300 whitespace-nowrap px-1">
            {formatTime(currentTime)} / {formatTime(duration)}
          </span>

          <div className="flex items-center gap-1 ml-1">
            <button
              onClick={() => setMuted((m) => !m)}
              aria-label={muted ? 'Unmute' : 'Mute'}
              className="w-8 h-8 rounded-full text-white hover:bg-white/10 flex items-center justify-center"
            >
              {muted || prefs.volume === 0 ? (
                <VolumeX className="w-4 h-4" />
              ) : (
                <Volume2 className="w-4 h-4" />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={100}
              value={muted ? 0 : prefs.volume}
              onChange={(e) =>
                onPrefsChange({ ...prefs, volume: Number(e.target.value) })
              }
              aria-label="Volume"
              className="w-16 sm:w-20 accent-white cursor-pointer"
            />
          </div>

          <div className="flex-1" />

          <button
            onClick={() => onPrefsChange({ ...prefs, captions_enabled: !prefs.captions_enabled })}
            aria-label="Toggle captions"
            title="Toggle captions"
            className={`w-9 h-9 rounded-full flex items-center justify-center ${
              prefs.captions_enabled ? 'text-white bg-white/15' : 'text-zinc-400 hover:bg-white/10'
            }`}
          >
            <Captions className="w-5 h-5" />
          </button>

          {/* Quality menu */}
          <div className="relative">
            <button
              onClick={(e) => {
                e.stopPropagation()
                setShowSettingsMenu(false)
                setShowQualityMenu((v) => !v)
              }}
              className="h-9 px-2.5 rounded-full text-white hover:bg-white/10 text-xs font-medium"
            >
              {isHlsSource
                ? `${quality === 'Auto' ? 'Auto' : `${quality}p`}`
                : (selectedRelease?.quality ?? 'Source')}
            </button>
            {showQualityMenu && (
              <div
                className="absolute bottom-11 right-0 w-48 rounded-xl bg-zinc-900 border border-white/10 shadow-xl p-1.5 z-40"
                onClick={(e) => e.stopPropagation()}
              >
                {stream.is_transmuxed && (
                  <p className="px-2.5 py-1.5 text-[11px] text-zinc-400">
                    Auto (≤720p, transcoded)
                  </p>
                )}
                {isHlsSource ? (
                  <>
                    <button
                      onClick={() => selectQuality('Auto')}
                      className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs ${
                        quality === 'Auto' ? 'bg-white/15 text-white' : 'text-zinc-300 hover:bg-white/10'
                      }`}
                    >
                      Auto
                    </button>
                    {levels.map((h) => (
                      <button
                        key={h}
                        onClick={() => selectQuality(h)}
                        className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs ${
                          quality === String(h) ? 'bg-white/15 text-white' : 'text-zinc-300 hover:bg-white/10'
                        }`}
                      >
                        {h}p
                      </button>
                    ))}
                    {levels.length === 0 && (
                      <p className="px-2.5 py-1.5 text-[11px] text-zinc-500">
                        Quality levels loading…
                      </p>
                    )}
                  </>
                ) : (
                  <>
                    {releases.length === 0 && (
                      <p className="px-2.5 py-1.5 text-[11px] text-zinc-500">
                        No other sources for this episode.
                      </p>
                    )}
                    {releases.map((r) => (
                      <button
                        key={r.filename}
                        onClick={() => {
                          setShowQualityMenu(false)
                          onSelectRelease(r)
                        }}
                        className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs truncate ${
                          selectedRelease?.filename === r.filename
                            ? 'bg-white/15 text-white'
                            : 'text-zinc-300 hover:bg-white/10'
                        }`}
                        title={r.filename}
                      >
                        {r.quality ?? r.filename}
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>

          {/* Settings menu: brightness, speed, caption theme/size */}
          <div className="relative">
            <button
              onClick={(e) => {
                e.stopPropagation()
                setShowQualityMenu(false)
                setShowSettingsMenu((v) => !v)
              }}
              aria-label="Player settings"
              className="w-9 h-9 rounded-full text-white hover:bg-white/10 flex items-center justify-center"
            >
              <Settings className="w-4 h-4" />
            </button>
            {showSettingsMenu && (
              <div
                className="absolute bottom-11 right-0 w-64 rounded-xl bg-zinc-900 border border-white/10 shadow-xl p-3 z-40 space-y-3"
                onClick={(e) => e.stopPropagation()}
              >
                <div>
                  <label className="text-[11px] text-zinc-400 flex items-center gap-1.5">
                    <Sun className="w-3.5 h-3.5" />
                    Video brightness only — {prefs.brightness}%
                  </label>
                  <input
                    type="range"
                    min={50}
                    max={150}
                    value={prefs.brightness}
                    onChange={(e) =>
                      onPrefsChange({ ...prefs, brightness: Number(e.target.value) })
                    }
                    aria-label="Video brightness only"
                    className="w-full accent-white cursor-pointer mt-1"
                  />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-zinc-400">Speed</span>
                  <button
                    onClick={cycleSpeed}
                    className="px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs font-mono"
                  >
                    {prefs.speed}×
                  </button>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-zinc-400">Caption theme</span>
                  <button
                    onClick={cycleCaptionTheme}
                    className="px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs"
                  >
                    {prefs.caption_theme}
                  </button>
                </div>
                <div>
                  <label className="text-[11px] text-zinc-400">
                    Caption size — {prefs.caption_size}%
                  </label>
                  <input
                    type="range"
                    min={50}
                    max={200}
                    step={10}
                    value={prefs.caption_size}
                    onChange={(e) =>
                      onPrefsChange({ ...prefs, caption_size: Number(e.target.value) })
                    }
                    aria-label="Caption size"
                    className="w-full accent-white cursor-pointer mt-1"
                  />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-zinc-400">Auto-play next episode</span>
                  <button
                    onClick={() =>
                      onPrefsChange({ ...prefs, auto_next: !prefs.auto_next })
                    }
                    className={`px-2.5 py-1 rounded-full text-xs ${
                      prefs.auto_next ? 'bg-white text-black' : 'bg-white/10 text-white'
                    }`}
                  >
                    {prefs.auto_next ? 'On' : 'Off'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

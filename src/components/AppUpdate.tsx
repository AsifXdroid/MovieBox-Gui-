import { useId, useState } from 'react'
import { ChevronDown, Download, ExternalLink, RefreshCw } from 'lucide-react'
import { AppUpdateInfo, formatBytes } from '../api/moviebox'
import { LiquidGlass } from './LiquidGlass'

// Mini version of App.tsx's PopcornLoading artwork (duplicated small
// here to avoid a circular import — App.tsx imports this card).
// Same red/white bucket, cream kernels popping out, CSS animation
// from index.css (.popcorn-kernel / .popcorn-bucket).
function MiniPopcorn() {
  const clipId = useId().replace(/:/g, '')
  const kernel = (cx: number, cy: number, r: number, key?: string) => (
    <g key={key}>
      <circle cx={cx} cy={cy + r * 0.28} r={r * 0.92} fill="#F7DFA7" />
      <circle cx={cx - r * 0.42} cy={cy - r * 0.18} r={r * 0.66} fill="#FFF6DE" />
      <circle cx={cx + r * 0.42} cy={cy - r * 0.18} r={r * 0.66} fill="#FFF6DE" />
      <circle cx={cx} cy={cy - r * 0.48} r={r * 0.72} fill="#FFF6DE" />
      <circle cx={cx} cy={cy + r * 0.1} r={r * 0.4} fill="#FFB52E" />
    </g>
  )
  return (
    <svg
      width={24}
      height={24}
      viewBox="0 0 104 104"
      aria-hidden="true"
      className="block shrink-0 -my-1"
    >
      <defs>
        <clipPath id={clipId}>
          <path d="M20 46 L84 46 L76 96 L28 96 Z" />
        </clipPath>
      </defs>
      {[
        { cx: 40, dx: '-16px', delay: '0s' },
        { cx: 52, dx: '0px', delay: '0.45s' },
        { cx: 64, dx: '16px', delay: '0.9s' },
      ].map((k, i) => (
        <g
          key={i}
          className="popcorn-kernel"
          style={
            {
              animationDelay: k.delay,
              '--dx': k.dx,
            } as React.CSSProperties
          }
        >
          {kernel(k.cx, 42, 6)}
        </g>
      ))}
      <g className="popcorn-bucket">
        {kernel(36, 44, 9, 'm0')}
        {kernel(52, 40, 10.5, 'm1')}
        {kernel(68, 44, 9, 'm2')}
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
        </g>
        <rect x={18.5} y={43.5} width={67} height={5} rx={2.5} fill="#F5F5F5" />
        <path d="M46 63 L46 79 L60 71 Z" fill="#FFFFFF" />
      </g>
    </svg>
  )
}

export interface AppUpdateCardProps {
  /** Current app version, e.g. "0.1.0" (from get_settings / update info). */
  currentVersion: string
  info: AppUpdateInfo | null
  autoUpdate: boolean
  onToggleAutoUpdate: (next: boolean) => void
  lastChecked: number
  checking: boolean
  onCheckNow: () => void
  downloading: boolean
  downloadProgress: number // 0..1, -1 = unknown total
  downloadedPath: string | null
  installing: boolean
  onDownload: () => void
  onInstall: () => void
  onOpenInstallSettings: () => void
  needsInstallPermission: boolean
  status: string | null
  /** True when the user dismissed this version's update notice ("Not now"). */
  dismissed?: boolean
  /** Hide the update notice for the current latest version. */
  onDismissUpdate?: () => void
  /** Bring back a dismissed update notice. */
  onShowUpdate?: () => void
  /** Tester preview build: stable updates cannot install over it
   * (preview versionCode is far higher — Android refuses the downgrade),
   * so never offer one; point at Tester previews instead. */
  isPreviewBuild?: boolean
}

/** True when `latest` is a newer version than `current` (simple semver). */
export function isNewerVersion(latest: string, current: string): boolean {
  const a = latest.split('.').map((n) => parseInt(n, 10) || 0)
  const b = current.split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  }
  return false
}

function formatCheckedAt(epochSecs: number): string {
  if (!epochSecs) return 'Never'
  const d = new Date(epochSecs * 1000)
  return d.toLocaleString()
}

/**
 * Cross-platform in-app updates card (Android + Desktop).
 * Lives in Settings only. The available-update notice is a single compact
 * row with a "Not now" dismiss; a dismissed version collapses to one muted
 * line until a newer version appears.
 */
export function AppUpdateCard(props: AppUpdateCardProps) {
  const {
    currentVersion,
    info,
    autoUpdate,
    onToggleAutoUpdate,
    lastChecked,
    checking,
    onCheckNow,
    downloading,
    downloadProgress,
    downloadedPath,
    installing,
    onDownload,
    onInstall,
    onOpenInstallSettings,
    needsInstallPermission,
    status,
    dismissed,
    onDismissUpdate,
    onShowUpdate,
    isPreviewBuild,
  } = props

  const available = (info?.update_available ?? false) && !isPreviewBuild
  const newerButUnavailable =
    !!info?.latest_version &&
    !info.update_available &&
    isNewerVersion(info.latest_version, currentVersion)

  return (
    <LiquidGlass radius={26} bezelWidth={18} refract>
      <div className="p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-medium text-white">App updates</p>
            <p className="text-[11px] text-[#8A8F98] mt-0.5">
              Current version {currentVersion}
              {info?.latest_version && info.latest_version !== currentVersion
                ? ` · Latest ${info.latest_version}`
                : ''}
              {' · '}Last checked {formatCheckedAt(lastChecked)}
            </p>
          </div>
          <button
            onClick={onCheckNow}
            disabled={checking}
            className="h-8 px-3.5 rounded-full liquid-glass-pill text-xs text-zinc-100 inline-flex items-center gap-1.5 shrink-0 disabled:opacity-60"
          >
            {checking ? (
              <MiniPopcorn />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" />
            )}
            Check
          </button>
        </div>

        <label className="flex items-center justify-between gap-3 cursor-pointer">
          <span className="text-xs text-zinc-200">Check for updates on open</span>
          <button
            type="button"
            role="switch"
            aria-checked={autoUpdate}
            onClick={() => onToggleAutoUpdate(!autoUpdate)}
            className={`w-10 h-6 rounded-full relative transition-colors shrink-0 ${
              autoUpdate ? 'bg-white' : 'bg-white/[0.15]'
            }`}
          >
            <span
              className={`absolute top-0.5 w-5 h-5 rounded-full bg-[#08090A] transition-all ${
                autoUpdate ? 'left-[18px]' : 'left-0.5'
              }`}
            />
          </button>
        </label>

        {available && info && !dismissed && (
          <div className="rounded-[16px] bg-white/[0.06] border border-white/[0.1] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-white min-w-0">
                Update available: v{info.latest_version}
                {info.apk_size ? ` · ${formatBytes(info.apk_size)}` : ''}
              </p>
              {!downloading && !downloadedPath && (
                <button
                  onClick={onDismissUpdate}
                  className="text-[11px] text-[#8A8F98] hover:text-white transition-colors shrink-0"
                >
                  Not now
                </button>
              )}
            </div>
            {downloading && (
              <div>
                <div className="flex justify-between font-mono text-[10px] text-[#8A8F98] mb-1">
                  <span>Downloading…</span>
                  <span>
                    {downloadProgress >= 0 ? `${Math.round(downloadProgress * 100)}%` : ''}
                  </span>
                </div>
                <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                  <div
                    className="h-full bg-white rounded-full transition-all duration-300"
                    style={{ width: `${Math.max(0, Math.min(1, downloadProgress)) * 100}%` }}
                  />
                </div>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              {info.apk_url ? (
                !downloadedPath ? (
                  <button
                    onClick={onDownload}
                    disabled={downloading}
                    className="h-9 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-60"
                  >
                    {downloading ? (
                      <MiniPopcorn />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    Download update
                  </button>
                ) : (
                  <button
                    onClick={onInstall}
                    disabled={installing}
                    className="h-9 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-60"
                  >
                    {installing ? (
                      <MiniPopcorn />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    {info.install_mode === 'appimage_replace'
                      ? 'Install & Restart'
                      : info.install_mode === 'installer'
                        ? 'Open Installer'
                        : 'Install update'}
                  </button>
                )
              ) : info.release_url ? (
                <a
                  href={info.release_url}
                  target="_blank"
                  rel="noreferrer"
                  className="h-9 px-4 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open Release
                </a>
              ) : null}
              {needsInstallPermission && (
                <button
                  onClick={onOpenInstallSettings}
                  className="h-9 px-4 rounded-full liquid-glass-pill text-xs text-zinc-100 inline-flex items-center gap-1.5"
                >
                  Allow installs from MovieBox
                </button>
              )}
            </div>
            <p className="text-[10px] text-[#8A8F98] leading-relaxed">
              {info.install_mode === 'appimage_replace'
                ? 'Downloads the new AppImage, replaces this executable, and restarts MovieBox.'
                : info.install_mode === 'installer'
                  ? 'Downloads the platform installer and opens it with your system package handler.'
                  : info.install_mode === 'manual_release'
                    ? 'No matching installer asset was attached for this platform yet — open the GitHub Release to download manually.'
                    : 'Android opens the system installer — tap Install there. The update must be signed with the same key as this install.'}
            </p>
          </div>
        )}

        {available && info && dismissed && (
          <div className="flex items-center justify-between gap-2 rounded-[16px] bg-white/[0.03] border border-white/[0.06] px-3.5 py-2.5">
            <p className="text-[11px] text-[#8A8F98] min-w-0">
              Update v{info.latest_version} available
            </p>
            <button
              onClick={onShowUpdate}
              className="text-[11px] text-zinc-100 hover:text-white transition-colors shrink-0"
            >
              Show
            </button>
          </div>
        )}

        {isPreviewBuild && (
          <p className="text-[11px] text-[#8A8F98]">
            Tester preview build — stable updates can’t install over a preview. Get
            newer previews from Tester previews in Settings.
          </p>
        )}
        {info && !available && !info.throttled && !isPreviewBuild && !newerButUnavailable && (
          <p className="text-[11px] text-[#8A8F98]">You are on the latest version.</p>
        )}
        {newerButUnavailable && !isPreviewBuild && (
          <p className="text-[11px] text-[#8A8F98]">
            v{info?.latest_version} is out, but no installable file was found for this
            device yet — check again later.
          </p>
        )}
        {info?.throttled && (
          <p className="text-[11px] text-[#8A8F98]">
            Checked recently — automatic checks run at most once every 6 hours. Use Check
            to force one.
          </p>
        )}
        {status && <p className="text-[11px] text-zinc-300">{status}</p>}
      </div>
    </LiquidGlass>
  )
}

/** Release notes -> bullet points only (no headings/markdown prose). */
function noteBullets(notes: string): string[] {
  return notes
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^[-*•]\s+/, '').replace(/\*\*/g, '').trim())
    .filter((l) => l && !l.startsWith('#') && !/^what'?s changed/i.test(l))
    .slice(0, 8)
}

export interface UpdateNotificationPopupProps {
  currentVersion: string
  info: AppUpdateInfo
  downloading: boolean
  downloadProgress: number
  installing: boolean
  needsInstallPermission: boolean
  /** Preview-only test render: shows a clear TEST badge. Never set for
   * a real update. */
  testMode?: boolean
  onIgnore: () => void
  onUpdate: () => void
  onOpenInstallSettings: () => void
}

/**
 * Small top overlay shown once per app open when a newer release exists.
 * Independent overlay: no backdrop, background UI stays fully usable.
 */
export function UpdateNotificationPopup(props: UpdateNotificationPopupProps) {
  const [expanded, setExpanded] = useState(false)
  const bullets = noteBullets(props.info.notes ?? '')
  const busy = props.downloading || props.installing
  return (
    <div className="fixed top-[max(0.75rem,env(safe-area-inset-top))] inset-x-3 sm:inset-x-auto sm:right-6 sm:w-[380px] z-50 pointer-events-none flex justify-center sm:block">
      <div className="pointer-events-auto w-full max-w-[420px] rounded-[22px] liquid-glass-pill border border-white/[0.14] shadow-[0_18px_50px_rgba(0,0,0,0.55)] px-4 py-3.5 space-y-2.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-white">
              New release available
              {props.testMode && (
                <span className="ml-2 align-middle rounded-full bg-amber-400/20 border border-amber-300/40 px-2 py-0.5 text-[10px] font-semibold tracking-wide text-amber-200">
                  TEST
                </span>
              )}
            </p>
            <p className="text-xs text-[#8A8F98] mt-0.5">
              v{props.currentVersion} → v{props.info.latest_version}
              {props.info.apk_size ? ` · ${formatBytes(props.info.apk_size)}` : ''}
            </p>
          </div>
          {bullets.length > 0 && (
            <button
              type="button"
              aria-label={expanded ? 'Hide changes' : 'Show changes'}
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="w-8 h-8 rounded-full liquid-glass-pill flex items-center justify-center shrink-0"
            >
              <ChevronDown className={`w-4 h-4 transition-transform ${expanded ? 'rotate-180' : ''}`} />
            </button>
          )}
        </div>
        {expanded && bullets.length > 0 && (
          <ul className="text-xs text-zinc-200 space-y-1 pl-4 list-disc max-h-40 overflow-y-auto">
            {bullets.map((b, i) => (
              <li key={i} className="break-words">{b}</li>
            ))}
          </ul>
        )}
        {props.downloading && (
          <div>
            <div className="flex justify-between font-mono text-[10px] text-[#8A8F98] mb-1">
              <span>Downloading…</span>
              <span>{props.downloadProgress >= 0 ? `${Math.round(props.downloadProgress * 100)}%` : ''}</span>
            </div>
            <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
              <div className="h-full bg-white rounded-full transition-all duration-300" style={{ width: `${Math.max(0, Math.min(1, props.downloadProgress)) * 100}%` }} />
            </div>
          </div>
        )}
        <div className="flex gap-2">
          <button onClick={props.onIgnore} disabled={busy} className="h-10 px-4 rounded-full liquid-glass-pill text-xs text-zinc-100 disabled:opacity-50">
            Ignore
          </button>
          <button onClick={props.onUpdate} disabled={busy} className="h-10 px-5 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-60">
            {busy ? <MiniPopcorn /> : <Download className="w-3.5 h-3.5" />}
            {props.installing ? 'Installing…' : props.downloading ? 'Downloading…' : 'Update'}
          </button>
          {props.needsInstallPermission && (
            <button onClick={props.onOpenInstallSettings} className="h-10 px-4 rounded-full liquid-glass-pill text-xs text-zinc-100">
              Allow installs
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

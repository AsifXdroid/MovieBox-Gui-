import { useId, useState } from 'react'
import { ChevronDown, Download, ExternalLink, RefreshCw } from 'lucide-react'
import { AppUpdateInfo, formatBytes } from '../api/moviebox'
import { SettingsNote, SettingsRow, SettingsSection, SettingsSwitch } from './SettingsList'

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
        { cx: 40, dx: '-16px', dy: '-30px', rot: '-45deg', delay: '0s' },
        { cx: 52, dx: '0px', dy: '-34px', rot: '0deg', delay: '0.45s' },
        { cx: 64, dx: '16px', dy: '-30px', rot: '45deg', delay: '0.9s' },
      ].map((k, i) => (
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
          {kernel(k.cx, 42, 6)}
        </g>
      ))}
      <g className="popcorn-bucket">
        <g className="popcorn-mound">{kernel(36, 44, 9, 'm0')}</g>
        <g className="popcorn-mound" style={{ animationDelay: '0.14s' } as React.CSSProperties}>{kernel(52, 40, 10.5, 'm1')}</g>
        <g className="popcorn-mound" style={{ animationDelay: '0.28s' } as React.CSSProperties}>{kernel(68, 44, 9, 'm2')}</g>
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
 * Cross-platform in-app updates, as a native Settings screen: flat
 * Material 3 sections and rows (same as the rest of Settings) — no
 * glass card / plate around it. Lives in Settings only. The
 * available-update notice is rows + one full-width action, and a
 * dismissed version collapses to a single row until a newer one appears.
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
  const installNote =
    info?.install_mode === 'appimage_replace'
      ? 'Downloads the new AppImage, replaces this executable, and restarts MovieBox.'
      : info?.install_mode === 'installer'
        ? 'Downloads the platform installer and opens it with your system package handler.'
        : info?.install_mode === 'manual_release'
          ? 'No matching installer asset was attached for this platform yet — open the GitHub Release to download manually.'
          : 'Android opens the system installer — tap Install there. The update must be signed with the same key as this install.'

  return (
    <div className="space-y-6">
      <SettingsSection title="App updates">
        <SettingsRow label="Current version" value={`v${currentVersion}`} />
        <SettingsRow
          label="Latest version"
          value={info?.latest_version ? `v${info.latest_version}` : 'Not checked yet'}
        />
        <SettingsRow label="Last checked" value={formatCheckedAt(lastChecked)} />
        <SettingsRow
          label="Check for updates on open"
          hint="Checks once when the app opens"
          right={
            <SettingsSwitch
              checked={autoUpdate}
              onToggle={() => onToggleAutoUpdate(!autoUpdate)}
              label="Check for updates on open"
            />
          }
        />
        <SettingsRow
          label="Check now"
          value={checking ? 'Checking…' : undefined}
          chevron={!checking}
          onClick={onCheckNow}
          disabled={checking}
          right={
            checking ? (
              <RefreshCw className="w-4 h-4 animate-spin text-[#8A8F98] shrink-0" />
            ) : undefined
          }
        />
      </SettingsSection>

      {available && info && !dismissed && (
        <SettingsSection title="Update available">
          <SettingsRow
            label="Version"
            value={`v${info.latest_version}${info.apk_size ? ` · ${formatBytes(info.apk_size)}` : ''}`}
          />
          {downloading && (
            <div className="px-1 pt-1">
              <div className="flex justify-between font-mono text-[10px] text-[#8A8F98] mb-1.5">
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
          <div className="pt-2 space-y-2">
            {info.apk_url ? (
              !downloadedPath ? (
                <button
                  onClick={onDownload}
                  disabled={downloading}
                  className="w-full h-12 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-sm font-medium inline-flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  {downloading ? (
                    <RefreshCw className="w-4 h-4 animate-spin" />
                  ) : (
                    <Download className="w-4 h-4" />
                  )}
                  Download update
                </button>
              ) : (
                <button
                  onClick={onInstall}
                  disabled={installing}
                  className="w-full h-12 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-sm font-medium inline-flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  {installing ? (
                    <RefreshCw className="w-4 h-4 animate-spin" />
                  ) : (
                    <Download className="w-4 h-4" />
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
                className="w-full h-12 rounded-full bg-white text-[#08090A] hover:bg-zinc-200 text-sm font-medium inline-flex items-center justify-center gap-2"
              >
                <ExternalLink className="w-4 h-4" />
                Open Release
              </a>
            ) : null}
            {needsInstallPermission && (
              <button
                onClick={onOpenInstallSettings}
                className="w-full h-11 rounded-full border border-white/20 text-sm text-zinc-100 inline-flex items-center justify-center gap-2"
              >
                Allow installs from MovieBox
              </button>
            )}
          </div>
          <SettingsNote>{installNote}</SettingsNote>
          {!downloading && !downloadedPath && (
            <SettingsRow
              label="Not now"
              hint="Hide this update until a newer version appears"
              chevron
              onClick={onDismissUpdate}
            />
          )}
        </SettingsSection>
      )}

      {available && info && dismissed && (
        <SettingsSection title="Update available">
          <SettingsRow
            label="Version"
            value={`v${info.latest_version}`}
            chevron
            onClick={onShowUpdate}
          />
        </SettingsSection>
      )}

      {isPreviewBuild && (
        <SettingsNote>
          Tester preview build — stable updates can’t install over a preview. Get
          newer previews from Tester previews in Settings.
        </SettingsNote>
      )}
      {info && !available && !info.throttled && !isPreviewBuild && !newerButUnavailable && (
        <SettingsNote>You are on the latest version.</SettingsNote>
      )}
      {newerButUnavailable && !isPreviewBuild && (
        <SettingsNote>
          v{info?.latest_version} is out, but no installable file was found for this
          device yet — check again later.
        </SettingsNote>
      )}
      {info?.throttled && (
        <SettingsNote>
          Checked recently — automatic checks run at most once every 6 hours. Use Check
          now to force one.
        </SettingsNote>
      )}
      {status && <SettingsNote>{status}</SettingsNote>}
    </div>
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

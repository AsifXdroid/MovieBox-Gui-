import { invoke } from '@tauri-apps/api/core'

export type ProviderKind =
  | 'moviebox'
  | 'fourkhdhub'
  | 'dramachi'
  | 'addons'
  | 'bdix_circleftp'
  | 'bdix_dhakaflix'

export interface ProviderMediaId {
  provider: ProviderKind
  value: string
}

export interface CatalogItem {
  id: ProviderMediaId
  title: string
  media_type: 'movie' | 'series'
  year: string | null
  poster_url: string | null
  season_count: number | null
}

export interface Episode {
  season: number
  number: number
  title: string | null
  overview: string | null
}

export interface Season {
  number: number
  episodes: Episode[]
}

export interface AudioTrackOption {
  subject_id: string
  language: string
  label: string
}

export interface MediaDetails {
  id: ProviderMediaId
  title: string
  media_type: 'movie' | 'series'
  year: string | null
  description: string | null
  tagline: string | null
  imdb_rating: string | null
  director: string | null
  stars: string | null
  prints: string | null
  audios: string | null
  poster_url: string | null
  duration: string | null
  genres: string[]
  seasons: Season[]
  dubs: AudioTrackOption[]
}

export interface SourceMirror {
  label: string
  resolver_url: string
  headers: [string, string][]
  direct_file: boolean
}

export interface Release {
  provider: ProviderKind
  filename: string
  quality: string | null
  codec: string | null
  language: string | null
  size_bytes: number | null
  season: number | null
  episode: number | null
  mirrors: SourceMirror[]
  resource_id?: string | null
}

export interface SubtitleOption {
  name: string
  url: string
}

export interface StreamsResponse {
  releases: Release[]
  subtitles: SubtitleOption[]
}

export interface UiHistoryItem {
  provider: string
  subject_id: string
  title: string
  cover_url: string | null
  stype: number
  release_year: string
  season: number
  episode: number
  timestamp: number
  duration_seconds: number | null
  progress_seconds: number
  percent: number
  formatted_progress: string
  completed: boolean
}

export interface FavoriteItem {
  provider: string
  subject_id: string
  title: string
  cover_url: string | null
  stype: number
  release_year: string
  added_at: number
}

export interface UiDownloadItem {
  id: string
  title: string
  subtitle: string
  downloaded: number
  total: number | null
  percent: number
  bytes_per_second: number
  status: string
  path: string
}

export interface LocalMediaFile {
  title: string
  category: string
  group: string
  path: string
  size_bytes: number
  modified: number
}

export interface LiveChannelItem {
  id: string
  name: string
  group: string
  logo: string
  stream_url: string
  playlist: string
}

export interface UiSettings {
  default_player: string
  active_provider: string
  download_dir: string
  detected_players: string[]
  tv_playlists: string[]
  /** Persisted in config.json; defaults to true when the backend omits it. */
  auto_update: boolean
  /** Epoch seconds of the last update check (0 = never). */
  last_update_check: number
}

// --- In-app updates (Android first) -------------------------------------
// Source of truth is the GitHub Release of AsifXdroid/MovieBox-Gui-.
// Android cannot install silently: download only fetches the APK, the
// system installer does the install, and the APK must be signed with the
// same key as the installed app.

export interface AppUpdateInfo {
  current_version: string
  latest_version: string
  tag: string
  notes: string
  apk_url: string | null
  apk_size: number | null
  sha256_url?: string | null
  asset_name?: string | null
  release_url?: string | null
  install_mode?: string
  update_available: boolean
  /** True when the 6h throttle skipped the network check. */
  throttled: boolean
  checked_at: number
}

export interface DownloadedUpdate {
  path: string
  bytes: number
  filename: string
}

export interface InstallUpdateResult {
  /** "launched" | "needs_permission" */
  status: string
  message: string
}

export interface UpdateSettings {
  auto_update: boolean
  last_update_check: number
}

export interface AppUpdateProgress {
  downloaded: number
  total: number
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export async function searchMedia(query: string, provider?: string): Promise<CatalogItem[]> {
  return invoke<CatalogItem[]>('search_media', { query, provider: provider ?? null })
}

export async function getHomepageCatalog(tabId = '2', page = 1): Promise<CatalogItem[]> {
  return invoke<CatalogItem[]>('get_homepage_catalog', { tabId, page })
}

export async function getMediaDetails(provider: string, id: string): Promise<MediaDetails> {
  return invoke<MediaDetails>('get_media_details', { provider, id })
}

export async function getEpisodeStreams(
  provider: string,
  id: string,
  season: number,
  episode: number,
  siblingIds: string[] = [],
): Promise<StreamsResponse> {
  return invoke<StreamsResponse>('get_episode_streams', {
    provider,
    id,
    season,
    episode,
    siblingIds,
  })
}

export interface PlayerPrefs {
  quality: string
  captions_enabled: boolean
  caption_theme: string
  caption_size: number
  brightness: number
  volume: number
  speed: number
  auto_next: boolean
}

export async function getPlayerPrefs(): Promise<PlayerPrefs> {
  return invoke<PlayerPrefs>('get_player_prefs')
}

export async function savePlayerPrefs(prefs: PlayerPrefs): Promise<void> {
  return invoke<void>('save_player_prefs', { prefs })
}

export interface PlayerState {
  position_seconds: number
  next_requested: boolean
  prev_requested: boolean
  ended: boolean
}

export async function getPlayerState(): Promise<PlayerState> {
  return invoke<PlayerState>('get_player_state')
}

export async function saveWatchProgress(
  provider: string,
  subjectId: string,
  season: number,
  episode: number,
  positionSeconds: number,
  durationSeconds: number,
  title?: string,
): Promise<void> {
  return invoke<void>('save_watch_progress', {
    provider,
    subjectId,
    season,
    episode,
    positionSeconds,
    durationSeconds,
    title: title ?? null,
  })
}

export async function playMedia(req: {
  player: string
  provider: string
  subject_id: string
  title: string
  cover_url: string | null
  media_type: string
  year: string | null
  season: number
  episode: number
  release: Release | null
  direct_url: string | null
  subtitle_url: string | null
  resume_seconds?: number | null
  next_season?: number | null
  next_episode?: number | null
  prev_season?: number | null
  prev_episode?: number | null
  auto_next?: boolean
  captions_enabled?: boolean
  caption_theme?: string
  brightness?: number
  volume?: number
  speed?: number
  quality?: string
  all_releases?: Release[] | null
}): Promise<string> {
  return invoke<string>('play_media', { req })
}

// --- Chunk 3: Stremio addon presets, debrid keys, magnet intents ---------
// UiAddon deliberately has NO debrid key field: the backend keeps the key
// inside the manifest URL in addons_config.json and only ever reports
// which provider (if any) is set, via debrid_provider.
export interface UiAddon {
  manifest_url: string
  name: string
  version: string | null
  description: string | null
  enabled: boolean
  provides_stream: boolean
  provides_catalog: boolean
  provides_meta: boolean
  debrid_provider: string | null
  is_core: boolean
}

export async function getAddons(): Promise<UiAddon[]> {
  return invoke<UiAddon[]>('get_addons')
}

export async function installAddonPreset(preset: string): Promise<UiAddon[]> {
  return invoke<UiAddon[]>('install_addon_preset', { preset })
}

export async function setAddonDebrid(
  manifestUrl: string,
  provider: string,
  key: string,
): Promise<UiAddon[]> {
  return invoke<UiAddon[]>('set_addon_debrid', { manifestUrl, provider, key })
}

export async function removeAddon(manifestUrl: string): Promise<UiAddon[]> {
  return invoke<UiAddon[]>('remove_addon', { manifestUrl })
}

export async function openMagnet(magnetUri: string): Promise<string> {
  return invoke<string>('open_magnet', { magnetUri })
}

export async function startDownload(req: {
  provider: string
  title: string
  is_series: boolean
  season: number
  episode: number
  release: Release
}): Promise<UiDownloadItem> {
  return invoke<UiDownloadItem>('start_download', { req })
}

export async function getDownloads(): Promise<UiDownloadItem[]> {
  return invoke<UiDownloadItem[]>('get_downloads')
}

export async function pauseDownload(id: string): Promise<void> {
  return invoke<void>('pause_download', { id })
}

export async function retryDownload(id: string): Promise<void> {
  return invoke<void>('retry_download', { id })
}

export async function deleteDownload(id: string, deleteFile = true): Promise<void> {
  return invoke<void>('delete_download', { id, deleteFile })
}

export async function getDownloadedLibrary(): Promise<LocalMediaFile[]> {
  return invoke<LocalMediaFile[]>('get_downloaded_library')
}

export async function deleteLocalFile(path: string): Promise<void> {
  return invoke<void>('delete_local_file', { path })
}

export async function openInFolder(path: string): Promise<void> {
  return invoke<void>('open_in_folder', { path })
}

export async function getHistory(): Promise<UiHistoryItem[]> {
  return invoke<UiHistoryItem[]>('get_history')
}

export async function removeHistoryItem(
  provider: string,
  subjectId: string,
  season: number,
  episode: number,
): Promise<void> {
  return invoke<void>('remove_history_item', {
    provider,
    subject_id: subjectId,
    season,
    episode,
  })
}

export async function getFavorites(): Promise<FavoriteItem[]> {
  return invoke<FavoriteItem[]>('get_favorites')
}

export async function toggleFavorite(provider: string, details: MediaDetails): Promise<boolean> {
  return invoke<boolean>('toggle_favorite', { provider, details })
}

export async function getLiveChannels(): Promise<LiveChannelItem[]> {
  return invoke<LiveChannelItem[]>('get_live_channels')
}

export async function addTvPlaylist(url: string): Promise<number> {
  return invoke<number>('add_tv_playlist', { url })
}

export async function getSettings(): Promise<UiSettings> {
  return invoke<UiSettings>('get_settings')
}

export async function saveSettings(
  defaultPlayer: string,
  activeProvider: string,
  downloadDir?: string,
): Promise<void> {
  return invoke<void>('save_settings', { defaultPlayer, activeProvider, downloadDir })
}

export async function checkAppUpdate(forced = false): Promise<AppUpdateInfo> {
  return invoke<AppUpdateInfo>('check_app_update', { forced })
}

export async function downloadAppUpdate(
  apkUrl: string,
  expectedSize?: number | null,
  sha256Url?: string | null,
): Promise<DownloadedUpdate> {
  return invoke<DownloadedUpdate>('download_app_update', {
    apkUrl,
    expectedSize: expectedSize ?? null,
    sha256Url: sha256Url ?? null,
  })
}

export async function installAppUpdate(path: string): Promise<InstallUpdateResult> {
  return invoke<InstallUpdateResult>('install_app_update', { path })
}

export async function openInstallSettings(): Promise<void> {
  return invoke<void>('open_install_settings')
}

export async function saveUpdateSettings(autoUpdate: boolean): Promise<UpdateSettings> {
  return invoke<UpdateSettings>('save_update_settings', { autoUpdate })
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return 'Unknown size'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  return `${val.toFixed(idx >= 2 ? 2 : 0)} ${units[idx]}`
}

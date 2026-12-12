mod app_update;
#[cfg(not(target_os = "android"))]
mod mpv_ipc;
mod preview_channel;
mod stream_proxy;
mod torrent_stream;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};

use stream_proxy::{LocalStreamProxy, StreamEntry};

use moviebox_tui::config;
use moviebox_tui::download::{self, safe_file_stem};
use moviebox_tui::favorites::{FavoriteItem, FavoritesManager};
use moviebox_tui::history::{HistoryManager, WatchHistoryItem};
use moviebox_tui::player::{self, PlayerKind};
use moviebox_tui::providers::addons::client::AddonClient;
use moviebox_tui::providers::addons::models::{
    addon_preset, build_debrid_manifest_url, debrid_provider_of, strip_debrid_segment,
    InstalledAddon,
};
use moviebox_tui::providers::matcher::{parse_year, pin_key};
use moviebox_tui::providers::models::{
    CatalogItem, MediaDetails, MediaType, NoProviderInfo, ProviderKind, Release, ResolutionIntent,
    SubtitleOption, SwitchCandidate, SwitchOutcome, SwitchReason,
};
use moviebox_tui::providers::tv::{Channel, M3UParser};
use moviebox_tui::service::{MovieBoxService, SwitchProgress, SwitchProgressCallback};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};
use tokio::sync::Mutex;

#[cfg(target_os = "android")]
struct AndroidPlayerHandle<R: tauri::Runtime>(tauri::plugin::PluginHandle<R>);

#[derive(Clone, Serialize, Deserialize)]
pub struct UiDownloadItem {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: f64,
    pub bytes_per_second: f64,
    pub status: String,
    pub path: String,
}

#[derive(Clone)]
pub struct DownloadControl {
    pub cancel: Arc<AtomicBool>,
    pub pid: Arc<Mutex<Option<u32>>>,
    pub req: DownloadRequest,
    pub dest: PathBuf,
    /// Worker-exit signal: retry/delete await this after Pause so a
    /// still-exiting worker never fights its replacement over the
    /// same .part / torrent work folder.
    pub exited: Arc<AtomicBool>,
    pub done: Arc<tokio::sync::Notify>,
}

impl DownloadControl {
    fn new(req: DownloadRequest, dest: PathBuf) -> Self {
        Self {
            cancel: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            req,
            dest,
            exited: Arc::new(AtomicBool::new(true)),
            done: Arc::new(tokio::sync::Notify::new()),
        }
    }
    async fn await_exit(&self) {
        if self.exited.load(Ordering::SeqCst) {
            return;
        }
        let _ =
            tokio::time::timeout(std::time::Duration::from_secs(15), self.done.notified()).await;
    }
}

/// Downloads survive app restart: list + request + dest persist to
/// data_dir/downloads.json; on launch they restore as Paused (or
/// their finished state) and Retry reuses the partial files.
#[derive(Clone, Serialize, Deserialize)]
struct PersistedDownload {
    item: UiDownloadItem,
    req: DownloadRequest,
    dest: String,
}

fn downloads_persist_path() -> Option<PathBuf> {
    config::data_dir().map(|d| d.join("downloads.json"))
}

async fn persist_downloads(
    downloads: &Arc<Mutex<Vec<UiDownloadItem>>>,
    controls: &Arc<Mutex<HashMap<String, DownloadControl>>>,
) {
    let Some(path) = downloads_persist_path() else {
        return;
    };
    let items = downloads.lock().await.clone();
    let ctrls = controls.lock().await;
    let persisted: Vec<PersistedDownload> = items
        .into_iter()
        .filter_map(|item| {
            ctrls.get(&item.id).map(|c| PersistedDownload {
                item,
                req: c.req.clone(),
                dest: c.dest.to_string_lossy().into_owned(),
            })
        })
        .collect();
    drop(ctrls);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string(&persisted) {
        let _ = std::fs::write(&path, json);
    }
}

async fn restore_downloads(state: &AppState) {
    {
        let list = state.downloads.lock().await;
        if !list.is_empty() {
            return;
        }
    }
    let Some(path) = downloads_persist_path() else {
        return;
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(persisted) = serde_json::from_str::<Vec<PersistedDownload>>(&text) else {
        return;
    };
    let mut list = state.downloads.lock().await;
    if !list.is_empty() {
        return;
    }
    let mut ctrls = state.download_controls.lock().await;
    for mut p in persisted {
        if p.item.status == "Downloading" {
            p.item.status = "Paused".to_string();
            p.item.bytes_per_second = 0.0;
        }
        ctrls.insert(
            p.item.id.clone(),
            DownloadControl::new(p.req, PathBuf::from(p.dest)),
        );
        list.push(p.item);
    }
}

#[derive(Clone, Serialize)]
pub struct LocalMediaFile {
    pub title: String,
    pub category: String,
    pub group: String,
    pub path: String,
    pub size_bytes: u64,
    pub modified: u64,
}

#[cfg(not(target_os = "android"))]
static DESKTOP_SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

#[cfg(not(target_os = "android"))]
pub struct DesktopPlaybackState {
    pub session_id: u64,
    pub is_mpv: bool,
    pub state_file: Option<PathBuf>,
    pub provider: String,
    pub subject_id: String,
    pub title: String,
    pub cover_url: Option<String>,
    pub stype: i64,
    pub release_year: String,
    pub season: usize,
    pub episode: usize,
    pub resume_seconds: u64,
    pub started_at: std::time::Instant,
    pub auto_next: bool,
    pub has_next: bool,
    pub running: bool,
    pub ended: bool,
    /// mpv JSON IPC endpoint for this session (None for VLC).
    pub ipc_endpoint: Option<String>,
    /// True when the bundled mpv shipped in the AppImage/exe is used.
    pub bundled_mpv: bool,
    pub next_requested: bool,
    pub last_position: u64,
    pub last_duration: u64,
}

pub struct AppState {
    pub service: Arc<MovieBoxService>,
    pub downloads: Arc<Mutex<Vec<UiDownloadItem>>>,
    pub download_controls: Arc<Mutex<HashMap<String, DownloadControl>>>,
    pub proxy: Arc<Mutex<Option<LocalStreamProxy>>>,
    /// Active in-app stream (Spike A, librqbit) — at most one at a time.
    pub torrent_stream: Arc<Mutex<Option<torrent_stream::TorrentStreamSession>>>,
    #[cfg(not(target_os = "android"))]
    pub desktop_player: Arc<std::sync::Mutex<Option<DesktopPlaybackState>>>,
}

#[derive(Serialize)]
pub struct StreamsResponse {
    pub releases: Vec<Release>,
    pub subtitles: Vec<SubtitleOption>,
    /// Cache key of the provider actually serving these releases
    /// ("moviebox" | "fourkhdhub" | "dramachi" | "addons"). May differ from
    /// the requested provider after an automatic switch.
    pub served_by: String,
    /// Provider-scoped subject id on `served_by` — the id `play_media`
    /// must use (provider IDs are not interchangeable).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub served_id: Option<String>,
    /// Provider the switch moved away from, when a switch happened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub switched_from: Option<String>,
    /// "preview_only" | "no_streams" | "preferred_unreachable", when switched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub switch_reason: Option<String>,
    /// Other providers where a match was found during the switch.
    #[serde(default)]
    pub alternatives: Vec<SwitchCandidate>,
    /// Best match scored 0.70–0.89: never auto-played; the frontend asks
    /// once inline and plays only on confirmation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_candidate: Option<SwitchCandidate>,
    /// Set when no provider has a playable full-length copy (§6 states).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_provider: Option<NoProviderInfo>,
}

#[derive(Serialize)]
pub struct UiHistoryItem {
    pub provider: String,
    pub subject_id: String,
    pub title: String,
    pub cover_url: Option<String>,
    pub stype: i64,
    pub release_year: String,
    pub season: usize,
    pub episode: usize,
    pub timestamp: u64,
    pub duration_seconds: Option<u64>,
    pub progress_seconds: u64,
    pub percent: f32,
    pub formatted_progress: String,
    pub completed: bool,
}

#[derive(Serialize)]
pub struct LiveChannelItem {
    pub id: String,
    pub name: String,
    pub group: String,
    pub logo: String,
    pub stream_url: String,
    pub playlist: String,
}

#[derive(Serialize)]
pub struct UiSettings {
    pub default_player: String,
    pub active_provider: String,
    pub download_dir: String,
    pub detected_players: Vec<String>,
    pub tv_playlists: Vec<String>,
    /// In-app update preference, persisted in config.json (see app_update).
    pub auto_update: bool,
    /// Epoch seconds of the last update check (0 = never).
    pub last_update_check: u64,
    /// Automatic provider switching (design Part 3 §5). Default ON.
    pub auto_switch: bool,
}

#[derive(Deserialize)]
pub struct PlayRequest {
    pub player: String,
    pub provider: String,
    pub subject_id: String,
    pub title: String,
    pub cover_url: Option<String>,
    pub media_type: String,
    pub year: Option<String>,
    pub season: usize,
    pub episode: usize,
    pub release: Option<Release>,
    pub direct_url: Option<String>,
    pub subtitle_url: Option<String>,
    pub resume_seconds: Option<u64>,
    #[serde(default)]
    pub next_season: Option<usize>,
    #[serde(default)]
    pub next_episode: Option<usize>,
    #[serde(default)]
    pub prev_season: Option<usize>,
    #[serde(default)]
    pub prev_episode: Option<usize>,
    #[serde(default)]
    pub auto_next: Option<bool>,
    #[serde(default)]
    pub caption_theme: Option<String>,
    #[serde(default)]
    pub brightness: Option<f32>,
    #[serde(default)]
    pub volume: Option<f32>,
    #[serde(default)]
    pub speed: Option<f32>,
    #[serde(default)]
    pub captions_enabled: Option<bool>,
    #[serde(default)]
    pub caption_size: Option<u32>,
    #[serde(default)]
    pub quality: Option<String>,
    #[serde(default)]
    pub all_releases: Option<Vec<Release>>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct DownloadRequest {
    pub provider: String,
    pub title: String,
    pub is_series: bool,
    pub season: usize,
    pub episode: usize,
    pub release: Release,
}

fn parse_provider(p: Option<&str>) -> ProviderKind {
    p.and_then(ProviderKind::parse)
        .unwrap_or(ProviderKind::MovieBox)
}

#[tauri::command]
async fn search_media(
    state: State<'_, AppState>,
    query: String,
    provider: Option<String>,
) -> Result<Vec<CatalogItem>, String> {
    let q = query.trim().to_string();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    // No provider (or "all") = the one unified search across every
    // enabled source. Home, Browse and Cmd+K all use it, so the same
    // query gives the same results everywhere.
    let unified = provider
        .as_deref()
        .map(|p| p.trim().is_empty() || p.trim().eq_ignore_ascii_case("all"))
        .unwrap_or(true);
    if unified {
        let cfg = config::load();
        let enabled = enabled_providers(&cfg);
        return state
            .service
            .search_all(&q, &enabled)
            .await
            .map_err(|e| e.user_message(ProviderKind::MovieBox));
    }
    let kind = parse_provider(provider.as_deref());
    state
        .service
        .search_typed(kind, &q, 1)
        .await
        .map_err(|e| e.user_message(kind))
}

#[tauri::command]
async fn get_homepage_catalog(
    state: State<'_, AppState>,
    tab_id: Option<String>,
    page: Option<usize>,
) -> Result<Vec<CatalogItem>, String> {
    let tab = tab_id.unwrap_or_else(|| "2".to_string());
    let pg = page.unwrap_or(1);
    let (items, _) = state.service.homepage(&tab, pg).await?;
    Ok(items)
}

/// Browse catalog for a non-MovieBox provider — whatever that provider can
/// genuinely supply, no faked rows:
/// - 4KHDHub has no catalog endpoint, but its front page (empty search) is a
///   real latest-releases listing that the existing search parser already
///   handles (verified live 2026-12-10: 18 cards).
/// - Addons: the installed catalog addons' "top" catalog (the same catalog id
///   the Addons search path already uses; Cinemeta top verified live:
///   50 movies + 50 series).
/// - Dramachi (and anything else) has no browsable catalog — its search
///   rejects an empty query by design and it exposes no homepage/trending
///   endpoint — so this returns an honest error for the UI to show instead
///   of a blank page.
#[tauri::command]
async fn get_provider_browse_catalog(
    state: State<'_, AppState>,
    provider: String,
) -> Result<Vec<CatalogItem>, String> {
    let kind = parse_provider(Some(&provider));
    match kind {
        ProviderKind::MovieBox => {
            let (items, _) = state.service.homepage("2", 1).await?;
            Ok(items)
        }
        ProviderKind::FourKHdHub => state
            .service
            .search_typed(kind, "", 1)
            .await
            .map_err(|e| e.user_message(kind)),
        ProviderKind::Addons => {
            let catalog_addons: Vec<_> = config::load_addons()
                .into_iter()
                .filter(|a| a.enabled && a.provides_catalog)
                .collect();
            if catalog_addons.is_empty() {
                return Err(
                    "No catalog addon enabled — install Cinemeta from Settings to browse Stremio."
                        .to_string(),
                );
            }
            let mut combined: Vec<CatalogItem> = Vec::new();
            let mut seen = std::collections::HashSet::new();
            for addon in &catalog_addons {
                for r#type in ["movie", "series"] {
                    if let Ok(items) = state
                        .service
                        .fetch_addon_catalog(&addon.manifest_url, r#type, "top")
                        .await
                    {
                        for item in items {
                            if seen.insert(item.id.clone()) {
                                combined.push(item);
                            }
                        }
                    }
                }
            }
            if combined.is_empty() {
                return Err(
                    "Could not load the Stremio catalog — check the connection and try again."
                        .to_string(),
                );
            }
            Ok(combined)
        }
        _ => Err(format!(
            "Browse isn't available for {} yet — use Search, or switch provider to MovieBox.",
            kind.label()
        )),
    }
}

/// Merged Browse feed: every enabled provider together, balanced
/// round-robin, duplicates merged into one card. `anime` selects each
/// provider's real anime source (Dramachi category filter, 4KHDHub
/// ANIME category, Cinemeta genre=Animation, MovieBox genre-verified
/// homepage subjects). Opening a card loads all sources as usual.
#[tauri::command]
async fn get_merged_browse_catalog(
    state: State<'_, AppState>,
    page: Option<usize>,
    anime: Option<bool>,
) -> Result<Vec<CatalogItem>, String> {
    let cfg = config::load();
    let enabled = enabled_providers(&cfg);
    state
        .service
        .merged_browse_catalog(&enabled, page.unwrap_or(1), anime.unwrap_or(false))
        .await
        .map_err(|e| e.user_message(ProviderKind::MovieBox))
}

#[tauri::command]
async fn get_media_details(
    state: State<'_, AppState>,
    provider: String,
    id: String,
) -> Result<MediaDetails, String> {
    let kind = parse_provider(Some(&provider));
    state
        .service
        .details_typed(kind, &id)
        .await
        .map_err(|e| e.user_message(kind))
}

/// Providers the user has enabled in config — reused as the auto-switch
/// inclusion list (design §5). A disabled provider is never tried
/// automatically. BDIX is never included: Bangladesh-only, unreachable
/// from India.
fn enabled_providers(cfg: &config::Config) -> Vec<ProviderKind> {
    let mut out = Vec::new();
    if cfg.moviebox_enabled {
        out.push(ProviderKind::MovieBox);
    }
    if cfg.fourkhdhub_enabled {
        out.push(ProviderKind::FourKHdHub);
    }
    if cfg.dramachi_enabled {
        out.push(ProviderKind::Dramachi);
    }
    if cfg.addons_enabled {
        out.push(ProviderKind::Addons);
    }
    out
}

fn parse_media_type(value: Option<&str>) -> Option<MediaType> {
    match value?.trim().to_ascii_lowercase().as_str() {
        "series" | "tv" | "show" => Some(MediaType::Series),
        "movie" | "film" => Some(MediaType::Movie),
        _ => None,
    }
}

fn switch_reason_str(reason: SwitchReason) -> &'static str {
    match reason {
        SwitchReason::PreviewOnly => "preview_only",
        SwitchReason::NoStreams => "no_streams",
        SwitchReason::PreferredUnreachable => "preferred_unreachable",
    }
}

fn empty_streams_response(served_by: ProviderKind, served_id: String) -> StreamsResponse {
    StreamsResponse {
        releases: Vec::new(),
        subtitles: Vec::new(),
        served_by: served_by.cache_key().to_string(),
        served_id: Some(served_id),
        switched_from: None,
        switch_reason: None,
        alternatives: Vec::new(),
        pending_candidate: None,
        no_provider: None,
    }
}

/// Turn a `SwitchOutcome` into the frontend's `StreamsResponse`, fetching
/// MovieBox subtitles only when MovieBox is still the serving provider.
/// A switched title gets no subtitles in v1 — the drawer discloses that
/// instead of hiding it (design §7b).
async fn streams_response_from_outcome(
    state: &AppState,
    outcome: SwitchOutcome,
    preferred: ProviderKind,
    preferred_id: &str,
    sibling_ids: &[String],
    season: usize,
    episode: usize,
) -> StreamsResponse {
    match outcome {
        SwitchOutcome::Stayed { releases } => {
            let mut subtitles = Vec::new();
            if preferred == ProviderKind::MovieBox {
                let rid = releases
                    .iter()
                    .find_map(|r| r.resource_id.as_deref())
                    .unwrap_or("");
                if let Ok(caps) = state
                    .service
                    .get_ext_captions(preferred_id, rid, sibling_ids, season, episode)
                    .await
                {
                    subtitles = caps;
                }
            }
            StreamsResponse {
                releases,
                subtitles,
                served_by: preferred.cache_key().to_string(),
                served_id: Some(preferred_id.to_string()),
                switched_from: None,
                switch_reason: None,
                alternatives: Vec::new(),
                pending_candidate: None,
                no_provider: None,
            }
        }
        SwitchOutcome::Switched {
            candidate,
            reason,
            alternatives,
        } => StreamsResponse {
            releases: candidate.releases,
            subtitles: Vec::new(),
            served_by: candidate.provider.cache_key().to_string(),
            served_id: Some(candidate.details.id.value),
            switched_from: Some(preferred.cache_key().to_string()),
            switch_reason: Some(switch_reason_str(reason).to_string()),
            alternatives,
            pending_candidate: None,
            no_provider: None,
        },
        SwitchOutcome::NeedsConfirmation {
            candidate,
            alternatives,
        } => {
            // Nothing playable yet — the frontend asks once inline.
            let mut resp = empty_streams_response(preferred, preferred_id.to_string());
            resp.pending_candidate = Some(candidate);
            resp.alternatives = alternatives;
            resp
        }
        SwitchOutcome::NotFound {
            info,
            preview_releases,
        } => {
            // The preview releases ride along so the frontend can offer
            // "Play the 15-min preview anyway" (§6, preview-only case).
            let mut resp = empty_streams_response(preferred, preferred_id.to_string());
            resp.releases = preview_releases;
            resp.no_provider = Some(info);
            resp
        }
    }
}

#[tauri::command]
async fn get_episode_streams(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    provider: String,
    id: String,
    season: usize,
    episode: usize,
    sibling_ids: Vec<String>,
    title: Option<String>,
    year: Option<String>,
    media_type: Option<String>,
    auto_switch: Option<bool>,
) -> Result<StreamsResponse, String> {
    let kind = parse_provider(Some(&provider));
    let cfg = config::load();
    let want_switch = auto_switch.unwrap_or(cfg.auto_switch);
    if want_switch {
        if let (Some(title), Some(media)) =
            (title.as_deref(), parse_media_type(media_type.as_deref()))
        {
            let year_num = year.as_deref().and_then(|y| parse_year(Some(y)));
            let pinned = cfg
                .provider_pins
                .get(&pin_key(title, year_num, media))
                .copied();
            let enabled = enabled_providers(&cfg);
            // Live progress for the inline status line (§4): the trigger
            // event carries the §1 reason, then one event per provider
            // attempt ("Checking Dramachi…").
            let app_clone = app.clone();
            let progress: SwitchProgressCallback = std::sync::Arc::new(move |p| match p {
                SwitchProgress::Trigger { reason } => {
                    let _ = app_clone.emit(
                        "provider-switch-trigger",
                        serde_json::json!({
                            "reason": switch_reason_str(reason),
                            "from": kind.cache_key(),
                        }),
                    );
                }
                SwitchProgress::Trying(provider) => {
                    let _ = app_clone.emit("provider-switch-progress", provider.cache_key());
                }
            });
            let outcome = state
                .service
                .resolve_playable_source(
                    title,
                    year_num,
                    media,
                    season,
                    episode,
                    kind,
                    &id,
                    &enabled,
                    pinned,
                    Some(progress),
                )
                .await;
            return Ok(streams_response_from_outcome(
                &state,
                outcome,
                kind,
                &id,
                &sibling_ids,
                season,
                episode,
            )
            .await);
        }
    }

    // Auto-switch off (or no title context): today's behaviour exactly,
    // single provider, plus the serving-provider metadata.
    let releases = state
        .service
        .episode_streams_typed(kind, &id, season, episode)
        .await
        .map_err(|e| e.user_message(kind))?;

    let mut subtitles = Vec::new();
    if kind == ProviderKind::MovieBox {
        let rid = releases
            .iter()
            .find_map(|r| r.resource_id.as_deref())
            .unwrap_or("");
        if let Ok(caps) = state
            .service
            .get_ext_captions(&id, rid, &sibling_ids, season, episode)
            .await
        {
            subtitles = caps;
        }
    }

    Ok(StreamsResponse {
        releases,
        subtitles,
        served_by: kind.cache_key().to_string(),
        served_id: Some(id),
        switched_from: None,
        switch_reason: None,
        alternatives: Vec::new(),
        pending_candidate: None,
        no_provider: None,
    })
}

/// All matches for a title across the fallback providers, without
/// auto-playing anything — the drawer's "Also available on" section and the
/// manual "Try another provider" button (design §5, §8 step 2).
#[tauri::command]
async fn find_alternatives(
    state: State<'_, AppState>,
    title: String,
    year: Option<String>,
    media_type: Option<String>,
    season: usize,
    episode: usize,
) -> Result<Vec<SwitchCandidate>, String> {
    let cfg = config::load();
    let media = parse_media_type(media_type.as_deref()).unwrap_or(MediaType::Movie);
    let year_num = year.as_deref().and_then(|y| parse_year(Some(y)));
    let enabled = enabled_providers(&cfg);
    Ok(state
        .service
        .find_alternatives(&title, year_num, media, season, episode, &enabled)
        .await)
}

/// Per-title provider pin ("Always use X for this title", design §5).
/// Stored in config, keyed by normalised title + year + type.
#[tauri::command]
fn set_provider_pin(
    title: String,
    year: Option<String>,
    media_type: Option<String>,
    provider: String,
) -> Result<(), String> {
    let media = parse_media_type(media_type.as_deref()).unwrap_or(MediaType::Movie);
    let year_num = year.as_deref().and_then(|y| parse_year(Some(y)));
    let key = pin_key(&title, year_num, media);
    let kind = parse_provider(Some(&provider));
    config::update(|cfg| {
        cfg.provider_pins.insert(key, kind);
    });
    Ok(())
}

#[tauri::command]
fn clear_provider_pin(
    title: String,
    year: Option<String>,
    media_type: Option<String>,
) -> Result<(), String> {
    let media = parse_media_type(media_type.as_deref()).unwrap_or(MediaType::Movie);
    let year_num = year.as_deref().and_then(|y| parse_year(Some(y)));
    let key = pin_key(&title, year_num, media);
    config::update(|cfg| {
        cfg.provider_pins.remove(&key);
    });
    Ok(())
}

#[tauri::command]
fn get_provider_pin(
    title: String,
    year: Option<String>,
    media_type: Option<String>,
) -> Result<Option<String>, String> {
    let cfg = config::load();
    let media = parse_media_type(media_type.as_deref()).unwrap_or(MediaType::Movie);
    let year_num = year.as_deref().and_then(|y| parse_year(Some(y)));
    Ok(cfg
        .provider_pins
        .get(&pin_key(&title, year_num, media))
        .map(|k| k.cache_key().to_string()))
}
// --- Chunk 3: Stremio addon presets, debrid keys, magnet intents ---------
// There is no in-app addon installer beyond this: addons used to be
// hand-edited into addons_config.json. These commands are the installer.
// The debrid key lives ONLY inside the manifest URL in addons_config.json:
// it is never logged, never toasted, and never sent to the frontend —
// UiAddon carries only the provider segment (e.g. "realdebid"), never the
// key itself.

#[derive(Clone, Serialize)]
pub struct UiAddon {
    pub manifest_url: String,
    pub name: String,
    pub version: Option<String>,
    pub description: Option<String>,
    pub enabled: bool,
    pub provides_stream: bool,
    pub provides_catalog: bool,
    pub provides_meta: bool,
    /// Debrid provider embedded in the manifest URL, if any. Key never included.
    pub debrid_provider: Option<String>,
    pub is_core: bool,
}

fn ui_addon(addon: &InstalledAddon) -> UiAddon {
    UiAddon {
        manifest_url: addon.manifest_url.clone(),
        name: addon.name.clone(),
        version: addon.version.clone(),
        description: addon.description.clone(),
        enabled: addon.enabled,
        provides_stream: addon.provides_stream,
        provides_catalog: addon.provides_catalog,
        provides_meta: addon.provides_meta,
        debrid_provider: debrid_provider_of(&addon.manifest_url).map(str::to_string),
        is_core: addon.is_core(),
    }
}

fn ui_addons() -> Vec<UiAddon> {
    config::load_addons().iter().map(ui_addon).collect()
}

#[tauri::command]
fn get_addons() -> Vec<UiAddon> {
    ui_addons()
}

#[tauri::command]
async fn install_addon_preset(
    state: State<'_, AppState>,
    preset: String,
) -> Result<Vec<UiAddon>, String> {
    let preset = addon_preset(&preset).ok_or_else(|| format!("Unknown addon preset: {preset}"))?;
    let manifest_url = AddonClient::normalize_manifest_url(preset.manifest_url);
    let mut addons = config::load_addons();
    // Idempotent: already installed (with or without a debrid segment) is
    // not an error and never duplicates the entry.
    if addons.iter().any(|a| {
        AddonClient::normalize_manifest_url(&a.manifest_url) == manifest_url
            || strip_debrid_segment(&AddonClient::normalize_manifest_url(&a.manifest_url))
                == manifest_url
    }) {
        return Ok(ui_addons());
    }
    let manifest = state
        .service
        .addon_client
        .fetch_manifest(&manifest_url)
        .await
        .map_err(|e| format!("Could not reach the {} manifest: {e}", preset.name))?;
    let installed = InstalledAddon::from_manifest(manifest_url, &manifest);
    addons.push(installed);
    config::save_addons(&addons);
    Ok(ui_addons())
}

#[tauri::command]
fn set_addon_debrid(
    manifest_url: String,
    provider: String,
    key: String,
) -> Result<Vec<UiAddon>, String> {
    // NOTE: `key` is secret. Nothing in this function logs it, and the
    // rebuilt manifest URL (which embeds it) is never logged either.
    let normalized = AddonClient::normalize_manifest_url(&manifest_url);
    let mut addons = config::load_addons();
    let Some(addon) = addons
        .iter_mut()
        .find(|a| AddonClient::normalize_manifest_url(&a.manifest_url) == normalized)
    else {
        return Err("Addon is not installed".to_string());
    };
    let new_url = if key.trim().is_empty() {
        strip_debrid_segment(&addon.manifest_url)
    } else {
        build_debrid_manifest_url(&addon.manifest_url, &provider, &key)?
    };
    addon.manifest_url = AddonClient::normalize_manifest_url(&new_url);
    config::save_addons(&addons);
    Ok(ui_addons())
}

#[tauri::command]
fn remove_addon(manifest_url: String) -> Result<Vec<UiAddon>, String> {
    let normalized = AddonClient::normalize_manifest_url(&manifest_url);
    let mut addons = config::load_addons();
    if addons
        .iter()
        .any(|a| AddonClient::normalize_manifest_url(&a.manifest_url) == normalized && a.is_core())
    {
        return Err("The built-in Cinemeta addon cannot be removed".to_string());
    }
    let before = addons.len();
    addons.retain(|a| AddonClient::normalize_manifest_url(&a.manifest_url) != normalized);
    if addons.len() == before {
        return Err("Addon is not installed".to_string());
    }
    config::save_addons(&addons);
    Ok(ui_addons())
}

#[tauri::command]
async fn open_magnet(app: tauri::AppHandle, magnet_uri: String) -> Result<String, String> {
    let magnet = magnet_uri.trim().to_string();
    if !magnet.starts_with("magnet:?xt=urn:btih:") {
        return Err("Not a magnet link".to_string());
    }
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<AndroidPlayerHandle<tauri::Wry>>();
        let payload = serde_json::json!({ "magnetUri": magnet });
        let res: serde_json::Value = handle
            .0
            .run_mobile_plugin("openMagnet", payload)
            .map_err(|e| format!("Failed to open magnet link: {e}"))?;
        match res.get("status").and_then(|v: &serde_json::Value| v.as_str()) {
            Some("launched") => Ok(res
                .get("message")
                .and_then(|v: &serde_json::Value| v.as_str())
                .unwrap_or("Opened in torrent app")
                .to_string()),
            Some("no_app") => Err(
                "No torrent app installed — install one, or add a debrid key to play inside the app"
                    .to_string(),
            ),
            _ => Err(res
                .get("message")
                .and_then(|v: &serde_json::Value| v.as_str())
                .unwrap_or("Could not open magnet link")
                .to_string()),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        // Desktop: hand the magnet to the OS handler (the user's torrent
        // client, if one is installed). open::that fails when nothing
        // handles the scheme — that is the graceful "no app" case.
        moviebox_tui::net::open_external_url(&magnet).map_err(|_| {
            "No torrent app installed — install one, or add a debrid key to play inside the app"
                .to_string()
        })?;
        Ok("Opened magnet link in torrent app".to_string())
    }
}

// Bug 4: open an https link outside the app (e.g. the Play Store page for
// a torrent app). Android goes through the PlayerPlugin intent — the `open`
// crate would try xdg-open, which does not exist on Android.
#[tauri::command]
async fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let url = url.trim().to_string();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Only http(s) links can be opened".to_string());
    }
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<AndroidPlayerHandle<tauri::Wry>>();
        let payload = serde_json::json!({ "url": url });
        handle
            .0
            .run_mobile_plugin::<()>("openUrl", payload)
            .map_err(|e| format!("Could not open link: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        moviebox_tui::net::open_external_url(&url).map_err(|e| format!("Could not open link: {e}"))
    }
}

#[tauri::command]
async fn play_media(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    req: PlayRequest,
) -> Result<String, String> {
    let kind = parse_provider(Some(&req.provider));
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut max_height: Option<u64> = None;

    let stream_url = if let Some(direct) = req.direct_url {
        direct
    } else if let Some(release) = req.release {
        max_height = Some(release.resolution_u64()).filter(|&h| h > 0);
        if release.provider == ProviderKind::FourKHdHub {
            let client = state
                .service
                .fourk_client
                .as_ref()
                .ok_or_else(|| "4KHDHub unavailable".to_string())?;
            let resolved = client
                .resolve_release(&release, ResolutionIntent::Playback)
                .await
                .map_err(|e| e.user_message())?;
            headers = resolved.headers;
            resolved.url
        } else {
            let mirror = release
                .mirrors
                .first()
                .ok_or_else(|| "No playable mirror found for release".to_string())?;
            headers = mirror.headers.clone();
            mirror.resolver_url.clone()
        }
    } else {
        return Err("No stream URL or release provided".to_string());
    };

    // A magnet is not a playable URL: never feed one to ExoPlayer (Android)
    // or MPV/VLC (desktop). Torrent releases go through `open_magnet`.
    if stream_url.starts_with("magnet:") {
        return Err(
            "This is a torrent stream — open it in a torrent app instead of the built-in player"
                .to_string(),
        );
    }

    #[cfg(target_os = "android")]
    {
        let _ = max_height;
        let display_title = if req.season > 0 && req.episode > 0 {
            format!("{} · S{:02}E{:02}", req.title, req.season, req.episode)
        } else {
            req.title.clone()
        };
        let is_local = stream_url.starts_with('/');
        let (launch_url, launch_sub) = if !is_local && !headers.is_empty() {
            let proxy = {
                let mut guard = state.proxy.lock().await;
                if guard.is_none() {
                    *guard = Some(LocalStreamProxy::start().await?);
                }
                guard.clone().ok_or("Stream proxy unavailable")?
            };
            let (proxied_url, proxied_sub) = proxy
                .register(StreamEntry {
                    url: stream_url.clone(),
                    headers: headers.clone(),
                    subtitle_url: req.subtitle_url.clone(),
                })
                .await;
            (proxied_url, proxied_sub.or(req.subtitle_url.clone()))
        } else {
            (stream_url.clone(), req.subtitle_url.clone())
        };
        let mut flat_headers: Vec<String> = Vec::with_capacity(headers.len() * 2);
        for (k, v) in &headers {
            flat_headers.push(k.clone());
            flat_headers.push(v.clone());
        }
        let mut quality_opts: Vec<serde_json::Value> = Vec::new();
        let mut seen_labels = std::collections::HashSet::new();
        if let Some(all_rels) = req.all_releases.as_ref() {
            for rel in all_rels {
                if rel.provider == ProviderKind::FourKHdHub {
                    continue;
                }
                // Magnets must never reach ExoPlayer — not as the played
                // stream and not as a quality option either.
                if rel.is_torrent() {
                    continue;
                }
                let Some(mirror) = rel.mirrors.first() else {
                    continue;
                };
                let r_url = mirror.resolver_url.clone();
                let base_label = rel
                    .quality
                    .clone()
                    .filter(|q| !q.trim().is_empty())
                    .unwrap_or_else(|| {
                        let h = rel.resolution_u64();
                        if h > 0 {
                            format!("{h}p")
                        } else {
                            "Auto".to_string()
                        }
                    });
                // A preview MPD and a full stream share the same base quality
                // (e.g. "1080p"); Release::is_preview() is the single
                // definition that tells them apart, so carry it in the label
                // and as an explicit flag.
                let is_preview = rel.is_preview();
                let label = if is_preview {
                    format!("{base_label} (Preview)")
                } else {
                    base_label
                };
                if !seen_labels.insert(label.clone()) {
                    continue;
                }
                let r_headers = &mirror.headers;
                let r_local = r_url.starts_with('/');
                let r_proxy_url = if !r_local && !r_headers.is_empty() {
                    let proxy = {
                        let mut guard = state.proxy.lock().await;
                        if guard.is_none() {
                            *guard = Some(LocalStreamProxy::start().await?);
                        }
                        guard.clone().ok_or("Stream proxy unavailable")?
                    };
                    let (p_url, _) = proxy
                        .register(StreamEntry {
                            url: r_url.clone(),
                            headers: r_headers.clone(),
                            subtitle_url: req.subtitle_url.clone(),
                        })
                        .await;
                    p_url
                } else {
                    r_url.clone()
                };
                let mut r_flat: Vec<String> = Vec::with_capacity(r_headers.len() * 2);
                for (k, v) in r_headers {
                    r_flat.push(k.clone());
                    r_flat.push(v.clone());
                }
                quality_opts.push(serde_json::json!({
                    "label": label,
                    "url": r_url,
                    "proxyUrl": r_proxy_url,
                    "headers": r_flat,
                    "isLocal": r_local,
                    "isPreview": is_preview,
                }));
            }
        }
        let quality_options_json = if quality_opts.is_empty() {
            None
        } else {
            serde_json::to_string(&quality_opts).ok()
        };
        let handle = app.state::<AndroidPlayerHandle<tauri::Wry>>();
        let payload = serde_json::json!({
            "url": launch_url,
            "directUrl": stream_url,
            "title": display_title,
            "player": req.player,
            "subtitleUrl": launch_sub,
            "directSubtitleUrl": req.subtitle_url,
            "headers": flat_headers,
            "isLocal": is_local,
            "resumeSeconds": req.resume_seconds,
            "nextSeason": req.next_season,
            "nextEpisode": req.next_episode,
            "prevSeason": req.prev_season,
            "prevEpisode": req.prev_episode,
            "autoNext": req.auto_next,
            "captionTheme": req.caption_theme,
            "captionsEnabled": req.captions_enabled,
            "captionSize": req.caption_size,
            "brightness": req.brightness,
            "volume": req.volume,
            "speed": req.speed,
            "quality": req.quality,
            "qualityOptions": quality_options_json,
        });
        let resp: serde_json::Value = handle
            .0
            .run_mobile_plugin("launchPlayer", payload)
            .map_err(|e| format!("Failed to launch Android player: {e}"))?;
        let launch_msg = resp
            .get("message")
            .and_then(|v: &serde_json::Value| v.as_str())
            .unwrap_or("Opened in Android player")
            .to_string();

        if !req.subject_id.is_empty() && req.provider != "live" {
            let mut hist = HistoryManager::new();
            let stype = if req.media_type.eq_ignore_ascii_case("series") {
                2
            } else {
                1
            };
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let initial_pos = req.resume_seconds.unwrap_or(0);
            let entry = WatchHistoryItem {
                provider: kind.cache_key().to_string(),
                subject_id: req.subject_id,
                title: req.title,
                cover_url: req.cover_url,
                stype,
                release_year: req.year.unwrap_or_default(),
                season: req.season,
                episode: req.episode,
                timestamp: now,
                duration_seconds: None,
                progress_seconds: initial_pos,
                completed: false,
                stream_filename: None,
            };
            hist.record_start(&entry, initial_pos);
            hist.save();
        }
        return Ok(launch_msg);
    }

    #[cfg(not(target_os = "android"))]
    {
        let subtitle_path = if let Some(sub_url) = req.subtitle_url.as_deref() {
            if !sub_url.is_empty() {
                state
                    .service
                    .download_subtitle_file(sub_url, &headers, Some(&req.title))
                    .await
                    .ok()
                    .map(|p| p.to_string_lossy().into_owned())
            } else {
                None
            }
        } else {
            None
        };

        // Phase 1 embedded desktop player: prefer the mpv binary
        // bundled inside the AppImage/exe (staged into Tauri resources
        // by desktop-release.yml); fall back to system mpv/vlc when it
        // is absent. Pointing MOVIEBOX_MPV_PATH at it makes the core
        // player detection/command code use it everywhere.
        let bundled_mpv = mpv_ipc::bundled_mpv_path(app.path().resource_dir().ok());
        if let Some(ref bundled) = bundled_mpv {
            unsafe {
                std::env::set_var("MOVIEBOX_MPV_PATH", bundled);
            }
            player::clear_cached_player_executables();
        }
        let using_bundled_mpv = bundled_mpv.is_some();

        // Desktop supports MPV and VLC natively. Pick the requested one (if installed),
        // route DASH (.mpd) streams to MPV, or fall back when unparseable.
        let mut detected = player::detect();
        if detected.is_empty() {
            player::clear_cached_player_executables();
            detected = player::detect();
        }
        let requested_kind = match PlayerKind::parse(&req.player) {
            Some(kind @ (PlayerKind::Mpv | PlayerKind::Vlc | PlayerKind::Iina)) => kind,
            _ => detected
                .iter()
                .copied()
                .find(|k| *k == PlayerKind::Mpv || *k == PlayerKind::Vlc)
                .ok_or_else(|| "No supported media player (mpv or vlc) detected".to_string())?,
        };
        let mut routed_dash = false;
        let player_kind = if requested_kind == PlayerKind::Vlc && player::is_dash_url(&stream_url) {
            if detected.contains(&PlayerKind::Mpv) {
                routed_dash = true;
                PlayerKind::Mpv
            } else {
                return Err(
                    "DASH (.mpd) streams require MPV; VLC cannot play MPEG-DASH".to_string()
                );
            }
        } else if !detected.contains(&requested_kind) {
            player::clear_cached_player_executables();
            detected = player::detect();
            if !detected.contains(&requested_kind) {
                let avail = if detected.is_empty() {
                    "none".to_string()
                } else {
                    detected
                        .iter()
                        .filter(|k| {
                            matches!(k, PlayerKind::Mpv | PlayerKind::Vlc | PlayerKind::Iina)
                        })
                        .map(|k| k.label())
                        .collect::<Vec<_>>()
                        .join(", ")
                };
                return Err(format!(
                    "{} is not installed (detected: {avail})",
                    requested_kind.label()
                ));
            }
            requested_kind
        } else {
            requested_kind
        };

        // VLC CLI cannot forward arbitrary custom HTTP headers cleanly across
        // platforms; route non-local header-protected streams through LocalStreamProxy.
        let (launch_url, launch_headers) = if player_kind == PlayerKind::Vlc
            && !headers.is_empty()
            && !stream_url.starts_with('/')
        {
            let proxy = {
                let mut guard = state.proxy.lock().await;
                if guard.is_none() {
                    *guard = Some(LocalStreamProxy::start().await?);
                }
                guard.clone().ok_or("Stream proxy unavailable")?
            };
            let (proxied_url, _) = proxy
                .register(StreamEntry {
                    url: stream_url.clone(),
                    headers: headers.clone(),
                    subtitle_url: req.subtitle_url.clone(),
                })
                .await;
            (proxied_url, Vec::new())
        } else {
            (stream_url.clone(), headers.clone())
        };

        let tracker_args = if !req.subject_id.is_empty() && req.provider != "live" {
            Some((
                kind.cache_key(),
                req.subject_id.as_str(),
                req.season,
                req.episode,
            ))
        } else {
            None
        };
        let state_file = if player_kind == PlayerKind::Mpv {
            tracker_args.and_then(|(p, id, se, ep)| player::tracker::state_file_path(p, id, se, ep))
        } else {
            None
        };

        let cfg = config::load();
        let display_title = if req.season > 0 && req.episode > 0 {
            format!("{} · S{:02}E{:02}", req.title, req.season, req.episode)
        } else {
            req.title.clone()
        };
        let vol = req.volume.unwrap_or(cfg.player_volume).clamp(0.0, 1.5);
        let speed = req.speed.unwrap_or(cfg.playback_speed).clamp(0.25, 4.0);
        let captions_on = req.captions_enabled.unwrap_or(cfg.captions_enabled);

        let session_id = DESKTOP_SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
        let ipc_endpoint = if player_kind == PlayerKind::Mpv {
            Some(mpv_ipc::ipc_endpoint(session_id))
        } else {
            None
        };
        // mpv options MUST come before the media URL (after it, mpv
        // treats them as playlist entries and IPC never starts —
        // verified against mpv 0.37), so they go through
        // command_with_extra_args instead of cmd.arg after the fact.
        let mut extra_mpv_args: Vec<String> = Vec::new();
        if player_kind == PlayerKind::Mpv {
            if let Some(ref endpoint) = ipc_endpoint {
                // JSON IPC: our UI drives audio/captions/volume/seek
                // and reads real track-list + position from mpv.
                extra_mpv_args.push(format!("--input-ipc-server={endpoint}"));
            }
            // Hindi first, like the Android player; mpv falls back to
            // the file default when no Hindi track exists.
            extra_mpv_args.push("--alang=hin,hi,eng,en".to_string());
            extra_mpv_args.push(format!("--force-media-title={display_title}"));
            let vol_pct = (vol * 100.0).round() as i32;
            extra_mpv_args.push(format!("--volume={vol_pct}"));
            if (speed - 1.0).abs() > 0.01 {
                extra_mpv_args.push(format!("--speed={speed:.2}"));
            }
            if !captions_on {
                extra_mpv_args.push("--sub-visibility=no".to_string());
            }
        }
        let mut cmd = player::command_with_extra_args(
            player_kind,
            &launch_url,
            subtitle_path.as_deref(),
            &launch_headers,
            None,
            req.resume_seconds,
            tracker_args,
            max_height,
            &extra_mpv_args,
        );
        if player_kind == PlayerKind::Vlc {
            cmd.arg(format!("--meta-title={display_title}"));
            cmd.arg(format!("--gain={vol:.2}"));
            if (speed - 1.0).abs() > 0.01 {
                cmd.arg(format!("--rate={speed:.2}"));
            }
            if !captions_on {
                cmd.arg("--no-spu");
            }
        }

        player::configure_detached_process(&mut cmd);
        if using_bundled_mpv && player_kind == PlayerKind::Mpv {
            // Bundled mpv lives inside the AppDir/install dir: it NEEDS
            // its own library path (opposite of the system player).
            // Prepend <mpv_dir>/lib so bundled FFmpeg/libass win, while
            // host GL/X11/Wayland/audio libs still resolve from the
            // system (they are deliberately not bundled).
            if let Some(ref bundled) = bundled_mpv {
                if let Some(dir) = bundled.parent() {
                    let lib_dir = dir.join("lib");
                    if lib_dir.is_dir() {
                        let existing = std::env::var("LD_LIBRARY_PATH").unwrap_or_default();
                        let value = if existing.is_empty() {
                            lib_dir.to_string_lossy().into_owned()
                        } else {
                            format!("{}:{existing}", lib_dir.to_string_lossy())
                        };
                        cmd.env("LD_LIBRARY_PATH", value);
                    }
                    cmd.env("MOVIEBOX_BUNDLED_MPV_DIR", dir);
                }
            }
            cmd.env_remove("LD_PRELOAD");
        } else {
            // System player: AppImage library paths break it, strip them.
            for var in [
                "LD_LIBRARY_PATH",
                "LD_PRELOAD",
                "APPIMAGE",
                "APPDIR",
                "OWD",
                "GST_PLUGIN_PATH",
                "GST_PLUGIN_SYSTEM_PATH",
                "QT_PLUGIN_PATH",
            ] {
                cmd.env_remove(var);
            }
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to launch {}: {e}", player_kind.label()))?;

        // Persist playback start to watch history
        let stype = if req.media_type.eq_ignore_ascii_case("series") {
            2
        } else {
            1
        };
        let release_year = req.year.unwrap_or_default();
        let initial_pos = req.resume_seconds.unwrap_or(0);
        if !req.subject_id.is_empty() && req.provider != "live" {
            let mut hist = HistoryManager::new();
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let entry = WatchHistoryItem {
                provider: kind.cache_key().to_string(),
                subject_id: req.subject_id.clone(),
                title: req.title.clone(),
                cover_url: req.cover_url.clone(),
                stype,
                release_year: release_year.clone(),
                season: req.season,
                episode: req.episode,
                timestamp: now,
                duration_seconds: None,
                progress_seconds: initial_pos,
                completed: false,
                stream_filename: None,
            };
            hist.record_start(&entry, initial_pos);
            hist.save();
        }

        let auto_next = req.auto_next.unwrap_or(cfg.auto_next);
        let has_next = req.next_season.is_some() && req.next_episode.is_some();
        let is_mpv = player_kind == PlayerKind::Mpv;
        let state_file_wait = state_file.clone();
        let provider_key = kind.cache_key().to_string();
        let subject_id_wait = req.subject_id.clone();
        let title_wait = req.title.clone();
        let cover_wait = req.cover_url.clone();
        let year_wait = release_year;
        let season_wait = req.season;
        let episode_wait = req.episode;
        let started_at = std::time::Instant::now();

        if let Ok(mut guard) = state.desktop_player.lock() {
            *guard = Some(DesktopPlaybackState {
                session_id,
                is_mpv,
                state_file,
                provider: provider_key.clone(),
                subject_id: subject_id_wait.clone(),
                title: title_wait.clone(),
                cover_url: cover_wait.clone(),
                stype,
                release_year: year_wait.clone(),
                season: season_wait,
                episode: episode_wait,
                resume_seconds: initial_pos,
                started_at,
                auto_next,
                has_next,
                running: true,
                ended: false,
                ipc_endpoint: ipc_endpoint.clone(),
                bundled_mpv: using_bundled_mpv && player_kind == PlayerKind::Mpv,
                next_requested: false,
                last_position: initial_pos,
                last_duration: 0,
            });
        }

        let desktop_player_arc = Arc::clone(&state.desktop_player);
        std::thread::spawn(move || {
            let status = child.wait();
            let elapsed = started_at.elapsed().as_secs();
            let mut mpv_completed = false;
            let mut final_pos = initial_pos;
            let mut final_dur: u64 = 0;

            if is_mpv {
                if let Some(ref sf) = state_file_wait {
                    if let Ok(raw) = std::fs::read_to_string(sf) {
                        if let Ok(st) = serde_json::from_str::<
                            moviebox_tui::history::PendingPlaybackState,
                        >(&raw)
                        {
                            mpv_completed = st.completed;
                            final_pos = st.progress_seconds;
                            final_dur = st.duration_seconds.unwrap_or(0);
                        }
                    }
                }
                let mut hist = HistoryManager::new();
                hist.reconcile_pending_playback_states();
            } else if status.as_ref().is_ok_and(|s| s.success())
                && elapsed >= 15
                && !subject_id_wait.is_empty()
                && provider_key != "live"
            {
                final_pos = initial_pos.saturating_add(elapsed);
                let mut hist = HistoryManager::new();
                if let Some(existing) = hist
                    .get_item(
                        &provider_key,
                        &subject_id_wait,
                        season_wait,
                        episode_wait,
                        Some(&title_wait),
                    )
                    .cloned()
                {
                    let completed = existing
                        .duration_seconds
                        .is_some_and(|d| d > 0 && final_pos as f64 >= d as f64 * 0.9);
                    hist.update_progress(existing, final_pos, None, completed);
                    hist.save();
                } else {
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_secs();
                    let entry = WatchHistoryItem {
                        provider: provider_key,
                        subject_id: subject_id_wait,
                        title: title_wait,
                        cover_url: cover_wait,
                        stype,
                        release_year: year_wait,
                        season: season_wait,
                        episode: episode_wait,
                        timestamp: now,
                        duration_seconds: None,
                        progress_seconds: final_pos,
                        completed: false,
                        stream_filename: None,
                    };
                    hist.record_start(&entry, final_pos);
                    hist.save();
                }
            }

            if let Ok(mut guard) = desktop_player_arc.lock() {
                if let Some(sess) = guard.as_mut() {
                    if sess.session_id == session_id {
                        sess.running = false;
                        sess.ended = true;
                        sess.last_position = final_pos;
                        if final_dur > 0 {
                            sess.last_duration = final_dur;
                        }
                        if mpv_completed && sess.auto_next && sess.has_next {
                            sess.next_requested = true;
                        }
                    }
                }
            }
        });

        if routed_dash {
            Ok(format!("Launched MPV (DASH stream) for {}", req.title))
        } else {
            Ok(format!(
                "Launched {} for {}",
                player_kind.label(),
                req.title
            ))
        }
    }
}

/// Android background downloads: drive the foreground service +
/// notification from Rust (the worker's owner), so it works while the
/// WebView is backgrounded. No-op off Android. Never fails the download.
fn set_download_service(app: &tauri::AppHandle, active: bool, title: &str, percent: i64) {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<AndroidPlayerHandle<tauri::Wry>>();
        let res: Result<serde_json::Value, _> = handle.0.run_mobile_plugin(
            "setDownloadService",
            serde_json::json!({ "active": active, "title": title, "percent": percent }),
        );
        let _ = res;
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, active, title, percent);
    }
}

fn notify_download_done(app: &tauri::AppHandle, title: &str, success: bool) {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<AndroidPlayerHandle<tauri::Wry>>();
        let res: Result<serde_json::Value, _> = handle.0.run_mobile_plugin(
            "notifyDownloadDone",
            serde_json::json!({ "title": title, "success": success }),
        );
        let _ = res;
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, title, success);
    }
}

/// Recompute the foreground-service state from the download list: keep
/// it running (with the first active title) while anything downloads,
/// stop it when nothing does.
async fn refresh_download_service(
    app: &tauri::AppHandle,
    downloads_ref: &Arc<Mutex<Vec<UiDownloadItem>>>,
) {
    let active = {
        let list = downloads_ref.lock().await;
        list.iter()
            .find(|d| d.status == "Downloading")
            .map(|d| (d.title.clone(), d.percent.round() as i64))
    };
    match active {
        Some((title, percent)) => set_download_service(app, true, &title, percent),
        None => set_download_service(app, false, "", -1),
    }
}

/// Publish a finished staging file to the public Download/MovieBox
/// folder (Android, via MediaStore — see PlayerPlugin.publishDownload).
/// Returns the public path on success; on any failure the staging file
/// is kept and None is returned, so the download is never lost.
async fn publish_download_public(app: &tauri::AppHandle, staging: &PathBuf) -> Option<PathBuf> {
    #[cfg(target_os = "android")]
    {
        let display_name = staging.file_name()?.to_string_lossy().into_owned();
        let staging_path = staging.to_string_lossy().into_owned();
        let app_clone = app.clone();
        // The plugin call blocks until the copy finishes — keep it off
        // the async runtime threads.
        let joined = tokio::task::spawn_blocking(move || {
            let handle = app_clone.state::<AndroidPlayerHandle<tauri::Wry>>();
            let res: Result<serde_json::Value, _> = handle.0.run_mobile_plugin(
                "publishDownload",
                serde_json::json!({ "path": staging_path, "displayName": display_name }),
            );
            res.ok()
                .and_then(|v: serde_json::Value| {
                    v.get("publicPath")
                        .and_then(|x: &serde_json::Value| x.as_str())
                        .map(|s: &str| s.to_string())
                })
                .filter(|s: &String| !s.is_empty())
        })
        .await;
        match joined {
            Ok(Some(public_path)) => {
                let _ = tokio::fs::remove_file(staging).await;
                Some(PathBuf::from(public_path))
            }
            _ => None,
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, staging);
        None
    }
}

/// Public Download/MovieBox dir on Android (library scan + delete
/// allowlist). The files there are ours (published via MediaStore).
#[cfg(target_os = "android")]
fn public_moviebox_dir() -> PathBuf {
    PathBuf::from("/storage/emulated/0/Download/MovieBox")
}

async fn spawn_download_worker(
    app: tauri::AppHandle,
    service: Arc<MovieBoxService>,
    downloads_ref: Arc<Mutex<Vec<UiDownloadItem>>>,
    proxy_mutex: Arc<Mutex<Option<LocalStreamProxy>>>,
    dl_id: String,
    dest: PathBuf,
    req: DownloadRequest,
    cancel: Arc<AtomicBool>,
    pid_slot: Arc<Mutex<Option<u32>>>,
    exited: Arc<AtomicBool>,
    done: Arc<tokio::sync::Notify>,
    torrent_stream_ref: Arc<Mutex<Option<torrent_stream::TorrentStreamSession>>>,
) -> Result<(), String> {
    exited.store(false, Ordering::SeqCst);
    let signal_exit: Arc<dyn Fn() + Send + Sync> = {
        let exited = Arc::clone(&exited);
        let done = Arc::clone(&done);
        Arc::new(move || {
            exited.store(true, Ordering::SeqCst);
            done.notify_waiters();
        })
    };
    let mirror = match req.release.mirrors.first() {
        Some(m) => m,
        None => {
            signal_exit();
            return Err("No download mirror available".to_string());
        }
    };
    // Torrent source: download it with the same engine that streams
    // it. (This used to refuse outright — the user's "torrent video
    // cannot be downloaded".) Progress, pause/retry, background
    // service and public-folder publish all match direct downloads.
    if mirror
        .resolver_url
        .trim_start()
        .to_ascii_lowercase()
        .starts_with("magnet:")
    {
        let magnet = mirror.resolver_url.trim().to_string();
        let signal_exit = Arc::clone(&signal_exit);
        tokio::spawn(async move {
            let dl_id_cb = dl_id.clone();
            let downloads_cb = Arc::clone(&downloads_ref);
            let app_cb = app.clone();
            let last_notified = Arc::new(AtomicU64::new(u64::MAX));
            // Watched-then-download: reuse the stream cache when the
            // same magnet already downloaded in full; never run two
            // sessions on one magnet.
            let cached = {
                let guard = torrent_stream_ref.lock().await;
                guard
                    .as_ref()
                    .and_then(|sess| sess.cached_file_if_complete(&magnet))
            };
            let res = if let Some(cached_path) = cached {
                let ext = cached_path
                    .extension()
                    .map(|e| e.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "mp4".to_string());
                let final_dest = dest.with_extension(ext);
                match tokio::fs::copy(&cached_path, &final_dest).await {
                    Ok(_) => Ok(final_dest),
                    Err(e) => Err(format!("Could not save the downloaded file: {e}")),
                }
            } else {
                torrent_stream::download_torrent_file(
                    &magnet,
                    &dest,
                    torrent_stream::FileChoice {
                        file_idx: req.release.file_idx,
                        season: if req.season > 0 {
                            Some(req.season)
                        } else {
                            None
                        },
                        episode: if req.episode > 0 {
                            Some(req.episode)
                        } else {
                            None
                        },
                    },
                    Arc::clone(&cancel),
                    move |st| {
                        let downloads_inner = Arc::clone(&downloads_cb);
                        let id_inner = dl_id_cb.clone();
                        let app_inner = app_cb.clone();
                        let last_inner = Arc::clone(&last_notified);
                        tokio::spawn(async move {
                            let mut notify: Option<(String, i64)> = None;
                            {
                                let mut list = downloads_inner.lock().await;
                                if let Some(entry) = list.iter_mut().find(|d| d.id == id_inner) {
                                    if entry.status == "Downloading" {
                                        entry.downloaded = st.downloaded_bytes;
                                        if let Some(total) = st.file_size_bytes.filter(|&t| t > 0) {
                                            entry.total = Some(total);
                                            entry.percent = ((st.downloaded_bytes as f64
                                                / total as f64)
                                                * 100.0)
                                                .min(100.0);
                                        }
                                        entry.bytes_per_second = st.download_speed_bps as f64;
                                        entry.subtitle = if st.peers_connected == 0
                                            && st.downloaded_bytes == 0
                                        {
                                            "Torrent · No peers yet".to_string()
                                        } else {
                                            format!("Torrent · {} peers", st.peers_connected)
                                        };
                                        let pct = entry.percent.round() as u64;
                                        if last_inner.swap(pct, Ordering::Relaxed) != pct {
                                            notify = Some((entry.title.clone(), pct as i64));
                                        }
                                    }
                                }
                            }
                            if let Some((title, pct)) = notify {
                                set_download_service(&app_inner, true, &title, pct);
                            }
                        });
                    },
                )
                .await
            };
            let public_path = match &res {
                Ok(final_dest) => publish_download_public(&app, final_dest).await,
                Err(_) => None,
            };
            let mut done_notice: Option<(String, bool)> = None;
            {
                let mut list = downloads_ref.lock().await;
                if let Some(entry) = list.iter_mut().find(|d| d.id == dl_id) {
                    entry.bytes_per_second = 0.0;
                    match res {
                        Ok(final_dest) => {
                            entry.percent = 100.0;
                            entry.downloaded = entry.total.unwrap_or(entry.downloaded);
                            entry.status = "Completed".to_string();
                            entry.path = public_path
                                .as_ref()
                                .unwrap_or(&final_dest)
                                .to_string_lossy()
                                .into_owned();
                            if public_path.is_some() {
                                entry.subtitle = format!("{} · Download/MovieBox", entry.subtitle);
                            }
                            done_notice = Some((entry.title.clone(), true));
                        }
                        Err(e) if e == "Paused" => {
                            entry.status = "Paused".to_string();
                        }
                        Err(e) => {
                            entry.status = format!("Failed: {e}");
                            done_notice = Some((entry.title.clone(), false));
                        }
                    }
                }
            }
            refresh_download_service(&app, &downloads_ref).await;
            if let Some((title, success)) = done_notice {
                notify_download_done(&app, &title, success);
            }
            signal_exit();
        });
        return Ok(());
    }
    let download_url = if req.release.provider == ProviderKind::FourKHdHub {
        let client = service
            .fourk_client
            .as_ref()
            .ok_or_else(|| "4KHDHub unavailable".to_string())?;
        client
            .resolve_release(&req.release, ResolutionIntent::Download)
            .await
            .map_err(|e| e.user_message())?
            .url
    } else {
        mirror.resolver_url.clone()
    };
    let dl_headers = mirror.headers.clone();
    let is_dash =
        player::is_dash_url(&download_url) || download_url.to_ascii_lowercase().contains(".m3u8");

    if is_dash {
        #[cfg(target_os = "android")]
        {
            let mut list = downloads_ref.lock().await;
            if let Some(entry) = list.iter_mut().find(|d| d.id == dl_id) {
                entry.bytes_per_second = 0.0;
                entry.status = "Failed: DASH/HLS download is not supported on Android; pick a direct MP4/MKV source or stream in VLC/MX Player".to_string();
            }
            drop(list);
            refresh_download_service(&app, &downloads_ref).await;
            return Err(
                "This source can't be downloaded on Android — pick a direct MP4/MKV or torrent source, or stream it instead"
                    .to_string(),
            );
        }
        #[cfg(not(target_os = "android"))]
        {
            let proxy = {
                let mut guard = proxy_mutex.lock().await;
                if guard.is_none() {
                    *guard = Some(LocalStreamProxy::start().await?);
                }
                guard.clone().ok_or("Stream proxy unavailable")?
            };
            let (proxy_url, _) = proxy
                .register(StreamEntry {
                    url: download_url,
                    headers: dl_headers,
                    subtitle_url: None,
                })
                .await;

            let signal_exit = Arc::clone(&signal_exit);
            tokio::spawn(async move {
                let mut cmd = tokio::process::Command::new("ffmpeg");
                for var in ["LD_LIBRARY_PATH", "LD_PRELOAD", "APPIMAGE", "APPDIR", "OWD"] {
                    cmd.env_remove(var);
                }
                cmd.args([
                    "-y",
                    "-loglevel",
                    "error",
                    "-i",
                    &proxy_url,
                    "-map",
                    "0:v:0",
                    "-map",
                    "0:a:0?",
                    "-c",
                    "copy",
                    "-movflags",
                    "+faststart",
                ])
                .arg(&dest)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped());

                let child_res = cmd.spawn();
                let mut ok = false;
                let mut err_msg = String::new();
                match child_res {
                    Ok(child) => {
                        {
                            let mut p = pid_slot.lock().await;
                            *p = child.id();
                        }
                        let dest_poll = dest.clone();
                        let dl_id_poll = dl_id.clone();
                        let downloads_poll = Arc::clone(&downloads_ref);
                        let done_flag = Arc::new(AtomicBool::new(false));
                        let done_poll = Arc::clone(&done_flag);
                        let poller = tokio::spawn(async move {
                            let start = std::time::Instant::now();
                            while !done_poll.load(Ordering::Relaxed) {
                                tokio::time::sleep(std::time::Duration::from_millis(700)).await;
                                if let Ok(meta) = tokio::fs::metadata(&dest_poll).await {
                                    let bytes = meta.len();
                                    let elapsed = start.elapsed().as_secs_f64().max(0.5);
                                    let mut list = downloads_poll.lock().await;
                                    if let Some(entry) =
                                        list.iter_mut().find(|d| d.id == dl_id_poll)
                                    {
                                        if entry.status == "Downloading" {
                                            entry.downloaded = bytes;
                                            entry.bytes_per_second = bytes as f64 / elapsed;
                                            if let Some(tot) = entry.total.filter(|&t| t > 0) {
                                                entry.percent =
                                                    ((bytes as f64 / tot as f64) * 100.0).min(99.0);
                                            }
                                        }
                                    }
                                }
                            }
                        });
                        match child.wait_with_output().await {
                            Ok(out) if out.status.success() => ok = true,
                            Ok(out) => {
                                err_msg = String::from_utf8_lossy(&out.stderr).trim().to_string()
                            }
                            Err(e) => err_msg = e.to_string(),
                        }
                        done_flag.store(true, Ordering::Relaxed);
                        let _ = poller.await;
                        {
                            let mut p = pid_slot.lock().await;
                            *p = None;
                        }
                    }
                    Err(e) => err_msg = format!("Failed to launch ffmpeg: {e}"),
                }

                let was_paused = cancel.load(Ordering::SeqCst);
                let final_size = tokio::fs::metadata(&dest)
                    .await
                    .map(|m| m.len())
                    .unwrap_or(0);
                let mut list = downloads_ref.lock().await;
                if let Some(entry) = list.iter_mut().find(|d| d.id == dl_id) {
                    if was_paused {
                        entry.status = "Paused".to_string();
                        entry.bytes_per_second = 0.0;
                    } else if ok && final_size > 0 {
                        entry.downloaded = final_size;
                        entry.percent = 100.0;
                        entry.bytes_per_second = 0.0;
                        entry.status = "Completed".to_string();
                    } else {
                        entry.bytes_per_second = 0.0;
                        entry.status = if err_msg.is_empty() {
                            "Failed".to_string()
                        } else {
                            format!("Failed: {err_msg}")
                        };
                    }
                }
                drop(list);
                refresh_download_service(&app, &downloads_ref).await;
                signal_exit();
            });
        }
    } else {
        let mut client_builder = moviebox_tui::net::http_client_builder_base()
            .connect_timeout(std::time::Duration::from_secs(15));
        let mut header_map = reqwest::header::HeaderMap::new();
        for (k, v) in &dl_headers {
            if k.eq_ignore_ascii_case("user-agent") {
                client_builder = client_builder.user_agent(v);
            } else if let (Ok(name), Ok(val)) = (
                reqwest::header::HeaderName::from_bytes(k.as_bytes()),
                reqwest::header::HeaderValue::from_str(v),
            ) {
                header_map.insert(name, val);
            }
        }
        let client = client_builder
            .default_headers(header_map)
            .build()
            .unwrap_or_else(|_| service.http_client.clone());

        let signal_exit = Arc::clone(&signal_exit);
        tokio::spawn(async move {
            let dl_id_cb = dl_id.clone();
            let downloads_cb = Arc::clone(&downloads_ref);
            let app_cb = app.clone();
            // Notification updates are throttled to whole-percent changes
            // so the plugin bridge is not hammered per chunk.
            let last_notified = Arc::new(AtomicU64::new(u64::MAX));
            let res = download::download(
                &client,
                &download_url,
                &dest,
                Arc::clone(&cancel),
                move |prog| {
                    let downloads_inner = Arc::clone(&downloads_cb);
                    let id_inner = dl_id_cb.clone();
                    let app_inner = app_cb.clone();
                    let last_inner = Arc::clone(&last_notified);
                    tokio::spawn(async move {
                        let mut notify: Option<(String, i64)> = None;
                        {
                            let mut list = downloads_inner.lock().await;
                            if let Some(entry) = list.iter_mut().find(|d| d.id == id_inner) {
                                entry.downloaded = prog.downloaded;
                                entry.total = prog.total;
                                entry.bytes_per_second = prog.bytes_per_second;
                                entry.percent = prog
                                    .total
                                    .filter(|&t| t > 0)
                                    .map(|t| {
                                        ((prog.downloaded as f64 / t as f64) * 100.0).min(100.0)
                                    })
                                    .unwrap_or(0.0);
                                let pct = entry.percent.round() as u64;
                                if entry.status == "Downloading"
                                    && last_inner.swap(pct, Ordering::Relaxed) != pct
                                {
                                    notify = Some((entry.title.clone(), pct as i64));
                                }
                            }
                        }
                        if let Some((title, pct)) = notify {
                            set_download_service(&app_inner, true, &title, pct);
                        }
                    });
                },
            )
            .await;

            // Finished file: publish to public Download/MovieBox
            // (Android). Failure keeps the staging file — status still
            // Completed, path still points at a real file.
            let completed = matches!(
                res,
                Ok(moviebox_tui::download::DownloadOutcome::Completed { .. })
            );
            let public_path = if completed {
                publish_download_public(&app, &dest).await
            } else {
                None
            };

            let mut done_notice: Option<(String, bool)> = None;
            {
                let mut list = downloads_ref.lock().await;
                if let Some(entry) = list.iter_mut().find(|d| d.id == dl_id) {
                    entry.bytes_per_second = 0.0;
                    match res {
                        Ok(moviebox_tui::download::DownloadOutcome::Paused { bytes }) => {
                            entry.downloaded = bytes;
                            entry.status = "Paused".to_string();
                        }
                        Ok(_) => {
                            entry.percent = 100.0;
                            entry.status = "Completed".to_string();
                            if let Some(public) = &public_path {
                                entry.path = public.to_string_lossy().into_owned();
                                entry.subtitle = format!("{} · Download/MovieBox", entry.subtitle);
                            }
                            done_notice = Some((entry.title.clone(), true));
                        }
                        Err(e) => {
                            entry.status = format!("Failed: {}", e.user_message());
                            done_notice = Some((entry.title.clone(), false));
                        }
                    }
                }
            }
            refresh_download_service(&app, &downloads_ref).await;
            if let Some((title, success)) = done_notice {
                notify_download_done(&app, &title, success);
            }
            signal_exit();
        });
    }
    Ok(())
}

#[tauri::command]
async fn start_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    req: DownloadRequest,
) -> Result<UiDownloadItem, String> {
    let cfg = config::load();
    let custom_dir = cfg.download_dir.as_deref().map(PathBuf::from);
    let base_dir = moviebox_tui::service::resolve_download_dir(custom_dir.as_deref());
    let safe_title = safe_file_stem(&req.title);
    let (target_dir, file_stem) = download::resolve_media_target(
        &base_dir,
        &safe_title,
        req.is_series,
        req.season,
        req.episode,
    );
    let _ = tokio::fs::create_dir_all(&target_dir).await;
    let dest = target_dir.join(format!("{file_stem}.mp4"));

    // Double-tap guard: two workers on one file fight over the same
    // .part file. One active download per destination.
    {
        let list = state.downloads.lock().await;
        if list.iter().any(|d| {
            d.path == dest.to_string_lossy() && (d.status == "Downloading" || d.status == "Paused")
        }) {
            return Err("This is already in Downloads — resume it there instead".to_string());
        }
    }
    // Free-space guard: a big file on a nearly-full phone otherwise
    // fails late in technical words.
    if let Some(size) = req.release.size_bytes.filter(|&n| n > 0) {
        // Android publishes a second copy to Download/MovieBox, so
        // the file must fit twice until staging is cleaned.
        let needed = if cfg!(target_os = "android") {
            size.saturating_mul(2)
        } else {
            size
        };
        if let Some(free) = download::free_space_bytes(&target_dir) {
            if needed > free {
                return Err(format!(
                    "Not enough space on this device: this file is {:.1} GB and only {:.1} GB is free",
                    size as f64 / 1_073_741_824.0,
                    free as f64 / 1_073_741_824.0
                ));
            }
        }
    }

    let dl_id = format!(
        "{}-{}",
        safe_title,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    );
    let subtitle = format!(
        "{} · {}",
        req.release.quality.as_deref().unwrap_or("Auto"),
        req.provider
    );
    let item = UiDownloadItem {
        id: dl_id.clone(),
        title: file_stem.clone(),
        subtitle,
        downloaded: 0,
        total: req.release.size_bytes,
        percent: 0.0,
        bytes_per_second: 0.0,
        status: "Downloading".to_string(),
        path: dest.to_string_lossy().into_owned(),
    };

    let control = DownloadControl::new(req.clone(), dest.clone());
    let cancel = Arc::clone(&control.cancel);
    let pid_slot = Arc::clone(&control.pid);
    let exited = Arc::clone(&control.exited);
    let done = Arc::clone(&control.done);

    {
        let mut list = state.downloads.lock().await;
        list.insert(0, item.clone());
    }
    {
        let mut ctrls = state.download_controls.lock().await;
        ctrls.insert(dl_id.clone(), control);
    }
    persist_downloads(&state.downloads, &state.download_controls).await;

    // Foreground service from the first byte: backgrounding the app
    // (or swiping it from Recents) must not kill the download.
    set_download_service(&app, true, &item.title, 0);
    if let Err(e) = spawn_download_worker(
        app.clone(),
        Arc::clone(&state.service),
        Arc::clone(&state.downloads),
        Arc::clone(&state.proxy),
        dl_id.clone(),
        dest,
        req,
        cancel,
        pid_slot,
        exited,
        done,
        Arc::clone(&state.torrent_stream),
    )
    .await
    {
        // Never leave the entry stuck at "Downloading 0%".
        {
            let mut list = state.downloads.lock().await;
            if let Some(entry) = list.iter_mut().find(|d| d.id == dl_id) {
                entry.status = format!("Failed: {e}");
                entry.bytes_per_second = 0.0;
            }
        }
        refresh_download_service(&app, &state.downloads).await;
        return Err(e);
    }

    Ok(item)
}

#[tauri::command]
async fn pause_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    {
        let mut list = state.downloads.lock().await;
        let Some(entry) = list.iter_mut().find(|d| d.id == id) else {
            return Err("Download entry not found".to_string());
        };
        if entry.status != "Downloading" {
            return Err(format!("Cannot pause download in state: {}", entry.status));
        }
        entry.status = "Paused".to_string();
        entry.bytes_per_second = 0.0;
    }
    let ctrl = state.download_controls.lock().await.get(&id).cloned();
    if let Some(c) = ctrl {
        c.cancel.store(true, Ordering::SeqCst);
        if let Some(pid) = *c.pid.lock().await {
            let _ = std::process::Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .status();
        }
    }
    persist_downloads(&state.downloads, &state.download_controls).await;
    refresh_download_service(&app, &state.downloads).await;
    Ok(())
}

#[tauri::command]
async fn retry_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    {
        let mut list = state.downloads.lock().await;
        let Some(entry) = list.iter_mut().find(|d| d.id == id) else {
            return Err("Download entry not found".to_string());
        };
        if entry.status == "Downloading" {
            return Err("Download is already active".to_string());
        }
        if entry.status == "Completed" {
            return Err("Download is already completed".to_string());
        }
        entry.status = "Downloading".to_string();
        entry.bytes_per_second = 0.0;
    }
    let existing = state
        .download_controls
        .lock()
        .await
        .get(&id)
        .cloned()
        .ok_or_else(|| "Download entry not found".to_string())?;
    // Pause→Retry race: the old worker must fully exit before its
    // replacement touches the same partial files.
    existing.await_exit().await;
    let control = DownloadControl::new(existing.req.clone(), existing.dest.clone());
    let (req, dest, cancel, pid_slot, exited, done) = (
        existing.req,
        existing.dest,
        Arc::clone(&control.cancel),
        Arc::clone(&control.pid),
        Arc::clone(&control.exited),
        Arc::clone(&control.done),
    );
    state
        .download_controls
        .lock()
        .await
        .insert(id.clone(), control);
    persist_downloads(&state.downloads, &state.download_controls).await;
    refresh_download_service(&app, &state.downloads).await;
    if let Err(e) = spawn_download_worker(
        app.clone(),
        Arc::clone(&state.service),
        Arc::clone(&state.downloads),
        Arc::clone(&state.proxy),
        id.clone(),
        dest,
        req,
        cancel,
        pid_slot,
        exited,
        done,
        Arc::clone(&state.torrent_stream),
    )
    .await
    {
        {
            let mut list = state.downloads.lock().await;
            if let Some(entry) = list.iter_mut().find(|d| d.id == id) {
                entry.status = format!("Failed: {e}");
                entry.bytes_per_second = 0.0;
            }
        }
        refresh_download_service(&app, &state.downloads).await;
        return Err(e);
    }
    Ok(())
}

#[tauri::command]
async fn delete_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    delete_file: bool,
) -> Result<(), String> {
    if let Some(c) = state.download_controls.lock().await.remove(&id) {
        c.cancel.store(true, Ordering::SeqCst);
        c.await_exit().await;
        if let Some(pid) = *c.pid.lock().await {
            let _ = std::process::Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .status();
        }
        if delete_file {
            let _ = tokio::fs::remove_file(&c.dest).await;
            let part = c.dest.with_extension("mp4.part");
            let meta = c.dest.with_extension("mp4.part.json");
            let _ = tokio::fs::remove_file(part).await;
            let _ = tokio::fs::remove_file(meta).await;
            // Torrent downloads keep pieces in .{stem}.torrent-part
            // beside the dest — delete that too, or a deleted
            // download leaves gigabytes behind.
            if let (Some(parent), Some(stem)) = (
                c.dest.parent(),
                c.dest.file_stem().map(|s| s.to_string_lossy().into_owned()),
            ) {
                let work = parent.join(format!(".{stem}.torrent-part"));
                let _ = tokio::fs::remove_dir_all(work).await;
            }
        }
    }
    {
        let mut list = state.downloads.lock().await;
        // After publishing, entry.path is the public Download/MovieBox
        // file while the control still points at staging — delete both.
        if delete_file {
            if let Some(entry) = list.iter().find(|d| d.id == id) {
                let _ = tokio::fs::remove_file(&entry.path).await;
            }
        }
        list.retain(|d| d.id != id);
    }
    persist_downloads(&state.downloads, &state.download_controls).await;
    refresh_download_service(&app, &state.downloads).await;
    Ok(())
}

fn collect_media_files(
    dir: &std::path::Path,
    out: &mut Vec<LocalMediaFile>,
    base: &std::path::Path,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_media_files(&path, out, base);
        } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            let lower = ext.to_ascii_lowercase();
            if matches!(lower.as_str(), "mp4" | "mkv" | "webm" | "avi" | "mov") {
                let meta = entry.metadata().ok();
                let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                if size_bytes == 0 {
                    continue;
                }
                let modified = meta
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let title = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Video")
                    .to_string();
                let rel = path.strip_prefix(base).unwrap_or(&path);
                let comps: Vec<String> = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect();
                let category = if comps
                    .first()
                    .is_some_and(|c| c.eq_ignore_ascii_case("Series"))
                {
                    "Series".to_string()
                } else {
                    "Movie".to_string()
                };
                let group = if comps.len() >= 3 {
                    comps[1].clone()
                } else {
                    title.clone()
                };
                out.push(LocalMediaFile {
                    title,
                    category,
                    group,
                    path: path.to_string_lossy().into_owned(),
                    size_bytes,
                    modified,
                });
            }
        }
    }
}

#[tauri::command]
fn get_downloaded_library() -> Result<Vec<LocalMediaFile>, String> {
    let cfg = config::load();
    let custom_dir = cfg.download_dir.as_deref().map(PathBuf::from);
    let base_dir = moviebox_tui::service::resolve_download_dir(custom_dir.as_deref());
    let mut files = Vec::new();
    collect_media_files(&base_dir, &mut files, &base_dir);
    // Finished downloads are published to public Download/MovieBox
    // (Android) — scan it too, deduped by path. Unreadable (scoped
    // storage) simply yields nothing; the staging copy is only deleted
    // after a successful publish, and our own MediaStore files are
    // readable by direct path.
    #[cfg(target_os = "android")]
    {
        let public_dir = public_moviebox_dir();
        let mut public_files = Vec::new();
        collect_media_files(&public_dir, &mut public_files, &public_dir);
        for f in public_files {
            if !files.iter().any(|x| x.path == f.path) {
                files.push(f);
            }
        }
    }
    files.sort_by(|a, b| b.modified.cmp(&a.modified));
    Ok(files)
}

#[tauri::command]
fn delete_local_file(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Ok(());
    }
    let canonical =
        std::fs::canonicalize(&p).map_err(|e| format!("Failed to resolve file path: {e}"))?;
    let cfg = config::load();
    let dl_dir = moviebox_tui::service::resolve_download_dir(
        cfg.download_dir.as_deref().map(PathBuf::from).as_deref(),
    );
    let cache_dir = config::cache_dir();
    #[cfg(target_os = "android")]
    let roots = vec![dl_dir, cache_dir, public_moviebox_dir()];
    #[cfg(not(target_os = "android"))]
    let roots = vec![dl_dir, cache_dir];
    let allowed = roots.into_iter().any(|root| {
        std::fs::canonicalize(&root)
            .map(|r| canonical.starts_with(r))
            .unwrap_or(false)
    });
    if !allowed {
        return Err("Refusing to delete file outside MovieBox directories".to_string());
    }
    std::fs::remove_file(&canonical).map_err(|e| format!("Failed to delete file: {e}"))?;
    Ok(())
}

#[tauri::command]
fn open_in_folder(path: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = path;
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    {
        let p = PathBuf::from(&path);
        let target = p.parent().unwrap_or(&p);
        let mut cmd = std::process::Command::new("xdg-open");
        for var in ["LD_LIBRARY_PATH", "LD_PRELOAD", "APPIMAGE", "APPDIR", "OWD"] {
            cmd.env_remove(var);
        }
        cmd.arg(target)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to open folder: {e}"))?;
        Ok(())
    }
}

#[tauri::command]
async fn get_downloads(state: State<'_, AppState>) -> Result<Vec<UiDownloadItem>, String> {
    restore_downloads(&state).await;
    persist_downloads(&state.downloads, &state.download_controls).await;
    let list = state.downloads.lock().await;
    Ok(list.clone())
}

#[tauri::command]
fn get_history() -> Result<Vec<UiHistoryItem>, String> {
    let mut hist = HistoryManager::new();
    hist.reconcile_pending_playback_states();
    let mut items: Vec<UiHistoryItem> = hist
        .recent
        .iter()
        .map(|h| UiHistoryItem {
            provider: h.provider.clone(),
            subject_id: h.subject_id.clone(),
            title: h.title.clone(),
            cover_url: h.cover_url.clone(),
            stype: h.stype,
            release_year: h.release_year.clone(),
            season: h.season,
            episode: h.episode,
            timestamp: h.timestamp,
            duration_seconds: h.duration_seconds,
            progress_seconds: h.progress_seconds,
            percent: h.progress_percentage().unwrap_or(0.0),
            formatted_progress: h.formatted_progress(),
            completed: h.completed,
        })
        .collect();
    items.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
    Ok(items)
}

/// Batch 3: remove one entry from watch history (also removes its watched
/// state), or clear the whole history. Used by the History page, the
/// Browse-feed history section and the embedded history lists.
#[tauri::command]
fn remove_history_item(
    provider: String,
    subject_id: String,
    season: usize,
    episode: usize,
) -> Result<(), String> {
    let mut hist = HistoryManager::new();
    hist.remove(&provider, &subject_id, season, episode);
    Ok(())
}

#[tauri::command]
fn clear_history() -> Result<(), String> {
    let mut hist = HistoryManager::new();
    hist.clear();
    Ok(())
}

#[tauri::command]
fn get_favorites() -> Result<Vec<FavoriteItem>, String> {
    let favs = FavoritesManager::new();
    Ok(favs.items)
}

#[tauri::command]
fn toggle_favorite(provider: String, details: MediaDetails) -> Result<bool, String> {
    let mut favs = FavoritesManager::new();
    let item = FavoriteItem::from_details(&provider, &details);
    let now_fav = favs.toggle(item);
    favs.save();
    Ok(now_fav)
}

fn load_tv_playlists() -> Vec<String> {
    let Some(path) = config::tv_path() else {
        return Vec::new();
    };
    if !path.exists() {
        return Vec::new();
    }
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
}

#[tauri::command]
async fn get_live_channels() -> Result<Vec<LiveChannelItem>, String> {
    let playlists = load_tv_playlists();
    let parser = M3UParser::new();
    let mut all = Vec::new();
    for pl in playlists {
        if let Ok(channels) = parser.fetch_playlist(&pl).await {
            for ch in channels {
                all.push(LiveChannelItem {
                    id: ch.id,
                    name: ch.name,
                    group: ch.group,
                    logo: ch.logo,
                    stream_url: ch.stream_url,
                    playlist: pl.clone(),
                });
            }
        }
    }
    Ok(all)
}

#[tauri::command]
async fn add_tv_playlist(url: String) -> Result<usize, String> {
    let trimmed = url.trim().to_string();
    if trimmed.is_empty() {
        return Err("Playlist URL cannot be empty".to_string());
    }
    let parser = M3UParser::new();
    let channels: Vec<Channel> = parser
        .fetch_playlist(&trimmed)
        .await
        .map_err(|e| format!("Failed to fetch M3U playlist: {e}"))?;
    let count = channels.len();

    let mut playlists = load_tv_playlists();
    if !playlists.contains(&trimmed) {
        playlists.push(trimmed);
        if let Some(path) = config::tv_path() {
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Ok(json) = serde_json::to_string_pretty(&playlists) {
                let _ = std::fs::write(path, json);
            }
        }
    }
    Ok(count)
}

/// Built-in/default player name for this target ("builtin" on Android,
/// "mpv" or "vlc" on desktop).
fn builtin_player_name() -> String {
    #[cfg(target_os = "android")]
    return "builtin".to_string();
    #[cfg(not(target_os = "android"))]
    {
        let detected = player::detect();
        if detected.iter().any(|k| *k == PlayerKind::Mpv) {
            "mpv".to_string()
        } else if detected.iter().any(|k| *k == PlayerKind::Vlc) {
            "vlc".to_string()
        } else {
            "mpv".to_string()
        }
    }
}

/// Normalize legacy or platform-mismatched player values cleanly.
fn normalize_default_player(value: &str) -> String {
    #[cfg(target_os = "android")]
    {
        let _ = value;
        return "builtin".to_string();
    }
    #[cfg(not(target_os = "android"))]
    match value.to_ascii_lowercase().as_str() {
        "mpv" => "mpv".to_string(),
        "vlc" => "vlc".to_string(),
        _ => builtin_player_name(),
    }
}

#[tauri::command]
fn get_settings(app: tauri::AppHandle) -> Result<UiSettings, String> {
    let cfg = config::load();

    #[cfg(target_os = "android")]
    let detected: Vec<String> = {
        // Only the built-in player is offered now; the plugin is still
        // queried, but its result is filtered down to "builtin".
        let handle = app.state::<AndroidPlayerHandle<tauri::Wry>>();
        let res: Result<serde_json::Value, _> = handle.0.run_mobile_plugin("detectPlayers", ());
        let found: Vec<String> = res
            .ok()
            .and_then(|v: serde_json::Value| {
                v.get("players")
                    .and_then(|p: &serde_json::Value| p.as_array())
                    .cloned()
            })
            .map(|arr: Vec<serde_json::Value>| {
                arr.into_iter()
                    .filter_map(|x: serde_json::Value| x.as_str().map(|s: &str| s.to_string()))
                    .filter(|s| s == "builtin")
                    .collect()
            })
            .unwrap_or_default();
        if found.is_empty() {
            vec!["builtin".to_string()]
        } else {
            found
        }
    };

    #[cfg(not(target_os = "android"))]
    let detected: Vec<String> = {
        let _ = app;
        let mut found = player::detect();
        if found.is_empty() {
            player::clear_cached_player_executables();
            found = player::detect();
        }
        found
            .into_iter()
            .filter_map(|k| match k {
                PlayerKind::Mpv => Some("mpv".to_string()),
                PlayerKind::Vlc => Some("vlc".to_string()),
                _ => None,
            })
            .collect()
    };

    let dl_dir = moviebox_tui::service::resolve_download_dir(
        cfg.download_dir.as_deref().map(PathBuf::from).as_deref(),
    );
    let fallback_player = builtin_player_name();

    Ok(UiSettings {
        default_player: cfg
            .default_player
            .map(|p| normalize_default_player(&p))
            .unwrap_or(fallback_player),
        active_provider: cfg.active_provider.cache_key().to_string(),
        download_dir: dl_dir.to_string_lossy().into_owned(),
        detected_players: detected,
        tv_playlists: load_tv_playlists(),
        auto_update: cfg.auto_update,
        last_update_check: cfg.last_update_check,
        auto_switch: cfg.auto_switch,
    })
}

#[tauri::command]
fn save_settings(
    default_player: String,
    active_provider: String,
    download_dir: Option<String>,
    auto_switch: Option<bool>,
) -> Result<(), String> {
    config::update(|cfg| {
        cfg.default_player = Some(normalize_default_player(&default_player));
        if let Some(kind) = ProviderKind::parse(&active_provider) {
            cfg.active_provider = kind;
        }
        if let Some(dir) = download_dir {
            let trimmed = dir.trim().to_string();
            cfg.download_dir = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            };
        }
        if let Some(auto) = auto_switch {
            cfg.auto_switch = auto;
        }
    });
    Ok(())
}

#[tauri::command]
fn save_watch_progress(
    provider: String,
    subject_id: String,
    season: usize,
    episode: usize,
    position_seconds: u64,
    duration_seconds: u64,
    title: Option<String>,
) -> Result<(), String> {
    if subject_id.is_empty() || provider == "live" {
        return Ok(());
    }
    let kind = parse_provider(Some(&provider));
    let mut hist = HistoryManager::new();
    if let Some(existing) = hist
        .get_item(
            kind.cache_key(),
            &subject_id,
            season,
            episode,
            title.as_deref(),
        )
        .cloned()
    {
        let dur_opt = if duration_seconds > 0 {
            Some(duration_seconds)
        } else {
            existing.duration_seconds
        };
        let completed = dur_opt.is_some_and(|d| d > 0 && position_seconds as f64 >= d as f64 * 0.9);
        hist.update_progress(existing, position_seconds, dur_opt, completed);
        hist.save();
    } else {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let dur_opt = if duration_seconds > 0 {
            Some(duration_seconds)
        } else {
            None
        };
        let completed = dur_opt.is_some_and(|d| d > 0 && position_seconds as f64 >= d as f64 * 0.9);
        let entry = WatchHistoryItem {
            provider: kind.cache_key().to_string(),
            subject_id: subject_id.clone(),
            title: title.filter(|t| !t.trim().is_empty()).unwrap_or(subject_id),
            cover_url: None,
            stype: if season > 0 || episode > 0 { 2 } else { 1 },
            release_year: String::new(),
            season,
            episode,
            timestamp: now,
            duration_seconds: dur_opt,
            progress_seconds: position_seconds,
            completed,
            stream_filename: None,
        };
        hist.update_progress(entry, position_seconds, dur_opt, completed);
        hist.save();
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(default)]
pub struct PlayerPrefs {
    #[serde(rename = "quality", alias = "player_quality")]
    pub player_quality: String,
    pub captions_enabled: bool,
    pub caption_theme: String,
    pub caption_size: u32,
    #[serde(rename = "brightness", alias = "player_brightness")]
    pub player_brightness: f32,
    #[serde(rename = "volume", alias = "player_volume")]
    pub player_volume: f32,
    #[serde(rename = "speed", alias = "playback_speed")]
    pub playback_speed: f32,
    pub auto_next: bool,
}

impl Default for PlayerPrefs {
    fn default() -> Self {
        Self {
            player_quality: "auto".to_string(),
            captions_enabled: true,
            caption_theme: "default".to_string(),
            caption_size: 100,
            player_brightness: -1.0,
            player_volume: 1.0,
            playback_speed: 1.0,
            auto_next: true,
        }
    }
}

#[tauri::command]
fn get_player_prefs() -> Result<PlayerPrefs, String> {
    let cfg = config::load();
    Ok(PlayerPrefs {
        player_quality: cfg.player_quality,
        captions_enabled: cfg.captions_enabled,
        caption_theme: cfg.caption_theme,
        caption_size: cfg.caption_size,
        // 1.0 was the old default and there is no brightness setting in
        // the UI, so a saved 1.0 was never user-chosen — it forced every
        // playback to full brightness. Treat it as system default.
        player_brightness: if cfg.player_brightness >= 1.0 {
            -1.0
        } else {
            cfg.player_brightness
        },
        player_volume: cfg.player_volume,
        playback_speed: cfg.playback_speed,
        auto_next: cfg.auto_next,
    })
}

#[tauri::command]
fn save_player_prefs(prefs: PlayerPrefs) -> Result<(), String> {
    config::update(|cfg| {
        cfg.player_quality = prefs.player_quality;
        cfg.captions_enabled = prefs.captions_enabled;
        cfg.caption_theme = prefs.caption_theme;
        cfg.caption_size = prefs.caption_size.clamp(50, 200);
        cfg.player_brightness = if prefs.player_brightness < 0.0 {
            -1.0
        } else {
            prefs.player_brightness.clamp(0.02, 1.0)
        };
        cfg.player_volume = prefs.player_volume.clamp(0.0, 1.5);
        cfg.playback_speed = prefs.playback_speed.clamp(0.25, 4.0);
        cfg.auto_next = prefs.auto_next;
    });
    Ok(())
}

/// Wi-Fi-only gate for in-app torrent streaming (the backend cannot see
/// the network type — only Kotlin can). Android asks the PlayerPlugin;
/// desktop has no metered-mobile concept here, so it is always Wi-Fi.
/// Returns Result (every async Tauri command must — see AGENTS.md).
#[tauri::command]
async fn is_wifi_connected(app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<AndroidPlayerHandle<tauri::Wry>>();
        let res: Result<serde_json::Value, _> = handle.0.run_mobile_plugin("isWifiConnected", ());
        match res {
            Ok(v) => Ok(v
                .get("wifi")
                .and_then(|x: &serde_json::Value| x.as_bool())
                .unwrap_or(false)),
            Err(e) => Err(format!("Could not check Wi-Fi: {e}")),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(true)
    }
}

/// Network type for the large-file mobile-data warning: "wifi",
/// "cellular", or "unknown" (UI must not block on unknown). Desktop
/// is always "wifi". Async commands return Result (AGENTS.md).
#[tauri::command]
async fn get_network_type(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<AndroidPlayerHandle<tauri::Wry>>();
        let res: Result<serde_json::Value, _> = handle.0.run_mobile_plugin("getNetworkType", ());
        match res {
            Ok(v) => Ok(v
                .get("type")
                .and_then(|x: &serde_json::Value| x.as_str())
                .unwrap_or("unknown")
                .to_string()),
            Err(_) => Ok("unknown".to_string()),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok("wifi".to_string())
    }
}

#[derive(Serialize)]
pub struct PlayerState {
    pub position_seconds: u64,
    /// Real media length from the player (0 = unknown yet). Saved with
    /// progress so Continue Watching has a duration to measure against.
    pub duration_seconds: u64,
    pub next_requested: bool,
    pub prev_requested: bool,
    pub ended: bool,
    /// Android player activity destroyed (backed out / next / prev).
    /// Desktop: always false (session end is reported via `ended`).
    pub closed: bool,
    /// "Up next" countdown running — keep polling for next_requested.
    pub auto_next_pending: bool,
}

#[tauri::command]
fn get_player_state(app: tauri::AppHandle, state: State<'_, AppState>) -> PlayerState {
    #[cfg(target_os = "android")]
    {
        let _ = state;
        let handle = app.state::<AndroidPlayerHandle<tauri::Wry>>();
        let res: Result<serde_json::Value, _> = handle.0.run_mobile_plugin("getPlayerState", ());
        match res {
            Ok(v) => PlayerState {
                position_seconds: v
                    .get("positionSeconds")
                    .and_then(|x: &serde_json::Value| x.as_u64())
                    .unwrap_or(0),
                duration_seconds: v
                    .get("durationSeconds")
                    .and_then(|x: &serde_json::Value| x.as_u64())
                    .unwrap_or(0),
                next_requested: v
                    .get("nextRequested")
                    .and_then(|x: &serde_json::Value| x.as_bool())
                    .unwrap_or(false),
                prev_requested: v
                    .get("prevRequested")
                    .and_then(|x: &serde_json::Value| x.as_bool())
                    .unwrap_or(false),
                ended: v
                    .get("ended")
                    .and_then(|x: &serde_json::Value| x.as_bool())
                    .unwrap_or(false),
                closed: v
                    .get("closed")
                    .and_then(|x: &serde_json::Value| x.as_bool())
                    .unwrap_or(false),
                auto_next_pending: v
                    .get("autoNextPending")
                    .and_then(|x: &serde_json::Value| x.as_bool())
                    .unwrap_or(false),
            },
            Err(_) => PlayerState {
                position_seconds: 0,
                duration_seconds: 0,
                next_requested: false,
                prev_requested: false,
                ended: false,
                closed: false,
                auto_next_pending: false,
            },
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        let Ok(mut guard) = state.desktop_player.lock() else {
            return PlayerState {
                position_seconds: 0,
                duration_seconds: 0,
                next_requested: false,
                prev_requested: false,
                ended: false,
                closed: false,
                auto_next_pending: false,
            };
        };
        let Some(sess) = guard.as_mut() else {
            return PlayerState {
                position_seconds: 0,
                duration_seconds: 0,
                next_requested: false,
                prev_requested: false,
                ended: false,
                closed: false,
                auto_next_pending: false,
            };
        };
        if sess.running {
            if let Some(ref endpoint) = sess.ipc_endpoint {
                if let Ok(snap) = mpv_ipc::snapshot(endpoint, sess.bundled_mpv) {
                    if snap.position_seconds > 0.0 {
                        sess.last_position = snap.position_seconds as u64;
                    }
                    if snap.duration_seconds > 0.0 {
                        sess.last_duration = snap.duration_seconds as u64;
                    }
                }
            }
            if let Some(ref sf) = sess.state_file {
                if let Ok(raw) = std::fs::read_to_string(sf) {
                    if let Ok(st) =
                        serde_json::from_str::<moviebox_tui::history::PendingPlaybackState>(&raw)
                    {
                        sess.last_position = st.progress_seconds;
                        if let Some(d) = st.duration_seconds.filter(|&d| d > 0) {
                            sess.last_duration = d;
                        }
                    }
                }
            }
        }
        let next_req = sess.next_requested;
        sess.next_requested = false;
        PlayerState {
            position_seconds: sess.last_position,
            duration_seconds: sess.last_duration,
            next_requested: next_req,
            prev_requested: false,
            ended: sess.ended,
            closed: false,
            auto_next_pending: false,
        }
    }
}

/// Desktop embedded-player track list (real mpv track-list via IPC).
#[cfg(not(target_os = "android"))]
#[tauri::command]
fn get_desktop_tracks(state: State<'_, AppState>) -> mpv_ipc::DesktopPlayerTracks {
    let Ok(guard) = state.desktop_player.lock() else {
        return mpv_ipc::DesktopPlayerTracks::idle(false);
    };
    let Some(sess) = guard.as_ref() else {
        return mpv_ipc::DesktopPlayerTracks::idle(false);
    };
    if !sess.running {
        return mpv_ipc::DesktopPlayerTracks::idle(sess.bundled_mpv);
    }
    match sess.ipc_endpoint.as_deref() {
        Some(endpoint) => mpv_ipc::snapshot(endpoint, sess.bundled_mpv)
            .unwrap_or_else(|_| mpv_ipc::DesktopPlayerTracks::idle(sess.bundled_mpv)),
        None => mpv_ipc::DesktopPlayerTracks::idle(sess.bundled_mpv),
    }
}

/// Android stub: its built-in player has its own track picker, and the
/// mpv IPC module is not compiled into the APK at all.
#[cfg(target_os = "android")]
#[tauri::command]
fn get_desktop_tracks(state: State<'_, AppState>) -> serde_json::Value {
    let _ = state;
    serde_json::json!({
        "running": false, "bundled": false, "audio": [], "subtitles": [],
        "position_seconds": 0.0, "duration_seconds": 0.0,
        "paused": false, "volume": 100.0
    })
}

/// Drive the desktop mpv over IPC from our UI.
/// action: "set-audio" | "set-subtitle" (value = track id, -1 = off for
/// subtitles) | "toggle-pause" | "seek" (value = relative seconds) |
/// "volume" (value = 0-150) | "volume-up" | "volume-down".
#[cfg(not(target_os = "android"))]
#[tauri::command]
fn desktop_player_control(
    state: State<'_, AppState>,
    action: String,
    value: Option<f64>,
) -> Result<(), String> {
    let endpoint = {
        let guard = state
            .desktop_player
            .lock()
            .map_err(|_| "player state unavailable".to_string())?;
        let sess = guard
            .as_ref()
            .filter(|s| s.running)
            .ok_or_else(|| "No desktop playback running".to_string())?;
        sess.ipc_endpoint
            .clone()
            .ok_or_else(|| "Player has no IPC channel (VLC)".to_string())?
    };
    match action.as_str() {
        "set-audio" => {
            let id = value.ok_or("track id required")? as i64;
            mpv_ipc::set_property(&endpoint, "aid", serde_json::json!(id))?;
        }
        "set-subtitle" => {
            let id = value.ok_or("track id required")? as i64;
            if id < 0 {
                mpv_ipc::set_property(&endpoint, "sid", serde_json::json!("no"))?;
            } else {
                mpv_ipc::set_property(&endpoint, "sid", serde_json::json!(id))?;
                mpv_ipc::set_property(&endpoint, "sub-visibility", serde_json::json!(true))?;
            }
        }
        "toggle-pause" => {
            mpv_ipc::command(&endpoint, serde_json::json!(["cycle", "pause"]))?;
        }
        "seek" => {
            let secs = value.ok_or("seek seconds required")?;
            mpv_ipc::command(&endpoint, serde_json::json!(["seek", secs, "relative"]))?;
        }
        "volume" => {
            let vol = value.ok_or("volume required")?.clamp(0.0, 150.0);
            mpv_ipc::set_property(&endpoint, "volume", serde_json::json!(vol))?;
        }
        "volume-up" | "volume-down" => {
            let delta = if action == "volume-up" { 5.0 } else { -5.0 };
            let current = mpv_ipc::get_property(&endpoint, "volume")
                .ok()
                .and_then(|v| v.as_f64())
                .unwrap_or(100.0);
            mpv_ipc::set_property(
                &endpoint,
                "volume",
                serde_json::json!((current + delta).clamp(0.0, 150.0)),
            )?;
        }
        other => return Err(format!("Unknown desktop player action: {other}")),
    }
    Ok(())
}

#[cfg(target_os = "android")]
#[tauri::command]
fn desktop_player_control(
    state: State<'_, AppState>,
    action: String,
    value: Option<f64>,
) -> Result<(), String> {
    let _ = (state, action, value);
    Err("Desktop player control is not available on Android".to_string())
}

#[cfg(target_os = "android")]
fn init_android_player_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("android-player")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.moviebox.gui", "PlayerPlugin")?;
            app.manage(AndroidPlayerHandle(handle));
            Ok(())
        })
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let state = AppState {
        service: Arc::new(MovieBoxService::new()),
        downloads: Arc::new(Mutex::new(Vec::new())),
        download_controls: Arc::new(Mutex::new(HashMap::new())),
        proxy: Arc::new(Mutex::new(None)),
        torrent_stream: Arc::new(Mutex::new(None)),
        #[cfg(not(target_os = "android"))]
        desktop_player: Arc::new(std::sync::Mutex::new(None)),
    };

    let builder = tauri::Builder::default().manage(state).setup(|app| {
        #[cfg(target_os = "android")]
        {
            if let Ok(data_dir) = app.path().app_data_dir() {
                let _ = std::fs::create_dir_all::<&PathBuf>(&data_dir);
                let cfg_dir = data_dir.join("config");
                let dl_dir = data_dir.join("downloads");
                let _ = std::fs::create_dir_all(&cfg_dir);
                let _ = std::fs::create_dir_all(&dl_dir);
                unsafe {
                    std::env::set_var("MOVIEBOX_CONFIG_DIR", &cfg_dir);
                    std::env::set_var("MOVIEBOX_DATA_DIR", &data_dir);
                }
                config::update(|cfg| {
                    if cfg.download_dir.is_none() {
                        cfg.download_dir = Some(dl_dir.to_string_lossy().into_owned());
                    }
                });
            }
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                let _ = std::fs::create_dir_all(&cache_dir);
                unsafe {
                    std::env::set_var("MOVIEBOX_CACHE_DIR", &cache_dir);
                }
            }
        }
        #[cfg(not(target_os = "android"))]
        let _ = app;
        Ok(())
    });

    #[cfg(target_os = "android")]
    let builder = builder.plugin(init_android_player_plugin());

    builder
        .invoke_handler(tauri::generate_handler![
            search_media,
            get_homepage_catalog,
            get_provider_browse_catalog,
            get_merged_browse_catalog,
            get_media_details,
            get_episode_streams,
            find_alternatives,
            set_provider_pin,
            clear_provider_pin,
            get_provider_pin,
            play_media,
            get_addons,
            install_addon_preset,
            set_addon_debrid,
            remove_addon,
            open_magnet,
            open_external_url,
            save_watch_progress,
            start_download,
            pause_download,
            retry_download,
            delete_download,
            get_downloads,
            get_downloaded_library,
            delete_local_file,
            open_in_folder,
            get_history,
            remove_history_item,
            clear_history,
            get_favorites,
            toggle_favorite,
            get_live_channels,
            add_tv_playlist,
            get_settings,
            save_settings,
            get_player_prefs,
            save_player_prefs,
            get_player_state,
            get_desktop_tracks,
            desktop_player_control,
            app_update::check_app_update,
            app_update::download_app_update,
            app_update::install_app_update,
            app_update::open_install_settings,
            app_update::get_update_settings,
            app_update::save_update_settings,
            torrent_stream::start_torrent_stream,
            torrent_stream::stop_torrent_stream,
            torrent_stream::get_torrent_stream_status,
            preview_channel::get_preview_token,
            preview_channel::save_preview_token,
            preview_channel::clear_preview_token,
            preview_channel::check_preview_build,
            preview_channel::download_preview_build,
            is_wifi_connected,
            get_network_type,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

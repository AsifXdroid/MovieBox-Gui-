mod app_update;
mod stream_proxy;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use stream_proxy::{LocalStreamProxy, StreamEntry};

use moviebox_tui::config::{self, Config};
use moviebox_tui::download::{self, safe_file_stem};
use moviebox_tui::favorites::{FavoriteItem, FavoritesManager};
use moviebox_tui::history::{HistoryManager, WatchHistoryItem};
use moviebox_tui::player::{self, PlayerKind};
use moviebox_tui::providers::models::{
    CatalogItem, MediaDetails, ProviderKind, Release, ResolutionIntent, SubtitleOption,
};
use moviebox_tui::providers::tv::{Channel, M3UParser};
use moviebox_tui::providers::ReleaseProvider;
use moviebox_tui::service::MovieBoxService;
use serde::{Deserialize, Serialize};
use tauri::{Manager, State};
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

pub struct AppState {
    pub service: Arc<MovieBoxService>,
    pub downloads: Arc<Mutex<Vec<UiDownloadItem>>>,
    pub download_controls: Arc<Mutex<HashMap<String, DownloadControl>>>,
    pub proxy: Arc<Mutex<Option<LocalStreamProxy>>>,
}

#[derive(Serialize)]
pub struct PreparedStream {
    pub stream_url: String,
    pub subtitle_vtt_url: Option<String>,
    pub transmux_url: String,
    /// True when the primary url is the transmux endpoint (HEVC/DASH case).
    pub is_transmuxed: bool,
    /// True when the primary url ends in .m3u8.
    pub is_hls: bool,
}

#[derive(Serialize)]
pub struct StreamsResponse {
    pub releases: Vec<Release>,
    pub subtitles: Vec<SubtitleOption>,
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
    pub quality: Option<String>,
    #[serde(default)]
    pub all_releases: Option<Vec<Release>>,
}

#[derive(Clone, Deserialize)]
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

#[tauri::command]
async fn get_episode_streams(
    state: State<'_, AppState>,
    provider: String,
    id: String,
    season: usize,
    episode: usize,
    sibling_ids: Vec<String>,
) -> Result<StreamsResponse, String> {
    let kind = parse_provider(Some(&provider));
    let releases = match kind {
        ProviderKind::MovieBox => state
            .service
            .client
            .episode_streams(&id, season, episode)
            .await
            .map_err(|e| e.user_message(kind))?,
        ProviderKind::FourKHdHub => {
            let client = state
                .service
                .fourk_client
                .as_ref()
                .ok_or_else(|| "4KHDHub provider is unavailable".to_string())?;
            client
                .episode_streams(&id, season, episode)
                .await
                .map_err(|e| e.user_message(kind))?
        }
        ProviderKind::Dramachi => {
            ReleaseProvider::episode_streams(&state.service.dramachi_client, &id, season, episode)
                .await
                .map_err(|e| e.user_message(kind))?
        }
        ProviderKind::Addons => {
            let addons = config::load_addons();
            let (rels, _errs) = moviebox_tui::providers::addons::aggregate_streams(
                &state.service.addon_client,
                &addons,
                &id,
                season,
                episode,
                season > 0 || episode > 0,
            )
            .await;
            rels
        }
        ProviderKind::BdixCircleFtp => state
            .service
            .circleftp_client
            .episode_streams(&id, season, episode)
            .await
            .map_err(|e| e.user_message(kind))?,
        ProviderKind::BdixDhakaFlix => state
            .service
            .dhakaflix_client
            .episode_streams(&id, season, episode)
            .await
            .map_err(|e| e.user_message(kind))?,
    };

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
    })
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
            let (proxied_url, proxied_sub, _) = proxy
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
                let Some(mirror) = rel.mirrors.first() else {
                    continue;
                };
                let label = rel
                    .quality
                    .clone()
                    .filter(|q| !q.trim().is_empty())
                    .unwrap_or_else(|| {
                        let h = rel.resolution_u64();
                        if h > 0 { format!("{h}p") } else { "Auto".to_string() }
                    });
                if !seen_labels.insert(label.clone()) {
                    continue;
                }
                let r_url = mirror.resolver_url.clone();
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
                    let (p_url, _, _) = proxy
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
            "brightness": req.brightness,
            "volume": req.volume,
            "quality": req.quality,
            "qualityOptions": quality_options_json,
        });
        let resp: serde_json::Value = handle
            .0
            .run_mobile_plugin("launchPlayer", payload)
            .map_err(|e| format!("Failed to launch Android player: {e}"))?;
        let launch_msg = resp
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Opened in Android player")
            .to_string();

        if !req.subject_id.is_empty() && req.provider != "live" {
            let mut hist = HistoryManager::new();
            let stype = if req.media_type.eq_ignore_ascii_case("series") { 2 } else { 1 };
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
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
                progress_seconds: 0,
                completed: false,
                stream_filename: None,
            };
            hist.record_start(&entry, 0);
            hist.save();
        }
        return Ok(launch_msg);
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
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

        // External players other than mpv are no longer offered: VLC/IINA/MX
        // and the old chooser all fall back to mpv (embedded is the default
        // in the UI; mpv stays only as the desktop external fallback).
        let player_kind = match PlayerKind::parse(&req.player) {
            Some(PlayerKind::Vlc) | Some(PlayerKind::Iina) => PlayerKind::Mpv,
            Some(kind) => kind,
            None => match req.player.to_ascii_lowercase().as_str() {
                "mx" | "chooser" => PlayerKind::Mpv,
                // Unknown player name: only mpv is an acceptable fallback;
                // never silently fall back to VLC/IINA.
                _ => player::detect()
                    .into_iter()
                    .find(|k| *k == PlayerKind::Mpv)
                    .ok_or_else(|| "No supported media player (mpv) detected".to_string())?,
            },
        };

        let mut cmd = player::command(
            player_kind,
            &stream_url,
            subtitle_path.as_deref(),
            &headers,
            None,
            req.resume_seconds,
            Some((
                kind.cache_key(),
                &req.subject_id,
                req.season,
                req.episode,
            )),
            max_height,
        );
        player::configure_detached_process(&mut cmd);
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
        cmd.spawn()
            .map_err(|e| format!("Failed to launch {}: {e}", player_kind.label()))?;

        // Persist playback start to MovieBox watch history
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
            let entry = WatchHistoryItem {
                provider: kind.cache_key().to_string(),
                subject_id: req.subject_id,
                title: req.title.clone(),
                cover_url: req.cover_url,
                stype,
                release_year: req.year.unwrap_or_default(),
                season: req.season,
                episode: req.episode,
                timestamp: now,
                duration_seconds: None,
                progress_seconds: 0,
                completed: false,
                stream_filename: None,
            };
            hist.record_start(&entry, 0);
            hist.save();
        }

        Ok(format!("Launched {} for {}", player_kind.label(), req.title))
    }
}

async fn spawn_download_worker(
    service: Arc<MovieBoxService>,
    downloads_ref: Arc<Mutex<Vec<UiDownloadItem>>>,
    proxy_mutex: Arc<Mutex<Option<LocalStreamProxy>>>,
    dl_id: String,
    dest: PathBuf,
    req: DownloadRequest,
    cancel: Arc<AtomicBool>,
    pid_slot: Arc<Mutex<Option<u32>>>,
) -> Result<(), String> {
    let mirror = req
        .release
        .mirrors
        .first()
        .ok_or_else(|| "No download mirror available".to_string())?;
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
            return Ok(());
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
            let (proxy_url, _, _) = proxy
                .register(StreamEntry {
                    url: download_url,
                    headers: dl_headers,
                    subtitle_url: None,
                })
                .await;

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
                                    if let Some(entry) = list.iter_mut().find(|d| d.id == dl_id_poll) {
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
                            Ok(out) => err_msg = String::from_utf8_lossy(&out.stderr).trim().to_string(),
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
                let final_size = tokio::fs::metadata(&dest).await.map(|m| m.len()).unwrap_or(0);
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

        tokio::spawn(async move {
            let dl_id_cb = dl_id.clone();
            let downloads_cb = Arc::clone(&downloads_ref);
            let res = download::download(&client, &download_url, &dest, Arc::clone(&cancel), move |prog| {
                let downloads_inner = Arc::clone(&downloads_cb);
                let id_inner = dl_id_cb.clone();
                tokio::spawn(async move {
                    let mut list = downloads_inner.lock().await;
                    if let Some(entry) = list.iter_mut().find(|d| d.id == id_inner) {
                        entry.downloaded = prog.downloaded;
                        entry.total = prog.total;
                        entry.bytes_per_second = prog.bytes_per_second;
                        entry.percent = prog
                            .total
                            .filter(|&t| t > 0)
                            .map(|t| ((prog.downloaded as f64 / t as f64) * 100.0).min(100.0))
                            .unwrap_or(0.0);
                    }
                });
            })
            .await;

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
                    }
                    Err(e) => {
                        entry.status = format!("Failed: {}", e.user_message());
                    }
                }
            }
        });
    }
    Ok(())
}

#[tauri::command]
async fn start_download(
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

    let cancel = Arc::new(AtomicBool::new(false));
    let pid_slot = Arc::new(Mutex::new(None));

    {
        let mut list = state.downloads.lock().await;
        list.insert(0, item.clone());
    }
    {
        let mut ctrls = state.download_controls.lock().await;
        ctrls.insert(
            dl_id.clone(),
            DownloadControl {
                cancel: Arc::clone(&cancel),
                pid: Arc::clone(&pid_slot),
                req: req.clone(),
                dest: dest.clone(),
            },
        );
    }

    spawn_download_worker(
        Arc::clone(&state.service),
        Arc::clone(&state.downloads),
        Arc::clone(&state.proxy),
        dl_id,
        dest,
        req,
        cancel,
        pid_slot,
    )
    .await?;

    Ok(item)
}

#[tauri::command]
async fn pause_download(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let ctrl = state.download_controls.lock().await.get(&id).cloned();
    if let Some(c) = ctrl {
        c.cancel.store(true, Ordering::SeqCst);
        if let Some(pid) = *c.pid.lock().await {
            let _ = std::process::Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .status();
        }
    }
    let mut list = state.downloads.lock().await;
    if let Some(entry) = list.iter_mut().find(|d| d.id == id) {
        entry.status = "Paused".to_string();
        entry.bytes_per_second = 0.0;
    }
    Ok(())
}

#[tauri::command]
async fn retry_download(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let ctrl = state
        .download_controls
        .lock()
        .await
        .get(&id)
        .cloned()
        .ok_or_else(|| "Download entry not found".to_string())?;
    ctrl.cancel.store(false, Ordering::SeqCst);
    {
        let mut list = state.downloads.lock().await;
        if let Some(entry) = list.iter_mut().find(|d| d.id == id) {
            entry.status = "Downloading".to_string();
            entry.bytes_per_second = 0.0;
        }
    }
    spawn_download_worker(
        Arc::clone(&state.service),
        Arc::clone(&state.downloads),
        Arc::clone(&state.proxy),
        id,
        ctrl.dest,
        ctrl.req,
        ctrl.cancel,
        ctrl.pid,
    )
    .await
}

#[tauri::command]
async fn delete_download(
    state: State<'_, AppState>,
    id: String,
    delete_file: bool,
) -> Result<(), String> {
    if let Some(c) = state.download_controls.lock().await.remove(&id) {
        c.cancel.store(true, Ordering::SeqCst);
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
        }
    }
    let mut list = state.downloads.lock().await;
    list.retain(|d| d.id != id);
    Ok(())
}

fn collect_media_files(dir: &std::path::Path, out: &mut Vec<LocalMediaFile>, base: &std::path::Path) {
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
                let category = if comps.first().is_some_and(|c| c.eq_ignore_ascii_case("Series")) {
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
    files.sort_by(|a, b| b.modified.cmp(&a.modified));
    Ok(files)
}

#[tauri::command]
fn delete_local_file(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if p.exists() {
        std::fs::remove_file(&p).map_err(|e| format!("Failed to delete file: {e}"))?;
    }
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
fn remove_history_item(provider: String, subject_id: String, season: usize, episode: usize) -> Result<(), String> {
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

/// Built-in player name for this target ("builtin" on Android, "embedded"
/// on desktop).
fn builtin_player_name() -> String {
    #[cfg(target_os = "android")]
    return "builtin".to_string();
    #[cfg(not(target_os = "android"))]
    return "embedded".to_string();
}

/// Map legacy external-player names (MX/VLC/IINA/chooser) to the built-in
/// player; anything else passes through unchanged.
fn normalize_default_player(value: &str) -> String {
    match value.to_ascii_lowercase().as_str() {
        "mx" | "vlc" | "iina" | "chooser" => builtin_player_name(),
        _ => value.to_string(),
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
            .and_then(|v| v.get("players").and_then(|p| p.as_array()).cloned())
            .map(|arr| {
                arr.into_iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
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
        vec!["embedded".to_string(), "mpv".to_string()]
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
    })
}

#[tauri::command]
fn save_settings(
    default_player: String,
    active_provider: String,
    download_dir: Option<String>,
) -> Result<(), String> {
    let mut cfg: Config = config::load();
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
    config::save(&cfg);
    Ok(())
}

#[tauri::command]
async fn prepare_embedded_stream(
    state: State<'_, AppState>,
    req: PlayRequest,
) -> Result<PreparedStream, String> {
    let kind = parse_provider(Some(&req.provider));
    let mut headers: Vec<(String, String)> = Vec::new();

    let mut is_hevc_or_dash = false;
    let raw_url = if let Some(direct) = req.direct_url {
        direct
    } else if let Some(release) = req.release {
        let codec_lower = release.codec.as_deref().unwrap_or("").to_ascii_lowercase();
        let fname_lower = release.filename.to_ascii_lowercase();
        is_hevc_or_dash = codec_lower.contains("hevc")
            || codec_lower.contains("265")
            || fname_lower.contains("hevc")
            || fname_lower.contains("265");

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

    if raw_url.to_ascii_lowercase().contains("h265") || raw_url.to_ascii_lowercase().contains(".mpd")
    {
        is_hevc_or_dash = true;
    }

    // Ensure local proxy is running
    let proxy = {
        let mut guard = state.proxy.lock().await;
        if guard.is_none() {
            *guard = Some(LocalStreamProxy::start().await?);
        }
        guard.clone().ok_or("Stream proxy unavailable")?
    };

    let (stream_url, subtitle_vtt_url, transmux_url) = proxy
        .register(StreamEntry {
            url: raw_url,
            headers,
            subtitle_url: req.subtitle_url,
        })
        .await;

    // On Linux WebKitGTK without HEVC GStreamer decoder, start HEVC/DASH streams
    // directly on the live H.264 transmux endpoint so playback starts cleanly.
    let primary_url = if is_hevc_or_dash {
        transmux_url.clone()
    } else {
        stream_url
    };

    // Record watch start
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
            progress_seconds: req.resume_seconds.unwrap_or(0),
            completed: false,
            stream_filename: None,
        };
        hist.record_start(&entry, req.resume_seconds.unwrap_or(0));
        hist.save();
    }

    Ok(PreparedStream {
        stream_url: primary_url.clone(),
        subtitle_vtt_url,
        transmux_url: transmux_url.clone(),
        is_transmuxed: primary_url == transmux_url,
        is_hls: primary_url.to_ascii_lowercase().ends_with(".m3u8"),
    })
}

#[tauri::command]
fn save_watch_progress(
    provider: String,
    subject_id: String,
    season: usize,
    episode: usize,
    position_seconds: u64,
    duration_seconds: u64,
) -> Result<(), String> {
    if subject_id.is_empty() || provider == "live" {
        return Ok(());
    }
    let kind = parse_provider(Some(&provider));
    let mut hist = HistoryManager::new();
    if let Some(existing) = hist
        .get_item(kind.cache_key(), &subject_id, season, episode, None)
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
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(default)]
pub struct PlayerPrefs {
    pub player_quality: String,
    pub captions_enabled: bool,
    pub caption_theme: String,
    pub caption_size: u32,
    pub player_brightness: f32,
    pub player_volume: f32,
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
            player_brightness: 1.0,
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
        player_brightness: cfg.player_brightness,
        player_volume: cfg.player_volume,
        playback_speed: cfg.playback_speed,
        auto_next: cfg.auto_next,
    })
}

#[tauri::command]
fn save_player_prefs(prefs: PlayerPrefs) -> Result<(), String> {
    let mut cfg = config::load();
    cfg.player_quality = prefs.player_quality;
    cfg.captions_enabled = prefs.captions_enabled;
    cfg.caption_theme = prefs.caption_theme;
    cfg.caption_size = prefs.caption_size;
    cfg.player_brightness = prefs.player_brightness;
    cfg.player_volume = prefs.player_volume;
    cfg.playback_speed = prefs.playback_speed;
    cfg.auto_next = prefs.auto_next;
    config::save(&cfg);
    Ok(())
}

#[derive(Serialize)]
pub struct PlayerState {
    pub position_seconds: u64,
    pub next_requested: bool,
    pub prev_requested: bool,
    pub ended: bool,
}

#[tauri::command]
fn get_player_state(app: tauri::AppHandle) -> PlayerState {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<AndroidPlayerHandle<tauri::Wry>>();
        let res: Result<serde_json::Value, _> = handle.0.run_mobile_plugin("getPlayerState", ());
        match res {
            Ok(v) => PlayerState {
                position_seconds: v
                    .get("positionSeconds")
                    .and_then(|x| x.as_u64())
                    .unwrap_or(0),
                next_requested: v
                    .get("nextRequested")
                    .and_then(|x| x.as_bool())
                    .unwrap_or(false),
                prev_requested: v
                    .get("prevRequested")
                    .and_then(|x| x.as_bool())
                    .unwrap_or(false),
                ended: v.get("ended").and_then(|x| x.as_bool()).unwrap_or(false),
            },
            Err(_) => PlayerState {
                position_seconds: 0,
                next_requested: false,
                prev_requested: false,
                ended: false,
            },
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        PlayerState {
            position_seconds: 0,
            next_requested: false,
            prev_requested: false,
            ended: false,
        }
    }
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
    };

    let builder = tauri::Builder::default()
        .manage(state)
        .setup(|app| {
            #[cfg(target_os = "android")]
            {
                if let Ok(data_dir) = app.path().app_data_dir() {
                    let _ = std::fs::create_dir_all(&data_dir);
                    let cfg_dir = data_dir.join("config");
                    let dl_dir = data_dir.join("downloads");
                    let _ = std::fs::create_dir_all(&cfg_dir);
                    let _ = std::fs::create_dir_all(&dl_dir);
                    unsafe {
                        std::env::set_var("MOVIEBOX_CONFIG_DIR", &cfg_dir);
                        std::env::set_var("MOVIEBOX_DATA_DIR", &data_dir);
                    }
                    let mut cfg = config::load();
                    if cfg.download_dir.is_none() {
                        cfg.download_dir = Some(dl_dir.to_string_lossy().into_owned());
                        config::save(&cfg);
                    }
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
            get_media_details,
            get_episode_streams,
            play_media,
            prepare_embedded_stream,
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
            app_update::check_app_update,
            app_update::download_app_update,
            app_update::install_app_update,
            app_update::open_install_settings,
            app_update::get_update_settings,
            app_update::save_update_settings,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

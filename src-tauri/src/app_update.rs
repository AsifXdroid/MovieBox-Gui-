//! Android-first in-app update for the MovieBox GUI.
//!
//! How it works (see docs/android-updates.md for the full story):
//!   1. `check_app_update` asks the GitHub Releases API for the latest
//!      release of **AsifXdroid/MovieBox-Gui-** (NOT the upstream
//!      mesamirh/MovieBox-Tui repo - the updater in `moviebox-core` is for
//!      the TUI binary only and must not be reused here) and compares its
//!      tag with this build's version (`CARGO_PKG_VERSION`).
//!   2. `download_app_update` streams the release APK into the app cache
//!      dir and emits `app-update-progress` events while it does so.
//!   3. `install_app_update` hands the downloaded APK to the Android
//!      `PlayerPlugin.installUpdate` command, which opens the system
//!      package installer via a FileProvider URI.
//!
//! Android CANNOT install silently: the user must tap Install in the
//! system installer, and the new APK must be signed with the SAME key as
//! the installed app or the install fails. A debug APK can never update
//! a release install (and vice versa). This module never pretends
//! otherwise - it only launches the installer and reports what happened.
//!
//! Persistence: `auto_update` and `last_update_check` live in the same
//! config.json as the rest of the app settings
//! (`moviebox_tui::config::load/save`). Checks are throttled to at most
//! once every 6 hours unless the user forces a check from Settings.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use futures::StreamExt;
use moviebox_tui::config;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

/// GitHub repo that publishes the GUI releases. Do NOT point this at
/// mesamirh/MovieBox-Tui - that repo ships the TUI binary, not this app.
pub const UPDATE_OWNER: &str = "AsifXdroid";
pub const UPDATE_REPO: &str = "MovieBox-Gui-";

/// Minimum time between automatic (non-forced) update checks.
pub const CHECK_THROTTLE_SECS: u64 = 6 * 60 * 60;

/// Release asset produced by `.github/workflows/android-release.yml`.
/// The checker only accepts this exact name, so an unsigned/debug APK
/// (published under a `-debug` name, if at all) is never offered as an
/// update to a release install.
pub fn expected_apk_name(version: &str) -> String {
    format!("MovieBox-Android-{version}.apk")
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Semver-ish comparison: true when `latest` is newer than `current`.
/// Handles an optional leading `v`. Falls back to a plain string
/// comparison for non-semver tags (any different tag counts as newer).
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    let parse = |v: &str| {
        let v = v.trim_start_matches('v');
        let parts: Vec<u64> = v
            .split(|c| c == '.' || c == '-')
            .filter_map(|p| p.parse::<u64>().ok())
            .collect();
        parts
    };
    let cur = parse(current);
    let lat = parse(latest);
    if cur.is_empty() || lat.is_empty() {
        return latest.trim_start_matches('v') != current.trim_start_matches('v');
    }
    let len = cur.len().max(lat.len());
    for i in 0..len {
        let c = cur.get(i).copied().unwrap_or(0);
        let l = lat.get(i).copied().unwrap_or(0);
        if l != c {
            return l > c;
        }
    }
    false
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppUpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub tag: String,
    pub notes: String,
    pub apk_url: Option<String>,
    pub apk_size: Option<u64>,
    pub update_available: bool,
    /// True when the 6h throttle skipped the network check.
    pub throttled: bool,
    pub checked_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadedUpdate {
    pub path: String,
    pub bytes: u64,
    pub filename: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallUpdateResult {
    /// "launched" | "needs_permission" | "error"
    pub status: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateSettings {
    pub auto_update: bool,
    pub last_update_check: u64,
}

#[tauri::command]
pub fn get_update_settings() -> UpdateSettings {
    let cfg = config::load();
    UpdateSettings {
        auto_update: cfg.auto_update,
        last_update_check: cfg.last_update_check,
    }
}

#[tauri::command]
pub fn save_update_settings(auto_update: bool) -> Result<UpdateSettings, String> {
    let mut cfg = config::load();
    cfg.auto_update = auto_update;
    config::save(&cfg);
    Ok(UpdateSettings {
        auto_update: cfg.auto_update,
        last_update_check: cfg.last_update_check,
    })
}

fn github_client() -> Result<reqwest::Client, String> {
    moviebox_tui::net::http_client_builder_base()
        .user_agent("MovieBox-GUI")
        .timeout(std::time::Duration::from_secs(30))
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))
}

#[tauri::command]
pub async fn check_app_update(forced: bool) -> Result<AppUpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let cfg = config::load();
    let now = now_secs();

    // Throttle automatic checks; a forced check from Settings always runs.
    if !forced && cfg.last_update_check > 0 && now.saturating_sub(cfg.last_update_check) < CHECK_THROTTLE_SECS {
        return Ok(AppUpdateInfo {
            current_version: current.clone(),
            latest_version: current,
            tag: String::new(),
            notes: String::new(),
            apk_url: None,
            apk_size: None,
            update_available: false,
            throttled: true,
            checked_at: cfg.last_update_check,
        });
    }

    let url = format!(
        "https://api.github.com/repos/{UPDATE_OWNER}/{UPDATE_REPO}/releases/latest"
    );
    let client = github_client()?;
    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("GitHub request failed: {e}"))?;
    let status = resp.status();
    if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(format!("GitHub API rate limited ({status}) - try again later"));
    }
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err("No GitHub Release published for MovieBox-Gui- yet - publish one first (see docs/android-updates.md)".to_string());
    }
    if !status.is_success() {
        return Err(format!("GitHub API {status}"));
    }
    let item: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("bad GitHub JSON: {e}"))?;
    let tag = item["tag_name"].as_str().unwrap_or("").to_string();
    let latest = tag.trim_start_matches('v').to_string();
    let notes = item["body"].as_str().unwrap_or("").to_string();

    // Only the signed release APK counts - never a debug/unsigned asset.
    let expected = expected_apk_name(&latest);
    let (apk_url, apk_size) = item["assets"]
        .as_array()
        .and_then(|assets| {
            assets.iter().find(|a| a["name"].as_str() == Some(expected.as_str()))
        })
        .map(|a| {
            (
                a["browser_download_url"].as_str().map(|s| s.to_string()),
                a["size"].as_u64(),
            )
        })
        .unwrap_or((None, None));

    let update_available = is_newer_version(&current, &latest) && apk_url.is_some();

    // Remember when we last checked, so the 6h throttle persists.
    let mut cfg = config::load();
    cfg.last_update_check = now;
    config::save(&cfg);

    Ok(AppUpdateInfo {
        current_version: current,
        latest_version: latest,
        tag,
        notes,
        apk_url,
        apk_size,
        update_available,
        throttled: false,
        checked_at: now,
    })
}

fn update_cache_dir() -> Result<PathBuf, String> {
    let dir = config::cache_dir().join("updates");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("failed to create update cache dir: {e}"))?;
    Ok(dir)
}

#[tauri::command]
pub async fn download_app_update(
    app: AppHandle,
    apk_url: String,
    expected_size: Option<u64>,
) -> Result<DownloadedUpdate, String> {
    // Only allow downloads from GitHub release hosts.
    let parsed = url::Url::parse(&apk_url).map_err(|e| format!("bad APK URL: {e}"))?;
    let host = parsed.host_str().unwrap_or("");
    if host != "github.com" && host != "objects.githubusercontent.com" {
        return Err(format!("refusing APK download from unexpected host: {host}"));
    }
    let filename = parsed
        .path_segments()
        .and_then(|mut s| s.next_back())
        .filter(|n| n.ends_with(".apk"))
        .ok_or_else(|| "APK URL does not point at an .apk file".to_string())?
        .to_string();

    let dir = update_cache_dir()?;
    let tmp_path = dir.join(format!("{filename}.part"));
    let final_path = dir.join(&filename);

    let client = github_client()?;
    let resp = client
        .get(&apk_url)
        .send()
        .await
        .map_err(|e| format!("APK download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("APK download failed: HTTP {}", resp.status()));
    }
    let total = resp.content_length().or(expected_size).unwrap_or(0);

    let mut file = tokio::fs::File::create(&tmp_path)
        .await
        .map_err(|e| format!("failed to create APK file: {e}"))?;
    let mut downloaded: u64 = 0;
    let mut stream = resp.bytes_stream();
    use tokio::io::AsyncWriteExt;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("APK download interrupted: {e}"))?;
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("failed to write APK: {e}"))?;
        downloaded += chunk.len() as u64;
        // Progress events: the frontend listens for `app-update-progress`.
        let _ = app.emit(
            "app-update-progress",
            serde_json::json!({ "downloaded": downloaded, "total": total }),
        );
    }
    file.flush().await.ok();
    drop(file);

    if let Some(expected) = expected_size {
        if expected > 0 && downloaded != expected {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(format!(
                "APK download incomplete: got {downloaded} bytes, expected {expected}"
            ));
        }
    }
    tokio::fs::rename(&tmp_path, &final_path)
        .await
        .map_err(|e| format!("failed to finalise APK: {e}"))?;

    Ok(DownloadedUpdate {
        path: final_path.to_string_lossy().into_owned(),
        bytes: downloaded,
        filename,
    })
}

/// Android only: open the system package installer for a downloaded APK.
/// On desktop this is not supported yet - the user updates via the
/// desktop installer / package manager instead.
#[tauri::command]
pub async fn install_app_update(app: AppHandle, path: String) -> Result<InstallUpdateResult, String> {
    #[cfg(target_os = "android")]
    {
        let p = PathBuf::from(&path);
        if !p.exists() {
            return Err("Downloaded APK not found - download it again".to_string());
        }
        if p.extension().and_then(|e| e.to_str()) != Some("apk") {
            return Err("Not an APK file".to_string());
        }
        let handle = app.state::<super::AndroidPlayerHandle<tauri::Wry>>();
        let payload = serde_json::json!({ "apkPath": path });
        let resp: serde_json::Value = handle
            .0
            .run_mobile_plugin("installUpdate", payload)
            .map_err(|e| format!("Failed to launch installer: {e}"))?;
        Ok(InstallUpdateResult {
            status: resp
                .get("status")
                .and_then(|v: &serde_json::Value| v.as_str())
                .unwrap_or("launched")
                .to_string(),
            message: resp
                .get("message")
                .and_then(|v: &serde_json::Value| v.as_str())
                .unwrap_or("Installer opened")
                .to_string(),
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, path);
        Err("In-app APK install is Android only - on desktop, download the new installer from the GitHub Release instead".to_string())
    }
}

/// Android only: open the "Install unknown apps" settings page for this
/// app, used when the user has not yet allowed installs from this source.
#[tauri::command]
pub async fn open_install_settings(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<super::AndroidPlayerHandle<tauri::Wry>>();
        handle
            .0
            .run_mobile_plugin::<()>("openInstallSettings", serde_json::json!({}))
            .map_err(|e| format!("Failed to open install settings: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err("Install settings are Android only".to_string())
    }
}

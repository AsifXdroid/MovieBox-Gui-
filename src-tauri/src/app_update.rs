//! Cross-platform in-app updates for the MovieBox GUI (Android + Desktop).
//!
//! How it works:
//!   1. `check_app_update` asks the GitHub Releases API for the latest
//!      release of **AsifXdroid/MovieBox-Gui-** (NOT the upstream
//!      mesamirh/MovieBox-Tui repo - the updater in `moviebox-core` is for
//!      the TUI binary only) and compares its tag with `CARGO_PKG_VERSION`.
//!   2. `download_app_update` streams the platform-appropriate release asset
//!      (`.apk` on Android; `.AppImage`/`.deb`/`.rpm` on Linux; `.exe`/`.msi`
//!      on Windows; `.dmg` on macOS) into the app cache dir and emits
//!      `app-update-progress` events.
//!   3. `install_app_update` installs/launches the downloaded package:
//!      - Android: hands the APK to `PlayerPlugin.installUpdate`.
//!      - Linux AppImage: atomically replaces `$APPIMAGE`, spawns it, and exits.
//!      - Linux `.deb`/`.rpm`, Windows `.exe`/`.msi`, macOS `.dmg`: opens the
//!        native installer.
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
#[cfg(target_os = "android")]
use tauri::Manager;
use tauri::{AppHandle, Emitter};

/// GitHub repo that publishes the GUI releases. Do NOT point this at
/// mesamirh/MovieBox-Tui - that repo ships the TUI binary, not this app.
pub const UPDATE_OWNER: &str = "AsifXdroid";
pub const UPDATE_REPO: &str = "MovieBox-Gui-";

/// Minimum time between automatic (non-forced) update checks.
pub const CHECK_THROTTLE_SECS: u64 = 6 * 60 * 60;

/// Release asset produced by `.github/workflows/android-release.yml` and `.github/workflows/desktop-release.yml`.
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
/// Handles an optional leading `v`, `+build` metadata, and `-prerelease` tags
/// (a stable release `0.2.2` is newer than `0.2.2-rc1`, never the reverse).
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    let parse = |raw: &str| -> (Vec<u64>, Option<String>) {
        let stripped = raw.trim_start_matches('v');
        let no_build = stripped.split('+').next().unwrap_or(stripped);
        let (core, pre) = match no_build.split_once('-') {
            Some((c, p)) if !p.is_empty() => (c, Some(p.to_ascii_lowercase())),
            _ => (no_build, None),
        };
        let parts: Vec<u64> = core
            .split('.')
            .filter_map(|p| p.parse::<u64>().ok())
            .collect();
        (parts, pre)
    };
    let (cur, cur_pre) = parse(current);
    let (lat, lat_pre) = parse(latest);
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
    match (cur_pre, lat_pre) {
        (Some(_), None) => true,
        (None, Some(_)) => false,
        (Some(c), Some(l)) => l > c,
        (None, None) => false,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppUpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub tag: String,
    pub notes: String,
    pub apk_url: Option<String>,
    pub apk_size: Option<u64>,
    pub sha256_url: Option<String>,
    pub asset_name: Option<String>,
    pub release_url: Option<String>,
    /// "android_apk" | "appimage_replace" | "installer" | "manual_release"
    pub install_mode: String,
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
    /// "launched" | "restarting" | "needs_permission" | "error"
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
    let cfg = config::update(|cfg| {
        cfg.auto_update = auto_update;
    });
    Ok(UpdateSettings {
        auto_update: cfg.auto_update,
        last_update_check: cfg.last_update_check,
    })
}

pub(crate) fn github_client() -> Result<reqwest::Client, String> {
    moviebox_tui::net::http_client_builder_base()
        .user_agent("MovieBox-GUI")
        .timeout(std::time::Duration::from_secs(30))
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))
}

/// Client for downloading a whole APK / preview zip. NO total timeout:
/// the 30s cap above killed every update download partway on a slow
/// connection (and retry restarted from zero). A read timeout still
/// fails a truly stalled connection — 60s with no bytes at all — while
/// a slow-but-moving download is allowed to finish.
pub(crate) fn github_download_client() -> Result<reqwest::Client, String> {
    moviebox_tui::net::http_client_builder_base()
        .user_agent("MovieBox-GUI")
        .connect_timeout(std::time::Duration::from_secs(15))
        .read_timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))
}

#[derive(Debug, Clone)]
struct SelectedAsset {
    name: String,
    url: String,
    size: Option<u64>,
    install_mode: &'static str,
}

fn arch_matches(name_lower: &str, arch: &str) -> bool {
    match arch {
        "x86_64" => {
            name_lower.contains("amd64")
                || name_lower.contains("x86_64")
                || name_lower.contains("x64")
        }
        "aarch64" => name_lower.contains("arm64") || name_lower.contains("aarch64"),
        _ => true,
    }
}

fn has_conflicting_arch(name_lower: &str, arch: &str) -> bool {
    match arch {
        "x86_64" => {
            name_lower.contains("arm64")
                || name_lower.contains("aarch64")
                || name_lower.contains("armv7")
        }
        "aarch64" => {
            name_lower.contains("amd64")
                || name_lower.contains("x86_64")
                || name_lower.contains("x64")
                || name_lower.contains("i686")
                || name_lower.contains("i386")
        }
        _ => false,
    }
}

fn find_asset_by_ext<'a>(
    assets: &'a [serde_json::Value],
    ext: &str,
    arch: &str,
) -> Option<&'a serde_json::Value> {
    let ext_lower = ext.to_ascii_lowercase();
    assets
        .iter()
        .find(|a| {
            let Some(n) = a["name"].as_str() else {
                return false;
            };
            let nl = n.to_ascii_lowercase();
            nl.ends_with(&ext_lower) && arch_matches(&nl, arch)
        })
        .or_else(|| {
            assets.iter().find(|a| {
                a["name"]
                    .as_str()
                    .map(|n| {
                        let nl = n.to_ascii_lowercase();
                        nl.ends_with(&ext_lower) && !has_conflicting_arch(&nl, arch)
                    })
                    .unwrap_or(false)
            })
        })
}

fn select_release_asset(
    assets: &[serde_json::Value],
    latest: &str,
    target_os: &str,
    target_arch: &str,
    running_appimage: bool,
    is_debian: bool,
) -> Option<SelectedAsset> {
    if target_os == "android" {
        let expected = expected_apk_name(latest);
        let asset = assets
            .iter()
            .find(|a| a["name"].as_str() == Some(expected.as_str()))?;
        return Some(SelectedAsset {
            name: expected,
            url: asset["browser_download_url"].as_str()?.to_string(),
            size: asset["size"].as_u64(),
            install_mode: "android_apk",
        });
    }

    let candidates: Vec<(&str, &str)> = match target_os {
        "linux" => {
            if running_appimage {
                vec![
                    (".appimage", "appimage_replace"),
                    (".deb", "installer"),
                    (".rpm", "installer"),
                    (".tar.gz", "installer"),
                ]
            } else if is_debian {
                vec![
                    (".deb", "installer"),
                    (".appimage", "installer"),
                    (".rpm", "installer"),
                    (".tar.gz", "installer"),
                ]
            } else {
                vec![
                    (".appimage", "installer"),
                    (".deb", "installer"),
                    (".rpm", "installer"),
                    (".tar.gz", "installer"),
                ]
            }
        }
        "windows" => vec![
            ("-setup.exe", "installer"),
            (".exe", "installer"),
            (".msi", "installer"),
            (".zip", "installer"),
        ],
        "macos" => vec![(".dmg", "installer"), (".app.tar.gz", "installer")],
        _ => vec![],
    };

    for (ext, mode) in candidates {
        if let Some(asset) = find_asset_by_ext(assets, ext, target_arch) {
            if let (Some(name), Some(url)) = (
                asset["name"].as_str(),
                asset["browser_download_url"].as_str(),
            ) {
                return Some(SelectedAsset {
                    name: name.to_string(),
                    url: url.to_string(),
                    size: asset["size"].as_u64(),
                    install_mode: mode,
                });
            }
        }
    }
    None
}

fn is_allowed_update_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        ".apk",
        ".appimage",
        ".deb",
        ".rpm",
        ".exe",
        ".msi",
        ".dmg",
        ".tar.gz",
        ".zip",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

#[tauri::command]
pub async fn check_app_update(forced: bool) -> Result<AppUpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let cfg = config::load();
    let now = now_secs();

    // Throttle automatic checks; a forced check from Settings always runs.
    if !forced
        && cfg.last_update_check > 0
        && now.saturating_sub(cfg.last_update_check) < CHECK_THROTTLE_SECS
    {
        return Ok(AppUpdateInfo {
            current_version: current.clone(),
            latest_version: current,
            tag: String::new(),
            notes: String::new(),
            apk_url: None,
            apk_size: None,
            sha256_url: None,
            asset_name: None,
            release_url: None,
            install_mode: if cfg!(target_os = "android") {
                "android_apk".to_string()
            } else if std::env::var_os("APPIMAGE").is_some() {
                "appimage_replace".to_string()
            } else {
                "installer".to_string()
            },
            update_available: false,
            throttled: true,
            checked_at: cfg.last_update_check,
        });
    }

    let url = format!("https://api.github.com/repos/{UPDATE_OWNER}/{UPDATE_REPO}/releases/latest");
    let client = github_client()?;
    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("GitHub request failed: {e}"))?;
    let status = resp.status();
    if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::TOO_MANY_REQUESTS
    {
        return Err(format!(
            "GitHub API rate limited ({status}) - try again later"
        ));
    }
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err("No GitHub Release published for MovieBox-Gui- yet".to_string());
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
    let release_url = item["html_url"].as_str().map(|s| s.to_string());

    let running_appimage = std::env::var_os("APPIMAGE").is_some();
    let is_debian =
        cfg!(target_os = "linux") && std::path::Path::new("/etc/debian_version").exists();
    let selected = item["assets"].as_array().and_then(|assets| {
        select_release_asset(
            assets,
            &latest,
            std::env::consts::OS,
            std::env::consts::ARCH,
            running_appimage,
            is_debian,
        )
    });

    let sha256_url = item["assets"].as_array().and_then(|assets| {
        assets
            .iter()
            .find(|a| a["name"].as_str() == Some("SHA256SUMS"))
            .and_then(|a| a["browser_download_url"].as_str())
            .map(|s| s.to_string())
    });

    let newer = is_newer_version(&current, &latest);
    let (apk_url, apk_size, asset_name, install_mode, update_available) = match selected {
        Some(asset) => (
            Some(asset.url),
            asset.size,
            Some(asset.name),
            asset.install_mode.to_string(),
            newer,
        ),
        None => (
            None,
            None,
            None,
            "manual_release".to_string(),
            newer && !cfg!(target_os = "android") && release_url.is_some(),
        ),
    };

    // Remember when we last checked, so the 6h throttle persists.
    config::update(|cfg| {
        cfg.last_update_check = now;
    });

    Ok(AppUpdateInfo {
        current_version: current,
        latest_version: latest,
        tag,
        notes,
        apk_url,
        apk_size,
        sha256_url,
        asset_name,
        release_url,
        install_mode,
        update_available,
        throttled: false,
        checked_at: now,
    })
}

fn update_cache_dir() -> Result<PathBuf, String> {
    let dir = config::cache_dir().join("updates");
    std::fs::create_dir_all(&dir).map_err(|e| format!("failed to create update cache dir: {e}"))?;
    Ok(dir)
}

fn is_allowed_github_download_host(host: &str) -> bool {
    matches!(
        host,
        "github.com" | "objects.githubusercontent.com" | "release-assets.githubusercontent.com"
    )
}

#[tauri::command]
pub async fn download_app_update(
    app: AppHandle,
    apk_url: String,
    expected_size: Option<u64>,
    sha256_url: Option<String>,
) -> Result<DownloadedUpdate, String> {
    // Only allow downloads from GitHub release hosts.
    let parsed = url::Url::parse(&apk_url).map_err(|e| format!("bad update URL: {e}"))?;
    let host = parsed.host_str().unwrap_or("");
    if !is_allowed_github_download_host(host) {
        return Err(format!(
            "refusing update download from unexpected host: {host}"
        ));
    }
    let filename = parsed
        .path_segments()
        .and_then(|mut s| s.next_back())
        .filter(|n| is_allowed_update_filename(n))
        .ok_or_else(|| "Update URL does not point at a supported installer package".to_string())?
        .to_string();

    let dir = update_cache_dir()?;
    let tmp_path = dir.join(format!("{filename}.part"));
    let final_path = dir.join(&filename);

    // Download client (no total timeout) — a 75 MB APK on slow Wi-Fi
    // takes far longer than the API client's 30s cap.
    let client = github_download_client()?;
    let resp = client
        .get(&apk_url)
        .send()
        .await
        .map_err(|e| format!("Update download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Update download failed: HTTP {}", resp.status()));
    }
    let final_host = resp.url().host_str().unwrap_or("");
    if !is_allowed_github_download_host(final_host) {
        return Err(format!(
            "refusing update download redirected to unexpected host: {final_host}"
        ));
    }
    let total = resp.content_length().or(expected_size).unwrap_or(0);

    let mut file = tokio::fs::File::create(&tmp_path)
        .await
        .map_err(|e| format!("failed to create update file: {e}"))?;
    let mut downloaded: u64 = 0;
    let mut stream = resp.bytes_stream();
    use tokio::io::AsyncWriteExt;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Update download interrupted: {e}"))?;
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("failed to write update file: {e}"))?;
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
                "Update download incomplete: got {downloaded} bytes, expected {expected}"
            ));
        }
    }

    // Strictly verify SHA-256 checksum whenever SHA256SUMS is advertised by the release.
    if let Some(sums_url) = sha256_url.as_deref().filter(|u| !u.trim().is_empty()) {
        let parsed_sums = match url::Url::parse(sums_url) {
            Ok(u) => u,
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return Err(format!("Bad SHA256SUMS URL: {e}"));
            }
        };
        let shost = parsed_sums.host_str().unwrap_or("");
        if !is_allowed_github_download_host(shost) {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(format!("Refusing SHA256SUMS from unexpected host: {shost}"));
        }
        let sresp = match client.get(sums_url).send().await {
            Ok(r) => r,
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return Err(format!("Failed to download SHA256SUMS: {e}"));
            }
        };
        let sfinal = sresp.url().host_str().unwrap_or("");
        if !is_allowed_github_download_host(sfinal) {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(format!(
                "Refusing SHA256SUMS redirected to unexpected host: {sfinal}"
            ));
        }
        if !sresp.status().is_success() {
            let status = sresp.status();
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(format!("Failed to download SHA256SUMS: HTTP {status}"));
        }
        let sums_text = match sresp.text().await {
            Ok(t) => t,
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return Err(format!("Failed to read SHA256SUMS: {e}"));
            }
        };
        let tmp_verify = tmp_path.clone();
        let fname_verify = filename.clone();
        let verify_res = tokio::task::spawn_blocking(move || {
            moviebox_tui::updater::verify::verify_checksum(&tmp_verify, &sums_text, &fname_verify)
        })
        .await
        .map_err(|e| format!("Checksum verification failed: {e}"))?;
        if let Err(e) = verify_res {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(format!("Update verification failed: {e}"));
        }
    }

    tokio::fs::rename(&tmp_path, &final_path)
        .await
        .map_err(|e| format!("failed to finalise update file: {e}"))?;

    #[cfg(unix)]
    if filename.to_ascii_lowercase().ends_with(".appimage") {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&final_path, std::fs::Permissions::from_mode(0o755));
    }

    Ok(DownloadedUpdate {
        path: final_path.to_string_lossy().into_owned(),
        bytes: downloaded,
        filename,
    })
}

/// Install or launch a downloaded update package.
/// - Android: opens the system APK installer via `PlayerPlugin.installUpdate`.
/// - Desktop: replaces & restarts a running Linux AppImage, or launches the
///   platform installer (`.deb`/`.rpm`/`.exe`/`.msi`/`.dmg`).
#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    path: String,
) -> Result<InstallUpdateResult, String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err("Downloaded update not found - download it again".to_string());
    }

    #[cfg(target_os = "android")]
    {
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

    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        let lower = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        if lower.ends_with(".appimage") {
            let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755));
            if let Some(current_appimage) = std::env::var_os("APPIMAGE").map(PathBuf::from) {
                let staged = current_appimage.with_extension("AppImage.new");
                std::fs::copy(&p, &staged)
                    .map_err(|e| format!("Failed to stage AppImage update: {e}"))?;
                std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))
                    .map_err(|e| format!("Failed to mark AppImage executable: {e}"))?;
                std::fs::rename(&staged, &current_appimage)
                    .map_err(|e| format!("Failed to replace AppImage: {e}"))?;
                std::process::Command::new(&current_appimage)
                    .spawn()
                    .map_err(|e| format!("Updated AppImage, but failed to relaunch: {e}"))?;
                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                    app_handle.exit(0);
                });
                return Ok(InstallUpdateResult {
                    status: "restarting".to_string(),
                    message: "AppImage updated — restarting MovieBox…".to_string(),
                });
            }
            std::process::Command::new(&p)
                .spawn()
                .map_err(|e| format!("Failed to launch AppImage: {e}"))?;
            return Ok(InstallUpdateResult {
                status: "launched".to_string(),
                message: "Launched updated AppImage".to_string(),
            });
        }

        std::process::Command::new("xdg-open")
            .arg(&p)
            .spawn()
            .map_err(|e| format!("Failed to open installer package: {e}"))?;
        Ok(InstallUpdateResult {
            status: "launched".to_string(),
            message: "Opened package installer — follow the system prompt to finish".to_string(),
        })
    }

    #[cfg(target_os = "windows")]
    {
        let _ = app;
        let lower = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if lower.ends_with(".msi") {
            std::process::Command::new("msiexec")
                .args(["/i", &path])
                .spawn()
                .map_err(|e| format!("Failed to launch MSI installer: {e}"))?;
        } else {
            std::process::Command::new(&p)
                .spawn()
                .map_err(|e| format!("Failed to launch installer: {e}"))?;
        }
        Ok(InstallUpdateResult {
            status: "launched".to_string(),
            message: "Installer launched — follow the setup wizard to finish".to_string(),
        })
    }

    #[cfg(target_os = "macos")]
    {
        let _ = app;
        std::process::Command::new("open")
            .arg(&p)
            .spawn()
            .map_err(|e| format!("Failed to open installer: {e}"))?;
        Ok(InstallUpdateResult {
            status: "launched".to_string(),
            message: "Opened disk image — drag MovieBox to Applications to finish".to_string(),
        })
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn semver_comparison_works() {
        assert!(is_newer_version("0.2.1", "0.2.2"));
        assert!(is_newer_version("v0.2.1", "v0.3.0"));
        assert!(!is_newer_version("0.2.1", "0.2.1"));
        assert!(!is_newer_version("0.2.2", "0.2.1"));
        assert!(is_newer_version("0.2.2-rc1", "0.2.2"));
        assert!(!is_newer_version("0.2.2", "0.2.2-rc1"));
        assert!(is_newer_version("0.2.2-rc1", "0.2.2-rc2"));
    }

    #[test]
    fn selects_appimage_when_running_as_appimage() {
        let assets = vec![
            json!({ "name": "MovieBox_0.2.2_amd64.deb", "browser_download_url": "https://github.com/a/b/releases/download/v0.2.2/MovieBox_0.2.2_amd64.deb", "size": 100 }),
            json!({ "name": "MovieBox_0.2.2_amd64.AppImage", "browser_download_url": "https://github.com/a/b/releases/download/v0.2.2/MovieBox_0.2.2_amd64.AppImage", "size": 200 }),
        ];
        let picked = select_release_asset(&assets, "0.2.2", "linux", "x86_64", true, true).unwrap();
        assert_eq!(picked.name, "MovieBox_0.2.2_amd64.AppImage");
        assert_eq!(picked.install_mode, "appimage_replace");
    }

    #[test]
    fn selects_deb_on_debian_when_not_appimage() {
        let assets = vec![
            json!({ "name": "MovieBox_0.2.2_amd64.AppImage", "browser_download_url": "https://github.com/a/b/releases/download/v0.2.2/MovieBox_0.2.2_amd64.AppImage", "size": 200 }),
            json!({ "name": "MovieBox_0.2.2_amd64.deb", "browser_download_url": "https://github.com/a/b/releases/download/v0.2.2/MovieBox_0.2.2_amd64.deb", "size": 100 }),
        ];
        let picked =
            select_release_asset(&assets, "0.2.2", "linux", "x86_64", false, true).unwrap();
        assert_eq!(picked.name, "MovieBox_0.2.2_amd64.deb");
        assert_eq!(picked.install_mode, "installer");
    }

    #[test]
    fn selects_windows_and_macos_assets() {
        let assets = vec![
            json!({ "name": "MovieBox_0.2.2_x64-setup.exe", "browser_download_url": "https://github.com/a/b/releases/download/v0.2.2/MovieBox_0.2.2_x64-setup.exe", "size": 300 }),
            json!({ "name": "MovieBox_0.2.2_aarch64.dmg", "browser_download_url": "https://github.com/a/b/releases/download/v0.2.2/MovieBox_0.2.2_aarch64.dmg", "size": 400 }),
        ];
        let win =
            select_release_asset(&assets, "0.2.2", "windows", "x86_64", false, false).unwrap();
        assert_eq!(win.name, "MovieBox_0.2.2_x64-setup.exe");
        let mac = select_release_asset(&assets, "0.2.2", "macos", "aarch64", false, false).unwrap();
        assert_eq!(mac.name, "MovieBox_0.2.2_aarch64.dmg");
    }

    #[test]
    fn rejects_mismatched_arch_fallback() {
        let assets = vec![
            json!({ "name": "MovieBox_0.2.2_amd64.AppImage", "browser_download_url": "https://github.com/a/b/releases/download/v0.2.2/MovieBox_0.2.2_amd64.AppImage", "size": 200 }),
        ];
        assert!(select_release_asset(&assets, "0.2.2", "linux", "aarch64", true, false).is_none());
    }
}

//! Tester-only preview channel (muse branch).
//!
//! How it works:
//!   1. `check_preview_build` asks the GitHub Actions API for the latest
//!      *successful* run of the `android-preview.yml` workflow on the `muse`
//!      branch and lists that run's artifacts. The artifact is the preview
//!      APK — it is NEVER a Release (previews must not appear in Releases).
//!   2. `download_preview_build` downloads the artifact zip (GitHub
//!      requires auth for artifact downloads even on a public repo), extracts
//!      the APK inside, and returns its path. Installing reuses the existing
//!      `install_app_update` command (same APK-install flow as stable
//!      updates: the system installer opens, the APK must be signed with the
//!      same key as the installed app).
//!
//! The gate is BUILD-TIME, not an account: the Settings UI for this only
//! exists in preview builds (`VITE_MOVIEBOX_PREVIEW=1`, set by
//! `.github/workflows/android-preview.yml`; the release workflow never sets
//! it). Regular users install releases, so this code is simply not on their
//! phones. There is no login in the app.
//!
//! Token: GitHub artifact downloads need auth, so the tester enters a
//! fine-grained personal access token once (repo: AsifXdroid/MovieBox-Gui-,
//! permission: Actions — Read). It is stored on-device only, in the app
//! config dir with 0600 permissions on unix. It is never hardcoded, never
//! logged, and never sent anywhere except api.github.com as a Bearer token.

use std::io::Cursor;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::app_update::{github_client, github_download_client, DownloadedUpdate};

/// GitHub repo whose preview workflow we query. Same repo as releases.
pub const PREVIEW_OWNER: &str = "AsifXdroid";
pub const PREVIEW_REPO: &str = "MovieBox-Gui-";
pub const PREVIEW_WORKFLOW: &str = "android-preview.yml";
pub const PREVIEW_ARTIFACT_PREFIX: &str = "moviebox-muse-preview-";

/// File holding the tester's GitHub token, inside the app config dir.
fn token_path() -> Result<PathBuf, String> {
    moviebox_tui::config::config_dir()
        .map(|d| d.join("tester_token.txt"))
        .ok_or_else(|| "Could not find the app config folder".to_string())
}

/// The saved token, if the tester entered one. Never logged.
#[tauri::command]
pub fn get_preview_token() -> Result<Option<String>, String> {
    let path = token_path()?;
    if !path.exists() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("Could not read the saved token: {e}"))?;
    let token = raw.trim().to_string();
    if token.is_empty() {
        return Ok(None);
    }
    Ok(Some(token))
}

/// Save the tester's GitHub token on-device only. Basic shape check only —
/// GitHub itself validates the token on the first API call.
#[tauri::command]
pub fn save_preview_token(token: String) -> Result<(), String> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err("Paste a token first".to_string());
    }
    if !(token.starts_with("ghp_") || token.starts_with("github_pat_")) {
        return Err(
            "That doesn't look like a GitHub token — it should start with ghp_ or github_pat_"
                .to_string(),
        );
    }
    let path = token_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create the config folder: {e}"))?;
    }
    std::fs::write(&path, &token).map_err(|e| format!("Could not save the token: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Forget the saved token.
#[tauri::command]
pub fn clear_preview_token() -> Result<(), String> {
    let path = token_path()?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("Could not remove the token: {e}"))?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewBuildInfo {
    pub run_number: u64,
    pub run_id: u64,
    /// Short commit hash of the build, e.g. "9c10ad0".
    pub head_sha: String,
    /// ISO-8601 creation time of the run.
    pub created_at: String,
    pub artifact_id: Option<u64>,
    pub artifact_name: Option<String>,
    pub artifact_size_bytes: Option<u64>,
    /// True when no token was given, so the artifact (and download) are
    /// unavailable — the run itself is still shown.
    pub needs_token: bool,
    pub run_url: Option<String>,
}

fn github_get(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
) -> reqwest::RequestBuilder {
    let req = client
        .get(url)
        .header("Accept", "application/vnd.github+json");
    match token {
        Some(t) => req.header("Authorization", format!("Bearer {t}")),
        None => req,
    }
}

/// Plain-words error for a failed GitHub response. A 403 is NOT always a
/// rate limit: with a token it usually means the token lacks permission
/// (wrong repo, or Actions: Read not granted) — saying "rate limited"
/// sent the tester waiting instead of fixing the token. GitHub marks a
/// real rate limit with `x-ratelimit-remaining: 0` (or Retry-After).
fn github_status_error(resp: &reqwest::Response, had_token: bool) -> String {
    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return "That token doesn't work — check it and try again (it needs Actions: Read on this repo)"
            .to_string();
    }
    if status == reqwest::StatusCode::FORBIDDEN
        || status == reqwest::StatusCode::TOO_MANY_REQUESTS
    {
        let rate_limited = resp
            .headers()
            .get("x-ratelimit-remaining")
            .and_then(|v| v.to_str().ok())
            == Some("0")
            || resp.headers().contains_key("retry-after");
        if rate_limited {
            return "GitHub is rate-limiting requests right now — wait a few minutes and try again"
                .to_string();
        }
        if had_token {
            return "GitHub refused that token — make sure it is for this repo (AsifXdroid/MovieBox-Gui-) with Actions: Read permission"
                .to_string();
        }
        return "GitHub refused the request — add your GitHub token and try again".to_string();
    }
    format!("GitHub request failed (HTTP {status}) — try again in a bit")
}

/// Latest successful muse preview build. With no token the run is still
/// listed (public API) but the artifact id is left empty — the token is
/// only needed to list/download artifacts.
#[tauri::command]
pub async fn check_preview_build(token: Option<String>) -> Result<PreviewBuildInfo, String> {
    let token = token.as_deref().filter(|t| !t.trim().is_empty());
    let client = github_client()?;
    let runs_url = format!(
        "https://api.github.com/repos/{PREVIEW_OWNER}/{PREVIEW_REPO}/actions/workflows/{PREVIEW_WORKFLOW}/runs?per_page=10&status=success"
    );
    let resp = github_get(&client, &runs_url, token)
        .send()
        .await
        .map_err(|e| format!("GitHub request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(github_status_error(&resp, token.is_some()));
    }
    let runs: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("bad GitHub JSON: {e}"))?;
    let run = runs["workflow_runs"]
        .as_array()
        .and_then(|list| {
            list.iter().find(|r| {
                r["head_branch"].as_str() == Some("muse")
                    && r["conclusion"].as_str() == Some("success")
            })
        })
        .ok_or_else(|| "No successful preview build found yet — the build may still be running".to_string())?;
    let run_id = run["id"].as_u64().unwrap_or(0);
    let run_number = run["run_number"].as_u64().unwrap_or(0);
    let head_sha = run["head_sha"]
        .as_str()
        .map(|s| s.chars().take(7).collect())
        .unwrap_or_default();
    let created_at = run["created_at"].as_str().unwrap_or("").to_string();
    let run_url = run["html_url"].as_str().map(|s| s.to_string());

    // Artifacts need auth even on a public repo.
    let Some(tok) = token else {
        return Ok(PreviewBuildInfo {
            run_number,
            run_id,
            head_sha,
            created_at,
            artifact_id: None,
            artifact_name: None,
            artifact_size_bytes: None,
            needs_token: true,
            run_url,
        });
    };
    let artifacts_url = format!(
        "https://api.github.com/repos/{PREVIEW_OWNER}/{PREVIEW_REPO}/actions/runs/{run_id}/artifacts?per_page=10"
    );
    let resp = github_get(&client, &artifacts_url, Some(tok))
        .send()
        .await
        .map_err(|e| format!("GitHub request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(github_status_error(&resp, true));
    }
    let artifacts: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("bad GitHub JSON: {e}"))?;
    let artifact = artifacts["artifacts"].as_array().and_then(|list| {
        list.iter().find(|a| {
            a["name"]
                .as_str()
                .map(|n| n.starts_with(PREVIEW_ARTIFACT_PREFIX))
                .unwrap_or(false)
        })
    });
    let Some(artifact) = artifact else {
        return Err(
            "That preview build finished but its download is gone (artifacts are kept 30 days)"
                .to_string(),
        );
    };
    // An expired artifact is still listed but its download 404s — say so
    // now instead of offering a download that cannot work.
    if artifact["expired"].as_bool() == Some(true) {
        return Err(
            "That preview download has expired (kept 30 days) — a newer preview build is needed"
                .to_string(),
        );
    }
    Ok(PreviewBuildInfo {
        run_number,
        run_id,
        head_sha,
        created_at,
        artifact_id: artifact["id"].as_u64(),
        artifact_name: artifact["name"].as_str().map(|s| s.to_string()),
        artifact_size_bytes: artifact["size_in_bytes"].as_u64(),
        needs_token: false,
        run_url,
    })
}

fn preview_cache_dir() -> Result<PathBuf, String> {
    let dir = moviebox_tui::config::cache_dir().join("previews");
    std::fs::create_dir_all(&dir).map_err(|e| format!("failed to create preview cache dir: {e}"))?;
    Ok(dir)
}

/// Download a preview artifact zip with the saved token, extract the APK
/// inside, and return its path. Install with the existing
/// `install_app_update` command afterwards.
#[tauri::command]
pub async fn download_preview_build(
    app: AppHandle,
    token: String,
    artifact_id: u64,
) -> Result<DownloadedUpdate, String> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err("Add your GitHub token first — preview downloads need one".to_string());
    }
    // Download client (no total timeout) — the preview zip is ~46 MB
    // and the API client's 30s cap killed it partway on slow Wi-Fi.
    let client = github_download_client()?;
    let url = format!(
        "https://api.github.com/repos/{PREVIEW_OWNER}/{PREVIEW_REPO}/actions/artifacts/{artifact_id}/zip"
    );
    let resp = github_get(&client, &url, Some(token.as_str()))
        .send()
        .await
        .map_err(|e| format!("Preview download failed: {e}"))?;
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err("That preview download is gone (artifacts are kept 30 days)".to_string());
    }
    if !status.is_success() {
        return Err(github_status_error(&resp, true));
    }
    // The API answers with a redirect to a signed blob URL; reqwest
    // follows it and drops the Authorization header for the other host,
    // which is correct — the signed URL carries its own auth.
    let total = resp.content_length().unwrap_or(0);
    let dir = preview_cache_dir()?;
    let zip_path = dir.join(format!("preview-{artifact_id}.zip"));
    let mut file = tokio::fs::File::create(&zip_path)
        .await
        .map_err(|e| format!("failed to create preview file: {e}"))?;
    let mut downloaded: u64 = 0;
    {
        use futures::StreamExt;
        use tokio::io::AsyncWriteExt;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("Preview download interrupted: {e}"))?;
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("failed to write preview file: {e}"))?;
            downloaded += chunk.len() as u64;
            let _ = app.emit(
                "preview-download-progress",
                serde_json::json!({ "downloaded": downloaded, "total": total }),
            );
        }
        file.flush().await.ok();
    }
    drop(file);

    // The artifact zip holds a single APK (MovieBox-Android-*-muse.apk).
    let zip_bytes = tokio::fs::read(&zip_path)
        .await
        .map_err(|e| format!("failed to read preview file: {e}"))?;
    let extract = tokio::task::spawn_blocking(move || -> Result<(String, u64), String> {
        let cursor = Cursor::new(zip_bytes);
        let mut archive =
            zip::ZipArchive::new(cursor).map_err(|e| format!("Preview file is not a valid zip: {e}"))?;
        for i in 0..archive.len() {
            let mut entry = archive
                .by_index(i)
                .map_err(|e| format!("Could not read preview file: {e}"))?;
            let name = entry
                .name()
                .map_err(|e| format!("Could not read preview file entry name: {e}"))?
                .into_owned();
            if !name.to_ascii_lowercase().ends_with(".apk") || entry.is_dir() {
                continue;
            }
            let filename = name
                .rsplit('/')
                .next()
                .unwrap_or(&name)
                .to_string();
            let dir = preview_cache_dir()?;
            let out_path = dir.join(&filename);
            let mut out = std::fs::File::create(&out_path)
                .map_err(|e| format!("failed to save preview APK: {e}"))?;
            let bytes = std::io::copy(&mut entry, &mut out)
                .map_err(|e| format!("failed to save preview APK: {e}"))?;
            return Ok((out_path.to_string_lossy().into_owned(), bytes));
        }
        Err("No APK inside the preview download".to_string())
    })
    .await
    .map_err(|e| format!("Preview extraction failed: {e}"))??;
    let _ = tokio::fs::remove_file(&zip_path).await;
    let (path, bytes) = extract;
    let filename = path
        .rsplit('/')
        .next()
        .unwrap_or("preview.apk")
        .to_string();
    Ok(DownloadedUpdate {
        path,
        bytes,
        filename,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn artifact_prefix_matches_preview_uploads() {
        assert!("moviebox-muse-preview-9".starts_with(PREVIEW_ARTIFACT_PREFIX));
        assert!(!"moviebox-muse-preview".starts_with(PREVIEW_ARTIFACT_PREFIX));
    }
}

//! In-app media streaming over the peer-to-peer network (Spike A).
//!
//! Streaming-only, one title at a time, no library/manager UI. A magnet
//! link is resolved (DHT + trackers), the largest video file is downloaded
//! sequentially by `librqbit`, and the built-in player is handed a plain
//! `http://127.0.0.1:<port>/t/<token>/<file>` URL served by a tiny
//! Range-capable HTTP server in this module. The player already plays
//! plain HTTP URLs, so no player change is needed.
//!
//! Why our own server instead of rqbit's built-in HTTP API: rqbit's server
//! needs the `http-api` feature (axum + tower-http), binds a fixed port
//! with its own auth/routing, and serves every torrent in the session.
//! `librqbit::FileStream` is already `AsyncRead + AsyncSeek` and blocks
//! until the requested piece arrives, so serving it through a ~200-line
//! server that mirrors the existing `LocalStreamProxy` pattern in
//! `stream_proxy.rs` (ephemeral 127.0.0.1 port, tokenised URL, `Range` /
//! 206 / `Accept-Ranges`) is the smaller integration and keeps the URL
//! shape the player already understands.
//!
//! Licence — READ BEFORE SHIPPING: `librqbit` 9.1.0 is declared
//! `Apache-2.0` in its `Cargo.toml` (and on crates.io, lib.rs, Arch,
//! Homebrew and Nix). The `LICENSE` file in the pinned `rqbit` 9.1.0
//! crate is 12 lines, verbatim:
//!
//! ```text
//! Copyright 2021 Igor Katson
//!
//! Licensed under the Apache License, Version 2.0 (the "License");
//! you may not use this file except in compliance with the License.
//! You may obtain a copy of the License at
//!
//!     http://www.apache.org/licenses/LICENSE-2.0
//!
//! Unless required by applicable law or agreed to in writing, software
//! distributed under the License is distributed on an "AS IS" BASIS,
//! WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
//! See the License for the specific language governing permissions and
//! limitations under the License.
//! ```
//!
//! That is the standard Apache-2.0 appendix notice — not a custom
//! licence, no extra terms. GitHub still lists the repo as NOASSERTION
//! only because the file is the short appendix, not the full ~200-line
//! Apache text, so its classifier cannot match it. The `librqbit`
//! library crate itself ships NO `LICENSE` file at all (only the
//! `license = "Apache-2.0"` metadata line). Consequence for shipping:
//! the app must bundle the full Apache-2.0 text plus the
//! "Copyright 2021 Igor Katson" attribution itself (e.g. in About /
//! licences) — standard Apache-2.0 section 4 compliance, not a blocker.
//!
//! Defaults enforced here (spec §3.5 rank 2):
//! - one active stream; starting a new one stops (and deletes) the old one
//! - no uploading / seeding: `disable-upload` feature + `disable_upload: true`
//!   (peers receive nothing from us, even while downloading — this can
//!   slow downloads from leechers, since tit-for-tat has nothing to reward;
//!   well-seeded swarms are unaffected)
//! - no session persistence / fastresume: nothing resumes across restarts
//! - DHT on (default bootstrap nodes), trackers on; no inbound listener
//!   (outbound connections only — enough to download)
//! - only the chosen video file is downloaded (`update_only_files`); the
//!   cache dir is deleted on stop, so a watched title leaves no files
//!   behind. Honest limit: `librqbit` has no bounded/LRU cache mode —
//!   the "bound" is one-torrent-at-a-time + delete-on-stop, not a
//!   128–512 MiB sliding window (that needs a custom engine).
//! - foreground-only: no foreground service is created here; playback
//!   stops being fed when the app is killed. Background continuation
//!   needs a Kotlin-side foreground service — out of scope for this spike.
//! - Wi-Fi-only is NOT enforceable from Rust: the caller (Kotlin /
//!   frontend) must check the active network is Wi-Fi before invoking
//!   `start_torrent_stream`. The backend cannot verify the network type.
//!
//! No user-facing string in this module uses the word "BitTorrent".

use std::collections::hash_map::RandomState;
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, Hasher};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use librqbit::{
    AddTorrent, AddTorrentOptions, DhtSessionConfig, ManagedTorrent, Session, SessionOptions,
};
use serde::Serialize;
use tauri::{Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

use crate::AppState;

/// How long `start_torrent_stream` waits for magnet metadata (DHT /
/// tracker resolve) before giving up. Well-seeded magnets usually
/// resolve in seconds; the timeout only bounds the worst case.
const METADATA_TIMEOUT: Duration = Duration::from_secs(120);

/// A stalled piece read (no data for this long) closes the HTTP
/// connection; the player re-requests the range. Without this a dead
/// swarm would hang the player forever on a pending read.
const READ_STALL_TIMEOUT: Duration = Duration::from_secs(60);

const READ_CHUNK: usize = 64 * 1024;

const VIDEO_EXTS: &[&str] = &["mp4", "mkv", "webm", "avi", "mov", "m4v", "ts", "m2ts"];

/// Torrent currently starting (metadata/peers resolving), before its
/// session is stored in AppState. The loading overlay polls status
/// during this phase — without this it would see "idle" for the whole
/// peer-finding wait, exactly when visible progress matters most.
fn pending_handle() -> &'static Mutex<Option<Arc<ManagedTorrent>>> {
    static PENDING: OnceLock<Mutex<Option<Arc<ManagedTorrent>>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(None))
}

/// Set by stop_torrent_stream while a start is in flight (overlay
/// Cancel); the start aborts after the metadata wait instead of
/// launching playback the user already cancelled.
static START_CANCELLED: AtomicBool = AtomicBool::new(false);

fn status_from_handle(handle: &ManagedTorrent) -> TorrentStreamStatus {
    let stats = handle.stats();
    let (down, up, peers_connected, peers_seen) = match &stats.live {
        Some(live) => (
            live.download_speed.as_bytes(),
            live.upload_speed.as_bytes(),
            live.snapshot.peer_stats.live,
            live.snapshot.peer_stats.seen,
        ),
        None => (0, 0, 0, 0),
    };
    // Once metadata resolves, name the picked file + its real size so
    // the overlay can show true % of file, not just buffered MB.
    let picked = handle
        .with_metadata(|md| {
            let files: Vec<(usize, String, u64)> = md
                .file_infos
                .iter()
                .enumerate()
                .map(|(id, fi)| {
                    (
                        id,
                        fi.relative_filename.to_string_lossy().into_owned(),
                        fi.len,
                    )
                })
                .collect();
            pick_file(&files)
        })
        .ok()
        .flatten();
    TorrentStreamStatus {
        active: true,
        file_name: picked.as_ref().map(|(_, name, _)| name.clone()),
        file_size_bytes: picked.as_ref().map(|(_, _, len)| *len),
        downloaded_bytes: stats.progress_bytes,
        download_speed_bps: down,
        upload_speed_bps: up,
        peers_connected,
        peers_seen,
        state: stats.state.to_string(),
    }
}

#[derive(Clone, Serialize)]
pub struct TorrentStreamInfo {
    pub stream_url: String,
    pub file_name: String,
    pub file_size_bytes: u64,
    pub info_hash: String,
}

#[derive(Clone, Serialize)]
pub struct TorrentStreamStatus {
    pub active: bool,
    pub file_name: Option<String>,
    pub file_size_bytes: Option<u64>,
    pub downloaded_bytes: u64,
    pub download_speed_bps: u64,
    pub upload_speed_bps: u64,
    /// Peers currently connected / seen — shown in the loading overlay
    /// so the user can see the torrent finding people to download from.
    pub peers_connected: u32,
    pub peers_seen: u32,
    /// "initializing" | "live" | "paused" | "error" | "idle"
    pub state: String,
}

/// One active in-app stream. Owned by `AppState::torrent_stream`.
pub struct TorrentStreamSession {
    session: Arc<Session>,
    torrent_id: usize,
    // NOTE: `librqbit::ManagedTorrentHandle` (= Arc<ManagedTorrent>) is
    // not exported at the crate root, so the alias is spelled out.
    handle: Arc<ManagedTorrent>,
    file_name: String,
    file_len: u64,
    cache_dir: PathBuf,
    server_task: JoinHandle<()>,
}

fn generate_token() -> String {
    let mut h1 = RandomState::new().build_hasher();
    h1.write_u64(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0),
    );
    let r1 = h1.finish();
    let mut h2 = RandomState::new().build_hasher();
    h2.write_u64(r1 ^ std::process::id() as u64);
    format!("{r1:016x}{:016x}", h2.finish())
}

fn cache_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("torrent-stream")
}

fn mime_for(filename: &str) -> &'static str {
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".mkv") {
        "video/x-matroska"
    } else if lower.ends_with(".webm") {
        "video/webm"
    } else if lower.ends_with(".avi") {
        "video/x-msvideo"
    } else if lower.ends_with(".mov") {
        "video/quicktime"
    } else if lower.ends_with(".ts") || lower.ends_with(".m2ts") {
        "video/mp2t"
    } else {
        "video/mp4"
    }
}

/// Percent-encode a path segment (filename) for the stream URL.
fn encode_segment(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for &b in name.as_bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn is_video_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    VIDEO_EXTS
        .iter()
        .any(|ext| lower.ends_with(&format!(".{ext}")))
}

/// Pick the file to play: largest video file; if the torrent has no
/// video-extension file, the largest file of any kind.
fn pick_file(files: &[(usize, String, u64)]) -> Option<(usize, String, u64)> {
    let mut video: Vec<_> = files
        .iter()
        .filter(|(_, name, _)| is_video_file(name))
        .collect();
    video.sort_by_key(|(_, _, len)| *len);
    if let Some((id, name, len)) = video.last() {
        return Some((*id, (*name).clone(), *len));
    }
    let mut all: Vec<_> = files.iter().collect();
    all.sort_by_key(|(_, _, len)| *len);
    all.last()
        .map(|(id, name, len)| (*id, (*name).clone(), *len))
}

impl TorrentStreamSession {
    async fn start(
        app: &tauri::AppHandle,
        magnet: &str,
    ) -> Result<(Self, TorrentStreamInfo), String> {
        let magnet = magnet.trim();
        if !magnet.starts_with("magnet:?xt=urn:btih:") {
            return Err("Not a magnet link".to_string());
        }

        let dir = cache_dir(app);
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Could not create stream cache folder: {e}"))?;
        // A previous crashed run may have left files behind; the cache is
        // single-torrent scratch space, so clear it before starting.
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Could not create stream cache folder: {e}"))?;

        let mut opts = SessionOptions::default();
        // DHT on, but without routing-table persistence (no stale state,
        // no writes outside the cache dir).
        opts.dht = Some(DhtSessionConfig {
            persistence: None,
            ..Default::default()
        });
        // No uploading / seeding by default (needs the `disable-upload`
        // feature enabled in Cargo.toml).
        opts.disable_upload = true;
        opts.persistence = None;
        opts.fastresume = false;

        let session = Session::new_with_opts(dir.clone(), opts)
            .await
            .map_err(|e| format!("Could not start streaming engine: {e:#}"))?;

        // Everything after session creation must clean the session up on
        // failure, or the engine keeps running with no owner.
        let built = Self::start_inner(&session, &dir, magnet).await;
        match built {
            Ok((s, info)) => Ok((s, info)),
            Err(e) => {
                session.stop().await;
                let _ = std::fs::remove_dir_all(&dir);
                Err(e)
            }
        }
    }

    async fn start_inner(
        session: &Arc<Session>,
        dir: &PathBuf,
        magnet: &str,
    ) -> Result<(Self, TorrentStreamInfo), String> {
        let handle = match session
            .add_torrent(
                AddTorrent::from_url(magnet),
                Some(AddTorrentOptions {
                    overwrite: true,
                    ..Default::default()
                }),
            )
            .await
            .map_err(|e| format!("Could not add stream: {e:#}"))?
            .into_handle()
        {
            Some(h) => h,
            None => return Err("Could not add stream".to_string()),
        };
        let torrent_id = handle.id();
        let info_hash = handle.info_hash().as_string();
        // Visible to status polls during the metadata wait (overlay).
        if let Ok(mut slot) = pending_handle().lock() {
            *slot = Some(Arc::clone(&handle));
        }

        // Wait for metadata (DHT / tracker resolve). Without it there is
        // no file list and nothing to play.
        // Poll the metadata wait so Cancel reacts at once and a swarm
        // with literally nobody in it fails plainly ("No peers yet")
        // after a bounded wait instead of spinning for two minutes.
        let meta_started = std::time::Instant::now();
        loop {
            if START_CANCELLED.load(Ordering::SeqCst) {
                return Err("Cancelled".to_string());
            }
            match tokio::time::timeout(Duration::from_millis(500), handle.wait_until_initialized())
                .await
            {
                Ok(Ok(())) => break,
                Ok(Err(e)) => {
                    return Err(format!("Could not resolve this stream: {e:#}"));
                }
                Err(_) => {
                    let waited = meta_started.elapsed();
                    let st = status_from_handle(&handle);
                    if waited > Duration::from_secs(45)
                        && st.peers_seen == 0
                        && st.downloaded_bytes == 0
                    {
                        return Err(
                            "No peers yet — nobody is sharing this source right now".to_string()
                        );
                    }
                    if waited > METADATA_TIMEOUT {
                        return Err(
                            "Timed out finding this stream — no peers answered. Check the connection and try again."
                                .to_string(),
                        );
                    }
                }
            }
        }

        let files: Vec<(usize, String, u64)> = handle
            .with_metadata(|md| {
                md.file_infos
                    .iter()
                    .enumerate()
                    .map(|(id, fi)| {
                        (
                            id,
                            fi.relative_filename.to_string_lossy().into_owned(),
                            fi.len,
                        )
                    })
                    .collect()
            })
            .map_err(|e| format!("Could not read stream contents: {e:#}"))?;
        let Some((file_id, file_name, file_len)) = pick_file(&files) else {
            return Err("This stream has no playable file".to_string());
        };
        if file_len == 0 {
            return Err("The selected file in this stream is empty".to_string());
        }

        // Download only the video file — a multi-file release must not
        // fill the cache with files nobody watches.
        let mut only = HashSet::new();
        only.insert(file_id);
        session
            .update_only_files(&handle, &only)
            .await
            .map_err(|e| format!("Could not select stream file: {e:#}"))?;

        // Initial buffer BEFORE launching the player. Returning right
        // after metadata (the old behaviour) handed the wait to the
        // player's bare spinner — no %, no speed, no peers, felt
        // stuck. Now the overlay's real numbers cover the whole wait:
        // launch once ~8 MB (or the whole small file) is in, sooner if
        // data is flowing, and fail plainly if nobody shows up.
        {
            let target = file_len.min(8 * 1024 * 1024);
            let buf_started = std::time::Instant::now();
            loop {
                if START_CANCELLED.load(Ordering::SeqCst) {
                    return Err("Cancelled".to_string());
                }
                let stats = handle.stats();
                let got = stats
                    .file_progress
                    .get(file_id)
                    .copied()
                    .unwrap_or(stats.progress_bytes);
                if stats.finished || got >= target {
                    break;
                }
                let waited = buf_started.elapsed();
                let st = status_from_handle(&handle);
                if got == 0 && st.peers_connected == 0 && waited > Duration::from_secs(30) {
                    return Err(
                        "No peers yet — nobody is sharing this source right now".to_string()
                    );
                }
                // Data is flowing but slow: don't trap the user here —
                // the player can take over and keep buffering.
                if got > 0 && waited > Duration::from_secs(45) {
                    break;
                }
                if waited > Duration::from_secs(120) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }

        // Tiny Range-capable HTTP server on 127.0.0.1 (ephemeral port),
        // mirroring LocalStreamProxy: the player gets a plain HTTP URL.
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Could not start local stream server: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Could not start local stream server: {e}"))?
            .port();
        let token = generate_token();
        let server_task = {
            let handle_bg = handle.clone();
            let token_bg = token.clone();
            let file_id_bg = file_id;
            let file_len_bg = file_len;
            let file_name_bg = file_name.clone();
            tokio::spawn(async move {
                loop {
                    match listener.accept().await {
                        Ok((stream, _)) => {
                            let _ = stream.set_nodelay(true);
                            let h = handle_bg.clone();
                            let t = token_bg.clone();
                            let name = file_name_bg.clone();
                            tokio::spawn(async move {
                                let _ =
                                    serve_connection(stream, h, t, file_id_bg, file_len_bg, &name)
                                        .await;
                            });
                        }
                        Err(_) => {
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                    }
                }
            })
        };

        let file_base = PathBuf::from(&file_name)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "video.mp4".to_string());
        let stream_url = format!(
            "http://127.0.0.1:{port}/t/{token}/{}",
            encode_segment(&file_base)
        );
        let sess = Self {
            session: Arc::clone(session),
            torrent_id,
            handle,
            file_name: file_name.clone(),
            file_len,
            cache_dir: dir.clone(),
            server_task,
        };
        let info = TorrentStreamInfo {
            stream_url,
            file_name,
            file_size_bytes: file_len,
            info_hash,
        };
        Ok((sess, info))
    }

    /// Stop the stream and delete everything it downloaded. Consumes the
    /// session; the caller must have already taken it out of AppState.
    async fn stop(self) {
        self.server_task.abort();
        // `Session::delete` expects resolved metadata (it unwraps it
        // internally); only call it when metadata resolved, otherwise
        // just stop the engine and wipe the cache dir.
        if self.handle.with_metadata(|_| ()).is_ok() {
            let _ = self
                .session
                .delete(librqbit::api::TorrentIdOrHash::Id(self.torrent_id), true)
                .await;
        }
        self.session.stop().await;
        let _ = std::fs::remove_dir_all(&self.cache_dir);
    }

    fn status(&self) -> TorrentStreamStatus {
        let mut st = status_from_handle(&self.handle);
        st.file_name = Some(self.file_name.clone());
        st.file_size_bytes = Some(self.file_len);
        st
    }
}

/// Download a torrent's video file to `dest` (real extension applied),
/// reporting live status through `progress`. This is the fix for
/// "torrent video cannot be downloaded": downloads used to be refused
/// outright for magnet sources. Runs its own session in a work folder
/// beside `dest` (kept on pause so Retry resumes the pieces), selects
/// only the video file, and moves it into place when complete.
/// Returns Err("Paused") when `cancel` is set.
pub async fn download_torrent_file<F>(
    magnet: &str,
    dest: &PathBuf,
    cancel: Arc<AtomicBool>,
    progress: F,
) -> Result<PathBuf, String>
where
    F: Fn(TorrentStreamStatus) + Send + Sync,
{
    let magnet = magnet.trim();
    if !magnet.starts_with("magnet:?xt=urn:btih:") {
        return Err("Not a magnet link".to_string());
    }
    let parent = dest
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));
    let stem = dest
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "video".to_string());
    let work_dir = parent.join(format!(".{stem}.torrent-part"));
    std::fs::create_dir_all(&work_dir)
        .map_err(|e| format!("Could not create download folder: {e}"))?;

    let mut opts = SessionOptions::default();
    opts.dht = Some(DhtSessionConfig {
        persistence: None,
        ..Default::default()
    });
    opts.disable_upload = true;
    opts.persistence = None;
    opts.fastresume = false;
    let session = Session::new_with_opts(work_dir.clone(), opts)
        .await
        .map_err(|e| format!("Could not start download engine: {e:#}"))?;

    let result =
        download_torrent_inner(&session, magnet, dest, &work_dir, &cancel, &progress).await;
    session.stop().await;
    match result {
        Ok(path) => {
            let _ = std::fs::remove_dir_all(&work_dir);
            Ok(path)
        }
        Err(e) => Err(e),
    }
}

async fn download_torrent_inner<F>(
    session: &Arc<Session>,
    magnet: &str,
    dest: &PathBuf,
    work_dir: &PathBuf,
    cancel: &Arc<AtomicBool>,
    progress: &F,
) -> Result<PathBuf, String>
where
    F: Fn(TorrentStreamStatus) + Send + Sync,
{
    let handle = match session
        .add_torrent(
            AddTorrent::from_url(magnet),
            Some(AddTorrentOptions {
                overwrite: true,
                ..Default::default()
            }),
        )
        .await
        .map_err(|e| format!("Could not add download: {e:#}"))?
        .into_handle()
    {
        Some(h) => h,
        None => return Err("Could not add download".to_string()),
    };
    // Metadata wait with progress + pause checks. No hard no-peers
    // failure here: a background download may wait for peers, but the
    // Downloads row shows peers/speed the whole time, never silent.
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err("Paused".to_string());
        }
        progress(status_from_handle(&handle));
        match tokio::time::timeout(Duration::from_millis(700), handle.wait_until_initialized())
            .await
        {
            Ok(Ok(())) => break,
            Ok(Err(e)) => return Err(format!("Could not resolve this download: {e:#}")),
            Err(_) => {}
        }
    }
    let files: Vec<(usize, String, u64)> = handle
        .with_metadata(|md| {
            md.file_infos
                .iter()
                .enumerate()
                .map(|(id, fi)| {
                    (
                        id,
                        fi.relative_filename.to_string_lossy().into_owned(),
                        fi.len,
                    )
                })
                .collect()
        })
        .map_err(|e| format!("Could not read download contents: {e:#}"))?;
    let Some((file_id, file_name, file_len)) = pick_file(&files) else {
        return Err("This source has no downloadable file".to_string());
    };
    if file_len == 0 {
        return Err("The selected file in this source is empty".to_string());
    }
    let mut only = HashSet::new();
    only.insert(file_id);
    session
        .update_only_files(&handle, &only)
        .await
        .map_err(|e| format!("Could not select download file: {e:#}"))?;

    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err("Paused".to_string());
        }
        let stats = handle.stats();
        if let Some(err) = &stats.error {
            return Err(format!("Download failed: {err}"));
        }
        let got = stats
            .file_progress
            .get(file_id)
            .copied()
            .unwrap_or(stats.progress_bytes);
        let mut st = status_from_handle(&handle);
        st.downloaded_bytes = got;
        st.file_name = Some(file_name.clone());
        st.file_size_bytes = Some(file_len);
        progress(st);
        if stats.finished || got >= file_len {
            break;
        }
        tokio::time::sleep(Duration::from_millis(700)).await;
    }

    // Close the torrent's files before moving the finished video.
    let _ = session
        .delete(librqbit::api::TorrentIdOrHash::Id(handle.id()), false)
        .await;

    // Move the finished file out of the work folder, keeping its real
    // extension (a .mkv must not be filed as .mp4).
    let src = work_dir.join(&file_name);
    let ext = PathBuf::from(&file_name)
        .extension()
        .map(|e| e.to_string_lossy().into_owned())
        .unwrap_or_else(|| "mp4".to_string());
    let final_dest = dest.with_extension(ext);
    if src != final_dest {
        if std::fs::rename(&src, &final_dest).is_err() {
            std::fs::copy(&src, &final_dest)
                .map_err(|e| format!("Could not save the downloaded file: {e}"))?;
            let _ = std::fs::remove_file(&src);
        }
    }
    Ok(final_dest)
}

fn parse_range(header: &str, file_len: u64) -> Option<Result<(u64, u64), ()>> {
    // Only "bytes=A-B" and "bytes=A-" are supported; anything else is
    // unsatisfiable for this server.
    let spec = header.trim().strip_prefix("bytes=")?;
    let (start_s, end_s) = spec.split_once('-')?;
    if start_s.is_empty() {
        return Some(Err(()));
    }
    let start: u64 = start_s.trim().parse().ok()?;
    if start >= file_len {
        return Some(Err(()));
    }
    let end: u64 = if end_s.trim().is_empty() {
        file_len - 1
    } else {
        end_s.trim().parse().ok()?
    };
    if end < start || end >= file_len {
        return Some(Err(()));
    }
    Some(Ok((start, end)))
}

async fn serve_connection(
    stream: TcpStream,
    handle: Arc<ManagedTorrent>,
    token: String,
    file_id: usize,
    file_len: u64,
    file_name: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (reader, mut writer) = stream.into_split();
    let mut buf_reader = BufReader::new(reader);

    let mut request_line = String::new();
    if buf_reader.read_line(&mut request_line).await? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }
    let method = parts[0];
    let raw_target = parts[1];
    let path_only = raw_target.split('?').next().unwrap_or(raw_target);

    let mut req_headers: HashMap<String, String> = HashMap::new();
    loop {
        let mut line = String::new();
        let n = buf_reader.read_line(&mut line).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            req_headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    if method == "OPTIONS" {
        writer.write_all(b"HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range, If-Range\r\nConnection: close\r\n\r\n").await?;
        return Ok(());
    }

    // Only /t/<token>/... belongs to this stream; anything else is 404
    // (in particular, a stale token from a stopped stream must not serve).
    let authorised = path_only
        .strip_prefix("/t/")
        .and_then(|rest| rest.split_once('/').map(|(t, _)| t))
        .is_some_and(|t| t == token);
    if !authorised {
        writer
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
            .await?;
        return Ok(());
    }
    if method != "GET" && method != "HEAD" {
        writer
            .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n")
            .await?;
        return Ok(());
    }

    let mime = mime_for(file_name);
    let (start, end, status_line) = match req_headers.get("range") {
        None => (0, file_len.saturating_sub(1), "HTTP/1.1 200 OK"),
        Some(range) => match parse_range(range, file_len) {
            Some(Ok((s, e))) => (s, e, "HTTP/1.1 206 Partial Content"),
            _ => {
                let header = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{file_len}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                writer.write_all(header.as_bytes()).await?;
                return Ok(());
            }
        },
    };
    let body_len = end.saturating_sub(start) + 1;
    let mut header_str = format!(
        "{status_line}\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n"
    );
    if status_line.contains("206") {
        header_str.push_str(&format!(
            "Content-Range: bytes {start}-{end}/{file_len}\r\n"
        ));
    }
    header_str.push_str(&format!("Content-Length: {body_len}\r\n\r\n"));
    writer.write_all(header_str.as_bytes()).await?;
    if method == "HEAD" || file_len == 0 {
        return Ok(());
    }

    // A fresh FileStream per request: seeking to the range start also
    // tells the engine which pieces the player needs next.
    let mut fstream = match handle.stream(file_id).await {
        Ok(s) => s,
        Err(e) => {
            // Headers are already sent; nothing useful can be returned
            // except closing the connection (player retries the range).
            let _ = e;
            return Ok(());
        }
    };
    fstream.seek(std::io::SeekFrom::Start(start)).await?;
    let mut remaining = body_len;
    let mut buf = vec![0u8; READ_CHUNK];
    while remaining > 0 {
        let want = (remaining as usize).min(READ_CHUNK);
        // FileStream::read pends until the piece arrives; bound the
        // stall so a dead swarm closes the connection instead of
        // hanging the player forever.
        let n = match tokio::time::timeout(READ_STALL_TIMEOUT, fstream.read(&mut buf[..want])).await
        {
            Ok(Ok(0)) => break, // EOF (should not happen before body_len)
            Ok(Ok(n)) => n,
            Ok(Err(_)) | Err(_) => break,
        };
        if writer.write_all(&buf[..n]).await.is_err() {
            break;
        }
        remaining -= n as u64;
    }
    Ok(())
}

/// Start streaming a magnet link in-app. One stream at a time: starting
/// a new one stops (and deletes) any active stream first.
///
/// Returns the local HTTP URL to hand to the player, plus the chosen
/// file. The caller (Kotlin / frontend) MUST check the device is on
/// Wi-Fi before calling — the backend cannot verify the network type —
/// and must call `stop_torrent_stream` when playback ends so the cache
/// is deleted. The URL stays valid only until `stop_torrent_stream`.
#[tauri::command]
pub async fn start_torrent_stream(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    magnet: String,
) -> Result<TorrentStreamInfo, String> {
    START_CANCELLED.store(false, Ordering::SeqCst);
    // Stop any active stream first (one title at a time).
    let old = {
        let mut guard = state.torrent_stream.lock().await;
        guard.take()
    };
    if let Some(old) = old {
        old.stop().await;
    }
    let started = TorrentStreamSession::start(&app, &magnet).await;
    if let Ok(mut slot) = pending_handle().lock() {
        *slot = None;
    }
    let (sess, info) = started?;
    {
        let mut guard = state.torrent_stream.lock().await;
        *guard = Some(sess);
    }
    Ok(info)
}

/// Stop the active in-app stream (if any) and delete everything it
/// downloaded. Safe to call when nothing is streaming.
#[tauri::command]
pub async fn stop_torrent_stream(state: State<'_, AppState>) -> Result<(), String> {
    // Also cancels a start still resolving peers (overlay Cancel).
    START_CANCELLED.store(true, Ordering::SeqCst);
    let old = {
        let mut guard = state.torrent_stream.lock().await;
        guard.take()
    };
    if let Some(old) = old {
        old.stop().await;
    }
    Ok(())
}

/// Progress of the active in-app stream, for the player overlay.
/// `active: false` when nothing is streaming.
#[tauri::command]
pub async fn get_torrent_stream_status(
    state: State<'_, AppState>,
) -> Result<TorrentStreamStatus, String> {
    let guard = state.torrent_stream.lock().await;
    if let Some(sess) = guard.as_ref() {
        return Ok(sess.status());
    }
    drop(guard);
    // Starting phase: report the pending torrent's live stats so the
    // loading overlay shows peers/speed while metadata resolves.
    if let Ok(slot) = pending_handle().lock() {
        if let Some(handle) = slot.as_ref() {
            return Ok(status_from_handle(handle));
        }
    }
    Ok(TorrentStreamStatus {
        active: false,
        file_name: None,
        file_size_bytes: None,
        downloaded_bytes: 0,
        download_speed_bps: 0,
        upload_speed_bps: 0,
        peers_connected: 0,
        peers_seen: 0,
        state: "idle".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_range_supports_open_and_closed_ranges() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some(Ok((0, 99))));
        assert_eq!(parse_range("bytes=500-", 1000), Some(Ok((500, 999))));
        assert_eq!(parse_range("bytes=1000-", 1000), Some(Err(())));
        assert_eq!(parse_range("bytes=200-100", 1000), Some(Err(())));
        assert_eq!(parse_range("bytes=-500", 1000), Some(Err(())));
        assert_eq!(parse_range("items=0-10", 1000), None);
    }

    #[test]
    fn pick_file_prefers_largest_video_file() {
        let files = vec![
            (0, "sample.srt".to_string(), 50),
            (1, "movie.mkv".to_string(), 800),
            (2, "movie.mp4".to_string(), 1500),
        ];
        assert_eq!(pick_file(&files), Some((2, "movie.mp4".to_string(), 1500)));
        let no_video = vec![(0, "a.bin".to_string(), 10), (1, "b.bin".to_string(), 20)];
        assert_eq!(pick_file(&no_video), Some((1, "b.bin".to_string(), 20)));
        assert_eq!(pick_file(&[]), None);
    }

    #[test]
    fn mime_for_uses_video_types() {
        assert_eq!(mime_for("x.mkv"), "video/x-matroska");
        assert_eq!(mime_for("x.webm"), "video/webm");
        assert_eq!(mime_for("x.mp4"), "video/mp4");
    }
}

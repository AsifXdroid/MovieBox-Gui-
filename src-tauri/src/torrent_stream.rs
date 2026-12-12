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
/// Backend start deadline. The UI countdown is 15 s, but the
/// session stays alive behind the sorry screen so "Wait longer"
/// resumes buffering where it left off (another 15 s, repeatable).
/// The backend only gives up after 10 minutes or on cancel.
const START_DEADLINE: Duration = Duration::from_secs(600);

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

/// Which file inside a multi-file torrent the user actually chose:
/// Torrentio's `fileIdx` when present, else season/episode for an
/// SxxExx filename match. Without this a season pack played its
/// largest file — often the wrong episode.
#[derive(Clone, Copy, Default)]
pub struct FileChoice {
    pub file_idx: Option<usize>,
    pub season: Option<usize>,
    pub episode: Option<usize>,
}

fn pending_choice() -> &'static Mutex<FileChoice> {
    static PENDING: OnceLock<Mutex<FileChoice>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(FileChoice::default()))
}

/// Set by stop_torrent_stream while a start is in flight (overlay
/// Cancel); the start aborts after the metadata wait instead of
/// launching playback the user already cancelled.
/// Per-start cancel token: each start captures the generation; stop
/// (or a newer start) bumps it, so a late cancel can never kill the
/// next start and a stale start can never resurrect.
static START_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn start_cancelled(generation: u64) -> bool {
    START_GENERATION.load(Ordering::SeqCst) != generation
}

/// Magnets with an active download session — a stream must not open
/// a second session on the same magnet (double bandwidth/disk).
fn active_download_hashes() -> &'static Mutex<HashSet<String>> {
    static HASHES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    HASHES.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn magnet_info_hash(magnet: &str) -> Option<String> {
    let start = magnet.find("urn:btih:")? + "urn:btih:".len();
    let hash: String = magnet[start..]
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect();
    if hash.is_empty() {
        None
    } else {
        Some(hash.to_ascii_lowercase())
    }
}

fn status_from_handle(handle: &ManagedTorrent) -> TorrentStreamStatus {
    let choice = pending_choice().lock().map(|c| *c).unwrap_or_default();
    status_from_handle_choice(handle, choice)
}

fn status_from_handle_choice(handle: &ManagedTorrent, choice: FileChoice) -> TorrentStreamStatus {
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
            pick_file_for(&files, choice)
        })
        .ok()
        .flatten();
    // Progress of the chosen file only — whole-torrent bytes include
    // other files in a pack and overstate the overlay %.
    let file_downloaded = picked
        .as_ref()
        .and_then(|(id, _, _)| stats.file_progress.get(*id).copied())
        .unwrap_or(stats.progress_bytes);
    TorrentStreamStatus {
        active: true,
        file_name: picked.as_ref().map(|(_, name, _)| name.clone()),
        file_size_bytes: picked.as_ref().map(|(_, _, len)| *len),
        downloaded_bytes: file_downloaded,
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
    /// External .srt inside the torrent, served locally, when present.
    pub subtitle_url: Option<String>,
}

/// File currently served by a session (switchable for next episode
/// from the same season pack without a new session).
#[derive(Clone)]
struct CurrentFile {
    file_id: usize,
    file_name: String,
    file_len: u64,
    subtitle: Option<(usize, String, u64)>,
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
    choice: FileChoice,
    file_name: String,
    file_len: u64,
    cache_dir: PathBuf,
    server_task: JoinHandle<()>,
    current: Arc<Mutex<CurrentFile>>,
    token: String,
    port: u16,
    info_hash: String,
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

const ARCHIVE_EXTS: &[&str] = &["rar", "zip", "7z", "iso", "tar", "gz"];

fn is_archive_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ARCHIVE_EXTS
        .iter()
        .any(|ext| lower.ends_with(&format!(".{ext}")))
}

/// Filename carries this episode: S01E02 / s1e2 / 1x02 shapes.
fn name_matches_episode(name: &str, season: usize, episode: usize) -> bool {
    let lower = name.to_ascii_lowercase();
    let pats = [
        format!("s{season:02}e{episode:02}"),
        format!("s{season}e{episode:02}"),
        format!("s{season:02}e{episode}"),
        format!("{season}x{episode:02}"),
    ];
    pats.iter().any(|p| lower.contains(p.as_str()))
}

/// Pick the file the user chose: explicit fileIdx first, then an
/// SxxExx filename match, then largest video (movies/single-file).
fn pick_file_for(
    files: &[(usize, String, u64)],
    choice: FileChoice,
) -> Option<(usize, String, u64)> {
    if let Some(idx) = choice.file_idx {
        if let Some(f) = files.iter().find(|(id, _, _)| *id == idx) {
            return Some(f.clone());
        }
    }
    if let (Some(season), Some(episode)) = (choice.season, choice.episode) {
        let mut matches: Vec<_> = files
            .iter()
            .filter(|(_, name, _)| {
                is_video_file(name) && name_matches_episode(name, season, episode)
            })
            .collect();
        matches.sort_by_key(|(_, _, len)| *len);
        if let Some(f) = matches.last() {
            return Some((*f).clone());
        }
    }
    pick_file(files)
}

/// Plain refusal for archive sources — serving a RAR/ISO as video/mp4
/// only produced a cryptic player error.
/// External .srt in the torrent: episode-matching first, else the
/// largest subtitle file. Offered as captions, never invented.
fn pick_subtitle(
    files: &[(usize, String, u64)],
    choice: FileChoice,
) -> Option<(usize, String, u64)> {
    let mut srts: Vec<_> = files
        .iter()
        .filter(|(_, name, _)| name.to_ascii_lowercase().ends_with(".srt"))
        .collect();
    if let (Some(season), Some(episode)) = (choice.season, choice.episode) {
        if let Some(f) = srts
            .iter()
            .find(|(_, name, _)| name_matches_episode(name, season, episode))
        {
            return Some((*f).clone());
        }
    }
    srts.sort_by_key(|(_, _, len)| *len);
    srts.last().map(|f| (*f).clone())
}

/// Bitrate-aware start buffer: ~15 seconds of video, clamped so a
/// healthy swarm is ready inside the countdown and a high-bitrate
/// file doesn't stall immediately after launch.
fn start_buffer_target(file_len: u64, duration_seconds: Option<u64>) -> u64 {
    const MIN: u64 = 2 * 1024 * 1024;
    const MAX: u64 = 16 * 1024 * 1024;
    match duration_seconds.filter(|&d| d > 0) {
        Some(d) => (file_len / d)
            .saturating_mul(15)
            .clamp(MIN, MAX)
            .min(file_len),
        None => MIN.min(file_len),
    }
}

fn ensure_playable_file(file_name: &str) -> Result<(), String> {
    if is_archive_file(file_name) {
        return Err(
            "This source is an archive file, so it can't play here. Try another source."
                .to_string(),
        );
    }
    Ok(())
}

impl TorrentStreamSession {
    async fn start(
        app: &tauri::AppHandle,
        magnet: &str,
        choice: FileChoice,
        generation: u64,
        duration_seconds: Option<u64>,
        resume_seconds: Option<u64>,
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
        let built = Self::start_inner(
            &session,
            &dir,
            magnet,
            choice,
            generation,
            duration_seconds,
            resume_seconds,
        )
        .await;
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
        choice: FileChoice,
        generation: u64,
        duration_seconds: Option<u64>,
        resume_seconds: Option<u64>,
    ) -> Result<(Self, TorrentStreamInfo), String> {
        let magnet_owned = moviebox_tui::providers::models::append_public_trackers(magnet);
        let magnet = magnet_owned.as_str();
        let start_deadline = std::time::Instant::now() + START_DEADLINE;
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
        loop {
            if start_cancelled(generation) {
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
                    if std::time::Instant::now() >= start_deadline {
                        return Err(
                            "No peers yet — nobody is sharing this source right now".to_string()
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
        let Some((file_id, file_name, file_len)) = pick_file_for(&files, choice) else {
            return Err("This stream has no playable file".to_string());
        };
        ensure_playable_file(&file_name)?;
        if file_len == 0 {
            return Err("The selected file in this stream is empty".to_string());
        }
        // Storage guard (downloads already had one): streaming writes
        // the file to cache, so refuse plainly if it cannot fit.
        if let Some(free) = moviebox_tui::download::free_space_bytes(dir) {
            if file_len > free {
                return Err(format!(
                    "Not enough space on this device: this file is {:.1} GB and only {:.1} GB is free. Free up space and try again.",
                    file_len as f64 / 1_073_741_824.0,
                    free as f64 / 1_073_741_824.0
                ));
            }
        }

        // Download only the video file (+ its .srt) — a multi-file
        // release must not fill the cache with files nobody watches.
        let subtitle = pick_subtitle(&files, choice);
        let mut only = HashSet::new();
        only.insert(file_id);
        if let Some((sub_id, _, _)) = &subtitle {
            only.insert(*sub_id);
        }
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
            // Bitrate-aware start buffer inside the 15 s countdown.
            let target = start_buffer_target(file_len, duration_seconds);
            // Resume: prefetch pieces around the resume point so the
            // player doesn't stall seeking there. Opening a stream
            // and reading at the offset tells the engine which
            // pieces are needed next.
            if let (Some(resume), Some(duration)) = (resume_seconds, duration_seconds) {
                if resume > 10 && duration > 0 {
                    let offset = (file_len as u128 * resume as u128 / duration as u128) as u64;
                    let handle_bg = handle.clone();
                    tokio::spawn(async move {
                        if let Ok(mut fs) = handle_bg.stream(file_id).await {
                            let _ = fs
                                .seek(std::io::SeekFrom::Start(
                                    offset.min(file_len.saturating_sub(1)),
                                ))
                                .await;
                            let mut buf = vec![0u8; 64 * 1024];
                            let _ =
                                tokio::time::timeout(Duration::from_secs(30), fs.read(&mut buf))
                                    .await;
                        }
                    });
                }
            }
            loop {
                if start_cancelled(generation) {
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
                if std::time::Instant::now() >= start_deadline {
                    return Err(
                        "No peers yet — nobody is sharing this source right now".to_string()
                    );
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
        let current = Arc::new(Mutex::new(CurrentFile {
            file_id,
            file_name: file_name.clone(),
            file_len,
            subtitle: subtitle.clone(),
        }));
        let server_task = {
            let handle_bg = handle.clone();
            let token_bg = token.clone();
            let current_bg = Arc::clone(&current);
            tokio::spawn(async move {
                loop {
                    match listener.accept().await {
                        Ok((stream, _)) => {
                            let _ = stream.set_nodelay(true);
                            let h = handle_bg.clone();
                            let t = token_bg.clone();
                            let cur = current_bg.lock().map(|c| c.clone()).unwrap_or(CurrentFile {
                                file_id: 0,
                                file_name: String::new(),
                                file_len: 0,
                                subtitle: None,
                            });
                            tokio::spawn(async move {
                                let _ = serve_connection(stream, h, t, cur).await;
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
        let subtitle_url = subtitle
            .as_ref()
            .map(|_| format!("http://127.0.0.1:{port}/t/{token}/subtitle.srt"));
        let sess = Self {
            session: Arc::clone(session),
            torrent_id,
            handle,
            choice,
            file_name: file_name.clone(),
            file_len,
            cache_dir: dir.clone(),
            server_task,
            current,
            token,
            port,
            info_hash: info_hash.clone(),
        };
        let info = TorrentStreamInfo {
            stream_url,
            file_name,
            file_size_bytes: file_len,
            info_hash,
            subtitle_url,
        };
        Ok((sess, info))
    }

    /// Next episode from the same season pack: reuse this session,
    /// switch the served file, wait for its start buffer inside the
    /// countdown deadline. No new metadata/peers round-trip.
    async fn switch_file(
        &mut self,
        choice: FileChoice,
        generation: u64,
        duration_seconds: Option<u64>,
    ) -> Result<TorrentStreamInfo, String> {
        let files: Vec<(usize, String, u64)> = self
            .handle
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
        let Some((file_id, file_name, file_len)) = pick_file_for(&files, choice) else {
            return Err("This stream has no playable file".to_string());
        };
        ensure_playable_file(&file_name)?;
        let subtitle = pick_subtitle(&files, choice);
        let mut only = HashSet::new();
        only.insert(file_id);
        if let Some((sub_id, _, _)) = &subtitle {
            only.insert(*sub_id);
        }
        self.session
            .update_only_files(&self.handle, &only)
            .await
            .map_err(|e| format!("Could not select stream file: {e:#}"))?;
        let deadline = std::time::Instant::now() + START_DEADLINE;
        let target = start_buffer_target(file_len, duration_seconds);
        loop {
            if start_cancelled(generation) {
                return Err("Cancelled".to_string());
            }
            let stats = self.handle.stats();
            let got = stats.file_progress.get(file_id).copied().unwrap_or(0);
            if stats.finished || got >= target {
                break;
            }
            if std::time::Instant::now() >= deadline {
                return Err("No peers yet — nobody is sharing this source right now".to_string());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        self.choice = choice;
        self.file_name = file_name.clone();
        self.file_len = file_len;
        if let Ok(mut cur) = self.current.lock() {
            *cur = CurrentFile {
                file_id,
                file_name: file_name.clone(),
                file_len,
                subtitle: subtitle.clone(),
            };
        }
        if let Ok(mut slot) = pending_choice().lock() {
            *slot = choice;
        }
        let file_base = PathBuf::from(&file_name)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "video.mp4".to_string());
        Ok(TorrentStreamInfo {
            stream_url: format!(
                "http://127.0.0.1:{}/t/{}/{}",
                self.port,
                self.token,
                encode_segment(&file_base)
            ),
            file_name,
            file_size_bytes: file_len,
            info_hash: self.info_hash.clone(),
            subtitle_url: subtitle.as_ref().map(|_| {
                format!(
                    "http://127.0.0.1:{}/t/{}/subtitle.srt",
                    self.port, self.token
                )
            }),
        })
    }

    /// Watched-then-download: if this session already downloaded the
    /// whole file for the same magnet, hand back the cache path so
    /// the download copies it instead of fetching again.
    pub fn cached_file_if_complete(&self, magnet: &str) -> Option<PathBuf> {
        if magnet_info_hash(magnet)?.to_ascii_lowercase() != self.info_hash.to_ascii_lowercase() {
            return None;
        }
        let stats = self.handle.stats();
        let cur = self.current.lock().ok()?.clone();
        let got = stats.file_progress.get(cur.file_id).copied().unwrap_or(0);
        if got < cur.file_len {
            return None;
        }
        let path = self.cache_dir.join(&cur.file_name);
        if path.exists() {
            Some(path)
        } else {
            None
        }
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
        let mut st = status_from_handle_choice(&self.handle, self.choice);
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
    choice: FileChoice,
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

    if let Some(hash) = magnet_info_hash(magnet) {
        if let Ok(mut set) = active_download_hashes().lock() {
            set.insert(hash);
        }
    }
    let result = download_torrent_inner(
        &session, magnet, dest, &work_dir, choice, &cancel, &progress,
    )
    .await;
    if let Some(hash) = magnet_info_hash(magnet) {
        if let Ok(mut set) = active_download_hashes().lock() {
            set.remove(&hash);
        }
    }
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
    choice: FileChoice,
    cancel: &Arc<AtomicBool>,
    progress: &F,
) -> Result<PathBuf, String>
where
    F: Fn(TorrentStreamStatus) + Send + Sync,
{
    let magnet_owned = moviebox_tui::providers::models::append_public_trackers(magnet);
    let magnet = magnet_owned.as_str();
    // No-peers timeout: 10 minutes with nobody sharing and zero bytes
    // fails plainly (Retry keeps the partials) instead of hanging
    // forever in "Downloading".
    let started = std::time::Instant::now();
    let no_peers_deadline = Duration::from_secs(600);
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
        let st = status_from_handle_choice(&handle, choice);
        if started.elapsed() > no_peers_deadline
            && st.peers_connected == 0
            && st.downloaded_bytes == 0
        {
            return Err(
                "No peers found — nobody is sharing this source right now. Tap Retry to try again."
                    .to_string(),
            );
        }
        progress(st);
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
    let Some((file_id, file_name, file_len)) = pick_file_for(&files, choice) else {
        return Err("This source has no downloadable file".to_string());
    };
    ensure_playable_file(&file_name)?;
    if file_len == 0 {
        return Err("The selected file in this source is empty".to_string());
    }
    let subtitle = pick_subtitle(&files, choice);
    let mut only = HashSet::new();
    only.insert(file_id);
    if let Some((sub_id, _, _)) = &subtitle {
        only.insert(*sub_id);
    }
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
        if started.elapsed() > no_peers_deadline && got == 0 {
            let st = status_from_handle_choice(&handle, choice);
            if st.peers_connected == 0 {
                return Err(
                    "No peers found — nobody is sharing this source right now. Tap Retry to try again."
                        .to_string(),
                );
            }
        }
        let mut st = status_from_handle_choice(&handle, choice);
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
    if let Some((_, sub_name, _)) = &subtitle {
        let sub_src = work_dir.join(sub_name);
        if sub_src.exists() {
            let sub_dest = final_dest.with_extension("srt");
            if std::fs::rename(&sub_src, &sub_dest).is_err() {
                let _ = std::fs::copy(&sub_src, &sub_dest);
            }
        }
    }
    Ok(final_dest)
}

fn parse_range(header: &str, file_len: u64) -> Option<Result<(u64, u64), ()>> {
    // "bytes=A-B", "bytes=A-" and suffix "bytes=-N" (last N bytes).
    // An end past the file clamps to file_len-1 (players routinely
    // ask beyond EOF) instead of failing with 416.
    if file_len == 0 {
        return Some(Err(()));
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    let (start_s, end_s) = spec.split_once('-')?;
    if start_s.trim().is_empty() {
        let suffix: u64 = end_s.trim().parse().ok()?;
        if suffix == 0 {
            return Some(Err(()));
        }
        let start = file_len.saturating_sub(suffix);
        return Some(Ok((start, file_len - 1)));
    }
    let start: u64 = start_s.trim().parse().ok()?;
    if start >= file_len {
        return Some(Err(()));
    }
    let end: u64 = if end_s.trim().is_empty() {
        file_len - 1
    } else {
        end_s.trim().parse::<u64>().ok()?.min(file_len - 1)
    };
    if end < start {
        return Some(Err(()));
    }
    Some(Ok((start, end)))
}

async fn serve_connection(
    stream: TcpStream,
    handle: Arc<ManagedTorrent>,
    token: String,
    current: CurrentFile,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // /subtitle.srt serves the torrent's external .srt; anything else
    // serves the current video file (switchable for next episode).
    let (file_id, file_len, file_name_owned) =
        (current.file_id, current.file_len, current.file_name.clone());
    let file_name = file_name_owned.as_str();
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

    let (file_id, file_len, mime) = if path_only.ends_with("/subtitle.srt") {
        match &current.subtitle {
            Some((sub_id, _, sub_len)) => (*sub_id, *sub_len, "application/x-subrip"),
            None => {
                writer
                    .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                    .await?;
                return Ok(());
            }
        }
    } else {
        (file_id, file_len, mime_for(file_name))
    };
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
    file_idx: Option<usize>,
    season: Option<usize>,
    episode: Option<usize>,
    duration_seconds: Option<u64>,
    resume_seconds: Option<u64>,
) -> Result<TorrentStreamInfo, String> {
    let generation = START_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let choice = FileChoice {
        file_idx,
        season,
        episode,
    };
    if let Ok(mut slot) = pending_choice().lock() {
        *slot = choice;
    }
    if let Some(hash) = magnet_info_hash(&magnet) {
        if active_download_hashes()
            .lock()
            .map(|set| set.contains(&hash))
            .unwrap_or(false)
        {
            return Err(
                "This title is already downloading — play it from Downloads when it's done, or pause the download first."
                    .to_string(),
            );
        }
    }
    // Same season pack already streaming: switch file in-session.
    {
        let mut guard = state.torrent_stream.lock().await;
        if let Some(sess) = guard.as_mut() {
            if magnet_info_hash(&magnet).is_some_and(|h| h.eq_ignore_ascii_case(&sess.info_hash)) {
                return sess.switch_file(choice, generation, duration_seconds).await;
            }
        }
    }
    // Stop any active stream first (one title at a time).
    let old = {
        let mut guard = state.torrent_stream.lock().await;
        guard.take()
    };
    if let Some(old) = old {
        old.stop().await;
    }
    let started = TorrentStreamSession::start(
        &app,
        &magnet,
        choice,
        generation,
        duration_seconds,
        resume_seconds,
    )
    .await;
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
    START_GENERATION.fetch_add(1, Ordering::SeqCst);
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
        assert_eq!(parse_range("bytes=-500", 1000), Some(Ok((500, 999))));
        assert_eq!(parse_range("bytes=0-99999", 1000), Some(Ok((0, 999))));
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
    fn pick_file_for_uses_file_idx_then_episode_name() {
        let files = vec![
            (0, "Show.S01E01.mkv".to_string(), 900),
            (1, "Show.S01E02.mkv".to_string(), 800),
            (2, "Show.S01E03.mkv".to_string(), 2000),
        ];
        // fileIdx wins over largest (wrong-episode bug).
        assert_eq!(
            pick_file_for(
                &files,
                FileChoice {
                    file_idx: Some(1),
                    season: Some(1),
                    episode: Some(2)
                }
            )
            .map(|f| f.0),
            Some(1)
        );
        // SxxExx fallback when no fileIdx.
        assert_eq!(
            pick_file_for(
                &files,
                FileChoice {
                    file_idx: None,
                    season: Some(1),
                    episode: Some(1)
                }
            )
            .map(|f| f.0),
            Some(0)
        );
        assert!(ensure_playable_file("pack.rar").is_err());
        assert!(ensure_playable_file("movie.mkv").is_ok());
    }

    #[test]
    fn mime_for_uses_video_types() {
        assert_eq!(mime_for("x.mkv"), "video/x-matroska");
        assert_eq!(mime_for("x.webm"), "video/webm");
        assert_eq!(mime_for("x.mp4"), "video/mp4");
    }
}

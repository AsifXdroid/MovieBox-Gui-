//! Minimal mpv JSON IPC client (desktop only).
//!
//! Phase 1 embedded desktop player: the app ships an mpv binary inside
//! the Linux AppImage / Windows installer and drives it over mpv's
//! `--input-ipc-server` socket (Unix socket on Linux/macOS, named pipe
//! on Windows). One short-lived connection per command keeps this
//! simple and robust: mpv answers each request with a matching
//! `request_id`, interleaved with event messages we skip.
//!
//! Protocol reference: mpv manual, "JSON IPC" section
//! (https://mpv.io/manual/stable/#json-ipc).

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::Serialize;

static REQUEST_SEQ: AtomicU64 = AtomicU64::new(1);

/// Where the IPC endpoint for one playback session lives. On Unix this
/// is a socket file path; on Windows a named-pipe path.
pub fn ipc_endpoint(session_id: u64) -> String {
    #[cfg(windows)]
    {
        format!(r"\\.\pipe\moviebox-mpv-{}-{session_id}", std::process::id())
    }
    #[cfg(not(windows))]
    {
        std::env::temp_dir()
            .join(format!(
                "moviebox-mpv-{}-{session_id}.sock",
                std::process::id()
            ))
            .to_string_lossy()
            .into_owned()
    }
}

fn connect(endpoint: &str) -> Result<Box<dyn ReadWrite>, String> {
    #[cfg(windows)]
    {
        // Named-pipe client: a single File handle opened read+write.
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(endpoint)
            .map_err(|e| format!("mpv IPC pipe unavailable: {e}"))?;
        Ok(Box::new(file))
    }
    #[cfg(not(windows))]
    {
        let stream = std::os::unix::net::UnixStream::connect(endpoint)
            .map_err(|e| format!("mpv IPC socket unavailable: {e}"))?;
        // Short timeouts: a stalled mpv must not hang the 2s player
        // poll (or a track switch) for seconds — 1s per read is
        // plenty on a local socket, and the caller treats a timeout
        // as "no fresh data" and keeps the last known position.
        let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
        Ok(Box::new(stream))
    }
}

trait ReadWrite: std::io::Read + Write {}
impl<T: std::io::Read + Write> ReadWrite for T {}

/// Send one IPC command over an already-open connection and return
/// the `data` field of mpv's reply. mpv may interleave event messages;
/// read until our `request_id` arrives.
fn command_on(
    stream: &mut BufReader<Box<dyn ReadWrite>>,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let request_id = REQUEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let payload = serde_json::json!({ "command": args, "request_id": request_id });
    let mut line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    line.push('\n');
    stream
        .get_mut()
        .write_all(line.as_bytes())
        .map_err(|e| format!("mpv IPC write failed: {e}"))?;
    let _ = stream.get_mut().flush();

    let mut buf = String::new();
    for _ in 0..200 {
        buf.clear();
        let n = stream
            .read_line(&mut buf)
            .map_err(|e| format!("mpv IPC read failed: {e}"))?;
        if n == 0 {
            break;
        }
        let Ok(msg) = serde_json::from_str::<serde_json::Value>(buf.trim()) else {
            continue;
        };
        if msg.get("request_id").and_then(|v| v.as_u64()) != Some(request_id) {
            continue;
        }
        let error = msg
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown error");
        if error != "success" {
            return Err(format!("mpv IPC error: {error}"));
        }
        return Ok(msg.get("data").cloned().unwrap_or(serde_json::Value::Null));
    }
    Err("mpv IPC: no reply from player".to_string())
}

/// Send one IPC command, e.g. `["get_property", "track-list"]`, and
/// return the `data` field of mpv's reply.
pub fn command(endpoint: &str, args: serde_json::Value) -> Result<serde_json::Value, String> {
    let stream = connect(endpoint)?;
    let mut reader = BufReader::new(stream);
    command_on(&mut reader, args)
}

pub fn get_property(endpoint: &str, name: &str) -> Result<serde_json::Value, String> {
    command(endpoint, serde_json::json!(["get_property", name]))
}

pub fn set_property(
    endpoint: &str,
    name: &str,
    value: serde_json::Value,
) -> Result<serde_json::Value, String> {
    command(endpoint, serde_json::json!(["set_property", name, value]))
}

#[derive(Clone, Serialize)]
pub struct DesktopTrack {
    /// mpv track id (the `aid`/`sid` value). 0 is never a real track.
    pub id: i64,
    /// Real language tag from the file (e.g. "hin", "eng"); None when
    /// the file does not tag it — never invented.
    pub lang: Option<String>,
    pub title: Option<String>,
    pub codec: Option<String>,
    pub channels: Option<i64>,
    pub selected: bool,
    pub external: bool,
}

#[derive(Clone, Serialize)]
pub struct DesktopPlayerTracks {
    pub running: bool,
    /// True when the bundled mpv (shipped in the AppImage/exe) is the
    /// one playing; false for a system mpv fallback.
    pub bundled: bool,
    pub audio: Vec<DesktopTrack>,
    pub subtitles: Vec<DesktopTrack>,
    pub position_seconds: f64,
    pub duration_seconds: f64,
    pub paused: bool,
    pub volume: f64,
    /// True while mpv is stalled filling its cache or seeking — i.e.
    /// the video is not actually playing yet. The frontend shows the
    /// loading pill while this is true; without it, a buffering
    /// desktop player looked exactly like a dead one.
    pub buffering: bool,
}

impl DesktopPlayerTracks {
    pub fn idle(bundled: bool) -> Self {
        DesktopPlayerTracks {
            running: false,
            bundled,
            audio: Vec::new(),
            subtitles: Vec::new(),
            position_seconds: 0.0,
            duration_seconds: 0.0,
            paused: false,
            volume: 100.0,
            buffering: false,
        }
    }
}

fn parse_tracks(track_list: &serde_json::Value, kind: &str) -> Vec<DesktopTrack> {
    let Some(items) = track_list.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter(|t| t.get("type").and_then(|v| v.as_str()) == Some(kind))
        .filter_map(|t| {
            Some(DesktopTrack {
                id: t.get("id")?.as_i64()?,
                lang: t
                    .get("lang")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty() && *s != "und")
                    .map(|s| s.to_string()),
                title: t
                    .get("title")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string()),
                codec: t
                    .get("codec")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                channels: t.get("demux-channel-count").and_then(|v| v.as_i64()),
                selected: t.get("selected").and_then(|v| v.as_bool()).unwrap_or(false),
                external: t.get("external").and_then(|v| v.as_bool()).unwrap_or(false),
            })
        })
        .collect()
}

/// Snapshot of the running mpv: real track list + position/duration.
/// One socket connection for all five property reads — before, each
/// `get_property` opened its own connection, so every 2s player poll
/// paid five connects plus five round-trips, and a stalled mpv could
/// hold the poll for up to 15s. A failed read just falls back to the
/// last known value; the poll never blocks on one property.
pub fn snapshot(endpoint: &str, bundled: bool) -> Result<DesktopPlayerTracks, String> {
    let stream = connect(endpoint)?;
    let mut reader = BufReader::new(stream);
    let track_list = command_on(&mut reader, serde_json::json!(["get_property", "track-list"]))?;
    let position = command_on(&mut reader, serde_json::json!(["get_property", "time-pos"]))
        .ok()
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let duration = command_on(&mut reader, serde_json::json!(["get_property", "duration"]))
        .ok()
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let paused = command_on(&mut reader, serde_json::json!(["get_property", "pause"]))
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let volume = command_on(&mut reader, serde_json::json!(["get_property", "volume"]))
        .ok()
        .and_then(|v| v.as_f64())
        .unwrap_or(100.0);
    // Stalled filling the cache, or mid-seek: the video is not
    // playing yet even though the process is up and the socket
    // answers. Both properties are old mpv API (pre-0.34), so the
    // bundled 0.34 and any system mpv answer them.
    let paused_for_cache = command_on(
        &mut reader,
        serde_json::json!(["get_property", "paused-for-cache"]),
    )
    .ok()
    .and_then(|v| v.as_bool())
    .unwrap_or(false);
    let seeking = command_on(&mut reader, serde_json::json!(["get_property", "seeking"]))
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    Ok(DesktopPlayerTracks {
        running: true,
        bundled,
        audio: parse_tracks(&track_list, "audio"),
        subtitles: parse_tracks(&track_list, "sub"),
        position_seconds: position,
        duration_seconds: duration,
        paused,
        volume,
        buffering: paused_for_cache || seeking,
    })
}

/// Locate the bundled mpv binary shipped with the desktop app, if any.
/// Layout (staged by CI into Tauri resources, see desktop-release.yml):
///   <resource_dir>/mpv/mpv        (Linux, libs in <resource_dir>/mpv/lib)
///   <resource_dir>/mpv/mpv.exe    (Windows, DLLs beside it)
/// Also checks beside the executable for portable layouts, and honours
/// MOVIEBOX_BUNDLED_MPV for local testing.
pub fn bundled_mpv_path(resource_dir: Option<PathBuf>) -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("MOVIEBOX_BUNDLED_MPV") {
        let p = PathBuf::from(raw.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    let exe_name = if cfg!(windows) { "mpv.exe" } else { "mpv" };
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(dir) = resource_dir {
        roots.push(dir);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            roots.push(parent.to_path_buf());
            // AppImage layout: usr/bin/<app>, resources in usr/lib/<app>
            // are covered by resource_dir; also try usr/bin/mpv.
            roots.push(parent.join("..").join("lib"));
        }
    }
    if let Ok(appdir) = std::env::var("APPDIR") {
        roots.push(PathBuf::from(appdir.clone()).join("usr").join("bin"));
        roots.push(PathBuf::from(appdir).join("usr").join("lib"));
    }
    for root in roots {
        for candidate in [root.join("mpv").join(exe_name), root.join(exe_name)] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

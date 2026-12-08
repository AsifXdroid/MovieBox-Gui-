use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Arc;

use futures::StreamExt;
use reqwest::header::{ACCEPT_RANGES, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, IF_RANGE, RANGE};
use reqwest::Client;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;
use tokio::sync::RwLock;
use url::Url;

#[derive(Clone)]
pub struct StreamEntry {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub subtitle_url: Option<String>,
}

#[derive(Clone)]
pub struct LocalStreamProxy {
    pub port: u16,
    entries: Arc<RwLock<HashMap<String, StreamEntry>>>,
    client: Client,
}

impl LocalStreamProxy {
    pub async fn start() -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to bind local stream proxy: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to get proxy port: {e}"))?
            .port();

        let client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .build()
            .unwrap_or_default();

        let proxy = Self {
            port,
            entries: Arc::new(RwLock::new(HashMap::new())),
            client,
        };

        let entries_bg = Arc::clone(&proxy.entries);
        let client_bg = proxy.client.clone();
        let port_bg = proxy.port;
        tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((stream, _)) => {
                        let _ = stream.set_nodelay(true);
                        let entries = Arc::clone(&entries_bg);
                        let client = client_bg.clone();
                        tokio::spawn(async move {
                            let _ = handle_connection(stream, entries, client, port_bg).await;
                        });
                    }
                    Err(_) => {
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    }
                }
            }
        });

        Ok(proxy)
    }

    pub async fn register(&self, entry: StreamEntry) -> (String, Option<String>, String) {
        let token = format!(
            "{:x}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        );
        let has_sub = entry
            .subtitle_url
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());

        let filename = filename_from_url(&entry.url);

        {
            let mut map = self.entries.write().await;
            if map.len() > 24 {
                map.clear();
            }
            map.insert(token.clone(), entry);
        }

        let stream_url = format!("http://127.0.0.1:{}/p/{}/{}", self.port, token, filename);
        let transmux_url = format!("http://127.0.0.1:{}/transmux/{}.mp4", self.port, token);
        let sub_url = if has_sub {
            Some(format!("http://127.0.0.1:{}/sub/{}.vtt", self.port, token))
        } else {
            None
        };
        (stream_url, sub_url, transmux_url)
    }
}

pub fn filename_from_url(url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|u| {
            u.path_segments()
                .and_then(|s| s.last().map(|f| f.to_string()))
        })
        .filter(|f| !f.is_empty())
        .unwrap_or_else(|| "video.mp4".to_string())
}

fn infer_mime(url_or_path: &str, upstream_ct: Option<&str>) -> String {
    let clean = url_or_path.split(['?', '#']).next().unwrap_or(url_or_path);
    let lower = clean.to_ascii_lowercase();
    if lower.ends_with(".mpd") {
        return "application/dash+xml".to_string();
    }
    if lower.ends_with(".m3u8") {
        return "application/vnd.apple.mpegurl".to_string();
    }
    if lower.ends_with(".m4s") || lower.ends_with(".mp4") {
        return "video/mp4".to_string();
    }
    if lower.ends_with(".ts") {
        return "video/mp2t".to_string();
    }
    if lower.ends_with(".mkv") {
        return "video/x-matroska".to_string();
    }
    if lower.ends_with(".webm") {
        return "video/webm".to_string();
    }
    if let Some(ct) = upstream_ct {
        if !ct.eq_ignore_ascii_case("application/octet-stream") {
            return ct.to_string();
        }
    }
    "video/mp4".to_string()
}

fn rewrite_manifest(body: &str, port: u16, token: &str, upstream_url: &str) -> String {
    let base_proxy_prefix = format!("http://127.0.0.1:{port}/u/{token}/");
    // Only rewrite HLS playlists line-by-line; leave MPD XML namespaces untouched
    // because MPD segments resolve cleanly relative to /p/<token>/index.mpd!
    if upstream_url.to_ascii_lowercase().contains(".m3u8") {
        if let Ok(base) = Url::parse(upstream_url) {
            let mut fixed = String::with_capacity(body.len() + 256);
            for line in body.lines() {
                let t = line.trim();
                if !t.is_empty() && !t.starts_with('#') {
                    let abs = if t.starts_with("http://") || t.starts_with("https://") {
                        t.to_string()
                    } else if let Ok(resolved) = base.join(t) {
                        resolved.to_string()
                    } else {
                        t.to_string()
                    };
                    if let Some(rest) = abs.strip_prefix("https://") {
                        fixed.push_str(&format!("{base_proxy_prefix}https/{rest}\n"));
                        continue;
                    } else if let Some(rest) = abs.strip_prefix("http://") {
                        fixed.push_str(&format!("{base_proxy_prefix}http/{rest}\n"));
                        continue;
                    }
                }
                fixed.push_str(line);
                fixed.push('\n');
            }
            return fixed;
        }
    }
    body.to_string()
}

async fn handle_connection(
    stream: TcpStream,
    entries: Arc<RwLock<HashMap<String, StreamEntry>>>,
    client: Client,
    port: u16,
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

    let mut req_headers: Vec<(String, String)> = Vec::new();
    loop {
        let mut line = String::new();
        let n = buf_reader.read_line(&mut line).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            req_headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
        }
    }

    if method == "OPTIONS" {
        let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range, If-Range\r\nConnection: close\r\n\r\n";
        writer.write_all(resp.as_bytes()).await?;
        return Ok(());
    }

    // 1. Subtitles (.srt/.ass -> WebVTT)
    if let Some(token) = path_only.strip_prefix("/sub/").and_then(|s| s.strip_suffix(".vtt")) {
        let entry = entries.read().await.get(token).cloned();
        let Some(entry) = entry else {
            writer.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").await?;
            return Ok(());
        };
        let Some(sub_url) = entry.subtitle_url else {
            writer.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").await?;
            return Ok(());
        };

        let mut req = client.get(&sub_url);
        for (k, v) in &entry.headers {
            req = req.header(k.as_str(), v.as_str());
        }
        let upstream = req.send().await?;
        let text = upstream.text().await.unwrap_or_default();
        let vtt = convert_to_vtt(&text);
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/vtt; charset=utf-8\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
            vtt.len()
        );
        writer.write_all(header.as_bytes()).await?;
        writer.write_all(vtt.as_bytes()).await?;
        return Ok(());
    }

    // 2. Live ffmpeg transmux via local proxy (handles HEVC/MKV/DASH -> H.264/AAC MP4)
    if let Some(token) = path_only
        .strip_prefix("/transmux/")
        .and_then(|s| s.strip_suffix(".mp4"))
    {
        let entry = entries.read().await.get(token).cloned();
        let Some(entry) = entry else {
            writer.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").await?;
            return Ok(());
        };

        if method == "HEAD" {
            let header = "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
            writer.write_all(header.as_bytes()).await?;
            return Ok(());
        }

        let filename = filename_from_url(&entry.url);
        let local_input = format!("http://127.0.0.1:{port}/p/{token}/{filename}");

        let mut cmd = Command::new("ffmpeg");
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

        // Parse optional ?start=SEC for seeking during transmux
        let start_sec = raw_target
            .split('?')
            .nth(1)
            .and_then(|q| {
                q.split('&')
                    .find_map(|kv| kv.strip_prefix("start="))
                    .and_then(|v| v.parse::<f64>().ok())
            })
            .filter(|&s| s > 0.5);

        cmd.arg("-loglevel").arg("error");
        if let Some(sec) = start_sec {
            cmd.arg("-ss").arg(format!("{sec:.2}"));
        }
        cmd.args([
            "-i",
            &local_input,
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-vf",
            "scale='min(1280,iw)':-2",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-tune",
            "zerolatency",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            "23",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "frag_keyframe+empty_moov+default_base_moof",
            "-f",
            "mp4",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

        let mut child = cmd.spawn()?;
        let mut stdout = child.stdout.take().ok_or("ffmpeg stdout missing")?;
        let header = "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
        writer.write_all(header.as_bytes()).await?;

        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = stdout.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            if writer.write_all(&buf[..n]).await.is_err() {
                break;
            }
        }
        let _ = child.kill().await;
        return Ok(());
    }

    // 3. Resolve /p/<token>/<subpath?query> or /u/<token>/<scheme>/<rest?query>
    let resolved: Option<(String, StreamEntry)> = if let Some(rest) = raw_target.strip_prefix("/p/") {
        if let Some((token, rel_path)) = rest.split_once('/') {
            let entry = entries.read().await.get(token).cloned();
            entry.and_then(|e| {
                let base = Url::parse(&e.url).ok()?;
                let base_name = base
                    .path_segments()
                    .and_then(|s| s.last())
                    .unwrap_or("");
                let target_url = if rel_path.split('?').next().unwrap_or("") == base_name
                    && !rel_path.contains('/')
                {
                    e.url.clone()
                } else {
                    base.join(rel_path).ok()?.to_string()
                };
                Some((token.to_string(), StreamEntry { url: target_url, ..e }))
            })
        } else {
            None
        }
    } else if let Some(rest) = raw_target.strip_prefix("/u/") {
        if let Some((token, after_tok)) = rest.split_once('/') {
            let entry = entries.read().await.get(token).cloned();
            entry.and_then(|e| {
                let target_url = if let Some(u) = after_tok.strip_prefix("https/") {
                    format!("https://{u}")
                } else if let Some(u) = after_tok.strip_prefix("http/") {
                    format!("http://{u}")
                } else {
                    return None;
                };
                Some((token.to_string(), StreamEntry { url: target_url, ..e }))
            })
        } else {
            None
        }
    } else {
        None
    };

    let Some((token, entry)) = resolved else {
        writer.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").await?;
        return Ok(());
    };

    let mut req = if method == "HEAD" {
        client.head(&entry.url)
    } else {
        client.get(&entry.url)
    };
    for (k, v) in &entry.headers {
        req = req.header(k.as_str(), v.as_str());
    }
    for (k, v) in &req_headers {
        if k == "range" {
            req = req.header(RANGE, v.as_str());
        } else if k == "if-range" {
            req = req.header(IF_RANGE, v.as_str());
        }
    }

    let upstream = req.send().await?;
    let status = upstream.status();
    let reason = status.canonical_reason().unwrap_or("OK");
    let upstream_ct = upstream
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let content_type = infer_mime(&entry.url, upstream_ct.as_deref());

    let is_manifest = content_type.contains("dash+xml") || content_type.contains("mpegurl");
    if is_manifest && method != "HEAD" {
        let raw_text = upstream.text().await.unwrap_or_default();
        let rewritten = rewrite_manifest(&raw_text, port, &token, &entry.url);
        let header_str = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
            status.as_u16(),
            reason,
            content_type,
            rewritten.len()
        );
        writer.write_all(header_str.as_bytes()).await?;
        writer.write_all(rewritten.as_bytes()).await?;
        return Ok(());
    }

    let content_len = upstream
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let content_range = upstream
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let accept_ranges = upstream
        .headers()
        .get(ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("bytes")
        .to_string();

    let mut header_str = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nAccept-Ranges: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n",
        status.as_u16(),
        reason,
        content_type,
        accept_ranges
    );
    if let Some(len) = content_len {
        header_str.push_str(&format!("Content-Length: {len}\r\n"));
    }
    if let Some(cr) = content_range {
        header_str.push_str(&format!("Content-Range: {cr}\r\n"));
    }
    header_str.push_str("\r\n");

    writer.write_all(header_str.as_bytes()).await?;
    if method == "HEAD" {
        return Ok(());
    }

    let mut stream = upstream.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk?;
        if writer.write_all(&bytes).await.is_err() {
            break;
        }
    }
    Ok(())
}

fn convert_to_vtt(raw: &str) -> String {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.starts_with("WEBVTT") {
        return trimmed.to_string();
    }
    let mut out = String::from("WEBVTT\n\n");
    for line in trimmed.lines() {
        let l = line.trim_end_matches('\r');
        if l.contains("-->") {
            out.push_str(&l.replace(',', "."));
        } else {
            out.push_str(l);
        }
        out.push('\n');
    }
    out
}

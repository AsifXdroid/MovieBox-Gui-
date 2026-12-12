use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
pub enum ProviderKind {
    #[default]
    #[serde(rename = "moviebox", alias = "movie_box")]
    MovieBox,
    #[serde(rename = "fourkhdhub", alias = "four_k_hd_hub", alias = "4khdhub")]
    FourKHdHub,
    #[serde(rename = "bdix_circleftp", alias = "bdix_circle_ftp")]
    BdixCircleFtp,
    #[serde(rename = "bdix_dhakaflix", alias = "bdix_dhaka_flix")]
    BdixDhakaFlix,
    #[serde(rename = "addons", alias = "addon")]
    Addons,
    #[serde(rename = "dramachi")]
    Dramachi,
}

impl ProviderKind {
    pub const ENABLED: [Self; 5] = [
        Self::MovieBox,
        Self::FourKHdHub,
        Self::Dramachi,
        Self::BdixCircleFtp,
        Self::BdixDhakaFlix,
    ];

    pub const fn cache_key(self) -> &'static str {
        match self {
            Self::MovieBox => "moviebox",
            Self::FourKHdHub => "fourkhdhub",
            Self::BdixCircleFtp => "bdix_circleftp",
            Self::BdixDhakaFlix => "bdix_dhakaflix",
            Self::Addons => "addons",
            Self::Dramachi => "dramachi",
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::MovieBox => "MovieBox",
            Self::FourKHdHub => "4KHDHub",
            Self::BdixCircleFtp => "CircleFTP (BDIX)",
            Self::BdixDhakaFlix => "DhakaFlix (BDIX)",
            Self::Addons => "Addons",
            Self::Dramachi => "Dramachi",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "moviebox" => Some(Self::MovieBox),
            "4khdhub" | "fourkhdhub" => Some(Self::FourKHdHub),
            "bdix_circleftp" | "circleftp (bdix)" => Some(Self::BdixCircleFtp),
            "bdix_dhakaflix" | "dhakaflix (bdix)" => Some(Self::BdixDhakaFlix),
            "addons" | "addon" => Some(Self::Addons),
            "dramachi" => Some(Self::Dramachi),
            _ => None,
        }
    }

    pub const fn is_bdix(self) -> bool {
        matches!(self, Self::BdixCircleFtp | Self::BdixDhakaFlix)
    }
}

impl fmt::Display for ProviderKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.label())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ProviderMediaId {
    pub provider: ProviderKind,
    pub value: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequestContext {
    pub provider: ProviderKind,
    pub generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaType {
    Movie,
    Series,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CatalogItem {
    pub id: ProviderMediaId,
    pub title: String,
    pub media_type: MediaType,
    pub year: Option<String>,
    pub poster_url: Option<String>,
    pub season_count: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Episode {
    pub season: usize,
    pub number: usize,
    pub title: Option<String>,
    pub overview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Season {
    pub number: usize,
    pub episodes: Vec<Episode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioTrackOption {
    pub subject_id: String,
    pub language: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MediaDetails {
    pub id: ProviderMediaId,
    pub title: String,
    pub media_type: MediaType,
    pub year: Option<String>,
    pub description: Option<String>,
    pub tagline: Option<String>,
    pub imdb_rating: Option<String>,
    pub director: Option<String>,
    pub stars: Option<String>,
    pub prints: Option<String>,
    pub audios: Option<String>,
    pub poster_url: Option<String>,
    pub duration: Option<String>,
    pub genres: Vec<String>,
    pub seasons: Vec<Season>,
    pub dubs: Vec<AudioTrackOption>,
}

impl MediaDetails {
    pub fn is_series(&self) -> bool {
        self.media_type == MediaType::Series || !self.seasons.is_empty()
    }

    pub fn has_languages(&self) -> bool {
        self.dubs.len() > 1
    }

    pub fn cover_url(&self) -> Option<&str> {
        self.poster_url.as_deref()
    }

    pub fn sibling_ids(&self) -> Vec<String> {
        let mut ids = vec![self.id.value.clone()];
        ids.extend(self.dubs.iter().map(|dub| dub.subject_id.clone()));
        ids.retain(|s| !s.is_empty());
        ids.sort();
        ids.dedup();
        ids
    }

    pub fn from_search_result(
        item: &crate::models::SearchResult,
        preview: Option<&MediaDetails>,
    ) -> Self {
        if let Some(p) = preview.filter(|p| p.id.value == item.id && p.id.provider == item.provider)
        {
            let mut details = p.clone();
            if details.title.trim().is_empty() {
                details.title = item.title.clone();
            }
            if details.year.is_none() && !item.release_year.trim().is_empty() {
                details.year = Some(item.release_year.clone());
            }
            if details.poster_url.is_none() {
                details.poster_url = item.cover_url.clone();
            }
            details
        } else {
            MediaDetails {
                id: ProviderMediaId {
                    provider: item.provider,
                    value: item.id.clone(),
                },
                title: item.title.clone(),
                media_type: if item.stype == 2 {
                    MediaType::Series
                } else {
                    MediaType::Movie
                },
                year: if !item.release_year.trim().is_empty() {
                    Some(item.release_year.clone())
                } else {
                    None
                },
                description: None,
                tagline: None,
                imdb_rating: None,
                director: None,
                stars: None,
                prints: None,
                audios: None,
                poster_url: item.cover_url.clone(),
                duration: None,
                genres: vec![],
                seasons: vec![],
                dubs: vec![],
            }
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolutionIntent {
    Playback,
    Download,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceMirror {
    pub label: String,
    pub resolver_url: String,
    pub headers: Vec<(String, String)>,
    pub direct_file: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubtitleOption {
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Release {
    pub provider: ProviderKind,
    pub filename: String,
    pub quality: Option<String>,
    pub codec: Option<String>,
    pub language: Option<String>,
    pub size_bytes: Option<u64>,
    pub season: Option<usize>,
    pub episode: Option<usize>,
    pub mirrors: Vec<SourceMirror>,
    #[serde(default)]
    pub resource_id: Option<String>,
    /// File index inside a multi-file torrent (Torrentio `fileIdx`).
    /// Carried to the torrent engine so a season pack plays/downloads
    /// the chosen episode, not the largest file.
    #[serde(default)]
    pub file_idx: Option<usize>,
    /// Torrent seeder count when the source reports it (Torrentio
    /// title). None = unknown, never invented.
    #[serde(default)]
    pub seeders: Option<u32>,
}
impl Release {
    pub fn is_multi_resolution(&self) -> bool {
        self.quality
            .as_deref()
            .is_some_and(|q| q.eq_ignore_ascii_case("multi") || q.eq_ignore_ascii_case("multi-res"))
    }

    pub fn resolution_u64(&self) -> u64 {
        self.quality
            .as_deref()
            .and_then(|q| {
                let trimmed = q.trim();
                if trimmed.eq_ignore_ascii_case("4k") || trimmed.eq_ignore_ascii_case("uhd") {
                    return Some(2160);
                }
                trimmed.trim_end_matches(['p', 'P']).parse::<u64>().ok()
            })
            .unwrap_or(1080)
    }

    pub fn resolution_i64(&self) -> i64 {
        if self.is_multi_resolution() {
            -1
        } else {
            self.resolution_u64() as i64
        }
    }
    pub fn source_label(&self) -> &str {
        self.mirrors
            .first()
            .map(|m| m.label.as_str())
            .unwrap_or_else(|| match self.provider {
                ProviderKind::FourKHdHub => "4KHDHub",
                ProviderKind::BdixCircleFtp => "CircleFTP",
                ProviderKind::BdixDhakaFlix => "DhakaFlix",
                ProviderKind::Addons => "Addon",
                ProviderKind::Dramachi => "Dramachi",
                ProviderKind::MovieBox => "Direct",
            })
    }

    pub fn direct_url(&self) -> Option<&str> {
        self.mirrors.first().map(|m| m.resolver_url.as_str())
    }

    /// True when this release is a capped MovieBox preview (a ~15-minute
    /// `/preview/` DASH stream). The backend tags such releases with
    /// `" [Preview]"` in the filename and mirror labels (see
    /// `providers/moviebox/adapt.rs`), so all three signals count here.
    /// This is the single definition of "preview" — the MovieBox sort, the
    /// `play_media` quality options and the frontend auto-pick / warning
    /// all use it, so "preview" can never again mean different things in
    /// different places.
    pub fn is_preview(&self) -> bool {
        self.direct_url()
            .is_some_and(|u| u.to_ascii_lowercase().contains("/preview/"))
            || self.filename.contains("[Preview]")
            || self.mirrors.iter().any(|m| m.label.contains("[Preview]"))
    }

    /// True when this release is a full-length stream (i.e. not a preview).
    pub fn is_full_length(&self) -> bool {
        !self.is_preview()
    }

    /// True when this release is a torrent (magnet) stream: its mirror URL
    /// is a `magnet:` URI and/or its mirror label carries `[Torrent]`.
    /// Such releases must NEVER be handed to ExoPlayer/MPV/VLC — they play
    /// only via an external torrent app (`open_magnet`) or, with a debrid
    /// key configured, as the HTTP links Torrentio returns instead.
    /// This is the single definition of "torrent" — the `play_media`
    /// quality-options loop, the frontend Play button and the TUI all use
    /// it, so a magnet can never again silently reach a player.
    pub fn is_torrent(&self) -> bool {
        self.direct_url()
            .is_some_and(|u| u.starts_with("magnet:"))
            || self
                .mirrors
                .iter()
                .any(|m| m.label.contains("[Torrent]"))
    }
}

/// Small set of well-known public trackers. Torrentio magnets carry
/// only hash+name, so peer discovery leans entirely on DHT; appending
/// trackers finds peers faster and more reliably. No-op when the
/// magnet already has trackers.
pub fn append_public_trackers(magnet: &str) -> String {
    if !magnet.starts_with("magnet:?") || magnet.contains("&tr=") || magnet.contains("?tr=") {
        return magnet.to_string();
    }
    const TRACKERS: &[&str] = &[
        "udp://tracker.opentrackr.org:1337/announce",
        "udp://open.tracker.cl:1337/announce",
        "udp://tracker.openbittorrent.com:6969/announce",
        "udp://exodus.desync.com:6969/announce",
        "udp://tracker.torrent.eu.org:451/announce",
    ];
    let mut out = magnet.to_string();
    for tracker in TRACKERS {
        out.push_str("&tr=");
        out.push_str(
            &percent_encoding::utf8_percent_encode(tracker, percent_encoding::NON_ALPHANUMERIC)
                .to_string(),
        );
    }
    out
}

/// Why the switcher left the preferred provider (design Part 3 §1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SwitchReason {
    /// Every release on the preferred provider is a capped preview.
    PreviewOnly,
    /// The preferred provider returned no streams for this episode.
    NoStreams,
    /// The preferred provider errored (network / rate-limit / timeout) — it
    /// is unreachable, not missing, so the switch is a fallback, not a
    /// verdict that the title is absent there.
    PreferredUnreachable,
}

/// One provider's match for a title, with the releases that prove it is
/// playable. Serialised to the frontend for the "Also available on" drawer
/// and the inline ambiguous-match confirm.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SwitchCandidate {
    pub provider: ProviderKind,
    pub details: MediaDetails,
    pub releases: Vec<Release>,
    pub confidence: f32,
}

/// Structured "no provider has it" outcome (design Part 3 §6). `checked` is
/// every provider actually searched; `unreachable` is providers that errored
/// (network / rate-limit / timeout — never treated as "missing"); `unchecked`
/// is providers the ~12 s budget ran out before trying.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoProviderInfo {
    pub checked: Vec<ProviderKind>,
    pub preview_only: bool,
    pub unreachable: Vec<ProviderKind>,
    #[serde(default)]
    pub unchecked: Vec<ProviderKind>,
}

/// Outcome of `MovieBoxService::resolve_playable_source`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SwitchOutcome {
    /// The preferred provider has a full-length release — stay, no switch.
    Stayed { releases: Vec<Release> },
    /// Confident match (≥ 0.90) on another provider — auto-switched.
    Switched {
        candidate: SwitchCandidate,
        reason: SwitchReason,
        alternatives: Vec<SwitchCandidate>,
    },
    /// Best match is 0.70–0.89 — never auto-play; the frontend asks once
    /// inline and plays only on confirmation.
    NeedsConfirmation {
        candidate: SwitchCandidate,
        alternatives: Vec<SwitchCandidate>,
    },
    /// No provider has a playable full-length copy.
    NotFound {
        info: NoProviderInfo,
        /// The preferred provider's releases when they exist but are all
        /// previews — the frontend offers "Play the 15-min preview anyway"
        /// (and a full-480p download where one exists) from these.
        preview_releases: Vec<Release>,
    },
}

impl SwitchOutcome {
    /// Releases to show / play for this outcome, if any.
    pub fn releases(&self) -> &[Release] {
        match self {
            Self::Stayed { releases } => releases,
            Self::Switched { candidate, .. } => &candidate.releases,
            Self::NeedsConfirmation { .. } => &[],
            Self::NotFound { preview_releases, .. } => preview_releases,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlaybackSource {
    pub provider: ProviderKind,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub subtitle: Option<String>,
    pub source_label: String,
    #[serde(default)]
    pub max_height: Option<u64>,
}

impl PlaybackSource {
    pub fn bare(provider: ProviderKind, url: impl Into<String>, subtitle: Option<String>) -> Self {
        Self {
            provider,
            url: url.into(),
            headers: Vec::new(),
            subtitle,
            source_label: provider.label().to_string(),
            max_height: None,
        }
    }
}
#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProviderError {
    #[error("Network connection failed: {0}")]
    Network(String),
    #[error("Rate limited by provider")]
    RateLimited(Option<u64>),
    #[error("Item not found on provider")]
    NotFound,
    #[error("Failed to parse response: {0}")]
    Parsing(String),
    #[error("Provider is temporarily unavailable: {0}")]
    Unavailable(String),
}

impl ProviderError {
    pub fn user_message(&self, provider: ProviderKind) -> String {
        let label = match provider {
            ProviderKind::BdixCircleFtp => "CircleFTP",
            ProviderKind::BdixDhakaFlix => "DhakaFlix",
            _ => provider.label(),
        };

        match self {
            Self::Network(msg) => {
                if provider.is_bdix() {
                    format!("{label} unreachable: requires BDIX network.")
                } else {
                    let lower = msg.to_ascii_lowercase();
                    if lower.contains("timed out") || lower.contains("timeout") {
                        format!("{label} timed out.")
                    } else {
                        format!("Cannot reach {label}.")
                    }
                }
            }
            Self::RateLimited(secs) => match secs {
                Some(s) => format!("Rate limited. Wait {s}s."),
                None => "Rate limited. Try later.".to_string(),
            },
            Self::NotFound => "No results found.".to_string(),
            Self::Parsing(_) => format!("{label} parse error."),
            Self::Unavailable(msg) => {
                let trimmed = msg.trim();
                if let Some(status) = trimmed.strip_prefix("HTTP status ") {
                    format!("{label} error ({status}).")
                } else if trimmed.is_empty() {
                    format!("{label} unavailable.")
                } else {
                    format!("{label} unavailable: {trimmed}")
                }
            }
        }
    }
}

impl From<String> for ProviderError {
    fn from(msg: String) -> Self {
        Self::Unavailable(msg)
    }
}

impl From<&str> for ProviderError {
    fn from(msg: &str) -> Self {
        Self::Unavailable(msg.to_string())
    }
}

pub fn strip_emojis(input: &str) -> String {
    input
        .chars()
        .filter(|&c| {
            let u = c as u32;
            !((0x1F000..=0x1FAFF).contains(&u)
                || (0x2600..=0x27BF).contains(&u)
                || (0x2300..=0x23FF).contains(&u)
                || (0x2B00..=0x2BFF).contains(&u)
                || (0xFE00..=0xFE0F).contains(&u)
                || u == 0x200D)
        })
        .collect::<String>()
}

pub fn clean_stream_text(input: &str) -> String {
    let without_emojis = strip_emojis(input);
    let mut cleaned = String::new();
    let mut last_was_space = false;
    for c in without_emojis.chars() {
        if c.is_whitespace() {
            if !last_was_space && !cleaned.is_empty() {
                cleaned.push(' ');
                last_was_space = true;
            }
        } else {
            cleaned.push(c);
            last_was_space = false;
        }
    }
    cleaned.trim().to_string()
}

pub fn extract_4digit_year(raw: &str) -> String {
    raw.as_bytes()
        .windows(4)
        .find(|window| window.iter().all(u8::is_ascii_digit) && matches!(window[0], b'1' | b'2'))
        .and_then(|window| std::str::from_utf8(window).ok())
        .map(str::to_string)
        .unwrap_or_default()
}

pub fn parse_size_bytes(text: &str) -> Option<u64> {
    let parts: Vec<&str> = text.split_whitespace().collect();
    for i in 0..parts.len() {
        let clean = parts[i].trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.');
        if let Ok(num) = clean.parse::<f64>()
            && i + 1 < parts.len()
        {
            let unit = parts[i + 1]
                .trim_matches(|c: char| !c.is_ascii_alphabetic())
                .to_ascii_uppercase();
            match unit.as_str() {
                "TB" | "TIB" | "T" => return Some((num * 1_099_511_627_776.0) as u64),
                "GB" | "GIB" | "G" => return Some((num * 1_073_741_824.0) as u64),
                "MB" | "MIB" | "M" => return Some((num * 1_048_576.0) as u64),
                "KB" | "KIB" | "K" => return Some((num * 1_024.0) as u64),
                _ => {}
            }
        }
        let upper = clean.to_ascii_uppercase();
        for (suffix, multiplier) in [
            ("TIB", 1_099_511_627_776.0),
            ("TB", 1_099_511_627_776.0),
            ("GIB", 1_073_741_824.0),
            ("GB", 1_073_741_824.0),
            ("MIB", 1_048_576.0),
            ("MB", 1_048_576.0),
            ("KIB", 1_024.0),
            ("KB", 1_024.0),
        ] {
            if let Some(num_str) = upper.strip_suffix(suffix)
                && let Ok(num) = num_str.parse::<f64>()
            {
                return Some((num * multiplier) as u64);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_release_resolution_parsing() {
        let make_release = |q: Option<&str>| Release {
            provider: ProviderKind::BdixCircleFtp,
            filename: "Test.mkv".to_string(),
            quality: q.map(|s| s.to_string()),
            codec: None,
            language: None,
            size_bytes: None,
            season: None,
            episode: None,
            mirrors: Vec::new(),
            resource_id: None,
            file_idx: None,
            seeders: None,
        };

        assert_eq!(make_release(Some("4K")).resolution_u64(), 2160);
        assert_eq!(make_release(Some("4k")).resolution_u64(), 2160);
        assert_eq!(make_release(Some("2160p")).resolution_u64(), 2160);
        assert_eq!(make_release(Some("1080p")).resolution_u64(), 1080);
        assert_eq!(make_release(None).resolution_u64(), 1080);
    }

    #[test]
    fn test_release_is_preview() {
        let make_release = |filename: &str, url: Option<&str>, label: Option<&str>| Release {
            provider: ProviderKind::MovieBox,
            filename: filename.to_string(),
            quality: Some("1080p".to_string()),
            codec: None,
            language: None,
            size_bytes: None,
            season: None,
            episode: None,
            mirrors: url
                .map(|u| SourceMirror {
                    label: label.unwrap_or("Direct").to_string(),
                    resolver_url: u.to_string(),
                    headers: Vec::new(),
                    direct_file: false,
                })
                .into_iter()
                .collect(),
            resource_id: None,
            file_idx: None,
            seeders: None,
        };

        // Preview DASH URL.
        let preview_url = make_release(
            "Tenet 2020 1080p.mkv",
            Some("https://cdn.example.com/preview/abc/index.mpd"),
            None,
        );
        assert!(preview_url.is_preview());
        assert!(!preview_url.is_full_length());

        // /PREVIEW/ matches case-insensitively.
        let preview_upper = make_release(
            "Tenet 2020 1080p.mkv",
            Some("https://cdn.example.com/PREVIEW/abc/index.mpd"),
            None,
        );
        assert!(preview_upper.is_preview());

        // [Preview] tag in the filename (backend tagging in adapt.rs).
        let preview_name = make_release(
            "Tenet 2020 1080p [Preview].mkv",
            Some("https://cdn.example.com/low/abc.mp4"),
            None,
        );
        assert!(preview_name.is_preview());

        // [Preview] tag on a mirror label (adapt.rs tags those too).
        let preview_label = make_release(
            "Tenet 2020 1080p.mkv",
            Some("https://cdn.example.com/low/abc.mp4"),
            Some("CDN 1080p [Preview]"),
        );
        assert!(preview_label.is_preview());

        // Plain full-length stream.
        let full = make_release(
            "Tenet 2020 480p.mp4",
            Some("https://cdn.example.com/low/abc.mp4"),
            None,
        );
        assert!(!full.is_preview());
        assert!(full.is_full_length());

        // Multi-resolution release: preview status is independent of quality.
        let multi_preview = Release {
            quality: Some("multi".to_string()),
            ..make_release(
                "Tenet 2020 [Preview].mkv",
                Some("https://cdn.example.com/preview/abc/index.mpd"),
                None,
            )
        };
        assert!(multi_preview.is_multi_resolution());
        assert!(multi_preview.is_preview());
        let multi_full = Release {
            quality: Some("multi".to_string()),
            ..make_release(
                "Tenet 2020.mkv",
                Some("https://cdn.example.com/low/abc.mp4"),
                None,
            )
        };
        assert!(multi_full.is_multi_resolution());
        assert!(multi_full.is_full_length());
    }

    #[test]
    fn test_provider_error_user_message_concise() {
        let bdix_net_err = ProviderError::Network("tcp connect error: operation timed out".into());
        assert_eq!(
            bdix_net_err.user_message(ProviderKind::BdixCircleFtp),
            "CircleFTP unreachable: requires BDIX network."
        );
        assert_eq!(
            bdix_net_err.user_message(ProviderKind::BdixDhakaFlix),
            "DhakaFlix unreachable: requires BDIX network."
        );

        let timeout_err = ProviderError::Network("operation timed out".into());
        assert_eq!(
            timeout_err.user_message(ProviderKind::MovieBox),
            "MovieBox timed out."
        );

        let connect_err = ProviderError::Network("dns lookup failed".into());
        assert_eq!(
            connect_err.user_message(ProviderKind::FourKHdHub),
            "Cannot reach 4KHDHub."
        );

        let rate_limit = ProviderError::RateLimited(Some(30));
        assert_eq!(
            rate_limit.user_message(ProviderKind::MovieBox),
            "Rate limited. Wait 30s."
        );

        let not_found = ProviderError::NotFound;
        assert_eq!(
            not_found.user_message(ProviderKind::MovieBox),
            "No results found."
        );

        let http_status = ProviderError::Unavailable("HTTP status 502".into());
        assert_eq!(
            http_status.user_message(ProviderKind::FourKHdHub),
            "4KHDHub error (502)."
        );
    }

    #[test]
    fn test_parse_size_bytes_formats_and_units() {
        assert_eq!(parse_size_bytes("1.5 GB"), Some(1_610_612_736));
        assert_eq!(parse_size_bytes("2 GiB"), Some(2_147_483_648));
        assert_eq!(parse_size_bytes("450MB"), Some(471_859_200));
        assert_eq!(parse_size_bytes("512 KB"), Some(524_288));
        assert_eq!(parse_size_bytes("1 TB"), Some(1_099_511_627_776));
        assert_eq!(parse_size_bytes("💾 2.25 GB ⚡"), Some(2_415_919_104));
        assert_eq!(parse_size_bytes("No size here"), None);
        assert_eq!(parse_size_bytes(""), None);
    }

    #[test]
    fn test_media_details_sibling_ids_deduplicates_and_sorts() {
        let details = MediaDetails {
            id: ProviderMediaId {
                provider: ProviderKind::MovieBox,
                value: "sub_main".to_string(),
            },
            title: "Test".to_string(),
            media_type: MediaType::Series,
            year: None,
            description: None,
            tagline: None,
            imdb_rating: None,
            director: None,
            stars: None,
            prints: None,
            audios: None,
            poster_url: None,
            duration: None,
            genres: vec![],
            seasons: vec![],
            dubs: vec![
                AudioTrackOption {
                    subject_id: "sub_hi".to_string(),
                    language: "Hindi".to_string(),
                    label: "Hindi".to_string(),
                },
                AudioTrackOption {
                    subject_id: "sub_main".to_string(),
                    language: "English".to_string(),
                    label: "English".to_string(),
                },
                AudioTrackOption {
                    subject_id: String::new(),
                    language: "Empty".to_string(),
                    label: "Empty".to_string(),
                },
            ],
        };
        assert_eq!(
            details.sibling_ids(),
            vec!["sub_hi".to_string(), "sub_main".to_string()]
        );
    }
}

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::models::BrowseMetrics;
use crate::providers::Provider;
use crate::providers::ReleaseProvider;
use crate::providers::bdix::circleftp::CircleFtpClient;
use crate::providers::bdix::dhakaflix::client::DhakaFlixClient;
use crate::providers::fourkhdhub::FourKHdHubClient;
use crate::providers::matcher::{
    ASK_THRESHOLD, AUTO_SWITCH_THRESHOLD, match_cache_key, negative_cache_key, normalize_title,
    score_candidate,
};
use crate::providers::models::{
    CatalogItem, MediaDetails, MediaType, NoProviderInfo, ProviderError, ProviderKind, Release,
    SwitchCandidate, SwitchOutcome, SwitchReason,
};
use crate::providers::moviebox::client::MovieBoxClient;

#[derive(Clone)]
pub struct MovieBoxService {
    pub client: MovieBoxClient,
    pub fourk_client: Option<FourKHdHubClient>,
    pub circleftp_client: CircleFtpClient,
    pub dhakaflix_client: DhakaFlixClient,
    pub addon_client: crate::providers::addons::AddonClient,
    pub dramachi_client: crate::providers::dramachi::DramachiClient,
    pub http_client: reqwest::Client,
    /// Match cache (design §7d): normalised title|year|type →
    /// (provider, provider id, confidence). TTL 24 h. A cached match is
    /// always re-verified (details + streams) before it is used, so a stale
    /// entry costs one round-trip, never a wrong play.
    /// In-memory maps, not the file typed-cache helpers: those helpers are
    /// one file per (provider, id, S/E) and don't fit a title-keyed lookup
    /// with a TTL sweep.
    match_cache: Arc<Mutex<HashMap<String, MatchCacheEntry>>>,
    /// Negative cache (design §7d): normalised title|year|type|provider →
    /// "no title match here". TTL 15 min — short, so a catalog that gains
    /// the title is re-found quickly. Only set when the *search* yields no
    /// passing candidate (title-level); never for a missing episode or an
    /// empty stream list, which are per-episode facts the key can't express.
    /// A preview-only verdict is never cached beyond this TTL.
    negative_cache: Arc<Mutex<HashMap<String, Instant>>>,
}

#[derive(Clone)]
struct MatchCacheEntry {
    provider: ProviderKind,
    subject_id: String,
    confidence: f32,
    inserted: Instant,
}

/// Per-provider timeouts (design §7d) and the overall switch budget.
const SEARCH_TIMEOUT: Duration = Duration::from_secs(5);
const DETAILS_TIMEOUT: Duration = Duration::from_secs(5);
const STREAMS_TIMEOUT: Duration = Duration::from_secs(8);
const SWITCH_BUDGET: Duration = Duration::from_secs(12);
const MATCH_CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(15 * 60);

/// Progress events from the switch walk, so the UI can show the §4
/// sequence live: first the trigger ("Only a 15-min preview on MovieBox —
/// checking other providers…"), then each provider as it is tried
/// ("Checking Dramachi…").
#[derive(Debug, Clone, Copy)]
pub enum SwitchProgress {
    /// §1 fired on the preferred provider — a switch is being attempted.
    Trigger { reason: SwitchReason },
    /// A fallback provider is being tried now.
    Trying(ProviderKind),
}

/// Progress callback for the switch walk.
pub type SwitchProgressCallback = Arc<dyn Fn(SwitchProgress) + Send + Sync>;

/// True when a provider error means "unreachable", not "missing".
/// Network / rate-limit / unavailable / timeout are never treated as the
/// title being absent — those go in `NoProviderInfo.unreachable` (§6).
fn is_unreachable_error(err: &ProviderError) -> bool {
    !matches!(err, ProviderError::NotFound)
}

impl Default for MovieBoxService {
    fn default() -> Self {
        Self::new()
    }
}

fn search_provider_priority(provider: ProviderKind) -> usize {
    match provider {
        ProviderKind::MovieBox => 0,
        ProviderKind::Addons => 1,
        ProviderKind::Dramachi => 2,
        ProviderKind::FourKHdHub => 3,
        ProviderKind::BdixCircleFtp | ProviderKind::BdixDhakaFlix => 4,
    }
}

fn catalog_year(item: &CatalogItem) -> Option<i32> {
    item.year.as_deref().and_then(|year| {
        year.chars().collect::<Vec<_>>().windows(4).find_map(|w| {
            let text: String = w.iter().collect();
            text.parse::<i32>()
                .ok()
                .filter(|y| (1900..=2100).contains(y))
        })
    })
}

/// Merge per-provider search hits into one ranked list. Same normalised
/// title + type + compatible year is one card (provider count boosts it:
/// a title found everywhere is the one the user meant); the card keeps
/// the richest metadata (poster/year/seasons filled from any provider).
fn merge_search_results(
    query: &str,
    grouped: Vec<(ProviderKind, Vec<CatalogItem>)>,
) -> Vec<CatalogItem> {
    struct Entry {
        item: CatalogItem,
        providers: Vec<ProviderKind>,
        first_index: usize,
    }
    let mut entries: Vec<Entry> = Vec::new();
    let mut index = 0usize;
    for (provider, items) in grouped {
        for item in items {
            let norm = normalize_title(&item.title);
            let year = catalog_year(&item);
            let existing = entries.iter_mut().find(|entry| {
                normalize_title(&entry.item.title) == norm
                    && entry.item.media_type == item.media_type
                    && match (catalog_year(&entry.item), year) {
                        (Some(a), Some(b)) => a == b,
                        _ => true,
                    }
            });
            match existing {
                Some(entry) => {
                    if !entry.providers.contains(&provider) {
                        entry.providers.push(provider);
                    }
                    if search_provider_priority(provider)
                        < search_provider_priority(entry.item.id.provider)
                    {
                        let poster = entry.item.poster_url.take();
                        let old_year = entry.item.year.take();
                        let seasons = entry.item.season_count;
                        entry.item = item;
                        if entry.item.poster_url.is_none() {
                            entry.item.poster_url = poster;
                        }
                        if entry.item.year.is_none() {
                            entry.item.year = old_year;
                        }
                        if entry.item.season_count.is_none() {
                            entry.item.season_count = seasons;
                        }
                    } else {
                        if entry.item.poster_url.is_none() {
                            entry.item.poster_url = item.poster_url;
                        }
                        if entry.item.year.is_none() {
                            entry.item.year = item.year;
                        }
                        if entry.item.season_count.is_none() {
                            entry.item.season_count = item.season_count;
                        }
                    }
                }
                None => entries.push(Entry {
                    item,
                    providers: vec![provider],
                    first_index: index,
                }),
            }
            index += 1;
        }
    }
    let norm_query = normalize_title(query);
    let match_rank = |item: &CatalogItem| {
        let norm = normalize_title(&item.title);
        if norm == norm_query {
            0
        } else if norm.starts_with(&norm_query) {
            1
        } else if norm.contains(&norm_query) {
            2
        } else {
            3
        }
    };
    entries.sort_by(|a, b| {
        match_rank(&a.item)
            .cmp(&match_rank(&b.item))
            .then_with(|| b.providers.len().cmp(&a.providers.len()))
            .then_with(|| catalog_year(&b.item).cmp(&catalog_year(&a.item)))
            .then_with(|| a.first_index.cmp(&b.first_index))
    });
    entries.into_iter().map(|entry| entry.item).collect()
}

/// Merge per-provider browse catalogs into one balanced feed: providers
/// are interleaved round-robin (one card each per cycle) so no single
/// provider dominates, and the same title+type+compatible year from
/// several providers collapses into one card at its earliest slot,
/// keeping the richest metadata. Opening the card loads every source.
fn merge_browse_results(grouped: Vec<(ProviderKind, Vec<CatalogItem>)>) -> Vec<CatalogItem> {
    struct Entry {
        item: CatalogItem,
        slot: usize,
    }
    let mut entries: Vec<Entry> = Vec::new();
    let max_len = grouped.iter().map(|(_, items)| items.len()).max().unwrap_or(0);
    let mut slot = 0usize;
    for index in 0..max_len {
        for (_, items) in &grouped {
            let Some(item) = items.get(index) else {
                continue;
            };
            let norm = normalize_title(&item.title);
            let year = catalog_year(item);
            let existing = entries.iter_mut().find(|entry| {
                normalize_title(&entry.item.title) == norm
                    && entry.item.media_type == item.media_type
                    && match (catalog_year(&entry.item), year) {
                        (Some(a), Some(b)) => a == b,
                        _ => true,
                    }
            });
            match existing {
                Some(entry) => {
                    if search_provider_priority(item.id.provider)
                        < search_provider_priority(entry.item.id.provider)
                    {
                        let poster = entry.item.poster_url.take();
                        let old_year = entry.item.year.take();
                        let seasons = entry.item.season_count;
                        entry.item = item.clone();
                        if entry.item.poster_url.is_none() {
                            entry.item.poster_url = poster;
                        }
                        if entry.item.year.is_none() {
                            entry.item.year = old_year;
                        }
                        if entry.item.season_count.is_none() {
                            entry.item.season_count = seasons;
                        }
                    } else {
                        if entry.item.poster_url.is_none() {
                            entry.item.poster_url = item.poster_url.clone();
                        }
                        if entry.item.year.is_none() {
                            entry.item.year = item.year.clone();
                        }
                        if entry.item.season_count.is_none() {
                            entry.item.season_count = item.season_count;
                        }
                    }
                }
                None => entries.push(Entry {
                    item: item.clone(),
                    slot,
                }),
            }
            slot += 1;
        }
    }
    entries.sort_by_key(|entry| entry.slot);
    entries.into_iter().map(|entry| entry.item).collect()
}

impl MovieBoxService {
    pub fn new() -> Self {
        let http_client = crate::net::http_client_builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .unwrap_or_default();

        Self {
            client: MovieBoxClient::new(),
            fourk_client: FourKHdHubClient::new().ok(),
            circleftp_client: CircleFtpClient::new(),
            dhakaflix_client: DhakaFlixClient::new(),
            addon_client: crate::providers::addons::AddonClient::new(),
            dramachi_client: crate::providers::dramachi::DramachiClient::new(),
            http_client,
            match_cache: Arc::new(Mutex::new(HashMap::new())),
            negative_cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn capabilities(&self, provider: ProviderKind) -> crate::providers::ProviderCapabilities {
        match provider {
            ProviderKind::MovieBox => Provider::capabilities(&self.client),
            ProviderKind::FourKHdHub => self
                .fourk_client
                .as_ref()
                .map(Provider::capabilities)
                .unwrap_or_default(),
            ProviderKind::BdixCircleFtp => Provider::capabilities(&self.circleftp_client),
            ProviderKind::BdixDhakaFlix => Provider::capabilities(&self.dhakaflix_client),
            ProviderKind::Addons => Provider::capabilities(&self.addon_client),
            ProviderKind::Dramachi => Provider::capabilities(&self.dramachi_client),
        }
    }

    pub async fn suggest(&self, query: &str) -> Result<Vec<String>, String> {
        let payload = self
            .client
            .suggest(query)
            .await
            .map_err(|e| e.to_string())?;
        Ok(crate::providers::moviebox::adapt::moviebox_suggest_json_to_strings(&payload))
    }

    pub async fn search_typed(
        &self,
        provider: ProviderKind,
        query: &str,
        page: usize,
    ) -> Result<Vec<CatalogItem>, ProviderError> {
        match provider {
            ProviderKind::MovieBox => Provider::search(&self.client, query, page).await,
            ProviderKind::FourKHdHub => {
                let fourk = self.fourk_client.as_ref().ok_or_else(|| {
                    ProviderError::Unavailable("4KHDHub is unavailable".to_string())
                })?;
                Provider::search(fourk, query, page).await
            }
            ProviderKind::BdixCircleFtp => {
                Provider::search(&self.circleftp_client, query, page).await
            }
            ProviderKind::BdixDhakaFlix => {
                Provider::search(&self.dhakaflix_client, query, page).await
            }
            ProviderKind::Addons => Provider::search(&self.addon_client, query, page).await,
            ProviderKind::Dramachi => Provider::search(&self.dramachi_client, query, page).await,
        }
    }

    /// One search across every enabled non-BDIX provider (MovieBox,
    /// 4KHDHub, Dramachi and Stremio addons). Home, Browse and Cmd+K all
    /// call this through `search_media`, so the same query returns the
    /// same merged results everywhere. Providers run in parallel with a
    /// per-provider timeout; one slow/down provider never hides the
    /// others' results. The same title from several providers merges
    /// into one card — opening it loads every source on the detail page.
    pub async fn search_all(
        &self,
        query: &str,
        enabled: &[ProviderKind],
    ) -> Result<Vec<CatalogItem>, ProviderError> {
        let mut providers: Vec<ProviderKind> = Vec::new();
        for provider in enabled {
            if provider.is_bdix() || providers.contains(provider) {
                continue;
            }
            if *provider == ProviderKind::Addons
                && !crate::config::load_addons()
                    .iter()
                    .any(|a| a.enabled && (a.provides_catalog || a.provides_meta))
            {
                continue;
            }
            providers.push(*provider);
        }
        if providers.is_empty() {
            return Ok(Vec::new());
        }
        let searches = providers.iter().copied().map(|provider| async move {
            let result = tokio::time::timeout(
                Duration::from_secs(6),
                self.search_typed(provider, query, 1),
            )
            .await;
            let result = match result {
                Ok(result) => result,
                Err(_) => Err(ProviderError::Network(format!(
                    "{} search timed out",
                    provider.label()
                ))),
            };
            (provider, result)
        });
        let mut grouped: Vec<(ProviderKind, Vec<CatalogItem>)> = Vec::new();
        let mut first_error: Option<ProviderError> = None;
        for (provider, result) in futures::future::join_all(searches).await {
            match result {
                Ok(items) => grouped.push((provider, items)),
                Err(e) => {
                    if first_error.is_none() {
                        first_error = Some(e);
                    }
                }
            }
        }
        if grouped.is_empty() {
            return Err(first_error.unwrap_or_else(|| {
                ProviderError::Unavailable("Search is unavailable".to_string())
            }));
        }
        Ok(merge_search_results(query, grouped))
    }

    pub async fn fetch_addon_catalog(
        &self,
        manifest_url: &str,
        r#type: &str,
        catalog_id: &str,
    ) -> Result<Vec<CatalogItem>, String> {
        let manifest_clone = manifest_url.to_string();
        let type_clone = r#type.to_string();
        let cat_id_clone = catalog_id.to_string();
        if let Ok(Some(cached)) = tokio::task::spawn_blocking(move || {
            crate::cache::get_addon_catalog_cache_typed(&manifest_clone, &type_clone, &cat_id_clone)
        })
        .await
        {
            return Ok(cached);
        }

        let base_url = crate::providers::addons::AddonClient::base_addon_url(manifest_url);
        let metas = self
            .addon_client
            .fetch_catalog(&base_url, r#type, catalog_id, None)
            .await
            .map_err(|e| e.to_string())?;

        let items: Vec<CatalogItem> = metas
            .iter()
            .map(crate::providers::addons::adapter::meta_to_catalog_item)
            .collect();

        let manifest_clone = manifest_url.to_string();
        let type_clone = r#type.to_string();
        let cat_id_clone = catalog_id.to_string();
        let items_clone = items.clone();
        tokio::task::spawn_blocking(move || {
            crate::cache::set_addon_catalog_cache_typed(
                &manifest_clone,
                &type_clone,
                &cat_id_clone,
                &items_clone,
            );
        });
        Ok(items)
    }

    /// Addon catalog with a Stremio extra (e.g. `genre=Animation`,
    /// `skip=50`). The extra is part of the cache key so a genre page
    /// never serves the plain top catalog or vice versa.
    pub async fn fetch_addon_catalog_extra(
        &self,
        manifest_url: &str,
        r#type: &str,
        catalog_id: &str,
        extra: &str,
    ) -> Result<Vec<CatalogItem>, String> {
        let cache_id = format!("{catalog_id}/{extra}");
        let manifest_clone = manifest_url.to_string();
        let type_clone = r#type.to_string();
        let cache_clone = cache_id.clone();
        if let Ok(Some(cached)) = tokio::task::spawn_blocking(move || {
            crate::cache::get_addon_catalog_cache_typed(&manifest_clone, &type_clone, &cache_clone)
        })
        .await
        {
            return Ok(cached);
        }
        let base_url = crate::providers::addons::AddonClient::base_addon_url(manifest_url);
        let metas = self
            .addon_client
            .fetch_catalog(&base_url, r#type, catalog_id, Some(extra))
            .await
            .map_err(|e| e.to_string())?;
        let items: Vec<CatalogItem> = metas
            .iter()
            .map(crate::providers::addons::adapter::meta_to_catalog_item)
            .collect();
        let manifest_clone = manifest_url.to_string();
        let type_clone = r#type.to_string();
        let items_clone = items.clone();
        tokio::task::spawn_blocking(move || {
            crate::cache::set_addon_catalog_cache_typed(
                &manifest_clone,
                &type_clone,
                &cache_id,
                &items_clone,
            );
        });
        Ok(items)
    }

    /// One provider's genuine browse catalog. `anime` selects each
    /// provider's real anime source:
    /// - Dramachi: newest additions filtered on category/content=anime
    /// - 4KHDHub: its /category/anime/ listing
    /// - Addons: Cinemeta top catalog with genre=Animation (verified
    ///   live; Animation genre, so some western animation is included)
    /// - MovieBox: homepage subjects whose own genre says Animation
    ///   (no verified anime tab; empty when none carry the genre)
    async fn provider_browse_catalog(
        &self,
        provider: ProviderKind,
        page: usize,
        anime: bool,
    ) -> Result<Vec<CatalogItem>, ProviderError> {
        match provider {
            ProviderKind::MovieBox => {
                let payload = self
                    .client
                    .get_homepage("2", page)
                    .await
                    .map_err(ProviderError::from)?;
                if anime {
                    Ok(crate::providers::moviebox::adapt::moviebox_homepage_anime_json_to_catalog(&payload))
                } else {
                    Ok(crate::providers::moviebox::adapt::moviebox_homepage_json_to_catalog(&payload).0)
                }
            }
            ProviderKind::FourKHdHub => {
                let fourk = self.fourk_client.as_ref().ok_or_else(|| {
                    ProviderError::Unavailable("4KHDHub is unavailable".to_string())
                })?;
                if anime {
                    fourk.anime_catalog(page).await.map_err(ProviderError::from)
                } else {
                    fourk.latest_catalog(page).await.map_err(ProviderError::from)
                }
            }
            ProviderKind::Dramachi => {
                if anime {
                    self.dramachi_client
                        .anime_catalog(page)
                        .await
                        .map_err(ProviderError::from)
                } else {
                    self.dramachi_client
                        .recent_catalog(page)
                        .await
                        .map_err(ProviderError::from)
                }
            }
            ProviderKind::Addons => {
                let catalog_addons: Vec<_> = crate::config::load_addons()
                    .into_iter()
                    .filter(|a| a.enabled && a.provides_catalog)
                    .collect();
                if catalog_addons.is_empty() {
                    return Err(ProviderError::Unavailable(
                        "No catalog addon enabled".to_string(),
                    ));
                }
                let skip = (page.max(1) - 1) * 50;
                let extra = if anime {
                    if skip > 0 {
                        format!("genre=Animation&skip={skip}")
                    } else {
                        "genre=Animation".to_string()
                    }
                } else if skip > 0 {
                    format!("skip={skip}")
                } else {
                    String::new()
                };
                let mut combined = Vec::new();
                let mut seen = std::collections::HashSet::new();
                for addon in &catalog_addons {
                    for r#type in ["series", "movie"] {
                        let result = if extra.is_empty() {
                            self.fetch_addon_catalog(&addon.manifest_url, r#type, "top")
                                .await
                        } else {
                            self.fetch_addon_catalog_extra(
                                &addon.manifest_url,
                                r#type,
                                "top",
                                &extra,
                            )
                            .await
                        };
                        if let Ok(items) = result {
                            for item in items {
                                if seen.insert(item.id.clone()) {
                                    combined.push(item);
                                }
                            }
                        }
                    }
                }
                if combined.is_empty() {
                    return Err(ProviderError::Unavailable(
                        "Stremio catalog unavailable".to_string(),
                    ));
                }
                Ok(combined)
            }
            ProviderKind::BdixCircleFtp | ProviderKind::BdixDhakaFlix => Err(
                ProviderError::Unavailable("BDIX has no browse catalog".to_string()),
            ),
        }
    }

    /// Merged Browse feed: every enabled provider together, balanced
    /// round-robin, duplicates merged into one card. `anime` selects
    /// each provider's anime source (see provider_browse_catalog).
    /// One slow/down provider never hides the others.
    pub async fn merged_browse_catalog(
        &self,
        enabled: &[ProviderKind],
        page: usize,
        anime: bool,
    ) -> Result<Vec<CatalogItem>, ProviderError> {
        let mut providers: Vec<ProviderKind> = Vec::new();
        for provider in enabled {
            if provider.is_bdix() || providers.contains(provider) {
                continue;
            }
            if *provider == ProviderKind::Addons
                && !crate::config::load_addons()
                    .iter()
                    .any(|a| a.enabled && a.provides_catalog)
            {
                continue;
            }
            providers.push(*provider);
        }
        if providers.is_empty() {
            return Ok(Vec::new());
        }
        // Anime-native first so the feed opens with real anime; the
        // round-robin keeps every provider equally present after that.
        if anime {
            providers.sort_by_key(|p| match p {
                ProviderKind::Dramachi => 0,
                ProviderKind::FourKHdHub => 1,
                ProviderKind::Addons => 2,
                ProviderKind::MovieBox => 3,
                _ => 4,
            });
        }
        let fetches = providers.iter().copied().map(|provider| async move {
            let result = tokio::time::timeout(
                Duration::from_secs(12),
                self.provider_browse_catalog(provider, page, anime),
            )
            .await;
            let result = match result {
                Ok(result) => result,
                Err(_) => Err(ProviderError::Network(format!(
                    "{} browse timed out",
                    provider.label()
                ))),
            };
            (provider, result)
        });
        let mut grouped: Vec<(ProviderKind, Vec<CatalogItem>)> = Vec::new();
        let mut first_error: Option<ProviderError> = None;
        for (provider, result) in futures::future::join_all(fetches).await {
            match result {
                Ok(items) if !items.is_empty() => grouped.push((provider, items)),
                Ok(_) => {}
                Err(e) => {
                    if first_error.is_none() {
                        first_error = Some(e);
                    }
                }
            }
        }
        if grouped.is_empty() {
            return Err(first_error.unwrap_or_else(|| {
                ProviderError::Unavailable("Browse is unavailable".to_string())
            }));
        }
        Ok(merge_browse_results(grouped))
    }

    pub async fn details_typed(
        &self,
        provider: ProviderKind,
        subject_id: &str,
    ) -> Result<MediaDetails, ProviderError> {
        match provider {
            ProviderKind::MovieBox => Provider::details(&self.client, subject_id).await,
            ProviderKind::FourKHdHub => {
                let fourk = self.fourk_client.as_ref().ok_or_else(|| {
                    ProviderError::Unavailable("4KHDHub is unavailable".to_string())
                })?;
                Provider::details(fourk, subject_id).await
            }
            ProviderKind::BdixCircleFtp => {
                Provider::details(&self.circleftp_client, subject_id).await
            }
            ProviderKind::BdixDhakaFlix => {
                Provider::details(&self.dhakaflix_client, subject_id).await
            }
            ProviderKind::Addons => Provider::details(&self.addon_client, subject_id).await,
            ProviderKind::Dramachi => Provider::details(&self.dramachi_client, subject_id).await,
        }
    }

    /// Shared per-provider `episode_streams` dispatch (design §7a). This is
    /// the single definition the Tauri `get_episode_streams` command and the
    /// switcher both call, so the two can never drift apart. Previously the
    /// `match kind {…}` lived only in `src-tauri/src/lib.rs`.
    pub async fn episode_streams_typed(
        &self,
        provider: ProviderKind,
        id: &str,
        season: usize,
        episode: usize,
    ) -> Result<Vec<Release>, ProviderError> {
        match provider {
            ProviderKind::MovieBox => {
                crate::providers::ReleaseProvider::episode_streams(
                    &self.client,
                    id,
                    season,
                    episode,
                )
                .await
            }
            ProviderKind::FourKHdHub => {
                let client = self.fourk_client.as_ref().ok_or_else(|| {
                    ProviderError::Unavailable("4KHDHub is unavailable".to_string())
                })?;
                client.episode_streams(id, season, episode).await
            }
            ProviderKind::Dramachi => {
                ReleaseProvider::episode_streams(&self.dramachi_client, id, season, episode).await
            }
            ProviderKind::Addons => {
                let addons = crate::config::load_addons();
                let (rels, errs) = crate::providers::addons::aggregate_streams(
                    &self.addon_client,
                    &addons,
                    id,
                    season,
                    episode,
                    season > 0 || episode > 0,
                )
                .await;
                if rels.is_empty() && !errs.is_empty() {
                    return Err(ProviderError::Unavailable(errs.join("; ")));
                }
                Ok(rels)
            }
            ProviderKind::BdixCircleFtp => {
                self.circleftp_client
                    .episode_streams(id, season, episode)
                    .await
            }
            ProviderKind::BdixDhakaFlix => {
                self.dhakaflix_client
                    .episode_streams(id, season, episode)
                    .await
            }
        }
    }

    /// §2 try order for a content type, filtered to `enabled`, minus the
    /// preferred provider. BDIX is never in the order (Bangladesh-only,
    /// unreachable from India). Addons only when a stream addon is actually
    /// installed — the default install is Cinemeta only, which serves zero
    /// streams.
    pub fn fallback_order(
        media_type: MediaType,
        preferred: ProviderKind,
        enabled: &[ProviderKind],
    ) -> Vec<ProviderKind> {
        let base: &[ProviderKind] = match media_type {
            // Anime / series: Dramachi first — series-native API, direct
            // full files, no scrape.
            MediaType::Series => &[
                ProviderKind::Dramachi,
                ProviderKind::FourKHdHub,
                ProviderKind::Addons,
            ],
            // Movies / unknown: 4KHDHub first — movie-first index.
            MediaType::Movie => &[
                ProviderKind::FourKHdHub,
                ProviderKind::Dramachi,
                ProviderKind::Addons,
            ],
        };
        let has_stream_addon = base.contains(&ProviderKind::Addons)
            && crate::config::load_addons()
                .iter()
                .any(|a| a.enabled && a.provides_stream);
        base.iter()
            .copied()
            .filter(|p| {
                *p != preferred
                    && !p.is_bdix()
                    && enabled.contains(p)
                    && (*p != ProviderKind::Addons || has_stream_addon)
            })
            .collect()
    }

    /// True when the requested season/episode exists in a candidate's
    /// details (design §3 step 4). An empty season list means the provider
    /// didn't report seasons at all — that can't disprove the episode, so
    /// it passes (the stream call is the real test then).
    fn has_requested_episode(details: &MediaDetails, season: usize, episode: usize) -> bool {
        if season == 0 && episode == 0 {
            return true; // movies: no S/E to verify
        }
        if details.seasons.is_empty() {
            return true;
        }
        details
            .seasons
            .iter()
            .any(|s| s.number == season && s.episodes.iter().any(|e| e.number == episode))
    }

    fn cached_match(
        &self,
        title: &str,
        year: Option<i32>,
        media_type: MediaType,
    ) -> Option<MatchCacheEntry> {
        let key = match_cache_key(title, year, media_type);
        let mut guard = self.match_cache.lock().ok()?;
        let entry = guard.get(&key)?.clone();
        if entry.inserted.elapsed() > MATCH_CACHE_TTL {
            guard.remove(&key);
            return None;
        }
        Some(entry)
    }

    fn store_match(
        &self,
        title: &str,
        year: Option<i32>,
        media_type: MediaType,
        provider: ProviderKind,
        subject_id: &str,
        confidence: f32,
    ) {
        if let Ok(mut guard) = self.match_cache.lock() {
            if guard.len() > 512 {
                guard.retain(|_, e| e.inserted.elapsed() <= MATCH_CACHE_TTL);
                if guard.len() > 512 {
                    guard.clear();
                }
            }
            guard.insert(
                match_cache_key(title, year, media_type),
                MatchCacheEntry {
                    provider,
                    subject_id: subject_id.to_string(),
                    confidence,
                    inserted: Instant::now(),
                },
            );
        }
    }

    fn drop_cached_match(&self, title: &str, year: Option<i32>, media_type: MediaType) {
        if let Ok(mut guard) = self.match_cache.lock() {
            guard.remove(&match_cache_key(title, year, media_type));
        }
    }

    fn negative_cached(
        &self,
        title: &str,
        year: Option<i32>,
        media_type: MediaType,
        provider: ProviderKind,
    ) -> bool {
        let key = negative_cache_key(title, year, media_type, provider);
        let mut guard = match self.negative_cache.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        match guard.get(&key) {
            Some(inserted) if inserted.elapsed() <= NEGATIVE_CACHE_TTL => true,
            Some(_) => {
                guard.remove(&key);
                false
            }
            None => false,
        }
    }

    fn store_negative(
        &self,
        title: &str,
        year: Option<i32>,
        media_type: MediaType,
        provider: ProviderKind,
    ) {
        if let Ok(mut guard) = self.negative_cache.lock() {
            if guard.len() > 512 {
                guard.retain(|_, t| t.elapsed() <= NEGATIVE_CACHE_TTL);
            }
            guard.insert(
                negative_cache_key(title, year, media_type, provider),
                Instant::now(),
            );
        }
    }

    /// Re-verify a cached match: details + S/E check + streams. Returns the
    /// candidate only when the episode is actually playable there.
    async fn verify_cached_match(
        &self,
        provider: ProviderKind,
        subject_id: &str,
        confidence: f32,
        season: usize,
        episode: usize,
        is_series: bool,
    ) -> Option<SwitchCandidate> {
        let details =
            tokio::time::timeout(DETAILS_TIMEOUT, self.details_typed(provider, subject_id))
                .await
                .ok()?
                .ok()?;
        if is_series && !Self::has_requested_episode(&details, season, episode) {
            return None;
        }
        let releases = tokio::time::timeout(
            STREAMS_TIMEOUT,
            self.episode_streams_typed(provider, subject_id, season, episode),
        )
        .await
        .ok()?
        .ok()?;
        if releases.is_empty() {
            return None;
        }
        Some(SwitchCandidate {
            provider,
            details,
            releases,
            confidence,
        })
    }

    /// One fallback-provider attempt: search → score → details → S/E check
    /// → streams. Returns the candidate when the title matched (even when
    /// its streams are all previews — the caller decides what that means),
    /// or `None` with a reason tag when the provider had no match or could
    /// not be reached.
    async fn try_fallback_provider(
        &self,
        provider: ProviderKind,
        title: &str,
        year: Option<i32>,
        media_type: MediaType,
        season: usize,
        episode: usize,
        is_series: bool,
    ) -> Result<Option<SwitchCandidate>, ProviderError> {
        let query = normalize_title(title);
        let search_query = if query.is_empty() { title } else { &query };
        let hits = match tokio::time::timeout(
            SEARCH_TIMEOUT,
            self.search_typed(provider, search_query, 1),
        )
        .await
        {
            Ok(Ok(hits)) => hits,
            Ok(Err(e)) => return Err(e),
            Err(_) => {
                return Err(ProviderError::Network(format!(
                    "{} search timed out",
                    provider.label()
                )));
            }
        };
        let mut best: Option<(f32, &CatalogItem)> = None;
        for hit in hits.iter().take(5) {
            let score = score_candidate(title, year, media_type, hit);
            if score >= ASK_THRESHOLD && best.is_none_or(|(s, _)| score > s) {
                best = Some((score, hit));
            }
        }
        let Some((confidence, hit)) = best else {
            // Title-level no-match — the one case the negative cache records.
            self.store_negative(title, year, media_type, provider);
            return Ok(None);
        };
        let subject_id = hit.id.value.clone();
        let details =
            match tokio::time::timeout(DETAILS_TIMEOUT, self.details_typed(provider, &subject_id))
                .await
            {
                Ok(Ok(d)) => d,
                Ok(Err(e)) => return Err(e),
                Err(_) => {
                    return Err(ProviderError::Network(format!(
                        "{} details timed out",
                        provider.label()
                    )));
                }
            };
        if is_series && !Self::has_requested_episode(&details, season, episode) {
            return Ok(None);
        }
        let releases = match tokio::time::timeout(
            STREAMS_TIMEOUT,
            self.episode_streams_typed(provider, &subject_id, season, episode),
        )
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => return Err(e),
            Err(_) => {
                return Err(ProviderError::Network(format!(
                    "{} streams timed out",
                    provider.label()
                )));
            }
        };
        if releases.is_empty() {
            return Ok(None);
        }
        Ok(Some(SwitchCandidate {
            provider,
            details,
            releases,
            confidence,
        }))
    }

    /// Automatic provider switch (design Part 3 §7a). Applies the §1
    /// decision rule to the preferred provider, then walks the §2 order
    /// until the first full-length hit, inside a ~12 s overall budget.
    /// Sequential attempts first — deterministic order, less load.
    ///
    /// `enabled` is the caller's inclusion list (the existing `*_enabled`
    /// config flags); `pinned` is the per-title pin for this title, if any
    /// (tried first, then the normal order if it fails). `progress` is
    /// invoked with each provider as it is tried.
    ///
    /// Note: the §7a signature has no subject id, but step (1) — fetching
    /// the preferred provider's streams — needs the provider-scoped id, so
    /// this method takes `preferred_id` as well.
    #[allow(clippy::too_many_arguments)]
    pub async fn resolve_playable_source(
        &self,
        title: &str,
        year: Option<i32>,
        media_type: MediaType,
        season: usize,
        episode: usize,
        preferred: ProviderKind,
        preferred_id: &str,
        enabled: &[ProviderKind],
        pinned: Option<ProviderKind>,
        progress: Option<SwitchProgressCallback>,
    ) -> SwitchOutcome {
        let deadline = Instant::now() + SWITCH_BUDGET;
        let is_series = media_type == MediaType::Series || season > 0 || episode > 0;
        let mut checked: Vec<ProviderKind> = vec![preferred];
        let mut unreachable: Vec<ProviderKind> = Vec::new();
        let mut unchecked: Vec<ProviderKind> = Vec::new();
        let mut alternatives: Vec<SwitchCandidate> = Vec::new();
        let mut pending: Option<SwitchCandidate> = None;
        let mut saw_preview_only_match = false;

        // (1) Preferred provider — the §1 decision rule, in order:
        // any full-length → stay; all previews → switch (preview_only);
        // empty → switch (no_streams). Errors that are not "not found"
        // are unreachable, never "missing".
        let reason: SwitchReason;
        let mut preview_releases: Vec<Release> = Vec::new();
        match tokio::time::timeout(
            STREAMS_TIMEOUT,
            self.episode_streams_typed(preferred, preferred_id, season, episode),
        )
        .await
        {
            Ok(Ok(rels)) => {
                if rels.iter().any(|r| r.is_full_length()) {
                    return SwitchOutcome::Stayed { releases: rels };
                }
                if rels.is_empty() {
                    reason = SwitchReason::NoStreams;
                } else {
                    reason = SwitchReason::PreviewOnly;
                    saw_preview_only_match = true;
                    preview_releases = rels;
                }
            }
            Ok(Err(ProviderError::NotFound)) => {
                reason = SwitchReason::NoStreams;
            }
            Ok(Err(_)) => {
                unreachable.push(preferred);
                reason = SwitchReason::PreferredUnreachable;
            }
            Err(_) => {
                unreachable.push(preferred);
                reason = SwitchReason::PreferredUnreachable;
            }
        }

        // §1 fired (Stayed returned above) — tell the UI a switch is
        // being attempted, before the cache / walk below.
        if let Some(cb) = &progress {
            cb(SwitchProgress::Trigger { reason });
        }

        // (2) Match-cache fast path: a known-good (provider, id) is
        // re-verified (details + S/E + streams) before it is trusted.
        if let Some(entry) = self.cached_match(title, year, media_type)
            && entry.provider != preferred
            && enabled.contains(&entry.provider)
            && Instant::now() < deadline
        {
            if let Some(cb) = &progress {
                cb(SwitchProgress::Trying(entry.provider));
            }
            checked.push(entry.provider);
            match self
                .verify_cached_match(
                    entry.provider,
                    &entry.subject_id,
                    entry.confidence,
                    season,
                    episode,
                    is_series,
                )
                .await
            {
                Some(cand) if cand.releases.iter().any(|r| r.is_full_length()) => {
                    return SwitchOutcome::Switched {
                        candidate: cand,
                        reason,
                        alternatives,
                    };
                }
                Some(cand) => {
                    saw_preview_only_match = true;
                    alternatives.push(cand);
                }
                None => self.drop_cached_match(title, year, media_type),
            }
        }

        // (3) Walk the §2 order (pinned provider first, if any).
        let mut order = Self::fallback_order(media_type, preferred, enabled);
        if let Some(pin) = pinned
            && pin != preferred
            && enabled.contains(&pin)
            && !pin.is_bdix()
        {
            order.retain(|p| *p != pin);
            order.insert(0, pin);
        }
        for provider in order {
            if Instant::now() >= deadline {
                unchecked.push(provider);
                continue;
            }
            if checked.contains(&provider) {
                continue; // already tried via the match cache
            }
            if self.negative_cached(title, year, media_type, provider) {
                checked.push(provider);
                continue;
            }
            if let Some(cb) = &progress {
                cb(SwitchProgress::Trying(provider));
            }
            checked.push(provider);
            match self
                .try_fallback_provider(
                    provider, title, year, media_type, season, episode, is_series,
                )
                .await
            {
                Ok(Some(cand)) => {
                    if cand.releases.iter().any(|r| r.is_full_length()) {
                        if cand.confidence >= AUTO_SWITCH_THRESHOLD {
                            self.store_match(
                                title,
                                year,
                                media_type,
                                provider,
                                &cand.details.id.value,
                                cand.confidence,
                            );
                            return SwitchOutcome::Switched {
                                candidate: cand,
                                reason,
                                alternatives,
                            };
                        }
                        // 0.70–0.89: remember the best one, keep walking
                        // for a confident hit; ask about this one at the end.
                        if pending
                            .as_ref()
                            .is_none_or(|p: &SwitchCandidate| cand.confidence > p.confidence)
                        {
                            pending = Some(cand.clone());
                        }
                        alternatives.push(cand);
                    } else {
                        saw_preview_only_match = true;
                        alternatives.push(cand);
                    }
                }
                Ok(None) => {
                    // No title match on this provider — already recorded
                    // in the negative cache by try_fallback_provider.
                }
                Err(e) if is_unreachable_error(&e) => {
                    unreachable.push(provider);
                }
                Err(_) => {
                    // NotFound / parse failure on details: the search hit
                    // was stale — no match, not an outage.
                }
            }
            // If the budget expired mid-walk, the top-of-loop check marks
            // the remaining providers unchecked.
        }

        // Ambiguous best match: ask once inline, never auto-play it.
        if let Some(cand) = pending {
            return SwitchOutcome::NeedsConfirmation {
                candidate: cand,
                alternatives,
            };
        }

        SwitchOutcome::NotFound {
            info: NoProviderInfo {
                checked,
                preview_only: saw_preview_only_match,
                unreachable,
                unchecked,
            },
            preview_releases,
        }
    }

    /// All matches for a title across the fallback providers, without
    /// auto-playing anything — the engine behind `find_alternatives` and
    /// the drawer's "Also available on" section. Walks every enabled
    /// non-BDIX provider (MovieBox first, then the §2 order for the type)
    /// inside the same ~12 s budget; the frontend filters out the provider
    /// already serving the title.
    pub async fn find_alternatives(
        &self,
        title: &str,
        year: Option<i32>,
        media_type: MediaType,
        season: usize,
        episode: usize,
        enabled: &[ProviderKind],
    ) -> Vec<SwitchCandidate> {
        let deadline = Instant::now() + SWITCH_BUDGET;
        let is_series = media_type == MediaType::Series || season > 0 || episode > 0;
        let mut order: Vec<ProviderKind> = vec![ProviderKind::MovieBox];
        order.extend(Self::fallback_order(
            media_type,
            ProviderKind::MovieBox,
            enabled,
        ));
        // fallback_order excludes the preferred (MovieBox) from its own
        // list, so the combined order is MovieBox + type order, deduped.
        let mut out: Vec<SwitchCandidate> = Vec::new();
        let mut seen: Vec<ProviderKind> = Vec::new();
        for provider in order {
            if Instant::now() >= deadline || seen.contains(&provider) {
                continue;
            }
            if !enabled.contains(&provider) || provider.is_bdix() {
                continue;
            }
            if provider == ProviderKind::Addons
                && !crate::config::load_addons()
                    .iter()
                    .any(|a| a.enabled && a.provides_stream)
            {
                continue;
            }
            seen.push(provider);
            if self.negative_cached(title, year, media_type, provider) {
                continue;
            }
            match self
                .try_fallback_provider(
                    provider, title, year, media_type, season, episode, is_series,
                )
                .await
            {
                Ok(Some(cand)) => out.push(cand),
                Ok(None) | Err(_) => {}
            }
        }
        out
    }

    pub async fn homepage(
        &self,
        tab_id: &str,
        page: usize,
    ) -> Result<
        (
            Vec<CatalogItem>,
            std::collections::HashMap<String, BrowseMetrics>,
        ),
        String,
    > {
        let payload = self
            .client
            .get_homepage(tab_id, page)
            .await
            .map_err(|e| e.to_string())?;
        Ok(crate::providers::moviebox::adapt::moviebox_homepage_json_to_catalog(&payload))
    }

    pub async fn fetch_collection_resolutions(&self, subject_id: &str) -> Result<Vec<u32>, String> {
        self.client
            .fetch_collection_resolutions(subject_id)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn get_ext_captions(
        &self,
        subject_id: &str,
        resource_id: &str,
        sibling_ids: &[String],
        season: usize,
        episode: usize,
    ) -> Result<Vec<crate::providers::models::SubtitleOption>, String> {
        if !subject_id.is_empty() && !resource_id.is_empty() {
            let sid = subject_id.to_string();
            let rid = resource_id.to_string();
            if let Ok(Some(cached)) = tokio::task::spawn_blocking(move || {
                crate::cache::get_captions_cache_typed(&sid, &rid)
            })
            .await
            {
                if !cached.is_empty() || sibling_ids.is_empty() {
                    return Ok(cached);
                }
            }
        }

        let mut all_captions = Vec::new();
        let mut seen_urls = std::collections::HashSet::new();

        let primary_fut = self.client.get_ext_captions(subject_id, resource_id);
        let mut sibling_futs = Vec::new();
        for sib in sibling_ids.iter().take(3) {
            if !sib.is_empty() && sib != subject_id {
                let client = &self.client;
                sibling_futs.push(async move {
                    tokio::time::timeout(std::time::Duration::from_secs(6), async move {
                        let page = if episode > 0 { (episode - 1) / 20 + 1 } else { 1 };
                        if let Ok((items, _)) =
                            client.fetch_resource_page(sib, season, episode, 0, page).await
                        {
                            let matched_item = find_matching_resource_item(&items, season, episode);
                            if let Some(item) = matched_item {
                                let item_rid = item
                                    .get("resourceId")
                                    .or_else(|| item.get("id"))
                                    .and_then(|v| {
                                        if let Some(n) = v.as_i64() {
                                            Some(n.to_string())
                                        } else if let Some(n) = v.as_u64() {
                                            Some(n.to_string())
                                        } else {
                                            v.as_str().map(|s| s.to_string())
                                        }
                                    });
                                if let Some(rid) = item_rid {
                                    if let Ok(res_payload) = client.get_ext_captions(sib, &rid).await
                                    {
                                        return crate::providers::moviebox::adapt::captions_json_to_options(
                                            &res_payload,
                                        );
                                    }
                                }
                            }
                        }
                        Vec::new()
                    })
                    .await
                    .unwrap_or_default()
                });
            }
        }

        let (primary_res, sibling_results) =
            tokio::join!(primary_fut, futures::future::join_all(sibling_futs));
        if let Ok(payload) = primary_res {
            Self::append_unique_captions(
                &mut all_captions,
                &mut seen_urls,
                crate::providers::moviebox::adapt::captions_json_to_options(&payload),
            );
        }
        for res in sibling_results {
            Self::append_unique_captions(&mut all_captions, &mut seen_urls, res);
        }
        let mut deduplicated: Vec<crate::providers::models::SubtitleOption> = Vec::new();
        let mut seen_languages = std::collections::HashSet::new();
        for sub in all_captions {
            let sanitized_lang = crate::tui::text::sanitize_language_label(&sub.name);
            if seen_languages.insert(sanitized_lang) {
                deduplicated.push(sub);
            }
        }

        deduplicated.sort_by(|a, b| {
            let clean_a = crate::tui::text::sanitize_language_label(&a.name);
            let clean_b = crate::tui::text::sanitize_language_label(&b.name);
            if clean_a.eq_ignore_ascii_case("english") {
                std::cmp::Ordering::Less
            } else if clean_b.eq_ignore_ascii_case("english") {
                std::cmp::Ordering::Greater
            } else {
                clean_a.cmp(&clean_b)
            }
        });
        if !subject_id.is_empty() && !resource_id.is_empty() && !deduplicated.is_empty() {
            let sid = subject_id.to_string();
            let rid = resource_id.to_string();
            let to_cache = deduplicated.clone();
            tokio::task::spawn_blocking(move || {
                crate::cache::set_captions_cache_typed(&sid, &rid, &to_cache);
            });
        }

        Ok(deduplicated)
    }

    fn append_unique_captions(
        target: &mut Vec<crate::providers::models::SubtitleOption>,
        seen_urls: &mut std::collections::HashSet<String>,
        opts: Vec<crate::providers::models::SubtitleOption>,
    ) {
        for opt in opts {
            if seen_urls.insert(opt.url.clone()) {
                target.push(opt);
            }
        }
    }
    pub async fn fetch_poster_bytes(&self, url: &str) -> Option<Vec<u8>> {
        const MAX_POSTER_BYTES: usize = 5 * 1024 * 1024;
        let mut response = self
            .http_client
            .get(url)
            .header("User-Agent", crate::net::APP_HTTP_USER_AGENT)
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?;
        let content_len = response.content_length();
        if content_len.is_some_and(|len| len > MAX_POSTER_BYTES as u64) {
            log::warn!(
                "poster at {} exceeds size limit ({} bytes), skipping",
                crate::logging::sanitize_url(url),
                content_len.unwrap_or(0)
            );
            return None;
        }
        let mut buf = Vec::with_capacity(
            content_len
                .map(|l| (l as usize).min(MAX_POSTER_BYTES))
                .unwrap_or(64 * 1024),
        );
        while let Ok(Some(chunk)) = response.chunk().await {
            if buf.len().saturating_add(chunk.len()) > MAX_POSTER_BYTES {
                return None;
            }
            buf.extend_from_slice(&chunk);
        }
        if buf.is_empty() { None } else { Some(buf) }
    }

    pub async fn fetch_and_decode_cached_poster(
        &self,
        namespace: &str,
        id: &str,
        url: &str,
    ) -> Option<Arc<image::DynamicImage>> {
        let ns = namespace.to_string();
        let id_owned = id.to_string();
        if let Ok(Some(bytes)) = tokio::task::spawn_blocking(move || {
            crate::cache::get_namespaced_image_cache(&ns, &id_owned)
        })
        .await
            && let Some(img) = decode_poster(bytes).await
        {
            return Some(img);
        }
        let bytes = Arc::<[u8]>::from(self.fetch_poster_bytes(url).await?);
        let ns = namespace.to_string();
        let id_owned = id.to_string();
        let bytes_for_cache = Arc::clone(&bytes);
        tokio::task::spawn_blocking(move || {
            crate::cache::set_namespaced_image_cache(&ns, &id_owned, &bytes_for_cache);
        });
        decode_poster_arc(bytes).await
    }

    pub async fn download_subtitle_file(
        &self,
        url: &str,
        headers: &[(String, String)],
        preferred_filename: Option<&str>,
    ) -> Result<PathBuf, String> {
        let mut request = self.http_client.get(url);
        let sub_host = crate::proxy::extract_host_authority(url);
        let referer_host = headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("referer"))
            .and_then(|(_, val)| crate::proxy::extract_host_authority(val));
        let same_host = sub_host.is_some() && sub_host == referer_host;
        for (name, value) in headers {
            if crate::proxy::should_forward_header(same_host, name) {
                request = request.header(name.as_str(), value.as_str());
            }
        }

        let response = tokio::time::timeout(std::time::Duration::from_secs(8), request.send())
            .await
            .map_err(|_| "timed out".to_string())?
            .map_err(|e| {
                if e.is_timeout() {
                    "timed out".to_string()
                } else {
                    "connection failed".to_string()
                }
            })?;
        if !response.status().is_success() {
            return Err(format!("HTTP {}", response.status().as_u16()));
        }

        let bytes = response
            .bytes()
            .await
            .map_err(|_| "read error".to_string())?;

        let extension = subtitle_extension_from_url(url);
        let base_dir = resolve_subtitle_dir();
        let _ = tokio::fs::create_dir_all(&base_dir).await;

        let url_clean = url.split(['?', '#']).next().unwrap_or(url);
        let url_tag = &crate::cache::md5_hex(url_clean)[..8];
        let file_stem = if let Some(pref) = preferred_filename {
            let base = crate::download::safe_file_stem(pref);
            format!("{base}_{url_tag}")
        } else {
            format!(
                "{}_{}_{url_tag}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            )
        };
        let path = base_dir.join(format!("{file_stem}.{extension}"));
        tokio::fs::write(&path, bytes)
            .await
            .map_err(|e| format!("write error ({})", e.kind()))?;

        Ok(path)
    }
}

pub async fn decode_poster(bytes: Vec<u8>) -> Option<Arc<image::DynamicImage>> {
    tokio::task::spawn_blocking(move || {
        let img = image::load_from_memory(&bytes).ok()?;
        const MAX_DIM: u32 = 512;
        let downscaled = if img.width().max(img.height()) <= MAX_DIM {
            img
        } else {
            img.resize(MAX_DIM, MAX_DIM, image::imageops::FilterType::Triangle)
        };
        Some(Arc::new(downscaled))
    })
    .await
    .ok()?
}

async fn decode_poster_arc(bytes: Arc<[u8]>) -> Option<Arc<image::DynamicImage>> {
    tokio::task::spawn_blocking(move || {
        let img = image::load_from_memory(&bytes).ok()?;
        const MAX_DIM: u32 = 512;
        let downscaled = if img.width().max(img.height()) <= MAX_DIM {
            img
        } else {
            img.resize(MAX_DIM, MAX_DIM, image::imageops::FilterType::Triangle)
        };
        Some(Arc::new(downscaled))
    })
    .await
    .ok()?
}

pub fn metric_value(item: &serde_json::Value, keys: &[&str]) -> Option<f64> {
    let mut containers = vec![item];
    if let Some(metadata) = item.get("metadata") {
        containers.push(metadata);
    }
    if let Some(meta) = item.get("meta") {
        containers.push(meta);
    }

    containers.into_iter().find_map(|container| {
        keys.iter().find_map(|key| {
            let value = container.get(*key)?;
            value
                .as_f64()
                .or_else(|| value.as_i64().map(|number| number as f64))
                .or_else(|| value.as_str().and_then(|text| text.parse::<f64>().ok()))
        })
    })
}

pub fn extract_browse_metrics(item: &serde_json::Value) -> BrowseMetrics {
    BrowseMetrics {
        trending: metric_value(
            item,
            &["__browse_rank", "imdb_trending", "imdbTrending", "trending"],
        ),
        rating: metric_value(
            item,
            &["imdbRatingValue", "imdbRate", "imdb_rating", "imdbRating"],
        ),
        recent_rating: metric_value(
            item,
            &[
                "imdb_rating_30d",
                "imdbRating30Days",
                "imdbRatingLast30Days",
                "imdb_rating_recent",
                "imdbRatingValue",
                "imdbRate",
            ],
        ),
        popularity: metric_value(
            item,
            &[
                "__browse_rank",
                "imdb_popularity",
                "imdbPopularity",
                "popularity",
                "viewers",
            ],
        ),
    }
}

pub fn resolve_subtitle_dir() -> PathBuf {
    if crate::config::is_termux_environment() {
        if let Some(home) = dirs::home_dir() {
            let storage = home.join("storage/downloads/moviebox_subs");
            if home.join("storage/downloads").exists() {
                let _ = std::fs::create_dir_all(&storage);
                return storage;
            }
        }
    }
    crate::config::cache_dir().join("subs")
}

pub fn subtitle_extension_from_url(url: &str) -> &'static str {
    let clean = url.split(['?', '#']).next().unwrap_or(url);
    match clean.rsplit('.').next() {
        Some(ext) if ext.eq_ignore_ascii_case("srt") => "srt",
        Some(ext) if ext.eq_ignore_ascii_case("vtt") => "vtt",
        Some(ext) if ext.eq_ignore_ascii_case("ass") => "ass",
        Some(ext) if ext.eq_ignore_ascii_case("ssa") => "ssa",
        Some(ext) if ext.eq_ignore_ascii_case("sub") => "sub",
        _ => "srt",
    }
}

pub fn ensure_moviebox_subdir(path: &Path) -> PathBuf {
    let is_already_mb = path
        .file_name()
        .map(|name| {
            let s = name.to_string_lossy();
            s.eq_ignore_ascii_case("MovieBox-TUI") || s.eq_ignore_ascii_case("MovieBox")
        })
        .unwrap_or(false);

    if is_already_mb {
        path.to_path_buf()
    } else {
        path.join("MovieBox-TUI")
    }
}

pub fn resolve_download_dir(custom_dir: Option<&Path>) -> PathBuf {
    if let Some(custom) = custom_dir {
        if std::fs::create_dir_all(custom).is_ok() {
            let probe = custom.join(format!(".mb_probe_{}", std::process::id()));
            if std::fs::write(&probe, b"ok").is_ok() {
                let _ = std::fs::remove_file(&probe);
                return ensure_moviebox_subdir(custom);
            }
        }
    }

    let base_dir = dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
        .unwrap_or_else(|| PathBuf::from("."));

    if crate::config::is_termux_environment() {
        if let Some(home) = dirs::home_dir() {
            let android_storage = home.join("storage/downloads");
            if android_storage.exists() {
                return ensure_moviebox_subdir(&android_storage);
            }
        }
    }

    ensure_moviebox_subdir(&base_dir)
}

pub fn find_matching_resource_item(
    items: &[serde_json::Value],
    season: usize,
    episode: usize,
) -> Option<&serde_json::Value> {
    items.iter().find(|item| {
        let parse_num = |k: &str| -> Option<usize> {
            item.get(k).and_then(|v| {
                v.as_u64()
                    .map(|n| n as usize)
                    .or_else(|| v.as_i64().map(|n| n as usize))
                    .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
            })
        };
        let se = parse_num("se");
        let ep_num = parse_num("ep");
        (season == 0 && episode == 0) || (se == Some(season) && ep_num == Some(episode))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_decode_poster_caps_dimensions() {
        let mut buffer = std::io::Cursor::new(Vec::new());
        let img = image::DynamicImage::new_rgb8(800, 600);
        img.write_to(&mut buffer, image::ImageFormat::Png).unwrap();
        let bytes = buffer.into_inner();

        let decoded = decode_poster(bytes).await.unwrap();
        assert!(decoded.width() <= 512);
        assert!(decoded.height() <= 512);
        assert_eq!(decoded.width(), 512);
        assert_eq!(decoded.height(), 384);
    }

    #[test]
    fn test_find_matching_resource_item_integer_and_string_values() {
        let items = vec![
            serde_json::json!({
                "id": "1001",
                "se": 1,
                "ep": 1
            }),
            serde_json::json!({
                "id": "1002",
                "se": "2",
                "ep": "5"
            }),
        ];

        let matched = find_matching_resource_item(&items, 2, 5);
        assert!(matched.is_some());
        assert_eq!(matched.unwrap().get("id").unwrap().as_str(), Some("1002"));
    }

    #[test]
    fn test_find_matching_resource_item_series_does_not_fall_back_to_episode_one() {
        let items = vec![
            serde_json::json!({
                "id": "1001",
                "se": 1,
                "ep": 1
            }),
            serde_json::json!({
                "id": "1002",
                "se": 1,
                "ep": 2
            }),
        ];

        let matched = find_matching_resource_item(&items, 2, 3);
        assert!(matched.is_none());
    }

    #[test]
    fn test_find_matching_resource_item_movie_matches_first() {
        let items = vec![
            serde_json::json!({
                "id": "movie_res_1"
            }),
            serde_json::json!({
                "id": "movie_res_2"
            }),
        ];

        let matched = find_matching_resource_item(&items, 0, 0);
        assert!(matched.is_some());
        assert_eq!(
            matched.unwrap().get("id").unwrap().as_str(),
            Some("movie_res_1")
        );
    }

    #[test]
    fn test_subtitle_extension_from_url_strips_signed_query_and_fragment() {
        assert_eq!(
            subtitle_extension_from_url(
                "https://cacdn.hakunaymatata.com/subtitle/5cc122.vtt?Policy=eyJ&Signature=abc&Key-Pair-Id=KMH"
            ),
            "vtt"
        );
        assert_eq!(
            subtitle_extension_from_url("https://cdn.example.com/subs/track.ASS?token=123#cue1"),
            "ass"
        );
        assert_eq!(
            subtitle_extension_from_url("https://cdn.example.com/subs/track.ssa"),
            "ssa"
        );
        assert_eq!(
            subtitle_extension_from_url("https://cdn.example.com/subs/track.sub?exp=999"),
            "sub"
        );
        assert_eq!(
            subtitle_extension_from_url("https://cdn.example.com/subs/unknown?format=text"),
            "srt"
        );
    }
    #[test]
    fn test_merge_search_results_merges_same_title_across_providers() {
        let item = |provider: ProviderKind,
                    id: &str,
                    title: &str,
                    year: Option<&str>,
                    poster: Option<&str>| CatalogItem {
            id: crate::providers::models::ProviderMediaId {
                provider,
                value: id.to_string(),
            },
            title: title.to_string(),
            media_type: MediaType::Movie,
            year: year.map(str::to_string),
            poster_url: poster.map(str::to_string),
            season_count: None,
        };
        let merged = merge_search_results(
            "Black Clover",
            vec![
                (
                    ProviderKind::FourKHdHub,
                    vec![item(
                        ProviderKind::FourKHdHub,
                        "4k1",
                        "Black Clover: Sword of the Wizard King",
                        Some("2023"),
                        None,
                    )],
                ),
                (
                    ProviderKind::MovieBox,
                    vec![
                        item(
                            ProviderKind::MovieBox,
                            "mb1",
                            "Black Clover: Sword of the Wizard King",
                            Some("2023"),
                            Some("poster.jpg"),
                        ),
                        item(ProviderKind::MovieBox, "mb2", "Black Clover", None, None),
                    ],
                ),
                (
                    ProviderKind::Dramachi,
                    vec![item(
                        ProviderKind::Dramachi,
                        "d1",
                        "Black Clover: Sword of the Wizard King (2023)",
                        None,
                        None,
                    )],
                ),
            ],
        );
        assert_eq!(merged.len(), 2);
        // Exact title match leads; the merged card keeps MovieBox metadata.
        assert_eq!(merged[0].title, "Black Clover");
        assert_eq!(merged[1].id.provider, ProviderKind::MovieBox);
        assert_eq!(merged[1].poster_url.as_deref(), Some("poster.jpg"));
    }

    #[test]
    fn test_merge_browse_results_interleaves_and_dedupes() {
        let item = |provider: ProviderKind, id: &str, title: &str| CatalogItem {
            id: crate::providers::models::ProviderMediaId {
                provider,
                value: id.to_string(),
            },
            title: title.to_string(),
            media_type: MediaType::Series,
            year: Some("2024".to_string()),
            poster_url: None,
            season_count: None,
        };
        let merged = merge_browse_results(vec![
            (
                ProviderKind::Dramachi,
                vec![
                    item(ProviderKind::Dramachi, "d1", "Solo Leveling"),
                    item(ProviderKind::Dramachi, "d2", "Frieren"),
                    item(ProviderKind::Dramachi, "d3", "Kaiju No. 8"),
                ],
            ),
            (
                ProviderKind::FourKHdHub,
                vec![
                    item(ProviderKind::FourKHdHub, "k1", "Overgeared"),
                    item(ProviderKind::FourKHdHub, "k2", "Solo Leveling"),
                ],
            ),
            (
                ProviderKind::Addons,
                vec![item(ProviderKind::Addons, "a1", "Black Clover")],
            ),
        ]);
        let titles: Vec<&str> = merged.iter().map(|i| i.title.as_str()).collect();
        // Round-robin: one card per provider per cycle, duplicate
        // "Solo Leveling" merged into its earliest slot.
        assert_eq!(
            titles,
            vec![
                "Solo Leveling",
                "Overgeared",
                "Black Clover",
                "Frieren",
                "Kaiju No. 8"
            ]
        );
    }
}

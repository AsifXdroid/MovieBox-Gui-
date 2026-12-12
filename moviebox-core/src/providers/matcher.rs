//! Cross-provider title matching for the automatic provider switcher.
//!
//! IDs are provider-scoped and there is no shared external ID in the common
//! models, so the switcher matches by **title + year + type** (design Part 3
//! §3). Everything in this module is pure functions over strings, so the
//! matching rules are unit-testable without any provider or network access.
//!
//! Rules (in order):
//! 1. `normalize_title`: lowercase, strip diacritics/punctuation, collapse
//!    whitespace, drop a trailing year, drop leading articles, drop provider
//!    suffixes (`- Hindi Dubbed`, `Hindi Dub`, …) and a trailing `Season 1` /
//!    `S01` (season one is the implicit default — later seasons are kept, so
//!    "Solo Leveling" never matches "Solo Leveling Season 2").
//! 2. `score_candidate`: type must match exactly; year exact is best, ±1
//!    accepted with a small penalty, missing year on either side is neutral
//!    (small penalty), ≥2 years mismatch fails outright; title must be a
//!    normalised exact match, token-set overlap ≥ 0.85, or normalised edit
//!    similarity ≥ 0.9.
//!
//! Confidence thresholds (design §3): ≥ 0.90 auto-switch, 0.70–0.89 ask the
//! user once inline, < 0.70 not a match.

use crate::providers::models::{CatalogItem, MediaType};

/// Score at or above which the switcher auto-plays the match silently.
pub const AUTO_SWITCH_THRESHOLD: f32 = 0.90;
/// Score at or above which the switcher asks the user once inline instead of
/// auto-playing. Below this, the candidate is not a match.
pub const ASK_THRESHOLD: f32 = 0.70;

/// Map a precomposed / accented Latin character to its plain ASCII base
/// letter. Only the common Latin-1 / Latin Extended-A letters providers
/// actually return in titles; anything unmapped is dropped by the
/// punctuation pass (it is not alphanumeric ASCII).
fn strip_diacritic(c: char) -> Option<char> {
    Some(match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' | 'ǎ' | 'ȁ' | 'ȃ' | 'ạ' | 'ả' | 'ấ'
        | 'ầ' | 'ẩ' | 'ẫ' | 'ậ' | 'ắ' | 'ằ' | 'ẳ' | 'ẵ' | 'ặ' => 'a',
        'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' => 'c',
        'ď' | 'đ' | 'ð' => 'd',
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' | 'ȅ' | 'ȇ' | 'ẹ' | 'ẻ' | 'ẽ' | 'ế'
        | 'ề' | 'ể' | 'ễ' | 'ệ' => 'e',
        'ĝ' | 'ğ' | 'ġ' | 'ģ' => 'g',
        'ĥ' | 'ħ' => 'h',
        'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ı' | 'ị' | 'ỉ' => 'i',
        'ĵ' => 'j',
        'ķ' => 'k',
        'ĺ' | 'ļ' | 'ľ' | 'ŀ' | 'ł' => 'l',
        'ñ' | 'ń' | 'ņ' | 'ň' | 'ŉ' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ŏ' | 'ő' | 'ǒ' | 'ȍ' | 'ȏ' | 'ọ' | 'ỏ' | 'ố'
        | 'ồ' | 'ổ' | 'ỗ' | 'ộ' | 'ớ' | 'ờ' | 'ở' | 'ỡ' | 'ợ' => 'o',
        'ŕ' | 'ŗ' | 'ř' => 'r',
        'ś' | 'ŝ' | 'ş' | 'š' | 'ș' | 'ſ' => 's',
        'ţ' | 'ť' | 'ŧ' | 'ț' => 't',
        'ù' | 'ú' | 'û' | 'ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' | 'ǔ' | 'ȕ' | 'ȗ' | 'ụ' | 'ủ'
        | 'ứ' | 'ừ' | 'ử' | 'ữ' | 'ự' => 'u',
        'ŵ' => 'w',
        'ý' | 'ÿ' | 'ŷ' => 'y',
        'ź' | 'ż' | 'ž' => 'z',
        'æ' => return None, // handled by caller as two letters; see below
        'œ' => return None,
        'ß' => return None,
        _ => return None,
    })
}

/// Normalise a title for cross-provider comparison.
///
/// Lowercase, strip diacritics/punctuation, collapse whitespace, drop a
/// trailing `(YEAR)` / year suffix, drop leading articles (`the`/`a`/`an`),
/// drop common provider suffixes (`- Hindi Dubbed`, `Hindi Dub`,
/// `Dual Audio`, …) and a trailing `Season 1` / `S01` (season one is the
/// implicit default). Later seasons (`Season 2`, `S02`, …) are **kept** so a
/// second season never normalises to the first.
pub fn normalize_title(raw: &str) -> String {
    // Lowercase + diacritic folding, expanding æ/œ/ß to two letters.
    let mut folded = String::with_capacity(raw.len());
    for c in raw.chars() {
        if c.is_ascii() {
            folded.push(c.to_ascii_lowercase());
        } else {
            match c {
                'æ' | 'Æ' => folded.push_str("ae"),
                'œ' | 'Œ' => folded.push_str("oe"),
                'ß' => folded.push_str("ss"),
                _ => {
                    let lower = c.to_lowercase().next().unwrap_or(c);
                    if let Some(base) = strip_diacritic(lower) {
                        folded.push(base);
                    } else if lower.is_alphanumeric() {
                        // Non-Latin letter with no ASCII fold: keep it, the
                        // punctuation pass below only splits on non-alnum.
                        folded.push(lower);
                    } else {
                        folded.push(' ');
                    }
                }
            }
        }
    }
    // Punctuation -> space, collapse whitespace.
    let mut spaced = String::with_capacity(folded.len());
    let mut last_space = true; // trims leading whitespace for free
    for c in folded.chars() {
        if c.is_alphanumeric() {
            spaced.push(c);
            last_space = false;
        } else if !last_space {
            spaced.push(' ');
            last_space = true;
        }
    }
    let mut tokens: Vec<&str> = spaced.split(' ').filter(|t| !t.is_empty()).collect();

    // Drop leading articles.
    while matches!(tokens.first(), Some(&"the" | &"a" | &"an")) {
        tokens.remove(0);
    }

    // Drop a trailing year, provider suffixes and season-one markers,
    // repeatedly: "Dune (2021) Hindi Dubbed" only exposes its year once
    // the dub suffix is gone, so the year drop must run inside the loop.
    loop {
        let before = tokens.len();
        // Trailing year: "(2021)" became "2021" after the punctuation pass.
        if let Some(last) = tokens.last()
            && is_year_token(last)
        {
            tokens.pop();
        }
        // Trailing "season 1" / "season 01".
        if tokens.len() >= 2
            && tokens[tokens.len() - 2] == "season"
            && matches!(tokens[tokens.len() - 1], "1" | "01")
        {
            tokens.truncate(tokens.len() - 2);
        }
        // Trailing "s01" / "s1".
        if matches!(tokens.last(), Some(&"s01" | &"s1")) {
            tokens.pop();
        }
        // Trailing dub/language suffixes.
        if tokens.len() >= 2
            && tokens[tokens.len() - 2] == "hindi"
            && matches!(tokens[tokens.len() - 1], "dubbed" | "dub")
        {
            tokens.truncate(tokens.len() - 2);
        }
        if matches!(tokens.last(), Some(&"hindi" | &"dubbed" | &"dub")) {
            tokens.pop();
        }
        if tokens.len() >= 2
            && tokens[tokens.len() - 2] == "dual"
            && tokens[tokens.len() - 1] == "audio"
        {
            tokens.truncate(tokens.len() - 2);
        }
        if tokens.len() >= 2
            && tokens[tokens.len() - 2] == "english"
            && matches!(tokens[tokens.len() - 1], "dubbed" | "dub" | "sub")
        {
            tokens.truncate(tokens.len() - 2);
        }
        if tokens.len() == before {
            break;
        }
    }

    tokens.join(" ")
}

fn is_year_token(token: &str) -> bool {
    token.len() == 4
        && token.bytes().all(|b| b.is_ascii_digit())
        && matches!(token.as_bytes()[0], b'1' | b'2')
}

/// Parse a 4-digit year out of a provider year string (`"2021"`,
/// `"2021-03-04"`, `"Release: 2021"`). Returns `None` when no year is found.
pub fn parse_year(raw: Option<&str>) -> Option<i32> {
    let s = raw?;
    let bytes = s.as_bytes();
    bytes.windows(4).find_map(|w| {
        if w.iter().all(|b| b.is_ascii_digit()) && matches!(w[0], b'1' | b'2') {
            std::str::from_utf8(w).ok()?.parse::<i32>().ok()
        } else {
            None
        }
    })
}

/// Jaccard overlap of the two token sets: |A ∩ B| / |A ∪ B|.
fn token_overlap(a: &str, b: &str) -> f32 {
    let a_set: std::collections::HashSet<&str> = a.split(' ').filter(|t| !t.is_empty()).collect();
    let b_set: std::collections::HashSet<&str> = b.split(' ').filter(|t| !t.is_empty()).collect();
    if a_set.is_empty() || b_set.is_empty() {
        return 0.0;
    }
    let inter = a_set.intersection(&b_set).count() as f32;
    let union = a_set.union(&b_set).count() as f32;
    inter / union
}

/// Normalised edit similarity: 1 − (levenshtein / max length). 1.0 is equal.
fn edit_similarity(a: &str, b: &str) -> f32 {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    let max_len = a.len().max(b.len()) as f32;
    if max_len == 0.0 {
        return 1.0;
    }
    // Single-row Levenshtein.
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0usize; b.len() + 1];
    for (i, ca) in a.iter().enumerate() {
        cur[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let cost = if ca == cb { 0 } else { 1 };
            cur[j + 1] = (prev[j + 1] + 1).min(cur[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    1.0 - (prev[b.len()] as f32 / max_len)
}

/// Score a search candidate against the title the user is watching.
///
/// Returns 0.0 when the candidate is not a match at all (type mismatch, year
/// mismatch ≥ 2, or title too dissimilar); otherwise a confidence in
/// [0.70, 1.0] per the thresholds in §3. `year` is the year of the title the
/// user is watching (`None` when unknown).
pub fn score_candidate(
    title: &str,
    year: Option<i32>,
    media_type: MediaType,
    candidate: &CatalogItem,
) -> f32 {
    // Type must match exactly — non-negotiable, kills most false positives.
    if candidate.media_type != media_type {
        return 0.0;
    }
    let norm_title = normalize_title(title);
    let norm_candidate = normalize_title(&candidate.title);
    if norm_title.is_empty() || norm_candidate.is_empty() {
        return 0.0;
    }

    // Title score: exact, else token overlap ≥ 0.85, else edit similarity
    // ≥ 0.9. Below both bars the candidate fails outright (§3) — a
    // near-miss like "Dune" vs "The Dunes" (edit 0.8) is not a match.
    let title_score = if norm_title == norm_candidate {
        1.0
    } else {
        let overlap = token_overlap(&norm_title, &norm_candidate);
        if overlap >= 0.85 {
            overlap
        } else {
            let edit = edit_similarity(&norm_title, &norm_candidate);
            if edit >= 0.9 {
                edit
            } else {
                return 0.0;
            }
        }
    };

    // Year gate: exact best, ±1 accepted, missing neutral, ≥2 fails.
    let cand_year = parse_year(candidate.year.as_deref());
    let year_adjust = match (year, cand_year) {
        (Some(want), Some(got)) => {
            let diff = (want - got).abs();
            if diff == 0 {
                0.0
            } else if diff == 1 {
                -0.07
            } else {
                return 0.0; // remake disambiguator: Dune 1984 vs 2021 vs 2024
            }
        }
        // Missing year on either side is neutral, not a failure.
        _ => -0.03,
    };
    (title_score + year_adjust).clamp(0.0, 1.0)
}

/// Config key for a per-title provider pin: normalised title + year + type.
/// Provider IDs are meaningless across providers, so the pin is keyed on the
/// title itself.
pub fn pin_key(title: &str, year: Option<i32>, media_type: MediaType) -> String {
    let type_str = match media_type {
        MediaType::Movie => "movie",
        MediaType::Series => "series",
    };
    format!(
        "{}|{}|{type_str}",
        normalize_title(title),
        year.map(|y| y.to_string()).unwrap_or_default()
    )
}

/// Match-cache key: normalised title + year + type.
pub fn match_cache_key(title: &str, year: Option<i32>, media_type: MediaType) -> String {
    pin_key(title, year, media_type)
}

/// Negative-cache key: match key + provider.
pub fn negative_cache_key(
    title: &str,
    year: Option<i32>,
    media_type: MediaType,
    provider: crate::providers::models::ProviderKind,
) -> String {
    format!("{}|{}", match_cache_key(title, year, media_type), provider.cache_key())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::models::{ProviderKind, ProviderMediaId};

    fn candidate(title: &str, year: Option<&str>, media_type: MediaType) -> CatalogItem {
        CatalogItem {
            id: ProviderMediaId {
                provider: ProviderKind::Dramachi,
                value: "1".to_string(),
            },
            title: title.to_string(),
            media_type,
            year: year.map(|y| y.to_string()),
            poster_url: None,
            season_count: None,
        }
    }

    #[test]
    fn normalize_strips_year_articles_and_punctuation() {
        assert_eq!(normalize_title("The Tenet (2020)"), "tenet");
        assert_eq!(normalize_title("Tenet 2020"), "tenet");
        assert_eq!(normalize_title("A Beautiful Mind"), "beautiful mind");
        assert_eq!(normalize_title("Dune: Part Two (2024)"), "dune part two");
        assert_eq!(normalize_title("  Solo   Leveling  "), "solo leveling");
    }

    #[test]
    fn normalize_drops_hindi_dub_suffixes() {
        assert_eq!(normalize_title("Tenet - Hindi Dubbed"), "tenet");
        assert_eq!(normalize_title("Tenet Hindi Dub"), "tenet");
        assert_eq!(normalize_title("Dune (2021) Hindi Dubbed"), "dune");
        assert_eq!(normalize_title("Overgeared Dual Audio"), "overgeared");
    }

    #[test]
    fn normalize_drops_season_one_but_keeps_later_seasons() {
        assert_eq!(normalize_title("Solo Leveling Season 1"), "solo leveling");
        assert_eq!(normalize_title("Solo Leveling S01"), "solo leveling");
        // Season 2 must NOT collapse onto season 1 — that is the trap.
        assert_eq!(normalize_title("Solo Leveling Season 2"), "solo leveling season 2");
        assert_eq!(normalize_title("Solo Leveling S02"), "solo leveling s02");
    }

    #[test]
    fn normalize_strips_diacritics() {
        assert_eq!(normalize_title("Amélie"), "amelie");
        assert_eq!(normalize_title("Café Society"), "cafe society");
        assert_eq!(normalize_title("Léon: The Professional"), "leon the professional");
    }

    #[test]
    fn dune_remake_trap_year_gate() {
        // Dune (2021) must not match Dune (1984) or Dune: Part Two (2024).
        let old = candidate("Dune 1984", Some("1984"), MediaType::Movie);
        assert_eq!(score_candidate("Dune", Some(2021), MediaType::Movie, &old), 0.0);
        let part_two = candidate("Dune Part Two 2024", Some("2024"), MediaType::Movie);
        assert_eq!(
            score_candidate("Dune", Some(2021), MediaType::Movie, &part_two),
            0.0
        );
        // And the right one scores a perfect auto-match.
        let right = candidate("Dune 2021", Some("2021"), MediaType::Movie);
        assert_eq!(
            score_candidate("Dune", Some(2021), MediaType::Movie, &right),
            1.0
        );
        // Part Two against a Part Two query is exact too.
        assert_eq!(
            score_candidate("Dune: Part Two", Some(2024), MediaType::Movie, &part_two),
            1.0
        );
    }

    #[test]
    fn dune_year_off_by_one_accepted() {
        // Providers disagree by a year on release vs air dates.
        let cand = candidate("Dune 2021", Some("2020"), MediaType::Movie);
        let score = score_candidate("Dune", Some(2021), MediaType::Movie, &cand);
        assert!(score >= AUTO_SWITCH_THRESHOLD, "score was {score}");
    }

    #[test]
    fn type_mismatch_fails_even_on_exact_title() {
        // Same-name movie vs series is the classic false positive.
        let series = candidate("Dune", Some("2021"), MediaType::Series);
        assert_eq!(score_candidate("Dune", Some(2021), MediaType::Movie, &series), 0.0);
        let movie = candidate("Dune", Some("2021"), MediaType::Movie);
        assert_eq!(
            score_candidate("Dune", Some(2021), MediaType::Series, &movie),
            0.0
        );
    }

    #[test]
    fn solo_leveling_season_two_is_not_season_one() {
        let s2 = candidate("Solo Leveling Season 2", Some("2024"), MediaType::Series);
        assert_eq!(
            score_candidate("Solo Leveling", Some(2024), MediaType::Series, &s2),
            0.0
        );
        let s1 = candidate("Solo Leveling", Some("2024"), MediaType::Series);
        assert_eq!(
            score_candidate("Solo Leveling", Some(2024), MediaType::Series, &s1),
            1.0
        );
        // …but asking for season 2 finds season 2.
        assert_eq!(
            score_candidate("Solo Leveling Season 2", Some(2024), MediaType::Series, &s2),
            1.0
        );
    }

    #[test]
    fn missing_year_is_neutral_not_failure() {
        let no_year = candidate("Tenet", None, MediaType::Movie);
        let score = score_candidate("Tenet", Some(2020), MediaType::Movie, &no_year);
        assert!(score >= AUTO_SWITCH_THRESHOLD, "score was {score}");
        let no_year_query = candidate("Tenet 2020", Some("2020"), MediaType::Movie);
        let score = score_candidate("Tenet", None, MediaType::Movie, &no_year_query);
        assert!(score >= AUTO_SWITCH_THRESHOLD, "score was {score}");
    }

    #[test]
    fn hindi_dub_suffix_matches_plain_title() {
        let dub = candidate("Tenet Hindi Dubbed", Some("2020"), MediaType::Movie);
        assert_eq!(
            score_candidate("Tenet", Some(2020), MediaType::Movie, &dub),
            1.0
        );
    }

    #[test]
    fn live_probe_titles_score_as_expected() {
        // Shapes taken from the live Dramachi / 4KHDHub probes (2026-12-10):
        // Dramachi returns "Tenet 2020", "Solo Leveling", "Dune 2021",
        // "Dune Part Two 2024"; 4KHDHub lists "Dune: Part Two".
        assert_eq!(
            score_candidate(
                "Tenet",
                Some(2020),
                MediaType::Movie,
                &candidate("Tenet 2020", Some("2020"), MediaType::Movie)
            ),
            1.0
        );
        assert_eq!(
            score_candidate(
                "Solo Leveling",
                Some(2024),
                MediaType::Series,
                &candidate("Solo Leveling", Some("2024"), MediaType::Series)
            ),
            1.0
        );
        // "The Dunes 2021" must not steal a "Dune" (2021) match.
        assert_eq!(
            score_candidate(
                "Dune",
                Some(2021),
                MediaType::Movie,
                &candidate("The Dunes 2021", Some("2021"), MediaType::Movie)
            ),
            0.0
        );
        // "Children of Dune" (2003, series) fails on both type and year.
        assert_eq!(
            score_candidate(
                "Dune",
                Some(2021),
                MediaType::Movie,
                &candidate("Children of Dune 2003", Some("2003"), MediaType::Series)
            ),
            0.0
        );
    }

    #[test]
    fn fuzzy_title_lands_in_ask_band_not_auto() {
        // One token different out of seven: token overlap 6/7 ≈ 0.857 —
        // close enough to ask about, never to auto-play.
        let cand = candidate(
            "Harry Potter and the Sorcerer's Stone",
            Some("2001"),
            MediaType::Movie,
        );
        let score = score_candidate(
            "Harry Potter and the Sorcerer Stone",
            Some(2001),
            MediaType::Movie,
            &cand,
        );
        assert!(score >= ASK_THRESHOLD, "score was {score}");
        assert!(score < AUTO_SWITCH_THRESHOLD, "score was {score}");
        // And a clearly different title fails outright.
        let other = candidate("Tenet Reloaded", Some("2020"), MediaType::Movie);
        assert_eq!(
            score_candidate("Tenet", Some(2020), MediaType::Movie, &other),
            0.0
        );
    }

    #[test]
    fn parse_year_finds_four_digit_years() {
        assert_eq!(parse_year(Some("2021")), Some(2021));
        assert_eq!(parse_year(Some("2021-03-04")), Some(2021));
        assert_eq!(parse_year(None), None);
        assert_eq!(parse_year(Some("unknown")), None);
    }

    #[test]
    fn pin_key_is_stable_across_provider_spellings() {
        let a = pin_key("Tenet - Hindi Dubbed", Some(2020), MediaType::Movie);
        let b = pin_key("Tenet (2020)", Some(2020), MediaType::Movie);
        assert_eq!(a, b);
        assert_ne!(
            a,
            pin_key("Tenet", Some(2020), MediaType::Series),
            "type is part of the key"
        );
    }
}

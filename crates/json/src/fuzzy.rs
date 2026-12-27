//! Shared completion matching compatible with CodeMirror's default fuzzy mode.

/// Score a completion candidate against editor input. Higher scores are
/// better; `None` means the candidate does not match.
///
/// The ranking mirrors CodeMirror's important ordering guarantees: exact and
/// prefix matches win, followed by word-boundary and contiguous matches, with
/// general subsequences available for queries of at least three characters.
/// Like CodeMirror, a one-character query only matches the start of a label so
/// very broad menus remain useful.
pub fn fuzzy_completion_score(candidate: &str, query: &str) -> Option<i32> {
    if query.is_empty() {
        return Some(-100);
    }
    if candidate == query {
        return Some(0);
    }
    if candidate.starts_with(query) {
        return Some(-100);
    }
    // The ASCII path folds case per byte, so one-off scoring needs no
    // prepared query and allocates nothing.
    if candidate.is_ascii() && query.is_ascii() {
        return score_ascii(candidate, query);
    }
    FuzzyQuery::new(query).score_generic(candidate)
}

/// Prepared query shared across all candidates in a completion request.
pub struct FuzzyQuery<'a> {
    query: &'a str,
    query_chars: Vec<char>,
    folded_query: String,
    folded_query_chars: Vec<char>,
    /// Case-folded byte presence of an ASCII query, for rejecting candidates early.
    ascii_mask: u128,
}
impl<'a> FuzzyQuery<'a> {
    pub fn new(query: &'a str) -> Self {
        let folded_query = query.to_lowercase();
        let folded_query_chars = folded_query.chars().collect();
        Self {
            query,
            query_chars: query.chars().collect(),
            folded_query,
            folded_query_chars,
            ascii_mask: if query.is_ascii() {
                ascii_mask(query.as_bytes())
            } else {
                0
            },
        }
    }
    pub fn score(&self, candidate: &str) -> Option<i32> {
        let query = self.query;
        if query.is_empty() {
            return Some(-100);
        }
        // Most Molang labels hit these paths without allocating candidate metadata.
        if candidate == query {
            return Some(0);
        }
        if candidate.starts_with(query) {
            return Some(-100);
        }
        if candidate.is_ascii() && query.is_ascii() {
            return score_ascii_masked(candidate, query, self.ascii_mask);
        }
        self.score_generic(candidate)
    }

    fn score_generic(&self, candidate: &str) -> Option<i32> {
        let query = self.query;
        if query.is_empty() {
            return Some(-100);
        }
        let candidate_chars = candidate.chars().collect::<Vec<_>>();
        let query_chars = &self.query_chars;
        if candidate_chars.len() < query_chars.len() {
            return None;
        }

        let folded_candidate = candidate.to_lowercase();
        let folded_query = &self.folded_query;
        if candidate == query {
            return Some(0);
        }
        if candidate.starts_with(query) {
            return Some(-100);
        }
        if folded_candidate.starts_with(folded_query.as_str()) {
            return Some(-300 - candidate_chars.len() as i32);
        }
        if query_chars.len() == 1 {
            return None;
        }
        if let Some(offset) = candidate.find(query) {
            return Some(-700 - offset as i32 - candidate_chars.len() as i32);
        }
        if let Some(offset) = folded_candidate.find(folded_query.as_str()) {
            return Some(-900 - offset as i32 - candidate_chars.len() as i32);
        }

        let folded_query_chars = &self.folded_query_chars;
        let mut word_index = 0usize;
        let mut word_gap = 0i32;
        let mut previous_was_word = false;
        for (index, character) in candidate_chars.iter().copied().enumerate() {
            let is_word = character.is_alphanumeric();
            let is_boundary = index == 0
                || (!previous_was_word && is_word)
                || (character.is_uppercase()
                    && candidate_chars
                        .get(index.saturating_sub(1))
                        .is_some_and(|previous| previous.is_lowercase()));
            if is_boundary && word_index < folded_query_chars.len() {
                let folded = character.to_lowercase().next().unwrap_or(character);
                if folded == folded_query_chars[word_index] {
                    if index > 0 {
                        word_gap += 1;
                    }
                    word_index += 1;
                }
            }
            previous_was_word = is_word;
        }
        if word_index == folded_query_chars.len() {
            return Some(-100 - word_gap * 100 - candidate_chars.len() as i32);
        }

        // CodeMirror deliberately rejects broad two-character gapped matches.
        if query_chars.len() == 2 {
            return None;
        }
        let mut query_index = 0usize;
        let mut first = None;
        let mut previous = None;
        let mut gaps = 0i32;
        for (index, character) in candidate_chars.iter().copied().enumerate() {
            if query_index == folded_query_chars.len() {
                break;
            }
            let folded = character.to_lowercase().next().unwrap_or(character);
            if folded == folded_query_chars[query_index] {
                first.get_or_insert(index);
                if previous.is_some_and(|previous| index > previous + 1) {
                    gaps += 1;
                }
                previous = Some(index);
                query_index += 1;
            }
        }
        (query_index == folded_query_chars.len()).then(|| {
            -1_300
                - first.unwrap_or_default() as i32 * 10
                - gaps * 100
                - candidate_chars.len() as i32
        })
    }
}

/// Case-folded byte presence for rejecting impossible ASCII matches.
/// Non-ASCII names need character comparisons instead.
pub fn ascii_letters(text: &str) -> Option<u128> {
    text.is_ascii().then(|| ascii_mask(text.as_bytes()))
}

/// Bit set of the case-folded bytes in ASCII text.
fn ascii_mask(bytes: &[u8]) -> u128 {
    bytes
        .iter()
        .fold(0, |mask, byte| mask | 1u128 << byte.to_ascii_lowercase())
}

/// [`FuzzyQuery::score_generic`] for ASCII text, folding case per byte.
fn score_ascii(candidate: &str, query_text: &str) -> Option<i32> {
    score_ascii_masked(candidate, query_text, 0)
}

/// `query_mask` is the query's [`ascii_mask`], or `0` to compute it on demand
/// (a non-empty query always has a non-zero mask).
fn score_ascii_masked(candidate: &str, query_text: &str, query_mask: u128) -> Option<i32> {
    let bytes = candidate.as_bytes();
    let query = query_text.as_bytes();
    let length = bytes.len() as i32;
    if bytes.len() < query.len() {
        return None;
    }
    if bytes[..query.len()].eq_ignore_ascii_case(query) {
        return Some(-300 - length);
    }
    if query.len() == 1 {
        return None;
    }
    // Every remaining tier (substring, word boundary, subsequence) needs each
    // query byte to occur in the candidate, so most non-matches stop here.
    let query_mask = if query_mask == 0 {
        ascii_mask(query)
    } else {
        query_mask
    };
    if query_mask & !ascii_mask(bytes) != 0 {
        return None;
    }
    // One pass finds the first exact-case occurrence (which wins) and the first
    // case-insensitive one (the fallback).
    let mut folded_offset = None;
    let first = query[0].to_ascii_lowercase();
    for offset in 0..=bytes.len() - query.len() {
        if bytes[offset].to_ascii_lowercase() != first {
            continue;
        }
        let window = &bytes[offset..offset + query.len()];
        if window == query {
            return Some(-700 - offset as i32 - length);
        }
        if folded_offset.is_none() && window.eq_ignore_ascii_case(query) {
            folded_offset = Some(offset);
        }
    }
    if let Some(offset) = folded_offset {
        return Some(-900 - offset as i32 - length);
    }
    // Both remaining tiers match the query's bytes in order, case-folded: a
    // word-boundary match is also a subsequence. So the greedy subsequence
    // walk, which the last tier scores, runs before the word scan; when it
    // fails, neither tier can match. Most candidates that share the query's
    // bytes stop here.
    let mut query_index = 0;
    let mut subsequence_start = None;
    let mut previous = None;
    let mut gaps = 0;
    for (index, &character) in bytes.iter().enumerate() {
        if query_index == query.len() {
            break;
        }
        if character.eq_ignore_ascii_case(&query[query_index]) {
            subsequence_start.get_or_insert(index);
            if previous.is_some_and(|previous| index > previous + 1) {
                gaps += 1;
            }
            previous = Some(index);
            query_index += 1;
        }
    }
    if query_index < query.len() {
        return None;
    }
    let mut word_index = 0;
    let mut word_gap = 0;
    let mut previous_was_word = false;
    for (index, &character) in bytes.iter().enumerate() {
        let is_word = character.is_ascii_alphanumeric();
        let is_boundary = index == 0
            || (!previous_was_word && is_word)
            || (character.is_ascii_uppercase() && bytes[index - 1].is_ascii_lowercase());
        if is_boundary
            && word_index < query.len()
            && character.eq_ignore_ascii_case(&query[word_index])
        {
            if index > 0 {
                word_gap += 1;
            }
            word_index += 1;
        }
        previous_was_word = is_word;
    }
    if word_index == query.len() {
        return Some(-100 - word_gap * 100 - length);
    }
    if query.len() == 2 {
        return None;
    }
    Some(-1300 - subsequence_start.unwrap_or_default() as i32 * 10 - gaps * 100 - length)
}

#[cfg(test)]
mod tests {
    use super::fuzzy_completion_score;

    #[test]
    fn ascii_fast_path_matches_unicode_algorithm() {
        let mut values = vec![
            String::new(),
            "math.sqrt".into(),
            "query.life_time".into(),
            "format_version".into(),
            "Éclair".into(),
            "İstanbul".into(),
            "ßSS".into(),
            "a🙂b".into(),
        ];
        for a in "aAb_.".chars() {
            values.push(a.to_string());
            for b in "aAb_.".chars() {
                values.push(format!("{a}{b}"));
                for c in "aAb_.".chars() {
                    values.push(format!("{a}{b}{c}"));
                }
            }
        }
        for query in &values {
            let prepared = super::FuzzyQuery::new(query);
            for candidate in &values {
                assert_eq!(
                    prepared.score(candidate),
                    prepared.score_generic(candidate),
                    "candidate={candidate:?}, query={query:?}"
                );
            }
        }
    }

    #[test]
    fn ascii_fast_path_matches_unicode_algorithm_on_random_identifiers() {
        let mut seed = 0x9e37_79b9_u64;
        let mut next = move || {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 33) as usize
        };
        const ALPHABET: &[u8] = b"abcdeABCDE_.:/-0123xyzXYZ ";
        let mut word = |max: usize| -> String {
            (0..next() % (max + 1))
                .map(|_| ALPHABET[next() % ALPHABET.len()] as char)
                .collect()
        };
        let candidates: Vec<String> = (0..400).map(|_| word(16)).collect();
        for _ in 0..400 {
            let query = word(5);
            let prepared = super::FuzzyQuery::new(&query);
            for candidate in &candidates {
                assert_eq!(
                    prepared.score(candidate),
                    prepared.score_generic(candidate),
                    "candidate={candidate:?}, query={query:?}"
                );
                assert_eq!(
                    fuzzy_completion_score(candidate, &query),
                    prepared.score_generic(candidate),
                    "one-off: candidate={candidate:?}, query={query:?}"
                );
            }
        }
    }

    #[test]
    fn ranks_completion_matches_like_the_editor() {
        let score = |candidate| fuzzy_completion_score(candidate, "fvr");
        assert!(score("format_version").is_some());
        assert!(score("version").is_none());
        assert!(fuzzy_completion_score("banana", "bnn").is_some());
        assert!(fuzzy_completion_score("banana", "bn").is_none());
        assert!(fuzzy_completion_score("banana", "x").is_none());
        assert!(
            fuzzy_completion_score("format_version", "for")
                > fuzzy_completion_score("before", "for")
        );
    }
}

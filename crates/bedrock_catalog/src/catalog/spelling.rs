//! Which known name a written one was probably meant to be: [`suggest`] finds
//! the one a message asks about, [`closest`] those that quick fixes offer.
//!
//! Both read every known name. Where many findings choose from one long list,
//! its [`Outlines`] rule out nearly all of them first.

use std::fmt::Write as _;

use salp_json::{fuzzy_completion_score, has_in_order, letters_twice, FuzzyQuery};

use super::MAX_SCHEMA_FIXES;

/// The letters of each name in a list, side by side so that a scan compares many
/// at a time and reads no text.
pub(super) struct Outlines(Vec<u64>);

impl Outlines {
    pub(super) fn new<'n>(names: impl Iterator<Item = &'n str>) -> Self {
        Self(names.map(letters_twice).collect())
    }

    /// The places of all names [`suggest`] or [`closest`] could pick for
    /// `written`, in order, and of some they will not.
    pub(super) fn candidates(&self, written: &str) -> Vec<usize> {
        /// Names compared before looking whether one of them fits.
        const BLOCK: usize = 8;
        let letters = letters_twice(written);
        // One edit takes at most one letter away and brings at most one.
        let limit = 2 * edit_limit(written) as u32;
        let fits = |other: u64| {
            // Without its namespace, or abbreviated, a name has no new letters.
            (letters & !other == 0)
                | (other & !letters == 0)
                | ((letters ^ other).count_ones() <= limit)
        };
        let mut found = Vec::new();
        for (block, names) in self.0.chunks(BLOCK).enumerate() {
            if names.iter().fold(false, |any, name| any | fits(*name)) {
                let places = (0..names.len()).filter(|at| fits(names[*at]));
                found.extend(places.map(|at| block * BLOCK + at));
            }
        }
        found
    }
}

/// How many edits may lie between `written` and the name it was meant to be.
fn edit_limit(written: &str) -> usize {
    let local = written.split_once(':').map_or(written, |(_, local)| local);
    match local.chars().count() {
        // Its namespace tells even a short name from an unrelated word.
        0..=2 => usize::from(local.len() < written.len()),
        3..=5 => 1,
        6..=11 => 2,
        _ => 3,
    }
}

/// The places of the names closest to `written`, best first. Of equally close
/// ones, the first come first.
pub(super) fn closest<'n>(
    written: &str,
    names: impl Iterator<Item = (usize, &'n str)>,
) -> impl Iterator<Item = usize> {
    let query = FuzzyQuery::new(written);
    let mut ranked = [None; MAX_SCHEMA_FIXES];
    for (at, name) in names {
        let score = if has_in_order(name, written) {
            query.score(name)
        } else if has_in_order(written, name) {
            fuzzy_completion_score(written, name)
        } else {
            None
        };
        let Some(score) = score else { continue };
        if let Some(rank) = ranked
            .iter()
            .position(|slot| slot.is_none_or(|(prior, _)| score > prior))
        {
            ranked[rank..].rotate_right(1);
            ranked[rank] = Some((score, at));
        }
    }
    ranked.into_iter().flatten().map(|(_, at)| at)
}

/// `message`, naming the `suggestion` if there is one.
pub(super) fn did_you_mean(mut message: String, suggestion: Option<&str>) -> String {
    if let Some(suggestion) = suggestion {
        let _ = write!(message, " Did you mean `{suggestion}`?");
    }
    message
}

/// The candidate `written` most plausibly misspells: a missing namespace, a
/// case slip, or a small edit (Damerau–Levenshtein) relative to the length of
/// its name without the namespace.
pub(super) fn suggest<'c>(
    written: &str,
    candidates: impl Iterator<Item = &'c str>,
) -> Option<&'c str> {
    let limit = edit_limit(written);
    let letters = salp_json::ascii_letters(written);
    let mut best: Option<(usize, &'c str)> = None;
    for candidate in candidates {
        if candidate == written {
            return None;
        }
        let distance = if candidate.eq_ignore_ascii_case(written)
            || candidate
                .strip_suffix(written)
                .and_then(|before| before.strip_suffix(':'))
                .is_some_and(|namespace| !namespace.contains(':'))
        {
            0
        } else {
            // A tie cannot replace the first winner. Still look for an
            // exact match, which suppresses even a zero-distance suggestion.
            let Some(bound) = best.map_or(Some(limit), |(d, _)| d.checked_sub(1)) else {
                continue;
            };
            if let Some(a) = letters {
                // Avoid building a mask for a name that cannot fit. Only
                // ASCII byte lengths are also character counts.
                if written.len().abs_diff(candidate.len()) > bound && candidate.is_ascii() {
                    continue;
                }
                if let Some(b) = salp_json::ascii_letters(candidate) {
                    // One edit can introduce and remove at most one letter.
                    if (a & !b).count_ones() as usize > bound
                        || (b & !a).count_ones() as usize > bound
                    {
                        continue;
                    }
                }
            }
            match edit_distance(written, candidate, bound) {
                Some(distance) => distance,
                None => continue,
            }
        };
        if best.is_none_or(|(known, _)| distance < known) {
            best = Some((distance, candidate));
        }
    }
    best.map(|(_, candidate)| candidate)
}

/// Optimal string alignment distance, or `None` beyond `limit`.
pub(super) fn edit_distance(a: &str, b: &str, limit: usize) -> Option<usize> {
    if a.len().abs_diff(b.len()) > limit * 4 {
        return None;
    }
    if a.is_ascii() && b.is_ascii() {
        return alignment_distance(a.as_bytes(), b.as_bytes(), limit);
    }
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    alignment_distance(&a, &b, limit)
}

/// Rows of names up to this long fit on the stack.
const STACK_WIDTH: usize = 64;

fn alignment_distance<T: PartialEq>(a: &[T], b: &[T], limit: usize) -> Option<usize> {
    if a.len().abs_diff(b.len()) > limit {
        return None;
    }
    // A shared namespace or suffix needs no edits. Trim on character
    // boundaries on the Unicode path, and never overlap the two ends.
    let prefix = a.iter().zip(b).take_while(|(a, b)| a == b).count();
    let (a, b) = (&a[prefix..], &b[prefix..]);
    let suffix = a
        .iter()
        .rev()
        .zip(b.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let (a, b) = (&a[..a.len() - suffix], &b[..b.len() - suffix]);
    if a.is_empty() || b.is_empty() {
        return Some(a.len() + b.len());
    }
    let width = b.len() + 1;
    let mut stack = [0usize; 3 * STACK_WIDTH];
    let mut heap = Vec::new();
    let rows: &mut [usize] = if width <= STACK_WIDTH {
        &mut stack[..3 * width]
    } else {
        heap.resize(3 * width, 0);
        &mut heap
    };
    for (j, cell) in rows[..width].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=a.len() {
        let (current, previous, before) = (i % 3, (i + 2) % 3, (i + 1) % 3);
        rows[current * width] = i;
        let mut smallest = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut value = (rows[previous * width + j] + 1)
                .min(rows[current * width + j - 1] + 1)
                .min(rows[previous * width + j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                value = value.min(rows[before * width + j - 2] + 1);
            }
            rows[current * width + j] = value;
            smallest = smallest.min(value);
        }
        if smallest > limit {
            return None;
        }
    }
    let distance = rows[(a.len() % 3) * width + b.len()];
    (distance <= limit).then_some(distance)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Independent full matrix, with no pruning or trimming.
    fn reference_distance(a: &str, b: &str) -> usize {
        let a = a.chars().collect::<Vec<_>>();
        let b = b.chars().collect::<Vec<_>>();
        let mut rows = vec![(0..=b.len()).collect::<Vec<_>>(); a.len() + 1];
        for i in 1..=a.len() {
            rows[i][0] = i;
            for j in 1..=b.len() {
                rows[i][j] = (rows[i - 1][j] + 1)
                    .min(rows[i][j - 1] + 1)
                    .min(rows[i - 1][j - 1] + usize::from(a[i - 1] != b[j - 1]));
                if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                    rows[i][j] = rows[i][j].min(rows[i - 2][j - 2] + 1);
                }
            }
        }
        rows[a.len()][b.len()]
    }

    #[test]
    fn random_names_preserve_suggestions_ties_and_fix_order() {
        let mut seed = 63_u32;
        let mut next = |n: usize| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as usize % n
        };
        let alphabet = ['a', 'b', 'A', 'c', '_', ':', 'é', '猫', 'İ', '😀'];
        for round in 0..800 {
            let mut word = || {
                let mut name = ["", "minecraft:", "試:", ""][next(4)].to_owned();
                for _ in 0..next(13) {
                    name.push(alphabet[next(if round % 2 == 0 { 6 } else { 10 })]);
                }
                name
            };
            let written = word();
            let mut names = (0..40).map(|_| word()).collect::<Vec<_>>();
            names.extend([format!("{written}a"), format!("{written}b")]);
            if round % 7 == 0 {
                names.push(format!("ns:{written}"));
            }
            if round % 9 == 0 {
                names.push(written.to_ascii_uppercase());
            }
            if round % 11 == 0 {
                names.push(written.clone());
            }
            names.sort();
            names.dedup();
            let limit = edit_limit(&written);
            let mut ranked = Vec::new();
            let mut best = None;
            for (at, name) in names.iter().enumerate() {
                let distance = reference_distance(&written, name);
                assert_eq!(
                    edit_distance(&written, name, limit),
                    (distance <= limit).then_some(distance),
                    "{written:?} {name:?}"
                );
                let distance = if name.eq_ignore_ascii_case(&written)
                    || name
                        .split_once(':')
                        .is_some_and(|(_, local)| local == written)
                {
                    0
                } else {
                    distance
                };
                if distance <= limit && best.is_none_or(|(d, _)| d > distance) {
                    best = Some((distance, name.as_str()));
                }
                if let Some(score) = fuzzy_completion_score(name, &written)
                    .or_else(|| fuzzy_completion_score(&written, name))
                {
                    ranked.push((score, at));
                }
            }
            let expected = best
                .map(|(_, name)| name)
                .filter(|_| !names.contains(&written));
            ranked.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
            let nearest = ranked.into_iter().take(MAX_SCHEMA_FIXES);
            let nearest = nearest.map(|(_, at)| at).collect::<Vec<_>>();
            // The outlines rule out no name either search would pick.
            let everything = (0..names.len()).collect();
            let outlined = Outlines::new(names.iter().map(String::as_str)).candidates(&written);
            for places in [everything, outlined] {
                let read = places.iter().map(|at| (*at, names[*at].as_str()));
                assert_eq!(
                    suggest(&written, read.clone().map(|(_, name)| name)),
                    expected
                );
                assert_eq!(closest(&written, read).collect::<Vec<_>>(), nearest);
            }
        }
    }

    #[test]
    fn edit_distance_counts_characters_on_every_path() {
        assert_eq!(edit_distance("health", "helath", 2), Some(1));
        assert_eq!(edit_distance("health", "hxalty", 2), Some(2));
        assert_eq!(edit_distance("health", "hx", 2), None);
        // Multibyte names count characters, not bytes.
        assert_eq!(edit_distance("größe", "grösse", 2), Some(2));
        assert_eq!(edit_distance("ééé", "abc", 3), Some(3));
        let long = "a".repeat(100);
        assert_eq!(edit_distance(&long, &format!("{long}b"), 1), Some(1));
    }

    #[test]
    fn suggestions_cover_namespaces_case_and_small_edits() {
        let names = ["minecraft:health", "minecraft:movement", "format_version"];
        assert_eq!(
            suggest("health", names.into_iter()),
            Some("minecraft:health")
        );
        assert_eq!(
            suggest("minecraft:helth", names.into_iter()),
            Some("minecraft:health")
        );
        assert_eq!(
            suggest("Format_Version", names.into_iter()),
            Some("format_version")
        );
        assert_eq!(
            suggest("fromat_version", names.into_iter()),
            Some("format_version")
        );
        assert_eq!(suggest("speed", names.into_iter()), None);
    }
}

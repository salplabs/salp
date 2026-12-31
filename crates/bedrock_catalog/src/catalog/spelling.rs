//! Which known name a written one was probably meant to be.

use std::fmt::Write as _;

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
    let local = written.split_once(':').map_or(written, |(_, local)| local);
    let limit = match local.chars().count() {
        // Its namespace tells even a short name from an unrelated word.
        0..=2 => usize::from(local.len() < written.len()),
        3..=5 => 1,
        6..=11 => 2,
        _ => 3,
    };
    let letters = salp_json::ascii_letters(written);
    let mut best: Option<(usize, &'c str)> = None;
    for candidate in candidates {
        if candidate == written {
            return None;
        }
        let distance = if candidate.eq_ignore_ascii_case(written)
            || candidate
                .split_once(':')
                .is_some_and(|(_, local)| local == written)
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

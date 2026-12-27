//! Match the literal fragments of a computed import without wildcard backtracking.

#[derive(Clone)]
pub(super) struct Pattern {
    pub parts: Vec<String>,
}

impl Pattern {
    pub fn prefix(&self) -> &str {
        &self.parts[0]
    }

    pub fn matches(&self, value: &str) -> bool {
        let Some(mut remaining) = value.strip_prefix(self.prefix()) else {
            return false;
        };
        let Some((suffix, middle)) = self.parts[1..].split_last() else {
            return remaining.is_empty();
        };
        let single_segment = !self.prefix().is_empty();
        // Each wildcard has the same alphabet, so the earliest occurrence of
        // an interior literal leaves every possible later match available.
        // Relative templates cannot consume '/' through a wildcard; if an
        // earlier slash is skipped, no later occurrence can repair that gap.
        for literal in middle {
            let Some(offset) = remaining.find(literal) else {
                return false;
            };
            if single_segment && remaining[..offset].contains('/') {
                return false;
            }
            remaining = &remaining[offset + literal.len()..];
        }
        // The final literal is anchored. Treating it as another interior
        // literal would incorrectly reject a later suffix occurrence.
        let Some(wildcard) = remaining.strip_suffix(suffix) else {
            return false;
        };
        !single_segment || !wildcard.contains('/')
    }
}

#[cfg(test)]
mod tests {
    use super::Pattern;

    fn reference(parts: &[String], value: &str) -> bool {
        fn remaining(parts: &[String], value: &str, single_segment: bool) -> bool {
            let Some((part, tail)) = parts.split_first() else {
                return value.is_empty();
            };
            value
                .char_indices()
                .map(|(i, _)| i)
                .chain(std::iter::once(value.len()))
                .take_while(|&i| !single_segment || !value[..i].contains('/'))
                .any(|i| {
                    value[i..]
                        .strip_prefix(part)
                        .is_some_and(|rest| remaining(tail, rest, single_segment))
                })
        }
        value
            .strip_prefix(&parts[0])
            .is_some_and(|rest| remaining(&parts[1..], rest, !parts[0].is_empty()))
    }

    fn strings(alphabet: &[&str], max_len: usize) -> Vec<String> {
        let mut values = vec![String::new()];
        let mut layer = vec![String::new()];
        for _ in 0..max_len {
            layer = layer
                .iter()
                .flat_map(|prefix| alphabet.iter().map(move |item| format!("{prefix}{item}")))
                .collect();
            values.extend(layer.iter().cloned());
        }
        values
    }

    #[test]
    fn greedy_matching_agrees_with_exhaustive_reference() {
        let values = strings(&["a", "/", "é"], 5);
        let fragments = strings(&["a", "/", "é"], 1);
        for prefix in &fragments {
            for first in &fragments {
                for second in &fragments {
                    for suffix in &fragments {
                        let pattern = Pattern {
                            parts: vec![
                                prefix.clone(),
                                first.clone(),
                                second.clone(),
                                suffix.clone(),
                            ],
                        };
                        for value in &values {
                            assert_eq!(
                                pattern.matches(value),
                                reference(&pattern.parts, value),
                                "parts {:?}, value {value:?}",
                                pattern.parts
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn anchored_suffix_and_overlapping_fragments() {
        for (parts, value, expected) in [
            (vec!["./", "aa", "a.js"], "./aaaaa.js", true),
            (vec!["./", "aa", "aaa.js"], "./aaaa.js", false),
            (vec!["./", "/a", "b.js"], "./x/ayb.js", true),
            (vec!["./", "/a", "b.js"], "./x/y/ab.js", false),
            (vec!["./", "a", "b.js"], "./a/xab.js", false),
            (vec!["", "a", "b.js"], "nested/a/xab.js", true),
            (vec!["./", "雪", "😀.js"], "./é雪x😀.js", true),
            (vec!["./", "", ""], "./x", true),
            (vec!["./a.js"], "./a.js", true),
            (vec!["./a.js"], "./a.jsx", false),
        ] {
            let pattern = Pattern {
                parts: parts.into_iter().map(str::to_owned).collect(),
            };
            assert_eq!(
                pattern.matches(value),
                expected,
                "{:?} {value}",
                pattern.parts
            );
            assert_eq!(pattern.matches(value), reference(&pattern.parts, value));
        }
    }

    #[test]
    fn seeded_multicharacter_fragments_match_reference() {
        fn next(seed: &mut u64) -> usize {
            *seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            (*seed >> 32) as usize
        }
        fn text(seed: &mut u64, maximum: usize) -> String {
            let length = next(seed) % (maximum + 1);
            (0..length)
                .map(|_| ["a", "b", "/", "é", "😀"][next(seed) % 5])
                .collect()
        }
        let mut seed = 287_u64;
        for trial in 0..5000 {
            let count = 1 + next(&mut seed) % 6;
            let parts = (0..count).map(|_| text(&mut seed, 3)).collect::<Vec<_>>();
            let value = if trial % 2 == 0 {
                let mut value = parts[0].clone();
                for literal in &parts[1..] {
                    value.push_str(&text(&mut seed, 3));
                    value.push_str(literal);
                }
                value
            } else {
                text(&mut seed, 16)
            };
            let pattern = Pattern { parts };
            assert_eq!(
                pattern.matches(&value),
                reference(&pattern.parts, &value),
                "trial {trial}: {:?} {value:?}",
                pattern.parts
            );
        }
    }

    #[test]
    fn repeated_literals_do_not_backtrack() {
        let pattern = Pattern {
            parts: std::iter::once("./".to_owned())
                .chain(std::iter::repeat_n("a".to_owned(), 32))
                .chain(std::iter::once("missing.js".to_owned()))
                .collect(),
        };
        assert!(!pattern.matches(&format!("./{}.js", "a".repeat(4096))));
    }
}

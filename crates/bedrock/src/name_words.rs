//! The names a file's text writes, for uses the index does not type:
//! commands, scripts and JSON UI naming assets, and any file naming a
//! translation key.

use crate::SortedNames;
use std::collections::BTreeMap;

/// Split per file, so an edit splits one file again.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct NameWords {
    /// Words with a `.` or `:`, as identifiers and translation keys have.
    dotted: SortedNames,
    /// Other words, only of files that name assets.
    plain: SortedNames,
    /// Ends of string parts that end in a separator, which something is
    /// appended to (`'demo.quest.' + id`, `` `demo:${name}` ``).
    prefixes: SortedNames,
}

/// A standalone session has both sides of each change. Retain one count
/// per distinct word instead of every file's words plus merged copies.
#[derive(Default)]
pub(crate) struct WordCounts {
    words: BTreeMap<Box<str>, usize>,
    prefixes: BTreeMap<Box<str>, usize>,
}

impl WordCounts {
    pub(crate) fn change(&mut self, before: Option<&str>, after: Option<&str>) -> bool {
        let before = before
            .map(|text| NameWords::of(text, false))
            .unwrap_or_default();
        let after = after
            .map(|text| NameWords::of(text, false))
            .unwrap_or_default();
        if before == after {
            return false;
        }
        let mut changed = false;
        for (counts, old, new) in [
            (&mut self.words, &before.dotted, &after.dotted),
            (&mut self.prefixes, &before.prefixes, &after.prefixes),
        ] {
            for word in old.iter().filter(|word| !new.contains(word)) {
                let count = counts.get_mut(word).expect("word in previous revision");
                *count -= 1;
                if *count == 0 {
                    counts.remove(word);
                    changed = true;
                }
            }
            for word in new.iter().filter(|word| !old.contains(word)) {
                if let Some(count) = counts.get_mut(word) {
                    *count += 1;
                } else {
                    counts.insert(word.into(), 1);
                    changed = true;
                }
            }
        }
        changed
    }

    pub(crate) fn writes(&self, name: &str) -> bool {
        self.words.contains_key(trim(name))
    }
    pub(crate) fn has_prefixes(&self) -> bool {
        !self.prefixes.is_empty()
    }
    pub(crate) fn appends_to(&self, prefix: &str) -> bool {
        self.prefixes.contains_key(prefix)
    }
}

impl NameWords {
    /// `plain` keeps words without `.` and `:` too.
    pub(crate) fn of(source: &str, plain: bool) -> Self {
        let mut dotted = Vec::new();
        let mut others = Vec::new();
        let mut prefixes = Vec::new();
        for part in source.split_inclusive(|c| !is_word(c)) {
            let word = part.trim_end_matches(|c| !is_word(c));
            if !word.contains(char::is_alphabetic) {
                continue;
            }
            if word.contains(['.', ':']) {
                let next = part[word.len()..].chars().next();
                if word.ends_with(is_separator) && matches!(next, Some('"' | '\'' | '`' | '$')) {
                    prefixes.push(word);
                }
                dotted.push(trim(word));
            } else if plain {
                others.push(trim(word));
            }
        }
        Self {
            dotted: SortedNames::new(dotted),
            plain: SortedNames::new(others),
            prefixes: SortedNames::new(prefixes),
        }
    }

    /// The dotted words and prefixes of `files`.
    pub(crate) fn merge<'a>(files: impl Iterator<Item = &'a Self> + Clone) -> Self {
        Self {
            dotted: SortedNames::new(files.clone().flat_map(|file| file.dotted.iter())),
            plain: SortedNames::default(),
            prefixes: SortedNames::new(files.flat_map(|file| file.prefixes.iter())),
        }
    }

    /// Every word, without `.` and `/` around it.
    pub(crate) fn words(&self) -> impl Iterator<Item = &str> {
        self.dotted.iter().chain(self.plain.iter())
    }

    /// Whether the text writes `name`, which has a `.` or `:`.
    pub(crate) fn writes(&self, name: &str) -> bool {
        !self.dotted.is_empty() && self.dotted.contains(trim(name))
    }

    /// Whether the text appends something to `prefix`.
    pub(crate) fn appends_to(&self, prefix: &str) -> bool {
        !self.prefixes.is_empty() && self.prefixes.contains(prefix)
    }

    /// Whether the text has any appended-to prefixes.
    pub(crate) fn has_prefixes(&self) -> bool {
        !self.prefixes.is_empty()
    }

    /// Every appended-to prefix this text records.
    pub(crate) fn prefixes(&self) -> impl ExactSizeIterator<Item = &str> + '_ {
        self.prefixes.iter()
    }
}

pub(crate) fn is_word(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | ':' | '.' | '/' | '-')
}

pub(crate) fn is_separator(c: char) -> bool {
    matches!(c, '.' | ':' | '_' | '/' | '-')
}

fn trim(word: &str) -> &str {
    let word = word.trim_matches(['/', '.']);
    // The colon after a YAML key (`demo:ruby: {}`) is not part of the name.
    match word.strip_suffix(':') {
        Some(name) if name.contains(['.', ':']) => name,
        _ => word,
    }
}

#[cfg(test)]
mod tests {
    use super::NameWords;

    #[test]
    fn plain_words_are_kept_only_for_files_that_name_assets() {
        let source = "loot spawn ~ ~ ~ loot \"entities/cow\" demo:cow 1.5";
        let all = NameWords::of(source, true);
        assert_eq!(
            all.words().collect::<Vec<_>>(),
            ["demo:cow", "entities/cow", "loot", "spawn"]
        );
        let dotted = NameWords::of(source, false);
        assert_eq!(dotted.words().collect::<Vec<_>>(), ["demo:cow"]);
    }
}

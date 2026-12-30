//! The names a file's text writes, for uses the index does not type:
//! commands, scripts and JSON UI naming assets, and any file naming a
//! translation key.

use crate::SortedNames;
use std::collections::BTreeMap;
use std::sync::Arc;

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

/// How many files write each word. Retain one count per distinct word
/// instead of every file's words plus merged copies. A copy shares every
/// shard, and an edit copies only those of the words it adds or removes.
#[derive(Clone)]
pub(crate) struct WordCounts {
    words: Box<[Counts; WORD_SHARDS]>,
    prefixes: Counts,
}

type Counts = Arc<BTreeMap<Box<str>, usize>>;

const WORD_SHARDS: usize = 64;

impl Default for WordCounts {
    fn default() -> Self {
        let empty = Arc::default();
        Self {
            words: Box::new(std::array::from_fn(|_| Arc::clone(&empty))),
            prefixes: Arc::default(),
        }
    }
}

/// FNV-1a, folded to a shard.
fn shard(word: &str) -> usize {
    let hash = word.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    ((hash >> 32) ^ hash) as usize % WORD_SHARDS
}

/// Count one more or one less file for `word`; whether that made it appear
/// or disappear.
fn count(counts: &mut Counts, word: &str, added: bool) -> bool {
    let counts = Arc::make_mut(counts);
    if added {
        if let Some(count) = counts.get_mut(word) {
            *count += 1;
            return false;
        }
        counts.insert(word.into(), 1);
        return true;
    }
    let count = counts.get_mut(word).expect("word in previous revision");
    *count -= 1;
    if *count == 0 {
        counts.remove(word);
        return true;
    }
    false
}

impl WordCounts {
    pub(crate) fn change(&mut self, before: Option<&str>, after: Option<&str>) -> bool {
        let words = |text: Option<&str>| text.map(|text| NameWords::of(text, false));
        let before = words(before).unwrap_or_default();
        let after = words(after).unwrap_or_default();
        if before == after {
            return false;
        }
        let mut changed = false;
        for (old, new, added) in [(&before, &after, false), (&after, &before, true)] {
            for word in old.dotted.iter().filter(|word| !new.dotted.contains(word)) {
                changed |= count(&mut self.words[shard(word)], word, added);
            }
            for word in old
                .prefixes
                .iter()
                .filter(|word| !new.prefixes.contains(word))
            {
                changed |= count(&mut self.prefixes, word, added);
            }
        }
        changed
    }

    pub(crate) fn writes(&self, name: &str) -> bool {
        let name = trim(name);
        self.words[shard(name)].contains_key(name)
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
    use super::*;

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

    #[test]
    fn an_edit_copies_only_the_shards_of_its_words() {
        let mut counts = WordCounts::default();
        let text = |i: usize| format!("\"demo.word_{i}\"");
        for i in 0..1000 {
            assert!(counts.change(None, Some(&text(i))));
        }
        let held = counts.clone();
        let shared = |counts: &WordCounts| {
            let pairs = held.words.iter().zip(counts.words.iter());
            pairs.filter(|(a, b)| Arc::ptr_eq(a, b)).count()
        };
        // A second use changes a count, not which words there are.
        assert!(!counts.change(None, Some(&text(7))));
        assert_eq!(shared(&counts), WORD_SHARDS - 1);
        assert!(!counts.change(Some(&text(7)), None));
        assert!(counts.change(Some(&text(7)), None));
        assert!(!counts.change(None, None));
        assert_eq!(shared(&counts), WORD_SHARDS - 1);
        assert!(held.words[shard("demo.word_7")].contains_key("demo.word_7"));
        assert!(!counts.words[shard("demo.word_7")].contains_key("demo.word_7"));
    }
}

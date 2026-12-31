//! The names a file's text writes, for uses the index does not type:
//! commands, scripts and JSON UI naming assets, and any file naming a
//! translation key.

use crate::SortedNames;
use salp_revision::Revision;
use salp_syntax::TextChange;
use std::collections::BTreeMap;
use std::sync::Arc;

/// Split per file, so an edit splits one file again.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct NameWords {
    /// Words with a `.` or `:`, as identifiers and translation keys have.
    dotted: SortedNames,
    /// Other words, only of files that name assets.
    /// `None` when the file names no assets.
    plain: Option<SortedNames>,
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
    /// A file has the words of `after` instead of those of `before`. Reads
    /// only the words an edit touches, and the rest for those that differ.
    pub(crate) fn change(&mut self, before: Option<&Revision>, after: Option<&Revision>) -> bool {
        if let (Some(before), Some(after)) = (before, after) {
            let Some(change) = before.change_to(after) else {
                return false;
            };
            return self.edit(before, after, change);
        }
        let words = |text: Option<&Revision>| text.map(|text| NameWords::of(text, false));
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

    fn edit(&mut self, before: &str, after: &str, change: TextChange) -> bool {
        // The words touching the change, and what follows them.
        let start = before[..change.start as usize]
            .trim_end_matches(is_word)
            .len();
        let window = |text: &'_ str, end: u32| {
            let rest = &text[end as usize..];
            let tail = rest.trim_start_matches(is_word);
            let next = tail.chars().next().map_or(0, char::len_utf8);
            start..text.len() - tail.len() + next
        };
        let old = &before[window(before, change.old_end)];
        let new = &after[window(after, change.new_end)];
        let mut words: [Vec<(&str, bool)>; 2] = Default::default();
        for (text, words) in [old, new].into_iter().zip(&mut words) {
            each_word(text, |word, dotted, prefix| {
                if dotted {
                    words.push((trim(word), false));
                }
                if prefix {
                    words.push((word, true));
                }
            });
            words.sort_unstable();
            words.dedup();
        }
        let [old, new] = words;
        let mut changed = false;
        for (words, others, text, added) in [(&old, &new, after, false), (&new, &old, before, true)]
        {
            for &(word, prefix) in words {
                // The file counts once, however often it has the word.
                if others.contains(&(word, prefix)) || has_word(text, word, prefix) {
                    continue;
                }
                let counts = if prefix {
                    &mut self.prefixes
                } else {
                    &mut self.words[shard(word)]
                };
                changed |= count(counts, word, added);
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
        each_word(source, |word, is_dotted, prefix| {
            if prefix {
                prefixes.push(word);
            }
            if is_dotted {
                dotted.push(trim(word));
            } else if plain {
                others.push(trim(word));
            }
        });
        Self {
            dotted: SortedNames::new(dotted),
            plain: plain.then(|| SortedNames::new(others)),
            prefixes: SortedNames::new(prefixes),
        }
    }

    /// Whether words without `.` and `:` were kept.
    pub(crate) fn has_plain(&self) -> bool {
        self.plain.is_some()
    }

    /// Every word, without `.` and `/` around it.
    pub(crate) fn words(&self) -> impl Iterator<Item = &str> {
        self.dotted
            .iter()
            .chain(self.plain.iter().flat_map(|plain| plain.iter()))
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

/// Call `visit` with each word that has a letter, whether it has a `.` or `:`,
/// and whether something is appended to it.
fn each_word<'a>(source: &'a str, mut visit: impl FnMut(&'a str, bool, bool)) {
    for part in source.split_inclusive(|c| !is_word(c)) {
        let word = part.trim_end_matches(|c| !is_word(c));
        if !word.contains(char::is_alphabetic) {
            continue;
        }
        let dotted = word.contains(['.', ':']);
        let next = part[word.len()..].chars().next();
        let prefix =
            dotted && word.ends_with(is_separator) && matches!(next, Some('"' | '\'' | '`' | '$'));
        visit(word, dotted, prefix);
    }
}

/// Whether `text` has the trimmed `word`, or with `prefix` the whole one that
/// something is appended to.
fn has_word(text: &str, word: &str, prefix: bool) -> bool {
    memchr::memmem::find_iter(text.as_bytes(), word).any(|at| {
        let start = text[..at].trim_end_matches(is_word).len();
        let end = at + word.len();
        let tail = text[end..].trim_start_matches(is_word);
        let next = tail.chars().next().map_or(0, char::len_utf8);
        let mut found = false;
        each_word(
            &text[start..text.len() - tail.len() + next],
            |other, dotted, is_prefix| {
                found |= if prefix {
                    is_prefix && other == word
                } else {
                    dotted && trim(other) == word
                };
            },
        );
        found
    })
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
    fn random_edits_count_like_whole_texts() {
        let mut seed = 0x1234_5671_u32;
        let mut next = move |bound: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed as usize % bound
        };
        let parts = [
            "a.b", "demo:", "demo:x", ".", ":", "/", "é.ü", "a", "1.5", "\"", "'", " ", "$", "`",
            "_", "\n", "a.b.", "-",
        ];
        let mut texts = vec![Revision::from(""); 3];
        let mut counts = WordCounts::default();
        for text in &texts {
            counts.change(None, Some(text));
        }
        for step in 0..20_000 {
            let file = next(texts.len());
            let old = texts[file].clone();
            let boundary = |at: usize| (0..=at).rev().find(|at| old.is_char_boundary(*at)).unwrap();
            let (a, b) = (boundary(next(old.len() + 1)), boundary(next(old.len() + 1)));
            let start = a.min(b);
            let limit = if old.len() > 60 { 60 } else { 3 };
            let end = boundary(a.max(b).min(start + limit).max(start));
            let new: String = (0..next(4)).map(|_| parts[next(parts.len())]).collect();
            let text = Revision::from([&old[..start], &new, &old[end..]].concat().as_str());
            let held = counts.clone();
            let changed = counts.change(Some(&old), Some(&text));
            texts[file] = text;
            let mut fresh = WordCounts::default();
            for text in &texts {
                fresh.change(None, Some(text));
            }
            assert!(
                counts.words == fresh.words,
                "step {step}: {old:?} to {:?}",
                texts[file]
            );
            assert_eq!(counts.prefixes, fresh.prefixes, "step {step}");
            let keys = |counts: &WordCounts| {
                let all = counts.words.iter().chain([&counts.prefixes]);
                all.map(|counts| counts.keys().cloned().collect())
                    .collect::<Vec<Vec<_>>>()
            };
            assert_eq!(changed, keys(&held) != keys(&fresh), "step {step}");
        }
    }

    #[test]
    fn an_edit_copies_only_the_shards_of_its_words() {
        let mut counts = WordCounts::default();
        let text = |i: usize| Revision::from(format!("\"demo.word_{i}\"").as_str());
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

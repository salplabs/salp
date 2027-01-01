//! The names a file's text writes, for uses the index does not type:
//! commands, scripts and JSON UI naming assets, and any file naming a
//! translation key.

use crate::SortedNames;
use salp_revision::Revision;
use salp_syntax::{FastHasher, FastMap, FastSet, TextChange};
use std::hash::{BuildHasher, BuildHasherDefault};
use std::sync::Arc;

/// The names that a text writes.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct NameWords {
    /// Words with a `.` or `:`, as identifiers and translation keys have.
    names: SortedNames,
    /// Ends of string parts that end in a separator, which something is
    /// appended to (`'demo.quest.' + id`, `` `demo:${name}` ``).
    prefixes: SortedNames,
}

/// What the words of a text may name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Named {
    /// Translation keys. They have a `.` or `:`, and a text may write only the
    /// start of one and append the rest.
    Translations,
    /// Files, which any word may name.
    Files,
}

impl Named {
    /// The words of `text`, and whether each is a prefix.
    fn words(self, text: &str) -> FastSet<(&str, bool)> {
        let mut found = FastSet::default();
        match self {
            Self::Translations => each_name(text, |word, prefix| {
                found.insert((trim(word), false));
                if prefix {
                    found.insert((word, true));
                }
            }),
            Self::Files => found.extend(words(text).map(|word| (word, false))),
        }
        found
    }
}

/// How many files write each word. Retain one count per distinct word
/// instead of every file's words plus merged copies. A copy shares every
/// shard, and an edit copies only those of the words it adds or removes.
#[derive(Clone)]
pub(crate) struct WordCounts {
    named: Named,
    words: Box<[Counts; WORD_SHARDS]>,
    prefixes: Counts,
}

type Counts = Arc<FastMap<Box<str>, usize>>;

const WORD_SHARDS: usize = 64;

/// By bits in the middle of the hash: the maps use those at its ends.
fn shard(word: &str) -> usize {
    let hash = BuildHasherDefault::<FastHasher>::default().hash_one(word);
    (hash >> 32) as usize % WORD_SHARDS
}

impl WordCounts {
    pub(crate) fn new(named: Named) -> Self {
        let empty = Arc::default();
        Self {
            named,
            words: Box::new(std::array::from_fn(|_| Arc::clone(&empty))),
            prefixes: Arc::default(),
        }
    }

    /// A file has the words of `after` instead of those of `before`. Reads
    /// only the words an edit touches, and the rest for those that differ.
    pub(crate) fn change(&mut self, before: Option<&Revision>, after: Option<&Revision>) -> bool {
        if let (Some(before), Some(after)) = (before, after) {
            let Some(change) = before.change_to(after) else {
                return false;
            };
            return self.edit(before, after, change);
        }
        let Some(text) = before.or(after) else {
            return false;
        };
        let mut changed = false;
        for (word, prefix) in self.named.words(text) {
            changed |= self.count(word, prefix, after.is_some());
        }
        changed
    }

    /// Count one more or one less file for `word`; whether that made it appear
    /// or disappear.
    fn count(&mut self, word: &str, prefix: bool, added: bool) -> bool {
        let counts = Arc::make_mut(if prefix {
            &mut self.prefixes
        } else {
            &mut self.words[shard(word)]
        });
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

    fn edit(&mut self, before: &str, after: &str, change: TextChange) -> bool {
        // The words touching the change, and what follows them.
        let start = word_start(before, change.start as usize);
        let window = |text: &'_ str, end: u32| {
            let end = word_end(text, end as usize);
            let next = text[end..].chars().next().map_or(0, char::len_utf8);
            start..end + next
        };
        let previous = window(before, change.old_end);
        let mut old = self.named.words(&before[previous.clone()]);
        let mut new = self.named.words(&after[window(after, change.new_end)]);
        // Outside these whole words the texts agree. For a large replacement,
        // rule out words used there in one pass instead of searching per word.
        const MAX_SEARCHES: usize = 8;
        let many = old.len() + new.len() > MAX_SEARCHES
            && old.symmetric_difference(&new).nth(MAX_SEARCHES).is_some();
        if many {
            for text in [&before[..start], &before[previous.end..]] {
                for word in self.named.words(text) {
                    old.remove(&word);
                    new.remove(&word);
                }
            }
        }
        let mut changed = false;
        for (words, others, text, added) in [(&old, &new, after, false), (&new, &old, before, true)]
        {
            for &(word, prefix) in words.difference(others) {
                // The file counts once, however often it has the word.
                if !many && self.has_word(text, word, prefix) {
                    continue;
                }
                changed |= self.count(word, prefix, added);
            }
        }
        changed
    }

    /// Whether `text` still has a word it had around an edit.
    fn has_word(&self, text: &str, word: &str, prefix: bool) -> bool {
        #[cfg(test)]
        tests::SEARCHES.set(tests::SEARCHES.get() + 1);
        let finder = memchr::memmem::Finder::new(word);
        let mut rest = text;
        while let Some(at) = finder.find(rest.as_bytes()) {
            #[cfg(test)]
            tests::CHECKED_WORDS.set(tests::CHECKED_WORDS.get() + 1);
            let start = word_start(rest, at);
            let end = word_end(rest, at + word.len());
            let next = rest[end..].chars().next().map_or(0, char::len_utf8);
            let leading = &rest[start..at];
            let around = &rest[start..end + next];
            rest = &rest[end + next..];
            if leading.trim_start_matches(['/', '.']).is_empty()
                && self.named.words(around).contains(&(word, prefix))
            {
                return true;
            }
        }
        false
    }

    pub(crate) fn named(&self) -> Named {
        self.named
    }

    pub(crate) fn writes(&self, name: &str) -> bool {
        let name = match self.named {
            Named::Translations => trim(name),
            Named::Files => name,
        };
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
    pub(crate) fn of(text: &str) -> Self {
        let mut names = Vec::new();
        let mut prefixes = Vec::new();
        each_name(text, |word, prefix| {
            names.push(trim(word));
            if prefix {
                prefixes.push(word);
            }
        });
        Self {
            names: SortedNames::new(names),
            prefixes: SortedNames::new(prefixes),
        }
    }

    /// Whether the text writes `name`, which has a `.` or `:`.
    pub(crate) fn writes(&self, name: &str) -> bool {
        !self.names.is_empty() && self.names.contains(trim(name))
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

/// Call `visit` with each word that has a letter and a `.` or `:`, and whether
/// something is appended to it. Goes from one `.` or `:` to the next, because
/// few words have one.
fn each_name<'a>(source: &'a str, mut visit: impl FnMut(&'a str, bool)) {
    let mut done = 0;
    for at in memchr::memchr2_iter(b'.', b':', source.as_bytes()) {
        if at < done {
            continue;
        }
        let start = word_start(source, at);
        done = word_end(source, at);
        let word = &source[start..done];
        if word.contains(char::is_alphabetic) {
            let quoted = source[done..].starts_with(['"', '\'', '`', '$']);
            visit(word, quoted && word.ends_with(is_separator));
        }
    }
}

/// Each word that has a letter, with or without a `.` or `:`, and without the
/// `.` and `/` around it.
pub(crate) fn words(source: &str) -> impl Iterator<Item = &str> {
    let mut rest = source;
    std::iter::from_fn(move || loop {
        let (word, tail) = rest.split_at(word_end(rest, 0));
        let mut tail = tail.chars();
        // Whatever ended the word is in none.
        let end = tail.next();
        rest = tail.as_str();
        if word.contains(char::is_alphabetic) {
            return Some(trim(word));
        }
        end?;
    })
}

/// Whether each byte is an ASCII character of a word.
const WORD_BYTES: [bool; 256] = {
    let mut bytes = [false; 256];
    let mut byte = 0_u8;
    while byte < 128 {
        bytes[byte as usize] =
            byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'.' | b'/' | b'-');
        byte += 1;
    }
    bytes
};

/// Where the word that goes on at `at` ends. Every text of a project is read
/// by this and [`word_start`], so they decode only what is not ASCII.
fn word_end(source: &str, mut at: usize) -> usize {
    while let Some(&byte) = source.as_bytes().get(at) {
        if WORD_BYTES[usize::from(byte)] {
            at += 1;
        } else if byte.is_ascii() {
            break;
        } else {
            match source[at..].chars().next().filter(|c| is_word(*c)) {
                Some(c) => at += c.len_utf8(),
                None => break,
            }
        }
    }
    at
}

/// Where the word that goes on before `at` starts.
fn word_start(source: &str, mut at: usize) -> usize {
    while let Some(&byte) = source.as_bytes()[..at].last() {
        if WORD_BYTES[usize::from(byte)] {
            at -= 1;
        } else if byte.is_ascii() {
            break;
        } else {
            match source[..at].chars().next_back().filter(|c| is_word(*c)) {
                Some(c) => at -= c.len_utf8(),
                None => break,
            }
        }
    }
    at
}

pub(crate) fn is_word(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | ':' | '.' | '/' | '-')
}

pub(crate) fn is_separator(c: char) -> bool {
    matches!(c, '.' | ':' | '_' | '/' | '-')
}

/// `word` without the `.` and `/` around it.
pub(crate) fn trim(word: &str) -> &str {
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

    thread_local! {
        pub(super) static SEARCHES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
        pub(super) static CHECKED_WORDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    #[test]
    fn a_search_checks_a_long_word_only_once() {
        let before = Revision::from(format!("say a\nsay {}", "a".repeat(50_000)));
        let after = before.replace(4..5, "b").unwrap();
        let mut counts = WordCounts::new(Named::Files);
        counts.change(None, Some(&before));
        CHECKED_WORDS.set(0);
        assert!(counts.change(Some(&before), Some(&after)));
        assert!(!counts.writes("a") && counts.writes("b"));
        // The two occurrences of "say" and the long word contain an "a".
        assert!(CHECKED_WORDS.get() <= 3, "{}", CHECKED_WORDS.get());
    }

    #[test]
    fn replacing_many_words_does_not_search_the_file_for_each_one() {
        let text = |prefix| {
            let lines: String = (0..100).map(|i| format!("say {prefix}{i}\n")).collect();
            Revision::from(format!("say aaa0\n{lines}say bbb0\n"))
        };
        let (before, after) = (text("aaa"), text("bbb"));
        let mut counts = WordCounts::new(Named::Files);
        counts.change(None, Some(&before));
        SEARCHES.set(0);
        assert!(counts.change(Some(&before), Some(&after)));
        assert_eq!(SEARCHES.get(), 0);
        assert!(counts.writes("aaa0") && !counts.writes("aaa1"));
        assert!(counts.writes("bbb1"));
        assert!(counts.change(Some(&after), None));
        assert!(!counts.writes("bbb0"));
    }

    #[test]
    fn names_have_a_letter_and_a_dot_or_colon() {
        let source = "/loot spawn ~ 1.5 \"entities/cow\" demo:cow: «é.ü» 'a.' + b";
        let mut names = Vec::new();
        each_name(source, |word, prefix| names.push((trim(word), prefix)));
        assert_eq!(names, [("demo:cow", false), ("é.ü", false), ("a", true)]);
        assert_eq!(
            words(source).collect::<Vec<_>>(),
            ["loot", "spawn", "entities/cow", "demo:cow", "é.ü", "a", "b"]
        );
    }

    #[test]
    fn random_texts_split_like_their_characters() {
        let parts = [
            "a", "Z9", "é", "字", "١", "²", "«", "\u{a0}", "\u{301}", "🐄", ".", ":", "_", "/",
            "-", "\"", "'", "`", "$", " ", "\n", "{",
        ];
        let mut seed = 0x9e37_79b9_u32;
        for _ in 0..20_000 {
            let mut text = String::new();
            for _ in 0..12 {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                text += parts[seed as usize % parts.len()];
            }
            let expected: Vec<_> = text
                .split(|c| !is_word(c))
                .filter(|word| word.contains(char::is_alphabetic))
                .collect();
            assert!(
                words(&text).eq(expected.iter().map(|word| trim(word))),
                "{text:?}"
            );

            let mut names = Vec::new();
            each_name(&text, |word, prefix| names.push((word, prefix)));
            let expected: Vec<_> = expected
                .into_iter()
                .filter(|word| word.contains(['.', ':']))
                .map(|word| {
                    let end = word.as_ptr() as usize - text.as_ptr() as usize + word.len();
                    let quoted = text[end..].starts_with(['"', '\'', '`', '$']);
                    (word, quoted && word.ends_with(is_separator))
                })
                .collect();
            assert_eq!(names, expected, "{text:?}");
        }
    }

    #[test]
    fn random_edits_count_like_whole_texts() {
        edit_at_random(Named::Translations);
        edit_at_random(Named::Files);
    }

    fn edit_at_random(named: Named) {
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
        let mut counts = WordCounts::new(named);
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
            let mut fresh = WordCounts::new(named);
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
                    .collect::<Vec<FastSet<_>>>()
            };
            assert_eq!(changed, keys(&held) != keys(&fresh), "step {step}");
        }
    }

    #[test]
    fn an_edit_copies_only_the_shards_of_its_words() {
        let mut counts = WordCounts::new(Named::Translations);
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

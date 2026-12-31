//! Which names completion finds for typed text, and which of them come first.
//! `packages/pegea-lsp/src/matching.ts` has the same rules, and `fuzzy_cases.json`
//! tests both.

const PREFIX: i32 = 4000;
const WORD_START: i32 = 3000;
const WORDS: i32 = 2000;
const INSIDE: i32 = 1000;
const ABBREVIATION: i32 = 400;

/// A score is one of these, less the length of the name, of which 200
/// characters count: the longest name that starts with the text is still ahead
/// of any other match.
const _: () = assert!(PREFIX - 200 > WORD_START);

/// How well typed text fits a name. Higher is better; `None` means not at all.
///
/// Best is the start of the name or of the part behind its namespace, then the
/// start of a word, then characters that each continue the one before or start
/// a word, and then any other part of the name.
/// Last come abbreviations, whose first letter starts the name or the part
/// behind its namespace: `tprt` for `teleport`.
///
/// The length of the text makes no difference. Whatever finds a name still does
/// so without its last character, so typing on only ever narrows a list, and it
/// does not matter after which character someone asked for it.
pub fn fuzzy_completion_score(candidate: &str, query: &str) -> Option<i32> {
    // One-off scoring of ASCII text allocates nothing, and collects no letters:
    // the search for their order rules out the same names.
    if candidate.is_ascii() && query.is_ascii() {
        return score_ascii(candidate.as_bytes(), query.as_bytes(), None, false);
    }
    FuzzyQuery::new(query).score(candidate)
}

/// Prepared query shared across all candidates in a completion request.
pub struct FuzzyQuery<'a> {
    query: &'a str,
    /// The [`ascii_mask`] of an ASCII query. Others have their characters.
    ascii: Result<u32, Vec<char>>,
    only_starts: bool,
}
impl<'a> FuzzyQuery<'a> {
    pub fn new(query: &'a str) -> Self {
        let ascii = ascii_letters(query).ok_or_else(|| query.chars().collect());
        Self {
            query,
            ascii,
            only_starts: false,
        }
    }
    /// Leaves out ASCII names if neither they nor their part behind the
    /// namespace start with the text. They score lower than all that do.
    pub fn only_starts(self) -> Self {
        Self {
            only_starts: true,
            ..self
        }
    }
    pub fn score(&self, candidate: &str) -> Option<i32> {
        let name = || candidate.chars().collect::<Vec<_>>();
        match &self.ascii {
            Ok(mask) if candidate.is_ascii() => score_ascii(
                candidate.as_bytes(),
                self.query.as_bytes(),
                Some(*mask),
                self.only_starts,
            ),
            Ok(_) => score(&name(), &self.query.chars().collect::<Vec<_>>()),
            Err(query) => score(&name(), query),
        }
    }
}

/// Which letters ASCII text has, for rejecting impossible matches: text that
/// lacks a bit lacks its letters, but other characters can share that bit.
/// Non-ASCII names need character comparisons instead.
pub fn ascii_letters(text: &str) -> Option<u32> {
    text.is_ascii().then(|| ascii_mask(text.as_bytes()))
}

/// Which letters any text has, in the low half, and which it has more than once,
/// in the high half. The second tells names apart that share a namespace.
///
/// A character counts as the one it folds to: a name that
/// [`fuzzy_completion_score`] finds has every bit of the query.
pub fn letters_twice(text: &str) -> u64 {
    fn add(seen: u64, letter: u32) -> u64 {
        let bit = 1 << (letter & 31);
        seen | bit | (seen & bit) << 32
    }
    if text.is_ascii() {
        return text.bytes().fold(0, |seen, byte| add(seen, byte.into()));
    }
    let letters = text.chars().map(|letter| folded(letter) as u32);
    letters.fold(0, add)
}

/// How much of `text` it takes to have the letters of `query` in order.
fn end_in_order<T: Letter>(
    mut text: impl Iterator<Item = T>,
    query: impl Iterator<Item = T>,
) -> Option<usize> {
    let mut end = 0;
    for letter in query {
        end += 1 + text.position(letter.matcher())?;
    }
    Some(end)
}

/// Bit set of the low five bits of each byte, which both cases of a letter share.
fn ascii_mask(bytes: &[u8]) -> u32 {
    bytes
        .iter()
        .fold(0, |mask, byte| mask | 1u32 << (byte & 31))
}

fn score_ascii(
    name: &[u8],
    query: &[u8],
    query_mask: Option<u32>,
    only_starts: bool,
) -> Option<i32> {
    // A literal prefix already has the best possible score. This includes
    // typing a shared namespace across hundreds of names.
    if query.is_empty() {
        return Some(0);
    }
    if name.starts_with(query) {
        return Some(PREFIX - name.len().min(200) as i32 + 1);
    }
    if only_starts {
        let starts = |part: &[u8]| {
            let start = part.get(..query.len());
            start.is_some_and(|start| start.eq_ignore_ascii_case(query))
        };
        let colon = name.iter().rposition(|&byte| byte == b':');
        if !starts(name) && !colon.is_some_and(|colon| starts(&name[colon + 1..])) {
            return None;
        }
    }
    // Every match has all characters of the query, so most names stop here.
    if name.len() < query.len() || query_mask.is_some_and(|mask| mask & !ascii_mask(name) != 0) {
        return None;
    }
    score(name, query)
}

/// A character of a name: a byte of ASCII text, or a `char`.
trait Letter: Copy + Eq {
    /// Tells whether a letter is this one, in either case.
    fn matcher(self) -> impl Fn(Self) -> bool;
    fn is_upper(self) -> bool;
    fn is_letter_or_digit(self) -> bool;
    fn is_colon(self) -> bool;
}
impl Letter for u8 {
    fn matcher(self) -> impl Fn(Self) -> bool {
        // The two cases of a letter differ in this bit.
        let case = u8::from(self.is_ascii_alphabetic()) << 5;
        move |other| other | case == self | case
    }
    fn is_upper(self) -> bool {
        self.is_ascii_uppercase()
    }
    fn is_letter_or_digit(self) -> bool {
        self.is_ascii_alphanumeric()
    }
    fn is_colon(self) -> bool {
        self == b':'
    }
}
impl Letter for char {
    fn matcher(self) -> impl Fn(Self) -> bool {
        let letter = folded(self);
        move |other| folded(other) == letter
    }
    fn is_upper(self) -> bool {
        self.is_ascii_uppercase()
    }
    fn is_letter_or_digit(self) -> bool {
        self.is_ascii_alphanumeric() || !self.is_ascii()
    }
    fn is_colon(self) -> bool {
        self == ':'
    }
}

/// Its lower case. To compare letters use [`Letter::matcher`]: only
/// [`letters_twice`] needs the letter itself.
fn folded(letter: char) -> char {
    letter.to_lowercase().next().unwrap_or(letter)
}

/// Whether a word starts here: `addRider`, `add_rider` and `minecraft:rider`
/// have one at the r.
fn starts_word<T: Letter>(name: &[T], at: usize) -> bool {
    let Some(before) = at.checked_sub(1).map(|at| name[at]) else {
        return true;
    };
    let letter = name[at];
    letter.is_letter_or_digit()
        && (!before.is_letter_or_digit() || (letter.is_upper() && !before.is_upper()))
}

fn score<T: Letter>(name: &[T], query: &[T]) -> Option<i32> {
    let Some(starts) = query.first().map(|letter| letter.matcher()) else {
        return Some(0);
    };
    // Most of the other names stop here, and no match ends before this.
    let end = end_in_order(name.iter().copied(), query.iter().copied())?;
    let length = name.len().min(200) as i32;
    let namespace = name.iter().rposition(|letter| letter.is_colon());
    let namespace = namespace.map_or(0, |colon| colon + 1);
    let mut best = None;
    let parts = name.windows(query.len()).enumerate();
    for (at, part) in parts.skip(end - query.len()) {
        let mut letters = part.iter().zip(query);
        if !starts(part[0]) || !letters.all(|(&letter, typed)| typed.matcher()(letter)) {
            continue;
        }
        let base = if at == 0 || at == namespace {
            PREFIX
        } else if starts_word(name, at) {
            WORD_START - at.min(400) as i32
        } else {
            INSIDE - at.min(400) as i32
        };
        best = best.max(Some(base - length + i32::from(part == query)));
        if base == PREFIX {
            break;
        }
    }
    if query.len() == 1 || best.is_some_and(|best| best > WORDS) {
        return best;
    }
    let length = length.min(100);
    if let Some(gaps) = walk(name, query, true) {
        return Some(WORDS - 50 * gaps.min(8) - length);
    }
    best.or_else(|| {
        let gaps = [0, namespace].into_iter().find_map(|start| {
            let name = name.get(start..)?;
            starts(*name.first()?).then(|| walk(name, query, false))?
        })?;
        Some(ABBREVIATION - 20 * gaps.min(10) - length)
    })
}

/// Finds the characters of a query in order and returns how often one is not
/// right behind the one before. With `words`, those have to start a word.
fn walk<T: Letter>(name: &[T], query: &[T], words: bool) -> Option<i32> {
    let mut next = 0;
    let mut gaps = 0;
    for (index, letter) in query.iter().enumerate() {
        let matches = letter.matcher();
        if index == 0 || !matches(*name.get(next)?) {
            next += (next..name.len())
                .position(|at| matches(name[at]) && (!words || starts_word(name, at)))?;
            gaps += 1;
        }
        next += 1;
    }
    Some(gaps)
}

#[cfg(test)]
mod tests {
    use super::{fuzzy_completion_score, letters_twice, score, FuzzyQuery};

    #[test]
    fn finds_and_orders_names_like_the_editor() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("fuzzy_cases.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let typed = case["typed"].as_str().unwrap();
            let names = |list: &str| {
                let names = case[list].as_array().unwrap().iter();
                names.map(|name| name.as_str().unwrap()).collect::<Vec<_>>()
            };
            let mut last = i32::MAX;
            for name in names("found") {
                let score = fuzzy_completion_score(name, typed);
                let score = score.unwrap_or_else(|| panic!("{typed} finds {name}"));
                assert!(score < last, "{typed} finds {name} later");
                last = score;
            }
            for name in names("missed") {
                assert_eq!(fuzzy_completion_score(name, typed), None, "{typed} {name}");
            }
        }
    }

    #[test]
    fn letters_twice_never_rules_out_a_match() {
        let names = [
            "",
            "a",
            "ab",
            "ba",
            "aab",
            "minecraft:stone",
            "MINECRAFT:Stone",
            "stone_slab",
            "éclair",
            "ÉCLAIR",
            "İstanbul",
            "istanbul",
            "猫猫",
            "猫",
            "Kelvin",
            "\u{212a}elvin",
        ];
        let mut found = 0;
        for name in names {
            for query in names
                .into_iter()
                .chain(["ston", "ms", "nn", "cl", "ist", "k"])
            {
                if fuzzy_completion_score(name, query).is_some() {
                    found += 1;
                    let missing = letters_twice(query) & !letters_twice(name);
                    assert_eq!(missing, 0, "{query} in {name}");
                }
            }
        }
        assert!(found > names.len());
        assert_ne!(letters_twice("nn"), letters_twice("n"));
    }

    #[test]
    fn typing_on_only_narrows_a_list() {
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
        let names: Vec<String> = (0..400).map(|_| word(16)).collect();
        for _ in 0..400 {
            let typed = word(5);
            let query = FuzzyQuery::new(&typed);
            let shorter = &typed[..typed.len().saturating_sub(1)];
            for name in &names {
                let found = query.score(name);
                assert_eq!(
                    found,
                    fuzzy_completion_score(name, &typed),
                    "{name} {typed}"
                );
                let characters = |text: &str| text.chars().collect::<Vec<_>>();
                assert_eq!(
                    found,
                    score(&characters(name), &characters(&typed)),
                    "{name} {typed}"
                );
                if found.is_some() {
                    assert!(
                        fuzzy_completion_score(name, shorter).is_some(),
                        "{name} {typed}"
                    );
                }
            }
        }
    }
}

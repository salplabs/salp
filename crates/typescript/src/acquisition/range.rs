//! npm version ranges, read as npm's `semver` package reads them. Crates that
//! do so accept text npm refuses and disagree about ranges such as `>*`.

use std::cmp::Ordering;

use semver::{Prerelease, Version};

/// npm refuses larger numbers, which JavaScript can't tell apart. Adding one to a
/// number saturates, so that a number too large for `u64` is refused too.
const MAX_NUMBER: u64 = (1 << 53) - 1;

/// Alternatives, each of comparators that must all match.
pub(super) struct Range(Vec<Vec<Comparator>>);

struct Comparator {
    /// How a version may compare with `version`.
    allowed: &'static [Ordering],
    version: Version,
}

const LESS: &[Ordering] = &[Ordering::Less];
const LESS_EQUAL: &[Ordering] = &[Ordering::Less, Ordering::Equal];
const EQUAL: &[Ordering] = &[Ordering::Equal];
const GREATER_EQUAL: &[Ordering] = &[Ordering::Greater, Ordering::Equal];
const GREATER: &[Ordering] = &[Ordering::Greater];

impl Range {
    pub(super) fn parse(text: &str) -> Option<Self> {
        let mut alternatives = Vec::new();
        for part in text.split("||") {
            alternatives.push(alternative(part)?);
        }
        // `*` stands for all others, also for their prereleases.
        if alternatives.iter().any(Vec::is_empty) {
            alternatives = vec![Vec::new()];
        }
        Some(Self(alternatives))
    }

    pub(super) fn matches(&self, version: &Version) -> bool {
        self.0.iter().any(|comparators| {
            comparators.iter().all(|comparator| {
                let order = version.cmp_precedence(&comparator.version);
                comparator.allowed.contains(&order)
            }) && (version.pre.is_empty()
                // A prerelease only matches a range that names one of the same version.
                || comparators.iter().any(|Comparator { version: named, .. }| {
                    !named.pre.is_empty()
                        && (named.major, named.minor, named.patch)
                            == (version.major, version.minor, version.patch)
                }))
        })
    }
}

/// `1.2.3-pre` with any number missing or a wildcard.
struct Partial {
    major: Option<u64>,
    minor: Option<u64>,
    patch: Option<u64>,
    pre: Prerelease,
    /// Whether a number follows a wildcard, as in `1.x.3`.
    gap: bool,
}

/// Every version below `major.minor.patch`, its prereleases included.
fn below(major: u64, minor: u64, patch: u64) -> Option<Comparator> {
    let pre = Prerelease::new("0").ok()?;
    comparator(LESS, major, minor, patch, pre)
}

fn from(major: u64, minor: u64, patch: u64) -> Option<Comparator> {
    comparator(GREATER_EQUAL, major, minor, patch, Prerelease::EMPTY)
}

fn comparator(
    allowed: &'static [Ordering],
    major: u64,
    minor: u64,
    patch: u64,
    pre: Prerelease,
) -> Option<Comparator> {
    [major, minor, patch]
        .iter()
        .all(|number| *number <= MAX_NUMBER)
        .then(|| Comparator {
            allowed,
            version: Version {
                pre,
                ..Version::new(major, minor, patch)
            },
        })
}

fn alternative(text: &str) -> Option<Vec<Comparator>> {
    let words: Vec<_> = text.split_whitespace().collect();
    let mut comparators = Vec::new();
    if let [low, "-", high] = words[..] {
        comparators.extend(at_least(&partial(low)?)?);
        comparators.extend(at_most(&partial(high)?)?);
    } else {
        // An operator may stand apart from its version.
        let mut operator = String::new();
        for word in words {
            operator.push_str(word);
            if word.ends_with(['<', '>', '=', '~', '^']) {
                continue;
            }
            word_comparators(&std::mem::take(&mut operator), &mut comparators)?;
        }
        if !operator.is_empty() {
            return None;
        }
    }
    let zero = Version::new(0, 0, 0);
    comparators
        .retain(|comparator| comparator.allowed != GREATER_EQUAL || comparator.version != zero);
    Some(comparators)
}

fn word_comparators(word: &str, out: &mut Vec<Comparator>) -> Option<()> {
    if let Some(rest) = word.strip_prefix('^') {
        let version = partial(rest)?;
        out.extend(at_least(&version)?);
        out.extend(match (version.major, version.minor, version.patch) {
            (None, _, _) => None,
            (Some(0), Some(0), Some(patch)) => Some(below(0, 0, patch.saturating_add(1))?),
            (Some(0), Some(minor), _) => Some(below(0, minor.saturating_add(1), 0)?),
            (Some(major), _, _) => Some(below(major.saturating_add(1), 0, 0)?),
        });
        return Some(());
    }
    if let Some(rest) = word.strip_prefix('~') {
        let version = partial(rest.strip_prefix('>').unwrap_or(rest))?;
        out.extend(at_least(&version)?);
        out.extend(match (version.major, version.minor) {
            (None, _) => None,
            (Some(major), None) => Some(below(major.saturating_add(1), 0, 0)?),
            (Some(major), Some(minor)) => Some(below(major, minor.saturating_add(1), 0)?),
        });
        return Some(());
    }

    let (operator, rest) = ["<=", ">=", "<", ">", "="]
        .into_iter()
        .find_map(|operator| Some((operator, word.strip_prefix(operator)?)))
        .unwrap_or(("", word));
    let version = partial(rest)?;
    if version.gap {
        return None;
    }
    let (Some(major), minor, patch) = (version.major, version.minor, version.patch) else {
        if matches!(operator, "<" | ">") {
            out.push(below(0, 0, 0)?);
        }
        return Some(());
    };
    if let (Some(minor), Some(patch)) = (minor, patch) {
        if rest
            .strip_prefix('v')
            .unwrap_or(rest)
            .starts_with(['v', '='])
        {
            return None;
        }
        let allowed = match operator {
            "<=" => LESS_EQUAL,
            ">=" => GREATER_EQUAL,
            "<" => LESS,
            ">" => GREATER,
            _ => EQUAL,
        };
        out.push(comparator(allowed, major, minor, patch, version.pre)?);
        return Some(());
    }
    // The first version after all that the partial version stands for.
    let end = match minor {
        Some(minor) => (major, minor.saturating_add(1), 0),
        None => (major.saturating_add(1), 0, 0),
    };
    let start = (major, minor.unwrap_or(0), 0);
    match operator {
        "<" => out.push(below(start.0, start.1, start.2)?),
        "<=" => out.push(below(end.0, end.1, end.2)?),
        ">" => out.push(from(end.0, end.1, end.2)?),
        ">=" => out.push(from(start.0, start.1, start.2)?),
        _ => {
            out.push(from(start.0, start.1, start.2)?);
            out.push(below(end.0, end.1, end.2)?);
        }
    }
    Some(())
}

/// The lower end of a range from `version`: none for a wildcard.
fn at_least(version: &Partial) -> Option<Option<Comparator>> {
    let Some(major) = version.major else {
        return Some(None);
    };
    let (minor, patch, pre) = match (version.minor, version.patch) {
        (Some(minor), Some(patch)) => (minor, patch, version.pre.clone()),
        (minor, _) => (minor.unwrap_or(0), 0, Prerelease::EMPTY),
    };
    comparator(GREATER_EQUAL, major, minor, patch, pre).map(Some)
}

/// The upper end of a range up to `version`: none for a wildcard.
fn at_most(version: &Partial) -> Option<Option<Comparator>> {
    match (version.major, version.minor, version.patch) {
        (None, _, _) => return Some(None),
        (Some(major), None, _) => below(major.saturating_add(1), 0, 0),
        (Some(major), Some(minor), None) => below(major, minor.saturating_add(1), 0),
        (Some(major), Some(minor), Some(patch)) => {
            comparator(LESS_EQUAL, major, minor, patch, version.pre.clone())
        }
    }
    .map(Some)
}

fn partial(text: &str) -> Option<Partial> {
    let text = text.trim_start_matches(['v', '=']);
    // What a version was built from doesn't count.
    let (text, build) = text.split_once('+').unwrap_or((text, "0"));
    semver::BuildMetadata::new(build)
        .ok()
        .filter(|build| !build.is_empty())?;
    let (numbers, pre) = match text.split_once('-') {
        Some((numbers, pre)) => (numbers, Some(pre)),
        None => (text, None),
    };
    let numbers = numbers
        .split('.')
        .map(|number| match number {
            "x" | "X" | "*" => Some(None),
            // As in `01`.
            _ if number.len() > 1 && number.starts_with('0') => None,
            _ if number.bytes().all(|byte| byte.is_ascii_digit()) => number.parse().ok().map(Some),
            _ => None,
        })
        .collect::<Option<Vec<Option<u64>>>>()?;
    if numbers.len() > 3 || (pre.is_some() && numbers.len() < 3) {
        return None;
    }
    let pre = match pre {
        Some("") => return None,
        Some(pre) => Prerelease::new(pre).ok()?,
        None => Prerelease::EMPTY,
    };
    let number = |index: usize| numbers.get(index).copied().flatten();
    let known = numbers.iter().take_while(|number| number.is_some()).count();
    Some(Partial {
        major: number(0),
        minor: number(1).filter(|_| known > 1),
        patch: number(2).filter(|_| known > 2),
        pre,
        gap: numbers[known..].iter().any(Option::is_some),
    })
}

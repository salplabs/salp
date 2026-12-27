//! `salp.check.usedElsewhere` in config.json: what is used outside what the project index
//! can see.
//!
//! Unused-file hints, unreferenced-event and unreferenced translation key
//! lints skip what it keeps. The patterns follow `.gitignore`: `!` negates,
//! and the last one that matches wins.
//!
//! - `RP/textures/ui/**` keeps files matching the path glob.
//! - `BP/entities/boss.json#start_phase_2` keeps one event or component
//!   group of that file; `**#demo:dynamic_*` matches members of any file.
//! - `RP/texts/*.lang#demo.title` keeps a translation key.
//!
//! A file rule matches every member of the files it matches, so file and
//! member rules share one precedence: `!BP/entities/legacy/**` after
//! `**#demo:dynamic_*` un-keeps those members in `legacy/` too.
//!
//! In globs `*` matches within one path segment, a whole-segment `**`
//! across segments (any other `**` is a `*`) and `?`
//! one character. `\` makes the next character literal (`\*`, `\#`, a
//! leading `\!`).

#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct KeepList {
    rules: Vec<KeepRule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct KeepRule {
    negated: bool,
    path: String,
    /// `None` keeps whole files; `Some` members of matching files.
    member: Option<String>,
}

impl KeepRule {
    fn parse(pattern: &str) -> Option<Self> {
        let (negated, pattern) = match pattern.strip_prefix('!') {
            Some(rest) => (true, rest),
            None => (false, pattern),
        };
        let (path, member) = match unescaped_hash(pattern) {
            Some(at) => (&pattern[..at], Some(pattern[at + 1..].to_owned())),
            None => (pattern, None),
        };
        let path = path.trim_start_matches('/');
        (!path.is_empty()).then(|| Self {
            negated,
            path: path.to_owned(),
            member,
        })
    }
}

impl KeepList {
    pub fn new(patterns: &[String]) -> Self {
        Self {
            rules: patterns
                .iter()
                .filter_map(|pattern| KeepRule::parse(pattern))
                .collect(),
        }
    }

    /// Whether `pattern` names a file, as every entry has to.
    pub fn accepts(pattern: &str) -> bool {
        KeepRule::parse(pattern).is_some()
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// Whether the whole file at `path` is kept.
    pub fn keeps_file(&self, path: &str) -> bool {
        self.last_match(|rule| rule.member.is_none() && glob_matches(&rule.path, path))
    }

    /// Whether `member` (an event, component group or translation key) of the
    /// file at `path` is kept. A file rule counts as matching every member, so the last
    /// matching rule wins across both: `!path#member` after a kept file
    /// un-keeps that one member.
    pub fn keeps_member(&self, path: &str, member: &str) -> bool {
        self.last_match(|rule| {
            rule.member
                .as_deref()
                .is_none_or(|pattern| glob_matches(pattern, member))
                && glob_matches(&rule.path, path)
        })
    }

    fn last_match(&self, matches: impl Fn(&KeepRule) -> bool) -> bool {
        self.rules
            .iter()
            .rev()
            .find(|rule| matches(rule))
            .is_some_and(|rule| !rule.negated)
    }

    /// The pattern that keeps exactly `member` of `path`.
    pub fn member_pattern(path: &str, member: &str) -> String {
        let mut pattern = Self::path_pattern(path);
        pattern.push('#');
        escape_into(member, &mut pattern);
        pattern
    }

    /// The pattern that keeps exactly `path`: `*`, `?`, `#`, `\` and a
    /// leading `!` are escaped with `\`.
    pub fn path_pattern(path: &str) -> String {
        let mut pattern = String::with_capacity(path.len());
        if path.starts_with('!') {
            pattern.push('\\');
        }
        escape_into(path, &mut pattern);
        pattern
    }
}

/// The pattern matching exactly `name`.
pub fn glob_literal(name: &str) -> String {
    let mut pattern = String::with_capacity(name.len());
    for c in name.chars() {
        if matches!(c, '*' | '?' | '\\') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern
}

/// Escapes what a rule reads as syntax.
fn escape_into(text: &str, out: &mut String) {
    for c in text.chars() {
        if matches!(c, '*' | '?' | '#' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
}

/// The byte offset of the first `#` no `\\` escapes.
fn unescaped_hash(line: &str) -> Option<usize> {
    let bytes = line.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index += 2,
            b'#' => return Some(index),
            _ => index += 1,
        }
    }
    None
}

/// `*` within a segment, `**` across segments, `?` one character, `\\` makes
/// the next character literal. `salp.check.definedElsewhere` patterns read the same way.
pub fn glob_matches(pattern: &str, text: &str) -> bool {
    /// `text` behind its first character, unless the segment ends there.
    fn skip_character(text: &[u8]) -> Option<&[u8]> {
        let (first, rest) = text.split_first()?;
        let width = rest.iter().take_while(|byte| *byte & 0xC0 == 0x80).count();
        (*first != b'/').then(|| &rest[width..])
    }
    let (mut pattern, mut text) = (pattern.as_bytes(), text.as_bytes());
    // Where to go on if what follows does not match: the pattern behind the last
    // `*`, or behind the last `**/`, and the text that is left for it. Matching as
    // early as possible leaves the most for the rest, so older ones need no retry.
    let mut star: Option<(&[u8], &[u8])> = None;
    let mut folders: Option<(&[u8], &[u8])> = None;
    // Whether `pattern` starts a path segment. Only a whole-segment `**`
    // (`a/**/b`, `**/b`, `a/**`) crosses folders; any other `**` (`**.png`)
    // is a `*`, as in `.gitignore`.
    let mut segment_start = true;
    loop {
        let step = match pattern {
            [] if text.is_empty() => return true,
            [] => None,
            [b'*', b'*'] | [b'*', b'*', b'/'] if segment_start => return true,
            [b'*', b'*', b'/', rest @ ..] if segment_start => {
                (star, folders) = (None, Some((rest, text)));
                Some((rest, text, true))
            }
            [b'*', rest @ ..] => {
                let rest = rest.strip_prefix(b"*").unwrap_or(rest);
                star = Some((rest, text));
                Some((rest, text, false))
            }
            [b'?', rest @ ..] => skip_character(text).map(|text| (rest, text, false)),
            [b'\\', c, rest @ ..] => text.strip_prefix(&[*c]).map(|text| (rest, text, false)),
            [c, rest @ ..] => text
                .strip_prefix(&[*c])
                .map(|text| (rest, text, *c == b'/')),
        };
        let step = step.or_else(|| {
            star = star.and_then(|(rest, text)| Some((rest, skip_character(text)?)));
            star.map(|(rest, text)| (rest, text, false))
        });
        let step = step.or_else(|| {
            let (rest, text) = folders?;
            let slash = text.iter().position(|&byte| byte == b'/')?;
            folders = Some((rest, &text[slash + 1..]));
            Some((rest, &text[slash + 1..], true))
        });
        match step {
            Some(step) => (pattern, text, segment_start) = step,
            None => return false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keep(patterns: &[&str]) -> KeepList {
        KeepList::new(&patterns.iter().map(|&it| it.to_owned()).collect::<Vec<_>>())
    }

    #[test]
    fn keeps_files_and_members_with_gitignore_precedence() {
        let keep = keep(&[
            "RP/textures/ui/**",
            "!RP/textures/ui/old.png",
            "BP/entities/boss.json#start_phase_2",
            "**#demo:dynamic_*",
            "/RP/sounds/*.ogg",
        ]);
        assert!(keep.keeps_file("RP/textures/ui/a/b.png"));
        assert!(!keep.keeps_file("RP/textures/ui/old.png"));
        assert!(!keep.keeps_file("RP/textures/entity/pig.png"));
        assert!(keep.keeps_file("RP/sounds/a.ogg"));
        assert!(!keep.keeps_file("RP/sounds/mob/a.ogg"));
        assert!(!keep.keeps_file("BP/entities/boss.json"));
        assert!(keep.keeps_member("BP/entities/boss.json", "start_phase_2"));
        assert!(!keep.keeps_member("BP/entities/boss.json", "start_phase_3"));
        assert!(keep.keeps_member("BP/entities/any/cow.json", "demo:dynamic_grow"));
        assert!(keep.keeps_member("RP/textures/ui/x.png", "anything"));
        for nothing in ["", "/", "!", "# a comment"] {
            assert!(!KeepList::accepts(nothing), "{nothing}");
        }
    }

    #[test]
    fn generated_patterns_keep_paths_with_glob_characters() {
        let path = "!RP/textures/entity/cow#2*.png";
        let file = keep(&[&KeepList::path_pattern(path)]);
        assert!(file.keeps_file(path));
        assert!(!file.keeps_file("?RP/textures/entity/cow#2*.png"));
        for (member, others) in [
            ("demo:grow", ["demo:other", "demo:grows"]),
            ("demo:phase*", ["demo:phase1", "demo:phase_2"]),
        ] {
            let list = keep(&[&KeepList::member_pattern(path, member)]);
            assert!(list.keeps_member(path, member));
            assert!(others.iter().all(|other| !list.keeps_member(path, other)));
        }
    }

    #[test]
    fn question_marks_match_one_character() {
        let keep = keep(&["RP/textures/phase?.png", "RP/*é.png"]);
        assert!(keep.keeps_file("RP/textures/phaseé.png"));
        assert!(keep.keeps_file("RP/textures/phase1.png"));
        assert!(!keep.keeps_file("RP/textures/phaseéé.png"));
        assert!(keep.keeps_file("RP/café.png"));
    }

    #[test]
    fn many_stars_take_no_exponential_time() {
        let name = "a".repeat(2000);
        assert!(!glob_matches(&"*a*?b".repeat(200), &name));
        assert!(!glob_matches(&format!("{}b", "*a".repeat(200)), &name));
        assert!(glob_matches(&"*a".repeat(200), &name));
        let path = "a/".repeat(200);
        assert!(!glob_matches(&format!("{}b", "**/a/".repeat(50)), &path));
        assert!(glob_matches("**/a/*b/**/*c*.?", "x/a/b/a/ab/x/bcé.é"));
    }

    /// The cases the feature-dependencies extension's `keepPattern` is
    /// tested against too, so both write the same patterns.
    #[test]
    fn path_patterns_match_the_shared_cases() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("keep_patterns.json")).unwrap();
        for case in cases["cases"].as_array().unwrap() {
            let (path, pattern) = (
                case["path"].as_str().unwrap(),
                case["pattern"].as_str().unwrap(),
            );
            assert_eq!(KeepList::path_pattern(path), pattern, "{path:?}");
            assert!(keep(&[pattern]).keeps_file(path), "{path:?}");
        }
    }

    #[test]
    fn a_double_star_inside_a_segment_is_a_single_star() {
        let keep = keep(&["RP/textures/entity/**.png", "BP/a**/x.json"]);
        assert!(keep.keeps_file("RP/textures/entity/cow.png"));
        assert!(!keep.keeps_file("RP/textures/entity/mob/cow.png"));
        assert!(keep.keeps_file("BP/abc/x.json"));
        assert!(!keep.keeps_file("BP/a/b/x.json"));
        // Whole-segment `**` still crosses folders.
        let keep = self::keep(&["RP/**/cow.png", "**/pig.png", "BP/**"]);
        assert!(keep.keeps_file("RP/textures/entity/cow.png"));
        assert!(keep.keeps_file("RP/cow.png"));
        assert!(keep.keeps_file("RP/a/pig.png"));
        assert!(keep.keeps_file("BP/a/b.json"));
    }

    #[test]
    fn a_later_member_pattern_narrows_a_kept_file() {
        let keep = keep(&["BP/entities/**", "!BP/entities/boss.json#demo:old_event"]);
        assert!(keep.keeps_file("BP/entities/boss.json"));
        assert!(keep.keeps_member("BP/entities/boss.json", "demo:new_event"));
        assert!(!keep.keeps_member("BP/entities/boss.json", "demo:old_event"));
        assert!(keep.keeps_member("BP/entities/cow.json", "demo:old_event"));
    }
}

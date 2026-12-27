//! Schema `pattern`s, matched without the regex engine where they allow.
//!
//! Bundled schemas use a few dozen short patterns: character classes,
//! quantifiers, groups and alternation between optional `^` and `$`. Such a
//! pattern compiles to a position automaton (Glushkov) over ASCII, with
//! each position one bit of a `u64`, and that to a DFA table: a step reads
//! one entry. Patterns
//! beyond that subset (Unicode classes, more than 64 positions) and non-ASCII
//! text use [`regex::Regex`], whose answers the automaton reproduces exactly
//! for ASCII text.
//!
//! Neither has lookaround. The one form the schemas need, a literal prefix
//! excluded at the start (`^(?!minecraft:)...`), is checked separately; other
//! lookaround makes the pattern invalid.

use regex::Regex;
use std::borrow::Cow;
use std::sync::{Arc, LazyLock, Mutex};

/// A compiled `pattern`; clones share it.
#[derive(Debug, Clone)]
pub(crate) struct Pattern(Arc<Compiled>);

#[derive(Debug)]
struct Compiled {
    source: Box<str>,
    /// The literal in a leading `^(?!literal)`. The rest is compiled without.
    excluded: Option<Box<str>>,
    dfa: Option<Dfa>,
    regex: Regex,
}

impl Pattern {
    /// `None` for a pattern the regex engine rejects.
    pub(crate) fn new(pattern: &str) -> Option<Self> {
        let (excluded, rest) = match excluded_prefix(pattern) {
            Some((literal, rest)) => (Some(literal.into()), Cow::Owned(format!("^{rest}"))),
            None => (None, Cow::Borrowed(pattern)),
        };
        let regex = Regex::new(&rest).ok()?;
        Some(Self(Arc::new(Compiled {
            source: pattern.into(),
            excluded,
            dfa: Automaton::compile(&rest).and_then(|automaton| Dfa::build(&automaton)),
            regex,
        })))
    }

    #[inline]
    pub(crate) fn is_match(&self, text: &str) -> bool {
        if let Some(excluded) = &self.0.excluded {
            if text.starts_with(&**excluded) {
                return false;
            }
        }
        match &self.0.dfa {
            Some(dfa) if text.is_ascii() => dfa.is_match(text.as_bytes()),
            _ => self.0.regex.is_match(text),
        }
    }

    /// The pattern's source.
    pub(crate) fn as_str(&self) -> &str {
        &self.0.source
    }

    #[cfg(test)]
    fn is_native(&self) -> bool {
        self.0.dfa.is_some()
    }
}

/// Splits `^(?!literal)rest` into its literal and rest. `None` when the
/// literal has regex syntax, or when a `|` in the rest could leave the
/// exclusion to one alternative.
fn excluded_prefix(pattern: &str) -> Option<(&str, &str)> {
    let (literal, rest) = pattern.strip_prefix("^(?!")?.split_once(')')?;
    let plain = |c: char| c.is_alphanumeric() || matches!(c, ':' | '_' | '-' | '/');
    (literal.chars().all(plain) && !rest.contains('|')).then_some((literal, rest))
}

/// `pattern` compiled once per process. Schemas repeat the same few dozen
/// patterns across many nodes, validators and graphs. Invalid patterns are
/// `None`.
pub(crate) fn compiled(pattern: &str) -> Option<Pattern> {
    static PATTERNS: LazyLock<Mutex<std::collections::BTreeMap<Box<str>, Option<Pattern>>>> =
        LazyLock::new(Default::default);
    let mut patterns = PATTERNS.lock().unwrap();
    if let Some(compiled) = patterns.get(pattern) {
        return compiled.clone();
    }
    let compiled = Pattern::new(pattern);
    patterns.insert(pattern.into(), compiled.clone());
    compiled
}

/// At most this many positions: one bit each.
const MAX_POSITIONS: usize = 64;
/// Counted repetition expands to copies; larger counts use the regex.
const MAX_REPEAT: u32 = 16;

/// The ASCII bytes a position accepts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Class([u64; 2]);

impl Class {
    fn byte(byte: u8) -> Self {
        let mut class = Self::default();
        class.insert(byte);
        class
    }

    fn range(from: u8, to: u8) -> Self {
        let mut class = Self::default();
        for byte in from..=to {
            class.insert(byte);
        }
        class
    }

    fn insert(&mut self, byte: u8) {
        self.0[(byte >> 6) as usize] |= 1 << (byte & 63);
    }

    fn contains(self, byte: u8) -> bool {
        byte < 128 && self.0[(byte >> 6) as usize] & (1 << (byte & 63)) != 0
    }

    fn union(self, other: Self) -> Self {
        Self([self.0[0] | other.0[0], self.0[1] | other.0[1]])
    }

    /// The other ASCII bytes. Non-ASCII text never reaches the automaton.
    fn negate(self) -> Self {
        Self([!self.0[0], !self.0[1]])
    }

    fn digit() -> Self {
        Self::range(b'0', b'9')
    }

    fn word() -> Self {
        Self::digit()
            .union(Self::range(b'a', b'z'))
            .union(Self::range(b'A', b'Z'))
            .union(Self::byte(b'_'))
    }

    /// ASCII `White_Space`: tab through carriage return, and space.
    fn space() -> Self {
        Self::range(b'\t', b'\r').union(Self::byte(b' '))
    }

    /// `.`: anything but a line feed.
    fn dot() -> Self {
        Self::byte(b'\n').negate()
    }
}

#[derive(Debug, Clone)]
enum Node {
    Empty,
    Class(Class),
    Concat(Vec<Node>),
    Alternation(Vec<Node>),
    Repeat(Box<Node>, u32, Option<u32>),
}

/// A recursive-descent parser for the supported subset; `None` leaves the
/// pattern to the regex engine.
struct Parser<'p> {
    bytes: &'p [u8],
    at: usize,
    /// Groups the parser is inside.
    depth: u32,
    /// Whether `|` splits the whole pattern, outside every group.
    top_alternation: bool,
}

impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.at).copied()
    }

    fn next(&mut self) -> Option<u8> {
        let byte = self.peek()?;
        self.at += 1;
        Some(byte)
    }

    fn eat(&mut self, byte: u8) -> bool {
        let found = self.peek() == Some(byte);
        self.at += usize::from(found);
        found
    }

    fn alternation(&mut self) -> Option<Node> {
        let mut branches = vec![self.concat()?];
        while self.eat(b'|') {
            self.top_alternation |= self.depth == 0;
            branches.push(self.concat()?);
        }
        Some(if branches.len() == 1 {
            branches.pop()?
        } else {
            Node::Alternation(branches)
        })
    }

    fn concat(&mut self) -> Option<Node> {
        let mut items = Vec::new();
        while let Some(byte) = self.peek() {
            if matches!(byte, b'|' | b')') {
                break;
            }
            let atom = self.atom()?;
            items.push(self.quantified(atom)?);
        }
        Some(match items.len() {
            0 => Node::Empty,
            1 => items.pop()?,
            _ => Node::Concat(items),
        })
    }

    fn atom(&mut self) -> Option<Node> {
        Some(match self.next()? {
            b'(' => {
                if self.eat(b'?') {
                    // Only non-capturing groups; lookaround and flags are not
                    // supported.
                    if !self.eat(b':') {
                        return None;
                    }
                }
                self.depth += 1;
                let inner = self.alternation()?;
                self.depth -= 1;
                if !self.eat(b')') {
                    return None;
                }
                inner
            }
            b'[' => Node::Class(self.class()?),
            b'.' => Node::Class(Class::dot()),
            b'\\' => Node::Class(self.escape()?),
            // Anchors inside the pattern, and stray quantifiers.
            b'^' | b'$' | b'*' | b'+' | b'?' | b'{' | b')' | b']' => return None,
            byte if byte.is_ascii() => Node::Class(Class::byte(byte)),
            _ => return None,
        })
    }

    fn escape(&mut self) -> Option<Class> {
        Some(match self.next()? {
            b'd' => Class::digit(),
            b'D' => Class::digit().negate(),
            b'w' => Class::word(),
            b'W' => Class::word().negate(),
            b's' => Class::space(),
            b'S' => Class::space().negate(),
            b't' => Class::byte(b'\t'),
            b'n' => Class::byte(b'\n'),
            b'r' => Class::byte(b'\r'),
            // `\<` and `\>` are word boundaries; other escaped punctuation is
            // itself.
            b'<' | b'>' => return None,
            byte if byte.is_ascii_punctuation() => Class::byte(byte),
            _ => return None,
        })
    }

    fn class(&mut self) -> Option<Class> {
        let negated = self.eat(b'^');
        let mut class = Class::default();
        let mut first = true;
        loop {
            let byte = self.next()?;
            let item = match byte {
                b']' if !first => break,
                // Nested classes, set operations and POSIX classes.
                b'[' | b'&' | b'~' => return None,
                // `--` is class difference.
                b'-' if self.peek() == Some(b'-') => return None,
                b'\\' => {
                    let escaped = self.escape()?;
                    if self.peek() == Some(b'-') && self.bytes.get(self.at + 1) != Some(&b']') {
                        return None;
                    }
                    class = class.union(escaped);
                    first = false;
                    continue;
                }
                byte if byte.is_ascii() => byte,
                _ => return None,
            };
            first = false;
            if self.peek() == Some(b'-') && self.bytes.get(self.at + 1).is_some_and(|b| *b != b']')
            {
                self.at += 1;
                let to = match self.next()? {
                    b'\\' => {
                        let next = self.next()?;
                        if !next.is_ascii_punctuation() {
                            return None;
                        }
                        next
                    }
                    // The second '-' of a set difference is not a range endpoint.
                    b'[' | b'-' => return None,
                    to if to.is_ascii() => to,
                    _ => return None,
                };
                if to < item {
                    return None;
                }
                class = class.union(Class::range(item, to));
            } else {
                class.insert(item);
            }
        }
        Some(if negated { class.negate() } else { class })
    }

    fn quantified(&mut self, atom: Node) -> Option<Node> {
        let (min, max) = match self.peek() {
            Some(b'*') => (0, None),
            Some(b'+') => (1, None),
            Some(b'?') => (0, Some(1)),
            Some(b'{') => return self.counted(atom),
            _ => return Some(atom),
        };
        self.at += 1;
        // Laziness does not change whether a pattern matches.
        self.eat(b'?');
        if matches!(self.peek(), Some(b'*' | b'+' | b'?' | b'{')) {
            return None;
        }
        Some(Node::Repeat(Box::new(atom), min, max))
    }

    fn counted(&mut self, atom: Node) -> Option<Node> {
        self.at += 1;
        let number = |parser: &mut Self| {
            let start = parser.at;
            while parser.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                parser.at += 1;
            }
            std::str::from_utf8(&parser.bytes[start..parser.at])
                .ok()?
                .parse::<u32>()
                .ok()
        };
        let min = number(self)?;
        let max = if self.eat(b',') {
            if self.peek() == Some(b'}') {
                None
            } else {
                Some(number(self)?)
            }
        } else {
            Some(min)
        };
        if !self.eat(b'}') || max.is_some_and(|max| max < min || max > MAX_REPEAT) {
            return None;
        }
        if min > MAX_REPEAT {
            return None;
        }
        self.eat(b'?');
        Some(Node::Repeat(Box::new(atom), min, max))
    }
}

/// A position automaton: bit `p` of a state is position `p`.
#[derive(Debug, Clone)]
struct Automaton {
    /// Positions accepting each ASCII byte.
    accepts: [u64; 128],
    /// Positions a match may start with, and end with.
    first: u64,
    last: u64,
    /// Positions that may follow each position.
    follow: [u64; MAX_POSITIONS],
    nullable: bool,
    anchored_start: bool,
    anchored_end: bool,
}

/// What a subpattern contributes: whether it matches the empty string, and
/// the positions it may start and end with.
#[derive(Clone, Copy)]
struct Shape {
    nullable: bool,
    first: u64,
    last: u64,
}

struct Builder {
    classes: Vec<Class>,
    follow: [u64; MAX_POSITIONS],
}

impl Builder {
    fn shape(&mut self, node: &Node) -> Option<Shape> {
        Some(match node {
            Node::Empty => Shape {
                nullable: true,
                first: 0,
                last: 0,
            },
            Node::Class(class) => {
                if self.classes.len() == MAX_POSITIONS {
                    return None;
                }
                let bit = 1 << self.classes.len();
                self.classes.push(*class);
                Shape {
                    nullable: false,
                    first: bit,
                    last: bit,
                }
            }
            Node::Concat(items) => {
                let mut shape = Shape {
                    nullable: true,
                    first: 0,
                    last: 0,
                };
                for item in items {
                    let next = self.shape(item)?;
                    self.link(shape.last, next.first);
                    shape = Shape {
                        nullable: shape.nullable && next.nullable,
                        first: shape.first | if shape.nullable { next.first } else { 0 },
                        last: next.last | if next.nullable { shape.last } else { 0 },
                    };
                }
                shape
            }
            Node::Alternation(branches) => {
                let mut shape = Shape {
                    nullable: false,
                    first: 0,
                    last: 0,
                };
                for branch in branches {
                    let next = self.shape(branch)?;
                    shape.nullable |= next.nullable;
                    shape.first |= next.first;
                    shape.last |= next.last;
                }
                shape
            }
            Node::Repeat(inner, min, max) => {
                // `x{2,4}` is `x x x? x?`; `x{2,}` is `x x+`; copies get
                // positions of their own.
                let mut items = Vec::new();
                let required = match max {
                    None => min.saturating_sub(1),
                    Some(_) => *min,
                };
                for _ in 0..required {
                    items.push((false, false));
                }
                match max {
                    None => items.push((*min == 0, true)),
                    Some(max) => {
                        for _ in *min..*max {
                            items.push((true, false));
                        }
                    }
                }
                let mut shape = Shape {
                    nullable: true,
                    first: 0,
                    last: 0,
                };
                for (optional, repeated) in items {
                    let mut next = self.shape(inner)?;
                    if repeated {
                        self.link(next.last, next.first);
                    }
                    next.nullable |= optional;
                    self.link(shape.last, next.first);
                    shape = Shape {
                        nullable: shape.nullable && next.nullable,
                        first: shape.first | if shape.nullable { next.first } else { 0 },
                        last: next.last | if next.nullable { shape.last } else { 0 },
                    };
                }
                shape
            }
        })
    }

    /// Positions in `from` may be followed by positions in `to`.
    fn link(&mut self, mut from: u64, to: u64) {
        while from != 0 {
            self.follow[from.trailing_zeros() as usize] |= to;
            from &= from - 1;
        }
    }
}

impl Automaton {
    fn compile(pattern: &str) -> Option<Self> {
        let mut body = pattern.as_bytes();
        let anchored_start = body.first() == Some(&b'^');
        if anchored_start {
            body = &body[1..];
        }
        // `$` ends the pattern unless escaped.
        let escaped = body
            .iter()
            .rev()
            .skip(1)
            .take_while(|&&byte| byte == b'\\')
            .count()
            % 2
            == 1;
        let anchored_end = body.last() == Some(&b'$') && !escaped;
        if anchored_end {
            body = &body[..body.len() - 1];
        }
        let mut parser = Parser {
            bytes: body,
            at: 0,
            depth: 0,
            top_alternation: false,
        };
        let node = parser.alternation()?;
        if parser.at != body.len() {
            return None;
        }
        // An anchor binds to the first or last branch of a top-level
        // alternation only.
        if (anchored_start || anchored_end) && parser.top_alternation {
            return None;
        }
        let mut builder = Builder {
            classes: Vec::new(),
            follow: [0; MAX_POSITIONS],
        };
        let shape = builder.shape(&node)?;
        let mut accepts = [0u64; 128];
        for (position, class) in builder.classes.iter().enumerate() {
            for byte in 0..128u8 {
                if class.contains(byte) {
                    accepts[byte as usize] |= 1 << position;
                }
            }
        }
        Some(Self {
            accepts,
            first: shape.first,
            last: shape.last,
            follow: builder.follow,
            nullable: shape.nullable,
            anchored_start,
            anchored_end,
        })
    }

    /// The positions that may follow those in `state`.
    fn step(&self, mut state: u64) -> u64 {
        let mut next = 0;
        while state != 0 {
            next |= self.follow[state.trailing_zeros() as usize];
            state &= state - 1;
        }
        next
    }

    /// Whether `text`, all ASCII, matches somewhere: everywhere between
    /// anchors that are present. [`Dfa::is_match`] answers alike.
    #[cfg(test)]
    fn is_match(&self, text: &[u8]) -> bool {
        if self.nullable && (!self.anchored_start || !self.anchored_end || text.is_empty()) {
            return true;
        }
        let mut state = 0u64;
        for (at, &byte) in text.iter().enumerate() {
            let mut next = if at == 0 || !self.anchored_start {
                self.first
            } else {
                0
            };
            let mut from = state;
            while from != 0 {
                next |= self.follow[from.trailing_zeros() as usize];
                from &= from - 1;
            }
            state = next & self.accepts[byte as usize];
            if !self.anchored_end && state & self.last != 0 {
                return true;
            }
            if state == 0 && self.anchored_start {
                return false;
            }
        }
        self.anchored_end && state & self.last != 0
    }
}

/// At most this many DFA states; larger automata use the regex engine.
const MAX_STATES: usize = 256;
/// No match can follow.
const DEAD: u16 = 0;
/// A match was found; only patterns without `$` reach it.
const MATCHED: u16 = 1;
const START: u16 = 2;

/// An [`Automaton`] determinized: `next[state * classes + class]`.
#[derive(Debug)]
struct Dfa {
    /// Each ASCII byte's class: bytes every position treats alike.
    class: [u8; 128],
    classes: usize,
    next: Box<[u16]>,
    /// Whether text ending in each nonterminal state matches.
    accepting: Box<[bool]>,
    /// The pattern matches the empty string wherever its anchors allow.
    nullable_anywhere: bool,
    nullable: bool,
}

impl Dfa {
    fn build(automaton: &Automaton) -> Option<Self> {
        let mut class = [0u8; 128];
        let mut representatives: Vec<u8> = Vec::new();
        for byte in 0..128u8 {
            let accepts = automaton.accepts[byte as usize];
            class[byte as usize] = match representatives
                .iter()
                .position(|&other| automaton.accepts[other as usize] == accepts)
            {
                Some(found) => found as u8,
                None => {
                    representatives.push(byte);
                    representatives.len() as u8 - 1
                }
            };
        }
        let classes = representatives.len();
        // States are sets of positions just consumed; the start state alone
        // may begin a match under `^`.
        let mut states: Vec<(u64, bool)> = vec![(0, false), (0, false), (0, true)];
        let mut ids = std::collections::HashMap::from([((0u64, true), START)]);
        let mut next = vec![DEAD; 3 * classes];
        let mut at = START as usize;
        while at < states.len() {
            let (set, initial) = states[at];
            let starts = if initial || !automaton.anchored_start {
                automaton.first
            } else {
                0
            };
            let reachable = starts | automaton.step(set);
            for (byte_class, &byte) in representatives.iter().enumerate() {
                let set = reachable & automaton.accepts[byte as usize];
                let target = if !automaton.anchored_end && set & automaton.last != 0 {
                    MATCHED
                } else if set == 0 && automaton.anchored_start {
                    DEAD
                } else {
                    match ids.get(&(set, false)) {
                        Some(&id) => id,
                        None => {
                            if states.len() == MAX_STATES {
                                return None;
                            }
                            let id = states.len() as u16;
                            states.push((set, false));
                            next.resize(states.len() * classes, DEAD);
                            ids.insert((set, false), id);
                            id
                        }
                    }
                };
                next[at * classes + byte_class] = target;
            }
            at += 1;
        }
        let accepting = states
            .iter()
            .map(|&(set, _)| automaton.anchored_end && set & automaton.last != 0)
            .collect();
        Some(Self {
            class,
            classes,
            next: next.into(),
            accepting,
            nullable_anywhere: automaton.nullable
                && (!automaton.anchored_start || !automaton.anchored_end),
            nullable: automaton.nullable,
        })
    }

    /// Whether `text`, all ASCII, matches somewhere: everywhere between
    /// anchors that are present.
    #[inline]
    fn is_match(&self, text: &[u8]) -> bool {
        if self.nullable_anywhere || self.nullable && text.is_empty() {
            return true;
        }
        let mut state = START;
        for &byte in text {
            state = self.next[state as usize * self.classes + self.class[byte as usize] as usize];
            if state <= MATCHED {
                return state == MATCHED;
            }
        }
        self.accepting[state as usize]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every bundled pattern, and a few shapes they do not use.
    const PATTERNS: &[&str] = &[
        "^#[A-Za-z0-9_]+$",
        "^\\d+(\\.\\d+)?$",
        "^@.+$",
        "^\\w+:\\w+$",
        "^(?!minecraft:)[^\\s:]+:[^\\s:]+$",
        "^#[a-zA-Z0-9_]+$",
        "^minecraft:[a-z_]*:[0-9]*$",
        "^[0-9]+$",
        "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$",
        "^(#?([0-9A-Fa-f]{3}){1,2}|(\\$|#)[a-zA-Z0-9_.-]+|white|black|yellow|orange|green|\\(.*\\))$",
        ".+:.+",
        "^trading/",
        "^minecraft:[a-z_]*<[a-z_:]*>$",
        "^itemGroup\\.name\\.",
        "^controller.animation\\..+$",
        "^\\s*[+-]?(?:[0-9]|\\.[0-9])",
        "^\\(.*\\)\\s+(and|or)\\s+.+$",
        "^[a-z0-9._-]+:[a-z0-9_./-]+$",
        "^[A-Za-z0-9_.:-]+$",
        "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
        "^@[a-zA-Z0-9_]+\\.[a-zA-Z0.9_]+$",
        "^(fill|default|((\\s*(\\+|-)+\\s*)?\\s*\\d+(\\.\\d+)?\\s*(c%|px|%(c|y|x|cm|sm)?)\\s*){1,})$",
        "^(default|((\\s*(\\+|-)+\\s*)?((\\d+(.\\d+)?(px|%(c|y|x|cm|sm)?)|default))\\s*){1,})$",
        "^(\\$[a-zA-Z0-9_.-]+|\\(.*\\))$",
        "^([A-Za-z0-9_.-]*|#[A-Za-z0-9_.-]+)$",
        "^(?:[A-Za-z0-9_.-]+:)?geometry\\..*",
        "^(?:0\\.[0-9]+|1\\.[0-7])\\.[0-9]+$",
        "^(#[a-zA-Z0-9_]+|\\$[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]*((\\\\|\\/)[a-zA-Z0-9_-]*){0,}(.(png|jpe?g))?)$",
        "^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$",
        ".+",
        ".*",
        "^water|air|weather|lava$",
        "^[0-9]*$",
        "^-?([0-9]+(\\.[0-9]+)?|\\.[0-9]+)$",
        "^(variable|v)\\..*",
        "\\$[a-zA-Z0-9_]+",
        "[0-9]+.?[0-9]*",
        "[a-zA-Z0-9_/.]+(@([a-zA-Z0-9._/])?[a-zA-Z0-9_./])?",
        "a$",
        "^$",
        "^a*$",
        "(a|)b",
        "x{2,3}y{0,}z{2}",
        "[]a]",
        "[a-]",
        "\\$",
        "a\\$",
        "^\\<a",
        "a\\>",
        "^[a-z--b]$",
        "[a-]-",
    ];

    fn samples() -> Vec<String> {
        let mut samples: Vec<String> = [
            "",
            "<a",
            "a b",
            "a>",
            "_",
            "a-b-",
            " ",
            "\n",
            "a",
            "b",
            "ab",
            "aab",
            "xxyzz",
            "xxxzz",
            "xyzz",
            "]",
            "-",
            "$",
            "a$",
            "#",
            "#abc",
            "#a_b9",
            "#a-b",
            "@",
            "@x",
            "@a.b",
            "1",
            "12",
            "1.5",
            "1.",
            ".5",
            "-1.5",
            "1.2.3",
            "1.2.3-beta.1+build",
            "01.2.3",
            "minecraft:a:1",
            "minecraft:pig",
            "demo:pig",
            "a:b:c",
            ":",
            "a:",
            "minecraft:a_b<c:d>",
            "trading/x",
            "xtrading/",
            "itemGroup.name.foo",
            "controller.animation.foo",
            "controller_animation.x",
            " +1",
            "+.5",
            "(a) and b",
            "(a)or b",
            "(x)  or  y",
            "white",
            "#fff",
            "#ffffff",
            "fff",
            "$var",
            "$a-b",
            "(1)",
            "geometry.x",
            "ns:geometry.x",
            "0.5.1",
            "1.7.2",
            "1.8.2",
            "tex/a",
            "tex\\a.png",
            "a.jpeg",
            "#12345678",
            "#1234567",
            "water",
            "air",
            "lava",
            "lavax",
            "xwater",
            "variable.x",
            "v.y",
            "q.x",
            "path/to.x@a.b",
            "12a3",
            "fill",
            "default",
            "10px",
            "+ 5 %c",
            "100%",
            "5 c%",
            "3cm",
            "00000000-0000-4000-8000-000000000000",
            "00000000-0000-5000-8000-000000000000",
            "a\tb",
            "a\u{b}b",
            "ü",
            "#ü",
            "1ü",
        ]
        .iter()
        .map(|sample| (*sample).to_owned())
        .collect();
        // Every short string over a small alphabet.
        let alphabet = [
            'a', 'b', 'x', 'y', 'z', '0', '9', '.', ':', '#', '$', '-', ' ',
        ];
        for first in alphabet {
            samples.push(first.to_string());
            for second in alphabet {
                samples.push(format!("{first}{second}"));
                for third in ['a', 'z', '0', '.', ':'] {
                    samples.push(format!("{first}{second}{third}"));
                }
            }
        }
        samples
    }

    #[test]
    fn native_matching_agrees_with_the_regex_engine() {
        let samples = samples();
        for pattern in PATTERNS {
            // The regex engine has no lookahead to compare with.
            if excluded_prefix(pattern).is_some() {
                continue;
            }
            let regex = Regex::new(pattern).expect("valid pattern");
            let compiled = Pattern::new(pattern).expect("valid pattern");
            let automaton = Automaton::compile(pattern);
            for sample in &samples {
                assert_eq!(
                    compiled.is_match(sample),
                    regex.is_match(sample),
                    "{pattern:?} on {sample:?}"
                );
                if let Some(automaton) = automaton.as_ref().filter(|_| sample.is_ascii()) {
                    assert_eq!(
                        automaton.is_match(sample.as_bytes()),
                        regex.is_match(sample),
                        "automaton {pattern:?} on {sample:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn only_anchored_alternation_uses_the_regex_engine() {
        let regex_only: Vec<&str> = PATTERNS
            .iter()
            .copied()
            .filter(|pattern| Pattern::new(pattern).is_some_and(|pattern| !pattern.is_native()))
            .collect();
        assert_eq!(
            regex_only,
            ["^water|air|weather|lava$", "^\\<a", "a\\>", "^[a-z--b]$"]
        );
        assert!(Pattern::new("(").is_none());
    }

    #[test]
    fn a_leading_lookahead_excludes_a_literal_prefix() {
        let source = "^(?!minecraft:)[^\\s:]+:[^\\s:]+$";
        let pattern = Pattern::new(source).expect("supported lookahead");
        assert_eq!(pattern.as_str(), source);
        for (text, matches) in [
            ("demo:glow", true),
            ("minecraft_demo:glow", true),
            ("démo:glow", true),
            ("minecraft:glow", false),
            ("glow", false),
            ("demo:a b", false),
        ] {
            assert_eq!(pattern.is_match(text), matches, "{text:?}");
        }
        for unsupported in ["^(?!a.b)c", "^(?!a)b|c", "^(?=a)b", "a(?!b)"] {
            assert!(Pattern::new(unsupported).is_none(), "{unsupported:?}");
        }
    }
}

#[test]
fn decoding_regression_ascii_class_difference_matches_regex() {
    let source = "^[!--a]$";
    let compiled = Pattern::new(source).unwrap();
    let reference = Regex::new(source).unwrap();
    for sample in ["a", "!", "-", "0"] {
        assert_eq!(
            compiled.is_match(sample),
            reference.is_match(sample),
            "{sample}"
        );
    }
}

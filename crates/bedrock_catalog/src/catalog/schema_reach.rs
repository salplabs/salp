//! Which schema documents can reach an `x-salp-index` declaration through
//! `$ref`s, decided once for an installed schema set.
//!
//! Index graphs compile only the documents a declaration is reachable from,
//! so every other referenced document (most component bodies) is skipped
//! without being parsed. Each document's references are read from its
//! source tokens, and "reaches a declaration" then propagates from the
//! declaring documents back along the reversed references in one pass. The
//! references are kept, so other markers (reference graphs ask for
//! `x-salp-reference`s to some kinds) propagate the same way.

#[cfg(any(test, feature = "compile"))]
use std::ops::ControlFlow;

#[cfg(any(test, feature = "compile"))]
use salp_json::JsonSourceTokenKind;

/// Documents by id (their position in key order) and whether each reaches a
/// declaration.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub(crate) struct SchemaReach {
    /// Every document key in byte order, concatenated; key `id` ends at
    /// `ends[id]` and starts where key `id - 1` ends.
    keys: String,
    ends: Box<[u32]>,
    /// One bit per document id.
    reaches: Box<[u64]>,
    /// Reversed references, `(target, referrer)`, sorted.
    edges: Box<[(u32, u32)]>,
    /// `(kind, document)` for every `kind` member of a document that has an
    /// `x-salp-reference`, sorted; what reference graphs prune by.
    kinds: Box<[(Box<str>, u32)]>,
    /// Overrides, which are assumed to name every kind.
    overrides: Box<[u32]>,
}

impl SchemaReach {
    /// `sources` are the installed documents' texts. An override replaces a
    /// document and is assumed to declare, as test catalogs need no pruning.
    #[cfg(any(test, feature = "compile"))]
    pub(super) fn build<'s>(
        sources: impl Iterator<Item = (&'s str, &'s [u8])>,
        overrides: impl Iterator<Item = &'s str>,
    ) -> Self {
        // `None` marks an override: it declares, so its references are moot.
        let mut documents = sources
            .map(|(key, source)| (key, Some(source)))
            .chain(overrides.map(|key| (key, None)))
            .collect::<Vec<_>>();
        // An override sorts after its source with the same key and wins.
        documents.sort_unstable_by(|left, right| {
            left.0
                .cmp(right.0)
                .then(left.1.is_none().cmp(&right.1.is_none()))
        });
        documents.dedup_by(|later, earlier| {
            let same = later.0 == earlier.0;
            if same {
                earlier.1 = later.1;
            }
            same
        });
        let mut keys = String::with_capacity(documents.iter().map(|(key, _)| key.len()).sum());
        let ends = documents
            .iter()
            .map(|(key, _)| {
                keys.push_str(key);
                u32::try_from(keys.len()).expect("schema keys fit u32")
            })
            .collect();
        let mut reach = Self {
            keys,
            ends,
            reaches: vec![0; documents.len().div_ceil(64)].into_boxed_slice(),
            edges: Box::default(),
            kinds: Box::default(),
            overrides: Box::default(),
        };
        static DECLARATION: std::sync::LazyLock<memchr::memmem::Finder<'static>> =
            std::sync::LazyLock::new(|| memchr::memmem::Finder::new(b"x-salp-index"));
        static REFERENCE: std::sync::LazyLock<memchr::memmem::Finder<'static>> =
            std::sync::LazyLock::new(|| memchr::memmem::Finder::new(b"x-salp-reference"));
        // A hash index over the keys resolves each reference in one probe.
        let ids = documents
            .iter()
            .enumerate()
            .map(|(id, (key, _))| (*key, id as u32))
            .collect::<salp_syntax::FastMap<_, _>>();
        // Every `shares`-th document from `share`: the declaring ones, and
        // every document's reversed references, (target, referrer), which
        // [`Self::reaching`] also follows for other markers.
        let scan = |share: usize, shares: usize| {
            let mut found = Scanned::default();
            let (mut directory, mut target, mut scratch) =
                (String::new(), String::new(), String::new());
            for (id, (key, source)) in documents.iter().enumerate().skip(share).step_by(shares) {
                let id = id as u32;
                let Some(source) = source else {
                    found.declaring.push(id);
                    found.overrides.push(id);
                    continue;
                };
                if DECLARATION.find(source).is_some() {
                    found.declaring.push(id);
                }
                let Ok(source) = std::str::from_utf8(source) else {
                    continue;
                };
                if REFERENCE.find(source.as_bytes()).is_some() {
                    for_each_kind(source, &mut scratch, |kind| {
                        found.kinds.push((kind.into(), id));
                    });
                }
                // One document's references all resolve from its directory.
                directory.clear();
                super::schema_reference_directory(key, &mut directory);
                for_each_document_reference(source, &mut scratch, |document| {
                    target.clear();
                    target.push_str(&directory);
                    super::apply_schema_reference(document, &mut target);
                    if let Some(&target) = ids.get(target.as_str()) {
                        found.edges.push((target, id));
                    }
                });
            }
            found
        };
        let shares = in_shares(documents.len(), &scan);
        let mut declaring =
            Vec::with_capacity(shares.iter().map(|found| found.declaring.len()).sum());
        let mut edges = Vec::with_capacity(shares.iter().map(|found| found.edges.len()).sum());
        let mut kinds = Vec::with_capacity(shares.iter().map(|found| found.kinds.len()).sum());
        let mut overrides = Vec::new();
        for found in shares {
            declaring.extend(found.declaring);
            edges.extend(found.edges);
            kinds.extend(found.kinds);
            overrides.extend(found.overrides);
        }
        edges.sort_unstable();
        kinds.sort_unstable();
        kinds.dedup();
        reach.edges = edges.into_boxed_slice();
        reach.kinds = kinds.into_boxed_slice();
        reach.overrides = overrides.into_boxed_slice();
        reach.reaches = reach.reaching(declaring).into_boxed_slice();
        reach
    }

    /// One bit per document id: the document may hold an `x-salp-reference`
    /// to one of `kinds`, or references one that may.
    pub(super) fn naming(&self, kinds: &[&str]) -> Vec<u64> {
        let mut naming = self.overrides.to_vec();
        for kind in kinds {
            let start = self.kinds.partition_point(|(known, _)| &**known < *kind);
            naming.extend(
                self.kinds[start..]
                    .iter()
                    .take_while(|(known, _)| &**known == *kind)
                    .map(|(_, id)| *id),
            );
        }
        self.reaching(naming)
    }

    /// One bit per document id: the document is one of `declaring`, or
    /// references one, propagated back along the reversed references.
    pub(super) fn reaching(&self, mut declaring: Vec<u32>) -> Vec<u64> {
        let mut reaches = vec![0u64; self.len().div_ceil(64)];
        for &id in &declaring {
            reaches[id as usize / 64] |= 1 << (id % 64);
        }
        while let Some(target) = declaring.pop() {
            let start = self.edges.partition_point(|edge| edge.0 < target);
            let end = start + self.edges[start..].partition_point(|edge| edge.0 == target);
            for &(_, referrer) in &self.edges[start..end] {
                let (word, bit) = (referrer as usize / 64, 1 << (referrer % 64));
                if reaches[word] & bit == 0 {
                    reaches[word] |= bit;
                    declaring.push(referrer);
                }
            }
        }
        reaches
    }

    /// Whether every offset and id stays inside the tables, and keys and
    /// edges are sorted as lookups assume.
    pub(crate) fn validate(&self) -> Result<(), String> {
        let len = self.ends.len();
        let mut start = 0;
        let mut previous: Option<&str> = None;
        for &end in self.ends.iter() {
            let end = end as usize;
            let key = self
                .keys
                .get(start..end)
                .ok_or("schema reach: key range out of bounds")?;
            if previous.is_some_and(|previous| previous >= key) {
                return Err("schema reach: keys out of order".into());
            }
            previous = Some(key);
            start = end;
        }
        if start != self.keys.len() {
            return Err("schema reach: keys do not cover their text".into());
        }
        if self.reaches.len() != len.div_ceil(64) {
            return Err("schema reach: reach bits do not match the documents".into());
        }
        let id = |id: u32| (id as usize) < len;
        if !self
            .edges
            .iter()
            .all(|&(target, referrer)| id(target) && id(referrer))
            || !self.edges.is_sorted()
        {
            return Err("schema reach: invalid edges".into());
        }
        if !self.kinds.iter().all(|(_, document)| id(*document)) || !self.kinds.is_sorted() {
            return Err("schema reach: invalid kinds".into());
        }
        if !self.overrides.iter().all(|&document| id(document)) {
            return Err("schema reach: invalid overrides".into());
        }
        Ok(())
    }

    /// How many documents there are; ids are below this.
    pub(super) fn len(&self) -> usize {
        self.ends.len()
    }

    /// The id of the document stored at `key`.
    pub(super) fn id(&self, key: &str) -> Option<u32> {
        let mut low = 0;
        let mut high = self.ends.len();
        while low < high {
            let middle = (low + high) / 2;
            match self.key(middle as u32).cmp(key) {
                std::cmp::Ordering::Less => low = middle + 1,
                std::cmp::Ordering::Greater => high = middle,
                std::cmp::Ordering::Equal => return Some(middle as u32),
            }
        }
        None
    }

    pub(super) fn key(&self, id: u32) -> &str {
        let id = id as usize;
        let start = id
            .checked_sub(1)
            .map_or(0, |previous| self.ends[previous] as usize);
        &self.keys[start..self.ends[id] as usize]
    }

    /// Whether the document, or one it references, declares a value.
    pub(super) fn reaches(&self, id: u32) -> bool {
        self.reaches[id as usize / 64] & (1 << (id % 64)) != 0
    }
}

#[cfg(any(test, feature = "compile"))]
/// What scanning one share of the documents found.
#[derive(Default)]
struct Scanned {
    declaring: Vec<u32>,
    edges: Vec<(u32, u32)>,
    kinds: Vec<(Box<str>, u32)>,
    overrides: Vec<u32>,
}

#[cfg(any(test, feature = "compile"))]
/// `scan(share, shares)` for every share of `count` documents, on one
/// thread per share where the host has threads. Lexing every document is
/// most of the build, and the warmup threads that asked for it wait meanwhile.
fn in_shares<T: Send>(count: usize, scan: &(impl Fn(usize, usize) -> T + Sync)) -> Vec<T> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        // Below this many documents per share, thread startup outweighs them.
        const MIN_SHARE: usize = 64;
        let shares = std::thread::available_parallelism()
            .map_or(1, |threads| threads.get())
            .min(8)
            .min(count / MIN_SHARE)
            .max(1);
        if shares > 1 {
            return std::thread::scope(|scope| {
                let handles = (1..shares)
                    .map(|share| scope.spawn(move || scan(share, shares)))
                    .collect::<Vec<_>>();
                let mut found = Vec::with_capacity(shares);
                found.push(scan(0, shares));
                found.extend(
                    handles
                        .into_iter()
                        .map(|handle| handle.join().expect("schema scan")),
                );
                found
            });
        }
    }
    let _ = count;
    vec![scan(0, 1)]
}

#[cfg(any(test, feature = "compile"))]
/// The document part of every `$ref` member whose value is a string, read
/// from `source`'s tokens; same-document references are skipped. Strings are
/// decoded into `scratch` only when they hold an escape.
pub(super) fn for_each_document_reference(
    source: &str,
    scratch: &mut String,
    mut visit: impl FnMut(&str),
) {
    // A `$ref` member name holds those bytes unless it is spelled with
    // escapes, which need a backslash.
    static REFERENCE: std::sync::LazyLock<memchr::memmem::Finder<'static>> =
        std::sync::LazyLock::new(|| memchr::memmem::Finder::new(b"$ref"));
    let bytes = source.as_bytes();
    if REFERENCE.find(bytes).is_none() && memchr::memchr(b'\\', bytes).is_none() {
        return;
    }
    // The last string token, then whether it named a `$ref` member.
    let mut string = None;
    let mut reference = false;
    let _ = salp_json::for_each_token(source, |token| {
        match token.kind {
            JsonSourceTokenKind::Comment => return ControlFlow::Continue(()),
            JsonSourceTokenKind::Colon => {
                reference = string
                    .take()
                    .is_some_and(|name| names_reference(source, name, scratch));
                return ControlFlow::Continue(());
            }
            JsonSourceTokenKind::String if reference => {
                let value = decoded(source, token.range.clone(), scratch);
                let document = value
                    .split_once('#')
                    .map_or(value, |(document, _)| document);
                if !document.is_empty() {
                    visit(document);
                }
            }
            _ => {}
        }
        string = (token.kind == JsonSourceTokenKind::String).then_some(token.range);
        reference = false;
        ControlFlow::Continue(())
    });
}

#[cfg(any(test, feature = "compile"))]
/// The string value of every `kind` member, read from `source`'s tokens.
/// A reference's kind is one; others only keep a document from being pruned.
fn for_each_kind(source: &str, scratch: &mut String, mut visit: impl FnMut(&str)) {
    // The last string token, then whether it named a `kind` member.
    let mut string = None;
    let mut kind = false;
    let _ = salp_json::for_each_token(source, |token| {
        match token.kind {
            JsonSourceTokenKind::Comment => return ControlFlow::Continue(()),
            JsonSourceTokenKind::Colon => {
                kind = string
                    .take()
                    .is_some_and(|name| decoded(source, name, scratch) == "kind");
                return ControlFlow::Continue(());
            }
            JsonSourceTokenKind::String if kind => {
                visit(decoded(source, token.range.clone(), scratch));
            }
            _ => {}
        }
        string = (token.kind == JsonSourceTokenKind::String).then_some(token.range);
        kind = false;
        ControlFlow::Continue(())
    });
}

#[cfg(any(test, feature = "compile"))]
/// Whether the string token at `range` is `"$ref"`. Spelled with escapes it
/// is longer than the six bytes of the plain spelling and starts with `$` or
/// an escape, so only such a token is decoded.
fn names_reference(source: &str, range: std::ops::Range<usize>, scratch: &mut String) -> bool {
    let bytes = &source.as_bytes()[range.clone()];
    match bytes.len() {
        6 => bytes == b"\"$ref\"",
        0..6 => false,
        _ => matches!(bytes[1], b'$' | b'\\') && decoded(source, range, scratch) == "$ref",
    }
}

#[cfg(any(test, feature = "compile"))]
/// The text of the string token at `range`, decoded into `scratch` when it
/// holds an escape.
fn decoded<'a>(source: &'a str, range: std::ops::Range<usize>, scratch: &'a mut String) -> &'a str {
    let quoted = &source[range];
    let text = quoted.strip_prefix('"').unwrap_or(quoted);
    let text = text.strip_suffix('"').unwrap_or(text);
    if !text.contains('\\') {
        return text;
    }
    scratch.clear();
    salp_syntax::decode_escaped(text, scratch);
    scratch
}

#[cfg(test)]
mod tests {
    use super::*;

    fn references(source: &str) -> Vec<String> {
        let mut scratch = String::new();
        let mut found = Vec::new();
        for_each_document_reference(source, &mut scratch, |document| {
            found.push(document.to_owned());
        });
        found
    }

    #[test]
    fn references_are_string_values_of_ref_members() {
        // A property named `$ref` and `$ref` inside strings are not references.
        assert_eq!(
            references(
                r#"{"$ref": "a.json#/x", "properties": {"$ref": {"$ref": "b.json"}},
                "enum": ["$ref", "c.json"], "description": "\"$ref\": \"d.json\""}"#
            ),
            ["a.json", "b.json"]
        );
        // Escaped spellings decode, comments may sit between the parts, and
        // same-document references are skipped.
        assert_eq!(
            references("{\"\\u0024ref\" /* c */ : // c\n \"e\\u002ejson\", \"$ref\": \"#/local\"}"),
            ["e.json"]
        );
        assert!(references(r#"{"x": 1}"#).is_empty());
    }

    #[test]
    fn references_resolve_against_the_referring_directory() {
        let resolve =
            |base: &str, document: &str| super::super::schema_reference_key(base, document);
        assert_eq!(
            resolve("bedrock/schema/entity/main.json", "components/a.json"),
            "bedrock/schema/entity/components/a.json"
        );
        assert_eq!(
            resolve("bedrock/schema/entity/v1/main.json", "../general/b.json"),
            "bedrock/schema/entity/general/b.json"
        );
        assert_eq!(
            resolve("bedrock/schema/entity/main.json", "./c.json"),
            "bedrock/schema/entity/c.json"
        );
        assert_eq!(
            resolve("bedrock/schema/entity/main.json", "x//y/./z.json"),
            "bedrock/schema/entity/x/y/z.json"
        );
        assert_eq!(resolve("main.json", "d.json"), "d.json");
        assert_eq!(resolve("a/main.json", "../../e.json"), "e.json");
        assert_eq!(
            resolve(
                "bedrock/schema/entity/main.json",
                "file:///data/bedrock/schema/general/f.json"
            ),
            "bedrock/schema/general/f.json"
        );
        assert_eq!(
            super::super::resolve_schema_reference(
                "bedrock/schema/entity/main.json",
                "g.json#/definitions/x"
            ),
            Some("bedrock/schema/entity/g.json".into())
        );
        assert_eq!(
            super::super::resolve_schema_reference("bedrock/schema/entity/main.json", "#/x"),
            None
        );
    }

    fn reach<'s>(sources: &'s [(&'s str, &'s str)], overrides: &'s [&'s str]) -> SchemaReach {
        SchemaReach::build(
            sources
                .iter()
                .map(|(key, source)| (*key, source.as_bytes())),
            overrides.iter().copied(),
        )
    }

    #[test]
    fn documents_reach_declarations_through_references() {
        let sources = [
            ("a/root.json", r#"{"$ref": "../b/mid.json"}"#),
            (
                "b/mid.json",
                r#"{"properties": {"x": {"$ref": "./leaf.json#/definitions/y"}}}"#,
            ),
            (
                "b/leaf.json",
                r#"{"definitions": {"y": {"x-salp-index": {"key": "k"}}}}"#,
            ),
            ("c/cycle.json", r#"{"$ref": "loop.json"}"#),
            ("c/loop.json", r#"{"$ref": "cycle.json"}"#),
            ("c/missing.json", r#"{"$ref": "nowhere.json"}"#),
            ("d/overridden.json", r#"{"$ref": "../c/cycle.json"}"#),
            ("d/to_override.json", r#"{"$ref": "overridden.json"}"#),
        ];
        let reach = reach(&sources, &["d/overridden.json", "e/only.json"]);
        let reaches = |key| reach.reaches(reach.id(key).unwrap());
        for key in ["a/root.json", "b/mid.json", "b/leaf.json"] {
            assert!(reaches(key), "{key}");
        }
        for key in ["c/cycle.json", "c/loop.json", "c/missing.json"] {
            assert!(!reaches(key), "{key}");
        }
        // An override is assumed to declare, also when only it exists.
        for key in ["d/overridden.json", "d/to_override.json", "e/only.json"] {
            assert!(reaches(key), "{key}");
        }
        assert_eq!(reach.len(), 9);
        assert_eq!(reach.id("nowhere.json"), None);
        assert_eq!(reach.key(reach.id("b/mid.json").unwrap()), "b/mid.json");
    }

    #[test]
    fn long_chains_resolve_across_scan_shares() {
        // Enough documents for several shares: a chain to one declaration,
        // and a chain that never reaches one.
        let sources = (0..600)
            .map(|index| {
                let (key, next) = (format!("chain/{index:03}.json"), index + 2);
                let source = if index >= 598 {
                    if index % 2 == 0 {
                        r#"{"x-salp-index": {"key": "k"}}"#.to_owned()
                    } else {
                        "{}".to_owned()
                    }
                } else {
                    format!(r#"{{"$ref": "{next:03}.json"}}"#)
                };
                (key, source)
            })
            .collect::<Vec<_>>();
        let sources = sources
            .iter()
            .map(|(key, source)| (key.as_str(), source.as_str()))
            .collect::<Vec<_>>();
        let reach = reach(&sources, &[]);
        for (id, (key, _)) in sources.iter().enumerate() {
            assert_eq!(reach.reaches(reach.id(key).unwrap()), id % 2 == 0, "{key}");
        }
    }
}

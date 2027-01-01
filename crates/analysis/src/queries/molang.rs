//! Parses of the Molang expressions embedded in one JSON revision.
use salp_molang::{MolangVersion, Parsed, ParsedEmbeddedMolang};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::sync::Arc;
use xxhash_rust::xxh3::xxh3_64;

type ParseCacheKey = (u64, Option<MolangVersion>);
type ParseCache = HashMap<ParseCacheKey, Arc<Parsed>>;

/// Parses expressions once per `(text, version)`, starting from those of the
/// revision before: a JSON edit reparses only strings whose decoded text or
/// effective [`MolangVersion`] changed.
///
/// Both revisions are scanned in one order, so an unchanged string is nearly
/// always the next one of `previous`, and most scans never build the map.
pub(crate) struct EmbeddedParses<'a> {
    previous: &'a [ParsedEmbeddedMolang],
    next: Cell<usize>,
    /// Keyed by `(hash(text), version_override)`; the parse holds the text and
    /// version itself.
    known: RefCell<Option<ParseCache>>,
}

impl<'a> EmbeddedParses<'a> {
    pub(crate) fn after(previous: &'a [ParsedEmbeddedMolang]) -> Self {
        Self {
            previous,
            next: Cell::new(0),
            known: RefCell::default(),
        }
    }

    pub(crate) fn parse(&self, decoded: &str, version: Option<MolangVersion>) -> Arc<Parsed> {
        let next = self.next.get();
        self.next.set(next + 1);
        if let Some(entry) = self.previous.get(next).filter(|entry| {
            entry.embedded.decoded == decoded
                && entry.parsed.expression.version_override() == version
        }) {
            return Arc::clone(&entry.parsed);
        }
        let mut known = self.known.borrow_mut();
        let known = known.get_or_insert_with(|| {
            self.previous
                .iter()
                .map(|entry| {
                    let text = entry.embedded.decoded.as_bytes();
                    (
                        (xxh3_64(text), entry.parsed.expression.version_override()),
                        Arc::clone(&entry.parsed),
                    )
                })
                .collect()
        });
        let key = (xxh3_64(decoded.as_bytes()), version);
        if let Some(parsed) = known.get(&key).filter(|parsed| {
            parsed.expression.source() == decoded && parsed.expression.version_override() == version
        }) {
            return Arc::clone(parsed);
        }
        let parsed = Arc::new(match version {
            Some(version) => salp_molang::parse_with_version(decoded, version),
            None => salp_molang::parse(decoded),
        });
        known.insert(key, Arc::clone(&parsed));
        parsed
    }
}

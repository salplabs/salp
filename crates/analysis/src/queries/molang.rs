//! Parses of the Molang expressions embedded in one JSON revision.
use salp_molang::{Parsed, ParsedEmbeddedMolang};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::sync::Arc;
use xxhash_rust::xxh3::xxh3_64;

/// Parses expressions once per text, starting from those of the revision
/// before: a JSON edit reparses only the strings whose decoded text changed.
///
/// Both revisions are scanned in one order, so an unchanged string is nearly
/// always the next one of `previous`, and most scans never build the map.
pub(crate) struct EmbeddedParses<'a> {
    previous: &'a [ParsedEmbeddedMolang],
    next: Cell<usize>,
    /// By the hash of the text; the parse holds the text itself.
    known: RefCell<Option<HashMap<u64, Arc<Parsed>>>>,
}

impl<'a> EmbeddedParses<'a> {
    pub(crate) fn after(previous: &'a [ParsedEmbeddedMolang]) -> Self {
        Self {
            previous,
            next: Cell::new(0),
            known: RefCell::default(),
        }
    }

    pub(crate) fn parse(&self, decoded: &str) -> Arc<Parsed> {
        let next = self.next.get();
        self.next.set(next + 1);
        if let Some(entry) = self
            .previous
            .get(next)
            .filter(|entry| entry.embedded.decoded == decoded)
        {
            return Arc::clone(&entry.parsed);
        }
        let mut known = self.known.borrow_mut();
        let known = known.get_or_insert_with(|| {
            self.previous
                .iter()
                .map(|entry| {
                    let text = entry.embedded.decoded.as_bytes();
                    (xxh3_64(text), Arc::clone(&entry.parsed))
                })
                .collect()
        });
        let hash = xxh3_64(decoded.as_bytes());
        if let Some(parsed) = known
            .get(&hash)
            .filter(|parsed| parsed.expression.source() == decoded)
        {
            return Arc::clone(parsed);
        }
        let parsed = Arc::new(salp_molang::parse(decoded));
        known.insert(hash, Arc::clone(&parsed));
        parsed
    }
}

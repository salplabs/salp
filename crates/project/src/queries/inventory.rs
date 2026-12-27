//! Source inventory input.

use salp_source::SourceFile;

/// Authoritative inventory of source files for build (and search) queries.
///
/// Hosts replace this list (and individual [`SourceFile`] fields) when disk or
/// editor overlays change. Effective text prefers overlay-backed `SourceFile`s
/// (`overlay == true`) over disk-only entries at the same path — callers must
/// not insert both; hydrate with the effective content once.
#[salsa::input(debug)]
pub struct SourceInventory {
    #[returns(ref)]
    pub files: Vec<SourceFile>,
}

/// Hydrate a [`SourceInventory`] from `(path, content, overlay)` triples.
#[cfg(test)]
pub(super) fn hydrate_source_inventory(
    db: &mut crate::queries::SalpDatabase,
    files: impl IntoIterator<Item = (String, String, bool)>,
) -> SourceInventory {
    let source_files: Vec<SourceFile> = files
        .into_iter()
        .map(|(path, content, overlay)| SourceFile::new(db, path, content.into(), overlay))
        .collect();
    SourceInventory::new(db, source_files)
}

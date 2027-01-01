//! What the index reads of one file: its text, its document and its rows.
//!
//! While someone types, a file is often broken for a moment. Names then stay
//! those of its last valid version, so nothing else starts to look wrong.
//! Whatever tells names must therefore read files through this module.

use crate::index_facts::{indexes_json, indexing_catalog, is_lang_path};
use crate::index_queries::{
    json_parse, json_read, lang_analysis, last_valid_json, mcfunction_read,
    shared_embedded_commands, EmbeddedCommands, IndexDatabase, SourceFile,
};
use crate::pack_spider::SharedLightningEntry;
use crate::project_index::{edited_lightning_entry, lightning_entry_for_file};
use crate::reads::{note, TEXTS};
use crate::PackRoots;
use salp_json::JsonDocument;
use salp_revision::Revision;
use std::cell::OnceCell;
use std::collections::BTreeSet;
use std::sync::Arc;

/// The text names are read from: the last valid version of a file that typing
/// broke, else what the file holds.
pub(crate) fn text(db: &IndexDatabase, file: SourceFile) -> &Revision {
    note(TEXTS);
    last_valid_json(db, file).map_or(file.revision(db), |valid| valid.revision())
}

/// The document of [`text`].
pub(crate) fn json(db: &IndexDatabase, file: SourceFile) -> &Arc<JsonDocument> {
    note(TEXTS);
    last_valid_json(db, file).unwrap_or_else(|| json_parse(db, file).document())
}

/// [`json`] for one read. Extraction visits every file once, so the parses of
/// those nothing else reads go with it.
fn read_json(db: &IndexDatabase, file: SourceFile) -> Arc<JsonDocument> {
    last_valid_json(db, file).map_or_else(|| json_read(db, file), Arc::clone)
}

#[cfg(test)]
thread_local! {
    /// Edits on this thread that kept all rows, replaced some, and read the
    /// file in full.
    pub(crate) static EDITS: std::cell::RefCell<[usize; 3]> = const { std::cell::RefCell::new([0; 3]) };
}

/// The rows of `file`, without textures its catalogs name.
pub(crate) fn extract(
    db: &IndexDatabase,
    file: SourceFile,
    roots: &PackRoots,
    paths: &BTreeSet<String>,
) -> Option<SharedLightningEntry> {
    extract_edit(db, file, roots, paths, None, &OnceCell::new())
}

/// [`extract`], starting from the rows of the document before an edit. Those
/// are returned themselves when none changed. `document` gets the one read.
pub(crate) fn extract_edit(
    db: &IndexDatabase,
    file: SourceFile,
    roots: &PackRoots,
    paths: &BTreeSet<String>,
    held: Option<(&SharedLightningEntry, &JsonDocument)>,
    document: &OnceCell<Arc<JsonDocument>>,
) -> Option<SharedLightningEntry> {
    let path = file.path(db).as_str();
    let text = text(db, file);
    let bytes = file.bytes(db).as_deref();
    if text.is_empty() && bytes.is_none() {
        return None;
    }
    let json = || document.get_or_init(|| read_json(db, file));
    let kind = kind_with(path, roots, json)?;
    let parsed = indexes_json(path, text)
        .then(json)
        .filter(|doc| doc.is_tolerant());
    // Only files whose rules read commands look them up.
    let embedded = OnceCell::<Option<Arc<EmbeddedCommands>>>::new();
    let commands = |node: Option<salp_json::NodeId>, source: &str| {
        let Some(node) = node else {
            return mcfunction_read(db, file);
        };
        let shared = embedded
            .get_or_init(|| shared_embedded_commands(db, file, kind))
            .as_ref()
            .and_then(|commands| commands.at_node(node));
        shared.cloned().unwrap_or_else(|| {
            Arc::new(salp_language_analysis::CommandDocument::new(
                salp_language_analysis::embedded_command_source(source).0,
            ))
        })
    };
    if let (Some((held, old)), None) = (held, bytes) {
        let edited = (indexes_json(path, text) && held.file_type == kind).then(|| {
            let catalog = indexing_catalog()?;
            edited_lightning_entry(path, held, old, json(), catalog, roots, paths, &commands).ok()
        });
        #[cfg(test)]
        EDITS.with_borrow_mut(|edits| {
            edits[match edited.as_ref().and_then(Option::as_ref) {
                Some(None) => 0,
                Some(Some(_)) => 1,
                None => 2,
            }] += 1;
        });
        match edited.flatten() {
            Some(Some(entry)) => return Some(SharedLightningEntry::new(entry)),
            Some(None) => return Some(held.clone()),
            None => {}
        }
    }
    lightning_entry_for_file(
        path,
        text,
        indexing_catalog()?,
        kind,
        roots,
        paths,
        parsed.and_then(|doc| doc.root()),
        is_lang_path(path).then(|| lang_analysis(db, file).as_ref()),
        &commands,
        bytes,
    )
    .map(SharedLightningEntry::new)
}

/// The definition of the file at `path`, whose content is read only when its
/// path leaves a choice.
pub(crate) fn kind_with<'d>(
    path: &str,
    roots: &PackRoots,
    json: impl FnOnce() -> &'d Arc<JsonDocument>,
) -> Option<&'static str> {
    let catalog = indexing_catalog()?;
    catalog.classify_with_content(catalog.classify_pack_path(path, roots), || {
        Some(json().as_ref())
    })
}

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
use crate::lightning_cache::load_compiled_lightning_instructions_or_report;
use crate::pack_spider::SharedLightningEntry;
use crate::{BedrockCatalog, LightningFileEntry, PackRoots};
use salp_json::JsonDocument;
use salp_revision::Revision;
use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// The text names are read from: the last valid version of a file that typing
/// broke, else what the file holds.
pub(crate) fn text(db: &IndexDatabase, file: SourceFile) -> &Revision {
    last_valid_json(db, file).map_or(file.revision(db), |valid| valid.revision())
}

/// The document of [`text`].
pub(crate) fn json(db: &IndexDatabase, file: SourceFile) -> &Arc<JsonDocument> {
    last_valid_json(db, file).unwrap_or_else(|| json_parse(db, file).document())
}

/// [`json`] for one read. The parses of files that nothing else reads go with
/// it.
pub(crate) fn read_json(db: &IndexDatabase, file: SourceFile) -> Arc<JsonDocument> {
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
    let input = FileInput {
        path,
        catalog: indexing_catalog()?,
        kind,
        roots,
        known_files: paths,
        commands: &commands,
    };
    let previous = held.filter(|_| bytes.is_none());
    let edit = previous.and_then(|(entry, old)| {
        let new = parsed?;
        (entry.file_type == kind).then_some((entry.value(), old, new.as_ref()))
    });
    let entry = input.read(
        text,
        parsed.and_then(|doc| doc.root()),
        (parsed.is_none() && is_lang_path(path)).then(|| lang_analysis(db, file).as_ref()),
        bytes,
        edit,
    );
    #[cfg(test)]
    if previous.is_some() && edit.is_none() {
        EDITS.with_borrow_mut(|edits| edits[2] += 1);
    }
    entry
        .map(SharedLightningEntry::new)
        .or_else(|| previous.map(|(entry, _)| entry.clone()))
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

pub(crate) fn compiled_lightning(
    catalog: &BedrockCatalog,
    file_type: &str,
) -> Option<Arc<crate::lightning_cache::CompiledLightningInstructions>> {
    match catalog.lightning_cache_file(file_type) {
        Some(name) => load_compiled_lightning_instructions_or_report(name),
        None => load_compiled_lightning_instructions_or_report(&format!("{file_type}.json")),
    }
}

pub(crate) struct FileInput<'a> {
    pub path: &'a str,
    pub catalog: &'a BedrockCatalog,
    pub kind: &'static str,
    pub roots: &'a PackRoots,
    pub known_files: &'a BTreeSet<String>,
    pub commands:
        &'a dyn Fn(Option<salp_json::NodeId>, &str) -> Arc<salp_language_analysis::CommandDocument>,
}

impl FileInput<'_> {
    /// Read a nonempty file. An unchanged edit keeps its previous entry.
    pub(crate) fn read(
        &self,
        source: &Revision,
        parsed: Option<salp_json::JsonNode<'_>>,
        lang: Option<&crate::LangDocument>,
        bytes: Option<&[u8]>,
        edit: Option<(&LightningFileEntry, &JsonDocument, &JsonDocument)>,
    ) -> Option<LightningFileEntry> {
        let instructions = compiled_lightning(self.catalog, self.kind);
        let embedded = instructions
            .as_ref()
            .and_then(|_| parsed.and_then(|_| self.catalog.embedded_languages(self.kind).ok()));
        let rules = instructions
            .as_deref()
            .map(|instructions| crate::lightning_cache::Rules {
                instructions,
                embedded: embedded.as_ref(),
                file_path: self.path,
                commands: self.commands,
                roots: self.roots,
                known_files: self.known_files,
            });
        if let Some((held, old, new)) = edit {
            let edited = rules
                .as_ref()
                .ok_or(())
                .and_then(|rules| edited_lightning_entry(rules, held, old, new, self.catalog));
            #[cfg(test)]
            EDITS.with_borrow_mut(|edits| {
                edits[match edited {
                    Ok(None) => 0,
                    Ok(Some(_)) => 1,
                    Err(()) => 2,
                }] += 1;
            });
            if let Ok(entry) = edited {
                return entry;
            }
        }
        let mut entry = crate::lightning_entry::EntryBuilder::default();
        entry.with_source(source);
        let mut schemas = BTreeMap::new();
        if let Some(rules) = rules {
            schemas = rules.extract(parsed, lang, source, bytes, &mut entry);
        }
        if let Some(value) = parsed {
            entry.extend_distinct(&self.catalog.schema_index_values(self.kind, value));
            let transformed = match self.kind {
                "ui" => salp_bedrock_catalog::is_transformed_ui(source),
                _ => salp_bedrock_catalog::is_transformed_revision(source),
            };
            if transformed {
                entry.mark(salp_bedrock_catalog::TRANSFORMED_KEY);
            }
        }
        Some(entry.finish(self.kind, schemas))
    }
}

/// How many values an edit may change before the whole file is read.
const MOST_PLACES: usize = 16;

/// The rows of a JSON file after an edit of `old` made it `new`; see
/// [`Rules::change`](crate::lightning_cache::Rules::change). `held` are those
/// of `old`.
fn edited_lightning_entry(
    rules: &crate::lightning_cache::Rules<'_>,
    held: &LightningFileEntry,
    old: &JsonDocument,
    new: &JsonDocument,
    catalog: &BedrockCatalog,
) -> Result<Option<LightningFileEntry>, ()> {
    if !old.is_tolerant() || !new.is_tolerant() {
        return Err(());
    }
    let change = salp_json::DocumentChange::between(old, new);
    let values = change.values(MOST_PLACES).ok_or(())?;
    let kind = &*held.file_type;
    let transformed = match kind {
        "ui" => salp_bedrock_catalog::is_transformed_ui(new.source()),
        _ => salp_bedrock_catalog::is_transformed_revision(new.revision()),
    };
    let marked = held.data(salp_bedrock_catalog::TRANSFORMED_KEY).is_some();
    if transformed != marked {
        return Err(());
    }
    let edited = rules.change(held, &change, &values)?;
    // They come after the rows of rules, unless those have them already.
    let (before, declared) = catalog.edited_schema_index_values(kind, &values);
    if declared != before || edited.is_some() {
        let entry = edited.as_ref().unwrap_or(held);
        // One that is gone may have had a row of its own.
        if !declared.iter().all(|row| entry.has_row(row))
            || before
                .iter()
                .any(|row| !declared.contains(row) && entry.has_row(row))
        {
            return Err(());
        }
    }
    Ok(edited)
}

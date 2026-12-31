//! The edits that keep files named by path once they are renamed or moved:
//! JSON values, command arguments, script calls and script imports.

use std::collections::{BTreeMap, HashMap};
use std::ops::Range;

use lsp_types::{RenameFilesParams, TextEdit, Uri, WorkspaceEdit};
use salp_language_analysis::{embedded_command_source, CommandDocument};

use salp_json::source::encoded_length;

use super::navigation::typed_value_range;
use crate::analysis::Analysis;
use crate::documents::byte_range_with_index;

mod computed;

/// The files about to move, by their path now.
type Moves = BTreeMap<String, String>;

/// Replacements in one file, by where they start.
type Edits = BTreeMap<usize, (Range<usize>, String)>;

impl Analysis {
    /// Point everything that names a file by path at the path it is about to
    /// move to, for files and for whole folders. Asked before the move, while
    /// the index still resolves the old paths; edits to a file that moves
    /// itself name it by its old path.
    pub fn will_rename_files(&self, params: RenameFilesParams) -> Option<WorkspaceEdit> {
        let moves = self.file_moves(&params);
        if moves.is_empty() {
            return None;
        }
        let occurrences = self.project_index()?.path_occurrences(|file, row| {
            // A script that moves names other scripts from its own folder.
            moves.contains_key(row.value)
                || row.cache_key == "scriptImportPath" && moves.contains_key(file)
        });
        let mut by_file = BTreeMap::<String, Vec<salp_bedrock::PathOccurrence>>::new();
        for occurrence in occurrences {
            by_file
                .entry(occurrence.file.clone())
                .or_default()
                .push(occurrence);
        }
        // lsp_types::WorkspaceEdit::changes keys are Uri (interior mutability).
        #[allow(clippy::mutable_key_type)]
        let mut changes = HashMap::<Uri, Vec<TextEdit>>::new();
        let mut by_file = by_file
            .into_iter()
            .map(|(file, occurrences)| {
                let edits = self.moved_path_edits(&file, &occurrences, &moves);
                (file, edits)
            })
            .collect::<BTreeMap<_, _>>();
        self.computed_name_edits(&params, &moves, &mut by_file);
        for (file, edits) in by_file {
            let Some(edits) = self.text_edits_in(&file, edits) else {
                continue;
            };
            let uri = self
                .project_file_uri(&file)
                .and_then(|uri| uri.parse::<Uri>().ok());
            if let Some(uri) = uri {
                changes.insert(uri, edits);
            }
        }
        (!changes.is_empty()).then(|| WorkspaceEdit {
            changes: Some(changes),
            ..Default::default()
        })
    }

    /// Every project file the renames move; a folder moves all files in it.
    fn file_moves(&self, params: &RenameFilesParams) -> Moves {
        let mut moves = Moves::new();
        let Some(project) = &self.project else {
            return moves;
        };
        for file in &params.files {
            let (Some(old), Some(new)) = (
                self.relative_path(&file.old_uri),
                self.relative_path(&file.new_uri),
            ) else {
                continue;
            };
            if project.file(&old).is_some() {
                moves.insert(old, new);
                continue;
            }
            for path in self.project_files_under(&old) {
                let moved = format!("{new}{}", &path[old.len()..]);
                moves.insert(path, moved);
            }
        }
        moves
    }

    fn moved_path_edits(
        &self,
        file: &str,
        occurrences: &[salp_bedrock::PathOccurrence],
        moves: &Moves,
    ) -> Edits {
        let json = self.indexed_json(file);
        let Some(source) = json
            .as_ref()
            .map(|json| json.source.clone())
            .or_else(|| self.project_source(file))
        else {
            return Edits::new();
        };
        let moved_file = moves.get(file).map_or(file, String::as_str);
        let is_function = file.to_ascii_lowercase().ends_with(".mcfunction");
        let mut edits = Edits::new();
        for occurrence in occurrences {
            let old = occurrence.path.as_str();
            let new = moves.get(old).map_or(old, String::as_str);
            let found: Vec<(Range<usize>, String)> = if let Some(json) = &json {
                json_edits(&json.document, &occurrence.pointer, old, new)
                    .into_iter()
                    .filter_map(|(range, renamed)| Some((json.place(range)?, renamed)))
                    .collect()
            } else if let Some(range) = occurrence.range.clone() {
                let Some(written) = source.get(range.clone()) else {
                    continue;
                };
                let renamed = if is_function {
                    renamed_argument(written, old, new)
                } else {
                    let renamed = if written.starts_with("./") || written.starts_with("../") {
                        renamed_import(written, file, moved_file, old, new)
                    } else if is_whole_literal(&source, &range) {
                        renamed_path_value(written, old, new)
                    } else {
                        renamed_argument(written, old, new)
                    };
                    // Quotes the name did not have before may be the ones
                    // around it.
                    renamed.map(|renamed| {
                        let renamed = renamed.replace('\'', "\\'");
                        if written.starts_with('"') {
                            renamed
                        } else {
                            renamed.replace('"', "\\\"")
                        }
                    })
                };
                renamed
                    .map(|renamed| (range, renamed))
                    .into_iter()
                    .collect()
            } else {
                salp_bedrock::script_command_literals(file, &source)
                    .into_iter()
                    .filter_map(|literal| {
                        let raw = source.get(literal.range.clone())?;
                        Some(command_edits(
                            raw,
                            &literal.value,
                            literal.range.start,
                            old,
                            new,
                        ))
                    })
                    .flatten()
                    .collect()
            };
            for (range, renamed) in found {
                if source.get(range.clone()) != Some(renamed.as_str()) {
                    edits.insert(range.start, (range, renamed));
                }
            }
        }
        edits
    }

    /// Adds the edits to names scripts put together, which the index does not
    /// hold.
    fn computed_name_edits(
        &self,
        params: &RenameFilesParams,
        moves: &Moves,
        by_file: &mut BTreeMap<String, Edits>,
    ) {
        let Some(project) = &self.project else {
            return;
        };
        // Every script is read for this, so only when one could name a file.
        if !moves.keys().any(|path| computed::can_be_computed(path)) {
            return;
        }
        let renames = computed::ComputedRenames {
            moves,
            folders: params
                .files
                .iter()
                .filter_map(|file| {
                    let old = self.relative_path(&file.old_uri)?;
                    let new = self.relative_path(&file.new_uri)?;
                    (!moves.contains_key(&old)).then_some((old, new))
                })
                .collect(),
            staying: project
                .files()
                .map(|(path, _)| path)
                .filter(|path| !moves.contains_key(*path))
                .collect(),
        };
        for (file, _) in project.files() {
            if !salp_bedrock::is_runtime_script(file) {
                continue;
            }
            if let Some(source) = self.project_source(file) {
                let mut edits = Edits::new();
                computed::computed_edits(file, &source, &renames, &mut edits);
                if !edits.is_empty() {
                    by_file.entry(file.to_owned()).or_default().extend(edits);
                }
            }
        }
    }

    fn text_edits_in(&self, file: &str, edits: Edits) -> Option<Vec<TextEdit>> {
        if edits.is_empty() {
            return None;
        }
        let source = self.project_source(file)?;
        let lines = salp_text::LineIndex::new(&source);
        Some(
            edits
                .into_values()
                .map(|(range, text)| {
                    TextEdit::new(byte_range_with_index(&source, range, &lines), text)
                })
                .collect(),
        )
    }
}

/// The value at `pointer` is the path, or a command with the path in it.
fn json_edits(
    document: &salp_json::JsonDocument,
    pointer: &str,
    old: &str,
    new: &str,
) -> Vec<(Range<usize>, String)> {
    let Some(node) = document.root().and_then(|root| root.pointer(pointer)) else {
        return Vec::new();
    };
    let Some(written) = node.as_str() else {
        return Vec::new();
    };
    if let Some(renamed) = renamed_path_value(written, old, new) {
        return typed_value_range(document, pointer, written)
            .map(|range| (range, escaped(&renamed)))
            .into_iter()
            .collect();
    }
    let span = node.span();
    let start = span.start as usize + 1;
    document
        .source()
        .get(start..(span.end as usize).saturating_sub(1))
        .map(|raw| command_edits(raw, written, start, old, new))
        .unwrap_or_default()
}

/// Edits to the command `written`, spelled `raw` in a string literal whose
/// contents start at `at`.
fn command_edits(
    raw: &str,
    written: &str,
    at: usize,
    old: &str,
    new: &str,
) -> Vec<(Range<usize>, String)> {
    let (command, offset, _) = embedded_command_source(written);
    CommandDocument::new(command)
        .arguments()
        .iter()
        .filter(|argument| {
            command_file(argument.role).is_some_and(|(_, extension)| old.ends_with(extension))
        })
        .filter_map(|argument| {
            let renamed = renamed_argument(&command[argument.range.clone()], old, new)?;
            let start = encoded_length(raw, &written[..offset + argument.range.start])?;
            let end = encoded_length(raw, &written[..offset + argument.range.end])?;
            Some((at + start..at + end, escaped(&renamed)))
        })
        .collect()
}

/// The pack folder and the extension of the files a command argument names.
fn command_file(role: &str) -> Option<(&'static str, &'static str)> {
    match role {
        "functionReference" => Some(("functions/", ".mcfunction")),
        "lootTableReference" => Some(("loot_tables/", ".json")),
        "structureReference" => Some(("structures/", ".mcstructure")),
        _ => None,
    }
}

/// `text` as the contents of a string literal.
fn escaped(text: &str) -> String {
    let literal = serde_json::Value::from(text).to_string();
    literal[1..literal.len() - 1].to_owned()
}

/// Whether `range` is all a string literal in a script holds, rather than a
/// part of a command.
fn is_whole_literal(source: &str, range: &Range<usize>) -> bool {
    let before = source[..range.start].bytes().next_back();
    before.is_some_and(|quote| b"'\"`".contains(&quote))
        && source[range.end..].bytes().next() == before
}

/// The command argument `written` once the file it names has moved. A name
/// keeps its quotes, and gets them when it needs them.
fn renamed_argument(written: &str, old: &str, new: &str) -> Option<String> {
    let decoded = written
        .starts_with('"')
        .then(|| salp_json::decode_string_literal(written))
        .flatten();
    let renamed = renamed_path_value(decoded.as_deref().unwrap_or(written), old, new)?;
    Some(if decoded.is_some() || requires_quotes(&renamed) {
        format!("\"{}\"", escaped(&renamed))
    } else {
        renamed
    })
}

fn requires_quotes(name: &str) -> bool {
    name.bytes()
        .any(|byte| !byte.is_ascii_alphanumeric() && !b"_-./:".contains(&byte))
}

/// The import `spec` of the script `file` once it is at `moved_file` and the
/// script it names is at `new`; `None` when it still leads there.
fn renamed_import(
    spec: &str,
    file: &str,
    moved_file: &str,
    old: &str,
    new: &str,
) -> Option<String> {
    let renamed = |from: &str, to: &str| salp_bedrock::renamed_script_import(spec, from, old, to);
    let next = renamed(moved_file, new)?;
    (renamed(file, old)? != next).then_some(next)
}

/// What `written`, a value naming the file `old`, must say to name `new`. The
/// value ends the path, with or without its extension, and starts at a folder
/// (the pack, or the naming file's own); a file moved out of that folder
/// cannot be named the same way.
fn renamed_path_value(written: &str, old: &str, new: &str) -> Option<String> {
    let bare = written.trim_start_matches('/');
    if bare.is_empty() {
        return None;
    }
    let slash = &written[..written.len() - bare.len()];
    // `demo:house` is the structure `structures/demo/house`, and a structure
    // outside any folder is in `mystructure`. Functions allow the colon too.
    let structure = old.ends_with(".mcstructure");
    let name = if structure {
        bare.strip_prefix("mystructure:").unwrap_or(bare)
    } else {
        bare
    };
    let named_by_colon = bare.contains(':');
    if named_by_colon && !structure && !old.ends_with(".mcfunction") {
        return None;
    }
    let name = name.replace(':', "/");
    let (start, _) = old
        .rmatch_indices(name.as_str())
        .find(|(start, _)| *start == 0 || old.as_bytes()[start - 1] == b'/')?;
    let extension = &old[start + name.len()..];
    let renamed = new.strip_prefix(&old[..start])?;
    let renamed = if extension.is_empty() {
        renamed
    } else if !extension.starts_with('.') || extension.contains('/') {
        return None;
    } else {
        renamed.strip_suffix(extension).or_else(|| {
            let (stem, extension) = renamed.rsplit_once('.')?;
            (!extension.contains('/')).then_some(stem)
        })?
    };
    let by_colon = named_by_colon || structure && !name.contains('/');
    Some(match renamed.split_once('/') {
        Some((namespace, rest)) if by_colon => format!("{slash}{namespace}:{rest}"),
        None if named_by_colon && structure => format!("{slash}mystructure:{renamed}"),
        _ => format!("{slash}{renamed}"),
    })
}

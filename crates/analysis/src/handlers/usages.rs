//! Who uses a file and what it uses, with the source ranges that make each
//! reference, and the function call hierarchy built on the same edges.

use lsp_types::{
    CallHierarchyIncomingCall, CallHierarchyIncomingCallsParams, CallHierarchyItem,
    CallHierarchyOutgoingCall, CallHierarchyOutgoingCallsParams, CallHierarchyPrepareParams,
    Position, Range, SymbolKind, Uri,
};

use crate::analysis::Analysis;
use crate::documents::byte_range_with_index;
use crate::features::Symbol;

/// What the usage view states about coverage. Every reference here is a
/// value the project index resolved; what builds names at runtime is not.
pub const FILE_REFERENCE_COVERAGE: &str = "Static references from JSON, commands and literal script calls. Molang, names scripts build at runtime and other add-ons are not followed.";

/// [`salp_bedrock::FileReferences`] with each site as a range in its file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileReferenceReport {
    pub path: String,
    pub kind: String,
    pub incoming: Vec<FileReferenceLink>,
    pub outgoing: Vec<FileReferenceLink>,
    /// False when the project has sources that can name files at runtime,
    /// so a file with no incoming reference may still be used.
    pub complete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileReferenceLink {
    pub path: String,
    pub kind: String,
    /// Whether the index holds the file; otherwise it is an asset or a path
    /// outside the project.
    pub indexed: bool,
    /// Whether the project holds a file at `path`.
    pub exists: bool,
    pub sites: Vec<FileReferenceSite>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileReferenceSite {
    /// The value's range in the referencing file, when it can be located.
    pub range: Option<Range>,
    pub value: String,
}

/// One file's text and line index, read once for all of its sites.
struct SiteFile {
    path: String,
    source: Option<std::sync::Arc<str>>,
    json: Option<salp_bedrock::index_queries::ParsedDocument>,
    lines: Option<salp_text::LineIndex>,
}

/// Why an unused file is reported, for Explorer and lint messages.
pub fn unused_file_reason(scripts: bool) -> &'static str {
    if scripts {
        "No file in the project references it. Scripts may still load it at runtime."
    } else {
        "No file in the project references it."
    }
}

impl Analysis {
    /// Project files nothing is known to use, and whether the project has
    /// scripts that may still load them at runtime. A file's
    /// `salp-ignore-file std/asset/unreferenced` comment leaves it out.
    pub fn unused_files(&self) -> (Vec<salp_bedrock::UnusedFile>, bool) {
        let Some(project) = self.project.as_ref() else {
            return (Vec::new(), false);
        };
        let mut files = salp_bedrock::index_queries::pack_unused_files(&self.db, project.input)
            .files
            .clone();
        files.retain(|unused| {
            let source = project
                .file(&unused.path)
                .map(|file| file.content(&self.db));
            !source
                .and_then(|source| salp_language_analysis::ignores(&unused.path, source, None))
                .is_some_and(|mut ignores| ignores.silence("std/asset/unreferenced", None))
        });
        let scripts = *salp_bedrock::index_queries::project_has_scripts(&self.db, project.input);
        (files, scripts)
    }

    /// `path`'s incoming and outgoing references, unsaved buffers included.
    pub fn file_references(&self, path: &str) -> Option<FileReferenceReport> {
        let project = self.project.as_ref()?;
        let references = salp_bedrock::index_queries::pack_file_references(
            &self.db,
            project.input,
            path.to_owned(),
        )
        .references
        .clone();
        let mut file: Option<SiteFile> = None;
        let mut link = |link: salp_bedrock::ReferenceLink, sites_in: &str| {
            let sites = link
                .sites
                .into_iter()
                .map(|site| FileReferenceSite {
                    range: self.site_range(&mut file, sites_in, &site),
                    value: site.value,
                })
                .collect();
            FileReferenceLink {
                exists: project.file(&link.path).is_some(),
                path: link.path,
                kind: link.kind,
                indexed: link.indexed,
                sites,
            }
        };
        let incoming = references
            .incoming
            .into_iter()
            .map(|other| {
                let sites_in = other.path.clone();
                link(other, &sites_in)
            })
            .collect();
        let outgoing = references
            .outgoing
            .into_iter()
            .map(|other| link(other, path))
            .collect();
        Some(FileReferenceReport {
            path: references.path,
            kind: references.kind,
            incoming,
            outgoing,
            complete: !salp_bedrock::index_queries::project_has_scripts(&self.db, project.input),
        })
    }

    /// Where `site` is in `path`: its kept source bytes, or the JSON value
    /// at its pointer.
    fn site_range(
        &self,
        file: &mut Option<SiteFile>,
        path: &str,
        site: &salp_bedrock::ReferenceSite,
    ) -> Option<Range> {
        if file.as_ref().is_none_or(|file| file.path != path) {
            let json = self.project_json(path);
            let source = json
                .as_ref()
                .map(|json| std::sync::Arc::clone(json.source()))
                .or_else(|| self.project_source(path));
            *file = Some(SiteFile {
                path: path.to_owned(),
                lines: source.as_deref().map(salp_text::LineIndex::new),
                source,
                json,
            });
        }
        let file = file.as_ref()?;
        let source = file.source.as_deref()?;
        let lines = file.lines.as_ref()?;
        let bytes = match &site.range {
            Some(range) => range.clone(),
            None => {
                let document = &file.json.as_ref()?.document;
                super::navigation::typed_value_range(document, &site.pointer, &site.value)
                    .or_else(|| document.pointer_range(&site.pointer))?
            }
        };
        source
            .get(bytes.clone())
            .map(|_| byte_range_with_index(source, bytes, lines))
    }

    /// The function at the cursor: a `function` command's target, or the
    /// `.mcfunction` file itself.
    pub fn prepare_call_hierarchy(
        &self,
        params: CallHierarchyPrepareParams,
    ) -> Option<Vec<CallHierarchyItem>> {
        let position = params.text_document_position_params;
        let uri = position.text_document.uri.as_str();
        let (document, offset) = self.document_and_offset(uri, position.position)?;
        let path = match self.symbol_at(document, offset) {
            Some(Symbol::Function { name, .. }) => {
                let wanted = salp_mcfunction::normalize_function_name(&name);
                let index = self.function_workspace_index_for(uri)?;
                index.definition(&wanted)?.path.clone()
            }
            _ => {
                let path = self.relative_path(uri)?;
                is_function(&path).then_some(path)?
            }
        };
        Some(vec![self.call_hierarchy_item(&path)?])
    }

    /// Files that call `item`: functions, `tick.json`, and commands in
    /// entities, animations and animation controllers.
    pub fn incoming_calls(
        &self,
        params: CallHierarchyIncomingCallsParams,
    ) -> Option<Vec<CallHierarchyIncomingCall>> {
        let path = self.relative_path(params.item.uri.as_str())?;
        let report = self.file_references(&path)?;
        Some(
            report
                .incoming
                .into_iter()
                .filter_map(|link| {
                    Some(CallHierarchyIncomingCall {
                        from_ranges: site_ranges(&link.sites),
                        from: self.call_hierarchy_item(&link.path)?,
                    })
                })
                .collect(),
        )
    }

    /// Functions `item` calls.
    pub fn outgoing_calls(
        &self,
        params: CallHierarchyOutgoingCallsParams,
    ) -> Option<Vec<CallHierarchyOutgoingCall>> {
        let path = self.relative_path(params.item.uri.as_str())?;
        let report = self.file_references(&path)?;
        Some(
            report
                .outgoing
                .into_iter()
                .filter(|link| is_function(&link.path))
                .filter_map(|link| {
                    Some(CallHierarchyOutgoingCall {
                        from_ranges: site_ranges(&link.sites),
                        to: self.call_hierarchy_item(&link.path)?,
                    })
                })
                .collect(),
        )
    }

    /// A project file as a call hierarchy item: a function by its name, any
    /// other caller by its file name.
    fn call_hierarchy_item(&self, path: &str) -> Option<CallHierarchyItem> {
        let uri = self.project_file_uri(path)?.parse::<Uri>().ok()?;
        // The item spans its first line: an item's range only needs to hold
        // its selection, so the rest of the file is never indexed.
        let source = self.project_source(path)?;
        let first_line = &source[..source.find('\n').unwrap_or(source.len())];
        let first_line = first_line.strip_suffix('\r').unwrap_or(first_line);
        let range = byte_range_with_index(
            first_line,
            0..first_line.len(),
            &salp_text::LineIndex::new(first_line),
        );
        let selection = range;
        let file_name = path.rsplit('/').next().unwrap_or(path).to_owned();
        let (name, kind) = match is_function(path)
            .then(|| salp_mcfunction::function_name_from_path(path))
            .flatten()
        {
            Some(name) => (name, SymbolKind::FUNCTION),
            None => (file_name, SymbolKind::FILE),
        };
        Some(CallHierarchyItem {
            name,
            kind,
            tags: None,
            detail: Some(path.to_owned()),
            uri,
            range,
            selection_range: selection,
            data: None,
        })
    }
}

fn site_ranges(sites: &[FileReferenceSite]) -> Vec<Range> {
    let ranges: Vec<Range> = sites.iter().filter_map(|site| site.range).collect();
    if ranges.is_empty() {
        // A caller without a located value still needs one range.
        vec![Range::new(Position::new(0, 0), Position::new(0, 0))]
    } else {
        ranges
    }
}

fn is_function(path: &str) -> bool {
    const SUFFIX: &str = ".mcfunction";
    path.len() >= SUFFIX.len()
        && path.as_bytes()[path.len() - SUFFIX.len()..].eq_ignore_ascii_case(SUFFIX.as_bytes())
}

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

#[derive(serde::Deserialize)]
pub struct LensRequest {
    pub uri: String,
    pub rows: Vec<u32>,
}

#[salsa::tracked(lru = 1024)]
fn lens_count(
    db: &dyn crate::queries::Db,
    workspace: crate::queries::ProjectWorkspaceInput,
    path: String,
    row: u32,
) -> Option<u32> {
    crate::queries::project_index(db, workspace)
        .index
        .lens_count(&path, row)
}

impl Analysis {
    pub fn lens_places(&self, uri: &str) -> Vec<lsp_types::CodeLens> {
        let mut places = Vec::new();
        let Some(doc) = self.document(uri) else {
            return places;
        };
        let Some(path) = self.relative_path(uri) else {
            return places;
        };
        if is_function(&path) {
            places.push(lsp_types::CodeLens {
                range: Range::default(),
                command: None,
                data: Some(0.into()),
            });
            return places;
        }
        let snapshot = doc.effective_snapshot();
        let Some(json) = snapshot.json_document() else {
            return places;
        };
        let Some(index) = self.project_index_handle(uri) else {
            return places;
        };
        index.lens_places(&path, |row, pointer, value| {
            if let Some(span) = super::navigation::typed_value_range(json, pointer, value) {
                let range = byte_range_with_index(&doc.text, span, &snapshot.line_index);
                places.push(lsp_types::CodeLens {
                    range,
                    command: None,
                    data: Some(row.into()),
                })
            }
        });
        places.sort_unstable_by_key(|l| l.range.start);
        places.dedup_by_key(|l| l.range.start.line);
        places
    }

    pub fn lens_references(&self, request: LensRequest) -> Vec<lsp_types::Location> {
        let uri = &request.uri;
        if let Some(name) = self.mcfunction_name_for_uri(uri) {
            return self.mcfunction_reference_locations(uri, &name);
        }
        let symbol = self
            .project_index_handle(uri)
            .and_then(|i| i.lens_symbol(&self.relative_path(uri)?, *request.rows.first()?));
        symbol.map_or_else(Vec::new, |s| {
            self.typed_locations(uri, &s, false, false, false)
                .unwrap_or_default()
        })
    }

    pub fn lens_counts(&self, request: &LensRequest) -> Vec<Option<u32>> {
        let uri = &request.uri;
        let Some(workspace) = self.project_input(uri) else {
            return vec![];
        };
        let Some(path) = self.relative_path(uri) else {
            return vec![];
        };
        if let Some(name) = self.mcfunction_name_for_uri(uri) {
            return vec![self
                .function_workspace_index_for(uri)
                .map(|i| i.references(&name).len() as u32)];
        }
        request
            .rows
            .iter()
            .take(512)
            .map(|&row| *lens_count(&self.db, workspace, path.clone(), row))
            .collect()
    }
}

#[cfg(test)]
mod lens_tests {
    use super::*;
    use crate::{WorkspaceFileEntry, WorkspaceSnapshot};
    fn fixture(n: usize) -> Analysis {
        let mut a = Analysis::try_new().unwrap();
        let mut files = vec![];
        let mut add = |path: String, source: String| {
            files.push(WorkspaceFileEntry {
                path,
                source: source.into(),
                bytes: None,
            })
        };
        add("BP/functions/hit.mcfunction".into(), "say hi".into());
        add("BP/entities/a.json".into(),r#"{"format_version":"1.20.0","minecraft:entity":{"description":{"identifier":"demo:cat"}}}"#.into());
        for i in 0..n {
            add(
                format!("BP/functions/call{i}.mcfunction"),
                "function hit\nsummon demo:cat".into(),
            )
        }
        a.install_project(WorkspaceSnapshot {
            root_uri: "file:///lens".into(),
            config_source: r#"{"name":"Test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#
                .into(),
            files,
            revision: 1,
        })
        .unwrap();
        a.open_document(
            "file:///lens/BP/functions/hit.mcfunction".into(),
            "mcfunction".into(),
            1,
            "say hi".into(),
            false,
        );
        a.open_document("file:///lens/BP/entities/a.json".into(),"json".into(),1,r#"{"format_version":"1.20.0","minecraft:entity":{"description":{"identifier":"demo:cat"}}}"#.into(),false);
        a
    }
    #[test]
    fn lens_places_and_count() {
        let a = fixture(3);
        for path in ["functions/hit.mcfunction", "entities/a.json"] {
            let uri = format!("file:///lens/BP/{path}");
            let places = a.lens_places(&uri);
            assert_eq!(places.len(), 1, "{path}");
            let row = places[0].data.as_ref().unwrap().as_u64().unwrap() as u32;
            let req = LensRequest {
                uri,
                rows: vec![row],
            };
            let counts = a.lens_counts(&req);
            assert_eq!(counts[0].unwrap() as usize, a.lens_references(req).len());
            assert_eq!(counts.len(), 1);
            if path.starts_with("functions") {
                assert_eq!(counts, [Some(3)])
            } else {
                assert_eq!(counts, [Some(0)])
            }
        }
    }
    #[test]
    #[ignore = "large project timing"]
    fn lens_budget() {
        let a = fixture(5000);
        let uri = "file:///lens/BP/functions/hit.mcfunction";
        let request = LensRequest {
            uri: uri.into(),
            rows: vec![0],
        };
        let t = std::time::Instant::now();
        assert_eq!(a.lens_counts(&request), [Some(5000)]);
        eprintln!("cold {:?}", t.elapsed());
        let mut places = Vec::new();
        let mut counts = Vec::new();
        for _ in 0..301 {
            let start = std::time::Instant::now();
            assert_eq!(a.lens_places(uri).len(), 1);
            let mid = std::time::Instant::now();
            assert_eq!(a.lens_counts(&request), [Some(5000)]);
            counts.push(mid.elapsed());
            places.push(mid - start);
        }
        for mut samples in [places, counts] {
            samples.sort();
            eprintln!("{:?} {:?} {:?}", samples[150], samples[285], samples[300]);
            assert!(samples[285].as_micros() < 1000)
        }
    }
}

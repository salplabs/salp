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
use crate::indexed_json::IndexedJson;
use salp_language_analysis::is_function_path;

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
    source: Option<salp_revision::Revision>,
    json: Option<IndexedJson>,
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
                .map(|file| file.revision(&self.db));
            !source
                .and_then(|source| salp_language_analysis::ignores(&unused.path, source, None))
                .is_some_and(|mut ignores| ignores.silence("std/asset/unreferenced", None))
        });
        let scripts = salp_bedrock::index_queries::project_has_scripts(&self.db, project.input);
        (files, scripts)
    }

    /// `path`'s incoming and outgoing references, unsaved buffers included.
    pub fn file_references(&self, path: &str) -> Option<FileReferenceReport> {
        let project = self.project.as_ref()?;
        let references =
            salp_bedrock::index_queries::pack_file_references(&self.db, project.input, path);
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
            let json = self.indexed_json(path);
            let source = json
                .as_ref()
                .map(|json| json.source.clone())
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
        let bytes = match (&file.json, &site.range) {
            (Some(json), Some(range)) => json.place(range.clone())?,
            (Some(json), None) => json.place(
                super::navigation::typed_value_range(&json.document, &site.pointer, &site.value)
                    .or_else(|| json.document.pointer_range(&site.pointer))?,
            )?,
            (None, range) => range.clone()?,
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
                index.definition(&wanted)?.path.to_string()
            }
            _ => {
                let path = self.relative_path(uri)?;
                is_function_path(&path).then_some(path)?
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
                .filter(|link| is_function_path(&link.path))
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
        let (name, kind) = match is_function_path(path)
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

#[derive(serde::Deserialize)]
pub struct LensRequest {
    pub uri: String,
    pub rows: Vec<u32>,
}

#[derive(Debug)]
struct LensSites {
    value: String,
    files: Vec<LensFile>,
    spans_only: bool,
}

#[derive(Debug, Default)]
struct LensFile {
    path: String,
    pointers: Vec<String>,
    span: Option<(usize, usize)>,
}

fn lens_sites(
    db: &crate::queries::SalpDatabase,
    workspace: crate::queries::ProjectWorkspaceInput,
    path: &str,
    row: u32,
) -> Option<LensSites> {
    let index = crate::queries::project_index(db, workspace);
    let refs = index.lens_references(path, row)?;
    let mut files = std::collections::BTreeMap::<&str, LensFile>::new();
    let spans_only = refs.sites.is_empty();
    for (file, pointer) in refs.sites {
        files
            .entry(file)
            .or_default()
            .pointers
            .push(pointer.to_owned());
    }
    for (file, start, end) in refs.spans {
        // Spans are ordered by source position.
        files
            .entry(file)
            .or_default()
            .span
            .get_or_insert((start, end));
    }
    let root = workspace.root_uri(db);
    let files = files
        .into_iter()
        .filter_map(|(path, mut file)| {
            crate::workspace::join_workspace_uri(root, path)
                .parse::<Uri>()
                .ok()?;
            file.path = path.to_owned();
            Some(file)
        })
        .collect();
    Some(LensSites {
        value: refs.value,
        files,
        spans_only,
    })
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
        if is_function_path(&path) {
            places.push(lsp_types::CodeLens {
                range: Range::default(),
                command: None,
                data: Some(0.into()),
            });
            return places;
        }
        if doc.language != crate::documents::Language::Json {
            return places;
        }
        let Some(index) = self.project_index_handle(uri) else {
            return places;
        };
        let snapshot = doc.effective_snapshot();
        // Only a file that declares a lens has to be parsed for it.
        let json = std::cell::LazyCell::new(|| {
            let file = self.project.as_ref()?.file(&path)?;
            doc.matches_content(file.revision(&self.db))
                .then(|| IndexedJson::read(&self.db, file))
        });
        index.lens_places(&path, |row, pointer, value| {
            let span = match &*json {
                Some(json) => json.place_of(pointer, value),
                None => snapshot.json_document_of(&doc.text).and_then(|document| {
                    super::navigation::typed_value_range(document, pointer, value)
                }),
            };
            if let Some(span) = span {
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

    // One destination per other project file. Prefer its earliest authored
    // occurrence, including when a JSON file also embeds commands.
    fn resolve_lens(
        &self,
        sites: &LensSites,
        mut locations: Option<&mut Vec<lsp_types::Location>>,
    ) -> Option<u32> {
        let project = self.project.as_ref()?;
        if locations.is_none() && sites.spans_only && !project.has_build_outputs() {
            return Some(sites.files.len() as u32);
        }
        let mut count = 0;
        for target in &sites.files {
            let path = &target.path;
            let Some(file) = project.file(path) else {
                continue;
            };
            let source = file.revision(&self.db);
            let json = self.indexed_json(path);
            let mut first = target
                .span
                .and_then(|(start, end)| match &json {
                    Some(json) => json.place(start..end).map(|now| (now.start, now.end)),
                    None => Some((start, end)),
                })
                .filter(|&(start, end)| {
                    source.get(start..end).is_some()
                        && !project.indexes_transformed_text(&self.db, path)
                });
            if !target.pointers.is_empty() {
                if let Some(json) = &json {
                    for pointer in &target.pointers {
                        if let Some(span) = json.place_of(pointer, &sites.value) {
                            if first.is_none_or(|(start, _)| span.start < start) {
                                first = Some((span.start, span.end));
                            }
                        }
                    }
                }
            }
            let Some((start, end)) = first else { continue };
            count += 1;
            if let Some(output) = &mut locations {
                let uri = project.file_uri(path).parse::<Uri>().ok()?;
                let lines = salp_text::LineIndex::new(source);
                output.push(lsp_types::Location::new(
                    uri,
                    byte_range_with_index(source, start..end, &lines),
                ));
            }
        }
        Some(count)
    }

    pub fn lens_references(&self, request: LensRequest) -> Vec<lsp_types::Location> {
        let uri = &request.uri;
        let (Some(workspace), Some(path), Some(&row)) = (
            self.project_input(uri),
            self.relative_path(uri),
            request.rows.first(),
        ) else {
            return Vec::new();
        };
        let mut locations = Vec::new();
        if let Some(sites) = lens_sites(&self.db, workspace, &path, row) {
            self.resolve_lens(&sites, Some(&mut locations));
        }
        locations
    }

    pub fn lens_counts(&self, request: &LensRequest) -> Vec<Option<u32>> {
        let uri = &request.uri;
        let Some(workspace) = self.project_input(uri) else {
            return vec![];
        };
        let Some(path) = self.relative_path(uri) else {
            return vec![];
        };
        request
            .rows
            .iter()
            .take(512)
            .map(|&row| {
                let sites = lens_sites(&self.db, workspace, &path, row)?;
                self.resolve_lens(&sites, None)
            })
            .collect()
    }
}

#[cfg(test)]
mod lens_tests {
    use super::*;
    use crate::{WorkspaceFileEntry, WorkspaceSnapshot};
    const CONFIG: &str = r#"{"name":"Test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#;
    fn fixture(n: usize) -> Analysis {
        with_config(n, CONFIG)
    }

    fn with_config(n: usize, config: &str) -> Analysis {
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
            config_source: config.into(),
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
    fn lens_is_available_before_deferred_diagnostics() {
        let mut a = fixture(1);
        let uri = "file:///lens/BP/entities/a.json";
        let source = r#"{"minecraft:entity":{"description":{"identifier":"demo:cat"}}}"#;
        a.open_document(uri.into(), "json".into(), 2, source.into(), true);
        let places = a.lens_places(uri);
        assert_eq!(places.len(), 1);
        assert_eq!(
            places[0].range.start.character as usize,
            source.find("demo:cat").unwrap()
        );
        assert_eq!(
            a.lens_counts(&LensRequest {
                uri: uri.into(),
                rows: vec![places[0].data.as_ref().unwrap().as_u64().unwrap() as u32],
            }),
            [Some(1)]
        );
        assert!(a.document(uri).unwrap().analysis.get().is_none());
    }

    #[test]
    fn lens_uses_the_text_of_each_open_uri() {
        let mut a = fixture(1);
        let uri = "file:///lens/BP/entities/a.json";
        let alias = "file:///lens/BP/entities/%61.json";
        let source = format!("          {}", a.document(uri).unwrap().text.as_ref());
        a.open_document(alias.into(), "json".into(), 1, source, true);
        for uri in [uri, alias] {
            let text = &a.document(uri).unwrap().text;
            let places = a.lens_places(uri);
            assert_eq!(places.len(), 1);
            assert_eq!(
                places[0].range.start.character as usize,
                text.find("demo:cat").unwrap(),
                "{uri}"
            );
        }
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
            assert_eq!(counts, [Some(3)], "{path}");
        }
    }
    #[test]
    fn lens_resolves_commands_computed_scripts_and_schema_references() {
        let mut a = fixture(0);
        let uri = "file:///lens/BP/entities/a.json";
        let commands = "file:///lens/BP/functions/spawn.mcfunction";
        a.open_document(uri.into(), "json".into(), 2, r#"{"minecraft:entity":{"description":{"identifier":"demo:cat"},"components":{"minecraft:transformation":{"into":"demo:cat"}},"events":{"again":{"queue_command":{"command":"summon demo:cat"}}}}}"#.into(), false);
        let script = "file:///lens/BP/scripts/main.ts";
        let host = "file:///lens/BP/entities/spawner.json";
        let code = r#"const name = 'cat';
const id = "demo:" + name;
dimension.spawnEntity(id, pos);
dimension.getEntities({ type: id });
dimension.spawnEntity('demo:cat', pos);
dimension.spawnEntity("demo:" + name, pos);
dimension.spawnEntity(`demo:${name}`, pos);
dimension.runCommand(`summon demo:${name}`);
dimension.spawnEntity("demo:" + runtime(), pos);
const fake = { spawnEntity(unused: string) {} };
fake.spawnEntity('demo:cat');
new ItemStack('demo:cat');
console.log('demo:cat');"#;
        a.open_document(script.into(), "typescript".into(), 1, code.into(), false);
        a.open_document(
            commands.into(),
            "mcfunction".into(),
            1,
            "execute as @e[type=!demo:cat] run summon demo:cat
give @s demo:cat
say demo:cat
# summon demo:cat"
                .into(),
            false,
        );
        a.open_document(host.into(), "json".into(), 1, r#"{"minecraft:entity":{"description":{"identifier":"demo:spawner"},"components":{"minecraft:spawn_entity":{"entities":[{"spawn_entity":"demo:cat"}]}},"events":{"spawn":{"queue_command":{"command":" /summon demo:cat"}}}}}"#.into(), false);
        let check = |a: &Analysis, expected: &[(&str, &str)]| {
            let places = a.lens_places(uri);
            let request = LensRequest {
                uri: uri.into(),
                rows: vec![places[0].data.as_ref().unwrap().as_u64().unwrap() as u32],
            };
            let counts = a.lens_counts(&request);
            let locations = a.lens_references(request);
            let mut actual = locations
                .iter()
                .map(|l| {
                    let text = &a.document(l.uri.as_str()).unwrap().text;
                    let lines = salp_text::LineIndex::new(text);
                    let start = lines.offset(text.len(), l.range.start);
                    let end = lines.offset(text.len(), l.range.end);
                    (l.uri.as_str(), &text[start..end])
                })
                .collect::<Vec<_>>();
            actual.sort_unstable();
            let mut expected = expected.to_vec();
            expected.sort_unstable();
            assert_eq!(actual, expected);
            assert_eq!(counts, [Some(expected.len() as u32)]);
        };
        let matching = [(host, "demo:cat"), (commands, "demo:cat")];
        let mut all = matching.to_vec();
        all.push((script, "id"));
        check(&a, &all);
        for (i, (code, selected)) in [
            ("dimension.spawnEntity('demo:cat', pos)", "demo:cat"),
            (
                "const name = 'cat'; dimension.spawnEntity('demo:' + name, pos)",
                "'demo:' + name",
            ),
            (
                "const name = 'cat'; dimension.spawnEntity(`demo:${name}`, pos)",
                "`demo:${name}`",
            ),
            (
                "const name = 'cat'; dimension.runCommand(`summon demo:${name}`)",
                "`summon demo:${name}`",
            ),
            (
                "const id = 'demo:cat'; dimension.getEntities({type: id})",
                "id",
            ),
        ]
        .into_iter()
        .enumerate()
        {
            a.open_document(
                script.into(),
                "typescript".into(),
                i as i32 + 2,
                code.into(),
                false,
            );
            check(&a, &[matching[0], matching[1], (script, selected)]);
        }
        a.open_document(
            script.into(), "typescript".into(), 10,
            "const fake = {spawnEntity() {}}; fake.spawnEntity('demo:cat'); new ItemStack('demo:cat'); dimension.spawnEntity('demo:' + runtime(), pos);".into(), false,
        );
        check(&a, &matching);
    }

    #[test]
    fn lens_finds_calls_without_pack_roots() {
        let a = with_config(1, "{}");
        let req = LensRequest {
            uri: "file:///lens/BP/functions/hit.mcfunction".into(),
            rows: vec![0],
        };
        assert_eq!(a.mcfunction_reference_locations(&req.uri, "hit").len(), 1);
        assert_eq!(a.lens_counts(&req), [Some(1)]);
        assert_eq!(
            a.lens_references(req)[0].uri.as_str(),
            "file:///lens/BP/functions/call0.mcfunction"
        );
    }

    #[test]
    fn lens_uses_authored_spans_after_a_transformed_file_changes() {
        let mut a = fixture(1);
        let path = "BP/functions/call0.mcfunction";
        let store = salp_source::ArtifactStore::new();
        a.share_artifacts(store.clone(), None);
        store.publish_outputs(
            store.begin_outputs(),
            salp_source::OutputProvenance::Development {
                config: CONFIG.into(),
                editor: None,
            },
            vec![salp_source::EffectiveOutput {
                path: path.into(),
                text: "say hi\nfunction hit".into(),
                authored: Some("function hit\nsummon demo:cat".into()),
                inputs: vec![],
                global: false,
            }],
        );
        assert!(a.adopt_effective_outputs());
        let req = LensRequest {
            uri: "file:///lens/BP/functions/hit.mcfunction".into(),
            rows: vec![0],
        };
        assert_eq!(a.lens_counts(&req), [Some(0)]);
        a.open_document(
            format!("file:///lens/{path}"),
            "mcfunction".into(),
            1,
            "say hello\nfunction hit".into(),
            false,
        );
        a.commit_project_now();
        assert_eq!(a.lens_counts(&req), [Some(1)]);
        assert_eq!(a.lens_references(req)[0].range.start.line, 1);
    }

    #[test]
    fn lens_maps_escaped_command_arguments_to_the_json_literal() {
        let mut a = fixture(0);
        let entity = "file:///lens/BP/entities/a.json";
        let host = "file:///lens/BP/entities/spawner.json";
        let source = r#"{"minecraft:entity":{"description":{"identifier":"demo:spawner"},"events":{"spawn":{"queue_command":{"command":" /execute as @a[name=\"Alex\"] run summon demo:\u0063at"}}}}}"#;
        a.open_document(host.into(), "json".into(), 1, source.into(), false);
        let request = LensRequest {
            uri: entity.into(),
            rows: vec![a.lens_places(entity)[0]
                .data
                .as_ref()
                .unwrap()
                .as_u64()
                .unwrap() as u32],
        };
        assert_eq!(a.lens_counts(&request), [Some(1)]);
        let locations = a.lens_references(request);
        assert_eq!(locations[0].uri.as_str(), host);
        let range = locations[0].range;
        assert_eq!(
            &source[range.start.character as usize..range.end.character as usize],
            r#"demo:\u0063at"#
        );
    }

    #[test]
    fn lens_embedded_function_reports_one_precise_hierarchy_site_per_call() {
        let mut a = fixture(0);
        let source = r#"{"minecraft:entity":{"description":{"identifier":"demo:spawner"},"events":{"spawn":{"queue_command":{"command":["function hit","function hit"]}}}}}"#;
        a.open_document(
            "file:///lens/BP/entities/spawner.json".into(),
            "json".into(),
            1,
            source.into(),
            false,
        );
        let report = a.file_references("BP/functions/hit.mcfunction").unwrap();
        assert_eq!(report.incoming.len(), 1);
        let sites = &report.incoming[0].sites;
        assert_eq!(sites.len(), 2, "{sites:?}");
        for site in sites {
            let range = site.range.unwrap();
            assert_eq!(
                &source[range.start.character as usize..range.end.character as usize],
                "hit"
            );
        }
    }

    #[test]
    fn function_lens_deduplicates_callers_and_skips_recursion_only_for_lenses() {
        let mut a = fixture(0);
        let uri = "file:///lens/BP/functions/hit.mcfunction";
        let caller = "file:///lens/BP/functions/caller.mcfunction";
        a.open_document(
            uri.into(),
            "mcfunction".into(),
            2,
            "function hit".into(),
            false,
        );
        a.open_document(
            caller.into(),
            "mcfunction".into(),
            1,
            "function hit\nfunction hit".into(),
            false,
        );
        let tick = "file:///lens/BP/functions/tick.json";
        a.open_document(
            tick.into(),
            "json".into(),
            1,
            r#"{"values":["hit","hit"]}"#.into(),
            false,
        );
        let request = LensRequest {
            uri: uri.into(),
            rows: vec![0],
        };
        assert_eq!(a.lens_counts(&request), [Some(2)]);
        let locations = a.lens_references(request);
        assert_eq!(locations.len(), 2);
        assert_eq!(locations[1].uri.as_str(), tick);
        assert_eq!(locations[0].uri.as_str(), caller);
        assert_eq!(locations[0].range.start.line, 0);
        assert_eq!(a.mcfunction_reference_locations(uri, "hit").len(), 3);
    }

    #[test]
    fn entity_lens_tracks_related_identifiers_and_edits() {
        let mut a = fixture(0);
        let uri = "file:///lens/BP/entities/a.json";
        let spawn = "file:///lens/BP/spawn_rules/nested/spawn.json";
        let client = "file:///lens/RP/entity/other_name.entity.json";
        let open = |a: &mut Analysis, uri: &str, kind: &str, id: &str, version| {
            let text =
                format!(r#"{{"minecraft:{kind}":{{"description":{{"identifier":"{id}"}}}}}}"#);
            a.open_document(uri.into(), "json".into(), version, text, false);
        };
        open(&mut a, spawn, "spawn_rules", "demo:cat", 1);
        open(&mut a, client, "client_entity", "demo:cat", 1);
        open(
            &mut a,
            "file:///lens/BP/items/cat.json",
            "item",
            "demo:cat",
            1,
        );
        open(
            &mut a,
            "file:///lens/BP/entities/overlay.json",
            "entity",
            "demo:cat",
            1,
        );
        let check = |a: &Analysis, expected: &[&str]| {
            let places = a.lens_places(uri);
            assert_eq!(places.len(), 1);
            let row = places[0].data.as_ref().unwrap().as_u64().unwrap() as u32;
            let request = LensRequest {
                uri: uri.into(),
                rows: vec![row],
            };
            assert_eq!(a.lens_counts(&request), [Some(expected.len() as u32)]);
            let locations = a.lens_references(request);
            assert_eq!(
                locations.iter().map(|l| l.uri.as_str()).collect::<Vec<_>>(),
                expected
            );
            for location in locations {
                let text = &a.document(location.uri.as_str()).unwrap().text;
                let range = location.range;
                assert_eq!(
                    &text[range.start.character as usize..range.end.character as usize],
                    "demo:cat"
                );
            }
        };
        check(&a, &[spawn, client]);
        open(&mut a, spawn, "spawn_rules", "demo:catfish", 2);
        check(&a, &[client]);
        open(&mut a, client, "client_entity", "other:cat", 2);
        check(&a, &[]);

        // A generated sibling exists in the index but has no editor target.
        a.set_build(Some(
            &vec![salp_source::EffectiveOutput {
                path: "RP/entity/generated.json".into(),
                text: r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cat"}}}"#
                    .into(),
                authored: None,
                inputs: Vec::new(),
                global: false,
            }]
            .into(),
        ));
        let row = a.lens_places(uri)[0]
            .data
            .as_ref()
            .unwrap()
            .as_u64()
            .unwrap() as u32;
        assert_eq!(
            a.project_index()
                .unwrap()
                .lens_count("BP/entities/a.json", row),
            Some(1)
        );
        check(&a, &[]);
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

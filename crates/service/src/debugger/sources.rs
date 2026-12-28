//! Discover the project's deployed scripts and translate source-map coordinates.
use crate::{
    error::{fs as fs_error, invalid},
    host::Host,
    paths::project_relative,
};
use base64::Engine;
use camino::{Utf8Path, Utf8PathBuf};
use oxc_sourcemap::{SourceMap, Token};
use salp_fs::{project_child, project_path, ProjectFs, ProjectFsExt};
use salp_project_config::TargetName;
use salp_protocol::{BuildMode, DebuggerModule, HostError};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

pub(super) struct ProjectSources {
    pub modules: Vec<DebuggerModule>,
    pub output: std::sync::Arc<dyn ProjectFs>,
    pub source: std::sync::Arc<dyn ProjectFs>,
}
pub(super) async fn project<H: Host>(
    host: &H,
    root: &str,
    mode: BuildMode,
    profile: Option<&str>,
) -> Result<ProjectSources, HostError> {
    let admitted = host.admit_project(root)?;
    let source = Arc::clone(&admitted.source_fs);
    let config = source
        .read_to_string(Utf8Path::new("config.json"))
        .await
        .map_err(fs_error)?;
    let config = salp_project_config::parse_project_config(&config).map_err(invalid)?;
    let profile = config
        .profile(
            profile.unwrap_or(match salp_project_config::BuildMode::from(mode) {
                salp_project_config::BuildMode::Debug => salp_project_config::DEV_PROFILE,
                salp_project_config::BuildMode::Production => salp_project_config::RELEASE_PROFILE,
            }),
        )
        .map_err(invalid)?;
    let targets = salp_project_config::TargetPlan::for_profile(
        &profile,
        profile.mode,
        host.target_resolver(root),
    )
    .map_err(invalid)?;
    let output = admitted.output_fs_for(host, &config, &targets)?;
    let mut manifests = BTreeMap::new();
    for pack_path in config.packs.values() {
        let pack = project_relative(root, pack_path)?;
        let manifest_path = project_child(&pack, "manifest.json");
        if !source.exists(&manifest_path).await.map_err(fs_error)? {
            continue;
        }
        let manifest = source
            .read_to_string(&manifest_path)
            .await
            .map_err(fs_error)?;
        manifests.insert(manifest_path, (pack_path, pack, manifest));
    }
    // Where the build wrote each pack, as the build resolves it on this host.
    let resolved = targets.resolve(&config, |path| {
        manifests
            .get(path)
            .map(|(_, _, manifest)| manifest.as_bytes())
    });
    let channels = channels(host, root);
    let mut modules = Vec::new();
    for (pack_path, pack, manifest) in manifests.values() {
        let (name, uuids) = script_modules(manifest)?;
        if uuids.is_empty() {
            continue;
        }
        let name = match name {
            Some(name) => shown_name(&*source, pack, name, &config.name).await,
            None => pack_path.to_string(),
        };
        let compiled = resolved.resolve_primary(&config, &project_child(pack, "manifest.json"));
        modules.extend(uuids.into_iter().map(|module_uuid| {
            DebuggerModule {
                name: name.clone(),
                module_uuids: identities(&module_uuid, &channels),
                module_uuid,
                pack_path: pack.to_string(),
                output_path: compiled
                    .as_ref()
                    .and_then(|path| path.parent().map(|path| path.to_string())),
            }
        }));
    }
    Ok(ProjectSources {
        modules,
        output,
        source,
    })
}
/// The channels whose packs carry their own UUIDs: this computer's exports,
/// and builds for the project's Dedicated Server.
fn channels<H: Host>(host: &H, root: &str) -> Vec<String> {
    let server = host
        .target_resolver(root)
        .identity(TargetName::Server)
        .map(|identity| identity.ledger.into_std_path_buf());
    host.export_ledger_path()
        .ok()
        .into_iter()
        .chain(server)
        .flat_map(|history| salp_export::channels(&history))
        .collect()
}
/// The UUIDs of the module authored as `uuid`, on its own and in `channels`.
fn identities(uuid: &str, channels: &[String]) -> Vec<String> {
    let exported = channels
        .iter()
        .filter_map(|channel| salp_export::export_identity::channel_uuid(uuid, channel).ok());
    std::iter::once(uuid.to_owned()).chain(exported).collect()
}
/// What Minecraft shows for the `name` in the manifest of `pack`, which is
/// often a key of its language files. `project` stands in for a missing one.
async fn shown_name(
    source: &dyn ProjectFs,
    pack: &Utf8Path,
    name: String,
    project: &str,
) -> String {
    let lang = source
        .read_to_string(&project_child(pack, "texts/en_US.lang"))
        .await
        .unwrap_or_default();
    match salp_export::translated(&lang, &name) {
        Some(shown) => shown.to_owned(),
        None if name == "pack.name" => project.to_owned(),
        None => name,
    }
}
/// A pack's name and the UUIDs of its script modules, from its manifest.
pub(crate) fn script_modules(manifest: &str) -> Result<(Option<String>, Vec<String>), HostError> {
    let manifest =
        salp_json::JsonDocument::parse_strict(manifest.to_owned(), None).map_err(invalid)?;
    let Some(manifest) = manifest.root() else {
        return Ok(Default::default());
    };
    let text = |node: salp_json::JsonNode<'_>, key: &str| {
        node.get(key)
            .and_then(salp_json::JsonNode::as_str)
            .map(str::to_owned)
    };
    let name = manifest
        .get("header")
        .and_then(|header| text(header, "name"));
    let uuids = manifest
        .get("modules")
        .and_then(salp_json::JsonNode::as_array)
        .into_iter()
        .flat_map(|modules| modules.iter())
        .filter(|module| text(*module, "type").as_deref() == Some("script"))
        .filter_map(|module| text(module, "uuid"))
        .map(|uuid| uuid.to_ascii_lowercase())
        .collect();
    Ok((name, uuids))
}
struct MapFile {
    remote: String,
    map: SourceMap<'static>,
    lookup: Vec<Vec<Token>>,
    sources: Vec<Option<String>>,
}
/// How far a breakpoint on a line without code may move to the next executable line.
const SNAP_LINES: u32 = 20;
type LineIndex = BTreeMap<u32, BTreeMap<(String, u32), u32>>;
#[derive(Default)]
pub(super) struct SourceMappings {
    maps: Vec<MapFile>,
    /// Authored source → authored line → (generated file, generated line) → first column.
    index: BTreeMap<String, LineIndex>,
    pack: Option<String>,
    raw_files: BTreeMap<String, String>,
}
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Position {
    pub path: String,
    pub line: u32,
    pub column: u32,
}
impl SourceMappings {
    pub async fn load(
        project: ProjectSources,
        module_uuid: &str,
    ) -> Result<(Self, Vec<String>), HostError> {
        let module = project.modules.iter().find(|module| {
            let mut uuids = module.module_uuids.iter();
            uuids.any(|uuid| uuid.eq_ignore_ascii_case(module_uuid))
        });
        // The user can debug a pack Salp doesn't recognize, such as one
        // exported on another computer.
        let module = match (module, project.modules.as_slice()) {
            (Some(module), _) | (None, [module]) => module,
            (None, _) => {
                let warning = "Salp can't tell which of this project's packs Minecraft runs, so breakpoints don't work.";
                return Ok((Self::default(), vec![warning.into()]));
            }
        };
        let mut mappings = Self {
            maps: Vec::new(),
            index: BTreeMap::new(),
            pack: Some(module.pack_path.clone()),
            raw_files: BTreeMap::new(),
        };
        let mut warnings = Vec::new();
        let Some(root) = module.output_path.as_deref() else {
            return Err(invalid("The selected pack is omitted by this build target"));
        };
        let root = Utf8Path::new(root);
        if !project.output.exists(root).await.map_err(fs_error)? {
            warnings
                .push("No compiled scripts found. Build the project in debug mode first.".into());
            return Ok((mappings, warnings));
        }
        if !project
            .output
            .exists(&root.join("scripts"))
            .await
            .map_err(fs_error)?
        {
            warnings
                .push("No compiled scripts found. Build the project in debug mode first.".into());
            return Ok((mappings, warnings));
        }
        let paths = project
            .output
            .walk_files(&root.join("scripts"))
            .await
            .map_err(fs_error)?;
        for path in paths
            .into_iter()
            .filter(|path| matches!(path.extension(), Some("js" | "mjs")))
        {
            // Minecraft names scripts with `/` on every system.
            let remote =
                project_path(path.strip_prefix(root).map_err(invalid)?.to_owned()).into_string();
            let code = project
                .output
                .read_to_string(&path)
                .await
                .map_err(fs_error)?;
            let url = code
                .lines()
                .rev()
                .find_map(|line| line.trim().strip_prefix("//# sourceMappingURL="));
            // Sources are relative to the map, which may be in another folder.
            let mut map_dir = path.parent().unwrap_or(root).to_owned();
            let text = if let Some(inline) =
                url.and_then(|url| url.strip_prefix("data:application/json;base64,"))
            {
                Some(
                    String::from_utf8(
                        base64::engine::general_purpose::STANDARD
                            .decode(inline)
                            .map_err(invalid)?,
                    )
                    .map_err(invalid)?,
                )
            } else {
                let map_path = if let Some(url) = url {
                    if url.contains(':') || url.starts_with('/') {
                        warnings.push(format!("Unsupported source map URL in {remote}"));
                        continue;
                    }
                    let relative = crate::paths::normalize_relative(url)?;
                    map_dir.join(relative)
                } else {
                    Utf8PathBuf::from(format!("{path}.map"))
                };
                map_dir = map_path.parent().unwrap_or(root).to_owned();
                if project.output.exists(&map_path).await.map_err(fs_error)? {
                    Some(
                        project
                            .output
                            .read_to_string(&map_path)
                            .await
                            .map_err(fs_error)?,
                    )
                } else {
                    None
                }
            };
            let Some(text) = text else {
                let original = project_child(Utf8Path::new(&module.pack_path), &remote);
                if project.source.exists(&original).await.map_err(fs_error)?
                    && project
                        .source
                        .read_to_string(&original)
                        .await
                        .map_err(fs_error)?
                        // Lines the build left out at the top would move all others.
                        .trim_end()
                        == code.trim_end()
                {
                    mappings.raw_files.insert(original.to_string(), remote);
                }
                continue;
            };
            match SourceMap::from_json_string(&text) {
                Ok(map) => {
                    let mut sources = Vec::new();
                    for source in map.get_sources() {
                        let Some(source) = source else {
                            sources.push(None);
                            continue;
                        };
                        let path = if map.get_source_root() == Some("salp:///")
                            || source.starts_with("salp:///")
                        {
                            crate::paths::normalize_relative(source.trim_start_matches("salp:///"))?
                        } else {
                            let project_path = crate::paths::normalize_relative(source).ok();
                            if let Some(project_path) =
                                project_path.filter(|_| map.get_source_root().is_none())
                            {
                                if project
                                    .source
                                    .exists(&project_path)
                                    .await
                                    .map_err(fs_error)?
                                {
                                    sources.push(Some(project_path.to_string()));
                                    continue;
                                }
                            }
                            {
                                let base = if let Some(prefix) = map.get_source_root() {
                                    map_dir.join(prefix)
                                } else {
                                    map_dir.clone()
                                };
                                if base.is_absolute() {
                                    sources.push(None);
                                    continue;
                                }
                                crate::paths::normalize_relative(base.join(source).as_str())?
                            }
                        };
                        sources.push(
                            project
                                .source
                                .exists(&path)
                                .await
                                .map_err(fs_error)?
                                .then(|| path.to_string()),
                        );
                    }
                    mappings.maps.push(MapFile {
                        remote,
                        // Own the line slices so the cached table can live with the map
                        // without a self-referential borrow.
                        lookup: map
                            .generate_lookup_table()
                            .into_iter()
                            .map(|line| line.to_vec())
                            .collect(),
                        map: map.into_owned(),
                        sources,
                    });
                    mappings.index_file(mappings.maps.len() - 1);
                }
                Err(error) => {
                    warnings.push(format!("Cannot read source map for {remote}: {error}"))
                }
            }
        }
        if mappings.maps.is_empty() {
            warnings.push("No source maps found. Development script builds enable them by default; check the script loader's sourceMap option.".into());
        }
        Ok((mappings, warnings))
    }
    pub fn count(&self) -> u32 {
        self.maps.len() as u32
    }
    /// Generated positions for an authored line, using the first column of each generated line.
    pub fn generated(&self, source: &str, line: u32) -> Vec<Position> {
        let mut positions: Vec<Position> = self
            .index
            .get(source)
            .and_then(|lines| lines.get(&line))
            .map(|generated| {
                generated
                    .iter()
                    .map(|((path, line), column)| Position {
                        path: path.clone(),
                        line: *line,
                        column: *column,
                    })
                    .collect()
            })
            .unwrap_or_default();
        // Raw JS is safe only if it is byte-equivalent to the deployed output.
        if positions.is_empty() {
            if let Some(remote) = self.raw_files.get(source) {
                positions.push(Position {
                    path: remote.clone(),
                    line,
                    column: 1,
                });
            } else if self.pack.is_none()
                && matches!(Utf8Path::new(source).extension(), Some("js" | "mjs"))
            {
                positions.push(Position {
                    path: source.to_owned(),
                    line,
                    column: 1,
                });
            }
        }
        positions
    }
    /// Like [`Self::generated`], but a line without executable code (blank lines,
    /// comments, type-only declarations) binds to the next mapped line, as
    /// JavaScript debuggers do. Returns the authored line that was bound.
    pub fn bind(&self, source: &str, line: u32) -> Option<(u32, Vec<Position>)> {
        let exact = self.generated(source, line);
        if !exact.is_empty() {
            return Some((line, exact));
        }
        let (&bound, _) = self
            .index
            .get(source)?
            .range(line.saturating_add(1)..=line.saturating_add(SNAP_LINES))
            .next()?;
        Some((bound, self.generated(source, bound)))
    }
    fn index_file(&mut self, file: usize) {
        let map = &self.maps[file];
        for token in map.map.get_tokens() {
            let Some(source) = token
                .get_source_id()
                .and_then(|id| map.sources.get(id as usize))
                .and_then(|source| source.as_deref())
            else {
                continue;
            };
            self.index
                .entry(source.to_owned())
                .or_default()
                .entry(token.get_src_line() + 1)
                .or_default()
                .entry((map.remote.clone(), token.get_dst_line() + 1))
                .and_modify(|column| *column = (*column).min(token.get_dst_col() + 1))
                .or_insert(token.get_dst_col() + 1);
        }
    }
    /// Finds `(scripts/file.js:12)` locations in Minecraft output and maps them to authored sources.
    pub fn links(&self, message: &str) -> Vec<Value> {
        let mut links = Vec::new();
        let mut rest = message;
        while let Some(open) = rest.find('(') {
            rest = &rest[open + 1..];
            let Some(close) = rest.find(')') else { break };
            let inner = &rest[..close];
            let Some((path, extension, position)) = [".js", ".mjs"].iter().find_map(|extension| {
                let (path, position) = inner.rsplit_once(&format!("{extension}:"))?;
                Some((path, extension, position))
            }) else {
                continue;
            };
            let mut numbers = position.split(':').map(str::parse::<u32>);
            let (Some(Ok(line)), column) = (numbers.next(), numbers.next()) else {
                continue;
            };
            let column = column.and_then(Result::ok).unwrap_or(1);
            let remote = format!(
                "{}{extension}",
                path.replace('\\', "/").trim_start_matches("./")
            );
            if let Some(original) = self.original(&remote, line, column) {
                links.push(serde_json::json!({
                    "text": inner,
                    "path": original.path,
                    "line": original.line,
                    "column": original.column,
                }));
            }
        }
        links
    }
    pub fn original(&self, remote: &str, line: u32, column: u32) -> Option<Position> {
        let file = self.maps.iter().find(|map| map.remote == remote)?;
        let tokens = file.lookup.get(line.checked_sub(1)? as usize)?;
        let column = column.saturating_sub(1);
        let first = tokens.partition_point(|token| token.get_dst_col() < column);
        // Exact matches use the first duplicate, as in oxc. Between columns,
        // use the preceding token, clamping to the first when needed.
        let index = if tokens
            .get(first)
            .is_some_and(|token| token.get_dst_col() == column)
        {
            first
        } else {
            first.saturating_sub(1)
        };
        let token = tokens.get(index)?;
        let path = file
            .sources
            .get(token.get_source_id()? as usize)?
            .as_ref()?;
        Some(Position {
            path: path.clone(),
            line: token.get_src_line() + 1,
            column: token.get_src_col() + 1,
        })
    }
    pub fn frames(&self, body: &mut Value) {
        if let Some(frames) = body.as_array_mut() {
            for frame in frames.iter_mut().filter(|frame| frame.is_object()) {
                let remote = frame["filename"].as_str().unwrap_or("").replace('\\', "/");
                let remote = remote.trim_start_matches("./");
                if let Some(pos) = self.original(
                    remote,
                    frame["line"].as_u64().unwrap_or(0) as u32,
                    frame["column"].as_u64().unwrap_or(0) as u32,
                ) {
                    frame["generatedLocation"] = serde_json::json!({"filename":remote,"line":frame["line"],"column":frame["column"]});
                    frame["filename"] = Value::String(pos.path);
                    frame["line"] = pos.line.into();
                    frame["column"] = pos.column.into();
                    frame["mapped"] = true.into();
                } else if self.pack.is_some() {
                    if let Some((source, _)) = self
                        .raw_files
                        .iter()
                        .find(|(_, generated)| generated.as_str() == remote)
                    {
                        frame["filename"] = Value::String(source.clone());
                    } else {
                        // Keep generated coordinates visible, but do not open an authored
                        // JS file with the same basename and unrelated line numbers.
                        frame["unmapped"] = true.into();
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::ProjectAdmit;
    use crate::test_support::MemHost;
    use oxc_sourcemap::SourceMapBuilder;
    fn map(source: &str, generated_line: u32, original_line: u32) -> String {
        let mut builder = SourceMapBuilder::default();
        let source = builder.add_source_and_content(source, "let count: number = 1;\ncount++;\n");
        builder.add_token(generated_line, 4, original_line, 0, Some(source), None);
        let mut value: Value =
            serde_json::from_str(&builder.into_sourcemap().to_json_string()).unwrap();
        value["sourceRoot"] = "salp:///".into();
        value.to_string()
    }
    const CONFIG: &str = r#"{"name":"Test","packs":{"behaviorPack":"BP"}}"#;
    const MANIFEST: &str = r#"{"header":{"name":"Test Pack"},"modules":[{"type":"script","uuid":"script-id","entry":"scripts/main.js"}]}"#;
    #[tokio::test]
    async fn discovers_manifests_and_maps_external_entries_and_inline_dynamic_chunks() {
        let external = map("BP/scripts/main.ts", 5, 1);
        let inline = format!(
            "chunk();\n//# sourceMappingURL=data:application/json;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(map("BP/scripts/lazy.ts", 1, 0))
        );
        let host = MemHost::new(&[
            ("config.json", CONFIG),
            ("BP/manifest.json", MANIFEST),
            ("BP/scripts/main.ts", "let count: number = 1;\ncount++;"),
            ("BP/scripts/lazy.ts", "lazy();"),
            (
                "target/packs/BP/scripts/main.js",
                "compiled();\n//# sourceMappingURL=main.js.map",
            ),
            ("target/packs/BP/scripts/main.js.map", &external),
            ("target/packs/BP/scripts/__salp_chunks/lazy.js", &inline),
        ]);
        let project = project(&host, "/project", BuildMode::Debug, None)
            .await
            .unwrap();
        assert_eq!(project.modules[0].module_uuid, "script-id");
        assert_eq!(
            project.modules[0].output_path.as_deref(),
            Some("target/packs/BP")
        );
        let (maps, warnings) = SourceMappings::load(project, "script-id").await.unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(maps.count(), 2);
        assert_eq!(
            maps.generated("BP/scripts/main.ts", 2),
            vec![Position {
                path: "scripts/main.js".into(),
                line: 6,
                column: 5
            }]
        );
        assert_eq!(
            maps.original("scripts/__salp_chunks/lazy.js", 2, 1),
            Some(Position {
                path: "BP/scripts/lazy.ts".into(),
                line: 1,
                column: 1
            })
        );
        let mut frames =
            serde_json::json!([{"filename":"scripts/main.js","line":6,"column":5,"id":10}]);
        maps.frames(&mut frames);
        assert_eq!(frames[0]["filename"], "BP/scripts/main.ts");
        assert_eq!(frames[0]["line"], 2);
        assert_eq!(frames[0]["id"], 10);
        assert!(maps.generated("BP/scripts/main.ts", 99).is_empty());
    }
    /// Read what an export really writes, so both sides agree on its UUIDs.
    #[tokio::test]
    async fn exported_packs_are_recognized_and_named_like_in_minecraft() {
        const MANIFEST: &str = r#"{"format_version":2,"header":{"name":"pack.name","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"script","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]}]}"#;
        let host = MemHost::new(&[
            ("config.json", CONFIG),
            ("BP/manifest.json", MANIFEST),
            ("BP/texts/en_US.lang", "pack.name=Blightbound\t# shown\n"),
            ("target/packs/BP/scripts/main.js", "run();"),
        ]);
        let mut export = [("BP/manifest.json".to_owned(), MANIFEST.into())].into();
        let ledger = crate::host::HostFs::export_ledger_path(&host).unwrap();
        let (allocation, _) = salp_export::Channel {
            label: "dev",
            history: salp_export::History::File(&ledger),
            minimum: None,
        }
        .assign_one(&export)
        .unwrap();
        salp_export::apply_identity(&mut export, &allocation).unwrap();
        let exported = std::str::from_utf8(&export["BP/manifest.json"]).unwrap();
        let exported = script_modules(exported).unwrap().1;

        let project = project(&host, "/project", BuildMode::Debug, None)
            .await
            .unwrap();
        let module = &project.modules[0];
        assert_eq!(module.name, "Blightbound");
        assert_eq!(
            module.module_uuids,
            [module.module_uuid.clone(), exported[0].clone()]
        );
        assert_ne!(module.module_uuid, exported[0]);
        let (maps, _) = SourceMappings::load(project, &exported[0]).await.unwrap();
        assert_eq!(maps.pack.as_deref(), Some("BP"));
    }
    #[tokio::test]
    async fn missing_maps_never_guess_bundled_or_typescript_lines() {
        let host = MemHost::new(&[
            ("config.json", CONFIG),
            ("BP/manifest.json", MANIFEST),
            ("BP/scripts/main.js", "authored();"),
            ("BP/scripts/main.ts", "authored();"),
            ("BP/scripts/raw.js", "raw();"),
            ("target/packs/BP/scripts/main.js", "bundled();"),
            ("target/packs/BP/scripts/raw.js", "raw();"),
        ]);
        let (maps, warnings) = SourceMappings::load(
            project(&host, "/project", BuildMode::Debug, None)
                .await
                .unwrap(),
            "script-id",
        )
        .await
        .unwrap();
        assert!(!warnings.is_empty());
        assert!(maps.generated("BP/scripts/main.ts", 1).is_empty());
        assert!(maps.generated("BP/scripts/main.js", 1).is_empty());
        let mut frames = serde_json::json!([{"filename":"scripts/main.js","line":7,"column":1}]);
        maps.frames(&mut frames);
        assert_eq!(frames[0]["unmapped"], true);
        assert_eq!(frames[0]["filename"], "scripts/main.js");
        assert_eq!(
            maps.generated("BP/scripts/raw.js", 1)[0].path,
            "scripts/raw.js"
        );
    }
    #[tokio::test]
    async fn raw_scripts_need_the_same_lines() {
        let host = MemHost::new(&[
            ("config.json", CONFIG),
            ("BP/manifest.json", MANIFEST),
            ("BP/scripts/shifted.js", "\n\nraw();"),
            ("BP/scripts/same.js", "\n\nraw();\n"),
            ("target/packs/BP/scripts/shifted.js", "raw();"),
            ("target/packs/BP/scripts/same.js", "\n\nraw();"),
        ]);
        let project = project(&host, "/project", BuildMode::Debug, None)
            .await
            .unwrap();
        let (maps, _) = SourceMappings::load(project, "script-id").await.unwrap();
        assert!(maps.generated("BP/scripts/shifted.js", 3).is_empty());
        assert_eq!(maps.generated("BP/scripts/same.js", 3).len(), 1);
    }
    #[tokio::test]
    async fn sources_are_relative_to_a_map_in_another_folder() {
        let mut map: Value = serde_json::from_str(&map("../../src/main.ts", 0, 1)).unwrap();
        map.as_object_mut().unwrap().remove("sourceRoot");
        let host = MemHost::new(&[
            ("config.json", CONFIG),
            ("BP/manifest.json", MANIFEST),
            ("target/packs/BP/src/main.ts", "let count = 1;\ncount++;"),
            (
                "target/packs/BP/scripts/main.mjs",
                "compiled();\n//# sourceMappingURL=maps/main.mjs.map",
            ),
            (
                "target/packs/BP/scripts/maps/main.mjs.map",
                &map.to_string(),
            ),
        ]);
        let project = project(&host, "/project", BuildMode::Debug, None)
            .await
            .unwrap();
        let (maps, warnings) = SourceMappings::load(project, "script-id").await.unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        // Console output names such modules too.
        let links = maps.links("at run (scripts/main.mjs:1:5)");
        assert_eq!(links[0]["path"], "target/packs/BP/src/main.ts");
        assert_eq!(links[0]["line"], 2);
    }
    #[tokio::test]
    async fn the_profile_that_was_built_decides_where_scripts_are() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Test","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"custom":{"extends":"dev","target":{"behaviorPack":"custom"}}}}}"#,
            ),
            ("BP/manifest.json", MANIFEST),
        ]);
        let project = project(&host, "/project", BuildMode::Debug, Some("custom"))
            .await
            .unwrap();
        assert_eq!(project.modules[0].output_path.as_deref(), Some("custom/BP"));
    }
    #[tokio::test]
    async fn configured_targets_and_pack_names_are_used() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Test","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"dev":{"target":{"behaviorPack":"compiled"},"packFolder":"[pack]_debug"}}}}"#,
            ),
            ("BP/manifest.json", MANIFEST),
        ]);
        let project = project(&host, "/project", BuildMode::Debug, None)
            .await
            .unwrap();
        assert_eq!(
            project.modules[0].output_path.as_deref(),
            Some("compiled/BP_debug")
        );
    }
    #[tokio::test]
    async fn real_typescript_bundles_translate_to_authored_modules() {
        let host = MemHost::new(&[
            ("config.json", CONFIG),
            ("BP/manifest.json", MANIFEST),
            (
                "BP/scripts/main.ts",
                "import {run} from './dep.js';\nrun();",
            ),
            (
                "BP/scripts/dep.ts",
                "export function run(): number {\n  return 42;\n}",
            ),
        ]);
        let fs = host.admit_project("/project").unwrap().source_fs;
        let entry = Utf8Path::new("BP/scripts/main.ts");
        let bundle = salp_bundler::bundle(
            fs.as_ref(),
            entry,
            &fs.read(entry).await.unwrap(),
            &salp_bundler::BundleOptions {
                output_path: Some("BP/scripts/main.js".into()),
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();
        fs.write(
            Utf8Path::new("target/packs/BP/scripts/main.js"),
            bundle.code.as_bytes(),
        )
        .await
        .unwrap();
        fs.write(
            Utf8Path::new("target/packs/BP/scripts/main.js.map"),
            bundle.map.unwrap().as_bytes(),
        )
        .await
        .unwrap();
        let (maps, warnings) = SourceMappings::load(
            project(&host, "/project", BuildMode::Debug, None)
                .await
                .unwrap(),
            "script-id",
        )
        .await
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        let generated = maps.generated("BP/scripts/dep.ts", 2);
        assert!(!generated.is_empty());
        for pos in generated {
            let original = maps.original(&pos.path, pos.line, pos.column).unwrap();
            assert_eq!(original.path, "BP/scripts/dep.ts");
            assert_eq!(original.line, 2);
        }
    }
    #[test]
    fn breakpoints_bind_to_the_next_executable_line_and_output_links_map() {
        let mut builder = SourceMapBuilder::default();
        let source = builder.add_source_and_content("BP/scripts/main.ts", "source");
        // Authored lines 1 and 4 (0-based 0 and 3) contain code.
        builder.add_token(0, 0, 0, 0, Some(source), None);
        builder.add_token(1, 2, 3, 4, Some(source), None);
        let map = builder.into_sourcemap().into_owned();
        let lookup = map
            .generate_lookup_table()
            .into_iter()
            .map(|line| line.to_vec())
            .collect();
        let mut mappings = SourceMappings {
            maps: vec![MapFile {
                remote: "scripts/main.js".into(),
                map,
                lookup,
                sources: vec![Some("BP/scripts/main.ts".into())],
            }],
            pack: Some("BP".into()),
            ..Default::default()
        };
        mappings.index_file(0);
        let (line, positions) = mappings.bind("BP/scripts/main.ts", 2).unwrap();
        assert_eq!(line, 4);
        assert_eq!(positions[0].line, 2);
        assert_eq!(positions[0].column, 3);
        assert_eq!(mappings.bind("BP/scripts/main.ts", 1).unwrap().0, 1);
        assert!(mappings.bind("BP/scripts/main.ts", 5).is_none());
        let links = mappings.links("Error: boom\n    at tick (scripts/main.js:2)\n    at (native)");
        assert_eq!(links.len(), 1);
        assert_eq!(links[0]["text"], "scripts/main.js:2");
        assert_eq!(links[0]["path"], "BP/scripts/main.ts");
        assert_eq!(links[0]["line"], 4);
    }
    #[test]
    fn cached_original_lookup_matches_oxc_at_column_and_line_boundaries() {
        let mut builder = SourceMapBuilder::default();
        let source = builder.add_source_and_content("BP/scripts/main.ts", "source");
        builder.add_token(1, 4, 0, 2, Some(source), None);
        builder.add_token(1, 12, 2, 5, Some(source), None);
        builder.add_token(1, 12, 4, 1, Some(source), None);
        builder.add_token(3, 2, 3, 0, Some(source), None);
        let map = builder.into_sourcemap().into_owned();
        let lookup = map
            .generate_lookup_table()
            .into_iter()
            .map(|line| line.to_vec())
            .collect();
        let mappings = SourceMappings {
            maps: vec![MapFile {
                remote: "scripts/main.js".into(),
                map,
                lookup,
                sources: vec![Some("BP/scripts/main.ts".into())],
            }],
            ..Default::default()
        };
        let file = &mappings.maps[0];
        let reference = file.map.generate_lookup_table();
        for line in 1..=6 {
            for column in 0u32..=16 {
                let expected = file
                    .map
                    .lookup_token_approx(&reference, line - 1, column.saturating_sub(1))
                    .map(|token| Position {
                        path: "BP/scripts/main.ts".into(),
                        line: token.get_src_line() + 1,
                        column: token.get_src_col() + 1,
                    });
                assert_eq!(mappings.original("scripts/main.js", line, column), expected);
            }
        }
    }

    #[test]
    fn frames_that_are_no_objects_are_left_alone() {
        let mappings = SourceMappings {
            pack: Some(Default::default()),
            ..Default::default()
        };
        let mut frames = serde_json::json!(["native", 3, null, {"filename": "scripts/a.js"}]);
        mappings.frames(&mut frames);
        assert_eq!(
            frames,
            serde_json::json!(["native", 3, null, {"filename": "scripts/a.js", "unmapped": true}])
        );
    }

    #[test]
    fn breakpoints_on_the_last_possible_lines_do_not_overflow() {
        let mut mappings = SourceMappings::default();
        mappings
            .index
            .entry("BP/scripts/main.ts".into())
            .or_default()
            .entry(1)
            .or_default();
        for line in [u32::MAX, u32::MAX - 1] {
            assert!(mappings.bind("BP/scripts/main.ts", line).is_none());
        }
    }
}

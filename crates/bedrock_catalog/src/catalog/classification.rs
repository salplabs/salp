//! Path classification, definitions, and embedded-language rules.

use super::*;
use salp_project_config::extension::{is_manifest_path, EXTENSION_ROOT};

/// A path match, or the pack and extension constraints for content detection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileClassification<'a> {
    Definition(&'a str),
    JsonContent {
        pack_type: Option<&'static str>,
        jsonc: bool,
        scoped: Option<(&'a str, &'a [String])>,
    },
    Unknown,
}

/// The file type of an extension's manifest.
const EXTENSION_MANIFEST: &str = "salpExtensionManifest";

/// Whether a project-relative path is below the folder of the extensions.
fn in_extension(path: &str) -> bool {
    path.strip_prefix(EXTENSION_ROOT)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// Candidate definitions grouped by pack and extension in catalog priority order.
#[derive(Debug)]
pub(super) struct ClassificationCandidates {
    unscoped: ExtensionCandidates,
    packs: BTreeMap<String, ExtensionCandidates>,
    undeclared_pack: ExtensionCandidates,
}

#[derive(Debug)]
struct ExtensionCandidates {
    extensions: BTreeMap<String, Vec<usize>>,
    any: Vec<usize>,
}

impl ClassificationCandidates {
    pub(super) fn new(definitions: &[Definition]) -> Self {
        let packs = definitions
            .iter()
            .flat_map(|definition| definition.pack_types.iter().map(String::as_str))
            .collect::<std::collections::BTreeSet<_>>();
        Self {
            unscoped: ExtensionCandidates::new(definitions, |_| true),
            packs: packs
                .into_iter()
                .map(|pack| {
                    let candidates = ExtensionCandidates::new(definitions, |definition| {
                        definition.pack_types.is_empty()
                            || definition.pack_types.iter().any(|kind| kind == pack)
                    });
                    (pack.to_owned(), candidates)
                })
                .collect(),
            undeclared_pack: ExtensionCandidates::new(definitions, |definition| {
                definition.pack_types.is_empty()
            }),
        }
    }

    fn get(&self, pack_type: Option<&str>, extension: &str) -> &[usize] {
        let candidates = match pack_type {
            Some(pack_type) => self.packs.get(pack_type).unwrap_or(&self.undeclared_pack),
            None => &self.unscoped,
        };
        let extension = if extension.bytes().any(|byte| byte.is_ascii_uppercase()) {
            std::borrow::Cow::Owned(extension.to_ascii_lowercase())
        } else {
            std::borrow::Cow::Borrowed(extension)
        };
        candidates
            .extensions
            .get(extension.as_ref())
            .unwrap_or(&candidates.any)
    }
}

impl ExtensionCandidates {
    fn new(definitions: &[Definition], in_pack: impl Fn(&Definition) -> bool) -> Self {
        let definitions: Vec<_> = definitions
            .iter()
            .enumerate()
            .filter(|(_, definition)| in_pack(definition))
            .collect();
        let mut extensions: std::collections::BTreeSet<_> = definitions
            .iter()
            .flat_map(|(_, definition)| &definition.extensions)
            .map(|extension| {
                extension
                    .strip_prefix('.')
                    .unwrap_or(extension)
                    .to_ascii_lowercase()
            })
            .collect();
        if extensions.contains("json") {
            extensions.insert("jsonc".into());
        }
        Self {
            extensions: extensions
                .into_iter()
                .map(|extension| {
                    let candidates = definitions
                        .iter()
                        .filter_map(|&(index, definition)| {
                            (definition.extensions.is_empty()
                                || definition
                                    .extensions
                                    .iter()
                                    .any(|allowed| extension_matches(&extension, allowed)))
                            .then_some(index)
                        })
                        .collect();
                    (extension, candidates)
                })
                .collect(),
            any: definitions
                .iter()
                .filter_map(|&(index, definition)| {
                    definition.extensions.is_empty().then_some(index)
                })
                .collect(),
        }
    }
}

impl BedrockCatalog {
    /// Bind file classification to configured project-relative pack roots.
    /// `project_root` is the decoded filesystem path, or empty for relative paths.
    pub fn with_pack_roots(&self, project_root: String, roots: crate::PackRoots) -> Self {
        let mut catalog = self.clone();
        catalog.classification_roots = Some(Arc::new((project_root, roots)));
        catalog
    }

    /// Classify a project-relative path using its configured pack ownership.
    pub fn classify_with_pack_roots(
        &self,
        path: &str,
        source: &str,
        roots: &crate::PackRoots,
    ) -> Option<&str> {
        self.classify_source(self.classify_pack_path(path, roots), source)
    }

    /// Classify a project's path without reading its content.
    pub fn classify_pack_path(
        &self,
        path: &str,
        roots: &crate::PackRoots,
    ) -> FileClassification<'_> {
        // An extension belongs to no pack, also if a pack is the whole project.
        let path = path.strip_prefix("./").unwrap_or(path);
        if in_extension(&crate::projection::forward_slashes(path)) {
            return self.classify_path(path);
        }
        let (routed, owned) = roots.classification_route(path);
        let mut classification = self.classify_path(&routed);
        if let FileClassification::JsonContent { scoped, .. } = &mut classification {
            // Outside configured packs only unrestricted content guesses apply.
            if !owned && *roots != crate::PackRoots::default() {
                *scoped = None;
            }
        }
        classification
    }

    /// Identify a Bedrock file definition from its path or external JSON content.
    ///
    /// Mirrors bridge-core [`FileType.get`](https://github.com/bridge-core/mc-project-core/blob/main/src/FileType.ts):
    /// path + optional extension, then `detect.scope` (prefix) when present,
    /// otherwise `detect.matcher` globs. When no path matches, external JSON
    /// files use the definition's `detect.fileContent` hints, mirroring bridge
    /// `guessFolder`. A recognized pack path always takes precedence.
    ///
    /// Without configured pack roots, ownership is approximated with vendored
    /// default pack folders from `detect.packType`,
    /// and when several definitions match different path suffixes the longest
    /// candidate wins (so `models/entity/…` is not stolen by `entity/`).
    pub fn classify(&self, path: &str, source: &str) -> Option<&str> {
        self.classify_source(self.classify_scoped_path(path), source)
    }

    fn classify_source<'a>(
        &'a self,
        path: FileClassification<'a>,
        source: &str,
    ) -> Option<&'a str> {
        self.classify_with_content(path, || Some(salp_json::JsonDocument::parse(source)))
    }

    /// Resolve a path classification lazily. Scoped hints can recognize
    /// a partial object while editing. External guesses require strict JSON.
    pub fn classify_with_content<'a, D: std::borrow::Borrow<salp_json::JsonDocument>>(
        &'a self,
        path: FileClassification<'a>,
        document: impl FnOnce() -> Option<D>,
    ) -> Option<&'a str> {
        match path {
            FileClassification::Definition(id) => Some(id),
            FileClassification::JsonContent {
                pack_type,
                jsonc,
                scoped,
            } => {
                let document = document()?;
                let document = document.borrow();
                if !document.is_strict() {
                    return scoped_definition(scoped, document.root()?);
                }
                self.classify_content(pack_type, jsonc, scoped, document.root()?)
            }
            FileClassification::Unknown => None,
        }
    }

    /// Classify an output path using an already parsed semantic document.
    pub fn classify_projected(
        &self,
        path: &str,
        root: Option<salp_json::JsonNode<'_>>,
    ) -> Option<&str> {
        match self.classify_scoped_path(path) {
            FileClassification::Definition(id) => Some(id),
            FileClassification::JsonContent {
                pack_type,
                jsonc,
                scoped,
            } => self.classify_content(pack_type, jsonc, scoped, root?),
            FileClassification::Unknown => None,
        }
    }

    /// Reuse the validating parse and the immutable bundled classification
    /// tables. Formatting also accepts trailing commas.
    pub fn formatting_languages<'v>(
        path: &str,
        root: Option<impl salp_json::JsonRead<'v>>,
        definition: Option<&str>,
    ) -> Option<EmbeddedLanguages> {
        let catalog = Self::bundled_ref().ok()?;
        let id = definition.or_else(|| match catalog.classify_scoped_path(path) {
            FileClassification::Definition(id) => Some(id),
            FileClassification::JsonContent {
                pack_type,
                jsonc,
                scoped,
            } => catalog.classify_content(pack_type, jsonc, scoped, root?),
            FileClassification::Unknown => None,
        })?;
        catalog
            .embedded_languages(id)
            .ok()
            .filter(|rules| !rules.is_empty())
    }

    fn classify_scoped_path(&self, path: &str) -> FileClassification<'_> {
        if let Some(scope) = &self.classification_roots {
            let (root, roots) = scope.as_ref();
            let normalized = crate::projection::forward_slashes(path);
            let relative = if root.is_empty()
                || (!normalized.starts_with('/')
                    && !normalized.contains("://")
                    && normalized.as_bytes().get(1) != Some(&b':'))
            {
                Some(normalized.as_ref())
            } else {
                normalized
                    .strip_prefix(root.trim_end_matches('/'))
                    .and_then(|path| path.strip_prefix('/'))
            };
            if let Some(relative) = relative {
                return self.classify_pack_path(relative, roots);
            }
        }
        self.classify_path(path)
    }

    fn classify_path(&self, path: &str) -> FileClassification<'_> {
        let path = crate::projection::forward_slashes(path);
        let mut path = path.as_ref();
        while let Some(relative) = path.strip_prefix("./") {
            path = relative;
        }
        let basename = path.rsplit('/').next().unwrap_or(path);
        let Some(extension) = file_extension(path) else {
            return FileClassification::Unknown;
        };
        // An extension is laid out as it likes: a folder `entities` in it
        // holds no entities. Only its manifest is of a known type.
        if in_extension(path) {
            return self
                .definitions
                .iter()
                .find(|definition| definition.id == EXTENSION_MANIFEST && is_manifest_path(path))
                .map_or(FileClassification::Unknown, |definition| {
                    FileClassification::Definition(&definition.id)
                });
        }
        // LSP clients send absolute file URIs, while bridge's definitions are
        // expressed relative to a behavior/resource pack (for example,
        // `entities/zombie.json`). Try every path suffix so that the matching
        // remains independent of where the workspace is checked out.
        // Keep the normalized JSONC path alive so all candidates can borrow
        // their suffixes instead of copying each remaining path segment.
        let normalized = path
            .ends_with(".jsonc")
            .then(|| path.trim_end_matches(".jsonc").to_owned() + ".json");
        // Paths are a few folders deep: the suffixes fit on the stack.
        let mut path_candidates = smallvec::SmallVec::<[&str; 16]>::new();
        path_candidates.push(path);
        path_candidates.extend(path.match_indices('/').map(|(index, _)| &path[index + 1..]));
        // JSONC is a source-format variant of Bedrock JSON. The bundled
        // definitions use `.json` matchers, so test a normalized candidate.
        if let Some(normalized) = normalized.as_deref() {
            path_candidates.push(normalized);
            path_candidates.extend(
                normalized
                    .match_indices('/')
                    .map(|(index, _)| &normalized[index + 1..]),
            );
        }
        let explicit_pack = path_candidates.iter().copied().find_map(|candidate| {
            let (folder, relative) = candidate.split_once('/')?;
            salp_bedrock_data::pack_type_for_default_path(folder)
                .ok()
                .flatten()
                .map(|kind| (kind, relative))
        });
        let explicit_pack_type = explicit_pack.map(|(kind, _)| kind);
        if let Some((_, relative)) = explicit_pack.as_ref() {
            // A subpack (`RP/subpacks/<name>/…`) mirrors its pack's layout, so
            // its own root is a pack-relative anchor as well.
            let subpack_relative = relative
                .strip_prefix("subpacks/")
                .and_then(|rest| rest.split_once('/'))
                .map(|(_, path)| path);
            let anchored = |candidate: &str, relative: &str| {
                candidate == relative
                    || relative
                        .strip_suffix(".jsonc")
                        .is_some_and(|stem| candidate.strip_suffix(".json") == Some(stem))
            };
            path_candidates.retain(|candidate| {
                anchored(candidate, relative)
                    || subpack_relative.is_some_and(|relative| anchored(candidate, relative))
            });
        }
        let mut best: Option<(&str, usize, bool)> = None;
        let mut scoped_content = None;
        for &index in self
            .classification_candidates
            .get(explicit_pack_type, extension)
        {
            let definition = &self.definitions[index];
            // `!scripts/**` must exclude every suffix, not only the full path.
            // Otherwise `**/*` outranks a `scripts/` scope on paths that are
            // longer than `BP/scripts/…`.
            if definition
                .negative_matchers
                .as_ref()
                .is_some_and(|negative| {
                    path_candidates
                        .iter()
                        .any(|candidate| negative.is_match(candidate))
                })
            {
                continue;
            }
            let scoped = !definition.scope_prefixes.is_empty();
            let matched_len = if scoped {
                // Bridge: when scope is set, classify by prefix only (matcher ignored).
                path_candidates
                    .iter()
                    .filter(|candidate| {
                        definition
                            .scope_prefixes
                            .iter()
                            .any(|needle| candidate.starts_with(needle.as_str()))
                    })
                    .map(|candidate| candidate.len())
                    .max()
            } else {
                let Some(matchers) = definition.matchers.as_ref() else {
                    continue;
                };
                path_candidates
                    .iter()
                    .filter(|candidate| matchers.is_match(candidate))
                    .map(|candidate| candidate.len())
                    .max()
                    .or_else(|| matchers.is_match(basename).then_some(basename.len()))
            };
            let Some(len) = matched_len else {
                continue;
            };
            // A conditional match must never displace a specific path match.
            if !definition.path_content.is_empty() {
                scoped_content
                    .get_or_insert((definition.id.as_str(), definition.path_content.as_slice()));
                continue;
            }
            // Prefer longer path matches. On ties prefer scoped definitions over
            // catch-all matcher-only types, then keep the earlier definition
            // (manifest is sorted first). Negated matchers are applied above.
            if best.is_none_or(|(_, best_len, best_scoped)| {
                len > best_len || (len == best_len && scoped && !best_scoped)
            }) {
                best = Some((definition.id.as_str(), len, scoped));
            }
        }
        if let Some((id, _, _)) = best {
            FileClassification::Definition(id)
        } else if extension_matches(extension, ".json") {
            FileClassification::JsonContent {
                pack_type: explicit_pack_type,
                jsonc: extension.eq_ignore_ascii_case("jsonc"),
                scoped: scoped_content,
            }
        } else {
            FileClassification::Unknown
        }
    }

    fn classify_content<'a, 'v>(
        &'a self,
        pack_type: Option<&str>,
        jsonc: bool,
        scoped: Option<(&'a str, &'a [String])>,
        root: impl salp_json::JsonRead<'v>,
    ) -> Option<&'a str> {
        if let Some(id) = scoped_definition(scoped, root) {
            return Some(id);
        }
        let extension = if jsonc { "jsonc" } else { "json" };
        // A miss in an arena object scans all its members. One pass over
        // wide roots rules out most detection paths before any such scan.
        // Collisions only cost an ordinary lookup. Wildcards always pass.
        let mut keys = u64::MAX;
        if salp_json::JsonRead::object_len(root).is_some_and(|len| len >= 16) {
            keys = salp_json::JsonRead::keys(root).fold(0, |bits, key| bits | key_bit(key));
        }
        self.classification_candidates
            .get(pack_type, extension)
            .iter()
            .map(|&index| &self.definitions[index])
            .find(|definition| {
                definition.content_paths.iter().any(|pattern| {
                    if keys != u64::MAX {
                        let first = pattern.split('/').next().unwrap_or_default();
                        if first != "*" && keys & key_bit(first) == 0 {
                            return false;
                        }
                    }
                    has_content_path(root, pattern)
                })
            })
            .map(|definition| definition.id.as_str())
    }

    /// The `detect.fileExtensions` of a file definition (`.mcstructure`);
    /// empty when it names none or is unknown.
    pub fn file_extensions(&self, definition_id: &str) -> &[String] {
        self.definitions
            .iter()
            .find(|definition| definition.id == definition_id)
            .map_or(&[], |definition| definition.extensions.as_slice())
    }

    /// Whether an identifier names a bundled file definition rather than a
    /// standalone schema reference.
    pub fn has_definition(&self, definition_id: &str) -> bool {
        self.definitions
            .iter()
            .any(|definition| definition.id == definition_id)
    }

    /// Explicit feature roots in JSON-declared priority order.
    /// Shared catalog documents participate only through authored references.
    pub fn pack_spider_seed_types(&self) -> Vec<String> {
        let mut seeds: Vec<_> = self
            .file_type_meta
            .iter()
            .filter(|(_, meta)| meta.pack_spider_seed && meta.lightning_cache.is_some())
            .collect();
        seeds.sort_by_key(|(id, meta)| (meta.pack_spider_seed_priority.unwrap_or(u32::MAX), *id));
        seeds.into_iter().map(|(id, _)| id.clone()).collect()
    }

    /// Whether a file type is a shared file (`blocks.json`, a texture atlas,
    /// ...) that features add records to rather than own.
    pub fn is_shared_file_type(&self, file_type: &str) -> bool {
        self.file_type_meta
            .get(file_type)
            .is_some_and(|meta| meta.shared)
    }

    /// How features rooted at a file type are duplicated, if they can be.
    pub fn duplication(&self, file_type: &str) -> Option<&FeatureDuplication> {
        self.file_type_meta
            .get(file_type)
            .and_then(|meta| meta.duplicate.as_ref())
    }

    /// Declarative lightning-cache instruction filename for a file type (`entity.json`, `function.json`).
    pub fn lightning_cache_file(&self, file_type: &str) -> Option<&str> {
        self.file_type_meta
            .get(file_type)
            .and_then(|meta| meta.lightning_cache.as_deref())
    }

    /// Every file type with a lightning-cache instruction file, as
    /// `(file type, file name)` in id order.
    pub fn lightning_cache_files(&self) -> impl Iterator<Item = (&str, &str)> {
        self.file_type_meta
            .iter()
            .filter_map(|(id, meta)| Some((id.as_str(), meta.lightning_cache.as_deref()?)))
    }

    /// Which kinds of files a feature with this file includes.
    pub fn feature_membership(&self, file_type: &str) -> Option<&FeatureMembership> {
        self.file_type_meta.get(file_type).map(|meta| &meta.feature)
    }

    /// Which strings of `definition_id`'s files hold Molang or mcfunction:
    /// its compiled automaton, read in place from the bundle.
    pub fn embedded_languages(
        &self,
        definition_id: &str,
    ) -> Result<EmbeddedLanguages, BedrockSchemaError> {
        // Test catalogs compile over their overrides.
        #[cfg(test)]
        if !self.schemas.overrides.is_empty() {
            if let Some(languages) = self.embedded_overrides.lock().unwrap().get(definition_id) {
                return Ok(languages.clone());
            }
            let mut rules = super::embedded_languages::RuleTable::default();
            let automaton = self.compile_definition_languages(definition_id, &mut rules)?;
            let automata = BTreeMap::from([(definition_id.to_owned(), automaton)]);
            let languages = Arc::new(rules.into_set(&automata)).languages(definition_id)?;
            self.embedded_overrides
                .lock()
                .unwrap()
                .insert(definition_id.to_owned(), languages.clone());
            return Ok(languages);
        }
        crate::compiled::embedded_languages()?.languages(definition_id)
    }

    /// Return the pinned bridge-core mcfunction command schema source (JSONC).
    pub fn mcfunction_command_data() -> Result<Arc<str>, BedrockSchemaError> {
        static TEXT: OnceLock<Result<Arc<str>, BedrockSchemaError>> = OnceLock::new();
        if let Some(text) = TEXT.get() {
            return text.clone();
        }
        let data = salp_bedrock_data::BedrockDataHandle::current()?;
        TEXT.get_or_init(|| {
            data.text("language/mcfunction/main.json")
                .map_err(Into::into)
        })
        .clone()
    }

    /// Values from an authored schema using the existing project's index snapshot.
    pub fn values_for_schema_reference(
        &self,
        reference: &str,
        context: &crate::BedrockSchemaContext,
    ) -> Vec<String> {
        let catalog = Self {
            schemas: self.schemas.with_context(Arc::new(context.clone())),
            ..self.clone()
        };
        let Some((schema_key, pointer)) = normalize_schema_reference(reference) else {
            return Vec::new();
        };
        let Ok(schema) = catalog.schemas.get(&schema_key) else {
            return Vec::new();
        };
        let node = pointer
            .as_deref()
            .and_then(|pointer| schema.pointer(pointer))
            .unwrap_or(schema);
        collect_enum_values(&catalog, &schema_key, node, 0)
    }

    /// The lists behind [`Self::values_for_schema_reference`], for testing or
    /// scanning values without materializing their union.
    pub fn schema_reference_values(
        &self,
        reference: &str,
        context: &crate::BedrockSchemaContext,
    ) -> SchemaReferenceValues {
        // Validation asks once per command argument; the projected catalog
        // and its value lists depend only on the context.
        context.schema_values(self.schemas.identity(), reference, || {
            let catalog = Self {
                schemas: self.schemas.with_context(Arc::new(context.clone())),
                ..self.clone()
            };
            let mut lists = Vec::new();
            if let Some((schema_key, pointer)) = normalize_schema_reference(reference) {
                if let Ok(schema) = catalog.schemas.get(&schema_key) {
                    let node = pointer
                        .as_deref()
                        .and_then(|pointer| schema.pointer(pointer))
                        .unwrap_or(schema);
                    collect_value_lists(&catalog, &schema_key, node, 0, &mut lists);
                }
            }
            SchemaReferenceValues {
                lists: lists.into(),
            }
        })
    }

    /// [`Self::values_for_schema_reference`] plus the display detail of each
    /// lightning-backed value: `Label · path` for a unique definition,
    /// `Family · N behaviors` for a shared membership.
    pub fn described_values_for_schema_reference(
        &self,
        reference: &str,
        context: &crate::BedrockSchemaContext,
    ) -> Vec<(String, Option<String>)> {
        let catalog = Self {
            schemas: self.schemas.with_context(Arc::new(context.clone())),
            ..self.clone()
        };
        let Some((schema_key, pointer)) = normalize_schema_reference(reference) else {
            return Vec::new();
        };
        let Ok(schema) = catalog.schemas.get(&schema_key) else {
            return Vec::new();
        };
        let node = pointer
            .as_deref()
            .and_then(|pointer| schema.pointer(pointer))
            .unwrap_or(schema);
        let mut descriptions = BTreeMap::new();
        collect_value_descriptions(&catalog, &schema_key, node, 0, &mut descriptions);
        collect_enum_values(&catalog, &schema_key, node, 0)
            .into_iter()
            .map(|value| {
                let detail = descriptions.get(&value).cloned();
                (value, detail)
            })
            .collect()
    }

    /// Values of one `x-salp-reference` query with their display detail, for
    /// consumers that declare a query directly instead of naming a schema.
    pub fn described_reference_values(
        &self,
        query: &crate::IndexQuery,
        context: &crate::BedrockSchemaContext,
    ) -> Vec<(String, Option<String>)> {
        let values = context.recorded_reference_set(query);
        if values.is_empty() {
            return Vec::new();
        }
        let descriptions = context.reference_set_descriptions(
            query,
            &|kind| self.feature_label(kind).to_owned(),
            &|kind| self.feature_unit(kind).to_ascii_lowercase(),
        );
        values
            .iter()
            .map(|value| (value.clone(), descriptions.get(value).cloned()))
            .collect()
    }

    /// The `x-salp-reference` queries an authored schema reaches through
    /// `anyOf`/`oneOf`/`allOf` and `$ref`, for hover and navigation of command
    /// arguments that name a shared reference schema.
    pub fn reference_queries_for_schema_reference(
        &self,
        reference: &str,
    ) -> Vec<crate::IndexQuery> {
        let Some((schema_key, pointer)) = normalize_schema_reference(reference) else {
            return Vec::new();
        };
        let Ok(schema) = self.schemas.raw(&schema_key) else {
            return Vec::new();
        };
        let node = pointer
            .as_deref()
            .and_then(|pointer| schema.pointer(pointer))
            .unwrap_or(schema);
        let mut queries = Vec::new();
        collect_reference_queries(self, &schema_key, node, 0, &mut queries);
        queries
    }

    /// Hover markdown for `value` of a lightning- or path-backed reference.
    /// One defining file gives an identity card; several give a membership
    /// list. `file_uri` turns a project path into a link target.
    pub fn reference_hover(
        &self,
        queries: &[crate::IndexQuery],
        value: &str,
        context: &crate::BedrockSchemaContext,
        file_uri: &dyn Fn(&str) -> Option<String>,
    ) -> Option<String> {
        const LIST_LIMIT: usize = 8;
        let mut paths: Vec<String> = Vec::new();
        let mut primary: Option<&crate::IndexQuery> = None;
        for query in queries {
            let defining = context.defining_paths(query, value);
            if defining.is_empty() {
                continue;
            }
            primary.get_or_insert(query);
            for path in defining {
                if !paths.contains(&path) {
                    paths.push(path);
                }
            }
        }
        let primary = primary?;
        let kind = primary.kind.as_str();
        let docs_url = self.feature_docs_url(kind);
        let total = paths.len();
        let identity_label = if kind.is_empty() {
            "File".to_owned()
        } else if primary.key.is_empty() || primary.key == "identifier" {
            self.feature_label(kind).to_owned()
        } else {
            crate::humanize_cache_key(&primary.key)
        };
        let membership_key = if primary.key.is_empty() {
            if kind.is_empty() {
                "Reference".to_owned()
            } else {
                self.feature_label(kind).to_owned()
            }
        } else {
            crate::humanize_cache_key(&primary.key)
        };
        let unit = if kind.is_empty() {
            "files".to_owned()
        } else {
            self.feature_unit(kind).to_ascii_lowercase()
        };
        let targets: Vec<_> = paths
            .into_iter()
            .take(LIST_LIMIT)
            .map(|path| {
                let uri = file_uri(&path).unwrap_or_default();
                crate::ReferenceHoverTarget::from_path(path, uri)
            })
            .collect();
        crate::format_reference_hover(
            value,
            &identity_label,
            &membership_key,
            &unit,
            &targets,
            total,
            docs_url,
        )
    }

    #[cfg(any(test, feature = "compile"))]
    /// One dependency walk serves both embedded languages for a root schema.
    pub(super) fn embedded_reachable_schemas(
        &self,
        root_schema: &str,
    ) -> Result<Arc<EmbeddedReachableSchemas>, BedrockSchemaError> {
        if let Some(reachable) = self
            .embedded_reachable
            .lock()
            .expect("embedded reachability cache lock poisoned")
            .get(root_schema)
        {
            return Ok(Arc::clone(reachable));
        }
        let mut pending = vec![root_schema.to_owned()];
        let mut visited = BTreeSet::new();
        let mut reverse_dependencies = BTreeMap::<String, BTreeSet<String>>::new();
        let mut direct_markers: [Vec<String>; 2] = Default::default();

        while let Some(schema_key) = pending.pop() {
            if !visited.insert(schema_key.clone()) {
                continue;
            }
            // Embedded markers are authored on immutable schemas; completion
            // projections do not determine their locations or options.
            let schema = self.schemas.raw(&schema_key)?;
            let mut dependencies = BTreeSet::new();
            let mut markers = [false; 2];
            collect_embedded_schema_dependencies(
                schema,
                &schema_key,
                &mut dependencies,
                &mut markers,
            );
            for (language, marked) in markers.into_iter().enumerate() {
                if marked {
                    direct_markers[language].push(schema_key.clone());
                }
            }
            for dependency in dependencies {
                reverse_dependencies
                    .entry(dependency.clone())
                    .or_default()
                    .insert(schema_key.clone());
                pending.push(dependency);
            }
        }

        let reachable = Arc::new(EmbeddedReachableSchemas(direct_markers.map(
            |mut pending| {
                let mut reachable = BTreeSet::new();
                while let Some(schema_key) = pending.pop() {
                    if !reachable.insert(schema_key.clone()) {
                        continue;
                    }
                    if let Some(parents) = reverse_dependencies.get(&schema_key) {
                        pending.extend(parents.iter().cloned());
                    }
                }
                reachable
            },
        )));
        self.embedded_reachable
            .lock()
            .expect("embedded reachability cache lock poisoned")
            .insert(root_schema.to_owned(), Arc::clone(&reachable));
        Ok(reachable)
    }
}

fn key_bit(key: &str) -> u64 {
    let first = key.as_bytes().first().copied().unwrap_or_default();
    1 << ((usize::from(first) ^ key.len()) & 63)
}

/// File-definition paths use `/` segments and `*` for any object key or array item.
fn has_content_path<'v, V: salp_json::JsonRead<'v>>(value: V, pattern: &str) -> bool {
    let (segment, remaining) = pattern
        .split_once('/')
        .map_or((pattern, None), |(segment, remaining)| {
            (segment, Some(remaining))
        });
    let matches = |child: V| remaining.is_none_or(|path| has_content_path(child, path));
    if segment == "*" {
        value.entries().any(|(_, v)| matches(v)) || value.elements().any(matches)
    } else {
        value.get(segment).is_some_and(matches)
    }
}

// Offer the first property in a new object. Once populated, use the keys
// alone so malformed values still receive schema diagnostics.
fn scoped_definition<'a, 'v>(
    scoped: Option<(&'a str, &'a [String])>,
    root: impl salp_json::JsonRead<'v>,
) -> Option<&'a str> {
    let (id, paths) = scoped?;
    (root.object_len() == Some(0) || paths.iter().any(|path| has_content_path(root, path)))
        .then_some(id)
}

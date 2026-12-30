//! mcfunction language service integration for Salp LSP.

use std::sync::{Arc, OnceLock};

use salp_bedrock::BedrockProjectIndex;
use salp_bedrock_catalog::{
    BedrockCatalog, BedrockSchemaContext, MissingName, SchemaReferenceValues,
};
use salp_mcfunction::{
    normalize_function_name, CommandCatalog, CommandDocument, CompletionCandidate, MatchResult,
    SchemaValueProvider,
};

type SharedValueLists = Box<[Arc<Vec<String>>]>;

/// Lock-free flat value tables indexed by [`CommandCatalog`]'s dense reference
/// IDs, shared across worker threads analyzing one immutable project snapshot.
pub(crate) struct McfunctionSchemaTable {
    schema_values: Box<[OnceLock<SchemaReferenceValues>]>,
    reference_values: Box<[OnceLock<SharedValueLists>]>,
}

impl McfunctionSchemaTable {
    pub(crate) fn for_catalog(catalog: &CommandCatalog) -> Self {
        Self {
            schema_values: (0..catalog.schema_references().len())
                .map(|_| OnceLock::new())
                .collect(),
            reference_values: (0..catalog.reference_queries().len())
                .map(|_| OnceLock::new())
                .collect(),
        }
    }
}

pub struct LspSchemaValueProvider<'a> {
    catalog: Option<&'a BedrockCatalog>,
    context: Arc<BedrockSchemaContext>,
    has_project_index: bool,
    document_index: Option<&'a CommandDocument>,
    file_uri: Option<FileUri<'a>>,
    schema_table: Option<&'a McfunctionSchemaTable>,
}

/// Maps a project path to the link target shown in reference hovers.
type FileUri<'a> = Box<dyn Fn(&str) -> Option<String> + 'a>;

impl<'a> LspSchemaValueProvider<'a> {
    pub fn new(
        catalog: Option<&'a BedrockCatalog>,
        project_index: Option<Arc<BedrockProjectIndex>>,
    ) -> Self {
        Self::from_project_index(catalog, project_index.as_deref())
    }

    pub fn from_project_index(
        catalog: Option<&'a BedrockCatalog>,
        project_index: Option<&BedrockProjectIndex>,
    ) -> Self {
        Self {
            catalog,
            has_project_index: project_index.is_some(),
            document_index: None,
            file_uri: None,
            schema_table: None,
            context: project_index.map_or_else(
                || Arc::new(BedrockSchemaContext::default()),
                BedrockProjectIndex::schema_context,
            ),
        }
    }

    pub(crate) fn with_schema_table(mut self, table: Option<&'a McfunctionSchemaTable>) -> Self {
        self.schema_table = table;
        self
    }

    /// The spawn eggs Minecraft adds for the project's entities. The item list
    /// has only those of vanilla.
    fn spawn_eggs(&self, reference: &str) -> Vec<String> {
        if !lists_items(reference) || self.catalog.is_none() {
            return Vec::new();
        }
        let entities = salp_bedrock_catalog::IndexQuery {
            kind: "entity".into(),
            key: "identifier".into(),
            ..Default::default()
        };
        self.context
            .shared_reference_values(&entities)
            .iter()
            .filter(|entity| !entity.starts_with("minecraft:"))
            .map(|entity| format!("{entity}{SPAWN_EGG}"))
            .collect()
    }

    /// Whether `value` is the spawn egg of a custom entity that exists, or
    /// that the project may still define.
    fn is_spawn_egg(&self, reference: &str, value: &str) -> bool {
        lists_items(reference)
            && value
                .strip_suffix(SPAWN_EGG)
                .filter(|entity| entity.contains(':') && !entity.starts_with("minecraft:"))
                .is_some_and(|entity| {
                    let entities = reference.replace(ITEMS, "/entity_identifiers");
                    self.catalog_values(&entities).missing(entity).is_none()
                })
    }

    /// Link target for a project path in reference hovers.
    pub fn with_file_uris(mut self, file_uri: impl Fn(&str) -> Option<String> + 'a) -> Self {
        self.file_uri = Some(Box::new(file_uri));
        self
    }

    /// Names defined earlier in the unsaved document for a name-catalog key.
    fn document_names<'k>(&'k self, key: &'k str) -> impl Iterator<Item = &'k str> + 'k {
        let role = matches!(key, "entityTag" | "scoreboardObjective" | "structure").then_some(key);
        self.document_index
            .zip(role)
            .into_iter()
            .flat_map(|(index, role)| {
                index
                    .arguments()
                    .iter()
                    .filter(move |operand| operand.role == role && operand.is_definition)
                    .map(|operand| &*operand.value)
            })
    }

    /// Catalog values of `reference` with their definition detail, plus the
    /// names declared earlier in the unsaved document.
    fn described_values(&self, reference: &str) -> Vec<(String, Option<String>)> {
        let mut values = self
            .catalog
            .map(|catalog| catalog.described_values_for_schema_reference(reference, &self.context))
            .unwrap_or_default();
        let local: Vec<_> = self
            .document_names(name_key(reference))
            .map(str::to_owned)
            .chain(self.spawn_eggs(reference))
            .collect();
        if !local.is_empty() {
            values.extend(local.into_iter().map(|value| (value, None)));
            values.sort_by(|left, right| left.0.cmp(&right.0));
            values.dedup_by(|later, earlier| {
                let same = later.0 == earlier.0;
                if same && earlier.1.is_none() {
                    earlier.1 = later.1.take();
                }
                same
            });
        }
        values
    }

    /// The catalog's lists for `reference`, read in place. Validation asks
    /// about one value per argument, so it must not build the described union.
    fn catalog_values(&self, reference: &str) -> SchemaReferenceValues {
        self.catalog
            .map(|catalog| catalog.schema_reference_values(reference, &self.context))
            .unwrap_or_default()
    }

    fn with_schema_values<R>(
        &self,
        id: Option<u16>,
        reference: &str,
        f: impl FnOnce(&SchemaReferenceValues) -> R,
    ) -> R {
        if let Some(slot) = id.and_then(|id| {
            self.schema_table
                .and_then(|t| t.schema_values.get(id as usize))
        }) {
            let values = slot.get_or_init(|| self.catalog_values(reference));
            return f(values);
        }
        let owned = self.catalog_values(reference);
        f(&owned)
    }

    fn with_reference_lists<R>(
        &self,
        id: Option<u16>,
        queries: &[salp_bedrock_catalog::IndexQuery],
        f: impl FnOnce(&[Arc<Vec<String>>]) -> R,
    ) -> R {
        if let Some(slot) = id.and_then(|id| {
            self.schema_table
                .and_then(|t| t.reference_values.get(id as usize))
        }) {
            let lists = slot.get_or_init(|| {
                queries
                    .iter()
                    .map(|query| self.context.shared_reference_values(query))
                    .collect::<Vec<_>>()
                    .into_boxed_slice()
            });
            return f(lists);
        }
        let lists: Vec<_> = queries
            .iter()
            .map(|query| self.context.shared_reference_values(query))
            .collect();
        f(&lists)
    }

    /// Whether [`SchemaValueProvider::reference_values`] would be nonempty.
    fn has_reference_values(&self, queries: &[salp_bedrock_catalog::IndexQuery]) -> bool {
        self.catalog.is_some()
            && queries.iter().any(|query| {
                !self.context.shared_reference_values(query).is_empty()
                    || self.document_names(&query.key).next().is_some()
            })
    }

    /// Completion and diagnostics must see local declarations before the
    /// debounced project index has incorporated the current editor buffer.
    pub fn with_document_index(mut self, index: &'a CommandDocument) -> Self {
        self.document_index = Some(index);
        self
    }
}

const ITEMS: &str = "/item_identifiers";
const SPAWN_EGG: &str = "_spawn_egg";

fn lists_items(reference: &str) -> bool {
    reference.ends_with(ITEMS)
}

/// The name-catalog key a schema reference's document-local names use.
fn name_key(reference: &str) -> &'static str {
    match reference.rsplit('/').next() {
        Some("scoreboardObjective.json") => "scoreboardObjective",
        Some("entityTag.json") => "entityTag",
        Some("structure_identifiers") => "structure",
        _ => "",
    }
}

fn is_sorted_member(values: &[String], value: &str) -> bool {
    values
        .binary_search_by(|known| known.as_str().cmp(value))
        .is_ok()
}

impl SchemaValueProvider for LspSchemaValueProvider<'_> {
    fn block_states(
        &self,
        block: &str,
    ) -> std::collections::BTreeMap<String, Vec<serde_json::Value>> {
        self.catalog
            .map(|catalog| catalog.block_state_values(block, &self.context))
            .unwrap_or_default()
    }

    fn block_state_domains(
        &self,
        block: &str,
    ) -> Option<std::collections::BTreeMap<String, Vec<serde_json::Value>>> {
        self.catalog
            .and_then(|catalog| catalog.block_state_domains(block, &self.context))
    }

    fn schema_values_are_complete(&self, reference: &str) -> bool {
        match reference.rsplit('/').next() {
            Some("entityTag.json" | "scoreboardObjective.json") => {
                self.catalog.is_some() && self.has_project_index
            }
            _ => !self.catalog_values(reference).is_empty(),
        }
    }

    fn schema_values(&self, reference: &str) -> Vec<String> {
        let mut values = self
            .catalog
            .map(|catalog| catalog.values_for_schema_reference(reference, &self.context))
            .unwrap_or_default();
        let before = values.len();
        values.extend(self.document_names(name_key(reference)).map(str::to_owned));
        values.extend(self.spawn_eggs(reference));
        if values.len() != before {
            values.sort();
            values.dedup();
        }
        values
    }

    fn schema_value_is_known(&self, reference: &str, value: &str) -> bool {
        self.catalog_values(reference).contains(value)
            || self
                .document_names(name_key(reference))
                .any(|name| name == value)
            || self.is_spawn_egg(reference, value)
    }

    fn schema_value_missing(
        &self,
        id: Option<u16>,
        reference: &str,
        value: &str,
    ) -> Option<MissingName> {
        // `/demo\start.mcfunction` names the function `demo/start`.
        let function = reference
            .ends_with("/functions")
            .then(|| normalize_function_name(value));
        let value = function.as_deref().unwrap_or(value);
        let missing = self.with_schema_values(id, reference, |values| values.missing(value))?;
        let local = self
            .document_names(name_key(reference))
            .any(|name| name == value);
        (!local && !self.is_spawn_egg(reference, value)).then_some(missing)
    }

    fn schema_value_match(&self, reference: &str, test: &str) -> Option<MatchResult> {
        self.schema_value_match_id(None, reference, test)
    }

    fn schema_value_match_id(
        &self,
        id: Option<u16>,
        reference: &str,
        test: &str,
    ) -> Option<MatchResult> {
        let key = name_key(reference);
        self.with_schema_values(id, reference, |values| {
            if values.is_empty() && self.document_names(key).next().is_none() {
                return None;
            }
            Some(
                if values.contains(test)
                    || self.document_names(key).any(|name| name == test)
                    || self.is_spawn_egg(reference, test)
                {
                    MatchResult::Full
                } else if values.iter().any(|value| value.contains(test))
                    || self.document_names(key).any(|name| name.contains(test))
                {
                    MatchResult::Partial
                } else if values.missing(test).is_none() {
                    // The project may still define it, as after a failed build.
                    MatchResult::Full
                } else {
                    MatchResult::None
                },
            )
        })
    }

    fn completion_values(&self, reference: &str) -> Vec<CompletionCandidate> {
        self.described_values(reference)
            .into_iter()
            .map(|(label, detail)| candidate(label, detail))
            .collect()
    }

    fn reference_values_are_complete(&self, queries: &[salp_bedrock_catalog::IndexQuery]) -> bool {
        if queries
            .iter()
            .any(|query| matches!(query.key.as_str(), "entityTag" | "scoreboardObjective"))
        {
            return self.catalog.is_some() && self.has_project_index;
        }
        self.has_reference_values(queries)
    }

    fn reference_value_is_known(
        &self,
        queries: &[salp_bedrock_catalog::IndexQuery],
        value: &str,
    ) -> bool {
        self.catalog.is_some()
            && queries.iter().any(|query| {
                is_sorted_member(&self.context.shared_reference_values(query), value)
                    || self.document_names(&query.key).any(|name| name == value)
            })
    }

    fn reference_value_is_unknown_id(
        &self,
        id: Option<u16>,
        queries: &[salp_bedrock_catalog::IndexQuery],
        value: &str,
    ) -> bool {
        if self.catalog.is_none() {
            return false;
        }
        let is_named = queries
            .iter()
            .any(|query| matches!(query.key.as_str(), "entityTag" | "scoreboardObjective"));
        if is_named && !self.has_project_index {
            return false;
        }
        self.with_reference_lists(id, queries, |lists| {
            let complete = is_named
                || lists.iter().zip(queries).any(|(values, query)| {
                    !values.is_empty() || self.document_names(&query.key).next().is_some()
                });
            if !complete {
                return false;
            }
            !lists.iter().zip(queries).any(|(values, query)| {
                is_sorted_member(values, value)
                    || self.document_names(&query.key).any(|name| name == value)
            })
        })
    }

    fn reference_value_match(
        &self,
        queries: &[salp_bedrock_catalog::IndexQuery],
        test: &str,
    ) -> Option<MatchResult> {
        self.reference_value_match_id(None, queries, test)
    }

    fn reference_value_match_id(
        &self,
        id: Option<u16>,
        queries: &[salp_bedrock_catalog::IndexQuery],
        test: &str,
    ) -> Option<MatchResult> {
        self.catalog?;
        self.with_reference_lists(id, queries, |lists| {
            let has_any = lists.iter().zip(queries).any(|(values, query)| {
                !values.is_empty() || self.document_names(&query.key).next().is_some()
            });
            if !has_any {
                return None;
            }
            Some(
                if lists.iter().zip(queries).any(|(values, query)| {
                    is_sorted_member(values, test)
                        || self.document_names(&query.key).any(|name| name == test)
                }) {
                    MatchResult::Full
                } else if lists.iter().zip(queries).any(|(values, query)| {
                    values.iter().any(|value| value.contains(test))
                        || self
                            .document_names(&query.key)
                            .any(|name| name.contains(test))
                }) {
                    MatchResult::Partial
                } else {
                    MatchResult::None
                },
            )
        })
    }

    fn reference_values(&self, queries: &[salp_bedrock_catalog::IndexQuery]) -> Vec<String> {
        if self.catalog.is_none() {
            return Vec::new();
        }
        let mut values = Vec::new();
        for query in queries {
            values.extend(self.context.reference_values(query));
            values.extend(self.document_names(&query.key).map(str::to_owned));
        }
        values.sort();
        values.dedup();
        values
    }

    fn reference_completion_values(
        &self,
        queries: &[salp_bedrock_catalog::IndexQuery],
    ) -> Vec<CompletionCandidate> {
        let Some(catalog) = self.catalog else {
            return Vec::new();
        };
        let mut seen = std::collections::HashSet::new();
        let mut candidates = Vec::new();
        for query in queries {
            for (label, detail) in catalog.described_reference_values(query, &self.context) {
                if seen.insert(label.clone()) {
                    candidates.push(candidate(label, detail));
                }
            }
            for label in self.document_names(&query.key) {
                if seen.insert(label.to_owned()) {
                    candidates.push(candidate(label.to_owned(), None));
                }
            }
        }
        candidates
    }

    fn reference_hover(
        &self,
        schema_reference: Option<&str>,
        queries: &[salp_bedrock_catalog::IndexQuery],
        value: &str,
    ) -> Option<String> {
        let catalog = self.catalog?;
        let derived;
        let queries = match schema_reference {
            Some(reference) => {
                let mut all = catalog.reference_queries_for_schema_reference(reference);
                all.extend_from_slice(queries);
                derived = all;
                derived.as_slice()
            }
            None => queries,
        };
        if queries.is_empty() {
            return None;
        }
        catalog.reference_hover(queries, value, &self.context, &|path| {
            self.file_uri.as_ref().and_then(|file_uri| file_uri(path))
        })
    }
}

fn candidate(label: String, detail: Option<String>) -> CompletionCandidate {
    CompletionCandidate {
        label,
        detail,
        documentation: None,
        kind: Some(lsp_types::CompletionItemKind::CONSTANT),
        insert_text: None,
        insert_text_format: None,
        sort_text: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lsp_types::DiagnosticSeverity;
    use salp_bedrock::BedrockProjectFile;
    use salp_bedrock_catalog::BedrockProjectSettings;
    use salp_mcfunction::McfunctionLanguageService;

    #[test]
    fn project_structures_accept_default_namespace_aliases_and_quoted_names() {
        let source = concat!(
            "structure load example ~ ~ ~\n",
            "structure load \"example\" ~ ~ ~\n",
            "structure load mystructure:example ~ ~ ~\n",
            "structure load demo:house ~ ~ ~\n",
        );
        let catalog = BedrockCatalog::bundled().unwrap();
        let project = project(&[
            ("BP/functions/load.mcfunction", source),
            ("BP/structures/example.mcstructure", ""),
            ("BP/structures/demo/house.mcstructure", ""),
        ]);
        let document = CommandDocument::new(source);
        let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&project))
            .with_document_index(&document);
        let diagnostics = McfunctionLanguageService::default()
            .diagnostics_with_index(source, &document, &provider);
        assert!(diagnostics.is_empty(), "{diagnostics:?}");
    }

    #[test]
    fn legacy_execute_loads_structures_by_quoted_pack_relative_name() {
        let source = concat!(
            "execute @a ~~~ execute @s ~~~ structure load \"village/arch\" ~~~\n",
            "execute @a ~~~ structure load \"village/missing\" ~~~\n",
        );
        let catalog = BedrockCatalog::bundled().unwrap();
        let project = project(&[
            ("BP/functions/build.mcfunction", source),
            ("BP/structures/village/arch.mcstructure", ""),
        ]);
        let document = CommandDocument::new(source);
        let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&project))
            .with_document_index(&document);
        let diagnostics = McfunctionLanguageService::default()
            .with_target_version(Some("1.17.0".into()))
            .diagnostics_with_index(source, &document, &provider);
        assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
        assert_eq!(diagnostics[0].range.start.line, 1, "{diagnostics:?}");
        // The world may hold a structure of that name.
        assert_eq!(diagnostics[0].severity, Some(DiagnosticSeverity::WARNING));
        assert!(diagnostics[0].message.contains("village/missing"));
    }

    #[test]
    fn queued_loot_commands_use_paths_relative_to_the_loot_tables_directory() {
        let source = r#"{
            "format_version": "1.21.0",
            "minecraft:entity": {
                "description": {"identifier": "demo:guard"},
                "events": {
                    "demo:reward": {"queue_command": {"command": [
                        "loot spawn ~ ~ ~ loot \"rewards/guard\"",
                        "loot spawn ~ ~ ~ loot \"rewards/missing\""
                    ]}}
                }
            }
        }"#;
        let catalog = BedrockCatalog::bundled().unwrap();
        let project = project(&[
            ("BP/entities/guard.json", source),
            ("BP/loot_tables/rewards/guard.json", r#"{"pools":[]}"#),
        ]);
        let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&project));
        let diagnostics = McfunctionLanguageService::default().document_diagnostics(
            salp_mcfunction::McfunctionSource::Jsonc {
                source,
                pointer_patterns: &["/minecraft:entity/events/*/queue_command/command/*".into()],
                leading_slash: salp_bedrock_catalog::EmbeddedMcfunctionLeadingSlash::Forbidden,
            },
            &provider,
        );
        assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
        assert!(diagnostics[0].message.contains("rewards/missing"));
    }

    fn project(files: &[(&str, &str)]) -> BedrockProjectIndex {
        BedrockProjectIndex::build(
            BedrockProjectSettings::default(),
            files
                .iter()
                .map(|(path, source)| BedrockProjectFile {
                    path: (*path).into(),
                    source: (*source).into(),
                })
                .collect(),
        )
    }

    #[test]
    fn name_catalog_warns_for_uses_without_declarations() {
        let source = concat!(
            "tag @s remove never_added\n",
            "scoreboard players set @s missing 1\n",
            "scoreboard players add @s missing 1\n",
            "scoreboard players remove @s missing 1\n",
            "scoreboard players reset @s missing\n",
            "scoreboard players test @s missing 0 10\n",
            "scoreboard players random @s missing 0 10\n",
            "scoreboard players operation @s missing += @p also_missing\n",
            "scoreboard objectives remove missing\n",
            "testfor @s[tag=never_added,scores={missing=1}]\n",
        );
        let catalog = BedrockCatalog::bundled().unwrap();
        let project = project(&[("BP/functions/use.mcfunction", source)]);
        let document = CommandDocument::new(source);
        let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&project))
            .with_document_index(&document);
        let diagnostics = McfunctionLanguageService::default()
            .diagnostics_with_index(source, &document, &provider);
        assert_eq!(diagnostics.len(), 12, "{diagnostics:?}");
        assert!(
            diagnostics
                .iter()
                .all(|diagnostic| diagnostic.severity == Some(DiagnosticSeverity::WARNING)),
            "{diagnostics:?}"
        );
        for (line, count) in [
            (0, 1),
            (1, 1),
            (2, 1),
            (3, 1),
            (4, 1),
            (5, 1),
            (6, 1),
            (7, 2),
            (8, 1),
            (9, 2),
        ] {
            assert_eq!(
                diagnostics
                    .iter()
                    .filter(|diagnostic| diagnostic.range.start.line == line)
                    .count(),
                count
            );
        }
    }

    #[test]
    fn name_catalog_accepts_project_and_unsaved_local_declarations() {
        let definitions = "tag @s add project_tag\nscoreboard objectives add project_score dummy\n";
        let source = concat!(
            "tag @s remove project_tag\n",
            "tag @s remove local_tag\n",
            "tag @s remove embedded_tag\n",
            "tag @s remove configured_tag\n",
            "scoreboard players set @s project_score 1\n",
            "scoreboard players operation @s local_score += @p embedded_score\n",
            "scoreboard players set @s configured_score 1\n",
            "execute as @s run tag @s add local_tag\n",
            "execute as @s run scoreboard objectives add local_score dummy\n",
        );
        let mut settings = BedrockProjectSettings::default();
        for (list, name) in [
            ("tags", "configured_*"),
            ("scoreboardObjectives", "configured_score"),
        ] {
            settings
                .declared
                .insert(list.into(), std::collections::BTreeSet::from([name.into()]));
        }
        let embedded = serde_json::json!({"animations":{"animation.demo":{"timeline":{"0.0":[
            "/tag @s add embedded_tag", "/scoreboard objectives add embedded_score dummy",
            "/tag @s remove embedded_typo", "/scoreboard players set @s embedded_typo 1"
        ]}}}})
        .to_string();
        let project = BedrockProjectIndex::build(
            settings,
            vec![
                BedrockProjectFile {
                    path: "BP/functions/init.mcfunction".into(),
                    source: definitions.into(),
                },
                BedrockProjectFile {
                    path: "BP/animations/demo.json".into(),
                    source: embedded.into(),
                },
            ],
        );
        let catalog = BedrockCatalog::bundled().unwrap();
        let document = CommandDocument::new(source);
        let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&project))
            .with_document_index(&document);
        let diagnostics = McfunctionLanguageService::default()
            .diagnostics_with_index(source, &document, &provider);
        assert!(diagnostics.is_empty(), "{diagnostics:?}");
        for reference in ["entityTag.json", "scoreboardObjective.json"] {
            let reference =
                format!("/data/packages/minecraftBedrock/schema/general/reference/{reference}");
            assert!(!provider
                .schema_values(&reference)
                .iter()
                .any(|value| value == "embedded_typo"));
        }
    }

    fn item(identifier: &str) -> String {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:item":{{"description":{{"identifier":"{identifier}"}},"components":{{}}}}}}"#
        )
    }

    #[test]
    fn command_arguments_complete_and_hover_project_references_with_definitions() {
        let source = "give @s demo:ruby";
        let catalog = BedrockCatalog::bundled().unwrap();
        let project = project(&[
            ("BP/items/ruby.json", &item("demo:ruby")),
            ("BP/items/gem.json", &item("demo:gem")),
        ]);
        let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&project))
            .with_file_uris(|path| Some(format!("file:///workspace/{path}")));
        let service = McfunctionLanguageService::default();

        let items = service.completions_with_provider(
            "give @s demo:",
            lsp_types::Position::new(0, 13),
            &provider,
        );
        let ruby = items
            .iter()
            .find(|item| item.label == "demo:ruby")
            .unwrap_or_else(|| panic!("{items:?}"));
        assert_eq!(ruby.detail.as_deref(), Some("Item · BP/items/ruby.json"));

        let hover = service
            .hover_with_provider(source, lsp_types::Position::new(0, 12), &provider)
            .expect("hover");
        let lsp_types::HoverContents::Markup(markup) = hover.contents else {
            panic!("expected markdown markup");
        };
        let markdown = markup.value;
        assert!(markdown.contains("`demo:ruby`"), "{markdown}");
        assert!(
            markdown.contains("[Go to file](file:///workspace/BP/items/ruby.json)"),
            "{markdown}"
        );

        // An unknown value keeps the plain argument description.
        let unknown = service
            .hover_with_provider(
                "give @s demo:missing",
                lsp_types::Position::new(0, 14),
                &provider,
            )
            .and_then(|hover| match hover.contents {
                lsp_types::HoverContents::Markup(markup) => Some(markup.value),
                _ => None,
            })
            .unwrap_or_default();
        assert!(!unknown.contains("Go to file"), "{unknown}");
    }

    #[test]
    fn function_arguments_complete_and_hover_like_json_reference_cards() {
        let source = "function demo/start";
        let catalog = BedrockCatalog::bundled().unwrap();
        let project = project(&[("BP/functions/demo/start.mcfunction", "say hi\n")]);
        let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&project))
            .with_file_uris(|path| Some(format!("file:///workspace/{path}")));
        let service = McfunctionLanguageService::default();

        let items = service.completions_with_provider(
            "function demo/",
            lsp_types::Position::new(0, 14),
            &provider,
        );
        let start = items
            .iter()
            .find(|item| item.label == "demo/start")
            .unwrap_or_else(|| panic!("{items:?}"));
        assert_eq!(
            start.detail.as_deref(),
            Some("Function · BP/functions/demo/start.mcfunction")
        );

        let hover = service
            .hover_with_provider(source, lsp_types::Position::new(0, 12), &provider)
            .expect("hover");
        let lsp_types::HoverContents::Markup(markup) = hover.contents else {
            panic!("expected markdown markup");
        };
        let markdown = markup.value;
        assert!(markdown.contains("### Function"), "{markdown}");
        assert!(markdown.contains("`demo/start`"), "{markdown}");
        assert!(
            markdown.contains("[Go to file](file:///workspace/BP/functions/demo/start.mcfunction)"),
            "{markdown}"
        );

        let schedule = service
            .hover_with_provider(
                "schedule clear demo/start",
                lsp_types::Position::new(0, 20),
                &provider,
            )
            .expect("schedule hover");
        let lsp_types::HoverContents::Markup(markup) = schedule.contents else {
            panic!("expected markdown markup");
        };
        assert!(
            markup
                .value
                .contains("[Go to file](file:///workspace/BP/functions/demo/start.mcfunction)"),
            "{}",
            markup.value
        );
    }

    #[test]
    fn tags_and_objectives_are_project_wide_across_embedded_commands() {
        let entity = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:boss"},"events":{"spawn":{"queue_command":{"command":["tag @s add boss_tag","scoreboard objectives add boss_score dummy"]}}}}}"#;
        let controller = r#"{"format_version":"1.10.0","animation_controllers":{"controller.animation.demo":{"states":{"default":{"on_entry":["/tag @s add phase_tag","/scoreboard objectives add phase_score dummy"]}}}}}"#;
        let dialogue = r#"{"format_version":"1.17","minecraft:npc_dialogue":{"scenes":[{"scene_tag":"hello","on_open_commands":["/tag @s add talked_tag","/scoreboard objectives add talked_score dummy"]}]}}"#;
        let function = "tag @s add fn_tag\nscoreboard objectives add fn_score dummy\n";
        let catalog = BedrockCatalog::bundled().unwrap();
        let project = project(&[
            ("BP/entities/boss.json", entity),
            ("BP/animation_controllers/demo.json", controller),
            ("BP/dialogue/hello.json", dialogue),
            ("BP/functions/init.mcfunction", function),
        ]);
        let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&project))
            .with_file_uris(|path| Some(format!("file:///workspace/{path}")));
        let service = McfunctionLanguageService::default();

        let tags = service.completions_with_provider(
            "tag @s remove ",
            lsp_types::Position::new(0, 14),
            &provider,
        );
        for (tag, path) in [
            ("boss_tag", "BP/entities/boss.json"),
            ("phase_tag", "BP/animation_controllers/demo.json"),
            ("talked_tag", "BP/dialogue/hello.json"),
            ("fn_tag", "BP/functions/init.mcfunction"),
        ] {
            let item = tags
                .iter()
                .find(|item| item.label == tag)
                .unwrap_or_else(|| panic!("missing {tag}: {tags:?}"));
            assert!(
                item.detail
                    .as_deref()
                    .is_some_and(|detail| detail.ends_with(path)),
                "{tag}: {:?}",
                item.detail
            );
        }
        let objectives = service.completions_with_provider(
            "scoreboard players set @s ",
            lsp_types::Position::new(0, 26),
            &provider,
        );
        for objective in ["boss_score", "phase_score", "talked_score", "fn_score"] {
            assert!(
                objectives.iter().any(|item| item.label == objective),
                "missing {objective}: {objectives:?}"
            );
        }

        let hover = service
            .hover_with_provider(
                "tag @s remove phase_tag",
                lsp_types::Position::new(0, 18),
                &provider,
            )
            .expect("hover");
        let lsp_types::HoverContents::Markup(lsp_types::MarkupContent {
            kind: lsp_types::MarkupKind::Markdown,
            value: markdown,
        }) = hover.contents
        else {
            panic!("expected markdown");
        };
        assert!(
            markdown.contains("file:///workspace/BP/animation_controllers/demo.json"),
            "{markdown}"
        );
    }

    #[test]
    fn name_catalog_missing_project_index_keeps_partial_names_quiet() {
        let catalog = BedrockCatalog::bundled().unwrap();
        for prefix in [
            "",
            "tag @s add local_tag\nscoreboard objectives add local_score dummy\n",
        ] {
            let source = format!("{prefix}tag @s remove external_tag\nscoreboard players set @s external_score 1\ntestfor @s[tag=external_tag,scores={{external_score=1}}]\n");
            let document = CommandDocument::new(&source);
            let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), None)
                .with_document_index(&document);
            let diagnostics = McfunctionLanguageService::default()
                .diagnostics_with_index(&source, &document, &provider);
            assert!(diagnostics.is_empty(), "{diagnostics:?}");
        }
    }

    #[test]
    fn name_catalog_known_stateless_blocks_reject_unknown_states() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let project = project(&[(
            "BP/blocks/plain.json",
            r#"{"minecraft:block":{"description":{"identifier":"demo:plain"}}}"#,
        )]);
        let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&project));
        assert_eq!(
            provider.block_state_domains("demo:plain"),
            Some(Default::default())
        );
        assert_eq!(provider.block_state_domains("demo:missing"), None);
        let service = McfunctionLanguageService::default();
        for source in [
            "setblock ~ ~ ~ demo:plain[\"demo:typo\"=true]",
            "setblock ~ ~ ~ demo:plain [\"demo:typo\"=true]",
        ] {
            let diagnostics = service.diagnostics_with_provider(source, &provider);
            assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
            assert_eq!(diagnostics[0].severity, Some(DiagnosticSeverity::WARNING));
            assert!(diagnostics[0].message.contains("Unknown block state"));
        }
        assert!(service
            .diagnostics_with_provider("setblock ~ ~ ~ demo:plain[]", &provider)
            .is_empty());
    }

    #[test]
    fn vanilla_block_domains_drive_names_values_and_diagnostics_for_the_preceding_block() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let project = project(&[(
            "BP/blocks/lamp.json",
            r#"{"minecraft:block":{"description":{"identifier":"demo:lamp","states":{"demo:on":[true,false]}}}}"#,
        )]);
        let provider = LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&project));
        let service = McfunctionLanguageService::default();
        for (block, expected, excluded) in [
            ("oak_log", "pillar_axis", "button_pressed_bit"),
            (r#""oak_log""#, "pillar_axis", "button_pressed_bit"),
            (r#""demo:lamp""#, "demo:on", "pillar_axis"),
            (
                "minecraft:acacia_button",
                "button_pressed_bit",
                "pillar_axis",
            ),
        ] {
            for separator in ["", " "] {
                let source = format!("setblock ~ ~ ~ {block}{separator}[");
                let items = service.completions_with_provider(
                    &source,
                    lsp_types::Position::new(0, source.len() as u32),
                    &provider,
                );
                assert!(
                    items.iter().any(|item| item.label == expected),
                    "{source}: {items:?}"
                );
                assert!(
                    !items.iter().any(|item| item.label == excluded),
                    "{source}: {items:?}"
                );
            }
        }
        let source = "setblock ~ ~ ~ acacia_button[\"button_pressed_bit\"=";
        let values = service.completions_with_provider(
            source,
            lsp_types::Position::new(0, source.len() as u32),
            &provider,
        );
        assert!(values.iter().any(|item| item.label == "true"));
        assert!(values.iter().any(|item| item.label == "false"));
        assert!(!values.iter().any(|item| item.label == "\"x\""));
        let source = r#"setblock ~ ~ ~ oak_log ["pilZZ"="x"]"#;
        let start = source.find('"').unwrap() as u32;
        let items = service.completions_with_provider(
            source,
            lsp_types::Position::new(0, start + 4),
            &provider,
        );
        let item = items
            .iter()
            .find(|item| item.label == "pillar_axis")
            .unwrap();
        let Some(lsp_types::CompletionTextEdit::Edit(edit)) = &item.text_edit else {
            panic!("missing replacement")
        };
        assert_eq!(edit.new_text, r#""pillar_axis""#);
        assert_eq!(edit.range.start.character, start);
        assert_eq!(edit.range.end.character, start + 7);
        for (source, expected) in [
            (
                r#"setblock ~ ~ ~ oak_log["open_bit"=true]"#,
                "Unknown block state",
            ),
            (
                r#"setblock ~ ~ ~ "minecraft:oak_log" ["open_bit"=true]"#,
                "Unknown block state",
            ),
            (
                r#"setblock ~ ~ ~ "demo:lamp" ["pillar_axis"="x"]"#,
                "Unknown block state",
            ),
            (
                r#"setblock ~ ~ ~ air ["pillar_axis"="x"]"#,
                "Unknown block state",
            ),
            (
                r#"setblock ~ ~ ~ acacia_button["facing_direction"=99]"#,
                "Unknown value",
            ),
            (
                r#"setblock ~ ~ ~ acacia_button["button_pressed_bit"="true"]"#,
                "Unknown value",
            ),
        ] {
            let diagnostics = service.diagnostics_with_provider(source, &provider);
            assert!(
                diagnostics.iter().any(|d| d.message.contains(expected)),
                "{source}: {diagnostics:?}"
            );
        }
        for source in [
            "setblock ~ ~ ~ oak_log[\"pillar_axis\"=\"x\"]",
            "setblock ~ ~ ~ air[]",
        ] {
            assert!(
                service
                    .diagnostics_with_provider(source, &provider)
                    .is_empty(),
                "{source}"
            );
        }
        assert_eq!(
            provider.block_state_domains("minecraft:salp_nonexistent_test_block"),
            None
        );
    }
}

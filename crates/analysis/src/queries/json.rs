pub use salp_bedrock::index_queries::JsonDiagnosticEntry;

use salp_bedrock_catalog::{BedrockCatalog, BedrockSchemaError};
use salp_molang::ParsedEmbeddedMolang;
use salp_source::SourceFile;
use salp_text::LineIndex;
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct JsonParseView {
    pub syntax_ok: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct JsonIndexView {
    pub token_count: u32,
}

/// Shared parse outcome for one file (single `parse_json_with_tokens` call).
///
/// Public projections ([`json_parse`], [`json_index`], [`json_diagnostics`])
/// read this so incremental invalidation reuses one memoized analysis.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct JsonAnalysisView {
    pub syntax_ok: bool,
    pub diagnostics: Box<[JsonDiagnosticEntry]>,
}

/// One parse → index summary + syntax diagnostics for a JSON/JSONC file.
#[salsa::tracked]
pub fn json_analysis(db: &dyn crate::queries::Db, file: SourceFile) -> JsonAnalysisView {
    let parsed = salp_bedrock::index_queries::parsed_document(db, file);
    JsonAnalysisView {
        syntax_ok: parsed.strict().is_some(),
        diagnostics: parsed.diagnostics.clone(),
    }
}

/// Strict JSONC parse for Bedrock-aligned syntax checking.
#[salsa::tracked]
pub fn json_parse(db: &dyn crate::queries::Db, file: SourceFile) -> JsonParseView {
    let analysis = json_analysis(db, file);
    JsonParseView {
        syntax_ok: analysis.syntax_ok,
    }
}

/// Source index for navigation and completion (matches LSP happy/error paths).
#[salsa::tracked]
pub fn json_index(db: &dyn crate::queries::Db, file: SourceFile) -> JsonIndexView {
    // Reading the count scans the tokens; syntax checks alone do not.
    let parsed = salp_bedrock::index_queries::parsed_document(db, file);
    JsonIndexView {
        token_count: parsed
            .json_index
            .tokens()
            .len()
            .try_into()
            .unwrap_or(u32::MAX),
    }
}

/// Syntax diagnostics for one JSON/JSONC file (schema validation is separate).
#[salsa::tracked]
pub fn json_diagnostics(
    db: &dyn crate::queries::Db,
    file: SourceFile,
) -> Box<[JsonDiagnosticEntry]> {
    json_analysis(db, file).diagnostics.clone()
}

/// Source-derived navigation data. It owns no DB borrows: positions and embedded
/// scripts are deterministic projections of this retained source version.
#[derive(Debug, Clone, salsa::SalsaValue)]
pub(crate) struct JsonNavigationView {
    source: Arc<str>,
    /// The revision's shared parse; embedded scripts are found in it.
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    document: Arc<salp_json::JsonDocument>,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    positions: Arc<OnceLock<LineIndex>>,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    embedded: Arc<Mutex<Option<EmbeddedNavigation>>>,
}

#[derive(Debug)]
struct EmbeddedNavigation {
    languages: salp_bedrock_catalog::EmbeddedLanguages,
    entries: Arc<[ParsedEmbeddedMolang]>,
}

impl PartialEq for JsonNavigationView {
    fn eq(&self, other: &Self) -> bool {
        self.source == other.source
    }
}
impl Eq for JsonNavigationView {}

impl JsonNavigationView {
    pub(crate) fn positions(&self) -> &LineIndex {
        self.positions.get_or_init(|| LineIndex::new(&self.source))
    }

    pub(crate) fn embedded(
        &self,
        db: &dyn crate::queries::Db,
        catalog: &BedrockCatalog,
        definition: &str,
    ) -> Result<Arc<[ParsedEmbeddedMolang]>, BedrockSchemaError> {
        let input = catalog.embedded_languages(definition)?;
        if let Ok(cache) = self.embedded.lock() {
            if let Some(cached) = cache
                .as_ref()
                .filter(|cached| cached.languages.same(&input))
            {
                return Ok(Arc::clone(&cached.entries));
            }
        }
        let entries: Arc<[_]> =
            crate::documents::scan_embedded_molang(&self.document, &input, &|decoded| {
                crate::queries::embedded_molang(db, decoded)
            })
            .into();
        if let Ok(mut cache) = self.embedded.lock() {
            *cache = Some(EmbeddedNavigation {
                languages: input,
                entries: Arc::clone(&entries),
            });
        }
        Ok(entries)
    }
}

#[salsa::tracked]
pub(crate) fn json_navigation(db: &dyn crate::queries::Db, file: SourceFile) -> JsonNavigationView {
    JsonNavigationView {
        source: Arc::clone(file.content(db)),
        document: Arc::clone(&crate::queries::parsed_document(db, file).document),
        positions: Default::default(),
        embedded: Default::default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queries::SalpDatabase;
    use salsa::Setter;

    #[test]
    fn json_queries_increment_on_content_change() {
        let mut db = SalpDatabase::default();
        let file = SourceFile::new(
            &db,
            "pack/manifest.json".into(),
            r#"{"format_version":1}"#.into(),
            false,
        );

        assert!(json_parse(&db, file).syntax_ok);
        assert_eq!(json_index(&db, file).token_count, 5);
        assert!(json_diagnostics(&db, file).is_empty());

        file.set_content(&mut db)
            .to(r#"{"format_version":1"#.into());
        assert!(!json_parse(&db, file).syntax_ok);
        assert_eq!(json_diagnostics(&db, file).len(), 1);
        // Error path still builds a scan index for navigation.
        assert!(json_index(&db, file).token_count > 0);
    }
}

#[cfg(test)]
mod navigation_tests {
    use super::*;
    use crate::queries::SalpDatabase;
    use salsa::Setter;
    use std::sync::Arc;

    #[test]
    fn entity_navigation_retains_scripts_independently_of_the_plan_cache_budget() {
        let db = &mut SalpDatabase::default();
        let source = r#"{"format_version":"1.21.130","minecraft:entity":{"description":{"properties":{"demo:saved":{"type":"bool","default":"q.had_component_group('demo:group')"}}}}}"#;
        let file = SourceFile::new(db, "BP/entities/demo.json".into(), source.into(), false);
        let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().unwrap();
        let view = json_navigation(db, file);
        let first = view.embedded(&*db, &catalog, "entity").unwrap();
        assert_eq!(first.len(), 1);
        assert!(Arc::ptr_eq(
            &first,
            &view.embedded(&*db, &catalog, "entity").unwrap()
        ));
    }

    #[test]
    fn navigation_reuses_embedded_parses_and_keeps_source_and_profiles_isolated() {
        let mut db = SalpDatabase::default();
        let source = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:actor","scripts":{"pre_animation":["q.is_alive"]}}}}"#;
        let file = SourceFile::new(&db, "RP/entity/demo.json".into(), source.into(), false);
        let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().unwrap();
        let first = json_navigation(&db, file).clone();
        let entries = first.embedded(&db, &catalog, "clientEntity").unwrap();
        assert_eq!(entries.len(), 1);
        assert!(Arc::ptr_eq(
            &entries,
            &json_navigation(&db, file)
                .embedded(&db, &catalog, "clientEntity")
                .unwrap()
        ));
        assert!(first.embedded(&db, &catalog, "item").unwrap().is_empty());
        assert_eq!(
            first.embedded(&db, &catalog, "clientEntity").unwrap()[0]
                .embedded
                .decoded,
            "q.is_alive"
        );

        let edited = format!("// 😀\n{}", source.replace("q.is_alive", "q.life_time"));
        file.set_content(&mut db).to(edited.clone().into());
        let next = json_navigation(&db, file);
        let changed = next.embedded(&db, &catalog, "clientEntity").unwrap();
        assert!(!Arc::ptr_eq(&entries, &changed));
        assert_eq!(changed[0].embedded.decoded, "q.life_time");
        assert_eq!(
            first.embedded(&db, &catalog, "clientEntity").unwrap()[0]
                .embedded
                .decoded,
            "q.is_alive"
        );
        assert_eq!(
            next.positions()
                .position(&edited, edited.find("q.life_time").unwrap())
                .line,
            1
        );
        assert_eq!(
            first
                .positions()
                .position(source, source.find("q.is_alive").unwrap())
                .line,
            0
        );
    }
}

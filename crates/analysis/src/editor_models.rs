//! Bounded, revocable editor-model computations. Pending jobs hold no Salsa reader.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use crate::queries::{json_editor_model, JsonEditorModel, JsonEditorModelOptions, SourceFile};

use crate::{analysis::Analysis, batch::LintLease, Language};

pub const MAX_MODEL_POINTERS: usize = 64;
pub const MAX_MODEL_NODES: usize = 8192;
pub const MAX_MODEL_BYTES: usize = 4 * 1024 * 1024;
const MAX_POINTER_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum JsonEditorModelError {
    #[error("editor model requests support at most 64 pointers")]
    TooManyPointers,
    #[error("editor model pointer exceeds 16 KiB")]
    PointerTooLong,
    #[error("editor model exceeds its projection budget; request fewer or narrower pointers")]
    ModelTooLarge,
    #[error("editor model request was cancelled or its source changed")]
    Cancelled,
}

pub struct JsonEditorModelJob {
    lease: Arc<LintLease>,
    uri: String,
    source: Option<crate::documents::DocumentStamp>,
    revision: u64,
    file: Option<SourceFile>,
    pointers: Vec<String>,
    options: JsonEditorModelOptions,
    models: Vec<Option<Arc<JsonEditorModel>>>,
    /// Shapes the client has already. `None` if it did not ask for shapes.
    known: Option<Vec<String>>,
    shapes: Vec<Option<String>>,
    cancelled: Arc<AtomicBool>,
}

/// Models, and a name for the shape of each if the client keeps them.
#[derive(Default)]
pub struct JsonEditorModels {
    pub models: Vec<Option<Arc<JsonEditorModel>>>,
    pub shapes: Vec<Option<String>>,
}

/// Everything of a model that does not say where it is.
#[derive(serde::Serialize)]
struct Shape<'a> {
    file_type: &'a Option<String>,
    properties: &'a [salp_editor_types::BedrockSchemaProperty],
    dynamic_properties: &'a Option<salp_editor_types::BedrockDynamicProperty>,
    valid: bool,
    truncated: bool,
}

struct HashWriter(xxhash_rust::xxh3::Xxh3);

impl std::io::Write for HashWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A name for the shape of a model, or `None` if the model has more to say than its shape.
fn shape_of(model: &JsonEditorModel) -> Option<String> {
    if !model.diagnostics.is_empty() {
        return None;
    }
    let shape = Shape {
        file_type: &model.file_type,
        properties: &model.properties,
        dynamic_properties: &model.dynamic_properties,
        valid: model.valid,
        truncated: model.truncated,
    };
    // Strings are written piece by piece, and hashing larger ones is much faster.
    let mut writer = std::io::BufWriter::new(HashWriter(Default::default()));
    serde_json::to_writer(&mut writer, &shape).ok()?;
    let hasher = writer.into_inner().ok()?.0;
    Some(format!("{:032x}", hasher.digest128()))
}

impl Analysis {
    /// Capture one source generation and divide the request budget across its pointers.
    pub fn prepare_json_editor_models(
        &self,
        uri: &str,
        pointers: Vec<String>,
        recursive: bool,
        skip_validation: bool,
    ) -> Result<JsonEditorModelJob, JsonEditorModelError> {
        if pointers.len() > MAX_MODEL_POINTERS {
            return Err(JsonEditorModelError::TooManyPointers);
        }
        if pointers
            .iter()
            .any(|pointer| pointer.len() > MAX_POINTER_BYTES)
        {
            return Err(JsonEditorModelError::PointerTooLong);
        }
        let count = pointers.len().max(1);
        let source = self
            .document(uri)
            .filter(|document| document.language == Language::Json)
            .map(|document| document.stamp());
        Ok(JsonEditorModelJob {
            lease: self.lease_for_read(Some(uri), false),
            uri: uri.into(),
            revision: self.project_revision(),
            file: source.as_ref().and_then(|_| self.source_file(uri)),
            source,
            pointers,
            options: JsonEditorModelOptions {
                recursive,
                skip_validation,
                max_nodes: MAX_MODEL_NODES / count,
                max_bytes: MAX_MODEL_BYTES / count,
            },
            models: Vec::new(),
            known: None,
            shapes: Vec::new(),
            cancelled: Arc::default(),
        })
    }
}

impl JsonEditorModelJob {
    /// Name the shapes, and leave out the models whose shapes the client has. Many places of a
    /// file have the same shape, and an edit rarely changes any of them.
    pub fn without_known(mut self, known: Option<Vec<String>>) -> Self {
        self.known = known;
        self
    }

    pub fn cancellation(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancelled)
    }

    /// Compute at most one bounded pointer, releasing the reader before the host yields.
    /// Returns false when all pointers have been computed.
    pub fn run_next(&mut self) -> Result<bool, JsonEditorModelError> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(JsonEditorModelError::Cancelled);
        }
        if self.models.len() == self.pointers.len() {
            return Ok(false);
        }
        let context = self
            .lease
            .checkout()
            .ok_or(JsonEditorModelError::Cancelled)?;
        let model = match (self.file, &self.source, context.catalog) {
            (Some(file), Some(_), Some(catalog)) => {
                let pointer = self.pointers[self.models.len()].clone();
                salsa::Cancelled::catch(std::panic::AssertUnwindSafe(|| {
                    json_editor_model(
                        &context.db,
                        catalog,
                        context.workspace,
                        file,
                        pointer,
                        self.options,
                    )
                    .model
                    .clone()
                }))
                .map_err(|_| JsonEditorModelError::Cancelled)?
                .map(Some)
                .map_err(|_| JsonEditorModelError::ModelTooLarge)?
            }
            _ => None,
        };
        if self.cancelled.load(Ordering::Acquire) {
            return Err(JsonEditorModelError::Cancelled);
        }
        let Some(known) = &mut self.known else {
            self.models.push(model);
            return Ok(true);
        };
        let shape = model.as_deref().and_then(shape_of);
        let is_known = shape.as_ref().is_some_and(|shape| known.contains(shape));
        if let Some(shape) = shape.as_ref().filter(|_| !is_known) {
            known.push(shape.clone());
        }
        self.models.push(model.filter(|_| !is_known));
        self.shapes.push(shape);
        Ok(true)
    }

    /// Check the exact captured buffer, including close/reopen with a reused version.
    pub fn is_current(&self, analysis: &Analysis) -> bool {
        if self.cancelled.load(Ordering::Acquire) || self.revision != analysis.project_revision() {
            return false;
        }
        match (&self.source, analysis.document(&self.uri)) {
            (Some(stamp), Some(current)) => stamp.matches(current),
            (None, None) => true,
            (None, Some(current)) => current.language != Language::Json,
            _ => false,
        }
    }

    pub fn models(&self) -> &[Option<Arc<JsonEditorModel>>] {
        &self.models
    }

    pub fn into_models(self) -> Vec<Option<Arc<JsonEditorModel>>> {
        self.models
    }

    pub fn into_answer(self) -> JsonEditorModels {
        JsonEditorModels {
            models: self.models,
            shapes: self.shapes,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{WorkspaceFileEntry, WorkspaceSnapshot};
    const URI: &str = "file:///salp/workspace/BP/entities/demo.json";
    const SOURCE: &str = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:entity"},"components":{"minecraft:health":{"value":20}}}}"#;
    fn analysis() -> Analysis {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///salp/workspace".into(),
                config_source:
                    r#"{"name":"Test","targetVersion":"1.21.0","packs":{"behaviorPack":"BP"}}"#
                        .into(),
                files: vec![WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/demo.json".into(),
                    source: SOURCE.into(),
                }],
                revision: 0,
            })
            .unwrap();
        analysis.open_document(URI.into(), "json".into(), 1, SOURCE.into(), true);
        analysis
    }
    fn run(mut job: JsonEditorModelJob) -> JsonEditorModelJob {
        while job.run_next().unwrap() {}
        job
    }
    fn nodes(property: &salp_bedrock_catalog::BedrockSchemaProperty) -> usize {
        1 + property.properties.iter().map(nodes).sum::<usize>()
            + property.items.as_deref().map(nodes).unwrap_or(0)
    }
    #[test]
    fn recursive_batch_shares_node_and_byte_budgets_without_hiding_catalog_names() {
        let analysis = analysis();
        let models = run(analysis
            .prepare_json_editor_models(
                URI,
                vec!["/minecraft:entity/components".into(); 2],
                true,
                true,
            )
            .unwrap())
        .into_models();
        let mut total_nodes = 0;
        let mut total_bytes = 0;
        for model in models.into_iter().flatten() {
            assert!(model.truncated);
            assert!(model
                .properties
                .iter()
                .any(|property| property.name == "minecraft:health"));
            total_nodes += model.properties.iter().map(nodes).sum::<usize>();
            total_bytes += serde_json::to_vec(model.as_ref()).unwrap().len();
        }
        assert!(total_nodes <= MAX_MODEL_NODES, "{total_nodes}");
        assert!(total_bytes <= MAX_MODEL_BYTES, "{total_bytes}");
    }
    #[test]
    fn schemas_that_contain_themselves_do_not_hide_what_comes_after_them() {
        let analysis = analysis();
        let components = ["ageable", "angry", "damage_sensor", "interact", "timer"];
        let pointers = components
            .iter()
            .map(|name| format!("/minecraft:entity/components/minecraft:{name}"))
            .collect();
        fn triggers(property: &salp_bedrock_catalog::BedrockSchemaProperty) -> bool {
            property
                .reference
                .as_ref()
                .is_some_and(|reference| reference.key == "event")
                || property.properties.iter().any(triggers)
                || property.items.as_deref().is_some_and(triggers)
        }
        let models = run(analysis
            .prepare_json_editor_models(URI, pointers, true, true)
            .unwrap())
        .into_models();
        for (name, model) in components.iter().zip(models) {
            assert!(
                model.unwrap().properties.iter().any(triggers),
                "{name} triggers events next to its filters"
            );
        }
    }
    #[test]
    fn finds_all_places_that_can_trigger_an_event() {
        let analysis = analysis();
        let places = analysis.schema_reference_places(
            URI,
            "/minecraft:entity/components",
            "entity",
            "event",
        );
        let paths: Vec<_> = places.iter().map(|place| place.path.join("/")).collect();
        for path in [
            "minecraft:ageable/grow_up/event",
            "minecraft:angry/calm_event/event",
            "minecraft:damage_sensor/triggers/*/on_damage/event",
            "minecraft:interact/interactions/*/on_interact/event",
            "minecraft:timer/time_down_event/event",
        ] {
            assert!(paths.iter().any(|other| other == path), "{path} {paths:#?}");
        }
        assert!(!paths
            .iter()
            .any(|path| path.starts_with("minecraft:health/")));
        assert!(serde_json::to_vec(&places).unwrap().len() < 64 * 1024);
    }
    #[test]
    fn insufficient_batch_breadth_is_an_error_instead_of_a_partial_shallow_catalog() {
        let analysis = analysis();
        let mut job = analysis
            .prepare_json_editor_models(
                URI,
                vec!["/minecraft:entity/components".into(); MAX_MODEL_POINTERS],
                true,
                true,
            )
            .unwrap();
        assert_eq!(job.run_next(), Err(JsonEditorModelError::ModelTooLarge));
    }

    #[test]
    fn typed_memo_shares_models_and_retains_selected_component_metadata() {
        let analysis = analysis();
        let prepare = || {
            analysis
                .prepare_json_editor_models(
                    URI,
                    vec!["/minecraft:entity/components/minecraft:health".into()],
                    true,
                    true,
                )
                .unwrap()
        };
        let first = run(prepare()).into_models().pop().flatten().unwrap();
        let second = run(prepare()).into_models().pop().flatten().unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        let value = first
            .properties
            .iter()
            .find(|property| property.name == "value")
            .unwrap();
        assert!(!value.types.is_empty());
        assert!(!first.truncated);
        assert!(first.valid);
    }
    #[test]
    fn a_new_version_with_the_same_text_computes_nothing_again() {
        let mut analysis = analysis();
        let models = |analysis: &Analysis| {
            let pointers = vec!["/minecraft:entity/components".into()];
            run(analysis
                .prepare_json_editor_models(URI, pointers, false, true)
                .unwrap())
            .into_models()
            .pop()
            .flatten()
            .unwrap()
        };
        let first = models(&analysis);
        analysis.open_document(URI.into(), "json".into(), 2, SOURCE.into(), true);
        assert!(Arc::ptr_eq(&first, &models(&analysis)));
        let other = SOURCE.replace("minecraft:health", "minecraft:nothing");
        analysis.open_document(URI.into(), "json".into(), 3, other, true);
        assert!(!Arc::ptr_eq(&first, &models(&analysis)));
    }
    #[test]
    fn admission_rejects_unbounded_pointer_lists_and_strings() {
        let analysis = analysis();
        assert!(matches!(
            analysis.prepare_json_editor_models(
                URI,
                vec![String::new(); MAX_MODEL_POINTERS + 1],
                false,
                true
            ),
            Err(JsonEditorModelError::TooManyPointers)
        ));
        assert!(matches!(
            analysis.prepare_json_editor_models(
                URI,
                vec!["x".repeat(MAX_POINTER_BYTES + 1)],
                false,
                true
            ),
            Err(JsonEditorModelError::PointerTooLong)
        ));
    }
    #[test]
    fn reopening_the_same_bytes_invalidates_models_even_when_text_is_shared() {
        let mut analysis = analysis();
        let job = run(analysis
            .prepare_json_editor_models(URI, vec![String::new()], false, true)
            .unwrap());
        assert!(job.is_current(&analysis));
        let original = analysis.document_revision(URI).unwrap().clone();
        analysis.open_document(URI.into(), "json".into(), 1, SOURCE.into(), true);
        assert!(original.same(analysis.document_revision(URI).unwrap()));
        assert!(!job.is_current(&analysis));
    }

    #[test]
    fn pending_and_completed_models_reject_close_reopen_at_the_same_version() {
        let mut analysis = analysis();
        let mut pending = analysis
            .prepare_json_editor_models(URI, vec![String::new()], false, true)
            .unwrap();
        let completed = run(analysis
            .prepare_json_editor_models(URI, vec![String::new()], false, true)
            .unwrap());
        analysis.close_document(URI);
        analysis.open_document(URI.into(), "json".into(), 1, SOURCE.into(), true);
        assert!(!completed.is_current(&analysis));
        assert_eq!(pending.run_next(), Err(JsonEditorModelError::Cancelled));
    }
    #[test]
    fn cancellation_stops_between_pointers_and_byte_overflow_is_explicit() {
        let analysis = analysis();
        let mut job = analysis
            .prepare_json_editor_models(URI, vec![String::new(); 2], false, true)
            .unwrap();
        assert_eq!(job.run_next(), Ok(true));
        job.cancellation().store(true, Ordering::Release);
        assert_eq!(job.run_next(), Err(JsonEditorModelError::Cancelled));
        let mut job = analysis
            .prepare_json_editor_models(URI, vec![String::new()], false, true)
            .unwrap();
        job.options.max_bytes = 1;
        assert_eq!(job.run_next(), Err(JsonEditorModelError::ModelTooLarge));
    }
    #[test]
    fn shallow_projection_matches_existing_catalog_metadata() {
        let analysis = analysis();
        let model = run(analysis
            .prepare_json_editor_models(
                URI,
                vec!["/minecraft:entity/components/minecraft:health".into()],
                false,
                true,
            )
            .unwrap())
        .into_models()
        .pop()
        .flatten()
        .unwrap();
        let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().unwrap();
        let value = serde_json::from_str(SOURCE).unwrap();
        let context = crate::queries::validation_context_for_parsed(
            &catalog,
            None,
            "BP/entities/demo.json",
            SOURCE,
            None,
        );
        let path = ["minecraft:entity", "components", "minecraft:health"]
            .map(|part| salp_json::JsonPathSegment::Property(part.into()));
        let expected = catalog
            .resolve_schema(model.file_type.as_deref().unwrap(), Some(&context))
            .and_then(|schema| schema.properties(&path, Some(&value), false))
            .unwrap();
        assert_eq!(model.properties, expected);
    }

    #[test]
    fn leaves_out_shapes_that_the_client_has() {
        let analysis = analysis();
        let health = || "/minecraft:entity/components/minecraft:health".to_owned();
        let group = || "/minecraft:entity/component_groups/demo:baby".to_owned();
        let other = || "/minecraft:entity/component_groups/demo:adult".to_owned();
        let ask = |pointers: Vec<String>, known| {
            run(analysis
                .prepare_json_editor_models(URI, pointers, false, true)
                .unwrap()
                .without_known(known))
            .into_answer()
        };
        assert!(ask(vec![health()], None).shapes.is_empty());

        let first = ask(vec![group(), other(), health()], Some(vec![]));
        assert_eq!(first.shapes[0], first.shapes[1]);
        assert_ne!(first.shapes[0], first.shapes[2]);
        assert!(first.models[0].is_some());
        assert!(first.models[1].is_none(), "the same shape is sent once");
        assert!(first.models[2].is_some());

        let known = first.shapes.iter().flatten().cloned().collect();
        let second = ask(vec![group(), health()], Some(known));
        assert!(second.models.iter().all(Option::is_none));
        assert_eq!(second.shapes[0], first.shapes[0]);
    }
}

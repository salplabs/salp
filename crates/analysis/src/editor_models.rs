//! Bounded editor-model computations that stop once an edit outdates them.
use std::sync::{Arc, PoisonError};

use salp_bedrock_catalog::BedrockSchemaContext;

use crate::live_database::JobStop;
use crate::queries::{
    json_editor_model, JsonEditorModel, JsonEditorModelOptions, NoModel, ProjectWorkspaceInput,
    SalpDatabase, SourceFile,
};
use crate::{analysis::Analysis, documents::DocumentLineage, Language};

pub(crate) const MAX_MODEL_POINTERS: usize = 64;
pub(crate) const MAX_MODEL_NODES: usize = 8192;
pub(crate) const MAX_MODEL_BYTES: usize = 4 * 1024 * 1024;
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

/// The models last asked for of one open document, for as long as nothing they
/// read changes. Owned by the document's [`DocumentLineage`].
#[derive(Debug, Default)]
pub(crate) struct HeldModels {
    basis: Option<ModelBasis>,
    /// Oldest first, at most [`MAX_MODEL_POINTERS`].
    models: std::collections::VecDeque<HeldModel>,
}

/// All that a document's models read.
#[derive(Debug)]
struct ModelBasis {
    source: salp_revision::Revision,
    definition: Option<&'static str>,
    schema: Arc<BedrockSchemaContext>,
}

#[derive(Debug)]
struct HeldModel {
    pointer: String,
    options: JsonEditorModelOptions,
    model: Arc<JsonEditorModel>,
}

impl ModelBasis {
    fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.schema, &other.schema)
            && self.definition == other.definition
            && self.source == other.source
    }
}

impl HeldModels {
    fn find(
        &self,
        basis: &ModelBasis,
        pointer: &str,
        options: JsonEditorModelOptions,
    ) -> Option<Arc<JsonEditorModel>> {
        self.basis.as_ref().filter(|held| held.same(basis))?;
        let held = self
            .models
            .iter()
            .find(|held| held.options == options && held.pointer == pointer)?;
        Some(Arc::clone(&held.model))
    }

    fn hold(&mut self, basis: ModelBasis, model: HeldModel) {
        if !self.basis.as_ref().is_some_and(|held| held.same(&basis)) {
            self.models.clear();
            self.basis = Some(basis);
        }
        if self.models.len() == MAX_MODEL_POINTERS {
            self.models.pop_front();
        }
        self.models.push_back(model);
    }
}

/// The open JSON document a job reads.
struct ModelSource {
    stamp: crate::documents::DocumentStamp,
    file: SourceFile,
    lineage: Arc<DocumentLineage>,
}

pub struct JsonEditorModelJob {
    db: SalpDatabase,
    workspace: Option<ProjectWorkspaceInput>,
    uri: String,
    source: Option<ModelSource>,
    revision: u64,
    pointers: Vec<String>,
    options: JsonEditorModelOptions,
    models: Vec<Option<Arc<JsonEditorModel>>>,
    /// Shapes the client has already. `None` if it did not ask for shapes.
    known: Option<Vec<String>>,
    shapes: Vec<Option<String>>,
    stop: JobStop,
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
        let mut db = self.db.clone();
        let source = self
            .document(uri)
            .filter(|document| document.language == Language::Json)
            .and_then(|document| {
                let file = document.input?.file;
                // URI aliases share the project's file. Only the job's snapshot
                // should see this buffer when another editor wrote it last.
                if !document.matches_content(file.revision(&db)) {
                    file.set_revision(db.write(), document.text.clone());
                }
                Some(ModelSource {
                    stamp: document.stamp(),
                    file,
                    lineage: Arc::clone(&document.lineage),
                })
            });
        Ok(JsonEditorModelJob {
            db,
            workspace: self.project_input(uri),
            uri: uri.into(),
            revision: self.project_revision(),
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
            stop: self.db.stop_on_write(),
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

    pub fn stop(&self) -> &JobStop {
        &self.stop
    }

    /// Compute at most one bounded pointer, so the host can yield between them.
    /// Returns false when all pointers have been computed.
    pub fn run_next(&mut self) -> Result<bool, JsonEditorModelError> {
        if self.stop.is_set() {
            return Err(JsonEditorModelError::Cancelled);
        }
        if self.models.len() == self.pointers.len() {
            return Ok(false);
        }
        let model = match &self.source {
            Some(source) => Some(self.model(source, &self.pointers[self.models.len()])?),
            None => None,
        };
        if self.stop.is_set() {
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

    fn model(
        &self,
        source: &ModelSource,
        pointer: &str,
    ) -> Result<Arc<JsonEditorModel>, JsonEditorModelError> {
        let ModelSource { file, lineage, .. } = source;
        let definition = crate::queries::file_definition(&self.db, self.workspace, *file);
        let basis = ModelBasis {
            source: file.revision(&self.db).clone(),
            definition,
            schema: crate::queries::active_schema(&self.db, self.workspace, *file),
        };
        let held = || {
            lineage
                .models
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
        };
        if let Some(model) = held().find(&basis, pointer, self.options) {
            return Ok(model);
        }
        let model = json_editor_model(
            &self.db,
            *file,
            definition,
            &lineage.validation_context(Arc::clone(&basis.schema)),
            pointer,
            self.options,
            &|| self.stop.is_set(),
        )
        .map_err(|reason| match reason {
            NoModel::TooLarge => JsonEditorModelError::ModelTooLarge,
            NoModel::Stopped => JsonEditorModelError::Cancelled,
        })?;
        held().hold(
            basis,
            HeldModel {
                pointer: pointer.to_owned(),
                options: self.options,
                model: Arc::clone(&model),
            },
        );
        Ok(model)
    }

    /// Check the exact captured buffer, including close/reopen with a reused version.
    pub fn is_current(&self, analysis: &Analysis) -> bool {
        if self.stop.is_cancelled() || self.revision != analysis.project_revision() {
            return false;
        }
        match (&self.source, analysis.document(&self.uri)) {
            (Some(source), Some(current)) => source.stamp.matches(current),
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
    fn editor_models_read_the_requested_buffer_when_uris_alias() {
        let mut analysis = analysis();
        let alias = "file:///salp/workspace/BP/entities/%64emo.json";
        analysis.open_document(alias.into(), "json".into(), 1, "{".into(), true);
        for (uri, valid) in [(URI, true), (alias, false)] {
            let job = run(analysis
                .prepare_json_editor_models(uri, vec![String::new()], false, false)
                .unwrap());
            assert_eq!(job.models()[0].as_ref().unwrap().valid, valid, "{uri}");
            assert_eq!(
                analysis.project_document_revision(URI).unwrap().1.as_ref(),
                "{"
            );
        }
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
    fn repeated_requests_share_models_that_retain_selected_component_metadata() {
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
        job.stop().cancel();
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

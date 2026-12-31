//! Schema validation and active-project contexts.
use super::*;
use salp_json::{JsonDocument, JsonNode};
use validator::{Environment, SchemaValidator, ValidationError};

/// Per-document cached validation outcome retained by open editor snapshots so
/// unrelated edits in other files reuse findings without any catalog-wide lock.
#[derive(Debug, Clone)]
pub struct CachedValidationResult {
    key: String,
    pointer: Option<String>,
    definition: bool,
    instance: std::sync::Weak<JsonDocument>,
    settings: Arc<crate::BedrockProjectSettings>,
    indexed: bool,
    unbuilt: crate::schema_keywords::UnbuiltSources,
    build: (crate::BuildState, bool),
    active: bool,
    reads: Arc<[ContextRead]>,
    findings: Vec<BedrockSchemaDiagnostic>,
}

impl BedrockCatalog {
    pub fn validate(
        &self,
        definition_id: &str,
        instance: JsonNode<'_>,
    ) -> Result<Vec<BedrockSchemaDiagnostic>, BedrockSchemaError> {
        self.resolve_schema(definition_id, None)?.validate(instance)
    }

    /// [`Self::validate`] for an owned value, which is serialized and parsed
    /// first. Prefer validating the parsed document a caller already holds.
    pub fn validate_value(
        &self,
        definition_id: &str,
        instance: &Value,
    ) -> Result<Vec<BedrockSchemaDiagnostic>, BedrockSchemaError> {
        self.resolve_schema(definition_id, None)?
            .validate_value(instance)
    }

    /// Retain an immutable semantic snapshot supplied by the caller.
    pub fn validation_context(
        &self,
        context: std::sync::Arc<crate::BedrockSchemaContext>,
    ) -> BedrockValidationContext {
        BedrockValidationContext {
            schemas: ValidationSchemas::new(self.schemas.with_context(context)),
        }
    }

    pub(super) fn pattern_matches(&self, pattern: &str, value: &str) -> bool {
        crate::pattern::compiled(pattern).is_some_and(|pattern| pattern.is_match(value))
    }
}

impl BedrockResolvedSchema<'_> {
    /// Shared validators of `selection` for documents of `format_version`
    /// whose root this context projects alike, newest first.
    fn shared_validators(
        &self,
        selection: &str,
        format_version: Option<&str>,
    ) -> [Option<Arc<SchemaValidator>>; MAX_SHARED_VALIDATORS_PER_SELECTION] {
        let schemas = &self.catalog.schemas;
        if !schemas.overrides.is_empty() {
            return Default::default();
        }
        let mut found = schemas
            .shared_validators
            .read()
            .unwrap()
            .find(selection, format_version);
        for slot in &mut found {
            if slot.as_ref().is_some_and(|validator| {
                validator.projection_base != schemas.base
                    || !schemas.context.answers_match(&validator.reads)
            }) {
                *slot = None;
            }
        }
        found
    }

    /// Share `validator`. A context whose answers differ for a reference it
    /// resolved needs another, so a selection keeps its most recent few.
    fn share_validator(
        &self,
        selection: &str,
        format_version: Option<&str>,
        validator: &Arc<SchemaValidator>,
    ) {
        let schemas = &self.catalog.schemas;
        if !schemas.overrides.is_empty() {
            return;
        }
        schemas
            .shared_validators
            .write()
            .unwrap()
            .insert(selection, format_version, validator);
    }

    /// Validate a retained parsed document directly on the shared compiled
    /// validator, retaining the document only for incremental edit reuse.
    pub fn validate_shared(
        &self,
        instance: &Arc<JsonDocument>,
    ) -> Result<Vec<BedrockSchemaDiagnostic>, BedrockSchemaError> {
        let Some(root) = instance.root() else {
            return Ok(Vec::new());
        };
        if !self.catalog.schemas.overrides.is_empty() {
            return self.validate(root);
        }
        self.validate_in(root, Some(instance))
    }

    /// Validate a retained open document with a caller-owned single-document
    /// cache slot (no global lock). Reuses findings while the exact parsed
    /// document, settings, scope flags, and recorded semantic answers match.
    pub fn validate_cached(
        &self,
        instance: &Arc<JsonDocument>,
        slot: &std::sync::Mutex<Option<CachedValidationResult>>,
    ) -> Result<Vec<BedrockSchemaDiagnostic>, BedrockSchemaError> {
        let Some(root) = instance.root() else {
            return Ok(Vec::new());
        };
        let schemas = &self.catalog.schemas;
        if !schemas.overrides.is_empty() {
            return self.validate(root);
        }
        let context = &schemas.context;
        let cached = slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(cached) = cached {
            if cached.key == self.key
                && cached.pointer == self.pointer
                && cached.definition == self.definition
                && cached
                    .instance
                    .upgrade()
                    .is_some_and(|previous| Arc::ptr_eq(&previous, instance))
                && cached.settings == context.settings
                && cached.indexed == context.indexed
                && cached.unbuilt == context.unbuilt
                && cached.build == (context.build, context.template)
                && cached.active == context.active.is_some()
                && context.answers_match(&cached.reads)
            {
                record_reads(&cached.reads);
                return Ok(cached.findings);
            }
        }
        let (findings, reads) = recording_reads(|| self.validate_in(root, Some(instance)));
        let findings = findings?;
        *slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) =
            Some(CachedValidationResult {
                key: self.key.to_string(),
                pointer: self.pointer.clone(),
                definition: self.definition,
                instance: Arc::downgrade(instance),
                settings: Arc::clone(&context.settings),
                indexed: context.indexed,
                unbuilt: context.unbuilt,
                build: (context.build, context.template),
                active: context.active.is_some(),
                reads: Arc::from(reads),
                findings: findings.clone(),
            });
        Ok(findings)
    }

    /// [`Self::validate`] for an owned value, which is serialized and parsed
    /// first. Prefer validating the parsed document a caller already holds.
    pub fn validate_value(
        &self,
        instance: &Value,
    ) -> Result<Vec<BedrockSchemaDiagnostic>, BedrockSchemaError> {
        let document = JsonDocument::parse(instance.to_string());
        match document.root() {
            Some(root) => self.validate(root),
            None => Ok(Vec::new()),
        }
    }

    pub fn validate(
        &self,
        instance: JsonNode<'_>,
    ) -> Result<Vec<BedrockSchemaDiagnostic>, BedrockSchemaError> {
        self.validate_in(instance, None)
    }

    /// [`Self::validate`]; with `retain`, the document `instance` is the root
    /// of, which later versions of it validate against incrementally.
    fn validate_in(
        &self,
        instance: JsonNode<'_>,
        retain: Option<&Arc<JsonDocument>>,
    ) -> Result<Vec<BedrockSchemaDiagnostic>, BedrockSchemaError> {
        let mut findings = self.check_in(instance, retain)?;
        let schemas = &self.catalog.schemas;
        // The automaton holds the bundled definitions, not a test catalog's.
        if !schemas.overrides.is_empty() {
            return Ok(findings);
        }
        let members = if self.definition {
            Some(crate::compiled::known_members()?)
        } else {
            None
        };
        let unknown = members.map_or_else(Vec::new, |members| {
            known_members::unknown_members(members, &self.key, instance)
        });
        let target = schemas.context.settings.target_version.as_deref();
        known_members::report_alike(&mut findings, unknown, instance, target, |pointer, name| {
            members.is_some_and(|members| {
                known_members::declares(members, &self.key, instance, pointer, name)
            })
        });
        Ok(findings)
    }

    /// The findings of the definition's or fragment's own schema.
    fn check_in(
        &self,
        instance: JsonNode<'_>,
        retain: Option<&Arc<JsonDocument>>,
    ) -> Result<Vec<BedrockSchemaDiagnostic>, BedrockSchemaError> {
        let root_schema = self.root_schema_arc(true)?;
        if self.definition {
            // Required root fields can be checked without walking the schema.
            if let Some(findings) = missing_required_root_diagnostics(root_schema.get(), instance) {
                return Ok(findings);
            }
        }
        let format_version = self
            .definition
            .then(|| instance.get("format_version").and_then(JsonNode::as_str))
            .flatten();
        // Fragments select unrelated validators in one authored document.
        let selection: std::borrow::Cow<'_, str> = match &self.pointer {
            // Only a definition specializes the root for format versions.
            None if self.definition => std::borrow::Cow::Borrowed(&self.key),
            None => format!("{}#", self.key).into(),
            Some(pointer) => format!("{}#{pointer}", self.key).into(),
        };
        let schemas = &self.catalog.schemas;
        let environment = Environment {
            schemas: Some(schemas),
            context: Some(&schemas.context),
        };
        // Bundled validators are shared by every catalog and context, and
        // each checks the answers it relied on. A test catalog's overrides
        // keep its validators to itself, by context.
        let local_key = (!schemas.overrides.is_empty()).then(|| {
            (
                selection.to_string(),
                schemas.context_hash(),
                format_version.map(str::to_owned),
            )
        });
        if let Some(key) = &local_key {
            let local = self
                .catalog
                .validators
                .lock()
                .expect("validator cache lock poisoned")
                .get((&key.0, key.1, key.2.as_deref()));
            // A stale validator resolved a reference this context answers
            // differently; a new validator serves it.
            if let Some(validator) = local {
                match validator.validate(environment, instance, retain) {
                    Ok(findings) => return Ok(findings),
                    Err(ValidationError::Schema(error)) => return Err(*error),
                    Err(ValidationError::Stale) => {}
                }
            }
        }
        for validator in self
            .shared_validators(&selection, format_version)
            .into_iter()
            .flatten()
        {
            match validator.validate(environment, instance, retain) {
                Ok(findings) => return Ok(findings),
                Err(ValidationError::Schema(error)) => return Err(*error),
                Err(ValidationError::Stale) => {}
            }
        }
        let (root_schema, root_reads) = recording_reads(|| self.root_schema_arc(true));
        let root_schema = root_schema?;
        let schema = if self.definition {
            specialize_format_version_schema(&root_schema, instance)
        } else {
            root_schema
        };
        let unversioned = self.definition
            && schema
                .get()
                .get("properties")
                .is_some_and(|properties| properties.get("format_version").is_none());
        let mut validator = SchemaValidator::new(
            schema,
            &self.key,
            root_reads.into(),
            schemas.base,
            format_version,
        );
        validator.unversioned = unversioned;
        let validator = Arc::new(validator);
        let findings = validator
            .validate(environment, instance, retain)
            .map_err(|error| match error {
                ValidationError::Schema(error) => *error,
                ValidationError::Stale => BedrockSchemaError::Schema {
                    schema: self.key.to_string(),
                    message: "a new validator disagreed with its own context".into(),
                },
            })?;
        self.share_validator(&selection, format_version, &validator);
        if let Some(key) = local_key {
            self.catalog
                .validators
                .lock()
                .expect("validator cache lock poisoned")
                .insert(key, validator);
        }
        Ok(findings)
    }
}

#[cfg(test)]
mod result_tests {
    use super::*;
    use crate::{
        BedrockProjectSettings, BedrockSchemaContext, SchemaDocumentReferences,
        SchemaReferenceSource,
    };
    use serde_json::json;

    #[derive(Debug)]
    struct References(Vec<String>);
    impl SchemaReferenceSource for References {
        fn reference_values(&self, _: &str, _: Option<&str>, _: &str) -> Vec<String> {
            self.0.clone()
        }
        fn block_state_domains(&self, _: &str) -> Option<BTreeMap<String, Vec<Value>>> {
            None
        }
    }

    fn document(value: Value) -> Arc<JsonDocument> {
        Arc::new(JsonDocument::parse(value.to_string()))
    }

    fn context(names: &[&str]) -> BedrockSchemaContext {
        BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(Arc::new(References(
                names.iter().map(|v| (*v).into()).collect(),
            ))),
            Default::default(),
        )
    }

    #[test]
    fn validate_shared_reflects_positive_negative_and_unchanged_semantic_answers() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let instance = document(json!("demo:new"));
        let target =
            "bedrock/schema/general/reference/identifiers.json#/definitions/entity_identifiers";
        let check = |context| {
            let context = catalog.validation_context(Arc::new(context));
            let schema = catalog.resolve_schema(target, Some(&context)).unwrap();
            let shared = schema.validate_shared(&instance).unwrap();
            assert_eq!(shared, schema.validate(instance.root().unwrap()).unwrap());
            shared
        };
        assert!(!check(context(&["demo:other"])).is_empty());
        let mut unrelated = context(&["demo:other"]);
        unrelated.files = Arc::new(["RP/textures/unrelated.png".to_owned()].into());
        assert!(!check(unrelated).is_empty());
        assert!(check(context(&["demo:new", "demo:other"])).is_empty());
        assert!(!check(context(&["demo:other"])).is_empty());
        // Without an index nothing can be missing. Reading the project, even
        // an empty one, must invalidate that formerly unconstrained result.
        assert!(check(context(&[]).without_index()).is_empty());
        assert!(check(context(&["demo:other"]).without_index()).is_empty());
        assert!(!check(context(&[])).is_empty());
        assert!(!check(context(&["demo:other"])).is_empty());
    }

    #[test]
    fn validate_shared_tracks_runtime_document_scope_and_settings() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let instance = document(json!({"format_version":"1.21.0", "animation_controllers": {
            "controller.animation.test": {"initial_state":"default", "states":{"default":{}}}
        }}));
        let check = |state: &str, settings: BedrockProjectSettings| {
            let context = context(&[]).with_settings(settings);
            let context = context.with_active_parts(
                "BP/animation_controllers/test.json".into(),
                None,
                Some(SchemaDocumentReferences {
                    kind: "animationController".into(),
                    values: BTreeMap::from([("state".into(), vec![state.into()])]),
                    schemas: Default::default(),
                }),
            );
            let validation = catalog.validation_context(Arc::new(context));
            let schema = catalog
                .resolve_schema("animationController", Some(&validation))
                .unwrap();
            let shared = schema.validate_shared(&instance).unwrap();
            assert_eq!(shared, schema.validate(instance.root().unwrap()).unwrap());
            shared
        };
        let first = check("default", Default::default());
        let second = check("other", Default::default());
        assert_ne!(
            first, second,
            "document-scoped answers must invalidate findings"
        );
        let versioned = check(
            "other",
            BedrockProjectSettings {
                target_version: Some("1.20.0".into()),
                ..Default::default()
            },
        );
        assert_ne!(
            versioned, second,
            "settings must affect validation findings"
        );
    }

    #[test]
    fn validate_cached_reuses_unchanged_answers_and_invalidates_on_changes() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let instance = document(json!("demo:new"));
        let target =
            "bedrock/schema/general/reference/identifiers.json#/definitions/entity_identifiers";
        let slot = std::sync::Mutex::new(None);
        let check = |context| {
            let context = catalog.validation_context(Arc::new(context));
            let schema = catalog.resolve_schema(target, Some(&context)).unwrap();
            let cached = schema.validate_cached(&instance, &slot).unwrap();
            assert_eq!(cached, schema.validate(instance.root().unwrap()).unwrap());
            cached
        };
        let reads = || Arc::clone(&slot.lock().unwrap().as_ref().unwrap().reads);
        assert!(!check(context(&["demo:other"])).is_empty());
        let before = reads();
        let mut unrelated = context(&["demo:other"]);
        unrelated.files = Arc::new(["RP/textures/unrelated.png".to_owned()].into());
        assert!(!check(unrelated).is_empty());
        assert!(
            Arc::ptr_eq(&before, &reads()),
            "unchanged semantic answers must reuse the cached per-document result"
        );
        assert!(check(context(&["demo:new", "demo:other"])).is_empty());
        assert!(!Arc::ptr_eq(&before, &reads()));
    }

    #[test]
    fn validate_shared_does_not_retain_early_rejected_documents() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let schema = catalog.resolve_schema("entity", None).unwrap();
        let instance = document(json!({}));
        let weak = Arc::downgrade(&instance);
        schema.validate_shared(&instance).unwrap();
        drop(instance);
        assert!(weak.upgrade().is_none());
    }
}

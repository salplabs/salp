//! Schema validation and active-project contexts.
use super::*;
use salp_json::{JsonDocument, JsonNode};
use validator::{Environment, SchemaValidator, ValidationError};

const MAX_SHARED_VALIDATOR_ENTRIES: usize = 128;
const MAX_SHARED_VALIDATORS_PER_SELECTION: usize = 4;

/// Validators by (schema selection, `format_version`), newest first.
pub(super) type SharedValidators = Arc<std::sync::RwLock<SharedValidatorTable>>;

/// Validators by schema selection, each with the `format_version` it was
/// specialized for, newest first. At most [`MAX_SHARED_VALIDATOR_ENTRIES`];
/// the least recently used goes first.
#[derive(Debug, Default)]
pub(super) struct SharedValidatorTable {
    pub(super) by_selection: HashMap<Box<str>, Vec<SharedValidator>>,
    len: usize,
    tick: std::sync::atomic::AtomicU64,
}

#[derive(Debug)]
pub(super) struct SharedValidator {
    pub(super) version: Option<Box<str>>,
    validator: Arc<validator::SchemaValidator>,
    used: std::sync::atomic::AtomicU64,
}

impl SharedValidatorTable {
    /// Up to [`MAX_SHARED_VALIDATORS_PER_SELECTION`] validators of
    /// `selection` for `format_version`, newest first, marked used.
    /// Runs under a shared read lock so parallel validation threads never serialize.
    fn find(
        &self,
        selection: &str,
        format_version: Option<&str>,
    ) -> [Option<Arc<validator::SchemaValidator>>; MAX_SHARED_VALIDATORS_PER_SELECTION] {
        use std::sync::atomic::Ordering;
        let mut found: [Option<_>; MAX_SHARED_VALIDATORS_PER_SELECTION] = Default::default();
        let Some(entries) = self.by_selection.get(selection) else {
            return found;
        };
        let tick = self.tick.fetch_add(1, Ordering::Relaxed) + 1;
        let candidates = entries
            .iter()
            .filter(|entry| entry.version.as_deref() == format_version);
        for (slot, entry) in found.iter_mut().zip(candidates) {
            entry.used.store(tick, Ordering::Relaxed);
            *slot = Some(Arc::clone(&entry.validator));
        }
        found
    }

    /// Add `validator` as the newest for its selection and version.
    fn insert(
        &mut self,
        selection: &str,
        format_version: Option<&str>,
        validator: &Arc<validator::SchemaValidator>,
    ) {
        use std::sync::atomic::{AtomicU64, Ordering};
        let used = self.tick.fetch_add(1, Ordering::Relaxed) + 1;
        let slots = self.by_selection.entry(selection.into()).or_default();
        let before = slots.len();
        slots.retain(|entry| !Arc::ptr_eq(&entry.validator, validator));
        slots.insert(
            0,
            SharedValidator {
                version: format_version.map(Box::from),
                validator: Arc::clone(validator),
                used: AtomicU64::new(used),
            },
        );
        // Keep the newest few per format version.
        let mut kept = 0;
        slots.retain(|entry| {
            let same = entry.version.as_deref() == format_version;
            kept += usize::from(same);
            !same || kept <= MAX_SHARED_VALIDATORS_PER_SELECTION
        });
        self.len = self.len + slots.len() - before;
        while self.len > MAX_SHARED_VALIDATOR_ENTRIES {
            self.evict_oldest();
        }
    }

    fn evict_oldest(&mut self) {
        use std::sync::atomic::Ordering;
        let Some((selection, at)) = self
            .by_selection
            .iter()
            .flat_map(|(selection, slots)| {
                slots
                    .iter()
                    .enumerate()
                    .map(move |(at, entry)| (entry.used.load(Ordering::Relaxed), selection, at))
            })
            .min_by_key(|(used, ..)| *used)
            .map(|(_, selection, at)| (selection.clone(), at))
        else {
            return;
        };
        let slots = self.by_selection.get_mut(&selection).expect("found above");
        slots.remove(at);
        if slots.is_empty() {
            self.by_selection.remove(&selection);
        }
        self.len -= 1;
    }
}

#[cfg(test)]
mod shared_validator_tests {
    use super::{validator::SchemaValidator, SharedValidatorTable, MAX_SHARED_VALIDATOR_ENTRIES};
    use std::sync::Arc;

    #[test]
    fn shared_validators_evict_the_least_recently_used() {
        let mut table = SharedValidatorTable::default();
        let validator = || Arc::new(SchemaValidator::standalone(serde_json::json!({})));
        let kept = validator();
        table.insert("kept", None, &kept);
        for index in 0..MAX_SHARED_VALIDATOR_ENTRIES * 2 {
            table.insert(&format!("other{index}"), Some("1.20.0"), &validator());
            // A selection in use is never the oldest.
            assert!(table.find("kept", None)[0].is_some(), "{index}");
        }
        assert_eq!(table.len, MAX_SHARED_VALIDATOR_ENTRIES);
        assert!(!table.by_selection.contains_key("other0"));
        assert!(table.find("kept", Some("1.20.0"))[0].is_none());
    }
}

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
            schemas: Arc::new(self.schemas.with_context(context)),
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
        let schema = if let Some(version) = format_version {
            specialize_format_version_schema(root_schema, version)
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
        schemas
            .shared_validators
            .write()
            .unwrap()
            .insert(&selection, format_version, &validator);
        Ok(findings)
    }
}

/// Root schemas that dispatch on literal `format_version` values (the entity
/// `beta` branch) carry `allOf` branches that cannot apply to a document of
/// another version. Keep the shared constraints and the matching branches so
/// the validator compiles only those. Numeric ranges use `x-salp-requires`
/// `formatVersion` instead, which the validator checks itself.
pub(super) fn specialize_format_version_schema(schema: SchemaArc, version: &str) -> SchemaArc {
    let root = schema.get();
    let (Some(object), Some(branches)) = (
        root.as_object(),
        root.get("allOf").and_then(Schema::as_array),
    ) else {
        return schema;
    };
    let applies = |branch: Schema<'_>| {
        let Some(condition) = branch.get("if") else {
            return true;
        };
        let Some(constraint) = condition.pointer("/properties/format_version") else {
            return true;
        };
        let matches = if let Some(expected) = constraint.get("const").and_then(Schema::as_str) {
            expected == version
        } else if let Some(expected) = constraint.get("enum").and_then(Schema::as_array) {
            expected.contains_str(version)
        } else {
            return true;
        };
        // A false guard skips only `then`. Draft-07 also ignores siblings
        // of a reference, including the version check we just read.
        matches
            || branch
                .as_object()
                .is_none_or(|object| object.len() != 2 || !object.contains_key("then"))
            || condition.get("$ref").is_some()
            || constraint.get("$ref").is_some()
    };
    if branches.iter().all(applies) {
        return schema;
    }
    let mut links = vec![Arc::clone(schema.chunk())];
    links.extend(schema.chunk().links().iter().take(2).cloned());
    let mut builder = schema_ir::Builder::new(links);
    let kept: Vec<_> = branches
        .iter()
        .filter(|branch| applies(*branch))
        .map(|branch| builder.import(branch))
        .collect();
    let mut members: Vec<(schema_ir::Word, schema_ir::Word)> = (0..object.len())
        .map(|member| {
            let (key, value) = object.member(member).expect("in range");
            let key_word = builder.import(object.key_node(member));
            (
                key_word,
                if key == "allOf" {
                    schema_ir::NULL
                } else {
                    builder.import(value)
                },
            )
        })
        .collect();
    let position = object.position("allOf").expect("allOf is a member");
    // JSON Schema requires allOf to contain at least one schema. An unmatched
    // version should produce instance diagnostics, not a schema compilation
    // error. As `serde_json::Map::remove`, the last member takes its place.
    if kept.is_empty() {
        members.swap_remove(position);
    } else {
        members[position].1 = builder.array(kept);
    }
    let word = builder.object(members, false);
    SchemaArc::new(Arc::new(builder.finish()), word)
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

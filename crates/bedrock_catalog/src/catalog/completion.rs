//! Completion properties, values, and documentation.

use super::value_menu::{ValueMenu, ValuePage};
use super::*;
use crate::schema_keywords::DefinitionUsers;

impl BedrockCatalog {
    /// Root object properties advertised by a file definition's schema.
    pub fn root_properties(
        &self,
        definition_id: &str,
    ) -> Result<Vec<BedrockSchemaProperty>, BedrockSchemaError> {
        let definition = self
            .definitions
            .iter()
            .find(|definition| definition.id == definition_id)
            .ok_or_else(|| {
                BedrockSchemaError::Data(format!("unknown file definition `{definition_id}`"))
            })?;
        let schema = self.schemas.get(&definition.schema)?;
        let mut properties = BTreeMap::<String, BedrockSchemaProperty>::new();
        let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        self.collect_root_properties(
            schema,
            &definition.schema,
            &mut HashSet::default(),
            &mut properties,
            &mut budget,
        );
        Ok(properties.into_values().collect())
    }

    /// Properties advertised by the schema at a nested JSON object path.
    /// Paths use decoded JSON property names (without a leading `/`).
    pub fn properties_at_path(
        &self,
        definition_id: &str,
        path: &[String],
    ) -> Result<Vec<BedrockSchemaProperty>, BedrockSchemaError> {
        self.properties_at_path_for_instance(definition_id, path, None::<&Value>)
    }

    /// Properties advertised by every schema branch applicable at `path`.
    /// Supplying the current document value lets conditional schemas select
    /// their active branch while incomplete editor documents can retain every
    /// compatible branch by passing `None`.
    pub fn properties_at_path_for_instance<'v, I: JsonRead<'v>>(
        &self,
        definition_id: &str,
        path: &[String],
        instance: Option<I>,
    ) -> Result<Vec<BedrockSchemaProperty>, BedrockSchemaError> {
        if let Some(catalog) = self.with_instance_format_version(instance) {
            return catalog.properties_at_path_for_instance(definition_id, path, instance);
        }
        let definition = self
            .definitions
            .iter()
            .find(|definition| definition.id == definition_id)
            .ok_or_else(|| {
                BedrockSchemaError::Data(format!("unknown file definition `{definition_id}`"))
            })?;
        let schema = self.schemas.get(&definition.schema)?;
        let mut properties = BTreeMap::<String, BedrockSchemaProperty>::new();
        let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        self.collect_properties_at_path(
            schema,
            &definition.schema,
            path,
            instance,
            &mut HashSet::default(),
            &mut properties,
            &mut budget,
            0,
        );
        Ok(properties.into_values().collect())
    }

    /// The property `name` of the object at `path`, merged across every
    /// applicable branch as [`Self::properties_at_path`] would report it.
    /// Only that property's metadata is materialized.
    pub fn property_at_path(
        &self,
        definition_id: &str,
        path: &[String],
        name: &str,
    ) -> Result<Option<BedrockSchemaProperty>, BedrockSchemaError> {
        let definition = self
            .definitions
            .iter()
            .find(|definition| definition.id == definition_id)
            .ok_or_else(|| {
                BedrockSchemaError::Data(format!("unknown file definition `{definition_id}`"))
            })?;
        let schema = self.schemas.get(&definition.schema)?;
        let mut property = NamedPropertySink {
            name,
            property: None,
        };
        let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        self.collect_properties_at_path(
            schema,
            &definition.schema,
            path,
            None::<&Value>,
            &mut HashSet::default(),
            &mut property,
            &mut budget,
            0,
        );
        Ok(property.property)
    }

    pub(super) fn value_completions_from_schemas(
        &self,
        schemas: Vec<(String, Schema<'_>)>,
        prefix: &str,
        limit: usize,
    ) -> Result<BedrockValueCompletion, BedrockSchemaError> {
        let known_schema = !schemas.is_empty();
        let references = self.place_references(&schemas);
        let mut menu = ValueMenu::default();
        // A reference and the schemas it leads to are listed side by side, so
        // the walks share what they have seen.
        let mut visited = Visited::default();
        for (schema_path, schema) in &schemas {
            // References name a document by its stored key.
            let schema_path = self
                .schemas
                .document_key(schema_path)
                .unwrap_or(schema_path);
            self.collect_schema_metadata(*schema, schema_path, &mut visited, &mut menu);
            menu.end_schema();
        }
        let ValuePage {
            mut options,
            has_more,
        } = menu.page(prefix, limit);
        self.describe_lacking_users(&references, &mut options);

        Ok(BedrockValueCompletion {
            options,
            property_description: menu.description().map(str::to_owned),
            types: menu.types(),
            known_schema,
            has_more,
        })
    }
}

impl BedrockCatalog {
    /// The references `schemas` accept names of at the context's place, each
    /// with the users of the definition there. Empty unless one has users.
    fn place_references(
        &self,
        schemas: &[(String, Schema<'_>)],
    ) -> Vec<(crate::IndexQuery, Option<DefinitionUsers>)> {
        let mut references = Vec::new();
        if self.schemas.context.place.is_some() {
            for (schema_path, schema) in schemas {
                self.collect_place_references(*schema, schema_path, 0, &mut references);
            }
        }
        if references.iter().all(|(_, users)| users.is_none()) {
            references.clear();
        }
        references
    }

    fn collect_place_references(
        &self,
        schema: Schema<'_>,
        schema_path: &str,
        depth: usize,
        references: &mut Vec<(crate::IndexQuery, Option<DefinitionUsers>)>,
    ) {
        if depth > 6 {
            return;
        }
        if let Some(query) = schema
            .get("x-salp-reference")
            .and_then(|reference| crate::IndexQuery::deserialize(reference).ok())
        {
            let context = &self.schemas.context;
            let query = context.narrowed(&query).unwrap_or(query);
            // Several of the schemas can lead to one reference.
            if !references.iter().any(|(known, _)| *known == query) {
                let users = context.users(&query);
                references.push((query, users));
            }
        }
        let referenced = schema
            .get("$ref")
            .and_then(Schema::as_str)
            .and_then(|reference| self.resolve_schema_ref(schema_path, reference));
        if let Some((path, _, referenced)) = referenced {
            self.collect_place_references(referenced, path, depth + 1, references);
        }
        let branches = ["anyOf", "oneOf", "allOf"]
            .into_iter()
            .filter_map(|keyword| schema.get(keyword).and_then(Schema::as_array))
            .flatten()
            .chain(self.owner_branch(schema));
        for branch in branches {
            self.collect_place_references(branch, schema_path, depth + 1, references);
        }
    }

    /// Adds to each of `options` which users of the definition around it lack
    /// the name, as `std/schema/unshared-name` would report: those that lack it
    /// by every one of `references` that has it.
    fn describe_lacking_users(
        &self,
        references: &[(crate::IndexQuery, Option<DefinitionUsers>)],
        options: &mut [BedrockSchemaValue],
    ) {
        if references.is_empty() {
            return;
        }
        let named: Vec<_> = references
            .iter()
            .map(|(query, users)| (self.schemas.context.recorded_reference_set(query), users))
            .collect();
        for option in options {
            let Some(name) = option.value.as_str() else {
                continue;
            };
            let lacking = named
                .iter()
                .filter(|(names, _)| {
                    names
                        .binary_search_by(|known| known.as_str().cmp(name))
                        .is_ok()
                })
                .map(|(_, users)| {
                    users
                        .as_ref()
                        .map_or_else(Vec::new, |users| users.lacking(name))
                })
                .reduce(|mut lacking, others| {
                    lacking.retain(|user| others.binary_search(user).is_ok());
                    lacking
                })
                .unwrap_or_default();
            if !lacking.is_empty() {
                let lacking = format!("missing from {}", validator::some_of(&lacking));
                option.description = Some(match option.description.take() {
                    Some(description) => format!("{description} · {lacking}"),
                    None => lacking,
                });
            }
        }
    }
}

impl BedrockResolvedSchema<'_> {
    /// Properties applicable at a decoded source path; structured editors can
    /// request recursive object and array metadata explicitly.
    pub fn properties<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        recursive: bool,
    ) -> Result<Vec<BedrockSchemaProperty>, BedrockSchemaError> {
        Ok(self
            .properties_shared(path, instance, recursive)?
            .into_iter()
            .map(Arc::unwrap_or_clone)
            .collect())
    }

    /// Same as [`Self::properties`], but keeps shallow cache hits behind
    /// `Arc` so completion can read hundreds of component names without
    /// cloning each fat `BedrockSchemaProperty`.
    pub fn properties_shared<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        recursive: bool,
    ) -> Result<Vec<Arc<BedrockSchemaProperty>>, BedrockSchemaError> {
        if let Some(schema) = self.for_instance(instance) {
            return schema.properties_shared(path, instance, recursive);
        }
        let schema = self.root_schema(false)?;
        let mut properties = super::SharedProperties::new(recursive);
        let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        self.catalog.collect_properties_at_location(
            schema,
            &self.key,
            path,
            instance,
            &mut HashSet::default(),
            &mut properties,
            &mut budget,
            recursive,
            0,
        );
        Ok(properties.into_sorted(&self.catalog))
    }

    /// Like [`Self::properties_shared`], but materializes only the metadata
    /// needed for property completion, of the names that `score` keeps, and
    /// returns each with its score. Other names are dropped before looking up
    /// or building their records. Sorted by name.
    pub fn completion_properties<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        mut score: impl FnMut(&str) -> Option<i32>,
    ) -> Result<Vec<ScoredProperty>, BedrockSchemaError> {
        if let Some(schema) = self.for_instance(instance) {
            return schema.completion_properties(path, instance, score);
        }
        let schema = self.root_schema(false)?;
        let mut properties = super::SharedProperties::new(false);
        let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        self.catalog.collect_properties_at_location(
            schema,
            &self.key,
            path,
            instance,
            &mut HashSet::default(),
            &mut properties,
            &mut budget,
            false,
            0,
        );
        // That walk visits every schema the one for listed names would.
        let may_list_names = properties.may_list_names;
        let mut properties = properties.into_sorted_completion(&self.catalog, &mut score);
        if !may_list_names {
            return Ok(properties);
        }
        let declared = properties.len();
        for name in self.listed_names(path, instance, &mut score)? {
            let known = properties[..declared]
                .binary_search_by(|(_, property)| property.name.cmp(&name.1.name))
                .is_ok();
            if !known {
                properties.push(name);
            }
        }
        // The editor searches this slice by name when excluding sibling keys.
        if properties.len() != declared {
            properties.sort_unstable_by(|(_, a), (_, b)| a.name.cmp(&b.name));
        }
        Ok(properties)
    }

    /// Metadata for the value selected by an exact source path.
    pub fn value_metadata<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
    ) -> Result<Vec<BedrockSchemaProperty>, BedrockSchemaError> {
        if let Some(schema) = self.for_instance(instance) {
            return schema.value_metadata(path, instance);
        }
        let name = path
            .last()
            .map_or_else(String::new, |segment| match segment {
                JsonPathSegment::Property(name) => name.clone(),
                JsonPathSegment::ArrayIndex(index) => format!("[{index}]"),
            });
        let values = self.value_schemas(path, instance)?;
        if self.needs_place(&values) {
            return self.at_place(path, instance).value_metadata(path, instance);
        }
        Ok(values
            .into_iter()
            .map(|(schema_path, schema)| self.catalog.schema_property(&name, schema, &schema_path))
            .collect())
    }

    /// Values that fit `prefix`, best first, at most `limit` of them.
    pub fn value_completions<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        prefix: &str,
        limit: usize,
    ) -> Result<BedrockValueCompletion, BedrockSchemaError> {
        if let Some(schema) = self.for_instance(instance) {
            return schema.value_completions(path, instance, prefix, limit);
        }
        let schemas = self.value_schemas(path, instance)?;
        if self.needs_place(&schemas) {
            return self
                .at_place(path, instance)
                .value_completions(path, instance, prefix, limit);
        }
        self.catalog
            .value_completions_from_schemas(schemas, prefix, limit)
    }

    /// The schemas of the value at an exact source path, with their documents.
    fn value_schemas<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
    ) -> Result<Vec<(String, Schema<'_>)>, BedrockSchemaError> {
        let mut schemas = Vec::new();
        self.catalog.collect_value_schemas_at_location(
            self.root_schema(false)?,
            &self.key,
            path,
            instance,
            &mut HashSet::default(),
            &mut schemas,
        );
        Ok(schemas)
    }

    /// Resolve one completion candidate without constructing the whole list.
    pub fn completion_documentation<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        target: &BedrockCompletionTarget,
    ) -> Result<Option<BedrockCompletionDocumentation>, BedrockSchemaError> {
        if let Some(schema) = self.for_instance(instance) {
            return schema.completion_documentation(path, instance, target);
        }
        let schema = self.root_schema(false)?;
        match target {
            BedrockCompletionTarget::Property { name, .. } => {
                let mut sink = TargetPropertySchemaSink::new(name);
                let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
                self.catalog.collect_properties_at_location(
                    schema,
                    &self.key,
                    path,
                    instance,
                    &mut HashSet::default(),
                    &mut sink,
                    &mut budget,
                    false,
                    0,
                );
                let mut metadata = CompletionDocumentationBuilder::new(target.clone());
                for (schema_path, schema) in sink.schemas {
                    self.catalog.collect_schema_metadata(
                        schema,
                        &schema_path,
                        &mut HashSet::default(),
                        &mut metadata,
                    );
                    if metadata.is_complete() {
                        break;
                    }
                }
                Ok(metadata.finish())
            }
            BedrockCompletionTarget::Value(label) => {
                let values = self.value_schemas(path, instance)?;
                if self.needs_place(&values) {
                    return self
                        .at_place(path, instance)
                        .completion_documentation(path, instance, target);
                }
                let mut metadata = CompletionDocumentationBuilder::new(
                    BedrockCompletionTarget::Value(label.clone()),
                );
                for (schema_path, schema) in values {
                    self.catalog.collect_schema_metadata(
                        schema,
                        &schema_path,
                        &mut HashSet::default(),
                        &mut metadata,
                    );
                    if metadata.is_complete() {
                        break;
                    }
                }
                Ok(metadata.finish())
            }
        }
    }

    /// Dynamic keys accepted by the object at an exact source path.
    pub fn dynamic_properties<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
    ) -> Result<Option<BedrockDynamicProperty>, BedrockSchemaError> {
        if let Some(schema) = self.for_instance(instance) {
            return schema.dynamic_properties(path, instance);
        }
        // Keys can be an owner's names too, and few objects have such keys.
        if self.catalog.schemas.context.place.is_none() {
            return self
                .at_place(path, instance)
                .dynamic_properties(path, instance);
        }
        let (mut metadata, found) = self.dynamic_keys(path, instance)?;
        if !found.any {
            return Ok(None);
        }
        metadata.key_patterns.sort();
        metadata.key_patterns.dedup();
        metadata.property_name_patterns.sort();
        metadata.property_name_patterns.dedup();
        metadata.property_name_values.sort();
        metadata.property_name_values.dedup();
        metadata.value_types.sort();
        metadata.value_types.dedup();
        metadata.values.sort();
        metadata.values.dedup();
        dedup_json_values(&mut metadata.value_literals);
        Ok(Some(metadata))
    }

    fn dynamic_keys<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
    ) -> Result<(BedrockDynamicProperty, traversal::DynamicKeys<'_>), BedrockSchemaError> {
        let mut metadata = BedrockDynamicProperty::default();
        let mut found = traversal::DynamicKeys::default();
        self.catalog.collect_dynamic_properties_at_location(
            self.root_schema(false)?,
            &self.key,
            path,
            instance,
            &mut HashSet::default(),
            &mut metadata,
            &mut found,
        );
        Ok((metadata, found))
    }

    /// The names `propertyNames` lists for the object at `path`, such as the
    /// animations a controller state maps to conditions. Each has the metadata
    /// of the value it takes, and says as its title where the name is from.
    fn listed_names<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        score: &mut dyn FnMut(&str) -> Option<i32>,
    ) -> Result<Vec<ScoredProperty>, BedrockSchemaError> {
        let (metadata, found) = self.dynamic_keys(path, instance)?;
        if metadata.property_name_values.is_empty() {
            return Ok(Vec::new());
        }
        if self.catalog.schemas.context.place.is_none() {
            return self
                .at_place(path, instance)
                .listed_names(path, instance, score);
        }
        let names = self
            .catalog
            .value_completions_from_schemas(found.names, "", usize::MAX)?;
        let mut types = metadata.value_types;
        types.sort();
        types.dedup();
        Ok(names
            .options
            .into_iter()
            .filter_map(|option| match option.value {
                Value::String(name) => {
                    let score = score(&name)?;
                    let property = BedrockSchemaProperty {
                        name,
                        title: option.description.or_else(|| metadata.title.clone()),
                        description: metadata.description.clone(),
                        types: types.clone(),
                        default: metadata.default.clone(),
                        default_snippets: metadata.default_snippets.clone(),
                        ..Default::default()
                    };
                    Some((score, Arc::new(property)))
                }
                _ => None,
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The names of a menu, once it is known to have all that `propertyNames`
    /// lists, and whether that is any.
    fn menu(
        schema: &BedrockResolvedSchema<'_>,
        path: &[JsonPathSegment],
        instance: Option<&Value>,
    ) -> (Vec<String>, bool) {
        let found = schema
            .completion_properties(path, instance, |_| Some(0))
            .unwrap();
        let listed = schema
            .listed_names(path, instance, &mut |_| Some(0))
            .unwrap();
        for (_, name) in &listed {
            assert!(
                found
                    .binary_search_by(|(_, known)| known.name.cmp(&name.name))
                    .is_ok(),
                "{path:?} lacks {}",
                name.name
            );
        }
        let names = found.iter().map(|(_, found)| found.name.clone()).collect();
        (names, !listed.is_empty())
    }

    #[test]
    fn menus_have_the_names_property_names_lists_wherever_it_is() {
        let listed = json!({"type": "object", "propertyNames": {"enum": ["alpha", "beta"]}});
        // Deeper than the walk for declared properties goes.
        let deep = (0..200).fold(listed.clone(), |schema, _| json!({"allOf": [schema]}));
        let cases = [
            (listed.clone(), true),
            (json!({"$ref": "#/definitions/listed"}), true),
            (json!({"anyOf": [{"type": "string"}, listed]}), true),
            (json!({"if": {"required": ["on"]}, "then": listed}), true),
            (json!({"if": {"required": ["on"]}, "else": listed}), false),
            (json!({"propertyNames": {"pattern": "^a"}}), false),
            (json!({"additionalProperties": true}), false),
            (deep, true),
        ];
        let path = [JsonPathSegment::Property("map".into())];
        let instance = json!({"map": {"on": 1}});
        for (map, lists) in cases {
            let mut catalog = BedrockCatalog::bundled().unwrap();
            let schema = json!({
                "definitions": {"listed": listed},
                "properties": {"map": {"allOf": [{"properties": {"alpha": {}, "zeta": {}}}, map]}}
            });
            catalog.schemas = catalog
                .schemas
                .with_overrides(BTreeMap::from([("demo/main.json".into(), schema)]));
            let schema = catalog
                .resolve_schema(
                    "/data/packages/minecraftBedrock/schema/demo/main.json",
                    None,
                )
                .unwrap();
            let (names, any) = menu(&schema, &path, Some(&instance));
            assert_eq!(any, lists, "{map}");
            let expected: &[_] = if lists {
                &["alpha", "beta", "zeta"]
            } else {
                &["alpha", "zeta"]
            };
            assert_eq!(names, expected, "{map}");
        }
    }

    #[test]
    fn menus_of_bundled_schemas_have_every_listed_name() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let mut lists = 0;
        for definition in catalog.definitions.iter() {
            if definition.schema.is_empty() {
                continue;
            }
            let schema = catalog.resolve_schema(&definition.id, None).unwrap();
            let mut paths = vec![Vec::new()];
            while let Some(path) = paths.pop() {
                let (names, any) = menu(&schema, &path, None);
                lists += usize::from(any);
                // Listed names all take the same value.
                if path.len() < 3 && !any {
                    paths.extend(names.into_iter().map(|name| {
                        let mut path = path.clone();
                        path.push(JsonPathSegment::Property(name));
                        path
                    }));
                }
            }
        }
        assert!(lists > 0);
    }
}

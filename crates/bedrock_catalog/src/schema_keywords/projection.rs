use super::*;

/// Whether `object` reads the projection context through `keyword`: an
/// `x-salp-requires` that only bounds the document's format version does
/// not.
#[cfg(any(test, feature = "compile"))]
#[inline]
pub(crate) fn reads_context(object: &Map<String, Value>, keyword: &str) -> bool {
    match object.get(keyword) {
        None => false,
        Some(Value::Object(requires)) if keyword == "x-salp-requires" => {
            requires.keys().any(|name| name != "formatVersion")
        }
        Some(_) => true,
    }
}

/// Compose `$ref` with an `x-salp-requires` sibling that only bounds the
/// format version, as projection does for the other requirements: Draft-07
/// ignores the siblings of `$ref`, and such objects are never projected.
#[cfg(any(test, feature = "compile"))]
#[inline]
pub(crate) fn compose_requirements(schema: &mut Value) -> Result<(), BedrockSchemaError> {
    match schema {
        Value::Array(items) => items.iter_mut().try_for_each(compose_requirements),
        Value::Object(object) => {
            if object.contains_key("x-salp-requires") && !reads_context(object, "x-salp-requires") {
                if let Some(reference) = object.remove("$ref") {
                    object.push_all_of(json!({ "$ref": reference }))?;
                }
            }
            object.values_mut().try_for_each(compose_requirements)
        }
        _ => Ok(()),
    }
}

/// A schema object projection edits: a `serde_json` map, or a dynamic IR
/// object whose untouched members stay nodes.
pub(crate) trait SchemaObject {
    fn names(&self) -> Vec<&str>;
    /// Member `key` as a value; IR members are read out on demand.
    fn value(&self, key: &str) -> Option<Cow<'_, Value>>;
    fn contains_member(&self, key: &str) -> bool;
    fn insert(&mut self, key: &str, value: Value);
    fn insert_absent(&mut self, key: &str, value: impl FnOnce() -> Value);
    fn remove(&mut self, key: &str) -> Option<Value>;
    /// Append `item` to `allOf`, creating it.
    fn push_all_of(&mut self, item: Value) -> Result<(), BedrockSchemaError>;
    /// Merge a projected schema fragment into this object.
    fn merge_projection(&mut self, projection: Value);
}

impl SchemaObject for Map<String, Value> {
    fn names(&self) -> Vec<&str> {
        self.keys().map(String::as_str).collect()
    }
    fn value(&self, key: &str) -> Option<Cow<'_, Value>> {
        self.get(key).map(Cow::Borrowed)
    }
    fn contains_member(&self, key: &str) -> bool {
        self.contains_key(key)
    }
    fn insert(&mut self, key: &str, value: Value) {
        Map::insert(self, key.to_owned(), value);
    }
    fn insert_absent(&mut self, key: &str, value: impl FnOnce() -> Value) {
        self.entry(key).or_insert_with(value);
    }
    fn remove(&mut self, key: &str) -> Option<Value> {
        Map::remove(self, key)
    }
    fn push_all_of(&mut self, item: Value) -> Result<(), BedrockSchemaError> {
        self.entry("allOf")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(|| BedrockSchemaError::Data("allOf must be an array".into()))?
            .push(item);
        Ok(())
    }
    fn merge_projection(&mut self, projection: Value) {
        merge_projection(self, projection)
    }
}

impl<'a> SchemaObject for Vec<(String, crate::schema_ir::Tree<'a>)> {
    fn names(&self) -> Vec<&str> {
        self.iter().map(|(key, _)| key.as_str()).collect()
    }
    fn value(&self, key: &str) -> Option<Cow<'_, Value>> {
        use crate::schema_ir::tree::Members;
        self.member(key).map(|member| match member {
            crate::schema_ir::Tree::Value(value) => Cow::Borrowed(value),
            other => Cow::Owned(other.to_value()),
        })
    }
    fn contains_member(&self, key: &str) -> bool {
        use crate::schema_ir::tree::Members;
        Members::has_member(self, key)
    }
    fn insert(&mut self, key: &str, value: Value) {
        use crate::schema_ir::tree::Members;
        self.set_member(key, crate::schema_ir::Tree::Value(value));
    }
    fn insert_absent(&mut self, key: &str, value: impl FnOnce() -> Value) {
        if !SchemaObject::contains_member(self, key) {
            SchemaObject::insert(self, key, value());
        }
    }
    fn remove(&mut self, key: &str) -> Option<Value> {
        use crate::schema_ir::tree::Members;
        self.take_member(key).map(|member| member.to_value())
    }
    fn push_all_of(&mut self, item: Value) -> Result<(), BedrockSchemaError> {
        use crate::schema_ir::{tree::Members, Tree};
        let invalid = || BedrockSchemaError::Data("allOf must be an array".into());
        let Some(all_of) = self.member_mut("allOf") else {
            self.push(("allOf".into(), Tree::Value(json!([item]))));
            return Ok(());
        };
        match all_of {
            Tree::Node(node) => {
                let items = node.as_array().ok_or_else(invalid)?;
                let mut items: Vec<Tree<'a>> = items.iter().map(Tree::Node).collect();
                items.push(Tree::Value(item));
                *all_of = Tree::Array(items);
            }
            Tree::Value(value) => value.as_array_mut().ok_or_else(invalid)?.push(item),
            Tree::Array(items) => items.push(Tree::Value(item)),
            Tree::Object(_) => return Err(invalid()),
        }
        Ok(())
    }
    fn merge_projection(&mut self, projection: Value) {
        merge_tree_projection(self, projection)
    }
}

/// Interpret extensions for one schema node. Only schema-valued keywords are
/// traversed: user examples and default snippets must never be interpreted.
pub(crate) fn project_schema(
    schema: &mut Value,
    context: &BedrockSchemaContext,
    validation: bool,
) -> Result<(), BedrockSchemaError> {
    if let Value::Array(children) = schema {
        for child in children {
            project_schema(child, context, validation)?;
        }
        return Ok(());
    }
    let Some(object) = schema.as_object_mut() else {
        return Ok(());
    };
    project_object(object, context, validation)?;
    for keyword in crate::schema_ir::SCHEMA_MAPS {
        if let Some(children) = object.get_mut(keyword).and_then(Value::as_object_mut) {
            for child in children.values_mut() {
                project_schema(child, context, validation)?;
            }
        }
    }
    for keyword in crate::schema_ir::SCHEMA_KEYWORDS {
        if let Some(child) = object.get_mut(keyword) {
            project_schema(child, context, validation)?;
        }
    }
    Ok(())
}

/// Whether validation projects `object` alike in every context, though it
/// uses a keyword that reads one: a checked reference within the document
/// becomes a marker the validator resolves, a completion source only implies
/// a type, and a version range not bound to the target version lists the
/// bundled versions. Such objects are projected when the bundle is compiled.
/// An object combining context keywords is left to projection, as their
/// effects interact.
#[cfg(any(test, feature = "compile"))]
#[inline]
pub(crate) fn validation_static(object: &Map<String, Value>) -> bool {
    let keywords = [
        "x-salp-reference",
        "x-salp-completion",
        "x-salp-requires",
        "x-salp-version",
    ];
    let mut present = keywords
        .iter()
        .filter(|keyword| object.contains_key(**keyword));
    let (Some(keyword), None) = (present.next(), present.next()) else {
        return false;
    };
    let spec = &object[*keyword];
    match *keyword {
        "x-salp-completion" => true,
        "x-salp-version" => VersionRange::deserialize(spec).is_ok_and(|range| !range.target),
        "x-salp-reference" => {
            let Ok(query) = IndexQuery::deserialize(spec) else {
                return false;
            };
            match query.check {
                // Validation ignores references that check nothing.
                None => true,
                Some(_) => {
                    query.provider.is_none()
                        && (names_property_files(&query)
                            || (query.output != QueryOutput::Properties
                                && !object.contains_key("enum")))
                }
            }
        }
        _ => false,
    }
}

/// `schema` with every [`validation_static`] object projected for
/// validation, and every other object as authored.
#[cfg(any(test, feature = "compile"))]
#[inline]
pub(crate) fn project_validation_static(schema: &mut Value) -> Result<(), BedrockSchemaError> {
    if let Value::Array(children) = schema {
        for child in children {
            project_validation_static(child)?;
        }
        return Ok(());
    }
    let Some(object) = schema.as_object_mut() else {
        return Ok(());
    };
    if validation_static(object) {
        project_object(object, &BedrockSchemaContext::default(), true)?;
    }
    for keyword in crate::schema_ir::SCHEMA_MAPS {
        if let Some(children) = object.get_mut(keyword).and_then(Value::as_object_mut) {
            for child in children.values_mut() {
                project_validation_static(child)?;
            }
        }
    }
    for keyword in crate::schema_ir::SCHEMA_KEYWORDS {
        if let Some(child) = object.get_mut(keyword) {
            project_validation_static(child)?;
        }
    }
    Ok(())
}

/// The keywords that read the semantic context, interpreted for one schema
/// object; its subschemas are left as they are.
pub(crate) fn project_object<O: SchemaObject>(
    object: &mut O,
    context: &BedrockSchemaContext,
    validation: bool,
) -> Result<(), BedrockSchemaError> {
    for name in object
        .names()
        .into_iter()
        .filter(|name| name.starts_with("x-salp-"))
    {
        if ![
            "x-salp-index",
            "x-salp-reference",
            "x-salp-completion",
            "x-salp-requires",
            REMOVED_KEYWORD,
            "x-salp-version",
            "x-salp-embedded-language",
        ]
        .contains(&name)
        {
            return Err(BedrockSchemaError::Data(format!(
                "unknown Salp schema keyword {name}"
            )));
        }
    }
    let error =
        |name: &str, error: serde_json::Error| BedrockSchemaError::Data(format!("{name}: {error}"));
    if let Some(marker) = object.value("x-salp-index") {
        let declaration =
            IndexDeclaration::deserialize(&*marker).map_err(|e| error("x-salp-index", e))?;
        if declaration.key.is_empty() {
            return Err(BedrockSchemaError::Data(
                "x-salp-index key must not be empty".into(),
            ));
        }
        let _ = (declaration.kind, declaration.scope);
    }
    if let Some(spec) = object.value("x-salp-version").map(Cow::into_owned) {
        let range = VersionRange::deserialize(&spec).map_err(|e| error("x-salp-version", e))?;
        object.insert_absent("type", || json!("string"));
        for bound in [&range.minimum, &range.maximum, &range.exclusive_maximum]
            .into_iter()
            .flatten()
        {
            if compare_versions(bound, bound).is_none() {
                return Err(BedrockSchemaError::Data(format!(
                    "invalid version bound {bound}"
                )));
            }
        }
        let mut versions = salp_bedrock_data::format_versions().unwrap_or_default();
        versions.retain(|version| {
            range.matches(version) == Some(true)
                && (!range.target
                    || context
                        .settings
                        .target_version
                        .as_deref()
                        .is_none_or(|target| {
                            compare_versions(version, target).is_some_and(|order| !order.is_gt())
                        }))
        });
        if versions.is_empty() {
            object.insert("not", json!({}));
        } else {
            object.merge_projection(json!({"enum":versions}));
        }
    }
    if let Some(spec) = object.value("x-salp-reference") {
        // A list would deserialize as the query's fields in order.
        if spec.is_array() {
            return Err(BedrockSchemaError::Data(
                "x-salp-reference is one object; put alternatives in an `anyOf`".into(),
            ));
        }
        let query = IndexQuery::deserialize(&*spec).map_err(|e| error("x-salp-reference", e))?;
        if !reference_query_is_navigable(&query) {
            return Err(BedrockSchemaError::Data(
                "x-salp-reference needs kind and key, a provider, or a path".into(),
            ));
        }
        if let Some(path) = &query.path {
            if path.pack.as_deref().is_some_and(|pack| {
                !["behaviorPack", "resourcePack", "skinPack", "worldTemplate"].contains(&pack)
            }) || (path.base == ReferencePathBase::Pack && path.directory.is_empty())
                || path.directory.starts_with('/')
                || path.directory.split('/').any(|part| part == "..")
                || (path.base == ReferencePathBase::Pack && path.extensions.is_empty())
                || path
                    .extensions
                    .iter()
                    .any(|extension| !extension.starts_with('.'))
                || path
                    .fallback
                    .as_ref()
                    .is_some_and(|extension| !extension.starts_with('.'))
            {
                return Err(BedrockSchemaError::Data(
                        "x-salp-reference path needs a relative directory, dotted extensions, and an optional supported pack".into(),
                    ));
            }
        }
        if validation
            && query.provider.is_none()
            && query.check.is_some()
            && !names_property_files(&query)
            && query.output != QueryOutput::Properties
            && !object.contains_member("enum")
        {
            // The validator reads the values when it checks one, and
            // records that read (see `ReferenceSet`), so neither this
            // projection nor validators built from it depend on the
            // project's answers. `admits_reference` decides what an empty
            // set accepts.
            object.insert_absent("type", || json!("string"));
            let query = serde_json::to_value(&query).map_err(|e| error("x-salp-reference", e))?;
            object.insert(REFERENCE_SET_KEYWORD, query);
        } else if !validation || query.check.is_some() {
            if let Some(provider) = query.provider {
                // Suggestion-only provider refs omit `check` and project
                // only into completion; checked ones also constrain.
                object.insert_absent("type", || json!("object"));
                object.merge_projection(context.completion(&CompletionSource::Provider {
                    provider,
                    kind: Some(query.kind.clone()),
                }));
            } else if names_property_files(&query) {
                // File stems as object keys (client entity texture maps).
                if !validation {
                    let path = query.path.as_ref().expect("path output checked above");
                    object.insert_absent("type", || json!("object"));
                    object.merge_projection(context.completion(&path.files_completion_source()));
                }
            } else if !validation
                && query.output != QueryOutput::Properties
                && !object.contains_member("enum")
            {
                // Completion, hover and editor models read the context's
                // shared sorted set through the marker instead of a projected
                // `enum` copy, so this projection no longer depends on (or
                // records) the project's values.
                object.insert_absent("type", || json!("string"));
                let query =
                    serde_json::to_value(&query).map_err(|e| error("x-salp-reference", e))?;
                object.insert(REFERENCE_SET_KEYWORD, query);
            } else {
                let values = context.reference_values(&query);
                object.insert_absent("type", || {
                    json!(if query.output == QueryOutput::Properties {
                        "object"
                    } else {
                        "string"
                    })
                });
                object.merge_projection(if query.output == QueryOutput::Properties {
                    let checked =
                        query.check.is_some() && !context.may_miss(&query, values.is_empty(), None);
                    property_schema(values, context.recorded_value_schemas(&query), checked)
                } else {
                    query_schema(values, false)
                });
            }
        }
    }
    if let Some(spec) = object.value("x-salp-completion") {
        let source: CompletionSource =
            serde_json::from_value(spec.into_owned()).map_err(|e| error("x-salp-completion", e))?;
        if let CompletionSource::Files {
            pack,
            directory,
            extensions,
            ..
        } = &source
        {
            if pack.as_deref().is_some_and(|pack| {
                !["behaviorPack", "resourcePack", "skinPack", "worldTemplate"].contains(&pack)
            }) || directory.is_empty()
                || directory.starts_with('/')
                || directory.split('/').any(|part| part == "..")
                || extensions.is_empty()
            {
                return Err(BedrockSchemaError::Data("x-salp-completion files needs a supported pack, relative directory, and extensions".into()));
            }
        }
        let object_source = matches!(
            source,
            CompletionSource::Provider {
                provider: Provider::CustomComponents,
                ..
            } | CompletionSource::Files {
                output: FileOutput::Properties,
                ..
            } | CompletionSource::Template {
                output: QueryOutput::Properties,
                ..
            }
        );
        object.insert_absent("type", || {
            json!(if object_source { "object" } else { "string" })
        });
        // Completion sources never impose an enum constraint.
        if !validation {
            if context.completion_set_kind(&source) && !object.contains_member("enum") {
                let source =
                    serde_json::to_value(&source).map_err(|e| error("x-salp-completion", e))?;
                object.insert(COMPLETION_SET_KEYWORD, source);
            } else {
                object.merge_projection(context.completion(&source));
            }
        }
    }
    if let Some(requires) = object.value("x-salp-requires") {
        let typed: SchemaRequirements = serde_json::from_value(requires.clone().into_owned())
            .map_err(|e| error("x-salp-requires", e))?;
        if let Some(rule) = &typed.target_version {
            let valid = rule.as_array().is_some_and(|parts| {
                parts.len() == 2
                    && parts[0].as_str().is_some_and(|operator| {
                        [">=", ">", "<=", "<", "==", "!=", "="].contains(&operator)
                    })
                    && parts[1]
                        .as_str()
                        .is_some_and(|version| compare_versions(version, version).is_some())
            });
            if !valid {
                return Err(BedrockSchemaError::Data(
                    "x-salp-requires targetVersion must be [comparison, major.minor.patch]".into(),
                ));
            }
        }
        if typed
            .format_version
            .as_ref()
            .is_some_and(|range| FormatRequirement::parse(range).is_none())
        {
            return Err(BedrockSchemaError::Data(
                "x-salp-requires formatVersion must be \"beta\" or a numeric range with optional includeBeta".into(),
            ));
        }
        let _ = (&typed.experimental_gameplay, typed.bds_project);
        let mut requires = requires.into_owned();
        // The document's own format version is checked where the document
        // is read, so this object projects alike for every document.
        if let Some(requires) = requires.as_object_mut() {
            requires.remove("formatVersion");
            // Without a target, any version may be meant. Assuming the latest
            // stable, as commands do, would report valid files as soon as
            // Minecraft is ahead of this data.
            if context.settings.target_version.is_none() {
                requires.remove("targetVersion");
            }
        }
        let requirements = salp_project_config::RequiresContext {
            target_version: context.settings.target_version.clone(),
            experimental_gameplay: context.settings.experimental_gameplay.clone(),
            bds_project: context.settings.bds_project,
            ..Default::default()
        };
        if !salp_project_config::evaluate_requires(Some(&requires), &requirements).ok {
            object.insert("not", json!({}));
            object.insert("doNotSuggest", json!(true));
        }
    }
    // Draft-07 ignores siblings of $ref. Preserve Salp's explicit requirement
    // by composing the reference with standard allOf before validation.
    if object.contains_member("x-salp-requires") {
        if let Some(reference) = object.remove("$ref") {
            object.push_all_of(json!({"$ref": reference}))?;
        }
    }
    Ok(())
}

fn merge_projection(object: &mut Map<String, Value>, projection: Value) {
    if let Some(projection) = projection.as_object() {
        for (key, value) in projection {
            if key == "properties" {
                let properties = object.entry(key.clone()).or_insert_with(|| json!({}));
                if let Some(properties) = properties.as_object_mut() {
                    for (key, value) in value.as_object().into_iter().flatten() {
                        if let Some(existing) = properties.get_mut(key) {
                            if existing != value && !value.as_object().is_some_and(Map::is_empty) {
                                *existing = json!({"allOf":[existing.clone(),value]});
                            }
                        } else {
                            properties.insert(key.clone(), value.clone());
                        }
                    }
                }
            } else if key == "enum" && object.contains_key("enum") {
                let intersection = enum_intersection(object.get("enum"), value);
                if intersection.is_empty() {
                    object.remove("enum");
                    object.insert("not".into(), json!({}));
                } else {
                    object.insert("enum".into(), json!(intersection));
                }
            } else {
                object.insert(key.clone(), value.clone());
            }
        }
    }
}

/// [`merge_projection`] into a tree object.
fn merge_tree_projection(
    object: &mut Vec<(String, crate::schema_ir::Tree<'_>)>,
    projection: Value,
) {
    use crate::schema_ir::{tree::Members, Tree};
    let Value::Object(projection) = projection else {
        return;
    };
    for (key, value) in projection {
        if key == "properties" {
            let properties = match object.take_or_insert_object("properties") {
                Some(properties) => properties,
                None => continue,
            };
            for (key, value) in value.as_object().into_iter().flatten() {
                if let Some(existing) = properties.member_mut(key) {
                    if !existing.equals(value) && !value.as_object().is_some_and(Map::is_empty) {
                        let previous = std::mem::replace(existing, Tree::Array(Vec::new()));
                        *existing = Tree::Object(vec![(
                            "allOf".into(),
                            Tree::Array(vec![previous, Tree::Value(value.clone())]),
                        )]);
                    }
                } else {
                    properties.push((key.clone(), Tree::Value(value.clone())));
                }
            }
        } else if key == "enum" && Members::has_member(object, "enum") {
            let intersection =
                enum_intersection(SchemaObject::value(object, "enum").as_deref(), &value);
            if intersection.is_empty() {
                object.take_member("enum");
                object.set_member("not", Tree::Value(json!({})));
            } else {
                object.set_member("enum", Tree::Value(json!(intersection)));
            }
        } else {
            object.set_member(&key, Tree::Value(value));
        }
    }
}

fn enum_intersection(existing: Option<&Value>, incoming: &Value) -> Vec<Value> {
    let Some(incoming) = incoming.as_array() else {
        return Vec::new();
    };
    existing
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|value| incoming.contains(value))
        .cloned()
        .collect()
}

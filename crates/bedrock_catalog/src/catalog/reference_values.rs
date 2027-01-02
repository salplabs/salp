//! Command schema values, validation lists and navigation targets.
use super::*;

/// A short name is local to the files that use a controller. Each owner
/// pairs the catalog definition with its JSON root. The index key points
/// from its description to the controllers it uses.
#[derive(Debug, PartialEq, Eq)]
pub struct ControllerReference {
    pub definition: &'static str,
    pub owners: &'static [(&'static str, &'static str)],
    pub owner_key: &'static str,
}

const CLIENTS: &[(&str, &str)] = &[
    ("clientEntity", "minecraft:client_entity"),
    ("attachable", "minecraft:attachable"),
];

pub const RENDER_CONTROLLER: ControllerReference = ControllerReference {
    definition: "renderController",
    owners: CLIENTS,
    owner_key: "renderControllerIdentifier",
};

/// Animation lists have the same syntax in both packs. Their owners and
/// index entries are separate, even when the controller IDs are identical.
pub(super) const ANIMATION_CONTROLLERS: &[ControllerReference] = &[
    ControllerReference {
        definition: "clientAnimationController",
        owners: CLIENTS,
        owner_key: "animationIdentifier",
    },
    ControllerReference {
        definition: "animationController",
        owners: &[("entity", "minecraft:entity")],
        owner_key: "animationIdentifier",
    },
];

/// A render controller resource, from its declaration in the owner's
/// description to its index key, Molang spelling and array group.
#[derive(Debug, PartialEq, Eq)]
pub struct RenderResource {
    pub field: &'static str,
    pub key: &'static str,
    pub namespace: &'static str,
    pub label: &'static str,
    pub group: &'static str,
}

pub const RENDER_RESOURCES: &[RenderResource] = &[
    RenderResource {
        field: "textures",
        key: "textureReference",
        namespace: "texture.",
        label: "Texture",
        group: "textures",
    },
    RenderResource {
        field: "geometry",
        key: "geometryReference",
        namespace: "geometry.",
        label: "Geometry",
        group: "geometries",
    },
    RenderResource {
        field: "materials",
        key: "materialReference",
        namespace: "material.",
        label: "Material",
        group: "materials",
    },
];

impl RenderResource {
    pub fn noun(&self) -> &'static str {
        self.namespace.trim_end_matches('.')
    }

    pub fn picked_by(field: &str) -> Option<&'static Self> {
        RENDER_RESOURCES
            .iter()
            .find(|resource| resource.field == field)
    }
}

impl BedrockCatalog {
    /// Completion choices from an inline schema, using the active workspace's existing keywords.
    pub fn inline_schema_values(
        &self,
        schema: &Value,
        context: Option<&BedrockValidationContext>,
    ) -> Vec<String> {
        let catalog = context.map_or(Cow::Borrowed(self), |context| {
            Cow::Owned(self.with_schemas((*context.schemas).clone()))
        });
        let mut schema = schema.clone();
        if crate::schema_keywords::project_schema(&mut schema, &catalog.schemas.context, false)
            .is_err()
        {
            return Vec::new();
        }
        let schema = SchemaArc::from_value(&schema);
        collect_enum_values(&catalog, "", schema.get())
    }

    /// Navigation targets for reference annotations on an inline schema.
    pub fn inline_schema_reference_paths(
        &self,
        schema: &Value,
        value: &str,
        context: Option<&BedrockValidationContext>,
    ) -> Vec<String> {
        let schemas = context.map_or(&self.schemas, |context| &*context.schemas);
        schema
            .get("x-salp-reference")
            .and_then(|reference| crate::IndexQuery::deserialize(reference).ok())
            .into_iter()
            .flat_map(|query| schemas.context.defining_paths(&query, value))
            .collect()
    }

    /// Values from an authored schema using the existing project's index snapshot.
    pub fn values_for_schema_reference(
        &self,
        reference: &str,
        context: &crate::BedrockSchemaContext,
    ) -> Vec<String> {
        let catalog = self.with_schemas(self.schemas.with_context(Arc::new(context.clone())));
        catalog
            .referenced_schema(reference)
            .map(|(key, schema)| collect_enum_values(&catalog, key, schema))
            .unwrap_or_default()
    }

    /// The schema `reference` names, as this catalog's context sees it, with
    /// the key of its document.
    pub(super) fn referenced_schema(&self, reference: &str) -> Option<(&str, Schema<'_>)> {
        let (key, pointer) = normalize_schema_reference(reference)?;
        let key = self.schemas.document_key(&key)?;
        let document = self.schemas.get(key).ok()?;
        Some((key, fragment_or_root(document, pointer.as_deref())))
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
            let catalog = self.with_schemas(self.schemas.with_context(Arc::new(context.clone())));
            let mut lists = Vec::new();
            if let Some((key, schema)) = catalog.referenced_schema(reference) {
                ReferenceWalk::ProjectedLists(&mut lists).walk(&catalog, key, schema, 0);
            }
            SchemaReferenceValues {
                lists: lists.into(),
            }
        })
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
        let node = fragment_or_root(schema, pointer.as_deref());
        let mut queries = Vec::new();
        ReferenceWalk::RawQueries(&mut queries).walk(self, &schema_key, node, 0);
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

    /// [`Self::value_names_at`] as the owner's list itself,
    /// for callers that only test or scan values.
    fn value_list_at(&self, schema: Schema<'_>) -> Option<SchemaValueList> {
        if let Some(values) = schema.get("enum").and_then(Schema::as_array) {
            if values.is_sorted_strings() {
                if let Some(shared) = self.schemas.own(values.node()) {
                    return Some(SchemaValueList::Shared(shared));
                }
            }
            return Some(SchemaValueList::Inline(
                values
                    .iter()
                    .filter_map(Schema::as_str)
                    .map(str::to_owned)
                    .collect(),
            ));
        }
        let query = schema
            .get(REFERENCE_SET_KEYWORD)
            .and_then(|marker| crate::schema_keywords::IndexQuery::deserialize(marker).ok());
        if let Some(query) = query {
            let context = &self.schemas.context;
            let values = context.recorded_reference_set(&query);
            let checked = query.check.is_some();
            if checked || !values.is_empty() {
                return Some(SchemaValueList::Names {
                    open: checked && context.may_miss(&query, values.is_empty(), None),
                    values,
                    outside: checked.then(|| Box::new(context.outside_names(&query))),
                });
            }
        }
        self.completion_names_at(schema)
            .map(SchemaValueList::Sorted)
    }
}

/// Navigation reads annotations before projection. Completion and validation
/// see the active context and stop at the first list in each branch.
enum ReferenceWalk<'a> {
    RawQueries(&'a mut Vec<crate::IndexQuery>),
    ProjectedLists(&'a mut Vec<SchemaValueList>),
    ProjectedStrings {
        direct: &'a mut Vec<String>,
        union: &'a mut BTreeSet<String>,
    },
}

impl ReferenceWalk<'_> {
    fn walk(&mut self, catalog: &BedrockCatalog, key: &str, node: Schema<'_>, depth: usize) {
        match self {
            Self::RawQueries(out) => {
                if let Some(query) = node
                    .get("x-salp-reference")
                    .and_then(|spec| crate::IndexQuery::deserialize(spec).ok())
                {
                    if query.provider.is_none()
                        && (query.path.is_some()
                            || (!query.kind.is_empty() && !query.key.is_empty()))
                    {
                        out.push(query);
                    }
                }
            }
            _ if !catalog.admits_format(node) => return,
            Self::ProjectedLists(out) => {
                if let Some(list) = catalog.value_list_at(node) {
                    out.push(list);
                    return;
                }
            }
            Self::ProjectedStrings { direct, union } => {
                if let Some(items) = node.get("enum").and_then(Schema::as_array) {
                    let strings = items.iter().filter_map(Schema::as_str).map(str::to_owned);
                    if depth == 0 {
                        direct.extend(strings);
                    } else {
                        union.extend(strings);
                    }
                    return;
                }
                if let Some(names) = catalog.value_names_at(node) {
                    if depth == 0 {
                        **direct = names.to_vec();
                    } else {
                        union.extend(names.iter().map(str::to_owned));
                    }
                    return;
                }
            }
        }
        if depth == 6 {
            return;
        }
        if let Some((target, pointer)) = node
            .get("$ref")
            .and_then(Schema::as_str)
            .and_then(|reference| resolve_schema_reference_with_pointer(key, reference))
        {
            let document = match self {
                Self::RawQueries(_) => catalog.schemas.raw(&target),
                _ => catalog.schemas.get(&target),
            };
            if let Ok(document) = document {
                self.walk(
                    catalog,
                    &target,
                    fragment_or_root(document, pointer.as_deref()),
                    depth + 1,
                );
            }
        }
        for keyword in ["anyOf", "oneOf", "allOf"] {
            if let Some(items) = node.get(keyword).and_then(Schema::as_array) {
                for item in items {
                    self.walk(catalog, key, item, depth + 1);
                }
            }
        }
    }
}

/// Command references fall back to the document when a fragment is absent.
/// Explicit schema selection reports a missing pointer instead.
fn fragment_or_root<'s>(document: Schema<'s>, pointer: Option<&str>) -> Schema<'s> {
    pointer
        .and_then(|path| document.pointer(path))
        .unwrap_or(document)
}

pub(super) fn collect_enum_values(
    catalog: &BedrockCatalog,
    key: &str,
    node: Schema<'_>,
) -> Vec<String> {
    // A direct enum keeps authored order and duplicates. Compositions
    // contribute to a single sorted union, even through nested references.
    let mut direct = Vec::new();
    let mut union = BTreeSet::new();
    ReferenceWalk::ProjectedStrings {
        direct: &mut direct,
        union: &mut union,
    }
    .walk(catalog, key, node, 0);
    if union.is_empty() {
        direct
    } else {
        union.into_iter().collect()
    }
}

/// One list a schema reference unions, shared with its owner where possible.
#[derive(Debug, Clone)]
pub(super) enum SchemaValueList {
    /// The project's names, sorted and deduplicated. `open` when it may
    /// define more; `outside` are the names from elsewhere, when a name
    /// nothing defines is reported.
    Names {
        values: crate::Names,
        open: bool,
        outside: Option<Box<OutsideNames>>,
    },
    /// A reference or completion set: sorted and deduplicated.
    Sorted(crate::Names),
    /// A large all-string `enum` of a chunk, read in place.
    Shared(SchemaArc),
    /// An authored `enum`, in authored order.
    Inline(Vec<String>),
}

impl SchemaValueList {
    fn iter(&self) -> Box<dyn Iterator<Item = &str> + '_> {
        match self {
            Self::Names { values, .. } | Self::Sorted(values) => Box::new(values.iter()),
            Self::Inline(values) => Box::new(values.iter().map(String::as_str)),
            Self::Shared(set) => Box::new(
                set.get()
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Schema::as_str),
            ),
        }
    }

    fn is_empty(&self) -> bool {
        self.iter().next().is_none()
    }

    fn contains(&self, value: &str) -> bool {
        match self {
            Self::Names {
                values, outside, ..
            } => {
                values.contains(value)
                    || outside
                        .as_ref()
                        .is_some_and(|outside| outside.contains(value))
            }
            Self::Sorted(values) => values.contains(value),
            Self::Shared(set) => set
                .get()
                .as_array()
                .is_some_and(|options| options.contains_str(value)),
            Self::Inline(values) => values.iter().any(|known| known == value),
        }
    }
}

/// A name nothing in the project defines.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MissingName {
    /// Something Salp cannot see, such as a script, may define it.
    pub unseen: bool,
    /// The list of `salp.check.definedElsewhere` for names of its kind.
    pub list: Option<String>,
}

/// The values a schema reference accepts, as the lists it unions. Membership
/// tests and scans read the shared lists in place; nothing is copied, merged
/// or described. A value can appear in more than one list.
#[derive(Debug, Clone, Default)]
pub struct SchemaReferenceValues {
    pub(super) lists: Arc<[SchemaValueList]>,
}

impl SchemaReferenceValues {
    pub fn is_empty(&self) -> bool {
        self.lists.iter().all(SchemaValueList::is_empty)
    }

    pub fn contains(&self, value: &str) -> bool {
        self.lists.iter().any(|list| list.contains(value))
    }

    /// What it means that `value` is missing: `None` when it isn't, when the
    /// project may define more names, or when the reference lists nothing.
    pub fn missing(&self, value: &str) -> Option<MissingName> {
        let mut missing = MissingName::default();
        let mut decided = false;
        for list in self.lists.iter() {
            match list {
                SchemaValueList::Names { open: true, .. } => return None,
                SchemaValueList::Names {
                    outside: Some(outside),
                    ..
                } => {
                    decided = true;
                    if missing.list.is_none() || (outside.unseen && !missing.unseen) {
                        missing.list.clone_from(&outside.list);
                    }
                    missing.unseen |= outside.unseen;
                }
                list => decided |= !list.is_empty(),
            }
        }
        (decided && !self.contains(value)).then_some(missing)
    }

    pub fn iter(&self) -> impl Iterator<Item = &str> {
        self.lists.iter().flat_map(SchemaValueList::iter)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn raw_queries_follow_references_before_compositions_and_stop_after_six_edges() {
        let mut catalog = BedrockCatalog::bundled().unwrap();
        let query = |key| json!({"x-salp-reference":{"kind":"entity","key":key}});
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([
            (
                "commands/main.json".into(),
                json!({
                    "$ref":"other.json#missing",
                    "anyOf":[query("any")], "oneOf":[query("one")], "allOf":[query("all")]
                }),
            ),
            ("commands/other.json".into(), query("ref")),
            (
                "cycle.json".into(),
                json!({
                    "x-salp-reference":{"kind":"entity","key":"loop"}, "$ref":"#"
                }),
            ),
        ]));
        let keys = |path| {
            catalog
                .reference_queries_for_schema_reference(path)
                .into_iter()
                .map(|q| q.key)
                .collect::<Vec<_>>()
        };
        assert_eq!(keys("commands/main.json"), ["ref", "any", "one", "all"]);
        assert_eq!(keys("cycle.json"), ["loop"; 7]);
    }

    #[test]
    fn only_composed_strings_are_sorted_and_deduplicated() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let leaf = json!({"enum":["z","a","a"], "allOf":[{"enum":["hidden"]}]});
        assert_eq!(catalog.inline_schema_values(&leaf, None), ["z", "a", "a"]);
        let union = json!({"oneOf":[leaf, {"anyOf":[{"enum":["z","b"]}]}]});
        assert_eq!(catalog.inline_schema_values(&union, None), ["a", "b", "z"]);
    }
}

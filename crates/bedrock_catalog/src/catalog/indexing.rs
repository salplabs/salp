//! Extract schema declarations into the existing lightning cache, retaining
//! JSON-pointer provenance. This is a schema walker, not a second file index.
use super::*;
use crate::SchemaIndexValue;

#[cfg(any(test, feature = "compile"))]
use super::reference_graph::ReferenceSchemaGraph;

/// An edge between two symbol-graph nodes.
#[cfg(any(test, feature = "compile"))]
type SymbolEdge = ((String, String), (String, String));

impl BedrockCatalog {
    pub fn schema_index_values(
        &self,
        definition_id: &str,
        instance: salp_json::JsonNode<'_>,
    ) -> Vec<SchemaIndexValue> {
        let mut output = self.read_index_graphs(|graphs| graphs.values(definition_id, instance));
        output.sort_by(|a, b| {
            (&a.cache_key, &a.path, &a.value).cmp(&(&b.cache_key, &b.path, &b.value))
        });
        output.dedup();
        output
    }

    /// What an edit can change in [`Self::schema_index_values`], before and
    /// after it; `path` holds both versions of each value around it, from the
    /// root inwards.
    pub fn edited_schema_index_values(
        &self,
        definition_id: &str,
        path: &[(salp_json::JsonNode<'_>, salp_json::JsonNode<'_>)],
    ) -> (Vec<SchemaIndexValue>, Vec<SchemaIndexValue>) {
        self.read_index_graphs(|graphs| graphs.edited_values(definition_id, path))
    }

    fn read_index_graphs<T>(&self, read: impl FnOnce(&super::IndexGraphs) -> T) -> T {
        // Overrides have graphs of their own.
        #[cfg(test)]
        if !self.schemas.overrides.is_empty() {
            let table = self.compile_index_graphs().unwrap();
            return read(&super::IndexGraphs::decode(&table).unwrap());
        }
        read(crate::compiled::index_graphs())
    }

    /// The table [`crate::compiled::INDEX_GRAPHS`] holds.
    #[cfg(any(test, feature = "compile"))]
    pub(crate) fn compile_index_graphs(&self) -> Result<Vec<u8>, String> {
        let definitions = self.definitions.iter();
        super::index_graph::compile(
            self,
            definitions.map(|definition| (&*definition.id, &*definition.schema)),
        )
    }
}

impl BedrockCatalog {
    pub fn reference_queries_at_location<'v, I: JsonRead<'v>>(
        &self,
        definition_id: &str,
        path: &[JsonPathSegment],
        instance: I,
    ) -> Vec<crate::IndexQuery> {
        let Some(definition) = self
            .definitions
            .iter()
            .find(|definition| definition.id == definition_id)
        else {
            return Vec::new();
        };
        let Ok(schema) = self.schemas.get(&definition.schema) else {
            return Vec::new();
        };
        let mut schemas = Vec::new();
        self.collect_value_schemas_at_location(
            schema,
            &definition.schema,
            path,
            Some(instance),
            &mut HashSet::default(),
            &mut schemas,
        );
        reference_queries_from(schemas)
    }

    #[cfg(any(test, feature = "compile"))]
    /// The `(kind, key)` of `kinds` each lightning-cache path of `file_type`
    /// names through a plain `x-salp-reference` (no provider or path),
    /// searched in every branch of its schema; distinct per path, with the
    /// alternatives at one location in schema order.
    /// `*` is any member and `**` any depth. An object's cached values are
    /// its keys, so its `propertyNames` references count, and an array's its
    /// items'.
    pub fn named_kinds_at_lightning_paths(
        &self,
        file_type: &str,
        paths: &[&str],
        kinds: &[&str],
    ) -> Vec<Vec<(String, String)>> {
        if paths.is_empty() || kinds.is_empty() {
            return vec![Vec::new(); paths.len()];
        }
        let schema = self
            .definitions
            .iter()
            .find(|definition| definition.id == file_type && !definition.schema.is_empty())
            .and_then(|definition| {
                Some((
                    self.schemas.raw(&definition.schema).ok()?,
                    &definition.schema,
                ))
            });
        let Some((schema, schema_path)) = schema else {
            return vec![Vec::new(); paths.len()];
        };
        ReferenceSchemaGraph::compile(self, schema, schema_path, kinds).named_at_paths(paths, kinds)
    }

    #[cfg(any(test, feature = "compile"))]
    /// Edges that group a value with what it names. An `x-salp-index` key or
    /// `symbolKey` on the same schema location connects to each
    /// `x-salp-reference` target. Every target is also a node, so the defining
    /// file's cache key joins the group.
    pub fn symbol_reference_edges(&self) -> Vec<SymbolEdge> {
        let mut edges = Vec::new();
        let mut locations = Vec::new();
        let mut seen = salp_syntax::FastSet::default();
        let mut pending = Vec::new();
        let mut visited = salp_syntax::FastSet::default();
        let mut indexes = Vec::new();
        let mut targets = Vec::new();
        for definition in self.definitions.iter() {
            if definition.schema.is_empty() {
                continue;
            }
            let Ok(root) = self.schemas.raw(&definition.schema) else {
                continue;
            };
            seen.clear();
            locations.push((root, definition.schema.as_str()));
            while let Some((node, doc)) = locations.pop() {
                if !seen.insert((doc, node.id())) {
                    continue;
                }
                // Independent locations own distinct groups. Follow references
                // and allOf in the same group, including cycles, without
                // constructing JSON pointers for each child.
                indexes.clear();
                targets.clear();
                visited.clear();
                pending.push((node, doc));
                while let Some((schema, doc)) = pending.pop() {
                    if !visited.insert((doc, schema.id())) {
                        continue;
                    }
                    self.visit_symbol_node(
                        &definition.id,
                        schema,
                        doc,
                        &mut indexes,
                        &mut targets,
                        &mut locations,
                        &mut pending,
                    );
                }
                for source in &indexes {
                    for target in &targets {
                        edges.push(((definition.id.clone(), source.clone()), target.clone()));
                    }
                }
                for target in targets.drain(..) {
                    edges.push((target.clone(), target));
                }
            }
        }
        edges.sort_unstable();
        edges.dedup();
        edges
    }

    #[cfg(any(test, feature = "compile"))]
    #[allow(clippy::too_many_arguments)]
    fn visit_symbol_node<'a>(
        &'a self,
        file_type: &str,
        schema: Schema<'a>,
        doc: &'a str,
        indexes: &mut Vec<String>,
        targets: &mut Vec<(String, String)>,
        locations: &mut Vec<(Schema<'a>, &'a str)>,
        pending: &mut Vec<(Schema<'a>, &'a str)>,
    ) {
        let Some(object) = schema.as_object() else {
            return;
        };
        let mut condition = None;
        let mut has_branch = false;

        for (name, value) in object {
            match (name, value.kind()) {
                ("x-salp-index", _) => {
                    if let Ok(declaration) =
                        crate::schema_keywords::IndexDeclaration::deserialize(value)
                    {
                        if declaration
                            .kind
                            .as_deref()
                            .is_none_or(|kind| kind == file_type)
                            && !declaration.key.is_empty()
                            && !indexes.iter().any(|known| *known == declaration.key)
                        {
                            indexes.push(declaration.key.into_owned());
                        }
                    }
                }
                ("x-salp-reference", _) => {
                    if let Ok(query) = crate::IndexQuery::deserialize(value) {
                        if let Some(symbol) = query.symbol_key.filter(|symbol| !symbol.is_empty()) {
                            if !indexes.contains(&symbol) {
                                indexes.push(symbol);
                            }
                        }
                        if query.provider.is_none()
                            && query.path.is_none()
                            && !query.kind.is_empty()
                            && !query.key.is_empty()
                            && !targets
                                .iter()
                                .any(|(kind, key)| kind == &query.kind && key == &query.key)
                        {
                            targets.push((query.kind, query.key));
                        }
                    }
                }
                ("propertyNames" | "additionalProperties", _) => locations.push((value, doc)),
                ("properties" | "patternProperties", Kind::Object(children)) => {
                    for child in children.values() {
                        locations.push((child, doc));
                    }
                }
                ("items", Kind::Array(items)) => {
                    for child in items {
                        locations.push((child, doc));
                    }
                }
                ("items", _) => locations.push((value, doc)),
                ("if", _) => condition = Some(value),
                ("then" | "else", _) => {
                    has_branch = true;
                    locations.push((value, doc));
                }
                ("$ref", Kind::String(reference)) => {
                    if let Some((path, _, target)) = self.resolve_schema_ref(doc, reference) {
                        pending.push((target, path));
                    }
                }
                // allOf applies together; anyOf and oneOf are alternatives, so
                // each branch keeps its own symbol group.
                ("allOf", Kind::Array(branches)) => {
                    pending.extend(branches.into_iter().map(|branch| (branch, doc)))
                }
                ("anyOf" | "oneOf", Kind::Array(branches)) => {
                    for branch in branches {
                        locations.push((branch, doc));
                    }
                }
                _ => {}
            }
        }
        if has_branch {
            if let Some(condition) = condition {
                locations.push((condition, doc));
            }
        }
    }

    /// References declared on `propertyNames` for the object key at `path`.
    pub fn reference_queries_for_property_name<'v, I: JsonRead<'v>>(
        &self,
        definition_id: &str,
        path: &[JsonPathSegment],
        instance: I,
    ) -> Vec<crate::IndexQuery> {
        if path.is_empty() {
            return Vec::new();
        }
        let Some(definition) = self
            .definitions
            .iter()
            .find(|definition| definition.id == definition_id)
        else {
            return Vec::new();
        };
        let Ok(schema) = self.schemas.get(&definition.schema) else {
            return Vec::new();
        };
        let mut parents = Vec::new();
        self.collect_value_schemas_at_location(
            schema,
            &definition.schema,
            &path[..path.len() - 1],
            Some(instance),
            &mut HashSet::default(),
            &mut parents,
        );
        let mut schemas = Vec::new();
        for (schema_path, parent) in &parents {
            if let Some(names) = parent.get("propertyNames") {
                self.collect_value_schemas_at_location(
                    names,
                    schema_path,
                    &[],
                    None::<&Value>,
                    &mut HashSet::default(),
                    &mut schemas,
                );
            }
            // Alias-style objects declare key constraints on the object itself
            // (`output: "properties"`), not under `propertyNames`.
            if parent
                .get("x-salp-reference")
                .and_then(|query| query.get("output"))
                .and_then(Schema::as_str)
                == Some("properties")
            {
                schemas.push((schema_path.clone(), *parent));
            }
        }
        reference_queries_from(schemas)
    }
}

fn reference_queries_from(schemas: Vec<(String, Schema<'_>)>) -> Vec<crate::IndexQuery> {
    schemas
        .into_iter()
        .filter_map(|(_, schema)| schema.get("x-salp-reference"))
        .filter_map(|query| crate::IndexQuery::deserialize(query).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Both versions of each value around the edit, from the root inwards.
    fn path<'d>(
        old: salp_json::JsonNode<'d>,
        new: salp_json::JsonNode<'d>,
        keys: &[&str],
    ) -> Vec<(salp_json::JsonNode<'d>, salp_json::JsonNode<'d>)> {
        let mut path = vec![(old, new)];
        for key in keys {
            let (old, new) = path[path.len() - 1];
            path.push((old.get(key).unwrap(), new.get(key).unwrap()));
        }
        path
    }

    #[test]
    fn an_edit_walks_its_path_and_finds_what_both_documents_differ_in() {
        let mut catalog = BedrockCatalog::bundled().unwrap();
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([("entity/main.json".into(), json!({
            "properties": {"kind": {"type": "string"}, "groups": {
                "propertyNames": {"x-salp-index": {"key": "group"}},
                "additionalProperties": {"properties": {"event": {"x-salp-index": {"key": "event"}}, "size": {"type": "integer"}}}
            }},
            "if": {"properties": {"kind": {"const": "named"}}},
            "then": {"properties": {"name": {"x-salp-index": {"key": "name"}}}}
        }))]));
        let mut walked = Vec::new();
        for count in [4, 3000] {
            let groups = (0..count).map(|at| {
                (
                    format!("g{at}"),
                    json!({"event": format!("e{at}"), "size": at}),
                )
            });
            let mut value =
                json!({"kind": "plain", "name": "a", "groups": serde_json::Map::from_iter(groups)});
            let mut old = salp_json::JsonDocument::parse(value.to_string());
            let mut costs = Vec::new();
            for (keys, to) in [
                (&["groups", "g2", "size"][..], json!(77)),
                (&["groups", "g3", "event"], json!("other")),
                (&["groups", "g1"], json!({"event": 1})),
                (&["groups", "g1"], json!({"event": "back", "size": 1})),
                (&["name"], json!("b")),
                // The name, which stays, counts from here on.
                (&["kind"], json!("named")),
                (&["name"], json!("c")),
            ] {
                value[keys[0]] = match keys {
                    [_] => to,
                    keys => {
                        let mut inner = value[keys[0]].take();
                        *inner
                            .pointer_mut(&format!("/{}", keys[1..].join("/")))
                            .unwrap() = to;
                        inner
                    }
                };
                let new = salp_json::JsonDocument::parse(value.to_string());
                let [before, after] = [&old, &new].map(|document| {
                    catalog.schema_index_values("entity", document.root().unwrap())
                });
                index_graph::WALKED.take();
                let path = path(old.root().unwrap(), new.root().unwrap(), keys);
                let (gone, come) = catalog.edited_schema_index_values("entity", &path);
                costs.push(index_graph::WALKED.take());
                let only = |a: &[SchemaIndexValue], b: &[SchemaIndexValue]| {
                    let mut only: Vec<_> =
                        a.iter().filter(|row| !b.contains(row)).cloned().collect();
                    only.sort_by(|a, b| (&a.path, &a.value).cmp(&(&b.path, &b.value)));
                    only
                };
                assert_eq!(only(&gone, &come), only(&before, &after), "{keys:?}");
                assert_eq!(only(&come, &gone), only(&after, &before), "{keys:?}");
                old = new;
            }
            walked.push(costs);
        }
        assert_eq!(walked[0], walked[1]);
    }

    #[test]
    fn symbol_reference_edges_walk_ast_nodes_with_refs_combinators_and_cycles() {
        let mut catalog = BedrockCatalog::bundled().unwrap();
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
            "entity/main.json".into(),
            json!({
                "definitions": {
                    "cycle": {
                        "$ref": "#/definitions/cycle",
                        "x-salp-reference": {"kind": "entity", "key": "identifier"}
                    },
                    "shared_ref": {
                        "x-salp-reference": {"kind": "lootTable", "key": "identifier"}
                    }
                },
                "properties": {
                    "direct": {
                        "x-salp-index": {"kind": "entity", "key": "loot_src"},
                        "$ref": "#/definitions/shared_ref"
                    },
                    "combined": {
                        "allOf": [
                            {"x-salp-index": {"key": "allof_src"}},
                            {"x-salp-reference": {"kind": "item", "key": "identifier"}}
                        ]
                    },
                    "alternatives": {
                        "anyOf": [
                            {"x-salp-index": {"key": "branch_a"}},
                            {"x-salp-reference": {"kind": "block", "key": "identifier"}}
                        ]
                    },
                    "symbol_keyed": {
                        "x-salp-reference": {
                            "kind": "particle",
                            "key": "identifier",
                            "symbolKey": "particle_ref"
                        }
                    },
                    "looping": {"x-salp-index": {"key": "cycle_src"}, "$ref": "#/definitions/cycle"},
                    "a/properties/b": {"x-salp-reference": {"kind":"item","key":"identifier","symbolKey":"literal_slash"}},
                    "a": {"properties":{"b":{"x-salp-reference": {"kind":"block","key":"identifier","symbolKey":"nested_b"}}}}
                }
            }),
        )]));
        let edges = catalog.symbol_reference_edges();
        let edge = |a: (&str, &str), b: (&str, &str)| {
            (
                (a.0.to_owned(), a.1.to_owned()),
                (b.0.to_owned(), b.1.to_owned()),
            )
        };
        assert!(edges.contains(&edge(("entity", "loot_src"), ("lootTable", "identifier"))));
        assert!(edges.contains(&edge(
            ("lootTable", "identifier"),
            ("lootTable", "identifier")
        )));
        assert!(edges.contains(&edge(("entity", "allof_src"), ("item", "identifier"))));
        assert!(edges.contains(&edge(
            ("entity", "particle_ref"),
            ("particle", "identifier")
        )));
        assert!(edges.contains(&edge(("entity", "cycle_src"), ("entity", "identifier"))));
        assert!(edges.contains(&edge(("entity", "literal_slash"), ("item", "identifier"))));
        assert!(edges.contains(&edge(("entity", "nested_b"), ("block", "identifier"))));
        // `anyOf` branches are independent locations, so `branch_a` must not link to `block`.
        assert!(!edges.contains(&edge(("entity", "branch_a"), ("block", "identifier"))));
        assert!(edges.contains(&edge(("block", "identifier"), ("block", "identifier"))));
    }

    #[test]
    fn bundled_symbol_reference_edges_are_self_consistent() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let edges = catalog.symbol_reference_edges();
        assert!(!edges.is_empty());
        assert!(edges.windows(2).all(|pair| pair[0] < pair[1]));
        for (_, target) in &edges {
            assert!(
                edges
                    .binary_search(&(target.clone(), target.clone()))
                    .is_ok(),
                "missing self-edge for target {target:?}"
            );
        }
    }

    #[test]
    fn schema_declarations_use_the_existing_lightning_provenance_format() {
        let mut catalog = BedrockCatalog::bundled().unwrap();
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([("entity/main.json".into(),json!({"properties":{"identifier":{"x-salp-index":{"kind":"entity","key":"identifier"}},"events":{"propertyNames":{"x-salp-index":{"key":"event","scope":"document"}}}}}))]));
        let document = salp_json::JsonDocument::parse(
            json!({"identifier":"demo:example","events":{"demo:tick":{}}}).to_string(),
        );
        let values = catalog.schema_index_values("entity", document.root().unwrap());
        assert!(values.contains(&SchemaIndexValue {
            range: None,
            cache_key: "identifier".into(),
            path: "/identifier".into(),
            value: "demo:example".into()
        }));
        assert!(values.contains(&SchemaIndexValue {
            range: None,
            cache_key: "event".into(),
            path: "/events/demo:tick".into(),
            value: "demo:tick".into()
        }));
    }
}

//! Extract schema declarations into the existing lightning cache, retaining
//! JSON-pointer provenance. This is a schema walker, not a second file index.
use super::*;
use crate::SchemaIndexValue;

#[cfg(any(test, feature = "compile"))]
mod compile;

impl BedrockCatalog {
    /// Load what [`Self::schema_index_values`] reads. It panics when that
    /// can't be read, so an index calls this first.
    pub fn load_index_graphs() -> Result<(), BedrockSchemaError> {
        crate::compiled::index_graphs().map(|_| ())
    }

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
    /// after it; `values` are those of [`salp_json::DocumentChange::values`].
    pub fn edited_schema_index_values(
        &self,
        definition_id: &str,
        values: &[salp_json::ChangedValue<'_>],
    ) -> (Vec<SchemaIndexValue>, Vec<SchemaIndexValue>) {
        self.read_index_graphs(|graphs| graphs.edited_values(definition_id, values))
    }

    fn read_index_graphs<T>(&self, read: impl FnOnce(&super::IndexGraphs) -> T) -> T {
        // Overrides have graphs of their own.
        #[cfg(test)]
        if !self.schemas.overrides.is_empty() {
            let table = self.compile_index_graphs().unwrap();
            return read(&super::IndexGraphs::decode(&table).unwrap());
        }
        read(crate::compiled::index_graphs().unwrap_or_else(|error| panic!("{error}")))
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

    #[test]
    fn an_edit_walks_its_path_and_finds_what_both_documents_differ_in() {
        let mut catalog = BedrockCatalog::bundled().unwrap();
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([("bedrock/schema/entity/main.json".into(), json!({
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
                let change = salp_json::DocumentChange::between(&old, &new);
                let (gone, come) =
                    catalog.edited_schema_index_values("entity", &change.values(4).unwrap());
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
            "bedrock/schema/entity/main.json".into(),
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
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([("bedrock/schema/entity/main.json".into(),json!({"properties":{"identifier":{"x-salp-index":{"kind":"entity","key":"identifier"}},"events":{"propertyNames":{"x-salp-index":{"key":"event","scope":"document"}}}}}))]));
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

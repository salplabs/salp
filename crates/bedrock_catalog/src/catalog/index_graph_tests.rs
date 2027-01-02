//! The compiled index walk gives the same values as the original walker, which
//! re-resolved references and re-read schema keywords at every instance node.
use super::*;
use crate::schema_keywords::IndexDeclaration;
use crate::SchemaIndexValue;
use serde_json::json;

/// The walker `IndexSchemaGraph` replaced, kept verbatim except that its
/// per-document reach answers live in `reach` instead of a catalog cache, and
/// that requirements can have either outcome.
struct Legacy<'c> {
    catalog: &'c BedrockCatalog,
    reach: HashMap<String, bool>,
}

impl Legacy<'_> {
    fn values(
        catalog: &BedrockCatalog,
        definition_id: &str,
        instance: &Value,
    ) -> Vec<SchemaIndexValue> {
        let definition = catalog
            .definitions
            .iter()
            .find(|definition| definition.id == definition_id)
            .unwrap();
        let schema = catalog.schemas.raw(&definition.schema).unwrap().to_value();
        let mut legacy = Legacy {
            catalog,
            reach: HashMap::new(),
        };
        let mut output = Vec::new();
        let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        legacy.walk(
            &schema,
            &definition.schema,
            definition_id,
            instance,
            "",
            &mut HashSet::default(),
            &mut budget,
            &mut output,
        );
        output.sort_by(|a, b| {
            (&a.cache_key, &a.path, &a.value).cmp(&(&b.cache_key, &b.path, &b.value))
        });
        output.dedup();
        output
    }

    #[allow(clippy::too_many_arguments)]
    fn walk(
        &mut self,
        schema: &Value,
        schema_path: &str,
        kind: &str,
        value: &Value,
        pointer: &str,
        visited: &mut HashSet<String>,
        budget: &mut usize,
        output: &mut Vec<SchemaIndexValue>,
    ) {
        if *budget == 0 || pointer.split('/').count() > MAX_SCHEMA_PROPERTY_TRAVERSAL_DEPTH {
            return;
        }
        *budget -= 1;
        if let Some(marker) = schema.get("x-salp-index") {
            if let Ok(declaration) = IndexDeclaration::deserialize(marker) {
                if declaration
                    .kind
                    .as_deref()
                    .is_none_or(|declared| declared == kind)
                {
                    if let Some(value) = value.as_str() {
                        output.push(SchemaIndexValue {
                            range: None,
                            cache_key: declaration.key.into_owned(),
                            path: pointer.into(),
                            value: value.into(),
                        });
                    }
                }
            }
        }
        if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
            if let Some((path, _, target)) = self.catalog.resolve_schema_ref(schema_path, reference)
            {
                let fragment = reference
                    .split_once('#')
                    .map_or("", |(_, fragment)| fragment);
                let id = format!("{path}#{fragment}");
                if self.reference_may_index(&id) && visited.insert(format!("{id}@{pointer}")) {
                    self.walk(
                        &target.to_value(),
                        path,
                        kind,
                        value,
                        pointer,
                        visited,
                        budget,
                        output,
                    );
                }
            }
        }
        if let Some(object) = value.as_object() {
            for (name, value) in object {
                let child_pointer =
                    format!("{pointer}/{}", name.replace('~', "~0").replace('/', "~1"));
                if let Some(names) = schema.get("propertyNames") {
                    self.walk(
                        names,
                        schema_path,
                        kind,
                        &Value::String(name.clone()),
                        &child_pointer,
                        visited,
                        budget,
                        output,
                    );
                }
                let mut matched = false;
                if let Some(child) = schema
                    .get("properties")
                    .and_then(|properties| properties.get(name))
                {
                    matched = true;
                    self.walk(
                        child,
                        schema_path,
                        kind,
                        value,
                        &child_pointer,
                        visited,
                        budget,
                        output,
                    );
                }
                if let Some(patterns) = schema.get("patternProperties").and_then(Value::as_object) {
                    for (pattern, child) in patterns {
                        if self.catalog.pattern_matches(pattern, name) {
                            matched = true;
                            self.walk(
                                child,
                                schema_path,
                                kind,
                                value,
                                &child_pointer,
                                visited,
                                budget,
                                output,
                            );
                        }
                    }
                }
                if !matched {
                    if let Some(child) = schema.get("additionalProperties") {
                        self.walk(
                            child,
                            schema_path,
                            kind,
                            value,
                            &child_pointer,
                            visited,
                            budget,
                            output,
                        );
                    }
                }
            }
        }
        if let Some(items) = value.as_array() {
            if let Some(schema_items) = schema.get("items") {
                for (index, value) in items.iter().enumerate() {
                    let child = schema_items
                        .as_array()
                        .and_then(|schemas| schemas.get(index))
                        .unwrap_or(schema_items);
                    self.walk(
                        child,
                        schema_path,
                        kind,
                        value,
                        &format!("{pointer}/{index}"),
                        visited,
                        budget,
                        output,
                    );
                }
            }
        }
        for keyword in ["allOf", "anyOf", "oneOf"] {
            for branch in schema
                .get(keyword)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                self.walk(
                    branch,
                    schema_path,
                    kind,
                    value,
                    pointer,
                    visited,
                    budget,
                    output,
                );
            }
        }
        if let Some(condition) = schema.get("if") {
            let condition = SchemaArc::from_value(condition);
            let requires = condition.get().get("x-salp-requires").is_some();
            let matches = schema_condition_matches(condition.get(), Some(value));
            let branches: &[&str] = match matches.filter(|_| !requires) {
                Some(true) => &["then"],
                Some(false) => &["else"],
                None => &["then", "else"],
            };
            for keyword in branches {
                if let Some(branch) = schema.get(*keyword) {
                    self.walk(
                        branch,
                        schema_path,
                        kind,
                        value,
                        pointer,
                        visited,
                        budget,
                        output,
                    );
                }
            }
        }
    }

    fn reference_may_index(&mut self, id: &str) -> bool {
        let document = id.split_once('#').map_or(id, |(document, _)| document);
        if let Some(known) = self.reach.get(document) {
            return *known;
        }
        let mut visited = HashSet::from([document.to_owned()]);
        let mut queue = std::collections::VecDeque::from([document.to_owned()]);
        while let Some(key) = queue.pop_front() {
            let known = self.reach.get(&key).copied();
            if known == Some(false) {
                continue;
            }
            if known == Some(true) || self.catalog.schemas.declares_index(&key) {
                self.reach.insert(document.to_owned(), true);
                return true;
            }
            let Ok(raw) = self.catalog.schemas.raw(&key).map(|raw| raw.to_value()) else {
                continue;
            };
            let mut references = Vec::new();
            index_graph::collect_document_references(&raw, &mut references);
            for reference in references {
                let target = schema_reference_key(&key, reference);
                if visited.insert(target.clone()) {
                    queue.push_back(target);
                }
            }
        }
        for key in visited {
            self.reach.insert(key, false);
        }
        false
    }
}

fn large_entity() -> Value {
    let groups = (0..250)
        .map(|index| {
            (
                format!("group_{index}"),
                json!({"minecraft:scale":{"value":index}}),
            )
        })
        .collect::<serde_json::Map<_, _>>();
    json!({
        "format_version": "1.20.0",
        "minecraft:entity": {
            "description": {"identifier": "demo:bench", "is_spawnable": true},
            "component_groups": groups,
            "components": {"minecraft:movement": {"value": 0.25}},
            "events": {"demo:grow": {"add": {"component_groups": ["group_1"]}}}
        }
    })
}

fn sample_documents() -> Vec<Value> {
    let mut documents = vec![large_entity()];
    let roots = [
        "minecraft:entity",
        "minecraft:item",
        "minecraft:block",
        "minecraft:client_entity",
        "minecraft:client_biome",
        "minecraft:biome",
        "minecraft:jigsaw",
        "minecraft:template_pool",
        "minecraft:structure_set",
        "minecraft:processor_list",
        "minecraft:color_grading_settings",
        "minecraft:water_settings",
        "minecraft:lighting_settings",
        "minecraft:atmosphere_settings",
        "minecraft:voxel_shape",
        "particle_effect",
    ];
    for version in ["1.16.0", "1.20.80", "1.21.70", "1.26.20"] {
        for root in roots {
            documents.push(json!({
                "format_version": version,
                root: {
                    "description": {"identifier": "demo:sample", "basic_render_parameters": {}},
                    "identifier": "demo:inline",
                    "components": {"minecraft:geometry": "geometry.sample", "minecraft:scale": {"value": 1}},
                    "permutations": [{"condition": "q.block_state('demo:on')", "components": {}}],
                    "states": {"demo:on": [false, true]}
                }
            }));
        }
    }
    documents.push(
        json!({"format_version": "1.26.40", "minecraft:poi_block": {"identifier": "demo:poi"}}),
    );
    documents.push(json!({"identifier": "demo:root", "tags": ["a", "b"]}));
    documents.push(json!("demo:string"));
    documents
}

#[test]
fn compiled_index_walk_matches_the_original_walker_on_bundled_schemas() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let documents = sample_documents();
    let mut nonempty = BTreeSet::new();
    for definition in catalog.definitions.iter() {
        if catalog.schemas.raw(&definition.schema).is_err() {
            continue;
        }
        for document in &documents {
            let expected = Legacy::values(&catalog, &definition.id, document);
            let parsed = salp_json::JsonDocument::parse(document.to_string());
            let actual = catalog.schema_index_values(&definition.id, parsed.root().unwrap());
            assert_eq!(actual, expected, "{} on {document}", definition.id);
            if !actual.is_empty() {
                nonempty.insert(definition.id.clone());
            }
        }
    }
    for kind in ["entity", "item", "block"] {
        assert!(nonempty.contains(kind), "no {kind} values in {nonempty:?}");
    }
}

#[test]
fn compiled_index_walk_matches_the_original_walker_on_override_schemas() {
    let mut catalog = BedrockCatalog::bundled().unwrap();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/entity/main.json".into(),
        json!({
            "definitions": {
                "tree": {
                    "properties": {
                        "name": {"x-salp-index": {"key": "name"}},
                        "children": {"items": {"$ref": "#/definitions/tree"}}
                    }
                }
            },
            "properties": {
                "identifier": {"x-salp-index": {"kind": "entity", "key": "identifier"}},
                "other": {"x-salp-index": {"kind": "item", "key": "other"}},
                "events": {"propertyNames": {"x-salp-index": {"key": "event"}}},
                "a~b/c": {"x-salp-index": {"key": "escaped"}},
                "tree": {"$ref": "#/definitions/tree"},
                "pair": {"items": [{"x-salp-index": {"key": "first"}}, {}]},
                "mode": {
                    "if": {"properties": {"kind": {"const": "a"}}},
                    "then": {"properties": {"value": {"x-salp-index": {"key": "a"}}}},
                    "else": {"properties": {"value": {"x-salp-index": {"key": "b"}}}}
                },
                "experiment": {
                    "if": {"x-salp-requires": {"experimentalGameplay": ["theWildUpdate"]}, "not": {}},
                    "then": {"x-salp-index": {"key": "with"}},
                    "else": {"x-salp-index": {"key": "without"}}
                }
            },
            "patternProperties": {"^tag_": {"x-salp-index": {"key": "tag"}}},
            "additionalProperties": {"anyOf": [{"x-salp-index": {"key": "extra"}}]}
        }),
    )]));
    let document = json!({
        "identifier": "demo:example",
        "other": "demo:other",
        "events": {"demo:tick": {}, "demo:tock": {}},
        "a~b/c": "escaped",
        "tree": {"name": "root", "children": [{"name": "leaf", "children": [{"name": "deep"}]}]},
        "pair": ["first", "second"],
        "mode": {"kind": "a", "value": "chosen"},
        "experiment": "either",
        "tag_one": "tagged",
        "loose": "extra"
    });
    let expected = Legacy::values(&catalog, "entity", &document);
    assert_eq!(expected.len(), 13, "{expected:#?}");
    let parsed = salp_json::JsonDocument::parse(document.to_string());
    assert_eq!(
        catalog.schema_index_values("entity", parsed.root().unwrap()),
        expected
    );
}

#[test]
fn properties_with_equal_name_hashes_keep_their_own_children() {
    // Equal lengths and last eight bytes, which is all the hash reads.
    let same = ["on:first_targets", "on:other_targets", "my:third_targets"];
    let unknown = "no:known_targets";
    let hash = index_graph::name_hash(unknown);
    assert!(same.iter().all(|name| index_graph::name_hash(name) == hash));
    let index = |key: &str| json!({"x-salp-index": {"key": key}});
    let mut properties = serde_json::Map::new();
    for (at, name) in same.iter().enumerate() {
        properties.insert((*name).into(), index(&format!("same{at}")));
    }
    // Neighbors on both sides of the group, short and empty names included.
    for at in 0..200 {
        properties.insert(format!("demo:name_{at}"), index(&format!("n{at}")));
    }
    for name in ["", "a", "b", "ab", "ba", "é"] {
        properties.insert(name.into(), index("short"));
    }
    // Known but not indexed, so it must not count as additional.
    properties.insert("is:plain_targets".into(), json!({}));
    let mut document: serde_json::Map<_, _> = properties
        .keys()
        .map(|name| (name.clone(), format!("value of {name}").into()))
        .collect();
    document.insert(unknown.into(), "additional".into());
    document.insert("demo:name_200".into(), "additional".into());
    for additional in [json!({}), index("extra")] {
        let mut catalog = BedrockCatalog::bundled().unwrap();
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
            "bedrock/schema/entity/main.json".into(),
            json!({"properties": properties, "additionalProperties": additional}),
        )]));
        // Whatever order the document has them in.
        let mut members: Vec<_> = document.iter().collect();
        for _ in 0..2 {
            members.reverse();
            let text: Vec<_> = members
                .iter()
                .map(|(name, value)| format!("{}:{value}", json!(name)))
                .collect();
            let parsed = salp_json::JsonDocument::parse(format!("{{{}}}", text.join(",")));
            let expected = Legacy::values(&catalog, "entity", &document.clone().into());
            let extra = if additional == json!({}) { 0 } else { 2 };
            assert_eq!(expected.len(), 209 + extra);
            assert_eq!(
                catalog.schema_index_values("entity", parsed.root().unwrap()),
                expected
            );
        }
    }
}

#[test]
fn pruning_unreachable_properties_preserves_patterns_and_additional_exclusions() {
    for additional in [json!({}), json!({"x-salp-index": {"key": "other"}})] {
        let mut catalog = BedrockCatalog::bundled().unwrap();
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
            "bedrock/schema/entity/main.json".into(),
            json!({
                "properties": {
                    "a": {}, "b": {"x-salp-index": {"key": "first"}},
                    "c": {}, "d": {"x-salp-index": {"key": "last"}}
                },
                "patternProperties": {"^c": {"x-salp-index": {"key": "pattern"}}},
                "additionalProperties": additional
            }),
        )]));
        let document = json!({"a":"ignored", "b":"B","c":"C","d":"D","e":"extra"});
        let expected = Legacy::values(&catalog, "entity", &document);
        let parsed = salp_json::JsonDocument::parse(document.to_string());
        assert_eq!(
            catalog.schema_index_values("entity", parsed.root().unwrap()),
            expected
        );
    }
}

#[test]
fn single_indexed_property_uses_the_visible_value_and_escapes_its_path() {
    let mut catalog = BedrockCatalog::bundled().unwrap();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/entity/main.json".into(),
        json!({
            "properties": {
                "ignored": {},
                "a~/b": {"x-salp-index": {"key": "name"}},
                "other": {"x-salp-index": {"kind": "item", "key": "other"}}
            }
        }),
    )]));
    let parsed =
        salp_json::JsonDocument::parse(r#"{"a~/b":"old","ignored":"skip","a~\u002fb":"new"}"#);
    let values = catalog.schema_index_values("entity", parsed.root().unwrap());
    assert_eq!(values.len(), 1);
    assert_eq!(values[0].path, "/a~0~1b");
    assert_eq!(values[0].value, "new");
}

#[test]
fn nested_pattern_matches_keep_the_parent_walks_remaining_children() {
    let mut catalog = BedrockCatalog::bundled().unwrap();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/entity/main.json".into(),
        json!({
            "patternProperties": {
                "^branch": {
                    "properties": {"x": {"x-salp-index": {"key": "named"}}},
                    "patternProperties": {".*": {"x-salp-index": {"key": "inner"}}}
                },
                ".*": {
                    "anyOf": [
                        {"x-salp-index": {"key": "outer"}},
                        {"properties": {"x": {"x-salp-index": {"key": "second"}}}}
                    ]
                }
            }
        }),
    )]));
    let document = json!({"branch_one": {"x": "one", "y": "two"}, "branch_two": {"x": "three"}, "tail": "four"});
    let expected = Legacy::values(&catalog, "entity", &document);
    assert!(expected
        .iter()
        .any(|value| value.cache_key == "second" && value.value == "three"));
    let parsed = salp_json::JsonDocument::parse(document.to_string());
    assert_eq!(
        catalog.schema_index_values("entity", parsed.root().unwrap()),
        expected
    );
}

#[test]
fn source_references_match_the_parsed_bundled_schemas() {
    let mut scratch = String::new();
    let mut compared = 0;
    for (key, text) in crate::compiled::json_sources() {
        let Ok(value) = super::sources::parse(key, text) else {
            continue;
        };
        let text = std::str::from_utf8(text).unwrap();
        let mut parsed = Vec::new();
        index_graph::collect_document_references(&value, &mut parsed);
        let mut parsed = parsed.into_iter().map(str::to_owned).collect::<Vec<_>>();
        let mut scanned = Vec::new();
        schema_reach::for_each_document_reference(text, &mut scratch, |document| {
            scanned.push(document.to_owned());
        });
        parsed.sort_unstable();
        scanned.sort_unstable();
        assert_eq!(scanned, parsed, "{key}");
        compared += 1;
    }
    assert!(compared > 1000, "{compared} documents");
}

#[test]
fn reachability_matches_the_original_search_on_bundled_schemas() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let reach = catalog.schemas.reach();
    let mut legacy = Legacy {
        catalog: &catalog,
        reach: HashMap::new(),
    };
    let mut reaching = 0;
    for key in catalog.schemas.keys() {
        let reaches = reach.reaches(reach.id(&key).unwrap());
        assert_eq!(reaches, legacy.reference_may_index(&key), "{key}");
        reaching += usize::from(reaches);
    }
    assert!(reaching > 0);
}

/// Reads all a damaged table names, which must not panic.
#[test]
fn damaged_index_graphs_fail_to_load_or_stay_in_bounds() {
    let mut catalog = BedrockCatalog::bundled().unwrap();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/entity/main.json".into(),
        json!({
            "x-salp-index": {"key": "root"},
            "definitions": {"tree": {"properties": {
                "name": {"x-salp-index": {"key": "name"}},
                "of": {"items": {"$ref": "#/definitions/tree"}}
            }}},
            "properties": {
                "tree": {"$ref": "#/definitions/tree"},
                "pair": {"items": [{}, {"x-salp-index": {"key": "second"}}]},
                "keys": {"propertyNames": {"x-salp-index": {"key": "key"}}}
            },
            "patternProperties": {"^t": {"x-salp-index": {"key": "pattern"}}},
            "additionalProperties": {"anyOf": [{"x-salp-index": {"key": "extra"}}]},
            "if": {"properties": {"other": {"const": "g"}}},
            "then": {"properties": {"other": {"x-salp-index": {"key": "then"}}}}
        }),
    )]));
    let table = index_graph::compile(
        &catalog,
        [("entity", "bedrock/schema/entity/main.json")].into_iter(),
    );
    let table = table.unwrap();
    let document = json!({
        "tree": {"name": "a", "of": [{"name": "b"}]}, "pair": ["c", "d"],
        "keys": {"e": 1}, "tag": "f", "other": "g"
    });
    let document = salp_json::JsonDocument::parse(document.to_string());
    let values = |table: &IndexGraphs| table.values("entity", document.root().unwrap());
    let whole = values(&IndexGraphs::decode(&table).unwrap());
    let keys: BTreeSet<_> = whole.iter().map(|value| &*value.cache_key).collect();
    assert_eq!(keys.len(), 6, "{keys:?}");
    for end in 0..table.len() {
        assert!(IndexGraphs::decode(&table[..end]).is_err(), "{end}");
    }
    let mut rejected = 0;
    for at in 0..table.len() {
        for flip in [1, 2, 0x80, 0xff] {
            let mut damaged = table.clone();
            damaged[at] ^= flip;
            match IndexGraphs::decode(&damaged) {
                Ok(table) => drop(values(&table)),
                Err(_) => rejected += 1,
            }
        }
    }
    assert!(rejected > table.len(), "{rejected} of {}", 4 * table.len());
}

#[test]
fn shared_index_keeps_both_outcomes_of_version_requirements() {
    let mut catalog = BedrockCatalog::bundled().unwrap();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/entity/main.json".into(),
        json!({"properties": {
            "format": {
                "if": {"x-salp-requires": {"formatVersion": {"minimum": "1.21.0"}}},
                "then": {"x-salp-index": {"key": "modern"}},
                "else": {"x-salp-index": {"key": "legacy"}}
            },
            "target": {
                "if": {"x-salp-requires": {"targetVersion": [">=", "1.21.0"]}},
                "then": {"x-salp-index": {"key": "current"}},
                "else": {"x-salp-index": {"key": "previous"}}
            }
        }}),
    )]));
    let document = salp_json::JsonDocument::parse(r#"{"format":"a","target":"b"}"#.to_owned());
    let values = catalog.schema_index_values("entity", document.root().unwrap());
    let keys: BTreeSet<_> = values.iter().map(|value| &*value.cache_key).collect();
    assert_eq!(
        keys,
        BTreeSet::from(["modern", "legacy", "current", "previous"])
    );
}

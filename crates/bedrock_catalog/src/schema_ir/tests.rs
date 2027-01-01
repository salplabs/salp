use super::bundle::{self, SchemaBundle, Source};
use super::*;
use serde::Deserialize;
use serde_json::json;

fn chunk(value: &Value) -> SchemaArc {
    SchemaArc::from_value(value)
}

#[test]
fn values_read_back_as_written() {
    let value = json!({
        "null": null, "yes": true, "no": false,
        "small": 7, "large": 1u64 << 40, "negative": -3, "float": 1.5,
        "max": u64::MAX, "min": i64::MIN,
        "text": "ünïcode", "empty": "",
        "items": [1, "two", [3], {"four": 4}],
        "nested": {"a": {"b": {"c": []}}}
    });
    let node = chunk(&value);
    assert_eq!(node.to_value(), value);
    assert!(node.get().equals(&value));
    assert_eq!(node.get().get("small").and_then(Schema::as_u64), Some(7));
    assert_eq!(
        node.get().get("negative").and_then(Schema::as_i64),
        Some(-3)
    );
    assert_eq!(node.get().get("float").and_then(Schema::as_f64), Some(1.5));
    assert!(node.get().get("float").unwrap().is_f64());
    assert_eq!(
        node.get().get("text").and_then(Schema::as_str),
        Some("ünïcode")
    );
    assert_eq!(
        node.get().pointer("/items/3/four").and_then(Schema::as_u64),
        Some(4)
    );
    assert_eq!(
        node.get().pointer("/nested/a/b/c").map(|c| c.is_array()),
        Some(true)
    );
    assert!(node.get().pointer("/items/9").is_none());
    assert!(node.get().pointer("/items/01").is_none());
}

#[test]
fn members_keep_their_authored_order_and_large_objects_are_searched() {
    let members: serde_json::Map<String, Value> = (0..40)
        .rev()
        .map(|index| (format!("key{index}"), json!(index)))
        .collect();
    let node = chunk(&Value::Object(members.clone()));
    let object = node.get().as_object().unwrap();
    assert!(object.keys().eq(members.keys().map(String::as_str)));
    for (key, value) in &members {
        assert_eq!(object.get(key).unwrap().to_value(), *value, "{key}");
    }
    assert!(object.get("key40").is_none() && !object.contains_key(""));
    assert_eq!(object.position("key39"), Some(0));
}

#[test]
fn keyword_keys_are_fixed_words_that_read_as_text() {
    let value = json!({"type": "object", "if": {"type": "string"}, "name": "if"});
    let node = chunk(&value);
    let object = node.get().as_object().unwrap();
    // Keys naming a keyword are keyword words; values stay strings.
    let if_key = object.key_node(object.position("if").unwrap());
    assert_eq!(if_key.tag(), Tag::Keyword);
    assert_eq!(if_key.as_str(), Some("if"));
    assert!(if_key.is_string());
    let name = object.get("name").unwrap();
    assert_eq!(name.tag(), Tag::String);
    assert_eq!(name.as_str(), Some("if"));
    assert_eq!(
        object
            .get("if")
            .and_then(|schema| schema.get("type"))
            .and_then(Schema::as_str),
        Some("string")
    );
    assert!(object.get("then").is_none() && object.get("nam").is_none());
    assert_eq!(node.to_value(), value);
    // Equal objects share one node whether a key is a keyword or not.
    assert!(node.get().same(chunk(&value).get()));
}

#[test]
fn members_iterate_by_key_in_small_and_large_objects() {
    for count in [0usize, 1, 5, 8, 9, 40] {
        let members: Vec<(String, Value)> = (0..count)
            .map(|index| (format!("k{}", (index * 7919) % 97), json!(index)))
            .collect();
        let value = Value::Object(members.iter().cloned().collect());
        let node = chunk(&value);
        let object = node.get().as_object().unwrap();
        let mut expected: Vec<&str> = object.keys().collect();
        expected.sort_unstable();
        let keys: Vec<&str> = object.iter_by_key().map(|(key, _)| key).collect();
        assert_eq!(keys, expected, "{count} members");
        for (key, schema) in object.iter_by_key() {
            assert!(object.get(key).unwrap().same(schema));
        }
    }
    let mixed = chunk(&json!({"type": 1, "a": 2, "z": 3, "$ref": 4}));
    let keys: Vec<&str> = mixed
        .get()
        .as_object()
        .unwrap()
        .iter_by_key()
        .map(|(key, _)| key)
        .collect();
    assert_eq!(keys, ["$ref", "a", "type", "z"]);
}

#[test]
fn large_string_arrays_are_searched_in_place() {
    let options: Vec<String> = (0..100).rev().map(|index| format!("v{index:03}")).collect();
    let node = chunk(&json!(options));
    let array = node.get().as_array().unwrap();
    assert!(array.is_sorted_strings());
    assert!(options.iter().all(|option| array.contains_str(option)));
    assert!(!array.contains_str("v100") && !array.contains_str(""));
    // Authored backwards, so the index leads from text order to the items.
    assert_eq!(array.sorted_index(0), Some(99));
    assert_eq!(array.sorted_index(100), None);
    for (text, start) in [("", 0), ("v042", 42), ("v0420", 43), ("v100", 100)] {
        assert_eq!(array.sorted_start(text), start, "{text:?}");
    }
    let small = chunk(&json!(["b", "a"]));
    assert!(!small.get().as_array().unwrap().is_sorted_strings());
    assert!(small.get().as_array().unwrap().contains_str("a"));
}

#[test]
fn equal_subtrees_are_stored_once() {
    let shared = json!({"type": "string", "enum": ["a", "b", "c"]});
    let value = json!({"one": shared, "two": shared, "three": [shared, shared]});
    let node = chunk(&value);
    let one = node.get().get("one").unwrap();
    let two = node.get().get("two").unwrap();
    assert_eq!(one.id(), two.id());
    assert_eq!(one.id(), node.get().pointer("/three/1").unwrap().id());
    let single = chunk(&json!({"one": shared})).chunk().len();
    assert!(node.chunk().len() < single + 64, "the copy is shared");
}

#[test]
fn nodes_deserialize_like_their_values() {
    #[derive(Debug, Deserialize, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct Spec {
        kind: String,
        count: Option<u32>,
        tags: Vec<String>,
        #[serde(default)]
        nested: Option<Box<Spec>>,
        mode: Mode,
    }
    #[derive(Debug, Deserialize, PartialEq)]
    #[serde(rename_all = "camelCase")]
    enum Mode {
        Plain,
        Wrapped { value: i64 },
    }
    let value = json!({
        "kind": "a", "count": null, "tags": ["x"],
        "nested": {"kind": "b", "count": 3, "tags": [], "mode": {"wrapped": {"value": -1}}},
        "mode": "plain"
    });
    let node = chunk(&value);
    assert_eq!(
        Spec::deserialize(node.get()).unwrap(),
        serde_json::from_value::<Spec>(value).unwrap()
    );
    assert!(Spec::deserialize(chunk(&json!({"kind": 1})).get()).is_err());
}

#[test]
fn corrupt_chunks_are_rejected() {
    let bytes = {
        let mut builder = Builder::new(Vec::new());
        builder.value(&json!({"a": [1, "b", {"c": null}], "d": 2.5}));
        builder.into_bytes()
    };
    Chunk::decode(Bytes::Owned(bytes.clone().into()), Vec::new()).unwrap();
    for at in 0..bytes.len() {
        for flip in [1u8, 0x80, 0xff] {
            let mut corrupt = bytes.clone();
            corrupt[at] ^= flip;
            // Corruption either fails validation or yields a chunk whose
            // every read stays in bounds.
            if let Ok(chunk) = Chunk::decode(Bytes::Owned(corrupt.into()), Vec::new()) {
                let words = chunk.sections.word_count as usize;
                let mut at = 0;
                while at < words {
                    let header = chunk.aggregate(at);
                    let tag = if header & OBJECT != 0 {
                        Tag::Object
                    } else {
                        Tag::Array
                    };
                    let node = chunk.node(word(tag, 0, at));
                    let _ = node.to_value();
                    if let Some(object) = node.as_object() {
                        let _ = object.iter_by_key().count();
                    }
                    let len = (header >> FLAG_BITS) as usize;
                    let entries = if header & OBJECT != 0 { len * 2 } else { len };
                    at += 1 + entries + if header & SORTED != 0 { len } else { 0 };
                }
            }
        }
    }
    assert!(Chunk::decode(
        Bytes::Owned(bytes[..bytes.len() - 1].to_vec().into()),
        Vec::new()
    )
    .is_err());
}

/// The predicate bundled documents compile with.
fn context_keywords(object: &serde_json::Map<String, Value>) -> bool {
    object.keys().any(|key| {
        matches!(
            key.as_str(),
            "x-salp-reference" | "x-salp-completion" | "x-salp-requires" | "x-salp-version"
        )
    })
}

#[test]
fn only_schema_positions_are_dynamic() {
    let mut builder = Builder::new(Vec::new());
    let root = builder.schema(
        &json!({
            "properties": {
                "static": {"type": "string"},
                "dynamic": {"x-salp-version": {"minimum": "1.0.0"}}
            },
            "default": {"x-salp-version": {}},
            "allOf": [{"x-salp-requires": {}}]
        }),
        &context_keywords,
    );
    let chunk = builder.finish();
    let root = chunk.node(root);
    assert!(root.has_dynamic() && !root.is_dynamic());
    assert!(!root.pointer("/properties/static").unwrap().has_dynamic());
    assert!(root.pointer("/properties/dynamic").unwrap().is_dynamic());
    assert!(root.pointer("/allOf/0").unwrap().is_dynamic());
    assert!(!root.get("default").unwrap().has_dynamic());
}

#[test]
fn projection_copies_only_the_paths_to_dynamic_objects() {
    let value = json!({
        "definitions": {"big": {"enum": (0..200).map(|i| format!("v{i}")).collect::<Vec<_>>()}},
        "properties": {
            "untouched": {"$ref": "#/definitions/big"},
            "version": {"x-salp-version": {"minimum": "1.0.0", "maximum": "1.0.0"}}
        }
    });
    let mut builder = Builder::new(Vec::new());
    let word = builder.schema(&value, &context_keywords);
    let raw = SchemaArc::new(Arc::new(builder.finish()), word);
    let context = crate::BedrockSchemaContext::default();
    let projected = project::project(&raw, &context, true).unwrap();

    let mut expected = value.clone();
    crate::schema_keywords::project_schema(&mut expected, &context, true).unwrap();
    // Members in the same order, not just equal maps.
    assert_eq!(projected.to_value().to_string(), expected.to_string());
    // The large static subtree is linked, not copied.
    assert!(projected.chunk().len() < raw.chunk().len() / 4);
    assert_eq!(
        projected.get().pointer("/definitions/big").unwrap().id(),
        raw.get().pointer("/definitions/big").unwrap().id()
    );
    // A document without dynamic objects projects to itself.
    let plain = chunk(&json!({"type": "object"}));
    assert_eq!(
        project::project(&plain, &context, false).unwrap().word(),
        plain.word()
    );
}

#[test]
fn projection_matches_value_projection_for_edits_of_every_kind() {
    let value = json!({
        "type": "object",
        "x-salp-requires": {"targetVersion": [">=", "1.21.0"]},
        "$ref": "#/definitions/base",
        "definitions": {"base": {"type": "object"}},
        "properties": {
            "a": {"x-salp-version": {"minimum": "9.9.9"}, "enum": ["x"]},
            "b": {
                "x-salp-reference": {"kind": "entity", "key": "identifier", "check": "exists"},
                "properties": {"inner": {"x-salp-version": {"maximum": "1.0.0"}}}
            },
            "c": {"x-salp-completion": {"source": "formatVersions"}}
        }
    });
    let mut builder = Builder::new(Vec::new());
    let word = builder.schema(&value, &context_keywords);
    let raw = SchemaArc::new(Arc::new(builder.finish()), word);
    let settings = crate::BedrockProjectSettings {
        target_version: Some("1.20.0".into()),
        ..Default::default()
    };
    let context = crate::BedrockSchemaContext::new(
        settings,
        Default::default(),
        Default::default(),
        None,
        Default::default(),
    );
    for validation in [false, true] {
        let mut expected = value.clone();
        crate::schema_keywords::project_schema(&mut expected, &context, validation).unwrap();
        let projected = project::project(&raw, &context, validation).unwrap();
        assert_eq!(
            projected.to_value().to_string(),
            expected.to_string(),
            "validation: {validation}"
        );
    }
}

fn load_bundle(files: &std::collections::BTreeMap<String, Vec<u8>>) -> SchemaBundle {
    SchemaBundle::load(&files[bundle::INDEX], {
        let files = files.clone();
        move |path| Ok(Bytes::Owned(files[path].clone().into()))
    })
    .unwrap()
}

#[test]
fn a_failed_read_of_a_chunk_is_tried_again() {
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
    let value = json!({"type": "string"});
    let source = Source {
        key: "a.json",
        value: &value,
        validation: None,
        references: Vec::new(),
    };
    let entries = [("a".to_owned(), "a.json".to_owned())];
    let outputs =
        bundle::compile(&[source], &entries, &context_keywords, &context_keywords).unwrap();
    let files: std::collections::BTreeMap<_, _> = outputs.into_iter().collect();
    let reads = AtomicUsize::new(0);
    let schemas = SchemaBundle::load(&files[bundle::INDEX].clone(), move |path| {
        if reads.fetch_add(1, Relaxed) == 0 {
            return Err("the drive is gone".into());
        }
        Ok(Bytes::Owned(files[path].clone().into()))
    })
    .unwrap();
    assert!(schemas.document("a.json").unwrap().is_err());
    assert!(schemas.document("a.json").unwrap().is_ok());
}

#[test]
fn bundles_split_documents_by_the_entries_reaching_them() {
    let shared = json!({"type": "string", "description": "shared by both entries"});
    let documents = [
        (
            "a/main.json",
            json!({"$ref": "../common.json", "properties": {"only_a": {"const": 1}}}),
        ),
        (
            "b/main.json",
            json!({"$ref": "../common.json", "properties": {"only_b": shared}}),
        ),
        ("common.json", json!({"properties": {"name": shared}})),
        (
            "bedrock/schema/general/vanilla/identifiers.json",
            json!({"description": "What vanilla has.", "enum": ["pig", "cow"]}),
        ),
        (
            "bedrock/schema/general/vanilla/new.json",
            json!({"enum": ["a new list"]}),
        ),
        ("loose.json", json!({"x-salp-version": {}})),
    ];
    let sources: Vec<Source<'_>> = documents
        .iter()
        .map(|(key, value)| Source {
            key,
            value,
            validation: None,
            references: if key.ends_with("main.json") {
                vec![
                    "common.json".into(),
                    "bedrock/schema/general/vanilla/identifiers.json".into(),
                    "bedrock/schema/general/vanilla/new.json".into(),
                ]
            } else {
                Vec::new()
            },
        })
        .collect();
    let entries = [
        ("a".to_owned(), "a/main.json".to_owned()),
        ("b".to_owned(), "b/main.json".to_owned()),
    ];
    let outputs =
        bundle::compile(&sources, &entries, &context_keywords, &context_keywords).unwrap();
    let files: std::collections::BTreeMap<_, _> = outputs.into_iter().collect();
    assert_eq!(
        files.keys().cloned().collect::<Vec<_>>(),
        [
            bundle::chunk_path("a"),
            bundle::chunk_path("b"),
            bundle::chunk_path(bundle::COMMON),
            bundle::INDEX.to_owned(),
            bundle::chunk_path(bundle::STANDALONE),
            bundle::chunk_path("vanillaIdentifiers"),
            bundle::chunk_path("vanillaNames"),
            bundle::chunk_path("vanillaPaths"),
        ]
    );
    let schemas = load_bundle(&files);
    schemas.check().unwrap();
    assert_eq!(
        bundle::document_chunks(&schemas),
        [
            ("a/main.json", "a"),
            ("b/main.json", "b"),
            ("common.json", "common"),
            (
                "bedrock/schema/general/vanilla/identifiers.json",
                "vanillaIdentifiers"
            ),
            ("bedrock/schema/general/vanilla/new.json", "vanillaNames"),
            ("loose.json", "standalone"),
        ]
        .map(|(key, chunk)| (key.to_owned(), chunk.to_owned()))
        .into()
    );
    for (key, value) in &documents {
        assert_eq!(
            schemas.document(key).unwrap().unwrap().to_value(),
            *value,
            "{key}"
        );
    }
    // A node both entries hold lives once, in the common chunk.
    let a = schemas.document("b/main.json").unwrap().unwrap();
    let common = schemas.document("common.json").unwrap().unwrap();
    assert_eq!(
        a.get().pointer("/properties/only_b").unwrap().id(),
        common.get().pointer("/properties/name").unwrap().id()
    );
    // Menus elsewhere show a list's description, but not its names.
    let texts: Vec<_> = (schemas.bundled(0).unwrap().strings())
        .filter_map(|text| text.as_str())
        .collect();
    assert!(texts.contains(&"What vanilla has."));
    assert!(!texts.contains(&"pig"));
    assert!(schemas.document("missing.json").is_none());
    assert!(SchemaBundle::load(b"SIX1", |_| unreachable!()).is_err());
}

#[test]
fn the_bundle_holds_a_chunk_per_schema_entry_beside_the_shared_ones() {
    let schemas = crate::compiled::schema_bundle().unwrap();
    schemas.check().unwrap();
    let sizes = schemas.chunk_sizes();
    let names: Vec<&str> = sizes.iter().map(|(name, _)| *name).collect();
    assert_eq!(names[..2], [bundle::COMMON, bundle::STANDALONE]);
    for entry in ["entity", "clientEntity", "item", "block", "manifest"] {
        assert!(names.contains(&entry), "{entry}");
    }
    let chunks = bundle::document_chunks(schemas);
    // A definition's root lives in its own chunk; shared fragments in common,
    // unless they are long lists of names.
    assert_eq!(chunks["bedrock/schema/entity/main.json"], "entity");
    assert_eq!(
        chunks["bedrock/schema/clientEntity/main.json"],
        "clientEntity"
    );
    assert_eq!(
        chunks["bedrock/schema/entity/general/filter.json"],
        bundle::COMMON
    );
    assert_eq!(
        chunks["bedrock/schema/general/vanilla/identifiers.json"],
        "vanillaIdentifiers"
    );
    // Entry chunks hold what only their entry reaches; the largest entries
    // keep most of their nodes to themselves.
    let size = |name: &str| sizes.iter().find(|(chunk, _)| *chunk == name).unwrap().1;
    assert!(size("entity") > size("clientEntity"), "{sizes:?}");
}

#[test]
fn decoding_rejects_unsorted_indexes_and_inexact_constants() {
    let options: Vec<String> = (0..SORTED_ITEMS)
        .map(|index| format!("v{index:02}"))
        .collect();
    let mut builder = Builder::new(Vec::new());
    builder.value(&json!(options));
    let bytes = builder.into_bytes();
    Chunk::decode(Bytes::Owned(bytes.clone().into()), Vec::new()).unwrap();
    // The array's sorted index is its last words: swap two of them.
    let mut unsorted = bytes.clone();
    let end = unsorted.len();
    let (a, b) = (end - 8, end - 4);
    let first: [u8; 4] = unsorted[a..b].try_into().unwrap();
    unsorted.copy_within(b..end, a);
    unsorted[b..end].copy_from_slice(&first);
    assert!(Chunk::decode(Bytes::Owned(unsorted.into()), Vec::new()).is_err());

    let mut builder = Builder::new(Vec::new());
    builder.value(&json!([null]));
    let mut bytes = builder.into_bytes();
    let at = bytes.len() - 4;
    // A constant word with index bits set reads as null but is not null.
    bytes[at..].copy_from_slice(&(NULL | 1 << TAG_BITS).to_le_bytes());
    assert!(Chunk::decode(Bytes::Owned(bytes.into()), Vec::new()).is_err());
}

#[test]
fn definitions_cannot_take_reserved_chunk_names() {
    let value = json!({});
    let sources = [Source {
        key: "index/main.json",
        value: &value,
        validation: None,
        references: Vec::new(),
    }];
    let entries = [("index".to_owned(), "index/main.json".to_owned())];
    let error =
        bundle::compile(&sources, &entries, &context_keywords, &context_keywords).unwrap_err();
    assert!(error.contains("reserved"), "{error}");
}

#[test]
fn loading_trusts_words_but_keeps_strings_sound() {
    let mut builder = Builder::new(Vec::new());
    builder.value(&json!({"a": ["text", {"b": [1, 2]}]}));
    let bytes = builder.into_bytes();
    // The last word is the outer object's value: point it past the chunk.
    let mut corrupt = bytes.clone();
    let at = corrupt.len() - 4;
    corrupt[at..].copy_from_slice(&word(Tag::Array, 0, 1 << 20).to_le_bytes());
    let corrupt: Arc<[u8]> = corrupt.into();
    assert!(Chunk::decode(Bytes::Owned(Arc::clone(&corrupt)), Vec::new()).is_err());
    Chunk::load(Bytes::Owned(corrupt), Vec::new()).unwrap();
    // Strings are read unchecked, so loading still rejects what is not
    // UTF-8.
    let mut text = bytes;
    let at = text
        .windows(4)
        .position(|window| window == b"text")
        .unwrap();
    text[at] = 0xff;
    assert!(Chunk::load(Bytes::Owned(text.into()), Vec::new()).is_err());
}

#[test]
fn checking_a_bundle_decodes_every_chunk_in_full() {
    let documents = [("a/main.json", json!({"properties": {"x": {"enum": ["y"]}}}))];
    let sources: Vec<Source<'_>> = documents
        .iter()
        .map(|(key, value)| Source {
            key,
            value,
            validation: None,
            references: Vec::new(),
        })
        .collect();
    let entries = [("a".to_owned(), "a/main.json".to_owned())];
    let mut files: std::collections::BTreeMap<_, _> =
        bundle::compile(&sources, &entries, &context_keywords, &context_keywords)
            .unwrap()
            .into_iter()
            .collect();
    load_bundle(&files).check().unwrap();
    let chunk = files.get_mut(&bundle::chunk_path("a")).unwrap();
    let at = chunk.len() - 4;
    chunk[at..].copy_from_slice(&word(Tag::Object, 0, 1 << 20).to_le_bytes());
    assert!(load_bundle(&files).check().is_err());
}

#[test]
fn a_menu_table_with_a_missing_name_is_an_error() {
    let mut builder = Builder::new(Vec::new());
    builder.value(&json!({"a": 1}));
    let mut bytes = builder.into_bytes();
    let table = menus::Columns {
        records: vec![menus::RecordWords {
            words: [word(Tag::String, 0, 1000), 0, 0, 0, 0],
            ..Default::default()
        }],
        ..Default::default()
    };
    bytes.extend(table.encode());
    let chunk = Chunk::load(Bytes::Owned(bytes.into()), Vec::new()).unwrap();
    assert!(chunk.check_menus(0).is_err());
    assert!(chunk.menus().is_none());
}

#[test]
fn a_menu_table_that_names_a_missing_mask_is_an_error() {
    for (masks, valid) in [(vec![vec![0]], true), (vec![], false)] {
        let mut builder = Builder::new(Vec::new());
        let node = builder.value(&json!({"a": 1}));
        let mut bytes = builder.into_bytes();
        let table = menus::Columns {
            menus: vec![(vec![menus::Part::Link { node, mask: 0 }], vec![], 0)],
            masks,
            ..Default::default()
        };
        bytes.extend(table.encode());
        let chunk = Chunk::load(Bytes::Owned(bytes.into()), Vec::new()).unwrap();
        assert_eq!(chunk.check_menus(0).is_ok(), valid);
    }
}

#[test]
fn decoding_regression_checks_keyword_roots() {
    let value = json!({"type":"string"});
    let sources = [Source {
        key: "a/main.json",
        value: &value,
        validation: None,
        references: Vec::new(),
    }];
    let entries = [("a".to_owned(), "a/main.json".to_owned())];
    let mut files: std::collections::BTreeMap<_, _> =
        bundle::compile(&sources, &entries, &context_keywords, &context_keywords)
            .unwrap()
            .into_iter()
            .collect();
    let mut index = files.remove(bundle::INDEX).unwrap();
    // The final document ends with its validation root and flags.
    let at = index.len() - 8;
    index[at..at + 4].copy_from_slice(&word(Tag::Keyword, 0, 1000).to_le_bytes());
    let schemas = SchemaBundle::load(&index, move |path| {
        Ok(Bytes::Owned(files[path].clone().into()))
    })
    .unwrap();
    assert!(schemas.check().is_err());
    assert!(schemas.form("a/main.json", true).unwrap().is_err());
}

#[test]
fn decoding_regression_rejects_nonfinite_numbers() {
    let mut builder = Builder::new(Vec::new());
    builder.value(&json!({"minimum":1.5}));
    let bytes = builder.into_bytes();
    let chunk = Chunk::decode(Bytes::Owned(bytes.clone().into()), Vec::new()).unwrap();
    let at = chunk.sections.numbers as usize;
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let mut invalid = bytes.clone();
        invalid[at..at + 8].copy_from_slice(&value.to_le_bytes());
        assert!(Chunk::decode(Bytes::Owned(invalid.into()), Vec::new()).is_err());
    }
}

#[test]
fn decoding_regression_rejects_duplicate_small_object_keys() {
    let mut builder = Builder::new(Vec::new());
    builder.value(&json!({"a":1,"b":2}));
    let mut bytes = builder.into_bytes();
    Chunk::decode(Bytes::Owned(bytes.clone().into()), Vec::new()).unwrap();
    let end = bytes.len();
    bytes.copy_within(end - 16..end - 12, end - 8);
    assert!(Chunk::decode(Bytes::Owned(bytes.into()), Vec::new()).is_err());
}

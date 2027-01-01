//! `x-salp-namespace`: namespaced spellings of a bundled string enum.
//!
//! Bedrock accepts many vanilla names both bare and as `minecraft:name`, and
//! some fields require the namespaced form. The keyword writes each name once:
//!
//! ```json
//! {"enum": ["set_count"], "x-salp-namespace": {"namespace": "minecraft", "optional": true}}
//! {"$ref": "#/definitions/unprefixed_item_identifiers", "x-salp-namespace": {"namespace": "minecraft"}}
//! ```
//!
//! The source is the node's `enum`, its `const`, or a `$ref` to a plain string
//! enum. `optional` yields `name, minecraft:name` pairs in authored order;
//! otherwise every name is namespaced. Expansion runs once, when
//! `cargo bedrock-data` compiles the schemas, and leaves a plain `enum` (or
//! `const`) behind, which the IR stores like any other: large results are
//! searched by the chunk's sorted index and branch selection reads them
//! unchanged; nothing downstream knows the keyword. Documents without it
//! cost one substring search.
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

use serde::Deserialize;
use serde_json::{Map, Value};

use crate::BedrockSchemaError;

pub(crate) const NAMESPACE_KEYWORD: &str = "x-salp-namespace";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Namespace {
    namespace: String,
    #[serde(default)]
    optional: bool,
}

/// Whether `source` may contain the keyword. A SIMD substring search over the
/// text costs under 1% of parsing it, less than walking the parsed nodes.
#[inline]
pub(crate) fn mentions_namespaces(source: &str) -> bool {
    static FINDER: std::sync::LazyLock<memchr::memmem::Finder<'static>> =
        std::sync::LazyLock::new(|| memchr::memmem::Finder::new(b"\"x-salp-namespace\""));
    FINDER.find(source.as_bytes()).is_some()
}

/// Expand every keyword node of `document`, stored at `key`. `load` parses
/// another bundled document without expanding it, so a `$ref` never recurses.
pub(crate) fn expand_namespaces(
    document: &mut Value,
    key: &str,
    load: impl Fn(&str) -> Result<Value, BedrockSchemaError>,
) -> Result<(), BedrockSchemaError> {
    let mut pointers = Vec::new();
    collect(
        document,
        NAMESPACE_KEYWORD,
        &mut String::new(),
        &mut pointers,
    );
    // Resolve every node against the authored document before replacing any,
    // so a local `$ref` sees its target as written.
    let expansions = pointers
        .into_iter()
        .map(|pointer| {
            let node = document
                .pointer(&pointer)
                .and_then(Value::as_object)
                .expect("collected keyword node");
            expand_node(node, document, key, &load)
                .map(|expanded| (pointer.clone(), expanded))
                .map_err(|message| error(key, &pointer, message))
        })
        .collect::<Result<Vec<_>, _>>()?;
    for (pointer, expanded) in expansions {
        let node = document
            .pointer_mut(&pointer)
            .and_then(Value::as_object_mut)
            .expect("collected keyword node");
        node.remove(NAMESPACE_KEYWORD);
        node.remove("$ref");
        node.remove("enum");
        node.remove("const");
        let (name, value) = expanded;
        node.insert(name.into(), value);
    }
    Ok(())
}

#[inline]
fn error(key: &str, pointer: &str, message: String) -> BedrockSchemaError {
    BedrockSchemaError::Data(format!("{key}#{pointer}: {NAMESPACE_KEYWORD}: {message}"))
}

/// Follow the same schema positions as the IR builder. Literal objects in
/// constants, examples and snippets can contain keyword names as ordinary data.
#[inline]
pub(super) fn collect(value: &Value, keyword: &str, pointer: &mut String, found: &mut Vec<String>) {
    use crate::schema_ir::{SCHEMA_KEYWORDS, SCHEMA_MAPS};
    use std::fmt::Write;

    let start = pointer.len();
    match value {
        Value::Object(object) => {
            if object.contains_key(keyword) {
                found.push(pointer.clone());
            }
            for (name, child) in object {
                if SCHEMA_MAPS.contains(&name.as_str()) {
                    if let Some(children) = child.as_object() {
                        for (key, schema) in children {
                            let _ = write!(
                                pointer,
                                "/{name}/{}",
                                salp_json::escape_pointer_segment_cow(key)
                            );
                            collect(schema, keyword, pointer, found);
                            pointer.truncate(start);
                        }
                    }
                } else if SCHEMA_KEYWORDS.contains(&name.as_str()) {
                    pointer.push('/');
                    pointer.push_str(name);
                    collect(child, keyword, pointer, found);
                    pointer.truncate(start);
                }
            }
        }
        Value::Array(items) => {
            for (index, child) in items.iter().enumerate() {
                let _ = write!(pointer, "/{index}");
                collect(child, keyword, pointer, found);
                pointer.truncate(start);
            }
        }
        _ => {}
    }
}

/// The keyword name (`enum` or `const`) and value that replace `node`'s source.
fn expand_node(
    node: &Map<String, Value>,
    document: &Value,
    key: &str,
    load: &impl Fn(&str) -> Result<Value, BedrockSchemaError>,
) -> Result<(&'static str, Value), String> {
    let spec = Namespace::deserialize(&node[NAMESPACE_KEYWORD]).map_err(|e| e.to_string())?;
    if spec.namespace.is_empty() || spec.namespace.contains(':') {
        return Err("namespace must be a non-empty name without `:`".into());
    }
    let sources = ["enum", "const", "$ref"]
        .into_iter()
        .filter(|name| node.contains_key(*name))
        .count();
    if sources != 1 {
        return Err("needs exactly one of `enum`, `const` or `$ref`".into());
    }
    let prefixed = |name: &str| {
        let mut prefixed = String::with_capacity(spec.namespace.len() + 1 + name.len());
        prefixed.push_str(&spec.namespace);
        prefixed.push(':');
        prefixed.push_str(name);
        Value::String(prefixed)
    };
    if let Some(name) = node.get("const") {
        let name = bare_name(name)?;
        return Ok(if spec.optional {
            ("enum", Value::Array(vec![name.into(), prefixed(name)]))
        } else {
            ("const", prefixed(name))
        });
    }
    let names = match node.get("enum") {
        Some(names) => names.as_array().ok_or("`enum` must be an array")?,
        None => {
            let reference = node["$ref"].as_str().ok_or("`$ref` must be a string")?;
            let (document_ref, fragment) = reference.split_once('#').unwrap_or((reference, ""));
            let loaded;
            let target_document = if document_ref.is_empty() {
                document
            } else {
                loaded = load(&super::schema_reference_key(key, document_ref))
                    .map_err(|e| e.to_string())?;
                &loaded
            };
            let target = target_document
                .pointer(fragment)
                .and_then(Value::as_object)
                .filter(|target| !target.contains_key(NAMESPACE_KEYWORD))
                .ok_or_else(|| format!("`$ref` {reference} must name a plain string enum"))?;
            return expand_names(
                target
                    .get("enum")
                    .and_then(Value::as_array)
                    .ok_or_else(|| format!("`$ref` {reference} must name a plain string enum"))?,
                &spec,
                prefixed,
            );
        }
    };
    expand_names(names, &spec, prefixed)
}

fn expand_names(
    names: &[Value],
    spec: &Namespace,
    prefixed: impl Fn(&str) -> Value,
) -> Result<(&'static str, Value), String> {
    let mut expanded = Vec::with_capacity(names.len() * (1 + usize::from(spec.optional)));
    for name in names {
        let name = bare_name(name)?;
        if spec.optional {
            expanded.push(Value::String(name.to_owned()));
        }
        expanded.push(prefixed(name));
    }
    Ok(("enum", Value::Array(expanded)))
}

#[inline]
fn bare_name(name: &Value) -> Result<&str, String> {
    let name = name.as_str().ok_or("names must be strings")?;
    if name.is_empty() || name.contains(':') {
        return Err(format!("`{name}` must be a bare name"));
    }
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn expand(mut document: Value) -> Result<Value, BedrockSchemaError> {
        let other = json!({"enum": ["acacia", "birch"]});
        expand_namespaces(
            &mut document,
            "bedrock/schema/general/example.json",
            |key| {
                assert_eq!(key, "bedrock/schema/general/other.json");
                Ok(other.clone())
            },
        )?;
        Ok(document)
    }

    #[test]
    fn optional_names_keep_authored_pairs() {
        let spec = json!({"namespace": "minecraft", "optional": true});
        assert_eq!(
            expand(json!({"enum": ["a", "b"], "x-salp-namespace": spec})).unwrap(),
            json!({"enum": ["a", "minecraft:a", "b", "minecraft:b"]})
        );
        assert_eq!(
            expand(json!({"type": "string", "const": "a", "x-salp-namespace": spec})).unwrap(),
            json!({"type": "string", "enum": ["a", "minecraft:a"]})
        );
    }

    #[test]
    fn required_names_come_from_enums_consts_and_references() {
        let spec = json!({"namespace": "minecraft"});
        assert_eq!(
            expand(json!({"const": "a", "x-salp-namespace": spec})).unwrap(),
            json!({"const": "minecraft:a"})
        );
        let document = json!({"definitions": {
            "bare": {"type": "string", "enum": ["oak"]},
            "local": {"type": "string", "$ref": "#/definitions/bare", "x-salp-namespace": spec},
            "other": {"$ref": "./other.json", "x-salp-namespace": spec}
        }});
        assert_eq!(
            expand(document).unwrap()["definitions"],
            json!({
                "bare": {"type": "string", "enum": ["oak"]},
                "local": {"type": "string", "enum": ["minecraft:oak"]},
                "other": {"enum": ["minecraft:acacia", "minecraft:birch"]}
            })
        );
    }

    #[test]
    fn bundled_documents_expand_to_both_spellings() {
        crate::BedrockCatalog::bundled().unwrap();
        let schemas = super::super::EmbeddedSchemas::bundled().unwrap();
        let identifiers = schemas
            .raw("bedrock/schema/general/vanilla/identifiers.json")
            .unwrap()
            .to_value();
        for kind in ["block", "item", "entity"] {
            let names = |name: String| identifiers["definitions"][name]["enum"].clone();
            let bare = names(format!("unprefixed_{kind}_identifiers"));
            let bare = bare.as_array().unwrap();
            assert!(bare.len() > 100, "{kind}");
            let expected: Vec<Value> = bare
                .iter()
                .map(|name| format!("minecraft:{}", name.as_str().unwrap()).into())
                .collect();
            assert_eq!(
                names(format!("prefixed_{kind}_identifiers")),
                Value::Array(expected)
            );
        }
        let items = crate::BedrockCatalog::bundled()
            .unwrap()
            .values_for_schema_reference(
                "bedrock/schema/general/vanilla/identifiers.json#/definitions/prefixed_item_identifiers",
                &Default::default(),
            );
        assert!(items.iter().any(|item| item == "minecraft:acacia_boat"));
        let biomes = |name: &str| {
            identifiers["definitions"][name]["enum"]
                .as_array()
                .unwrap()
                .clone()
        };
        let bare = biomes("unprefixed_biome_identifiers");
        let prefixed = biomes("prefixed_biome_identifiers");
        let either = biomes("biome_identifiers");
        assert_eq!(either.len(), 2 * bare.len());
        for name in ["ice_caves", "minecraft:ice_caves"] {
            assert!(either.contains(&json!(name)), "{name}");
        }
        assert!(prefixed.contains(&json!("minecraft:ice_caves")));
        assert!(prefixed.iter().all(|name| either.contains(name)));
        let groups = schemas
            .raw("bedrock/schema/general/vanilla/prefixedItemGroup.json")
            .unwrap()
            .to_value();
        assert!(groups["enum"]
            .as_array()
            .unwrap()
            .contains(&json!("minecraft:itemGroup.name.planks")));
        let general = schemas
            .raw("bedrock/schema/lootTable/general.json")
            .unwrap()
            .to_value();
        let functions = general["definitions"]["functions"]["enum"]
            .as_array()
            .unwrap();
        assert_eq!(
            &functions[..2],
            [
                json!("enchant_book_for_trading"),
                json!("minecraft:enchant_book_for_trading")
            ]
        );
        for key in schemas.keys() {
            let document = schemas.raw(&key).unwrap().to_value();
            let mut found = Vec::new();
            collect(&document, NAMESPACE_KEYWORD, &mut String::new(), &mut found);
            assert!(
                found.is_empty(),
                "{key} keeps {NAMESPACE_KEYWORD} at {found:?}"
            );
        }
    }

    #[test]
    fn malformed_declarations_are_errors() {
        for document in [
            json!({"enum": ["a"], "x-salp-namespace": {"namespace": "minecraft", "typo": true}}),
            json!({"enum": ["a"], "x-salp-namespace": {"namespace": "mine:craft"}}),
            json!({"enum": ["minecraft:a"], "x-salp-namespace": {"namespace": "minecraft"}}),
            json!({"enum": ["a"], "const": "a", "x-salp-namespace": {"namespace": "minecraft"}}),
            json!({"type": "string", "x-salp-namespace": {"namespace": "minecraft"}}),
            json!({"definitions": {
                "a": {"enum": ["a"], "x-salp-namespace": {"namespace": "minecraft"}},
                "b": {"$ref": "#/definitions/a", "x-salp-namespace": {"namespace": "minecraft"}}
            }}),
        ] {
            assert!(expand(document.clone()).is_err(), "{document}");
        }
    }
}

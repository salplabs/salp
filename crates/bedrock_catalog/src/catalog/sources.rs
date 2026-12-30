//! The authored schema documents, which only the bundle compiler (and tests
//! checking it) read: hosts load the compiled IR instead.

use super::{
    namespaces,
    reference_kinds::{
        index_declarations, mentions_index, ReferenceKinds, Resolver, REFERENCE_KINDS,
    },
    schema_reference_key, BedrockSchemaError, BUNDLED_SCHEMA_URL, CONTEXT_KEYWORDS,
};
use serde_json::{Map, Value};
use std::{
    collections::BTreeMap,
    sync::{Arc, OnceLock},
};

/// Documents' JSON text by key.
type Documents = BTreeMap<String, Arc<[u8]>>;

/// The documents by key, and the table of names their references follow.
struct Authored {
    documents: Documents,
    names: ReferenceKinds,
}

/// Every bundled document's text by key, after `x-salp-namespace`
/// expansion and with each reference's `check`: the compiler's process data
/// holds the checkout's sources; test processes, whose installed bundle holds
/// only the IR, read the checkout.
pub(crate) fn json_sources() -> &'static Documents {
    try_json_sources().unwrap_or_else(|error| panic!("{error}"))
}

/// [`json_sources`], or what is wrong with the authored documents.
pub(crate) fn try_json_sources() -> Result<&'static Documents, String> {
    static SOURCES: OnceLock<Result<Documents, String>> = OnceLock::new();
    SOURCES
        .get_or_init(|| expand(&authored()?).map_err(|error| error.to_string()))
        .as_ref()
        .map_err(Clone::clone)
}

fn authored() -> Result<Authored, String> {
    let data =
        salp_bedrock_data::BedrockDataHandle::current().map_err(|error| error.to_string())?;
    let files: Documents = data
        .files("schema/")
        .map_err(|error| error.to_string())?
        .into_iter()
        .filter(|file| {
            file.path()
                .extension()
                .is_some_and(|extension| extension == "json")
        })
        .map(|file| {
            (
                file.path().to_string_lossy().into_owned(),
                Arc::from(file.contents()),
            )
        })
        .collect();
    if !files.is_empty() {
        let names = data
            .text(REFERENCE_KINDS)
            .map_err(|error| error.to_string())?;
        return Ok(Authored {
            documents: files,
            names: ReferenceKinds::parse(&names)?,
        });
    }
    let source = salp_bedrock_data::checkout::source_directory();
    let sources = salp_bedrock_data::checkout::read_sources(&source)
        .map_err(|error| format!("{}: {error}", source.display()))?;
    let names = sources
        .get(REFERENCE_KINDS)
        .ok_or_else(|| format!("missing {REFERENCE_KINDS}"))?;
    let names = ReferenceKinds::parse(&String::from_utf8_lossy(names))?;
    let documents = sources
        .into_iter()
        .filter_map(|(path, bytes)| {
            let key = path.strip_prefix("schema/")?.to_owned();
            key.ends_with(".json").then(|| {
                // As the bundle compiler minifies them.
                let text = String::from_utf8_lossy(&bytes);
                (key, Arc::from(salp_json::minify_json(&text).into_bytes()))
            })
        })
        .collect();
    Ok(Authored { documents, names })
}

/// Fail for each name of the table that nothing collects: no lightning rule
/// (`collects` knows them), no `x-salp-index`.
pub(crate) fn check_collected_names(collects: impl Fn(&str, &str) -> bool) -> Result<(), String> {
    let Authored { documents, names } = authored()?;
    let mut declared = Vec::new();
    for (key, source) in &documents {
        if !mentions_index(source) {
            continue;
        }
        let document = parse(key, source).map_err(|error| error.to_string())?;
        declared.extend(index_declarations(&document));
    }
    names.check_filled(|kind, key| {
        collects(kind, key)
            || declared.iter().any(|(owner, declared)| {
                declared == key && owner.as_deref().is_none_or(|owner| owner == kind)
            })
    })
}

/// A document's text as a value.
pub(crate) fn parse(key: &str, source: &[u8]) -> Result<Value, BedrockSchemaError> {
    let source = std::str::from_utf8(source)
        .map_err(|error| BedrockSchemaError::Data(format!("schema/{key}: {error}")))?;
    Ok(salp_json::JsonDocument::parse_strict(source, None)
        .map_err(|error| BedrockSchemaError::Data(format!("schema/{key}: {error}")))?
        .root_value()
        .unwrap_or(Value::Null))
}

/// Every document as the IR stores it, the changed ones written back as JSON
/// text: `x-salp-namespace` expanded, which reads the documents as authored,
/// and each reference's `check` set from the table.
fn expand(authored: &Authored) -> Result<Documents, BedrockSchemaError> {
    let Authored { documents, names } = authored;
    let mut expanded = documents.clone();
    let mut references = Resolver::new(names);
    for (key, source) in documents {
        let text = std::str::from_utf8(source)
            .map_err(|error| BedrockSchemaError::Data(format!("schema/{key}: {error}")))?;
        let namespaces = namespaces::mentions_namespaces(text);
        let refers = Resolver::mentions(text);
        if !namespaces && !refers {
            continue;
        }
        let mut value = parse(key, source)?;
        if namespaces {
            namespaces::expand_namespaces(&mut value, key, |key| {
                let source = documents.get(key).ok_or_else(|| {
                    BedrockSchemaError::Data(format!("missing bundled schema {key}"))
                })?;
                parse(key, source)
            })?;
        }
        if refers {
            references.resolve(&mut value, key);
        }
        let json = serde_json::to_string(&value)
            .map_err(|error| BedrockSchemaError::Data(format!("schema/{key}: {error}")))?;
        expanded.insert(key.clone(), Arc::from(json.into_bytes()));
    }
    references.finish().map_err(BedrockSchemaError::Data)?;
    Ok(expanded)
}

/// Objects projection rewrites in a context: those using a keyword that
/// reads one.
fn dynamic(object: &Map<String, Value>) -> bool {
    CONTEXT_KEYWORDS.iter().any(|keyword| {
        crate::schema_keywords::reads_context(object, std::str::from_utf8(keyword).expect("ASCII"))
    })
}

/// Rewrite every `$ref` of document `key`'s schemas to the bundled URL of
/// the document it names. Equal nodes share one word across documents, so a
/// relative or same-document reference would otherwise mean different targets
/// wherever it is shared; absolute, a reference node identifies its target.
/// Only schema positions are rewritten, as the IR builder reads them: data
/// such as `default` or snippet bodies keeps any `$ref` key it holds.
pub(crate) fn absolute_references(key: &str, schema: &mut Value) {
    use crate::schema_ir::{SCHEMA_KEYWORDS, SCHEMA_MAPS};
    match schema {
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| absolute_references(key, item)),
        Value::Object(map) => {
            for (name, child) in map.iter_mut() {
                if name == "$ref" {
                    if let Some(reference) = child.as_str() {
                        let (document, fragment) =
                            reference.split_once('#').unwrap_or((reference, ""));
                        let target = if document.is_empty() {
                            key.to_owned()
                        } else {
                            schema_reference_key(key, document)
                        };
                        *child = Value::String(format!("{BUNDLED_SCHEMA_URL}{target}#{fragment}"));
                    }
                } else if SCHEMA_MAPS.contains(&name.as_str()) {
                    if let Value::Object(children) = child {
                        children
                            .values_mut()
                            .for_each(|child| absolute_references(key, child));
                    }
                } else if SCHEMA_KEYWORDS.contains(&name.as_str()) {
                    absolute_references(key, child);
                }
            }
        }
        _ => {}
    }
}

/// Every document key a `$ref` in `value` names.
fn references(key: &str, value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (name, child) in map {
                if name == "$ref" {
                    if let Some(reference) = child.as_str() {
                        let document = reference.split_once('#').map_or(reference, |(d, _)| d);
                        if !document.is_empty() {
                            out.push(schema_reference_key(key, document));
                        }
                    }
                }
                references(key, child, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|item| references(key, item, out)),
        _ => {}
    }
}

/// Compile the expanded documents into the IR index and chunks. `entries`
/// are the file definitions' `(id, schema document)`. Every document is
/// projected in both modes first, so an unknown keyword fails the build
/// rather than the first file that reaches it.
pub(crate) fn compile_ir(entries: &[(String, String)]) -> Result<Vec<(String, Vec<u8>)>, String> {
    // Validation forms list the bundled format versions; without them every
    // version range would project to `not: {}` and ship that way.
    let versions = salp_bedrock_data::format_versions().map_err(|error| error.to_string())?;
    if versions.is_empty() {
        return Err("the Bedrock format versions are empty".into());
    }
    let sources = json_sources();
    let mut values = Vec::with_capacity(sources.len());
    for (key, source) in sources {
        let mut value = parse(key, source).map_err(|error| error.to_string())?;
        crate::schema_keywords::compose_requirements(&mut value)
            .map_err(|error| format!("schema/{key}: {error}"))?;
        absolute_references(key, &mut value);
        for validation in [false, true] {
            let mut projected = value.clone();
            crate::schema_keywords::project_schema(
                &mut projected,
                &crate::BedrockSchemaContext::default(),
                validation,
            )
            .map_err(|error| format!("schema/{key}: {error}"))?;
        }
        let mut validation = value.clone();
        crate::schema_keywords::project_validation_static(&mut validation)
            .map_err(|error| format!("schema/{key}: {error}"))?;
        // Compiled even when unchanged: it marks fewer objects dynamic.
        values.push((key.as_str(), value, Some(validation)));
    }
    let documents: Vec<crate::schema_ir::bundle::Source<'_>> = values
        .iter()
        .map(|(key, value, validation)| {
            let mut referenced = Vec::new();
            references(key, value, &mut referenced);
            referenced.sort();
            referenced.dedup();
            crate::schema_ir::bundle::Source {
                key,
                value,
                validation: validation.as_ref(),
                references: referenced,
            }
        })
        .collect();
    crate::schema_ir::bundle::compile(&documents, entries, &dynamic, &|object| {
        dynamic(object) && !crate::schema_keywords::validation_static(object)
    })
}

/// Which of the bundled documents reach which, read after expansion: an
/// expanded document no longer follows the `$ref`s it consumed.
pub(super) fn reach() -> &'static super::schema_reach::SchemaReach {
    static REACH: OnceLock<super::schema_reach::SchemaReach> = OnceLock::new();
    REACH.get_or_init(|| {
        let sources = json_sources().iter();
        super::schema_reach::SchemaReach::build(
            sources.map(|(key, bytes)| (key.as_str(), &bytes[..])),
            std::iter::empty(),
        )
    })
}

#[test]
fn decoding_regression_escaped_reference_keys_take_their_policy() {
    let names = ReferenceKinds::parse(
        r#"{"names":{},"files":{"behaviorPack/functions":{"reportWithoutVanilla":"test"}},"declare":{"functions":["behaviorPack/functions"]}}"#,
    )
    .unwrap();
    let mut documents = Documents::new();
    for (key, keyword) in [
        ("a.json", "x-salp-reference"),
        ("b.json", r"x-salp-\u0072eference"),
    ] {
        let text = format!(
            r#"{{"{keyword}":{{"path":{{"pack":"behaviorPack","directory":"functions","extensions":[".mcfunction"]}}}}}}"#
        );
        documents.insert(key.into(), Arc::from(text.into_bytes()));
    }
    let expanded = expand(&Authored { documents, names }).unwrap();
    for key in ["a.json", "b.json"] {
        let document = parse(key, &expanded[key]).unwrap();
        assert_eq!(document["x-salp-reference"]["check"], "exists", "{key}");
    }
}

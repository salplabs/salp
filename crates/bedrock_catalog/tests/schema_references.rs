//! Vendored JSONC schemas parse and every local `$ref` (file and JSON Pointer) resolves.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde_json::Value;

const SCHEMA_URL: &str = "file:///data/packages/minecraftBedrock/schema/";

fn schema_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../bedrock/bedrock_data/schema")
}

fn json_files(directory: &Path, files: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            json_files(&path, files);
        } else if path.extension().is_some_and(|ext| ext == "json") {
            files.push(path);
        }
    }
}

/// Lexically resolves `.` and `..` so missing targets still compare by path.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// Decodes `%XX` groups as UTF-8, replacing malformed sequences, like URL paths.
fn unquote(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let hex = bytes
            .get(index + 1..index + 3)
            .and_then(|digits| std::str::from_utf8(digits).ok())
            .and_then(|digits| u8::from_str_radix(digits, 16).ok());
        match (bytes[index], hex) {
            (b'%', Some(byte)) => {
                out.push(byte);
                index += 3;
            }
            (byte, _) => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn references<'a>(node: &'a Value, out: &mut Vec<&'a str>) {
    match node {
        Value::Object(map) => {
            if let Some(Value::String(reference)) = map.get("$ref") {
                out.push(reference);
            }
            map.values().for_each(|child| references(child, out));
        }
        Value::Array(items) => items.iter().for_each(|child| references(child, out)),
        _ => {}
    }
}

fn pointer_resolves(document: &Value, pointer: &str) -> bool {
    let mut value = document;
    for token in unquote(pointer)[1..].split('/') {
        let part = token.replace("~1", "/").replace("~0", "~");
        value = match value {
            Value::Object(map) => match map.get(&part) {
                Some(child) => child,
                None => return false,
            },
            Value::Array(items) => {
                let Ok(index) = part.trim().parse::<i64>() else {
                    return false;
                };
                let index = if index < 0 {
                    items.len() as i64 + index
                } else {
                    index
                };
                match usize::try_from(index)
                    .ok()
                    .and_then(|index| items.get(index))
                {
                    Some(child) => child,
                    None => return false,
                }
            }
            _ => return false,
        };
    }
    true
}

/// Every vendored schema by path, and what is wrong with those that don't parse.
fn vendored_schemas(root: &Path) -> (BTreeMap<PathBuf, Value>, Vec<String>) {
    let mut files = Vec::new();
    json_files(root, &mut files);
    files.sort();
    let mut errors = Vec::new();
    let mut documents = BTreeMap::new();
    for path in files {
        let label = path.strip_prefix(root).unwrap().display().to_string();
        match fs::read(&path)
            .map_err(|error| error.to_string())
            .and_then(|bytes| String::from_utf8(bytes).map_err(|error| error.to_string()))
            .and_then(|text| {
                salp_json::JsonDocument::parse_tolerant(text.as_str(), None)
                    .map_err(|error| error.to_string())?
                    .root_value()
                    .ok_or_else(|| "empty document".to_owned())
            }) {
            Ok(document) => {
                documents.insert(normalize(&path), document);
            }
            Err(error) => errors.push(format!("{label}: {error}")),
        }
    }
    (documents, errors)
}

/// The types `schema` names itself or through the references it follows.
fn types<'a>(
    documents: &'a BTreeMap<PathBuf, Value>,
    path: &Path,
    schema: &'a Value,
    out: &mut Vec<&'a str>,
) {
    match &schema["type"] {
        Value::String(kind) => out.push(kind),
        Value::Array(kinds) => out.extend(kinds.iter().filter_map(Value::as_str)),
        _ => {}
    }
    let Some((target, pointer)) = schema["$ref"]
        .as_str()
        .map(|reference| reference.split_once('#').unwrap_or((reference, "")))
    else {
        return;
    };
    let target = match target {
        "" => path.to_path_buf(),
        target => normalize(&path.parent().unwrap().join(unquote(target))),
    };
    let referenced = documents
        .get(&target)
        .and_then(|document| document.pointer(&unquote(pointer)));
    if let Some(referenced) = referenced.filter(|next| !std::ptr::eq(*next, schema)) {
        types(documents, &target, referenced, out);
    }
}

/// A default list belongs to the list, not to its items: the editor would offer
/// the whole list as one item.
#[test]
fn only_lists_have_lists_as_their_default() {
    fn check(
        documents: &BTreeMap<PathBuf, Value>,
        path: &Path,
        schema: &Value,
        counts: &mut (usize, Vec<String>),
    ) {
        match schema {
            Value::Object(map) => {
                if map.get("default").is_some_and(Value::is_array) {
                    let mut kinds = Vec::new();
                    types(documents, path, schema, &mut kinds);
                    counts.0 += 1;
                    if !kinds.is_empty() && !kinds.contains(&"array") {
                        let default = &map["default"];
                        let place = format!("{}: {default} for {kinds:?}", path.display());
                        counts.1.push(place);
                    }
                }
                map.values()
                    .for_each(|child| check(documents, path, child, counts));
            }
            Value::Array(items) => items
                .iter()
                .for_each(|child| check(documents, path, child, counts)),
            _ => {}
        }
    }
    let (documents, _) = vendored_schemas(&normalize(&schema_root()));
    let mut counts = (0, Vec::new());
    for (path, document) in &documents {
        check(&documents, path, document, &mut counts);
    }
    assert!(counts.0 >= 5, "found the lists");
    assert!(counts.1.is_empty(), "{}", counts.1.join("\n"));
}

#[test]
fn vendored_schemas_parse_and_local_references_resolve() {
    let root = normalize(&schema_root());
    let (documents, mut errors) = vendored_schemas(&root);
    let mut checked = 0;
    for (path, document) in &documents {
        let label = path.strip_prefix(&root).unwrap().display().to_string();
        let mut found = Vec::new();
        references(document, &mut found);
        for reference in found {
            let (target, pointer) = match reference.split_once('#') {
                Some((target, pointer)) => (target, Some(pointer)),
                None => (reference, None),
            };
            let destination = if let Some(relative) = target.strip_prefix(SCHEMA_URL) {
                normalize(&root.join(unquote(relative)))
            } else if target.contains(':') {
                continue;
            } else if target.is_empty() {
                path.clone()
            } else {
                normalize(&path.parent().unwrap().join(unquote(target)))
            };
            checked += 1;
            let Some(target) = documents.get(&destination) else {
                errors.push(format!("{label}: missing {reference}"));
                continue;
            };
            match pointer {
                Some(pointer) if !pointer.is_empty() && !pointer.starts_with('/') => {
                    errors.push(format!("{label}: unsupported fragment {reference}"));
                }
                Some(pointer) if !pointer.is_empty() && !pointer_resolves(target, pointer) => {
                    errors.push(format!("{label}: missing pointer {reference}"));
                }
                _ => {}
            }
        }
    }
    assert!(documents.len() > 100 && checked > 100, "schemas were found");
    assert!(
        errors.is_empty(),
        "Schema reference errors:\n  {}",
        errors.join("\n  ")
    );
}

#[test]
fn pointers_and_escapes_follow_json_pointer_rules() {
    let document = serde_json::json!({ "a/b": { "~c": [1, 2, { "d": true }] } });
    assert!(pointer_resolves(&document, "/a~1b/~0c/2/d"));
    assert!(pointer_resolves(&document, "/a~1b/~0c/-1"));
    assert!(pointer_resolves(&document, "/a%7E1b/~0c/0"));
    assert!(!pointer_resolves(&document, "/a~1b/~0c/3"));
    assert!(!pointer_resolves(&document, "/missing"));
    assert_eq!(unquote("a%20b%E2%9C%93%zz"), "a b✓%zz");
}

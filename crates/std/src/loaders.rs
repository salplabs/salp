#![allow(clippy::result_large_err)] // diagnostics retain source spans by value

use std::collections::BTreeMap;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use web_time::Instant;

use camino::{Utf8Path, Utf8PathBuf};
use salp_json::JsonParseError;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use salp_json::{parse_transformer_statements, ParseError};
use salp_pipeline::{AppliedTransformer, BuiltinLoadError, LoadOutput, ModuleContent};
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use salp_pipeline::{GeneratorProfile, VirtualFileInput};
use salp_project_config::BuildMode;
use salp_script::ScriptError;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use salp_script::{GeneratorOutput, ScriptValue};
use serde_json::Value;
use thiserror::Error;

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use salp_bundler::prepare_script_source;
use salp_bundler::{transpile_with_literals, SourceMapMode};
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use salp_pipeline::stringify_json_text_raw;

#[derive(Debug, Error)]
pub enum LoaderError {
    #[error(transparent)]
    Script(#[from] ScriptError),
    #[error(transparent)]
    Json(#[from] JsonParseError),
    #[error(transparent)]
    Transformer(#[from] salp_json::TransformerParseDiagnostic),
    #[error("{0}")]
    Message(String),
}

fn plain_load(
    content: ModuleContent,
    transformers: Vec<AppliedTransformer>,
    output_path: Utf8PathBuf,
    passthrough: bool,
) -> LoadOutput {
    LoadOutput::plain(content, transformers, output_path, passthrough)
}

/// Run a generator script whose source was already bundled and transpiled by
/// `BuiltinPipeline::prepare_load`.
pub(crate) fn load_generator(
    path: &Utf8Path,
    bytes: &[u8],
    mode: BuildMode,
    cancellation: &Arc<AtomicBool>,
) -> Result<LoadOutput, LoaderError> {
    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    {
        if !matches!(path.extension(), Some("js" | "mjs" | "ts" | "mts")) {
            return Err(LoaderError::Message(
                "generator scripts must use .gen.js, .gen.mjs, .gen.ts, or .gen.mts".into(),
            ));
        }
        load_javascript_generator_inner(path, bytes, mode, true, Some(cancellation.clone()))
    }
    #[cfg(not(any(feature = "native-quickjs", feature = "wasm")))]
    {
        let _ = (path, bytes, mode, cancellation);
        Err(LoaderError::Message(
            "JavaScript scripting is unavailable in this build".into(),
        ))
    }
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn transformer_loader_error(path: &Utf8Path, source: &str, error: ParseError) -> LoaderError {
    LoaderError::Transformer(error.into_diagnostic(path.as_str(), source))
}

impl From<BuiltinLoadError> for LoaderError {
    fn from(error: BuiltinLoadError) -> Self {
        match error {
            BuiltinLoadError::Utf8(error) => Self::Message(error.to_string()),
            BuiltinLoadError::Transformer(error) => Self::Transformer(error),
            BuiltinLoadError::Json(error) => Self::Json(error),
            BuiltinLoadError::Options(message) => Self::Message(message),
        }
    }
}

/// The JSON loader, generated files included, following the
/// `options.transformers` convention.
pub(crate) fn load_json(
    path: &Utf8Path,
    bytes: &[u8],
    mode: BuildMode,
    options: &std::collections::BTreeMap<String, serde_json::Value>,
) -> Result<LoadOutput, LoaderError> {
    salp_pipeline::load_json(path, bytes, mode, options).map_err(Into::into)
}
pub(crate) fn load_lang(path: &Utf8Path, bytes: &[u8]) -> Result<LoadOutput, LoaderError> {
    salp_pipeline::load_lang(path, bytes).map_err(Into::into)
}

/// `minify` and `sourceMap` of the `script` loader, bundled or not.
pub(crate) fn script_output(
    options: Option<&BTreeMap<String, Value>>,
    mode: BuildMode,
) -> (bool, SourceMapMode) {
    let option = |name| options.and_then(|options| options.get(name));
    let debug = mode == BuildMode::Debug;
    let minify = option("minify").and_then(Value::as_bool).unwrap_or(!debug);
    let source_map = match option("sourceMap") {
        Some(value) => SourceMapMode::from_option(value, debug),
        None if debug => SourceMapMode::External,
        None => SourceMapMode::Off,
    };
    (minify, source_map)
}

/// One script on its own, for `"bundle": false`.
pub(crate) fn load_unbundled_script(
    path: &Utf8Path,
    bytes: &[u8],
    mode: BuildMode,
    options: &BTreeMap<String, Value>,
) -> Result<LoadOutput, LoaderError> {
    let source = std::str::from_utf8(bytes).map_err(|e| LoaderError::Message(e.to_string()))?;
    let (minify, source_map) = script_output(Some(options), mode);
    let result = transpile_with_literals(
        path.as_str(),
        source,
        minify,
        source_map,
        crate::embedded::script_rules(mode, minify),
    )
    .map_err(|e| LoaderError::Message(e.to_string()))?;
    let mut output = path.to_owned();
    if let Some(stem) = path.file_stem() {
        output = path
            .parent()
            .unwrap_or(Utf8Path::new(""))
            .join(format!("{stem}.js"));
    }

    let mut children = Vec::new();
    if let Some(map) = result.map {
        let map_path = Utf8PathBuf::from(format!("{output}.map"));
        children.push((
            map_path.clone(),
            plain_load(
                ModuleContent::bytes(map.into_bytes()),
                vec![],
                map_path,
                false,
            ),
        ));
    }

    Ok(LoadOutput {
        content: ModuleContent::javascript(result.code),
        transformers: vec![],
        output_path: output,
        passthrough: false,
        omit: false,
        children,
        virtual_files: vec![],
        format: None,
        generator_profile: None,
    })
}

/// Run an unprepared generator source (TypeScript is transpiled here).
#[cfg(all(test, any(feature = "native-quickjs", feature = "wasm")))]
fn load_javascript_generator(
    path: &Utf8Path,
    bytes: &[u8],
    mode: BuildMode,
) -> Result<LoadOutput, LoaderError> {
    load_javascript_generator_inner(path, bytes, mode, false, None)
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn load_javascript_generator_inner(
    path: &Utf8Path,
    bytes: &[u8],
    mode: BuildMode,
    source_is_prepared: bool,
    cancellation: Option<Arc<AtomicBool>>,
) -> Result<LoadOutput, LoaderError> {
    let source = std::str::from_utf8(bytes).map_err(|e| LoaderError::Message(e.to_string()))?;
    let setup_started = Instant::now();
    let transpiled;
    let source = if !source_is_prepared && matches!(path.extension(), Some("ts" | "mts")) {
        transpiled = prepare_script_source(path, source.to_owned())
            .map_err(|e| LoaderError::Message(e.to_string()))?;
        transpiled.as_str()
    } else {
        source
    };
    let setup_us = setup_started.elapsed().as_micros();
    let execute_started = Instant::now();
    let value = crate::javascript_runtime::with_generator_host(|host| {
        #[cfg(feature = "native-quickjs")]
        host.set_cancellation_flag(cancellation.clone());
        #[cfg(not(feature = "native-quickjs"))]
        let _ = &cancellation;
        host.call_generator(path.as_str(), source)
    })?;
    let execute_us = execute_started.elapsed().as_micros();
    // Profile against the generator source path, not a rewritten output
    // path such as `pig.gen.js.json` for direct-default exports.
    let timing = Some(GeneratorProfile {
        path: path.to_string(),
        setup_us,
        compile_us: 0,
        execute_us,
    });

    match value {
        GeneratorOutput::Collection(files) => {
            // Exact path keys follow JavaScript Map semantics (last value wins,
            // original insertion order). Alias spellings that resolve to the
            // same project path are coalesced after resolution so they cannot
            // trip virtual-file cycle detection.
            let mut resolved: Vec<(Utf8PathBuf, Vec<u8>)> = Vec::new();
            let mut resolved_index: HashMap<Utf8PathBuf, usize> = HashMap::new();
            for file in files {
                if !file.transformers.is_empty() {
                    let joined = file
                        .transformers
                        .iter()
                        .map(|t| normalize_transformer_comment(t))
                        .collect::<Vec<_>>()
                        .join("\n");
                    let _ = parse_transformer_statements(&joined)
                        .map_err(|error| transformer_loader_error(path, &joined, error))?;
                }
                let child_path = resolve_generated_path(path, &file.path);
                let payload = encode_virtual_content(file.content, &file.transformers, mode)?;
                if let Some(&index) = resolved_index.get(&child_path) {
                    resolved[index].1 = payload;
                } else {
                    resolved_index.insert(child_path.clone(), resolved.len());
                    resolved.push((child_path, payload));
                }
            }
            Ok(LoadOutput {
                content: ModuleContent::json(serde_json::json!({})),
                transformers: vec![],
                output_path: path.to_owned(),
                passthrough: false,
                omit: true,
                children: vec![],
                virtual_files: resolved
                    .into_iter()
                    .map(|(path, bytes)| VirtualFileInput { path, bytes })
                    .collect(),
                format: None,
                generator_profile: timing,
            })
        }
        GeneratorOutput::Value(value) => {
            // TypeScript: keep the generator module, rewrite its path to
            // `${filePath}.json`, and always write release JSON.
            Ok(LoadOutput {
                content: encode_direct_default(value)?,
                transformers: vec![],
                output_path: Utf8PathBuf::from(format!("{path}.json")),
                passthrough: false,
                omit: false,
                children: vec![],
                virtual_files: vec![],
                format: None,
                generator_profile: timing,
            })
        }
    }
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn normalize_transformer_comment(transformer: &str) -> String {
    let trimmed = transformer.trim();
    if trimmed.starts_with('@') {
        trimmed.to_owned()
    } else {
        format!("@{trimmed}")
    }
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn with_transformer_comments(body: &str, transformers: &[String]) -> String {
    if transformers.is_empty() {
        return body.to_owned();
    }
    let lines = transformers
        .iter()
        .map(|t| format!(" * {}", normalize_transformer_comment(t)))
        .collect::<Vec<_>>()
        .join("\n");
    format!("/**\n{lines}\n */\n{body}")
}

/// Encode Collection entry content the way TypeScript `encodeVirtualContent` does.
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn encode_virtual_content(
    value: ScriptValue,
    transformers: &[String],
    mode: BuildMode,
) -> Result<Vec<u8>, LoaderError> {
    match value {
        ScriptValue::Bytes(bytes) if transformers.is_empty() => Ok(bytes),
        ScriptValue::Bytes(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            Ok(with_transformer_comments(&text, transformers).into_bytes())
        }
        ScriptValue::Text(text) => Ok(with_transformer_comments(&text, transformers).into_bytes()),
        ScriptValue::Json(text) => {
            let body = stringify_json_text_raw(text, mode);
            Ok(with_transformer_comments(&body, transformers).into_bytes())
        }
        ScriptValue::Document(document) => {
            let body = stringify_json_text_raw(ScriptValue::document_text(&document), mode);
            Ok(with_transformer_comments(&body, transformers).into_bytes())
        }
    }
}

/// Direct-default exports become the generator module itself at `{path}.json`,
/// always encoded with TypeScript release `JSON.stringify` semantics.
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn encode_direct_default(value: ScriptValue) -> Result<ModuleContent, LoaderError> {
    let json = match value {
        ScriptValue::Text(text) => Value::String(text).to_string(),
        // Already `JSON.stringify` output.
        ScriptValue::Json(text) => text,
        ScriptValue::Document(document) => ScriptValue::document_text(&document),
        ScriptValue::Bytes(bytes) => {
            // `JSON.stringify(new Uint8Array(...))` yields an indexed object.
            let mut out = String::from("{");
            for (index, byte) in bytes.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&format!("\"{index}\":{byte}"));
            }
            out.push('}');
            out
        }
    };
    Ok(ModuleContent::bytes(json.into_bytes()))
}

/// Resolve a generator `add` path with Deno-era semantics:
/// - paths starting with `.` are relative to the generator file
/// - otherwise paths are project-root relative (`RP/...`, `BP/...`, `scripts/...`)
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn resolve_generated_path(generator: &Utf8Path, relative: &str) -> Utf8PathBuf {
    let rel = salp_fs::normalize_slashes(relative);
    let rel = rel.trim_start_matches('/');
    let joined = if rel.starts_with('.') {
        match generator.parent() {
            Some(parent) if !parent.as_str().is_empty() => parent.join(rel),
            _ => Utf8PathBuf::from(rel),
        }
    } else {
        Utf8PathBuf::from(rel)
    };
    salp_fs::normalize_lexical_path(&joined)
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_pipeline::encode_content;

    #[test]
    fn lang_headers_become_transformers() {
        let lang = load_lang(
            Utf8Path::new("RP/texts/en_US.lang"),
            b"## @import(./base.lang)\ndemo.apple=Apple\n",
        )
        .unwrap();
        assert_eq!(lang.transformers[0].name, "import");
        assert!(matches!(
            lang.content,
            ModuleContent::Lang(ref text)
                if text.as_ref() == "## @import(./base.lang)\ndemo.apple=Apple\n"
        ));
    }

    #[test]
    fn unbundled_scripts_honor_inline_maps_and_writes_no_child() {
        let mut options = BTreeMap::new();
        options.insert("sourceMap".into(), Value::String("inline".into()));
        options.insert("minify".into(), Value::Bool(false));
        let loaded = load_unbundled_script(
            Utf8Path::new("BP/scripts/item.ts"),
            b"export const item: string = 'apple';",
            BuildMode::Production,
            &options,
        )
        .unwrap();
        assert_eq!(loaded.output_path, Utf8PathBuf::from("BP/scripts/item.js"));
        assert!(loaded.children.is_empty());
        let code = loaded.content.as_javascript_str().expect("expected JS");
        assert!(code.contains("sourceMappingURL=data:"));
        assert!(!code.contains(": string"));
    }

    #[test]
    fn release_lang_encoding_removes_comment_lines() {
        let content = ModuleContent::lang("# ignored\ndemo.apple=Apple\n# ignored too\n");
        assert_eq!(
            encode_content(&content, BuildMode::Production),
            b"demo.apple=Apple"
        );
        assert_eq!(
            encode_content(&content, BuildMode::Debug),
            b"# ignored\ndemo.apple=Apple\n# ignored too\n"
        );
    }

    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    #[test]
    fn javascript_generator_accepts_direct_default_json_value() {
        let loaded = load_javascript_generator(
            Utf8Path::new("BP/items/pig.gen.js"),
            br#"export default { "name": "pig", "health": 10 };"#,
            BuildMode::Production,
        )
        .unwrap();
        assert!(!loaded.omit);
        assert!(loaded.children.is_empty());
        assert!(loaded.virtual_files.is_empty());
        assert_eq!(
            loaded.output_path,
            Utf8PathBuf::from("BP/items/pig.gen.js.json")
        );
        assert_eq!(
            encode_content(&loaded.content, BuildMode::Debug),
            br#"{"name":"pig","health":10}"#
        );
    }

    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    #[test]
    fn javascript_generator_collection_emits_virtual_files() {
        let loaded = load_javascript_generator(
            Utf8Path::new("BP/items/pig.gen.mjs"),
            br#"
                import { Collection } from "@salp/generator-scripts";
                const files = new Collection();
                files.add("./a.json", { "a": true });
                files.add("BP/items/b.json", { "b": true });
                export default files;
            "#,
            BuildMode::Production,
        )
        .unwrap();
        assert!(loaded.omit);
        assert!(loaded.children.is_empty());
        assert_eq!(
            loaded
                .virtual_files
                .iter()
                .map(|file| file.path.as_str())
                .collect::<Vec<_>>(),
            ["BP/items/a.json", "BP/items/b.json"]
        );
        assert_eq!(loaded.virtual_files[0].bytes, br#"{"a":true}"#);
        assert_eq!(loaded.virtual_files[1].bytes, br#"{"b":true}"#);
    }

    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    #[test]
    fn javascript_generator_collection_last_write_wins_exact_and_alias_paths() {
        let loaded = load_javascript_generator(
            Utf8Path::new("BP/items/pig.gen.js"),
            br#"
                const files = new Collection();
                files.add("./out.json", { "first": true });
                files.add("./out.json", { "second": true });
                files.add("BP/items/out.json", { "alias": true });
                export default files;
            "#,
            BuildMode::Production,
        )
        .unwrap();
        assert_eq!(loaded.virtual_files.len(), 1);
        assert_eq!(
            loaded.virtual_files[0].path,
            Utf8PathBuf::from("BP/items/out.json")
        );
        assert_eq!(loaded.virtual_files[0].bytes, br#"{"alias":true}"#);
    }

    #[test]
    fn malformed_transformer_comment_returns_diagnostic_loader_error() {
        let path = Utf8Path::new("BP/entities/zombie.json");
        let source = b"/** @<omit=true>(./base.json) */\n{}\n";
        let error =
            load_json(path, source, BuildMode::Production, &Default::default()).unwrap_err();
        match error {
            LoaderError::Transformer(_) => {
                assert!(error.to_string().contains("missing identifier after '@'"));
            }
            other => panic!("expected transformer diagnostic, got {other:?}"),
        }
    }
}

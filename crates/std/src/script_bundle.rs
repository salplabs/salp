//! Manifest-aware, portable ESM script bundling built exclusively on Oxc.

use crate::loaders::LoaderError;
use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{normalize_pack_path, ProjectFs, SharedSource};
use salp_pipeline::{LoadOutput, ModuleContent, PipelineError, PrepareContext, PreparedLoad};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize, Deserialize)]
struct Payload {
    code: String,
    map: Option<String>,
    output: String,
    omit: bool,
    children: BTreeMap<String, String>,
}
#[allow(clippy::result_large_err)]
pub(crate) fn load(bytes: &[u8]) -> Result<LoadOutput, LoaderError> {
    let payload: Payload = serde_json::from_slice(bytes).map_err(|e| {
        LoaderError::Message(format!(
            "script loader requires Oxc bundle preparation: {e}"
        ))
    })?;
    Ok(load_payload(payload))
}
fn load_payload(payload: Payload) -> LoadOutput {
    let mut loaded = LoadOutput::plain(
        ModuleContent::javascript(payload.code),
        vec![],
        Utf8PathBuf::from(&payload.output),
        false,
    );
    loaded.omit = payload.omit;
    if let Some(map) = payload.map {
        let path = Utf8PathBuf::from(format!("{}.map", payload.output));
        loaded.children.push((
            path.clone(),
            LoadOutput::plain(ModuleContent::bytes(map.into_bytes()), vec![], path, false),
        ));
    }
    for (path, text) in payload.children {
        let path = Utf8PathBuf::from(path);
        loaded.children.push((
            path.clone(),
            LoadOutput::plain(ModuleContent::bytes(text.into_bytes()), vec![], path, false),
        ));
    }
    loaded
}

/// A folder can have the name of a script or manifest too.
async fn is_file(fs: &dyn ProjectFs, path: &Utf8Path) -> Result<bool, salp_fs::FsError> {
    Ok(fs.exists(path).await? && !fs.is_dir(path).await?)
}

fn has_captured_source(path: &Utf8Path, ctx: &PrepareContext<'_>) -> bool {
    ctx.compiler.is_some_and(|c| c.has_source(path))
        || ctx
            .sources
            .and_then(|sources| sources.bytes(path))
            .is_some()
}

async fn read_text(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    ctx: &PrepareContext<'_>,
) -> Result<std::sync::Arc<str>, PipelineError> {
    if let Some(source) = ctx.compiler.and_then(|c| c.source(path)) {
        return match source {
            SharedSource::Text(text) => Ok(text.to_arc()),
            SharedSource::Binary(bytes) => std::str::from_utf8(&bytes)
                .map(std::sync::Arc::from)
                .map_err(|e| PipelineError::other(e.to_string())),
        };
    }
    if let Some(bytes) = ctx.sources.and_then(|sources| sources.bytes(path)) {
        return std::str::from_utf8(bytes)
            .map(std::sync::Arc::from)
            .map_err(|e| PipelineError::other(e.to_string()));
    }
    let bytes = fs.read(path).await?;
    String::from_utf8(bytes)
        .map(std::sync::Arc::from)
        .map_err(|e| PipelineError::other(e.to_string()))
}

pub(crate) async fn prepare(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    bytes: &[u8],
    ctx: &PrepareContext<'_>,
) -> Result<PreparedLoad, PipelineError> {
    let mut imports = BTreeMap::new();
    let explicit_entry = ctx
        .options
        .and_then(|o| o.get("entry"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let mut output = path.with_extension("js");
    let mut external = BTreeSet::new();
    if let Some(modules) = ctx
        .options
        .and_then(|o| o.get("external"))
        .and_then(serde_json::Value::as_array)
    {
        for module in modules {
            external.insert(
                module
                    .as_str()
                    .ok_or_else(|| PipelineError::other("script external options must be strings"))?
                    .to_owned(),
            );
        }
    }
    let mut found_manifest = false;
    if !explicit_entry {
        for directory in path.ancestors().skip(1) {
            let manifest_path = salp_fs::project_child(directory, "manifest.json");
            if let Some(compiler) = ctx.compiler {
                compiler.observe(path, &manifest_path, false);
            }
            if !has_captured_source(&manifest_path, ctx) && !is_file(fs, &manifest_path).await? {
                continue;
            }
            found_manifest = true;
            imports.insert(manifest_path.clone(), None);
            let document = salp_json::JsonDocument::parse_strict(
                read_text(fs, &manifest_path, ctx).await?,
                None,
            )
            .map_err(|e| PipelineError::other(format!("{manifest_path}: {e}")))?;
            let Some(manifest) = document.root() else {
                continue;
            };
            let mut is_entry = false;
            let mut declares_script = false;
            for module in manifest
                .get("modules")
                .and_then(salp_json::JsonNode::as_array)
                .into_iter()
                .flatten()
            {
                if module.get("type").and_then(salp_json::JsonNode::as_str) != Some("script") {
                    continue;
                }
                declares_script = true;
                let entry = module
                    .get("entry")
                    .and_then(salp_json::JsonNode::as_str)
                    .ok_or_else(|| {
                        PipelineError::other(format!(
                            "{manifest_path}: script module requires an entry"
                        ))
                    })?;
                if entry.starts_with(['/', '\\'])
                    || entry.split(['/', '\\']).any(|part| part == "..")
                    || entry.contains(':')
                {
                    return Err(PipelineError::other(format!(
                        "{manifest_path}: invalid script entry `{entry}`"
                    )));
                }
                let entry = salp_fs::project_child(directory, &normalize_pack_path(entry));
                if entry.extension() != Some("js") {
                    return Err(PipelineError::other(format!(
                        "{manifest_path}: script entry must end in .js"
                    )));
                }
                let entry_ts = entry.with_extension("ts");
                if let Some(compiler) = ctx.compiler {
                    compiler.observe(path, &entry, false);
                    compiler.observe(path, &entry_ts, false);
                }
                let captured_js = has_captured_source(&entry, ctx);
                let captured_ts = has_captured_source(&entry_ts, ctx);
                let source = if captured_js {
                    entry.clone()
                } else if captured_ts && path != entry && path != entry_ts {
                    // `path` matches neither candidate and `entry_ts` is already
                    // captured, so the entry exists without a look at the disk.
                    entry_ts
                } else if is_file(fs, &entry).await? {
                    entry.clone()
                } else {
                    if !captured_ts && !is_file(fs, &entry_ts).await? {
                        return Err(PipelineError::other(format!(
                            "{manifest_path}: missing script entry source `{entry_ts}`"
                        )));
                    }
                    entry_ts
                };
                if source == path {
                    is_entry = true;
                    output = entry;
                }
            }
            if !is_entry {
                let mut prepared = omitted(&output, imports, ctx)?;
                prepared.no_script_module = (!declares_script).then_some(manifest_path);
                return Ok(prepared);
            }
            for dependency in manifest
                .get("dependencies")
                .and_then(salp_json::JsonNode::as_array)
                .into_iter()
                .flatten()
            {
                if let Some(name) = dependency
                    .get("module_name")
                    .and_then(salp_json::JsonNode::as_str)
                {
                    external.insert(name.to_owned());
                }
            }
            break;
        }
        if !found_manifest {
            // Nothing names an entry, as in a manifest without a script module.
            let mut prepared = omitted(&output, imports, ctx)?;
            prepared.no_script_module = Some(Utf8PathBuf::new());
            return Ok(prepared);
        }
    }
    let (minify, source_map) = crate::loaders::script_output(ctx.options, ctx.mode);
    let options = salp_bundler::BundleOptions {
        external,
        dynamic_imports: ctx
            .options
            .and_then(|options| options.get("dynamicImports"))
            .map(|value| {
                value
                    .as_array()
                    .ok_or_else(|| {
                        PipelineError::other(
                            "dynamicImports must be an array of project-relative source paths",
                        )
                    })?
                    .iter()
                    .map(|path| {
                        path.as_str().map(Utf8PathBuf::from).ok_or_else(|| {
                            PipelineError::other("dynamicImports paths must be strings")
                        })
                    })
                    .collect::<Result<BTreeSet<_>, _>>()
            })
            .transpose()?,
        minify,
        literals: crate::embedded::script_rules(ctx.mode, minify),
        source_map,
        output_path: Some(output.clone()),
    };
    let bundle =
        salp_bundler::bundle_with_compiler(fs, path, bytes, &options, ctx.sources, ctx.compiler)
            .await
            .map_err(|error| PipelineError::other(error.to_string()))?;
    imports.extend(bundle.dependencies.into_iter().map(|path| (path, None)));
    let mut prepared = payload(
        Payload {
            code: bundle.code,
            map: bundle.map,
            output: output.to_string(),
            omit: false,
            children: bundle
                .chunks
                .into_iter()
                .flat_map(|(path, chunk)| {
                    let mut outputs = vec![(path.to_string(), chunk.code)];
                    if let Some(map) = chunk.map {
                        outputs.push((format!("{path}.map"), map));
                    }
                    outputs
                })
                .collect(),
        },
        imports,
        ctx.compiler.is_some(),
    )?;
    prepared.bundled_sources = bundle.bundled_sources;
    Ok(prepared)
}
/// A script that is only in the build where an entry imports it.
fn omitted(
    output: &Utf8Path,
    imports: BTreeMap<Utf8PathBuf, Option<SharedSource>>,
    ctx: &PrepareContext<'_>,
) -> Result<PreparedLoad, PipelineError> {
    payload(
        Payload {
            code: String::new(),
            map: None,
            output: output.to_string(),
            omit: true,
            children: BTreeMap::new(),
        },
        imports,
        ctx.compiler.is_some(),
    )
}

fn payload(
    payload: Payload,
    imports: BTreeMap<Utf8PathBuf, Option<SharedSource>>,
    typed: bool,
) -> Result<PreparedLoad, PipelineError> {
    if typed {
        return Ok(PreparedLoad {
            loaded: Some(load_payload(payload)),
            imports,
            ..Default::default()
        });
    }
    Ok(PreparedLoad {
        bytes: Some(serde_json::to_vec(&payload).map_err(|e| PipelineError::other(e.to_string()))?),
        imports,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;
    #[tokio::test]
    async fn minecraft_imports_remain_external() {
        let fs = MemFs::with_files([
        ("BP/manifest.json", br#"{"modules":[{"type":"script","entry":"scripts/main.js"}],"dependencies":[{"module_name":"@minecraft/server","version":"2.0.0"}]}"#.as_slice()),
        ("BP/scripts/main.ts", b"import {system} from '@minecraft/server'; system.run(() => {});".as_slice()),
    ]);
        let prepared = prepare(
            &fs,
            Utf8Path::new("BP/scripts/main.ts"),
            &fs.read(Utf8Path::new("BP/scripts/main.ts")).await.unwrap(),
            &PrepareContext::new(),
        )
        .await
        .unwrap();
        let output: Payload = serde_json::from_slice(&prepared.bytes.unwrap()).unwrap();
        assert!(output.code.contains("@minecraft/server"));
        assert!(output.code.contains("system as"), "{}", output.code);
        assert_eq!(output.output.as_str(), "BP/scripts/main.js");
        let allocator = oxc::allocator::Allocator::default();
        assert!(
            oxc::parser::Parser::new(&allocator, &output.code, oxc::span::SourceType::mjs())
                .parse()
                .diagnostics
                .is_empty()
        );
    }
}

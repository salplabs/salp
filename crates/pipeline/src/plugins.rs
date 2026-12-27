//! Build hook validation for discovered packages.

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{project_child, ProjectFs};
use salp_project_config::extension::{project_manifests, ExtensionManifest};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PluginError {
    #[error("{0}")]
    Message(String),
}

#[derive(Debug, Clone)]
pub struct DiscoveredExtension {
    pub root: Utf8PathBuf,
    pub manifest: ExtensionManifest,
}

pub async fn discover_build_extensions(
    fs: &dyn ProjectFs,
) -> Result<Vec<DiscoveredExtension>, PluginError> {
    let manifests = project_manifests(fs)
        .await
        .map_err(|error| PluginError::Message(error.to_string()))?;
    let mut extensions = Vec::new();
    for (id, path) in manifests {
        let bytes = fs
            .read(&path)
            .await
            .map_err(|error| PluginError::Message(error.to_string()))?;
        let source =
            std::str::from_utf8(&bytes).map_err(|error| PluginError::Message(error.to_string()))?;
        let Some(manifest) = ExtensionManifest::parse_build(source, &id)
            .map_err(|error| PluginError::Message(format!("invalid {path}: {error}")))?
        else {
            continue;
        };
        let root = path.parent().expect("manifest directory").to_owned();
        let contributions = &manifest.contributes;
        for hook in contributions
            .loaders
            .iter()
            .filter_map(|entry| entry.path.as_ref())
            .chain(contributions.transformers.iter().map(|entry| &entry.path))
            .chain(contributions.rules.iter().map(|entry| &entry.path))
        {
            ensure_file(fs, &resolve_plugin_path(&root, hook)).await?;
        }
        extensions.push(DiscoveredExtension { root, manifest });
    }
    Ok(extensions)
}

pub fn resolve_plugin_path(plugin_root: &Utf8Path, relative: &str) -> Utf8PathBuf {
    project_child(plugin_root, relative.trim_start_matches("./"))
}

async fn ensure_file(fs: &dyn ProjectFs, path: &Utf8Path) -> Result<(), PluginError> {
    if !fs
        .exists(path)
        .await
        .map_err(|e| PluginError::Message(e.to_string()))?
    {
        return Err(PluginError::Message(format!(
            "plugin hook file `{path}` does not exist"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;
    use std::sync::Arc;

    #[tokio::test]
    async fn discovers_build_hooks_in_a_mixed_extension_manifest() {
        let fs = Arc::new(MemFs::with_files([
            (
                "salp/extensions/hello/manifest.json",
                br#"{
                  "id": "hello",
                  "name": "hello",
                  "version": "1.0.0",
                  "contributes": {
                    "themes": [{ "id":"dark", "label":"Dark", "path":"themes/dark.json" }],
                    "transformers": [
                      {
                        "name": "shout",
                        "path": "./transformers/shout.js",
                        "formats": ["json"]
                      }
                    ]
                  }
                }"#
                .as_slice(),
            ),
            (
                "salp/extensions/hello/transformers/shout.js",
                b"export function apply(filePath, content, args, options) { return content; }"
                    .as_slice(),
            ),
            (
                "salp/extensions/theme-only/manifest.json",
                br#"{"id":"theme-only","name":"Theme only","version":"1","contributes":{"themes":[{"id":"dark","label":"Dark","path":"themes/dark.json"}]}}"#.as_slice(),
            ),
        ]));
        let plugins = discover_build_extensions(fs.as_ref()).await.unwrap();
        assert_eq!(plugins.len(), 1);
        assert_eq!(plugins[0].manifest.id, "hello");
    }

    #[tokio::test]
    async fn rejects_manifest_with_missing_hook_file() {
        let fs = MemFs::with_files([(
            "salp/extensions/hello/manifest.json",
            br#"{
              "id": "hello",
              "name": "hello",
              "version": "1.0.0",
              "contributes": {
                "transformers": [
                  {
                    "name": "shout",
                    "path": "./transformers/shout.js",
                    "formats": ["json"]
                  }
                ]
              }
            }"#
            .as_slice(),
        )]);

        let error = discover_build_extensions(&fs).await.unwrap_err();
        assert!(error.to_string().contains("shout.js"));
    }

    #[tokio::test]
    async fn rejects_removed_execution_field() {
        let fs = MemFs::with_files([
            (
                "salp/extensions/hello/manifest.json",
                br#"{"id":"hello","name":"hello","version":"1.0.0","contributes":{"loaders":[{"name":"hello","path":"hello.js","execution":"deterministicParallel"}]}}"#.as_slice(),
            ),
            ("salp/extensions/hello/hello.js", b"export function load(path, source) { return source; }".as_slice()),
        ]);
        let error = discover_build_extensions(&fs).await.unwrap_err();
        assert!(error.to_string().contains("execution"));
    }

    #[test]
    fn project_global_defaults_false_but_can_be_enabled() {
        let parse = |source| ExtensionManifest::parse(source, "demo").unwrap();
        assert!(!parse(r#"{"id":"demo","name":"Demo","version":"1"}"#).project_global);
        assert!(
            parse(r#"{"id":"demo","name":"Demo","version":"1","projectGlobal":true}"#)
                .project_global
        );
    }
}

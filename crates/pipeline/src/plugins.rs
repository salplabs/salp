//! Build hook validation for discovered packages.

use camino::Utf8Path;
use salp_fs::ProjectFs;
use salp_project_config::extension::{
    project_extensions, ExtensionManifest, ExtensionOrigin, ExtensionPackage, ProjectExtensions,
};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PluginError {
    #[error("{0}")]
    Message(String),
}

#[derive(Debug, Clone)]
pub struct DiscoveredExtension {
    pub package: ExtensionPackage,
    pub manifest: ExtensionManifest,
    /// Why its JavaScript must not run.
    pub blocked: Option<String>,
}

/// The extensions that a build or check uses.
#[derive(Debug)]
pub struct BuildExtensions {
    pub extensions: Vec<DiscoveredExtension>,
    pub may_run_generators: bool,
}

pub async fn discover_build_extensions(fs: &dyn ProjectFs) -> Result<BuildExtensions, PluginError> {
    let message = |error: salp_fs::FsError| PluginError::Message(error.to_string());
    let found = project_extensions(fs).await.map_err(message)?;
    if let Some(error) = missing_extensions(&found) {
        return Err(PluginError::Message(error));
    }
    let may_run_generators = found.may_run_generators();
    let mut extensions = Vec::new();
    for package in &found.packages {
        let files = package.fs(fs);
        let path = package.manifest_path();
        let bytes = files.read(&path).await.map_err(message)?;
        let source =
            std::str::from_utf8(&bytes).map_err(|error| PluginError::Message(error.to_string()))?;
        let Some(manifest) = ExtensionManifest::parse_checked(&package.id, &path, source)
            .map_err(PluginError::Message)?
        else {
            continue;
        };
        let contributions = &manifest.contributes;
        for hook in contributions
            .loaders
            .iter()
            .filter_map(|entry| entry.path.as_ref())
            .chain(contributions.transformers.iter().map(|entry| &entry.path))
            .chain(contributions.finalizers.iter().map(|entry| &entry.path))
            .chain(contributions.rules.iter().map(|entry| &entry.path))
        {
            ensure_file(files, &package.path(hook)).await?;
        }
        extensions.push(DiscoveredExtension {
            blocked: (!found.may_run_scripts(package)).then(|| {
                format!(
                    "extension `{}` has scripts that you haven't allowed yet: allow them in the Extensions view",
                    package.id
                )
            }),
            package: package.clone(),
            manifest,
        });
    }
    Ok(BuildExtensions {
        extensions,
        may_run_generators,
    })
}

/// An error for versions in `salp.extensions` that aren't installed.
fn missing_extensions(found: &ProjectExtensions) -> Option<String> {
    let listed = found
        .missing
        .iter()
        .filter(|missing| missing.origin == ExtensionOrigin::Listed)
        .map(|missing| format!("`{}` {}", missing.id, missing.version))
        .collect::<Vec<_>>();
    (!listed.is_empty()).then(|| {
        format!(
            "extensions in config.json are not installed: {}. Install them in the Extensions view or with `salp extension install`",
            listed.join(", ")
        )
    })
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
        let plugins = discover_build_extensions(fs.as_ref())
            .await
            .unwrap()
            .extensions;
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

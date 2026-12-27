use camino::Utf8Path;
use miette::{IntoDiagnostic, Result};
use salp_fs::{ProjectFs, ProjectFsExt};
use salp_project_config::extension::{
    project_manifests, valid_extension_id, ExtensionManifest, EXTENSION_ROOT,
};

use super::{project_root, ui};

pub async fn status(config: &str) -> Result<()> {
    let project = project_root(config)?;
    let manifests = project_manifests(project.fs.as_ref())
        .await
        .into_diagnostic()?;
    println!("{}", ui::heading("Project extensions"));
    if manifests.is_empty() {
        println!("  No extensions installed.");
    }
    for (id, path) in manifests {
        let source = project.fs.read_to_string(&path).await.into_diagnostic()?;
        let manifest = ExtensionManifest::parse(&source, &id)
            .map_err(|error| miette::miette!("{path}: {error}"))?;
        println!("  {}  {}", manifest.id, manifest.version);
    }
    Ok(())
}

pub async fn run(name: &str, config: &str) -> Result<()> {
    if !valid_extension_id(name) {
        miette::bail!("extension id must be 2–64 lowercase letters, digits, dots, underscores, or hyphens and start with a letter or digit");
    }

    let project = project_root(config)?;
    let fs = project.fs;
    let root = Utf8Path::new(EXTENSION_ROOT).join(name);
    let manifest_path = root.join("manifest.json");
    let loader_path = root.join("loaders/hello.ts");

    if fs.exists(&root).await.into_diagnostic()? {
        miette::bail!("an extension directory already exists at {root}");
    }

    fs.create_dir_all(&root.join("loaders"))
        .await
        .into_diagnostic()?;
    let manifest = format!(
        r#"{{
  "$schema": "https://salp.app/schemas/extension-manifest.v1.schema.json",
  "id": "{name}",
  "name": "{name}",
  "version": "0.1.0",
  "contributes": {{
    "loaders": [
      {{ "name": "{name}", "path": "loaders/hello.ts", "include": ["**/*.hello"] }}
    ]
  }}
}}
"#
    );
    let loader = r#"import type { Loader } from '@salp/build'

export const load: Loader = (_path, source) => ({ text: typeof source === 'string' ? source.trim() : '' })

export function outputPath(path: string): string {
  return path.replace(/\.hello$/, '.json')
}
"#;
    fs.write_string(&loader_path, loader)
        .await
        .into_diagnostic()?;
    fs.write_string(
        &root.join("salp.extension.d.ts"),
        include_str!("../../../script/types/extension.d.ts"),
    )
    .await
    .into_diagnostic()?;
    fs.write_string(
        &root.join("tsconfig.json"),
        r#"{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noEmit": true
  },
  "include": ["**/*.ts", "**/*.mts"]
}
"#,
    )
    .await
    .into_diagnostic()?;
    fs.write_string(&manifest_path, &manifest)
        .await
        .into_diagnostic()?;

    println!("{} extension `{name}`", ui::success("Created"));
    println!("  {} {}", ui::label("Manifest"), ui::path(manifest_path));
    println!("  {} {}", ui::label("Loader  "), ui::path(loader_path));
    println!("enable via config.json → salp.build.loaders: \"{name}\"");
    Ok(())
}

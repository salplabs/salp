//! `salp extension`: installs, lists, checks and creates extensions.

mod listing;

use std::path::Path;

use camino::Utf8Path;
use miette::{IntoDiagnostic, Result};
use salp_fs::{NativeFs, ProjectFs, ProjectFsExt};
use salp_project_config::extension::{
    installed::valid_listing, theme_contribution_errors, theme_errors, valid_extension_id,
    ExtensionManifest, EXTENSION_ROOT,
};
use salp_protocol::{ExtensionList, ExtensionRequest, ExtensionResponse, ExtensionSource};

use super::diagnostics::host_error_report;
use super::{project_root, ui, ProjectRoot};
use crate::cli::ExtensionAction;
use crate::native_host::CliHost;

/// Lists the extensions, also of builds with another config.
const CONFIG: &str = "config.json";

pub async fn run(action: ExtensionAction, config: &str) -> Result<()> {
    match action {
        ExtensionAction::Create { name } => create(&name, config).await,
        ExtensionAction::List => list(config).await,
        ExtensionAction::Add { name, global } => add(&name, global, config).await,
        ExtensionAction::Remove { id, global } => remove(&id, global, config).await,
        ExtensionAction::Install => {
            let project = project_root(config)?;
            if !install_missing(&project).await? {
                println!("All extensions of this project are installed.");
            }
            Ok(())
        }
        ExtensionAction::Check { dir } => check(&dir).await,
    }
}

async fn request(request: ExtensionRequest) -> Result<ExtensionResponse> {
    CliHost::service()
        .extension(request)
        .await
        .map_err(host_error_report)
}

async fn installed(project: &ProjectRoot) -> Result<ExtensionList> {
    let ExtensionResponse::List(list) = request(ExtensionRequest::List {
        root_path: Some(project.request_root()),
    })
    .await?
    else {
        unreachable!("the service checks its answers");
    };
    Ok(list)
}

async fn list(config: &str) -> Result<()> {
    let project = project_root(config)?;
    let list = installed(&project).await?;
    println!("{}", ui::heading("Extensions of this project"));
    if list.extensions.is_empty() && list.missing.is_empty() {
        println!("  None. Add one with `salp extension add <id>`.");
    }
    let place = |source| match source {
        ExtensionSource::Project => "salp/extensions",
        ExtensionSource::Listed => "config.json",
        ExtensionSource::Global => "installed for all projects",
    };
    for extension in &list.extensions {
        println!(
            "  {}  {}  {}",
            extension.id,
            extension.version,
            ui::label(place(extension.source))
        );
        for error in &extension.errors {
            println!("    {}", ui::warning(error));
        }
    }
    for missing in &list.missing {
        println!(
            "  {}  {}  {}",
            missing.id,
            missing.version,
            ui::warning("not installed")
        );
    }
    Ok(())
}

async fn add(name: &str, global: bool, config: &str) -> Result<()> {
    let (id, version) = match name.split_once('@') {
        Some((id, version)) => (id, Some(version)),
        None => (name, None),
    };
    if !valid_listing(id, version.unwrap_or("0.0.0")) {
        miette::bail!("`{name}` is not an extension of the registry: use `<id>` or `<id>@1.2.3`");
    }
    let project = (!global).then(|| project_root(config)).transpose()?;
    if let Some(project) = &project {
        let own = Utf8Path::new(EXTENSION_ROOT).join(id);
        if project.fs.exists(&own).await.into_diagnostic()? {
            miette::bail!("the project has its own copy of `{id}` in {own}, which replaces the one in the registry");
        }
        // Nothing is installed if the config can't list it.
        listing::add(&read_config(project).await?, id, "0.0.0")?;
    }
    let ExtensionResponse::Installed { version } = request(ExtensionRequest::Install {
        id: id.to_owned(),
        version: version.map(str::to_owned),
        for_all_projects: global,
        root_path: project.as_ref().map(|project| project.path.to_string()),
    })
    .await?
    else {
        unreachable!("the service checks its answers");
    };
    let place = match project {
        Some(project) => {
            edit_config(&project, |config| listing::add(config, id, &version)).await?;
            format!("to {CONFIG}")
        }
        None => "for all projects on this computer".to_owned(),
    };
    println!(
        "{} extension `{id}` {version} {place}",
        ui::success("Added")
    );
    Ok(())
}

async fn remove(id: &str, global: bool, config: &str) -> Result<()> {
    if global {
        request(ExtensionRequest::Remove { id: id.to_owned() }).await?;
        println!(
            "{} extension `{id}` from this computer",
            ui::success("Removed")
        );
        return Ok(());
    }
    let project = project_root(config)?;
    edit_config(&project, |config| listing::remove(config, id)).await?;
    println!("{} extension `{id}` from {CONFIG}", ui::success("Removed"));
    Ok(())
}

async fn read_config(project: &ProjectRoot) -> Result<String> {
    let path = Utf8Path::new(CONFIG);
    project.fs.read_to_string(path).await.into_diagnostic()
}

async fn edit_config(
    project: &ProjectRoot,
    edit: impl FnOnce(&str) -> Result<String>,
) -> Result<()> {
    let edited = edit(&read_config(project).await?)?;
    project
        .fs
        .save(Utf8Path::new(CONFIG), edited.as_bytes())
        .await
        .into_diagnostic()
}

/// Download the extensions that `project` lists and this computer doesn't
/// have. Returns whether there were any.
pub(crate) async fn install_missing(project: &ProjectRoot) -> Result<bool> {
    let missing = installed(project).await?.missing;
    for missing in &missing {
        eprintln!(
            "{} extension `{}` {}",
            ui::label("Installing"),
            missing.id,
            missing.version
        );
        let installed = request(ExtensionRequest::Install {
            id: missing.id.clone(),
            version: Some(missing.version.clone()),
            for_all_projects: false,
            root_path: None,
        })
        .await;
        if let Err(error) = installed {
            // The project doesn't say that it needs a global one.
            if missing.source == ExtensionSource::Listed {
                return Err(error);
            }
            eprintln!("{} {error}", ui::warning("warning:"));
        }
    }
    Ok(!missing.is_empty())
}

/// Check a built extension the way Salp reads it.
async fn check(dir: &Path) -> Result<()> {
    let fs = NativeFs::new(dir);
    let source = fs
        .read_to_string(Utf8Path::new("manifest.json"))
        .await
        .into_diagnostic()?;
    let id = salp_json::from_str::<serde_json::Value>(&source)
        .into_diagnostic()?
        .get("id")
        .and_then(|id| id.as_str().map(str::to_owned))
        .ok_or_else(|| miette::miette!("manifest.json has no `id`"))?;
    let manifest =
        ExtensionManifest::parse(&source, &id).map_err(|error| miette::miette!("{error}"))?;
    let contributes = &manifest.contributes;
    let mut errors = theme_contribution_errors(&contributes.themes);
    for theme in &contributes.themes {
        let found = match fs.read_to_string(Utf8Path::new(&theme.path)).await {
            Ok(text) => match salp_json::from_str(&text) {
                Ok(value) => theme_errors(&value),
                Err(error) => vec![error.to_string()],
            },
            Err(error) => vec![error.to_string()],
        };
        errors.extend(
            found
                .into_iter()
                .map(|error| format!("{}: {error}", theme.path)),
        );
    }
    let themes: Vec<_> = contributes
        .themes
        .iter()
        .map(|it| it.path.as_str())
        .collect();
    for path in contributes.files().filter(|path| !themes.contains(path)) {
        match fs.read(Utf8Path::new(path)).await {
            Ok(bytes) if path.ends_with(".wasm") => {
                if let Err(error) = salp_extension_host::ExtensionModule::wasm(&bytes) {
                    errors.push(format!("{path}: {error}"));
                }
            }
            Ok(_) => {}
            Err(error) => errors.push(error.to_string()),
        }
    }
    if !errors.is_empty() {
        for error in &errors {
            eprintln!("{} {error}", ui::warning("error:"));
        }
        miette::bail!("extension `{id}` has {} problems", errors.len());
    }
    println!(
        "{} extension `{id}` {} is valid",
        ui::success("Checked"),
        manifest.version
    );
    Ok(())
}

async fn create(name: &str, config: &str) -> Result<()> {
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

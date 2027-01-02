//! Extensions: which ones a project has, what the registry offers, and the
//! store of this computer that installs go to.

mod registry;
mod store;
#[cfg(test)]
mod tests;

use camino::Utf8Path;
use salp_fs::{InstalledExtensions, MemFs, ProjectFs};
use salp_project_config::extension::{
    installed::{StoreIndex, MAX_TEXT_FILE},
    project_extensions, theme_contribution_errors, theme_errors, ExtensionManifest,
    ExtensionOrigin, ExtensionPackage,
};
use salp_protocol::{
    ExtensionInfo, ExtensionList, ExtensionRequest, ExtensionResponse, ExtensionSource,
    ExtensionTheme, HostError, JsonDocument, MissingExtension,
};

use crate::error;
use crate::host::Host;

pub(crate) async fn handle<H: Host + ?Sized>(
    host: &H,
    request: ExtensionRequest,
) -> Result<ExtensionResponse, HostError> {
    let installed = host
        .installed_extensions()
        .ok_or_else(|| HostError::unsupported("this host can't install extensions"))?;
    let store = store::Store {
        host,
        fs: installed.fs.clone(),
    };
    Ok(match request {
        ExtensionRequest::List { root_path } => {
            ExtensionResponse::List(list(host, installed, root_path.as_deref()).await?)
        }
        ExtensionRequest::Catalog { refresh } => {
            let (extensions, stale) = registry::catalog(host, &*store.fs, refresh).await?;
            ExtensionResponse::Catalog { extensions, stale }
        }
        ExtensionRequest::Details { id } => {
            ExtensionResponse::Details(registry::details(host, &id).await?.into_wire())
        }
        ExtensionRequest::Icon { url } => ExtensionResponse::Icon {
            svg: registry::icon(host, &url).await?,
        },
        ExtensionRequest::Install {
            id,
            version,
            for_all_projects,
            root_path,
        } => {
            let version = store
                .install(
                    &id,
                    version.as_deref(),
                    for_all_projects,
                    root_path.as_deref(),
                )
                .await?;
            ExtensionResponse::Installed { version }
        }
        ExtensionRequest::Remove { id } => {
            store.remove(&id).await?;
            ExtensionResponse::Empty
        }
        ExtensionRequest::Trust {
            root_path,
            local,
            listed,
            scripts,
        } => {
            store
                .trust(&root_path, |trust| {
                    trust.local.extend(local);
                    trust.listed.extend(listed);
                    trust.scripts = scripts.or(trust.scripts);
                })
                .await?;
            ExtensionResponse::Empty
        }
        ExtensionRequest::AcceptNotice => {
            store.update(|index| index.notice_accepted = true).await?;
            ExtensionResponse::Empty
        }
        ExtensionRequest::Ui { id, root_path } => ExtensionResponse::Ui {
            source: ui_source(host, installed, root_path.as_deref(), &id).await?,
        },
    })
}

/// The files of a project, or no files to get the extensions for all projects.
fn project_fs<H: Host + ?Sized>(
    host: &H,
    installed: InstalledExtensions,
    root_path: Option<&str>,
) -> Result<std::sync::Arc<dyn ProjectFs>, HostError> {
    match root_path {
        Some(root) => Ok(host.admit_project(root)?.source_fs),
        None => Ok(std::sync::Arc::new(MemFs::new().with_extensions(installed))),
    }
}

fn source(origin: ExtensionOrigin) -> ExtensionSource {
    match origin {
        ExtensionOrigin::Project => ExtensionSource::Project,
        ExtensionOrigin::Listed => ExtensionSource::Listed,
        ExtensionOrigin::Global => ExtensionSource::Global,
    }
}

async fn list<H: Host + ?Sized>(
    host: &H,
    installed: InstalledExtensions,
    root_path: Option<&str>,
) -> Result<ExtensionList, HostError> {
    let index = StoreIndex::read(&*installed.fs).await.map_err(error::fs)?;
    let fs = project_fs(host, installed, root_path)?;
    let found = project_extensions(&*fs).await.map_err(error::fs)?;
    let infos = found
        .packages
        .iter()
        .map(|package| info(package, &*fs, found.scripts_need_trust));
    Ok(ExtensionList {
        extensions: futures_util::future::join_all(infos).await,
        missing: found
            .missing
            .into_iter()
            .map(|missing| MissingExtension {
                id: missing.id,
                version: missing.version,
                source: source(missing.origin),
            })
            .collect(),
        global: index
            .packages
            .into_iter()
            .filter_map(|(id, package)| Some((id, package.global?)))
            .collect(),
        scripts_need_trust: found.scripts_need_trust,
        scripts_trusted: found.scripts_trusted,
        notice_accepted: index.notice_accepted,
    })
}

async fn read_text(
    package: &ExtensionPackage,
    project: &dyn ProjectFs,
    path: &Utf8Path,
    limit: usize,
) -> Result<String, String> {
    let bytes = package
        .fs(project)
        .read(path)
        .await
        .map_err(|error| error.to_string())?;
    if bytes.len() > limit {
        return Err(format!("{path} is larger than {} KiB", limit / 1024));
    }
    String::from_utf8(bytes).map_err(|_| format!("{path} is not UTF-8"))
}

async fn read_manifest(
    package: &ExtensionPackage,
    project: &dyn ProjectFs,
) -> Result<ExtensionManifest, String> {
    let source = read_text(package, project, &package.manifest_path(), MAX_TEXT_FILE).await?;
    ExtensionManifest::parse(&source, &package.id)
}

async fn info(
    package: &ExtensionPackage,
    project: &dyn ProjectFs,
    scripts_need_trust: bool,
) -> ExtensionInfo {
    let mut info = ExtensionInfo {
        id: package.id.clone(),
        source: source(package.origin),
        name: package.id.clone(),
        version: String::new(),
        description: None,
        icon: None,
        contributes: Vec::new(),
        trusted: package.trusted,
        needs_trust: false,
        languages: Vec::new(),
        themes: Vec::new(),
        errors: Vec::new(),
    };
    let manifest = match read_manifest(package, project).await {
        Ok(manifest) => manifest,
        Err(error) => {
            info.errors.push(error);
            return info;
        }
    };
    let contributes = &manifest.contributes;
    info.contributes = contributes.kinds().map(str::to_owned).collect();
    info.needs_trust =
        contributes.ui.is_some() || (scripts_need_trust && contributes.runs_scripts());
    info.languages = contributes
        .languages
        .iter()
        .filter_map(|language| serde_json::to_value(language).ok().map(JsonDocument))
        .collect();
    info.errors = theme_contribution_errors(&contributes.themes);
    if info.errors.is_empty() {
        let themes = contributes.themes.iter().map(|theme| async move {
            let path = package.path(&theme.path);
            let source = read_text(package, project, &path, MAX_TEXT_FILE).await?;
            let document = salp_json::from_str::<serde_json::Value>(&source)
                .map_err(|error| format!("{}: {error}", theme.path))?;
            let errors = theme_errors(&document);
            if !errors.is_empty() {
                return Err(format!("{}: {}", theme.path, errors.join(", ")));
            }
            Ok(ExtensionTheme {
                id: theme.id.clone(),
                label: theme.label.clone(),
                document: JsonDocument(document),
            })
        });
        for theme in futures_util::future::join_all(themes).await {
            match theme {
                Ok(theme) => info.themes.push(theme),
                Err(error) => info.errors.push(error),
            }
        }
    }
    info.name = manifest.name;
    info.version = manifest.version;
    info.description = manifest.description;
    info.icon = manifest.icon;
    info
}

/// The UI module of an extension, which runs with the rights of the app.
async fn ui_source<H: Host + ?Sized>(
    host: &H,
    installed: InstalledExtensions,
    root_path: Option<&str>,
    id: &str,
) -> Result<String, HostError> {
    let fs = project_fs(host, installed, root_path)?;
    let found = project_extensions(&*fs).await.map_err(error::fs)?;
    let package = found
        .packages
        .iter()
        .find(|package| package.id == id)
        .ok_or_else(|| error::invalid(format!("extension `{id}` is not installed")))?;
    if package.trusted != Some(true) {
        return Err(HostError::new(
            salp_protocol::ErrorCode::PermissionDenied,
            format!("extension `{id}` is not allowed to run in this project"),
        ));
    }
    let manifest = read_manifest(package, &*fs).await.map_err(error::invalid)?;
    let ui = manifest
        .contributes
        .ui
        .ok_or_else(|| error::invalid(format!("extension `{id}` has no UI")))?;
    read_text(package, &*fs, &package.path(&ui.path), store::MAX_PACKAGE)
        .await
        .map_err(error::invalid)
}

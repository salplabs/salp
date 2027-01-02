//! Extensions: which ones a project has, what the registry offers, and the
//! store of this computer that installs go to.

mod registry;
mod store;

use std::sync::Arc;
use std::time::Duration;

use camino::Utf8Path;
use salp_fs::{FsError, InstalledExtensions, ProjectFs};
use salp_project_config::extension::{
    installed::{global_extensions, ProjectExtensions, StoreIndex, MAX_TEXT_FILE},
    project_extensions, theme_contribution_errors, theme_errors, ExtensionManifest,
    ExtensionOrigin, ExtensionPackage,
};
use salp_protocol::{
    ErrorCode, ExtensionInfo, ExtensionList, ExtensionRequest, ExtensionResponse, ExtensionSource,
    ExtensionTheme, HostError, JsonDocument, MissingExtension,
};

#[cfg(not(target_arch = "wasm32"))]
pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;
#[cfg(target_arch = "wasm32")]
pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + 'a>>;

#[cfg(not(target_arch = "wasm32"))]
pub use Sync as MaybeSync;
#[cfg(target_arch = "wasm32")]
pub trait MaybeSync {}
#[cfg(target_arch = "wasm32")]
impl<T: ?Sized> MaybeSync for T {}

/// What the store needs from its host.
pub trait Effects: MaybeSync {
    fn fetch(
        &self,
        request: salp_host::HttpRequest,
    ) -> BoxFuture<'static, Result<Vec<u8>, HostError>>;
    fn now_millis(&self) -> u64;
    fn sleep(&self, duration: Duration) -> BoxFuture<'static, ()>;
}

fn internal(error: impl std::fmt::Display) -> HostError {
    HostError::new(ErrorCode::Internal, error.to_string())
}

fn invalid(error: impl std::fmt::Display) -> HostError {
    HostError::new(ErrorCode::InvalidInput, error.to_string())
}

fn fs_error(error: FsError) -> HostError {
    salp_fs::host_error_from_fs(error)
}

/// Answer `request`. `project` has the files of the project that it names.
pub fn handle<'a>(
    host: &'a dyn Effects,
    installed: InstalledExtensions,
    project: Option<Arc<dyn ProjectFs>>,
    request: ExtensionRequest,
) -> BoxFuture<'a, Result<ExtensionResponse, HostError>> {
    Box::pin(answer(host, installed, project, request))
}

async fn answer(
    host: &dyn Effects,
    installed: InstalledExtensions,
    project: Option<Arc<dyn ProjectFs>>,
    request: ExtensionRequest,
) -> Result<ExtensionResponse, HostError> {
    let store = store::Store {
        host,
        fs: installed.fs.clone(),
    };
    Ok(match request {
        ExtensionRequest::List { .. } => {
            ExtensionResponse::List(list(&installed, project.as_deref()).await?)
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
            ..
        } => {
            let version = store
                .install(&id, version.as_deref(), for_all_projects, project)
                .await?;
            ExtensionResponse::Installed { version }
        }
        ExtensionRequest::Remove { id } => {
            store.remove(&id).await?;
            ExtensionResponse::Empty
        }
        ExtensionRequest::Trust {
            local,
            listed,
            scripts,
            ..
        } => {
            let project = project.ok_or_else(|| invalid("trust belongs to a project"))?;
            let (_lock, mut index) = store.change().await?;
            let trust = store::project_trust(&mut index, &*project).await?;
            trust.local.extend(local);
            trust.listed.extend(listed);
            trust.scripts = scripts.or(trust.scripts);
            store.write(&index).await?;
            ExtensionResponse::Empty
        }
        ExtensionRequest::AcceptNotice => {
            let (_lock, mut index) = store.change().await?;
            index.notice_accepted = true;
            store.write(&index).await?;
            ExtensionResponse::Empty
        }
        ExtensionRequest::Ui { id, .. } => ExtensionResponse::Ui {
            source: ui_source(&installed, project.as_deref(), &id).await?,
        },
    })
}

/// The extensions of the project, or those for all projects, and the
/// filesystem that their paths need.
async fn resolve<'a>(
    installed: &'a InstalledExtensions,
    project: Option<&'a dyn ProjectFs>,
) -> Result<(ProjectExtensions, &'a dyn ProjectFs), HostError> {
    let found = match project {
        Some(project) => project_extensions(project),
        None => global_extensions(installed),
    };
    let found = found.await.map_err(fs_error)?;
    Ok((found, project.unwrap_or(&*installed.fs)))
}

fn source(origin: ExtensionOrigin) -> ExtensionSource {
    match origin {
        ExtensionOrigin::Project => ExtensionSource::Project,
        ExtensionOrigin::Listed => ExtensionSource::Listed,
        ExtensionOrigin::Global => ExtensionSource::Global,
    }
}

async fn list(
    installed: &InstalledExtensions,
    project: Option<&dyn ProjectFs>,
) -> Result<ExtensionList, HostError> {
    let index = StoreIndex::read(&*installed.fs).await.map_err(fs_error)?;
    let (found, fs) = resolve(installed, project).await?;
    let infos = found
        .packages
        .iter()
        .map(|package| info(package, fs, found.scripts_need_trust));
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
async fn ui_source(
    installed: &InstalledExtensions,
    project: Option<&dyn ProjectFs>,
    id: &str,
) -> Result<String, HostError> {
    let (found, fs) = resolve(installed, project).await?;
    let package = found
        .packages
        .iter()
        .find(|package| package.id == id)
        .ok_or_else(|| invalid(format!("extension `{id}` is not installed")))?;
    if package.trusted != Some(true) {
        return Err(HostError::new(
            ErrorCode::PermissionDenied,
            format!("extension `{id}` is not allowed to run in this project"),
        ));
    }
    let manifest = read_manifest(package, fs).await.map_err(invalid)?;
    let ui = manifest
        .contributes
        .ui
        .ok_or_else(|| invalid(format!("extension `{id}` has no UI")))?;
    read_text(package, fs, &package.path(&ui.path), store::MAX_PACKAGE)
        .await
        .map_err(invalid)
}

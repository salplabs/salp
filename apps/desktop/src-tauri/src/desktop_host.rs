//! Native Tauri adapter for [`salp_service::Host`].

use std::path::PathBuf;
use std::sync::Arc;

use camino::Utf8PathBuf;
use salp_fs::{NativeFs, ProjectFs};
use salp_protocol::{
    BuildMode, Event, GitRequest, GitResponse, HostError, NativeProjectLibrary, RecentProject,
    SalpCapabilities,
};
use salp_service::{
    default_protocol_capabilities, native_export_ledger, AdmittedProject, BoxFuture, Host,
    HostConfig, HostFs, ProjectAdmit, ProjectStore,
};
use tauri::{AppHandle, Emitter};

fn resolve_native_root(root_path: &str) -> PathBuf {
    let path = PathBuf::from(root_path);
    path.canonicalize().unwrap_or(path)
}

/// Shared host metadata for the desktop shell.
pub fn desktop_host_config() -> HostConfig {
    HostConfig {
        version: env!("CARGO_PKG_VERSION").to_string(),
        capabilities: SalpCapabilities {
            version: env!("CARGO_PKG_VERSION").to_string(),
            build: true,
            session: true,
            lsp: true,
            file_system_access_required: false,
            modes: vec![BuildMode::Debug, BuildMode::Production],
        },
        protocol_capabilities: default_protocol_capabilities(),
    }
}

/// Wraps desktop recent/library/favorite helpers for the service hub domain.
pub struct DesktopProjectStore;

impl ProjectStore for DesktopProjectStore {
    fn list_recent(&self) -> Result<Vec<RecentProject>, HostError> {
        crate::recent::list_recent().map_err(HostError::from)
    }

    fn save_recent(&self, entry: RecentProject) -> Result<(), HostError> {
        crate::recent::save_recent(entry).map_err(HostError::from)
    }

    fn remove_recent(&self, id: &str) -> Result<(), HostError> {
        crate::recent::remove_recent(id).map_err(HostError::from)
    }

    fn list_libraries(&self) -> Result<Vec<NativeProjectLibrary>, HostError> {
        crate::libraries::list_libraries().map_err(HostError::from)
    }

    fn save_library(&self, entry: NativeProjectLibrary) -> Result<(), HostError> {
        crate::libraries::save_library(entry).map_err(HostError::from)
    }

    fn remove_library(&self, id: &str) -> Result<(), HostError> {
        crate::libraries::remove_library(id).map_err(HostError::from)
    }

    fn list_favorites(&self) -> Result<Vec<String>, HostError> {
        crate::favorites::list_favorites().map_err(HostError::from)
    }

    fn set_favorite(&self, path: String, favorite: bool) -> Result<(), HostError> {
        crate::favorites::set_favorite(path, favorite).map_err(HostError::from)
    }
}

/// The one service instance the desktop app keeps in Tauri managed state.
pub type DesktopService = salp_service::Service<DesktopHost>;

pub struct DesktopHost {
    config: HostConfig,
    app: AppHandle,
    store: DesktopProjectStore,
    http: salp_service::NativeHttp,
}

impl DesktopHost {
    pub fn new(app: AppHandle) -> Self {
        Self {
            config: desktop_host_config(),
            app,
            store: DesktopProjectStore,
            http: salp_service::NativeHttp::default(),
        }
    }
}

impl ProjectAdmit for DesktopHost {
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError> {
        Ok(AdmittedProject::retained(
            root_path,
            Arc::new(salp_service::native_project(resolve_native_root(root_path)))
                as Arc<dyn ProjectFs>,
            root_path,
        ))
    }
}

impl HostFs for DesktopHost {
    fn export_ledger_path(&self) -> Result<PathBuf, HostError> {
        native_export_ledger()
    }

    fn output_fs(
        &self,
        root_path: &str,
        emit_roots: &[Utf8PathBuf],
        _source_fs: Arc<dyn ProjectFs>,
    ) -> Result<Arc<dyn ProjectFs>, HostError> {
        let root = resolve_native_root(root_path);
        let outputs = emit_roots
            .iter()
            .map(|path| path.as_std_path().to_path_buf());
        Ok(Arc::new(NativeFs::new(root).for_outputs(outputs)))
    }

    fn world_cache_dir(&self) -> Option<PathBuf> {
        Some(salp_host::device_dir(
            salp_protocol::StorageArea::WorldPreview.path(),
        ))
    }
}

impl Host for DesktopHost {
    fn target_resolver(&self, root_path: &str) -> Arc<dyn salp_service::TargetResolver> {
        salp_service::machine_target_resolver(root_path)
    }

    fn now_millis(&self) -> u64 {
        web_time::SystemTime::now()
            .duration_since(web_time::UNIX_EPOCH)
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0)
    }

    fn http(&self) -> Option<&dyn salp_service::HttpClient> {
        Some(&self.http)
    }

    fn config(&self) -> &HostConfig {
        &self.config
    }

    fn installed_extensions(&self) -> Option<salp_fs::InstalledExtensions> {
        Some(salp_service::native_extensions())
    }

    fn emit(&self, event: Event) {
        let _ = self.app.emit("salp:service-event", &event);
    }

    fn git(&self, request: GitRequest) -> BoxFuture<'_, Result<GitResponse, HostError>> {
        Box::pin(async move {
            use crate::git;
            match request {
                GitRequest::Status(req) => Ok(GitResponse::Status(
                    git::status(&req.root_path).await.map_err(HostError::from)?,
                )),
                GitRequest::Init(req) => Ok(GitResponse::Operation(
                    git::init(&req.root_path).await.map_err(HostError::from)?,
                )),
                GitRequest::Diff(req) => Ok(GitResponse::Diff(
                    git::diff(req).await.map_err(HostError::from)?,
                )),
                GitRequest::IndexText(req) => Ok(GitResponse::IndexText {
                    text: git::index_text(req).await.map_err(HostError::from)?,
                }),
                GitRequest::Stage(req) => Ok(GitResponse::Operation(
                    git::stage(req).await.map_err(HostError::from)?,
                )),
                GitRequest::Unstage(req) => Ok(GitResponse::Operation(
                    git::unstage(req).await.map_err(HostError::from)?,
                )),
                GitRequest::ApplySelection(req) => Ok(GitResponse::Operation(
                    git::apply_selection(req).await.map_err(HostError::from)?,
                )),
                GitRequest::ResolveConflict(req) => Ok(GitResponse::Operation(
                    git::resolve_conflict(req).await.map_err(HostError::from)?,
                )),
                GitRequest::Merge(req) => Ok(GitResponse::Operation(
                    git::sequence(req, false).await.map_err(HostError::from)?,
                )),
                GitRequest::Rebase(req) => Ok(GitResponse::Operation(
                    git::sequence(req, true).await.map_err(HostError::from)?,
                )),
                GitRequest::Discard(req) => Ok(GitResponse::Operation(
                    git::discard(req).await.map_err(HostError::from)?,
                )),
                GitRequest::Commit(req) => Ok(GitResponse::Operation(
                    git::commit(req).await.map_err(HostError::from)?,
                )),
                GitRequest::Branches(req) => Ok(GitResponse::Branches {
                    branches: git::branches(&req.root_path)
                        .await
                        .map_err(HostError::from)?,
                }),
                GitRequest::CheckoutBranch(req) => Ok(GitResponse::Operation(
                    git::checkout(req).await.map_err(HostError::from)?,
                )),
                GitRequest::CreateBranch(req) => Ok(GitResponse::Operation(
                    git::create_branch(req).await.map_err(HostError::from)?,
                )),
                GitRequest::DeleteBranch(req) => Ok(GitResponse::Operation(
                    git::delete_branch(req).await.map_err(HostError::from)?,
                )),
                GitRequest::History(req) => Ok(GitResponse::History {
                    entries: git::history(&req.root_path, req.path, req.limit.unwrap_or(50))
                        .await
                        .map_err(HostError::from)?,
                }),
                GitRequest::Remotes(req) => Ok(GitResponse::Remotes {
                    remotes: git::remotes(&req.root_path)
                        .await
                        .map_err(HostError::from)?,
                }),
                GitRequest::Fetch(req) => Ok(GitResponse::Operation(
                    git::fetch(&req.root_path).await.map_err(HostError::from)?,
                )),
                GitRequest::Pull(req) => Ok(GitResponse::Operation(
                    git::pull(&req.root_path).await.map_err(HostError::from)?,
                )),
                GitRequest::Push(req) => Ok(GitResponse::Operation(
                    git::push(&req.root_path).await.map_err(HostError::from)?,
                )),
                GitRequest::PublishPlan(req) => Ok(GitResponse::PublishPlan(
                    git::publish_plan(req).await.map_err(HostError::from)?,
                )),
                GitRequest::Publish(req) => Ok(GitResponse::Publish {
                    outcome: git::publish(req).await.map_err(HostError::from)?,
                }),
            }
        })
    }

    fn project_store(&self) -> Option<&dyn ProjectStore> {
        Some(&self.store)
    }

    fn lsp_root_uri(&self, root_path: &str) -> String {
        let path = PathBuf::from(root_path);
        let path = path.canonicalize().unwrap_or(path);
        salp_lsp::file_uri(&path)
    }
}

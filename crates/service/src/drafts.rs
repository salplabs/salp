//! Drafts: changes held beside a project until they are kept.
//!
//! [`DraftHost`] is the one place that knows a root can name a draft. It
//! admits `<project>/salp/.local/drafts/<id>` as the project with the draft's
//! changes over it, so every handler works in a draft without knowing.

use std::collections::HashMap;
#[cfg(not(target_arch = "wasm32"))]
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use camino::Utf8PathBuf;
use salp_fs::{FsError, ProjectFs};
use salp_project_config::TargetResolver;
use salp_protocol::{
    Blob, DraftAction, DraftApplyRequest, DraftChangesRequest, DraftCheck, DraftConflict,
    DraftDiscardRequest, DraftEdit, DraftExpectation, DraftFileChange, DraftKeepRequest, DraftKept,
    DraftOpenRequest, DraftPreference, DraftRequest, DraftResponse, DraftSummary, ErrorCode, Event,
    GitRequest, GitResponse, HostError,
};
use salp_workspace::{
    draft_root, split_draft_root, valid_draft_id, DraftChange, DraftFs, DraftInfo, DraftSide,
};

use crate::error;
use crate::host::{
    AdmittedProject, BoxFuture, Host, HostConfig, HostFs, HttpClient, MaybeSend, ProjectAdmit,
    ProjectStore, WorkerTask,
};
use crate::Service;

/// The injected host, with drafts as further roots.
pub(crate) struct DraftHost<H> {
    host: H,
    /// Open drafts by root. Requests share one, so each sees the others'
    /// changes.
    open: Mutex<HashMap<String, OpenDraft>>,
    /// Who to tell what the service writes. Browsers have no watcher whose
    /// events this would have to beat.
    #[cfg(not(target_arch = "wasm32"))]
    sources: Arc<crate::workspace_sources::WorkspaceRoots>,
}

struct OpenDraft {
    /// The project's identity, which tells a replaced registration apart.
    source: String,
    fs: Arc<DraftFs>,
    used_ms: u64,
}

/// Drafts and analyses nobody used for this long are dropped: they hold file
/// contents and a whole project index, and load again when they are needed.
const IDLE_MS: u64 = 5 * 60_000;

impl<H> DraftHost<H> {
    pub(crate) fn new(
        host: H,
        #[cfg(not(target_arch = "wasm32"))] sources: Arc<crate::workspace_sources::WorkspaceRoots>,
    ) -> Self {
        Self {
            host,
            open: Mutex::default(),
            #[cfg(not(target_arch = "wasm32"))]
            sources,
        }
    }

    pub(crate) fn inner(&self) -> &H {
        &self.host
    }
}

/// The project a root belongs to: itself, or the one its drafts lie over.
pub(crate) fn project_root(mut root: &str) -> &str {
    while let Some((base, _)) = split_draft_root(root) {
        root = base;
    }
    root
}

/// Both separators are valid inside a draft address. The host's project
/// token is opaque and must keep its exact spelling.
fn draft_address(root: &str) -> std::borrow::Cow<'_, str> {
    let project = project_root(root);
    let suffix = &root[project.len()..];
    if suffix.contains('\\') {
        format!("{project}{}", suffix.replace('\\', "/")).into()
    } else {
        root.into()
    }
}

/// The address of each stored draft, through the ones it is stacked on.
fn stored_roots(project: &str, drafts: &[DraftInfo]) -> HashMap<String, String> {
    let over = drafts
        .iter()
        .map(|draft| (draft.id.as_str(), draft.over.as_deref()))
        .collect::<HashMap<_, _>>();
    drafts
        .iter()
        .map(|draft| {
            let mut chain = vec![draft.id.as_str()];
            // A base that is gone, or a cycle, ends the chain at the project.
            while let Some(Some(base)) = over.get(chain[chain.len() - 1]) {
                if !over.contains_key(base) || chain.contains(base) {
                    break;
                }
                chain.push(base);
            }
            let root = chain
                .iter()
                .rev()
                .fold(project.to_owned(), |root, id| draft_root(&root, id));
            (draft.id.clone(), root)
        })
        .collect()
}

impl<H: Host> DraftHost<H> {
    /// The project at `root`, which is no draft. Its sources learn of every
    /// write through this file system.
    fn project(&self, root: &str) -> Result<AdmittedProject, HostError> {
        #[cfg_attr(target_arch = "wasm32", allow(unused_mut))]
        let mut admitted = self.host.admit_project(root)?;
        #[cfg(not(target_arch = "wasm32"))]
        {
            admitted.source_fs = self.reported(admitted.source_fs, &admitted.source_id);
        }
        Ok(admitted)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn reported(&self, fs: Arc<dyn ProjectFs>, source_id: &str) -> Arc<dyn ProjectFs> {
        crate::reported_fs::reported(fs, self.sources.clone(), source_id.to_owned())
    }

    /// The draft at `root`, and what it lies over: the project, or a draft.
    fn draft(&self, root: &str) -> Result<(Arc<DraftFs>, AdmittedProject), HostError> {
        let root = draft_address(root);
        let (base, id) = split_draft_root(&root)
            .ok_or_else(|| error::invalid(format!("`{root}` is not the root of a draft")))?;
        let admitted = self.admit_project(base)?;
        let now = self.host.now_millis();
        let mut open = self.open.lock().map_err(error::internal)?;
        if let Some(known) = open.get_mut(root.as_ref()) {
            if known.source == admitted.source_id {
                known.used_ms = now;
                known.fs.expire();
                return Ok((Arc::clone(&known.fs), admitted));
            }
        }
        open.retain(|_, known| {
            Arc::strong_count(&known.fs) > 1 || now.saturating_sub(known.used_ms) < IDLE_MS
        });
        let draft = Arc::new(DraftFs::new(Arc::clone(&admitted.source_fs), id));
        open.insert(
            root.into_owned(),
            OpenDraft {
                source: admitted.source_id.clone(),
                fs: Arc::clone(&draft),
                used_ms: now,
            },
        );
        Ok((draft, admitted))
    }

    // All manifests live side by side. A shortened or forged address would
    // use a different write lock and could keep changes into the wrong base.
    async fn validate_stack(&self, mut root: &str, over: Option<&str>) -> Result<(), HostError> {
        let mut parent = over.map(str::to_owned);
        while let Some((base, _)) = split_draft_root(root) {
            if parent.as_deref() != split_draft_root(base).map(|(_, id)| id) {
                return Err(error::invalid("the draft is not on the requested base"));
            }
            if parent.is_none() {
                break;
            }
            let (layer, _) = self.draft(base)?;
            parent = layer.info().await.map_err(error::fs)?.over;
            root = base;
        }
        Ok(())
    }

    fn close(&self, root: &str) -> Result<bool, HostError> {
        let mut open = self.open.lock().map_err(error::internal)?;
        open.remove(draft_address(root).as_ref());
        let base = project_root(root);
        Ok(!open.keys().any(|other| project_root(other) == base))
    }
}

impl<H: Host> ProjectAdmit for DraftHost<H> {
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError> {
        if split_draft_root(root_path).is_none() {
            return self.project(root_path);
        }
        let (draft, base) = self.draft(root_path)?;
        Ok(AdmittedProject::retained(
            root_path,
            draft as Arc<dyn ProjectFs>,
            format!("{}\0draft\0{}", base.source_id, draft_address(root_path)),
        ))
    }
}

impl<H: Host> HostFs for DraftHost<H> {
    #[cfg(not(target_arch = "wasm32"))]
    fn export_ledger_path(&self) -> Result<PathBuf, HostError> {
        self.host.export_ledger_path()
    }

    /// A draft builds to the project's outputs. The ownership record they are
    /// checked against is the project's too.
    fn output_fs(
        &self,
        root_path: &str,
        emit_roots: &[Utf8PathBuf],
        source_fs: Arc<dyn ProjectFs>,
    ) -> Result<Arc<dyn ProjectFs>, HostError> {
        let project = project_root(root_path);
        let admitted = self.host.admit_project(project)?;
        let source_fs = match split_draft_root(root_path) {
            None => source_fs,
            Some(_) => admitted.source_fs,
        };
        let output = self.host.output_fs(project, emit_roots, source_fs)?;
        // A build can be told to write where searches look.
        #[cfg(not(target_arch = "wasm32"))]
        let output = self.reported(output, &admitted.source_id);
        Ok(output)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn project_changed(&self, root_path: &str) {
        let Ok(admitted) = self.host.admit_project(project_root(root_path)) else {
            return;
        };
        if let Some(sources) = self.sources.find(&admitted.source_id) {
            sources.watched_loss();
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn world_cache_dir(&self) -> Option<PathBuf> {
        self.host.world_cache_dir()
    }
}

impl<H: Host> Host for DraftHost<H> {
    fn config(&self) -> &HostConfig {
        self.host.config()
    }

    fn now_millis(&self) -> u64 {
        self.host.now_millis()
    }

    fn sleep(&self, duration: std::time::Duration) -> BoxFuture<'static, ()> {
        self.host.sleep(duration)
    }

    fn http(&self) -> Option<&dyn HttpClient> {
        self.host.http()
    }

    fn spawn_worker(&self, name: &str, task: WorkerTask) -> Result<(), HostError> {
        self.host.spawn_worker(name, task)
    }

    fn spawn_blocking<F, R>(&self, f: F) -> BoxFuture<'static, Result<R, HostError>>
    where
        F: FnOnce() -> Result<R, HostError> + MaybeSend + 'static,
        R: MaybeSend + 'static,
    {
        self.host.spawn_blocking(f)
    }

    fn emit(&self, event: Event) {
        self.host.emit(event);
    }

    fn target_resolver(&self, root_path: &str) -> Arc<dyn TargetResolver> {
        self.host.target_resolver(project_root(root_path))
    }

    /// Distinct per draft: an open session of the project does not see a
    /// draft's files.
    fn lsp_root_uri(&self, root_path: &str) -> String {
        match split_draft_root(root_path) {
            None => self.host.lsp_root_uri(root_path),
            Some((base, id)) => draft_root(&self.lsp_root_uri(base), id),
        }
    }

    fn git(&self, request: GitRequest) -> BoxFuture<'_, Result<GitResponse, HostError>> {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(root) = git_changes(&request).map(str::to_owned) {
            return Box::pin(async move {
                let result = self.host.git(request).await;
                // One that failed can have changed some files.
                self.project_changed(&root);
                result
            });
        }
        self.host.git(request)
    }

    fn project_store(&self) -> Option<&dyn ProjectStore> {
        self.host.project_store()
    }

    fn installed_extensions(&self) -> Option<salp_fs::InstalledExtensions> {
        self.host.installed_extensions()
    }
}

/// The project whose files `request` can change, through hooks too.
#[cfg(not(target_arch = "wasm32"))]
fn git_changes(request: &GitRequest) -> Option<&str> {
    match request {
        GitRequest::ResolveConflict(request) => Some(&request.root_path),
        GitRequest::Merge(request) | GitRequest::Rebase(request) => Some(&request.root_path),
        GitRequest::Discard(request) => Some(&request.root_path),
        GitRequest::Commit(request) => Some(&request.root_path),
        GitRequest::CheckoutBranch(request) | GitRequest::CreateBranch(request) => {
            Some(&request.root_path)
        }
        GitRequest::Pull(request) => Some(&request.root_path),
        GitRequest::Status(_)
        | GitRequest::Init(_)
        | GitRequest::Diff(_)
        | GitRequest::IndexText(_)
        | GitRequest::Stage(_)
        | GitRequest::Unstage(_)
        | GitRequest::ApplySelection(_)
        | GitRequest::Branches(_)
        | GitRequest::DeleteBranch(_)
        | GitRequest::History(_)
        | GitRequest::Remotes(_)
        | GitRequest::Fetch(_)
        | GitRequest::Push(_)
        | GitRequest::PublishPlan(_)
        | GitRequest::Publish(_) => None,
    }
}

/// One analysis per project, shared by its drafts and apart from the editor's.
#[cfg(all(feature = "language", feature = "lint"))]
#[derive(Default)]
pub(crate) struct DraftAnalyses(Mutex<HashMap<String, Arc<futures_util::lock::Mutex<Slot>>>>);

#[cfg(all(feature = "language", feature = "lint"))]
#[derive(Default)]
struct Slot {
    source: String,
    lint: Option<salp_lint::OverlayLint>,
    refreshed_ms: u64,
}

#[cfg(not(all(feature = "language", feature = "lint")))]
#[derive(Default)]
pub(crate) struct DraftAnalyses {}

/// How long the project's files count as unchanged between edits of an agent.
#[cfg(all(feature = "language", feature = "lint"))]
const FRESH_MS: u64 = 2_000;

pub(crate) async fn handle<H: Host>(
    service: &Service<H>,
    request: DraftRequest,
) -> Result<DraftResponse, HostError> {
    let host = &service.host;
    match request {
        DraftRequest::Open(request) => service.open_draft(request).await.map(DraftResponse::Draft),
        DraftRequest::List(request) => service
            .list_drafts(&request.root_path)
            .await
            .map(|drafts| DraftResponse::Drafts { drafts }),
        DraftRequest::Changes(request) => service
            .draft_changes(request)
            .await
            .map(|changes| DraftResponse::Changes { changes }),
        DraftRequest::Apply(request) => service
            .apply_draft(request)
            .await
            .map(|(paths, check)| DraftResponse::Applied { paths, check }),
        DraftRequest::Check(request) => service
            .check_draft(&request.root_path)
            .await
            .map(DraftResponse::Checked),
        DraftRequest::Keep(request) => service.keep_draft(request).await.map(DraftResponse::Kept),
        DraftRequest::Discard(request) => service
            .discard_draft(request)
            .await
            .map(|()| DraftResponse::Empty),
        DraftRequest::Checkpoint(request) => {
            let (draft, _) = host.draft(&request.root_path)?;
            draft
                .checkpoint(&request.checkpoint)
                .await
                .map_err(error::fs)?;
            Ok(DraftResponse::Empty)
        }
        DraftRequest::Restore(request) => {
            let (draft, _) = host.draft(&request.root_path)?;
            draft
                .restore(&request.checkpoint)
                .await
                .map_err(error::fs)?;
            Ok(DraftResponse::Empty)
        }
        DraftRequest::Materialize(request) => service
            .materialize_draft(&request.root_path)
            .await
            .map(|(path, taken)| DraftResponse::Materialized { path, taken }),
    }
}

impl<H: Host> Service<H> {
    pub async fn open_draft(&self, request: DraftOpenRequest) -> Result<DraftSummary, HostError> {
        let host = &self.host;
        if !valid_draft_id(&request.id) {
            return Err(error::invalid(format!(
                "`{}` is not a draft name: use lowercase letters, digits and `_`",
                request.id
            )));
        }
        let root = draft_root(&request.root_path, &request.id);
        let over = split_draft_root(&request.root_path).map(|(_, id)| id);
        if over == Some(request.id.as_str()) {
            return Err(error::invalid("a draft cannot be stacked on itself"));
        }
        let (draft, _) = host.draft(&root)?;
        let info = draft
            .create(&request.title, over)
            .await
            .map_err(error::fs)?;
        let folder = draft.has_folder().await.map_err(error::fs)?;
        Ok(summary(info, root, folder))
    }

    pub async fn list_drafts(&self, root_path: &str) -> Result<Vec<DraftSummary>, HostError> {
        let host = &self.host;
        let base = project_root(root_path);
        // Every project lists its drafts when it opens.
        #[cfg(all(feature = "language", feature = "lint"))]
        self.state.drafts.release_idle(host.now_millis())?;
        let fs = host.admit_project(base)?.source_fs;
        let stored = DraftFs::list(&fs).await.map_err(error::fs)?;
        let mut roots = stored_roots(base, &stored);
        let mut drafts = Vec::with_capacity(stored.len());
        for info in stored {
            let draft = DraftFs::new(Arc::clone(&fs), info.id.as_str());
            let folder = draft.has_folder().await.map_err(error::fs)?;
            let root = roots.remove(&info.id).unwrap_or_default();
            drafts.push(summary(info, root, folder));
        }
        Ok(drafts)
    }

    pub async fn check_draft(&self, root_path: &str) -> Result<DraftCheck, HostError> {
        check_all(self, root_path).await
    }

    pub async fn keep_draft(&self, request: DraftKeepRequest) -> Result<DraftKept, HostError> {
        let host = &self.host;
        let (draft, _) = host.draft(&request.root_path)?;
        let info = draft.info().await.map_err(error::fs)?;
        host.validate_stack(&request.root_path, info.over.as_deref())
            .await?;
        // Keeping writes to the project, as file requests do.
        let project = project_root(&request.root_path);
        for change in draft.changes().await.map_err(error::fs)? {
            let selected =
                (request.paths.as_deref()).is_none_or(|paths| paths.contains(&change.path));
            if selected && change.after.is_some() {
                crate::paths::project_target(project, &change.path)?;
            }
        }
        let prefer = request.prefer.map(|side| match side {
            DraftPreference::Project => DraftSide::Project,
            _ => DraftSide::Draft,
        });
        let kept = draft
            .keep(request.paths.as_deref(), prefer)
            .await
            .map_err(error::fs)?;
        Ok(DraftKept {
            written: kept.written,
            deleted: kept.deleted,
            conflicts: kept
                .conflicts
                .into_iter()
                .map(|conflict| DraftConflict {
                    path: conflict.path,
                    reason: conflict.reason,
                })
                .collect(),
        })
    }

    pub async fn discard_draft(&self, request: DraftDiscardRequest) -> Result<(), HostError> {
        let host = &self.host;
        let (draft, _) = host.draft(&request.root_path)?;
        match &request.paths {
            Some(paths) => draft.discard(Some(paths)).await.map_err(error::fs)?,
            // Others start from its files, so it stays, without changes.
            None if carries_drafts(host, &request.root_path).await? => {
                draft.discard(None).await.map_err(error::fs)?;
            }
            None => {
                match draft.delete().await {
                    Ok(()) | Err(FsError::NotFound { .. }) => {}
                    Err(failure) => return Err(error::fs(failure)),
                }
                if host.close(&request.root_path)? {
                    #[cfg(all(feature = "language", feature = "lint"))]
                    self.state.drafts.forget(project_root(&request.root_path))?;
                }
            }
        }
        Ok(())
    }

    pub async fn materialize_draft(
        &self,
        root_path: &str,
    ) -> Result<(String, Vec<String>), HostError> {
        let host = &self.host;
        let (draft, _) = host.draft(root_path)?;
        let project = host.admit_project(project_root(root_path))?;
        let Some(root) = project
            .source_fs
            .native_root()
            .map(std::path::Path::to_path_buf)
        else {
            return Err(HostError::unsupported(
                "a draft becomes a folder only in the desktop app and the command line",
            ));
        };
        let (folder, taken) = draft.sync_folder().await.map_err(error::fs)?;
        Ok((root.join(folder.as_std_path()).display().to_string(), taken))
    }

    pub async fn draft_changes(
        &self,
        request: DraftChangesRequest,
    ) -> Result<Vec<DraftFileChange>, HostError> {
        let (draft, _) = self.host.draft(&request.root_path)?;
        let known = request
            .known
            .iter()
            .map(|change| (change.path.as_str(), change.revision.as_str()))
            .collect::<HashMap<_, _>>();
        let changes = match &request.since {
            Some(checkpoint) => draft.changes_since(checkpoint).await,
            None => draft.changes().await,
        }
        .map_err(error::fs)?
        .into_iter()
        .map(|change| {
            let unchanged = known.get(change.path.as_str()) == Some(&change.revision.as_str());
            wire_change(change, request.contents, unchanged)
        })
        .collect();
        Ok(changes)
    }

    pub async fn apply_draft(
        &self,
        request: DraftApplyRequest,
    ) -> Result<(Vec<String>, Option<DraftCheck>), HostError> {
        let (draft, _) = self.host.draft(&request.root_path)?;
        let writer = draft.begin_write().await.map_err(error::fs)?;
        self.host
            .validate_stack(&request.root_path, writer.over())
            .await?;
        // Later edits of a batch see the earlier ones; nothing is stored until all fit.
        let mut planned = Vec::<(Utf8PathBuf, Option<Vec<u8>>)>::new();
        for edit in request.edits {
            let (path, bytes) = resolve(&writer, &planned, edit).await?;
            match planned.iter_mut().find(|(known, _)| *known == path) {
                Some((_, planned)) => *planned = bytes,
                None => planned.push((path, bytes)),
            }
        }
        let paths = planned
            .iter()
            .map(|(path, _)| path.as_str().to_owned())
            .collect::<Vec<_>>();
        writer.apply(planned).await.map_err(error::fs)?;
        let check = match request.check {
            true => check_changed(self, &request.root_path).await,
            false => None,
        };
        Ok((paths, check))
    }
}

/// Whether other drafts are stacked on the one at `root`.
async fn carries_drafts<H: Host>(host: &DraftHost<H>, root: &str) -> Result<bool, HostError> {
    let Some((_, id)) = split_draft_root(root) else {
        return Ok(false);
    };
    let project = host.admit_project(project_root(root))?.source_fs;
    let drafts = DraftFs::list(&project).await.map_err(error::fs)?;
    Ok(drafts.iter().any(|draft| draft.over.as_deref() == Some(id)))
}

fn summary(info: DraftInfo, root_path: String, folder: bool) -> DraftSummary {
    DraftSummary {
        id: info.id,
        title: info.title,
        over: info.over,
        root_path,
        created_ms: info.created_ms,
        updated_ms: info.updated_ms,
        files: info.files,
        folder,
    }
}

fn wire_change(change: DraftChange, contents: bool, unchanged: bool) -> DraftFileChange {
    let (added, removed) = match unchanged {
        true => (0, 0),
        false => change.line_counts(),
    };
    let binary = !unchanged && !change.is_text();
    let blob = |bytes: Option<Arc<[u8]>>| {
        bytes
            .filter(|_| contents && !unchanged)
            .map(|bytes| Blob::from(bytes.to_vec()))
    };
    DraftFileChange {
        action: match (&change.before, &change.after) {
            (None, _) => DraftAction::Created,
            (_, None) => DraftAction::Deleted,
            _ => DraftAction::Edited,
        },
        path: change.path,
        revision: change.revision,
        unchanged,
        binary,
        added,
        removed,
        before: blob(change.before),
        after: blob(change.after),
    }
}

async fn resolve(
    draft: &salp_workspace::DraftWrite<'_>,
    planned: &[(Utf8PathBuf, Option<Vec<u8>>)],
    edit: DraftEdit,
) -> Result<(Utf8PathBuf, Option<Vec<u8>>), HostError> {
    let current = |path: Utf8PathBuf| async move {
        if let Some((_, bytes)) = planned.iter().find(|(known, _)| *known == path) {
            return Ok((path, bytes.clone()));
        }
        match draft.read(&path).await {
            Ok(bytes) => Ok((path, Some(bytes))),
            Err(FsError::NotFound { .. }) => Ok((path, None)),
            Err(failure) => Err(error::fs(failure)),
        }
    };
    let stale = |path: &Utf8PathBuf, message: String| {
        error::host(
            HostError::new(ErrorCode::StaleRevision, message).with_paths([path.to_string()]),
        )
    };
    match edit {
        DraftEdit::Write {
            path,
            text,
            expected,
        } => {
            let path = crate::paths::normalize_relative(&path)?;
            let Some(expected) = expected else {
                return Ok((path, Some(text.into_bytes())));
            };
            let (path, found) = current(path).await?;
            match (expected, found) {
                (DraftExpectation::Missing, None) => {}
                (DraftExpectation::Text { text }, Some(found)) if found == text.as_bytes() => {}
                (DraftExpectation::Missing, Some(_)) => {
                    return Err(stale(&path, format!("`{path}` exists already")))
                }
                (DraftExpectation::Text { .. }, None) => {
                    return Err(stale(&path, format!("`{path}` does not exist any more")))
                }
                (DraftExpectation::Text { .. }, Some(_)) => {
                    return Err(stale(
                        &path,
                        format!("`{path}` changed since it was read; read it again"),
                    ))
                }
            }
            Ok((path, Some(text.into_bytes())))
        }
        DraftEdit::WriteBytes { path, contents } => Ok((
            crate::paths::normalize_relative(&path)?,
            Some(contents.into()),
        )),
        DraftEdit::Replace {
            path,
            find,
            replace,
            all,
        } => {
            let (path, found) = current(crate::paths::normalize_relative(&path)?).await?;
            let found = found.ok_or_else(|| {
                error::host(
                    HostError::new(ErrorCode::NotFound, format!("`{path}` does not exist"))
                        .with_paths([path.to_string()]),
                )
            })?;
            let text = String::from_utf8(found)
                .map_err(|_| error::invalid(format!("`{path}` is not a text file")))?;
            if find.is_empty() {
                return Err(error::invalid(format!(
                    "the text to replace in `{path}` is empty"
                )));
            }
            match text.matches(&find).count() {
                0 => Err(stale(
                    &path,
                    format!("`{path}` does not contain the text to replace; read it again"),
                )),
                count if count > 1 && !all => Err(error::invalid(format!(
                    "`{path}` contains the text to replace {count} times; include more of the lines around it, or replace all"
                ))),
                _ => Ok((path, Some(text.replace(&find, &replace).into_bytes()))),
            }
        }
        DraftEdit::Delete { path } => {
            let (path, found) = current(crate::paths::normalize_relative(&path)?).await?;
            match found {
                Some(_) => Ok((path, None)),
                None => Err(error::host(
                    HostError::new(ErrorCode::NotFound, format!("`{path}` does not exist"))
                        .with_paths([path.to_string()]),
                )),
            }
        }
    }
}

#[cfg(all(feature = "language", feature = "lint"))]
mod check {
    use std::collections::BTreeMap;

    use super::*;
    use salp_lint::{LintEnvironment, OverlayLint, OverlayReport};
    use salp_protocol::{LintCategory, LintRunRequest};
    use web_time::Instant;

    impl DraftAnalyses {
        /// Drop the analyses of projects whose agents have been idle.
        pub(super) fn release_idle(&self, now_ms: u64) -> Result<(), HostError> {
            let mut slots = self.0.lock().map_err(error::internal)?;
            // One that is shared is at work.
            slots.retain(|_, slot| {
                Arc::get_mut(slot)
                    .is_none_or(|slot| now_ms.saturating_sub(slot.get_mut().refreshed_ms) < IDLE_MS)
            });
            Ok(())
        }

        fn slot(&self, key: &str) -> Result<Arc<futures_util::lock::Mutex<Slot>>, HostError> {
            let mut slots = self.0.lock().map_err(error::internal)?;
            Ok(Arc::clone(slots.entry(key.to_owned()).or_default()))
        }

        pub(super) fn forget(&self, key: &str) -> Result<(), HostError> {
            self.0.lock().map_err(error::internal)?.remove(key);
            Ok(())
        }
    }

    fn failed(failure: salp_lint::LintError) -> HostError {
        match failure {
            salp_lint::LintError::Config(_) => error::invalid(failure),
            other => error::internal(other),
        }
    }

    /// A draft's changes by path; `None` deletes the file.
    type Changes = BTreeMap<String, Option<Arc<[u8]>>>;

    /// The changes of every draft from the project up to the one at `root`.
    async fn changes_up_to<H: Host>(
        host: &DraftHost<H>,
        mut root: &str,
    ) -> Result<Changes, HostError> {
        let mut changes = Changes::new();
        while let Some((base, _)) = split_draft_root(root) {
            let (draft, _) = host.draft(root)?;
            for change in draft.changes().await.map_err(error::fs)? {
                // The topmost draft decides.
                changes.entry(change.path).or_insert(change.after);
            }
            root = base;
        }
        Ok(changes)
    }

    /// Language findings the draft introduces: in its own files, and in every
    /// file when `everything` is set or its changes reach other files. Compared
    /// with what lies below the draft: the project, or the draft it is on.
    async fn language<H: Host>(
        service: &Service<H>,
        root: &str,
        everything: bool,
    ) -> Result<OverlayReport, HostError> {
        let host = &service.host;
        let (draft, _) = host.draft(root)?;
        let base = project_root(root);
        let admitted = host.admit_project(base)?;
        let slot = service.state.drafts.slot(base)?;
        let mut slot = slot.lock_owned().await;
        if slot.source != admitted.source_id {
            slot.source = admitted.source_id;
            slot.lint = None;
        }
        let fs = admitted.source_fs.as_ref();
        let now = host.now_millis();
        match slot.lint.take() {
            Some(mut lint) => {
                if everything || now.saturating_sub(slot.refreshed_ms) > FRESH_MS {
                    lint.refresh(fs).await.map_err(failed)?;
                    slot.refreshed_ms = now;
                }
                slot.lint = Some(lint);
            }
            None => {
                let environment = LintEnvironment {
                    root_uri: host.lsp_root_uri(base),
                };
                slot.lint = Some(OverlayLint::open(fs, environment).await.map_err(failed)?);
                slot.refreshed_ms = now;
            }
        }
        let own = draft.changes().await.map_err(error::fs)?;
        let files = own
            .into_iter()
            .filter(|change| change.after.is_some())
            .map(|change| change.path)
            .collect::<Vec<_>>();
        let changes = changes_up_to(host, root).await?;
        let below = match split_draft_root(root) {
            Some((below, _)) => changes_up_to(host, below).await?,
            None => Changes::new(),
        };
        host.spawn_blocking(move || {
            let lint = slot
                .lint
                .as_mut()
                .ok_or_else(|| error::internal("the draft analysis is gone"))?;
            let mut check = |files: Option<&[String]>| match below.is_empty() {
                true => lint.check(changes.clone(), files),
                false => lint.check_over(below.clone(), changes.clone(), files),
            };
            let report = check((!everything).then_some(&files[..]));
            Ok(match report.affects_others {
                true => check(None),
                false => report,
            })
        })
        .await
    }

    /// The check that follows an edit. It never fails the edit: a project that
    /// cannot be analyzed reports nothing.
    pub(crate) async fn check_changed<H: Host>(
        service: &Service<H>,
        root: &str,
    ) -> Option<DraftCheck> {
        let started = Instant::now();
        let report = language(service, root, false).await.ok()?;
        Some(DraftCheck {
            introduced: report.introduced,
            files_checked: report.files_checked,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    }

    /// Every rule family this host has over the whole project, compared with
    /// the project without the draft.
    pub(crate) async fn check_all<H: Host>(
        service: &Service<H>,
        root: &str,
    ) -> Result<DraftCheck, HostError> {
        let started = Instant::now();
        let report = language(service, root, true).await?;
        let (draft, admitted) = service.host.draft(root)?;
        let environment = LintEnvironment {
            root_uri: service.host.lsp_root_uri(root),
        };
        let mut request = LintRunRequest::new(root);
        request.categories = LintCategory::ALL
            .into_iter()
            .filter(|category| {
                *category != LintCategory::Language && salp_lint::compiled(*category)
            })
            .collect();
        let before = salp_lint::run(
            admitted.source_fs.as_ref(),
            &request,
            &environment,
            None,
            None,
        )
        .await
        .map_err(failed)?;
        let after = salp_lint::run(draft.as_ref(), &request, &environment, None, None)
            .await
            .map_err(failed)?;
        let mut introduced = report.introduced;
        introduced.extend(salp_lint::introduced(
            &before.diagnostics,
            after.diagnostics,
        ));
        Ok(DraftCheck {
            introduced,
            files_checked: report.files_checked,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    }
}

#[cfg(all(feature = "language", feature = "lint"))]
use check::{check_all, check_changed};

#[cfg(not(all(feature = "language", feature = "lint")))]
async fn check_changed<H: Host>(_: &Service<H>, _: &str) -> Option<DraftCheck> {
    None
}

#[cfg(not(all(feature = "language", feature = "lint")))]
async fn check_all<H: Host>(_: &Service<H>, _: &str) -> Result<DraftCheck, HostError> {
    Err(error::not_compiled("lint"))
}

#[cfg(test)]
mod tests;

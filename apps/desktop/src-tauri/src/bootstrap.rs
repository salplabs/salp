//! Tauri `t = 0` startup pre-warming for the most recently opened native project.
//!
//! While WKWebView/WebView2 initializes (~150–250 ms), `.setup()` spawns a
//! background task that reads the most recently opened native project from
//! `recent_projects.json` and opens its LSP session immediately. When the
//! frontend attaches via `take_prewarmed_lsp_session`, the workspace seed and
//! index warmup are already underway or complete.

use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use salp_protocol::{
    HostError, HubRequest, HubResponse, LanguageRequest, LanguageResponse, LspOpenRequest,
    NativeProjectLibrary, RecentProject, Request, Response, SessionIdRequest,
};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tokio::sync::{oneshot, watch};

use crate::desktop_host::DesktopService;
use crate::error::AppError;
use crate::startup_timing::log_probe_milestone;

const UNCLAIMED_PREWARM_TTL: Duration = Duration::from_secs(30);
const IN_FLIGHT_CLAIM_WAIT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrewarmedSession {
    pub path: String,
    pub session_id: String,
    pub root_uri: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrewarmedHubCatalog {
    pub recent: Vec<RecentProject>,
    pub libraries: Vec<NativeProjectLibrary>,
    pub favorites: Vec<String>,
    /// Paths of `recent` whose `config.json` existed when the catalog was read,
    /// so restoring the last project needs no existence check over IPC.
    #[serde(skip)]
    pub restorable: Vec<String>,
}

/// Signals that an in-flight prewarm settled. A `watch` keeps the settled value,
/// so a waiter that subscribes before the signal but polls after it still wakes.
type Settled = watch::Sender<bool>;

fn settled() -> Settled {
    watch::Sender::new(false)
}

async fn wait_settled(mut settled: watch::Receiver<bool>) {
    let _ = tokio::time::timeout(IN_FLIGHT_CLAIM_WAIT, settled.wait_for(|done| *done)).await;
}

#[derive(Default)]
enum HubCatalogSlot {
    #[default]
    Idle,
    Loading(Settled),
    Ready(PrewarmedHubCatalog),
    Taken,
}

#[derive(Default)]
enum PrewarmSlot {
    #[default]
    Idle,
    Opening {
        path: String,
        settled: Settled,
    },
    Ready(PrewarmedSession),
    Closed,
}

/// The recovery journal of the project the launch restores, read at `t = 0`
/// so the restored tabs do not wait for an IPC round-trip in a busy WebView.
struct PrewarmedRecovery {
    project_key: String,
    /// `recovery::read_record` output: presence, revision and frame.
    record: Vec<u8>,
}

#[derive(Default)]
pub struct BootstrapState {
    slot: Mutex<PrewarmSlot>,
    catalog: Mutex<HubCatalogSlot>,
    recovery: Mutex<Option<oneshot::Receiver<PrewarmedRecovery>>>,
    page_loads: AtomicU32,
}

enum ClaimAttempt {
    Matched(PrewarmedSession),
    Wait(watch::Receiver<bool>),
    None { stale: Option<PrewarmedSession> },
}

impl BootstrapState {
    fn begin_open(&self, path: String) -> bool {
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(*guard, PrewarmSlot::Idle) {
            return false;
        }
        *guard = PrewarmSlot::Opening {
            path,
            settled: settled(),
        };
        true
    }

    fn finish_open(&self, session: Option<PrewarmedSession>) -> Option<PrewarmedSession> {
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        match std::mem::replace(&mut *guard, PrewarmSlot::Closed) {
            PrewarmSlot::Opening { settled, .. } => {
                if let Some(session) = session {
                    *guard = PrewarmSlot::Ready(session);
                }
                drop(guard);
                settled.send_replace(true);
                None
            }
            // Already closed/claimed by a mismatched request before OpenSession finished.
            other => {
                *guard = other;
                session
            }
        }
    }

    fn try_claim(&self, path: &str) -> ClaimAttempt {
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        match std::mem::replace(&mut *guard, PrewarmSlot::Closed) {
            PrewarmSlot::Ready(session) if session.path == path => ClaimAttempt::Matched(session),
            PrewarmSlot::Ready(other) => ClaimAttempt::None { stale: Some(other) },
            PrewarmSlot::Opening {
                path: opening_path,
                settled,
            } if opening_path == path => {
                let waiter = settled.subscribe();
                *guard = PrewarmSlot::Opening {
                    path: opening_path,
                    settled,
                };
                ClaimAttempt::Wait(waiter)
            }
            // Mismatched in-flight open or already idle/closed: leave Closed so a
            // late-finishing prewarm immediately disposes itself.
            PrewarmSlot::Opening { settled, .. } => {
                settled.send_replace(true);
                ClaimAttempt::None { stale: None }
            }
            PrewarmSlot::Idle | PrewarmSlot::Closed => ClaimAttempt::None { stale: None },
        }
    }

    fn expire_unclaimed(&self, session_id: &str) -> Option<PrewarmedSession> {
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(&*guard, PrewarmSlot::Ready(session) if session.session_id == session_id) {
            if let PrewarmSlot::Ready(session) = std::mem::replace(&mut *guard, PrewarmSlot::Closed)
            {
                return Some(session);
            }
        }
        None
    }

    /// Nobody will claim the session any more. Returns it if it is open already; one that
    /// still opens goes back to [`spawn_prewarm`], which closes it.
    fn abandon_open(&self) -> Option<PrewarmedSession> {
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        match std::mem::replace(&mut *guard, PrewarmSlot::Closed) {
            PrewarmSlot::Ready(session) => Some(session),
            PrewarmSlot::Opening { settled, .. } => {
                settled.send_replace(true);
                None
            }
            PrewarmSlot::Idle | PrewarmSlot::Closed => None,
        }
    }

    fn begin_catalog(&self) -> bool {
        let mut guard = self.catalog.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(*guard, HubCatalogSlot::Idle) {
            return false;
        }
        *guard = HubCatalogSlot::Loading(settled());
        true
    }

    /// Store the prewarmed catalog unless it was claimed, abandoned or invalidated
    /// while loading. Returns whether it was stored.
    fn finish_catalog(&self, catalog: Option<PrewarmedHubCatalog>) -> bool {
        let mut guard = self.catalog.lock().unwrap_or_else(|e| e.into_inner());
        let HubCatalogSlot::Loading(settled) =
            std::mem::replace(&mut *guard, HubCatalogSlot::Taken)
        else {
            return false;
        };
        let stored = catalog.is_some();
        if let Some(catalog) = catalog {
            *guard = HubCatalogSlot::Ready(catalog);
        }
        drop(guard);
        settled.send_replace(true);
        stored
    }

    /// Take the catalog once. While it is loading, `wait` returns a waiter;
    /// without `wait` the load is abandoned so a late result is dropped.
    fn take_catalog(
        &self,
        wait: bool,
    ) -> Result<Option<PrewarmedHubCatalog>, watch::Receiver<bool>> {
        let mut guard = self.catalog.lock().unwrap_or_else(|e| e.into_inner());
        match std::mem::replace(&mut *guard, HubCatalogSlot::Taken) {
            HubCatalogSlot::Ready(catalog) => Ok(Some(catalog)),
            HubCatalogSlot::Loading(settled) if wait => {
                let waiter = settled.subscribe();
                *guard = HubCatalogSlot::Loading(settled);
                Err(waiter)
            }
            HubCatalogSlot::Loading(settled) => {
                drop(guard);
                settled.send_replace(true);
                Ok(None)
            }
            HubCatalogSlot::Idle | HubCatalogSlot::Taken => Ok(None),
        }
    }

    /// Drop the snapshot once it may be stale: hub data changed, the window
    /// closed, or the page reloaded. Only the first boot may claim it.
    pub fn invalidate_catalog(&self) {
        let _ = self.take_catalog(false);
    }

    // Register the receiver before starting any I/O. Dropping it invalidates
    // both a completed read and one still running during a reload or write.
    fn begin_recovery(&self) -> oneshot::Sender<PrewarmedRecovery> {
        let (sender, receiver) = oneshot::channel();
        *self.recovery.lock().unwrap_or_else(|e| e.into_inner()) = Some(receiver);
        sender
    }

    fn take_recovery(&self) -> Option<oneshot::Receiver<PrewarmedRecovery>> {
        self.recovery
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    /// Drop the launch journal once the frontend writes or reloads.
    pub fn invalidate_recovery(&self) {
        let _ = self.take_recovery();
    }

    /// Whether the page that loads now replaces another one.
    fn had_page(&self) -> bool {
        self.page_loads.load(Ordering::Relaxed) > 0
    }

    /// Called on every main-window page load start; reloads invalidate the catalog.
    pub fn page_load_started(&self) {
        if self.page_loads.fetch_add(1, Ordering::Relaxed) > 0 {
            self.invalidate_catalog();
            self.invalidate_recovery();
        }
    }
}

/// Build the catalog only when all three reads succeeded, so a partial failure
/// falls back to the frontend's normal requests and error handling.
fn assemble_catalog(
    recent: Result<Response, HostError>,
    libraries: Result<Response, HostError>,
    favorites: Result<Response, HostError>,
) -> Option<PrewarmedHubCatalog> {
    let Ok(Response::Hub(HubResponse::Recent { projects: recent })) = recent else {
        return None;
    };
    let Ok(Response::Hub(HubResponse::Libraries { libraries })) = libraries else {
        return None;
    };
    let Ok(Response::Hub(HubResponse::Favorites { paths: favorites })) = favorites else {
        return None;
    };
    let restorable = recent
        .iter()
        .filter(|project| Path::new(&project.path).join("config.json").is_file())
        .map(|project| project.path.clone())
        .collect();
    Some(PrewarmedHubCatalog {
        recent,
        libraries,
        favorites,
        restorable,
    })
}

async fn dispose_lsp_session(service: &DesktopService, session_id: String) {
    let _ = service
        .handle(Request::Language(LanguageRequest::DisposeSession(
            SessionIdRequest { session_id },
        )))
        .await;
}

/// A page starts to load in the main window. After a reload or a crash, the page before
/// it can't end its sessions any more. Call this before `page_load_started`.
pub fn end_replaced_page<R: tauri::Runtime>(app: &AppHandle<R>) {
    if app.state::<BootstrapState>().had_page() {
        end_page_sessions(app);
    }
}

/// The page is gone: end the sessions it left open. Only pages open sessions, besides
/// the one opened ahead for the first page.
pub fn end_page_sessions<R: tauri::Runtime>(app: &AppHandle<R>) {
    app.state::<crate::CloseGuard>().reset();
    app.state::<crate::file_open::FileOpenState>().end_page();
    tauri::async_runtime::spawn(app.state::<crate::AppState>().terminals.close_all());
    // It is among the open sessions below if it is ready.
    let _ = app.state::<BootstrapState>().abandon_open();
    let Some(service) = app.try_state::<DesktopService>() else {
        return;
    };
    // Look now and not in the task: the next page may open its own by then.
    let sessions = service.open_sessions();
    if sessions.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        app.state::<DesktopService>().close_sessions(sessions).await;
    });
}

/// Spawn background pre-warming of the hub catalog (always) and the most recent
/// valid native project's LSP session (when `warm_lsp` is true) at `t = 0`.
pub fn spawn_prewarm(app: AppHandle, warm_lsp: bool) {
    let recovery = app.state::<BootstrapState>().begin_recovery();
    app.state::<BootstrapState>().begin_catalog();
    tauri::async_runtime::spawn(async move {
        let service = app.state::<DesktopService>();
        let bootstrap = app.state::<BootstrapState>();

        let (recent, libraries, favorites) = tokio::join!(
            service.handle(Request::Hub(HubRequest::ListRecent)),
            service.handle(Request::Hub(HubRequest::ListLibraries)),
            service.handle(Request::Hub(HubRequest::ListFavorites)),
        );
        let catalog = assemble_catalog(recent, libraries, favorites);
        // The project a launch restores: the most recent one with a config.
        // Pick it before the list moves into the catalog.
        let restored = catalog.as_ref().and_then(|catalog| {
            catalog
                .recent
                .iter()
                .filter(|project| catalog.restorable.contains(&project.path))
                .max_by_key(|project| project.last_opened_at)
                .map(|project| project.path.clone())
        });
        if let Some(path) = &restored {
            let project_key = format!("native:{path}");
            tauri::async_runtime::spawn_blocking(move || {
                if recovery.is_closed() {
                    return;
                }
                match crate::recovery::recovery_dir()
                    .and_then(|dir| crate::recovery::read_record(&dir, &project_key))
                {
                    Ok(record) => {
                        let _ = recovery.send(PrewarmedRecovery {
                            project_key,
                            record,
                        });
                    }
                    Err(error) => log::debug!("[salp-startup] prewarm recovery skipped: {error}"),
                }
            });
        } else {
            drop(recovery);
        }
        // Before the catalog is there: a page that has it asks for this session next.
        let latest = restored
            .filter(|_| warm_lsp)
            .filter(|path| bootstrap.begin_open(path.clone()));
        if bootstrap.finish_catalog(catalog) {
            let app_for_ttl = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(UNCLAIMED_PREWARM_TTL).await;
                app_for_ttl.state::<BootstrapState>().invalidate_catalog();
                app_for_ttl.state::<BootstrapState>().invalidate_recovery();
            });
        }

        let Some(latest) = latest else {
            return;
        };
        // Pass `root_uri: None` so DesktopHost canonicalizes and percent-encodes
        // the URI identically to interactive opens.
        let opened = match service
            .handle(Request::Language(LanguageRequest::OpenSession(
                LspOpenRequest {
                    path: latest.clone(),
                    root_uri: None,
                },
            )))
            .await
        {
            Ok(Response::Language(LanguageResponse::SessionOpened(opened))) => {
                Some(PrewarmedSession {
                    path: latest,
                    session_id: opened.session_id,
                    root_uri: opened.root_uri,
                })
            }
            Err(error) => {
                log::debug!("[salp-startup] prewarm LSP skipped: {error}");
                None
            }
            _ => None,
        };
        let session_id_for_ttl = opened.as_ref().map(|session| session.session_id.clone());
        if let Some(leftover) = bootstrap.finish_open(opened) {
            dispose_lsp_session(&service, leftover.session_id).await;
            return;
        }
        if let Some(session_id) = session_id_for_ttl {
            let app_for_ttl = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(UNCLAIMED_PREWARM_TTL).await;
                if let Some(expired) = app_for_ttl
                    .state::<BootstrapState>()
                    .expire_unclaimed(&session_id)
                {
                    dispose_lsp_session(&app_for_ttl.state::<DesktopService>(), expired.session_id)
                        .await;
                }
            });
        }
    });
}

/// Claim a pre-warmed LSP session if it matches `path`, waiting briefly if its
/// open is still in flight and disposing any mismatched pre-warmed session.
#[tauri::command]
pub async fn take_prewarmed_lsp_session(
    path: String,
    bootstrap: State<'_, BootstrapState>,
    service: State<'_, DesktopService>,
) -> Result<Option<PrewarmedSession>, AppError> {
    let mut attempt = bootstrap.try_claim(&path);
    if let ClaimAttempt::Wait(waiter) = attempt {
        wait_settled(waiter).await;
        attempt = bootstrap.try_claim(&path);
    }
    match attempt {
        ClaimAttempt::Matched(session) => Ok(Some(session)),
        ClaimAttempt::None { stale } => {
            if let Some(stale) = stale {
                dispose_lsp_session(&service, stale.session_id).await;
            }
            Ok(None)
        }
        // It takes too long, so the page opens its own.
        ClaimAttempt::Wait(_) => {
            if let Some(late) = bootstrap.abandon_open() {
                dispose_lsp_session(&service, late.session_id).await;
            }
            Ok(None)
        }
    }
}

/// The saved ID belongs to the WebView. Resolve it only against folders
/// checked by the shell. The path also identifies the lazy build session and
/// prewarmed LSP slot; the latter stays expirable until its owner attaches.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupSnapshot {
    catalog: PrewarmedHubCatalog,
    selected: Option<StartupProject>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupProject {
    id: String,
    path: String,
    recovery: Option<salp_protocol::Blob>,
}

impl BootstrapState {
    async fn snapshot(&self, saved_id: Option<&str>) -> Option<StartupSnapshot> {
        let catalog = match self.take_catalog(true) {
            Ok(catalog) => catalog,
            Err(waiter) => {
                wait_settled(waiter).await;
                self.take_catalog(false).ok().flatten()
            }
        }?;
        // Never block project activation on journal I/O. If the read is late
        // or belongs to a different project, normal recovery reads it on demand.
        let recovery = self.take_recovery().and_then(|mut rx| rx.try_recv().ok());
        let selected = catalog
            .recent
            .iter()
            .find(|p| Some(p.id.as_str()) == saved_id && catalog.restorable.contains(&p.path))
            .map(|project| StartupProject {
                id: project.id.clone(),
                path: project.path.clone(),
                recovery: recovery
                    .filter(|journal| journal.project_key == format!("native:{}", project.path))
                    .map(|journal| journal.record.into()),
            });
        Some(StartupSnapshot { catalog, selected })
    }
}

#[tauri::command]
pub async fn take_startup_snapshot(
    saved_id: Option<String>,
    bootstrap: State<'_, BootstrapState>,
) -> Result<tauri::ipc::Response, AppError> {
    log_probe_milestone("startup_snapshot_asked", None);
    let snapshot = bootstrap.snapshot(saved_id.as_deref()).await;
    log_probe_milestone("startup_snapshot_answered", None);
    let frame = salp_protocol::frame::encode(&snapshot).map_err(AppError::from_display)?;
    Ok(tauri::ipc::Response::new(frame))
}

/// Whether a hub request changes what the prewarmed catalog holds.
pub fn changes_hub_catalog(request: &Request) -> bool {
    matches!(
        request,
        Request::Hub(
            HubRequest::SaveRecent(_)
                | HubRequest::RemoveRecent(_)
                | HubRequest::SaveLibrary(_)
                | HubRequest::RemoveLibrary(_)
                | HubRequest::SetFavorite(_)
        )
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog(favorite: &str) -> PrewarmedHubCatalog {
        PrewarmedHubCatalog {
            recent: Vec::new(),
            libraries: Vec::new(),
            favorites: vec![favorite.to_owned()],
            restorable: Vec::new(),
        }
    }

    fn loading_waiter(state: &BootstrapState) -> watch::Receiver<bool> {
        state.take_catalog(true).expect_err("catalog is loading")
    }

    #[tokio::test]
    async fn snapshot_only_pairs_a_verified_selection_with_its_own_journal() {
        for (saved, verified, key, selected, matched) in [
            ("saved", true, "native:/demo", true, true),
            ("saved", true, "native:/other", true, false),
            ("other", true, "native:/demo", false, false),
            ("saved", false, "native:/demo", false, false),
        ] {
            let state = BootstrapState::default();
            let mut catalog = catalog("/demo");
            catalog.recent.push(RecentProject {
                id: "saved".into(),
                name: "demo".into(),
                path: "/demo".into(),
                last_opened_at: 1,
                created_at: 1,
            });
            if verified {
                catalog.restorable.push("/demo".into());
            }
            state.begin_catalog();
            state.finish_catalog(Some(catalog));
            assert!(state
                .begin_recovery()
                .send(PrewarmedRecovery {
                    project_key: key.into(),
                    record: vec![0],
                })
                .is_ok());
            let snapshot = state.snapshot(Some(saved)).await.unwrap();
            assert_eq!(snapshot.selected.is_some(), selected);
            assert_eq!(
                snapshot
                    .selected
                    .and_then(|project| project.recovery)
                    .is_some(),
                matched
            );
            assert!(state.snapshot(Some(saved)).await.is_none());
        }
    }

    #[tokio::test]
    async fn unfinished_recovery_does_not_hold_up_the_catalog() {
        let state = BootstrapState::default();
        state.begin_catalog();
        state.finish_catalog(Some(catalog("/demo")));
        let pending = state.begin_recovery();
        assert!(state.snapshot(None).await.is_some());
        assert!(pending.is_closed());
    }

    #[test]
    fn an_abandoned_session_is_handed_back_once_and_never_claimed() {
        let session = || PrewarmedSession {
            path: "/tmp/project".to_owned(),
            session_id: "1".to_owned(),
            root_uri: "file:///tmp/project".to_owned(),
        };
        let unclaimable = |state: &BootstrapState| {
            matches!(
                state.try_claim("/tmp/project"),
                ClaimAttempt::None { stale: None }
            )
        };

        // Still opening: whoever opens it gets it back.
        let state = BootstrapState::default();
        assert!(state.begin_open("/tmp/project".to_owned()));
        assert!(state.abandon_open().is_none());
        assert!(state.finish_open(Some(session())).is_some());
        assert!(unclaimable(&state));

        // Open already: the caller gets it.
        let state = BootstrapState::default();
        assert!(state.begin_open("/tmp/project".to_owned()));
        assert!(state.finish_open(Some(session())).is_none());
        assert!(state.abandon_open().is_some());
        assert!(state.abandon_open().is_none());
        assert!(unclaimable(&state));

        // Not begun yet: it never is.
        let state = BootstrapState::default();
        assert!(state.abandon_open().is_none());
        assert!(!state.begin_open("/tmp/project".to_owned()));
    }

    fn page_app() -> tauri::App<tauri::test::MockRuntime> {
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().app.windows.clear();
        let app = tauri::test::mock_builder()
            .manage(BootstrapState::default())
            .manage(crate::CloseGuard::default())
            .manage(crate::AppState::default())
            .manage(crate::file_open::FileOpenState::default())
            .build(context)
            .unwrap();
        app.state::<BootstrapState>().page_load_started();
        app
    }

    #[test]
    fn replaced_page_cannot_leave_a_quit_prompt_pending() {
        let app = page_app();
        let guard = app.state::<crate::CloseGuard>();
        guard.set_ready(true);
        assert!(guard.begin_request(true));
        end_replaced_page(app.handle());
        assert!(!guard.should_guard());
        guard.set_ready(true);
        assert!(guard.begin_request(false));
        assert!(!guard.resolve(true));
        assert!(guard.should_guard());
    }

    #[tokio::test]
    async fn replaced_page_loses_open_and_starting_terminals() {
        let app = page_app();
        let state = app.state::<crate::AppState>();
        let terminals = &state.terminals;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let open = || terminals.open(tauri::ipc::Channel::new(|_| Ok(())), root);
        let first = open().await.unwrap();
        let mut opening = std::pin::pin!(open());
        assert!(futures_util::poll!(&mut opening).is_pending());
        end_replaced_page(app.handle());
        let next = open().await.unwrap();
        assert!(opening.await.is_err());
        assert!(terminals.write(&first.session_id, "").await.is_err());
        terminals.write(&next.session_id, "").await.unwrap();
        terminals.close_all().await;
    }

    #[test]
    fn replaced_page_releases_files_but_keeps_undelivered_launches() {
        use crate::file_open::{
            queue_launch_paths, read_native_opened_file, take_native_opened_files,
        };
        let app = page_app();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.json");
        let later = dir.path().join("later.json");
        std::fs::write(&path, b"{}").unwrap();
        std::fs::write(&later, b"{}").unwrap();
        assert!(queue_launch_paths(app.handle(), [path.clone()]));
        let old = take_native_opened_files(app.state()).unwrap().remove(0);
        assert!(queue_launch_paths(app.handle(), [later, path]));
        end_replaced_page(app.handle());
        assert!(read_native_opened_file(old.id, app.state()).is_err());
        let pending = take_native_opened_files(app.state()).unwrap();
        assert_eq!(pending.len(), 2);
        for file in pending {
            assert!(read_native_opened_file(file.id, app.state()).is_ok());
        }
    }

    #[test]
    fn only_later_pages_replace_one() {
        let state = BootstrapState::default();
        assert!(!state.had_page());
        state.page_load_started();
        assert!(state.had_page());
    }

    #[test]
    fn hub_catalog_slot_is_one_shot() {
        let state = BootstrapState::default();
        assert!(state.begin_catalog());
        assert!(!state.begin_catalog());
        let _ = loading_waiter(&state);

        assert!(state.finish_catalog(Some(catalog("/tmp/demo"))));
        let claimed = state
            .take_catalog(true)
            .expect("ready catalog")
            .expect("should return once");
        assert_eq!(claimed.favorites, vec!["/tmp/demo"]);
        assert!(state.take_catalog(true).expect("taken").is_none());
    }

    #[tokio::test]
    async fn a_waiter_that_subscribed_before_the_finish_still_wakes() {
        let state = BootstrapState::default();
        state.begin_catalog();
        let waiter = loading_waiter(&state);
        // The finish lands between taking the waiter and polling it.
        state.finish_catalog(Some(catalog("/tmp/demo")));
        tokio::time::timeout(Duration::from_millis(100), wait_settled(waiter))
            .await
            .expect("settled signal is not lost");
        assert!(state.take_catalog(false).unwrap().is_some());
    }

    #[tokio::test]
    async fn an_lsp_waiter_that_subscribed_before_the_finish_still_wakes() {
        let state = BootstrapState::default();
        assert!(state.begin_open("/tmp/project".to_owned()));
        let ClaimAttempt::Wait(waiter) = state.try_claim("/tmp/project") else {
            panic!("expected to wait for the in-flight open");
        };
        let session = PrewarmedSession {
            path: "/tmp/project".to_owned(),
            session_id: "1".to_owned(),
            root_uri: "file:///tmp/project".to_owned(),
        };
        assert!(state.finish_open(Some(session)).is_none());
        tokio::time::timeout(Duration::from_millis(100), wait_settled(waiter))
            .await
            .expect("settled signal is not lost");
        assert!(matches!(
            state.try_claim("/tmp/project"),
            ClaimAttempt::Matched(_)
        ));
    }

    #[test]
    fn an_abandoned_load_drops_its_late_result() {
        let state = BootstrapState::default();
        state.begin_catalog();
        let _ = loading_waiter(&state);
        // The claim timed out: it gives up and the slot stays taken.
        assert!(state.take_catalog(false).unwrap().is_none());
        assert!(!state.finish_catalog(Some(catalog("/tmp/late"))));
        assert!(state.take_catalog(true).unwrap().is_none());
    }

    #[test]
    fn reloads_and_hub_writes_invalidate_the_snapshot() {
        let state = BootstrapState::default();
        state.begin_catalog();
        state.finish_catalog(Some(catalog("/tmp/demo")));
        // The first page load is the boot that claims the catalog.
        state.page_load_started();
        assert!(state.take_catalog(false).unwrap().is_some());

        let state = BootstrapState::default();
        state.begin_catalog();
        state.finish_catalog(Some(catalog("/tmp/demo")));
        state.page_load_started();
        state.page_load_started();
        assert!(state.take_catalog(false).unwrap().is_none());

        let state = BootstrapState::default();
        state.begin_catalog();
        state.finish_catalog(Some(catalog("/tmp/demo")));
        state.invalidate_catalog();
        assert!(state.take_catalog(false).unwrap().is_none());

        assert!(changes_hub_catalog(&Request::Hub(HubRequest::SetFavorite(
            salp_protocol::ProjectFavoriteRequest {
                path: "/tmp/demo".to_owned(),
                favorite: true,
            }
        ))));
        assert!(!changes_hub_catalog(&Request::Hub(HubRequest::ListRecent)));
    }

    #[test]
    fn the_launch_journal_is_claimed_once_and_dropped_by_writes_and_reloads() {
        let journal = || PrewarmedRecovery {
            project_key: "native:/tmp/demo".to_owned(),
            record: vec![1, 2, 3],
        };
        let state = BootstrapState::default();
        assert!(state.begin_recovery().send(journal()).is_ok());
        assert_eq!(
            state.take_recovery().unwrap().try_recv().unwrap().record,
            vec![1, 2, 3]
        );
        assert!(state.take_recovery().is_none());

        let pending = state.begin_recovery();
        state.invalidate_recovery();
        assert!(pending.send(journal()).is_err());
        let pending = state.begin_recovery();
        state.page_load_started();
        assert!(!pending.is_closed());
        state.page_load_started();
        assert!(pending.send(journal()).is_err());
        assert!(state.take_recovery().is_none());
    }

    #[test]
    fn a_partial_read_failure_skips_the_prewarmed_catalog() {
        let recent = || {
            Ok(Response::Hub(HubResponse::Recent {
                projects: Vec::new(),
            }))
        };
        let libraries = || {
            Ok(Response::Hub(HubResponse::Libraries {
                libraries: Vec::new(),
            }))
        };
        let favorites = || {
            Ok(Response::Hub(HubResponse::Favorites {
                paths: vec!["/tmp/demo".to_owned()],
            }))
        };
        let failed = || Err(HostError::new(salp_protocol::ErrorCode::Internal, "disk"));
        assert!(assemble_catalog(recent(), libraries(), favorites()).is_some());

        let project = tempfile::tempdir().unwrap();
        std::fs::write(project.path().join("config.json"), b"{}").unwrap();
        let entry = |path: &Path| RecentProject {
            id: path.display().to_string(),
            name: "demo".to_owned(),
            path: path.display().to_string(),
            last_opened_at: 1,
            created_at: 1,
        };
        let gone = project.path().join("gone");
        let catalog = assemble_catalog(
            Ok(Response::Hub(HubResponse::Recent {
                projects: vec![entry(project.path()), entry(&gone)],
            })),
            libraries(),
            favorites(),
        )
        .unwrap();
        assert_eq!(
            catalog.restorable,
            vec![project.path().display().to_string()]
        );
        assert!(assemble_catalog(failed(), libraries(), favorites()).is_none());
        assert!(assemble_catalog(recent(), failed(), favorites()).is_none());
        assert!(assemble_catalog(recent(), libraries(), failed()).is_none());
        assert!(
            assemble_catalog(recent(), libraries(), Ok(Response::Hub(HubResponse::Empty)))
                .is_none()
        );
    }
}

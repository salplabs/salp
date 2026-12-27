//! Retained project search. File contents survive queries; metadata and directory
//! membership are rechecked, and overlays are authoritative only for one request.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::Poll;

use salp_fs::{FsError, ProjectFs};
use salp_protocol::{HostError, SearchRequest, SearchResponse, SearchSessionRequest};
use salp_workspace::{
    discover_search_files_with_ignore, SearchMatcher, SourceContent, WorkspaceSources,
};

use crate::{
    host::{Host, ProjectAdmit},
    runtime::Actor,
    session_registry::{RegistryError, SessionRegistry},
    Service,
};

const MAX_SEARCH_SESSIONS: usize = 32;
/// Files read at once; a newer query waits for one batch at most.
const SEARCH_READ_BATCH: usize = 512;

pub(crate) struct SearchSessions {
    sessions: SessionRegistry<String, SearchSession>,
    sources: Arc<crate::workspace_sources::WorkspaceRoots>,
}

struct SearchSession {
    actor: Actor<SearchState>,
    /// Monotonic supersede gate: bump retires in-flight opted-in queries.
    generation: Arc<AtomicU64>,
    latest_client_generation: Mutex<Option<u64>>,
}

impl SearchSession {
    fn new(actor: Actor<SearchState>) -> Self {
        Self {
            actor,
            generation: Arc::new(AtomicU64::new(0)),
            latest_client_generation: Mutex::new(None),
        }
    }

    /// Bump the session generation gate and return a token for the new query.
    fn begin_supersede(&self) -> SearchCancellation {
        let expected = self
            .generation
            .fetch_add(1, Ordering::Relaxed)
            .wrapping_add(1);
        SearchCancellation {
            generation: Arc::clone(&self.generation),
            expected,
        }
    }

    /// Retire every in-flight query when the session closes.
    fn bump_generation(&self) {
        self.generation.fetch_add(1, Ordering::Relaxed);
    }
}

/// Opted-in queries invalidate earlier interactive work without waiting for actor I/O.
/// Mirrors the TS `createGenerationGate` pattern: hold `expected`, cancel when the
/// shared counter advances.
#[derive(Default)]
struct SearchCancellation {
    generation: Arc<AtomicU64>,
    expected: u64,
}

impl SearchCancellation {
    fn is_cancelled(&self) -> bool {
        self.generation.load(Ordering::Relaxed) != self.expected
    }

    // After supersession do not poll a pending operation into its next
    // filesystem stage, such as another ancestor lookup or a content read.
    async fn run<T>(&self, operation: impl Future<Output = T>) -> Result<T, HostError> {
        futures_util::pin_mut!(operation);
        std::future::poll_fn(|cx| match self.check() {
            Ok(()) => operation.as_mut().poll(cx).map(Ok),
            Err(error) => Poll::Ready(Err(error)),
        })
        .await
    }

    fn check(&self) -> Result<(), HostError> {
        if self.is_cancelled() {
            return Err(HostError::new(
                salp_protocol::ErrorCode::Cancelled,
                "search was superseded by a newer query",
            ));
        }
        Ok(())
    }
}

impl Default for SearchSessions {
    fn default() -> Self {
        Self {
            sessions: SessionRegistry::new(MAX_SEARCH_SESSIONS),
            sources: Arc::default(),
        }
    }
}

impl SearchSessions {
    pub(crate) fn with_sources(sources: Arc<crate::workspace_sources::WorkspaceRoots>) -> Self {
        Self {
            sources,
            ..Self::default()
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn open_ids(&self) -> Vec<String> {
        self.sessions.ids()
    }
}

struct SearchState {
    fs: Arc<dyn ProjectFs>,
    sources: Arc<WorkspaceSources>,
    revision: Option<u64>,
}

fn search_error(error: salp_workspace::SearchError) -> HostError {
    HostError::from(error)
}

impl SearchState {
    async fn find(
        &mut self,
        req: SearchSessionRequest,
        cancellation: &SearchCancellation,
    ) -> Result<Vec<salp_protocol::SearchMatch>, HostError> {
        cancellation.check()?;
        let revision = req.live_revision.unwrap_or(0);
        salp_workspace::assert_search_revision(&req.query, revision).map_err(search_error)?;
        let matcher = SearchMatcher::new(&req.query).map_err(search_error)?;
        // Explicit workspace mutations invalidate even filesystems whose timestamps
        // cannot distinguish same-length edits. Unknown timestamps are never reused.
        if self.revision.is_some_and(|previous| previous != revision) {
            self.sources.invalidate(camino::Utf8Path::new(""));
        }
        self.revision = Some(revision);
        let exclusions = cancellation
            .run(self.sources.current_exclusions(self.fs.as_ref()))
            .await?;
        let discovered = cancellation
            .run(discover_search_files_with_ignore(
                self.fs.as_ref(),
                exclusions.ignore(),
            ))
            .await?
            .map_err(crate::error::fs)?;
        let ignores_case = self.fs.native_root().is_none()
            && cancellation
                .run(self.fs.case_insensitive())
                .await?
                .unwrap_or(false);
        let insensitive = ignores_case.then_some(self.fs.as_ref());
        let paths = discovered
            .into_iter()
            .filter(|file| !exclusions.contains_search_file(file, insensitive))
            .map(|file| {
                // Use the editor's slash spelling for saved keys as well.
                #[cfg(windows)]
                if file.path.as_str().contains('\\') {
                    return salp_fs::normalize_slashes(file.path.as_str()).into();
                }
                file.path
            })
            .collect::<Vec<_>>();
        cancellation.check()?;
        let present: BTreeSet<_> = paths.iter().cloned().collect();
        self.sources.retain_saved(|path| {
            !salp_workspace::is_search_source_path(path) || present.contains(path)
        });
        let mut overlays = BTreeMap::new();
        for document in req.overlays {
            cancellation.check()?;
            let path = crate::paths::normalize_relative(&document.path)?;
            if !matcher.includes_path(&path) {
                continue;
            }
            // Unsaved new files need not appear in the walk, but must pass
            // the same exclusions as their saved counterparts.
            if present.contains(&path)
                || (salp_workspace::is_search_source_path(&path)
                    && !cancellation
                        .run(exclusions.contains_overlay(self.fs.as_ref(), &path))
                        .await?)
            {
                overlays.insert(salp_fs::normalize_slashes(path.as_str()), document.source);
            }
        }
        let selected = paths
            .into_iter()
            .filter(|path| {
                !salp_workspace::is_binary_path(path)
                    && matcher.includes_path(path)
                    && !overlays.contains_key(path.as_str())
            })
            .collect::<Vec<_>>();
        let mut captured = BTreeMap::new();
        for paths in selected.chunks(SEARCH_READ_BATCH) {
            let sources = cancellation
                .run(self.sources.read_shared_found(self.fs.as_ref(), paths))
                .await?
                .map_err(crate::error::fs)?;
            for (path, source) in paths.iter().zip(sources) {
                match source {
                    Ok((SourceContent::Text(source), _)) => {
                        captured.insert(path.as_str(), source);
                    }
                    Ok(_) | Err(FsError::InvalidUtf8 { .. } | FsError::NotFound { .. }) => {}
                    Err(error) => return Err(crate::error::fs(error)),
                }
            }
        }
        cancellation.check()?;
        let mut sources = captured
            .iter()
            .map(|(path, source)| (*path, source.as_ref()))
            .collect::<BTreeMap<_, _>>();
        sources.extend(
            overlays
                .iter()
                .map(|(path, source)| (path.as_str(), source.as_str())),
        );
        matcher.find_cancellable(sources, || cancellation.check())
    }
}

pub(crate) async fn handle<H: Host>(
    service: &Service<H>,
    request: SearchRequest,
) -> Result<SearchResponse, HostError> {
    let host = &service.host;
    match request {
        SearchRequest::OpenSession { root_path } => {
            let session_id = uuid::Uuid::new_v4().to_string();
            let reservation = service
                .state
                .searches
                .sessions
                .reserve(session_id.clone())
                .map_err(|error| match error {
                    RegistryError::Capacity => {
                        crate::error::invalid("too many search sessions; close a project first")
                    }
                    error => error.into(),
                })?;
            let (fs, source_identity) = host
                .admit_project(&root_path)
                .map(|a| (a.source_fs, a.source_id))?;
            let sources = service.state.searches.sources.get(&source_identity)?;
            let (actor, ()) = Actor::spawn(host, "project-search", move || {
                Box::pin(async move {
                    Ok((
                        SearchState {
                            fs,
                            sources,
                            revision: None,
                        },
                        (),
                    ))
                })
            })
            .await?;
            reservation.publish(SearchSession::new(actor))?;
            Ok(SearchResponse::SessionOpened { session_id })
        }
        SearchRequest::SearchSession(req) => {
            let lease = service
                .state
                .searches
                .sessions
                .lease(&req.session_id)?
                .ok_or_else(|| crate::error::closed("search session is closed"))?;
            // Ordering and cancellation allocation share one lock, so delayed
            // older RPCs cannot cancel newer client intents.
            let cancellation = if req.supersede.unwrap_or(false) {
                let mut latest = lease
                    .latest_client_generation
                    .lock()
                    .map_err(crate::error::internal)?;
                if let Some(incoming) = req.supersede_generation {
                    if latest.is_some_and(|latest| incoming <= latest) {
                        return Err(HostError::new(
                            salp_protocol::ErrorCode::Cancelled,
                            "search was superseded by a newer query",
                        ));
                    }
                    *latest = Some(incoming);
                }
                lease.begin_supersede()
            } else {
                SearchCancellation::default()
            };
            let actor = lease.actor.clone();
            let matches = actor
                .call(move |state| {
                    Box::pin(async move {
                        let _operation = lease;
                        state.find(req, &cancellation).await
                    })
                })
                .await??;
            Ok(SearchResponse::Matches {
                matches: salp_protocol::SearchMatchColumns::from_matches(matches),
            })
        }
        SearchRequest::CloseSession(req) => {
            if let Some(close) = service
                .state
                .searches
                .sessions
                .begin_close(&req.session_id)?
            {
                if close.is_leader() {
                    if let Some(session) = close.value() {
                        session.bump_generation();
                    }
                    crate::runtime::owned(async move {
                        close.drained().await;
                        let result = match close.value() {
                            Some(session) => session.actor.call(|_| Box::pin(async {})).await,
                            None => Ok(()),
                        };
                        close.finish(result).await
                    })
                    .await??;
                } else {
                    close.wait().await?;
                }
            }
            Ok(SearchResponse::Empty)
        }
        SearchRequest::Search(req) => {
            let (fs, source_identity) = host
                .admit_project(&req.root_path)
                .map(|a| (a.source_fs, a.source_id))?;
            let sources = service.state.searches.sources.get(&source_identity)?;
            let (actor, ()) = Actor::spawn(host, "one-shot-search", move || {
                Box::pin(async move {
                    Ok((
                        SearchState {
                            fs,
                            sources,
                            revision: None,
                        },
                        (),
                    ))
                })
            })
            .await?;
            let req = SearchSessionRequest {
                session_id: String::new(),
                supersede: None,
                supersede_generation: None,
                overlays: req.overlays,
                query: req.query,
                live_revision: req.live_revision,
            };
            // One-shot callers still get pre-read path filters and bounded reads.
            let matches = actor
                .call(move |state| {
                    Box::pin(async move { state.find(req, &SearchCancellation::default()).await })
                })
                .await??;
            Ok(SearchResponse::Matches {
                matches: salp_protocol::SearchMatchColumns::from_matches(matches),
            })
        }
        SearchRequest::PlanReplace(req) => {
            let replacements = host
                .spawn_blocking(move || {
                    salp_workspace::plan_source_replacements(
                        &req.documents,
                        &req.query,
                        &req.replacement,
                        req.live_revision.unwrap_or(0),
                    )
                    .map_err(search_error)
                })
                .await?;
            Ok(SearchResponse::Replacements { replacements })
        }
    }
}

#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;

#[cfg(all(test, not(target_arch = "wasm32")))]
mod registry_lifetime_tests {
    use super::*;
    use futures_util::FutureExt;

    #[tokio::test]
    async fn concurrent_closes_preserve_the_same_stopped_search_worker_error() {
        let service = Service::new(crate::test_support::MemHost::new(&[]));
        service
            .state
            .searches
            .sessions
            .reserve("stopped".into())
            .unwrap()
            .publish(SearchSession::new(Actor::stopped_for_test()))
            .unwrap();
        let operation = service
            .state
            .searches
            .sessions
            .lease("stopped")
            .unwrap()
            .unwrap();
        let close_request = || {
            SearchRequest::CloseSession(salp_protocol::SessionIdRequest {
                session_id: "stopped".into(),
            })
        };
        let mut leader = Box::pin(handle(&service, close_request()));
        assert!(leader.as_mut().now_or_never().is_none());
        let mut follower = Box::pin(handle(&service, close_request()));
        assert!(follower.as_mut().now_or_never().is_none());
        drop(operation);
        let first = leader.await.unwrap_err();
        let second = follower.await.unwrap_err();
        assert_eq!(first.code, salp_protocol::ErrorCode::Closed);
        assert_eq!(
            serde_json::to_value(first).unwrap(),
            serde_json::to_value(second).unwrap()
        );
    }
}

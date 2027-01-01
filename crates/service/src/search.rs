//! Retained project search. File contents survive queries. While a watcher reports
//! every change, a query reads only what changed; otherwise it rechecks metadata and
//! directory membership. Overlays are authoritative only for one request.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::Poll;

use camino::Utf8Path;
use salp_fs::{FsError, ProjectFs};
use salp_protocol::{HostError, SearchRequest, SearchResponse, SearchSessionRequest};
use salp_revision::Revision;
use salp_workspace::{
    discover_search_files_with_ignore, Found, SearchMatcher, Searched, SourceContent,
    SourceExclusions, Trust, Unverified, WorkspaceSources,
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
/// How often to read files that keep changing before walking the project.
const MAX_REFRESHES: usize = 4;

pub(crate) struct SearchSessions {
    sessions: SessionRegistry<String, SearchSession>,
    sources: Arc<crate::workspace_sources::WorkspaceRoots>,
}

struct SearchSession {
    actor: Actor<SearchState>,
    signal: Arc<SearchSignal>,
    latest_client_generation: Mutex<Option<u64>>,
}

impl SearchSession {
    fn new(actor: Actor<SearchState>) -> Self {
        Self {
            actor,
            signal: Arc::default(),
            latest_client_generation: Mutex::new(None),
        }
    }
}

/// One actor runs one query at a time, so only one pending read needs waking.
#[derive(Default)]
struct SearchSignal {
    generation: AtomicU64,
    closed: AtomicBool,
    pending: futures_util::task::AtomicWaker,
}

#[derive(Default)]
struct SearchCancellation {
    signal: Arc<SearchSignal>,
    /// Only interactive queries supersede one another.
    expected: Option<u64>,
}

impl SearchCancellation {
    // After supersession do not poll a pending operation into its next
    // filesystem stage, such as another ancestor lookup or a content read.
    async fn run<T>(&self, operation: impl Future<Output = T>) -> Result<T, HostError> {
        futures_util::pin_mut!(operation);
        std::future::poll_fn(|cx| {
            self.check()?;
            if let Poll::Ready(value) = operation.as_mut().poll(cx) {
                return Poll::Ready(Ok(value));
            }
            self.signal.pending.register(cx.waker());
            self.check()?;
            Poll::Pending
        })
        .await
    }

    fn check(&self) -> Result<(), HostError> {
        if self.signal.closed.load(Ordering::Acquire) {
            return Err(HostError::new(
                salp_protocol::ErrorCode::Cancelled,
                "search session was closed",
            ));
        }
        if self
            .expected
            .is_some_and(|expected| self.signal.generation.load(Ordering::Relaxed) != expected)
        {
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

    #[cfg(all(test, not(target_arch = "wasm32")))]
    pub(crate) fn sources_of(&self, root: &str) -> Arc<WorkspaceSources> {
        self.sources.get(root).unwrap()
    }

    #[cfg(all(test, not(target_arch = "wasm32")))]
    pub(crate) fn owners(&self) -> usize {
        self.sources.len()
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
        let changed = self.revision.is_some_and(|previous| previous != revision);
        self.revision = Some(revision);
        let mut overlays = BTreeMap::new();
        for document in req.overlays {
            cancellation.check()?;
            let path = crate::paths::normalize_relative(&document.path)?;
            if matcher.includes_path(&path) && salp_workspace::is_search_source_path(&path) {
                overlays.insert(path.into_string(), document.source);
            }
        }
        let needs_text =
            |path: &Utf8Path| matcher.includes_path(path) && !overlays.contains_key(path.as_str());
        if let Some((exclusions, files)) = self.refresh_watched(needs_text, cancellation).await? {
            let known = |path: &Utf8Path| self.sources.is_searched(path);
            self.filter_overlays(&mut overlays, &exclusions, known, cancellation)
                .await?;
            return find_in(&matcher, files.texts(), &overlays, cancellation);
        }
        // Explicit workspace mutations invalidate even filesystems whose timestamps
        // cannot distinguish same-length edits. Unknown timestamps are never reused.
        if changed {
            self.sources.invalidate(Utf8Path::new(""));
        }
        let start = self.sources.walk_start();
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
        // Changes behind a link have the name of its target, if any.
        let has_links = (discovered.links.iter()).any(|link| !exclusions.contains_path(link));
        let paths = discovered
            .files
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
        let known = |path: &Utf8Path| present.contains(path);
        let (selected, unread) = paths
            .into_iter()
            .filter(|path| !salp_workspace::is_binary_path(path))
            .partition::<Vec<_>, _>(|path| needs_text(path));
        self.filter_overlays(&mut overlays, &exclusions, known, cancellation)
            .await?;
        let mut captured = Vec::with_capacity(selected.len());
        for paths in selected.chunks(SEARCH_READ_BATCH) {
            let sources = cancellation
                .run(self.sources.read_shared_found(self.fs.as_ref(), paths))
                .await?
                .map_err(crate::error::fs)?;
            for (path, source) in paths.iter().zip(sources) {
                match source {
                    Ok((SourceContent::Text(source), _)) => captured.push((path, source)),
                    Ok(_) | Err(FsError::InvalidUtf8 { .. } | FsError::NotFound { .. }) => {}
                    Err(error) => return Err(crate::error::fs(error)),
                }
            }
        }
        cancellation.check()?;
        let read = captured.iter().map(|(path, text)| (path.as_path(), text));
        self.sources.finish_walk(
            start,
            known,
            (!has_links).then_some(exclusions),
            read,
            unread.into_iter(),
        );
        let texts = captured.iter().map(|(path, text)| (path.as_str(), text));
        find_in(&matcher, texts, &overlays, cancellation)
    }

    /// The files of the last walk with every change since, if a watcher
    /// reported them all. Reads only the changed ones, and those no search has
    /// needed so far.
    async fn refresh_watched(
        &self,
        needs_text: impl Fn(&Utf8Path) -> bool,
        cancellation: &SearchCancellation,
    ) -> Result<Option<(Arc<SourceExclusions>, Searched)>, HostError> {
        let fs = self.fs.as_ref();
        for _ in 0..MAX_REFRESHES {
            let (epoch, exclusions, paths) = match self.sources.trust(&needs_text) {
                Trust::None => return Ok(None),
                Trust::All { exclusions, files } => return Ok(Some((exclusions, files))),
                Trust::Except {
                    epoch,
                    exclusions,
                    paths,
                } => (epoch, exclusions, paths),
            };
            let changed = paths
                .iter()
                .filter(|(_, reason)| *reason != Unverified::Unread)
                .map(|(path, _)| path.clone())
                .collect::<Vec<_>>();
            // A timestamp can hide a change that an event told about.
            self.sources
                .reread(changed.iter().map(|path| path.as_path()));
            let metadata = cancellation
                .run(fs.metadata_batch(&changed))
                .await?
                .map_err(crate::error::fs)?;
            let mut metadata = metadata.into_iter();
            let mut found = Vec::with_capacity(paths.len());
            let mut wanted = Vec::new();
            for (path, reason) in paths {
                if reason != Unverified::Unread {
                    match metadata.next().flatten() {
                        Some(metadata)
                            if !metadata.is_dir && !self.sources.has_files_below(&path) => {}
                        // Walk what a folder brought along, or took with it
                        // when a file replaced it.
                        Some(_) => return Ok(self.distrust()),
                        None => {
                            let metadata = cancellation.run(fs.metadata(&path)).await?;
                            let is_gone = matches!(metadata, Err(FsError::NotFound { .. }));
                            // No event tells when a broken link gets its target.
                            let is_link = cancellation.run(fs.is_link(&path)).await?;
                            if !is_gone || is_link.unwrap_or(true) {
                                return Ok(self.distrust());
                            }
                            found.push((path, reason, Found::Nothing));
                            continue;
                        }
                    }
                    // Its events have another name, as for links in a walk.
                    if cancellation
                        .run(fs.canonicalize(&path))
                        .await?
                        .ok()
                        .as_ref()
                        != Some(&path)
                    {
                        return Ok(self.distrust());
                    }
                    if salp_workspace::is_binary_path(&path)
                        || cancellation
                            .run(exclusions.contains_overlay(fs, &path))
                            .await?
                    {
                        found.push((path, reason, Found::Other));
                        continue;
                    }
                    if !needs_text(&path) {
                        found.push((path, reason, Found::Unread));
                        continue;
                    }
                }
                wanted.push((path, reason));
            }
            for wanted in wanted.chunks(SEARCH_READ_BATCH) {
                let paths = wanted
                    .iter()
                    .map(|(path, _)| path.clone())
                    .collect::<Vec<_>>();
                let sources = cancellation
                    .run(self.sources.read_shared_found(fs, &paths))
                    .await?
                    .map_err(crate::error::fs)?;
                for ((path, (_, reason)), source) in paths.into_iter().zip(wanted).zip(sources) {
                    let source = match source {
                        Ok((SourceContent::Text(text), _)) => Found::Text(text),
                        Ok(_) | Err(FsError::InvalidUtf8 { .. }) => Found::Other,
                        Err(FsError::NotFound { .. }) => Found::Nothing,
                        Err(error) => return Err(crate::error::fs(error)),
                    };
                    found.push((path, *reason, source));
                }
            }
            self.sources.settle(epoch, found);
        }
        Ok(self.distrust())
    }

    fn distrust<T>(&self) -> Option<T> {
        self.sources.watched_loss();
        None
    }

    /// Unsaved new files need not appear in the walk, but must pass
    /// the same exclusions as their saved counterparts.
    async fn filter_overlays(
        &self,
        overlays: &mut BTreeMap<String, String>,
        exclusions: &SourceExclusions,
        known: impl Fn(&Utf8Path) -> bool,
        cancellation: &SearchCancellation,
    ) -> Result<(), HostError> {
        let mut excluded = Vec::new();
        for key in overlays.keys() {
            cancellation.check()?;
            let path = Utf8Path::new(key);
            if !known(path)
                && cancellation
                    .run(exclusions.contains_overlay(self.fs.as_ref(), path))
                    .await?
            {
                excluded.push(key.clone());
            }
        }
        for key in excluded {
            overlays.remove(&key);
        }
        Ok(())
    }
}

/// Search `texts` in the order of their paths, with `overlays` instead of or
/// between them.
fn find_in<'a>(
    matcher: &SearchMatcher,
    texts: impl Iterator<Item = (&'a str, &'a Revision)>,
    overlays: &'a BTreeMap<String, String>,
    cancellation: &SearchCancellation,
) -> Result<Vec<salp_protocol::SearchMatch>, HostError> {
    let overlaid = overlays
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()));
    let mut sources = texts
        .filter(|(path, _)| !overlays.contains_key(*path))
        .map(|(path, text)| (path, text.as_ref()))
        .chain(overlaid)
        .collect::<Vec<(&str, &str)>>();
    sources.sort_by_key(|(path, _)| *path);
    matcher.find_cancellable(sources, || cancellation.check())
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
            let expected = if req.supersede.unwrap_or(false) {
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
                Some(
                    lease
                        .signal
                        .generation
                        .fetch_add(1, Ordering::Relaxed)
                        .wrapping_add(1),
                )
            } else {
                None
            };
            let cancellation = SearchCancellation {
                signal: lease.signal.clone(),
                expected,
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
                        session.signal.closed.store(true, Ordering::Release);
                        session.signal.pending.wake();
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

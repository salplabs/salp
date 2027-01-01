//! Following the file system for a build session.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, PoisonError};

use camino::{Utf8Path, Utf8PathBuf};
use futures_channel::mpsc;
use futures_util::StreamExt;
use salp_fs::{is_within, remove_subtree, FsError, PathKey, PathMapExt, ProjectFs};
use salp_project::BuildChange;
use salp_project_config::ProjectConfig;
use salp_protocol::HostError;
use salp_workspace::{SourceContent, WorkspaceSources};

use crate::error;
use crate::watch::{ProjectWatcher, WatchedPath, Watching};

type Batches = mpsc::UnboundedReceiver<Vec<WatchedPath>>;

/// The running watcher of a session. Dropping it ends [`Self::batches`].
pub(super) struct SessionWatch {
    excluded: Arc<Mutex<Vec<Utf8PathBuf>>>,
    batches: Arc<tokio::sync::Mutex<Batches>>,
    _watcher: Watching,
}

impl SessionWatch {
    pub(super) fn start(
        root: &str,
        excluded: Vec<Utf8PathBuf>,
        sources: &Arc<WorkspaceSources>,
    ) -> Result<Self, HostError> {
        // Events name files by their real path.
        let root = std::fs::canonicalize(root).map_err(error::internal)?;
        let (watcher, events) = ProjectWatcher::for_sources(root, sources)?.split();
        let excluded = Arc::new(Mutex::new(excluded));
        let (sender, batches) = mpsc::unbounded();
        let current = Arc::clone(&excluded);
        std::thread::Builder::new()
            .name("salp-build-watch".into())
            .spawn(move || {
                let excluded = || {
                    let roots = current.lock().unwrap_or_else(PoisonError::into_inner);
                    roots.clone()
                };
                while let Ok(paths) = events.next_paths(excluded) {
                    if sender.unbounded_send(paths).is_err() {
                        break;
                    }
                }
            })
            .map_err(error::internal)?;
        Ok(Self {
            excluded,
            batches: Arc::new(tokio::sync::Mutex::new(batches)),
            _watcher: watcher,
        })
    }

    /// Ignore other folders from now on.
    pub(super) fn exclude(&self, roots: Vec<Utf8PathBuf>) {
        *self.excluded.lock().unwrap_or_else(PoisonError::into_inner) = roots;
    }

    /// Waits for the next changed paths, without keeping the watcher alive.
    /// `None` once it stopped.
    pub(super) fn next(
        &self,
    ) -> impl std::future::Future<Output = Option<Vec<WatchedPath>>> + Send + 'static {
        let batches = Arc::clone(&self.batches);
        async move { batches.lock().await.next().await }
    }
}

/// Project folders whose changes never need a build: those in `outputs`, the
/// outputs of every profile, and worlds, whose databases change all the time.
pub(super) fn excluded_roots(
    root: &str,
    config: &ProjectConfig,
    outputs: Vec<Utf8PathBuf>,
) -> Vec<Utf8PathBuf> {
    let mut roots = salp_project_config::output::project_output_roots(config);
    roots.extend(outputs.into_iter().map(|output| {
        // Events carry real paths, which the root may not be.
        match output.strip_prefix(root) {
            Ok(relative) if !relative.as_str().is_empty() => relative.to_owned(),
            _ => output,
        }
    }));
    roots.push("worlds".into());
    let worlds = config.worlds.iter().flatten();
    roots.extend(worlds.filter_map(|world| {
        let world = world.trim_start_matches("./");
        let folder = world.split('*').next()?.trim_end_matches('/');
        (!folder.is_empty()).then(|| folder.into())
    }));
    roots
}

/// The saved contents a watched session was told about, `None` for a removed
/// file. The IDE reports its own saves right away, so their events are no news.
#[derive(Default)]
pub(super) struct Reported {
    saved: BTreeMap<PathKey, Option<SourceContent>>,
    /// Whether the session read all files since, maybe with other contents.
    pub(super) unchecked: bool,
}

impl Reported {
    /// Whether the file on disk still has the contents the session was told
    /// about. Lost events need a full refresh regardless; this only keeps a
    /// save that arrives with them from being echoed.
    pub(super) async fn confirms_save(&self, event: &WatchedPath, fs: &dyn ProjectFs) -> bool {
        if event.rescan {
            return false;
        }
        let Some(Some(saved)) = self.saved.get_path(&event.path) else {
            return false;
        };
        let Ok(bytes) = fs.read(&event.path).await else {
            return false;
        };
        match saved {
            SourceContent::Text(text) => {
                std::str::from_utf8(&bytes).is_ok_and(|bytes| text.equals(bytes))
            }
            SourceContent::Binary(saved) => **saved == *bytes,
        }
    }

    /// Note the change the session is about to be told. Returns whether it is news.
    pub(super) async fn note(
        &mut self,
        change: &BuildChange,
        fs: &dyn ProjectFs,
        sources: &WorkspaceSources,
    ) -> bool {
        let (path, saved) = match change {
            BuildChange::Upsert(path) => {
                self.note_ancestors(path);
                sources.invalidate(path);
                let Ok(saved) = sources.read_shared(fs, path).await else {
                    self.saved.remove_path(path);
                    return true;
                };
                (path, Some(saved))
            }
            BuildChange::Remove(path) => (path, None),
            // Events don't tell a removed file from a removed folder.
            BuildChange::Directory(path) => {
                let key = PathKey::from(path);
                let gone = gone(fs, path).await;
                if gone && self.saved.get(&key) == Some(&None) {
                    return false;
                }
                // A file that comes back with the same contents is news.
                if gone {
                    remove_subtree(&mut self.saved, &key);
                    self.saved.insert(key, None);
                } else {
                    // Its files stay as told until the session has looked at
                    // them: a new folder is reported with the save in it.
                    self.forget(&key, |_, saved| saved.is_none());
                    self.note_ancestors(path);
                }
                return true;
            }
            _ => return true,
        };
        self.saved.insert(PathKey::from(path), saved.clone()) != Some(saved)
    }

    /// After the session read the files in `folder` again, forget those it now
    /// holds other contents of, or none: their next event is news.
    pub(super) fn keep_held(
        &mut self,
        folder: &PathKey,
        held: impl Fn(&Utf8Path) -> Option<SourceContent>,
    ) {
        self.forget(folder, |path, saved| {
            saved.is_none() || held(path) != *saved
        });
    }

    fn forget(
        &mut self,
        folder: &PathKey,
        unknown: impl Fn(&Utf8Path, &Option<SourceContent>) -> bool,
    ) {
        let within = self.saved.range::<PathKey, _>(folder..);
        let within = within.take_while(|(path, _)| is_within(path.as_str(), folder.as_str()));
        let unknown = within.filter(|(path, saved)| unknown(path, saved));
        let unknown = unknown.map(|(path, _)| path.clone()).collect::<Vec<_>>();
        for path in unknown {
            self.saved.remove(&path);
        }
    }

    // A child save or directory rescan may be the only event for a
    // recreated tree. Its parents can be removed again.
    fn note_ancestors(&mut self, path: &Utf8Path) {
        for directory in path.ancestors().skip(1) {
            if self.saved.get_path(directory) == Some(&None) {
                self.saved.remove_path(directory);
            }
        }
    }
}

async fn gone(fs: &dyn ProjectFs, path: &Utf8Path) -> bool {
    matches!(fs.metadata(path).await, Err(FsError::NotFound { .. }))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use salp_protocol::{
        BuildOptions, BuildRequest, BuildResponse, BuildRunRequest, BuildSessionId,
        BuildSessionOpenRequest, BuildSessionRequest, BuildStats, BuildWatchRequest, ErrorCode,
        Request, Response, SessionChange, SourceDelta,
    };

    use super::*;
    use crate::test_support::NativeHost;
    use crate::Service;

    struct Project {
        service: Service<NativeHost>,
        folder: tempfile::TempDir,
        id: BuildSessionId,
    }

    impl Project {
        async fn open() -> Self {
            let folder = tempfile::tempdir().unwrap();
            for (path, text) in [
                (
                    "config.json",
                    r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"out"}}}}"#,
                ),
                ("BP/a.txt", "a"),
                ("BP/b.txt", "b"),
            ] {
                let path = folder.path().join(path);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, text).unwrap();
            }
            let service = Service::new(NativeHost::new());
            let id = service
                .open_build(BuildSessionOpenRequest {
                    path: folder.path().to_str().unwrap().into(),
                    config_path: None,
                    options: BuildOptions {
                        saved_only: Some(true),
                        ..Default::default()
                    },
                })
                .await
                .unwrap();
            let project = Self {
                service,
                folder,
                id,
            };
            project.watch(true).await;
            project
        }

        async fn watch(&self, enabled: bool) {
            let request = BuildWatchRequest {
                session_id: self.id.clone(),
                enabled,
            };
            let watched = self
                .service
                .handle(Request::Build(BuildRequest::WatchSession(request)));
            watched.await.unwrap();
        }

        async fn build(&self, tracked: bool) -> BuildStats {
            self.run(tracked, false).await
        }

        async fn run(&self, tracked: bool, full: bool) -> BuildStats {
            let request = BuildRunRequest {
                session_id: self.id.clone(),
                tracked: Some(tracked),
                full: Some(full),
            };
            self.service.run_build(request).await.unwrap()
        }

        async fn next(&self) -> Result<SourceDelta, HostError> {
            let request = BuildSessionRequest {
                session_id: self.id.clone(),
            };
            let Response::Build(BuildResponse::SourceDelta(delta)) = self
                .service
                .handle(Request::Build(BuildRequest::NextChanges(request)))
                .await?
            else {
                panic!("expected a source delta")
            };
            Ok(delta)
        }

        /// Wait until `path` is reported, and return all that was before it.
        async fn next_until(&self, path: &str) -> Vec<String> {
            let mut seen = Vec::new();
            let wait = async {
                while !seen.iter().any(|seen| seen == path) {
                    seen.extend(self.next().await.unwrap().changed);
                }
            };
            tokio::time::timeout(Duration::from_secs(30), wait)
                .await
                .unwrap();
            seen
        }

        /// Tell the session of a batch that lost events and names `paths`.
        async fn rescan(&self, paths: &[&str]) {
            assert_eq!(self.lost_events(paths).await.changed, paths);
        }

        async fn lost_events(&self, paths: &[&str]) -> SourceDelta {
            let files = paths.iter().map(|path| (*path, false));
            self.take_in([("", true)].into_iter().chain(files)).await
        }

        /// Tell the session of a batch of paths, each with whether to rescan it.
        async fn take_in<'a>(
            &self,
            batch: impl IntoIterator<Item = (&'a str, bool)>,
        ) -> SourceDelta {
            let batch = batch.into_iter().map(|(path, rescan)| WatchedPath {
                path: path.into(),
                rescan,
            });
            let batch = batch.collect::<Vec<_>>();
            let handles = self.service.state.builds.lookup(&self.id).unwrap();
            let fs = Arc::clone(&handles.admitted.source_fs);
            handles
                .actor
                .call(move |entry| Box::pin(async move { entry.take_in(batch, fs.as_ref()).await }))
                .await
                .unwrap()
                .unwrap()
        }

        /// Open a project that hears only of the batches a test hands it.
        async fn open_unwatched() -> Self {
            let project = Self::open().await;
            project.build(false).await;
            let handles = project.service.state.builds.lookup(&project.id).unwrap();
            handles.watch().take();
            project
        }

        /// Save a file as the editor does, which reports it right away.
        async fn save(&self, path: &str, text: &str) {
            self.write(path, text);
            let saved = vec![SessionChange::Path(path.into())];
            let told = self.service.apply_build_changes(&self.id, saved);
            assert_eq!(told.await.unwrap().changed, [path]);
        }

        fn write(&self, path: &str, text: &str) {
            std::fs::write(self.folder.path().join(path), text).unwrap();
        }

        fn output(&self, path: &str) -> Option<String> {
            std::fs::read_to_string(self.folder.path().join("out").join(path)).ok()
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn tracked_builds_follow_files_changed_by_others() {
        let project = Project::open().await;
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").unwrap(), "a");

        project.write("BP/a.txt", "changed");
        project.next_until("BP/a.txt").await;
        assert_eq!(project.build(true).await.files_written, 1);
        assert_eq!(project.output("BP/a.txt").unwrap(), "changed");

        std::fs::remove_file(project.folder.path().join("BP/b.txt")).unwrap();
        project.next_until("BP/b.txt").await;
        project.build(true).await;
        assert!(project.output("BP/b.txt").is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn full_builds_rewrite_identical_files_and_keep_following_changes() {
        let project = Project::open().await;
        project.build(true).await;
        let output = project.folder.path().join("out/BP/b.txt");
        let old = std::time::SystemTime::UNIX_EPOCH;
        let file = std::fs::File::options().write(true).open(&output).unwrap();
        file.set_modified(old).unwrap();
        drop(file);
        let modified = || std::fs::metadata(&output).unwrap().modified().unwrap();
        project.build(true).await;
        assert_eq!(modified(), old);
        assert_eq!(project.run(true, true).await.files_written, 2);
        assert_ne!(modified(), old);

        project.write("BP/a.txt", "changed");
        project.next_until("BP/a.txt").await;
        assert_eq!(project.build(true).await.files_written, 1);
        assert_eq!(project.output("BP/a.txt").unwrap(), "changed");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn events_of_reported_saves_and_outputs_are_no_news() {
        let project = Project::open().await;
        project.build(false).await;
        project.write("BP/a.txt", "saved here");
        let told = project
            .service
            .apply_build_changes(&project.id, vec![SessionChange::Path("BP/a.txt".into())])
            .await
            .unwrap();
        assert_eq!(told.changed, ["BP/a.txt"]);
        assert_eq!(project.build(true).await.files_written, 1);

        project.write("BP/b.txt", "saved elsewhere");
        let seen = project.next_until("BP/b.txt").await;
        assert!(!seen.iter().any(|path| path == "BP/a.txt"), "{seen:?}");
        assert!(!seen.iter().any(|path| path.starts_with("out")), "{seen:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_event_of_a_folder_keeps_the_saves_reported_in_it() {
        let project = Project::open_unwatched().await;
        std::fs::create_dir(project.folder.path().join("BP/new")).unwrap();
        project.save("BP/new/c.txt", "here").await;
        assert_eq!(project.build(true).await.files_written, 1);

        // The system reports a new folder together with the file saved in it.
        let both = [("BP/new", true), ("BP/new/c.txt", false)];
        assert!(project.take_in(both).await.changed.is_empty());
        assert!(project.take_in([both[0]]).await.changed.is_empty());
        assert!(project.take_in([both[1]]).await.changed.is_empty());

        // Every save elsewhere is news, right after ours too.
        project.write("BP/new/c.txt", "elsewhere");
        assert_eq!(project.take_in(both).await.changed, ["BP/new/c.txt"]);
        assert!(project.take_in(both).await.changed.is_empty());
        // Only the folder's event told of this one, so ours is news again.
        project.save("BP/new/c.txt", "here").await;
        project.write("BP/new/c.txt", "replaced");
        assert_eq!(project.take_in([both[0]]).await.changed, ["BP/new/c.txt"]);
        project.write("BP/new/c.txt", "here");
        assert_eq!(project.take_in([both[1]]).await.changed, ["BP/new/c.txt"]);
        project.build(true).await;
        assert_eq!(project.output("BP/new/c.txt").as_deref(), Some("here"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_build_that_reads_everything_keeps_the_saves_it_read() {
        let project = Project::open_unwatched().await;
        for full in [false, true] {
            let ours = if full { "ours, full" } else { "ours" };
            project.save("BP/a.txt", ours).await;
            project.run(false, full).await;
            let event = [("BP/a.txt", false)];
            assert!(project.take_in(event).await.changed.is_empty(), "{full}");
            project.write("BP/a.txt", "elsewhere");
            assert_eq!(project.take_in(event).await.changed, ["BP/a.txt"]);

            // The build read other contents than those reported before it.
            project.save("BP/a.txt", ours).await;
            project.write("BP/a.txt", "unseen");
            project.run(false, full).await;
            assert_eq!(project.output("BP/a.txt").as_deref(), Some("unseen"));
            project.write("BP/a.txt", ours);
            assert_eq!(project.take_in(event).await.changed, ["BP/a.txt"]);
            project.build(true).await;
            assert_eq!(project.output("BP/a.txt").as_deref(), Some(ours));
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_lost_batch_checks_reported_saves_and_still_refreshes() {
        let project = Project::open().await;
        project.build(false).await;
        project.write("BP/a.txt", "here");
        project
            .service
            .apply_build_changes(&project.id, vec![SessionChange::Path("BP/a.txt".into())])
            .await
            .unwrap();
        project.build(true).await;

        // A different file changed without any named event.
        project.write("BP/b.txt", "missed");
        assert!(project.lost_events(&["BP/a.txt"]).await.changed.is_empty());
        project.write("BP/a.txt", "away");
        project.rescan(&["BP/a.txt", "config.json"]).await;
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").as_deref(), Some("away"));
        assert_eq!(project.output("BP/b.txt").as_deref(), Some("missed"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_rescan_reporting_a_changed_file_invalidates_the_dependency_graph() {
        check_rescan(false).await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn committing_an_earlier_permit_does_not_clear_a_pending_rescan() {
        check_rescan(true).await;
    }

    async fn check_rescan(prepare: bool) {
        let project = Project::open().await;
        project.build(false).await;
        let builds = &project.service.state.builds;
        assert!(builds.dependency_graph(&project.id).await.unwrap().current);
        let handles = builds.lookup(&project.id).unwrap();
        handles.watch().take();
        let permit = if prepare {
            Some(builds.prepare_session(&project.id).await.unwrap().1)
        } else {
            None
        };
        project.write("BP/a.txt", "changed");
        project.rescan(&["BP/a.txt"]).await;
        if let Some(permit) = permit {
            builds.commit_session(&project.id, permit).await.unwrap();
        }
        let graph = builds.dependency_graph(&project.id).await.unwrap();
        assert!(!graph.current && graph.nodes.is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_rescan_between_refresh_and_build_leaves_the_graph_stale() {
        let project = Project::open().await;
        project.build(false).await;
        let builds = &project.service.state.builds;
        builds.lookup(&project.id).unwrap().watch().take();
        let run = BuildRunRequest {
            session_id: project.id.clone(),
            tracked: Some(true),
            full: None,
        };
        let host = NativeHost::new();
        builds.refresh_for_run(&host, &run).await.unwrap();
        project.write("BP/a.txt", "changed");
        project.rescan(&["BP/a.txt"]).await;
        builds.build_session(&project.id).await.unwrap();
        assert_eq!(project.output("BP/a.txt").unwrap(), "a");
        assert!(!builds.dependency_graph(&project.id).await.unwrap().current);
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").unwrap(), "changed");
        assert!(builds.dependency_graph(&project.id).await.unwrap().current);
        // Large builds cause rescans that name no file.
        builds.refresh_for_run(&host, &run).await.unwrap();
        project.rescan(&[]).await;
        builds.build_session(&project.id).await.unwrap();
        assert!(builds.dependency_graph(&project.id).await.unwrap().current);
    }

    #[tokio::test]
    async fn a_recreated_child_makes_another_directory_removal_news() {
        check_recreated_directory(BuildChange::Upsert("BP/sub/nested/a.txt".into())).await;
    }

    #[tokio::test]
    async fn a_nested_rescan_makes_another_directory_removal_news() {
        check_recreated_directory(BuildChange::Directory("BP/sub/nested".into())).await;
    }

    async fn check_recreated_directory(change: BuildChange) {
        let fs = salp_fs::MemFs::new();
        let sources = WorkspaceSources::default();
        let mut reported = Reported::default();
        let directory = BuildChange::Directory("BP/sub".into());
        assert!(reported.note(&directory, &fs, &sources).await);
        assert!(!reported.note(&directory, &fs, &sources).await);
        fs.write(Utf8Path::new("BP/sub/nested/a.txt"), b"back")
            .await
            .unwrap();
        assert!(reported.note(&change, &fs, &sources).await);
        fs.remove_dir_all(Utf8Path::new("BP/sub")).await.unwrap();
        assert!(reported.note(&directory, &fs, &sources).await);
        assert!(!reported.note(&directory, &fs, &sources).await);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_build_after_lost_events_reads_everything() {
        let project = Project::open().await;
        project.build(false).await;
        let handles = project.service.state.builds.lookup(&project.id).unwrap();
        // Nothing hears of this change.
        handles.watch().take();
        project.write("BP/a.txt", "unseen");
        assert_eq!(project.build(true).await.files_written, 0);
        let lost = vec![WatchedPath {
            path: Utf8PathBuf::new(),
            rescan: true,
        }];
        let fs = Arc::clone(&handles.admitted.source_fs);
        let delta = handles
            .actor
            .call(move |entry| Box::pin(async move { entry.take_in(lost, fs.as_ref()).await }))
            .await
            .unwrap();
        assert!(delta.unwrap().changed.is_empty());
        // Writing many outputs loses events too, and no build follows.
        let builds = &project.service.state.builds;
        assert!(builds.dependency_graph(&project.id).await.unwrap().current);
        assert_eq!(project.build(true).await.files_written, 1);
        assert_eq!(project.output("BP/a.txt").unwrap(), "unseen");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_file_that_cannot_be_read_does_not_end_the_watch() {
        use std::os::unix::fs::PermissionsExt;
        let project = Project::open().await;
        project.build(true).await;
        let locked = project.folder.path().join("BP/a.txt");
        let permit =
            |mode| std::fs::set_permissions(&locked, PermissionsExt::from_mode(mode)).unwrap();
        project.write("BP/a.txt", "locked");
        permit(0o000);
        project.next_until("BP/a.txt").await;
        permit(0o644);
        project.write("BP/b.txt", "after");
        project.next_until("BP/b.txt").await;
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").unwrap(), "locked");
        assert_eq!(project.output("BP/b.txt").unwrap(), "after");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn disabling_the_watch_or_closing_the_session_ends_waiting() {
        let project = Project::open().await;
        for stop in [false, true] {
            let waiting = project.next();
            let stopping = async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if stop {
                    project.service.dispose_build(&project.id).await.unwrap();
                } else {
                    project.watch(false).await;
                }
            };
            // The project's own creation may still be reported first.
            let waiting = async {
                let mut result = waiting.await;
                while result.is_ok() {
                    result = project.next().await;
                }
                result.unwrap_err()
            };
            let both = async { tokio::join!(waiting, stopping) };
            let (error, ()) = tokio::time::timeout(Duration::from_secs(30), both)
                .await
                .unwrap();
            assert!(matches!(
                error.code,
                ErrorCode::Closed | ErrorCode::InvalidInput
            ));
            if !stop {
                project.watch(true).await;
            }
        }
    }

    #[tokio::test]
    async fn a_file_that_comes_back_is_news() {
        use salp_fs::{MemFs, ProjectFsExt};
        let fs = MemFs::with_files([("BP/a.txt", "a")]);
        let sources = WorkspaceSources::default();
        let mut reported = Reported::default();
        let path = Utf8Path::new("BP/a.txt");
        let saved = BuildChange::Upsert(path.into());
        for removed in ["BP/a.txt", "BP"] {
            assert!(reported.note(&saved, &fs, &sources).await);
            assert!(!reported.note(&saved, &fs, &sources).await);
            fs.remove_file(path).await.unwrap();
            let removed = BuildChange::Directory(removed.into());
            assert!(reported.note(&removed, &fs, &sources).await);
            fs.write_string(path, "a").await.unwrap();
        }
        // Reporting a removal twice is not.
        fs.remove_file(path).await.unwrap();
        let removed = BuildChange::Directory(path.into());
        assert!(reported.note(&removed, &fs, &sources).await);
        assert!(!reported.note(&removed, &fs, &sources).await);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn drafts_are_not_watched() {
        let project = Project::open().await;
        let root = salp_workspace::draft_root(project.folder.path().to_str().unwrap(), "moth");
        let draft = salp_protocol::DraftOpenRequest {
            root_path: project.folder.path().to_str().unwrap().into(),
            id: "moth".into(),
            title: String::new(),
        };
        project.service.open_draft(draft).await.unwrap();
        let session_id = project
            .service
            .open_build(BuildSessionOpenRequest {
                path: root,
                config_path: None,
                options: BuildOptions::default(),
            })
            .await
            .unwrap();
        let request = BuildWatchRequest {
            session_id,
            enabled: true,
        };
        let watched = project
            .service
            .handle(Request::Build(BuildRequest::WatchSession(request)));
        assert_eq!(watched.await.unwrap_err().code, ErrorCode::InvalidInput);
    }

    #[test]
    fn outputs_and_worlds_are_not_watched() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"Demo","packs":{"behavior":"BP"},"worlds":["./saves/*","./*"]}"#,
        )
        .unwrap();
        let outputs = vec!["/project/out".into(), "/games/packs".into()];
        let roots = excluded_roots("/project", &config, outputs);
        for root in ["out", "/games/packs", "worlds", "saves"] {
            assert!(roots.contains(&root.into()), "{roots:?}");
        }
        assert!(!roots.contains(&"".into()));
    }
}

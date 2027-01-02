//! Following the file system for a build session.

use std::collections::BTreeMap;

use camino::Utf8Path;
use salp_fs::{is_within, remove_subtree, FsError, PathKey, PathMapExt, ProjectFs};
use salp_project::DiskChange;
use salp_workspace::{SourceContent, WorkspaceSources};

use crate::watch::WatchedPath;

/// The saved contents a watched session was told about, `None` for a removed
/// file. The IDE reports its own saves right away, so their events are no news.
#[derive(Default)]
pub(super) struct Reported {
    saved: BTreeMap<PathKey, Option<SourceContent>>,
    /// Whether the session may have read files since, maybe with other contents.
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

    /// Record a save or a removal and return whether it is new to the session.
    /// This reads a save and puts the contents into `change`, so that the build
    /// uses the same ones. The file must already be invalidated in `sources`.
    pub(super) async fn record(
        &mut self,
        path: &Utf8Path,
        change: &mut DiskChange,
        fs: &dyn ProjectFs,
        sources: &WorkspaceSources,
    ) -> bool {
        let saved = match change {
            DiskChange::Save => {
                self.record_ancestors(path);
                match sources.read_shared_with_metadata(fs, path).await {
                    Ok((saved, meta)) => {
                        *change = DiskChange::Observed(saved.clone(), meta);
                        Some(saved)
                    }
                    Err(FsError::NotFound { .. }) => {
                        *change = DiskChange::Remove;
                        None
                    }
                    Err(_) => {
                        self.saved.remove_path(path);
                        return true;
                    }
                }
            }
            DiskChange::Remove => None,
            DiskChange::Observed(saved, _) => {
                self.saved.insert(PathKey::from(path), Some(saved.clone()));
                return true;
            }
            _ => return true,
        };
        self.saved.insert(PathKey::from(path), saved.clone()) != Some(saved)
    }

    /// Record a changed folder and return whether the session has to handle it.
    /// A removed path may have been a folder, so the records below it are
    /// removed too.
    pub(super) async fn directory(&mut self, path: &Utf8Path, fs: &dyn ProjectFs) -> bool {
        let key = PathKey::from(path);
        if gone(fs, path).await {
            if self.saved.get(&key) == Some(&None) {
                return false;
            }
            remove_subtree(&mut self.saved, &key);
            self.saved.insert(key, None);
        } else {
            self.forget(&key, |_, saved| saved.is_none());
            self.record_ancestors(path);
        }
        true
    }

    /// After the session read the files in `folder` again, forget the contents
    /// that differ from what it holds now. The next event of those files is then
    /// new to it.
    pub(super) fn forget_outdated(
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
    fn record_ancestors(&mut self, path: &Utf8Path) {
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

use super::{
    closed_session, excluded_roots, invalid, BuildChange, BuildSession, BuildSessionId,
    BuildSessions, Follower, HostError, ProjectBuildHost, Refresh, SessionHandles, SourceDelta,
};
use std::sync::Arc;

/// Whether `session` already has the saved contents that `disk` reports.
pub(super) fn holds(
    session: &ProjectBuildHost,
    path: &camino::Utf8Path,
    disk: &salp_project::DiskChange,
) -> bool {
    let salp_project::DiskChange::Observed(saved, _) = disk else {
        return false;
    };
    session.saved_source(path).as_ref() == Some(saved)
}

impl SessionHandles {
    pub(super) fn watch(&self) -> std::sync::MutexGuard<'_, Option<Follower>> {
        self.watch
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Keep the watcher from reporting what `entry` is about to write.
    pub(super) fn ignore_outputs(&self, entry: &BuildSession) {
        if let Some(watch) = &*self.watch() {
            watch.exclude(entry.unwatched(self.admitted.root_path()));
        }
    }
}
impl BuildSession {
    /// Forget the reports of the file or files at `path` that the session, which
    /// just read them again, holds other contents of: they changed in between.
    pub(super) fn forget_outdated_reports(&mut self, path: &salp_fs::PathKey) {
        if let Some(reported) = &mut self.reported {
            reported.forget_outdated(path, |path| match self.dash {
                None => self.session.saved_source(path),
                // The session holds the compiled packs of a bridge. project.
                Some(_) => self.saved_source.sources.saved_source(path),
            });
        }
    }

    /// [`Self::forget_outdated_reports`] of all files if the session read them
    /// since.
    pub(super) fn check_reports(&mut self) {
        let reported = self.reported.as_mut();
        if reported.is_some_and(|reported| std::mem::take(&mut reported.unchecked)) {
            self.forget_outdated_reports(&salp_fs::PathKey::from(""));
        }
    }

    /// Tell the session what the watcher saw, except what it knows already.
    async fn take_in(
        &mut self,
        paths: Vec<crate::WatchedPath>,
        fs: &dyn salp_fs::ProjectFs,
    ) -> Result<SourceDelta, HostError> {
        self.check_reports();
        // The root stands for lost events, which the next build makes
        // up for. A large build into the project causes them too, so
        // they are no reason to build by themselves.
        if paths.iter().any(|changed| changed.path.as_str().is_empty()) {
            self.refresh.request_reread();
            let mut changed = Vec::new();
            for event in paths {
                if event.path.as_str().is_empty() {
                    continue;
                }
                // The editor's own save can arrive in such a batch too.
                if let Some(reported) = &self.reported {
                    if reported.confirms_save(&event, fs).await {
                        continue;
                    }
                }
                changed.push(event.path.into_string());
            }
            if !changed.is_empty() {
                self.refresh = Refresh::Unread;
                self.session.checking_sources();
            }
            return Ok(SourceDelta {
                revision: self.session.revision(),
                changed,
            });
        }
        let mut news = Vec::new();
        for changed in paths {
            if changed.rescan {
                if let Some(reported) = &mut self.reported {
                    if !reported.directory(&changed.path, fs).await {
                        continue;
                    }
                }
                news.push(BuildChange::Directory(changed.path));
            } else {
                news.push(BuildChange::Upsert(changed.path));
            }
        }
        match self.apply(&news, fs, true).await {
            Ok(delta) => Ok(delta),
            // These events don't come again, and an error would end the watch.
            // The next build reads everything and reports what is still wrong.
            Err(_) => {
                self.refresh = Refresh::Unread;
                self.session.checking_sources();
                Ok(SourceDelta {
                    revision: self.session.revision(),
                    changed: news
                        .iter()
                        .map(|change| change.path().to_string())
                        .collect(),
                })
            }
        }
    }

    /// Folders of the project at `root` the watcher ignores.
    fn unwatched(&self, root: &str) -> Vec<camino::Utf8PathBuf> {
        excluded_roots(root, self.session.config(), self.session.output_roots())
    }
}
impl BuildSessions {
    /// Follow the project's files, or stop. Enabling again starts over.
    pub(super) async fn watch_session(
        &self,
        session_id: &BuildSessionId,
        enabled: bool,
    ) -> Result<(), HostError> {
        let handles = self.lookup(session_id)?;
        if enabled && salp_workspace::split_draft_root(handles.admitted.root_path()).is_some() {
            // Its folder doesn't hold the project's files.
            return Err(HostError::unsupported("Drafts cannot be followed"));
        }
        let actor = handles.actor.clone();
        let roots = Arc::clone(&self.sources);
        actor
            .call(move |entry| {
                Box::pin(async move {
                    *handles.watch() = None;
                    entry.reported = None;
                    if enabled {
                        let root = handles.admitted.root_path();
                        let excluded = entry.unwatched(root);
                        let watch = roots.follow(&handles.admitted.source_id, root, excluded)?;
                        *handles.watch() = Some(watch);
                        entry.reported = Some(Reported::default());
                        // Whatever happened before went unseen.
                        entry.refresh.request_reread();
                    }
                    Ok(())
                })
            })
            .await?
    }

    /// Wait until something else changes files of the watched project and tell
    /// the session. Returns nothing changed for what the session knew already.
    pub(super) async fn next_changes(
        &self,
        session_id: &BuildSessionId,
    ) -> Result<SourceDelta, HostError> {
        // The session may close while this waits, so it holds no lease.
        let next = self
            .lookup(session_id)?
            .watch()
            .as_ref()
            .map(Follower::next)
            .ok_or_else(|| invalid("The build session is not watched"))?;
        let paths = next.await.ok_or_else(|| closed_session(session_id))?;
        let handles = self.lookup(session_id)?;
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let fs = handles.admitted.source_fs.as_ref();
                    entry.take_in(paths, fs).await
                })
            })
            .await?
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use camino::Utf8PathBuf;
    use salp_protocol::{
        BuildOptions, BuildRequest, BuildResponse, BuildRunRequest, BuildSessionId,
        BuildSessionOpenRequest, BuildSessionRequest, BuildStats, BuildWatchRequest, ErrorCode,
        HostError, Request, Response, SessionChange, SourceDelta,
    };

    use super::*;
    use crate::test_support::NativeHost;
    use crate::Service;

    struct Project {
        service: Service<NativeHost>,
        folder: tempfile::TempDir,
        id: BuildSessionId,
    }

    const CONFIG: &str =
        r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"out"}}}}"#;

    impl Project {
        async fn open() -> Self {
            Self::open_with(CONFIG).await
        }

        async fn open_with(config: &str) -> Self {
            Self::open_session(config, true).await
        }

        async fn open_session(config: &str, saved_only: bool) -> Self {
            let folder = tempfile::tempdir().unwrap();
            for (path, text) in [
                ("config.json", config),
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
                        saved_only: Some(saved_only),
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
            Self::open_unwatched_with(CONFIG).await
        }

        async fn open_unwatched_with(config: &str) -> Self {
            let project = Self::open_with(config).await;
            project.build(false).await;
            project.stop_events();
            project
        }

        fn stop_events(&self) {
            let handles = self.service.state.builds.lookup(&self.id).unwrap();
            handles.watch().take();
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
        // The folder's event told of this one, so its own is no news. Ours is.
        project.save("BP/new/c.txt", "here").await;
        project.write("BP/new/c.txt", "replaced");
        assert_eq!(project.take_in([both[0]]).await.changed, ["BP/new/c.txt"]);
        assert!(project.take_in([both[1]]).await.changed.is_empty());
        project.write("BP/new/c.txt", "here");
        assert_eq!(project.take_in([both[1]]).await.changed, ["BP/new/c.txt"]);
        project.build(true).await;
        assert_eq!(project.output("BP/new/c.txt").as_deref(), Some("here"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_folder_reported_as_a_saved_path_updates_the_reports_in_it() {
        let project = Project::open_unwatched().await;
        std::fs::create_dir(project.folder.path().join("BP/sub")).unwrap();
        project.save("BP/sub/c.txt", "ours").await;
        project.build(true).await;
        project.write("BP/sub/c.txt", "elsewhere");
        let folder = vec![SessionChange::Path("BP/sub".into())];
        let told = project.service.apply_build_changes(&project.id, folder);
        assert_eq!(told.await.unwrap().changed, ["BP/sub/c.txt"]);

        project.write("BP/sub/c.txt", "ours");
        let event = [("BP/sub/c.txt", false)];
        assert_eq!(project.take_in(event).await.changed, ["BP/sub/c.txt"]);
        project.build(true).await;
        assert_eq!(project.output("BP/sub/c.txt").as_deref(), Some("ours"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_file_renamed_only_in_case_and_back_is_news_twice() {
        let project = Project::open_unwatched().await;
        // The first batch after a build checks all reports.
        project.take_in([]).await;
        let pack = project.folder.path().join("BP");
        let both = [("BP/A.txt", false), ("BP/a.txt", false)];
        for (old, new) in [("a.txt", "A.txt"), ("A.txt", "a.txt")] {
            std::fs::rename(pack.join(old), pack.join(new)).unwrap();
            let seen = project.take_in(both).await.changed;
            assert_eq!(seen, both.map(|(path, _)| path), "{new}");
            project.build(true).await;
            let output = project.folder.path().join("out/BP");
            let built = std::fs::read_dir(output).unwrap();
            let built = built.map(|file| file.unwrap().file_name().into_string().unwrap());
            let mut built = built
                .filter(|name| name.ends_with(".txt"))
                .collect::<Vec<_>>();
            built.sort();
            assert_eq!(built, [new, "b.txt"]);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_late_event_of_a_save_that_a_build_has_read_keeps_the_unsaved_edit() {
        let project = Project::open_session(CONFIG, false).await;
        project.build(false).await;
        project.stop_events();
        project.write("BP/a.txt", "saved");
        project.lost_events(&[]).await;
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").as_deref(), Some("saved"));

        let edit = SessionChange::Entry {
            path: "BP/a.txt".into(),
            kind: Some(salp_protocol::ChangeKind::Overlay),
            source: Some("unsaved".into()),
            bytes: None,
        };
        let told = project.service.apply_build_changes(&project.id, vec![edit]);
        assert_eq!(told.await.unwrap().changed, ["BP/a.txt"]);
        let event = [("BP/a.txt", false)];
        assert!(project.take_in(event).await.changed.is_empty());
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").as_deref(), Some("unsaved"));
        // A newer save still replaces the edit.
        project.write("BP/a.txt", "newer");
        assert_eq!(project.take_in(event).await.changed, ["BP/a.txt"]);
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").as_deref(), Some("newer"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_file_that_changed_while_the_session_took_a_save_is_news_again() {
        let project = Project::open_unwatched().await;
        let handles = project.service.state.builds.lookup(&project.id).unwrap();
        let fs = Arc::clone(&handles.admitted.source_fs);
        let file = project.folder.path().join("BP/a.txt");
        // The first batch after a build checks all reports.
        project.take_in([]).await;
        project.write("BP/a.txt", "ours");
        let taken = handles.actor.call(move |entry| {
            Box::pin(async move {
                let path = Utf8Path::new("BP/a.txt");
                entry.saved_source.sources.invalidate(path);
                let reported = entry.reported.as_mut().unwrap();
                let mut save = DiskChange::Save;
                assert!(
                    reported
                        .record(path, &mut save, fs.as_ref(), &entry.saved_source.sources)
                        .await
                );
                // Another program writes before the session applies the save.
                std::fs::write(&file, "between").unwrap();
                let saved = salp_project::BuildChange::Upsert(path.to_owned());
                entry.apply(&[saved], fs.as_ref(), false).await.unwrap();
                assert_eq!(entry.session.source(path), Some("between"));
                std::fs::write(&file, "ours").unwrap();
            })
        });
        taken.await.unwrap();
        let event = [("BP/a.txt", false)];
        assert_eq!(project.take_in(event).await.changed, ["BP/a.txt"]);
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").as_deref(), Some("ours"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_save_in_a_failed_batch_is_still_news() {
        let project = Project::open_unwatched().await;
        project.take_in([]).await;
        project.write("BP/a.txt", "saved");
        // Reading an empty folder as a file fails the whole batch, after the
        // contents of a.txt were already recorded.
        std::fs::create_dir(project.folder.path().join("BP/empty")).unwrap();
        let changes = ["BP/a.txt", "BP/empty"].map(|path| SessionChange::Path(path.into()));
        let apply = project
            .service
            .apply_build_changes(&project.id, changes.into());
        assert!(apply.await.is_err());
        let seen = project.take_in([("BP/a.txt", false)]).await;
        assert_eq!(seen.changed, ["BP/a.txt"]);
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").as_deref(), Some("saved"));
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
    async fn a_tracked_build_that_reads_files_itself_keeps_the_saves_it_read() {
        // Saving a manifest makes the first project read all files again. Dash
        // reads the packs of the second.
        let by_kind = r#"{"name":"Demo","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"dev":{"target":"out","packFolder":"[packType]"}}}}"#;
        let dash = r#"{"name":"Demo","namespace":"demo","packs":{"behaviorPack":"BP"},"compiler":{"plugins":["typeScript"]},"salp":{"profiles":{"dev":{"target":"out"}}}}"#;
        for (config, path, built) in [
            (by_kind, "BP/a.txt", "behavior/a.txt"),
            (dash, "BP/a.txt", "BP/a.txt"),
            (dash, "BP/scripts/a.ts", "BP/scripts/a.js"),
        ] {
            let project = Project::open_unwatched_with(config).await;
            std::fs::create_dir_all(project.folder.path().join("BP/scripts")).unwrap();
            let builds = |text: &str| {
                let output = project.output(built).unwrap();
                assert!(output.contains(text), "{path}: {output}");
            };
            let ours = "const a = 'ours'";
            let event = [(path, false)];
            project.save("BP/manifest.json", "{}").await;
            project.save(path, ours).await;
            project.build(true).await;
            builds("ours");
            assert!(project.take_in(event).await.changed.is_empty(), "{path}");

            project.save("BP/manifest.json", "{}").await;
            project.save(path, ours).await;
            project.write(path, "const a = 'elsewhere'");
            project.build(true).await;
            builds("elsewhere");
            project.write(path, ours);
            assert_eq!(project.take_in(event).await.changed, [path]);
            project.build(true).await;
            builds("ours");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_tracked_build_takes_only_the_saves_it_was_told_of() {
        let project = Project::open_unwatched().await;
        project.save("BP/a.txt", "ours").await;
        project.write("BP/a.txt", "elsewhere");
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").as_deref(), Some("ours"));
        let event = [("BP/a.txt", false)];
        assert_eq!(project.take_in(event).await.changed, ["BP/a.txt"]);
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").as_deref(), Some("elsewhere"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_build_between_two_saves_does_not_hide_the_second() {
        let project = Project::open_unwatched().await;
        project.save("BP/a.txt", "ours").await;
        project.write("BP/a.txt", "elsewhere");
        project.build(true).await;
        project.write("BP/a.txt", "ours");
        project.take_in([("BP/a.txt", false)]).await;
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").as_deref(), Some("ours"));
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
            Some(
                builds
                    .prepare_session(project.service.host(), project.id.clone().into())
                    .await
                    .unwrap()
                    .1,
            )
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
        let plan = builds.refresh_for_run(&host, run.clone()).await.unwrap();
        project.write("BP/a.txt", "changed");
        project.rescan(&["BP/a.txt"]).await;
        plan.build().await.unwrap();
        assert_eq!(project.output("BP/a.txt").unwrap(), "a");
        assert!(!builds.dependency_graph(&project.id).await.unwrap().current);
        project.build(true).await;
        assert_eq!(project.output("BP/a.txt").unwrap(), "changed");
        assert!(builds.dependency_graph(&project.id).await.unwrap().current);
        // Large builds cause rescans that name no file.
        let plan = builds.refresh_for_run(&host, run).await.unwrap();
        project.rescan(&[]).await;
        plan.build().await.unwrap();
        assert!(builds.dependency_graph(&project.id).await.unwrap().current);
    }

    #[tokio::test]
    async fn a_recreated_child_makes_another_directory_removal_news() {
        check_recreated_directory(false).await;
    }

    #[tokio::test]
    async fn a_nested_rescan_makes_another_directory_removal_news() {
        check_recreated_directory(true).await;
    }

    async fn check_recreated_directory(rescan: bool) {
        let fs = salp_fs::MemFs::new();
        let sources = WorkspaceSources::default();
        let mut reported = Reported::default();
        let directory = Utf8Path::new("BP/sub");
        assert!(reported.directory(directory, &fs).await);
        assert!(!reported.directory(directory, &fs).await);
        fs.write(Utf8Path::new("BP/sub/nested/a.txt"), b"back")
            .await
            .unwrap();
        if rescan {
            assert!(reported.directory("BP/sub/nested".into(), &fs).await);
        } else {
            let file = Utf8Path::new("BP/sub/nested/a.txt");
            let mut save = DiskChange::Save;
            assert!(reported.record(file, &mut save, &fs, &sources).await);
            let DiskChange::Observed(source, metadata) = save else {
                panic!("the session must receive the watcher's read");
            };
            assert!(source.same(reported.saved.get_path(file).unwrap().as_ref().unwrap()));
            assert_eq!(source.bytes(), b"back");
            assert_eq!(metadata, fs.metadata(file).await.unwrap());
        }
        fs.remove_dir_all(Utf8Path::new("BP/sub")).await.unwrap();
        assert!(reported.directory(directory, &fs).await);
        assert!(!reported.directory(directory, &fs).await);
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
        for removed in ["BP/a.txt", "BP"] {
            assert!(
                reported
                    .record(path, &mut DiskChange::Save, &fs, &sources)
                    .await
            );
            assert!(
                !reported
                    .record(path, &mut DiskChange::Save, &fs, &sources)
                    .await
            );
            fs.remove_file(path).await.unwrap();
            assert!(reported.directory(removed.into(), &fs).await);
            fs.write_string(path, "a").await.unwrap();
        }
        // Reporting a removal twice is not.
        fs.remove_file(path).await.unwrap();
        assert!(reported.directory(path, &fs).await);
        assert!(!reported.directory(path, &fs).await);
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
}

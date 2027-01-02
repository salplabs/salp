use futures_channel::oneshot;
use salp_lsp::StartupDiagnostics;
use salp_protocol::Blob;
use salp_workspace::workspace_snapshot::WorkspaceStartupSnapshot;

use super::LspSessionState;

pub(in crate::lsp_sessions) struct StartupWrite {
    snapshot: WorkspaceStartupSnapshot,
    previous: Option<oneshot::Receiver<()>>,
    done: Option<oneshot::Sender<()>>,
}

impl StartupWrite {
    pub(in crate::lsp_sessions) async fn persist(self, fs: &dyn salp_fs::ProjectFs) {
        let Self {
            snapshot,
            previous,
            done,
        } = self;
        if let Some(previous) = previous {
            let _ = previous.await;
        }
        let paths: Vec<camino::Utf8PathBuf> = snapshot
            .files
            .iter()
            .map(|stamp| camino::Utf8PathBuf::from(&stamp.path))
            .collect();
        let Some(post_stamps) = WorkspaceStartupSnapshot::collect_stamps(fs, &paths).await else {
            return;
        };
        // Abort persistence if any file changed on disk between seed
        // capture and diagnostics settling.
        if post_stamps != snapshot.files {
            return;
        }
        let _ = snapshot
            .save_to(&WorkspaceStartupSnapshot::db_store(), fs)
            .await;
        drop(done);
    }
}

impl LspSessionState {
    /// Reserve write order on the actor. Only the worker waits for the partial save.
    pub(in crate::lsp_sessions) fn startup_write(&mut self) -> Option<StartupWrite> {
        let snapshot = self.take_snapshot_to_persist()?;
        let previous = self.partial_save.take();
        let done = matches!(
            self.server.startup_diagnostics(),
            StartupDiagnostics::Collecting { .. }
        )
        .then(|| {
            let (done, wait) = oneshot::channel();
            self.partial_save = Some(wait);
            done
        });
        Some(StartupWrite {
            snapshot,
            previous,
            done,
        })
    }

    pub(super) fn initialize_diagnostics(&mut self, responses: &mut Vec<Blob>) {
        if self.server.workspace_diagnostics_declined() {
            self.invalidate_startup_snapshot();
        } else {
            if !self.pending_cached_diagnostics.is_empty() {
                let entries = std::mem::take(&mut self.pending_cached_diagnostics);
                let emitted = self.server.seed_cached_workspace_diagnostics(entries);
                responses.extend(
                    emitted
                        .into_iter()
                        .map(|msg| Blob::from(msg.into_json().into_bytes())),
                );
            }
            self.finish_verified_startup();
        }
    }

    /// Publish saved diagnostics once the client enables them. If the file
    /// stamps match, the seed also compares the inputs and paths, to skip the
    /// first sweep.
    pub(crate) fn seed_cached_startup_diagnostics(
        &mut self,
        cached: WorkspaceStartupSnapshot,
        stamps_match: bool,
    ) {
        if !self.seed.is_collecting() || self.server.workspace_diagnostics_declined() {
            return;
        }
        if stamps_match {
            self.server
                .set_startup_diagnostics(StartupDiagnostics::AwaitingSeed {
                    inputs: cached.inputs,
                    paths: cached.files.into_iter().map(|file| file.path).collect(),
                });
        }
        let entries = cached.diagnostics;
        if entries.is_empty() {
            return;
        }
        if self.server.workspace_diagnostics_enabled() {
            self.server.background_wake().notify();
            let emitted = self.server.seed_cached_workspace_diagnostics(entries);
            self.raw_outbox.extend(
                emitted
                    .into_iter()
                    .map(|msg| Blob::from(msg.into_json().into_bytes())),
            );
        } else {
            self.pending_cached_diagnostics = entries;
        }
    }

    /// Skip the first sweep if the saved diagnostics were verified. Call this
    /// after both the seed and `initialize`, which can finish in either order.
    /// Unsaved text prevents this, because it can change the diagnostics of
    /// closed files.
    pub(super) fn finish_verified_startup(&mut self) {
        if self.seed.is_collecting()
            || !self.server.workspace_diagnostics_enabled()
            || !matches!(
                self.server.startup_diagnostics(),
                StartupDiagnostics::Verified
            )
        {
            return;
        }
        if self.has_dirty_overlays() {
            self.server.set_startup_diagnostics(StartupDiagnostics::Off);
        } else {
            self.server.skip_verified_sweep();
        }
    }

    fn has_dirty_overlays(&self) -> bool {
        let analysis = self.server.analysis();
        analysis.open_documents().any(|(uri, _)| {
            let Some(doc) = analysis.document_info(uri) else {
                return false;
            };
            let Some(rel) = analysis.document_path(&self.files.root_uri, uri) else {
                return false;
            };
            analysis
                .saved_project_source(&rel)
                .is_none_or(|saved| doc.text != saved)
        })
    }

    /// The startup snapshot to save, once all diagnostics are up to date.
    ///
    /// Returns `None` while an open document has unsaved edits. Open files are
    /// left out of `files`. Their diagnostics are missing, so the next start
    /// must not skip the sweep because of them.
    fn take_snapshot_to_persist(&mut self) -> Option<WorkspaceStartupSnapshot> {
        let StartupDiagnostics::Collecting { snapshot, .. } = self.server.startup_diagnostics()
        else {
            return None;
        };
        if self.reloading()
            || !self.server.workspace_diagnostics_enabled()
            || self.server.has_deferred_work()
            || self.has_dirty_overlays()
        {
            return None;
        }
        let open_paths = self
            .server
            .analysis()
            .open_documents()
            .filter_map(|(uri, _)| {
                self.server
                    .analysis()
                    .document_path(&self.files.root_uri, uri)
            })
            .filter(|path| {
                snapshot
                    .files
                    .binary_search_by(|stamp| stamp.path.cmp(path))
                    .is_ok()
            })
            .collect();
        self.server.take_startup_snapshot(open_paths)
    }

    pub(super) fn invalidate_startup_snapshot(&mut self) {
        self.server.set_startup_diagnostics(StartupDiagnostics::Off);
        self.pending_cached_diagnostics = Vec::new();
    }

    pub(in crate::lsp_sessions) fn set_seed_snapshot_meta(
        &mut self,
        snapshot: &salp_lsp::WorkspaceSnapshot,
        startup: WorkspaceStartupSnapshot,
    ) {
        if !self.seed.is_collecting() {
            return;
        }
        if self
            .files
            .journal
            .as_ref()
            .is_some_and(|journal| !journal.is_empty())
            || self.server.workspace_diagnostics_declined()
        {
            self.server.set_startup_diagnostics(StartupDiagnostics::Off);
            return;
        }
        if let StartupDiagnostics::AwaitingSeed { inputs, paths } =
            self.server.startup_diagnostics()
        {
            // Both lists are sorted by path.
            if inputs == &startup.inputs
                && paths.len() == snapshot.files.len()
                && paths
                    .iter()
                    .eq(snapshot.files.iter().map(|file| &file.path))
            {
                self.server
                    .set_startup_diagnostics(StartupDiagnostics::Verified);
                return;
            }
        }
        self.server
            .set_startup_diagnostics(if startup.files.is_empty() {
                StartupDiagnostics::Off
            } else {
                StartupDiagnostics::Collecting {
                    snapshot: startup,
                    exported: false,
                }
            });
    }
}

#[cfg(test)]
mod startup_tests {
    use super::*;
    use crate::lsp_sessions::tests::test_snapshot;
    use salp_lsp::Dispatcher;
    use salp_protocol::WorkspaceFileChange as WorkspaceFileChangeDto;
    use serde_json::Value;

    fn snapshot() -> salp_lsp::WorkspaceSnapshot {
        test_snapshot("file:///salp/test", &[("BP/a.json", "{}")])
    }

    fn startup(path: &str) -> WorkspaceStartupSnapshot {
        WorkspaceStartupSnapshot::new(
            "old",
            "inputs".into(),
            vec![salp_workspace::workspace_snapshot::SnapshotFileStamp {
                path: path.into(),
                length: 2,
                version: Some(salp_fs::FileVersion(1)),
            }],
            Vec::new(),
        )
    }

    fn seeded(cached_path: &str) -> LspSessionState {
        let mut state = LspSessionState::new(
            Dispatcher::with_workspace(snapshot()).unwrap(),
            snapshot().root_uri,
        );
        state.seed_cached_startup_diagnostics(startup(cached_path), true);
        state.set_seed_snapshot_meta(&snapshot(), startup("BP/a.json"));
        state
            .install_seed(
                snapshot(),
                salp_lsp::Languages::bundled(),
                Default::default(),
                1,
            )
            .unwrap();
        state
    }

    fn enable_diagnostics(state: &mut LspSessionState) {
        state
            .send_batch(vec![serde_json::json!({
                "jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": {
                    "capabilities": {},
                    "initializationOptions": { "workspaceDiagnostics": true }
                }
            })])
            .unwrap();
    }

    fn settle(state: &mut LspSessionState) -> Vec<Value> {
        let mut responses = Vec::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while state.server.has_deferred_work() && std::time::Instant::now() < deadline {
            responses.extend(state.server.poll_diagnostics(true));
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(!state.server.has_deferred_work());
        responses
    }

    fn two_files() -> (salp_lsp::WorkspaceSnapshot, WorkspaceStartupSnapshot) {
        let project = test_snapshot(
            "file:///salp/test",
            &[("BP/a.json", "{}"), ("BP/b.json", "{")],
        );
        let mut captured = startup("BP/a.json");
        captured
            .files
            .push(salp_workspace::workspace_snapshot::SnapshotFileStamp {
                path: "BP/b.json".into(),
                length: 1,
                version: Some(salp_fs::FileVersion(2)),
            });
        (project, captured)
    }

    #[test]
    fn a_partial_snapshot_becomes_complete_when_the_editor_closes() {
        let (project, captured) = two_files();
        let mut state = LspSessionState::new(
            Dispatcher::with_workspace(project.clone()).unwrap(),
            project.root_uri.clone(),
        );
        state.set_seed_snapshot_meta(&project, captured.clone());
        state
            .install_seed(
                project.clone(),
                salp_lsp::Languages::bundled(),
                Default::default(),
                1,
            )
            .unwrap();
        enable_diagnostics(&mut state);
        let uri = "file:///salp/test/BP/a.json";
        state.send_batch(vec![serde_json::json!({
            "jsonrpc": "2.0", "method": "textDocument/didOpen",
            "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": "{}"}}
        })]).unwrap();
        settle(&mut state);
        let partial_write = state.startup_write().unwrap();
        assert!(partial_write.previous.is_none());
        let partial = partial_write.snapshot;
        assert_eq!(partial.files, captured.files[1..]);
        assert_eq!(partial.diagnostics.len(), 1);
        assert_eq!(partial.diagnostics[0].path, "BP/b.json");
        assert!(state.take_snapshot_to_persist().is_none());
        state
            .send_batch(vec![serde_json::json!({
                "jsonrpc": "2.0", "method": "textDocument/didClose",
                "params": {"textDocument": {"uri": uri}}
            })])
            .unwrap();
        settle(&mut state);
        let full_write = state.startup_write().unwrap();
        assert!(full_write.done.is_none());
        let mut previous = full_write.previous.unwrap();
        assert_eq!(previous.try_recv().unwrap(), None);
        drop(partial_write.done);
        assert!(previous.try_recv().is_err());
        let full = full_write.snapshot;
        assert_eq!(full.files, captured.files);
        assert!(full.diagnostics.contains(&partial.diagnostics[0]));
        assert!(state.take_snapshot_to_persist().is_none());

        let mut next = LspSessionState::new(
            Dispatcher::with_workspace(project.clone()).unwrap(),
            project.root_uri.clone(),
        );
        next.seed_cached_startup_diagnostics(full, true);
        next.set_seed_snapshot_meta(&project, captured);
        assert!(matches!(
            next.server.startup_diagnostics(),
            StartupDiagnostics::Verified
        ));
    }

    #[test]
    fn only_the_first_set_of_open_files_makes_a_partial_snapshot() {
        let (project, captured) = two_files();
        let mut state = LspSessionState::new(
            Dispatcher::with_workspace(project.clone()).unwrap(),
            project.root_uri.clone(),
        );
        state.set_seed_snapshot_meta(&project, captured.clone());
        let languages = salp_lsp::Languages::bundled();
        state
            .install_seed(project, languages, Default::default(), 1)
            .unwrap();
        enable_diagnostics(&mut state);
        let mut snapshot_after = |method: &str, path: &str| {
            // A document with unsaved edits would prevent every snapshot.
            let text = if path == "BP/a.json" { "{}" } else { "{" };
            let document = serde_json::json!({
                "uri": format!("file:///salp/test/{path}"), "languageId": "json", "version": 1, "text": text
            });
            let message = serde_json::json!({
                "jsonrpc": "2.0", "method": method, "params": {"textDocument": document}
            });
            state.send_batch(vec![message]).unwrap();
            settle(&mut state);
            state.take_snapshot_to_persist()
        };
        let (open, close) = ("textDocument/didOpen", "textDocument/didClose");
        let partial = snapshot_after(open, "BP/a.json").unwrap();
        assert_eq!(partial.files, captured.files[1..]);
        for (method, path) in [
            (open, "BP/b.json"),
            (close, "BP/a.json"),
            (open, "BP/a.json"),
            (close, "BP/b.json"),
        ] {
            assert!(snapshot_after(method, path).is_none(), "{method} {path}");
        }
        let full = snapshot_after(close, "BP/a.json").unwrap();
        assert_eq!(full.files, captured.files);
        assert!(snapshot_after(open, "BP/a.json").is_none());
    }

    #[test]
    fn handing_off_a_snapshot_ends_collection_even_after_an_editor_event() {
        let mut state = seeded("BP/old.json");
        enable_diagnostics(&mut state);
        settle(&mut state);
        let snapshot = state.take_snapshot_to_persist().unwrap();
        assert_eq!(snapshot.key, "old");
        assert_eq!(snapshot.files[0].path, "BP/a.json");
        assert!(state.take_snapshot_to_persist().is_none());
        state
            .send_batch(vec![serde_json::json!({
                "jsonrpc": "2.0", "method": "textDocument/didOpen",
                "params": {"textDocument": {
                    "uri": "file:///salp/test/BP/a.json", "languageId": "json",
                    "version": 1, "text": "{}"
                }}
            })])
            .unwrap();
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Off
        ));
    }

    #[test]
    fn verified_membership_skips_only_the_initial_sweep() {
        let mut state = seeded("BP/a.json");
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Verified
        ));
        enable_diagnostics(&mut state);
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Off
        ));
        assert!(state.take_snapshot_to_persist().is_none());
    }

    #[test]
    fn initialize_before_the_scan_still_checks_the_captured_inputs() {
        for inputs in ["inputs", "changed"] {
            let mut state = LspSessionState::new(
                Dispatcher::with_workspace(snapshot()).unwrap(),
                snapshot().root_uri,
            );
            enable_diagnostics(&mut state);
            state.seed_cached_startup_diagnostics(startup("BP/a.json"), true);
            let mut captured = startup("BP/a.json");
            captured.inputs = inputs.into();
            state.set_seed_snapshot_meta(&snapshot(), captured);
            state
                .install_seed(
                    snapshot(),
                    salp_lsp::Languages::bundled(),
                    Default::default(),
                    1,
                )
                .unwrap();
            match state.server.startup_diagnostics() {
                StartupDiagnostics::Off => assert_eq!(inputs, "inputs"),
                StartupDiagnostics::Collecting { .. } => assert_eq!(inputs, "changed"),
                phase => panic!("unexpected phase {phase:?}"),
            }
        }
    }

    #[test]
    fn acquisition_keys_do_not_hold_closed_script_text() {
        let mut state = seeded("BP/a.json");
        let path = "BP/scripts/main.ts";
        let uri = "file:///salp/test/BP/scripts/main.ts";
        state
            .set_snapshot(test_snapshot(
                "file:///salp/test",
                &[(path, "import 'test';")],
            ))
            .unwrap();
        enable_diagnostics(&mut state);
        state
            .send_batch(vec![serde_json::json!({
            "jsonrpc":"2.0","method":"textDocument/didOpen",
            "params":{"textDocument":{"uri":uri,"languageId":"typescript","version":1,
                "text":"import 'test'; const unsaved = 1;"}}})])
            .unwrap();
        state.types.capture_for_test(&mut state.server).unwrap();
        state.send_batch(vec![serde_json::json!({
            "jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}
        })]).unwrap();
        assert!(state.types.current());
        assert!(state.types.holds_digest_only(path));
    }

    #[test]
    fn unsaved_text_during_the_seed_keeps_the_first_diagnostics_sweep() {
        for (text, skipped) in [("{}", true), ("{", false)] {
            let (project, captured) = two_files();
            let mut state = LspSessionState::new(
                Dispatcher::with_workspace(project.clone()).unwrap(),
                project.root_uri.clone(),
            );
            state.seed_cached_startup_diagnostics(captured.clone(), true);
            state.set_seed_snapshot_meta(&project, captured);
            enable_diagnostics(&mut state);
            state
                .send_batch(vec![serde_json::json!({
                    "jsonrpc": "2.0", "method": "textDocument/didOpen",
                    "params": {"textDocument": {
                        "uri": "file:///salp/test/BP/a.json", "languageId": "json",
                        "version": 1, "text": text
                    }}
                })])
                .unwrap();
            state
                .install_seed(
                    project,
                    salp_lsp::Languages::bundled(),
                    Default::default(),
                    1,
                )
                .unwrap();
            assert!(matches!(
                state.server.startup_diagnostics(),
                StartupDiagnostics::Off
            ));
            let closed = settle(&mut state).iter().any(|message| {
                message["method"] == "textDocument/publishDiagnostics"
                    && message["params"]["uri"] == "file:///salp/test/BP/b.json"
            });
            assert_eq!(closed, !skipped, "{text}");
        }
    }

    #[test]
    fn an_edit_before_initialize_keeps_the_first_diagnostics_sweep() {
        let mut state = seeded("BP/a.json");
        state
            .apply_file_change(WorkspaceFileChangeDto {
                path: "BP/a.json".into(),
                source: Some("{".into()),
                revision: None,
            })
            .unwrap();
        enable_diagnostics(&mut state);
        assert!(state.server.workspace_diagnostics_enabled());
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Off
        ));
        assert!(
            state.server.has_deferred_work(),
            "dirty files skipped diagnostics"
        );
    }

    #[test]
    fn replacing_the_workspace_discards_the_seed_stamps() {
        let mut state = seeded("BP/old.json");
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Collecting { .. }
        ));
        let mut replacement = snapshot();
        replacement.files[0].source = "{".into();
        state.set_snapshot(replacement).unwrap();
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Off
        ));
    }
}

use super::*;
use camino::Utf8Path;
use salp_fs::{FsFuture, FsMetadata, MemFs};
use salp_protocol::{SearchDocument, SearchQuery};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

type Gate = (
    tokio::sync::oneshot::Sender<()>,
    tokio::sync::oneshot::Receiver<()>,
);

struct CountingFs {
    inner: MemFs,
    reads: AtomicUsize,
    stamp: AtomicU64,
    metadata_gate: Mutex<Option<Gate>>,
}
impl CountingFs {
    fn new() -> Self {
        Self {
            inner: MemFs::with_files([("BP/a.json", "needle"), ("RP/large.png", "large binary")]),
            reads: AtomicUsize::new(0),
            stamp: AtomicU64::new(1),
            metadata_gate: Mutex::new(None),
        }
    }
}
impl ProjectFs for CountingFs {
    salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        self.inner.read(path)
    }
    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        Box::pin(async move {
            let mut metadata = self.inner.metadata(path).await?;
            let gate = if path == "BP/a.json" {
                self.metadata_gate.lock().unwrap().take()
            } else {
                None
            };
            if let Some((started, release)) = gate {
                let _ = started.send(());
                let _ = release.await;
            }
            let stamp = self.stamp.load(Ordering::SeqCst);
            metadata.modified_ns = (stamp != 0).then_some(u128::from(stamp));
            Ok(metadata)
        })
    }
}

fn request(revision: u64, overlays: Vec<SearchDocument>) -> salp_protocol::SearchSessionRequest {
    salp_protocol::SearchSessionRequest {
        session_id: String::new(),
        supersede: Some(true),
        supersede_generation: None,
        overlays,
        query: SearchQuery {
            pattern: "needle".into(),
            include_globs: vec!["**/*.json".into()],
            ..Default::default()
        },
        live_revision: Some(revision),
    }
}

#[tokio::test]
async fn repeated_queries_reuse_contents_filter_reads_and_keep_overlay_precedence() {
    let fs = Arc::new(CountingFs::new());
    let mut state = SearchState {
        fs: fs.clone(),
        sources: Arc::new(WorkspaceSources::default()),
        revision: None,
    };
    assert_eq!(
        state
            .find(request(1, vec![]), &SearchCancellation::default())
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        fs.reads.load(Ordering::SeqCst),
        1,
        "excluded media must not be read"
    );
    assert_eq!(
        state
            .find(request(1, vec![]), &SearchCancellation::default())
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        fs.reads.load(Ordering::SeqCst),
        1,
        "warm query must reuse text"
    );
    let overlay = SearchDocument {
        path: "BP/a.json".into(),
        source: "no match".into(),
    };
    assert!(state
        .find(request(1, vec![overlay]), &SearchCancellation::default())
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        state
            .find(request(1, vec![]), &SearchCancellation::default())
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(fs.reads.load(Ordering::SeqCst), 1);
    fs.inner
        .remove_file(Utf8Path::new("BP/a.json"))
        .await
        .unwrap();
    fs.inner
        .write(Utf8Path::new("BP/new.json"), b"needle")
        .await
        .unwrap();
    let found = state
        .find(request(1, vec![]), &SearchCancellation::default())
        .await
        .unwrap();
    assert_eq!(found[0].path, "BP/new.json");
    assert_eq!(fs.reads.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn workspace_revisions_and_unknown_timestamps_force_fresh_reads() {
    let fs = Arc::new(CountingFs::new());
    let mut state = SearchState {
        fs: fs.clone(),
        sources: Arc::new(WorkspaceSources::default()),
        revision: None,
    };
    state
        .find(request(1, vec![]), &SearchCancellation::default())
        .await
        .unwrap();
    // Same size and timestamp: the workspace revision still invalidates the cache.
    fs.inner
        .write(Utf8Path::new("BP/a.json"), b"absent")
        .await
        .unwrap();
    assert!(state
        .find(request(2, vec![]), &SearchCancellation::default())
        .await
        .unwrap()
        .is_empty());
    assert_eq!(fs.reads.load(Ordering::SeqCst), 2);
    fs.stamp.store(0, Ordering::SeqCst);
    state
        .find(request(2, vec![]), &SearchCancellation::default())
        .await
        .unwrap();
    state
        .find(request(2, vec![]), &SearchCancellation::default())
        .await
        .unwrap();
    assert_eq!(fs.reads.load(Ordering::SeqCst), 4);
}

#[tokio::test]
async fn search_sessions_reject_late_requests_after_idempotent_close() {
    let service = crate::Service::new(crate::test_support::MemHost::new(&[(
        "BP/a.json",
        "needle",
    )]));
    let opened = handle(
        &service,
        SearchRequest::OpenSession {
            root_path: "project".into(),
        },
    )
    .await
    .unwrap();
    let SearchResponse::SessionOpened { session_id } = opened else {
        panic!("expected session")
    };
    let mut query = request(0, vec![]);
    query.session_id = session_id.clone();
    assert!(matches!(
        handle(&service, SearchRequest::SearchSession(query.clone()))
            .await
            .unwrap(),
        SearchResponse::Matches { .. }
    ));
    for _ in 0..2 {
        handle(
            &service,
            SearchRequest::CloseSession(salp_protocol::SessionIdRequest {
                session_id: session_id.clone(),
            }),
        )
        .await
        .unwrap();
    }
    assert_eq!(
        handle(&service, SearchRequest::SearchSession(query))
            .await
            .unwrap_err()
            .code,
        salp_protocol::ErrorCode::Closed
    );
}

#[tokio::test]
async fn supersession_after_metadata_discards_partial_work_before_reading() {
    let fs = Arc::new(CountingFs::new());
    let (started, entered) = tokio::sync::oneshot::channel();
    let (release, gate) = tokio::sync::oneshot::channel();
    *fs.metadata_gate.lock().unwrap() = Some((started, gate));
    let mut state = SearchState {
        fs: fs.clone(),
        sources: Arc::new(WorkspaceSources::default()),
        revision: None,
    };
    let cancellation = SearchCancellation {
        expected: Some(0),
        ..Default::default()
    };
    let signal = cancellation.signal.clone();
    let (result, ()) = tokio::join!(state.find(request(1, vec![]), &cancellation), async move {
        entered.await.unwrap();
        signal.generation.fetch_add(1, Ordering::Relaxed);
        release.send(()).unwrap();
    });
    assert_eq!(
        result.unwrap_err().code,
        salp_protocol::ErrorCode::Cancelled
    );
    assert_eq!(fs.reads.load(Ordering::SeqCst), 0);
    assert_eq!(
        state
            .find(request(1, vec![]), &SearchCancellation::default())
            .await
            .unwrap()
            .len(),
        1
    );
}

async fn search_session() -> (
    Service<crate::test_support::MemHost>,
    String,
    crate::session_registry::Lease<String, SearchSession>,
) {
    let service = crate::Service::new(crate::test_support::MemHost::new(&[(
        "BP/a.json",
        "needle",
    )]));
    let SearchResponse::SessionOpened { session_id } = handle(
        &service,
        SearchRequest::OpenSession {
            root_path: "project".into(),
        },
    )
    .await
    .unwrap() else {
        panic!("expected session")
    };
    let session = service
        .state
        .searches
        .sessions
        .lease(&session_id)
        .unwrap()
        .unwrap();
    (service, session_id, session)
}

#[cfg(not(target_arch = "wasm32"))]
#[tokio::test]
async fn closing_a_session_interrupts_an_independent_search_waiting_for_metadata() {
    let (service, session_id, session) = search_session().await;
    let fs = Arc::new(CountingFs::new());
    let (started, entered) = tokio::sync::oneshot::channel();
    let (release, gate) = tokio::sync::oneshot::channel();
    *fs.metadata_gate.lock().unwrap() = Some((started, gate));
    session
        .actor
        .call(move |state| Box::pin(async move { state.fs = fs }))
        .await
        .unwrap();
    drop(session);
    let mut query = request(0, vec![]);
    query.session_id = session_id.clone();
    query.supersede = None;
    let search = handle(&service, SearchRequest::SearchSession(query));
    let close = async {
        entered.await.unwrap();
        let close = SearchRequest::CloseSession(salp_protocol::SessionIdRequest { session_id });
        handle(&service, close).await.unwrap();
    };
    let (result, ()) = crate::test_support::within(crate::test_support::PATIENCE, async {
        tokio::join!(search, close)
    })
    .await
    .expect("close waited for the pending read");
    assert!(release.is_closed());
    assert_eq!(
        result.unwrap_err().code,
        salp_protocol::ErrorCode::Cancelled
    );
}

#[tokio::test]
async fn newest_queued_query_completes_and_older_query_reports_cancellation() {
    async fn assert_pending<F: std::future::Future>(mut future: std::pin::Pin<&mut F>) {
        std::future::poll_fn(|cx| {
            assert!(future.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
    }

    let (service, session_id, session) = search_session().await;
    let (release, gate) = tokio::sync::oneshot::channel();
    let mut blocked = Box::pin(session.actor.call(move |_| {
        Box::pin(async move {
            gate.await.unwrap();
        })
    }));
    assert_pending(blocked.as_mut()).await;
    let mut query = request(0, vec![]);
    query.session_id = session_id;
    let mut independent_query = query.clone();
    independent_query.supersede = None;
    let mut independent = Box::pin(handle(
        &service,
        SearchRequest::SearchSession(independent_query),
    ));
    assert_pending(independent.as_mut()).await;
    let mut older = Box::pin(handle(
        &service,
        SearchRequest::SearchSession(query.clone()),
    ));
    assert_pending(older.as_mut()).await;
    let mut newest = Box::pin(handle(&service, SearchRequest::SearchSession(query)));
    assert_pending(newest.as_mut()).await;
    assert_eq!(session.signal.generation.load(Ordering::Relaxed), 2);
    release.send(()).unwrap();
    let (older, newest, blocked, independent) = tokio::join!(older, newest, blocked, independent);
    let SearchResponse::Matches { matches } = independent.unwrap() else {
        panic!("expected independent results")
    };
    let matches = matches.into_matches();
    assert_eq!(matches.len(), 1);
    blocked.unwrap();
    assert_eq!(older.unwrap_err().code, salp_protocol::ErrorCode::Cancelled);
    let SearchResponse::Matches { matches } = newest.unwrap() else {
        panic!("expected matches")
    };
    let matches = matches.into_matches();
    assert_eq!(matches.len(), 1);
}

#[tokio::test]
async fn older_rpc_admission_cannot_cancel_newer_client_intent() {
    use futures_util::FutureExt;
    let (service, session_id, session) = search_session().await;
    let (release, gate) = tokio::sync::oneshot::channel();
    let mut blocked = Box::pin(session.actor.call(move |_| {
        Box::pin(async move {
            gate.await.unwrap();
        })
    }));
    assert!(blocked.as_mut().now_or_never().is_none());

    let mut query = request(0, vec![]);
    query.session_id = session_id;
    query.supersede_generation = Some(2);
    let mut newest = Box::pin(handle(
        &service,
        SearchRequest::SearchSession(query.clone()),
    ));
    assert!(newest.as_mut().now_or_never().is_none());
    // Transport delivery can reverse invocation order. Both stale and duplicate
    // intents must fail before entering the blocked actor or changing its epoch.
    for stale in [1, 2] {
        let mut older = query.clone();
        older.supersede_generation = Some(stale);
        let error = handle(&service, SearchRequest::SearchSession(older))
            .now_or_never()
            .expect("obsolete admission must not queue behind I/O")
            .unwrap_err();
        assert_eq!(error.code, salp_protocol::ErrorCode::Cancelled);
    }
    let mut independent = query.clone();
    independent.supersede = Some(false);
    independent.supersede_generation = Some(999);
    let mut independent = Box::pin(handle(&service, SearchRequest::SearchSession(independent)));
    assert!(independent.as_mut().now_or_never().is_none());
    assert_eq!(session.signal.generation.load(Ordering::Relaxed), 1);
    release.send(()).unwrap();
    let (newest, independent, blocked) = tokio::join!(newest, independent, blocked);
    for result in [newest, independent] {
        let SearchResponse::Matches { matches } = result.unwrap() else {
            panic!("expected complete matches")
        };
        let matches = matches.into_matches();
        assert_eq!(matches.len(), 1);
    }
    blocked.unwrap();
    // The independent query's large generation must not poison future intents.
    query.supersede_generation = Some(3);
    assert!(
        matches!(handle(&service, SearchRequest::SearchSession(query)).await.unwrap(),
        SearchResponse::Matches { matches } if matches.len() == 1)
    );
}

#[tokio::test]
async fn browser_root_replacements_do_not_share_retained_saved_sources() {
    async fn open(service: &Service<crate::BrowserHost>) -> String {
        let SearchResponse::SessionOpened { session_id } = handle(
            service,
            SearchRequest::OpenSession {
                root_path: "project".into(),
            },
        )
        .await
        .unwrap() else {
            panic!("expected session");
        };
        session_id
    }
    async fn matches(service: &Service<crate::BrowserHost>, session_id: &str) -> usize {
        let mut query = request(0, vec![]);
        query.session_id = session_id.into();
        let SearchResponse::Matches { matches } =
            handle(service, SearchRequest::SearchSession(query))
                .await
                .unwrap()
        else {
            panic!("expected matches");
        };
        matches.len()
    }

    let original_fs = Arc::new(CountingFs::new());
    let service = Service::new(crate::BrowserHost::new(|| 0));
    service.host().register_root("project", original_fs.clone());
    let original = open(&service).await;
    assert_eq!(matches(&service, &original).await, 1);

    // The replacement has the same path, length and known modification stamp.
    let replacement_fs = Arc::new(CountingFs::new());
    replacement_fs
        .inner
        .write(Utf8Path::new("BP/a.json"), b"absent")
        .await
        .unwrap();
    service
        .host()
        .register_root("project", replacement_fs.clone());
    let replacement = open(&service).await;
    assert_eq!(matches(&service, &replacement).await, 0);
    assert_eq!(matches(&service, &original).await, 1);
    assert_eq!(original_fs.reads.load(Ordering::SeqCst), 1);
    assert_eq!(replacement_fs.reads.load(Ordering::SeqCst), 1);

    service.host().unregister_root("project");
    service.host().register_root("project", original_fs);
    let reopened = open(&service).await;
    assert_eq!(matches(&service, &reopened).await, 1);
    assert_eq!(matches(&service, &replacement).await, 0);
    for session_id in [original, replacement, reopened] {
        handle(
            &service,
            SearchRequest::CloseSession(salp_protocol::SessionIdRequest { session_id }),
        )
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn retained_searches_follow_the_ignore_file() {
    let service = Service::new(crate::BrowserHost::new(|| 0));
    let fs = Arc::new(MemFs::with_files([
        ("BP/a.json", "needle"),
        (".gitignore", "BP/a.json\n"),
    ]));
    service.host().register_root("project", fs.clone());
    let SearchResponse::SessionOpened { session_id } = handle(
        &service,
        SearchRequest::OpenSession {
            root_path: "project".into(),
        },
    )
    .await
    .unwrap() else {
        panic!("expected session");
    };
    for (ignored, expected) in [("BP/a.json\n", 0), ("\n", 1), ("BP/a.json\n", 0)] {
        fs.write(Utf8Path::new(".gitignore"), ignored.as_bytes())
            .await
            .unwrap();
        let overlay = SearchDocument {
            path: "BP/a.json".into(),
            source: "needle".into(),
        };
        for overlays in [vec![], vec![overlay]] {
            let mut query = request(0, overlays);
            query.session_id = session_id.clone();
            let SearchResponse::Matches { matches } =
                handle(&service, SearchRequest::SearchSession(query))
                    .await
                    .unwrap()
            else {
                panic!("expected matches");
            };
            assert_eq!(matches.len(), expected, "{ignored:?}: {matches:?}");
        }
    }
}

const PROFILE: &str = r#"{"name":"demo","packs":{"behavior":"BP"},"salp":{"profiles":{"release":{"target":"Custom/Release","packFolder":"[pack]_release"}}}}"#;

#[tokio::test]
async fn deleting_the_saved_config_refreshes_a_warm_search() {
    let fs = Arc::new(MemFs::with_files([
        ("config.json", PROFILE),
        ("Custom/Release/BP_release/a.json", "needle"),
    ]));
    let sources = Arc::new(WorkspaceSources::default());
    let config = Utf8Path::new("config.json");
    sources.set_saved(config.into(), Some(PROFILE.to_owned().into()));
    sources.set_config_from_source(
        config,
        PROFILE,
        salp_project_config::parse_project_config(PROFILE).unwrap(),
    );
    let mut warm = SearchState {
        fs: fs.clone(),
        sources,
        revision: None,
    };
    let cancel = SearchCancellation::default();
    assert!(warm
        .find(request(0, vec![]), &cancel)
        .await
        .unwrap()
        .is_empty());
    fs.remove_file(config).await.unwrap();
    let mut fresh = SearchState {
        fs,
        sources: Arc::default(),
        revision: None,
    };
    let expected = fresh.find(request(1, vec![]), &cancel).await.unwrap();
    assert_eq!(expected.len(), 1);
    assert_eq!(
        warm.find(request(1, vec![]), &cancel).await.unwrap(),
        expected
    );
}

#[tokio::test]
async fn virtual_output_listing_spelling_does_not_expose_generated_files() {
    let generated = "custom/release/bp_release/a.json";
    for (fs, expected) in [
        (
            Arc::new(salp_fs::CaselessFs::default()) as Arc<dyn ProjectFs>,
            0,
        ),
        (Arc::new(MemFs::default()), 1),
    ] {
        fs.write(Utf8Path::new("config.json"), PROFILE.as_bytes())
            .await
            .unwrap();
        fs.write(Utf8Path::new(generated), b"needle").await.unwrap();
        let mut state = SearchState {
            fs,
            sources: Arc::default(),
            revision: None,
        };
        let overlay = SearchDocument {
            path: generated.into(),
            source: "needle".into(),
        };
        for overlays in [vec![], vec![overlay]] {
            let found = state
                .find(request(0, overlays), &SearchCancellation::default())
                .await
                .unwrap();
            assert_eq!(found.len(), expected, "{found:?}");
        }
    }
}

#[tokio::test]
async fn a_fresh_search_excludes_configured_build_outputs() {
    let service = Service::new(crate::test_support::MemHost::new(&[
        (
            "config.json",
            r#"{"name":"demo","packs":{"behavior":"BP"},"salp":{"profiles":{"release":{"target":"custom/release","packFolder":"[pack]_release"}}}}"#,
        ),
        ("BP/a.json", "needle"),
        ("custom/release/BP_release/a.json", "needle"),
    ]));
    let SearchResponse::SessionOpened { session_id } = handle(
        &service,
        SearchRequest::OpenSession {
            root_path: "/project".into(),
        },
    )
    .await
    .unwrap() else {
        panic!("expected session");
    };
    let mut query = request(0, vec![]);
    query.session_id = session_id;
    let SearchResponse::Matches { matches } = handle(&service, SearchRequest::SearchSession(query))
        .await
        .unwrap()
    else {
        panic!("expected matches");
    };
    assert_eq!(matches.paths, ["BP/a.json"]);
}

#[tokio::test]
async fn unsaved_documents_follow_project_exclusions_without_needing_a_file_on_disk() {
    let mut state = SearchState {
        fs: Arc::new(MemFs::with_files([(".gitignore", "BP/ignored/\n")])),
        sources: Arc::default(),
        revision: None,
    };
    let overlays = [
        "BP/salp/target/new.json",
        "./BP/ignored/new.json",
        "target/new.json",
        "salp/new.json",
        "BP/.git/new.json",
        "BP/node_modules/new.json",
    ]
    .map(|path| SearchDocument {
        path: path.into(),
        source: "needle".into(),
    });
    let found = state
        .find(request(0, overlays.into()), &SearchCancellation::default())
        .await
        .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, "BP/salp/target/new.json");
}

#[tokio::test]
async fn a_saved_compiler_change_affects_search_with_a_retained_config() {
    let fs = Arc::new(MemFs::with_files([
        (
            "config.json",
            r#"{"name":"demo","packs":{},"compiler":{"plugins":[]}}"#,
        ),
        ("builds/pack/a.json", "needle"),
    ]));
    let sources = Arc::new(WorkspaceSources::default());
    sources.set_config(
        salp_project_config::parse_project_config(r#"{"name":"demo","packs":{}}"#).unwrap(),
    );
    let mut state = SearchState {
        fs,
        sources,
        revision: None,
    };
    let mut query = request(0, vec![]);
    query.query.include_globs = vec!["builds/**/*.json".into()];
    assert!(state
        .find(query, &SearchCancellation::default())
        .await
        .unwrap()
        .is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn a_watched_output_link_changes_which_files_are_sources() {
    for (link, folder) in [
        ("target", "generated"),
        ("Custom", "generated/Release/BP_release"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("config.json"), PROFILE).unwrap();
        std::fs::create_dir_all(root.join(folder)).unwrap();
        std::fs::write(root.join(folder).join("a.json"), "needle").unwrap();
        let mut state = SearchState {
            fs: Arc::new(salp_fs::NativeFs::new(root)),
            sources: Arc::default(),
            revision: None,
        };
        let _watch = salp_workspace::SourceWatch::new(state.sources.clone());
        let cancel = SearchCancellation::default();
        assert_eq!(
            state.find(request(0, vec![]), &cancel).await.unwrap().len(),
            1
        );
        std::os::unix::fs::symlink("generated", root.join(link)).unwrap();
        state.sources.watched_change(Utf8Path::new(link));
        assert!(
            state
                .find(request(0, vec![]), &cancel)
                .await
                .unwrap()
                .is_empty(),
            "{link}"
        );
        std::fs::remove_file(root.join(link)).unwrap();
        state.sources.watched_change(Utf8Path::new(link));
        assert_eq!(
            state.find(request(0, vec![]), &cancel).await.unwrap().len(),
            1
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_new_document_under_an_alias_to_build_output_is_excluded_before_save() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("target/generated")).unwrap();
    std::fs::create_dir(dir.path().join("BP")).unwrap();
    std::os::unix::fs::symlink("../target/generated", dir.path().join("BP/output")).unwrap();
    let external = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(external.path(), dir.path().join("BP/external")).unwrap();
    std::fs::create_dir(dir.path().join("generated")).unwrap();
    std::os::unix::fs::symlink("generated", dir.path().join("out")).unwrap();
    std::fs::write(dir.path().join("config.json"),
        r#"{"name":"demo","packs":{"behavior":"BP"},"salp":{"profiles":{"release":{"target":"out/release","packFolder":"[pack]_release"}}}}"#).unwrap();
    let mut state = SearchState {
        fs: Arc::new(salp_fs::NativeFs::new(dir.path())),
        sources: Arc::default(),
        revision: None,
    };
    let overlays = [
        "BP/output/new/a.json",
        "generated/release/BP_release/a.json",
        "BP/new/a.json",
    ]
    .map(|path| SearchDocument {
        path: path.into(),
        source: "needle".into(),
    });
    let found = state
        .find(request(0, overlays.into()), &SearchCancellation::default())
        .await
        .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, "BP/new/a.json");

    let alias = SearchDocument {
        path: "generated/RELEASE/BP_release/new.json".into(),
        source: "needle".into(),
    };
    let found = state
        .find(request(0, vec![alias]), &SearchCancellation::default())
        .await
        .unwrap();
    assert_eq!(found.is_empty(), dir.path().join("GENERATED").is_dir());

    let linked = SearchDocument {
        path: "BP/external/new.json".into(),
        source: "needle".into(),
    };
    let found = state
        .find(request(0, vec![linked]), &SearchCancellation::default())
        .await
        .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, "BP/external/new.json");

    let draft = Arc::new(salp_workspace::DraftFs::new(state.fs, "draft"));
    draft.create("Test", None).await.unwrap();
    let path = "BP/output/draft.json";
    draft.write(Utf8Path::new(path), b"needle").await.unwrap();
    state.fs = draft;
    let overlay = SearchDocument {
        path: path.into(),
        source: "needle".into(),
    };
    for overlays in [vec![], vec![overlay]] {
        assert!(state
            .find(request(1, overlays), &SearchCancellation::default())
            .await
            .unwrap()
            .is_empty());
    }
}

#[tokio::test]
async fn ascii_case_insensitivity_does_not_merge_distinct_output_and_source_paths() {
    struct AsciiFs(MemFs);
    impl ProjectFs for AsciiFs {
        salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, read_dir, is_dir);
        fn case_insensitive(&self) -> FsFuture<'_, bool> {
            Box::pin(async { Ok(true) })
        }
    }
    let saved = r#"{"name":"demo","packs":{"behavior":"BP"},"salp":{"profiles":{"release":{"target":"generated/SS","packFolder":"[pack]_release"}}}}"#;
    let generated = "generated/ss/BP_release/a.json";
    let fs = AsciiFs(MemFs::with_files([
        ("config.json", saved),
        (generated, "needle"),
    ]));
    let config = salp_project_config::parse_project_config(saved).unwrap();
    let excluded = salp_workspace::SourceExclusions::new(&fs, Some(&config)).await;
    assert!(
        !excluded
            .contains_overlay(&fs, Utf8Path::new("generated/ß/BP_release/new.json"))
            .await
    );
    assert!(
        excluded
            .contains_overlay(&fs, Utf8Path::new("generated/ss/BP_release/new.json"))
            .await
    );
    let mut state = SearchState {
        fs: Arc::new(fs),
        sources: Arc::default(),
        revision: None,
    };
    let overlay = SearchDocument {
        path: generated.into(),
        source: "needle".into(),
    };
    for overlays in [vec![], vec![overlay]] {
        assert!(state
            .find(request(1, overlays), &SearchCancellation::default())
            .await
            .unwrap()
            .is_empty());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn missing_output_roots_follow_the_volume_case_rules() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("generated")).unwrap();
    std::os::unix::fs::symlink(".", dir.path().join("alias")).unwrap();
    let config = salp_project_config::parse_project_config(
        r#"{"name":"demo","packs":{"behavior":"BP"},"salp":{"profiles":{"release":{"target":"generated/Änderungen","packFolder":"[pack]_release"}}}}"#,
    ).unwrap();
    let fs = &salp_fs::NativeFs::new(dir.path());
    let excluded = salp_workspace::SourceExclusions::new(fs, Some(&config)).await;
    assert_eq!(
        excluded
            .contains_overlay(
                fs,
                Utf8Path::new("generated/änderungen/BP_release/new.json")
            )
            .await,
        dir.path().join("GENERATED").is_dir()
    );
    let draft = Arc::new(salp_workspace::DraftFs::new(
        Arc::new(salp_fs::NativeFs::new(dir.path())),
        "draft",
    ));
    draft.create("Test", None).await.unwrap();
    let path = Utf8Path::new("generated/änderungen/BP_release/new.json");
    assert_eq!(
        excluded.contains_overlay(draft.as_ref(), path).await,
        dir.path().join("GENERATED").is_dir()
    );
    draft.write(path, b"needle").await.unwrap();
    let walk = draft
        .walk_files_with_identity(Utf8Path::new(""), &[])
        .await
        .unwrap();
    let file = walk.files.iter().find(|file| file.path == path).unwrap();
    assert_eq!(
        excluded.contains_search_file(
            file,
            draft
                .case_insensitive()
                .await
                .unwrap()
                .then_some(draft.as_ref())
        ),
        dir.path().join("GENERATED").is_dir()
    );
    let config = salp_project_config::parse_project_config(
        r#"{"name":"demo","packs":{"behavior":"BP"},"salp":{"profiles":{"release":{"target":"alias/release","packFolder":"[pack]_release"}}}}"#,
    ).unwrap();
    let excluded = salp_workspace::SourceExclusions::new(fs, Some(&config)).await;
    assert!(
        excluded
            .contains_overlay(fs, Utf8Path::new("release/BP_release/new.json"))
            .await
    );
    let excluded = salp_workspace::SourceExclusions::new(fs, None).await;
    assert_eq!(
        excluded
            .contains_overlay(fs, Utf8Path::new("alias/TARGET/new.json"))
            .await,
        dir.path().join("GENERATED").is_dir()
    );
}

#[tokio::test]
async fn supersession_stops_discovery_before_the_next_directory() {
    struct SupersedingFs(MemFs, Arc<SearchSignal>);
    impl ProjectFs for SupersedingFs {
        salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir);
        fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<salp_fs::DirEntry>> {
            Box::pin(async move {
                assert_ne!(path, "BP", "continued into a child after cancellation");
                self.1.generation.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
                self.0.read_dir(path).await
            })
        }
    }
    let cancellation = SearchCancellation {
        expected: Some(0),
        ..Default::default()
    };
    let mut state = SearchState {
        fs: Arc::new(SupersedingFs(
            MemFs::with_files([("BP/file.json", "needle")]),
            cancellation.signal.clone(),
        )),
        sources: Arc::default(),
        revision: None,
    };
    let error = state
        .find(request(0, vec![]), &cancellation)
        .await
        .unwrap_err();
    assert_eq!(error.code, salp_protocol::ErrorCode::Cancelled);
}

#[tokio::test]
async fn supersession_stops_an_unsaved_path_before_its_next_ancestor() {
    struct SupersedingFs(MemFs, Arc<SearchSignal>);
    impl ProjectFs for SupersedingFs {
        salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);
        fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, camino::Utf8PathBuf> {
            Box::pin(async move {
                assert_ne!(
                    path, "BP/new",
                    "an obsolete request continued resolving ancestors"
                );
                if path == "BP/new/file.json" {
                    self.1.generation.fetch_add(1, Ordering::Relaxed);
                    tokio::task::yield_now().await;
                    return Err(FsError::NotFound { path: path.into() });
                }
                Ok(path.into())
            })
        }
    }
    let cancellation = SearchCancellation {
        expected: Some(0),
        ..Default::default()
    };
    let mut state = SearchState {
        fs: Arc::new(SupersedingFs(MemFs::default(), cancellation.signal.clone())),
        sources: Arc::default(),
        revision: None,
    };
    let overlay = SearchDocument {
        path: "BP/new/file.json".into(),
        source: "needle".into(),
    };
    let error = state
        .find(request(0, vec![overlay]), &cancellation)
        .await
        .unwrap_err();
    assert_eq!(error.code, salp_protocol::ErrorCode::Cancelled);
}

#[tokio::test]
async fn media_is_neither_read_nor_held() {
    let fs = Arc::new(CountingFs::new());
    for path in ["RP/a.OGG", "RP/model.bbmodel", "build.mcaddon"] {
        let path = Utf8Path::new(path);
        fs.inner.write(path, b"needle").await.unwrap();
    }
    let sources = Arc::new(WorkspaceSources::default());
    let mut state = SearchState {
        fs: fs.clone(),
        sources: sources.clone(),
        revision: None,
    };
    let mut query = request(1, vec![]);
    query.query.include_globs.clear();
    let found = state.find(query, &SearchCancellation::default()).await;
    let paths: Vec<_> = found.unwrap().into_iter().map(|found| found.path).collect();
    // A Blockbench model is an asset, but its text is searched.
    assert_eq!(paths, ["BP/a.json", "RP/model.bbmodel"]);
    assert_eq!(fs.reads.load(Ordering::SeqCst), 2);
    assert_eq!(sources.snapshot(None).len(), 2);
}

/// Counts every question it is asked.
struct AskedFs {
    inner: MemFs,
    resolutions: AtomicUsize,
    calls: AtomicUsize,
    reads: AtomicUsize,
    listing_gate: Mutex<Option<Gate>>,
    during_read: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl AskedFs {
    fn new(files: &[(&str, &str)]) -> Arc<Self> {
        Arc::new(Self {
            inner: MemFs::with_files(files.iter().copied()),
            resolutions: AtomicUsize::new(0),
            calls: AtomicUsize::new(0),
            reads: AtomicUsize::new(0),
            listing_gate: Mutex::default(),
            during_read: Mutex::default(),
        })
    }

    fn ask(&self) -> &MemFs {
        self.calls.fetch_add(1, Ordering::SeqCst);
        &self.inner
    }

    async fn put(&self, path: &str, text: &str) {
        let path = Utf8Path::new(path);
        self.inner.write(path, text.as_bytes()).await.unwrap();
    }
}

impl ProjectFs for AskedFs {
    salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all);

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        Box::pin(async move {
            self.reads.fetch_add(1, Ordering::SeqCst);
            let bytes = self.ask().read(path).await;
            if path != "config.json" && path != ".gitignore" {
                if let Some(change) = self.during_read.lock().unwrap().take() {
                    change();
                }
            }
            bytes
        })
    }
    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        Box::pin(async move {
            let mut metadata = self.ask().metadata(path).await?;
            // As if every edit fell into one tick of the clock.
            metadata.modified_ns = Some(1);
            Ok(metadata)
        })
    }
    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.ask().exists(path)
    }
    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.ask().is_dir(path)
    }
    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<salp_fs::DirEntry>> {
        Box::pin(async move {
            let entries = self.ask().read_dir(path).await?;
            if path == "BP" {
                let gate = self.listing_gate.lock().unwrap().take();
                if let Some((listed, resume)) = gate {
                    listed.send(()).unwrap();
                    resume.await.unwrap();
                }
            }
            Ok(entries)
        })
    }
    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, camino::Utf8PathBuf> {
        self.resolutions.fetch_add(1, Ordering::SeqCst);
        self.ask().canonicalize(path)
    }
    fn case_insensitive(&self) -> FsFuture<'_, bool> {
        self.ask().case_insensitive()
    }
}

struct Watched {
    fs: Arc<AskedFs>,
    state: SearchState,
    watch: Option<salp_workspace::SourceWatch>,
}

impl Watched {
    fn new(files: &[(&str, &str)]) -> Self {
        let fs = AskedFs::new(files);
        let sources = Arc::new(WorkspaceSources::default());
        Self {
            fs: fs.clone(),
            watch: Some(salp_workspace::SourceWatch::new(sources.clone())),
            state: SearchState {
                fs,
                sources,
                revision: None,
            },
        }
    }

    /// What the search finds, how many calls it made, and how many reads.
    async fn find(&mut self, include: &str, overlays: Vec<SearchDocument>) -> Asked {
        let mut query = request(0, overlays);
        query.query.include_globs = vec![include.into()];
        self.fs.calls.store(0, Ordering::SeqCst);
        self.fs.reads.store(0, Ordering::SeqCst);
        let cancel = SearchCancellation::default();
        let matches = self.state.find(query, &cancel).await.unwrap();
        Asked {
            paths: matches.into_iter().map(|found| found.path).collect(),
            calls: self.fs.calls.load(Ordering::SeqCst),
            reads: self.fs.reads.load(Ordering::SeqCst),
        }
    }

    async fn all(&mut self) -> Asked {
        self.find("**", vec![]).await
    }

    fn saw(&self, path: &str) {
        self.state.sources.watched_change(Utf8Path::new(path));
    }
}

struct Asked {
    paths: Vec<String>,
    calls: usize,
    reads: usize,
}

const WATCHED: &[(&str, &str)] = &[
    ("BP/a.json", "needle"),
    ("BP/b.json", "nothing"),
    ("BP/sub/c.json", "needle"),
    ("RP/d.txt", "needle"),
    ("RP/large.png", "needle"),
    ("target/out.json", "needle"),
];

#[tokio::test]
async fn a_watched_project_is_searched_again_without_any_call() {
    let mut project = Watched::new(WATCHED);
    let first = project.all().await;
    assert_eq!(first.paths, ["BP/a.json", "BP/sub/c.json", "RP/d.txt"]);
    assert!(first.calls > 0);
    let second = project.all().await;
    assert_eq!((second.paths, second.calls), (first.paths, 0));
    let narrow = project.find("BP/*.json", vec![]).await;
    assert_eq!(narrow.calls, 0);
    // Open documents of known files need no look at the disk either.
    let overlay = |path: &str, source: &str| SearchDocument {
        path: path.into(),
        source: source.into(),
    };
    let edited = vec![overlay("BP/a.json", "gone"), overlay("BP/b.json", "needle")];
    let edited = project.find("**", edited).await;
    assert_eq!(edited.paths, ["BP/b.json", "BP/sub/c.json", "RP/d.txt"]);
    assert_eq!(edited.calls, 0);
    // One that is not saved yet does, to respect the exclusions.
    let unsaved = vec![
        overlay("BP/new.json", "needle"),
        overlay("target/new.json", "needle"),
    ];
    let unsaved = project.find("**/*.json", unsaved).await;
    assert_eq!(unsaved.paths, ["BP/a.json", "BP/new.json", "BP/sub/c.json"]);

    // Other consumers of the root may hold files a search must not show.
    let excluded = Utf8Path::new("target/out.json");
    let sources = project.state.sources.clone();
    sources
        .read_shared(project.fs.as_ref(), excluded)
        .await
        .unwrap();
    assert_eq!(project.all().await.paths.len(), 3);

    project.watch = None;
    assert!(project.all().await.calls > 0);
    assert!(project.all().await.calls > 0, "nobody reports changes");
}

#[tokio::test]
async fn files_a_first_search_left_out_are_read_when_needed() {
    let mut project = Watched::new(WATCHED);
    let first = project.find("RP/**", vec![]).await;
    assert_eq!((first.paths, first.reads), (vec!["RP/d.txt".into()], 1));
    let next = project.all().await;
    assert_eq!(next.paths, ["BP/a.json", "BP/sub/c.json", "RP/d.txt"]);
    assert_eq!(next.reads, 3);
    assert_eq!(project.all().await.calls, 0);
}

#[tokio::test]
async fn watched_files_wait_for_a_query_that_needs_the_saved_text() {
    let mut project = Watched::new(&[("BP/a.json", "needle")]);
    project.find("BP/**", vec![]).await;
    project.fs.put("RP/private.txt", "needle").await;
    project.saw("RP/private.txt");
    let narrow = project.find("BP/**", vec![]).await;
    assert_eq!(narrow.reads, 0);
    assert_eq!(project.find("BP/**", vec![]).await.calls, 0);

    let overlay = || SearchDocument {
        path: "./RP/private.txt".into(),
        source: "absent".into(),
    };
    let edited = project.find("**", vec![overlay()]).await;
    assert_eq!(edited.paths, ["BP/a.json"]);
    assert_eq!(edited.calls, 0);
    let saved = project.all().await;
    assert_eq!(saved.paths, ["BP/a.json", "RP/private.txt"]);
    assert_eq!(saved.reads, 1);

    project.fs.put("RP/private.txt", "absent").await;
    project.saw("RP/private.txt");
    assert_eq!(project.find("**", vec![overlay()]).await.reads, 0);
    assert_eq!(project.find("**", vec![overlay()]).await.calls, 0);
    let saved = project.all().await;
    assert_eq!(saved.paths, ["BP/a.json"]);
    assert_eq!(saved.reads, 1);
}

#[tokio::test]
async fn watched_changes_reach_the_next_search() {
    let mut project = Watched::new(WATCHED);
    project.all().await;
    // The same length and timestamp.
    project.fs.put("BP/a.json", "absent").await;
    project.saw("BP/a.json");
    project.fs.resolutions.store(0, Ordering::SeqCst);
    let edited = project.all().await;
    assert_eq!(project.fs.resolutions.load(Ordering::SeqCst), 1);
    assert_eq!(edited.paths, ["BP/sub/c.json", "RP/d.txt"]);
    assert_eq!(edited.reads, 1);
    assert_eq!(project.all().await.calls, 0);

    let file = Utf8Path::new("RP/d.txt");
    project.fs.inner.remove_file(file).await.unwrap();
    project.saw("RP/d.txt");
    assert_eq!(project.all().await.paths, ["BP/sub/c.json"]);
    assert_eq!(project.all().await.calls, 0);

    // One event for a whole folder, even when the search is for files in it.
    let folder = Utf8Path::new("BP/sub");
    project.fs.inner.remove_dir_all(folder).await.unwrap();
    project.saw("BP/sub");
    assert!(project.find("BP/**/*.json", vec![]).await.paths.is_empty());
    project.fs.put("BP/moved/e.json", "needle").await;
    project.saw("BP/moved");
    let moved = project.find("BP/**/*.json", vec![]).await;
    assert_eq!(moved.paths, ["BP/moved/e.json"]);

    project.fs.put("BP/new.json", "needle").await;
    project.fs.put("BP/new.png", "needle").await;
    project.fs.put("target/new.json", "needle").await;
    for path in ["BP/new.json", "BP/new.png", "target/new.json"] {
        project.saw(path);
    }
    let created = project.all().await;
    assert_eq!(created.paths, ["BP/moved/e.json", "BP/new.json"]);
    assert_eq!(project.all().await.calls, 0);

    project.fs.put(".gitignore", "BP/moved\n").await;
    project.saw(".gitignore");
    assert_eq!(project.all().await.paths, ["BP/new.json"]);
    assert_eq!(project.all().await.calls, 0);
}

#[tokio::test]
async fn a_file_in_place_of_a_folder_hides_what_the_folder_had() {
    // The first search leaves the folder's file unread.
    for first in ["RP/**", "**"] {
        let mut project = Watched::new(WATCHED);
        project.find(first, vec![]).await;
        let folder = Utf8Path::new("BP/sub");
        project.fs.inner.remove_dir_all(folder).await.unwrap();
        project.fs.put("BP/sub", "needle").await;
        project.saw("BP/sub");
        let found = project.all().await;
        assert_eq!(found.paths, ["BP/a.json", "BP/sub", "RP/d.txt"], "{first}");
        assert_eq!(project.all().await.calls, 0);
    }
}

#[tokio::test]
async fn lost_events_cost_one_walk() {
    let mut project = Watched::new(WATCHED);
    project.all().await;
    project.fs.put("BP/new.json", "needle").await;
    assert_eq!(project.all().await.paths.len(), 3, "nobody told");
    // What was told before the loss still counts.
    project.fs.put("BP/a.json", "absent").await;
    project.saw("BP/a.json");
    project.state.sources.watched_loss();
    let walked = project.all().await;
    assert_eq!(walked.paths, ["BP/new.json", "BP/sub/c.json", "RP/d.txt"]);
    assert_eq!(project.all().await.calls, 0);
    // More changes than are worth looking at one by one.
    for index in 0..3000 {
        project.saw(&format!("BP/{index}.json"));
    }
    let walked = project.all().await;
    assert_eq!(walked.paths.len(), 3);
    assert!(walked.calls < 100);
    assert_eq!(project.all().await.calls, 0);
}

#[tokio::test]
async fn an_older_walk_cannot_remove_a_file_another_search_found() {
    let mut project = Watched::new(&[("BP/a.json", "needle")]);
    let mut older = SearchState {
        fs: project.fs.clone(),
        sources: project.state.sources.clone(),
        revision: None,
    };
    let (listed, ready) = tokio::sync::oneshot::channel();
    let (release, resume) = tokio::sync::oneshot::channel();
    *project.fs.listing_gate.lock().unwrap() = Some((listed, resume));
    let cancel = SearchCancellation::default();
    let (first, ()) = tokio::join!(older.find(request(0, vec![]), &cancel), async {
        ready.await.unwrap();
        project.fs.put("BP/new.json", "needle").await;
        project.saw("BP/new.json");
        assert_eq!(project.all().await.paths, ["BP/a.json", "BP/new.json"]);
        release.send(()).unwrap();
    });
    assert_eq!(first.unwrap().len(), 1);
    let again = project.all().await;
    assert_eq!(again.paths, ["BP/a.json", "BP/new.json"]);
    assert_eq!(again.calls, 0);
}

#[tokio::test]
async fn a_change_to_an_output_root_during_discovery_costs_one_more_walk() {
    let mut project = Watched::new(&[("BP/a.json", "needle")]);
    let sources = project.state.sources.clone();
    *project.fs.during_read.lock().unwrap() = Some(Box::new(move || {
        sources.watched_change(Utf8Path::new("target"));
    }));
    project.all().await;
    assert!(project.all().await.calls > 0);
    project.saw("target/out.json");
    assert_eq!(project.all().await.calls, 0);
}

#[tokio::test]
async fn changes_during_the_walk_are_not_lost() {
    for lost in [false, true] {
        let mut project = Watched::new(&[("BP/a.json", "needle")]);
        let (fs, sources) = (project.fs.clone(), project.state.sources.clone());
        *project.fs.during_read.lock().unwrap() = Some(Box::new(move || {
            use futures_util::FutureExt;
            let path = Utf8Path::new("BP/a.json");
            let written = fs.inner.write(path, b"absent").now_or_never();
            written.expect("memory is written at once").unwrap();
            if lost {
                sources.watched_loss();
            } else {
                sources.watched_change(path);
            }
        }));
        assert_eq!(project.all().await.paths.len(), 1);
        // A lost edit within one tick of the clock can't be found by itself.
        if lost {
            project.state.sources.invalidate(Utf8Path::new(""));
        }
        assert!(project.all().await.paths.is_empty());
        assert_eq!(project.all().await.calls, 0);
    }
}

#[tokio::test]
async fn watched_searches_find_what_fresh_ones_do_after_random_changes() {
    let mut project = Watched::new(WATCHED);
    let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
    let mut below = |end: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed >> 20) as usize % end
    };
    let mut free = 0;
    for step in 0..1500 {
        for _ in 0..below(4) {
            let folder = ["BP", "BP/sub", "RP", "target", "BP/sub/deep"][below(5)];
            let path = format!("{folder}/{}.{}", below(6), ["json", "png"][below(2)]);
            let inner = &project.fs.inner;
            match below(12) {
                0 => {
                    let _ = inner.remove_dir_all(Utf8Path::new(folder)).await;
                    project.saw(folder);
                }
                1 => {
                    let ignored = ["", "RP\n", "*.json\n", "BP/sub\n"][below(4)];
                    project.fs.put(".gitignore", ignored).await;
                    project.saw(".gitignore");
                }
                2 => project.state.sources.watched_loss(),
                3..6 => {
                    let _ = inner.remove_file(Utf8Path::new(&path)).await;
                    project.saw(&path);
                }
                6 => {
                    // The build or an editor reads it before the search does.
                    let sources = project.state.sources.clone();
                    let _ = sources
                        .read_shared(project.fs.as_ref(), Utf8Path::new(&path))
                        .await;
                }
                _ => {
                    let text = ["needle", "absent"][below(2)];
                    project.fs.put(&path, text).await;
                    project.saw(&path);
                }
            }
        }
        let include = ["**", "BP/**", "**/*.json"][below(3)];
        let mut fresh = Watched::new(&[]);
        fresh.fs = project.fs.clone();
        fresh.state.fs = project.fs.clone();
        let expected = fresh.find(include, vec![]).await.paths;
        let found = project.find(include, vec![]).await;
        assert_eq!(found.paths, expected, "step {step}, {include}");
        free += usize::from(found.calls == 0);
    }
    assert!(free > 300, "{free}");
}

#[cfg(all(unix, any(feature = "build", feature = "language")))]
#[tokio::test]
async fn a_real_watcher_keeps_searches_right() {
    use std::time::{Duration, Instant};
    let folder = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(folder.path()).unwrap();
    std::fs::create_dir_all(root.join("BP")).unwrap();
    std::fs::write(root.join("BP/a.json"), "needle").unwrap();
    let sources = Arc::new(WorkspaceSources::default());
    let watcher = crate::watch::ProjectWatcher::for_sources(root.clone(), &sources).unwrap();
    let mut state = SearchState {
        fs: Arc::new(salp_fs::NativeFs::new(root.to_str().unwrap())),
        sources: sources.clone(),
        revision: None,
    };
    async fn settles(state: &mut SearchState, expected: &[&str]) {
        let start = Instant::now();
        loop {
            let cancel = SearchCancellation::default();
            let found = state.find(request(0, vec![]), &cancel).await.unwrap();
            let paths = found.iter().map(|found| found.path.as_str());
            if paths.eq(expected.iter().copied()) {
                return;
            }
            assert!(start.elapsed() < Duration::from_secs(20), "{found:?}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    settles(&mut state, &["BP/a.json"]).await;
    std::fs::write(root.join("BP/a.json"), "absent").unwrap();
    settles(&mut state, &[]).await;
    std::fs::create_dir_all(root.join("BP/x")).unwrap();
    std::fs::write(root.join("BP/x/b.json"), "needle").unwrap();
    settles(&mut state, &["BP/x/b.json"]).await;
    std::fs::rename(root.join("BP/x"), root.join("BP/y")).unwrap();
    settles(&mut state, &["BP/y/b.json"]).await;
    std::fs::remove_dir_all(root.join("BP/y")).unwrap();
    settles(&mut state, &[]).await;

    // No event tells about files behind a link, so they are always looked at.
    let outside = tempfile::tempdir().unwrap();
    let target = outside.path().join("c.json");
    std::fs::write(&target, "needle").unwrap();
    std::os::unix::fs::symlink(&target, root.join("BP/c.json")).unwrap();
    // Wait until both the known file and the link are in the results.
    let marker = root.join("BP/a.json");
    std::fs::write(&marker, "needle").unwrap();
    settles(&mut state, &["BP/a.json", "BP/c.json"]).await;
    std::fs::write(&target, "without it").unwrap();
    let cancel = SearchCancellation::default();
    let found = state.find(request(0, vec![]), &cancel).await.unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, "BP/a.json");

    // Nor does one tell that the target of a broken link is there now.
    std::fs::remove_file(root.join("BP/c.json")).unwrap();
    std::fs::write(&marker, "absent").unwrap();
    settles(&mut state, &[]).await;
    let target = outside.path().join("later");
    std::os::unix::fs::symlink(&target, root.join("BP/later")).unwrap();
    std::fs::write(&marker, "needle").unwrap();
    // The marker event can arrive before the link event. A broken link has no
    // search result, so wait until the workspace requires a new walk.
    let start = Instant::now();
    loop {
        settles(&mut state, &["BP/a.json"]).await;
        if matches!(sources.trust(|_| true), Trust::None) {
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(20), "link not seen");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("d.json"), "needle").unwrap();
    let cancel = SearchCancellation::default();
    let found = state.find(request(0, vec![]), &cancel).await.unwrap();
    assert_eq!(found.len(), 2);
    assert_eq!(found[1].path, "BP/later/d.json");
    drop(watcher);
}

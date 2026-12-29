use super::*;
use camino::Utf8Path;
use salp_fs::{FsFuture, FsMetadata, MemFs};
use salp_protocol::{SearchDocument, SearchQuery};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

type MetadataGate = (
    tokio::sync::oneshot::Sender<()>,
    tokio::sync::oneshot::Receiver<()>,
);

struct CountingFs {
    inner: MemFs,
    reads: AtomicUsize,
    stamp: AtomicU64,
    metadata_gate: Mutex<Option<MetadataGate>>,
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
    let cancellation = SearchCancellation::default();
    let generation = cancellation.generation.clone();
    let (result, ()) = tokio::join!(state.find(request(1, vec![]), &cancellation), async move {
        entered.await.unwrap();
        generation.fetch_add(1, Ordering::Relaxed);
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
    assert_eq!(session.generation.load(Ordering::Relaxed), 2);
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
    assert_eq!(session.generation.load(Ordering::Relaxed), 1);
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
    let file = walk.iter().find(|file| file.path == path).unwrap();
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
    struct SupersedingFs(MemFs, Arc<AtomicU64>);
    impl ProjectFs for SupersedingFs {
        salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir);
        fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<salp_fs::DirEntry>> {
            Box::pin(async move {
                assert_ne!(path, "BP", "continued into a child after cancellation");
                self.1.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
                self.0.read_dir(path).await
            })
        }
    }
    let cancellation = SearchCancellation::default();
    let mut state = SearchState {
        fs: Arc::new(SupersedingFs(
            MemFs::with_files([("BP/file.json", "needle")]),
            cancellation.generation.clone(),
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
    struct SupersedingFs(MemFs, Arc<AtomicU64>);
    impl ProjectFs for SupersedingFs {
        salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);
        fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, camino::Utf8PathBuf> {
            Box::pin(async move {
                assert_ne!(
                    path, "BP/new",
                    "an obsolete request continued resolving ancestors"
                );
                if path == "BP/new/file.json" {
                    self.1.fetch_add(1, Ordering::Relaxed);
                    tokio::task::yield_now().await;
                    return Err(FsError::NotFound { path: path.into() });
                }
                Ok(path.into())
            })
        }
    }
    let cancellation = SearchCancellation::default();
    let mut state = SearchState {
        fs: Arc::new(SupersedingFs(
            MemFs::default(),
            cancellation.generation.clone(),
        )),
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
    assert_eq!(sources.snapshot(None).sources().len(), 2);
}

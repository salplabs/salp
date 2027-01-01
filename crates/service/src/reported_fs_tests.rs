//! Searches see what the service itself wrote, before any watcher event.

use std::sync::Arc;

use camino::Utf8Path;
use salp_fs::{FsError, FsFuture, ProjectFs};
use salp_protocol::{
    DraftApplyRequest, DraftEdit, DraftKeepRequest, DraftOpenRequest, DraftRequest, DraftResponse,
    Event, FsRequest, GitBranchRequest, GitOperationResult, GitRequest, GitResponse, HostError,
    ProjectFileWrite, ProjectFilesWriteRequest, ProjectPathRequest, ProjectPathTransferRequest,
    ProjectRootRequest, ProjectWriteRequest, Request, Response, SearchQuery, SearchRequest,
    SearchResponse, SearchSessionRequest,
};
use salp_workspace::{SourceWatch, Trust, WorkspaceSources};

use super::reported;
use crate::host::{AdmittedProject, BoxFuture, Host, HostConfig, HostFs, ProjectAdmit};
use crate::test_support::NativeHost;
use crate::Service;

/// Its git changes the project as a checkout does.
struct GitHost(NativeHost);

impl ProjectAdmit for GitHost {
    fn admit_project(&self, root: &str) -> Result<AdmittedProject, HostError> {
        self.0.admit_project(root)
    }
}

impl HostFs for GitHost {}

impl Host for GitHost {
    fn config(&self) -> &HostConfig {
        self.0.config()
    }
    fn now_millis(&self) -> u64 {
        0
    }
    fn emit(&self, _: Event) {}
    fn git(&self, request: GitRequest) -> BoxFuture<'_, Result<GitResponse, HostError>> {
        Box::pin(async move {
            match request {
                GitRequest::CheckoutBranch(GitBranchRequest { root_path, name }) => {
                    let root = std::path::Path::new(&root_path);
                    std::fs::write(root.join("BP/branch.json"), name).unwrap();
                    Ok(GitResponse::Operation(GitOperationResult {
                        output: String::new(),
                    }))
                }
                _ => Ok(GitResponse::Branches { branches: vec![] }),
            }
        })
    }
}

/// A project whose watcher has not reported anything yet.
struct Project {
    folder: tempfile::TempDir,
    service: Service<GitHost>,
    sources: Arc<WorkspaceSources>,
    session: String,
    revision: u64,
    _watch: SourceWatch,
}

impl Project {
    async fn new() -> Self {
        let folder = tempfile::tempdir().unwrap();
        for (path, text) in [
            (
                "config.json",
                r#"{"name":"p","packs":{"behaviorPack":"BP"},"worlds":["./worlds/*"]}"#,
            ),
            ("BP/a.json", "needle"),
            ("BP/b.json", "absent"),
            ("BP/sub/c.json", "needle"),
        ] {
            let path = folder.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let root = folder.path().to_str().unwrap();
        let service = Service::new(GitHost(NativeHost::new()));
        let sources = service.state.searches.sources_of(root);
        let open = SearchRequest::OpenSession {
            root_path: root.into(),
        };
        let SearchResponse::SessionOpened { session_id } = service.search(open).await.unwrap()
        else {
            panic!("no session")
        };
        let mut project = Self {
            session: session_id,
            _watch: SourceWatch::new(sources.clone()),
            sources,
            service,
            folder,
            revision: 0,
        };
        project.finds(&["BP/a.json", "BP/sub/c.json"]).await;
        assert!(project.trusted());
        project
    }

    fn root(&self) -> String {
        self.folder.path().to_str().unwrap().into()
    }

    /// Whether the next search does without a walk.
    fn trusted(&self) -> bool {
        !matches!(self.sources.trust(|_| true), Trust::None)
    }

    /// Search as the IDE does after a change of its own.
    async fn finds(&mut self, expected: &[&str]) {
        self.revision += 1;
        let request = SearchRequest::SearchSession(SearchSessionRequest {
            session_id: self.session.clone(),
            supersede: None,
            supersede_generation: None,
            overlays: vec![],
            query: SearchQuery {
                pattern: "needle".into(),
                ..Default::default()
            },
            live_revision: Some(self.revision),
        });
        let SearchResponse::Matches { matches } = self.service.search(request).await.unwrap()
        else {
            panic!("no matches")
        };
        let found = matches.into_matches();
        let found: Vec<_> = found.iter().map(|found| found.path.as_str()).collect();
        assert_eq!(found, expected);
    }

    async fn ask(&self, request: Request) -> Response {
        self.service.handle(request).await.unwrap()
    }

    async fn draft(&self, request: DraftRequest) -> DraftResponse {
        match self.ask(Request::Draft(request)).await {
            Response::Draft(response) => response,
            other => panic!("unexpected response {other:?}"),
        }
    }

    fn at(&self, path: &str) -> ProjectPathRequest {
        ProjectPathRequest {
            root_path: self.root(),
            path: path.into(),
        }
    }

    fn text(&self, path: &str, content: &str) -> ProjectWriteRequest {
        ProjectWriteRequest {
            root_path: self.root(),
            path: path.into(),
            content: content.into(),
        }
    }

    fn move_to(&self, from: &str, to: &str) -> ProjectPathTransferRequest {
        ProjectPathTransferRequest {
            root_path: self.root(),
            from: from.into(),
            to: to.into(),
        }
    }
}

#[tokio::test]
async fn a_search_sees_file_requests_before_any_event() {
    let mut project = Project::new().await;
    // Each request, what the next search finds, and whether it may walk.
    let write = |path: &str, contents: &str| ProjectFileWrite {
        path: path.into(),
        contents: contents.as_bytes().to_vec().into(),
    };
    let steps: Vec<(FsRequest, &[&str], bool)> = vec![
        // The same length, within one tick of the clock.
        (
            FsRequest::WriteText(project.text("BP/a.json", "absent")),
            &["BP/sub/c.json"],
            false,
        ),
        (
            FsRequest::CreateFile(project.text("BP/new.json", "needle")),
            &["BP/new.json", "BP/sub/c.json"],
            false,
        ),
        (
            FsRequest::RenamePath(project.move_to("BP/new.json", "BP/other.json")),
            &["BP/other.json", "BP/sub/c.json"],
            false,
        ),
        (
            FsRequest::CopyPath(project.move_to("BP/other.json", "BP/copy.json")),
            &["BP/copy.json", "BP/other.json", "BP/sub/c.json"],
            false,
        ),
        (
            FsRequest::RemovePath(project.at("BP/other.json")),
            &["BP/copy.json", "BP/sub/c.json"],
            false,
        ),
        (
            FsRequest::WriteFiles(ProjectFilesWriteRequest {
                root_path: project.root(),
                files: vec![
                    write("BP/a.json", "needle"),
                    write("BP/copy.json", "absent"),
                ],
            }),
            &["BP/a.json", "BP/sub/c.json"],
            false,
        ),
        (
            FsRequest::RemovePath(project.at("BP/sub")),
            &["BP/a.json"],
            false,
        ),
        // An empty folder has nothing to find.
        (
            FsRequest::CreateDirectory(project.at("BP/empty")),
            &["BP/a.json"],
            false,
        ),
        (
            FsRequest::CopyPath(project.move_to("BP", "BP2")),
            &["BP/a.json", "BP2/a.json"],
            true,
        ),
        (
            FsRequest::RenamePath(project.move_to("BP2", "BP3")),
            &["BP/a.json", "BP3/a.json"],
            true,
        ),
    ];
    for (request, expected, may_walk) in steps {
        let asked = format!("{request:?}");
        project.ask(Request::Fs(request)).await;
        assert!(project.trusted(), "{asked}");
        let walks = project.sources.walk_start();
        project.finds(expected).await;
        assert!(project.trusted(), "{asked}");
        assert!(may_walk || walks == project.sources.walk_start(), "{asked}");
    }
}

#[tokio::test]
async fn a_search_sees_a_kept_draft_before_any_event() {
    let mut project = Project::new().await;
    let open = DraftRequest::Open(DraftOpenRequest {
        root_path: project.root(),
        id: "glow".into(),
        title: "Glow".into(),
    });
    let DraftResponse::Draft(draft) = project.draft(open).await else {
        panic!("no draft")
    };
    let apply = DraftRequest::Apply(DraftApplyRequest {
        root_path: draft.root_path.clone(),
        edits: vec![
            DraftEdit::Write {
                path: "BP/b.json".into(),
                text: "needle".into(),
                expected: None,
            },
            DraftEdit::Delete {
                path: "BP/a.json".into(),
            },
        ],
        check: false,
    });
    project.draft(apply).await;
    project.finds(&["BP/a.json", "BP/sub/c.json"]).await;
    let keep = DraftRequest::Keep(DraftKeepRequest {
        root_path: draft.root_path,
        paths: None,
        prefer: None,
    });
    project.draft(keep).await;
    assert!(project.trusted());
    project.finds(&["BP/b.json", "BP/sub/c.json"]).await;
}

#[tokio::test]
async fn a_search_sees_what_git_changed_before_any_event() {
    let mut project = Project::new().await;
    let branches = GitRequest::Branches(ProjectRootRequest {
        root_path: project.root(),
    });
    project.ask(Request::Git(branches)).await;
    assert!(project.trusted(), "reading changes nothing");
    let checkout = GitRequest::CheckoutBranch(GitBranchRequest {
        root_path: project.root(),
        name: "needle".into(),
    });
    project.ask(Request::Git(checkout)).await;
    project
        .finds(&["BP/a.json", "BP/branch.json", "BP/sub/c.json"])
        .await;
}

#[cfg(feature = "world")]
#[tokio::test]
async fn a_search_sees_a_deleted_world_before_any_event() {
    use salp_protocol::{WorldProjectPathRequest, WorldRequest};
    let mut project = Project::new().await;
    let world = project.folder.path().join("worlds/demo");
    std::fs::create_dir_all(world.join("db")).unwrap();
    std::fs::write(world.join("level.dat"), b"\0").unwrap();
    std::fs::write(world.join("levelname.txt"), "needle").unwrap();
    project.sources.watched_loss();
    project
        .finds(&["BP/a.json", "BP/sub/c.json", "worlds/demo/levelname.txt"])
        .await;
    let delete = WorldRequest::DeleteConfigured(WorldProjectPathRequest {
        project_path: project.root(),
        world_path: world.to_str().unwrap().into(),
    });
    project.ask(Request::World(delete)).await;
    project.finds(&["BP/a.json", "BP/sub/c.json"]).await;
}

#[tokio::test]
async fn writes_open_no_owner() {
    let folder = tempfile::tempdir().unwrap();
    let service = Service::new(NativeHost::new());
    let root = folder.path().to_str().unwrap();
    let write = FsRequest::WriteText(ProjectWriteRequest {
        root_path: root.into(),
        path: "a.txt".into(),
        content: "needle".into(),
    });
    service.handle(Request::Fs(write)).await.unwrap();
    assert_eq!(service.state.searches.owners(), 0);
}

/// A full disk that only tells once asked.
struct FullDisk(salp_fs::MemFs);

impl ProjectFs for FullDisk {
    salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

    fn save<'a>(&'a self, _: &'a Utf8Path, _: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async { Err(FsError::Other("no space left".into())) })
    }

    fn save_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(async move {
            Ok(files
                .iter()
                .map(|_| Err(FsError::Other("batch full".into())))
                .collect())
        })
    }
}

#[tokio::test]
async fn a_save_asks_the_disk_through_every_wrapper() {
    let disk: Arc<dyn ProjectFs> = Arc::new(FullDisk(salp_fs::MemFs::default()));
    let sources = Arc::new(WorkspaceSources::default());
    let fs = reported(sources.filesystem(disk), Arc::default(), "project".into());
    let path = Utf8Path::new("BP/a.json");
    assert!(fs.save(path, b"new").await.is_err());
    let batch = fs.save_batch(&[(path, b"new")]).await.unwrap();
    assert!(matches!(&batch[0], Err(FsError::Other(reason)) if reason == "batch full"));
    fs.write(path, b"new").await.unwrap();
}

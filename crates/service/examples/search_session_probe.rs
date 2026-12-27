//! Production service/session benchmark. Default mode uses a deterministic
//! asynchronous 1 ms metadata delay to model a slow browser/network filesystem.
//! Pass a native project root to measure that filesystem without injected delay.
use camino::Utf8Path;
use salp_fs::{DirEntry, FsFuture, FsMetadata, MemFs, ProjectFs};
use salp_protocol::{
    BuildMode, Event, HostError, Request, Response, SalpCapabilities, SearchRequest, SearchResponse,
};
use salp_service::{AdmittedProject, Host, HostConfig, HostFs, ProjectAdmit, Service};
use std::{
    hash::{Hash, Hasher},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

struct ProbeFs {
    inner: Arc<dyn ProjectFs>,
    delay: Duration,
    metadata: AtomicUsize,
    reads: AtomicUsize,
    directories: AtomicUsize,
}
impl ProjectFs for ProbeFs {
    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        self.inner.read(path)
    }
    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        self.metadata.fetch_add(1, Ordering::Relaxed);
        Box::pin(async move {
            if !self.delay.is_zero() {
                tokio::time::sleep(self.delay).await;
            }
            self.inner.metadata(path).await
        })
    }
    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.inner.write(path, bytes)
    }
    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.remove_file(path)
    }
    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.create_dir_all(path)
    }
    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.remove_dir_all(path)
    }
    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.exists(path)
    }
    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.is_dir(path)
    }
    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        self.directories.fetch_add(1, Ordering::Relaxed);
        self.inner.read_dir(path)
    }
}
struct ProbeHost {
    fs: Arc<ProbeFs>,
    config: HostConfig,
}
impl ProjectAdmit for ProbeHost {
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError> {
        Ok(AdmittedProject::retained(
            root_path,
            self.fs.clone() as Arc<dyn ProjectFs>,
            root_path,
        ))
    }
}

impl HostFs for ProbeHost {}

impl Host for ProbeHost {
    fn now_millis(&self) -> u64 {
        0
    }

    fn config(&self) -> &HostConfig {
        &self.config
    }
    fn emit(&self, _: Event) {}
}

fn request(session_id: &str, pattern: &str) -> Request {
    // The unchanged baseline ignores the new optional flag; using the wire
    // envelope keeps this harness source identical on both revisions.
    serde_json::from_value(serde_json::json!({
        "domain": "search", "request": {
            "type": "searchSession", "sessionId": session_id, "supersede": true,
            "overlays": [], "query": { "pattern": pattern }, "liveRevision": 0,
        }
    }))
    .unwrap()
}

async fn query(
    service: &Service<ProbeHost>,
    id: &str,
    delay_ms: u64,
    pattern: &str,
) -> (f64, bool, usize, u64) {
    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    let start = Instant::now();
    match service.handle(request(id, pattern)).await {
        Ok(Response::Search(SearchResponse::Matches { matches })) => {
            let elapsed = start.elapsed().as_secs_f64() * 1000.0;
            let mut hasher = std::hash::DefaultHasher::new();
            for item in &matches.clone().into_matches() {
                (
                    &item.path,
                    item.line,
                    item.column,
                    item.end_column,
                    &item.preview,
                )
                    .hash(&mut hasher);
            }
            let signature = hasher.finish();
            (elapsed, false, matches.len(), signature)
        }
        Err(error) if error.code == salp_protocol::ErrorCode::Cancelled => {
            (start.elapsed().as_secs_f64() * 1000.0, true, 0, 0)
        }
        other => panic!("unexpected search result: {other:?}"),
    }
}
#[tokio::main]
async fn main() {
    let root = std::env::args().nth(1);
    let (inner, delay): (Arc<dyn ProjectFs>, _) = if let Some(root) = root {
        (Arc::new(salp_fs::NativeFs::new(root)), Duration::ZERO)
    } else {
        (
            Arc::new(MemFs::with_files((0..10_000).map(|index| {
                (format!("BP/e-{index}.json"), "{\"value\":\"needle\"}")
            }))),
            Duration::from_millis(1),
        )
    };
    let fs = Arc::new(ProbeFs {
        inner,
        delay,
        metadata: AtomicUsize::new(0),
        reads: AtomicUsize::new(0),
        directories: AtomicUsize::new(0),
    });
    let host = ProbeHost {
        fs: fs.clone(),
        config: HostConfig {
            version: "search-probe".into(),
            capabilities: SalpCapabilities {
                version: "search-probe".into(),
                build: false,
                session: true,
                lsp: false,
                file_system_access_required: false,
                modes: vec![BuildMode::Debug],
            },
            protocol_capabilities: salp_service::default_protocol_capabilities(),
        },
    };
    let service = Service::new(host);
    let Response::Search(SearchResponse::SessionOpened { session_id }) = service
        .handle(Request::Search(SearchRequest::OpenSession {
            root_path: "probe".into(),
        }))
        .await
        .unwrap()
    else {
        panic!("expected session")
    };
    let (first, second, latest) = tokio::join!(
        query(&service, &session_id, 0, "needle"),
        query(&service, &session_id, 300, "needl"),
        query(&service, &session_id, 600, "needle"),
    );
    println!("{{\"latestMs\":{:.6},\"cancelled\":{},\"matches\":{},\"signature\":{},\"metadata\":{},\"reads\":{},\"directories\":{},\"injectedMetadataDelayMs\":{}}}", latest.0, usize::from(first.1) + usize::from(second.1), latest.2, latest.3, fs.metadata.load(Ordering::Relaxed), fs.reads.load(Ordering::Relaxed), fs.directories.load(Ordering::Relaxed), delay.as_millis());
}

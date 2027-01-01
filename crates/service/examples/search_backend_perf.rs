//! Opt-in PR #287 search experiment. Run identical source on baseline/candidate.
//! `--watch` follows the project as the IDE does, so repeated searches trust the watcher.
use std::alloc::{GlobalAlloc, Layout, System};
use std::hint::black_box;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use salp_fs::{NativeFs, ProjectFs};
use salp_protocol::{
    BuildOptions, BuildRequest, BuildResponse, BuildSessionOpenRequest, BuildWatchRequest, Event,
    HostError, Request, Response, SalpCapabilities, SearchRequest, SearchResponse,
};
use salp_service::{AdmittedProject, Host, HostConfig, HostFs, ProjectAdmit, Service};

struct CountAlloc;
static COUNT: AtomicBool = AtomicBool::new(false);
static BYTES: AtomicU64 = AtomicU64::new(0);
static CALLS: AtomicU64 = AtomicU64::new(0);
unsafe impl GlobalAlloc for CountAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if COUNT.load(Ordering::Relaxed) {
            BYTES.fetch_add(layout.size() as u64, Ordering::Relaxed);
            CALLS.fetch_add(1, Ordering::Relaxed);
        }
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, old: Layout, size: usize) -> *mut u8 {
        if COUNT.load(Ordering::Relaxed) {
            BYTES.fetch_add(size as u64, Ordering::Relaxed);
            CALLS.fetch_add(1, Ordering::Relaxed);
        }
        unsafe { System.realloc(ptr, old, size) }
    }
}
#[global_allocator]
static ALLOCATOR: CountAlloc = CountAlloc;

struct BenchHost {
    config: HostConfig,
    fs: Arc<NativeFs>,
}
impl ProjectAdmit for BenchHost {
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError> {
        Ok(AdmittedProject::retained(
            root_path,
            self.fs.clone() as Arc<dyn ProjectFs>,
            root_path,
        ))
    }
}

impl HostFs for BenchHost {}

impl Host for BenchHost {
    fn now_millis(&self) -> u64 {
        0
    }

    fn config(&self) -> &HostConfig {
        &self.config
    }
    fn emit(&self, _: Event) {}
}

fn hash(bytes: &[u8], value: &mut u64) {
    for &byte in bytes {
        *value = (*value ^ u64::from(byte)).wrapping_mul(0x100000001b3);
    }
}

fn main() {
    let args: Vec<_> = std::env::args().collect();
    let arg = |name: &str, default: &str| {
        args.windows(2)
            .find(|pair| pair[0] == name)
            .map(|pair| pair[1].clone())
            .unwrap_or_else(|| default.to_owned())
    };
    let size: usize = arg("--bytes", "262144").parse().unwrap();
    let hits: usize = arg("--hits", "256").parse().unwrap();
    let files: usize = arg("--files", "1").parse().unwrap();
    let iterations: usize = arg("--iterations", "15").parse().unwrap();
    let allocation = args.iter().any(|arg| arg == "--allocations");
    let watch = args.iter().any(|arg| arg == "--watch");
    assert!(hits > 0 && files > 0 && size / hits >= 12);
    // Split what surrounds a match into lines of this many bytes.
    let width: usize = arg("--line-bytes", "0").parse().unwrap();
    let mut padding = "x".repeat(size / hits - 12).into_bytes();
    if width > 0 {
        padding
            .chunks_exact_mut(width)
            .for_each(|line| line[width - 1] = b'\n');
    }
    let unit = format!("{}😀needle ", String::from_utf8(padding).unwrap());
    let source = unit.repeat(hits);
    let directory = tempfile::tempdir().unwrap();
    for file in 0..files {
        std::fs::write(
            directory.path().join(format!("file-{file:05}.txt")),
            &source,
        )
        .unwrap();
    }
    let root = directory.path().to_str().unwrap().to_owned();
    let config = HostConfig {
        version: "experiment".into(),
        capabilities: SalpCapabilities {
            version: "experiment".into(),
            build: watch,
            session: true,
            lsp: false,
            file_system_access_required: false,
            modes: vec![],
        },
        protocol_capabilities: salp_service::default_protocol_capabilities(),
    };
    let service = Service::new(BenchHost {
        config,
        fs: Arc::new(NativeFs::new(&root)),
    });
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    if watch {
        // Outputs and settings hold no match, so both modes find the same.
        std::fs::create_dir(directory.path().join("BP")).unwrap();
        std::fs::write(
            directory.path().join("config.json"),
            r#"{"name":"Search","packs":{"behavior":"BP"}}"#,
        )
        .unwrap();
        let ask = |request| {
            let request = Request::Build(request);
            runtime.block_on(service.handle(request)).unwrap()
        };
        let opened = ask(BuildRequest::OpenSession(BuildSessionOpenRequest {
            path: root.clone(),
            config_path: None,
            options: BuildOptions {
                saved_only: Some(true),
                ..Default::default()
            },
        }));
        let Response::Build(BuildResponse::SessionOpened(opened)) = opened else {
            panic!("unexpected response")
        };
        ask(BuildRequest::WatchSession(BuildWatchRequest {
            session_id: opened.session_id,
            enabled: true,
        }));
    }
    let Response::Search(SearchResponse::SessionOpened { session_id }) = runtime
        .block_on(service.handle(Request::Search(SearchRequest::OpenSession {
            root_path: root.clone(),
        })))
        .unwrap()
    else {
        panic!("unexpected response")
    };
    let request_bytes = serde_json::to_vec(&serde_json::json!({ "domain": "search", "request": {
        "type": "searchSession", "sessionId": session_id, "overlays": [],
        "query": { "pattern": "needle" }, "liveRevision": 0
    }}))
    .unwrap();
    let run = || {
        let request: Request = serde_json::from_slice(&request_bytes).unwrap();
        let response = runtime.block_on(service.handle(request)).unwrap();
        let wire = serde_json::to_vec(&response).unwrap();
        (response, wire)
    };
    drop(run()); // Warm source retention, allocator and actor outside samples.
    let mut samples = Vec::with_capacity(iterations);
    let mut result = None;
    for _ in 0..if allocation { 1 } else { iterations } {
        BYTES.store(0, Ordering::Relaxed);
        CALLS.store(0, Ordering::Relaxed);
        COUNT.store(allocation, Ordering::Relaxed);
        let started = Instant::now();
        let value = run();
        let elapsed = started.elapsed().as_nanos() as u64;
        COUNT.store(false, Ordering::Relaxed);
        samples.push(elapsed);
        result = Some(black_box(value));
    }
    let (Response::Search(SearchResponse::Matches { matches }), wire) = result.unwrap() else {
        panic!("unexpected matches")
    };
    assert_eq!(matches.len(), files * hits);
    let mut semantic = 0xcbf29ce484222325;
    let mut preview_bytes = 0usize;
    for found in &matches.clone().into_matches() {
        hash(found.path.as_bytes(), &mut semantic);
        for value in [found.line, found.column, found.end_column] {
            hash(&(value as u64).to_le_bytes(), &mut semantic);
        }
        preview_bytes += found.preview.len();
    }
    println!(
        "{}",
        serde_json::json!({
            "case": "retained-native-search-and-json-encoding", "fixture_bytes": source.len() * files,
            "files": files, "watched": watch, "hits": matches.len(), "allocation_run": allocation,
            "samples_ns": samples, "allocated_bytes": BYTES.load(Ordering::Relaxed),
            "allocation_calls": CALLS.load(Ordering::Relaxed), "preview_bytes": preview_bytes,
            "wire_bytes": wire.len(), "semantic_hash": format!("{semantic:016x}")
        })
    );
}

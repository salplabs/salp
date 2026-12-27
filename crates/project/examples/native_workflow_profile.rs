//! Complete native saved builds with stage attribution; fixture creation is external.
use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{FsFuture, NativeFs, ProjectFs};
use salp_project::{BuildChange, BuildOptions, BuildStats, ProjectBuildHost};
use salp_project_config::BuildMode;
use sha2::{Digest, Sha256};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use std::time::Instant;

struct Allocator;
static COUNT: AtomicBool = AtomicBool::new(false);
static ALLOCATIONS: AtomicU64 = AtomicU64::new(0);
static ALLOCATED_BYTES: AtomicU64 = AtomicU64::new(0);
unsafe impl GlobalAlloc for Allocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if COUNT.load(Ordering::Relaxed) {
            ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
            ALLOCATED_BYTES.fetch_add(layout.size() as u64, Ordering::Relaxed);
        }
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        if COUNT.load(Ordering::Relaxed) {
            ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
            ALLOCATED_BYTES.fetch_add(size as u64, Ordering::Relaxed);
        }
        unsafe { System.realloc(ptr, layout, size) }
    }
}
#[global_allocator]
static ALLOCATOR: Allocator = Allocator;
#[derive(Default)]
struct Counts {
    reads: AtomicU64,
    read_bytes: AtomicU64,
    writes: AtomicU64,
    write_bytes: AtomicU64,
    metadata: AtomicU64,
    read_dirs: AtomicU64,
}
impl Counts {
    fn take(&self) -> serde_json::Value {
        serde_json::json!({"reads":self.reads.swap(0,Ordering::Relaxed),"read_bytes":self.read_bytes.swap(0,Ordering::Relaxed),"writes":self.writes.swap(0,Ordering::Relaxed),"write_bytes":self.write_bytes.swap(0,Ordering::Relaxed),"metadata":self.metadata.swap(0,Ordering::Relaxed),"read_dirs":self.read_dirs.swap(0,Ordering::Relaxed)})
    }
}
struct TrackedFs {
    inner: NativeFs,
    counts: Counts,
}
impl ProjectFs for TrackedFs {
    salp_fs::delegate_project_fs!(inner; remove_file, create_dir_all, remove_dir_all, exists, is_dir);
    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        self.inner.canonicalize(path)
    }
    fn walk_files<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.inner.walk_files(path)
    }
    fn walk_files_filtered<'a>(
        &'a self,
        path: &'a Utf8Path,
        ignored: &'a [&'a str],
    ) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.inner.walk_files_filtered(path, ignored)
    }
    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        Box::pin(async move {
            self.counts.reads.fetch_add(1, Ordering::Relaxed);
            let bytes = self.inner.read(path).await?;
            self.counts
                .read_bytes
                .fetch_add(bytes.len() as u64, Ordering::Relaxed);
            Ok(bytes)
        })
    }
    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.counts.writes.fetch_add(1, Ordering::Relaxed);
        self.counts
            .write_bytes
            .fetch_add(bytes.len() as u64, Ordering::Relaxed);
        self.inner.write(path, bytes)
    }
    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, salp_fs::FsMetadata> {
        self.counts.metadata.fetch_add(1, Ordering::Relaxed);
        self.inner.metadata(path)
    }
    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<salp_fs::DirEntry>> {
        self.counts.read_dirs.fetch_add(1, Ordering::Relaxed);
        self.inner.read_dir(path)
    }
    fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.rename(from, to)
    }
}
fn output_digest(root: &std::path::Path) -> serde_json::Value {
    fn files(root: &std::path::Path, path: &std::path::Path, result: &mut Vec<(String, Vec<u8>)>) {
        for entry in std::fs::read_dir(path).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                files(root, &path, result)
            } else {
                result.push((
                    path.strip_prefix(root)
                        .unwrap()
                        .to_string_lossy()
                        .to_string(),
                    std::fs::read(path).unwrap(),
                ));
            }
        }
    }
    let mut output = Vec::new();
    files(root, &root.join("out"), &mut output);
    output.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hash = Sha256::new();
    let mut bytes = 0;
    for (path, content) in &output {
        hash.update((path.len() as u64).to_le_bytes());
        hash.update(path);
        hash.update((content.len() as u64).to_le_bytes());
        hash.update(content);
        bytes += content.len();
    }
    serde_json::json!({"sha256":salp_cache::digest_hex(hash.finalize()),"files":output.len(),"bytes":bytes})
}
fn begin(allocations: bool) -> Instant {
    ALLOCATIONS.store(0, Ordering::Relaxed);
    ALLOCATED_BYTES.store(0, Ordering::Relaxed);
    COUNT.store(allocations, Ordering::Relaxed);
    Instant::now()
}
fn result(
    name: &str,
    started: Instant,
    stats: BuildStats,
    fs: &TrackedFs,
    root: &std::path::Path,
) -> serde_json::Value {
    let elapsed = started.elapsed().as_nanos();
    COUNT.store(false, Ordering::Relaxed);
    let allocated = ALLOCATED_BYTES.load(Ordering::Relaxed);
    let allocations = ALLOCATIONS.load(Ordering::Relaxed);
    serde_json::json!({"operation":name,"elapsed_ns":elapsed,"allocated_bytes":allocated,"allocations":allocations,"io":fs.counts.take(),"stats":{"written":stats.files_written,"rebuilt":stats.files_rebuilt,"cached":stats.files_cached,"discovered":stats.files_discovered,"omitted":stats.files_omitted,"profile":stats.profile},"output":output_digest(root)})
}
fn main() {
    let args = std::env::args().collect::<Vec<_>>();
    let root = std::path::PathBuf::from(args.get(1).expect("fixture root"));
    let iterations: usize = args.get(2).map(|s| s.parse().unwrap()).unwrap_or(3);
    let allocations = args.iter().any(|s| s == "--allocations");
    let no_cache = args.iter().any(|s| s == "--no-cache");
    let setup = Instant::now();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(2)
        .build()
        .unwrap();
    let pipeline = salp_std::BuiltinPipeline::new();
    let fs = Arc::new(TrackedFs {
        inner: NativeFs::new(&root),
        counts: Counts::default(),
    });
    let config = salp_project_config::parse_project_config(
        &std::fs::read_to_string(root.join("config.json")).unwrap(),
    )
    .unwrap();
    let options = BuildOptions {
        mode: BuildMode::Production,
        targets: salp_project_config::TargetPlan::folder("out"),
        no_cache,
        profile: !args.iter().any(|s| s == "--no-profile"),
        ..Default::default()
    };
    let setup_ns = setup.elapsed().as_nanos();
    let records = runtime.block_on(async {
        let mut records = Vec::new();
        let started = begin(allocations);
        let (stats, mut host) =
            ProjectBuildHost::start(fs.clone(), fs.clone(), &config, options, &pipeline)
                .await
                .unwrap();
        records.push(result("initial", started, stats, &fs, &root));
        for iteration in 0..iterations {
            let started = begin(allocations);
            host.refresh_saved_sources().await.unwrap();
            let stats = host.build(&pipeline).await.unwrap();
            host.flush_cache().await;
            records.push(result("full-saved", started, stats, &fs, &root));
            let path = Utf8PathBuf::from("BP/entities/entity-00001.json");
            let mut value: serde_json::Value =
                serde_json::from_slice(&std::fs::read(root.join(&path)).unwrap()).unwrap();
            value["revision"] = serde_json::json!(iteration + 1);
            std::fs::write(root.join(&path), serde_json::to_vec(&value).unwrap()).unwrap();
            let started = begin(allocations);
            host.apply_changes(&[BuildChange::Upsert(path)])
                .await
                .unwrap();
            let stats = host.build(&pipeline).await.unwrap();
            host.flush_cache().await;
            records.push(result("json-leaf-edit", started, stats, &fs, &root));
            let path = Utf8PathBuf::from("tools/helper-0.js");
            let source = std::fs::read_to_string(root.join(&path)).unwrap();
            let source = source
                .lines()
                .map(|line| {
                    if line.starts_with("export const revision = ") {
                        format!("export const revision = {};", iteration + 1)
                    } else {
                        line.to_owned()
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            std::fs::write(root.join(&path), source).unwrap();
            let previous = output_digest(&root)["sha256"].clone();
            let started = begin(allocations);
            // Saved Build verifies all sources. A raw watcher Upsert for an
            // outside-pack generator helper is ignored on the comparison base.
            host.refresh_saved_sources().await.unwrap();
            let stats = host.build(&pipeline).await.unwrap();
            host.flush_cache().await;
            let record = result("shared-helper-saved", started, stats, &fs, &root);
            let metadata: serde_json::Value =
                serde_json::from_slice(&std::fs::read(root.join("fixture-metadata.json")).unwrap())
                    .unwrap();
            if metadata["generators"].as_u64().unwrap() > 0 {
                assert_ne!(
                    record["output"]["sha256"], previous,
                    "helper edit must alter generated output"
                );
            }
            records.push(record);
        }
        records
    });
    println!(
        "{}",
        serde_json::json!({"allocations_enabled":allocations,"no_cache":no_cache,"setup_ns":setup_ns,"records":records})
    );
}

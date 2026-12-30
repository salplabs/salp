//! What builds write and keep, for comparing two versions of the engine.
//!
//! `build_probe trees <project>...` prints a digest of every output tree a
//! one-shot and a session build make in both modes. `build_probe heap <files>`
//! prints the heap a cold session build keeps and the bytes a one-file
//! rebuild writes.
use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{FsFuture, NativeFs, ProjectFs};
use salp_project::{build_with_config, BuildChange, BuildOptions, ProjectBuildHost};
use salp_project_config::{BuildMode, TargetPlan};
use std::alloc::{GlobalAlloc, Layout, System};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::Arc;

struct Live;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
fn grown(size: usize) {
    let live = LIVE.fetch_add(size, Relaxed) + size;
    PEAK.fetch_max(live, Relaxed);
}
unsafe impl GlobalAlloc for Live {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        grown(layout.size());
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        grown(size);
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.realloc(ptr, layout, size) }
    }
}
#[global_allocator]
static ALLOCATOR: Live = Live;

fn files(root: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files(root, &path, out);
        } else {
            let name = path.strip_prefix(root).unwrap().to_string_lossy();
            out.push((name.into_owned(), std::fs::read(&path).unwrap()));
        }
    }
}

fn digest(root: &Path, dir: &str) -> String {
    let mut found = Vec::new();
    files(root, &root.join(dir), &mut found);
    found.sort();
    let bytes: usize = found.iter().map(|(_, bytes)| bytes.len()).sum();
    let parts = found
        .iter()
        .flat_map(|(path, bytes)| [path.as_bytes(), bytes.as_slice()]);
    format!(
        "{} files={} bytes={bytes}",
        salp_cache::fingerprint(parts),
        found.len()
    )
}

fn copy(from: &Path, to: &Path) {
    let mut found = Vec::new();
    files(from, from, &mut found);
    for (path, bytes) in found {
        let path = to.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }
}

fn options(mode: BuildMode) -> BuildOptions {
    BuildOptions {
        mode,
        targets: TargetPlan::folder("out"),
        ..Default::default()
    }
}

async fn trees(project: &Path) {
    let pipeline = salp_std::BuiltinPipeline::new();
    for mode in [BuildMode::Debug, BuildMode::Production] {
        for session in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            copy(project, dir.path());
            let fs: Arc<dyn ProjectFs> = Arc::new(NativeFs::new(dir.path()));
            let source = std::fs::read_to_string(dir.path().join("config.json")).unwrap();
            let config = salp_project_config::parse_project_config(&source).unwrap();
            let built = if session {
                let opened =
                    ProjectBuildHost::open(fs.clone(), fs.clone(), &config, options(mode)).await;
                match opened {
                    Ok(mut host) => host.build(&pipeline).await,
                    Err(error) => Err(error),
                }
            } else {
                build_with_config(fs.clone(), fs, &config, options(mode), &pipeline).await
            };
            let result = match built {
                Ok(stats) => format!(
                    "written={} omitted={} warnings={:?}",
                    stats.files_written, stats.files_omitted, stats.warnings
                ),
                Err(error) => format!("error={error}"),
            };
            println!(
                "{} {mode:?} session={session} {} {result}",
                project.display(),
                digest(dir.path(), "out")
            );
        }
    }
}

fn entity(index: usize, health: usize) -> String {
    let mut components = String::new();
    for component in 0..12 {
        components += &format!(
            "      \"minecraft:c{component}\": {{ \"value\": {index}, \"tags\": [\"a\", \"b\"] }},\n"
        );
    }
    format!(
        "{{\n  \"format_version\": \"1.21.0\",\n  \"minecraft:entity\": {{\n    \"description\": {{ \"identifier\": \"demo:e{index}\" }},\n    \"components\": {{\n{components}      \"minecraft:health\": {{ \"value\": {health} }}\n    }}\n  }}\n}}\n"
    )
}

/// Bytes under the cache folder that were not there before.
fn cache_bytes(root: &Path, before: &[(String, Vec<u8>)]) -> usize {
    let mut after = Vec::new();
    files(root, &root.join("salp/.local/cache/build"), &mut after);
    after
        .iter()
        .map(|(path, bytes)| {
            match before.iter().find(|(known, _)| known == path) {
                Some((_, old)) if old == bytes => 0,
                // An append leaves what was there; anything else is a rewrite.
                Some((_, old)) if bytes.starts_with(old) => bytes.len() - old.len(),
                _ => bytes.len(),
            }
        })
        .sum()
}

async fn heap(count: usize) {
    for mode in [BuildMode::Debug, BuildMode::Production] {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("BP/entities");
        std::fs::create_dir_all(&folder).unwrap();
        let mut text = 0;
        for index in 0..count {
            let source = entity(index, 20);
            text += source.len();
            std::fs::write(folder.join(format!("entity_{index:05}.json")), source).unwrap();
        }
        let config = salp_project_config::parse_project_config(
            r#"{"name":"probe","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]}}}"#,
        )
        .unwrap();
        let sources = Arc::new(salp_workspace::WorkspaceSources::default());
        let native: Arc<dyn ProjectFs> = Arc::new(Counted(NativeFs::new(dir.path())));
        let fs = sources.filesystem(Arc::clone(&native));
        let pipeline = salp_std::BuiltinPipeline::new();
        // What the editor holds before it builds: every text, no tree.
        let paths: Vec<Utf8PathBuf> = (0..count)
            .map(|index| format!("BP/entities/entity_{index:05}.json").into())
            .collect();
        sources
            .read_shared_batch(native.as_ref(), &paths)
            .await
            .unwrap();
        let before = LIVE.load(Relaxed);
        PEAK.store(before, Relaxed);
        let mut host = ProjectBuildHost::open(fs, native, &config, options(mode))
            .await
            .unwrap();
        host.build(&pipeline).await.unwrap();
        host.flush_cache().await;
        let kept = LIVE.load(Relaxed) - before;
        let peak = PEAK.load(Relaxed) - before;
        let mut cache = Vec::new();
        files(
            dir.path(),
            &dir.path().join("salp/.local/cache/build"),
            &mut cache,
        );
        let changed = &paths[count / 2];
        std::fs::write(dir.path().join(changed), entity(count / 2, 21)).unwrap();
        host.apply_changes(&[BuildChange::Upsert(changed.clone())])
            .await
            .unwrap();
        host.build(&pipeline).await.unwrap();
        host.flush_cache().await;
        println!(
            "{mode:?} files={count} text={text} kept={kept} peak={peak} rebuild_cache_bytes={}",
            cache_bytes(dir.path(), &cache)
        );
    }
}

/// Hides the native batch methods that would copy nothing through this type.
struct Counted(NativeFs);
impl ProjectFs for Counted {
    salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);
    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, salp_fs::FsMetadata> {
        self.0.metadata(path)
    }
    fn append<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.0.append(path, bytes)
    }
    fn lock_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, salp_fs::WriteLock> {
        self.0.lock_file(path)
    }
    fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.0.rename(from, to)
    }
}

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("trees") => {
            for project in args {
                trees(Path::new(&project)).await;
            }
        }
        Some("heap") => heap(args.next().map_or(3000, |count| count.parse().unwrap())).await,
        _ => eprintln!("build_probe trees <project>... | heap [files]"),
    }
}

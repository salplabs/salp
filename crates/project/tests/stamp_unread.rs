//! A fresh session reuses a stamped build without reading sources when every
//! input's size and change time still match, and builds otherwise.
#![cfg(not(target_arch = "wasm32"))]

mod support;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use camino::Utf8Path;
use salp_fs::{FsFuture, NativeFs, ProjectFs};
use salp_project::{BuildStats, ProjectBuildHost};
use salp_project_config::parse_project_config;
use salp_std::BuiltinPipeline;

const INPUTS: &str = "salp/.local/cache/build/production_inputs.json";

/// Native filesystem that records which files were read.
struct ReadLog {
    inner: NativeFs,
    reads: Mutex<Vec<String>>,
    listings: Mutex<usize>,
    /// As if all files had changed in the same tick of the clock.
    one_tick: bool,
}

impl ReadLog {
    fn take_reads(&self) -> Vec<String> {
        std::mem::take(&mut self.reads.lock().unwrap())
    }
}

impl ProjectFs for ReadLog {
    salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir);

    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, salp_fs::FsMetadata> {
        Box::pin(async move {
            let mut metadata = self.inner.metadata(path).await?;
            if let Some(version) = metadata.version.as_mut().filter(|_| self.one_tick) {
                *version = salp_fs::FileVersion::new(1, version.number());
            }
            Ok(metadata)
        })
    }

    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<salp_fs::DirEntry>> {
        *self.listings.lock().unwrap() += 1;
        self.inner.read_dir(path)
    }

    fn walk_files_with_identity<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored: &'a [&'a str],
    ) -> FsFuture<'a, salp_fs::Walk> {
        Box::pin(async move {
            let walk = self.inner.walk_files_with_identity(root, ignored).await?;
            *self.listings.lock().unwrap() += walk.folders.as_ref().map_or(1, Vec::len);
            Ok(walk)
        })
    }

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        self.reads.lock().unwrap().push(path.to_string());
        self.inner.read(path)
    }
}

fn write(root: &Path, path: &str, text: &str, age: Duration) {
    let path = root.join(path);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, text).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(SystemTime::now() - age)
        .unwrap();
}

const OLD: Duration = Duration::from_secs(60);

/// Age every folder under `root` too, as folders untouched since long before a build.
fn age_folders(root: &Path, age: Duration) {
    for entry in std::fs::read_dir(root).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() && !path.ends_with("salp") && !path.ends_with("out") {
            age_folders(&path, age);
            open_folder(&path)
                .unwrap()
                .set_modified(SystemTime::now() - age)
                .unwrap();
        }
    }
}

#[cfg(not(windows))]
fn open_folder(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::File::open(path)
}

#[cfg(windows)]
fn open_folder(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    std::fs::File::options()
        .access_mode(FILE_WRITE_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
}

fn project(age: Duration) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "BP/manifest.json",
        r#"{"format_version":2,"header":{"uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"data","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]}]}"#,
        age,
    );
    write(dir.path(), "BP/entities/a.json", r#"{"id":"a"}"#, age);
    write(dir.path(), "BP/entities/b.json", r#"{"id":"b"}"#, age);
    dir
}

async fn build(root: &Path) -> (BuildStats, Vec<String>) {
    build_with(root, false).await
}

async fn build_with(root: &Path, keep_first_build: bool) -> (BuildStats, Vec<String>) {
    let (stats, source) = build_logged(root, keep_first_build, false).await;
    let sources = source
        .take_reads()
        .into_iter()
        .filter(|path| path.starts_with("BP/"))
        .collect();
    (stats, sources)
}

async fn build_logged(
    root: &Path,
    keep_first_build: bool,
    one_tick: bool,
) -> (BuildStats, Arc<ReadLog>) {
    let source = Arc::new(ReadLog {
        inner: NativeFs::new(root),
        reads: Mutex::default(),
        listings: Mutex::default(),
        one_tick,
    });
    let config = parse_project_config(
        r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
    )
    .unwrap();
    let mut session = ProjectBuildHost::open(
        source.clone(),
        Arc::new(NativeFs::new(root)),
        &config,
        support::options(),
    )
    .await
    .unwrap();
    if keep_first_build {
        session.keep_first_build();
    }
    let pipeline = BuiltinPipeline::new();
    let stats = session.build(&pipeline).await.unwrap();
    (stats, source)
}

#[tokio::test]
async fn an_unchanged_project_reuses_its_build_reading_only_manifests() {
    let dir = project(OLD);
    let (first, read) = build(dir.path()).await;
    assert_eq!(first.files_written, 3);
    assert_eq!(read.len(), 3);
    assert!(dir.path().join(INPUTS).is_file());

    let (second, read) = build(dir.path()).await;
    assert_eq!(second.files_written, 0);
    assert_eq!(second.files_discovered, 3);
    assert_eq!(read, ["BP/manifest.json"]);
}

#[tokio::test]
async fn a_stamp_from_before_graph_keying_cannot_skip_a_rebuild() {
    let dir = project(OLD);
    build(dir.path()).await;

    // Version 4 could attest to stale outputs left by a partial build.
    let path = dir
        .path()
        .join("salp/.local/cache/build/production_stamp.json");
    let mut stamp: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    stamp["version"] = 4.into();
    std::fs::write(path, serde_json::to_vec(&stamp).unwrap()).unwrap();

    let (_, read) = build(dir.path()).await;
    assert!(read.iter().any(|path| path == "BP/entities/a.json"));
}

/// Write `path` as `cp -p` or an unpacked archive leaves it.
fn replace_keeping_time(path: &Path, from: &str, to: &str) {
    let modified = std::fs::metadata(path).unwrap().modified().unwrap();
    let text = std::fs::read_to_string(path).unwrap();
    let other = text.replace(from, to);
    assert!(other != text && other.len() == text.len());
    std::fs::write(path, &other).unwrap();
    let file = std::fs::File::options().write(true).open(path).unwrap();
    file.set_modified(modified).unwrap();
}

#[tokio::test]
async fn a_replaced_output_that_kept_its_size_and_time_is_written_again() {
    let dir = project(OLD);
    let output = dir.path().join("out/BP/entities/a.json");
    build(dir.path()).await;
    let text = std::fs::read_to_string(&output).unwrap();
    // Old enough for the next build to trust it without a read.
    let file = std::fs::File::options().write(true).open(&output).unwrap();
    file.set_modified(SystemTime::now() - OLD).unwrap();
    drop(file);
    build(dir.path()).await;

    replace_keeping_time(&output, "\"a\"", "\"b\"");
    assert_eq!(build(dir.path()).await.0.files_written, 1);
    assert_eq!(std::fs::read_to_string(&output).unwrap(), text);
}

#[tokio::test]
async fn a_replaced_file_that_kept_its_size_and_time_is_built() {
    let dir = project(OLD);
    let source = dir.path().join("BP/entities/a.json");
    build(dir.path()).await;
    replace_keeping_time(&source, "\"a\"", "\"b\"");

    assert_eq!(build(dir.path()).await.0.files_written, 1);
    // Recorded again, so it is trusted without a read.
    let (stats, read) = build(dir.path()).await;
    assert_eq!(
        (stats.files_written, read),
        (0, vec!["BP/manifest.json".to_owned()])
    );
}

#[cfg(unix)]
#[tokio::test]
async fn files_with_new_permissions_are_read_once() {
    use std::os::unix::fs::PermissionsExt;
    let dir = project(OLD);
    build(dir.path()).await;
    for path in ["BP/entities/a.json", "BP/entities/b.json"] {
        let private = std::fs::Permissions::from_mode(0o600);
        std::fs::set_permissions(dir.path().join(path), private).unwrap();
    }
    let (stats, read) = build(dir.path()).await;
    assert_eq!((stats.files_written, read.len()), (0, 3));
    let (stats, read) = build(dir.path()).await;
    assert_eq!(
        (stats.files_written, read),
        (0, vec!["BP/manifest.json".to_owned()])
    );
}

/// A project with files of the same size and time in a folder outside its packs.
fn project_with_a_spare_folder() -> tempfile::TempDir {
    let dir = project(OLD);
    // Windows tells files apart only by when they changed, and its clock ticks
    // every 16 ms. Files of both folders could otherwise share a tick.
    if cfg!(windows) {
        std::thread::sleep(Duration::from_millis(50));
    }
    write(dir.path(), "spare/a.json", r#"{"id":"x"}"#, OLD);
    write(dir.path(), "spare/b.json", r#"{"id":"y"}"#, OLD);
    for name in ["a.json", "b.json"] {
        let used = std::fs::metadata(dir.path().join("BP/entities").join(name)).unwrap();
        let spare = dir.path().join("spare").join(name);
        let spare = std::fs::File::options().write(true).open(spare).unwrap();
        spare.set_modified(used.modified().unwrap()).unwrap();
    }
    dir
}

/// A rename changes the folders, but nothing about the files in them.
fn swap_folders(root: &Path) {
    let [used, spare, away] = ["BP/entities", "spare", "away"].map(|path| root.join(path));
    std::fs::rename(&used, &away).unwrap();
    std::fs::rename(&spare, &used).unwrap();
    std::fs::rename(&away, &spare).unwrap();
}

#[tokio::test]
async fn swapped_folders_are_built() {
    let dir = project_with_a_spare_folder();
    build(dir.path()).await;
    swap_folders(dir.path());
    assert_eq!(build(dir.path()).await.0.files_written, 2);
    let output = std::fs::read_to_string(dir.path().join("out/BP/entities/a.json")).unwrap();
    assert!(output.contains("\"x\""), "{output}");
}

/// Linux tells the time of a change only to a few milliseconds.
#[cfg(unix)]
#[tokio::test]
async fn swapped_folders_from_one_tick_of_the_clock_are_built() {
    let dir = project_with_a_spare_folder();
    build_logged(dir.path(), false, true).await;
    let (_, source) = build_logged(dir.path(), false, true).await;
    let mut reads = source.take_reads();
    reads.retain(|path| path.starts_with("BP/"));
    assert_eq!(reads, ["BP/manifest.json"]);
    swap_folders(dir.path());
    let (stats, _) = build_logged(dir.path(), false, true).await;
    assert_eq!(stats.files_written, 2);
}

#[tokio::test]
async fn a_session_notices_swapped_folders() {
    let dir = project_with_a_spare_folder();
    let fs = Arc::new(NativeFs::new(dir.path()));
    let config = parse_project_config(r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#).unwrap();
    let mut session = ProjectBuildHost::open(fs.clone(), fs, &config, support::options())
        .await
        .unwrap();
    session.build(&BuiltinPipeline::new()).await.unwrap();
    swap_folders(dir.path());
    let changes = [salp_project::BuildChange::Directory("BP/entities".into())];
    let changed = session.apply_changes(&changes).await.unwrap();
    assert_eq!(
        changed.changed,
        ["BP/entities/a.json", "BP/entities/b.json"]
    );
}

/// Folders listed by a fresh session's build.
async fn listings(root: &Path) -> usize {
    let (_, source) = build_logged(root, false, false).await;
    let listed = *source.listings.lock().unwrap();
    listed
}

#[tokio::test]
async fn unchanged_folders_skip_the_walk_and_an_added_file_is_still_found() {
    let dir = project(OLD);
    age_folders(dir.path(), OLD);
    build(dir.path()).await;
    // The clock of Windows can be too coarse for the first build to see that
    // folder times change with their entries. A later one tries again.
    if cfg!(windows) {
        listings(dir.path()).await;
    }
    // The first build saw the folders; aging them again keeps them trusted.
    assert_eq!(listings(dir.path()).await, 0);

    write(dir.path(), "BP/entities/c.json", r#"{"id":"c"}"#, OLD);
    let (added, _) = build(dir.path()).await;
    assert_eq!(added.files_written, 1);
}

#[tokio::test]
async fn an_edited_source_builds_again() {
    let dir = project(OLD);
    build(dir.path()).await;
    write(
        dir.path(),
        "BP/entities/a.json",
        r#"{"id":"edited"}"#,
        OLD / 2,
    );
    let (stats, read) = build(dir.path()).await;
    assert_eq!(stats.files_written, 1);
    assert!(read.len() >= 3);
    let output = std::fs::read_to_string(dir.path().join("out/BP/entities/a.json")).unwrap();
    assert!(output.contains("edited"), "{output}");
}

#[tokio::test]
async fn an_added_source_or_a_deleted_output_builds_again() {
    let dir = project(OLD);
    build(dir.path()).await;
    write(dir.path(), "BP/entities/c.json", r#"{"id":"c"}"#, OLD);
    let (added, _) = build(dir.path()).await;
    assert_eq!(added.files_written, 1);

    std::fs::remove_file(dir.path().join("out/BP/entities/b.json")).unwrap();
    let (repaired, _) = build(dir.path()).await;
    assert_eq!(repaired.files_written, 1);
    assert!(dir.path().join("out/BP/entities/b.json").is_file());
}

#[tokio::test]
async fn sources_edited_just_before_a_build_are_never_trusted() {
    let dir = project(Duration::ZERO);
    build(dir.path()).await;
    // They're recorded as unverified, so the next build reads them again.
    assert!(dir.path().join(INPUTS).exists());
    let (stats, read) = build(dir.path()).await;
    assert!(read.len() >= 3, "{read:?}");
    assert_eq!(stats.files_written, 0);
}

#[tokio::test]
async fn a_session_that_keeps_its_first_build_reads_its_sources() {
    let dir = project(OLD);
    build(dir.path()).await;
    let (stats, read) = build_with(dir.path(), true).await;
    assert_eq!(stats.files_written, 0);
    assert_eq!(read.len(), 3, "{read:?}");
}

//! Reproducible project capture and saved-source lifecycle. See docs/backend-performance.md.
use camino::{Utf8Path, Utf8PathBuf};
use salp_analysis::{capture, Analysis, CapturePolicy};
use salp_fs::{MemFs, NativeFs, PathKey, PathTable, ProjectFs};
use salp_workspace::{SearchQuery, SourceContent, WorkspaceSources};
use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

#[path = "support/heap.rs"]
mod heap;

/// Time one step, then report its heap calls, requested bytes and change in
/// live bytes, and the process peak. Counts are zero in a timing build.
macro_rules! phase {
    ($name:expr,$body:expr) => {{
        let before = heap::sample();
        let start = Instant::now();
        let value = black_box($body);
        let ns = start.elapsed().as_nanos();
        let after = heap::sample();
        println!(
            "{},{ns},{},{},{},{}",
            $name,
            after[0] - before[0],
            after[1] - before[1],
            after[2] as i64 - before[2] as i64,
            after[3]
        );
        value
    }};
}

fn main() {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(run());
}

fn reset_pack_walk(root: &std::path::Path) {
    let record = root
        .join(salp_fs::layout::CACHE_DIR)
        .join("discovery/pack-files.json");
    if record.exists() {
        std::fs::remove_file(record).unwrap();
    }
}

async fn run() {
    let mut args = std::env::args().skip(1);
    let count: usize = args.next().map_or(100_000, |n| n.parse().unwrap());
    let width: usize = args.next().map_or(500, |n| n.parse().unwrap());
    assert!(count >= 128 && width > 0);
    let root = std::path::PathBuf::from(format!("target/workspace-fixture-{count}-{width}"));
    if !root.exists() {
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("config.json"),
            r#"{"name":"bench","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        for i in 0..count {
            let folder = root.join(format!("BP/entities/{:06}", i / width));
            if i % width == 0 {
                std::fs::create_dir_all(&folder).unwrap();
            }
            std::fs::write(
                folder.join(format!("{i:06}.json")),
                format!(
                    r#"{{"minecraft:entity":{{"description":{{"identifier":"bench:e{i}"}}}}}}"#
                ),
            )
            .unwrap();
        }
    }
    if args.next().as_deref() == Some("seed") {
        return;
    }
    reset_pack_walk(&root);
    println!("phase,ns,calls,bytes,live_delta,process_peak");
    let fs: Arc<dyn ProjectFs> = if std::env::var_os("MEM").is_some() {
        let files = std::iter::once((
            "config.json".to_owned(),
            std::fs::read(root.join("config.json")).unwrap(),
        ))
        .chain((0..count).map(|i| {
            let path = format!("BP/entities/{:06}/{i:06}.json", i / width);
            let bytes = std::fs::read(root.join(&path)).unwrap();
            (path, bytes)
        }))
        .collect::<Vec<_>>();
        let mem = phase!("populate", MemFs::with_files(files));
        let root = Utf8Path::new("");
        phase!("list", mem.read_dir(root).await.unwrap());
        Arc::new(mem)
    } else {
        Arc::new(NativeFs::new(&root))
    };
    let sources = Arc::new(WorkspaceSources::default());
    let open = async |sources: &WorkspaceSources| {
        capture(
            sources,
            fs.as_ref(),
            "file:///probe",
            CapturePolicy::packs(Utf8Path::new("config.json"), false),
            &|_, _| {},
        )
        .await
    };
    phase!(
        "config",
        capture(
            &sources,
            fs.as_ref(),
            "file:///probe",
            CapturePolicy::config_only(),
            &|_, _| {}
        )
        .await
        .unwrap()
    );
    let cold = phase!("open", open(&sources).await.unwrap());
    assert_eq!(cold.files.len(), count + 1);
    let warm = phase!("warm", open(&sources).await.unwrap());
    assert_eq!(cold, warm);
    drop(warm);
    let paths = cold
        .files
        .iter()
        .filter(|f| f.path.starts_with("BP/"))
        .map(|f| Utf8PathBuf::from(&f.path))
        .collect::<Vec<_>>();
    if std::env::var_os("INDEX").is_some() {
        let mut analysis = phase!("analysis", Analysis::try_new().unwrap());
        phase!("install", analysis.install_project(cold).unwrap());
        let index = phase!("index", analysis.project_index().unwrap());
        eprintln!("index {:016x}", index.declarations_fingerprint());
        phase!("index_again", analysis.project_index().unwrap());
    } else {
        drop(cold)
    }
    phase!(
        "paths",
        PathTable::from_paths(paths.iter().map(|p| p.as_str()))
    );
    phase!(
        "reverse",
        PathTable::from_paths(paths.iter().rev().map(|p| p.as_str()))
    );
    let build = sources.filesystem(fs.clone());
    phase!("build_reads", {
        for batch in paths.chunks(512) {
            for read in build.read_shared_sources(batch).await.unwrap().unwrap() {
                black_box(read.unwrap());
            }
        }
    });
    phase!("search_reads", {
        for batch in paths.chunks(512) {
            for read in sources.read_shared_found(fs.as_ref(), batch).await.unwrap() {
                black_box(read.unwrap());
            }
        }
    });
    let query = SearchQuery {
        pattern: "bench:absent".into(),
        case_sensitive: true,
        whole_word: false,
        regex: false,
        include_globs: vec![],
        exclude_globs: vec![],
        expected_revision: None,
    };
    assert!(phase!("search", sources.snapshot(None).find(&query).unwrap()).is_empty());
    let path = &paths[count / 2];
    let key = PathKey::from(path);
    phase!(
        "edit",
        sources.set_overlays("a", [(key.clone(), SourceContent::from("edited"))].into())
    );
    phase!("overlay", sources.snapshot(Some("a")));
    let held = phase!("saved", sources.snapshot(None));
    let overlay = phase!("overlay_held", sources.snapshot(Some("a")));
    assert_eq!(overlay.source(path), Some("edited"));
    phase!(
        "save_held",
        sources.set_saved(path.clone(), Some(SourceContent::from("saved")))
    );
    assert_ne!(held.source(path), Some("saved"));
    phase!("release", drop((overlay, held)));
    phase!(
        "save",
        sources.set_saved(path.clone(), Some(SourceContent::from("saved again")))
    );
    phase!("watch", {
        sources.invalidate(path);
        sources.read_shared(fs.as_ref(), path).await.unwrap()
    });
    phase!("burst", {
        for path in &paths[..128] {
            sources.invalidate(path);
        }
        for read in sources
            .read_shared_found(fs.as_ref(), &paths[..128])
            .await
            .unwrap()
        {
            black_box(read.unwrap());
        }
    });
    phase!("rename", {
        sources.forget(path);
        sources.set_saved("BP/moved.json".into(), Some(SourceContent::from("saved")));
    });
    phase!("delete", sources.forget(Utf8Path::new("BP/moved.json")));
    phase!("churn", {
        for n in 0..64 {
            let path = Utf8PathBuf::from(format!("BP/temp{n}.json"));
            sources.set_saved(path.clone(), Some(SourceContent::from("new")));
            sources.forget(&path);
        }
    });
    phase!("directory_rename", {
        sources.forget(Utf8Path::new("BP/entities/000000"));
        for p in paths.iter().take(width) {
            sources.set_saved(
                Utf8Path::new("BP/moved").join(p.file_name().unwrap()),
                Some(SourceContent::from("moved")),
            );
        }
    });
    phase!(
        "directory_delete",
        sources.forget(Utf8Path::new("BP/moved"))
    );
    phase!("close", drop((build, sources, paths)));
    let reopened = WorkspaceSources::default();
    let snapshot = phase!("reopen", open(&reopened).await.unwrap());
    assert_eq!(snapshot.files.len(), count + 1);
}

#[test]
fn cold_open_removes_the_previous_pack_walk() {
    let root = std::env::temp_dir().join(format!("salp-open-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let record = root
        .join(salp_fs::layout::CACHE_DIR)
        .join("discovery/pack-files.json");
    std::fs::create_dir_all(record.parent().unwrap()).unwrap();
    std::fs::write(&record, "previous walk").unwrap();
    reset_pack_walk(&root);
    let retained = record.exists();
    std::fs::remove_dir_all(root).unwrap();
    assert!(!retained);
}

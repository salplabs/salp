//! Index builds that writes overtake, before and after they start.
use super::*;
use std::sync::{atomic::AtomicUsize, mpsc};
use std::time::Duration;

const PATH: &str = "BP/entities/e0.json";
const LIMIT: Duration = Duration::from_secs(60);

fn entity(name: &str) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{name}"}},"components":{{}}}}}}"#
    )
}

fn snapshot(first: &str, files: usize) -> crate::WorkspaceSnapshot {
    crate::WorkspaceSnapshot {
        root_uri: "file:///project".into(),
        config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
        files: (0..files)
            .map(|index| crate::WorkspaceFileEntry {
                bytes: None,
                path: format!("BP/entities/e{index}.json"),
                source: if index == 0 {
                    entity(first)
                } else {
                    entity(&format!("e{index}"))
                }
                .into(),
            })
            .collect(),
        revision: 0,
    }
}

fn install(mut analysis: Analysis, files: usize) -> Analysis {
    analysis.install_project(snapshot("e0", files)).unwrap();
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(warmup) = analysis.background_warmup.take() {
        warmup.join();
    }
    analysis
}

/// Run `write` while this thread keeps `jobs` unstarted. A write that waits
/// for them fails the test instead of hanging it.
fn write_past(
    mut analysis: Analysis,
    jobs: &[IndexJob],
    write: impl FnOnce(&mut Analysis) + Send + 'static,
) -> Analysis {
    assert!(!jobs.is_empty());
    let (done, finished) = mpsc::channel();
    std::thread::spawn(move || {
        write(&mut analysis);
        let _ = done.send(analysis);
    });
    finished
        .recv_timeout(LIMIT)
        .expect("a write waited for an index build that had not started")
}

fn assert_stale(jobs: Vec<IndexJob>) {
    for job in jobs {
        let revision = job.revision;
        let result = run_index(job);
        assert_eq!(result.revision, revision);
        assert!(
            !result.complete,
            "a revoked build claimed revision {revision}"
        );
    }
}

#[test]
fn unstarted_builds_hold_back_no_kind_of_write() {
    type Write = fn(&mut Analysis);
    let uri = "file:///project/BP/entities/e0.json";
    let writes: [(&str, Write); 7] = [
        ("open", |analysis| {
            let uri = "file:///project/BP/entities/e0.json";
            analysis.open_document(uri.into(), "json".into(), 1, entity("open"), true);
        }),
        ("commit", |analysis| {
            assert!(analysis.commit_project_now());
        }),
        ("disk", |analysis| {
            assert!(analysis.apply_workspace_file_change(
                "BP/entities/e1.json",
                Some(&entity("disk")),
                None
            ));
        }),
        ("delete", |analysis| {
            assert!(analysis.apply_workspace_file_change("BP/entities/e2.json", None, None));
        }),
        ("build", |analysis| analysis.set_build(Some(&[]))),
        ("close", |analysis| {
            analysis.close_document("file:///project/BP/entities/e0.json");
        }),
        ("install", |analysis| {
            analysis.install_project(snapshot("new", 3)).unwrap();
        }),
    ];
    let mut analysis = install(Analysis::try_new().unwrap(), 4);
    for (name, write) in writes {
        println!("{name}");
        let jobs = (0..3)
            .map(|_| analysis.prepare_index().unwrap())
            .collect::<Vec<_>>();
        analysis = write_past(analysis, &jobs, write);
        assert_stale(jobs);
        assert!(run_index(analysis.prepare_index().unwrap()).complete);
    }
    assert!(!analysis.is_open(uri));
    let fresh = install_named("new", 3);
    assert_eq!(analysis.sweep_inputs(), fresh.sweep_inputs());
}

fn install_named(first: &str, files: usize) -> Analysis {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.install_project(snapshot(first, files)).unwrap();
    analysis
}

#[test]
fn a_finished_build_is_the_live_analysis_memo() {
    let executions = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&executions);
    let analysis = install(
        Analysis::try_new_observed(Box::new(move |event| {
            if matches!(event.kind, salsa::EventKind::WillExecute { .. }) {
                observed.fetch_add(1, Ordering::Relaxed);
            }
        }))
        .unwrap(),
        4,
    );
    let job = analysis.prepare_index().unwrap();
    let before = executions.load(Ordering::Relaxed);
    let result = std::thread::spawn(move || run_index(job)).join().unwrap();
    assert!(result.complete);
    let built = executions.load(Ordering::Relaxed);
    assert!(built > before, "the worker built the index");
    assert!(analysis.sweep_inputs().is_some());
    assert_eq!(executions.load(Ordering::Relaxed), built);
}

#[test]
fn a_write_cancels_a_build_that_started() {
    let armed = Arc::new(AtomicBool::new(false));
    let writing = Arc::new(AtomicBool::new(false));
    let (started, has_started) = mpsc::channel();
    let (arm, flag) = (Arc::clone(&armed), Arc::clone(&writing));
    let mut analysis = install(
        Analysis::try_new_observed(Box::new(move |event| match event.kind {
            // Stay inside the build's first query until a write cancels it.
            salsa::EventKind::WillExecute { .. } if arm.swap(false, Ordering::AcqRel) => {
                let _ = started.send(());
                let start = std::time::Instant::now();
                while !flag.load(Ordering::Acquire) && start.elapsed() < LIMIT {
                    std::thread::yield_now();
                }
            }
            salsa::EventKind::DidSetCancellationFlag => flag.store(true, Ordering::Release),
            _ => {}
        }))
        .unwrap(),
        4,
    );
    let job = analysis.prepare_index().unwrap();
    writing.store(false, Ordering::Release);
    armed.store(true, Ordering::Release);
    let worker = std::thread::spawn(move || run_index(job));
    has_started.recv_timeout(LIMIT).unwrap();
    assert!(analysis.apply_workspace_file_change(PATH, Some(&entity("edited")), None));
    assert!(!worker.join().unwrap().complete);
    assert!(run_index(analysis.prepare_index().unwrap()).complete);
    assert_eq!(
        analysis.sweep_inputs(),
        install_named("edited", 4).sweep_inputs()
    );
}

/// Both arms hold one unstarted build for 5 ms while an edit arrives. The
/// control holds a plain database handle, as index builds used to.
#[test]
#[ignore = "manual performance probe; no timing assertions"]
fn measure_edit_past_an_unstarted_build() {
    let mut analysis = install(Analysis::try_new().unwrap(), 3000);
    let uri = "file:///project/BP/entities/e0.json";
    analysis.open_document(uri.into(), "json".into(), 1, entity("e0"), true);
    assert!(run_index(analysis.prepare_index().unwrap()).complete);
    let mut edits = [Vec::new(), Vec::new(), Vec::new()];
    let mut prepares = Vec::new();
    for round in 0..126 {
        let arm = round % 3;
        let start = std::time::Instant::now();
        let job = analysis.prepare_index().unwrap();
        prepares.push(start.elapsed());
        let held: Option<Box<dyn std::any::Any + Send>> = match arm {
            0 => None,
            1 => Some(Box::new(analysis.db.clone())),
            _ => Some(Box::new(job)),
        };
        let (ready, is_ready) = mpsc::channel();
        let holder = std::thread::spawn(move || {
            ready.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(5));
            drop(held);
        });
        is_ready.recv().unwrap();
        let start = std::time::Instant::now();
        analysis.open_document(
            uri.into(),
            "json".into(),
            round + 2,
            entity(&format!("v{round}")),
            true,
        );
        edits[arm as usize].push(start.elapsed());
        holder.join().unwrap();
        analysis.commit_project_now();
        assert!(run_index(analysis.prepare_index().unwrap()).complete);
    }
    let print = |label: &str, times: &mut Vec<Duration>| {
        times.sort_unstable();
        println!(
            "{label}: p50 {:?} p95 {:?} max {:?} ({} samples)",
            times[times.len() / 2],
            times[times.len() * 95 / 100],
            times[times.len() - 1],
            times.len()
        );
    };
    for (label, times) in ["edit, nothing held", "edit, held handle", "edit, held job"]
        .iter()
        .zip(&mut edits)
    {
        print(label, times);
    }
    print("prepare_index", &mut prepares);
}

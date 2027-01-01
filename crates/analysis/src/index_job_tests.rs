//! Index builds that writes overtake, before and after they start.
use super::*;
use std::sync::mpsc;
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
        ("build", |analysis| {
            analysis.set_build(Some(&Default::default()))
        }),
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
fn a_finished_build_is_what_the_live_analysis_reads() {
    let analysis = install(Analysis::try_new().unwrap(), 4);
    let job = analysis.prepare_index().unwrap();
    let (snapshot, input) = (job.db.clone(), job.input);
    let result = std::thread::spawn(move || run_index(job)).join().unwrap();
    assert!(result.complete);
    let built = Arc::clone(crate::queries::project_index(&snapshot, input));
    assert!(Arc::ptr_eq(&built, &analysis.project_index().unwrap()));
}

#[test]
fn a_write_during_a_build_stops_it_and_leaves_no_stale_index() {
    let mut analysis = install(Analysis::try_new().unwrap(), 4);
    let job = analysis.prepare_index().unwrap();
    let (started, inside) = mpsc::channel();
    let (resume, edited) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        // The first stop check precedes the build, the second follows one file.
        crate::live_database::tests::at_check(
            1,
            move |_| {
                started.send(()).unwrap();
                edited
                    .recv_timeout(LIMIT)
                    .expect("write waited for the build");
            },
            || run_index(job),
        )
    });
    inside.recv_timeout(LIMIT).expect("build did not start");
    assert!(analysis.apply_workspace_file_change(PATH, Some(&entity("edited")), None));
    resume.send(()).unwrap();
    assert!(!worker.join().unwrap().complete);
    assert!(run_index(analysis.prepare_index().unwrap()).complete);
    assert_eq!(
        analysis.sweep_inputs(),
        install_named("edited", 4).sweep_inputs()
    );
}

/// Reinstalling keeps one project's worth of files, text and index, whether
/// it is the same project again or another one.
#[test]
fn reinstalled_projects_leave_nothing_of_the_last_one() {
    let other = |round: usize| {
        let mut other = snapshot("e0", 40);
        other.root_uri = format!("file:///project{round}");
        for (index, file) in other.files.iter_mut().enumerate() {
            file.path = format!("BP/entities/r{round}_{index}.json");
        }
        other
    };
    let mut analysis = install(Analysis::try_new().unwrap(), 40);
    let uri = "file:///project/BP/entities/e0.json";
    analysis.open_document(uri.into(), "json".into(), 1, entity("open"), true);
    analysis.commit_project_now();
    let first = Arc::downgrade(&analysis.project_index().unwrap());
    let old = analysis.project_source("BP/entities/e1.json").unwrap();
    let mut indexes = vec![first];
    for round in 0..4 {
        let mut config = other(round);
        config.files.clear();
        analysis.install_project_config(config).unwrap();
        analysis.install_project(other(round)).unwrap();
        indexes.push(Arc::downgrade(&analysis.project_index().unwrap()));
        let mut fresh = Analysis::try_new().unwrap();
        fresh.install_project(other(round)).unwrap();
        assert_eq!(analysis.sweep_inputs(), fresh.sweep_inputs());
    }
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(warmup) = analysis.background_warmup.take() {
        warmup.join();
    }
    // The open document moved out of the project it was opened in.
    assert!(analysis.db.len() <= 41, "{} inputs", analysis.db.len());
    let live = || indexes.iter().filter(|index| index.strong_count() > 0);
    // Threads that warmed an earlier project stop after the file they are on,
    // and hold that project until then.
    let patience = std::time::Instant::now() + Duration::from_secs(10);
    while live().count() > 1 && std::time::Instant::now() < patience {
        std::thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(
        live().count(),
        1,
        "only the installed project's index is held"
    );
    let held = analysis
        .db
        .changed_since(0)
        .filter(|file| file.revision(&analysis.db).same(&old));
    assert_eq!(held.count(), 0, "the old project's text is freed");
    // The same project again keeps every input.
    let handles = analysis.db.len();
    analysis.install_project(other(3)).unwrap();
    assert_eq!(analysis.db.len(), handles);
}

/// Both arms hold one unstarted build for 5 ms while an edit arrives. The
/// control holds a plain database snapshot.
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

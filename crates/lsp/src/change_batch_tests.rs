//! Batches of workspace changes: their cost and what they leave queued.

use std::time::Instant;

use salp_analysis::{WorkspaceChanges, WorkspaceFileEntry, WorkspaceSnapshot};
use serde_json::json;

use crate::Dispatcher;

fn path(index: usize) -> String {
    format!("BP/functions/{:03}/f{index:05}.mcfunction", index / 100)
}

fn server(files: usize) -> Dispatcher {
    let mut server = Dispatcher::with_workspace(WorkspaceSnapshot {
        root_uri: "file:///salp/project".into(),
        config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
        files: (0..files)
            .map(|index| WorkspaceFileEntry {
                path: path(index),
                source: "say old\n".into(),
                bytes: None,
            })
            .collect(),
        revision: 0,
    })
    .unwrap();
    server.handle(json!({
        "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"capabilities": {}}
    }));
    // One worker, so files are published in the order they are analyzed.
    server.enable_workspace_diagnostics(1);
    server.warm_project_index();
    server
}

fn apply(server: &mut Dispatcher, changes: &[(String, Option<&str>)]) {
    let mut batch = WorkspaceChanges::default();
    for (path, source) in changes {
        let source = source.map(|text| server.analysis().reuse_saved_text(path, text));
        server.write_workspace_file(&mut batch, path, source, None);
    }
    server.commit_workspace_changes(batch);
}

/// `cargo test-crate salp_lsp --lib change_batch_cost -- --ignored --nocapture`
#[test]
#[ignore = "prints timings"]
fn change_batch_cost() {
    let timed = |run: &mut dyn FnMut()| {
        let start = Instant::now();
        run();
        start.elapsed().as_secs_f64() * 1e3
    };
    let best = |run: &mut dyn FnMut() -> [f64; 3]| {
        let rounds = (0..7).map(|_| run());
        rounds.reduce(|a, b| std::array::from_fn(|at| a[at].min(b[at])))
    };
    for files in [4_096, 16_384] {
        let ascending = (0..files).map(path).collect::<Vec<_>>();
        let descending = ascending.iter().rev().cloned().collect::<Vec<_>>();
        for (name, paths) in [("ascending", &ascending), ("descending", &descending)] {
            let changes = paths.iter().map(|path| (path.clone(), Some("say new\n")));
            let changes = changes.collect::<Vec<_>>();
            let times = best(&mut || {
                let mut server = server(files);
                let queue = |server: &mut Dispatcher| {
                    for path in paths {
                        server.workspace_diagnostics.file_changed(path);
                    }
                };
                let new = timed(&mut || queue(&mut server));
                let again = timed(&mut || queue(&mut server));
                [new, again, timed(&mut || apply(&mut server, &changes))]
            });
            eprintln!("{files} files {name}, ms: queue, queue again, change all {times:.2?}");
        }
        for created in [256, 1_024] {
            let paths = (0..created)
                .map(|index| format!("BP/functions/{:03}/new{index}.mcfunction", index % 40));
            let created = paths
                .map(|path| (path, Some("say new\n")))
                .collect::<Vec<_>>();
            let deleted = created.iter().map(|(path, _)| (path.clone(), None));
            let deleted = deleted.collect::<Vec<_>>();
            let times = best(&mut || {
                let mut server = server(files);
                let create = timed(&mut || apply(&mut server, &created));
                [create, timed(&mut || apply(&mut server, &deleted)), 0.0]
            });
            let [create, delete, _] = times.unwrap();
            let count = created.len();
            eprintln!("{files} files, ms: create {count} {create:.2}, delete them {delete:.2}");
        }
    }
}

/// Every published `(uri, message count)` in order, until nothing is left.
fn drain(server: &mut Dispatcher) -> Vec<(String, usize)> {
    let start = Instant::now();
    let mut published = Vec::new();
    while server.has_deferred_work() {
        assert!(start.elapsed().as_secs() < 30, "diagnostics never settled");
        for message in server.poll_diagnostics(true) {
            if message["method"] == "textDocument/publishDiagnostics" {
                let params = &message["params"];
                let count = params["diagnostics"].as_array().unwrap().len();
                published.push((params["uri"].as_str().unwrap().to_owned(), count));
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    published
}

#[test]
fn a_batch_is_one_project_change_and_ends_like_single_changes() {
    const BROKEN: &str = "notacommand\n";
    let changes = [
        (path(7), Some(BROKEN)),
        ("BP/functions/new.mcfunction".to_owned(), Some(BROKEN)),
        (path(3), None),
        (path(3), Some(BROKEN)),
        (path(5), Some(BROKEN)),
        (path(5), None),
        (path(7), Some("say fine\n")),
        (path(2), Some("say old\n")),
        ("BP/functions/001".to_owned(), None),
        ("BP/functions/new.mcfunction".to_owned(), Some("say new\n")),
        (path(1), Some(BROKEN)),
        (path(9), Some(BROKEN)),
    ];
    let start = || {
        let mut server = server(150);
        drain(&mut server);
        server.workspace_diagnostics.take_submitted();
        server
    };
    let (mut batch, mut single) = (start(), start());
    let revision = batch.analysis().project_revision();
    apply(&mut batch, &changes);
    assert_eq!(batch.analysis().project_revision(), revision + 1);
    for (path, source) in &changes {
        single.apply_workspace_file_change(path, *source, None);
    }
    // 1, 3, 5, 7 and 9, the 50 files of the folder and the folder itself, and
    // the new file; the file whose text stayed the same is not analyzed.
    for server in [&batch, &single] {
        assert_eq!(server.workspace_diagnostics.queued_and_in_flight(), (57, 0));
        assert!(!server.workspace_diagnostics.is_queued(&path(2)));
    }
    let published = [&mut batch, &mut single].map(|server| {
        let published = drain(server);
        (published, server.workspace_diagnostics.take_submitted())
    });
    assert_eq!(published[0], published[1]);
    let uri = |index| format!("file:///salp/project/{}", path(index));
    let [(published, submitted), _] = published;
    assert_eq!(submitted[..4], [1, 3, 7, 9].map(uri));
    assert_eq!(
        submitted[4],
        "file:///salp/project/BP/functions/new.mcfunction"
    );
    let broken = published.into_iter().filter(|(_, count)| *count > 0);
    let broken = broken.map(|(uri, _)| uri).collect::<Vec<_>>();
    assert_eq!(broken, [1, 3, 9].map(uri));
    assert_eq!(
        batch.analysis().closed_project_files(),
        single.analysis().closed_project_files()
    );
}

#[test]
fn opening_a_document_takes_its_file_off_the_queue() {
    let mut server = server(10);
    drain(&mut server);
    let new = "BP/functions/new.mcfunction";
    apply(
        &mut server,
        &[
            (path(4), Some("say a\n")),
            (new.to_owned(), Some("say b\n")),
        ],
    );
    assert_eq!(server.workspace_diagnostics.queued_and_in_flight(), (2, 0));
    for (left, path) in [(1, new), (0, &path(4))] {
        server.workspace_diagnostics.document_opened(path);
        assert_eq!(
            server.workspace_diagnostics.queued_and_in_flight(),
            (left, 0)
        );
    }
}

#[test]
fn a_batch_without_writes_stops_no_running_job() {
    let mut server = server(1);
    let jobs = server.prepare_lint(&[path(0)]);
    apply(&mut server, &[]);
    assert!(jobs.run().is_some());
    let jobs = server.prepare_lint(&[path(0)]);
    apply(&mut server, &[(path(0), Some("say new\n"))]);
    assert!(jobs.run().is_none());
}

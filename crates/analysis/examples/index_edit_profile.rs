//! How long the project index takes to catch up with one edit, through the
//! analysis the language server runs.
//!
//! `cargo run --release -p salp_analysis --example index_edit_profile -- [files] [edits]`
//!
//! Installs a project of entities and functions, then edits one entity, first
//! as typing in an open document and then as a change on disk, and times the
//! commit and the `sweep_inputs` call that rebuilds the index after each edit.
//! A declaration edit changes the entity's identifier; a body edit changes
//! only its health.
//!
//! With `PROJECT=<dir>`, it installs that project's `BP`, `RP` and `SP` packs
//! instead (other files as empty asset stubs, like a host's snapshot) and
//! times only the install and the first index build.

use std::time::{Duration, Instant};

use salp_analysis::{Analysis, DocumentContentChange, WorkspaceFileEntry, WorkspaceSnapshot};

const EDITED: &str = "BP/entities/e_00000.json";

fn entity(i: usize, identifier: &str, health: usize) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{identifier}","is_spawnable":true,"properties":{{"demo:state_{i}":{{"type":"int","range":[0,3],"default":0}}}}}},"component_groups":{{"demo:baby_{i}":{{"minecraft:is_baby":{{}}}}}},"components":{{"minecraft:health":{{"value":{health}}},"minecraft:type_family":{{"family":["demo","mob"]}}}},"events":{{"demo:grow_{i}":{{"remove":{{"component_groups":["demo:baby_{i}"]}}}}}}}}}}"#
    )
}

fn project(count: usize) -> WorkspaceSnapshot {
    WorkspaceSnapshot {
        root_uri: "file:///workspace".into(),
        config_source: r#"{"name":"profile","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#
            .into(),
        files: (0..count)
            .map(|i| {
                if i % 2 == 0 {
                    WorkspaceFileEntry {
                        bytes: None,
                        path: format!("BP/entities/e_{i:05}.json"),
                        source: entity(i, &format!("e{i}"), 10).into(),
                    }
                } else {
                    WorkspaceFileEntry {
                        bytes: None,
                        path: format!("BP/functions/f_{i:05}.mcfunction"),
                        source: format!("say {i}\n").into(),
                    }
                }
            })
            .collect(),
        revision: 0,
    }
}

/// A snapshot of the packs under `root`.
fn project_at(root: &std::path::Path) -> WorkspaceSnapshot {
    fn walk(root: &std::path::Path, dir: &std::path::Path, files: &mut Vec<WorkspaceFileEntry>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(root, &path, files);
                continue;
            }
            let relative = path.strip_prefix(root).expect("inside root");
            files.push(WorkspaceFileEntry {
                bytes: None,
                path: relative.to_string_lossy().replace('\\', "/"),
                source: std::fs::read_to_string(&path).unwrap_or_default().into(),
            });
        }
    }
    let mut files = Vec::new();
    for pack in ["BP", "RP", "SP"] {
        walk(root, &root.join(pack), &mut files);
    }
    WorkspaceSnapshot {
        root_uri: "file:///workspace".into(),
        config_source: r#"{"name":"profile","packs":{"behaviorPack":"BP","resourcePack":"RP","skinPack":"SP"}}"#
            .into(),
        files,
        revision: 0,
    }
}

/// Average commit and index rebuild time of `edits` edits made by `edit`.
fn measure(
    analysis: &mut Analysis,
    edits: usize,
    mut edit: impl FnMut(&mut Analysis, usize),
) -> (Duration, Duration) {
    let (mut commit, mut index) = (Duration::ZERO, Duration::ZERO);
    for round in 0..edits {
        edit(analysis, round);
        let started = Instant::now();
        analysis.commit_project_now();
        commit += started.elapsed();
        let started = Instant::now();
        std::hint::black_box(analysis.sweep_inputs());
        index += started.elapsed();
    }
    (commit / edits as u32, index / edits as u32)
}

fn main() {
    let mut args = std::env::args().skip(1);
    let count = args
        .next()
        .map_or(5_000, |n| n.parse().expect("file count"));
    let edits = args.next().map_or(40, |n| n.parse().expect("edit count"));

    let mut analysis = Analysis::try_new().expect("analysis");
    let root = std::env::var_os("PROJECT").map(std::path::PathBuf::from);
    let snapshot = root.as_deref().map_or_else(|| project(count), project_at);
    let files = snapshot.files.len();
    let started = Instant::now();
    analysis.install_project(snapshot).expect("project");
    println!("install_project, {files} files: {:.2?}", started.elapsed());
    let started = Instant::now();
    std::hint::black_box(analysis.sweep_inputs());
    println!("first index build: {:.2?}", started.elapsed());
    if root.is_some() {
        return;
    }

    let report = |label: &str, (commit, index): (Duration, Duration)| {
        println!("{label:<28} commit {commit:>9.2?}  index {index:>9.2?}");
    };
    let uri = format!("file:///workspace/{EDITED}");
    analysis.open_document(uri.clone(), "json".into(), 1, entity(0, "e0", 10), false);
    analysis.commit_project_now();
    std::hint::black_box(analysis.sweep_inputs());
    let mut version = 1;
    for (label, declaration) in [
        ("typing, declaration edit", true),
        ("typing, body edit", false),
    ] {
        let timing = measure(&mut analysis, edits, |analysis, round| {
            version += 1;
            let text = if declaration {
                entity(0, &format!("typed_{round}"), 10)
            } else {
                entity(0, "e0", 11 + round)
            };
            let change = analysis
                .prepare_document_change(
                    &uri,
                    version,
                    vec![DocumentContentChange { range: None, text }],
                )
                .expect("change");
            assert!(analysis.apply_document_change(change, false));
        });
        report(label, timing);
    }
    analysis.close_document(&uri);
    analysis.commit_project_now();
    std::hint::black_box(analysis.sweep_inputs());
    for (label, declaration) in [("disk, declaration edit", true), ("disk, body edit", false)] {
        let timing = measure(&mut analysis, edits, |analysis, round| {
            let text = if declaration {
                entity(0, &format!("saved_{round}"), 10)
            } else {
                entity(0, "e0", 11 + round)
            };
            analysis.apply_workspace_file_change(EDITED, Some(&text), None);
        });
        report(label, timing);
    }
}

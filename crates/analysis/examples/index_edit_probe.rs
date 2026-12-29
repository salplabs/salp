//! Time cold project indexing and committed edits on a real project directory.
//!
//! `cargo run --release -p salp_analysis --example index_edit_probe -- <project> [entity.json] [edits]`
//!
//! Each edit replaces one open entity document, commits it to the project and
//! then reads `project_index()` plus the diagnostics planner fingerprint.
//! "value" edits add a top-level key no lookup reads; "identifier" edits rename
//! the entity, which every cross-file consumer must observe. Each edit also
//! runs the open document's diagnostics, and `queries` reports how often each
//! Salsa query executed per phase (summed over that phase's edits).
//! The malformed phase alternates a truncated identifier and a valid rename.
//! Stderr gives version, total edit ms (prepare through references), the
//! (reference ms, incoming, outgoing) tuple, then Rust allocation calls,
//! requested bytes, live and process peak live bytes. Compile separately
//! with SALP_PERF_ALLOCATIONS=1 for counts. Normal timing builds report zero.
use salp_analysis::{run_diagnostics, Analysis, DocumentContentChange, WorkspaceSnapshot};
use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Instant;

type Executions = Arc<Mutex<Vec<salsa::IngredientIndex>>>;

/// Query executions since the last call, as sorted `"name":count` JSON members.
fn take_queries(analysis: &Analysis, executions: &Executions) -> String {
    let mut counts = BTreeMap::<String, usize>::new();
    for index in std::mem::take(&mut *executions.lock().unwrap()) {
        *counts
            .entry(analysis.ingredient_debug_name(index))
            .or_default() += 1;
    }
    let members: Vec<_> = counts
        .iter()
        .map(|(name, count)| format!("\"{name}\":{count}"))
        .collect();
    format!("{{{}}}", members.join(","))
}

#[path = "support/heap.rs"]
mod heap;
mod support;

fn median(values: &mut [f64]) -> f64 {
    values.sort_by(f64::total_cmp);
    values[values.len() / 2]
}

fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1e3
}

fn main() {
    let mut args = std::env::args().skip(1);
    let root = std::path::PathBuf::from(args.next().expect("project dir"));
    let target = args
        .next()
        .unwrap_or_else(|| "BP/entities/allay.json".into());
    let edits = args.next().map_or(7, |count| count.parse().unwrap());
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let config_source = std::fs::read_to_string(root.join("config.json")).unwrap();
    let mut files = Vec::new();
    support::Files {
        index_binaries: false,
        skip_git: false,
    }
    .collect(&root, &root, &mut files);
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let count = files.len();
    let original = files
        .iter()
        .find(|file| file.path == target)
        .expect("target file")
        .source
        .to_string();
    let identifier = original
        .split("\"identifier\"")
        .nth(1)
        .and_then(|rest| rest.split('"').nth(1))
        .expect("entity identifier")
        .to_owned();

    let executions = Executions::default();
    let sink = Arc::clone(&executions);
    let mut analysis = Analysis::try_new_observed(Box::new(move |event| {
        if let salsa::EventKind::WillExecute { database_key } = event.kind {
            sink.lock().unwrap().push(database_key.ingredient_index());
        }
    }))
    .unwrap();
    let start = Instant::now();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///probe".into(),
            config_source,
            files,
            revision: 1,
        })
        .unwrap();
    let install_ms = ms(start);
    let first = analysis.project_index().unwrap();
    let cold_ms = ms(start);
    let cold_heap = heap::sample();
    let references = |analysis: &Analysis| {
        let start = Instant::now();
        let report = analysis.file_references(&target).unwrap();
        (ms(start), report.incoming.len(), report.outgoing.len())
    };
    let cold_refs = references(&analysis);
    eprintln!("cold heap {cold_heap:?}, refs {cold_refs:?}");
    // Identical cross-file facts across builds yield identical fingerprints.
    let cold_digest = first.declarations_fingerprint();
    let cold_queries = take_queries(&analysis, &executions);

    let uri = analysis.project_file_uri(&target).unwrap();
    analysis.open_document(uri.clone(), "json".into(), 1, original.clone(), false);
    analysis.commit_project_now();
    let _ = analysis.project_index();
    let _ = analysis.sweep_inputs();
    let diagnostics = |analysis: &Analysis| {
        let start = Instant::now();
        let job = analysis
            .prepare_document_diagnostics(&uri, Arc::new(AtomicBool::new(false)))
            .unwrap();
        assert!(run_diagnostics(job).findings.is_some());
        ms(start)
    };
    diagnostics(&analysis);
    let cancelled = analysis
        .prepare_document_diagnostics(&uri, Arc::new(AtomicBool::new(true)))
        .unwrap();
    let start = Instant::now();
    assert!(run_diagnostics(cancelled).findings.is_none());
    eprintln!("cancel {:.4} ms", ms(start));
    let open_queries = take_queries(&analysis, &executions);

    let mut version = 1;
    let mut previous = first;
    let mut run = |analysis: &mut Analysis, text: String| {
        version += 1;
        let before = heap::sample();
        let total = Instant::now();
        let change = analysis
            .prepare_document_change(
                &uri,
                version,
                vec![DocumentContentChange { range: None, text }],
            )
            .unwrap();
        let start = Instant::now();
        assert!(analysis.apply_document_change(change, false));
        analysis.commit_project_now();
        let commit = ms(start);
        let start = Instant::now();
        let index = analysis.project_index().unwrap();
        let index_ms = ms(start);
        let start = Instant::now();
        let _ = analysis.sweep_inputs();
        let downstream = ms(start);
        let diagnostics_ms = diagnostics(analysis);
        let refs = references(analysis);
        let elapsed = ms(total);
        let after = heap::sample();
        eprintln!(
            "edit {version} {elapsed:.5} {refs:?} {} {} {} {}",
            after[0] - before[0],
            after[1] - before[1],
            after[2],
            after[3]
        );
        let reused = Arc::ptr_eq(&previous, &index);
        previous = index;
        (commit, index_ms, downstream, diagnostics_ms, reused)
    };
    let mut report = Vec::new();
    for kind in ["value", "identifier", "malformed"] {
        let (mut commits, mut indexes, mut downstream, mut checks, mut reused) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new(), 0);
        for edit in 0..edits {
            let text = match kind {
                "value" => original.replacen('{', &format!("{{\"salp_probe\":{edit},"), 1),
                "malformed" if edit % 2 == 0 => {
                    original[..original.find(&identifier).unwrap()].to_owned()
                }
                _ => original.replace(&identifier, &format!("{identifier}_probe{edit}")),
            };
            let (commit, index, after, check, same) = run(&mut analysis, text);
            commits.push(commit);
            indexes.push(index);
            downstream.push(after);
            checks.push(check);
            reused += usize::from(same);
        }
        report.push(format!(
            "\"{kind}\":{{\"commit_ms\":{:.3},\"index_ms\":{:.3},\"fingerprint_ms\":{:.3},\"diagnostics_ms\":{:.3},\"reused\":{reused},\"queries\":{}}}",
            median(&mut commits),
            median(&mut indexes),
            median(&mut downstream),
            median(&mut checks),
            take_queries(&analysis, &executions),
        ));
    }
    let final_digest = analysis.project_index().unwrap().declarations_fingerprint();
    println!(
        "{{\"files\":{count},\"edits\":{edits},\"install_ms\":{install_ms:.3},\"cold_ms\":{cold_ms:.3},\"cold_queries\":{cold_queries},\"open_queries\":{open_queries},{},\"digest\":\"{cold_digest:016x}/{final_digest:016x}\"}}",
        report.join(",")
    );
}

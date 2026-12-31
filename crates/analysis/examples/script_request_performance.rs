//! Reproducible production-path script request/capture benchmark.
//! Build once, copy the binary, then run paired baseline/candidate trials with
//! identical arguments. No timing assertions; each line is a JSON result.
use salp_analysis::{Analysis, WorkspaceFileEntry, WorkspaceSnapshot};
use serde_json::{json, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

struct MeasuredAllocator;
static TRACK: AtomicBool = AtomicBool::new(false);
static COUNT_ALLOCATIONS: AtomicBool = AtomicBool::new(false);
static ALLOCATIONS: AtomicU64 = AtomicU64::new(0);
static ALLOCATED_BYTES: AtomicU64 = AtomicU64::new(0);
#[global_allocator]
static ALLOCATOR: MeasuredAllocator = MeasuredAllocator;

// SAFETY: allocation/deallocation are delegated unchanged to System. Counters
// do not allocate and include work on the real native checker request thread.
unsafe impl GlobalAlloc for MeasuredAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let pointer = unsafe { System.alloc(layout) };
        record(layout.size());
        pointer
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { System.dealloc(pointer, layout) }
    }
    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let pointer = unsafe { System.realloc(pointer, layout, size) };
        record(size);
        pointer
    }
}
fn record(bytes: usize) {
    if TRACK.load(Ordering::Relaxed) {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        ALLOCATED_BYTES.fetch_add(bytes as u64, Ordering::Relaxed);
    }
}
fn option(name: &str, default: usize) -> usize {
    std::env::args()
        .collect::<Vec<_>>()
        .windows(2)
        .find(|pair| pair[0] == name)
        .map(|pair| pair[1].parse().expect("numeric argument"))
        .unwrap_or(default)
}
fn sample(
    label: &str,
    run: impl FnOnce() -> Value,
    output: &mut Vec<Value>,
    hash: &mut DefaultHasher,
) {
    ALLOCATIONS.store(0, Ordering::Relaxed);
    ALLOCATED_BYTES.store(0, Ordering::Relaxed);
    TRACK.store(COUNT_ALLOCATIONS.load(Ordering::Relaxed), Ordering::Relaxed);
    let start = Instant::now();
    let result = std::hint::black_box(run());
    let elapsed = start.elapsed().as_nanos() as u64;
    TRACK.store(false, Ordering::Relaxed);
    result.to_string().hash(hash);
    output.push(
        json!({"operation":label,"elapsed_ns":elapsed,"iterations":1,
        "allocations":ALLOCATIONS.load(Ordering::Relaxed),
        "allocatedBytes":ALLOCATED_BYTES.load(Ordering::Relaxed)}),
    );
}
fn request(analysis: &Analysis, method: &str, position: u32) -> Value {
    analysis
        .typescript_request(
            method,
            &json!({
                "textDocument":{"uri":"file:///script-perf/BP/scripts/main.ts"},
                "position":{"line":2,"character":position}
            }),
        )
        .expect("script request routed")
        .expect("script request succeeds")
}
fn capture(analysis: &Analysis) -> Value {
    let sources = analysis.typescript_sources().expect("script capture");
    json!({"files":sources.files.len(),
        "helper":sources.files.get("BP/scripts/helper.ts").map(|source| source.to_string())})
}
/// Time a complete warm sweep, optionally issuing a hover during it. Prepare
/// the lease first and stop the sweep timer on its own thread, before join.
fn turns(analysis: &mut Analysis, requests: usize, errors: usize) {
    let paths = analysis
        .typescript_sources()
        .unwrap()
        .files
        .keys()
        .filter(|p| p.ends_with(".ts"))
        .cloned()
        .collect::<Vec<_>>();
    let with_hover = std::env::args().any(|arg| arg == "--hover");
    let mut samples = Vec::new();
    let mut hash = DefaultHasher::new();
    let warm = analysis.prepare_lint(&paths).run().unwrap();
    let count = warm.iter().map(|file| file.findings.len()).sum::<usize>();
    assert_eq!(count, (paths.len() - 2) * errors);
    assert!(request(analysis, "textDocument/hover", 8)
        .to_string()
        .contains("health"));
    let mut accepted = 0;
    #[cfg(feature = "script-benchmark")]
    let mut missed = 0;
    #[cfg(not(feature = "script-benchmark"))]
    let missed = 0;
    while accepted < requests {
        #[cfg(feature = "script-benchmark")]
        {
            salp_analysis::SCRIPT_FILES_CHECKED.store(0, Ordering::Relaxed);
            salp_analysis::SCRIPT_FILES_AT_ENQUEUE.store(0, Ordering::Relaxed);
        }
        let jobs = analysis.prepare_lint(&paths);
        std::thread::scope(|scope| {
            let check = scope.spawn(move || {
                let start = Instant::now();
                let results = jobs.run().unwrap();
                (start.elapsed(), results)
            });
            if with_hover {
                #[cfg(not(feature = "script-benchmark"))]
                panic!("--hover requires --features script-benchmark");
                #[cfg(feature = "script-benchmark")]
                {
                    // Start after the first real checker result. Reject runs
                    // where scheduling let the worker finish before we asked.
                    let done = &salp_analysis::SCRIPT_FILES_CHECKED;
                    while done.load(Ordering::Acquire) == 0 && !check.is_finished() {
                        std::thread::yield_now();
                    }
                    let previous_hash = hash.clone();
                    sample(
                        "hover_during_sweep",
                        || request(analysis, "textDocument/hover", 8),
                        &mut samples,
                        &mut hash,
                    );
                    let queued = salp_analysis::SCRIPT_FILES_AT_ENQUEUE.load(Ordering::Acquire);
                    if !(1..paths.len()).contains(&queued) {
                        check.join().unwrap();
                        samples.pop();
                        hash = previous_hash;
                        missed += 1;
                        assert!(missed <= requests, "too few overlapping requests");
                        return;
                    }
                }
            }
            accepted += 1;
            let (elapsed, results) = check.join().unwrap();
            assert_eq!(results.len(), warm.len());
            for (file, expected) in results.iter().zip(&warm) {
                assert_eq!(file.findings, expected.findings);
                file.path.hash(&mut hash);
                for finding in &file.findings {
                    finding.message.hash(&mut hash);
                }
            }
            samples.push(json!({"operation":"sweep", "elapsed_ns":elapsed.as_nanos()}));
        });
    }
    println!(
        "{}",
        json!({"samples":samples, "resultHash": hash.finish(), "findings":count,"missed":missed})
    );
}

pub(crate) fn main() {
    let count_allocations = std::env::args().any(|argument| argument == "--allocations");
    COUNT_ALLOCATIONS.store(count_allocations, Ordering::Relaxed);
    let scripts = option("--scripts", 32).max(2);
    let json_files = option("--json", 256).max(1);
    let padding = option("--json-bytes", 8192);
    let requests = option("--requests", 20);
    let edits = option("--edits", 4);
    let root = "file:///script-perf";
    let main = "import { entity } from './helper';\nconst value = entity;\nvalue.health;\n";
    let helper = "export const entity = { health: 20, name: 'demo' };\n";
    let mut files = vec![
        WorkspaceFileEntry {
            bytes: None,
            path: "tsconfig.json".into(),
            source: salp_revision::Revision::from(
                r#"{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"Bundler","strict":true,"resolveJsonModule":true,"skipLibCheck":true,"noEmit":true},"include":["BP/scripts/**/*.ts"]}"#,
            ),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/scripts/main.ts".into(),
            source: salp_revision::Revision::from(main),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/scripts/helper.ts".into(),
            source: salp_revision::Revision::from(helper),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/config/player.json".into(),
            source: salp_revision::Revision::from(r#"{"health":20}"#),
        },
    ];
    let sweeps = std::env::args().any(|arg| arg == "--turns");
    let errors = if sweeps { option("--errors", 3) } else { 0 };
    let mistakes = (0..errors)
        .map(|i| format!("export const bad{i}: number = 'oops';\n"))
        .collect::<String>();
    for index in 0..scripts - 2 {
        files.push(WorkspaceFileEntry { bytes: None, path: format!("BP/scripts/module{index:05}.ts"),
            source: salp_revision::Revision::from(format!("export function fixture{index}(value: number): number {{ return value + {index}; }}\n{mistakes}")) });
    }
    for index in 0..json_files {
        files.push(WorkspaceFileEntry {
            bytes: None,
            path: format!("BP/entities/entity{index:05}.json"),
            source: salp_revision::Revision::from(format!(
                r#"{{"fixture":{index},"padding":"{}"}}"#,
                "x".repeat(padding)
            )),
        });
    }
    let mut fixture_hash = DefaultHasher::new();
    let source_bytes: usize = files
        .iter()
        .map(|file| {
            file.path.hash(&mut fixture_hash);
            file.source.hash(&mut fixture_hash);
            file.source.len()
        })
        .sum();
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: root.into(),
            config_source: r#"{"name":"perf","packs":{"behaviorPack":"BP"}}"#.into(),
            files,
            revision: 1,
        })
        .unwrap();
    analysis.open_document(
        format!("{root}/BP/scripts/main.ts"),
        "typescript".into(),
        1,
        main.into(),
        true,
    );
    if sweeps {
        turns(&mut analysis, requests, errors);
        return;
    }
    let mut output = Vec::new();
    let mut output_hash = DefaultHasher::new();
    if std::env::args().any(|arg| arg == "--capture-edits") {
        sample(
            "cold_capture",
            || capture(&analysis),
            &mut output,
            &mut output_hash,
        );
        let imports = std::env::args().any(|arg| arg == "--imports");
        let json_only = std::env::args().any(|arg| arg == "--json-only");
        for index in 0..edits {
            if !json_only {
                // The checker may still own the previous immutable snapshot.
                let previous = analysis.typescript_sources().unwrap();
                analysis.open_document(
                    format!("{root}/BP/scripts/helper.ts"),
                    "typescript".into(),
                    2 * index as i32 + 2,
                    if imports {
                        format!("{helper}import '../config/player.json';")
                    } else {
                        format!("{helper}// edit {index}")
                    },
                    true,
                );
                sample(
                    "shared_script_capture",
                    || capture(&analysis),
                    &mut output,
                    &mut output_hash,
                );
                drop(previous);
                analysis.open_document(
                    format!("{root}/BP/scripts/helper.ts"),
                    "typescript".into(),
                    2 * index as i32 + 3,
                    helper.into(),
                    true,
                );
                sample(
                    "script_capture",
                    || capture(&analysis),
                    &mut output,
                    &mut output_hash,
                );
            }
            analysis.open_document(
                format!("{root}/BP/entities/entity00000.json"),
                "json".into(),
                index as i32 + 1,
                format!(r#"{{"fixture":{}}}"#, index + 1),
                true,
            );
            sample(
                "json_capture",
                || capture(&analysis),
                &mut output,
                &mut output_hash,
            );
        }
        println!(
            "{}",
            json!({"samples":output, "resultHash":output_hash.finish(), "fixtureHash":fixture_hash.finish()})
        );
        return;
    }
    let cold = request(&analysis, "textDocument/completion", 6);
    assert!(
        !cold.is_null(),
        "completion fixture must produce a real result"
    );
    assert!(request(&analysis, "textDocument/hover", 8)
        .to_string()
        .contains("health"));
    if std::env::args().any(|arg| arg == "--editor-edits") {
        let uri = format!("{root}/BP/scripts/main.ts");
        for index in 0..edits {
            let version = 2 * index as i32 + 2;
            sample(
                "edit_diagnostics",
                || {
                    analysis.open_document(
                        uri.clone(),
                        "typescript".into(),
                        version,
                        format!("{main}const bad: string = 42;"),
                        true,
                    );
                    let job = analysis
                        .prepare_document_diagnostics(&uri, Arc::new(AtomicBool::new(false)))
                        .unwrap();
                    let result = salp_analysis::run_diagnostics(job);
                    let found = result.findings.unwrap();
                    assert!(found.iter().any(|f| f.code.as_deref() == Some("2322")));
                    json!(found.into_iter().map(|f| f.message).collect::<Vec<_>>())
                },
                &mut output,
                &mut output_hash,
            );
            let member = format!("fresh{index}");
            let source = main.replace("= entity;", &format!("= {{ ...entity, {member}: 1 }};"));
            sample(
                "edit_completion",
                || {
                    analysis.open_document(
                        uri.clone(),
                        "typescript".into(),
                        version + 1,
                        source,
                        true,
                    );
                    let list = request(&analysis, "textDocument/completion", 6);
                    let items = list.get("items").unwrap_or(&list).as_array().unwrap();
                    assert!(items.iter().any(|item| item["label"] == member));
                    list
                },
                &mut output,
                &mut output_hash,
            );
        }
        println!(
            "{}",
            json!({"samples":output, "resultHash":output_hash.finish()})
        );
        return;
    }
    for _ in 0..requests {
        sample(
            "warm_completion",
            || request(&analysis, "textDocument/completion", 6),
            &mut output,
            &mut output_hash,
        );
        sample(
            "warm_hover",
            || request(&analysis, "textDocument/hover", 8),
            &mut output,
            &mut output_hash,
        );
        sample(
            "warm_acquisition_capture",
            || capture(&analysis),
            &mut output,
            &mut output_hash,
        );
    }
    for index in 0..edits {
        let source = if index % 2 == 0 {
            "export const entity = { health: 'changed', name: 'demo' };\n"
        } else {
            helper
        };
        sample(
            "script_edit_completion",
            || {
                analysis.open_document(
                    format!("{root}/BP/scripts/helper.ts"),
                    "typescript".into(),
                    index as i32 + 2,
                    source.into(),
                    true,
                );
                request(&analysis, "textDocument/completion", 6)
            },
            &mut output,
            &mut output_hash,
        );
        sample(
            "after_script_hover",
            || request(&analysis, "textDocument/hover", 8),
            &mut output,
            &mut output_hash,
        );
        sample(
            "after_script_acquisition_capture",
            || capture(&analysis),
            &mut output,
            &mut output_hash,
        );
        let changed_json = format!(
            r#"{{"fixture":{},"padding":"{}"}}"#,
            index + 1,
            "x".repeat(padding)
        );
        sample(
            "json_edit_hover",
            || {
                analysis.apply_workspace_file_change(
                    "BP/entities/entity00000.json",
                    Some(&changed_json),
                    None,
                );
                request(&analysis, "textDocument/hover", 8)
            },
            &mut output,
            &mut output_hash,
        );
        sample(
            "after_json_completion",
            || request(&analysis, "textDocument/completion", 6),
            &mut output,
            &mut output_hash,
        );
        sample(
            "after_json_acquisition_capture",
            || capture(&analysis),
            &mut output,
            &mut output_hash,
        );
    }
    println!(
        "{}",
        json!({"fixtureHash":format!("{:016x}", fixture_hash.finish()),
        "resultHash":format!("{:016x}", output_hash.finish()), "scripts":scripts,"jsonFiles":json_files,
        "sourceBytes":source_bytes,"requests":requests,"edits":edits,
        "allocationsEnabled":count_allocations,"samples":output})
    );
}

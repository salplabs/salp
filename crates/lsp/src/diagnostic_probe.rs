//! Reusable real-dispatcher probe. Compile once, preserve the test executable,
//! and alternate baseline/candidate binaries after all compilers have stopped.
//! Run the ignored test with --exact diagnostic_probe::measure --nocapture.
use crate::{Dispatcher, WorkspaceFileEntry, WorkspaceSnapshot};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};
use std::time::{Duration, Instant};

const ROOT: &str = "file:///diagnostic-probe";
const ACTIVE: &str = "file:///diagnostic-probe/BP/entities/zz-active.json";

fn entity(index: usize, groups: usize, value: usize) -> String {
    let mut component_groups = serde_json::Map::new();
    for group in 0..groups {
        component_groups.insert(
            format!("state_{group}"),
            json!({
                "minecraft:health": {"value":20,"max":20},
                "minecraft:movement": {"value":0.2}
            }),
        );
    }
    serde_json::to_string_pretty(&json!({
        "format_version":"1.21.0",
        "minecraft:entity": {
            "description":{"identifier":format!("demo:entity_{index}"),"is_spawnable":true},
            "component_groups":component_groups,
            "components":{"minecraft:health":{"value":value,"max":20}}
        }
    }))
    .unwrap()
}

fn fingerprint(value: &impl serde::Serialize) -> String {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    serde_json::to_string(value).unwrap().hash(&mut hash);
    format!("{:016x}", hash.finish())
}

fn record(messages: Vec<Value>, published: &mut BTreeMap<String, Value>) -> bool {
    let mut active = false;
    for message in messages {
        if message["method"] != "textDocument/publishDiagnostics" {
            continue;
        }
        let uri = message["params"]["uri"].as_str().unwrap().to_owned();
        active |= uri == ACTIVE && message["params"]["version"] == 2;
        published.insert(uri, message["params"]["diagnostics"].clone());
    }
    active
}

#[test]
#[ignore = "manual performance probe; no timing assertions"]
fn measure() {
    let closed = std::env::var("SALP_PROBE_CLOSED")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1000);
    let open = std::env::var("SALP_PROBE_OPEN")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(20);
    let groups = std::env::var("SALP_PROBE_GROUPS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let script = std::env::var_os("SALP_PROBE_SCRIPT").is_some();
    let mut entries = Vec::new();
    let mut opened = Vec::new();
    for index in 0..open + closed {
        let path = if index + 1 == open {
            "BP/entities/zz-active.json".into()
        } else {
            format!("BP/entities/entity_{index:04}.json")
        };
        let source = entity(index, groups, 1);
        if index < open {
            opened.push((format!("{ROOT}/{path}"), source.clone()));
        }
        entries.push(WorkspaceFileEntry {
            bytes: None,
            path,
            source: source.into(),
        });
    }
    if script {
        entries.push(WorkspaceFileEntry {
            bytes: None,
            path: "BP/scripts/main.ts".into(),
            source: "export const value = 1;".into(),
        });
    }
    let fixture_hash = fingerprint(
        &entries
            .iter()
            .map(|entry| (&entry.path, entry.source.as_ref()))
            .collect::<Vec<_>>(),
    );
    let mut server = Dispatcher::with_workspace(WorkspaceSnapshot {
        root_uri:ROOT.into(),
        config_source:json!({"name":"Probe","namespace":"demo","targetVersion":"1.21.0","packs":{"behaviorPack":"BP"},"salp":{}}).to_string(),
        files:entries,revision:0
    }).unwrap();
    server.handle_deferred(json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{"capabilities":{},"initializationOptions":{"workspaceDiagnostics":true}}}));
    for (uri, source) in opened {
        server.handle_deferred(json!({"method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":source}}}));
    }
    let mut published = BTreeMap::new();
    let setup = Instant::now();
    while server.has_deferred_work() {
        record(
            server.poll_diagnostics_with_budget(true, Some(Duration::from_millis(4))),
            &mut published,
        );
        assert!(
            setup.elapsed() < Duration::from_secs(120),
            "initial diagnostics did not settle"
        );
        std::thread::sleep(Duration::from_millis(1));
    }
    let setup_ms = setup.elapsed().as_secs_f64() * 1000.0;
    server.diagnostics.take_submitted();
    server.workspace_diagnostics.take_submitted();
    let source = entity(open - 1, groups, 2);
    let line = source
        .lines()
        .position(|line| line.contains("\"components\""))
        .unwrap() as u32
        + 1;
    let start = Instant::now();
    server.handle_deferred(json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":ACTIVE,"version":2},"contentChanges":[{"text":source}]}}));
    let edit_ms = start.elapsed().as_secs_f64() * 1000.0;
    let mut active_ms = None;
    let mut settled_ms = None;
    let mut completions = Vec::new();
    let mut completion_output = None;
    let mut polls = Vec::new();
    let mut next_completion = Instant::now();
    loop {
        let poll_start = Instant::now();
        let messages = server.poll_diagnostics_with_budget(false, Some(Duration::from_millis(4)));
        polls.push(poll_start.elapsed().as_secs_f64() * 1000.0);
        if record(messages, &mut published) && active_ms.is_none() {
            active_ms = Some(start.elapsed().as_secs_f64() * 1000.0);
        }
        if !server.has_deferred_work() && settled_ms.is_none() {
            settled_ms = Some(start.elapsed().as_secs_f64() * 1000.0);
        }
        if completions.len() < 100 && Instant::now() >= next_completion {
            let request_start = Instant::now();
            let response = server.handle_deferred(json!({"jsonrpc":"2.0","id":100+completions.len(),"method":"textDocument/completion","params":{"textDocument":{"uri":ACTIVE},"position":{"line":line,"character":8}}}));
            completions.push(request_start.elapsed().as_secs_f64() * 1000.0);
            let mut result = response
                .into_iter()
                .find_map(|mut value| value.as_object_mut()?.remove("result"))
                .expect("completion response");
            let items = if result.is_array() {
                result.as_array_mut()
            } else {
                result.get_mut("items").and_then(Value::as_array_mut)
            };
            for item in items.into_iter().flatten() {
                item.as_object_mut().unwrap().remove("data");
            }
            let output = fingerprint(&result);
            if let Some(previous) = &completion_output {
                assert_eq!(
                    previous, &output,
                    "completion results changed during stable source"
                );
            }
            completion_output = Some(output);
            next_completion = Instant::now() + Duration::from_millis(10);
        }
        if settled_ms.is_some() && completions.len() == 100 {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(120),
            "edit work did not settle"
        );
        std::thread::sleep(Duration::from_millis(1));
    }
    println!(
        "SALP_PERF_JSON={}",
        json!({
            "workload":if script {"json_body_edit_with_script"} else {"json_body_edit_without_script"},
            "fixture_hash":fixture_hash,"iterations":1,
            "elapsed_ns":(settled_ms.unwrap()*1_000_000.0) as u64,
            "completion_ns":completions.iter().map(|ms| (ms*1_000_000.0) as u64).collect::<Vec<_>>(),
            "closed":closed,"open":open,"groups":groups,"script":script,
            "setup_ms":setup_ms,
            "edit_ms":edit_ms,"active_diagnostic_ms":active_ms,"settled_ms":settled_ms,
            "completion_ms":completions,"poll_ms":polls,
            "open_jobs":server.diagnostics.take_submitted(),
            "closed_jobs":server.workspace_diagnostics.take_submitted(),
            "final_diagnostics_hash":fingerprint(&published),"completion_hash":completion_output
        })
    );
}

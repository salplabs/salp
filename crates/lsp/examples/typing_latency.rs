//! Typing simulation: `didChange` and completion latency in a large project
//! while background analysis runs the way the service host drives it (a
//! 4 ms poll budget every 10 ms between keystrokes typed 80 ms apart).
//!
//! ```sh
//! SALP_BEDROCK_DATA=target/bedrock-data/salp-bedrock-0.1.0.bin \
//!   cargo run --release -p salp_lsp --example typing_latency -- [entities] [components]
//! ```
//!
//! `entities` project entities (each with a function, default 1500) and an
//! open entity with `components` invalid components (default 400). Set
//! `VALID=1` to type inside a string so the document stays valid JSON, and
//! `WORKSPACE_DIAGNOSTICS=1` to analyze closed files as the IDE does.
//! `ITEM_DEFAULTS=1` advertises Pegea’s shared edit ranges and snippet format.
//! `RESOLVE=1` measures encoded completion replies and resolving the first
//! suggestion separately. Decoding the reply is outside both timers.
//! `BURST=1` skips inter-keystroke sleeps and background polls; `OBS=1` emits
//! per-step nanosecond timings on stderr; `TRACE=1` prints each `[reply, resolved]`
//! JSON pair on stdout for output-equivalence checks.

use std::time::{Duration, Instant};

use salp_lsp::{Dispatcher, WorkspaceFileEntry, WorkspaceSnapshot};
use serde_json::{json, Value};

fn entity(index: usize, components: usize, broken: bool) -> String {
    let mut source = format!(
        "{{\n  \"format_version\": \"1.21.0\",\n  \"minecraft:entity\": {{\n    \"description\": {{ \"identifier\": \"demo:entity_{index}\", \"is_spawnable\": true, \"is_summonable\": true }},\n    \"components\": {{\n"
    );
    for component in 0..components {
        if broken {
            // Unknown components and wrong value types produce diagnostics.
            source.push_str(&format!(
                "      \"minecraft:not_a_component_{component}\": {{ \"value\": \"x\" }},\n"
            ));
        } else {
            source.push_str(&format!(
                "      \"minecraft:health\": {{ \"value\": {component}, \"max\": 20 }},\n"
            ));
        }
    }
    source.push_str("      \"minecraft:physics\": {}\n    }\n  }\n}\n");
    source
}

fn percentile(values: &mut [Duration], p: f64) -> Duration {
    values.sort();
    if values.is_empty() {
        return Duration::ZERO;
    }
    values[((values.len() - 1) as f64 * p).round() as usize]
}

fn main() {
    let mut args = std::env::args().skip(1);
    let files: usize = args.next().and_then(|v| v.parse().ok()).unwrap_or(1500);
    let components: usize = args.next().and_then(|v| v.parse().ok()).unwrap_or(400);
    let workspace_diagnostics = std::env::var("WORKSPACE_DIAGNOSTICS").is_ok();

    let mut entries = Vec::new();
    for index in 0..files {
        entries.push(WorkspaceFileEntry {
            bytes: None,
            path: format!("BP/entities/entity_{index}.json"),
            source: entity(index, 8, index % 10 == 0).into(),
        });
        entries.push(WorkspaceFileEntry {
            bytes: None,
            path: format!("BP/functions/f_{index}.mcfunction"),
            source: format!("say {index}\nfunction f_{}\n", (index + 1) % files).into(),
        });
    }
    let open_text = entity(99_999, components, true);
    entries.push(WorkspaceFileEntry {
        bytes: None,
        path: "BP/entities/open.json".into(),
        source: open_text.clone().into(),
    });
    let snapshot = WorkspaceSnapshot {
        root_uri: "file:///bench".into(),
        config_source: json!({"name": "Bench", "namespace": "demo", "targetVersion": "1.21.0",
            "packs": {"behaviorPack": "BP"}, "salp": {}})
        .to_string(),
        files: entries,
        revision: 0,
    };
    let started = Instant::now();
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    let mut options = json!({});
    if workspace_diagnostics {
        options = json!({"workspaceDiagnostics": true});
    }
    let capabilities = if std::env::var_os("ITEM_DEFAULTS").is_some() {
        json!({"textDocument": {"completion": {
            "completionItem": {"snippetSupport": true},
            "completionList": {"itemDefaults": ["commitCharacters", "editRange", "insertTextFormat"]}
        }}})
    } else {
        json!({})
    };
    server.handle(json!({"jsonrpc": "2.0", "id": 0, "method": "initialize",
        "params": {"capabilities": capabilities, "initializationOptions": options}}));
    let uri = "file:///bench/BP/entities/open.json";
    server.handle_deferred(json!({"jsonrpc": "2.0", "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": open_text}}}));
    // Settle the initial analysis like an idle host would.
    while server.has_deferred_work() {
        server.poll_encoded_diagnostics_with_budget(false, Some(Duration::from_millis(4)));
        std::thread::sleep(Duration::from_millis(10));
        if started.elapsed() > Duration::from_secs(120) {
            break;
        }
    }
    eprintln!(
        "setup {:?} ({} files, {} components in the open file)",
        started.elapsed(),
        files * 2,
        components
    );

    // Type `"minecraft:` into a new component line, one char per 80 ms,
    // asking for completion after each keystroke. VALID=1 types inside a
    // string value instead, so the document stays valid JSON and every
    // diagnostics pass runs full schema validation.
    let valid = std::env::var("VALID").is_ok();
    let line = 5 + components as u32;
    let mut text = open_text.clone();
    let insert_at = text.find("      \"minecraft:physics\"").unwrap();
    text.insert_str(
        insert_at,
        if valid {
            "      \"minecraft:type_family\": { \"family\": [\"\"] },\n"
        } else {
            "      \n"
        },
    );
    let mut version = 2;
    server.handle_deferred(json!({"jsonrpc": "2.0", "method": "textDocument/didChange",
        "params": {"textDocument": {"uri": uri, "version": version}, "contentChanges": [{"text": text.clone()}]}}));
    let typed = if valid {
        "monster_mob"
    } else {
        "\"minecraft:ph"
    };
    let resolve = std::env::var_os("RESOLVE").is_some();
    let burst = std::env::var_os("BURST").is_some();
    let obs = std::env::var_os("OBS").is_some();
    let trace = std::env::var_os("TRACE").is_some();
    let mut resolutions = Vec::new();
    let mut completion = Vec::new();
    let mut change = Vec::new();
    let mut polls = Vec::new();
    let start_column: u32 = if valid { 45 } else { 6 };
    let mut column = start_column;
    for (step, ch) in typed.chars().cycle().take(60).enumerate() {
        if step % typed.len() == 0 && step > 0 {
            // Start over on the same line.
            version += 1;
            let range = json!({"start": {"line": line, "character": start_column}, "end": {"line": line, "character": column}});
            server.handle_deferred(json!({"jsonrpc": "2.0", "method": "textDocument/didChange",
                "params": {"textDocument": {"uri": uri, "version": version}, "contentChanges": [{"range": range, "text": ""}]}}));
            column = start_column;
        }
        version += 1;
        let position = json!({"line": line, "character": column});
        let t = Instant::now();
        server.handle_deferred(json!({"jsonrpc": "2.0", "method": "textDocument/didChange",
            "params": {"textDocument": {"uri": uri, "version": version},
            "contentChanges": [{"range": {"start": position, "end": position}, "text": ch.to_string()}]}}));
        change.push(t.elapsed());
        column += 1;
        let t = Instant::now();
        let request = json!({"jsonrpc": "2.0", "id": 100 + step, "method": "textDocument/completion",
            "params": {"textDocument": {"uri": uri}, "position": {"line": line, "character": column}}});
        if resolve {
            let response = server.handle_deferred_encoded(request);
            completion.push(t.elapsed());
            let reply = response
                .into_iter()
                .map(|message| message.into_value())
                .find(|reply| reply["id"] == 100 + step)
                .expect("completion reply");
            let result = &reply["result"];
            let items = result
                .as_array()
                .or_else(|| result["items"].as_array())
                .expect("completion items");
            if let Some(first) = items.first() {
                let request = json!({"jsonrpc":"2.0","id":500+step,
                    "method":"completionItem/resolve","params":first});
                let t = Instant::now();
                let response = server.handle_deferred_encoded(request);
                resolutions.push(t.elapsed());
                let resolved = response
                    .into_iter()
                    .map(|message| message.into_value())
                    .find(|reply| reply["id"] == 500 + step)
                    .expect("resolve reply");
                assert_eq!(resolved["result"]["label"], first["label"]);
                if obs {
                    eprintln!(
                        "OBS {step} {} {} {} {}",
                        items.len(),
                        completion.last().unwrap().as_nanos(),
                        resolutions.last().unwrap().as_nanos(),
                        change.last().unwrap().as_nanos(),
                    );
                }
                if trace {
                    println!("{}", json!([reply, resolved]));
                }
            }
        } else {
            let response: Vec<Value> = server.handle_deferred(request);
            completion.push(t.elapsed());
            assert!(
                response.iter().any(|r| r.get("result").is_some()),
                "{response:?}"
            );
        }
        if burst {
            continue;
        }
        // Host polls every 10 ms until the next keystroke.
        let next = Instant::now() + Duration::from_millis(80);
        while Instant::now() < next {
            let t = Instant::now();
            server.poll_encoded_diagnostics_with_budget(false, Some(Duration::from_millis(4)));
            polls.push(t.elapsed());
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    let mut completion_first = completion.first().copied().into_iter().collect::<Vec<_>>();
    let mut completion_sustained = completion.iter().skip(1).copied().collect::<Vec<_>>();
    // The first keystroke after a pause, while background analysis (with
    // WORKSPACE_DIAGNOSTICS, a sweep of closed files) has resumed.
    let mut after_pause = Vec::new();
    let pause_runs = if burst { 0 } else { 5 };
    for _ in 0..pause_runs {
        let resume = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < resume {
            server.poll_encoded_diagnostics_with_budget(false, Some(Duration::from_millis(4)));
            std::thread::sleep(Duration::from_millis(10));
        }
        // Touching another file's declarations makes the next sweep cover
        // every closed file.
        server.apply_workspace_file_change(
            "BP/items/pause.json",
            Some(&format!("{{\"format_version\": \"1.21.0\", \"minecraft:item\": {{\"description\": {{\"identifier\": \"demo:pause_{version}\"}}, \"components\": {{}}}}}}")),
            None,
        );
        let resume = Instant::now() + Duration::from_millis(700);
        while Instant::now() < resume {
            server.poll_encoded_diagnostics_with_budget(false, Some(Duration::from_millis(4)));
            std::thread::sleep(Duration::from_millis(10));
        }
        version += 1;
        let position = json!({"line": line, "character": column});
        let t = Instant::now();
        server.handle_deferred(json!({"jsonrpc": "2.0", "method": "textDocument/didChange",
            "params": {"textDocument": {"uri": uri, "version": version},
            "contentChanges": [{"range": {"start": position, "end": position}, "text": "x"}]}}));
        column += 1;
        server.handle_deferred(json!({"jsonrpc": "2.0", "id": 9_000 + version, "method": "textDocument/completion",
            "params": {"textDocument": {"uri": uri}, "position": {"line": line, "character": column}}}));
        after_pause.push(t.elapsed());
    }

    // What one inline diagnostics pass costs (the WASM host runs it on the
    // request thread): synchronous didChange computes and publishes them.
    let mut inline = Vec::new();
    for _ in 0..pause_runs {
        version += 1;
        let position = json!({"line": line, "character": column});
        let t = Instant::now();
        server.handle(json!({"jsonrpc": "2.0", "method": "textDocument/didChange",
            "params": {"textDocument": {"uri": uri, "version": version},
            "contentChanges": [{"range": {"start": position, "end": position}, "text": "x"}]}}));
        inline.push(t.elapsed());
        column += 1;
    }
    for (name, values) in [
        ("after pause", &mut after_pause),
        ("inline diagnostics", &mut inline),
        ("didChange", &mut change),
        ("completion (first)", &mut completion_first),
        ("completion (sustained)", &mut completion_sustained),
        ("completion", &mut completion),
        ("resolve", &mut resolutions),
        ("poll", &mut polls),
    ] {
        if values.is_empty() {
            continue;
        }
        eprintln!(
            "{name:>22}: p50 {:>9.2?}  p95 {:>9.2?}  p99 {:>9.2?}  max {:>9.2?}",
            percentile(values, 0.5),
            percentile(values, 0.95),
            percentile(values, 0.99),
            percentile(values, 1.0)
        );
    }
}

//! Run with cargo run --profile fast-release -p salp_lsp --example revision_cost.
//! Counters include the dispatcher and any workers in this process.
use salp_lsp::Dispatcher;
use serde_json::json;
use std::{
    alloc::{GlobalAlloc, Layout, System},
    sync::atomic::{AtomicUsize, Ordering::Relaxed},
    time::{Duration, Instant},
};

struct Meter;
#[global_allocator]
static METER: Meter = Meter;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static BYTES: AtomicUsize = AtomicUsize::new(0);
static CALLS: AtomicUsize = AtomicUsize::new(0);
// SAFETY: forward the same pointers and layouts to System without allocating in the counters.
unsafe impl GlobalAlloc for Meter {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(l) };
        if !p.is_null() {
            LIVE.fetch_add(l.size(), Relaxed);
            BYTES.fetch_add(l.size(), Relaxed);
            CALLS.fetch_add(1, Relaxed);
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        LIVE.fetch_sub(l.size(), Relaxed);
        unsafe { System.dealloc(p, l) }
    }
}

fn sample(name: &str, n: usize, mut f: impl FnMut(usize)) -> usize {
    let mut times = Vec::with_capacity(n);
    let bytes = BYTES.load(Relaxed);
    let calls = CALLS.load(Relaxed);
    for i in 0..n {
        let t = Instant::now();
        f(i);
        times.push(t.elapsed().as_nanos());
    }
    let allocated = (BYTES.load(Relaxed) - bytes) / n;
    times.sort_unstable();
    println!(
        "{name} ns p50={} p95={} max={} bytes={} calls={} live={}",
        times[n / 2],
        times[(n - 1) * 95 / 100],
        times[n - 1],
        allocated,
        (CALLS.load(Relaxed) - calls) / n,
        LIVE.load(Relaxed)
    );
    allocated
}

/// Alternate a keystroke and its inverse while another editor stays open.
/// Wait for real publication of each revision, without a synthetic empty edit.
fn changing_revisions(server: &mut Dispatcher, uri: &str, source: &str) {
    let peer = "file:///workspace/peer.json";
    server.handle(json!({"method":"textDocument/didOpen","params":{
        "textDocument":{"uri":peer,"languageId":"json","version":1,"text":"{}"}
    }}));
    let full = server.handle(json!({"id":1,"method":"textDocument/semanticTokens/full",
        "params":{"textDocument":{"uri":uri}}}));
    let mut previous = full[0]["result"]["resultId"].as_str().unwrap().to_owned();
    drop(full);
    let at = source[..source.find("123").unwrap() + 3]
        .encode_utf16()
        .count();
    sample("edit_to_publication", 20, |i| {
        let version = i + 2;
        server.handle_deferred_encoded(json!({"method":"textDocument/didChange","params":{
            "textDocument":{"uri":uri,"version":version},
            "contentChanges":[{"range":{"start":{"line":0,"character":at},
                "end":{"line":0,"character":at+i%2}},"text":if i%2==0 {"4"} else {""}}]
        }}));
        let hover = server.handle_deferred_encoded(json!({"id":2,"method":"textDocument/hover",
            "params":{"textDocument":{"uri":uri},"position":{"line":0,"character":at-1}}}));
        assert_eq!(hover.len(), 1);
        let mut replies = server.handle_deferred_encoded(
            json!({"id":3,"method":"textDocument/semanticTokens/full/delta",
            "params":{"textDocument":{"uri":uri},"previousResultId":previous}}),
        );
        let until = Instant::now() + Duration::from_secs(10);
        let mut published = false;
        let mut updated = false;
        loop {
            for reply in replies.drain(..) {
                let message = reply.into_value();
                if message["id"] == 3 {
                    let result = &message["result"];
                    assert!(result["edits"].is_array());
                    previous = result["resultId"].as_str().unwrap().to_owned();
                    updated = true;
                } else if message["method"] == "textDocument/publishDiagnostics"
                    && message["params"]["uri"] == uri
                    && message["params"]["version"] == version
                {
                    published = true;
                }
            }
            if !server.has_deferred_work() {
                break;
            }
            assert!(Instant::now() < until);
            std::thread::yield_now();
            replies = server.poll_encoded_diagnostics_with_budget(true, None);
        }
        assert!(updated && published);
    });
    assert_eq!(
        server.analysis().document_info(uri).unwrap().text.as_ref(),
        source
    );
    for file in [uri, peer] {
        server.handle_deferred(
            json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":file}}}),
        );
    }
    println!("closed live={}", LIVE.load(Relaxed));
}

fn main() {
    let uri = "file:///workspace/bench.txt";
    let mut s = None;
    sample("cold", 1, |_| s = Some(Dispatcher::try_new().unwrap()));
    let mut s = s.unwrap();
    let mut text = "    texture_10000: { textures: textures/texture_10000 },\n".repeat(100_000);
    text.reserve_exact(1);
    let before = CALLS.load(Relaxed);
    let opened = sample("open", 5, |_| {
        s.handle_deferred(json!({
            "method": "textDocument/didOpen",
            "params": {"textDocument": {"uri": uri, "languageId": "plaintext", "version": 1, "text": text}}
        }));
    });
    let open_calls = (CALLS.load(Relaxed) - before) / 5;
    let bytes = sample("edit", 100, |i| {
        s.handle_deferred(json!({
            "method": "textDocument/didChange",
            "params": {
                "textDocument": {"uri": uri, "version": i + 2},
                "contentChanges": [{
                    "range": {
                        "start": {"line": 0, "character": 4},
                        "end": {"line": 0, "character": 4 + i % 2}
                    },
                    "text": if i % 2 == 0 { "x" } else { "" }
                }]
            }
        }));
    });
    sample("read_after_burst", 1, |_| {
        assert_eq!(s.analysis().document_info(uri).unwrap().text.as_ref(), text);
    });
    s.handle_deferred(json!({"method":"textDocument/didChange","params":{
        "textDocument":{"uri":uri,"version":102},
        "contentChanges":[{"range":{"start":{"line":0,"character":4},"end":{"line":0,"character":4}},"text":"x"}]}}));
    // Read every byte, including both sides of a single insertion. Keeping
    // the expected text outside the meter isolates the cost of the read.
    text.insert(4, 'x');
    let read = sample("read_after_insert", 1, |_| {
        let current = s.analysis().document_info(uri).unwrap();
        let mut rest = text.as_str();
        current.text.for_each_chunk(|chunk| {
            rest = rest.strip_prefix(chunk).expect("incorrect revision bytes");
        });
        assert!(rest.is_empty());
    });
    assert!(read < 1024, "reading shared text allocated {read} bytes");
    // The old revision is gone. Check a single contiguous UTF-8 view,
    // including the unchanged suffix, without a document-sized allocation.
    let contiguous = sample("contiguous_after_insert", 1, |_| {
        let current = s.analysis().document_info(uri).unwrap();
        assert_eq!(current.text.as_ref(), text);
    });
    assert!(
        contiguous < 1024,
        "contiguous read allocated {contiguous} bytes"
    );
    s.handle_deferred(
        json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}}),
    );
    drop(text);
    let uri = "file:///workspace/bench.json";
    let source = format!("[{}0]", "{\"name\":\"😀\",\"number\":123},\n".repeat(4000));
    s.handle(json!({
        "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": source}}
    }));
    let tokens = sample("tokens", 20, |_| {
        for id in 0..4 {
            s.handle_deferred_encoded(json!({
                "id": id, "method": "textDocument/semanticTokens/full",
                "params": {"textDocument": {"uri": uri}}
            }));
        }
        let until = Instant::now() + Duration::from_secs(10);
        let mut count = 0;
        while count < 4 {
            for r in s.poll_encoded_diagnostics_with_budget(true, None) {
                let body = r.into_json();
                assert!(body.contains("\"resultId\""));
                count += 1;
            }
            assert!(Instant::now() < until);
            std::thread::yield_now();
        }
        assert_eq!(count, 4);
    });
    assert!(!s.has_deferred_work());
    assert_eq!(
        sample("idle", 1000, |_| assert!(s.until_next_wake().is_none())),
        0
    );
    changing_revisions(&mut s, uri, &source);
    drop(source);
    let t = Instant::now();
    drop(s);
    println!("drop {:?} live={}", t.elapsed(), LIVE.load(Relaxed));
    let source = format!(
        "[{}0]",
        "{\"name\":\"😀\",\"number\":123},\n".repeat(10_000)
    );
    let index = salp_json::JsonSourceIndex::scan(&source);
    let at = source.rfind("123").unwrap();
    let before = CALLS.load(Relaxed);
    let keys = sample("keys", 1, |_| {
        assert_eq!(index.object_keys_at_offset_str(&source, at).len(), 2);
    });
    assert!(keys < 2_600_000, "key index allocated {keys} bytes");
    assert!(CALLS.load(Relaxed) - before < 4000);
    let mut server = Dispatcher::try_new().unwrap();
    let mut seed=Some(salp_lsp::WorkspaceSnapshot{
        root_uri:"file:///workspace".into(),
        config_source:r#"{"name":"startup","targetVersion":"1.26.50","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#.into(),
        files:(0..10_000).map(|i|salp_lsp::WorkspaceFileEntry{path:format!("BP/entities/{i:05}.json"),source:"{}".into(),bytes:None}).collect(),
        revision:1,
    });
    let installed = sample("seed", 1, |_| {
        server.set_workspace_snapshot(seed.take().unwrap()).unwrap()
    });
    assert_eq!(server.lint_sources().len(), 10_000);
    assert!(
        installed < 10_000_000,
        "snapshot allocated {installed} bytes"
    );
    // Change the revision on every request. Measure a full schema menu,
    // never a lookup of a result retained from the last call.
    let uri = "file:///workspace/BP/entities/00000.json";
    let source = r#"{"format_version":"1.21.0","minecraft:entity":{"components":{"minecraft:"#;
    server.handle_deferred(json!({"method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":source}}}));
    let mut menu = |i: usize| {
        let text = format!("{source}{}", if i.is_multiple_of(2) { "b" } else { "" });
        let column = text.len();
        server.handle_deferred(json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":i+2},"contentChanges":[{"text":text}]}}));
        let result=server.handle_deferred_encoded(json!({"id":i,"method":"textDocument/completion","params":{"textDocument":{"uri":uri},"position":{"line":0,"character":column}}}));
        assert!(result
            .into_iter()
            .any(|message| message.into_json().contains("minecraft:")));
    };
    menu(0);
    let menu_bytes = sample("menu", 20, |i| menu(i + 1));
    assert!(
        open_calls < 50,
        "repeated open averaged {open_calls} allocations"
    );
    assert!(
        menu_bytes < 480_000,
        "edit and completion allocated {menu_bytes} bytes"
    );
    // Requested bytes, including JSON-RPC envelopes. A splice must share the source.
    assert!(opened < 8_000_000, "open allocated {opened} bytes");
    assert!(bytes < 64_000, "one splice allocated {bytes} bytes");
    assert!(
        tokens < 2_800_000,
        "four token replies allocated {tokens} bytes"
    );
}

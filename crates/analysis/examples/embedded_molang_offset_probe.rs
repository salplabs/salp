//! Production Analysis request probe; compile this identical file at both revisions.
//! Timings exclude fixture/document preparation and response serialization.
use lsp_types::{CompletionItem, Hover, HoverParams, Position, SignatureHelp, SignatureHelpParams};
use salp_analysis::Analysis;
use salp_text::LineIndex;
use serde::Serialize;
use serde_json::{json, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::BTreeSet;
use std::hint::black_box;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Instant;

struct Counter;
const TRACK_ALLOCATIONS: bool = option_env!("SALP_PERF_ALLOCATIONS").is_some();
static COUNT: AtomicBool = AtomicBool::new(false);
static CALLS: AtomicU64 = AtomicU64::new(0);
static BYTES: AtomicU64 = AtomicU64::new(0);
#[inline(always)]
fn record(bytes: usize) {
    if TRACK_ALLOCATIONS && COUNT.load(Ordering::Relaxed) {
        CALLS.fetch_add(1, Ordering::Relaxed);
        BYTES.fetch_add(bytes as u64, Ordering::Relaxed);
    }
}
unsafe impl GlobalAlloc for Counter {
    #[inline(always)]
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        record(layout.size());
        unsafe { System.alloc(layout) }
    }
    #[inline(always)]
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        record(layout.size());
        unsafe { System.alloc_zeroed(layout) }
    }
    #[inline(always)]
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, bytes: usize) -> *mut u8 {
        record(bytes);
        unsafe { System.realloc(ptr, layout, bytes) }
    }
    #[inline(always)]
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}
#[global_allocator]
static ALLOCATOR: Counter = Counter;

const URI: &str = "file:///offset-probe/RP/animations/offset.animation.json";
const EXPRESSIONS: usize = 64;
#[derive(Clone, Copy)]
enum Operation {
    Completion(bool),
    Hover,
    Signature,
}
#[derive(Serialize)]
enum Response {
    Completion(Option<(Vec<CompletionItem>, bool)>),
    Hover(Option<Hover>),
    Signature(Option<SignatureHelp>),
}
struct Queries {
    positions: Vec<Position>,
    hover: Vec<HoverParams>,
    signature: Vec<SignatureHelpParams>,
}
impl Queries {
    fn new(positions: Vec<Position>) -> Self {
        let hover = positions
            .iter()
            .map(|position| {
                serde_json::from_value(json!({"textDocument":{"uri":URI},"position":position}))
                    .unwrap()
            })
            .collect();
        let signature = positions
            .iter()
            .map(|position| {
                serde_json::from_value(json!({"textDocument":{"uri":URI},"position":position}))
                    .unwrap()
            })
            .collect();
        Self {
            positions,
            hover,
            signature,
        }
    }
}
struct Case {
    name: &'static str,
    operation: Operation,
    queries: Queries,
}
impl Case {
    fn run(&self, analysis: &Analysis) -> Vec<Response> {
        self.queries
            .positions
            .iter()
            .enumerate()
            .map(|(i, position)| match self.operation {
                Operation::Completion(documentation) => Response::Completion(
                    analysis.completion_items_at(URI, *position, None, documentation),
                ),
                Operation::Hover => Response::Hover(analysis.hover(self.queries.hover[i].clone())),
                Operation::Signature => {
                    Response::Signature(analysis.signature_help(self.queries.signature[i].clone()))
                }
            })
            .collect()
    }
}
fn fixture(bytes: usize) -> (String, Vec<Case>) {
    let mut source = "// 😀 UTF-16 host prefix\n{\n\"format_version\":\"1.8.0\",\n".to_owned();
    let padding_start = source.len();
    source.push_str("// ordinary text\n\"animations\":{\n");
    let mut completions = Vec::new();
    let mut hover = Vec::new();
    let mut signature = Vec::new();
    for index in 0..EXPRESSIONS {
        source.push_str(&format!(
            "\"animation.offset_{index:03}\":{{\"loop\":true,\"start_delay\":\""
        ));
        let start = source.len();
        source.push_str("math.sin(q.life_time)");
        completions.push(start + 6); // math.s, independently positioned in 64 entries.
        hover.push(start + 6);
        signature.push(start + "math.sin(".len() + 1);
        source.push_str("\"}");
        source.push_str(if index + 1 == EXPRESSIONS {
            "\n"
        } else {
            ",\n"
        });
    }
    source.push_str("}}\n");
    // Padding adds realistic host lines without creating more embedded strings.
    let padding_rows = bytes.saturating_sub(source.len()).div_ceil(126).max(1);
    let mut padding = String::new();
    for row in 0..padding_rows {
        let text = if row % 64 == 0 {
            format!("😀{}", "x".repeat(118))
        } else {
            "x".repeat(122)
        };
        padding.push_str("// ");
        padding.push_str(&text);
        padding.push('\n');
    }
    source.insert_str(padding_start, &padding);
    for offsets in [&mut completions, &mut hover, &mut signature] {
        for offset in offsets {
            *offset += padding.len();
        }
    }
    let lines = LineIndex::new(&source);
    let positions = |offsets: &[usize]| {
        offsets
            .iter()
            .map(|offset| lines.position(&source, *offset))
            .collect()
    };
    let non_molang = vec![lines.position(&source, source.find("ordinary text").unwrap() + 4)];
    let cases = vec![
        Case {
            name: "embedded-completion",
            operation: Operation::Completion(false),
            queries: Queries::new(positions(&completions)),
        },
        Case {
            name: "embedded-completion-documentation",
            operation: Operation::Completion(true),
            queries: Queries::new(positions(&completions)),
        },
        Case {
            name: "embedded-hover",
            operation: Operation::Hover,
            queries: Queries::new(positions(&hover)),
        },
        Case {
            name: "embedded-signature",
            operation: Operation::Signature,
            queries: Queries::new(positions(&signature)),
        },
        Case {
            name: "non-molang-completion",
            operation: Operation::Completion(false),
            queries: Queries::new(non_molang.clone()),
        },
        Case {
            name: "non-molang-hover",
            operation: Operation::Hover,
            queries: Queries::new(non_molang.clone()),
        },
        Case {
            name: "non-molang-signature",
            operation: Operation::Signature,
            queries: Queries::new(non_molang),
        },
    ];
    (source, cases)
}
fn digest(bytes: &[u8]) -> String {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in bytes {
        hash = (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
    }
    format!("fnv1a64:{hash:016x}")
}
fn main() {
    let mut sizes = vec![8_192, 32_768, 524_288, 2_097_152];
    let mut batches = 3usize;
    let mut allocations = false;
    let mut outputs = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--sizes" => {
                sizes = args
                    .next()
                    .unwrap()
                    .split(',')
                    .map(|s| s.parse().unwrap())
                    .collect()
            }
            "--batches" => batches = args.next().unwrap().parse().unwrap(),
            "--allocations" => allocations = true,
            "--outputs" => outputs = Some(args.next().unwrap()),
            _ => panic!("unknown argument {arg}"),
        }
    }
    assert!(batches > 0);
    assert_eq!(
        allocations, TRACK_ALLOCATIONS,
        "build timing probes with SALP_PERF_ALLOCATIONS unset; allocation probes with it set"
    );
    // The runner pins the same bundle for both
    // executables. Refuse an implicit resource path when comparing revisions.
    assert!(
        std::env::var_os("SALP_BEDROCK_DATA").is_some(),
        "set SALP_BEDROCK_DATA for reproducible resources"
    );
    let mut results = Vec::new();
    let mut fixtures = Vec::new();
    let mut full_outputs = serde_json::Map::new();
    for requested_bytes in sizes {
        let (source, cases) = fixture(requested_bytes);
        let fixture_digest = digest(source.as_bytes());
        let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().unwrap();
        let definition = catalog
            .classify(URI.strip_prefix("file://").unwrap(), &source)
            .unwrap();
        assert_eq!(definition, "clientAnimation");
        let languages = catalog.embedded_languages(definition).unwrap();
        // The text scanner over the same automaton: an independent capture
        // of what the document walk must find.
        let automaton = languages.automaton();
        let mut recognized =
            salp_molang::scan_jsonc_strings_with_automaton(&source, &automaton, |rule, text| {
                matches!(
                    languages.rule(rule),
                    salp_bedrock_catalog::EmbeddedRule::Molang { .. }
                ) && languages.rule(rule).activates(text)
            })
            .into_iter()
            .map(|(_, entry)| entry)
            .collect::<Vec<_>>();
        recognized.sort_by_key(|entry| entry.source_span.start);
        let targets = recognized
            .iter()
            .filter_map(|entry| entry.path.as_pointer())
            .filter(|pointer| pointer.ends_with("/start_delay"))
            .collect::<BTreeSet<_>>();
        assert_eq!(
            targets.len(),
            EXPRESSIONS,
            "all64 queried start_delay strings must be recognized"
        );
        // Comment padding varies host size without creating more entries.
        // Preserve the existing clientAnimation format_version classification.
        assert_eq!(recognized.len(), EXPRESSIONS + 1);
        assert_eq!(
            recognized
                .iter()
                .filter_map(|entry| entry.path.as_pointer())
                .filter(|pointer| !pointer.ends_with("/start_delay"))
                .collect::<Vec<_>>(),
            vec!["/format_version"]
        );
        let manifest = recognized
            .iter()
            .map(|entry| {
                json!({
                    "pointer":entry.path.as_pointer(),"decoded":entry.decoded,"source_span":entry.source_span,
                    "decoded_byte_spans":entry.decoded_byte_spans.iter().collect::<Vec<_>>()
                })
            })
            .collect::<Vec<_>>();
        let encoded_manifest = serde_json::to_vec(&manifest).unwrap();
        fixtures.push(
            json!({"requested_host_bytes":requested_bytes,"definition":definition,
            "recognized_entries":recognized.len(),"queried_start_delay_entries":targets.len(),
            "capture_digest":digest(&encoded_manifest)}),
        );
        full_outputs.insert(format!("{requested_bytes}:captures"), json!(manifest));
        let mut analysis = Analysis::try_new().unwrap();
        let mut version = 0;
        // Warm schema/catalog paths before request timing; document-version
        // preparation is deliberately excluded from this request-only probe.
        analysis.open_document(URI.into(), "json".into(), version, source.clone(), false);
        for case in &cases {
            black_box(case.run(&analysis));
        }
        for case in &cases {
            let mut samples = Vec::new();
            let mut output = None;
            for batch in 0..if allocations { 1 } else { batches } {
                version += 1;
                // Fresh per-version cache: all 64 completion positions are
                // unique within a batch, exceeding the JSON cache's 32 slots.
                analysis.open_document(URI.into(), "json".into(), version, source.clone(), false);
                CALLS.store(0, Ordering::Relaxed);
                BYTES.store(0, Ordering::Relaxed);
                COUNT.store(allocations, Ordering::Relaxed);
                let start = Instant::now();
                let responses = black_box(case.run(black_box(&analysis)));
                let elapsed_ns = start.elapsed().as_nanos() as u64;
                COUNT.store(false, Ordering::Relaxed);
                let calls = CALLS.load(Ordering::Relaxed);
                let bytes = BYTES.load(Ordering::Relaxed);
                let value = serde_json::to_value(responses).unwrap();
                if let Some(previous) = &output {
                    assert_eq!(previous, &value);
                }
                output = Some(value);
                samples.push(json!({"batch":batch,"iterations":case.queries.positions.len(),"elapsed_ns":if allocations {None} else {Some(elapsed_ns)},"allocations":if allocations {Some(calls)} else {None},"allocated_bytes":if allocations {Some(bytes)} else {None}}));
            }
            let output = output.unwrap();
            match case.name {
                "embedded-completion" | "embedded-completion-documentation" => {
                    assert!(output.as_array().unwrap().iter().all(|response| response
                        ["Completion"][0]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|item| item["label"] == "math.sin")))
                }
                "embedded-hover" => assert!(output
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|response| response["Hover"].to_string().contains("math.sin"))),
                "embedded-signature" => {
                    assert!(output
                        .as_array()
                        .unwrap()
                        .iter()
                        .all(|response| response["Signature"]["signatures"]
                            .as_array()
                            .is_some_and(|signatures| !signatures.is_empty())))
                }
                "non-molang-signature" => assert!(output[0]["Signature"].is_null()),
                _ => {}
            }
            let encoded = serde_json::to_vec(&output).unwrap();
            results.push(json!({"case":case.name,"requested_host_bytes":requested_bytes,"host_bytes":source.len(),"fixture_digest":fixture_digest,"output_digest":digest(&encoded),"response_bytes":encoded.len(),"samples":samples}));
            full_outputs.insert(format!("{requested_bytes}:{}", case.name), output);
        }
        // Output parity after a real host edit is checked outside timing.
        let edited = source.replacen("math.sin", "math.cos", 1);
        let edit = analysis
            .prepare_document_change(
                URI,
                version + 1,
                vec![salp_analysis::DocumentContentChange {
                    range: None,
                    text: edited,
                }],
            )
            .unwrap();
        assert!(analysis.apply_document_change(edit, false));
        let post_edit = cases
            .iter()
            .map(|case| {
                (
                    case.name.to_owned(),
                    serde_json::to_value(case.run(&analysis)).unwrap(),
                )
            })
            .collect::<serde_json::Map<_, _>>();
        assert!(post_edit["embedded-hover"][0]["Hover"]
            .to_string()
            .contains("math.cos"));
        full_outputs.insert(
            format!("{requested_bytes}:post-edit"),
            Value::Object(post_edit),
        );
    }
    if let Some(path) = outputs {
        std::fs::write(path, serde_json::to_vec_pretty(&full_outputs).unwrap()).unwrap();
    }
    println!(
        "{}",
        json!({"mode":if allocations {"allocations"} else {"latency"},"tracked":TRACK_ALLOCATIONS,"profile":if cfg!(debug_assertions) {"debug"} else {"release"},"arch":std::env::consts::ARCH,"batches":if allocations {1} else {batches},"completion_positions_per_batch":EXPRESSIONS,"queried_schema_entries":EXPRESSIONS,"fixtures":fixtures,"completion_cache":"fresh document version per batch, no repeated positions within batch","results":results})
    );
}

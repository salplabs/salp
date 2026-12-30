//! Warm native mcfunction language-service requests over retained document indexes.
//! Timing disables allocation counters and excludes fixture creation/serialization.
use std::alloc::{GlobalAlloc, Layout, System};
use std::hint::black_box;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use lsp_types::{CompletionItem, Diagnostic, Hover, Position, SignatureHelp};
use salp_mcfunction::{
    CommandDocument, EmbeddedJsonArgument, EmptySchemaProvider, McfunctionLanguageService,
};
use salp_project_config::RequiresContext;
use serde_json::{json, Value};

struct CountingAllocator;
const TRACK_ALLOCATIONS: bool = cfg!(test) || option_env!("SALP_PERF_ALLOCATIONS").is_some();
static COUNTING: AtomicBool = AtomicBool::new(false);
static ALLOCATIONS: AtomicU64 = AtomicU64::new(0);
static BYTES: AtomicU64 = AtomicU64::new(0);
fn record(size: usize) {
    if TRACK_ALLOCATIONS && COUNTING.load(Ordering::Relaxed) {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        BYTES.fetch_add(size as u64, Ordering::Relaxed);
    }
}
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        record(layout.size());
        unsafe { System.alloc(layout) }
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        record(layout.size());
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        #[cfg(test)]
        if COUNTING.load(Ordering::Relaxed) {
            BYTES.fetch_sub(layout.size() as u64, Ordering::Relaxed);
        }
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        #[cfg(test)]
        if COUNTING.load(Ordering::Relaxed) {
            BYTES.fetch_sub(layout.size() as u64, Ordering::Relaxed);
        }
        record(size);
        unsafe { System.realloc(ptr, layout, size) }
    }
}
#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

enum Response {
    Completion(Vec<CompletionItem>),
    Hover(Option<Hover>),
    Signature(Option<SignatureHelp>),
    Diagnostics(Vec<Diagnostic>),
    EmbeddedJson(Vec<EmbeddedJsonArgument>),
}
impl Response {
    fn json(self) -> Value {
        match self {
            Self::Completion(value) => json!(value),
            Self::Hover(value) => json!(value),
            Self::Signature(value) => json!(value),
            Self::Diagnostics(value) => json!(value),
            Self::EmbeddedJson(value) => Value::Array(value.into_iter().map(|argument| json!({"range":[argument.range.start,argument.range.end],"schema_reference":argument.schema_reference})).collect()),
        }
    }
}
#[derive(Clone, Copy)]
enum Operation {
    Completion,
    Hover,
    Signature,
    Diagnostics,
    EmbeddedJson,
}
impl Operation {
    fn name(self) -> &'static str {
        match self {
            Self::Completion => "completion",
            Self::Hover => "hover",
            Self::Signature => "signature",
            Self::Diagnostics => "diagnostics",
            Self::EmbeddedJson => "embedded-json-regions",
        }
    }
}
struct Case {
    name: String,
    source: String,
    index: CommandDocument,
    position: Position,
    operation: Operation,
    legacy: bool,
}
impl Case {
    fn new(name: String, source: String, operation: Operation, legacy: bool) -> Self {
        let character = source
            .lines()
            .next()
            .unwrap_or_default()
            .encode_utf16()
            .count() as u32;
        let position = Position::new(0, character);
        let index = CommandDocument::new(&source);
        Self {
            name,
            source,
            index,
            position,
            operation,
            legacy,
        }
    }
    fn run(&self, service: &McfunctionLanguageService) -> Response {
        let source = black_box(self.source.as_str());
        let index = black_box(&self.index);
        let position = black_box(self.position);
        match self.operation {
            Operation::Completion => Response::Completion(service.completions_with_index(
                source,
                index,
                position,
                &EmptySchemaProvider,
            )),
            Operation::Hover => Response::Hover(service.hover_with_index(
                source,
                index,
                position,
                &EmptySchemaProvider,
            )),
            Operation::Signature => Response::Signature(service.signature_help_with_index(
                source,
                index,
                position,
                &EmptySchemaProvider,
            )),
            Operation::EmbeddedJson => {
                Response::EmbeddedJson(service.embedded_json_arguments(source, index))
            }
            Operation::Diagnostics => Response::Diagnostics(service.diagnostics_with_index(
                source,
                index,
                &EmptySchemaProvider,
            )),
        }
    }
}
fn cases() -> Vec<Case> {
    let mut cases = Vec::new();
    for legacy in [false, true] {
        let style = if legacy { "legacy" } else { "modern" };
        let prefix = if legacy {
            "execute @s ~ ~ ~ "
        } else {
            "execute as @s at @s run "
        };
        for depth in [0, 1, 3, 8, 16] {
            if legacy && depth == 0 {
                continue;
            }
            for operation in [
                Operation::Completion,
                Operation::Hover,
                Operation::Signature,
            ] {
                let tail = if matches!(operation, Operation::Completion) {
                    "gamemode su"
                } else {
                    "gamemode survival"
                };
                cases.push(Case::new(
                    format!("{style}-depth{depth}-{}", operation.name()),
                    format!("{}{tail}", prefix.repeat(depth)),
                    operation,
                    legacy,
                ));
            }
        }
        // Diagnostics deliberately includes valid, unfinished, and invalid commands.
        // This is an unchanged-path control: validation already borrows command names.
        for lines in [100, 1000] {
            let source = (0..lines)
                .map(|line| {
                    format!(
                        "{}{}\n",
                        prefix.repeat(3),
                        match line % 4 {
                            0 => "say hello",
                            1 => "gamemode survival",
                            2 => "gamemode su",
                            _ => "not_a_command @s",
                        }
                    )
                })
                .collect();
            cases.push(Case::new(
                format!("{style}-{lines}lines-diagnostics"),
                source,
                Operation::Diagnostics,
                legacy,
            ));
        }
    }
    // Extraction runs when the host discovers embedded JSON arguments in an edited function.
    for lines in [100, 1000] {
        let source = format!(
            "{}tellraw @s {{\"rawtext\":[{{\"text\":\"hello 😀\"}}]}}\n",
            "execute as @s at @s run ".repeat(3)
        )
        .repeat(lines);
        cases.push(Case::new(
            format!("modern-{lines}lines-embedded-json-regions"),
            source,
            Operation::EmbeddedJson,
            false,
        ));
    }
    // Partial command and subcommand names exercise substring matching, not only exact hits.
    cases.push(Case::new(
        "modern-partial-subcommand-completion".into(),
        "execute as @s pos".into(),
        Operation::Completion,
        false,
    ));
    cases.push(Case::new(
        "modern-partial-command-completion".into(),
        "execute as @s run game".into(),
        Operation::Completion,
        false,
    ));
    // These retained syntax workloads exercise fields that used to be parsed
    // again by validation and cursor completion. Keep them in both binaries.
    for (name, source) in [
        (
            "selector-fields",
            "testfor @e[name=\"😀,]=\",tag=!marked,ta",
        ),
        (
            "selector-nested-array",
            "execute as @e[hasitem=[{item=stone},{item=dirt,qu",
        ),
        ("selector-open", "testfor @e["),
    ] {
        cases.push(Case::new(
            format!("modern-{name}-completion"),
            source.into(),
            Operation::Completion,
            false,
        ));
    }
    for lines in [100, 1_000] {
        cases.push(Case::new(
            format!("modern-{lines}lines-selector-diagnostics"),
            "  testfor @e[name=\"😀,]=\",scores={mana=bad,health=!1..},tag=marked,tag=!other]\n"
                .repeat(lines),
            Operation::Diagnostics,
            false,
        ));
    }
    cases
}
fn digest(value: &Value) -> String {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in serde_json::to_vec(value).unwrap() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
    }
    format!("fnv1a64:{hash:016x}")
}
fn main() {
    let mut duration_ms = 100u64;
    let mut allocations = false;
    let mut outputs_path = None;
    let mut selected = None;
    let mut args = std::env::args().skip(1);
    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--duration-ms" => duration_ms = args.next().unwrap().parse().unwrap(),
            "--allocations" => allocations = true,
            "--outputs" => outputs_path = Some(args.next().unwrap()),
            "--case" => selected = Some(args.next().unwrap()),
            _ => panic!("unknown argument {argument}"),
        }
    }
    assert_eq!(
        allocations, TRACK_ALLOCATIONS,
        "build allocation probes with SALP_PERF_ALLOCATIONS=1; timing probes without it"
    );
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let modern = McfunctionLanguageService::default();
    let legacy = McfunctionLanguageService::with_context(RequiresContext {
        target_version: Some("1.19.0".into()),
        ..Default::default()
    });
    let mut workloads = Vec::new();
    let mut outputs = serde_json::Map::new();
    for case in cases()
        .into_iter()
        .filter(|case| selected.as_ref().is_none_or(|name| &case.name == name))
    {
        let service = if case.legacy { &legacy } else { &modern };
        for _ in 0..5 {
            black_box(case.run(service));
        }
        let output = case.run(service).json();
        if !matches!(case.operation, Operation::Diagnostics) {
            assert!(
                !output.is_null() && output.as_array().is_none_or(|items| !items.is_empty()),
                "empty response for {}",
                case.name
            );
        }
        let mut count = 0usize;
        let mut elapsed_ns = 0u128;
        let mut allocated_count = 0u64;
        let mut allocated_bytes = 0u64;
        if allocations {
            ALLOCATIONS.store(0, Ordering::Relaxed);
            BYTES.store(0, Ordering::Relaxed);
            COUNTING.store(true, Ordering::Relaxed);
            black_box(case.run(service));
            COUNTING.store(false, Ordering::Relaxed);
            allocated_count = ALLOCATIONS.load(Ordering::Relaxed);
            allocated_bytes = BYTES.load(Ordering::Relaxed);
        } else {
            let start = Instant::now();
            let duration = Duration::from_millis(duration_ms);
            loop {
                for _ in 0..10 {
                    black_box(case.run(service));
                }
                count += 10;
                if start.elapsed() >= duration {
                    break;
                }
            }
            elapsed_ns = start.elapsed().as_nanos();
        }
        workloads.push(json!({"case":case.name,"iterations":count,"elapsed_ns":elapsed_ns,
            "allocations":allocated_count,"allocated_bytes":allocated_bytes,
            "fixture_digest":digest(&json!({"source":case.source,"legacy":case.legacy,"operation":case.operation.name(),"position":case.position})),
            "output_digest":digest(&output),"response_bytes":serde_json::to_vec(&output).unwrap().len()}));
        outputs.insert(case.name, output);
    }
    assert!(!workloads.is_empty(), "no matching cases");
    println!(
        "{}",
        json!({"mode":if allocations {"allocations"} else {"timing"},
        "arch":std::env::consts::ARCH,"os":std::env::consts::OS,"modern_command_names":modern.catalog().all_command_names().count(),
        "legacy_command_names":legacy.catalog().all_command_names().count(),"workloads":workloads})
    );
    if let Some(path) = outputs_path {
        std::fs::write(path, serde_json::to_vec_pretty(&outputs).unwrap()).unwrap();
    }
}

#[test]
fn command_audit_context_catalog_releases_custom_type_names() {
    let rebuild = || {
        let context = RequiresContext::with_target_version("1.19.0");
        drop(black_box(
            salp_mcfunction::CommandCatalog::for_context(&context).unwrap(),
        ));
    };
    rebuild();
    BYTES.store(0, Ordering::Relaxed);
    COUNTING.store(true, Ordering::Relaxed);
    for _ in 0..8 {
        rebuild();
    }
    COUNTING.store(false, Ordering::Relaxed);
    assert_eq!(BYTES.load(Ordering::Relaxed), 0);
}

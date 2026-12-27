//! Measure the catalog calls used by JSON completion and schema hover.
//!
//! Build the same example at both revisions with `--release`, preserve each
//! executable, and alternate runs. `--iterations 0` records allocations only;
//! `--outputs PATH` also saves complete responses for semantic comparison.
use std::alloc::{GlobalAlloc, Layout, System};
use std::hint::black_box;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use salp_bedrock_catalog::{
    BedrockCatalog, BedrockCompletionDocumentation, BedrockCompletionTarget, BedrockSchemaContext,
    BedrockSchemaProperty, BedrockValueCompletion,
};
use salp_json::JsonPathSegment;
use serde_json::{json, Value};

struct CountingAllocator;
static COUNTING: AtomicBool = AtomicBool::new(false);
static ALLOCATIONS: AtomicU64 = AtomicU64::new(0);
static ALLOCATED_BYTES: AtomicU64 = AtomicU64::new(0);

fn record(size: usize) {
    if COUNTING.load(Ordering::Relaxed) {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        ALLOCATED_BYTES.fetch_add(size as u64, Ordering::Relaxed);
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
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        record(size);
        unsafe { System.realloc(ptr, layout, size) }
    }
}

#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

enum Response {
    Values(BedrockValueCompletion),
    Properties(Vec<BedrockSchemaProperty>),
    Documentation(Option<BedrockCompletionDocumentation>),
}

impl Response {
    fn json(self) -> Value {
        match self {
            Self::Values(result) => json!({
                "options": result.options, "has_more": result.has_more,
                "known_schema": result.known_schema, "types": result.types,
                "property_description": result.property_description,
            }),
            Self::Properties(properties) => json!(properties),
            Self::Documentation(result) => result.map_or(Value::Null, |result| {
                json!({
                    "detail": result.detail, "documentation": result.documentation,
                    "allowed_values": result.allowed_values,
                })
            }),
        }
    }
}

struct Case {
    name: &'static str,
    definition: &'static str,
    path: Vec<JsonPathSegment>,
    instance: Value,
    operation: Operation,
}

enum Operation {
    Values { prefix: &'static str, limit: usize },
    Properties,
    Documentation { property: &'static str },
}

impl Case {
    fn fixture(&self) -> Value {
        let operation = match self.operation {
            Operation::Values { prefix, limit } => {
                json!({"values": {"prefix":prefix,"limit":limit}})
            }
            Operation::Properties => json!("properties"),
            Operation::Documentation { property } => json!({"documentation":property}),
        };
        json!({"definition":self.definition,"path":format!("{:?}",self.path),"instance":self.instance,"operation":operation})
    }

    fn run(&self, catalog: &BedrockCatalog, fresh_context: bool) -> Response {
        // Document-version changes create a new validation context in the
        // analysis database. Include its creation/destruction in this mode;
        // only authored raw schema parsing and shared metadata stay warm.
        let context = fresh_context
            .then(|| catalog.validation_context(Arc::new(BedrockSchemaContext::default())));
        let schema = catalog
            .resolve_schema(self.definition, context.as_ref())
            .expect("schema selection");
        match self.operation {
            Operation::Values { prefix, limit } => Response::Values(
                schema
                    .value_completions(&self.path, Some(&self.instance), prefix, limit)
                    .expect("value completion"),
            ),
            Operation::Properties => Response::Properties(
                schema
                    .properties(&self.path, Some(&self.instance), false)
                    .expect("property completion"),
            ),
            Operation::Documentation { property } => Response::Documentation(
                schema
                    .completion_documentation(
                        &self.path,
                        Some(&self.instance),
                        &BedrockCompletionTarget::Property {
                            name: property.into(),
                            include_values: true,
                        },
                    )
                    .expect("schema documentation"),
            ),
        }
    }
}

fn path(properties: &[&str]) -> Vec<JsonPathSegment> {
    properties
        .iter()
        .map(|name| JsonPathSegment::Property((*name).into()))
        .collect()
}

fn cases() -> Vec<Case> {
    let mut cases = Vec::new();
    for (name, prefix, limit) in [
        ("texture-empty", "", 512),
        ("texture-broad", "textures/", 512),
        ("texture-selective", "textures/blocks/stone", 512),
        ("texture-unlimited", "", usize::MAX),
    ] {
        cases.push(Case {
            name,
            definition: "terrainTexture",
            path: path(&["texture_data", "demo:texture", "textures"]),
            instance: json!({"texture_data":{"demo:texture":{"textures":"textures/"}}}),
            operation: Operation::Values { prefix, limit },
        });
    }
    cases.push(Case {
        name: "particle-texture-hover", definition: "particle",
        path: path(&["particle_effect", "description", "basic_render_parameters"]),
        instance: json!({"format_version":"1.10.0","particle_effect":{"description":{"identifier":"demo:particle","basic_render_parameters":{"texture":"textures/particle/particles","material":"particles_alpha"}},"components":{}}}),
        operation: Operation::Documentation { property: "texture" },
    });
    cases.push(Case {
        name: "entity-component-properties", definition: "entity",
        path: path(&["minecraft:entity", "components", "minecraft:behavior.nearest_attackable_target"]),
        instance: json!({"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:entity"},"components":{"minecraft:behavior.nearest_attackable_target":{"entity_types":[{"filters":{"test":"is_family","subject":"other","value":"player"},"max_dist":16}]}}}}),
        operation: Operation::Properties,
    });
    cases
}

// Stable across compiler versions/processes; this is a reproducibility digest,
// not a cryptographic integrity check.
fn digest(value: &Value) -> String {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in serde_json::to_vec(value).expect("serialize fixture/output") {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
    }
    format!("fnv1a64:{hash:016x}")
}

fn main() {
    let mut iterations = 100usize;
    let mut fresh_context = false;
    let mut selected = None;
    let mut outputs = None;
    let mut args = std::env::args().skip(1);
    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--iterations" => {
                iterations = args
                    .next()
                    .expect("iteration count")
                    .parse()
                    .expect("integer count")
            }
            "--fresh-context" => fresh_context = true,
            "--case" => selected = Some(args.next().expect("case name")),
            "--outputs" => outputs = Some(args.next().expect("output path")),
            _ => panic!("unknown argument {argument}"),
        }
    }
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let catalog = BedrockCatalog::bundled().expect("catalog");
    let mut responses = serde_json::Map::new();
    let mut workloads = Vec::new();
    for case in cases()
        .into_iter()
        .filter(|case| selected.as_deref().is_none_or(|name| case.name == name))
    {
        for _ in 0..3 {
            black_box(case.run(&catalog, fresh_context));
        }
        ALLOCATIONS.store(0, Ordering::Relaxed);
        ALLOCATED_BYTES.store(0, Ordering::Relaxed);
        COUNTING.store(true, Ordering::Relaxed);
        let response = case.run(&catalog, fresh_context);
        COUNTING.store(false, Ordering::Relaxed);
        let allocations = ALLOCATIONS.load(Ordering::Relaxed);
        let bytes = ALLOCATED_BYTES.load(Ordering::Relaxed);
        let response = response.json();
        let started = Instant::now();
        for _ in 0..iterations {
            black_box(case.run(black_box(&catalog), fresh_context));
        }
        let elapsed = started.elapsed();
        workloads.push(json!({"case":case.name,"iterations":iterations,"elapsed_ns":elapsed.as_nanos(),"allocations":allocations,"allocated_bytes":bytes,"response_bytes":serde_json::to_vec(&response).unwrap().len(),"fixture_digest":digest(&case.fixture()),"output_digest":digest(&response)}));
        responses.insert(case.name.into(), response);
    }
    println!(
        "{}",
        json!({"context_mode":if fresh_context { "fresh-per-request" } else { "retained-catalog" },"profile":if cfg!(debug_assertions) { "debug" } else { "release" },"arch":std::env::consts::ARCH,"os":std::env::consts::OS,"workloads":workloads})
    );
    if let Some(path) = outputs {
        std::fs::write(path, serde_json::to_vec_pretty(&responses).unwrap())
            .expect("write responses");
    }
}

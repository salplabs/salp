//! Identical native/WASM parse and projection workloads for the AST migration.
//! The baseline copy changes only the document type and construction API.
use salp_language_analysis::CommandDocument;
use std::alloc::{GlobalAlloc, Layout, System};
use std::hint::black_box;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

struct Counter;
const INSTRUMENT: bool = option_env!("SALP_AST_ALLOCATIONS").is_some();
static TRACK: AtomicBool = AtomicBool::new(false);
static CALLS: AtomicU64 = AtomicU64::new(0);
static BYTES: AtomicU64 = AtomicU64::new(0);
static LIVE: AtomicU64 = AtomicU64::new(0);
static PEAK: AtomicU64 = AtomicU64::new(0);
fn allocate(size: usize) {
    if INSTRUMENT && TRACK.load(Ordering::Relaxed) {
        CALLS.fetch_add(1, Ordering::Relaxed);
        BYTES.fetch_add(size as u64, Ordering::Relaxed);
        let live = LIVE.fetch_add(size as u64, Ordering::Relaxed) + size as u64;
        PEAK.fetch_max(live, Ordering::Relaxed);
    }
}
unsafe impl GlobalAlloc for Counter {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        allocate(layout.size());
        unsafe { System.alloc(layout) }
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        allocate(layout.size());
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        if INSTRUMENT && TRACK.load(Ordering::Relaxed) {
            LIVE.fetch_sub(layout.size() as u64, Ordering::Relaxed);
        }
        unsafe { System.dealloc(pointer, layout) }
    }
    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        if INSTRUMENT && TRACK.load(Ordering::Relaxed) {
            LIVE.fetch_sub(layout.size() as u64, Ordering::Relaxed);
        }
        allocate(size);
        unsafe { System.realloc(pointer, layout, size) }
    }
}
#[global_allocator]
static ALLOCATOR: Counter = Counter;
static SOURCE: Mutex<Option<Arc<str>>> = Mutex::new(None);

#[no_mangle]
pub extern "C" fn prepare(lines: u32) {
    let mut source = String::new();
    for index in 0..lines {
        source.push_str(&format!("execute as @e[tag=\"😀\",scores={{mana=12..}}] at @s run function demo:step_{index} # note\r\n"));
    }
    *SOURCE.lock().unwrap() = Some(source.into());
}

#[no_mangle]
pub extern "C" fn run(rounds: u32, projections: bool) -> u32 {
    let source = SOURCE.lock().unwrap().as_ref().unwrap().clone();
    CALLS.store(0, Ordering::Relaxed);
    BYTES.store(0, Ordering::Relaxed);
    LIVE.store(0, Ordering::Relaxed);
    PEAK.store(0, Ordering::Relaxed);
    TRACK.store(true, Ordering::Relaxed);
    let mut result = 0u32;
    for _ in 0..rounds {
        let document = CommandDocument::parse(Arc::clone(black_box(&source)));
        result = result.wrapping_add(black_box(document.lines().len()) as u32);
        if projections {
            result = result.wrapping_add(black_box(document.arguments().len()) as u32);
            result = result.wrapping_add(black_box(document.function_references().len()) as u32);
            result = result.wrapping_add(black_box(document.symbol_spans().len()) as u32);
            result = result.wrapping_add(black_box(document.comment_blocks().len()) as u32);
            result = result.wrapping_add(black_box(document.formatted().len()) as u32);
        }
        black_box(document);
    }
    TRACK.store(false, Ordering::Relaxed);
    result
}

#[no_mangle]
pub extern "C" fn metric(kind: u32) -> f64 {
    (match kind {
        0 => CALLS.load(Ordering::Relaxed),
        1 => BYTES.load(Ordering::Relaxed),
        _ => PEAK.load(Ordering::Relaxed),
    }) as f64
}

#[cfg(not(target_arch = "wasm32"))]
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let lines = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(1000);
    let rounds = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(100);
    let projections = args.get(3).is_some_and(|s| s == "project");
    prepare(lines);
    run(3, projections);
    let start = std::time::Instant::now();
    let checksum = run(rounds, projections);
    println!(
        "{}",
        serde_json::json!({"lines": lines, "rounds": rounds, "projections": projections, "checksum": checksum, "ns_per_round": start.elapsed().as_nanos() as f64 / rounds as f64, "instrumented": INSTRUMENT, "allocation_calls_per_round": metric(0) / rounds as f64, "allocated_bytes_per_round": metric(1) / rounds as f64, "peak_live_bytes": metric(2)})
    );
}

#[cfg(target_arch = "wasm32")]
fn main() {}

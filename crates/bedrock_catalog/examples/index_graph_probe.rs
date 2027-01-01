//! What a process keeps to read the values entities declare (`x-salp-index`),
//! what the first one costs, and what each further one does.
//! Usage: cargo run --release -p salp_bedrock_catalog --example index_graph_probe -- [entity.json]
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use salp_bedrock_catalog::BedrockCatalog;

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

fn grow(size: usize) {
    PEAK.fetch_max(LIVE.fetch_add(size, Relaxed) + size, Relaxed);
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        grow(layout.size());
        unsafe { System.alloc(layout) }
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        grow(layout.size());
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(pointer, layout) }
    }
}
#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// Instructions this process ran, or 0 where the system does not say.
fn instructions() -> u64 {
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut u64) -> i32;
        }
        // `rusage_info_v4`: a 16-byte id, then numbers; this is the 30th.
        let mut info = [0u64; 64];
        if unsafe { proc_pid_rusage(std::process::id() as i32, 4, info.as_mut_ptr()) } == 0 {
            return info[2 + 29];
        }
    }
    0
}

fn measured<T>(name: &str, run: impl FnOnce() -> T) -> T {
    let before = LIVE.load(Relaxed);
    PEAK.store(before, Relaxed);
    let start = instructions();
    let value = run();
    let spent = instructions() - start;
    let (live, peak) = (LIVE.load(Relaxed), PEAK.load(Relaxed));
    println!(
        "{name}: keeps {} B, peak {} B, {spent} instructions",
        live as isize - before as isize,
        peak - before
    );
    value
}

fn main() {
    let text = match std::env::args().nth(1) {
        Some(path) => std::fs::read_to_string(path).expect("a readable file"),
        None => r#"{"format_version": "1.21.0", "minecraft:entity": {
            "description": {"identifier": "demo:entity"},
            "component_groups": {"demo:angry": {}}, "events": {"demo:calm": {}}}}"#
            .to_owned(),
    };
    let document = salp_json::JsonDocument::parse(text);
    let root = document.root().expect("a value");
    let catalog = measured("catalog", || BedrockCatalog::bundled().expect("catalog"));
    let values = |kind: &str| std::hint::black_box(catalog.schema_index_values(kind, root)).len();
    measured("first entity", || values("entity"));
    measured("first item, block and loot table", || {
        values("item") + values("block") + values("lootTable")
    });
    let found = measured("1000 more entities", || {
        (0..1000).map(|_| values("entity")).sum::<usize>() / 1000
    });
    println!("{found} values");
}

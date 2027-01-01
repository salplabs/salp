//! Heap and time of the command catalog, once for the first context of a
//! process and then per further context.
//! Usage: cargo run --release -p salp_mcfunction --example catalog_probe
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::Instant;

use salp_mcfunction::CommandCatalog;
use salp_project_config::RequiresContext;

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

fn main() {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let mut held = Vec::new();
    for version in ["1.26.50", "1.21.90", "1.19.0", "1.17.10"] {
        let context = RequiresContext::with_target_version(version);
        let before = LIVE.load(Relaxed);
        PEAK.store(before, Relaxed);
        let start = Instant::now();
        held.push(CommandCatalog::for_context(&context).expect("catalog"));
        let first = start.elapsed();
        let (retained, peak) = (LIVE.load(Relaxed) - before, PEAK.load(Relaxed) - before);
        let mut times: Vec<_> = (0..101)
            .map(|_| {
                let start = Instant::now();
                drop(CommandCatalog::for_context(&context).expect("catalog"));
                start.elapsed()
            })
            .collect();
        times.sort_unstable();
        println!(
            "{version}: retains {retained} B, peak {peak} B, first {first:?}, again {:?} (median)",
            times[times.len() / 2]
        );
    }
}

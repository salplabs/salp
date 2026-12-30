//! Heap, peak and time of loading a bundle and holding what a language server
//! holds: the core, the schema and the block-independent schema IR.
//! Usage: cargo run --release -p salp_bedrock_data --example bundle_probe -- <bundle> [runs]
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::{path::Path, time::Instant};

use salp_bedrock_data::BedrockData;

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        PEAK.fetch_max(
            LIVE.fetch_add(layout.size(), Relaxed) + layout.size(),
            Relaxed,
        );
        unsafe { System.alloc(layout) }
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        PEAK.fetch_max(
            LIVE.fetch_add(layout.size(), Relaxed) + layout.size(),
            Relaxed,
        );
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(pointer, layout) }
    }
}
#[global_allocator]
static ALLOCATOR: Counting = Counting;

const HELD: [&str; 3] = [
    "compiled/schema/ir/common.bin",
    "compiled/schema/ir/entity.bin",
    "compiled/schema/knownMembers.bin",
];

fn main() {
    let mut args = std::env::args().skip(1);
    let bundle = args.next().expect("a bundle path");
    let runs: usize = args.next().map_or(1, |runs| runs.parse().unwrap());
    let mut times = [Vec::new(), Vec::new(), Vec::new()];
    for run in 0..runs {
        let start = Instant::now();
        let data = BedrockData::from_file(Path::new(&bundle)).unwrap();
        times[0].push(start.elapsed());
        let opened = LIVE.load(Relaxed);
        let start = Instant::now();
        let held = HELD.map(|path| data.bytes(path).unwrap());
        times[1].push(start.elapsed());
        if run == 0 {
            let decoded: usize = held.iter().map(|bytes| bytes.len()).sum();
            println!(
                "opened {opened} B, holding {} B, peak {} B ({decoded} B asked for)",
                LIVE.load(Relaxed),
                PEAK.load(Relaxed)
            );
        }
        drop(held);
        let start = Instant::now();
        for path in data.paths("") {
            std::hint::black_box(data.bytes(path).unwrap());
        }
        times[2].push(start.elapsed());
    }
    for (name, times) in ["open", "read held", "read every file"]
        .iter()
        .zip(&mut times)
    {
        times.sort_unstable();
        println!(
            "{name}: median {:?}, fastest {:?}",
            times[runs / 2],
            times[0]
        );
    }
}

//! Times loading and checking a TypeScript project of one file, which parses
//! the standard library afresh, and reports the heap's peak.
//! Usage: cargo run --release -p salp_typescript --example cold_load_probe -- [runs]
use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::Instant;

use salp_typescript::{Sources, TypeScriptProject};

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

fn main() {
    let runs: usize = std::env::args()
        .nth(1)
        .map_or(21, |runs| runs.parse().unwrap());
    for lib in [
        "\"ES2022\"",
        "\"ES2022\",\"DOM\"",
        "\"ES2022\",\"WebWorker\"",
    ] {
        let mut times = Vec::new();
        PEAK.store(LIVE.load(Relaxed), Relaxed);
        for _ in 0..runs {
            let config = format!(r#"{{"compilerOptions":{{"lib":[{lib}]}}}}"#);
            let sources = Sources {
                files: BTreeMap::from([
                    ("main.ts".into(), "const x: string = 42;\n".into()),
                    ("tsconfig.json".into(), config.as_str().into()),
                ]),
                config: None,
            };
            let start = Instant::now();
            let project = TypeScriptProject::new(sources).unwrap();
            assert_eq!(project.check().unwrap().errors, 1);
            times.push(start.elapsed());
        }
        times.sort_unstable();
        println!(
            "{lib}: median {:?}, fastest {:?}, peak heap {} B",
            times[runs / 2],
            times[0],
            PEAK.load(Relaxed)
        );
    }
}

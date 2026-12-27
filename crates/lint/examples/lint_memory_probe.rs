//! Uncached standalone lint over a real project, reporting live and peak heap.
//!
//! `cargo run --release -p salp_lint --example lint_memory_probe -- <project>`
//! prints one JSON line: wall time, peak live heap, the live heap left when
//! lint returns, the diagnostic count and a hash of the report diagnostics.
//! A sampler thread also prints `t_ms live_mb` lines to stderr so the peak can
//! be lined up with the lint profile phases.
use std::alloc::{GlobalAlloc, Layout, System};
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use salp_fs::NativeFs;
use salp_lint::{run, LintEnvironment};
use salp_protocol::LintRunRequest;

struct MeasuredAllocator;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
#[global_allocator]
static ALLOCATOR: MeasuredAllocator = MeasuredAllocator;

fn grow(size: usize) {
    let live = LIVE.fetch_add(size, Ordering::Relaxed) + size;
    PEAK.fetch_max(live, Ordering::Relaxed);
}

// SAFETY: allocation is delegated unchanged to System; counters never allocate.
unsafe impl GlobalAlloc for MeasuredAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let pointer = unsafe { System.alloc(layout) };
        if !pointer.is_null() {
            grow(layout.size());
        }
        pointer
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let pointer = unsafe { System.alloc_zeroed(layout) };
        if !pointer.is_null() {
            grow(layout.size());
        }
        pointer
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { System.dealloc(pointer, layout) };
        LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let next = unsafe { System.realloc(pointer, layout, size) };
        if !next.is_null() {
            LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
            grow(size);
        }
        next
    }
}

const MB: f64 = 1024.0 * 1024.0;

#[tokio::main]
async fn main() {
    let root = PathBuf::from(std::env::args().nth(1).expect("usage: <project>"));
    let root = root.canonicalize().expect("project root");
    let fs = NativeFs::new(&root);
    let environment = LintEnvironment {
        root_uri: salp_analysis::file_uri(&root),
    };
    let mut request = LintRunRequest::new(root.to_string_lossy());
    request.no_cache = true;

    let start = Instant::now();
    let done = AtomicBool::new(false);
    let report = std::thread::scope(|scope| {
        // Signal before scope joins the sampler, including during unwinding.
        struct StopSampler<'a>(&'a AtomicBool);
        impl Drop for StopSampler<'_> {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }
        scope.spawn(|| {
            while !done.load(Ordering::Relaxed) {
                eprintln!(
                    "{} {:.0}",
                    start.elapsed().as_millis(),
                    LIVE.load(Ordering::Relaxed) as f64 / MB
                );
                std::thread::sleep(Duration::from_millis(100));
            }
        });
        let stop = StopSampler(&done);
        let report = tokio::task::block_in_place(|| {
            tokio::runtime::Handle::current()
                .block_on(run(&fs, &request, &environment, None, None))
                .expect("lint")
        });
        drop(stop);
        report
    });
    let wall = start.elapsed();
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    serde_json::to_string(&report.diagnostics)
        .expect("diagnostics")
        .hash(&mut hasher);
    println!(
        "{}",
        serde_json::json!({
            "wall_ms": wall.as_millis() as u64,
            "peak_live_mb": (PEAK.load(Ordering::Relaxed) as f64 / MB).round(),
            "live_after_mb": (LIVE.load(Ordering::Relaxed) as f64 / MB).round(),
            "files_checked": report.files_checked,
            "diagnostics": report.diagnostics.len(),
            "diagnostics_hash": format!("{:016x}", hasher.finish()),
            "profile": report.profile,
        })
    );
}

//! Time and allocations of source storage at project scale: loading, taking a
//! snapshot, reading, and one edit with and without a live snapshot.
use salp_revision::Revision;
use salp_source::{json_parse, Database, SourceInputs};
use std::alloc::{GlobalAlloc, Layout, System};
use std::hint::black_box;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::Instant;

struct Counting;
static ALLOCATED: AtomicUsize = AtomicUsize::new(0);
static CALLS: AtomicUsize = AtomicUsize::new(0);
static LIVE: AtomicUsize = AtomicUsize::new(0);
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATED.fetch_add(layout.size(), Relaxed);
        CALLS.fetch_add(1, Relaxed);
        LIVE.fetch_add(layout.size(), Relaxed);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(pointer, layout) }
    }
}
#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// Median nanoseconds of `run`, and the bytes one more run allocates.
fn measure(name: &str, files: usize, repeat: usize, mut run: impl FnMut()) {
    let mut times: Vec<_> = (0..201)
        .map(|_| {
            let start = Instant::now();
            for _ in 0..repeat {
                run();
            }
            start.elapsed().as_nanos() as f64 / repeat as f64
        })
        .collect();
    times.sort_by(f64::total_cmp);
    let before = ALLOCATED.load(Relaxed);
    run();
    let bytes = ALLOCATED.load(Relaxed) - before;
    println!("{name} files={files} ns={:.1} bytes={bytes}", times[100]);
}

fn main() {
    for count in [3_000, 30_000] {
        let text = Revision::from(r#"{"id":"demo:moth"}"#);
        let rows: Vec<_> = (0..count)
            .map(|i| (format!("BP/entities/{i:05}.json"), text.clone(), false))
            .collect();
        let mut inputs = SourceInputs::new();
        let before = LIVE.load(Relaxed);
        let start = Instant::now();
        let mut db = Database::new().with_editor_tokens();
        inputs.sync_effective(&mut db, rows);
        let elapsed = start.elapsed().as_micros();
        let live = LIVE.load(Relaxed) as isize - before as isize;
        println!("load files={count} us={elapsed} live_change={live}");

        // The first edit in each page while a reader holds it unparsed.
        let mut first = Vec::new();
        for i in (0..count).step_by(64) {
            let path = format!("BP/entities/{i:05}.json");
            let draft = Revision::from("0");
            let reader = db.clone();
            let before = (ALLOCATED.load(Relaxed), CALLS.load(Relaxed));
            let start = Instant::now();
            inputs.set_overlay(&mut db, &path, Some(draft));
            let nanos = start.elapsed().as_nanos();
            let bytes = ALLOCATED.load(Relaxed) - before.0;
            first.push((nanos, bytes, CALLS.load(Relaxed) - before.1));
            drop(reader);
        }
        first.sort_unstable();
        let (nanos, bytes, calls) = first[first.len() / 2];
        println!("first_edit_under_cold_snapshot files={count} ns={nanos} bytes={bytes} allocations={calls}");

        let path = format!("BP/entities/{:05}.json", count / 2);
        let file = inputs.file(&path).unwrap();
        let drafts = ["1", "2"].map(Revision::from);
        json_parse(&db, file);
        measure("snapshot", count, 1000, || {
            black_box(black_box(&db).clone());
        });
        measure("read_revision", count, 1000, || {
            black_box(black_box(file).revision(black_box(&db)));
        });
        measure("read_parse", count, 1000, || {
            black_box(json_parse(black_box(&db), black_box(file)));
        });
        let mut turn = 0;
        measure("edit", count, 100, || {
            turn += 1;
            inputs.set_overlay(&mut db, &path, Some(drafts[turn % 2].clone()));
        });
        measure("edit_under_snapshot", count, 1, || {
            let snapshot = db.clone();
            turn += 1;
            inputs.set_overlay(&mut db, &path, Some(drafts[turn % 2].clone()));
            black_box(snapshot);
        });
        measure("changed_since", count, 10, || {
            let seen = db.generation();
            turn += 1;
            inputs.set_overlay(&mut db, &path, Some(drafts[turn % 2].clone()));
            assert!(db.changed_since(seen).eq([file]));
        });
    }
}

//! Run with cargo run --release -p salp_json --example arena_cost.
//! Times fresh outputs with inputs already resident, separately from allocation accounting.
use salp_json::{
    EditSource, EditedValue, JsonDocument, JsonParseError, JsonSourceIndex, TextChange,
};
use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
    hint::black_box,
    sync::Arc,
    time::Instant,
};

#[derive(Default, Copy, Clone)]
struct Stats {
    calls: usize,
    bytes: usize,
    live: usize,
    peak: usize,
}
thread_local! { static STATS: Cell<Option<Stats>> = const { Cell::new(None) }; }
fn account(add: usize, remove: usize) {
    STATS.with(|cell| {
        if let Some(mut s) = cell.get() {
            s.calls += usize::from(add != 0);
            s.bytes += add;
            s.live = s.live + add - remove;
            s.peak = s.peak.max(s.live);
            cell.set(Some(s));
        }
    });
}
#[global_allocator]
static ALLOC: Meter = Meter;
struct Meter;
// SAFETY: all allocations and corresponding frees use System with unchanged layouts.
unsafe impl GlobalAlloc for Meter {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        account(l.size(), 0);
        unsafe { System.alloc(l) }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        account(0, l.size());
        unsafe { System.dealloc(p, l) }
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
        account(n, l.size());
        unsafe { System.realloc(p, l, n) }
    }
}
fn measure<T>(name: &str, n: usize, mut run: impl FnMut() -> T) {
    STATS.set(Some(Stats::default()));
    let output = black_box(run());
    let s = STATS.replace(None).unwrap();
    drop(output);
    let start = Instant::now();
    for _ in 0..n {
        black_box(run());
    }
    println!(
        "{name} {} {} {} {} {}",
        start.elapsed().as_nanos() / n as u128,
        s.calls,
        s.bytes,
        s.live,
        s.peak
    );
}
fn main() {
    let entity: Arc<str> = include_str!("../benches/samples/lantern_moth.jsonc").into();
    let wide: Arc<str> = format!(
        "{{{}}}",
        (0..20000)
            .map(|i| format!(r#""demo:group_{i}":"moth😀""#))
            .collect::<Vec<_>>()
            .join(",")
    )
    .into();
    let dense: Arc<str> = format!("[{}0]", "123,".repeat(250000)).into();
    let broken: Arc<str> = wide[..wide.len() - 2].into();
    let long: Arc<str> = format!(r#"["{}"]"#, "a".repeat(4_000_000)).into();
    // A background reader keeps the old document live while the editor
    // inserts a character in the middle of a four-megabyte string.
    let retained = JsonDocument::parse(long.clone());
    measure("retained_string_edit", 100, || {
        let next = retained
            .revision()
            .replace(2_000_000..2_000_000, "x")
            .unwrap();
        retained.reparse_revision(next, None).unwrap()
    });
    let deep: Arc<str> = "[".repeat(100000).into();
    for (label, src, n) in [
        ("entity", &entity, 300),
        ("wide", &wide, 4),
        ("dense", &dense, 3),
        ("incomplete", &broken, 4),
        ("deep", &deep, 8),
        ("long", &long, 2),
    ] {
        measure(label, n, || JsonDocument::parse(src.clone()));
    }
    let invalid = JsonDocument::parse(broken);
    measure("diagnostic", 300, || {
        JsonParseError::from_document(black_box(&invalid), None).unwrap()
    });
    let array = JsonDocument::parse(dense);
    measure("array", 10, || {
        array.pointer_range(black_box("/249999")).unwrap()
    });
    let doc = JsonDocument::parse(wide.clone());
    measure("lookup", 40, || {
        doc.pointer_range(black_box("/demo:group_19999")).unwrap()
    });
    measure("keys", 40, || doc.keys().map(str::len).sum::<usize>());
    measure("buffer", 4, || doc.to_buffer(false));
    measure("scan", 8, || JsonSourceIndex::scan(&wide));
    for (label, replacement) in [("replace", "M"), ("insert", "MM")] {
        let start = wide.rfind("moth").unwrap();
        let mut next = wide.to_string();
        next.replace_range(start..start + 1, replacement);
        let next: Arc<str> = next.into();
        let change = TextChange::between(&wide, &next).unwrap();
        measure(label, 50, || {
            doc.reparse(None, next.clone(), change).unwrap()
        });
    }
    let patch = Arc::new(JsonDocument::parse(format!(
        "{{{}}}",
        (0..20000)
            .rev()
            .step_by(10)
            .map(|i| format!(r#""demo:group_{i}":true"#))
            .collect::<Vec<_>>()
            .join(",")
    )));
    let base = Arc::new(doc);
    measure("merge", 2, || {
        let mut edited = EditedValue::document(base.clone());
        edited.merge(EditSource::document(&patch), false);
        edited
    });
    let duplicate: Arc<str> = format!(
        r#"{{"x":0,{}}}"#,
        (0..4000)
            .map(|i| format!(r#""{i}":1,"x":2"#))
            .collect::<Vec<_>>()
            .join(",")
    )
    .into();
    let d = JsonDocument::parse(duplicate.clone());
    measure("duplicates", 10, || JsonDocument::parse(duplicate.clone()));
    measure("js", 1, || d.to_js_json());
    measure("entries", 1, || {
        d.root().unwrap().as_object().unwrap().entries().count()
    });
}

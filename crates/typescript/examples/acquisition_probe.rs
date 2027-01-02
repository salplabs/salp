//! Times warm npm type acquisition over a project copy and counts host effects.
//! Usage: cargo run --release -p salp_typescript --example acquisition_probe -- <project> [runs] [burst_ms]
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::{Duration, Instant};

use salp_host::{CacheStore, HttpClient, HttpRequest};
use salp_typescript::{AcquisitionFuture, Sources, TypeAcquisitionHost};

struct CountingHost {
    http: HttpClient,
    cache: CacheStore,
    fetches: AtomicUsize,
    failures: AtomicUsize,
    log: bool,
}

impl TypeAcquisitionHost for CountingHost {
    fn fetch_bytes<'a>(
        &'a self,
        url: &'a str,
        accept: &'a str,
        max_bytes: usize,
    ) -> AcquisitionFuture<'a, Vec<u8>> {
        self.fetches.fetch_add(1, Relaxed);
        let mut request = HttpRequest::get(url);
        request.accept = Some(accept.to_owned());
        request.max_bytes = max_bytes;
        request.timeout = Duration::from_secs(10);
        request.follow_redirects = false;
        let future = self.http.get(request);
        Box::pin(async move {
            let result = future.await;
            if let Err(error) = &result {
                self.failures.fetch_add(1, Relaxed);
                if self.log {
                    eprintln!("fetch {url}: {error}");
                }
            } else if self.log {
                eprintln!("fetch {url}: ok");
            }
            result
        })
    }
    fn read_cache<'a>(
        &'a self,
        partition: &'a str,
        key: &'a str,
    ) -> AcquisitionFuture<'a, Option<Vec<u8>>> {
        let store = self.cache.partition(partition).unwrap();
        Box::pin(async move { store.read(key).await })
    }
    fn write_cache<'a>(
        &'a self,
        partition: &'a str,
        key: &'a str,
        bytes: &'a [u8],
    ) -> AcquisitionFuture<'a, ()> {
        let store = self.cache.partition(partition).unwrap();
        Box::pin(async move { store.write(key, bytes).await })
    }
}

fn walk(root: &std::path::Path, dir: &std::path::Path, sources: &mut Sources) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name().to_string_lossy().into_owned();
        if matches!(name.as_str(), "node_modules" | "target" | ".git") {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            walk(root, &path, sources);
        } else if [".ts", ".js", ".mjs", ".json"]
            .iter()
            .any(|ext| name.ends_with(ext))
        {
            if let Ok(text) = std::fs::read_to_string(&path) {
                let relative = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                sources.files.insert(relative, text.into());
            }
        }
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let root = std::path::PathBuf::from(args.next().expect("project"));
    let runs: usize = args.next().map_or(5, |value| value.parse().unwrap());
    let burst_ms: u64 = args.next().map_or(3000, |value| value.parse().unwrap());
    let mut base = Sources::default();
    walk(&root, &root, &mut base);
    let host = CountingHost {
        http: HttpClient::default(),
        cache: CacheStore::new(salp_typescript::SCRIPT_TYPES_CACHE, 24 * 1024 * 1024),
        fetches: AtomicUsize::new(0),
        failures: AtomicUsize::new(0),
        log: std::env::var_os("LOG").is_some(),
    };
    let memo = salp_typescript::AcquisitionMemo::default();
    let run = |host: &CountingHost| {
        let mut sources = base.clone();
        let start = Instant::now();
        let report = salp_host::block_on(salp_typescript::acquire_sources_with_memo(
            &mut sources,
            host,
            &memo,
            false,
        ));
        (start.elapsed(), report.packages, sources.files.len())
    };
    // Prime the persistent cache.
    let (cold, packages, files) = run(&host);
    eprintln!(
        "inputs={} prime={:?} packages={packages} files={files} fetches={} failures={}",
        base.files.len(),
        cold,
        host.fetches.load(Relaxed),
        host.failures.load(Relaxed)
    );
    let mut times = Vec::new();
    for _ in 0..runs {
        host.fetches.store(0, Relaxed);
        host.failures.store(0, Relaxed);
        let (elapsed, packages, _) = run(&host);
        times.push(elapsed.as_secs_f64() * 1000.0);
        println!(
            "warm_ms={:.1} packages={packages} fetches={} failures={}",
            elapsed.as_secs_f64() * 1000.0,
            host.fetches.load(Relaxed),
            host.failures.load(Relaxed)
        );
    }
    times.sort_by(f64::total_cmp);
    // A typing burst keeps the coalescing worker re-running back to back.
    host.fetches.store(0, Relaxed);
    let start = Instant::now();
    let mut burst_runs = 0;
    while start.elapsed() < Duration::from_millis(burst_ms) {
        run(&host);
        burst_runs += 1;
    }
    println!(
        "median_warm_ms={:.1} burst_ms={burst_ms} burst_runs={burst_runs} burst_fetches={}",
        times[times.len() / 2],
        host.fetches.load(Relaxed)
    );
}

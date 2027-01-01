//! Lightweight cold-start timing for native launch and Tauri `.setup()` phases.
//!
//! Measurement only — callers must not change load ordering based on these marks.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

static PROCESS_LAUNCH: OnceLock<Instant> = OnceLock::new();
/// OS process age at [`record_process_launch`]; later ages add the monotonic launch clock.
static PROCESS_AGE_AT_LAUNCH_MS: OnceLock<Option<f64>> = OnceLock::new();
static PROBE_ENABLED: OnceLock<bool> = OnceLock::new();
static FIRST_ASSET_LOGGED: AtomicBool = AtomicBool::new(false);
static ASSET_GET_COUNT: AtomicU64 = AtomicU64::new(0);
static ASSET_GET_NANOS: AtomicU64 = AtomicU64::new(0);

/// Record the earliest Rust process launch timestamp once.
pub fn record_process_launch() {
    let _ = PROCESS_LAUNCH.set(Instant::now());
    // Read the wall clock once; later marks stay monotonic across clock changes.
    let _ = PROCESS_AGE_AT_LAUNCH_MS.set(probe_enabled().then(os_process_age_ms).flatten());
}

/// Elapsed duration since [`record_process_launch`], if recorded.
pub fn since_process_launch() -> Option<Duration> {
    PROCESS_LAUNCH.get().map(Instant::elapsed)
}

/// Elapsed time since the OS created this process (exec + dyld + static init),
/// when the probe is on and the platform exposes process start time.
pub fn process_age_ms() -> Option<f64> {
    let at_launch = (*PROCESS_AGE_AT_LAUNCH_MS.get()?)?;
    let since_launch = since_process_launch()?.as_secs_f64() * 1_000.0;
    Some(at_launch + since_launch)
}

#[cfg(target_os = "macos")]
fn os_process_age_ms() -> Option<f64> {
    use std::time::{SystemTime, UNIX_EPOCH};

    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let ret = unsafe {
        libc::proc_pidinfo(
            libc::getpid(),
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if ret != size {
        return None;
    }
    let info = unsafe { info.assume_init() };
    let start = UNIX_EPOCH
        + Duration::from_secs(info.pbi_start_tvsec)
        + Duration::from_micros(info.pbi_start_tvusec);
    SystemTime::now()
        .duration_since(start)
        .ok()
        .map(|d| d.as_secs_f64() * 1_000.0)
}

#[cfg(not(target_os = "macos"))]
fn os_process_age_ms() -> Option<f64> {
    None
}

/// Whether the native startup probe is enabled via `SALP_STARTUP_PROBE=1`.
pub fn probe_enabled() -> bool {
    *PROBE_ENABLED.get_or_init(|| {
        std::env::var_os("SALP_STARTUP_PROBE").is_some_and(|v| v == "1" || v == "true")
    })
}

/// Optional target frontend mark at which the probe should exit cleanly.
pub fn probe_exit_mark() -> Option<String> {
    std::env::var("SALP_STARTUP_PROBE_EXIT")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

/// Log a probe-only milestone measured since `record_process_launch()` (and OS exec when available).
/// `detail` is only formatted when the probe is on.
pub fn log_probe_milestone(name: &str, detail: Option<std::fmt::Arguments<'_>>) {
    if !probe_enabled() {
        return;
    }
    let launch_ms = since_process_launch()
        .map(|elapsed| elapsed.as_secs_f64() * 1_000.0)
        .unwrap_or(0.0);
    let proc_ms = process_age_ms().unwrap_or(0.0);
    match detail {
        Some(detail) => log::info!(
            "[salp-startup] native:{name} launch_ms={launch_ms:.2} proc_ms={proc_ms:.2} {detail}"
        ),
        None => {
            log::info!("[salp-startup] native:{name} launch_ms={launch_ms:.2} proc_ms={proc_ms:.2}")
        }
    }
}

/// Record one embedded-asset lookup when the probe is enabled.
pub fn record_asset_get(key: &str, elapsed: Duration, bytes: usize) {
    if !probe_enabled() {
        return;
    }
    ASSET_GET_COUNT.fetch_add(1, Ordering::Relaxed);
    ASSET_GET_NANOS.fetch_add(elapsed.as_nanos() as u64, Ordering::Relaxed);
    if !FIRST_ASSET_LOGGED.swap(true, Ordering::Relaxed) {
        log_probe_milestone(
            "first_asset_get",
            Some(format_args!(
                "key={key} bytes={bytes} decode_ms={:.3}",
                elapsed.as_secs_f64() * 1_000.0
            )),
        );
    }
}

/// Log cumulative asset fetch count and decode time when the probe is enabled.
pub fn log_asset_summary() {
    if !probe_enabled() {
        return;
    }
    let count = ASSET_GET_COUNT.load(Ordering::Relaxed);
    let decode_ms = ASSET_GET_NANOS.load(Ordering::Relaxed) as f64 / 1_000_000.0;
    log_probe_milestone(
        "asset_summary",
        Some(format_args!("count={count} total_decode_ms={decode_ms:.2}")),
    );
}

#[tauri::command]
pub fn report_startup_mark(
    app: tauri::AppHandle,
    name: String,
    nav_ms: Option<f64>,
    from_origin_ms: Option<f64>,
) {
    if !probe_enabled() {
        return;
    }
    let launch_ms = since_process_launch()
        .map(|elapsed| elapsed.as_secs_f64() * 1_000.0)
        .unwrap_or(0.0);
    let proc_ms = process_age_ms().unwrap_or(0.0);
    log::info!(
        "[salp-startup] frontend:{name} launch_ms={launch_ms:.2} proc_ms={proc_ms:.2} nav_ms={:.2} origin_ms={:.2}",
        nav_ms.unwrap_or(0.0),
        from_origin_ms.unwrap_or(0.0),
    );
    if probe_exit_mark().as_deref() == Some(name.as_str()) {
        log_asset_summary();
        app.exit(0);
    }
}

/// Stable phase names for desktop startup budgets.
pub mod phase {
    pub const SETUP_BEGIN: &str = "setup_begin";
    pub const SERVICE_MANAGED: &str = "service_managed";
    /// Path resolution + `prefer_bedrock_data_path` (release).
    pub const BEDROCK_PATH: &str = "bedrock_path";
    /// Spawn of the background Bedrock warm-up thread (not blocking load).
    pub const BEDROCK_WARMUP: &str = "bedrock_warmup";
    /// Background thread finished `bedrock_data()` (success or logged failure).
    pub const BEDROCK_WARMUP_DONE: &str = "bedrock_warmup_done";
    /// Used from `lib.rs` under `#[cfg(debug_assertions)]` only.
    #[allow(dead_code)]
    pub const DEV_EXTENSIONS: &str = "dev_extensions";
    /// Building the `main` webview window (counted inside `setup_return`).
    pub const WINDOW_BUILD: &str = "window_build";
    pub const SETUP_RETURN: &str = "setup_return";
}

/// Elapsed timing helper scoped to one setup invocation.
pub struct StartupClock {
    started: Instant,
}

impl StartupClock {
    pub fn start() -> Self {
        let clock = Self {
            started: Instant::now(),
        };
        log_elapsed(phase::SETUP_BEGIN, Duration::ZERO, true);
        clock
    }

    pub fn mark(&self, _name: &str) -> Instant {
        Instant::now()
    }

    pub fn finish_phase(&self, name: &str, phase_started: Instant) {
        let elapsed = phase_started.elapsed();
        // Path pin, warm-up spawn, and total setup are the budget-facing numbers.
        let info = matches!(
            name,
            phase::BEDROCK_PATH | phase::BEDROCK_WARMUP | phase::WINDOW_BUILD | phase::SETUP_RETURN
        );
        log_elapsed(name, elapsed, info);
    }

    pub fn finish_setup(&self) {
        log_elapsed(phase::SETUP_RETURN, self.started.elapsed(), true);
    }
}

/// Log a `[salp-startup]` phase line (used from setup and the warm-up thread).
pub fn log_elapsed(name: &str, elapsed: Duration, info: bool) {
    let message = format!(
        "[salp-startup] {name} elapsed_ms={}",
        elapsed.as_secs_f64() * 1_000.0
    );
    if info {
        log::info!("{message}");
    } else {
        log::debug!("{message}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phase_names_are_stable_for_budgets() {
        assert_eq!(phase::SETUP_BEGIN, "setup_begin");
        assert_eq!(phase::BEDROCK_PATH, "bedrock_path");
        assert_eq!(phase::BEDROCK_WARMUP, "bedrock_warmup");
        assert_eq!(phase::BEDROCK_WARMUP_DONE, "bedrock_warmup_done");
        assert_eq!(phase::WINDOW_BUILD, "window_build");
        assert_eq!(phase::SETUP_RETURN, "setup_return");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn process_age_is_positive_on_macos() {
        let age = os_process_age_ms().expect("macOS proc_pidinfo returns process start time");
        assert!((0.0..86_400_000.0).contains(&age), "unexpected age: {age}");
    }
}

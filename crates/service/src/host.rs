//! Host capabilities injected by CLI, desktop, or WASM adapters.
//!
//! Capabilities are split into composed traits so a host only touches the
//! surface it implements. [`Host`] remains the bundle bound used by
//! [`crate::Service`] and existing call sites.

use std::future::Future;
#[cfg(not(target_arch = "wasm32"))]
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

use camino::Utf8PathBuf;
use salp_fs::{InstalledExtensions, ProjectFs};
use salp_project_config::target::NoTargetResolver;
use salp_project_config::{ProjectConfig, TargetPlan, TargetResolver};
#[cfg(not(target_arch = "wasm32"))]
use salp_protocol::ErrorCode;
use salp_protocol::{
    Event, GitRequest, GitResponse, HostCapability, HostError, NativeProjectLibrary, ProtocolInfo,
    RecentProject, SalpCapabilities, PROTOCOL_VERSION,
};

/// Source filesystem admitted for one project root, with retained-owner identity.
///
/// Callers ask the host for [`AdmittedProject::output_fs_for`] instead of computing
/// emit roots and feeding them back through [`HostFs::output_fs`].
#[derive(Clone)]
pub struct AdmittedProject {
    pub source_fs: Arc<dyn ProjectFs>,
    pub source_id: String,
    root_path: String,
}

impl AdmittedProject {
    /// Rebuild admission from a previously retained source filesystem.
    /// Used when a saved build session must keep the generation admitted at open.
    pub fn retained(
        root_path: impl Into<String>,
        source_fs: Arc<dyn ProjectFs>,
        source_id: impl Into<String>,
    ) -> Self {
        Self {
            source_fs,
            source_id: source_id.into(),
            root_path: root_path.into(),
        }
    }

    pub fn root_path(&self) -> &str {
        &self.root_path
    }

    /// Only builds and the debugger ask, and the browser's world worker has neither.
    #[cfg_attr(not(any(feature = "build", feature = "debugger")), expect(dead_code))]
    pub(crate) fn output_fs_for<H: HostFs + ?Sized>(
        &self,
        host: &H,
        config: &ProjectConfig,
        targets: &TargetPlan,
    ) -> Result<Arc<dyn ProjectFs>, HostError> {
        let emit_roots = targets.resolve(config, |_| None).emit_roots();
        host.output_fs(&self.root_path, &emit_roots, Arc::clone(&self.source_fs))
    }
}

/// Plain HTTPS GET for public reference sources. Returns the body
/// of a successful response; non-2xx statuses are errors.
///
/// Kept as a service-local trait (rather than re-exporting
/// [`salp_host::HttpClient`]) so call sites stay on [`HostError`] and browser
/// hosts can advertise CORS requirements.
pub trait HttpClient: MaybeSend + MaybeSync {
    fn get_bytes(&self, url: &str) -> BoxFuture<'static, Result<Vec<u8>, HostError>>;

    /// Explicit request policy for large downloads; production clients enforce the limit while streaming.
    fn fetch(
        &self,
        request: salp_host::HttpRequest,
    ) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
        let response = self.get_bytes(&request.url);
        Box::pin(async move {
            let bytes = response.await?;
            if bytes.len() > request.max_bytes {
                return Err(HostError::new(
                    salp_protocol::ErrorCode::InvalidInput,
                    "HTTP response exceeds byte limit",
                ));
            }
            Ok(bytes)
        })
    }

    /// Whether cross-origin responses must opt in to browser access.
    fn requires_cors(&self) -> bool {
        false
    }

    /// The body as UTF-8 text (invalid sequences replaced).
    fn get(&self, url: &str) -> BoxFuture<'static, Result<String, HostError>> {
        let bytes = self.get_bytes(url);
        Box::pin(async move { Ok(String::from_utf8_lossy(&bytes.await?).into_owned()) })
    }
}

/// Static host metadata returned through project service methods.
#[derive(Debug, Clone)]
pub struct HostConfig {
    pub version: String,
    pub capabilities: SalpCapabilities,
    pub protocol_capabilities: Vec<HostCapability>,
}

impl HostConfig {
    /// Canonical protocol metadata for dispatch and host bootstrap adapters.
    pub fn protocol_info(&self) -> ProtocolInfo {
        ProtocolInfo {
            protocol_version: PROTOCOL_VERSION,
            capabilities: self.protocol_capabilities.clone(),
        }
    }
}

/// `Send` on threaded hosts; no bound on single-threaded WASM.
#[cfg(not(target_arch = "wasm32"))]
pub trait MaybeSend: Send {}
#[cfg(not(target_arch = "wasm32"))]
impl<T: Send + ?Sized> MaybeSend for T {}
#[cfg(target_arch = "wasm32")]
pub trait MaybeSend {}
#[cfg(target_arch = "wasm32")]
impl<T: ?Sized> MaybeSend for T {}

/// `Sync` on threaded hosts; no bound on single-threaded WASM.
#[cfg(not(target_arch = "wasm32"))]
pub trait MaybeSync: Sync {}
#[cfg(not(target_arch = "wasm32"))]
impl<T: Sync + ?Sized> MaybeSync for T {}
#[cfg(target_arch = "wasm32")]
pub trait MaybeSync {}
#[cfg(target_arch = "wasm32")]
impl<T: ?Sized> MaybeSync for T {}

#[cfg(not(target_arch = "wasm32"))]
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
#[cfg(target_arch = "wasm32")]
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + 'a>>;

pub type LocalBoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + 'a>>;

/// Work that owns a dedicated executor. The closure crosses to the worker;
/// the future it returns never leaves it, so engines need not be `Send`.
#[cfg(not(target_arch = "wasm32"))]
pub type WorkerTask = Box<dyn FnOnce() -> LocalBoxFuture<'static, ()> + Send>;
#[cfg(target_arch = "wasm32")]
pub type WorkerTask = Box<dyn FnOnce() -> LocalBoxFuture<'static, ()>>;

/// Workspace URI used when the IDE omits `rootUri` and the host has no
/// native path to encode.
pub(crate) const DEFAULT_LSP_ROOT_URI: &str = "file:///salp/workspace";

/// The version history of this user profile, which the CLI and the app share.
#[cfg(not(target_arch = "wasm32"))]
pub fn native_export_ledger() -> Result<PathBuf, HostError> {
    salp_export::native_state_path().map_err(crate::error::invalid)
}

/// Native recent/library/favorite project storage.
pub trait ProjectStore: MaybeSend + MaybeSync {
    fn list_recent(&self) -> Result<Vec<RecentProject>, HostError>;
    fn save_recent(&self, entry: RecentProject) -> Result<(), HostError>;
    fn remove_recent(&self, id: &str) -> Result<(), HostError>;
    fn list_libraries(&self) -> Result<Vec<NativeProjectLibrary>, HostError>;
    fn save_library(&self, entry: NativeProjectLibrary) -> Result<(), HostError>;
    fn remove_library(&self, id: &str) -> Result<(), HostError>;
    fn list_favorites(&self) -> Result<Vec<String>, HostError>;
    fn set_favorite(&self, path: String, favorite: bool) -> Result<(), HostError>;
}

/// Project root admission: source filesystem plus retained-owner identity.
pub trait ProjectAdmit: MaybeSend + MaybeSync + 'static {
    /// Export, search, LSP, build, debugger, and FS handlers all open through
    /// this path. Hosts with replaceable registrations must mint a fresh
    /// [`AdmittedProject::source_id`] per registration.
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError>;
}

/// Filesystem and export surfaces beyond admission.
pub trait HostFs: MaybeSend + MaybeSync + 'static {
    /// The version history file of exports on this host. Browsers have none:
    /// their requests carry the history, which they keep under their origin lock.
    #[cfg(not(target_arch = "wasm32"))]
    fn export_ledger_path(&self) -> Result<PathBuf, HostError> {
        Err(HostError::unsupported(
            "export allocation is not available on this host",
        ))
    }

    /// Build output filesystem for the admitted source root. Native hosts also
    /// admit the absolute `emit_roots` configured for the build target.
    /// Prefer [`AdmittedProject::output_fs_for`] at service call sites.
    fn output_fs(
        &self,
        root_path: &str,
        emit_roots: &[Utf8PathBuf],
        source_fs: Arc<dyn ProjectFs>,
    ) -> Result<Arc<dyn ProjectFs>, HostError> {
        let _ = (root_path, emit_roots);
        Ok(source_fs)
    }

    /// Files of a project changed other than through its file systems, and
    /// nobody knows which. [`crate::Service`] tells its own sessions.
    #[cfg(not(target_arch = "wasm32"))]
    fn project_changed(&self, root_path: &str) {
        let _ = root_path;
    }

    /// Disk cache for native world preview snapshots.
    #[cfg(not(target_arch = "wasm32"))]
    fn world_cache_dir(&self) -> Option<std::path::PathBuf> {
        None
    }
}

/// Bundle of host capabilities required by [`crate::Service`].
///
/// Filesystem admission lives on [`HostFs`] and [`ProjectAdmit`]; everything
/// else a service needs from its environment is here.
pub trait Host: ProjectAdmit + HostFs + MaybeSend + MaybeSync + 'static {
    fn config(&self) -> &HostConfig;

    fn now_millis(&self) -> u64;

    /// Wait without blocking the executor (long-polled language messages).
    fn sleep(&self, duration: std::time::Duration) -> BoxFuture<'static, ()> {
        default_sleep(duration)
    }

    /// Network access for public reference sources (Bedrock docs, vanilla samples).
    fn http(&self) -> Option<&dyn HttpClient> {
        None
    }

    /// Run `task` on its own executor (a thread natively, a local task in WASM).
    fn spawn_worker(&self, name: &str, task: WorkerTask) -> Result<(), HostError> {
        spawn_default_worker(name, task)
    }

    fn spawn_blocking<F, R>(&self, f: F) -> BoxFuture<'static, Result<R, HostError>>
    where
        F: FnOnce() -> Result<R, HostError> + MaybeSend + 'static,
        R: MaybeSend + 'static,
    {
        spawn_default_blocking(f)
    }

    fn emit(&self, event: Event);

    /// Resolves named build targets (`minecraft`, `server`, …) for a project on
    /// this machine. Hosts that resolve none publish them to the fallback folder.
    fn target_resolver(&self, root_path: &str) -> Arc<dyn TargetResolver> {
        let _ = root_path;
        Arc::new(NoTargetResolver)
    }

    /// Workspace URI for a language session opened without an explicit one.
    fn lsp_root_uri(&self, root_path: &str) -> String {
        let _ = root_path;
        DEFAULT_LSP_ROOT_URI.to_owned()
    }

    /// Git runs through a host binary; hosts without one reject the domain.
    fn git(&self, request: GitRequest) -> BoxFuture<'_, Result<GitResponse, HostError>> {
        let _ = request;
        Box::pin(async { Err(crate::error::unserved(salp_protocol::Domain::Git)) })
    }

    fn project_store(&self) -> Option<&dyn ProjectStore> {
        None
    }

    /// The extensions installed on this computer.
    fn installed_extensions(&self) -> Option<InstalledExtensions> {
        None
    }
}

/// The extensions installed on this computer, for native hosts.
#[cfg(not(target_arch = "wasm32"))]
pub fn native_extensions() -> InstalledExtensions {
    InstalledExtensions::native(salp_host::device_dir(
        salp_protocol::StorageArea::InstalledExtensions.path(),
    ))
}

/// The files of the project at `root`, for native hosts.
#[cfg(not(target_arch = "wasm32"))]
pub fn native_project(root: impl Into<PathBuf>) -> salp_fs::NativeFs {
    salp_fs::NativeFs::new(root).with_extensions(native_extensions())
}

#[cfg(not(target_arch = "wasm32"))]
fn default_sleep(duration: std::time::Duration) -> BoxFuture<'static, ()> {
    Box::pin(tokio::time::sleep(duration))
}

/// Yield to the JS event loop on whatever global scope runs the artifact (window or worker).
///
/// For zero-duration yields (`Duration::ZERO`), browsers clamp nested `setTimeout(..., 0)`
/// callbacks to 4 ms after 5 iterations, wasting ~50% of wall time during cooperative WASM
/// index warmup and diagnostics sweeps. `MessageChannel` schedules an unclamped macrotask
/// so queued interactive requests still interleave without artificial 4 ms stalls.
#[cfg(target_arch = "wasm32")]
fn default_sleep(duration: std::time::Duration) -> BoxFuture<'static, ()> {
    use wasm_bindgen::JsCast;

    if duration.is_zero() {
        struct PortGuard(Option<(wasm_bindgen::JsValue, wasm_bindgen::JsValue)>);
        impl Drop for PortGuard {
            fn drop(&mut self) {
                if let Some((port1, port2)) = self.0.take() {
                    let _ = js_sys::Reflect::set(
                        &port1,
                        &"onmessage".into(),
                        &wasm_bindgen::JsValue::NULL,
                    );
                    for port in [&port1, &port2] {
                        if let Ok(close) = js_sys::Reflect::get(port, &"close".into())
                            .and_then(|value| value.dyn_into::<js_sys::Function>())
                        {
                            let _ = close.call0(port);
                        }
                    }
                }
            }
        }

        let mut ports: Option<(wasm_bindgen::JsValue, wasm_bindgen::JsValue)> = None;
        let promise = js_sys::Promise::new(&mut |resolve, _reject| {
            let global = js_sys::global();
            let ctor = js_sys::Reflect::get(&global, &"MessageChannel".into())
                .ok()
                .and_then(|value| value.dyn_into::<js_sys::Function>().ok());
            let scheduled = ctor.and_then(|ctor| {
                let channel = js_sys::Reflect::construct(&ctor, &js_sys::Array::new()).ok()?;
                let port1 = js_sys::Reflect::get(&channel, &"port1".into()).ok()?;
                let port2 = js_sys::Reflect::get(&channel, &"port2".into()).ok()?;
                let post = js_sys::Reflect::get(&port2, &"postMessage".into())
                    .ok()?
                    .dyn_into::<js_sys::Function>()
                    .ok()?;
                js_sys::Reflect::set(&port1, &"onmessage".into(), &resolve).ok()?;
                post.call1(&port2, &wasm_bindgen::JsValue::UNDEFINED).ok()?;
                ports = Some((port1, port2));
                Some(())
            });
            if scheduled.is_none() {
                let set_timeout = js_sys::Reflect::get(&global, &"setTimeout".into())
                    .ok()
                    .and_then(|function| function.dyn_into::<js_sys::Function>().ok());
                match set_timeout {
                    Some(set_timeout) => {
                        let _ = set_timeout.call2(&global, &resolve, &0.into());
                    }
                    None => {
                        let _ = resolve.call0(&wasm_bindgen::JsValue::UNDEFINED);
                    }
                }
            }
        });
        let guard = PortGuard(ports);
        return Box::pin(async move {
            let _guard = guard;
            let _ = wasm_bindgen_futures::JsFuture::from(promise).await;
        });
    }

    // A worker notification or session close can win the race with a
    // deadline. Cancel the outstanding JS callback even on an unpolled drop.
    struct Timer(Option<wasm_bindgen::JsValue>);
    impl Drop for Timer {
        fn drop(&mut self) {
            let Some(id) = self.0.take() else { return };
            let global = js_sys::global();
            if let Some(clear) = js_sys::Reflect::get(&global, &"clearTimeout".into())
                .ok()
                .and_then(|value| value.dyn_into::<js_sys::Function>().ok())
            {
                let _ = clear.call1(&global, &id);
            }
        }
    }
    let mut timer = Timer(None);
    let millis = i32::try_from(duration.as_millis()).unwrap_or(i32::MAX);
    let promise = js_sys::Promise::new(&mut |resolve, _reject| {
        let global = js_sys::global();
        timer.0 = js_sys::Reflect::get(&global, &"setTimeout".into())
            .ok()
            .and_then(|function| function.dyn_into::<js_sys::Function>().ok())
            .and_then(|timeout| timeout.call2(&global, &resolve, &millis.into()).ok());
        if timer.0.is_none() {
            let _ = resolve.call0(&wasm_bindgen::JsValue::UNDEFINED);
        }
    });
    Box::pin(async move {
        let _ = wasm_bindgen_futures::JsFuture::from(promise).await;
        drop(timer.0.take());
    })
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn spawn_default_worker(name: &str, task: WorkerTask) -> Result<(), HostError> {
    std::thread::Builder::new()
        .name(name.to_owned())
        .spawn(move || {
            match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime.block_on(task()),
                Err(error) => eprintln!("salp worker runtime failed to start: {error}"),
            }
        })
        .map(|_| ())
        .map_err(|error| {
            HostError::new(
                ErrorCode::Internal,
                format!("failed to spawn {name}: {error}"),
            )
        })
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn spawn_default_worker(_name: &str, task: WorkerTask) -> Result<(), HostError> {
    wasm_bindgen_futures::spawn_local(task());
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
fn spawn_default_blocking<F, R>(f: F) -> BoxFuture<'static, Result<R, HostError>>
where
    F: FnOnce() -> Result<R, HostError> + Send + 'static,
    R: Send + 'static,
{
    Box::pin(async move {
        tokio::task::spawn_blocking(f).await.map_err(|error| {
            HostError::new(
                ErrorCode::Internal,
                format!("blocking task failed: {error}"),
            )
        })?
    })
}

#[cfg(target_arch = "wasm32")]
fn spawn_default_blocking<F, R>(f: F) -> BoxFuture<'static, Result<R, HostError>>
where
    F: FnOnce() -> Result<R, HostError> + 'static,
    R: 'static,
{
    Box::pin(async move { f() })
}

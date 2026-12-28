//! Tauri commands for Send to Device and live reload.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use salp_protocol::{
    AskedReload, DeviceBuildUpdate, DeviceLinkStatus, ErrorCode, HostError, LiveReloadStatus,
    MinecraftSetup, ReloadPolicy,
};
use salp_service::{DeviceAssets, DeviceOptions, DeviceServer, DeviceUpload, LiveReload};
use serde::Deserialize;
use tauri::{AppHandle, Emitter, State};

use crate::error::AppError;

/// JSON metadata of a published export; the raw body holds the files back to back.
pub const EXPORT_HEADER: &str = "salp-device-export";
/// Emitted when a device asks for the latest build; the app exports and publishes it.
pub const REQUEST_EVENT: &str = "salp:device-link-request";
/// Emitted when the connection to Minecraft changes.
pub const LIVE_RELOAD_EVENT: &str = "salp:live-reload-changed";
/// The device page, a Vite entry of the IDE.
const PAGE: &str = "/sidecar/index.html";
/// The app icon the page shows.
const ICON: &str = "/pwa-192.png";

/// The device page and its files from the app's bundle, or from the Vite dev
/// server under `tauri dev`, which embeds no frontend.
struct BundledPage {
    app: AppHandle,
}

impl DeviceAssets for BundledPage {
    fn page(&self) -> Option<Vec<u8>> {
        self.file(PAGE).map(|(_, bytes)| bytes)
    }

    fn file(&self, path: &str) -> Option<(String, Vec<u8>)> {
        if tauri::is_dev() {
            if !dev_path_allowed(path) {
                return None;
            }
            let url = self.app.config().build.dev_url.clone()?;
            return dev_server_file(&url, path);
        }
        // Only the page and the bundle's hashed files; the resolver answers
        // a path it lacks with the app's own index.html.
        let wanted_html = path == PAGE;
        if !wanted_html && !path.starts_with("/assets/") && path != ICON {
            return None;
        }
        let asset = self.app.asset_resolver().get(path.to_owned())?;
        let html = asset.mime_type.starts_with("text/html");
        (html == wanted_html).then_some((asset.mime_type, asset.bytes))
    }
}

/// Whether a device may load `path` from the Vite dev server: the page's
/// modules, styles and images, never other files Vite would serve, as the
/// device server listens on the network.
fn dev_path_allowed(path: &str) -> bool {
    const ROOTS: [&str; 8] = [
        "/sidecar/",
        "/app/",
        "/solid/",
        "/node_modules/",
        "/@vite/client",
        "/@vite/env",
        "/@id/__x00__",
        "/@solid-refresh",
    ];
    const EXTENSIONS: [&str; 12] = [
        "js", "mjs", "jsx", "ts", "tsx", "css", "svg", "png", "webp", "woff", "woff2", "html",
    ];
    let file = path.split(['?', '#']).next().unwrap_or_default();
    if file.contains("..") || file.contains('%') || file.contains('\\') {
        return false;
    }
    if file == PAGE || file == ICON {
        return true;
    }
    let extension = file.rsplit_once('.').map(|(_, extension)| extension);
    let module = extension.is_some_and(|extension| EXTENSIONS.contains(&extension));
    // Vite names workspace packages by their absolute path.
    if let Some(absolute) = file.strip_prefix("/@fs") {
        let workspace = concat!(env!("CARGO_MANIFEST_DIR"), "/../../..");
        let Ok(workspace) = std::path::Path::new(workspace).canonicalize() else {
            return false;
        };
        let inside = ["packages", "apps/ide", "node_modules"]
            .iter()
            .any(|folder| std::path::Path::new(absolute).starts_with(workspace.join(folder)));
        return inside && module;
    }
    ROOTS.iter().any(|root| file.starts_with(root)) && (module || file.starts_with("/@"))
}

/// `path` from the Vite dev server at `url`. HTTP/1.0, so the answer is
/// neither chunked nor kept alive.
fn dev_server_file(url: &tauri::Url, path: &str) -> Option<(String, Vec<u8>)> {
    let host = url.host_str()?;
    let port = url.port_or_known_default()?;
    let mut stream = std::net::TcpStream::connect((host, port)).ok()?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .ok()?;
    write!(stream, "GET {path} HTTP/1.0\r\nHost: {host}:{port}\r\n\r\n").ok()?;
    let mut response = Vec::new();
    stream.read_to_end(&mut response).ok()?;
    let split = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&response[..split]);
    if !head.lines().next()?.contains(" 200") {
        return None;
    }
    let media = head
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("content-type"))
        .map_or("application/octet-stream", |(_, value)| value.trim())
        .to_owned();
    Some((media, response[split + 4..].to_vec()))
}

#[derive(Default)]
pub struct DeviceLinkState(Mutex<Option<DeviceServer>>);

impl DeviceLinkState {
    fn lock(&self) -> Result<MutexGuard<'_, Option<DeviceServer>>, AppError> {
        self.0
            .lock()
            .map_err(|_| AppError::from("The device link is unavailable"))
    }
}

#[derive(Deserialize)]
struct ExportHeader {
    label: String,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    build: Option<u32>,
    files: Vec<ExportHeaderFile>,
}

#[derive(Deserialize)]
struct ExportHeaderFile {
    name: String,
    length: usize,
}

#[tauri::command]
pub async fn device_link_start(
    app: AppHandle,
    state: State<'_, DeviceLinkState>,
) -> Result<DeviceLinkStatus, AppError> {
    if let Some(server) = state.lock()?.as_ref() {
        return Ok(server.status());
    }
    let options = DeviceOptions {
        assets: Some(Arc::new(BundledPage { app: app.clone() })),
        on_request: Some(Arc::new(move || {
            let _ = app.emit(REQUEST_EVENT, ());
        })),
    };
    let server = DeviceServer::start(options).await?;
    let mut slot = state.lock()?;
    // A concurrent start may have won; keep the one already serving.
    let server = slot.get_or_insert(server);
    Ok(server.status())
}

// The rest run off the main thread: status encodes a QR code and publishing
// copies the export.
#[tauri::command]
pub async fn device_link_stop(state: State<'_, DeviceLinkState>) -> Result<(), AppError> {
    state.lock()?.take();
    Ok(())
}

#[tauri::command]
pub async fn device_link_status(
    state: State<'_, DeviceLinkState>,
) -> Result<DeviceLinkStatus, AppError> {
    Ok(state
        .lock()?
        .as_ref()
        .map(DeviceServer::status)
        .unwrap_or_default())
}

/// Offer an export: [`EXPORT_HEADER`] names its files and their lengths, the
/// raw body holds them back to back.
#[tauri::command]
pub async fn device_link_publish(
    request: tauri::ipc::Request<'_>,
    state: State<'_, DeviceLinkState>,
) -> Result<DeviceLinkStatus, AppError> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(
            HostError::new(ErrorCode::InvalidInput, "an export requires a raw body").into(),
        );
    };
    let header = request
        .headers()
        .get(EXPORT_HEADER)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| HostError::new(ErrorCode::InvalidInput, "missing export description"))?;
    let header = serde_json::from_str::<ExportHeader>(header)?;
    let mut files = Vec::new();
    let mut offset = 0usize;
    let exceeds = || HostError::new(ErrorCode::InvalidInput, "export files exceed the body");
    for file in header.files {
        let end = offset.checked_add(file.length).ok_or_else(exceeds)?;
        let content = bytes.get(offset..end).ok_or_else(exceeds)?;
        files.push((file.name, Arc::<[u8]>::from(content)));
        offset = end;
    }
    if offset != bytes.len() {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            "the export description leaves part of the body out",
        )
        .into());
    }
    let slot = state.lock()?;
    let server = slot
        .as_ref()
        .ok_or_else(|| HostError::new(ErrorCode::InvalidInput, "Send to Device isn't running"))?;
    server.publish(DeviceUpload {
        label: header.label,
        version: header.version,
        build: header.build,
        files,
    });
    Ok(server.status())
}

/// A build started or finished; the device page shows it.
#[tauri::command]
pub async fn device_link_build(
    update: DeviceBuildUpdate,
    state: State<'_, DeviceLinkState>,
) -> Result<(), AppError> {
    if let Some(server) = state.lock()?.as_ref() {
        server.update_build(update);
    }
    Ok(())
}

/// Packaging the build a device asked for failed.
#[tauri::command]
pub async fn device_link_fail(
    message: String,
    state: State<'_, DeviceLinkState>,
) -> Result<(), AppError> {
    if let Some(server) = state.lock()?.as_ref() {
        server.fail(message);
    }
    Ok(())
}

/// Wait for Minecraft on this computer to connect.
#[tauri::command]
pub async fn live_reload_start(
    app: AppHandle,
    project_path: PathBuf,
) -> Result<LiveReloadStatus, AppError> {
    Ok(LiveReload::process().start(&project_path, tells(app)))
}

fn tells(app: AppHandle) -> Arc<dyn Fn() + Send + Sync> {
    Arc::new(move || {
        let _ = app.emit(LIVE_RELOAD_EVENT, ());
    })
}

/// How the connection does, from then on told with [`LIVE_RELOAD_EVENT`].
#[tauri::command]
pub async fn live_reload_status(
    app: AppHandle,
    project_path: PathBuf,
) -> Result<LiveReloadStatus, AppError> {
    let live_reload = LiveReload::process();
    live_reload.on_change(tells(app));
    Ok(live_reload.status(&project_path))
}

/// Remember what builds of the project do in Minecraft.
#[tauri::command]
pub async fn live_reload_set_policy(
    project_path: PathBuf,
    policy: ReloadPolicy,
) -> Result<LiveReloadStatus, AppError> {
    Ok(LiveReload::process().set_policy(&project_path, policy)?)
}

/// Stop waiting for Minecraft: no open project builds into it.
#[tauri::command]
pub async fn live_reload_stop() -> Result<(), AppError> {
    LiveReload::process().stop();
    Ok(())
}

/// Reload connected Minecraft now, and after builds of the project from then
/// on; `None` when no game is connected. `policy` replaces the project's once.
#[tauri::command]
pub async fn live_reload_now(
    project_path: PathBuf,
    policy: Option<ReloadPolicy>,
) -> Result<Option<AskedReload>, AppError> {
    Ok(LiveReload::process().reload_now(&project_path, policy))
}

/// Take Minecraft out of its world, back to the menu. Returns whether it left.
#[tauri::command]
pub async fn live_reload_leave_world() -> Result<bool, AppError> {
    Ok(LiveReload::process().leave_world().await)
}

/// Whether Minecraft connects its worlds to Salp by itself; `apply` changes its
/// settings so that it does, once it quits. [`LIVE_RELOAD_EVENT`] tells when.
#[tauri::command]
pub async fn minecraft_setup(app: AppHandle, apply: bool) -> Result<MinecraftSetup, AppError> {
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let live_reload = LiveReload::process();
        if apply {
            live_reload.set_up_minecraft(move |_| {
                let _ = app.emit(LIVE_RELOAD_EVENT, ());
            })
        } else {
            Ok(live_reload.minecraft_setup())
        }
    })
    .await
    .map_err(|error| HostError::new(ErrorCode::Internal, error.to_string()))??)
}

/// Use `passcode` for Minecraft's debugger until the app quits.
#[tauri::command]
pub async fn live_reload_unlock(passcode: String) -> Result<(), AppError> {
    LiveReload::process().unlock(passcode).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dev_server_serves_devices_the_page_and_its_modules_only() {
        let workspace = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."))
            .canonicalize()
            .unwrap();
        let fs = |path: &str| format!("/@fs{}/{path}", workspace.display());
        for allowed in [
            PAGE.to_owned(),
            "/sidecar/main.tsx".into(),
            "/@vite/client".into(),
            "/node_modules/.vite/deps/solid-js.js?v=1".into(),
            fs("packages/ui/src/index.ts"),
        ] {
            assert!(dev_path_allowed(&allowed), "{allowed}");
        }
        for denied in [
            "/vite.config.ts.timestamp".to_owned(),
            "/.env".into(),
            "/sidecar/../../../etc/passwd".into(),
            "/@fs/etc/passwd".into(),
            fs("crates/service/src/lib.rs"),
            fs("packages/ui/../../.git/config"),
        ] {
            assert!(!dev_path_allowed(&denied), "{denied}");
        }
    }
}

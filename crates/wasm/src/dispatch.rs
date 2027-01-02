//! Single typed service dispatch entry for browser hosts.

use std::cell::RefCell;
use std::rc::Rc;

use salp_protocol::{Event, Request, Response};
use salp_service::{BrowserHost, CompiledDomains, Service};
use wasm_bindgen::prelude::*;

use crate::fsa::FsaFs;
use crate::{diagnostic, host_error_value};

fn browser_clock() -> u64 {
    js_sys::Date::now() as u64
}

thread_local! {
    static SERVICE: RefCell<Option<Rc<Service<BrowserHost>>>> =
        const { RefCell::new(None) };
}

fn service() -> Rc<Service<BrowserHost>> {
    SERVICE.with(|cell| {
        let mut slot = cell.borrow_mut();
        if let Some(existing) = slot.as_ref() {
            return Rc::clone(existing);
        }
        let created = Rc::new(Service::new(BrowserHost::new(browser_clock)));
        *slot = Some(Rc::clone(&created));
        created
    })
}

/// Register a File System Access directory as the project root for later requests.
#[wasm_bindgen(js_name = registerProjectRoot)]
pub fn register_project_root(root_path: String, root: web_sys::FileSystemDirectoryHandle) {
    let service = service();
    let host = service.host();
    #[cfg(feature = "build")]
    let extensions = Some(host.project_extensions());
    // Nothing runs the scripts of a project.
    #[cfg(not(feature = "build"))]
    let extensions = None;
    let fs = FsaFs::new(root).with_extensions(extensions);
    host.register_root(root_path, std::sync::Arc::new(fs));
}

/// Set the folder that extensions are installed to. Projects registered later use it.
#[wasm_bindgen(js_name = setExtensionStore)]
pub fn set_extension_store(folder: web_sys::FileSystemDirectoryHandle) {
    service()
        .host()
        .set_extensions(salp_fs::InstalledExtensions {
            fs: std::sync::Arc::new(FsaFs::new(folder)),
            // Hooks run with `eval`, next to the page's data.
            scripts_need_trust: true,
        });
}

#[wasm_bindgen(js_name = unregisterProjectRoot)]
pub fn unregister_project_root(root_path: &str) {
    service().host().unregister_root(root_path);
}

/// Decode a Request frame and return a Response frame
/// ([`salp_protocol::frame`]); blobs travel as raw bytes beside the JSON.
#[wasm_bindgen(js_name = dispatch)]
pub async fn dispatch(frame: js_sys::Uint8Array) -> Result<js_sys::Uint8Array, JsValue> {
    let request = Request::decode_served::<CompiledDomains>(&frame.to_vec())
        .map_err(|error| {
            host_error_value(salp_protocol::HostError::new(
                salp_protocol::ErrorCode::InvalidInput,
                format!("invalid service request: {error}"),
            ))
        })?
        .map_err(|domain| host_error_value(salp_service::unserved(domain)))?;
    let response: Response = service().handle(request).await.map_err(host_error_value)?;
    let encoded = response
        .encode_served::<CompiledDomains>()
        .map_err(diagnostic)?;
    Ok(js_sys::Uint8Array::from(encoded.as_slice()))
}

/// Bootstrap metadata uses the same host configuration as `project/protocolInfo`.
#[wasm_bindgen(js_name = protocolInfo)]
pub fn protocol_info() -> Result<JsValue, JsValue> {
    serde_wasm_bindgen::to_value(&salp_service::browser_host::browser_host_config().protocol_info())
        .map_err(diagnostic)
}

/// Drain queued host events (progress, logs).
#[wasm_bindgen(js_name = drainServiceEvents)]
pub fn drain_service_events() -> Result<js_sys::Uint8Array, JsValue> {
    let events: Vec<Event> = service().host().drain_events();
    let encoded = serde_json::to_vec(&events).map_err(diagnostic)?;
    Ok(js_sys::Uint8Array::from(encoded.as_slice()))
}

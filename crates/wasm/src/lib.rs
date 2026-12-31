//! WASM entry points for embedding Salp in web apps via the File System Access API.

use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
mod fsa;

#[cfg(any(target_arch = "wasm32", test))]
mod handles;

#[cfg(target_arch = "wasm32")]
pub use fsa::FsaFs;

#[cfg(target_arch = "wasm32")]
mod dispatch;
#[cfg(target_arch = "wasm32")]
pub use dispatch::{
    dispatch, drain_service_events, protocol_info, register_project_root, unregister_project_root,
};

/// Report Rust panics before the trap. A panic aborts as `unreachable` on
/// wasm32, which otherwise reaches the page without its message or location.
/// Every worker that loads a salp_wasm artifact defines `salpReportPanic`
/// (`reportWorkerPanics` in `@salplabs/ide-runtime`) so the page fails its
/// pending requests at once instead of waiting for their deadlines.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen(start)]
fn install_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        let message = JsValue::from_str(&info.to_string());
        web_sys::console::error_1(&message);
        let report = js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str("salpReportPanic"));
        if let Ok(report) = report.and_then(|value| value.dyn_into::<js_sys::Function>()) {
            let _ = report.call1(&JsValue::NULL, &message);
        }
    }));
}

#[cfg(target_arch = "wasm32")]
fn host_error_value(error: salp_protocol::HostError) -> JsValue {
    serde_wasm_bindgen::to_value(&error).unwrap_or_else(|_| JsValue::from_str(&error.message))
}

#[cfg(target_arch = "wasm32")]
fn diagnostic(error: impl std::fmt::Display) -> JsValue {
    host_error_value(salp_protocol::HostError::new(
        salp_protocol::ErrorCode::Internal,
        error.to_string(),
    ))
}

/// Install the external resource before constructing any artifact services.
#[wasm_bindgen(js_name = initializeBedrockData)]
pub fn initialize_bedrock_data_js(bytes: &[u8]) -> Result<(), JsValue> {
    let data = salp_bedrock_data::BedrockData::from_bundle(std::sync::Arc::from(bytes))
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
    salp_bedrock_data::initialize_bedrock_data(data).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Worker startup can use the browser's native SHA-256 implementation.
/// Hosts without Web Crypto still verify the complete bundle in Rust.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen(js_name = initializeBedrockDataAsync)]
pub async fn initialize_bedrock_data_async(bytes: Vec<u8>) -> Result<(), JsValue> {
    async fn browser_digest(body: &[u8]) -> Option<[u8; 32]> {
        use js_sys::{Reflect, Uint8Array};
        use wasm_bindgen_futures::JsFuture;

        let crypto = Reflect::get(&js_sys::global(), &"crypto".into()).ok()?;
        let subtle = Reflect::get(&crypto, &"subtle".into())
            .ok()?
            .dyn_into::<web_sys::SubtleCrypto>()
            .ok()?;
        let hash = subtle.digest_with_str_and_u8_array("SHA-256", body).ok()?;
        let result = JsFuture::from(hash).await.ok()?;
        Uint8Array::new(&result).to_vec().try_into().ok()
    }
    let data =
        salp_bedrock_data::BedrockData::from_bundle_with_sha256(bytes.into(), browser_digest)
            .await
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
    salp_bedrock_data::initialize_bedrock_data(data).map_err(|e| JsValue::from_str(&e.to_string()))
}

//! The single service entry point for the desktop shell.

use std::future::Future;
use std::panic::AssertUnwindSafe;

use futures_util::FutureExt;
use salp_protocol::{ErrorCode, HostError, Request};
use tauri::State;

use crate::bootstrap::{changes_hub_catalog, BootstrapState};
use crate::desktop_host::DesktopService;
use crate::error::AppError;

/// Service request as a raw frame ([`salp_protocol::frame`]) in both
/// directions. A typed argument would make Tauri parse the JSON into a
/// `serde_json::Value` before deserializing it, and send bytes as base64.
#[tauri::command]
pub async fn salp_dispatch(
    request: tauri::ipc::Request<'_>,
    service: State<'_, DesktopService>,
    bootstrap: State<'_, BootstrapState>,
) -> Result<tauri::ipc::Response, AppError> {
    let tauri::ipc::InvokeBody::Raw(frame) = request.body() else {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            "service requests require a raw frame body",
        )
        .into());
    };
    let request: Request = salp_protocol::frame::decode(frame).map_err(|error| {
        HostError::new(
            ErrorCode::InvalidInput,
            format!("invalid service request: {error}"),
        )
    })?;
    if changes_hub_catalog(&request) {
        bootstrap.invalidate_catalog();
    }
    let response = answer_panics(service.handle(request)).await?;
    let frame = salp_protocol::frame::encode(&response)
        .map_err(|error| HostError::new(ErrorCode::Internal, error.to_string()))?;
    Ok(tauri::ipc::Response::new(frame))
}

/// Answers a request that panics with an error. Without an answer Tauri takes its
/// connection for broken: it sends the request again and moves every later one to
/// JSON messages, which can't carry the raw frames.
async fn answer_panics<T>(
    request: impl Future<Output = Result<T, HostError>>,
) -> Result<T, HostError> {
    let panic = match AssertUnwindSafe(request).catch_unwind().await {
        Ok(result) => return result,
        Err(panic) => panic,
    };
    let message = panic
        .downcast_ref::<String>()
        .map(String::as_str)
        .or_else(|| panic.downcast_ref::<&str>().copied())
        .unwrap_or("unknown cause");
    Err(HostError::new(
        ErrorCode::Internal,
        format!("Salp crashed on this request: {message}. Its log file has the details."),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_request_that_panics_is_answered_with_an_error() {
        let error = answer_panics::<()>(async {
            tokio::task::yield_now().await;
            panic!("discovered manifest path")
        })
        .await
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(error.message.contains("discovered manifest path"));

        assert_eq!(answer_panics(async { Ok(1) }).await.unwrap(), 1);
    }
}

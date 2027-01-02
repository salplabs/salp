//! Routes extension requests to the store of this computer.

use salp_protocol::{ExtensionRequest, ExtensionResponse, HostError};

use crate::drafts::project_root;
use crate::host::{BoxFuture, Host};

struct Effects<'a, H: ?Sized>(&'a H);

impl<H: Host + ?Sized> salp_extension_store::Effects for Effects<'_, H> {
    fn fetch(
        &self,
        request: salp_host::HttpRequest,
    ) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
        match self.0.http() {
            Some(http) => http.fetch(request),
            None => Box::pin(std::future::ready(Err(HostError::unsupported(
                "this host has no network access",
            )))),
        }
    }

    fn now_millis(&self) -> u64 {
        self.0.now_millis()
    }

    fn sleep(&self, duration: std::time::Duration) -> BoxFuture<'static, ()> {
        self.0.sleep(duration)
    }
}

pub(crate) async fn handle<H: Host + ?Sized>(
    host: &H,
    request: ExtensionRequest,
) -> Result<ExtensionResponse, HostError> {
    let installed = host
        .installed_extensions()
        .ok_or_else(|| HostError::unsupported("this host can't install extensions"))?;
    // Answers belong to the project, also if they are given in a draft.
    let root = match &request {
        ExtensionRequest::List { root_path } | ExtensionRequest::Ui { root_path, .. } => {
            root_path.as_deref()
        }
        ExtensionRequest::Install { root_path, .. } => root_path.as_deref().map(project_root),
        ExtensionRequest::Trust { root_path, .. } => Some(project_root(root_path)),
        _ => None,
    };
    let project = match root {
        Some(root) => Some(host.admit_project(root)?.source_fs),
        None => None,
    };
    salp_extension_store::handle(&Effects(host), installed, project, request).await
}

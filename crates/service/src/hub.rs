//! Hub domain: recent projects, libraries, favorites, and the scaffold catalog.

use salp_protocol::{HostError, HubRequest, HubResponse};

use crate::error;
use crate::host::{Host, ProjectStore};

pub(crate) async fn handle<H: Host + ?Sized>(
    host: &H,
    request: HubRequest,
) -> Result<HubResponse, HostError> {
    let store = || -> Result<&dyn ProjectStore, HostError> {
        host.project_store().ok_or_else(|| {
            HostError::unsupported("hub project store is not available on this host")
        })
    };
    Ok(match request {
        HubRequest::ScaffoldCatalog => {
            HubResponse::Catalog(salp_project::scaffold_catalog().map_err(error::internal)?)
        }
        HubRequest::ListRecent => HubResponse::Recent {
            projects: store()?.list_recent()?,
        },
        HubRequest::SaveRecent(req) => {
            store()?.save_recent(req.entry)?;
            HubResponse::Empty
        }
        HubRequest::RemoveRecent(req) => {
            store()?.remove_recent(&req.id)?;
            HubResponse::Empty
        }
        HubRequest::ListLibraries => HubResponse::Libraries {
            libraries: store()?.list_libraries()?,
        },
        HubRequest::SaveLibrary(req) => {
            store()?.save_library(req.entry)?;
            HubResponse::Empty
        }
        HubRequest::RemoveLibrary(req) => {
            store()?.remove_library(&req.id)?;
            HubResponse::Empty
        }
        HubRequest::ListFavorites => HubResponse::Favorites {
            paths: store()?.list_favorites()?,
        },
        HubRequest::SetFavorite(req) => {
            store()?.set_favorite(req.path, req.favorite)?;
            HubResponse::Empty
        }
    })
}

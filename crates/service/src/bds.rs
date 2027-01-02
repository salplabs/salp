//! Bedrock Dedicated Server test runtime. One process manager serves the host,
//! so the server keeps running across project sessions until stopped.

use std::path::PathBuf;

use salp_bds::{BdsError, BdsManager};
#[cfg(feature = "build")]
use salp_project_config::TargetName;
use salp_protocol::{BdsRequest, BdsResponse, ErrorCode, HostError};

use crate::{Host, Service};

fn manager() -> BdsManager {
    BdsManager::process()
}

/// Save the world and stop a server this process runs. Hosts call this when
/// they quit, so the guest is not cut off mid-write.
pub fn shutdown_bds() {
    if let Some(manager) = BdsManager::process_started() {
        let _ = manager.stop();
    }
}

/// After a build commits, let the project's server pick up what it published
/// to the `server` target: activate the packs, then reload or restart.
#[cfg(feature = "build")]
pub(crate) fn after_commit(root_path: &str, published: &[salp_project::PublishedDestination]) {
    let Some(server) = published
        .iter()
        .find(|destination| destination.id == TargetName::Server.as_str() && !destination.fallback)
    else {
        return;
    };
    // A running server still picks up experiments a build changed in config.json.
    if server.written.is_empty()
        && server.removed.is_empty()
        && !manager().runs(std::path::Path::new(root_path))
    {
        return;
    }
    let paths = |paths: &[camino::Utf8PathBuf]| {
        paths
            .iter()
            .map(|path| path.as_std_path().to_path_buf())
            .collect()
    };
    let project = PathBuf::from(root_path);
    manager().apply_in_background(
        project.clone(),
        paths(&server.written),
        paths(&server.removed),
        move |server| crate::LiveReload::process().server_policy(&project, server),
        |action| {
            if action == salp_protocol::BdsDeployAction::Reloaded {
                crate::minecraft_link::MinecraftLink::process().server_reloaded();
            }
        },
    );
}

/// [`crate::minecraft_target_resolver`] with `server` resolved to the server
/// instance of the project at `root_path`.
pub fn machine_target_resolver(
    root_path: &str,
) -> std::sync::Arc<dyn salp_project_config::TargetResolver> {
    salp_bds::server_targets(
        std::path::Path::new(root_path),
        crate::minecraft_target_resolver(),
    )
}

fn profile_name(profile: Option<String>) -> String {
    profile.unwrap_or_else(|| salp_project_config::DEV_PROFILE.to_owned())
}

pub(crate) fn host_error(error: BdsError) -> HostError {
    let code = match &error {
        BdsError::InvalidInput(_) | BdsError::WorldExists(_) | BdsError::EulaRequired { .. } => {
            ErrorCode::InvalidInput
        }
        BdsError::WorldMissing(_) => ErrorCode::NotFound,
        BdsError::Io { source, .. } if source.kind() == std::io::ErrorKind::PermissionDenied => {
            ErrorCode::PermissionDenied
        }
        _ => ErrorCode::Internal,
    };
    HostError::new(code, error.to_string())
}

pub(crate) async fn handle<H: Host>(
    service: &Service<H>,
    request: BdsRequest,
) -> Result<BdsResponse, HostError> {
    service
        .host
        .spawn_blocking(move || dispatch(&manager(), request).map_err(host_error))
        .await
}

fn dispatch(manager: &BdsManager, request: BdsRequest) -> salp_bds::Result<BdsResponse> {
    let project = |path: String| PathBuf::from(path);
    Ok(match request {
        BdsRequest::Status(request) => {
            BdsResponse::Status(manager.status(&project(request.project_path)))
        }
        BdsRequest::AcceptEula(request) => {
            manager.accept_eula()?;
            BdsResponse::Status(manager.status(&project(request.project_path)))
        }
        BdsRequest::Settings(request) => {
            BdsResponse::Settings(manager.settings(&project(request.project_path)))
        }
        BdsRequest::UpdateSettings(request) => BdsResponse::Settings(
            manager.update_settings(&project(request.project_path), request.settings)?,
        ),
        BdsRequest::Versions(request) => BdsResponse::Versions(manager.versions(request.edition)),
        // Start returns at once; installs and guest boots report through status and logs.
        BdsRequest::Start(request) => {
            let project = project(request.project_path);
            if !manager.eula_accepted() {
                return Err(BdsError::EulaRequired {
                    url: salp_bds::EULA_URL,
                });
            }
            manager.use_profile(&project, profile_name(request.profile), None);
            BdsResponse::Status(manager.start_background(&project))
        }
        BdsRequest::Stop(request) => {
            let project = project(request.project_path);
            manager.stop_project(&project)?;
            BdsResponse::Status(manager.status(&project))
        }
        // A restart also moves the server to the build its profile pins now.
        BdsRequest::Restart(request) => {
            let project = project(request.project_path);
            manager.use_profile(&project, profile_name(request.profile), None);
            BdsResponse::Status(manager.restart(&project)?)
        }
        BdsRequest::Command(request) => {
            manager.command(&project(request.project_path), &request.command)?;
            BdsResponse::Empty
        }
        BdsRequest::Logs(request) => BdsResponse::Logs(manager.logs(request.cursor)),
        BdsRequest::Worlds(request) => {
            BdsResponse::Worlds(manager.worlds(&project(request.project_path)))
        }
        BdsRequest::PushWorld(request) => BdsResponse::Worlds(manager.push_world(
            &project(request.project_path),
            &PathBuf::from(request.source_path),
            request.name.as_deref(),
            request.replace,
        )?),
        BdsRequest::CreateWorld(request) => BdsResponse::Worlds(manager.create_world(
            &project(request.project_path),
            &request.name,
            request.kind,
        )?),
        BdsRequest::DeleteWorld(request) => BdsResponse::Worlds(
            manager.delete_world(&project(request.project_path), &request.name)?,
        ),
        BdsRequest::SelectWorld(request) => BdsResponse::Worlds(
            manager.select_world(&project(request.project_path), &request.name)?,
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_protocol::{BdsCreateWorldRequest, BdsProjectRequest, BdsWorldKind};

    #[test]
    fn routes_world_requests_through_one_manager() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = dir.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let path = project.to_string_lossy().into_owned();
        let BdsResponse::Worlds(worlds) = dispatch(
            &manager,
            BdsRequest::CreateWorld(BdsCreateWorldRequest {
                project_path: path.clone(),
                name: "Void".into(),
                kind: BdsWorldKind::Void,
            }),
        )
        .unwrap() else {
            panic!("expected worlds");
        };
        assert_eq!(worlds.worlds.len(), 1);
        let error = dispatch(
            &manager,
            BdsRequest::CreateWorld(BdsCreateWorldRequest {
                project_path: path.clone(),
                name: "Void".into(),
                kind: BdsWorldKind::Flat,
            }),
        )
        .map_err(host_error)
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        let BdsResponse::Status(status) = dispatch(
            &manager,
            BdsRequest::Status(BdsProjectRequest { project_path: path }),
        )
        .unwrap() else {
            panic!("expected status");
        };
        assert!(!status.eula_accepted);
    }
}

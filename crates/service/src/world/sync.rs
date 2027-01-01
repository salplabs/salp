use salp_protocol::HostError;

#[cfg(not(target_arch = "wasm32"))]
use super::*;
#[cfg(not(target_arch = "wasm32"))]
use std::path::Path;

/// Runs blocking filesystem discovery off the async runtime.
#[cfg(not(target_arch = "wasm32"))]
pub fn list_worlds(request: salp_protocol::WorldProjectRequest) -> Result<WorldsList, HostError> {
    let salp_protocol::WorldProjectRequest { project_path } = request;
    let root = Path::new(&project_path);
    let config = salp_world::read_project_config(root).map_err(crate::error::world)?;
    Ok(list_project_worlds(&project_path, config.as_ref()))
}

/// The CLI may have selected a custom config. Both hosts use the same
/// machine export history and project-specific server identity.
#[cfg(not(target_arch = "wasm32"))]
pub fn list_project_worlds(
    project: &str,
    config: Option<&salp_project_config::ProjectConfig>,
) -> WorldsList {
    use crate::pack_identity::{channels, ProjectPacks};
    let root = Path::new(project);
    let mut listing = salp_world::list_worlds_with_config(root, config);
    if let Some(config) = config.filter(|_| !listing.minecraft_worlds.is_empty()) {
        #[cfg(feature = "bds")]
        let resolver = crate::machine_target_resolver(project);
        #[cfg(not(feature = "bds"))]
        let resolver = crate::minecraft_target_resolver();
        let channels = channels(crate::native_export_ledger().ok(), &*resolver);
        let packs = ProjectPacks::read(project, config, &channels);
        let ids = packs.sources.into_keys().collect::<Vec<_>>();
        salp_world::mark_project_worlds(root, &mut listing.minecraft_worlds, &ids);
    }
    listing
}

/// Editor-only world discovery. Unlike `list_worlds`, this never inspects
/// installed `com.mojang` roots.
#[cfg(not(target_arch = "wasm32"))]
pub fn list_configured_worlds(
    request: salp_protocol::WorldProjectRequest,
) -> Result<Vec<salp_world::WorldEntry>, HostError> {
    let salp_protocol::WorldProjectRequest { project_path } = request;
    salp_world::list_configured_worlds(Path::new(&project_path), None).map_err(crate::error::world)
}

/// Delete a configured project world through the confined Rust filesystem
/// implementation. Installed Minecraft worlds are never valid targets here.
#[cfg(not(target_arch = "wasm32"))]
pub fn delete_configured_world(
    request: salp_protocol::WorldProjectPathRequest,
) -> Result<(), HostError> {
    let salp_protocol::WorldProjectPathRequest {
        project_path,
        world_path,
    } = request;
    salp_world::delete_configured_world(Path::new(&project_path), Path::new(&world_path))
        .map_err(crate::error::world)?;
    Ok(())
}

/// Delete an installed Minecraft world through the detected-root-confined
/// Rust filesystem implementation.
#[cfg(not(target_arch = "wasm32"))]
pub fn delete_installed_world(request: salp_protocol::WorldPathRequest) -> Result<(), HostError> {
    let salp_protocol::WorldPathRequest { world_path } = request;
    salp_world::delete_installed_world(Path::new(&world_path)).map_err(crate::error::world)?;
    Ok(())
}

/// Create Bedrock world metadata through the shared Rust world implementation.
/// The project filesystem write remains in the IDE so this works with both
/// native and browser project roots through their respective adapters.
pub fn create_world_level_dat(
    request: salp_protocol::WorldLevelDatRequest,
) -> Result<Vec<u8>, HostError> {
    let salp_protocol::WorldLevelDatRequest {
        level_name,
        generator,
    } = request;
    salp_world::create_world_level_dat(&level_name, generator).map_err(crate::error::internal)
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn plan_world_sync(
    request: salp_protocol::WorldSyncPlanRequest,
) -> Result<SyncPlan, HostError> {
    let salp_protocol::WorldSyncPlanRequest {
        project_path,
        direction,
        world_name,
        installed_path,
        backup,
    } = request;
    salp_world::plan_selected_sync(
        Path::new(&project_path),
        None,
        direction,
        world_name.as_deref(),
        backup,
        installed_path.as_deref().map(Path::new),
    )
    .map_err(crate::error::world)
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn execute_world_sync(
    request: salp_protocol::WorldSyncExecuteRequest,
) -> Result<SyncPlan, HostError> {
    let salp_protocol::WorldSyncExecuteRequest { project_path, plan } = request;
    salp_world::execute_sync(Path::new(&project_path), &plan).map_err(crate::error::world)
}

#[cfg(not(target_arch = "wasm32"))]
fn world_icon_dto(icon: WorldIcon) -> WorldIconDto {
    WorldIconDto {
        bytes: icon.bytes.into(),
        mime: icon.mime.to_string(),
    }
}

/// `world_path` must resolve to a direct child of a project world root or a
/// detected Minecraft `minecraftWorlds` root; anything else is rejected
/// before touching the filesystem so the webview cannot read arbitrary
/// paths through this command.
#[cfg(not(target_arch = "wasm32"))]
pub fn load_world_icon(
    request: salp_protocol::WorldProjectPathRequest,
) -> Result<Option<WorldIconDto>, HostError> {
    let salp_protocol::WorldProjectPathRequest {
        project_path,
        world_path,
    } = request;
    let confined =
        salp_world::confine_world_path_in_project(Path::new(&project_path), Path::new(&world_path))
            .map_err(crate::error::world)?;
    Ok(salp_world::load_world_icon(&confined)
        .map_err(crate::error::world)?
        .map(world_icon_dto))
}

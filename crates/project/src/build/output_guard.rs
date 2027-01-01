//! Keeps a build out of the project's own files. An output folder that has
//! become a link to them would get them overwritten and pruned.

use std::path::{Path, PathBuf};

use salp_fs::ProjectFs;
use salp_project_config::output::world_folders;
use salp_project_config::{OutputTargets, ProjectConfig};

use super::types::BuildError;

/// Refuse outputs that are the project folder, or that a link leads to its packs
/// or worlds, into them or above them. Folders the config itself puts there, such
/// as `BP/target`, and links to anywhere else are fine. The filesystem itself
/// refuses links below an output folder.
pub(super) fn check_outputs(
    fs: &dyn ProjectFs,
    config: &ProjectConfig,
    targets: &OutputTargets,
) -> Result<(), BuildError> {
    let Some(root) = fs.native_root() else {
        return Ok(());
    };
    let project = physical(root);
    let mut authored = None;
    let roots = targets.emit_roots();
    // Minecraft's folder may well hold the whole project. There, only the pack
    // folders count, and a build leaves those that are links alone.
    for folder in targets.owned_roots() {
        let path = root.join(&folder);
        if !roots.contains(&folder) && path.is_symlink() {
            continue;
        }
        let found = physical(&path);
        let inside = folder.as_std_path();
        let inside = inside.strip_prefix(root).unwrap_or(inside);
        let refused = if found == project {
            true
        } else if found == project.join(inside) {
            false
        } else {
            let authored = authored.get_or_insert_with(|| {
                let packs = config.packs.values().map(camino::Utf8PathBuf::from);
                packs
                    .chain(world_folders(config))
                    .map(|path| physical(&root.join(path)))
                    .collect::<Vec<_>>()
            });
            authored
                .iter()
                .any(|path| found.starts_with(path) || path.starts_with(&found))
        };
        if refused {
            return Err(BuildError::Other(format!(
                "The output folder `{folder}` is really `{}`, which holds the project's own files. Building there could overwrite or delete them. Remove the link or choose another target.",
                found.display()
            )));
        }
    }
    Ok(())
}

/// Where `path` really is. What doesn't exist yet will be in its parent.
fn physical(path: &Path) -> PathBuf {
    path.ancestors()
        .find_map(|parent| {
            let found = std::fs::canonicalize(parent).ok()?;
            Some(found.join(path.strip_prefix(parent).ok()?))
        })
        .unwrap_or_else(|| path.to_owned())
}

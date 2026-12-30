//! Discovery of project and installed Minecraft worlds for the World Sync UI.

use salp_syntax::Order as _;
use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use salp_project_config::ProjectConfig;

use crate::discover::{
    detect_com_mojang_paths, detect_world_roots, project_world_roots, read_project_config,
    WorldRoot,
};
use crate::error::{Result, WorldError};

use salp_protocol::MinecraftEdition;
pub use salp_protocol::WorldEntry;

pub use salp_protocol::WorldsList;

// Discovery can show a partial list. Sync must see all potential matches
// to establish that a name identifies just one world.
pub(crate) enum Scan<'a> {
    Discovery,
    Sync(Option<&'a str>),
}

pub(crate) fn world_dirs<'a>(
    root: &'a Path,
    requested: Option<&'a str>,
) -> Result<impl Iterator<Item = Result<WorldEntry>> + 'a> {
    let entries = std::fs::read_dir(root).map_err(|error| WorldError::from_io(root, error))?;
    Ok(entries.filter_map(move |entry| {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => return Some(Err(WorldError::from_io(root, error))),
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if requested.is_some_and(|wanted| wanted != name) || crate::sync::is_sync_directory(&name) {
            return None;
        }
        let path = entry.path();
        match path.metadata() {
            Ok(metadata) if metadata.is_dir() => Some(Ok(WorldEntry {
                name,
                path,
                display_name: None,
                belongs_to_project: None,
                edition: None,
            })),
            Ok(_) => None,
            Err(error) => Some(Err(WorldError::from_io(path, error))),
        }
    }))
}

pub(crate) fn list_world_dirs(root: &Path) -> Vec<WorldEntry> {
    let mut worlds: Vec<_> = world_dirs(root, None)
        .into_iter()
        .flatten()
        .flatten()
        .collect();
    worlds.order_by(|a, b| a.name.cmp(&b.name));
    worlds
}

/// Full world picture for a project: its configured world folders plus
/// whatever the current machine has installed for Minecraft. Never errors —
/// missing configuration or a missing Minecraft install just yield empty
/// lists so the UI can render helpful empty states instead of failing.
pub fn list_worlds(project_root: &Path) -> Result<WorldsList> {
    let config = read_project_config(project_root)?;
    Ok(list_worlds_with_config(project_root, config.as_ref()))
}

/// List worlds using an already selected project configuration. Hosts that
/// support custom config paths can share discovery without reading config.json.
pub fn list_worlds_with_config(project_root: &Path, config: Option<&ProjectConfig>) -> WorldsList {
    let mut listing = list_installed_worlds();
    let project_worlds = match config {
        Some(config) => match project_world_roots(config, project_root) {
            Ok(roots) => {
                // Two entries may name the same folder.
                let mut seen = HashSet::new();
                let mut worlds: Vec<_> = roots
                    .iter()
                    .filter(|root| root.canonicalize().is_ok_and(|path| seen.insert(path)))
                    .flat_map(|root| list_world_dirs(root))
                    .collect();
                worlds.order_by(|a, b| a.name.cmp(&b.name).then_with(|| a.path.cmp(&b.path)));
                worlds
            }
            Err(_) => Vec::new(),
        },
        None => Vec::new(),
    };

    listing.project_worlds = project_worlds;
    listing
}

/// List only worlds declared by `config.worlds`.
///
/// This is deliberately separate from [`list_worlds`]: the editor must never
/// broaden its world scope to installed `com.mojang` data.
/// Pass the selected config when it is already loaded, or `None` to read config.json.
pub fn list_configured_worlds(
    project_root: &Path,
    config: Option<&ProjectConfig>,
) -> Result<Vec<WorldEntry>> {
    let default;
    let config = if config.is_some() {
        config
    } else {
        default = read_project_config(project_root)?;
        default.as_ref()
    };
    project_worlds(project_root, config, Scan::Discovery)
}

pub(crate) fn project_worlds(
    project_root: &Path,
    config: Option<&ProjectConfig>,
    scan: Scan<'_>,
) -> Result<Vec<WorldEntry>> {
    let strict = matches!(scan, Scan::Sync(_));
    let mut worlds = Vec::new();
    for root in resolve_world_roots(project_root, config, strict)? {
        let entries = match scan {
            Scan::Sync(requested) => world_dirs(&root, requested)?.collect::<Result<Vec<_>>>()?,
            Scan::Discovery => list_world_dirs(&root),
        };
        for world in entries {
            match world.path.canonicalize() {
                Ok(path) if path.starts_with(&root) => worlds.push(world),
                Err(error) if strict => return Err(WorldError::from_io(world.path, error)),
                _ => {}
            }
        }
    }
    worlds.order_by(|a, b| a.name.cmp(&b.name).then_with(|| a.path.cmp(&b.path)));
    worlds.dedup_by(|a, b| a.path == b.path);
    Ok(worlds)
}

/// Existing roots shared by project listing, icon lookup and deletion.
pub(crate) fn configured_world_roots(
    project_root: &Path,
    config: Option<&ProjectConfig>,
) -> Result<Vec<PathBuf>> {
    resolve_world_roots(project_root, config, false)
}

fn resolve_world_roots(
    project_root: &Path,
    config: Option<&ProjectConfig>,
    strict: bool,
) -> Result<Vec<PathBuf>> {
    let project_root = project_root
        .canonicalize()
        .map_err(|error| WorldError::from_io(project_root, error))?;
    let roots = match config.map(|config| project_world_roots(config, &project_root)) {
        Some(Ok(roots)) => roots,
        None | Some(Err(WorldError::ProjectWorldsMissing)) => vec![project_root.join("worlds")],
        Some(Err(error)) => return Err(error),
    };
    let mut resolved = Vec::new();
    for root in roots {
        match root.canonicalize() {
            Ok(path) if path.starts_with(&project_root) => resolved.push(path),
            // A configured folder may not have been created yet.
            Err(error) if strict && error.kind() != std::io::ErrorKind::NotFound => {
                return Err(WorldError::from_io(root, error));
            }
            _ => {}
        }
    }
    Ok(resolved)
}

/// Delete one configured project world after enforcing the same direct-child
/// confinement used by the editor's other world commands.
pub fn delete_configured_world(project_root: &Path, world_path: &Path) -> Result<()> {
    let config = read_project_config(project_root)?;
    let roots = configured_world_roots(project_root, config.as_ref())?;
    delete_from_canonical_roots(world_path, roots.into_iter())
}

fn delete_world_from_roots(world_path: &Path, roots: &[PathBuf]) -> Result<()> {
    delete_from_canonical_roots(
        world_path,
        roots.iter().filter_map(|root| root.canonicalize().ok()),
    )
}

fn delete_from_canonical_roots(
    world_path: &Path,
    roots: impl Iterator<Item = PathBuf>,
) -> Result<()> {
    // Keep the last component intact. Resolving a link to a sibling would
    // turn a request to delete the link into deletion of the sibling.
    let reject = || WorldError::PathConfinement {
        path: world_path.to_owned(),
    };
    let name = world_path.file_name().ok_or_else(reject)?;
    let parent = world_path.parent().ok_or_else(reject)?;
    let parent = parent.canonicalize().map_err(|_| reject())?;
    let path = parent.join(name);
    if path.is_symlink() || crate::confine::confine_to_canonical_roots(&path, roots)? != path {
        return Err(reject());
    }
    let work = crate::sync::work_directory(&parent)?;
    // The root may have been swapped before the directory was created.
    if path.canonicalize().ok().as_ref() != Some(&path) {
        return Err(reject());
    }
    delete_through(&path, name, work)
}

/// Move the world into `work`, then delete it there. If the root is swapped
/// after the checks, the new one has no directory with this random name, so
/// neither the move nor the deletion can reach a world in it.
fn delete_through(path: &Path, name: &OsStr, work: tempfile::TempDir) -> Result<()> {
    let moved = work.path().join(name);
    std::fs::rename(path, &moved).map_err(|error| WorldError::from_io(path, error))?;
    let Err(error) = std::fs::remove_dir_all(&moved) else {
        return Ok(());
    };
    // Show what is left in its old place, so that deleting can be retried.
    if std::fs::rename(&moved, path).is_err() && moved.exists() {
        return Err(WorldError::from_io(work.keep().join(name), error));
    }
    Err(WorldError::from_io(path, error))
}

/// Delete one installed Minecraft world after enforcing that it is a direct
/// child of a detected `minecraftWorlds` directory.
pub fn delete_installed_world(world_path: &Path) -> Result<()> {
    delete_world_from_roots(world_path, &detect_com_mojang_paths())
}

/// List installed Minecraft worlds without requiring an open Salp project.
pub fn list_installed_worlds() -> WorldsList {
    let mut roots = detect_world_roots();
    roots.order_by(|a, b| a.path.cmp(&b.path));
    WorldsList {
        project_worlds: Vec::new(),
        minecraft_worlds: roots.iter().flat_map(installed_in).collect(),
        minecraft_roots: roots.into_iter().map(|root| root.path).collect(),
    }
}

fn installed_in(root: &WorldRoot) -> Vec<WorldEntry> {
    let mut worlds = list_world_dirs(&root.path);
    for world in &mut worlds {
        world.display_name = display_name(&world.path);
        world.edition = Some(if root.preview {
            MinecraftEdition::Preview
        } else {
            MinecraftEdition::Stable
        });
    }
    worlds
}

/// The name in `levelname.txt`, without `§` formatting.
fn display_name(world: &Path) -> Option<String> {
    let text = std::fs::read_to_string(world.join("levelname.txt")).ok()?;
    let mut name = String::with_capacity(text.len());
    let mut letters = text.chars();
    while let Some(letter) = letters.next() {
        if letter == '§' {
            letters.next();
        } else {
            name.push(letter);
        }
    }
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_worlds_have_the_name_and_edition_players_see() {
        let root = tempfile::tempdir().unwrap();
        for (folder, name) in [
            ("a=", Some(" §lMy §rWorld\n")),
            ("b=", Some("§a")),
            ("c=", None),
        ] {
            std::fs::create_dir(root.path().join(folder)).unwrap();
            if let Some(name) = name {
                std::fs::write(root.path().join(folder).join("levelname.txt"), name).unwrap();
            }
        }
        let worlds = installed_in(&WorldRoot {
            path: root.path().to_path_buf(),
            chosen: false,
            preview: true,
        });
        let names: Vec<_> = worlds
            .iter()
            .map(|world| (world.name.as_str(), world.display_name.as_deref()))
            .collect();
        assert_eq!(
            names,
            [("a=", Some("My World")), ("b=", None), ("c=", None)]
        );
        assert_eq!(worlds[0].edition, Some(MinecraftEdition::Preview));
    }

    #[cfg(unix)]
    #[test]
    fn swapping_a_project_root_before_deletion_keeps_the_external_world() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = project.path().join("worlds");
        let world = root.join("demo");
        std::fs::create_dir_all(&world).unwrap();
        std::fs::create_dir(outside.path().join("demo")).unwrap();
        let roots = configured_world_roots(project.path(), None).unwrap();
        std::fs::rename(&root, project.path().join("saved")).unwrap();
        std::os::unix::fs::symlink(outside.path(), &root).unwrap();
        assert!(delete_from_canonical_roots(&world, roots.into_iter()).is_err());
        assert!(outside.path().join("demo").is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn swapping_a_root_during_the_last_check_keeps_the_external_world() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap().join("worlds");
        let world = root.join("demo");
        let external = outside.path().join("demo/level.dat");
        std::fs::create_dir_all(&world).unwrap();
        std::fs::create_dir(outside.path().join("demo")).unwrap();
        std::fs::write(&external, "keep").unwrap();

        // The check asks for the root after it has resolved the world.
        let roots = std::iter::once_with(|| {
            std::fs::rename(&root, project.path().join("saved")).unwrap();
            std::os::unix::fs::symlink(outside.path(), &root).unwrap();
            root.clone()
        });
        let result = delete_from_canonical_roots(&world, roots);
        assert!(external.is_file(), "{result:?}");
        assert!(result.is_err());
        assert!(project.path().join("saved/demo").is_dir());
        assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn swapping_a_root_after_the_last_check_keeps_both_worlds() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = project.path().join("worlds");
        let world = root.join("demo");
        std::fs::create_dir_all(&world).unwrap();
        std::fs::create_dir(outside.path().join("demo")).unwrap();
        let work = crate::sync::work_directory(&root).unwrap();
        std::fs::rename(&root, project.path().join("saved")).unwrap();
        std::os::unix::fs::symlink(outside.path(), &root).unwrap();

        assert!(delete_through(&world, OsStr::new("demo"), work).is_err());
        assert!(outside.path().join("demo").is_dir());
        assert!(project.path().join("saved/demo").is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn a_world_that_cannot_be_deleted_stays_listed() {
        use std::os::unix::fs::PermissionsExt;
        let project = tempfile::tempdir().unwrap();
        let world = project.path().join("worlds/demo");
        let locked = world.join("db");
        std::fs::create_dir_all(&locked).unwrap();
        std::fs::write(locked.join("CURRENT"), "keep").unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o500)).unwrap();

        let result = delete_configured_world(project.path(), &world);
        let kept = locked.join("CURRENT").is_file();
        let entries = std::fs::read_dir(project.path().join("worlds"))
            .unwrap()
            .count();
        let _ = std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700));
        assert!(result.is_err() && kept, "{result:?}");
        assert_eq!(entries, 1);
    }

    #[cfg(unix)]
    #[test]
    fn deleting_a_world_link_keeps_the_sibling_it_points_to() {
        let project = tempfile::tempdir().unwrap();
        let original = project.path().join("worlds/Original");
        let link = project.path().join("worlds/Shortcut");
        std::fs::create_dir_all(&original).unwrap();
        std::fs::write(original.join("level.dat"), "keep").unwrap();
        std::os::unix::fs::symlink(&original, &link).unwrap();

        // Refusing the link or removing only the link both preserve the world.
        let result = delete_configured_world(project.path(), &link);
        assert!(original.join("level.dat").is_file(), "{result:?}");
        assert!(result.is_err() || !link.is_symlink());
    }

    #[test]
    fn configured_listing_does_not_escape_project_root_or_include_installed_worlds() {
        let root = std::env::temp_dir().join(format!("salp-world-list-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("worlds/declared")).unwrap();
        std::fs::create_dir_all(root.join("outside")).unwrap();
        std::fs::write(root.join("config.json"), r#"{"name":"fixture","packs":{"behaviorPack":"BP","resourcePack":"RP"},"worlds":["./worlds/*"]}"#).unwrap();

        let worlds = list_configured_worlds(&root, None).unwrap();
        assert_eq!(
            worlds
                .iter()
                .map(|world| world.name.as_str())
                .collect::<Vec<_>>(),
            vec!["declared"]
        );
        assert!(worlds[0]
            .path
            .starts_with(root.canonicalize().unwrap().join("worlds")));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn configured_listing_rejects_world_roots_that_escape_project() {
        let root = std::env::temp_dir().join(format!(
            "salp-world-list-invalid-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(root.join("worlds/declared")).unwrap();
        std::fs::write(
            root.join("config.json"),
            r#"{"name":"fixture","packs":{},"worlds":["../outside/*"]}"#,
        )
        .unwrap();

        assert!(matches!(
            list_configured_worlds(&root, None),
            Err(WorldError::PathConfinement { .. })
        ));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn deletes_only_a_confined_configured_world() {
        let root = std::env::temp_dir().join(format!(
            "salp-world-delete-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let world = root.join("worlds/to-delete");
        let outside = root.join("outside");
        std::fs::create_dir_all(world.join("db")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(
            root.join("config.json"),
            r#"{"name":"fixture","packs":{},"worlds":["./worlds/*"]}"#,
        )
        .unwrap();

        delete_configured_world(&root, &world).unwrap();
        assert!(!world.exists());
        assert!(delete_configured_world(&root, &outside).is_err());
        assert!(outside.exists());

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn deletes_only_a_confined_installed_world() {
        let root = std::env::temp_dir().join(format!(
            "salp-minecraft-world-delete-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let world = root.join("minecraftWorlds/to-delete");
        let outside = root.join("outside");
        std::fs::create_dir_all(world.join("db")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        delete_world_from_roots(&world, &[root.join("minecraftWorlds")]).unwrap();
        assert!(!world.exists());
        assert!(delete_world_from_roots(&outside, &[root.join("minecraftWorlds")]).is_err());
        assert!(outside.exists());

        let _ = std::fs::remove_dir_all(root);
    }
}

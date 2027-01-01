//! Server worlds: discovery, copies of project or installed worlds, and new
//! generated test worlds.

use std::path::Path;

use salp_protocol::{BdsWorld, BdsWorldKind, BdsWorldOrigin, BdsWorldSource};
use salp_world::SymbolicLinks;

use crate::instance::{copy_tree, remove_path, Instance};
use crate::settings::write_atomic;
use crate::{level, BdsError, Result};

/// Server world folder names double as `level-name`, so keep them to one
/// plain path segment.
pub(crate) fn validate_world_name(name: &str) -> Result<()> {
    let trimmed = name.trim();
    let valid = !trimmed.is_empty()
        && trimmed == name
        && name.chars().count() <= 64
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '_' | '-' | '.' | '(' | ')' | '\''));
    if valid {
        Ok(())
    } else {
        Err(BdsError::InvalidInput(format!(
            "`{name}` cannot be used as a server world name; use letters, numbers, spaces, `-` or `_`"
        )))
    }
}

pub(crate) fn list(instance: &Instance, active: Option<&str>) -> Vec<BdsWorld> {
    let mut worlds: Vec<BdsWorld> = std::fs::read_dir(instance.worlds_dir())
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_owned();
            if name.starts_with('.') {
                return None;
            }
            let display_name = std::fs::read_to_string(entry.path().join("levelname.txt"))
                .ok()
                .map(|text| text.trim().to_owned())
                .filter(|text| !text.is_empty() && *text != name);
            Some(BdsWorld {
                active: active == Some(name.as_str()),
                path: entry.path().to_string_lossy().into_owned(),
                display_name,
                name,
            })
        })
        .collect();
    // Names that only differ in case keep one order, whatever the folder's is.
    worlds.sort_by_cached_key(|world| (world.name.to_lowercase(), world.name.clone()));
    worlds
}

/// Whether two world names are the same folder. They may differ in case on
/// disks that don't tell it apart.
pub(crate) fn same(instance: &Instance, a: &str, b: &str) -> bool {
    let folder = |name: &str| std::fs::canonicalize(instance.worlds_dir().join(name));
    a == b || matches!((folder(a), folder(b)), (Ok(a), Ok(b)) if a == b)
}

/// Whether [`push`] can copy `source`, before a server stops for it.
pub(crate) fn check_push(
    instance: &Instance,
    source: &Path,
    name: &str,
    replace: bool,
) -> Result<()> {
    validate_world_name(name)?;
    if !source.join("level.dat").is_file() {
        return Err(BdsError::InvalidInput(format!(
            "{} is not a Bedrock world (no level.dat)",
            source.display()
        )));
    }
    if instance.worlds_dir().join(name).exists() && !replace {
        return Err(BdsError::WorldExists(name.to_owned()));
    }
    std::fs::create_dir_all(instance.worlds_dir())
        .map_err(BdsError::io("Could not create the server folders"))?;
    let physical = |path: &Path| {
        std::fs::canonicalize(path)
            .map_err(BdsError::io(format!("Could not read {}", path.display())))
    };
    // The copy would then be in what is copied, and never end.
    if physical(&instance.worlds_dir())?.starts_with(physical(source)?) {
        return Err(BdsError::InvalidInput(format!(
            "{} contains the server itself and cannot be copied to it",
            source.display()
        )));
    }
    Ok(())
}

/// Copy a world folder into the server. The copy is staged beside the
/// destination so an interrupted push never leaves a half-written world.
pub(crate) fn push(instance: &Instance, source: &Path, name: &str, replace: bool) -> Result<()> {
    check_push(instance, source, name, replace)?;
    let destination = instance.worlds_dir().join(name);
    let staging = instance
        .worlds_dir()
        .join(format!(".{name}.salp-staging-{}", std::process::id()));
    let _ = remove_path(&staging);
    let copied = copy_tree(source, &staging, SymbolicLinks::Refuse);
    if let Err(error) = copied {
        let _ = remove_path(&staging);
        return Err(error);
    }
    // Packs referenced by a pushed world are re-applied by the next deploy.
    let _ = std::fs::remove_file(staging.join(MANAGED_PACKS_FILE));
    remove_path(&destination)?;
    std::fs::rename(&staging, &destination).map_err(BdsError::io("Could not install the world"))
}

pub(crate) fn create(instance: &Instance, name: &str, kind: BdsWorldKind) -> Result<()> {
    validate_world_name(name)?;
    let destination = instance.worlds_dir().join(name);
    if destination.exists() {
        return Err(BdsError::WorldExists(name.to_owned()));
    }
    std::fs::create_dir_all(&destination).map_err(BdsError::io("Could not create the world"))?;
    let seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos() as i64);
    write_atomic(
        &destination.join("level.dat"),
        &level::create(name, kind, seed)?,
    )?;
    write_atomic(&destination.join("levelname.txt"), name.as_bytes())
}

pub(crate) fn delete(instance: &Instance, name: &str) -> Result<()> {
    validate_world_name(name)?;
    let path = instance.worlds_dir().join(name);
    if !path.is_dir() {
        return Err(BdsError::WorldMissing(name.to_owned()));
    }
    remove_path(&path)
}

/// Turn on the project's experiment toggles in a server world.
pub(crate) fn apply_experiments(world: &Path, experiments: &[String]) -> Result<bool> {
    match experiment_update(world, experiments)? {
        Some(updated) => write_atomic(&world.join("level.dat"), &updated).map(|()| true),
        None => Ok(false),
    }
}

pub(crate) fn experiments_need_update(world: &Path, experiments: &[String]) -> Result<bool> {
    Ok(experiment_update(world, experiments)?.is_some())
}

fn experiment_update(world: &Path, experiments: &[String]) -> Result<Option<Vec<u8>>> {
    let path = world.join("level.dat");
    let Ok(bytes) = std::fs::read(&path) else {
        return Ok(None);
    };
    level::enable_experiments(&bytes, experiments)
}

/// Project fixtures and installed Minecraft worlds that can be pushed.
pub(crate) fn list_world_sources(project: &Path) -> Vec<BdsWorldSource> {
    let listing = salp_world::list_worlds(project).unwrap_or_default();
    let project_worlds = listing
        .project_worlds
        .into_iter()
        .map(|world| (world, BdsWorldOrigin::Project));
    let installed = listing
        .minecraft_worlds
        .into_iter()
        .map(|world| (world, BdsWorldOrigin::Minecraft));
    project_worlds
        .chain(installed)
        .filter(|(world, _)| world.path.join("level.dat").is_file())
        .map(|(world, origin)| BdsWorldSource {
            name: world.name,
            path: world.path.to_string_lossy().into_owned(),
            origin,
        })
        .collect()
}

/// Pack ids Salp wrote into a world's `world_*_packs.json`.
pub(crate) const MANAGED_PACKS_FILE: &str = ".salp-managed-packs.json";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_world_names() {
        for name in ["Test World", "addon_test-2", "v1.2 (flat)"] {
            assert!(validate_world_name(name).is_ok(), "{name}");
        }
        for name in ["", " padded", "a/b", "..", ".hidden", "a\\b", "x:y"] {
            assert!(validate_world_name(name).is_err(), "{name}");
        }
    }

    #[test]
    fn creates_lists_and_pushes_worlds() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path().join("instance"));
        create(&instance, "Flat", BdsWorldKind::Flat).unwrap();
        assert!(matches!(
            create(&instance, "Flat", BdsWorldKind::Void),
            Err(BdsError::WorldExists(_))
        ));

        let source = dir.path().join("source");
        std::fs::create_dir_all(source.join("db")).unwrap();
        std::fs::write(source.join("level.dat"), b"level").unwrap();
        std::fs::write(source.join("levelname.txt"), "My Test").unwrap();
        push(&instance, &source, "Pushed", false).unwrap();
        assert!(push(&instance, &source, "Pushed", false).is_err());
        std::fs::write(source.join("db/CURRENT"), b"x").unwrap();
        push(&instance, &source, "Pushed", true).unwrap();
        assert!(instance.worlds_dir().join("Pushed/db/CURRENT").is_file());

        let worlds = list(&instance, Some("Pushed"));
        assert_eq!(
            worlds.iter().map(|w| w.name.as_str()).collect::<Vec<_>>(),
            ["Flat", "Pushed"]
        );
        assert!(worlds[1].active);
        assert_eq!(worlds[1].display_name.as_deref(), Some("My Test"));
    }

    #[test]
    fn refuses_a_world_that_contains_the_server() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("level.dat"), b"level").unwrap();
        let instance = Instance::new(dir.path().join("a/instance"));
        let error = push(&instance, dir.path(), "World", false).unwrap_err();
        assert!(error.to_string().contains("contains the server"), "{error}");
        assert_eq!(std::fs::read_dir(instance.worlds_dir()).unwrap().count(), 0);
    }

    #[test]
    fn refuses_non_worlds() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path().join("instance"));
        assert!(push(&instance, dir.path(), "Nope", false).is_err());
    }
}

//! Path confinement for host commands that accept a world directory path
//! from the IDE (e.g. icon loading). Only paths that resolve to an immediate
//! child of a project world root or a detected Minecraft world root are
//! allowed, which keeps the desktop shell from being used to read arbitrary
//! files elsewhere on disk.

use std::path::{Path, PathBuf};

use crate::discover::{detect_com_mojang_paths, read_project_config};
use crate::error::{Result, WorldError};

/// All directories a world folder is allowed to live directly under: the
/// project's configured world root(s) plus any detected Minecraft
/// `minecraftWorlds` directories.
pub(crate) fn allowed_world_roots(project_root: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(config) = read_project_config(project_root) {
        if let Ok(project_roots) =
            crate::list::configured_world_roots(project_root, config.as_ref())
        {
            roots.extend(project_roots);
        }
    }
    roots.extend(
        detect_com_mojang_paths()
            .into_iter()
            .filter_map(|root| root.canonicalize().ok()),
    );
    roots
}

/// Resolve a direct child of one of the supplied roots. This accepts
/// noncanonical inputs and resolves each root at the time of this call.
/// For project paths use [`confine_world_path_in_project`] to retain the
/// boundary established during discovery.
pub fn confine_world_path(candidate: &Path, roots: &[PathBuf]) -> Result<PathBuf> {
    confine_to_canonical_roots(
        candidate,
        roots.iter().filter_map(|root| root.canonicalize().ok()),
    )
}

// Never resolve an already checked root again. A link substituted after
// discovery must not grant access to a different directory.
pub(crate) fn confine_to_canonical_roots(
    candidate: &Path,
    mut roots: impl Iterator<Item = PathBuf>,
) -> Result<PathBuf> {
    if let Ok(canonical) = candidate.canonicalize() {
        if canonical.is_dir() && roots.any(|root| canonical.parent() == Some(root.as_path())) {
            return Ok(canonical);
        }
    }
    Err(WorldError::PathConfinement {
        path: candidate.to_owned(),
    })
}

/// Check a project path against the canonical roots found during discovery.
pub fn confine_world_path_in_project(project_root: &Path, candidate: &Path) -> Result<PathBuf> {
    let candidate = if candidate.is_absolute() {
        candidate.to_owned()
    } else {
        project_root.join(candidate)
    };
    confine_to_canonical_roots(&candidate, allowed_world_roots(project_root).into_iter())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "salp-world-confine-{test}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn default_project_worlds_are_available_for_icons() {
        let project = tempfile::tempdir().unwrap();
        let world = project.path().join("worlds/demo");
        std::fs::create_dir_all(&world).unwrap();
        for config in [None, Some(r#"{"name":"fixture","packs":{}}"#)] {
            if let Some(text) = config {
                std::fs::write(project.path().join("config.json"), text).unwrap();
            }
            let listed = crate::list_configured_worlds(project.path(), None).unwrap();
            assert_eq!(listed.len(), 1);
            let path = confine_world_path_in_project(project.path(), &listed[0].path).unwrap();
            assert_eq!(path, world.canonicalize().unwrap());
        }
    }

    #[cfg(unix)]
    #[test]
    fn default_world_root_cannot_link_outside_the_project() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let world = outside.path().join("demo");
        std::fs::create_dir(&world).unwrap();
        std::os::unix::fs::symlink(outside.path(), project.path().join("worlds")).unwrap();
        assert!(confine_world_path_in_project(project.path(), &world).is_err());
        assert!(crate::delete_configured_world(project.path(), &world).is_err());
        assert!(world.exists());
    }

    #[cfg(unix)]
    #[test]
    fn swapping_a_validated_root_does_not_authorize_an_external_world() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = project.path().join("worlds");
        let world = root.join("demo");
        std::fs::create_dir_all(&world).unwrap();
        std::fs::create_dir(outside.path().join("demo")).unwrap();
        let roots = allowed_world_roots(project.path());
        assert!(confine_to_canonical_roots(&world, roots.clone().into_iter()).is_ok());
        std::fs::rename(&root, project.path().join("saved")).unwrap();
        std::os::unix::fs::symlink(outside.path(), &root).unwrap();
        assert!(confine_to_canonical_roots(&world, roots.into_iter()).is_err());
        assert!(confine_world_path_in_project(project.path(), &world).is_err());
    }

    #[test]
    fn allows_direct_child_of_root() {
        let base = temp_dir("allow");
        let root = base.join("minecraftWorlds");
        let world = root.join("my-world");
        std::fs::create_dir_all(&world).unwrap();
        let resolved = confine_world_path(&world, &[root]).unwrap();
        assert_eq!(resolved, world.canonicalize().unwrap());
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn rejects_nested_paths_beyond_direct_child() {
        let base = temp_dir("nested");
        let root = base.join("minecraftWorlds");
        let world = root.join("my-world");
        let nested = world.join("db");
        std::fs::create_dir_all(&nested).unwrap();
        assert!(confine_world_path(&nested, &[root]).is_err());
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn rejects_paths_outside_any_root() {
        let base = temp_dir("outside");
        let root = base.join("minecraftWorlds");
        let other = base.join("elsewhere");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        assert!(confine_world_path(&other, &[root]).is_err());
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn rejects_nonexistent_path() {
        let base = temp_dir("missing");
        let root = base.join("minecraftWorlds");
        std::fs::create_dir_all(&root).unwrap();
        assert!(confine_world_path(&root.join("ghost"), &[root]).is_err());
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn resolves_relative_project_world_paths_against_the_project_root() {
        let base = temp_dir("relative-project");
        let project = base.join("project");
        let root = project.join("worlds");
        let world = root.join("demo");
        std::fs::create_dir_all(&world).unwrap();
        std::fs::write(
            project.join("config.json"),
            r#"{"name":"fixture","packs":{},"worlds":["./worlds/*"]}"#,
        )
        .unwrap();

        let resolved = confine_world_path_in_project(&project, Path::new("worlds/demo")).unwrap();
        assert_eq!(resolved, world.canonicalize().unwrap());

        std::fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escape() {
        use std::os::unix::fs::symlink;

        let base = temp_dir("symlink");
        let root = base.join("minecraftWorlds");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let link = root.join("escape");
        symlink(&outside, &link).unwrap();
        // The symlink resolves to a directory whose parent (after
        // canonicalization) is `base`, not `root`, so it must be rejected.
        assert!(confine_world_path(&link, &[root]).is_err());
        std::fs::remove_dir_all(base).unwrap();
    }
}

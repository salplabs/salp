//! Detection of project world roots (from `config.json`) and installed
//! Minecraft `com.mojang/minecraftWorlds` directories.

use salp_syntax::Order as _;
use std::path::{Component, Path, PathBuf};

use salp_project_config::ProjectConfig;

use crate::error::{Result, WorldError};

/// Project world root directories derived from `config.worlds` globs.
///
/// Only the `<dir>/*` shape used by scaffolded projects is supported; the
/// glob's directory portion becomes a root relative to `project_root`.
pub fn project_world_roots(config: &ProjectConfig, project_root: &Path) -> Result<Vec<PathBuf>> {
    let worlds = config
        .worlds
        .as_ref()
        .filter(|worlds| !worlds.is_empty())
        .ok_or(WorldError::ProjectWorldsMissing)?;
    let roots = worlds
        .iter()
        .map(|glob| {
            let path = glob.trim().strip_suffix("/*").unwrap_or(glob.trim());
            let relative = Path::new(path);
            if path.is_empty()
                || relative.components().any(|component| {
                    matches!(
                        component,
                        Component::Prefix(_) | Component::RootDir | Component::ParentDir
                    )
                })
            {
                return Err(WorldError::PathConfinement {
                    path: project_root.join(relative),
                });
            }
            Ok(project_root.join(path))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(roots)
}

/// A detected `minecraftWorlds` folder and what is known about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WorldRoot {
    pub(crate) path: PathBuf,
    /// Set by `SALP_COM_MOJANG_PATH`, which names the folder to use.
    pub(crate) chosen: bool,
    pub(crate) preview: bool,
}

pub(crate) fn detect_world_roots() -> Vec<WorldRoot> {
    let mut out = Vec::new();
    if let Some(root) = std::env::var_os("SALP_COM_MOJANG_PATH").map(PathBuf::from) {
        let worlds = if root
            .file_name()
            .is_some_and(|name| name == "minecraftWorlds")
        {
            root
        } else {
            root.join("minecraftWorlds")
        };
        if worlds.is_dir() {
            out.push(WorldRoot {
                path: worlds,
                chosen: true,
                preview: false,
            });
        }
    }
    let home = dirs_home();
    let mut found = |path: PathBuf, preview: bool| {
        if path.is_dir() && !out.iter().any(|root: &WorldRoot| root.path == path) {
            out.push(WorldRoot {
                path,
                chosen: false,
                preview,
            });
        }
    };

    #[cfg(target_os = "macos")]
    if let Some(home) = &home {
        for rel in [
            "Library/Application Support/mcpelauncher/games/com.mojang/minecraftWorlds",
            "Library/Application Support/Minecraft/games/com.mojang/minecraftWorlds",
        ] {
            found(home.join(rel), false);
        }
    }

    #[cfg(target_os = "windows")]
    {
        let var = |name: &str| std::env::var_os(name).map(PathBuf::from);
        let (app_data, local) = (var("APPDATA"), var("LOCALAPPDATA"));
        for (edition, path) in
            crate::installs::windows_world_roots(app_data.as_deref(), local.as_deref())
        {
            found(path, edition == salp_protocol::MinecraftEdition::Preview);
        }
    }

    #[cfg(target_os = "linux")]
    if let Some(home) = &home {
        for rel in [
            ".var/app/io.mrarm.mcpelauncher/data/mcpelauncher/games/com.mojang/minecraftWorlds",
            ".local/share/mcpelauncher/games/com.mojang/minecraftWorlds",
        ] {
            found(home.join(rel), false);
        }
    }

    let _ = (&home, &mut found);
    out
}

/// Detect installed Minecraft `com.mojang/minecraftWorlds` directories across
/// supported platforms and launchers, plus `SALP_COM_MOJANG_PATH` overrides.
pub fn detect_com_mojang_paths() -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = detect_world_roots()
        .into_iter()
        .map(|root| root.path)
        .collect();
    paths.order();
    paths.dedup();
    paths
}

/// The one root to sync with: `SALP_COM_MOJANG_PATH` when set, else the only root,
/// else the only release root (Preview and old installs come second).
pub(crate) fn pick_minecraft_root(roots: &[WorldRoot]) -> Result<PathBuf> {
    if let Some(chosen) = roots.iter().find(|root| root.chosen) {
        return Ok(chosen.path.clone());
    }
    let release: Vec<&WorldRoot> = roots.iter().filter(|root| !root.preview).collect();
    match (roots, release.as_slice()) {
        ([], _) => Err(WorldError::MinecraftNotFound),
        ([only], _) => Ok(only.path.clone()),
        (_, [only]) => Ok(only.path.clone()),
        _ => Err(WorldError::MinecraftAmbiguous),
    }
}

/// Resolve exactly one installed Minecraft `minecraftWorlds` root, erroring
/// when none is found or several are equally likely.
pub fn select_minecraft_root() -> Result<PathBuf> {
    pick_minecraft_root(&detect_world_roots())
}

fn dirs_home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// Read and parse `config.json` at `project_root`, if present.
pub fn read_project_config(project_root: &Path) -> Result<Option<ProjectConfig>> {
    let config_path = project_root.join("config.json");
    let metadata = match std::fs::metadata(&config_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(WorldError::from_io(&config_path, error)),
    };
    if !metadata.is_file() {
        return Err(WorldError::from_io(
            &config_path,
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "project config path is not a file",
            ),
        ));
    }
    let source = match std::fs::read_to_string(&config_path) {
        Ok(source) => source,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(WorldError::from_io(&config_path, error)),
    };
    let config = salp_project_config::parse_project_config(&source).map_err(|error| {
        WorldError::ConfigInvalid {
            message: error.to_string(),
        }
    })?;
    Ok(Some(config))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_config_directory_is_not_treated_as_absent_configuration() {
        let temp = tempfile::tempdir().unwrap();
        assert!(super::read_project_config(temp.path()).unwrap().is_none());
        let path = temp.path().join("config.json");
        std::fs::create_dir(&path).unwrap();
        let error = super::read_project_config(temp.path()).unwrap_err();
        let error: salp_protocol::HostError = error.into();
        assert_eq!(error.code, salp_protocol::ErrorCode::InvalidInput);
        assert_eq!(error.paths, [path.display().to_string()]);
        assert!(path.is_dir());
    }
    use super::*;

    fn config(worlds: Vec<&str>) -> ProjectConfig {
        serde_json::from_value(serde_json::json!({
            "name": "demo",
            "packs": {},
            "worlds": worlds,
            "salp": {}
        }))
        .expect("valid project config")
    }

    fn root(path: &str, chosen: bool, preview: bool) -> WorldRoot {
        WorldRoot {
            path: PathBuf::from(path),
            chosen,
            preview,
        }
    }

    #[test]
    fn picks_the_chosen_root_then_the_only_release_root() {
        let release = root("/r", false, false);
        let preview = root("/p", false, true);
        assert_eq!(
            pick_minecraft_root(&[release.clone(), preview.clone()]).unwrap(),
            PathBuf::from("/r")
        );
        assert_eq!(
            pick_minecraft_root(std::slice::from_ref(&preview)).unwrap(),
            PathBuf::from("/p")
        );
        assert_eq!(
            pick_minecraft_root(&[release.clone(), root("/c", true, false)]).unwrap(),
            PathBuf::from("/c")
        );
        assert!(matches!(
            pick_minecraft_root(&[release, root("/r2", false, false), preview]),
            Err(WorldError::MinecraftAmbiguous)
        ));
        assert!(matches!(
            pick_minecraft_root(&[]),
            Err(WorldError::MinecraftNotFound)
        ));
    }

    #[test]
    fn accepts_relative_world_roots() {
        let project = Path::new("/tmp/project");
        let roots = project_world_roots(&config(vec!["./worlds/*", "maps"]), project).unwrap();
        assert_eq!(roots, vec![project.join("./worlds"), project.join("maps")]);
    }

    #[test]
    fn rejects_world_roots_that_escape_the_project() {
        let project = Path::new("/tmp/project");
        for value in ["../outside/*", "/outside/*", "worlds/../outside/*"] {
            assert!(matches!(
                project_world_roots(&config(vec![value]), project),
                Err(WorldError::PathConfinement { .. })
            ));
        }
    }
}

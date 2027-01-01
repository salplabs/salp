//! Push/pull world synchronization: planning (dry-run) and execution with a
//! staged, rollback-safe directory replace.

use std::path::{Path, PathBuf};

use salp_project_config::ProjectConfig;

use crate::copy_directory::{copy_world, CopyError};
use crate::discover::{project_world_roots, read_project_config, select_minecraft_root};
use crate::error::{Result, WorldError};

pub use salp_protocol::SyncDirection;

/// Reserved for in-flight copies and recovery directories, never playable worlds.
const SYNC_PREFIX: &str = ".salp-sync-";
const SYNC_ID_LEN: usize = 12;

pub(crate) fn is_sync_directory(name: &str) -> bool {
    let Some((id, rest)) = name
        .strip_prefix(SYNC_PREFIX)
        .and_then(|suffix| suffix.split_at_checked(SYNC_ID_LEN))
    else {
        return false;
    };
    id.bytes().all(|byte| byte.is_ascii_alphanumeric())
        && (rest.is_empty()
            || rest
                .strip_prefix("-previous-")
                .is_some_and(|name| !name.is_empty()))
}

/// A new, hidden directory next to the worlds in `root`, removed on drop.
pub(crate) fn work_directory(root: &Path) -> Result<tempfile::TempDir> {
    tempfile::Builder::new()
        .prefix(SYNC_PREFIX)
        .rand_bytes(SYNC_ID_LEN)
        .tempdir_in(root)
        .map_err(|error| WorldError::from_io(root, error))
}

/// A planned (but not yet executed) world synchronization. Produced by
/// [`plan_sync`]. After confirmation, pass these paths directly to
/// [`replace_world_directory`] so the destination cannot be reselected.
pub use salp_protocol::SyncPlan;

/// Resolve the source/destination roots and world name for `direction`
/// without touching either filesystem tree. With no supplied configuration,
/// read the project's default `config.json`.
pub fn plan_sync(
    project_root: &Path,
    config: Option<&ProjectConfig>,
    direction: SyncDirection,
    world_name: Option<&str>,
    backup: bool,
) -> Result<SyncPlan> {
    plan_selected_sync(project_root, config, direction, world_name, backup, None)
}

/// Plan a pull from a specific installed world, even where multiple editions
/// have a world with the same folder name.
pub fn plan_selected_sync(
    project_root: &Path,
    config: Option<&ProjectConfig>,
    direction: SyncDirection,
    world_name: Option<&str>,
    backup: bool,
    installed_path: Option<&Path>,
) -> Result<SyncPlan> {
    let default;
    let config = match config {
        Some(config) => config,
        None => {
            default = read_project_config(project_root)?.ok_or(WorldError::ProjectWorldsMissing)?;
            &default
        }
    };
    let project_roots = project_world_roots(config, project_root)?;
    let project_world_root = project_roots
        .first()
        .cloned()
        .ok_or(WorldError::ProjectWorldsMissing)?;
    let minecraft_root = match (direction, installed_path) {
        (SyncDirection::Pull, Some(path)) => {
            let roots = crate::detect_com_mojang_paths();
            let root = roots
                .iter()
                .find(|root| {
                    path.parent() == Some(root.as_path())
                        && path.file_name().and_then(|name| name.to_str()) == world_name
                })
                .ok_or_else(|| WorldError::PathConfinement {
                    path: path.to_owned(),
                })?;
            crate::confine_world_path(path, &roots)?;
            root.clone()
        }
        _ => select_minecraft_root()?,
    };

    let (worlds, to_root, location) = match direction {
        SyncDirection::Push => (
            crate::list::project_worlds(
                project_root,
                Some(config),
                crate::list::Scan::Sync(world_name),
            )?,
            minecraft_root,
            "project",
        ),
        SyncDirection::Pull => (
            crate::list::world_dirs(&minecraft_root, world_name)?.collect::<Result<Vec<_>>>()?,
            project_world_root,
            "installed Minecraft",
        ),
    };
    let world = select_world(worlds, world_name, location)?;
    let name = world.name;
    let source = world.path;
    let destination = to_root.join(&name);
    let destination_exists = match direction {
        SyncDirection::Push => destination.symlink_metadata().is_ok(),
        SyncDirection::Pull => pull_destination_exists(project_root, &destination)?,
    };

    Ok(SyncPlan {
        direction,
        world_name: name,
        source,
        destination,
        destination_exists,
        backup,
    })
}

// Validate the resolved path but keep the configured spelling in the plan.
// A local link can point at a directory whose name cannot be encoded in JSON.
fn pull_destination_exists(project: &Path, destination: &Path) -> Result<bool> {
    let reject = || WorldError::PathConfinement {
        path: destination.to_owned(),
    };
    let relative = destination.strip_prefix(project).map_err(|_| reject())?;
    let boundary = project
        .canonicalize()
        .map_err(|error| WorldError::from_io(project, error))?;
    let mut path = project.to_owned();
    for component in relative {
        path.push(component);
        // Only a genuinely missing component permits a new directory. The
        // configured path cannot contain "..", and the name is a single entry.
        match path.symlink_metadata() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(WorldError::from_io(path, error)),
            Ok(meta) if path == destination && meta.is_symlink() => return Err(reject()),
            Ok(_) => {}
        }
        let resolved = path
            .canonicalize()
            .map_err(|error| WorldError::from_io(&path, error))?;
        if !resolved.starts_with(&boundary) {
            return Err(reject());
        }
    }
    Ok(true)
}

/// Execute the plan the user approved, unless the project's settings or
/// Minecraft's folder changed since, so that it would copy between other
/// folders. A world that appeared at the destination since isn't replaced.
pub fn execute_sync(project_root: &Path, approved: &SyncPlan) -> Result<SyncPlan> {
    let plan = plan_selected_sync(
        project_root,
        None,
        approved.direction,
        Some(&approved.world_name),
        approved.backup,
        Some(&approved.source),
    )?;
    if plan.source != approved.source || plan.destination != approved.destination {
        return Err(WorldError::PlanChanged {
            world: plan.world_name,
            destination: plan.destination,
        });
    }
    copy_planned_world(project_root, &plan, approved.destination_exists)?;
    Ok(plan)
}

/// Copy the exact paths selected and approved by the caller.
pub fn copy_planned_world(project_root: &Path, plan: &SyncPlan, overwrite: bool) -> Result<()> {
    replace_world_directory(&plan.source, &plan.destination, overwrite, plan.backup)?;
    crate::membership::remember(project_root, plan);
    Ok(())
}

fn select_world(
    worlds: Vec<crate::WorldEntry>,
    requested: Option<&str>,
    location: &'static str,
) -> Result<crate::WorldEntry> {
    // Match a directory entry, never interpret user input as a path.
    let mut matches = worlds
        .into_iter()
        .filter(|world| requested.is_none_or(|name| name == world.name));
    let missing = || WorldError::NotFound {
        name: requested.unwrap_or("<name required>").to_owned(),
        location,
    };
    let world = matches.next().ok_or_else(missing)?;
    if matches.next().is_some() {
        return Err(match requested {
            Some(name) => WorldError::ConfigInvalid {
                message: format!("more than one {location} world is named `{name}`"),
            },
            None => missing(),
        });
    }
    // Lossy display names still count toward ambiguity, but cannot be
    // used to construct the destination of a copy.
    if world.path.file_name().and_then(|name| name.to_str()) != Some(&world.name) {
        return Err(missing());
    }
    Ok(world)
}

/// Replace `destination` with a copy of `source`, staging the copy beside the
/// destination first so a failed copy never touches the existing world.
///
/// When `destination` exists, `force` must be `true` or this returns
/// [`WorldError::OverwriteConfirmationRequired`] — callers that want an
/// interactive confirmation must implement it themselves before calling with
/// `force: true`.
pub(crate) fn replace_world_directory(
    source: &Path,
    destination: &Path,
    force: bool,
    backup: bool,
) -> Result<()> {
    if !force && destination.symlink_metadata().is_ok() {
        return Err(WorldError::OverwriteConfirmationRequired {
            path: destination.to_owned(),
        });
    }
    let Some(name) = destination.file_name() else {
        return Err(WorldError::PathConfinement {
            path: destination.to_owned(),
        });
    };
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent).map_err(|error| WorldError::from_io(parent, error))?;
    // Resolve the parent before moving anything. A path through the old
    // world itself would stop working as soon as we moved it aside.
    let parent = parent
        .canonicalize()
        .map_err(|error| WorldError::from_io(parent, error))?;
    let destination = parent.join(name);
    let replace = force && destination.symlink_metadata().is_ok();
    if replace && (!destination.is_dir() || destination.is_symlink()) {
        return Err(WorldError::PathConfinement { path: destination });
    }
    let lock = |world: &Path| {
        let db = world.join("db");
        if db
            .try_exists()
            .map_err(|error| WorldError::from_io(&db, error))?
        {
            crate::world_db::WorldLock::acquire(&db).map(Some)
        } else {
            Ok(None)
        }
    };
    let _source_lock = lock(source)?;
    let _destination_lock = lock(&destination)?;
    let work = work_directory(&parent)?;
    let staging = work.path().join("new");
    copy_world(source, &staging).map_err(|error| match error {
        CopyError::Io { path, source } => WorldError::from_io(path, source),
        CopyError::Link(path) => WorldError::Io {
            path,
            message: "worlds are copied without symbolic links".into(),
        },
    })?;

    // Keep recovery data outside the temporary directory. Even a failed
    // restore must never put the only copy under automatic cleanup.
    let previous = if replace {
        let work_name = work.path().file_name().unwrap().to_string_lossy();
        let name = name.to_string_lossy();
        let previous = parent.join(if backup {
            let timestamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            format!("{name}.salp-backup-{timestamp}")
        } else {
            format!("{work_name}-previous-{name}")
        });
        // MoveFileW cannot rename a directory while we have db/LOCK open.
        // On other systems keep both locks through installation and cleanup.
        #[cfg(windows)]
        drop(_destination_lock);
        rename_exclusive(&destination, &previous).map_err(|error| WorldError::Io {
            path: destination.clone(),
            message: format!("failed to stage existing world: {error}"),
        })?;
        Some(previous)
    } else {
        None
    };
    install_staged(&staging, destination, previous, backup)
}

fn install_staged(
    staging: &Path,
    destination: PathBuf,
    previous: Option<PathBuf>,
    backup: bool,
) -> Result<()> {
    if let Err(error) = rename_exclusive(staging, &destination) {
        if let Some(previous) = &previous {
            if let Err(restore) = rename_exclusive(previous, &destination) {
                return Err(WorldError::Io {
                    path: destination,
                    message: format!(
                        "install failed ({error}), restore failed ({restore}). The original world remains at {}",
                        previous.display()
                    ),
                });
            }
        } else if error.kind() == std::io::ErrorKind::AlreadyExists
            || destination.symlink_metadata().is_ok()
        {
            return Err(WorldError::OverwriteConfirmationRequired { path: destination });
        }
        return Err(WorldError::Io {
            path: destination,
            message: format!("failed to install staged world: {error}"),
        });
    }

    if let Some(previous) = previous.filter(|_| !backup) {
        // Deletion may already have removed part of the old tree. The
        // installed world is now the only guaranteed complete copy.
        std::fs::remove_dir_all(&previous).map_err(|error| WorldError::Io {
            path: previous,
            message: format!("world installed, but cleanup of the previous world failed: {error}"),
        })?;
    }
    Ok(())
}

// The existence check and rename must be one operation, even for an empty
// destination directory. std::fs::rename_noreplace is still unstable.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    use nix::libc;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: both paths are NUL-terminated and live through the call.
    let result = unsafe {
        #[cfg(target_os = "macos")]
        {
            libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL)
        }
        #[cfg(target_os = "linux")]
        {
            libc::renameat2(
                libc::AT_FDCWD,
                from.as_ptr(),
                libc::AT_FDCWD,
                to.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        }
    };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileW(from: *const u16, to: *const u16) -> i32;
    }

    let wide = |path: &Path| -> std::io::Result<Vec<u16>> {
        let mut units: Vec<_> = path.as_os_str().encode_wide().collect();
        if units.contains(&0) {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        units.push(0);
        Ok(units)
    };
    let from = wide(from)?;
    let to = wide(to)?;
    // SAFETY: both UTF-16 paths are terminated and live through the call.
    if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn rename_exclusive(_from: &Path, _to: &Path) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_world_root(test: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "salp-world-sync-{test}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn seeded_pair(root: &Path) -> (PathBuf, PathBuf) {
        let source = root.join("source");
        let destination = root.join("destination");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("level.txt"), "new").unwrap();
        std::fs::create_dir_all(&destination).unwrap();
        std::fs::write(destination.join("level.txt"), "old").unwrap();
        (source, destination)
    }

    // Run with an isolated Minecraft installation without mutating the test process's environment.
    fn with_minecraft(check: impl FnOnce(&Path)) {
        let project = tempfile::tempdir().unwrap();
        if std::env::var_os("SALP_TEST_ISOLATED_MINECRAFT").is_some() {
            return check(project.path());
        }
        let installed = project.path().join("minecraftWorlds");
        fs::create_dir_all(&installed).unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg(std::thread::current().name().unwrap())
            .env("SALP_DATA_HOME", project.path().join("state"))
            .env("SALP_TEST_ISOLATED_MINECRAFT", &installed)
            .env("SALP_COM_MOJANG_PATH", installed)
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn sync_accepts_only_a_single_world_folder_name() {
        with_minecraft(|root| {
            fs::write(
                root.join("config.json"),
                r#"{"name":"test","packs":{},"worlds":["worlds/*"]}"#,
            )
            .unwrap();
            fs::create_dir_all(root.join("worlds/demo/db")).unwrap();
            let push = |name| plan_sync(root, None, SyncDirection::Push, Some(name), false);
            assert!(push("demo").is_ok());
            let accepted: Vec<_> = ["", ".", "..", "demo/db", "../worlds/demo"]
                .into_iter()
                .filter(|name| push(name).is_ok())
                .collect();
            assert!(accepted.is_empty(), "planned non-world names: {accepted:?}");
        });
    }

    #[test]
    fn only_successful_copies_belong_to_their_project_after_renaming() {
        with_project_worlds(|root| {
            let installed = select_minecraft_root().unwrap();
            let other = tempfile::tempdir().unwrap();
            let belongs = |project: &Path, name: &str| {
                let mut worlds = crate::list::list_world_dirs(&installed);
                crate::mark_project_worlds(project, &mut worlds, &[]);
                worlds
                    .iter()
                    .any(|world| world.name == name && world.belongs_to_project == Some(true))
            };
            for (name, direction) in [
                ("pushed", SyncDirection::Push),
                ("pulled", SyncDirection::Pull),
            ] {
                let source = if direction == SyncDirection::Push {
                    root.join("one")
                } else {
                    installed.clone()
                };
                fs::create_dir(source.join(name)).unwrap();
                let plan = plan_sync(root, None, direction, Some(name), false).unwrap();
                assert!(!belongs(root, name));
                execute_sync(root, &plan).unwrap();
                fs::write(installed.join(name).join("levelname.txt"), "Renamed").unwrap();
                assert!(belongs(root, name));
                assert!(!belongs(other.path(), name));
                fs::rename(installed.join(name), installed.join(format!("{name}-old"))).unwrap();
                fs::create_dir(installed.join(name)).unwrap();
                assert!(!belongs(root, name));
            }
            assert!(plan_selected_sync(
                root,
                None,
                SyncDirection::Pull,
                Some("pulled"),
                false,
                Some(&root.join("one/pulled"))
            )
            .is_err());
        });
    }

    #[test]
    fn a_sync_runs_only_what_was_approved() {
        with_project_worlds(|root| {
            let installed = select_minecraft_root().unwrap();
            let world = tempfile::tempdir_in(&installed).unwrap();
            fs::write(world.path().join("level.txt"), "installed").unwrap();
            let name = world.path().file_name().unwrap().to_str().unwrap();
            let other = root.join("two").join(name);
            fs::create_dir(&other).unwrap();
            fs::write(other.join("level.txt"), "other").unwrap();
            let plan = || plan_sync(root, None, SyncDirection::Pull, Some(name), false).unwrap();

            // The first folder decides the destination, and that one is new.
            let approved = plan();
            assert!(!approved.destination_exists);
            fs::write(
                root.join("config.json"),
                r#"{"name":"test","packs":{},"worlds":["two/*"]}"#,
            )
            .unwrap();
            let result = execute_sync(root, &approved);
            assert!(
                matches!(result, Err(WorldError::PlanChanged { .. })),
                "{result:?}"
            );
            assert_eq!(fs::read(other.join("level.txt")).unwrap(), b"other");

            // It approved a new world, so one that appeared since stays.
            let mut approved = plan();
            approved.destination_exists = false;
            let result = execute_sync(root, &approved);
            assert!(result.is_err(), "{result:?}");
            assert_eq!(fs::read(other.join("level.txt")).unwrap(), b"other");

            execute_sync(root, &plan()).unwrap();
            assert_eq!(fs::read(other.join("level.txt")).unwrap(), b"installed");
        });
    }

    fn with_project_worlds(check: impl FnOnce(&Path)) {
        with_minecraft(|root| {
            fs::write(
                root.join("config.json"),
                r#"{"name":"test","packs":{},"worlds":["one/*","two/*"]}"#,
            )
            .unwrap();
            fs::create_dir_all(root.join("one")).unwrap();
            fs::create_dir_all(root.join("two/demo")).unwrap();
            check(root);
        });
    }

    #[test]
    fn sync_leaves_the_database_lock_with_its_owner() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        let target = root.path().join("target");
        for world in [&source, &target] {
            fs::create_dir_all(world.join("db")).unwrap();
            fs::write(world.join("db/LOCK"), b"private").unwrap();
        }
        fs::write(source.join("LOCK"), b"unrelated").unwrap();
        fs::write(source.join("db/CURRENT"), b"manifest").unwrap();
        replace_world_directory(&source, &target, true, false).unwrap();
        assert_eq!(fs::read(source.join("db/LOCK")).unwrap(), b"private");
        assert!(!target.join("db/LOCK").exists());
        assert_eq!(fs::read(target.join("LOCK")).unwrap(), b"unrelated");
        assert_eq!(fs::read(target.join("db/CURRENT")).unwrap(), b"manifest");
        crate::world_db::WorldLock::acquire(&target.join("db")).unwrap();
    }

    #[test]
    fn confirmed_sync_without_backup_refuses_an_open_world_in_either_direction() {
        with_project_worlds(|root| {
            let project = root.join("one/map/db");
            let installed = select_minecraft_root().unwrap().join("map/db");
            for (db, data) in [(&project, "project"), (&installed, "installed")] {
                fs::create_dir_all(db).unwrap();
                fs::write(db.join("chunk"), data).unwrap();
            }
            let lock = crate::world_db::WorldLock::acquire(&installed).unwrap();
            for direction in [SyncDirection::Push, SyncDirection::Pull] {
                let plan = plan_sync(root, None, direction, Some("map"), false).unwrap();
                assert!(plan.destination_exists);
                let error = execute_sync(root, &plan).unwrap_err();
                assert!(error.to_string().contains("open in another program"));
                assert_eq!(fs::read(project.join("chunk")).unwrap(), b"project");
                assert_eq!(fs::read(installed.join("chunk")).unwrap(), b"installed");
            }
            drop(lock);
            let push = plan_sync(root, None, SyncDirection::Push, Some("map"), false).unwrap();
            execute_sync(root, &push).unwrap();
            assert_eq!(fs::read(installed.join("chunk")).unwrap(), b"project");
        });
    }

    #[test]
    fn push_finds_a_world_listed_in_the_second_project_folder() {
        with_project_worlds(|root| {
            let listed = crate::list_configured_worlds(root, None).unwrap();
            assert_eq!(listed.len(), 1);
            let plan = plan_sync(
                root,
                None,
                SyncDirection::Push,
                Some(&listed[0].name),
                false,
            )
            .unwrap();
            assert_eq!(plan.source.canonicalize().unwrap(), listed[0].path);
        });
    }

    #[test]
    fn the_combined_list_has_the_worlds_of_all_project_folders_once() {
        with_project_worlds(|root| {
            fs::create_dir(root.join("one/other")).unwrap();
            fs::create_dir(root.join("one/demo")).unwrap();
            fs::write(
                root.join("config.json"),
                r#"{"name":"test","packs":{},"worlds":["two/*","one/*","./two/*","link/*","new/*"]}"#,
            )
            .unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink("one", root.join("link")).unwrap();
            let listed = crate::list_worlds(root).unwrap().project_worlds;
            let paths: Vec<_> = listed.into_iter().map(|world| world.path).collect();
            assert_eq!(
                paths,
                ["one/demo", "two/demo", "one/other"].map(|path| root.join(path))
            );
        });
    }

    #[test]
    fn a_name_shared_by_two_project_worlds_cannot_identify_the_push_source() {
        with_project_worlds(|root| {
            fs::create_dir(root.join("one/demo")).unwrap();
            let listed = crate::list_configured_worlds(root, None).unwrap();
            assert_eq!(listed.len(), 2);
            let plan = plan_sync(
                root,
                None,
                SyncDirection::Push,
                Some(&listed[1].name),
                false,
            );
            assert!(plan.is_err(), "ambiguous push selected {plan:?}");
        });
    }

    #[cfg(unix)]
    #[test]
    fn named_sync_ignores_only_unrelated_broken_links() {
        with_project_worlds(|root| {
            let broken = root.join("one/alt");
            std::os::unix::fs::symlink("missing", &broken).unwrap();
            let push = |name| plan_sync(root, None, SyncDirection::Push, Some(name), false);
            assert!(push("demo").is_ok());
            fs::rename(&broken, root.join("one/demo")).unwrap();
            assert!(matches!(push("demo"), Err(WorldError::NativeIo { .. })));

            let installed = select_minecraft_root().unwrap();
            assert_eq!(
                std::env::var_os("SALP_TEST_ISOLATED_MINECRAFT").as_deref(),
                Some(installed.as_os_str())
            );
            let fixture = tempfile::tempdir_in(&installed).unwrap();
            let name = fixture.path().file_name().unwrap().to_str().unwrap();
            let unrelated = installed.join(format!("{name}-broken"));
            std::os::unix::fs::symlink("missing", &unrelated).unwrap();
            let pull = plan_sync(root, None, SyncDirection::Pull, Some(name), false);
            fs::remove_file(unrelated).unwrap();
            assert!(pull.is_ok());
        });
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_root_cannot_hide_a_duplicate_during_push() {
        use std::os::unix::fs::PermissionsExt;
        with_project_worlds(|root| {
            let first = root.join("one");
            fs::create_dir(first.join("demo")).unwrap();
            let original = fs::metadata(&first).unwrap().permissions();
            fs::set_permissions(&first, fs::Permissions::from_mode(0o111)).unwrap();
            let unreadable = fs::read_dir(&first).is_err();
            let listing = crate::list_configured_worlds(root, None);
            let plan = plan_sync(root, None, SyncDirection::Push, Some("demo"), false);
            fs::set_permissions(&first, original).unwrap();
            assert!(plan.is_err());
            if unreadable {
                assert_eq!(listing.unwrap().len(), 1);
                assert!(matches!(plan, Err(WorldError::NativeIo { .. })));
            }
        });
    }

    #[test]
    fn incomplete_copies_and_recovery_folders_are_not_world_sources() {
        let root = tempfile::tempdir().unwrap();
        let staging = tempfile::Builder::new()
            .prefix(SYNC_PREFIX)
            .rand_bytes(SYNC_ID_LEN)
            .tempdir_in(root.path())
            .unwrap();
        fs::create_dir(staging.path().join("new")).unwrap();
        let listed = crate::list::list_world_dirs(root.path());
        assert!(select_world(listed, None, "installed Minecraft").is_err());

        fs::create_dir(
            root.path()
                .join(format!("{SYNC_PREFIX}abc123ABC456-previous-demo")),
        )
        .unwrap();
        fs::create_dir(root.path().join(".demo")).unwrap();
        let worlds = crate::list::list_world_dirs(root.path());
        assert_eq!(select_world(worlds, None, "project").unwrap().name, ".demo");
        fs::create_dir(root.path().join(".salp-sync-my-world")).unwrap();
        assert_eq!(crate::list::list_world_dirs(root.path()).len(), 2);
        fs::create_dir(root.path().join(".salp-sync-abc123ABC456-previous-")).unwrap();
        assert_eq!(crate::list::list_world_dirs(root.path()).len(), 3);
    }

    #[cfg(unix)]
    #[test]
    fn lossy_display_names_cannot_hide_ambiguous_sources() {
        use std::os::unix::ffi::OsStrExt;

        let paths = [
            PathBuf::from(std::ffi::OsStr::from_bytes(b"one/\xff")),
            PathBuf::from("two/\u{fffd}"),
        ];
        for requested in [None, Some("\u{fffd}")] {
            let worlds = paths
                .iter()
                .map(|path| crate::WorldEntry {
                    name: path.file_name().unwrap().to_string_lossy().into_owned(),
                    path: path.clone(),
                    display_name: None,
                    belongs_to_project: None,
                    edition: None,
                })
                .collect();
            assert!(select_world(worlds, requested, "project").is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_destination_that_appears_after_the_initial_check_needs_confirmation() {
        let temp = tempfile::tempdir().unwrap();
        let (source, destination) = seeded_pair(temp.path());
        // Creating the missing parent makes the existing world visible through this path.
        let late = temp.path().join("missing/../destination");
        assert!(!late.exists());
        let result = replace_world_directory(&source, &late, false, false);
        assert!(result.is_err(), "{result:?}");
        assert_eq!(fs::read(destination.join("level.txt")).unwrap(), b"old");
    }

    #[test]
    fn competing_copies_cannot_share_staging_or_overwrite_without_confirmation() {
        let temp = tempfile::tempdir().unwrap();
        let (source, other) = seeded_pair(temp.path());
        for i in 0..16 {
            fs::write(source.join(i.to_string()), "block").unwrap();
        }
        for i in 0..8 {
            let destination = temp.path().join(i.to_string());
            let ready = std::sync::Barrier::new(2);
            let copy = |world: &Path| {
                ready.wait();
                replace_world_directory(world, &destination, false, false)
            };
            let results = std::thread::scope(|scope| {
                let concurrent = scope.spawn(|| copy(&other));
                [copy(&source), concurrent.join().unwrap()]
            });
            let expected = match results {
                [Ok(()), Err(WorldError::OverwriteConfirmationRequired { .. })] => &source,
                [Err(WorldError::OverwriteConfirmationRequired { .. }), Ok(())] => &other,
                _ => panic!("expected one confirmed winner, got {results:?}"),
            };
            assert_eq!(
                fs::read(destination.join("level.txt")).unwrap(),
                fs::read(expected.join("level.txt")).unwrap()
            );
            assert_eq!(
                fs::read_dir(destination).unwrap().count(),
                fs::read_dir(expected).unwrap().count()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn failed_install_and_restore_report_where_the_old_world_survives() {
        let temp = tempfile::tempdir().unwrap();
        let (source, destination) = seeded_pair(temp.path());
        // Moving the old world invalidates the path through it, including for restoration.
        let indirect = destination.join("../destination");
        let result = replace_world_directory(&source, &indirect, true, false);
        if destination.exists() {
            let expected = if result.is_ok() { "new" } else { "old" };
            assert_eq!(
                fs::read_to_string(destination.join("level.txt")).unwrap(),
                expected
            );
            return;
        }
        let saved = fs::read_dir(temp.path())
            .unwrap()
            .flatten()
            .find(|entry| {
                fs::read(entry.path().join("level.txt")).is_ok_and(|bytes| bytes == b"old")
            })
            .expect("the original world must still be recoverable");
        let error = result.unwrap_err().to_string();
        assert!(
            error.contains(saved.file_name().to_str().unwrap()),
            "{error}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_failure_never_restores_a_partially_deleted_world() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let (source, destination) = seeded_pair(temp.path());
        let locked = destination.join("db");
        fs::create_dir(&locked).unwrap();
        fs::write(locked.join("chunk"), "old chunk").unwrap();
        for i in 0..32 {
            fs::write(destination.join(i.to_string()), "old data").unwrap();
        }
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();
        let result = replace_world_directory(&source, &destination, true, false);
        for entry in fs::read_dir(temp.path()).unwrap().flatten() {
            let db = entry.path().join("db");
            if db.is_dir() {
                fs::set_permissions(db, fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        let installed = fs::read(destination.join("level.txt")).unwrap_or_default();
        let complete_old = installed == b"old"
            && (0..32).all(|i| destination.join(i.to_string()).is_file())
            && locked.join("chunk").is_file();
        assert!(installed == b"new" || complete_old, "{result:?}");
    }

    #[test]
    fn install_and_restore_leave_even_an_empty_late_arrival_alone() {
        let dir = tempfile::tempdir().unwrap();
        let (staging, previous) = seeded_pair(dir.path());
        let target = dir.path().join("late");
        fs::create_dir(&target).unwrap();
        assert!(matches!(
            install_staged(&staging, target.clone(), None, false),
            Err(WorldError::OverwriteConfirmationRequired { .. })
        ));
        let error =
            install_staged(&staging, target.clone(), Some(previous.clone()), false).unwrap_err();
        assert!(error.to_string().contains(&previous.display().to_string()));
        assert_eq!(fs::read(previous.join("level.txt")).unwrap(), b"old");
        assert_eq!(fs::read_dir(target).unwrap().count(), 0);
    }

    #[test]
    fn failed_install_restores_the_original_world() {
        let dir = tempfile::tempdir().unwrap();
        let (_, previous) = seeded_pair(dir.path());
        let target = dir.path().join("target");
        let missing = dir.path().join("missing");
        assert!(install_staged(&missing, target.clone(), Some(previous), false).is_err());
        assert_eq!(fs::read(target.join("level.txt")).unwrap(), b"old");
    }

    #[test]
    fn force_does_not_replace_an_unrelated_file_at_the_destination() {
        let dir = tempfile::tempdir().unwrap();
        let (source, _) = seeded_pair(dir.path());
        let target = dir.path().join("file");
        fs::write(&target, b"keep").unwrap();
        assert!(replace_world_directory(&source, &target, true, false).is_err());
        assert_eq!(fs::read(target).unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[test]
    fn pull_plan_checks_links_and_keeps_the_configured_path() {
        use std::os::unix::fs::symlink;

        with_minecraft(|root| {
            fs::write(
                root.join("config.json"),
                r#"{"name":"test","packs":{},"worlds":["maps/new/*"]}"#,
            )
            .unwrap();
            let installed = select_minecraft_root().unwrap();
            assert_eq!(
                std::env::var_os("SALP_TEST_ISOLATED_MINECRAFT").as_deref(),
                Some(installed.as_os_str())
            );
            let source = tempfile::tempdir_in(installed).unwrap();
            let name = source.path().file_name().unwrap().to_str().unwrap();
            let plan = || plan_sync(root, None, SyncDirection::Pull, Some(name), false);
            let target = root.join("local");
            symlink(&target, root.join("maps")).unwrap();
            assert!(plan().is_err());

            fs::create_dir(&target).unwrap();
            let folder = root.join("maps/new");
            let destination = folder.join(name);
            let planned = plan().unwrap();
            assert_eq!(planned.destination, destination);
            assert!(!planned.destination_exists);
            assert!(!folder.exists());

            fs::create_dir(&folder).unwrap();
            let outside = tempfile::tempdir().unwrap();
            symlink(outside.path(), destination).unwrap();
            assert!(matches!(plan(), Err(WorldError::PathConfinement { .. })));
        });
    }

    #[cfg(unix)]
    #[test]
    fn pull_keeps_worlds_inside_the_project_even_when_the_target_folder_is_new() {
        with_minecraft(|root| {
            let installed = select_minecraft_root().unwrap();
            assert_eq!(
                std::env::var_os("SALP_TEST_ISOLATED_MINECRAFT").as_deref(),
                Some(installed.as_os_str())
            );
            let source = tempfile::tempdir_in(installed).unwrap();
            let name = source.path().file_name().unwrap().to_str().unwrap();
            fs::write(source.path().join("level.dat"), b"new").unwrap();
            let outside = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), root.join("linked")).unwrap();
            let pull = |folder: &str| {
                fs::write(
                    root.join("config.json"),
                    format!(r#"{{"name":"test","packs":{{}},"worlds":["{folder}/*"]}}"#),
                )
                .unwrap();
                plan_sync(root, None, SyncDirection::Pull, Some(name), false)
                    .and_then(|plan| execute_sync(root, &plan))
            };

            pull("local/worlds").unwrap();
            assert_eq!(
                fs::read(root.join("local/worlds").join(name).join("level.dat")).unwrap(),
                b"new"
            );
            let results = ["linked", "linked/worlds"].map(pull);
            assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
            assert!(results.iter().all(Result::is_err), "{results:?}");
        });
    }

    #[test]
    fn forced_pull_cannot_target_the_whole_project_worlds_folder() {
        with_minecraft(|root| {
            fs::write(
                root.join("config.json"),
                r#"{"name":"test","packs":{},"worlds":["worlds/*"]}"#,
            )
            .unwrap();
            let saved = root.join("worlds/keep/level.dat");
            fs::create_dir_all(saved.parent().unwrap()).unwrap();
            fs::write(&saved, b"keep").unwrap();
            let whole = plan_sync(root, None, SyncDirection::Pull, Some(""), false)
                .and_then(|plan| execute_sync(root, &plan));
            assert!(whole.is_err());
            assert_eq!(fs::read(saved).unwrap(), b"keep");
        });
    }

    #[test]
    fn noninteractive_overwrite_requires_force() {
        let root = temp_world_root("requires-force");
        let (source, destination) = seeded_pair(&root);
        let error = replace_world_directory(&source, &destination, false, false).unwrap_err();
        assert!(matches!(
            error,
            WorldError::OverwriteConfirmationRequired { .. }
        ));
        assert_eq!(
            std::fs::read_to_string(destination.join("level.txt")).unwrap(),
            "old"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn forced_overwrite_replaces_destination() {
        let root = temp_world_root("forced");
        let (source, destination) = seeded_pair(&root);
        replace_world_directory(&source, &destination, true, false).unwrap();
        assert_eq!(
            std::fs::read_to_string(destination.join("level.txt")).unwrap(),
            "new"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn copies_into_new_destination_without_force() {
        let root = temp_world_root("new-destination");
        let source = root.join("source");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("level.txt"), "fresh").unwrap();
        let destination = root.join("destination");
        replace_world_directory(&source, &destination, false, false).unwrap();
        assert_eq!(
            std::fs::read_to_string(destination.join("level.txt")).unwrap(),
            "fresh"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn backup_preserves_destination_before_replacing_it() {
        let root = temp_world_root("backup");
        let (source, destination) = seeded_pair(&root);
        replace_world_directory(&source, &destination, true, true).unwrap();
        assert_eq!(
            std::fs::read_to_string(destination.join("level.txt")).unwrap(),
            "new"
        );
        let backup = std::fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|entry| entry.path())
            .find(|path| {
                path.file_name().is_some_and(|name| {
                    name.to_string_lossy()
                        .starts_with("destination.salp-backup-")
                })
            })
            .expect("backup directory should be created");
        let suffix = backup
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .strip_prefix("destination.salp-backup-")
            .unwrap();
        assert!(suffix.parse::<u128>().unwrap() > 0);
        assert_eq!(
            std::fs::read_to_string(backup.join("level.txt")).unwrap(),
            "old"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_long_world_name_still_fits_with_a_timestamped_backup() {
        let dir = tempfile::tempdir().unwrap();
        let (source, original) = seeded_pair(dir.path());
        let target = dir.path().canonicalize().unwrap().join("w".repeat(215));
        fs::rename(original, &target).unwrap();
        replace_world_directory(&source, &target, true, true).unwrap();
        assert_eq!(fs::read(target.join("level.txt")).unwrap(), b"new");
    }

    #[test]
    fn without_backup_previous_destination_is_removed() {
        let root = temp_world_root("no-backup");
        let (source, destination) = seeded_pair(&root);
        replace_world_directory(&source, &destination, true, false).unwrap();
        let leftovers: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name != "source" && name != "destination")
            .collect();
        assert!(leftovers.is_empty(), "unexpected leftovers: {leftovers:?}");
        std::fs::remove_dir_all(root).unwrap();
    }
}

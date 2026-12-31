//! Persisted per-instance options and the machine-wide EULA acceptance.

use std::path::{Path, PathBuf};

use salp_protocol::{BdsSettings, ReloadPolicy};
use serde::Deserialize;
use serde_json::Value;

use crate::{BdsError, Result};

pub const EULA_URL: &str = "https://www.minecraft.net/eula";
pub(crate) const SETTINGS_FILE: &str = "salp_bds.json";
/// Damaged settings are kept beside the new ones, under names that start with this.
pub(crate) const DAMAGED_SETTINGS: &str = "salp_bds.damaged";
const EULA_FILE: &str = "eula_accepted";

/// The settings of an instance. Without a file, or with one that can't be read,
/// these are the defaults, so that the server still starts; [`save`] then
/// keeps the damaged file.
pub(crate) fn load(instance: &Path) -> BdsSettings {
    std::fs::read(instance.join(SETTINGS_FILE))
        .ok()
        .and_then(|bytes| parse(&bytes).ok())
        .unwrap_or_default()
}

fn parse(bytes: &[u8]) -> serde_json::Result<BdsSettings> {
    if bytes.trim_ascii().is_empty() {
        return Ok(BdsSettings::default());
    }
    let stored: serde_json::Map<String, Value> = serde_json::from_slice(bytes)?;
    // A value that this Salp doesn't know, such as a game mode of a newer one,
    // only gives the default of its own setting.
    let known = stored
        .iter()
        .map(|(name, value)| serde_json::Map::from_iter([(name.clone(), value.clone())]))
        .filter(|setting| BdsSettings::deserialize(Value::Object(setting.clone())).is_ok())
        .flatten()
        .collect();
    let mut settings = BdsSettings::deserialize(Value::Object(known))?;
    if settings.reload_override.is_none() {
        // The server's policy from before it followed the project's. It was
        // always written, so only one that wasn't the default was chosen.
        settings.reload_override = stored
            .get("reloadPolicy")
            .and_then(|policy| ReloadPolicy::deserialize(policy).ok())
            .filter(|policy| *policy != ReloadPolicy::Smart);
    }
    Ok(settings)
}

/// Write the settings. Returns the new path of the file that was there if it is
/// damaged, as the settings in it are not in `settings`.
pub(crate) fn save(instance: &Path, settings: &BdsSettings) -> Result<Option<PathBuf>> {
    validate(settings)?;
    let state = crate::instance::Instance::new(instance).state_dir();
    std::fs::create_dir_all(&state).map_err(BdsError::io("Could not create the server state"))?;
    // The manager checks ownership first. Hold this independent lock only
    // for the save, across replacement of the settings file itself.
    let lock = std::fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(state.join("settings.lock"))
        .map_err(BdsError::io("Could not open the server settings lock"))?;
    lock.lock()
        .map_err(BdsError::io("Could not lock the server settings"))?;
    let path = instance.join(SETTINGS_FILE);
    let damaged = match std::fs::read(&path) {
        Ok(bytes) => parse(&bytes).is_err().then_some(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => {
            return Err(BdsError::io(format!("Could not read {}", path.display()))(
                error,
            ))
        }
    };
    let kept = if let Some(bytes) = damaged {
        let backup = keep_damaged(instance, &bytes)
            .map_err(BdsError::io("Could not keep the damaged settings"))?;
        let file = std::fs::File::open(&path)
            .map_err(BdsError::io("Could not recheck damaged settings"))?;
        recheck_damaged(&path, &bytes, file)?;
        Some(backup)
    } else {
        None
    };
    let bytes = serde_json::to_vec_pretty(settings).expect("settings serialize");
    write_atomic(&path, &bytes)?;
    Ok(kept)
}

fn recheck_damaged(path: &Path, bytes: &[u8], mut file: std::fs::File) -> Result<()> {
    use std::io::Read;
    let recheck = |error| BdsError::io("Could not recheck damaged settings")(error);
    let before = file.metadata().map_err(recheck)?;
    let mut current = Vec::new();
    file.read_to_end(&mut current).map_err(recheck)?;
    let after = path.metadata().map_err(recheck)?;
    if current != bytes
        || before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
        || !before.is_file()
        || !after.is_file()
        // The open file can outlive a repair with identical metadata.
        // Confirm the bytes now reachable by name before replacing it.
        || std::fs::read(path).map_err(recheck)? != bytes
    {
        return Err(BdsError::InvalidInput(format!(
            "Server settings changed while saving. Check {} and try again.",
            path.display()
        )));
    }
    Ok(())
}

/// Keep exactly the bytes that failed to parse. The original path may
/// already hold another writer's repaired settings.
fn keep_damaged(instance: &Path, bytes: &[u8]) -> std::io::Result<PathBuf> {
    use std::io::Write;
    let mut number = 1;
    loop {
        let path = match number {
            1 => instance.join(format!("{DAMAGED_SETTINGS}.json")),
            number => instance.join(format!("{DAMAGED_SETTINGS}-{number}.json")),
        };
        let mut options = std::fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = match options.open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                number += 1;
                continue;
            }
            Err(error) => return Err(error),
        };
        file.write_all(bytes)?;
        file.sync_all()?;
        return Ok(path);
    }
}

fn validate(settings: &BdsSettings) -> Result<()> {
    if settings.port == 0 {
        return Err(BdsError::InvalidInput(
            "Server port must be between 1 and 65535".into(),
        ));
    }
    if let Some(version) = &settings.version {
        crate::install::validate_version(version)?;
    }
    if let Some(world) = &settings.world {
        crate::worlds::validate_world_name(world)?;
    }
    if !(1..=64).contains(&settings.vm_memory_gib) || !(1..=64).contains(&settings.vm_cpus) {
        return Err(BdsError::InvalidInput(
            "Virtual machine memory and CPU counts must be between 1 and 64".into(),
        ));
    }
    Ok(())
}

pub fn eula_accepted(root: &Path) -> bool {
    crate::paths::bds_root(root).join(EULA_FILE).is_file()
}

pub(crate) fn record_eula_acceptance(root: &Path) -> Result<()> {
    let root = crate::paths::bds_root(root);
    std::fs::create_dir_all(&root).map_err(BdsError::io("Could not create the BDS data folder"))?;
    write_atomic(
        &root.join(EULA_FILE),
        format!("Minecraft EULA ({EULA_URL}) accepted by the Salp user.\n").as_bytes(),
    )
}

pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    salp_host::write_atomic(path, bytes)
        .map_err(BdsError::io(format!("Could not write {}", path.display())))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Settings longer than any pipe holds, so writing them to a named pipe ends
    /// only while someone reads. A writer that closes earlier can go unnoticed on
    /// macOS, and the reader then waits forever.
    #[cfg(unix)]
    fn longer_than_a_pipe(settings: &str) -> Vec<u8> {
        let mut bytes = settings.as_bytes().to_vec();
        bytes.resize(256 * 1024, b' ');
        bytes
    }

    /// Write `settings` to the reader of the named pipe at `path`, which waits for
    /// more until the returned file closes.
    #[cfg(unix)]
    fn feed_reader(path: &Path, settings: &[u8]) -> std::fs::File {
        use std::io::Write;
        let mut writer = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        writer.write_all(settings).unwrap();
        writer
    }

    #[test]
    fn concurrent_server_saves_publish_only_settings_that_succeeded() {
        let dir = tempfile::tempdir().unwrap();
        for _ in 0..32 {
            let ready = std::sync::Barrier::new(2);
            let write = |port| {
                let settings = BdsSettings {
                    port,
                    ..BdsSettings::default()
                };
                ready.wait();
                save(dir.path(), &settings).map(|_| port)
            };
            let results = std::thread::scope(|scope| {
                let other = scope.spawn(|| write(19140));
                [write(19141), other.join().unwrap()]
            });
            let port = load(dir.path()).port;
            assert!(
                results.iter().flatten().any(|saved| *saved == port),
                "{port} from {results:?}"
            );
        }
    }

    #[test]
    fn eula_acceptance_is_persistent_bds_state() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!eula_accepted(dir.path()));
        record_eula_acceptance(dir.path()).unwrap();
        assert!(eula_accepted(dir.path()));
        assert!(dir.path().join("servers/eula_accepted").is_file());
        assert!(!dir.path().join("cache").exists());
    }

    #[test]
    fn settings_round_trip_and_default_when_missing() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load(dir.path()), BdsSettings::default());
        let settings = BdsSettings {
            version: Some("1.21.120.4".into()),
            world: Some("Test World".into()),
            port: 19200,
            ..BdsSettings::default()
        };
        save(dir.path(), &settings).unwrap();
        assert_eq!(load(dir.path()), settings);
    }

    #[test]
    fn a_policy_chosen_before_the_project_had_one_becomes_the_override() {
        let load_text = |text: &str| parse(text.as_bytes()).unwrap().reload_override;
        assert_eq!(load_text(r#"{"port":19132}"#), None);
        assert_eq!(load_text(r#"{"reloadPolicy":"smart"}"#), None);
        assert_eq!(
            load_text(r#"{"reloadPolicy":"manual"}"#),
            Some(ReloadPolicy::Manual)
        );
        assert_eq!(
            load_text(r#"{"reloadOverride":"smart"}"#),
            Some(ReloadPolicy::Smart)
        );
        // Following the project again sticks: saving drops the old key.
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(SETTINGS_FILE),
            r#"{"reloadPolicy":"manual"}"#,
        )
        .unwrap();
        let mut settings = load(dir.path());
        settings.reload_override = None;
        save(dir.path(), &settings).unwrap();
        assert_eq!(load(dir.path()).reload_override, None);
    }

    #[test]
    fn values_that_are_unknown_only_reset_their_own_setting() {
        let parsed = |text: &str| parse(text.as_bytes()).unwrap();
        assert_eq!(
            parsed(r#"{"port":19200,"reloadPolicy":"later"}"#),
            BdsSettings {
                port: 19200,
                ..BdsSettings::default()
            }
        );
        assert_eq!(
            parsed(r#"{"gameMode":"spectator","world":"Mine","vmCpus":-1,"allowList":true}"#),
            BdsSettings {
                world: Some("Mine".into()),
                allow_list: true,
                ..BdsSettings::default()
            }
        );
    }

    #[test]
    fn a_repair_with_the_same_length_and_timestamp_survives_the_recheck() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        let damaged = br#"{"port":19200!"#;
        std::fs::write(&path, damaged).unwrap();
        let opened = std::fs::File::open(&path).unwrap();
        let before = opened.metadata().unwrap();
        // An editor publishes a repair while the save still reads the old file.
        write_atomic(&path, br#"{"port":19200}"#).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(before.modified().unwrap())
            .unwrap();
        let after = path.metadata().unwrap();
        assert_eq!(before.len(), after.len());
        assert_eq!(before.modified().unwrap(), after.modified().unwrap());
        assert!(recheck_damaged(&path, damaged, opened).is_err());
        assert_eq!(load(dir.path()).port, 19200);
    }

    #[cfg(unix)]
    #[test]
    fn a_repair_during_the_backup_recheck_is_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        let other = dir.path().join("second");
        let damaged = longer_than_a_pipe("{");
        assert!(std::process::Command::new("mkfifo")
            .arg(&path)
            .arg(&other)
            .status()
            .unwrap()
            .success());
        let result = std::thread::scope(|scope| {
            let saving = scope.spawn(|| save(dir.path(), &BdsSettings::default()));
            let first = feed_reader(&path, &damaged);
            std::fs::rename(other, &path).unwrap();
            drop(first);
            let second = feed_reader(&path, &damaged);
            write_atomic(&path, br#"{"port":19200}"#).unwrap();
            drop(second);
            saving.join().unwrap()
        });
        assert_eq!(load(dir.path()).port, 19200);
        assert!(result.is_err());
        assert_eq!(
            std::fs::read(dir.path().join("salp_bds.damaged.json")).unwrap(),
            damaged
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_settings_lock_covers_the_read_and_is_released_after_the_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        assert!(std::process::Command::new("mkfifo")
            .arg(&path)
            .status()
            .unwrap()
            .success());
        let state = crate::instance::Instance::new(dir.path()).state_dir();
        std::fs::create_dir_all(&state).unwrap();
        let lock = std::fs::File::create(state.join("settings.lock")).unwrap();
        let locked = std::thread::scope(|scope| {
            let saving = scope.spawn(|| save(dir.path(), &BdsSettings::default()));
            let writer = feed_reader(&path, &longer_than_a_pipe("{}"));
            let locked = matches!(lock.try_lock(), Err(std::fs::TryLockError::WouldBlock));
            if !locked {
                drop(lock.unlock());
            }
            drop(writer);
            saving.join().unwrap().unwrap();
            locked
        });
        assert!(locked);
        lock.try_lock().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_concurrent_repair_is_never_backed_up_as_damaged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        let damaged = longer_than_a_pipe("{");
        // Keep the first read open until the repaired settings have
        // replaced its directory entry. No timing assumptions are needed.
        assert!(std::process::Command::new("mkfifo")
            .arg(&path)
            .status()
            .unwrap()
            .success());
        let result = std::thread::scope(|scope| {
            let saving = scope.spawn(|| save(dir.path(), &BdsSettings::default()));
            let writer = feed_reader(&path, &damaged);
            write_atomic(&path, br#"{"port":19200}"#).unwrap();
            drop(writer);
            saving.join().unwrap()
        });
        if let Ok(Some(backup)) = result {
            assert_eq!(std::fs::read(backup).unwrap(), damaged);
        }
        assert_eq!(load(dir.path()).port, 19200);
    }

    #[test]
    fn damaged_settings_give_the_defaults_and_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        let names = [
            "salp_bds.damaged.json",
            "salp_bds.damaged-2.json",
            "salp_bds.damaged-3.json",
        ];
        for (text, name) in [&b"{\"port\":1"[..], b"[1]", b"\xff"]
            .into_iter()
            .zip(names)
        {
            std::fs::write(&path, text).unwrap();
            assert_eq!(load(dir.path()), BdsSettings::default());
            assert_eq!(
                std::fs::read(&path).unwrap(),
                text,
                "reading changes nothing"
            );
            let kept = save(dir.path(), &BdsSettings::default()).unwrap();
            assert_eq!(kept, Some(dir.path().join(name)));
            assert_eq!(std::fs::read(dir.path().join(name)).unwrap(), text);
            assert_eq!(save(dir.path(), &BdsSettings::default()).unwrap(), None);
        }
        std::fs::write(&path, "").unwrap();
        assert_eq!(save(dir.path(), &BdsSettings::default()).unwrap(), None);
    }

    #[cfg(unix)]
    #[test]
    fn settings_that_cannot_be_read_are_not_replaced() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        std::fs::write(&path, r#"{"port":19200}"#).unwrap();
        std::fs::set_permissions(&path, PermissionsExt::from_mode(0o000)).unwrap();
        if std::fs::read(&path).is_ok() {
            return; // Root reads everything.
        }
        assert_eq!(load(dir.path()), BdsSettings::default());
        assert!(save(dir.path(), &BdsSettings::default()).is_err());
        std::fs::set_permissions(&path, PermissionsExt::from_mode(0o644)).unwrap();
        assert_eq!(load(dir.path()).port, 19200);
    }

    #[test]
    fn rejects_invalid_versions_and_world_names() {
        let dir = tempfile::tempdir().unwrap();
        let bad_version = BdsSettings {
            version: Some("../1.0".into()),
            ..BdsSettings::default()
        };
        assert!(save(dir.path(), &bad_version).is_err());
        let bad_world = BdsSettings {
            world: Some("a/b".into()),
            ..BdsSettings::default()
        };
        assert!(save(dir.path(), &bad_world).is_err());
    }
}

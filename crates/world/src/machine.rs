//! Per-computer settings shared by the CLI and the desktop app, stored beside
//! the export authority in the device `state` area.

use std::path::{Path, PathBuf};

use salp_protocol::{MachineSettings, MachineTarget};

use crate::error::{Result, WorldError};

const FILE: &str = "machine_v1.json";

/// `machine_v1.json` in the device `state` area.
pub(crate) fn machine_settings_path() -> Option<PathBuf> {
    salp_host::durable_device_dir(salp_protocol::StorageArea::State.path())
        .map(|state| state.join(FILE))
}

/// This computer's settings; defaults when the file is missing or unreadable,
/// so a damaged file never blocks a build.
pub fn read_machine_settings() -> MachineSettings {
    machine_settings_path()
        .map(|path| read_machine_settings_at(&path))
        .unwrap_or_default()
}

pub(crate) fn read_machine_settings_at(path: &Path) -> MachineSettings {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Replace this computer's settings in one step.
pub fn write_machine_settings(settings: &MachineSettings) -> Result<()> {
    let path = machine_settings_path().ok_or_else(|| WorldError::ConfigInvalid {
        message: "no durable state folder is available on this computer".into(),
    })?;
    // Check only folders chosen now: a saved one may be unplugged for a while,
    // which must not block changing the other edition.
    let current = read_machine_settings_at(&path);
    for (target, saved) in [
        (&settings.minecraft, &current.minecraft),
        (&settings.minecraft_preview, &current.minecraft_preview),
    ] {
        if let MachineTarget::Folder { path } = target {
            if target != saved {
                confine_com_mojang(path)?;
            }
        }
    }
    write_machine_settings_at(&path, settings)
}

/// Builds write development packs into a chosen folder, so accept only one
/// that looks like `com.mojang`: named so, holding its pack or world folders,
/// or one Salp found Minecraft using.
fn confine_com_mojang(folder: &Path) -> Result<()> {
    let looks_like = folder.file_name().is_some_and(|name| name == "com.mojang")
        || [
            "development_behavior_packs",
            "development_resource_packs",
            "minecraftWorlds",
        ]
        .iter()
        .any(|child| folder.join(child).is_dir())
        || crate::installs::detect_minecraft_installs()
            .iter()
            .any(|install| install.com_mojang == folder);
    if folder.is_dir() && looks_like {
        Ok(())
    } else {
        Err(WorldError::ConfigInvalid {
            message: format!(
                "{} doesn't look like Minecraft's com.mojang folder",
                folder.display()
            ),
        })
    }
}

pub(crate) fn write_machine_settings_at(path: &Path, settings: &MachineSettings) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| WorldError::from_io(parent, error))?;
    }
    let bytes = serde_json::to_vec_pretty(settings).expect("settings serialize");
    salp_host::write_atomic(path, &bytes).map_err(|error| WorldError::from_io(path, error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_machine_saves_publish_only_settings_that_succeeded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE);
        for _ in 0..32 {
            let ready = std::sync::Barrier::new(2);
            let save = |target| {
                let settings = MachineSettings {
                    minecraft: target,
                    ..MachineSettings::default()
                };
                ready.wait();
                write_machine_settings_at(&path, &settings).map(|()| settings)
            };
            let results = std::thread::scope(|scope| {
                let other = scope.spawn(|| save(MachineTarget::Off));
                [
                    save(MachineTarget::Folder {
                        path: dir.path().to_owned(),
                    }),
                    other.join().unwrap(),
                ]
            });
            let saved = read_machine_settings_at(&path);
            assert!(
                results.iter().flatten().any(|settings| *settings == saved),
                "{saved:?} from {results:?}"
            );
        }
    }

    #[test]
    fn settings_round_trip_and_damage_reads_as_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("salp").join(FILE);
        assert_eq!(read_machine_settings_at(&path), MachineSettings::default());
        let settings = MachineSettings {
            minecraft: MachineTarget::Off,
            minecraft_preview: MachineTarget::Folder {
                path: PathBuf::from("/games/preview"),
            },
            without_minecraft: Some(salp_protocol::WithoutMinecraft::Device),
        };
        write_machine_settings_at(&path, &settings).unwrap();
        assert_eq!(read_machine_settings_at(&path), settings);
        std::fs::write(&path, "{ broken").unwrap();
        assert_eq!(read_machine_settings_at(&path), MachineSettings::default());
    }
}

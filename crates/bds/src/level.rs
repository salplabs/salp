//! `level.dat` payloads for new server test worlds.

use salp_bedrock_formats::nbt::{read_level_dat, read_nbt, write_level_dat, NbtCompound, NbtTag};
use salp_protocol::{BdsWorldKind, WorldGenerator};

use crate::{BdsError, Result};

/// Flat and void worlds reuse the shared world generator metadata; normal
/// worlds only need the infinite generator id and a seed, Bedrock fills the rest.
pub(crate) fn create(level_name: &str, kind: BdsWorldKind, seed: i64) -> Result<Vec<u8>> {
    let bytes = match kind {
        BdsWorldKind::Flat => {
            salp_world::create_world_level_dat(level_name, WorldGenerator::Superflat)
        }
        BdsWorldKind::Void => salp_world::create_world_level_dat(level_name, WorldGenerator::Void),
        BdsWorldKind::Normal => {
            let mut root = NbtCompound::new();
            root.insert("LevelName".into(), NbtTag::String(level_name.into()));
            root.insert("RandomSeed".into(), NbtTag::Long(seed));
            root.insert(
                "StorageVersion".into(),
                NbtTag::Int(salp_world::LEVEL_DAT_STORAGE_VERSION),
            );
            root.insert("Generator".into(), NbtTag::Int(1));
            root.insert("GameType".into(), NbtTag::Int(1));
            root.insert("commandsEnabled".into(), NbtTag::Byte(1));
            write_level_dat(salp_world::LEVEL_DAT_STORAGE_VERSION, &root)
        }
    };
    bytes.map_err(|error| BdsError::Runtime(format!("Could not create level.dat: {error}")))
}

/// Turn on the experiment toggles a project declares, so worlds can load
/// packs that rely on experimental gameplay.
pub(crate) fn enable_experiments(
    level_dat: &[u8],
    experiments: &[String],
) -> Result<Option<Vec<u8>>> {
    if experiments.is_empty() || level_dat.len() < 8 {
        return Ok(None);
    }
    // Tools that edit worlds can leave a wrong length in the header.
    let (version, mut root) = read_level_dat(level_dat)
        .or_else(|_| {
            let version = i32::from_le_bytes(level_dat[..4].try_into().unwrap());
            read_nbt(&level_dat[8..]).map(|root| (version, root))
        })
        .map_err(|error| BdsError::Runtime(format!("Could not read level.dat: {error}")))?;
    let mut table = match root.get("experiments") {
        Some(NbtTag::Compound(table)) => table.clone(),
        _ => NbtCompound::new(),
    };
    let mut changed = false;
    for experiment in experiments {
        let key = level_experiment_key(experiment);
        if table.get(&key) != Some(&NbtTag::Byte(1)) {
            table.insert(key, NbtTag::Byte(1));
            changed = true;
        }
    }
    if !changed {
        return Ok(None);
    }
    table.insert("experiments_ever_used".into(), NbtTag::Byte(1));
    table.insert("saved_with_toggled_experiments".into(), NbtTag::Byte(1));
    root.insert("experiments".into(), NbtTag::Compound(table));
    write_level_dat(version, &root)
        .map(Some)
        .map_err(|error| BdsError::Runtime(format!("Could not write level.dat: {error}")))
}

/// `config.json` uses camelCase toggle names; `level.dat` uses snake_case.
fn level_experiment_key(name: &str) -> String {
    let mut key = String::with_capacity(name.len() + 4);
    for character in name.chars() {
        if character.is_ascii_uppercase() {
            if !key.is_empty() {
                key.push('_');
            }
            key.push(character.to_ascii_lowercase());
        } else {
            key.push(character);
        }
    }
    key
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn experiments_apply_whatever_length_the_header_has() {
        let mut bytes = create("Test", BdsWorldKind::Normal, 42).unwrap();
        bytes[4..8].fill(0);
        let updated = enable_experiments(&bytes, &["gameTest".into()])
            .unwrap()
            .unwrap();
        let (_, root) = read_level_dat(&updated).unwrap();
        assert!(root.contains_key("experiments"));
    }

    #[test]
    fn normal_world_uses_the_infinite_generator() {
        let bytes = create("Test", BdsWorldKind::Normal, 42).unwrap();
        let root = read_nbt(&bytes[8..]).unwrap();
        assert_eq!(root.get("Generator"), Some(&NbtTag::Int(1)));
        assert_eq!(root.get("RandomSeed"), Some(&NbtTag::Long(42)));
        assert_eq!(
            u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize,
            bytes.len() - 8
        );
    }

    #[test]
    fn enables_project_experiments_once() {
        let bytes = create("Test", BdsWorldKind::Void, 0).unwrap();
        let updated = enable_experiments(&bytes, &["upcomingCreatorFeatures".into()])
            .unwrap()
            .unwrap();
        let root = read_nbt(&updated[8..]).unwrap();
        let Some(NbtTag::Compound(table)) = root.get("experiments") else {
            panic!("experiments table missing");
        };
        assert_eq!(
            table.get("upcoming_creator_features"),
            Some(&NbtTag::Byte(1))
        );
        assert!(
            enable_experiments(&updated, &["upcomingCreatorFeatures".into()])
                .unwrap()
                .is_none()
        );
    }
}

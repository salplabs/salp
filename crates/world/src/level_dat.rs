//! Bedrock `level.dat` generation metadata.

use salp_bedrock_formats::nbt::{read_level_dat, write_level_dat, NbtCompound, NbtError, NbtTag};

pub use salp_protocol::WorldGenerator;

fn generator_level_dat_value(generator: WorldGenerator) -> i32 {
    match generator {
        WorldGenerator::Void => 5,
        WorldGenerator::Superflat => 2,
    }
}

/// Bedrock `level.dat` storage version written for new worlds.
pub const LEVEL_DAT_STORAGE_VERSION: i32 = 10;
const STANDARD_SUPERFLAT_LAYERS: &str = r#"{"biome_id":1,"block_layers":[{"block_name":"minecraft:bedrock","count":1},{"block_name":"minecraft:dirt","count":2},{"block_name":"minecraft:grass_block","count":1}],"encoding_version":6,"preset_id":"ClassicFlat","structure_options":null,"world_version":"version.post_1_18"}"#;

/// Metadata read from a Bedrock world's `level.dat` and `levelname.txt`.
///
/// The optional fields intentionally retain the raw Bedrock values. The IDE
/// decides which values are meaningful to show for a particular world.
pub use salp_protocol::WorldMetadata;

fn optional_text(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// Read the metadata Salp shows from a Bedrock `level.dat`.
pub(crate) fn read_world_level_dat(bytes: &[u8]) -> Result<WorldMetadata, NbtError> {
    let (_, root) = read_level_dat(bytes)?;
    Ok(WorldMetadata {
        level_name_file: None,
        level_dat_name: root
            .get("LevelName")
            .and_then(NbtTag::as_str)
            .and_then(|value| optional_text(Some(value))),
        generator: root.get("Generator").and_then(NbtTag::as_i32_coerced),
        storage_version: root.get("StorageVersion").and_then(NbtTag::as_i32_coerced),
        random_seed: match root.get("RandomSeed") {
            Some(NbtTag::Long(value)) => Some(value.to_string()),
            _ => None,
        },
        has_level_dat: true,
    })
}

/// Combine the optional text sidecar with parsed `level.dat` metadata.
pub fn world_metadata_from_files(
    level_name_file: Option<&str>,
    level_dat: Option<&[u8]>,
) -> WorldMetadata {
    let mut metadata = level_dat
        .and_then(|bytes| read_world_level_dat(bytes).ok())
        .unwrap_or_default();
    metadata.level_name_file = optional_text(level_name_file);
    metadata.has_level_dat = level_dat.is_some();
    metadata
}

/// Create a minimal, uncompressed Bedrock `level.dat` payload.
///
/// The database itself is intentionally left empty; Minecraft generates
/// either void or classic-flat terrain as chunks are created based on this
/// metadata.
pub fn create_world_level_dat(
    level_name: &str,
    generator: WorldGenerator,
) -> std::result::Result<Vec<u8>, NbtError> {
    let mut root = NbtCompound::new();
    root.insert("LevelName".into(), NbtTag::String(level_name.into()));
    root.insert("RandomSeed".into(), NbtTag::Long(0));
    root.insert("LastPlayed".into(), NbtTag::Long(0));
    root.insert("Time".into(), NbtTag::Long(0));
    root.insert(
        "StorageVersion".into(),
        NbtTag::Int(LEVEL_DAT_STORAGE_VERSION),
    );
    root.insert(
        "Generator".into(),
        NbtTag::Int(generator_level_dat_value(generator)),
    );
    root.insert("GameType".into(), NbtTag::Int(1));
    root.insert("Difficulty".into(), NbtTag::Int(0));
    root.insert("SpawnX".into(), NbtTag::Int(0));
    root.insert("SpawnY".into(), NbtTag::Int(64));
    root.insert("SpawnZ".into(), NbtTag::Int(0));
    root.insert("commandsEnabled".into(), NbtTag::Byte(1));
    root.insert("hasBeenLoadedInCreative".into(), NbtTag::Byte(1));
    if generator == WorldGenerator::Superflat {
        root.insert(
            "FlatWorldLayers".into(),
            NbtTag::String(STANDARD_SUPERFLAT_LAYERS.into()),
        );
    }

    write_level_dat(LEVEL_DAT_STORAGE_VERSION, &root)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_void_level_dat_with_void_generator() {
        let bytes = create_world_level_dat("void-world", WorldGenerator::Void).unwrap();
        assert_eq!(
            i32::from_le_bytes(bytes[0..4].try_into().unwrap()),
            LEVEL_DAT_STORAGE_VERSION
        );
        assert_eq!(
            u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize,
            bytes.len() - 8
        );
        let root = salp_bedrock_formats::nbt::read_nbt(&bytes[8..]).unwrap();
        assert_eq!(root.get("Generator"), Some(&NbtTag::Int(5)));
        assert!(!root.contains_key("FlatWorldLayers"));
    }

    #[test]
    fn creates_standard_superflat_level_dat() {
        let bytes = create_world_level_dat("flat-world", WorldGenerator::Superflat).unwrap();
        let root = salp_bedrock_formats::nbt::read_nbt(&bytes[8..]).unwrap();
        assert_eq!(root.get("Generator"), Some(&NbtTag::Int(2)));
        assert_eq!(
            root.get("FlatWorldLayers"),
            Some(&NbtTag::String(STANDARD_SUPERFLAT_LAYERS.into()))
        );
    }

    #[test]
    fn reads_level_dat_metadata_and_levelname_sidecar() {
        let bytes = create_world_level_dat("embedded-name", WorldGenerator::Superflat).unwrap();
        let metadata = read_world_level_dat(&bytes).unwrap();
        assert_eq!(metadata.level_dat_name.as_deref(), Some("embedded-name"));
        assert_eq!(metadata.generator, Some(2));
        assert_eq!(metadata.storage_version, Some(LEVEL_DAT_STORAGE_VERSION));
        assert_eq!(metadata.random_seed.as_deref(), Some("0"));
        assert!(metadata.has_level_dat);

        let combined = world_metadata_from_files(Some("display-name"), Some(&bytes));
        assert_eq!(combined.level_name_file.as_deref(), Some("display-name"));
        assert_eq!(combined.level_dat_name.as_deref(), Some("embedded-name"));
    }

    #[test]
    fn rejects_a_truncated_level_dat_header() {
        assert!(matches!(
            read_world_level_dat(&[1, 2, 3]),
            Err(NbtError::UnexpectedEof("level.dat header"))
        ));
    }
}

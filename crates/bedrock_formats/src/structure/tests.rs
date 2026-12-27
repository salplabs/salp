use super::*;
use std::io::Read;
use std::io::Write;

const ZLIB_FIXTURE: &[u8] = include_bytes!("../../tests/fixtures/zlib_structure.mcstructure");

// Inspect writer output through a separate inflater rather than the
// document decoder, so matching encoder/decoder mistakes cannot pass.
fn decoded_saved_root(bytes: &[u8]) -> NbtCompound {
    let mut root = read_nbt(bytes).unwrap();
    assert_eq!(root.get("compression"), Some(&NbtTag::Int(1)));
    let Some(NbtTag::ByteArray(compressed)) = root.shift_remove("structure") else {
        panic!("compressed structure byte array expected");
    };
    let bytes: Vec<u8> = compressed.into_iter().map(|byte| byte as u8).collect();
    let mut inner = Vec::new();
    flate2::read::ZlibDecoder::new(bytes.as_slice())
        .read_to_end(&mut inner)
        .unwrap();
    root.insert(
        "structure".into(),
        NbtTag::Compound(read_nbt(&inner).unwrap()),
    );
    root.insert("compression".into(), NbtTag::Int(0));
    root
}

fn fixture_with_payload(bytes: &[u8]) -> NbtCompound {
    let mut root = read_nbt(ZLIB_FIXTURE).unwrap();
    root.insert(
        "structure".into(),
        NbtTag::ByteArray(bytes.iter().map(|byte| *byte as i8).collect()),
    );
    root
}

fn zlib_bytes(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(bytes).unwrap();
    encoder.finish().unwrap()
}

#[test]
fn reads_independent_zlib_fixture_and_preserves_all_metadata_on_save() {
    let document = McStructureDocument::from_bytes(ZLIB_FIXTURE).unwrap();
    assert_eq!(document.size, McStructureSize { x: 2, y: 1, z: 1 });
    assert_eq!(document.primary, [0, 1]);
    assert_eq!(document.secondary, [1, -1]);
    assert_eq!(document.palette[0].name, "minecraft:stone");
    assert_eq!(document.palette[1].name, "minecraft:water");
    assert_eq!(document.structure_world_origin, [10, 20, 30]);
    assert_eq!(document.entities.values.len(), 1);
    assert_eq!(
        document.palette[0].states.get("fixture_state"),
        Some(&NbtTag::Byte(1))
    );
    let saved = document.to_bytes().unwrap();
    let outer = read_nbt(&saved).unwrap();
    assert_eq!(outer.get("format_version"), Some(&NbtTag::Int(2)));
    assert_eq!(outer.get("size"), Some(&int_list([2, 1, 1])));
    assert_eq!(
        outer.get("structure_world_origin"),
        Some(&int_list([10, 20, 30]))
    );
    assert_eq!(outer.get("future_root_tag"), Some(&NbtTag::Long(45)));
    let expected = decoded_saved_root(ZLIB_FIXTURE);
    assert_eq!(decoded_saved_root(&saved), expected);
    let structure = compound(&expected, "structure").unwrap();
    assert!(!structure.contains_key("format_version"));
    assert!(!structure.contains_key("size"));
    assert!(!structure.contains_key("compression"));
    assert_eq!(
        structure.get("future_structure_tag"),
        Some(&NbtTag::IntArray(vec![7, 8, 9]))
    );
    let reopened = McStructureDocument::from_bytes(&saved).unwrap();
    assert_eq!(reopened.entities, document.entities);
    assert_eq!(reopened.root, document.root);
}

#[test]
fn accepts_v2_missing_or_zero_compression_and_always_saves_zlib() {
    for compression in [None, Some(NbtTag::Int(0))] {
        let mut root = decoded_saved_root(ZLIB_FIXTURE);
        root.shift_remove("compression");
        if let Some(compression) = compression {
            root.insert("compression".into(), compression);
        }
        let from_root = McStructureDocument::from_root(root.clone()).unwrap();
        let from_bytes = McStructureDocument::from_bytes(&write_nbt(&root).unwrap()).unwrap();
        assert_eq!(from_root.primary, from_bytes.primary);
        assert_eq!(
            decoded_saved_root(&from_bytes.to_bytes().unwrap()),
            from_root.to_root()
        );
    }
    let from_root = McStructureDocument::from_root(read_nbt(ZLIB_FIXTURE).unwrap()).unwrap();
    assert_eq!(from_root.primary, [0, 1]);
    let created = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    assert_eq!(
        decoded_saved_root(&created.to_bytes().unwrap()),
        created.to_root()
    );
}

#[test]
fn compressed_session_edits_resize_undo_redo_and_reopen_keep_opaque_data() {
    let original = decoded_saved_root(ZLIB_FIXTURE);
    let mut session = McStructureSession::open(ZLIB_FIXTURE).unwrap();
    session
        .apply_edits_patch(&[StructureEdit {
            voxel_data: None,
            x: 1,
            y: 0,
            z: 0,
            palette_index: 0,
            layer: StructureLayer::Primary,
            block: None,
        }])
        .unwrap();
    assert_eq!(
        McStructureDocument::from_bytes(&session.write().unwrap())
            .unwrap()
            .primary,
        [0, 0]
    );
    session.undo_patch().unwrap();
    assert_eq!(
        McStructureDocument::from_bytes(&session.write().unwrap())
            .unwrap()
            .primary,
        [0, 1]
    );
    session.redo_patch().unwrap().unwrap();
    assert_eq!(
        McStructureDocument::from_bytes(&session.write().unwrap())
            .unwrap()
            .primary,
        [0, 0]
    );
    session
        .resize_snapshot(McStructureSize { x: 3, y: 1, z: 1 })
        .unwrap();
    assert_eq!(
        McStructureDocument::from_bytes(&session.write().unwrap())
            .unwrap()
            .primary,
        [0, 0, 2]
    );
    session.undo_patch().unwrap();
    assert_eq!(session.scene_header().size.x, 2);
    session.redo_patch().unwrap().unwrap();
    let bytes = session.write().unwrap();
    let reopened = McStructureDocument::from_bytes(&bytes).unwrap();
    assert_eq!(reopened.size.x, 3);
    assert_eq!(reopened.primary, [0, 0, 2]);
    assert_eq!(reopened.secondary, [1, -1, -1]);
    let saved = decoded_saved_root(&bytes);
    assert_eq!(
        saved.get("future_root_tag"),
        original.get("future_root_tag")
    );
    let saved_structure = compound(&saved, "structure").unwrap();
    let original_structure = compound(&original, "structure").unwrap();
    let mut saved_palette = compound(saved_structure, "palette").unwrap().clone();
    let default = saved_palette
        .get_mut("default")
        .unwrap()
        .as_compound_mut()
        .unwrap();
    let Some(NbtTag::List(entries)) = default.get_mut("block_palette") else {
        unreachable!()
    };
    assert_eq!(
        entries.values[2].as_compound().unwrap()["name"],
        NbtTag::String("minecraft:air".into())
    );
    entries.values.truncate(2);
    assert_eq!(
        saved_palette,
        *compound(original_structure, "palette").unwrap()
    );
    for tag in ["entities", "future_structure_tag"] {
        assert_eq!(
            saved_structure.get(tag),
            original_structure.get(tag),
            "{tag}"
        );
    }
}

#[test]
fn rejects_invalid_compression_values_versions_and_tag_types() {
    for value in [-1, 2] {
        let mut root = read_nbt(ZLIB_FIXTURE).unwrap();
        root.insert("compression".into(), NbtTag::Int(value));
        assert!(matches!(McStructureDocument::from_root(root),
                Err(StructureError::UnsupportedCompression(found)) if found == value));
    }
    let mut root = read_nbt(ZLIB_FIXTURE).unwrap();
    root.insert("compression".into(), NbtTag::Byte(1));
    assert!(matches!(
        McStructureDocument::from_root(root),
        Err(StructureError::WrongType { tag: "compression" })
    ));
    let mut root = read_nbt(ZLIB_FIXTURE).unwrap();
    root.insert("format_version".into(), NbtTag::Int(1));
    assert!(matches!(
        McStructureDocument::from_root(root),
        Err(StructureError::CompressionFormatVersion(1))
    ));
    let mut root = read_nbt(ZLIB_FIXTURE).unwrap();
    root.insert("compression".into(), NbtTag::Int(0));
    assert!(matches!(
        McStructureDocument::from_root(root),
        Err(StructureError::WrongType { tag: "structure" })
    ));
    let mut root = decoded_saved_root(ZLIB_FIXTURE);
    root.insert("compression".into(), NbtTag::Int(1));
    assert!(matches!(
        McStructureDocument::from_root(root),
        Err(StructureError::WrongType { tag: "structure" })
    ));
    let mut root = read_nbt(ZLIB_FIXTURE).unwrap();
    root.shift_remove("structure");
    assert!(matches!(
        McStructureDocument::from_root(root),
        Err(StructureError::MissingTag("structure"))
    ));
}

#[test]
fn rejects_incomplete_corrupt_and_trailing_zlib_streams() {
    let root = read_nbt(ZLIB_FIXTURE).unwrap();
    let NbtTag::ByteArray(payload) = &root["structure"] else {
        unreachable!()
    };
    let payload: Vec<u8> = payload.iter().map(|byte| *byte as u8).collect();
    for end in 0..payload.len() {
        assert!(
            matches!(
                McStructureDocument::from_root(fixture_with_payload(&payload[..end])),
                Err(StructureError::InvalidCompression(_))
            ),
            "truncated at {end}"
        );
    }
    let mut corrupt = payload.clone();
    *corrupt.last_mut().unwrap() ^= 1;
    let mut trailing = payload.clone();
    trailing.push(0);
    let mut concatenated = payload.clone();
    concatenated.extend_from_slice(&payload);
    for bytes in [corrupt, trailing, concatenated, vec![0; 8]] {
        assert!(matches!(
            McStructureDocument::from_root(fixture_with_payload(&bytes)),
            Err(StructureError::InvalidCompression(_))
        ));
    }
}

#[test]
fn rejects_invalid_inner_nbt_and_applies_structure_validation_after_inflating() {
    for invalid in [vec![], vec![3, 0, 0, 0, 0, 0, 0], vec![10, 0, 0]] {
        assert!(matches!(
            McStructureDocument::from_root(fixture_with_payload(&zlib_bytes(&invalid))),
            Err(StructureError::Nbt(_))
        ));
    }
    let root = decoded_saved_root(ZLIB_FIXTURE);
    let mut structure = compound(&root, "structure").unwrap().clone();
    structure.insert(
        "block_indices".into(),
        NbtTag::List(NbtList {
            element_type: NbtTagType::IntArray,
            values: vec![NbtTag::IntArray(vec![0]), NbtTag::IntArray(vec![-1])],
        }),
    );
    let bytes = zlib_bytes(&write_nbt(&structure).unwrap());
    assert!(matches!(
        McStructureDocument::from_root(fixture_with_payload(&bytes)),
        Err(StructureError::BlockCountMismatch { .. })
    ));
}

#[test]
fn decompression_limit_accepts_exact_size_and_rejects_one_extra_byte() {
    let bytes = zlib_bytes(&[0; 32]);
    assert_eq!(decompress_structure(&bytes, 32).unwrap().len(), 32);
    assert!(matches!(
        decompress_structure(&bytes, 31),
        Err(StructureError::DecompressedTooLarge)
    ));
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    let chunk = [0; 64 * 1024];
    for _ in 0..MAX_NBT_BYTES / chunk.len() {
        encoder.write_all(&chunk).unwrap();
    }
    encoder.write_all(&[0]).unwrap();
    let oversized = encoder.finish().unwrap();
    assert!(matches!(
        McStructureDocument::from_root(fixture_with_payload(&oversized)),
        Err(StructureError::DecompressedTooLarge)
    ));
}

fn test_block(name: &str) -> McStructureBlock {
    McStructureBlock {
        name: name.into(),
        states: IndexMap::new(),
        version: 18168865,
    }
}

#[test]
fn creates_edits_and_round_trips_opaque_tags() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 2, y: 1, z: 2 },
        McStructureBlock::air(),
    )
    .unwrap();
    document
        .set_block(
            1,
            0,
            1,
            McStructureBlock {
                name: "minecraft:stone".into(),
                states: IndexMap::new(),
                version: 1,
            },
        )
        .unwrap();
    document
        .root
        .insert("future_root_tag".into(), NbtTag::String("kept".into()));
    let bytes = document.to_bytes().unwrap();
    let loaded = McStructureDocument::from_bytes(&bytes).unwrap();
    assert_eq!(
        loaded.block(1, 0, 1).unwrap().unwrap().name,
        "minecraft:stone"
    );
    assert_eq!(
        loaded.root.get("future_root_tag"),
        Some(&NbtTag::String("kept".into()))
    );
    assert_eq!(loaded.primary.len(), 4);
    assert_eq!(loaded.secondary, vec![-1; 4]);
}

#[test]
fn accepts_minecraft_empty_entities_and_required_position_data() {
    let mut root = air_root(1);
    let structure = match root.get_mut("structure").unwrap() {
        NbtTag::Compound(value) => value,
        _ => unreachable!(),
    };
    structure.insert(
        "entities".into(),
        NbtTag::List(NbtList {
            element_type: NbtTagType::End,
            values: Vec::new(),
        }),
    );
    let palette = match structure.get_mut("palette").unwrap() {
        NbtTag::Compound(value) => value,
        _ => unreachable!(),
    };
    let default_palette = match palette.get_mut("default").unwrap() {
        NbtTag::Compound(value) => value,
        _ => unreachable!(),
    };
    let mut block_entity = IndexMap::new();
    block_entity.insert(
        "future_block_entity_data".into(),
        NbtTag::String("kept".into()),
    );
    let mut position_data = IndexMap::new();
    position_data.insert("0".into(), NbtTag::Compound(block_entity));
    default_palette.insert(
        "block_position_data".into(),
        NbtTag::Compound(position_data),
    );

    let loaded = McStructureDocument::from_root(root).unwrap();
    assert_eq!(loaded.entities.element_type, NbtTagType::End);
    let round_tripped = McStructureDocument::from_bytes(&loaded.to_bytes().unwrap()).unwrap();
    let structure = round_tripped
        .root
        .get("structure")
        .unwrap()
        .as_compound()
        .unwrap();
    let palette = structure.get("palette").unwrap().as_compound().unwrap();
    let default_palette = palette.get("default").unwrap().as_compound().unwrap();
    assert!(matches!(
        structure.get("entities"),
        Some(NbtTag::List(NbtList {
            element_type: NbtTagType::End,
            values
        })) if values.is_empty()
    ));
    assert_eq!(
        default_palette
            .get("block_position_data")
            .and_then(NbtTag::as_compound)
            .and_then(|value| value.get("0"))
            .and_then(NbtTag::as_compound)
            .and_then(|value| value.get("future_block_entity_data")),
        Some(&NbtTag::String("kept".into()))
    );
}

#[test]
fn preserves_non_empty_entities_and_unknown_palette_entry_tags() {
    let mut root = air_root(1);
    let structure = root
        .get_mut("structure")
        .and_then(NbtTag::as_compound_mut)
        .unwrap();
    structure.insert(
        "entities".into(),
        NbtTag::List(NbtList {
            element_type: NbtTagType::Compound,
            values: vec![NbtTag::Compound(IndexMap::from([(
                "future_entity_tag".into(),
                NbtTag::Long(42),
            )]))],
        }),
    );
    let default_palette = structure
        .get_mut("palette")
        .and_then(NbtTag::as_compound_mut)
        .and_then(|palette| palette.get_mut("default"))
        .and_then(NbtTag::as_compound_mut)
        .unwrap();
    default_palette
        .get_mut("block_palette")
        .and_then(NbtTag::as_list_mut)
        .and_then(|entries| entries.values.first_mut())
        .and_then(NbtTag::as_compound_mut)
        .unwrap()
        .insert("future_palette_tag".into(), NbtTag::Byte(7));

    let loaded = McStructureDocument::from_root(root).unwrap();
    let round_tripped = McStructureDocument::from_bytes(&loaded.to_bytes().unwrap()).unwrap();
    let structure = round_tripped
        .root
        .get("structure")
        .and_then(NbtTag::as_compound)
        .unwrap();
    assert_eq!(
        structure
            .get("entities")
            .and_then(NbtTag::as_list)
            .and_then(|entities| entities.values.first())
            .and_then(NbtTag::as_compound)
            .and_then(|entity| entity.get("future_entity_tag")),
        Some(&NbtTag::Long(42))
    );
    assert_eq!(
        structure
            .get("palette")
            .and_then(NbtTag::as_compound)
            .and_then(|palette| palette.get("default"))
            .and_then(NbtTag::as_compound)
            .and_then(|default| default.get("block_palette"))
            .and_then(NbtTag::as_list)
            .and_then(|entries| entries.values.first())
            .and_then(NbtTag::as_compound)
            .and_then(|entry| entry.get("future_palette_tag")),
        Some(&NbtTag::Byte(7))
    );
}

#[test]
fn reads_legacy_v1_block_index_lists_and_upgrades_on_save() {
    let mut root = air_root(2);
    root.insert("format_version".into(), NbtTag::Int(1));
    let structure = match root.get_mut("structure") {
        Some(NbtTag::Compound(value)) => value,
        _ => unreachable!(),
    };
    structure.insert(
        "block_indices".into(),
        NbtTag::List(NbtList {
            element_type: NbtTagType::List,
            values: vec![int_list_from_slice(&[0, 0]), int_list_from_slice(&[-1, -1])],
        }),
    );

    let loaded = McStructureDocument::from_root(root).unwrap();
    assert_eq!(loaded.format_version, 1);
    assert_eq!(loaded.primary, vec![0, 0]);
    assert_eq!(loaded.secondary, vec![-1, -1]);

    let saved = decoded_saved_root(&loaded.to_bytes().unwrap());
    assert_eq!(saved.get("format_version"), Some(&NbtTag::Int(2)));
    let indices = saved
        .get("structure")
        .and_then(NbtTag::as_compound)
        .and_then(|value| value.get("block_indices"))
        .and_then(NbtTag::as_list)
        .unwrap();
    assert_eq!(indices.element_type, NbtTagType::IntArray);
    assert_eq!(indices.values.len(), 1);
    assert_eq!(indices.values[0], NbtTag::IntArray(vec![0, 0]));
}

fn secondary_water() -> McStructureDocument {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    document
        .set_block_in_layer(
            0,
            0,
            0,
            test_block("minecraft:water"),
            StructureLayer::Secondary,
        )
        .unwrap();
    document
}

#[test]
fn reads_v2_int_arrays_with_optional_secondary_layer() {
    let document = secondary_water();
    let bytes = document.to_bytes().unwrap();
    let root = decoded_saved_root(&bytes);
    let indices = root
        .get("structure")
        .and_then(NbtTag::as_compound)
        .and_then(|value| value.get("block_indices"))
        .and_then(NbtTag::as_list)
        .unwrap();
    assert_eq!(indices.element_type, NbtTagType::IntArray);
    assert_eq!(indices.values.len(), 2);

    let loaded = McStructureDocument::from_bytes(&bytes).unwrap();
    assert_eq!(loaded.format_version, CURRENT_STRUCTURE_FORMAT_VERSION);
    assert_eq!(loaded.primary, vec![0]);
    assert_eq!(loaded.secondary, vec![1]);
}

fn air_root(x: u32) -> NbtCompound {
    McStructureDocument::create(McStructureSize { x, y: 1, z: 1 }, McStructureBlock::air())
        .unwrap()
        .to_root()
}

fn int_array_root(x: u32, layers: Vec<Vec<i32>>) -> NbtCompound {
    let mut root = air_root(x);
    let structure = root
        .get_mut("structure")
        .and_then(NbtTag::as_compound_mut)
        .unwrap();
    structure.insert(
        "block_indices".into(),
        NbtTag::List(NbtList {
            element_type: NbtTagType::IntArray,
            values: layers.into_iter().map(NbtTag::IntArray).collect(),
        }),
    );
    root
}

#[test]
fn reads_empty_secondary_layer_as_void() {
    // Bedrock writes an empty second `block_indices` entry when a
    // structure has no waterlogged data; this must load, not fail.
    let root = int_array_root(2, vec![vec![0, -1], vec![]]);
    let bytes = write_nbt(&root).unwrap();
    let loaded = McStructureDocument::from_bytes(&bytes).unwrap();
    assert_eq!(loaded.primary, vec![0, -1]);
    assert_eq!(loaded.secondary, vec![-1, -1]);
}

#[test]
fn reads_empty_primary_layer_as_void() {
    let root = int_array_root(2, vec![vec![]]);

    let loaded = McStructureDocument::from_root(root).unwrap();
    assert_eq!(loaded.primary, vec![-1, -1]);
    assert_eq!(loaded.secondary, vec![-1, -1]);
}

#[test]
fn reads_v1_list_layers_from_little_endian_nbt_bytes() {
    let mut root = air_root(2);
    root.insert("format_version".into(), NbtTag::Int(1));
    let structure = match root.get_mut("structure") {
        Some(NbtTag::Compound(value)) => value,
        _ => unreachable!(),
    };
    structure.insert(
        "block_indices".into(),
        NbtTag::List(NbtList {
            element_type: NbtTagType::List,
            values: vec![int_list_from_slice(&[0, -1]), int_list_from_slice(&[-1, 0])],
        }),
    );

    let bytes = write_nbt(&root).unwrap();
    let loaded = McStructureDocument::from_bytes(&bytes).unwrap();
    assert_eq!(loaded.format_version, 1);
    assert_eq!(loaded.primary, vec![0, -1]);
    assert_eq!(loaded.secondary, vec![-1, 0]);
}

#[test]
fn reads_v2_single_int_array_layer_from_little_endian_nbt_bytes() {
    let root = int_array_root(2, vec![vec![0, -1]]);

    let bytes = write_nbt(&root).unwrap();
    let loaded = McStructureDocument::from_bytes(&bytes).unwrap();
    assert_eq!(loaded.format_version, CURRENT_STRUCTURE_FORMAT_VERSION);
    assert_eq!(loaded.primary, vec![0, -1]);
    assert_eq!(loaded.secondary, vec![-1, -1]);
}

#[test]
fn reads_unwrapped_v2_numeric_array_as_primary_layer() {
    let mut root = air_root(1);
    let structure = match root.get_mut("structure") {
        Some(NbtTag::Compound(value)) => value,
        _ => unreachable!(),
    };
    structure.insert("block_indices".into(), NbtTag::IntArray(vec![0]));

    let bytes = write_nbt(&root).unwrap();
    let loaded = McStructureDocument::from_bytes(&bytes).unwrap();
    assert_eq!(loaded.primary, vec![0]);
    assert_eq!(loaded.secondary, vec![-1]);
}

#[test]
fn compact_preview_omits_redundant_transport_arrays() {
    let document = McStructureDocument::create(
        McStructureSize { x: 2, y: 1, z: 1 },
        test_block("minecraft:stone"),
    )
    .unwrap();
    let wire = document.compact_preview();
    assert_eq!(wire.primary_block_indices, vec![0, 0]);
    assert!(wire.secondary_block_indices.iter().all(|&index| index < 0));
    let encoded = serde_json::to_value(&wire).unwrap();
    assert!(encoded.get("faces").is_none());
    assert!(encoded.get("blockIndices").is_none());
    assert!(encoded.get("secondaryQuads").is_none());
    assert!(encoded.get("secondaryBlockIndices").is_none());
    assert!(encoded.get("quads").is_some());
}

#[test]
fn compact_preview_roundtrips_omitted_optional_fields() {
    let document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    let encoded = serde_json::to_value(document.compact_preview()).unwrap();
    assert!(encoded.get("secondaryPickBlocks").is_none());
    assert!(encoded.get("secondaryQuads").is_none());
    assert!(encoded.get("secondaryBlockIndices").is_none());
    assert!(encoded.get("entities").is_none());
    let decoded: StructurePreviewWire = serde_json::from_value(encoded).unwrap();
    assert!(decoded.secondary_pick_blocks.is_empty());
    assert!(decoded.secondary_quads.is_empty());
    assert!(decoded.secondary_block_indices.is_empty());
    assert!(decoded.entities.is_empty());
    assert_eq!(decoded.primary_block_indices, vec![0]);
    assert_eq!(decoded.palette[0].name, "minecraft:air");
}

#[test]
fn compact_preview_keeps_nonempty_secondary_layer() {
    let document = secondary_water();
    let encoded = serde_json::to_value(document.compact_preview()).unwrap();
    assert_eq!(
        encoded
            .get("secondaryBlockIndices")
            .and_then(serde_json::Value::as_array)
            .map(Vec::len),
        Some(1)
    );
    assert_eq!(
        encoded
            .get("secondaryQuads")
            .and_then(serde_json::Value::as_array)
            .map(Vec::len),
        Some(6)
    );
    assert_eq!(
        encoded
            .get("secondaryPickBlocks")
            .and_then(serde_json::Value::as_array)
            .map(Vec::len),
        Some(1)
    );
}

#[test]
fn reads_numeric_block_index_array_variants_without_changing_canonical_output() {
    let document = McStructureDocument::create(
        McStructureSize { x: 2, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    let variants = [
        (
            NbtTag::ByteArray(vec![0, -1]),
            NbtTag::ByteArray(vec![-1, -1]),
        ),
        (
            NbtTag::LongArray(vec![0, -1]),
            NbtTag::LongArray(vec![-1, -1]),
        ),
        (
            NbtTag::List(NbtList {
                element_type: NbtTagType::Short,
                values: vec![NbtTag::Short(0), NbtTag::Short(-1)],
            }),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Short,
                values: vec![NbtTag::Short(-1), NbtTag::Short(-1)],
            }),
        ),
    ];
    for (primary, secondary) in variants {
        let mut root = document.to_root();
        let structure = match root.get_mut("structure") {
            Some(NbtTag::Compound(value)) => value,
            _ => unreachable!(),
        };
        structure.insert("format_version".into(), NbtTag::Int(2));
        structure.insert(
            "block_indices".into(),
            NbtTag::List(NbtList {
                element_type: primary.tag_type(),
                values: vec![primary, secondary],
            }),
        );
        let loaded = McStructureDocument::from_root(root).unwrap();
        assert_eq!(loaded.primary, vec![0, -1]);
        assert_eq!(loaded.secondary, vec![-1, -1]);
        let saved = decoded_saved_root(&loaded.to_bytes().unwrap());
        let indices = saved
            .get("structure")
            .and_then(NbtTag::as_compound)
            .and_then(|value| value.get("block_indices"))
            .and_then(NbtTag::as_list)
            .unwrap();
        assert_eq!(indices.element_type, NbtTagType::IntArray);
    }
}

#[test]
fn rejects_block_index_array_values_that_overflow_i32() {
    let mut root = air_root(1);
    let structure = match root.get_mut("structure") {
        Some(NbtTag::Compound(value)) => value,
        _ => unreachable!(),
    };
    structure.insert(
        "block_indices".into(),
        NbtTag::List(NbtList {
            element_type: NbtTagType::LongArray,
            values: vec![
                NbtTag::LongArray(vec![i64::from(i32::MAX) + 1]),
                NbtTag::LongArray(vec![-1]),
            ],
        }),
    );
    assert!(matches!(
        McStructureDocument::from_root(root),
        Err(StructureError::BlockIndexOutOfRange { .. })
    ));
}

#[test]
fn rejects_missing_or_extra_v2_block_index_arrays() {
    let document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    for values in [
        Vec::new(),
        vec![
            NbtTag::IntArray(vec![0]),
            NbtTag::IntArray(vec![0]),
            NbtTag::IntArray(vec![0]),
        ],
    ] {
        let mut root = document.to_root();
        let structure = match root.get_mut("structure") {
            Some(NbtTag::Compound(value)) => value,
            _ => unreachable!(),
        };
        structure.insert(
            "block_indices".into(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::IntArray,
                values,
            }),
        );
        assert!(matches!(
            McStructureDocument::from_root(root),
            Err(StructureError::InvalidLayerCount)
        ));
    }
}

#[test]
fn rejects_v2_layers_with_different_lengths() {
    let root = int_array_root(1, vec![vec![0], vec![0, 1]]);
    assert!(matches!(
        McStructureDocument::from_root(root),
        Err(StructureError::LayerLengthMismatch)
    ));
}

#[test]
fn uses_bedrock_zyx_order_and_culls_internal_faces() {
    let document = McStructureDocument::create(
        McStructureSize { x: 2, y: 1, z: 1 },
        McStructureBlock {
            name: "minecraft:stone".into(),
            states: IndexMap::new(),
            version: 1,
        },
    )
    .unwrap();
    let preview = document.compact_preview();
    let exposed_faces: u32 = preview
        .quads
        .iter()
        .map(|quad| quad.width * quad.height)
        .sum();
    assert_eq!(exposed_faces, 10);
    assert_eq!(preview.pick_blocks.len(), 2);
    assert_eq!(preview.quads.len(), 6);
    assert!(preview.secondary_quads.is_empty());
    assert!(preview
        .quads
        .iter()
        .any(|quad| quad.direction == FaceDirection::North && quad.width == 2));
    assert_eq!(document.size.index(1, 0, 0).unwrap(), 1);
}

#[test]
fn preview_exposes_raw_primary_and_secondary_layers() {
    let mut document = secondary_water();
    document
        .apply_edits(&[StructureEdit {
            voxel_data: None,
            x: 0,
            y: 0,
            z: 0,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: None,
        }])
        .unwrap();
    let preview = document.compact_preview();
    assert_eq!(preview.primary_block_indices, vec![-1]);
    assert_eq!(preview.secondary_block_indices, vec![1]);
    assert_eq!(document.effective_block_indices(), vec![1]);
    assert_eq!(preview.pick_blocks.len(), 1);
    assert_eq!(preview.secondary_pick_blocks.len(), 1);
    assert_eq!(preview.secondary_quads.len(), 6);
}

#[test]
fn edit_minus_one_clears_a_voxel_without_changing_the_palette() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        McStructureBlock {
            name: "minecraft:stone".into(),
            states: IndexMap::new(),
            version: 1,
        },
    )
    .unwrap();
    document
        .apply_edits(&[StructureEdit {
            voxel_data: None,
            x: 0,
            y: 0,
            z: 0,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: None,
        }])
        .unwrap();
    assert!(document.block(0, 0, 0).unwrap().is_none());
    assert_eq!(document.palette.len(), 1);
}

#[test]
fn edit_can_add_a_new_palette_permutation_without_replacing_opaque_data() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    document
        .apply_edits(&[StructureEdit {
            voxel_data: None,
            x: 0,
            y: 0,
            z: 0,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: Some(McStructureBlock {
                name: "demo:glow".into(),
                states: IndexMap::from([("lit".into(), NbtTag::Byte(1))]),
                version: 18168865,
            }),
        }])
        .unwrap();
    assert_eq!(document.palette.len(), 2);
    assert_eq!(document.block(0, 0, 0).unwrap().unwrap().name, "demo:glow");
    let round_tripped = McStructureDocument::from_bytes(&document.to_bytes().unwrap()).unwrap();
    assert_eq!(round_tripped.palette[1].states["lit"], NbtTag::Byte(1));
}

#[test]
fn retained_session_edits_without_serializing_until_write() {
    let document = McStructureDocument::create(
        McStructureSize { x: 2, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
    let stone = test_block("minecraft:stone");
    session
        .apply_edits_patch(&[StructureEdit {
            voxel_data: None,
            x: 1,
            y: 0,
            z: 0,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: Some(stone),
        }])
        .unwrap();
    assert!(
        matches!(session.scene_header().primary, AdaptiveVoxelBuffer::U8(indices) if indices == [1, 2])
    );
    assert!(session.undo_patch().is_some());
    assert!(
        matches!(session.scene_header().primary, AdaptiveVoxelBuffer::U8(indices) if indices == [1, 1])
    );
    assert!(session.redo_patch().unwrap().is_some());
    let round_tripped = McStructureDocument::from_bytes(&session.write().unwrap()).unwrap();
    assert_eq!(
        round_tripped.block(1, 0, 0).unwrap().unwrap().name,
        "minecraft:stone"
    );
}

#[test]
fn retained_session_resize_preserves_voxels_and_is_undoable() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 2, y: 1, z: 2 },
        McStructureBlock::air(),
    )
    .unwrap();
    document
        .set_block(1, 0, 1, test_block("minecraft:stone"))
        .unwrap();
    let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();

    session
        .resize_snapshot(McStructureSize { x: 3, y: 2, z: 3 })
        .unwrap();
    let resized_bytes = session.write().unwrap();
    let resized = session.scene_header();
    let AdaptiveVoxelBuffer::U8(indices) = &resized.primary else {
        panic!("expected compact voxel buffer");
    };
    assert_eq!(resized.size, McStructureSize { x: 3, y: 2, z: 3 });
    assert_eq!(indices[resized.size.index(1, 0, 1).unwrap()], 2);
    assert_eq!(indices[resized.size.index(2, 1, 2).unwrap()], 1);

    assert!(session.undo_patch().is_some());
    assert_eq!(
        session.scene_header().size,
        McStructureSize { x: 2, y: 1, z: 2 }
    );
    assert!(
        matches!(session.scene_header().primary, AdaptiveVoxelBuffer::U8(indices) if indices == [1, 1, 1, 2])
    );
    assert!(session.redo_patch().unwrap().is_some());
    assert_eq!(
        session.scene_header().size,
        McStructureSize { x: 3, y: 2, z: 3 }
    );
    // Redo re-applies the resize instead of restoring a stored copy.
    assert_eq!(session.write().unwrap(), resized_bytes);
}

#[test]
fn undo_restores_the_original_value_for_duplicate_edits_in_one_batch() {
    let document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
    session
        .apply_edits_patch(&[
            StructureEdit {
                voxel_data: None,
                x: 0,
                y: 0,
                z: 0,
                palette_index: -1,
                layer: StructureLayer::Primary,
                block: Some(test_block("minecraft:stone")),
            },
            StructureEdit {
                voxel_data: None,
                x: 0,
                y: 0,
                z: 0,
                palette_index: -1,
                layer: StructureLayer::Primary,
                block: Some(test_block("minecraft:dirt")),
            },
        ])
        .unwrap();
    assert!(
        matches!(session.scene_header().primary, AdaptiveVoxelBuffer::U8(indices) if indices == [3])
    );
    session.undo_patch().unwrap();
    assert!(
        matches!(session.scene_header().primary, AdaptiveVoxelBuffer::U8(indices) if indices == [1])
    );
}

#[test]
fn block_state_json_is_plain_object_for_runtime_adapters() {
    let block = McStructureBlock {
        name: "minecraft:button".into(),
        states: IndexMap::from([
            ("open_bit".into(), NbtTag::Byte(1)),
            ("facing_direction".into(), NbtTag::Int(2)),
            ("label".into(), NbtTag::String("kept".into())),
        ]),
        version: 18168865,
    };
    let json = serde_json::to_value(&block).unwrap();
    assert_eq!(json["states"]["open_bit"], true);
    assert_eq!(json["states"]["label"], "kept");
    let decoded: McStructureBlock = serde_json::from_value(json).unwrap();
    assert_eq!(decoded.states, block.states);
}

#[test]
fn structure_scene_patch_only_rebuilds_face_adjacent_regions() {
    let document = McStructureDocument::create(
        McStructureSize {
            x: 64,
            y: 32,
            z: 32,
        },
        test_block("minecraft:stone"),
    )
    .unwrap();
    let bytes = document.to_bytes().unwrap();
    let mut session = McStructureSession::open(&bytes).unwrap();
    let snapshot = session.scene_snapshot();
    assert_eq!(snapshot.regions.len(), 2);
    assert!(matches!(snapshot.primary, AdaptiveVoxelBuffer::U8(_)));

    let patch = session
        .apply_edits_patch(&[StructureEdit {
            voxel_data: None,
            x: 31,
            y: 16,
            z: 16,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: None,
        }])
        .unwrap();
    assert_eq!(
        patch
            .regions
            .iter()
            .map(|region| region.key)
            .collect::<Vec<_>>(),
        vec![
            StructureRegionKey { x: 0, y: 0, z: 0 },
            StructureRegionKey { x: 1, y: 0, z: 0 },
        ]
    );
    assert_eq!(patch.voxels.len(), 1);
}

#[test]
fn structure_headers_and_region_batches_match_the_complete_scene() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 64, y: 1, z: 1 },
        test_block("minecraft:stone"),
    )
    .unwrap();
    document.secondary[32] = 0;
    let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
    let header = session.scene_header();
    assert!(header.regions.is_empty());
    let complete = session.scene_snapshot();
    let left = StructureRegionKey { x: 0, y: 0, z: 0 };
    let right = StructureRegionKey { x: 1, y: 0, z: 0 };
    let patch = session
        .scene_region_patch(
            header.generation,
            &[
                right,
                left,
                right,
                StructureRegionKey {
                    x: u32::MAX,
                    y: 0,
                    z: 0,
                },
            ],
        )
        .unwrap();
    assert_eq!(patch.regions, complete.regions);
    assert!(patch.regions[0].secondary_mesh.is_empty());
    assert!(!patch.regions[1].secondary_mesh.is_empty());
    assert_eq!(patch.generation, header.generation);
    assert!(patch.voxels.is_empty());
    session
        .apply_edits_patch(&[StructureEdit {
            x: 0,
            y: 0,
            z: 0,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: None,
            voxel_data: None,
        }])
        .unwrap();
    assert!(session
        .scene_region_patch(header.generation, &[left])
        .is_none());
}

#[test]
fn prepared_structure_palette_tracks_appended_models_and_secondary_air() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 2, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    document.secondary.fill(0);
    // Secondary blocks enter the effective mesh only beneath primary void;
    // explicit primary air still wins over a co-located secondary block.
    document.primary[0] = -1;
    let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
    assert!(session.scene_snapshot().regions[0]
        .secondary_mesh
        .is_empty());
    let patch = session
        .apply_edits_patch(&[StructureEdit {
            x: 0,
            y: 0,
            z: 0,
            palette_index: -1,
            layer: StructureLayer::Secondary,
            block: Some(test_block("demo:lamp")),
            voxel_data: None,
        }])
        .unwrap();
    assert_eq!(patch.palette_append.len(), 1);
    assert_eq!(patch.regions[0].mesh.model_instances.len(), 1);
    assert_eq!(patch.regions[0].secondary_mesh.model_instances.len(), 1);
    let undo = session.undo_patch().unwrap();
    assert!(undo.regions[0].mesh.is_empty());
    assert!(undo.regions[0].secondary_mesh.is_empty());
    let redo = session.redo_patch().unwrap().unwrap();
    assert_eq!(redo.regions[0].secondary_mesh.model_instances.len(), 1);
}

#[test]
fn structure_scene_patch_replaces_geometry_when_placing_and_breaking() {
    let preexisting = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        test_block("minecraft:stone"),
    )
    .unwrap();
    let mut preexisting_session =
        McStructureSession::open(&preexisting.to_bytes().unwrap()).unwrap();
    preexisting_session.scene_snapshot();
    let broken_preexisting = preexisting_session
        .apply_edits_patch(&[StructureEdit {
            voxel_data: None,
            x: 0,
            y: 0,
            z: 0,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: None,
        }])
        .unwrap();
    assert!(broken_preexisting.regions[0].mesh.is_empty());

    let document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
    session.scene_snapshot();

    let placed = session
        .apply_edits_patch(&[StructureEdit {
            voxel_data: None,
            x: 0,
            y: 0,
            z: 0,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: Some(test_block("minecraft:stone")),
        }])
        .unwrap();
    assert_eq!(placed.regions.len(), 1);
    assert_eq!(placed.regions[0].mesh.groups.len(), 6);
    assert_eq!(placed.regions[0].mesh.index_count(), 36);
    assert_eq!(placed.regions[0].pick_blocks.len(), 1);

    let broken = session
        .apply_edits_patch(&[StructureEdit {
            voxel_data: None,
            x: 0,
            y: 0,
            z: 0,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: None,
        }])
        .unwrap();
    assert_eq!(broken.regions.len(), 1);
    assert!(broken.regions[0].mesh.is_empty());
    assert!(broken.regions[0].pick_blocks.is_empty());
}

#[test]
fn region_mesh_uses_neighbor_halo_for_face_culling() {
    let document = McStructureDocument::create(
        McStructureSize {
            x: 64,
            y: 32,
            z: 32,
        },
        test_block("minecraft:stone"),
    )
    .unwrap();
    let left = document.region_preview(StructureRegionKey { x: 0, y: 0, z: 0 });
    let right = document.region_preview(StructureRegionKey { x: 1, y: 0, z: 0 });
    // Faces between the two regions are hidden: each region keeps only the
    // five exterior faces of its 32³ block.
    for region in [&left, &right] {
        assert_eq!(region.mesh.groups.len(), 5);
        assert_eq!(region.mesh.index_count(), 5 * 6);
    }
    assert!(!left
        .mesh
        .groups
        .iter()
        .any(|group| group.direction == FaceDirection::East));
    assert!(!right
        .mesh
        .groups
        .iter()
        .any(|group| group.direction == FaceDirection::West));
}

#[test]
fn regions_mesh_what_a_lookup_of_each_cell_shows() {
    let size = McStructureSize {
        x: 37,
        y: 66,
        z: 33,
    };
    let mut document = McStructureDocument::create(size, test_block("minecraft:stone")).unwrap();
    for name in ["air", "glass", "oak_fence", "red_flower", "dirt", "water"] {
        document
            .palette
            .push(test_block(&format!("minecraft:{name}")));
    }
    let mut seed = 7u32;
    let mut random = |count: u32| {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (seed >> 16) % count
    };
    for index in 0..document.primary.len() {
        // Also no block and an index behind the palette.
        document.primary[index] = if random(3) == 0 {
            0
        } else {
            random(9) as i32 - 1
        };
        document.secondary[index] = if random(4) == 0 {
            random(9) as i32 - 1
        } else {
            -1
        };
    }
    let axis = STRUCTURE_RENDER_REGION_AXIS;
    let limit = [size.x, size.y, size.z];
    for key in super::meshing::all_structure_region_keys(size) {
        let scene = document.region_preview(key);
        let min = [key.x, key.y, key.z].map(|value| (value * axis) as i32);
        let max = [0, 1, 2].map(|at| (min[at] + axis as i32).min(limit[at] as i32));
        for (secondary, mesh, picks) in [
            (false, &scene.mesh, &scene.pick_blocks),
            (true, &scene.secondary_mesh, &scene.secondary_pick_blocks),
        ] {
            let lookup = |x: i32, y: i32, z: i32| {
                let inside = [x, y, z]
                    .iter()
                    .zip(limit)
                    .all(|(&at, limit)| at >= 0 && (at as u32) < limit);
                if !inside {
                    return None;
                }
                let index = ((x as u32 * size.y + y as u32) * size.z + z as u32) as usize;
                let (first, second) = (document.primary[index], document.secondary[index]);
                let shown = if !secondary && first >= 0 {
                    first
                } else {
                    second
                };
                let block = document.palette.get(usize::try_from(shown).ok()?)?;
                (!block.is_air()).then_some(shown as u32)
            };
            let mut expected = Vec::new();
            let expected_mesh =
                crate::mesh_dense_region(&lookup, &document.palette, min, max, |cell, block| {
                    expected.push((cell.map(|value| value as u32), block));
                })
                .unwrap();
            assert_eq!(*mesh, expected_mesh, "{key:?}");
            let picks: Vec<_> = picks
                .iter()
                .map(|pick| ([pick.x, pick.y, pick.z], pick.palette_index))
                .collect();
            assert_eq!(picks, expected, "{key:?}");
        }
    }
}

#[test]
fn translucent_neighbors_preserve_the_opaque_face_and_cull_matching_glass() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 2, y: 1, z: 1 },
        test_block("minecraft:stone"),
    )
    .unwrap();
    document
        .set_block(1, 0, 0, test_block("minecraft:glass"))
        .unwrap();
    let preview = document.compact_preview();
    assert!(preview
        .quads
        .iter()
        .any(|quad| { quad.x == 0 && quad.direction == FaceDirection::East }));
    assert!(!preview
        .quads
        .iter()
        .any(|quad| { quad.x == 1 && quad.direction == FaceDirection::West }));

    document
        .set_block(0, 0, 0, test_block("minecraft:glass"))
        .unwrap();
    let preview = document.compact_preview();
    assert!(!preview.quads.iter().any(|quad| {
        (quad.x == 0 && quad.direction == FaceDirection::East)
            || (quad.x == 1 && quad.direction == FaceDirection::West)
    }));
}

#[test]
fn uniform_model_picks_preserve_hidden_cells_and_numeric_order() {
    let size = McStructureSize { x: 3, y: 3, z: 3 };
    let indices = vec![0; 27];
    for (name, expected_quads, expected_picks) in [
        ("minecraft:stone", 6, 26),
        ("demo:custom_stairs", 6, 27),
        ("minecraft:oak_slab", 0, 27),
        ("minecraft:light_block", 0, 0),
    ] {
        let palette = [McStructureBlock {
            name: name.into(),
            states: Default::default(),
            version: 0,
        }];
        let (quads, picks) = compact_quads_with_picks(&indices, size, &palette);
        assert_eq!(quads.len(), expected_quads, "{name}");
        assert_eq!(picks.len(), expected_picks, "{name}");
        assert!(picks
            .windows(2)
            .all(|pair| (pair[0].y, pair[0].z, pair[0].x) < (pair[1].y, pair[1].z, pair[1].x)));
        assert_eq!(
            picks
                .iter()
                .any(|pick| [pick.x, pick.y, pick.z] == [1, 1, 1]),
            expected_picks == 27
        );
    }
}

/// `from_bytes` reads `block_indices` in place; `from_root` reads the owned
/// tree. Both must agree on every layer shape, valid or not.
#[test]
fn in_place_layers_read_as_the_owned_tree_does() {
    use super::int_list_from_slice as int_list;
    let list = |element_type, values| {
        NbtTag::List(NbtList {
            element_type,
            values,
        })
    };
    let full = [0, -1, 0, 0, -1, 0, 0, 0];
    let layers = [
        (
            "v1 int lists",
            1,
            list(NbtTagType::List, vec![int_list(&full), int_list(&[])]),
        ),
        (
            "v1 one layer",
            1,
            list(NbtTagType::List, vec![int_list(&full)]),
        ),
        (
            "v2 arrays",
            2,
            list(NbtTagType::IntArray, vec![NbtTag::IntArray(full.to_vec())]),
        ),
        (
            "v2 secondary",
            2,
            list(
                NbtTagType::IntArray,
                vec![
                    NbtTag::IntArray(full.to_vec()),
                    NbtTag::IntArray(vec![-1; 8]),
                ],
            ),
        ),
        ("v2 bare array", 2, NbtTag::IntArray(full.to_vec())),
        ("v1 bare array", 1, NbtTag::IntArray(full.to_vec())),
        (
            "byte and long arrays",
            2,
            list(
                NbtTagType::LongArray,
                vec![
                    NbtTag::LongArray(vec![0; 8]),
                    NbtTag::LongArray(vec![1 << 40; 8]),
                ],
            ),
        ),
        ("bytes", 2, NbtTag::ByteArray(vec![0; 8])),
        (
            "short and long lists",
            1,
            list(
                NbtTagType::List,
                vec![
                    list(NbtTagType::Short, vec![NbtTag::Short(0); 8]),
                    list(NbtTagType::Long, vec![NbtTag::Long(0); 8]),
                ],
            ),
        ),
        (
            "float list",
            1,
            list(
                NbtTagType::List,
                vec![
                    list(NbtTagType::Float, vec![NbtTag::Float(0.0); 8]),
                    int_list(&[]),
                ],
            ),
        ),
        (
            "empty float list",
            1,
            list(
                NbtTagType::List,
                vec![list(NbtTagType::Float, Vec::new()), int_list(&[])],
            ),
        ),
        ("plain ints", 2, int_list(&[0, 0])),
        (
            "strings",
            2,
            list(NbtTagType::String, vec![NbtTag::String("x".into())]),
        ),
        ("empty", 2, list(NbtTagType::End, Vec::new())),
        (
            "three layers",
            2,
            list(NbtTagType::List, vec![int_list(&full); 3]),
        ),
        (
            "wrong length",
            1,
            list(NbtTagType::List, vec![int_list(&[0; 3]), int_list(&[])]),
        ),
        ("text", 2, NbtTag::String("layers".into())),
    ];
    for (name, format_version, layers) in layers {
        let mut root = read_nbt(include_bytes!(
            "../../tests/fixtures/uncompressed_structure.mcstructure"
        ))
        .unwrap();
        root.insert("format_version".into(), NbtTag::Int(format_version));
        root.insert("size".into(), super::int_list([2; 3]));
        let structure = root
            .get_mut("structure")
            .unwrap()
            .as_compound_mut()
            .unwrap();
        structure.insert("block_indices".into(), layers);
        let bytes = write_nbt(&root).unwrap();
        let in_place = McStructureDocument::from_bytes(&bytes);
        let owned = McStructureDocument::from_root(root);
        match (in_place, owned) {
            (Ok(in_place), Ok(owned)) => assert_eq!(
                in_place.to_bytes().unwrap(),
                owned.to_bytes().unwrap(),
                "{name}"
            ),
            (Err(in_place), Err(owned)) => {
                assert_eq!(in_place.to_string(), owned.to_string(), "{name}")
            }
            (in_place, owned) => panic!("{name}: in place {in_place:?}, owned {owned:?}"),
        }
    }
}

/// The pre-packing greedy mesher, kept verbatim as a differential oracle for
/// the bit-packed, slice-skipping `compact_quads_internal` general path.
fn reference_compact_quads(
    block_indices: &[i32],
    size: McStructureSize,
    palette: &[McStructureBlock],
) -> (Vec<StructureQuad>, Vec<StructurePickBlock>) {
    let shapes = palette_shapes(palette);
    let model_candidates = crate::block_shape::palette_model_candidates(palette, &shapes);
    let mut picked = vec![false; block_indices.len()];
    let mut quads = Vec::new();
    for direction in [
        FaceDirection::West,
        FaceDirection::East,
        FaceDirection::Down,
        FaceDirection::Up,
        FaceDirection::North,
        FaceDirection::South,
    ] {
        let (fixed_len, u_len, v_len) = match direction {
            FaceDirection::West | FaceDirection::East => (size.x, size.y, size.z),
            FaceDirection::Down | FaceDirection::Up => (size.y, size.x, size.z),
            FaceDirection::North | FaceDirection::South => (size.z, size.x, size.y),
        };
        let coordinates = |fixed: u32, u: u32, v: u32| match direction {
            FaceDirection::West | FaceDirection::East => (fixed, u, v),
            FaceDirection::Down | FaceDirection::Up => (u, fixed, v),
            FaceDirection::North | FaceDirection::South => (u, v, fixed),
        };
        let mut mask = vec![-1; (u_len * v_len) as usize];
        for fixed in 0..fixed_len {
            mask.fill(-1);
            for u in 0..u_len {
                for v in 0..v_len {
                    let (x, y, z) = coordinates(fixed, u, v);
                    let index = ((x * size.y + y) * size.z + z) as usize;
                    let palette_index = block_indices[index];
                    if palette_index < 0 {
                        continue;
                    }
                    if model_candidates[palette_index as usize] {
                        picked[index] = true;
                    }
                    if !shapes[palette_index as usize].is_cube()
                        || !face_is_exposed_with(
                            block_indices,
                            size,
                            palette,
                            &shapes,
                            (x, y, z),
                            direction,
                        )
                    {
                        continue;
                    }
                    picked[index] = true;
                    mask[(u * v_len + v) as usize] = palette_index;
                }
            }
            for u in 0..u_len {
                for v in 0..v_len {
                    let palette_index = mask[(u * v_len + v) as usize];
                    if palette_index < 0 {
                        continue;
                    }
                    let mut height = 1;
                    while v + height < v_len
                        && mask[(u * v_len + v + height) as usize] == palette_index
                    {
                        height += 1;
                    }
                    let mut width = 1;
                    'extend: while u + width < u_len {
                        for offset in 0..height {
                            if mask[((u + width) * v_len + v + offset) as usize] != palette_index {
                                break 'extend;
                            }
                        }
                        width += 1;
                    }
                    for du in 0..width {
                        for dv in 0..height {
                            mask[((u + du) * v_len + v + dv) as usize] = -1;
                        }
                    }
                    let (x, y, z) = coordinates(fixed, u, v);
                    quads.push(StructureQuad {
                        x,
                        y,
                        z,
                        width,
                        height,
                        palette_index: palette_index as u32,
                        direction,
                    });
                }
            }
        }
    }
    let mut picks = Vec::new();
    for y in 0..size.y {
        for z in 0..size.z {
            for x in 0..size.x {
                let index = ((x * size.y + y) * size.z + z) as usize;
                if picked[index] && block_indices[index] >= 0 {
                    picks.push(StructurePickBlock {
                        x,
                        y,
                        z,
                        palette_index: block_indices[index] as u32,
                    });
                }
            }
        }
    }
    (quads, picks)
}

#[test]
fn packed_greedy_mesher_matches_reference_on_mixed_grids() {
    let glass = test_block("minecraft:glass");
    let mut lit_glass = test_block("minecraft:glass");
    lit_glass.version += 1;
    // 0 stone, 1 dirt (opaque); 2 glass, 3 duplicate glass, 4 differing glass,
    // 5 stained glass (transparent cubes); 6 slab and 7 custom cube (models);
    // 8 air.
    let palette = [
        test_block("minecraft:stone"),
        test_block("minecraft:dirt"),
        glass.clone(),
        glass,
        lit_glass,
        test_block("minecraft:red_stained_glass"),
        test_block("minecraft:oak_slab"),
        test_block("demo:custom_stairs"),
        test_block("minecraft:air"),
    ];
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    let mut next = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    // Choice sets bias grids toward all-air, all-model, all-opaque, single
    // transparent material, and fully mixed content.
    let choice_sets: [&[i32]; 6] = [
        &[-1, 8],
        &[-1, 6, 7, 8],
        &[0, 1],
        &[0, 0, 0, 0, 1, -1],
        &[2, 3, 2, -1, 8],
        &[-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, -7, i32::MIN],
    ];
    let sizes = [
        (1, 1, 1),
        (1, 1, 5),
        (1, 6, 1),
        (7, 1, 1),
        (2, 2, 2),
        (3, 4, 5),
        (5, 3, 4),
        (4, 5, 3),
        (8, 2, 9),
        (6, 6, 6),
    ];
    let mut cases = 0;
    for &(x, y, z) in &sizes {
        let size = McStructureSize { x, y, z };
        let len = (x * y * z) as usize;
        for choices in choice_sets {
            for _ in 0..24 {
                let indices: Vec<i32> = (0..len)
                    .map(|_| choices[(next() % choices.len() as u64) as usize])
                    .collect();
                // Uniform layers take a separate shortcut with its own tests.
                if indices.iter().all(|&index| index == indices[0]) {
                    continue;
                }
                let expected = reference_compact_quads(&indices, size, &palette);
                let actual = compact_quads_with_picks(&indices, size, &palette);
                assert_eq!(actual, expected, "{size:?} {indices:?}");
                assert_eq!(
                    compact_quads(&indices, size, &palette),
                    expected.0,
                    "{size:?} {indices:?}"
                );
                cases += 1;
            }
        }
    }
    assert!(cases > 1000, "{cases}");
}

/// Bedrock saves a structure that captured only entities (a dropped item)
/// with empty `block_indices` layers and an empty `palette` compound.
#[test]
fn opens_entity_only_structures_without_a_block_palette() {
    let mut root = air_root(1);
    let structure = match root.get_mut("structure").unwrap() {
        NbtTag::Compound(value) => value,
        _ => unreachable!(),
    };
    let empty = NbtTag::List(NbtList {
        element_type: NbtTagType::End,
        values: Vec::new(),
    });
    structure.insert(
        "block_indices".into(),
        NbtTag::List(NbtList {
            element_type: NbtTagType::List,
            values: vec![empty.clone(), empty],
        }),
    );
    structure.insert("palette".into(), NbtTag::Compound(IndexMap::new()));
    root.insert("format_version".into(), NbtTag::Int(1));

    let loaded = McStructureDocument::from_root(root).unwrap();
    assert!(loaded.palette.is_empty());
    assert_eq!(loaded.primary, [-1]);
    assert_eq!(loaded.block(0, 0, 0).unwrap(), None);
    let round_tripped = McStructureDocument::from_bytes(&loaded.to_bytes().unwrap()).unwrap();
    assert!(round_tripped.palette.is_empty());
    McStructureSession::open(&loaded.to_bytes().unwrap()).unwrap();

    let mut missing = loaded.to_root();
    let structure = match missing.get_mut("structure").unwrap() {
        NbtTag::Compound(value) => value,
        _ => unreachable!(),
    };
    let mut palette = IndexMap::new();
    palette.insert("other".into(), NbtTag::Compound(IndexMap::new()));
    structure.insert("palette".into(), NbtTag::Compound(palette));
    assert!(matches!(
        McStructureDocument::from_root(missing),
        Err(StructureError::MissingDefaultPalette)
    ));
}

#[test]
fn jigsaw_patch_preserves_flat_connector_aliases_and_priorities() {
    for (key, value) in [
        ("target_name", NbtTag::String("demo:door".into())),
        ("joint_type", NbtTag::String("aligned".into())),
        ("joint", NbtTag::String("aligned".into())),
        ("placement_priority", NbtTag::Int(7)),
        ("selection_priority", NbtTag::Int(3)),
    ] {
        let mut document = McStructureDocument::create(
            McStructureSize { x: 1, y: 1, z: 1 },
            test_block("minecraft:jigsaw"),
        )
        .unwrap();
        let mut entry = &mut document.root;
        for path in [
            "structure",
            "palette",
            "default",
            "block_position_data",
            "0",
        ] {
            entry = child_compound(entry, path);
        }
        entry.insert(key.into(), value);
        let mut expected = document.jigsaws();
        expected[0].name = "demo:entry".into();
        document
            .patch_jigsaw(
                0,
                0,
                0,
                &salp_protocol::JigsawConnectorPatch {
                    name: Some("demo:entry".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(document.jigsaws(), expected, "{key}");
    }
}

#[test]
fn jigsaw_secondary_orientation_survives_save_undo_and_redo() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        test_block("minecraft:jigsaw"),
    )
    .unwrap();
    document.primary[0] = -1;
    document.secondary[0] = 0;
    document.palette_raw[0].insert("future_palette_tag".into(), NbtTag::Byte(7));
    let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
    session
        .apply_batch_patch(
            &[],
            &[StructureConnectorEdit {
                x: 0,
                y: 0,
                z: 0,
                patch: salp_protocol::JigsawConnectorPatch {
                    facing: Some(FaceDirection::Up),
                    rotation: Some(2),
                    ..Default::default()
                },
            }],
        )
        .unwrap();
    let saved = McStructureDocument::from_bytes(&session.write().unwrap()).unwrap();
    assert_eq!(saved.primary, [-1]);
    assert_eq!(saved.jigsaws()[0].facing, FaceDirection::Up);
    assert_eq!(saved.jigsaws()[0].rotation, 2);
    assert_eq!(
        saved.palette_raw[saved.secondary[0] as usize].get("future_palette_tag"),
        Some(&NbtTag::Byte(7))
    );
    session.undo_patch().unwrap();
    let undone = McStructureDocument::from_bytes(&session.write().unwrap()).unwrap();
    assert_eq!(undone.jigsaws(), document.jigsaws());
    session.redo_patch().unwrap().unwrap();
    let redone = McStructureDocument::from_bytes(&session.write().unwrap()).unwrap();
    assert_eq!(redone.jigsaws(), saved.jigsaws());
}

#[test]
fn jigsaw_quoted_final_states_remain_strings() {
    let block = parse_block_state_spec(r#"demo:panel["demo:mode"="01",a='true',b=1,c=false]"#);
    assert_eq!(block.states["demo:mode"], NbtTag::String("01".into()));
    assert_eq!(block.states["a"], NbtTag::String("true".into()));
    assert_eq!(block.states["b"], NbtTag::Int(1));
    assert_eq!(block.states["c"], NbtTag::Byte(0));
}

#[test]
fn compact_preview_excludes_invisible_light_blocks_from_both_pick_lists() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        test_block("minecraft:light_block"),
    )
    .unwrap();
    document.secondary[0] = 0;
    let preview = document.compact_preview();
    assert!(preview.quads.is_empty() && preview.secondary_quads.is_empty());
    assert!(preview.pick_blocks.is_empty() && preview.secondary_pick_blocks.is_empty());
}

#[test]
fn maximum_volume_round_trips_with_secondary_block() {
    let mut document = McStructureDocument::create(
        McStructureSize {
            x: 256,
            y: 256,
            z: 256,
        },
        McStructureBlock::air(),
    )
    .unwrap();
    document
        .set_block_in_layer(
            0,
            0,
            0,
            test_block("minecraft:water"),
            StructureLayer::Secondary,
        )
        .unwrap();
    let bytes = document.to_bytes().unwrap();
    let reopened = McStructureDocument::from_bytes(&bytes).unwrap();
    assert_eq!(reopened.size, document.size);
    assert_eq!(reopened.palette, document.palette);
    assert_eq!(reopened.primary, document.primary);
    assert_eq!(reopened.secondary, document.secondary);
}

#[test]
fn painting_over_a_paste_in_one_batch_clears_the_pasted_position_data() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        test_block("minecraft:stone"),
    )
    .unwrap();
    let paste = StructureEdit {
        x: 0,
        y: 0,
        z: 0,
        layer: StructureLayer::Primary,
        palette_index: -1,
        block: Some(test_block("minecraft:chest")),
        voxel_data: Some(crate::VoxelCellData {
            position_data: Some(
                write_nbt(&NbtCompound::from_iter([(
                    "id".into(),
                    NbtTag::String("Chest".into()),
                )]))
                .unwrap(),
            ),
            ..Default::default()
        }),
    };
    let paint = StructureEdit {
        palette_index: 0,
        block: None,
        voxel_data: None,
        ..paste.clone()
    };
    document.apply_edits(&[paste, paint]).unwrap();
    assert!(document
        .position_data()
        .is_none_or(|data| !data.contains_key("0")));
}

#[test]
fn jigsaw_permutations_preserve_float_bits_and_reuse_identical_opaque_data() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        test_block("minecraft:jigsaw"),
    )
    .unwrap();
    document.primary[0] = -1;
    document.secondary[0] = 0;
    let patch = salp_protocol::JigsawConnectorPatch {
        facing: Some(FaceDirection::Up),
        ..Default::default()
    };
    document.palette_raw[0].insert("extra".into(), NbtTag::Float(0.0));
    document.patch_jigsaw(0, 0, 0, &patch).unwrap();
    let positive = document.secondary[0];
    document.secondary[0] = 0;
    document.palette_raw[0].insert("extra".into(), NbtTag::Float(-0.0));
    document.patch_jigsaw(0, 0, 0, &patch).unwrap();
    assert_ne!(document.secondary[0], positive);
    document.secondary[0] = 0;
    document.palette_raw[0].insert("extra".into(), NbtTag::Float(f32::NAN));
    document.patch_jigsaw(0, 0, 0, &patch).unwrap();
    let with_nan = document.secondary[0];
    document.patch_jigsaw(0, 0, 0, &patch).unwrap();
    assert_eq!(document.secondary[0], with_nan);
}

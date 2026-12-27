//! Lossless structure NBT and bounded compression.

use super::*;
use std::io::Write;

impl McStructureDocument {
    /// Read a document. The voxel layers, by far its largest part, are read
    /// in place from the parsed bytes; only the rest becomes the owned root.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, StructureError> {
        let document = NbtDocument::parse(bytes)?;
        let root = document.root();
        let layers = root
            .get("structure")
            .filter(|structure| structure.tag_type() == NbtTagType::Compound)
            .and_then(|structure| structure.get("block_indices"));
        let Some(layers) = layers else {
            return Self::from_root(root.to_compound().expect("NBT roots are compounds"));
        };
        let format_version = root
            .get("format_version")
            .filter(|value| value.tag_type() == NbtTagType::Int)
            .and_then(NbtNode::as_i32_coerced)
            .unwrap_or(0);
        let decoded = decode_layer_node(layers, format_version);
        let root = root
            .to_compound_without(layers, NbtTag::Byte(0))
            .expect("NBT roots are compounds");
        Self::from_root_with(root, Some(decoded))
    }

    /// Serialize version 2 with a zlib-compressed `structure` byte array and
    /// uncompressed root metadata, upgrading legacy documents on save.
    pub fn to_bytes(&self) -> Result<Vec<u8>, StructureError> {
        let mut root = self.to_root();
        let structure = compound(&root, "structure")?;
        let bytes = write_nbt(structure)?;
        // Level 3 deflates about four times faster than the default level 6
        // for 5–7% larger structures; saves stay interactive for large builds.
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::new(3));
        encoder
            .write_all(&bytes)
            .map_err(StructureError::CompressionIo)?;
        let compressed = encoder.finish().map_err(StructureError::CompressionIo)?;
        root.insert("compression".into(), NbtTag::Int(1));
        root.insert(
            "structure".into(),
            NbtTag::ByteArray(compressed.into_iter().map(|byte| byte as i8).collect()),
        );
        Ok(write_nbt(&root)?)
    }

    pub fn from_root(root: NbtCompound) -> Result<Self, StructureError> {
        Self::from_root_with(root, None)
    }

    /// [`Self::from_root`] whose `block_indices` was already decoded from a
    /// document (its place in the root holds a placeholder). The decode result
    /// is reported where the owned path would have decoded it, so errors
    /// keep their order.
    fn from_root_with(
        mut root: NbtCompound,
        mut decoded: Option<DecodedLayers>,
    ) -> Result<Self, StructureError> {
        let format_version = match root.get("format_version") {
            Some(NbtTag::Int(value)) => *value,
            None => return Err(StructureError::MissingTag("format_version")),
            Some(_) => {
                return Err(StructureError::WrongType {
                    tag: "format_version",
                });
            }
        };
        if !(1..=CURRENT_STRUCTURE_FORMAT_VERSION).contains(&format_version) {
            return Err(StructureError::InvalidFormatVersion(format_version));
        }
        match root.get("compression") {
            None | Some(NbtTag::Int(0)) => {}
            Some(NbtTag::Int(1)) => {
                if format_version != CURRENT_STRUCTURE_FORMAT_VERSION {
                    return Err(StructureError::CompressionFormatVersion(format_version));
                }
                let compressed = match root.shift_remove("structure") {
                    Some(NbtTag::ByteArray(bytes)) => bytes,
                    None => return Err(StructureError::MissingTag("structure")),
                    Some(_) => return Err(StructureError::WrongType { tag: "structure" }),
                };
                let bytes: Vec<u8> = compressed.into_iter().map(|byte| byte as u8).collect();
                let inflated = decompress_structure(&bytes, MAX_NBT_BYTES)?;
                let document = NbtDocument::parse(&inflated)?;
                let inner = document.root();
                let structure = match inner.get("block_indices") {
                    Some(layers) => {
                        decoded = Some(decode_layer_node(layers, format_version));
                        inner.to_compound_without(layers, NbtTag::Byte(0))
                    }
                    None => inner.to_compound(),
                }
                .expect("NBT roots are compounds");
                root.insert("structure".into(), NbtTag::Compound(structure));
            }
            Some(NbtTag::Int(value)) => {
                return Err(StructureError::UnsupportedCompression(*value));
            }
            Some(_) => return Err(StructureError::WrongType { tag: "compression" }),
        }
        // The retained root is an ordinary NBT DOM. Never leave a compression
        // marker referring to bytes that have already been decoded.
        root.insert("compression".into(), NbtTag::Int(0));
        let size = parse_size(root.get("size"))?;
        // The voxel layers live in `primary`/`secondary` only; `to_root`
        // writes them back at their original position on save.
        let (block_indices_position, block_indices) = root
            .get_mut("structure")
            .and_then(NbtTag::as_compound_mut)
            .and_then(|structure| structure.shift_remove_full("block_indices"))
            .map_or((None, None), |(position, _, value)| {
                (Some(position), Some(value))
            });
        let structure = compound(&root, "structure")?;
        let expected = size.block_count()?;
        let (primary, secondary) = match decoded {
            Some(decoded) => finish_layers(decoded?, expected)?,
            None => parse_layers(block_indices, expected, format_version)?,
        };
        let palette = compound(structure, "palette")?;
        // Bedrock saves a structure without blocks (only entities) with an
        // empty `palette` compound; `validate_indices` keeps every voxel void.
        let raw_palette: &[NbtTag] = match palette.get("default") {
            Some(NbtTag::Compound(default_palette)) => list(default_palette, "block_palette")?,
            Some(_) => return Err(StructureError::MissingDefaultPalette),
            None if palette.is_empty() => &[],
            None => return Err(StructureError::MissingDefaultPalette),
        };
        let mut entries = Vec::with_capacity(raw_palette.len());
        let mut palette_raw = Vec::with_capacity(raw_palette.len());
        for (index, value) in raw_palette.iter().enumerate() {
            entries.push(McStructureBlock::from_nbt(index, value)?);
            palette_raw.push(
                value
                    .as_compound()
                    .cloned()
                    .ok_or(StructureError::InvalidPaletteEntry { index })?,
            );
        }
        validate_indices(&primary, entries.len())?;
        validate_indices(&secondary, entries.len())?;
        let entities = match structure.get("entities") {
            Some(NbtTag::List(value))
                if value.element_type == NbtTagType::Compound
                    || (value.element_type == NbtTagType::End && value.values.is_empty()) =>
            {
                // Empty NBT lists emitted by Minecraft and common Bedrock
                // tooling use TAG_End as their element type. Non-empty lists
                // still cannot use End (the NBT reader rejects those), while
                // empty End lists are valid and must round-trip unchanged.
                value.clone()
            }
            Some(NbtTag::List(_)) | Some(_) => {
                return Err(StructureError::WrongType { tag: "entities" });
            }
            None => return Err(StructureError::MissingTag("entities")),
        };
        let structure_world_origin = parse_origin(root.get("structure_world_origin"))?;
        Ok(Self {
            format_version,
            size,
            palette: entries,
            primary,
            secondary,
            entities,
            structure_world_origin,
            root,
            palette_raw,
            block_indices_position,
        })
    }

    /// Build an uncompressed logical root; compression belongs to `to_bytes`.
    pub fn to_root(&self) -> NbtCompound {
        let mut root = self.root.clone();
        root.insert("compression".into(), NbtTag::Int(0));
        // Bedrock upgrades version-1 structures to the compact version-2
        // representation when they are saved. Version 2 stores each layer
        // as an IntArray and permits the all-void secondary layer to be
        // omitted.
        root.insert(
            "format_version".into(),
            NbtTag::Int(CURRENT_STRUCTURE_FORMAT_VERSION),
        );
        root.insert(
            "size".into(),
            int_list([self.size.x as i32, self.size.y as i32, self.size.z as i32]),
        );
        root.insert(
            "structure_world_origin".into(),
            int_list(self.structure_world_origin),
        );
        let mut structure = root
            .shift_remove("structure")
            .and_then(|value| value.as_compound().cloned())
            .unwrap_or_default();
        let position = self
            .block_indices_position
            .unwrap_or(structure.len())
            .min(structure.len());
        structure.shift_insert(
            position,
            "block_indices".into(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::IntArray,
                values: if self.secondary.iter().all(|&index| index < 0) {
                    vec![NbtTag::IntArray(self.primary.clone())]
                } else {
                    vec![
                        NbtTag::IntArray(self.primary.clone()),
                        NbtTag::IntArray(self.secondary.clone()),
                    ]
                },
            }),
        );
        structure.insert("entities".into(), NbtTag::List(self.entities.clone()));
        let mut palette = structure
            .shift_remove("palette")
            .and_then(|value| value.as_compound().cloned())
            .unwrap_or_default();
        let mut default_palette = palette
            .shift_remove("default")
            .and_then(|value| value.as_compound().cloned())
            .unwrap_or_default();
        let entries = self
            .palette
            .iter()
            .enumerate()
            .map(|(index, entry)| {
                entry.to_nbt(self.palette_raw.get(index).cloned().unwrap_or_default())
            })
            .collect();
        default_palette.insert(
            "block_palette".into(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Compound,
                values: entries,
            }),
        );
        // Minecraft writes this required compound even when the structure has
        // no block entities or queued ticks. Keep an authored value intact,
        // but make newly-created structures valid when none existed yet.
        default_palette
            .entry("block_position_data".into())
            .or_insert_with(|| NbtTag::Compound(IndexMap::new()));
        palette.insert("default".into(), NbtTag::Compound(default_palette));
        structure.insert("palette".into(), NbtTag::Compound(palette));
        root.insert("structure".into(), NbtTag::Compound(structure));
        root
    }
}

/// The inflated `structure` compound of a compressed structure file
/// (`compression: 1`, as Salp saves them) as NBT bytes, for readers that
/// walk the parsed root in place. `None` for an uncompressed file.
pub fn inflate_structure_payload(root: NbtNode<'_, '_>) -> Result<Option<Vec<u8>>, StructureError> {
    if root.get("compression").and_then(NbtNode::as_i32_coerced) != Some(1) {
        return Ok(None);
    }
    let payload = root
        .get("structure")
        .filter(|node| node.tag_type() == NbtTagType::ByteArray)
        .and_then(NbtNode::numbers)
        .ok_or(StructureError::WrongType { tag: "structure" })?;
    decompress_structure(payload.bytes(), MAX_NBT_BYTES).map(Some)
}

pub(super) fn decompress_structure(bytes: &[u8], limit: usize) -> Result<Vec<u8>, StructureError> {
    let mut decoder = flate2::Decompress::new(true);
    let mut output = Vec::new();
    let mut buffer = [0; 16 * 1024];
    loop {
        let input_before = decoder.total_in();
        let output_before = decoder.total_out();
        // Decode at most one byte beyond the limit, and reject it before
        // extending the retained buffer. This also detects oversized output
        // when the compressed input is very small.
        let remaining = limit - output.len();
        let capacity = remaining.saturating_add(1).min(buffer.len());
        let status = decoder
            .decompress(
                &bytes[input_before as usize..],
                &mut buffer[..capacity],
                flate2::FlushDecompress::None,
            )
            .map_err(|error| StructureError::InvalidCompression(error.to_string()))?;
        let written = (decoder.total_out() - output_before) as usize;
        if written > remaining {
            return Err(StructureError::DecompressedTooLarge);
        }
        output.extend_from_slice(&buffer[..written]);
        if status == flate2::Status::StreamEnd {
            if decoder.total_in() as usize != bytes.len() {
                return Err(StructureError::InvalidCompression(
                    "trailing data after the zlib stream".into(),
                ));
            }
            return Ok(output);
        }
        if decoder.total_in() == input_before && written == 0 {
            return Err(StructureError::InvalidCompression(
                "incomplete zlib stream".into(),
            ));
        }
    }
}

pub(super) fn compound<'a>(
    value: &'a NbtCompound,
    key: &'static str,
) -> Result<&'a NbtCompound, StructureError> {
    match value.get(key) {
        Some(NbtTag::Compound(value)) => Ok(value),
        None => Err(StructureError::MissingTag(key)),
        Some(_) => Err(StructureError::WrongType { tag: key }),
    }
}

fn list<'a>(value: &'a NbtCompound, key: &'static str) -> Result<&'a [NbtTag], StructureError> {
    match value.get(key) {
        Some(NbtTag::List(value)) => Ok(&value.values),
        None => Err(StructureError::MissingTag(key)),
        Some(_) => Err(StructureError::WrongType { tag: key }),
    }
}

pub(super) fn parse_size(value: Option<&NbtTag>) -> Result<McStructureSize, StructureError> {
    let values = match value {
        Some(NbtTag::List(value)) if value.element_type == NbtTagType::Int => &value.values,
        None => return Err(StructureError::MissingTag("size")),
        Some(_) => return Err(StructureError::WrongType { tag: "size" }),
    };
    if values.len() != 3 {
        return Err(StructureError::InvalidDimensions);
    }
    let values = values
        .iter()
        .map(|value| match value {
            NbtTag::Int(value) if *value > 0 => Ok(*value as u32),
            _ => Err(StructureError::InvalidDimensions),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let size = McStructureSize {
        x: values[0],
        y: values[1],
        z: values[2],
    };
    size.block_count()?;
    Ok(size)
}

/// `block_indices` as primary and optional secondary values, before their
/// lengths are checked against the structure size.
type DecodedLayers = Result<(Vec<i32>, Option<Vec<i32>>), StructureError>;

fn parse_layers(
    value: Option<NbtTag>,
    expected: usize,
    format_version: i32,
) -> Result<(Vec<i32>, Vec<i32>), StructureError> {
    finish_layers(decode_layers(value, format_version)?, expected)
}

fn wrong_layers() -> StructureError {
    StructureError::WrongType {
        tag: "block_indices",
    }
}

fn layer_count_is_valid(count: usize, format_version: i32) -> bool {
    match format_version {
        1 => count == 2,
        2 => (1..=2).contains(&count),
        _ => false,
    }
}

fn decode_layers(value: Option<NbtTag>, format_version: i32) -> DecodedLayers {
    // The field itself is a ListTag in the Bedrock format. Version 1 stores
    // two ListTags of IntTags; version 2 stores one or two IntArrayTags. A
    // few NBT bridges expose a single IntArrayTag directly when the outer
    // list has been unwrapped, so accept that lossless representation too and
    // normalize it to a primary layer. Files written by Salp always use the
    // canonical outer list.
    let mut layers: Vec<NbtTag> = match value {
        Some(NbtTag::List(value)) => value.values,
        Some(layer @ (NbtTag::ByteArray(_) | NbtTag::IntArray(_) | NbtTag::LongArray(_)))
            if format_version == CURRENT_STRUCTURE_FORMAT_VERSION =>
        {
            vec![layer]
        }
        None => return Err(StructureError::MissingTag("block_indices")),
        Some(_) => return Err(wrong_layers()),
    };
    // Layers are moved out of the parsed tree, so IntArrays need no copy.
    let parse_values = |value: NbtTag| -> Result<Vec<i32>, StructureError> {
        match value {
            // Official v2 files use IntArray. Keep the other NBT numeric array
            // forms readable as well: several Bedrock tooling versions and
            // NBT libraries normalize arrays differently on import/export.
            NbtTag::ByteArray(values) => Ok(values.iter().map(|value| i32::from(*value)).collect()),
            NbtTag::IntArray(values) => Ok(values),
            NbtTag::LongArray(values) => values
                .iter()
                .map(|value| {
                    i32::try_from(*value)
                        .map_err(|_| StructureError::BlockIndexOutOfRange { value: *value })
                })
                .collect(),
            NbtTag::List(value) => value
                .values
                .iter()
                .map(|value| match value {
                    NbtTag::Byte(value) => Ok(i32::from(*value)),
                    NbtTag::Short(value) => Ok(i32::from(*value)),
                    NbtTag::Int(value) => Ok(*value),
                    NbtTag::Long(value) => i32::try_from(*value)
                        .map_err(|_| StructureError::BlockIndexOutOfRange { value: *value }),
                    _ => Err(wrong_layers()),
                })
                .collect(),
            _ => Err(wrong_layers()),
        }
    };
    if !layer_count_is_valid(layers.len(), format_version) {
        return Err(StructureError::InvalidLayerCount);
    }
    let secondary = (layers.len() > 1).then(|| layers.pop()).flatten();
    let primary = parse_values(layers.swap_remove(0))?;
    let secondary = secondary.map(parse_values).transpose()?;
    Ok((primary, secondary))
}

/// [`decode_layers`] reading the parsed document in place: number lists and
/// arrays decode straight into `i32` layers.
fn decode_layer_node(node: NbtNode<'_, '_>, format_version: i32) -> DecodedLayers {
    let layers: Vec<Option<NbtNode<'_, '_>>> = match node.tag_type() {
        // A list of plain numbers has layers that are not lists or arrays.
        NbtTagType::List => match node.numbers() {
            Some(numbers) => vec![None; numbers.len()],
            None => node.members().map(Some).collect(),
        },
        NbtTagType::ByteArray | NbtTagType::IntArray | NbtTagType::LongArray
            if format_version == CURRENT_STRUCTURE_FORMAT_VERSION =>
        {
            vec![Some(node)]
        }
        _ => return Err(wrong_layers()),
    };
    let parse_values = |layer: Option<NbtNode<'_, '_>>| -> Result<Vec<i32>, StructureError> {
        let layer = layer.ok_or_else(wrong_layers)?;
        let numbers = match layer.tag_type() {
            NbtTagType::ByteArray | NbtTagType::IntArray | NbtTagType::LongArray => layer.numbers(),
            NbtTagType::List => match layer.numbers() {
                Some(numbers) => Some(numbers),
                // A list of tags holds no indices; only an empty one is valid.
                None if layer.is_empty() => return Ok(Vec::new()),
                None => return Err(wrong_layers()),
            },
            _ => return Err(wrong_layers()),
        }
        .ok_or_else(wrong_layers)?;
        if let Some(ints) = numbers.ints() {
            return Ok(ints.collect());
        }
        match numbers.integers() {
            Some(values) => values
                .map(|value| {
                    i32::try_from(value).map_err(|_| StructureError::BlockIndexOutOfRange { value })
                })
                .collect(),
            None if numbers.is_empty() => Ok(Vec::new()),
            None => Err(wrong_layers()),
        }
    };
    if !layer_count_is_valid(layers.len(), format_version) {
        return Err(StructureError::InvalidLayerCount);
    }
    let primary = parse_values(layers[0])?;
    let secondary = layers
        .get(1)
        .map(|&layer| parse_values(layer))
        .transpose()?;
    Ok((primary, secondary))
}

fn finish_layers(
    (primary, secondary): (Vec<i32>, Option<Vec<i32>>),
    expected: usize,
) -> Result<(Vec<i32>, Vec<i32>), StructureError> {
    let validate_length = |values: Vec<i32>| -> Result<Vec<i32>, StructureError> {
        // Empty layer arrays are emitted by Bedrock for an absent layer. The
        // primary layer can be empty too (for an all-air structure), so treat
        // either empty layer as an all-void layer instead of rejecting an
        // otherwise valid document for its array length.
        if values.is_empty() {
            return Ok(vec![-1; expected]);
        }
        if values.len() != expected {
            return Err(StructureError::BlockCountMismatch {
                expected,
                actual: values.len(),
            });
        }
        Ok(values)
    };
    // Bedrock writes an EMPTY second `block_indices` entry whenever a
    // structure has no secondary layer; treat it exactly like an absent one
    // by filling with void (-1).
    let secondary = secondary
        .filter(|values| !values.is_empty())
        .unwrap_or_else(|| vec![-1; expected]);
    if !primary.is_empty() && !secondary.is_empty() && primary.len() != secondary.len() {
        return Err(StructureError::LayerLengthMismatch);
    }
    let primary = validate_length(primary)?;
    let secondary = validate_length(secondary)?;
    if primary.len() != secondary.len() {
        return Err(StructureError::LayerLengthMismatch);
    }
    Ok((primary, secondary))
}

pub(super) fn validate_indices(values: &[i32], palette_len: usize) -> Result<(), StructureError> {
    for &index in values {
        if index < -1 || (index >= 0 && index as usize >= palette_len) {
            return Err(StructureError::InvalidPaletteIndex { index });
        }
    }
    Ok(())
}

fn parse_origin(value: Option<&NbtTag>) -> Result<[i32; 3], StructureError> {
    let values = match value {
        Some(NbtTag::List(value)) if value.element_type == NbtTagType::Int => &value.values,
        None => return Err(StructureError::MissingTag("structure_world_origin")),
        Some(_) => {
            return Err(StructureError::WrongType {
                tag: "structure_world_origin",
            });
        }
    };
    if values.len() != 3 {
        return Err(StructureError::WrongType {
            tag: "structure_world_origin",
        });
    }
    let values = values
        .iter()
        .map(|value| match value {
            NbtTag::Int(value) => Ok(*value),
            _ => Err(StructureError::WrongType {
                tag: "structure_world_origin",
            }),
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok([values[0], values[1], values[2]])
}

pub(super) fn int_list(values: [i32; 3]) -> NbtTag {
    int_list_from_slice(&values)
}

pub(super) fn int_list_from_slice(values: &[i32]) -> NbtTag {
    NbtTag::List(NbtList {
        element_type: NbtTagType::Int,
        values: values.iter().map(|value| NbtTag::Int(*value)).collect(),
    })
}

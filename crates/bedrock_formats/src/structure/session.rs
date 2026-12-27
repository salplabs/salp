//! Retained structure edits, history, and incremental scene publication.

use super::*;
use crate::voxel_mesh::PreparedVoxelPalette;

const MAX_STRUCTURE_SESSION_HISTORY: usize = 128;

#[derive(Debug, Clone)]
struct StructureEditBatch {
    edits: Vec<StructureEdit>,
    /// Applied after `edits`, so a batch can place a jigsaw block and fill it in.
    connectors: Vec<StructureConnectorEdit>,
    previous: Vec<(u32, u32, u32, StructureLayer, i32)>,
    metadata: Option<StructureMetadataBefore>,
}

/// Attachment history owns only metadata, never the volume-sized voxel arrays
/// or the root's redundant serialized block arrays. Preserve the entire sparse
/// position compound and entity list so unknown tags and insertion order survive
/// Undo exactly. A later per-cell metadata index can narrow this further.
#[derive(Debug, Clone)]
struct StructureMetadataBefore {
    positions: Option<NbtTag>,
    entities: NbtList,
    palette_len: usize,
}

impl StructureMetadataBefore {
    fn capture(document: &McStructureDocument) -> Self {
        Self {
            positions: document
                .root
                .get("structure")
                .and_then(NbtTag::as_compound)
                .and_then(|value| value.get("palette"))
                .and_then(NbtTag::as_compound)
                .and_then(|value| value.get("default"))
                .and_then(NbtTag::as_compound)
                .and_then(|value| value.get("block_position_data"))
                .cloned(),
            entities: document.entities.clone(),
            palette_len: document.palette.len(),
        }
    }

    fn restore(&self, document: &mut McStructureDocument) {
        let default = child_compound(
            child_compound(child_compound(&mut document.root, "structure"), "palette"),
            "default",
        );
        if let Some(value) = &self.positions {
            default.insert("block_position_data".into(), value.clone());
        } else {
            default.shift_remove("block_position_data");
        }
        document.entities = self.entities.clone();
        document.palette.truncate(self.palette_len);
        document.palette_raw.truncate(self.palette_len);
    }
}

#[derive(Debug, Clone)]
enum StructureHistoryEntry {
    Edits(StructureEditBatch),
    /// Redo re-applies the deterministic resize, so only the document
    /// before it is retained.
    Resize {
        before: Box<McStructureDocument>,
        size: McStructureSize,
    },
}

/// An in-memory editing session for one structure document.
///
/// The session keeps the parsed document and edit history in Rust. Adapters
/// transfer the source bytes once, then exchange scene patches/edit batches;
/// the complete NBT payload is produced only when the caller saves.
#[derive(Debug, Clone)]
pub struct McStructureSession {
    document: McStructureDocument,
    undo: Vec<StructureHistoryEntry>,
    redo: Vec<StructureHistoryEntry>,
    generation: u64,
    prepared_palette: PreparedVoxelPalette,
}

impl McStructureSession {
    pub fn open(bytes: &[u8]) -> Result<Self, StructureError> {
        let document = McStructureDocument::from_bytes(bytes)?;
        Ok(Self {
            prepared_palette: PreparedVoxelPalette::new(&document.palette),
            document,
            undo: Vec::new(),
            redo: Vec::new(),
            generation: 0,
        })
    }

    /// Build the region-partitioned scene once when a retained editor session
    /// opens. Later mutations use [`Self::apply_edits_patch`] instead of
    /// cloning and remeshing the complete structure.
    pub fn scene_snapshot(&mut self) -> StructureSceneSnapshot {
        self.prepared_palette.extend(&self.document.palette);
        let regions = all_structure_region_keys(self.document.size)
            .into_iter()
            .map(|key| {
                self.document
                    .region_preview_with_palette(key, &self.prepared_palette)
            })
            .collect();
        StructureSceneSnapshot {
            regions,
            ..self.scene_header()
        }
    }

    /// Publish voxel state immediately; render regions can be requested in
    /// bounded batches with [`Self::scene_region_patch`].
    pub fn scene_header(&self) -> StructureSceneSnapshot {
        StructureSceneSnapshot {
            generation: self.generation,
            size: self.document.size,
            palette: self.document.palette.clone(),
            primary: AdaptiveVoxelBuffer::from_indices(&self.document.primary),
            secondary: AdaptiveVoxelBuffer::from_indices(&self.document.secondary),
            regions: Vec::new(),
            entities: self.document.entity_previews(),
        }
    }

    /// Build only the requested render regions for the current document.
    /// An outdated request cannot publish geometry from another generation.
    pub fn scene_region_patch(
        &mut self,
        generation: u64,
        keys: &[StructureRegionKey],
    ) -> Option<StructureScenePatch> {
        if generation != self.generation {
            return None;
        }
        self.prepared_palette.extend(&self.document.palette);
        let size = self.document.size;
        let axis = STRUCTURE_RENDER_REGION_AXIS;
        let keys: BTreeSet<_> = keys
            .iter()
            .copied()
            .filter(|key| {
                key.x < size.x.div_ceil(axis)
                    && key.y < size.y.div_ceil(axis)
                    && key.z < size.z.div_ceil(axis)
            })
            .collect();
        Some(StructureScenePatch {
            generation,
            reset: None,
            palette_append: Vec::new(),
            palette_truncate: None,
            entities: None,
            voxels: Vec::new(),
            regions: keys
                .into_iter()
                .map(|key| {
                    self.document
                        .region_preview_with_palette(key, &self.prepared_palette)
                })
                .collect(),
            removed_regions: Vec::new(),
        })
    }

    pub fn apply_edits_patch(
        &mut self,
        edits: &[StructureEdit],
    ) -> Result<StructureScenePatch, StructureError> {
        self.apply_batch_patch(edits, &[])
    }

    /// Apply blocks, then connector fields, as one history entry.
    pub fn apply_batch_patch(
        &mut self,
        edits: &[StructureEdit],
        connectors: &[StructureConnectorEdit],
    ) -> Result<StructureScenePatch, StructureError> {
        let palette_len = self.document.palette.len();
        self.apply_edits_internal(edits, connectors)?;
        let mut positions = edit_positions(edits, self.document.size)?;
        positions.extend(connectors.iter().map(|edit| (edit.x, edit.y, edit.z)));
        let metadata = self.undo.last().is_some_and(|entry| {
            matches!(entry,
            StructureHistoryEntry::Edits(batch) if batch.metadata.is_some())
        });
        let mut patch = self.finish_patch(palette_len, positions);
        if metadata {
            patch.entities = Some(self.document.entity_previews());
        }
        Ok(patch)
    }

    pub fn undo_patch(&mut self) -> Option<StructureScenePatch> {
        let batch = self.undo.pop()?;
        let positions = history_positions(&batch, self.document.size);
        let resized = matches!(&batch, StructureHistoryEntry::Resize { .. });
        let metadata =
            matches!(&batch, StructureHistoryEntry::Edits(batch) if batch.metadata.is_some());
        let old_palette_len = self.document.palette.len();
        match &batch {
            StructureHistoryEntry::Edits(batch) => {
                for &(x, y, z, layer, index) in &batch.previous {
                    self.set_session_index(x, y, z, layer, index);
                }
                if let Some(metadata) = &batch.metadata {
                    metadata.restore(&mut self.document);
                    self.prepared_palette = PreparedVoxelPalette::new(&self.document.palette);
                }
            }
            StructureHistoryEntry::Resize { before, .. } => {
                self.document = before.as_ref().clone();
                self.prepared_palette = PreparedVoxelPalette::new(&self.document.palette);
            }
        }
        self.redo.push(batch);
        if resized {
            self.generation = self.generation.wrapping_add(1);
            let snapshot = self.scene_snapshot();
            return Some(StructureScenePatch {
                generation: self.generation,
                reset: Some(Box::new(snapshot)),
                palette_append: Vec::new(),
                palette_truncate: None,
                entities: None,
                voxels: Vec::new(),
                regions: Vec::new(),
                removed_regions: Vec::new(),
            });
        }
        let mut patch = self.finish_patch(self.document.palette.len(), positions);
        if old_palette_len != self.document.palette.len() {
            patch.palette_truncate = Some(self.document.palette.len() as u32);
        }
        if metadata {
            patch.entities = Some(self.document.entity_previews());
        }
        Some(patch)
    }

    pub fn redo_patch(&mut self) -> Result<Option<StructureScenePatch>, StructureError> {
        let batch = match self.redo.pop() {
            Some(batch) => batch,
            None => return Ok(None),
        };
        let palette_len = self.document.palette.len();
        let positions = history_positions(&batch, self.document.size);
        let resized = matches!(&batch, StructureHistoryEntry::Resize { .. });
        let metadata =
            matches!(&batch, StructureHistoryEntry::Edits(batch) if batch.metadata.is_some());
        match &batch {
            StructureHistoryEntry::Edits(batch) => {
                self.document.apply_edits(&batch.edits)?;
                self.document.apply_connectors(&batch.connectors)?;
            }
            StructureHistoryEntry::Resize { size, .. } => {
                self.document.resize(*size)?;
                self.prepared_palette = PreparedVoxelPalette::new(&self.document.palette);
            }
        }
        self.undo.push(batch);
        if resized {
            self.generation = self.generation.wrapping_add(1);
            let snapshot = self.scene_snapshot();
            return Ok(Some(StructureScenePatch {
                generation: self.generation,
                reset: Some(Box::new(snapshot)),
                palette_append: Vec::new(),
                palette_truncate: None,
                entities: None,
                voxels: Vec::new(),
                regions: Vec::new(),
                removed_regions: Vec::new(),
            }));
        }
        let mut patch = self.finish_patch(palette_len, positions);
        if metadata {
            patch.entities = Some(self.document.entity_previews());
        }
        Ok(Some(patch))
    }

    /// Change the volume dimensions while preserving every voxel that remains
    /// inside the new bounds. Newly-created cells are air and shrinking drops
    /// voxels outside the new volume. The operation is one history entry so a
    /// single undo restores the complete previous structure.
    pub fn resize_snapshot(
        &mut self,
        size: McStructureSize,
    ) -> Result<StructureSceneSnapshot, StructureError> {
        self.resize_internal(size)?;
        self.generation = self.generation.wrapping_add(1);
        self.prepared_palette.extend(&self.document.palette);
        Ok(self.scene_snapshot())
    }

    fn finish_patch(
        &mut self,
        palette_len: usize,
        positions: BTreeSet<(u32, u32, u32)>,
    ) -> StructureScenePatch {
        self.generation = self.generation.wrapping_add(1);
        self.prepared_palette.extend(&self.document.palette);
        let dirty_keys = dirty_structure_regions(self.document.size, &positions);
        let mut regions = Vec::with_capacity(dirty_keys.len());
        for key in dirty_keys {
            regions.push(
                self.document
                    .region_preview_with_palette(key, &self.prepared_palette),
            );
        }
        let voxels = positions
            .into_iter()
            .filter_map(|(x, y, z)| {
                self.document
                    .size
                    .index(x, y, z)
                    .ok()
                    .map(|index| StructureVoxelChange {
                        index: index as u32,
                        primary: self.document.primary[index],
                        secondary: self.document.secondary[index],
                    })
            })
            .collect();
        StructureScenePatch {
            generation: self.generation,
            reset: None,
            palette_truncate: None,
            entities: None,
            palette_append: self.document.palette[palette_len.min(self.document.palette.len())..]
                .to_vec(),
            voxels,
            regions,
            removed_regions: Vec::new(),
        }
    }

    fn apply_edits_internal(
        &mut self,
        edits: &[StructureEdit],
        connectors: &[StructureConnectorEdit],
    ) -> Result<(), StructureError> {
        if edits.is_empty() && connectors.is_empty() {
            return Ok(());
        }
        let metadata = (!connectors.is_empty() || self.document.changes_metadata(edits))
            .then(|| StructureMetadataBefore::capture(&self.document));
        let mut seen = HashSet::with_capacity(edits.len());
        let mut previous = Vec::with_capacity(edits.len());
        // Block edits can change which layer holds the connector before it turns.
        let cells = edits
            .iter()
            .map(|edit| (edit.x, edit.y, edit.z, edit.layer))
            .chain(connectors.iter().flat_map(|edit| {
                [StructureLayer::Primary, StructureLayer::Secondary]
                    .map(|layer| (edit.x, edit.y, edit.z, layer))
            }));
        for (x, y, z, layer) in cells {
            if seen.insert((x, y, z, layer)) {
                let index = self.document.block_index(x, y, z, layer)?;
                previous.push((x, y, z, layer, index));
            }
        }
        self.document.apply_edits(edits)?;
        self.document.apply_connectors(connectors)?;
        self.undo
            .push(StructureHistoryEntry::Edits(StructureEditBatch {
                edits: edits.to_vec(),
                connectors: connectors.to_vec(),
                previous,
                metadata,
            }));
        if self.undo.len() > MAX_STRUCTURE_SESSION_HISTORY {
            self.undo.remove(0);
        }
        self.redo.clear();
        Ok(())
    }

    fn resize_internal(&mut self, size: McStructureSize) -> Result<(), StructureError> {
        let before = self.document.clone();
        self.document.resize(size)?;
        self.undo.push(StructureHistoryEntry::Resize {
            before: Box::new(before),
            size,
        });
        if self.undo.len() > MAX_STRUCTURE_SESSION_HISTORY {
            self.undo.remove(0);
        }
        self.redo.clear();
        Ok(())
    }

    pub fn write(&self) -> Result<Vec<u8>, StructureError> {
        self.document.to_bytes()
    }

    pub fn read_blocks(
        &self,
        min: [u32; 3],
        max: [u32; 3],
        layer: StructureLayer,
    ) -> Result<StructureBlockRead, StructureError> {
        self.document.read_blocks(min, max, layer)
    }

    fn set_session_index(&mut self, x: u32, y: u32, z: u32, layer: StructureLayer, index: i32) {
        // The coordinates were validated when the history entry was created.
        let position = self
            .document
            .size
            .index(x, y, z)
            .expect("session history coordinate");
        match layer {
            StructureLayer::Primary => self.document.primary[position] = index,
            StructureLayer::Secondary => self.document.secondary[position] = index,
        }
    }
}

fn edit_positions(
    edits: &[StructureEdit],
    size: McStructureSize,
) -> Result<BTreeSet<(u32, u32, u32)>, StructureError> {
    let mut positions = BTreeSet::new();
    for edit in edits {
        size.index(edit.x, edit.y, edit.z)?;
        positions.insert((edit.x, edit.y, edit.z));
    }
    Ok(positions)
}

fn history_positions(
    entry: &StructureHistoryEntry,
    size: McStructureSize,
) -> BTreeSet<(u32, u32, u32)> {
    match entry {
        StructureHistoryEntry::Edits(batch) => batch
            .previous
            .iter()
            .filter_map(|&(x, y, z, _, _)| {
                (x < size.x && y < size.y && z < size.z).then_some((x, y, z))
            })
            .collect(),
        StructureHistoryEntry::Resize { .. } => BTreeSet::new(),
    }
}

fn dirty_structure_regions(
    size: McStructureSize,
    positions: &BTreeSet<(u32, u32, u32)>,
) -> BTreeSet<StructureRegionKey> {
    let axis = STRUCTURE_RENDER_REGION_AXIS;
    let counts = (
        size.x.div_ceil(axis),
        size.y.div_ceil(axis),
        size.z.div_ceil(axis),
    );
    let mut keys = BTreeSet::new();
    let mut insert = |x: i64, y: i64, z: i64| {
        if x >= 0
            && y >= 0
            && z >= 0
            && x < i64::from(counts.0)
            && y < i64::from(counts.1)
            && z < i64::from(counts.2)
        {
            keys.insert(StructureRegionKey {
                x: x as u32,
                y: y as u32,
                z: z as u32,
            });
        }
    };
    // Culling, lighting and fence connections read one cell beyond a region,
    // so border edits also dirty edge- and corner-adjacent regions.
    let offsets = |value: u32| -> &'static [i64] {
        match (value.is_multiple_of(axis), value % axis + 1 == axis) {
            (true, true) => &[-1, 0, 1],
            (true, false) => &[-1, 0],
            (false, true) => &[0, 1],
            (false, false) => &[0],
        }
    };
    for &(x, y, z) in positions {
        let region = (
            i64::from(x / axis),
            i64::from(y / axis),
            i64::from(z / axis),
        );
        for dx in offsets(x) {
            for dy in offsets(y) {
                for dz in offsets(z) {
                    insert(region.0 + dx, region.1 + dy, region.2 + dz);
                }
            }
        }
    }
    keys
}

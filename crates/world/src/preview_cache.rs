//! Shared byte-budget LRU storage for world column previews and region meshes.
//! Host-specific budgets stay constructor parameters.

use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::Hash;

use crate::chunk_preview::ChunkPreview;
use crate::keys::Dimension;

pub type PreviewColumnKey = (Dimension, i32, i32);
pub type RegionMeshKey = (Dimension, i32, crate::WorldRegionPart, i32);
pub type PreviewColumnCache<T> = PreviewCache<PreviewColumnKey, T>;
pub type RegionMeshCache<T> = PreviewCache<RegionMeshKey, T>;

pub trait PreviewCacheEntry: Clone {
    fn estimated_bytes(&self) -> usize;
}

impl PreviewCacheEntry for std::sync::Arc<ChunkPreview> {
    fn estimated_bytes(&self) -> usize {
        ChunkPreview::estimated_bytes(self)
    }
}
impl PreviewCacheEntry for std::rc::Rc<ChunkPreview> {
    fn estimated_bytes(&self) -> usize {
        ChunkPreview::estimated_bytes(self)
    }
}
impl PreviewCacheEntry for std::sync::Arc<crate::DecodedChunkColumn> {
    fn estimated_bytes(&self) -> usize {
        crate::DecodedChunkColumn::estimated_bytes(self)
    }
}
impl PreviewCacheEntry for std::rc::Rc<crate::DecodedChunkColumn> {
    fn estimated_bytes(&self) -> usize {
        crate::DecodedChunkColumn::estimated_bytes(self)
    }
}
impl PreviewCacheEntry for std::sync::Arc<crate::WorldRegionMesh> {
    fn estimated_bytes(&self) -> usize {
        crate::WorldRegionMesh::estimated_bytes(self)
    }
}
impl PreviewCacheEntry for std::rc::Rc<crate::WorldRegionMesh> {
    fn estimated_bytes(&self) -> usize {
        crate::WorldRegionMesh::estimated_bytes(self)
    }
}

// The engine stays in this private module; public aliases expose the two
// domain key spaces and their respective invalidation operations.
#[derive(Debug, Clone)]
pub struct PreviewCache<K, T> {
    /// Each entry with the bytes it was counted at: entries can grow after
    /// insertion, so removal subtracts exactly what insertion added.
    cache: HashMap<K, (T, usize)>,
    order: VecDeque<(K, u64)>,
    generation: HashMap<K, u64>,
    next_generation: u64,
    bytes: usize,
    budget: usize,
}

impl<K: Copy + Eq + Hash, T: PreviewCacheEntry> PreviewCache<K, T> {
    pub fn new(budget: usize) -> Self {
        Self {
            cache: HashMap::new(),
            order: VecDeque::new(),
            generation: HashMap::new(),
            next_generation: 1,
            bytes: 0,
            budget,
        }
    }

    pub fn budget(&self) -> usize {
        self.budget
    }

    #[cfg(test)]
    pub(crate) fn set_budget(&mut self, budget: usize) {
        self.budget = budget;
        self.evict_to_budget();
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }

    pub fn clear(&mut self) {
        self.cache.clear();
        self.order.clear();
        self.generation.clear();
        self.bytes = 0;
    }

    fn get_entry(&mut self, key: K) -> Option<T> {
        let value = self.cache.get(&key).map(|(value, _)| value.clone())?;
        self.touch(key);
        Some(value)
    }

    fn insert_entry(&mut self, key: K, value: T) {
        let bytes = value.estimated_bytes();
        if let Some((_, previous)) = self.cache.insert(key, (value, bytes)) {
            self.bytes = self.bytes.saturating_sub(previous);
        }
        self.bytes = self.bytes.saturating_add(bytes);
        self.touch(key);
        self.evict_to_budget();
    }

    fn remove_entry(&mut self, key: K) {
        if let Some((_, bytes)) = self.cache.remove(&key) {
            self.bytes = self.bytes.saturating_sub(bytes);
        }
        self.generation.remove(&key);
    }

    fn retain_entries(&mut self, keep: impl Fn(&K) -> bool) {
        let mut removed = 0;
        self.cache.retain(|key, (_, bytes)| {
            if keep(key) {
                true
            } else {
                removed += *bytes;
                false
            }
        });
        self.generation.retain(|key, _| keep(key));
        self.bytes = self.bytes.saturating_sub(removed);
        self.compact_order();
    }

    fn touch(&mut self, key: K) {
        let generation = self.next_generation;
        self.next_generation = self.next_generation.wrapping_add(1).max(1);
        self.generation.insert(key, generation);
        self.order.push_back((key, generation));
        self.compact_order();
    }

    fn compact_order(&mut self) {
        if self.order.len() > self.generation.len().saturating_mul(2) {
            self.order
                .retain(|(key, generation)| self.generation.get(key) == Some(generation));
            self.order.shrink_to_fit();
        }
    }

    fn evict_to_budget(&mut self) {
        while self.bytes > self.budget {
            let Some((oldest, generation)) = self.order.pop_front() else {
                break;
            };
            if self.generation.get(&oldest).copied() == Some(generation) {
                self.remove_entry(oldest);
            }
        }
        self.compact_order();
    }
}

impl<T: PreviewCacheEntry> PreviewCache<PreviewColumnKey, T> {
    pub fn get(&mut self, dimension: Dimension, x: i32, z: i32) -> Option<T> {
        self.get_entry((dimension, x, z))
    }

    pub fn contains(&self, dimension: Dimension, x: i32, z: i32) -> bool {
        self.cache.contains_key(&(dimension, x, z))
    }

    pub fn insert(&mut self, dimension: Dimension, x: i32, z: i32, value: T) {
        self.insert_entry((dimension, x, z), value);
    }

    pub fn invalidate_columns(&mut self, dimension: Dimension, columns: &HashSet<(i32, i32)>) {
        for &(x, z) in columns {
            self.remove_entry((dimension, x, z));
        }
        self.compact_order();
    }
}

impl<T: PreviewCacheEntry> PreviewCache<RegionMeshKey, T> {
    pub fn get(
        &mut self,
        dimension: Dimension,
        x: i32,
        z: i32,
        part: crate::WorldRegionPart,
    ) -> Option<T> {
        self.get_entry((dimension, x, part, z))
    }

    pub fn insert(
        &mut self,
        dimension: Dimension,
        x: i32,
        z: i32,
        part: crate::WorldRegionPart,
        value: T,
    ) {
        self.insert_entry((dimension, x, part, z), value);
    }

    pub fn invalidate_columns(&mut self, dimension: Dimension, columns: &HashSet<(i32, i32)>) {
        let dirty = crate::world_regions_for_columns(columns.iter().copied());
        self.retain_entries(|key| key.0 != dimension || !dirty.contains(&(key.1, key.3)));
    }

    pub fn invalidate_sections(
        &mut self,
        dimension: Dimension,
        cells: impl IntoIterator<Item = [i32; 3]>,
    ) {
        let dirty = crate::world_sections_for_cells(cells);
        let horizontal: HashSet<_> = dirty.iter().map(|&(x, _, z)| (x, z)).collect();
        self.retain_entries(|key| {
            key.0 != dimension
                || match key.2 {
                    crate::WorldRegionPart::Section(y) => !dirty.contains(&(key.1, y, key.3)),
                    crate::WorldRegionPart::Whole | crate::WorldRegionPart::Lod(_) => {
                        !horizontal.contains(&(key.1, key.3))
                    }
                }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::WorldRegionPart::{Lod, Section, Whole};
    use salp_bedrock_formats::structure::{McStructureBlock, McStructureSize};
    use std::sync::Arc;

    fn preview(seed: i32) -> Arc<ChunkPreview> {
        Arc::new(ChunkPreview {
            x: seed,
            z: 0,
            dimension: Dimension::Overworld,
            y_base: 0,
            layer_count: 1,
            palette: vec![McStructureBlock::air()],
            quads: Vec::new(),
            pick_blocks: Vec::new(),
            size: McStructureSize {
                x: 16,
                y: 16,
                z: 16,
            },
        })
    }

    #[test]
    fn evicts_oldest_and_refreshes_recency() {
        let mut cache = PreviewColumnCache::new(preview(0).estimated_bytes() * 2);
        cache.insert(Dimension::Overworld, 0, 0, preview(0));
        cache.insert(Dimension::Overworld, 1, 0, preview(1));
        assert!(cache.get(Dimension::Overworld, 0, 0).is_some());
        cache.insert(Dimension::Overworld, 2, 0, preview(2));
        assert!(!cache.contains(Dimension::Overworld, 1, 0));
        assert!(cache.contains(Dimension::Overworld, 0, 0));
    }

    #[test]
    fn hit_refresh_keeps_key_across_many_inserts() {
        let mut cache = PreviewColumnCache::new(preview(0).estimated_bytes() * 64);
        for i in 0..64 {
            cache.insert(Dimension::Overworld, i, 0, preview(i));
        }
        assert!(cache.get(Dimension::Overworld, 0, 0).is_some());
        for i in 64..96 {
            cache.insert(Dimension::Overworld, i, 0, preview(i));
        }
        assert!(cache.contains(Dimension::Overworld, 0, 0));
    }
    #[test]
    fn repeated_hits_and_invalidations_bound_recency_storage() {
        let mut cache = PreviewColumnCache::new(usize::MAX);
        cache.insert(Dimension::Overworld, 0, 0, preview(0));
        cache.insert(Dimension::Overworld, 1, 0, preview(1));
        for _ in 0..100_000 {
            cache.get(Dimension::Overworld, 0, 0).unwrap();
        }
        assert!(cache.order.len() <= 4);
        assert!(cache.order.capacity() <= 8);
        cache.invalidate_columns(Dimension::Overworld, &HashSet::from([(0, 0), (1, 0)]));
        assert!(cache.order.is_empty());
        assert_eq!(cache.order.capacity(), 0);
    }

    #[derive(Debug, Clone)]
    struct SizedEntry(usize);

    impl PreviewCacheEntry for SizedEntry {
        fn estimated_bytes(&self) -> usize {
            self.0
        }
    }

    /// An entry whose size grows after insertion, like a decoded column
    /// that builds its row masks on first use.
    #[derive(Clone)]
    struct GrowingEntry(std::rc::Rc<std::cell::Cell<usize>>);

    impl PreviewCacheEntry for GrowingEntry {
        fn estimated_bytes(&self) -> usize {
            self.0.get()
        }
    }

    #[test]
    fn entries_that_grow_leave_with_the_bytes_they_came_with() {
        let mut cache = PreviewColumnCache::new(100);
        let sizes: Vec<_> = (0..4)
            .map(|x| {
                let size = std::rc::Rc::new(std::cell::Cell::new(10));
                cache.insert(Dimension::Overworld, x, 0, GrowingEntry(size.clone()));
                size
            })
            .collect();
        for size in &sizes {
            size.set(30);
        }
        cache.invalidate_columns(Dimension::Overworld, &HashSet::from([(0, 0), (1, 0)]));
        cache.insert(Dimension::Overworld, 2, 0, GrowingEntry(sizes[2].clone()));
        assert_eq!(
            cache.bytes(),
            cache.cache.values().map(|(_, bytes)| *bytes).sum::<usize>()
        );
        assert_eq!(cache.bytes(), 30 + 10);
    }

    #[test]
    fn region_replacement_and_eviction_keep_exact_byte_accounting() {
        let mut cache = RegionMeshCache::new(20);
        cache.insert(Dimension::Overworld, 0, 0, Section(0), SizedEntry(8));
        cache.insert(Dimension::Overworld, 1, 0, Section(0), SizedEntry(8));
        cache.get(Dimension::Overworld, 0, 0, Section(0)).unwrap();
        cache.insert(Dimension::Overworld, 2, 0, Section(0), SizedEntry(8));
        assert!(cache.get(Dimension::Overworld, 1, 0, Section(0)).is_none());
        assert_eq!(cache.bytes(), 16);
        cache.insert(Dimension::Overworld, 0, 0, Section(0), SizedEntry(4));
        assert_eq!(cache.bytes(), 12);
        cache.set_budget(0);
        assert_eq!(cache.bytes(), 0);
        assert!(cache.cache.is_empty());
        assert!(cache.order.is_empty());
    }

    #[test]
    fn region_budgets_remain_host_parameters() {
        const MIB: usize = 1024 * 1024;
        for (budget, retained) in [(48 * MIB, 1), (128 * MIB, 3)] {
            let mut cache = RegionMeshCache::new(budget);
            for x in 0..3 {
                cache.insert(Dimension::Overworld, x, 0, Whole, SizedEntry(32 * MIB));
            }
            assert_eq!(cache.cache.len(), retained);
            assert_eq!(cache.bytes(), retained * 32 * MIB);
            assert_eq!(cache.budget(), budget);
        }
    }

    #[test]
    fn region_section_invalidation_retains_other_layers_regions_and_dimensions() {
        let mut cache = RegionMeshCache::new(usize::MAX);
        for (dimension, x, y) in [
            (Dimension::Overworld, 0, Whole),
            (Dimension::Overworld, 0, Lod(2)),
            (Dimension::Overworld, 0, Section(0)),
            (Dimension::Overworld, 0, Section(1)),
            (Dimension::Overworld, 1, Section(0)),
            (Dimension::Nether, 0, Section(0)),
        ] {
            cache.insert(dimension, x, 0, y, SizedEntry(8));
        }
        cache.invalidate_sections(Dimension::Overworld, [[8, 8, 8]]);
        assert!(cache.get(Dimension::Overworld, 0, 0, Whole).is_none());
        assert!(cache.get(Dimension::Overworld, 0, 0, Lod(2)).is_none());
        assert!(cache.get(Dimension::Overworld, 0, 0, Section(0)).is_none());
        assert!(cache.get(Dimension::Overworld, 0, 0, Section(1)).is_some());
        assert!(cache.get(Dimension::Overworld, 1, 0, Section(0)).is_some());
        assert!(cache.get(Dimension::Nether, 0, 0, Section(0)).is_some());
        assert_eq!(cache.bytes(), 24);
    }

    #[test]
    fn region_halo_invalidation_covers_diagonal_and_vertical_neighbors() {
        let mut cache = RegionMeshCache::new(usize::MAX);
        for dimension in [Dimension::Overworld, Dimension::Custom(7)] {
            for x in 0..3 {
                for y in [Whole, Section(0), Section(1), Section(2)] {
                    cache.insert(dimension, x, 1, y, SizedEntry(1));
                }
            }
        }
        cache.invalidate_sections(Dimension::Overworld, [[63, 31, 63]]);
        for x in [0, 1] {
            for y in [Whole, Section(0), Section(1)] {
                assert!(cache.get(Dimension::Overworld, x, 1, y).is_none());
            }
            assert!(cache.get(Dimension::Overworld, x, 1, Section(2)).is_some());
        }
        assert!(cache.get(Dimension::Overworld, 2, 1, Section(1)).is_some());
        assert!(cache.get(Dimension::Custom(7), 1, 1, Section(1)).is_some());
        cache.invalidate_columns(Dimension::Overworld, &HashSet::from([(4, 4)]));
        assert!(cache.get(Dimension::Overworld, 1, 1, Section(2)).is_none());
        assert!(cache.get(Dimension::Overworld, 2, 1, Section(1)).is_some());
        assert_eq!(
            cache.bytes(),
            cache.cache.values().map(|(_, bytes)| *bytes).sum::<usize>()
        );
        cache.clear();
        assert_eq!(cache.bytes(), 0);
        assert!(cache.order.is_empty());
    }
    #[test]
    fn region_caches_retain_native_and_browser_shared_mesh_identity() {
        let mesh = crate::build_world_region_mesh_from_columns(0, 0, &[]).unwrap();
        let bytes = mesh.estimated_bytes();
        let native = Arc::new(mesh.clone());
        let browser = std::rc::Rc::new(mesh);
        let mut native_cache = RegionMeshCache::new(bytes);
        let mut browser_cache = RegionMeshCache::new(bytes);
        native_cache.insert(Dimension::Overworld, 0, 0, Section(0), Arc::clone(&native));
        browser_cache.insert(
            Dimension::Overworld,
            0,
            0,
            Section(0),
            std::rc::Rc::clone(&browser),
        );
        assert!(Arc::ptr_eq(
            &native,
            &native_cache
                .get(Dimension::Overworld, 0, 0, Section(0))
                .unwrap()
        ));
        assert!(std::rc::Rc::ptr_eq(
            &browser,
            &browser_cache
                .get(Dimension::Overworld, 0, 0, Section(0))
                .unwrap()
        ));
        assert_eq!(native_cache.bytes(), bytes);
        assert_eq!(browser_cache.bytes(), bytes);
    }
}

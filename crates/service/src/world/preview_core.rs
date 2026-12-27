//! Pure world-preview spatial projections and request/mesh planning.
//! Storage, cancellation admission and cache publication remain host adapters.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use salp_protocol::{
    HostError, WorldDimensionDescriptor, WorldRegionOccupancy, WorldRegionRequest,
    MAX_WORLD_OCCUPANCY_RADIUS, MAX_WORLD_REGIONS_PER_REQUEST, WORLD_CHUNK_AXIS,
};
use salp_world::{
    world_region_chunk_range, DecodedChunkColumn, WorldRegionError, WorldRegionMesh,
    WorldRegionPart, WorldRegionSource, WorldRegionWireOutcome, MAX_WORLD_LOD,
    WORLD_RENDER_REGION_AXIS, WORLD_RENDER_SECTION_HEIGHT,
};

/// Bits in a region's column occupancy mask (`WORLD_RENDER_REGION_AXIS²`).
#[cfg(not(target_arch = "wasm32"))]
const REGION_COLUMN_BITS: u16 = (WORLD_RENDER_REGION_AXIS * WORLD_RENDER_REGION_AXIS) as u16;
/// Cap for section requests; matches a region of chunk columns.
const MAX_WORLD_SECTIONS_PER_REQUEST: usize = WORLD_CHUNK_AXIS * WORLD_RENDER_REGION_AXIS as usize;

use crate::error;

pub(super) type RegionTarget = (i32, WorldRegionPart, i32);

#[derive(Default)]
pub(super) struct WorldDimensionSpatial {
    regions: HashMap<(i32, i32), u16>,
    column_count: u32,
    min_x: Option<i32>,
    max_x: Option<i32>,
    min_z: Option<i32>,
    max_z: Option<i32>,
    anchor: Option<(i32, i32)>,
}

impl WorldDimensionSpatial {
    pub(super) fn contains(&self, x: i32, z: i32) -> bool {
        let region = (
            x.div_euclid(WORLD_RENDER_REGION_AXIS),
            z.div_euclid(WORLD_RENDER_REGION_AXIS),
        );
        let bit = (z.rem_euclid(WORLD_RENDER_REGION_AXIS) * WORLD_RENDER_REGION_AXIS
            + x.rem_euclid(WORLD_RENDER_REGION_AXIS)) as u16;
        self.regions
            .get(&region)
            .is_some_and(|mask| mask & (1 << bit) != 0)
    }

    pub(super) fn insert(&mut self, x: i32, z: i32) {
        if self.contains(x, z) {
            return;
        }
        let region_x = x.div_euclid(WORLD_RENDER_REGION_AXIS);
        let region_z = z.div_euclid(WORLD_RENDER_REGION_AXIS);
        let local_x = x.rem_euclid(WORLD_RENDER_REGION_AXIS) as u16;
        let local_z = z.rem_euclid(WORLD_RENDER_REGION_AXIS) as u16;
        *self.regions.entry((region_x, region_z)).or_default() |=
            1 << (local_z * WORLD_RENDER_REGION_AXIS as u16 + local_x);
        self.column_count = self.column_count.saturating_add(1);
        self.min_x = Some(self.min_x.map_or(x, |value| value.min(x)));
        self.max_x = Some(self.max_x.map_or(x, |value| value.max(x)));
        self.min_z = Some(self.min_z.map_or(z, |value| value.min(z)));
        self.max_z = Some(self.max_z.map_or(z, |value| value.max(z)));
        if self.anchor.is_none_or(|(anchor_x, anchor_z)| {
            i64::from(x).pow(2) + i64::from(z).pow(2)
                < i64::from(anchor_x).pow(2) + i64::from(anchor_z).pow(2)
        }) {
            self.anchor = Some((x, z));
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn remove(&mut self, x: i32, z: i32) {
        self.remove_columns(std::iter::once((x, z)));
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn remove_columns(&mut self, columns: impl IntoIterator<Item = (i32, i32)>) {
        let mut bounds_changed = false;
        for (x, z) in columns {
            let region = (
                x.div_euclid(WORLD_RENDER_REGION_AXIS),
                z.div_euclid(WORLD_RENDER_REGION_AXIS),
            );
            let bit = (z.rem_euclid(WORLD_RENDER_REGION_AXIS) * WORLD_RENDER_REGION_AXIS
                + x.rem_euclid(WORLD_RENDER_REGION_AXIS)) as u16;
            let Some(mask) = self.regions.get_mut(&region) else {
                continue;
            };
            let column = 1 << bit;
            if *mask & column == 0 {
                continue;
            }
            *mask &= !column;
            if *mask == 0 {
                self.regions.remove(&region);
            }
            self.column_count = self.column_count.saturating_sub(1);
            bounds_changed |= self.min_x == Some(x)
                || self.max_x == Some(x)
                || self.min_z == Some(z)
                || self.max_z == Some(z)
                || self.anchor == Some((x, z));
        }
        if bounds_changed {
            self.recompute_bounds();
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn recompute_bounds(&mut self) {
        let mut min_x = None;
        let mut max_x = None;
        let mut min_z = None;
        let mut max_z = None;
        let mut anchor = None;
        for (&(region_x, region_z), &mask) in &self.regions {
            for bit in 0..REGION_COLUMN_BITS {
                if mask & (1 << bit) == 0 {
                    continue;
                }
                let x =
                    region_x * WORLD_RENDER_REGION_AXIS + i32::from(bit) % WORLD_RENDER_REGION_AXIS;
                let z =
                    region_z * WORLD_RENDER_REGION_AXIS + i32::from(bit) / WORLD_RENDER_REGION_AXIS;
                min_x = Some(min_x.map_or(x, |value: i32| value.min(x)));
                max_x = Some(max_x.map_or(x, |value: i32| value.max(x)));
                min_z = Some(min_z.map_or(z, |value: i32| value.min(z)));
                max_z = Some(max_z.map_or(z, |value: i32| value.max(z)));
                if anchor.is_none_or(|(anchor_x, anchor_z)| {
                    i64::from(x).pow(2) + i64::from(z).pow(2)
                        < i64::from(anchor_x).pow(2) + i64::from(anchor_z).pow(2)
                }) {
                    anchor = Some((x, z));
                }
            }
        }
        self.min_x = min_x;
        self.max_x = max_x;
        self.min_z = min_z;
        self.max_z = max_z;
        self.anchor = anchor;
    }
}

pub(super) fn describe_dimension(
    spatial: Option<&WorldDimensionSpatial>,
) -> WorldDimensionDescriptor {
    let anchor = spatial.and_then(|value| value.anchor);
    WorldDimensionDescriptor {
        column_count: spatial.map_or(0, |value| value.column_count),
        min_x: spatial.and_then(|value| value.min_x),
        max_x: spatial.and_then(|value| value.max_x),
        min_z: spatial.and_then(|value| value.min_z),
        max_z: spatial.and_then(|value| value.max_z),
        anchor_x: anchor.map(|value| value.0),
        anchor_z: anchor.map(|value| value.1),
    }
}

pub(super) fn validate_occupancy_radius(radius: u32) -> Result<(), HostError> {
    if radius > MAX_WORLD_OCCUPANCY_RADIUS {
        return Err(error::invalid(format!(
            "world occupancy radius exceeds {MAX_WORLD_OCCUPANCY_RADIUS} regions"
        )));
    }
    Ok(())
}

pub(super) fn plan_occupancy(
    spatial: Option<&WorldDimensionSpatial>,
    center: [i32; 2],
    radius: u32,
) -> Vec<WorldRegionOccupancy> {
    let Some(spatial) = spatial else {
        return Vec::new();
    };
    let mut entries: Vec<_> = spatial
        .regions
        .iter()
        .filter(|((x, z), _)| salp_world::world_region_in_radius([*x, *z], center, radius))
        .map(|((region_x, region_z), column_mask)| WorldRegionOccupancy {
            region_x: *region_x,
            region_z: *region_z,
            column_mask: *column_mask,
        })
        .collect();
    entries.sort_by_key(|entry| (entry.region_x, entry.region_z));
    entries
}

pub(super) struct RegionPlan<'a> {
    request: &'a WorldRegionRequest,
    regions: BTreeSet<(i32, i32)>,
}

impl<'a> RegionPlan<'a> {
    pub(super) fn new(request: &'a WorldRegionRequest) -> Result<Self, HostError> {
        if request.regions.len() > MAX_WORLD_REGIONS_PER_REQUEST {
            return Err(error::invalid(format!("requesting more than {MAX_WORLD_REGIONS_PER_REQUEST} world regions is not supported")));
        }
        if request.sections.len() > MAX_WORLD_SECTIONS_PER_REQUEST {
            return Err(error::invalid(format!(
                "requesting more than {MAX_WORLD_SECTIONS_PER_REQUEST} world sections is not supported"
            )));
        }
        let regions: BTreeSet<_> = request
            .regions
            .iter()
            .map(|&[x, z]| (x, z))
            .chain(request.sections.iter().map(|&[x, _, z]| (x, z)))
            .collect();
        if request.lod > MAX_WORLD_LOD {
            return Err(error::invalid(format!(
                "world level of detail exceeds {MAX_WORLD_LOD}"
            )));
        }
        for &[_, y, _] in &request.sections {
            y.checked_mul(WORLD_RENDER_SECTION_HEIGHT)
                .and_then(|min| min.checked_add(WORLD_RENDER_SECTION_HEIGHT))
                .ok_or_else(|| {
                    error::invalid("world section height exceeds the coordinate range")
                })?;
        }
        for &(x, z) in &regions {
            for coordinate in [x, z] {
                world_region_chunk_range(coordinate).map_err(error::invalid)?;
            }
        }
        Ok(Self { request, regions })
    }

    /// Targets that do not depend on scanning column slabs to discover vertical
    /// sections (coarse LODs, whole regions, and explicit section requests).
    /// Lets callers check `region_meshes` before reading or decoding columns.
    pub(super) fn known_targets(&self) -> Option<Vec<RegionTarget>> {
        if self.request.lod == 0 && self.request.partitioned && !self.request.regions.is_empty() {
            return None;
        }
        Some(self.targets(&[]))
    }

    /// Whether decoded columns for this request should be retained in the
    /// session's full-detail column cache. Distant coarse-only loads skip the
    /// cache so thousands of horizon columns do not evict nearby terrain.
    pub(super) fn caches_decoded_columns(&self) -> bool {
        self.request.lod == 0 || !self.request.sections.is_empty()
    }

    /// Populated columns required to build only the uncached `targets`.
    pub(super) fn columns_for_targets(
        &self,
        targets: &[RegionTarget],
        populated: impl Fn(i32, i32) -> bool,
    ) -> Result<HashSet<(i32, i32)>, HostError> {
        let mut wanted = HashSet::new();
        let mut regions = BTreeSet::new();
        let mut halo = BTreeSet::new();
        for &(x, part, z) in targets {
            regions.insert((x, z));
            if !matches!(part, WorldRegionPart::Lod(_)) {
                halo.insert((x, z));
            }
        }
        for (region_x, region_z) in regions {
            let mut range_x = world_region_chunk_range(region_x).map_err(error::invalid)?;
            let mut range_z = world_region_chunk_range(region_z).map_err(error::invalid)?;
            if !halo.contains(&(region_x, region_z)) {
                range_x = range_x.start() + 1..=range_x.end() - 1;
                range_z = range_z.start() + 1..=range_z.end() - 1;
            }
            for x in range_x {
                for z in range_z.clone() {
                    if populated(x, z) {
                        wanted.insert((x, z));
                    }
                }
            }
        }
        Ok(wanted)
    }

    pub(super) fn columns(
        &self,
        populated: impl Fn(i32, i32) -> bool,
    ) -> Result<HashSet<(i32, i32)>, HostError> {
        let mut wanted = HashSet::new();
        // Coarse levels read only the region's own columns; sections need the
        // one-column halo for culling, lighting and connections.
        let halo: BTreeSet<(i32, i32)> = if self.request.lod > 0 {
            self.request
                .sections
                .iter()
                .map(|&[x, _, z]| (x, z))
                .collect()
        } else {
            self.regions.clone()
        };
        for &(region_x, region_z) in &self.regions {
            let mut range_x = world_region_chunk_range(region_x).map_err(error::invalid)?;
            let mut range_z = world_region_chunk_range(region_z).map_err(error::invalid)?;
            if !halo.contains(&(region_x, region_z)) {
                range_x = range_x.start() + 1..=range_x.end() - 1;
                range_z = range_z.start() + 1..=range_z.end() - 1;
            }
            for x in range_x {
                for z in range_z.clone() {
                    if populated(x, z) {
                        wanted.insert((x, z));
                    }
                }
            }
        }
        Ok(wanted)
    }

    pub(super) fn targets(&self, columns: &[&DecodedChunkColumn]) -> Vec<RegionTarget> {
        let mut targets: BTreeSet<_> = self
            .request
            .sections
            .iter()
            .map(|&[x, y, z]| (x, WorldRegionPart::Section(y), z))
            .collect();
        for &[x, z] in &self.request.regions {
            if self.request.lod > 0 {
                targets.insert((x, WorldRegionPart::Lod(self.request.lod), z));
            } else if self.request.partitioned {
                let sections = salp_world::world_region_sections_from_columns(x, z, columns);
                if sections.is_empty() {
                    targets.insert((x, WorldRegionPart::Section(0), z));
                }
                for y in sections {
                    targets.insert((x, WorldRegionPart::Section(y), z));
                }
            } else {
                targets.insert((x, WorldRegionPart::Whole, z));
            }
        }
        targets.into_iter().collect()
    }
}

#[cfg(test)]
pub(super) fn build_region_mesh(
    target: RegionTarget,
    columns: &[&DecodedChunkColumn],
) -> Result<WorldRegionMesh, WorldRegionError> {
    let (x, part, z) = target;
    build_section_mesh(&WorldRegionSource::new(x, z, columns), part)
}

/// Section targets per region, so each region's columns and palette are
/// prepared once ([`WorldRegionSource`]) for all of its sections.
pub(super) fn targets_by_region<'t>(
    targets: impl IntoIterator<Item = &'t RegionTarget>,
) -> BTreeMap<(i32, i32), Vec<WorldRegionPart>> {
    let mut regions = BTreeMap::<_, Vec<_>>::new();
    for &(x, y, z) in targets {
        regions.entry((x, z)).or_default().push(y);
    }
    regions
}

/// One part (a section, the whole column range or a coarse level) of a
/// prepared region.
pub(super) fn build_section_mesh(
    source: &Result<WorldRegionSource<'_>, WorldRegionError>,
    part: WorldRegionPart,
) -> Result<WorldRegionMesh, WorldRegionError> {
    source.as_ref().map_err(Clone::clone)?.mesh_part(part)
}

pub(super) fn region_outcomes<'a, M: 'a, T: AsRef<M>>(
    targets: &[RegionTarget],
    cached: &'a HashMap<RegionTarget, T>,
    built: &'a HashMap<RegionTarget, Result<T, String>>,
) -> Vec<WorldRegionWireOutcome<'a, M>> {
    targets
        .iter()
        .map(|&(region_x, part, region_z)| {
            let key = (region_x, part, region_z);
            let (error, mesh) = if let Some(mesh) = cached.get(&key) {
                (None, Some(mesh.as_ref()))
            } else {
                match built.get(&key) {
                    Some(Ok(mesh)) => (None, Some(mesh.as_ref())),
                    Some(Err(error)) => (Some(error.as_str()), None),
                    None => (Some("no stored sub-chunks"), None),
                }
            };
            WorldRegionWireOutcome {
                region_x,
                region_z,
                part,
                error,
                mesh,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_world::WorldRegionPart::{Lod, Section, Whole};

    fn request(
        regions: Vec<[i32; 2]>,
        sections: Vec<[i32; 3]>,
        partitioned: bool,
    ) -> WorldRegionRequest {
        WorldRegionRequest {
            regions,
            sections,
            partitioned,
            lod: 0,
            dimension: Some(0),
            generation: 0,
        }
    }

    #[test]
    fn spatial_projection_preserves_negative_coordinates_counts_and_sorted_masks() {
        let mut spatial = WorldDimensionSpatial::default();
        for (x, z) in [(4, 5), (-1, -1), (0, 0), (4, 5)] {
            spatial.insert(x, z);
        }
        let descriptor = describe_dimension(Some(&spatial));
        assert_eq!(descriptor.column_count, 3);
        assert_eq!(
            (
                descriptor.min_x,
                descriptor.max_x,
                descriptor.min_z,
                descriptor.max_z
            ),
            (Some(-1), Some(4), Some(-1), Some(5))
        );
        assert_eq!(
            (descriptor.anchor_x, descriptor.anchor_z),
            (Some(0), Some(0))
        );
        assert_eq!(
            plan_occupancy(Some(&spatial), [0, 0], 1)
                .iter()
                .map(|entry| (entry.region_x, entry.region_z, entry.column_mask))
                .collect::<Vec<_>>(),
            vec![(-1, -1, 1 << 15), (0, 0, 1), (1, 1, 1 << 4)]
        );
        assert!(plan_occupancy(Some(&spatial), [2, 2], 0).is_empty());
        assert_eq!(describe_dimension(None).column_count, 0);
        assert!(plan_occupancy(None, [0, 0], 1).is_empty());
    }

    #[test]
    #[cfg(not(target_arch = "wasm32"))]
    fn spatial_removal_recomputes_bounds_and_removes_empty_occupancy_regions() {
        let mut spatial = WorldDimensionSpatial::default();
        spatial.insert(-1, -1);
        spatial.insert(4, 5);
        spatial.remove(-1, -1);
        let descriptor = describe_dimension(Some(&spatial));
        assert_eq!(descriptor.column_count, 1);
        assert_eq!(
            (descriptor.min_x, descriptor.max_x, descriptor.anchor_x),
            (Some(4), Some(4), Some(4))
        );
        assert!(plan_occupancy(Some(&spatial), [-1, -1], 0).is_empty());
        spatial.remove(4, 5);
        let descriptor = describe_dimension(Some(&spatial));
        assert_eq!(descriptor.column_count, 0);
        assert_eq!(
            (descriptor.min_x, descriptor.max_z, descriptor.anchor_x),
            (None, None, None)
        );
    }

    #[test]
    #[cfg(not(target_arch = "wasm32"))]
    fn spatial_batch_removal_updates_extrema_and_ignores_absent_columns() {
        let mut spatial = WorldDimensionSpatial::default();
        for (x, z) in [(-8, 0), (0, 0), (2, 2), (8, 8), (12, 0)] {
            spatial.insert(x, z);
        }
        spatial.remove_columns([(2, 2), (2, 2), (4, 4)]);
        assert_eq!(spatial.column_count, 4);
        assert_eq!(spatial.anchor, Some((0, 0)));
        assert_eq!((spatial.min_x, spatial.max_x), (Some(-8), Some(12)));

        spatial.remove_columns([(-8, 0), (0, 0), (12, 0)]);
        assert_eq!(spatial.column_count, 1);
        assert_eq!(spatial.anchor, Some((8, 8)));
        assert_eq!((spatial.min_x, spatial.max_x), (Some(8), Some(8)));
        assert_eq!((spatial.min_z, spatial.max_z), (Some(8), Some(8)));
        assert_eq!(spatial.regions.len(), 1);
    }

    #[test]
    fn region_plans_share_halos_but_allow_native_population_filtering() {
        let input = request(vec![[0, 0], [0, 0]], vec![[0, 1, 0]], true);
        let plan = RegionPlan::new(&input).unwrap();
        let browser = plan.columns(|_, _| true).unwrap();
        assert_eq!(browser.len(), 36);
        assert!(browser.contains(&(-1, -1)));
        assert!(browser.contains(&(4, 4)));
        assert!(!browser.contains(&(5, 4)));
        let mut populated = WorldDimensionSpatial::default();
        populated.insert(0, 0);
        populated.insert(4, 4);
        let native = plan.columns(|x, z| populated.contains(x, z)).unwrap();
        assert_eq!(native, HashSet::from([(0, 0), (4, 4)]));
        assert_eq!(
            native,
            browser
                .into_iter()
                .filter(|&(x, z)| populated.contains(x, z))
                .collect::<HashSet<_>>()
        );
        assert_eq!(
            plan.targets(&[]),
            vec![(0, Section(0), 0), (0, Section(1), 0)]
        );
    }

    #[test]
    fn target_plans_are_unique_sorted_and_keep_explicit_sections_and_empty_deletions() {
        let mut input = request(
            vec![[1, 1], [0, 0], [1, 1]],
            vec![[0, -1, 0], [2, 3, -1]],
            true,
        );
        assert_eq!(
            RegionPlan::new(&input).unwrap().targets(&[]),
            vec![
                (0, Section(-1), 0),
                (0, Section(0), 0),
                (1, Section(0), 1),
                (2, Section(3), -1)
            ]
        );
        input.partitioned = false;
        assert_eq!(
            RegionPlan::new(&input).unwrap().targets(&[]),
            vec![
                (0, Whole, 0),
                (0, Section(-1), 0),
                (1, Whole, 1),
                (2, Section(3), -1)
            ]
        );
        input.lod = 2;
        assert_eq!(
            RegionPlan::new(&input).unwrap().targets(&[]),
            vec![
                (0, Section(-1), 0),
                (0, Lod(2), 0),
                (1, Lod(2), 1),
                (2, Section(3), -1)
            ]
        );
        // Coarse regions skip the halo; explicit sections keep theirs.
        let columns = RegionPlan::new(&input)
            .unwrap()
            .columns(|_, _| true)
            .unwrap();
        assert!(columns.contains(&(4, 4)) && !columns.contains(&(8, 4)));
        assert!(
            columns.contains(&(-1, -1)),
            "section (0, -1, 0) keeps its halo"
        );
        assert!(columns.contains(&(12, 0)) && !columns.contains(&(13, 0)));
        // Coarse LOD requests know their targets upfront, fetch only uncached
        // region columns without a halo, and do not pollute the column cache.
        let lod_only = WorldRegionRequest {
            regions: vec![[0, 0], [1, 0]],
            sections: Vec::new(),
            partitioned: false,
            lod: 2,
            dimension: Some(0),
            generation: 0,
        };
        let lod_plan = RegionPlan::new(&lod_only).unwrap();
        assert_eq!(
            lod_plan.known_targets(),
            Some(vec![(0, Lod(2), 0), (1, Lod(2), 0)])
        );
        assert!(!lod_plan.caches_decoded_columns());
        let uncached_columns = lod_plan
            .columns_for_targets(&[(1, Lod(2), 0)], |_, _| true)
            .unwrap();
        assert_eq!(uncached_columns.len(), 16);
        assert!(uncached_columns.contains(&(4, 0)) && !uncached_columns.contains(&(3, 0)));
        input.lod = MAX_WORLD_LOD + 1;
        assert!(RegionPlan::new(&input).is_err());
    }

    #[test]
    fn invalid_plans_fail_before_storage_access_with_existing_input_errors() {
        let mut input = request(
            vec![[0, 0]; MAX_WORLD_REGIONS_PER_REQUEST + 1],
            Vec::new(),
            true,
        );
        assert_eq!(
            RegionPlan::new(&input).err().unwrap().code,
            salp_protocol::ErrorCode::InvalidInput
        );
        input.regions.clear();
        input.sections = vec![[0, 0, 0]; MAX_WORLD_SECTIONS_PER_REQUEST + 1];
        assert_eq!(
            RegionPlan::new(&input).err().unwrap().message,
            format!(
                "requesting more than {MAX_WORLD_SECTIONS_PER_REQUEST} world sections is not supported"
            )
        );
        for sections in [
            vec![[0, i32::MAX, 0]],
            vec![[i32::MAX, 0, 0]],
            vec![[0, 0, i32::MIN]],
        ] {
            input.sections = sections;
            assert_eq!(
                RegionPlan::new(&input).err().unwrap().code,
                salp_protocol::ErrorCode::InvalidInput
            );
        }
        assert!(validate_occupancy_radius(MAX_WORLD_OCCUPANCY_RADIUS).is_ok());
        assert_eq!(
            validate_occupancy_radius(MAX_WORLD_OCCUPANCY_RADIUS + 1)
                .unwrap_err()
                .code,
            salp_protocol::ErrorCode::InvalidInput
        );
    }
    #[test]
    fn native_and_browser_ownership_produce_identical_region_wire_outcomes() {
        use std::{rc::Rc, sync::Arc};
        let targets = [
            (0, Section(0), 0),
            (1, Whole, 0),
            (2, Section(-1), 0),
            (3, Whole, 0),
        ];
        let cached = Arc::new(build_region_mesh(targets[0], &[]).unwrap());
        let built = Arc::new(build_region_mesh(targets[1], &[]).unwrap());
        let encode =
            |mesh: &WorldRegionMesh| Arc::new(salp_world::EncodedRegionMesh::new(mesh).unwrap());
        let native_cached = HashMap::from([(targets[0], encode(&cached))]);
        let native_built = HashMap::from([
            (targets[1], Ok(encode(&built))),
            (targets[2], Err("invalid stored chunk".to_owned())),
        ]);
        let browser_cached = HashMap::from([(targets[0], Rc::new(cached.as_ref().clone()))]);
        let browser_built = HashMap::from([
            (targets[1], Ok(Rc::new(built.as_ref().clone()))),
            (targets[2], Err("invalid stored chunk".to_owned())),
        ]);
        let native = region_outcomes(&targets, &native_cached, &native_built);
        let browser = region_outcomes(&targets, &browser_cached, &browser_built);
        assert_eq!(native[2].error, Some("invalid stored chunk"));
        assert_eq!(native[3].error, Some("no stored sub-chunks"));
        assert_eq!(
            salp_world::encode_cached_region_outcomes(&native).unwrap(),
            salp_world::encode_world_region_outcomes(&browser).unwrap()
        );
    }
}

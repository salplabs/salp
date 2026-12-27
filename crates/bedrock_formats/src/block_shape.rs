//! Render shapes for Bedrock blocks.
//!
//! Common vanilla shapes provide fallback meshes and conservative occlusion.
//! The frontend replaces model candidates with shared Bedrock model geometry.
//! Pack blocks retain a nonoccluding full-cube fallback until their authored
//! geometry is resolved.
//!
//! Box coordinates are expressed in sixteenths of a block (`0..=16`).
//!
//! Every box family also has an inventory form ([`inventory_shape`]): the
//! freestanding item vanilla shows (bottom slab, camera-facing stair, wall
//! post with two arms), built from the same definitions as the placed form.

use crate::{FaceDirection, McStructureBlock};

/// Axis-aligned box in block sixteenths: `[min_x, min_y, min_z, max_x, max_y, max_z]`.
pub type ShapeBox = [u8; 6];

/// Geometry used when meshing one block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockShape {
    /// Nothing is rendered.
    Air,
    /// Full cube. `occludes` controls whether neighbors hide shared faces.
    Cube { occludes: bool },
    /// Two crossed, double-sided planes (flowers, saplings, grass).
    Cross,
    /// One or more boxes; connected shapes add arms toward matching neighbors.
    Boxes(BoxShape),
}

/// Box families. Connected families depend on horizontal neighbors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoxShape {
    /// Box from the floor up to `height` sixteenths (slabs, carpets, snow).
    Bottom {
        height: u8,
    },
    /// Box from `16 - height` to the top (upside-down slabs and trapdoors).
    Top {
        height: u8,
    },
    /// Explicit static box.
    Fixed(ShapeBox),
    /// Stair: half block plus a raised half toward `ascending`.
    Stair {
        ascending: FaceDirection,
        upside_down: bool,
    },
    Fence,
    FenceGate {
        along_x: bool,
    },
    Wall,
    Pane,
}

/// Fence post and the heights of its two bars toward each connection.
const FENCE_POST: ShapeBox = [6, 0, 6, 10, 16, 10];
const FENCE_BARS: [(u8, u8); 2] = [(6, 9), (12, 15)];

/// Family used to decide which neighbors connect to fences, walls and panes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectFamily {
    Fence,
    Wall,
    Pane,
}

impl BoxShape {
    pub fn connect_family(self) -> Option<ConnectFamily> {
        match self {
            Self::Fence | Self::FenceGate { .. } => Some(ConnectFamily::Fence),
            Self::Wall => Some(ConnectFamily::Wall),
            Self::Pane => Some(ConnectFamily::Pane),
            _ => None,
        }
    }

    /// Boxes for this shape. `connects[dir]` is consulted for connected
    /// families in north, east, south, west order.
    pub fn boxes(self, connects: [bool; 4], out: &mut Vec<ShapeBox>) {
        const N: usize = 0;
        const E: usize = 1;
        const S: usize = 2;
        match self {
            Self::Bottom { height } => out.push([0, 0, 0, 16, height.clamp(1, 16), 16]),
            Self::Top { height } => out.push([0, 16 - height.clamp(1, 16), 0, 16, 16, 16]),
            Self::Fixed(shape) => out.push(shape),
            Self::Stair {
                ascending,
                upside_down,
            } => {
                let (base, step) = if upside_down { (8, 0) } else { (0, 8) };
                out.push([0, base, 0, 16, base + 8, 16]);
                let raised = match ascending {
                    FaceDirection::East => [8, step, 0, 16, step + 8, 16],
                    FaceDirection::West => [0, step, 0, 8, step + 8, 16],
                    FaceDirection::South => [0, step, 8, 16, step + 8, 16],
                    _ => [0, step, 0, 16, step + 8, 8],
                };
                out.push(raised);
            }
            Self::Fence => {
                out.push(FENCE_POST);
                for (index, connected) in connects.into_iter().enumerate() {
                    if !connected {
                        continue;
                    }
                    for (y0, y1) in FENCE_BARS {
                        out.push(match index {
                            N => [7, y0, 0, 9, y1, 6],
                            E => [10, y0, 7, 16, y1, 9],
                            S => [7, y0, 10, 9, y1, 16],
                            _ => [0, y0, 7, 6, y1, 9],
                        });
                    }
                }
            }
            Self::FenceGate { along_x } => {
                if along_x {
                    out.extend([
                        [0, 5, 7, 2, 16, 9],
                        [14, 5, 7, 16, 16, 9],
                        [2, 6, 7, 14, 9, 9],
                        [2, 12, 7, 14, 15, 9],
                    ]);
                } else {
                    out.extend([
                        [7, 5, 0, 9, 16, 2],
                        [7, 5, 14, 9, 16, 16],
                        [7, 6, 2, 9, 9, 14],
                        [7, 12, 2, 9, 15, 14],
                    ]);
                }
            }
            Self::Wall => {
                out.push([4, 0, 4, 12, 16, 12]);
                for (index, connected) in connects.into_iter().enumerate() {
                    if !connected {
                        continue;
                    }
                    out.push(match index {
                        N => [5, 0, 0, 11, 14, 4],
                        E => [12, 0, 5, 16, 14, 11],
                        S => [5, 0, 12, 11, 14, 16],
                        _ => [0, 0, 5, 4, 14, 11],
                    });
                }
            }
            Self::Pane => {
                out.push([7, 0, 7, 9, 16, 9]);
                for (index, connected) in connects.into_iter().enumerate() {
                    if !connected {
                        continue;
                    }
                    out.push(match index {
                        N => [7, 0, 0, 9, 16, 7],
                        E => [9, 0, 7, 16, 16, 9],
                        S => [7, 0, 9, 9, 16, 16],
                        _ => [0, 0, 7, 7, 16, 9],
                    });
                }
            }
        }
    }
}

impl BoxShape {
    /// Boxes of the freestanding inventory item, derived from the placed
    /// shape: slabs and layers sit on the floor, stairs ascend east like the
    /// default placed stair, walls and panes connect on two opposite sides and
    /// fences show two posts joined by their bars. Families drawn by their
    /// own vanilla model (fence gates and fixed fallbacks) return `false`.
    pub fn inventory_boxes(self, out: &mut Vec<ShapeBox>) -> bool {
        match self {
            Self::Bottom { height } | Self::Top { height } => {
                Self::Bottom { height }.boxes([false; 4], out)
            }
            Self::Stair { .. } => Self::Stair {
                ascending: FaceDirection::East,
                upside_down: false,
            }
            .boxes([false; 4], out),
            Self::Wall => Self::Wall.boxes([true, false, true, false], out),
            Self::Pane => Self::Pane.boxes([false, true, false, true], out),
            Self::Fence => {
                let [x0, y0, _, x1, y1, _] = FENCE_POST;
                let depth = FENCE_POST[5] - FENCE_POST[2];
                out.extend([[x0, y0, 0, x1, y1, depth], [x0, y0, 16 - depth, x1, y1, 16]]);
                out.extend(FENCE_BARS.map(|(bottom, top)| [7, bottom, 0, 9, top, 16]));
            }
            Self::FenceGate { .. } | Self::Fixed(_) => return false,
        }
        true
    }
}

/// Inventory item boxes for a block identifier, or `None` when the item is
/// a full cube, a plant sprite or a vanilla model rather than a box family.
pub fn inventory_shape(identifier: &str) -> Option<Vec<ShapeBox>> {
    let block = McStructureBlock {
        name: identifier.to_owned(),
        states: Default::default(),
        version: 0,
    };
    let BlockShape::Boxes(shape) = block_shape(&block) else {
        return None;
    };
    let mut boxes = Vec::new();
    shape.inventory_boxes(&mut boxes).then_some(boxes)
}

impl BlockShape {
    /// Whether this block hides the touching faces of neighboring cubes and
    /// contributes ambient occlusion.
    pub fn occludes(self) -> bool {
        matches!(self, Self::Cube { occludes: true })
    }

    pub fn is_cube(self) -> bool {
        matches!(self, Self::Cube { .. })
    }
}

fn state_str<'a>(block: &'a McStructureBlock, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| block.states.get(*key))
        .and_then(|tag| tag.as_string_coerced())
}

fn state_int(block: &McStructureBlock, keys: &[&str]) -> Option<i32> {
    keys.iter()
        .find_map(|key| block.states.get(*key))
        .and_then(|tag| tag.as_i32_coerced())
}

fn state_bool(block: &McStructureBlock, keys: &[&str]) -> bool {
    state_int(block, keys).is_some_and(|value| value != 0)
}

const CROSS_NAMES: &[&str] = &[
    "short_grass",
    "tall_grass",
    "tallgrass",
    "fern",
    "large_fern",
    "double_plant",
    "sunflower",
    "lilac",
    "rose_bush",
    "peony",
    "deadbush",
    "dead_bush",
    "short_dry_grass",
    "tall_dry_grass",
    "bush",
    "firefly_bush",
    "dandelion",
    "yellow_flower",
    "red_flower",
    "poppy",
    "blue_orchid",
    "allium",
    "azure_bluet",
    "red_tulip",
    "orange_tulip",
    "white_tulip",
    "pink_tulip",
    "oxeye_daisy",
    "cornflower",
    "lily_of_the_valley",
    "wither_rose",
    "torchflower",
    "torchflower_crop",
    "open_eyeblossom",
    "closed_eyeblossom",
    "pitcher_crop",
    "brown_mushroom",
    "red_mushroom",
    "crimson_fungus",
    "warped_fungus",
    "crimson_roots",
    "warped_roots",
    "nether_sprouts",
    "sweet_berry_bush",
    "reeds",
    "sugar_cane",
    "wheat",
    "carrots",
    "potatoes",
    "beetroot",
    "nether_wart",
    "melon_stem",
    "pumpkin_stem",
    "web",
    "cobweb",
    "seagrass",
    "kelp",
    "hanging_roots",
    "twisting_vines",
    "weeping_vines",
    "cave_vines",
    "cave_vines_body_with_berries",
    "cave_vines_head_with_berries",
    "bamboo_sapling",
    "fire",
    "soul_fire",
    "pointed_dripstone",
    "small_amethyst_bud",
    "medium_amethyst_bud",
    "large_amethyst_bud",
    "amethyst_cluster",
    "spore_blossom",
    "mangrove_propagule",
    "pale_hanging_moss",
    "cactus_flower",
];

/// Classify a block for rendering. The result depends on the identifier and
/// a few well-known states only, so it can be cached per palette entry.
pub fn block_shape(block: &McStructureBlock) -> BlockShape {
    // Custom identifiers may end in vanilla names (`demo:door`, `demo:stairs`)
    // without sharing their geometry or occlusion behavior.
    if custom_block(block) {
        return BlockShape::Cube { occludes: false };
    }
    if block.is_air() {
        return BlockShape::Air;
    }
    let name = block
        .name
        .rsplit_once(':')
        .map_or(block.name.as_str(), |(_, local)| local);
    if matches!(name, "light_block" | "structure_void") || name.starts_with("light_block_") {
        return BlockShape::Air;
    }
    if name.ends_with("_sapling") || name == "sapling" || CROSS_NAMES.contains(&name) {
        return BlockShape::Cross;
    }
    if name.contains("slab") && !name.contains("double") {
        let top = state_str(block, &["minecraft:vertical_half"]) == Some("top")
            || state_bool(block, &["top_slot_bit"]);
        return BlockShape::Boxes(if top {
            BoxShape::Top { height: 8 }
        } else {
            BoxShape::Bottom { height: 8 }
        });
    }
    if name.ends_with("_stairs") || name == "stairs" {
        let ascending = match state_int(block, &["weirdo_direction"]).unwrap_or(0) {
            0 => FaceDirection::East,
            1 => FaceDirection::West,
            2 => FaceDirection::South,
            _ => FaceDirection::North,
        };
        return BlockShape::Boxes(BoxShape::Stair {
            ascending,
            upside_down: state_bool(block, &["upside_down_bit"]),
        });
    }
    if name.ends_with("_fence_gate") || name == "fence_gate" {
        let direction = state_int(block, &["direction"])
            .or_else(
                || match state_str(block, &["minecraft:cardinal_direction"]) {
                    Some("east") | Some("west") => Some(1),
                    Some(_) => Some(0),
                    None => None,
                },
            )
            .unwrap_or(0);
        return BlockShape::Boxes(BoxShape::FenceGate {
            along_x: direction % 2 == 0,
        });
    }
    if name.ends_with("_fence") || name == "fence" {
        return BlockShape::Boxes(BoxShape::Fence);
    }
    if name.ends_with("_wall") || name == "cobblestone_wall" {
        return BlockShape::Boxes(BoxShape::Wall);
    }
    if name.contains("glass_pane") || name == "iron_bars" || name.ends_with("_bars") {
        return BlockShape::Boxes(BoxShape::Pane);
    }
    if name.ends_with("carpet") {
        return BlockShape::Boxes(BoxShape::Bottom { height: 1 });
    }
    if name == "snow_layer" {
        let layers = state_int(block, &["height"]).unwrap_or(0).clamp(0, 7) as u8;
        return BlockShape::Boxes(BoxShape::Bottom {
            height: (layers + 1) * 2,
        });
    }
    if name.ends_with("trapdoor") {
        if state_bool(block, &["open_bit"]) {
            return BlockShape::Cube { occludes: false };
        }
        return BlockShape::Boxes(if state_bool(block, &["upside_down_bit"]) {
            BoxShape::Top { height: 3 }
        } else {
            BoxShape::Bottom { height: 3 }
        });
    }
    if name.ends_with("pressure_plate") {
        return BlockShape::Boxes(BoxShape::Fixed([1, 0, 1, 15, 1, 15]));
    }
    if name.ends_with("rail") || matches!(name, "redstone_wire" | "waterlily" | "trip_wire") {
        return BlockShape::Boxes(BoxShape::Bottom { height: 1 });
    }
    if matches!(
        name,
        "pink_petals" | "leaf_litter" | "wildflowers" | "frog_spawn"
    ) {
        return BlockShape::Boxes(BoxShape::Bottom { height: 1 });
    }
    if matches!(name, "farmland" | "grass_path" | "dirt_path") {
        return BlockShape::Boxes(BoxShape::Bottom { height: 15 });
    }
    if name.ends_with("torch") {
        return BlockShape::Boxes(BoxShape::Fixed([7, 0, 7, 9, 10, 9]));
    }
    if matches!(name, "lantern" | "soul_lantern" | "copper_lantern")
        || name.ends_with("_copper_lantern")
    {
        return BlockShape::Boxes(BoxShape::Fixed([5, 0, 5, 11, 9, 11]));
    }
    if matches!(name, "chain" | "end_rod" | "lightning_rod") || name.ends_with("_chain") {
        return BlockShape::Boxes(BoxShape::Fixed([7, 0, 7, 9, 16, 9]));
    }
    if name.ends_with("candle") {
        return BlockShape::Boxes(BoxShape::Fixed([7, 0, 7, 9, 6, 9]));
    }
    if matches!(
        name,
        "chest" | "trapped_chest" | "ender_chest" | "copper_chest"
    ) || name.ends_with("_copper_chest")
    {
        return BlockShape::Boxes(BoxShape::Fixed([1, 0, 1, 15, 14, 15]));
    }
    if name == "cake" || name.ends_with("_cake") {
        return BlockShape::Boxes(BoxShape::Fixed([1, 0, 1, 15, 8, 15]));
    }
    if name == "bed" || name.ends_with("_bed") {
        return BlockShape::Boxes(BoxShape::Bottom { height: 9 });
    }
    if name == "enchanting_table" {
        return BlockShape::Boxes(BoxShape::Bottom { height: 12 });
    }
    if name == "end_portal" {
        return BlockShape::Boxes(BoxShape::Bottom { height: 1 });
    }
    if name == "portal" {
        return BlockShape::Boxes(BoxShape::Fixed(
            if state_str(block, &["portal_axis"]) == Some("z") {
                [6, 0, 0, 10, 16, 16]
            } else {
                [0, 0, 6, 16, 16, 10]
            },
        ));
    }
    if name == "end_portal_frame" {
        return BlockShape::Boxes(BoxShape::Bottom { height: 13 });
    }
    if name.starts_with("daylight_detector") {
        return BlockShape::Boxes(BoxShape::Bottom { height: 6 });
    }
    if name == "stonecutter_block" || name == "stonecutter" {
        return BlockShape::Boxes(BoxShape::Bottom { height: 9 });
    }
    if name == "flower_pot" {
        return BlockShape::Boxes(BoxShape::Fixed([5, 0, 5, 11, 6, 11]));
    }
    if name.ends_with("_button") || name == "button" {
        return BlockShape::Boxes(BoxShape::Fixed([5, 0, 6, 11, 2, 10]));
    }
    if block.is_translucent() || cutout_cube_name(name) || !occluding_cube_name(name) {
        return BlockShape::Cube { occludes: false };
    }
    BlockShape::Cube { occludes: true }
}

/// Full cubes drawn alpha-tested through their texture's holes (leaves,
/// legacy `leaves`/`leaves2` included): they never occlude, so the faces
/// behind the holes stay, and the greedy mesh needs no model per cell.
fn cutout_cube_name(name: &str) -> bool {
    name.starts_with("leaves") || name.ends_with("_leaves") || name.contains("_leaves_")
}

fn local_name(block: &McStructureBlock) -> &str {
    block
        .name
        .rsplit_once(':')
        .map_or(block.name.as_str(), |(_, local)| local)
}

fn custom_block(block: &McStructureBlock) -> bool {
    block
        .name
        .split_once(':')
        .is_some_and(|(namespace, _)| namespace != "minecraft")
}

/// Candidates are retained per cell so authored models and vanilla special
/// models can replace the fallback mesh. Ordinary transparent cubes keep the
/// greedy mesh without an instance for every water/glass voxel.
pub(crate) fn has_model_geometry(block: &McStructureBlock, shape: BlockShape) -> bool {
    shape != BlockShape::Air
        && (custom_block(block)
            || !shape.is_cube()
            || (!shape.occludes()
                && !block.is_translucent()
                && !cutout_cube_name(local_name(block))))
}

/// Classify model candidates once per palette instead of inspecting block
/// identifiers in voxel, face and ambient-occlusion traversals.
pub(crate) fn palette_model_candidates(
    palette: &[McStructureBlock],
    shapes: &[BlockShape],
) -> Vec<bool> {
    palette
        .iter()
        .zip(shapes)
        .map(|(block, shape)| has_model_geometry(block, *shape))
        .collect()
}

/// Blocks that need a nonoccluding fallback while their special model resolves,
/// including full-cube blocks whose textures contain holes.
fn occluding_cube_name(name: &str) -> bool {
    !(name.ends_with("_door")
        || name == "wooden_door"
        || name == "iron_door"
        || name.ends_with("ladder")
        || name == "vine"
        || name == "glow_lichen"
        || name == "sculk_vein"
        || name == "scaffolding"
        || name == "mob_spawner"
        || name == "spawner"
        || name == "trial_spawner"
        || name == "vault"
        || name == "mangrove_roots"
        || name == "barrier"
        || name == "beacon"
        || name == "conduit"
        || name.ends_with("_sign")
        || name.ends_with("_hanging_sign")
        || name.ends_with("banner")
        || name == "lever"
        || name.ends_with("_head")
        || name.ends_with("_skull")
        || name == "skull"
        || name == "cactus"
        || name == "bamboo"
        || name == "lectern"
        || name == "brewing_stand"
        || name == "hopper"
        || name == "cauldron"
        || name == "anvil"
        || name == "bell"
        || name == "campfire"
        || name == "soul_campfire"
        || matches!(
            name,
            "azalea"
                | "flowering_azalea"
                | "big_dripleaf"
                | "small_dripleaf_block"
                | "small_dripleaf"
                | "pitcher_plant"
                | "grindstone"
                | "stonecutter_block"
                | "chipped_anvil"
                | "damaged_anvil"
                | "cocoa"
                | "sea_pickle"
                | "turtle_egg"
                | "sniffer_egg"
                | "dragon_egg"
                | "chorus_plant"
                | "chorus_flower"
                | "composter"
                | "heavy_core"
                | "end_portal_frame"
                | "sculk_sensor"
                | "calibrated_sculk_sensor"
                | "sculk_shrieker"
                | "tripwire_hook"
                | "unpowered_repeater"
                | "powered_repeater"
                | "unpowered_comparator"
                | "powered_comparator"
                | "decorated_pot"
                | "piston"
                | "sticky_piston"
                | "piston_arm_collision"
                | "sticky_piston_arm_collision"
                | "dried_ghast"
        )
        || (name.contains("coral") && !name.ends_with("_block"))
        || name.ends_with("_shelf")
        || name.ends_with("shulker_box")
        || name.ends_with("copper_golem_statue")
        || name == "resin_clump")
}

/// Whether a fence, wall or pane in `family` connects toward `neighbor`.
pub fn connects_to(family: ConnectFamily, neighbor: BlockShape) -> bool {
    match neighbor {
        BlockShape::Cube { occludes } => occludes,
        BlockShape::Boxes(shape) => matches!(
            (family, shape.connect_family()),
            (ConnectFamily::Fence, Some(ConnectFamily::Fence))
                | (
                    ConnectFamily::Wall | ConnectFamily::Pane,
                    Some(ConnectFamily::Wall | ConnectFamily::Pane)
                )
        ),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NbtTag;

    fn block(name: &str) -> McStructureBlock {
        McStructureBlock {
            name: name.into(),
            states: Default::default(),
            version: 0,
        }
    }

    #[test]
    fn classifies_common_shapes() {
        assert_eq!(block_shape(&block("minecraft:air")), BlockShape::Air);
        assert_eq!(
            block_shape(&block("minecraft:stone")),
            BlockShape::Cube { occludes: true }
        );
        assert_eq!(
            block_shape(&block("minecraft:glass")),
            BlockShape::Cube { occludes: false }
        );
        assert_eq!(block_shape(&block("minecraft:poppy")), BlockShape::Cross);
        assert_eq!(
            block_shape(&block("minecraft:oak_sapling")),
            BlockShape::Cross
        );
        assert_eq!(
            block_shape(&block("minecraft:oak_fence")),
            BlockShape::Boxes(BoxShape::Fence)
        );
        assert_eq!(
            block_shape(&block("minecraft:white_carpet")),
            BlockShape::Boxes(BoxShape::Bottom { height: 1 })
        );
        assert_eq!(
            block_shape(&block("minecraft:double_stone_slab")),
            BlockShape::Cube { occludes: true }
        );
    }

    #[test]
    fn leaves_are_cutout_cubes_without_models() {
        for name in [
            "leaves",
            "leaves2",
            "oak_leaves",
            "azalea_leaves",
            "azalea_leaves_flowered",
            "cherry_leaves",
            "pale_oak_leaves",
        ] {
            let block = block(&format!("minecraft:{name}"));
            let shape = block_shape(&block);
            assert_eq!(shape, BlockShape::Cube { occludes: false }, "{name}");
            assert!(!has_model_geometry(&block, shape), "{name}");
        }
    }

    #[test]
    fn lantern_family_does_not_shrink_full_cube_lights() {
        for name in ["sea_lantern", "jack_o_lantern"] {
            let block = block(&format!("minecraft:{name}"));
            assert_eq!(block_shape(&block), BlockShape::Cube { occludes: true });
            assert!(!has_model_geometry(&block, block_shape(&block)));
        }
        for name in [
            "lantern",
            "soul_lantern",
            "copper_lantern",
            "waxed_oxidized_copper_lantern",
        ] {
            let block = block(&format!("minecraft:{name}"));
            assert!(matches!(block_shape(&block), BlockShape::Boxes(_)));
            assert!(has_model_geometry(&block, block_shape(&block)));
        }
    }

    #[test]
    fn copper_chests_are_model_candidates() {
        for name in [
            "copper_chest",
            "oxidized_copper_chest",
            "waxed_weathered_copper_chest",
        ] {
            let block = block(&format!("minecraft:{name}"));
            assert!(matches!(block_shape(&block), BlockShape::Boxes(_)));
            assert!(has_model_geometry(&block, block_shape(&block)));
        }
    }

    #[test]
    fn special_model_families_are_retained_without_occluding_neighbors() {
        for name in [
            "anvil",
            "chipped_anvil",
            "bell",
            "big_dripleaf",
            "small_dripleaf_block",
            "azalea",
            "flowering_azalea",
            "pitcher_plant",
            "grindstone",
            "brewing_stand",
            "hopper",
            "lectern",
            "cocoa",
            "sea_pickle",
            "turtle_egg",
            "dragon_egg",
            "composter",
            "sculk_sensor",
            "calibrated_sculk_sensor",
            "sculk_shrieker",
            "end_portal_frame",
            "decorated_pot",
            "tube_coral",
            "brain_coral_wall_fan",
            "standing_sign",
            "oak_hanging_sign",
            "powered_comparator",
            "cactus_flower",
            "dried_ghast",
            "oxidized_copper_golem_statue",
            "red_shulker_box",
            "piston_arm_collision",
            "portal",
            "end_portal",
        ] {
            let block = block(&format!("minecraft:{name}"));
            let shape = block_shape(&block);
            assert!(!shape.occludes(), "{name}");
            assert!(has_model_geometry(&block, shape), "{name}");
        }
    }

    #[test]
    fn slab_and_stair_states_select_their_half() {
        let mut slab = block("minecraft:oak_slab");
        assert_eq!(
            block_shape(&slab),
            BlockShape::Boxes(BoxShape::Bottom { height: 8 })
        );
        slab.states.insert(
            "minecraft:vertical_half".into(),
            NbtTag::String("top".into()),
        );
        assert_eq!(
            block_shape(&slab),
            BlockShape::Boxes(BoxShape::Top { height: 8 })
        );
        // Legacy, flattened and data-driven vanilla families share the shapes.
        let mut legacy = block("minecraft:stone_block_slab");
        legacy.states.insert("top_slot_bit".into(), NbtTag::Byte(1));
        assert_eq!(
            block_shape(&legacy),
            BlockShape::Boxes(BoxShape::Top { height: 8 })
        );
        for name in [
            "minecraft:stone_brick_slab",
            "minecraft:black_concrete_slab",
        ] {
            assert_eq!(
                block_shape(&block(name)),
                BlockShape::Boxes(BoxShape::Bottom { height: 8 }),
                "{name}"
            );
        }
        for name in [
            "minecraft:black_concrete_double_slab",
            "minecraft:smooth_stone_double_slab",
        ] {
            assert!(block_shape(&block(name)).occludes(), "{name}");
        }
        for name in ["minecraft:cobblestone_wall", "minecraft:andesite_wall"] {
            assert_eq!(
                block_shape(&block(name)),
                BlockShape::Boxes(BoxShape::Wall),
                "{name}"
            );
        }
        assert!(matches!(
            block_shape(&block("minecraft:black_concrete_stairs")),
            BlockShape::Boxes(BoxShape::Stair { .. })
        ));
        let mut stairs = block("minecraft:oak_stairs");
        stairs
            .states
            .insert("weirdo_direction".into(), NbtTag::Int(3));
        stairs
            .states
            .insert("upside_down_bit".into(), NbtTag::Byte(1));
        assert_eq!(
            block_shape(&stairs),
            BlockShape::Boxes(BoxShape::Stair {
                ascending: FaceDirection::North,
                upside_down: true
            })
        );
    }

    #[test]
    fn inventory_forms_come_from_the_placed_shapes() {
        let placed = |name: &str, connects| {
            let BlockShape::Boxes(shape) = block_shape(&block(name)) else {
                panic!("{name}");
            };
            let mut boxes = Vec::new();
            shape.boxes(connects, &mut boxes);
            boxes
        };
        // Slabs, carpets and every slab family draw their bottom half.
        for name in [
            "minecraft:stone_slab",
            "minecraft:black_concrete_slab",
            "minecraft:stone_brick_slab",
        ] {
            assert_eq!(
                inventory_shape(name),
                Some(vec![[0, 0, 0, 16, 8, 16]]),
                "{name}"
            );
        }
        assert_eq!(
            inventory_shape("minecraft:white_carpet"),
            Some(vec![[0, 0, 0, 16, 1, 16]])
        );
        // The stair is the default placed stair: a bottom half and a raised
        // east half, so its profile faces the camera.
        assert_eq!(
            inventory_shape("minecraft:oak_stairs"),
            Some(vec![[0, 0, 0, 16, 8, 16], [8, 8, 0, 16, 16, 16]])
        );
        assert_eq!(
            inventory_shape("minecraft:oak_stairs"),
            Some(placed("minecraft:oak_stairs", [false; 4]))
        );
        // Walls connect north and south, panes east and west.
        let wall = inventory_shape("minecraft:cobblestone_wall").unwrap();
        assert_eq!(
            wall,
            placed("minecraft:cobblestone_wall", [true, false, true, false])
        );
        assert_eq!(
            wall,
            vec![
                [4, 0, 4, 12, 16, 12],
                [5, 0, 0, 11, 14, 4],
                [5, 0, 12, 11, 14, 16]
            ]
        );
        assert_eq!(
            inventory_shape("minecraft:glass_pane"),
            Some(placed("minecraft:glass_pane", [false, true, false, true]))
        );
        // Fences: two posts at the ends joined by the placed bars' heights.
        assert_eq!(
            inventory_shape("minecraft:oak_fence"),
            Some(vec![
                [6, 0, 0, 10, 16, 4],
                [6, 0, 12, 10, 16, 16],
                [7, 6, 0, 9, 9, 16],
                [7, 12, 0, 9, 15, 16]
            ])
        );
        // Cubes, plants, gates, fixed fallbacks and custom blocks have none.
        for name in [
            "minecraft:stone",
            "minecraft:poppy",
            "minecraft:oak_fence_gate",
            "minecraft:lantern",
            "demo:stairs",
        ] {
            assert_eq!(inventory_shape(name), None, "{name}");
        }
    }

    #[test]
    fn fences_connect_to_fences_and_solid_blocks_only() {
        let fence = block_shape(&block("minecraft:oak_fence"));
        assert!(connects_to(ConnectFamily::Fence, fence));
        assert!(connects_to(
            ConnectFamily::Fence,
            block_shape(&block("minecraft:stone"))
        ));
        assert!(!connects_to(
            ConnectFamily::Fence,
            block_shape(&block("minecraft:glass"))
        ));
        let mut boxes = Vec::new();
        BoxShape::Fence.boxes([true, false, false, false], &mut boxes);
        assert_eq!(boxes.len(), 3);
    }
}

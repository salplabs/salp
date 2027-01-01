//! Pack-scoped index for Bedrock jigsaw world-generation resources.
//!
//! Path and identifier resolution lives here, beside the rest of the Bedrock
//! project index. Consumers receive an immutable view of one behavior pack and
//! never search project files themselves.

use std::collections::{BTreeMap, BTreeSet};

use salp_json::{JsonArray, JsonNode, JsonObject};
use serde_json::Value;
use thiserror::Error;

use crate::{BedrockProjectFile, PackRoots};

pub use salp_protocol::{JigsawDiagnosticSeverity, JigsawPackDiagnostic};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JigsawStructureDefinition {
    pub format_version: Option<String>,
    pub identifier: String,
    pub path: String,
    pub start_pool: String,
    pub start_jigsaw_name: Option<String>,
    pub max_depth: u32,
    pub max_horizontal_distance: u32,
    pub max_vertical_distance: Option<u32>,
    pub biome_filters: Option<Value>,
    pub step: Option<String>,
    pub terrain_adaptation: Option<String>,
    pub heightmap_projection: Option<JigsawHeightmapProjection>,
    pub dimensional_padding: Option<JigsawDimensionalPadding>,
    pub start_height: Option<JigsawStartHeight>,
    pub pool_aliases: Vec<JigsawPoolAlias>,
    pub liquid_settings: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JigsawHeightmapProjection {
    None,
    WorldSurface,
    OceanFloor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JigsawDimensionalPadding {
    pub top: i32,
    pub bottom: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JigsawAnchorPoint {
    AboveBottom(i32),
    BelowTop(i32),
    Absolute(i32),
    FromSea(i32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JigsawStartHeight {
    Constant(JigsawAnchorPoint),
    Uniform {
        min: JigsawAnchorPoint,
        max: JigsawAnchorPoint,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JigsawPoolAlias {
    Direct {
        alias: String,
        target: String,
    },
    Random {
        alias: String,
        targets: Vec<JigsawWeightedPool>,
    },
    RandomGroup {
        groups: Vec<JigsawWeightedAliasGroup>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JigsawWeightedPool {
    pub weight: u32,
    pub identifier: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JigsawWeightedAliasGroup {
    pub weight: u32,
    pub aliases: Vec<JigsawPoolAlias>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JigsawProjection {
    Rigid,
    TerrainMatching,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JigsawPoolElementKind {
    Empty,
    Feature {
        identifier: String,
    },
    Single {
        structure_path: String,
        processors: Option<String>,
        projection: JigsawProjection,
    },
    Unsupported {
        element_type: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JigsawPoolElement {
    pub weight: u32,
    pub kind: JigsawPoolElementKind,
    /// Position in the authored `elements` array. Malformed entries are
    /// skipped, so editors need this to write back to the right entry.
    pub source_index: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JigsawTemplatePool {
    pub format_version: Option<String>,
    pub identifier: String,
    pub path: String,
    pub fallback: Option<String>,
    pub elements: Vec<JigsawPoolElement>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct JigsawFeature {
    pub format_version: Option<String>,
    pub identifier: String,
    pub path: String,
    pub feature_type: String,
    pub structure_path: Option<String>,
    pub adjustment_radius: u32,
    pub facing_direction: Option<String>,
    pub rotate_around_center: bool,
    pub constraints: Option<Value>,
}

/// Vanilla and hardcoded features live in Minecraft's built-in feature
/// registry rather than in a behavior pack's `features/` directory.
pub(crate) fn is_vanilla_feature_identifier(identifier: &str) -> bool {
    identifier.starts_with("minecraft:")
}

#[derive(Debug, Clone, PartialEq)]
pub struct JigsawProcessorList {
    pub format_version: Option<String>,
    pub identifier: String,
    pub path: String,
    pub processors: Vec<JigsawProcessor>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum JigsawProcessor {
    Capped {
        delegate: Box<JigsawProcessor>,
        limit: JigsawIntProvider,
    },
    Rule {
        rules: Vec<JigsawProcessorRule>,
    },
    Unsupported {
        processor_type: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct JigsawProcessorRule {
    pub block_entity_modifier: Option<JigsawBlockEntityModifier>,
    pub input_predicate: Option<JigsawPredicate>,
    pub location_predicate: Option<JigsawPredicate>,
    pub position_predicate: Option<JigsawPositionPredicate>,
    pub output_state: Option<JigsawBlockState>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum JigsawPredicate {
    AlwaysTrue,
    BlockMatch {
        block: String,
    },
    BlockStateMatch {
        block_state: JigsawBlockState,
    },
    RandomBlockMatch {
        block: String,
        probability: f64,
    },
    RandomBlockStateMatch {
        block_state: JigsawBlockState,
        probability: f64,
    },
    TagMatch {
        tag: String,
    },
    Unsupported {
        predicate_type: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum JigsawPositionPredicate {
    AlwaysTrue,
    AxisAlignedLinear {
        axis: String,
        max_chance: f64,
        max_dist: i32,
        min_chance: f64,
        min_dist: i32,
    },
    Unsupported {
        predicate_type: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JigsawBlockEntityModifier {
    Passthrough,
    AppendLoot { loot_table: String },
    Unsupported { modifier_type: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JigsawIntProvider {
    Constant(i32),
    Uniform { min: i32, max: i32 },
}

#[derive(Debug, Clone, PartialEq)]
pub struct JigsawBlockState {
    pub name: String,
    pub states: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JigsawStructureSet {
    pub format_version: Option<String>,
    pub identifier: String,
    pub path: String,
    pub structures: Vec<JigsawWeightedStructure>,
    pub placement: Option<JigsawStructureSetPlacement>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JigsawWeightedStructure {
    pub weight: i32,
    pub identifier: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JigsawStructureSetPlacement {
    RandomSpread {
        salt: i32,
        spacing: u32,
        separation: u32,
        spread_type: String,
    },
    Unsupported {
        placement_type: String,
    },
}

/// Immutable world-generation view for one configured behavior pack.
#[derive(Debug, Clone)]
pub struct JigsawPackIndex {
    behavior_pack_root: String,
    pack_roots: PackRoots,
    structures: BTreeMap<String, JigsawStructureDefinition>,
    structures_by_path: BTreeMap<String, String>,
    pools: BTreeMap<String, JigsawTemplatePool>,
    processors: BTreeMap<String, JigsawProcessorList>,
    structure_sets: BTreeMap<String, JigsawStructureSet>,
    structure_sets_by_path: BTreeMap<String, String>,
    features: BTreeMap<String, JigsawFeature>,
    block_tags: BTreeMap<String, BTreeSet<String>>,
    /// `.mcstructure` templates, by their catalog file type.
    structure_files: BTreeSet<String>,
    /// Every jigsaw resource this view read (not block sources) and every
    /// template: the files a jigsaw editor presents.
    resource_paths: BTreeSet<String>,
    known_files: BTreeSet<String>,
    diagnostics: Vec<JigsawPackDiagnostic>,
}

/// The catalog file type of structure templates.
const STRUCTURE_TEMPLATE_TYPE: &str = "mcstructure";

/// Whether a [`JigsawPackIndex`] reads files of this type.
pub(crate) fn reads_file_type(file_type: &str) -> bool {
    file_type == STRUCTURE_TEMPLATE_TYPE || JigsawSourceKind::from_file_type(file_type).is_some()
}

/// What a catalog file type contributes to the jigsaw view. The catalog
/// decides which files have these types; this only names the parser.
#[derive(Debug, Clone, Copy)]
enum JigsawSourceKind {
    Structure,
    Pool,
    Processor,
    StructureSet,
    Feature,
    Block,
}

impl JigsawSourceKind {
    fn from_file_type(file_type: &str) -> Option<Self> {
        Some(match file_type {
            "jigsawStructure" => Self::Structure,
            "templatePool" => Self::Pool,
            "processorList" => Self::Processor,
            "structureSet" => Self::StructureSet,
            "feature" => Self::Feature,
            "block" => Self::Block,
            _ => return None,
        })
    }

    fn label(self) -> &'static str {
        match self {
            Self::Structure => "structure",
            Self::Pool => "pool",
            Self::Processor => "processor",
            Self::StructureSet => "structure_set",
            Self::Feature => "feature",
            Self::Block => "block source",
        }
    }
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum JigsawPackIndexError {
    #[error("the project does not configure a behavior pack")]
    MissingBehaviorPack,
    #[error("`{path}` is outside the configured behavior pack `{behavior_pack_root}`")]
    OutsideBehaviorPack {
        path: String,
        behavior_pack_root: String,
    },
}

impl JigsawPackIndex {
    /// Index the behavior pack owning `source_path` from a project snapshot.
    /// Files are picked by their catalog file type, like the project index
    /// does, so a pack's folder layout is never spelled out here.
    pub fn build(
        files: &[BedrockProjectFile],
        pack_roots: &PackRoots,
        source_path: &str,
    ) -> Result<Self, JigsawPackIndexError> {
        let catalog = crate::index_facts::indexing_catalog();
        let files = files
            .iter()
            .map(|file| (normalize_path(&file.path), file))
            .collect::<BTreeMap<_, _>>();
        let typed = files.iter().map(|(path, file)| {
            let file_type = catalog.and_then(|catalog| {
                catalog.classify_with_pack_roots(path, &file.source, pack_roots)
            });
            (path.clone(), file_type)
        });
        Self::from_typed_files(pack_roots, source_path, typed, |path| {
            let file = files.get(path).ok_or_else(String::new)?;
            salp_json::JsonDocument::parse_tolerant(file.source.clone(), Some(path))
                .map(std::sync::Arc::new)
                .map_err(|error| error.to_string())
        })
    }

    /// Index the behavior pack owning `source_path` from files already
    /// classified by catalog file type. `document` reads a jigsaw source's
    /// parse (a cached one, for the project index) or why it failed.
    pub(crate) fn from_typed_files<'a>(
        pack_roots: &PackRoots,
        source_path: &str,
        files: impl IntoIterator<Item = (String, Option<&'a str>)>,
        mut document: impl FnMut(&str) -> Result<std::sync::Arc<salp_json::JsonDocument>, String>,
    ) -> Result<Self, JigsawPackIndexError> {
        let behavior_pack_root = normalize_root(
            pack_roots
                .behavior_pack
                .as_deref()
                .ok_or(JigsawPackIndexError::MissingBehaviorPack)?,
        );
        let source_path = normalize_path(source_path);
        if !salp_project_config::pack_paths::is_under_pack(&source_path, &behavior_pack_root) {
            return Err(JigsawPackIndexError::OutsideBehaviorPack {
                path: source_path,
                behavior_pack_root,
            });
        }

        // Path order keeps duplicate-identifier precedence deterministic.
        let files = files
            .into_iter()
            .filter(|(path, _)| {
                salp_project_config::pack_paths::is_under_pack(path, &behavior_pack_root)
            })
            .collect::<BTreeMap<_, _>>();
        let mut index = Self {
            behavior_pack_root,
            pack_roots: pack_roots.clone(),
            structures: BTreeMap::new(),
            structures_by_path: BTreeMap::new(),
            pools: BTreeMap::new(),
            processors: BTreeMap::new(),
            structure_sets: BTreeMap::new(),
            structure_sets_by_path: BTreeMap::new(),
            features: BTreeMap::new(),
            block_tags: BTreeMap::new(),
            structure_files: files
                .iter()
                .filter(|(_, file_type)| **file_type == Some(STRUCTURE_TEMPLATE_TYPE))
                .map(|(path, _)| path.clone())
                .collect(),
            resource_paths: BTreeSet::new(),
            known_files: files.keys().cloned().collect(),
            diagnostics: Vec::new(),
        };
        index.resource_paths = index.structure_files.clone();

        for (path, file_type) in &files {
            let Some(kind) = file_type.and_then(JigsawSourceKind::from_file_type) else {
                continue;
            };
            if !matches!(kind, JigsawSourceKind::Block) {
                index.resource_paths.insert(path.clone());
            }
            let document = match document(path) {
                Ok(document) => document,
                Err(error) => {
                    index.error(path, format!("could not parse {}: {error}", kind.label()));
                    continue;
                }
            };
            let Some(value) = document.root() else {
                continue;
            };
            match kind {
                JigsawSourceKind::Structure => index.insert_structure(path, value),
                JigsawSourceKind::Pool => index.insert_pool(path, value),
                JigsawSourceKind::Processor => index.insert_processor(path, value),
                JigsawSourceKind::StructureSet => index.insert_structure_set(path, value),
                JigsawSourceKind::Feature => index.insert_feature(path, value),
                JigsawSourceKind::Block => index.insert_block_tags(value),
            }
        }
        index.validate_references();
        Ok(index)
    }

    /// Whether `source_path` belongs to this view's behavior pack.
    pub(crate) fn check_source_path(&self, source_path: &str) -> Result<(), JigsawPackIndexError> {
        let path = normalize_path(source_path);
        if salp_project_config::pack_paths::is_under_pack(&path, &self.behavior_pack_root) {
            Ok(())
        } else {
            Err(JigsawPackIndexError::OutsideBehaviorPack {
                path,
                behavior_pack_root: self.behavior_pack_root.clone(),
            })
        }
    }

    pub fn behavior_pack_root(&self) -> &str {
        &self.behavior_pack_root
    }

    pub(crate) fn structure_by_path(&self, path: &str) -> Option<&JigsawStructureDefinition> {
        let path = normalize_path(path);
        self.structures_by_path
            .get(&path)
            .and_then(|identifier| self.structures.get(identifier))
    }

    pub fn structure(&self, identifier: &str) -> Option<&JigsawStructureDefinition> {
        self.structures.get(identifier)
    }

    pub fn pool(&self, identifier: &str) -> Option<&JigsawTemplatePool> {
        self.pools.get(identifier)
    }

    pub(crate) fn processor(&self, identifier: &str) -> Option<&JigsawProcessorList> {
        self.processors.get(identifier)
    }

    pub fn structure_set(&self, identifier: &str) -> Option<&JigsawStructureSet> {
        self.structure_sets.get(identifier)
    }

    pub(crate) fn structure_set_by_path(&self, path: &str) -> Option<&JigsawStructureSet> {
        let path = normalize_path(path);
        self.structure_sets_by_path
            .get(&path)
            .and_then(|identifier| self.structure_sets.get(identifier))
    }

    pub fn feature(&self, identifier: &str) -> Option<&JigsawFeature> {
        self.features.get(identifier)
    }

    pub(crate) fn block_has_tag(&self, identifier: &str, tag: &str) -> bool {
        let identifier = normalize_block_identifier(identifier);
        self.block_tags
            .get(&identifier)
            .is_some_and(|tags| tags.contains(tag))
    }

    pub fn diagnostics(&self) -> &[JigsawPackDiagnostic] {
        &self.diagnostics
    }

    pub fn structures(&self) -> impl Iterator<Item = &JigsawStructureDefinition> {
        self.structures.values()
    }

    pub fn pools(&self) -> impl Iterator<Item = &JigsawTemplatePool> {
        self.pools.values()
    }

    pub fn processors(&self) -> impl Iterator<Item = &JigsawProcessorList> {
        self.processors.values()
    }

    pub fn structure_sets(&self) -> impl Iterator<Item = &JigsawStructureSet> {
        self.structure_sets.values()
    }

    /// Every structure template in this pack.
    pub(crate) fn structure_files(&self) -> impl Iterator<Item = &str> {
        self.structure_files.iter().map(String::as_str)
    }

    /// Whether `path` is a jigsaw resource or template of this pack.
    pub(crate) fn is_resource_path(&self, path: &str) -> bool {
        self.resource_paths.contains(&normalize_path(path))
    }

    pub(crate) fn contains_structure_file(&self, path: &str) -> bool {
        let path = normalize_path(path);
        salp_project_config::pack_paths::is_under_pack(&path, &self.behavior_pack_root)
            && self.known_files.contains(&path)
    }

    fn insert_structure(&mut self, path: &str, value: JsonNode<'_>) {
        let Some(body) = value.get("minecraft:jigsaw").and_then(JsonNode::as_object) else {
            return;
        };
        let Some(identifier) = description_identifier(body) else {
            self.error(path, "jigsaw definition is missing description.identifier");
            return;
        };
        let Some(start_pool) = body.get("start_pool").and_then(JsonNode::as_str) else {
            self.error(path, "jigsaw definition is missing start_pool");
            return;
        };
        let max_depth = body
            .get("max_depth")
            .and_then(JsonNode::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .unwrap_or(1)
            .clamp(1, 20);
        let (max_horizontal_distance, max_vertical_distance) =
            parse_max_distance(body.get("max_distance_from_center"));
        let definition = JigsawStructureDefinition {
            format_version: value
                .get("format_version")
                .and_then(JsonNode::as_str)
                .map(str::to_owned),
            identifier: identifier.clone(),
            path: path.to_owned(),
            start_pool: start_pool.to_owned(),
            start_jigsaw_name: body
                .get("start_jigsaw_name")
                .and_then(JsonNode::as_str)
                .map(str::to_owned),
            max_depth,
            max_horizontal_distance,
            max_vertical_distance,
            biome_filters: body.get("biome_filters").map(JsonNode::to_value),
            step: body
                .get("step")
                .and_then(JsonNode::as_str)
                .map(str::to_owned),
            terrain_adaptation: body
                .get("terrain_adaptation")
                .and_then(JsonNode::as_str)
                .map(str::to_owned),
            heightmap_projection: parse_heightmap_projection(body.get("heightmap_projection")),
            dimensional_padding: parse_dimensional_padding(body.get("dimensional_padding")),
            start_height: parse_start_height(body.get("start_height")),
            pool_aliases: parse_pool_aliases(body.get("pool_aliases"), path, &mut self.diagnostics),
            liquid_settings: body
                .get("liquid_settings")
                .and_then(JsonNode::as_str)
                .map(str::to_owned),
        };
        if let Some(previous) = self.structures.insert(identifier.clone(), definition) {
            self.structures_by_path.remove(&previous.path);
            self.error(
                path,
                format!("duplicate jigsaw identifier `{identifier}` in behavior pack"),
            );
        }
        self.structures_by_path.insert(path.to_owned(), identifier);
    }

    fn insert_pool(&mut self, path: &str, value: JsonNode<'_>) {
        let Some(body) = value
            .get("minecraft:template_pool")
            .and_then(JsonNode::as_object)
        else {
            return;
        };
        let Some(identifier) = description_identifier(body) else {
            self.error(path, "template pool is missing description.identifier");
            return;
        };
        let mut elements = Vec::new();
        for (source_index, entry) in body
            .get("elements")
            .and_then(JsonNode::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            let weight = entry
                .get("weight")
                .and_then(JsonNode::as_u64)
                .and_then(|value| u32::try_from(value).ok())
                .unwrap_or(1);
            let Some(element) = entry.get("element").and_then(JsonNode::as_object) else {
                self.error(path, "template pool element is missing element data");
                continue;
            };
            let element_type = element
                .get("element_type")
                .and_then(JsonNode::as_str)
                .unwrap_or("minecraft:single_pool_element");
            let kind = match element_type {
                "minecraft:empty_pool_element" => JigsawPoolElementKind::Empty,
                "minecraft:feature_pool_element" => JigsawPoolElementKind::Feature {
                    identifier: element
                        .get("feature")
                        .and_then(JsonNode::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                },
                "minecraft:single_pool_element" => {
                    let Some(location) = element.get("location").and_then(JsonNode::as_str) else {
                        self.error(path, "single pool element is missing location");
                        continue;
                    };
                    let Some(structure_path) = self.structure_path("templatePool", path, location)
                    else {
                        self.error(path, format!("cannot resolve structure `{location}`"));
                        continue;
                    };
                    let projection = element
                        .get("projection")
                        .or_else(|| entry.get("projection"))
                        .and_then(JsonNode::as_str)
                        .map(|value| value.trim_start_matches("minecraft:"))
                        .unwrap_or("rigid");
                    JigsawPoolElementKind::Single {
                        structure_path,
                        processors: element
                            .get("processors")
                            .and_then(JsonNode::as_str)
                            .filter(|value| !value.is_empty())
                            .map(str::to_owned),
                        projection: if projection == "terrain_matching" {
                            JigsawProjection::TerrainMatching
                        } else {
                            JigsawProjection::Rigid
                        },
                    }
                }
                other => JigsawPoolElementKind::Unsupported {
                    element_type: other.to_owned(),
                },
            };
            elements.push(JigsawPoolElement {
                weight,
                kind,
                source_index,
            });
        }
        let pool = JigsawTemplatePool {
            format_version: value
                .get("format_version")
                .and_then(JsonNode::as_str)
                .map(str::to_owned),
            identifier: identifier.clone(),
            path: path.to_owned(),
            fallback: body
                .get("fallback")
                .and_then(JsonNode::as_str)
                .filter(|value| !value.is_empty() && *value != "minecraft:empty")
                .map(str::to_owned),
            elements,
        };
        if self.pools.insert(identifier.clone(), pool).is_some() {
            self.error(
                path,
                format!("duplicate template pool identifier `{identifier}` in behavior pack"),
            );
        }
    }

    fn insert_processor(&mut self, path: &str, value: JsonNode<'_>) {
        let Some(body) = value
            .get("minecraft:processor_list")
            .and_then(JsonNode::as_object)
        else {
            return;
        };
        let Some(identifier) = description_identifier(body) else {
            self.error(path, "processor list is missing description.identifier");
            return;
        };
        let processor = JigsawProcessorList {
            format_version: value
                .get("format_version")
                .and_then(JsonNode::as_str)
                .map(str::to_owned),
            identifier: identifier.clone(),
            path: path.to_owned(),
            processors: parse_processors(body.get("processors"), path, &mut self.diagnostics),
        };
        if self
            .processors
            .insert(identifier.clone(), processor)
            .is_some()
        {
            self.error(
                path,
                format!("duplicate processor identifier `{identifier}` in behavior pack"),
            );
        }
    }

    fn insert_structure_set(&mut self, path: &str, value: JsonNode<'_>) {
        let Some(body) = value
            .get("minecraft:structure_set")
            .and_then(JsonNode::as_object)
        else {
            return;
        };
        let Some(identifier) = description_identifier(body) else {
            self.error(path, "structure set is missing description.identifier");
            return;
        };
        let structures = body
            .get("structures")
            .and_then(JsonNode::as_array)
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                Some(JigsawWeightedStructure {
                    weight: entry
                        .get("weight")
                        .and_then(JsonNode::as_i64)
                        .and_then(|value| i32::try_from(value).ok())
                        .unwrap_or(1),
                    identifier: entry
                        .get("structure")
                        .and_then(JsonNode::as_str)?
                        .to_owned(),
                })
            })
            .collect();
        let placement =
            parse_structure_set_placement(body.get("placement"), path, &mut self.diagnostics);
        let set = JigsawStructureSet {
            format_version: value
                .get("format_version")
                .and_then(JsonNode::as_str)
                .map(str::to_owned),
            identifier: identifier.clone(),
            path: path.to_owned(),
            structures,
            placement,
        };
        if let Some(previous) = self.structure_sets.insert(identifier.clone(), set) {
            self.structure_sets_by_path.remove(&previous.path);
            self.error(
                path,
                format!("duplicate structure set identifier `{identifier}` in behavior pack"),
            );
        }
        self.structure_sets_by_path
            .insert(path.to_owned(), identifier);
    }

    fn insert_feature(&mut self, path: &str, value: JsonNode<'_>) {
        let Some((feature_type, body)) = value.as_object().and_then(|value| {
            value.iter().find_map(|(key, value)| {
                key.starts_with("minecraft:")
                    .then(|| Some((key, value.as_object()?)))
                    .flatten()
            })
        }) else {
            return;
        };
        let Some(identifier) = description_identifier(body) else {
            return;
        };
        let structure_path = (feature_type == "minecraft:structure_template_feature")
            .then(|| {
                body.get("structure_name")
                    .and_then(JsonNode::as_str)
                    .filter(|value| !value.is_empty())
                    .and_then(|value| self.structure_path("feature", path, value))
            })
            .flatten();
        let feature = JigsawFeature {
            format_version: value
                .get("format_version")
                .and_then(JsonNode::as_str)
                .map(str::to_owned),
            identifier: identifier.clone(),
            path: path.to_owned(),
            feature_type: feature_type.to_owned(),
            structure_path,
            adjustment_radius: body
                .get("adjustment_radius")
                .and_then(as_u32)
                .unwrap_or(0)
                .min(16),
            facing_direction: body
                .get("facing_direction")
                .and_then(JsonNode::as_str)
                .map(str::to_owned),
            rotate_around_center: body
                .get("rotate_around_center")
                .and_then(JsonNode::as_bool)
                .unwrap_or(false),
            constraints: body.get("constraints").map(JsonNode::to_value),
        };
        if self.features.insert(identifier.clone(), feature).is_some() {
            self.error(
                path,
                format!("duplicate feature identifier `{identifier}` in behavior pack"),
            );
        }
    }

    fn insert_block_tags(&mut self, value: JsonNode<'_>) {
        if let Some(blocks) = value.get("blocks").and_then(JsonNode::as_object) {
            for (identifier, definition) in blocks {
                self.insert_block_tag_definition(identifier, definition);
            }
        }
        if let Some(block) = value.get("minecraft:block") {
            if let Some(identifier) = block
                .pointer("/description/identifier")
                .and_then(JsonNode::as_str)
            {
                self.insert_block_tag_definition(identifier, block);
            }
        }
    }

    fn insert_block_tag_definition(&mut self, identifier: &str, definition: JsonNode<'_>) {
        let tags = definition
            .pointer("/components/minecraft:tags/tags")
            .or_else(|| definition.pointer("/minecraft:block/components/minecraft:tags/tags"))
            .or_else(|| definition.pointer("/components/tags/tags"))
            .or_else(|| definition.pointer("/minecraft:block/components/tags/tags"))
            .and_then(JsonNode::as_array);
        let Some(tags) = tags else { return };
        let tags = tags
            .iter()
            .filter_map(JsonNode::as_str)
            .map(str::to_owned)
            .collect::<BTreeSet<_>>();
        self.block_tags
            .entry(normalize_block_identifier(identifier))
            .or_default()
            .extend(tags);
    }

    pub(crate) fn missing_fallback(
        &self,
        pool: &JigsawTemplatePool,
        is_alias: impl FnOnce(&str) -> bool,
    ) -> Option<JigsawPackDiagnostic> {
        let fallback = pool.fallback.as_deref()?;
        (!self.pools.contains_key(fallback) && !is_alias(fallback)).then(|| JigsawPackDiagnostic {
            severity: JigsawDiagnosticSeverity::Error,
            path: pool.path.clone(),
            message: format!("fallback pool `{fallback}` is not indexed in this behavior pack"),
        })
    }

    /// Mark aliases whose targets all lead to pools. Combining one edge
    /// from each of two alternative groups cannot prove a fallback exists.
    pub(crate) fn fallback_aliases<'a>(
        &self,
        aliases: &'a BTreeMap<String, Vec<String>>,
    ) -> BTreeSet<&'a str> {
        let mut incoming = BTreeMap::<&str, Vec<&str>>::new();
        let mut remaining = BTreeMap::new();
        let mut pending = Vec::new();
        for (alias, targets) in aliases {
            let alias = alias.as_str();
            let mut count = 0;
            for target in targets {
                if !self.pools.contains_key(target) {
                    count += 1;
                    incoming.entry(target).or_default().push(alias);
                }
            }
            if count == 0 {
                pending.push(alias);
            } else {
                remaining.insert(alias, count);
            }
        }
        let mut valid = BTreeSet::new();
        while let Some(alias) = pending.pop() {
            valid.insert(alias);
            for parent in incoming.remove(alias).into_iter().flatten() {
                let count = remaining.get_mut(parent).expect("recorded incoming link");
                *count -= 1;
                if *count == 0 {
                    pending.push(parent);
                }
            }
        }
        valid
    }

    fn validate_references(&mut self) {
        let structures = self.structures.values().cloned().collect::<Vec<_>>();
        let mut pack_aliases = BTreeSet::new();
        for structure in structures {
            let aliases = structure.alias_targets();
            if !self.pools.contains_key(&structure.start_pool)
                && !aliases.contains_key(&structure.start_pool)
            {
                self.error(
                    &structure.path,
                    format!(
                        "start pool `{}` is not indexed in this behavior pack",
                        structure.start_pool
                    ),
                );
            }
            for target in aliases.values().flatten() {
                if !self.pools.contains_key(target) && !aliases.contains_key(target) {
                    self.error(
                        &structure.path,
                        format!(
                            "pool alias target `{target}` is not indexed in this behavior pack"
                        ),
                    );
                }
            }
            pack_aliases.extend(
                self.fallback_aliases(&aliases)
                    .into_iter()
                    .map(str::to_owned),
            );
        }
        let pools = self.pools.values().cloned().collect::<Vec<_>>();
        for pool in pools {
            // The preview checks aliases again in the selected structure's scope.
            if let Some(diagnostic) = self.missing_fallback(&pool, |id| pack_aliases.contains(id)) {
                self.diagnostics.push(diagnostic);
            }
            for element in &pool.elements {
                match &element.kind {
                    JigsawPoolElementKind::Single {
                        structure_path,
                        processors,
                        projection,
                    } => {
                        if !self.known_files.contains(structure_path) {
                            self.error(
                                &pool.path,
                                format!("structure `{structure_path}` is not indexed in this behavior pack"),
                            );
                        }
                        if let Some(processors) = processors {
                            if !self.processors.contains_key(processors) {
                                self.error(
                                    &pool.path,
                                    format!("processor list `{processors}` is not indexed in this behavior pack"),
                                );
                            }
                        }
                        if *projection == JigsawProjection::TerrainMatching {
                            self.warning(
                                &pool.path,
                                "terrain_matching projection is previewed as rigid",
                            );
                        }
                    }
                    JigsawPoolElementKind::Feature { identifier } => {
                        match self.features.get(identifier).cloned() {
                            None if is_vanilla_feature_identifier(identifier) => self.warning(
                                &pool.path,
                                format!(
                                    "vanilla or hardcoded feature `{identifier}` cannot be materialized in a structure-only preview"
                                ),
                            ),
                            None => self.error(
                                &pool.path,
                                format!(
                                    "feature `{identifier}` is not indexed in this behavior pack"
                                ),
                            ),
                            Some(feature) if feature.structure_path.is_none() => self.warning(
                                &feature.path,
                                "feature pool element does not reference a structure template",
                            ),
                            Some(_) => {}
                        }
                    }
                    JigsawPoolElementKind::Unsupported { element_type } => self.warning(
                        &pool.path,
                        format!("pool element type `{element_type}` is not supported by the preview assembler"),
                    ),
                    JigsawPoolElementKind::Empty => {}
                }
            }
        }
        let features = self.features.values().cloned().collect::<Vec<_>>();
        for feature in features {
            if let Some(structure_path) = &feature.structure_path {
                if !self.known_files.contains(structure_path) {
                    self.error(
                        &feature.path,
                        format!("feature structure `{structure_path}` is not indexed in this behavior pack"),
                    );
                }
            }
        }
        let structure_sets = self.structure_sets.values().cloned().collect::<Vec<_>>();
        for structure_set in structure_sets {
            for structure in &structure_set.structures {
                if !self.structures.contains_key(&structure.identifier) {
                    self.error(
                        &structure_set.path,
                        format!(
                            "structure `{}` is not indexed in this behavior pack",
                            structure.identifier
                        ),
                    );
                }
            }
            if let Some(JigsawStructureSetPlacement::Unsupported { placement_type }) =
                &structure_set.placement
            {
                self.warning(
                    &structure_set.path,
                    format!("structure set placement `{placement_type}` is not supported"),
                );
            }
        }
    }

    /// The template a `location` names, resolved by the `structurePath`
    /// cache rule of `file_type` so the preview and feature groups agree.
    fn structure_path(&self, file_type: &str, path: &str, location: &str) -> Option<String> {
        let instructions = crate::project_index::compiled_lightning(
            crate::index_facts::indexing_catalog()?,
            file_type,
        )?;
        let resolved = instructions.transform_value(
            "structurePath",
            location.trim(),
            &self.pack_roots,
            &self.known_files,
            path,
        )?;
        Some(normalize_path(&resolved))
    }

    fn error(&mut self, path: &str, message: impl Into<String>) {
        self.diagnostics.push(JigsawPackDiagnostic {
            severity: JigsawDiagnosticSeverity::Error,
            path: path.to_owned(),
            message: message.into(),
        });
    }

    fn warning(&mut self, path: &str, message: impl Into<String>) {
        self.diagnostics.push(JigsawPackDiagnostic {
            severity: JigsawDiagnosticSeverity::Warning,
            path: path.to_owned(),
            message: message.into(),
        });
    }
}

fn description_identifier(body: JsonObject<'_>) -> Option<String> {
    body.get("description")
        .and_then(JsonNode::as_object)
        .and_then(|description| description.get("identifier"))
        .and_then(JsonNode::as_str)
        .map(str::to_owned)
}

fn parse_heightmap_projection(value: Option<JsonNode<'_>>) -> Option<JigsawHeightmapProjection> {
    match value.and_then(JsonNode::as_str) {
        Some("none") => Some(JigsawHeightmapProjection::None),
        Some("world_surface") => Some(JigsawHeightmapProjection::WorldSurface),
        Some("ocean_floor") => Some(JigsawHeightmapProjection::OceanFloor),
        _ => None,
    }
}

fn parse_dimensional_padding(value: Option<JsonNode<'_>>) -> Option<JigsawDimensionalPadding> {
    let value = value?;
    if value.is_number() {
        return value.as_i64().and_then(|value| {
            i32::try_from(value)
                .ok()
                .map(|padding| JigsawDimensionalPadding {
                    top: padding,
                    bottom: padding,
                })
        });
    }
    let value = value.as_object()?;
    Some(JigsawDimensionalPadding {
        top: value.get("top").and_then(as_i32).unwrap_or(0),
        bottom: value.get("bottom").and_then(as_i32).unwrap_or(0),
    })
}

fn parse_start_height(value: Option<JsonNode<'_>>) -> Option<JigsawStartHeight> {
    let value = value?.as_object()?;
    match value.get("type").and_then(JsonNode::as_str) {
        Some("constant") => value
            .get("value")
            .and_then(parse_anchor_point)
            .map(JigsawStartHeight::Constant),
        Some("uniform") => {
            let value = value.get("value")?.as_object()?;
            Some(JigsawStartHeight::Uniform {
                min: value.get("min").and_then(parse_anchor_point)?,
                max: value.get("max").and_then(parse_anchor_point)?,
            })
        }
        _ => None,
    }
}

fn parse_anchor_point(value: JsonNode<'_>) -> Option<JigsawAnchorPoint> {
    let value = value.as_object()?;
    if let Some(value) = value.get("above_bottom").and_then(as_i32) {
        return Some(JigsawAnchorPoint::AboveBottom(value));
    }
    if let Some(value) = value.get("below_top").and_then(as_i32) {
        return Some(JigsawAnchorPoint::BelowTop(value));
    }
    if let Some(value) = value.get("absolute").and_then(as_i32) {
        return Some(JigsawAnchorPoint::Absolute(value));
    }
    value
        .get("from_sea")
        .and_then(as_i32)
        .map(JigsawAnchorPoint::FromSea)
}

fn parse_pool_aliases(
    value: Option<JsonNode<'_>>,
    path: &str,
    diagnostics: &mut Vec<JigsawPackDiagnostic>,
) -> Vec<JigsawPoolAlias> {
    value
        .and_then(JsonNode::as_array)
        .map(|aliases| {
            aliases
                .iter()
                .filter_map(|alias| parse_pool_alias(alias, path, diagnostics))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_pool_alias(
    value: JsonNode<'_>,
    path: &str,
    diagnostics: &mut Vec<JigsawPackDiagnostic>,
) -> Option<JigsawPoolAlias> {
    let value = value.as_object()?;
    if let (Some(alias), Some(target)) = (
        value.get("alias").and_then(JsonNode::as_str),
        value.get("target").and_then(JsonNode::as_str),
    ) {
        return Some(JigsawPoolAlias::Direct {
            alias: alias.to_owned(),
            target: target.to_owned(),
        });
    }
    if let Some(alias) = value.get("alias").and_then(JsonNode::as_str) {
        if let Some(targets) = value.get("targets").and_then(JsonNode::as_array) {
            return Some(JigsawPoolAlias::Random {
                alias: alias.to_owned(),
                targets: parse_weighted_pools(targets),
            });
        }
    }
    if let Some(groups) = value.get("groups").and_then(JsonNode::as_array) {
        return Some(JigsawPoolAlias::RandomGroup {
            groups: groups
                .iter()
                .filter_map(|group| {
                    let group = group.as_object()?;
                    let aliases = group.get("data").and_then(JsonNode::as_array)?;
                    Some(JigsawWeightedAliasGroup {
                        weight: group.get("weight").and_then(as_u32).unwrap_or(1),
                        aliases: aliases
                            .iter()
                            .filter_map(|alias| parse_pool_alias(alias, path, diagnostics))
                            .collect(),
                    })
                })
                .collect(),
        });
    }
    diagnostics.push(JigsawPackDiagnostic {
        severity: JigsawDiagnosticSeverity::Warning,
        path: path.to_owned(),
        message: "unrecognized jigsaw pool alias was ignored".into(),
    });
    None
}

fn parse_weighted_pools(values: JsonArray<'_>) -> Vec<JigsawWeightedPool> {
    values
        .iter()
        .filter_map(|value| {
            let value = value.as_object()?;
            Some(JigsawWeightedPool {
                weight: value.get("weight").and_then(as_u32).unwrap_or(1),
                identifier: value.get("data").and_then(JsonNode::as_str)?.to_owned(),
            })
        })
        .collect()
}

fn parse_processors(
    value: Option<JsonNode<'_>>,
    path: &str,
    diagnostics: &mut Vec<JigsawPackDiagnostic>,
) -> Vec<JigsawProcessor> {
    value
        .and_then(JsonNode::as_array)
        .map(|processors| {
            processors
                .iter()
                .map(|processor| parse_processor(processor, path, diagnostics))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_processor(
    value: JsonNode<'_>,
    path: &str,
    diagnostics: &mut Vec<JigsawPackDiagnostic>,
) -> JigsawProcessor {
    let Some(value) = value.as_object() else {
        diagnostics.push(JigsawPackDiagnostic {
            severity: JigsawDiagnosticSeverity::Warning,
            path: path.to_owned(),
            message: "processor entry is not an object".into(),
        });
        return JigsawProcessor::Unsupported {
            processor_type: "<invalid>".into(),
        };
    };
    match value
        .get("processor_type")
        .and_then(JsonNode::as_str)
        .unwrap_or("<missing>")
    {
        "minecraft:capped" => JigsawProcessor::Capped {
            delegate: Box::new(
                value
                    .get("delegate")
                    .map(|delegate| parse_processor(delegate, path, diagnostics))
                    .unwrap_or(JigsawProcessor::Unsupported {
                        processor_type: "<missing delegate>".into(),
                    }),
            ),
            limit: value
                .get("limit")
                .and_then(parse_int_provider)
                .unwrap_or(JigsawIntProvider::Constant(i32::MAX)),
        },
        "minecraft:rule" => JigsawProcessor::Rule {
            rules: value
                .get("rules")
                .and_then(JsonNode::as_array)
                .into_iter()
                .flatten()
                .filter_map(|rule| parse_processor_rule(rule, path, diagnostics))
                .collect(),
        },
        processor_type => {
            diagnostics.push(JigsawPackDiagnostic {
                severity: JigsawDiagnosticSeverity::Warning,
                path: path.to_owned(),
                message: format!("processor type `{processor_type}` is not supported"),
            });
            JigsawProcessor::Unsupported {
                processor_type: processor_type.to_owned(),
            }
        }
    }
}

fn parse_processor_rule(
    value: JsonNode<'_>,
    path: &str,
    diagnostics: &mut Vec<JigsawPackDiagnostic>,
) -> Option<JigsawProcessorRule> {
    let value = value.as_object()?;
    Some(JigsawProcessorRule {
        block_entity_modifier: value
            .get("block_entity_modifier")
            .and_then(|value| parse_block_entity_modifier(value, path, diagnostics)),
        input_predicate: match value.get("input_predicate") {
            Some(predicate) => Some(parse_predicate(predicate, path, diagnostics)?),
            None => None,
        },
        location_predicate: match value.get("location_predicate") {
            Some(predicate) => Some(parse_predicate(predicate, path, diagnostics)?),
            None => None,
        },
        position_predicate: value
            .get("position_predicate")
            .and_then(|value| parse_position_predicate(value, path, diagnostics)),
        output_state: value.get("output_state").and_then(parse_block_state),
    })
}

fn parse_block_entity_modifier(
    value: JsonNode<'_>,
    path: &str,
    diagnostics: &mut Vec<JigsawPackDiagnostic>,
) -> Option<JigsawBlockEntityModifier> {
    let value = value.as_object()?;
    Some(
        match value
            .get("type")
            .and_then(JsonNode::as_str)
            .unwrap_or("<missing>")
        {
            "minecraft:passthrough" => JigsawBlockEntityModifier::Passthrough,
            "minecraft:append_loot" => JigsawBlockEntityModifier::AppendLoot {
                loot_table: value
                    .get("loot_table")
                    .and_then(JsonNode::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            },
            modifier_type => {
                diagnostics.push(JigsawPackDiagnostic {
                    severity: JigsawDiagnosticSeverity::Warning,
                    path: path.to_owned(),
                    message: format!("block entity modifier `{modifier_type}` is not supported"),
                });
                JigsawBlockEntityModifier::Unsupported {
                    modifier_type: modifier_type.to_owned(),
                }
            }
        },
    )
}

fn parse_predicate(
    value: JsonNode<'_>,
    path: &str,
    diagnostics: &mut Vec<JigsawPackDiagnostic>,
) -> Option<JigsawPredicate> {
    let value = value.as_object()?;
    let predicate_type = value
        .get("predicate_type")
        .and_then(JsonNode::as_str)
        .unwrap_or("<missing>");
    let mut block_state = || {
        let state = value.get("block_state").and_then(parse_block_state);
        if state.is_none() {
            diagnostics.push(JigsawPackDiagnostic {
                severity: JigsawDiagnosticSeverity::Warning,
                path: path.to_owned(),
                message: format!("skipping rule: `{predicate_type}` requires a valid block_state"),
            });
        }
        state
    };
    Some(match predicate_type {
        "minecraft:always_true" => JigsawPredicate::AlwaysTrue,
        "minecraft:block_match" => JigsawPredicate::BlockMatch {
            block: value
                .get("block")
                .and_then(JsonNode::as_str)
                .unwrap_or_default()
                .to_owned(),
        },
        "minecraft:blockstate_match" => JigsawPredicate::BlockStateMatch {
            block_state: block_state()?,
        },
        "minecraft:random_block_match" => JigsawPredicate::RandomBlockMatch {
            block: value
                .get("block")
                .and_then(JsonNode::as_str)
                .unwrap_or_default()
                .to_owned(),
            probability: value
                .get("probability")
                .and_then(JsonNode::as_f64)
                .unwrap_or(1.0),
        },
        "minecraft:random_blockstate_match" => JigsawPredicate::RandomBlockStateMatch {
            block_state: block_state()?,
            probability: value
                .get("probability")
                .and_then(JsonNode::as_f64)
                .unwrap_or(1.0),
        },
        "minecraft:tag_match" => JigsawPredicate::TagMatch {
            tag: value
                .get("tag")
                .and_then(JsonNode::as_str)
                .unwrap_or_default()
                .to_owned(),
        },
        predicate_type => {
            diagnostics.push(JigsawPackDiagnostic {
                severity: JigsawDiagnosticSeverity::Warning,
                path: path.to_owned(),
                message: format!("predicate type `{predicate_type}` is not supported"),
            });
            JigsawPredicate::Unsupported {
                predicate_type: predicate_type.to_owned(),
            }
        }
    })
}

fn parse_position_predicate(
    value: JsonNode<'_>,
    path: &str,
    diagnostics: &mut Vec<JigsawPackDiagnostic>,
) -> Option<JigsawPositionPredicate> {
    let value = value.as_object()?;
    Some(
        match value
            .get("predicate_type")
            .and_then(JsonNode::as_str)
            .unwrap_or("<missing>")
        {
            "minecraft:always_true" => JigsawPositionPredicate::AlwaysTrue,
            "minecraft:axis_aligned_linear_pos" => JigsawPositionPredicate::AxisAlignedLinear {
                axis: value
                    .get("axis")
                    .and_then(JsonNode::as_str)
                    .unwrap_or("y")
                    .to_owned(),
                max_chance: value
                    .get("max_chance")
                    .and_then(JsonNode::as_f64)
                    .unwrap_or(1.0),
                max_dist: value.get("max_dist").and_then(as_i32).unwrap_or(0),
                min_chance: value
                    .get("min_chance")
                    .and_then(JsonNode::as_f64)
                    .unwrap_or(1.0),
                min_dist: value.get("min_dist").and_then(as_i32).unwrap_or(0),
            },
            predicate_type => {
                diagnostics.push(JigsawPackDiagnostic {
                    severity: JigsawDiagnosticSeverity::Warning,
                    path: path.to_owned(),
                    message: format!("position predicate `{predicate_type}` is not supported"),
                });
                JigsawPositionPredicate::Unsupported {
                    predicate_type: predicate_type.to_owned(),
                }
            }
        },
    )
}

fn parse_block_state(value: JsonNode<'_>) -> Option<JigsawBlockState> {
    if let Some(name) = value.as_str() {
        return Some(JigsawBlockState {
            name: name.to_owned(),
            states: Value::Object(serde_json::Map::new()),
        });
    }
    let value = value.as_object()?;
    Some(JigsawBlockState {
        name: value.get("name").and_then(JsonNode::as_str)?.to_owned(),
        states: value
            .get("states")
            .map_or_else(|| Value::Object(serde_json::Map::new()), JsonNode::to_value),
    })
}

fn parse_int_provider(value: JsonNode<'_>) -> Option<JigsawIntProvider> {
    if let Some(value) = as_i32(value) {
        return Some(JigsawIntProvider::Constant(value));
    }
    let value = value.as_object()?;
    match value.get("type").and_then(JsonNode::as_str) {
        Some("constant") => value
            .get("value")
            .and_then(as_i32)
            .map(JigsawIntProvider::Constant),
        Some("uniform") => Some(JigsawIntProvider::Uniform {
            min: value.get("minimum_inclusive").and_then(as_i32)?,
            max: value.get("maximum_inclusive").and_then(as_i32)?,
        }),
        _ => None,
    }
}

fn parse_structure_set_placement(
    value: Option<JsonNode<'_>>,
    path: &str,
    diagnostics: &mut Vec<JigsawPackDiagnostic>,
) -> Option<JigsawStructureSetPlacement> {
    let value = value?.as_object()?;
    let placement_type = value
        .get("type")
        .and_then(JsonNode::as_str)
        .unwrap_or("<missing>");
    if placement_type != "minecraft:random_spread" {
        diagnostics.push(JigsawPackDiagnostic {
            severity: JigsawDiagnosticSeverity::Warning,
            path: path.to_owned(),
            message: format!("structure set placement `{placement_type}` is not supported"),
        });
        return Some(JigsawStructureSetPlacement::Unsupported {
            placement_type: placement_type.to_owned(),
        });
    }
    Some(JigsawStructureSetPlacement::RandomSpread {
        salt: value.get("salt").and_then(as_i32).unwrap_or(0),
        spacing: value.get("spacing").and_then(as_u32).unwrap_or(0),
        separation: value.get("separation").and_then(as_u32).unwrap_or(0),
        spread_type: value
            .get("spread_type")
            .and_then(JsonNode::as_str)
            .unwrap_or("linear")
            .to_owned(),
    })
}

impl JigsawStructureDefinition {
    pub(crate) fn alias_targets(&self) -> BTreeMap<String, Vec<String>> {
        let mut targets = BTreeMap::new();
        collect_alias_targets(&self.pool_aliases, &mut targets);
        targets
    }
}

fn collect_alias_targets(aliases: &[JigsawPoolAlias], into: &mut BTreeMap<String, Vec<String>>) {
    for alias in aliases {
        match alias {
            JigsawPoolAlias::Direct { alias, target } => {
                into.entry(alias.clone()).or_default().push(target.clone());
            }
            JigsawPoolAlias::Random { alias, targets } => {
                for target in targets.iter().filter(|target| target.weight > 0) {
                    into.entry(alias.clone())
                        .or_default()
                        .push(target.identifier.clone());
                }
            }
            JigsawPoolAlias::RandomGroup { groups } => {
                for group in groups {
                    if group.weight > 0 {
                        collect_alias_targets(&group.aliases, into);
                    }
                }
            }
        }
    }
}

fn as_i32(value: JsonNode<'_>) -> Option<i32> {
    value.as_i64().and_then(|value| i32::try_from(value).ok())
}

fn as_u32(value: JsonNode<'_>) -> Option<u32> {
    value.as_u64().and_then(|value| u32::try_from(value).ok())
}

fn parse_max_distance(value: Option<JsonNode<'_>>) -> (u32, Option<u32>) {
    match value.map(|value| (value, value.as_object())) {
        Some((value, _)) if value.is_number() => (
            value
                .as_u64()
                .and_then(|value| u32::try_from(value).ok())
                .unwrap_or(128),
            None,
        ),
        Some((_, Some(value))) => (
            value
                .get("horizontal")
                .and_then(JsonNode::as_u64)
                .and_then(|value| u32::try_from(value).ok())
                .unwrap_or(128),
            value
                .get("vertical")
                .and_then(JsonNode::as_u64)
                .and_then(|value| u32::try_from(value).ok()),
        ),
        _ => (128, None),
    }
}

fn normalize_root(path: &str) -> String {
    normalize_path(path).trim_matches('/').to_owned()
}

pub(crate) fn normalize_path(path: &str) -> String {
    let mut parts = Vec::new();
    let path = salp_fs::normalize_slashes(path);
    for part in path.trim_start_matches("./").trim_matches('/').split('/') {
        match part {
            "" | "." => {}
            // Preserve any parents above the project for the pack check.
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    parts.join("/")
}

fn normalize_block_identifier(identifier: &str) -> String {
    let identifier = identifier.trim();
    if identifier.contains(':') {
        identifier.to_owned()
    } else {
        format!("minecraft:{identifier}")
    }
}

#[cfg(test)]
mod tests {

    use crate::{BedrockProjectFile, BedrockProjectSettings, PackRoots};

    use super::*;

    fn file(path: &str, source: &str) -> BedrockProjectFile {
        BedrockProjectFile {
            path: path.into(),
            source: source.into(),
        }
    }

    #[test]
    fn root_pack_accepts_project_files_only() {
        let roots = PackRoots {
            behavior_pack: Some(".".into()),
            ..Default::default()
        };
        let path = "worldgen/structures/root.json";
        let pack = JigsawPackIndex::build(&[], &roots, path).unwrap();
        for outside in [
            "../worldgen/structures/root.json",
            r"folder\..\..\worldgen\structures\root.json",
        ] {
            assert!(matches!(
                pack.check_source_path(outside),
                Err(JigsawPackIndexError::OutsideBehaviorPack { .. })
            ));
            assert!(matches!(
                JigsawPackIndex::build(&[], &roots, outside),
                Err(JigsawPackIndexError::OutsideBehaviorPack { .. })
            ));
        }
    }

    #[test]
    fn duplicate_identifiers_never_redirect_structure_or_set_paths() {
        let structure = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start"}}"#;
        let set = r#"{"minecraft:structure_set":{"description":{"identifier":"demo:set"},"structures":[{"structure":"demo:root","weight":1}]}}"#;
        let files = vec![
            file("BP/worldgen/structures/a.json", structure),
            file(
                "BP/worldgen/structures/z.json",
                &structure.replace("demo:start", "demo:other"),
            ),
            file("BP/worldgen/structure_sets/a.json", set),
            file("BP/worldgen/structure_sets/z.json", set),
        ];
        let roots = PackRoots {
            behavior_pack: Some("BP".into()),
            ..Default::default()
        };
        let pack = JigsawPackIndex::build(&files, &roots, "BP/worldgen/structures/a.json").unwrap();
        assert_eq!(
            pack.structure("demo:root").unwrap().path,
            "BP/worldgen/structures/z.json"
        );
        assert_eq!(
            pack.structure_set("demo:set").unwrap().path,
            "BP/worldgen/structure_sets/z.json"
        );
        assert!(pack
            .structure_by_path("BP/worldgen/structures/a.json")
            .is_none());
        assert!(pack
            .structure_set_by_path("BP/worldgen/structure_sets/a.json")
            .is_none());
    }
    #[test]
    fn direct_jigsaw_index_keeps_path_order_for_duplicate_identifiers() {
        let source = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:shared"},"elements":[]}}"#;
        let mut files = vec![
            file("BP/worldgen/template_pools/a.json", source),
            file("BP/worldgen/template_pools/z.json", source),
        ];
        let roots = PackRoots {
            behavior_pack: Some("BP".into()),
            ..Default::default()
        };
        let first =
            JigsawPackIndex::build(&files, &roots, "BP/worldgen/structures/root.json").unwrap();
        files.reverse();
        let reversed =
            JigsawPackIndex::build(&files, &roots, "BP/worldgen/structures/root.json").unwrap();
        assert_eq!(
            first.pool("demo:shared").unwrap().path,
            "BP/worldgen/template_pools/z.json"
        );
        assert_eq!(first.pool("demo:shared"), reversed.pool("demo:shared"));
        assert_eq!(first.diagnostics(), reversed.diagnostics());
    }

    #[test]
    fn picks_files_by_catalog_type_and_resolves_templates_like_the_cache() {
        let pool = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:pool"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo:houses/hut"},"weight":1}]}}"#;
        let files = vec![
            file("BP/worldgen/template_pools/pool.json", pool),
            // Not a template pool by the catalog: its folder is no pool folder.
            file(
                "BP/loot_tables/pool.json",
                r#"{"minecraft:template_pool":{"description":{"identifier":"demo:stray"},"elements":[]}}"#,
            ),
            file("BP/structures/demo/houses/hut.mcstructure", ""),
            file("BP/textures/hut.mcstructure", ""),
        ];
        let roots = PackRoots {
            behavior_pack: Some("BP".into()),
            ..Default::default()
        };
        let pack =
            JigsawPackIndex::build(&files, &roots, "BP/worldgen/structures/root.json").unwrap();
        assert!(pack.pool("demo:stray").is_none());
        let JigsawPoolElementKind::Single { structure_path, .. } =
            &pack.pool("demo:pool").unwrap().elements[0].kind
        else {
            panic!("single pool element");
        };
        let session =
            crate::ProjectIndexSession::from_files(BedrockProjectSettings::default(), files, roots);
        let cached = session
            .feature_group_for_path("BP/worldgen/template_pools/pool.json")
            .members
            .into_iter()
            .map(|member| member.path)
            .collect::<Vec<_>>();
        assert_eq!(structure_path, "BP/structures/demo/houses/hut.mcstructure");
        assert!(cached.contains(structure_path), "{cached:?}");
        assert_eq!(
            pack.structure_files().collect::<Vec<_>>(),
            ["BP/structures/demo/houses/hut.mcstructure"]
        );
    }

    #[test]
    fn scopes_jigsaw_resolution_to_the_configured_behavior_pack() {
        let project = crate::ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![
                file(
                    "BP/worldgen/structures/demo.json",
                    r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:pool","max_depth":2}}"#,
                ),
                file(
                    "BP/worldgen/template_pools/pool.json",
                    r#"{"minecraft:template_pool":{"description":{"identifier":"demo:pool"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root"},"weight":1}]}}"#,
                ),
                file("BP/structures/demo/root.mcstructure", ""),
                file(
                    "RP/worldgen/template_pools/pool.json",
                    r#"{"minecraft:template_pool":{"description":{"identifier":"demo:pool"},"elements":[]}}"#,
                ),
            ],
            PackRoots {
                behavior_pack: Some("BP".into()),
                resource_pack: Some("RP".into()),
                ..Default::default()
            },
        );
        let pack = project
            .jigsaw_pack_for_path("BP/worldgen/structures/demo.json")
            .unwrap();
        assert_eq!(
            pack.pool("demo:pool").unwrap().path,
            "BP/worldgen/template_pools/pool.json"
        );
        let element = &pack.pool("demo:pool").unwrap().elements[0];
        assert!(
            matches!(&element.kind, JigsawPoolElementKind::Single { structure_path, .. } if structure_path == "BP/structures/demo/root.mcstructure")
        );
        assert!(pack.diagnostics().is_empty());
        assert!(matches!(
            project.jigsaw_pack_for_path("BP/../RP/worldgen/structures/demo.json"),
            Err(JigsawPackIndexError::OutsideBehaviorPack { .. })
        ));
    }

    #[test]
    fn reports_missing_same_pack_dependencies() {
        let project = crate::ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![file(
                "BP/worldgen/structures/demo.json",
                r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"other:pool"}}"#,
            )],
            PackRoots {
                behavior_pack: Some("BP".into()),
                ..Default::default()
            },
        );
        let pack = project
            .jigsaw_pack_for_path("BP/worldgen/structures/demo.json")
            .unwrap();
        assert!(pack
            .diagnostics()
            .iter()
            .any(|diagnostic| diagnostic.message.contains("other:pool")));
    }

    #[test]
    fn reports_vanilla_feature_elements_as_preview_limitations() {
        let project = crate::ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![
                file(
                    "BP/worldgen/structures/demo.json",
                    r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start"}}"#,
                ),
                file(
                    "BP/worldgen/template_pools/start.json",
                    r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:feature_pool_element","feature":"minecraft:oak"},"weight":1}]}}"#,
                ),
                file("BP/structures/demo/root.mcstructure", ""),
            ],
            PackRoots {
                behavior_pack: Some("BP".into()),
                ..Default::default()
            },
        );
        let pack = project
            .jigsaw_pack_for_path("BP/worldgen/structures/demo.json")
            .unwrap();
        assert!(is_vanilla_feature_identifier("minecraft:oak"));
        assert!(pack.diagnostics().iter().any(|diagnostic| {
            diagnostic.severity == JigsawDiagnosticSeverity::Warning
                && diagnostic.message.contains("cannot be materialized")
        }));
        assert!(!pack
            .diagnostics()
            .iter()
            .any(|diagnostic| diagnostic.severity == JigsawDiagnosticSeverity::Error));
    }

    #[test]
    fn indexes_current_jigsaw_fields_aliases_processors_and_structure_sets() {
        let project = crate::ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![
                file(
                    "BP/worldgen/structures/demo.jsonc",
                    r#"{
                        "format_version": "1.21.100",
                        "minecraft:jigsaw": {
                            "description": {"identifier": "demo:root"},
                            "start_pool": "demo:alias",
                            "biome_filters": [{"test": "has_biome_tag", "operator": "==", "value": "plains"}],
                            "step": "surface_structures",
                            "terrain_adaptation": "bury",
                            "heightmap_projection": "world_surface",
                            "dimensional_padding": {"top": 4, "bottom": 5},
                            "max_distance_from_center": {"horizontal": 64, "vertical": 12},
                            "start_height": {"type": "uniform", "value": {"min": {"absolute": 10}, "max": {"absolute": 20}}},
                            "pool_aliases": [
                                {"alias": "demo:alias", "target": "demo:start"},
                                {"alias": "demo:random", "targets": [{"weight": 1, "data": "demo:start"}]},
                                {"groups": [{"weight": 1, "data": [{"alias": "demo:group", "target": "demo:start"}]}]}
                            ],
                            "liquid_settings": "ignore_waterlogging"
                        }
                    }"#,
                ),
                file(
                    "BP/worldgen/template_pools/start.json",
                    r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"weight":2,"element":{"element_type":"minecraft:single_pool_element","location":"demo/root","processors":"demo:processors","projection":"terrain_matching"}}]}}"#,
                ),
                file(
                    "BP/worldgen/processors/processors.json",
                    r#"{"minecraft:processor_list":{"description":{"identifier":"demo:processors"},"processors":[{"processor_type":"minecraft:rule","rules":[{"input_predicate":{"predicate_type":"minecraft:blockstate_match","block_state":{"name":"minecraft:stone","states":{"foo":true}}},"position_predicate":{"predicate_type":"minecraft:axis_aligned_linear_pos","axis":"y","min_chance":0.2,"min_dist":0,"max_chance":1,"max_dist":8},"output_state":{"name":"minecraft:gold_block","states":{"foo":false}}}]}]}}"#,
                ),
                file(
                    "BP/worldgen/structure_sets/demo.json",
                    r#"{"minecraft:structure_set":{"description":{"identifier":"demo:set"},"placement":{"type":"minecraft:random_spread","salt":5,"spacing":20,"separation":5,"spread_type":"triangle"},"structures":[{"structure":"demo:root","weight":1}]}}"#,
                ),
                file(
                    "BP/blocks/demo.json",
                    r#"{"format_version":"1.26.20","minecraft:block":{"description":{"identifier":"demo:tagged"},"components":{"minecraft:tags":{"tags":["demo_tag"]}}}}"#,
                ),
                file("BP/structures/demo/root.mcstructure", ""),
            ],
            PackRoots {
                behavior_pack: Some("BP".into()),
                ..Default::default()
            },
        );
        let pack = project
            .jigsaw_pack_for_path("BP/worldgen/structures/demo.jsonc")
            .unwrap();
        let structure = pack.structure("demo:root").unwrap();
        assert_eq!(structure.format_version.as_deref(), Some("1.21.100"));
        assert_eq!(structure.max_horizontal_distance, 64);
        assert_eq!(structure.max_vertical_distance, Some(12));
        assert_eq!(structure.dimensional_padding.unwrap().top, 4);
        assert!(matches!(
            structure.start_height,
            Some(JigsawStartHeight::Uniform {
                min: JigsawAnchorPoint::Absolute(10),
                max: JigsawAnchorPoint::Absolute(20)
            })
        ));
        assert_eq!(structure.pool_aliases.len(), 3);
        assert!(matches!(
            &pack.pool("demo:start").unwrap().elements[0].kind,
            JigsawPoolElementKind::Single {
                projection: JigsawProjection::TerrainMatching,
                ..
            }
        ));
        assert!(matches!(
            &pack.processor("demo:processors").unwrap().processors[0],
            JigsawProcessor::Rule { .. }
        ));
        assert!(matches!(
            pack.structure_set("demo:set").unwrap().placement,
            Some(JigsawStructureSetPlacement::RandomSpread { .. })
        ));
        assert!(pack.block_has_tag("demo:tagged", "demo_tag"));
        assert!(!pack
            .diagnostics()
            .iter()
            .any(|diagnostic| diagnostic.severity == JigsawDiagnosticSeverity::Error));
    }
}

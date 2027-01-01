//! Deterministic assembly of pack-indexed Bedrock jigsaw structures.
//!
//! Resource discovery and identifier resolution are deliberately absent from
//! this module. Callers provide a [`JigsawPackIndex`] and a byte loader for
//! paths which that pack index has already confined to one behavior pack.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, OnceLock};

use crate::{
    bedrock_pack_roots, is_vanilla_feature_identifier, BedrockProjectFile, JigsawAnchorPoint,
    JigsawBlockEntityModifier, JigsawBlockState, JigsawHeightmapProjection, JigsawIntProvider,
    JigsawPackIndex, JigsawPackIndexError, JigsawPoolAlias, JigsawPoolElement,
    JigsawPoolElementKind, JigsawPositionPredicate, JigsawPredicate, JigsawProcessor,
    JigsawProcessorList, JigsawProjection, JigsawStartHeight, JigsawStructureDefinition,
    JigsawTemplatePool,
};
use salp_fs::normalize_slashes;
use thiserror::Error;

use graph::jigsaw_graph;
use salp_bedrock_formats::block_state::{rotate_block, rotate_direction};
use salp_bedrock_formats::nbt::{NbtCompound, NbtList, NbtTag, NbtTagType};
use salp_bedrock_formats::structure::{
    FaceDirection, McStructureBlock, McStructureDocument, McStructureJigsaw, McStructureSize,
    StructureLayer, StructurePreviewWire,
};
use salp_bedrock_formats::StructureError;

#[path = "jigsaw_graph.rs"]
mod graph;

pub use salp_protocol::{
    JigsawConnectorState, JigsawDiagnosticSeverity, JigsawPackDiagnostic, JigsawPlacedConnector,
    JigsawPlacedPiece,
};
use salp_protocol::{JigsawGraph, JigsawGraphTemplate};

/// A pack text file of a project snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JigsawProjectFile {
    pub path: String,
    pub source: String,
}

/// A structure template of a project snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JigsawStructureFile {
    pub path: String,
    pub bytes: Vec<u8>,
}

/// A structure template of the pack: its graph entry, and its blocks from the
/// first time an assembly places it.
#[derive(Debug)]
pub struct JigsawTemplate {
    graph: JigsawGraphTemplate,
    bytes: Option<Arc<[u8]>>,
    /// Lives as long as the bytes, so another seed does not decode them again.
    /// Templates no assembly placed are not kept decoded.
    blocks: OnceLock<TemplateBlocks>,
}

#[derive(Debug)]
struct TemplateBlocks {
    document: McStructureDocument,
    jigsaws: Vec<McStructureJigsaw>,
}

impl PartialEq for JigsawTemplate {
    fn eq(&self, other: &Self) -> bool {
        self.bytes == other.bytes && self.graph == other.graph
    }
}

impl Eq for JigsawTemplate {}

impl JigsawTemplate {
    pub fn new(path: &str, bytes: Option<Arc<[u8]>>) -> Self {
        Self {
            graph: graph::template(path, bytes.as_deref()),
            bytes,
            blocks: OnceLock::new(),
        }
    }

    fn blocks(&self) -> Result<&TemplateBlocks, JigsawAssemblyError> {
        if let Some(blocks) = self.blocks.get() {
            return Ok(blocks);
        }
        let bytes = self
            .bytes
            .as_deref()
            .ok_or_else(|| JigsawAssemblyError::structure_unavailable(&self.graph.path))?;
        let document = McStructureDocument::from_bytes(bytes).map_err(|source| {
            JigsawAssemblyError::DecodeStructure {
                path: self.graph.path.clone(),
                source,
            }
        })?;
        Ok(self.blocks.get_or_init(|| TemplateBlocks {
            jigsaws: document.jigsaws(),
            document,
        }))
    }
}

#[derive(Debug, Clone)]
pub struct JigsawPreviewResult {
    pub preview: StructurePreviewWire,
    pub diagnostics: Vec<JigsawPackDiagnostic>,
    pub piece_count: usize,
    pub seed: u64,
    pub structure_path: Option<String>,
    /// Encoded `.mcstructure` of the assembly.
    pub structure: Vec<u8>,
    pub pieces: Vec<JigsawPlacedPiece>,
    pub connectors: Vec<JigsawPlacedConnector>,
    pub graph: Option<Box<JigsawGraph>>,
    pub error: Option<String>,
}

impl From<JigsawPreviewResult> for salp_protocol::JigsawPreviewResult<StructurePreviewWire> {
    fn from(result: JigsawPreviewResult) -> Self {
        Self {
            preview: result.preview,
            diagnostics: result.diagnostics,
            piece_count: result.piece_count,
            seed: result.seed,
            structure_path: result.structure_path,
            structure: result.structure.into(),
            pieces: result.pieces,
            connectors: result.connectors,
            related_paths: Vec::new(),
            graph: result.graph,
            error: result.error,
        }
    }
}

#[derive(Debug, Error)]
pub enum JigsawProjectPreviewError {
    #[error("invalid project configuration: {0}")]
    Config(String),
    #[error(transparent)]
    Structure(#[from] StructureError),
    #[error(transparent)]
    Index(#[from] JigsawPackIndexError),
    #[error(transparent)]
    Assembly(#[from] JigsawAssemblyError),
}

/// Assemble from a project snapshot rather than an index. Pack ownership and
/// all reference resolution still run through [`JigsawPackIndex`].
pub fn assemble_project_jigsaw_preview(
    config_source: &str,
    source_path: &str,
    files: Vec<JigsawProjectFile>,
    structures: Vec<JigsawStructureFile>,
    seed: u64,
    max_depth: Option<u32>,
) -> Result<JigsawPreviewResult, JigsawProjectPreviewError> {
    let config = salp_project_config::parse_project_config(config_source)
        .map_err(|error| JigsawProjectPreviewError::Config(error.to_string()))?;
    let mut bedrock_files = files
        .into_iter()
        .map(|file| BedrockProjectFile {
            path: crate::jigsaw::normalize_path(&file.path),
            source: file.source.into(),
        })
        .collect::<Vec<_>>();
    for structure in &structures {
        let path = crate::jigsaw::normalize_path(&structure.path);
        if !bedrock_files.iter().any(|file| file.path == path) {
            bedrock_files.push(BedrockProjectFile {
                path,
                source: "".into(),
            });
        }
    }
    let pack = JigsawPackIndex::build(&bedrock_files, &bedrock_pack_roots(&config), source_path)?;
    let structures = structures
        .into_iter()
        .map(|file| {
            (
                crate::jigsaw::normalize_path(&file.path),
                Arc::<[u8]>::from(file.bytes),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let templates = pack
        .structure_files()
        .map(|path| Arc::new(JigsawTemplate::new(path, structures.get(path).cloned())))
        .collect::<Vec<_>>();
    preview_with_graph(&pack, &templates, source_path, seed, max_depth)
}

/// Assemble `source_path` from a pack the project index holds: its jigsaw
/// view and its templates, in [`JigsawPackIndex::structure_files`] order.
pub(crate) fn assemble_indexed_jigsaw_preview(
    pack: &JigsawPackIndex,
    templates: &[Arc<JigsawTemplate>],
    source_path: &str,
    seed: u64,
    max_depth: Option<u32>,
) -> Result<JigsawPreviewResult, JigsawProjectPreviewError> {
    pack.check_source_path(source_path)?;
    preview_with_graph(pack, templates, source_path, seed, max_depth)
}

fn preview_with_graph(
    pack: &JigsawPackIndex,
    templates: &[Arc<JigsawTemplate>],
    source_path: &str,
    seed: u64,
    max_depth: Option<u32>,
) -> Result<JigsawPreviewResult, JigsawProjectPreviewError> {
    let graph = jigsaw_graph(
        pack,
        templates
            .iter()
            .map(|template| template.graph.clone())
            .collect(),
    );
    let mut state = AssemblyState {
        pack,
        rng: PreviewRng::new(seed),
        templates,
        pieces: Vec::new(),
        diagnostics: pack_diagnostics(pack.diagnostics()),
        diagnostic_keys: pack
            .diagnostics()
            .iter()
            .map(|diagnostic| (diagnostic.path.clone(), diagnostic.message.clone()))
            .collect(),
        alias_resolution: BTreeMap::new(),
        structure_center: [0, 0, 0],
        connected: BTreeSet::new(),
    };
    let assembled = assemble_jigsaw_preview(&mut state, source_path, seed, max_depth);
    // Editors keep working on a broken pack: an assembly failure becomes an
    // empty preview with the reason, next to the graph that explains it.
    let mut result = match assembled {
        Ok(result) => result,
        Err(error) => JigsawPreviewResult {
            preview: McStructureDocument::create(
                McStructureSize { x: 1, y: 1, z: 1 },
                McStructureBlock::air(),
            )?
            .compact_preview(),
            diagnostics: pack_diagnostics(pack.diagnostics()),
            piece_count: 0,
            seed,
            structure_path: preview_definition_path(pack, source_path, seed),
            structure: Vec::new(),
            pieces: Vec::new(),
            connectors: Vec::new(),
            graph: None,
            error: Some(error.to_string()),
        },
    };
    // Follow only the chosen alternatives. The outline includes pools
    // exclusive to other choices whose fallbacks may have different aliases.
    if let Some(selected) = graph
        .structures
        .iter()
        .find(|structure| Some(&structure.path) == result.structure_path.as_ref())
    {
        let aliases = state
            .alias_resolution
            .into_iter()
            .map(|(alias, target)| (alias, vec![target]))
            .collect();
        let valid = pack.fallback_aliases(&aliases);
        let chosen;
        let pools = if aliases == selected.pool_aliases {
            &selected.pools
        } else {
            chosen = graph::reachable_pools(
                &selected.start_pool,
                &graph.pools,
                &graph.templates,
                &aliases,
            );
            &chosen
        };
        for pool in pools.iter().filter_map(|id| pack.pool(id)) {
            if let Some(diagnostic) = pack.missing_fallback(pool, |id| valid.contains(id)) {
                if !state
                    .diagnostic_keys
                    .contains(&(diagnostic.path.clone(), diagnostic.message.clone()))
                {
                    result.diagnostics.push(diagnostic);
                }
            }
        }
    }
    result.graph = Some(Box::new(graph));
    Ok(result)
}

fn pack_diagnostics(diagnostics: &[crate::JigsawPackDiagnostic]) -> Vec<JigsawPackDiagnostic> {
    diagnostics.to_vec()
}

fn preview_definition_path(pack: &JigsawPackIndex, source_path: &str, seed: u64) -> Option<String> {
    pack.structure_by_path(source_path)
        .map(|definition| definition.path.clone())
        .or_else(|| {
            pack.structure_set_by_path(source_path)
                .and_then(|set| select_structure_from_set(set, seed))
                .and_then(|identifier| pack.structure(&identifier))
                .map(|definition| definition.path.clone())
        })
}

#[derive(Debug, Error)]
pub enum JigsawAssemblyError {
    #[error("`{path}` is not an indexed jigsaw definition in this behavior pack")]
    MissingDefinition { path: String },
    #[error("template pool `{identifier}` is not indexed in this behavior pack")]
    MissingPool { identifier: String },
    #[error("starting template pool `{identifier}` did not select a structure piece")]
    MissingStartPiece { identifier: String },
    #[error("feature `{identifier}` cannot be materialized in a structure-only preview")]
    UnsupportedFeature { identifier: String },
    #[error("could not load indexed structure `{path}`: {message}")]
    LoadStructure { path: String, message: String },
    #[error("could not decode indexed structure `{path}`: {source}")]
    DecodeStructure {
        path: String,
        #[source]
        source: StructureError,
    },
    #[error("assembled jigsaw contains no renderable blocks")]
    Empty,
    #[error("assembled jigsaw coordinates exceed the supported preview range")]
    CoordinateOverflow,
    #[error(transparent)]
    Structure(#[from] StructureError),
}

impl JigsawAssemblyError {
    fn structure_unavailable(path: &str) -> Self {
        Self::LoadStructure {
            path: path.to_owned(),
            message: "the indexed structure bytes are not available".into(),
        }
    }
}

#[derive(Debug, Clone)]
struct PlacedPiece<'a> {
    path: String,
    template: &'a TemplateBlocks,
    origin: [i32; 3],
    rotation: u8,
    processors: Option<String>,
    bounds: Bounds,
    pool: String,
    element: Option<u32>,
    depth: u32,
    parent: Option<usize>,
}

#[derive(Debug, Clone)]
struct PendingConnector {
    piece: usize,
    local: [u32; 3],
    source_path: String,
    position: [i32; 3],
    facing: FaceDirection,
    target: String,
    target_pool: String,
    joint: String,
    selection_priority: i32,
    depth: u32,
}

/// A piece chosen for a connector, its open connectors, and the template
/// connector it attached with.
type PlacedFromPool<'a> = (PlacedPiece<'a>, Vec<PendingConnector>, Option<[u32; 3]>);

#[derive(Debug, Clone, Copy)]
struct Bounds {
    min: [i32; 3],
    max: [i32; 3],
}

#[derive(Default)]
struct ProcessorRuntime {
    capped_counts: BTreeMap<Vec<usize>, usize>,
    capped_limits: BTreeMap<Vec<usize>, usize>,
}

struct ProcessorCall<'a> {
    location: &'a McStructureBlock,
    position: [i32; 3],
    identifier: &'a str,
    runtime: &'a mut ProcessorRuntime,
    path: Vec<usize>,
}

impl Bounds {
    fn intersects(self, other: Self) -> bool {
        (0..3).all(|axis| self.min[axis] <= other.max[axis] && self.max[axis] >= other.min[axis])
    }
}

/// Assemble one jigsaw definition using pack-confined resource resolution.
fn assemble_jigsaw_preview(
    state: &mut AssemblyState<'_>,
    source_path: &str,
    seed: u64,
    max_depth: Option<u32>,
) -> Result<JigsawPreviewResult, JigsawAssemblyError> {
    let pack = state.pack;
    let definition_path = preview_definition_path(pack, source_path, seed);
    let definition = pack
        .structure_by_path(definition_path.as_deref().unwrap_or(source_path))
        .ok_or_else(|| JigsawAssemblyError::MissingDefinition {
            path: normalize_slashes(source_path),
        })?;
    let max_depth = max_depth.unwrap_or(definition.max_depth);
    state.resolve_aliases(&definition.pool_aliases);
    state.note_definition_approximations(definition);

    let start_pool_id = state.resolve_pool_identifier(&definition.start_pool);
    let start_pool = state.pool(&start_pool_id)?;
    let start_element = state.select_pool_element(start_pool).ok_or_else(|| {
        JigsawAssemblyError::MissingStartPiece {
            identifier: start_pool.identifier.clone(),
        }
    })?;
    let start_element_index = Some(start_element.source_index as u32);
    let (start_path, start_processors, start_rotation) = match &start_element.kind {
        JigsawPoolElementKind::Single {
            structure_path,
            processors,
            projection,
        } => {
            state.note_approximations(&start_pool.path, *projection);
            (structure_path.clone(), processors.clone(), 0)
        }
        JigsawPoolElementKind::Feature { identifier } => {
            let Some(feature) = state.pack.feature(identifier) else {
                return Err(JigsawAssemblyError::UnsupportedFeature {
                    identifier: identifier.clone(),
                });
            };
            let Some(structure_path) = feature.structure_path.clone() else {
                return Err(JigsawAssemblyError::UnsupportedFeature {
                    identifier: identifier.clone(),
                });
            };
            state.note_feature_approximations(feature);
            (
                structure_path,
                None,
                state.feature_rotation(feature.facing_direction.as_deref()),
            )
        }
        _ => {
            return Err(JigsawAssemblyError::MissingStartPiece {
                identifier: start_pool.identifier.clone(),
            });
        }
    };
    let start = state.template(&start_path)?;
    let start_anchor = definition.start_jigsaw_name.as_deref().and_then(|name| {
        let anchor = start
            .jigsaws
            .iter()
            .find(|jigsaw| jigsaw.name == name);
        if anchor.is_none() {
            state.warning(
                &definition.path,
                format!(
                    "start_jigsaw_name `{name}` was not found in the selected start structure; previewing from the structure origin"
                ),
            );
        }
        anchor
    });
    let anchor = start_anchor
        .map(|anchor| {
            rotate_position(
                [anchor.x, anchor.y, anchor.z],
                start.document.size,
                start_rotation,
            )
        })
        .unwrap_or([0; 3]);
    let origin = offset_position(
        [0, state.start_height_offset(definition), 0],
        anchor.map(|n| -n),
    )?;
    state.structure_center[1] = origin[1];
    state.pieces.push(PlacedPiece {
        path: start_path.clone(),
        template: start,
        origin,
        rotation: start_rotation,
        processors: start_processors,
        bounds: piece_bounds(origin, start.document.size, start_rotation)?,
        pool: start_pool.identifier.clone(),
        element: start_element_index,
        depth: 0,
        parent: None,
    });

    let mut pending = connectors_for_piece(0, &start_path, start, origin, start_rotation, None, 0);
    while !pending.is_empty() {
        pending.sort_by(|left, right| {
            right
                .selection_priority
                .cmp(&left.selection_priority)
                .then_with(|| left.source_path.cmp(&right.source_path))
                .then_with(|| left.position.cmp(&right.position))
        });
        let connector = pending.remove(0);
        if connector.depth > max_depth || connector.target_pool.is_empty() {
            continue;
        }
        // Like the game, pieces at the depth limit still try fallback pools,
        // which is how end caps close off open connectors.
        let fallback_only = connector.depth == max_depth;
        if let Some((piece, child_connectors, used)) =
            state.try_place_from_pool(definition, &connector, fallback_only)?
        {
            let index = state.pieces.len();
            state.connected.insert((connector.piece, connector.local));
            if let Some(used) = used {
                state.connected.insert((index, used));
            }
            state.pieces.push(PlacedPiece {
                parent: Some(connector.piece),
                ..piece
            });
            pending.extend(child_connectors.into_iter().map(|mut child| {
                child.piece = index;
                child
            }));
        }
    }

    let piece_count = state.pieces.len();
    let assembled = state.finish()?;
    let (pieces, connectors) = state.placed_wire();
    // The encoded structure lets editors open a retained session and render
    // the assembly with the same region mesher as `.mcstructure` files.
    let structure = assembled.to_bytes().unwrap_or_default();
    Ok(JigsawPreviewResult {
        preview: assembled.compact_preview(),
        diagnostics: std::mem::take(&mut state.diagnostics),
        piece_count,
        seed,
        structure_path: Some(definition.path.clone()),
        structure,
        pieces,
        connectors,
        graph: None,
        error: None,
    })
}

struct AssemblyState<'a> {
    pack: &'a JigsawPackIndex,
    rng: PreviewRng,
    /// In [`JigsawPackIndex::structure_files`] order.
    templates: &'a [Arc<JigsawTemplate>],
    pieces: Vec<PlacedPiece<'a>>,
    diagnostics: Vec<JigsawPackDiagnostic>,
    diagnostic_keys: BTreeSet<(String, String)>,
    alias_resolution: BTreeMap<String, String>,
    structure_center: [i32; 3],
    /// Connectors (piece index, template-local position) joined to a neighbor.
    connected: BTreeSet<(usize, [u32; 3])>,
}

impl<'a> AssemblyState<'a> {
    fn pool(&self, identifier: &str) -> Result<&'a JigsawTemplatePool, JigsawAssemblyError> {
        self.pack
            .pool(identifier)
            .ok_or_else(|| JigsawAssemblyError::MissingPool {
                identifier: identifier.to_owned(),
            })
    }

    fn resolve_aliases(&mut self, aliases: &[JigsawPoolAlias]) {
        for alias in aliases {
            self.resolve_alias(alias);
        }
    }

    fn resolve_alias(&mut self, alias: &JigsawPoolAlias) {
        match alias {
            JigsawPoolAlias::Direct { alias, target } => {
                self.alias_resolution.insert(alias.clone(), target.clone());
            }
            JigsawPoolAlias::Random { alias, targets } => {
                if let Some(target) = self.select_weighted_pool(targets) {
                    self.alias_resolution.insert(alias.clone(), target);
                }
            }
            JigsawPoolAlias::RandomGroup { groups } => {
                let Some(group) = self.select_weighted_alias_group(groups) else {
                    return;
                };
                self.resolve_aliases(&group.aliases);
            }
        }
    }

    fn resolve_pool_identifier(&self, identifier: &str) -> String {
        let mut identifier = identifier.to_owned();
        let mut visited = BTreeSet::new();
        while visited.insert(identifier.clone()) {
            let Some(replacement) = self.alias_resolution.get(&identifier) else {
                break;
            };
            identifier = replacement.clone();
        }
        identifier
    }

    fn select_weighted_pool(&mut self, targets: &[crate::JigsawWeightedPool]) -> Option<String> {
        let total = targets
            .iter()
            .map(|target| u64::from(target.weight))
            .sum::<u64>();
        if total == 0 {
            return None;
        }
        let mut selected = self.rng.range(total);
        targets.iter().find_map(|target| {
            let weight = u64::from(target.weight);
            if selected < weight {
                Some(target.identifier.clone())
            } else {
                selected -= weight;
                None
            }
        })
    }

    fn select_weighted_alias_group(
        &mut self,
        groups: &[crate::JigsawWeightedAliasGroup],
    ) -> Option<crate::JigsawWeightedAliasGroup> {
        let total = groups
            .iter()
            .map(|group| u64::from(group.weight))
            .sum::<u64>();
        if total == 0 {
            return None;
        }
        let mut selected = self.rng.range(total);
        groups.iter().find_map(|group| {
            let weight = u64::from(group.weight);
            if selected < weight {
                Some(group.clone())
            } else {
                selected -= weight;
                None
            }
        })
    }

    fn template(&self, path: &str) -> Result<&'a TemplateBlocks, JigsawAssemblyError> {
        if !self.pack.contains_structure_file(path) {
            return Err(JigsawAssemblyError::LoadStructure {
                path: path.to_owned(),
                message: "path is not indexed in the selected behavior pack".into(),
            });
        }
        let templates = self.templates;
        templates
            .binary_search_by(|template| template.graph.path.as_str().cmp(path))
            .map_err(|_| JigsawAssemblyError::structure_unavailable(path))
            .and_then(|index| templates[index].blocks())
    }

    fn select_pool_element(
        &mut self,
        pool: &'a JigsawTemplatePool,
    ) -> Option<&'a JigsawPoolElement> {
        self.pool_element_order(pool).into_iter().next()
    }

    fn pool_element_order(&mut self, pool: &'a JigsawTemplatePool) -> Vec<&'a JigsawPoolElement> {
        let mut remaining = pool
            .elements
            .iter()
            .filter(|element| element.weight > 0)
            .collect::<Vec<_>>();
        let mut ordered = Vec::with_capacity(remaining.len());
        while !remaining.is_empty() {
            let total = remaining
                .iter()
                .map(|element| u64::from(element.weight))
                .sum::<u64>();
            let mut selected = self.rng.range(total);
            let selected_index = remaining
                .iter()
                .position(|element| {
                    let weight = u64::from(element.weight);
                    if selected < weight {
                        true
                    } else {
                        selected -= weight;
                        false
                    }
                })
                .expect("positive pool weights have a selected element");
            ordered.push(remaining.remove(selected_index));
        }
        ordered
    }

    fn try_place_from_pool(
        &mut self,
        definition: &JigsawStructureDefinition,
        parent: &PendingConnector,
        fallback_only: bool,
    ) -> Result<Option<PlacedFromPool<'a>>, JigsawAssemblyError> {
        let mut pool_id = Some(parent.target_pool.clone());
        let mut visited = BTreeSet::new();
        let mut skip_pool = fallback_only;
        while let Some(identifier) = pool_id.take() {
            if !visited.insert(identifier.clone()) {
                return Ok(None);
            }
            let identifier = self.resolve_pool_identifier(&identifier);
            let Some(pool) = self.pack.pool(&identifier) else {
                // The game skips connectors whose pool is missing. Keep the
                // rest of the assembly visible while the pack is edited.
                self.warning(
                    &parent.source_path,
                    format!("target pool `{identifier}` is not indexed in this behavior pack"),
                );
                return Ok(None);
            };
            if std::mem::take(&mut skip_pool) {
                pool_id = pool.fallback.clone();
                continue;
            }
            let elements = self.pool_element_order(pool);
            if elements.is_empty() {
                pool_id = pool.fallback.clone();
                continue;
            }
            for element in elements {
                if let JigsawPoolElementKind::Feature { identifier } = &element.kind {
                    if let Some((piece, children)) =
                        self.try_place_feature(identifier, parent, definition)?
                    {
                        return Ok(Some((
                            PlacedPiece {
                                pool: pool.identifier.clone(),
                                element: Some(element.source_index as u32),
                                ..piece
                            },
                            children,
                            None,
                        )));
                    }
                    continue;
                }
                let element_index = element.source_index as u32;
                let (path, processors, projection) = match &element.kind {
                    JigsawPoolElementKind::Empty => {
                        return Ok(None);
                    }
                    JigsawPoolElementKind::Feature { .. } => continue,
                    JigsawPoolElementKind::Unsupported { .. } => continue,
                    JigsawPoolElementKind::Single {
                        structure_path,
                        processors,
                        projection,
                    } => (structure_path, processors, projection),
                };
                self.note_approximations(&pool.path, *projection);
                let template = match self.template(path) {
                    Ok(template) => template,
                    Err(error) => {
                        self.warning(&pool.path, error.to_string());
                        continue;
                    }
                };
                let size = template.document.size;
                let mut candidates = template
                    .jigsaws
                    .iter()
                    .filter(|candidate| candidate.name == parent.target)
                    .collect::<Vec<_>>();
                candidates.sort_by_key(|candidate| std::cmp::Reverse(candidate.placement_priority));
                let aligned_vertical =
                    matches!(parent.facing, FaceDirection::Up | FaceDirection::Down)
                        && parent.joint.eq_ignore_ascii_case("aligned");
                if aligned_vertical {
                    self.warning(
                        &parent.source_path,
                        "aligned vertical jigsaw connectors preserve their source rotation in previews",
                    );
                }
                let rotations: &[u8] = if aligned_vertical {
                    &[0]
                } else {
                    &[0, 1, 2, 3]
                };
                for candidate in candidates {
                    for &rotation in rotations {
                        let facing = rotate_direction(candidate.facing, rotation);
                        if facing != opposite(parent.facing) {
                            continue;
                        }
                        let local = rotate_position(
                            [candidate.x, candidate.y, candidate.z],
                            size,
                            rotation,
                        );
                        let desired =
                            offset_position(parent.position, direction_vector(parent.facing))?;
                        let origin = offset_position(desired, local.map(|n| -n))?;
                        let bounds = piece_bounds(origin, size, rotation)?;
                        if self
                            .pieces
                            .iter()
                            .any(|piece| piece.bounds.intersects(bounds))
                            || !within_distance(bounds, definition, self.structure_center)
                        {
                            continue;
                        }
                        let used = [candidate.x, candidate.y, candidate.z];
                        let piece = PlacedPiece {
                            path: path.clone(),
                            template,
                            origin,
                            rotation,
                            processors: processors.clone(),
                            bounds,
                            pool: pool.identifier.clone(),
                            element: Some(element_index),
                            depth: parent.depth + 1,
                            parent: None,
                        };
                        let children = connectors_for_piece(
                            0,
                            path,
                            template,
                            origin,
                            rotation,
                            Some(used),
                            parent.depth + 1,
                        );
                        return Ok(Some((piece, children, Some(used))));
                    }
                }
            }
            pool_id = pool
                .fallback
                .as_deref()
                .map(|fallback| self.resolve_pool_identifier(fallback));
        }
        Ok(None)
    }

    fn try_place_feature(
        &mut self,
        identifier: &str,
        parent: &PendingConnector,
        definition: &JigsawStructureDefinition,
    ) -> Result<Option<(PlacedPiece<'a>, Vec<PendingConnector>)>, JigsawAssemblyError> {
        let Some(feature) = self.pack.feature(identifier) else {
            if is_vanilla_feature_identifier(identifier) {
                self.warning(
                    &parent.source_path,
                    format!(
                        "vanilla or hardcoded feature `{identifier}` cannot be materialized in a structure-only preview and was omitted"
                    ),
                );
            }
            return Ok(None);
        };
        let Some(path) = &feature.structure_path else {
            self.warning(
                &feature.path,
                "feature pool element has no structure template and is omitted from previews",
            );
            return Ok(None);
        };
        let template = match self.template(path) {
            Ok(template) => template,
            Err(error) => {
                self.warning(&feature.path, error.to_string());
                return Ok(None);
            }
        };
        let rotation = self.feature_rotation(feature.facing_direction.as_deref());
        self.note_feature_approximations(feature);
        let origin = offset_position(parent.position, direction_vector(parent.facing))?;
        let bounds = piece_bounds(origin, template.document.size, rotation)?;
        if self
            .pieces
            .iter()
            .any(|piece| piece.bounds.intersects(bounds))
            || !within_distance(bounds, definition, self.structure_center)
        {
            return Ok(None);
        }
        let piece = PlacedPiece {
            path: path.clone(),
            template,
            origin,
            rotation,
            processors: None,
            bounds,
            pool: String::new(),
            element: None,
            depth: parent.depth + 1,
            parent: None,
        };
        let children =
            connectors_for_piece(0, path, template, origin, rotation, None, parent.depth + 1);
        Ok(Some((piece, children)))
    }

    fn feature_rotation(&mut self, facing_direction: Option<&str>) -> u8 {
        match facing_direction {
            Some("north") => 0,
            Some("east") => 1,
            Some("south") => 2,
            Some("west") => 3,
            _ => self.rng.range(4) as u8,
        }
    }

    fn note_feature_approximations(&mut self, feature: &crate::JigsawFeature) {
        if feature.rotate_around_center {
            self.warning(
                &feature.path,
                "feature rotate_around_center is previewed around the structure origin",
            );
        }
        if feature.adjustment_radius > 0 {
            self.warning(
                &feature.path,
                "feature adjustment_radius needs world placement constraints and is ignored in previews",
            );
        }
        if feature.constraints.is_some() {
            self.warning(
                &feature.path,
                "feature placement constraints need world terrain and are not evaluated in previews",
            );
        }
    }

    fn note_approximations(&mut self, path: &str, projection: JigsawProjection) {
        if projection == JigsawProjection::TerrainMatching {
            self.warning(path, "terrain_matching projection is previewed as rigid");
        }
    }

    fn note_definition_approximations(&mut self, definition: &JigsawStructureDefinition) {
        if definition.biome_filters.is_some() {
            self.warning(
                &definition.path,
                "biome_filters are retained but not evaluated for a direct preview",
            );
        }
        if definition.step.is_some() {
            self.warning(
                &definition.path,
                "generation step is retained but not evaluated for a direct preview",
            );
        }
        if definition.terrain_adaptation.is_some() {
            self.warning(
                &definition.path,
                "terrain_adaptation requires a world terrain and is not applied to a structure-only preview",
            );
        }
        if definition
            .heightmap_projection
            .is_some_and(|projection| projection != JigsawHeightmapProjection::None)
        {
            self.warning(
                &definition.path,
                "heightmap_projection requires a world heightmap and is not applied to a structure-only preview",
            );
        }
        if definition.dimensional_padding.is_some() {
            self.warning(
                &definition.path,
                "dimensional_padding requires world bounds and is not applied to a structure-only preview",
            );
        }
        if definition.liquid_settings.is_some() {
            self.warning(
                &definition.path,
                "liquid_settings require world liquid state and are not applied to a structure-only preview",
            );
        }
    }

    fn start_height_offset(&mut self, definition: &JigsawStructureDefinition) -> i32 {
        let Some(start_height) = definition.start_height else {
            return 0;
        };
        match start_height {
            JigsawStartHeight::Constant(anchor) => self.anchor_offset(anchor, &definition.path),
            JigsawStartHeight::Uniform { min, max } => {
                match (
                    self.anchor_offset_if_absolute(min),
                    self.anchor_offset_if_absolute(max),
                ) {
                    (Some(min), Some(max)) if min <= max => {
                        let span = i64::from(max) - i64::from(min) + 1;
                        (i64::from(min) + self.rng.range(span as u64) as i64) as i32
                    }
                    _ => {
                        self.warning(
                            &definition.path,
                            "non-absolute start_height requires world bounds and is previewed at relative height zero",
                        );
                        0
                    }
                }
            }
        }
    }

    fn anchor_offset(&mut self, anchor: JigsawAnchorPoint, path: &str) -> i32 {
        self.anchor_offset_if_absolute(anchor).unwrap_or_else(|| {
            self.warning(
                path,
                "non-absolute start_height requires world bounds and is previewed at relative height zero",
            );
            0
        })
    }

    fn anchor_offset_if_absolute(&self, anchor: JigsawAnchorPoint) -> Option<i32> {
        match anchor {
            JigsawAnchorPoint::Absolute(value) => Some(value),
            JigsawAnchorPoint::AboveBottom(_)
            | JigsawAnchorPoint::BelowTop(_)
            | JigsawAnchorPoint::FromSea(_) => None,
        }
    }

    fn warning(&mut self, path: &str, message: impl Into<String>) {
        let message = message.into();
        if self
            .diagnostic_keys
            .insert((path.to_owned(), message.clone()))
        {
            self.diagnostics.push(JigsawPackDiagnostic {
                severity: JigsawDiagnosticSeverity::Warning,
                path: path.to_owned(),
                message,
            });
        }
    }

    fn overall_bounds(&self) -> Option<Bounds> {
        self.pieces
            .iter()
            .map(|piece| piece.bounds)
            .reduce(|left, right| Bounds {
                min: [
                    left.min[0].min(right.min[0]),
                    left.min[1].min(right.min[1]),
                    left.min[2].min(right.min[2]),
                ],
                max: [
                    left.max[0].max(right.max[0]),
                    left.max[1].max(right.max[1]),
                    left.max[2].max(right.max[2]),
                ],
            })
    }

    /// Pieces and connectors in the coordinates of the assembled preview.
    fn placed_wire(&self) -> (Vec<JigsawPlacedPiece>, Vec<JigsawPlacedConnector>) {
        let Some(overall) = self.overall_bounds() else {
            return (Vec::new(), Vec::new());
        };
        let shift = |position: [i32; 3]| {
            [
                position[0] - overall.min[0],
                position[1] - overall.min[1],
                position[2] - overall.min[2],
            ]
        };
        let mut pieces = Vec::with_capacity(self.pieces.len());
        let mut connectors = Vec::new();
        for (index, piece) in self.pieces.iter().enumerate() {
            pieces.push(JigsawPlacedPiece {
                path: piece.path.clone(),
                pool: piece.pool.clone(),
                element: piece.element,
                depth: piece.depth,
                rotation: piece.rotation,
                min: shift(piece.bounds.min),
                max: shift(piece.bounds.max),
                parent: piece.parent.map(|parent| parent as u32),
            });
            for jigsaw in &piece.template.jigsaws {
                let local = [jigsaw.x, jigsaw.y, jigsaw.z];
                let rotated = rotate_position(local, piece.template.document.size, piece.rotation);
                let state = if self.connected.contains(&(index, local)) {
                    JigsawConnectorState::Connected
                } else if jigsaw.target_pool.is_empty() {
                    JigsawConnectorState::Unused
                } else {
                    JigsawConnectorState::Open
                };
                connectors.push(JigsawPlacedConnector {
                    piece: index as u32,
                    position: shift([
                        piece.origin[0] + rotated[0],
                        piece.origin[1] + rotated[1],
                        piece.origin[2] + rotated[2],
                    ]),
                    facing: rotate_direction(jigsaw.facing, piece.rotation),
                    local,
                    name: jigsaw.name.clone(),
                    target: jigsaw.target.clone(),
                    target_pool: jigsaw.target_pool.clone(),
                    state,
                });
            }
        }
        (pieces, connectors)
    }

    fn finish(&mut self) -> Result<McStructureDocument, JigsawAssemblyError> {
        let overall = self.overall_bounds().ok_or(JigsawAssemblyError::Empty)?;
        let size = McStructureSize {
            x: extent(overall.min[0], overall.max[0])?,
            y: extent(overall.min[1], overall.max[1])?,
            z: extent(overall.min[2], overall.max[2])?,
        };
        let mut assembled = McStructureDocument::create(size, McStructureBlock::air())?;
        let air = McStructureBlock::air();
        for index in 0..self.pieces.len() {
            let piece = &self.pieces[index];
            let TemplateBlocks { document, jigsaws } = piece.template;
            let (origin, rotation) = (piece.origin, piece.rotation);
            let processors = piece.processors.clone().and_then(|identifier| {
                let list = self.pack.processor(&identifier)?;
                Some((identifier, list))
            });
            // A palette entry turns the same way wherever it is placed, and is
            // looked up in the assembled palette only the first time.
            let palette = document
                .palette
                .iter()
                .map(|block| (!block.is_jigsaw()).then(|| rotate_block(block.clone(), rotation)))
                .collect::<Vec<_>>();
            let mut assembled_indices = vec![None; palette.len()];
            let turns_into = jigsaws
                .iter()
                .map(|jigsaw| {
                    (
                        [jigsaw.x, jigsaw.y, jigsaw.z],
                        rotate_block(jigsaw.turns_into.clone(), rotation),
                    )
                })
                .collect::<BTreeMap<_, _>>();
            let mut processor_runtime = ProcessorRuntime::default();
            for x in 0..document.size.x {
                for y in 0..document.size.y {
                    for z in 0..document.size.z {
                        let local = [x, y, z];
                        let rotated = rotate_position(local, document.size, rotation);
                        let world: [i32; 3] =
                            std::array::from_fn(|axis| origin[axis] + rotated[axis]);
                        let target: [u32; 3] = std::array::from_fn(|axis| {
                            u32::try_from(world[axis] - overall.min[axis])
                                .expect("normalized coordinate")
                        });
                        for layer in [StructureLayer::Primary, StructureLayer::Secondary] {
                            let Ok(entry) = usize::try_from(document.block_index(x, y, z, layer)?)
                            else {
                                continue;
                            };
                            let mut block = Cow::Borrowed(match &palette[entry] {
                                Some(block) => block,
                                None => turns_into.get(&local).unwrap_or(&air),
                            });
                            if let Some((identifier, list)) = &processors {
                                let location = assembled
                                    .block(target[0], target[1], target[2])?
                                    .unwrap_or(&air);
                                let position = std::array::from_fn(|axis| {
                                    world[axis].saturating_sub(self.structure_center[axis])
                                });
                                self.apply_processors(
                                    list,
                                    &mut block,
                                    ProcessorCall {
                                        location,
                                        position,
                                        identifier,
                                        runtime: &mut processor_runtime,
                                        path: Vec::new(),
                                    },
                                );
                            }
                            if block.is_air() && layer == StructureLayer::Secondary {
                                continue;
                            }
                            let index = match block {
                                Cow::Borrowed(block) if palette[entry].is_some() => {
                                    *assembled_indices[entry]
                                        .get_or_insert_with(|| assembled.palette_index(block))
                                }
                                block => assembled.palette_index(&block),
                            };
                            assembled
                                .set_palette_index(target[0], target[1], target[2], index, layer)?;
                        }
                    }
                }
            }
        }
        Ok(assembled)
    }

    fn apply_processors(
        &mut self,
        list: &JigsawProcessorList,
        block: &mut Cow<'_, McStructureBlock>,
        mut call: ProcessorCall<'_>,
    ) {
        for (index, processor) in list.processors.iter().enumerate() {
            call.path.clear();
            call.path.push(index);
            self.apply_processor(processor, block, &mut call);
        }
    }

    fn apply_processor(
        &mut self,
        processor: &JigsawProcessor,
        block: &mut Cow<'_, McStructureBlock>,
        call: &mut ProcessorCall<'_>,
    ) -> bool {
        match processor {
            JigsawProcessor::Capped { delegate, limit } => {
                let requested = if let Some(requested) = call.runtime.capped_limits.get(&call.path)
                {
                    *requested
                } else {
                    let requested = self.sample_int_provider(limit).max(0);
                    let requested = usize::try_from(requested).unwrap_or(4096).min(4096);
                    if requested >= 4096 {
                        self.warning(
                            call.identifier,
                            "capped processor limit was clamped to 4096 for preview safety",
                        );
                    }
                    call.runtime
                        .capped_limits
                        .insert(call.path.clone(), requested);
                    requested
                };
                let count = call
                    .runtime
                    .capped_counts
                    .get(&call.path)
                    .copied()
                    .unwrap_or(0);
                if count >= requested {
                    return false;
                }
                call.path.push(0);
                let applied = self.apply_processor(delegate, block, call);
                call.path.pop();
                if applied {
                    *call
                        .runtime
                        .capped_counts
                        .entry(call.path.clone())
                        .or_default() += 1;
                }
                applied
            }
            JigsawProcessor::Rule { rules } => {
                let mut applied = false;
                for rule in rules {
                    if rule.input_predicate.as_ref().is_some_and(|predicate| {
                        !self.matches_predicate(predicate, block, call.identifier)
                    }) || rule.location_predicate.as_ref().is_some_and(|predicate| {
                        !self.matches_predicate(predicate, call.location, call.identifier)
                    }) || rule.position_predicate.as_ref().is_some_and(|predicate| {
                        !self.matches_position_predicate(predicate, call.position, call.identifier)
                    }) {
                        continue;
                    }
                    applied = true;
                    if let Some(output) = &rule.output_state {
                        if let Some(output) = block_from_state(output) {
                            *block = Cow::Owned(output);
                        }
                    }
                    if let Some(modifier) = &rule.block_entity_modifier {
                        if !matches!(modifier, JigsawBlockEntityModifier::Passthrough) {
                            self.warning(
                                call.identifier,
                                "block entity modifiers are retained but not applied to structure-only previews",
                            );
                        }
                    }
                }
                applied
            }
            JigsawProcessor::Unsupported { processor_type } => {
                self.warning(
                    call.identifier,
                    format!("processor type `{processor_type}` was skipped in the preview"),
                );
                false
            }
        }
    }

    fn matches_predicate(
        &mut self,
        predicate: &JigsawPredicate,
        block: &McStructureBlock,
        identifier: &str,
    ) -> bool {
        match predicate {
            JigsawPredicate::AlwaysTrue => true,
            JigsawPredicate::BlockMatch { block: name } => block.name == *name,
            JigsawPredicate::BlockStateMatch { block_state } => {
                block_matches_state(block, block_state)
            }
            JigsawPredicate::RandomBlockMatch {
                block: name,
                probability,
            } => block.name == *name && self.sample_probability(*probability),
            JigsawPredicate::RandomBlockStateMatch {
                block_state,
                probability,
            } => block_matches_state(block, block_state) && self.sample_probability(*probability),
            JigsawPredicate::TagMatch { tag } => self.pack.block_has_tag(&block.name, tag),
            JigsawPredicate::Unsupported { predicate_type } => {
                self.warning(
                    identifier,
                    format!("predicate type `{predicate_type}` was skipped in the preview"),
                );
                false
            }
        }
    }

    fn matches_position_predicate(
        &mut self,
        predicate: &JigsawPositionPredicate,
        position: [i32; 3],
        identifier: &str,
    ) -> bool {
        match predicate {
            JigsawPositionPredicate::AlwaysTrue => true,
            JigsawPositionPredicate::AxisAlignedLinear {
                axis,
                max_chance,
                max_dist,
                min_chance,
                min_dist,
            } => {
                let axis = match axis.as_str() {
                    "x" => position[0],
                    "y" => position[1],
                    "z" => position[2],
                    _ => {
                        self.warning(
                            identifier,
                            format!("unknown position predicate axis `{axis}`"),
                        );
                        return false;
                    }
                };
                let distance = axis.unsigned_abs() as i32;
                let chance = if distance <= *min_dist {
                    *min_chance
                } else if distance >= *max_dist {
                    *max_chance
                } else {
                    let progress = (distance - min_dist) as f64 / (*max_dist - *min_dist) as f64;
                    min_chance + (max_chance - min_chance) * progress
                };
                self.sample_probability(chance)
            }
            JigsawPositionPredicate::Unsupported { predicate_type } => {
                self.warning(
                    identifier,
                    format!("position predicate `{predicate_type}` was skipped in the preview"),
                );
                false
            }
        }
    }

    fn sample_int_provider(&mut self, provider: &JigsawIntProvider) -> i32 {
        match provider {
            JigsawIntProvider::Constant(value) => *value,
            JigsawIntProvider::Uniform { min, max } if max >= min => {
                let span = i64::from(*max) - i64::from(*min) + 1;
                *min + self.rng.range(u64::try_from(span).unwrap_or(1)) as i32
            }
            JigsawIntProvider::Uniform { min, .. } => *min,
        }
    }

    fn sample_probability(&mut self, probability: f64) -> bool {
        if probability <= 0.0 {
            return false;
        }
        if probability >= 1.0 {
            return true;
        }
        (self.rng.next() as f64 / u64::MAX as f64) < probability
    }
}

fn connectors_for_piece(
    piece: usize,
    path: &str,
    template: &TemplateBlocks,
    origin: [i32; 3],
    rotation: u8,
    used_connector: Option<[u32; 3]>,
    depth: u32,
) -> Vec<PendingConnector> {
    template
        .jigsaws
        .iter()
        .filter(|jigsaw| {
            used_connector != Some([jigsaw.x, jigsaw.y, jigsaw.z]) && !jigsaw.target_pool.is_empty()
        })
        .map(|jigsaw| {
            pending_connector(
                piece,
                path,
                template.document.size,
                origin,
                rotation,
                depth,
                jigsaw,
            )
        })
        .collect()
}

fn pending_connector(
    piece: usize,
    path: &str,
    size: McStructureSize,
    origin: [i32; 3],
    rotation: u8,
    depth: u32,
    jigsaw: &McStructureJigsaw,
) -> PendingConnector {
    let local = rotate_position([jigsaw.x, jigsaw.y, jigsaw.z], size, rotation);
    PendingConnector {
        piece,
        local: [jigsaw.x, jigsaw.y, jigsaw.z],
        source_path: path.to_owned(),
        position: [
            origin[0] + local[0],
            origin[1] + local[1],
            origin[2] + local[2],
        ],
        facing: rotate_direction(jigsaw.facing, rotation),
        target: jigsaw.target.clone(),
        target_pool: jigsaw.target_pool.clone(),
        joint: jigsaw.joint.clone(),
        selection_priority: jigsaw.selection_priority,
        depth,
    }
}

fn offset_position(position: [i32; 3], offset: [i32; 3]) -> Result<[i32; 3], JigsawAssemblyError> {
    let mut result = position;
    for (coordinate, delta) in result.iter_mut().zip(offset) {
        *coordinate = coordinate
            .checked_add(delta)
            .ok_or(JigsawAssemblyError::CoordinateOverflow)?;
    }
    Ok(result)
}

fn piece_bounds(
    origin: [i32; 3],
    size: McStructureSize,
    rotation: u8,
) -> Result<Bounds, JigsawAssemblyError> {
    let rotated = rotated_size(size, rotation);
    let extent = [rotated.x, rotated.y, rotated.z].map(|size| size as i32 - 1);
    Ok(Bounds {
        min: origin,
        max: offset_position(origin, extent)?,
    })
}

fn within_distance(
    bounds: Bounds,
    definition: &JigsawStructureDefinition,
    center: [i32; 3],
) -> bool {
    let horizontal = definition.max_horizontal_distance as i32;
    if bounds.min[0] - center[0] < -horizontal
        || bounds.max[0] - center[0] > horizontal
        || bounds.min[2] - center[2] < -horizontal
        || bounds.max[2] - center[2] > horizontal
    {
        return false;
    }
    if let Some(vertical) = definition.max_vertical_distance {
        let vertical = vertical as i32;
        if bounds.min[1] - center[1] < -vertical || bounds.max[1] - center[1] > vertical {
            return false;
        }
    }
    true
}

fn block_from_state(state: &JigsawBlockState) -> Option<McStructureBlock> {
    let states = state.states.as_object()?.iter().try_fold(
        NbtCompound::new(),
        |mut states, (key, value)| {
            states.insert(key.clone(), json_to_nbt(value)?);
            Some(states)
        },
    )?;
    Some(McStructureBlock {
        name: state.name.clone(),
        states,
        version: 18168865,
    })
}

fn block_matches_state(block: &McStructureBlock, state: &JigsawBlockState) -> bool {
    if block.name != state.name {
        return false;
    }
    let Some(expected) = state.states.as_object() else {
        return false;
    };
    let actual = salp_bedrock_formats::nbt_state_json::compound_to_json(&block.states);
    expected
        .iter()
        .all(|(key, value)| actual.get(key).is_some_and(|actual| actual == value))
}

fn json_to_nbt(value: &serde_json::Value) -> Option<NbtTag> {
    match value {
        serde_json::Value::Null => None,
        serde_json::Value::Bool(value) => Some(NbtTag::Byte(if *value { 1 } else { 0 })),
        serde_json::Value::Number(value) => value
            .as_i64()
            .map(|value| {
                i32::try_from(value)
                    .map(NbtTag::Int)
                    .unwrap_or(NbtTag::Long(value))
            })
            .or_else(|| value.as_f64().map(NbtTag::Double)),
        serde_json::Value::String(value) => Some(NbtTag::String(value.clone())),
        serde_json::Value::Array(values) => {
            let tags = values.iter().map(json_to_nbt).collect::<Option<Vec<_>>>()?;
            let element_type = tags
                .first()
                .map(NbtTag::tag_type)
                .unwrap_or(NbtTagType::End);
            if tags.iter().any(|tag| tag.tag_type() != element_type) {
                return None;
            }
            Some(NbtTag::List(NbtList {
                element_type,
                values: tags,
            }))
        }
        serde_json::Value::Object(values) => Some(NbtTag::Compound(
            values
                .iter()
                .map(|(key, value)| Some((key.clone(), json_to_nbt(value)?)))
                .collect::<Option<NbtCompound>>()?,
        )),
    }
}

fn rotated_size(size: McStructureSize, rotation: u8) -> McStructureSize {
    if rotation.is_multiple_of(2) {
        size
    } else {
        McStructureSize {
            x: size.z,
            y: size.y,
            z: size.x,
        }
    }
}

fn rotate_position(position: [u32; 3], size: McStructureSize, rotation: u8) -> [i32; 3] {
    let [x, y, z] = position;
    let (x, z) = match rotation % 4 {
        0 => (x, z),
        1 => (size.z - 1 - z, x),
        2 => (size.x - 1 - x, size.z - 1 - z),
        _ => (z, size.x - 1 - x),
    };
    [x as i32, y as i32, z as i32]
}

fn opposite(direction: FaceDirection) -> FaceDirection {
    match direction {
        FaceDirection::West => FaceDirection::East,
        FaceDirection::East => FaceDirection::West,
        FaceDirection::Down => FaceDirection::Up,
        FaceDirection::Up => FaceDirection::Down,
        FaceDirection::North => FaceDirection::South,
        FaceDirection::South => FaceDirection::North,
    }
}

fn direction_vector(direction: FaceDirection) -> [i32; 3] {
    match direction {
        FaceDirection::West => [-1, 0, 0],
        FaceDirection::East => [1, 0, 0],
        FaceDirection::Down => [0, -1, 0],
        FaceDirection::Up => [0, 1, 0],
        FaceDirection::North => [0, 0, -1],
        FaceDirection::South => [0, 0, 1],
    }
}

fn extent(min: i32, max: i32) -> Result<u32, JigsawAssemblyError> {
    max.checked_sub(min)
        .and_then(|value| value.checked_add(1))
        .and_then(|value| u32::try_from(value).ok())
        .ok_or(JigsawAssemblyError::CoordinateOverflow)
}

fn select_structure_from_set(set: &crate::JigsawStructureSet, seed: u64) -> Option<String> {
    let total = set
        .structures
        .iter()
        .filter(|structure| structure.weight > 0)
        .map(|structure| u64::try_from(structure.weight).unwrap_or(0))
        .sum::<u64>();
    if total == 0 {
        return None;
    }
    let mut rng = PreviewRng::new(seed);
    let mut selected = rng.range(total);
    set.structures.iter().find_map(|structure| {
        let weight = u64::try_from(structure.weight).unwrap_or(0);
        if selected < weight {
            Some(structure.identifier.clone())
        } else {
            selected -= weight;
            None
        }
    })
}

struct PreviewRng(u64);

impl PreviewRng {
    fn new(seed: u64) -> Self {
        Self(if seed == 0 {
            0x9e37_79b9_7f4a_7c15
        } else {
            seed
        })
    }

    fn next(&mut self) -> u64 {
        let mut value = self.0;
        value ^= value << 13;
        value ^= value >> 7;
        value ^= value << 17;
        self.0 = value;
        value
    }

    fn range(&mut self, upper: u64) -> u64 {
        self.next() % upper
    }
}

#[cfg(test)]
#[path = "jigsaw_assembly_tests.rs"]
pub(crate) mod tests;

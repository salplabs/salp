//! Pack-level jigsaw graph for editors.
//!
//! The graph lists every indexed structure, set, pool, processor list and
//! `.mcstructure` template of one behavior pack together with the connectors
//! authored inside each template. It does not depend on a seed, so editors can
//! show and repair broken references even when an assembly fails.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::{JigsawPackIndex, JigsawPoolElementKind, JigsawProjection};
use salp_bedrock_formats::structure::{McStructureDocument, McStructureJigsaw};

use salp_protocol::{
    JigsawConnectorData, JigsawGraph, JigsawGraphConnector, JigsawGraphElement,
    JigsawGraphElementKind, JigsawGraphPool, JigsawGraphResource, JigsawGraphStructure,
    JigsawGraphStructureSet, JigsawGraphTemplate, JigsawGraphWeighted,
};

/// Build the graph from the pack index and its templates' entries (see
/// [`template`]), in [`JigsawPackIndex::structure_files`] order.
pub(crate) fn jigsaw_graph(
    pack: &JigsawPackIndex,
    templates: Vec<JigsawGraphTemplate>,
) -> JigsawGraph {
    let pools = pack
        .pools()
        .map(|pool| JigsawGraphPool {
            identifier: pool.identifier.clone(),
            path: pool.path.clone(),
            fallback: pool.fallback.clone(),
            elements: pool
                .elements
                .iter()
                .map(|element| {
                    let (kind, structure_path, processors, feature, terrain_matching) =
                        match &element.kind {
                            JigsawPoolElementKind::Single {
                                structure_path,
                                processors,
                                projection,
                            } => (
                                JigsawGraphElementKind::Single,
                                Some(structure_path.clone()),
                                processors.clone(),
                                None,
                                *projection == JigsawProjection::TerrainMatching,
                            ),
                            JigsawPoolElementKind::Feature { identifier } => (
                                JigsawGraphElementKind::Feature,
                                pack.feature(identifier)
                                    .and_then(|feature| feature.structure_path.clone()),
                                None,
                                Some(identifier.clone()),
                                false,
                            ),
                            JigsawPoolElementKind::Empty => {
                                (JigsawGraphElementKind::Empty, None, None, None, false)
                            }
                            JigsawPoolElementKind::Unsupported { .. } => {
                                (JigsawGraphElementKind::Unsupported, None, None, None, false)
                            }
                        };
                    JigsawGraphElement {
                        index: element.source_index as u32,
                        weight: element.weight,
                        kind,
                        structure_path,
                        processors,
                        feature,
                        terrain_matching,
                    }
                })
                .collect(),
        })
        .collect::<Vec<_>>();
    let structures_wire = pack
        .structures()
        .map(|definition| {
            let pool_aliases = definition.alias_targets();
            JigsawGraphStructure {
                identifier: definition.identifier.clone(),
                path: definition.path.clone(),
                start_pool: definition.start_pool.clone(),
                start_jigsaw_name: definition.start_jigsaw_name.clone(),
                max_depth: definition.max_depth,
                pools: reachable_pools(&definition.start_pool, &pools, &templates, &pool_aliases),
                pool_aliases,
            }
        })
        .collect();
    JigsawGraph {
        behavior_pack_root: pack.behavior_pack_root().to_owned(),
        structures: structures_wire,
        structure_sets: pack
            .structure_sets()
            .map(|set| JigsawGraphStructureSet {
                identifier: set.identifier.clone(),
                path: set.path.clone(),
                structures: set
                    .structures
                    .iter()
                    .map(|entry| JigsawGraphWeighted {
                        identifier: entry.identifier.clone(),
                        weight: entry.weight,
                    })
                    .collect(),
            })
            .collect(),
        pools,
        processors: pack
            .processors()
            .map(|list| JigsawGraphResource {
                identifier: list.identifier.clone(),
                path: list.path.clone(),
            })
            .collect(),
        templates,
    }
}

/// One template's graph entry: its size and connectors, or why it could not be read.
pub fn template(path: &str, bytes: Option<&[u8]>) -> JigsawGraphTemplate {
    let parsed = bytes
        .ok_or_else(|| "the structure file could not be read".to_owned())
        .and_then(|bytes| McStructureDocument::from_bytes(bytes).map_err(|e| e.to_string()));
    match parsed {
        Ok(document) => JigsawGraphTemplate {
            path: path.to_owned(),
            size: [document.size.x, document.size.y, document.size.z],
            connectors: document.jigsaws().into_iter().map(connector).collect(),
            error: None,
        },
        Err(error) => JigsawGraphTemplate {
            path: path.to_owned(),
            size: [0, 0, 0],
            connectors: Vec::new(),
            error: Some(error),
        },
    }
}

fn connector(jigsaw: McStructureJigsaw) -> JigsawGraphConnector {
    JigsawGraphConnector {
        position: [jigsaw.x, jigsaw.y, jigsaw.z],
        facing: jigsaw.facing,
        rotation: jigsaw.rotation,
        data: JigsawConnectorData {
            name: jigsaw.name,
            target: jigsaw.target,
            target_pool: jigsaw.target_pool,
            final_state: block_state_spec(&jigsaw.turns_into),
            joint: jigsaw.joint,
            selection_priority: jigsaw.selection_priority,
            placement_priority: jigsaw.placement_priority,
        },
    }
}

/// `name[state=value,...]`, the notation used by `final_state`.
fn block_state_spec(block: &salp_bedrock_formats::McStructureBlock) -> String {
    if block.states.is_empty() {
        return block.name.clone();
    }
    let states = block
        .states
        .iter()
        .map(|(key, value)| {
            let value = match value {
                salp_bedrock_formats::NbtTag::String(value) => format!("\"{value}\""),
                salp_bedrock_formats::NbtTag::Byte(value) => (*value != 0).to_string(),
                salp_bedrock_formats::NbtTag::Int(value) => value.to_string(),
                other => format!("{other:?}"),
            };
            format!("\"{key}\"={value}")
        })
        .collect::<Vec<_>>()
        .join(",");
    format!("{}[{states}]", block.name)
}

/// A deterministic loop resolves to the first repeated name. Mark the
/// loop itself so each incoming edge can enter it at a different pool.
/// Do not combine alternatives into a cycle: the choices may be exclusive.
fn alias_cycles(aliases: &BTreeMap<String, Vec<String>>) -> BTreeSet<&str> {
    let mut visited = BTreeSet::new();
    let mut cycles = BTreeSet::new();
    let mut path = Vec::new();
    for start in aliases.keys() {
        path.clear();
        let mut id = start.as_str();
        while let Some(targets) = aliases.get(id) {
            let [target] = targets.as_slice() else { break };
            if !visited.insert(id) {
                if let Some(at) = path.iter().position(|&previous| previous == id) {
                    cycles.extend(path[at..].iter().copied());
                }
                break;
            }
            path.push(id);
            id = target;
        }
    }
    cycles
}

/// Pools reachable from `start_pool` through template connectors and fallbacks, in
/// breadth-first order. Missing pools are kept so editors can flag them.
pub(super) fn reachable_pools(
    start_pool: &str,
    pools: &[JigsawGraphPool],
    templates: &[JigsawGraphTemplate],
    aliases: &BTreeMap<String, Vec<String>>,
) -> Vec<String> {
    let pools = pools
        .iter()
        .map(|pool| (pool.identifier.as_str(), pool))
        .collect::<BTreeMap<_, _>>();
    let templates = templates
        .iter()
        .map(|template| (template.path.as_str(), template))
        .collect::<BTreeMap<_, _>>();
    let mut seen = BTreeSet::new();
    let mut order = Vec::new();
    let cycles = alias_cycles(aliases);
    let mut queue = VecDeque::from([start_pool.to_owned()]);
    while let Some(identifier) = queue.pop_front() {
        if identifier.is_empty() || !seen.insert(identifier.clone()) {
            continue;
        }
        if let Some(targets) = aliases.get(&identifier) {
            if !cycles.contains(identifier.as_str()) {
                queue.extend(targets.iter().cloned());
                continue;
            }
        }
        order.push(identifier.clone());
        let Some(pool) = pools.get(identifier.as_str()) else {
            continue;
        };
        if let Some(fallback) = &pool.fallback {
            queue.push_back(fallback.clone());
        }
        for element in &pool.elements {
            let Some(template) = element
                .structure_path
                .as_deref()
                .and_then(|path| templates.get(path))
            else {
                continue;
            };
            for connector in &template.connectors {
                queue.push_back(connector.data.target_pool.clone());
            }
        }
    }
    order
}

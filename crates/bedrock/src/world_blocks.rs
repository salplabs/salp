//! Block and terrain-texture resolution for structure/world previews.
//!
//! The editor consumes a deliberately small, renderer-facing model instead
//! of leaking the many historical Bedrock block JSON shapes into the UI.
//! A vanilla release's documents form the base; project documents layer over
//! it, so authored packs always win for the same identifier or
//! terrain-texture alias.

use std::sync::Arc;

use indexmap::IndexMap;
use salp_json::{JsonDocument, JsonNode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

pub use salp_protocol::{WorldBlockDefinition, WorldBlockDiagnostic, WorldBlockSource};

const VANILLA_SOURCE: &str = "vanilla resource pack";

/// Legacy block states whose value selects a terrain texture variant, with
/// the values in the order of the variant lists (the block's former data
/// value). `stone_slab` with `stone_slab_type: "brick"` draws the fifth
/// texture of `stone_slab_top`; flattened identifiers (`brick_slab`) name
/// single textures and need no selection.
const VARIANT_STATES: &[(&str, &[&str])] = &[
    (
        "stone_slab_type",
        &[
            "smooth_stone",
            "sandstone",
            "wood",
            "cobblestone",
            "brick",
            "stone_brick",
            "quartz",
            "nether_brick",
        ],
    ),
    (
        "stone_slab_type_2",
        &[
            "red_sandstone",
            "purpur",
            "prismarine_rough",
            "prismarine_dark",
            "prismarine_brick",
            "mossy_cobblestone",
            "smooth_sandstone",
            "red_nether_brick",
        ],
    ),
    (
        "stone_slab_type_3",
        &[
            "end_stone_brick",
            "smooth_red_sandstone",
            "polished_andesite",
            "andesite",
            "diorite",
            "polished_diorite",
            "granite",
            "polished_granite",
        ],
    ),
    (
        "stone_slab_type_4",
        &[
            "mossy_stone_brick",
            "smooth_quartz",
            "stone",
            "cut_sandstone",
            "cut_red_sandstone",
        ],
    ),
    (
        "wall_block_type",
        &[
            "cobblestone",
            "mossy_cobblestone",
            "granite",
            "diorite",
            "andesite",
            "sandstone",
            "brick",
            "stone_brick",
            "mossy_stone_brick",
            "nether_brick",
            "end_brick",
            "prismarine",
            "red_sandstone",
            "red_nether_brick",
        ],
    ),
    (
        "wood_type",
        &["oak", "spruce", "birch", "jungle", "acacia", "dark_oak"],
    ),
    (
        "color",
        &[
            "white",
            "orange",
            "magenta",
            "light_blue",
            "yellow",
            "lime",
            "pink",
            "gray",
            "silver",
            "cyan",
            "purple",
            "blue",
            "brown",
            "green",
            "red",
            "black",
        ],
    ),
    (
        "stone_type",
        &[
            "stone",
            "granite",
            "granite_smooth",
            "diorite",
            "diorite_smooth",
            "andesite",
            "andesite_smooth",
        ],
    ),
    (
        "sand_stone_type",
        &["default", "heiroglyphs", "cut", "smooth"],
    ),
    (
        "stone_brick_type",
        &["default", "mossy", "cracked", "chiseled", "smooth"],
    ),
    ("prismarine_block_type", &["default", "dark", "bricks"]),
    ("chisel_type", &["default", "chiseled", "lines", "smooth"]),
    ("dirt_type", &["normal", "coarse"]),
    ("sand_type", &["normal", "red"]),
    ("old_log_type", &["oak", "spruce", "birch", "jungle"]),
    ("new_log_type", &["acacia", "dark_oak"]),
    ("old_leaf_type", &["oak", "spruce", "birch", "jungle"]),
    ("new_leaf_type", &["acacia", "dark_oak"]),
    (
        "sapling_type",
        &["oak", "spruce", "birch", "jungle", "acacia", "dark_oak"],
    ),
    ("sponge_type", &["dry", "wet"]),
    (
        "monster_egg_stone_type",
        &[
            "stone",
            "cobblestone",
            "stone_brick",
            "mossy_stone_brick",
            "cracked_stone_brick",
            "chiseled_stone_brick",
        ],
    ),
];
const VANILLA_UNAVAILABLE: &str =
    "vanilla block definitions are unavailable; vanilla blocks render as placeholders";

/// Resolution service over the protocol-owned catalog data. This transparent
/// wrapper keeps catalog behavior in Bedrock and preserves the emitted JSON.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct WorldBlockLibrary(salp_protocol::WorldBlockLibrary);

impl std::ops::Deref for WorldBlockLibrary {
    type Target = salp_protocol::WorldBlockLibrary;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl std::ops::DerefMut for WorldBlockLibrary {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

/// One layer's block, terrain atlas and geometry documents, as its index
/// classifies them (`clientBlock`, `block`, `terrainTexture`, `geometry`),
/// each in path order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WorldBlockSources {
    /// Resource pack `blocks.json` documents.
    pub client_blocks: Vec<(String, Arc<JsonDocument>)>,
    /// Behavior pack block definitions.
    pub blocks: Vec<(String, Arc<JsonDocument>)>,
    pub terrain: Vec<(String, Arc<JsonDocument>)>,
    pub geometries: Vec<(String, Arc<JsonDocument>)>,
}

impl WorldBlockSources {
    pub(crate) fn push(
        &mut self,
        kind: Option<&str>,
        path: &str,
        document: impl FnOnce() -> Arc<JsonDocument>,
    ) {
        if let Some(documents) = kind.and_then(|kind| self.of_type(kind)) {
            documents.push((path.to_owned(), document()));
        }
    }

    fn of_type(&mut self, kind: &str) -> Option<&mut Vec<(String, Arc<JsonDocument>)>> {
        match kind {
            "clientBlock" => Some(&mut self.client_blocks),
            "block" => Some(&mut self.blocks),
            "terrainTexture" => Some(&mut self.terrain),
            "geometry" => Some(&mut self.geometries),
            _ => None,
        }
    }

    /// Whether an edit to a file of this type changes these documents.
    pub(crate) fn reads_file_type(kind: &str) -> bool {
        Self::default().of_type(kind).is_some()
    }
}

#[derive(Debug, Clone, Error)]
pub enum WorldBlockError {
    #[error("could not parse {origin}: {message}")]
    Parse { origin: String, message: String },
}

// Strict previews and tolerant index rows share a single recovered arena.
fn strict_document<'a>(
    source: &str,
    document: &'a JsonDocument,
) -> Result<&'a JsonDocument, WorldBlockError> {
    if let Some(error) = salp_json::JsonParseError::from_document(document, None) {
        return Err(WorldBlockError::Parse {
            origin: source.into(),
            message: error.to_string(),
        });
    }
    Ok(document)
}

impl WorldBlockLibrary {
    /// The protocol catalog data, without copying it.
    pub fn into_inner(self) -> salp_protocol::WorldBlockLibrary {
        self.0
    }

    /// One geometry document; returns the identifiers it declares.
    fn merge_geometry(
        &mut self,
        source: &str,
        raw: &JsonDocument,
    ) -> Result<Vec<String>, WorldBlockError> {
        let mut declared = Vec::new();
        {
            let parsed = strict_document(source, raw)?;
            let Some(value) = parsed.root() else {
                return Ok(declared);
            };
            if let Some(geometry) = value.get("minecraft:geometry") {
                // One modern document may hold several geometries.
                let geometries: Vec<JsonNode<'_>> = match geometry.as_array() {
                    Some(entries) => entries.iter().collect(),
                    None if geometry.is_object() => vec![geometry],
                    None => Vec::new(),
                };
                for geometry in geometries {
                    let Some(identifier) = geometry
                        .pointer("/description/identifier")
                        .and_then(JsonNode::as_str)
                    else {
                        continue;
                    };
                    // Geometry documents leave through the world protocol as values.
                    let mut document = serde_json::Map::new();
                    if let Some(version) = value.get("format_version") {
                        document.insert("format_version".into(), version.to_value());
                    }
                    document.insert(
                        "minecraft:geometry".into(),
                        Value::Array(vec![geometry.to_value()]),
                    );
                    self.geometries
                        .get_or_insert_with(IndexMap::new)
                        .insert(identifier.into(), Value::Object(document));
                    declared.push(identifier.to_owned());
                }
            }
            if let Some(object) = value.as_object() {
                for (identifier, geometry) in object {
                    if identifier.starts_with("geometry.") && geometry.is_object() {
                        let mut document = serde_json::Map::new();
                        if let Some(version) = object.get("format_version") {
                            document.insert("format_version".into(), version.to_value());
                        }
                        document.insert(identifier.to_owned(), geometry.to_value());
                        self.geometries
                            .get_or_insert_with(IndexMap::new)
                            .insert(identifier.to_owned(), Value::Object(document));
                        declared.push(identifier.to_owned());
                    }
                }
            }
        }
        Ok(declared)
    }

    fn finish(&mut self) {
        if self
            .texture_variants
            .as_ref()
            .is_some_and(|variants| variants.is_empty())
        {
            self.texture_variants = None;
        }
        self.variant_states = self.texture_variants.as_ref().map(|_| {
            VARIANT_STATES
                .iter()
                .map(|(state, values)| {
                    (
                        (*state).to_owned(),
                        values.iter().map(|value| (*value).to_owned()).collect(),
                    )
                })
                .collect()
        });
        self.diagnostics.retain(|diagnostic| {
            !diagnostic
                .message
                .starts_with("missing terrain texture alias")
        });
        let missing: Vec<(String, String)> = self
            .blocks
            .values()
            .flat_map(|block| {
                block
                    .face_textures
                    .values()
                    .chain(block.texture.iter())
                    .filter_map(|texture| {
                        if texture.contains('/') || self.texture_path(texture).is_some() {
                            return None;
                        }
                        Some((block.identifier.clone(), texture.to_owned()))
                    })
            })
            .collect();
        for (identifier, texture) in missing {
            self.diagnostics.push(WorldBlockDiagnostic {
                source: identifier,
                message: format!("missing terrain texture alias `{texture}`"),
            });
        }
    }

    /// A vanilla release's library before a project layers over it: its
    /// `blocks.json` and terrain atlas, then the data-driven definitions
    /// (`black_concrete_slab`) for blocks `blocks.json` leaves untextured.
    /// Documents that do not parse are skipped.
    pub fn vanilla_base(sources: &WorldBlockSources) -> Self {
        let mut library = Self::default();
        for (source, raw) in &sources.client_blocks {
            let _ = library.merge_blocks(source, raw, WorldBlockSource::Vanilla);
        }
        for (source, raw) in &sources.terrain {
            let _ = library.merge_terrain(source, raw);
        }
        for (source, raw) in &sources.blocks {
            let mut own = Self::default();
            let Ok(declared) = own.merge_blocks(source, raw, WorldBlockSource::Vanilla) else {
                continue;
            };
            for identifier in declared {
                let textured = |block: Option<&WorldBlockDefinition>| {
                    block.is_some_and(|block| {
                        block.texture.is_some() || !block.face_textures.is_empty()
                    })
                };
                if textured(own.blocks.get(&identifier))
                    && !textured(library.blocks.get(&identifier))
                {
                    if let Some(definition) = own.blocks.shift_remove(&identifier) {
                        library.blocks.insert(identifier, definition);
                    }
                }
            }
        }
        library
    }

    /// A project's documents layered over a vanilla base
    /// ([`Self::vanilla_base`]): blocks override by identifier, atlas keys
    /// and geometries by key. Project documents that do not parse (an
    /// unsaved buffer mid-edit) are reported and skipped, so the rest still
    /// resolve. Also returns the project files each entry came from.
    pub fn layered(
        vanilla: Option<&Self>,
        project: Option<&WorldBlockSources>,
    ) -> (Self, salp_protocol::WorldBlockFiles) {
        let mut library = vanilla.cloned().unwrap_or_default();
        let mut files = salp_protocol::WorldBlockFiles::default();
        fn record(
            files: &mut std::collections::BTreeMap<String, Vec<String>>,
            keys: Vec<String>,
            source: &str,
        ) {
            for key in keys {
                let paths = files.entry(key).or_default();
                if !paths.iter().any(|path| path == source) {
                    paths.push(source.to_owned());
                }
            }
        }
        if let Some(project) = project {
            let mut failed = Vec::new();
            for (source, raw) in project.client_blocks.iter().chain(&project.blocks) {
                match library.merge_blocks(source, raw, WorldBlockSource::Pack) {
                    Ok(declared) => record(&mut files.blocks, declared, source),
                    Err(error) => failed.push((source, error)),
                }
            }
            for (source, raw) in &project.terrain {
                match library.merge_terrain(source, raw) {
                    Ok(declared) => record(&mut files.terrain, declared, source),
                    Err(error) => failed.push((source, error)),
                }
            }
            for (source, raw) in &project.geometries {
                match library.merge_geometry(source, raw) {
                    Ok(declared) => record(&mut files.geometries, declared, source),
                    Err(error) => failed.push((source, error)),
                }
            }
            for (source, error) in failed {
                library.diagnostics.push(WorldBlockDiagnostic {
                    source: source.to_string(),
                    message: error.to_string(),
                });
            }
        }
        library.finish();
        if vanilla.is_none() {
            library.diagnostics.push(WorldBlockDiagnostic {
                source: VANILLA_SOURCE.into(),
                message: VANILLA_UNAVAILABLE.into(),
            });
        }
        (library, files)
    }

    pub fn block(&self, identifier: &str) -> Option<&WorldBlockDefinition> {
        self.blocks.get(&normalize_identifier(identifier))
    }

    pub fn texture_path(&self, alias: &str) -> Option<&str> {
        self.textures
            .get(alias.trim_start_matches("textures/"))
            .map(String::as_str)
    }

    fn merge_blocks(
        &mut self,
        source: &str,
        raw: &JsonDocument,
        source_kind: WorldBlockSource,
    ) -> Result<Vec<String>, WorldBlockError> {
        let mut declared = Vec::new();
        let parsed = strict_document(source, raw)?;
        let Some(value) = parsed.root() else {
            return Ok(declared);
        };
        let Some(object) = value.as_object() else {
            return Ok(declared);
        };
        if let Some(blocks) = object.get("blocks").and_then(JsonNode::as_object) {
            for (identifier, definition) in blocks {
                declared.push(self.insert_block(source, identifier, definition, source_kind));
            }
        }
        // Modern individual block files put the identifier under the
        // minecraft:block description rather than using the object key.
        if let Some(block) = object.get("minecraft:block") {
            let identifier = block
                .pointer("/description/identifier")
                .and_then(JsonNode::as_str);
            if let Some(identifier) = identifier {
                declared.push(self.insert_block(source, identifier, value, source_kind));
                // Block models leave through the world protocol as values.
                let components = block
                    .get("components")
                    .and_then(JsonNode::as_object)
                    .map(|components| {
                        components
                            .iter()
                            .map(|(key, value)| (key.to_owned(), value.to_value()))
                            .collect()
                    })
                    .unwrap_or_default();
                let permutations = block
                    .get("permutations")
                    .and_then(JsonNode::as_array)
                    .map(|items| items.iter().map(JsonNode::to_value).collect());
                self.block_models.get_or_insert_with(IndexMap::new).insert(
                    normalize_identifier(identifier),
                    salp_protocol::WorldBlockModel {
                        components,
                        permutations,
                    },
                );
            }
        }
        // Mojang's vanilla blocks.json and many older packs use a flat
        // aggregate where the keys are identifiers and there is no `blocks`
        // wrapper. Only object values that look like block definitions are
        // accepted so document metadata is not exposed as blocks.
        for (identifier, definition) in object {
            if identifier == "format_version"
                || identifier == "minecraft:block"
                || identifier == "blocks"
                || identifier == "resource_pack_name"
                || identifier == "texture_name"
                || identifier == "padding"
                || identifier == "num_mip_levels"
            {
                continue;
            }
            if definition.is_object()
                && (identifier.contains(':')
                    || identifier.starts_with("minecraft_")
                    || identifier == "air"
                    || definition.get("textures").is_some()
                    || definition.get("source").is_some())
            {
                declared.push(self.insert_block(source, identifier, definition, source_kind));
            }
        }
        Ok(declared)
    }

    fn insert_block(
        &mut self,
        source: &str,
        identifier: &str,
        definition: JsonNode<'_>,
        source_kind: WorldBlockSource,
    ) -> String {
        let identifier = normalize_identifier(identifier);
        let (mut texture, mut face_textures) = block_textures(definition);
        // A behavior pack definition without material instances (vanilla's
        // data-driven `black_concrete_slab`, or a project copy of one) draws
        // with the resource pack's blocks.json textures, as in the game.
        if texture.is_none() && face_textures.is_empty() {
            if let Some(known) = self.blocks.get(&identifier) {
                texture = known.texture.clone();
                face_textures = known.face_textures.clone();
            }
        }
        let supported = definition
            .pointer("/minecraft:block/components/minecraft:material_instances")
            .is_some()
            || definition
                .pointer("/minecraft:block/components/material_instances")
                .is_some()
            || definition.get("textures").is_some()
            || texture.is_some();
        self.blocks.insert(
            identifier.clone(),
            WorldBlockDefinition {
                identifier: identifier.clone(),
                texture,
                face_textures,
                source: source_kind,
                supported,
            },
        );
        if !supported {
            self.diagnostics.push(WorldBlockDiagnostic {
                source: source.into(),
                message: "block has no recognizable full-cube material definition".into(),
            });
        }
        identifier
    }

    /// One terrain atlas; returns the keys it declares.
    fn merge_terrain(
        &mut self,
        source: &str,
        raw: &JsonDocument,
    ) -> Result<Vec<String>, WorldBlockError> {
        let mut declared = Vec::new();
        let parsed = strict_document(source, raw)?;
        let Some(texture_data) = parsed
            .root()
            .and_then(|root| root.get("texture_data"))
            .and_then(JsonNode::as_object)
        else {
            return Ok(declared);
        };
        for (alias, entry) in texture_data {
            let alias = alias.trim_start_matches("textures/");
            declared.push(alias.to_owned());
            if let Some(path) = texture_path(entry) {
                self.textures
                    .insert(alias.to_owned(), normalize_texture_path(path));
            }
            // A later pack's single texture replaces vanilla's variants too.
            match texture_variants(entry) {
                Some(variants) => {
                    self.texture_variants
                        .get_or_insert_with(IndexMap::new)
                        .insert(alias.to_owned(), variants);
                }
                None => {
                    if let Some(known) = self.texture_variants.as_mut() {
                        known.shift_remove(alias);
                    }
                }
            }
        }
        Ok(declared)
    }
}

fn normalize_texture_path(path: String) -> String {
    if path.starts_with("textures/") || path.contains('/') {
        path
    } else {
        format!("textures/blocks/{path}")
    }
}

fn normalize_identifier(identifier: &str) -> String {
    if identifier.contains(':') {
        identifier.to_owned()
    } else {
        format!("minecraft:{identifier}")
    }
}

fn block_textures(definition: JsonNode<'_>) -> (Option<String>, IndexMap<String, String>) {
    let mut faces = IndexMap::new();
    if let Some(value) = definition.get("textures") {
        collect_face_textures(value, &mut faces);
    }
    for key in [
        "/minecraft:block/components/minecraft:material_instances",
        "/minecraft:block/components/material_instances",
    ] {
        if let Some(value) = definition.pointer(key) {
            collect_face_textures(value, &mut faces);
        }
    }
    let texture = faces
        .get("*")
        .or_else(|| faces.get("default"))
        .or_else(|| faces.get("side"))
        .or_else(|| faces.values().next())
        .cloned();
    (texture, faces)
}

fn collect_face_textures(value: JsonNode<'_>, output: &mut IndexMap<String, String>) {
    if let Some(object) = value.as_object() {
        let has_directional_faces = object.keys().any(|key| {
            matches!(
                key.to_ascii_lowercase().as_str(),
                "up" | "down"
                    | "top"
                    | "bottom"
                    | "side"
                    | "north"
                    | "south"
                    | "east"
                    | "west"
                    | "*"
                    | "default"
            )
        });
        if has_directional_faces {
            for (face, value) in object {
                if let Some(texture) = texture_value(value) {
                    output.insert(face.to_ascii_lowercase(), texture);
                }
            }
            return;
        }
    }
    if let Some(texture) = texture_value(value) {
        output.insert("*".into(), texture);
        return;
    }
    let Some(object) = value.as_object() else {
        return;
    };
    for (face, value) in object {
        if let Some(texture) = texture_value(value) {
            output.insert(face.to_ascii_lowercase(), texture);
        }
    }
}

fn texture_path(entry: JsonNode<'_>) -> Option<String> {
    entry.get("textures").and_then(texture_value).or_else(|| {
        entry
            .get("path")
            .and_then(JsonNode::as_str)
            .map(str::to_owned)
    })
}

/// All textures of an alias whose `textures` list selects by a legacy
/// variant state, when they differ; one texture needs no selection.
fn texture_variants(entry: JsonNode<'_>) -> Option<Vec<String>> {
    let values = entry.get("textures")?.as_array()?;
    let variants: Vec<String> = values
        .iter()
        .map(|value| texture_value(value).map(normalize_texture_path))
        .collect::<Option<_>>()?;
    variants
        .iter()
        .any(|variant| *variant != variants[0])
        .then_some(variants)
}

fn texture_value(value: JsonNode<'_>) -> Option<String> {
    if let Some(text) = value.as_str() {
        return Some(text.to_owned());
    }
    if let Some(values) = value.as_array() {
        return values.first().and_then(texture_value);
    }
    const PREFERRED: [&str; 12] = [
        "path",
        "texture",
        "variations",
        "down",
        "side",
        "up",
        "north",
        "south",
        "west",
        "east",
        "default",
        "*",
    ];
    let object = value.as_object()?;
    let texture = |key: &str| object.get(key).and_then(texture_value);
    PREFERRED.into_iter().find_map(texture).or_else(|| {
        // Each value is looked at once: twice per level takes exponential time.
        let mut keys: Vec<_> = object
            .keys()
            .filter(|key| !PREFERRED.contains(key))
            .collect();
        keys.sort_unstable();
        keys.dedup();
        keys.into_iter().find_map(texture)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sources(
        blocks: &[(&str, &str)],
        terrain: &[(&str, &str)],
        geometries: &[(&str, &str)],
    ) -> WorldBlockSources {
        fn documents(list: &[(&str, &str)]) -> Vec<(String, Arc<JsonDocument>)> {
            list.iter()
                .map(|(path, raw)| ((*path).to_owned(), Arc::new(JsonDocument::parse(*raw))))
                .collect()
        }
        WorldBlockSources {
            client_blocks: documents(blocks),
            terrain: documents(terrain),
            geometries: documents(geometries),
            ..WorldBlockSources::default()
        }
    }

    /// `project` layered over `vanilla`, as `Layers::world_blocks` does.
    fn resolve(
        vanilla: Option<WorldBlockSources>,
        project: WorldBlockSources,
    ) -> WorldBlockLibrary {
        let base = vanilla.as_ref().map(WorldBlockLibrary::vanilla_base);
        WorldBlockLibrary::layered(base.as_ref(), Some(&project)).0
    }

    #[test]
    fn vanilla_documents_keep_vanilla_provenance() {
        let library = resolve(
            Some(sources(
                &[(
                    "resource_pack/blocks.json",
                    r#"{"format_version":[1,1,0],"air":{},"oak_log":{"textures":{"up":"log_top","down":"log_top","side":"log_oak"}}}"#,
                )],
                &[(
                    "resource_pack/textures/terrain_texture.json",
                    r#"{"resource_pack_name":"vanilla","texture_data":{"log_oak":{"textures":"textures/blocks/log_oak"},"log_top":{"textures":["textures/blocks/log_oak_top"]}}}"#,
                )],
                &[],
            )),
            WorldBlockSources::default(),
        );
        let oak = library.block("minecraft:oak_log").unwrap();
        assert_eq!(oak.source, WorldBlockSource::Vanilla);
        assert!(oak.face_textures.contains_key("side"));
        assert_eq!(
            library.block("minecraft:air").unwrap().source,
            WorldBlockSource::Vanilla
        );
        assert_eq!(
            library.texture_path("log_top"),
            Some("textures/blocks/log_oak_top")
        );
        assert!(!library
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message == VANILLA_UNAVAILABLE));
    }

    #[test]
    fn modern_material_instances_and_geometry_are_classified() {
        let library = resolve(
            Some(sources(
                &[("resource_pack/blocks.json", "{}")],
                &[(
                    "resource_pack/textures/terrain_texture.json",
                    "{\"texture_data\":{\"glow\":{\"textures\":\"textures/blocks/glow\"}}}",
                )],
                &[],
            )),
            sources(
                &[
                    (
                        "pack/blocks/glow.json",
                        r#"{"format_version":"1.20.0","minecraft:block":{"description":{"identifier":"demo:glow"},"components":{"minecraft:material_instances":{"*":{"texture":"glow"}}}}}"#,
                    ),
                    (
                        "pack/blocks/model.json",
                        r#"{"minecraft:block":{"description":{"identifier":"demo:model"},"components":{"minecraft:geometry":{"identifier":"geometry.custom"},"minecraft:material_instances":{"*":{"texture":"glow"}}}}}"#,
                    ),
                ],
                &[],
                &[],
            ),
        );
        assert_eq!(
            library.block("demo:glow").unwrap().texture.as_deref(),
            Some("glow")
        );
        assert!(library.block("demo:glow").unwrap().supported);
        assert!(library.block("demo:model").unwrap().supported);
        assert_eq!(
            library.block("demo:model").unwrap().texture.as_deref(),
            Some("glow")
        );
        assert_eq!(
            library.block_models.as_ref().unwrap()["demo:model"].components["minecraft:geometry"]
                ["identifier"],
            "geometry.custom"
        );
        assert!(!library
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("approximated")));
    }

    #[test]
    fn nested_values_without_a_texture_are_each_read_once() {
        for key in ["path", "other"] {
            let nested = format!(r#"{{"{key}":"#).repeat(100) + "{}" + &"}".repeat(100);
            let document = salp_json::JsonDocument::parse_strict(nested, None).unwrap();
            assert_eq!(texture_value(document.root().unwrap()), None);
        }
        let value = r#"{"b":{"side":{"path":"found"}},"a":{},"up":[{}]}"#;
        let document = salp_json::JsonDocument::parse_strict(value, None).unwrap();
        let texture = texture_value(document.root().unwrap());
        assert_eq!(texture.as_deref(), Some("found"));
    }

    #[test]
    fn missing_texture_alias_is_reported() {
        let library = resolve(
            Some(sources(
                &[(
                    "resource_pack/blocks.json",
                    r#"{"blocks":{"demo:missing":{"textures":"does_not_exist"}}}"#,
                )],
                &[("resource_pack/textures/terrain_texture.json", "{}")],
                &[],
            )),
            WorldBlockSources::default(),
        );
        assert!(library
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("does_not_exist")));
    }

    #[test]
    fn retains_model_components_permutations_and_all_geometry_identifiers() {
        let library = resolve(
            None,
            sources(
                &[(
                    "BP/blocks/custom.jsonc",
                    r#"{
            // Preserve authored model data for the shared entity compiler.
            "minecraft:block": {
                "description": { "identifier": "demo:model" },
                "components": {
                    "minecraft:geometry": "geometry.one",
                    "minecraft:transformation": { "rotation": [0, 90, 0] },
                    "minecraft:material_instances": { "*": { "texture": "demo", "render_method": "alpha_test" } }
                },
                "permutations": [{ "condition": "q.block_state('demo:open') == 1", "components": { "minecraft:geometry": { "identifier": "geometry.two" } } }]
            }
        }"#,
                )],
                &[],
                &[
                    (
                        "RP/models/blocks/custom.jsonc",
                        r#"{
            "format_version": "1.12.0",
            "minecraft:geometry": [
                { "description": { "identifier": "geometry.one", "texture_width": 16, "texture_height": 16 }, "bones": [] },
                { "description": { "identifier": "geometry.two" }, "bones": [] }
            ]
        }"#,
                    ),
                    (
                        "RP/models/legacy.json",
                        r#"{ "format_version": "1.8.0", "geometry.legacy": { "texturewidth": 16, "bones": [] }, "geometry.legacy_other": { "textureheight": 32, "bones": [] } }"#,
                    ),
                    (
                        "RP/models/single.json",
                        r#"{ "minecraft:geometry": { "description": { "identifier": "geometry.single" }, "bones": [] } }"#,
                    ),
                ],
            ),
        );
        let models = library.block_models.as_ref().unwrap();
        assert_eq!(
            models["demo:model"].components["minecraft:transformation"]["rotation"],
            serde_json::json!([0, 90, 0])
        );
        assert_eq!(
            models["demo:model"].permutations.as_ref().unwrap()[0]["components"]
                ["minecraft:geometry"]["identifier"],
            "geometry.two"
        );
        let geometries = library.geometries.as_ref().unwrap();
        assert_eq!(geometries.len(), 5);
        assert_eq!(
            geometries["geometry.single"]["minecraft:geometry"][0]["description"]["identifier"],
            "geometry.single"
        );
        assert_eq!(
            geometries["geometry.one"]["minecraft:geometry"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(geometries["geometry.one"]["format_version"], "1.12.0");
        for identifier in ["geometry.legacy", "geometry.legacy_other"] {
            let document = geometries[identifier].as_object().unwrap();
            assert_eq!(document.len(), 2);
            assert_eq!(document["format_version"], "1.8.0");
            assert!(document
                .keys()
                .all(|key| key == "format_version" || key == identifier));
        }
    }

    /// Excerpts of Mojang's 1.26.60 `blocks.json`, `terrain_texture.json` and
    /// the data-driven `behavior_pack/blocks/black_concrete_slab.block.json`.
    const VANILLA_BLOCKS: &str = r#"{
        "oak_stairs": { "sound": "wood", "textures": "wood_oak" },
        "stone_slab": { "sound": "stone", "textures": { "down": "stone_slab_bottom", "side": "stone_slab_side", "up": "stone_slab_top" } },
        "stone_brick_slab": { "sound": "stone", "textures": "stone_brick_slab" },
        "cobblestone_wall": { "sound": "stone", "textures": "flattened_cobblestone_wall" },
        "andesite_wall": { "sound": "stone", "textures": "andesite_wall" },
        "black_concrete_slab": { "sound": "stone", "textures": "black_concrete" }
    }"#;
    const VANILLA_TERRAIN: &str = r#"{
        "texture_data": {
            "wood_oak": { "textures": "textures/blocks/planks_oak" },
            "stone_slab_top": { "textures": ["textures/blocks/stone_slab_top", "textures/blocks/sandstone_top", "textures/blocks/planks_oak", "textures/blocks/cobblestone", "textures/blocks/brick", "textures/blocks/stonebrick", "textures/blocks/quartz_block_top", "textures/blocks/nether_brick"] },
            "stone_slab_side": { "textures": ["textures/blocks/stone_slab_side", "textures/blocks/sandstone_normal", "textures/blocks/planks_oak", "textures/blocks/cobblestone", "textures/blocks/brick", "textures/blocks/stonebrick", "textures/blocks/quartz_block_side", "textures/blocks/nether_brick"] },
            "stone_brick_slab": { "textures": "textures/blocks/stonebrick" },
            "flattened_cobblestone_wall": { "textures": "textures/blocks/cobblestone" },
            "andesite_wall": { "textures": "textures/blocks/stone_andesite" },
            "black_concrete": { "textures": "textures/blocks/concrete_black" },
            "sandstone_top": { "textures": ["textures/blocks/sandstone_top", "textures/blocks/sandstone_top"] },
            "grass_side": { "textures": { "variations": [{ "path": "textures/blocks/grass_side" }, { "path": "textures/blocks/grass_side_2" }] } }
        }
    }"#;
    const DATA_DRIVEN_SLAB: &str = r##"{
        "format_version": "1.26.50",
        "minecraft:block": {
            "description": {
                "identifier": "minecraft:black_concrete_slab",
                "internal_vanilla_data": { "block_archetype": { "slab_block": { "double_slab_block": "minecraft:black_concrete_double_slab", "is_double": false } } }
            },
            "components": { "minecraft:map_color": "#191919" }
        }
    }"##;

    fn vanilla(pack_blocks: &[(&str, &str)], pack_terrain: &[(&str, &str)]) -> WorldBlockLibrary {
        resolve(
            Some(sources(
                &[("resource_pack/blocks.json", VANILLA_BLOCKS)],
                &[(
                    "resource_pack/textures/terrain_texture.json",
                    VANILLA_TERRAIN,
                )],
                &[],
            )),
            sources(pack_blocks, pack_terrain, &[]),
        )
    }

    #[test]
    fn behavior_definitions_without_materials_keep_blocks_json_textures() {
        let library = vanilla(
            &[("BP/blocks/black_concrete_slab.block.json", DATA_DRIVEN_SLAB)],
            &[],
        );
        let slab = library.block("minecraft:black_concrete_slab").unwrap();
        assert_eq!(slab.texture.as_deref(), Some("black_concrete"));
        assert_eq!(slab.face_textures["*"], "black_concrete");
        assert!(slab.supported);
        assert!(
            library.block_models.as_ref().unwrap()["minecraft:black_concrete_slab"]
                .components
                .contains_key("minecraft:map_color")
        );
        assert!(!library
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.source.contains("black_concrete_slab")));

        // Authored material instances still replace the vanilla textures.
        let custom = r#"{"minecraft:block":{"description":{"identifier":"minecraft:black_concrete_slab"},"components":{"minecraft:material_instances":{"*":{"texture":"wood_oak"}}}}}"#;
        let library = vanilla(&[("BP/blocks/slab.json", custom)], &[]);
        assert_eq!(
            library
                .block("minecraft:black_concrete_slab")
                .unwrap()
                .texture
                .as_deref(),
            Some("wood_oak")
        );
    }

    #[test]
    fn terrain_variant_lists_are_kept_for_legacy_variant_states() {
        let library = vanilla(&[], &[]);
        // Flattened identifiers name one texture each.
        assert_eq!(
            library.texture_path("stone_brick_slab"),
            Some("textures/blocks/stonebrick")
        );
        assert_eq!(
            library.block("minecraft:oak_stairs").unwrap().face_textures["*"],
            "wood_oak"
        );
        let variants = library.texture_variants.as_ref().unwrap();
        assert_eq!(variants["stone_slab_top"].len(), 8);
        assert_eq!(variants["stone_slab_side"][4], "textures/blocks/brick");
        // Identical entries and random variations are not state variants.
        assert!(!variants.contains_key("sandstone_top"));
        assert!(!variants.contains_key("grass_side"));
        assert!(!variants.contains_key("wood_oak"));
        let states = library.variant_states.as_ref().unwrap();
        assert_eq!(
            states["stone_slab_type"]
                .iter()
                .position(|value| value == "brick"),
            Some(4)
        );
        assert_eq!(
            states["wall_block_type"]
                .iter()
                .position(|value| value == "andesite"),
            Some(4)
        );

        // A pack's single texture replaces the variant list.
        let library = vanilla(
            &[],
            &[(
                "RP/textures/terrain_texture.json",
                r#"{"texture_data":{"stone_slab_top":{"textures":"textures/blocks/custom"}}}"#,
            )],
        );
        assert!(!library
            .texture_variants
            .as_ref()
            .unwrap()
            .contains_key("stone_slab_top"));
        let empty = resolve(None, WorldBlockSources::default());
        assert!(empty.texture_variants.is_none() && empty.variant_states.is_none());
    }
}

#[cfg(test)]
mod layered_tests {
    use crate::{
        BedrockProjectFile, BedrockProjectSettings, Layers, PackRoots, ProjectIndexSession,
        VanillaLayer, WorldBlockSource,
    };
    use salp_protocol::{MinecraftEdition, VanillaVersion};

    fn file(path: &str, source: &str) -> BedrockProjectFile {
        BedrockProjectFile {
            path: path.into(),
            source: source.into(),
        }
    }

    fn vanilla() -> VanillaLayer {
        let session = ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![
                file(
                    "resource_pack/blocks.json",
                    r#"{"format_version":[1,1,0],"minecraft:stone":{"textures":"stone"},"minecraft:dirt":{"textures":"dirt"},"minecraft:black_concrete_slab":{"sound":"stone"}}"#,
                ),
                file(
                    "resource_pack/textures/terrain_texture.json",
                    r#"{"texture_data":{"stone":{"textures":"textures/blocks/stone"},"dirt":{"textures":"textures/blocks/dirt"},"black_concrete":{"textures":"textures/blocks/concrete_black"}}}"#,
                ),
                // Data-driven: textures live in the definition, not blocks.json.
                file(
                    "behavior_pack/blocks/black_concrete_slab.json",
                    r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"minecraft:black_concrete_slab"},"components":{"minecraft:material_instances":{"*":{"texture":"black_concrete"}}}}}"#,
                ),
                // blocks.json textures stone; its definition does not replace them.
                file(
                    "behavior_pack/blocks/stone.json",
                    r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"minecraft:stone"},"components":{"minecraft:material_instances":{"*":{"texture":"dirt"}}}}}"#,
                ),
            ],
            PackRoots {
                behavior_pack: Some("behavior_pack".into()),
                resource_pack: Some("resource_pack".into()),
                ..PackRoots::default()
            },
        );
        VanillaLayer::new(
            VanillaVersion {
                edition: MinecraftEdition::Stable,
                version: "1.21.0".into(),
                revision: "0123456789abcdef0123456789abcdef01234567".into(),
            },
            session,
        )
    }

    /// A project at configured pack roots, not `BP`/`RP`.
    fn project(files: Vec<BedrockProjectFile>) -> ProjectIndexSession {
        ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            files,
            PackRoots {
                behavior_pack: Some("packs/behavior".into()),
                resource_pack: Some("packs/resource".into()),
                ..PackRoots::default()
            },
        )
    }

    const BLOCKS: &str = "packs/resource/blocks.json";
    const TERRAIN: &str = "packs/resource/textures/terrain_texture.json";
    const DEFINITION: &str = "packs/behavior/blocks/lamp.json";
    const GEOMETRY: &str = "packs/resource/models/blocks/lamp.geo.json";

    #[test]
    fn project_blocks_and_atlas_keys_override_vanilla_at_configured_roots() {
        let vanilla = vanilla();
        let project = project(vec![
            file(BLOCKS, r#"{"minecraft:stone":{"textures":"dirt"}}"#),
            file(
                TERRAIN,
                r#"{"texture_data":{"dirt":{"textures":"textures/blocks/custom_dirt"},"lamp":{"textures":"textures/blocks/lamp"}}}"#,
            ),
            file(
                DEFINITION,
                r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"demo:lamp"},"components":{"minecraft:geometry":"geometry.lamp","minecraft:material_instances":{"*":{"texture":"lamp"}}}}}"#,
            ),
            file(
                GEOMETRY,
                r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.lamp"}}]}"#,
            ),
        ]);
        let layer = project.pack_layer();
        let (library, files) = Layers::new(Some(&layer), Some(&vanilla)).world_blocks();

        // Blocks override by identifier, atlas keys by key.
        let stone = library.block("minecraft:stone").unwrap();
        assert_eq!(stone.texture.as_deref(), Some("dirt"));
        assert_eq!(stone.source, WorldBlockSource::Pack);
        assert_eq!(
            library.texture_path("dirt"),
            Some("textures/blocks/custom_dirt")
        );
        // Vanilla keeps what the project leaves alone.
        assert_eq!(
            library.block("minecraft:dirt").unwrap().source,
            WorldBlockSource::Vanilla
        );
        assert_eq!(library.texture_path("stone"), Some("textures/blocks/stone"));
        // Data-driven vanilla blocks take their definition's textures only
        // where blocks.json has none.
        let slab = library.block("minecraft:black_concrete_slab").unwrap();
        assert_eq!(
            slab.face_textures.get("*").map(String::as_str),
            Some("black_concrete")
        );
        // Project definitions and geometry under the configured roots.
        assert!(library.block("demo:lamp").is_some());
        assert!(library
            .geometries
            .as_ref()
            .unwrap()
            .contains_key("geometry.lamp"));
        assert!(!library
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("unavailable")));

        // Each entry names only the project files it came from.
        assert_eq!(files.blocks["minecraft:stone"], vec![BLOCKS.to_owned()]);
        assert_eq!(files.blocks["demo:lamp"], vec![DEFINITION.to_owned()]);
        assert!(!files.blocks.contains_key("minecraft:dirt"));
        assert_eq!(files.terrain["lamp"], vec![TERRAIN.to_owned()]);
        assert!(!files.terrain.contains_key("stone"));
        assert_eq!(files.geometries["geometry.lamp"], vec![GEOMETRY.to_owned()]);
    }

    #[test]
    fn an_unsaved_buffer_overrides_the_saved_file() {
        let vanilla = vanilla();
        let mut project = project(vec![file(
            BLOCKS,
            r#"{"minecraft:stone":{"textures":"dirt"}}"#,
        )]);
        // The language session indexes open buffers in place of saved text.
        project.apply_file_change(
            BLOCKS,
            Some(
                r#"{"minecraft:stone":{"textures":"stone"},"demo:new":{"textures":"dirt"}}"#.into(),
            ),
        );
        let layer = project.pack_layer();
        let (library, files) = Layers::new(Some(&layer), Some(&vanilla)).world_blocks();
        assert_eq!(
            library.block("minecraft:stone").unwrap().texture.as_deref(),
            Some("stone")
        );
        assert_eq!(files.blocks["demo:new"], vec![BLOCKS.to_owned()]);

        // A buffer mid-edit is reported and skipped; the rest resolves.
        project.apply_file_change(BLOCKS, Some(r#"{"minecraft:stone":"#.into()));
        let layer = project.pack_layer();
        let (library, files) = Layers::new(Some(&layer), Some(&vanilla)).world_blocks();
        assert_eq!(
            library.block("minecraft:stone").unwrap().source,
            WorldBlockSource::Vanilla
        );
        assert!(files.blocks.is_empty());
        assert!(library
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.source == BLOCKS));
    }

    #[test]
    fn either_layer_answers_alone() {
        let vanilla = vanilla();
        let (library, files) = Layers::new(None, Some(&vanilla)).world_blocks();
        assert_eq!(
            library.block("minecraft:stone").unwrap().texture.as_deref(),
            Some("stone")
        );
        assert!(files.blocks.is_empty());

        let project = project(vec![file(BLOCKS, r#"{"demo:only":{"textures":"x"}}"#)]);
        let layer = project.pack_layer();
        let (library, _) = Layers::new(Some(&layer), None).world_blocks();
        assert!(library.block("minecraft:stone").is_none());
        assert!(library.block("demo:only").is_some());
        assert!(library
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("unavailable")));
    }
}

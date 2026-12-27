//! Which blocks a biome's colors tint through one texture, answered over
//! [`Layers`]: the texture's terrain atlas keys (project records hide
//! vanilla's of their key), then the block materials with a `tint_method`
//! that draw those keys (project definitions hide vanilla's of their
//! identifier). Every path in the answer is an answer path.

use salp_protocol::{BiomeTintAtlasKey, BiomeTintMethod, BiomeTintUsage, BiomeTints};
use serde_json::{Map, Value};

use crate::layers::{short_name, Source};
use crate::Layers;

const TERRAIN: &str = "terrainTexture";
const FACES: [&str; 7] = ["*", "up", "down", "north", "south", "east", "west"];
const TINT_METHODS: [&str; 6] = [
    "grass",
    "default_foliage",
    "birch_foliage",
    "evergreen_foliage",
    "dry_foliage",
    "water",
];

impl Layers<'_> {
    /// The terrain atlas keys naming the image at answer path `path` and
    /// the block materials that tint them by biome.
    ///
    /// An atlas texture names the image when its answer path has the same
    /// stem (`grass.tga` and `grass.png` alike), or when the image path ends
    /// in the texture's pack-relative stem (`textures/blocks/grass`), so an
    /// image in a resource pack folder other than the configured one still
    /// matches. Atlas keys and material textures compare by short name,
    /// ignoring case.
    pub fn biome_tints(&self, path: &str) -> BiomeTints {
        let atlas_keys = self.terrain_keys(path);
        if atlas_keys.is_empty() {
            return BiomeTints::default();
        }
        let methods: Vec<String> = TINT_METHODS.iter().map(|&method| method.into()).collect();
        let methods = self.values_named("block", "tintMethod", &methods);
        let mut usages = Vec::new();
        for block_path in self.find("block", "tintMethod", &methods, true) {
            let Some(source) = self.block_source(&block_path) else {
                continue;
            };
            let Ok(document) = salp_json::JsonDocument::parse_strict(source, None) else {
                continue;
            };
            let Some(root) = document.root().map(|root| root.to_value()) else {
                continue;
            };
            let Some(block) = root.get("minecraft:block") else {
                continue;
            };
            let Some(identifier) = block
                .pointer("/description/identifier")
                .and_then(Value::as_str)
            else {
                continue;
            };
            for material in tint_materials(block) {
                let wanted = short_name(&material.texture).to_ascii_lowercase();
                let Some(key) = atlas_keys
                    .iter()
                    .find(|key| key.key.to_ascii_lowercase() == wanted)
                else {
                    continue;
                };
                usages.push(BiomeTintUsage {
                    block_identifier: identifier.to_owned(),
                    block_path: block_path.clone(),
                    material_instance: material.instance,
                    atlas_key: key.key.clone(),
                    texture_path: key.texture.clone(),
                    tint_method: material.method,
                    source_pointer: material.pointer,
                });
            }
        }
        BiomeTints { atlas_keys, usages }
    }

    /// Terrain atlas keys with a texture naming `path`, project records
    /// first; vanilla's record of a key the project declares is hidden.
    pub(crate) fn terrain_keys(&self, path: &str) -> Vec<BiomeTintAtlasKey> {
        let target = stem(path);
        let mut keys = Vec::new();
        let project = self.atlas_records(TERRAIN, Source::Project);
        for source in [Source::Project, Source::Vanilla] {
            let Some(records) = self.atlas_records(TERRAIN, source) else {
                continue;
            };
            for (key, textures) in records {
                if source == Source::Vanilla && project.is_some_and(|own| own.contains_key(key)) {
                    continue;
                }
                let found = textures.iter().find_map(|texture| {
                    let resolved = self.asset(source, texture);
                    names_image(&resolved, texture, target).then_some(resolved)
                });
                if let Some(texture) = found {
                    keys.push(BiomeTintAtlasKey {
                        key: key.clone(),
                        texture,
                    });
                }
            }
        }
        keys
    }
}

/// Whether an atlas texture (`resolved` answer path of the layer's `value`)
/// names the image whose stem is `target`.
fn names_image(resolved: &str, value: &str, target: &str) -> bool {
    if stem(resolved) == target {
        return true;
    }
    let value = stem(value);
    let relative = value
        .match_indices("textures/")
        .find(|(at, _)| *at == 0 || value.as_bytes()[at - 1] == b'/')
        .map(|(at, _)| &value[at..]);
    relative.is_some_and(|relative| {
        target == relative
            || target
                .strip_suffix(relative)
                .is_some_and(|prefix| prefix.ends_with('/'))
    })
}

/// A path without its image extension.
fn stem(path: &str) -> &str {
    match path.rsplit_once('.') {
        Some((stem, extension))
            if salp_protocol::is_image_extension(extension) && !stem.ends_with('/') =>
        {
            stem
        }
        _ => path,
    }
}

struct TintMaterial {
    texture: String,
    method: BiomeTintMethod,
    instance: String,
    pointer: String,
}

/// Materials with a texture and a biome tint method in a `minecraft:block`
/// object: its components and each permutation's, in their material
/// instances and the item and embedded visuals'. A face naming another
/// instance (`"*": "leaves"`) reports that instance's material once, under
/// its name.
fn tint_materials(block: &Value) -> Vec<TintMaterial> {
    let mut variants = Vec::new();
    if let Some(components) = block.get("components").and_then(Value::as_object) {
        variants.push(("/minecraft:block/components".to_owned(), components));
    }
    if let Some(permutations) = block.get("permutations").and_then(Value::as_array) {
        for (index, permutation) in permutations.iter().enumerate() {
            if let Some(components) = permutation.get("components").and_then(Value::as_object) {
                variants.push((
                    format!("/minecraft:block/permutations/{index}/components"),
                    components,
                ));
            }
        }
    }
    let mut materials = Vec::new();
    for (pointer, components) in variants {
        let containers = [
            (
                "minecraft:material_instances",
                components.get("minecraft:material_instances"),
            ),
            (
                "minecraft:item_visual/material_instances",
                components
                    .get("minecraft:item_visual")
                    .and_then(|visual| visual.get("material_instances")),
            ),
            (
                "minecraft:embedded_visual/material_instances",
                components
                    .get("minecraft:embedded_visual")
                    .and_then(|visual| visual.get("material_instances")),
            ),
        ];
        for (container_pointer, container) in containers {
            if let Some(container) = container.and_then(Value::as_object) {
                let at = format!("{pointer}/{container_pointer}");
                container_materials(container, &at, &mut materials);
            }
        }
    }
    materials
}

fn container_materials(container: &Map<String, Value>, at: &str, output: &mut Vec<TintMaterial>) {
    let is_face = |name: &str| FACES.contains(&name);
    let referenced: Vec<&str> = container
        .iter()
        .filter(|(name, _)| is_face(name))
        .filter_map(|(_, value)| value.as_str())
        .collect();
    for (name, raw) in container {
        if !is_face(name) && referenced.contains(&name.as_str()) {
            continue;
        }
        let (material, instance) = match raw {
            Value::String(reference) => (container.get(reference), reference),
            _ => (Some(raw), name),
        };
        let Some(material) = material.and_then(Value::as_object) else {
            continue;
        };
        let texture = material
            .get("texture")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|texture| !texture.is_empty());
        let method = material
            .get("tint_method")
            .and_then(Value::as_str)
            .and_then(BiomeTintMethod::parse);
        if let (Some(texture), Some(method)) = (texture, method) {
            output.push(TintMaterial {
                texture: texture.to_owned(),
                method,
                instance: instance.clone(),
                pointer: format!("{at}/{}", name.replace('~', "~0").replace('/', "~1")),
            });
        }
    }
}

#[cfg(test)]
#[path = "biome_tints_tests.rs"]
mod tests;

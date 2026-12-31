//! What a pack's materials are once inheritance, merging and list operations
//! are applied, over vanilla's: the one resolver behind the material lints,
//! the editor's hover and the model preview.
//!
//! A `.material` file maps `name:parent` keys to definitions. Files defining
//! the same name merge: plain fields of the later file win, and of the list
//! fields (`defines`, `states`) every replacement applies first, then every
//! addition (`+`), then every removal (`-`), whatever the file order. The
//! merged definition then applies over its parent's the same way.
//!
//! Vanilla's definitions are `bedrock/vanillaMaterials.json`: names, parents,
//! defines, states and blend factors of 1.16.201, the last release whose
//! material files could be read. Newer names are known to the schema only.

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, OnceLock};

use salp_protocol::ResolvedMaterial;
use serde_json::Value;

use crate::BedrockProjectIndex;

/// The parts of a `name:parent` key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MaterialKey<'a> {
    pub name: &'a str,
    pub parent: Option<&'a str>,
}

impl<'a> MaterialKey<'a> {
    /// `None` for a key the format has no reading for: an empty name or
    /// parent, or more than one `:`.
    pub fn parse(key: &'a str) -> Option<Self> {
        let mut parts = key.split(':').map(str::trim);
        let name = parts.next().filter(|name| !name.is_empty())?;
        let parent = match parts.next() {
            Some("") => return None,
            parent => parent,
        };
        parts.next().is_none().then_some(Self { name, parent })
    }
}

/// The JSON pointer prefix and object holding a file's materials: its
/// `materials` member, or the root itself, as vanilla's `sky.material` has it.
pub fn material_entries(root: &Value) -> Option<(&'static str, &serde_json::Map<String, Value>)> {
    let root = root.as_object()?;
    match root.get("materials") {
        Some(materials) => Some(("/materials", materials.as_object()?)),
        None => Some(("", root)),
    }
}

/// A list field's operations, merged over every file defining the material.
#[derive(Debug, Clone, Default)]
struct ListEdits {
    replace: Option<Vec<String>>,
    add: Vec<String>,
    remove: Vec<String>,
}

impl ListEdits {
    fn read(&mut self, definition: &Value, field: &str) {
        let list = |key: &str| {
            definition.get(key).and_then(Value::as_array).map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
        };
        if let Some(items) = list(field) {
            self.replace = Some(items);
        }
        self.add
            .extend(list(&format!("+{field}")).unwrap_or_default());
        self.remove
            .extend(list(&format!("-{field}")).unwrap_or_default());
    }

    fn apply(&self, values: &mut Vec<String>) {
        if let Some(replace) = &self.replace {
            values.clear();
            values.extend_from_slice(replace);
        }
        for item in &self.add {
            if !values.contains(item) {
                values.push(item.clone());
            }
        }
        values.retain(|value| !self.remove.contains(value));
    }
}

/// What one definition, or one of its variants, changes.
#[derive(Debug, Clone, Default)]
struct Changes {
    defines: ListEdits,
    states: ListEdits,
    blend_src: Option<String>,
    blend_dst: Option<String>,
    alpha_src: Option<String>,
    alpha_dst: Option<String>,
}

impl Changes {
    fn read(&mut self, definition: &Value) {
        self.defines.read(definition, "defines");
        self.states.read(definition, "states");
        for (slot, key) in [
            (&mut self.blend_src, "blendSrc"),
            (&mut self.blend_dst, "blendDst"),
            (&mut self.alpha_src, "alphaSrc"),
            (&mut self.alpha_dst, "alphaDst"),
        ] {
            if let Some(factor) = definition.get(key).and_then(Value::as_str) {
                *slot = Some(factor.to_owned());
            }
        }
    }

    fn apply(&self, material: &mut ResolvedMaterial) {
        self.defines.apply(&mut material.defines);
        self.states.apply(&mut material.states);
        for (from, to) in [
            (&self.blend_src, &mut material.blend_src),
            (&self.blend_dst, &mut material.blend_dst),
            (&self.alpha_src, &mut material.alpha_src),
            (&self.alpha_dst, &mut material.alpha_dst),
        ] {
            if let Some(factor) = from {
                to.clone_from(factor);
            }
        }
    }
}

/// A material merged from every file defining it.
#[derive(Debug, Clone, Default)]
struct Definition {
    name: String,
    parent: Option<String>,
    changes: Changes,
    variants: BTreeMap<String, Changes>,
    project: bool,
}

/// Materials by lowercase name. Whether the game tells `Glow` from `glow` is
/// not known, so names differing only in case count as one.
#[derive(Debug, Clone, Default)]
pub struct MaterialLibrary {
    definitions: BTreeMap<String, Definition>,
}

impl MaterialLibrary {
    /// Vanilla's materials alone.
    pub fn vanilla() -> Self {
        static VANILLA: OnceLock<Arc<MaterialLibrary>> = OnceLock::new();
        let cached = VANILLA.get().cloned().or_else(|| {
            let text = salp_bedrock_data::bedrock_data()
                .ok()?
                .text("bedrock/vanillaMaterials.json")
                .ok()?;
            let mut library = Self::default();
            library.read(&serde_json::from_str(&text).ok()?, false);
            Some(VANILLA.get_or_init(|| Arc::new(library)).clone())
        });
        cached.map(|library| (*library).clone()).unwrap_or_default()
    }

    /// Vanilla's materials with the project's over them, `active` standing in
    /// for the indexed content of its path.
    pub fn for_project(index: &BedrockProjectIndex, active: Option<(&str, &Value)>) -> Self {
        let mut library = Self::vanilla();
        let mut read_active = false;
        for path in index.paths() {
            if index.file_type(path) != Some("material") {
                continue;
            }
            if let Some((_, root)) = active.filter(|(active, _)| *active == path) {
                library.read(root, true);
                read_active = true;
                continue;
            }
            for text in index
                .lightning_cache_data_for("material", Some(path), Some("definitions"))
                .remove("definitions")
                .unwrap_or_default()
            {
                if let Ok(root) = serde_json::from_str(&text) {
                    library.read(&root, true);
                }
            }
        }
        if let Some((_, root)) = active.filter(|_| !read_active) {
            library.read(root, true);
        }
        library
    }

    /// Merge a file's materials over the ones already read.
    pub fn read(&mut self, root: &Value, project: bool) {
        let Some((_, entries)) = material_entries(root) else {
            return;
        };
        for (key, value) in entries {
            if key == "version" || !value.is_object() {
                continue;
            }
            let Some(MaterialKey { name, parent }) = MaterialKey::parse(key) else {
                continue;
            };
            let definition = self
                .definitions
                .entry(name.to_ascii_lowercase())
                .or_default();
            name.clone_into(&mut definition.name);
            if let Some(parent) = parent {
                definition.parent = Some(parent.to_owned());
            }
            definition.project |= project;
            definition.changes.read(value);
            for field in ["variants", "+variants"] {
                let variants = value.get(field).and_then(Value::as_array);
                for (name, variant) in variants
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_object)
                    .flatten()
                {
                    definition
                        .variants
                        .entry(name.to_ascii_lowercase())
                        .or_default()
                        .read(variant);
                }
            }
        }
    }

    /// The material `name` names, and the variant for `material.variant`.
    fn find(&self, name: &str) -> Option<(&Definition, Option<String>)> {
        let name = name.trim().to_ascii_lowercase();
        if let Some(definition) = self.definitions.get(&name) {
            return Some((definition, None));
        }
        name.match_indices('.').rev().find_map(|(dot, _)| {
            let definition = self.definitions.get(&name[..dot])?;
            Some((definition, Some(name[dot + 1..].to_owned())))
        })
    }

    /// Whether a material (or the material of a `material.variant`) is defined.
    pub fn contains(&self, name: &str) -> bool {
        self.find(name).is_some()
    }

    /// The materials from `name` back to itself through parents, when it
    /// inherits from itself: `["a", "b", "a"]`.
    pub fn cycle(&self, name: &str) -> Option<Vec<String>> {
        let (start, _) = self.find(name)?;
        let mut trail = vec![start.name.clone()];
        let mut seen = HashSet::from([start.name.as_str()]);
        let mut current = start;
        loop {
            let (parent, _) = self.find(current.parent.as_deref()?)?;
            trail.push(parent.name.clone());
            if std::ptr::eq(parent, start) {
                return Some(trail);
            }
            if !seen.insert(&parent.name) {
                return None;
            }
            current = parent;
        }
    }

    /// `name` with everything it inherits; `None` when nothing defines it.
    pub fn resolve(&self, name: &str) -> Option<ResolvedMaterial> {
        let (definition, variant) = self.find(name)?;
        let mut material = ResolvedMaterial {
            name: match &variant {
                Some(variant) => format!("{}.{variant}", definition.name),
                None => definition.name.clone(),
            },
            inherits: Vec::new(),
            unknown_parent: None,
            project: false,
            defines: Vec::new(),
            states: Vec::new(),
            blend_src: "SourceAlpha".into(),
            blend_dst: "OneMinusSrcAlpha".into(),
            alpha_src: "One".into(),
            alpha_dst: "OneMinusSrcAlpha".into(),
        };
        self.apply(
            definition,
            variant.as_deref(),
            &mut HashSet::new(),
            &mut material,
        );
        Some(material)
    }

    fn apply<'a>(
        &'a self,
        definition: &'a Definition,
        variant: Option<&str>,
        seen: &mut HashSet<&'a str>,
        material: &mut ResolvedMaterial,
    ) {
        // A chain that loops ends where it started.
        seen.insert(&definition.name);
        material.project |= definition.project;
        if let Some(parent) = definition.parent.as_deref() {
            match self.find(parent) {
                Some((next, _)) if seen.contains(next.name.as_str()) => {}
                Some((next, inherited)) => {
                    material.inherits.push(parent.to_owned());
                    self.apply(next, inherited.as_deref(), seen, material);
                }
                None => material.unknown_parent = Some(parent.to_owned()),
            }
        }
        definition.changes.apply(material);
        if let Some(variant) = variant {
            for owner in self.lineage(definition).iter().rev() {
                if let Some(changes) = owner.variants.get(variant) {
                    changes.apply(material);
                }
            }
        }
    }

    /// `definition` and its ancestors, nearest first.
    fn lineage<'a>(&'a self, definition: &'a Definition) -> Vec<&'a Definition> {
        let mut lineage = vec![definition];
        while let Some((parent, _)) = lineage
            .last()
            .and_then(|last| last.parent.as_deref())
            .and_then(|parent| self.find(parent))
        {
            if lineage.iter().any(|seen| std::ptr::eq(*seen, parent)) {
                break;
            }
            lineage.push(parent);
        }
        lineage
    }

    /// Every defined material, resolved and sorted by name.
    pub fn resolve_all(&self) -> Vec<ResolvedMaterial> {
        self.definitions
            .values()
            .filter_map(|definition| self.resolve(&definition.name))
            .collect()
    }

    /// Whether a project file defines `name` itself.
    pub fn defined_by_project(&self, name: &str) -> bool {
        self.find(name)
            .is_some_and(|(definition, _)| definition.project)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn library(files: &[Value]) -> MaterialLibrary {
        let mut library = MaterialLibrary::vanilla();
        for file in files {
            library.read(file, true);
        }
        library
    }

    #[test]
    fn keys_split_into_name_and_parent() {
        let key = |name, parent| Some(MaterialKey { name, parent });
        assert_eq!(
            MaterialKey::parse("glow:entity"),
            key("glow", Some("entity"))
        );
        assert_eq!(MaterialKey::parse("glow"), key("glow", None));
        for bad in ["", ":entity", "glow:", "demo:glow:entity"] {
            assert_eq!(MaterialKey::parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn vanilla_materials_resolve_through_their_parents() {
        let sheep = MaterialLibrary::vanilla().resolve("sheep").unwrap();
        assert_eq!(
            sheep.inherits,
            [
                "entity_change_color",
                "entity_nocull",
                "entity",
                "entity_static"
            ]
        );
        assert!(sheep.defines.contains(&"USE_COLOR_MASK".to_owned()));
        assert_eq!(sheep.states, ["DisableCulling"]);
        assert!(!sheep.project);
        let beam = MaterialLibrary::vanilla()
            .resolve("entity_beam_additive")
            .unwrap();
        assert_eq!(beam.blend_dst, "One");
        assert!(!beam.defines.contains(&"USE_OVERLAY".to_owned()));
        // Every vanilla parent is vanilla's too.
        for material in MaterialLibrary::vanilla().resolve_all() {
            assert_eq!(material.unknown_parent, None, "{}", material.name);
        }
    }

    #[test]
    fn list_fields_replace_add_and_remove() {
        let library = library(&[json!({"materials": {
            "version": "1.0.0",
            "base": {"defines": ["A", "B"], "states": ["Blending"], "blendDst": "One"},
            "plain:base": {"defines": ["C"]},
            "edited:base": {"+defines": ["C", "A"], "-defines": ["B"], "-states": ["Blending"]},
        }})]);
        assert_eq!(library.resolve("plain").unwrap().defines, ["C"]);
        let plain = library.resolve("plain").unwrap();
        assert_eq!(
            (plain.states, plain.blend_dst),
            (vec!["Blending".into()], "One".into())
        );
        let edited = library.resolve("edited").unwrap();
        assert_eq!(edited.defines, ["A", "C"]);
        assert!(edited.states.is_empty());
    }

    #[test]
    fn files_defining_one_material_merge_and_a_removal_always_wins() {
        let first = json!({"materials": {"glow:entity": {"+states": ["Blending"], "-defines": ["X"], "blendDst": "One"}}});
        // Without the wrapper, as vanilla's sky.material is written.
        let second = json!({"glow": {"+states": ["DisableCulling"], "+defines": ["X", "Y"]}});
        for files in [[first.clone(), second.clone()], [second, first]] {
            let glow = library(&files).resolve("Glow").unwrap();
            assert_eq!(glow.inherits, ["entity", "entity_static"]);
            assert!(glow.project);
            let mut states = glow.states;
            states.sort();
            assert_eq!(states, ["Blending", "DisableCulling"]);
            assert_eq!(glow.blend_dst, "One");
            assert!(!glow.defines.contains(&"X".to_owned()));
            assert!(glow.defines.contains(&"Y".to_owned()));
        }
    }

    #[test]
    fn redefining_a_vanilla_material_changes_what_inherits_from_it() {
        let library = library(&[json!({"materials": {"entity": {"+defines": ["GLINT"]}}})]);
        let sheep = library.resolve("sheep").unwrap();
        assert!(sheep.project && sheep.defines.contains(&"GLINT".to_owned()));
        assert!(library.defined_by_project("entity") && !library.defined_by_project("sheep"));
    }

    #[test]
    fn variants_apply_over_their_material_and_are_inherited() {
        let library = library(&[json!({"materials": {
            "a": {"defines": ["A"], "variants": [{"lit": {"+defines": ["LIT"]}}]},
            "b:a": {"+defines": ["B"]},
            "c:b.lit": {},
        }})]);
        assert_eq!(library.resolve("b.lit").unwrap().defines, ["A", "B", "LIT"]);
        assert_eq!(library.resolve("c").unwrap().defines, ["A", "B", "LIT"]);
        assert_eq!(library.resolve("b").unwrap().defines, ["A", "B"]);
    }

    #[test]
    fn loops_and_unknown_parents_still_resolve() {
        let library = library(&[json!({"materials": {
            "a:b": {"+defines": ["A"]}, "b:a": {"+defines": ["B"]}, "into:a": {},
            "lost:nowhere": {"+defines": ["L"]},
        }})]);
        assert_eq!(library.cycle("a").unwrap(), ["a", "b", "a"]);
        assert_eq!(library.cycle("into"), None);
        assert_eq!(library.resolve("a").unwrap().defines, ["B", "A"]);
        let lost = library.resolve("lost").unwrap();
        assert_eq!(lost.unknown_parent.as_deref(), Some("nowhere"));
        assert_eq!(lost.defines, ["L"]);
        assert!(library.resolve("nowhere").is_none());
    }
}

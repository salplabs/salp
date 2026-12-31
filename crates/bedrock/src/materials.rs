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
//! Salp has no definitions of vanilla's materials, only how they look:
//! `bedrock/vanillaMaterialLooks.json`. So a definition isn't resolved to its
//! defines and states, but to the looks these switch on and off. Materials
//! newer than 1.16.201 are known to the schema only.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::{Arc, OnceLock};

pub use salp_protocol::MaterialLook;
use salp_protocol::ResolvedMaterial;
use serde::Deserialize;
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

/// A define or state, and the look it stands for.
type Meaning = (&'static str, MaterialLook);

/// The defines that change how a material looks.
const DEFINES: &[Meaning] = &[
    ("ALPHA_TEST", MaterialLook::Cutout),
    ("USE_EMISSIVE", MaterialLook::Glows),
    ("USE_ONLY_EMISSIVE", MaterialLook::Glows),
    ("USE_OVERLAY", MaterialLook::Overlay),
    ("USE_COLOR_MASK", MaterialLook::ColorMask),
    ("MULTI_COLOR_TINT", MaterialLook::ColorMask),
    ("USE_MULTITEXTURE", MaterialLook::Layered),
    ("MASKED_MULTITEXTURE", MaterialLook::Layered),
    ("COLOR_SECOND_TEXTURE", MaterialLook::Layered),
    ("MULTIPLICATIVE_TINT", MaterialLook::Layered),
    ("USE_UV_ANIM", MaterialLook::Scrolls),
    ("GLINT", MaterialLook::Glint),
];

/// The states that do.
const STATES: &[Meaning] = &[
    ("Blending", MaterialLook::Blended),
    ("DisableCulling", MaterialLook::DoubleSided),
    ("DisableDepthTest", MaterialLook::IgnoresDepth),
];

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

    /// Switch the items of this field that change the look, `meanings`.
    fn apply(&self, meanings: &'static [Meaning], switched: &mut Switched) {
        let named = |items: &[String]| {
            let named = meanings
                .iter()
                .filter(|(item, _)| items.iter().any(|named| named == item));
            named.copied().collect::<Vec<_>>()
        };
        if let Some(replace) = &self.replace {
            switched.remove(meanings);
            switched.items.extend(named(replace));
        }
        switched.items.extend(named(&self.add));
        switched.remove(&named(&self.remove));
    }
}

/// What is on while a material is resolved. Of vanilla's materials only the
/// looks are known, of the project's also the items behind them: a look stays
/// as long as any item stands for it.
#[derive(Default)]
struct Switched {
    looks: BTreeSet<MaterialLook>,
    items: BTreeSet<Meaning>,
}

impl Switched {
    fn remove(&mut self, meanings: &[Meaning]) {
        for meaning in meanings {
            self.items.remove(meaning);
            self.looks.remove(&meaning.1);
        }
    }
}

/// What one definition, or one of its variants, changes.
#[derive(Debug, Clone, Default)]
struct Changes {
    defines: ListEdits,
    states: ListEdits,
    blend_dst: Option<String>,
}

impl Changes {
    fn read(&mut self, definition: &Value) {
        self.defines.read(definition, "defines");
        self.states.read(definition, "states");
        if let Some(factor) = definition.get("blendDst").and_then(Value::as_str) {
            self.blend_dst = Some(factor.to_owned());
        }
    }

    fn apply(&self, switched: &mut Switched) {
        self.defines.apply(DEFINES, switched);
        self.states.apply(STATES, switched);
        match self.blend_dst.as_deref() {
            Some("One") => switched.looks.insert(MaterialLook::Additive),
            Some(_) => switched.looks.remove(&MaterialLook::Additive),
            None => false,
        };
    }
}

/// A line of `vanillaMaterialLooks.json`: materials that look the same.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VanillaLooks {
    looks: BTreeSet<MaterialLook>,
    names: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VanillaMaterials {
    materials: Vec<VanillaLooks>,
}

/// A material merged from every file defining it.
#[derive(Debug, Clone, Default)]
struct Definition {
    name: String,
    parent: Option<String>,
    changes: Changes,
    variants: BTreeMap<String, Changes>,
    project: bool,
    /// How vanilla's material of this name looks, with all it inherits.
    vanilla: Option<BTreeSet<MaterialLook>>,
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
            let data = salp_bedrock_data::bedrock_data().ok()?;
            let library = Self::read_vanilla(&data).ok()?;
            Some(VANILLA.get_or_init(|| Arc::new(library)).clone())
        });
        cached.map(|library| (*library).clone()).unwrap_or_default()
    }

    /// Vanilla's materials in `data`, or what is wrong with the file.
    pub(crate) fn read_vanilla(data: &salp_bedrock_data::BedrockData) -> Result<Self, String> {
        const PATH: &str = "bedrock/vanillaMaterialLooks.json";
        let text = data.text(PATH).map_err(|error| error.to_string())?;
        let file: VanillaMaterials =
            serde_json::from_str(&text).map_err(|error| format!("{PATH}: {error}"))?;
        let mut library = Self::default();
        for (index, VanillaLooks { looks, names }) in file.materials.into_iter().enumerate() {
            for name in names {
                let key = name.to_ascii_lowercase();
                let definition = Definition {
                    name,
                    vanilla: Some(looks.clone()),
                    ..Default::default()
                };
                if let Some(twice) = library.definitions.insert(key, definition) {
                    let name = twice.name;
                    return Err(format!("{PATH}#/materials/{index}: {name} is listed twice"));
                }
            }
        }
        Ok(library)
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
                library.read(root);
                read_active = true;
                continue;
            }
            for text in index
                .lightning_cache_data_for("material", Some(path), Some("definitions"))
                .remove("definitions")
                .unwrap_or_default()
            {
                if let Ok(root) = serde_json::from_str(&text) {
                    library.read(&root);
                }
            }
        }
        if let Some((_, root)) = active.filter(|_| !read_active) {
            library.read(root);
        }
        library
    }

    /// Merge a project file's materials over the ones already read.
    pub fn read(&mut self, root: &Value) {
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
            definition.project = true;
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
            looks: BTreeSet::new(),
        };
        let mut switched = Switched::default();
        self.apply(
            definition,
            variant.as_deref(),
            &mut HashSet::new(),
            &mut material,
            &mut switched,
        );
        material.looks = switched.looks;
        let meant = switched.items.into_iter().map(|(_, look)| look);
        material.looks.extend(meant);
        Some(material)
    }

    fn apply<'a>(
        &'a self,
        definition: &'a Definition,
        variant: Option<&str>,
        seen: &mut HashSet<&'a str>,
        material: &mut ResolvedMaterial,
        switched: &mut Switched,
    ) {
        // A chain that loops ends where it started.
        seen.insert(&definition.name);
        material.project |= definition.project;
        if let Some(parent) = definition.parent.as_deref() {
            match self.find(parent) {
                Some((next, _)) if seen.contains(next.name.as_str()) => {}
                Some((next, inherited)) => {
                    material.inherits.push(parent.to_owned());
                    self.apply(next, inherited.as_deref(), seen, material, switched);
                }
                None => material.unknown_parent = Some(parent.to_owned()),
            }
        }
        // Which parent vanilla's material has is not known, so naming one can
        // only add looks: with the usual parent, the own ones have to stay.
        switched.looks.extend(definition.vanilla.iter().flatten());
        definition.changes.apply(switched);
        if let Some(variant) = variant {
            for owner in self.lineage(definition).iter().rev() {
                if let Some(changes) = owner.variants.get(variant) {
                    changes.apply(switched);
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
    use MaterialLook::*;

    fn library(files: &[Value]) -> MaterialLibrary {
        let mut library = MaterialLibrary::vanilla();
        for file in files {
            library.read(file);
        }
        library
    }

    fn looks(library: &MaterialLibrary, name: &str) -> Vec<MaterialLook> {
        library.resolve(name).unwrap().looks.into_iter().collect()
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
    fn vanilla_materials_have_looks_but_no_parents() {
        let vanilla = MaterialLibrary::vanilla();
        let sheep = vanilla.resolve("sheep").unwrap();
        assert!(sheep.inherits.is_empty() && !sheep.project);
        assert_eq!(looks(&vanilla, "sheep"), [DoubleSided, Overlay, ColorMask]);
        assert_eq!(looks(&vanilla, "entity.skinning"), [Overlay]);
        assert_eq!(looks(&vanilla, "terrain_opaque"), []);
        let beam = looks(&vanilla, "entity_beam_additive");
        assert_eq!(beam, [Blended, Additive]);
    }

    #[test]
    fn a_material_changes_the_looks_of_its_vanilla_parent() {
        let library = library(&[json!({"materials": {
            "ghost:entity_alphablend": {"blendDst": "One", "+states": ["DisableCulling"]},
            "solid:ghost": {"-states": ["Blending"]},
            "again:solid": {"+states": ["Blending"], "blendDst": "OneMinusSrcAlpha"},
            "bare:sheep": {"defines": ["ALPHA_TEST", "FOG"]},
            "plain:sheep": {"states": []},
            // On vanilla's own name, over what vanilla has or another parent.
            "pig": {"+defines": ["GLINT"]},
            "cow:entity_alphatest": {},
        }})]);
        assert_eq!(
            looks(&library, "ghost"),
            [Blended, Additive, DoubleSided, Overlay]
        );
        // Without blending, how it blends does nothing.
        assert_eq!(looks(&library, "solid"), [Additive, DoubleSided, Overlay]);
        assert_eq!(looks(&library, "again"), [Blended, DoubleSided, Overlay]);
        assert_eq!(looks(&library, "bare"), [Cutout, DoubleSided]);
        assert_eq!(looks(&library, "plain"), [Overlay, ColorMask]);
        assert_eq!(looks(&library, "pig"), [Overlay, Glint]);
        assert_eq!(looks(&library, "cow"), [Cutout, DoubleSided, Overlay]);
        assert!(library.defined_by_project("pig") && !library.defined_by_project("sheep"));
    }

    #[test]
    fn a_vanilla_material_keeps_its_looks_under_a_named_parent() {
        let library = library(&[json!({"materials": {
            "entity_alphatest:entity_nocull": {"+defines": ["FANCY"]},
            "entity_beam_additive:entity_alphablend": {"-states": ["Blending"]},
            // Not what vanilla builds on: its looks come on top.
            "terrain_opaque:entity_alphatest": {},
        }})]);
        let vanilla = MaterialLibrary::vanilla();
        let alphatest = looks(&vanilla, "entity_alphatest");
        assert!(alphatest.contains(&Cutout));
        assert!(!looks(&vanilla, "entity_nocull").contains(&Cutout));
        assert_eq!(looks(&library, "entity_alphatest"), alphatest);
        let beam = looks(&library, "entity_beam_additive");
        assert!(beam.contains(&Additive) && !beam.contains(&Blended));
        assert_eq!(looks(&library, "terrain_opaque"), alphatest);
    }

    #[test]
    fn a_look_stays_while_a_define_stands_for_it() {
        let library = library(&[json!({"materials": {
            "lit:entity": {"+defines": ["USE_EMISSIVE"], "-defines": ["USE_ONLY_EMISSIVE"]},
            "child:lit": {"-defines": ["USE_ONLY_EMISSIVE"]},
            "dark:lit": {"-defines": ["USE_EMISSIVE"]},
            "both:lit": {"+defines": ["USE_ONLY_EMISSIVE"], "-defines": ["USE_EMISSIVE"]},
        }})]);
        assert_eq!(looks(&library, "lit"), [Glows, Overlay]);
        assert_eq!(looks(&library, "child"), [Glows, Overlay]);
        assert_eq!(looks(&library, "dark"), [Overlay]);
        assert_eq!(looks(&library, "both"), [Glows, Overlay]);
    }

    #[test]
    fn list_fields_replace_add_and_remove() {
        let library = library(&[json!({"materials": {
            "version": "1.0.0",
            "base": {"defines": ["GLINT", "ALPHA_TEST"], "states": ["Blending"], "blendDst": "One"},
            "plain:base": {"defines": ["USE_EMISSIVE"]},
            "edited:base": {"+defines": ["USE_EMISSIVE", "GLINT"], "-defines": ["ALPHA_TEST"], "-states": ["Blending"]},
        }})]);
        assert_eq!(looks(&library, "plain"), [Blended, Additive, Glows]);
        assert_eq!(looks(&library, "edited"), [Additive, Glows, Glint]);
    }

    #[test]
    fn files_defining_one_material_merge_and_a_removal_always_wins() {
        let first = json!({"materials": {"glow:entity": {"+states": ["Blending"], "-defines": ["GLINT"], "blendDst": "One"}}});
        // Without the wrapper, as vanilla's sky.material is written.
        let second =
            json!({"glow": {"+states": ["DisableCulling"], "+defines": ["GLINT", "ALPHA_TEST"]}});
        for files in [[first.clone(), second.clone()], [second, first]] {
            let library = library(&files);
            let glow = library.resolve("Glow").unwrap();
            assert_eq!(glow.inherits, ["entity"]);
            assert!(glow.project);
            assert_eq!(
                looks(&library, "glow"),
                [Cutout, Blended, Additive, DoubleSided, Overlay]
            );
        }
    }

    #[test]
    fn variants_apply_over_their_material_and_are_inherited() {
        let library = library(&[json!({"materials": {
            "a": {"defines": ["GLINT"], "variants": [{"lit": {"+defines": ["USE_EMISSIVE"]}}]},
            "b:a": {"+defines": ["USE_OVERLAY"]},
            "c:b.lit": {},
        }})]);
        assert_eq!(looks(&library, "b.lit"), [Glows, Overlay, Glint]);
        assert_eq!(looks(&library, "c"), [Glows, Overlay, Glint]);
        assert_eq!(looks(&library, "b"), [Overlay, Glint]);
    }

    #[test]
    fn loops_and_unknown_parents_still_resolve() {
        let library = library(&[json!({"materials": {
            "a:b": {"+defines": ["GLINT"]}, "b:a": {"+defines": ["USE_OVERLAY"]}, "into:a": {},
            "lost:nowhere": {"+defines": ["GLINT"]},
        }})]);
        assert_eq!(library.cycle("a").unwrap(), ["a", "b", "a"]);
        assert_eq!(library.cycle("into"), None);
        assert_eq!(looks(&library, "a"), [Overlay, Glint]);
        let lost = library.resolve("lost").unwrap();
        assert_eq!(lost.unknown_parent.as_deref(), Some("nowhere"));
        assert_eq!(looks(&library, "lost"), [Glint]);
        assert!(library.resolve("nowhere").is_none());
    }
}

//! Subject-aware Molang values and declarations, shared by editor requests.
use std::collections::BTreeSet;
use std::ops::Range;
use std::sync::Arc;

use lsp_types::{Hover, HoverContents, Location, MarkupContent, MarkupKind};
use salp_json::{JsonDocument, JsonNode};
use salp_molang::{EmbeddedMolang, MolangArgumentCompletion, ParsedEmbeddedMolang};

use crate::analysis::Analysis;
use crate::documents::{byte_range_with_index, Document};
use crate::features::Symbol;
use crate::LineIndex;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct DeclarationId {
    path: String,
    pointer: String,
}

#[derive(Debug, Clone)]
pub(crate) struct ArgumentSymbol {
    pub role: String,
    pub name: String,
    pub declarations: Vec<DeclarationId>,
}

#[derive(Debug)]
pub(crate) struct ArgumentDeclaration {
    id: DeclarationId,
    detail: String,
}

pub(crate) struct ArgumentValues {
    pub values: Vec<String>,
    pub quote: bool,
}

/// Request-local views borrow the retained arena; only navigation builds IDs.
struct DeclarationView<'a> {
    path: &'a str,
    name: &'a str,
    node: JsonNode<'a>,
    pointer: DeclarationPointer<'a>,
}

#[derive(Clone, Copy)]
enum DeclarationPointer<'a> {
    Member(&'a str),
    Bone {
        geometry: &'a str,
        bone: usize,
    },
    Locator {
        geometry: &'a str,
        bone: usize,
    },
    Setting {
        setting: usize,
        option: Option<usize>,
    },
}

impl DeclarationView<'_> {
    fn owned(&self, role: &str, include_detail: bool) -> ArgumentDeclaration {
        let pointer = match self.pointer {
            DeclarationPointer::Member(parent) => format!("{parent}/{}", segment(self.name)),
            DeclarationPointer::Bone { geometry, bone } => format!("{geometry}/bones/{bone}/name"),
            DeclarationPointer::Locator { geometry, bone } => {
                format!("{geometry}/bones/{bone}/locators/{}", segment(self.name))
            }
            DeclarationPointer::Setting {
                setting,
                option: None,
            } => format!("/settings/{setting}/name"),
            DeclarationPointer::Setting {
                setting,
                option: Some(option),
            } => format!("/settings/{setting}/options/{option}/name"),
        };
        let detail = if !include_detail {
            ""
        } else {
            match role {
                "componentGroup" => "Component group",
                "bone" => "Geometry bone",
                "locator" => "Geometry locator",
                _ => self.node.source_text(),
            }
        };
        ArgumentDeclaration {
            id: DeclarationId {
                path: self.path.into(),
                pointer,
            },
            detail: detail.into(),
        }
    }
}

/// The asset whose consumers own a Molang string or a JSON reference: the
/// member `name` of the top-level `container` holding it. A geometry's own
/// references need no consumer.
#[derive(Clone, Copy)]
enum Asset<'a> {
    Embedded(&'a EmbeddedMolang),
    Member { container: &'a str, name: &'a str },
    Geometry(&'a str),
}

struct Resolver<'a> {
    analysis: &'a Analysis,
    document: &'a Document,
    path: String,
}

fn segment(value: &str) -> String {
    value.replace('~', "~0").replace('/', "~1")
}

fn content_range(node: JsonNode<'_>) -> Range<usize> {
    let span = node.span();
    span.start as usize + 1..(span.end as usize).saturating_sub(1)
}

/// The name, pointer and value of each `wanted` model in a geometry file.
fn models<'d>(
    root: JsonNode<'d>,
    wanted: impl Fn(&str) -> bool,
) -> Vec<(&'d str, String, JsonNode<'d>)> {
    let Some(geometry) = root.get("minecraft:geometry") else {
        // Older files have a member for each model, `name` or `name:parent`.
        let members = root.as_object().into_iter().flat_map(|root| root.members());
        return members
            .filter_map(|member| {
                let key = member.key.as_str();
                let name = key.split(':').next().filter(|name| wanted(name))?;
                Some((name, format!("/{}", segment(key)), member.value))
            })
            .collect();
    };
    let identifier = |model: JsonNode<'d>| {
        let identifier = model.pointer("/description/identifier")?.as_str();
        identifier.filter(|name| wanted(name))
    };
    if let Some(models) = geometry.as_array() {
        return models
            .iter()
            .enumerate()
            .filter_map(|(i, model)| {
                Some((
                    identifier(model)?,
                    format!("/minecraft:geometry/{i}"),
                    model,
                ))
            })
            .collect();
    }
    let model = identifier(geometry).map(|name| (name, "/minecraft:geometry".into(), geometry));
    model.into_iter().collect()
}

/// Match only direct bone fields in a supported geometry representation.
fn geometry_member<'a>(pointer: &'a str, field: &str) -> Option<&'a str> {
    let (geometry, tail) = pointer.rsplit_once("/bones/")?;
    let parts = geometry.split('/').skip(1).collect::<Vec<_>>();
    if !matches!(parts.as_slice(), [_])
        && !matches!(parts.as_slice(), ["minecraft:geometry", i] if i.parse::<usize>().is_ok())
    {
        return None;
    }
    let (index, member) = tail.split_once('/')?;
    index.parse::<usize>().ok()?;
    let matches = if field == "locators" {
        member
            .strip_prefix("locators/")
            .is_some_and(|name| !name.contains('/'))
    } else {
        member == field
    };
    matches.then_some(geometry)
}

impl<'a> Resolver<'a> {
    fn new(analysis: &'a Analysis, document: &'a Document) -> Self {
        Self {
            analysis,
            document,
            path: analysis.relative_path(&document.uri).unwrap_or_default(),
        }
    }

    fn json(&self, path: &str) -> Option<Arc<JsonDocument>> {
        if path == self.path {
            return self.document.effective_snapshot().json_document().cloned();
        }
        let uri = self.analysis.project_file_uri(path)?;
        if let Some(document) = self.analysis.document(&uri) {
            document.ensure_analysis_with_db(
                &self.analysis.bedrock,
                Some(&self.analysis.db),
                self.analysis.source_file(&uri),
            );
            return document.effective_snapshot().json_document().cloned();
        }
        Some(self.analysis.project_json(path)?.document)
    }

    fn find(&self, kind: &str, key: &str, values: &[String]) -> Vec<String> {
        if values.is_empty() {
            return Vec::new();
        }
        self.analysis
            .project_index_handle(&self.document.uri)
            .map(|index| index.lightning_find(kind, key, values, true))
            .unwrap_or_default()
    }

    /// Resolve only consumers of this particular asset, including consumers
    /// whose animation map also names a shared controller. Never union every
    /// entity in the project when an asset has no known consumer.
    fn owners(&self, asset: Asset<'_>) -> Vec<String> {
        let Some(json) = self.json(&self.path) else {
            return Vec::new();
        };
        let Some(root) = json.root() else {
            return Vec::new();
        };
        if [
            "minecraft:entity",
            "minecraft:client_entity",
            "minecraft:attachable",
        ]
        .iter()
        .any(|key| root.get(*key).is_some())
        {
            return vec![self.path.clone()];
        }
        let pointer;
        let (container, name) = match asset {
            Asset::Geometry(_) => return Vec::new(),
            Asset::Member { container, name } => (container, name.to_owned()),
            Asset::Embedded(embedded) => {
                // The entry was found in this snapshot's parse.
                let Some(found) = embedded.pointer(&json) else {
                    return Vec::new();
                };
                pointer = found;
                let mut parts = pointer.split('/').skip(1);
                let Some(container) = parts.next() else {
                    return Vec::new();
                };
                let Some(name) = parts.next().map(salp_json::decode_pointer_segment) else {
                    return Vec::new();
                };
                (container, name)
            }
        };
        let key = match container {
            "animations" | "animation_controllers" => "animationIdentifier",
            "render_controllers" => "renderControllerIdentifier",
            _ => return Vec::new(),
        };
        let mut owners = BTreeSet::new();
        let kinds: &[&str] = match self.document.effective_snapshot().schema_context() {
            Some("clientAnimation" | "clientAnimationController" | "renderController") => {
                &["clientEntity", "attachable"]
            }
            Some("animation" | "animationController") => &["entity"],
            _ => &["entity", "clientEntity", "attachable"],
        };
        for kind in kinds {
            owners.extend(self.find(kind, key, std::slice::from_ref(&name)));
        }
        owners.into_iter().collect()
    }

    fn entity_paths(&self, entry: &ParsedEmbeddedMolang) -> Vec<String> {
        let mut paths = BTreeSet::new();
        for owner in self.owners(Asset::Embedded(&entry.embedded)) {
            let Some(json) = self.json(&owner) else {
                continue;
            };
            let Some(root) = json.root() else {
                continue;
            };
            if root.get("minecraft:entity").is_some() {
                paths.insert(owner);
                continue;
            }
            for key in ["minecraft:client_entity", "minecraft:attachable"] {
                if let Some(id) = root
                    .get(key)
                    .and_then(|node| node.pointer("/description/identifier"))
                    .and_then(JsonNode::as_str)
                {
                    paths.extend(self.find("entity", "identifier", &[id.to_owned()]));
                }
            }
        }
        paths.into_iter().collect()
    }

    /// The geometries `asset` is for, with those they inherit from.
    fn geometries(&self, asset: Asset<'_>) -> BTreeSet<String> {
        let identifiers = match asset {
            Asset::Geometry(name) => BTreeSet::from([name.to_owned()]),
            _ => self.consumer_geometries(asset),
        };
        let Some(index) = self.analysis.project_index_handle(&self.document.uri) else {
            return identifiers;
        };
        let context = index.schema_context();
        identifiers
            .iter()
            .flat_map(|name| context.lineage("geometry", name))
            .collect()
    }

    fn consumer_geometries(&self, asset: Asset<'_>) -> BTreeSet<String> {
        let mut clients = BTreeSet::new();
        for owner in self.owners(asset) {
            let Some(json) = self.json(&owner) else {
                continue;
            };
            let Some(root) = json.root() else {
                continue;
            };
            if let Some(id) = root
                .pointer("/minecraft:entity/description/identifier")
                .and_then(JsonNode::as_str)
            {
                clients.extend(self.find("clientEntity", "identifier", &[id.to_owned()]));
            } else {
                clients.insert(owner);
            }
        }
        let mut identifiers = BTreeSet::new();
        for path in clients {
            let Some(json) = self.json(&path) else {
                continue;
            };
            for key in ["minecraft:client_entity", "minecraft:attachable"] {
                if let Some(geometry) = json
                    .root()
                    .and_then(|root| root.get(key))
                    .and_then(|node| node.pointer("/description/geometry"))
                    .and_then(JsonNode::as_object)
                {
                    identifiers.extend(
                        geometry
                            .values()
                            .filter_map(JsonNode::as_str)
                            .map(str::to_owned),
                    );
                }
            }
        }
        identifiers
    }

    /// Visit borrowed arena views. Names do not need paths, descriptions or
    /// value domains; exact requests select a declaration before reading them.
    fn visit_object(
        &self,
        path: &str,
        json: &JsonDocument,
        pointer: &str,
        selected: Option<&str>,
        client_property: bool,
        visit: &mut impl FnMut(DeclarationView<'_>),
    ) {
        let Some(object) = json
            .root()
            .and_then(|root| root.pointer(pointer))
            .and_then(JsonNode::as_object)
        else {
            return;
        };
        let mut emit = |name, node: JsonNode<'_>| {
            if client_property && node.get("client_sync").and_then(JsonNode::as_bool) != Some(true)
            {
                return;
            }
            visit(DeclarationView {
                path,
                name,
                node,
                pointer: DeclarationPointer::Member(pointer),
            });
        };
        if let Some(name) = selected {
            if let Some(node) = object.get(name) {
                emit(name, node);
            }
        } else {
            for member in object.members() {
                emit(member.key.as_str(), member.value);
            }
        }
    }

    fn visit_geometry(
        path: &str,
        pointer: &str,
        geometry: JsonNode<'_>,
        bone_argument: bool,
        selected: Option<&str>,
        visit: &mut impl FnMut(DeclarationView<'_>),
    ) {
        let Some(bones) = geometry.get("bones").and_then(JsonNode::as_array) else {
            return;
        };
        for (i, bone) in bones.iter().enumerate() {
            if bone_argument {
                if let Some(node) = bone.get("name") {
                    if let Some(name) = node
                        .as_str()
                        .filter(|name| selected.is_none_or(|selected| selected == *name))
                    {
                        visit(DeclarationView {
                            path,
                            name,
                            node,
                            pointer: DeclarationPointer::Bone {
                                geometry: pointer,
                                bone: i,
                            },
                        });
                    }
                }
            } else if let Some(locators) = bone.get("locators").and_then(JsonNode::as_object) {
                if let Some(name) = selected {
                    if let Some(node) = locators.get(name) {
                        visit(DeclarationView {
                            path,
                            name,
                            node,
                            pointer: DeclarationPointer::Locator {
                                geometry: pointer,
                                bone: i,
                            },
                        });
                    }
                } else {
                    for member in locators.members() {
                        visit(DeclarationView {
                            path,
                            name: member.key.as_str(),
                            node: member.value,
                            pointer: DeclarationPointer::Locator {
                                geometry: pointer,
                                bone: i,
                            },
                        });
                    }
                }
            }
        }
    }

    fn visit_geometries(
        &self,
        asset: Asset<'_>,
        bone_argument: bool,
        selected: Option<&str>,
        visit: &mut impl FnMut(DeclarationView<'_>),
    ) {
        let identifiers = self.geometries(asset);
        for path in self.find(
            "geometry",
            "identifier",
            &identifiers.iter().cloned().collect::<Vec<_>>(),
        ) {
            let Some(json) = self.json(&path) else {
                continue;
            };
            let Some(root) = json.root() else {
                continue;
            };
            for (_, pointer, geometry) in models(root, |name| identifiers.contains(name)) {
                Self::visit_geometry(&path, &pointer, geometry, bone_argument, selected, visit);
            }
        }
    }

    fn geometry_symbol(&self, asset: Asset<'_>, role: &str, name: &str) -> ArgumentSymbol {
        let render = matches!(
            asset,
            Asset::Member {
                container: "render_controllers",
                ..
            }
        );
        let mut declarations = Vec::new();
        let mut canonical = None;
        self.visit_geometries(
            asset,
            role == "bone",
            (!render).then_some(name),
            &mut |view| {
                if render && !view.name.eq_ignore_ascii_case(name) {
                    return;
                }
                canonical.get_or_insert_with(|| view.name.to_owned());
                declarations.push(view.owned(role, false).id)
            },
        );
        declarations.sort();
        declarations.dedup();
        ArgumentSymbol {
            role: role.into(),
            name: canonical.unwrap_or_else(|| name.into()),
            declarations,
        }
    }

    /// Whether `target` as the new name of the bone `symbol` would change what a
    /// model in this file inherits: it repeats the bone, which would become two,
    /// or has a bone `target` already, which would become one with it.
    fn rename_breaks_model(&self, symbol: &ArgumentSymbol, target: &str) -> bool {
        if symbol.role != "bone"
            || self.document.effective_snapshot().schema_context() != Some("geometry")
        {
            return false;
        }
        let json = self.json(&self.path);
        let Some(root) = json.as_ref().and_then(|json| json.root()) else {
            return false;
        };
        models(root, |_| true).into_iter().any(|(name, _, model)| {
            let bones = model.get("bones").and_then(JsonNode::as_array);
            let names_one = (bones.into_iter().flatten())
                .filter_map(|bone| bone.get("name")?.as_str())
                .any(|bone| bone == symbol.name || bone == target);
            let declarations = |bone| {
                self.geometry_symbol(Asset::Geometry(name), "bone", bone)
                    .declarations
            };
            names_one && {
                let old = declarations(&symbol.name);
                old.iter().any(|id| symbol.declarations.contains(id))
                    && (old != symbol.declarations
                        || (target != symbol.name && !declarations(target).is_empty()))
            }
        })
    }

    /// Statically bound JSON bone and effect-locator references use the same
    /// geometry ownership as Molang literals in that animation/controller.
    fn visit_json_geometry_references(
        &self,
        role: &str,
        name: &str,
        mut visit: impl FnMut(Asset<'_>, Range<usize>),
    ) {
        if !matches!(role, "bone" | "locator") {
            return;
        }
        let Some(json) = self.json(&self.path) else {
            return;
        };
        let Some(root) = json.root() else {
            return;
        };
        match self.document.effective_snapshot().schema_context() {
            Some(kind @ ("clientAnimation" | "clientAnimationController")) => {
                let container = if kind == "clientAnimation" {
                    "animations"
                } else {
                    "animation_controllers"
                };
                let Some(animations) = root.get(container).and_then(JsonNode::as_object) else {
                    return;
                };
                for animation in animations.members() {
                    let asset = Asset::Member {
                        container,
                        name: animation.key.as_str(),
                    };
                    if role == "bone" {
                        if let Some(bones) =
                            animation.value.get("bones").and_then(JsonNode::as_object)
                        {
                            if let Some(member) =
                                bones.members().find(|member| member.key.as_str() == name)
                            {
                                visit(asset, content_range(member.key.node()));
                            }
                        }
                    } else if role == "locator" {
                        let states = if kind == "clientAnimationController" {
                            animation
                                .value
                                .get("states")
                                .and_then(JsonNode::as_object)
                                .map(|states| {
                                    states
                                        .members()
                                        .map(|member| member.value)
                                        .collect::<Vec<_>>()
                                })
                                .unwrap_or_default()
                        } else {
                            vec![animation.value]
                        };
                        for state in states {
                            let mut stack = ["particle_effects", "sound_effects"]
                                .into_iter()
                                .filter_map(|key| state.get(key))
                                .collect::<Vec<_>>();
                            while let Some(node) = stack.pop() {
                                if let Some(object) = node.as_object() {
                                    for member in object.members() {
                                        if member.key.as_str() == "locator"
                                            && member.value.as_str() == Some(name)
                                        {
                                            visit(asset, content_range(member.value));
                                        } else {
                                            stack.push(member.value);
                                        }
                                    }
                                } else if let Some(array) = node.as_array() {
                                    stack.extend(array.iter());
                                }
                            }
                        }
                    }
                }
            }
            Some("geometry") if role == "bone" => {
                for (geometry, _, model) in models(root, |_| true) {
                    let Some(bones) = model.get("bones").and_then(JsonNode::as_array) else {
                        continue;
                    };
                    let is = |bone: JsonNode<'_>, field| {
                        bone.get(field).and_then(JsonNode::as_str) == Some(name)
                    };
                    // `typed_occurrences` has the uses of a model's own bones.
                    if bones.iter().any(|bone| is(bone, "name")) {
                        continue;
                    }
                    for bone in bones.iter().filter(|bone| is(*bone, "parent")) {
                        if let Some(parent) = bone.get("parent") {
                            visit(Asset::Geometry(geometry), content_range(parent));
                        }
                    }
                }
            }
            Some("renderController") if role == "bone" => {
                let Some(controllers) =
                    root.get("render_controllers").and_then(JsonNode::as_object)
                else {
                    return;
                };
                for controller in controllers.members() {
                    let asset = Asset::Member {
                        container: "render_controllers",
                        name: controller.key.as_str(),
                    };
                    for field in ["part_visibility", "materials"] {
                        let Some(parts) = controller.value.get(field).and_then(JsonNode::as_array)
                        else {
                            continue;
                        };
                        for part in parts.iter().filter_map(JsonNode::as_object) {
                            for member in part.members() {
                                let key = member.key.as_str();
                                if !key.contains('*') && key.eq_ignore_ascii_case(name) {
                                    visit(asset, content_range(member.key.node()));
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn visit_local_references(
        &self,
        role: &str,
        name: &str,
        mut visit: impl FnMut(ArgumentSymbol, Range<usize>),
    ) {
        if self.document.effective_snapshot().schema_context() != Some("entity")
            || !matches!(role, "entityProperty" | "componentGroup")
        {
            return;
        }
        let Some(json) = self.json(&self.path) else {
            return;
        };
        let Some(root) = json.root() else {
            return;
        };
        let declaration = format!(
            "/minecraft:entity/{}/{}",
            if role == "entityProperty" {
                "description/properties"
            } else {
                "component_groups"
            },
            segment(name)
        );
        if root.pointer(&declaration).is_none() {
            return;
        }
        let symbol = ArgumentSymbol {
            role: role.into(),
            name: name.into(),
            declarations: vec![DeclarationId {
                path: self.path.clone(),
                pointer: declaration,
            }],
        };
        let mut stack = root
            .pointer("/minecraft:entity/events")
            .and_then(JsonNode::as_object)
            .into_iter()
            .flat_map(|events| events.values())
            .collect::<Vec<_>>();
        while let Some(node) = stack.pop() {
            if let Some(object) = node.as_object() {
                for member in object.members() {
                    if role == "entityProperty" && member.key.as_str() == "set_property" {
                        if let Some(properties) = member.value.as_object() {
                            for property in properties
                                .members()
                                .filter(|property| property.key.as_str() == name)
                            {
                                visit(symbol.clone(), content_range(property.key.node()));
                            }
                        }
                    } else if role == "componentGroup"
                        && matches!(member.key.as_str(), "add" | "remove")
                    {
                        if let Some(groups) = member
                            .value
                            .get("component_groups")
                            .and_then(JsonNode::as_array)
                        {
                            for group in groups.iter().filter(|group| group.as_str() == Some(name))
                            {
                                visit(symbol.clone(), content_range(group));
                            }
                        }
                    } else {
                        stack.push(member.value);
                    }
                }
            } else if let Some(array) = node.as_array() {
                stack.extend(array.iter());
            }
        }
    }

    /// Entity properties and component groups only an entity's build output
    /// declares: what transforms such as `@import` add. They name values, not
    /// places to navigate to, as the authored file does not hold them.
    fn visit_built_declarations(
        &self,
        entry: &ParsedEmbeddedMolang,
        argument: &MolangArgumentCompletion,
        selected: Option<&str>,
        mut visit: impl FnMut(DeclarationView<'_>),
    ) {
        let property = argument.source == "entityProperty";
        if argument.redirected
            || !(property || argument.source == "componentGroup")
            || !entry.context.arguments.contains_key(&argument.source)
        {
            return;
        }
        let client = entry
            .context
            .capabilities
            .as_ref()
            .is_some_and(|capabilities| capabilities.contains("client"));
        let pointer = if property {
            "/minecraft:entity/description/properties"
        } else {
            "/minecraft:entity/component_groups"
        };
        for path in self.entity_paths(entry) {
            let Some(built) = self.built_json(&path) else {
                continue;
            };
            let own = self.json(&path);
            let declared = |name: &str| {
                own.as_ref()
                    .and_then(|own| own.root()?.pointer(pointer)?.get(name))
                    .is_some()
            };
            self.visit_object(
                &path,
                &built,
                pointer,
                selected,
                property && client,
                &mut |declaration| {
                    if !declared(declaration.name) {
                        visit(declaration);
                    }
                },
            );
        }
    }

    /// The build output of the project file at `path`, when transforms
    /// changed it.
    fn built_json(&self, path: &str) -> Option<Arc<JsonDocument>> {
        let project = self.analysis.project.as_ref()?;
        // Closed files have no document input: the project holds their file.
        let file = self
            .analysis
            .project_file_uri(path)
            .and_then(|uri| self.analysis.source_file(&uri))
            .or_else(|| project.file(path));
        crate::queries::built_document(&self.analysis.db, Some(project.input), file)
    }

    fn visit_declarations(
        &self,
        entry: &ParsedEmbeddedMolang,
        argument: &MolangArgumentCompletion,
        selected: Option<&str>,
        mut visit: impl FnMut(DeclarationView<'_>),
    ) -> Option<()> {
        if !entry.context.arguments.contains_key(&argument.source) {
            return None;
        }
        if argument.redirected
            && matches!(
                argument.source.as_str(),
                "entityProperty" | "componentGroup" | "bone" | "locator" | "blockState"
            )
        {
            return Some(());
        }
        let client = entry
            .context
            .capabilities
            .as_ref()
            .is_some_and(|capabilities| capabilities.contains("client"));
        match argument.source.as_str() {
            "entityProperty" | "componentGroup" => {
                let property = argument.source == "entityProperty";
                let pointer = if property {
                    "/minecraft:entity/description/properties"
                } else {
                    "/minecraft:entity/component_groups"
                };
                for path in self.entity_paths(entry) {
                    if let Some(json) = self.json(&path) {
                        self.visit_object(
                            &path,
                            &json,
                            pointer,
                            selected,
                            property && client,
                            &mut visit,
                        );
                    }
                }
            }
            "blockState" => {
                if let Some(json) = self.json(&self.path) {
                    for pointer in [
                        "/minecraft:block/description/states",
                        "/minecraft:block/description/properties",
                    ] {
                        self.visit_object(&self.path, &json, pointer, selected, false, &mut visit);
                    }
                }
            }
            "bone" | "locator" => self.visit_geometries(
                Asset::Embedded(&entry.embedded),
                argument.source == "bone",
                selected,
                &mut visit,
            ),
            "packSetting" | "packSettingOption" => {
                let option = argument.source == "packSettingOption";
                let setting_name = argument.arguments.first().and_then(Option::as_deref);
                if option && setting_name.is_none() {
                    return Some(());
                }
                let Some(index) = self.analysis.project_index_handle(&self.document.uri) else {
                    return Some(());
                };
                let Some(path) = index.pack_roots().resolve("resourcePack", "manifest.json") else {
                    return Some(());
                };
                let Some(json) = self.json(&path) else {
                    return Some(());
                };
                if let Some(settings) = json
                    .root()
                    .and_then(|root| root.get("settings"))
                    .and_then(JsonNode::as_array)
                {
                    for (i, setting) in settings.iter().enumerate() {
                        let Some(node) = setting.get("name") else {
                            continue;
                        };
                        let Some(name) = node.as_str() else {
                            continue;
                        };
                        if !option && selected.is_none_or(|selected| selected == name) {
                            visit(DeclarationView {
                                path: &path,
                                name,
                                node: setting,
                                pointer: DeclarationPointer::Setting {
                                    setting: i,
                                    option: None,
                                },
                            });
                        } else if option && setting_name == Some(name) {
                            if let Some(options) =
                                setting.get("options").and_then(JsonNode::as_array)
                            {
                                for (j, node) in options.iter().enumerate() {
                                    if let Some(name) =
                                        node.get("name").and_then(JsonNode::as_str).filter(|name| {
                                            selected.is_none_or(|selected| selected == *name)
                                        })
                                    {
                                        visit(DeclarationView {
                                            path: &path,
                                            name,
                                            node,
                                            pointer: DeclarationPointer::Setting {
                                                setting: i,
                                                option: Some(j),
                                            },
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => return None,
        }
        Some(())
    }
}

impl Analysis {
    pub(crate) fn molang_argument_values(
        &self,
        document: &Document,
        entry: &ParsedEmbeddedMolang,
        argument: &MolangArgumentCompletion,
    ) -> Option<ArgumentValues> {
        let selected = if argument.comparison {
            Some(argument.arguments.first().and_then(Option::as_deref)?)
        } else {
            None
        };
        let mut values = Vec::new();
        let mut quoted = None;
        let mut mixed = false;
        let resolver = Resolver::new(self, document);
        let mut on_declaration = |declaration: DeclarationView<'_>| {
            if !argument.comparison {
                values.push(declaration.name.to_owned());
                return;
            }
            let mut scalar = |value: JsonNode<'_>| {
                let (text, quote) = if let Some(text) = value.as_str() {
                    (text.to_owned(), true)
                } else if let Some(value) = value.as_bool() {
                    (
                        if argument.source == "blockState" {
                            u8::from(value).to_string()
                        } else {
                            value.to_string()
                        },
                        false,
                    )
                } else if value.as_f64().is_some_and(f64::is_finite) {
                    (value.source_text().to_owned(), false)
                } else {
                    return;
                };
                mixed |= quoted.is_some_and(|previous| previous != quote);
                quoted = Some(quote);
                values.push(text);
            };
            if argument.source == "entityProperty" {
                if let Some(domain) = declaration.node.get("values").and_then(JsonNode::as_array) {
                    for value in domain.iter() {
                        scalar(value);
                    }
                } else if declaration.node.get("type").and_then(JsonNode::as_str) == Some("bool") {
                    mixed |= quoted == Some(true);
                    quoted = Some(false);
                    values.extend(["0".into(), "1".into()]);
                }
            } else if let Some(domain) = declaration.node.as_array() {
                for value in domain.iter() {
                    scalar(value);
                }
            }
        };
        resolver.visit_declarations(entry, argument, selected, &mut on_declaration)?;
        resolver.visit_built_declarations(entry, argument, selected, &mut on_declaration);
        // Shared owners may declare incompatible value types for the same name.
        if mixed {
            values.clear();
        }
        Some(ArgumentValues {
            values,
            quote: !argument.comparison || quoted.unwrap_or(false),
        })
    }

    fn molang_argument_resolved(
        &self,
        document: &Document,
        entry: &ParsedEmbeddedMolang,
        offset: usize,
        include_detail: bool,
    ) -> Option<(ArgumentSymbol, Range<usize>, Vec<ArgumentDeclaration>)> {
        let argument = self
            .services(&document.uri)
            .molang
            .embedded_argument_at_offset(entry, offset)?;
        self.molang_argument_in_entry(
            &Resolver::new(self, document),
            entry,
            &argument,
            include_detail,
        )
    }

    fn molang_argument_in_entry(
        &self,
        resolver: &Resolver<'_>,
        entry: &ParsedEmbeddedMolang,
        argument: &MolangArgumentCompletion,
        include_detail: bool,
    ) -> Option<(ArgumentSymbol, Range<usize>, Vec<ArgumentDeclaration>)> {
        if argument.comparison {
            return None;
        }
        let range = entry.embedded.edit_span_for(argument.range.clone())?;
        let name = salp_molang::decode_argument_literal(
            entry.embedded.decoded.get(argument.range.clone())?,
        );
        let mut declarations = Vec::new();
        resolver.visit_declarations(entry, argument, Some(&name), |declaration| {
            declarations.push(declaration.owned(&argument.source, include_detail))
        })?;
        let mut ids = declarations
            .iter()
            .map(|declaration| declaration.id.clone())
            .collect::<Vec<_>>();
        ids.sort();
        ids.dedup();
        Some((
            ArgumentSymbol {
                role: argument.source.clone(),
                name: name.into_owned(),
                declarations: ids,
            },
            range,
            declarations,
        ))
    }

    pub(crate) fn molang_argument_symbol(
        &self,
        document: &Document,
        offset: usize,
    ) -> Option<Symbol> {
        let entry = document
            .effective_snapshot()
            .embedded_molang()
            .iter()
            .find(|entry| entry.embedded.contains_host_offset(offset))?;
        let (symbol, range, _) = self.molang_argument_resolved(document, entry, offset, false)?;
        Some(Symbol::MolangArgument { symbol, range })
    }

    pub(crate) fn molang_argument_hover(
        &self,
        document: &Document,
        entry: &ParsedEmbeddedMolang,
        offset: usize,
    ) -> Option<Hover> {
        let (symbol, range, declarations) =
            self.molang_argument_resolved(document, entry, offset, true)?;
        if declarations.is_empty() {
            return None;
        }
        let detail = declarations
            .iter()
            .map(|declaration| {
                format!(
                    "`{}`\n\n```json\n{}\n```",
                    declaration.id.path, declaration.detail
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        Some(Hover {
            contents: HoverContents::Markup(MarkupContent {
                kind: MarkupKind::Markdown,
                value: format!("### `{}`\n\n{}\n\n{detail}", symbol.name, symbol.role),
            }),
            range: Some(byte_range_with_index(
                &document.text,
                range,
                &document.effective_snapshot().line_index,
            )),
        })
    }

    pub(crate) fn molang_argument_definitions(&self, symbol: &ArgumentSymbol) -> Vec<Location> {
        // Declarations of one file follow each other.
        let mut closed: Option<(&str, LineIndex)> = None;
        symbol
            .declarations
            .iter()
            .filter_map(|id| {
                let uri = self.project_file_uri(&id.path)?;
                let json = if let Some(document) = self.document(&uri) {
                    document.effective_snapshot().json_document()?.clone()
                } else {
                    self.project_json(&id.path)?.document
                };
                let node = json.root()?.pointer(&id.pointer)?;
                // Object-key declarations use the member key rather than its value.
                let range = if matches!(
                    symbol.role.as_str(),
                    "bone" | "packSetting" | "packSettingOption"
                ) {
                    content_range(node)
                } else {
                    id.pointer
                        .rsplit_once('/')
                        .and_then(|(parent, key)| {
                            let key = salp_json::decode_pointer_segment(key);
                            json.root()?
                                .pointer(parent)?
                                .as_object()?
                                .members()
                                .find(|member| member.key.as_str() == key)
                                .map(|member| content_range(member.key.node()))
                        })
                        .unwrap_or_else(|| content_range(node))
                };
                let lines = if let Some(document) = self.document(&uri) {
                    &document.effective_snapshot().line_index
                } else {
                    if closed.as_ref().is_none_or(|(path, _)| *path != id.path) {
                        closed = Some((&id.path, LineIndex::new(json.source())));
                    }
                    &closed.as_ref()?.1
                };
                Some(Location {
                    uri: uri.parse().ok()?,
                    range: byte_range_with_index(json.source(), range, lines),
                })
            })
            .collect()
    }
}

impl Analysis {
    /// JSON declarations and statically bound references share Molang scope.
    pub(crate) fn molang_json_symbol(&self, document: &Document, offset: usize) -> Option<Symbol> {
        let snapshot = document.effective_snapshot();
        let json = snapshot.json_document()?;
        let path = self.relative_path(&document.uri)?;
        let kind = snapshot.schema_context()?;
        let resolver = Resolver::new(self, document);
        let mut stack = vec![(String::new(), json.root()?)];
        let mut candidate = None;
        while let Some((pointer, node)) = stack.pop() {
            if !node.span().touches(offset as u32) {
                continue;
            }
            if let Some(object) = node.as_object() {
                for member in object.members() {
                    let child = format!("{pointer}/{}", segment(member.key.as_str()));
                    if member.key.span().touches(offset as u32) {
                        let role = match (kind, pointer.as_str()) {
                            ("entity", "/minecraft:entity/description/properties") => {
                                Some("entityProperty")
                            }
                            ("entity", "/minecraft:entity/component_groups") => {
                                Some("componentGroup")
                            }
                            (
                                "block",
                                "/minecraft:block/description/states"
                                | "/minecraft:block/description/properties",
                            ) => Some("blockState"),
                            ("geometry", _) if geometry_member(&child, "locators").is_some() => {
                                Some("locator")
                            }
                            _ => None,
                        };
                        if let Some(role) = role {
                            return Some(Symbol::MolangArgument {
                                symbol: ArgumentSymbol {
                                    role: role.into(),
                                    name: member.key.as_str().into(),
                                    declarations: vec![DeclarationId {
                                        path,
                                        pointer: child,
                                    }],
                                },
                                range: content_range(member.key.node()),
                            });
                        }
                        candidate = Some(member.key.as_str());
                        break;
                    }
                    stack.push((child, member.value));
                }
            } else if let Some(array) = node.as_array() {
                stack.extend(
                    array
                        .iter()
                        .enumerate()
                        .map(|(i, child)| (format!("{pointer}/{i}"), child)),
                );
            } else if let Some(name) = node.as_str() {
                let parts = pointer.split('/').skip(1).collect::<Vec<_>>();
                let role = match (kind, parts.as_slice()) {
                    ("geometry", _) if geometry_member(&pointer, "name").is_some() => Some("bone"),
                    ("manifest", ["settings", i, "name"]) if i.parse::<usize>().is_ok() => {
                        Some("packSetting")
                    }
                    ("manifest", ["settings", i, "options", j, "name"])
                        if i.parse::<usize>().is_ok() && j.parse::<usize>().is_ok() =>
                    {
                        Some("packSettingOption")
                    }
                    _ => None,
                };
                if let Some(role) = role {
                    return Some(Symbol::MolangArgument {
                        symbol: ArgumentSymbol {
                            role: role.into(),
                            name: name.into(),
                            declarations: vec![DeclarationId { path, pointer }],
                        },
                        range: content_range(node),
                    });
                }
                if kind == "geometry" {
                    if let Some(geometry) = geometry_member(&pointer, "parent") {
                        let mut declarations = Vec::new();
                        Resolver::visit_geometry(
                            &path,
                            geometry,
                            json.root()?.pointer(geometry)?,
                            true,
                            Some(name),
                            &mut |view| {
                                declarations.push(view.owned("bone", false).id);
                            },
                        );
                        // Otherwise it's a bone the geometry inherits.
                        if !declarations.is_empty() {
                            return Some(Symbol::MolangArgument {
                                symbol: ArgumentSymbol {
                                    role: "bone".into(),
                                    name: name.into(),
                                    declarations,
                                },
                                range: content_range(node),
                            });
                        }
                    }
                }
                candidate = Some(name);
            }
        }
        let name = candidate?;
        let mut found = None;
        for role in ["bone", "locator", "entityProperty", "componentGroup"] {
            let mut visit = |symbol, range: Range<usize>| {
                if range.contains(&offset) {
                    found = Some(Symbol::MolangArgument { symbol, range });
                }
            };
            resolver.visit_json_geometry_references(role, name, |asset, range| {
                visit(resolver.geometry_symbol(asset, role, name), range);
            });
            resolver.visit_local_references(role, name, &mut visit);
        }
        found
    }

    pub(crate) fn molang_argument_references(
        &self,
        uri: &str,
        symbol: &ArgumentSymbol,
        include_declaration: bool,
    ) -> Vec<Location> {
        self.molang_argument_reference_locations(uri, symbol, include_declaration, None)
            .unwrap_or_default()
    }

    pub(crate) fn molang_argument_rename_references(
        &self,
        uri: &str,
        symbol: &ArgumentSymbol,
        new_name: &str,
    ) -> Option<Vec<Location>> {
        let locations =
            self.molang_argument_reference_locations(uri, symbol, true, Some(new_name))?;
        // A reference key can collide even when the new name is absent from
        // the declaration (for example, an animation with an unknown bone).
        // A render selector can change spelling even when the declaration doesn't.
        if new_name != symbol.name || symbol.role == "bone" {
            for group in locations.chunk_by(|a, b| a.uri == b.uri) {
                let uri = group[0].uri.as_str();
                let document = self.document(uri);
                let json = document
                    .and_then(|document| document.effective_snapshot().json_document().cloned())
                    .or_else(|| {
                        self.relative_path(uri)
                            .and_then(|path| self.project_json(&path))
                            .map(|parsed| parsed.document)
                    })?;
                let closed;
                let lines = if let Some(document) = document {
                    &document.effective_snapshot().line_index
                } else {
                    closed = LineIndex::new(json.source());
                    &closed
                };
                let render = symbol.role == "bone"
                    && self.relative_path(uri).is_some_and(|path| {
                        self.project_index_handle(uri)
                            .is_some_and(|index| index.file_type(&path) == Some("renderController"))
                    });
                for location in group {
                    let offset = lines.offset(json.source().len(), location.range.start);
                    let mut stack = vec![json.root()?];
                    while let Some(node) = stack.pop() {
                        if !node.span().touches(offset as u32) {
                            continue;
                        }
                        if let Some(object) = node.as_object() {
                            for member in object.members() {
                                if member.key.span().touches(offset as u32) {
                                    // Two selectors must never collapse to the same key.
                                    if render
                                        && (new_name.contains('*')
                                            || object.members().any(|other| {
                                                other.key.span() != member.key.span()
                                                    && (other
                                                        .key
                                                        .as_str()
                                                        .eq_ignore_ascii_case(&symbol.name)
                                                        || other
                                                            .key
                                                            .as_str()
                                                            .eq_ignore_ascii_case(new_name))
                                            }))
                                    {
                                        return None;
                                    }
                                    if member.key.as_str() != new_name
                                        && object.get(new_name).is_some()
                                    {
                                        return None;
                                    }
                                } else {
                                    stack.push(member.value);
                                }
                            }
                        } else if let Some(array) = node.as_array() {
                            stack.extend(array.iter());
                        }
                    }
                }
            }
        }
        Some(locations)
    }

    fn molang_argument_reference_locations(
        &self,
        uri: &str,
        symbol: &ArgumentSymbol,
        include_declaration: bool,
        rename_to: Option<&str>,
    ) -> Option<Vec<Location>> {
        let mut locations = if include_declaration {
            self.molang_argument_definitions(symbol)
        } else {
            Vec::new()
        };
        let Some(index) = self.project_index_handle(uri) else {
            return Some(locations);
        };
        let needle = memchr::memmem::Finder::new(&symbol.name);
        let controllers =
            (symbol.role == "bone").then(|| memchr::memmem::Finder::new(b"\"render_controllers\""));
        // A model that inherits the bone may have the new name only.
        let taken = (rename_to.filter(|_| symbol.role == "bone")).map(memchr::memmem::Finder::new);
        for path in index
            .paths()
            .filter(|path| crate::Language::detect(path, "") == crate::Language::Json)
        {
            let Some(uri) = self.project_file_uri(path) else {
                continue;
            };
            let closed;
            let document = if let Some(document) = self.document(&uri) {
                document.ensure_analysis_with_db(
                    &self.bedrock,
                    Some(&self.db),
                    self.source_file(&uri),
                );
                document
            } else {
                let Some(source) = self.project_source(path) else {
                    continue;
                };
                // Exact render selectors match bone names regardless of case.
                let bytes = source.as_bytes();
                if needle.find(bytes).is_none()
                    && memchr::memchr(b'\\', bytes).is_none()
                    && !(controllers.iter().chain(&taken))
                        .any(|finder| finder.find(bytes).is_some())
                {
                    continue;
                }
                let Some(file) = self.project_source_file(&uri) else {
                    continue;
                };
                // Reuse the project's JSON arena and token index. Building an
                // editor document here would lex/parse the closed source again.
                let snapshot = crate::documents::project_molang_navigation_snapshot(
                    &self.bedrock,
                    &self.db,
                    crate::documents::DocumentInput {
                        file,
                        workspace: self.project_input(&uri),
                    },
                );
                closed = Document::new(uri.clone(), "json".into(), 0, snapshot);
                &closed
            };
            let snapshot = document.effective_snapshot();
            let resolver = Resolver::new(self, document);
            for entry in snapshot.embedded_molang() {
                for (span, value) in entry.parsed.string_literals() {
                    if salp_molang::decode_argument_literal(value) != symbol.name {
                        continue;
                    }
                    let decoded = span.start + 1;
                    let offset = entry.embedded.source_span_for(decoded..decoded).start;
                    let Some(argument) = self
                        .services(&document.uri)
                        .molang
                        .embedded_argument_at_offset(entry, offset)
                    else {
                        continue;
                    };
                    let Some((resolved, range, _)) =
                        self.molang_argument_in_entry(&resolver, entry, &argument, false)
                    else {
                        continue;
                    };
                    if resolved.role == symbol.role
                        && resolved
                            .declarations
                            .iter()
                            .any(|id| symbol.declarations.contains(id))
                    {
                        if let Some(target) = rename_to {
                            if resolved.declarations != symbol.declarations {
                                return None;
                            }
                            // A shared expression may acquire a second binding on
                            // an owner that never declared the old name.
                            if target != symbol.name {
                                let mut taken = false;
                                resolver.visit_declarations(
                                    entry,
                                    &argument,
                                    Some(target),
                                    |_| taken = true,
                                )?;
                                if taken {
                                    return None;
                                }
                            }
                        }
                        locations.push(Location {
                            uri: uri.parse().expect("project URI"),
                            range: byte_range_with_index(
                                &document.text,
                                range,
                                &snapshot.line_index,
                            ),
                        });
                    }
                }
            }
            let mut ambiguous = false;
            resolver.visit_json_geometry_references(&symbol.role, &symbol.name, |asset, range| {
                let resolved = resolver.geometry_symbol(asset, &symbol.role, &symbol.name);
                if resolved
                    .declarations
                    .iter()
                    .any(|id| symbol.declarations.contains(id))
                {
                    if let Some(target) = rename_to {
                        ambiguous |= resolved.declarations != symbol.declarations
                            || (target != symbol.name
                                && resolver
                                    .geometry_symbol(asset, &symbol.role, target)
                                    .declarations
                                    .iter()
                                    .any(|id| !symbol.declarations.contains(id)));
                    }
                    locations.push(Location {
                        uri: uri.parse().expect("project URI"),
                        range: byte_range_with_index(&document.text, range, &snapshot.line_index),
                    });
                }
            });
            if ambiguous {
                return None;
            }
            if rename_to.is_some_and(|target| resolver.rename_breaks_model(symbol, target)) {
                return None;
            }
            if symbol.role == "bone" {
                for id in symbol.declarations.iter().filter(|id| id.path == path) {
                    if let Some(geometry) = id
                        .pointer
                        .split_once("/bones/")
                        .and_then(|(pointer, _)| snapshot.json_document()?.root()?.pointer(pointer))
                    {
                        if let Some(bones) = geometry.get("bones").and_then(JsonNode::as_array) {
                            for parent in bones
                                .iter()
                                .filter_map(|bone| bone.get("parent"))
                                .filter(|parent| parent.as_str() == Some(symbol.name.as_str()))
                            {
                                locations.push(Location {
                                    uri: uri.parse().expect("project URI"),
                                    range: byte_range_with_index(
                                        &document.text,
                                        content_range(parent),
                                        &snapshot.line_index,
                                    ),
                                });
                            }
                        }
                    }
                }
            }
            if symbol.declarations.iter().any(|id| id.path == path) {
                resolver.visit_local_references(&symbol.role, &symbol.name, |resolved, range| {
                    if resolved
                        .declarations
                        .iter()
                        .any(|id| symbol.declarations.contains(id))
                    {
                        locations.push(Location {
                            uri: uri.parse().expect("project URI"),
                            range: byte_range_with_index(
                                &document.text,
                                range,
                                &snapshot.line_index,
                            ),
                        });
                    }
                });
            }
            // Existing typed JSON references, such as bone parents, must stay
            // within the same declaring subject.
            for id in symbol.declarations.iter().filter(|id| id.path == path) {
                if let Some(typed) = index.typed_symbol_at(path, &id.pointer) {
                    for (target, pointer) in index
                        .typed_occurrences(&typed)
                        .into_iter()
                        .filter(|(target, _)| target == path)
                    {
                        if pointer == id.pointer {
                            continue;
                        }
                        if matches!(symbol.role.as_str(), "bone" | "locator") {
                            let geometry = id.pointer.split("/bones/").next()?;
                            if !pointer.starts_with(&format!("{geometry}/bones/")) {
                                continue;
                            }
                        }
                        if symbol.role == "packSettingOption" {
                            let setting = id.pointer.split("/options/").next()?;
                            if !pointer.starts_with(&format!("{setting}/options/")) {
                                continue;
                            }
                        }
                        let range = snapshot.json_document().and_then(|json| {
                            let node = json.root()?.pointer(&pointer)?;
                            if node.as_str() == Some(symbol.name.as_str()) {
                                return Some(content_range(node));
                            }
                            let (parent, key) = pointer.rsplit_once('/')?;
                            if salp_json::decode_pointer_segment(key) != symbol.name {
                                return None;
                            }
                            json.root()?
                                .pointer(parent)?
                                .as_object()?
                                .members()
                                .find(|member| member.key.as_str() == symbol.name)
                                .map(|member| content_range(member.key.node()))
                        });
                        if let Some(range) = range {
                            let _ = target;
                            locations.push(Location {
                                uri: uri.parse().expect("project URI"),
                                range: byte_range_with_index(
                                    &document.text,
                                    range,
                                    &snapshot.line_index,
                                ),
                            });
                        }
                    }
                }
            }
        }
        locations.sort_by(|a, b| {
            a.uri.as_str().cmp(b.uri.as_str()).then_with(|| {
                (a.range.start.line, a.range.start.character)
                    .cmp(&(b.range.start.line, b.range.start.character))
            })
        });
        locations.dedup();
        Some(locations)
    }

    pub(crate) fn molang_argument_can_rename(
        &self,
        symbol: &ArgumentSymbol,
        new_name: &str,
    ) -> bool {
        // A shared asset may refer to several distinct declarations. Renaming
        // from that ambiguous reference must not silently merge their identities.
        if symbol.declarations.len() != 1
            || new_name.is_empty()
            || new_name
                .chars()
                .any(|c| c.is_control() || matches!(c, '\'' | '"' | '\\'))
        {
            return false;
        }
        if symbol.name == new_name {
            return true;
        }
        let id = &symbol.declarations[0];
        let Some(uri) = self.project_file_uri(&id.path) else {
            return false;
        };
        let json = self
            .document(&uri)
            .and_then(|document| document.effective_snapshot().json_document().cloned())
            .or_else(|| self.project_json(&id.path).map(|parsed| parsed.document));
        let Some(json) = json else {
            return false;
        };
        let Some((parent, _last)) = id.pointer.rsplit_once('/') else {
            return false;
        };
        let Some(root) = json.root() else {
            return false;
        };
        if symbol.role == "locator" {
            let Some(geometry) = geometry_member(&id.pointer, "locators") else {
                return false;
            };
            let Some(node) = root.pointer(geometry) else {
                return false;
            };
            let mut taken = false;
            Resolver::visit_geometry(&id.path, geometry, node, false, Some(new_name), &mut |_| {
                taken = true
            });
            return !taken;
        }
        if !matches!(
            symbol.role.as_str(),
            "bone" | "packSetting" | "packSettingOption"
        ) {
            return root
                .pointer(parent)
                .and_then(|node| node.get(new_name))
                .is_none();
        }
        // Named array entries (bones, settings, options) have sibling names.
        let Some((array, _)) = parent.rsplit_once('/') else {
            return false;
        };
        root.pointer(array)
            .and_then(JsonNode::as_array)
            .is_some_and(|array| {
                !array
                    .iter()
                    .any(|node| node.get("name").and_then(JsonNode::as_str) == Some(new_name))
            })
    }
}

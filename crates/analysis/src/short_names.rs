//! An entity's short names: the keys of a client entity's or attachable's
//! `animations`, `textures`, `geometry` and `materials`, and where its files
//! use them (its animate list, its animation controllers' state animations,
//! `Texture.x`-style names in its render controllers).
//!
//! A short name belongs to the entities declaring it, not to the project:
//! `walk` in a pig and `walk` in a cow are different names. A controller two
//! entities share reads both, so a rename reaches every entity that shares a
//! controller with the one renamed, and nothing else.

use std::collections::BTreeSet;
use std::ops::Range;

use lsp_types::{Location, Uri};
use salp_json::{JsonDocument, JsonNode, Span};
use salp_molang::EmbeddedMolang;

use crate::documents::byte_range_with_index;
use crate::documents::Document;
use crate::features::Symbol;
use crate::Analysis;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ShortNameKind {
    Animation,
    Texture,
    Geometry,
    Material,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ShortNameQuery<'a> {
    Definitions,
    Uses,
    All,
    Rename(&'a str),
}

impl ShortNameKind {
    fn matches(self, key: &str, name: &str) -> bool {
        if self == Self::Animation {
            key == name
        } else {
            key.eq_ignore_ascii_case(name)
        }
    }

    /// The description object declaring the names.
    fn declared_in(self) -> &'static str {
        match self {
            Self::Animation => "animations",
            Self::Texture => "textures",
            Self::Geometry => "geometry",
            Self::Material => "materials",
        }
    }

    /// The Molang resource namespace render controllers read it through.
    fn namespace(self) -> Option<&'static str> {
        match self {
            Self::Animation => None,
            Self::Texture => Some("texture"),
            Self::Geometry => Some("geometry"),
            Self::Material => Some("material"),
        }
    }

    fn from_declared(key: &str) -> Option<Self> {
        [
            Self::Animation,
            Self::Texture,
            Self::Geometry,
            Self::Material,
        ]
        .into_iter()
        .find(|kind| kind.declared_in() == key)
    }

    /// What owners list to use the controllers holding these names.
    fn controllers(self) -> (&'static str, &'static str) {
        match self {
            Self::Animation => ("clientAnimationController", "animationIdentifier"),
            _ => ("renderController", "renderControllerIdentifier"),
        }
    }
}

const OWNERS: [&str; 2] = ["minecraft:client_entity", "minecraft:attachable"];
const OWNER_TYPES: [&str; 2] = ["clientEntity", "attachable"];

/// A valid short name: what an animate list names and Molang reads after `Texture.`.
pub(crate) fn is_short_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Where the cursor is: an object key or a string value, with its pointer segments.
enum Hit<'d> {
    Key(Vec<String>, Span),
    Value(Vec<String>, JsonNode<'d>),
}

fn hit_at(document: &JsonDocument, offset: usize) -> Option<Hit<'_>> {
    let mut node = document.root()?;
    let mut path = Vec::new();
    loop {
        if let Some(object) = node.as_object() {
            let member = object.members().find(|member| {
                let key = member.key.span();
                let value = member.value.span();
                (key.start as usize..=key.end as usize).contains(&offset)
                    || (value.start as usize..=value.end as usize).contains(&offset)
            })?;
            path.push(member.key.as_str().to_owned());
            let key = member.key.span();
            if (key.start as usize..=key.end as usize).contains(&offset) {
                return Some(Hit::Key(path, key));
            }
            node = member.value;
        } else if let Some(array) = node.as_array() {
            let (index, item) = array.iter().enumerate().find(|(_, item)| {
                let span = item.span();
                (span.start as usize..=span.end as usize).contains(&offset)
            })?;
            path.push(index.to_string());
            node = item;
        } else {
            return node.is_string().then_some(Hit::Value(path, node));
        }
    }
}

/// Compare decoded names but replace the complete source token inside its quotes.
fn quoted_range(source: &str, span: Span) -> Option<Range<usize>> {
    span.text(source).strip_prefix('"')?.strip_suffix('"')?;
    Some(span.shrink(1).range())
}

/// `Texture.name`-style names in a Molang string: (namespace, name, range in the string).
pub(crate) fn resource_names(text: &str) -> Vec<(&'static str, &str, Range<usize>)> {
    use salp_molang::lexer::{lex, LexerMode, TokenKind};
    let tokens = lex(
        text,
        LexerMode {
            emit_whitespace: true,
            merge_compound_operators: true,
            emit_invalid_tokens: true,
        },
        &mut Vec::new(),
    );
    let mut found = Vec::new();
    for [scope, dot, member] in tokens.array_windows() {
        if scope.kind != TokenKind::Ident
            || dot.kind != TokenKind::Dot
            || member.kind != TokenKind::Ident
            || text[..scope.span.start]
                .ends_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.'))
        {
            continue;
        }
        let namespace = match scope.text.as_str() {
            "array" => "array",
            "texture" => "texture",
            "geometry" => "geometry",
            "material" => "material",
            _ => continue,
        };
        found.push((namespace, &text[member.span.clone()], member.span.clone()));
    }
    found
}

fn segments(path: &[String]) -> Vec<&str> {
    path.iter().map(String::as_str).collect()
}

impl Analysis {
    /// The short name under the cursor in a client entity, attachable or
    /// controller file of a project.
    pub(crate) fn short_name_symbol(&self, document: &Document, offset: usize) -> Option<Symbol> {
        let index = self.project_index_handle(&document.uri)?;
        let path = self.relative_path(&document.uri)?;
        let file_type = index.file_type(&path)?.to_owned();
        let snapshot = document.effective_snapshot();
        let source: &str = &document.text;
        let json = snapshot.json_document_of(source)?;
        let hit = hit_at(json, offset)?;
        let controller = if OWNER_TYPES.contains(&file_type.as_str()) {
            None
        } else {
            let (Hit::Key(path, _) | Hit::Value(path, _)) = &hit;
            Some(path.get(1)?.clone())
        };
        let symbol = |kind, name: &str, range| Symbol::ShortName {
            kind,
            controller: controller.clone(),
            name: name.to_owned(),
            range,
        };
        match (file_type.as_str(), hit) {
            ("clientEntity" | "attachable", Hit::Key(path, span)) => {
                let range = quoted_range(source, span)?;
                let name = path.last()?;
                match segments(&path).as_slice() {
                    [owner, "description", declared, _] if OWNERS.contains(owner) => {
                        Some(symbol(ShortNameKind::from_declared(declared)?, name, range))
                    }
                    [owner, "description", "scripts", "animate", _, _]
                        if OWNERS.contains(owner) =>
                    {
                        Some(symbol(ShortNameKind::Animation, name, range))
                    }
                    _ => None,
                }
            }
            ("clientEntity" | "attachable", Hit::Value(path, node)) => {
                let range = quoted_range(source, node.span())?;
                let name = node.as_str()?;
                match segments(&path).as_slice() {
                    [owner, "description", "scripts", "animate", _] if OWNERS.contains(owner) => {
                        Some(symbol(ShortNameKind::Animation, name, range))
                    }
                    _ => None,
                }
            }
            ("clientAnimationController", Hit::Key(path, span)) => {
                let range = quoted_range(source, span)?;
                let name = path.last()?;
                matches!(
                    segments(&path).as_slice(),
                    ["animation_controllers", _, "states", _, "animations", _, _]
                )
                .then(|| symbol(ShortNameKind::Animation, name, range))
            }
            ("clientAnimationController", Hit::Value(path, node)) => {
                let range = quoted_range(source, node.span())?;
                let name = node.as_str()?;
                matches!(
                    segments(&path).as_slice(),
                    ["animation_controllers", _, "states", _, "animations", _]
                )
                .then(|| symbol(ShortNameKind::Animation, name, range))
            }
            ("renderController", Hit::Value(path, node)) => {
                if path.first().map(String::as_str) != Some("render_controllers") {
                    return None;
                }
                let embedded = EmbeddedMolang::from_node(node, None)?;
                resource_names(&embedded.decoded).into_iter().find_map(
                    |(namespace, name, range)| {
                        if namespace == "array" {
                            return None;
                        }
                        // Anywhere in `Texture.name` names it; a rename replaces the name.
                        let token = range.start - namespace.len() - 1;
                        let token = embedded.source_span_for(token..range.end);
                        (offset >= token.start && offset <= token.end).then(|| {
                            let range = embedded.source_span_for(range);
                            let kind = match namespace {
                                "texture" => ShortNameKind::Texture,
                                "geometry" => ShortNameKind::Geometry,
                                _ => ShortNameKind::Material,
                            };
                            symbol(kind, name, range)
                        })
                    },
                )
            }
            _ => None,
        }
    }

    /// Every place the short name `name` of `kind` is declared or used by the
    /// entities the symbol at `uri` belongs to. `None` outside a project, or
    /// when one of those entities already declares the rename target.
    pub(crate) fn short_name_locations(
        &self,
        uri: &str,
        kind: ShortNameKind,
        name: &str,
        controller: Option<String>,
        query: ShortNameQuery<'_>,
    ) -> Option<Vec<Location>> {
        let index = self.project_index_handle(uri)?;
        let (controller_type, owner_key) = kind.controllers();
        let mut owners = BTreeSet::new();
        let mut controllers = if let Some(id) = controller {
            BTreeSet::from([id])
        } else {
            let owner = self.relative_path(uri)?;
            let ids = self.owner_controllers(&index, &owner, kind);
            owners.insert(owner);
            ids
        };
        let mut pending: Vec<_> = controllers.iter().cloned().collect();
        while !pending.is_empty() {
            // A parent reference is only a possible edge: an owner's alias
            // can shadow the full ID. Check reachability from each candidate.
            let mut candidates = BTreeSet::new();
            let mut visited = BTreeSet::new();
            while let Some(id) = pending.pop() {
                if !visited.insert(id.clone()) {
                    continue;
                }
                if kind == ShortNameKind::Animation {
                    pending.extend(index.animation_controller_parents(&id));
                }
                for file_type in OWNER_TYPES {
                    candidates.extend(index.lightning_find(
                        file_type,
                        owner_key,
                        std::slice::from_ref(&id),
                        true,
                    ));
                }
            }
            for owner in candidates {
                if owners.contains(&owner) {
                    continue;
                }
                let ids = self.owner_controllers(&index, &owner, kind);
                if !ids.is_disjoint(&controllers) {
                    owners.insert(owner);
                    pending.extend(ids.difference(&controllers).cloned());
                    controllers.extend(ids);
                }
            }
        }
        // A full ID can be an alias for one owner and a literal for another.
        // Rewriting the latter would redirect an unrelated controller or clip.
        if kind == ShortNameKind::Animation
            && matches!(query, ShortNameQuery::Rename(_))
            && (name.starts_with("controller.") || name.starts_with("animation."))
        {
            if owners.is_empty() {
                return None;
            }
            for owner in &owners {
                self.owner_description(owner)?
                    .get("animations")?
                    .get(name)?
                    .as_str()?;
            }
        }
        // Each file is visited once and each matching token has its own span.
        let mut locations = Vec::new();
        for owner in &owners {
            self.collect_owner_uses(owner, kind, name, query, &mut locations)?;
        }
        if query == ShortNameQuery::Definitions {
            return Some(locations);
        }
        let ids: Vec<String> = controllers.iter().cloned().collect();
        let files: BTreeSet<String> = index
            .lightning_find(controller_type, "identifier", &ids, true)
            .into_iter()
            .collect();
        for file in files {
            self.collect_controller_uses(&file, &controllers, kind, name, &mut locations);
        }
        Some(locations)
    }

    fn owner_description(&self, owner: &str) -> Option<serde_json::Value> {
        let parsed = self.project_json(owner)?;
        let root = parsed.document.root()?;
        OWNERS
            .iter()
            .find_map(|key| root.get(*key))
            .and_then(|body| body.get("description"))
            .map(JsonNode::to_value)
    }

    /// The controllers reachable with this owner's bindings, including cycles.
    fn owner_controllers(
        &self,
        index: &salp_bedrock::BedrockProjectIndex,
        owner: &str,
        kind: ShortNameKind,
    ) -> BTreeSet<String> {
        let Some(description) = self.owner_description(owner) else {
            return BTreeSet::new();
        };
        if kind == ShortNameKind::Animation {
            let aliases = description
                .get("animations")
                .and_then(|value| value.as_object());
            // The index includes both animations and legacy animation_controllers.
            let Some(file_type) = index.file_type(owner) else {
                return BTreeSet::new();
            };
            let mut pending = index
                .lightning_cache_data_for(file_type, Some(owner), Some("animationIdentifier"))
                .remove("animationIdentifier")
                .unwrap_or_default();
            pending.retain(|id| id.starts_with("controller."));
            let mut reached = BTreeSet::new();
            while let Some(id) = pending.pop() {
                if reached.insert(id.clone()) {
                    // Targets of aliases are already included in the initial list.
                    pending.extend(index.animation_controller_children(&id).into_iter().filter(
                        |child| {
                            !aliases
                                .and_then(|map| map.get(child))
                                .is_some_and(|value| value.is_string())
                        },
                    ));
                }
            }
            reached
        } else {
            description
                .get("render_controllers")
                .and_then(|value| value.as_array())
                .into_iter()
                .flatten()
                .flat_map(|entry| match entry {
                    serde_json::Value::String(id) => vec![id.clone()],
                    serde_json::Value::Object(map) => map.keys().cloned().collect(),
                    _ => Vec::new(),
                })
                .collect()
        }
    }

    fn file_location(
        &self,
        path: &str,
    ) -> Option<(salp_bedrock::index_queries::ParsedDocument, Uri)> {
        let parsed = self.project_json(path)?;
        let uri = self.project_file_uri(path)?.parse::<Uri>().ok()?;
        Some((parsed, uri))
    }

    fn collect_owner_uses(
        &self,
        owner: &str,
        kind: ShortNameKind,
        name: &str,
        query: ShortNameQuery<'_>,
        locations: &mut Vec<Location>,
    ) -> Option<()> {
        let Some((parsed, uri)) = self.file_location(owner) else {
            return Some(());
        };
        let source = parsed.source();
        let lines = salp_text::LineIndex::new(source);
        let Some(root) = parsed.document.root() else {
            return Some(());
        };
        let Some(description) = OWNERS
            .iter()
            .find_map(|owner| root.get(*owner))
            .and_then(|owner| owner.get("description"))
        else {
            return Some(());
        };
        let mut push = |range: Range<usize>| {
            let location = Location::new(uri.clone(), byte_range_with_index(source, range, &lines));
            locations.push(location);
        };
        if query != ShortNameQuery::Uses {
            if let Some(declared) = description
                .get(kind.declared_in())
                .and_then(JsonNode::as_object)
            {
                let mut found = false;
                for member in declared.members() {
                    let key = member.key.as_str();
                    let selected = kind.matches(key, name);
                    if let ShortNameQuery::Rename(next) = query {
                        // Never merge case variants or overwrite a different declaration.
                        if (selected && found) || (!selected && kind.matches(key, next)) {
                            return None;
                        }
                    }
                    if selected {
                        found = true;
                        push(quoted_range(source, member.key.span())?);
                    }
                }
            }
        }
        if kind == ShortNameKind::Animation && query != ShortNameQuery::Definitions {
            if let Some(list) = description
                .pointer("/scripts/animate")
                .and_then(JsonNode::as_array)
            {
                list_uses(source, list, name, &mut push);
            }
        }
        Some(())
    }

    fn collect_controller_uses(
        &self,
        file: &str,
        controllers: &BTreeSet<String>,
        kind: ShortNameKind,
        name: &str,
        locations: &mut Vec<Location>,
    ) {
        let Some((parsed, uri)) = self.file_location(file) else {
            return;
        };
        let source = parsed.source();
        let lines = salp_text::LineIndex::new(source);
        let Some(root) = parsed.document.root() else {
            return;
        };
        let mut push = |range: Range<usize>| {
            let location = Location::new(uri.clone(), byte_range_with_index(source, range, &lines));
            locations.push(location);
        };
        match kind.namespace() {
            None => {
                let Some(group) = root
                    .get("animation_controllers")
                    .and_then(JsonNode::as_object)
                else {
                    return;
                };
                for (id, controller) in group.iter() {
                    if !controllers.contains(id) {
                        continue;
                    }
                    let Some(states) = controller.get("states").and_then(JsonNode::as_object)
                    else {
                        continue;
                    };
                    for (_, state) in states.iter() {
                        if let Some(list) = state.get("animations").and_then(JsonNode::as_array) {
                            list_uses(source, list, name, &mut push);
                        }
                    }
                }
            }
            Some(namespace) => {
                let Some(group) = root.get("render_controllers").and_then(JsonNode::as_object)
                else {
                    return;
                };
                for (id, controller) in group.iter() {
                    if controllers.contains(id) {
                        string_uses(controller, namespace, name, &mut push);
                    }
                }
            }
        }
    }
}

/// `name` in an `["name", {"name": "condition"}]` list.
fn list_uses(
    source: &str,
    list: salp_json::JsonArray<'_>,
    name: &str,
    push: &mut impl FnMut(Range<usize>),
) {
    for item in list.iter() {
        if item.as_str() == Some(name) {
            if let Some(range) = quoted_range(source, item.span()) {
                push(range);
            }
        } else if let Some(object) = item.as_object() {
            for member in object.members() {
                if member.key.as_str() == name {
                    if let Some(range) = quoted_range(source, member.key.span()) {
                        push(range);
                    }
                }
            }
        }
    }
}

/// `Namespace.name` in every string under `node`.
fn string_uses(
    node: JsonNode<'_>,
    namespace: &str,
    name: &str,
    push: &mut impl FnMut(Range<usize>),
) {
    if let Some(object) = node.as_object() {
        for (_, value) in object.iter() {
            string_uses(value, namespace, name, push);
        }
    } else if let Some(array) = node.as_array() {
        for index in 0..array.len() {
            if let Some(item) = array.get(index) {
                string_uses(item, namespace, name, push);
            }
        }
    } else if let Some(embedded) = EmbeddedMolang::from_node(node, None) {
        for (found, found_name, range) in resource_names(&embedded.decoded) {
            if found == namespace && found_name.eq_ignore_ascii_case(name) {
                push(embedded.source_span_for(range));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{hit_at, is_short_name, resource_names, Hit, JsonDocument};

    #[test]
    fn reads_resource_names_in_molang() {
        let names: Vec<_> = resource_names("q.x ? Texture.saddle : texture.base + v.texture.no")
            .into_iter()
            .map(|(namespace, name, _)| (namespace, name))
            .collect();
        assert_eq!(names, [("texture", "saddle"), ("texture", "base")]);
        assert!(is_short_name("walk_2") && !is_short_name("2walk") && !is_short_name("a b"));
    }

    #[test]
    fn long_animation_lookup() {
        let names = (0..4000)
            .map(|i| format!(r#""walk{i}""#))
            .collect::<Vec<_>>()
            .join(",");
        let source = format!(
            r#"{{"minecraft:client_entity":{{"description":{{"scripts":{{"animate":[{names}]}}}}}}}}"#
        );
        let document = JsonDocument::parse(source.as_str());
        for index in [0, 3999] {
            let name = format!("walk{index}");
            let offset = source.find(&format!(r#""{name}""#)).unwrap() + 1;
            let Some(Hit::Value(path, value)) = hit_at(&document, offset) else {
                panic!("no name")
            };
            assert_eq!(path.last().unwrap(), &index.to_string());
            assert_eq!(value.as_str(), Some(name.as_str()));
        }
    }
}

//! Molang variables across the project: the project index records which
//! strings read and write each `variable.<name>`; references and
//! definitions map those strings back to each access's source range.
//!
//! A variable belongs to one instance, and lookups stay within its scope:
//!
//! - an entity's, on one side: the server's (behavior pack) and the
//!   client's (resource pack) are separate. Its files are those of every
//!   PackSpider feature holding the requesting file, on that file's side;
//! - a particle emitter's: the particle effect's file, and the
//!   `pre_effect_script`s that start it, which write the emitter's
//!   variables wherever they are;
//! - a world generation feature's: the feature or feature rule file alone.
//!
//! A file no feature holds belongs to no entity, so its lookups find
//! nothing beyond the file: an undefined variable shows as one. Outside a
//! project, a lookup finds the document's own accesses.
//!
//! Scopes overlap, so a rename takes the scope of every string it reaches,
//! until none adds more: renaming from one entity also renames the other
//! entities sharing its animation.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use lsp_types::{Location, Uri};
use salp_molang::{EmbeddedMolang, MolangContext, MolangVariableOwner};

use crate::analysis::Analysis;
use crate::documents::{byte_range_with_index, Document};
use crate::features::Symbol;
use crate::indexed_json::IndexedJson;

/// The name part of an access's path, `speed` in `v.speed`: what a
/// location points at and a rename replaces. Names are ASCII, so the
/// lowercase name has the written name's length.
fn name_span(access: &salp_molang::VariableAccess<'_>) -> std::ops::Range<usize> {
    access.span.end.saturating_sub(access.name.len())..access.span.end
}

/// Whether `name` can be a Molang variable's name.
pub(crate) fn is_variable_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

/// Which accesses of a variable a lookup returns.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Accesses {
    /// Reads and writes.
    All,
    /// Reads only: references without the declarations.
    Reads,
    /// Writes only: the declarations.
    Writes,
}

impl Accesses {
    /// Whether the lookup returns an access that writes when `assigned`.
    fn keeps(self, assigned: bool) -> bool {
        match self {
            Self::All => true,
            Self::Reads => !assigned,
            Self::Writes => assigned,
        }
    }
}

/// The subject an attachable reads its wearer's public variables through.
const OWNING_ENTITY: &str = "context.owning_entity";

/// Whose variables a string of `context` reads and writes: the one its
/// context names, an actor's when it names none.
fn owner(context: Option<&MolangContext>) -> MolangVariableOwner {
    context
        .and_then(|context| context.variables)
        .unwrap_or(MolangVariableOwner::Actor)
}

/// Whether the game sets the variable `name` in `context`.
pub(crate) fn is_engine(name: &str, context: Option<&MolangContext>) -> bool {
    context
        .is_some_and(|context| salp_molang::definitions::engine_variable(name, context).is_some())
}

/// The strings a variable named at one string can be accessed from.
struct Scope {
    /// The requesting file.
    file: String,
    owner: MolangVariableOwner,
    /// Whether the game sets the variable at the requesting string: then
    /// only strings where it does too name the same one.
    engine: bool,
    /// The files of the features holding the requesting file, on its side.
    features: BTreeSet<String>,
    /// The requesting string's context.
    context: Option<Arc<MolangContext>>,
}

impl Scope {
    /// Whether the string at `at` of `path` accesses the variable `name`
    /// this scope holds: an author's variable where the scope's is one, the
    /// game's where it is the game's.
    fn holds(
        &self,
        contexts: &mut Contexts<'_>,
        file_type: Option<&str>,
        path: &str,
        at: &str,
        name: &str,
    ) -> bool {
        let context = contexts.at(file_type, at);
        self.contains(path, owner(context.as_deref()))
            && is_engine(name, context.as_deref()) == self.engine
    }

    /// Whether a string of `path`, whose variables `owner` holds, accesses
    /// the same variables.
    fn contains(&self, path: &str, owner: MolangVariableOwner) -> bool {
        use MolangVariableOwner::{Actor, Particle, ParticleSetup};
        if path == self.file {
            return owner == self.owner;
        }
        if !self.features.contains(path) {
            return false;
        }
        // The scripts that start effects write emitter variables; from such
        // a script, the effects of its features are the emitter. Another
        // effect file is another emitter, and a world generation feature's
        // variables stay in its file.
        matches!(
            (self.owner, owner),
            (Actor, Actor) | (Particle, ParticleSetup) | (ParticleSetup, Particle | ParticleSetup)
        )
    }
}

/// The Molang contexts of strings in project files, with each file type's
/// languages looked up once.
struct Contexts<'a> {
    catalog: Option<&'a salp_bedrock_catalog::BedrockCatalog>,
    languages: HashMap<String, Option<salp_bedrock_catalog::EmbeddedLanguages>>,
}

impl<'a> Contexts<'a> {
    fn new(catalog: Option<&'a salp_bedrock_catalog::BedrockCatalog>) -> Self {
        Self {
            catalog,
            languages: HashMap::new(),
        }
    }

    /// The context of the string at `pointer` of a file of `file_type`, or
    /// the file's for a key no rule reads, such as a particle curve's.
    fn at(&mut self, file_type: Option<&str>, pointer: &str) -> Option<Arc<MolangContext>> {
        let file_type = file_type?;
        let catalog = self.catalog;
        let languages = self
            .languages
            .entry(file_type.to_owned())
            .or_insert_with(|| catalog?.embedded_languages(file_type).ok())
            .as_ref()?;
        let path: Vec<_> = pointer
            .split('/')
            .skip(1)
            .map(salp_json::decode_pointer_segment_cow)
            .collect();
        languages.molang_context_at(&path)
    }
}

impl Analysis {
    /// The Molang variable under the cursor in an embedded Molang string.
    pub(crate) fn molang_variable_symbol(
        &self,
        document: &Document,
        offset: usize,
    ) -> Option<Symbol> {
        let snapshot = document.effective_snapshot();
        let entry = snapshot
            .embedded_molang()
            .iter()
            .find(|entry| entry.embedded.contains_host_offset(offset))?;
        let pointer = snapshot
            .json_document()
            .and_then(|json| entry.embedded.pointer(json))
            .map(|pointer| pointer.into_owned())
            .unwrap_or_default();
        let expression = &entry.parsed.expression;
        let own = expression
            .variable_accesses()
            .into_iter()
            .map(|access| (access, false));
        let owning = expression
            .redirected_variable_accesses()
            .into_iter()
            .filter(|redirected| redirected.subject == OWNING_ENTITY)
            .map(|redirected| (redirected.access, true));
        own.chain(owning).find_map(|(access, owning)| {
            let path = entry.embedded.edit_span_for(access.span.clone())?;
            if offset < path.start || offset > path.end {
                return None;
            }
            Some(Symbol::MolangVariable {
                name: access.name.to_owned(),
                pointer: pointer.clone(),
                context: Arc::clone(&entry.context),
                owning,
                range: entry.embedded.edit_span_for(name_span(&access))?,
            })
        })
    }

    /// The scope of the variable `name` named in the string at `pointer` of
    /// `path`: its owner, and the files of every feature holding `path` on
    /// its side of the pack. `None` outside a project.
    fn variable_scope(
        &self,
        index: &salp_bedrock::BedrockProjectIndex,
        contexts: &mut Contexts<'_>,
        path: &str,
        pointer: &str,
        name: &str,
    ) -> Option<Scope> {
        let project = self.project.as_ref()?;
        let roots = index.pack_roots();
        let side = |path: &str| {
            let routed = roots.classification_path(path);
            routed.split('/').next().unwrap_or_default().to_owned()
        };
        let own = side(path);
        let groups = salp_bedrock::index_queries::pack_feature_groups(&self.db, project.input);
        let features = groups
            .groups
            .iter()
            .filter(|group| group.members.iter().any(|member| member.path == path))
            .flat_map(|group| &group.members)
            .filter(|member| member.path != path && side(&member.path) == own)
            .map(|member| member.path.clone())
            .collect();
        let context = contexts.at(index.file_type(path), pointer);
        Some(Scope {
            file: path.to_owned(),
            owner: owner(context.as_deref()),
            engine: is_engine(name, context.as_deref()),
            features,
            context,
        })
    }

    /// The `accesses` of the Molang variable `name`, named at the string at
    /// `pointer` of the document at `scope_uri` (through `c.owning_entity->`
    /// when `owning`), within its scope, at the source ranges of the name.
    /// The index names the strings; each is parsed again here to find the
    /// access in it. Outside a project, the document's own strings.
    ///
    /// An entity's public variable is also the one its attachables read
    /// through `c.owning_entity->`: such a read reaches every client entity
    /// that declares the variable public, and their scopes reach the reads.
    pub(crate) fn molang_variable_locations(
        &self,
        scope_uri: &str,
        pointer: &str,
        name: &str,
        owning: bool,
        accesses: Accesses,
    ) -> Vec<Location> {
        let mut contexts = Contexts::new(self.bedrock.as_ref());
        let Some((index, scopes)) = self.scopes_at(&mut contexts, scope_uri, pointer, name, owning)
        else {
            return self.document_variable_locations(scope_uri, pointer, name, owning, accesses);
        };
        let owner_reads = owning || self.reaches_owner_reads(&index, &scopes, name);
        self.scoped_locations(
            &index,
            &mut contexts,
            &scopes,
            name,
            owner_reads,
            accesses,
            false,
        )
        .unwrap_or_default()
    }

    /// The locations a rename of the variable `name`, named at the string
    /// at `pointer` of the document at `uri` (through `c.owning_entity->`
    /// when `owning`), to `renamed` edits. Scopes overlap: a shared
    /// animation is every entity's using it, a startup script every
    /// effect's of its features, a public variable every declaring
    /// entity's. So the rename takes the scope of each string it reaches
    /// until none adds more, and edits every variable it would otherwise
    /// leave half renamed. `None` when one of those scopes already has
    /// `renamed`, the game sets `renamed` in one, or an access can't be
    /// edited.
    pub(crate) fn molang_variable_rename_locations(
        &self,
        uri: &str,
        pointer: &str,
        name: &str,
        owning: bool,
        renamed: &str,
    ) -> Option<Vec<Location>> {
        let mut contexts = Contexts::new(self.bedrock.as_ref());
        let Some((index, mut scopes)) = self.scopes_at(&mut contexts, uri, pointer, name, owning)
        else {
            let taken = renamed != name
                && !self
                    .document_variable_locations(uri, pointer, renamed, owning, Accesses::All)
                    .is_empty();
            return (!taken).then(|| {
                self.document_variable_locations(uri, pointer, name, owning, Accesses::All)
            });
        };
        let mut seen: BTreeSet<_> = scopes
            .iter()
            .map(|scope| (scope.file.clone(), scope.owner))
            .collect();
        let mut owner_reads = owning;
        let mut checked = 0;
        while checked < scopes.len() {
            let mut reached = Vec::new();
            for (path, at) in index.molang_variable_occurrences(name, false) {
                let file_type = index.file_type(&path);
                if scopes[checked..]
                    .iter()
                    .any(|scope| scope.holds(&mut contexts, file_type, &path, &at, name))
                {
                    reached.push((path, at));
                }
            }
            // Reaching one declarer of a public variable reaches its
            // wearers' reads, and through them every other declarer.
            if !owner_reads && self.reaches_owner_reads(&index, &scopes[checked..], name) {
                owner_reads = true;
                reached.extend(
                    self.public_declarers(&index, name)
                        .into_iter()
                        .map(|entity| (entity, String::new())),
                );
            }
            checked = scopes.len();
            for (path, at) in reached {
                let context = contexts.at(index.file_type(&path), &at);
                if seen.insert((path.clone(), owner(context.as_deref()))) {
                    scopes.extend(self.variable_scope(&index, &mut contexts, &path, &at, name));
                }
            }
        }
        // Any variable of that name in these scopes, the game's too, would
        // merge with the renamed one.
        if scopes
            .iter()
            .any(|scope| is_engine(renamed, scope.context.as_deref()))
        {
            return None;
        }
        if renamed != name {
            if owner_reads && !index.molang_owner_variable_occurrences(renamed).is_empty() {
                return None;
            }
            for (path, at) in index.molang_variable_occurrences(renamed, false) {
                let file_type = index.file_type(&path);
                let context = contexts.at(file_type, &at);
                if scopes
                    .iter()
                    .any(|scope| scope.contains(&path, owner(context.as_deref())))
                {
                    return None;
                }
            }
        }
        self.scoped_locations(
            &index,
            &mut contexts,
            &scopes,
            name,
            owner_reads,
            Accesses::All,
            true,
        )
    }

    /// The project index and the scopes of the variable `name` named at the
    /// string at `pointer` of the document at `uri`: its own, or through
    /// `c.owning_entity->` (`owning`) those of every client entity that
    /// declares it public. `None` outside a project.
    fn scopes_at(
        &self,
        contexts: &mut Contexts<'_>,
        uri: &str,
        pointer: &str,
        name: &str,
        owning: bool,
    ) -> Option<(crate::analysis::ProjectIndexHandle, Vec<Scope>)> {
        let index = self.project_index_handle(uri)?;
        let path = self.relative_path(uri)?;
        // A declarer's own strings, which name no Molang context, are an
        // actor's.
        let scopes = if owning {
            self.public_declarers(&index, name)
                .iter()
                .filter_map(|entity| self.variable_scope(&index, contexts, entity, "", name))
                .collect()
        } else {
            vec![self.variable_scope(&index, contexts, &path, pointer, name)?]
        };
        Some((index, scopes))
    }

    /// The client entity files that declare the variable `name` public
    /// (`"variable.<name>": "public"`), so the attachables they hold can
    /// read it.
    fn public_declarers(
        &self,
        index: &salp_bedrock::BedrockProjectIndex,
        name: &str,
    ) -> BTreeSet<String> {
        index
            .molang_variable_declarations(name)
            .into_iter()
            .filter(|(path, at)| {
                self.indexed_json(path).is_some_and(|json| {
                    json.document
                        .root()
                        .and_then(|root| root.pointer(at))
                        .and_then(|value| value.as_str())
                        == Some("public")
                })
            })
            .map(|(path, _)| path)
            .collect()
    }

    /// Whether one of `scopes` holds a client entity declaring `name`
    /// public: then the reads through `c.owning_entity->` are its too.
    fn reaches_owner_reads(
        &self,
        index: &salp_bedrock::BedrockProjectIndex,
        scopes: &[Scope],
        name: &str,
    ) -> bool {
        let declarers = self.public_declarers(index, name);
        scopes.iter().any(|scope| {
            declarers
                .iter()
                .any(|entity| scope.contains(entity, MolangVariableOwner::Actor))
        })
    }

    /// The `accesses` of `name` in the strings any of `scopes` holds, and
    /// with `owner_reads` the reads through `c.owning_entity->`. With
    /// `exact`, `None` when an indexed string yields no range to edit.
    #[allow(clippy::too_many_arguments)]
    fn scoped_locations(
        &self,
        index: &salp_bedrock::BedrockProjectIndex,
        contexts: &mut Contexts<'_>,
        scopes: &[Scope],
        name: &str,
        owner_reads: bool,
        accesses: Accesses,
        exact: bool,
    ) -> Option<Vec<Location>> {
        let mut occurrences: Vec<(String, String, bool)> = Vec::new();
        for (path, at) in index.molang_variable_occurrences(name, accesses == Accesses::Writes) {
            let file_type = index.file_type(&path);
            if scopes
                .iter()
                .any(|scope| scope.holds(contexts, file_type, &path, &at, name))
            {
                occurrences.push((path, at, false));
            }
        }
        // Reads through `->` write nothing.
        if owner_reads && accesses != Accesses::Writes {
            occurrences.extend(
                index
                    .molang_owner_variable_occurrences(name)
                    .into_iter()
                    .map(|(path, at)| (path, at, true)),
            );
        }
        let mut locations = Vec::new();
        let mut file: Option<(String, IndexedJson, salp_text::LineIndex, Uri)> = None;
        for (path, at, through_owner) in occurrences {
            if file.as_ref().is_none_or(|(current, ..)| *current != path) {
                file = self.indexed_json(&path).and_then(|json| {
                    let uri = self.project_file_uri(&path)?.parse::<Uri>().ok()?;
                    let lines = salp_text::LineIndex::new(&json.source);
                    Some((path.clone(), json, lines, uri))
                });
            }
            let Some((_, json, lines, uri)) = &file else {
                if exact {
                    return None;
                }
                continue;
            };
            let ranges = access_ranges(&json.document, &at, name, through_owner, accesses);
            if exact && ranges.is_empty() {
                return None;
            }
            for range in ranges {
                let Some(range) = json.place(range) else {
                    if exact {
                        return None;
                    }
                    continue;
                };
                let location = Location::new(
                    uri.clone(),
                    byte_range_with_index(&json.source, range, lines),
                );
                if !locations.contains(&location) {
                    locations.push(location);
                }
            }
        }
        Some(locations)
    }

    /// The `accesses` of `name` in the strings of the open document at
    /// `uri` whose owner is the string's at `pointer` (through
    /// `c.owning_entity->` when `owning`): what a lookup outside a project
    /// finds.
    fn document_variable_locations(
        &self,
        uri: &str,
        pointer: &str,
        name: &str,
        owning: bool,
        accesses: Accesses,
    ) -> Vec<Location> {
        let (Some(document), Ok(location_uri)) = (self.document(uri), uri.parse::<Uri>()) else {
            return Vec::new();
        };
        let snapshot = document.effective_snapshot();
        let json = snapshot.json_document();
        let entries: Vec<_> = snapshot
            .embedded_molang()
            .iter()
            .map(|entry| {
                let at = json
                    .and_then(|json| entry.embedded.pointer(json))
                    .unwrap_or_default();
                (at, entry)
            })
            .collect();
        let Some(requesting) = entries
            .iter()
            .find(|(at, _)| at == pointer)
            .map(|(_, entry)| {
                let context = Some(&*entry.context);
                (owner(context), is_engine(name, context))
            })
        else {
            return Vec::new();
        };
        let mut locations = Vec::new();
        for (_, entry) in entries {
            let context = Some(&*entry.context);
            if (owner(context), is_engine(name, context)) != requesting {
                continue;
            }
            let expression = &entry.parsed.expression;
            let found = if owning {
                expression
                    .redirected_variable_accesses()
                    .into_iter()
                    .filter(|redirected| redirected.subject == OWNING_ENTITY)
                    .map(|redirected| redirected.access)
                    .collect()
            } else {
                expression.variable_accesses()
            };
            for access in found {
                if access.name != name || !accesses.keeps(access.assigned) {
                    continue;
                }
                let Some(range) = entry.embedded.edit_span_for(name_span(&access)) else {
                    continue;
                };
                let location = Location::new(
                    location_uri.clone(),
                    byte_range_with_index(&document.text, range, &snapshot.line_index),
                );
                if !locations.contains(&location) {
                    locations.push(location);
                }
            }
        }
        locations
    }
}

/// The source ranges of the name `name` that `accesses` keeps in the JSON
/// value at `pointer`: each access in a Molang string (through
/// `c.owning_entity->` when `through_owner`), or a key naming the variable
/// (`"variable.<name>"` or `"v.<name>"`): a particle curve's, which defines
/// it, or a client entity's public declaration.
fn access_ranges(
    document: &salp_json::JsonDocument,
    pointer: &str,
    name: &str,
    through_owner: bool,
    accesses: Accesses,
) -> Vec<std::ops::Range<usize>> {
    let Some(node) = document.root().and_then(|root| root.pointer(pointer)) else {
        return Vec::new();
    };
    if let Some(embedded) = EmbeddedMolang::from_node(node, None) {
        let expression = salp_molang::VariableExpression::parse(&embedded.decoded);
        let matching_range = |access: salp_molang::VariableAccess<'_>| {
            if access.name == name && accesses.keeps(access.assigned) {
                embedded.edit_span_for(name_span(&access))
            } else {
                None
            }
        };
        let ranges: Vec<_> = if through_owner {
            expression
                .redirected_variable_accesses()
                .into_iter()
                .filter(|redirected| redirected.subject == OWNING_ENTITY)
                .filter_map(|redirected| matching_range(redirected.access))
                .collect()
        } else {
            expression
                .variable_accesses()
                .filter_map(matching_range)
                .collect()
        };
        // A public declaration's value, `"public"`, names no variable: its
        // key does.
        if !ranges.is_empty() || through_owner {
            return ranges;
        }
    }
    // A key naming the variable: the member at `pointer` of its parent.
    if accesses == Accesses::Reads {
        return Vec::new();
    }
    let Some((parent, key)) = pointer.rsplit_once('/') else {
        return Vec::new();
    };
    let key = salp_json::decode_pointer_segment_cow(key);
    document
        .root()
        .and_then(|root| root.pointer(parent))
        .and_then(|parent| parent.as_object())
        .into_iter()
        .flat_map(|object| object.members())
        .filter(|member| member.key.as_str() == key)
        .filter_map(|member| {
            let (namespace, written) = member.key.as_str().split_once('.')?;
            let variable =
                namespace.eq_ignore_ascii_case("variable") || namespace.eq_ignore_ascii_case("v");
            (variable && written.eq_ignore_ascii_case(name)).then_some(())?;
            // Only replace the suffix, keeping the spelling of the namespace
            // and its separator even when either is JSON-escaped.
            let raw = member.key.node().source_text().strip_suffix('"')?;
            let (_, suffix) = raw
                .split_once('.')
                .or_else(|| raw.split_once(r"\u002e"))
                .or_else(|| raw.split_once(r"\u002E"))?;
            let end = member.key.span().end as usize - 1;
            Some(end - suffix.len()..end)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use lsp_types::{
        GotoDefinitionParams, GotoDefinitionResponse, Position, ReferenceContext, ReferenceParams,
        RenameParams, TextDocumentIdentifier, TextDocumentPositionParams,
    };

    /// `(path, source)`: one entity's client files, its server files, another
    /// entity's client file and an animation no entity uses.
    const FILES: [(&str, &str); 6] = [
        (
            "RP/entity/demo.entity.json",
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:a","animations":{"walk":"animation.demo.walk"},"scripts":{"pre_animation":["v.speed = 1;","V.Speed++;"],"animate":["walk"]}}}}"#,
        ),
        (
            "RP/animations/demo.animation.json",
            r#"{"format_version":"1.8.0","animations":{"animation.demo.walk":{"bones":{"body":{"rotation":["variable.speed * 10 + v.other",0,0]}}}}}"#,
        ),
        (
            "RP/entity/other.entity.json",
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:b","scripts":{"pre_animation":["v.speed = 5;"]}}}}"#,
        ),
        (
            "RP/animations/lonely.animation.json",
            r#"{"format_version":"1.8.0","animations":{"animation.demo.lonely":{"bones":{"body":{"rotation":["v.speed",0,0]}}}}}"#,
        ),
        (
            "BP/entities/demo.json",
            r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:a","animations":{"ctrl":"controller.animation.demo"},"scripts":{"animate":["ctrl"]}},"components":{}}}"#,
        ),
        (
            "BP/animation_controllers/demo.json",
            r#"{"format_version":"1.10.0","animation_controllers":{"controller.animation.demo":{"states":{"default":{"on_entry":["v.speed = 3;"]}}}}}"#,
        ),
    ];

    fn source(path: &str) -> &'static str {
        FILES
            .iter()
            .find(|(file, _)| path.ends_with(file))
            .map(|(_, source)| *source)
            .unwrap()
    }

    /// The project, with `path` open; its URI.
    fn analysis(path: &str) -> (Analysis, String) {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(crate::WorkspaceSnapshot {
                root_uri: "file:///project".into(),
                config_source:
                    r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#.into(),
                revision: 1,
                files: FILES
                    .iter()
                    .map(|(path, source)| crate::WorkspaceFileEntry {
                        bytes: None,
                        path: (*path).into(),
                        source: (*source).into(),
                    })
                    .collect(),
            })
            .unwrap();
        let uri = format!("file:///project/{path}");
        analysis.open_document(uri.clone(), "json".into(), 1, source(path).into(), false);
        (analysis, uri)
    }

    fn at(uri: &str, offset: usize) -> TextDocumentPositionParams {
        TextDocumentPositionParams {
            text_document: TextDocumentIdentifier {
                uri: uri.parse().unwrap(),
            },
            // One line of ASCII: the offset is the character.
            position: Position::new(0, offset as u32),
        }
    }

    /// `(path, text)` of each location, sorted.
    fn texts(locations: &[Location]) -> Vec<(String, String)> {
        let mut texts: Vec<_> = locations
            .iter()
            .map(|location| {
                let path = location.uri.as_str()["file:///project/".len()..].to_owned();
                let range = location.range;
                assert_eq!(range.start.line, 0);
                let start = range.start.character as usize;
                let text = &source(&path)[start..range.end.character as usize];
                (path, text.to_owned())
            })
            .collect();
        texts.sort();
        texts
    }

    fn references(
        analysis: &Analysis,
        uri: &str,
        offset: usize,
        all: bool,
    ) -> Vec<(String, String)> {
        texts(&analysis.references(ReferenceParams {
            text_document_position: at(uri, offset),
            work_done_progress_params: Default::default(),
            partial_result_params: Default::default(),
            context: ReferenceContext {
                include_declaration: all,
            },
        }))
    }

    fn pair(path: &str, text: &str) -> (String, String) {
        (path.to_owned(), text.to_owned())
    }

    #[test]
    fn molang_variables_resolve_within_their_entity_and_side() {
        let walk = "RP/animations/demo.animation.json";
        let (analysis, uri) = analysis(walk);
        let read = source(walk).find("variable.speed").unwrap() + "variable.".len() + 1;
        // The entity's client files only: not the server's controller, not
        // another entity, not an animation no entity uses. Names match
        // whatever the alias or case.
        let entity = "RP/entity/demo.entity.json";
        assert_eq!(
            references(&analysis, &uri, read, true),
            [
                pair(walk, "speed"),
                pair(entity, "Speed"),
                pair(entity, "speed")
            ]
        );
        assert_eq!(
            references(&analysis, &uri, read, false),
            [pair(walk, "speed")]
        );
        // The definitions are the writes.
        let Some(GotoDefinitionResponse::Array(definitions)) =
            analysis.definition(GotoDefinitionParams {
                text_document_position_params: at(&uri, read),
                work_done_progress_params: Default::default(),
                partial_result_params: Default::default(),
            })
        else {
            panic!("no definitions");
        };
        assert_eq!(
            texts(&definitions),
            [pair(entity, "Speed"), pair(entity, "speed")]
        );
        // A rename edits every name in scope and keeps each prefix; one onto
        // another variable's name, or no name, is refused.
        let rename = |new_name: &str| {
            analysis.rename(RenameParams {
                text_document_position: at(&uri, read),
                new_name: new_name.into(),
                work_done_progress_params: Default::default(),
            })
        };
        let edit = rename("pace").unwrap();
        let edits: usize = edit
            .changes
            .unwrap()
            .values()
            .map(|edits| {
                assert!(edits.iter().all(|edit| edit.new_text == "pace"));
                edits.len()
            })
            .sum();
        assert_eq!(edits, 3);
        assert!(rename("other").is_none());
        assert!(rename("1st").is_none());
    }

    #[test]
    fn a_file_no_entity_uses_finds_only_its_own_accesses() {
        // Nothing defines the variable for it: an empty answer shows that.
        let lonely = "RP/animations/lonely.animation.json";
        let (analysis, uri) = analysis(lonely);
        let read = source(lonely).find("v.speed").unwrap() + 3;
        assert_eq!(
            references(&analysis, &uri, read, true),
            [pair(lonely, "speed")]
        );
        assert_eq!(
            references(&analysis, &uri, read, false),
            [pair(lonely, "speed")]
        );
    }

    #[test]
    fn outside_a_project_a_document_finds_its_own_accesses() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///loose/RP/animations/walk.animation.json";
        let text = r#"{"format_version":"1.8.0","animations":{"animation.demo.walk":{"bones":{"body":{"rotation":["v.speed * 2","v.speed",0]}}}}}"#;
        analysis.open_document(uri.into(), "json".into(), 1, text.into(), false);
        let read = text.find("v.speed").unwrap() + 3;
        let locations = analysis.references(ReferenceParams {
            text_document_position: at(uri, read),
            work_done_progress_params: Default::default(),
            partial_result_params: Default::default(),
            context: ReferenceContext {
                include_declaration: true,
            },
        });
        let mut starts: Vec<_> = locations
            .iter()
            .map(|location| location.range.start.character as usize)
            .collect();
        starts.sort();
        let second = text.rfind("v.speed").unwrap() + 2;
        assert_eq!(starts, [read - 1, second]);
    }

    #[test]
    fn server_variables_are_the_server_s() {
        let controller = "BP/animation_controllers/demo.json";
        let (analysis, uri) = analysis(controller);
        let write = source(controller).find("v.speed").unwrap() + 3;
        assert_eq!(
            references(&analysis, &uri, write, true),
            [pair(controller, "speed")]
        );
    }
}

#[cfg(test)]
mod owner_tests {
    use lsp_types::{
        GotoDefinitionParams, GotoDefinitionResponse, Location, Position, ReferenceContext,
        ReferenceParams, RenameParams, TextDocumentIdentifier, TextDocumentPositionParams,
    };

    use crate::analysis::Analysis;

    /// An entity with two particle effects, one started from an animation
    /// with a `pre_effect_script`; two world generation features; a bow
    /// attachable and its animation, and a player that declares the
    /// variable the bow reads public.
    const FILES: [(&str, &str); 13] = [
        (
            "BP/entities/demo.json",
            r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:a"},"components":{}}}"#,
        ),
        (
            "RP/entity/demo.entity.json",
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:a","animations":{"walk":"animation.demo.walk"},"particle_effects":{"smoke":"demo:smoke","sparks":"demo:sparks"},"scripts":{"pre_animation":["v.size = 9;"],"animate":["walk"]}}}}"#,
        ),
        (
            "RP/animations/demo.animation.json",
            r#"{"format_version":"1.8.0","animations":{"animation.demo.walk":{"particle_effects":{"0.0":{"effect":"smoke","pre_effect_script":"v.size = 2;"}}}}}"#,
        ),
        (
            "RP/particles/smoke.json",
            r#"{"format_version":"1.10.0","particle_effect":{"description":{"identifier":"demo:smoke","basic_render_parameters":{"material":"particles_alpha","texture":"textures/particle/particles"}},"curves":{"variable.wobble":{"type":"linear","input":"v.particle_age","horizontal_range":1,"nodes":[0,1]}},"components":{"minecraft:emitter_rate_instant":{"num_particles":"v.size"},"minecraft:particle_appearance_billboard":{"size":["v.size * v.wobble","v.size"],"facing_camera_mode":"lookat_xyz"}}}}"#,
        ),
        (
            "RP/particles/sparks.json",
            r#"{"format_version":"1.10.0","particle_effect":{"description":{"identifier":"demo:sparks","basic_render_parameters":{"material":"particles_alpha","texture":"textures/particle/particles"}},"components":{"minecraft:emitter_rate_instant":{"num_particles":"v.size"}}}}"#,
        ),
        (
            "BP/features/patch.json",
            r#"{"format_version":"1.13.0","minecraft:scatter_feature":{"description":{"identifier":"demo:patch"},"places_feature":"demo:other","iterations":3,"x":"v.count = 3; return v.count;","y":0,"z":"v.originx + v.count"}}"#,
        ),
        (
            "BP/features/other.json",
            r#"{"format_version":"1.13.0","minecraft:scatter_feature":{"description":{"identifier":"demo:other"},"places_feature":"demo:patch","iterations":1,"x":"v.count","y":0,"z":0}}"#,
        ),
        (
            "BP/items/bow.json",
            r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:bow"},"components":{}}}"#,
        ),
        (
            "RP/attachables/bow.json",
            r#"{"format_version":"1.10.0","minecraft:attachable":{"description":{"identifier":"demo:bow","animations":{"pull":"animation.demo.bow"},"scripts":{"pre_animation":["v.charge = c.owning_entity->v.charge;"],"animate":["pull"]}}}}"#,
        ),
        (
            "RP/animations/bow.animation.json",
            r#"{"format_version":"1.8.0","animations":{"animation.demo.bow":{"bones":{"string":{"position":[0,"v.charge",0]}}}}}"#,
        ),
        (
            "RP/entity/player.entity.json",
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"minecraft:player","scripts":{"pre_animation":["v.charge = q.is_using_item;"],"variables":{"Variable.Charge":"public"}}}}}"#,
        ),
        (
            "RP/entity/zombie.entity.json",
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"minecraft:zombie","scripts":{"pre_animation":["v.charge = 1;"],"variables":{"v.charge":"public"}}}}}"#,
        ),
        (
            "RP/entity/husk.entity.json",
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"minecraft:husk","scripts":{"pre_animation":["v.charge = 4;"],"variables":{"variable.charge":"private"}}}}}"#,
        ),
    ];

    fn source(path: &str) -> &'static str {
        FILES
            .iter()
            .find(|(file, _)| path.ends_with(file))
            .map(|(_, source)| *source)
            .unwrap()
    }

    fn analysis(path: &str) -> (Analysis, String) {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(crate::WorkspaceSnapshot {
                root_uri: "file:///project".into(),
                config_source:
                    r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#.into(),
                revision: 1,
                files: FILES
                    .iter()
                    .map(|(path, source)| crate::WorkspaceFileEntry {
                        bytes: None,
                        path: (*path).into(),
                        source: (*source).into(),
                    })
                    .collect(),
            })
            .unwrap();
        let uri = format!("file:///project/{path}");
        analysis.open_document(uri.clone(), "json".into(), 1, source(path).into(), false);
        (analysis, uri)
    }

    fn at(uri: &str, offset: usize) -> TextDocumentPositionParams {
        TextDocumentPositionParams {
            text_document: TextDocumentIdentifier {
                uri: uri.parse().unwrap(),
            },
            position: Position::new(0, offset as u32),
        }
    }

    #[test]
    fn standalone_particle_rename_rejects_engine_variables() {
        let uri = "file:///loose/RP/particles/smoke.json";
        let text = source(uri);
        let mut analysis = Analysis::try_new().unwrap();
        analysis.open_document(uri.into(), "json".into(), 1, text.into(), false);
        let offset = text.find("particle_age").unwrap() + 1;
        assert!(analysis
            .prepare_rename(at(uri, text.find("v.wobble").unwrap() + 3))
            .is_some());
        assert!(analysis.prepare_rename(at(uri, offset)).is_none());
        assert!(analysis
            .rename_document_symbol(analysis.document(uri).unwrap(), offset, "age", false)
            .is_none());
    }

    #[test]
    fn particle_rename_updates_escaped_curve_keys() {
        let path = "RP/particles/smoke.json";
        let text = source(path).replace("variable.wobble", r"variable.\u0077obble");
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(crate::WorkspaceSnapshot {
                root_uri: "file:///project".into(),
                config_source: r#"{"name":"test","packs":{"resourcePack":"RP"}}"#.into(),
                revision: 1,
                files: vec![crate::WorkspaceFileEntry {
                    path: path.into(),
                    source: text.clone().into(),
                    bytes: None,
                }],
            })
            .unwrap();
        let uri = format!("file:///project/{path}");
        let offset = text.find("v.wobble").unwrap() as u32 + 3;
        analysis.open_document(uri.clone(), "json".into(), 1, text.clone(), false);
        let edit = analysis.rename(lsp_types::RenameParams {
            text_document_position: at(&uri, offset as usize),
            new_name: "speed".into(),
            work_done_progress_params: Default::default(),
        });
        let edits = edit
            .unwrap()
            .changes
            .unwrap()
            .remove(&uri.parse::<lsp_types::Uri>().unwrap())
            .unwrap();
        assert_eq!(edits.len(), 2);
        assert!(edits.iter().any(|edit| &text
            [edit.range.start.character as usize..edit.range.end.character as usize]
            == r"\u0077obble"));
    }

    /// `(path, text)` of each location, sorted.
    fn texts(locations: &[Location]) -> Vec<(String, String)> {
        let mut texts: Vec<_> = locations
            .iter()
            .map(|location| {
                let path = location.uri.as_str()["file:///project/".len()..].to_owned();
                let range = location.range;
                let start = range.start.character as usize;
                let text = &source(&path)[start..range.end.character as usize];
                (path, text.to_owned())
            })
            .collect();
        texts.sort();
        texts
    }

    /// The references of the variable at the first `needle` of `path`
    /// (the cursor inside its name), with declarations.
    fn references(path: &str, needle: &str) -> Vec<(String, String)> {
        let (analysis, uri) = analysis(path);
        let offset = source(path).find(needle).unwrap() + needle.len() - 1;
        texts(&analysis.references(ReferenceParams {
            text_document_position: at(&uri, offset),
            work_done_progress_params: Default::default(),
            partial_result_params: Default::default(),
            context: ReferenceContext {
                include_declaration: true,
            },
        }))
    }

    fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
        let mut items: Vec<_> = items
            .iter()
            .map(|(path, text)| ((*path).to_owned(), (*text).to_owned()))
            .collect();
        items.sort();
        items
    }

    #[test]
    fn an_emitter_s_variables_are_its_effect_s_and_its_startup_script_s() {
        let smoke = "RP/particles/smoke.json";
        let script = "RP/animations/demo.animation.json";
        // Not the entity's own `v.size`, not the other effect's.
        assert_eq!(
            references(smoke, "v.size"),
            pairs(&[
                (smoke, "size"),
                (smoke, "size"),
                (smoke, "size"),
                (script, "size"),
            ])
        );
        // From the script that starts an effect: the entity's effects.
        assert_eq!(
            references(script, "v.size"),
            pairs(&[
                (script, "size"),
                (smoke, "size"),
                (smoke, "size"),
                (smoke, "size"),
                ("RP/particles/sparks.json", "size"),
            ])
        );
        // A curve's key defines its variable.
        let (analysis, uri) = analysis(smoke);
        let read = source(smoke).find("v.wobble").unwrap() + 3;
        let Some(GotoDefinitionResponse::Array(definitions)) =
            analysis.definition(GotoDefinitionParams {
                text_document_position_params: at(&uri, read),
                work_done_progress_params: Default::default(),
                partial_result_params: Default::default(),
            })
        else {
            panic!("no definitions");
        };
        assert_eq!(texts(&definitions), pairs(&[(smoke, "wobble")]));
        // The engine's variables keep their names.
        let rename = |needle: &str, new_name: &str| {
            let offset = source(smoke).find(needle).unwrap() + 3;
            analysis.rename(RenameParams {
                text_document_position: at(&uri, offset),
                new_name: new_name.into(),
                work_done_progress_params: Default::default(),
            })
        };
        assert!(rename("v.particle_age", "age").is_none());
        assert!(rename("v.size", "particle_age").is_none());
        assert!(rename("v.size", "scale").is_some());
        let offset = source(smoke).find("v.particle_age").unwrap() + 3;
        assert!(analysis.prepare_rename(at(&uri, offset)).is_none());
        // Nor from the script, where the game sets none but the effects it
        // starts have them.
        let (analysis, uri) = self::analysis(script);
        let offset = source(script).find("v.size").unwrap() + 3;
        let rename = |new_name: &str| {
            analysis.rename(RenameParams {
                text_document_position: at(&uri, offset),
                new_name: new_name.into(),
                work_done_progress_params: Default::default(),
            })
        };
        assert!(rename("particle_age").is_none());
        assert!(rename("scale").is_some());
    }

    #[test]
    fn a_rename_reaches_every_emitter_a_shared_script_starts() {
        // The script writes `v.size` for the effects of its features, so a
        // rename from one effect also renames the other's.
        let sparks = "RP/particles/sparks.json";
        let (analysis, uri) = analysis(sparks);
        let offset = source(sparks).find("v.size").unwrap() + 3;
        let edit = analysis
            .rename(RenameParams {
                text_document_position: at(&uri, offset),
                new_name: "scale".into(),
                work_done_progress_params: Default::default(),
            })
            .unwrap();
        let mut edits: Vec<_> = edit
            .changes
            .unwrap()
            .into_iter()
            .map(|(uri, edits)| {
                let path = uri.as_str()["file:///project/".len()..].to_owned();
                (path, edits.len())
            })
            .collect();
        edits.sort();
        assert_eq!(
            edits,
            [
                ("RP/animations/demo.animation.json".to_owned(), 1),
                ("RP/particles/smoke.json".to_owned(), 3),
                (sparks.to_owned(), 1),
            ]
        );
    }

    #[test]
    fn a_feature_s_variables_are_its_own() {
        let patch = "BP/features/patch.json";
        assert_eq!(
            references(patch, "v.count"),
            pairs(&[(patch, "count"), (patch, "count"), (patch, "count")])
        );
    }

    #[test]
    fn an_attachable_s_variables_are_its_own() {
        let attachable = "RP/attachables/bow.json";
        let animation = "RP/animations/bow.animation.json";
        // `c.owning_entity->v.charge` is the wearer's, not the attachable's.
        assert_eq!(
            references(attachable, "v.charge"),
            pairs(&[(attachable, "charge"), (animation, "charge")])
        );
    }

    #[test]
    fn an_attachable_reads_the_public_variables_of_the_entities_declaring_them() {
        let attachable = "RP/attachables/bow.json";
        let player = "RP/entity/player.entity.json";
        let zombie = "RP/entity/zombie.entity.json";
        // The wearer's variable: each entity declaring it public, its
        // declaration and the attachables reading it. A husk declaring it
        // private is no wearer.
        let wearer = pairs(&[
            (player, "Charge"),
            (player, "charge"),
            (zombie, "charge"),
            (zombie, "charge"),
            (attachable, "charge"),
        ]);
        assert_eq!(references(attachable, "->v.charge"), wearer);
        // From one declarer, the reads, and not the other's own strings.
        assert_eq!(
            references(player, "v.charge"),
            pairs(&[
                (player, "Charge"),
                (player, "charge"),
                (attachable, "charge"),
            ])
        );
        // Its definitions are the entity's writes.
        let (analysis, uri) = analysis(attachable);
        let read = source(attachable).find("->v.charge").unwrap() + 4;
        let Some(GotoDefinitionResponse::Array(definitions)) =
            analysis.definition(GotoDefinitionParams {
                text_document_position_params: at(&uri, read),
                work_done_progress_params: Default::default(),
                partial_result_params: Default::default(),
            })
        else {
            panic!("no definitions");
        };
        assert_eq!(
            texts(&definitions),
            pairs(&[(player, "charge"), (zombie, "charge")])
        );
        // A rename keeps the declaration and the reads in step, and leaves
        // the attachable's own variable alone.
        let edit = analysis
            .rename(RenameParams {
                text_document_position: at(&uri, read),
                new_name: "power".into(),
                work_done_progress_params: Default::default(),
            })
            .expect("a rename");
        let mut renamed: Vec<_> = edit
            .changes
            .unwrap()
            .into_iter()
            .flat_map(|(uri, edits)| {
                let path = uri.as_str()["file:///project/".len()..].to_owned();
                edits.into_iter().map(move |edit| {
                    let start = edit.range.start.character as usize;
                    let end = edit.range.end.character as usize;
                    (path.clone(), source(&path)[start..end].to_owned())
                })
            })
            .collect();
        renamed.sort();
        assert_eq!(renamed, wearer);
        // From one declarer too, so the other keeps the attachable's reads.
        let (analysis, uri) = self::analysis(zombie);
        let write = source(zombie).find("v.charge").unwrap() + 3;
        let edit = analysis
            .rename(RenameParams {
                text_document_position: at(&uri, write),
                new_name: "power".into(),
                work_done_progress_params: Default::default(),
            })
            .expect("a rename");
        let edits: usize = edit.changes.unwrap().values().map(Vec::len).sum();
        assert_eq!(edits, wearer.len());
    }
}

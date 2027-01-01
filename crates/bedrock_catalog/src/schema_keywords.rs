//! Declarative Salp schema extensions over immutable semantic project inputs.
//!
//! There are no generated schema documents or executable schema scripts.
//! Immutable authored schemas are projected on demand for completion and the
//! standard validator. Both projections query the same immutable reference snapshot.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
static NEXT_CONTEXT_ID: AtomicU64 = AtomicU64::new(1);

/// Validation-only keyword that replaces a checked reference's `enum`. Its
/// value is the [`IndexQuery`]; the validator reads the context's shared value
/// list instead of embedding a copy of every project identifier per schema node.
pub(crate) const REFERENCE_SET_KEYWORD: &str = "x-salp-reference-set";
/// Marks a string completion source whose values editor features read from
/// the context, so projections never copy them into an `enum`.
pub(crate) const COMPLETION_SET_KEYWORD: &str = "x-salp-completion-set";
/// Marks a schema for something Minecraft no longer accepts: any value fails.
/// A sibling `deprecationMessage` names the replacement.
pub(crate) const REMOVED_KEYWORD: &str = "x-salp-removed";
/// The lightning-cache key of the names a definition inherits from.
pub const PARENT_KEY: &str = "parentIdentifier";

use salp_json::{JsonPathSegment, JsonRead};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::{BedrockProjectSettings, BedrockSchemaError, PackRoots};
use crate::{Names, SchemaDocumentReferences, SchemaReferenceSource};

/// One answer the semantic context gave while a schema was projected. A result
/// derived from projections stays valid in another context that gives the same
/// answers, so caches can outlive context changes such as an edit.
#[derive(Debug, Clone)]
pub(crate) struct ContextRead {
    /// The serialized question, which identifies a read for deduplication.
    key: Arc<str>,
    read: Read,
}

/// The key of every [`Read::FormatVersion`].
pub(crate) const FORMAT_VERSION: &str = "formatVersion";

impl ContextRead {
    pub(crate) fn key(&self) -> &str {
        &self.key
    }
}

#[derive(Debug, Clone)]
enum Read {
    References(Box<IndexQuery>, Names),
    /// The files that define the names of a query, which descriptions show.
    ReferencePaths(Box<IndexQuery>, Names),
    /// A read of a reference to files in a pack, with the inventory and roots
    /// that alone decide it. They outlive most edits, so that comparing them
    /// saves listing every file again.
    InPack(Box<(Read, PackRoots)>, Arc<BTreeSet<String>>),
    /// The files a string completion source lists.
    CompletionSet(CompletionSource, Names),
    Completion(CompletionSource, Arc<Value>),
    /// The active document's parsed `format_version`, which a traversal
    /// compared with an `x-salp-requires` `formatVersion` bound.
    FormatVersion(DocumentVersion),
    /// The limits the active document declares beside its names of a kind and
    /// key.
    ValueSchemas(Box<(String, String)>, Option<Arc<BTreeMap<String, Value>>>),
    /// Whether the active document is of this kind.
    DocumentKind(Box<str>, bool),
    /// Generated values (UUIDs) are never reusable.
    Volatile,
}

thread_local! {
    static RECORDERS: std::cell::RefCell<Vec<Vec<ContextRead>>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Whether any `recording_reads` frame is active on this thread.
#[inline]
pub(crate) fn is_recording_reads() -> bool {
    RECORDERS.with(|recorders| !recorders.borrow().is_empty())
}

/// Note a read for every enclosing recording, including replayed cache hits.
pub(crate) fn record_reads(reads: &[ContextRead]) {
    if reads.is_empty() {
        return;
    }
    RECORDERS.with(|recorders| {
        for frame in recorders.borrow_mut().iter_mut() {
            frame.extend_from_slice(reads);
        }
    });
}

/// Run `f` and return every context read it made, directly or through caches.
pub(crate) fn recording_reads<T>(f: impl FnOnce() -> T) -> (T, Vec<ContextRead>) {
    // Pop this frame even if projection unwinds.
    struct Frame;
    impl Drop for Frame {
        fn drop(&mut self) {
            RECORDERS.with(|recorders| recorders.borrow_mut().pop());
        }
    }
    RECORDERS.with(|recorders| recorders.borrow_mut().push(Vec::new()));
    let frame = Frame;
    let value = f();
    let mut reads =
        RECORDERS.with(|recorders| std::mem::take(recorders.borrow_mut().last_mut().unwrap()));
    drop(frame);
    // Replayed cache hits repeat the same questions; one answer per question suffices.
    let mut seen = BTreeSet::new();
    reads.retain(|read| seen.insert(Arc::clone(&read.key)));
    (value, reads)
}

/// The value lists of one schema reference, for contexts with the same base
/// that give the same answers. It keeps its catalog's sources alive, so their
/// address stays unique.
#[derive(Debug, Clone)]
struct SchemaValues {
    catalog: Arc<dyn std::any::Any + Send + Sync>,
    reference: Box<str>,
    base: ProjectionBase,
    /// The [`BedrockSchemaContext::data`] `reads` were last checked for.
    data: (u64, u64),
    reads: Arc<[ContextRead]>,
    values: crate::SchemaReferenceValues,
}

/// Names worked out from the project's, which they follow: they stay as they
/// are while none of the tables they read changed.
#[derive(Debug, Clone)]
struct Derived {
    /// The [`BedrockSchemaContext::data`] `epochs` were last checked for.
    data: u64,
    /// See [`BedrockSchemaContext::epochs`].
    epochs: Box<[u64]>,
    names: Names,
}

/// By serialized query.
type DerivedNames = Arc<RwLock<BTreeMap<String, Derived>>>;

/// Queries for what a file names, such as an owner being typed, add up. Past
/// this many, those the last revision did not ask are dropped.
const MANY_DERIVED: usize = 256;

/// What projection reads from a context directly rather than through a
/// recorded query. Results projected under one base are reusable under an
/// equal one; settings compare by identity first.
/// Settings compare by an interned id, so checking a cached record's base
/// compares integers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ProjectionBase {
    indexed: bool,
    unbuilt: UnbuiltSources,
    build: BuildState,
    template: bool,
    active: bool,
    settings: u32,
}

/// Distinct project settings seen recently, with their ids, least recently
/// used first. Equal settings get one id while they stay listed; ids are
/// never reused, so an evicted entry only costs cached results a miss.
static SETTINGS: std::sync::LazyLock<Mutex<InternedSettings>> =
    std::sync::LazyLock::new(Default::default);
/// The last id given, and the listed settings with theirs.
type InternedSettings = (u32, Vec<(u32, Arc<BedrockProjectSettings>)>);
const MAX_INTERNED_SETTINGS: usize = 16;

const DEFAULT_SETTINGS_ID: u32 = 0;

fn settings_id(settings: &Arc<BedrockProjectSettings>) -> u32 {
    if **settings == BedrockProjectSettings::default() {
        return DEFAULT_SETTINGS_ID;
    }
    let mut interned = SETTINGS.lock().unwrap();
    let (next, list) = &mut *interned;
    if let Some(at) = list
        .iter()
        .rposition(|(_, known)| Arc::ptr_eq(known, settings) || **known == **settings)
    {
        let entry = list.remove(at);
        let id = entry.0;
        list.push(entry);
        return id;
    }
    *next += 1;
    let id = *next;
    if list.len() == MAX_INTERNED_SETTINGS {
        list.remove(0);
    }
    list.push((id, Arc::clone(settings)));
    id
}

/// The active document's path and `format_version`. Indexed names and their
/// constraints come from the file's lightning entry, not from copied JSON
/// subtrees.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ActiveDocument {
    pub(crate) path: String,
}

/// A place in the active document, which says whose names fit there.
#[derive(Debug, Clone, Default)]
pub(crate) struct Place {
    /// The member of the file's top-level object it is below.
    definition: Option<String>,
    /// The string members of each object around it, from the root down. Those
    /// of its `description` are there as `description/identifier`.
    around: Vec<Vec<(String, String)>>,
}

impl Place {
    /// The value at `path` of `instance`, or the object whose keys are asked.
    pub(crate) fn of<'v, I: JsonRead<'v>>(path: &[JsonPathSegment], instance: Option<I>) -> Self {
        let mut node = instance;
        let around = path
            .iter()
            .map(|segment| {
                let mut strings = Vec::new();
                for (name, value) in node.into_iter().flat_map(JsonRead::entries) {
                    if let Some(text) = value.as_str() {
                        strings.push((name.to_owned(), text.to_owned()));
                    }
                    if name == "description" {
                        for (inner, value) in value.entries() {
                            if let Some(text) = value.as_str() {
                                strings.push((format!("{name}/{inner}"), text.to_owned()));
                            }
                        }
                    }
                }
                node = node.and_then(|node| match segment {
                    JsonPathSegment::Property(name) => node.get(name),
                    JsonPathSegment::ArrayIndex(index) => node.at(*index),
                });
                strings
            })
            .collect();
        Self {
            definition: path.get(1).and_then(|segment| match segment {
                JsonPathSegment::Property(name) => Some(name.clone()),
                JsonPathSegment::ArrayIndex(_) => None,
            }),
            around,
        }
    }

    /// Whose names `query` asks for here.
    fn owner(&self, query: &IndexQuery) -> Option<&str> {
        if query.used_by.is_some() {
            return self.definition.as_deref();
        }
        let (up, field) = query.owner.as_deref()?.split_once('/')?;
        let depth = self.around.len().checked_sub(up.parse().ok()?)?;
        let (_, owner) = self
            .around
            .get(depth)?
            .iter()
            .find(|(name, _)| name == field)?;
        Some(owner)
    }
}

/// The project's files that use a definition, such as the entities that run an
/// animation, and where each has the names of one query.
pub(crate) struct DefinitionUsers {
    users: BTreeMap<String, DefinitionUser>,
    /// The project files that have each name.
    names: Names,
    prefix: String,
    outside: OutsideNames,
}

#[derive(Default)]
struct DefinitionUser {
    /// The project files whose names are this user's.
    files: Vec<String>,
    /// Those it has from vanilla's definitions.
    vanilla: Vec<String>,
}

impl DefinitionUsers {
    /// The identifiers of the users that don't have `text`, sorted.
    pub(crate) fn lacking(&self, text: &str) -> Vec<&str> {
        if self.outside.contains(text) {
            return Vec::new();
        }
        let name = text.strip_prefix(&self.prefix).unwrap_or(text);
        let named: BTreeSet<&str> = self.names.paths(name).collect();
        self.users
            .iter()
            .filter(|(_, user)| {
                !user.files.iter().any(|file| named.contains(file.as_str()))
                    && !user.vanilla.iter().any(|known| known == name)
            })
            .map(|(identifier, _)| identifier.as_str())
            .collect()
    }
}

#[derive(Debug, Clone, Default)]
pub struct BedrockSchemaContext {
    pub(crate) id: u64,
    pub(crate) indexed: bool,
    pub(crate) unbuilt: UnbuiltSources,
    pub(crate) build: BuildState,
    /// The active document is a template no build output holds: what extends
    /// it defines the names it leaves out.
    pub(crate) template: bool,
    pub(crate) settings: Arc<BedrockProjectSettings>,
    /// Interned ID of [`Self::settings`], computed once per project snapshot so
    /// per-file contexts never contend on the global `SETTINGS` mutex.
    settings_id: u32,
    /// The project inventory's paths, shared because every active-document
    /// context repeats them.
    pub(crate) files: Arc<BTreeSet<String>>,
    pub(crate) roots: PackRoots,
    pub(crate) references: Option<Arc<dyn SchemaReferenceSource>>,
    /// Shared with the project index snapshot; active-document contexts must
    /// not clone the whole custom-component map.
    pub(crate) custom_components: Arc<BTreeMap<String, BTreeSet<String>>>,
    pub(crate) active: Option<Arc<ActiveDocument>>,
    /// The active document's parsed `format_version`, which
    /// `x-salp-requires` `formatVersion` bounds are checked against.
    /// Projection never reads it.
    document_version: DocumentVersion,
    pub(crate) active_entry: Option<Arc<SchemaDocumentReferences>>,
    /// Where suggestions are asked for, when names there have an owner.
    pub(crate) place: Option<Arc<Place>>,
    /// Which revision of the project's names `references` is.
    data: u64,
    // The rest is shared with the contexts of every active document and of
    // later revisions, each of which checks what it reads.
    queries: DerivedNames,
    /// The files each path reference lists. They are the same for every active
    /// document, and the first one to ask reads the inventory for all.
    path_values: FileLists,
    /// The file behind each value of [`Self::path_values`], shared alike.
    path_sources: FileLists,
    /// Defining paths this context narrowed or renamed.
    sources: DerivedNames,
    completions: Arc<RwLock<BTreeMap<String, Arc<Value>>>>,
    schema_values: Arc<RwLock<Vec<SchemaValues>>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndexQuery {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<Provider>,
    #[serde(default, skip_serializing_if = "is_project")]
    pub scope: QueryScope,
    #[serde(default, skip_serializing_if = "is_values")]
    pub output: QueryOutput,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform: Option<ValueTransform>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<ReferenceCheck>,
    /// The `salp.check.definedElsewhere` list that holds such names from outside the project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declare: Option<String>,
    /// Where the file says whose name this is: `2/into` is the `into` of the
    /// object two levels up. Only names of the files of [`Self::kind`] with
    /// that `identifier` count, and an owner Salp doesn't know may have any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// Who has the name when this file says so by what uses its definitions,
    /// such as the client entities that run an animation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_by: Option<UsedBy>,
    /// The identifier [`Self::owner`] led to, or the definition
    /// [`Self::used_by`] looks up the users of; no schema sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
    /// Asks which users of [`Self::owned_by`] lack this name instead; no
    /// schema sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lacking: Option<String>,
    /// Open the project file this string names. `kind` and `key` stay empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<ReferencePath>,
    /// Lightning-cache key of this value. References and rename group it with
    /// `kind`/`key`; it does not change the lookup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_key: Option<String>,
}

/// The files that use the definition a value is in: the member of the file's
/// top-level object the value is below, `animations/<name>/…`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsedBy {
    pub kinds: Vec<String>,
    /// Lightning-cache key of the definitions those files use.
    pub key: String,
    /// Lightning-cache key by which they name the files that have the values,
    /// when they don't have them themselves: a client entity's geometries have
    /// its locators.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ReferencePathBase {
    #[default]
    Pack,
    /// Use transformer syntax: dot-relative paths start at the document.
    Document,
}

/// A project file named by a string, resolved from a pack root.
///
/// Like a lightning `kind`/`key` reference, a path reference both lists
/// completion values (from `directory`) and opens the file a value names.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReferencePath {
    #[serde(default, skip_serializing_if = "is_pack_reference_base")]
    pub base: ReferencePathBase,
    /// Pack to search. Omit to search every configured pack root (language
    /// catalogs); a set pack matches `x-salp-completion` files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pack: Option<String>,
    /// Pack directory whose files become completion values, and — when
    /// [`Self::output`] is [`FileOutput::Relative`] — the prefix joined onto
    /// the authored value before resolve (`functions` + `demo/start`).
    #[serde(default)]
    pub directory: String,
    /// Tried, in order, when the string has no extension. Each starts with `.`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extensions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback: Option<String>,
    /// Drop the file extension from completion values (`demo/start` vs
    /// `demo/start.mcfunction`). Defaults to false, matching `x-salp-completion`.
    #[serde(default, rename = "stripExtension")]
    pub strip_extension: bool,
    /// Shape of authored values. Defaults to [`FileOutput::Relative`].
    #[serde(default)]
    pub output: FileOutput,
}

impl ReferencePath {
    /// `text` with an extension where the listed values have none, or without
    /// the one they lack.
    pub(crate) fn respelled(&self, text: &str) -> Vec<String> {
        let mut extensions = self.extensions.iter();
        if self.strip_extension {
            extensions
                .find_map(|extension| strip_suffix_ignore_case(text, extension))
                .map(str::to_owned)
                .into_iter()
                .collect()
        } else {
            extensions
                .map(|extension| format!("{text}{extension}"))
                .collect()
        }
    }
}

fn is_pack_reference_base(base: &ReferencePathBase) -> bool {
    *base == ReferencePathBase::Pack
}

/// The key a reference read is recorded under: `q` and the serialized
/// query, whose remainder keys the context's value cache.
pub(crate) fn query_key(query: &IndexQuery) -> Arc<str> {
    format!(
        "q{}",
        serde_json::to_string(query).expect("typed query serializes")
    )
    .into()
}

/// Whether a path reference lists file stems as object keys, which validation
/// does not check.
fn names_property_files(query: &IndexQuery) -> bool {
    query
        .path
        .as_ref()
        .is_some_and(|path| matches!(path.output, FileOutput::Properties))
}

/// Sources whose content only a build turns into Bedrock files. The index does
/// not read them, so a name missing from it may be defined in one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct UnbuiltSources {
    /// Scripts that write any number of files, anywhere in the project.
    generators: bool,
    yaml: bool,
    /// Blockbench projects, which hold geometry, animations and textures.
    models: bool,
}

/// Whether the project's files are what a build makes of them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum BuildState {
    /// No build is known to match the files, as while someone is typing.
    #[default]
    Unknown,
    /// The project does not build, so a name a build may add can be missing.
    Failed,
    /// The files hold every output of the build: a missing name is missing.
    Complete,
}

/// The names of one kind that something outside the project defines.
#[derive(Debug, Clone)]
pub(crate) struct OutsideNames {
    settings: Arc<BedrockProjectSettings>,
    pub(crate) list: Option<String>,
    prefix: String,
    /// The kind is [`ReferenceCheck::Declared`].
    pub(crate) unseen: bool,
}

impl OutsideNames {
    pub(crate) fn contains(&self, text: &str) -> bool {
        let name = text.strip_prefix(&*self.prefix).unwrap_or(text);
        (self.unseen && name.starts_with("minecraft:"))
            || self
                .list
                .as_ref()
                .and_then(|list| self.settings.declared.get(list))
                .is_some_and(|patterns| {
                    patterns
                        .iter()
                        .any(|pattern| salp_project_config::keep::glob_matches(pattern, name))
                })
    }
}

/// Whether only a build turns the file at `path` into Bedrock files, so that
/// the index doesn't read what it defines.
pub fn is_unbuilt_source(path: &str) -> bool {
    let mut found = UnbuiltSources::default();
    found.note(path);
    found != UnbuiltSources::default()
}

impl UnbuiltSources {
    fn among(files: &BTreeSet<String>) -> Self {
        let mut found = Self::default();
        for path in files {
            found.note(path);
        }
        found
    }

    fn note(&mut self, path: &str) {
        // A project context visits every path. Reject common pack files
        // (.json, .mcfunction, .png, ...) before looking for a separator.
        match path.as_bytes().last() {
            Some(b's') => {
                self.generators |= [".gen.js", ".gen.mjs", ".gen.ts", ".gen.mts"]
                    .iter()
                    .any(|suffix| path.ends_with(suffix))
            }
            Some(b'l' | b'L') => {
                self.models |= path.ends_with(".bbmodel");
                self.yaml |= path.rsplit_once('.').is_some_and(|(_, ext)| is_yaml(ext));
            }
            _ => {}
        }
    }

    /// Whether one of them may define names of `kind`.
    fn may_define(self, kind: &str) -> bool {
        self.generators
            || self.yaml
            || (self.models && matches!(kind, "geometry" | "clientAnimation"))
    }

    /// Whether one of them may write a file `path` names. YAML files keep
    /// their names, so the index lists those.
    fn may_write(self, path: &ReferencePath) -> bool {
        self.generators || (self.models && path_in_directory(&path.directory, "textures"))
    }
}

fn strip_suffix_ignore_case<'a>(text: &'a str, suffix: &str) -> Option<&'a str> {
    let (stem, end) = text.split_at_checked(text.len().checked_sub(suffix.len())?)?;
    end.eq_ignore_ascii_case(suffix).then_some(stem)
}

fn is_yaml(extension: &str) -> bool {
    extension.eq_ignore_ascii_case("yaml") || extension.eq_ignore_ascii_case("yml")
}

/// Cache key an index sets on files a build may add names to, per
/// [`is_transformed`].
pub const TRANSFORMED_KEY: &str = "$transformed";

// A completion checks the entire buffer, usually with no '$' anywhere.
// Search for that byte first, and inspect only candidates after a quote.
fn dollar_names(source: &str) -> impl Iterator<Item = &str> {
    memchr::memchr_iter(b'$', source.as_bytes())
        .filter(|&i| i > 0 && source.as_bytes()[i - 1] == b'"')
        .map(|i| &source[i..])
}

/// Whether a build may add members to the JSON in `source`: it has transformer
/// statements (`@extend`), or a member a plugin replaces (`$component:…`).
pub fn is_transformed(source: &str) -> bool {
    dollar_names(source).any(|name| !name.starts_with("$schema\""))
        || salp_json::parse_top_level_comment(source)
            .map_or(true, |statements| !statements.is_empty())
}

/// Detect directives in a revision without joining the document. Only
/// a quote immediately before a dollar and the schema exception can
/// straddle a boundary. Both are ASCII, so an invalid end offset cannot
/// be the end of the exception.
pub fn is_transformed_revision(source: &salp_revision::Revision) -> bool {
    if let Some(text) = source.contiguous() {
        return is_transformed(text);
    }
    let mut offset = 0;
    let mut quoted = false;
    let mut found = false;
    source.for_each_chunk(|chunk| {
        if found {
            return;
        }
        let bytes = chunk.as_bytes();
        for i in memchr::memchr_iter(b'$', bytes) {
            if !(if i == 0 { quoted } else { bytes[i - 1] == b'"' }) {
                continue;
            }
            let schema = "$schema\"";
            let at = offset + i;
            if !chunk[i..].starts_with(schema)
                && (bytes.len() - i >= schema.len()
                    || source.read(at..at + schema.len(), |s| s == schema) != Some(true))
            {
                found = true;
                return;
            }
        }
        quoted = bytes.last() == Some(&b'"');
        offset += bytes.len();
    });
    found
        || salp_json::parse_revision_comment(source)
            .map_or(true, |statements| !statements.is_empty())
}

/// [`is_transformed`] for JSON UI, where `$name` members are variables: only
/// statements and members a plugin can replace (`$component:…`) count.
pub fn is_transformed_ui(source: &str) -> bool {
    dollar_names(source).any(|name| {
        let name = name.split('"').next().unwrap_or_default();
        name.contains(':') || name == "$component_definition"
    }) || salp_json::parse_top_level_comment(source)
        .map_or(true, |statements| !statements.is_empty())
}

#[test]
fn split_directives_match_contiguous_detection() {
    for input in [
        " // salp-ignore-file a/b\r\n/* @import(./雪) */ {}",
        "/* salp-ignore-file a/b */\r\n/* @omit */ {}",
        "/* @import(",
        r#"{"$schema":"é","雪":"😀$name"}"#,
        r#"{"$schema":"é","$name":"😀"}"#,
        r#"{"$schem雪":"é"}"#,
    ] {
        let text = format!("{input}{}", " ".repeat(8192));
        let original = salp_revision::Revision::from(text.as_str());
        for (at, ch) in input.char_indices() {
            let split = original
                .replace(at..at + ch.len_utf8(), &ch.to_string())
                .unwrap();
            assert_eq!(
                is_transformed_revision(&split),
                is_transformed(&text),
                "{input} at {at}"
            );
            assert!(split.contiguous().is_none());
        }
    }
}

#[test]
fn dollar_candidates_preserve_schema_and_ui_rules() {
    for (text, transformed, ui) in [
        (r#"{"$schema":"é","$schema":"雪"}"#, false, false),
        (r#"{"雪":"a$b"}"#, false, false),
        (r#"{"$schemaExtra":true}"#, true, false),
        (r#"{"$label":"text"}"#, true, false),
        (r#"{"$schema":"a","$component:demo":{}}"#, true, true),
        (r#"{"$component_definition":{}}"#, true, true),
    ] {
        assert_eq!(is_transformed(text), transformed, "{text}");
        assert_eq!(is_transformed_ui(text), ui, "{text}");
    }
}

/// `relative` below its subpack (`subpacks/<name>/…`), which mirrors its pack.
fn within_subpack(relative: &str) -> Option<&str> {
    let (_, path) = relative.strip_prefix("subpacks/")?.split_once('/')?;
    Some(path)
}

/// The name a build writes the source file `name` under: `.jsonc` becomes
/// `.json`, and YAML gains `.json`.
fn built_file_name(name: &str) -> Cow<'_, str> {
    match name.rsplit_once('.') {
        Some((stem, "jsonc")) => format!("{stem}.json").into(),
        Some((_, extension)) if is_yaml(extension) => format!("{name}.json").into(),
        _ => name.into(),
    }
}

pub(crate) fn reference_query_is_navigable(query: &IndexQuery) -> bool {
    query.path.is_some()
        || query.provider.is_some()
        || (!query.kind.is_empty() && !query.key.is_empty())
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum QueryScope {
    #[default]
    Project,
    Document,
    /// The `texts` directory beside the active file.
    Pack,
    /// Files under the resource pack root.
    ResourcePack,
    /// Files under the behavior pack root.
    BehaviorPack,
    /// Files under the skin pack root.
    SkinPack,
    /// Files under the world template root.
    WorldTemplate,
}

impl QueryScope {
    /// The pack a scope names, when it selects one pack's files.
    pub fn pack_type(self) -> Option<&'static str> {
        match self {
            Self::ResourcePack => Some("resourcePack"),
            Self::BehaviorPack => Some("behaviorPack"),
            Self::SkinPack => Some("skinPack"),
            Self::WorldTemplate => Some("worldTemplate"),
            _ => None,
        }
    }
}

/// Root directory for `pack_type`. An unset root uses the vendored pack default.
pub fn pack_root(roots: &PackRoots, pack_type: &str) -> String {
    let configured = match pack_type {
        "behaviorPack" => roots.behavior_pack.as_deref(),
        "resourcePack" => roots.resource_pack.as_deref(),
        "skinPack" => roots.skin_pack.as_deref(),
        "worldTemplate" => roots.world_template.as_deref(),
        _ => None,
    };
    match configured {
        Some(root) => root.trim_matches('/').to_owned(),
        None => salp_bedrock_data::default_pack_path(pack_type)
            .ok()
            .flatten()
            .unwrap_or_default()
            .to_owned(),
    }
}

/// Pack root that bounds a pack-typed query. Resource pack scope stays on the
/// resource pack root (default `RP`): gameplay strings resolve there in game,
/// while behavior-pack `.lang` files only cover that pack's manifest text.
pub fn query_pack_directory(roots: &PackRoots, scope: QueryScope) -> Option<String> {
    scope
        .pack_type()
        .map(|pack_type| pack_root(roots, pack_type))
}

fn is_project(value: &QueryScope) -> bool {
    *value == QueryScope::Project
}

/// The `texts` directory beside `file`. `BP/manifest.json` yields `BP/texts`.
pub fn pack_texts_directory(file: &str) -> String {
    let file = file.replace('\\', "/");
    let file = file.trim_end_matches('/');
    match file.rsplit_once('/') {
        Some((parent, _)) if !parent.is_empty() => format!("{parent}/texts"),
        _ => "texts".into(),
    }
}

/// `path` is `directory` or a file inside it, on a path-segment boundary.
pub fn path_in_directory(path: &str, directory: &str) -> bool {
    let normalized;
    let path = if path.contains('\\') {
        normalized = path.replace('\\', "/");
        normalized.as_str()
    } else {
        path
    };
    let directory = directory.trim_matches('/');
    directory.is_empty()
        || path == directory
        || path
            .strip_prefix(directory)
            .is_some_and(|tail| tail.starts_with('/'))
}

/// Project path for a path-backed `x-salp-reference` value, when it names a
/// known file (or a fallback extension when none of the candidates exist).
pub fn resolve_reference_path_files(
    spec: &ReferencePath,
    value: &str,
    roots: &PackRoots,
    files: &BTreeSet<String>,
) -> Option<String> {
    resolve_reference_in_roots(spec, value, roots, files).or_else(|| {
        // Unscoped completion includes default roots too. Try them only
        // after every spelling and alias under the original pack roots.
        let defaults = PackRoots::default();
        if spec.pack.is_none() && roots != &defaults {
            resolve_reference_in_roots(spec, value, &defaults, files)
        } else {
            None
        }
    })
}

fn resolve_reference_in_roots(
    spec: &ReferencePath,
    value: &str,
    roots: &PackRoots,
    files: &BTreeSet<String>,
) -> Option<String> {
    if spec.output == FileOutput::StructureIdentifier {
        // Structure completions also offer a namespace and a short form
        // for the default namespace.
        let quoted = salp_json::decode_string_literal(value);
        let value = quoted.as_deref().unwrap_or(value);
        let alias;
        let (first, second) = match value.split_once(':') {
            Some((namespace, name)) if namespace.is_empty() || name.is_empty() => return None,
            Some((namespace, name)) => {
                alias = format!("{namespace}/{name}");
                let short = namespace == "mystructure" && !name.contains(['/', '\\']);
                (alias.as_str(), short.then_some(name))
            }
            None => {
                alias = format!("mystructure/{value}");
                (value, Some(alias.as_str()))
            }
        };
        // A suffix can be part of the name. Check all aliases using the
        // spelling offered by completion before trying the other spelling.
        let resolve = |spelling| {
            let lookup = |name| resolve_pack_file(spec, name, roots, files, spelling);
            lookup(first).or_else(|| second.and_then(lookup))
        };
        if spec
            .extensions
            .iter()
            .any(|extension| strip_suffix_ignore_case(value.trim(), extension).is_some())
        {
            return if spec.strip_extension {
                resolve(Spelling::Stem).or_else(|| resolve(Spelling::Exact))
            } else {
                resolve(Spelling::Exact).or_else(|| resolve(Spelling::Stem))
            };
        }
        return resolve(Spelling::Stem);
    }
    resolve_pack_file(spec, value, roots, files, Spelling::Auto)
}

#[derive(Clone, Copy)]
enum Spelling {
    Auto,
    Exact,
    Stem,
}

fn resolve_pack_file(
    spec: &ReferencePath,
    value: &str,
    roots: &PackRoots,
    files: &BTreeSet<String>,
    spelling: Spelling,
) -> Option<String> {
    let relative = authored_path_relative(spec, value)?;
    for pack in spec.pack_types() {
        // Prefer configured pack roots; fall back to BP/RP/… like file completion.
        let resolved = roots.resolve(pack, &relative).unwrap_or_else(|| {
            let root = pack_root(roots, pack);
            if root.is_empty() {
                relative.clone()
            } else {
                format!("{root}/{relative}")
            }
        });
        if spec.extensions.is_empty() {
            if files.contains(&resolved) {
                return Some(resolved);
            }
            continue;
        }
        if matches!(spelling, Spelling::Exact) {
            if let Some(file) = built_file_source(&resolved, &relative, files) {
                return Some(file);
            }
            continue;
        }
        let dotted = matches!(spelling, Spelling::Auto)
            && resolved
                .rsplit('/')
                .next()
                .is_some_and(|name| name.contains('.'));
        if dotted {
            if let Some(file) = built_file_source(&resolved, &relative, files) {
                return Some(file);
            }
        }
        for extension in &spec.extensions {
            let candidate = format!("{resolved}{extension}");
            let relative = format!("{relative}{extension}");
            if let Some(file) = built_file_source(&candidate, &relative, files) {
                return Some(file);
            }
        }
        // A missing fallback must not turn a stem into an exact filename.
        if dotted || (matches!(spelling, Spelling::Stem) && spec.fallback.is_none()) {
            continue;
        }
        let fallback = spec.fallback.as_deref().unwrap_or("");
        let candidate = format!("{resolved}{fallback}");
        if files.contains(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// The project file a build writes as `path`, which is `relative` in its pack:
/// the file itself, its `.jsonc` or YAML source, or the same in a subpack.
fn built_file_source(path: &str, relative: &str, files: &BTreeSet<String>) -> Option<String> {
    let authored = |path: &str| {
        if files.contains(path) {
            return Some(path.to_owned());
        }
        // The extension may be in another case (`goblin.PNG`).
        let (stem, extension) = path.rsplit_once('.')?;
        let dotted = format!("{stem}.");
        let recased = files
            .range(dotted.clone()..)
            .map_while(|file| Some((file, file.strip_prefix(&dotted)?)))
            .find(|(_, held)| held.eq_ignore_ascii_case(extension));
        if let Some((file, _)) = recased {
            return Some(file.clone());
        }
        let stem = path.strip_suffix(".json")?;
        let commented = format!("{stem}.jsonc");
        if files.contains(&commented) {
            return Some(commented);
        }
        let yaml = stem.rsplit_once('.').is_some_and(|(_, end)| is_yaml(end));
        (yaml && files.contains(stem)).then(|| stem.to_owned())
    };
    authored(path).or_else(|| {
        let root = path.strip_suffix(relative)?;
        let subpacks = format!("{root}subpacks/");
        let mut previous = "";
        files
            .range(subpacks.clone()..)
            .map_while(|file| file.strip_prefix(&subpacks))
            .filter_map(|file| file.split_once('/').map(|(name, _)| name))
            .filter(|name| std::mem::replace(&mut previous, name) != *name)
            .find_map(|name| authored(&format!("{subpacks}{name}/{relative}")))
    })
}

/// Pack-relative path for an authored path-reference value.
pub fn authored_path_relative(spec: &ReferencePath, value: &str) -> Option<String> {
    let relative = value.trim().replace('\\', "/");
    let relative = relative.trim_start_matches('/');
    if relative.is_empty() || relative.split('/').any(|part| part == "..") {
        return None;
    }
    let directory = spec.directory.trim_matches('/');
    Some(match spec.output {
        // Value is relative to `directory` (function names, property keys, …).
        FileOutput::Relative
        | FileOutput::Name
        | FileOutput::StructureIdentifier
        | FileOutput::Properties => {
            if directory.is_empty() {
                relative.to_owned()
            } else {
                format!("{directory}/{relative}")
            }
        }
        // Value already includes the directory (`loot_tables/…`, `textures/…`).
        FileOutput::PackRelative => relative.to_owned(),
    })
}

impl ReferencePath {
    fn matches_document_file(&self, path: &str) -> bool {
        path_in_directory(path, &self.directory)
            && (self.extensions.is_empty()
                || self
                    .extensions
                    .iter()
                    .any(|extension| path.ends_with(extension)))
    }

    /// File completion source that lists the same values this path reference
    /// accepts, so path refs complete without a parallel `x-salp-completion`.
    fn files_completion_source(&self) -> CompletionSource {
        CompletionSource::Files {
            pack: self.pack.clone(),
            directory: self.directory.clone(),
            extensions: self
                .extensions
                .iter()
                .map(|extension| extension.trim_start_matches('.').to_owned())
                .collect(),
            strip_extension: self.strip_extension,
            output: self.output,
        }
    }

    pub fn pack_types(&self) -> &[&str] {
        match self.pack.as_deref() {
            Some("behaviorPack") => &["behaviorPack"],
            Some("resourcePack") => &["resourcePack"],
            Some("skinPack") => &["skinPack"],
            Some("worldTemplate") => &["worldTemplate"],
            _ => &["behaviorPack", "resourcePack", "skinPack", "worldTemplate"],
        }
    }
}

/// Project-relative form of `active`. Open documents use absolute paths while
/// lightning entries stay project-relative, so the longest matching project
/// file or pack root wins. `files` are normalized project-relative paths, as
/// a project inventory holds them.
pub fn relative_project_path(active: &str, files: &BTreeSet<String>, roots: &PackRoots) -> String {
    let active = active.replace('\\', "/");
    let active = active.trim_end_matches('/');
    let mut best: Option<String> = None;
    let consider = |best: &mut Option<String>, candidate: String| {
        if candidate.is_empty() {
            return;
        }
        if best
            .as_ref()
            .is_none_or(|current| candidate.len() > current.len())
        {
            *best = Some(candidate);
        }
    };
    // The longest project file `active` ends with at a `/`: look its
    // suffixes up, longest first, instead of scanning every file.
    let trimmed = active.trim_start_matches('/');
    let file = std::iter::once(trimmed)
        .chain(
            trimmed
                .match_indices('/')
                .map(|(index, _)| &trimmed[index + 1..]),
        )
        .find(|suffix| !suffix.is_empty() && files.contains(*suffix));
    if let Some(file) = file {
        consider(&mut best, file.to_owned());
    }
    for root in [
        roots.behavior_pack.as_deref(),
        roots.resource_pack.as_deref(),
        roots.skin_pack.as_deref(),
        roots.world_template.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        let root = root.replace('\\', "/");
        let root = root.trim_matches('/');
        if root.is_empty() {
            continue;
        }
        if let Some(index) = directory_span(active, root) {
            consider(
                &mut best,
                active[index..].trim_start_matches('/').to_owned(),
            );
        }
    }
    best.unwrap_or_else(|| active.trim_start_matches('/').to_owned())
}

/// Byte index where `root` begins as a whole directory inside `path`.
fn directory_span(path: &str, root: &str) -> Option<usize> {
    if path == root || path.trim_start_matches('/') == root {
        return Some(path.len() - root.len());
    }
    let needle = format!("/{root}/");
    if let Some(index) = path.rfind(&needle) {
        return Some(index + 1);
    }
    let suffix = format!("/{root}");
    if path.ends_with(&suffix) {
        return Some(path.len() - root.len());
    }
    path.starts_with(&format!("{root}/")).then_some(0)
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum QueryOutput {
    #[default]
    Values,
    Properties,
}
fn is_values(value: &QueryOutput) -> bool {
    *value == QueryOutput::Values
}

/// LSP / editor label for a resolved reference target.
pub fn format_reference_source(label: &str, path: &str) -> String {
    crate::reference_presentation::format_identity_detail(label, path)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ValueTransform {
    ShortName,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ReferenceCheck {
    /// A name nothing defines is a mistake.
    Exists,
    /// Something Salp cannot see may define the name, so it is a warning.
    Declared,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "source", rename_all = "camelCase", deny_unknown_fields)]
enum CompletionSource {
    Files {
        #[serde(default)]
        pack: Option<String>,
        directory: String,
        extensions: Vec<String>,
        #[serde(default, rename = "stripExtension")]
        strip_extension: bool,
        #[serde(default)]
        output: FileOutput,
    },
    Template {
        parts: Vec<TemplatePart>,
        #[serde(default)]
        output: QueryOutput,
    },
    Uuid,
    FormatVersions,
    Provider {
        provider: Provider,
        #[serde(default)]
        kind: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileOutput {
    #[default]
    Relative,
    PackRelative,
    Name,
    StructureIdentifier,
    Properties,
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
enum TemplatePart {
    Literal(String),
    Context(ContextPart),
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ContextPart {
    context: ContextValue,
}
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
enum ContextValue {
    #[serde(rename = "project.namespace")]
    Namespace,
    #[serde(rename = "file.stem")]
    Stem,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Provider {
    CustomComponents,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IndexDeclaration<'a> {
    /// Borrowed from the schema value it is read from.
    #[serde(borrow)]
    pub key: Cow<'a, str>,
    #[serde(borrow, default)]
    pub kind: Option<Cow<'a, str>>,
    #[serde(default)]
    pub scope: QueryScope,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SchemaRequirements {
    #[serde(default)]
    target_version: Option<Value>,
    #[serde(default)]
    format_version: Option<Value>,
    #[serde(default)]
    experimental_gameplay: Vec<String>,
    #[serde(default)]
    bds_project: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionRange<'a> {
    #[serde(default, borrow)]
    minimum: Option<&'a str>,
    #[serde(default)]
    target: bool,
    #[serde(default, borrow)]
    maximum: Option<&'a str>,
    #[serde(default, borrow)]
    exclusive_maximum: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocumentVersionRange<'a> {
    #[serde(default, borrow)]
    minimum: Option<&'a str>,
    #[serde(default, borrow)]
    maximum: Option<&'a str>,
    #[serde(default, borrow)]
    exclusive_maximum: Option<&'a str>,
    #[serde(default)]
    include_beta: bool,
}

impl VersionRange<'_> {
    fn matches(&self, version: &str) -> Option<bool> {
        let version = version_parts(version)?;
        for (bound, inclusive, lower) in [
            (self.minimum, true, true),
            (self.maximum, true, false),
            (self.exclusive_maximum, false, false),
        ] {
            if let Some(bound) = bound {
                let order = version.cmp(&version_parts(bound)?);
                if (lower && order.is_lt())
                    || (!lower && (order.is_gt() || (!inclusive && order.is_eq())))
                {
                    return Some(false);
                }
            }
        }
        Some(true)
    }
}

pub(crate) fn version_range_matches(spec: &Value, version: &str) -> Option<bool> {
    VersionRange::deserialize(spec).ok()?.matches(version)
}

/// By serialized query.
type FileLists = Arc<Mutex<BTreeMap<String, Arc<OnceLock<Names>>>>>;

/// `values` as documents write the names of `query`.
fn written(query: &IndexQuery, mut values: Vec<String>) -> Names {
    for value in &mut values {
        if matches!(query.transform, Some(ValueTransform::ShortName)) {
            *value = value.rsplit(['.', ':']).next().unwrap_or(value).to_owned();
        }
        if let Some(prefix) = &query.prefix {
            *value = format!("{prefix}{value}");
        }
    }
    values.into_iter().collect()
}

/// The list of `key`, which the first document to ask makes for all.
fn file_list(lists: &FileLists, key: &str, make: impl FnOnce() -> Names) -> Names {
    let list = {
        let mut lists = lists.lock().unwrap();
        match lists.get(key) {
            Some(list) => Arc::clone(list),
            None => Arc::clone(lists.entry(key.to_owned()).or_default()),
        }
    };
    list.get_or_init(make).clone()
}

/// Where the names of a reference set are from, as menus show it. Shares the
/// index's paths; empty for sets without provenance.
#[derive(Debug, Clone, Default)]
pub(crate) struct ReferenceDescriptions {
    paths: Names,
    label: String,
    key_label: String,
    unit: String,
}

impl ReferenceDescriptions {
    pub(crate) fn get(&self, value: &str) -> Option<String> {
        self.describe(self.paths.paths(value))
    }

    fn describe<'p>(&self, mut defining: impl ExactSizeIterator<Item = &'p str>) -> Option<String> {
        match defining.len() {
            0 => None,
            1 => Some(format_reference_source(&self.label, defining.next()?)),
            files => Some(crate::reference_presentation::format_membership_detail(
                &self.key_label,
                files,
                &self.unit,
            )),
        }
    }
}

impl BedrockSchemaContext {
    /// Retain the semantic inputs for one indexed project snapshot. Even an
    /// empty snapshot is indexed: strict reference checks reject missing values.
    /// Use `Default` for standalone schemas without a project index.
    pub fn new(
        settings: BedrockProjectSettings,
        files: Arc<BTreeSet<String>>,
        roots: PackRoots,
        references: Option<Arc<dyn SchemaReferenceSource>>,
        custom_components: Arc<BTreeMap<String, BTreeSet<String>>>,
    ) -> Self {
        let settings = Arc::new(settings);
        let settings_id = settings_id(&settings);
        let id = NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed);
        Self {
            id,
            data: id,
            indexed: true,
            unbuilt: UnbuiltSources::among(&files),
            settings,
            settings_id,
            files,
            roots,
            references,
            custom_components,
            ..Default::default()
        }
    }

    /// This context after edits that added and removed no file. What was worked
    /// out from names that are still the same stays.
    pub fn with_references(
        &self,
        references: Option<Arc<dyn SchemaReferenceSource>>,
        custom_components: Arc<BTreeMap<String, BTreeSet<String>>>,
    ) -> Self {
        let id = NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed);
        for derived in [&self.queries, &self.sources] {
            let mut derived = derived.write().unwrap();
            if derived.len() > MANY_DERIVED {
                derived.retain(|_, held| held.data == self.data);
            }
        }
        let mut context = Self {
            id,
            data: id,
            references,
            ..self.clone()
        };
        if self.custom_components != custom_components {
            context.custom_components = custom_components;
            context.completions = Default::default();
        }
        context
    }

    /// The same inputs without a project index behind them, for a file outside
    /// any project or a project whose files are not read yet: a name missing
    /// here may still exist.
    pub fn without_index(self) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            indexed: false,
            queries: Default::default(),
            ..self
        }
    }

    /// The same inputs, whose files are `build`'s outputs.
    pub fn with_build(self, build: BuildState) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            build,
            ..self
        }
    }

    /// The same inputs, when some of the project's files are of types only its
    /// own loaders read.
    pub fn with_custom_sources(mut self, custom: bool) -> Self {
        self.id = NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed);
        // They may define anything, as generators may.
        self.unbuilt.generators |= custom;
        self
    }

    /// The same context for a template: see [`Self::template`].
    pub fn for_template(self) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            template: true,
            ..self
        }
    }

    /// Whether `document` may use `text` for `query`, whose sorted `values`
    /// this context holds.
    pub(crate) fn admits_reference(
        &self,
        query: &IndexQuery,
        values: &Names,
        text: Option<&str>,
        document: &salp_json::JsonDocument,
    ) -> bool {
        if text.is_some_and(|text| values.contains(text)) {
            return true;
        }
        text.is_some_and(|text| self.declares(query, text))
            || self.may_miss(query, values.is_empty(), Some(document))
    }

    /// Whether `text` is a name from outside the project: one `salp.check.definedElsewhere`
    /// lists, or a `minecraft:` name of a kind whose vanilla names Salp
    /// cannot list.
    fn declares(&self, query: &IndexQuery, text: &str) -> bool {
        self.outside_names(query).contains(text)
    }

    pub(crate) fn outside_names(&self, query: &IndexQuery) -> OutsideNames {
        OutsideNames {
            settings: Arc::clone(&self.settings),
            list: query.declare.clone(),
            prefix: query.prefix.clone().unwrap_or_default(),
            unseen: query.check == Some(ReferenceCheck::Declared),
        }
    }

    /// Whether the project may define names of `query` this context doesn't
    /// list; `empty` when it lists none.
    pub fn may_miss(
        &self,
        query: &IndexQuery,
        empty: bool,
        document: Option<&salp_json::JsonDocument>,
    ) -> bool {
        // Open files can supply names even before the project index is ready.
        if !self.indexed {
            return true;
        }
        if let Some(path) = &query.path {
            return self.build != BuildState::Complete && self.unbuilt.may_write(path);
        }
        // Without a finished build, names other files define are not all the
        // names there are. Nor are those of one owner its file may extend.
        if !empty && query.owned_by.is_none() && self.build != BuildState::Failed {
            return false;
        }
        match query.scope {
            QueryScope::Project => {
                let users = query.used_by.iter().flat_map(|used_by| &used_by.kinds);
                std::iter::once(&query.kind)
                    .chain(users)
                    .any(|kind| self.may_change(kind))
            }
            QueryScope::Document => {
                !self.recorded_document_kind(&query.kind)
                    || self.template
                    || (self.build != BuildState::Complete
                        && document.is_none_or(|document| is_transformed(document.source())))
            }
            _ => self.active.is_none(),
        }
    }

    /// Whether the files hold every output of a finished build.
    pub fn is_built(&self) -> bool {
        self.indexed && self.build == BuildState::Complete
    }

    /// Whether a build may still add files of `kind`, or change what one says.
    pub fn may_change(&self, kind: &str) -> bool {
        !self.indexed
            || (self.build != BuildState::Complete
                && (self.unbuilt.may_define(kind) || self.has_transformed(kind)))
    }

    /// Whether a build may add names to a project file of `kind`.
    fn has_transformed(&self, kind: &str) -> bool {
        let query = IndexQuery {
            kind: kind.to_owned(),
            key: TRANSFORMED_KEY.to_owned(),
            ..Default::default()
        };
        !self
            .recorded_reference_set_keyed(&query, &query_key(&query))
            .is_empty()
    }

    /// Replace project settings and refresh the interned [`ProjectionBase`] id.
    #[cfg(test)]
    pub(crate) fn with_settings(mut self, settings: BedrockProjectSettings) -> Self {
        let settings = Arc::new(settings);
        self.settings_id = settings_id(&settings);
        self.settings = settings;
        self
    }

    /// Overlay an active document's path, `format_version` and its
    /// already-extracted local values. Project-scoped reference facts retain
    /// their existing snapshot.
    pub fn with_active_parts(
        &self,
        path: String,
        format_version: Option<&str>,
        entry: Option<SchemaDocumentReferences>,
    ) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            active: Some(Arc::new(ActiveDocument { path })),
            document_version: DocumentVersion::parse(format_version),
            active_entry: entry.map(Arc::new),
            ..self.clone()
        }
    }

    /// Inputs projection reads directly rather than through a recorded query.
    pub(crate) fn projection_base(&self) -> ProjectionBase {
        ProjectionBase {
            indexed: self.indexed,
            unbuilt: self.unbuilt,
            build: self.build,
            template: self.template,
            active: self.active.is_some(),
            settings: self.settings_id,
        }
    }

    /// Whether this context gives every recorded answer again. Names answer
    /// with their epochs, so this costs a few lookups.
    pub(crate) fn answers_match(&self, reads: &[ContextRead]) -> bool {
        reads.iter().all(|read| self.answers(&read.key, &read.read))
    }

    /// Whether this context gives the answer `read` recorded under `key`.
    fn answers(&self, key: &str, read: &Read) -> bool {
        match read {
            Read::References(query, values) => {
                self.query_values_keyed(query, &key[1..]).same_names(values)
            }
            Read::ReferencePaths(query, paths) => {
                self.value_paths(query, &key[1..]).same_files(paths)
            }
            Read::InPack(inner, files) => {
                let (inner, roots) = &**inner;
                (Arc::ptr_eq(&self.files, files) && self.roots == *roots)
                    || self.answers(key, inner)
            }
            Read::CompletionSet(source, values) => {
                self.file_values(source, &key[1..]).same_names(values)
            }
            Read::Completion(source, value) => {
                let current = self.completion_value(source);
                Arc::ptr_eq(&current, value) || *current == **value
            }
            Read::FormatVersion(version) => *version == self.document_version,
            Read::ValueSchemas(query, schemas) => {
                let (kind, key) = &**query;
                self.value_schemas(kind, key) == schemas.as_deref()
            }
            Read::DocumentKind(kind, is_kind) => self.is_document_kind(kind) == *is_kind,
            Read::Volatile => false,
        }
    }

    /// `read`, which answers `query`, with what decides it alone if it does.
    fn read_of(&self, query: &IndexQuery, read: Read) -> Read {
        let in_pack = |spec: &ReferencePath| spec.base == ReferencePathBase::Pack;
        if query.path.as_ref().is_some_and(in_pack) {
            Read::InPack(
                Box::new((read, self.roots.clone())),
                Arc::clone(&self.files),
            )
        } else {
            read
        }
    }

    pub(crate) fn document_version(&self) -> DocumentVersion {
        self.document_version
    }

    pub(crate) fn with_document_version(&self, version: DocumentVersion) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            document_version: version,
            ..self.clone()
        }
    }

    /// This context for suggestions at `place`.
    pub(crate) fn at(&self, place: Place) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            place: Some(Arc::new(place)),
            ..self.clone()
        }
    }

    /// `query` for the names of the owner this context's place leads to, when
    /// Salp knows that owner.
    pub(crate) fn narrowed(&self, query: &IndexQuery) -> Option<IndexQuery> {
        self.owned_query(query, self.place.as_ref()?.owner(query)?)
    }

    /// Whether the active document's format version meets a schema's
    /// `requirement`, read by completion and hover traversals. Validators
    /// compare the validated document's own version instead. Only a bounded
    /// schema has one, so results that meet none stay shared across
    /// documents.
    pub(crate) fn admits_requirement(&self, requirement: FormatRequirement) -> bool {
        if is_recording_reads() {
            static KEY: std::sync::LazyLock<Arc<str>> =
                std::sync::LazyLock::new(|| Arc::from(FORMAT_VERSION));
            record_reads(&[ContextRead {
                key: Arc::clone(&KEY),
                read: Read::FormatVersion(self.document_version),
            }]);
        }
        requirement.admits_version(self.document_version)
    }

    /// Query retained reference inputs. Results are sorted and deduplicated.
    pub fn reference_values(&self, query: &IndexQuery) -> Vec<String> {
        self.recorded_reference_set(query).to_vec()
    }

    /// The patterns `salp.check.definedElsewhere` lists for `query`, if it lists any.
    fn declared(&self, query: &IndexQuery) -> Option<&BTreeSet<String>> {
        self.settings.declared.get(query.declare.as_ref()?)
    }

    /// `identifier` and what it inherits from, nearest first, such as the parent
    /// of `geometry.king:geometry.knight`. Names nobody defines are in it too.
    pub fn lineage(&self, kind: &str, identifier: &str) -> Vec<String> {
        let mut lineage = vec![identifier.to_owned()];
        let mut at = 0;
        while let Some(name) = lineage.get(at) {
            let parents = match self.defining(kind, name) {
                Some((references, _)) => references.parents(kind, name),
                None => vanilla_members(kind, name, PARENT_KEY).unwrap_or_default(),
            };
            for parent in parents {
                // Models may inherit from each other in a circle.
                if !lineage.contains(&parent) {
                    lineage.push(parent);
                }
            }
            at += 1;
        }
        lineage
    }

    /// The `key` values of `identifier` with those it inherits; `None` when
    /// neither the project nor vanilla defines it or one of its parents.
    pub fn members(&self, kind: &str, identifier: &str, key: &str) -> Option<Vec<String>> {
        let mut members = Vec::new();
        // One file may define several of them.
        let mut read = BTreeSet::new();
        for name in self.lineage(kind, identifier) {
            let Some((references, names)) = self.defining(kind, &name) else {
                members.extend(vanilla_members(kind, &name, key)?);
                continue;
            };
            for path in names.paths(&name) {
                if read.insert(path.to_owned()) {
                    members.extend(references.reference_values(kind, Some(path), key));
                }
            }
        }
        Some(members)
    }

    /// The project's references and identifiers of `kind`, when `identifier`
    /// is one of them.
    fn defining(
        &self,
        kind: &str,
        identifier: &str,
    ) -> Option<(&dyn SchemaReferenceSource, Names)> {
        let references = self.references.as_deref()?;
        let names = references.names(kind, "identifier");
        names.contains(identifier).then_some((references, names))
    }

    /// The names of `query` the users of `definition` have, or `None` when
    /// Salp knows no user or not all that belongs to one.
    fn users_members(
        &self,
        query: &IndexQuery,
        used_by: &UsedBy,
        definition: &str,
    ) -> Option<Vec<String>> {
        let references = self.references.as_ref()?;
        let mut names = Vec::new();
        let mut used = false;
        for kind in &used_by.kinds {
            let mut user = |values: &dyn Fn(&str) -> Vec<String>| {
                used = true;
                match &used_by.through {
                    Some(through) => {
                        let owners = values(through);
                        if owners.is_empty() {
                            return None;
                        }
                        for owner in owners {
                            names.extend(self.members(&query.kind, &owner, &query.key)?);
                        }
                    }
                    None if *kind == query.kind => names.extend(values(&query.key)),
                    None => {}
                }
                Some(())
            };
            for path in references.names(kind, &used_by.key).paths(definition) {
                user(&|key| references.reference_values(kind, Some(path), key))?;
            }
            let replaced = references.names(kind, "identifier");
            for (identifier, members) in vanilla_definitions(kind).into_iter().flatten() {
                let uses = members
                    .get(&used_by.key)
                    .is_some_and(|used| used.iter().any(|name| name == definition));
                if uses && !replaced.contains(identifier) {
                    user(&|key| members.get(key).cloned().unwrap_or_default())?;
                }
            }
        }
        used.then_some(names)
    }

    /// The project's users of the definition an owned `query` is for that don't
    /// have `text`, by identifier. Empty while a build may add names to them,
    /// and for a name from outside the project.
    pub(crate) fn users_lacking(&self, query: &IndexQuery, text: &str) -> Names {
        if query.used_by.is_none() {
            return Default::default();
        }
        self.recorded_reference_set(&IndexQuery {
            lacking: Some(text.to_owned()),
            ..query.clone()
        })
    }

    /// The project's users of the definition an owned `query` is for, or
    /// `None` when [`Self::users_lacking`] names none of them.
    pub(crate) fn users(&self, query: &IndexQuery) -> Option<DefinitionUsers> {
        let references = self.references.as_ref()?;
        let (used_by, definition) = (query.used_by.as_ref()?, query.owned_by.as_ref()?);
        if self.may_miss(query, true, None) {
            return None;
        }
        let owners = references.names(&query.kind, "identifier");
        // By identifier: a pack may define an entity once more for older versions
        // of the game, with fewer names, and an attachable may share the
        // identifier of the entity its item throws.
        let mut users: BTreeMap<String, DefinitionUser> = BTreeMap::new();
        for kind in &used_by.kinds {
            for path in references.names(kind, &used_by.key).paths(definition) {
                let values = |key: &str| references.reference_values(kind, Some(path), key);
                let identifier = values("identifier").into_iter().next();
                let user = users
                    .entry(identifier.unwrap_or_else(|| path.to_owned()))
                    .or_default();
                match &used_by.through {
                    None if *kind == query.kind => user.files.push(path.to_owned()),
                    None => {}
                    Some(through) => {
                        for owner in values(through) {
                            for owner in self.lineage(&query.kind, &owner) {
                                let files = owners.paths(&owner);
                                if files.len() == 0 {
                                    user.vanilla.extend(
                                        vanilla_members(&query.kind, &owner, &query.key)
                                            .unwrap_or_default(),
                                    );
                                }
                                user.files.extend(files.map(str::to_owned));
                            }
                        }
                    }
                }
            }
        }
        Some(DefinitionUsers {
            users,
            names: references.names(&query.kind, &query.key),
            prefix: query.prefix.clone().unwrap_or_default(),
            outside: self.outside_names(query),
        })
    }

    /// The project files whose names an owned `query` lists, or `None` when it
    /// lists every file's.
    fn owner_paths(&self, query: &IndexQuery) -> Option<Vec<String>> {
        let owner = query.owned_by.as_ref()?;
        let references = self.references.as_ref()?;
        let defining = |name: &str| {
            let names = references.names(&query.kind, "identifier");
            let lineage = self.lineage(&query.kind, name);
            let paths = lineage.iter().flat_map(|name| names.paths(name));
            paths.map(str::to_owned).collect::<Vec<_>>()
        };
        let Some(used_by) = &query.used_by else {
            return Some(defining(owner));
        };
        let mut owners = Vec::new();
        for kind in &used_by.kinds {
            for path in references.names(kind, &used_by.key).paths(owner) {
                match &used_by.through {
                    Some(through) => {
                        for name in references.reference_values(kind, Some(path), through) {
                            owners.extend(defining(&name));
                        }
                    }
                    None if *kind == query.kind => owners.push(path.to_owned()),
                    None => {}
                }
            }
        }
        Some(owners)
    }

    /// `query` for the names of `owner`, or of the users of the definition
    /// `owner`, or `None` when neither the project nor Salp's vanilla data
    /// knows it.
    pub(crate) fn owned_query(&self, query: &IndexQuery, owner: &str) -> Option<IndexQuery> {
        // `minecraft:zombie<minecraft:as_baby>` also names a spawn event.
        let owner = if query.used_by.is_some() {
            owner.to_owned()
        } else {
            let owner = owner.split('<').next().unwrap_or(owner);
            if owner.contains(':') || query.kind != "entity" {
                owner.to_owned()
            } else {
                format!("minecraft:{owner}")
            }
        };
        let owned = |key: &str| IndexQuery {
            key: key.to_owned(),
            owned_by: Some(owner.clone()),
            ..query.clone()
        };
        let known = owned("identifier");
        let known = self.recorded_reference_set(&known);
        (!known.is_empty()).then(|| owned(&query.key))
    }

    /// [`Self::reference_values`] without the copy, for membership tests.
    pub fn shared_reference_values(&self, query: &IndexQuery) -> Names {
        // Plain project-scope queries already come from the shared reference
        // source. When no read recorder is active (such as mcfunction
        // validation), read them directly without serializing a cache key or
        // cloning the query.
        if !is_recording_reads() && query.lacking.is_none() && query.owned_by.is_none() {
            if let Some(names) = self.plain_names(query) {
                return names;
            }
        }
        self.recorded_reference_set(query)
    }

    /// The names of `query` when it asks for all of the project's as they are.
    fn plain_names(&self, query: &IndexQuery) -> Option<Names> {
        let plain = query.path.is_none()
            && query.scope == QueryScope::Project
            && query.transform.is_none()
            && query.prefix.is_none()
            && query.owner.is_none()
            && self.declared(query).is_none();
        plain.then(|| self.project_names(&query.kind, &query.key))
    }

    fn project_names(&self, kind: &str, key: &str) -> Names {
        self.references
            .as_ref()
            .map_or_else(Default::default, |references| references.names(kind, key))
    }

    /// The epochs of every table of the project the answer to `query` reads:
    /// it stays the same as long as they do.
    fn epochs(&self, query: &IndexQuery) -> Box<[u64]> {
        let mut epochs = Vec::new();
        let mut read = |kind: &str, key: &str| {
            epochs.push(self.project_names(kind, key).files_epoch());
        };
        if query.path.is_some() {
            return Default::default();
        }
        read(&query.kind, &query.key);
        if query.owned_by.is_some() {
            read(&query.kind, "identifier");
            if let Some(used_by) = &query.used_by {
                read(&query.kind, TRANSFORMED_KEY);
                for kind in &used_by.kinds {
                    for key in [&*used_by.key, &*query.key, "identifier", TRANSFORMED_KEY] {
                        read(kind, key);
                    }
                    if let Some(through) = &used_by.through {
                        read(kind, through);
                    }
                }
            }
            if let Some(references) = &self.references {
                epochs.push(references.inheritance(&query.kind));
            }
        }
        epochs.into()
    }

    /// What `make` works out for `query`, whose serialized form is `key`,
    /// unless `held` has it from the same tables.
    fn derived(
        &self,
        held: &DerivedNames,
        query: &IndexQuery,
        key: &str,
        make: impl FnOnce() -> Names,
    ) -> Names {
        let document = |path: &ReferencePath| path.base == ReferencePathBase::Document;
        let key = if query.scope == QueryScope::Pack || query.path.as_ref().is_some_and(document) {
            let active = self.active.as_ref().map_or("", |active| &active.path);
            Cow::Owned(format!("{key}\n{active}"))
        } else {
            Cow::Borrowed(key)
        };
        if let Some(held) = held.read().unwrap().get(&*key) {
            if held.data == self.data {
                return held.names.clone();
            }
        }
        let epochs = self.epochs(query);
        if let Some(held) = held.write().unwrap().get_mut(&*key) {
            if held.epochs == epochs {
                held.data = self.data;
                return held.names.clone();
            }
        }
        let names = make();
        let derived = Derived {
            data: self.data,
            epochs,
            names: names.clone(),
        };
        held.write().unwrap().insert(key.into_owned(), derived);
        names
    }

    pub(crate) fn recorded_reference_set(&self, query: &IndexQuery) -> Names {
        self.recorded_reference_set_keyed(query, &query_key(query))
    }

    /// [`Self::recorded_reference_set`] with the query's [`query_key`], which
    /// validators compute once per reference keyword.
    pub(crate) fn recorded_reference_set_keyed(&self, query: &IndexQuery, key: &Arc<str>) -> Names {
        let values = self.query_values_keyed(query, &key[1..]);
        if is_recording_reads() {
            let read = Read::References(Box::new(query.clone()), values.clone());
            record_reads(&[ContextRead {
                key: Arc::clone(key),
                read: self.read_of(query, read),
            }]);
        }
        values
    }

    /// Display descriptions for members of a reference set, each written when
    /// it is asked for: a menu shows a page of a set that can name every file.
    /// Unique values use `Label · path`; shared memberships use
    /// `Family · N behaviors`. Keys match [`Self::recorded_reference_set`].
    pub(crate) fn reference_set_descriptions(
        &self,
        query: &IndexQuery,
        label_for: &dyn Fn(&str) -> String,
        unit_for: &dyn Fn(&str) -> String,
    ) -> ReferenceDescriptions {
        if query.provider.is_some()
            || (query.path.is_none() && (query.kind.is_empty() || query.key.is_empty()))
        {
            return ReferenceDescriptions::default();
        }
        ReferenceDescriptions {
            paths: self.recorded_value_paths(query),
            label: if query.kind.is_empty() {
                "File".to_owned()
            } else {
                label_for(&query.kind)
            },
            key_label: crate::reference_presentation::humanize_cache_key(&query.key),
            unit: unit_for(&query.kind),
        }
    }

    /// The files that define each name of `query`, as a recorded read: a file
    /// can move without changing any name.
    fn recorded_value_paths(&self, query: &IndexQuery) -> Names {
        let key = query_key(query);
        let paths = self.value_paths(query, &key[1..]);
        if is_recording_reads() {
            let read = Read::ReferencePaths(Box::new(query.clone()), paths.clone());
            record_reads(&[ContextRead {
                key: format!("p{}", &key[1..]).into(),
                read: self.read_of(query, read),
            }]);
        }
        paths
    }

    /// The files that define each name of `query`, whose serialized form is
    /// `key`.
    fn value_paths(&self, query: &IndexQuery, key: &str) -> Names {
        if query.path.is_none()
            && query.scope == QueryScope::Project
            && query.owned_by.is_none()
            && query.transform.is_none()
            && query.prefix.is_none()
        {
            return self.project_names(&query.kind, &query.key);
        }
        if let Some(spec) = &query.path {
            let make = || self.file_value_paths(query, key, spec);
            return match spec.base {
                ReferencePathBase::Pack => file_list(&self.path_sources, key, make),
                ReferencePathBase::Document => self.derived(&self.sources, query, key, make),
            };
        }
        if query.scope == QueryScope::Document {
            let active = self.active.as_ref().map(|active| &active.path);
            return active.map_or_else(Default::default, |path| {
                let values = self.query_values_keyed(query, key);
                let values = values.iter();
                Names::with_paths(values.map(|value| (value.to_owned(), vec![path.clone()])))
            });
        }
        self.derived(&self.sources, query, key, || {
            let directory = match query.scope {
                QueryScope::Project => None,
                QueryScope::Pack => self.active_pack_texts_directory(),
                other => query_pack_directory(&self.roots, other),
            };
            self.project_paths_within(query, directory.as_deref())
        })
    }

    /// The file each value of a path reference names.
    fn file_value_paths(&self, query: &IndexQuery, key: &str, spec: &ReferencePath) -> Names {
        let values = self.query_values_keyed(query, key);
        Names::with_paths(values.iter().filter_map(|value| {
            let path = self.resolve_file_reference(spec, value)?;
            Some((value.to_owned(), vec![path]))
        }))
    }

    /// The files below `directory` that define each name of `query`, by the
    /// name as documents write it.
    fn project_paths_within(&self, query: &IndexQuery, directory: Option<&str>) -> Names {
        let mut found = BTreeMap::new();
        let owners = self.owner_paths(query);
        for (raw, defining) in self.project_names(&query.kind, &query.key).entries() {
            let defining: Vec<String> = defining
                .filter(|path| {
                    directory.is_none_or(|directory| path_in_directory(path, directory))
                        && owners
                            .as_ref()
                            .is_none_or(|owners| owners.iter().any(|owner| owner == path))
                })
                .map(str::to_owned)
                .collect();
            if defining.is_empty() {
                continue;
            }
            let mut value = raw.to_owned();
            if matches!(query.transform, Some(ValueTransform::ShortName)) {
                value = value.rsplit(['.', ':']).next().unwrap_or(&value).to_owned();
            }
            if let Some(prefix) = &query.prefix {
                value = format!("{prefix}{value}");
            }
            found.entry(value).or_insert(defining);
        }
        Names::with_paths(found)
    }

    fn active_workspace_path(&self) -> Option<String> {
        let active = &self.active.as_ref()?.path;
        Some(relative_project_path(active, &self.files, &self.roots))
    }

    fn resolve_file_reference(&self, spec: &ReferencePath, value: &str) -> Option<String> {
        if spec.base == ReferencePathBase::Pack {
            return resolve_reference_path_files(spec, value, &self.roots, &self.files);
        }
        let source = self.active_workspace_path()?;
        let target = salp_project_config::extension::resolve_transformer_path(
            camino::Utf8Path::new(&source),
            value,
        )?;
        let target = target.as_str();
        (spec.matches_document_file(target) && self.files.contains(target))
            .then(|| target.to_owned())
    }

    /// Project files that define `value` for a project-scoped lookup, in path
    /// order. `value` is as authored in the document: it carries the query's
    /// `prefix` and `transform`. Path references resolve against known project
    /// files under the query's pack root.
    pub(crate) fn defining_paths(&self, query: &IndexQuery, value: &str) -> Vec<String> {
        if query.provider.is_some() || query.scope != QueryScope::Project {
            return Vec::new();
        }
        if let Some(spec) = &query.path {
            return self
                .resolve_file_reference(spec, value)
                .into_iter()
                .collect();
        }
        if query.kind.is_empty() || query.key.is_empty() {
            return Vec::new();
        }
        let value = match query.prefix.as_deref() {
            Some(prefix) => match value.strip_prefix(prefix) {
                Some(value) => value,
                None => return Vec::new(),
            },
            None => value,
        };
        let names = self.project_names(&query.kind, &query.key);
        if matches!(query.transform, Some(ValueTransform::ShortName)) {
            let mut found: Vec<String> = Vec::new();
            for (raw, defining) in names.entries() {
                if raw.rsplit(['.', ':']).next() == Some(value) {
                    for path in defining {
                        if !found.iter().any(|known| known == path) {
                            found.push(path.to_owned());
                        }
                    }
                }
            }
            found
        } else {
            names.paths(value).map(str::to_owned).collect()
        }
    }

    /// The limits the active document of `kind` declares beside its `key` names.
    fn value_schemas(&self, kind: &str, key: &str) -> Option<&BTreeMap<String, Value>> {
        let entry = self.active_entry.as_ref()?;
        entry.schemas.get(key).filter(|_| entry.kind == kind)
    }

    /// [`Self::value_schemas`] for `query`, as a recorded read.
    fn recorded_value_schemas(&self, query: &IndexQuery) -> Option<&BTreeMap<String, Value>> {
        let (kind, key) = (&query.kind, &query.key);
        let schemas = self.value_schemas(kind, key);
        if is_recording_reads() {
            record_reads(&[ContextRead {
                key: format!("l{kind}/{key}").into(),
                read: Read::ValueSchemas(
                    Box::new((kind.clone(), key.clone())),
                    schemas.cloned().map(Arc::new),
                ),
            }]);
        }
        schemas
    }

    fn is_document_kind(&self, kind: &str) -> bool {
        self.active_entry
            .as_ref()
            .is_some_and(|entry| entry.kind == kind)
    }

    /// [`Self::is_document_kind`] as a recorded read.
    fn recorded_document_kind(&self, kind: &str) -> bool {
        let is_kind = self.is_document_kind(kind);
        if is_recording_reads() {
            record_reads(&[ContextRead {
                key: format!("k{kind}").into(),
                read: Read::DocumentKind(kind.into(), is_kind),
            }]);
        }
        is_kind
    }

    /// [`crate::BedrockCatalog::schema_reference_values`], computed once per
    /// catalog and reference for this context.
    pub(crate) fn schema_values(
        &self,
        catalog: Arc<dyn std::any::Any + Send + Sync>,
        reference: &str,
        compute: impl FnOnce() -> crate::SchemaReferenceValues,
    ) -> crate::SchemaReferenceValues {
        let base = self.projection_base();
        let same = |held: &SchemaValues| {
            Arc::ptr_eq(&held.catalog, &catalog)
                && *held.reference == *reference
                && held.base == base
        };
        // The context's own id too: its document is not in the project's data.
        let data = (self.id, self.data);
        let held = self
            .schema_values
            .read()
            .unwrap()
            .iter()
            .find(|held| same(held))
            .cloned();
        if let Some(held) = held {
            if held.data == data {
                record_reads(&held.reads);
                return held.values;
            }
            if self.answers_match(&held.reads) {
                record_reads(&held.reads);
                let mut entries = self.schema_values.write().unwrap();
                if let Some(entry) = entries
                    .iter_mut()
                    .find(|entry| entry.data == held.data && same(entry))
                {
                    entry.data = data;
                }
                return held.values;
            }
        }
        let (values, reads) = recording_reads(compute);
        record_reads(&reads);
        let made = SchemaValues {
            data,
            reads: reads.into(),
            values: values.clone(),
            base,
            reference: reference.into(),
            catalog: Arc::clone(&catalog),
        };
        let mut entries = self.schema_values.write().unwrap();
        match entries.iter_mut().find(|held| same(held)) {
            Some(held) => *held = made,
            None => entries.push(made),
        }
        values
    }

    /// The values of `query`, whose serialized form is `key`.
    fn query_values_keyed(&self, query: &IndexQuery, key: &str) -> Names {
        if let Some(path) = &query.path {
            if path.base == ReferencePathBase::Document {
                return self.derived(&self.queries, query, key, || {
                    let Some(source) = self.active_workspace_path() else {
                        return Names::default();
                    };
                    let targets = self
                        .files
                        .iter()
                        .filter(|target| *target != &source && path.matches_document_file(target));
                    let relative = targets.map(|target| {
                        salp_project_config::extension::relative_transformer_path(&source, target)
                    });
                    written(query, relative.collect())
                });
            }
            let values = self.file_values(&path.files_completion_source(), key);
            if query.prefix.is_some() || query.transform.is_some() {
                return self.derived(&self.queries, query, key, || {
                    written(query, values.to_vec())
                });
            }
            return values;
        }
        let owned = query.lacking.is_some() || query.owned_by.is_some();
        if query.scope == QueryScope::Document && !owned {
            return written(query, self.document_values(query));
        }
        if !owned {
            if let Some(names) = self.plain_names(query) {
                return names;
            }
        }
        self.derived(&self.queries, query, key, || self.derive(query))
    }

    /// The active document's names, which replace those it has in the index
    /// even when it has no `kind` or `key`.
    fn document_values(&self, query: &IndexQuery) -> Vec<String> {
        if let Some(entry) = &self.active_entry {
            let values = (entry.kind == query.kind).then(|| entry.values.get(&query.key));
            return values.flatten().cloned().unwrap_or_default();
        }
        let (Some(active), Some(references)) = (&self.active, &self.references) else {
            return Vec::new();
        };
        references.reference_values(&query.kind, Some(&active.path), &query.key)
    }

    /// The values of a `query` that selects from the project's names or
    /// changes them. Reads no table [`Self::epochs`] leaves out.
    fn derive(&self, query: &IndexQuery) -> Names {
        if let Some(name) = &query.lacking {
            let users = self.users(query);
            let lacking = users.iter().flat_map(|users| users.lacking(name));
            return lacking.collect();
        }
        if let Some(owner) = &query.owned_by {
            let values = match &query.used_by {
                None => self.members(&query.kind, owner, &query.key),
                // Whether the users are known, whatever they name.
                Some(used_by) if query.key == "identifier" => self
                    .users_members(query, used_by, owner)
                    .map(|_| vec![owner.clone()]),
                Some(used_by) => self.users_members(query, used_by, owner),
            };
            return written(query, values.unwrap_or_default());
        }
        if query.scope != QueryScope::Project {
            let directory = if query.scope == QueryScope::Pack {
                self.active_pack_texts_directory()
            } else {
                query_pack_directory(&self.roots, query.scope)
            };
            let values = directory
                .and_then(|directory| {
                    self.references.as_ref().map(|references| {
                        references.reference_values_within(&query.kind, &directory, &query.key)
                    })
                })
                .unwrap_or_default();
            return written(query, values);
        }
        let mut values = self.project_names(&query.kind, &query.key).to_vec();
        // Editors suggest the declared names that are no patterns.
        values.extend(
            self.declared(query)
                .into_iter()
                .flatten()
                .filter(|name| !name.contains(['*', '?', '\\']))
                .cloned(),
        );
        // Until its owner is known, a name may be any entity's.
        if query.owner.is_some() {
            values.extend(
                vanilla_definitions(&query.kind)
                    .into_iter()
                    .flat_map(BTreeMap::values)
                    .filter_map(|members| members.get(&query.key))
                    .flatten()
                    .cloned(),
            );
        }
        written(query, values)
    }

    /// `texts` beside the active file, in project-relative form.
    fn active_pack_texts_directory(&self) -> Option<String> {
        let active = self.active.as_ref()?;
        let relative = relative_project_path(&active.path, &self.files, &self.roots);
        Some(pack_texts_directory(&relative))
    }

    fn completion(&self, source: &CompletionSource) -> Value {
        if matches!(source, CompletionSource::Uuid) {
            if is_recording_reads() {
                record_reads(&[ContextRead {
                    key: "uuid".into(),
                    read: Read::Volatile,
                }]);
            }
            return self.compute_completion(source);
        }
        let value = self.completion_value(source);
        if is_recording_reads() {
            let key = serde_json::to_string(source).expect("typed completion source serializes");
            record_reads(&[ContextRead {
                key: format!("c{key}").into(),
                read: Read::Completion(source.clone(), Arc::clone(&value)),
            }]);
        }
        (*value).clone()
    }

    fn completion_value(&self, source: &CompletionSource) -> Arc<Value> {
        let mut key = serde_json::to_string(source).expect("typed completion source serializes");
        if matches!(source, CompletionSource::Template { .. }) {
            // It can name the file.
            key.extend(self.active.iter().flat_map(|active| ["\n", &active.path]));
        }
        if let Some(value) = self.completions.read().unwrap().get(&key) {
            return Arc::clone(value);
        }
        let value = Arc::new(self.compute_completion(source));
        self.completions
            .write()
            .unwrap()
            .insert(key, Arc::clone(&value));
        value
    }

    /// The strings a [`COMPLETION_SET_KEYWORD`] marker's source offers.
    pub(crate) fn completion_set_for(&self, marker: crate::schema_ir::Schema<'_>) -> Option<Names> {
        self.completion_set(&CompletionSource::deserialize(marker).ok()?)
    }

    /// Whether [`Self::completion_set`] serves this source.
    fn completion_set_kind(&self, source: &CompletionSource) -> bool {
        matches!(
            source,
            CompletionSource::FormatVersions | CompletionSource::Uuid
        ) || matches!(
            source,
            CompletionSource::Files { output, .. } if !matches!(output, FileOutput::Properties)
        )
    }

    /// The sorted strings a string-valued completion source offers, or `None`
    /// for sources that produce object properties.
    fn completion_set(&self, source: &CompletionSource) -> Option<Names> {
        let values = match source {
            CompletionSource::Files {
                output: FileOutput::Properties,
                ..
            } => return None,
            CompletionSource::Files { .. } => {
                let key =
                    serde_json::to_string(source).expect("typed completion source serializes");
                let values = self.file_values(source, &key);
                if is_recording_reads() {
                    record_reads(&[ContextRead {
                        key: format!("f{key}").into(),
                        read: Read::CompletionSet(source.clone(), values.clone()),
                    }]);
                }
                return Some(values);
            }
            // Depends on the settings alone, which `ProjectionBase` compares.
            CompletionSource::FormatVersions => self.format_version_values(),
            // A fresh value whenever the set is read, so projections stay
            // cacheable; the read makes results derived from it unreusable.
            CompletionSource::Uuid => {
                record_reads(&[ContextRead {
                    key: "uuid".into(),
                    read: Read::Volatile,
                }]);
                return Some([uuid::Uuid::new_v4().to_string()].into_iter().collect());
            }
            _ => return None,
        };
        Some(values.into_iter().collect())
    }

    /// The files `source` lists, read from the inventory once for every active
    /// document. `key` is unique to the source or the query that has it.
    fn file_values(&self, source: &CompletionSource, key: &str) -> Names {
        file_list(&self.path_values, key, || {
            let values = self.file_completion_values(source).unwrap_or_default();
            values.into_iter().collect()
        })
    }

    fn format_version_values(&self) -> BTreeSet<String> {
        let mut values = salp_bedrock_data::format_versions().unwrap_or_default();
        if let Some(target) = &self.settings.target_version {
            values.retain(|value| {
                compare_versions(value, target).is_some_and(|order| !order.is_gt())
            });
        }
        values.into_iter().collect()
    }

    /// Project files under a pack directory, shaped by the source's output.
    fn file_completion_values(&self, source: &CompletionSource) -> Option<BTreeSet<String>> {
        let CompletionSource::Files {
            pack,
            directory,
            extensions,
            strip_extension,
            output,
        } = source
        else {
            return None;
        };
        // Prefixes are built once per request, not once per project file.
        let directory_prefix = format!("{}/", directory.trim_matches('/'));
        // A pack-specific reference uses its configured root. A query
        // across all packs also includes files under the default roots.
        let roots: BTreeSet<_> = salp_bedrock_data::pack_definitions()
            .ok()
            .into_iter()
            .flatten()
            .filter(|definition| pack.as_deref().is_none_or(|pack| pack == definition.id))
            .flat_map(|definition| {
                let configured = self.roots.resolve(&definition.id, "");
                let default = (pack.is_none() || configured.is_none())
                    .then(|| definition.default_pack_path.to_string());
                configured.into_iter().chain(default)
            })
            .map(|root| {
                if root.is_empty() {
                    root
                } else {
                    format!("{}/", root.trim_end_matches('/'))
                }
            })
            .collect();
        let range = |prefix: String| {
            self.files
                .range(prefix.clone()..)
                .take_while(move |path| path.starts_with(&prefix))
        };
        let relative = range(directory_prefix.clone())
            .filter(|path| !roots.iter().any(|root| path.starts_with(root.as_str())))
            .filter_map(|path| path.strip_prefix(&directory_prefix));
        let packed = roots.iter().flat_map(|root| {
            let direct = range(format!("{root}{directory_prefix}"))
                .map(|path| &path[root.len() + directory_prefix.len()..]);
            let subpacks = range(format!("{root}subpacks/")).filter_map(|path| {
                within_subpack(&path[root.len()..])?.strip_prefix(&directory_prefix)
            });
            direct.chain(subpacks)
        });
        let mut values = BTreeSet::new();
        for suffix in relative.chain(packed) {
            let suffix = &*built_file_name(suffix);
            // An extension may have several parts (`.texture_set.json`).
            let Some(stem) = extensions.iter().find_map(|wanted| {
                let stem = strip_suffix_ignore_case(suffix, wanted)?.strip_suffix('.')?;
                (!stem.is_empty()).then_some(stem)
            }) else {
                continue;
            };
            let suffix = if *strip_extension { stem } else { suffix };
            let value = match output {
                FileOutput::Relative => suffix.to_owned(),
                FileOutput::PackRelative => format!("{directory}/{suffix}"),
                FileOutput::Name | FileOutput::Properties => {
                    suffix.rsplit('/').next().unwrap_or(suffix).to_owned()
                }
                FileOutput::StructureIdentifier => {
                    // Commands also use structure names relative to the structures directory.
                    values.insert(suffix.to_owned());
                    match suffix.split_once('/') {
                        Some((namespace, name)) => {
                            if namespace == "mystructure" {
                                values.insert(name.to_owned());
                            }
                            format!("{namespace}:{name}")
                        }
                        None => format!("mystructure:{suffix}"),
                    }
                }
            };
            values.insert(value);
        }
        Some(values)
    }

    fn compute_completion(&self, source: &CompletionSource) -> Value {
        match source {
            CompletionSource::Files { output, .. } => query_schema(
                self.file_completion_values(source).unwrap_or_default(),
                matches!(output, FileOutput::Properties),
            ),
            CompletionSource::Template {
                parts,
                output: target,
            } => {
                let mut output = String::new();
                for part in parts {
                    let value = match part {
                        TemplatePart::Literal(value) => Some(value.as_str()),
                        TemplatePart::Context(ContextPart {
                            context: ContextValue::Namespace,
                        }) => self.settings.namespace.as_deref(),
                        TemplatePart::Context(ContextPart {
                            context: ContextValue::Stem,
                        }) => self
                            .active
                            .as_ref()
                            .and_then(|active| active.path.rsplit('/').next())
                            .map(|name| name.rsplit_once('.').map_or(name, |(stem, _)| stem)),
                    };
                    let Some(value) = value else {
                        return json!({});
                    };
                    output.push_str(value);
                }
                query_schema([output], *target == QueryOutput::Properties)
            }
            CompletionSource::Uuid => query_schema([uuid::Uuid::new_v4().to_string()], false),
            CompletionSource::FormatVersions => query_schema(self.format_version_values(), false),
            CompletionSource::Provider {
                provider: Provider::CustomComponents,
                kind,
            } => query_schema(
                kind.as_ref()
                    .and_then(|kind| self.custom_components.get(kind))
                    .into_iter()
                    .flatten()
                    .cloned(),
                true,
            ),
        }
    }
}

fn query_schema(values: impl IntoIterator<Item = String>, properties: bool) -> Value {
    let values: BTreeSet<_> = values.into_iter().collect();
    if properties {
        json!({"properties": values.into_iter().map(|value| (value, json!({}))).collect::<Map<_,_>>()})
    } else if values.is_empty() {
        json!({})
    } else {
        json!({"enum": values})
    }
}

/// By identifier, then lightning-cache key.
type Definitions = BTreeMap<String, BTreeMap<String, Vec<String>>>;

/// What vanilla's definitions of `kind` hold, for the kinds whose names other
/// files look up by their owner.
fn vanilla_definitions(kind: &str) -> Option<&'static Definitions> {
    static DEFINITIONS: OnceLock<BTreeMap<String, Definitions>> = OnceLock::new();
    DEFINITIONS
        .get_or_init(|| {
            salp_bedrock_data::BedrockDataHandle::current()
                .ok()
                .and_then(|data| data.text("bedrock/vanillaDefinitions.json").ok())
                .and_then(|text| serde_json::from_str(&text).ok())
                .unwrap_or_default()
        })
        .get(kind)
}

/// The `key` values of vanilla's definition of `identifier`, if it has one.
fn vanilla_members(kind: &str, identifier: &str, key: &str) -> Option<Vec<String>> {
    let members = vanilla_definitions(kind)?.get(identifier)?;
    Some(match key {
        "identifier" => vec![identifier.to_owned()],
        key => members.get(key).cloned().unwrap_or_default(),
    })
}

/// Object keys from an indexed cache, with each name's stored value schema.
fn property_schema(
    values: impl IntoIterator<Item = String>,
    schemas: Option<&BTreeMap<String, Value>>,
    checked: bool,
) -> Value {
    let properties = values
        .into_iter()
        .map(|value| {
            let schema = schemas
                .and_then(|schemas| schemas.get(&value))
                .cloned()
                .unwrap_or_else(|| json!({}));
            (value, schema)
        })
        .collect::<Map<_, _>>();
    let mut schema = json!({ "properties": properties });
    if checked {
        schema["additionalProperties"] = json!(false);
    }
    schema
}

fn version_parts(value: &str) -> Option<[u32; 3]> {
    match numeric_version(value)? {
        (version, 3) => Some(version),
        _ => None,
    }
}

/// `major.minor[.patch]` as numbers and the count of parts, read byte by
/// byte: versions are parsed on every bounded schema a traversal meets.
fn numeric_version(value: &str) -> Option<([u32; 3], usize)> {
    let mut version = [0u32; 3];
    let mut part = 0;
    let mut digits = 0;
    for byte in value.bytes() {
        match byte {
            b'0'..=b'9' => {
                version[part] = version[part]
                    .checked_mul(10)?
                    .checked_add(u32::from(byte - b'0'))?;
                digits += 1;
            }
            b'.' if digits > 0 && part < 2 => {
                part += 1;
                digits = 0;
            }
            _ => return None,
        }
    }
    (digits > 0).then_some((version, part + 1))
}

/// A document's `format_version`, parsed once for every bound it meets.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum DocumentVersion {
    /// Missing or not a version: numeric bounds stay open.
    #[default]
    Unknown,
    Beta,
    Numeric([u32; 3]),
}

impl DocumentVersion {
    /// Legacy two-part versions such as `1.10` have a patch of 0.
    pub(crate) fn parse(version: Option<&str>) -> Self {
        match version {
            Some("beta") => Self::Beta,
            Some(version) => match numeric_version(version) {
                Some((parts, 2 | 3)) => Self::Numeric(parts),
                _ => Self::Unknown,
            },
            None => Self::Unknown,
        }
    }
}

pub(crate) fn compare_versions(a: &str, b: &str) -> Option<std::cmp::Ordering> {
    Some(version_parts(a)?.cmp(&version_parts(b)?))
}

/// An `x-salp-requires` `formatVersion` condition on the document's own
/// `format_version`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FormatRequirement {
    Beta,
    Numeric(FormatRange),
}

impl FormatRequirement {
    fn parse(rule: &Value) -> Option<Self> {
        if rule.as_str() == Some("beta") {
            return Some(Self::Beta);
        }
        FormatRange::parse(rule).map(Self::Numeric)
    }

    #[cfg(test)]
    pub(crate) fn admits(self, version: Option<&str>) -> bool {
        self.admits_version(DocumentVersion::parse(version))
    }

    pub(crate) fn admits_version(self, version: DocumentVersion) -> bool {
        match self {
            Self::Beta => version == DocumentVersion::Beta,
            Self::Numeric(range) => range.admits(version),
        }
    }
}

impl std::fmt::Display for FormatRequirement {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Beta => f.write_str("\"beta\""),
            Self::Numeric(range) => range.fmt(f),
        }
    }
}

/// A numeric range on the document's own
/// `format_version`, written like `x-salp-version`
/// (`{"minimum": "1.20.10", "exclusiveMaximum": "1.21.0"}`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FormatRange {
    minimum: Option<[u32; 3]>,
    maximum: Option<[u32; 3]>,
    exclusive_maximum: Option<[u32; 3]>,
    include_beta: bool,
}

impl FormatRange {
    fn new(
        minimum: Option<&str>,
        maximum: Option<&str>,
        exclusive_maximum: Option<&str>,
        include_beta: bool,
    ) -> Option<Self> {
        // An invalid bound is an error, not an open one.
        let bound = |bound: Option<&str>| match bound {
            None => Some(None),
            Some(bound) => version_parts(bound).map(Some),
        };
        let range = Self {
            minimum: bound(minimum)?,
            maximum: bound(maximum)?,
            exclusive_maximum: bound(exclusive_maximum)?,
            include_beta,
        };
        (range.minimum.is_some() || range.maximum.is_some() || range.exclusive_maximum.is_some())
            .then_some(range)
    }

    fn parse(rule: &Value) -> Option<Self> {
        let range = DocumentVersionRange::deserialize(rule).ok()?;
        Self::new(
            range.minimum,
            range.maximum,
            range.exclusive_maximum,
            range.include_beta,
        )
    }

    /// Numeric ranges can explicitly include the independent beta format.
    /// Missing versions leave numeric ranges open, and legacy two-part
    /// versions such as `1.10` have a patch of 0.
    pub(crate) fn admits(self, version: DocumentVersion) -> bool {
        let version = match version {
            DocumentVersion::Beta => return self.include_beta,
            DocumentVersion::Unknown => return true,
            DocumentVersion::Numeric(version) => version,
        };
        self.minimum.is_none_or(|minimum| version >= minimum)
            && self.maximum.is_none_or(|maximum| version <= maximum)
            && self
                .exclusive_maximum
                .is_none_or(|maximum| version < maximum)
    }
}

impl std::fmt::Display for FormatRange {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let version = |[major, minor, patch]: [u32; 3]| format!("{major}.{minor}.{patch}");
        let bounds: Vec<String> = [
            self.minimum.map(|bound| format!(">= {}", version(bound))),
            self.maximum.map(|bound| format!("<= {}", version(bound))),
            self.exclusive_maximum
                .map(|bound| format!("< {}", version(bound))),
        ]
        .into_iter()
        .flatten()
        .collect();
        f.write_str(&bounds.join(" and "))?;
        if self.include_beta {
            f.write_str(" or \"beta\"")?;
        }
        Ok(())
    }
}

/// The `x-salp-requires` `formatVersion` of a schema object: a range of the
/// document's own `format_version`. Unlike the other requirements it is not
/// projected; validators and schema traversals check it where they read the
/// document, so gated objects stay shared across contexts.
pub(crate) fn format_requirement(
    schema: crate::schema_ir::Schema<'_>,
) -> Option<FormatRequirement> {
    if !schema.has_format_bound() {
        return None;
    }
    let range = schema.get("x-salp-requires")?.get("formatVersion")?;
    if range.as_str() == Some("beta") {
        return Some(FormatRequirement::Beta);
    }
    let bound = |name| range.get(name).and_then(|bound| bound.as_str());
    FormatRange::new(
        bound("minimum"),
        bound("maximum"),
        bound("exclusiveMaximum"),
        range.get("includeBeta").and_then(|value| value.as_bool()) == Some(true),
    )
    .map(FormatRequirement::Numeric)
}

/// Whether `object` reads the projection context through `keyword`: an
/// `x-salp-requires` that only bounds the document's format version does
/// not.
#[cfg(any(test, feature = "compile"))]
#[inline]
pub(crate) fn reads_context(object: &Map<String, Value>, keyword: &str) -> bool {
    match object.get(keyword) {
        None => false,
        Some(Value::Object(requires)) if keyword == "x-salp-requires" => {
            requires.keys().any(|name| name != "formatVersion")
        }
        Some(_) => true,
    }
}

/// Compose `$ref` with an `x-salp-requires` sibling that only bounds the
/// format version, as projection does for the other requirements: Draft-07
/// ignores the siblings of `$ref`, and such objects are never projected.
#[cfg(any(test, feature = "compile"))]
#[inline]
pub(crate) fn compose_requirements(schema: &mut Value) -> Result<(), BedrockSchemaError> {
    match schema {
        Value::Array(items) => items.iter_mut().try_for_each(compose_requirements),
        Value::Object(object) => {
            if object.contains_key("x-salp-requires") && !reads_context(object, "x-salp-requires") {
                if let Some(reference) = object.remove("$ref") {
                    object.push_all_of(json!({ "$ref": reference }))?;
                }
            }
            object.values_mut().try_for_each(compose_requirements)
        }
        _ => Ok(()),
    }
}

/// A schema object projection edits: a `serde_json` map, or a dynamic IR
/// object whose untouched members stay nodes.
pub(crate) trait SchemaObject {
    fn names(&self) -> Vec<&str>;
    /// Member `key` as a value; IR members are read out on demand.
    fn value(&self, key: &str) -> Option<Cow<'_, Value>>;
    fn contains_member(&self, key: &str) -> bool;
    fn insert(&mut self, key: &str, value: Value);
    fn insert_absent(&mut self, key: &str, value: impl FnOnce() -> Value);
    fn remove(&mut self, key: &str) -> Option<Value>;
    /// Append `item` to `allOf`, creating it.
    fn push_all_of(&mut self, item: Value) -> Result<(), BedrockSchemaError>;
    /// Merge a projected schema fragment into this object.
    fn merge_projection(&mut self, projection: Value);
}

impl SchemaObject for Map<String, Value> {
    fn names(&self) -> Vec<&str> {
        self.keys().map(String::as_str).collect()
    }
    fn value(&self, key: &str) -> Option<Cow<'_, Value>> {
        self.get(key).map(Cow::Borrowed)
    }
    fn contains_member(&self, key: &str) -> bool {
        self.contains_key(key)
    }
    fn insert(&mut self, key: &str, value: Value) {
        Map::insert(self, key.to_owned(), value);
    }
    fn insert_absent(&mut self, key: &str, value: impl FnOnce() -> Value) {
        self.entry(key).or_insert_with(value);
    }
    fn remove(&mut self, key: &str) -> Option<Value> {
        Map::remove(self, key)
    }
    fn push_all_of(&mut self, item: Value) -> Result<(), BedrockSchemaError> {
        self.entry("allOf")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(|| BedrockSchemaError::Data("allOf must be an array".into()))?
            .push(item);
        Ok(())
    }
    fn merge_projection(&mut self, projection: Value) {
        merge_projection(self, projection)
    }
}

impl<'a> SchemaObject for Vec<(String, crate::schema_ir::Tree<'a>)> {
    fn names(&self) -> Vec<&str> {
        self.iter().map(|(key, _)| key.as_str()).collect()
    }
    fn value(&self, key: &str) -> Option<Cow<'_, Value>> {
        use crate::schema_ir::tree::Members;
        self.member(key).map(|member| match member {
            crate::schema_ir::Tree::Value(value) => Cow::Borrowed(value),
            other => Cow::Owned(other.to_value()),
        })
    }
    fn contains_member(&self, key: &str) -> bool {
        use crate::schema_ir::tree::Members;
        Members::has_member(self, key)
    }
    fn insert(&mut self, key: &str, value: Value) {
        use crate::schema_ir::tree::Members;
        self.set_member(key, crate::schema_ir::Tree::Value(value));
    }
    fn insert_absent(&mut self, key: &str, value: impl FnOnce() -> Value) {
        if !SchemaObject::contains_member(self, key) {
            SchemaObject::insert(self, key, value());
        }
    }
    fn remove(&mut self, key: &str) -> Option<Value> {
        use crate::schema_ir::tree::Members;
        self.take_member(key).map(|member| member.to_value())
    }
    fn push_all_of(&mut self, item: Value) -> Result<(), BedrockSchemaError> {
        use crate::schema_ir::{tree::Members, Tree};
        let invalid = || BedrockSchemaError::Data("allOf must be an array".into());
        let Some(all_of) = self.member_mut("allOf") else {
            self.push(("allOf".into(), Tree::Value(json!([item]))));
            return Ok(());
        };
        match all_of {
            Tree::Node(node) => {
                let items = node.as_array().ok_or_else(invalid)?;
                let mut items: Vec<Tree<'a>> = items.iter().map(Tree::Node).collect();
                items.push(Tree::Value(item));
                *all_of = Tree::Array(items);
            }
            Tree::Value(value) => value.as_array_mut().ok_or_else(invalid)?.push(item),
            Tree::Array(items) => items.push(Tree::Value(item)),
            Tree::Object(_) => return Err(invalid()),
        }
        Ok(())
    }
    fn merge_projection(&mut self, projection: Value) {
        merge_tree_projection(self, projection)
    }
}

/// Interpret extensions for one schema node. Only schema-valued keywords are
/// traversed: user examples and default snippets must never be interpreted.
pub(crate) fn project_schema(
    schema: &mut Value,
    context: &BedrockSchemaContext,
    validation: bool,
) -> Result<(), BedrockSchemaError> {
    if let Value::Array(children) = schema {
        for child in children {
            project_schema(child, context, validation)?;
        }
        return Ok(());
    }
    let Some(object) = schema.as_object_mut() else {
        return Ok(());
    };
    project_object(object, context, validation)?;
    for keyword in crate::schema_ir::SCHEMA_MAPS {
        if let Some(children) = object.get_mut(keyword).and_then(Value::as_object_mut) {
            for child in children.values_mut() {
                project_schema(child, context, validation)?;
            }
        }
    }
    for keyword in crate::schema_ir::SCHEMA_KEYWORDS {
        if let Some(child) = object.get_mut(keyword) {
            project_schema(child, context, validation)?;
        }
    }
    Ok(())
}

/// Whether validation projects `object` alike in every context, though it
/// uses a keyword that reads one: a checked reference within the document
/// becomes a marker the validator resolves, a completion source only implies
/// a type, and a version range not bound to the target version lists the
/// bundled versions. Such objects are projected when the bundle is compiled.
/// An object combining context keywords is left to projection, as their
/// effects interact.
#[cfg(any(test, feature = "compile"))]
#[inline]
pub(crate) fn validation_static(object: &Map<String, Value>) -> bool {
    let keywords = [
        "x-salp-reference",
        "x-salp-completion",
        "x-salp-requires",
        "x-salp-version",
    ];
    let mut present = keywords
        .iter()
        .filter(|keyword| object.contains_key(**keyword));
    let (Some(keyword), None) = (present.next(), present.next()) else {
        return false;
    };
    let spec = &object[*keyword];
    match *keyword {
        "x-salp-completion" => true,
        "x-salp-version" => VersionRange::deserialize(spec).is_ok_and(|range| !range.target),
        "x-salp-reference" => {
            let Ok(query) = IndexQuery::deserialize(spec) else {
                return false;
            };
            match query.check {
                // Validation ignores references that check nothing.
                None => true,
                Some(_) => {
                    query.provider.is_none()
                        && (names_property_files(&query)
                            || (query.output != QueryOutput::Properties
                                && !object.contains_key("enum")))
                }
            }
        }
        _ => false,
    }
}

/// `schema` with every [`validation_static`] object projected for
/// validation, and every other object as authored.
#[cfg(any(test, feature = "compile"))]
#[inline]
pub(crate) fn project_validation_static(schema: &mut Value) -> Result<(), BedrockSchemaError> {
    if let Value::Array(children) = schema {
        for child in children {
            project_validation_static(child)?;
        }
        return Ok(());
    }
    let Some(object) = schema.as_object_mut() else {
        return Ok(());
    };
    if validation_static(object) {
        project_object(object, &BedrockSchemaContext::default(), true)?;
    }
    for keyword in crate::schema_ir::SCHEMA_MAPS {
        if let Some(children) = object.get_mut(keyword).and_then(Value::as_object_mut) {
            for child in children.values_mut() {
                project_validation_static(child)?;
            }
        }
    }
    for keyword in crate::schema_ir::SCHEMA_KEYWORDS {
        if let Some(child) = object.get_mut(keyword) {
            project_validation_static(child)?;
        }
    }
    Ok(())
}

/// The keywords that read the semantic context, interpreted for one schema
/// object; its subschemas are left as they are.
pub(crate) fn project_object<O: SchemaObject>(
    object: &mut O,
    context: &BedrockSchemaContext,
    validation: bool,
) -> Result<(), BedrockSchemaError> {
    for name in object
        .names()
        .into_iter()
        .filter(|name| name.starts_with("x-salp-"))
    {
        if ![
            "x-salp-index",
            "x-salp-reference",
            "x-salp-completion",
            "x-salp-requires",
            REMOVED_KEYWORD,
            "x-salp-version",
            "x-salp-embedded-language",
        ]
        .contains(&name)
        {
            return Err(BedrockSchemaError::Data(format!(
                "unknown Salp schema keyword {name}"
            )));
        }
    }
    let error =
        |name: &str, error: serde_json::Error| BedrockSchemaError::Data(format!("{name}: {error}"));
    if let Some(marker) = object.value("x-salp-index") {
        let declaration =
            IndexDeclaration::deserialize(&*marker).map_err(|e| error("x-salp-index", e))?;
        if declaration.key.is_empty() {
            return Err(BedrockSchemaError::Data(
                "x-salp-index key must not be empty".into(),
            ));
        }
        let _ = (declaration.kind, declaration.scope);
    }
    if let Some(spec) = object.value("x-salp-version").map(Cow::into_owned) {
        let range = VersionRange::deserialize(&spec).map_err(|e| error("x-salp-version", e))?;
        object.insert_absent("type", || json!("string"));
        for bound in [&range.minimum, &range.maximum, &range.exclusive_maximum]
            .into_iter()
            .flatten()
        {
            if compare_versions(bound, bound).is_none() {
                return Err(BedrockSchemaError::Data(format!(
                    "invalid version bound {bound}"
                )));
            }
        }
        let mut versions = salp_bedrock_data::format_versions().unwrap_or_default();
        versions.retain(|version| {
            range.matches(version) == Some(true)
                && (!range.target
                    || context
                        .settings
                        .target_version
                        .as_deref()
                        .is_none_or(|target| {
                            compare_versions(version, target).is_some_and(|order| !order.is_gt())
                        }))
        });
        if versions.is_empty() {
            object.insert("not", json!({}));
        } else {
            object.merge_projection(json!({"enum":versions}));
        }
    }
    if let Some(spec) = object.value("x-salp-reference") {
        // A list would deserialize as the query's fields in order.
        if spec.is_array() {
            return Err(BedrockSchemaError::Data(
                "x-salp-reference is one object; put alternatives in an `anyOf`".into(),
            ));
        }
        let query = IndexQuery::deserialize(&*spec).map_err(|e| error("x-salp-reference", e))?;
        if !reference_query_is_navigable(&query) {
            return Err(BedrockSchemaError::Data(
                "x-salp-reference needs kind and key, a provider, or a path".into(),
            ));
        }
        if let Some(path) = &query.path {
            if path.pack.as_deref().is_some_and(|pack| {
                !["behaviorPack", "resourcePack", "skinPack", "worldTemplate"].contains(&pack)
            }) || (path.base == ReferencePathBase::Pack && path.directory.is_empty())
                || path.directory.starts_with('/')
                || path.directory.split('/').any(|part| part == "..")
                || (path.base == ReferencePathBase::Pack && path.extensions.is_empty())
                || path
                    .extensions
                    .iter()
                    .any(|extension| !extension.starts_with('.'))
                || path
                    .fallback
                    .as_ref()
                    .is_some_and(|extension| !extension.starts_with('.'))
            {
                return Err(BedrockSchemaError::Data(
                        "x-salp-reference path needs a relative directory, dotted extensions, and an optional supported pack".into(),
                    ));
            }
        }
        if validation
            && query.provider.is_none()
            && query.check.is_some()
            && !names_property_files(&query)
            && query.output != QueryOutput::Properties
            && !object.contains_member("enum")
        {
            // The validator reads the values when it checks one, and
            // records that read (see `ReferenceSet`), so neither this
            // projection nor validators built from it depend on the
            // project's answers. `admits_reference` decides what an empty
            // set accepts.
            object.insert_absent("type", || json!("string"));
            let query = serde_json::to_value(&query).map_err(|e| error("x-salp-reference", e))?;
            object.insert(REFERENCE_SET_KEYWORD, query);
        } else if !validation || query.check.is_some() {
            if let Some(provider) = query.provider {
                // Suggestion-only provider refs omit `check` and project
                // only into completion; checked ones also constrain.
                object.insert_absent("type", || json!("object"));
                object.merge_projection(context.completion(&CompletionSource::Provider {
                    provider,
                    kind: Some(query.kind.clone()),
                }));
            } else if names_property_files(&query) {
                // File stems as object keys (client entity texture maps).
                if !validation {
                    let path = query.path.as_ref().expect("path output checked above");
                    object.insert_absent("type", || json!("object"));
                    object.merge_projection(context.completion(&path.files_completion_source()));
                }
            } else if !validation
                && query.output != QueryOutput::Properties
                && !object.contains_member("enum")
            {
                // Completion, hover and editor models read the context's
                // shared sorted set through the marker instead of a projected
                // `enum` copy, so this projection no longer depends on (or
                // records) the project's values.
                object.insert_absent("type", || json!("string"));
                let query =
                    serde_json::to_value(&query).map_err(|e| error("x-salp-reference", e))?;
                object.insert(REFERENCE_SET_KEYWORD, query);
            } else {
                let values = context.reference_values(&query);
                object.insert_absent("type", || {
                    json!(if query.output == QueryOutput::Properties {
                        "object"
                    } else {
                        "string"
                    })
                });
                object.merge_projection(if query.output == QueryOutput::Properties {
                    let checked =
                        query.check.is_some() && !context.may_miss(&query, values.is_empty(), None);
                    property_schema(values, context.recorded_value_schemas(&query), checked)
                } else {
                    query_schema(values, false)
                });
            }
        }
    }
    if let Some(spec) = object.value("x-salp-completion") {
        let source: CompletionSource =
            serde_json::from_value(spec.into_owned()).map_err(|e| error("x-salp-completion", e))?;
        if let CompletionSource::Files {
            pack,
            directory,
            extensions,
            ..
        } = &source
        {
            if pack.as_deref().is_some_and(|pack| {
                !["behaviorPack", "resourcePack", "skinPack", "worldTemplate"].contains(&pack)
            }) || directory.is_empty()
                || directory.starts_with('/')
                || directory.split('/').any(|part| part == "..")
                || extensions.is_empty()
            {
                return Err(BedrockSchemaError::Data("x-salp-completion files needs a supported pack, relative directory, and extensions".into()));
            }
        }
        let object_source = matches!(
            source,
            CompletionSource::Provider {
                provider: Provider::CustomComponents,
                ..
            } | CompletionSource::Files {
                output: FileOutput::Properties,
                ..
            } | CompletionSource::Template {
                output: QueryOutput::Properties,
                ..
            }
        );
        object.insert_absent("type", || {
            json!(if object_source { "object" } else { "string" })
        });
        // Completion sources never impose an enum constraint.
        if !validation {
            if context.completion_set_kind(&source) && !object.contains_member("enum") {
                let source =
                    serde_json::to_value(&source).map_err(|e| error("x-salp-completion", e))?;
                object.insert(COMPLETION_SET_KEYWORD, source);
            } else {
                object.merge_projection(context.completion(&source));
            }
        }
    }
    if let Some(requires) = object.value("x-salp-requires") {
        let typed: SchemaRequirements = serde_json::from_value(requires.clone().into_owned())
            .map_err(|e| error("x-salp-requires", e))?;
        if let Some(rule) = &typed.target_version {
            let valid = rule.as_array().is_some_and(|parts| {
                parts.len() == 2
                    && parts[0].as_str().is_some_and(|operator| {
                        [">=", ">", "<=", "<", "==", "!=", "="].contains(&operator)
                    })
                    && parts[1]
                        .as_str()
                        .is_some_and(|version| compare_versions(version, version).is_some())
            });
            if !valid {
                return Err(BedrockSchemaError::Data(
                    "x-salp-requires targetVersion must be [comparison, major.minor.patch]".into(),
                ));
            }
        }
        if typed
            .format_version
            .as_ref()
            .is_some_and(|range| FormatRequirement::parse(range).is_none())
        {
            return Err(BedrockSchemaError::Data(
                "x-salp-requires formatVersion must be \"beta\" or a numeric range with optional includeBeta".into(),
            ));
        }
        let _ = (&typed.experimental_gameplay, typed.bds_project);
        let mut requires = requires.into_owned();
        // The document's own format version is checked where the document
        // is read, so this object projects alike for every document.
        if let Some(requires) = requires.as_object_mut() {
            requires.remove("formatVersion");
            // Without a target, any version may be meant. Assuming the latest
            // stable, as commands do, would report valid files as soon as
            // Minecraft is ahead of this data.
            if context.settings.target_version.is_none() {
                requires.remove("targetVersion");
            }
        }
        let requirements = salp_project_config::RequiresContext {
            target_version: context.settings.target_version.clone(),
            experimental_gameplay: context.settings.experimental_gameplay.clone(),
            bds_project: context.settings.bds_project,
            ..Default::default()
        };
        if !salp_project_config::evaluate_requires(Some(&requires), &requirements).ok {
            object.insert("not", json!({}));
            object.insert("doNotSuggest", json!(true));
        }
    }
    // Draft-07 ignores siblings of $ref. Preserve Salp's explicit requirement
    // by composing the reference with standard allOf before validation.
    if object.contains_member("x-salp-requires") {
        if let Some(reference) = object.remove("$ref") {
            object.push_all_of(json!({"$ref": reference}))?;
        }
    }
    Ok(())
}

fn merge_projection(object: &mut Map<String, Value>, projection: Value) {
    if let Some(projection) = projection.as_object() {
        for (key, value) in projection {
            if key == "properties" {
                let properties = object.entry(key.clone()).or_insert_with(|| json!({}));
                if let Some(properties) = properties.as_object_mut() {
                    for (key, value) in value.as_object().into_iter().flatten() {
                        if let Some(existing) = properties.get_mut(key) {
                            if existing != value && !value.as_object().is_some_and(Map::is_empty) {
                                *existing = json!({"allOf":[existing.clone(),value]});
                            }
                        } else {
                            properties.insert(key.clone(), value.clone());
                        }
                    }
                }
            } else if key == "enum" && object.contains_key("enum") {
                let existing = object
                    .get("enum")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let incoming = value.as_array().cloned().unwrap_or_default();
                let intersection: Vec<_> = existing
                    .into_iter()
                    .filter(|value| incoming.contains(value))
                    .collect();
                if intersection.is_empty() {
                    object.remove("enum");
                    object.insert("not".into(), json!({}));
                } else {
                    object.insert("enum".into(), json!(intersection));
                }
            } else {
                object.insert(key.clone(), value.clone());
            }
        }
    }
}

/// [`merge_projection`] into a tree object.
fn merge_tree_projection(
    object: &mut Vec<(String, crate::schema_ir::Tree<'_>)>,
    projection: Value,
) {
    use crate::schema_ir::{tree::Members, Tree};
    let Value::Object(projection) = projection else {
        return;
    };
    for (key, value) in projection {
        if key == "properties" {
            let properties = match object.take_or_insert_object("properties") {
                Some(properties) => properties,
                None => continue,
            };
            for (key, value) in value.as_object().into_iter().flatten() {
                if let Some(existing) = properties.member_mut(key) {
                    if !existing.equals(value) && !value.as_object().is_some_and(Map::is_empty) {
                        let previous = std::mem::replace(existing, Tree::Array(Vec::new()));
                        *existing = Tree::Object(vec![(
                            "allOf".into(),
                            Tree::Array(vec![previous, Tree::Value(value.clone())]),
                        )]);
                    }
                } else {
                    properties.push((key.clone(), Tree::Value(value.clone())));
                }
            }
        } else if key == "enum" && Members::has_member(object, "enum") {
            let existing = SchemaObject::value(object, "enum")
                .and_then(|value| value.as_array().cloned())
                .unwrap_or_default();
            let incoming = value.as_array().cloned().unwrap_or_default();
            let intersection: Vec<_> = existing
                .into_iter()
                .filter(|value| incoming.contains(value))
                .collect();
            if intersection.is_empty() {
                object.take_member("enum");
                object.set_member("not", Tree::Value(json!({})));
            } else {
                object.set_member("enum", Tree::Value(json!(intersection)));
            }
        } else {
            object.set_member(&key, Tree::Value(value));
        }
    }
}

#[cfg(test)]
mod test_inputs {
    use super::*;

    pub(super) fn context(
        settings: BedrockProjectSettings,
        paths: &[&str],
        roots: PackRoots,
    ) -> BedrockSchemaContext {
        BedrockSchemaContext::new(
            settings,
            Arc::new(paths.iter().map(|path| (*path).to_owned()).collect()),
            roots,
            None,
            Arc::new(BTreeMap::new()),
        )
    }

    /// Catalog tests receive semantic reference values; real extraction is
    /// exercised by the index crate's catalog integration tests.
    #[derive(Debug, Default)]
    pub(super) struct References(pub BTreeMap<(String, String, String), Vec<String>>);
    impl SchemaReferenceSource for References {
        fn reference_values(&self, kind: &str, path: Option<&str>, key: &str) -> Vec<String> {
            self.0
                .iter()
                .filter(|((entry_kind, entry_path, entry_key), _)| {
                    entry_kind == kind
                        && entry_key == key
                        && path.is_none_or(|path| path == entry_path)
                })
                .flat_map(|(_, values)| values.clone())
                .collect()
        }
        fn names(&self, kind: &str, key: &str) -> Names {
            let mut paths: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for ((entry_kind, entry_path, entry_key), values) in &self.0 {
                if entry_kind != kind || entry_key != key {
                    continue;
                }
                for value in values {
                    let list = paths.entry(value.clone()).or_default();
                    if list.last() != Some(entry_path) {
                        list.push(entry_path.clone());
                    }
                }
            }
            Names::with_paths(paths)
        }
        fn block_state_domains(&self, _block: &str) -> Option<BTreeMap<String, Vec<Value>>> {
            None
        }
    }
}

/// The values editor features offer for a projected node: an inline `enum`,
/// or the context's set behind a value set marker.
#[cfg(test)]
pub(crate) fn editor_values(context: &BedrockSchemaContext, schema: &Value) -> Value {
    if let Some(values) = schema.get("enum") {
        return values.clone();
    }
    schema
        .get(COMPLETION_SET_KEYWORD)
        .and_then(|marker| {
            context.completion_set_for(crate::schema_ir::SchemaArc::from_value(marker).get())
        })
        .or_else(|| {
            let query = IndexQuery::deserialize(schema.get(REFERENCE_SET_KEYWORD)?).ok()?;
            Some(context.recorded_reference_set(&query))
        })
        .map_or(Value::Null, |values| json!(values.to_vec()))
}

#[cfg(test)]
mod tests {
    use super::test_inputs::{context as fixture_context, References};
    use super::*;

    fn project(context: &BedrockSchemaContext, mut schema: Value, validation: bool) -> Value {
        project_schema(&mut schema, context, validation).unwrap();
        schema
    }

    #[test]
    fn undo_cannot_validate_a_list_replaced_by_a_rename() {
        const ENTITIES: &str =
            "bedrock/schema/general/reference/identifiers.json#/definitions/entity_identifiers";

        #[derive(Debug)]
        struct Undo {
            catalog: crate::BedrockCatalog,
            renamed: BedrockSchemaContext,
            worker: std::sync::Once,
        }

        impl SchemaReferenceSource for Undo {
            fn reference_values(&self, kind: &str, _: Option<&str>, key: &str) -> Vec<String> {
                if (kind, key) != ("entity", "identifier") {
                    return Vec::new();
                }
                // Finish the older worker while the undo checks the original list.
                self.worker.call_once(|| {
                    std::thread::scope(|scope| {
                        scope.spawn(|| {
                            let names = self
                                .catalog
                                .schema_reference_values(ENTITIES, &self.renamed);
                            assert!(names.contains("demo:troll"));
                        });
                    });
                });
                vec!["demo:goblin".into()]
            }

            fn block_state_domains(&self, _: &str) -> Option<BTreeMap<String, Vec<Value>>> {
                None
            }
        }

        let catalog = crate::BedrockCatalog::bundled().unwrap();
        let entities = |name: &str| {
            Arc::new(References(BTreeMap::from([(
                (
                    "entity".into(),
                    "BP/entities/a.json".into(),
                    "identifier".into(),
                ),
                vec![name.into()],
            )])))
        };
        let original = fixture_context(Default::default(), &[], Default::default())
            .with_references(Some(entities("demo:goblin")), Default::default());
        let names = |context| catalog.schema_reference_values(ENTITIES, context);
        assert!(names(&original).contains("demo:goblin"));
        let renamed = original.with_references(Some(entities("demo:troll")), Default::default());
        let undo = Arc::new(Undo {
            catalog: catalog.clone(),
            renamed: renamed.clone(),
            worker: std::sync::Once::new(),
        });
        let restored = renamed.with_references(Some(undo.clone()), Default::default());
        assert!(names(&restored).contains("demo:goblin"));
        assert!(undo.worker.is_completed());
        assert!(names(&restored).contains("demo:goblin"));
    }

    #[test]
    fn unbuilt_paths_preserve_extension_case_and_generator_boundaries() {
        for extension in ["js", "ts", "mjs", "mts"] {
            assert!(is_unbuilt_source(&format!("BP/name.gen.{extension}")));
            assert!(!is_unbuilt_source(&format!(
                "BP/name.gen/other.{extension}"
            )));
        }
        for path in ["a.bbmodel", "a.YaMl", ".yml", "dir.b/b.YML"] {
            assert!(is_unbuilt_source(path), "{path}");
        }
        for path in [
            "",
            "a.BBMODEL",
            "name.gen.TS",
            "yml",
            "a.json",
            "a.mcfunction",
        ] {
            assert!(!is_unbuilt_source(path), "{path}");
        }
    }

    #[test]
    fn shared_projections_follow_the_limits_and_kind_of_the_active_document() {
        let base = fixture_context(Default::default(), &[], Default::default())
            .with_build(BuildState::Complete);
        let projected = |kind: &str, size: &[u32]| {
            // Only a document with names has entries for them.
            let entries = |maximum: &u32| {
                let limit = json!({"type":"number","maximum":maximum});
                let limits = BTreeMap::from([("demo:size".to_owned(), limit)]);
                ("property".to_owned(), limits)
            };
            let names = |_: &u32| ("property".to_owned(), vec!["demo:size".to_owned()]);
            let context = base.with_active_parts(
                "BP/entities/demo.json".into(),
                None,
                Some(SchemaDocumentReferences {
                    kind: kind.into(),
                    values: size.iter().map(names).collect(),
                    schemas: size.iter().map(entries).collect(),
                }),
            );
            let schema = json!({"x-salp-reference":{
                "kind":"entity","key":"property","scope":"document","output":"properties",
                "check":"exists"
            }});
            let (schema, reads) = recording_reads(|| project(&context, schema, true));
            (schema, Arc::<[ContextRead]>::from(reads), context)
        };
        let documents = [
            ("entity", &[5][..]),
            ("entity", &[99]),
            ("entity", &[]),
            ("block", &[]),
        ];
        for (kind, size) in documents {
            let (schema, reads, _) = projected(kind, size);
            for (other_kind, other_size) in documents {
                let (other, _, context) = projected(other_kind, other_size);
                assert_eq!(
                    context.answers_match(&reads),
                    schema == other,
                    "{kind} {size:?} in {other_kind} {other_size:?}: {schema} and {other}"
                );
            }
        }
    }

    #[test]
    fn path_references_open_the_source_a_build_reads() {
        let spec: ReferencePath = serde_json::from_value(json!({
            "pack": "behaviorPack", "directory": "loot_tables",
            "extensions": [".json"], "output": "packRelative"
        }))
        .unwrap();
        let roots = PackRoots {
            behavior_pack: Some("BP".into()),
            ..Default::default()
        };
        let files: BTreeSet<String> = [
            "BP/loot_tables/commented.jsonc",
            "BP/loot_tables/plain.yaml",
            "BP/loot_tables/upper.JSON",
            "BP/loot_tables/boss.v2.json",
            "BP/subpacks/easy/loot_tables/other.json",
            "BP/subpacks/hard/loot_tables/hard.json",
        ]
        .map(String::from)
        .into();
        for (value, file) in [
            (
                "loot_tables/commented.json",
                Some("BP/loot_tables/commented.jsonc"),
            ),
            (
                "loot_tables/commented",
                Some("BP/loot_tables/commented.jsonc"),
            ),
            (
                "loot_tables/plain.yaml.json",
                Some("BP/loot_tables/plain.yaml"),
            ),
            (
                "loot_tables/hard.json",
                Some("BP/subpacks/hard/loot_tables/hard.json"),
            ),
            ("loot_tables/upper", Some("BP/loot_tables/upper.JSON")),
            ("loot_tables/boss.v2", Some("BP/loot_tables/boss.v2.json")),
            ("loot_tables/plain.json", None),
        ] {
            assert_eq!(
                resolve_reference_path_files(&spec, value, &roots, &files).as_deref(),
                file,
                "{value}"
            );
        }
    }

    #[test]
    fn relative_project_paths_take_the_longest_file_at_a_segment_boundary() {
        let roots = PackRoots::default();
        let files = BTreeSet::from([
            "BP/entities/a.json".to_owned(),
            "entities/a.json".to_owned(),
            "a.json".to_owned(),
        ]);
        for (active, expected) in [
            ("/home/me/project/BP/entities/a.json", "BP/entities/a.json"),
            ("BP/entities/a.json", "BP/entities/a.json"),
            ("/x/sub/entities/a.json", "entities/a.json"),
            ("C:\\project\\BP\\entities\\a.json", "BP/entities/a.json"),
            // A file name is not matched inside a longer segment; with no
            // match the path stays as it is.
            ("/x/xa.json", "x/xa.json"),
        ] {
            assert_eq!(
                relative_project_path(active, &files, &roots),
                expected,
                "{active}"
            );
        }
    }

    #[test]
    fn pack_texts_directory_follows_the_manifest_even_from_an_absolute_path() {
        let roots = PackRoots {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            skin_pack: Some("SP".into()),
            world_template: Some("WT".into()),
        };
        let files = BTreeSet::from([
            "BP/manifest.json".to_owned(),
            "BP/texts/en_US.lang".to_owned(),
            "RP/texts/en_US.lang".to_owned(),
            "manifest.json".to_owned(),
        ]);
        assert_eq!(
            pack_texts_directory(&relative_project_path(
                "/salp/workspace/demo/BP/manifest.json",
                &files,
                &roots,
            )),
            "BP/texts"
        );
        assert_eq!(
            pack_texts_directory(&relative_project_path("RP/manifest.json", &files, &roots)),
            "RP/texts"
        );
        assert_eq!(
            pack_texts_directory(&relative_project_path(
                "/tmp/SP/manifest.json",
                &BTreeSet::new(),
                &roots
            )),
            "SP/texts"
        );
        assert_eq!(
            pack_texts_directory(&relative_project_path(
                "WT/behavior_packs/demo/manifest.json",
                &BTreeSet::new(),
                &roots,
            )),
            "WT/behavior_packs/demo/texts"
        );
        assert!(path_in_directory("BP/texts/en_US.lang", "BP/texts"));
        assert!(!path_in_directory("RP/texts/en_US.lang", "BP/texts"));
        assert!(!path_in_directory("BP/texts_extra/en_US.lang", "BP/texts"));
        assert_eq!(pack_root(&roots, "resourcePack"), "RP");
        assert_eq!(
            pack_root(
                &PackRoots {
                    resource_pack: Some("custom/resource".into()),
                    ..Default::default()
                },
                "resourcePack"
            ),
            "custom/resource"
        );
        assert_eq!(
            query_pack_directory(
                &PackRoots {
                    behavior_pack: Some("BP".into()),
                    ..Default::default()
                },
                QueryScope::ResourcePack
            )
            .as_deref(),
            Some("RP")
        );
        assert_eq!(
            query_pack_directory(&roots, QueryScope::ResourcePack).as_deref(),
            Some("RP")
        );
    }

    #[test]
    fn completion_templates_do_not_constrain_persisted_identifiers() {
        let context = fixture_context(
            BedrockProjectSettings {
                namespace: Some("demo".into()),
                ..Default::default()
            },
            &[],
            PackRoots::default(),
        )
        .with_active_parts("BP/entities/my.entity.json".into(), None, None);
        let schema = json!({"x-salp-completion":{"source":"template","parts":[{"context":"project.namespace"},":",{"context":"file.stem"}]}});
        assert_eq!(
            project(&context, schema.clone(), false)["enum"],
            json!(["demo:my.entity"])
        );
        let validation = project(&context, schema, true);
        assert!(validation.get("enum").is_none());
        assert!(
            crate::catalog::TestValidator::new(&validation).is_valid(&json!("another:identifier"))
        );
    }

    #[test]
    fn reference_checks_accept_only_names_the_project_declares() {
        let context = fixture_context(Default::default(), &[], Default::default());
        let strict = project(
            &context,
            json!({"x-salp-reference":{"kind":"entity","key":"identifier","check":"exists"}}),
            true,
        );
        let validator =
            crate::catalog::TestValidator::with_context(&strict, Arc::new(context.clone()));
        assert!(!validator.is_valid(&json!("demo:missing")));
        let schema = json!({"x-salp-reference":{
            "kind":"entity","key":"identifier","check":"declared","declare":"entities"}});
        let findings = |settings: BedrockProjectSettings, name: &str| {
            let context = fixture_context(settings, &[], Default::default());
            let declared = project(&context, schema.clone(), true);
            crate::catalog::TestValidator::with_context(&declared, Arc::new(context))
                .findings(&json!(name))
        };
        let found = findings(Default::default(), "demo:external");
        assert_eq!(found.len(), 1, "{found:#?}");
        assert_eq!(found[0].code, "undeclared");
        let undeclared = found[0].declare.as_ref().unwrap();
        assert_eq!(
            (undeclared.list.as_str(), undeclared.name.as_str()),
            ("entities", "demo:external")
        );
        let settings = || BedrockProjectSettings {
            declared: BTreeMap::from([("entities".into(), BTreeSet::from(["demo:ext*".into()]))]),
            ..Default::default()
        };
        assert!(findings(settings(), "demo:external").is_empty());
        assert_eq!(findings(settings(), "demo:internal").len(), 1);
    }

    #[test]
    fn active_document_values_do_not_fetch_the_index_they_replace() {
        #[derive(Debug)]
        struct IndexedReads(std::sync::atomic::AtomicUsize);
        impl SchemaReferenceSource for IndexedReads {
            fn reference_values(&self, _: &str, _: Option<&str>, _: &str) -> Vec<String> {
                self.0.fetch_add(1, Ordering::Relaxed);
                vec!["indexed".into()]
            }
            fn block_state_domains(&self, _: &str) -> Option<BTreeMap<String, Vec<Value>>> {
                None
            }
        }
        let references = Arc::new(IndexedReads(std::sync::atomic::AtomicUsize::new(0)));
        let base = BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(references.clone()),
            Default::default(),
        );
        let context = base.with_active_parts(
            "BP/entities/one.json".into(),
            None,
            Some(SchemaDocumentReferences {
                kind: "entity".into(),
                values: BTreeMap::from([("event".into(), vec!["unsaved".into()])]),
                schemas: Default::default(),
            }),
        );
        let query = IndexQuery {
            kind: "entity".into(),
            key: "event".into(),
            scope: QueryScope::Document,
            ..Default::default()
        };
        assert_eq!(context.reference_values(&query), vec!["unsaved"]);
        assert!(context
            .reference_values(&IndexQuery {
                key: "missing".into(),
                ..query.clone()
            })
            .is_empty());
        assert!(context
            .reference_values(&IndexQuery {
                kind: "item".into(),
                ..query.clone()
            })
            .is_empty());
        assert_eq!(references.0.load(Ordering::Relaxed), 0);
        let indexed = base.with_active_parts("BP/entities/one.json".into(), None, None);
        assert_eq!(indexed.reference_values(&query), vec!["indexed"]);
        assert_eq!(references.0.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn document_queries_use_supplied_overlay_and_stay_local() {
        let references = Arc::new(References(BTreeMap::from([
            (
                (
                    "entity".into(),
                    "BP/entities/one.json".into(),
                    "event".into(),
                ),
                vec!["old".into()],
            ),
            (
                (
                    "entity".into(),
                    "BP/entities/two.json".into(),
                    "event".into(),
                ),
                vec!["other".into()],
            ),
        ])));
        let base = BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(references.clone()),
            Arc::new(BTreeMap::new()),
        );
        let context = base.with_active_parts(
            "BP/entities/one.json".into(),
            None,
            Some(SchemaDocumentReferences {
                kind: "entity".into(),
                values: BTreeMap::from([("event".into(), vec!["unsaved".into()])]),
                schemas: BTreeMap::new(),
            }),
        );
        let query = IndexQuery {
            kind: "entity".into(),
            key: "event".into(),
            scope: QueryScope::Document,
            ..Default::default()
        };
        assert_eq!(context.reference_values(&query), vec!["unsaved"]);
        // Project references retain the captured snapshot and include the other document.
        assert_eq!(
            context.reference_values(&IndexQuery {
                scope: QueryScope::Project,
                ..query
            }),
            vec!["old", "other"]
        );
        assert_eq!(
            references.reference_values("entity", Some("BP/entities/one.json"), "event"),
            vec!["old"]
        );
    }

    #[test]
    fn typed_property_reference_preserves_enums_and_numeric_ranges() {
        let context = fixture_context(Default::default(), &[], Default::default())
            .with_active_parts(
                "BP/entities/one.json".into(),
                None,
                Some(SchemaDocumentReferences {
                    kind: "entity".into(),
                    values: BTreeMap::from([(
                        "property".into(),
                        vec!["demo:mode".into(), "demo:level".into(), "demo:flag".into()],
                    )]),
                    schemas: BTreeMap::from([(
                        "property".into(),
                        BTreeMap::from([
                            ("demo:mode".into(), json!({"enum":["a","b"]})),
                            (
                                "demo:level".into(),
                                json!({"type":"number","minimum":1,"maximum":3}),
                            ),
                        ]),
                    )]),
                }),
            );
        let schema = project(
            &context,
            json!({"type":"object","x-salp-reference":{"kind":"entity","key":"property","scope":"document","output":"properties","check":"exists"}}),
            true,
        );
        let validator = crate::catalog::TestValidator::new(&schema);
        assert!(validator.is_valid(&json!({"demo:mode":"a","demo:level":2})));
        assert!(!validator.is_valid(&json!({"demo:mode":"missing"})));
        assert!(!validator.is_valid(&json!({"demo:level":4})));
    }

    #[test]
    fn numeric_version_ranges_compare_numbers_and_reject_invalid_bounds() {
        let range = json!({"minimum":"1.9.0","exclusiveMaximum":"1.26.0"});
        assert_eq!(version_range_matches(&range, "1.10.0"), Some(true));
        assert_eq!(version_range_matches(&range, "1.8.0"), Some(false));
        assert_eq!(version_range_matches(&range, "1.26.0"), Some(false));
        let mut bad = json!({"x-salp-version":{"minimum":"1.2"}});
        assert!(project_schema(&mut bad, &Default::default(), true).is_err());
    }

    #[test]
    fn version_checks_preserve_numeric_order_and_malformed_spec_behavior() {
        for (left, right, expected) in [
            ("1.9.0", "1.10.0", Some(std::cmp::Ordering::Less)),
            ("01.002.3", "1.2.3", Some(std::cmp::Ordering::Equal)),
            ("4294967295.0.0", "2.0.0", Some(std::cmp::Ordering::Greater)),
            ("4294967296.0.0", "2.0.0", None),
            ("1.2", "1.2.0", None),
            ("1.2.3.4", "1.2.3", None),
            ("1..3", "1.2.3", None),
            ("1.2.3-beta", "1.2.3", None),
        ] {
            assert_eq!(compare_versions(left, right), expected, "{left} vs {right}");
        }
        for spec in [
            Value::Null,
            json!({"minimum":1}),
            json!({"maximum":false}),
            json!({"exclusiveMaximum":[]}),
            json!({"target":"true"}),
            json!({"unknown":true}),
        ] {
            assert_eq!(version_range_matches(&spec, "1.2.3"), None, "{spec}");
            let mut schema = json!({"x-salp-version":spec});
            assert!(project_schema(&mut schema, &Default::default(), true).is_err());
        }
        assert_eq!(version_range_matches(&json!([]), "1.2.3"), Some(true));
        assert_eq!(
            version_range_matches(&json!({"minimum":null,"target":true}), "1.2.3"),
            Some(true)
        );
        assert_eq!(version_range_matches(&json!({}), "1.2"), None);
        assert_eq!(
            version_range_matches(&json!({"maximum":"1.2.3"}), "1.2.3"),
            Some(true)
        );
        assert_eq!(
            version_range_matches(&json!({"exclusiveMaximum":"1.2.3"}), "1.2.3"),
            Some(false)
        );
        // Preserve ordered checks: a failed lower bound short-circuits before
        // an invalid later bound. Projection still validates every bound.
        let spec = json!({"minimum":"9.0.0","maximum":"bad"});
        assert_eq!(version_range_matches(&spec, "1.2.3"), Some(false));
        assert_eq!(version_range_matches(&spec, "10.0.0"), None);
        assert!(project_schema(
            &mut json!({"x-salp-version":spec}),
            &Default::default(),
            true
        )
        .is_err());
    }

    #[test]
    fn target_version_inequality_allows_other_versions() {
        let context = fixture_context(
            BedrockProjectSettings {
                target_version: Some("1.26.60".into()),
                ..Default::default()
            },
            &[],
            Default::default(),
        );
        for (excluded, hidden) in [("1.26.50", false), ("1.26.60", true)] {
            let rule = json!({"x-salp-requires":{"targetVersion":["!=",excluded]}});
            let projected = project(&context, rule, false);
            assert_eq!(projected["doNotSuggest"] == true, hidden, "{excluded}");
        }
    }

    fn structure_query() -> IndexQuery {
        IndexQuery {
            path: Some(ReferencePath {
                pack: Some("behaviorPack".into()),
                directory: "structures".into(),
                extensions: vec![".mcstructure".into()],
                strip_extension: true,
                fallback: Some(".mcstructure".into()),
                output: FileOutput::StructureIdentifier,
                base: ReferencePathBase::Pack,
            }),
            ..Default::default()
        }
    }

    #[test]
    fn structure_identifiers_find_their_defining_file() {
        let paths = [
            "BP/structures/demo/town/house.mcstructure",
            "BP/structures/example.mcstructure",
            "BP/structures/mystructure/town/tower.mcstructure",
        ];
        let context = fixture_context(Default::default(), &paths, Default::default());
        let query = structure_query();
        let offered = context.reference_values(&query);
        for (id, path) in [
            ("demo:town/house", paths[0]),
            ("demo/town/house", paths[0]),
            ("mystructure:example", paths[1]),
            ("town/tower", paths[2]),
            ("mystructure:town/tower", paths[2]),
        ] {
            assert!(offered.iter().any(|value| value == id), "{id}");
            assert_eq!(context.defining_paths(&query, id), [path], "{id}");
        }
    }

    #[test]
    fn path_resolution_keeps_namespaces_separate() {
        let path = "BP/structures/demo/house.mcstructure";
        let context = fixture_context(Default::default(), &[path], Default::default());
        let query = structure_query();
        assert!(context
            .defining_paths(&query, "mystructure:demo/house")
            .is_empty());
    }

    #[test]
    fn path_resolution_handles_quoted_structure_arguments() {
        let path = "BP/structures/demo/house.mcstructure";
        let context = fixture_context(Default::default(), &[path], Default::default());
        let query = structure_query();
        assert_eq!(context.defining_paths(&query, r#""demo:house""#), [path]);
    }

    #[test]
    fn path_resolution_keeps_every_matching_pack_relative_name() {
        let context = fixture_context(
            Default::default(),
            &["packs/texts/art/texts/de_DE.lang"],
            PackRoots {
                behavior_pack: Some("packs".into()),
                resource_pack: Some("packs/texts/art".into()),
                ..Default::default()
            },
        );
        let schema = project(
            &context,
            json!({"x-salp-completion":{
                "source":"files", "directory":"texts", "extensions":["lang"], "stripExtension":true
            }}),
            false,
        );
        assert_eq!(
            editor_values(&context, &schema),
            json!(["art/texts/de_DE", "de_DE"])
        );
    }

    #[test]
    fn path_review_configured_pack_takes_precedence() {
        let context = fixture_context(
            Default::default(),
            &["BP/functions/start.mcfunction"],
            PackRoots {
                behavior_pack: Some("BP/functions".into()),
                ..Default::default()
            },
        );
        let schema = project(
            &context,
            json!({"x-salp-completion":{
                "source":"files","pack":"behaviorPack", "directory":"functions", "extensions":["mcfunction"], "stripExtension":true
            }}),
            false,
        );
        assert!(!editor_values(&context, &schema)
            .as_array()
            .is_some_and(|values| values.iter().any(|v| v == "start")));
    }

    #[test]
    fn unscoped_structure_aliases_keep_existing_configured_matches() {
        let custom = "custom/behavior/structures/mystructure/house.mcstructure";
        let context = fixture_context(
            Default::default(),
            &[
                custom,
                "BP/structures/house.mcstructure",
                "BP/structures/shed.mcstructure",
            ],
            PackRoots {
                behavior_pack: Some("custom/behavior".into()),
                ..Default::default()
            },
        );
        let mut query = structure_query();
        query.path.as_mut().unwrap().pack = None;
        assert_eq!(context.defining_paths(&query, "house"), [custom]);
        assert_eq!(
            context.defining_paths(&query, "shed"),
            ["BP/structures/shed.mcstructure"]
        );
    }

    #[test]
    fn structure_aliases_follow_completion_extension_precedence() {
        let short = "BP/structures/house.mcstructure.mcstructure";
        let nested = "BP/structures/mystructure/house.mcstructure";
        let context = fixture_context(Default::default(), &[short, nested], Default::default());
        let mut query = structure_query();
        let name = "mystructure:house.mcstructure";
        for (strip, expected) in [(true, short), (false, nested)] {
            query.path.as_mut().unwrap().strip_extension = strip;
            assert!(context
                .reference_values(&query)
                .iter()
                .any(|entry| entry == name));
            assert_eq!(context.defining_paths(&query, name), [expected]);
            assert_eq!(
                context.defining_paths(&query, "house.mcstructure"),
                [expected]
            );
        }
    }

    #[test]
    fn structure_aliases_without_fallback_only_match_supported_extensions() {
        let short = "BP/structures/house.mcstructure.mcstructure";
        let nested = "BP/structures/mystructure/house.mcstructure";
        let json = "BP/structures/demo/house.json";
        let context = fixture_context(
            Default::default(),
            &[short, nested, json],
            Default::default(),
        );
        let mut query = structure_query();
        query.path.as_mut().unwrap().fallback = None;
        assert_eq!(
            context.defining_paths(&query, "mystructure:house.mcstructure"),
            [short]
        );
        assert!(context.defining_paths(&query, "demo:house.json").is_empty());
    }

    #[test]
    fn structure_file_extensions_follow_the_query() {
        let path = "BP/structures/demo/house.mcstructure";
        let doubled = "BP/structures/demo/house.mcstructure.mcstructure";
        let mut query = structure_query();
        query.path.as_mut().unwrap().strip_extension = false;
        let context = fixture_context(Default::default(), &[path], Default::default());
        for name in ["demo/house.mcstructure", "demo:house.mcstructure"] {
            assert!(context
                .reference_values(&query)
                .iter()
                .any(|entry| entry == name));
            assert_eq!(context.defining_paths(&query, name), [path]);
        }
        let context = fixture_context(Default::default(), &[path, doubled], Default::default());
        assert_eq!(
            context.defining_paths(&query, "demo:house.mcstructure"),
            [path]
        );
        query.path.as_mut().unwrap().strip_extension = true;
        assert_eq!(
            context.defining_paths(&query, "demo:house.mcstructure"),
            [doubled]
        );
    }

    #[test]
    fn path_review_dotted_structure_matches_the_structure_file() {
        let path = "BP/structures/demo/house.json.mcstructure";
        let context = fixture_context(
            Default::default(),
            &["BP/structures/demo/house.json", path],
            Default::default(),
        );
        let query = structure_query();
        assert!(context
            .reference_values(&query)
            .iter()
            .any(|id| id == "demo:house.json"));
        assert_eq!(context.defining_paths(&query, "demo:house.json"), [path]);
    }

    #[test]
    fn path_resolution_does_not_reinterpret_a_pack_as_a_directory() {
        let context = fixture_context(
            Default::default(),
            &["functions/start.mcfunction"],
            PackRoots {
                behavior_pack: Some("functions".into()),
                ..Default::default()
            },
        );
        let schema = project(
            &context,
            json!({"x-salp-completion":{
                "source":"files","pack":"behaviorPack", "directory":"functions", "extensions":["mcfunction"], "stripExtension":true
            }}),
            false,
        );
        assert!(!editor_values(&context, &schema)
            .as_array()
            .is_some_and(|values| values.iter().any(|v| v == "start")));
    }

    #[test]
    fn overlapping_pack_roots_keep_directory_completions() {
        let context = fixture_context(
            Default::default(),
            &["packs/art/texts/de_DE.lang", "packs/texts/en_US.lang"],
            PackRoots {
                behavior_pack: Some("packs".into()),
                resource_pack: Some("packs/art".into()),
                ..Default::default()
            },
        );
        let schema = project(
            &context,
            json!({"x-salp-completion":{
                "source":"files", "directory":"texts", "extensions":["lang"], "stripExtension":true
            }}),
            false,
        );
        assert_eq!(editor_values(&context, &schema), json!(["de_DE", "en_US"]));
    }

    #[test]
    fn requirements_hide_unavailable_fields_and_compose_with_references() {
        let context = fixture_context(
            BedrockProjectSettings {
                target_version: Some("1.26.50".into()),
                ..Default::default()
            },
            &[],
            Default::default(),
        );
        let schema =
            json!({"$ref":"other.json","x-salp-requires":{"targetVersion":[">=","1.26.60"]}});
        let schema = project(&context, schema, false);
        assert_eq!(schema["doNotSuggest"], true);
        assert!(schema.get("$ref").is_none());
        assert_eq!(schema["allOf"][0]["$ref"], "other.json");
    }

    #[test]
    fn format_version_requirements_stay_shared_and_unprojected() {
        let requires = |rule: Value| json!({"x-salp-requires": {"formatVersion": rule}});
        for rule in [
            json!(">=1.26.30"),
            json!([">=", "beta"]),
            json!(["~", "1.26.30"]),
        ] {
            assert!(project_schema(&mut requires(rule), &Default::default(), true).is_err());
        }
        let gated = requires(json!({"minimum": "1.26.30"}));
        let object = gated.as_object().unwrap();
        assert!(!reads_context(object, "x-salp-requires"));
        let mixed = json!({"x-salp-requires": {
            "formatVersion": {"minimum": "1.26.30"},
            "targetVersion": [">=", "1.26.30"]
        }});
        assert!(reads_context(mixed.as_object().unwrap(), "x-salp-requires"));
        // An older document never projects the bound away: it is checked
        // where the document is read.
        let context = BedrockSchemaContext::default().with_active_parts(
            "BP/entities/old.json".into(),
            Some("1.26.20"),
            None,
        );
        assert_eq!(project(&context, gated.clone(), true), gated);
        let mut referenced =
            json!({"$ref": "other.json", "x-salp-requires": gated["x-salp-requires"]});
        compose_requirements(&mut referenced).unwrap();
        assert_eq!(
            referenced,
            json!({"x-salp-requires": gated["x-salp-requires"], "allOf": [{"$ref": "other.json"}]})
        );
        let requirement = |version| {
            format_requirement(crate::schema_ir::SchemaArc::from_value(&gated).get())
                .unwrap()
                .admits(version)
        };
        assert!(!requirement(Some("1.26.20")));
        assert!(requirement(Some("1.26.30")));
        assert!(!requirement(Some("beta")));
        assert!(requirement(None));
        let legacy = json!({"x-salp-requires": {"formatVersion": {
            "minimum": "1.10.0",
            "exclusiveMaximum": "1.20.0"
        }}});
        let legacy =
            format_requirement(crate::schema_ir::SchemaArc::from_value(&legacy).get()).unwrap();
        assert!(legacy.admits(Some("1.10")));
        assert!(!legacy.admits(Some("1.20.0")));
        assert!(!legacy.admits(Some("1.8.0")));
        assert_eq!(legacy.to_string(), ">= 1.10.0 and < 1.20.0");

        let beta = requires(json!("beta"));
        assert_eq!(project(&context, beta.clone(), true), beta);
        let beta =
            format_requirement(crate::schema_ir::SchemaArc::from_value(&beta).get()).unwrap();
        assert!(beta.admits(Some("beta")));
        assert!(!beta.admits(Some("1.26.70")));
        assert!(!beta.admits(None));

        let including_beta = requires(json!({"minimum": "1.26.30", "includeBeta": true}));
        assert_eq!(
            project(&context, including_beta.clone(), true),
            including_beta
        );
        let including_beta =
            format_requirement(crate::schema_ir::SchemaArc::from_value(&including_beta).get())
                .unwrap();
        assert!(including_beta.admits(Some("beta")));
        assert!(!including_beta.admits(Some("1.26.20")));
    }

    #[test]
    fn unknown_keywords_and_providers_are_reported_without_interpreting_examples() {
        for mut schema in [
            json!({"x-salp-completion":{"source":"javascript"}}),
            json!({"x-salp-reference":{"kind":"entity","key":"identifier","typo":true}}),
            json!({"x-salp-reference":["entity","identifier"]}),
            json!({"x-salp-index":{"key":"id","script":"anything"}}),
            json!({"x-salp-requires":{"targetVerison":[">=","1.0.0"]}}),
        ] {
            assert!(project_schema(&mut schema, &Default::default(), false).is_err());
        }
        let schema = json!({"examples":[{"x-salp-completion":{"source":"literal user content"}}]});
        assert_eq!(project(&Default::default(), schema.clone(), true), schema);
    }

    #[test]
    fn nested_extensions_validate_through_recursive_refs_and_conditionals() {
        let references = References(BTreeMap::from([(
            (
                "entity".into(),
                "BP/entities/example.json".into(),
                "event".into(),
            ),
            vec!["demo:tick".into()],
        )]));
        let context = BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(Arc::new(references)),
            Arc::new(BTreeMap::new()),
        );
        let reference = json!({"x-salp-reference":{
            "kind":"entity", "key":"event", "check":"exists"
        }});
        let authored = json!({
            "$ref":"#/definitions/node",
            "definitions":{"node":{
                "type":"object", "required":["event"],
                "properties":{
                    "event":{"oneOf":[reference, {
                        "type":"object", "required":["name"], "properties":{"name":reference}
                    }]},
                    "next":{"anyOf":[{"type":"null"},{"$ref":"#/definitions/node"}]}
                },
                "allOf":[{
                    "if":{"properties":{"event":{"type":"object"}},"required":["event"]},
                    "then":{"required":["format"],"properties":{"format":{
                        "x-salp-version":{"minimum":"1.26.50","maximum":"1.26.50"}
                    }}}
                }]
            }}
        });
        let context = Arc::new(context);
        for validation in [false, true] {
            let schema = project(&context, authored.clone(), validation);
            let event = schema.pointer("/definitions/node/properties/event/oneOf/0");
            // Validators and editor features both read the context's shared
            // list instead of an inline `enum` copy.
            assert!(event.and_then(|event| event.get("enum")).is_none());
            let query: IndexQuery = serde_json::from_value(
                event
                    .and_then(|event| event.get(REFERENCE_SET_KEYWORD))
                    .unwrap()
                    .clone(),
            )
            .unwrap();
            assert_eq!(context.reference_values(&query), ["demo:tick"]);
            let validator =
                crate::catalog::TestValidator::with_context(&schema, Arc::clone(&context));
            for valid in [
                json!({"event":"demo:tick","next":null}),
                json!({"event":"demo:tick","next":{"event":{"name":"demo:tick"},"format":"1.26.50"}}),
            ] {
                assert!(
                    validator.is_valid(&valid),
                    "validation={validation}: {valid}"
                );
            }
            for invalid in [
                json!({"event":"missing"}),
                json!({"event":"demo:tick","next":{"event":{"name":"missing"},"format":"1.26.50"}}),
                json!({"event":{"name":"demo:tick"}}),
                json!({"event":{"name":"demo:tick"},"format":"1.26.40"}),
            ] {
                assert!(
                    !validator.is_valid(&invalid),
                    "validation={validation}: {invalid}"
                );
            }
        }
    }

    fn draft7_validator(schema: &Value) -> crate::catalog::TestValidator {
        crate::catalog::TestValidator::new(schema)
    }

    #[test]
    fn combined_requirements_gate_only_the_field_and_preserve_ref_constraints() {
        let authored = json!({
            "type":"object", "definitions":{"level":{"type":"integer","minimum":1}},
            "properties":{"level":{
                "$ref":"#/definitions/level", "allOf":[{"maximum":3}],
                "x-salp-requires":{"targetVersion":[">=","1.26.50"],
                    "experimentalGameplay":["upcomingCreatorFeatures"],"bdsProject":true}
            }}
        });
        for (version, experiment, bds, available) in [
            ("1.26.50", true, true, true),
            ("1.26.40", true, true, false),
            ("1.26.50", false, true, false),
            ("1.26.50", true, false, false),
        ] {
            let context = fixture_context(
                BedrockProjectSettings {
                    target_version: Some(version.into()),
                    experimental_gameplay: BTreeMap::from([(
                        "upcomingCreatorFeatures".into(),
                        experiment,
                    )]),
                    bds_project: Some(bds),
                    ..Default::default()
                },
                &[],
                Default::default(),
            );
            let completion = project(&context, authored.clone(), false);
            assert_eq!(
                completion["properties"]["level"]["doNotSuggest"] == true,
                !available
            );
            let validation = project(&context, authored.clone(), true);
            let validator = draft7_validator(&validation);
            assert!(
                validator.is_valid(&json!({})),
                "a gated optional field must not reject its container"
            );
            assert_eq!(validator.is_valid(&json!({"level":2})), available);
            for value in [json!(0), json!(4), json!("2")] {
                assert!(!validator.is_valid(&json!({"level":value})));
            }
            assert_eq!(
                validation["properties"]["level"]["allOf"]
                    .as_array()
                    .unwrap()
                    .len(),
                2
            );
        }
    }

    #[test]
    fn literal_defaults_examples_and_snippets_are_preserved_in_both_projections() {
        // These intentionally malformed annotations are user data, not schemas.
        let literal = json!({"properties":{"x-salp-reference":{"kind":"missing"}},
            "x-salp-completion":{"source":"not-a-provider"},"x-salp-unknown":true});
        let authored = json!({"type":"object", "properties":{"value":{
            "type":"string", "x-salp-completion":{"source":"template","parts":["suggestion"]},
            "default":literal,"examples":[literal],"defaultSnippets":[{"body":literal}]
        }}});
        let context = BedrockSchemaContext::default();
        for validation in [false, true] {
            let schema = project(&context, authored.clone(), validation);
            for annotation in ["default", "examples", "defaultSnippets"] {
                assert_eq!(
                    schema["properties"]["value"][annotation],
                    authored["properties"]["value"][annotation]
                );
            }
            assert_eq!(
                schema["properties"]["value"].get("enum").is_some(),
                !validation
            );
            if validation {
                assert!(draft7_validator(&schema).is_valid(&json!({"value":"persisted"})));
            }
        }
    }

    #[test]
    fn semantic_file_inputs_preserve_pack_paths_and_project_format_versions() {
        let context = fixture_context(
            BedrockProjectSettings {
                namespace: Some("demo".into()),
                target_version: Some("1.20.50".into()),
                ..Default::default()
            },
            &[
                "BP/functions/a/test.mcfunction",
                "BP/structures/demo/town/house.mcstructure",
                "BP/structures/example.mcstructure",
                "BP/loot_tables/entities/meteor.json",
            ],
            Default::default(),
        );
        for (schema, expected) in [
            (
                json!({"x-salp-completion":{"source":"files","pack":"behaviorPack","directory":"functions","extensions":["mcfunction"],"stripExtension":true}}),
                json!(["a/test"]),
            ),
            (
                json!({"x-salp-completion":{"source":"files","pack":"behaviorPack","directory":"structures","extensions":["mcstructure"],"stripExtension":true,"output":"structureIdentifier"}}),
                json!([
                    "demo/town/house",
                    "demo:town/house",
                    "example",
                    "mystructure:example"
                ]),
            ),
            (
                json!({"x-salp-completion":{"source":"files","pack":"behaviorPack","directory":"loot_tables","extensions":["json"],"output":"packRelative"}}),
                json!(["loot_tables/entities/meteor.json"]),
            ),
        ] {
            let projected = project(&context, schema, false);
            assert_eq!(editor_values(&context, &projected), expected);
        }
        let formats = project(
            &context,
            json!({"x-salp-completion":{"source":"formatVersions"}}),
            false,
        );
        let formats = editor_values(&context, &formats);
        let versions = formats.as_array().unwrap();
        assert!(versions.contains(&json!("1.20.50")));
        assert!(!versions.contains(&json!("1.21.80")));
    }

    #[test]
    fn semantic_providers_project_active_recipe_keys_and_custom_components() {
        let context = BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            None,
            Arc::new(BTreeMap::from([(
                "block".into(),
                BTreeSet::from(["demo:activate".into()]),
            )])),
        )
        .with_active_parts(
            "BP/recipes/demo.json".into(),
            None,
            Some(SchemaDocumentReferences {
                kind: "recipe".into(),
                values: BTreeMap::from([("recipeKey".into(), vec!["A".into(), "B".into()])]),
                schemas: BTreeMap::new(),
            }),
        );
        let keys = project(
            &context,
            json!({"x-salp-reference":{"kind":"recipe","key":"recipeKey","scope":"document","check":"exists"}}),
            false,
        );
        assert_eq!(editor_values(&context, &keys), json!(["A", "B"]));
        let components = project(
            &context,
            json!({"x-salp-completion":{"source":"provider","provider":"customComponents","kind":"block"}}),
            false,
        );
        assert!(components["properties"].get("demo:activate").is_some());
    }

    #[test]
    fn unchecked_translation_reference_suggests_without_constraining_values() {
        let references = References(BTreeMap::from([(
            ("lang".into(), "RP/texts/en_US.lang".into(), "key".into()),
            vec!["tile.demo.name".into(), "item.only.de".into()],
        )]));
        let context = BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(Arc::new(references)),
            Arc::new(BTreeMap::new()),
        );
        let schema = json!({"type":"string","x-salp-reference":{"kind":"lang","key":"key"}});
        assert_eq!(
            editor_values(&context, &project(&context, schema.clone(), false)),
            json!(["item.only.de", "tile.demo.name"])
        );
        let validation = project(&context, schema, true);
        assert!(validation.get("enum").is_none());
        assert!(validation.get(REFERENCE_SET_KEYWORD).is_none());
        assert!(crate::catalog::TestValidator::new(&validation).is_valid(&json!("Hello there")));
    }

    #[test]
    fn reference_projections_support_properties_as_well_as_values() {
        let references = References(BTreeMap::from([(
            ("block".into(), "BP/blocks/demo.json".into(), "event".into()),
            vec!["demo:on_activate".into()],
        )]));
        let context = BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(Arc::new(references)),
            Arc::new(BTreeMap::new()),
        );
        let result = project(
            &context,
            json!({"x-salp-reference":{"kind":"block","key":"event","output":"properties"}}),
            false,
        );
        assert!(result["properties"].get("demo:on_activate").is_some());
    }

    #[test]
    fn every_authored_extension_has_valid_typed_configuration() {
        // The installed bundle holds only the IR; the sources are the
        // checkout's, as the bundle compiler reads them (expanded).
        let sources = crate::compiled::json_sources();
        assert!(sources.len() > 1000, "{} documents", sources.len());
        for (key, source) in sources {
            let schema = crate::catalog::sources::parse(key, source).unwrap();
            for validation in [false, true] {
                project_schema(&mut schema.clone(), &Default::default(), validation)
                    .unwrap_or_else(|error| panic!("{key}: {error}"));
            }
        }
    }
}

#[cfg(test)]
mod request_tests {
    use super::test_inputs::context as fixture_context;
    use super::*;

    #[test]
    fn incomplete_documents_still_have_file_identity_suggestions() {
        let context = fixture_context(Default::default(), &[], Default::default())
            .with_active_parts("BP/entities/unfinished.json".into(), None, None);
        let mut schema =
            json!({"x-salp-completion":{"source":"template","parts":[{"context":"file.stem"}]}});
        project_schema(&mut schema, &context, false).unwrap();
        assert_eq!(schema["enum"], json!(["unfinished"]));
    }

    #[test]
    fn uuid_suggestions_are_valid_fresh_values_and_never_validation_enums() {
        let context = BedrockSchemaContext::default();
        let first = context.completion(&CompletionSource::Uuid);
        let second = context.completion(&CompletionSource::Uuid);
        assert_ne!(first, second);
        assert!(uuid::Uuid::parse_str(first["enum"][0].as_str().unwrap()).is_ok());
        let mut schema =
            json!({"type":"string","format":"uuid","x-salp-completion":{"source":"uuid"}});
        project_schema(&mut schema, &context, true).unwrap();
        assert!(schema.get("enum").is_none());
    }

    #[test]
    fn file_queries_respect_custom_pack_roots_and_exclude_the_other_pack() {
        let context = fixture_context(
            Default::default(),
            &[
                "custom/resource/textures/demo.png",
                "custom/behavior/textures/other.png",
            ],
            PackRoots {
                behavior_pack: Some("custom/behavior".into()),
                resource_pack: Some("custom/resource".into()),
                ..Default::default()
            },
        );
        let mut schema = json!({"x-salp-completion":{"source":"files","pack":"resourcePack","directory":"textures","extensions":["png"],"stripExtension":true,"output":"packRelative"}});
        project_schema(&mut schema, &context, false).unwrap();
        assert_eq!(editor_values(&context, &schema), json!(["textures/demo"]));
    }

    #[test]
    fn pack_agnostic_file_references_resolve_default_subpacks_after_configured_roots() {
        let custom = "custom/resource/texts/common.lang";
        let subpack = "BP/subpacks/demo/texts/legacy.lang";
        let context = fixture_context(
            Default::default(),
            &[custom, subpack, "BP/texts/common.lang"],
            PackRoots {
                behavior_pack: Some("custom/behavior".into()),
                resource_pack: Some("custom/resource".into()),
                ..Default::default()
            },
        );
        let mut query = IndexQuery {
            path: Some(ReferencePath {
                pack: None,
                directory: "texts".into(),
                extensions: vec![".lang".into()],
                strip_extension: true,
                fallback: None,
                output: FileOutput::Relative,
                base: ReferencePathBase::Pack,
            }),
            ..Default::default()
        };
        assert_eq!(context.defining_paths(&query, "common"), [custom]);
        assert!(context
            .reference_values(&query)
            .iter()
            .any(|entry| entry == "legacy"));
        assert_eq!(context.defining_paths(&query, "legacy"), [subpack]);
        query.path.as_mut().unwrap().pack = Some("behaviorPack".into());
        assert!(context.defining_paths(&query, "legacy").is_empty());
    }

    #[test]
    fn pack_agnostic_file_queries_use_all_roots_and_directory_boundaries() {
        let paths = [
            "custom/behavior/texts/b.lang",
            "custom/resource/texts/r.lang",
            "custom/skin/texts/s.lang",
            "custom/world/texts/w.lang",
            "BP/texts/bp.lang",
            "BP/subpacks/demo/texts/legacy.lang",
            "RP/texts/rp.lang",
            "SP/texts/sp.lang",
            "WT/texts/wt.lang",
            "texts/relative.lang",
            "custom/resource-other/texts/excluded.lang",
            "unrelated/texts/excluded.lang",
            "custom/resource/texts/ignored.txt",
        ];
        let context = fixture_context(
            Default::default(),
            &paths,
            PackRoots {
                behavior_pack: Some("custom/behavior".into()),
                resource_pack: Some("custom/resource/".into()),
                skin_pack: Some("custom/skin".into()),
                world_template: Some("custom/world".into()),
            },
        );
        let mut schema = json!({"x-salp-completion":{
            "source":"files", "directory":"texts", "extensions":["lang"], "stripExtension":true
        }});
        project_schema(&mut schema, &context, false).unwrap();
        assert_eq!(
            editor_values(&context, &schema),
            json!(["b", "bp", "legacy", "r", "relative", "rp", "s", "sp", "w", "wt"])
        );
        let catalog = crate::BedrockCatalog::bundled().unwrap();
        let metadata = catalog
            .resolve_schema(
                "/data/bedrock/schema/langDef/main.json",
                Some(&catalog.validation_context(Arc::new(context.clone()))),
            )
            .and_then(|schema| {
                schema.value_metadata(
                    &[salp_json::JsonPathSegment::ArrayIndex(0)],
                    Some(&json!([""])),
                )
            })
            .unwrap();
        assert!(metadata
            .iter()
            .flat_map(|property| &property.value_options)
            .any(|option| option.value == "r"));
    }

    #[test]
    fn active_overlays_reverify_shared_reads_after_document_changes() {
        let base = fixture_context(Default::default(), &[], Default::default());
        let overlay = |event: &str| {
            base.with_active_parts(
                "BP/entities/demo.json".into(),
                None,
                Some(SchemaDocumentReferences {
                    kind: "entity".into(),
                    values: BTreeMap::from([("event".into(), vec![event.into()])]),
                    schemas: BTreeMap::new(),
                }),
            )
        };
        let query = IndexQuery {
            kind: "entity".into(),
            key: "event".into(),
            scope: QueryScope::Document,
            ..Default::default()
        };
        let first = overlay("old");
        let (_, reads) = recording_reads(|| first.reference_values(&query));
        let reads: Arc<[ContextRead]> = reads.into();
        assert!(first.answers_match(&reads));
        assert!(overlay("old").answers_match(&reads));

        let changed = overlay("new");
        assert_eq!(changed.reference_values(&query), vec!["new"]);
        assert!(!changed.answers_match(&reads));
        // A negative result is also local to the overlay that checked it.
        assert!(changed
            .with_active_parts(
                "BP/entities/demo.json".into(),
                None,
                first.active_entry.as_deref().cloned(),
            )
            .answers_match(&reads));
    }

    #[test]
    fn context_ids_survive_allocation_reuse_and_active_overlay_changes() {
        let first = fixture_context(Default::default(), &[], Default::default()).id;
        let next = fixture_context(Default::default(), &[], Default::default());
        assert_ne!(first, next.id);
        assert_ne!(
            next.id,
            next.with_active_parts("BP/entities/demo.json".into(), None, None)
                .id
        );
    }
}

#[cfg(test)]
mod composition_tests {
    use super::test_inputs::{context as fixture_context, References};
    use super::*;
    use crate::BedrockCatalog;

    #[test]
    fn unknown_engine_patch_is_not_invented_as_a_document_format() {
        let context = fixture_context(
            BedrockProjectSettings {
                target_version: Some("1.26.52".into()),
                ..Default::default()
            },
            &[],
            Default::default(),
        );
        let mut schema = json!({"x-salp-version":{"target":true}});
        project_schema(&mut schema, &context, true).unwrap();
        let validator = crate::catalog::TestValidator::new(&schema);
        assert!(validator.is_valid(&json!("1.26.50")));
        assert!(!validator.is_valid(&json!("1.26.52")));
        assert!(!validator.is_valid(&json!("1.26.60")));
    }

    #[test]
    fn query_assertions_compose_with_existing_constraints() {
        let context = fixture_context(Default::default(), &[], Default::default());
        let mut schema =
            json!({"enum":["1.26.0"],"x-salp-version":{"minimum":"1.26.0","maximum":"1.26.60"}});
        project_schema(&mut schema, &context, true).unwrap();
        assert_eq!(schema["enum"], json!(["1.26.0"]));
    }

    #[test]
    fn standalone_uuid_completion_remains_fresh_through_catalog_caches() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let first = catalog
            .resolve_schema("/data/bedrock/schema/general/uuid.json", None)
            .and_then(|schema| schema.value_completions(&[], None::<&serde_json::Value>, "", 8))
            .unwrap();
        let second = catalog
            .resolve_schema("/data/bedrock/schema/general/uuid.json", None)
            .and_then(|schema| schema.value_completions(&[], None::<&serde_json::Value>, "", 8))
            .unwrap();
        assert!(!first.options.is_empty());
        assert_ne!(first.options, second.options);
    }

    #[test]
    fn reference_set_descriptions_use_feature_labels_and_defining_paths() {
        let references = Arc::new(References(BTreeMap::from([
            (
                (
                    "item".into(),
                    "BP/items/new.json".into(),
                    "identifier".into(),
                ),
                vec!["demo:sword".into()],
            ),
            (
                (
                    "entity".into(),
                    "BP/entities/cow.json".into(),
                    "family".into(),
                ),
                vec!["mob".into()],
            ),
            (
                (
                    "entity".into(),
                    "BP/entities/pig.json".into(),
                    "family".into(),
                ),
                vec!["mob".into()],
            ),
        ])));
        let context = BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(references),
            Arc::new(BTreeMap::new()),
        );
        let labels = |kind: &str| match kind {
            "item" => "Item".into(),
            "entity" => "Behavior".into(),
            other => other.to_owned(),
        };
        let units = |kind: &str| match kind {
            "entity" => "behaviors".into(),
            other => format!("{other}s"),
        };
        let item = context.reference_set_descriptions(
            &IndexQuery {
                kind: "item".into(),
                key: "identifier".into(),
                ..Default::default()
            },
            &labels,
            &units,
        );
        assert_eq!(
            item.get("demo:sword").as_deref(),
            Some("Item · BP/items/new.json")
        );
        let family = context.reference_set_descriptions(
            &IndexQuery {
                kind: "entity".into(),
                key: "family".into(),
                ..Default::default()
            },
            &labels,
            &units,
        );
        assert_eq!(family.get("mob").as_deref(), Some("Family · 2 behaviors"));
        assert_eq!(item.get("demo:missing"), None);
        assert_eq!(
            item.get("demo:sword").as_deref(),
            Some("Item · BP/items/new.json")
        );
    }

    #[test]
    fn sorted_file_queries_match_path_resolution_across_subpacks() {
        let files: Arc<BTreeSet<String>> = Arc::new(BTreeSet::from([
            "BP/functions/a.mcfunction".into(),
            "BP/subpacks/hard/functions/b.mcfunction".into(),
            "RP/textures/blocks/stone.PNG".into(),
            "RP/textures/blocks/dirt.png".into(),
            "RP/subpacks/hd/textures/blocks/glass.png".into(),
            "RP/subpacks/hd/textures/blocks/dirt.png".into(),
            "BP/loot_tables/chests/bonus.jsonc".into(),
            "textures/bare.png".into(),
        ]));
        let roots = PackRoots {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            ..Default::default()
        };
        let context = BedrockSchemaContext::new(
            Default::default(),
            files,
            roots,
            None,
            Arc::new(BTreeMap::new()),
        );
        let tex_query = IndexQuery {
            path: Some(ReferencePath {
                pack: Some("resourcePack".into()),
                directory: "textures/blocks".into(),
                extensions: vec![".png".into()],
                strip_extension: true,
                fallback: None,
                output: FileOutput::PackRelative,
                base: ReferencePathBase::Pack,
            }),
            ..Default::default()
        };
        assert_eq!(
            context.reference_values(&tex_query),
            vec![
                "textures/blocks/dirt",
                "textures/blocks/glass",
                "textures/blocks/stone",
            ]
        );
        for (value, path) in [
            ("textures/blocks/dirt", "RP/textures/blocks/dirt.png"),
            (
                "textures/blocks/glass",
                "RP/subpacks/hd/textures/blocks/glass.png",
            ),
            ("textures/blocks/stone", "RP/textures/blocks/stone.PNG"),
        ] {
            assert_eq!(context.defining_paths(&tex_query, value), [path]);
        }
    }

    #[test]
    fn reference_hover_distinguishes_identity_from_membership() {
        let references = Arc::new(References(BTreeMap::from([
            (
                (
                    "item".into(),
                    "BP/items/new.json".into(),
                    "identifier".into(),
                ),
                vec!["demo:sword".into()],
            ),
            (
                (
                    "entity".into(),
                    "BP/entities/cow.json".into(),
                    "family".into(),
                ),
                vec!["mob".into()],
            ),
            (
                (
                    "entity".into(),
                    "BP/entities/pig.json".into(),
                    "family".into(),
                ),
                vec!["mob".into()],
            ),
        ])));
        let context = BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(references),
            Arc::new(BTreeMap::new()),
        );
        let catalog = crate::BedrockCatalog::bundled().unwrap();
        let uri = |path: &str| Some(format!("file:///workspace/{path}"));
        let query = |kind: &str, key: &str| IndexQuery {
            kind: kind.into(),
            key: key.into(),
            ..Default::default()
        };
        let identity = catalog
            .reference_hover(&[query("item", "identifier")], "demo:sword", &context, &uri)
            .unwrap();
        assert!(identity.contains("`demo:sword`"), "{identity}");
        assert!(
            identity.contains("[Go to file](file:///workspace/BP/items/new.json)"),
            "{identity}"
        );
        let membership = catalog
            .reference_hover(&[query("entity", "family")], "mob", &context, &uri)
            .unwrap();
        assert!(membership.contains("Defined in 2"), "{membership}");
        assert!(
            membership.contains("file:///workspace/BP/entities/pig.json"),
            "{membership}"
        );
        assert!(catalog
            .reference_hover(
                &[query("item", "identifier")],
                "demo:missing",
                &context,
                &uri
            )
            .is_none());
    }
}

//! What results are made from, and which edits change it.
//!
//! An [`Input`] is a view of the project that gives only what its effects
//! stand for. When you make one give more, extend the comparison that finds
//! its effect: [`row_effects`] and [`file_effects`] for what files say,
//! [`Facts::apply`] for the rest.

use super::{Facts, Pack, SchemaContexts};
use crate::file_facts;
use crate::index_facts::indexing_catalog;
use crate::index_queries::{name_words, SourceFile};
use crate::name_words::{NameWords, WordCounts};
use crate::pack_spider::{is_resolution_catalog_type, SharedLightningEntry};
use crate::project_index::{BedrockLanguageInputs, ProjectTranslations};
use crate::translation_uses::{AuthoredKey, ContentKind};
use crate::unbuilt::UnbuiltFiles;
use crate::{
    BedrockProjectSettings, BedrockSchemaContext, LightningFileEntry, LightningStore, PackRoots,
    WorldBlockSources,
};
use salp_bedrock_catalog::{FileClassification, Names, TRANSFORMED_KEY};
use salp_json::JsonDocument;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// Several [`Effect`]s, one bit each.
pub(crate) type Effects = u16;

/// What an edit can change for others.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u16)]
pub(crate) enum Effect {
    /// A path was added or removed.
    Files = 1,
    /// The words in which commands, scripts and JSON UI can name a file.
    Mentions = 1 << 1,
    /// What the index reads of a file, even if only its place in the text.
    Rows = 1 << 2,
    /// Which entities, items and blocks there are, or which kinds of files a
    /// build may still change. Comes with `Rows`.
    Content = 1 << 3,
    /// What schemas read of a file. Comes with `Rows`.
    Names = 1 << 4,
    /// A `.lang` file or `languages.json`.
    Languages = 1 << 5,
    /// The words in which a translation key can be used.
    Words = 1 << 6,
    /// A file that jigsaw structures are made of.
    Jigsaw = 1 << 7,
    /// A document that block previews read.
    Blocks = 1 << 8,
    /// Settings, the state of the build, or its outputs.
    Settings = 1 << 9,
}

impl Effect {
    pub const fn bit(self) -> Effects {
        self as Effects
    }

    #[cfg(test)]
    pub const ALL: [Self; 10] = [
        Self::Files,
        Self::Mentions,
        Self::Rows,
        Self::Content,
        Self::Names,
        Self::Languages,
        Self::Words,
        Self::Jigsaw,
        Self::Blocks,
        Self::Settings,
    ];
}

/// The project that inputs are views of. Results never see it.
#[derive(Clone, Copy)]
pub(crate) struct Project<'a> {
    pub facts: &'a Facts,
    pub pack: Pack<'a>,
}

/// Something a result can be made from.
pub(crate) trait Input<'a> {
    /// What an edit changes when it changes this.
    const EFFECTS: Effects;
    fn read(project: Project<'a>) -> Self;
}

/// Other roots make a new state.
impl<'a> Input<'a> for &'a PackRoots {
    const EFFECTS: Effects = 0;
    fn read(project: Project<'a>) -> Self {
        project.pack.roots
    }
}

macro_rules! tuples {
    () => {};
    ($first:ident $($rest:ident)*) => {
        impl<'a, $first: Input<'a>, $($rest: Input<'a>),*> Input<'a> for ($first, $($rest,)*) {
            const EFFECTS: Effects = $first::EFFECTS $(| $rest::EFFECTS)*;
            fn read(project: Project<'a>) -> Self {
                ($first::read(project), $($rest::read(project),)*)
            }
        }
        tuples!($($rest)*);
    };
}

tuples!(A B C D E F G H I);

macro_rules! inputs {
    ($($(#[$doc:meta])* $name:ident: [$($effect:ident),+];)*) => {$(
        $(#[$doc])*
        #[derive(Clone, Copy)]
        pub(crate) struct $name<'a>(Project<'a>);

        impl<'a> Input<'a> for $name<'a> {
            const EFFECTS: Effects = 0 $(| Effect::$effect.bit())+;
            fn read(project: Project<'a>) -> Self {
                Self(project)
            }
        }
    )*};
}

inputs! {
    /// Which files there are.
    Files: [Files];

    /// What the index reads of every file, and its kind, which is part of its
    /// rows. Adding or removing a file also changes which textures the rows of
    /// others name.
    Rows: [Files, Rows];

    /// The rows for a reader that doesn't ask for places in the text. Those
    /// may be from before an edit.
    SchemaRows: [Files, Names];

    /// The identifiers of entities, items and blocks.
    Content: [Files, Content];

    /// What a build may still change.
    Builds: [Files, Content, Settings];

    /// The outputs of the last build.
    BuiltOutputs: [Files, Settings];

    Settings: [Settings];

    Languages: [Languages];

    /// The words of all texts, for translation keys. They are read when
    /// someone first asks for them.
    TranslationWords: [Words];

    /// The words of commands, scripts and JSON UI, which can name files.
    Mentions: [Mentions];

    /// The files that jigsaw structures are made of.
    JigsawFiles: [Files, Jigsaw];

    /// The documents that block previews read.
    BlockFiles: [Files, Blocks];
}

impl<'a> Files<'a> {
    pub fn paths(&self) -> &'a Arc<BTreeSet<String>> {
        &self.0.facts.paths
    }

    pub fn has_scripts(&self) -> bool {
        self.0.facts.has_scripts()
    }
}

impl<'a> Rows<'a> {
    pub fn store(&self) -> &'a Arc<LightningStore> {
        &self.0.facts.store
    }

    pub fn custom_components(&self) -> &'a Arc<BTreeMap<String, BTreeSet<String>>> {
        &self.0.facts.components
    }

    /// Every path with the kind of its file, in path order.
    pub fn kinds(&self) -> impl Iterator<Item = (&'a str, Option<&'static str>)> {
        self.0.pack.kinds()
    }

    pub fn member_kind(&self, path: &str) -> String {
        self.0.pack.member_kind(path)
    }
}

impl<'a> SchemaRows<'a> {
    pub fn store(&self) -> Arc<LightningStore> {
        Arc::clone(&self.0.facts.store)
    }

    pub fn custom_components(&self) -> Arc<BTreeMap<String, BTreeSet<String>>> {
        Arc::clone(&self.0.facts.components)
    }
}

impl Content<'_> {
    /// The identifiers in files of `file_type`. `None` if a file has none that
    /// `is_named` doesn't accept: a syntax error may hide one.
    pub fn identifiers(&self, file_type: &str, is_named: impl Fn(&str) -> bool) -> Option<Names> {
        let store = &self.0.facts.store;
        let names = store.names_in(file_type, "identifier");
        let named = |(path, entry): (&str, &LightningFileEntry)| {
            entry.data("identifier").is_some() || is_named(path)
        };
        let all_named = names.file_count() == store.count(file_type)
            || store.entries_of_type(file_type).all(named);
        all_named.then_some(names)
    }
}

impl<'a> Builds<'a> {
    fn context(&self) -> &'a BedrockSchemaContext {
        let contexts = self.0.facts.fact::<SchemaContexts>(&self.0.pack);
        &contexts.project.context
    }

    pub fn may_change(&self, kind: &str) -> bool {
        self.context().may_change(kind)
    }

    /// The files a build may still add or change.
    pub fn unbuilt(&self) -> UnbuiltFiles {
        let Project { facts, pack } = self.0;
        // Stale output content can classify differently from the authored
        // file currently in the index. Only the indexed entry contributes a kind.
        let changed = pack.inputs.built_outputs.iter().map(|output| {
            let path = output.path(pack.db).as_str();
            let kind = facts.store.get(path).map(|entry| &*entry.file_type);
            (path, kind)
        });
        UnbuiltFiles::new(
            self.context(),
            facts
                .store
                .entries_with(TRANSFORMED_KEY)
                .map(|(path, entry)| (path, &*entry.file_type)),
            changed,
        )
    }
}

impl<'a> BuiltOutputs<'a> {
    pub fn iter(&self) -> impl Iterator<Item = BuiltOutput<'a>> {
        let project = self.0;
        let outputs = project.pack.inputs.built_outputs.iter();
        outputs.map(move |&file| BuiltOutput { project, file })
    }
}

/// An edit of an output counts as one of the settings.
pub(crate) struct BuiltOutput<'a> {
    project: Project<'a>,
    file: SourceFile,
}

impl<'a> BuiltOutput<'a> {
    pub fn rows(&self) -> Option<SharedLightningEntry> {
        self.project.facts.rows(&self.project.pack, self.file)
    }

    /// Whether it stands for an authored file in the index.
    pub fn is_indexed(&self) -> bool {
        self.project.pack.has(self.file)
    }

    pub fn words(&self) -> &'a Arc<NameWords> {
        name_words(self.project.pack.db, self.file)
    }
}

impl<'a> Settings<'a> {
    pub fn project(&self) -> &'a BedrockProjectSettings {
        self.0.pack.settings
    }

    pub fn inputs(&self) -> &'a crate::index_queries::IndexWorkspaceInputs {
        self.0.pack.inputs
    }

    pub fn keep(&self) -> &'a Arc<salp_project_config::keep::KeepList> {
        self.0.pack.keep
    }
}

impl<'a> Languages<'a> {
    pub fn files(&self) -> &'a Arc<BedrockLanguageInputs> {
        &self.0.facts.languages
    }

    pub fn translations(&self) -> &'a Arc<ProjectTranslations> {
        &self.0.facts.translations
    }

    pub fn authored_keys(
        &self,
        namespace: Option<&'a str>,
    ) -> impl Iterator<Item = (&'a str, AuthoredKey<'a>)> {
        self.0.facts.authored_keys(namespace)
    }
}

impl<'a> TranslationWords<'a> {
    pub fn counts(&self) -> &'a WordCounts {
        self.0.facts.translation_words(&self.0.pack)
    }
}

impl<'a> Mentions<'a> {
    pub fn counts(&self) -> &'a WordCounts {
        self.0.facts.mentions(&self.0.pack)
    }
}

impl<'a> JigsawFiles<'a> {
    /// Every path with the kind of its file, if jigsaw structures read it.
    pub fn kinds(&self) -> impl Iterator<Item = (&'a str, Option<&'static str>)> {
        let kinds = self.0.pack.kinds();
        kinds.map(|(path, kind)| {
            (
                path,
                kind.filter(|kind| crate::jigsaw::reads_file_type(kind)),
            )
        })
    }

    /// The document at a path from [`Self::kinds`] that has a kind. Nothing
    /// keeps the one of a closed file.
    pub fn document(&self, path: &str) -> Option<Arc<JsonDocument>> {
        let Pack { db, .. } = self.0.pack;
        Some(file_facts::read_json(db, self.0.pack.file(path)?))
    }
}

impl BlockFiles<'_> {
    pub fn texts(&self) -> WorldBlockSources {
        let pack = self.0.pack;
        let mut sources = WorldBlockSources::default();
        for &file in pack.files {
            sources.push(pack.kind(file), file.path(pack.db), || {
                file_facts::text(pack.db, file).clone()
            });
        }
        sources
    }
}

/// What changes when `next` takes the place of the rows `old`, which differ.
pub(super) fn row_effects(
    old: Option<&LightningFileEntry>,
    next: Option<&LightningFileEntry>,
) -> Effects {
    let mut effects = Effect::Rows.bit();
    if marks_differ(old, next) || identifiers_differ(old, next) {
        effects |= Effect::Content.bit();
    }
    // Other files name textures through the catalogs.
    let mut entries = old.into_iter().chain(next);
    if !same_names(old, next) || entries.any(|e| is_resolution_catalog_type(&e.file_type)) {
        effects |= Effect::Names.bit();
    }
    effects
}

/// What an edit of the file at `path` changes even if its rows stay the same.
pub(super) fn file_effects(
    path: &str,
    roots: &PackRoots,
    old: Option<&LightningFileEntry>,
    next: Option<&LightningFileEntry>,
) -> Effects {
    let mut effects = 0;
    if feeds_jigsaw(path, roots) {
        effects |= Effect::Jigsaw.bit();
    }
    let mut entries = old.into_iter().chain(next);
    if entries.any(|entry| WorldBlockSources::reads_file_type(&entry.file_type)) {
        effects |= Effect::Blocks.bit();
    }
    effects
}

/// Whether schemas can read nothing else from `next`. Positions are not names.
fn same_names(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    match (old, next) {
        (Some(old), Some(next)) => old.same_references(next),
        (old, next) => old.is_none() && next.is_none(),
    }
}

/// Whether a build may change another kind of file now.
fn marks_differ(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    let [old, next] = [old, next]
        .map(|entry| entry.map(|entry| (&entry.file_type, entry.data(TRANSFORMED_KEY).is_some())));
    old != next
}

/// Whether translation keys are looked up in something else in `next`.
fn identifiers_differ(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    let content = |entry: &&LightningFileEntry| {
        [ContentKind::Entity, ContentKind::Item, ContentKind::Block]
            .iter()
            .any(|kind| kind.file_types().contains(&&*entry.file_type))
    };
    let [old, next] = [old, next].map(|entry| entry.filter(content));
    let names = |entry: Option<&LightningFileEntry>| {
        let entry = entry?;
        let names = entry.data("identifier");
        Some((
            entry.file_type.clone(),
            names.map(|names| names.iter().map(str::to_owned).collect::<Vec<_>>()),
        ))
    };
    names(old) != names(next)
}

/// Whether the file at `path` can be one that jigsaw structures are made of.
fn feeds_jigsaw(path: &str, roots: &PackRoots) -> bool {
    indexing_catalog().is_some_and(|catalog| match catalog.classify_pack_path(path, roots) {
        FileClassification::Definition(kind) => crate::jigsaw::reads_file_type(kind),
        // Its content decides, so either side of an edit may have been one.
        FileClassification::JsonContent { .. } => true,
        FileClassification::Unknown => false,
    })
}

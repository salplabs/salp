//! The seeded project: one source input per workspace file, overlays included.
//!
//! Workspace files are [`SourceFile`] inputs keyed by project-relative
//! path in one [`SourceInputs`] owner. An open editor buffer is the overlay
//! lane of the same input, so the open view and the project index read one
//! input (and one parse) per revision. Editing one file sets only that input;
//! the file list on [`ProjectWorkspaceInput`] changes only when files appear
//! or disappear. Buffer text is written at once; what stays debounced is its
//! publication (the project revision and membership), so a burst of
//! keystrokes republishes project diagnostics once.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use crate::queries::{IndexInputs, ProjectWorkspaceInput, ProjectWorkspaceInputs, SourceFile};
use salp_bedrock::{bedrock_pack_roots, bedrock_project_settings};
use salp_bedrock_catalog::{BedrockProjectSettings, PackRoots};
use salp_fs::normalize_slashes;
use salp_json::Indent;
use salp_project_config::{parse_project_config, RequiresContext, RuleSet, StandardProjectConfig};
use salp_revision::Revision;
use salp_source::{OutputProvenance, OutputState, SourceChanges, SourceInputs, SourceLanes};
use salp_workspace::{
    classify_workspace_path_in, ExtensionFiles, ProjectLoaders, WorkspacePathKind,
};
use web_time::Instant;

use crate::workspace::{join_workspace_uri, relative_path_in, WorkspaceSnapshot};
use crate::AnalysisError;

/// Delay before an edited buffer is committed into the project index.
pub(crate) const PROJECT_UPDATE_DEBOUNCE: Duration = Duration::from_millis(40);

/// Settings derived from `config.json`, parsed once per config revision.
#[derive(Debug, Clone)]
pub(crate) struct ProjectConfig {
    pub(crate) settings: BedrockProjectSettings,
    pub(crate) pack_roots: PackRoots,
    pub(crate) requires: RequiresContext,
    pub(crate) rules: RuleSet,
    pub(crate) indent: Indent,
    keep: Vec<String>,
    loader_names: Option<BTreeSet<String>>,
    loaders: ProjectLoaders,
}

impl ProjectConfig {
    /// Parse a full Salp config, falling back to the language-tooling subset
    /// (`targetVersion`, `experimentalGameplay`, …) used by non-build projects.
    pub(crate) fn parse(source: &str, extensions: &ExtensionFiles) -> Result<Self, AnalysisError> {
        if let Ok(config) = parse_project_config(source) {
            let settings = bedrock_project_settings(&config);
            let requires = RequiresContext {
                target_version: settings.target_version.clone(),
                experimental_gameplay: settings.experimental_gameplay.clone(),
                bds_project: settings.bds_project,
                ..Default::default()
            };
            let rules = RuleSet::from_config(config.salp.check.rules.as_ref());
            return Ok(Self {
                rules,
                indent: config
                    .salp
                    .format
                    .indent
                    .map(Indent::from)
                    .unwrap_or_default(),
                pack_roots: bedrock_pack_roots(&config),
                loaders: ProjectLoaders::new(&config, extensions),
                keep: config.salp.check.used_elsewhere.clone().unwrap_or_default(),
                settings,
                requires,
                loader_names: Some(
                    config
                        .salp
                        .build
                        .loaders
                        .into_iter()
                        .flatten()
                        .map(|loader| loader.name)
                        .collect(),
                ),
            });
        }
        let standard = salp_json::from_str::<StandardProjectConfig>(source)
            .ok()
            .ok_or_else(|| AnalysisError::Config("invalid project config".into()))?;
        Ok(Self {
            rules: RuleSet::from_config(
                standard
                    .salp
                    .as_ref()
                    .and_then(|salp| salp.check.rules.as_ref()),
            ),
            indent: standard
                .salp
                .as_ref()
                .and_then(|salp| salp.format.indent)
                .map(Indent::from)
                .unwrap_or_default(),
            settings: BedrockProjectSettings {
                target_version: standard.target_version.clone(),
                experimental_gameplay: standard.experimental_gameplay.clone().unwrap_or_default(),
                bds_project: standard.bds_project,
                ..Default::default()
            },
            keep: Vec::new(),
            loader_names: None,
            loaders: ProjectLoaders::default(),
            pack_roots: PackRoots::default(),
            requires: RequiresContext {
                target_version: standard.target_version,
                experimental_gameplay: standard.experimental_gameplay.unwrap_or_default(),
                bds_project: standard.bds_project,
                ..Default::default()
            },
        })
    }
}

/// Journal entries kept before readers fall back to a full comparison.
pub(crate) const JOURNAL_LIMIT: usize = 4096;

/// A position in a project's authored-source journal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct JournalCursor {
    epoch: u64,
    len: usize,
}

fn next_journal_epoch() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// One deadline per written path. The path index coalesces repeated edits,
/// the time index drains only due entries, and both share the path allocation.
#[derive(Debug, Default)]
struct PendingChanges {
    paths: BTreeMap<Arc<str>, Instant>,
    deadlines: BTreeSet<(Instant, Arc<str>)>,
    manifests: usize,
    expedited: bool,
}

impl PendingChanges {
    fn schedule(&mut self, path: &str, due: Instant) {
        let path = if let Some((held, &previous)) = self.paths.get_key_value(path) {
            if previous <= due {
                return;
            }
            let held = Arc::clone(held);
            self.deadlines.remove(&(previous, Arc::clone(&held)));
            held
        } else {
            self.manifests += usize::from(salp_project_config::extension::is_manifest_path(path));
            Arc::from(path)
        };
        self.paths.insert(Arc::clone(&path), due);
        self.deadlines.insert((due, path));
    }

    fn next(&self) -> Option<Instant> {
        let (due, _) = self.deadlines.first()?;
        Some(if self.expedited { Instant::now() } else { *due })
    }

    fn drain_due(&mut self, now: Instant) -> bool {
        let before = self.paths.len();
        // Pop a lone deadline so repeated single-file edits reuse both tree roots.
        if self.expedited
            || (before > 1 && self.deadlines.last().is_some_and(|(due, _)| *due <= now))
        {
            self.deadlines.clear();
            self.paths.clear();
            self.manifests = 0;
            self.expedited = false;
        } else {
            while self.deadlines.first().is_some_and(|(due, _)| *due <= now) {
                let (_, path) = self.deadlines.pop_first().unwrap();
                self.paths.remove(&path);
                self.manifests -=
                    usize::from(salp_project_config::extension::is_manifest_path(&path));
            }
        }
        self.paths.len() != before
    }
}

#[derive(Debug)]
pub(crate) struct Project {
    root_uri: String,
    /// The host filesystem ignores case: a path names the input spelled
    /// like it except for case, so one file has one input.
    pub(crate) fold_case: bool,
    /// Only paths with multiple editors need an explicit set of owner URIs.
    shared_editors: BTreeMap<String, BTreeSet<String>>,
    source_revision: u64,
    config_source: Option<Arc<str>>,
    pub(crate) loader_names: Option<BTreeSet<String>>,
    /// Tells which files only the project's own loaders read.
    loaders: ProjectLoaders,
    /// How `config.json` wants JSON indented.
    pub(crate) indent: Indent,
    pub(crate) input: ProjectWorkspaceInput,
    /// Disk and overlay lanes with one input per project-relative path.
    sources: SourceInputs,
    // Count authored members, including loose scripts and declarations outside
    // packs. The effective workspace can substitute generated files.
    pub(crate) script_members: usize,
    /// Paths written since the last publication, and when it becomes due.
    pending: PendingChanges,
    /// Members changed since `input`'s file list was last published.
    membership: bool,
    /// Authored paths in write order, so readers catch up on what changed
    /// instead of comparing every file. See [`Project::journal_since`].
    journal: Vec<String>,
    /// Identifies `journal`: unique per project, renewed when it is trimmed.
    journal_epoch: u64,
    /// The effective view: build outputs indexed where they are fresh.
    effective: EffectiveView,
}

/// Build outputs the index reads instead of, or besides, authored files.
///
/// An output built from the authored text the project holds now supersedes
/// that file's facts; once the authored text changes it is stale and the
/// authored facts return until a build catches up. A generated output with no
/// authored file at its path adds its facts. Outputs have their own inputs,
/// so authored and effective identities never mix.
#[derive(Debug, Default)]
struct EffectiveView {
    inputs: SourceInputs,
    /// The outputs `built_from` describes. One that a build did not touch is
    /// the same allocation in the next list.
    held: Arc<salp_source::EffectiveOutputs>,
    /// A file came or went since, so the outputs' paths may be spelled
    /// differently now.
    relisted: bool,
    /// Per indexed path: the authored text the output was built from (`None`
    /// for generated outputs) and the other sources it read.
    built_from: BTreeMap<String, BuiltFrom>,
    /// Every source some output read, so an edit to one republishes.
    read: std::collections::BTreeSet<String>,
    /// The sources some output read that the project did not hold, with the
    /// text read. Keyed by [`Project::folded`].
    untracked: BTreeMap<String, Revision>,
    /// A source changed after the build read it, and comparing the text held
    /// here does not show that. See [`Project::misses`].
    outdated: bool,
    /// The files only the project's own loaders read, with the text the build
    /// read. They need not make outputs the index reads.
    custom: BTreeMap<String, Revision>,
    /// Where the outputs held come from.
    build: HeldBuild,
    /// The store's revision that `outdated` and `custom` reflect.
    revision: u64,
    /// The files whose editor text changed, by ticket: `u64::MAX` until builds
    /// can read the change.
    edits: BTreeMap<Arc<str>, u64>,
    /// Paths waiting for the next shared ticket, once each.
    unshared: Vec<Arc<str>>,
    /// `edits` changed since `outdated` was found.
    edits_changed: bool,
    /// The generation of the store's outputs this view reflects.
    generation: u64,
    /// The outputs were built from the very sources held here, so all of them
    /// are fresh.
    current: bool,
    /// An authored change happened since the outputs were adopted, which
    /// makes every output with coarse provenance stale.
    edited: bool,
}

/// The build that made the outputs held.
#[derive(Debug, Clone, Copy, Default)]
struct HeldBuild {
    generation: u64,
    /// Its start ticket: it has read every older change.
    ticket: u64,
    /// It read this editor's unsaved text, not only saved files.
    unsaved: bool,
}

#[derive(Debug)]
struct BuiltFrom {
    /// The output's own input, in [`EffectiveView::inputs`].
    file: SourceFile,
    authored: Option<Revision>,
    /// The output differs from its authored text: transforms changed it.
    transformed: bool,
    /// Its authored text looks as if a build changes it, whether or not one
    /// did ([`salp_bedrock_catalog::is_transformed`]).
    marked: bool,
    /// The other sources it read, of those the project holds.
    inputs: Vec<(String, Revision)>,
    global: bool,
}

/// What a path of the project holds.
struct Place<'a> {
    path: &'a str,
    authored: Option<SourceFile>,
    built: Option<&'a BuiltFrom>,
}

impl Project {
    /// Every path with an authored file or an output, in path order. One walk
    /// over both, because looking up each path of a large project is slow.
    fn places(&self) -> impl Iterator<Item = Place<'_>> {
        let mut authored = self.sources.members().peekable();
        let mut built = self.effective.built_from.iter().peekable();
        std::iter::from_fn(move || {
            let path = match (authored.peek(), built.peek()) {
                (Some((left, _)), Some((right, _))) => (*left).min(right.as_str()),
                (Some((path, _)), None) => path,
                (None, Some((path, _))) => path.as_str(),
                (None, None) => return None,
            };
            Some(Place {
                path,
                authored: authored
                    .next_if(|(at, _)| *at == path)
                    .map(|(_, file)| file),
                built: built.next_if(|(at, _)| *at == path).map(|(_, built)| built),
            })
        })
    }

    /// Install `snapshot` with the overlays of open buffers, reusing the
    /// inputs of `previous` so a re-seed does not allocate a second input
    /// per file, and what the index holds of it when most files stay. Unchanged text keeps its existing allocation.
    pub(crate) fn new<'a>(
        db: &mut IndexInputs,
        snapshot: WorkspaceSnapshot,
        config_only: bool,
        config: &ProjectConfig,
        previous: Option<Project>,
        overlays: impl IntoIterator<Item = (String, &'a str, Revision)>,
        fold_case: bool,
    ) -> Self {
        let input = previous.as_ref().map(|project| project.input);
        let (mut sources, config_source, effective) = match previous {
            Some(project) if project.root_uri == snapshot.root_uri => {
                (project.sources, project.config_source, project.effective)
            }
            // The database drops no file, so another project takes over the
            // emptied inputs of the last one.
            Some(mut project) => {
                project.sources.sync_effective(db, []);
                project.effective.inputs.sync_effective(db, []);
                let effective = EffectiveView {
                    inputs: project.effective.inputs,
                    ..Default::default()
                };
                (project.sources, Default::default(), effective)
            }
            None => Default::default(),
        };
        // Snapshot paths already arrive in order. Only noncanonical host
        // paths can change that order. Keep the last spelling's text and
        // the last available binary for duplicate paths.
        let mut files = snapshot.files;
        let mut reordered = false;
        for file in &mut files {
            if file.path.starts_with('/') || file.path.contains('\\') {
                file.path = normalize_slashes(file.path.trim_start_matches('/'));
                reordered = true;
            }
        }
        if reordered {
            files.sort_by(|a, b| a.path.cmp(&b.path));
        }
        files.dedup_by(|later, first| {
            if later.path != first.path {
                return false;
            }
            first.source = later.source.clone();
            if later.bytes.is_some() {
                first.bytes = later.bytes.take();
            }
            true
        });
        // Only open buffers need a second lane. Merge that sparse set with
        // the sorted disk stream; never build a path map of all disk files.
        let mut edits = BTreeMap::new();
        let mut shared_editors = BTreeMap::new();
        for (mut path, uri, text) in overlays {
            if fold_case
                && files.binary_search_by(|f| f.path.cmp(&path)).is_err()
                && !edits.contains_key(&path)
            {
                if let Some(spelling) = files
                    .iter()
                    .map(|f| &f.path)
                    .chain(edits.keys())
                    .filter(|p| p.eq_ignore_ascii_case(&path))
                    .min()
                {
                    path = spelling.clone();
                }
            }
            if let Some((held, &(first, _))) = edits.get_key_value(&path) {
                shared_editors
                    .entry(held.clone())
                    .or_insert_with(|| BTreeSet::from([String::from(first)]))
                    .insert(uri.to_owned());
            }
            edits.insert(path, (uri, text));
        }
        let opened = edits.keys().cloned().collect::<Vec<_>>();
        let mut disk = files.into_iter().peekable();
        let mut edits = edits
            .into_iter()
            .map(|(path, (_, text))| (path, text))
            .peekable();
        sources.sync_lanes(
            db,
            std::iter::from_fn(|| {
                if edits
                    .peek()
                    .is_some_and(|(path, _)| disk.peek().is_none_or(|file| path < &file.path))
                {
                    let (path, text) = edits.next()?;
                    return Some((
                        path,
                        SourceLanes {
                            overlay: Some(text),
                            ..Default::default()
                        },
                    ));
                }
                let file = disk.next()?;
                let overlay = edits
                    .next_if(|(path, _)| *path == file.path)
                    .map(|(_, text)| text);
                Some((
                    file.path,
                    SourceLanes {
                        disk: Some(file.source),
                        overlay,
                        bytes: file.bytes,
                    },
                ))
            }),
        );
        let settings = &config.settings;
        let pack_roots = config.pack_roots.clone();
        let mut script_members = 0;
        let mut files = Vec::with_capacity(sources.len());
        for (path, file) in sources.members() {
            script_members += usize::from(salp_typescript::is_script(path));
            files.push(file);
        }
        let inputs = ProjectWorkspaceInputs {
            root_uri: snapshot.root_uri.clone(),
            namespace: settings.namespace.clone(),
            target_version: settings.target_version.clone(),
            experimental_gameplay: settings
                .experimental_gameplay
                .iter()
                .map(|(name, enabled)| (name.clone(), *enabled))
                .collect(),
            bds_project: settings.bds_project,
            declared: settings.declared.clone(),
            behavior_pack: pack_roots.behavior_pack,
            resource_pack: pack_roots.resource_pack,
            skin_pack: pack_roots.skin_pack,
            world_template: pack_roots.world_template,
            files,
            config_only,
            keep: config.keep.clone(),
            ..Default::default()
        };
        let input = match input {
            Some(input) => {
                input.replace(db, inputs);
                input
            }
            None => ProjectWorkspaceInput::new(db, inputs),
        };
        let mut project = Self {
            root_uri: snapshot.root_uri,
            fold_case,
            shared_editors,
            source_revision: snapshot.revision,
            config_source,
            loader_names: config.loader_names.clone(),
            loaders: config.loaders.clone(),
            indent: config.indent,
            input,
            script_members,
            sources,
            pending: PendingChanges::default(),
            membership: false,
            journal: Vec::new(),
            journal_epoch: next_journal_epoch(),
            effective,
        };
        // Their text may differ from what the outputs held were built from.
        for path in opened {
            project.effective.edits.entry(path.into()).or_insert(0);
        }
        project.effective.edits_changed = true;
        project.effective.relisted = true;
        project.observe_config_source(db, Some(&snapshot.config_source));
        project.publish_custom_sources(db);
        // A reinstall of the same config keeps its adopted outputs.
        if !project.effective.built_from.is_empty() {
            project.publish_files(db);
        }
        project
    }

    /// Whether the output at `path` is indexed. A transformed output only
    /// while it is fresh: its own authored source and every source it read
    /// unchanged (and, with coarse provenance, no edit at all since it was
    /// adopted); a stale one gives way to the authored facts. A generated
    /// or converted (YAML) output has no authored facts to fall back to, so a
    /// stale one stays as the last good result until the next build replaces
    /// it, its source or an input is deleted, or an authored file claims its
    /// path.
    fn fresh(&self, db: &IndexInputs, built: &BuiltFrom, authored: Option<SourceFile>) -> bool {
        let same =
            |built: &Revision, held: Option<&Revision>| held.is_some_and(|held| built == held);
        match &built.authored {
            Some(_) if self.effective.current => true,
            None if self.effective.current => authored.is_none(),
            Some(text) => {
                same(text, authored.map(|file| file.revision(db)))
                    && !(built.global && self.effective.edited)
                    && built
                        .inputs
                        .iter()
                        .all(|(input, text)| same(text, self.sources.effective(input)))
            }
            None => {
                authored.is_none()
                    && built
                        .inputs
                        .iter()
                        .all(|(input, _)| self.sources.effective(input).is_some())
            }
        }
    }

    /// Whether the outputs held are all a build makes of the sources held
    /// here, so that a name missing from both is missing. False for sources
    /// that need no build, which define their names themselves.
    fn is_built(&self, db: &IndexInputs) -> bool {
        if self.effective.outdated {
            return false;
        }
        let held = |path: &str, text: &Revision| {
            self.sources
                .effective(path)
                .is_some_and(|held| text == held)
        };
        let mut read = BTreeSet::new();
        let mut built = !self.effective.custom.is_empty();
        for output in self.effective.built_from.values() {
            if output.global && self.effective.edited {
                return false;
            }
            if output.transformed || output.marked || output.authored.is_none() {
                if !output.inputs.iter().all(|(path, text)| held(path, text)) {
                    return false;
                }
                read.extend(output.inputs.iter().map(|(path, _)| path.as_str()));
                built = true;
            }
        }
        built
            && self.places().all(
                |Place {
                     path,
                     authored,
                     built,
                 }| {
                    let Some(file) = authored else {
                        return true;
                    };
                    if read.contains(path) {
                        return true;
                    }
                    if !path.ends_with(".json") && !path.ends_with(".jsonc") {
                        return match self.loaders.reads(path.into()) {
                            true => {
                                let built = self.effective.custom.get(path);
                                built.is_some_and(|built| held(path, built))
                            }
                            false => !salp_bedrock_catalog::is_unbuilt_source(path),
                        };
                    }
                    let text = file.revision(db);
                    built.and_then(|built| built.authored.as_ref()) == Some(text)
                        || !built.is_some_and(|built| built.transformed)
                            && !salp_bedrock_catalog::is_transformed_revision(text)
                },
            )
    }

    /// The form of `path` that compares equal for one file of the project.
    fn folded(&self, path: &str) -> String {
        match self.fold_case {
            true => path.to_ascii_lowercase(),
            false => path.to_owned(),
        }
    }

    /// Whether the outputs held miss a change that comparing the text held
    /// here ([`Self::is_built`]) does not show.
    fn misses(&self, changes: &SourceChanges) -> bool {
        let view = &self.effective;
        let build = view.build;
        // They read more than their recorded inputs, which can be any file.
        let global = view.built_from.values().any(|built| built.global);
        let edited = view.edits.iter().any(|(path, changed)| {
            let overlay = self.sources.overlay(path);
            match (view.untracked.get(&self.folded(path)), overlay) {
                (Some(built), Some(text)) => text != built,
                (None, _) if !global => false,
                (None, Some(text)) if !build.unsaved => self.sources.disk(path) != Some(text),
                // An editor closed without saving, or a change to any file.
                _ => build.unsaved && *changed > build.ticket,
            }
        });
        edited
            || changes.everything_since(build.ticket)
            || changes.since(build.ticket).any(|path| {
                // Deleted, binary, or of a type the index skips.
                let no_text = || {
                    self.sources
                        .effective(path)
                        .is_none_or(|text| text.is_empty())
                };
                let folded = self.folded(path);
                global
                    || view.untracked.contains_key(&folded)
                    // A folder.
                    || view
                        .untracked
                        .range(format!("{folded}/")..)
                        .next()
                        .is_some_and(|(input, _)| input.starts_with(&format!("{folded}/")))
                    || ((self.loaders.reads(path.into())
                        || salp_bedrock_catalog::is_unbuilt_source(path))
                        && no_text())
            })
    }

    /// Note which text of custom loaders' files the build behind the outputs
    /// held has read. Files that changed since keep what is known of them.
    fn note_custom(&mut self, changes: &SourceChanges) {
        let build = self.effective.build;
        let changed = changes
            .since(build.ticket)
            .map(|path| self.folded(path))
            .collect::<BTreeSet<_>>();
        let everything = changes.everything_since(build.ticket);
        let read = self
            .custom_sources()
            .filter(|path| {
                let edited = self.effective.edits.get(*path);
                !everything
                    && !changed.contains(&self.folded(path))
                    && !(build.unsaved && edited.is_some_and(|edited| *edited > build.ticket))
            })
            .filter_map(|path| {
                let text = match build.unsaved {
                    true => self.sources.effective(path),
                    false => self.sources.disk(path),
                };
                Some((path.to_owned(), text?.clone()))
            })
            .collect::<Vec<_>>();
        self.effective.custom.extend(read);
    }

    /// Whether the store holds news since [`Self::follow_outputs`].
    pub(crate) fn follows(&self, revision: u64) -> bool {
        self.effective.revision == revision && !self.effective.edits_changed
    }

    /// Whether the next commit may change which outputs are read, or whether
    /// they are up to date.
    pub(crate) fn has_output_news(&self, state: &OutputState) -> bool {
        !self.follows(state.revision)
            && (!self.effective.built_from.is_empty()
                || self.effective.generation != state.latest.generation)
    }

    /// Note which changes the outputs held miss. Returns whether they may be
    /// built now or no longer: then call [`Self::publish_build`].
    pub(crate) fn follow_outputs(&mut self, state: &OutputState) -> bool {
        self.effective.revision = state.revision;
        self.effective.edits_changed = false;
        if self.effective.built_from.is_empty() {
            return false;
        }
        // Another editor's outputs say nothing about the ones held.
        let build = &mut self.effective.build;
        let confirmed = build.generation == state.latest.generation && build.ticket != state.built;
        if confirmed {
            build.ticket = state.built;
            self.note_custom(&state.changes);
        }
        let outdated = self.misses(&state.changes);
        std::mem::replace(&mut self.effective.outdated, outdated) != outdated || confirmed
    }

    /// The workspace now holds the editor text noted so far, so builds that
    /// start later read it.
    pub(crate) fn share_edits(&mut self, ticket: impl Fn() -> u64) {
        if self.effective.unshared.is_empty() {
            return;
        }
        let shared = ticket();
        for path in self.effective.unshared.drain(..) {
            *self.effective.edits.get_mut(&path).unwrap() = shared;
        }
    }

    fn note_edit(&mut self, path: &str) {
        self.effective.edits_changed = true;
        let path = match self.effective.edits.get_key_value(path) {
            Some((_, &u64::MAX)) => return,
            Some((held, _)) => Arc::clone(held),
            None => Arc::from(path),
        };
        self.effective.edits.insert(Arc::clone(&path), u64::MAX);
        self.effective.unshared.push(path);
    }

    /// Tell the index whether the project is built. Returns whether that
    /// changed.
    pub(crate) fn publish_build(&mut self, db: &mut IndexInputs) -> bool {
        let built = self.is_built(db).then_some(true);
        let fragments = match built {
            Some(_) => self.fragments(db),
            None => Vec::new(),
        };
        if *self.input.fragments(db) != fragments {
            self.input.set_fragments(db, fragments);
        }
        if *self.input.built(db) == built {
            return false;
        }
        self.input.set_built(db, built);
        true
    }

    /// What the project's extensions read, from the manifests held here.
    pub(crate) fn extension_files(&self, db: &IndexInputs) -> ExtensionFiles {
        ExtensionFiles::from_manifests(
            self.sources
                .members()
                .map(|(path, file)| (path, file.revision(db).as_ref())),
        )
    }

    /// Files only the project's own loaders read.
    fn custom_sources(&self) -> impl Iterator<Item = &str> {
        self.sources
            .members()
            .map(|(path, _)| path)
            .filter(|path| self.loaders.reads((*path).into()))
    }

    fn publish_custom_sources(&mut self, db: &mut IndexInputs) {
        let custom = self.custom_sources().next().is_some();
        if *self.input.custom_sources(db) != custom {
            self.input.set_custom_sources(db, custom);
        }
    }

    /// Files whose text ends up in the outputs listed with them, by path.
    fn fragments(&self, db: &IndexInputs) -> Vec<(String, Vec<SourceFile>)> {
        let mut fragments = BTreeMap::<String, Vec<SourceFile>>::new();
        for Place {
            path,
            authored,
            built,
        } in self.places()
        {
            if let Some(built) = built {
                for (input, _) in built.inputs.iter().filter(|(input, _)| input != path) {
                    fragments.entry(input.clone()).or_default().push(built.file);
                }
            } else if (path.ends_with(".json") || path.ends_with(".jsonc"))
                && authored.is_some_and(|file| {
                    salp_bedrock_catalog::is_transformed_revision(file.revision(db))
                })
            {
                fragments.entry(path.to_owned()).or_default();
            }
        }
        fragments.into_iter().collect()
    }

    /// Publish the file list, the transformed outputs and whether they are
    /// what a build makes. Returns whether the project changed by that.
    fn publish_files(&mut self, db: &mut IndexInputs) -> bool {
        self.publish_custom_sources(db);
        // `set_build` already said so for a build of these very sources.
        let state_changed = !self.effective.current && self.publish_build(db);
        let (files, built) = self.published_files(db);
        if *self.input.built_outputs(db) != built {
            self.input.set_built_outputs(db, built);
        }
        if *self.input.files(db) == files {
            return state_changed;
        }
        self.input.set_files(db, files);
        true
    }

    /// Publish authored members followed by fresh outputs. Also collect the
    /// latest transformed outputs, even stale ones, for editor checks.
    fn published_files(&self, db: &IndexInputs) -> (Vec<SourceFile>, Vec<SourceFile>) {
        let mut files = Vec::new();
        let mut fresh = Vec::new();
        let mut outputs = Vec::new();
        for Place {
            authored, built, ..
        } in self.places()
        {
            let Some(built) = built else {
                files.extend(authored);
                continue;
            };
            if built.transformed && authored.is_some() {
                outputs.push(built.file);
            }
            if !self.fresh(db, built, authored) {
                files.extend(authored);
            } else if Self::malformed_output(db, built) {
                // A malformed transformation supplies no indexable JSON.
                // Keep the author's declarations until a usable build arrives.
                fresh.extend(authored);
            } else {
                fresh.push(built.file);
            }
        }
        files.extend(fresh);
        (files, outputs)
    }

    fn malformed_output(db: &IndexInputs, built: &BuiltFrom) -> bool {
        built.transformed
            && crate::queries::analysis_file_kind(db, built.file)
                == crate::queries::AnalysisFileKind::Json
            && !salp_source::json_parse(db, built.file)
                .document()
                .is_tolerant()
    }

    /// The latest build can still be available to diagnostics after the
    /// index has switched back to the authored file.
    pub(crate) fn indexes_transformed_text(&self, db: &IndexInputs, path: &str) -> bool {
        self.effective.built_from.get(path).is_some_and(|built| {
            built.transformed
                && self.fresh(db, built, self.sources.file(path))
                && !Self::malformed_output(db, built)
        })
    }

    /// Note every candidate once, even if it is for another editor or config.
    pub(crate) fn accept_effective(
        &mut self,
        outputs: &salp_source::EffectiveOutputs,
        editor: Option<&str>,
    ) -> bool {
        if outputs.generation == self.effective.generation {
            return false;
        }
        self.effective.generation = outputs.generation;
        match outputs.provenance.as_ref() {
            Some(OutputProvenance::Development {
                config,
                editor: producer,
            }) => {
                self.config_source.as_ref() == Some(config)
                    && producer
                        .as_deref()
                        .is_none_or(|producer| Some(producer) == editor)
            }
            Some(OutputProvenance::RetiredConfig(config)) => {
                self.config_source.as_ref() == Some(config)
            }
            None => false,
        }
    }

    pub(crate) fn config_source(&self) -> Option<Arc<str>> {
        self.config_source.clone()
    }

    pub(crate) fn observe_config_source(
        &mut self,
        db: &mut IndexInputs,
        source: Option<&str>,
    ) -> bool {
        if self.config_source.as_deref() == source {
            return false;
        }
        self.config_source = source.map(Arc::from);
        // Reconsider a batch that arrived before its configuration update.
        self.effective.generation = 0;
        self.effective.revision = 0;
        if self.effective.built_from.is_empty() {
            return false;
        }
        self.replace_effective(db, &OutputState::default())
    }

    /// Install an accepted batch and update index membership.
    pub(crate) fn replace_effective(&mut self, db: &mut IndexInputs, state: &OutputState) -> bool {
        let outputs = &state.latest.outputs;
        self.effective.edited = false;
        let previous = std::mem::replace(&mut self.effective.held, Arc::clone(&state.latest));
        let pairs = || outputs.iter().zip(previous.outputs.iter());
        let same_files = !std::mem::take(&mut self.effective.relisted)
            && self.effective.built_from.len() == outputs.iter().count()
            && self.effective.built_from.len() == previous.outputs.iter().count()
            && pairs().all(|(output, held)| std::ptr::eq(output, held) || output.path == held.path);
        // What is known of an output's inputs also depends on the project's
        // files, so only one without any is as before.
        let changed: Vec<_> = if same_files {
            pairs()
                .filter(|(output, held)| !std::ptr::eq(*output, *held) || !output.inputs.is_empty())
                .map(|(output, _)| output)
                .collect()
        } else {
            outputs.iter().collect()
        };
        // A build on a case-insensitive host can name an authored file in
        // other case: index paths as the project spells them, through one
        // case-folded map per batch that has such a path.
        let folded = std::cell::LazyCell::new(|| {
            self.sources
                .members()
                .map(|(path, _)| (path.to_ascii_lowercase(), path.to_owned()))
                .collect::<std::collections::HashMap<_, _>>()
        });
        let spelled = |path: &str| match self.fold_case {
            true if !self.sources.contains(path) => folded
                .get(&path.to_ascii_lowercase())
                .cloned()
                .unwrap_or_else(|| path.to_owned()),
            _ => path.to_owned(),
        };
        let paths: Vec<_> = changed.iter().map(|output| spelled(&output.path)).collect();
        let texts = paths.iter().zip(&changed);
        let texts = texts.map(|(path, output)| (path.clone(), output.text.clone()));
        let inputs = &mut self.effective.inputs;
        let rewritten = if same_files {
            texts.fold(false, |rewritten, (path, text)| {
                inputs.set_disk(db, &path, Some(text)).changed() | rewritten
            })
        } else {
            let texts = texts.map(|(path, text)| (path, text, false));
            inputs.sync_effective(db, texts).changed()
        };
        let input = self.input;
        let roots = [
            input.behavior_pack(db).as_deref(),
            input.resource_pack(db).as_deref(),
            input.skin_pack(db).as_deref(),
            input.world_template(db).as_deref(),
        ];
        // The project never holds some sources, such as a file type only an
        // extension's loader reads or data outside the packs. Their absence
        // does not mean they were deleted; the next build follows them. Nor
        // does closing the editor of one, so its overlay does not count.
        let files = self.extension_files(db);
        let tracked = |path: &str| {
            self.sources.disk(path).is_some()
                || ((classify_workspace_path_in(path.into(), &files) == WorkspacePathKind::Text
                    || self.loaders.reads(path.into()))
                    && roots
                        .iter()
                        .flatten()
                        .any(|root| camino::Utf8Path::new(path).starts_with(root)))
        };
        let mut untracked = BTreeMap::new();
        let built_from = paths.into_iter().zip(&changed).map(|(path, output)| {
            let inputs = output
                .inputs
                .iter()
                .map(|(path, text)| (spelled(path), text.clone()))
                .filter(|(path, text)| {
                    let tracked = tracked(path);
                    if !tracked {
                        untracked.insert(self.folded(path), text.clone());
                    }
                    tracked
                })
                .collect();
            // Most texts are the ones of the previous outputs.
            let previous = self.effective.built_from.get(&path);
            let marked = match previous {
                Some(previous) if previous.authored == output.authored => previous.marked,
                _ => output
                    .authored
                    .as_ref()
                    .is_some_and(salp_bedrock_catalog::is_transformed_revision),
            };
            // The project's own copy, which compares faster with its files.
            let held = self.sources.effective(&path);
            let authored = output.authored.as_ref();
            let built = BuiltFrom {
                file: self.effective.inputs.file(&path).expect("just written"),
                authored: authored
                    .map(|text| held.filter(|held| *held == text).unwrap_or(text).clone()),
                transformed: authored.is_some_and(|authored| *authored != output.text),
                marked,
                inputs,
                global: output.global,
            };
            (path, built)
        });
        let built_from: Vec<_> = built_from.collect();
        if !same_files {
            self.effective.built_from.clear();
        }
        self.effective.built_from.extend(built_from);
        self.effective.read = self
            .effective
            .built_from
            .values()
            .flat_map(|built| built.inputs.iter().map(|(path, _)| path.clone()))
            .collect();
        self.effective.untracked = untracked;
        self.effective.build = HeldBuild {
            generation: state.latest.generation,
            ticket: state.built,
            unsaved: !matches!(
                &state.latest.provenance,
                Some(OutputProvenance::Development { editor: None, .. })
            ),
        };
        self.effective.custom.clear();
        if !outputs.is_empty() {
            self.note_custom(&state.changes);
        }
        self.effective.revision = state.revision;
        self.effective.edits_changed = false;
        self.effective.outdated = self.misses(&state.changes);
        let changed = self.publish_files(db);
        rewritten || changed
    }

    /// Read the project as a build of the very sources held here left it:
    /// `outputs` are all it made, or `None` when it failed. Only for a project
    /// that is not edited afterwards.
    pub(crate) fn set_build(
        &mut self,
        db: &mut IndexInputs,
        outputs: Option<&salp_source::OutputList>,
    ) {
        self.input.set_built(db, Some(outputs.is_some()));
        let Some(outputs) = outputs else {
            return;
        };
        self.effective.current = true;
        // A file the build only copied is already here as it was written.
        let changed = outputs.filtered(|output| {
            output.authored.as_ref() != Some(&output.text)
                || output.inputs.iter().any(|(input, _)| *input != output.path)
                || salp_bedrock_catalog::is_transformed_revision(&output.text)
        });
        self.replace_effective(
            db,
            &OutputState {
                latest: Arc::new(salp_source::EffectiveOutputs {
                    outputs: changed,
                    ..Default::default()
                }),
                ..OutputState::default()
            },
        );
        let fragments = self.fragments(db);
        self.input.set_fragments(db, fragments);
    }

    /// Apply a changed `config.json` to the existing inputs.
    pub(crate) fn set_config(&mut self, db: &mut IndexInputs, config: &ProjectConfig) {
        self.loader_names.clone_from(&config.loader_names);
        self.loaders = config.loaders.clone();
        self.publish_custom_sources(db);
        self.indent = config.indent;
        let settings = &config.settings;
        let roots = &config.pack_roots;
        let input = self.input;
        input.set_namespace(db, settings.namespace.clone());
        input.set_target_version(db, settings.target_version.clone());
        input.set_experimental_gameplay(
            db,
            settings
                .experimental_gameplay
                .iter()
                .map(|(name, enabled)| (name.clone(), *enabled))
                .collect(),
        );
        input.set_bds_project(db, settings.bds_project);
        input.set_declared(db, settings.declared.clone());
        input.set_keep(db, config.keep.clone());
        input.set_behavior_pack(db, roots.behavior_pack.clone());
        input.set_resource_pack(db, roots.resource_pack.clone());
        input.set_skin_pack(db, roots.skin_pack.clone());
        input.set_world_template(db, roots.world_template.clone());
    }

    pub(crate) fn root_uri(&self) -> &str {
        &self.root_uri
    }

    pub(crate) fn source_revision(&self) -> u64 {
        self.source_revision
    }

    pub(crate) fn note_source_revision(&mut self, revision: u64) {
        self.source_revision = self.source_revision.max(revision);
    }

    /// Whether `uri` names a file inside this project, or its root.
    pub(crate) fn contains(&self, uri: &str) -> bool {
        relative_path_in(&self.root_uri, uri, self.fold_case).is_some()
    }

    /// Project-relative path for a URI inside this project.
    pub(crate) fn relative_path(&self, uri: &str) -> Option<String> {
        let path = relative_path_in(&self.root_uri, uri, self.fold_case)?;
        if !self.fold_case || self.sources.retained(&path).is_some() {
            return Some(path);
        }
        Some(
            self.sources
                .spelled_ignoring_case(&path)
                .map_or(path, str::to_owned),
        )
    }

    /// The input chosen for an editor can outlive a provisional snapshot.
    /// A later seed may keep only another spelling of the same path.
    pub(crate) fn editor_path(&self, uri: &str) -> Option<String> {
        let path = self.relative_path(uri)?;
        if self.sources.retained(&path).is_none() {
            return Some(path);
        }
        Some(self.live_spelling(&path).map_or(path, str::to_owned))
    }

    /// The live file spelled like `path` except for case, when `path` itself
    /// is none.
    pub(crate) fn live_spelling(&self, path: &str) -> Option<&str> {
        if !self.fold_case || self.sources.contains(path) {
            return None;
        }
        self.files()
            .map(|(live, _)| live)
            .find(|live| live.eq_ignore_ascii_case(path))
    }

    pub(crate) fn file_uri(&self, relative_path: &str) -> String {
        join_workspace_uri(&self.root_uri, relative_path)
    }

    pub(crate) fn open_editor(
        &mut self,
        path: &str,
        uri: &str,
        documents: &BTreeMap<String, crate::documents::Document>,
    ) {
        if self.sources.overlay(path).is_none() {
            return;
        }
        // Only the first collision needs to locate the original owner.
        let file = self.sources.file(path);
        if let Some(owners) = self.shared_editors.get_mut(path) {
            owners.insert(uri.to_owned());
        } else if let Some(first) = documents
            .values()
            .find(|doc| doc.input.is_some_and(|input| Some(input.file) == file))
        {
            self.shared_editors.insert(
                path.to_owned(),
                BTreeSet::from([first.uri.clone(), uri.to_owned()]),
            );
        }
    }

    /// Prefer the last surviving URI in the same order used for a reseed.
    pub(crate) fn close_editor(&mut self, path: &str, uri: &str) -> Option<String> {
        let owners = self.shared_editors.get_mut(path)?;
        owners.remove(uri);
        if owners.len() == 1 {
            self.shared_editors.remove(path)?.pop_last()
        } else {
            owners.last().cloned()
        }
    }

    /// A case-only rename retired `path`: drop its overlay, and its owners,
    /// so closing one of them cannot restore the deleted file.
    pub(crate) fn retire_editors(&mut self, db: &mut IndexInputs, path: &str) {
        self.shared_editors.remove(path);
        self.remove_overlay(db, path.to_owned());
    }

    /// Write an editor buffer as the overlay of its input. The project view
    /// republishes it at `due`. Returns the path's one input.
    pub(crate) fn set_overlay(
        &mut self,
        db: &mut IndexInputs,
        relative_path: String,
        source: salp_revision::Revision,
        base: Option<salp_source::ParseBase>,
        due: Instant,
    ) -> Option<SourceFile> {
        let transformed = self.is_unbuilt_transformed(&relative_path);
        let update = self
            .sources
            .set_revision_after(db, &relative_path, source, base);
        let file = self.sources.retained(&relative_path);
        if update.changed() {
            self.note_edit(&relative_path);
        }
        self.record(relative_path, update, transformed, due);
        file
    }

    /// Stop overlaying a closed buffer; its disk text returns immediately.
    pub(crate) fn remove_overlay(&mut self, db: &mut IndexInputs, relative_path: String) {
        let transformed = self.is_unbuilt_transformed(&relative_path);
        let update = self.sources.close_editor(db, &relative_path);
        if update.changed() {
            self.note_edit(&relative_path);
        }
        self.record(relative_path, update, transformed, Instant::now());
    }

    /// Record the saved text as the file's disk contribution.
    pub(crate) fn set_saved(
        &mut self,
        db: &mut IndexInputs,
        relative_path: String,
        source: Revision,
    ) {
        let transformed = self.is_unbuilt_transformed(&relative_path);
        let update = self.sources.set_disk(db, &relative_path, Some(source));
        self.record(relative_path, update, transformed, Instant::now());
    }

    /// Apply a host or disk change to a binary file the index reads: its
    /// bytes, behind an empty path stub; `None` deletes it.
    pub(crate) fn set_disk_bytes(
        &mut self,
        db: &mut IndexInputs,
        relative_path: String,
        bytes: Option<Arc<[u8]>>,
    ) {
        let mut update = match &bytes {
            Some(_) if self.sources.disk(&relative_path).is_some() => {
                salp_source::SourceUpdate::default()
            }
            Some(_) => self.sources.set_disk(db, &relative_path, Some("".into())),
            None => return self.set_disk(db, relative_path, None),
        };
        let written = self.sources.set_bytes(db, &relative_path, bytes);
        update.content |= written.content;
        self.record(relative_path, update, false, Instant::now());
    }

    /// Apply a host or disk change. The text of an open document stays when
    /// its file is deleted.
    /// Text equal to the held disk text is not copied again.
    pub(crate) fn set_disk(
        &mut self,
        db: &mut IndexInputs,
        relative_path: String,
        source: Option<Revision>,
    ) {
        if source.is_some() && self.sources.disk(&relative_path) == source.as_ref() {
            return;
        }
        let transformed = self.is_unbuilt_transformed(&relative_path);
        let removed = source.is_none();
        let mut update = self.sources.set_disk(db, &relative_path, source);
        if removed {
            let cleared = self.sources.set_bytes(db, &relative_path, None);
            update.content |= cleared.content;
        }
        self.record(relative_path, update, transformed, Instant::now());
    }

    /// Whether `path` is a JSON file whose text looks as if a build changes it
    /// although the outputs held don't contain it. Then the project is not
    /// what a build makes ([`Self::is_built`]).
    fn is_unbuilt_transformed(&self, path: &str) -> bool {
        !self.effective.built_from.is_empty()
            && (path.ends_with(".json") || path.ends_with(".jsonc"))
            && !self.effective.built_from.contains_key(path)
            && self
                .sources
                .effective(path)
                .is_some_and(salp_bedrock_catalog::is_transformed_revision)
    }

    /// Note a write. `was_transformed` is [`Self::is_unbuilt_transformed`]
    /// from before it.
    fn record(
        &mut self,
        relative_path: String,
        update: salp_source::SourceUpdate,
        was_transformed: bool,
        due: Instant,
    ) {
        if !update.changed() {
            return;
        }
        if update.membership && salp_typescript::is_script(&relative_path) {
            if self.sources.contains(&relative_path) {
                self.script_members += 1;
            } else {
                self.script_members -= 1;
            }
        }
        // An authored change can make the output at its path stale (or fresh
        // again), which changes the published file list.
        let coarse =
            !self.effective.edited && self.effective.built_from.values().any(|built| built.global);
        self.effective.edited = true;
        self.effective.relisted |= update.membership;
        self.membership |= update.membership
            || coarse
            || self.effective.built_from.contains_key(&relative_path)
            || self.effective.read.contains(&relative_path)
            || self.effective.custom.contains_key(&relative_path)
            || was_transformed != self.is_unbuilt_transformed(&relative_path);
        if self.journal.len() == JOURNAL_LIMIT {
            // Readers this far behind compare everything once instead.
            self.journal.clear();
            self.journal_epoch = next_journal_epoch();
        }
        self.pending.schedule(&relative_path, due);
        self.journal.push(relative_path);
    }

    /// Where the authored-source journal ends now.
    pub(crate) fn journal_cursor(&self) -> JournalCursor {
        JournalCursor {
            epoch: self.journal_epoch,
            len: self.journal.len(),
        }
    }

    /// Paths written since `cursor`, possibly repeated, or `None` when the
    /// cursor belongs to another project or a trimmed journal and the
    /// reader must compare every file.
    pub(crate) fn journal_since(&self, cursor: JournalCursor) -> Option<&[String]> {
        (cursor.epoch == self.journal_epoch)
            .then(|| self.journal.get(cursor.len..))
            .flatten()
    }

    /// Committed project files, by project-relative path.
    pub(crate) fn files(&self) -> impl Iterator<Item = (&str, SourceFile)> {
        self.sources.members()
    }

    pub(crate) fn files_under(&self, directory: &str) -> Vec<String> {
        self.sources.members_under(directory)
    }

    pub(crate) fn shared_revision(&self, relative_path: &str) -> Option<Revision> {
        self.sources.effective(relative_path).cloned()
    }

    /// Saved text the project holds, so a host can reuse it instead of a copy.
    pub(crate) fn saved_source(&self, relative_path: &str) -> Option<&Revision> {
        self.sources.disk(relative_path)
    }

    /// Without build outputs every indexed span already points into an
    /// authored file. Counts can then use the cached file list directly.
    pub(crate) fn has_build_outputs(&self) -> bool {
        !self.effective.built_from.is_empty()
    }

    pub(crate) fn file(&self, relative_path: &str) -> Option<SourceFile> {
        self.sources.file(relative_path)
    }

    pub(crate) fn has_transformer_changes(&self) -> bool {
        self.pending.manifests != 0
    }

    pub(crate) fn has_pending_membership(&self) -> bool {
        self.membership
    }

    pub(crate) fn has_pending(&self) -> bool {
        !self.pending.paths.is_empty()
    }

    /// When the earliest pending change becomes due.
    pub(crate) fn next_due(&self) -> Option<Instant> {
        self.pending.next()
    }

    /// Whether a commit now would write any input.
    pub(crate) fn has_due(&self) -> bool {
        self.next_due().is_some_and(|due| due <= Instant::now())
    }

    /// Make every pending change due now, ahead of its debounce.
    pub(crate) fn expedite_pending(&mut self) {
        self.pending.expedited = self.has_pending();
    }

    /// Publish due paths: their inputs are already written, so this only
    /// republishes membership and reports whether project analysis must be
    /// refreshed. `deadline` bounds nothing left to write; it is kept for
    /// hosts that pass a poll budget.
    pub(crate) fn commit_due(&mut self, db: &mut IndexInputs, _deadline: Option<Instant>) -> bool {
        let changed = self.pending.drain_due(Instant::now());
        if changed && std::mem::take(&mut self.membership) {
            self.publish_files(db);
        }
        changed
    }
}

#[cfg(test)]
mod takeover_tests;

#[cfg(test)]
mod pending_tests {
    use super::*;

    #[test]
    fn pending_writes_coalesce_to_the_earliest_deadline_and_drain_only_due_paths() {
        let now = Instant::now();
        let later = now + Duration::from_secs(10);
        let last = later + Duration::from_secs(10);
        let mut pending = PendingChanges::default();
        let manifest = "salp/extensions/demo/manifest.json";
        pending.schedule(manifest, last);
        pending.schedule(manifest, later);
        pending.schedule(manifest, last);
        for i in 0..256 {
            pending.schedule(&format!("BP/scripts/{i}.ts"), last);
        }
        pending.schedule("BP/scripts/12.ts", now);
        assert_eq!(pending.next(), Some(now));
        assert_eq!(pending.manifests, 1);
        assert!(pending.drain_due(now));
        assert!(!pending.drain_due(now));
        assert_eq!(pending.next(), Some(later));
        assert_eq!(pending.paths.len(), 256);
        assert!(pending.drain_due(later));
        assert_eq!(pending.manifests, 0);
        assert_eq!(pending.next(), Some(last));
        assert_eq!(pending.deadlines.len(), 255);
        pending.expedited = true;
        assert!(pending.drain_due(now));
        assert!(pending.paths.is_empty());
        assert_eq!(pending.next(), None);
        pending.schedule(manifest, last);
        assert!(!pending.drain_due(now));
        assert!(pending.drain_due(last));
        assert_eq!(pending.manifests, 0);
    }
}

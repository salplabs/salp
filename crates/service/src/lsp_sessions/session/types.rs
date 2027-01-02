use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use salp_lsp::Dispatcher;

/// Keep the import digest across captures without retaining script buffers.
/// A missing inherited configuration has neither text nor digest.
#[derive(Default)]
struct TypeInput {
    config: Option<salp_revision::Revision>,
    stamp: Option<u64>,
    digest: Option<u64>,
}

impl TypeInput {
    fn read(
        analysis: &salp_analysis::Analysis,
        path: &str,
        text: &salp_revision::Revision,
        previous: Option<&Self>,
    ) -> Self {
        let script = salp_typescript::is_script(path);
        let stamp = if script {
            analysis.source_stamp(path, text)
        } else {
            None
        };
        let digest = match previous {
            Some(old)
                if (stamp.is_some() && old.stamp == stamp) || old.config.as_ref() == Some(text) =>
            {
                old.digest
            }
            _ => salp_typescript::acquisition_input(path, text),
        };
        Self {
            config: (!script).then(|| text.clone()),
            stamp,
            digest,
        }
    }
}

/// What type acquisition reads, or `None` without scripts.
pub(in crate::lsp_sessions) fn type_sources(
    server: &mut Dispatcher,
) -> Option<Arc<salp_typescript::Sources>> {
    let mut sources = server.typescript_sources()?;
    // Its `targetVersion` picks the Script API builds.
    if let Some(config) = server.analysis().project_config_source() {
        Arc::make_mut(&mut sources)
            .files
            .insert("config.json".to_owned(), config.into());
    }
    Some(sources)
}

type TypeInputKeys = BTreeMap<String, TypeInput>;

/// The state of type acquisition. If an input changes during a fetch, the state
/// returns to `Reserved` and the same worker starts over. The keys are kept to
/// reuse the digests of unchanged files.
enum Phase {
    Needed(TypeInputKeys),
    Reserved(TypeInputKeys),
    Fetching(TypeInputKeys),
    Current(TypeInputKeys),
    NoScripts,
}

impl Phase {
    fn current_keys(&self) -> Option<&TypeInputKeys> {
        static EMPTY: TypeInputKeys = BTreeMap::new();
        match self {
            Self::Fetching(keys) | Self::Current(keys) => Some(keys),
            Self::NoScripts => Some(&EMPTY),
            Self::Needed(_) | Self::Reserved(_) => None,
        }
    }
}

pub(in crate::lsp_sessions) struct TypeAcquisition {
    phase: Phase,
    pub(in crate::lsp_sessions) generation: u64,
    /// Compare only the last edit of each script between polls.
    pending_scripts: BTreeSet<String>,
    /// Inputs of the last capture that differ from the saved files. Other
    /// editors get the types once these are saved.
    unsaved: BTreeSet<String>,
}

impl Default for TypeAcquisition {
    fn default() -> Self {
        Self {
            phase: Phase::Needed(BTreeMap::new()),
            generation: 0,
            pending_scripts: BTreeSet::new(),
            unsaved: BTreeSet::new(),
        }
    }
}

impl TypeAcquisition {
    pub(super) fn pending(&self) -> bool {
        !self.pending_scripts.is_empty() || self.running()
    }

    pub(super) fn accepts(&mut self, server: &mut Dispatcher, generation: u64) -> bool {
        self.check_script_imports(server);
        matches!(self.phase, Phase::Fetching(_)) && generation == self.generation
    }

    pub(in crate::lsp_sessions) fn installed_package_changed(&mut self) {
        if !matches!(self.phase, Phase::NoScripts) {
            self.invalidate();
        }
    }

    /// Whether the last capture read what the saved files contain.
    pub(in crate::lsp_sessions) fn matches_disk(&self) -> bool {
        self.unsaved.is_empty()
    }

    /// Write the types for other editors if they waited for this file.
    pub(super) fn written(&mut self, path: &str) {
        if self.unsaved.contains(path) {
            self.invalidate();
        }
    }

    pub(super) fn invalidate(&mut self) {
        self.pending_scripts.clear();
        self.generation = self.generation.wrapping_add(1);
        self.phase = match &mut self.phase {
            Phase::Fetching(keys) => Phase::Reserved(std::mem::take(keys)),
            Phase::Current(keys) => Phase::Needed(std::mem::take(keys)),
            Phase::NoScripts => Phase::Needed(BTreeMap::new()),
            Phase::Reserved(_) | Phase::Needed(_) => return,
        };
    }

    pub(super) fn edited(&mut self, analysis: &salp_analysis::Analysis, path: &str) {
        let Some(keys) = self.phase.current_keys() else {
            return;
        };
        if salp_fs::layout::types_path(path).is_some()
            || path.split('/').any(|part| part == "node_modules")
        {
            return;
        }
        if salp_typescript::is_script(path) {
            if matches!(self.phase, Phase::NoScripts) {
                self.invalidate();
            } else {
                self.pending_scripts.insert(path.to_owned());
            }
            return;
        }
        if !keys.contains_key(path) && salp_typescript::acquisition_input(path, "").is_none() {
            return;
        }
        let text = if path == "config.json" {
            analysis.project_config_source().map(Into::into)
        } else {
            analysis.project_source(path)
        };
        self.compare(analysis, path, text.as_ref());
    }

    /// Check the final edits between requests and before publishing a fetch.
    /// If one input changed, the next capture will read all the others.
    pub(in crate::lsp_sessions) fn check_script_imports(
        &mut self,
        server: &mut Dispatcher,
    ) -> bool {
        while let Some(path) = self.pending_scripts.pop_first() {
            let text = server.analysis().project_source(&path);
            self.compare(server.analysis(), &path, text.as_ref());
            if self.phase.current_keys().is_none() {
                return true;
            }
        }
        false
    }

    pub(super) fn saved(
        &mut self,
        analysis: &salp_analysis::Analysis,
        path: &str,
        text: Option<&salp_revision::Revision>,
    ) {
        self.pending_scripts.remove(path);
        self.compare(analysis, path, text);
    }

    /// Advance the generation only when `path` changes the acquisition plan.
    /// Body edits keep the same imports, so typing never re-runs acquisition.
    fn compare(
        &mut self,
        analysis: &salp_analysis::Analysis,
        path: &str,
        text: Option<&salp_revision::Revision>,
    ) {
        let Some(keys) = self.phase.current_keys() else {
            return;
        };
        if matches!(self.phase, Phase::NoScripts) && salp_typescript::is_script(path) {
            self.invalidate();
            return;
        }
        let previous = keys.get(path);
        let script = salp_typescript::is_script(path);
        let next = text
            .map(|text| TypeInput::read(analysis, path, text, previous))
            .unwrap_or_default();
        // Even a script with no imports can satisfy a local alias. An inherited
        // config can have any JSON filename and was selected at capture time.
        let script_set_changed = script
            && previous.is_some() != text.is_some()
            && (keys.contains_key("tsconfig.json") || keys.contains_key("jsconfig.json"));
        let selected_json_changed = (path.ends_with(".json") || path.ends_with(".jsonc"))
            && previous.is_some_and(|input| input.config.as_ref() != text);
        let changed = script_set_changed
            || selected_json_changed
            || next.digest != previous.and_then(|input| input.digest);
        if script {
            if let Phase::Current(keys) | Phase::Fetching(keys) = &mut self.phase {
                if let Some(entry) = keys.get_mut(path) {
                    *entry = next;
                }
            }
        }
        if changed {
            self.invalidate();
        }
    }

    #[cfg(test)]
    pub(super) fn holds_digest_only(&self, path: &str) -> bool {
        let input = &self.phase.current_keys().unwrap()[path];
        input.config.is_none() && input.digest.is_some()
    }

    /// Whether the last capture still describes the current type inputs.
    #[cfg(test)]
    pub(in crate::lsp_sessions) fn current(&self) -> bool {
        self.phase.current_keys().is_some()
    }

    pub(in crate::lsp_sessions) fn running(&self) -> bool {
        matches!(self.phase, Phase::Reserved(_) | Phase::Fetching(_))
    }

    /// Reserve the worker for type acquisition. The worker captures the sources
    /// later, because that can commit pending project changes.
    pub(in crate::lsp_sessions) fn reserve(&mut self) -> bool {
        let Phase::Needed(previous) = &mut self.phase else {
            return false;
        };
        self.phase = Phase::Reserved(std::mem::take(previous));
        true
    }

    /// Plan type acquisition again after the worker stopped early, because its
    /// results weren't installed.
    pub(in crate::lsp_sessions) fn abandon(&mut self, server: &mut Dispatcher) {
        if let Phase::Reserved(keys) | Phase::Fetching(keys) = &mut self.phase {
            self.phase = Phase::Needed(std::mem::take(keys));
        }
        server.background_wake().notify();
    }

    pub(super) fn finish(&mut self, server: &mut Dispatcher) {
        if let Phase::Fetching(keys) = &mut self.phase {
            self.phase = Phase::Current(std::mem::take(keys));
        }
        server.background_wake().notify();
    }

    #[cfg(test)]
    pub(in crate::lsp_sessions) fn capture_for_test(
        &mut self,
        server: &mut Dispatcher,
    ) -> Option<(u64, Arc<salp_typescript::Sources>)> {
        self.check_script_imports(server);
        if !self.reserve() {
            return None;
        }
        let inputs = self.capture(server)?;
        self.finish(server);
        Some(inputs)
    }

    pub(in crate::lsp_sessions) fn capture(
        &mut self,
        server: &mut Dispatcher,
    ) -> Option<(u64, Arc<salp_typescript::Sources>)> {
        let Phase::Reserved(previous) = &mut self.phase else {
            return None;
        };
        let Some(sources) = type_sources(server) else {
            // Remember that there are no scripts, so that edits to JSON files
            // don't capture the sources again.
            self.phase = Phase::NoScripts;
            server.background_wake().notify();
            return None;
        };
        let mut configs = salp_typescript::acquisition_configuration_paths(&sources);
        let mut keys: TypeInputKeys = sources
            .files
            .iter()
            .filter_map(|(path, text)| {
                let input = TypeInput::read(
                    server.analysis(),
                    path,
                    text,
                    previous.remove(path).as_ref(),
                );
                let config = configs.remove(path);
                (input.config.is_none() || config || input.digest.is_some())
                    .then(|| (path.clone(), input))
            })
            .collect();
        // Keep unresolved references too, so restoring a deleted base config
        // invalidates any fallback request still in flight.
        keys.extend(configs.into_iter().map(|path| (path, TypeInput::default())));
        let analysis = server.analysis();
        self.unsaved = keys
            .iter()
            .filter(|(path, input)| {
                let Some(text) = sources.files.get(*path) else {
                    return false;
                };
                match analysis.saved_project_source(path) {
                    Some(saved) if saved == *text => false,
                    Some(_) if input.digest.is_none() => true,
                    Some(saved) => salp_typescript::acquisition_input(path, &saved) != input.digest,
                    // The config can come from elsewhere.
                    None => path.as_str() != "config.json",
                }
            })
            .map(|(path, _)| path.clone())
            .collect();
        self.phase = Phase::Fetching(keys);
        Some((self.generation, sources))
    }
}

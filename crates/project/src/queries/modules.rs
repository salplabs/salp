//! Pure loads of builtin loaders, and the one load retained per source.
//! The host selects registered builtins; prepared plugin values stay in the
//! module graph and enter the actual transform/encode inputs.

use std::collections::BTreeMap;
use std::sync::Arc;

use camino::Utf8Path;
use salp_pipeline::{LoadOutput, ModuleContent};
use salp_project_config::builtins::BuiltinLoader;
use salp_project_config::BuildMode;

use super::error::BuildQueryError;
use salp_source::{Database, SourceFile};

/// The `options` of a file's loader, which a builtin's load may read. Files of
/// one loader share them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct LoaderOptions(Option<Arc<BTreeMap<String, serde_json::Value>>>);

impl LoaderOptions {
    pub(crate) fn new(options: Option<&BTreeMap<String, serde_json::Value>>) -> Self {
        Self(
            options
                .filter(|options| !options.is_empty())
                .map(|options| Arc::new(options.clone())),
        )
    }

    /// Whether these are `options`.
    pub(crate) fn matches(&self, options: Option<&BTreeMap<String, serde_json::Value>>) -> bool {
        self.0.as_deref() == options.filter(|options| !options.is_empty())
    }

    fn get(&self) -> &BTreeMap<String, serde_json::Value> {
        static EMPTY: BTreeMap<String, serde_json::Value> = BTreeMap::new();
        self.0.as_deref().unwrap_or(&EMPTY)
    }
}

/// Load text with a pure builtin; `document` parses it when the loader reads
/// JSON.
pub(crate) fn load_text(
    path: &Utf8Path,
    source: &salp_json::Revision,
    document: impl FnOnce() -> Arc<salp_json::JsonDocument>,
    loader: BuiltinLoader,
    mode: BuildMode,
    options: &LoaderOptions,
) -> Result<LoadOutput, BuildQueryError> {
    match loader {
        BuiltinLoader::Json => {
            salp_pipeline::load_json_document(path, document(), mode, options.get())
        }
        // The module shares the input's text allocation.
        BuiltinLoader::Lang => salp_pipeline::load_lang_shared(path, source.clone()),
        BuiltinLoader::Bytes | BuiltinLoader::Passthrough => Ok(LoadOutput::plain(
            ModuleContent::bytes(source.as_bytes()),
            Vec::new(),
            path.to_path_buf(),
            true,
        )),
        _ => unreachable!("effecting loaders must execute on the host"),
    }
    .map_err(|error| BuildQueryError::load(path.as_str(), loader.name(), error))
}

/// The last successful load of one source, with everything it read.
struct Load {
    generation: u64,
    loader: BuiltinLoader,
    mode: BuildMode,
    options: LoaderOptions,
    output: LoadOutput,
}

/// The current load of every source that has one, by dense source index. A
/// build that reaches an unchanged source again shares its loaded content.
/// Failed loads are not kept: they end the build and are read again.
#[derive(Default)]
pub(crate) struct Loads(Vec<Option<Box<Load>>>);

impl Loads {
    /// Load `file` with the builtin implementation the host registry
    /// selected. Plugin overrides and side-effecting loaders never enter here.
    pub(crate) fn load(
        &mut self,
        db: &Database,
        file: SourceFile,
        loader: BuiltinLoader,
        mode: BuildMode,
        options: LoaderOptions,
    ) -> Result<LoadOutput, BuildQueryError> {
        let generation = file.generation(db);
        let revision = file.revision(db);
        let index = file.index();
        let last = self.0.get(index).and_then(Option::as_deref);
        if let Some(load) = last {
            if load.generation == generation
                && load.loader == loader
                && load.mode == mode
                && load.options == options
            {
                return Ok(load.output.clone());
            }
        }
        let output = load_text(
            Utf8Path::new(file.path(db)),
            revision,
            // The same text in another mode, or once saved, keeps its parse,
            // and engines that share artifacts share it too; the loader only
            // decides strict acceptance.
            || match last.map(|load| &load.output.content) {
                Some(ModuleContent::Document { document, .. })
                    if document.revision().same(revision) =>
                {
                    Arc::clone(document)
                }
                _ => salp_source::json_document(db, file),
            },
            loader,
            mode,
            &options,
        )?;
        if self.0.len() <= index {
            self.0.resize_with(index + 1, || None);
        }
        let load = Load {
            generation,
            loader,
            mode,
            options,
            output: output.clone(),
        };
        // Changing build mode reloads every file. Reuse the occupied slots.
        match &mut self.0[index] {
            Some(held) => **held = load,
            slot => *slot = Some(Box::new(load)),
        }
        Ok(output)
    }

    /// Drop the load of a source nothing builds any more.
    pub(crate) fn forget(&mut self, file: SourceFile) {
        if let Some(load) = self.0.get_mut(file.index()) {
            *load = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(path: &str, text: &str) -> (Database, SourceFile) {
        let mut db = Database::new();
        let file = SourceFile::new(&mut db, path.into(), text.into(), false);
        (db, file)
    }

    fn load(
        loads: &mut Loads,
        db: &Database,
        file: SourceFile,
        loader: BuiltinLoader,
        mode: BuildMode,
    ) -> Result<LoadOutput, BuildQueryError> {
        loads.load(db, file, loader, mode, LoaderOptions::default())
    }

    fn document(output: &LoadOutput) -> &Arc<salp_json::JsonDocument> {
        match &output.content {
            ModuleContent::Document { document, .. } => document,
            _ => panic!("an untransformed JSON load stays a document"),
        }
    }

    #[test]
    fn failures_keep_native_diagnostics_and_never_go_stale() {
        use miette::Diagnostic;
        let first_source = "{\"😀\":1,}";
        let (mut db, file) = source("BP/bad.json", first_source);
        let mut loads = Loads::default();
        let captured = |error: &BuildQueryError| {
            let span = error
                .source_code()
                .unwrap()
                .read_span(&(0, 0).into(), 0, usize::MAX)
                .unwrap();
            (span.name().map(str::to_owned), span.data().to_vec())
        };
        let json = BuiltinLoader::Json;
        let first = load(&mut loads, &db, file, json, BuildMode::Production).unwrap_err();
        assert!(first.labels().unwrap().next().is_some());
        assert!(first.help().is_some());
        assert_eq!(
            captured(&first),
            (Some("BP/bad.json".into()), first_source.as_bytes().to_vec())
        );
        file.set_revision(&mut db, "{\"moved\":1,}".into());
        let moved = load(&mut loads, &db, file, json, BuildMode::Production).unwrap_err();
        assert_eq!(captured(&moved).1, b"{\"moved\":1,}");
        file.set_revision(&mut db, "{\"moved\":1}".into());
        load(&mut loads, &db, file, json, BuildMode::Production).unwrap();
        file.set_revision(&mut db, "{".into());
        assert!(load(&mut loads, &db, file, json, BuildMode::Production).is_err());
    }

    #[test]
    fn json_dev_passthrough_accepts_comments_and_rejects_malformed_json() {
        let (mut db, file) = source("BP/a.json", "{ /* c */ \"a\": 1 }");
        let mut loads = Loads::default();
        let json = BuiltinLoader::Json;
        let loaded = load(&mut loads, &db, file, json, BuildMode::Debug).unwrap();
        assert!(loaded.passthrough);
        assert!(matches!(
            loaded.content,
            ModuleContent::Document {
                passthrough: true,
                ..
            }
        ));
        file.set_revision(&mut db, "{".into());
        assert!(load(&mut loads, &db, file, json, BuildMode::Debug).is_err());
    }

    #[test]
    fn unchanged_sources_share_one_load_and_edits_replace_only_their_own() {
        let mut db = Database::new();
        let a = SourceFile::new(&mut db, "BP/a.json".into(), "{\"a\":1}".into(), false);
        let b = SourceFile::new(&mut db, "BP/b.json".into(), "{\"b\":1}".into(), false);
        let mut loads = Loads::default();
        let json = BuiltinLoader::Json;
        let mode = BuildMode::Production;
        let first = load(&mut loads, &db, a, json, mode).unwrap();
        let peer = load(&mut loads, &db, b, json, mode).unwrap();
        // The document keeps the input's allocation.
        assert!(document(&first).revision().same(a.revision(&db)));
        let again = load(&mut loads, &db, a, json, mode).unwrap();
        assert!(Arc::ptr_eq(document(&first), document(&again)));

        a.set_revision(&mut db, "{\"a\":2}".into());
        let edited = load(&mut loads, &db, a, json, mode).unwrap();
        assert!(document(&edited).revision().same(a.revision(&db)));
        // The replaced load stays valid for who holds it.
        assert_eq!(first.content.to_json().unwrap()["a"], 1);
        let kept = load(&mut loads, &db, b, json, mode).unwrap();
        assert!(Arc::ptr_eq(document(&peer), document(&kept)));
    }

    #[test]
    fn only_a_live_text_source_keeps_its_document() {
        use salp_workspace::{ProjectChange, SourceContent};
        let path = "BP/a.json";
        let mut capture = crate::queries::SourceCapture::new();
        for change in [
            ProjectChange::Remove(path.into()),
            ProjectChange::Upsert {
                path: path.into(),
                source: SourceContent::Binary(Default::default()),
            },
        ] {
            capture.apply_source_changes([ProjectChange::Upsert {
                path: path.into(),
                source: "{}".into(),
            }]);
            let file = capture.file(path).unwrap();
            let output = capture
                .load(
                    file,
                    BuiltinLoader::Json,
                    BuildMode::Debug,
                    LoaderOptions::default(),
                )
                .unwrap();
            let weak = Arc::downgrade(document(&output));
            drop(output);
            assert!(weak.upgrade().is_some());
            capture.apply_source_changes([change]);
            assert!(weak.upgrade().is_none());
        }
    }

    #[test]
    fn loader_and_options_changes_reselect_an_unchanged_source() {
        let (db, file) = source("BP/a.json", "{}");
        let mut loads = Loads::default();
        let mode = BuildMode::Production;
        let options = BTreeMap::from([("transformers".into(), serde_json::json!(["@loop"]))]);
        for enabled in [false, true, false] {
            let loaded = loads
                .load(
                    &db,
                    file,
                    BuiltinLoader::Json,
                    mode,
                    LoaderOptions::new(enabled.then_some(&options)),
                )
                .unwrap();
            assert_eq!(loaded.transformers.len(), usize::from(enabled));
            assert!(matches!(loaded.content, ModuleContent::Document { .. }));
        }
        let bytes = load(&mut loads, &db, file, BuiltinLoader::Bytes, mode).unwrap();
        assert!(matches!(bytes.content, ModuleContent::Bytes(_)));
    }

    #[test]
    fn another_mode_loads_again_from_the_same_parse() {
        let (db, file) = source("BP/a.json", "{ /* c */ \"a\": 1 }");
        let mut loads = Loads::default();
        let json = BuiltinLoader::Json;
        let debug = load(&mut loads, &db, file, json, BuildMode::Debug).unwrap();
        let production = load(&mut loads, &db, file, json, BuildMode::Production).unwrap();
        assert!(debug.passthrough);
        assert!(!production.passthrough);
        assert!(Arc::ptr_eq(document(&debug), document(&production)));
    }

    #[test]
    fn a_lang_load_shares_the_input_allocation() {
        let (db, file) = source("RP/texts/en_US.lang", "demo.a=A\n");
        let mut loads = Loads::default();
        let lang = BuiltinLoader::Lang;
        let loaded = load(&mut loads, &db, file, lang, BuildMode::Production).unwrap();
        let ModuleContent::Lang(text) = &loaded.content else {
            panic!("lang stays lang");
        };
        assert!(text.segments()[0].same(file.revision(&db)));
    }

    #[test]
    fn changing_a_loaded_module_leaves_the_retained_load() {
        let (db, file) = source("BP/a.json", "{\"value\":1}");
        let mut loads = Loads::default();
        let json = BuiltinLoader::Json;
        let mode = BuildMode::Production;
        let mut first = load(&mut loads, &db, file, json, mode).unwrap();
        first.content.make_json_mut().unwrap()["value"] = serde_json::json!(2);
        let again = load(&mut loads, &db, file, json, mode).unwrap();
        assert_eq!(again.content.to_json().unwrap()["value"], 1);
    }

    #[test]
    fn a_reused_identity_never_answers_with_its_previous_path() {
        let mut capture = crate::queries::SourceCapture::new();
        let json = BuiltinLoader::Json;
        let mode = BuildMode::Production;
        let options = LoaderOptions::default();
        let old = capture.generated_source("BP/old.json", "");
        // Empty text equals the text a released input is left with.
        capture
            .load(old, BuiltinLoader::Bytes, mode, options.clone())
            .unwrap();
        capture.release_generated(|_| false);
        let new = capture.generated_source("BP/new.json", "");
        let loaded = capture
            .load(new, BuiltinLoader::Bytes, mode, options.clone())
            .unwrap();
        assert_eq!(loaded.output_path, "BP/new.json");
        let error = capture.load(new, json, mode, options).unwrap_err();
        assert!(matches!(error, BuildQueryError::Load { path, .. } if path == "BP/new.json"));
    }
}

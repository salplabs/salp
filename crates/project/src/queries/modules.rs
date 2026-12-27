//! Pure loading queries. The host selects registered builtins; prepared plugin
//! values stay in the module graph and enter the actual transform/encode inputs.

use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, OnceLock};

use camino::Utf8Path;
use salp_pipeline::{AppliedTransformer, ModuleContent};
use salp_project_config::builtins::BuiltinLoader;
use salp_project_config::BuildMode;

use super::error::BuildQueryError;
use salp_source::SourceFile;

/// Content kind for salsa-memoized module payloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub enum ModuleContentKind {
    Lang,
    JavaScript,
    Bytes,
    JsonPassthrough,
    /// Loaded JSON no transformer has written to yet.
    JsonDocument,
    /// JSON a transform edited or produced.
    JsonEdited,
}

/// Retain typed pipeline content across queries; materialize bytes only for hashing/persistence.
/// Equality remains byte-sensitive, including JSON object insertion order.
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct ModuleContentView {
    pub kind: ModuleContentKind,
    content: Arc<ModuleContent>,
    encoded: Arc<OnceLock<Arc<[u8]>>>,
}

impl ModuleContentView {
    pub fn bytes(&self) -> &[u8] {
        self.encoded
            .get_or_init(|| Arc::from(self.content.raw_bytes().as_ref()))
    }

    fn shares_payload(&self, other: &Self) -> bool {
        match (self.content.as_ref(), other.content.as_ref()) {
            (ModuleContent::Lang(a), ModuleContent::Lang(b)) => Arc::ptr_eq(a, b),
            (ModuleContent::JavaScript(a), ModuleContent::JavaScript(b)) => Arc::ptr_eq(a, b),
            (ModuleContent::Bytes(a), ModuleContent::Bytes(b)) => Arc::ptr_eq(a, b),
            (
                ModuleContent::Document { document: a, .. },
                ModuleContent::Document { document: b, .. },
            ) => Arc::ptr_eq(a, b),
            (ModuleContent::Edited(a), ModuleContent::Edited(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }
}

impl PartialEq for ModuleContentView {
    fn eq(&self, other: &Self) -> bool {
        self.kind == other.kind
            && (Arc::ptr_eq(&self.content, &other.content)
                || self.shares_payload(other)
                || self.bytes() == other.bytes())
    }
}
impl Eq for ModuleContentView {}
impl Hash for ModuleContentView {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.kind.hash(state);
        self.bytes().hash(state);
    }
}

/// The `options` of a file's loader, which a builtin's load may read. Keys the
/// memoized load by value, so files of loaders with equal options share it.
#[derive(Debug, Clone, Default)]
pub struct LoaderOptions(Option<Arc<(String, BTreeMap<String, serde_json::Value>)>>);

impl LoaderOptions {
    pub fn new(options: Option<&BTreeMap<String, serde_json::Value>>) -> Self {
        Self(
            options
                .filter(|options| !options.is_empty())
                .map(|options| {
                    let text = serde_json::to_string(options).unwrap_or_default();
                    Arc::new((text, options.clone()))
                }),
        )
    }

    /// Whether these are `options`, compared without serializing them.
    pub(crate) fn matches(&self, options: Option<&BTreeMap<String, serde_json::Value>>) -> bool {
        match (&self.0, options.filter(|options| !options.is_empty())) {
            (None, None) => true,
            (Some(own), Some(options)) => own.1 == *options,
            _ => false,
        }
    }

    fn get(&self) -> &BTreeMap<String, serde_json::Value> {
        static EMPTY: BTreeMap<String, serde_json::Value> = BTreeMap::new();
        self.0.as_ref().map_or(&EMPTY, |options| &options.1)
    }

    fn text(&self) -> &str {
        self.0.as_ref().map_or("", |options| &options.0)
    }
}

impl PartialEq for LoaderOptions {
    fn eq(&self, other: &Self) -> bool {
        self.text() == other.text()
    }
}
impl Eq for LoaderOptions {}
impl Hash for LoaderOptions {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.text().hash(state);
    }
}

/// Result of loading one source file through the salsa builtin slice.
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct LoadedModuleView {
    pub path: String,
    pub loader: String,
    pub output_path: String,
    pub passthrough: bool,
    pub omit: bool,
    pub content: ModuleContentView,
    pub transformers: Arc<[AppliedTransformer]>,
}

/// Convert a salsa content view into a pipeline [`ModuleContent`].
pub fn module_content_to_pipeline(view: &ModuleContentView) -> ModuleContent {
    view.content.as_ref().clone()
}

pub(crate) fn content_from_pipeline(content: &ModuleContent) -> ModuleContentView {
    ModuleContentView {
        kind: match content {
            ModuleContent::Lang(_) => ModuleContentKind::Lang,
            ModuleContent::JavaScript(_) => ModuleContentKind::JavaScript,
            ModuleContent::Bytes(_) => ModuleContentKind::Bytes,
            ModuleContent::Document {
                passthrough: true, ..
            } => ModuleContentKind::JsonPassthrough,
            ModuleContent::Document { .. } => ModuleContentKind::JsonDocument,
            ModuleContent::Edited(_) => ModuleContentKind::JsonEdited,
        },
        content: Arc::new(content.clone()),
        encoded: Arc::default(),
    }
}

/// Load text with a pure builtin; `document` parses it when the loader reads
/// JSON.
pub(crate) fn load_text(
    path: &Utf8Path,
    source: &Arc<str>,
    document: impl FnOnce() -> Arc<salp_json::JsonDocument>,
    loader: BuiltinLoader,
    mode: BuildMode,
    options: &LoaderOptions,
) -> Result<salp_pipeline::LoadOutput, BuildQueryError> {
    match loader {
        BuiltinLoader::Json => {
            salp_pipeline::load_json_document(path, document(), mode, options.get())
        }
        // The module shares the input's text allocation.
        BuiltinLoader::Lang => salp_pipeline::load_lang_shared(path, Arc::clone(source)),
        BuiltinLoader::Bytes | BuiltinLoader::Passthrough => Ok(salp_pipeline::LoadOutput::plain(
            ModuleContent::bytes(source.as_bytes()),
            Vec::new(),
            path.to_path_buf(),
            true,
        )),
        _ => unreachable!("effecting loaders must execute on the host"),
    }
    .map_err(|error| BuildQueryError::load(path.as_str(), loader.name(), error))
}

/// Load a source with the builtin implementation selected by the host registry,
/// given its loader's options. Plugin overrides and side-effecting loaders
/// never enter this query.
#[salsa::tracked]
pub fn loaded_module(
    db: &dyn crate::queries::Db,
    file: SourceFile,
    loader: BuiltinLoader,
    mode: BuildMode,
    options: LoaderOptions,
) -> Result<LoadedModuleView, BuildQueryError> {
    let path = file.path(db);
    let loaded = load_text(
        Utf8Path::new(path),
        file.content(db),
        // The revision's one parse, shared with index and editor queries in
        // the same database; the loader only decides strict acceptance.
        || salp_source::json_document(db, file),
        loader,
        mode,
        &options,
    )?;
    Ok(LoadedModuleView {
        path: path.to_owned(),
        loader: loader.name().to_owned(),
        output_path: loaded.output_path.into_string(),
        passthrough: loaded.passthrough,
        omit: loaded.omit,
        content: content_from_pipeline(&loaded.content),
        transformers: loaded.transformers.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queries::inventory::hydrate_source_inventory;
    use crate::queries::SalpDatabase;

    #[test]
    fn retained_failures_keep_native_diagnostics() {
        use miette::Diagnostic;
        use salsa::Setter;
        let mut db = SalpDatabase::default();
        let first_source = "{\"😀\":1,}";
        let inventory = hydrate_source_inventory(
            &mut db,
            [("BP/bad.json".into(), first_source.into(), false)],
        );
        let file = inventory.files(&db)[0];
        let Err(first) = loaded_module(
            &db,
            file,
            BuiltinLoader::Json,
            BuildMode::Production,
            LoaderOptions::default(),
        ) else {
            panic!("expected failure");
        };
        let first = first.clone();
        let Err(cached) = loaded_module(
            &db,
            file,
            BuiltinLoader::Json,
            BuildMode::Production,
            LoaderOptions::default(),
        ) else {
            panic!("expected cached failure");
        };
        assert_eq!(&first, cached);
        assert!(first.labels().unwrap().next().is_some());
        assert!(first.help().is_some());
        let captured = first
            .source_code()
            .unwrap()
            .read_span(&(0, 0).into(), 0, usize::MAX)
            .unwrap();
        assert_eq!(captured.name(), Some("BP/bad.json"));
        assert_eq!(captured.data(), first_source.as_bytes());
        file.set_content(&mut db).to("{\"moved\":1,}".into());
        let Err(changed) = loaded_module(
            &db,
            file,
            BuiltinLoader::Json,
            BuildMode::Production,
            LoaderOptions::default(),
        ) else {
            panic!("expected updated failure");
        };
        assert_ne!(
            &first, changed,
            "same display error must not retain stale spans/source"
        );
        let captured = changed
            .source_code()
            .unwrap()
            .read_span(&(0, 0).into(), 0, usize::MAX)
            .unwrap();
        assert_eq!(captured.data(), b"{\"moved\":1,}");
        drop(captured);
    }

    #[test]
    fn loaded_module_json_dev_passthrough() {
        let mut db = SalpDatabase::default();
        let inventory = hydrate_source_inventory(
            &mut db,
            [("BP/a.json".into(), "{ /* c */ \"a\": 1 }".into(), false)],
        );
        let file = inventory.files(&db)[0];
        let loaded = loaded_module(
            &db,
            file,
            BuiltinLoader::Json,
            BuildMode::Debug,
            LoaderOptions::default(),
        )
        .as_ref()
        .expect("loaded");
        assert!(loaded.passthrough);
        assert_eq!(loaded.content.kind, ModuleContentKind::JsonPassthrough);
    }

    #[test]
    fn json_dev_passthrough_rejects_malformed_json() {
        let mut db = SalpDatabase::default();
        let inventory =
            hydrate_source_inventory(&mut db, [("BP/a.json".into(), "{".into(), false)]);
        let file = inventory.files(&db)[0];
        assert!(loaded_module(
            &db,
            file,
            BuiltinLoader::Json,
            BuildMode::Debug,
            LoaderOptions::default()
        )
        .is_err());
    }

    #[test]
    fn a_json_load_shares_the_parse_and_the_input_allocation() {
        let mut db = SalpDatabase::default();
        let inventory =
            hydrate_source_inventory(&mut db, [("BP/a.json".into(), "{\"a\":1}".into(), false)]);
        let file = inventory.files(&db)[0];
        let loaded = loaded_module(
            &db,
            file,
            BuiltinLoader::Json,
            BuildMode::Production,
            LoaderOptions::default(),
        )
        .as_ref()
        .expect("loaded");
        let ModuleContent::Document { document, .. } = module_content_to_pipeline(&loaded.content)
        else {
            panic!("an untransformed JSON load stays a document");
        };
        // A build-only database parses inline: no token stream, no second
        // memo, and the document keeps the input's allocation.
        assert!(std::ptr::eq(document.source(), file.content(&db).as_ref()));
    }

    #[test]
    fn a_lang_load_shares_the_input_allocation() {
        let mut db = SalpDatabase::default();
        let inventory = hydrate_source_inventory(
            &mut db,
            [("RP/texts/en_US.lang".into(), "demo.a=A\n".into(), false)],
        );
        let file = inventory.files(&db)[0];
        let loaded = loaded_module(
            &db,
            file,
            BuiltinLoader::Lang,
            BuildMode::Production,
            LoaderOptions::default(),
        )
        .as_ref()
        .expect("loaded");
        let ModuleContent::Lang(text) = module_content_to_pipeline(&loaded.content) else {
            panic!("lang stays lang");
        };
        assert!(Arc::ptr_eq(&text.segments()[0], file.content(&db)));
    }

    #[test]
    fn typed_views_share_json_and_preserve_copy_on_write() {
        let original = ModuleContent::json(serde_json::json!({"value": 1}));
        let view = content_from_pipeline(&original);
        assert!(view.encoded.get().is_none());
        let mut next = module_content_to_pipeline(&view);
        if let (ModuleContent::Edited(a), ModuleContent::Edited(b)) = (&original, &next) {
            assert!(Arc::ptr_eq(a, b));
        } else {
            panic!("expected JSON");
        }
        assert!(
            view.encoded.get().is_none(),
            "conversion must not serialize"
        );
        next.make_json_mut().unwrap()["value"] = serde_json::json!(2);
        assert_eq!(view.bytes(), br#"{"value":1}"#);
        assert_eq!(next.to_json().unwrap()["value"], 2);
    }

    #[test]
    fn typed_view_equality_preserves_json_key_order() {
        let a = content_from_pipeline(&ModuleContent::json(
            serde_json::from_str(r#"{"a":1,"b":2}"#).unwrap(),
        ));
        let b = content_from_pipeline(&ModuleContent::json(
            serde_json::from_str(r#"{"b":2,"a":1}"#).unwrap(),
        ));
        assert_ne!(a, b);
        assert_eq!(a, a.clone());
    }

    #[test]
    fn separately_wrapped_shared_payloads_compare_without_serialization() {
        let content = ModuleContent::json(serde_json::json!({"payload": "x".repeat(4096)}));
        let first = content_from_pipeline(&content);
        let second = content_from_pipeline(&content);
        assert_eq!(first, second);
        assert!(first.encoded.get().is_none());
        assert!(second.encoded.get().is_none());
        let mut changed = content.clone();
        changed.make_json_mut().unwrap()["payload"] = serde_json::json!("different");
        assert_ne!(first, content_from_pipeline(&changed));
    }

    #[test]
    fn document_views_retain_the_shared_document() {
        let original = ModuleContent::document(
            salp_json::JsonDocument::parse(r#"{ /* comment */ "a": 1 }"#),
            true,
        );
        let converted = module_content_to_pipeline(&content_from_pipeline(&original));
        let (
            ModuleContent::Document { document: a, .. },
            ModuleContent::Document { document: b, .. },
        ) = (&original, &converted)
        else {
            panic!("expected documents");
        };
        assert!(Arc::ptr_eq(a, b));
        assert_eq!(converted.to_json().unwrap()["a"], 1);
    }
}

//! Build hook contributions in an extension manifest.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtensionLoader {
    pub name: String,
    /// A JavaScript or TypeScript hook file exporting `load`, or a Wasm guest.
    #[serde(default)]
    pub path: Option<String>,
    /// A language of this extension, whose document is the loaded content.
    #[serde(default)]
    pub language: Option<String>,
    /// The format of the content this loader produces, which transformers
    /// declare in their `formats`. Defaults to the loader's name.
    #[serde(default)]
    pub format: Option<String>,
    /// The files it reads in a project that lists it without an `include`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include: Vec<String>,
    /// Files it never reads, also in a project that sets its own `include`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub exclude: Vec<String>,
    /// Run the Wasm loader's encoder after transforms.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub encode: bool,
}

/// The files a loader reads on its own, as globs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoaderFiles {
    pub include: Vec<String>,
    pub exclude: Vec<String>,
}

/// The files of the loaders that extensions add, by loader name.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExtensionLoaders(Vec<(String, LoaderFiles)>);

impl ExtensionLoaders {
    /// Add the loaders of `manifest`, which replace those of the same name.
    pub fn add(&mut self, manifest: &super::ExtensionManifest) {
        for loader in &manifest.contributes.loaders {
            let normalized = |globs: &[String]| {
                globs
                    .iter()
                    .map(|glob| salp_fs::normalize_pack_path(glob))
                    .collect()
            };
            let files = LoaderFiles {
                include: normalized(&loader.include),
                exclude: normalized(&loader.exclude),
            };
            match self
                .0
                .binary_search_by(|(name, _)| name.as_str().cmp(&loader.name))
            {
                Ok(at) => self.0[at].1 = files,
                Err(at) => self.0.insert(at, (loader.name.clone(), files)),
            }
        }
    }

    pub fn get(&self, name: &str) -> Option<&LoaderFiles> {
        let at = self
            .0
            .binary_search_by(|(loader, _)| loader.as_str().cmp(name));
        at.ok().map(|at| &self.0[at].1)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtensionTransformer {
    pub name: String,
    pub path: String,
    /// The loader formats the transformer accepts, such as `json`. It only
    /// runs where a loader or file asks for it. Missing reads as empty, so
    /// the manifest check can say what to add.
    #[serde(default)]
    pub formats: Vec<String>,
    /// Run only on files whose text contains one of these strings, however
    /// it was requested, found with a byte search before the script is called.
    #[serde(default)]
    pub contains: Option<Vec<String>>,
    /// Project files the transformer reads (globs); they are passed as its
    /// arguments and recorded as its inputs.
    #[serde(default)]
    pub reads: Option<Vec<String>>,
    /// Draft-07 schema for the typed positional argument array.
    #[serde(
        default,
        rename = "argumentsSchema",
        skip_serializing_if = "Option::is_none"
    )]
    pub arguments_schema: Option<serde_json::Value>,
    /// Draft-07 schema for the options object.
    #[serde(
        default,
        rename = "optionsSchema",
        skip_serializing_if = "Option::is_none"
    )]
    pub options_schema: Option<serde_json::Value>,
    /// Declarative editor support. It never executes in the LSP process.
    #[serde(default)]
    pub editor: Option<ExtensionTransformerEditor>,
}

/// Schema shared by completion and build preparation.
#[derive(Debug, Clone, Default)]
pub struct TransformerSchemas {
    pub arguments: Option<serde_json::Value>,
    pub options: Option<serde_json::Value>,
}

impl ExtensionTransformer {
    pub fn schemas(&self) -> TransformerSchemas {
        TransformerSchemas {
            arguments: self.arguments_schema.clone(),
            options: self.options_schema.clone(),
        }
    }
}

impl TransformerSchemas {
    /// The schema of every argument.
    pub(super) fn argument_slots(&self) -> impl Iterator<Item = &serde_json::Value> {
        let schema = self.arguments.as_ref();
        let slots = match schema.and_then(|schema| schema.get("items")) {
            Some(serde_json::Value::Array(items)) => items.as_slice(),
            Some(item) => std::slice::from_ref(item),
            None => &[],
        };
        slots
            .iter()
            .chain(schema.and_then(|schema| schema.get("additionalItems")))
    }

    pub fn argument(&self, index: usize) -> Option<&serde_json::Value> {
        let schema = self.arguments.as_ref()?;
        match schema.get("items")? {
            serde_json::Value::Array(items) => {
                items.get(index).or_else(|| schema.get("additionalItems"))
            }
            item => Some(item),
        }
    }

    pub fn option(&self, name: &str) -> Option<&serde_json::Value> {
        self.options.as_ref()?.get("properties")?.get(name)
    }

    /// The positions among `count` arguments whose slot is a file input.
    pub fn file_argument_indices(&self, count: usize) -> impl Iterator<Item = usize> + '_ {
        (0..count).filter(|&index| self.argument(index).is_some_and(is_transformer_file_input))
    }
}

/// A direct document-relative file argument is also a build input.
pub fn is_transformer_file_input(schema: &serde_json::Value) -> bool {
    schema
        .pointer("/x-salp-reference/path/base")
        .and_then(serde_json::Value::as_str)
        == Some("document")
}

/// Spell a workspace path relative to the source document.
pub fn relative_transformer_path(source: &str, target: &str) -> String {
    let parent = camino::Utf8Path::new(source)
        .parent()
        .unwrap_or(camino::Utf8Path::new(""));
    let from = parent.components().collect::<Vec<_>>();
    let to = camino::Utf8Path::new(target)
        .components()
        .collect::<Vec<_>>();
    let shared = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let up = "../".repeat(from.len() - shared);
    let tail = to[shared..]
        .iter()
        .map(|part| part.as_str())
        .collect::<Vec<_>>()
        .join("/");
    format!("{}{tail}", if up.is_empty() { "./" } else { &up })
}

/// Resolve a project path, with dot-relative paths anchored to the source file.
pub fn resolve_transformer_path(
    from: &camino::Utf8Path,
    argument: &str,
) -> Option<camino::Utf8PathBuf> {
    let argument = salp_fs::normalize_slashes(argument);
    if argument.starts_with('/') || argument.as_bytes().get(1) == Some(&b':') {
        return None;
    }
    if argument.starts_with("./") || argument.starts_with("../") {
        let parent = from.parent().unwrap_or(camino::Utf8Path::new(""));
        return Some(salp_fs::normalize_lexical_path(&parent.join(argument)));
    }
    Some(argument.into())
}

/// A finalizer: runs once per pack after every file is transformed, reads
/// the pack's output files and writes files of its own into it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtensionFinalizer {
    pub name: String,
    /// A JavaScript or TypeScript hook file exporting `finalize`, or a
    /// WebAssembly guest.
    pub path: String,
    /// The output files it sees, as globs relative to the pack root; a
    /// leading `!` excludes and the last matching pattern wins. Every file
    /// when unset. A project's `salp.build.finalizers` entry can replace them.
    #[serde(default)]
    pub files: Option<Vec<String>>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtensionTransformerEditor {
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub snippet: Option<String>,
    #[serde(default)]
    pub options: BTreeMap<String, ExtensionTransformerOption>,
    /// What `(…)` takes: `"path"` (project files), `"text"` or `"none"`.
    #[serde(default)]
    pub arguments: Option<ExtensionTransformerArguments>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtensionTransformerArguments {
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub required: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtensionTransformerOption {
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub values: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtensionRule {
    pub name: String,
    pub path: String,
    /// Files the rule checks (globs); without it, every file. Checked before
    /// the script is called or the file is read for it.
    #[serde(default)]
    pub files: Option<Vec<String>>,
    #[serde(default)]
    pub severity: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

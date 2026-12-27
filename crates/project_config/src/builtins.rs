//! Builtin identities and capabilities shared by execution and nonexecuting tools.
//! This module contains metadata only: no loader, query or scripting dependency.

use crate::extension::LoaderFiles;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoadPreparation {
    None,
    Script,
    Generator,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoaderCapabilities {
    /// Present in the execution registry; passthrough is the implicit fallback.
    pub registered: bool,
    /// Can run entirely as a pure retained source query.
    pub query_owned: bool,
    /// Safe for the scheduler's local reload path when global plugin hooks exist.
    pub incremental: bool,
    pub preparation: LoadPreparation,
}

macro_rules! builtin_loaders {
    ($($variant:ident => ($name:literal, $registered:literal, $query:literal, $incremental:literal, $preparation:ident)),+ $(,)?) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum BuiltinLoader { $($variant),+ }
        impl BuiltinLoader {
            pub const ALL: &'static [Self] = &[$(Self::$variant),+];
            pub fn from_name(name: &str) -> Option<Self> {
                match name { $($name => Some(Self::$variant),)+ _ => None }
            }
            pub const fn name(self) -> &'static str {
                match self { $(Self::$variant => $name),+ }
            }
            pub const fn capabilities(self) -> LoaderCapabilities {
                match self { $(Self::$variant => LoaderCapabilities {
                    registered: $registered, query_owned: $query,
                    incremental: $incremental, preparation: LoadPreparation::$preparation,
                }),+ }
            }
        }
    };
}

builtin_loaders! {
    Passthrough => ("passthrough", false, true, true, None),
    Bytes => ("bytes", true, true, false, None),
    Json => ("json", true, true, true, None),
    Lang => ("lang", true, true, true, None),
    Script => ("script", true, false, true, Script),
    // `script` with `"bundle": false`; builds select it, configs don't name it.
    UnbundledScript => ("script (unbundled)", true, false, true, None),
    Generator => ("generator", true, false, false, Generator),
}

const GENERATOR_FILES: &[&str] = &["**/*.gen.js", "**/*.gen.mjs", "**/*.gen.ts", "**/*.gen.mts"];

impl BuiltinLoader {
    /// The files it reads when a project lists it by name.
    pub fn files(self) -> LoaderFiles {
        let (include, exclude): (&[&str], &[&str]) = match self {
            Self::Json => (&["**/*.json", "**/*.jsonc"], &[]),
            Self::Lang => (&["**/*.lang"], &[]),
            Self::Script => (
                &["**/*.ts", "**/*.js", "**/*.mts", "**/*.mjs"],
                GENERATOR_FILES,
            ),
            Self::Generator => (GENERATOR_FILES, &[]),
            Self::Passthrough | Self::Bytes | Self::UnbundledScript => (&[], &[]),
        };
        let owned = |globs: &[&str]| globs.iter().map(|glob| (*glob).to_owned()).collect();
        LoaderFiles {
            include: owned(include),
            exclude: owned(exclude),
        }
    }
}

macro_rules! builtin_transformers {
    ($($variant:ident => ($name:literal, $query:literal)),+ $(,)?) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum BuiltinTransformer { $($variant),+ }
        impl BuiltinTransformer {
            pub const ALL: &'static [Self] = &[$(Self::$variant),+];
            pub fn from_name(name: &str) -> Option<Self> {
                match name { $($name => Some(Self::$variant),)+ _ => None }
            }
            pub const fn name(self) -> &'static str {
                match self { $(Self::$variant => $name),+ }
            }
            pub const fn query_owned(self) -> bool {
                match self { $(Self::$variant => $query),+ }
            }
        }
    };
}

builtin_transformers! {
    Import => ("import", true),
    Extend => ("extend", true),
    Omit => ("omit", true),
    Debug => ("debug", false),
}

/// Built-in transformer metadata for editor completion catalogs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransformerCatalogEntry {
    pub name: String,
    pub detail: String,
    pub snippet: String,
    /// Options accepted in `<name=value>`; editors offer and validate them.
    pub options: Vec<TransformerOptionSpec>,
    /// What the `(…)` arguments are.
    pub arguments: TransformerArgumentsSpec,
}

/// One `<option=value>` a transformer understands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransformerOptionSpec {
    pub name: String,
    pub description: String,
    /// Allowed values; empty means free text.
    pub values: Vec<String>,
}

/// What a transformer's `(…)` arguments refer to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TransformerArgumentKind {
    /// The transformer takes no arguments.
    #[default]
    None,
    /// Project files, relative to the file (`./base.json`) or the project root.
    Path,
    /// Free text.
    Text,
}

impl TransformerArgumentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Path => "path",
            Self::Text => "text",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "path" => Self::Path,
            "text" => Self::Text,
            _ => Self::None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TransformerArgumentsSpec {
    pub kind: TransformerArgumentKind,
    /// A short name for the arguments, e.g. "Files".
    pub label: String,
    pub description: String,
    /// At least one argument is needed.
    pub required: bool,
}

const ARRAY_OPTION: (&str, &str, &[&str]) = (
    "array",
    "How lists merge: `concat` appends them, `replace` keeps only this file's list.",
    &["concat", "replace"],
);

/// Built-in transformers: names, descriptions, options, arguments and LSP
/// completion snippets.
pub fn transformer_catalog() -> Vec<TransformerCatalogEntry> {
    let files = |description: &str| TransformerArgumentsSpec {
        kind: TransformerArgumentKind::Path,
        label: "Files".into(),
        description: description.into(),
        required: true,
    };
    let option = |(name, description, values): (&str, &str, &[&str])| TransformerOptionSpec {
        name: name.into(),
        description: description.into(),
        values: values.iter().map(|value| (*value).into()).collect(),
    };
    BuiltinTransformer::ALL
        .iter()
        .map(|builtin| match builtin {
            BuiltinTransformer::Import => TransformerCatalogEntry {
                name: builtin.name().into(),
                detail: "Merge JSON from dependency paths.".into(),
                snippet:
                    "@import<omit=${1|true,false|}, array=${2|concat,replace|}>(${3:./base.json})"
                        .into(),
                options: vec![
                    option((
                        "omit",
                        "Leave the imported files out of the output pack.",
                        &["true", "false"],
                    )),
                    option(ARRAY_OPTION),
                ],
                arguments: files("Files merged under this one."),
            },
            BuiltinTransformer::Extend => TransformerCatalogEntry {
                name: builtin.name().into(),
                detail: "Merge this JSON over dependency paths.".into(),
                snippet: "@extend<array=${1|concat,replace|}>(${2:./base.json})".into(),
                options: vec![option(ARRAY_OPTION)],
                arguments: files("Files this one is merged over."),
            },
            BuiltinTransformer::Omit => TransformerCatalogEntry {
                name: builtin.name().into(),
                detail: "Omit this source file from the output pack.".into(),
                snippet: "@omit".into(),
                options: Vec::new(),
                arguments: TransformerArgumentsSpec::default(),
            },
            BuiltinTransformer::Debug => TransformerCatalogEntry {
                name: builtin.name().into(),
                detail: "Apply Salp's JSON debug transformer.".into(),
                snippet: "@debug(${1})".into(),
                options: vec![option(("id", "Only debug the event with this name.", &[]))],
                arguments: TransformerArgumentsSpec {
                    kind: TransformerArgumentKind::Text,
                    label: "Events".into(),
                    description: "Events to debug; all events when empty.".into(),
                    required: false,
                },
            },
        })
        .collect()
}

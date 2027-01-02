//! The extension package contract shared by build and editor hosts.
use camino::Utf8Path;
use serde::{Deserialize, Serialize};

mod hooks;
pub mod installed;
mod lexer;
mod theme;
pub use hooks::*;
pub use installed::{project_extensions, ExtensionOrigin, ExtensionPackage, ProjectExtensions};
pub use theme::{theme_contribution_errors, theme_errors};

pub const EXTENSION_ROOT: &str = "salp/extensions";

/// The error for a generator or Dash plugin that the user hasn't allowed.
pub const SCRIPTS_BLOCKED: &str =
    "this project has scripts that you haven't allowed yet: allow them in the Extensions view";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtensionManifest {
    #[serde(rename = "$schema", default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub project_global: bool,
    #[serde(default)]
    pub contributes: ExtensionContributions,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtensionContributions {
    #[serde(default)]
    pub themes: Vec<ThemeContribution>,
    #[serde(default)]
    pub languages: Vec<LanguageContribution>,
    #[serde(default)]
    pub loaders: Vec<ExtensionLoader>,
    #[serde(default)]
    pub transformers: Vec<ExtensionTransformer>,
    #[serde(default)]
    pub finalizers: Vec<ExtensionFinalizer>,
    #[serde(default)]
    pub rules: Vec<ExtensionRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<UiContribution>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UiContribution {
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThemeContribution {
    pub id: String,
    pub label: String,
    pub path: String,
}

impl ExtensionContributions {
    /// The names of the kinds it has, as in the manifest.
    pub fn kinds(&self) -> impl Iterator<Item = &'static str> {
        [
            ("ui", self.ui.is_some()),
            ("themes", !self.themes.is_empty()),
            ("languages", !self.languages.is_empty()),
            ("loaders", !self.loaders.is_empty()),
            ("transformers", !self.transformers.is_empty()),
            ("finalizers", !self.finalizers.is_empty()),
            ("rules", !self.rules.is_empty()),
        ]
        .into_iter()
        .filter_map(|(kind, present)| present.then_some(kind))
    }

    /// The files of its hooks, in the package.
    pub fn hooks(&self) -> impl Iterator<Item = &str> {
        let loaders = self.loaders.iter().filter_map(|entry| entry.path.as_ref());
        loaders
            .chain(self.transformers.iter().map(|entry| &entry.path))
            .chain(self.finalizers.iter().map(|entry| &entry.path))
            .chain(self.rules.iter().map(|entry| &entry.path))
            .map(String::as_str)
    }

    /// The files it names, in the package.
    pub fn files(&self) -> impl Iterator<Item = &str> {
        let themes = self.themes.iter().map(|entry| entry.path.as_str());
        let languages = self.languages.iter();
        self.hooks()
            .chain(themes)
            .chain(languages.filter_map(|entry| entry.path.as_deref()))
            .chain(self.ui.iter().map(|entry| entry.path.as_str()))
    }

    /// Whether builds or checks run JavaScript of the extension. WebAssembly
    /// guests only see what Salp passes to them.
    pub fn runs_scripts(&self) -> bool {
        self.hooks().any(|path| !path.ends_with(".wasm"))
    }
}

/// Whether `path` is the manifest of an extension that a project uses.
pub fn is_manifest_path(path: &str) -> bool {
    manifest_id(path).is_some()
}

/// An editor language with an optional WebAssembly guest.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LanguageContribution {
    pub id: String,
    /// File name endings such as `.yaml`, matched without regard to case.
    pub extensions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lexer: Option<serde_json::Value>,
    #[serde(default)]
    pub line_comment: Option<String>,
    /// Characters that open completion as they are typed.
    #[serde(default)]
    pub completion_triggers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub indentation: Option<LanguageIndentation>,
    /// The guest implements the optional language quick-fix hook.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub quick_fixes: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LanguageIndentation {
    pub width: u8,
    /// Opening suffixes that increase indentation on the next line.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub increase_after: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_enter: Option<LanguageEnter>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LanguageEnter {
    /// The line prefix to continue, including any trailing separator space.
    pub continue_prefix: String,
    /// Markers at the start of the last word of a literal block header.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub literal_block_markers: Vec<String>,
    /// Characters that can follow a literal block marker in that word.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub literal_block_modifiers: String,
    /// Interpret a decimal digit in the header modifiers as a column count.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub literal_indent_digits: bool,
    /// Quote styles whose strings can span physical lines.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub multiline_quotes: Vec<MultilineQuote>,
    /// Paired delimiters in inline collections.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow_brackets: Option<Vec<String>>,
    /// Prefixes of whitespace-delimited annotations before a value.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub value_prefixes: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MultilineQuote {
    Single,
    Double,
}

impl LanguageContribution {
    pub fn matches(&self, path: &str) -> bool {
        self.extensions.iter().any(|extension| {
            path.len() >= extension.len()
                && path.is_char_boundary(path.len() - extension.len())
                && path[path.len() - extension.len()..].eq_ignore_ascii_case(extension)
        })
    }
}

/// `path` relative to the folder of the project's own or the installed
/// extensions, [`EXTENSION_ROOT`] and [`salp_fs::layout::INSTALLED_DIR`].
pub fn path_in_extensions(path: &str) -> Option<&str> {
    path.strip_prefix(EXTENSION_ROOT)
        .or_else(|| path.strip_prefix(salp_fs::layout::INSTALLED_DIR))?
        .strip_prefix('/')
}

/// The extension id of a path `<id>/manifest.json` in one of these folders.
pub fn manifest_id(path: &str) -> Option<&str> {
    path_in_extensions(path)?
        .strip_suffix("/manifest.json")
        .filter(|name| !name.is_empty() && !name.contains('/'))
}

pub fn valid_extension_id(id: &str) -> bool {
    (2..=64).contains(&id.len())
        && id
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && id.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        })
}

/// Each contribution entry point is relative to its package. Accept the
/// conventional leading `./` spelling but require normalized components.
pub fn valid_contribution_path(path: &str) -> bool {
    let path = path.strip_prefix("./").unwrap_or(path);
    !path.is_empty()
        && !path.contains(['\\', ':', '\0'])
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

/// The contributions that `salp check`, builds and the language server read.
const CHECKED_CONTRIBUTIONS: [&str; 5] = [
    "languages",
    "loaders",
    "transformers",
    "finalizers",
    "rules",
];

impl ExtensionManifest {
    /// Parse a manifest, which may hold comments.
    pub fn parse(source: &str, expected_id: &str) -> Result<Self, String> {
        let manifest: Self = salp_json::from_str(source).map_err(|error| error.to_string())?;
        if manifest.id != expected_id || !valid_extension_id(&manifest.id) {
            return Err(format!(
                "manifest id must be a lowercase identifier matching directory `{expected_id}`"
            ));
        }
        if manifest.name.trim().is_empty() || manifest.version.trim().is_empty() {
            return Err("manifest name and version must be non-empty".into());
        }
        let contributions = &manifest.contributes;
        for path in contributions.files() {
            if !valid_contribution_path(path) {
                return Err(format!(
                    "invalid package-relative contribution path `{path}`"
                ));
            }
        }
        if let Some(transformer) = contributions
            .transformers
            .iter()
            .find(|transformer| transformer.formats.is_empty())
        {
            return Err(format!(
                "transformer `{}` needs `formats`, the loader formats it accepts",
                transformer.name
            ));
        }
        for transformer in &contributions.transformers {
            for (field, schema) in [
                ("argumentsSchema", &transformer.arguments_schema),
                ("optionsSchema", &transformer.options_schema),
            ] {
                if schema
                    .as_ref()
                    .is_some_and(|schema| !schema.is_object() && !schema.is_boolean())
                {
                    return Err(format!(
                        "transformer `{}` `{field}` must be a schema object or boolean",
                        transformer.name
                    ));
                }
            }
            // Such a slot would stop being a build input without a word.
            if transformer
                .schemas()
                .argument_slots()
                .any(|slot| slot.get("x-salp-reference").is_some_and(|r| r.is_array()))
            {
                return Err(format!(
                    "transformer `{}` `argumentsSchema`: `x-salp-reference` is one object, not a list",
                    transformer.name
                ));
            }
        }
        for loader in &contributions.loaders {
            let language = loader.language.as_deref();
            let known = language.is_none_or(|id| {
                contributions
                    .languages
                    .iter()
                    .any(|language| language.id == id && language.path.is_some())
            });
            if loader.path.is_some() == language.is_some() || !known {
                return Err(format!(
                    "loader `{}` needs a hook `path` or the `language` of a contributed language",
                    loader.name
                ));
            }
            if loader.encode
                && !loader
                    .path
                    .as_deref()
                    .is_some_and(|path| path.ends_with(".wasm"))
            {
                return Err(format!(
                    "loader `{}` can set `encode` only for a WebAssembly hook",
                    loader.name
                ));
            }
        }
        for language in &contributions.languages {
            let suffix = |text: &str| {
                text.len() > 1
                    && text.starts_with('.')
                    && text[1..].bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-')
                    })
            };
            if let Some(spec) = &language.lexer {
                lexer::validate(spec)
                    .map_err(|why| format!("language `{}` lexer: {why}", language.id))?;
            }
            if (language.path.is_none() && language.lexer.is_none())
                || language.id.trim().is_empty()
                || language.extensions.is_empty()
                || !language
                    .extensions
                    .iter()
                    .all(|extension| suffix(extension))
                || language
                    .completion_triggers
                    .iter()
                    .any(|trigger| trigger.chars().count() != 1)
                || language.indentation.as_ref().is_some_and(|indentation| {
                    !(1..=16).contains(&indentation.width)
                        || indentation.increase_after.iter().any(|suffix| {
                            suffix.is_empty() || suffix.chars().any(char::is_whitespace)
                        })
                        || indentation.on_enter.as_ref().is_some_and(|rule| {
                            let prefix = rule.continue_prefix.trim_end_matches(' ');
                            prefix.is_empty()
                                || prefix.chars().any(char::is_whitespace)
                                || rule.continue_prefix.len() > 32
                                || prefix.len() == rule.continue_prefix.len()
                                || rule.literal_block_markers.iter().any(|marker| {
                                    marker.is_empty() || marker.chars().any(char::is_whitespace)
                                })
                                || rule
                                    .literal_block_modifiers
                                    .chars()
                                    .any(char::is_whitespace)
                                || rule.flow_brackets.as_ref().is_some_and(|pairs| {
                                    pairs
                                        .iter()
                                        .any(|pair| !matches!(pair.as_str(), "[]" | "{}" | "()"))
                                })
                                || rule.value_prefixes.iter().any(|prefix| {
                                    prefix.is_empty() || prefix.chars().any(char::is_whitespace)
                                })
                        })
                })
            {
                return Err(format!("invalid language contribution `{}`", language.id));
            }
        }
        Ok(manifest)
    }
}

impl ExtensionManifest {
    /// Parse the manifest of extension `id` at `path` for `salp check`, a
    /// build or the language server. The error names the file. `None` for a
    /// manifest that only the app reads (themes and UI), whose problems are
    /// not theirs.
    pub fn parse_checked(id: &str, path: &Utf8Path, source: &str) -> Result<Option<Self>, String> {
        let parse = || {
            let value: serde_json::Value =
                salp_json::from_str(source).map_err(|error| error.to_string())?;
            let contributes = value.get("contributes");
            if !CHECKED_CONTRIBUTIONS.iter().any(|kind| {
                contributes
                    .and_then(|contributes| contributes.get(kind))
                    .is_some_and(|entries| {
                        entries.as_array().is_none_or(|entries| !entries.is_empty())
                    })
            }) {
                return Ok(None);
            }
            Self::parse(source, id).map(Some)
        };
        parse().map_err(|error: String| format!("invalid {path}: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_project(id: &str, source: &str) -> Result<Option<ExtensionManifest>, String> {
        let path = format!("salp/extensions/{id}/manifest.json");
        ExtensionManifest::parse_checked(id, Utf8Path::new(&path), source)
    }

    #[test]
    fn argument_references_are_objects() {
        let manifest = |schema: &str| {
            let text = format!(
                r#"{{"id":"hooks","name":"Hooks","version":"1","contributes":{{"transformers":[{{
                    "name":"gen","path":"gen.js","formats":["json"],"argumentsSchema":{schema}
                }}]}}}}"#
            );
            parse_project("hooks", &text)
        };
        let file = r#"{"path":{"base":"document"}}"#;
        manifest(&format!(r#"{{"items":[{{"x-salp-reference":{file}}}]}}"#)).unwrap();
        for schema in [
            format!(r#"{{"items":[{{"x-salp-reference":[{file}]}}]}}"#),
            format!(r#"{{"items":{{"x-salp-reference":[{file}]}}}}"#),
            format!(r#"{{"items":[],"additionalItems":{{"x-salp-reference":[{file}]}}}}"#),
        ] {
            let error = manifest(&schema).unwrap_err().to_string();
            assert!(error.contains("one object, not a list"), "{error}");
        }
    }

    #[test]
    fn project_manifests_may_hold_comments_and_are_skipped_when_only_the_app_reads_them() {
        let commented = r#"{
            // a loader
            "id": "hooks", "name": "Hooks", "version": "1",
            "contributes": { "loaders": [{ "name": "hello", "path": "load.ts" }] }
        }"#;
        assert!(parse_project("hooks", commented).unwrap().is_some());
        // The editor owns themes; an unknown field there is not the build's.
        let theme = r#"{"id":"theme","name":"Theme","version":"1","author":"me",
            "contributes":{"themes":[{"path":"dark.json","label":"Dark"}]}}"#;
        assert!(parse_project("theme", theme).unwrap().is_none());
        assert!(parse_project(
            "theme",
            &theme.replace(
                r#""themes""#,
                r#""rules":[{"name":"r","path":"r.js","author":1}],"themes""#
            ),
        )
        .is_err());
        // A language is checked like a hook, and the error names the file.
        let language = r#"{"id":"notes","name":"Notes","version":"1","author":"me",
            "contributes":{"languages":[{"id":"notes","extensions":[".notes"]}]}}"#;
        let error = parse_project("notes", language).unwrap_err();
        assert!(
            error.starts_with("invalid salp/extensions/notes/manifest.json: ")
                && error.contains("author"),
            "{error}"
        );
    }

    #[test]
    fn parses_ui_and_build_hooks_in_the_same_manifest() {
        let source = r#"{
            "id": "mixed", "name": "Mixed", "version": "1",
            "contributes": {
                "ui": { "path": "extension.ts" },
                "loaders": [{ "name": "hello", "path": "load.ts" }]
            }
        }"#;
        let manifest = ExtensionManifest::parse(source, "mixed").unwrap();
        assert_eq!(manifest.contributes.loaders[0].name, "hello");
        assert_eq!(manifest.contributes.ui.unwrap().path, "extension.ts");
        assert!(
            ExtensionManifest::parse(&source.replace("extension.ts", "../escape.ts"), "mixed")
                .is_err()
        );
    }
}

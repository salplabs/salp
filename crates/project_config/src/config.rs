//! Project `config.json` types and validation (parity with `project_config.ts`).

use std::collections::BTreeMap;

use miette::{Diagnostic, NamedSource, SourceSpan};
use salp_fs::normalize_pack_path;
use salp_json::{Indent, JsonDocument, JsonNode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use crate::builtins::BuiltinLoader;
use crate::extension::ExtensionLoaders;
use crate::keep::KeepList;
use crate::naming::{
    archive_name, check_template, source_folder, ArchiveName, ArchivePack, TemplateUse,
};
use crate::profile::ProfileMap;
use crate::target::{pack_folders, PackKind, TargetEntry, TargetName};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuildMode {
    Debug,
    Production,
}

impl From<salp_protocol::BuildMode> for BuildMode {
    fn from(value: salp_protocol::BuildMode) -> Self {
        match value {
            salp_protocol::BuildMode::Debug => Self::Debug,
            salp_protocol::BuildMode::Production => Self::Production,
        }
    }
}

impl From<BuildMode> for salp_protocol::BuildMode {
    fn from(value: BuildMode) -> Self {
        match value {
            BuildMode::Debug => Self::Debug,
            BuildMode::Production => Self::Production,
        }
    }
}

impl BuildMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Debug => "debug",
            Self::Production => "production",
        }
    }
}

/// Options of the `script` loader that only shape bundles.
const BUNDLE_OPTIONS: [&str; 3] = ["entry", "external", "dynamicImports"];

/// One `salp.build.loaders` entry. A name alone is an entry with nothing else.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct LoaderConfig {
    pub name: String,
    /// The files it reads. Empty for the loader's own [`LoaderFiles`], which
    /// [`ProjectConfig::loaders`] fills in.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub include: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exclude: Option<Vec<String>>,
    /// Passed to the loader. By convention, `transformers` lists transformer
    /// statements, such as `"@loop"`, for the loader to apply to every file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, Value>>,
    /// Set by [`ProjectConfig::loaders`] for one that reads only what the
    /// others leave, so sharing files with those is no conflict.
    #[serde(skip)]
    pub yields: bool,
}

impl<'de> Deserialize<'de> for LoaderConfig {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Entry {
            name: String,
            #[serde(default)]
            include: Vec<String>,
            exclude: Option<Vec<String>>,
            options: Option<BTreeMap<String, Value>>,
        }
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = LoaderConfig;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a loader's name or an object with its name")
            }

            fn visit_str<E>(self, name: &str) -> Result<LoaderConfig, E> {
                Ok(LoaderConfig {
                    name: name.to_owned(),
                    ..LoaderConfig::default()
                })
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                map: A,
            ) -> Result<LoaderConfig, A::Error> {
                let entry = Entry::deserialize(serde::de::value::MapAccessDeserializer::new(map))?;
                Ok(LoaderConfig {
                    name: entry.name,
                    include: entry.include,
                    exclude: entry.exclude,
                    options: entry.options,
                    yields: false,
                })
            }
        }
        deserializer.deserialize_any(Visitor)
    }
}

impl LoaderConfig {
    /// False for a `script` loader that builds each file on its own.
    pub fn bundles(&self) -> bool {
        let bundle = self
            .options
            .as_ref()
            .and_then(|options| options.get("bundle"));
        self.name != "script" || bundle != Some(&Value::Bool(false))
    }
}

/// A finalizer enabled for the project: it runs once per pack after every
/// file is transformed and writes files of its own into the pack.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FinalizerConfig {
    pub name: String,
    /// Ids from `packs` to run in; every pack when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packs: Option<Vec<String>>,
    /// The output files it sees, as globs relative to the pack root; a
    /// leading `!` excludes and the last matching pattern wins. Replaces the
    /// globs its manifest declares.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
    /// Passed to the finalizer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, Value>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleSeverity {
    Off,
    Warning,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RuleConfig {
    Severity(RuleSeverity),
    WithOptions(RuleSeverity, BTreeMap<String, Value>),
}

fn is_default<T: Default + PartialEq>(value: &T) -> bool {
    *value == T::default()
}

/// Everything Salp-specific. Each section answers one question, and a setting
/// Salp doesn't know is an error, so a typo never passes silently.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SalpConfig {
    /// The installed extensions this project uses, with their exact versions.
    #[serde(default, skip_serializing_if = "is_default")]
    pub extensions: BTreeMap<String, String>,
    /// How files are processed.
    #[serde(default, skip_serializing_if = "is_default")]
    pub build: BuildConfig,
    /// What is built and where it goes; `dev` and `release` exist without
    /// configuration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profiles: Option<ProfileMap>,
    /// What Salp reports.
    #[serde(default, skip_serializing_if = "is_default")]
    pub check: CheckConfig,
    /// How Salp writes files.
    #[serde(default, skip_serializing_if = "is_default")]
    pub format: FormatConfig,
}

/// `salp.build`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct BuildConfig {
    /// As written; [`ProjectConfig::loaders`] adds the default ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loaders: Option<Vec<LoaderConfig>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finalizers: Option<Vec<FinalizerConfig>>,
    /// Template for pack output folder names, for profiles without their own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pack_folder: Option<String>,
    /// `false` builds a bridge. project without its Dash compiler plugins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dash: Option<bool>,
}

/// `salp.check`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CheckConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<BTreeMap<String, RuleConfig>>,
    /// Names the project uses and scripts or other add-ons define, by one of
    /// [`DECLARED_NAMES`]. They are [`crate::keep::glob_matches`] patterns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub defined_elsewhere: Option<BTreeMap<String, Vec<String>>>,
    /// Files, events, component groups and translation keys the project
    /// defines and something else uses, as [`crate::keep::KeepList`] reads them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_elsewhere: Option<Vec<String>>,
}

/// `salp.format`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FormatConfig {
    /// `"tab"` or the spaces per level of formatted JSON; tabs when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub indent: Option<IndentSetting>,
}

/// `salp.format.indent` as `config.json` spells it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum IndentSetting {
    Named(NamedIndent),
    Spaces(u8),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NamedIndent {
    Tab,
}

impl From<IndentSetting> for Indent {
    fn from(value: IndentSetting) -> Self {
        match value {
            IndentSetting::Named(NamedIndent::Tab) => Self::Tab,
            IndentSetting::Spaces(width) => Self::Spaces(width),
        }
    }
}

fn indent_setting(root: JsonNode<'_>) -> Result<Option<IndentSetting>, ProjectConfigError> {
    let Some(value) = root
        .pointer("/salp/format/indent")
        .filter(|value| !value.is_null())
    else {
        return Ok(None);
    };
    salp_json::from_node(value)
        .ok()
        .filter(|setting| {
            !matches!(setting, IndentSetting::Spaces(width) if !(1..=Indent::MAX_SPACES).contains(width))
        })
        .map(Some)
        .ok_or_else(|| {
            ProjectConfigError::new(format!(
                "Invalid project config: salp.format.indent must be \"tab\" or a number of spaces from 1 to {}.",
                Indent::MAX_SPACES
            ))
            .at(value)
        })
}

/// How a project's JSON is indented. Only syntax and `salp.format.indent` are
/// checked, so files can be formatted while the rest of the config is wrong.
pub fn parse_indent(source: &str) -> Result<Indent, ProjectConfigError> {
    let document = parse_config_document(source)?;
    let setting = document
        .root()
        .map_or(Ok(None), indent_setting)
        .map_err(|error| error.with_source(source, 0..source.len().min(1)))?;
    Ok(setting.map(Indent::from).unwrap_or_default())
}

/// The lists `salp.check.definedElsewhere` can hold. `declare` in the Bedrock data's
/// `referenceKinds.json` says which names each one is for.
pub const DECLARED_NAMES: &[&str] = &[
    "aimAssistCategories",
    "aimAssistPresets",
    "animations",
    "atmospheres",
    "biomes",
    "biomeTags",
    "blocks",
    "blockEvents",
    "blockTags",
    "bones",
    "cameraPresets",
    "colorGradings",
    "componentGroups",
    "craftingTags",
    "cubemaps",
    "cullingLayers",
    "cullingRules",
    "customComponents",
    "dialogueScenes",
    "entities",
    "entityEvents",
    "families",
    "features",
    "featureRules",
    "fogs",
    "functions",
    "geometries",
    "items",
    "itemTags",
    "jigsawStructures",
    "lightings",
    "locators",
    "lootTables",
    "materials",
    "musicDefinitions",
    "packs",
    "particles",
    "pointsOfInterest",
    "processorLists",
    "renderControllers",
    "scoreboardObjectives",
    "shortNames",
    "sounds",
    "soundFiles",
    "structures",
    "structureSets",
    "tags",
    "templatePools",
    "textures",
    "textureFiles",
    "tradeTables",
    "volumes",
    "voxelShapes",
    "waters",
];

pub use salp_protocol::ProjectAuthor;

/// `authors` without blank names, which other tools write for an empty field.
fn named_authors(mut authors: Vec<ProjectAuthor>) -> Option<Vec<ProjectAuthor>> {
    authors.retain(|author| !author.name().trim().is_empty());
    (!authors.is_empty()).then_some(authors)
}

pub(crate) fn deserialize_authors<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Vec<ProjectAuthor>>, D::Error> {
    let authors = Option::<Vec<ProjectAuthor>>::deserialize(deserializer)?;
    Ok(authors.and_then(named_authors))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProjectConfig {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_authors",
        skip_serializing_if = "Option::is_none"
    )]
    pub authors: Option<Vec<ProjectAuthor>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#type: Option<String>,
    /// Project namespace from the Bedrock project-config standard.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    /// Target Bedrock version used by dynamic schemas.
    #[serde(
        default,
        rename = "targetVersion",
        deserialize_with = "crate::versions::target_version",
        skip_serializing_if = "Option::is_none"
    )]
    pub target_version: Option<String>,
    /// Enabled Bedrock experimental gameplay toggles.
    #[serde(
        default,
        rename = "experimentalGameplay",
        skip_serializing_if = "Option::is_none"
    )]
    pub experimental_gameplay: Option<BTreeMap<String, bool>>,
    #[serde(
        default,
        rename = "bdsProject",
        skip_serializing_if = "Option::is_none"
    )]
    pub bds_project: Option<bool>,
    pub packs: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worlds: Option<Vec<String>>,
    /// Dash/bridge. compiler setup. Presence marks a Dash-managed project whose
    /// `builds/` output folder should stay out of pack discovery.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compiler: Option<Value>,
    #[serde(default)]
    pub salp: SalpConfig,
}

impl ProjectConfig {
    /// The project's loaders with the files each reads; the first that matches
    /// a file reads it. `extensions` has the files of loaders that extensions
    /// add. Salp's own loaders listed without an `include` come last, so any
    /// other entry can take some of their files. A loader without files of its
    /// own keeps an empty `include`.
    pub fn loaders(&self, extensions: &ExtensionLoaders) -> Vec<LoaderConfig> {
        let listed = self.salp.build.loaders.iter().flatten();
        let mut loaders = listed
            .map(|entry| {
                let mut entry = entry.clone();
                let own = extensions.get(&entry.name);
                let builtin = BuiltinLoader::from_name(&entry.name)
                    .map(BuiltinLoader::files)
                    .filter(|_| own.is_none());
                entry.yields = builtin.is_some() && entry.include.is_empty();
                let Some(files) = own.or(builtin.as_ref()) else {
                    return entry;
                };
                if entry.include.is_empty() {
                    entry.include.clone_from(&files.include);
                }
                if !files.exclude.is_empty() {
                    let exclude = entry.exclude.get_or_insert_default();
                    exclude.extend(files.exclude.iter().cloned());
                }
                entry
            })
            .collect::<Vec<_>>();
        loaders.sort_by_key(|loader| loader.yields);
        loaders
    }

    /// Whether this config carries a Dash/bridge. `compiler` property.
    pub fn has_dash_compiler(&self) -> bool {
        self.compiler.as_ref().is_some_and(|value| !value.is_null())
    }

    /// Whether builds run Dash: `compiler` lists plugins and `salp.build.dash` is
    /// not `false`.
    pub fn runs_dash(&self) -> bool {
        self.salp.build.dash != Some(false)
            && self
                .compiler
                .as_ref()
                .and_then(|compiler| compiler.get("plugins")?.as_array())
                .is_some_and(|plugins| !plugins.is_empty())
    }
}

#[derive(Debug, Error, Diagnostic)]
#[error("{message}")]
#[diagnostic(help("see https://salp.app/docs/configuration/config-json for every setting"))]
pub struct ProjectConfigError {
    pub message: String,
    #[source_code]
    pub src: Option<NamedSource<String>>,
    #[label("config context")]
    pub span: Option<SourceSpan>,
}

impl ProjectConfigError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            src: None,
            span: None,
        }
    }

    /// Point the error at the value it concerns.
    fn at(mut self, node: JsonNode<'_>) -> Self {
        self.span.get_or_insert(node.span().range().into());
        self
    }

    /// Attach the source, keeping a span the error already points at.
    fn with_source(mut self, source: &str, fallback: std::ops::Range<usize>) -> Self {
        self.src = Some(NamedSource::new("config.json", source.to_owned()));
        self.span.get_or_insert(fallback.into());
        self
    }
}

/// Soft project-config fields used by IDE surfaces (Create Feature, icons, …).
///
/// Parsed with the same JSONC lexer as [`parse_project_config`], but without
/// requiring a fully valid Salp config (so mid-edit buffers still work).
pub use salp_protocol::IdeProjectConfigSnapshot;

/// Parse IDE-facing `config.json` / JSONC fields via `salp_json`.
pub fn parse_ide_project_config(
    source: &str,
) -> Result<IdeProjectConfigSnapshot, ProjectConfigError> {
    let document = parse_config_document(source)?;
    let mut snapshot = ide_project_config_from_root(document.root());
    // Profiles need the whole config. Mid-edit there are none, so the IDE
    // keeps the last ones instead of losing custom profiles to the built-ins.
    snapshot.profiles = parse_project_config(source)
        .map(|config| profile_summaries(&config))
        .unwrap_or_default();
    Ok(snapshot)
}

/// Every profile of `config`, resolved for display; one that can't resolve is left out.
pub(crate) fn profile_summaries(config: &ProjectConfig) -> Vec<salp_protocol::ProfileSummary> {
    let configured = |name: &str| {
        config
            .salp
            .profiles
            .as_ref()
            .is_some_and(|profiles| profiles.contains_key(name))
    };
    config
        .profile_names()
        .into_iter()
        .filter_map(|name| {
            let profile = config.profile(&name).ok()?;
            Some(salp_protocol::ProfileSummary {
                configured: configured(&name),
                mode: match profile.mode {
                    BuildMode::Debug => salp_protocol::BuildMode::Debug,
                    BuildMode::Production => salp_protocol::BuildMode::Production,
                },
                preview: profile.is_preview(),
                targets: profile
                    .target
                    .iter()
                    .map(|entry| match entry {
                        crate::target::TargetEntry::Named(name) => name.as_str().to_owned(),
                        crate::target::TargetEntry::Path(path) => path.clone(),
                        crate::target::TargetEntry::PerPack(_) => "folders per pack".to_owned(),
                    })
                    .collect(),
                exports: profile
                    .exports
                    .iter()
                    .map(|export| salp_protocol::ProfileExportSummary {
                        format: export.format,
                        packs: export.packs.clone(),
                        channel: export.channel.clone(),
                        label: export.label.clone(),
                        world: export.world.clone(),
                        file_name: export.file_name.clone(),
                        archives: Some(example_archives(config, &profile, export)),
                    })
                    .collect(),
                server: salp_protocol::ProfileServerSummary {
                    edition: profile.server.edition,
                    version: profile.server.version.clone(),
                },
                extends: config.parent_profile(&name).map(str::to_owned),
                pack_folder: profile.pack_folder.clone(),
                pack_folders: example_folders(config, &profile),
                strict: profile.strict,
                channel: profile.channel.clone(),
                label: profile.label.clone(),
                config: config
                    .salp
                    .profiles
                    .as_ref()
                    .and_then(|profiles| profiles.get(&name))
                    .and_then(|entry| serde_json::to_value(entry).ok()),
                name,
            })
        })
        .collect()
}

/// The folder `packFolder` gives each pack, by its source folder; `None` with the
/// default names. Kinds come from the pack ids, as no manifest is read here.
fn example_folders(
    config: &ProjectConfig,
    profile: &crate::profile::Profile,
) -> Option<Vec<salp_protocol::PackFolderSummary>> {
    let naming = profile.pack_naming()?;
    // The game's folders hold packs side by side, so nested names are flattened.
    let nests = profile.target.is_empty()
        || profile.target.iter().any(|entry| {
            !matches!(
                entry,
                TargetEntry::Named(
                    TargetName::Minecraft | TargetName::MinecraftPreview | TargetName::Server
                )
            )
        });
    let folders = config.packs.iter().map(|(id, root)| {
        let kind = PackKind::from_pack_id(id);
        let (flat, named) = pack_folders(config, root, kind, Some(&naming));
        salp_protocol::PackFolderSummary {
            pack: source_folder(root).unwrap_or(&config.name).to_owned(),
            folder: named.filter(|_| nests).unwrap_or(flat),
        }
    });
    Some(folders.collect())
}

/// What `export`'s archives are called, at version 1.0.0.
fn example_archives(
    config: &ProjectConfig,
    profile: &crate::profile::Profile,
    export: &crate::profile::ExportProfile,
) -> Vec<String> {
    let format = export
        .format
        .unwrap_or(salp_protocol::ExportFormat::Mcaddon);
    let label = profile
        .pack_label(export.label.as_deref(), profile.mode)
        .ok()
        .flatten();
    let world = export.world.as_deref().and_then(source_folder);
    let template = export
        .file_name
        .as_deref()
        .filter(|template| !template.trim().is_empty());
    let name = |pack| {
        let parts = ArchiveName {
            project: &config.name,
            world: format.is_world().then(|| world.unwrap_or("world")),
            pack,
            profile: &profile.name,
            label: label.as_deref(),
            version: Some([1, 0, 0]),
        };
        archive_name(template, &parts, format.extension())
    };
    if format != salp_protocol::ExportFormat::Mcpack {
        return vec![name(None)];
    }
    config
        .packs
        .iter()
        .filter(|(id, _)| export.packs.as_ref().is_none_or(|packs| packs.contains(id)))
        .map(|(id, root)| {
            name(Some(ArchivePack {
                id,
                root,
                kind: PackKind::from_pack_id(id),
            }))
        })
        .collect()
}

fn parse_config_document(source: &str) -> Result<JsonDocument, ProjectConfigError> {
    JsonDocument::parse_strict(source, Some("config.json")).map_err(|error| {
        let span = error.range();
        ProjectConfigError::new(format!(
            "Invalid JSONC in project config. Fix the syntax and try again. ({error})"
        ))
        .with_source(source, span)
    })
}

fn ide_project_config_from_root(root: Option<JsonNode<'_>>) -> IdeProjectConfigSnapshot {
    let Some(obj) = root.and_then(JsonNode::as_object) else {
        return IdeProjectConfigSnapshot::default();
    };

    let packs = obj
        .get("packs")
        .and_then(JsonNode::as_object)
        .map(|packs| {
            packs
                .members()
                .filter_map(|member| {
                    member
                        .value
                        .as_str()
                        .map(|path| (member.key.as_str().to_owned(), normalize_pack_path(path)))
                })
                .collect()
        })
        .unwrap_or_default();

    let namespace = obj
        .get("namespace")
        .and_then(|v| v.as_str())
        .map(str::to_owned);

    let target_version = obj
        .get("targetVersion")
        .and_then(|v| {
            v.as_str().map(str::to_owned).or_else(|| {
                v.as_array().map(|parts| {
                    parts
                        .iter()
                        .filter_map(|part| {
                            part.as_i64().or_else(|| part.as_u64().map(|n| n as i64))
                        })
                        .map(|n| n.to_string())
                        .collect::<Vec<_>>()
                        .join(".")
                })
            })
        })
        .filter(|s| !s.trim().is_empty());

    let experimental_gameplay = obj
        .get("experimentalGameplay")
        .and_then(JsonNode::as_object)
        .map(|features| {
            features
                .members()
                .filter_map(|member| {
                    member
                        .value
                        .as_bool()
                        .map(|enabled| (member.key.as_str().to_owned(), enabled))
                })
                .collect::<BTreeMap<_, _>>()
        })
        .filter(|map| !map.is_empty());

    let description = obj
        .get("description")
        .and_then(|value| value.as_str())
        .map(str::to_owned);
    let authors = obj
        .get("authors")
        .and_then(|value| salp_json::from_node(value).ok())
        .and_then(named_authors);
    let bds_project = obj.get("bdsProject").and_then(|value| value.as_bool());
    let indent = root
        .and_then(|root| indent_setting(root).ok().flatten())
        .map(Indent::from);

    IdeProjectConfigSnapshot {
        packs,
        namespace,
        target_version,
        experimental_gameplay,
        description,
        authors,
        bds_project,
        indent_spaces: match indent {
            Some(Indent::Spaces(width)) => Some(width),
            _ => None,
        },
        profiles: Vec::new(),
    }
}

/// Parse and validate a `config.json` / JSONC document.
pub fn parse_project_config(source: &str) -> Result<ProjectConfig, ProjectConfigError> {
    let document = parse_config_document(source)?;
    let root = document
        .root()
        .ok_or_else(|| ProjectConfigError::new("Invalid project config: expected a JSON object."));
    root.and_then(validate_project_config)
        .map_err(|error| error.with_source(source, 0..source.len().min(1)))
}

/// Validate a parsed `config.json`. Every error points at the value it
/// concerns.
pub fn validate_project_config(root: JsonNode<'_>) -> Result<ProjectConfig, ProjectConfigError> {
    let invalid = |node: JsonNode<'_>, message: String| ProjectConfigError::new(message).at(node);
    let obj = root.as_object().ok_or_else(|| {
        invalid(
            root,
            "Invalid project config: expected a JSON object.".into(),
        )
    })?;

    let _name = obj
        .get("name")
        .and_then(JsonNode::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            invalid(
                obj.get("name").unwrap_or(root),
                "Invalid project config: \"name\" must be a non-empty string.".into(),
            )
        })?;

    if let Some(t) = obj.get("type") {
        if !t.is_null() && t.as_str() != Some("minecraftBedrock") {
            return Err(invalid(
                t,
                "Invalid project config: \"type\" must be \"minecraftBedrock\" when set.".into(),
            ));
        }
    }

    if let Some(d) = obj.get("description") {
        if !d.is_null() && !d.is_string() {
            return Err(invalid(
                d,
                "Invalid project config: \"description\" must be a string when set.".into(),
            ));
        }
    }

    if let Some(authors) = obj.get("authors") {
        let valid = authors.as_array().is_some_and(|authors| {
            authors.iter().all(|author| {
                author.is_string()
                    || author.as_object().is_some_and(|author| {
                        author.get("name").is_some_and(JsonNode::is_string)
                            && author
                                .get("logo")
                                .is_none_or(|logo| logo.is_null() || logo.is_string())
                    })
            })
        });
        if !valid {
            return Err(invalid(
                authors,
                "Invalid project config: \"authors\" must be an array of names or objects with a \"name\".".into(),
            ));
        }
    }

    if let Some(bds_project) = obj.get("bdsProject") {
        if !bds_project.is_boolean() {
            return Err(invalid(
                bds_project,
                "Invalid project config: \"bdsProject\" must be a boolean when set.".into(),
            ));
        }
    }

    for field in ["namespace", "targetVersion"] {
        if let Some(value) = obj.get(field) {
            if !value.is_null() && !value.is_string() {
                return Err(invalid(
                    value,
                    format!("Invalid project config: \"{field}\" must be a string when set."),
                ));
            }
        }
    }
    if let Some(value) = obj.get("experimentalGameplay") {
        if !value.is_null()
            && !value
                .as_object()
                .is_some_and(|flags| flags.values().all(JsonNode::is_boolean))
        {
            return Err(invalid(
                value,
                "Invalid project config: \"experimentalGameplay\" must map names to booleans."
                    .into(),
            ));
        }
    }

    const PACKS: &str =
        "Invalid project config: \"packs\" must be an object mapping pack ids to paths.";
    let packs_val = obj
        .get("packs")
        .ok_or_else(|| invalid(root, PACKS.into()))?;
    let packs_obj = packs_val
        .as_object()
        .ok_or_else(|| invalid(packs_val, PACKS.into()))?;
    for member in packs_obj.members() {
        if !member.value.is_string() {
            return Err(invalid(
                member.value,
                format!(
                    "Invalid project config: packs.{} must be a string path.",
                    member.key.as_str()
                ),
            ));
        }
    }

    if let Some(worlds) = obj.get("worlds") {
        if !worlds.is_null() {
            const WORLDS: &str =
                "Invalid project config: \"worlds\" must be a non-empty array of strings when set.";
            let arr = worlds
                .as_array()
                .ok_or_else(|| invalid(worlds, WORLDS.into()))?;
            if arr.is_empty() || !arr.iter().all(JsonNode::is_string) {
                return Err(invalid(worlds, WORLDS.into()));
            }
        }
    }

    if let Some(salp_val) = obj.get("salp") {
        if !salp_val.is_object() {
            return Err(invalid(
                salp_val,
                "Invalid project config: \"salp\" must be an object.".into(),
            ));
        }
    }

    indent_setting(root)?;

    // Serde for the full shape after structural checks.
    let mut config: ProjectConfig = salp_json::from_node(root).map_err(|error| {
        let mut invalid = ProjectConfigError::new(format!("Invalid project config: {error}"));
        invalid.span = error.span.map(|span| span.range().into());
        invalid
    })?;
    let at = |pointer: String, message: String| match root.pointer(&pointer) {
        Some(node) => invalid(node, message),
        None => ProjectConfigError::new(message),
    };

    let build = &config.salp.build;
    let check = &config.salp.check;
    // What the shape alone does not say.
    for (id, version) in &config.salp.extensions {
        if !crate::extension::installed::valid_listing(id, version) {
            return Err(at(
                format!("/salp/extensions/{}", id.replace('~', "~0").replace('/', "~1")),
                format!("Invalid project config: salp.extensions needs extension ids with exact versions such as \"1.0.0\", not `{id}` with `{version}`."),
            ));
        }
    }
    if let Some(loaders) = &build.loaders {
        for (i, loader) in loaders.iter().enumerate() {
            if loader.name.is_empty() {
                return Err(at(
                    format!("/salp/build/loaders/{i}/name"),
                    format!("Invalid project config: salp.build.loaders[{i}].name must be a non-empty string."),
                ));
            }
            if !loader.include.is_empty() {
                continue;
            }
            let entry = format!("/salp/build/loaders/{i}");
            let include = format!("{entry}/include");
            if root.pointer(&include).is_some() {
                return Err(at(
                    include,
                    format!("Invalid project config: salp.build.loaders[{i}].include must be a non-empty string array."),
                ));
            }
            if loader.name == BuiltinLoader::Passthrough.name() {
                return Err(at(
                    entry,
                    format!("Invalid project config: salp.build.loaders[{i}] needs an `include` list: `passthrough` has no files of its own."),
                ));
            }
            let twice =
                |other: &LoaderConfig| other.name == loader.name && other.include.is_empty();
            if loaders[..i].iter().any(twice) {
                return Err(at(
                    entry,
                    format!("Invalid project config: salp.build.loaders lists `{}` twice without an `include` list.", loader.name),
                ));
            }
        }
    }
    for (i, loader) in build.loaders.iter().flatten().enumerate() {
        let Some(options) = loader.options.as_ref().filter(|_| loader.name == "script") else {
            continue;
        };
        if options
            .get("bundle")
            .is_some_and(|value| !value.is_boolean())
        {
            return Err(at(
                format!("/salp/build/loaders/{i}/options/bundle"),
                format!("Invalid project config: salp.build.loaders[{i}].options.bundle must be true or false."),
            ));
        }
        let unused = BUNDLE_OPTIONS
            .iter()
            .find(|name| options.contains_key(**name));
        if let Some(name) = unused.filter(|_| !loader.bundles()) {
            return Err(at(
                format!("/salp/build/loaders/{i}/options/{name}"),
                format!("Invalid project config: salp.build.loaders[{i}].options.{name} only applies to bundles; remove it or `\"bundle\": false`."),
            ));
        }
    }
    for (i, finalizer) in build.finalizers.iter().flatten().enumerate() {
        if finalizer.name.is_empty() {
            return Err(at(
                format!("/salp/build/finalizers/{i}/name"),
                format!(
                    "Invalid project config: salp.build.finalizers[{i}].name must be a non-empty string."
                ),
            ));
        }
        for (j, pack) in finalizer.packs.iter().flatten().enumerate() {
            if !config.packs.contains_key(pack) {
                return Err(at(
                    format!("/salp/build/finalizers/{i}/packs/{j}"),
                    format!(
                        "Invalid project config: salp.build.finalizers[{i}].packs names `{pack}`, which is not in \"packs\"."
                    ),
                ));
            }
        }
    }
    for (list, names) in check.defined_elsewhere.iter().flatten() {
        let pointer = format!(
            "/salp/check/definedElsewhere/{}",
            salp_json::escape_pointer_segment(list)
        );
        if !DECLARED_NAMES.contains(&list.as_str()) {
            return Err(at(
                pointer,
                format!(
                    "Invalid project config: salp.check.definedElsewhere has no list `{list}`. Expected one of {}.",
                    DECLARED_NAMES.join(", ")
                ),
            ));
        }
        if let Some(index) = names.iter().position(String::is_empty) {
            return Err(at(
                format!("{pointer}/{index}"),
                format!("Invalid project config: salp.check.definedElsewhere.{list} names must be non-empty."),
            ));
        }
    }
    for (index, pattern) in check.used_elsewhere.iter().flatten().enumerate() {
        if !KeepList::accepts(pattern) {
            return Err(at(
                format!("/salp/check/usedElsewhere/{index}"),
                format!("Invalid project config: salp.check.usedElsewhere[{index}] must start with a file path."),
            ));
        }
    }
    if let Some(Err(error)) = build
        .pack_folder
        .as_deref()
        .map(|template| check_template(template, TemplateUse::PackFolder))
    {
        return Err(at(
            "/salp/build/packFolder".into(),
            format!("Invalid project config: salp.build.packFolder: {error}."),
        ));
    }
    for (name, profile) in config.salp.profiles.iter().flatten() {
        let pointer = |rest: &str| {
            format!(
                "/salp/profiles/{}{rest}",
                salp_json::escape_pointer_segment(name)
            )
        };
        if name.is_empty() {
            return Err(at(
                "/salp/profiles".into(),
                "Invalid project config: profile names must be non-empty.".into(),
            ));
        }
        let file_names = profile
            .export
            .iter()
            .flat_map(|exports| exports.as_slice())
            .filter_map(|export| export.file_name.as_deref())
            .map(|template| ("export", "fileName", template, TemplateUse::Archive));
        let names = profile.pack_folder.as_deref().map(|template| {
            (
                "packFolder",
                "packFolder",
                template,
                TemplateUse::PackFolder,
            )
        });
        for (field, label, template, usage) in names.into_iter().chain(file_names) {
            if let Err(error) = check_template(template, usage) {
                return Err(at(
                    pointer(&format!("/{field}")),
                    format!("Invalid project config: salp.profiles.{name} {label}: {error}."),
                ));
            }
        }
        for entry in profile.target.iter().flat_map(|list| &list.0) {
            let empty = match entry {
                TargetEntry::Named(_) => false,
                TargetEntry::Path(path) => path.is_empty(),
                TargetEntry::PerPack(map) => map.is_empty() || map.values().any(String::is_empty),
            };
            if empty {
                return Err(at(
                    pointer("/target"),
                    format!(
                        "Invalid project config: salp.profiles.{name}.target entries must be non-empty folders."
                    ),
                ));
            }
        }
    }

    for path in config.packs.values_mut() {
        *path = normalize_pack_path(path);
    }
    config.compiler.take_if(|value| value.is_null());
    for loader in config.salp.build.loaders.iter_mut().flatten() {
        for glob in loader
            .include
            .iter_mut()
            .chain(loader.exclude.iter_mut().flatten())
        {
            *glob = normalize_pack_path(glob);
        }
    }
    for name in config
        .salp
        .profiles
        .iter()
        .flat_map(|profiles| profiles.keys())
    {
        if let Err(error) = config.profile(name) {
            return Err(at(
                format!("/salp/profiles/{}", salp_json::escape_pointer_segment(name)),
                format!("Invalid project config: {error}"),
            ));
        }
    }
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn targetless_profile_previews_the_nested_pack_folder() {
        let config = parse_project_config(r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"beta":{"packFolder":"[profile]/[pack]"}}}}"#).unwrap();
        let profile = config.profile("beta").unwrap();
        assert!(profile.target.is_empty());
        let folders = profile_summaries(&config)
            .into_iter()
            .find(|p| p.name == "beta")
            .unwrap()
            .pack_folders
            .unwrap();
        assert_eq!(folders[0].folder, "beta/BP");
        let out = crate::output::resolve_out_path(
            &config,
            &profile,
            camino::Utf8Path::new("BP/manifest.json"),
            None,
        )
        .unwrap();
        assert_eq!(out.as_str(), "target/packs/beta/BP/manifest.json");
    }

    #[test]
    fn indent_is_tabs_or_a_number_of_spaces() {
        let source = |salp: &str| format!(r#"{{"name":"a","packs":{{}},"salp":{salp}}}"#);
        for (salp, indent) in [
            ("{}", Indent::Tab),
            (r#"{"format":{"indent":null}}"#, Indent::Tab),
            (r#"{"format":{"indent":"tab"}}"#, Indent::Tab),
            (r#"{"format":{"indent":2}}"#, Indent::Spaces(2)),
        ] {
            let source = source(salp);
            assert_eq!(parse_indent(&source).unwrap(), indent);
            let config = parse_project_config(&source).unwrap();
            assert_eq!(
                config
                    .salp
                    .format
                    .indent
                    .map(Indent::from)
                    .unwrap_or_default(),
                indent
            );
        }
        let snapshot = |salp| parse_ide_project_config(&source(salp)).unwrap();
        assert_eq!(
            snapshot(r#"{"format":{"indent":2}}"#).indent_spaces,
            Some(2)
        );
        assert_eq!(
            snapshot(r#"{"format":{"indent":"tab"}}"#).indent_spaces,
            None
        );
        for value in ["0", "17", "2.5", "true", "\"tabs\""] {
            let source = source(&format!(r#"{{"format":{{"indent":{value}}}}}"#));
            let error = parse_project_config(&source).unwrap_err();
            assert!(
                error.message.contains("salp.format.indent must be"),
                "{error}"
            );
            let span = error.span.unwrap();
            assert_eq!(&source[span.offset()..span.offset() + span.len()], value);
            assert!(parse_indent(&source).is_err());
            assert_eq!(
                parse_ide_project_config(&source).unwrap().indent_spaces,
                None
            );
        }
    }

    #[test]
    fn profile_summaries_show_what_templates_make() {
        let source = |target: &str| {
            format!(
                r#"{{"name":"My Addon","packs":{{"behaviorPack":"packs/BP","resourcePack":"packs/RP"}},"salp":{{"profiles":{{"beta":{{
                "target":"{target}","packFolder":"[profile]/[pack]","label":"b","export":[
                    {{"format":"mcpack","packs":["resourcePack"],"fileName":"[project] [pack] v[version]"}},
                    {{"format":"mcaddon"}},
                    {{"format":"mcworld","world":"worlds/Lobby","fileName":"[world]-[label]"}}]}}}}}}}}"#
            )
        };
        let beta = |target: &str| {
            parse_ide_project_config(&source(target))
                .unwrap()
                .profiles
                .into_iter()
                .find(|profile| profile.name == "beta")
                .unwrap()
        };
        let folders = |target: &str| {
            beta(target)
                .pack_folders
                .unwrap()
                .into_iter()
                .map(|pack| (pack.pack, pack.folder))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            folders("dist"),
            [
                ("BP".into(), "beta/BP".into()),
                ("RP".into(), "beta/RP".into())
            ]
        );
        assert_eq!(folders("minecraft")[0].1, "beta_BP");
        let archives = beta("dist")
            .exports
            .into_iter()
            .map(|export| export.archives.unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            archives,
            [
                ["My Addon RP v1_0_0.mcpack"],
                ["my-addon-b-v1_0_0.mcaddon"],
                ["Lobby-b.mcworld"]
            ]
        );
    }

    #[test]
    fn dash_runs_when_plugins_are_listed_and_it_is_not_turned_off() {
        let runs = |compiler: &str, salp: &str| {
            let config = format!(
                r#"{{"name":"demo","packs":{{"behaviorPack":"./BP"}},"compiler":{compiler},"salp":{salp}}}"#
            );
            parse_project_config(&config).unwrap().runs_dash()
        };
        assert!(runs(r#"{"plugins":["moLang"]}"#, "{}"));
        assert!(!runs(
            r#"{"plugins":["moLang"]}"#,
            r#"{"build":{"dash":false}}"#
        ));
        assert!(!runs(r#"{"plugins":[]}"#, "{}"));
        assert!(!runs("{}", r#"{"build":{"dash":true}}"#));
        assert!(!runs("null", "{}"));
    }

    #[test]
    fn profile_summaries_carry_the_entry_as_written_beside_resolved_values() {
        let snapshot = parse_ide_project_config(
            r#"{
                "name": "demo",
                "packs": { "behaviorPack": "./BP" },
                "salp": {
                    "build": { "packFolder": "demo_[pack]" },
                    "profiles": { "beta": { "extends": "release", "strict": true } }
                }
            }"#,
        )
        .unwrap();
        let beta = snapshot
            .profiles
            .iter()
            .find(|profile| profile.name == "beta")
            .unwrap();
        assert_eq!(
            beta.config,
            Some(serde_json::json!({ "extends": "release", "strict": true }))
        );
        assert!(beta.strict);
        assert_eq!(beta.pack_folder.as_deref(), Some("demo_[pack]"));
        let dev = snapshot
            .profiles
            .iter()
            .find(|profile| profile.name == "dev")
            .unwrap();
        assert_eq!(dev.config, None);
        assert!(!dev.strict);
    }

    #[test]
    fn profile_summaries_name_the_profile_they_extend() {
        let snapshot = parse_ide_project_config(
            r#"{
                "name": "demo",
                "packs": { "behaviorPack": "./BP" },
                "salp": { "profiles": { "beta": { "extends": "dev" }, "own": {} } }
            }"#,
        )
        .unwrap();
        let extends = |name: &str| {
            snapshot
                .profiles
                .iter()
                .find(|profile| profile.name == name)
                .unwrap()
                .extends
                .clone()
        };
        assert_eq!(extends("beta").as_deref(), Some("dev"));
        assert_eq!(extends("own"), None);
        assert_eq!(extends("dev"), None);
        // `ci` follows `release` until it says otherwise.
        assert_eq!(extends("ci").as_deref(), Some("release"));
    }

    #[test]
    fn parses_minimal_config() {
        let src = r#"{
            "name": "demo",
            "packs": { "behaviorPack": "./BP", "resourcePack": "./RP" },
            "salp": {
                "build": { "loaders": [{ "name": "json", "include": ["**/*.json"] }] }
            }
        }"#;
        let cfg = parse_project_config(src).unwrap();
        assert_eq!(cfg.name, "demo");
        assert_eq!(cfg.salp.build.loaders.as_ref().unwrap()[0].name, "json");
        assert!(!cfg.has_dash_compiler());
    }

    #[test]
    fn preserves_dash_compiler_marker() {
        let src = r#"{
            "name": "bridge",
            "packs": { "behaviorPack": "./BP" },
            "compiler": { "plugins": [] }
        }"#;
        let cfg = parse_project_config(src).unwrap();
        assert!(cfg.has_dash_compiler());
        assert_eq!(
            cfg.compiler.as_ref().unwrap()["plugins"],
            Value::Array(vec![])
        );
    }

    #[test]
    fn parses_config_without_salp() {
        let cfg = parse_project_config(
            r#"{
                "name": "demo",
                "packs": { "behaviorPack": "./BP", "resourcePack": "./RP" }
            }"#,
        )
        .unwrap();

        assert_eq!(cfg.salp, SalpConfig::default());
        assert_eq!(
            serde_json::to_value(&cfg).unwrap()["salp"],
            serde_json::json!({})
        );
    }

    fn salp(salp: &str) -> Result<ProjectConfig, ProjectConfigError> {
        parse_project_config(&format!(
            r#"{{"name":"demo","packs":{{"behaviorPack":"BP"}},"salp":{salp}}}"#
        ))
    }

    #[test]
    fn unknown_settings_are_errors_at_their_key() {
        for (typo, source) in [
            ("ruless", r#"{"ruless":{}}"#),
            ("loaders", r#"{"loaders":[]}"#),
            ("loader", r#"{"build":{"loader":[]}}"#),
            ("rulez", r#"{"check":{"rulez":{}}}"#),
            ("tabs", r#"{"format":{"tabs":true}}"#),
            (
                "files",
                r#"{"build":{"loaders":[{"name":"json","files":[]}]}}"#,
            ),
            ("lable", r#"{"profiles":{"dev":{"lable":"x"}}}"#),
        ] {
            let error = salp(source).unwrap_err();
            assert!(error.message.contains(&format!("`{typo}`")), "{error}");
            let text = error.src.as_ref().unwrap().inner();
            let span = error.span.unwrap();
            let shown = &text[span.offset()..span.offset() + span.len()];
            assert_eq!(shown.trim_matches('"'), typo, "{source}");
        }
        // Other tools keep their own settings beside Salp's.
        assert!(parse_project_config(r#"{"name":"a","packs":{},"regolith":{}}"#).is_ok());
    }

    /// Each loader and its files, with those of the extension loader `gem`.
    fn loader_files(loaders: &str) -> Vec<String> {
        let manifest = r#"{"id":"gems","name":"Gems","version":"1.0.0","contributes":{"loaders":[
            {"name":"gem","path":"gem.js","include":["./BP/**/*.gem.json"],"exclude":["**/raw/**"]},
            {"name":"rock","path":"rock.js"}]}}"#;
        let manifest = crate::extension::ExtensionManifest::parse(manifest, "gems").unwrap();
        let mut extensions = ExtensionLoaders::default();
        extensions.add(&manifest);
        let config = salp(&format!(r#"{{"build":{{"loaders":{loaders}}}}}"#)).unwrap();
        let summary = |loader: LoaderConfig| {
            let exclude = loader.exclude.unwrap_or_default();
            let exclude = exclude.iter().map(|glob| format!(" !{glob}"));
            format!(
                "{} {}{}",
                loader.name,
                loader.include.join(" "),
                exclude.collect::<String>()
            )
        };
        let loaders = config.loaders(&extensions);
        loaders.into_iter().map(summary).collect()
    }

    #[test]
    fn only_listed_loaders_run() {
        let none = parse_project_config(r#"{"name":"a","packs":{}}"#).unwrap();
        assert_eq!(none.loaders(&ExtensionLoaders::default()), []);
        assert!(loader_files("[]").is_empty());
        assert_eq!(
            loader_files(r#"["json",{"name":"lang"}]"#),
            ["json **/*.json **/*.jsonc", "lang **/*.lang"]
        );
    }

    #[test]
    fn loaders_know_their_files() {
        let json = "json **/*.json **/*.jsonc";
        // Generators are never scripts, whatever a project includes.
        let generators = "!**/*.gen.js !**/*.gen.mjs !**/*.gen.ts !**/*.gen.mts";
        assert_eq!(
            loader_files(r#"["script",{"name":"script","include":["BP/a/*.ts"]}]"#),
            [
                format!("script BP/a/*.ts {generators}"),
                format!("script **/*.ts **/*.js **/*.mts **/*.mjs {generators}")
            ]
        );
        // An extension's manifest says what its loaders read. Salp's own
        // loaders read what other entries leave, in any order.
        assert_eq!(
            loader_files(r#"["json","gem"]"#),
            ["gem BP/**/*.gem.json !**/raw/**", json]
        );
        assert_eq!(
            loader_files(r#"[{"name":"gem","include":["a"],"exclude":["./b"]},"json"]"#),
            ["gem a !b !**/raw/**", json]
        );
        // The build reports one that has no files.
        assert_eq!(loader_files(r#"["rock"]"#), ["rock "]);
    }

    #[test]
    fn a_replaced_loader_says_its_own_files() {
        let mut extensions = ExtensionLoaders::default();
        for (id, files) in [("a", r#","include":["**/*.a"],"exclude":["b"]"#), ("b", "")] {
            let manifest = format!(
                r#"{{"id":"{id}x","name":"X","version":"1.0.0","contributes":{{"loaders":[
                {{"name":"gem","path":"x.js"{files}}},{{"name":"json","path":"x.js"{files}}}]}}}}"#
            );
            let id = format!("{id}x");
            extensions.add(&crate::extension::ExtensionManifest::parse(&manifest, &id).unwrap());
        }
        let config = salp(r#"{"build":{"loaders":["gem","json"]}}"#).unwrap();
        for loader in config.loaders(&extensions) {
            assert!(loader.include.is_empty() && loader.exclude.is_none());
        }
    }

    #[test]
    fn loader_entries_are_checked() {
        for (loaders, message) in [
            (r#"["passthrough"]"#, "needs an `include` list"),
            (
                r#"[{"name":"json","include":[]}]"#,
                "non-empty string array",
            ),
            (r#"["json",{"name":"json"}]"#, "`json` twice"),
            (r#"[""]"#, "non-empty string"),
            ("[1]", "a loader's name"),
        ] {
            let error = salp(&format!(r#"{{"build":{{"loaders":{loaders}}}}}"#)).unwrap_err();
            assert!(error.message.contains(message), "{error}");
        }
    }

    #[test]
    fn rejects_non_object_salp() {
        for salp in ["null", "[]", "\"invalid\""] {
            let src = format!(r#"{{ "name": "demo", "packs": {{}}, "salp": {salp} }}"#);
            let error = parse_project_config(&src).unwrap_err();
            assert_eq!(
                error.message,
                "Invalid project config: \"salp\" must be an object."
            );
        }
    }

    #[test]
    fn rejects_missing_name() {
        let src = r#"{ "packs": {}, "salp": {} }"#;
        assert!(parse_project_config(src).is_err());
    }

    #[test]
    fn rejects_invalid_authors_and_bds_project() {
        for field in [
            r#""authors": "Salp""#,
            r#""authors": null"#,
            r#""authors": [1]"#,
            r#""authors": [null]"#,
            r#""authors": [{}]"#,
            r#""authors": [{"name": 1}]"#,
            r#""authors": [{"name": "", "logo": 1}]"#,
            r#""bdsProject": "yes""#,
        ] {
            let src = format!(r#"{{ "name": "demo", {field}, "packs": {{}}, "salp": {{}} }}"#);
            assert!(parse_project_config(&src).is_err(), "{field}");
        }
    }

    /// bridge. writes `[""]` when its author field is left empty.
    #[test]
    fn blank_authors_are_no_authors() {
        let ada = || Some(vec![ProjectAuthor::Name("Ada".into())]);
        for (fields, authors) in [
            (r#""author": [null], "authors": [""]"#, None),
            (r#""authors": [" ", {"name": ""}]"#, None),
            (r#""authors": [{"name": "\t", "logo": "a.png"}]"#, None),
            (r#""authors": ["", "Ada", {"name": " "}]"#, ada()),
        ] {
            let src = format!(r#"{{ "name": "demo", {fields}, "packs": {{}} }}"#);
            assert_eq!(
                parse_project_config(&src).unwrap().authors,
                authors,
                "{fields}"
            );
            let snapshot = parse_ide_project_config(&src).unwrap();
            assert_eq!(snapshot.authors, authors, "{fields}");
            let standard: crate::StandardProjectConfig = salp_json::from_str(&src).unwrap();
            assert_eq!(standard.authors, authors, "{fields}");
        }
    }

    #[test]
    fn config_errors_retain_source_context_and_span() {
        let src = r#"{ "name": "demo", "packs": [], "salp": {} }"#;
        let error = parse_project_config(src).unwrap_err();
        assert!(error.src.is_some());
        let span = error.span.expect("semantic errors should retain a span");
        assert!(span.offset() > 0);
        assert!(span.len() < src.len());
    }

    #[test]
    fn preserves_project_config_standard_dynamic_schema_fields() {
        let cfg = parse_project_config(
            r#"{
                "name": "demo",
                "description": "A demo",
                "authors": ["Salp"],
                "bdsProject": true,
                "namespace": "demo",
                "targetVersion": "1.21.0",
                "experimentalGameplay": { "upcomingCreatorFeatures": true },
                "packs": { "behaviorPack": "BP" },
                "salp": { "check": { "definedElsewhere": { "tags": ["undead", "other:*"] } } }
            }"#,
        )
        .unwrap();
        assert_eq!(cfg.namespace.as_deref(), Some("demo"));
        assert_eq!(cfg.description.as_deref(), Some("A demo"));
        assert_eq!(cfg.authors, Some(vec![ProjectAuthor::Name("Salp".into())]));
        assert_eq!(cfg.bds_project, Some(true));
        assert_eq!(cfg.target_version.as_deref(), Some("1.21.0"));
        assert!(cfg.experimental_gameplay.as_ref().unwrap()["upcomingCreatorFeatures"]);
        assert_eq!(
            cfg.salp.check.defined_elsewhere.unwrap()["tags"],
            ["undead", "other:*"]
        );
        let declare = |declare: &str| {
            let source = format!(
                r#"{{"name":"demo","packs":{{}},"salp":{{"check":{{"definedElsewhere":{declare}}}}}}}"#
            );
            parse_project_config(&source).unwrap_err().message
        };
        let error = declare(r#"{"tag":["a"]}"#);
        assert!(error.contains("no list `tag`"), "{error}");
        let error = declare(r#"{"tags":[""]}"#);
        assert!(
            error.contains("salp.check.definedElsewhere.tags names"),
            "{error}"
        );

        let source = r##"{"name":"demo","packs":{},"salp":{"check":{"usedElsewhere":["BP/**","#demo:grow"]}}}"##;
        let error = parse_project_config(source).unwrap_err().message;
        assert!(error.contains("salp.check.usedElsewhere[1]"), "{error}");
    }

    #[test]
    fn a_blank_target_version_is_a_missing_one() {
        for blank in ["", " "] {
            let source = format!(r#"{{ "name": "a", "targetVersion": "{blank}", "packs": {{}} }}"#);
            let config = parse_project_config(&source).unwrap();
            assert_eq!(config.target_version, None);
            let snapshot = parse_ide_project_config(&source).unwrap();
            assert_eq!(snapshot.target_version, None);
        }
    }

    #[test]
    fn ide_snapshot_accepts_jsonc_comments() {
        let snap = parse_ide_project_config(
            r#"{
                // Bedrock project
                "name": "demo",
                "targetVersion": "1.14.0", /* old */
                "packs": { "behaviorPack": "./BP", "resourcePack": "./RP" },
                "experimentalGameplay": { "holidayCreatorFeatures": true },
                "salp": {}
            }"#,
        )
        .unwrap();
        assert_eq!(snap.target_version.as_deref(), Some("1.14.0"));
        assert_eq!(
            snap.packs.get("behaviorPack").map(String::as_str),
            Some("BP")
        );
        assert_eq!(
            snap.packs.get("resourcePack").map(String::as_str),
            Some("RP")
        );
        assert!(snap.experimental_gameplay.as_ref().unwrap()["holidayCreatorFeatures"]);
    }

    #[test]
    fn ide_snapshot_does_not_require_full_validation() {
        // Missing name / salp — full parse_project_config would fail.
        let snap = parse_ide_project_config(
            r#"{ "targetVersion": "1.21.0", "packs": { "behaviorPack": "BP" } }"#,
        )
        .unwrap();
        assert_eq!(snap.target_version.as_deref(), Some("1.21.0"));
        assert_eq!(
            snap.packs.get("behaviorPack").map(String::as_str),
            Some("BP")
        );
        // Profiles need a valid config; the IDE keeps its last ones meanwhile.
        assert!(snap.profiles.is_empty());
    }

    #[test]
    fn unbundled_script_loaders_reject_bundle_options() {
        let parse = |options: &str| {
            parse_project_config(&format!(
                r#"{{"name":"t","packs":{{"behaviorPack":"BP"}},"salp":{{"build":{{"loaders":[{{"name":"script","options":{options}}}]}}}}}}"#
            ))
        };
        assert!(parse(r#"{"entry":true}"#).is_ok());
        assert!(parse(r#"{"bundle":false,"minify":true}"#).is_ok());
        for options in [r#"{"bundle":false,"external":[]}"#, r#"{"bundle":"no"}"#] {
            assert!(parse(options).is_err(), "{options}");
        }
    }

    #[test]
    fn ide_snapshot_lists_resolved_profiles_for_the_picker() {
        let snap = parse_ide_project_config(
            r#"{
                "name": "demo",
                "packs": { "behaviorPack": "./BP" },
                "salp": {
                    "profiles": {
                        "preview": { "extends": "dev", "target": "minecraftPreview" },
                        "dist": { "mode": "production", "target": ["dist", "server"] }
                    }
                }
            }"#,
        )
        .unwrap();
        let summary = |name: &str| {
            snap.profiles
                .iter()
                .find(|profile| profile.name == name)
                .cloned()
                .unwrap()
        };
        assert_eq!(
            snap.profiles
                .iter()
                .map(|profile| profile.name.as_str())
                .collect::<Vec<_>>(),
            ["ci", "dev", "device", "dist", "preview", "release", "server"]
        );
        let preview = summary("preview");
        assert_eq!(preview.mode, salp_protocol::BuildMode::Debug);
        assert_eq!(preview.targets, ["minecraftPreview"]);
        assert!(preview.preview && preview.configured);
        let dist = summary("dist");
        assert_eq!(dist.mode, salp_protocol::BuildMode::Production);
        assert_eq!(dist.targets, ["dist", "server"]);
        assert!(!dist.preview);
        let dev = summary("dev");
        assert_eq!(dev.targets, ["minecraft"]);
        assert!(!dev.configured);
    }
}

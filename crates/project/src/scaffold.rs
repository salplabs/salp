//! Scaffold a new Salp Minecraft Bedrock project onto any [`ProjectFs`].

use std::collections::{BTreeMap, BTreeSet};

use base64::Engine;
use camino::Utf8Path;
use salp_fs::{project_child, FsError, ProjectFs, ProjectFsExt};
use salp_json::{JsonDocument, JsonNode};
use salp_project_config::latest_stable;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

use crate::ci_workflows::{install_ci_workflows, CiWorkflowOptions};

pub(crate) const DEFAULT_GITIGNORE: &str = "# Salp\n/target/\n";

const MIN_ENGINE_VERSION: [u32; 3] = [1, 21, 90];
const DEFAULT_PACK_ICON_BASE64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

use salp_protocol::ScaffoldRequest;
pub use salp_protocol::{
    ScaffoldCatalog, ScaffoldExperimentalInfo, ScaffoldFileSelection, ScaffoldPackInfo,
    ScaffoldPackType, ScaffoldPresetInfo, ScaffoldProjectType,
};

/// Namespaces Minecraft owns; a project using one would collide with vanilla content.
pub(crate) const RESERVED_NAMESPACES: [&str; 2] = ["minecraft", "minecon"];

/// What a new project can be, in the order hosts offer them; the first is the default.
pub fn project_types() -> Vec<ScaffoldProjectType> {
    use ScaffoldPackType::{BehaviorPack, ResourcePack, SkinPack, WorldTemplate};
    let kind =
        |id: &str, label: &str, description: &str, icon: &str, packs: &[ScaffoldPackType]| {
            ScaffoldProjectType {
                id: id.into(),
                label: label.into(),
                description: description.into(),
                icon: icon.into(),
                pack_types: packs.to_vec(),
            }
        };
    vec![
        kind(
            "addon",
            "Add-on",
            "Behavior and resource packs that work together.",
            "i-lucide-puzzle",
            &[BehaviorPack, ResourcePack],
        ),
        kind(
            "resources",
            "Resource pack",
            "Textures, models, sounds and UI.",
            "i-lucide-image",
            &[ResourcePack],
        ),
        kind(
            "behavior",
            "Behavior pack",
            "Gameplay, scripts and functions.",
            "i-lucide-wrench",
            &[BehaviorPack],
        ),
        kind(
            "skins",
            "Skin pack",
            "Custom player skins.",
            "i-lucide-shirt",
            &[SkinPack],
        ),
        kind(
            "world",
            "World template",
            "A world that ships with its own packs.",
            "i-lucide-earth",
            &[WorldTemplate, BehaviorPack, ResourcePack],
        ),
    ]
}

/// Project layout behavior belongs to the scaffold service, not the wire enum.
pub trait ScaffoldPackLayout {
    fn path(self) -> String;
    fn module_type(self) -> &'static str;
    fn manifest_format(self) -> u8;
    fn supports_description(self) -> bool;
}

impl ScaffoldPackLayout for ScaffoldPackType {
    fn path(self) -> String {
        salp_bedrock_data::default_pack_folder(self.as_str())
            .expect("every pack type has a default folder")
            .to_owned()
    }

    fn module_type(self) -> &'static str {
        match self {
            Self::BehaviorPack => "data",
            Self::ResourcePack => "resources",
            Self::SkinPack => "skin_pack",
            Self::WorldTemplate => "world_template",
        }
    }

    fn manifest_format(self) -> u8 {
        match self {
            Self::SkinPack => 1,
            Self::BehaviorPack | Self::ResourcePack | Self::WorldTemplate => 2,
        }
    }

    fn supports_description(self) -> bool {
        !matches!(self, Self::SkinPack)
    }
}

/// Options for scaffolding a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScaffoldOptions {
    pub name: String,
    #[serde(default)]
    pub pack_types: BTreeSet<ScaffoldPackType>,
    #[serde(default)]
    pub behavior_pack_depends_on_resource_pack: bool,
    #[serde(default)]
    pub resource_pack_depends_on_behavior_pack: bool,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(default = "default_target_version")]
    pub target_version: String,
    #[serde(default)]
    pub experimental_gameplay: BTreeMap<String, bool>,
    #[serde(default)]
    pub individual_files: Vec<ScaffoldFileSelection>,
    #[serde(default)]
    pub icon: Option<Vec<u8>>,
    #[serde(default)]
    pub add_manifest_metadata: bool,
    #[serde(default)]
    pub bds_project: bool,
    /// Add the GitHub workflows that build previews and post them on pull requests.
    #[serde(default = "default_ci_workflow")]
    pub ci_workflow: bool,
}

/// The `targetVersion` of a new project.
pub(crate) fn default_target_version() -> String {
    latest_stable().unwrap_or_default().to_owned()
}

fn default_ci_workflow() -> bool {
    true
}

impl ScaffoldOptions {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            pack_types: BTreeSet::from([
                ScaffoldPackType::BehaviorPack,
                ScaffoldPackType::ResourcePack,
            ]),
            behavior_pack_depends_on_resource_pack: false,
            resource_pack_depends_on_behavior_pack: false,
            description: String::new(),
            author: String::new(),
            namespace: None,
            target_version: default_target_version(),
            experimental_gameplay: default_experimental_gameplay(),
            individual_files: Vec::new(),
            icon: None,
            add_manifest_metadata: false,
            bds_project: false,
            ci_workflow: true,
        }
    }
}

pub fn scaffold_catalog() -> Result<ScaffoldCatalog, ScaffoldError> {
    Ok(ScaffoldCatalog {
        project_types: project_types(),
        pack_types: salp_bedrock_data::pack_definitions()?
            .into_iter()
            .filter_map(|definition| {
                let id = ScaffoldPackType::parse(&definition.id)?;
                Some(ScaffoldPackInfo {
                    id,
                    path: definition.default_pack_path,
                    module_type: id.module_type().into(),
                    manifest_format: id.manifest_format(),
                    icon: definition.icon,
                    color: definition.color,
                })
            })
            .collect(),
        target_versions: salp_bedrock_data::format_versions()?,
        current_stable: default_target_version(),
        experimental_gameplay: salp_bedrock_data::experimental_gameplay_definitions()?
            .into_iter()
            .map(|definition| ScaffoldExperimentalInfo {
                label: humanize_id(&definition.id),
                description: format!(
                    "Enable the {} Bedrock feature.",
                    humanize_id(&definition.id)
                ),
                id: definition.id,
                icon: definition.icon,
            })
            .collect(),
        individual_files: preset_catalog(),
        reserved_namespaces: RESERVED_NAMESPACES.map(str::to_owned).to_vec(),
    })
}

impl TryFrom<ScaffoldRequest> for ScaffoldOptions {
    type Error = ScaffoldError;

    fn try_from(value: ScaffoldRequest) -> Result<Self, Self::Error> {
        let mut options = Self::new(value.name);
        if let Some(pack_types) = value.pack_types {
            options.pack_types = pack_types.into_iter().collect();
        }
        options.behavior_pack_depends_on_resource_pack =
            value.behavior_pack_depends_on_resource_pack;
        options.resource_pack_depends_on_behavior_pack =
            value.resource_pack_depends_on_behavior_pack;
        options.description = value.description.unwrap_or_default();
        options.author = value.author.unwrap_or_default();
        options.namespace = value.namespace;
        if let Some(target_version) = value.target_version {
            options.target_version = target_version;
        }
        if let Some(experimental_gameplay) = value.experimental_gameplay {
            options.experimental_gameplay = experimental_gameplay;
        }
        options.individual_files = value.individual_files;
        options.icon = value
            .icon
            .map(|encoded| base64::engine::general_purpose::STANDARD.decode(encoded))
            .transpose()?;
        options.add_manifest_metadata = value.add_manifest_metadata;
        options.bds_project = value.bds_project;
        validate_scaffold_options(&options)?;
        Ok(options)
    }
}

/// Errors while scaffolding a project.
#[derive(Debug, Error)]
pub enum ScaffoldError {
    #[error(transparent)]
    BedrockData(#[from] salp_bedrock_data::BedrockDataError),
    #[error("invalid project name `{name}`")]
    InvalidName { name: String },
    #[error("project names can have at most {MAX_NAME_LENGTH} bytes")]
    LongName,
    #[error("invalid namespace `{namespace}`; use lowercase letters, numbers, and underscores")]
    InvalidNamespace { namespace: String },
    #[error("namespace `{namespace}` is reserved by Minecraft")]
    ReservedNamespace { namespace: String },
    #[error("at least one pack type must be selected")]
    NoPackTypes,
    #[error("pack dependency toggles require both behavior and resource packs")]
    InvalidPackDependency,
    #[error("target version must not be empty")]
    InvalidTargetVersion,
    #[error("unknown experimental gameplay flag `{id}`")]
    UnknownExperimentalGameplay { id: String },
    #[error("unknown individual file preset `{id}`")]
    UnknownPreset { id: String },
    #[error("individual file preset `{id}` requires pack type `{pack_type}`")]
    PresetPackType { id: String, pack_type: &'static str },
    #[error("icon must be a PNG image")]
    InvalidIcon,
    #[error("invalid icon payload: {0}")]
    InvalidIconEncoding(#[from] base64::DecodeError),
    #[error(transparent)]
    Fs(#[from] FsError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

/// Derive a Bedrock-safe namespace (lowercase alphanumeric + underscores).
/// Accents fold to their letter ("Über Pack" is `uber_pack`), exactly like the
/// IDE's `projectNamespace`: NFKD, then combining marks U+0300–U+036F dropped.
pub(crate) fn sanitize_namespace(name: &str) -> String {
    let decomposed = icu_normalizer::DecomposingNormalizerBorrowed::new_nfkd().normalize(name);
    let mut namespace = String::with_capacity(name.len());
    let mut last_was_underscore = false;
    for ch in decomposed
        .chars()
        .filter(|ch| !('\u{0300}'..='\u{036f}').contains(ch))
    {
        if ch.is_ascii_alphanumeric() {
            namespace.push(ch.to_ascii_lowercase());
            last_was_underscore = false;
        } else if !last_was_underscore && !namespace.is_empty() {
            namespace.push('_');
            last_was_underscore = true;
        }
    }
    while namespace.ends_with('_') {
        namespace.pop();
    }
    if namespace.is_empty() {
        "addon".into()
    } else if namespace.starts_with(|ch: char| ch.is_ascii_digit()) {
        // A namespace starts with a letter: "3D pack" is `addon_3d_pack`.
        format!("addon_{namespace}")
    } else {
        namespace
    }
}

/// A namespace derived from a title no one chose it for, e.g. an imported
/// pack's name: a reserved one ("Minecraft") gets the `addon_` prefix too.
pub(crate) fn derived_namespace(name: &str) -> String {
    let namespace = sanitize_namespace(name);
    match validate_namespace(&namespace) {
        Ok(()) => namespace,
        Err(_) => format!("addon_{namespace}"),
    }
}

fn validate_namespace(namespace: &str) -> Result<(), ScaffoldError> {
    if namespace.is_empty()
        || !namespace.chars().enumerate().all(|(index, ch)| {
            (index == 0 && ch.is_ascii_lowercase())
                || (index > 0 && (ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_'))
        })
    {
        return Err(ScaffoldError::InvalidNamespace {
            namespace: namespace.into(),
        });
    }
    if RESERVED_NAMESPACES.contains(&namespace) {
        return Err(ScaffoldError::ReservedNamespace {
            namespace: namespace.into(),
        });
    }
    Ok(())
}

/// The longest name of a file or folder that file systems take, in bytes.
const MAX_NAME_LENGTH: usize = 255;

/// Validate a project directory name: one path segment that every desktop
/// file system accepts, so a project made in the browser can be exported.
pub fn validate_project_name(name: &str) -> Result<(), ScaffoldError> {
    if name.trim().is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', '\0', '<', '>', ':', '"', '|', '?', '*'])
        || name.chars().any(char::is_control)
        || name.ends_with(['.', ' '])
        || salp_export::is_windows_device_name(name)
        || Utf8Path::new(name).is_absolute()
    {
        return Err(ScaffoldError::InvalidName { name: name.into() });
    }
    if name.len() > MAX_NAME_LENGTH {
        return Err(ScaffoldError::LongName);
    }
    Ok(())
}

/// Write a complete Salp project into `fs` (project root).
///
/// Existing files are never replaced. This makes the operation safe for the
/// current-directory `salp create .` path and for retries after a host-side failure.
pub async fn scaffold_project(
    fs: &dyn ProjectFs,
    options: &ScaffoldOptions,
) -> Result<String, ScaffoldError> {
    validate_options(options)?;
    let namespace = options
        .namespace
        .clone()
        .unwrap_or_else(|| sanitize_namespace(&options.name));

    // Manifests that can't be used are refused before anything is written.
    for pack_type in &options.pack_types {
        let path = project_child(Utf8Path::new(&pack_type.path()), "manifest.json");
        if fs.exists(&path).await? {
            read_identity(fs.read_to_string(&path).await?, &path)?;
        } else if !options.add_manifest_metadata {
            ensure_pack_translations(fs, *pack_type, options, true).await?;
        }
    }

    for pack_type in &options.pack_types {
        let path = pack_type.path();
        let path = Utf8Path::new(&path);
        if fs.is_free(path).await? {
            fs.create_dir_all(path).await?;
        }
    }
    let worlds = Utf8Path::new("worlds");
    if fs.is_free(worlds).await? {
        fs.create_dir_all(worlds).await?;
    }

    let mut identities = BTreeMap::new();
    for pack_type in &options.pack_types {
        let identity = ensure_pack_manifest(fs, *pack_type, options).await?;
        identities.insert(*pack_type, identity);
    }
    ensure_pack_dependencies(fs, options, &identities).await?;

    for pack_type in &options.pack_types {
        ensure_pack_icon(fs, *pack_type, options).await?;
    }
    ensure_gitignore(fs).await?;
    if options.pack_types.contains(&ScaffoldPackType::BehaviorPack) {
        let path = Utf8Path::new("tsconfig.json");
        // A `tsconfig.json` would replace the settings of a `jsconfig.json`.
        if fs.is_free(path).await? && fs.is_free(Utf8Path::new("jsconfig.json")).await? {
            fs.write_string(path, salp_project_config::TSCONFIG).await?;
        }
    }
    if options.ci_workflow {
        install_ci_workflows(fs, &CiWorkflowOptions::default()).await?;
    }
    write_individual_files(fs, options).await?;
    // Last, as it marks the folder as a project: a scaffold that failed before
    // can run again.
    let config_path = Utf8Path::new("config.json");
    if fs.is_free(config_path).await? {
        let config = project_config(options, &namespace)?;
        fs.write_string(config_path, &config).await?;
    }

    Ok(namespace)
}

fn validate_options(options: &ScaffoldOptions) -> Result<(), ScaffoldError> {
    validate_project_name(&options.name)?;
    if options.pack_types.is_empty() {
        return Err(ScaffoldError::NoPackTypes);
    }
    if (options.behavior_pack_depends_on_resource_pack
        || options.resource_pack_depends_on_behavior_pack)
        && !(options.pack_types.contains(&ScaffoldPackType::BehaviorPack)
            && options.pack_types.contains(&ScaffoldPackType::ResourcePack))
    {
        return Err(ScaffoldError::InvalidPackDependency);
    }
    // A namespace derived from the name must be valid too: "Minecraft" is not a namespace.
    validate_namespace(
        &options
            .namespace
            .clone()
            .unwrap_or_else(|| sanitize_namespace(&options.name)),
    )?;
    if options.target_version.trim().is_empty() {
        return Err(ScaffoldError::InvalidTargetVersion);
    }
    if let Some(icon) = &options.icon {
        if !icon.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]) {
            return Err(ScaffoldError::InvalidIcon);
        }
    }
    let known_flags: BTreeSet<String> = salp_bedrock_data::experimental_gameplay_definitions()?
        .into_iter()
        .map(|flag| flag.id)
        .collect();
    for id in options.experimental_gameplay.keys() {
        if !known_flags.contains(id) {
            return Err(ScaffoldError::UnknownExperimentalGameplay { id: id.clone() });
        }
    }
    for selection in &options.individual_files {
        let Some(preset) = preset_catalog()
            .into_iter()
            .find(|preset| preset.id == selection.id)
        else {
            return Err(ScaffoldError::UnknownPreset {
                id: selection.id.clone(),
            });
        };
        if !options.pack_types.contains(&preset.pack_type) {
            return Err(ScaffoldError::PresetPackType {
                id: selection.id.clone(),
                pack_type: preset.pack_type.as_str(),
            });
        }
    }
    Ok(())
}

/// Validate scaffold input without touching a filesystem.
///
/// Hosts use this before creating a destination directory so invalid CLI or
/// desktop requests cannot leave behind an empty project (or delete one when
/// `--force` is used).
pub fn validate_scaffold_options(options: &ScaffoldOptions) -> Result<(), ScaffoldError> {
    validate_options(options)
}

/// The project's `config.json`, with only the settings that differ from what
/// leaving them out means.
fn project_config(options: &ScaffoldOptions, namespace: &str) -> Result<String, ScaffoldError> {
    let mut config = serde_json::Map::new();
    config.insert("name".into(), options.name.clone().into());
    let description = options.description.trim();
    if !description.is_empty() {
        config.insert("description".into(), description.into());
    }
    let author = options.author.trim();
    if !author.is_empty() {
        config.insert("authors".into(), serde_json::json!([author]));
    }
    config.insert("namespace".into(), namespace.into());
    config.insert(
        "targetVersion".into(),
        options.target_version.clone().into(),
    );
    let experiments: BTreeMap<_, _> = options
        .experimental_gameplay
        .iter()
        .filter(|(_, enabled)| **enabled)
        .collect();
    if !experiments.is_empty() {
        config.insert(
            "experimentalGameplay".into(),
            serde_json::json!(experiments),
        );
    }
    let packs: BTreeMap<_, _> = options
        .pack_types
        .iter()
        .map(|pack| (pack.as_str(), format!("./{}", pack.path())))
        .collect();
    config.insert("packs".into(), serde_json::json!(packs));
    config.insert("worlds".into(), serde_json::json!(["./worlds/*"]));
    if options.bds_project {
        config.insert("bdsProject".into(), true.into());
    }
    let loaders = ["json", "lang", "script", "generator"];
    config.insert(
        "salp".into(),
        serde_json::json!({ "build": { "loaders": loaders } }),
    );
    Ok(new_json_file(&config)?)
}

/// The text of a JSON file Salp creates, as `salp fmt` would leave it.
pub(crate) fn new_json_file(value: &impl Serialize) -> Result<String, serde_json::Error> {
    Ok(formatted(&serde_json::to_string(value)?))
}

/// A JSON file as `salp fmt` leaves it.
fn formatted(source: &str) -> String {
    let indent = salp_json::Indent::default();
    let formatted = salp_json::format_jsonc(source, indent.tab_size(), indent.insert_spaces());
    format!("{}\n", formatted.trim_end())
}

#[derive(Debug, Clone)]
struct PackIdentity {
    header_uuid: String,
    version: [u32; 3],
}

fn json_io_error(message: impl Into<String>) -> serde_json::Error {
    serde_json::Error::io(std::io::Error::other(message.into()))
}

async fn ensure_pack_manifest(
    fs: &dyn ProjectFs,
    pack_type: ScaffoldPackType,
    options: &ScaffoldOptions,
) -> Result<PackIdentity, ScaffoldError> {
    let path = project_child(Utf8Path::new(&pack_type.path()), "manifest.json");
    if !fs.is_free(&path).await? {
        let source = fs.read_to_string(&path).await?;
        return read_identity(source, &path);
    }

    // A retry skips existing manifests, so write translations before the
    // manifest that refers to them.
    if !options.add_manifest_metadata {
        ensure_pack_translations(fs, pack_type, options, false).await?;
    }
    let header_uuid = Uuid::new_v4().to_string();
    let mut header = if options.add_manifest_metadata {
        serde_json::json!({
            "name": options.name,
            "uuid": header_uuid,
            "version": [0, 0, 1],
            "min_engine_version": MIN_ENGINE_VERSION,
        })
    } else {
        serde_json::json!({
            "name": "pack.name",
            "uuid": header_uuid,
            "version": [0, 0, 1],
            "min_engine_version": MIN_ENGINE_VERSION,
        })
    };
    if pack_type.supports_description() {
        header["description"] = if options.add_manifest_metadata {
            serde_json::json!(options.description)
        } else {
            serde_json::json!("pack.description")
        };
    }
    let manifest = serde_json::json!({
        "format_version": pack_type.manifest_format(),
        "header": header,
        "modules": [{
            "type": pack_type.module_type(),
            "uuid": Uuid::new_v4().to_string(),
            "version": [0, 0, 1]
        }]
    });
    write_scaffold_file(fs, &path, None, &new_json_file(&manifest)?).await?;
    Ok(PackIdentity {
        header_uuid,
        version: [0, 0, 1],
    })
}

/// The UUID and the version in the manifest at `path`.
fn read_identity(source: String, path: &Utf8Path) -> Result<PackIdentity, ScaffoldError> {
    let document = JsonDocument::parse_strict(source, None)
        .map_err(|error| ScaffoldError::Json(json_io_error(error.to_string())))?;
    let header = document
        .root()
        .and_then(|root| root.get("header"))
        .and_then(JsonNode::as_object)
        .ok_or_else(|| ScaffoldError::Json(json_io_error("manifest header is missing")))?;
    let uuid = header
        .get("uuid")
        .and_then(JsonNode::as_str)
        .unwrap_or_default()
        .to_owned();
    if uuid.is_empty() {
        return Err(ScaffoldError::Json(json_io_error(
            "manifest header UUID is missing",
        )));
    }
    let version = header.get("version").map(JsonNode::to_value);
    let version = version.map_or(Ok([0, 0, 1]), |version| {
        crate::mctemplate::parse_version(&version, path.as_str())
    });
    Ok(PackIdentity {
        header_uuid: uuid,
        version: version.map_err(|error| ScaffoldError::Json(json_io_error(error.to_string())))?,
    })
}

/// The manifest `source` with a dependency on `target`. `None` if it has one already.
/// Only the list of dependencies changes, so comments and formatting stay.
fn with_dependency(source: &str, target: &PackIdentity) -> Result<Option<String>, ScaffoldError> {
    let error = |message: &str| ScaffoldError::Json(json_io_error(message));
    let document =
        JsonDocument::parse_strict(source, None).map_err(|problem| error(&problem.to_string()))?;
    let root = document.root().filter(|root| root.is_object());
    let root = root.ok_or_else(|| error("manifest is not an object"))?;
    let entry = format!(
        r#"{{ "uuid": {}, "version": {:?} }}"#,
        serde_json::json!(target.header_uuid),
        target.version
    );
    let (list, last, entry) = match root.get("dependencies") {
        Some(list) => {
            let entries = list
                .as_array()
                .ok_or_else(|| error("manifest dependencies is not an array"))?;
            if entries.iter().any(|entry| {
                (entry.get("uuid").and_then(JsonNode::as_str))
                    .is_some_and(|uuid| uuid.eq_ignore_ascii_case(&target.header_uuid))
            }) {
                return Ok(None);
            }
            (list, entries.iter().last().map(JsonNode::span), entry)
        }
        None => {
            let last = root
                .as_object()
                .and_then(|root| Some(root.written_members().last()?.span()));
            (root, last, format!(r#""dependencies": [{entry}]"#))
        }
    };
    // Behind the last entry and its comments, which may end only with their line.
    let close = list.span().end as usize - 1;
    let end = source[..close].trim_end().len();
    let mut edited = source[..end].to_owned();
    let start = last.map_or(list.span().start as usize + 1, |last| last.end as usize);
    if last.is_some() {
        edited.insert(start, ',');
    }
    if source[start..close].contains('\n')
        || source[list.span().start as usize..start].contains('\n')
    {
        let line = &source[..last.map_or(start, |last| last.start as usize)];
        let line = &line[line.rfind('\n').map_or(0, |at| at + 1)..];
        let indent = &line[..line.len() - line.trim_start().len()];
        let newline = if source.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        edited.push_str(newline);
        edited.push_str(indent);
        if last.is_none() {
            edited.push('\t');
        }
    } else if last.is_some() {
        edited.push(' ');
    }
    edited.push_str(&entry);
    edited.push_str(&source[end..]);
    // A file as `salp fmt` leaves it stays one, such as those made just now.
    Ok(Some(if formatted(source) == source {
        formatted(&edited)
    } else {
        edited
    }))
}

/// Write a file that may exist already. A link is only followed inside of the
/// project, which native hosts check here.
async fn rewrite(fs: &dyn ProjectFs, path: &Utf8Path, text: &str) -> Result<(), ScaffoldError> {
    if fs.exists(path).await? {
        fs.canonicalize(path).await?;
    }
    fs.write_string(path, text).await?;
    Ok(())
}

async fn ensure_pack_dependencies(
    fs: &dyn ProjectFs,
    options: &ScaffoldOptions,
    identities: &BTreeMap<ScaffoldPackType, PackIdentity>,
) -> Result<(), ScaffoldError> {
    let dependencies = [
        (
            ScaffoldPackType::BehaviorPack,
            options.behavior_pack_depends_on_resource_pack,
            ScaffoldPackType::ResourcePack,
        ),
        (
            ScaffoldPackType::ResourcePack,
            options.resource_pack_depends_on_behavior_pack,
            ScaffoldPackType::BehaviorPack,
        ),
    ];
    for (source, enabled, target) in dependencies {
        if !enabled || !identities.contains_key(&source) || !identities.contains_key(&target) {
            continue;
        }
        let path = project_child(Utf8Path::new(&source.path()), "manifest.json");
        let source_text = fs.read_to_string(&path).await?;
        if let Some(edited) = with_dependency(&source_text, &identities[&target])? {
            rewrite(fs, &path, &edited).await?;
        }
    }
    Ok(())
}

async fn ensure_pack_icon(
    fs: &dyn ProjectFs,
    pack_type: ScaffoldPackType,
    options: &ScaffoldOptions,
) -> Result<(), ScaffoldError> {
    let path = project_child(Utf8Path::new(&pack_type.path()), "pack_icon.png");
    if !fs.is_free(&path).await? {
        return Ok(());
    }
    let bytes = match &options.icon {
        Some(bytes) => bytes.clone(),
        None => base64::engine::general_purpose::STANDARD
            .decode(DEFAULT_PACK_ICON_BASE64)
            .expect("static default pack icon is valid base64"),
    };
    fs.write(&path, &bytes).await?;
    Ok(())
}

async fn write_scaffold_file(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    original_len: Option<usize>,
    source: &str,
) -> Result<(), ScaffoldError> {
    let temp = path.with_file_name(format!(".salp-{}.tmp", Uuid::new_v4()));
    fs.write_extended(path, &temp, original_len, source.as_bytes())
        .await?;
    Ok(())
}

async fn ensure_pack_translations(
    fs: &dyn ProjectFs,
    pack_type: ScaffoldPackType,
    options: &ScaffoldOptions,
    check_only: bool,
) -> Result<(), ScaffoldError> {
    let texts = project_child(Utf8Path::new(&pack_type.path()), "texts");
    let languages = project_child(&texts, "languages.json");
    let new_list = fs.is_free(&languages).await?;
    if check_only && new_list {
        return Ok(());
    }
    let path = project_child(&texts, "en_US.lang");
    // Check both paths before either write can make a dangling link live.
    let existing = !fs.is_free(&path).await?;
    // Validate physical paths, but draft overlays are keyed by logical name.
    let (target, mut source) = if existing {
        (
            Some(fs.canonicalize(&path).await?),
            fs.read_to_string(&path).await?,
        )
    } else {
        (None, String::new())
    };
    let default_list = "[\"en_US\"]\n";
    let mut listed = true;
    if new_list {
        fs.create_dir_all(&texts).await?;
        write_scaffold_file(fs, &languages, None, default_list).await?;
    } else {
        let list = fs.canonicalize(&languages).await?;
        if target.as_ref() == Some(&list) {
            return Err(FsError::Other(format!(
                "{languages} and en_US.lang refer to the same file"
            ))
            .into());
        }
        let bytes = fs.read(&languages).await?;
        // A browser can leave an empty file if opening the write stream failed.
        if bytes.is_empty() {
            if !check_only {
                write_scaffold_file(fs, &languages, Some(0), default_list).await?;
            }
        } else {
            listed = crate::mctemplate::parse_languages(&bytes)
                .map_err(|error| json_io_error(format!("{languages}: {error}")))?
                .iter()
                .any(|name| name == "en_US");
        }
    }
    let original_len = existing.then_some(source.len());
    let entries = [
        ("pack.name", options.name.as_str()),
        ("pack.description", options.description.as_str()),
    ];
    let mut changed = false;
    for (key, value) in entries {
        if !pack_type.supports_description() && key == "pack.description" {
            continue;
        }
        if !crate::mctemplate::lang_defines(&source, key) {
            if !listed {
                return Err(FsError::Other(format!(
                    r#"Add "en_US" to the array in {languages} before creating the project so Minecraft can display the new pack names."#
                )).into());
            }
            if check_only {
                return Ok(());
            }
            if !source.is_empty() && !source.ends_with('\n') {
                source.push('\n');
            }
            source.push_str(key);
            source.push('=');
            // A value ends with its line.
            let lines = value.split(['\r', '\n']).filter(|line| !line.is_empty());
            source.push_str(&lines.collect::<Vec<_>>().join(" "));
            source.push('\n');
            changed = true;
        }
    }
    if changed {
        write_scaffold_file(fs, &path, original_len, &source).await?;
    }
    Ok(())
}

async fn write_individual_files(
    fs: &dyn ProjectFs,
    options: &ScaffoldOptions,
) -> Result<(), ScaffoldError> {
    for selection in &options.individual_files {
        let Some(preset) = preset_catalog()
            .into_iter()
            .find(|preset| preset.id == selection.id)
        else {
            return Err(ScaffoldError::UnknownPreset {
                id: selection.id.clone(),
            });
        };
        let path = project_child(Utf8Path::new(&preset.pack_type.path()), &preset.path);
        if !fs.is_free(&path).await? {
            continue;
        }
        let content = preset_content(&selection.id)?;
        fs.write_string(&path, &content).await?;
    }
    Ok(())
}

async fn ensure_gitignore(fs: &dyn ProjectFs) -> Result<(), ScaffoldError> {
    let gitignore = Utf8Path::new(".gitignore");
    if fs.is_free(gitignore).await? {
        fs.write_string(gitignore, DEFAULT_GITIGNORE).await?;
        return Ok(());
    }

    // `salp/.local` ignores itself; only build output needs an entry here.
    let mut next = fs.read_to_string(gitignore).await?;
    if !salp_project_config::output::ignores_target(&next) {
        if !next.ends_with('\n') && !next.is_empty() {
            next.push('\n');
        }
        next.push_str(salp_project_config::output::TARGET_IGNORE);
        next.push('\n');
        rewrite(fs, gitignore, &next).await?;
    }
    Ok(())
}

fn default_experimental_gameplay() -> BTreeMap<String, bool> {
    // Unselected flags are left out of the config, which means off.
    BTreeMap::new()
}

fn humanize_id(id: &str) -> String {
    id.chars()
        .enumerate()
        .flat_map(|(index, ch)| {
            if index > 0 && ch.is_ascii_uppercase() {
                vec![' ', ch.to_ascii_lowercase()]
            } else {
                vec![ch]
            }
        })
        .collect::<String>()
        .trim_start_matches(' ')
        .to_owned()
}

fn preset_catalog() -> Vec<ScaffoldPresetInfo> {
    // Keep this list to files for which a project needs one shared instance.
    // Entity, block, biome, and other multi-file/feature templates are created
    // through Create Feature or the explorer after project creation.
    [
        (
            "sounds",
            "Sounds",
            ScaffoldPackType::ResourcePack,
            "sounds.json",
        ),
        (
            "terrainTextures",
            "Terrain textures",
            ScaffoldPackType::ResourcePack,
            "textures/terrain_texture.json",
        ),
        (
            "itemTextures",
            "Item textures",
            ScaffoldPackType::ResourcePack,
            "textures/item_texture.json",
        ),
    ]
    .into_iter()
    .map(|(id, label, pack_type, path)| ScaffoldPresetInfo {
        id: id.into(),
        label: label.into(),
        pack_type,
        path: path.into(),
        description: format!("Create a starter {label} file."),
        target_version: None,
        experimental_gameplay: Vec::new(),
        values: Vec::new(),
    })
    .collect()
}

fn preset_content(id: &str) -> Result<String, serde_json::Error> {
    new_json_file(&match id {
        "sounds" => serde_json::json!({}),
        "terrainTextures" => serde_json::json!({
            "resource_pack_name": "vanilla",
            "texture_name": "atlas.terrain",
            "num_mip_levels": 4,
            "padding": 8,
            "texture_data": {}
        }),
        "itemTextures" => serde_json::json!({
            "resource_pack_name": "vanilla",
            "texture_name": "atlas.items",
            "texture_data": {}
        }),
        _ => unreachable!("preset content requested for a non-singleton preset: {id}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A written file's value, for assertions.
    fn parsed(source: &str) -> Result<serde_json::Value, salp_json::JsonParseError> {
        JsonDocument::parse_strict(source, None).map(|document| document.root_value().unwrap())
    }
    use crate::ci_workflows::{BUILD_WORKFLOW_PATH, PREVIEW_WORKFLOW_PATH};
    use salp_fs::MemFs;

    #[test]
    fn wire_request_preserves_defaults_and_rejects_explicit_invalid_values() {
        let request: ScaffoldRequest =
            serde_json::from_value(serde_json::json!({ "name": "Demo" })).unwrap();
        let options = ScaffoldOptions::try_from(request).unwrap();
        assert_eq!(options, ScaffoldOptions::new("Demo"));
        let empty: ScaffoldRequest = serde_json::from_value(serde_json::json!({
            "name": "Demo", "packTypes": [],
        }))
        .unwrap();
        assert!(matches!(
            ScaffoldOptions::try_from(empty),
            Err(ScaffoldError::NoPackTypes)
        ));
        let invalid_name = ScaffoldRequest {
            name: "../escape".into(),
            ..Default::default()
        };
        assert!(matches!(
            ScaffoldOptions::try_from(invalid_name),
            Err(ScaffoldError::InvalidName { .. })
        ));
        let invalid_icon = ScaffoldRequest {
            name: "Demo".into(),
            icon: Some("not base64!".into()),
            ..Default::default()
        };
        assert!(matches!(
            ScaffoldOptions::try_from(invalid_icon),
            Err(ScaffoldError::InvalidIconEncoding(_))
        ));
        let non_png = ScaffoldRequest {
            name: "Demo".into(),
            icon: Some("aGVsbG8=".into()),
            ..Default::default()
        };
        assert!(matches!(
            ScaffoldOptions::try_from(non_png),
            Err(ScaffoldError::InvalidIcon)
        ));
    }

    #[test]
    fn wire_request_converts_selected_packs_preset_values_and_icon_once() {
        let request: ScaffoldRequest = serde_json::from_value(serde_json::json!({
            "name": "Demo", "packTypes": ["behaviorPack", "resourcePack"],
            "behaviorPackDependsOnResourcePack": true, "author": "Author",
            "namespace": "demo", "targetVersion": "1.26.50", "icon": DEFAULT_PACK_ICON_BASE64,
            "individualFiles": [{ "id": "resourcePack.terrainTexture", "values": { "name": "terrain" } }],
        })).unwrap();
        // Use a catalog-owned preset id rather than maintaining another id list.
        let mut request = request;
        request.individual_files[0].id = scaffold_catalog()
            .unwrap()
            .individual_files
            .iter()
            .find(|preset| preset.pack_type == ScaffoldPackType::ResourcePack)
            .unwrap()
            .id
            .clone();
        let options = ScaffoldOptions::try_from(request).unwrap();
        assert!(options.behavior_pack_depends_on_resource_pack);
        assert_eq!(options.author, "Author");
        assert_eq!(options.individual_files[0].values["name"], "terrain");
        assert_eq!(
            options.icon.unwrap(),
            base64::engine::general_purpose::STANDARD
                .decode(DEFAULT_PACK_ICON_BASE64)
                .unwrap()
        );
    }

    #[tokio::test]
    async fn scaffolds_default_project_with_full_metadata() {
        let fs = MemFs::new();
        let ns = scaffold_project(&fs, &ScaffoldOptions::new("My Addon"))
            .await
            .unwrap();
        assert_eq!(ns, "my_addon");
        let config = fs
            .read_to_string(Utf8Path::new("config.json"))
            .await
            .unwrap();
        let config = salp_project_config::parse_project_config(&config).unwrap();
        let nested = Utf8Path::new("BP/loot_tables/target/a.json");
        fs.write(nested, b"{}").await.unwrap();
        assert!(salp_workspace::discover_pack_files(&fs, &config)
            .await
            .unwrap()
            .iter()
            .any(|path| path == nested));
        let loaders = config.salp.build.loaders.unwrap();
        let names = loaders.iter().map(|loader| loader.name.as_str());
        assert_eq!(
            names.collect::<Vec<_>>(),
            ["json", "lang", "script", "generator"]
        );
        assert!(fs.exists(Utf8Path::new("BP/manifest.json")).await.unwrap());
        assert!(fs.exists(Utf8Path::new("RP/manifest.json")).await.unwrap());
        assert!(fs.exists(Utf8Path::new("BP/pack_icon.png")).await.unwrap());
        assert!(fs
            .exists(Utf8Path::new("RP/texts/en_US.lang"))
            .await
            .unwrap());
        assert!(fs.exists(Utf8Path::new("worlds")).await.unwrap());
        let tsconfig = fs.read(Utf8Path::new("tsconfig.json")).await.unwrap();
        assert_eq!(tsconfig, salp_project_config::TSCONFIG.as_bytes());
        for path in [BUILD_WORKFLOW_PATH, PREVIEW_WORKFLOW_PATH] {
            assert!(fs.exists(Utf8Path::new(path)).await.unwrap(), "{path}");
        }
    }

    #[tokio::test]
    async fn disabling_ci_skips_both_workflows() {
        let fs = MemFs::new();
        let mut options = ScaffoldOptions::new("demo");
        options.ci_workflow = false;
        scaffold_project(&fs, &options).await.unwrap();
        for path in [BUILD_WORKFLOW_PATH, PREVIEW_WORKFLOW_PATH] {
            assert!(!fs.exists(Utf8Path::new(path)).await.unwrap(), "{path}");
        }
    }

    #[tokio::test]
    async fn adds_previews_without_replacing_existing_workflows() {
        let fs = MemFs::with_files([(BUILD_WORKFLOW_PATH, b"name: Salp".as_slice())]);
        let options = ScaffoldOptions::new("demo");
        scaffold_project(&fs, &options).await.unwrap();
        let build = Utf8Path::new(BUILD_WORKFLOW_PATH);
        let preview = Utf8Path::new(PREVIEW_WORKFLOW_PATH);
        assert_eq!(fs.read_to_string(build).await.unwrap(), "name: Salp");
        assert!(fs.exists(preview).await.unwrap());
        fs.write_string(preview, "custom").await.unwrap();
        scaffold_project(&fs, &options).await.unwrap();
        assert_eq!(fs.read_to_string(preview).await.unwrap(), "custom");
    }

    #[test]
    fn config_holds_only_chosen_settings() {
        let keys = |options: &ScaffoldOptions| {
            let config = parsed(&project_config(options, "demo").unwrap()).unwrap();
            config
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<BTreeSet<_>>()
        };
        let mut options = ScaffoldOptions::new("demo");
        options
            .experimental_gameplay
            .insert("pointsOfInterest".into(), false);
        let plain = [
            "name",
            "namespace",
            "packs",
            "salp",
            "targetVersion",
            "worlds",
        ]
        .map(String::from);
        assert_eq!(keys(&options), BTreeSet::from(plain.clone()));
        options
            .experimental_gameplay
            .insert("pointsOfInterest".into(), true);
        options.description = "A demo".into();
        options.author = "Salp".into();
        options.bds_project = true;
        let chosen = [
            "authors",
            "bdsProject",
            "description",
            "experimentalGameplay",
        ]
        .map(String::from);
        assert_eq!(
            keys(&options),
            BTreeSet::from(plain)
                .union(&BTreeSet::from(chosen))
                .cloned()
                .collect()
        );
    }

    #[tokio::test]
    async fn scaffolds_all_pack_types_and_dependencies() {
        let fs = MemFs::new();
        let mut options = ScaffoldOptions::new("all-packs");
        options.pack_types = BTreeSet::from([
            ScaffoldPackType::BehaviorPack,
            ScaffoldPackType::ResourcePack,
            ScaffoldPackType::SkinPack,
            ScaffoldPackType::WorldTemplate,
        ]);
        options.behavior_pack_depends_on_resource_pack = true;
        options.resource_pack_depends_on_behavior_pack = true;
        scaffold_project(&fs, &options).await.unwrap();
        for path in [
            "SP/manifest.json",
            "WT/manifest.json",
            "SP/pack_icon.png",
            "WT/pack_icon.png",
        ] {
            assert!(fs.exists(Utf8Path::new(path)).await.unwrap(), "{path}");
        }
        let bp = parsed(
            &fs.read_to_string(Utf8Path::new("BP/manifest.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(bp["modules"][0]["type"], "data");
        assert_eq!(bp["format_version"], 2);
        assert_eq!(bp["dependencies"].as_array().unwrap().len(), 1);
        let sp = parsed(
            &fs.read_to_string(Utf8Path::new("SP/manifest.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(sp["format_version"], 1);
        assert_eq!(sp["modules"][0]["type"], "skin_pack");
    }

    #[tokio::test]
    async fn direct_metadata_and_individual_file_are_written() {
        let fs = MemFs::new();
        let mut options = ScaffoldOptions::new("demo");
        options.add_manifest_metadata = true;
        options.description = "A demo".into();
        options.author = "Salp".into();
        options.individual_files = vec![ScaffoldFileSelection {
            id: "terrainTextures".into(),
            values: BTreeMap::new(),
        }];
        scaffold_project(&fs, &options).await.unwrap();
        let manifest = parsed(
            &fs.read_to_string(Utf8Path::new("BP/manifest.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(manifest["header"]["name"], "demo");
        assert_eq!(manifest["header"]["description"], "A demo");
        let terrain = parsed(
            &fs.read_to_string(Utf8Path::new("RP/textures/terrain_texture.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(terrain["texture_name"], "atlas.terrain");
        assert_eq!(terrain["num_mip_levels"], 4);
        assert_eq!(terrain["padding"], 8);
    }

    #[tokio::test]
    async fn retrying_a_failed_scaffold_provides_the_manifest_translations() {
        let dir = tempfile::tempdir().unwrap();
        let fs = salp_fs::NativeFs::new(dir.path());
        let options = ScaffoldOptions::new("demo");
        let blocker = dir.path().join("BP/texts");
        std::fs::create_dir(dir.path().join("BP")).unwrap();
        std::fs::write(&blocker, b"occupied").unwrap();
        assert!(scaffold_project(&fs, &options).await.is_err());
        assert!(!dir.path().join("config.json").exists());

        std::fs::remove_file(blocker).unwrap();
        scaffold_project(&fs, &options).await.unwrap();
        for pack in ["BP", "RP"] {
            let texts = dir.path().join(pack).join("texts");
            let lang = std::fs::read_to_string(texts.join("en_US.lang")).unwrap();
            assert!(lang.contains("pack.name=demo"));
            let languages = std::fs::read_to_string(texts.join("languages.json")).unwrap();
            assert_eq!(parsed(&languages).unwrap(), serde_json::json!(["en_US"]));
        }
    }

    struct ConcurrentSave(MemFs, &'static str);
    impl ProjectFs for ConcurrentSave {
        salp_fs::delegate_project_fs!(0; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);
        fn publish_new<'a>(
            &'a self,
            from: &'a Utf8Path,
            to: &'a Utf8Path,
        ) -> salp_fs::FsFuture<'a, ()> {
            self.0.publish_new(from, to)
        }
        fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> salp_fs::FsFuture<'a, ()> {
            self.0.rename(from, to)
        }
        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> salp_fs::FsFuture<'a, ()> {
            Box::pin(async move {
                if bytes.starts_with(br#"["en_US"]"#) {
                    self.0
                        .write(Utf8Path::new(self.1), b"saved by another editor")
                        .await?;
                }
                self.0.write(path, bytes).await
            })
        }
    }

    #[tokio::test]
    async fn concurrent_scaffold_preserves_a_manifest_created_during_translation() {
        let path = "BP/manifest.json";
        let fs = ConcurrentSave(MemFs::new(), path);
        let result = ensure_pack_manifest(
            &fs,
            ScaffoldPackType::BehaviorPack,
            &ScaffoldOptions::new("demo"),
        )
        .await;
        assert_eq!(
            fs.read(Utf8Path::new(path)).await.unwrap(),
            b"saved by another editor"
        );
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn concurrent_scaffold_preserves_a_list_saved_while_staging() {
        let path = "BP/texts/languages.json";
        let fs = ConcurrentSave(MemFs::with_files([(path, b"".as_slice())]), path);
        let result = ensure_pack_manifest(
            &fs,
            ScaffoldPackType::BehaviorPack,
            &ScaffoldOptions::new("demo"),
        )
        .await;
        assert_eq!(
            fs.read(Utf8Path::new(path)).await.unwrap(),
            b"saved by another editor"
        );
        assert!(result.is_err());
    }

    struct FullDisk(MemFs, fn(&Utf8Path, &[u8]) -> bool);
    impl ProjectFs for FullDisk {
        salp_fs::delegate_project_fs!(0; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);
        fn publish_new<'a>(
            &'a self,
            from: &'a Utf8Path,
            to: &'a Utf8Path,
        ) -> salp_fs::FsFuture<'a, ()> {
            self.0.publish_new(from, to)
        }
        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> salp_fs::FsFuture<'a, ()> {
            Box::pin(async move {
                if (self.1)(path, bytes) {
                    self.0.write(path, b"pack.name=de").await?;
                    return Err(FsError::Other("disk full".into()));
                }
                self.0.write(path, bytes).await
            })
        }
    }

    #[tokio::test]
    async fn failed_translation_write_keeps_existing_entries() {
        let path = Utf8Path::new("BP/texts/en_US.lang");
        let fs = FullDisk(
            MemFs::with_files([(path, b"pack.name=Mine".as_slice())]),
            |_, bytes| bytes.starts_with(b"pack.name=Mine"),
        );
        let options = ScaffoldOptions::new("demo");
        let error = scaffold_project(&fs, &options).await.unwrap_err();
        assert!(error.to_string().contains("disk full"));
        assert_eq!(fs.read(path).await.unwrap(), b"pack.name=Mine");
        assert_eq!(fs.read_dir(path.parent().unwrap()).await.unwrap().len(), 2);

        scaffold_project(&fs.0, &options).await.unwrap();
        let text = fs.read_to_string(path).await.unwrap();
        assert!(text.starts_with("pack.name=Mine\npack.description="));
    }

    #[tokio::test]
    async fn atomic_translation_never_retries_an_unsupported_rename_in_place() {
        let path = Utf8Path::new("BP/texts/en_US.lang");
        let fs = FullDisk(
            MemFs::with_files([(path, b"pack.name=Mine".as_slice())]),
            |path, _| path.ends_with("en_US.lang"),
        );
        assert!(scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .is_err());
        assert_eq!(fs.read(path).await.unwrap(), b"pack.name=Mine");
    }

    #[tokio::test]
    async fn atomic_translation_retry_never_keeps_a_partial_new_name() {
        let fs = FullDisk(MemFs::new(), |_, bytes| {
            bytes.starts_with(b"pack.name=demo")
        });
        let options = ScaffoldOptions::new("demo");
        assert!(scaffold_project(&fs, &options).await.is_err());
        scaffold_project(&fs.0, &options).await.unwrap();
        let text = fs
            .read_to_string(Utf8Path::new("BP/texts/en_US.lang"))
            .await
            .unwrap();
        assert!(text.starts_with("pack.name=demo\n"), "{text}");
    }

    #[tokio::test]
    async fn interrupted_language_list_creation_can_be_retried() {
        let fs = FullDisk(MemFs::new(), |_, bytes| bytes.starts_with(b"[\"en_US\""));
        let options = ScaffoldOptions::new("demo");
        assert!(scaffold_project(&fs, &options).await.is_err());
        let path = Utf8Path::new("BP/texts/languages.json");
        assert!(!fs.exists(path).await.unwrap());
        scaffold_project(&fs.0, &options).await.unwrap();
        assert_eq!(fs.read(path).await.unwrap(), b"[\"en_US\"]\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn interrupted_translation_safety_preserves_the_original_inode() {
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let fs = salp_fs::NativeFs::new(dir.path());
        let file = dir.path().join("BP/texts/en_US.lang");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"pack.name=Mine").unwrap();
        let original = std::fs::metadata(&file).unwrap().ino();
        scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().ino(), original);
        assert!(std::fs::read_to_string(file)
            .unwrap()
            .starts_with("pack.name=Mine\npack.description="));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn atomic_translation_keeps_private_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let fs = salp_fs::NativeFs::new(dir.path());
        let file = dir.path().join("BP/texts/en_US.lang");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"pack.name=Mine").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .unwrap();
        assert_eq!(
            std::fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[tokio::test]
    async fn scaffold_preserves_existing_translation_keys_with_bom_or_spaces() {
        let lang = "\u{feff}pack.name=Mine\n  pack.description = Keep\n";
        let fs = MemFs::with_files([("RP/texts/en_US.lang", lang.as_bytes())]);
        scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .unwrap();
        assert_eq!(
            fs.read_to_string(Utf8Path::new("RP/texts/en_US.lang"))
                .await
                .unwrap(),
            lang
        );
    }

    #[tokio::test]
    async fn scaffold_checks_existing_language_lists_before_any_writes() {
        let path = "RP/texts/languages.json";
        let list = br#"["de_DE"]"#.as_slice();
        let fs = MemFs::with_files([(path, list)]);
        let error = scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .unwrap_err()
            .to_string();
        assert!(
            salp_fs::normalize_slashes(&error).contains(path) && error.contains(r#""en_US""#),
            "{error}"
        );
        assert_eq!(fs.read(Utf8Path::new(path)).await.unwrap(), list);
        for absent in [
            "BP",
            "worlds",
            "RP/texts/en_US.lang",
            "RP/manifest.json",
            "config.json",
        ] {
            assert!(!fs.exists(Utf8Path::new(absent)).await.unwrap(), "{absent}");
        }
    }

    #[tokio::test]
    async fn scaffold_keeps_unlisted_languages_when_no_translation_is_written() {
        let path = "RP/texts/languages.json";
        let list = br#"["de_DE"]"#.as_slice();
        for metadata in [true, false] {
            let fs = MemFs::with_files([(path, list)]);
            let mut options = ScaffoldOptions::new("demo");
            options.add_manifest_metadata = metadata;
            let lang = Utf8Path::new("RP/texts/en_US.lang");
            if !metadata {
                fs.write(lang, b"pack.name=Mine\npack.description=Existing\n")
                    .await
                    .unwrap();
            }
            scaffold_project(&fs, &options).await.unwrap();
            assert_eq!(fs.read(Utf8Path::new(path)).await.unwrap(), list);
            assert_eq!(fs.exists(lang).await.unwrap(), !metadata);
        }
    }

    #[tokio::test]
    async fn translation_retry_refuses_damaged_language_lists() {
        let path = "BP/texts/languages.json";
        let bytes = br#"["en_"#.as_slice();
        let fs = MemFs::with_files([(path, bytes)]);
        assert!(scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .is_err());
        assert_eq!(fs.read(Utf8Path::new(path)).await.unwrap(), bytes);
        assert!(!fs.exists(Utf8Path::new("BP/manifest.json")).await.unwrap());
        assert!(!fs.exists(Utf8Path::new("config.json")).await.unwrap());
    }

    #[tokio::test]
    async fn translation_retry_fills_an_empty_language_list() {
        // Browser file handles create the file before opening a write stream.
        let path = "BP/texts/languages.json";
        let fs = MemFs::with_files([(path, b"".as_slice())]);
        scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .unwrap();
        assert_eq!(
            fs.read(Utf8Path::new(path)).await.unwrap(),
            b"[\"en_US\"]\n"
        );
    }

    #[tokio::test]
    async fn translation_retry_can_create_translations_in_a_draft() {
        let base = std::sync::Arc::new(MemFs::new());
        let fs = salp_workspace::DraftFs::new(base.clone(), "demo");
        fs.create("Demo", None).await.unwrap();
        scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .unwrap();
        let path = Utf8Path::new("BP/texts/languages.json");
        assert_eq!(fs.read(path).await.unwrap(), b"[\"en_US\"]\n");
        assert!(!base.exists(path).await.unwrap());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn translation_draft_uses_the_logical_language_path() {
        let dir = tempfile::tempdir().unwrap();
        let base = std::sync::Arc::new(salp_fs::NativeFs::new(dir.path()));
        let path = Utf8Path::new("BP/texts/en_US.lang");
        let shared = Utf8Path::new("shared.lang");
        base.write(shared, b"pack.name=Mine").await.unwrap();
        base.create_dir_all(path.parent().unwrap()).await.unwrap();
        std::os::unix::fs::symlink("../../shared.lang", dir.path().join(path)).unwrap();
        let draft = salp_workspace::DraftFs::new(base.clone(), "demo");
        draft.create("Demo", None).await.unwrap();
        scaffold_project(&draft, &ScaffoldOptions::new("demo"))
            .await
            .unwrap();
        assert!(draft
            .read(path)
            .await
            .unwrap()
            .starts_with(b"pack.name=Mine\npack.description="));
        assert_eq!(draft.read(shared).await.unwrap(), b"pack.name=Mine");
        assert_eq!(base.read(shared).await.unwrap(), b"pack.name=Mine");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn translation_retry_workspace_keeps_the_original_inode() {
        use std::{os::unix::fs::MetadataExt, sync::Arc};
        let dir = tempfile::tempdir().unwrap();
        let sources = Arc::new(salp_workspace::WorkspaceSources::default());
        let fs = sources.filesystem(Arc::new(salp_fs::NativeFs::new(dir.path())));
        let path = Utf8Path::new("BP/texts/en_US.lang");
        let file = dir.path().join(path);
        fs.write(path, b"pack.name=Mine").await.unwrap();
        let original = std::fs::metadata(&file).unwrap().ino();
        scaffold_project(fs.as_ref(), &ScaffoldOptions::new("demo"))
            .await
            .unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().ino(), original);
        assert!(fs
            .read(path)
            .await
            .unwrap()
            .starts_with(b"pack.name=Mine\npack.description="));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn translation_retry_checks_language_links_before_writing() {
        for exists in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let fs = salp_fs::NativeFs::new(dir.path());
            let texts = dir.path().join("BP/texts");
            std::fs::create_dir_all(&texts).unwrap();
            let list = texts.join("languages.json");
            if exists {
                std::fs::write(&list, b"[]").unwrap();
            }
            std::os::unix::fs::symlink("languages.json", texts.join("en_US.lang")).unwrap();
            assert!(scaffold_project(&fs, &ScaffoldOptions::new("demo"))
                .await
                .is_err());
            assert_eq!(list.exists(), exists);
            if exists {
                assert_eq!(std::fs::read(list).unwrap(), b"[]");
            }
        }
    }

    #[tokio::test]
    async fn scaffold_distinguishes_non_ascii_spaces_in_translation_keys() {
        let path = "RP/texts/en_US.lang";
        let fs = MemFs::with_files([(path, "\u{a0}pack.name=Mine\n".as_bytes())]);
        scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .unwrap();
        let lang = fs.read_to_string(Utf8Path::new(path)).await.unwrap();
        assert!(lang.contains("\npack.name=demo\n"), "{lang}");
    }

    #[tokio::test]
    async fn a_failed_scaffold_leaves_no_config() {
        let fs = MemFs::with_files([("BP/manifest.json", br#"{"header":{}}"#.as_slice())]);
        assert!(scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .is_err());
        assert!(!fs.exists(Utf8Path::new("config.json")).await.unwrap());
    }

    /// A cloned repository can hold a link whose target doesn't exist yet, or
    /// one to a folder outside of the project.
    #[cfg(unix)]
    #[tokio::test]
    async fn existing_files_outside_of_the_project_stay_as_they_are() {
        const MANIFEST: &str =
            r#"{"header":{"uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]}}"#;
        for (link, text) in [
            (".gitignore", "mine"),
            ("BP/manifest.json", MANIFEST),
            ("BP/texts/en_US.lang", "mine=1"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let outside = dir.path().join("outside");
            let at = dir.path().join("project").join(link);
            std::fs::write(&outside, text).unwrap();
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(&outside, &at).unwrap();
            let mut options = ScaffoldOptions::new("demo");
            options.behavior_pack_depends_on_resource_pack = true;
            let fs = salp_fs::NativeFs::new(dir.path().join("project"));
            assert!(scaffold_project(&fs, &options).await.is_err(), "{link}");
            assert_eq!(std::fs::read_to_string(&outside).unwrap(), text);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn writes_nothing_outside_of_the_project_through_links() {
        for (link, target) in [
            ("BP/manifest.json", "new"),
            ("BP/pack_icon.png", "new"),
            ("BP/texts", ""),
            ("BP/texts/en_US.lang", "new"),
            ("BP/texts/languages.json", "new"),
            ("RP", ""),
            ("RP/sounds.json", "new"),
            (".gitignore", "new"),
            (".github", ""),
            (BUILD_WORKFLOW_PATH, "new"),
            (PREVIEW_WORKFLOW_PATH, "new"),
            ("config.json", "new"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let outside = dir.path().join("outside");
            let project = dir.path().join("project");
            let at = project.join(link);
            std::fs::create_dir(&outside).unwrap();
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(outside.join(target), &at).unwrap();
            let mut options = ScaffoldOptions::new("demo");
            options.individual_files = vec![ScaffoldFileSelection {
                id: "sounds".into(),
                values: BTreeMap::new(),
            }];
            let result = scaffold_project(&salp_fs::NativeFs::new(&project), &options).await;
            assert!(result.is_err(), "{link}");
            assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0, "{link}");
        }
    }

    #[tokio::test]
    async fn existing_packs_keep_their_files() {
        let manifest = r#"{"format_version":2,"header":{"name":"Mine","uuid":"11111111-1111-4111-8111-111111111111","version":[1,2,3]},"modules":[]}"#;
        let fs = MemFs::with_files([
            ("BP/manifest.json", manifest.as_bytes()),
            ("BP/texts/en_US.lang", b"a=b\n".as_slice()),
        ]);
        scaffold_project(&fs, &ScaffoldOptions::new("demo"))
            .await
            .unwrap();
        let read = |path: &'static str| fs.read_to_string(Utf8Path::new(path));
        assert_eq!(read("BP/manifest.json").await.unwrap(), manifest);
        assert_eq!(read("BP/texts/en_US.lang").await.unwrap(), "a=b\n");
        assert!(read("RP/texts/en_US.lang")
            .await
            .unwrap()
            .contains("pack.name=demo"));
        assert!(read("config.json").await.unwrap().contains("demo"));
    }

    #[tokio::test]
    async fn dependencies_on_existing_packs_change_only_their_list() {
        let id = "ABCDEF11-1111-4111-8111-111111111111";
        let rp = format!(r#"{{"header":{{"uuid":"{id}","version":"2.3.4"}},"modules":[]}}"#);
        let header =
            r#""header": { "uuid": "11111111-1111-4111-8111-111111111111", "version": [1, 0, 0] }"#;
        let new = format!(r#"{{ "uuid": "{id}", "version": [2, 3, 4] }}"#);
        let other = r#"{ "module_name": "@minecraft/server", "version": "2.0.0" }"#;
        for (before, after) in [
            // No list yet.
            (
                format!("{{\n  // Mine\n  {header} // the header\n}}\n"),
                format!("{{\n  // Mine\n  {header}, // the header\n  \"dependencies\": [{new}]\n}}\n"),
            ),
            (
                format!("{{{header}, \"dependencies\": [ ]}}"),
                format!("{{{header}, \"dependencies\": [{new} ]}}"),
            ),
            (
                format!("{{{header}, \"dependencies\": [{other} /* api */]}}"),
                format!("{{{header}, \"dependencies\": [{other}, /* api */ {new}]}}"),
            ),
            (
                format!("{{\r\n  {header},\r\n  \"dependencies\": [\r\n    {other} // api\r\n  ]\r\n}}"),
                format!("{{\r\n  {header},\r\n  \"dependencies\": [\r\n    {other}, // api\r\n    {new}\r\n  ]\r\n}}"),
            ),
            // The one that counts of two is the last, but the entry goes behind both.
            (
                format!("{{{header}, \"a\": 1, \"b\": 2, \"a\": 3}}"),
                format!("{{{header}, \"a\": 1, \"b\": 2, \"a\": 3, \"dependencies\": [{new}]}}"),
            ),
            // A UUID is the same in capitals.
            (
                format!("{{{header}, \"dependencies\": [{}]}}", new.to_lowercase()),
                format!("{{{header}, \"dependencies\": [{}]}}", new.to_lowercase()),
            ),
        ] {
            let fs = MemFs::with_files([
                ("BP/manifest.json", before.as_bytes()),
                ("RP/manifest.json", rp.as_bytes()),
            ]);
            let mut options = ScaffoldOptions::new("demo");
            options.behavior_pack_depends_on_resource_pack = true;
            scaffold_project(&fs, &options).await.unwrap();
            let found = fs.read_to_string(Utf8Path::new("BP/manifest.json")).await;
            assert_eq!(found.unwrap(), after);
        }
    }

    #[tokio::test]
    async fn new_manifests_with_dependencies_are_formatted() {
        let fs = MemFs::new();
        let mut options = ScaffoldOptions::new("demo");
        options.behavior_pack_depends_on_resource_pack = true;
        scaffold_project(&fs, &options).await.unwrap();
        let source = fs.read_to_string(Utf8Path::new("BP/manifest.json")).await;
        let source = source.unwrap();
        assert_eq!(new_json_file(&parsed(&source).unwrap()).unwrap(), source);
    }

    #[tokio::test]
    async fn refuses_versions_and_names_that_are_too_large_before_writing() {
        let manifest = r#"{"header":{"uuid":"a","version":[4294967296,0,0]}}"#;
        let fs = MemFs::with_files([("RP/manifest.json", manifest.as_bytes())]);
        let result = scaffold_project(&fs, &ScaffoldOptions::new("demo")).await;
        let error = result.unwrap_err().to_string();
        assert!(error.contains("RP/manifest.json"), "{error}");
        let files = fs.walk_files(Utf8Path::new("")).await.unwrap();
        assert_eq!(files, ["RP/manifest.json"]);
        assert!(!fs.exists(Utf8Path::new("BP")).await.unwrap());
        assert!(validate_project_name(&"x".repeat(255)).is_ok());
        assert!(validate_project_name(&"é".repeat(128)).is_err());
    }

    #[tokio::test]
    async fn a_description_with_line_breaks_is_one_line_in_translations() {
        let fs = MemFs::new();
        let mut options = ScaffoldOptions::new("demo");
        options.description = "One\r\nTwo\n\nx=3\n".into();
        scaffold_project(&fs, &options).await.unwrap();
        let source = fs
            .read_to_string(Utf8Path::new("BP/texts/en_US.lang"))
            .await;
        assert_eq!(
            source.unwrap(),
            "pack.name=demo\npack.description=One Two x=3\n"
        );
    }

    #[test]
    fn rejects_invalid_names_and_namespaces() {
        assert!(validate_project_name("../x").is_err());
        assert!(validate_project_name("a/b").is_err());
        assert!(validate_project_name("ok").is_ok());
        assert!(validate_project_name("My pack v1.2").is_ok());
        for name in [
            "CON",
            "nul.txt",
            "com1",
            "LPT9",
            "trailing.",
            "trailing ",
            "a:b",
            " ",
        ] {
            assert!(validate_project_name(name).is_err(), "{name}");
        }
        assert!(validate_project_name("COM0").is_ok());
        assert!(validate_project_name("console").is_ok());
        assert!(validate_project_name("CON .txt").is_err());
        // Multibyte names of device-name byte length must not panic.
        for name in ["éé", "a€", "€a", "ééé", "€€", "Ünï"] {
            assert!(validate_project_name(name).is_ok(), "{name}");
        }
        let mut options = ScaffoldOptions::new("ok");
        options.namespace = Some("Bad Namespace".into());
        assert!(validate_options(&options).is_err());
        options.namespace = Some("minecraft".into());
        assert!(matches!(
            validate_options(&options),
            Err(ScaffoldError::ReservedNamespace { .. })
        ));
        assert_eq!(sanitize_namespace("3D Pack!"), "addon_3d_pack");
        assert_eq!(sanitize_namespace("!!"), "addon");
        // Same vectors as `projectNamespace` in apps/ide/app/project/library/newProject.test.ts.
        assert_eq!(sanitize_namespace("Über Pack"), "uber_pack");
        assert_eq!(sanitize_namespace("Café Crème"), "cafe_creme");
        assert_eq!(sanitize_namespace("ﬁre ①"), "fire_1");
        assert_eq!(sanitize_namespace("日本"), "addon");
        assert_eq!(
            crate::scaffold::derived_namespace("Minecraft"),
            "addon_minecraft"
        );
        assert_eq!(crate::scaffold::derived_namespace("Über Pack"), "uber_pack");
        let derived = ScaffoldOptions::new("Minecraft");
        assert!(matches!(
            validate_options(&derived),
            Err(ScaffoldError::ReservedNamespace { .. })
        ));
        options.namespace = None;
        options.individual_files = vec![ScaffoldFileSelection {
            id: "entity".into(),
            values: BTreeMap::new(),
        }];
        assert!(matches!(
            validate_options(&options),
            Err(ScaffoldError::UnknownPreset { .. })
        ));
    }

    #[test]
    fn scaffold_catalog_uses_vendored_editor_package_ids() {
        let catalog = scaffold_catalog().unwrap();
        assert_eq!(
            catalog
                .pack_types
                .iter()
                .map(|pack| pack.id.as_str())
                .collect::<Vec<_>>(),
            ["behaviorPack", "resourcePack", "skinPack", "worldTemplate"]
        );
        assert_eq!(
            catalog
                .experimental_gameplay
                .iter()
                .map(|flag| flag.id.as_str())
                .collect::<Vec<_>>(),
            [
                "upcomingCreatorFeatures",
                "experimentalCustomProjectileFeatures",
                "experimentalCreatorCameraFeatures",
                "experimentalVoxelShapeFeatures",
                "enableGameTestFramework",
                "renderDragonFeatures",
                "educationEdition",
                "pointsOfInterest"
            ]
        );
        assert!(catalog.target_versions.contains(&default_target_version()));
        assert_eq!(catalog.current_stable, default_target_version());
        assert_eq!(
            catalog
                .individual_files
                .iter()
                .map(|preset| preset.id.as_str())
                .collect::<Vec<_>>(),
            ["sounds", "terrainTextures", "itemTextures"]
        );
    }
}

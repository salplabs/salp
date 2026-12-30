//! `.mcworld` and `.mctemplate` archives.
//!
//! Both formats zip the contents of a Bedrock world directory, with `level.dat`
//! at the archive root. A world export preserves the source world files; a
//! template additionally needs a `world_template` manifest and localized text.
//! Built add-on packs live in `behavior_packs/` and `resource_packs/`, with
//! `world_behavior_packs.json` and `world_resource_packs.json` naming each
//! pack's header UUID and version. Pack folder names are kept to 10 characters
//! so the archives still load on Xbox.

use salp_syntax::Order as _;
use std::collections::{BTreeMap, BTreeSet};
#[cfg(not(target_arch = "wasm32"))]
use std::path::{Component, Path};

use camino::Utf8Path;
use miette::Diagnostic;
use salp_fs::{normalize_slashes, ProjectFs};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;
use zip::write::SimpleFileOptions;

use salp_export::write_zip_entries;

const MAX_PACK_FOLDER_LEN: usize = 10;
const TEMPLATE_VERSION: [u32; 3] = [1, 0, 0];

#[derive(Debug, Error, Diagnostic)]
pub enum WorldArchiveError {
    #[error("world `{name}` has no level.dat and cannot be exported as a world archive")]
    #[diagnostic(
        code(salp::world_archive::missing_level_dat),
        help("export a Minecraft world folder, or create one with Salp before packaging it")
    )]
    MissingLevelDat { name: String },

    #[error("{message}")]
    #[diagnostic(code(salp::world_archive::invalid))]
    Invalid { message: String },
}

/// Backward-compatible error name for world-template exports.
pub type MctemplateError = WorldArchiveError;

impl WorldArchiveError {
    fn invalid(message: impl Into<String>) -> Self {
        Self::Invalid {
            message: message.into(),
        }
    }
}

/// Project metadata copied into a generated world-template manifest and lang file.
#[derive(Debug, Clone)]
pub struct MctemplateMetadata {
    pub project_name: String,
    pub description: Option<String>,
    pub authors: Vec<String>,
    pub target_version: Option<String>,
    /// World directory name. Template UUIDs stay stable for the same project and world.
    pub world_name: String,
    /// Version of a generated template manifest. `None` for exports that are
    /// versioned afterwards.
    pub version: Option<[u32; 3]>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorldArchive {
    pub bytes: Vec<u8>,
    pub behavior_packs: Vec<String>,
    pub resource_packs: Vec<String>,
}

/// Backward-compatible result name for world-template exports.
pub type MctemplateArchive = WorldArchive;

/// A world archive's entries before zipping, for exports that publish them in one pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorldArchiveFiles {
    pub files: BTreeMap<String, Vec<u8>>,
    pub behavior_packs: Vec<String>,
    pub resource_packs: Vec<String>,
}

/// Zip options of world archives: fixed times and permissions keep them reproducible.
pub fn world_zip_options() -> SimpleFileOptions {
    SimpleFileOptions::default()
        .last_modified_time(zip::DateTime::default())
        .unix_permissions(0o644)
}

struct PreparedWorldArchive<'a> {
    world: BTreeMap<String, Vec<u8>>,
    embedded: Vec<(String, &'a [u8])>,
    behavior_packs: Vec<String>,
    resource_packs: Vec<String>,
}

impl PreparedWorldArchive<'_> {
    fn zip(self) -> Result<WorldArchive, WorldArchiveError> {
        let mut entries = Vec::with_capacity(self.world.len() + self.embedded.len());
        entries.extend(
            self.world
                .iter()
                .map(|(path, bytes)| (path.as_str(), bytes.as_slice())),
        );
        entries.extend(
            self.embedded
                .iter()
                .map(|(path, bytes)| (path.as_str(), *bytes)),
        );
        entries.order_by_key(|(left, _)| *left);
        debug_assert!(
            entries.windows(2).all(|pair| pair[0].0 < pair[1].0),
            "world archive entries must be unique and sorted"
        );
        let bytes = write_zip_entries(&entries, world_zip_options())
            .map_err(|error| WorldArchiveError::invalid(error.to_string()))?;
        Ok(WorldArchive {
            bytes,
            behavior_packs: self.behavior_packs,
            resource_packs: self.resource_packs,
        })
    }

    fn into_files(mut self) -> WorldArchiveFiles {
        for (path, bytes) in self.embedded {
            self.world.insert(path, bytes.to_vec());
        }
        WorldArchiveFiles {
            files: self.world,
            behavior_packs: self.behavior_packs,
            resource_packs: self.resource_packs,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PackKind {
    Behavior,
    Resource,
}

impl PackKind {
    fn container(self) -> &'static str {
        match self {
            Self::Behavior => "behavior_packs",
            Self::Resource => "resource_packs",
        }
    }

    fn list_file(self) -> &'static str {
        match self {
            Self::Behavior => "world_behavior_packs.json",
            Self::Resource => "world_resource_packs.json",
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::Behavior => "behaviorPack",
            Self::Resource => "resourcePack",
        }
    }

    fn fallback_folder(self) -> String {
        salp_bedrock_data::default_pack_folder(self.id())
            .expect("every pack type has a default folder")
            .to_owned()
    }
}

struct BuiltPack<'a> {
    kind: PackKind,
    folder: &'a str,
    uuid: String,
    version: [u32; 3],
}

/// Read every file under `root` into archive-relative paths.
pub async fn read_project_tree(
    fs: &(impl ProjectFs + ?Sized),
    root: &Utf8Path,
) -> Result<BTreeMap<String, Vec<u8>>, WorldArchiveError> {
    let mut files = BTreeMap::new();
    let paths = fs.walk_files(root).await.map_err(|error| {
        WorldArchiveError::invalid(format!("failed to read `{}`: {error}", root.as_str()))
    })?;
    for path in paths {
        let relative = path.strip_prefix(root).unwrap_or(path.as_path()).as_str();
        let relative = normalize_slashes(relative);
        if relative.is_empty() {
            continue;
        }
        if !is_safe_relative(&relative) {
            return Err(WorldArchiveError::invalid(format!(
                "archive contains unsafe path `{relative}`"
            )));
        }
        let bytes = fs.read(&path).await.map_err(|error| {
            WorldArchiveError::invalid(format!("failed to read `{relative}`: {error}"))
        })?;
        files.insert(relative, bytes);
    }
    Ok(files)
}

/// Read a native world directory, rejecting links that escape `root`.
#[cfg(not(target_arch = "wasm32"))]
pub fn read_native_tree(root: &Path) -> Result<BTreeMap<String, Vec<u8>>, WorldArchiveError> {
    let root = root.canonicalize().map_err(|error| {
        WorldArchiveError::invalid(format!("failed to read `{}`: {error}", root.display()))
    })?;
    if !root.is_dir() {
        return Err(WorldArchiveError::invalid(format!(
            "`{}` is not a directory",
            root.display()
        )));
    }
    let mut files = BTreeMap::new();
    visit_native(&root, &root, &mut files)?;
    Ok(files)
}

#[cfg(not(target_arch = "wasm32"))]
fn visit_native(
    root: &Path,
    dir: &Path,
    files: &mut BTreeMap<String, Vec<u8>>,
) -> Result<(), WorldArchiveError> {
    let entries = std::fs::read_dir(dir).map_err(|error| {
        WorldArchiveError::invalid(format!("failed to read `{}`: {error}", dir.display()))
    })?;
    for entry in entries {
        let entry = entry.map_err(|error| {
            WorldArchiveError::invalid(format!("failed to read `{}`: {error}", dir.display()))
        })?;
        let path = entry.path();
        let file_type = entry.file_type().map_err(|error| {
            WorldArchiveError::invalid(format!("failed to read `{}`: {error}", path.display()))
        })?;
        if file_type.is_symlink() {
            let target = std::fs::canonicalize(&path).map_err(|error| {
                WorldArchiveError::invalid(format!("failed to read `{}`: {error}", path.display()))
            })?;
            if !target.starts_with(root) {
                return Err(WorldArchiveError::invalid(format!(
                    "archive contains unsafe path `{}`",
                    path.display()
                )));
            }
            if target.is_dir() {
                continue;
            }
        } else if file_type.is_dir() {
            visit_native(root, &path, files)?;
            continue;
        }
        let relative = archive_relative(root, &path)?;
        let bytes = std::fs::read(&path).map_err(|error| {
            WorldArchiveError::invalid(format!("failed to read `{relative}`: {error}"))
        })?;
        files.insert(relative, bytes);
    }
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
fn archive_relative(root: &Path, path: &Path) -> Result<String, WorldArchiveError> {
    let relative = path.strip_prefix(root).map_err(|_| {
        WorldArchiveError::invalid(format!("archive contains unsafe path `{}`", path.display()))
    })?;
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(part) => {
                let part = part.to_str().ok_or_else(|| {
                    WorldArchiveError::invalid(format!(
                        "path is not valid UTF-8: {}",
                        path.display()
                    ))
                })?;
                if !is_safe_name(part) {
                    return Err(WorldArchiveError::invalid(format!(
                        "archive contains unsafe path `{part}`"
                    )));
                }
                parts.push(part);
            }
            _ => {
                return Err(WorldArchiveError::invalid(format!(
                    "archive contains unsafe path `{}`",
                    path.display()
                )))
            }
        }
    }
    if parts.is_empty() {
        return Err(WorldArchiveError::invalid(
            "archive contains an empty path".to_owned(),
        ));
    }
    Ok(parts.join("/"))
}

/// Package a playable world with the built behavior and resource packs.
///
/// Source world data is preserved, including any existing manifest or text files.
/// Unlike a template export, this does not generate template metadata.
pub fn create_mcworld(
    world_files: BTreeMap<String, Vec<u8>>,
    built_files: &BTreeMap<String, Vec<u8>>,
    world_name: &str,
) -> Result<WorldArchive, WorldArchiveError> {
    prepare_world_archive(world_files, built_files, world_name, None)?.zip()
}

/// [`create_mcworld`]'s entries, unzipped.
pub fn mcworld_files(
    world_files: BTreeMap<String, Vec<u8>>,
    built_files: &BTreeMap<String, impl AsRef<[u8]>>,
    world_name: &str,
) -> Result<WorldArchiveFiles, WorldArchiveError> {
    Ok(prepare_world_archive(world_files, built_files, world_name, None)?.into_files())
}

/// Package a world template with built packs and template metadata.
pub fn create_mctemplate(
    world_files: BTreeMap<String, Vec<u8>>,
    built_files: &BTreeMap<String, Vec<u8>>,
    metadata: &MctemplateMetadata,
) -> Result<MctemplateArchive, MctemplateError> {
    prepare_world_archive(
        world_files,
        built_files,
        &metadata.world_name,
        Some(metadata),
    )?
    .zip()
}

/// [`create_mctemplate`]'s entries, unzipped.
pub fn mctemplate_files(
    world_files: BTreeMap<String, Vec<u8>>,
    built_files: &BTreeMap<String, impl AsRef<[u8]>>,
    metadata: &MctemplateMetadata,
) -> Result<WorldArchiveFiles, MctemplateError> {
    Ok(prepare_world_archive(
        world_files,
        built_files,
        &metadata.world_name,
        Some(metadata),
    )?
    .into_files())
}

fn prepare_world_archive<'a>(
    world_files: BTreeMap<String, Vec<u8>>,
    built_files: &'a BTreeMap<String, impl AsRef<[u8]>>,
    world_name: &str,
    template: Option<&MctemplateMetadata>,
) -> Result<PreparedWorldArchive<'a>, WorldArchiveError> {
    if template.is_some_and(|metadata| metadata.project_name.trim().is_empty()) {
        return Err(WorldArchiveError::invalid(
            "project name is required to export an .mctemplate".to_owned(),
        ));
    }
    if world_name.trim().is_empty() {
        return Err(WorldArchiveError::invalid(
            "world name is required to export a world archive".to_owned(),
        ));
    }
    if !world_files.contains_key("level.dat") {
        return Err(WorldArchiveError::MissingLevelDat {
            name: world_name.to_owned(),
        });
    }
    for path in world_files.keys().chain(built_files.keys()) {
        if !is_safe_relative(path) {
            return Err(WorldArchiveError::invalid(format!(
                "archive contains unsafe path `{path}`"
            )));
        }
    }

    let packs = discover_packs(built_files)?;
    let mut files = world_files;
    salp_export::prepare_world_copy(&mut files)
        .map_err(|error| WorldArchiveError::invalid(error.to_string()))?;
    let mut embedded = Vec::new();
    let behavior_packs = embed_packs(
        &mut files,
        built_files,
        &packs,
        PackKind::Behavior,
        &mut embedded,
    )?;
    let resource_packs = embed_packs(
        &mut files,
        built_files,
        &packs,
        PackKind::Resource,
        &mut embedded,
    )?;
    if let Some(metadata) = template {
        ensure_manifest(&mut files, metadata);
        ensure_texts(&mut files, metadata)?;
    }

    Ok(PreparedWorldArchive {
        world: files,
        embedded,
        behavior_packs,
        resource_packs,
    })
}

fn prefix_range(prefix: &str) -> (String, String) {
    // In ASCII `'/'` (0x2f) is immediately followed by `'0'` (0x30), so all
    // keys beginning with `"{prefix}/"` fall strictly in `"{prefix}/".."{prefix}0"`.
    (format!("{prefix}/"), format!("{prefix}0"))
}

fn discover_packs(
    built_files: &BTreeMap<String, impl AsRef<[u8]>>,
) -> Result<Vec<BuiltPack<'_>>, WorldArchiveError> {
    let mut manifests = Vec::new();
    for (path, bytes) in built_files {
        if let Some(folder) = path.strip_suffix("/manifest.json") {
            if !folder.contains('/') && is_safe_name(folder) {
                manifests.push((folder, path.as_str(), bytes.as_ref()));
            }
        }
    }
    // Sort by pack folder name (`"BP-x/manifest.json"` precedes `"BP/manifest.json"`
    // in key order because `'-' < '/'`, whereas `"BP" < "BP-x"`).
    manifests.order_by_key(|(left, _, _)| *left);

    let mut packs = Vec::with_capacity(manifests.len());
    let mut seen_uuids = BTreeSet::new();
    for (folder, manifest_path, bytes) in manifests {
        let Some(kind) = classify_manifest(bytes)? else {
            continue;
        };
        let (uuid, version) = manifest_identity(bytes, manifest_path)?;
        if !seen_uuids.insert(uuid.clone()) {
            return Err(WorldArchiveError::invalid(format!(
                "build output contains two packs with header UUID `{uuid}`"
            )));
        }
        packs.push(BuiltPack {
            kind,
            folder,
            uuid,
            version,
        });
    }
    Ok(packs)
}

fn embed_packs<'a>(
    files: &mut BTreeMap<String, Vec<u8>>,
    built_files: &'a BTreeMap<String, impl AsRef<[u8]>>,
    packs: &[BuiltPack<'a>],
    kind: PackKind,
    embedded_files: &mut Vec<(String, &'a [u8])>,
) -> Result<Vec<String>, WorldArchiveError> {
    let selected: Vec<&BuiltPack<'a>> = packs.iter().filter(|pack| pack.kind == kind).collect();
    if selected.is_empty() {
        return Ok(Vec::new());
    }
    let uuids: BTreeSet<&str> = selected.iter().map(|pack| pack.uuid.as_str()).collect();
    let mut kept_folders = BTreeSet::new();
    for (folder, uuid) in indexed_pack_dirs(files, kind.container()) {
        if uuid.as_deref().is_some_and(|uuid| uuids.contains(uuid)) {
            let path = format!("{}/{}", kind.container(), folder);
            remove_children(files, &path);
            // The archive may contain both the folder's children and a
            // regular file with the same name. Only replace the children.
            if !files.contains_key(&path) {
                continue;
            }
        }
        kept_folders.insert(folder.to_ascii_lowercase());
    }

    let mut folders = Vec::with_capacity(selected.len());
    let mut embedded = Vec::with_capacity(selected.len());
    for pack in &selected {
        let folder = allocate_folder(pack.folder, kind, &mut kept_folders)?;
        let container = format!("{}/{folder}", kind.container());
        remove_children(files, &container);
        let (start, end) = prefix_range(pack.folder);
        let skip = start.len();
        for (path, bytes) in built_files.range(start..end) {
            let relative = &path[skip..];
            embedded_files.push((format!("{container}/{relative}"), bytes.as_ref()));
        }
        folders.push(folder);
        embedded.push((pack.uuid.as_str(), pack.version));
    }
    let list = merge_pack_list(files.get(kind.list_file()).map(Vec::as_slice), &embedded)?;
    files.insert(kind.list_file().to_owned(), list);
    Ok(folders)
}

fn indexed_pack_dirs(
    files: &BTreeMap<String, Vec<u8>>,
    container: &str,
) -> Vec<(String, Option<String>)> {
    let (start, end) = prefix_range(container);
    let skip = start.len();
    let mut folders = BTreeMap::<String, Option<String>>::new();
    for (path, _) in files.range(start..end) {
        let rest = &path[skip..];
        // A regular file also occupies a name in the pack container.
        let folder = rest.split('/').next().unwrap();
        if is_safe_name(folder) {
            folders.entry(folder.to_owned()).or_default();
        }
    }
    for (folder, uuid) in &mut folders {
        let manifest = format!("{container}/{folder}/manifest.json");
        if let Some(bytes) = files.get(&manifest) {
            *uuid = manifest_identity(bytes, &manifest).ok().map(|(id, _)| id);
        }
    }
    folders.into_iter().collect()
}

fn merge_pack_list(
    existing: Option<&[u8]>,
    packs: &[(&str, [u32; 3])],
) -> Result<Vec<u8>, WorldArchiveError> {
    let mut kept = Vec::new();
    if let Some(bytes) = existing {
        if !bytes.is_empty() {
            let value = parse_manifest(bytes).map_err(|error| {
                WorldArchiveError::invalid(format!("world pack list is not valid JSON: {error}"))
            })?;
            let entries = value.as_array().ok_or_else(|| {
                WorldArchiveError::invalid("world pack list must be a JSON array".to_owned())
            })?;
            let ids: BTreeSet<&str> = packs.iter().map(|(uuid, _)| *uuid).collect();
            for entry in entries {
                // Packs have their UUID in lowercase, a world may not.
                let id = entry
                    .get("pack_id")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|id| Uuid::parse_str(id).ok());
                if !id.is_some_and(|id| ids.contains(id.to_string().as_str())) {
                    kept.push(entry.clone());
                }
            }
        }
    }
    for (uuid, version) in packs {
        kept.push(serde_json::json!({
            "pack_id": uuid,
            "version": version,
        }));
    }
    let mut bytes = serde_json::to_vec_pretty(&kept)
        .map_err(|error| WorldArchiveError::invalid(error.to_string()))?;
    bytes.push(b'\n');
    Ok(bytes)
}

fn ensure_manifest(files: &mut BTreeMap<String, Vec<u8>>, metadata: &MctemplateMetadata) {
    if files
        .get("manifest.json")
        .is_some_and(|bytes| is_world_template_manifest(bytes))
    {
        return;
    }
    let header_uuid = stable_uuid(&metadata.project_name, &metadata.world_name, "header");
    let module_uuid = stable_uuid(&metadata.project_name, &metadata.world_name, "module");
    let version = metadata.version.unwrap_or(TEMPLATE_VERSION);
    let mut manifest = serde_json::json!({
        "format_version": 2,
        "header": {
            "name": "pack.name",
            "description": "pack.description",
            "uuid": header_uuid,
            "version": version,
            "lock_template_options": true,
            "base_game_version": base_game_version(metadata.target_version.as_deref()),
        },
        "modules": [{
            "type": "world_template",
            "uuid": module_uuid,
            "version": version,
        }],
    });
    let authors: Vec<&str> = metadata
        .authors
        .iter()
        .map(String::as_str)
        .filter(|name| !name.trim().is_empty())
        .collect();
    if !authors.is_empty() {
        manifest["metadata"] = serde_json::json!({ "authors": authors });
    }
    if let Ok(mut bytes) = serde_json::to_vec_pretty(&manifest) {
        bytes.push(b'\n');
        files.insert("manifest.json".to_owned(), bytes);
    }
}

fn ensure_texts(
    files: &mut BTreeMap<String, Vec<u8>>,
    metadata: &MctemplateMetadata,
) -> Result<(), WorldArchiveError> {
    let title = world_title(files, &metadata.world_name);
    let description = metadata
        .description
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("World template for {}", metadata.project_name.trim()));
    let lang_path = "texts/en_US.lang";
    let mut lang = match files.get(lang_path) {
        Some(bytes) => std::str::from_utf8(bytes)
            .map_err(|error| {
                WorldArchiveError::invalid(format!("`{lang_path}` is not UTF-8: {error}"))
            })?
            .to_owned(),
        None => String::new(),
    };
    let mut changed = false;
    if !lang_defines(&lang, "pack.name") {
        append_lang(&mut lang, "pack.name", &title);
        changed = true;
    }
    if !lang_defines(&lang, "pack.description") {
        append_lang(&mut lang, "pack.description", &description);
        changed = true;
    }
    if changed || !files.contains_key(lang_path) {
        if !lang.ends_with('\n') {
            lang.push('\n');
        }
        files.insert(lang_path.to_owned(), lang.into_bytes());
    }

    let languages_path = "texts/languages.json";
    let mut languages = match files.get(languages_path) {
        Some(bytes) => parse_languages(bytes).map_err(|error| {
            WorldArchiveError::invalid(format!(
                "`{languages_path}` is not a list of languages: {error}"
            ))
        })?,
        None => Vec::new(),
    };
    if !languages.iter().any(|language| language == "en_US") {
        languages.insert(0, "en_US".to_owned());
        if let Ok(mut bytes) = serde_json::to_vec_pretty(&languages) {
            bytes.push(b'\n');
            files.insert(languages_path.to_owned(), bytes);
        }
    }
    Ok(())
}

fn is_world_template_manifest(bytes: &[u8]) -> bool {
    let Ok(value) = parse_manifest(bytes) else {
        return false;
    };
    value
        .get("modules")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|modules| {
            modules.iter().any(|module| {
                module.get("type").and_then(serde_json::Value::as_str) == Some("world_template")
            })
        })
}

fn classify_manifest(bytes: &[u8]) -> Result<Option<PackKind>, WorldArchiveError> {
    let value = parse_manifest(bytes).map_err(WorldArchiveError::invalid)?;
    let Some(modules) = value.get("modules").and_then(serde_json::Value::as_array) else {
        return Ok(None);
    };
    Ok(
        match salp_protocol::ScaffoldPackType::from_module_types(
            modules
                .iter()
                .filter_map(|module| module.get("type")?.as_str()),
        ) {
            Some(salp_protocol::ScaffoldPackType::BehaviorPack) => Some(PackKind::Behavior),
            Some(salp_protocol::ScaffoldPackType::ResourcePack) => Some(PackKind::Resource),
            _ => None,
        },
    )
}

fn manifest_identity(bytes: &[u8], path: &str) -> Result<(String, [u32; 3]), WorldArchiveError> {
    let value = parse_manifest(bytes).map_err(|error| {
        WorldArchiveError::invalid(format!("`{path}` is not a valid manifest: {error}"))
    })?;
    let header = value
        .get("header")
        .ok_or_else(|| WorldArchiveError::invalid(format!("`{path}` is missing a header")))?;
    let uuid = header
        .get("uuid")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| WorldArchiveError::invalid(format!("`{path}` is missing header.uuid")))?;
    let uuid = Uuid::parse_str(uuid)
        .map_err(|error| {
            WorldArchiveError::invalid(format!("`{path}` has an invalid header.uuid: {error}"))
        })?
        .to_string();
    let version = header
        .get("version")
        .ok_or_else(|| WorldArchiveError::invalid(format!("`{path}` is missing header.version")))?;
    Ok((uuid, parse_version(version, path)?))
}

pub(crate) fn parse_version(
    value: &serde_json::Value,
    path: &str,
) -> Result<[u32; 3], WorldArchiveError> {
    let invalid = || {
        WorldArchiveError::invalid(format!(
            "`{path}` header.version must be [major, minor, patch] or a major.minor.patch string"
        ))
    };
    match value {
        serde_json::Value::Array(items) if items.len() == 3 => {
            let mut version = [0; 3];
            for (index, item) in items.iter().enumerate() {
                version[index] = json_u32(item).ok_or_else(invalid)?;
            }
            Ok(version)
        }
        serde_json::Value::String(text) => {
            let mut parts = text.split('.');
            let major = parts.next().and_then(|part| part.parse::<u32>().ok());
            let minor = parts.next().and_then(|part| part.parse::<u32>().ok());
            let patch = parts.next().unwrap_or("0").parse::<u32>().ok();
            match (major, minor, patch) {
                (Some(major), Some(minor), Some(patch)) if parts.next().is_none() => {
                    Ok([major, minor, patch])
                }
                _ => Err(invalid()),
            }
        }
        _ => Err(invalid()),
    }
}

fn json_u32(value: &serde_json::Value) -> Option<u32> {
    value
        .as_u64()
        .and_then(|number| u32::try_from(number).ok())
        .or_else(|| {
            value.as_f64().and_then(|number| {
                if number.fract() == 0.0 && (0.0..=u32::MAX as f64).contains(&number) {
                    Some(number as u32)
                } else {
                    None
                }
            })
        })
}

pub(crate) fn parse_manifest(bytes: &[u8]) -> Result<serde_json::Value, String> {
    salp_export::parse_manifest_value(bytes)
}

fn base_game_version(target: Option<&str>) -> serde_json::Value {
    let Some(target) = target.map(str::trim).filter(|text| !text.is_empty()) else {
        return serde_json::Value::String("*".to_owned());
    };
    if target == "*" {
        return serde_json::Value::String("*".to_owned());
    }
    let mut parts = target.split('.');
    let major = parts.next().and_then(|part| part.parse::<u32>().ok());
    let minor = parts.next().and_then(|part| part.parse::<u32>().ok());
    let patch = parts
        .next()
        .and_then(|part| part.parse::<u32>().ok())
        .unwrap_or(0);
    match (major, minor) {
        (Some(major), Some(minor)) if parts.next().is_none() => {
            serde_json::json!([major, minor, patch])
        }
        _ => serde_json::Value::String("*".to_owned()),
    }
}

fn stable_uuid(project: &str, world: &str, role: &str) -> String {
    let digest = Sha256::digest(format!("salp.mctemplate\0{project}\0{world}\0{role}").as_bytes());
    let mut bytes = [0_u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes).to_string()
}

fn world_title(files: &BTreeMap<String, Vec<u8>>, fallback: &str) -> String {
    let Some(bytes) = files.get("levelname.txt") else {
        return fallback.to_owned();
    };
    let Ok(text) = std::str::from_utf8(bytes) else {
        return fallback.to_owned();
    };
    let line = text
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .trim_matches('\u{feff}')
        .trim_matches('\0')
        .trim();
    if line.is_empty() {
        fallback.to_owned()
    } else {
        line.to_owned()
    }
}

pub(crate) fn parse_languages(bytes: &[u8]) -> Result<Vec<String>, String> {
    serde_json::from_value(parse_manifest(bytes)?).map_err(|error| error.to_string())
}

pub(crate) fn lang_defines(source: &str, key: &str) -> bool {
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    source.lines().any(|line| {
        line.trim_ascii_start()
            .strip_prefix(key)
            .is_some_and(|rest| rest.trim_ascii_start().starts_with('='))
    })
}

fn append_lang(source: &mut String, key: &str, value: &str) {
    if !source.is_empty() && !source.ends_with('\n') {
        source.push('\n');
    }
    source.push_str(key);
    source.push('=');
    source.push_str(&sanitize_lang(value));
    source.push('\n');
}

fn sanitize_lang(value: &str) -> String {
    let mut out = String::new();
    for character in value.chars() {
        if character == '\n' || character == '\r' {
            out.push(' ');
        } else {
            out.push(character);
        }
        if out.len() >= 200 {
            break;
        }
    }
    out.trim().to_owned()
}

/// A folder name that is not in `used`, which has names in lowercase: Windows and
/// macOS take `bp` and `BP` for one folder.
fn allocate_folder(
    preferred: &str,
    kind: PackKind,
    used: &mut BTreeSet<String>,
) -> Result<String, WorldArchiveError> {
    let sanitized = sanitize_folder(preferred);
    let base = if sanitized.is_empty() {
        kind.fallback_folder()
    } else {
        take_max_bytes(&sanitized, MAX_PACK_FOLDER_LEN)
    };
    let base = if base.is_empty() {
        kind.fallback_folder()
    } else {
        base
    };
    if used.insert(base.to_ascii_lowercase()) {
        return Ok(base);
    }
    // Growing suffixes can repeat an earlier candidate after truncation.
    for index in 2..10_u64.pow(MAX_PACK_FOLDER_LEN as u32) {
        let suffix = index.to_string();
        let stem = take_max_bytes(&base, MAX_PACK_FOLDER_LEN - suffix.len());
        let candidate = format!("{stem}{suffix}");
        if used.insert(candidate.to_ascii_lowercase()) {
            return Ok(candidate);
        }
    }
    Err(WorldArchiveError::invalid(format!(
        "no free pack folder for `{preferred}`"
    )))
}

fn sanitize_folder(name: &str) -> String {
    name.chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || *character == '_' || *character == '-'
        })
        .collect()
}

fn take_max_bytes(name: &str, max: usize) -> String {
    let mut out = String::new();
    for character in name.chars() {
        if out.len() + character.len_utf8() > max {
            break;
        }
        out.push(character);
    }
    out
}

fn remove_children(files: &mut BTreeMap<String, Vec<u8>>, prefix: &str) {
    let (start, end) = prefix_range(prefix);
    let keys: Vec<String> = files
        .range(start..end)
        .map(|(path, _)| path.clone())
        .collect();
    for key in keys {
        files.remove(&key);
    }
}

fn is_safe_relative(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.contains('\\')
        && path.split('/').all(is_safe_name)
}

fn is_safe_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['\\', '/', ':', '\0'])
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_export::extract_zip_entries;

    #[test]
    fn embedded_pack_avoids_a_regular_file_in_the_container() {
        let mut existing = world();
        existing.insert("behavior_packs/BP".into(), b"keep".to_vec());
        let files = entries(&create_mcworld(existing, &built(), "western").unwrap());
        assert_eq!(files.get("behavior_packs/BP").unwrap(), b"keep");
        assert!(files.contains_key("behavior_packs/BP2/manifest.json"));
    }

    #[test]
    fn embedded_pack_keeps_a_regular_file_when_replacing_a_matching_pack() {
        let mut existing = world();
        let build = built();
        existing.insert("behavior_packs/BP".into(), b"keep".to_vec());
        existing.insert(
            "behavior_packs/BP/manifest.json".into(),
            build["BP/manifest.json"].clone(),
        );
        let files = entries(&create_mcworld(existing, &build, "western").unwrap());
        assert_eq!(files.get("behavior_packs/BP").unwrap(), b"keep");
        assert!(files.contains_key("behavior_packs/BP2/manifest.json"));
        assert!(!files.contains_key("behavior_packs/BP/manifest.json"));
    }

    #[test]
    fn pack_folder_search_handles_repeated_truncated_candidates() {
        let mut used = (10..=19).map(|i| format!("abcdefgh{i}")).collect();
        assert_eq!(
            allocate_folder("abcdefgh10", PackKind::Behavior, &mut used).unwrap(),
            "abcdefgh20"
        );
    }

    #[test]
    fn pack_folder_suffixes_remain_unique_after_a_thousand_collisions() {
        let mut used = BTreeSet::from(["bp".to_owned()]);
        used.extend((2..=1001).map(|i| format!("bp{i}")));
        assert_eq!(
            allocate_folder("BP", PackKind::Behavior, &mut used).unwrap(),
            "BP1002"
        );
    }

    fn metadata() -> MctemplateMetadata {
        MctemplateMetadata {
            project_name: "Demo".into(),
            description: Some("Howdy partner".into()),
            authors: vec!["Ada".into()],
            target_version: Some("1.21.50".into()),
            world_name: "western".into(),
            version: None,
        }
    }

    fn manifest(module_type: &str, uuid: &str, version: serde_json::Value) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "format_version": 2,
            "header": {
                "name": "Pack",
                "description": "Pack",
                "uuid": uuid,
                "version": version,
                "min_engine_version": [1, 21, 0]
            },
            "modules": [{
                "type": module_type,
                "uuid": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                "version": [1, 0, 0]
            }]
        }))
        .unwrap()
    }

    fn world() -> BTreeMap<String, Vec<u8>> {
        BTreeMap::from([
            ("level.dat".into(), b"level".to_vec()),
            ("levelname.txt".into(), b"Western World\n".to_vec()),
            ("db/CURRENT".into(), b"MANIFEST-000004\n".to_vec()),
        ])
    }

    fn built() -> BTreeMap<String, Vec<u8>> {
        BTreeMap::from([
            (
                "BP/manifest.json".into(),
                manifest(
                    "data",
                    "11111111-1111-4111-8111-111111111111",
                    serde_json::json!([1, 2, 3]),
                ),
            ),
            ("BP/entities/cow.json".into(), b"{}".to_vec()),
            (
                "RP/manifest.json".into(),
                manifest(
                    "resources",
                    "22222222-2222-4222-8222-222222222222",
                    serde_json::json!("1.4.5"),
                ),
            ),
            ("RP/textures/readme.txt".into(), b"icon".to_vec()),
            (
                "SP/manifest.json".into(),
                manifest(
                    "skin_pack",
                    "33333333-3333-4333-8333-333333333333",
                    serde_json::json!([1, 0, 0]),
                ),
            ),
        ])
    }

    fn entries(archive: &WorldArchive) -> BTreeMap<String, Vec<u8>> {
        extract_zip_entries(&archive.bytes)
            .unwrap()
            .into_iter()
            .map(|(path, bytes)| (path.to_string(), bytes))
            .collect()
    }

    #[test]
    fn packages_world_contents_with_activated_packs() {
        let archive = create_mctemplate(world(), &built(), &metadata()).unwrap();
        assert_eq!(archive.behavior_packs, vec!["BP".to_owned()]);
        assert_eq!(archive.resource_packs, vec!["RP".to_owned()]);
        let files = entries(&archive);

        assert_eq!(files.get("level.dat").unwrap(), b"level");
        assert_eq!(files.get("db/CURRENT").unwrap(), b"MANIFEST-000004\n");
        assert!(files.contains_key("behavior_packs/BP/entities/cow.json"));
        assert!(files.contains_key("resource_packs/RP/textures/readme.txt"));
        assert!(!files
            .keys()
            .any(|path| path.starts_with("SP/") || path.contains("/SP/")));
        assert!(!files.keys().any(|path| path.starts_with("western/")));

        let manifest: serde_json::Value =
            serde_json::from_slice(files.get("manifest.json").unwrap()).unwrap();
        assert_eq!(manifest["format_version"], 2);
        assert_eq!(manifest["modules"][0]["type"], "world_template");
        assert_eq!(manifest["header"]["lock_template_options"], true);
        assert_eq!(
            manifest["header"]["base_game_version"],
            serde_json::json!([1, 21, 50])
        );
        assert_eq!(manifest["metadata"]["authors"][0], "Ada");
        assert_ne!(manifest["header"]["uuid"], manifest["modules"][0]["uuid"]);

        let lang = std::str::from_utf8(files.get("texts/en_US.lang").unwrap()).unwrap();
        assert!(lang.contains("pack.name=Western World"));
        assert!(lang.contains("pack.description=Howdy partner"));
        let languages: Vec<String> =
            serde_json::from_slice(files.get("texts/languages.json").unwrap()).unwrap();
        assert_eq!(languages, vec!["en_US".to_owned()]);

        let behavior: serde_json::Value =
            serde_json::from_slice(files.get("world_behavior_packs.json").unwrap()).unwrap();
        assert_eq!(
            behavior[0]["pack_id"],
            "11111111-1111-4111-8111-111111111111"
        );
        assert_eq!(behavior[0]["version"], serde_json::json!([1, 2, 3]));
        let resource: serde_json::Value =
            serde_json::from_slice(files.get("world_resource_packs.json").unwrap()).unwrap();
        assert_eq!(
            resource[0]["pack_id"],
            "22222222-2222-4222-8222-222222222222"
        );
        assert_eq!(resource[0]["version"], serde_json::json!([1, 4, 5]));
    }

    #[test]
    fn packages_mcworld_with_built_packs_without_generating_template_metadata() {
        let archive = create_mcworld(world(), &built(), "western").unwrap();
        assert_eq!(
            archive,
            create_mcworld(world(), &built(), "western").unwrap()
        );
        assert_eq!(archive.behavior_packs, ["BP"]);
        assert_eq!(archive.resource_packs, ["RP"]);
        let files = entries(&archive);
        for (path, bytes) in world() {
            assert_eq!(files.get(&path), Some(&bytes));
        }
        assert!(files.contains_key("behavior_packs/BP/entities/cow.json"));
        assert!(files.contains_key("resource_packs/RP/textures/readme.txt"));
        assert!(!files.contains_key("manifest.json"));
        assert!(!files.keys().any(|path| path.starts_with("texts/")));
        assert!(!files.keys().any(|path| path.starts_with("western/")));
        for (path, uuid, version) in [
            (
                "world_behavior_packs.json",
                "11111111-1111-4111-8111-111111111111",
                [1, 2, 3],
            ),
            (
                "world_resource_packs.json",
                "22222222-2222-4222-8222-222222222222",
                [1, 4, 5],
            ),
        ] {
            let list: serde_json::Value = serde_json::from_slice(&files[path]).unwrap();
            assert_eq!(
                list,
                serde_json::json!([{"pack_id": uuid, "version": version}])
            );
        }
    }

    #[test]
    fn mcworld_preserves_existing_world_metadata_and_binary_data() {
        let mut source = world();
        source.insert("manifest.json".into(), b"existing world metadata".to_vec());
        source.insert("texts/en_US.lang".into(), b"pack.name=Existing\n".to_vec());
        source.insert("texts/languages.json".into(), br#"["de_DE"]"#.to_vec());
        source.insert("db/000001.ldb".into(), vec![0, 255, 128, 10, 0]);
        source.insert("world_icon.jpeg".into(), vec![255, 216, 255, 0]);
        let files = entries(&create_mcworld(source.clone(), &built(), "western").unwrap());
        for (path, bytes) in &source {
            assert_eq!(files.get(path), Some(bytes), "preserve {path}");
        }
        let files = entries(&create_mcworld(source.clone(), &BTreeMap::new(), "western").unwrap());
        assert_eq!(files, source);
    }

    #[test]
    fn rejects_unsafe_paths_in_world_and_build_inputs_for_both_formats() {
        for path in [
            "../escape",
            "/absolute",
            "db/../escape",
            "db//CURRENT",
            r"db\CURRENT",
            "C:/escape",
            "db/\0",
            "",
        ] {
            let mut world_files = world();
            world_files.insert(path.into(), Vec::new());
            let mut built_files = built();
            built_files.insert(path.into(), Vec::new());
            for result in [
                create_mcworld(world_files.clone(), &built(), "western"),
                create_mctemplate(world_files, &built(), &metadata()),
                create_mcworld(world(), &built_files, "western"),
                create_mctemplate(world(), &built_files, &metadata()),
            ] {
                assert!(
                    matches!(result, Err(WorldArchiveError::Invalid { .. })),
                    "{path:?}"
                );
            }
        }
    }

    #[test]
    fn mcworld_requires_a_named_world_with_level_dat_at_the_root() {
        let error = create_mcworld(BTreeMap::new(), &built(), "western").unwrap_err();
        assert!(matches!(error, WorldArchiveError::MissingLevelDat { name } if name == "western"));
        let nested = BTreeMap::from([("western/level.dat".into(), b"level".to_vec())]);
        assert!(matches!(
            create_mcworld(nested, &built(), "western"),
            Err(WorldArchiveError::MissingLevelDat { .. })
        ));
        assert!(matches!(
            create_mcworld(world(), &built(), "  "),
            Err(WorldArchiveError::Invalid { .. })
        ));
    }

    #[test]
    fn stable_identity_and_preserved_template_manifest() {
        let first = entries(&create_mctemplate(world(), &built(), &metadata()).unwrap());
        let second = entries(&create_mctemplate(world(), &built(), &metadata()).unwrap());
        assert_eq!(first.get("manifest.json"), second.get("manifest.json"));

        let mut existing = world();
        existing.insert(
            "manifest.json".into(),
            br#"{"format_version":2,"header":{"name":"pack.name","uuid":"kept"},"modules":[{"type":"world_template","uuid":"kept-module"}]}"#.to_vec(),
        );
        existing.insert("texts/en_US.lang".into(), b"pack.name=Kept Name\n".to_vec());
        let files = entries(&create_mctemplate(existing, &built(), &metadata()).unwrap());
        let manifest = std::str::from_utf8(files.get("manifest.json").unwrap()).unwrap();
        assert!(manifest.contains("\"uuid\":\"kept\""));
        let lang = std::str::from_utf8(files.get("texts/en_US.lang").unwrap()).unwrap();
        assert!(lang.contains("pack.name=Kept Name"));
        assert!(lang.contains("pack.description=Howdy partner"));
    }

    #[test]
    fn merges_unrelated_world_packs_and_replaces_the_same_uuid() {
        let mut existing = world();
        existing.insert(
            "behavior_packs/Other/manifest.json".into(),
            manifest(
                "data",
                "44444444-4444-4444-8444-444444444444",
                serde_json::json!([9, 0, 0]),
            ),
        );
        existing.insert("behavior_packs/Other/keep.txt".into(), b"keep".to_vec());
        existing.insert(
            "behavior_packs/Old/manifest.json".into(),
            manifest(
                "data",
                "11111111-1111-4111-8111-111111111111",
                serde_json::json!([0, 0, 1]),
            ),
        );
        existing.insert("behavior_packs/Old/stale.txt".into(), b"stale".to_vec());
        existing.insert(
            "behavior_packs/BP/manifest.json".into(),
            manifest(
                "data",
                "55555555-5555-4555-8555-555555555555",
                serde_json::json!([3, 0, 0]),
            ),
        );
        existing.insert(
            "world_behavior_packs.json".into(),
            br#"[{"pack_id":"44444444-4444-4444-8444-444444444444","version":[9,0,0],"subpack":"extra"},{"pack_id":"11111111-1111-4111-8111-111111111111","version":[0,0,1]}]"#.to_vec(),
        );

        for archive in [
            create_mcworld(existing.clone(), &built(), "western").unwrap(),
            create_mctemplate(existing, &built(), &metadata()).unwrap(),
        ] {
            assert_eq!(archive.behavior_packs, vec!["BP2".to_owned()]);
            let files = entries(&archive);
            assert_eq!(files.get("behavior_packs/Other/keep.txt").unwrap(), b"keep");
            assert!(!files.contains_key("behavior_packs/Old/stale.txt"));
            let kept: serde_json::Value =
                serde_json::from_slice(files.get("behavior_packs/BP/manifest.json").unwrap())
                    .unwrap();
            assert_eq!(
                kept["header"]["uuid"],
                "55555555-5555-4555-8555-555555555555"
            );
            assert!(files.contains_key("behavior_packs/BP2/entities/cow.json"));
            let list: serde_json::Value =
                serde_json::from_slice(files.get("world_behavior_packs.json").unwrap()).unwrap();
            // The unrelated entry stays, the replaced UUID is updated, and a folder
            // that was never activated is not added to the list.
            assert_eq!(list.as_array().unwrap().len(), 2);
            assert_eq!(list[0]["subpack"], "extra");
            assert_eq!(list[1]["pack_id"], "11111111-1111-4111-8111-111111111111");
            assert_eq!(list[1]["version"], serde_json::json!([1, 2, 3]));
        }
    }

    #[test]
    fn templates_refuse_texts_that_cannot_be_read() {
        let mut existing = world();
        existing.insert("texts/en_US.lang".into(), b"pack.name=Caf\xe9\n".to_vec());
        let error = create_mctemplate(existing.clone(), &built(), &metadata()).unwrap_err();
        assert!(error.to_string().contains("texts/en_US.lang"), "{error}");
        // A world export doesn't touch it.
        assert!(create_mcworld(existing, &built(), "western").is_ok());
    }

    #[test]
    fn templates_keep_names_behind_a_byte_order_mark_and_commented_languages() {
        let mut existing = world();
        existing.insert(
            "texts/en_US.lang".into(),
            "\u{feff}pack.name=Mine\n".as_bytes().to_vec(),
        );
        existing.insert(
            "texts/languages.json".into(),
            b"[\"de_DE\"] // mine".to_vec(),
        );
        let files = entries(&create_mctemplate(existing, &built(), &metadata()).unwrap());
        assert_eq!(
            std::str::from_utf8(&files["texts/en_US.lang"]).unwrap(),
            "\u{feff}pack.name=Mine\npack.description=Howdy partner\n"
        );
        assert_eq!(
            serde_json::from_slice::<Vec<String>>(&files["texts/languages.json"]).unwrap(),
            ["en_US", "de_DE"]
        );
    }

    #[test]
    fn a_damaged_list_of_languages_fails_the_export() {
        for damaged in ["[\"de_DE\"", "{}", "[1]"] {
            let mut existing = world();
            existing.insert("texts/languages.json".into(), damaged.into());
            let error = create_mctemplate(existing, &built(), &metadata()).unwrap_err();
            assert!(
                error.to_string().contains("texts/languages.json"),
                "{error}"
            );
        }
    }

    #[test]
    fn replaces_an_active_pack_whose_id_is_in_capitals() {
        let id = "aaaaaaaa-1111-4111-8111-111111111111";
        let files = BTreeMap::from([(
            "BP/manifest.json".to_owned(),
            manifest("data", id, serde_json::json!([1, 2, 3])),
        )]);
        let mut existing = world();
        existing.insert(
            "world_behavior_packs.json".into(),
            format!(
                r#"[{{"pack_id":"{}","version":[1,0,0]}}]"#,
                id.to_uppercase()
            )
            .into_bytes(),
        );
        let files = entries(&create_mcworld(existing, &files, "western").unwrap());
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&files["world_behavior_packs.json"])
                .unwrap(),
            serde_json::json!([{ "pack_id": id, "version": [1, 2, 3] }])
        );
    }

    #[test]
    fn pack_folders_differ_in_more_than_case() {
        let mut existing = world();
        existing.insert(
            "behavior_packs/bp/manifest.json".into(),
            manifest(
                "data",
                "55555555-5555-4555-8555-555555555555",
                serde_json::json!([3, 0, 0]),
            ),
        );
        let archive = create_mcworld(existing, &built(), "western").unwrap();
        assert_eq!(archive.behavior_packs, ["BP2"]);
    }

    #[test]
    fn shortens_long_pack_folders_and_rejects_a_world_without_level_dat() {
        let mut files = built();
        let manifest_bytes = files.remove("BP/manifest.json").unwrap();
        let entity = files.remove("BP/entities/cow.json").unwrap();
        files.insert("VeryLongBehavior/manifest.json".into(), manifest_bytes);
        files.insert("VeryLongBehavior/entities/cow.json".into(), entity);
        let archive = create_mctemplate(world(), &files, &metadata()).unwrap();
        assert_eq!(archive.behavior_packs, vec!["VeryLongBe".to_owned()]);
        assert!(archive.behavior_packs[0].len() <= 10);

        let error = create_mctemplate(BTreeMap::new(), &built(), &metadata()).unwrap_err();
        assert!(matches!(error, WorldArchiveError::MissingLevelDat { .. }));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn native_reader_rejects_links_that_leave_the_world() {
        let root = std::env::temp_dir().join(format!(
            "salp-mctemplate-link-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("world")).unwrap();
        std::fs::write(root.join("secret.txt"), b"secret").unwrap();
        std::fs::write(root.join("world/level.dat"), b"level").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("secret.txt"), root.join("world/secret.txt"))
                .unwrap();
            let error = read_native_tree(&root.join("world")).unwrap_err();
            assert!(error.to_string().contains("unsafe"));
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn mctemplate_round_trip_stores_world_db_and_preserves_packs_and_metadata() {
        let mut source = world();
        let ldb_bytes: Vec<u8> = (0..16_384u32)
            .flat_map(|n| n.wrapping_mul(2_654_435_761).to_le_bytes())
            .collect();
        let log_bytes = vec![0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x02, 0x03, 0x04];
        source.insert("db/000001.ldb".into(), ldb_bytes.clone());
        source.insert("db/000002.log".into(), log_bytes.clone());
        source.insert("db/MANIFEST-000004".into(), b"manifest-data".to_vec());
        source.insert(
            "texts/en_US.lang".into(),
            b"pack.name=Custom World\ncustom.key=Kept\n".to_vec(),
        );
        source.insert("texts/languages.json".into(), br#"["de_DE"]"#.to_vec());

        let mut built_files = built();
        built_files.insert(
            "BP/entities/nested/zombie.json".into(),
            br#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:zombie"}}}"#.to_vec(),
        );
        built_files.insert("RP/textures/icon.png".into(), vec![0x89, b'P', b'N', b'G']);

        let expected = mctemplate_files(source.clone(), &built_files, &metadata()).unwrap();
        let archive = create_mctemplate(source.clone(), &built_files, &metadata()).unwrap();
        assert_eq!(archive.behavior_packs, expected.behavior_packs);
        assert_eq!(archive.resource_packs, expected.resource_packs);

        let unpacked = entries(&archive);
        assert_eq!(unpacked, expected.files);
        assert_eq!(unpacked["level.dat"], source["level.dat"]);
        assert_eq!(unpacked["db/000001.ldb"], ldb_bytes);
        assert_eq!(unpacked["db/000002.log"], log_bytes);
        assert_eq!(unpacked["db/MANIFEST-000004"], b"manifest-data");
        assert_eq!(unpacked["db/CURRENT"], b"MANIFEST-000004\n");
        assert_eq!(
            unpacked["behavior_packs/BP/entities/nested/zombie.json"],
            built_files["BP/entities/nested/zombie.json"]
        );
        assert_eq!(
            unpacked["resource_packs/RP/textures/icon.png"],
            built_files["RP/textures/icon.png"]
        );
        let lang = std::str::from_utf8(&unpacked["texts/en_US.lang"]).unwrap();
        assert!(lang.contains("pack.name=Custom World"));
        assert!(lang.contains("custom.key=Kept"));
        assert!(lang.contains("pack.description=Howdy partner"));
        assert_eq!(
            serde_json::from_slice::<Vec<String>>(&unpacked["texts/languages.json"]).unwrap(),
            ["en_US", "de_DE"]
        );
        let manifest: serde_json::Value =
            serde_json::from_slice(&unpacked["manifest.json"]).unwrap();
        assert_eq!(manifest["modules"][0]["type"], "world_template");

        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(&archive.bytes)).unwrap();
        for index in 0..zip.len() {
            let entry = zip.by_index(index).unwrap();
            let name = entry.name().unwrap();
            if name == "db/000001.ldb" || name.ends_with(".png") {
                assert_eq!(
                    entry.compression(),
                    zip::CompressionMethod::Stored,
                    "expected Stored compression for {name}"
                );
            } else if name.starts_with("db/") || name.ends_with(".json") || name.ends_with(".lang")
            {
                assert_eq!(
                    entry.compression(),
                    zip::CompressionMethod::Deflated,
                    "expected Deflated compression for {name}"
                );
            }
        }
    }
}

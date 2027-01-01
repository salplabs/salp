use std::collections::{BTreeMap, BTreeSet};

use camino::{Utf8Path, Utf8PathBuf};
use miette::{miette, Result};
use salp_export::{
    extract_zip_entries_limited, is_windows_device_name, safe_archive_path, validate_entry_paths,
    write_zip, UnpackLimits,
};
use salp_fs::{
    normalize_slashes, project_child, project_path, PathKey, PathMapExt, ProjectFs, ProjectFsExt,
};
use salp_protocol::ScaffoldPackType;
use zip::write::SimpleFileOptions;

/// What an import may unpack, over all archives in archives together.
const MAX_IMPORTED_FILES: usize = 200_000;
const MAX_IMPORTED_BYTES: u64 = 4 << 30;

/// The longest name of a file or folder that file systems take, in bytes.
const MAX_NAME_LENGTH: usize = 255;

/// Create a `.mcaddon` ZIP from files below `source_dir`.
pub async fn create_mcaddon(
    fs: &(impl ProjectFs + ?Sized),
    source_dir: &Utf8Path,
) -> Result<Vec<u8>> {
    write_zip(
        &mcaddon_files(fs, source_dir).await?,
        SimpleFileOptions::default(),
    )
}

/// [`create_mcaddon`]'s entries, unzipped.
pub async fn mcaddon_files(
    fs: &(impl ProjectFs + ?Sized),
    source_dir: &Utf8Path,
) -> Result<BTreeMap<String, Vec<u8>>> {
    let mut files = Vec::new();
    for path in fs
        .walk_files(source_dir)
        .await
        .map_err(|error| miette!("{error}"))?
    {
        let relative = path
            .strip_prefix(source_dir)
            .unwrap_or(path.as_path())
            .as_str();
        let relative = normalize_slashes(relative);
        if !relative.is_empty() {
            files.push((
                relative,
                fs.read(&path).await.map_err(|error| miette!("{error}"))?,
            ));
        }
    }
    Ok(files.into_iter().collect())
}

/// Import a Bedrock pack, world, or bridge project archive beneath `destination`.
///
/// Container archives may contain directories or nested Minecraft archives.
/// Authored project configs are preserved, while packs/worlds without a config
/// receive a minimal project config. Validate the complete import before writing
/// so malformed archives and existing files cannot cause a partial overwrite.
pub async fn import_mcaddon(
    fs: &(impl ProjectFs + ?Sized),
    destination: &Utf8Path,
    bytes: &[u8],
) -> Result<Vec<Utf8PathBuf>> {
    let destination = safe_archive_path(destination.as_str())?;
    let mut import = Import {
        limits: UnpackLimits::new(MAX_IMPORTED_FILES, MAX_IMPORTED_BYTES),
        folders: BTreeSet::new(),
    };
    let mut entries = import.normalize_archive(bytes, Utf8Path::new(""), None, 0)?;
    if entries.is_empty() {
        return Err(miette!("archive contains no project files"));
    }
    let config_path = project_child(&destination, "config.json");
    if let Some(bytes) = entries.get_path(Utf8Path::new("config.json")) {
        let source = std::str::from_utf8(bytes).map_err(|error| miette!("config.json: {error}"))?;
        salp_project_config::parse_project_config(source)
            .map_err(|error| miette!("config.json: {error}"))?;
    } else if !fs
        .exists(&config_path)
        .await
        .map_err(|error| miette!("{error}"))?
    {
        let config = imported_project_config(&entries, None)?.ok_or_else(|| {
            miette!("archive does not contain a Bedrock pack, world, or project config")
        })?;
        entries.insert("config.json".into(), config);
        if !entries.contains_path(Utf8Path::new(".gitignore"))
            && !fs
                .exists(&destination.join(".gitignore"))
                .await
                .map_err(|error| miette!("{error}"))?
        {
            entries.insert(
                ".gitignore".into(),
                crate::scaffold::DEFAULT_GITIGNORE.as_bytes().to_vec(),
            );
        }
    }
    validate_entry_paths(entries.keys().map(|key| key.as_path()))?;
    let new_folders =
        missing_folders(fs, &destination, entries.keys().map(|path| path.as_path())).await?;
    for relative in entries.keys() {
        let path = project_child(&destination, relative.as_str());
        // Nothing can be in a folder that isn't there.
        if path
            .parent()
            .is_some_and(|folder| new_folders.contains(folder))
        {
            continue;
        }
        if !fs
            .is_free(&path)
            .await
            .map_err(|error| miette!("{error}"))?
        {
            return Err(miette!("import would replace existing path `{path}`"));
        }
    }
    for name in entries.keys().flat_map(|path| path.components()) {
        let name = name.as_str();
        if name.len() > MAX_NAME_LENGTH {
            let start: String = name.chars().take(40).collect();
            return Err(miette!(
                "the name `{start}...` in the archive is longer than {MAX_NAME_LENGTH} bytes"
            ));
        }
    }
    let config = entries.remove_path(Utf8Path::new("config.json"));
    let mut written: Vec<_> = entries
        .keys()
        .map(|path| project_child(&destination, path.as_str()))
        .collect();
    let files: Vec<_> = written
        .iter()
        .zip(entries.values())
        .map(|(path, content)| (path.as_path(), content.as_slice()))
        .collect();
    let mut result = fs
        .write_batch(&files)
        .await
        .and_then(|outcomes| outcomes.into_iter().collect::<Result<(), _>>());
    // A project becomes discoverable only after its complete tree is present.
    if let (Ok(()), Some(content)) = (&result, &config) {
        written.push(config_path);
        result = fs.write(&written[written.len() - 1], content).await;
    }
    if let Err(error) = result {
        // Also a file whose write failed may be there in part.
        let left = undo_import(fs, &written, &new_folders).await;
        return Err(if left.is_empty() {
            miette!("{error}")
        } else {
            miette!("{error}. These could not be removed: {}", left.join(", "))
        });
    }
    Ok(written)
}

/// The folders that writing `files` in `destination` makes. Fails if one cannot
/// be made in the project, see [`ProjectFs::is_free`].
async fn missing_folders(
    fs: &(impl ProjectFs + ?Sized),
    destination: &Utf8Path,
    files: impl Iterator<Item = &Utf8Path>,
) -> Result<BTreeSet<Utf8PathBuf>> {
    let mut missing = BTreeSet::new();
    let mut present = BTreeSet::from([Utf8PathBuf::new()]);
    for file in files {
        let path = destination.join(file);
        for folder in path.ancestors().skip(1) {
            if missing.contains(folder) || present.contains(folder) {
                break;
            }
            if !fs
                .is_free(folder)
                .await
                .map_err(|error| miette!("{error}"))?
            {
                present.insert(folder.to_owned());
                break;
            }
            missing.insert(folder.to_owned());
        }
    }
    Ok(missing)
}

/// Remove what a failed import wrote: `files`, and those of its `folders` that
/// are empty then. Returns what could not be removed.
async fn undo_import(
    fs: &(impl ProjectFs + ?Sized),
    files: &[Utf8PathBuf],
    folders: &BTreeSet<Utf8PathBuf>,
) -> Vec<String> {
    let mut left = Vec::new();
    for file in files {
        if fs.remove_file(file).await.is_err() && fs.exists(file).await.unwrap_or(true) {
            left.push(format!("`{file}`"));
        }
    }
    // Folders come before what is in them.
    for folder in folders.iter().rev() {
        if !fs.exists(folder).await.unwrap_or(true) {
            continue;
        }
        let removed = match fs.read_dir(folder).await {
            Ok(entries) if entries.is_empty() => fs.remove_dir_all(folder).await.is_ok(),
            // Something else has put a file here, or one of the import is named already.
            Ok(_) => true,
            Err(_) => false,
        };
        if !removed {
            left.push(format!("`{folder}`"));
        }
    }
    left
}

/// The folder for what is called `name`, or `None` without a usable name:
/// Windows leaves out dots and spaces at the end, and has no folder `con`.
fn folder_name(name: &str) -> Option<String> {
    let name = name.trim_end_matches(['.', ' ']);
    if name.is_empty() {
        None
    } else if is_windows_device_name(name) {
        Some(format!("addon_{name}"))
    } else {
        Some(name.to_owned())
    }
}

/// What the archives of one import share.
struct Import {
    limits: UnpackLimits,
    /// Every folder that is known to be in the project, in lowercase.
    folders: BTreeSet<String>,
}

impl Import {
    /// The files of a project that an archive stands for. `at` is where they go, and
    /// `name` that of the archive if it was in another one, without its extension.
    fn normalize_archive(
        &mut self,
        bytes: &[u8],
        at: &Utf8Path,
        name: Option<&str>,
        depth: usize,
    ) -> Result<BTreeMap<PathKey, Vec<u8>>> {
        if depth > 8 {
            return Err(miette!("archive nesting exceeds eight levels"));
        }
        let mut entries: BTreeMap<PathKey, Vec<u8>> =
            extract_zip_entries_limited(bytes, &mut self.limits)?
                .into_iter()
                .filter(|(path, _)| {
                    !path
                        .components()
                        .any(|name| salp_workspace::is_os_metadata(name.as_str()))
                })
                .map(|(path, bytes)| (PathKey::from(path), bytes))
                .collect();
        strip_project_wrapper(&mut entries);
        if entries
            .get_path(Utf8Path::new("config.json"))
            .is_some_and(|bytes| is_project_config(bytes))
        {
            // A .brproject is already an authored project tree. Its paths and
            // config, including custom pack directories, belong to the author.
            return Ok(entries);
        }
        let prefix = if entries.contains_path(Utf8Path::new("level.dat")) {
            let title = entries
                .get_path(Utf8Path::new("levelname.txt"))
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .or(name)
                .unwrap_or("World");
            let folder = folder_name(&crate::sanitize_namespace(title)).expect("never empty");
            Some(self.free_folder(at, &format!("worlds/{folder}")))
        } else {
            entries
                .get_path(Utf8Path::new("manifest.json"))
                .and_then(|bytes| manifest_pack_type(bytes))
                .map(|kind| {
                    Utf8PathBuf::from(
                        name.and_then(folder_name)
                            .unwrap_or_else(|| pack_directory(kind)),
                    )
                })
        };
        if prefix.is_none() {
            for path in entries.keys() {
                let path = project_path(at.join(path)).as_str().to_lowercase();
                let folders = Utf8Path::new(&path).ancestors().skip(1);
                self.folders
                    .extend(folders.map(|folder| folder.to_string()));
            }
        }
        let mut normalized = BTreeMap::new();
        for (path, bytes) in entries {
            let root = prefix.as_deref().unwrap_or(Utf8Path::new(""));
            if prefix.is_none() && is_project_archive(&path) {
                let parent = root.join(path.parent().unwrap_or(Utf8Path::new("")));
                let nested =
                    self.normalize_archive(&bytes, &at.join(&parent), path.file_stem(), depth + 1)?;
                for (path, content) in nested {
                    insert_archive_entry(&mut normalized, parent.join(path), content)?;
                }
            } else {
                insert_archive_entry(&mut normalized, root.join(path), bytes)?;
            }
        }
        validate_entry_paths(normalized.keys().map(|key| key.as_path()))?;
        Ok(normalized)
    }

    /// `folder`, with a number if the import has another one of that name in `at`.
    fn free_folder(&mut self, at: &Utf8Path, folder: &str) -> Utf8PathBuf {
        let mut free = Utf8PathBuf::from(folder);
        let mut number = 2;
        while !self
            .folders
            .insert(project_path(at.join(&free)).as_str().to_lowercase())
        {
            free = format!("{folder}_{number}").into();
            number += 1;
        }
        free
    }
}

fn insert_archive_entry(
    entries: &mut BTreeMap<PathKey, Vec<u8>>,
    path: Utf8PathBuf,
    bytes: Vec<u8>,
) -> Result<()> {
    if entries.insert(PathKey::from(path.clone()), bytes).is_some() {
        return Err(miette!("archive contains duplicate path `{path}`"));
    }
    Ok(())
}

fn strip_project_wrapper(entries: &mut BTreeMap<PathKey, Vec<u8>>) {
    // ZIP tools commonly add one containing directory. Only remove it when
    // that directory contains a recognizable project or saved world root.
    let Some(first) = entries.keys().next() else {
        return;
    };
    let Some(component) = first.components().next() else {
        return;
    };
    let wrapper = Utf8PathBuf::from(component.as_str());
    if entries.keys().all(|path| path.starts_with(&wrapper))
        && (entries
            .get_path(&wrapper.join("config.json"))
            .is_some_and(|bytes| is_project_config(bytes))
            || entries.contains_path(&wrapper.join("level.dat")))
    {
        *entries = std::mem::take(entries)
            .into_iter()
            .map(|(path, bytes)| {
                (
                    PathKey::from(path.strip_prefix(&wrapper).expect("common wrapper")),
                    bytes,
                )
            })
            .collect();
    }
}

fn is_project_archive(path: &Utf8Path) -> bool {
    matches!(
        path.extension().map(str::to_ascii_lowercase).as_deref(),
        Some("brproject" | "mcpack" | "mcaddon" | "mctemplate" | "mcworld" | "zip")
    )
}

/// The default folder an imported pack of `kind` gets.
fn pack_directory(kind: ScaffoldPackType) -> String {
    salp_bedrock_data::default_pack_folder(kind.as_str())
        .expect("every pack type has a default folder")
        .to_owned()
}

fn manifest_document(bytes: &[u8]) -> Option<salp_json::JsonDocument> {
    salp_json::JsonDocument::parse_strict(std::str::from_utf8(bytes).ok()?, None).ok()
}

fn is_project_config(bytes: &[u8]) -> bool {
    manifest_document(bytes)
        .and_then(|document| document.root()?.get("packs").map(|packs| packs.is_object()))
        .unwrap_or(false)
}

fn manifest_pack_type(bytes: &[u8]) -> Option<ScaffoldPackType> {
    let document = manifest_document(bytes)?;
    let modules = document.root()?.get("modules")?.as_array()?;
    ScaffoldPackType::from_module_types(
        modules
            .iter()
            .filter_map(|module| module.get("type")?.as_str()),
    )
}

/// How deep below the opened folder packs are looked for: `BP`, `packs/BP`.
const PACK_SEARCH_DEPTH: usize = 2;

/// The packs and worlds of a folder that isn't a project yet, as the entries an
/// archive of it would have, without the files its config doesn't depend on.
async fn unconfigured_entries(
    fs: &(impl ProjectFs + ?Sized),
) -> Result<BTreeMap<PathKey, Vec<u8>>> {
    let mut entries = BTreeMap::new();
    let mut folders = vec![(Utf8PathBuf::new(), 0)];
    while let Some((folder, depth)) = folders.pop() {
        let listed = match fs.read_dir(&folder).await {
            Ok(listed) => listed,
            // An unrelated folder may be off limits, such as one of the system.
            Err(_) if depth > 0 => continue,
            Err(error) => return Err(miette!("{error}")),
        };
        let mut children = Vec::new();
        let mut is_pack = false;
        for entry in listed {
            if entry.is_dir {
                if !entry.name.starts_with('.')
                    && salp_workspace::is_search_source_path(&entry.path)
                {
                    children.push((entry.path, depth + 1));
                }
                continue;
            }
            let bytes = match entry.name.as_str() {
                "manifest.json" | "levelname.txt" => fs
                    .read(&entry.path)
                    .await
                    .map_err(|error| miette!("{error}"))?,
                // Only its path says where a world is.
                "level.dat" => Vec::new(),
                _ => continue,
            };
            is_pack |= entry.name == "manifest.json" && manifest_pack_type(&bytes).is_some();
            entries.insert(PathKey::from(entry.path), bytes);
        }
        if !is_pack && depth < PACK_SEARCH_DEPTH {
            folders.extend(children);
        }
    }
    Ok(entries)
}

/// The pack folders and worlds [`adopt_packs`] would make a project of; empty
/// when the folder has none or is a project already.
pub async fn find_packs(fs: &(impl ProjectFs + ?Sized)) -> Result<Vec<Utf8PathBuf>> {
    if fs
        .exists(Utf8Path::new("config.json"))
        .await
        .map_err(|error| miette!("{error}"))?
    {
        return Ok(Vec::new());
    }
    let mut found = BTreeSet::new();
    for (path, bytes) in unconfigured_entries(fs).await? {
        if path.file_name() == Some("level.dat") || manifest_pack_type(&bytes).is_some() {
            found.insert(path.parent().unwrap_or(Utf8Path::new("")).to_owned());
        }
    }
    if found.contains(Utf8Path::new("")) {
        return Err(miette!(
            "this folder is itself a pack or world. Open the folder that contains it instead"
        ));
    }
    Ok(found.into_iter().collect())
}

/// Make a folder of packs a project by writing the config an import of it would
/// get, and a `.gitignore` if it has none. No other file is touched. `name` is
/// the project's name. Returns the paths written.
pub async fn adopt_packs(fs: &(impl ProjectFs + ?Sized), name: &str) -> Result<Vec<Utf8PathBuf>> {
    let config_path = Utf8Path::new("config.json");
    if !fs
        .is_free(config_path)
        .await
        .map_err(|error| miette!("{error}"))?
    {
        return Err(miette!("this folder already has a config.json"));
    }
    if find_packs(fs).await?.is_empty() {
        return Err(miette!("this folder has no Bedrock pack or world"));
    }
    let config = imported_project_config(&unconfigured_entries(fs).await?, Some(name))?
        .ok_or_else(|| miette!("this folder has no Bedrock pack or world"))?;
    let mut written = Vec::new();
    let ignore = Utf8Path::new(".gitignore");
    if fs
        .is_free(ignore)
        .await
        .map_err(|error| miette!("{error}"))?
    {
        fs.write(ignore, crate::scaffold::DEFAULT_GITIGNORE.as_bytes())
            .await
            .map_err(|error| miette!("{error}"))?;
        written.push(ignore.to_owned());
    }
    // The folder is a project once this exists.
    fs.write(config_path, &config)
        .await
        .map_err(|error| miette!("{error}"))?;
    written.push(config_path.to_owned());
    Ok(written)
}

/// A project config for the packs and worlds in `entries`, or `None` without
/// any. Unless `name` is given, a world or pack names the project.
fn imported_project_config(
    entries: &BTreeMap<PathKey, Vec<u8>>,
    name: Option<&str>,
) -> Result<Option<Vec<u8>>> {
    let mut packs = BTreeMap::new();
    let mut title = name.map(str::to_owned).or_else(|| {
        entries
            .iter()
            .find(|(path, _)| path.file_name() == Some("levelname.txt"))
            .and_then(|(_, bytes)| std::str::from_utf8(bytes).ok())
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
    });
    for (path, bytes) in entries {
        if path.file_name() != Some("manifest.json") {
            continue;
        }
        let Some(kind) = manifest_pack_type(bytes) else {
            continue;
        };
        let root = path.parent().unwrap_or(Utf8Path::new(""));
        // World template metadata belongs to the saved world, not a source
        // pack. Embedded behavior/resource packs remain authored pack roots.
        if kind == ScaffoldPackType::WorldTemplate && entries.contains_path(&root.join("level.dat"))
        {
            continue;
        }
        let mut id = kind.as_str().to_owned();
        let mut suffix = 2;
        while packs.contains_key(&id) {
            id = format!("{}{suffix}", kind.as_str());
            suffix += 1;
        }
        packs.insert(id, format!("./{root}"));
        title = title.or_else(|| {
            manifest_document(bytes)
                .and_then(|document| {
                    document
                        .root()?
                        .get("header")?
                        .get("name")?
                        .as_str()
                        .map(str::to_owned)
                })
                .filter(|name| !name.trim().is_empty() && name != "pack.name")
        });
    }
    let worlds = entries
        .keys()
        .filter(|path| path.file_name() == Some("level.dat"))
        .filter_map(|path| path.parent().and_then(Utf8Path::parent))
        // World APIs list and confine direct children of each configured
        // directory. A world itself is not a configured world root.
        .map(|root| format!("./{}", project_child(root, "*")))
        .collect::<BTreeSet<_>>();
    if packs.is_empty() && worlds.is_empty() {
        return Ok(None);
    }
    let name = title.unwrap_or_else(|| "Imported project".into());
    let namespace = crate::scaffold::derived_namespace(&name);
    let mut config = serde_json::json!({
        "name": name,
        "namespace": namespace,
        "targetVersion": crate::scaffold::default_target_version(),
        "packs": packs
    });
    if !worlds.is_empty() {
        config["worlds"] = serde_json::json!(worlds);
    }
    let source = crate::scaffold::new_json_file(&config).map_err(|error| miette!("{error}"))?;
    Ok(Some(source.into_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;

    fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        write_zip(
            &files
                .iter()
                .map(|(path, bytes)| (path.to_string(), bytes.to_vec()))
                .collect(),
            SimpleFileOptions::default(),
        )
        .unwrap()
    }

    fn manifest(module: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "format_version": 2,
            "header": { "name": "Test pack", "uuid": "unchanged", "version": [1, 0, 0] },
            "modules": [{ "type": module }]
        }))
        .unwrap()
    }

    async fn config(fs: &MemFs) -> salp_project_config::ProjectConfig {
        salp_project_config::parse_project_config(
            &String::from_utf8(fs.read(Utf8Path::new("config.json")).await.unwrap()).unwrap(),
        )
        .unwrap()
    }

    #[tokio::test]
    async fn import_rejects_rooted_and_drive_relative_destinations_before_writing() {
        let bytes = archive(&[("manifest.json", &manifest("script"))]);
        let fs = MemFs::new();
        for destination in ["/outside", r"\outside", "C:outside", "C:/outside"] {
            assert!(
                import_mcaddon(&fs, Utf8Path::new(destination), &bytes)
                    .await
                    .is_err(),
                "{destination}"
            );
        }
        assert!(fs.read_dir(Utf8Path::new("")).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn imports_a_root_pack_without_changing_authored_files() {
        let fs = MemFs::new();
        let manifest = manifest("script");
        let bytes = archive(&[
            ("manifest.json", &manifest),
            ("config.json", br#"{"settings":true}"#),
            ("scripts/main.js", b"console.log('hello')"),
            ("assets/data.zip", b"an opaque pack asset"),
        ]);
        let paths = import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .unwrap();
        assert_eq!(paths.len(), 6);
        assert_eq!(
            fs.read(Utf8Path::new("BP/manifest.json")).await.unwrap(),
            manifest
        );
        assert_eq!(
            fs.read(Utf8Path::new("BP/assets/data.zip")).await.unwrap(),
            b"an opaque pack asset"
        );
        let config = config(&fs).await;
        assert_eq!(config.packs.get("behaviorPack").unwrap(), "BP");
        assert_eq!(config.namespace.as_deref(), Some("test_pack"));
        assert_eq!(
            config.target_version.as_ref(),
            Some(&crate::scaffold::default_target_version())
        );
        assert_eq!(
            fs.read(Utf8Path::new(".gitignore")).await.unwrap(),
            crate::scaffold::DEFAULT_GITIGNORE.as_bytes()
        );
    }

    #[tokio::test]
    async fn leaves_out_what_macos_adds_to_archives() {
        let manifest = manifest("data");
        // Finder puts file attributes beside the zipped folder, in every archive.
        let pack = archive(&[
            ("manifest.json", &manifest),
            ("__MACOSX/._manifest.json", b"attributes"),
        ]);
        let addon = archive(&[
            ("Add-on/BP.mcpack", &pack),
            ("Add-on/.DS_Store", b"folder view"),
            ("__MACOSX/Add-on/._BP.mcpack", b"attributes"),
        ]);
        let fs = MemFs::new();
        import_mcaddon(&fs, Utf8Path::new(""), &addon)
            .await
            .unwrap();
        assert_eq!(
            fs.walk_files(Utf8Path::new("")).await.unwrap(),
            [".gitignore", "Add-on/BP/manifest.json", "config.json"]
        );

        // The folder a zipped project is wrapped in is still recognized.
        let project = archive(&[
            ("Project/config.json", br#"{"name":"Own","packs":{}}"#),
            ("Project/._config.json", b"attributes"),
            ("__MACOSX/Project/._config.json", b"attributes"),
        ]);
        let fs = MemFs::new();
        import_mcaddon(&fs, Utf8Path::new(""), &project)
            .await
            .unwrap();
        assert_eq!(
            fs.walk_files(Utf8Path::new("")).await.unwrap(),
            ["config.json"]
        );
    }

    #[tokio::test]
    async fn finds_nested_packs_named_after_tool_folders() {
        let behavior = manifest("data");
        let fs = MemFs::with_files(
            [
                "salp",
                "target",
                "packs/salp",
                "packs/target",
                "packs/node_modules",
            ]
            .map(|dir| (format!("{dir}/manifest.json"), behavior.as_slice())),
        );
        assert_eq!(
            find_packs(&fs).await.unwrap(),
            ["packs/salp", "packs/target"]
        );
    }

    #[tokio::test]
    async fn makes_a_folder_of_packs_a_project_without_touching_them() {
        let behavior = manifest("data");
        let resources = manifest("resources");
        let files: Vec<(&str, &[u8])> = vec![
            ("BP/manifest.json", &behavior),
            ("BP/subpacks/other/manifest.json", &behavior),
            ("packs/RP/manifest.json", &resources),
            ("node_modules/tool/manifest.json", &behavior),
            ("a/b/c/BP/manifest.json", &behavior),
            (".gitignore", b"mine\n"),
        ];
        let fs = MemFs::with_files(files.clone());
        assert_eq!(find_packs(&fs).await.unwrap(), ["BP", "packs/RP"]);
        assert_eq!(adopt_packs(&fs, "My Packs").await.unwrap(), ["config.json"]);
        let config = config(&fs).await;
        assert_eq!(config.name, "My Packs");
        assert_eq!(config.packs["behaviorPack"], "BP");
        assert_eq!(config.packs["resourcePack"], "packs/RP");
        for (path, bytes) in files {
            assert_eq!(fs.read(Utf8Path::new(path)).await.unwrap(), bytes);
        }
        // A project is never set up again.
        assert!(find_packs(&fs).await.unwrap().is_empty());
        assert!(adopt_packs(&fs, "Other").await.is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn finds_packs_beside_a_folder_that_cannot_be_read() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let locked = dir.path().join("Locked");
        std::fs::create_dir_all(dir.path().join("BP")).unwrap();
        std::fs::write(dir.path().join("BP/manifest.json"), manifest("data")).unwrap();
        std::fs::create_dir(&locked).unwrap();
        std::fs::set_permissions(&locked, PermissionsExt::from_mode(0o000)).unwrap();
        let found = find_packs(&salp_fs::NativeFs::new(dir.path())).await;
        std::fs::set_permissions(&locked, PermissionsExt::from_mode(0o755)).unwrap();
        assert_eq!(found.unwrap(), ["BP"]);
    }

    #[tokio::test]
    async fn does_not_make_a_project_of_other_folders() {
        let empty = MemFs::with_files([("notes.txt", b"text".as_slice())]);
        assert!(find_packs(&empty).await.unwrap().is_empty());
        assert!(adopt_packs(&empty, "Notes").await.is_err());
        // A config inside the pack would become part of it.
        let pack = MemFs::with_files([("manifest.json", manifest("data"))]);
        assert!(find_packs(&pack).await.is_err());
        assert!(adopt_packs(&pack, "BP").await.is_err());
        assert!(!pack.exists(Utf8Path::new("config.json")).await.unwrap());
    }

    #[tokio::test]
    async fn generated_config_has_a_valid_namespace_and_preserves_existing_ignores() {
        let fs = MemFs::with_files([(".gitignore", b"# Existing ignore\n")]);
        let mut value = manifest_document(&manifest("data"))
            .unwrap()
            .root_value()
            .unwrap();
        value["header"]["name"] = serde_json::json!("123 imported add-on");
        let bytes = archive(&[("manifest.json", &serde_json::to_vec(&value).unwrap())]);
        import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .unwrap();
        assert_eq!(
            config(&fs).await.namespace.as_deref(),
            Some("addon_123_imported_add_on")
        );
        assert_eq!(
            fs.read(Utf8Path::new(".gitignore")).await.unwrap(),
            b"# Existing ignore\n"
        );
    }

    #[tokio::test]
    async fn never_derives_a_reserved_namespace_from_the_pack_title() {
        let fs = MemFs::new();
        let mut value = manifest_document(&manifest("data"))
            .unwrap()
            .root_value()
            .unwrap();
        value["header"]["name"] = serde_json::json!("Minecraft");
        let bytes = archive(&[("manifest.json", &serde_json::to_vec(&value).unwrap())]);
        import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .unwrap();
        assert_eq!(
            config(&fs).await.namespace.as_deref(),
            Some("addon_minecraft")
        );
    }

    #[tokio::test]
    async fn preserves_the_directory_root_of_an_unpacked_addon() {
        let fs = MemFs::new();
        let bytes = archive(&[("Custom behavior/manifest.json", &manifest("data"))]);
        import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .unwrap();
        assert_eq!(
            config(&fs).await.packs.get("behaviorPack").unwrap(),
            "Custom behavior"
        );
        assert!(fs
            .exists(Utf8Path::new("Custom behavior/manifest.json"))
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn preserves_bridge_config_and_custom_roots_in_wrapped_projects() {
        let fs = MemFs::new();
        let source = br#"{"name":"bridge project","packs":{"behaviorPack":"./custom_behavior"},"bridge":{"author":"kept"}}"#;
        let bytes = archive(&[
            ("Project/config.json", source),
            ("Project/custom_behavior/manifest.json", &manifest("data")),
            ("Project/.bridge/extension.json", b"{}"),
        ]);
        import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .unwrap();
        assert_eq!(fs.read(Utf8Path::new("config.json")).await.unwrap(), source);
        assert!(fs
            .exists(Utf8Path::new("custom_behavior/manifest.json"))
            .await
            .unwrap());
        assert!(fs
            .exists(Utf8Path::new(".bridge/extension.json"))
            .await
            .unwrap());
        assert_eq!(
            config(&fs).await.packs.get("behaviorPack").unwrap(),
            "custom_behavior"
        );
    }

    #[tokio::test]
    async fn expands_nested_packs_and_registers_every_pack_root() {
        let fs = MemFs::new();
        let behavior = archive(&[
            ("manifest.json", &manifest("data")),
            ("entities/test.json", b"{}"),
        ]);
        let second = archive(&[("manifest.json", &manifest("data"))]);
        let bytes = archive(&[
            ("Behavior.mcpack", &behavior),
            ("Second.MCPACK", &second),
            ("RP/manifest.json", &manifest("resources")),
        ]);
        import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .unwrap();
        assert!(fs
            .exists(Utf8Path::new("Behavior/entities/test.json"))
            .await
            .unwrap());
        assert!(!fs.exists(Utf8Path::new("Behavior.mcpack")).await.unwrap());
        assert_eq!(
            config(&fs).await.packs,
            BTreeMap::from([
                ("behaviorPack".into(), "Behavior".into()),
                ("behaviorPack2".into(), "Second".into()),
                ("resourcePack".into(), "RP".into()),
            ])
        );
    }

    #[tokio::test]
    async fn imports_world_templates_with_world_data_and_embedded_packs() {
        let fs = MemFs::new();
        let bytes = archive(&[
            ("manifest.json", &manifest("world_template")),
            ("level.dat", b"level bytes"),
            ("levelname.txt", b"My World\n"),
            ("db/000001.ldb", b"database"),
            (
                "world_behavior_packs.json",
                b"[{\"pack_id\":\"unchanged\",\"version\":[1,0,0]}]",
            ),
            ("behavior_packs/Example/manifest.json", &manifest("data")),
            ("behavior_packs/Example/entities/test.json", b"{}"),
        ]);
        import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .unwrap();
        assert_eq!(
            fs.read(Utf8Path::new("worlds/my_world/db/000001.ldb"))
                .await
                .unwrap(),
            b"database"
        );
        assert_eq!(
            fs.read(Utf8Path::new("worlds/my_world/level.dat"))
                .await
                .unwrap(),
            b"level bytes"
        );
        let config = config(&fs).await;
        assert_eq!(config.worlds.unwrap(), ["./worlds/*"]);
        assert_eq!(
            config.packs,
            BTreeMap::from([(
                "behaviorPack".into(),
                "worlds/my_world/behavior_packs/Example".into()
            )])
        );
    }

    #[tokio::test]
    async fn preflights_all_files_before_writing_and_preserves_existing_config() {
        let config = br#"{"name":"Existing","packs":{"behaviorPack":"BP"}}"#;
        let fs = MemFs::with_files([
            ("config.json", config.as_slice()),
            ("BP/entities/test.json", b"keep".as_slice()),
        ]);
        let bytes = archive(&[
            ("BP/manifest.json", &manifest("data")),
            ("BP/entities/test.json", b"replace"),
            ("RP/manifest.json", &manifest("resources")),
        ]);
        let error = import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("existing path"));
        assert!(!fs.exists(Utf8Path::new("RP/manifest.json")).await.unwrap());
        assert!(!fs.exists(Utf8Path::new("BP/manifest.json")).await.unwrap());
        assert_eq!(fs.read(Utf8Path::new("config.json")).await.unwrap(), config);
        assert_eq!(
            fs.read(Utf8Path::new("BP/entities/test.json"))
                .await
                .unwrap(),
            b"keep"
        );
    }

    #[tokio::test]
    async fn rejects_collisions_created_by_nested_archives_before_writing() {
        let fs = MemFs::new();
        let pack = archive(&[("manifest.json", &manifest("data"))]);
        let bytes = archive(&[("BP.mcpack", &pack), ("BP/manifest.json", b"other")]);
        assert!(import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .is_err());
        assert!(fs.walk_files(Utf8Path::new("")).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn rejects_names_that_are_one_file_on_other_systems() {
        for names in [["\u{e9}", "e\u{301}"], ["stra\u{df}e", "STRASSE"]] {
            let fs = MemFs::new();
            let paths = names.map(|name| format!("BP/{name}"));
            let bytes = archive(&[
                ("BP/manifest.json", &manifest("data")),
                (&paths[0], b"one"),
                (&paths[1], b"two"),
            ]);
            let error = import_mcaddon(&fs, Utf8Path::new(""), &bytes)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("duplicate path"), "{error}");
            assert!(fs.walk_files(Utf8Path::new("")).await.unwrap().is_empty());
        }
    }

    /// A cloned repository can hold a link whose target doesn't exist yet.
    #[cfg(unix)]
    #[tokio::test]
    async fn writes_nothing_through_links_to_nothing() {
        use std::os::unix::fs::symlink;
        for (link, target) in [
            ("config.json", "../outside/new"),
            (".gitignore", "../outside/new"),
            ("BP", "../outside/new"),
            ("BP/entities", "../../outside/new"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let outside = dir.path().join("outside");
            let project = dir.path().join("project");
            let link = project.join(link);
            std::fs::create_dir(&outside).unwrap();
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            symlink(target, &link).unwrap();
            let fs = salp_fs::NativeFs::new(&project);
            let bytes = archive(&[
                ("BP/manifest.json", &manifest("data")),
                ("BP/entities/test.json", b"{}"),
            ]);
            let error = import_mcaddon(&fs, Utf8Path::new(""), &bytes)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("link"), "{error}");
            assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0, "{link:?}");
            assert!(!project.join("BP/manifest.json").exists(), "{link:?}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn writes_nothing_through_links_out_of_the_project() {
        for link in ["BP", "BP/entities"] {
            let dir = tempfile::tempdir().unwrap();
            let outside = dir.path().join("outside");
            let project = dir.path().join("project");
            let link = project.join(link);
            std::fs::create_dir(&outside).unwrap();
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            let fs = salp_fs::NativeFs::new(&project);
            let bytes = archive(&[
                ("BP/manifest.json", &manifest("data")),
                ("BP/entities/new/test.json", b"{}"),
            ]);
            let error = import_mcaddon(&fs, Utf8Path::new(""), &bytes).await;
            let error = error.unwrap_err().to_string();
            assert!(error.contains("outside the project"), "{error}");
            assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0, "{link:?}");
            assert!(!project.join("config.json").exists(), "{link:?}");
        }
    }

    /// Folders and files that are there already may have names in another case,
    /// which are the same ones on most systems.
    #[tokio::test]
    async fn never_replaces_a_file_whose_name_differs_in_case() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("bp/Entities")).unwrap();
        let mine = dir.path().join("bp/Entities/PIG.json");
        std::fs::write(&mine, "mine").unwrap();
        let fs = salp_fs::NativeFs::new(dir.path());
        let bytes = archive(&[
            ("BP/manifest.json", &manifest("data")),
            ("BP/entities/new/a.json", b"{}"),
            ("BP/entities/pig.json", b"{}"),
        ]);
        let imported = import_mcaddon(&fs, Utf8Path::new(""), &bytes).await;
        assert_eq!(std::fs::read_to_string(&mine).unwrap(), "mine");
        if dir.path().join("BP/entities/PIG.JSON").exists() {
            assert!(imported.unwrap_err().to_string().contains("existing path"));
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        } else {
            imported.unwrap();
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adopting_packs_writes_nothing_through_links_to_nothing() {
        for link in ["config.json", ".gitignore"] {
            let dir = tempfile::tempdir().unwrap();
            let project = dir.path().join("project");
            std::fs::create_dir_all(project.join("BP")).unwrap();
            std::fs::write(project.join("BP/manifest.json"), manifest("data")).unwrap();
            std::os::unix::fs::symlink("../new", project.join(link)).unwrap();
            let fs = salp_fs::NativeFs::new(&project);
            assert!(adopt_packs(&fs, "Mine").await.is_err(), "{link}");
            assert!(!dir.path().join("new").exists(), "{link}");
            assert_eq!(std::fs::read_dir(&project).unwrap().count(), 2, "{link}");
        }
    }

    #[tokio::test]
    async fn rejects_unsafe_destinations_and_existing_parent_files() {
        let bytes = archive(&[
            ("BP/manifest.json", &manifest("data")),
            ("BP/test.json", b"{}"),
        ]);
        let fs = MemFs::with_files([("BP", b"keep")]);
        assert!(import_mcaddon(&fs, Utf8Path::new("../outside"), &bytes)
            .await
            .is_err());
        assert!(import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .is_err());
        assert!(!fs.exists(Utf8Path::new("config.json")).await.unwrap());
        assert_eq!(fs.read(Utf8Path::new("BP")).await.unwrap(), b"keep");
    }

    #[tokio::test]
    async fn unrelated_root_config_does_not_make_an_archive_a_project() {
        let fs = MemFs::new();
        let bytes = archive(&[("config.json", br#"{"settings":true}"#)]);
        assert!(import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .is_err());
        assert!(fs.walk_files(Utf8Path::new("")).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn rejects_unrecognized_archives_without_creating_a_broken_project() {
        let fs = MemFs::new();
        let bytes = archive(&[("unrelated.txt", b"not a Bedrock project")]);
        assert!(import_mcaddon(&fs, Utf8Path::new(""), &bytes)
            .await
            .is_err());
        assert!(fs.walk_files(Utf8Path::new("")).await.unwrap().is_empty());
    }

    /// A world whose folder is named after its title.
    fn world(title: &str) -> Vec<u8> {
        archive(&[("level.dat", b"data"), ("levelname.txt", title.as_bytes())])
    }

    #[tokio::test]
    async fn limits_what_archives_in_archives_unpack_to_together() {
        let many: Vec<String> = (0..MAX_IMPORTED_FILES / 2).map(|i| i.to_string()).collect();
        let many: Vec<(&str, &[u8])> = many.iter().map(|name| (&**name, &b""[..])).collect();
        let half = archive(&many);
        let source = archive(&[
            (
                "manifest.zip",
                &archive(&[("manifest.json", &manifest("data"))]),
            ),
            ("a/half.zip", &half),
            ("b/half.zip", &half),
        ]);
        let fs = MemFs::new();
        let error = import_mcaddon(&fs, Utf8Path::new(""), &source).await;
        let error = error.unwrap_err().to_string();
        assert!(error.contains("more than 200000 files"), "{error}");
        assert!(fs.walk_files(Utf8Path::new("")).await.unwrap().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_import_leaves_nothing_behind() {
        use std::os::unix::fs::PermissionsExt;
        let source = archive(&[
            ("BP/manifest.json", &manifest("data")),
            ("BP/functions/tick.mcfunction", b"say hi"),
            ("a.txt", b"first"),
            ("mine/new.txt", b"beside the author's file"),
            ("mine/locked/new.txt", b"fails"),
        ]);
        for destination in ["", "packs/imported"] {
            let dir = tempfile::tempdir().unwrap();
            let mine = dir.path().join(destination).join("mine");
            let locked = mine.join("locked");
            std::fs::create_dir_all(&locked).unwrap();
            std::fs::write(mine.join("notes.txt"), "mine").unwrap();
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).unwrap();
            let fs = salp_fs::NativeFs::new(dir.path());
            let error = import_mcaddon(&fs, Utf8Path::new(destination), &source)
                .await
                .unwrap_err()
                .to_string();
            assert!(!error.contains("could not be removed"), "{error}");
            let names = |folder: &std::path::Path| {
                let entries = std::fs::read_dir(folder).unwrap();
                let mut names: Vec<_> = entries.map(|entry| entry.unwrap().file_name()).collect();
                names.sort();
                names
            };
            assert_eq!(names(&dir.path().join(destination)), ["mine"]);
            assert_eq!(names(&mine), ["locked", "notes.txt"]);
        }
    }

    #[tokio::test]
    async fn worlds_with_the_same_title_are_numbered() {
        let source = archive(&[
            ("a.mcworld", &world("My World")),
            ("b.mcworld", &world("my world!")),
            ("c.mcworld", &world("My World")),
            ("worlds/my_world_2/level.dat", b"already named so"),
        ]);
        let fs = MemFs::new();
        import_mcaddon(&fs, Utf8Path::new(""), &source)
            .await
            .unwrap();
        for (folder, title) in [
            ("my_world", Some("My World")),
            ("my_world_2", None),
            ("my_world_3", Some("my world!")),
            ("my_world_4", Some("My World")),
        ] {
            let folder = Utf8Path::new("worlds").join(folder);
            assert!(fs.exists(&folder.join("level.dat")).await.unwrap());
            let found = fs.read(&folder.join("levelname.txt")).await.ok();
            assert_eq!(found.as_deref(), title.map(str::as_bytes), "{folder}");
        }
    }

    #[tokio::test]
    async fn folders_get_names_that_windows_allows() {
        let source = archive(&[
            (
                "Pack .mcpack",
                &archive(&[("manifest.json", &manifest("data"))]),
            ),
            (
                "...mcpack",
                &archive(&[("manifest.json", &manifest("resources"))]),
            ),
            ("a.mcworld", &world("CON")),
        ]);
        let fs = MemFs::new();
        import_mcaddon(&fs, Utf8Path::new(""), &source)
            .await
            .unwrap();
        for path in [
            "Pack/manifest.json",
            "RP/manifest.json",
            "worlds/addon_con/level.dat",
        ] {
            assert!(fs.exists(Utf8Path::new(path)).await.unwrap(), "{path}");
        }
    }

    #[tokio::test]
    async fn refuses_names_that_are_too_long_before_writing() {
        for (name, fits) in [("é".repeat(127), true), ("é".repeat(128), false)] {
            let path = format!("BP/{name}/a.txt");
            let source = archive(&[("BP/manifest.json", &manifest("data")), (&path, b"")]);
            let fs = MemFs::new();
            let result = import_mcaddon(&fs, Utf8Path::new(""), &source).await;
            assert_eq!(result.is_ok(), fits);
            assert_eq!(fs.exists(Utf8Path::new("BP")).await.unwrap(), fits);
        }
        // A world's title becomes the name of its folder.
        let fs = MemFs::new();
        let result = import_mcaddon(&fs, Utf8Path::new(""), &world(&"long ".repeat(60))).await;
        assert!(result.unwrap_err().to_string().contains("255 bytes"));
    }
}

//! Filesystem service handlers.

#[cfg(feature = "build")]
use std::collections::BTreeMap;
#[cfg(feature = "build")]
use std::path::Path;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{FsError, ProjectFs, ProjectFsExt};
use salp_project::import_mcaddon;
#[cfg(feature = "build")]
use salp_project::{read_project_tree, WorldArchiveError};
use salp_project_config::parse_project_config;
#[cfg(feature = "build")]
use salp_project_config::ProjectConfig;
#[cfg(feature = "build")]
use salp_protocol::ProjectAuthor;
use salp_protocol::{
    ErrorCode, FsEntry, FsEntryKind, FsRequest, FsResponse, HostError, ProjectAdoptRequest,
    ProjectBytesWriteRequest, ProjectFilesWriteRequest, ProjectImportRequest, ProjectPathRequest,
    ProjectPathTransferRequest, ProjectRootRequest, ProjectWriteRequest,
};
use salp_workspace::discover_source_files;

use crate::host::Host;
use crate::paths::{project_relative, project_target};

/// Maximum concurrent file copies within one directory.
const COPY_CONCURRENCY: usize = 8;

pub(crate) async fn handle<H: Host + ?Sized>(
    host: &H,
    request: FsRequest,
) -> Result<FsResponse, HostError> {
    match request {
        FsRequest::ListEntries(req) => list_entries(host, req).await,
        FsRequest::DiscoverFiles(ProjectRootRequest { root_path }) => {
            discover_files(host, &root_path)
                .await
                .map(|paths| FsResponse::Paths { paths })
        }
        FsRequest::ReadText(req) => read_text(host, &req.root_path, &req.path)
            .await
            .map(|contents| FsResponse::Text { contents }),
        FsRequest::ReadBytes(req) => read_bytes(host, req).await,
        FsRequest::WriteText(req) => write_text(host, req).await,
        FsRequest::CreateFile(req) => create_file(host, req).await,
        FsRequest::WriteBytes(ProjectBytesWriteRequest {
            root_path,
            path,
            contents,
        }) => write_bytes(host, &root_path, &path, &contents).await,
        FsRequest::WriteFiles(req) => write_files(host, req).await,
        FsRequest::CreateDirectory(req) => create_directory(host, req).await,
        FsRequest::RemovePath(req) => remove_path(host, req).await,
        FsRequest::RenamePath(req) => rename_path(host, req).await,
        FsRequest::CopyPath(req) => copy_path(host, req).await,
        FsRequest::PathExists(req) => path_exists(host, req).await,
        FsRequest::ImportMcaddon(req) => import_mcaddon_request(host, req).await,
        FsRequest::FindPacks(ProjectRootRequest { root_path }) => {
            let fs = host.admit_project(&root_path)?.source_fs;
            path_list(salp_project::find_packs(fs.as_ref()).await)
        }
        FsRequest::AdoptPacks(ProjectAdoptRequest { root_path, name }) => {
            let fs = host.admit_project(&root_path)?.source_fs;
            path_list(salp_project::adopt_packs(fs.as_ref(), &name).await)
        }
    }
}

async fn list_entries<H: Host + ?Sized>(
    host: &H,
    ProjectPathRequest { root_path, path }: ProjectPathRequest,
) -> Result<FsResponse, HostError> {
    let relative = project_relative(&root_path, &path)?;
    let fs = host.admit_project(&root_path)?.source_fs;
    let dir_path = if relative.as_str().is_empty() {
        Utf8PathBuf::new()
    } else {
        relative
    };
    let entries = fs.read_dir(&dir_path).await.map_err(service_fs)?;
    let authored = authored_directory(fs.as_ref(), &root_path, &dir_path).await?;
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let child_rel = salp_fs::project_child(&authored, &entry.name).into_string();
        out.push(FsEntry {
            name: entry.name,
            path: child_rel,
            kind: if entry.is_dir {
                FsEntryKind::Directory
            } else {
                FsEntryKind::File
            },
        });
    }
    out.sort_by(|a, b| match (a.kind, b.kind) {
        (FsEntryKind::Directory, FsEntryKind::File) => std::cmp::Ordering::Less,
        (FsEntryKind::File, FsEntryKind::Directory) => std::cmp::Ordering::Greater,
        _ => a.name.cmp(&b.name),
    });
    Ok(FsResponse::Entries { entries: out })
}

/// Recover the authored spelling of every directory segment. On
/// case-insensitive volumes a caller may address `bp` while enumeration says
/// `BP`; child paths must use the latter so editor resources share identity.
async fn authored_directory(
    fs: &dyn ProjectFs,
    root_path: &str,
    requested: &Utf8Path,
) -> Result<Utf8PathBuf, HostError> {
    let mut authored = Utf8PathBuf::new();
    for component in requested.components() {
        let name = component.as_str();
        let entries = fs.read_dir(&authored).await.map_err(service_fs)?;
        let wanted = authored.join(name);
        authored = entries
            .iter()
            .find(|entry| entry.name == name)
            .or_else(|| {
                entries
                    .iter()
                    .find(|entry| same_entry(root_path, &entry.path, &wanted))
            })
            .map_or(wanted.clone(), |entry| entry.path.clone());
    }
    Ok(authored)
}

#[cfg(not(target_arch = "wasm32"))]
fn same_entry(root_path: &str, left: &Utf8Path, right: &Utf8Path) -> bool {
    let root = std::path::Path::new(root_path);
    same_file::is_same_file(root.join(left), root.join(right)).unwrap_or(false)
}

#[cfg(target_arch = "wasm32")]
fn same_entry(_root_path: &str, _left: &Utf8Path, _right: &Utf8Path) -> bool {
    false
}

impl<H: Host> crate::Service<H> {
    pub async fn discover_files(&self, root_path: &str) -> Result<Vec<String>, HostError> {
        discover_files(&self.host, root_path).await
    }

    pub async fn read_text(&self, root_path: &str, path: &str) -> Result<String, HostError> {
        read_text(&self.host, root_path, path).await
    }
}

async fn discover_files<H: Host + ?Sized>(
    host: &H,
    root_path: &str,
) -> Result<Vec<String>, HostError> {
    let fs = host.admit_project(root_path)?.source_fs;
    let config_source = fs
        .read_to_string(camino::Utf8Path::new("config.json"))
        .await
        .map_err(service_fs)?;
    let config = parse_project_config(&config_source)
        .map_err(|error| HostError::new(ErrorCode::InvalidInput, error.to_string()))?;
    discover_source_files(fs.as_ref(), &config)
        .await
        .map(|files| files.into_iter().map(Utf8PathBuf::into_string).collect())
        .map_err(|error| HostError::new(ErrorCode::Internal, error.to_string()))
}

async fn read_text<H: Host + ?Sized>(
    host: &H,
    root_path: &str,
    path: &str,
) -> Result<String, HostError> {
    let relative = project_relative(root_path, path)?;
    host.admit_project(root_path)?
        .source_fs
        .read_to_string(&relative)
        .await
        .map_err(service_fs)
}

async fn read_bytes<H: Host + ?Sized>(
    host: &H,
    ProjectPathRequest { root_path, path }: ProjectPathRequest,
) -> Result<FsResponse, HostError> {
    let relative = project_relative(&root_path, &path)?;
    let bytes = host
        .admit_project(&root_path)?
        .source_fs
        .read(&relative)
        .await
        .map_err(service_fs)?;
    Ok(FsResponse::Bytes {
        contents: bytes.into(),
    })
}

async fn write_text<H: Host + ?Sized>(
    host: &H,
    ProjectWriteRequest {
        root_path,
        path,
        content,
    }: ProjectWriteRequest,
) -> Result<FsResponse, HostError> {
    let relative = project_target(&root_path, &path)?;
    host.admit_project(&root_path)?
        .source_fs
        .write_string(&relative, &content)
        .await
        .map_err(service_fs)?;
    Ok(FsResponse::Empty)
}

async fn create_file<H: Host + ?Sized>(
    host: &H,
    ProjectWriteRequest {
        root_path,
        path,
        content,
    }: ProjectWriteRequest,
) -> Result<FsResponse, HostError> {
    let relative = project_target(&root_path, &path)?;
    let source = host.admit_project(&root_path)?.source_fs;
    if source.exists(&relative).await.map_err(service_fs)? {
        return Ok(FsResponse::Exists { exists: true });
    }
    let folder = relative.parent().unwrap_or(Utf8Path::new(""));
    source.create_dir_all(folder).await.map_err(service_fs)?;
    let staging = format!(".salp-{}.tmp", uuid::Uuid::new_v4());
    let created = source
        .write_extended(
            &relative,
            &salp_fs::project_child(folder, &staging),
            None,
            content.as_bytes(),
        )
        .await;
    if let Err(error) = created {
        // One that appeared since the check stays.
        if !matches!(source.exists(&relative).await, Ok(true)) {
            return Err(service_fs(error));
        }
        return Ok(FsResponse::Exists { exists: true });
    }
    Ok(FsResponse::Exists { exists: false })
}

async fn write_bytes<H: Host + ?Sized>(
    host: &H,
    root_path: &str,
    path: &str,
    bytes: &[u8],
) -> Result<FsResponse, HostError> {
    let relative = project_target(root_path, path)?;
    host.admit_project(root_path)?
        .source_fs
        .write(&relative, bytes)
        .await
        .map_err(service_fs)?;
    Ok(FsResponse::Empty)
}

/// Bounded bulk imports keep binary payloads in one frame. Validate every
/// destination before starting effects; errors can still leave accepted writes.
async fn write_files<H: Host + ?Sized>(
    host: &H,
    request: ProjectFilesWriteRequest,
) -> Result<FsResponse, HostError> {
    if request.files.len() > 256 {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            "file write batch exceeds 256 entries",
        ));
    }
    let mut seen = std::collections::HashSet::new();
    let files = request
        .files
        .into_iter()
        .map(|file| {
            let path = project_target(&request.root_path, &file.path)?;
            if path.as_str().is_empty() || !seen.insert(path.clone()) {
                return Err(HostError::new(
                    ErrorCode::InvalidInput,
                    "file write batch has an empty or duplicate destination",
                ));
            }
            Ok((path, file.contents))
        })
        .collect::<Result<Vec<_>, HostError>>()?;
    let fs = host.admit_project(&request.root_path)?.source_fs;
    // Drain all admitted writes before reporting failure; callers must never
    // race a refresh/retry against still-running writes from this batch.
    let results = futures_util::stream::iter(files.into_iter().map(|(path, contents)| {
        let fs = &fs;
        async move { fs.write(&path, contents.as_ref()).await.map_err(service_fs) }
    }))
    .buffer_unordered(COPY_CONCURRENCY);
    use futures_util::StreamExt;
    let results = results.collect::<Vec<_>>().await;
    for result in results {
        result?;
    }
    Ok(FsResponse::Empty)
}

async fn create_directory<H: Host + ?Sized>(
    host: &H,
    ProjectPathRequest { root_path, path }: ProjectPathRequest,
) -> Result<FsResponse, HostError> {
    let relative = project_target(&root_path, &path)?;
    host.admit_project(&root_path)?
        .source_fs
        .create_dir_all(&relative)
        .await
        .map_err(service_fs)?;
    Ok(FsResponse::Empty)
}

async fn remove_path<H: Host + ?Sized>(
    host: &H,
    ProjectPathRequest { root_path, path }: ProjectPathRequest,
) -> Result<FsResponse, HostError> {
    let relative = project_relative(&root_path, &path)?;
    if relative.as_str().is_empty() {
        return Err(crate::error::invalid("cannot remove the project root"));
    }
    let fs = host.admit_project(&root_path)?.source_fs;
    if fs.is_dir(&relative).await.map_err(service_fs)? {
        fs.remove_dir_all(&relative).await.map_err(service_fs)?;
    } else {
        fs.remove_file(&relative).await.map_err(service_fs)?;
    }
    Ok(FsResponse::Empty)
}

async fn rename_path<H: Host + ?Sized>(
    host: &H,
    ProjectPathTransferRequest {
        root_path,
        from,
        to,
    }: ProjectPathTransferRequest,
) -> Result<FsResponse, HostError> {
    let from_rel = project_relative(&root_path, &from)?;
    let to_rel = project_target(&root_path, &to)?;
    let fs = host.admit_project(&root_path)?.source_fs;
    // The Explorer accepts nested destinations such as `new/a.json`.
    let mut missing = Vec::new();
    for folder in to_rel.ancestors().skip(1) {
        if folder.as_str().is_empty() || fs.exists(folder).await.map_err(service_fs)? {
            break;
        }
        missing.push(folder);
    }
    let renamed = async {
        if let Some(parent) = missing.first() {
            fs.create_dir_all(parent).await?;
        }
        fs.publish_new(&from_rel, &to_rel).await
    };
    let Err(error) = renamed.await else {
        return Ok(FsResponse::Empty);
    };
    for folder in missing {
        let _ = fs.remove_empty_dir(folder).await;
    }
    Err(match error {
        FsError::Io {
            kind: std::io::ErrorKind::AlreadyExists,
            ..
        } => destination_exists(&to),
        error => service_fs(error),
    })
}

fn destination_exists(to: &str) -> HostError {
    HostError::new(ErrorCode::InvalidInput, format!("“{to}” already exists."))
}

async fn copy_path<H: Host + ?Sized>(
    host: &H,
    ProjectPathTransferRequest {
        root_path,
        from,
        to,
    }: ProjectPathTransferRequest,
) -> Result<FsResponse, HostError> {
    let from_rel = project_relative(&root_path, &from)?;
    let to_rel = project_target(&root_path, &to)?;
    let fs = host.admit_project(&root_path)?.source_fs;
    if fs.exists(&to_rel).await.map_err(service_fs)? {
        return Err(destination_exists(&to));
    }
    if !fs.is_dir(&from_rel).await.map_err(service_fs)? {
        fs.copy_file(&from_rel, &to_rel).await.map_err(service_fs)?;
        return Ok(FsResponse::Empty);
    }
    let mut recursive = to_rel.starts_with(&from_rel)
        || copies_into_source(fs.as_ref(), &from_rel, &to_rel).await?;
    // The merged listing of a virtual draft can contain an extra spelling
    // introduced by an edit. Check the original listing before trusting it.
    let project = crate::drafts::project_root(&root_path);
    if !recursive && !fs.uses_native_names() && project != root_path {
        let base = host.admit_project(project)?.source_fs;
        recursive = copies_into_source(base.as_ref(), &from_rel, &to_rel).await?;
    }
    if recursive {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            "cannot copy a directory into itself or one of its children",
        ));
    }
    let mut files = Vec::new();
    // Finish walking before writing. Even a backend with an unknown
    // aliasing rule must never discover the copy as part of its source.
    let mut directories = Vec::new();
    let mut pending = vec![(from_rel, to_rel)];
    while let Some((source, target)) = pending.pop() {
        for entry in fs.read_dir(&source).await.map_err(service_fs)? {
            let child = (source.join(&entry.name), target.join(&entry.name));
            if entry.is_dir {
                pending.push(child);
            } else {
                files.push(child);
            }
        }
        directories.push(target);
    }
    for directory in directories {
        fs.create_dir_all(&directory).await.map_err(service_fs)?;
    }
    for copied in fs.copy_batch(&files).await.map_err(service_fs)? {
        copied.map_err(service_fs)?;
    }
    Ok(FsResponse::Empty)
}

// Some virtual hosts preserve the requested spelling and provide no
// volume flag. An existing ancestor can still demonstrate case folding.
async fn parent_folds_case(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    left: &str,
    right: &str,
) -> Result<bool, HostError> {
    // A new top-level draft folder has no existing named ancestor. The
    // draft store is already on the same host and needs no probe writes.
    let store = Utf8Path::new(salp_fs::layout::DRAFTS_DIR);
    for component in path.ancestors().chain(std::iter::once(store)) {
        let (Some(name), Some(parent)) = (component.file_name(), component.parent()) else {
            continue;
        };
        // The host's general case rule only covers ASCII. For any other
        // spelling, require evidence of that pair on an existing ancestor.
        let other = if !left.eq_ignore_ascii_case(right) {
            if name == left {
                right.to_owned()
            } else if name == right {
                left.to_owned()
            } else {
                continue;
            }
        } else if name.bytes().any(|byte| byte.is_ascii_lowercase()) {
            name.to_ascii_uppercase()
        } else if name.bytes().any(|byte| byte.is_ascii_uppercase()) {
            name.to_ascii_lowercase()
        } else if name.chars().any(char::is_uppercase) {
            name.to_lowercase()
        } else {
            name.to_uppercase()
        };
        if name == other || !fs.is_dir(component).await.map_err(service_fs)? {
            continue;
        }
        if !fs.is_dir(&parent.join(&other)).await.map_err(service_fs)? {
            continue;
        }
        let entries = fs.read_dir(parent).await.map_err(service_fs)?;
        if salp_fs::listed_index(&entries, name)
            .is_some_and(|index| salp_fs::listed_index(&entries, &other) == Some(index))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

// The destination does not exist yet. Its nearest existing parent can
// point into the source through a link or the volume's case folding.
async fn copies_into_source(
    fs: &dyn ProjectFs,
    from: &Utf8Path,
    to: &Utf8Path,
) -> Result<bool, HostError> {
    let destination = fs.resolve_target(to).await.map_err(service_fs)?;
    let source = fs.resolve_target(from).await.map_err(service_fs)?;
    // Native canonical paths already identify the directory.
    // Do not list unrelated siblings, which may be unreadable.
    if destination.starts_with(&source) {
        return Ok(true);
    }
    if fs.native_root().is_some() {
        return Ok(false);
    }
    // A virtual filesystem can resolve both spellings while its
    // canonicalize operation keeps the caller's spelling.
    let alias: Utf8PathBuf = destination.iter().take(source.iter().count()).collect();
    if alias.iter().count() < source.iter().count() {
        return Ok(false);
    }
    // A draft can list two spellings for paths which will merge
    // on Keep. Follow the backing volume rather than that listing.
    if fs.uses_native_names() {
        return Ok((source.as_str().eq_ignore_ascii_case(alias.as_str())
            || source.as_str().to_lowercase() == alias.as_str().to_lowercase())
            && fs.case_insensitive().await.map_err(service_fs)?);
    }
    if source.as_str().eq_ignore_ascii_case(alias.as_str())
        && fs.case_insensitive().await.map_err(service_fs)?
    {
        return Ok(true);
    }
    let mut directory = Utf8PathBuf::new();
    let mut matched_alias = false;
    for (left, right) in source.iter().zip(alias.iter()) {
        if left != right {
            if !left.eq_ignore_ascii_case(right)
                && ((left.is_ascii() && right.is_ascii())
                    || left.to_lowercase().to_uppercase() != right.to_lowercase().to_uppercase())
            {
                return Ok(false);
            }
            // Compare at the differing component. A suffix may only exist
            // in the draft even when the base already resolves both parents.
            if !fs.is_dir(&directory.join(left)).await.map_err(service_fs)?
                || !fs
                    .is_dir(&directory.join(right))
                    .await
                    .map_err(service_fs)?
            {
                // Earlier segments already resolved to one directory.
                // Only the missing tail still needs a spelling comparison.
                for (a, b) in source
                    .iter()
                    .zip(alias.iter())
                    .skip(directory.iter().count())
                {
                    if a == b || (matched_alias && a.eq_ignore_ascii_case(b)) {
                        continue;
                    }
                    if !parent_folds_case(fs, &directory, a, b).await? {
                        return Ok(false);
                    }
                }
                return Ok(true);
            }
            // Only proceed if the listing identifies two distinct
            // entries. A virtual host can list a third spelling.
            let entries = fs.read_dir(&directory).await.map_err(service_fs)?;
            let listed = |name| salp_fs::listed_index(&entries, name);
            if let (Some(a), Some(b)) = (listed(left), listed(right)) {
                if a != b {
                    return Ok(false);
                }
            }
            matched_alias = true;
        }
        directory.push(left);
    }
    Ok(true)
}

async fn path_exists<H: Host + ?Sized>(
    host: &H,
    ProjectPathRequest { root_path, path }: ProjectPathRequest,
) -> Result<FsResponse, HostError> {
    let relative = project_relative(&root_path, &path)?;
    let exists = host
        .admit_project(&root_path)?
        .source_fs
        .exists(&relative)
        .await
        .map_err(service_fs)?;
    Ok(FsResponse::Exists { exists })
}

#[cfg(feature = "build")]
pub(crate) async fn load_template_world(
    fs: &(impl ProjectFs + ?Sized),
    root_path: &str,
    world_path: &str,
    config: &ProjectConfig,
) -> Result<(String, BTreeMap<String, Vec<u8>>), HostError> {
    if let Some(relative) = project_world_relative(root_path, world_path, config)? {
        let name = relative.file_name().ok_or_else(|| {
            HostError::new(
                ErrorCode::InvalidInput,
                "world path is missing a directory name".to_owned(),
            )
        })?;
        if !fs.exists(&relative).await.map_err(service_fs)? {
            return Err(HostError::new(
                ErrorCode::NotFound,
                format!("world `{name}` was not found"),
            ));
        }
        let files = read_project_tree(fs, &relative)
            .await
            .map_err(template_error)?;
        return Ok((name.to_owned(), files));
    }
    load_installed_world(world_path)
}

#[cfg(feature = "build")]
fn project_world_relative(
    root_path: &str,
    world_path: &str,
    config: &ProjectConfig,
) -> Result<Option<Utf8PathBuf>, HostError> {
    if world_path.trim().is_empty() {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            "a world path is required".to_owned(),
        ));
    }
    let Some(relative) = located_world_path(root_path, world_path)? else {
        return Ok(None);
    };
    let parent = relative.parent().unwrap_or(Utf8Path::new(""));
    let allowed = configured_world_roots(config)?;
    if allowed.iter().any(|root| root == parent) && relative.file_name().is_some() {
        return Ok(Some(relative));
    }
    Err(HostError::new(
        ErrorCode::InvalidInput,
        format!("`{world_path}` is not a direct child of a configured world directory"),
    ))
}

/// `Some` is a project-relative world. `None` means the absolute path is outside
/// the project and may name an installed Minecraft world.
#[cfg(feature = "build")]
fn located_world_path(root_path: &str, world_path: &str) -> Result<Option<Utf8PathBuf>, HostError> {
    let candidate = Path::new(world_path);
    if !candidate.is_absolute() {
        return Ok(Some(project_relative(root_path, world_path)?));
    }
    let Ok(root) = Path::new(root_path).canonicalize() else {
        return Ok(None);
    };
    let world = candidate.canonicalize().map_err(|_| {
        HostError::new(
            ErrorCode::NotFound,
            format!("world `{world_path}` was not found"),
        )
    })?;
    let Ok(relative) = world.strip_prefix(&root) else {
        return Ok(None);
    };
    let utf8 = Utf8PathBuf::from_path_buf(relative.to_path_buf()).map_err(|path| {
        HostError::new(
            ErrorCode::InvalidInput,
            format!("world path is not valid UTF-8: {}", path.display()),
        )
    })?;
    Ok(Some(project_relative(root_path, utf8.as_str())?))
}

#[cfg(feature = "build")]
pub(crate) fn configured_world_roots(
    config: &ProjectConfig,
) -> Result<Vec<Utf8PathBuf>, HostError> {
    let Some(globs) = config.worlds.as_ref().filter(|worlds| !worlds.is_empty()) else {
        return Ok(vec![Utf8PathBuf::from("worlds")]);
    };
    globs
        .iter()
        .map(|glob| world_root_from_glob(glob))
        .collect()
}

#[cfg(feature = "build")]
fn world_root_from_glob(glob: &str) -> Result<Utf8PathBuf, HostError> {
    let normalized = salp_fs::normalize_slashes(glob.trim());
    let trimmed = normalized.as_str();
    let without_dot = trimmed.strip_prefix("./").unwrap_or(trimmed);
    let path = without_dot
        .strip_suffix("/*")
        .unwrap_or(without_dot)
        .trim_end_matches('/');
    if path.is_empty()
        || Path::new(path).has_root()
        || path.as_bytes().get(1) == Some(&b':')
        || path
            .split(['/', '\\'])
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            format!("world glob `{glob}` is not a project-relative directory"),
        ));
    }
    Ok(Utf8PathBuf::from(path))
}

#[cfg(all(feature = "build", not(target_arch = "wasm32"), feature = "world"))]
fn load_installed_world(
    world_path: &str,
) -> Result<(String, BTreeMap<String, Vec<u8>>), HostError> {
    let roots = salp_world::detect_com_mojang_paths();
    let confined = salp_world::confine_world_path(Path::new(world_path), &roots)
        .map_err(|error| HostError::new(ErrorCode::PermissionDenied, error.to_string()))?;
    let name = confined
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            HostError::new(
                ErrorCode::InvalidInput,
                "world path is missing a directory name".to_owned(),
            )
        })?
        .to_owned();
    let files = salp_project::read_native_tree(&confined).map_err(template_error)?;
    Ok((name, files))
}

#[cfg(all(
    feature = "build",
    not(all(not(target_arch = "wasm32"), feature = "world"))
))]
fn load_installed_world(
    world_path: &str,
) -> Result<(String, BTreeMap<String, Vec<u8>>), HostError> {
    Err(HostError::new(
        ErrorCode::InvalidInput,
        format!(
            "`{world_path}` is outside this project. Exporting an installed Minecraft world is only available in the desktop app."
        ),
    ))
}

#[cfg(feature = "build")]
pub(crate) fn author_names(authors: Option<&[ProjectAuthor]>) -> Vec<String> {
    authors
        .unwrap_or(&[])
        .iter()
        .map(|author| author.name().trim().to_owned())
        .collect()
}

#[cfg(feature = "build")]
pub(crate) fn template_error(error: WorldArchiveError) -> HostError {
    let code = match &error {
        WorldArchiveError::MissingLevelDat { .. } => ErrorCode::NotFound,
        WorldArchiveError::Invalid { .. } => ErrorCode::InvalidInput,
    };
    HostError::new(code, error.to_string())
}

async fn import_mcaddon_request<H: Host + ?Sized>(
    host: &H,
    ProjectImportRequest {
        root_path,
        destination,
        bytes,
    }: ProjectImportRequest,
) -> Result<FsResponse, HostError> {
    import_mcaddon_bytes(host, &root_path, &destination, &bytes).await
}

async fn import_mcaddon_bytes<H: Host + ?Sized>(
    host: &H,
    root_path: &str,
    destination: &str,
    bytes: &[u8],
) -> Result<FsResponse, HostError> {
    let fs = host.admit_project(root_path)?.source_fs;
    let dest = if destination.is_empty() {
        Utf8PathBuf::new()
    } else {
        Utf8PathBuf::from(destination)
    };
    path_list(import_mcaddon(fs.as_ref(), &dest, bytes).await)
}

fn path_list(paths: miette::Result<Vec<Utf8PathBuf>>) -> Result<FsResponse, HostError> {
    let paths = paths.map_err(|error| HostError::new(ErrorCode::Internal, error.to_string()))?;
    Ok(FsResponse::Paths {
        paths: paths.into_iter().map(|path| path.to_string()).collect(),
    })
}

fn service_fs(error: salp_fs::FsError) -> HostError {
    salp_fs::host_error_from_fs(error)
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use crate::test_support::NativeHost;

    fn request(root: &str, path: &str) -> ProjectPathRequest {
        ProjectPathRequest {
            root_path: root.into(),
            path: path.into(),
        }
    }

    /// A cloned repository can hold a link whose target doesn't exist yet.
    #[cfg(unix)]
    #[tokio::test]
    async fn nothing_is_written_through_links_to_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let outside = dir.path().join("outside");
        let project = dir.path().join("project");
        std::fs::create_dir(&outside).unwrap();
        std::fs::create_dir_all(project.join("BP")).unwrap();
        std::fs::write(project.join("BP/a.json"), "{}").unwrap();
        std::os::unix::fs::symlink("../../outside/new", project.join("BP/x.json")).unwrap();
        let root = project.to_str().unwrap();
        let host = NativeHost::new();
        let write = |path: &str| {
            FsRequest::WriteFiles(ProjectFilesWriteRequest {
                root_path: root.into(),
                files: vec![salp_protocol::ProjectFileWrite {
                    path: path.into(),
                    contents: b"{}".to_vec().into(),
                }],
            })
        };
        let transfer = || ProjectPathTransferRequest {
            root_path: root.into(),
            from: "BP/a.json".into(),
            to: "BP/x.json".into(),
        };
        for request in [
            write("BP/x.json"),
            write("BP/x.json/in/it.json"),
            FsRequest::WriteText(ProjectWriteRequest {
                root_path: root.into(),
                path: "BP/x.json".into(),
                content: "{}".into(),
            }),
            FsRequest::WriteBytes(ProjectBytesWriteRequest {
                root_path: root.into(),
                path: "BP/x.json".into(),
                contents: b"{}".to_vec().into(),
            }),
            FsRequest::CreateDirectory(self::request(root, "BP/x.json/folder")),
            FsRequest::CopyPath(transfer()),
            FsRequest::RenamePath(transfer()),
        ] {
            let error = handle(&host, request).await.unwrap_err();
            assert_eq!(error.code, ErrorCode::PermissionDenied, "{error:?}");
            assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
        }
        assert!(project.join("BP/a.json").exists());
        // The link itself can go, and then the path is free.
        let link = || self::request(root, "BP/x.json");
        let found = handle(&host, FsRequest::PathExists(link())).await.unwrap();
        assert!(matches!(found, FsResponse::Exists { exists: false }));
        let missing = handle(&host, FsRequest::ReadText(link())).await;
        assert_eq!(missing.unwrap_err().code, ErrorCode::NotFound);
        handle(&host, FsRequest::RemovePath(link())).await.unwrap();
        handle(&host, write("BP/x.json")).await.unwrap();
        assert!(project.join("BP/x.json").is_file());
    }

    #[tokio::test]
    async fn creating_a_file_never_replaces_one() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let host = NativeHost::new();
        let create = |path: &str, content: &str| {
            FsRequest::CreateFile(ProjectWriteRequest {
                root_path: root.into(),
                path: path.into(),
                content: content.into(),
            })
        };
        std::fs::write(dir.path().join(".gitignore"), "KEEP").unwrap();
        let kept = handle(&host, create(".gitignore", "")).await.unwrap();
        assert!(matches!(kept, FsResponse::Exists { exists: true }));
        assert_eq!(
            std::fs::read(dir.path().join(".gitignore")).unwrap(),
            b"KEEP"
        );
        let created = handle(&host, create("BP/new.json", "{}")).await.unwrap();
        assert!(matches!(created, FsResponse::Exists { exists: false }));
        assert_eq!(
            std::fs::read(dir.path().join("BP/new.json")).unwrap(),
            b"{}"
        );
    }

    #[tokio::test]
    #[cfg(feature = "world")]
    async fn imported_world_is_visible_to_configured_world_discovery() {
        let level_dat = salp_world::create_world_level_dat(
            "Imported world",
            salp_world::WorldGenerator::Superflat,
        )
        .unwrap();
        let source = salp_fs::MemFs::with_files([
            ("level.dat", level_dat.as_slice()),
            ("levelname.txt", b"Imported world\n".as_slice()),
            ("db/.gitkeep", b"".as_slice()),
        ]);
        let bytes = salp_project::create_mcaddon(&source, camino::Utf8Path::new(""))
            .await
            .unwrap();
        let destination = tempfile::tempdir().unwrap();
        let host = NativeHost::new();
        import_mcaddon_request(
            &host,
            ProjectImportRequest {
                root_path: destination.path().to_str().unwrap().into(),
                destination: String::new(),
                bytes: bytes.into(),
            },
        )
        .await
        .unwrap();

        let worlds = salp_world::list_configured_worlds(destination.path(), None).unwrap();
        assert_eq!(worlds.len(), 1);
        assert_eq!(worlds[0].name, "imported_world");
        assert_eq!(
            worlds[0].path,
            destination
                .path()
                .canonicalize()
                .unwrap()
                .join("worlds/imported_world")
        );
    }

    #[tokio::test]
    async fn binary_write_batches_validate_before_effects_and_drain_accepted_writes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap().to_owned();
        let host = NativeHost::new();
        let entry = |path: &str| salp_protocol::ProjectFileWrite {
            path: path.into(),
            contents: vec![0, 255, 2].into(),
        };
        for files in [
            vec![entry("safe.bin"), entry("../escape")],
            vec![entry("same.bin"), entry("same.bin")],
        ] {
            assert!(write_files(
                &host,
                ProjectFilesWriteRequest {
                    root_path: root.clone(),
                    files
                }
            )
            .await
            .is_err());
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        }
        std::fs::write(dir.path().join("blocked"), b"file").unwrap();
        assert!(write_files(
            &host,
            ProjectFilesWriteRequest {
                root_path: root.clone(),
                files: vec![entry("blocked/child"), entry("accepted.bin")]
            }
        )
        .await
        .is_err());
        // The successful sibling is settled when the batch returns its error.
        assert_eq!(
            std::fs::read(dir.path().join("accepted.bin")).unwrap(),
            vec![0, 255, 2]
        );
        write_files(
            &host,
            ProjectFilesWriteRequest {
                root_path: root,
                files: vec![entry("nested/a.bin"), entry("nested/b.bin")],
            },
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read(dir.path().join("nested/b.bin")).unwrap(),
            vec![0, 255, 2]
        );
    }

    #[tokio::test]
    async fn rejects_paths_that_escape_the_root() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().to_string_lossy().into_owned();
        let host = NativeHost::new();
        for path in ["../etc/passwd", "/absolute", "BP/../../outside"] {
            let error = read_text(&host, &root, path).await.unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidInput, "{path}");
        }
    }

    #[tokio::test]
    async fn removing_a_path_that_normalizes_to_the_project_root_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let config = dir.path().join("config.json");
        std::fs::write(&config, "{}").unwrap();
        for path in [".", "", "BP/.."] {
            let result = handle(
                &NativeHost::new(),
                FsRequest::RemovePath(request(root, path)),
            )
            .await;
            assert!(config.is_file(), "{path:?} removed the project: {result:?}");
            assert_eq!(
                result.unwrap_err().code,
                ErrorCode::InvalidInput,
                "{path:?}"
            );
        }
    }

    #[tokio::test]
    async fn copying_a_directory_into_a_child_rejects_case_aliases_before_writing() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("BP")).unwrap();
        if !dir.path().join("bp").is_dir() {
            return; // A different folder on a case-sensitive volume.
        }
        // A long component bounds the depth if the copy does recurse.
        let to = format!("bp/{}", "copy".repeat(48));
        let transfer = ProjectPathTransferRequest {
            root_path: dir.path().to_str().unwrap().into(),
            from: "BP".into(),
            to: to.clone(),
        };
        let result = handle(&NativeHost::new(), FsRequest::CopyPath(transfer)).await;
        assert!(!dir.path().join(&to).exists(), "{result:?}");
        assert_eq!(result.unwrap_err().code, ErrorCode::InvalidInput);
    }

    #[tokio::test]
    async fn copying_into_a_child_detects_case_aliases_on_virtual_filesystems() {
        let fs = salp_fs::CaselessFs::default();
        fs.create_dir_all(Utf8Path::new("BP")).await.unwrap();
        // Exercise the guard directly. An unbounded in-memory copy has no
        // operating system path limit to end recursion on failure.
        assert!(
            copies_into_source(&fs, Utf8Path::new("BP"), Utf8Path::new("bp/sub/copy"))
                .await
                .unwrap()
        );
        for folder in ["Ä", "Ö", "ss", "ß"] {
            fs.create_dir_all(Utf8Path::new(folder)).await.unwrap();
        }
        assert!(
            !copies_into_source(&fs, Utf8Path::new("Ä"), Utf8Path::new("Ö/copy"))
                .await
                .unwrap()
        );
        assert!(
            !copies_into_source(&fs, Utf8Path::new("SS"), Utf8Path::new("ß/copy"))
                .await
                .unwrap()
        );
        assert!(
            !copies_into_source(&fs, Utf8Path::new("ẞ"), Utf8Path::new("SS/copy"))
                .await
                .unwrap()
        );
        let fs = salp_fs::MemFs::default();
        for folder in ["BP", "bp"] {
            fs.create_dir_all(Utf8Path::new(folder)).await.unwrap();
        }
        assert!(
            !copies_into_source(&fs, Utf8Path::new("BP"), Utf8Path::new("bp/sub/copy"))
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn directory_aliases_can_share_uppercase_but_not_lowercase() {
        struct UppercaseDirs(salp_fs::MemFs);
        impl ProjectFs for UppercaseDirs {
            salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, read_dir);
            fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, bool> {
                Box::pin(async move {
                    self.0
                        .is_dir(Utf8Path::new(&path.as_str().to_lowercase().to_uppercase()))
                        .await
                })
            }
        }
        let fs = UppercaseDirs(salp_fs::MemFs::default());
        fs.create_dir_all(Utf8Path::new("KS")).await.unwrap();
        assert!(
            copies_into_source(&fs, Utf8Path::new("Kſ"), Utf8Path::new("ks/copy"))
                .await
                .unwrap()
        );
        fs.create_dir_all(Utf8Path::new("Σ")).await.unwrap();
        assert!(
            copies_into_source(&fs, Utf8Path::new("Σ"), Utf8Path::new("ς/copy"))
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn ascii_aliases_do_not_expand_into_a_different_directory() {
        struct AsciiUpper(salp_fs::MemFs);
        impl ProjectFs for AsciiUpper {
            salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, read_dir);
            fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, bool> {
                Box::pin(async move {
                    self.0
                        .is_dir(Utf8Path::new(&path.as_str().to_ascii_uppercase()))
                        .await
                })
            }
        }
        let fs = AsciiUpper(salp_fs::MemFs::default());
        for folder in ["ßA", "SSA", "BP"] {
            fs.create_dir_all(Utf8Path::new(folder)).await.unwrap();
        }
        assert!(
            !copies_into_source(&fs, Utf8Path::new("BP/Ä"), Utf8Path::new("BP/ä/copy"))
                .await
                .unwrap()
        );
        assert!(
            copies_into_source(&fs, Utf8Path::new("ßA"), Utf8Path::new("ßa/copy"))
                .await
                .unwrap()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn copying_between_siblings_ignores_an_unrelated_link_loop() {
        let dir = tempfile::tempdir().unwrap();
        for folder in ["BP", "RP"] {
            std::fs::create_dir(dir.path().join(folder)).unwrap();
        }
        std::os::unix::fs::symlink("loop", dir.path().join("loop")).unwrap();
        let request = ProjectPathTransferRequest {
            root_path: dir.path().to_str().unwrap().into(),
            from: "BP".into(),
            to: "RP/copy".into(),
        };
        handle(&NativeHost::new(), FsRequest::CopyPath(request))
            .await
            .unwrap();
        assert!(dir.path().join("RP/copy").is_dir());
        let draft = salp_workspace::DraftFs::new(
            std::sync::Arc::new(salp_fs::NativeFs::new(dir.path())),
            "draft",
        );
        draft.create("Test", None).await.unwrap();
        assert!(
            !copies_into_source(&draft, Utf8Path::new("BP"), Utf8Path::new("RP/next"))
                .await
                .unwrap()
        );
        for path in ["BP/new/a.json", "BP/NEW/b.json"] {
            draft.write(Utf8Path::new(path), b"{}").await.unwrap();
        }
        assert_eq!(
            copies_into_source(
                &draft,
                Utf8Path::new("BP/new"),
                Utf8Path::new("BP/NEW/copy")
            )
            .await
            .unwrap(),
            dir.path().join("bp").is_dir()
        );
        std::fs::create_dir(dir.path().join("Ä")).unwrap();
        if !dir.path().join("ä").is_dir() {
            std::fs::create_dir(dir.path().join("ä")).unwrap();
            assert!(
                !copies_into_source(&draft, Utf8Path::new("Ä"), Utf8Path::new("ä/next"))
                    .await
                    .unwrap()
            );
        }
        if !dir.path().join("bp").is_dir() {
            std::fs::create_dir(dir.path().join("bp")).unwrap();
            assert!(
                !copies_into_source(&draft, Utf8Path::new("BP"), Utf8Path::new("bp/next"))
                    .await
                    .unwrap()
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn copying_into_a_linked_child_rejects_missing_intermediate_folders() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("BP")).unwrap();
        std::os::unix::fs::symlink("BP", dir.path().join("alias")).unwrap();
        let request = ProjectPathTransferRequest {
            root_path: dir.path().to_str().unwrap().into(),
            from: "BP".into(),
            to: "alias/new/copy".into(),
        };
        let result = handle(&NativeHost::new(), FsRequest::CopyPath(request)).await;
        assert_eq!(result.unwrap_err().code, ErrorCode::InvalidInput);
        assert!(!dir.path().join("BP/new").exists());

        let draft = salp_workspace::DraftFs::new(
            std::sync::Arc::new(salp_fs::NativeFs::new(dir.path())),
            "draft",
        );
        draft.create("Test", None).await.unwrap();
        draft
            .write(Utf8Path::new("alias/new/pending.json"), b"{}")
            .await
            .unwrap();
        // The bundler must still see the draft-only folder through its
        // authored name, even though its target lies under BP.
        assert_eq!(
            draft.canonicalize(Utf8Path::new("alias")).await.unwrap(),
            "alias"
        );
        assert_eq!(
            draft.resolve_target(Utf8Path::new("alias")).await.unwrap(),
            "BP"
        );
        std::fs::create_dir(dir.path().join("BP/child")).unwrap();
        std::os::unix::fs::symlink("BP/child", dir.path().join("removed")).unwrap();
        draft
            .remove_dir_all(Utf8Path::new("removed"))
            .await
            .unwrap();
        assert!(
            copies_into_source(&draft, Utf8Path::new("BP"), Utf8Path::new("removed/copy"))
                .await
                .unwrap()
        );
        draft
            .write(Utf8Path::new("BP/fresh/pending.json"), b"{}")
            .await
            .unwrap();
        assert!(copies_into_source(
            &draft,
            Utf8Path::new("BP/fresh"),
            Utf8Path::new("alias/fresh/copy")
        )
        .await
        .unwrap());
        for path in ["alias/copy", "alias/new/copy"] {
            assert!(
                copies_into_source(&draft, Utf8Path::new("BP"), Utf8Path::new(path))
                    .await
                    .unwrap()
            );
        }
    }

    #[cfg(feature = "build")]
    #[tokio::test]
    async fn template_export_rejects_an_absolute_world_glob() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let fs = salp_fs::MemFs::with_files([("maps/demo/level.dat", "level")]);
        let mut config =
            parse_project_config(r#"{"name":"demo","packs":{},"worlds":["./maps/*"]}"#).unwrap();
        let (_, files) = load_template_world(&fs, root, "maps/demo", &config)
            .await
            .unwrap();
        assert_eq!(files["level.dat"], b"level");
        config.worlds = Some(vec!["/maps/*".into()]);
        let result = load_template_world(&fs, root, "maps/demo", &config).await;
        assert_eq!(result.unwrap_err().code, ErrorCode::InvalidInput);
    }

    #[tokio::test]
    async fn round_trips_and_copies_directories() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().to_string_lossy().into_owned();
        let host = NativeHost::new();
        create_directory(&host, request(&root, "BP/entities"))
            .await
            .unwrap();
        write_text(
            &host,
            ProjectWriteRequest {
                root_path: root.clone(),
                path: "BP/entities/demo.json".into(),
                content: "{\"ok\":true}\n".into(),
            },
        )
        .await
        .unwrap();
        copy_path(
            &host,
            ProjectPathTransferRequest {
                root_path: root.clone(),
                from: "BP/entities".into(),
                to: "RP/entities-copy".into(),
            },
        )
        .await
        .unwrap();
        let contents = read_text(&host, &root, "RP/entities-copy/demo.json")
            .await
            .unwrap();
        assert_eq!(contents, "{\"ok\":true}\n");
        let FsResponse::Entries { entries } =
            list_entries(&host, request(&root, "BP")).await.unwrap()
        else {
            panic!("expected entries");
        };
        assert!(entries
            .iter()
            .any(|entry| entry.name == "entities" && entry.kind == FsEntryKind::Directory));
    }

    #[tokio::test]
    async fn rename_creates_missing_destination_parents() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("a.json"), b"{}").unwrap();
        let root = dir.path().to_string_lossy().into_owned();
        rename_path(
            &NativeHost::new(),
            ProjectPathTransferRequest {
                root_path: root,
                from: "a.json".into(),
                to: "new/nested/a.json".into(),
            },
        )
        .await
        .unwrap();
        assert!(!dir.path().join("a.json").exists());
        assert_eq!(
            std::fs::read(dir.path().join("new/nested/a.json")).unwrap(),
            b"{}"
        );
    }

    #[tokio::test]
    async fn rename_never_replaces_anything() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path();
        std::fs::create_dir_all(project.join("archive/empty")).unwrap();
        std::fs::write(project.join("a.json"), "ours").unwrap();
        std::fs::write(project.join("archive/a.json"), "theirs").unwrap();
        let root = project.to_str().unwrap();
        let draft = salp_workspace::draft_root(root, "moth");
        let service = crate::Service::new(NativeHost::new());
        let opened = service.open_draft(salp_protocol::DraftOpenRequest {
            root_path: root.into(),
            id: "moth".into(),
            title: String::new(),
        });
        opened.await.unwrap();
        for root in [root, draft.as_str()] {
            let rename = |from: &str, to: &str| {
                service.handle(salp_protocol::Request::Fs(FsRequest::RenamePath(
                    ProjectPathTransferRequest {
                        root_path: root.into(),
                        from: from.into(),
                        to: to.into(),
                    },
                )))
            };
            for to in ["archive/a.json", "archive/empty"] {
                let error = rename("a.json", to).await.unwrap_err();
                assert_eq!(error.message, format!("“{to}” already exists."));
            }
            assert!(rename("missing.json", "new/nested/a.json").await.is_err());
            let left = service.handle(salp_protocol::Request::Fs(FsRequest::PathExists(
                ProjectPathRequest {
                    root_path: root.into(),
                    path: "new".into(),
                },
            )));
            assert!(matches!(
                left.await.unwrap(),
                salp_protocol::Response::Fs(FsResponse::Exists { exists: false })
            ));
            assert_eq!(
                std::fs::read_to_string(project.join("a.json")).unwrap(),
                "ours"
            );
            assert_eq!(
                std::fs::read_to_string(project.join("archive/a.json")).unwrap(),
                "theirs"
            );
        }
        // Another case is another name, also where the disk ignores case.
        for (from, to) in [("a.json", "A.json"), ("archive", "Archive")] {
            let request = ProjectPathTransferRequest {
                root_path: root.into(),
                from: from.into(),
                to: to.into(),
            };
            rename_path(&NativeHost::new(), request).await.unwrap();
        }
        let names = std::fs::read_dir(project).unwrap();
        let names = names.map(|entry| entry.unwrap().file_name());
        let names = names.collect::<std::collections::BTreeSet<_>>();
        assert!(names.contains("A.json".as_ref() as &std::ffi::OsStr));
        assert!(names.contains("Archive".as_ref() as &std::ffi::OsStr));
    }

    #[tokio::test]
    async fn native_listings_include_ignored_and_hidden_directories() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy();
        std::fs::write(dir.path().join(".gitignore"), "private/\n").unwrap();
        let names = [
            "salp",
            "target",
            "node_modules",
            ".git",
            "private",
            "._folder",
            "__MACOSX",
        ];
        for parent in ["", "BP"] {
            for name in names {
                std::fs::create_dir_all(dir.path().join(parent).join(name)).unwrap();
            }
            let FsResponse::Entries { entries } =
                list_entries(&NativeHost::new(), request(&root, parent))
                    .await
                    .unwrap()
            else {
                panic!("expected entries");
            };
            for name in names {
                assert!(
                    entries
                        .iter()
                        .any(|entry| entry.name == name && entry.kind == FsEntryKind::Directory),
                    "{parent}/{name}"
                );
            }
        }
    }

    #[tokio::test]
    async fn listing_returns_authored_case_on_insensitive_volumes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let authored = dir.path().join("BP/Entities");
        std::fs::create_dir_all(&authored).unwrap();
        std::fs::write(authored.join("Boss.json"), b"{}").unwrap();
        if !dir.path().join("bp/entities").exists() {
            return; // case-sensitive volume: nothing to recover
        }
        let root = dir.path().to_string_lossy().into_owned();
        let FsResponse::Entries { entries } =
            list_entries(&NativeHost::new(), request(&root, "bp/entities"))
                .await
                .unwrap()
        else {
            panic!("expected entries");
        };
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "BP/Entities/Boss.json");
    }

    #[tokio::test]
    #[cfg(feature = "build")]
    async fn exports_a_project_world_as_mctemplate() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        std::fs::write(
            root.join("config.json"),
            r#"{
              "name": "demo",
              "description": "A world",
              "authors": ["", "Ada", { "name": " " }],
              "targetVersion": "1.21.0",
              "packs": { "behaviorPack": "BP" },
              "worlds": ["./worlds/*"]
            }"#,
        )
        .unwrap();
        std::fs::create_dir_all(root.join("worlds/demo")).unwrap();
        std::fs::write(root.join("worlds/demo/level.dat"), b"level-bytes").unwrap();
        std::fs::write(root.join("worlds/demo/levelname.txt"), b"Demo\n").unwrap();
        std::fs::create_dir_all(root.join("BP")).unwrap();
        std::fs::write(
            root.join("BP/manifest.json"),
            r#"{
              "format_version": 2,
              "header": {
                "name": "BP",
                "description": "BP",
                "uuid": "11111111-1111-4111-8111-111111111111",
                "version": [1, 0, 0]
              },
              "modules": [{
                "type": "data",
                "uuid": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                "version": [1, 0, 0]
              }]
            }"#,
        )
        .unwrap();
        let root_path = root.to_string_lossy().into_owned();
        let service = crate::Service::new(NativeHost::new());
        let export = |mode, world: &str| salp_protocol::ExportRequest {
            path: root_path.clone(),
            mode: Some(mode),
            format: Some(salp_protocol::ExportFormat::Mctemplate),
            world_path: Some(world.into()),
            ..Default::default()
        };
        let result = service
            .export(export(salp_protocol::BuildMode::Production, "worlds/demo"))
            .await
            .unwrap();
        let [major, minor, patch] = result.exports[0].version.unwrap();
        assert_eq!(
            result.exports[0].archives[0].name,
            format!("demo-v{major}_{minor}_{patch}.mctemplate")
        );
        let files = salp_export::extract_zip_entries(&result.exports[0].archives[0].bytes).unwrap();
        let names = files
            .iter()
            .map(|(path, _)| path.to_string())
            .collect::<Vec<_>>();
        assert!(names.iter().any(|path| path == "level.dat"));
        let (_, manifest) = files
            .iter()
            .find(|(path, _)| path.as_str() == "manifest.json")
            .unwrap();
        let manifest: serde_json::Value = serde_json::from_slice(manifest).unwrap();
        assert_eq!(manifest["metadata"]["authors"], serde_json::json!(["Ada"]));
        assert!(names
            .iter()
            .any(|path| path == "behavior_packs/BP/manifest.json"));
        assert!(!names.iter().any(|path| path.starts_with("worlds/")));

        service
            .export(export(salp_protocol::BuildMode::Debug, "worlds/demo"))
            .await
            .unwrap();

        let escaped = service
            .export(export(salp_protocol::BuildMode::Production, "BP"))
            .await
            .unwrap_err();
        assert_eq!(escaped.code, ErrorCode::InvalidInput);
    }
}

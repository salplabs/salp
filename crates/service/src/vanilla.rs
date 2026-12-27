//! Vanilla packs downloaded once from Mojang's full GitHub release ZIP.
//! Rendering and indexing read the verified local archive, never raw files.

use std::collections::{BTreeMap, VecDeque};
use std::io::{Cursor, Read};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use salp_bedrock::{BedrockProjectFile, ProjectIndexSession, VanillaLayer};
use salp_bedrock_catalog::{BedrockProjectSettings, PackRoots};
use salp_host::CacheStore;
use salp_knowledge::vanilla as samples;
use salp_protocol::{
    ErrorCode, HostError, MinecraftEdition, StorageArea, StorageEntry, VanillaCatalog,
    VanillaCatalogFile, VanillaCatalogRequest, VanillaRequest, VanillaResponse, VanillaStatus,
    VanillaVersion,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::host::{Host, HttpClient};

pub(crate) mod knowledge;

pub(crate) const ENTRY_LIMIT: usize = 256 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_EXPANDED_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 50_000;
const ARCHIVE_KEY: &str = "full-release-v1.zip";
const SOURCE_KEY: &str = "release-source-v1";
type Index = Arc<VanillaIndex>;

/// A release's index: its session for the feature catalog, and the same
/// packs as a layer every layered language query reads (definitions read
/// its indexed text).
struct VanillaIndex {
    session: Mutex<ProjectIndexSession>,
    layer: Arc<VanillaLayer>,
}

struct Recent<T> {
    limit: usize,
    entries: VecDeque<(String, T)>,
}

impl<T: Clone> Recent<T> {
    fn new(limit: usize) -> Self {
        Self {
            limit,
            entries: VecDeque::new(),
        }
    }

    fn get(&mut self, key: &str) -> Option<T> {
        let position = self.entries.iter().position(|(name, _)| name == key)?;
        let entry = self.entries.remove(position)?;
        let value = entry.1.clone();
        self.entries.push_front(entry);
        Some(value)
    }

    fn put(&mut self, key: String, value: T) {
        self.entries.retain(|(name, _)| *name != key);
        self.entries.push_front((key, value));
        self.entries.truncate(self.limit);
    }

    fn remove(&mut self, key: &str) {
        self.entries.retain(|(name, _)| name != key);
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Source {
    version: VanillaVersion,
    asset_id: u64,
    size: u64,
    sha256: String,
    url: String,
}

impl Source {
    fn valid(&self) -> bool {
        samples::valid_version(&self.version.version)
            && samples::valid_revision(&self.version.revision)
            && self.asset_id > 0
            && self.size > 0
            && self.size <= ENTRY_LIMIT as u64
            && samples::valid_sha256(&self.sha256)
            && self.url
                == samples::release_download_url(self.version.edition, &self.version.version)
    }
}

pub(crate) struct Pack {
    catalog: Arc<VanillaCatalog>,
    bytes: Arc<[u8]>,
    archive: Mutex<zip::ZipArchive<Cursor<Arc<[u8]>>>>,
    entries: BTreeMap<String, usize>,
}

impl Pack {
    fn open(source: &Source, bytes: Vec<u8>) -> Result<Self, HostError> {
        if bytes.len() as u64 != source.size || bytes.len() > ENTRY_LIMIT {
            return Err(invalid("The release ZIP does not match its published size"));
        }
        let digest = sha256(&bytes);
        if digest != source.sha256 {
            return Err(invalid(
                "The release ZIP does not match its published SHA256 digest",
            ));
        }
        let bytes: Arc<[u8]> = bytes.into();
        let mut archive = zip::ZipArchive::new(Cursor::new(Arc::clone(&bytes)))
            .map_err(|error| invalid(format!("Invalid vanilla release ZIP: {error}")))?;
        if archive.len() > MAX_ARCHIVE_ENTRIES {
            return Err(invalid("The vanilla release ZIP contains too many entries"));
        }
        let mut entries = BTreeMap::new();
        let mut sizes = BTreeMap::new();
        let mut expanded = 0u64;
        for index in 0..archive.len() {
            let entry = archive.by_index(index).map_err(crate::error::internal)?;
            let name = entry.name().map_err(crate::error::internal)?;
            let name = name.as_ref();
            if name.starts_with('/')
                || name.contains(':')
                || name.contains('\\')
                || name.chars().any(|character| character.is_control())
                || name
                    .trim_end_matches('/')
                    .split('/')
                    .any(|part| part.is_empty() || part == "." || part == "..")
                || entry
                    .unix_mode()
                    .is_some_and(|mode| mode & 0o170000 == 0o120000)
            {
                return Err(invalid(format!(
                    "Unsafe path in vanilla release ZIP: {name}"
                )));
            }
            expanded = expanded
                .checked_add(entry.size())
                .ok_or_else(|| invalid("Release ZIP size overflow"))?;
            if expanded > MAX_EXPANDED_BYTES {
                return Err(invalid(
                    "The vanilla release ZIP expands beyond the size limit",
                ));
            }
            if entry.is_dir() {
                continue;
            }
            if !name.starts_with("behavior_pack/") && !name.starts_with("resource_pack/") {
                continue;
            }
            let path = samples::pack_path(name)
                .filter(|path| path == name)
                .ok_or_else(|| {
                    invalid(format!("Invalid pack path in vanilla release ZIP: {name}"))
                })?;
            if entry.size() > MAX_FILE_BYTES {
                return Err(invalid(format!(
                    "{path} exceeds the vanilla file size limit"
                )));
            }
            if entries.insert(path.clone(), index).is_some() {
                return Err(invalid(format!(
                    "Duplicate file in vanilla release ZIP: {path}"
                )));
            }
            sizes.insert(path, entry.size());
        }
        for required in [
            "behavior_pack/manifest.json",
            "resource_pack/manifest.json",
            "resource_pack/blocks.json",
            "resource_pack/textures/terrain_texture.json",
        ] {
            if !entries.contains_key(required) {
                return Err(invalid(format!(
                    "The full vanilla release ZIP is missing {required}"
                )));
            }
        }
        let catalog = Arc::new(VanillaCatalog {
            version: source.version.clone(),
            files: sizes
                .into_iter()
                .map(|(path, size)| VanillaCatalogFile {
                    path,
                    size: Some(size),
                })
                .collect(),
        });
        Ok(Self {
            catalog,
            bytes,
            archive: Mutex::new(archive),
            entries,
        })
    }

    fn read(&self, path: &str) -> Result<Vec<u8>, HostError> {
        let index = self
            .entries
            .get(path)
            .ok_or_else(|| not_found(format!("The vanilla release has no file {path}")))?;
        let mut archive = lock(&self.archive);
        let mut entry = archive.by_index(*index).map_err(crate::error::internal)?;
        let expected = entry.size();
        let mut bytes = Vec::with_capacity(expected as usize);
        (&mut entry)
            .take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(crate::error::internal)?;
        if bytes.len() as u64 != expected || bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(invalid(format!("Invalid decompressed size for {path}")));
        }
        Ok(bytes)
    }

    /// An independent reader of this release's files. The archive shares
    /// its in-memory ZIP and central directory, so worker threads each
    /// inflate their own entries without taking the pack's lock per file.
    #[cfg(feature = "language")]
    pub(crate) fn reader(self: &Arc<Self>) -> PackReader {
        PackReader {
            archive: lock(&self.archive).clone(),
            pack: Arc::clone(self),
        }
    }
}

#[cfg(feature = "language")]
pub(crate) struct PackReader {
    archive: zip::ZipArchive<Cursor<Arc<[u8]>>>,
    pack: Arc<Pack>,
}

#[cfg(feature = "language")]
impl PackReader {
    /// Inflate the canonical pack file `path` into `bytes` (cleared first,
    /// capacity kept); false when the release has no such file.
    pub(crate) fn read_into(&mut self, path: &str, bytes: &mut Vec<u8>) -> bool {
        bytes.clear();
        let Some(&index) = self.pack.entries.get(path) else {
            return false;
        };
        let Ok(entry) = self.archive.by_index(index) else {
            return false;
        };
        let expected = entry.size();
        if expected > MAX_FILE_BYTES {
            return false;
        }
        bytes.reserve(expected as usize);
        entry.take(MAX_FILE_BYTES).read_to_end(bytes).is_ok() && bytes.len() as u64 == expected
    }
}

pub(crate) struct VanillaState {
    store: CacheStore,
    packs: Mutex<Recent<Arc<Pack>>>,
    indexes: Mutex<Recent<Index>>,
    progress: Arc<Mutex<Option<salp_protocol::VanillaDownloadProgress>>>,
    downloading: futures_util::lock::Mutex<()>,
    building: futures_util::lock::Mutex<()>,
}

impl Default for VanillaState {
    fn default() -> Self {
        Self::with_store(CacheStore::new(StorageArea::Vanilla.path(), ENTRY_LIMIT))
    }
}

impl VanillaState {
    pub(crate) fn with_store(store: CacheStore) -> Self {
        Self {
            store,
            packs: Mutex::new(Recent::new(1)),
            indexes: Mutex::new(Recent::new(2)),
            progress: Arc::default(),
            downloading: futures_util::lock::Mutex::new(()),
            building: futures_util::lock::Mutex::new(()),
        }
    }

    fn partition(&self, version: &VanillaVersion) -> Result<CacheStore, HostError> {
        self.store
            .partition(&partition_of(version))
            .map_err(crate::error::internal)
    }

    fn forget(&self, partition: &str) {
        lock(&self.packs).remove(partition);
        lock(&self.indexes).remove(partition);
    }
}

fn set_progress(
    state: &VanillaState,
    edition: MinecraftEdition,
    version: &str,
    phase: &str,
    completed: u64,
    total: u64,
) {
    *lock(&state.progress) = Some(salp_protocol::VanillaDownloadProgress {
        edition,
        version: version.into(),
        phase: phase.into(),
        completed,
        total,
    });
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Numeric game-version order. Unparsable version parts count as 0.
fn version_order(version: &str) -> Vec<u32> {
    version
        .split('.')
        .map(|part| part.parse().unwrap_or(0))
        .collect()
}

fn partition_of(version: &VanillaVersion) -> String {
    samples::partition_name(version.edition, &version.version, &version.revision)
}

fn invalid(message: impl Into<String>) -> HostError {
    HostError::new(ErrorCode::InvalidInput, message)
}
fn not_found(message: impl Into<String>) -> HostError {
    HostError::new(ErrorCode::NotFound, message)
}

fn github_error(error: HostError, what: &str) -> HostError {
    let status = if error.code == ErrorCode::NotFound {
        Some(404)
    } else {
        error
            .message
            .rsplit_once("HTTP ")
            .and_then(|(_, rest)| rest.get(..3)?.parse::<u16>().ok())
    };
    let message = match status {
        Some(403 | 429) => format!(
            "GitHub is rate limiting vanilla release metadata while reading {what}; try again later"
        ),
        Some(404) => format!("{what} does not exist in Mojang/bedrock-samples"),
        _ => format!("Could not read {what}: {}", error.message),
    };
    HostError::new(
        if status == Some(404) {
            ErrorCode::NotFound
        } else {
            error.code
        },
        message,
    )
}

fn network<H: Host + ?Sized>(host: &H) -> Result<&dyn HttpClient, HostError> {
    host.http().ok_or_else(|| {
        HostError::unsupported(
            "Uncached vanilla releases need network access, which this host does not provide",
        )
    })
}

/// The installed release an edition and version select: that version, else the
/// newest on the edition.
fn selected_release(
    entries: &[StorageEntry],
    request: &VanillaCatalogRequest,
) -> Result<Option<VanillaVersion>, HostError> {
    let edition = request.edition.unwrap_or_default();
    let requested = requested_version(request)?;
    Ok(entries
        .iter()
        .filter(|entry| {
            entry.area == StorageArea::Vanilla
                && entry.revision.is_some()
                && entry.edition.as_deref() == Some(edition.as_str())
                && requested
                    .as_ref()
                    .is_none_or(|version| entry.version.as_ref() == Some(version))
        })
        .max_by_key(|entry| version_order(entry.version.as_deref().unwrap_or_default()))
        .map(|entry| VanillaVersion {
            edition,
            version: entry.version.clone().unwrap_or_default(),
            revision: entry.revision.clone().unwrap_or_default(),
        }))
}

fn requested_version(request: &VanillaCatalogRequest) -> Result<Option<String>, HostError> {
    let Some(version) = request.version.as_deref().map(str::trim) else {
        return Ok(None);
    };
    if version.is_empty() || version.eq_ignore_ascii_case("latest") {
        return Ok(None);
    }
    let version = version.strip_prefix('v').unwrap_or(version);
    if !samples::valid_version(version) {
        return Err(invalid(format!(
            "'{version}' is not a vanilla pack version such as 1.26.60.5"
        )));
    }
    Ok(Some(version.to_owned()))
}

async fn selected_installed_release(
    state: &VanillaState,
    request: &VanillaCatalogRequest,
) -> Result<Option<VanillaVersion>, HostError> {
    selected_release(&release_entries(state, true).await?, request)
}

pub(crate) async fn handle<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    request: VanillaRequest,
) -> Result<VanillaResponse, HostError> {
    match request {
        VanillaRequest::Releases => {
            let body = network(host)?
                .get("https://api.github.com/repos/Mojang/bedrock-samples/releases?per_page=100")
                .await
                .map_err(|error| github_error(error, "the vanilla release list"))?;
            let mut releases: Vec<_> = samples::parse_release_list(&body)
                .map_err(invalid)?
                .into_iter()
                .filter(|release| release.bytes <= ENTRY_LIMIT as u64)
                .collect();
            // GitHub lists by publish date, so a hotfix for an older version can
            // come first. Clients install the first release of an edition as Latest.
            releases
                .sort_by_cached_key(|release| std::cmp::Reverse(version_order(&release.version)));
            Ok(VanillaResponse::Releases { releases })
        }
        VanillaRequest::Progress => Ok(VanillaResponse::Progress {
            progress: lock(&state.progress).clone(),
        }),
        VanillaRequest::Download(request) => {
            let version = requested_version(&request)?
                .ok_or_else(|| invalid("Choose a release to install"))?;
            let edition = request.edition.unwrap_or_default();
            let _download = state.downloading.lock().await;
            set_progress(state, edition, &version, "resolving", 0, 0);
            let pack = async {
                let source = resolve_source(host, state, edition, &version).await?;
                ready(host, state, source).await
            }
            .await;
            // A failed attempt must not leave its phase for the next poll.
            if pack.is_err() {
                *lock(&state.progress) = None;
            }
            Ok(VanillaResponse::Catalog(pack?.catalog.as_ref().clone()))
        }
        VanillaRequest::InstalledCatalog(version) => {
            let pack = trusted(host, state, &version).await?;
            Ok(VanillaResponse::Catalog(pack.catalog.as_ref().clone()))
        }
        VanillaRequest::Catalog(request) => {
            let version = selected_installed_release(state, &request).await?
                .ok_or_else(|| {
                    not_found(
                        "Install this release in Settings > Vanilla Packs before using vanilla files",
                    )
                })?;
            let pack = trusted(host, state, &version).await?;
            Ok(VanillaResponse::Catalog(pack.catalog.as_ref().clone()))
        }
        VanillaRequest::InstallArchive(request) => {
            let (edition, version) =
                samples::parse_archive_name(&request.file_name).ok_or_else(|| {
                    invalid(format!(
                        "'{}' is not an official release ZIP. Choose a bedrock-samples-v<version>-full.zip from the release page.",
                        request.file_name
                    ))
                })?;
            if request.contents.len() > ENTRY_LIMIT {
                return Err(invalid(format!(
                    "The release ZIP exceeds the {} MiB limit",
                    ENTRY_LIMIT / 1024 / 1024
                )));
            }
            let _download = state.downloading.lock().await;
            set_progress(state, edition, &version, "resolving", 0, 0);
            let pack = async {
                let source = resolve_source(host, state, edition, &version).await?;
                install(host, state, source, request.contents.into_vec()).await
            }
            .await;
            if pack.is_err() {
                *lock(&state.progress) = None;
            }
            Ok(VanillaResponse::Catalog(pack?.catalog.as_ref().clone()))
        }
        VanillaRequest::File(request) => {
            let path = samples::pack_path(&request.path)
                .ok_or_else(|| invalid("Not a canonical vanilla pack path"))?;
            let pack = trusted(host, state, &request.version).await?;
            let bytes = host.spawn_blocking(move || pack.read(&path)).await?;
            Ok(VanillaResponse::File {
                bytes: bytes.into(),
            })
        }
        VanillaRequest::Status(request) => Ok(VanillaResponse::Status(VanillaStatus {
            selected: selected_installed_release(state, &request).await?,
            max_archive_bytes: ENTRY_LIMIT as u64,
        })),
        VanillaRequest::FeatureCatalog(request) => {
            let pack = trusted(host, state, &request.version).await?;
            let index = index(host, state, pack).await?;
            let entries = host
                .spawn_blocking(move || Ok(lock(&index.session).feature_catalog(&request.kind)))
                .await?;
            Ok(VanillaResponse::FeatureCatalog { entries })
        }
    }
}

async fn source_from_cache(
    state: &VanillaState,
    edition: MinecraftEdition,
    version: &str,
) -> Option<Source> {
    let key = format!("release-v1:{}:{version}", edition.as_str());
    let bytes = state.store.read(&key).await.ok()??;
    let source: Source = serde_json::from_slice(&bytes).ok()?;
    (source.valid() && source.version.edition == edition && source.version.version == version)
        .then_some(source)
}

async fn resolve_source<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    edition: MinecraftEdition,
    version: &str,
) -> Result<Source, HostError> {
    if let Some(source) = source_from_cache(state, edition, version).await {
        return Ok(source);
    }
    let http = network(host)?;
    let tag = samples::tag(edition, version);
    let what = format!("vanilla release {tag}");
    let body = http
        .get(&samples::tag_ref_url(&tag))
        .await
        .map_err(|error| github_error(error, &what))?;
    let mut target = samples::parse_tag_ref(&body, &tag).map_err(crate::error::internal)?;
    let mut revision = None;
    for _ in 0..4 {
        match target {
            samples::TagTarget::Commit(commit) => {
                revision = Some(commit);
                break;
            }
            samples::TagTarget::Tag(object) => {
                let body = http
                    .get(&samples::tag_object_url(&object))
                    .await
                    .map_err(|error| github_error(error, &what))?;
                target = samples::parse_tag_object(&body).map_err(crate::error::internal)?;
            }
        }
    }
    let revision =
        revision.ok_or_else(|| invalid("The release tag does not resolve to a commit"))?;
    let body = http
        .get(&samples::release_url(edition, version))
        .await
        .map_err(|error| github_error(error, &what))?;
    let asset =
        samples::parse_release_archive(&body, edition, version).map_err(crate::error::internal)?;
    let source = Source {
        version: VanillaVersion {
            edition,
            version: version.into(),
            revision,
        },
        asset_id: asset.id,
        size: asset.size,
        sha256: asset.sha256,
        url: asset.url,
    };
    if !source.valid() {
        return Err(invalid(
            "The full vanilla release archive exceeds the size limit or has invalid metadata",
        ));
    }
    let bytes = serde_json::to_vec(&source).map_err(crate::error::json)?;
    state
        .store
        .write(
            &format!("release-v1:{}:{version}", edition.as_str()),
            &bytes,
        )
        .await
        .map_err(crate::error::internal)?;
    Ok(source)
}

async fn local_pack<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    source: &Source,
) -> Result<Option<Arc<Pack>>, HostError> {
    let name = partition_of(&source.version);
    if let Some(pack) = lock(&state.packs).get(&name) {
        return Ok(Some(pack));
    }
    let store = state.partition(&source.version)?;
    let Some(bytes) = store
        .read(ARCHIVE_KEY)
        .await
        .map_err(crate::error::internal)?
    else {
        return Ok(None);
    };
    let opening = source.clone();
    let pack = host
        .spawn_blocking(move || Pack::open(&opening, bytes))
        .await;
    match pack {
        Ok(pack) => {
            let marker = serde_json::to_vec(source).map_err(crate::error::json)?;
            // An installed release must open on a full or read-only disk.
            let current = store.read(SOURCE_KEY).await.ok().flatten();
            if current.as_ref() != Some(&marker) {
                store
                    .write(SOURCE_KEY, &marker)
                    .await
                    .map_err(crate::error::internal)?;
            }
            let pack = Arc::new(pack);
            lock(&state.packs).put(name, Arc::clone(&pack));
            Ok(Some(pack))
        }
        Err(_) => Ok(None),
    }
}

async fn install<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    source: Source,
    bytes: Vec<u8>,
) -> Result<Arc<Pack>, HostError> {
    set_progress(
        state,
        source.version.edition,
        &source.version.version,
        "unpack",
        0,
        1,
    );
    let validating = source.clone();
    let pack = Arc::new(
        host.spawn_blocking(move || Pack::open(&validating, bytes))
            .await?,
    );
    let paths = pack.entries.keys().cloned().collect::<Vec<_>>();
    let total = paths.len() as u64;
    for (index, paths) in paths.chunks(128).enumerate() {
        set_progress(
            state,
            source.version.edition,
            &source.version.version,
            "unpack",
            (index * 128) as u64,
            total,
        );
        salp_host::yield_now()
            .await
            .map_err(crate::error::internal)?;
        let reading = Arc::clone(&pack);
        let paths = paths.to_vec();
        host.spawn_blocking(move || {
            for path in paths {
                reading.read(&path)?;
            }
            Ok(())
        })
        .await?;
    }
    let store = state.partition(&source.version)?;
    store
        .write(ARCHIVE_KEY, &pack.bytes)
        .await
        .map_err(crate::error::internal)?;
    store
        .write(
            SOURCE_KEY,
            &serde_json::to_vec(&source).map_err(crate::error::json)?,
        )
        .await
        .map_err(crate::error::internal)?;
    let name = partition_of(&source.version);
    lock(&state.indexes).remove(&name);
    lock(&state.packs).put(name, Arc::clone(&pack));
    set_progress(
        state,
        source.version.edition,
        &source.version.version,
        "ready",
        1,
        1,
    );
    Ok(pack)
}

async fn ready<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    source: Source,
) -> Result<Arc<Pack>, HostError> {
    if let Some(pack) = local_pack(host, state, &source).await? {
        return Ok(pack);
    }
    let http = network(host)?;
    if http.requires_cors() {
        return Err(HostError::unsupported(format!(
            "GitHub release downloads do not allow browser cross-origin requests. Download the full ZIP from {} then choose Install ZIP.",
            source.url
        )));
    }
    let mut request = salp_host::HttpRequest::get(source.url.clone());
    request.max_bytes = ENTRY_LIMIT;
    request.timeout = Duration::from_secs(300);
    set_progress(
        state,
        source.version.edition,
        &source.version.version,
        "download",
        0,
        source.size,
    );
    let progress = Arc::clone(&state.progress);
    request.progress = Some(salp_host::HttpProgress(Arc::new(move |completed| {
        if let Some(progress) = lock(&progress).as_mut() {
            progress.completed = completed;
        }
    })));
    let bytes = http
        .fetch(request)
        .await
        .map_err(|error| github_error(error, "the full vanilla release ZIP"))?;
    install(host, state, source, bytes).await
}

async fn trusted<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    version: &VanillaVersion,
) -> Result<Arc<Pack>, HostError> {
    if !samples::valid_version(&version.version) || !samples::valid_revision(&version.revision) {
        return Err(invalid(
            "A vanilla version requires a game version and full lower-case commit SHA",
        ));
    }
    if let Some(pack) = lock(&state.packs).get(&partition_of(version)) {
        return Ok(pack);
    }
    let _download = state.downloading.lock().await;
    let source = source_from_cache(state, version.edition, &version.version)
        .await
        .ok_or_else(|| not_found("This vanilla release is not installed"))?;
    if source.version != *version {
        return Err(invalid(format!(
            "Revision {} is not the {} vanilla release; its tag resolves to {}",
            version.revision,
            samples::label(version.edition, &version.version),
            source.version.revision
        )));
    }
    local_pack(host, state, &source)
        .await?
        .ok_or_else(|| not_found("This vanilla release is not installed"))
}

/// The layer of an installed release, indexing it on first use. Language
/// queries carrying the release layer it under the project.
#[cfg(any(test, feature = "language"))]
pub(crate) async fn layer<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    version: &VanillaVersion,
) -> Result<Arc<VanillaLayer>, HostError> {
    let pack = trusted(host, state, version).await?;
    Ok(Arc::clone(&index(host, state, pack).await?.layer))
}

/// An installed release's layer with the pack its answer paths read from.
#[cfg(feature = "language")]
pub(crate) async fn files<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    version: &VanillaVersion,
) -> Result<(Arc<Pack>, Arc<VanillaLayer>), HostError> {
    let pack = trusted(host, state, version).await?;
    let layer = Arc::clone(&index(host, state, Arc::clone(&pack)).await?.layer);
    Ok((pack, layer))
}

async fn index<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    pack: Arc<Pack>,
) -> Result<Index, HostError> {
    let name = partition_of(&pack.catalog.version);
    if let Some(index) = lock(&state.indexes).get(&name) {
        return Ok(index);
    }
    let _building = state.building.lock().await;
    if let Some(index) = lock(&state.indexes).get(&name) {
        return Ok(index);
    }
    let index = host
        .spawn_blocking(move || {
            let mut files = Vec::new();
            for file in &pack.catalog.files {
                let extension = file.path.rsplit_once('.').map(|(_, extension)| extension);
                // JSON is indexed; the base locale names features.
                let source = if extension
                    .is_some_and(|extension| matches!(extension, "json" | "jsonc"))
                    || file.path == "resource_pack/texts/en_US.lang"
                {
                    Arc::from(
                        String::from_utf8(pack.read(&file.path)?)
                            .map_err(crate::error::internal)?,
                    )
                } else {
                    Arc::from("")
                };
                files.push(BedrockProjectFile {
                    path: file.path.clone(),
                    source,
                });
            }
            let sources: Vec<(String, Arc<str>)> = files
                .iter()
                .filter(|file| !file.source.is_empty())
                .map(|file| (file.path.clone(), Arc::clone(&file.source)))
                .collect();
            let session = ProjectIndexSession::from_files(
                BedrockProjectSettings::default(),
                files,
                PackRoots {
                    behavior_pack: Some("behavior_pack".into()),
                    resource_pack: Some("resource_pack".into()),
                    ..PackRoots::default()
                },
            );
            let layer = Arc::new(
                VanillaLayer::new(pack.catalog.version.clone(), session.pack_layer())
                    .with_sources(sources),
            );
            Ok(Arc::new(VanillaIndex {
                session: Mutex::new(session),
                layer,
            }))
        })
        .await?;
    lock(&state.indexes).put(name, Arc::clone(&index));
    Ok(index)
}

/// Installed vanilla pack revisions, one storage entry per cache partition.
pub(crate) async fn storage_entries(state: &VanillaState) -> Result<Vec<StorageEntry>, HostError> {
    // Storage settings must still be able to remove the remnants of an installation.
    release_entries(state, false).await
}

async fn release_entries(
    state: &VanillaState,
    require_archive: bool,
) -> Result<Vec<StorageEntry>, HostError> {
    let mut entries = Vec::new();
    for partition in state
        .store
        .partitions()
        .await
        .map_err(crate::error::internal)?
    {
        let Some((edition, version, revision)) = samples::parse_partition_name(&partition.name)
        else {
            continue;
        };
        let store = state
            .store
            .partition(&partition.name)
            .map_err(crate::error::internal)?;
        let Some(bytes) = store
            .read(SOURCE_KEY)
            .await
            .map_err(crate::error::internal)?
        else {
            continue;
        };
        let Ok(source) = serde_json::from_slice::<Source>(&bytes) else {
            continue;
        };
        if !source.valid() || partition_of(&source.version) != partition.name {
            continue;
        }
        if require_archive
            && !store
                .contains(ARCHIVE_KEY)
                .await
                .map_err(crate::error::internal)?
        {
            continue;
        }
        let mut entry = StorageEntry::new(
            StorageArea::Vanilla,
            &partition.name,
            samples::label(edition, &version),
        );
        entry.bytes = partition.bytes;
        entry.files = Some(partition.entries);
        entry.edition = Some(edition.as_str().into());
        entry.version = Some(version);
        entry.revision = Some(revision);
        entries.push(entry);
    }
    Ok(entries)
}

/// Remove one installed revision by its partition name.
pub(crate) async fn remove_revision(
    state: &VanillaState,
    partition: &str,
) -> Result<(), HostError> {
    if samples::parse_partition_name(partition).is_none() {
        return Err(invalid(format!(
            "'{partition}' is not an installed vanilla release"
        )));
    }
    let _download = state.downloading.lock().await;
    state.forget(partition);
    state
        .store
        .remove_partition(partition)
        .await
        .map_err(crate::error::internal)
}

/// Never called: compiling it proves native vanilla futures are `Send`. The
/// leading underscore keeps it out of the dead-code lint.
#[cfg(not(target_arch = "wasm32"))]
fn _vanilla_futures_are_send<H: Host>(host: &H, state: &VanillaState, request: VanillaRequest) {
    fn send<T: Send>(_: T) {}
    send(handle(host, state, request));
}

#[cfg(test)]
mod tests;

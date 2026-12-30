//! Official server downloads, cached once per platform, edition and version.

use salp_syntax::Order as _;
use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use salp_protocol::MinecraftEdition;

use crate::paths::versions_root;
use crate::{BdsError, Result};

const LINKS_URL: &str = "https://net-secondary.web.minecraft-services.net/api/v1.0/download/links";
const DOWNLOAD_HOST: &str = "https://www.minecraft.net/bedrockdedicatedserver";
const COMPLETE_MARKER: &str = ".salp_complete";

/// Server build to download. macOS hosts run the Linux build in their guest.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServerPlatform {
    Linux,
    Windows,
}

impl ServerPlatform {
    pub fn host() -> Self {
        if cfg!(target_os = "windows") {
            Self::Windows
        } else {
            Self::Linux
        }
    }

    fn slug(self) -> &'static str {
        match self {
            Self::Linux => "linux",
            Self::Windows => "windows",
        }
    }

    fn from_slug(slug: &str) -> Option<Self> {
        match slug {
            "linux" => Some(Self::Linux),
            "windows" => Some(Self::Windows),
            _ => None,
        }
    }

    fn link_type(self, edition: MinecraftEdition) -> &'static str {
        match (self, edition) {
            (Self::Linux, MinecraftEdition::Stable) => "serverBedrockLinux",
            (Self::Linux, MinecraftEdition::Preview) => "serverBedrockPreviewLinux",
            (Self::Windows, MinecraftEdition::Stable) => "serverBedrockWindows",
            (Self::Windows, MinecraftEdition::Preview) => "serverBedrockPreviewWindows",
        }
    }

    fn download_folder(self, edition: MinecraftEdition) -> &'static str {
        match (self, edition) {
            (Self::Linux, MinecraftEdition::Stable) => "bin-linux",
            (Self::Linux, MinecraftEdition::Preview) => "bin-linux-preview",
            (Self::Windows, MinecraftEdition::Stable) => "bin-win",
            (Self::Windows, MinecraftEdition::Preview) => "bin-win-preview",
        }
    }

    pub fn executable(self) -> &'static str {
        match self {
            Self::Linux => "bedrock_server",
            Self::Windows => "bedrock_server.exe",
        }
    }
}

pub(crate) fn validate_version(version: &str) -> Result<()> {
    let valid = !version.is_empty()
        && version.len() <= 32
        && version.split('.').count() >= 3
        && version
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()));
    if valid {
        Ok(())
    } else {
        Err(BdsError::InvalidInput(format!(
            "`{version}` is not a Bedrock server version such as 1.21.120.4"
        )))
    }
}

fn compare_versions(a: &str, b: &str) -> Ordering {
    let parts = |value: &str| -> Vec<u64> {
        value
            .split('.')
            .map(|part| part.parse().unwrap_or(0))
            .collect()
    };
    parts(a).cmp(&parts(b))
}

fn version_directory(
    root: &Path,
    platform: ServerPlatform,
    edition: MinecraftEdition,
    version: &str,
) -> PathBuf {
    versions_root(root).join(format!(
        "{}_{}_{version}",
        platform.slug(),
        edition.as_str()
    ))
}

/// Downloaded versions for a platform and edition, newest first.
pub fn installed_versions(
    root: &Path,
    platform: ServerPlatform,
    edition: MinecraftEdition,
) -> Vec<String> {
    let prefix = format!("{}_{}_", platform.slug(), edition.as_str());
    let mut versions: Vec<String> = std::fs::read_dir(versions_root(root))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.path().join(COMPLETE_MARKER).is_file())
        .filter_map(|entry| {
            entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix(&prefix))
                .filter(|version| validate_version(version).is_ok())
                .map(str::to_owned)
        })
        .collect();
    versions.order_by(|a, b| compare_versions(b, a));
    versions
}

/// One complete server download kept in the shared versions folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerDownload {
    /// Directory name, e.g. `linux_stable_1.21.120.4`; stable across runs.
    pub id: String,
    pub platform: ServerPlatform,
    pub edition: MinecraftEdition,
    pub version: String,
    pub bytes: u64,
}

/// `linux_stable_1.21.120.4` → its platform, edition and version.
pub fn parse_download_id(id: &str) -> Option<(ServerPlatform, MinecraftEdition, String)> {
    let mut parts = id.splitn(3, '_');
    let platform = ServerPlatform::from_slug(parts.next()?)?;
    let edition = parts.next()?;
    let edition = [MinecraftEdition::Stable, MinecraftEdition::Preview]
        .into_iter()
        .find(|candidate| candidate.as_str() == edition)?;
    let version = parts.next()?;
    validate_version(version).ok()?;
    Some((platform, edition, version.to_owned()))
}

/// Every complete download on this machine, newest first within each edition.
pub fn downloads(root: &Path) -> Vec<ServerDownload> {
    let mut downloads: Vec<ServerDownload> = std::fs::read_dir(versions_root(root))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.path().join(COMPLETE_MARKER).is_file())
        .filter_map(|entry| {
            let id = entry.file_name().to_str()?.to_owned();
            let (platform, edition, version) = parse_download_id(&id)?;
            Some(ServerDownload {
                bytes: salp_host::tree_size(&entry.path()).0,
                id,
                platform,
                edition,
                version,
            })
        })
        .collect();
    downloads.order_by(|a, b| {
        a.platform
            .slug()
            .cmp(b.platform.slug())
            .then(a.edition.as_str().cmp(b.edition.as_str()))
            .then_with(|| compare_versions(&b.version, &a.version))
    });
    downloads
}

/// Remove one download. Instances keep their hard-linked copies, so worlds
/// and installed servers stay intact; the version downloads again on demand.
#[cfg(test)]
fn remove_download(root: &Path, id: &str) -> Result<()> {
    match take_download(root, id)? {
        Some(removed) => crate::instance::remove_path(&removed),
        None => Ok(()),
    }
}

/// Move a download aside so a concurrent start re-downloads instead of
/// linking a half-removed tree. Returns the folder still to delete.
pub(crate) fn take_download(root: &Path, id: &str) -> Result<Option<PathBuf>> {
    if parse_download_id(id).is_none() {
        return Err(BdsError::InvalidInput(format!(
            "`{id}` is not a Bedrock server download"
        )));
    }
    let directory = versions_root(root).join(id);
    let removed = versions_root(root).join(format!(".{id}.removed-{}", std::process::id()));
    match std::fs::rename(&directory, &removed) {
        Ok(()) => Ok(Some(removed)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(BdsError::io("Could not remove the server download")(error)),
    }
}

/// Newest version Mojang publishes for an edition, with its download URL.
pub fn latest_version(
    platform: ServerPlatform,
    edition: MinecraftEdition,
) -> Result<(String, String)> {
    let bytes = crate::http::get_bytes(LINKS_URL, "the Bedrock server version list", 1 << 20)?;
    parse_latest(&bytes, platform, edition)
}

fn parse_latest(
    bytes: &[u8],
    platform: ServerPlatform,
    edition: MinecraftEdition,
) -> Result<(String, String)> {
    let not_json = |error: String| BdsError::Archive(format!("version list is not JSON: {error}"));
    let text = std::str::from_utf8(bytes).map_err(|error| not_json(error.to_string()))?;
    let document = salp_json::JsonDocument::parse_strict(text, None)
        .map_err(|error| not_json(error.to_string()))?;
    let wanted = platform.link_type(edition);
    let url = document
        .root()
        .and_then(|root| root.pointer("/result/links"))
        .and_then(salp_json::JsonNode::as_array)
        .into_iter()
        .flatten()
        .find(|link| {
            link.get("downloadType")
                .and_then(salp_json::JsonNode::as_str)
                == Some(wanted)
        })
        .and_then(|link| link.get("downloadUrl"))
        .and_then(salp_json::JsonNode::as_str)
        .ok_or_else(|| BdsError::Archive(format!("version list has no `{wanted}` download")))?;
    let version = version_from_url(url, platform, edition)?;
    Ok((version, url.to_owned()))
}

/// Accept only official archive URLs and recover their version.
fn version_from_url(
    url: &str,
    platform: ServerPlatform,
    edition: MinecraftEdition,
) -> Result<String> {
    let prefix = format!(
        "{DOWNLOAD_HOST}/{}/bedrock-server-",
        platform.download_folder(edition)
    );
    url.strip_prefix(&prefix)
        .and_then(|rest| rest.strip_suffix(".zip"))
        .filter(|version| validate_version(version).is_ok())
        .map(str::to_owned)
        .ok_or_else(|| BdsError::Archive(format!("unexpected download URL {url}")))
}

fn download_url(platform: ServerPlatform, edition: MinecraftEdition, version: &str) -> String {
    format!(
        "{DOWNLOAD_HOST}/{}/bedrock-server-{version}.zip",
        platform.download_folder(edition)
    )
}

/// Resolve the requested version (or the newest one) and make sure it is
/// downloaded and extracted. Offline hosts fall back to the newest cached copy.
pub(crate) fn ensure_version(
    root: &Path,
    platform: ServerPlatform,
    edition: MinecraftEdition,
    requested: Option<&str>,
    resolved: &dyn Fn(&str),
    progress: &dyn Fn(String),
) -> Result<(String, PathBuf)> {
    let (version, url) = match requested {
        Some(version) => {
            validate_version(version)?;
            (version.to_owned(), download_url(platform, edition, version))
        }
        None => match latest_version(platform, edition) {
            Ok(latest) => latest,
            Err(error) => {
                let Some(cached) = installed_versions(root, platform, edition)
                    .into_iter()
                    .next()
                else {
                    return Err(error);
                };
                progress(format!(
                    "Could not check for a newer server ({error}); using {cached}"
                ));
                let url = download_url(platform, edition, &cached);
                (cached, url)
            }
        },
    };
    resolved(&version);
    let directory = version_directory(root, platform, edition, &version);
    let Some(_lock) = download_lock(&directory)? else {
        return Ok((version, directory));
    };
    progress(format!(
        "Downloading Bedrock Dedicated Server {version} ({})…",
        edition.as_str()
    ));
    // Added to the name: what follows the last dot is part of the version.
    let archive = directory.with_added_extension("zip");
    crate::http::download(
        &url,
        &archive,
        &format!("Bedrock Dedicated Server {version}"),
        progress,
    )?;
    progress(format!("Extracting Bedrock Dedicated Server {version}…"));
    let extracted = extract(&archive, &directory, platform);
    let _ = std::fs::remove_file(&archive);
    extracted?;
    Ok((version, directory))
}

/// Hold through extraction and archive cleanup. A completed version
/// (including one published while waiting) needs no further work.
fn download_lock(directory: &Path) -> Result<Option<File>> {
    if directory.join(COMPLETE_MARKER).is_file() {
        return Ok(None);
    }
    // The archive and extraction directory belong to this version. Keep
    // the same lock file across runs so every waiter locks the same inode.
    std::fs::create_dir_all(directory.parent().expect("version directory has a parent"))
        .map_err(BdsError::io("Could not create the versions folder"))?;
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.with_added_extension("lock"))
        .map_err(BdsError::io("Could not open the server download lock"))?;
    lock.lock()
        .map_err(BdsError::io("Could not lock the server download"))?;
    if directory.join(COMPLETE_MARKER).is_file() {
        return Ok(None);
    }
    Ok(Some(lock))
}

fn extract(archive: &Path, directory: &Path, platform: ServerPlatform) -> Result<()> {
    let parent = directory.parent().expect("version directory has a parent");
    std::fs::create_dir_all(parent)
        .map_err(BdsError::io("Could not create the versions folder"))?;
    let staging = parent.join(format!(
        ".{}.staging-{}",
        directory.file_name().unwrap().to_string_lossy(),
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&staging);
    let installed = extract_to(archive, &staging, platform).and_then(|()| {
        let _ = std::fs::remove_dir_all(directory);
        std::fs::rename(&staging, directory)
            .map_err(BdsError::io("Could not install the server version"))
    });
    if installed.is_err() {
        let _ = std::fs::remove_dir_all(&staging);
    }
    installed
}

type ServerArchive = salp_export::ArchiveReader<'static>;

fn open_archive(path: &Path) -> Result<ServerArchive> {
    let file = File::open(path).map_err(BdsError::io("Could not open the server archive"))?;
    salp_export::open_archive(BufReader::new(file)).map_err(archive_error)
}

fn archive_error(error: impl std::fmt::Display) -> BdsError {
    BdsError::Archive(error.to_string())
}

struct ArchivedFile {
    index: usize,
    size: u64,
    path: PathBuf,
}

/// Create the directories of an archive in `target` and list its files, the
/// largest first. `None` if files could get in each other's way when they are
/// extracted at the same time, which those of a real server never do.
fn plan_extraction(archive: &Path, target: &Path) -> Result<Option<Vec<ArchivedFile>>> {
    let mut archive = open_archive(archive)?;
    let mut files = Vec::with_capacity(archive.len());
    let mut names = Vec::with_capacity(archive.len());
    let mut directories = BTreeSet::new();
    for index in 0..archive.len() {
        let entry = archive.by_index_raw(index).map_err(archive_error)?;
        let (Some(name), false) = (entry.enclosed_name(), entry.is_symlink()) else {
            return Ok(None);
        };
        if entry.is_dir() {
            directories.insert(name);
            continue;
        }
        if let Some(parent) = name.parent() {
            directories.insert(parent.to_owned());
        }
        // Some file systems take names that differ only in case for the same.
        names.push(name.to_string_lossy().to_lowercase());
        files.push(ArchivedFile {
            index,
            size: entry.size(),
            path: target.join(name),
        });
    }
    names.order();
    if names.windows(2).any(|pair| pair[0] == pair[1]) {
        return Ok(None);
    }
    for directory in directories {
        std::fs::create_dir_all(target.join(directory)).map_err(archive_error)?;
    }
    files.order_by_key(|file| std::cmp::Reverse(file.size));
    Ok(Some(files))
}

/// Extract up to 8 files at a time: more hardly helps, as the server itself is
/// most of an archive.
fn extract_files(archive: &Path, files: Vec<ArchivedFile>) -> Result<()> {
    let threads = std::thread::available_parallelism()
        .map_or(1, |count| count.get())
        .min(8);
    let next = AtomicUsize::new(0);
    let extract_some = || {
        let mut archive = open_archive(archive)?;
        while let Some(file) = files.get(next.fetch_add(1, Relaxed)) {
            if let Err(error) = extract_file(&mut archive, file) {
                // The others stop after their current file.
                next.store(files.len(), Relaxed);
                return Err(error);
            }
        }
        Ok(())
    };
    std::thread::scope(|scope| {
        let workers = (0..threads)
            .map(|_| scope.spawn(extract_some))
            .collect::<Vec<_>>();
        workers
            .into_iter()
            .try_for_each(|worker| worker.join().expect("extraction does not panic"))
    })
}

fn extract_file(archive: &mut ServerArchive, file: &ArchivedFile) -> Result<()> {
    let mut entry = archive.by_index(file.index).map_err(archive_error)?;
    let output = File::create_new(&file.path).map_err(archive_error)?;
    let mut output = std::io::BufWriter::with_capacity(256 * 1024, output);
    std::io::copy(&mut entry, &mut output).map_err(archive_error)?;
    let output = output.into_inner().map_err(archive_error)?;
    #[cfg(unix)]
    if let Some(mode) = entry.unix_mode() {
        use std::os::unix::fs::PermissionsExt;
        output
            .set_permissions(PermissionsExt::from_mode(mode & 0o7777))
            .map_err(archive_error)?;
    }
    drop(output);
    Ok(())
}

/// Extract a complete version into `staging`, which stays if that fails.
fn extract_to(archive: &Path, staging: &Path, platform: ServerPlatform) -> Result<()> {
    std::fs::create_dir_all(staging)
        .map_err(BdsError::io("Could not create the versions folder"))?;
    match plan_extraction(archive, staging)? {
        Some(files) => extract_files(archive, files)?,
        None => open_archive(archive)?
            .extract(staging)
            .map_err(archive_error)?,
    }
    let executable = staging.join(platform.executable());
    if !executable.is_file() {
        return Err(BdsError::Archive(format!(
            "missing {}",
            platform.executable()
        )));
    }
    crate::instance::make_executable(&executable)?;
    std::fs::write(staging.join(COMPLETE_MARKER), b"")
        .map_err(BdsError::io("Could not mark the server download complete"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINKS: &str = r#"{"result":{"links":[
        {"downloadType":"serverBedrockWindows","downloadUrl":"https://www.minecraft.net/bedrockdedicatedserver/bin-win/bedrock-server-1.21.120.4.zip"},
        {"downloadType":"serverBedrockLinux","downloadUrl":"https://www.minecraft.net/bedrockdedicatedserver/bin-linux/bedrock-server-1.21.120.4.zip"},
        {"downloadType":"serverBedrockPreviewLinux","downloadUrl":"https://www.minecraft.net/bedrockdedicatedserver/bin-linux-preview/bedrock-server-1.21.130.20.zip"}
    ]}}"#;

    #[test]
    fn parses_latest_versions_per_edition() {
        let (stable, _) = parse_latest(
            LINKS.as_bytes(),
            ServerPlatform::Linux,
            MinecraftEdition::Stable,
        )
        .unwrap();
        assert_eq!(stable, "1.21.120.4");
        let (preview, url) = parse_latest(
            LINKS.as_bytes(),
            ServerPlatform::Linux,
            MinecraftEdition::Preview,
        )
        .unwrap();
        assert_eq!(preview, "1.21.130.20");
        assert!(url.contains("bin-linux-preview"));
        assert!(parse_latest(
            LINKS.as_bytes(),
            ServerPlatform::Windows,
            MinecraftEdition::Preview
        )
        .is_err());
    }

    #[test]
    fn a_second_installer_reuses_the_completed_extraction() {
        let dir = tempfile::tempdir().unwrap();
        let directory = dir.path().join("linux_stable_1.21.120.4");
        let lock = download_lock(&directory).unwrap().unwrap();
        let other = File::options()
            .read(true)
            .write(true)
            .open(directory.with_added_extension("lock"))
            .unwrap();
        assert!(matches!(
            other.try_lock(),
            Err(std::fs::TryLockError::WouldBlock)
        ));
        std::thread::scope(|scope| {
            let second = scope.spawn(|| download_lock(&directory).unwrap());
            std::fs::create_dir(&directory).unwrap();
            std::fs::write(directory.join(COMPLETE_MARKER), "").unwrap();
            drop(lock);
            assert!(second.join().unwrap().is_none());
        });
    }

    #[test]
    fn a_failed_extraction_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("server.zip");
        let mut writer = zip::ZipWriter::new(std::fs::File::create(&archive).unwrap());
        let stored = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for name in ["bedrock_server", "release-notes.txt"] {
            writer.start_file(name, stored).unwrap();
            std::io::Write::write_all(&mut writer, b"contents").unwrap();
        }
        writer.finish().unwrap();
        // The second file no longer has its checksum.
        let mut bytes = std::fs::read(&archive).unwrap();
        let at = bytes.windows(8).rposition(|text| text == b"contents");
        bytes[at.unwrap()] = b'C';
        std::fs::write(&archive, bytes).unwrap();

        let versions = dir.path().join("versions");
        let directory = versions.join("linux_stable_1.21.120.4");
        assert!(extract(&archive, &directory, ServerPlatform::Linux).is_err());
        assert_eq!(std::fs::read_dir(&versions).unwrap().count(), 0);
    }

    #[test]
    fn extracts_files_with_their_folders_and_permissions() {
        let dir = tempfile::tempdir().unwrap();
        for unusual in [false, true] {
            let archive = dir.path().join("server.zip");
            let mut writer = zip::ZipWriter::new(File::create(&archive).unwrap());
            let options = zip::write::SimpleFileOptions::default();
            let mut files = (0..200)
                .map(|id| (format!("packs/{}/{id}.json", id % 7), 0o640))
                .collect::<Vec<_>>();
            files.push(("bedrock_server".into(), 0o744));
            writer.add_directory("empty/folder", options).unwrap();
            for (name, mode) in &files {
                writer
                    .start_file(name, options.unix_permissions(*mode))
                    .unwrap();
                std::io::Write::write_all(&mut writer, name.repeat(50).as_bytes()).unwrap();
            }
            if unusual {
                // Extracted one after the other, so the last one wins.
                for name in ["Twice", "twice"] {
                    writer.start_file(name, options).unwrap();
                    std::io::Write::write_all(&mut writer, name.as_bytes()).unwrap();
                }
            }
            writer.finish().unwrap();
            let target = dir.path().join("staging");
            assert_eq!(
                plan_extraction(&archive, &target).unwrap().is_none(),
                unusual
            );
            let version = dir.path().join(format!("versions/{unusual}"));
            extract(&archive, &version, ServerPlatform::Linux).unwrap();
            assert!(version.join("empty/folder").is_dir());
            assert!(version.join(COMPLETE_MARKER).is_file());
            for (name, mode) in &files {
                let path = version.join(name);
                assert_eq!(std::fs::read_to_string(&path).unwrap(), name.repeat(50));
                #[cfg(unix)]
                if name != "bedrock_server" {
                    use std::os::unix::fs::PermissionsExt;
                    let permissions = std::fs::metadata(&path).unwrap().permissions();
                    assert_eq!(permissions.mode() & 0o777, *mode);
                }
                let _ = mode;
            }
            if unusual {
                assert_eq!(
                    std::fs::read_to_string(version.join("twice")).unwrap(),
                    "twice"
                );
            }
        }
    }

    #[test]
    fn rejects_foreign_download_hosts() {
        assert!(version_from_url(
            "https://example.com/bin-linux/bedrock-server-1.0.0.zip",
            ServerPlatform::Linux,
            MinecraftEdition::Stable
        )
        .is_err());
    }

    #[test]
    fn lists_sizes_and_removes_downloads_without_touching_persistent_state() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "linux_stable_1.21.9.1",
            "linux_stable_1.21.100.1",
            "windows_preview_1.22.0.1",
        ] {
            let path = versions_root(dir.path()).join(name);
            std::fs::create_dir_all(path.join("bin")).unwrap();
            std::fs::write(path.join(COMPLETE_MARKER), b"").unwrap();
            std::fs::write(path.join("bin/bedrock_server"), b"12345").unwrap();
        }
        std::fs::create_dir_all(versions_root(dir.path()).join("linux_stable_1.21.200.1")).unwrap();
        let instance = crate::paths::instances_root(dir.path()).join("project-abc");
        std::fs::create_dir_all(&instance).unwrap();
        std::fs::write(instance.join("server.properties"), b"kept").unwrap();
        let guest = crate::paths::guest_root(dir.path());
        std::fs::create_dir_all(&guest).unwrap();
        std::fs::write(guest.join("disk.img"), b"guest").unwrap();
        crate::settings::record_eula_acceptance(dir.path()).unwrap();
        let listed = downloads(dir.path());
        assert_eq!(
            listed
                .iter()
                .map(|download| download.id.as_str())
                .collect::<Vec<_>>(),
            [
                "linux_stable_1.21.100.1",
                "linux_stable_1.21.9.1",
                "windows_preview_1.22.0.1"
            ]
        );
        assert!(listed.iter().all(|download| download.bytes == 5));
        remove_download(dir.path(), "linux_stable_1.21.9.1").unwrap();
        remove_download(dir.path(), "linux_stable_1.21.9.1").unwrap();
        assert!(remove_download(dir.path(), "../instances").is_err());
        assert!(remove_download(dir.path(), "linux_stable_..").is_err());
        assert_eq!(downloads(dir.path()).len(), 2);
        assert!(instance.join("server.properties").is_file());
        assert_eq!(std::fs::read(guest.join("disk.img")).unwrap(), b"guest");
        assert!(crate::settings::eula_accepted(dir.path()));
        assert_eq!(
            parse_download_id("windows_preview_1.22.0.1"),
            Some((
                ServerPlatform::Windows,
                MinecraftEdition::Preview,
                "1.22.0.1".into()
            ))
        );
    }

    #[test]
    fn old_download_directories_are_not_reused() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("bds/versions/linux_stable_1.21.120.4");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join(COMPLETE_MARKER), b"").unwrap();
        assert!(
            installed_versions(dir.path(), ServerPlatform::Linux, MinecraftEdition::Stable)
                .is_empty()
        );
        assert!(downloads(dir.path()).is_empty());
        assert!(legacy.join(COMPLETE_MARKER).is_file());
    }

    #[test]
    fn lists_complete_installs_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        for (name, complete) in [
            ("linux_stable_1.21.9.1", true),
            ("linux_stable_1.21.100.1", true),
            ("linux_stable_1.21.200.1", false),
            ("linux_preview_1.22.0.1", true),
        ] {
            let path = versions_root(dir.path()).join(name);
            std::fs::create_dir_all(&path).unwrap();
            if complete {
                std::fs::write(path.join(COMPLETE_MARKER), b"").unwrap();
            }
        }
        assert_eq!(
            installed_versions(dir.path(), ServerPlatform::Linux, MinecraftEdition::Stable),
            vec!["1.21.100.1".to_owned(), "1.21.9.1".to_owned()]
        );
    }
}

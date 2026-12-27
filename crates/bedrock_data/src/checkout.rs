//! The authored resources in a checkout: which files a bundle is built from,
//! and whether a built bundle still matches them.
//!
//! The packager records its exact input inventory in a stamp beside the
//! bundle. A checkout build compares that inventory with the files on disk
//! before using the bundle. The comparison only lists and stats files; content
//! is hashed only when a stat differs, so touching a file without changing it
//! costs one hash instead of a rebuild.

use crate::{data::error, BedrockDataError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const PREFIXES: &[&str] = &[
    "schema",
    "fileDefinition",
    "language",
    "lightningCache",
    "packSpider",
];
const ROOT_FILES: &[&str] = &[
    "packDefinitions.json",
    "experimentalGameplay.json",
    "formatVersions.json",
    "referenceKinds.json",
    "vanillaDefinitions.json",
    "vanillaMaterials.json",
];

/// The authored resources in this checkout.
pub fn source_directory() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../bedrock/bedrock_data")
}

/// Where `cargo bedrock-data` writes this checkout's bundle by default, and
/// where checkout builds find it. Derived from the manifest, so each worktree
/// has its own regardless of `CARGO_TARGET_DIR`.
pub fn default_bundle_directory() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .expect("Bedrock data crate is below the workspace root")
        .join("target/bedrock-data")
}

/// Path, length, modified nanoseconds and, on Unix, the inode change
/// time. Restoring the modification time after a copy still changes ctime.
type Listed = (String, u64, u64, Option<(i64, i64)>);

/// Every file below `directory` with one of `extensions`, listed as
/// `prefix/<relative path>`. One stat per file, taken from the listing.
fn walk(
    directory: &Path,
    prefix: &str,
    extensions: &[&str],
    out: &mut Vec<Listed>,
) -> io::Result<()> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => {
            return Err(io::Error::new(
                err.kind(),
                format!(
                    "unreadable Bedrock data directory {}: {err}",
                    directory.display()
                ),
            ))
        }
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let path = format!("{prefix}/{name}");
        if entry.file_type()?.is_dir() {
            walk(&entry.path(), &path, extensions, out)?;
        } else if Path::new(&*name)
            .extension()
            .is_some_and(|ext| extensions.iter().any(|wanted| ext == *wanted))
        {
            out.push(stat(path, &entry.metadata()?)?);
        }
    }
    Ok(())
}

/// Every packaged resource of `source` with its length and modified time,
/// sorted by bundle path.
fn list(source: &Path) -> io::Result<Vec<Listed>> {
    let mut files = Vec::new();
    for prefix in PREFIXES {
        walk(&source.join(prefix), prefix, &["json", "js"], &mut files)?;
    }
    // Only the voxel catalogs have a Rust reader; the IDE imports the other
    // studios' catalogs and images from the checkout at build time.
    walk(
        &source.join("studio/voxel"),
        "studio/voxel",
        &["json"],
        &mut files,
    )?;
    for name in ROOT_FILES {
        files.push(stat((*name).to_owned(), &fs::metadata(source.join(name))?)?);
    }
    files.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    Ok(files)
}

/// Bundle-relative `/` paths of every packaged resource, sorted bytewise.
pub fn resource_paths(source: &Path) -> io::Result<Vec<String>> {
    Ok(list(source)?.into_iter().map(|(path, ..)| path).collect())
}

/// Every packaged resource of `source`, keyed by bundle path.
pub fn read_sources(source: &Path) -> io::Result<BTreeMap<String, Vec<u8>>> {
    snapshot(source).map(|(sources, _)| sources)
}

/// Every packaged resource of `source` and the stamp of what was read. The
/// files are listed before they are read, so an edit landing in between
/// shows as a changed timestamp, and the next check compares content.
pub fn snapshot(source: &Path) -> io::Result<(BTreeMap<String, Vec<u8>>, Stamp)> {
    read_inventory(source, list(source)?)
}

fn read_inventory(
    source: &Path,
    files: Vec<Listed>,
) -> io::Result<(BTreeMap<String, Vec<u8>>, Stamp)> {
    let sources: BTreeMap<String, Vec<u8>> = files
        .iter()
        .map(|(path, ..)| {
            let bytes = fs::read(source.join(path))
                .map_err(|err| io::Error::new(err.kind(), format!("{path}: {err}")))?;
            Ok((path.clone(), bytes))
        })
        .collect::<io::Result<_>>()?;
    let digest = content_digest(
        sources
            .iter()
            .map(|(path, bytes)| (path.as_str(), bytes.as_slice())),
    );
    Ok((sources, Stamp { digest, files }))
}

/// Replace `path` with `bytes` in one rename, so readers never see a partial
/// file. An unchanged file keeps its timestamp.
pub fn write_atomically(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if fs::read(path).ok().as_deref() == Some(bytes) {
        return Ok(());
    }
    let mut temporary = path.as_os_str().to_owned();
    temporary.push(format!(".{}.tmp", std::process::id()));
    let temporary = PathBuf::from(temporary);
    fs::write(&temporary, bytes)?;
    fs::rename(&temporary, path).inspect_err(|_| {
        let _ = fs::remove_file(&temporary);
    })
}

/// The inventory a bundle was built from.
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stamp {
    /// [`content_digest`] of the inventory.
    digest: String,
    /// File metadata in path order.
    files: Vec<Listed>,
}

/// One hash over every inventory file's path, length and bytes.
fn content_digest<'a>(files: impl Iterator<Item = (&'a str, &'a [u8])>) -> String {
    let mut hasher = Sha256::new();
    for (path, bytes) in files {
        hasher.update(path.as_bytes());
        hasher.update([0]);
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    }
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn stat(path: String, metadata: &fs::Metadata) -> io::Result<Listed> {
    let modified = metadata
        .modified()?
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_nanos() as u64);
    #[cfg(unix)]
    let changed = {
        use std::os::unix::fs::MetadataExt;
        Some((metadata.ctime(), metadata.ctime_nsec()))
    };
    #[cfg(not(unix))]
    let changed = None;
    Ok((path, metadata.len(), modified, changed))
}

#[derive(Serialize, Deserialize)]
struct StampedBundle<T> {
    bundle_checksum: [u8; 32],
    #[serde(flatten)]
    inventory: T,
}

fn bundle_checksum(bundle: &[u8]) -> Option<[u8; 32]> {
    bundle.get(16..48)?.try_into().ok()
}

impl Stamp {
    /// The stamp file beside `bundle`.
    pub fn path(bundle: &Path) -> PathBuf {
        let mut name = bundle.as_os_str().to_owned();
        name.push(".stamp");
        PathBuf::from(name)
    }

    pub fn write(&self, bundle: &Path, bytes: &[u8]) -> io::Result<()> {
        let bundle_checksum = bundle_checksum(bytes)
            .ok_or_else(|| io::Error::other("cannot stamp a truncated Bedrock bundle"))?;
        let stamp = StampedBundle {
            bundle_checksum,
            inventory: self,
        };
        write_atomically(
            &Self::path(bundle),
            &serde_json::to_vec(&stamp).expect("stamp serializes"),
        )
    }

    /// Whether `source` still holds exactly the stamped inventory.
    fn matches(&self, source: &Path) -> io::Result<bool> {
        let files = list(source)?;
        if files.len() != self.files.len()
            || files
                .iter()
                .zip(&self.files)
                .any(|(current, stamped)| current.0 != stamped.0 || current.1 != stamped.1)
        {
            return Ok(false);
        }
        if files == self.files {
            return Ok(true);
        }
        // Touched files: their content decides.
        Ok(read_inventory(source, files)?.1.digest == self.digest)
    }
}

/// This checkout's bundle, as `cargo bedrock-data` wrote it, checked against
/// the sources. For tests and tools that load data without process discovery.
pub fn bundle() -> Result<crate::BedrockData, BedrockDataError> {
    let path = default_bundle_directory().join(crate::BEDROCK_BUNDLE_NAME);
    crate::BedrockData::read_file(&path, Some((&source_directory(), true)))
}

/// Verify a checkout's source inventory against the exact bundle bytes read.
/// Explicit release bundles may omit a stamp.
pub(crate) fn ensure_current(
    bundle: &Path,
    source: &Path,
    bytes: &[u8],
    require_stamp: bool,
) -> Result<(), BedrockDataError> {
    let stamp_path = Stamp::path(bundle);
    let invalid = |detail: &str| {
        error(format!(
            "{}: {detail}; run `cargo bedrock-data`",
            stamp_path.display()
        ))
    };
    let stamp = match fs::read(&stamp_path) {
        Ok(stamp) => stamp,
        Err(err) if err.kind() == io::ErrorKind::NotFound && !require_stamp => return Ok(()),
        Err(err) => return Err(invalid(&err.to_string())),
    };
    let stamp: StampedBundle<Stamp> =
        serde_json::from_slice(&stamp).map_err(|err| invalid(&err.to_string()))?;
    if bundle_checksum(bytes) != Some(stamp.bundle_checksum) {
        return Err(invalid("stamp belongs to a different Bedrock bundle"));
    }
    match stamp.inventory.matches(source) {
        Ok(true) => Ok(()),
        Ok(false) => Err(error(format!(
            "{} is older than {}; run `cargo bedrock-data`",
            bundle.display(),
            source.display()
        ))),
        Err(err) => Err(error(format!("{}: {err}", source.display()))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn checkout() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("data");
        fs::create_dir_all(source.join("schema")).unwrap();
        fs::write(source.join("schema/a.json"), "{}").unwrap();
        for name in ROOT_FILES {
            fs::write(source.join(name), "[]").unwrap();
        }
        (dir, source)
    }

    const BUNDLE: [u8; 48] = [0; 48];

    fn stamped(dir: &Path, source: &Path) -> PathBuf {
        let bundle = dir.join("bundle.bin");
        snapshot(source).unwrap().1.write(&bundle, &BUNDLE).unwrap();
        bundle
    }

    #[test]
    fn unchanged_and_touched_checkouts_are_current() {
        let (dir, source) = checkout();
        let bundle = stamped(dir.path(), &source);
        ensure_current(&bundle, &source, &BUNDLE, true).unwrap();
        let file = fs::File::options()
            .write(true)
            .open(source.join("schema/a.json"))
            .unwrap();
        file.set_modified(UNIX_EPOCH + std::time::Duration::from_secs(10))
            .unwrap();
        ensure_current(&bundle, &source, &BUNDLE, true).unwrap();
    }

    #[test]
    fn edited_added_and_removed_files_are_stale() {
        for change in ["edit", "add", "remove"] {
            let (dir, source) = checkout();
            let bundle = stamped(dir.path(), &source);
            match change {
                "edit" => fs::write(source.join("schema/a.json"), "{ }").unwrap(),
                "add" => fs::write(source.join("schema/b.json"), "{}").unwrap(),
                _ => fs::remove_file(source.join("schema/a.json")).unwrap(),
            }
            let err = ensure_current(&bundle, &source, &BUNDLE, true)
                .unwrap_err()
                .to_string();
            assert!(err.contains("cargo bedrock-data"), "{change}: {err}");
        }
    }

    #[test]
    fn same_length_edits_are_found_by_content() {
        let (dir, source) = checkout();
        let bundle = stamped(dir.path(), &source);
        let path = source.join("schema/a.json");
        fs::write(&path, "[]").unwrap();
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(UNIX_EPOCH + std::time::Duration::from_secs(10))
            .unwrap();
        assert!(ensure_current(&bundle, &source, &BUNDLE, true).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn same_length_edits_preserving_mtime_are_found_by_content() {
        let (dir, source) = checkout();
        let path = source.join("schema/a.json");
        let file = fs::File::options().write(true).open(&path).unwrap();
        let modified = UNIX_EPOCH + std::time::Duration::from_secs(10);
        file.set_modified(modified).unwrap();
        let changed = || {
            use std::os::unix::fs::MetadataExt;
            let info = file.metadata().unwrap();
            (info.ctime(), info.ctime_nsec())
        };
        let before = changed();
        let bundle = stamped(dir.path(), &source);
        fs::write(&path, "[]").unwrap();
        file.set_modified(modified).unwrap();
        // A filesystem tick can be longer than the entire edit.
        for delay in [1, 10, 100, 1000] {
            if changed() != before {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(delay));
            file.set_modified(modified).unwrap();
        }
        assert_ne!(changed(), before);
        assert_eq!(file.metadata().unwrap().modified().unwrap(), modified);
        assert!(ensure_current(&bundle, &source, &BUNDLE, true).is_err());
    }

    #[test]
    fn old_checkout_stamps_request_a_rebuild() {
        let (dir, source) = checkout();
        let bundle = stamped(dir.path(), &source);
        let path = Stamp::path(&bundle);
        let mut stamp: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        for entry in stamp["files"].as_array_mut().unwrap() {
            entry.as_array_mut().unwrap().truncate(3);
        }
        fs::write(&path, serde_json::to_vec(&stamp).unwrap()).unwrap();
        let error = ensure_current(&bundle, &source, &BUNDLE, true).unwrap_err();
        assert!(error.to_string().contains("cargo bedrock-data"), "{error}");
    }

    #[test]
    fn unstamped_bundles_are_not_checked() {
        let (dir, source) = checkout();
        let bundle = dir.path().join("release.bin");
        ensure_current(&bundle, &source, &BUNDLE, false).unwrap();
        assert!(ensure_current(&bundle, &source, &BUNDLE, true).is_err());
    }

    #[test]
    fn a_stamp_cannot_describe_different_bundle_bytes() {
        let (dir, source) = checkout();
        let bundle = stamped(dir.path(), &source);
        let mut bytes = BUNDLE;
        bytes[16] = 1;
        let err = ensure_current(&bundle, &source, &bytes, true).unwrap_err();
        assert!(err.to_string().contains("different Bedrock bundle"));
    }
}

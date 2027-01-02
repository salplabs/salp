use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Read},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use salp_revision::Revision;
use sha2::{Digest, Sha256, Sha384, Sha512};

use super::ResolvedPackage;

pub(super) const MAX_ARCHIVE: usize = 16 * 1024 * 1024;
const MAX_EXPANDED: usize = 64 * 1024 * 1024;
const MAX_FILE: usize = 8 * 1024 * 1024;
const MAX_ENTRIES: usize = 8192;

#[derive(Clone, Debug)]
pub(super) struct PackageVersion {
    pub name: String,
    pub version: String,
    pub integrity: String,
}

#[derive(Debug)]
pub(super) struct Declarations {
    pub files: BTreeMap<String, Revision>,
}

pub(super) fn registry_url(url: &str) -> bool {
    url.strip_prefix("https://registry.npmjs.org/")
        .is_some_and(|path| !path.is_empty() && !path.contains(['\\', '\0', '\r', '\n', '#', '?']))
}

fn verify(bytes: &[u8], integrity: &str) -> Result<(), String> {
    for algorithm in ["sha512", "sha384", "sha256"] {
        let mut expected = Vec::new();
        for entry in integrity.split_whitespace() {
            let hash = entry.strip_prefix(algorithm);
            expected.extend(hash.and_then(|hash| hash.strip_prefix('-')));
        }
        if expected.is_empty() {
            continue;
        }
        let actual = match algorithm {
            "sha512" => Sha512::digest(bytes).to_vec(),
            "sha384" => Sha384::digest(bytes).to_vec(),
            _ => Sha256::digest(bytes).to_vec(),
        };
        let actual = STANDARD.encode(actual);
        // Options can follow the hash.
        if expected
            .iter()
            .any(|entry| entry.split('?').next() == Some(&actual))
        {
            return Ok(());
        }
        return Err("npm package integrity verification failed".into());
    }
    Err("npm package has no supported SHA-256/384/512 integrity hash".into())
}

struct Limited<R> {
    inner: R,
    remaining: usize,
}
impl<R: Read> Read for Limited<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        if self.remaining == 0 {
            return if self.inner.read(&mut [0u8])? == 0 {
                Ok(0)
            } else {
                Err(io::Error::other("npm archive exceeds expanded byte limit"))
            };
        }
        let length = buffer.len().min(self.remaining);
        let read = self.inner.read(&mut buffer[..length])?;
        self.remaining -= read;
        Ok(read)
    }
}

pub(super) fn decode(package: &PackageVersion, bytes: &[u8]) -> Result<Declarations, String> {
    if bytes.len() > MAX_ARCHIVE {
        return Err("npm archive exceeds compressed byte limit".into());
    }
    verify(bytes, &package.integrity)?;
    let gzip = flate2::read::GzDecoder::new(bytes);
    let mut archive = tar::Archive::new(Limited {
        inner: gzip,
        remaining: MAX_EXPANDED,
    });
    let mut files = BTreeMap::new();
    let mut seen = BTreeSet::new();
    let mut expanded = 0u64;
    let mut archive_root = None;
    let entries = archive
        .entries()
        .map_err(|error| format!("Invalid npm tar archive: {error}"))?;
    for (index, entry) in entries.enumerate() {
        if index >= MAX_ENTRIES {
            return Err("npm archive exceeds entry count limit".into());
        }
        let mut entry = entry.map_err(|error| format!("Invalid npm tar entry: {error}"))?;
        let raw = entry.path_bytes();
        let path = std::str::from_utf8(&raw).map_err(|_| "npm archive path is not UTF-8")?;
        if path.contains(['\\', ':', '\0'])
            || path.starts_with('/')
            || path.split('/').any(|part| part == ".." || part == ".")
        {
            return Err("npm archive contains an unsafe path".into());
        }
        let kind = entry.header().entry_type();
        // npm packs normally use package/, while DefinitelyTyped uses the
        // unscoped types-package name, sometimes with a major/minor suffix
        // (node/ or node v14.18/). Never mix roots.
        let (root, relative) = path.split_once('/').unwrap_or((path, ""));
        let types_root = package.name.strip_prefix("@types/").is_some_and(|name| {
            root == name
                || root
                    .strip_prefix(name)
                    .and_then(|rest| rest.strip_prefix(" v"))
                    .is_some_and(|version| {
                        version.split('.').all(|part| {
                            !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())
                        }) && (package.version == version
                            || package
                                .version
                                .strip_prefix(version)
                                .is_some_and(|rest| rest.starts_with('.')))
                    })
        });
        if root != "package" && !types_root {
            return Err("npm archive entry is outside its package root".into());
        }
        if archive_root.as_ref().is_some_and(|held| held != root) {
            return Err("npm archive contains mixed package roots".into());
        }
        archive_root.get_or_insert_with(|| root.to_owned());
        if kind.is_dir() {
            continue;
        }
        let path = relative.trim_end_matches('/').to_owned();
        if path.is_empty() {
            return Err("npm archive entry has no package-relative path".into());
        }
        if kind.as_byte() != b'0' && kind.as_byte() != 0 {
            return Err("npm archive contains links or non-regular files".into());
        }
        if !seen.insert(path.clone()) {
            return Err("npm archive contains duplicate paths".into());
        }
        let size = entry.size();
        expanded = expanded
            .checked_add(size)
            .ok_or("npm archive size overflow")?;
        if expanded > MAX_EXPANDED as u64 {
            return Err("npm archive exceeds expanded byte limit".into());
        }
        if crate::is_declaration(&path) || path.ends_with(".json") {
            if size > MAX_FILE as u64 {
                return Err("npm declaration exceeds file byte limit".into());
            }
            let mut source = String::with_capacity(size as usize);
            entry
                .read_to_string(&mut source)
                .map_err(|error| format!("Invalid npm declaration text: {error}"))?;
            files.insert(path, Revision::from(source));
        }
    }
    let manifest = salp_json::JsonDocument::parse_strict(
        files
            .get("package.json")
            .ok_or("npm archive has no package.json")?
            .clone(),
        None,
    )
    .map_err(|error| format!("Invalid npm package.json: {error}"))?;
    let field = |name: &str| {
        manifest
            .root()
            .and_then(|root| root.get(name))
            .and_then(salp_json::JsonNode::as_str)
    };
    if field("name") != Some(&package.name) || field("version") != Some(&package.version) {
        return Err("npm archive package identity differs from registry metadata".into());
    }
    Ok(Declarations { files })
}

/// The integrity of an archive on one line, then the archive.
pub(super) fn cache_encode(package: &PackageVersion, bytes: &[u8]) -> Vec<u8> {
    [package.integrity.as_bytes(), b"\n", bytes].concat()
}

pub(super) fn cache_decode(
    bytes: &[u8],
    name: &str,
    version: &str,
) -> Result<ResolvedPackage, String> {
    let end = bytes.iter().position(|byte| *byte == b'\n').unwrap_or(0);
    let package = PackageVersion {
        name: name.to_owned(),
        version: version.to_owned(),
        integrity: String::from_utf8_lossy(&bytes[..end]).into_owned(),
    };
    let declarations = decode(&package, bytes.get(end + 1..).unwrap_or_default())?;
    Ok(ResolvedPackage {
        package,
        declarations,
    })
}

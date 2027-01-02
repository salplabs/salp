//! Verifies and unpacks the archives of npm packages.

use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Read},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256, Sha384, Sha512};

/// The largest archive that [`unpack`] takes.
pub const MAX_ARCHIVE: usize = 16 * 1024 * 1024;
const MAX_EXPANDED: usize = 64 * 1024 * 1024;
const MAX_FILE: usize = 16 * 1024 * 1024;
const MAX_ENTRIES: usize = 8192;

/// Whether `url` is a file of the npm registry.
pub fn registry_url(url: &str) -> bool {
    url.strip_prefix("https://registry.npmjs.org/")
        .is_some_and(|path| !path.is_empty() && !path.contains(['\\', '\0', '\r', '\n', '#', '?']))
}

fn verify(bytes: &[u8], integrity: &str) -> Result<(), String> {
    for (algorithm, expected) in [
        ("sha512", Sha512::digest(bytes).to_vec()),
        ("sha384", Sha384::digest(bytes).to_vec()),
        ("sha256", Sha256::digest(bytes).to_vec()),
    ] {
        let entries = integrity
            .split_whitespace()
            .filter_map(|entry| entry.strip_prefix(&format!("{algorithm}-")))
            .collect::<Vec<_>>();
        if !entries.is_empty() {
            return if entries.iter().any(|entry| {
                STANDARD
                    .decode(entry.split('?').next().unwrap_or(entry))
                    .is_ok_and(|actual| actual == expected)
            }) {
                Ok(())
            } else {
                Err("npm package integrity verification failed".into())
            };
        }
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

/// The files of an archive whose bytes match the `integrity` of the registry,
/// by their paths in the package. `root` says which top folder is allowed,
/// which is `package` for most packages, and `keep` which files to return.
pub fn unpack(
    bytes: &[u8],
    integrity: &str,
    root: &dyn Fn(&str) -> bool,
    keep: &dyn Fn(&str) -> bool,
) -> Result<BTreeMap<String, Vec<u8>>, String> {
    if bytes.len() > MAX_ARCHIVE {
        return Err("npm archive exceeds compressed byte limit".into());
    }
    verify(bytes, integrity)?;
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
            || path
                .trim_end_matches('/')
                .split('/')
                .any(|part| matches!(part, "" | "." | ".."))
        {
            return Err("npm archive contains an unsafe path".into());
        }
        let kind = entry.header().entry_type();
        // Never mix roots.
        let (folder, relative) = path.split_once('/').unwrap_or((path, ""));
        if !root(folder) {
            return Err("npm archive entry is outside its package root".into());
        }
        if archive_root.as_ref().is_some_and(|held| held != folder) {
            return Err("npm archive contains mixed package roots".into());
        }
        archive_root.get_or_insert_with(|| folder.to_owned());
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
        if keep(&path) {
            if size > MAX_FILE as u64 {
                return Err("npm archive has a file that exceeds the byte limit".into());
            }
            let mut contents = Vec::with_capacity(size as usize);
            entry
                .read_to_end(&mut contents)
                .map_err(|error| format!("Invalid npm archive: {error}"))?;
            files.insert(path, contents);
        }
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut tar = tar::Builder::new(gzip);
        for (path, contents) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(contents.len() as u64);
            header.set_mode(0o644);
            // `set_path` refuses `..`, which a hostile archive can have.
            header.as_mut_bytes()[..path.len()].copy_from_slice(path.as_bytes());
            header.set_cksum();
            tar.append(&header, *contents).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap()
    }

    fn integrity(bytes: &[u8]) -> String {
        format!("sha512-{}", STANDARD.encode(Sha512::digest(bytes)))
    }

    fn files(bytes: &[u8]) -> Result<Vec<String>, String> {
        let found = unpack(
            bytes,
            &integrity(bytes),
            &|root| root == "package",
            &|path| path.ends_with(".json"),
        )?;
        Ok(found.into_keys().collect())
    }

    #[test]
    fn returns_wanted_files_of_a_matching_archive() {
        let bytes = archive(&[("package/a.json", b"{}"), ("package/b/c.js", b"")]);
        assert_eq!(files(&bytes).unwrap(), ["a.json"]);
        let other = integrity(b"other");
        let keep = &|_: &str| true;
        assert!(unpack(&bytes, &other, keep, keep)
            .unwrap_err()
            .contains("integrity"));
        assert!(unpack(&bytes, "sha1-AAAA", keep, keep).is_err());
    }

    #[test]
    fn refuses_paths_that_leave_the_package() {
        for path in [
            "package/../a.json",
            "/package/a.json",
            "package/a\\b.json",
            "other/a.json",
            "package/C:/a.json",
            "package//a.json",
            "package/b//a.json",
        ] {
            assert!(files(&archive(&[(path, b"{}")])).is_err(), "{path}");
        }
        let twice = archive(&[("package/a.json", b"1"), ("package/a.json", b"2")]);
        assert!(files(&twice).is_err());
    }
}

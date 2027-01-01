//! Pure zip encode/decode helpers shared by export and project archives.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Cursor, Read, Write};

use camino::{Utf8Path, Utf8PathBuf};
use icu_normalizer::DecomposingNormalizerBorrowed;
use miette::{miette, Result};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

/// Any archive input, so the ZIP reader is compiled once.
pub trait ArchiveInput: std::io::Read + std::io::Seek + Send {}
impl<T: std::io::Read + std::io::Seek + Send> ArchiveInput for T {}
pub type ArchiveReader<'a> = ZipArchive<Box<dyn ArchiveInput + 'a>>;

pub fn open_archive<'a>(
    input: impl ArchiveInput + 'a,
) -> zip::result::ZipResult<ArchiveReader<'a>> {
    ZipArchive::new(Box::new(input))
}

fn normalize_slashes(path: &str) -> String {
    if path.contains('\\') {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    }
}

/// Uncompressed bytes a part of an archive holds at least, so that small
/// archives are written in one go.
const MIN_PART_BYTES: usize = 128 << 10;

/// Zip `files` in path order. Parts of the archive are compressed on all cores
/// and joined, which gives the same bytes as writing it from start to end.
pub fn write_zip(files: &BTreeMap<String, Vec<u8>>, options: SimpleFileOptions) -> Result<Vec<u8>> {
    let files: Vec<_> = files
        .iter()
        .map(|(path, bytes)| (path.as_str(), bytes.as_slice()))
        .collect();
    write_zip_entries(&files, options)
}

/// Zip borrowed `(path, bytes)` entries in their given order.
///
/// Parts of the archive are compressed on all cores and joined, giving the
/// same bytes as writing from start to end without requiring callers to clone
/// entry payloads into an owned map.
pub fn write_zip_entries(files: &[(&str, &[u8])], options: SimpleFileOptions) -> Result<Vec<u8>> {
    let parts = parts(files);
    if let [] | [_] = parts.as_slice() {
        return finish(write_part(files, options)?);
    }
    #[cfg(not(target_arch = "wasm32"))]
    let written: Vec<_> = {
        use rayon::prelude::*;
        parts
            .into_par_iter()
            .map(|part| finish(write_part(part, options)?))
            .collect::<Result<_>>()?
    };
    #[cfg(target_arch = "wasm32")]
    let written: Vec<_> = parts
        .into_iter()
        .map(|part| finish(write_part(part, options)?))
        .collect::<Result<_>>()?;
    let size = written.iter().map(Vec::len).sum();
    let mut writer = ZipWriter::new(Cursor::new(Vec::with_capacity(size)));
    for part in written {
        let part = open_archive(Cursor::new(part)).map_err(|error| miette!("{error}"))?;
        writer
            .merge_archive(part)
            .map_err(|error| miette!("{error}"))?;
    }
    finish(writer)
}

/// Neighbouring files, in groups that take about as long to compress.
fn parts<'a, 'f>(files: &'a [(&'f str, &'f [u8])]) -> Vec<&'a [(&'f str, &'f [u8])]> {
    #[cfg(not(target_arch = "wasm32"))]
    let threads = rayon::current_num_threads();
    #[cfg(target_arch = "wasm32")]
    let threads = 1;
    if threads == 1 {
        return vec![files];
    }
    let cost = |(path, bytes): &(&str, &[u8])| {
        if already_compressed(path) {
            0
        } else {
            bytes.len()
        }
    };
    let total: usize = files.iter().map(cost).sum();
    let limit = (total / (threads * 4)).max(MIN_PART_BYTES);
    let mut parts = Vec::new();
    let (mut start, mut size) = (0, 0);
    for (at, file) in files.iter().enumerate() {
        size += cost(file);
        if size >= limit {
            parts.push(&files[start..=at]);
            (start, size) = (at + 1, 0);
        }
    }
    if start < files.len() {
        parts.push(&files[start..]);
    }
    parts
}

fn write_part(
    files: &[(&str, &[u8])],
    options: SimpleFileOptions,
) -> Result<ZipWriter<Cursor<Vec<u8>>>> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (path, bytes) in files {
        let compression = if already_compressed(path) {
            CompressionMethod::Stored
        } else {
            CompressionMethod::Deflated
        };
        writer
            .start_file(*path, options.compression_method(compression))
            .map_err(|error| miette!("{error}"))?;
        writer
            .write_all(bytes)
            .map_err(|error| miette!("{error}"))?;
    }
    Ok(writer)
}

fn finish(writer: ZipWriter<Cursor<Vec<u8>>>) -> Result<Vec<u8>> {
    Ok(writer
        .finish()
        .map_err(|error| miette!("{error}"))?
        .into_inner())
}

/// Decode an archive into `(relative path, bytes)` entries, rejecting traversal
/// and absolute paths before a caller writes anything.
pub fn extract_zip_entries(bytes: &[u8]) -> Result<Vec<(Utf8PathBuf, Vec<u8>)>> {
    extract_zip_entries_limited(bytes, &mut UnpackLimits::new(usize::MAX, u64::MAX))
}

/// How much an untrusted archive may unpack to, together with the archives in it
/// if they are given the same limits.
pub struct UnpackLimits {
    max_files: usize,
    max_bytes: u64,
    files: usize,
    bytes: u64,
}

impl UnpackLimits {
    pub fn new(max_files: usize, max_bytes: u64) -> Self {
        Self {
            max_files,
            max_bytes,
            files: max_files,
            bytes: max_bytes,
        }
    }

    /// Unpack one file. Sizes in the headers of an archive can lie, so only what
    /// comes out counts.
    fn read(&mut self, file: impl Read) -> Result<Vec<u8>> {
        self.files = self
            .files
            .checked_sub(1)
            .ok_or_else(|| miette!("archive has more than {} files", self.max_files))?;
        let mut content = Vec::new();
        file.take(self.bytes.saturating_add(1))
            .read_to_end(&mut content)
            .map_err(|error| miette!("{error}"))?;
        self.bytes = self
            .bytes
            .checked_sub(content.len() as u64)
            .ok_or_else(|| {
                let (size, unit) = match self.max_bytes >> 30 {
                    0 => (self.max_bytes, "bytes"),
                    gibibytes => (gibibytes, "GiB"),
                };
                miette!("archive unpacks to more than {size} {unit}")
            })?;
        Ok(content)
    }
}

/// [`extract_zip_entries`] for untrusted archives. What is unpacked is taken
/// from `limits`.
pub fn extract_zip_entries_limited(
    bytes: &[u8],
    limits: &mut UnpackLimits,
) -> Result<Vec<(Utf8PathBuf, Vec<u8>)>> {
    let mut archive = open_archive(Cursor::new(bytes)).map_err(|error| miette!("{error}"))?;
    let mut entries = Vec::new();
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|error| miette!("{error}"))?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().map_err(|error| miette!("{error}"))?;
        let path = safe_archive_path(&name)?;
        if path.as_str().is_empty() {
            continue;
        }
        if entry
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err(miette!("archive contains symbolic link `{name}`"));
        }
        entries.push((path, limits.read(entry)?));
    }
    validate_entry_paths(entries.iter().map(|(path, _)| path.as_path()))?;
    Ok(entries)
}

pub fn safe_archive_path(name: &str) -> Result<Utf8PathBuf> {
    let normalized = normalize_slashes(name);
    let path = Utf8Path::new(&normalized);
    if salp_fs::has_root_or_prefix(path.as_std_path())
        || normalized.contains(['\0', ':'])
        || path.components().any(|part| match part {
            camino::Utf8Component::ParentDir => true,
            camino::Utf8Component::Normal(name) => {
                name.ends_with(['.', ' ']) || is_windows_device_name(name)
            }
            _ => false,
        })
    {
        return Err(miette!("archive contains unsafe path `{name}`"));
    }
    let names = path.components().filter_map(|part| match part {
        camino::Utf8Component::Normal(name) => Some(name),
        _ => None,
    });
    // Collecting into a path would separate them with `\` on Windows.
    Ok(names.collect::<Vec<_>>().join("/").into())
}

/// Whether `name` is a Windows device name (`CON`, `nul.txt`, `COM1 .log`).
///
/// Windows ignores everything from the first `.` and trailing spaces before
/// matching device names, so both are stripped here. This is the one rule for
/// archive entries and new project names; the IDE mirrors it for instant
/// feedback and Explorer names in `packages/ide-runtime/src/paths.ts`.
pub fn is_windows_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end();
    if let Some(prefix) = stem.strip_suffix(['¹', '²', '³']) {
        return prefix.eq_ignore_ascii_case("COM") || prefix.eq_ignore_ascii_case("LPT");
    }
    let stem = stem.as_bytes();
    let upper = |range: std::ops::Range<usize>| stem[range].to_ascii_uppercase();
    match stem.len() {
        3 => matches!(upper(0..3).as_slice(), b"CON" | b"PRN" | b"AUX" | b"NUL"),
        4 => matches!(upper(0..3).as_slice(), b"COM" | b"LPT") && matches!(stem[3], b'1'..=b'9'),
        _ => false,
    }
}

/// Equal for names that some file system takes for one file: macOS and Windows
/// ignore case, and macOS also the form of accents (`é` in one or two characters).
pub fn same_file_key(name: &str) -> String {
    let nfd = DecomposingNormalizerBorrowed::new_nfd();
    let mut folded = String::with_capacity(name.len());
    for ch in nfd.normalize(name).chars() {
        // Full case folding, for which the standard library has no function.
        // Each step is needed: `ẞ` becomes `ß`, `SS` and `ss`. A dotless `ı` is
        // no `i`, though both have the same capital.
        if ch == 'ı' {
            folded.push(ch);
        } else {
            folded.extend(
                ch.to_lowercase()
                    .flat_map(char::to_uppercase)
                    .flat_map(char::to_lowercase),
            );
        }
    }
    nfd.normalize(&folded).into_owned()
}

/// Refuse paths that are one file on some system, or a file and a folder.
pub fn validate_entry_paths<'a>(paths: impl Iterator<Item = &'a Utf8Path>) -> Result<()> {
    let mut files = BTreeSet::new();
    for path in paths {
        if !files.insert(same_file_key(path.as_str())) {
            return Err(miette!("archive contains duplicate path `{path}`"));
        }
    }
    for path in &files {
        for parent in Utf8Path::new(path).ancestors().skip(1) {
            if files.contains(parent.as_str()) {
                return Err(miette!(
                    "archive file `{parent}` is also used as a directory"
                ));
            }
        }
    }
    Ok(())
}

fn already_compressed(path: &str) -> bool {
    // Bedrock LevelDB tables already compress blocks. Keep deflating logs,
    // manifests and any unrelated files outside the world database.
    if path
        .strip_prefix("db/")
        .is_some_and(|file| !file.contains('/') && file.ends_with(".ldb"))
    {
        return true;
    }
    matches!(
        path.rsplit('.')
            .next()
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("7z")
            | Some("avif")
            | Some("gif")
            | Some("gz")
            | Some("jpeg")
            | Some("jpg")
            | Some("mcaddon")
            | Some("mcpack")
            | Some("mctemplate")
            | Some("mcworld")
            | Some("mp3")
            | Some("ogg")
            | Some("png")
            | Some("webp")
            | Some("zip")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn bounded_archive_decode_enforces_total_entries_expansion_and_paths() {
        let bytes = archive(&[("a.json", b"123"), ("b.json", b"456")]);
        assert!(
            extract_zip_entries_limited(&bytes, &mut UnpackLimits::new(1, 6))
                .unwrap_err()
                .to_string()
                .contains("more than 1 files")
        );
        assert!(
            extract_zip_entries_limited(&bytes, &mut UnpackLimits::new(2, 5))
                .unwrap_err()
                .to_string()
                .contains("more than 5 bytes")
        );
        assert_eq!(
            extract_zip_entries_limited(&bytes, &mut UnpackLimits::new(2, 6))
                .unwrap()
                .len(),
            2
        );
        assert!(extract_zip_entries_limited(
            &archive(&[("../unsafe", b"x")]),
            &mut UnpackLimits::new(2, 6)
        )
        .is_err());
    }

    #[test]
    fn archives_joined_from_parts_equal_those_written_in_one_go() {
        let files: BTreeMap<String, Vec<u8>> = (0..400u32)
            .map(|at| {
                let extension = if at % 7 == 0 { "png" } else { "json" };
                let bytes = (0..at * 17).flat_map(|n| (n * at).to_le_bytes()).collect();
                (
                    format!("BP/fil\u{e9}s/{at:03} \u{1f437}.{extension}"),
                    bytes,
                )
            })
            .collect();
        let borrowed: Vec<_> = files
            .iter()
            .map(|(path, bytes)| (path.as_str(), bytes.as_slice()))
            .collect();
        let options = SimpleFileOptions::default().unix_permissions(0o644);
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(4)
            .build()
            .unwrap();
        let joined = pool.install(|| {
            assert!(parts(&borrowed).len() > 8);
            write_zip(&files, options).unwrap()
        });
        assert_eq!(
            joined,
            finish(write_part(&borrowed, options).unwrap()).unwrap()
        );
        let entries = extract_zip_entries(&joined).unwrap();
        assert!(entries
            .iter()
            .map(|(path, bytes)| (path.as_str(), bytes))
            .eq(files.iter().map(|(path, bytes)| (path.as_str(), bytes))));
    }

    /// More files than the plain format can count.
    #[test]
    fn archives_without_files_and_with_very_many_can_be_read() {
        let options = SimpleFileOptions::default();
        let empty = write_zip(&BTreeMap::new(), options).unwrap();
        assert!(extract_zip_entries(&empty).unwrap().is_empty());

        let files: BTreeMap<String, Vec<u8>> = (0..70_000)
            .map(|at| (format!("{at:05}.json"), vec![b' '; 8]))
            .collect();
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(4)
            .build()
            .unwrap();
        let joined = pool.install(|| write_zip(&files, options).unwrap());
        let entries = extract_zip_entries(&joined).unwrap();
        assert_eq!(entries.len(), files.len());
        assert!(entries.iter().all(|(_, bytes)| bytes == &[b' '; 8]));
    }

    #[test]
    fn windows_device_names_ignore_extension_trailing_spaces_and_multibyte_stems() {
        for name in [
            "CON",
            "nul.txt",
            "Aux.tar.gz",
            "CON .txt",
            "com1",
            "LPT9.log",
            "COM¹.txt",
            "lpt²",
            "CoM³ .json",
        ] {
            assert!(is_windows_device_name(name), "{name}");
        }
        for name in ["COM0", "console", "COM", "éé", "a€", "€a", "ééé", "€€"] {
            assert!(!is_windows_device_name(name), "{name}");
        }
    }

    #[test]
    fn rejects_cross_platform_traversal_and_path_aliases() {
        for path in [
            "../outside",
            "/outside",
            "C:/outside",
            "C:outside",
            "BP\\..\\outside",
            "\\\\server\\outside",
            "BP/file:stream",
            "BP/.. /outside",
            "BP/test.json.",
            "BP/NUL.txt",
            "BP/lpt².txt",
        ] {
            let bytes = archive(&[(path, b"unsafe")]);
            assert!(extract_zip_entries(&bytes).is_err(), "{path}");
        }
        for files in [
            vec![
                ("BP/file.json", b"one".as_slice()),
                ("bp/FILE.json", b"two".as_slice()),
            ],
            vec![
                ("BP/file.json", b"one".as_slice()),
                ("./BP/file.json", b"two".as_slice()),
            ],
            vec![
                ("BP", b"one".as_slice()),
                ("BP/file.json", b"two".as_slice()),
            ],
        ] {
            assert!(extract_zip_entries(&archive(&files)).is_err());
        }
    }

    #[test]
    fn limits_count_what_is_unpacked_from_several_archives() {
        let files = |sizes: &[usize]| {
            let files = sizes.iter().enumerate();
            let files = files.map(|(at, size)| (at.to_string(), vec![0; *size]));
            write_zip(&files.collect(), SimpleFileOptions::default()).unwrap()
        };
        let mut limits = UnpackLimits::new(3, 1000);
        extract_zip_entries_limited(&files(&[500, 0]), &mut limits).unwrap();
        let error = extract_zip_entries_limited(&files(&[501]), &mut limits).unwrap_err();
        assert!(
            error.to_string().contains("more than 1000 bytes"),
            "{error}"
        );
        let mut limits = UnpackLimits::new(3, 1000);
        extract_zip_entries_limited(&files(&[500, 0]), &mut limits).unwrap();
        let error = extract_zip_entries_limited(&files(&[1, 1]), &mut limits).unwrap_err();
        assert!(error.to_string().contains("more than 3 files"), "{error}");
        let mut limits = UnpackLimits::new(1, 4 << 30);
        limits.bytes = 0;
        let error = extract_zip_entries_limited(&files(&[1]), &mut limits).unwrap_err();
        assert!(error.to_string().contains("more than 4 GiB"), "{error}");
    }
}

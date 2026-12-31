//! World icon loading (`world_icon.jpeg` / `world_icon.png`) with size and
//! magic-byte validation so a corrupt or oversized file cannot be served to
//! the IDE as an image blob.

use std::io::Read;
use std::path::Path;

use crate::error::Result;

/// Refuse icons above this size; previews should be small thumbnails.
pub(crate) const MAX_WORLD_ICON_BYTES: u64 = 2 * 1024 * 1024;

const JPEG_MAGIC: [u8; 3] = [0xFF, 0xD8, 0xFF];
const PNG_MAGIC: [u8; 8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorldIcon {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
}

/// Load `world_icon.jpeg` or `world_icon.png` (in that order) from a world
/// directory returned by `confine_world_path`. Pass the canonical path so
/// opening the icon requires no links. Returns `None` when absent or when a
/// candidate file exists but fails size/magic-byte validation — a bad icon
/// should never fail world listing, only skip the preview.
pub fn load_world_icon(world_path: &Path) -> Result<Option<WorldIcon>> {
    for (name, magic, mime) in [
        ("world_icon.jpeg", JPEG_MAGIC.as_slice(), "image/jpeg"),
        ("world_icon.png", PNG_MAGIC.as_slice(), "image/png"),
    ] {
        let candidate = world_path.join(name);
        let Some(file) = open_icon(&candidate) else {
            continue;
        };
        let Ok(metadata) = file.metadata() else {
            continue;
        };
        if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_WORLD_ICON_BYTES {
            continue;
        }
        let Some(bytes) = read_icon(file, metadata.len()) else {
            continue;
        };
        if bytes.starts_with(magic) {
            return Ok(Some(WorldIcon { bytes, mime }));
        }
    }
    Ok(None)
}

// A file can grow after the metadata check. Read at most one extra byte to
// distinguish an oversized image from one exactly at the limit.
fn read_icon(reader: impl Read, expected: u64) -> Option<Vec<u8>> {
    let mut bytes = Vec::with_capacity(expected as usize);
    reader
        .take(MAX_WORLD_ICON_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= MAX_WORLD_ICON_BYTES).then_some(bytes)
}

// The service supplies a confined, canonical world directory. Do not follow
// links inserted in any component between confinement and opening the icon.
#[cfg(target_os = "macos")]
fn open_icon(path: &Path) -> Option<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW_ANY | nix::libc::O_NONBLOCK)
        .open(path)
        .ok()
}

#[cfg(target_os = "linux")]
fn open_icon(path: &Path) -> Option<std::fs::File> {
    use nix::fcntl::{openat2, OFlag, OpenHow, ResolveFlag, AT_FDCWD};
    let how = OpenHow::new()
        .flags(OFlag::O_RDONLY | OFlag::O_CLOEXEC | OFlag::O_NONBLOCK)
        .resolve(ResolveFlag::RESOLVE_NO_SYMLINKS);
    openat2(AT_FDCWD, path, how).ok().map(std::fs::File::from)
}

#[cfg(windows)]
fn open_icon(path: &Path) -> Option<std::fs::File> {
    use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFinalPathNameByHandleW(
            handle: std::os::windows::io::RawHandle,
            path: *mut u16,
            len: u32,
            flags: u32,
        ) -> u32;
    }
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    // Check the open handle, since a second lookup by name can race another swap.
    let expected: Vec<_> = path.as_os_str().encode_wide().collect();
    let mut actual = vec![0; expected.len() + 1];
    // SAFETY: the file owns a valid handle and the buffer has the given capacity in wide characters.
    let len = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            actual.as_mut_ptr(),
            actual.len().try_into().ok()?,
            0,
        )
    };
    (len as usize == expected.len() && actual[..expected.len()] == expected).then_some(file)
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn open_icon(path: &Path) -> Option<std::fs::File> {
    (path.canonicalize().ok()? == path).then(|| std::fs::File::open(path).ok())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(test: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "salp-world-icon-{test}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn growth_after_metadata_cannot_bypass_the_icon_limit() {
        let mut reader = std::io::repeat(0).take(MAX_WORLD_ICON_BYTES + 2);
        assert!(read_icon(&mut reader, 4).is_none());
        assert_eq!(reader.limit(), 1);
        let exact = std::io::repeat(0).take(MAX_WORLD_ICON_BYTES);
        assert_eq!(
            read_icon(exact, 4).unwrap().len() as u64,
            MAX_WORLD_ICON_BYTES
        );
    }

    #[cfg(unix)]
    #[test]
    fn replacing_the_confined_world_with_a_link_cannot_redirect_icon_reads() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("world_icon.png"), PNG_MAGIC).unwrap();
        let world = project.path().join("worlds/demo");
        std::fs::create_dir_all(&world).unwrap();
        std::fs::write(world.join("world_icon.jpeg"), JPEG_MAGIC).unwrap();
        let confined = crate::confine_world_path_in_project(project.path(), &world).unwrap();
        assert_eq!(
            load_world_icon(&confined).unwrap().unwrap().bytes,
            JPEG_MAGIC
        );
        std::fs::rename(&world, world.with_file_name("original")).unwrap();
        std::os::unix::fs::symlink(outside.path(), &world).unwrap();
        assert!(load_world_icon(&confined).unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn default_world_icons_do_not_follow_links_outside_the_project() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let external = outside.path().join("external.png");
        std::fs::write(&external, PNG_MAGIC).unwrap();
        let world = project.path().join("worlds/demo");
        std::fs::create_dir_all(&world).unwrap();
        std::os::unix::fs::symlink(&external, world.join("world_icon.png")).unwrap();
        let world = crate::confine_world_path_in_project(project.path(), &world).unwrap();
        assert!(load_world_icon(&world).unwrap().is_none());
    }

    #[test]
    fn loads_valid_jpeg_icon() {
        let dir = temp_dir("jpeg");
        let mut bytes = JPEG_MAGIC.to_vec();
        bytes.extend_from_slice(&[0, 1, 2, 3]);
        std::fs::write(dir.join("world_icon.jpeg"), &bytes).unwrap();
        let icon = load_world_icon(&dir).unwrap().expect("icon");
        assert_eq!(icon.mime, "image/jpeg");
        assert_eq!(icon.bytes, bytes);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn loads_valid_png_icon_when_no_jpeg_present() {
        let dir = temp_dir("png");
        let mut bytes = PNG_MAGIC.to_vec();
        bytes.extend_from_slice(&[9, 9, 9]);
        std::fs::write(dir.join("world_icon.png"), &bytes).unwrap();
        let icon = load_world_icon(&dir).unwrap().expect("icon");
        assert_eq!(icon.mime, "image/png");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn prefers_jpeg_over_png_when_both_present() {
        let dir = temp_dir("both");
        let mut jpeg = JPEG_MAGIC.to_vec();
        jpeg.push(1);
        let mut png = PNG_MAGIC.to_vec();
        png.push(2);
        std::fs::write(dir.join("world_icon.jpeg"), &jpeg).unwrap();
        std::fs::write(dir.join("world_icon.png"), &png).unwrap();
        let icon = load_world_icon(&dir).unwrap().expect("icon");
        assert_eq!(icon.mime, "image/jpeg");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejects_bad_magic_bytes() {
        let dir = temp_dir("bad-magic");
        std::fs::write(dir.join("world_icon.jpeg"), b"not a jpeg at all").unwrap();
        std::fs::write(dir.join("world_icon.png"), b"not a png at all").unwrap();
        assert!(load_world_icon(&dir).unwrap().is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejects_oversized_icon() {
        let dir = temp_dir("oversized");
        let mut bytes = JPEG_MAGIC.to_vec();
        bytes.resize((MAX_WORLD_ICON_BYTES + 1) as usize, 0);
        std::fs::write(dir.join("world_icon.jpeg"), &bytes).unwrap();
        assert!(load_world_icon(&dir).unwrap().is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_icon_returns_none() {
        let dir = temp_dir("missing");
        assert!(load_world_icon(&dir).unwrap().is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
}

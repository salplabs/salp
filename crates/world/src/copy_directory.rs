//! Copies directory trees, sharing their blocks where the file system can.

use std::io;
use std::path::{Path, PathBuf};

/// What [`copy_directory`] does with a symbolic link.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SymbolicLinks {
    /// Copy the file it leads to.
    Follow,
    /// Leave it out.
    Skip,
    /// Fail with [`CopyError::Link`].
    Refuse,
}

#[derive(Debug, thiserror::Error)]
pub enum CopyError {
    #[error("{}: {source}", path.display())]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("{} is a symbolic link", .0.display())]
    Link(PathBuf),
}

impl CopyError {
    fn io(path: &Path) -> impl FnOnce(io::Error) -> Self + '_ {
        move |source| Self::Io {
            path: path.to_owned(),
            source,
        }
    }
}

/// Copy the directory `source` to `destination`. Files are always copied:
/// where the system can clone them, that is faster than finding out which ones
/// are there already, and nowhere do two directories share a file. A failed
/// copy leaves what it copied so far.
pub fn copy_directory(
    source: &Path,
    destination: &Path,
    links: SymbolicLinks,
) -> Result<(), CopyError> {
    copy_tree(source, destination, links, false)
}

/// A world owns its own db/LOCK. On Windows our exclusive lock also blocks
/// a second handle from reading the file during the copy.
pub(crate) fn copy_world(source: &Path, destination: &Path) -> Result<(), CopyError> {
    copy_tree(source, destination, SymbolicLinks::Follow, true)
}

fn copy_tree(
    source: &Path,
    destination: &Path,
    links: SymbolicLinks,
    skip_db_lock: bool,
) -> Result<(), CopyError> {
    if links == SymbolicLinks::Refuse && source.is_symlink() {
        return Err(CopyError::Link(source.to_owned()));
    }
    if clone_directory(source, destination) {
        if skip_db_lock {
            // macOS clones the whole directory at once, without opening files.
            let lock = destination.join("db/LOCK");
            match std::fs::remove_file(&lock) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(CopyError::io(&lock)(error)),
            }
        }
        return Ok(());
    }
    let mut files = Vec::new();
    create_directories(source, destination, links, &mut files)?;
    if skip_db_lock {
        let lock = source.join("db").join("LOCK");
        files.retain(|(file, _)| {
            if cfg!(windows) {
                !file.as_os_str().eq_ignore_ascii_case(lock.as_os_str())
            } else {
                file != &lock
            }
        });
    }
    copy_files(&files)
}

/// Clone the whole tree with one call, which only macOS has. Returns whether
/// `destination` is now a complete copy. If not, it is as it was before.
fn clone_directory(source: &Path, destination: &Path) -> bool {
    if !cfg!(target_os = "macos") || reflink_copy::reflink(source, destination).is_err() {
        return false;
    }
    // The clone is checked and not the source, which others may change.
    let plain = is_plain_directory(destination).unwrap_or(false);
    if !plain {
        // Whatever stays is in the way of the copy, which then says so.
        let _ = std::fs::remove_dir_all(destination);
    }
    plain
}

/// Whether there are only files and directories below `path`. Directories
/// become writable for their owner, as those that a copy creates are.
fn is_plain_directory(path: &Path) -> io::Result<bool> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::symlink_metadata(path)?.permissions();
        if permissions.mode() & 0o700 != 0o700 {
            permissions.set_mode(permissions.mode() | 0o700);
            std::fs::set_permissions(path, permissions)?;
        }
    }
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if !(kind.is_file() || kind.is_dir() && is_plain_directory(&entry.path())?) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Create the directories of `source` in `destination` and list its files with
/// where they go.
fn create_directories(
    source: &Path,
    destination: &Path,
    links: SymbolicLinks,
    files: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<(), CopyError> {
    std::fs::create_dir_all(destination).map_err(CopyError::io(destination))?;
    for entry in std::fs::read_dir(source).map_err(CopyError::io(source))? {
        let entry = entry.map_err(CopyError::io(source))?;
        let kind = entry.file_type().map_err(CopyError::io(source))?;
        let target = destination.join(entry.file_name());
        if kind.is_dir() {
            create_directories(&entry.path(), &target, links, files)?;
        } else if kind.is_symlink() && links != SymbolicLinks::Follow {
            if links == SymbolicLinks::Refuse {
                return Err(CopyError::Link(entry.path()));
            }
        } else {
            files.push((entry.path(), target));
        }
    }
    Ok(())
}

/// Copy up to 8 files at a time.
fn copy_files(files: &[(PathBuf, PathBuf)]) -> Result<(), CopyError> {
    use rayon::prelude::*;

    if files.is_empty() {
        return Ok(());
    }
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(files.len().min(8))
        .build()
        .map_err(|error| CopyError::io(&files[0].1)(io::Error::other(error)))?;
    pool.install(|| {
        files.par_iter().try_for_each(|(source, target)| {
            std::fs::copy(source, target)
                .map(|_| ())
                .map_err(CopyError::io(target))
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(root: &Path) -> PathBuf {
        let source = root.join("source");
        std::fs::create_dir_all(source.join("db/empty")).unwrap();
        std::fs::write(source.join("level.dat"), "level").unwrap();
        std::fs::write(source.join("db/CURRENT"), "manifest").unwrap();
        source
    }

    #[test]
    fn copies_share_nothing_with_their_source() {
        let root = tempfile::tempdir().unwrap();
        let source = tree(root.path());
        let destination = root.path().join("destination");
        copy_directory(&source, &destination, SymbolicLinks::Refuse).unwrap();
        assert!(destination.join("db/empty").is_dir());
        std::fs::write(destination.join("db/CURRENT"), "changed").unwrap();
        std::fs::write(source.join("level.dat"), "changed").unwrap();
        let read = |path: PathBuf| std::fs::read_to_string(path).unwrap();
        assert_eq!(read(source.join("db/CURRENT")), "manifest");
        assert_eq!(read(destination.join("level.dat")), "level");
    }

    #[test]
    fn copies_into_a_directory_that_is_there() {
        let root = tempfile::tempdir().unwrap();
        let source = tree(root.path());
        let destination = root.path().join("destination");
        std::fs::create_dir(&destination).unwrap();
        std::fs::write(destination.join("kept"), "").unwrap();
        copy_directory(&source, &destination, SymbolicLinks::Refuse).unwrap();
        assert!(destination.join("kept").is_file());
        assert!(destination.join("db/CURRENT").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn links_are_followed_skipped_or_refused() {
        let root = tempfile::tempdir().unwrap();
        let source = tree(root.path());
        std::fs::write(root.path().join("outside"), "outside").unwrap();
        let link = source.join("db/link");
        std::os::unix::fs::symlink(root.path().join("outside"), &link).unwrap();
        let copy = |links, name: &str| {
            let destination = root.path().join(name);
            copy_directory(&source, &destination, links).map(|()| destination.join("db/link"))
        };

        let followed = copy(SymbolicLinks::Follow, "followed").unwrap();
        assert!(followed.symlink_metadata().unwrap().is_file());
        assert_eq!(std::fs::read_to_string(followed).unwrap(), "outside");
        let skipped = copy(SymbolicLinks::Skip, "skipped").unwrap();
        assert!(skipped.symlink_metadata().is_err());
        assert!(skipped.with_file_name("CURRENT").is_file());
        assert!(matches!(
            copy(SymbolicLinks::Refuse, "refused"),
            Err(CopyError::Link(path)) if path == link
        ));
        let linked = root.path().join("linked");
        std::os::unix::fs::symlink(&source, &linked).unwrap();
        assert!(matches!(
            copy_directory(&linked, &root.path().join("copy"), SymbolicLinks::Refuse),
            Err(CopyError::Link(path)) if path == linked
        ));
    }

    #[cfg(unix)]
    #[test]
    fn copies_of_read_only_directories_can_be_changed() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let source = tree(root.path());
        let db = source.join("db");
        std::fs::set_permissions(&db, PermissionsExt::from_mode(0o555)).unwrap();
        let destination = root.path().join("destination");
        let copied = copy_directory(&source, &destination, SymbolicLinks::Refuse);
        std::fs::set_permissions(&db, PermissionsExt::from_mode(0o755)).unwrap();
        copied.unwrap();
        std::fs::write(destination.join("db/new"), "").unwrap();
    }

    /// The copy that systems without a clone of whole directories use.
    #[cfg(unix)]
    #[test]
    fn copies_file_by_file_keep_permissions_and_report_failures() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let source = tree(root.path());
        for id in 0..100 {
            let path = source.join(format!("db/{id}.ldb"));
            std::fs::write(&path, id.to_string()).unwrap();
            let mode = if id % 2 == 0 { 0o755 } else { 0o440 };
            std::fs::set_permissions(&path, PermissionsExt::from_mode(mode)).unwrap();
        }
        let copy = |name: &str| {
            let destination = root.path().join(name);
            // What is there already keeps macOS from cloning the directory.
            std::fs::create_dir(&destination).unwrap();
            copy_directory(&source, &destination, SymbolicLinks::Follow).map(|()| destination)
        };
        let destination = copy("complete").unwrap();
        for id in 0..100 {
            let path = destination.join(format!("db/{id}.ldb"));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), id.to_string());
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, if id % 2 == 0 { 0o755 } else { 0o440 });
        }

        std::os::unix::fs::symlink(root.path().join("gone"), source.join("db/dangling")).unwrap();
        assert!(matches!(
            copy("failed"),
            Err(CopyError::Io { path, source })
                if path.ends_with("db/dangling") && source.kind() == io::ErrorKind::NotFound
        ));
        std::fs::remove_dir_all(root.path().join("failed")).unwrap();
    }
}

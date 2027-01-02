use std::collections::{BTreeMap, BTreeSet};
use std::sync::RwLock;

use crate::{canonical_path_str, PathKey, PathMapExt, PathSetExt, PathSubtreeExt};
use camino::{Utf8Path, Utf8PathBuf};

use crate::path_util::project_child;
use crate::{DirEntry, FsError, FsFuture, FsMetadata, ProjectFs};

/// In-memory filesystem for tests and fixtures.
#[derive(Debug, Default)]
pub struct MemFs {
    inner: RwLock<Inner>,
    extensions: Option<crate::InstalledExtensions>,
}

#[derive(Debug, Default)]
struct Inner {
    files: BTreeMap<PathKey, Vec<u8>>,
    dirs: BTreeSet<PathKey>,
}

impl MemFs {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_extensions(mut self, extensions: crate::InstalledExtensions) -> Self {
        self.extensions = Some(extensions);
        self
    }

    /// Seed the filesystem with path → bytes entries. Parent dirs are created.
    pub fn with_files(
        files: impl IntoIterator<Item = (impl AsRef<str>, impl AsRef<[u8]>)>,
    ) -> Self {
        let fs = Self::new();
        {
            let mut inner = fs.inner.write().expect("memfs lock");
            for (path, bytes) in files {
                let path = Self::normalize(Utf8Path::new(path.as_ref()));
                Self::prepare_file(&mut inner, &path)
                    .expect("a fixture file cannot also be a directory");
                inner
                    .files
                    .insert(PathKey::from(path), bytes.as_ref().to_vec());
            }
        }
        fs
    }

    fn ensure_directory(inner: &mut Inner, path: &Utf8Path) -> Result<(), FsError> {
        for dir in path.ancestors() {
            if dir.as_str().is_empty() || dir == "." || inner.dirs.contains_path(dir) {
                break;
            }
            if inner.files.contains_path(dir) {
                return Err(FsError::TypeMismatch {
                    path: dir.to_owned(),
                });
            }
        }
        for dir in path.ancestors() {
            if dir.as_str().is_empty() || dir == "." || !inner.dirs.insert(PathKey::from(dir)) {
                break;
            }
        }
        Ok(())
    }

    fn prepare_file(inner: &mut Inner, path: &Utf8Path) -> Result<(), FsError> {
        if path == "." || inner.dirs.contains_path(path) {
            return Err(FsError::TypeMismatch {
                path: path.to_owned(),
            });
        }
        if let Some(parent) = path.parent() {
            Self::ensure_directory(inner, parent)?;
        }
        Ok(())
    }

    fn move_file<'a>(
        &'a self,
        from: &'a Utf8Path,
        to: &'a Utf8Path,
        replace: bool,
    ) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let from = Self::normalize(from);
            let to = Self::normalize(to);
            let mut inner = self.inner.write().expect("memfs lock");
            if !replace && (inner.files.contains_path(&to) || inner.dirs.contains_path(&to)) {
                return Err(FsError::from_io(
                    to,
                    "rename to",
                    std::io::ErrorKind::AlreadyExists.into(),
                ));
            }
            if !inner.files.contains_path(&from) {
                return Err(FsError::NotFound { path: from });
            }
            Self::prepare_file(&mut inner, &to)?;
            let bytes = inner
                .files
                .remove_path(&from)
                .expect("source checked under lock");
            inner.files.insert(PathKey::from(to), bytes);
            Ok(())
        })
    }

    fn normalize(path: &Utf8Path) -> Utf8PathBuf {
        match canonical_path_str(path.as_str()).into_owned() {
            path if path.is_empty() => ".".into(),
            path => path.into(),
        }
    }
}

/// What follows `directory` in the path of something below it. Absolute paths
/// are not below ".".
fn below<'a>(directory: &Utf8Path, path: &'a PathKey) -> Option<&'a str> {
    let (directory, path) = (directory.as_str(), path.as_str());
    if directory == "." {
        return (!path.starts_with('/')).then_some(path);
    }
    let rest = path.strip_prefix(directory)?;
    if directory.ends_with('/') {
        return Some(rest);
    }
    rest.strip_prefix('/')
}

impl ProjectFs for MemFs {
    fn installed_extensions(&self) -> Option<&crate::InstalledExtensions> {
        self.extensions.as_ref()
    }

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let path = Self::normalize(path);
            let inner = self.inner.read().expect("memfs lock");
            inner
                .files
                .get_path(&path)
                .cloned()
                .ok_or(FsError::NotFound { path })
        })
    }

    fn read_batch_with_metadata<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<crate::FileRead>> {
        Box::pin(async move {
            let inner = self.inner.read().expect("memfs lock");
            Ok(paths
                .iter()
                .map(|path| {
                    let normalized = Self::normalize(path);
                    inner
                        .files
                        .get_path(&normalized)
                        .map(|bytes| {
                            (
                                bytes.clone(),
                                FsMetadata {
                                    len: bytes.len() as u64,
                                    ..FsMetadata::default()
                                },
                            )
                        })
                        .ok_or(FsError::NotFound { path: normalized })
                })
                .collect())
        })
    }

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let path = Self::normalize(path);
            let mut inner = self.inner.write().expect("memfs lock");
            Self::prepare_file(&mut inner, &path)?;
            inner.files.insert(PathKey::from(path), bytes.to_vec());
            Ok(())
        })
    }

    fn write_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(async move {
            let mut inner = self.inner.write().expect("memfs lock");
            Ok(files
                .iter()
                .map(|(path, bytes)| {
                    let path = Self::normalize(path);
                    Self::prepare_file(&mut inner, &path)?;
                    inner.files.insert(PathKey::from(path), bytes.to_vec());
                    Ok(())
                })
                .collect())
        })
    }

    fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.move_file(from, to, true)
    }

    fn publish_new<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.move_file(from, to, false)
    }

    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let path = Self::normalize(path);
            let mut inner = self.inner.write().expect("memfs lock");
            inner.files.remove_path(&path);
            Ok(())
        })
    }

    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let path = Self::normalize(path);
            let mut inner = self.inner.write().expect("memfs lock");
            Self::ensure_directory(&mut inner, &path)
        })
    }

    fn remove_empty_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let path = Self::normalize(path);
            let mut inner = self.inner.write().expect("memfs lock");
            let inside = |key: &PathKey| below(&path, key).is_some();
            if inner.files.keys().any(inside) || inner.dirs.iter().any(inside) {
                return Err(FsError::Other(format!("`{path}` is not empty")));
            }
            if !inner.dirs.remove_path(&path) {
                return Err(FsError::NotFound { path });
            }
            Ok(())
        })
    }

    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let path = Self::normalize(path);
            let mut inner = self.inner.write().expect("memfs lock");
            let kept = |key: &PathKey| key.as_path() != path && below(&path, key).is_none();
            inner.files.retain(|key, _| kept(key));
            inner.dirs.retain(kept);
            Ok(())
        })
    }

    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            let path = Self::normalize(path);
            if path.as_str() == "." {
                return Ok(true);
            }
            let inner = self.inner.read().expect("memfs lock");
            Ok(inner.files.contains_path(&path) || inner.dirs.contains_path(&path))
        })
    }

    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        Box::pin(async move {
            let path = Self::normalize(path);
            let inner = self.inner.read().expect("memfs lock");
            if path.as_str() == "." || inner.dirs.contains_path(&path) {
                return Ok(FsMetadata {
                    is_dir: true,
                    ..FsMetadata::default()
                });
            }
            let Some(bytes) = inner.files.get_path(&path) else {
                return Err(FsError::NotFound { path });
            };
            Ok(FsMetadata {
                len: bytes.len() as u64,
                ..FsMetadata::default()
            })
        })
    }

    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            let path = Self::normalize(path);
            if path.as_str() == "." {
                return Ok(true);
            }
            let inner = self.inner.read().expect("memfs lock");
            if inner.dirs.contains_path(&path) {
                return Ok(true);
            }
            // Implicit directory: any file or directory below this path.
            let key = canonical_path_str(path.as_str());
            Ok(inner.files.any_below(&key) || inner.dirs.any_below(&key))
        })
    }

    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        Box::pin(async move {
            let path = Self::normalize(path);
            let inner = self.inner.read().expect("memfs lock");
            let mut names: BTreeMap<String, bool> = BTreeMap::new();

            if path.as_str() == "." {
                let files = inner.files.keys().map(|file| (file, false));
                for (key, is_dir) in files.chain(inner.dirs.iter().map(|dir| (dir, true))) {
                    let Some(rest) = below(&path, key) else {
                        continue;
                    };
                    if let Some((name, _)) = rest.split_once('/') {
                        names.insert(name.to_string(), true);
                    } else if !rest.is_empty() {
                        names.insert(rest.to_string(), is_dir);
                    }
                }
            } else {
                // `PathKey` orders `/` below every other byte, so every entry
                // below `path` is one contiguous range starting at `path`.
                let start = crate::PathStr::new_unchecked(path.as_str());
                let bounds = (std::ops::Bound::Included(start), std::ops::Bound::Unbounded);
                for key in inner
                    .files
                    .range::<crate::PathStr, _>(bounds)
                    .map(|(k, _)| k)
                {
                    if key.as_str() == path.as_str() {
                        continue;
                    }
                    let Some(rest) = below(&path, key) else {
                        break;
                    };
                    if let Some((name, _)) = rest.split_once('/') {
                        names.insert(name.to_string(), true);
                    } else if !rest.is_empty() {
                        names.insert(rest.to_string(), false);
                    }
                }
                for key in inner.dirs.range::<crate::PathStr, _>(bounds) {
                    if key.as_str() == path.as_str() {
                        continue;
                    }
                    let Some(rest) = below(&path, key) else {
                        break;
                    };
                    if let Some((name, _)) = rest.split_once('/') {
                        names.insert(name.to_string(), true);
                    } else if !rest.is_empty() {
                        names.insert(rest.to_string(), true);
                    }
                }
            }

            Ok(names
                .into_iter()
                .map(|(name, is_dir)| {
                    let child = project_child(&path, &name);
                    DirEntry {
                        name,
                        path: child,
                        is_dir,
                    }
                })
                .collect())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ProjectFsExt;

    #[tokio::test]
    async fn dot_prefixed_fixtures_never_list_the_root_as_its_own_child() {
        let fs = MemFs::with_files([("./a.json", "{}")]);
        let root = Utf8Path::new("");
        let entries = fs.read_dir(root).await.unwrap();
        // Check before walking so a regression cannot spin the walker forever.
        assert!(!entries.iter().any(|entry| entry.name == "."));
        assert_eq!(
            fs.walk_files(root).await.unwrap(),
            [Utf8PathBuf::from("a.json")]
        );
    }

    #[tokio::test]
    async fn a_path_cannot_be_both_a_file_and_a_directory() {
        let fs = MemFs::with_files([("p/child", "a"), ("q", "b")]);
        let dir = Utf8Path::new("p");
        let file = Utf8Path::new("q");
        let child = Utf8Path::new("q/child");
        assert!(fs.write(dir, b"hidden").await.is_err());
        assert!(fs.write(child, b"hidden").await.is_err());
        assert!(fs.create_dir_all(child).await.is_err());
        assert!(fs.rename(file, dir).await.is_err());
        let results = fs
            .write_batch(&[(dir, b"x"), (child, b"x"), (Utf8Path::new("r"), b"saved")])
            .await
            .unwrap();
        assert!(matches!(results.as_slice(), [Err(_), Err(_), Ok(())]));
        assert_eq!(fs.read(file).await.unwrap(), b"b");
        assert_eq!(fs.read(Utf8Path::new("p/child")).await.unwrap(), b"a");
        assert_eq!(fs.read(Utf8Path::new("r")).await.unwrap(), b"saved");
    }

    #[tokio::test]
    async fn implicit_directories_ignore_name_prefixed_siblings() {
        let fs = MemFs::with_files([
            ("BP/entities.json", b"{}" as &[u8]),
            ("BP/entities-old/a.json", b"{}"),
            ("BP/items/apple.json", b"{}"),
        ]);
        for (path, is_dir) in [
            ("BP", true),
            ("BP/items", true),
            ("BP/entities", false),
            ("BP/entities.json", false),
            ("BP/items/apple.json", false),
            ("RP", false),
        ] {
            assert_eq!(
                fs.is_dir(Utf8Path::new(path)).await.unwrap(),
                is_dir,
                "{path}"
            );
        }
    }

    #[tokio::test]
    async fn every_spelling_of_a_directory_finds_what_is_in_it() {
        async fn names(fs: &MemFs, path: &str) -> Vec<String> {
            let entries = fs.read_dir(Utf8Path::new(path)).await.unwrap();
            entries.into_iter().map(|entry| entry.name).collect()
        }
        let fs = MemFs::with_files([("BP/items/a.json", b"{}"), ("/out/b.json", b"[]")]);
        for spelling in ["BP", "BP/", "./BP", ".//BP", "BP/."] {
            assert_eq!(names(&fs, spelling).await, ["items"], "{spelling}");
        }
        assert_eq!(names(&fs, ".").await, ["BP"]);
        assert_eq!(names(&fs, "/").await, ["out"]);
        assert!(!fs.exists(Utf8Path::new(".//out")).await.unwrap());

        fs.remove_dir_all(Utf8Path::new("BP/")).await.unwrap();
        assert!(!fs.exists(Utf8Path::new("BP/items/a.json")).await.unwrap());
        assert!(names(&fs, ".").await.is_empty());
        fs.remove_dir_all(Utf8Path::new(".")).await.unwrap();
        assert!(fs.exists(Utf8Path::new("/out/b.json")).await.unwrap());
    }

    #[tokio::test]
    async fn round_trip_files() {
        let fs = MemFs::with_files([("BP/entities/foo.json", b"{}\n")]);
        let text = fs
            .read_to_string(Utf8Path::new("BP/entities/foo.json"))
            .await
            .unwrap();
        assert_eq!(text, "{}\n");

        fs.write_string(Utf8Path::new("BP/entities/bar.json"), "[]")
            .await
            .unwrap();
        let walked = fs.walk_files(Utf8Path::new("BP")).await.unwrap();
        assert_eq!(walked.len(), 2);
    }

    #[tokio::test]
    async fn batch_io_and_range_read_dir_match_single_file_semantics() {
        let fs = MemFs::new();
        let files: Vec<(&Utf8Path, crate::SharedSource)> = vec![
            (Utf8Path::new("BP/entities/a.json"), "{\"a\":1}".into()),
            (Utf8Path::new("BP/entities/b.json"), "{\"b\":2}".into()),
            (Utf8Path::new("BP/entities-old/c.json"), "{\"c\":3}".into()),
            (Utf8Path::new("BP/items/sword.json"), "{}".into()),
        ];
        let outcomes = fs.write_batch_shared(&files).await.unwrap();
        assert!(outcomes.iter().all(Result::is_ok));

        let reads = fs
            .read_batch_with_metadata(&[
                Utf8PathBuf::from("BP/entities/a.json"),
                Utf8PathBuf::from("BP/missing.json"),
                Utf8PathBuf::from("BP/items/sword.json"),
            ])
            .await
            .unwrap();
        assert_eq!(reads[0].as_ref().unwrap().0, b"{\"a\":1}");
        assert!(matches!(reads[1], Err(FsError::NotFound { .. })));
        assert_eq!(reads[2].as_ref().unwrap().0, b"{}");

        let entries = fs.read_dir(Utf8Path::new("BP/entities")).await.unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["a.json", "b.json"]);

        let root_entries = fs.read_dir(Utf8Path::new("BP")).await.unwrap();
        let root_names: Vec<&str> = root_entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(root_names, ["entities", "entities-old", "items"]);
    }
}

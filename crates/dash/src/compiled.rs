//! The project as Salp builds it: compiled packs, and the project's own files
//! everywhere else.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound;
use std::sync::{Arc, RwLock};

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{
    canonical_path_str, is_within, project_child, DirEntry, FileRead, FsError, FsFuture,
    FsMetadata, PathKey, PathMapExt, PathStr, PathSubtreeExt, ProjectFs, SharedRead, SharedSource,
};
use salp_project_config::ProjectConfig;
use salp_workspace::{PackSources, SourceContent};

/// One compiled file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CompiledFile {
    /// The authored file at this path, unchanged.
    Copy(Utf8PathBuf),
    Content(SourceContent),
}

pub(crate) type CompiledFiles = BTreeMap<PathKey, CompiledFile>;

/// Where the answer to a question about a path comes from.
enum Found {
    /// The project's file or folder at the path.
    Authored,
    /// The project's file at another path.
    Moved(Utf8PathBuf),
    Content(SourceContent),
    Folder,
    Missing,
}

pub(crate) struct CompiledFs {
    inner: Arc<dyn ProjectFs>,
    pub(crate) packs: PackSources,
    files: RwLock<Arc<CompiledFiles>>,
}

fn metadata_of(content: &SourceContent) -> FsMetadata {
    FsMetadata {
        // Consumers compare contents where there is no time.
        len: content.bytes().len() as u64,
        ..FsMetadata::default()
    }
}

fn not_found(path: &Utf8Path) -> FsError {
    FsError::NotFound {
        path: path.to_owned(),
    }
}

impl CompiledFs {
    pub(crate) fn new(inner: Arc<dyn ProjectFs>, config: &ProjectConfig) -> Self {
        Self {
            inner,
            packs: PackSources::new(config),
            files: RwLock::default(),
        }
    }

    pub(crate) fn files(&self) -> Arc<CompiledFiles> {
        Arc::clone(&self.files.read().expect("compiled files lock"))
    }

    /// Serve `files` from now on. Returns where they differ from those before.
    pub(crate) fn replace(&self, files: CompiledFiles) -> BTreeSet<PathKey> {
        let files = Arc::new(files);
        let before = std::mem::replace(
            &mut *self.files.write().expect("compiled files lock"),
            Arc::clone(&files),
        );
        let removed = before.keys().filter(|path| !files.contains_key(*path));
        let written = files
            .iter()
            .filter(|(path, file)| before.get(*path) != Some(*file))
            .map(|(path, _)| path);
        removed.chain(written).cloned().collect()
    }

    fn find(&self, path: &Utf8Path) -> Found {
        let path = canonical(path);
        let path = Utf8Path::new(&*path);
        if !self.packs.contains(path) {
            return Found::Authored;
        }
        let files = self.files();
        match files.get_path(path) {
            Some(CompiledFile::Copy(source)) if source == path => Found::Authored,
            Some(CompiledFile::Copy(source)) => Found::Moved(source.clone()),
            Some(CompiledFile::Content(content)) => Found::Content(content.clone()),
            None if files.any_below(path.as_str()) => Found::Folder,
            None => Found::Missing,
        }
    }

    /// Where each path is found, and the authored paths to ask the project for.
    fn plan(&self, paths: &[Utf8PathBuf]) -> (Vec<Found>, Vec<Utf8PathBuf>) {
        let found: Vec<_> = paths.iter().map(|path| self.find(path)).collect();
        let authored = paths
            .iter()
            .zip(&found)
            .filter_map(|(path, found)| match found {
                Found::Authored => Some(path.clone()),
                Found::Moved(source) => Some(source.clone()),
                _ => None,
            })
            .collect();
        (found, authored)
    }

    fn compiled_metadata(&self, path: &Utf8Path) -> Option<FsMetadata> {
        match self.find(path) {
            Found::Content(content) => Some(metadata_of(&content)),
            Found::Folder => Some(FsMetadata {
                is_dir: true,
                ..FsMetadata::default()
            }),
            _ => None,
        }
    }
}

/// The project's `answers` for the paths it has, and `compiled` for the rest.
fn merge<T>(
    paths: &[Utf8PathBuf],
    found: Vec<Found>,
    answers: Vec<T>,
    moved: impl Fn(T) -> T,
    compiled: impl Fn(&Utf8Path, Found) -> T,
) -> Vec<T> {
    let mut answers = answers.into_iter();
    let mut next = || answers.next().expect("one answer for each path");
    paths
        .iter()
        .zip(found)
        .map(|(path, found)| match found {
            Found::Authored => next(),
            Found::Moved(_) => moved(next()),
            found => compiled(path, found),
        })
        .collect()
}

/// The time of a moved file says nothing about the path it moved to.
fn untimed(metadata: FsMetadata) -> FsMetadata {
    FsMetadata {
        modified_ns: None,
        version: None,
        ..metadata
    }
}

impl ProjectFs for CompiledFs {
    fn installed_extensions(&self) -> Option<&salp_fs::InstalledExtensions> {
        self.inner.installed_extensions()
    }

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        Box::pin(async move { Ok(self.read_with_metadata(path).await?.0) })
    }

    fn read_with_metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, (Vec<u8>, FsMetadata)> {
        Box::pin(async move {
            match self.find(path) {
                Found::Authored => self.inner.read_with_metadata(path).await,
                Found::Moved(source) => {
                    let (bytes, metadata) = self.inner.read_with_metadata(&source).await?;
                    Ok((bytes, untimed(metadata)))
                }
                Found::Content(content) => {
                    let metadata = metadata_of(&content);
                    Ok((content.bytes().to_vec(), metadata))
                }
                Found::Folder | Found::Missing => Err(not_found(path)),
            }
        })
    }

    fn read_batch_with_metadata<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<FileRead>> {
        Box::pin(async move {
            let (found, authored) = self.plan(paths);
            let answers = self.inner.read_batch_with_metadata(&authored).await?;
            Ok(merge(
                paths,
                found,
                answers,
                |read| read.map(|(bytes, metadata)| (bytes, untimed(metadata))),
                |path, found| match found {
                    Found::Content(content) => {
                        Ok((content.bytes().to_vec(), metadata_of(&content)))
                    }
                    _ => Err(not_found(path)),
                },
            ))
        })
    }

    fn read_shared_source<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> FsFuture<'a, Option<(SharedSource, FsMetadata)>> {
        Box::pin(async move {
            match self.find(path) {
                Found::Authored => self.inner.read_shared_source(path).await,
                Found::Moved(source) => Ok(self
                    .inner
                    .read_shared_source(&source)
                    .await?
                    .map(|(source, metadata)| (source, untimed(metadata)))),
                Found::Content(content) => {
                    let metadata = metadata_of(&content);
                    Ok(Some((content, metadata)))
                }
                Found::Folder | Found::Missing => Err(not_found(path)),
            }
        })
    }

    fn read_shared_sources<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Option<Vec<SharedRead>>> {
        Box::pin(async move {
            let (found, authored) = self.plan(paths);
            let Some(answers) = self.inner.read_shared_sources(&authored).await? else {
                return Ok(None);
            };
            Ok(Some(merge(
                paths,
                found,
                answers,
                |read| read.map(|(source, metadata)| (source, untimed(metadata))),
                |path, found| match found {
                    Found::Content(content) => {
                        let metadata = metadata_of(&content);
                        Ok((content, metadata))
                    }
                    _ => Err(not_found(path)),
                },
            )))
        })
    }

    fn case_insensitive(&self) -> FsFuture<'_, bool> {
        self.inner.case_insensitive()
    }

    // There is no `native_root`: the packs are not what the folder holds.

    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        Box::pin(async move {
            match self.find(path) {
                Found::Authored => self.inner.canonicalize(path).await,
                _ => Ok(PathKey::from(path).into_path_buf()),
            }
        })
    }

    fn canonicalize_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<Utf8PathBuf>>> {
        Box::pin(async move {
            let canonical = self.inner.canonicalize_batch(paths).await?;
            Ok(paths
                .iter()
                .zip(canonical)
                .map(|(path, canonical)| match self.find(path) {
                    Found::Authored => canonical,
                    _ => Some(PathKey::from(path).into_path_buf()),
                })
                .collect())
        })
    }

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.inner.write(path, bytes)
    }

    fn save<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.inner.save(path, bytes)
    }

    fn save_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), salp_fs::FsError>>> {
        self.inner.save_batch(files)
    }

    fn append<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.inner.append(path, bytes)
    }

    fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.rename(from, to)
    }

    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.remove_file(path)
    }

    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.create_dir_all(path)
    }

    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.remove_dir_all(path)
    }

    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            match self.find(path) {
                Found::Authored => self.inner.exists(path).await,
                Found::Missing => Ok(false),
                _ => Ok(true),
            }
        })
    }

    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        Box::pin(async move {
            match self.find(path) {
                Found::Authored => self.inner.metadata(path).await,
                Found::Moved(source) => Ok(untimed(self.inner.metadata(&source).await?)),
                _ => self.compiled_metadata(path).ok_or_else(|| not_found(path)),
            }
        })
    }

    fn metadata_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<FsMetadata>>> {
        Box::pin(async move {
            let (found, authored) = self.plan(paths);
            let answers = self.inner.metadata_batch(&authored).await?;
            Ok(merge(
                paths,
                found,
                answers,
                |metadata| metadata.map(untimed),
                |path, _| self.compiled_metadata(path),
            ))
        })
    }

    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            match self.find(path) {
                Found::Authored => self.inner.is_dir(path).await,
                found => Ok(matches!(found, Found::Folder)),
            }
        })
    }

    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        Box::pin(async move {
            let root = PathKey::from(path);
            if !self.packs.contains(&root) {
                return self.inner.read_dir(path).await;
            }
            let files = self.files();
            let mut entries = BTreeMap::new();
            for file in within(&files, root.as_str()).filter(|file| **file != root) {
                let below = file.as_str()[root.as_str().len()..].trim_start_matches('/');
                let (name, is_dir) = match below.split_once('/') {
                    Some((folder, _)) => (folder, true),
                    None => (below, false),
                };
                entries.entry(name).or_insert_with(|| DirEntry {
                    name: name.to_owned(),
                    path: project_child(&root, name),
                    is_dir,
                });
            }
            if entries.is_empty() {
                return Err(not_found(path));
            }
            Ok(entries.into_values().collect())
        })
    }

    fn walk_files<'a>(&'a self, root: &'a Utf8Path) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.walk_files_filtered(root, &[])
    }

    fn walk_files_filtered<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored_directory_names: &'a [&'a str],
    ) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        Box::pin(async move {
            let key = canonical(root);
            let root_is_compiled = self.packs.contains(Utf8Path::new(&*key));
            let holds_packs = self
                .packs
                .roots()
                .iter()
                .any(|pack| is_within(PathKey::from(pack.as_str()).as_str(), &key));
            if !root_is_compiled && !holds_packs {
                return self
                    .inner
                    .walk_files_filtered(root, ignored_directory_names)
                    .await;
            }
            let mut paths = BTreeSet::new();
            if !root_is_compiled {
                let walked = self
                    .inner
                    .walk_files_filtered(root, ignored_directory_names)
                    .await?;
                paths.extend(
                    walked
                        .into_iter()
                        .map(PathKey::from)
                        .filter(|path| !self.packs.contains(path)),
                );
            }
            let files = self.files();
            paths.extend(
                within(&files, &key)
                    .filter(|path| {
                        !salp_fs::is_pruned_below(
                            Utf8Path::new(&key),
                            path.parent().unwrap_or(Utf8Path::new("")),
                            ignored_directory_names,
                        )
                    })
                    .cloned(),
            );
            Ok(paths.into_iter().map(PathKey::into_path_buf).collect())
        })
    }
}

/// The spelling of `path` that packs and compiled files use. The project
/// itself is the empty path, however it was asked for.
fn canonical(path: &Utf8Path) -> Cow<'_, str> {
    match canonical_path_str(path.as_str()) {
        path if path == "." => Cow::Borrowed(""),
        path => path,
    }
}

/// The compiled file at `root` and those below it, in path order.
fn within<'a>(files: &'a CompiledFiles, root: &'a str) -> impl Iterator<Item = &'a PathKey> {
    files
        .range::<PathStr, _>((Bound::Included(PathStr::new(root)), Bound::Unbounded))
        .map(|(path, _)| path)
        .take_while(move |path| is_within(path.as_str(), root))
}

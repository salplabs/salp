//! What the service itself writes reaches the sources of the project at once.
//! A watcher tells of it too, but a search right after a write can come first.

use std::path::Path;
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{
    DirEntry, FileRead, FsError, FsFuture, FsMetadata, ProjectFs, SharedRead, SharedSource, Walk,
    WriteLock,
};

use crate::workspace_sources::WorkspaceRoots;

/// Reports every write to the open sources of a project, if there are any,
/// once it is over. Everything else goes straight to `inner`, also what has a
/// default: a file system may do that faster.
struct ReportedFs {
    inner: Arc<dyn ProjectFs>,
    roots: Arc<WorkspaceRoots>,
    /// The identity the project was admitted with.
    source_id: String,
}

/// `inner`, whose writes `roots` learn of.
pub(crate) fn reported(
    inner: Arc<dyn ProjectFs>,
    roots: Arc<WorkspaceRoots>,
    source_id: String,
) -> Arc<dyn ProjectFs> {
    Arc::new(ReportedFs {
        inner,
        roots,
        source_id,
    })
}

impl ReportedFs {
    fn report<'a, T: Send + 'a>(
        &'a self,
        paths: impl Iterator<Item = &'a Utf8Path>,
        write: FsFuture<'a, T>,
    ) -> FsFuture<'a, T> {
        let report = Report {
            fs: self,
            paths: paths.collect(),
        };
        Box::pin(async move {
            let _report = report;
            write.await
        })
    }
}

/// Reports when dropped: a write that failed or was given up may still have
/// changed something.
struct Report<'a> {
    fs: &'a ReportedFs,
    paths: Vec<&'a Utf8Path>,
}

impl Drop for Report<'_> {
    fn drop(&mut self) {
        let Some(sources) = self.fs.roots.find(&self.fs.source_id) else {
            return;
        };
        for path in &self.paths {
            if !path.is_absolute() {
                sources.watched_change(path);
                continue;
            }
            // Builds also write outside the project, where no search looks.
            let root = self.fs.inner.native_root().and_then(Utf8Path::from_path);
            if let Some(path) = root.and_then(|root| path.strip_prefix(root).ok()) {
                sources.watched_change(path);
            }
        }
    }
}

impl ProjectFs for ReportedFs {
    fn installed_extensions(&self) -> Option<&salp_fs::InstalledExtensions> {
        self.inner.installed_extensions()
    }

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.report([path].into_iter(), self.inner.write(path, bytes))
    }
    fn save<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.report([path].into_iter(), self.inner.save(path, bytes))
    }
    fn write_extended<'a>(
        &'a self,
        path: &'a Utf8Path,
        staging: &'a Utf8Path,
        original_len: Option<usize>,
        bytes: &'a [u8],
    ) -> FsFuture<'a, ()> {
        let write = self
            .inner
            .write_extended(path, staging, original_len, bytes);
        self.report([path].into_iter(), write)
    }
    fn write_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        let paths = files.iter().map(|(path, _)| *path);
        self.report(paths, self.inner.write_batch(files))
    }
    fn save_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        let paths = files.iter().map(|(path, _)| *path);
        self.report(paths, self.inner.save_batch(files))
    }
    fn write_batch_shared<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, SharedSource)],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        let paths = files.iter().map(|(path, _)| *path);
        self.report(paths, self.inner.write_batch_shared(files))
    }
    fn append<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.report([path].into_iter(), self.inner.append(path, bytes))
    }
    fn copy_file<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.report([to].into_iter(), self.inner.copy_file(from, to))
    }
    fn copy_batch<'a>(
        &'a self,
        files: &'a [(Utf8PathBuf, Utf8PathBuf)],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        let paths = files.iter().map(|(_, to)| to.as_path());
        self.report(paths, self.inner.copy_batch(files))
    }
    fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.report([from, to].into_iter(), self.inner.rename(from, to))
    }
    fn publish_new<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.report([from, to].into_iter(), self.inner.publish_new(from, to))
    }
    fn respell_folder<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.report([path].into_iter(), self.inner.respell_folder(path))
    }
    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.report([path].into_iter(), self.inner.remove_file(path))
    }
    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.report([path].into_iter(), self.inner.remove_dir_all(path))
    }

    // Empty folders hold nothing to search, and a changed folder means a walk.
    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.create_dir_all(path)
    }
    fn remove_empty_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.remove_empty_dir(path)
    }

    fn lock_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, WriteLock> {
        self.inner.lock_file(path)
    }
    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        self.inner.read(path)
    }
    fn read_with_metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, (Vec<u8>, FsMetadata)> {
        self.inner.read_with_metadata(path)
    }
    fn read_batch_with_metadata<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<FileRead>> {
        self.inner.read_batch_with_metadata(paths)
    }
    fn read_shared_source<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> FsFuture<'a, Option<(SharedSource, FsMetadata)>> {
        self.inner.read_shared_source(path)
    }
    fn read_shared_sources<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Option<Vec<SharedRead>>> {
        self.inner.read_shared_sources(paths)
    }
    fn read_listed_sources<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Option<Vec<SharedRead>>> {
        self.inner.read_listed_sources(paths)
    }
    fn case_insensitive(&self) -> FsFuture<'_, bool> {
        self.inner.case_insensitive()
    }
    fn same_output_folder<'a>(
        &'a self,
        left: &'a Utf8Path,
        right: &'a Utf8Path,
    ) -> FsFuture<'a, bool> {
        self.inner.same_output_folder(left, right)
    }
    fn uses_native_names(&self) -> bool {
        self.inner.uses_native_names()
    }
    fn native_root(&self) -> Option<&Path> {
        self.inner.native_root()
    }
    fn has_separate_targets(&self) -> bool {
        self.inner.has_separate_targets()
    }

    fn resolve_target<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        self.inner.resolve_target(path)
    }
    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        self.inner.canonicalize(path)
    }
    fn canonicalize_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<Utf8PathBuf>>> {
        self.inner.canonicalize_batch(paths)
    }
    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.exists(path)
    }
    fn is_link<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.is_link(path)
    }
    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.is_dir(path)
    }
    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        self.inner.metadata(path)
    }
    fn metadata_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<FsMetadata>>> {
        self.inner.metadata_batch(paths)
    }
    fn read_dir_with_links<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> FsFuture<'a, (Vec<DirEntry>, bool)> {
        self.inner.read_dir_with_links(path)
    }
    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        self.inner.read_dir(path)
    }
    fn walk_files<'a>(&'a self, root: &'a Utf8Path) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.inner.walk_files(root)
    }
    fn walk_files_filtered<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored: &'a [&'a str],
    ) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.inner.walk_files_filtered(root, ignored)
    }
    fn walk_files_with_identity<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored: &'a [&'a str],
    ) -> FsFuture<'a, Walk> {
        self.inner.walk_files_with_identity(root, ignored)
    }
}

#[cfg(test)]
#[path = "reported_fs_tests.rs"]
mod tests;

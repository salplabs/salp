//! The authored files one run reads: unsaved edits over the project's files.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{is_below, FsError, PathKey, PathMapExt, ProjectFs, SharedSource};
use salp_script::ProgramValue;
use salp_workspace::{PackSources, SourceContent};

pub(crate) struct Input {
    pub(crate) fs: Arc<dyn ProjectFs>,
    pub(crate) overlays: BTreeMap<PathKey, SourceContent>,
    /// Every path whose contents were asked for.
    pub(crate) read: Mutex<BTreeSet<PathKey>>,
    /// The first file that exists but cannot be read.
    pub(crate) unreadable: Mutex<Option<String>>,
}

fn value(source: SharedSource) -> ProgramValue {
    match source {
        SharedSource::Text(text) => ProgramValue::Text(text.materialize_arc().clone()),
        SharedSource::Binary(bytes) => ProgramValue::Bytes(bytes),
    }
}

impl Input {
    /// Every file in the packs, in path order.
    pub(crate) async fn files(&self, packs: &PackSources) -> Result<Vec<PathKey>, FsError> {
        let mut files = BTreeSet::new();
        let pruned = packs.prune_rules();
        for root in packs.roots() {
            if salp_fs::is_pruned_directory(root, &pruned) || !self.fs.exists(root).await? {
                continue;
            }
            let walked = self.fs.walk_files_filtered(root, &pruned).await?;
            files.extend(walked.into_iter().map(PathKey::from));
        }
        files.extend(self.overlays.keys().cloned());
        files.retain(|path| packs.contains(path));
        Ok(files.into_iter().collect())
    }

    /// The contents of each path, or `None` where there is no file.
    pub(crate) async fn read(
        &self,
        paths: &[Utf8PathBuf],
    ) -> Result<Vec<Option<ProgramValue>>, String> {
        self.read
            .lock()
            .expect("read paths lock")
            .extend(paths.iter().map(PathKey::from));
        let mut values: Vec<_> = paths
            .iter()
            .map(|path| {
                let overlay = self.overlays.get_path(path)?;
                Some(value(overlay.clone()))
            })
            .collect();
        let (saved, slots): (Vec<_>, Vec<_>) = paths
            .iter()
            .zip(&mut values)
            .filter(|(_, value)| value.is_none())
            .map(|(path, value)| (path.clone(), value))
            .unzip();
        let shared = self.fs.read_shared_sources(&saved).await;
        let reads = match shared.map_err(|error| self.unreadable(&error))? {
            Some(reads) => reads,
            None => self
                .fs
                .read_batch_with_metadata(&saved)
                .await
                .map_err(|error| self.unreadable(&error))?
                .into_iter()
                .map(|read| read.map(|(bytes, meta)| (SourceContent::from(bytes), meta)))
                .collect(),
        };
        for ((slot, path), read) in slots.into_iter().zip(&saved).zip(reads) {
            *slot = match read {
                Ok((source, _)) => Some(value(source)),
                Err(FsError::NotFound { .. }) => None,
                // Asking for the contents of a folder, or of a path below a
                // file, is an error or not found, depending on the platform.
                Err(error) => match self.fs.metadata(path).await {
                    Ok(metadata) if metadata.is_dir => None,
                    Err(
                        FsError::NotFound { .. }
                        | FsError::TypeMismatch { .. }
                        | FsError::Io {
                            kind: std::io::ErrorKind::NotADirectory,
                            ..
                        },
                    ) => None,
                    _ => return Err(self.unreadable(&error)),
                },
            };
        }
        Ok(values)
    }

    /// Remember `error`, which fails the run whatever becomes of it there.
    fn unreadable(&self, error: &FsError) -> String {
        let error = error.to_string();
        let mut unreadable = self.unreadable.lock().expect("read error lock");
        unreadable.get_or_insert_with(|| error.clone());
        error
    }

    /// The entries of a folder as JSON, or `None` if it is not one.
    pub(crate) async fn list(&self, path: &Utf8Path) -> Result<Option<String>, String> {
        let is_dir = self.fs.is_dir(path).await.unwrap_or(false);
        let mut entries = BTreeMap::new();
        if is_dir {
            let saved = self.fs.read_dir(path).await;
            let saved = saved.map_err(|error| error.to_string())?;
            entries.extend(saved.into_iter().map(|entry| (entry.name, entry.is_dir)));
        }
        // Unsaved files, and the folders only they are in.
        let root = PathKey::from(path);
        for file in self.overlays.keys() {
            if !is_below(file.as_str(), root.as_str()) {
                continue;
            }
            let below = file.as_str()[root.as_str().len()..].trim_start_matches('/');
            let (name, in_folder) = match below.split_once('/') {
                Some((folder, _)) => (folder, true),
                None => (below, false),
            };
            entries.entry(name.to_owned()).or_insert(in_folder);
        }
        if !is_dir && entries.is_empty() {
            return Ok(None);
        }
        let entries = entries
            .into_iter()
            .map(|(name, is_dir)| {
                let kind = if is_dir { "directory" } else { "file" };
                serde_json::json!({ "name": name, "kind": kind })
            })
            .collect::<Vec<_>>();
        Ok(Some(serde_json::Value::from(entries).to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::{DirEntry, FsFuture, MemFs};

    struct Denied(MemFs);

    impl ProjectFs for Denied {
        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            Box::pin(async move {
                Err(FsError::PermissionDenied {
                    path: path.into(),
                    message: "no access".into(),
                })
            })
        }

        fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
            self.0.is_dir(path)
        }

        fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
            self.0.exists(path)
        }

        fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
            self.0.read_dir(path)
        }

        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
            self.0.write(path, bytes)
        }

        fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.0.remove_file(path)
        }

        fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.0.create_dir_all(path)
        }

        fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.0.remove_dir_all(path)
        }
    }

    #[tokio::test]
    async fn denied_read_and_metadata_fail_the_run_even_if_the_plugin_ignores_the_error() {
        let path = "private/options.json";
        let input = Input {
            fs: Arc::new(Denied(MemFs::with_files([(path, "{}")]))),
            overlays: BTreeMap::new(),
            read: Mutex::default(),
            unreadable: Mutex::default(),
        };
        // ProjectFs also reads the file to determine its metadata.
        let error = input.read(&[path.into()]).await.unwrap_err();
        assert!(error.contains("no access"), "{error}");
        assert_eq!(input.unreadable.lock().unwrap().as_ref(), Some(&error));
    }
}

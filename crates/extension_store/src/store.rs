//! Changes the extension store of this computer, which the app, the CLI and
//! the tabs of a browser share.

use std::sync::Arc;
use std::time::Duration;

use camino::Utf8Path;
use salp_fs::{FsError, ProjectFs};
use salp_project_config::extension::{
    installed::{
        package_folder, project_id, valid_registry_version, ProjectTrust, StoreIndex, PROJECT_ID,
        STORE_INDEX,
    },
    ExtensionManifest,
};
use salp_protocol::HostError;

use super::registry::{self, Build};
use crate::{fs_error, internal, invalid, Effects};

/// The largest download. The registry allows less.
pub(super) const MAX_PACKAGE: usize = salp_npm_archive::MAX_ARCHIVE;
/// Held while packages and the index change.
const LOCK: &str = "index.lock";

pub(super) struct Store<'a> {
    pub(super) host: &'a dyn Effects,
    pub(super) fs: Arc<dyn ProjectFs>,
}

impl Store<'_> {
    pub(super) async fn install(
        &self,
        id: &str,
        version: Option<&str>,
        for_all_projects: bool,
        project: Option<Arc<dyn ProjectFs>>,
    ) -> Result<String, HostError> {
        let index = StoreIndex::read(&*self.fs).await.map_err(fs_error)?;
        // A version never changes, so an installed one needs no network.
        let installed = version.filter(|version| index.folder(id, version).is_some());
        let (version, download) = match installed {
            Some(version) => (version.to_owned(), None),
            None => {
                let details = registry::details(self.host, id).await?;
                let (version, build) = details.choose(id, version)?;
                let files = match index.folder(id, &version) {
                    Some(_) => None,
                    None => Some(self.download(id, &version, &build).await?),
                };
                (version, files.map(|files| (build.installed(), files)))
            }
        };
        let (_lock, mut index) = self.change().await?;
        let mut replaced = None;
        // Another window may have installed it meanwhile.
        if let Some((build, files)) = download.filter(|_| index.folder(id, &version).is_none()) {
            let folder = package_folder(id, &version, build.build);
            // What an interrupted install left.
            self.fs.remove_dir_all(&folder).await.map_err(fs_error)?;
            let paths: Vec<_> = files.keys().map(|path| folder.join(path)).collect();
            let writes: Vec<_> = paths
                .iter()
                .zip(files.values())
                .map(|(path, bytes)| (path.as_path(), bytes.as_slice()))
                .collect();
            for written in self.fs.write_batch(&writes).await.map_err(fs_error)? {
                written.map_err(fs_error)?;
            }
            let package = index.packages.entry(id.to_owned()).or_default();
            let old = package.versions.insert(version.clone(), build);
            replaced = old.map(|old| package_folder(id, &version, old.build));
        } else if index.folder(id, &version).is_none() {
            return Err(internal(format!(
                "`{id}` was uninstalled meanwhile: try again"
            )));
        }
        if for_all_projects {
            let package = index.packages.entry(id.to_owned()).or_default();
            package.global = Some(version.clone());
        }
        if let Some(project) = project {
            let trust = project_trust(&mut index, &*project).await?;
            trust.listed.insert(id.to_owned(), true);
        }
        self.write(&index).await?;
        if let Some(folder) = replaced {
            self.fs.remove_dir_all(&folder).await.map_err(fs_error)?;
        }
        Ok(version)
    }

    /// The files of a build, if they are what the registry reviewed.
    async fn download(
        &self,
        id: &str,
        version: &str,
        build: &Build,
    ) -> Result<std::collections::BTreeMap<String, Vec<u8>>, HostError> {
        let refuse = |why: String| internal(format!("can't install `{id}` {version}: {why}"));
        if !valid_registry_version(version) || !salp_npm_archive::registry_url(&build.tarball) {
            return Err(refuse("its registry entry is invalid".into()));
        }
        let archive = registry::fetch(self.host, &build.tarball, MAX_PACKAGE).await?;
        let files = salp_npm_archive::unpack(
            &archive,
            &build.integrity,
            &|root| root == "package",
            &|path| path != "package.json",
        )
        .map_err(refuse)?;
        let manifest = files
            .get("manifest.json")
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .ok_or_else(|| refuse("it has no manifest.json".into()))?;
        let manifest = ExtensionManifest::parse(manifest, id).map_err(refuse)?;
        if manifest.version != version {
            return Err(refuse(format!("it contains version {}", manifest.version)));
        }
        Ok(files)
    }

    pub(super) async fn remove(&self, id: &str) -> Result<(), HostError> {
        let (_lock, mut index) = self.change().await?;
        if index.packages.remove(id).is_none() {
            return Err(invalid(format!("extension `{id}` is not installed")));
        }
        self.write(&index).await?;
        self.fs
            .remove_dir_all(Utf8Path::new(id))
            .await
            .map_err(fs_error)
    }

    /// The index to change. Others wait until the lock is dropped.
    pub(super) async fn change(&self) -> Result<(salp_fs::WriteLock, StoreIndex), HostError> {
        let lock = self.lock().await?;
        let index = StoreIndex::read(&*self.fs).await.map_err(fs_error)?;
        Ok((lock, index))
    }

    async fn lock(&self) -> Result<salp_fs::WriteLock, HostError> {
        const TRIES: u32 = 100;
        let path = Utf8Path::new(LOCK);
        let mut result = self.fs.lock_file(path).await;
        for _ in 1..TRIES {
            if matches!(result, Ok(_) | Err(FsError::PermissionDenied { .. })) {
                break;
            }
            self.host.sleep(Duration::from_millis(100)).await;
            result = self.fs.lock_file(path).await;
        }
        result.map_err(|error| internal(format!("can't change the installed extensions: {error}")))
    }

    /// Readers never see a partly written index.
    pub(super) async fn write(&self, index: &StoreIndex) -> Result<(), HostError> {
        let bytes = serde_json::to_vec_pretty(index).map_err(internal)?;
        let path = Utf8Path::new(STORE_INDEX);
        let staged = Utf8Path::new("index.json.new");
        self.fs.write(staged, &bytes).await.map_err(fs_error)?;
        match self.fs.rename(staged, path).await {
            // Browsers can't rename, but publish a file when it is complete.
            Err(FsError::Unsupported { .. }) => {
                self.fs.write(path, &bytes).await.map_err(fs_error)?;
                self.fs.remove_file(staged).await.map_err(fs_error)
            }
            result => result.map_err(fs_error),
        }
    }
}

/// The answers for `project`. A project that the index doesn't know gets a new
/// id, also if it brings one. The caller holds the lock.
pub(super) async fn project_trust<'a>(
    index: &'a mut StoreIndex,
    project: &dyn ProjectFs,
) -> Result<&'a mut ProjectTrust, HostError> {
    let known = project_id(project).await;
    let id = match known.filter(|id| index.projects.contains_key(id)) {
        Some(id) => id,
        None => {
            let id = uuid::Uuid::new_v4().to_string();
            project
                .write(Utf8Path::new(PROJECT_ID), id.as_bytes())
                .await
                .map_err(fs_error)?;
            id
        }
    };
    Ok(index.projects.entry(id).or_default())
}

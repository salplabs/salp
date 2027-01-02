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
use crate::error;
use crate::host::Host;

/// The largest download. The registry allows less.
pub(super) const MAX_PACKAGE: usize = salp_npm_archive::MAX_ARCHIVE;
/// Held while packages and the index change.
const LOCK: &str = "index.lock";

pub(super) struct Store<'a, H: ?Sized> {
    pub(super) host: &'a H,
    pub(super) fs: Arc<dyn ProjectFs>,
}

impl<H: Host + ?Sized> Store<'_, H> {
    pub(super) async fn install(
        &self,
        id: &str,
        version: Option<&str>,
        for_all_projects: bool,
        root_path: Option<&str>,
    ) -> Result<String, HostError> {
        let index = StoreIndex::read(&*self.fs).await.map_err(error::fs)?;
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
                (version, files.map(|files| (build.installed, files)))
            }
        };
        let project = match root_path {
            Some(root) => Some(self.project(root).await?),
            None => None,
        };

        let _lock = self.lock().await?;
        let mut index = StoreIndex::read(&*self.fs).await.map_err(error::fs)?;
        // Another window may have installed it meanwhile.
        if let Some((build, files)) = download.filter(|_| index.folder(id, &version).is_none()) {
            let folder = package_folder(id, &version, build.build);
            // What an interrupted install left.
            self.fs.remove_dir_all(&folder).await.map_err(error::fs)?;
            let paths: Vec<_> = files.keys().map(|path| folder.join(path)).collect();
            let writes: Vec<_> = paths
                .iter()
                .zip(files.values())
                .map(|(path, bytes)| (path.as_path(), bytes.as_slice()))
                .collect();
            for written in self.fs.write_batch(&writes).await.map_err(error::fs)? {
                written.map_err(error::fs)?;
            }
            let package = index.packages.entry(id.to_owned()).or_default();
            package.versions.insert(version.clone(), build);
        }
        if for_all_projects {
            let package = index.packages.entry(id.to_owned()).or_default();
            package.global = Some(version.clone());
        }
        if let Some(project) = project {
            let trust = index.projects.entry(project).or_default();
            trust.listed.insert(id.to_owned(), true);
        }
        self.write(&index).await?;
        Ok(version)
    }

    /// The files of a build, if they are what the registry reviewed.
    async fn download(
        &self,
        id: &str,
        version: &str,
        build: &Build,
    ) -> Result<std::collections::BTreeMap<String, Vec<u8>>, HostError> {
        let invalid =
            |why: String| error::internal(format!("can't install `{id}` {version}: {why}"));
        if !valid_registry_version(version) || !salp_npm_archive::registry_url(&build.tarball) {
            return Err(invalid("its registry entry is invalid".into()));
        }
        let archive = registry::fetch(self.host, &build.tarball, MAX_PACKAGE).await?;
        let files = salp_npm_archive::unpack(
            &archive,
            &build.integrity,
            |root| root == "package",
            |path| path != "package.json",
        )
        .map_err(invalid)?;
        let manifest = files
            .get("manifest.json")
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .ok_or_else(|| invalid("it has no manifest.json".into()))?;
        let manifest = ExtensionManifest::parse(manifest, id).map_err(invalid)?;
        if manifest.version != version {
            return Err(invalid(format!("it contains version {}", manifest.version)));
        }
        Ok(files)
    }

    pub(super) async fn remove(&self, id: &str) -> Result<(), HostError> {
        let _lock = self.lock().await?;
        let mut index = StoreIndex::read(&*self.fs).await.map_err(error::fs)?;
        if index.packages.remove(id).is_none() {
            return Err(error::invalid(format!("extension `{id}` is not installed")));
        }
        self.write(&index).await?;
        self.fs
            .remove_dir_all(Utf8Path::new(id))
            .await
            .map_err(error::fs)
    }

    pub(super) async fn trust(
        &self,
        root: &str,
        change: impl FnOnce(&mut ProjectTrust),
    ) -> Result<(), HostError> {
        let project = self.project(root).await?;
        self.update(|index| change(index.projects.entry(project).or_default()))
            .await
    }

    pub(super) async fn update(
        &self,
        change: impl FnOnce(&mut StoreIndex),
    ) -> Result<(), HostError> {
        let _lock = self.lock().await?;
        let mut index = StoreIndex::read(&*self.fs).await.map_err(error::fs)?;
        change(&mut index);
        self.write(&index).await
    }

    /// The id under which answers for the project at `root` are kept.
    async fn project(&self, root: &str) -> Result<String, HostError> {
        let fs = self
            .host
            .admit_project(crate::drafts::project_root(root))?
            .source_fs;
        if let Some(id) = project_id(&*fs).await {
            return Ok(id);
        }
        let id = uuid::Uuid::new_v4().to_string();
        fs.write(Utf8Path::new(PROJECT_ID), id.as_bytes())
            .await
            .map_err(error::fs)?;
        Ok(id)
    }

    async fn lock(&self) -> Result<salp_fs::WriteLock, HostError> {
        const TRIES: u32 = 100;
        let path = Utf8Path::new(LOCK);
        let mut result = self.fs.lock_file(path).await;
        for _ in 1..TRIES {
            if result.is_ok() {
                break;
            }
            self.host.sleep(Duration::from_millis(100)).await;
            result = self.fs.lock_file(path).await;
        }
        result.map_err(|error| {
            error::internal(format!("can't change the installed extensions: {error}"))
        })
    }

    /// Readers never see a partly written index.
    async fn write(&self, index: &StoreIndex) -> Result<(), HostError> {
        let bytes = serde_json::to_vec_pretty(index).map_err(error::internal)?;
        let path = Utf8Path::new(STORE_INDEX);
        let staged = Utf8Path::new("index.json.new");
        self.fs.write(staged, &bytes).await.map_err(error::fs)?;
        match self.fs.rename(staged, path).await {
            // Browsers can't rename, but publish a file when it is complete.
            Err(FsError::Unsupported { .. }) => {
                self.fs.write(path, &bytes).await.map_err(error::fs)?;
                self.fs.remove_file(staged).await.map_err(error::fs)
            }
            result => result.map_err(error::fs),
        }
    }
}

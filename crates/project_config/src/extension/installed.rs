//! Which extensions apply to a project, and where each one's files are.
//!
//! An extension always comes whole from one place, the first of:
//! 1. `salp/extensions/<id>/` in the project,
//! 2. the version `salp.extensions` in `config.json` names,
//! 3. the version the user installed for all projects.
//!
//! The last two are in the store of this computer, as
//! `<id>/<version>-<build>/`. Its [`StoreIndex`] says which folders are
//! complete; it is written after a package and before one is removed.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{project_child, FsError, FsFuture, InstalledExtensions, ProjectFs};
use serde::{Deserialize, Serialize};

use super::EXTENSION_ROOT;

/// The [`StoreIndex`] in the store.
pub const STORE_INDEX: &str = "index.json";
/// Holds a random id of the project folder. The store records the user's
/// answers under it. Only ids that the store made count, so a project can't
/// bring an answer along.
pub const PROJECT_ID: &str = "salp/.local/project-id";

/// The largest manifest or theme that Salp reads.
pub const MAX_TEXT_FILE: usize = 1024 * 1024;

/// What the store holds.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct StoreIndex {
    pub packages: BTreeMap<String, InstalledPackage>,
    /// What the user allowed, by project id.
    pub projects: BTreeMap<String, ProjectTrust>,
    /// The user has read that extensions run code.
    pub notice_accepted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct InstalledPackage {
    /// The version that applies to all projects.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub global: Option<String>,
    pub versions: BTreeMap<String, InstalledBuild>,
}

/// The installed build of one version. The registry builds a version again
/// when an API changes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstalledBuild {
    pub build: u32,
    /// The UI API it was built for, if it has UI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_api: Option<u32>,
    /// The guest ABI it was built for, if it has WebAssembly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wasm_abi: Option<u32>,
}

/// The UI API that the app offers, `apiVersion` of
/// `packages/extension-sdk/shared-modules.json`.
pub const UI_API: u32 = 1;
/// The ABI that guests must have, `ABI_VERSION` of `salp_extension`.
pub const WASM_ABI: u32 = 6;

impl InstalledBuild {
    /// Whether this version of Salp can use the build.
    pub fn compatible(&self) -> bool {
        self.ui_api.is_none_or(|api| api == UI_API)
            && self.wasm_abi.is_none_or(|abi| abi == WASM_ABI)
    }
}

/// The answers for one project. Without an entry, the user wasn't asked.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectTrust {
    /// Extensions in the project's own folder.
    pub local: BTreeMap<String, bool>,
    /// Extensions `salp.extensions` lists.
    pub listed: BTreeMap<String, bool>,
    /// Generator scripts (`*.gen.js`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scripts: Option<bool>,
}

impl StoreIndex {
    pub fn read(store: &dyn ProjectFs) -> FsFuture<'_, Self> {
        Box::pin(async move {
            match store.read(Utf8Path::new(STORE_INDEX)).await {
                Ok(bytes) => serde_json::from_slice(&bytes)
                    .map_err(|error| FsError::Other(format!("invalid extension index: {error}"))),
                Err(FsError::NotFound { .. }) => Ok(Self::default()),
                Err(error) => Err(error),
            }
        })
    }

    /// The folder of an installed version that this Salp can use, relative to
    /// the store.
    pub fn folder(&self, id: &str, version: &str) -> Option<Utf8PathBuf> {
        let build = self.packages.get(id)?.versions.get(version)?;
        build
            .compatible()
            .then(|| package_folder(id, version, build.build))
    }
}

pub fn package_folder(id: &str, version: &str, build: u32) -> Utf8PathBuf {
    format!("{id}/{version}-{build}").into()
}

/// Whether `version` is `x.y.z` in plain numbers, as the registry requires.
pub fn valid_registry_version(version: &str) -> bool {
    let number = |part: &str| {
        (1..=9).contains(&part.len())
            && part.bytes().all(|byte| byte.is_ascii_digit())
            && (part.len() == 1 || !part.starts_with('0'))
    };
    version.split('.').count() == 3 && version.split('.').all(number)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExtensionOrigin {
    /// `salp/extensions/<id>/` in the project.
    Project,
    /// `salp.extensions` in `config.json`.
    Listed,
    /// Installed for all projects.
    Global,
}

/// One extension that applies to a project.
#[derive(Clone)]
pub struct ExtensionPackage {
    pub id: String,
    pub origin: ExtensionOrigin,
    /// The user's answer, or `None` if they weren't asked. Installing an
    /// extension for all projects is an answer.
    pub trusted: Option<bool>,
    /// The package's folder in [`ExtensionPackage::fs`].
    pub root: Utf8PathBuf,
    store: Option<Arc<dyn ProjectFs>>,
}

/// The same extension from the same folder with the same answer.
impl PartialEq for ExtensionPackage {
    fn eq(&self, other: &Self) -> bool {
        (&self.id, self.origin, self.trusted, &self.root)
            == (&other.id, other.origin, other.trusted, &other.root)
    }
}

impl std::fmt::Debug for ExtensionPackage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ExtensionPackage")
            .field("id", &self.id)
            .field("origin", &self.origin)
            .field("root", &self.root)
            .finish()
    }
}

impl ExtensionPackage {
    /// The filesystem with the package's files, for an extension of `project`.
    pub fn fs<'a>(&'a self, project: &'a dyn ProjectFs) -> &'a dyn ProjectFs {
        self.store.as_deref().unwrap_or(project)
    }

    pub fn manifest_path(&self) -> Utf8PathBuf {
        project_child(&self.root, "manifest.json")
    }

    /// The path of a file that the manifest names.
    pub fn path(&self, relative: &str) -> Utf8PathBuf {
        project_child(&self.root, relative.trim_start_matches("./"))
    }

    /// The manifest's path among the files of the project. That of an
    /// installed extension is virtual.
    pub fn project_manifest_path(&self) -> Utf8PathBuf {
        match self.store {
            Some(_) => format!(
                "{}/{}/manifest.json",
                salp_fs::layout::INSTALLED_DIR,
                self.id
            )
            .into(),
            None => self.manifest_path(),
        }
    }
}

/// A listed version that isn't installed, or an installed one whose build is
/// for another version of Salp.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissingExtension {
    pub id: String,
    pub version: String,
    pub origin: ExtensionOrigin,
}

/// The extensions of one project.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProjectExtensions {
    /// Global, listed, then the project's own, each by id. Later ones replace
    /// the hooks of earlier ones with the same name.
    pub packages: Vec<ExtensionPackage>,
    /// Extensions that must be downloaded before the project can use them.
    pub missing: Vec<MissingExtension>,
    /// This host runs scripts without a sandbox.
    pub scripts_need_trust: bool,
    /// The answer for generator scripts.
    pub scripts_trusted: Option<bool>,
}

impl ProjectExtensions {
    /// Whether the JavaScript of `package` may run during checks and builds.
    pub fn may_run_scripts(&self, package: &ExtensionPackage) -> bool {
        !self.scripts_need_trust || package.trusted == Some(true)
    }

    /// Whether the project's generator scripts may run.
    pub fn may_run_generators(&self) -> bool {
        !self.scripts_need_trust || self.scripts_trusted == Some(true)
    }
}

/// `salp.extensions` of a config, also if other settings are invalid.
pub fn listed_extensions(config: &str) -> BTreeMap<String, String> {
    #[derive(Default, Deserialize)]
    #[serde(default)]
    struct Config {
        salp: Salp,
    }
    #[derive(Default, Deserialize)]
    #[serde(default)]
    struct Salp {
        extensions: BTreeMap<String, String>,
    }
    salp_json::from_str::<Config>(config)
        .unwrap_or_default()
        .salp
        .extensions
}

/// The id that [`StoreIndex::projects`] uses for the project.
pub async fn project_id(project: &dyn ProjectFs) -> Option<String> {
    let bytes = project.read(Utf8Path::new(PROJECT_ID)).await.ok()?;
    let id = String::from_utf8(bytes).ok()?.trim().to_owned();
    (!id.is_empty()).then_some(id)
}

/// Resolve the extensions of `project`. Nothing is installed or evaluated.
pub fn project_extensions(project: &dyn ProjectFs) -> FsFuture<'_, ProjectExtensions> {
    Box::pin(resolve(Some(project), project.installed_extensions()))
}

/// The extensions installed for all projects.
pub fn global_extensions(installed: &InstalledExtensions) -> FsFuture<'_, ProjectExtensions> {
    Box::pin(resolve(None, Some(installed)))
}

async fn resolve(
    project: Option<&dyn ProjectFs>,
    installed: Option<&InstalledExtensions>,
) -> Result<ProjectExtensions, FsError> {
    let own = match project {
        Some(project) => own_extensions(project).await?,
        None => BTreeSet::new(),
    };
    let Some(installed) = installed else {
        return Ok(ProjectExtensions {
            packages: own.into_iter().map(|id| local(id, None)).collect(),
            ..Default::default()
        });
    };
    let store = installed.fs.as_ref();
    let index = StoreIndex::read(store).await?;
    let mut listed = BTreeMap::new();
    let mut trust = None;
    if let Some(project) = project {
        if let Ok(config) = project.read(Utf8Path::new("config.json")).await {
            listed = listed_extensions(&String::from_utf8_lossy(&config));
        }
        if !index.projects.is_empty() {
            trust = project_id(project)
                .await
                .and_then(|id| index.projects.get(&id));
        }
    }

    let mut found = ProjectExtensions {
        scripts_need_trust: installed.scripts_need_trust,
        scripts_trusted: trust.and_then(|trust| trust.scripts),
        ..Default::default()
    };
    let stored = |id: &str, version: &str, origin, trusted| {
        Some(ExtensionPackage {
            id: id.to_owned(),
            origin,
            trusted,
            root: index.folder(id, version)?,
            store: Some(Arc::clone(&installed.fs)),
        })
    };
    for (id, package) in &index.packages {
        if own.contains(id) || listed.contains_key(id) {
            continue;
        }
        if let Some(version) = &package.global {
            let origin = ExtensionOrigin::Global;
            match stored(id, version, origin, Some(true)) {
                Some(package) => found.packages.push(package),
                None => found.missing.push(MissingExtension {
                    id: id.clone(),
                    version: version.clone(),
                    origin,
                }),
            }
        }
    }
    for (id, version) in listed.iter().filter(|(id, _)| !own.contains(*id)) {
        let global = index.packages.get(id).is_some_and(|it| it.global.is_some());
        let trusted = trust
            .and_then(|trust| trust.listed.get(id).copied())
            .or(global.then_some(true));
        match stored(id, version, ExtensionOrigin::Listed, trusted) {
            Some(package) => found.packages.push(package),
            None => found.missing.push(MissingExtension {
                id: id.clone(),
                version: version.clone(),
                origin: ExtensionOrigin::Listed,
            }),
        }
    }
    for id in own {
        let trusted = trust.and_then(|trust| trust.local.get(&id).copied());
        found.packages.push(local(id, trusted));
    }
    Ok(found)
}

fn local(id: String, trusted: Option<bool>) -> ExtensionPackage {
    ExtensionPackage {
        root: project_child(Utf8Path::new(EXTENSION_ROOT), &id),
        id,
        origin: ExtensionOrigin::Project,
        trusted,
        store: None,
    }
}

/// The ids of the folders in `salp/extensions` with a manifest.
async fn own_extensions(project: &dyn ProjectFs) -> Result<BTreeSet<String>, FsError> {
    let root = Utf8Path::new(EXTENSION_ROOT);
    let mut ids = BTreeSet::new();
    if !project.exists(root).await? {
        return Ok(ids);
    }
    for entry in project.read_dir(root).await? {
        if entry.is_dir
            && project
                .exists(&project_child(&entry.path, "manifest.json"))
                .await?
        {
            ids.insert(entry.name);
        }
    }
    Ok(ids)
}

/// Whether the registry can have an extension with this id.
pub fn valid_registry_id(id: &str) -> bool {
    (2..=64).contains(&id.len())
        && id.as_bytes()[0].is_ascii_lowercase()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// Whether `salp.extensions` can name this package.
pub fn valid_listing(id: &str, version: &str) -> bool {
    valid_registry_id(id) && valid_registry_version(version)
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;

    fn store(index: serde_json::Value) -> InstalledExtensions {
        InstalledExtensions {
            fs: Arc::new(MemFs::with_files([(STORE_INDEX, index.to_string())])),
            scripts_need_trust: true,
        }
    }

    fn index() -> serde_json::Value {
        serde_json::json!({
            "packages": {
                "yaml": { "global": "1.0.0", "versions": { "1.0.0": { "build": 1 }, "2.0.0": { "build": 3, "wasmAbi": WASM_ABI } } },
                "loop": { "versions": { "1.0.0": { "build": 1 }, "2.0.0": { "build": 1, "uiApi": UI_API + 1 } } }
            },
            "projects": { "known": { "local": { "own": true }, "listed": { "loop": false }, "scripts": true } }
        })
    }

    async fn found_in(files: &[(&str, &str)]) -> ProjectExtensions {
        let project = MemFs::with_files(files.iter().copied()).with_extensions(store(index()));
        project_extensions(&project).await.unwrap()
    }

    fn summary(found: &ProjectExtensions) -> Vec<(&str, ExtensionOrigin, &str, Option<bool>)> {
        found
            .packages
            .iter()
            .map(|it| (it.id.as_str(), it.origin, it.root.as_str(), it.trusted))
            .collect()
    }

    #[tokio::test]
    async fn listed_versions_win_over_global_ones_and_the_project_over_both() {
        use ExtensionOrigin::*;
        assert_eq!(
            summary(&found_in(&[]).await),
            [("yaml", Global, "yaml/1.0.0-1", Some(true))]
        );
        let config = r#"{"salp":{"extensions":{"yaml":"2.0.0","loop":"1.0.0","gone":"1.2.3"}}}"#;
        let found = found_in(&[("config.json", config)]).await;
        assert_eq!(
            summary(&found),
            [
                ("loop", Listed, "loop/1.0.0-1", None),
                ("yaml", Listed, "yaml/2.0.0-3", Some(true)),
            ]
        );
        let missing = |found: &ProjectExtensions| {
            let missing = found.missing.iter();
            missing
                .map(|it| format!("{} {}", it.id, it.version))
                .collect::<Vec<_>>()
        };
        assert_eq!(missing(&found), ["gone 1.2.3"]);
        // A build for another UI API has to be replaced.
        let other = r#"{"salp":{"extensions":{"loop":"2.0.0"}}}"#;
        assert_eq!(
            missing(&found_in(&[("config.json", other)]).await),
            ["loop 2.0.0"]
        );
        let found = found_in(&[
            ("config.json", config),
            ("salp/extensions/yaml/manifest.json", "{}"),
        ])
        .await;
        assert_eq!(
            summary(&found),
            [
                ("loop", Listed, "loop/1.0.0-1", None),
                ("yaml", Project, "salp/extensions/yaml", None),
            ]
        );
    }

    #[tokio::test]
    async fn answers_belong_to_the_project_folder_and_the_origin() {
        let own = ("salp/extensions/own/manifest.json", "{}");
        let config = ("config.json", r#"{"salp":{"extensions":{"loop":"1.0.0"}}}"#);
        let known = found_in(&[own, config, (PROJECT_ID, "known\n")]).await;
        let trusted = |found: &ProjectExtensions, id: &str| {
            found
                .packages
                .iter()
                .find(|it| it.id == id)
                .unwrap()
                .trusted
        };
        assert_eq!(trusted(&known, "own"), Some(true));
        assert_eq!(trusted(&known, "loop"), Some(false));
        assert!(known.may_run_generators());

        let copy = found_in(&[
            own,
            config,
            ("salp/extensions/loop/manifest.json", "{}"),
            (PROJECT_ID, "other"),
        ])
        .await;
        assert_eq!(trusted(&copy, "own"), None);
        assert!(!copy.may_run_generators());
        // A local copy of a listed extension has its own answer.
        let local = found_in(&[
            ("salp/extensions/loop/manifest.json", "{}"),
            (PROJECT_ID, "known"),
        ])
        .await;
        assert_eq!(trusted(&local, "loop"), None);
    }

    #[test]
    fn registry_versions_are_three_plain_numbers() {
        for version in ["1.0.0", "0.12.3"] {
            assert!(valid_registry_version(version), "{version}");
        }
        for version in [
            "1.0",
            "1.0.0-beta",
            "01.0.0",
            "1.0.0.0",
            "1..0",
            "../1.0",
            "",
        ] {
            assert!(!valid_registry_version(version), "{version}");
        }
    }
}

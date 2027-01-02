//! Reads the registry, a static site that `salplabs/extensions` publishes.

use std::time::Duration;

use camino::Utf8Path;
use salp_fs::ProjectFs;
use salp_project_config::extension::installed::{valid_registry_id, InstalledBuild};
use salp_protocol::{ErrorCode, ExtensionDetails, ExtensionVersion, HostError, RegistryExtension};
use serde::{Deserialize, Serialize};

use crate::error;
use crate::host::Host;

pub(super) const REGISTRY: &str = "https://extensions.salp.app";
const CATALOG_COPY: &str = "catalog.json";
const DAY: u64 = 24 * 60 * 60 * 1000;
const MAX_JSON: usize = 8 * 1024 * 1024;
const MAX_ICON: usize = 64 * 1024;

#[derive(Serialize, Deserialize)]
struct Catalog {
    extensions: Vec<RegistryExtension>,
}

/// The last catalog, for offline use and the daily check for updates.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogCopy {
    read_at: u64,
    catalog: Catalog,
}

/// `<id>.json` of the registry.
#[derive(Deserialize)]
pub(super) struct Details {
    license: String,
    repository: Option<String>,
    #[serde(default)]
    readme: String,
    versions: Vec<Version>,
}

#[derive(Deserialize)]
struct Version {
    version: String,
    salp: Option<String>,
    builds: Vec<Build>,
}

#[derive(Deserialize)]
pub(super) struct Build {
    #[serde(flatten)]
    pub(super) installed: InstalledBuild,
    pub(super) tarball: String,
    pub(super) integrity: String,
    pub(super) size: u64,
}

pub(super) async fn fetch<H: Host + ?Sized>(
    host: &H,
    url: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, HostError> {
    let http = host
        .http()
        .ok_or_else(|| HostError::unsupported("this host has no network access"))?;
    let mut request = salp_host::HttpRequest::get(url);
    request.max_bytes = max_bytes;
    request.timeout = Duration::from_secs(60);
    http.fetch(request).await
}

/// The catalog and whether it is an older copy because the registry can't be
/// reached.
pub(super) async fn catalog<H: Host + ?Sized>(
    host: &H,
    store: &dyn ProjectFs,
    refresh: bool,
) -> Result<(Vec<RegistryExtension>, bool), HostError> {
    let path = Utf8Path::new(CATALOG_COPY);
    let copy = match store.read(path).await {
        Ok(bytes) => serde_json::from_slice::<CatalogCopy>(&bytes).ok(),
        Err(_) => None,
    };
    let now = host.now_millis();
    let copy = match copy {
        Some(copy) if !refresh && now.saturating_sub(copy.read_at) < DAY => {
            return Ok((copy.catalog.extensions, false));
        }
        copy => copy,
    };
    let fetched = async {
        let bytes = fetch(host, &format!("{REGISTRY}/catalog.json"), MAX_JSON).await?;
        let mut catalog: Catalog = serde_json::from_slice(&bytes).map_err(|error| {
            error::internal(format!("the extension catalog is invalid: {error}"))
        })?;
        catalog
            .extensions
            .retain(|extension| valid_registry_id(&extension.id));
        Ok::<_, HostError>(catalog)
    }
    .await;
    match (fetched, copy) {
        (Ok(catalog), _) => {
            let copy = CatalogCopy {
                read_at: now,
                catalog,
            };
            if let Ok(bytes) = serde_json::to_vec(&copy) {
                // Without a copy, the next check reads the registry again.
                let _ = store.write(path, &bytes).await;
            }
            Ok((copy.catalog.extensions, false))
        }
        (Err(_), Some(copy)) => Ok((copy.catalog.extensions, true)),
        (Err(error), None) => Err(error),
    }
}

pub(super) async fn details<H: Host + ?Sized>(host: &H, id: &str) -> Result<Details, HostError> {
    if !valid_registry_id(id) {
        return Err(error::invalid(format!("`{id}` is not an extension id")));
    }
    let bytes = fetch(host, &format!("{REGISTRY}/{id}.json"), MAX_JSON)
        .await
        .map_err(|error| match error.code {
            ErrorCode::NotFound => HostError::new(
                ErrorCode::NotFound,
                format!("the registry has no extension `{id}`"),
            ),
            _ => error,
        })?;
    serde_json::from_slice(&bytes).map_err(|error| {
        error::internal(format!("the registry entry of `{id}` is invalid: {error}"))
    })
}

pub(super) async fn icon<H: Host + ?Sized>(host: &H, url: &str) -> Result<String, HostError> {
    let inside = url
        .strip_prefix(REGISTRY)
        .is_some_and(|path| path.starts_with('/') && !path.contains(".."));
    if !inside {
        return Err(error::invalid("icons must come from the registry"));
    }
    String::from_utf8(fetch(host, url, MAX_ICON).await?)
        .map_err(|_| error::invalid("the icon is not an SVG file"))
}

impl Details {
    /// The build to install: of `version`, or of the newest version that this
    /// Salp can use.
    pub(super) fn choose(
        self,
        id: &str,
        version: Option<&str>,
    ) -> Result<(String, Build), HostError> {
        let mut oldest_salp = None;
        let mut found = false;
        for release in self.versions {
            if version.is_some_and(|version| version != release.version) {
                continue;
            }
            found = true;
            oldest_salp = oldest_salp.or(release.salp.clone());
            let number = release.version.clone();
            if let Some(build) = release.usable_build() {
                return Ok((number, build));
            }
        }
        let wanted = version.map_or(String::new(), |version| format!(" {version}"));
        Err(HostError::new(
            ErrorCode::NotFound,
            match (found, oldest_salp) {
                (false, _) => format!("the registry has no version{wanted} of `{id}`"),
                (true, Some(salp)) if !salp_reaches(&salp) => {
                    format!("`{id}`{wanted} needs Salp {salp} or newer")
                }
                (true, _) => format!("`{id}`{wanted} doesn't work with this version of Salp"),
            },
        ))
    }

    pub(super) fn into_wire(self) -> ExtensionDetails {
        ExtensionDetails {
            license: self.license,
            repository: self.repository,
            readme: self.readme,
            versions: self
                .versions
                .into_iter()
                .map(|release| ExtensionVersion {
                    version: release.version.clone(),
                    salp: release.salp.clone(),
                    size: release.usable_build().map(|build| build.size),
                })
                .collect(),
        }
    }
}

impl Version {
    /// The newest build for the APIs of this Salp.
    fn usable_build(self) -> Option<Build> {
        if self.salp.is_some_and(|salp| !salp_reaches(&salp)) {
            return None;
        }
        self.builds
            .into_iter()
            .filter(|build| build.installed.compatible())
            .max_by_key(|build| build.installed.build)
    }
}

/// Whether this Salp is at least version `oldest`.
fn salp_reaches(oldest: &str) -> bool {
    let parts = |version: &str| {
        let release = version.split(['-', '+']).next().unwrap_or_default();
        let parts = release.split('.').map(|part| part.parse().unwrap_or(0));
        parts.collect::<Vec<u64>>()
    };
    parts(env!("CARGO_PKG_VERSION")) >= parts(oldest)
}

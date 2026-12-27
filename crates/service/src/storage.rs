//! Settings › Storage: every area of [`StorageArea::ALL`], listed and removed
//! from the registry. Device areas live below the data root (OPFS `salp/` in
//! browsers), project areas below `salp/.local/`, and browser databases are sized
//! and cleared by the IDE, which owns them.
//!
//! An entry id is `<area path>:<partition>`; the partition is empty for a
//! whole area and validated again on removal.

use camino::{Utf8Path, Utf8PathBuf};
use salp_host::CacheStore;
use salp_protocol::{
    HostError, StorageArea, StorageBackend, StorageEntry, StorageListRequest, StorageRemoveRequest,
    StorageRequest, StorageResponse, StorageScope,
};

use crate::host::{Host, ProjectAdmit};
use crate::Service;

pub(crate) async fn handle<H: Host>(
    service: &Service<H>,
    request: StorageRequest,
) -> Result<StorageResponse, HostError> {
    match request {
        StorageRequest::List(request) => Ok(StorageResponse::Entries {
            entries: list(service, request).await?,
        }),
        StorageRequest::Remove(request) => {
            remove(service, request).await?;
            Ok(StorageResponse::Empty)
        }
    }
}

async fn list<H: Host>(
    service: &Service<H>,
    request: StorageListRequest,
) -> Result<Vec<StorageEntry>, HostError> {
    let mut entries = Vec::new();
    let wanted = |area: &StorageArea| {
        request
            .areas
            .as_ref()
            .is_none_or(|areas| areas.contains(area))
    };
    for area in StorageArea::ALL.into_iter().filter(wanted) {
        let info = area.info();
        let listed = match (info.scope, info.backend) {
            // The IDE measures its databases; only it can open them.
            (_, StorageBackend::BrowserDatabase) => {
                Ok(vec![StorageEntry::new(area, "", info.label)])
            }
            (StorageScope::Device, StorageBackend::Files) => device_entries(service, area).await,
            (StorageScope::Project, StorageBackend::Files) => match &request.root_path {
                Some(root) => project_entries(&service.host, root, area).await,
                None => Ok(Vec::new()),
            },
        };
        // One unreadable area (a permission error, OPFS unavailable) leaves
        // the others listed; the area is simply missing until it reads again.
        if let Ok(listed) = listed {
            entries.extend(listed);
        }
    }
    Ok(entries)
}

async fn remove<H: Host>(
    service: &Service<H>,
    StorageRemoveRequest { id, root_path }: StorageRemoveRequest,
) -> Result<(), HostError> {
    let unknown = || invalid(format!("'{id}' is not a removable storage entry"));
    let (area, name) = StorageArea::parse_entry_id(&id).ok_or_else(unknown)?;
    let info = area.info();
    if !info.removable {
        return Err(unknown());
    }
    match (info.scope, info.backend) {
        (_, StorageBackend::BrowserDatabase) => Err(invalid(format!(
            "'{id}' is a browser database; the IDE clears it"
        ))),
        (StorageScope::Device, StorageBackend::Files) => {
            remove_device(service, area, name, unknown).await
        }
        (StorageScope::Project, StorageBackend::Files) => {
            if area == StorageArea::ProjectCache && name == salp_fs::layout::OWNERSHIP_CACHE {
                return Err(unknown());
            }
            let root = root_path.ok_or_else(unknown)?;
            let path = project_path(area, name).ok_or_else(unknown)?;
            let fs = service.host.admit_project(&root)?.source_fs;
            match fs.remove_dir_all(&path).await {
                Ok(()) => Ok(()),
                Err(salp_fs::FsError::NotFound { .. }) => Ok(()),
                Err(error) => Err(crate::error::internal(error.to_string())),
            }
        }
    }
}

/// Reads or removes the files of one device area.
fn device_store(area: StorageArea) -> CacheStore {
    CacheStore::new(area.path(), 0)
}

async fn device_entries<H: Host>(
    service: &Service<H>,
    area: StorageArea,
) -> Result<Vec<StorageEntry>, HostError> {
    match area {
        // Only validated revisions, with their release details.
        #[cfg(feature = "vanilla")]
        StorageArea::Vanilla => {
            return crate::vanilla::storage_entries(&service.state.vanilla).await
        }
        // Downloads with their release details and whether a server runs them.
        #[cfg(all(feature = "bds", not(target_arch = "wasm32")))]
        StorageArea::Bds => return server_downloads(&service.host).await,
        _ => {}
    }
    let _ = service;
    let info = area.info();
    let store = device_store(area);
    if !info.partitioned {
        let (bytes, files) = store.size().await.map_err(crate::error::internal)?;
        if files == 0 {
            return Ok(Vec::new());
        }
        let mut entry = StorageEntry::new(area, "", info.label);
        entry.bytes = bytes;
        entry.files = Some(files);
        return Ok(vec![entry]);
    }
    let partitions = store.partitions().await.map_err(crate::error::internal)?;
    Ok(partitions
        .into_iter()
        .map(|partition| {
            let mut entry = StorageEntry::new(
                area,
                &partition.name,
                partition_label(area, &partition.name),
            );
            entry.bytes = partition.bytes;
            entry.files = Some(partition.entries);
            if let Some((edition, version)) = game_partition(area, &partition.name) {
                entry.edition = Some(edition.into());
                entry.version = Some(version.into());
            }
            entry
        })
        .collect())
}

async fn remove_device<H: Host>(
    service: &Service<H>,
    area: StorageArea,
    name: &str,
    unknown: impl Fn() -> HostError,
) -> Result<(), HostError> {
    match area {
        // Forgets the loaded packs with the files.
        #[cfg(feature = "vanilla")]
        StorageArea::Vanilla => {
            return crate::vanilla::remove_revision(&service.state.vanilla, name).await
        }
        // Refuses a version a server runs.
        #[cfg(all(feature = "bds", not(target_arch = "wasm32")))]
        StorageArea::Bds => {
            salp_bds::parse_download_id(name).ok_or_else(&unknown)?;
            let download = name.to_owned();
            return service
                .host
                .spawn_blocking(move || {
                    salp_bds::BdsManager::process()
                        .remove_download(&download)
                        .map_err(crate::bds::host_error)
                })
                .await;
        }
        _ => {}
    }
    let _ = service;
    let store = device_store(area);
    let removed = match (area.info().partitioned, name.is_empty()) {
        (true, false) if salp_host::valid_partition_name(name) => store.remove_partition(name),
        (false, true) => store.remove_all(),
        _ => return Err(unknown()),
    };
    removed.await.map_err(crate::error::internal)
}

fn invalid(message: String) -> HostError {
    HostError::new(salp_protocol::ErrorCode::InvalidInput, message)
}

/// The label of one partition; areas without names of their own show it as is.
fn partition_label(area: StorageArea, name: &str) -> String {
    match (area, game_partition(area, name)) {
        (_, Some(("stable", version))) => format!("Stable {version}"),
        (_, Some((_, version))) => format!("Preview {version}"),
        (StorageArea::ScriptTypes, None) => "Other npm packages".into(),
        (StorageArea::Extensions, None) => {
            format!("Engine {}", name.trim_start_matches("engine_"))
        }
        (StorageArea::ProjectCache, None) => match name {
            "build" => "Build cache and pack ownership".into(),
            "lint" => "Check results".into(),
            "db" => "Language and check memos".into(),
            "export" => "Export archives".into(),
            "speculative" => "Background builds".into(),
            other => other.into(),
        },
        _ => name.into(),
    }
}

/// `stable_1.21.90` → (`stable`, `1.21.90`): Script API types for one game build.
fn game_partition(area: StorageArea, name: &str) -> Option<(&str, &str)> {
    if area != StorageArea::ScriptTypes {
        return None;
    }
    let (edition, version) = name.split_once('_')?;
    matches!(edition, "stable" | "preview").then_some((edition, version))
}

#[cfg(all(feature = "bds", not(target_arch = "wasm32")))]
async fn server_downloads<H: Host + ?Sized>(host: &H) -> Result<Vec<StorageEntry>, HostError> {
    host.spawn_blocking(|| {
        Ok(salp_bds::BdsManager::process()
            .downloads()
            .into_iter()
            .map(|(download, in_use)| {
                let preview = download.edition == salp_protocol::MinecraftEdition::Preview;
                let platform = match download.platform {
                    salp_bds::ServerPlatform::Linux => "Linux",
                    salp_bds::ServerPlatform::Windows => "Windows",
                };
                let label = format!(
                    "{} {} ({platform})",
                    if preview { "Preview" } else { "Stable" },
                    download.version
                );
                let mut entry = StorageEntry::new(StorageArea::Bds, &download.id, label);
                entry.bytes = download.bytes;
                entry.edition = Some(download.edition.as_str().into());
                entry.version = Some(download.version);
                entry.in_use = in_use;
                entry
            })
            .collect())
    })
    .await
}

/// The project directory an entry names: the area, or one of its partitions.
fn project_path(area: StorageArea, name: &str) -> Option<Utf8PathBuf> {
    let info = area.info();
    if info.scope != StorageScope::Project {
        return None;
    }
    match (info.partitioned, name.is_empty()) {
        (false, true) => Some(info.path.into()),
        (true, false) if salp_host::valid_partition_name(name) => {
            Some(Utf8Path::new(info.path).join(name))
        }
        _ => None,
    }
}

async fn project_entries<H: Host + ?Sized>(
    host: &H,
    root: &str,
    area: StorageArea,
) -> Result<Vec<StorageEntry>, HostError> {
    let fs = host.admit_project(root)?.source_fs;
    let info = area.info();
    let mut names = Vec::new();
    if info.partitioned {
        if let Ok(children) = fs.read_dir(Utf8Path::new(info.path)).await {
            names.extend(
                children
                    .into_iter()
                    .filter(|child| child.is_dir && salp_host::valid_partition_name(&child.name))
                    .map(|child| child.name),
            );
        }
    } else if fs.is_dir(Utf8Path::new(info.path)).await.unwrap_or(false) {
        names.push(String::new());
    }
    let mut entries = Vec::new();
    for name in names {
        let path = project_path(area, &name).expect("listed project storage paths are valid");
        let files = fs.walk_files(&path).await.unwrap_or_default();
        // Like device areas, an empty folder is not an entry.
        if files.is_empty() {
            continue;
        }
        let bytes = fs
            .metadata_batch(&files)
            .await
            .unwrap_or_default()
            .into_iter()
            .flatten()
            .map(|metadata| metadata.len)
            .sum();
        let label = if name.is_empty() {
            info.label.into()
        } else {
            partition_label(area, &name)
        };
        let mut entry = StorageEntry::new(area, &name, label);
        entry.bytes = bytes;
        entry.files = Some(files.len() as u64);
        if area == StorageArea::ProjectCache && name == salp_fs::layout::OWNERSHIP_CACHE {
            entry.rebuildable = false;
            entry.removable = false;
        }
        entries.push(entry);
    }
    Ok(entries)
}

/// Never called: compiling it proves native storage futures are `Send`.
#[cfg(not(target_arch = "wasm32"))]
fn _storage_futures_are_send<H: Host>(service: &Service<H>, request: StorageRequest) {
    fn send<T: Send>(_: T) {}
    send(handle(service, request));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_entries_only_name_salp_areas() {
        assert_eq!(
            project_path(StorageArea::ProjectCache, "build"),
            Some(Utf8PathBuf::from("salp/.local/cache/build"))
        );
        assert_eq!(
            project_path(StorageArea::ProjectTrash, ""),
            Some(Utf8PathBuf::from("salp/.local/trash"))
        );
        for (area, name) in [
            (StorageArea::ProjectCache, ".."),
            (StorageArea::ProjectCache, "a/b"),
            (StorageArea::ProjectCache, ""),
            (StorageArea::ProjectTrash, "x"),
            (StorageArea::Vanilla, "build"),
        ] {
            assert_eq!(project_path(area, name), None, "{area:?}:{name}");
        }
    }

    #[test]
    fn partitions_are_labelled_by_their_area() {
        let label = partition_label;
        assert_eq!(
            label(StorageArea::ScriptTypes, "stable_1.21.90"),
            "Stable 1.21.90"
        );
        assert_eq!(
            label(StorageArea::ScriptTypes, "preview_1.21.100.20"),
            "Preview 1.21.100.20"
        );
        assert_eq!(label(StorageArea::ScriptTypes, "npm"), "Other npm packages");
        assert_eq!(label(StorageArea::Extensions, "engine_00ff"), "Engine 00ff");
        assert_eq!(
            label(StorageArea::ProjectCache, "build"),
            "Build cache and pack ownership"
        );
    }
}

//! Pack and module identities shared by native Minecraft consumers.
use crate::TargetResolver;
use camino::Utf8PathBuf;
use salp_project_config::{ProjectConfig, TargetName};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub(crate) fn header_id(manifest: &[u8]) -> Option<String> {
    let manifest = salp_export::parse_manifest_value(manifest).ok()?;
    let id = manifest.pointer("/header/uuid")?.as_str()?;
    uuid::Uuid::parse_str(id).ok().map(|id| id.to_string())
}

/// The channels whose packs carry their own UUIDs: this computer's exports,
/// and builds for the project's Dedicated Server.
pub(crate) fn channels(ledger: Option<PathBuf>, resolver: &dyn TargetResolver) -> Vec<String> {
    let server = resolver
        .identity(TargetName::Server)
        .map(|identity| identity.ledger.into_std_path_buf());
    ledger
        .into_iter()
        .chain(server)
        .flat_map(|history| salp_export::channels(&history))
        .collect()
}
/// The UUIDs of a pack or module authored as `uuid`, on its own and in `channels`.
pub(crate) fn identities(uuid: &str, channels: &[String]) -> Vec<String> {
    let exported = channels
        .iter()
        .filter_map(|channel| salp_export::export_identity::channel_uuid(uuid, channel).ok());
    std::iter::once(uuid.to_owned()).chain(exported).collect()
}

/// Only configured source packs participate. A dependency's UUID in a
/// manifest does not make that dependency a project pack.
pub(crate) struct ProjectPacks {
    pub complete: bool,
    pub manifests: BTreeMap<Utf8PathBuf, Vec<u8>>,
    pub sources: BTreeMap<String, String>,
}

impl ProjectPacks {
    pub fn read(root: &str, config: &ProjectConfig, channels: &[String]) -> Self {
        let mut manifests = BTreeMap::new();
        let mut sources = BTreeMap::new();
        let mut identified = 0;
        for folder in config.packs.values() {
            let Ok(path) = crate::paths::project_relative(
                root,
                salp_fs::project_child(camino::Utf8Path::new(folder), "manifest.json").as_str(),
            ) else {
                continue;
            };
            let bytes = std::fs::read(Path::new(root).join(&path)).unwrap_or_default();
            if let Some(uuid) = header_id(&bytes) {
                identified += 1;
                for id in identities(&uuid, channels) {
                    sources.insert(
                        id,
                        path.parent().expect("manifest has a parent").to_string(),
                    );
                }
            }
            manifests.insert(path, bytes);
        }
        Self {
            complete: identified == config.packs.len(),
            manifests,
            sources,
        }
    }
}

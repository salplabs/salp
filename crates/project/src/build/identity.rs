//! Channel identities for destinations such as a Dedicated Server instance.
//!
//! Packs there carry UUIDs derived from the channel and versions from its own
//! history. A resource pack's version advances whenever its files change, so
//! the server's clients download it again instead of using their cached copy;
//! behavior changes alone keep the version, so scripts and functions reload.

use std::collections::{BTreeMap, BTreeSet};

use camino::Utf8PathBuf;
use salp_fs::PathKey;
use salp_project_config::target::{ChannelIdentity, IdentityManifest, PackKind};
use salp_protocol::ExportAllocation;
use serde::{Deserialize, Serialize};

use super::encode::PreparedOutput;
use crate::BuildError;

/// What a destination's packs carry now, saved beside its version history.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IdentityReceipt {
    pub(crate) allocation: ExportAllocation,
    /// The built manifests before rewriting, by published path.
    pub(crate) manifests: BTreeMap<String, String>,
}

pub(crate) fn load_receipt(identity: &ChannelIdentity) -> Option<IdentityReceipt> {
    let bytes = std::fs::read(identity.receipt.as_std_path()).ok()?;
    serde_json::from_slice::<IdentityReceipt>(&bytes)
        .ok()
        .filter(|receipt| receipt.allocation.label == identity.label)
}

fn save_receipt(identity: &ChannelIdentity, receipt: &IdentityReceipt) -> Result<(), BuildError> {
    let path = identity.receipt.as_std_path();
    let bytes =
        serde_json::to_vec_pretty(receipt).map_err(|error| BuildError::Other(error.to_string()))?;
    let io = |error: std::io::Error| {
        BuildError::Other(format!("Could not save {}: {error}", identity.receipt))
    };
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(io)?;
    }
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&temporary, bytes).map_err(io)?;
    std::fs::rename(&temporary, path).map_err(io)?;
    Ok(())
}

/// The channel UUID a destination with `identity` gives the pack authored as `uuid`.
pub(crate) fn channel_uuid(identity: &ChannelIdentity, uuid: &str) -> Option<String> {
    let receipt = load_receipt(identity)?;
    salp_export::export_identity::channel_uuid(uuid, &receipt.allocation.identity.channel).ok()
}

/// Rewrite the manifests among `outputs` that land in destinations with a
/// channel identity. `rewrite` receives each rewritten output's index and bytes.
/// `published` says whether an output's bytes are the ones last published at
/// its path, which the build cache knows even when a build doesn't use it.
pub(crate) fn apply(
    manifests: &[IdentityManifest<'_>],
    outputs: &[PreparedOutput],
    prunable: &BTreeSet<PathKey>,
    published: impl Fn(&PreparedOutput) -> bool,
    mut rewrite: impl FnMut(usize, Vec<u8>),
) -> Result<(), BuildError> {
    let mut destinations = manifests
        .iter()
        .map(|manifest| manifest.destination)
        .collect::<Vec<_>>();
    destinations.dedup();
    for destination in destinations {
        let manifests = manifests
            .iter()
            .filter(|manifest| manifest.destination == destination)
            .collect::<Vec<_>>();
        let identity = manifests[0].identity;
        // The destination's manifests as built, before rewriting.
        let found = manifests
            .iter()
            .filter_map(|manifest| {
                let index = outputs
                    .iter()
                    .position(|output| output.input.target_path.as_path() == manifest.manifest)?;
                Some((manifest.manifest.clone(), index))
            })
            .collect::<Vec<_>>();
        if found.is_empty() {
            continue;
        }
        let authored = found
            .iter()
            .map(|(path, index)| (path.to_string(), outputs[*index].bytes.bytes().to_vec()))
            .collect::<BTreeMap<_, _>>();
        let resource_roots = manifests
            .iter()
            .filter(|manifest| manifest.kind == PackKind::Resource)
            .filter_map(|manifest| manifest.manifest.parent().map(Utf8PathBuf::from))
            .collect::<Vec<_>>();
        // An output the cache or this session's memory can vouch for is
        // unchanged, `--no-cache` builds included; anything else in a resource
        // pack, or a file removed from one, is new to clients.
        let resources_changed = outputs.iter().any(|output| {
            let path = output.input.target_path.as_path();
            !found.iter().any(|(manifest, _)| manifest == path)
                && output.memory_changed
                && !published(output)
                && resource_roots.iter().any(|root| path.starts_with(root))
        }) || {
            // Cold builds offer every owned output for pruning; only those no
            // output claims again are removed.
            let claimed = outputs
                .iter()
                .map(|output| output.input.target_path.clone())
                .collect::<BTreeSet<_>>();
            prunable.iter().any(|path| {
                !claimed.contains(path)
                    && resource_roots
                        .iter()
                        .any(|root| path.as_path().starts_with(root))
            })
        };
        let texts = authored
            .iter()
            .map(|(path, bytes)| (path.clone(), String::from_utf8_lossy(bytes).into_owned()))
            .collect::<BTreeMap<_, _>>();
        let receipt = load_receipt(identity);
        let current = receipt
            .as_ref()
            .filter(|receipt| !resources_changed && receipt.manifests == texts);
        let allocation = match current {
            Some(receipt) => receipt.allocation.clone(),
            None => salp_export::Channel {
                label: &identity.label,
                history: salp_export::History::File(identity.ledger.as_std_path()),
                minimum: None,
            }
            .assign_one(&authored)
            .map(|(allocation, _)| allocation)
            .map_err(|error| {
                BuildError::Other(format!(
                    "Could not version the {} packs: {error}",
                    identity.label
                ))
            })?,
        };
        let mut rewritten = authored;
        salp_export::apply_identity(&mut rewritten, &allocation).map_err(|error| {
            BuildError::Other(format!(
                "Could not rewrite the {} packs: {error}",
                identity.label
            ))
        })?;
        if current.is_none() {
            // The reservation precedes publication; an abandoned build skips a version.
            save_receipt(
                identity,
                &IdentityReceipt {
                    allocation,
                    manifests: texts,
                },
            )?;
        }
        for (path, index) in found {
            if let Some(bytes) = rewritten.remove(path.as_str()) {
                rewrite(index, bytes);
            }
        }
    }
    Ok(())
}

//! Apply a development build the engine published into the server instance's
//! `development_*_packs`: activate its packs in the world and decide whether
//! the server reloads or restarts.

use salp_export::SourceManifest;
use salp_project_config::reload::{PackReload, ReloadNeed};
use salp_syntax::{CollectSorted as _, Order as _};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::{Path, PathBuf};

use salp_project_config::{find_project_config, parse_project_config};
use serde_json::Value;

use crate::instance::Instance;
use crate::settings::write_atomic;
use crate::worlds::MANAGED_PACKS_FILE;
use crate::{BdsError, Result};

/// One pack published into the instance.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackOutput {
    /// Folder name inside `development_*_packs`.
    pub folder: String,
    pub dir: PathBuf,
    pub uuid: String,
    pub version: Value,
    pub behavior: bool,
    pub resources: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeployOutcome {
    pub packs: Vec<String>,
    pub files_changed: usize,
    /// A change the server can only pick up by restarting: pack set, manifests,
    /// world pack references, or definitions outside scripts and functions.
    pub needs_restart: bool,
}

/// The project's packs the latest builds published into `instance`: folders
/// whose manifest carries one of the project's pack UUIDs (`authored`) or its
/// `bds` channel UUID. Foreign packs and unreadable manifests are left alone,
/// and of several folders with one UUID, such as a copy an older Salp left,
/// the most recently written wins.
pub(crate) fn installed_packs(instance: &Instance, authored: &BTreeSet<String>) -> Installed {
    scan_packs(instance, authored).unwrap_or_else(|error| Installed {
        unreadable: vec![error.to_string()],
        ..Installed::default()
    })
}

fn scan_packs(instance: &Instance, authored: &BTreeSet<String>) -> Result<Installed> {
    // Builds give server packs UUIDs of the channel their receipt allocated.
    let channel = server_channel(instance)?;
    let mut unreadable = Vec::new();
    let mut ours = BTreeMap::new();
    for uuid in authored {
        ours.insert(uuid.to_ascii_lowercase(), uuid.clone());
        if let Some(channel) = &channel {
            match salp_export::export_identity::channel_uuid(uuid, channel) {
                Ok(id) => {
                    ours.insert(id, uuid.clone());
                }
                Err(error) => unreadable.push(error.to_string()),
            }
        }
    }
    let mut unidentified = BTreeSet::new();
    let mut found: Vec<(PackOutput, Option<std::time::SystemTime>)> = Vec::new();
    for parent in [instance.behavior_packs_dir(), instance.resource_packs_dir()] {
        let entries = match std::fs::read_dir(&parent) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && !parent.is_symlink() => {
                continue
            }
            Err(error) => {
                unreadable.push(format!("{}: {error}", parent.display()));
                continue;
            }
        };
        let mut dirs = Vec::new();
        for entry in entries {
            match entry.and_then(|entry| Ok((entry.file_type()?, entry.path()))) {
                Ok((kind, path)) if kind.is_dir() => dirs.push(path),
                // The build leaves user-owned links alone. Skipping one
                // cannot prove that a previously managed pack is gone.
                Ok((kind, path)) if kind.is_symlink() => {
                    unreadable.push(format!("{} is a link", path.display()));
                }
                Ok(_) => {}
                Err(error) => unreadable.push(format!("{}: {error}", parent.display())),
            }
        }
        dirs.order();
        for dir in dirs {
            let pack = match read_pack(&dir) {
                Ok(Some(pack)) => pack,
                Ok(None) => continue,
                Err(error) => {
                    unreadable.push(error.to_string());
                    continue;
                }
            };
            if !ours.contains_key(&pack.uuid) {
                unidentified.insert(pack.uuid);
                continue;
            }
            let written = std::fs::metadata(dir.join("manifest.json"))
                .and_then(|metadata| metadata.modified())
                .ok();
            match found.iter_mut().find(|(known, _)| known.uuid == pack.uuid) {
                // Newest first; within one timestamp tick, the newer version.
                Some(known)
                    if known.1 < written
                        || (known.1 == written && newer(&pack.version, &known.0.version)) =>
                {
                    *known = (pack, written)
                }
                Some(_) => {}
                None => found.push((pack, written)),
            }
        }
    }
    let replaced: BTreeSet<_> = found
        .iter()
        .filter(|(pack, _)| !authored.contains(&pack.uuid))
        .map(|(pack, _)| ours[&pack.uuid].clone())
        .into_set();
    // Activating both copies would let an old authored folder stand in
    // for a lost channel on the next scan.
    found.retain(|(pack, _)| !replaced.contains(&pack.uuid));
    Ok(Installed {
        channel: channel.map(|_| ours),
        replaced,
        packs: found.into_iter().map(|(pack, _)| pack).collect(),
        unreadable,
        unidentified,
    })
}

/// The project's packs in an instance, and the folders whose manifest
/// couldn't be read, which are left out.
#[derive(Default)]
pub(crate) struct Installed {
    /// Identities from the build receipt remain known even if a manifest is unreadable.
    channel: Option<BTreeMap<String, String>>,
    pub packs: Vec<PackOutput>,
    pub unreadable: Vec<String>,
    /// Authored IDs whose channel version is installed.
    replaced: BTreeSet<String>,
    /// A receipt may be missing or may precede publication of a new channel.
    /// In either case active packs on disk can look foreign.
    unidentified: BTreeSet<String>,
}

/// Whether manifest version `a` (`[major, minor, patch]`) is above `b`.
fn newer(a: &Value, b: &Value) -> bool {
    let parts = |value: &Value| {
        if let Some(version) = value.as_str().and_then(salp_export::parse_version) {
            return version.map(u64::from).to_vec();
        }
        value
            .as_array()
            .map(|parts| {
                parts
                    .iter()
                    .map(|part| part.as_u64().unwrap_or(0))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    parts(a) > parts(b)
}

/// The channel the instance's builds allocated server pack identities on.
fn server_channel(instance: &Instance) -> Result<Option<String>> {
    let path = instance.state_dir().join(crate::targets::RECEIPT);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !path.is_symlink() => {
            // Only a legacy installation has neither file. A build saves
            // the allocation ledger before publishing a channel receipt.
            let ledger = instance.state_dir().join(crate::targets::AUTHORITY);
            match ledger.symlink_metadata() {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                _ => {
                    return Err(BdsError::InvalidInput(format!(
                        "Missing server build receipt {}",
                        path.display()
                    )))
                }
            }
        }
        Err(error) => {
            return Err(BdsError::io(format!("Could not read {}", path.display()))(
                error,
            ))
        }
    };
    #[derive(serde::Deserialize)]
    struct Receipt {
        allocation: salp_protocol::ExportAllocation,
    }
    let Receipt { allocation } = serde_json::from_slice(&bytes)
        .map_err(|error| BdsError::InvalidInput(format!("{}: {error}", path.display())))?;
    let authority = &allocation.authority;
    if allocation.label != "bds"
        || authority.len() != 32
        || !authority
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || allocation.identity.channel != format!("bds-{authority}")
    {
        return Err(BdsError::InvalidInput(format!(
            "{} has no valid server channel",
            path.display()
        )));
    }
    Ok(Some(allocation.identity.channel))
}

/// The enabled experiments of the project at `project`, and the header UUIDs
/// its packs are authored with.
pub(crate) fn project_settings(project: &Path) -> Result<(Vec<String>, BTreeSet<String>)> {
    let config_path = find_project_config(project)
        .ok_or_else(|| BdsError::Config(format!("no config.json in {}", project.display())))?;
    let source = std::fs::read_to_string(&config_path).map_err(BdsError::io(format!(
        "Could not read {}",
        config_path.display()
    )))?;
    let config = parse_project_config(&source).map_err(|error| BdsError::Config(error.message))?;
    let root = config_path.parent().unwrap_or(project);
    let mut authored = BTreeSet::new();
    for pack in config.packs.values() {
        let path = root
            .join(pack.trim_start_matches("./").trim_end_matches('/'))
            .join("manifest.json");
        let text = std::fs::read_to_string(&path)
            .map_err(BdsError::io(format!("Could not read {}", path.display())))?;
        let document = salp_json::JsonDocument::parse_tolerant(
            text.trim_start_matches('\u{feff}'),
            path.to_str(),
        )
        .map_err(|error| BdsError::Config(error.to_string()))?;
        let manifest = document.root();
        if matches!(
            manifest.and_then(pack_type),
            Some(
                salp_protocol::ScaffoldPackType::SkinPack
                    | salp_protocol::ScaffoldPackType::WorldTemplate
            )
        ) {
            continue;
        }
        let id = manifest
            .and_then(|root| root.pointer("/header/uuid"))
            .and_then(salp_json::JsonNode::as_str)
            .and_then(SourceManifest::parse_id)
            .ok_or_else(|| {
                BdsError::Config(format!("{} has no valid pack UUID", path.display()))
            })?;
        authored.insert(id.to_string());
    }
    let experiments = config
        .experimental_gameplay
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(name, enabled)| enabled.then_some(name))
        .collect();
    Ok((experiments, authored))
}

/// What a build wrote to and removed from the instance, and whether the
/// server has to restart to pick it up.
pub(crate) fn outcome(
    instance: &Instance,
    written: &[PathBuf],
    removed: &[PathBuf],
) -> DeployOutcome {
    let parents = [instance.behavior_packs_dir(), instance.resource_packs_dir()];
    let mut packs = BTreeSet::new();
    let mut need = ReloadNeed::default();
    for path in written.iter().chain(removed) {
        let Some(relative) = parents
            .iter()
            .find_map(|parent| path.strip_prefix(parent).ok())
        else {
            continue;
        };
        let mut components = relative.components();
        let Some(folder) = components.next() else {
            continue;
        };
        packs.insert(folder.as_os_str().to_string_lossy().into_owned());
        need.change(&components.as_path().to_string_lossy());
    }
    DeployOutcome {
        packs: packs.into_iter().collect(),
        files_changed: written.len() + removed.len(),
        // `/reload` picks up scripts and functions; anything else restarts.
        needs_restart: need.get() == Some(PackReload::Packs),
    }
}

/// Reference the instance's packs in `world`; returns whether references
/// changed. `warn` hears of packs that may be older copies of them.
pub(crate) fn activate(
    instance: &Instance,
    world: &Path,
    authored: &BTreeSet<String>,
    warn: impl FnOnce(String),
) -> Result<bool> {
    let installed = scan_packs(instance, authored)?;
    activate_packs(world, &installed, authored, warn)
}

fn pack_type(manifest: salp_json::JsonNode<'_>) -> Option<salp_protocol::ScaffoldPackType> {
    salp_protocol::ScaffoldPackType::from_module_types(
        manifest
            .get("modules")
            .and_then(salp_json::JsonNode::as_array)
            .into_iter()
            .flatten()
            .filter_map(|module| module.get("type").and_then(salp_json::JsonNode::as_str)),
    )
}

fn read_pack(dir: &Path) -> Result<Option<PackOutput>> {
    let path = dir.join("manifest.json");
    // A folder left in place without its manifest can still be active.
    let text = std::fs::read_to_string(&path)
        .map_err(BdsError::io(format!("Could not read {}", path.display())))?;
    let parsed = SourceManifest::parse(&text)
        .map_err(|error| BdsError::InvalidInput(format!("{}: {error}", path.display())))?;
    let uuid = parsed.id.to_string();
    let manifest = parsed.document().root().expect("validated manifest header");
    let version = manifest
        .pointer("/header/version")
        .expect("validated manifest version")
        .to_value();
    let kind = pack_type(manifest);
    if kind.is_none() {
        return Err(BdsError::InvalidInput(format!(
            "{} has no recognized pack module",
            path.display()
        )));
    }
    let behavior = kind == Some(salp_protocol::ScaffoldPackType::BehaviorPack);
    let resources = kind == Some(salp_protocol::ScaffoldPackType::ResourcePack);
    if !behavior && !resources {
        return Ok(None);
    }
    Ok(Some(PackOutput {
        folder: dir
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| uuid.clone()),
        dir: dir.to_path_buf(),
        uuid,
        version,
        behavior,
        resources,
    }))
}

fn canonical_pack_id(id: &str) -> String {
    SourceManifest::parse_id(id)
        .map(|id| id.to_string())
        .unwrap_or_else(|| id.to_ascii_lowercase())
}

// Channel UUIDs always carry version 5, but authored UUIDs can too.
fn possible_channel_id(id: &str) -> bool {
    SourceManifest::parse_id(id).is_some_and(|id| id.get_version_num() == 5)
}

fn activate_packs(
    world: &Path,
    installed: &Installed,
    authored: &BTreeSet<String>,
    warn: impl FnOnce(String),
) -> Result<bool> {
    if !world.is_dir() {
        return Ok(false);
    }
    let managed_path = world.join(MANAGED_PACKS_FILE);
    let previous: BTreeSet<_> = read_json::<BTreeSet<String>>(&managed_path)
        .unwrap_or_default()
        .into_iter()
        .map(|id| canonical_pack_id(&id))
        .into_set();
    let outputs = &installed.packs;
    let ids: BTreeSet<String> = outputs.iter().map(|pack| pack.uuid.clone()).into_set();
    // A complete publication replaces every configured world pack, even
    // across an authority change. An unrelated unreadable folder cannot
    // invalidate those verified replacements.
    let complete = authored.is_subset(&installed.replaced);
    if !complete {
        // A legacy installation may retain a retired pack's folder.
        // Authored copies cannot prove a partial channel publication.
        let legacy = installed.channel.is_none()
            && authored.is_subset(&previous)
            && authored.is_subset(&ids);
        let uncertain: Vec<_> = previous
            .difference(&ids)
            .filter(|id| {
                if installed.unidentified.contains(*id) {
                    !legacy
                } else {
                    !installed.replaced.contains(*id) && !installed.unreadable.is_empty()
                }
            })
            .map(String::as_str)
            .collect();
        if !uncertain.is_empty() {
            return Err(BdsError::InvalidInput(format!(
                "WARNING: Kept active packs {} because Salp's records are missing or incomplete. {}",
                uncertain.join(", "),
                installed.unreadable.first().map_or("", String::as_str)
            )));
        }
    }
    // A pushed project world can still reference authored identities. Replace
    // those references as well as the previous BDS channel's managed identities.
    let exported_ids = match std::fs::File::open(world.join("salp-export.json")) {
        Ok(file) => {
            let mut bytes = Vec::new();
            file.take((salp_export::MAX_EXPORT_RECEIPT_BYTES + 1) as u64)
                .read_to_end(&mut bytes)
                .map_err(BdsError::io("Could not read world export receipt"))?;
            salp_export::world_export_pack_ids(&bytes)
                .map_err(|error| BdsError::InvalidInput(error.to_string()))?
                .into_iter()
                .map(|(exported, original)| (exported, canonical_pack_id(&original)))
                .into_map()
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(error) => {
            return Err(BdsError::Io {
                context: "Could not open world export receipt".into(),
                source: error,
            })
        }
    };
    // Both are read before either is written, so a damaged one changes nothing.
    let incomplete = !installed.unreadable.is_empty() || !installed.unidentified.is_empty();
    let mut references = Vec::new();
    let mut unproven = Vec::new();
    for (file, select) in [
        (
            "world_behavior_packs.json",
            (|pack: &PackOutput| pack.behavior) as fn(&PackOutput) -> bool,
        ),
        ("world_resource_packs.json", |pack: &PackOutput| {
            pack.resources
        }),
    ] {
        let path = world.join(file);
        let existing = read_references(&path)?;
        let mut next = Vec::new();
        for entry in &existing {
            let id = entry
                .get("pack_id")
                .and_then(Value::as_str)
                .map(canonical_pack_id)
                .unwrap_or_default();
            // A push drops the managed list, but the world still tells us
            // which unknown IDs are active and what kind they belong to.
            let original = exported_ids
                .get(&id)
                .or_else(|| installed.channel.as_ref()?.get(&id))
                .unwrap_or(&id);
            // The previous channel may have used another random authority.
            // Until the entire publication is present, adding a pack of
            // the same kind could activate a second copy.
            let maybe_ours = !authored.contains(original)
                && possible_channel_id(&id)
                && outputs.iter().any(select);
            if maybe_ours && (installed.channel.is_none() || (!complete && !previous.contains(&id)))
            {
                return Err(BdsError::InvalidInput(format!(
                    "WARNING: Kept active pack {id} in {} because Salp's records are missing or incomplete. Please build again for the server.",
                    world.display()
                )));
            }
            // The one readable copy can be older than the active one.
            if !installed.unreadable.is_empty()
                && outputs
                    .iter()
                    .any(|pack| pack.uuid == id && newer(&entry["version"], &pack.version))
            {
                return Err(BdsError::InvalidInput(format!(
                    "Kept active pack {id} because only an older copy could be read"
                )));
            }
            if previous.contains(&id) {
                continue;
            }
            // It may as well be another add-on's, so it stays. Later builds
            // find the managed list and don't say it again.
            if maybe_ours && previous.is_empty() {
                unproven.push(format!("{id} in {file}"));
            }
            if authored.contains(original) {
                // Pushing a world resets the managed list. Its original pack
                // references still need protection on the first activation.
                let stale_or_missing = || {
                    !outputs.iter().any(|pack| {
                        &pack.uuid == original
                            && select(pack)
                            && !newer(&entry["version"], &pack.version)
                    })
                };
                if !installed.replaced.contains(original)
                    && (installed.channel.is_some() || (incomplete && stale_or_missing()))
                {
                    return Err(BdsError::InvalidInput(format!("Cannot safely replace world pack {id} with an incomplete server pack inventory")));
                }
                continue;
            }
            if !ids.contains(&id) {
                next.push(entry.clone());
            }
        }
        next.extend(
            outputs
                .iter()
                .filter(|pack| select(pack))
                .map(|pack| serde_json::json!({ "pack_id": pack.uuid, "version": pack.version })),
        );
        if next != existing {
            references.push((path, next));
        }
    }
    let changed = !references.is_empty();
    for (path, next) in references {
        write_atomic(&path, &serde_json::to_vec_pretty(&next).expect("serialize"))?;
    }
    if previous != ids {
        write_atomic(
            &managed_path,
            &serde_json::to_vec_pretty(&ids).expect("serialize"),
        )?;
    }
    if !unproven.is_empty() {
        warn(format!(
            "WARNING: Kept active pack {} of {}, which may be an older copy of one of this project's packs. If it isn't another add-on's, remove it from that file.",
            unproven.join(", "),
            world.display()
        ));
    }
    Ok(changed)
}

/// The packs in a world's `world_*_packs.json`, in which comments are allowed as
/// in manifests. Refuses a damaged file, as replacing it would lose references
/// to packs that are not from the project.
fn read_references(path: &Path) -> Result<Vec<Value>> {
    let damaged = |error: String| {
        BdsError::InvalidInput(format!(
            "{} is damaged: {error}. Repair it, or delete it if the world needs no other packs",
            path.display()
        ))
    };
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(damaged(error.to_string())),
    };
    if bytes.trim_ascii().is_empty() {
        return Ok(Vec::new());
    }
    match salp_export::parse_manifest_value(&bytes).map_err(damaged)? {
        Value::Array(entries) => Ok(entries),
        _ => Err(damaged("it is not a list".into())),
    }
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// [`super::activate`] where the warning doesn't matter.
    fn activate(instance: &Instance, world: &Path, authored: &BTreeSet<String>) -> Result<bool> {
        super::activate(instance, world, authored, |_| ())
    }

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    const BP: &str = r#"{"format_version":2,"header":{"uuid":"AAAAAAAA-0000-0000-0000-000000000001","version":[1,0,0]},"modules":[{"type":"data","uuid":"bbbbbbbb-0000-0000-0000-000000000001","version":[1,0,0]}]}"#;
    const RP: &str = r#"{"format_version":2,"header":{"uuid":"aaaaaaaa-0000-0000-0000-000000000002","version":[1,0,0]},"modules":[{"type":"resources","uuid":"bbbbbbbb-0000-0000-0000-000000000003","version":[1,0,0]}]}"#;

    fn project(dir: &Path) {
        write(
            &dir.join("config.json"),
            r#"{"name":"t","packs":{"behaviorPack":"BP","resourcePack":"RP"},"experimentalGameplay":{"upcomingCreatorFeatures":true,"betaApis":false},"salp":{}}"#,
        );
        write(&dir.join("BP/manifest.json"), BP);
        write(&dir.join("RP/manifest.json"), RP);
    }

    /// The `bds` channel UUID of the project's pack `n`.
    fn bds(n: u8) -> String {
        salp_export::export_identity::channel_uuid(
            &format!("aaaaaaaa-0000-0000-0000-00000000000{n}"),
            CHANNEL,
        )
        .unwrap()
    }

    /// The channel builds allocate on: the `bds` label and the ledger's authority.
    const CHANNEL: &str = "bds-0123456789abcdef0123456789abcdef";

    /// Packs as a build publishes them, with the server's channel identity
    /// and the receipt that names its channel.
    fn publish(instance: &Instance, version: u32) {
        write(
            &instance.state_dir().join(crate::targets::RECEIPT),
            &serde_json::json!({"allocation": {
                "identity": {"channel": CHANNEL, "version": [1,0,version]},
                "authority": CHANNEL.strip_prefix("bds-").unwrap(),
                "label": "bds",
                "project": "test",
                "authoredVersion": [1,0,0],
                "sequence": version,
                "sourceDigest": "fixture",
            }, "manifests": {}})
            .to_string(),
        );
        let channel = |text: &str| {
            text.replace("AAAAAAAA-0000-0000-0000-000000000001", &bds(1))
                .replace("aaaaaaaa-0000-0000-0000-000000000002", &bds(2))
                .replace("[1,0,0]", &format!("[1,0,{version}]"))
        };
        write(
            &instance.behavior_packs_dir().join("t_BP/manifest.json"),
            &channel(BP),
        );
        write(
            &instance.behavior_packs_dir().join("t_BP/scripts/main.js"),
            "a",
        );
        write(
            &instance.resource_packs_dir().join("t_RP/manifest.json"),
            &channel(RP),
        );
    }

    #[test]
    fn a_config_created_or_removed_later_is_noticed() {
        let parent = tempfile::tempdir().unwrap();
        let dir = parent.path().join("project");
        std::fs::create_dir(&dir).unwrap();
        let missing = project_settings(&dir).unwrap_err().to_string();
        assert!(missing.contains("no config.json"), "{missing}");
        // One in a parent folder counts until the project has its own.
        std::fs::write(
            parent.path().join("config.json"),
            r#"{"name":"parent","packs":{}}"#,
        )
        .unwrap();
        assert_eq!(project_settings(&dir).unwrap().1.len(), 0);
        project(&dir);
        let (experiments, authored) = project_settings(&dir).unwrap();
        assert_eq!(experiments, ["upcomingCreatorFeatures"]);
        assert_eq!(authored.len(), 2);
        std::fs::remove_file(dir.join("config.json")).unwrap();
        assert_eq!(project_settings(&dir).unwrap().1.len(), 0);
    }

    #[test]
    fn reads_experiments_and_authored_pack_identities() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let (experiments, authored) = project_settings(dir.path()).unwrap();
        assert_eq!(experiments, ["upcomingCreatorFeatures"]);
        assert!(authored.contains("aaaaaaaa-0000-0000-0000-000000000001"));
        assert!(authored.contains("aaaaaaaa-0000-0000-0000-000000000002"));
    }

    fn check_pack_ids_preserved(damage: impl FnOnce(&Path, &Instance)) {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        std::fs::create_dir_all(&world).unwrap();
        publish(&instance, 1);
        let apply = || {
            let (_, authored) = project_settings(dir.path())?;
            activate(&instance, &world, &authored)
        };
        assert!(apply().unwrap());
        let references = || {
            [
                "world_behavior_packs.json",
                "world_resource_packs.json",
                MANAGED_PACKS_FILE,
            ]
            .map(|name| read_json::<Value>(&world.join(name)).unwrap())
        };
        let before = references();
        damage(dir.path(), &instance);
        let result = apply();
        assert_eq!(references(), before, "{result:?}");
    }

    #[test]
    fn removing_a_pack_from_the_project_can_leave_its_installed_folder() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        std::fs::create_dir_all(&world).unwrap();
        publish(&instance, 1);
        let (_, authored) = project_settings(dir.path()).unwrap();
        assert!(activate(&instance, &world, &authored).unwrap());

        // An unrelated bad file does not obscure the readable retired RP.
        write(
            &instance.behavior_packs_dir().join("broken/manifest.json"),
            "{",
        );
        // Skin packs are configured but never activated as world packs.
        write(
            &dir.path().join("skins/manifest.json"),
            &RP.replace("000000000002", "000000000004")
                .replace("resources", "skin_pack"),
        );
        write(
            &dir.path().join("config.json"),
            r#"{"name":"t","packs":{"behaviorPack":"BP","skinPack":"skins"}}"#,
        );
        let (_, remaining) = project_settings(dir.path()).unwrap();
        assert!(activate(&instance, &world, &remaining).unwrap());
        assert_eq!(
            read_json::<Value>(&world.join(MANAGED_PACKS_FILE)).unwrap(),
            serde_json::json!([bds(1)])
        );
        assert_eq!(
            read_json::<Value>(&world.join("world_resource_packs.json")).unwrap(),
            serde_json::json!([])
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_pack_with_an_unreadable_manifest_stays_active() {
        check_pack_ids_preserved(|project, instance| {
            let folder = instance.behavior_packs_dir().join("t_BP");
            let linked = project.join("linked");
            std::fs::rename(&folder, &linked).unwrap();
            std::os::unix::fs::symlink(&linked, &folder).unwrap();
            write(&linked.join("manifest.json"), "{");
        });
    }

    #[test]
    fn invalid_installed_headers_preserve_active_references() {
        for (field, invalid) in [
            ("uuid", Value::from("")),
            ("uuid", Value::from("invalid")),
            ("version", Value::Null),
        ] {
            check_pack_ids_preserved(|_, instance| {
                let path = instance.behavior_packs_dir().join("t_BP/manifest.json");
                let mut manifest = read_json::<Value>(&path).unwrap();
                manifest["header"][field] = invalid;
                write(&path, &manifest.to_string());
            });
        }
    }

    #[test]
    fn first_activation_keeps_pushed_references_when_the_receipt_is_damaged() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        let path = world.join("world_behavior_packs.json");
        let original = r#"[{"pack_id":"aaaaaaaa-0000-0000-0000-000000000001","version":[1,0,0]}]"#;
        write(&path, original);
        let (_, authored) = project_settings(dir.path()).unwrap();
        publish(&instance, 1);
        write(&instance.state_dir().join(crate::targets::RECEIPT), "{");
        assert!(activate(&instance, &world, &authored).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        assert!(!world.join(MANAGED_PACKS_FILE).exists());

        write(&instance.behavior_packs_dir().join("old/manifest.json"), BP);
        let newer = original.replace("[1,0,0]", "[2,0,0]");
        write(&path, &newer);
        assert!(activate(&instance, &world, &authored).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), newer);
        assert!(!world.join(MANAGED_PACKS_FILE).exists());

        publish(&instance, 1);
        let receipt = instance.state_dir().join(crate::targets::RECEIPT);
        let text = std::fs::read_to_string(&receipt).unwrap();
        write(&receipt, &text.replace(&CHANNEL[4..], &"f".repeat(32)));
        assert!(activate(&instance, &world, &authored).is_err());
        std::fs::remove_file(receipt).unwrap();
        assert!(activate(&instance, &world, &authored).is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), newer);
        assert!(!world.join(MANAGED_PACKS_FILE).exists());
    }

    #[test]
    fn a_pushed_channel_reference_does_not_gain_a_second_authored_copy() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        publish(&instance, 1);
        let world = instance.worlds_dir().join("World");
        let path = world.join("world_behavior_packs.json");
        let reference = serde_json::json!([{"pack_id":bds(1), "version":[1,0,1]}]).to_string();
        write(&path, &reference);
        write(&instance.behavior_packs_dir().join("old/manifest.json"), BP);
        write(
            &instance.behavior_packs_dir().join("t_BP/manifest.json"),
            "{",
        );
        let (_, authored) = project_settings(dir.path()).unwrap();
        let result = activate(&instance, &world, &authored);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), reference);
        assert!(result.is_err());
        assert!(!world.join(MANAGED_PACKS_FILE).exists());
        publish(&instance, 1);
        activate(&instance, &world, &authored).unwrap();
        assert_eq!(read_references(&path).unwrap().len(), 1);
    }

    #[test]
    fn a_pushed_pack_from_an_older_channel_cannot_gain_an_authored_copy() {
        check_previous_channel(|instance, _| {
            write(
                &instance.behavior_packs_dir().join("t_BP/manifest.json"),
                "{",
            )
        });
    }

    #[test]
    fn a_missing_channel_folder_cannot_activate_a_second_copy() {
        check_previous_channel(|instance, _| {
            std::fs::remove_dir_all(instance.behavior_packs_dir().join("t_BP")).unwrap()
        });
    }

    #[test]
    fn a_readable_old_channel_manifest_cannot_activate_a_second_copy() {
        check_previous_channel(|instance, previous| {
            write(
                &instance.behavior_packs_dir().join("t_BP/manifest.json"),
                &BP.replace("AAAAAAAA-0000-0000-0000-000000000001", previous),
            )
        });
    }

    #[test]
    fn a_partial_publication_cannot_activate_a_second_copy_of_a_present_pack() {
        check_previous_channel(|instance, previous| {
            std::fs::remove_dir_all(instance.resource_packs_dir().join("t_RP")).unwrap();
            write(
                &instance.behavior_packs_dir().join("prior/manifest.json"),
                &BP.replace("AAAAAAAA-0000-0000-0000-000000000001", previous),
            );
        });
    }

    #[test]
    fn a_single_pack_publication_can_be_complete() {
        for (index, file) in [
            (1, "world_behavior_packs.json"),
            (2, "world_resource_packs.json"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let instance = Instance::new(dir.path().join("instance"));
            publish(&instance, 2);
            let other = if index == 1 {
                instance.resource_packs_dir()
            } else {
                instance.behavior_packs_dir()
            };
            std::fs::remove_dir_all(other).unwrap();
            let world = instance.worlds_dir().join("World");
            let path = world.join(file);
            let id = format!("aaaaaaaa-0000-0000-0000-00000000000{index}");
            let previous =
                salp_export::export_identity::channel_uuid(&id, &format!("bds-{}", "f".repeat(32)))
                    .unwrap();
            write(
                &path,
                &serde_json::json!([{"pack_id":previous, "version":[1,0,1]}]).to_string(),
            );
            assert!(activate(&instance, &world, &BTreeSet::from([id])).unwrap());
            let refs = read_references(&path).unwrap();
            assert_eq!(refs.len(), 2);
            assert_eq!(refs[0]["pack_id"], previous);
            assert_eq!(refs[1]["pack_id"], bds(index));
        }
    }

    fn check_previous_channel(incomplete: impl FnOnce(&Instance, &str)) {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        publish(&instance, 2);
        let world = instance.worlds_dir().join("World");
        let path = world.join("world_behavior_packs.json");
        let previous = salp_export::export_identity::channel_uuid(
            "aaaaaaaa-0000-0000-0000-000000000001",
            &format!("bds-{}", "f".repeat(32)),
        )
        .unwrap();
        let reference = serde_json::json!([{"pack_id":previous, "version":[1,0,1]}]).to_string();
        write(&path, &reference);
        write(&instance.behavior_packs_dir().join("old/manifest.json"), BP);
        incomplete(&instance, &previous);
        let (_, authored) = project_settings(dir.path()).unwrap();
        let result = activate(&instance, &world, &authored);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), reference);
        let error = result.unwrap_err().to_string();
        assert!(
            error.contains("World") && error.contains(&previous) && error.contains("build again"),
            "{error}"
        );
        assert!(!world.join(MANAGED_PACKS_FILE).exists());
        assert!(!world.join("world_resource_packs.json").exists());

        // The unknown pack may be a third party's. A complete publication
        // is safe to activate, but cannot prove that the old ID is ours.
        publish(&instance, 2);
        let mut warnings = Vec::new();
        let mut activate =
            || super::activate(&instance, &world, &authored, |text| warnings.push(text));
        assert!(activate().unwrap());
        // Said once, not after every build.
        assert!(!activate().unwrap());
        let refs = read_references(&path).unwrap();
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0]["pack_id"], previous);
        assert_eq!(refs[1]["pack_id"], bds(1));
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        let named = format!("{previous} in world_behavior_packs.json");
        assert!(warnings[0].contains(&named), "{warnings:?}");
    }

    #[test]
    fn pushed_references_distinguish_active_packs_from_unrelated_installs() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        let path = world.join("world_behavior_packs.json");
        let bp = "aaaaaaaa-0000-0000-0000-000000000001";
        let authored = BTreeSet::from([bp.to_owned()]);
        publish(&instance, 1);
        std::fs::remove_file(instance.state_dir().join(crate::targets::RECEIPT)).unwrap();
        write(&instance.behavior_packs_dir().join("old/manifest.json"), BP);
        let reference = |id: &str, version: u8| {
            serde_json::json!([{"pack_id":id,"version":[version,0,0]}]).to_string()
        };
        write(&path, &reference(&bds(1), 2));
        let warning = activate(&instance, &world, &authored)
            .unwrap_err()
            .to_string();
        assert!(warning.contains(&bds(1)) && warning.contains("records are missing"));
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            reference(&bds(1), 2)
        );

        let channel = instance.behavior_packs_dir().join("t_BP");
        write(&channel.join("manifest.json"), "{");
        std::fs::remove_dir_all(instance.resource_packs_dir()).unwrap();
        let warning = activate(&instance, &world, &authored)
            .unwrap_err()
            .to_string();
        assert!(warning.contains(&bds(1)) && warning.contains("records are missing"));
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            reference(&bds(1), 2)
        );
        write(&path, &reference(bp, 2));
        assert!(activate(&instance, &world, &authored).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), reference(bp, 2));
        assert!(!world.join(MANAGED_PACKS_FILE).exists());

        std::fs::remove_dir_all(channel).unwrap();
        write(
            &instance.resource_packs_dir().join("foreign/manifest.json"),
            &RP.replace("aaaaaaaa-0000-0000-0000", "aaaaaaaa-0000-5000-8000"),
        );
        write(&path, &reference(bp, 1));
        activate(&instance, &world, &authored).unwrap();
        assert_eq!(
            read_json::<BTreeSet<String>>(&world.join(MANAGED_PACKS_FILE)).unwrap(),
            authored
        );
    }

    #[test]
    fn missing_server_records_name_the_unreadable_managed_pack() {
        check_pack_ids_preserved(|project, instance| {
            std::fs::remove_file(instance.state_dir().join(crate::targets::RECEIPT)).unwrap();
            write(
                &instance.behavior_packs_dir().join("t_BP/manifest.json"),
                "{",
            );
            write(
                &instance.resource_packs_dir().join("t_RP/manifest.json"),
                RP,
            );
            let (_, authored) = project_settings(project).unwrap();
            let world = instance.worlds_dir().join("World");
            let warning = activate(instance, &world, &authored)
                .unwrap_err()
                .to_string();
            assert!(
                warning.contains(&bds(1)) && warning.contains("records are missing"),
                "{warning}"
            );
        });
    }

    #[test]
    fn an_unreadable_active_manifest_cannot_fall_back_to_an_older_channel_copy() {
        check_pack_ids_preserved(|_, instance| {
            write(
                &instance.behavior_packs_dir().join("old/manifest.json"),
                &BP.replace("AAAAAAAA-0000-0000-0000-000000000001", &bds(1)),
            );
            write(
                &instance.behavior_packs_dir().join("t_BP/manifest.json"),
                "{",
            );
        });
    }

    #[test]
    fn invalid_installed_modules_do_not_remove_a_managed_pack() {
        check_pack_ids_preserved(|_, instance| {
            let path = instance.behavior_packs_dir().join("t_BP/manifest.json");
            let mut manifest = read_json::<Value>(&path).unwrap();
            manifest["modules"] = Value::Null;
            write(&path, &manifest.to_string());
        });
    }

    #[test]
    fn unreadable_source_manifest_keeps_the_installed_pack_active() {
        check_pack_ids_preserved(|project, _| {
            let path = project.join("BP/manifest.json");
            std::fs::remove_file(&path).unwrap();
            std::fs::create_dir(path).unwrap();
        });
    }

    #[test]
    fn damaged_build_receipt_keeps_channel_packs_active() {
        for damaged in [
            "{",
            "{}",
            r#"{"allocation":{"identity":{"channel":"bds-abc"}}}"#,
            r#"{"allocation":{"identity":{"channel":"bds-ffffffffffffffffffffffffffffffff"}}}"#,
            r#"{"allocation":{"identity":{"channel":"bds-0123456789abcdef0123456789abcdef"},"authority":"def"}}"#,
        ] {
            check_pack_ids_preserved(|_, instance| {
                write(&instance.state_dir().join(crate::targets::RECEIPT), damaged);
            });
        }
    }

    #[test]
    fn a_new_receipt_before_publication_does_not_remove_installed_channel_packs() {
        check_pack_ids_preserved(|_, instance| {
            let path = instance.state_dir().join(crate::targets::RECEIPT);
            let mut receipt = read_json::<Value>(&path).unwrap();
            let authority = "f".repeat(32);
            receipt["allocation"]["identity"]["channel"] = Value::from(format!("bds-{authority}"));
            receipt["allocation"]["authority"] = Value::from(authority);
            write(&path, &receipt.to_string());
        });
    }

    #[test]
    fn a_pushed_world_keeps_one_reference_for_a_compact_authored_uuid() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        let path = world.join("world_behavior_packs.json");
        let compact = "aaaaaaaa000000000000000000000001";
        let source = BP.replace("AAAAAAAA-0000-0000-0000-000000000001", compact);
        write(&dir.path().join("BP/manifest.json"), &source);
        write(
            &path,
            &serde_json::json!([{"pack_id":compact,"version":[1,0,0]}]).to_string(),
        );
        let (_, authored) = project_settings(dir.path()).unwrap();
        publish(&instance, 1);
        assert!(activate(&instance, &world, &authored).unwrap());
        assert_eq!(
            read_json::<Value>(&path).unwrap(),
            serde_json::json!([{"pack_id":bds(1),"version":[1,0,1]}])
        );
    }

    #[test]
    fn project_settings_accepts_trailing_commas_in_source_manifests() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let (_, expected) = project_settings(dir.path()).unwrap();
        write(
            &dir.path().join("BP/manifest.json"),
            &format!("{},}}", BP.strip_suffix('}').unwrap()),
        );
        assert_eq!(project_settings(dir.path()).unwrap().1, expected);
    }

    #[test]
    fn partial_publication_cannot_replace_a_channel_pack_with_an_authored_copy() {
        check_pack_ids_preserved(|_, instance| {
            let path = instance.state_dir().join(crate::targets::RECEIPT);
            let mut receipt = read_json::<Value>(&path).unwrap();
            let authority = "f".repeat(32);
            let channel = format!("bds-{authority}");
            receipt["allocation"]["identity"]["channel"] = Value::from(channel.as_str());
            receipt["allocation"]["authority"] = Value::from(authority);
            write(&path, &receipt.to_string());
            let id = "AAAAAAAA-0000-0000-0000-000000000001";
            let published = salp_export::export_identity::channel_uuid(id, &channel).unwrap();
            write(
                &instance.behavior_packs_dir().join("t_BP/manifest.json"),
                &BP.replace(id, &published),
            );
            write(&instance.resource_packs_dir().join("old/manifest.json"), RP);
        });
    }

    #[test]
    fn an_authored_installation_can_retire_a_pack_without_a_receipt() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        std::fs::create_dir_all(&world).unwrap();
        write(
            &instance.behavior_packs_dir().join("t_BP/manifest.json"),
            BP,
        );
        write(
            &instance.resource_packs_dir().join("t_RP/manifest.json"),
            RP,
        );
        let (_, authored) = project_settings(dir.path()).unwrap();
        assert!(activate(&instance, &world, &authored).unwrap());
        let remaining = BTreeSet::from(["aaaaaaaa-0000-0000-0000-000000000001".to_owned()]);
        assert!(activate(&instance, &world, &remaining).unwrap());
        assert_eq!(
            read_json::<BTreeSet<String>>(&world.join(MANAGED_PACKS_FILE)).unwrap(),
            remaining
        );
    }

    #[test]
    fn an_authored_version_five_uuid_can_be_retired_without_a_channel() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        std::fs::create_dir_all(&world).unwrap();
        let rp = RP.replace("aaaaaaaa-0000-0000-0000", "aaaaaaaa-0000-5000-8000");
        write(&dir.path().join("RP/manifest.json"), &rp);
        write(
            &instance.behavior_packs_dir().join("t_BP/manifest.json"),
            BP,
        );
        write(
            &instance.resource_packs_dir().join("t_RP/manifest.json"),
            &rp,
        );
        let (_, authored) = project_settings(dir.path()).unwrap();
        assert!(activate(&instance, &world, &authored).unwrap());
        let remaining = BTreeSet::from(["aaaaaaaa-0000-0000-0000-000000000001".to_owned()]);
        assert!(activate(&instance, &world, &remaining).unwrap());
        assert_eq!(
            read_json::<BTreeSet<String>>(&world.join(MANAGED_PACKS_FILE)).unwrap(),
            remaining
        );
    }

    #[test]
    fn an_upgrade_with_both_identities_keeps_channel_references_without_a_receipt() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        publish(&instance, 1);
        write(&instance.behavior_packs_dir().join("old/manifest.json"), BP);
        write(&instance.resource_packs_dir().join("old/manifest.json"), RP);
        let (_, authored) = project_settings(dir.path()).unwrap();
        // The build durably reserves the channel before writing the receipt.
        write(
            &instance.state_dir().join(crate::targets::AUTHORITY),
            &serde_json::json!({"version":1,"authority":&CHANNEL[4..],"records":{}}).to_string(),
        );
        // Earlier releases recorded both identities in the same world.
        let mut previous = authored.clone();
        for (index, kind) in [(1, "behavior"), (2, "resource")] {
            let channel_id = bds(index);
            previous.insert(channel_id.clone());
            let original = format!("aaaaaaaa-0000-0000-0000-00000000000{index}");
            write(
                &world.join(format!("world_{kind}_packs.json")),
                &serde_json::json!([{"pack_id": original}, {"pack_id": channel_id}]).to_string(),
            );
        }
        let managed = world.join(MANAGED_PACKS_FILE);
        write(&managed, &serde_json::to_string(&previous).unwrap());
        let receipt = instance.state_dir().join(crate::targets::RECEIPT);
        write(&receipt, "{");
        assert!(activate(&instance, &world, &authored).is_err());
        std::fs::remove_file(receipt).unwrap();
        assert!(activate(&instance, &world, &authored).is_err());
        assert_eq!(read_json::<BTreeSet<String>>(&managed).unwrap(), previous);

        std::fs::remove_file(instance.state_dir().join(crate::targets::AUTHORITY)).unwrap();
        let warning = activate(&instance, &world, &authored)
            .unwrap_err()
            .to_string();
        assert!(
            warning.contains(&bds(1)) && warning.contains("records are missing"),
            "{warning}"
        );
        assert_eq!(read_json::<BTreeSet<String>>(&managed).unwrap(), previous);
    }

    #[test]
    fn a_broken_foreign_manifest_does_not_block_a_complete_channel_rotation() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        std::fs::create_dir_all(&world).unwrap();
        publish(&instance, 1);
        let (_, authored) = project_settings(dir.path()).unwrap();
        assert!(activate(&instance, &world, &authored).unwrap());
        write(
            &instance.behavior_packs_dir().join("broken/manifest.json"),
            "{",
        );
        let authority = "f".repeat(32);
        let channel = format!("bds-{authority}");
        let receipt = instance.state_dir().join(crate::targets::RECEIPT);
        let text = std::fs::read_to_string(&receipt).unwrap();
        write(&receipt, &text.replace(&CHANNEL[4..], &authority));
        for (index, path) in [
            (1, instance.behavior_packs_dir().join("t_BP/manifest.json")),
            (2, instance.resource_packs_dir().join("t_RP/manifest.json")),
        ] {
            let original = format!("aaaaaaaa-0000-0000-0000-00000000000{index}");
            let id = salp_export::export_identity::channel_uuid(&original, &channel).unwrap();
            let text = std::fs::read_to_string(&path).unwrap();
            write(&path, &text.replace(&bds(index), &id));
        }
        assert!(activate(&instance, &world, &authored).unwrap());
    }

    #[test]
    fn old_authored_copies_present_before_activation_cannot_displace_channel_packs() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        std::fs::create_dir_all(&world).unwrap();
        publish(&instance, 1);
        write(&instance.behavior_packs_dir().join("old/manifest.json"), BP);
        write(&instance.resource_packs_dir().join("old/manifest.json"), RP);
        let (_, authored) = project_settings(dir.path()).unwrap();
        assert!(activate(&instance, &world, &authored).unwrap());
        std::fs::remove_file(instance.state_dir().join(crate::targets::RECEIPT)).unwrap();
        let result = activate(&instance, &world, &authored);
        assert_eq!(
            read_json::<BTreeSet<String>>(&world.join(MANAGED_PACKS_FILE)).unwrap(),
            BTreeSet::from([bds(1), bds(2)]),
            "{result:?}"
        );
    }

    #[test]
    fn legacy_copies_cannot_replace_channel_packs_when_the_receipt_is_lost() {
        check_pack_ids_preserved(|_, instance| {
            write(&instance.behavior_packs_dir().join("old/manifest.json"), BP);
            write(&instance.resource_packs_dir().join("old/manifest.json"), RP);
            std::fs::remove_file(instance.state_dir().join(crate::targets::RECEIPT)).unwrap();
        });
    }

    #[test]
    fn a_recovered_uuid_from_a_truncated_source_is_not_an_identity() {
        check_pack_ids_preserved(|project, _| {
            write(
                &project.join("BP/manifest.json"),
                r#"{"header":{"uuid":"aaaaaaaa-0000-0000-0000-000000000002"},"modules":["#,
            );
        });
    }

    #[test]
    fn missing_receipt_does_not_make_installed_channel_packs_foreign() {
        check_pack_ids_preserved(|_, instance| {
            std::fs::remove_file(instance.state_dir().join(crate::targets::RECEIPT)).unwrap();
        });
    }

    #[test]
    fn scripts_reload_and_manifests_or_removed_packs_restart() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path().join("instance"));
        let bp = instance.behavior_packs_dir().join("t_BP");
        let scripts = outcome(&instance, &[bp.join("scripts/main.js")], &[]);
        assert_eq!(scripts.packs, ["t_BP"]);
        assert!(!scripts.needs_restart);
        assert!(outcome(&instance, &[bp.join("manifest.json")], &[]).needs_restart);
        assert!(outcome(&instance, &[bp.join("entities/pig.json")], &[]).needs_restart);
        assert!(outcome(&instance, &[], &[bp.join("manifest.json")]).needs_restart);
        assert!(!outcome(&instance, &[], &[bp.join("functions/a.mcfunction")]).needs_restart);
    }

    #[test]
    fn activation_replaces_project_references_and_keeps_foreign_packs() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        std::fs::create_dir_all(&world).unwrap();
        // An unrelated broken manifest cannot block a verified replacement.
        write(
            &instance.behavior_packs_dir().join("broken/manifest.json"),
            "{",
        );
        // A pushed project world still names the authored pack, beside a foreign one.
        write(
            &world.join("world_behavior_packs.json"),
            r#"[{"pack_id":"ffffffff-0000-0000-0000-000000000000","version":[2,0,0]},{"pack_id":"AAAAAAAA-0000-0000-0000-000000000001","version":[1,0,0]}]"#,
        );
        let (_, authored) = project_settings(dir.path()).unwrap();
        publish(&instance, 1);
        assert!(activate(&instance, &world, &authored).unwrap());
        let refs: Vec<Value> = read_json(&world.join("world_behavior_packs.json")).unwrap();
        assert_eq!(
            refs,
            [
                serde_json::json!({"pack_id":"ffffffff-0000-0000-0000-000000000000","version":[2,0,0]}),
                serde_json::json!({"pack_id":bds(1),"version":[1,0,1]}),
            ]
        );
        assert!(!activate(&instance, &world, &authored).unwrap());

        // A newer server version replaces the previous managed reference.
        publish(&instance, 2);
        assert!(activate(&instance, &world, &authored).unwrap());
        let refs: Vec<Value> = read_json(&world.join("world_resource_packs.json")).unwrap();
        assert_eq!(
            refs,
            [serde_json::json!({"pack_id":bds(2),"version":[1,0,2]})]
        );
    }

    #[test]
    fn an_unreadable_manifest_cannot_deactivate_a_managed_pack() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        std::fs::create_dir_all(&world).unwrap();
        let (_, authored) = project_settings(dir.path()).unwrap();
        publish(&instance, 1);
        assert!(activate(&instance, &world, &authored).unwrap());

        // A directory gives a read error even when the tests run as root.
        let manifest = instance.behavior_packs_dir().join("t_BP/manifest.json");
        std::fs::remove_file(&manifest).unwrap();
        assert!(activate(&instance, &world, &authored).is_err());
        std::fs::create_dir(&manifest).unwrap();
        let result = activate(&instance, &world, &authored);
        assert!(result.is_err());
        let refs: Vec<Value> = read_json(&world.join("world_behavior_packs.json")).unwrap();
        assert_eq!(
            refs,
            [serde_json::json!({"pack_id":bds(1),"version":[1,0,1]})],
            "{result:?}"
        );
        let managed: BTreeSet<String> = read_json(&world.join(MANAGED_PACKS_FILE)).unwrap();
        assert_eq!(managed, BTreeSet::from([bds(1), bds(2)]));

        // A confirmed removal on a complete scan still deactivates the pack.
        std::fs::remove_dir_all(manifest.parent().unwrap()).unwrap();
        assert!(activate(&instance, &world, &authored).unwrap());
        let refs: Vec<Value> = read_json(&world.join("world_behavior_packs.json")).unwrap();
        assert!(refs.is_empty());
    }

    #[test]
    fn damaged_references_are_refused_before_anything_is_written() {
        for damaged in [&b"[{]"[..], b"{}", b"\"text\"", b"[1,]", b"\xff"] {
            let dir = tempfile::tempdir().unwrap();
            project(dir.path());
            let instance = Instance::new(dir.path().join("instance"));
            let world = instance.worlds_dir().join("World");
            std::fs::create_dir_all(&world).unwrap();
            let path = world.join("world_resource_packs.json");
            std::fs::write(&path, damaged).unwrap();
            let (_, authored) = project_settings(dir.path()).unwrap();
            publish(&instance, 1);
            let error = activate(&instance, &world, &authored).unwrap_err();
            assert!(
                error.to_string().contains("world_resource_packs.json"),
                "{error}"
            );
            assert_eq!(std::fs::read(&path).unwrap(), damaged);
            assert_eq!(std::fs::read_dir(&world).unwrap().count(), 1);
        }
    }

    #[test]
    fn references_with_comments_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let world = instance.worlds_dir().join("World");
        let foreign = r#"{"pack_id":"ffffffff-0000-0000-0000-000000000000","version":[2,0,0]}"#;
        let path = world.join("world_behavior_packs.json");
        write(&path, &format!("[{foreign}] // mine"));
        // Nothing changes, so the comment stays.
        assert!(!activate(&instance, &world, &BTreeSet::new()).unwrap());
        assert!(std::fs::read_to_string(&path).unwrap().contains("// mine"));
        let (_, authored) = project_settings(dir.path()).unwrap();
        publish(&instance, 1);
        assert!(activate(&instance, &world, &authored).unwrap());
        let refs: Vec<Value> = read_json(&path).unwrap();
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0], serde_json::from_str::<Value>(foreign).unwrap());
    }

    #[test]
    fn only_the_projects_newest_packs_are_activated() {
        let dir = tempfile::tempdir().unwrap();
        project(dir.path());
        let instance = Instance::new(dir.path().join("instance"));
        let (_, authored) = project_settings(dir.path()).unwrap();
        publish(&instance, 1);
        // A foreign pack, one with a broken manifest, and an older copy.
        write(
            &instance.behavior_packs_dir().join("other/manifest.json"),
            &BP.replace("AAAAAAAA", "ffffffff"),
        );
        write(
            &instance.behavior_packs_dir().join("broken/manifest.json"),
            "{ // comments",
        );
        let old = instance.behavior_packs_dir().join("BP/manifest.json");
        write(
            &old,
            &BP.replace("AAAAAAAA-0000-0000-0000-000000000001", &bds(1)),
        );
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        std::fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(past)
            .unwrap();
        let installed = installed_packs(&instance, &authored);
        assert_eq!(
            installed.unreadable.len(),
            1,
            "the broken manifest is reported"
        );
        assert_eq!(
            installed
                .packs
                .iter()
                .map(|pack| pack.folder.as_str())
                .collect::<Vec<_>>(),
            ["t_BP", "t_RP"]
        );
    }
}

//! One allocator for native and browser exports. The entire authority and its
//! high-water marks form one durable record; losing it creates a visibly new
//! channel, never a reset counter under the previous channel's UUIDs.
use miette::{miette, IntoDiagnostic, Result};
use salp_protocol::{ExportAllocation, ExportIdentity};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;
use xxhash_rust::xxh3::xxh3_128;

const LIMIT: usize = 1024 * 1024;
/// Maximum supported size of artifact receipts in bytes.
pub const MAX_EXPORT_RECEIPT_BYTES: usize = 4 * LIMIT;
const MAX_VERSION: u64 = (1 << 48) - 1;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Ledger {
    version: u8,
    authority: String,
    records: BTreeMap<String, Record>,
    /// What packs that keep their manifests' versions were last exported as.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    releases: BTreeMap<String, Release>,
}
/// Releases only feed a hint, so they start over rather than fill the ledger.
const MAX_RELEASES: usize = 1024;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Release {
    version: u64,
    digest: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    label: String,
    last: u64,
    sequence: u64,
    /// What the pack held when it got version `last`, as in [`Group::contents`].
    #[serde(default)]
    contents: String,
}
/// The channels `ledger` has allocated versions on.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn channels(ledger: &str) -> Option<Vec<String>> {
    let ledger: Ledger = serde_json::from_str(ledger).ok()?;
    let labels: BTreeSet<_> = ledger
        .records
        .values()
        .map(|record| &record.label)
        .collect();
    Some(
        labels
            .into_iter()
            .map(|label| channel(label, &ledger.authority))
            .collect(),
    )
}
/// The channel a `label` has under one history, or one CI scope.
fn channel(label: &str, authority: &str) -> String {
    format!("{label}-{authority}")
}

pub fn validate_label(label: &str) -> Result<()> {
    if label.is_empty()
        || label.len() > 31
        || !label
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(&c))
    {
        return Err(miette!("export channel label must contain 1–31 lowercase ASCII letters, digits, dots, underscores or hyphens"));
    }
    Ok(())
}
fn encode(version: [u32; 3]) -> Result<u64> {
    if version.iter().any(|v| *v > 65535) {
        return Err(miette!("Minecraft version components must be in 0..65535"));
    }
    Ok((u64::from(version[0]) << 32) | (u64::from(version[1]) << 16) | u64::from(version[2]))
}
fn decode(value: u64) -> [u32; 3] {
    [
        (value >> 32) as u32,
        ((value >> 16) & 65535) as u32,
        (value & 65535) as u32,
    ]
}
pub(crate) fn digest(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Archive entries by path, the form exports are built and published in.
pub type ArchiveFiles = BTreeMap<String, Vec<u8>>;

/// Digest of archive contents: every path with its content hash, so it doesn't
/// depend on how a zip lays them out. File contents use XXH3-128, which
/// detects changed exports about ten times faster than SHA-256 over assets.
pub(crate) fn files_digest(files: &ArchiveFiles) -> String {
    entries_digest(hashed(files).into_iter())
}

/// The paths of `files`, sorted, each with the hash of its content.
fn hashed(files: &ArchiveFiles) -> Vec<(&str, u128)> {
    files
        .iter()
        .map(|(path, bytes)| (path.as_str(), xxh3_128(bytes)))
        .collect()
}

/// [`files_digest`] of [`hashed`] entries.
fn entries_digest<'a>(entries: impl Iterator<Item = (&'a str, u128)>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"salp-archive-files-v2");
    for (path, hash) in entries {
        hasher.update((path.len() as u64).to_le_bytes());
        hasher.update(path.as_bytes());
        hasher.update(hash.to_be_bytes());
    }
    hex(&hasher.finalize())
}

/// The packs of one archive, which holds each of them once.
struct Packs {
    /// Their header UUIDs, each with the digest of the files in its folder.
    contents: BTreeMap<String, String>,
    /// The highest version one was authored with.
    authored: u64,
    /// [`files_digest`] of the archive.
    source_digest: String,
}

impl Packs {
    fn scan(files: &ArchiveFiles) -> Result<Self> {
        if files.len() > 100_000 {
            return Err(miette!("export archive exceeds 100,000 entries"));
        }
        let entries = hashed(files);
        let mut contents = BTreeMap::new();
        let mut authored = 0;
        for (path, bytes) in files {
            let Some(folder) = path
                .strip_suffix("manifest.json")
                .filter(|folder| folder.is_empty() || folder.ends_with('/'))
            else {
                continue;
            };
            if bytes.len() > LIMIT {
                return Err(miette!("export manifest exceeds 1 MiB"));
            }
            let manifest = crate::parse_manifest(bytes).map_err(|error| miette!("{error}"))?;
            let header = manifest.root().and_then(|root| root.get("header"));
            let id = header
                .and_then(|header| header.get("uuid"))
                .and_then(salp_json::JsonNode::as_str)
                .ok_or_else(|| miette!("manifest {path} has no header UUID"))?;
            let id = Uuid::parse_str(id).into_diagnostic()?.to_string();
            let version = header
                .and_then(|header| header.get("version"))
                .and_then(crate::release_version::read_version)
                .ok_or_else(|| {
                    miette!("manifest {path} has no header version of three numbers up to 65535")
                })?;
            authored = authored.max(encode(version)?);
            if contents.contains_key(&id) {
                return Err(miette!("duplicate exported pack identity {id}"));
            }
            // Without the folder's name, which depends on the archive's format.
            let first = entries.partition_point(|(path, _)| *path < folder);
            let held = entries[first..]
                .iter()
                .map_while(|(path, hash)| Some((path.strip_prefix(folder)?, *hash)));
            contents.insert(id, entries_digest(held));
        }
        if contents.is_empty() {
            return Err(miette!(
                "no behavior/resource pack manifests available for version allocation"
            ));
        }
        Ok(Self {
            contents,
            authored,
            source_digest: entries_digest(entries.into_iter()),
        })
    }

    fn scan_all(archives: &[&ArchiveFiles]) -> Result<Vec<Self>> {
        archives.iter().map(|files| Self::scan(files)).collect()
    }

    /// Names this set of packs in an allocation.
    fn project(&self) -> String {
        let ids = self.contents.keys().map(String::as_str).collect::<Vec<_>>();
        digest(ids.join("\0").as_bytes())
    }
}

/// The highest version a pack of `archives` was authored with.
fn highest_authored(archives: &[Packs]) -> u64 {
    archives
        .iter()
        .map(|packs| packs.authored)
        .max()
        .unwrap_or(0)
}

/// The packs of archives that get one version on the channel `label`. A pack
/// that several of them hold counts once.
struct Group<'a> {
    label: &'a str,
    /// Their keys in the ledger, each with a digest of what the pack holds.
    contents: BTreeMap<String, String>,
    authored: u64,
}

impl<'a> Group<'a> {
    fn new(label: &'a str, archives: &[Packs]) -> Self {
        // A label can name a pack differently in each archive.
        let mut held = BTreeMap::<&str, BTreeSet<&str>>::new();
        for (id, contents) in archives.iter().flat_map(|packs| &packs.contents) {
            held.entry(id).or_default().insert(contents);
        }
        let contents = held
            .into_iter()
            .map(|(id, contents)| {
                let contents = contents.into_iter().collect::<String>();
                // Half a digest, so a full ledger stays below its size limit.
                let contents = digest(contents.as_bytes())[..32].to_owned();
                (digest(format!("{id}\0{label}").as_bytes()), contents)
            })
            .collect();
        Self {
            label,
            contents,
            authored: highest_authored(archives),
        }
    }
}

/// The highest version the pack manifests among `files` were authored with.
pub fn authored_version(files: &ArchiveFiles) -> Result<[u32; 3]> {
    Packs::scan(files).map(|packs| decode(packs.authored))
}

/// Allocation without a ledger, from a build number that grows with every
/// build of `scope`, such as a CI repository's run number. `scope` and `label`
/// name the channel the way a ledger's authority does, so its UUIDs are stable
/// and nothing has to be stored between builds. The number is added to the
/// authored version: later builds install over earlier ones, and rebuilding
/// one reproduces it.
pub(crate) fn build_allocations(
    archives: &[&ArchiveFiles],
    label: &str,
    scope: &str,
    number: u64,
    minimum: Option<[u32; 3]>,
) -> Result<Vec<ExportAllocation>> {
    validate_label(label)?;
    if scope.is_empty() || scope.len() > 512 {
        return Err(miette!("the build scope must contain 1–512 characters"));
    }
    if number == 0 {
        return Err(miette!("build numbers start at 1"));
    }
    let packs = Packs::scan_all(archives)?;
    let version = highest_authored(&packs)
        .max(minimum.map(encode).transpose()?.unwrap_or(0))
        .checked_add(number)
        .filter(|version| *version <= MAX_VERSION)
        .ok_or_else(|| {
            miette!("Minecraft version space exhausted for this build number; choose a new scope")
        })?;
    // The shape of a ledger authority, but derived.
    let authority = digest(format!("salp.export-scope.v1\0{scope}").as_bytes())[..32].to_owned();
    let version = Version {
        identity: ExportIdentity {
            channel: channel(label, &authority),
            version: decode(version),
        },
        authority,
        sequence: number,
    };
    Ok(version.allocate(label, &packs))
}

/// A channel's version, before it is given to archives.
struct Version {
    identity: ExportIdentity,
    authority: String,
    sequence: u64,
}

impl Version {
    /// This version for each of `archives`.
    fn allocate(&self, label: &str, archives: &[Packs]) -> Vec<ExportAllocation> {
        archives
            .iter()
            .map(|packs| ExportAllocation {
                identity: self.identity.clone(),
                authority: self.authority.clone(),
                label: label.to_owned(),
                project: packs.project(),
                authored_version: decode(packs.authored),
                sequence: self.sequence,
                source_digest: packs.source_digest.clone(),
            })
            .collect()
    }
}

/// When packs get a new version.
#[derive(Clone, Copy)]
pub(crate) enum Advance {
    /// Once one of them holds something else than at its last version.
    Changed,
    Always,
}

/// One version for `archives`, and the next ledger when it changed. Prefer
/// [`crate::Channel::assign`].
pub(crate) fn reserve(
    archives: &[&ArchiveFiles],
    label: &str,
    previous: Option<&str>,
    minimum: Option<[u32; 3]>,
    advance: Advance,
) -> Result<(Vec<ExportAllocation>, Option<String>)> {
    let packs = Packs::scan_all(archives)?;
    let group = Group::new(label, &packs);
    let minimum = minimum.map(encode).transpose()?.unwrap_or(0);
    let mut ledger = read_ledger(previous)?;
    let current = match advance {
        Advance::Changed => ledger.unchanged(&group, minimum),
        Advance::Always => None,
    };
    let (version, next) = match current {
        Some(version) => (version, None),
        None => {
            let version = ledger.advance(&group, minimum)?;
            (version, Some(write_ledger(&ledger)?))
        }
    };
    Ok((version.allocate(label, &packs), next))
}

fn write_ledger(ledger: &Ledger) -> Result<String> {
    let ledger = serde_json::to_string(ledger).into_diagnostic()?;
    if ledger.len() > LIMIT {
        return Err(miette!(
            "export ledger exceeds 1 MiB; no allocation was made"
        ));
    }
    Ok(ledger)
}

/// A pack exported with its manifest's identity: what it is and holds.
pub struct PackRelease {
    key: String,
    version: u64,
    digest: String,
}

impl PackRelease {
    /// The pack of `files`, by path in it, sorted. `variant` tells builds apart
    /// that differ by intent, such as debug and production ones. `None` when its
    /// manifest has no identity to read.
    pub fn new(variant: &str, files: &[(&str, &[u8])]) -> Option<Self> {
        let (_, manifest) = files.iter().find(|(path, _)| *path == "manifest.json")?;
        let manifest = crate::SourceManifest::parse(std::str::from_utf8(manifest).ok()?).ok()?;
        Some(Self {
            key: digest(format!("{}\0{variant}", manifest.id).as_bytes()),
            version: encode(manifest.version).ok()?,
            digest: entries_digest(files.iter().map(|(path, bytes)| (*path, xxh3_128(bytes)))),
        })
    }
}

/// Record `packs` over `previous`. Returns which of them differ from what was
/// last recorded at the same version, and the next ledger when it changed.
pub(crate) fn note_releases(
    previous: Option<&str>,
    packs: &[&PackRelease],
) -> Result<(Vec<bool>, Option<String>)> {
    let mut ledger = read_ledger(previous)?;
    let mut changed = false;
    let reused = packs
        .iter()
        .map(|pack| {
            let known = ledger.releases.get(&pack.key);
            let same_version = known.is_some_and(|known| known.version == pack.version);
            let same = same_version && known.is_some_and(|known| known.digest == pack.digest);
            if !same {
                changed = true;
                if known.is_none() && ledger.releases.len() >= MAX_RELEASES {
                    ledger.releases.clear();
                }
                ledger.releases.insert(
                    pack.key.clone(),
                    Release {
                        version: pack.version,
                        digest: pack.digest.clone(),
                    },
                );
            }
            same_version && !same
        })
        .collect();
    let next = changed.then(|| write_ledger(&ledger)).transpose()?;
    Ok((reused, next))
}

/// The ledger `previous` holds, or a new one.
fn read_ledger(previous: Option<&str>) -> Result<Ledger> {
    match previous {
        Some(raw) => {
            if raw.len() > LIMIT {
                return Err(miette!(
                    "export ledger exceeds 1 MiB; retain it and recover explicitly"
                ));
            }
            let value: Ledger = serde_json::from_str(raw).into_diagnostic()?;
            if value.version != 1
                || value.authority.len() != 32
                || !value
                    .authority
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
                || Uuid::parse_str(&value.authority).is_err()
                || value.records.len() > 4096
            {
                return Err(miette!(
                    "unsupported export ledger; retain it and recover explicitly"
                ));
            }
            for (key, record) in &value.records {
                if key.len() != 64
                    || !key.bytes().all(|c| c.is_ascii_hexdigit())
                    || record.last > MAX_VERSION
                    || record.sequence == 0
                    || record.sequence > MAX_VERSION
                {
                    return Err(miette!(
                        "invalid export high-water record; no allocation was made"
                    ));
                }
                validate_label(&record.label)?;
            }
            Ok(value)
        }
        None => Ok(Ledger {
            version: 1,
            authority: Uuid::new_v4().simple().to_string(),
            records: BTreeMap::new(),
            releases: BTreeMap::new(),
        }),
    }
}

impl Ledger {
    /// The version the packs of `group` have in common, unless one of them got
    /// a newer one without the others.
    fn latest(&self, group: &Group<'_>) -> Option<Version> {
        let mut records = group.contents.keys().map(|key| self.records.get(key));
        let first = records.next()??;
        records
            .all(|record| {
                record.is_some_and(|record| {
                    (record.last, record.sequence) == (first.last, first.sequence)
                })
            })
            .then(|| self.version(group.label, first.last, first.sequence))
    }

    /// [`Self::latest`], from `minimum` on, if the packs still hold the same.
    fn unchanged(&self, group: &Group<'_>, minimum: u64) -> Option<Version> {
        group
            .contents
            .iter()
            .all(|(key, contents)| {
                self.records
                    .get(key)
                    .is_some_and(|record| record.contents == *contents && record.last >= minimum)
            })
            .then(|| self.latest(group))?
    }

    /// Give the packs of `group` the next version, at least `minimum`.
    fn advance(&mut self, group: &Group<'_>, minimum: u64) -> Result<Version> {
        validate_label(group.label)?;
        // Track each authored header independently. Adding/removing a pack must not
        // reset an existing pack/template's counter by changing a pack-set hash.
        let records = || {
            group
                .contents
                .keys()
                .filter_map(|key| self.records.get(key))
        };
        let added = group.contents.len() - records().count();
        if self.records.len() + added > 4096 {
            return Err(miette!(
                "export authority has reached its 4096 pack/channel limit"
            ));
        }
        let last = records()
            .map(|record| record.last)
            .max()
            .unwrap_or(0)
            .max(group.authored)
            .checked_add(1)
            .filter(|version| *version <= MAX_VERSION)
            .ok_or_else(|| {
                miette!("Minecraft version space exhausted for this channel; choose a new channel")
            })?
            .max(minimum);
        let sequence = records()
            .map(|record| record.sequence)
            .max()
            .unwrap_or(0)
            .checked_add(1)
            .filter(|sequence| *sequence <= MAX_VERSION)
            .ok_or_else(|| miette!("export sequence exhausted"))?;
        for (key, contents) in &group.contents {
            self.records.insert(
                key.clone(),
                Record {
                    label: group.label.to_owned(),
                    last,
                    sequence,
                    contents: contents.clone(),
                },
            );
        }
        Ok(self.version(group.label, last, sequence))
    }

    fn version(&self, label: &str, version: u64, sequence: u64) -> Version {
        Version {
            identity: ExportIdentity {
                channel: channel(label, &self.authority),
                version: decode(version),
            },
            authority: self.authority.clone(),
            sequence,
        }
    }
}

/// Whether `allocations`, one per archive, are one version and still the newest
/// one of the packs whose `manifests` they were made for.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn still_latest(
    manifests: &[&ArchiveFiles],
    ledger: &str,
    allocations: &[&ExportAllocation],
) -> Result<bool> {
    let Some(first) = allocations.first() else {
        return Ok(true);
    };
    let packs = Packs::scan_all(manifests)?;
    let latest = read_ledger(Some(ledger))?.latest(&Group::new(&first.label, &packs));
    Ok(latest.is_some_and(|latest| {
        allocations.iter().all(|allocation| {
            allocation.identity == latest.identity && allocation.sequence == latest.sequence
        })
    }))
}

/// What a world's receipt records beside its packs' identities.
#[derive(Clone, Copy, Debug, Default)]
pub struct WorldReceipt<'a> {
    /// The label to put on the world's title. The receipt has it only when
    /// that changed the title, so an author's own words are never removed.
    pub label: Option<&'a str>,
    /// The label [`crate::brand_files`] put on the world template's name.
    pub template_label: Option<(&'a str, &'a crate::LabeledNames)>,
}

/// Rewrite the distributable copy's identities, never authored files. With
/// `receipt`, a world also records what they were, so Salp recognizes its packs
/// when it comes back. An `.mcaddon` can't hold one: Minecraft imports each
/// entry at its top as a pack, and fails on a file that isn't one.
/// Prefer [`crate::finalize_files`].
pub(crate) fn finalize(
    mut files: ArchiveFiles,
    allocation: &ExportAllocation,
    receipt: Option<WorldReceipt<'_>>,
) -> Result<ArchiveFiles> {
    if files_digest(&files) != allocation.source_digest {
        return Err(miette!("export source changed after version allocation"));
    }
    let Some(receipt) = receipt else {
        crate::export_identity::rewrite_files(&mut files, &allocation.identity)?;
        return Ok(files);
    };
    let source_manifests: BTreeMap<String, serde_json::Value> = files
        .iter()
        .filter(|(path, _)| path.as_str() == "manifest.json" || path.ends_with("/manifest.json"))
        .map(|(path, bytes)| crate::parse_manifest_value(bytes).map(|value| (path.clone(), value)))
        .collect::<std::result::Result<_, _>>()
        .map_err(|error| miette!("{error}"))?;
    crate::export_identity::rewrite_files(&mut files, &allocation.identity)?;
    let mut metadata = serde_json::to_value(allocation).into_diagnostic()?;
    metadata["receiptVersion"] = serde_json::json!(1);
    metadata["authoredManifests"] = serde_json::to_value(source_manifests).into_diagnostic()?;
    if let Some(label) = receipt.label {
        let names = crate::brand::brand_world(&mut files, label);
        if !names.is_empty() {
            metadata["titleLabel"] = label.into();
            metadata["titleNames"] = serde_json::to_value(names).into_diagnostic()?;
        }
    }
    if let Some((label, names)) = receipt.template_label {
        metadata["templateLabel"] = label.into();
        metadata["templateNames"] = serde_json::to_value(names).into_diagnostic()?;
    }
    let metadata = serde_json::to_vec_pretty(&metadata).into_diagnostic()?;
    if metadata.len() > MAX_EXPORT_RECEIPT_BYTES {
        return Err(miette!("export manifest receipt exceeds 4 MiB"));
    }
    files.insert("salp-export.json".into(), metadata);
    Ok(files)
}

/// The labels an export added, which its receipt records.
struct Labels {
    title: Option<(String, crate::LabeledNames)>,
    template: Option<(String, crate::LabeledNames)>,
}

fn parse_world_receipt(
    bytes: &[u8],
) -> Result<(
    ExportAllocation,
    serde_json::Map<String, serde_json::Value>,
    Labels,
)> {
    if bytes.len() > MAX_EXPORT_RECEIPT_BYTES {
        return Err(miette!("world export receipt exceeds 4 MiB"));
    }
    let document = crate::parse_manifest(bytes).map_err(|error| miette!("{error}"))?;
    let receipt = document
        .root()
        .ok_or_else(|| miette!("empty world export receipt"))?;
    if receipt
        .get("receiptVersion")
        .and_then(salp_json::JsonNode::as_u64)
        != Some(1)
    {
        return Err(miette!(
            "unsupported world export receipt; recover the original test-world source"
        ));
    }
    let allocation: ExportAllocation = salp_json::from_node(receipt).into_diagnostic()?;
    crate::export_identity::validate(&allocation.identity)?;
    let authored = match receipt
        .get("authoredManifests")
        .map(salp_json::JsonNode::to_value)
    {
        Some(serde_json::Value::Object(authored)) => authored,
        _ => return Err(miette!("world export receipt has no source identities")),
    };
    // A label alone cannot tell an author's words from the export's.
    let label = |key, names| {
        let label = receipt.get(key)?.as_str()?.to_owned();
        let fields = salp_json::from_node(receipt.get(names)?).ok()?;
        Some((label, fields))
    };
    let labels = Labels {
        title: label("titleLabel", "titleNames"),
        template: label("templateLabel", "templateNames"),
    };
    Ok((allocation, authored, labels))
}

/// Map receipt-proven exported header UUIDs to their lowercase authored UUIDs.
/// Consumers can replace their own packs when a world arrives from another
/// export channel, while retaining unrelated embedded packs and references.
pub fn world_export_pack_ids(bytes: &[u8]) -> Result<BTreeMap<String, String>> {
    let (allocation, authored, _) = parse_world_receipt(bytes)?;
    authored
        .values()
        .map(|manifest| {
            let id = manifest["header"]["uuid"]
                .as_str()
                .ok_or_else(|| miette!("invalid world export receipt identity"))?;
            Ok((
                crate::export_identity::channel_uuid(id, &allocation.identity.channel)?,
                id.to_ascii_lowercase(),
            ))
        })
        .collect()
}

/// Give `target` the version its author wrote: none, if there was none.
fn restore_version(target: &mut serde_json::Value, authored: Option<&serde_json::Value>) {
    match (target.as_object_mut(), authored) {
        (Some(target), Some(version)) => {
            target.insert("version".into(), version.clone());
        }
        (Some(target), None) => {
            target.remove("version");
        }
        (None, _) => {}
    }
}

/// Compare the metadata retained when a dependency receives its channel identity.
fn same_dependency(left: &serde_json::Value, right: &serde_json::Value) -> bool {
    let metadata_matches = |entry: &serde_json::Value, other: &serde_json::Value| {
        entry.as_object().is_some_and(|fields| {
            fields.iter().all(|(key, value)| {
                matches!(key.as_str(), "uuid" | "version") || other.get(key) == Some(value)
            })
        })
    };
    metadata_matches(left, right) && metadata_matches(right, left)
}

/// Restore only receipt-proven channel identities in a copied world snapshot,
/// and its title and template name without the export's label.
/// The canonical world pack embedder can then replace current project packs and
/// retain unrelated packs without accumulating duplicates or double-hashing IDs.
pub fn prepare_world_copy(files: &mut BTreeMap<String, Vec<u8>>) -> Result<()> {
    let Some(bytes) = files.get("salp-export.json") else {
        return Ok(());
    };
    let (allocation, authored, labels) = parse_world_receipt(bytes)?;
    let uuid = |value: &serde_json::Value| Uuid::try_parse(value.as_str()?).ok();
    let exported = |id: &str| {
        Uuid::try_parse(&crate::export_identity::channel_uuid(
            id,
            &allocation.identity.channel,
        )?)
        .into_diagnostic()
    };
    // A channel reuses its UUID across releases. A different version
    // identifies an external build. A missing version follows the pack.
    let published = serde_json::json!(allocation.identity.version);
    let this_build = |entry: &serde_json::Value| {
        entry.get("version").is_none()
            || entry["version"] == published
            || entry["version"]
                .as_str()
                .and_then(crate::release_version::parse_version)
                == Some(allocation.identity.version)
    };
    let mut headers = BTreeMap::new();
    for original in authored.values() {
        let id = original["header"]["uuid"]
            .as_str()
            .ok_or_else(|| miette!("invalid world export receipt identity"))?;
        headers.insert(
            exported(id)?,
            (id.to_owned(), original["header"].get("version").cloned()),
        );
    }
    for (path, original) in &authored {
        let Some(current) = files.get_mut(path) else {
            continue;
        };
        let mut manifest =
            crate::parse_manifest_value(current).map_err(|error| miette!("{error}"))?;
        let id = original["header"]["uuid"]
            .as_str()
            .ok_or_else(|| miette!("invalid world export receipt identity"))?;
        if uuid(&manifest["header"]["uuid"]) != Some(exported(id)?) {
            continue;
        }
        manifest["header"]["uuid"] = original["header"]["uuid"].clone();
        restore_version(&mut manifest["header"], original["header"].get("version"));
        if let Some(modules) = manifest
            .get_mut("modules")
            .and_then(serde_json::Value::as_array_mut)
        {
            for module in modules {
                for original in original["modules"]
                    .as_array()
                    .ok_or_else(|| miette!("invalid template receipt modules"))?
                {
                    let id = original["uuid"]
                        .as_str()
                        .ok_or_else(|| miette!("invalid template module identity"))?;
                    if uuid(&module["uuid"]) == Some(exported(id)?) {
                        module["uuid"] = original["uuid"].clone();
                        restore_version(module, original.get("version"));
                    }
                }
            }
        }
        if let Some(dependencies) = manifest
            .get_mut("dependencies")
            .and_then(serde_json::Value::as_array_mut)
        {
            // Match repeated references by UUID and the fields publication
            // leaves alone, preserving authored order for identical entries.
            let mut originals = BTreeMap::new();
            for entry in original["dependencies"].as_array().into_iter().flatten() {
                if entry.get("module_name").is_none() {
                    if let Some(id) = uuid(&entry["uuid"]) {
                        originals.entry(id).or_insert_with(Vec::new).push(entry);
                    }
                }
            }
            for dependency in dependencies {
                if dependency.get("module_name").is_some() {
                    continue;
                }
                let Some(current) = uuid(&dependency["uuid"]) else {
                    continue;
                };
                let Some((id, version)) = headers.get(&current) else {
                    continue;
                };
                if !this_build(dependency)
                    || originals
                        .get(&current)
                        .is_some_and(|entries| entries.contains(&&*dependency))
                {
                    continue;
                }
                let target = Uuid::try_parse(id).into_diagnostic()?;
                let authored = originals.get_mut(&target).and_then(|entries| {
                    let index = entries
                        .iter()
                        .position(|entry| same_dependency(entry, dependency))?;
                    Some(entries.remove(index))
                });
                if let Some(authored) = authored {
                    dependency["uuid"] = authored["uuid"].clone();
                    restore_version(dependency, authored.get("version"));
                } else {
                    dependency["uuid"] = serde_json::json!(id);
                    restore_version(dependency, version.as_ref());
                }
            }
        }
        *current = serde_json::to_vec_pretty(&manifest).into_diagnostic()?;
    }
    for path in ["world_behavior_packs.json", "world_resource_packs.json"] {
        if let Some(bytes) = files.get_mut(path) {
            let document = crate::parse_manifest(bytes).map_err(|error| miette!("{error}"))?;
            let mut references: Vec<serde_json::Value> = document
                .root()
                .ok_or_else(|| miette!("world pack references must be an array"))
                .and_then(|root| salp_json::from_node(root).into_diagnostic())?;
            for entry in &mut references {
                if !this_build(entry) {
                    continue;
                }
                if let Some((id, version)) = uuid(&entry["pack_id"]).and_then(|id| headers.get(&id))
                {
                    entry["pack_id"] = serde_json::json!(id);
                    restore_version(entry, version.as_ref());
                }
            }
            *bytes = serde_json::to_vec_pretty(&references).into_diagnostic()?;
        }
    }
    if let Some((label, names)) = labels.title {
        crate::brand::unbrand_world(files, &label, &names);
    }
    if let Some((label, names)) = labels.template {
        crate::brand::unbrand_template(files, &label, &names);
    }
    files.remove("salp-export.json");
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
pub fn native_state_path() -> Result<std::path::PathBuf> {
    // Durable profile state, deliberately outside caches and project copies.
    // CLI and desktop resolve exactly the same authority.
    let state = salp_host::durable_device_dir(salp_protocol::StorageArea::State.path())
        .ok_or_else(|| miette!("no durable native profile directory is available"))?;
    Ok(state.join("export_authority_v1.json"))
}

/// Files an update to this ledger can change, including the temporary
/// sibling that is renamed into place before a watcher sees the event.
#[cfg(not(target_arch = "wasm32"))]
pub fn is_history_write(history: &std::path::Path, path: &std::path::Path) -> bool {
    path.parent() == history.parent()
        && (path == history
            || path == history.with_extension("lock")
            || path
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.strip_prefix(".salp-export-")?.strip_suffix(".tmp"))
                .is_some_and(|id| Uuid::try_parse(id).is_ok()))
}

/// Read the ledger at `path`, and write the next one `update` returns, if any,
/// while no other process can.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn update_native<T>(
    path: &std::path::Path,
    update: impl FnOnce(Option<&str>) -> Result<(T, Option<String>)>,
) -> Result<T> {
    use std::io::{Read, Write};
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."));
    std::fs::create_dir_all(parent).into_diagnostic()?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))
        .into_diagnostic()?;
    lock.lock().into_diagnostic()?;
    let previous = match std::fs::File::open(path) {
        Ok(file) => {
            let mut s = String::new();
            file.take((LIMIT + 1) as u64)
                .read_to_string(&mut s)
                .into_diagnostic()?;
            Some(s)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e).into_diagnostic(),
    };
    let (value, next) = update(previous.as_deref())?;
    let Some(next) = next else {
        return Ok(value);
    };
    let temporary = parent.join(format!(".salp-export-{}.tmp", Uuid::new_v4()));
    let result = (|| -> Result<()> {
        let mut output = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)
            .into_diagnostic()?;
        output.write_all(next.as_bytes()).into_diagnostic()?;
        output.sync_all().into_diagnostic()?;
        std::fs::rename(&temporary, path).into_diagnostic()?;
        #[cfg(unix)]
        std::fs::File::open(parent)
            .into_diagnostic()?
            .sync_all()
            .into_diagnostic()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result?;
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Entries of a zip, so tests can start from archive bytes.
    fn archive_files(archive: &[u8]) -> Result<ArchiveFiles> {
        Ok(crate::extract_zip_entries(archive)?
            .into_iter()
            .map(|(path, bytes)| (path.to_string(), bytes))
            .collect())
    }
    /// One archive's reservation and the ledger after it.
    #[derive(Debug)]
    struct Single {
        ledger: String,
        allocation: ExportAllocation,
    }
    fn reserve_group(
        archives: &[&ArchiveFiles],
        previous: Option<&str>,
    ) -> (Vec<ExportAllocation>, String) {
        let (allocations, next) =
            super::reserve(archives, "local", previous, None, Advance::Changed).unwrap();
        let ledger = next.or(previous.map(str::to_owned)).unwrap();
        (allocations, ledger)
    }
    fn reserve_files(
        files: &ArchiveFiles,
        label: &str,
        previous: Option<&str>,
        minimum: Option<[u32; 3]>,
    ) -> Result<Single> {
        let (mut allocations, next) =
            super::reserve(&[files], label, previous, minimum, Advance::Changed)?;
        assert_eq!(allocations.len(), 1);
        Ok(Single {
            ledger: next.or(previous.map(str::to_owned)).unwrap(),
            allocation: allocations.remove(0),
        })
    }
    fn reserve(
        archive: &[u8],
        label: &str,
        previous: Option<&str>,
        minimum: Option<[u32; 3]>,
    ) -> Result<Single> {
        reserve_files(&archive_files(archive)?, label, previous, minimum)
    }
    #[cfg(not(target_arch = "wasm32"))]
    fn latest(files: &ArchiveFiles, ledger: &str, allocation: &ExportAllocation) -> Result<bool> {
        super::still_latest(&[files], ledger, &[allocation])
    }
    fn finalize(archive: &[u8], allocation: &ExportAllocation) -> Result<Vec<u8>> {
        crate::write_zip(
            &super::finalize(
                archive_files(archive)?,
                allocation,
                Some(WorldReceipt::default()),
            )?,
            zip::write::SimpleFileOptions::default(),
        )
    }
    #[cfg(not(target_arch = "wasm32"))]
    fn reserve_native(path: &std::path::Path, files: &ArchiveFiles) -> Result<ExportAllocation> {
        update_native(path, |previous| {
            super::reserve(&[files], "local", previous, None, Advance::Changed)
        })
        .map(|mut allocations| allocations.remove(0))
    }
    fn archive(version: [u32; 3]) -> Vec<u8> {
        let manifest = serde_json::to_vec(&serde_json::json!({"format_version":2,"header":{"uuid":"11111111-1111-4111-8111-111111111111","version":version},"modules":[{"type":"data","uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":version}]})).unwrap();
        crate::write_zip(
            &BTreeMap::from([
                ("BP/manifest.json".into(), manifest),
                ("BP/pixels.bin".into(), vec![0, 255, 1]),
            ]),
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap()
    }
    #[test]
    fn build_numbers_version_without_a_ledger_and_stay_inside_their_scope() {
        let files = |version| archive_files(&archive(version)).unwrap();
        let build = |version, label, scope, number| {
            build_allocations(&[&files(version)], label, scope, number, None)
                .unwrap()
                .remove(0)
        };
        let first = build([1, 2, 0], "pr-42", "github:1", 7);
        let rerun = build([1, 2, 0], "pr-42", "github:1", 7);
        let next = build([1, 2, 0], "pr-42", "github:1", 8);
        assert_eq!(
            serde_json::to_value(&first).unwrap(),
            serde_json::to_value(&rerun).unwrap()
        );
        assert_eq!(first.identity.version, [1, 2, 7]);
        assert_eq!(next.identity.version, [1, 2, 8]);
        assert_eq!(first.authored_version, [1, 2, 0]);
        assert_eq!(first.identity.channel, next.identity.channel);
        assert!(crate::export_identity::validate(&first.identity).is_ok());
        for other in [
            build([1, 2, 0], "pr-43", "github:1", 7),
            build([1, 2, 0], "pr-42", "github:2", 7),
        ] {
            assert_ne!(other.identity.channel, first.identity.channel);
        }
        // Carrying into the next component keeps the order.
        let carried = build([1, 2, 0], "main", "github:1", 65_536);
        assert_eq!(carried.identity.version, [1, 3, 0]);

        let refused = |label, scope, number, version| {
            build_allocations(&[&files(version)], label, scope, number, None).is_err()
        };
        assert!(refused("PR 42", "s", 1, [1, 0, 0]));
        assert!(refused("pr-42", "", 1, [1, 0, 0]));
        assert!(refused("pr-42", "s", 0, [1, 0, 0]));
        assert!(refused("pr-42", "s", 1, [65_535; 3]));
        // A floor raises the base the number is added to, so builds still advance.
        let floored = |number| {
            build_allocations(&[&files([1, 0, 0])], "main", "s", number, Some([2, 0, 0]))
                .unwrap()
                .remove(0)
        };
        assert_eq!(floored(3).identity.version, [2, 0, 3]);
        assert_eq!(floored(4).identity.version, [2, 0, 4]);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn bare_native_state_filename_persists_and_advances() {
        // Keep the process cwd unchanged: other tests can run concurrently.
        let state = tempfile::NamedTempFile::new_in(".")
            .unwrap()
            .into_temp_path();
        std::fs::remove_file(&state).unwrap();
        let path = std::path::Path::new(state.file_name().unwrap());
        let first = reserve_native(path, &packs(b"a", false));
        let second = reserve_native(path, &packs(b"b", false));
        std::fs::remove_file(path.with_extension("lock")).unwrap();
        let first = first.unwrap();
        let second = second.unwrap();
        assert_eq!(first.identity.channel, second.identity.channel);
        assert_eq!(first.identity.version, [1, 0, 1]);
        assert_eq!(second.identity.version, [1, 0, 2]);
        assert_eq!(second.sequence, 2);
        assert_eq!(
            reserve_files(
                &packs(b"c", false),
                "local",
                Some(&std::fs::read_to_string(path).unwrap()),
                None
            )
            .unwrap()
            .allocation
            .sequence,
            3
        );
    }

    /// `BP`, or `BP` and `RP`, with `extra` in the first.
    fn packs(extra: &[u8], resources: bool) -> ArchiveFiles {
        let mut files = archive_files(&archive([1, 0, 0])).unwrap();
        files.insert("BP/pixels.bin".into(), extra.to_vec());
        if resources {
            let manifest = String::from_utf8(files["BP/manifest.json"].clone())
                .unwrap()
                .replace('1', "2")
                .replace("aaaa", "bbbb");
            files.insert("RP/manifest.json".into(), manifest.into_bytes());
        }
        files
    }

    #[test]
    fn archives_reserved_together_get_one_version_and_count_shared_packs_once() {
        let (addon, pack) = (packs(b"a", true), packs(b"b", false));
        let (allocations, ledger) = reserve_group(&[&addon, &pack], None);
        let [one, two] = allocations.as_slice() else {
            panic!("an allocation per archive");
        };
        assert_eq!(one.identity, two.identity);
        assert_eq!((one.sequence, two.sequence), (1, 1));
        // The highest authored version of the group, [2, 0, 0], and one more.
        assert_eq!(one.identity.version, [2, 0, 1]);
        // Each keeps the evidence of its own content.
        assert_ne!(one.source_digest, two.source_digest);
        assert_eq!(two.authored_version, [1, 0, 0]);
        assert!(super::finalize(addon.clone(), one, None).is_ok());
        assert!(super::finalize(addon.clone(), two, None).is_err());

        // A floor applies to all; a later group advances past every member.
        let alone = reserve_files(&pack, "local", Some(&ledger), Some([3, 0, 0])).unwrap();
        assert_eq!(alone.allocation.identity.version, [3, 0, 0]);
        let (next, ledger) = reserve_group(&[&addon, &pack], Some(&alone.ledger));
        assert!(next
            .iter()
            .all(|allocation| allocation.identity.version == [3, 0, 1]
                && allocation.sequence == 3
                && allocation.identity.channel == one.identity.channel));
        // Also when a pack isn't the same in all of them, the group keeps its version.
        let (again, _) = reserve_group(&[&addon, &pack], Some(&ledger));
        assert_eq!(again[0].identity, next[0].identity);

        let built = build_allocations(&[&addon, &pack], "local", "s", 5, None).unwrap();
        assert_eq!(built[0].identity, built[1].identity);
        assert_eq!(built[0].identity.version, [2, 0, 5]);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_group_is_latest_until_any_of_its_packs_gets_a_newer_version() {
        let (addon, pack) = (packs(b"a", true), packs(b"b", false));
        let (first, ledger) = reserve_group(&[&addon, &pack], None);
        let allocations = first.iter().collect::<Vec<_>>();
        let archives = [&addon, &pack];
        assert!(super::still_latest(&archives, &ledger, &allocations).unwrap());
        assert!(latest(&pack, &ledger, allocations[1]).unwrap());
        // Another channel doesn't touch it; one pack's export on this one does.
        let other = reserve_files(&pack, "beta", Some(&ledger), None).unwrap();
        assert!(super::still_latest(&archives, &other.ledger, &allocations).unwrap());
        let newer = reserve_files(&pack, "local", Some(&other.ledger), None).unwrap();
        assert!(!super::still_latest(&archives, &newer.ledger, &allocations).unwrap());
        assert!(latest(&pack, &newer.ledger, &newer.allocation).unwrap());
        // Members of different versions are never one run.
        assert!(!super::still_latest(
            &archives,
            &newer.ledger,
            &[allocations[0], &newer.allocation]
        )
        .unwrap());
        assert!(super::still_latest(&archives, "corrupt", &allocations).is_err());
    }

    #[test]
    fn world_receipt_identity_maps_validate_receipts_and_preserve_authored_ids() {
        let source = archive([1, 0, 0]);
        let reserved = reserve(&source, "local", None, None).unwrap();
        let files: BTreeMap<_, _> =
            crate::extract_zip_entries(&finalize(&source, &reserved.allocation).unwrap())
                .unwrap()
                .into_iter()
                .collect();
        let receipt = &files[camino::Utf8Path::new("salp-export.json")];
        let manifest: serde_json::Value =
            serde_json::from_slice(&files[camino::Utf8Path::new("BP/manifest.json")]).unwrap();
        let ids = world_export_pack_ids(receipt).unwrap();
        assert_eq!(ids.len(), 1);
        assert_eq!(
            ids[manifest["header"]["uuid"].as_str().unwrap()],
            "11111111-1111-4111-8111-111111111111"
        );
        let original: serde_json::Value = serde_json::from_slice(receipt).unwrap();
        let mut invalid = original.clone();
        invalid["receiptVersion"] = serde_json::json!(99);
        assert!(world_export_pack_ids(&serde_json::to_vec(&invalid).unwrap()).is_err());
        let mut invalid = original.clone();
        invalid["authoredManifests"]["BP/manifest.json"]["header"]["uuid"] =
            serde_json::json!("invalid");
        assert!(world_export_pack_ids(&serde_json::to_vec(&invalid).unwrap()).is_err());
        let mut invalid = original;
        invalid["authoredManifests"] = serde_json::Value::Null;
        assert!(world_export_pack_ids(&serde_json::to_vec(&invalid).unwrap()).is_err());
        assert!(world_export_pack_ids(&vec![b' '; MAX_EXPORT_RECEIPT_BYTES + 1]).is_err());
    }

    #[test]
    fn packs_keep_their_version_until_one_of_them_changes() {
        let addon = packs(b"a", true);
        let (first, ledger) = reserve_group(&[&addon], None);
        let version = first[0].identity.version;
        let next = |archives: &[&ArchiveFiles], ledger: &str| {
            let (allocations, next) =
                super::reserve(archives, "local", Some(ledger), None, Advance::Changed).unwrap();
            (allocations[0].identity.version, next)
        };
        assert_eq!(next(&[&addon], &ledger), (version, None));
        // In a world they have other folders and files around them.
        let mut world = ArchiveFiles::from([("level.dat".into(), b"level".to_vec())]);
        for (path, bytes) in &addon {
            world.insert(format!("behavior_packs/Demo_{path}"), bytes.clone());
        }
        assert_eq!(next(&[&world], &ledger), (version, None));
        assert_eq!(next(&[&addon, &world], &ledger), (version, None));
        assert_eq!(next(&[&packs(b"a", false)], &ledger), (version, None));

        // One changed pack gives both the next version, and going back to what
        // they held before another one.
        let [major, minor, patch] = version;
        let (changed, newer) = next(&[&packs(b"b", true)], &ledger);
        assert_eq!(changed, [major, minor, patch + 1]);
        let (back, newer) = next(&[&addon], &newer.unwrap());
        assert_eq!(back, [major, minor, patch + 2]);
        // Packs with different versions get a common one.
        let (_, newer) = next(&[&packs(b"b", false)], &newer.unwrap());
        let (both, _) = next(&[&packs(b"b", true)], &newer.unwrap());
        assert_eq!(both, [major, minor, patch + 4]);

        // Without what a pack held, it counts as changed.
        let mut old: serde_json::Value = serde_json::from_str(&ledger).unwrap();
        for record in old["records"].as_object_mut().unwrap().values_mut() {
            record.as_object_mut().unwrap().remove("contents");
        }
        let (after, _) = next(&[&addon], &old.to_string());
        assert_eq!(after, [major, minor, patch + 1]);
        // A caller that names only the manifests decides itself.
        let (always, _) =
            super::reserve(&[&addon], "local", Some(&ledger), None, Advance::Always).unwrap();
        assert_eq!(always[0].identity.version, [major, minor, patch + 1]);
    }

    #[test]
    fn a_full_ledger_fits_its_size_limit() {
        let ledger = Ledger {
            version: 1,
            authority: "f".repeat(32),
            records: (0..4096)
                .map(|index| {
                    let record = Record {
                        label: "l".repeat(31),
                        last: MAX_VERSION,
                        sequence: MAX_VERSION,
                        contents: "f".repeat(32),
                    };
                    (digest(format!("record {index}").as_bytes()), record)
                })
                .collect(),
            releases: (0..MAX_RELEASES)
                .map(|index| {
                    let release = Release {
                        version: MAX_VERSION,
                        digest: digest(b"release"),
                    };
                    (digest(format!("release {index}").as_bytes()), release)
                })
                .collect(),
        };
        assert!(write_ledger(&ledger).is_ok());
    }

    #[test]
    fn restart_release_changes_and_explicit_floors_never_lower_a_version() {
        let first = reserve(&archive([1, 0, 0]), "local", None, None).unwrap();
        assert_eq!(first.allocation.identity.version, [1, 0, 1]);
        let changed = packs(b"changed", false);
        let second = reserve_files(&changed, "local", Some(&first.ledger), None).unwrap();
        assert_eq!(second.allocation.identity.version, [1, 0, 2]);
        assert_eq!(
            first.allocation.identity.channel,
            second.allocation.identity.channel
        );
        assert_eq!(second.allocation.sequence, 2);
        let release = reserve(&archive([2, 0, 0]), "local", Some(&second.ledger), None).unwrap();
        assert_eq!(release.allocation.identity.version, [2, 0, 1]);
        let rollback = reserve(
            &archive([1, 0, 0]),
            "local",
            Some(&release.ledger),
            Some([1, 0, 5]),
        )
        .unwrap();
        assert_eq!(rollback.allocation.identity.version, [2, 0, 2]);
        let floor = reserve(
            &archive([1, 0, 0]),
            "local",
            Some(&rollback.ledger),
            Some([4, 0, 8]),
        )
        .unwrap();
        assert_eq!(floor.allocation.identity.version, [4, 0, 8]);
        let other = reserve(&archive([1, 0, 0]), "pr-42", Some(&floor.ledger), None).unwrap();
        assert_ne!(
            other.allocation.identity.channel,
            floor.allocation.identity.channel
        );
    }
    #[test]
    fn component_carry_and_exhaustion_are_bounded() {
        assert_eq!(
            reserve(&archive([1, 0, 65535]), "local", None, None)
                .unwrap()
                .allocation
                .identity
                .version,
            [1, 1, 0]
        );
        assert_eq!(
            reserve(&archive([1, 65535, 65535]), "local", None, None)
                .unwrap()
                .allocation
                .identity
                .version,
            [2, 0, 0]
        );
        assert!(
            reserve(&archive([65535, 65535, 65535]), "local", None, None)
                .unwrap_err()
                .to_string()
                .contains("exhausted")
        );
        assert!(reserve(&archive([65536, 0, 0]), "local", None, None).is_err());
    }
    #[test]
    fn lost_state_rotates_visible_authority_and_corrupt_state_never_resets_it() {
        let bytes = archive([1, 0, 0]);
        let a = reserve(&bytes, "local", None, None).unwrap();
        let b = reserve(&bytes, "local", None, None).unwrap();
        assert_ne!(a.allocation.identity.channel, b.allocation.identity.channel);
        for invalid in [
            "{",
            "{}",
            "{\"version\":2,\"authority\":\"bad\",\"records\":{}}",
        ] {
            assert!(reserve(&bytes, "local", Some(invalid), None).is_err());
        }
        for label in [
            "",
            "../bad",
            "UPPER",
            "a very long label exceeding thirty one characters",
        ] {
            assert!(reserve(&bytes, label, None, None).is_err());
        }
    }
    #[test]
    fn pack_membership_changes_keep_existing_identity_high_water_marks() {
        let original = archive([10, 0, 0]);
        let first = reserve(&original, "local", None, None).unwrap();
        let mut files: BTreeMap<String, Vec<u8>> = crate::extract_zip_entries(&original)
            .unwrap()
            .into_iter()
            .map(|(p, b)| (p.to_string(), b))
            .collect();
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&files["BP/manifest.json"]).unwrap();
        manifest["header"]["uuid"] = serde_json::json!("22222222-2222-4222-8222-222222222222");
        manifest["header"]["version"] = serde_json::json!([1, 0, 0]);
        manifest["modules"][0]["uuid"] = serde_json::json!("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
        files.insert(
            "RP/manifest.json".into(),
            serde_json::to_vec(&manifest).unwrap(),
        );
        let combined = crate::write_zip(&files, zip::write::SimpleFileOptions::default()).unwrap();
        let second = reserve(&combined, "local", Some(&first.ledger), None).unwrap();
        assert_eq!(second.allocation.identity.version, [10, 0, 2]);
        files.retain(|path, _| !path.starts_with("BP/"));
        files.insert("RP/new.png".into(), vec![1]);
        let removed = crate::write_zip(&files, zip::write::SimpleFileOptions::default()).unwrap();
        assert_eq!(
            reserve(&removed, "local", Some(&second.ledger), None)
                .unwrap()
                .allocation
                .identity
                .version,
            [10, 0, 3]
        );
    }
    #[test]
    fn the_source_digest_follows_entries_not_zip_layout() {
        let files = archive_files(&archive([1, 0, 0])).unwrap();
        let stored = crate::write_zip(
            &files,
            zip::write::SimpleFileOptions::default().last_modified_time(
                zip::DateTime::from_date_and_time(2020, 1, 1, 0, 0, 0).unwrap(),
            ),
        )
        .unwrap();
        assert_ne!(stored, archive([1, 0, 0]));
        let from_zip = reserve(&stored, "local", None, None).unwrap().allocation;
        let from_files = reserve_files(&files, "local", None, None)
            .unwrap()
            .allocation;
        assert_eq!(from_zip.source_digest, from_files.source_digest);
        let mut changed = files.clone();
        changed.insert("BP/pixels.bin".into(), vec![0, 255, 2]);
        assert_ne!(files_digest(&changed), files_digest(&files));
    }

    #[test]
    fn finalized_copy_contains_identifiable_metadata_and_preserves_source_bytes() {
        let source = archive([1, 0, 0]);
        let original = source.clone();
        let reserved = reserve(&source, "local", None, None).unwrap();
        let bytes = finalize(&source, &reserved.allocation).unwrap();
        let files: BTreeMap<_, _> = crate::extract_zip_entries(&bytes)
            .unwrap()
            .into_iter()
            .map(|(p, b)| (p.to_string(), b))
            .collect();
        let metadata: ExportAllocation =
            serde_json::from_slice(&files["salp-export.json"]).unwrap();
        assert_eq!(metadata.sequence, 1);
        assert_eq!(
            metadata.source_digest,
            files_digest(&archive_files(&original).unwrap())
        );
        assert_eq!(files["BP/pixels.bin"], vec![0, 255, 1]);
        assert_eq!(source, original);
        crate::export_identity::validate(&metadata.identity).unwrap();
    }

    #[test]
    fn a_world_receipt_only_removes_the_suffix_it_added() {
        use salp_bedrock_formats::nbt::{write_level_dat, NbtTag};
        let root = [("LevelName".to_owned(), NbtTag::String("Studio".into()))];
        let level = write_level_dat(10, &root.into()).unwrap();
        let mut files = archive_files(&archive([1, 0, 0])).unwrap();
        files.insert("levelname.txt".into(), b"Studio [dev]".to_vec());
        files.insert("level.dat".into(), level.clone());
        let reserved = reserve_files(&files, "local", None, None).unwrap();
        let receipt = WorldReceipt {
            label: Some("dev"),
            ..Default::default()
        };
        let mut copy = super::finalize(files, &reserved.allocation, Some(receipt)).unwrap();
        assert_ne!(copy["level.dat"], level);
        prepare_world_copy(&mut copy).unwrap();
        assert_eq!(copy["levelname.txt"], b"Studio [dev]");
        assert_eq!(copy["level.dat"], level);
    }

    #[test]
    fn a_template_receipt_preserves_preexisting_labels_in_other_translations() {
        let mut files = archive_files(&archive([1, 0, 0])).unwrap();
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&files.remove("BP/manifest.json").unwrap()).unwrap();
        manifest["header"]["name"] = "pack.name".into();
        files.insert(
            "manifest.json".into(),
            serde_json::to_vec(&manifest).unwrap(),
        );
        files.insert(
            "texts/en_US.lang".into(),
            b"pack.name=Town [dev]\n".to_vec(),
        );
        files.insert("texts/de_DE.lang".into(), b"pack.name=Stadt\n".to_vec());
        let repeated = b"pack.name=Ville [dev]\npack.name=Ville\n";
        files.insert("texts/fr_FR.lang".into(), repeated.to_vec());
        let authored = b"pack.name=Town [dev]\t# author\n";
        let mut both = b"pack.name=Town\t# export\n".to_vec();
        both.extend(authored);
        files.insert("texts/en_GB.lang".into(), both);
        let changed = crate::brand_files(&mut files, "dev");
        assert_eq!(files["texts/de_DE.lang"], b"pack.name=Stadt [dev]\n");
        let reserved = reserve_files(&files, "local", None, None).unwrap();
        let receipt = WorldReceipt {
            template_label: Some(("dev", &changed)),
            ..Default::default()
        };
        let mut copy = super::finalize(files, &reserved.allocation, Some(receipt)).unwrap();
        // A returned template kept only the line the author had labeled.
        copy.insert("texts/en_GB.lang".into(), authored.to_vec());
        prepare_world_copy(&mut copy).unwrap();
        assert_eq!(copy["texts/en_US.lang"], b"pack.name=Town [dev]\n");
        assert_eq!(copy["texts/fr_FR.lang"], repeated);
        assert_eq!(copy["texts/en_GB.lang"], authored);
        assert_eq!(copy["texts/de_DE.lang"], b"pack.name=Stadt\n");
    }

    #[test]
    fn a_returned_world_can_use_uppercase_pack_ids() {
        let mut files = archive_files(&archive([1, 0, 0])).unwrap();
        let id = "11111111-1111-4111-8111-111111111111";
        let path = "world_behavior_packs.json";
        files.insert(
            path.into(),
            serde_json::to_vec(&serde_json::json!([{"pack_id":id,"version":[1,0,0]}])).unwrap(),
        );
        let reserved = reserve_files(&files, "local", None, None).unwrap();
        let mut copy =
            super::finalize(files, &reserved.allocation, Some(WorldReceipt::default())).unwrap();
        let mut refs: serde_json::Value = serde_json::from_slice(&copy[path]).unwrap();
        let exported = refs[0]["pack_id"].as_str().unwrap();
        assert_ne!(exported, id);
        refs[0]["pack_id"] = exported.to_ascii_uppercase().into();
        copy.insert(path.into(), serde_json::to_vec(&refs).unwrap());
        prepare_world_copy(&mut copy).unwrap();
        let restored: serde_json::Value = serde_json::from_slice(&copy[path]).unwrap();
        assert_eq!(restored[0]["pack_id"], id);
    }

    #[test]
    fn a_dependency_added_after_publication_follows_the_restored_pack_version() {
        let files = packs(b"", true);
        let reserved = reserve_files(&files, "local", None, None).unwrap();
        let mut copy =
            super::finalize(files, &reserved.allocation, Some(WorldReceipt::default())).unwrap();
        let bp: serde_json::Value = serde_json::from_slice(&copy["BP/manifest.json"]).unwrap();
        let mut rp: serde_json::Value = serde_json::from_slice(&copy["RP/manifest.json"]).unwrap();
        rp["dependencies"] =
            serde_json::json!([{"uuid":bp["header"]["uuid"],"version":bp["header"]["version"]}]);
        copy.insert("RP/manifest.json".into(), serde_json::to_vec(&rp).unwrap());
        prepare_world_copy(&mut copy).unwrap();
        let restored: serde_json::Value =
            serde_json::from_slice(&copy["RP/manifest.json"]).unwrap();
        let target: serde_json::Value = serde_json::from_slice(&copy["BP/manifest.json"]).unwrap();
        assert_eq!(
            restored["dependencies"][0]["uuid"],
            target["header"]["uuid"]
        );
        assert_eq!(
            restored["dependencies"][0]["version"],
            target["header"]["version"]
        );
    }

    #[test]
    fn an_external_dependency_on_a_previous_build_stays_external() {
        let mut files = packs(b"", true);
        let bp: serde_json::Value = serde_json::from_slice(&files["BP/manifest.json"]).unwrap();
        let previous = reserve_files(&files, "local", None, None).unwrap();
        let id = crate::export_identity::channel_uuid(
            bp["header"]["uuid"].as_str().unwrap(),
            &previous.allocation.identity.channel,
        )
        .unwrap()
        .to_ascii_uppercase();
        let mut rp: serde_json::Value = serde_json::from_slice(&files["RP/manifest.json"]).unwrap();
        rp["dependencies"] = serde_json::json!([{"uuid":id,"version":[1,0,0]}]);
        files.insert("RP/manifest.json".into(), serde_json::to_vec(&rp).unwrap());
        let reserved = reserve_files(&files, "local", Some(&previous.ledger), None).unwrap();
        let mut copy =
            super::finalize(files, &reserved.allocation, Some(WorldReceipt::default())).unwrap();
        prepare_world_copy(&mut copy).unwrap();
        let restored: serde_json::Value =
            serde_json::from_slice(&copy["RP/manifest.json"]).unwrap();
        assert_eq!(restored["dependencies"], rp["dependencies"]);
    }

    #[test]
    fn reordering_two_translations_preserves_the_authors_suffix() {
        let path = "texts/en_US.lang";
        let mut files = ArchiveFiles::from([(
            path.to_owned(),
            b"pack.name=Town\npack.name =Town [dev]\n".to_vec(),
        )]);
        let changed = crate::brand_files(&mut files, "dev");
        assert_eq!(
            files[path],
            b"pack.name=Town [dev]\npack.name =Town [dev]\n"
        );
        files.insert(
            path.into(),
            b"pack.name =Town [dev]\npack.name=Town [dev]\n".to_vec(),
        );
        crate::brand::unbrand_template(&mut files, "dev", &changed);
        assert_eq!(files[path], b"pack.name =Town [dev]\npack.name=Town\n");
    }

    #[test]
    fn a_prepended_dependency_does_not_consume_the_authored_version() {
        let mut files = packs(b"", true);
        let bp: serde_json::Value = serde_json::from_slice(&files["BP/manifest.json"]).unwrap();
        let path = "RP/manifest.json";
        let mut rp: serde_json::Value = serde_json::from_slice(&files[path]).unwrap();
        rp["dependencies"] = serde_json::json!([{"name":"existing","uuid":bp["header"]["uuid"]}]);
        files.insert(path.into(), serde_json::to_vec(&rp).unwrap());
        let reserved = reserve_files(&files, "local", None, None).unwrap();
        let mut copy =
            super::finalize(files, &reserved.allocation, Some(WorldReceipt::default())).unwrap();
        let mut edited: serde_json::Value = serde_json::from_slice(&copy[path]).unwrap();
        let mut new = edited["dependencies"][0].clone();
        new["name"] = "new".into();
        edited["dependencies"]
            .as_array_mut()
            .unwrap()
            .insert(0, new);
        copy.insert(path.into(), serde_json::to_vec(&edited).unwrap());
        prepare_world_copy(&mut copy).unwrap();
        let restored: serde_json::Value = serde_json::from_slice(&copy[path]).unwrap();
        assert_eq!(
            restored["dependencies"][0]["version"],
            bp["header"]["version"]
        );
        assert_eq!(restored["dependencies"][1], rp["dependencies"][0]);
    }

    fn previous_build_reference() -> (ArchiveFiles, serde_json::Value) {
        let mut files = packs(b"", true);
        let bp: serde_json::Value = serde_json::from_slice(&files["BP/manifest.json"]).unwrap();
        let previous = reserve_files(&files, "local", None, Some([2, 0, 1])).unwrap();
        let id = crate::export_identity::channel_uuid(
            bp["header"]["uuid"].as_str().unwrap(),
            &previous.allocation.identity.channel,
        )
        .unwrap()
        .to_ascii_uppercase();
        let mut rp: serde_json::Value = serde_json::from_slice(&files["RP/manifest.json"]).unwrap();
        rp["dependencies"] = serde_json::json!([{"uuid":id,"version":[2,0,1]}]);
        files.insert("RP/manifest.json".into(), serde_json::to_vec(&rp).unwrap());
        let references = serde_json::json!([{"pack_id":id,"version":[2,0,1]}]);
        files.insert(
            "world_behavior_packs.json".into(),
            serde_json::to_vec(&references).unwrap(),
        );
        let reserved = reserve_files(&files, "local", Some(&previous.ledger), None).unwrap();
        let copy =
            super::finalize(files, &reserved.allocation, Some(WorldReceipt::default())).unwrap();
        (copy, references)
    }

    #[test]
    fn editing_the_version_spelling_preserves_an_external_dependency() {
        let (mut copy, refs) = previous_build_reference();
        let path = "RP/manifest.json";
        let mut rp: serde_json::Value = serde_json::from_slice(&copy[path]).unwrap();
        rp["dependencies"][0]["version"] = "2.0.1".into();
        copy.insert(path.into(), serde_json::to_vec(&rp).unwrap());
        prepare_world_copy(&mut copy).unwrap();
        let restored: serde_json::Value = serde_json::from_slice(&copy[path]).unwrap();
        assert_eq!(restored["dependencies"][0]["uuid"], refs[0]["pack_id"]);
        assert_eq!(restored["dependencies"][0]["version"], "2.0.1");
    }

    #[test]
    fn a_world_activation_on_an_earlier_build_stays_external() {
        let (mut copy, refs) = previous_build_reference();
        prepare_world_copy(&mut copy).unwrap();
        let restored: serde_json::Value =
            serde_json::from_slice(&copy["world_behavior_packs.json"]).unwrap();
        assert_eq!(restored, refs);
    }

    #[test]
    fn adding_a_comment_after_the_bom_keeps_the_same_translation() {
        let path = "texts/en_US.lang";
        let mut files = ArchiveFiles::from([(
            path.to_owned(),
            "\u{feff}pack.name=Town\n".as_bytes().to_vec(),
        )]);
        let changed = crate::brand_files(&mut files, "dev");
        assert_eq!(files[path], "\u{feff}pack.name=Town [dev]\n".as_bytes());
        files.insert(
            path.into(),
            "\u{feff}# new comment\npack.name=Town [dev]\n"
                .as_bytes()
                .to_vec(),
        );
        crate::brand::unbrand_template(&mut files, "dev", &changed);
        assert_eq!(
            files[path],
            "\u{feff}# new comment\npack.name=Town\n".as_bytes()
        );
    }

    #[test]
    fn versionless_references_follow_the_returned_pack() {
        let mut files = packs(b"", true);
        let activation = "world_behavior_packs.json";
        let source: serde_json::Value = serde_json::from_slice(&files["BP/manifest.json"]).unwrap();
        files.insert(
            activation.into(),
            serde_json::to_vec(
                &serde_json::json!([{"pack_id":source["header"]["uuid"],"version":[1,0,0]}]),
            )
            .unwrap(),
        );
        let reserved = reserve_files(&files, "local", None, None).unwrap();
        let mut copy =
            super::finalize(files, &reserved.allocation, Some(WorldReceipt::default())).unwrap();
        let mut refs: serde_json::Value = serde_json::from_slice(&copy[activation]).unwrap();
        refs[0].as_object_mut().unwrap().remove("version");
        copy.insert(activation.into(), serde_json::to_vec(&refs).unwrap());
        let path = "RP/manifest.json";
        let mut rp: serde_json::Value = serde_json::from_slice(&copy[path]).unwrap();
        rp["dependencies"] = serde_json::json!([{"uuid":refs[0]["pack_id"]}]);
        copy.insert(path.into(), serde_json::to_vec(&rp).unwrap());
        prepare_world_copy(&mut copy).unwrap();
        let rp: serde_json::Value = serde_json::from_slice(&copy[path]).unwrap();
        let refs: serde_json::Value = serde_json::from_slice(&copy[activation]).unwrap();
        for (entry, field) in [(&rp["dependencies"][0], "uuid"), (&refs[0], "pack_id")] {
            assert_eq!(entry[field], source["header"]["uuid"]);
            assert_eq!(entry["version"], source["header"]["version"]);
        }
    }

    #[test]
    fn a_restored_world_copy_has_the_fields_its_author_wrote() {
        let mut manifests = [
            serde_json::json!({
                "format_version": 2,
                "header": { "uuid": "11111111-1111-4111-8111-111111111111", "version": [1, 0, 0] },
                "modules": [{ "type": "data", "uuid": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }],
            }),
            serde_json::json!({
                "format_version": 2,
                "header": { "uuid": "22222222-2222-4222-8222-222222222222", "version": [1, 0, 0] },
                "modules": [{
                    "type": "resources",
                    "uuid": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                    "version": [1, 0, 0],
                }],
                "dependencies": [
                    { "uuid": "11111111-1111-4111-8111-111111111111", "version": "1.0.0", "name": "first" },
                    { "uuid": "11111111-1111-4111-8111-111111111111", "name":"second" },
                ],
            }),
        ];
        let paths = ["BP/manifest.json", "RP/manifest.json"];
        let files: ArchiveFiles = std::iter::zip(paths, &manifests)
            .map(|(path, manifest)| (path.into(), serde_json::to_vec(manifest).unwrap()))
            .collect();
        let reserved = reserve_files(&files, "local", None, None).unwrap();
        let exported =
            super::finalize(files, &reserved.allocation, Some(WorldReceipt::default())).unwrap();

        let read = |files: &ArchiveFiles| {
            paths.map(|path| serde_json::from_slice::<serde_json::Value>(&files[path]).unwrap())
        };
        let mut copy = exported.clone();
        prepare_world_copy(&mut copy).unwrap();
        assert_eq!(read(&copy), manifests);

        let mut copy = exported.clone();
        let mut edited = read(&copy)[1].clone();
        edited["dependencies"].as_array_mut().unwrap().reverse();
        copy.insert(paths[1].into(), serde_json::to_vec(&edited).unwrap());
        prepare_world_copy(&mut copy).unwrap();
        let mut restored = read(&copy);
        restored[1]["dependencies"]
            .as_array_mut()
            .unwrap()
            .reverse();
        assert_eq!(restored, manifests);

        // Edited since the export: a manifest that lost its modules gets none.
        let mut copy = exported;
        let mut edited = read(&copy)[0].clone();
        edited.as_object_mut().unwrap().remove("modules");
        copy.insert(paths[0].into(), serde_json::to_vec(&edited).unwrap());
        prepare_world_copy(&mut copy).unwrap();
        manifests[0].as_object_mut().unwrap().remove("modules");
        assert_eq!(read(&copy), manifests);
    }

    #[test]
    fn a_copy_without_a_receipt_holds_the_same_entries() {
        let source = archive([1, 0, 0]);
        let reserved = reserve(&source, "local", None, None).unwrap();
        let files = archive_files(&source).unwrap();
        let published = super::finalize(files.clone(), &reserved.allocation, None).unwrap();
        assert!(published.keys().eq(files.keys()));
        assert_ne!(published["BP/manifest.json"], files["BP/manifest.json"]);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn concurrent_native_process_handles_share_durable_authority_and_burn_admitted_versions() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("authority.json");
        let threads: Vec<_> = (0..12)
            .map(|index| {
                let path = path.clone();
                std::thread::spawn(move || reserve_native(&path, &packs(&[index], false)).unwrap())
            })
            .collect();
        let mut allocations: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        allocations.sort_by_key(|a| a.sequence);
        assert_eq!(
            allocations
                .iter()
                .map(|a| a.identity.version[2])
                .collect::<Vec<_>>(),
            (1..=12).collect::<Vec<_>>()
        );
        assert!(allocations
            .iter()
            .all(|a| a.authority == allocations[0].authority));
        // A cancelled/failed delivery is never rolled back: the next export skips it.
        let files = packs(b"next", false);
        assert_eq!(reserve_native(&path, &files).unwrap().sequence, 13);
        std::fs::write(&path, b"corrupt").unwrap();
        assert!(reserve_native(&path, &files).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"corrupt");
    }
}

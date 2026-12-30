//! Where built packs go: `target` entries and their resolution on one machine.

use salp_syntax::{CollectSorted as _, Order as _};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{canonical_path_str, normalize_pack_path};
use salp_json::{JsonDocument, JsonNode};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::config::{BuildMode, ProjectConfig};
use crate::naming::{source_folder, PackNaming};
use crate::output::find_pack_id;
use crate::profile::{Profile, ProfileError};

/// Project folder used when `target` is unset or a named target is not
/// available on this machine.
pub const FALLBACK_TARGET: &str = "target/packs";

/// Project folder the `device` target builds into; the desktop app and
/// `salp dev` export what it holds for phones and tablets.
pub const DEVICE_TARGET: &str = "target/device";

/// A target that each machine resolves to its own folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum TargetName {
    /// Release Minecraft's `com.mojang`.
    Minecraft,
    /// Minecraft Preview's `com.mojang`.
    MinecraftPreview,
    /// The project's Salp-managed Dedicated Server instance.
    Server,
    /// Phones and tablets: builds go to [`DEVICE_TARGET`] and are offered on
    /// the device page, which a QR code opens.
    Device,
}

impl TargetName {
    pub const ALL: [Self; 4] = [
        Self::Minecraft,
        Self::MinecraftPreview,
        Self::Server,
        Self::Device,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Minecraft => "minecraft",
            Self::MinecraftPreview => "minecraftPreview",
            Self::Server => "server",
            Self::Device => "device",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|target| target.as_str() == name)
    }
}

impl Serialize for TargetName {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl fmt::Display for TargetName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One `target` entry.
///
/// A string is a [`TargetName`] when it matches one, else a project-relative or
/// absolute folder; write `./minecraft` for a folder of that name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TargetEntry {
    Named(TargetName),
    Path(String),
    /// Folder per pack id; packs it omits are not published to this entry.
    PerPack(BTreeMap<String, String>),
}

impl TargetEntry {
    /// Parse a CLI or protocol target string.
    pub fn parse(text: &str) -> Self {
        match TargetName::parse(text) {
            Some(name) => Self::Named(name),
            None => Self::Path(text.to_owned()),
        }
    }
}

impl Serialize for TargetEntry {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Named(name) => serializer.serialize_str(name.as_str()),
            Self::Path(path) => serializer.serialize_str(path),
            Self::PerPack(map) => map.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for TargetEntry {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            Text(String),
            PerPack(BTreeMap<String, String>),
        }
        Ok(match Raw::deserialize(deserializer)? {
            Raw::Text(text) => Self::parse(&text),
            Raw::PerPack(map) => Self::PerPack(map),
        })
    }
}

/// `target`: one entry or a list.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TargetList(pub Vec<TargetEntry>);

impl Serialize for TargetList {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0.as_slice() {
            [single] => single.serialize(serializer),
            entries => entries.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for TargetList {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            Many(Vec<TargetEntry>),
            One(TargetEntry),
        }
        Ok(match Raw::deserialize(deserializer)? {
            Raw::Many(entries) => Self(entries),
            Raw::One(entry) => Self(vec![entry]),
        })
    }
}

/// Permission to replace a pack Salp didn't write: `pack`, `pack@destination`,
/// `*` for every pack, or `*@destination`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverwriteRule {
    /// Pack id; every pack when unset.
    pub pack: Option<String>,
    /// Destination id (`project`, `minecraft`, …); every destination when unset.
    pub destination: Option<String>,
}

impl OverwriteRule {
    /// Replace any pack in any destination.
    pub const ANY: Self = Self {
        pack: None,
        destination: None,
    };

    pub fn parse(text: &str) -> Self {
        let (pack, destination) = match text.split_once('@') {
            Some((pack, destination)) => (pack, Some(destination)),
            None => (text, None),
        };
        // Only an explicit `*` means every pack or destination; an empty part
        // (an unset shell variable, say) names nothing and allows nothing.
        let named = |part: &str| (part != "*").then(|| part.trim().to_owned());
        Self {
            pack: named(pack),
            // The folder is part of the ID. Trimming its suffix can authorize
            // a different folder whose name has no trailing spaces.
            destination: destination.and_then(|id| {
                if id.trim_start().starts_with("project:") {
                    Some(id.trim_start().to_owned())
                } else {
                    named(id)
                }
            }),
        }
    }

    pub fn allows(&self, pack: &str, destination: &str) -> bool {
        self.pack
            .as_deref()
            .is_none_or(|wanted| !wanted.is_empty() && wanted == pack)
            && self
                .destination
                .as_deref()
                .is_none_or(|wanted| !wanted.is_empty() && wanted == destination)
    }
}

impl fmt::Display for OverwriteRule {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.pack.as_deref().unwrap_or("*"))?;
        if let Some(destination) = &self.destination {
            write!(f, "@{destination}")?;
        }
        Ok(())
    }
}

/// What a pack is, from its manifest modules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PackKind {
    Behavior,
    Resource,
    Skin,
    WorldTemplate,
    Unknown,
}

impl PackKind {
    /// Guess from the conventional `packs` keys until the manifest is read.
    pub fn from_pack_id(id: &str) -> Self {
        match id {
            "behaviorPack" => Self::Behavior,
            "resourcePack" => Self::Resource,
            "skinPack" => Self::Skin,
            "worldTemplate" => Self::WorldTemplate,
            _ => Self::Unknown,
        }
    }

    /// Kind declared by a `manifest.json`'s first recognised module. Reads
    /// manifests the way the game does: comments and trailing commas pass.
    pub fn from_manifest(text: &str) -> Self {
        read_manifest(text).0
    }

    fn from_modules(modules: Option<salp_json::JsonArray<'_>>) -> Self {
        for module in modules.into_iter().flat_map(|modules| modules.iter()) {
            let kind = module
                .as_object()
                .and_then(|module| module.get("type"))
                .and_then(JsonNode::as_str);
            match kind {
                Some("data" | "script" | "javascript" | "client_data") => return Self::Behavior,
                Some("resources") => return Self::Resource,
                Some("skin_pack") => return Self::Skin,
                Some("world_template") => return Self::WorldTemplate,
                _ => {}
            }
        }
        Self::Unknown
    }

    /// The kind as `[packType]` writes it.
    pub fn type_name(self) -> Option<&'static str> {
        match self {
            Self::Behavior => Some("behavior"),
            Self::Resource => Some("resource"),
            Self::Skin => Some("skin"),
            Self::WorldTemplate => Some("world"),
            Self::Unknown => None,
        }
    }

    /// Folder under `com.mojang` the game loads this kind from during development.
    pub fn development_folder(self) -> Option<&'static str> {
        match self {
            Self::Behavior => Some("development_behavior_packs"),
            Self::Resource => Some("development_resource_packs"),
            Self::Skin => Some("development_skin_packs"),
            Self::WorldTemplate | Self::Unknown => None,
        }
    }
}

/// A manifest's pack kind and lowercase header UUID.
fn read_manifest(text: &str) -> (PackKind, Option<String>) {
    let document = JsonDocument::parse(text.trim_start_matches('\u{feff}'));
    let manifest = document.root().and_then(JsonNode::as_object);
    let kind = PackKind::from_modules(
        manifest
            .and_then(|manifest| manifest.get("modules"))
            .and_then(JsonNode::as_array),
    );
    (kind, manifest.and_then(header_uuid))
}

fn header_uuid(manifest: salp_json::JsonObject<'_>) -> Option<String> {
    manifest
        .get("header")
        .and_then(JsonNode::as_object)
        .and_then(|header| header.get("uuid"))
        .and_then(JsonNode::as_str)
        .map(str::to_ascii_lowercase)
}

/// Lowercase header UUID of a `manifest.json`, read the way the game reads it.
pub fn manifest_uuid(bytes: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    let document = JsonDocument::parse(text.trim_start_matches('\u{feff}'));
    document
        .root()
        .and_then(JsonNode::as_object)
        .and_then(header_uuid)
}

/// How packs are arranged under a destination.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Layout {
    /// `<root>/<pack output path>`, the layout of project folders.
    Project { roots: ProjectRoots },
    /// `<root>/development_<kind>_packs/<folder>/…`, the layout of `com.mojang`
    /// and Dedicated Server instances.
    DevelopmentPacks { root: Utf8PathBuf },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectRoots {
    All(Utf8PathBuf),
    PerPack {
        root: Utf8PathBuf,
        packs: BTreeSet<String>,
    },
}

/// One resolved place built packs are published to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Destination {
    /// The target name, `project` for a single folder or `project:<root>` for several.
    pub id: String,
    pub layout: Layout,
    /// Set when a named target fell back to [`FALLBACK_TARGET`].
    pub fallback_for: Option<TargetName>,
    /// Packs here carry a channel identity instead of their authored one.
    pub identity: Option<ChannelIdentity>,
}

/// A destination whose packs get channel UUIDs and their own versions, such as
/// a Dedicated Server instance: its clients cache resource packs by UUID and
/// version, so a changed resource pack needs a newer version to download again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelIdentity {
    /// Channel label, such as `server`.
    pub label: String,
    /// The version history the channel allocates from.
    pub ledger: Utf8PathBuf,
    /// The allocation the destination's packs carry now.
    pub receipt: Utf8PathBuf,
}

impl Destination {
    /// One root per destination, including when a target maps packs to folders.
    pub fn root(&self) -> &Utf8Path {
        match &self.layout {
            Layout::Project {
                roots: ProjectRoots::All(root) | ProjectRoots::PerPack { root, .. },
            }
            | Layout::DevelopmentPacks { root } => root,
        }
    }

    fn same_folder(&self, other: &Self, ignore_case: bool) -> bool {
        match (&self.layout, &other.layout) {
            (Layout::Project { .. }, Layout::Project { .. }) if ignore_case => self
                .root()
                .as_str()
                .eq_ignore_ascii_case(other.root().as_str()),
            (Layout::Project { .. }, Layout::Project { .. }) => self.root() == other.root(),
            _ => self.layout == other.layout,
        }
    }

    fn insert_into(self, destinations: &mut Vec<Self>, ignore_case: bool) -> usize {
        let Some(index) = destinations
            .iter()
            .position(|other| self.same_folder(other, ignore_case))
        else {
            destinations.push(self);
            return destinations.len() - 1;
        };
        let known = &mut destinations[index];
        // One folder receives the union of the packs sent there. A named
        // device takes precedence over an ordinary folder in either order.
        if self.id == TargetName::Device.as_str() {
            *known = self;
        } else if let Layout::Project {
            roots: ProjectRoots::PerPack { packs, .. },
        } = &mut known.layout
        {
            match self.layout {
                Layout::Project {
                    roots:
                        ProjectRoots::PerPack {
                            packs: incoming, ..
                        },
                } => packs.extend(incoming),
                _ => *known = self,
            }
        }
        index
    }

    fn identify_folders(destinations: &mut [Self]) {
        let multiple = destinations
            .iter()
            .filter(|d| d.is_project_folder())
            .nth(1)
            .is_some();
        for dest in destinations.iter_mut().filter(|d| d.is_project_folder()) {
            if multiple {
                dest.id = dest.overwrite_id();
            } else if dest.id != "project" {
                dest.id = "project".into();
            }
        }
    }

    /// A retry must identify the approved folder even when it is the only one.
    pub fn overwrite_id(&self) -> String {
        if self.is_project_folder() {
            ["project:", self.root().as_str()].concat()
        } else {
            self.id.clone()
        }
    }

    fn is_project_folder(&self) -> bool {
        matches!(self.layout, Layout::Project { .. })
            && self.fallback_for.is_none()
            && self.id != TargetName::Device.as_str()
    }

    /// Whether a game loads packs from here: development-pack folders and the
    /// `device` folder. Their packs carry the profile's label, while a plain
    /// folder holds the packs as authored.
    fn takes_label(&self) -> bool {
        matches!(self.layout, Layout::DevelopmentPacks { .. })
            || self.id == TargetName::Device.as_str()
    }
}

/// A configured pack as published to every destination whose packs are labeled.
#[derive(Debug, Clone)]
pub struct BrandedPack {
    /// The pack's root in the project, empty for the project itself.
    pub root: String,
    /// Its folder in each of those destinations.
    pub folders: Vec<Utf8PathBuf>,
    /// One of them also has a [`ChannelIdentity`].
    pub has_identity: bool,
}

impl BrandedPack {
    /// The path of an output inside the pack, when `path` is one of a labeled copy.
    pub fn inside<'p>(&self, path: &'p str) -> Option<&'p str> {
        self.folders
            .iter()
            .find_map(|folder| path.strip_prefix(folder.as_str())?.strip_prefix('/'))
    }
}

/// A pack's manifest in a destination with a [`ChannelIdentity`].
#[derive(Debug, Clone)]
pub struct IdentityManifest<'a> {
    /// Index into [`OutputTargets::destinations`].
    pub destination: usize,
    pub identity: &'a ChannelIdentity,
    pub pack: String,
    /// The pack's source manifest, relative to the project.
    pub source: Utf8PathBuf,
    pub kind: PackKind,
    /// Where the manifest is published.
    pub manifest: Utf8PathBuf,
}

/// Resolves named targets to folders on this machine.
pub trait TargetResolver: Send + Sync {
    /// The `com.mojang` or server instance folder for `name`, if available.
    fn resolve(&self, name: TargetName) -> Option<Utf8PathBuf>;

    /// The channel identity packs published to `name` carry; authored when `None`.
    fn identity(&self, name: TargetName) -> Option<ChannelIdentity> {
        let _ = name;
        None
    }
}

/// Resolves no names, so every named target falls back.
pub struct NoTargetResolver;

impl TargetResolver for NoTargetResolver {
    fn resolve(&self, _: TargetName) -> Option<Utf8PathBuf> {
        None
    }
}

/// What a build publishes to, before pack kinds are known.
#[derive(Clone)]
pub struct TargetPlan {
    /// Empty publishes to [`FALLBACK_TARGET`].
    pub entries: Vec<TargetEntry>,
    pub pack_folder: Option<PackNaming>,
    /// The label on packs that go straight into a game.
    pub label: Option<String>,
    pub resolver: std::sync::Arc<dyn TargetResolver>,
}

impl Default for TargetPlan {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
            pack_folder: None,
            label: None,
            resolver: std::sync::Arc::new(NoTargetResolver),
        }
    }
}

impl fmt::Debug for TargetPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TargetPlan")
            .field("entries", &self.entries)
            .field("pack_folder", &self.pack_folder)
            .field("label", &self.label)
            .finish_non_exhaustive()
    }
}

impl TargetPlan {
    /// Publish only to one folder.
    pub fn folder(path: impl Into<String>) -> Self {
        Self {
            entries: vec![TargetEntry::Path(path.into())],
            ..Self::default()
        }
    }

    /// Where `profile` publishes a build made in `mode`.
    pub fn for_profile(
        profile: &Profile,
        mode: BuildMode,
        resolver: std::sync::Arc<dyn TargetResolver>,
    ) -> Result<Self, ProfileError> {
        Ok(Self {
            entries: profile.target.clone(),
            pack_folder: profile.pack_naming(),
            label: profile.pack_label(None, mode)?,
            resolver,
        })
    }

    /// Resolve with pack kinds from `read`, which returns a source file's bytes.
    /// Manifests are only read when a destination routes packs by kind.
    pub fn resolve<'a>(
        &self,
        config: &ProjectConfig,
        read: impl Fn(&Utf8Path) -> Option<&'a [u8]>,
    ) -> OutputTargets {
        let mut targets = OutputTargets::resolve(
            config,
            &self.entries,
            self.pack_folder.as_ref(),
            self.resolver.as_ref(),
            &BTreeMap::new(),
        );
        if targets.needs_pack_kinds() {
            targets.read_pack_kinds(config, read);
        }
        // Kept only where it applies, so it changes no other build's cache keys.
        targets.label = self
            .label
            .clone()
            .filter(|_| targets.destinations.iter().any(Destination::takes_label));
        targets
    }
}

/// Every destination of one build, resolved for this machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutputTargets {
    /// A destination overlaps another destination's pack, so reports need
    /// the pack route in addition to the longest matching destination.
    overlapping_packs: bool,
    destinations: Vec<Destination>,
    /// Pack id → kind and output folder name under development layouts.
    packs: BTreeMap<String, PackRoute>,
    pack_folder: Option<PackNaming>,
    /// The label on packs in destinations that take one.
    label: Option<String>,
    /// Every named target this machine lacks, including ones whose fallback
    /// folder another destination already publishes to.
    missing: Vec<TargetName>,
}

/// Publishes to [`FALLBACK_TARGET`] with no packs known.
impl Default for OutputTargets {
    fn default() -> Self {
        Self {
            overlapping_packs: false,
            destinations: vec![Destination {
                id: "project".into(),
                layout: Layout::Project {
                    roots: ProjectRoots::All(Utf8PathBuf::from(FALLBACK_TARGET)),
                },
                fallback_for: None,
                identity: None,
            }],
            packs: BTreeMap::new(),
            pack_folder: None,
            label: None,
            missing: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PackRoute {
    kind: PackKind,
    /// Order for this pack when per-pack entries can share a destination.
    order: Vec<usize>,
    /// Original folder for project destinations without a rename.
    source: String,
    /// Folder under `development_*_packs`.
    folder: String,
    /// Folder `packFolder` gives the pack in project targets.
    named: Option<String>,
    /// Authored header UUID, read with the kind.
    uuid: Option<String>,
}

impl OutputTargets {
    /// Resolve a profile's targets, or `entries` when they override it. Pack
    /// kinds missing from `kinds` are guessed from their ids.
    pub fn for_profile(
        config: &ProjectConfig,
        profile: &Profile,
        entries: Option<&[TargetEntry]>,
        resolver: &dyn TargetResolver,
        kinds: &BTreeMap<String, PackKind>,
    ) -> Self {
        Self::resolve(
            config,
            entries.unwrap_or(&profile.target),
            profile.pack_naming().as_ref(),
            resolver,
            kinds,
        )
    }

    pub fn resolve(
        config: &ProjectConfig,
        entries: &[TargetEntry],
        pack_folder: Option<&PackNaming>,
        resolver: &dyn TargetResolver,
        kinds: &BTreeMap<String, PackKind>,
    ) -> Self {
        let fallback = || Layout::Project {
            roots: ProjectRoots::All(Utf8PathBuf::from(FALLBACK_TARGET)),
        };
        let mut destinations: Vec<Destination> = Vec::new();
        let mut missing = Vec::new();
        let per_pack = entries
            .iter()
            .any(|entry| matches!(entry, TargetEntry::PerPack(_)));
        let mut packs: BTreeMap<_, _> = config
            .packs
            .iter()
            .map(|(id, root)| {
                let kind = kinds
                    .get(id)
                    .copied()
                    .unwrap_or_else(|| PackKind::from_pack_id(id));
                let (folder, named) = pack_folders(config, root, kind, pack_folder);
                (
                    id.clone(),
                    PackRoute {
                        kind,
                        order: Vec::new(),
                        source: if named.is_none() {
                            normalize_pack_path(root)
                        } else {
                            String::new()
                        },
                        folder,
                        named,
                        uuid: None,
                    },
                )
            })
            .into_map();
        let mut push = |destination: Destination| {
            let only = match &destination.layout {
                Layout::Project {
                    roots: ProjectRoots::PerPack { packs, .. },
                } => packs.first().cloned(),
                _ => None,
            };
            let at = destination.insert_into(&mut destinations, false);
            if per_pack {
                let append = |route: &mut PackRoute| {
                    if !route.order.contains(&at) {
                        route.order.push(at);
                    }
                };
                if let Some(id) = only {
                    if let Some(route) = packs.get_mut(&id) {
                        append(route);
                    }
                } else {
                    packs.values_mut().for_each(append);
                }
            }
        };
        for entry in entries {
            match entry {
                // The same project folder on every machine.
                TargetEntry::Named(TargetName::Device) => push(Destination {
                    id: TargetName::Device.as_str().into(),
                    layout: Layout::Project {
                        roots: ProjectRoots::All(Utf8PathBuf::from(DEVICE_TARGET)),
                    },
                    fallback_for: None,
                    identity: None,
                }),
                TargetEntry::Named(name) => match resolver.resolve(*name) {
                    Some(root) => push(Destination {
                        id: name.as_str().into(),
                        layout: Layout::DevelopmentPacks { root },
                        fallback_for: None,
                        identity: resolver.identity(*name),
                    }),
                    None => {
                        if !missing.contains(name) {
                            missing.push(*name);
                        }
                        push(Destination {
                            id: name.as_str().into(),
                            layout: fallback(),
                            fallback_for: Some(*name),
                            identity: None,
                        });
                    }
                },
                TargetEntry::Path(path) => push(Destination {
                    id: String::new(), // assigned once equivalent folders have been merged
                    layout: Layout::Project {
                        roots: ProjectRoots::All(target_path(path)),
                    },
                    fallback_for: None,
                    identity: None,
                }),
                TargetEntry::PerPack(map) => {
                    for (id, path) in map {
                        push(Destination {
                            id: String::new(), // assigned once equivalent folders have been merged
                            layout: Layout::Project {
                                roots: ProjectRoots::PerPack {
                                    root: target_path(path),
                                    packs: BTreeSet::from([id.clone()]),
                                },
                            },
                            fallback_for: None,
                            identity: None,
                        });
                    }
                }
            }
        }
        Destination::identify_folders(&mut destinations);
        if entries.is_empty() {
            destinations.push(Destination {
                id: "project".into(),
                layout: fallback(),
                fallback_for: None,
                identity: None,
            });
        }
        let mut targets = Self {
            overlapping_packs: false,
            destinations,
            packs,
            pack_folder: pack_folder.cloned(),
            label: None,
            missing,
        };
        targets.overlapping_packs = targets.has_overlapping_packs();
        targets
    }

    fn has_overlapping_packs(&self) -> bool {
        self.destinations.iter().any(|outer| {
            let root = outer.root().as_str();
            self.destinations.iter().any(|inner| {
                let nested = inner.root().as_str();
                if root.len() >= nested.len() || !salp_fs::is_within(nested, root) {
                    return false;
                }
                let suffix = nested[root.len()..].trim_start_matches('/');
                self.packs.values().any(|route| {
                    let folder = route.named.as_deref().unwrap_or(&route.source);
                    salp_fs::is_within(suffix, folder) || salp_fs::is_within(folder, suffix)
                })
            })
        })
    }

    pub fn destinations(&self) -> &[Destination] {
        &self.destinations
    }

    /// Whether placing or naming packs needs each one's kind.
    fn needs_pack_kinds(&self) -> bool {
        self.pack_folder.as_ref().is_some_and(PackNaming::uses_kind)
            || self
                .destinations
                .iter()
                .any(|destination| matches!(destination.layout, Layout::DevelopmentPacks { .. }))
    }

    /// Whether a change to this source can affect pack placement or ownership.
    pub fn reads_manifest(&self, config: &ProjectConfig, path: &Utf8Path) -> bool {
        path.file_name() == Some("manifest.json")
            && self.needs_pack_kinds()
            && config
                .packs
                .values()
                .any(|root| pack_manifest(root) == path)
    }

    /// Replace guessed pack kinds with the kinds their manifests declare.
    pub fn read_pack_kinds<'a>(
        &mut self,
        config: &ProjectConfig,
        read: impl Fn(&Utf8Path) -> Option<&'a [u8]>,
    ) {
        for (id, route) in &mut self.packs {
            let Some(root) = config.packs.get(id) else {
                continue;
            };
            let Some((kind, uuid)) = read(&pack_manifest(root))
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .map(read_manifest)
            else {
                continue;
            };
            if kind != PackKind::Unknown {
                route.kind = kind;
                (route.folder, route.named) =
                    pack_folders(config, root, kind, self.pack_folder.as_ref());
            }
            route.uuid = uuid;
        }
        self.overlapping_packs = self.has_overlapping_packs();
    }

    /// Named targets that fell back to [`FALLBACK_TARGET`] on this machine.
    pub fn fallbacks(&self) -> impl Iterator<Item = TargetName> + '_ {
        self.missing.iter().copied()
    }

    /// Kind of a configured pack.
    pub fn pack_kind(&self, pack_id: &str) -> Option<PackKind> {
        self.packs.get(pack_id).map(|route| route.kind)
    }

    /// Authored header UUID of a pack, known once manifests were read for a
    /// development layout.
    pub fn pack_uuid(&self, pack_id: &str) -> Option<&str> {
        self.packs.get(pack_id)?.uuid.as_deref()
    }

    /// Every path a pack-relative output is published to, one per destination
    /// that takes its pack, in destination order.
    pub fn resolve_all(&self, config: &ProjectConfig, relative: &Utf8Path) -> Vec<Utf8PathBuf> {
        let mut paths = Vec::with_capacity(self.destinations.len());
        self.for_each_path(config, relative, |path| paths.push(path));
        paths
    }

    /// [`Self::resolve_all`] without collecting, for per-module hot paths.
    pub fn for_each_path(
        &self,
        config: &ProjectConfig,
        relative: &Utf8Path,
        mut each: impl FnMut(Utf8PathBuf),
    ) {
        self.for_each_destination_path(config, relative, |_, path| each(path));
    }

    /// Each destination that takes `relative`, with its path there.
    pub fn for_each_destination_path<'s>(
        &'s self,
        config: &ProjectConfig,
        relative: &Utf8Path,
        mut each: impl FnMut(&'s Destination, Utf8PathBuf),
    ) {
        let pack_id = find_pack_id(config, relative);
        for destination in self.ordered_destinations(pack_id) {
            if let Some(path) = self.resolve_in(destination, config, pack_id, relative) {
                each(destination, path);
            }
        }
    }

    /// The first destination's path for an output, if any destination takes it.
    pub fn resolve_primary(
        &self,
        config: &ProjectConfig,
        relative: &Utf8Path,
    ) -> Option<Utf8PathBuf> {
        let pack_id = find_pack_id(config, relative);
        self.ordered_destinations(pack_id)
            .find_map(|destination| self.resolve_in(destination, config, pack_id, relative))
    }

    fn ordered_destinations(&self, pack: Option<&str>) -> impl Iterator<Item = &Destination> {
        let order = pack
            .filter(|_| self.destinations.len() > 1)
            .and_then(|id| self.packs.get(id))
            .map(|route| route.order.as_slice())
            .filter(|order| !order.is_empty());
        (0..order.map_or(self.destinations.len(), <[usize]>::len))
            .map(move |i| &self.destinations[order.map_or(i, |order| order[i])])
    }

    /// Where `destination` puts `relative`, a file of the pack `pack_id` or of
    /// none.
    fn resolve_in(
        &self,
        destination: &Destination,
        config: &ProjectConfig,
        pack_id: Option<&str>,
        relative: &Utf8Path,
    ) -> Option<Utf8PathBuf> {
        match &destination.layout {
            Layout::Project { roots } => {
                let root = match roots {
                    ProjectRoots::All(root) => root,
                    ProjectRoots::PerPack { root, packs } => {
                        if !packs.contains(pack_id?) {
                            return None;
                        }
                        root
                    }
                };
                // Called for every output: borrow the relative path when no
                // rewrite is needed.
                let relative = canonical_path_str(relative.as_str());
                let named = pack_id.and_then(|pack_id| {
                    let route = self.packs.get(pack_id)?;
                    let rest = strip_pack_root(&relative, config.packs.get(pack_id)?)?;
                    Some((route.named.as_deref()?, rest))
                });
                if let Some((folder, rest)) = named {
                    let mut out = Utf8PathBuf::with_capacity(
                        root.as_str().len() + folder.len() + rest.len() + 2,
                    );
                    out.push(root);
                    out.push(folder);
                    if !rest.is_empty() {
                        out.push(rest);
                    }
                    return Some(out);
                }
                let mut out = Utf8PathBuf::with_capacity(root.as_str().len() + 1 + relative.len());
                out.push(root);
                out.push(&*relative);
                Some(out)
            }
            Layout::DevelopmentPacks { root } => {
                let pack_id = pack_id?;
                let route = self.packs.get(pack_id)?;
                let kind_folder = route.kind.development_folder()?;
                let pack_root = config.packs.get(pack_id)?;
                let relative = canonical_path_str(relative.as_str());
                let rest = strip_pack_root(&relative, pack_root)?;
                let mut out = Utf8PathBuf::with_capacity(
                    root.as_str().len() + kind_folder.len() + route.folder.len() + rest.len() + 3,
                );
                out.push(root);
                out.push(kind_folder);
                out.push(&route.folder);
                if !rest.is_empty() {
                    out.push(rest);
                }
                Some(out)
            }
        }
    }

    /// Folders a destination may prune: project roots, and only this project's
    /// pack folders under development layouts.
    pub fn owned_roots(&self) -> Vec<Utf8PathBuf> {
        let mut roots = Vec::new();
        for destination in &self.destinations {
            match &destination.layout {
                Layout::Project {
                    roots: ProjectRoots::All(root) | ProjectRoots::PerPack { root, .. },
                } => roots.push(root.clone()),
                Layout::DevelopmentPacks { root } => {
                    for route in self.packs.values() {
                        if let Some(kind_folder) = route.kind.development_folder() {
                            roots.push(root.join(kind_folder).join(&route.folder));
                        }
                    }
                }
            }
        }
        roots.order();
        roots.dedup();
        roots
    }

    /// Absolute folders outputs are written under, for filesystems that only
    /// accept listed absolute roots.
    pub fn absolute_roots(&self) -> Vec<Utf8PathBuf> {
        self.owned_roots()
            .into_iter()
            .filter(|root| root.is_absolute())
            .collect()
    }

    /// Folders an output filesystem must accept writes under, whatever kind
    /// each pack turns out to be.
    pub fn emit_roots(&self) -> Vec<Utf8PathBuf> {
        let mut roots = Vec::new();
        for destination in &self.destinations {
            match &destination.layout {
                Layout::Project {
                    roots: ProjectRoots::All(root) | ProjectRoots::PerPack { root, .. },
                } => roots.push(root.clone()),
                Layout::DevelopmentPacks { root } => roots.extend(
                    [PackKind::Behavior, PackKind::Resource, PackKind::Skin]
                        .into_iter()
                        .filter_map(PackKind::development_folder)
                        .map(|folder| root.join(folder)),
                ),
            }
        }
        roots.order();
        roots.dedup();
        roots
    }

    /// The folder a project layout assigns to a pack, even if a particular
    /// destination no longer receives it and can only prune its old outputs.
    pub fn project_pack_folder(&self, pack: &str) -> Option<&str> {
        let route = self.packs.get(pack)?;
        Some(route.named.as_deref().unwrap_or(&route.source))
    }

    fn routes_path(&self, destination: &Destination, path: &Utf8Path) -> bool {
        let Layout::Project { roots } = &destination.layout else {
            return true;
        };
        let root = destination.root();
        let relative = match path.as_str().strip_prefix(root.as_str()) {
            Some(suffix) => suffix.strip_prefix('/').unwrap_or(suffix),
            None => match path.strip_prefix(root) {
                Ok(path) => path.as_str(),
                Err(_) => return false,
            },
        };
        self.packs.iter().any(|(id, route)| {
            if matches!(roots, ProjectRoots::PerPack { packs, .. } if !packs.contains(id)) {
                return false;
            }
            let folder = route.named.as_deref().unwrap_or(&route.source);
            salp_fs::is_within(relative, folder) || folder == "."
        })
    }

    /// Prefer the most specific matching pack route. For files outside packs
    /// and removals from former routes fall back to the deepest containing root.
    pub fn destination_of(&self, path: &Utf8Path) -> Option<usize> {
        let normalized;
        let path = if path.as_str().contains('\\') {
            normalized = salp_fs::normalize_slashes(path.as_str());
            Utf8Path::new(&normalized)
        } else {
            path
        };
        let mut best: Option<usize> = None;
        for (index, destination) in self.destinations.iter().enumerate() {
            let root = destination.root();
            if !salp_fs::is_within(path.as_str(), root.as_str()) && !path.starts_with(root) {
                continue;
            }
            if let Some(previous) = best {
                // Only overlapping roots need the pack check.
                let current = &self.destinations[previous];
                let (outer, inner) = if root.as_str().len() > current.root().as_str().len() {
                    (previous, index)
                } else {
                    (index, previous)
                };
                best = Some(
                    if !self.overlapping_packs
                        || self.routes_path(&self.destinations[inner], path)
                        || !self.routes_path(&self.destinations[outer], path)
                    {
                        inner
                    } else {
                        outer
                    },
                );
                continue;
            }
            best = Some(index);
        }
        best
    }

    /// Check the output volume only if two spellings could name the same folder.
    pub async fn for_output(
        mut self,
        fs: &dyn salp_fs::ProjectFs,
    ) -> Result<Self, salp_fs::FsError> {
        let mut aliases = Vec::new();
        for (i, dest) in self.destinations.iter().enumerate() {
            if let Some(prior) = self.destinations[..i]
                .iter()
                .find(|prior| prior.same_folder(dest, true))
            {
                if fs.same_output_folder(prior.root(), dest.root()).await? {
                    aliases.push(i);
                }
            }
        }
        if !aliases.is_empty() {
            self.combine_case_aliases(&aliases);
        }
        Ok(self)
    }

    fn combine_case_aliases(&mut self, aliases: &[usize]) {
        let mut remap = Vec::new();
        for (index, dest) in std::mem::take(&mut self.destinations)
            .into_iter()
            .enumerate()
        {
            remap.push(dest.insert_into(&mut self.destinations, aliases.contains(&index)));
        }
        for route in self.packs.values_mut() {
            let mut seen = BTreeSet::new();
            for index in &mut route.order {
                *index = remap[*index];
            }
            route.order.retain(|i| seen.insert(*i));
        }
        Destination::identify_folders(&mut self.destinations);
    }

    /// The label on packs that go straight into a game, if this build puts one there.
    pub fn label(&self) -> Option<&str> {
        self.label.as_deref()
    }

    /// Each pack with labeled copies; empty for a build without a label.
    pub fn branded_packs(&self, config: &ProjectConfig) -> Vec<BrandedPack> {
        if self.label.is_none() {
            return Vec::new();
        }
        config
            .packs
            .iter()
            .filter_map(|(id, root)| {
                let source = pack_manifest(root);
                let mut has_identity = false;
                let folders = self
                    .destinations
                    .iter()
                    .filter(|destination| destination.takes_label())
                    .filter_map(|destination| {
                        let manifest = self.resolve_in(destination, config, Some(id), &source)?;
                        has_identity |= destination.identity.is_some();
                        let folder = canonical_path_str(manifest.parent()?.as_str());
                        Some(Utf8PathBuf::from(folder.into_owned()))
                    })
                    .collect::<Vec<_>>();
                let root = canonical_path_str(source.parent()?.as_str()).into_owned();
                (!folders.is_empty()).then_some(BrandedPack {
                    root,
                    folders,
                    has_identity,
                })
            })
            .collect()
    }

    /// Each pack's manifest in each destination with a channel identity.
    pub fn identity_manifests(&self, config: &ProjectConfig) -> Vec<IdentityManifest<'_>> {
        let mut manifests = Vec::new();
        for (index, destination) in self.destinations.iter().enumerate() {
            let Some(identity) = &destination.identity else {
                continue;
            };
            for (pack, root) in &config.packs {
                let source = pack_manifest(root);
                if let Some(manifest) = self.resolve_in(destination, config, Some(pack), &source) {
                    manifests.push(IdentityManifest {
                        destination: index,
                        identity,
                        pack: pack.clone(),
                        source,
                        kind: self.pack_kind(pack).unwrap_or(PackKind::Unknown),
                        manifest,
                    });
                }
            }
        }
        manifests
    }

    /// Stable text of everything that decides output paths and labels, for cache keys.
    pub fn fingerprint(&self) -> String {
        format!("{self:?}")
    }
}

/// The manifest of the pack at `root`, relative to the project.
fn pack_manifest(root: &str) -> Utf8PathBuf {
    let root = root.trim_start_matches("./").trim_end_matches('/');
    if root.is_empty() || root == "." {
        Utf8PathBuf::from("manifest.json")
    } else {
        Utf8Path::new(root).join("manifest.json")
    }
}

fn target_path(path: &str) -> Utf8PathBuf {
    if Utf8Path::new(path).is_absolute() {
        Utf8PathBuf::from(canonical_path_str(path).as_ref())
    } else {
        Utf8PathBuf::from(normalize_pack_path(path))
    }
}

/// The part of `relative` inside `pack_root`, or `None` when it lies outside.
pub fn strip_pack_root<'a>(relative: &'a str, pack_root: &str) -> Option<&'a str> {
    let root = pack_root.trim_start_matches("./").trim_end_matches('/');
    if root.is_empty() || root == "." {
        return Some(relative);
    }
    let rest = relative.strip_prefix(root)?;
    if rest.is_empty() {
        Some(rest)
    } else {
        rest.strip_prefix('/')
    }
}

/// A pack's folder under `development_*_packs`, and the one `packFolder` gives it
/// in project targets. Without `packFolder`, the project name keeps every
/// project's `BP` apart in a shared `com.mojang`.
pub(crate) fn pack_folders(
    config: &ProjectConfig,
    root: &str,
    kind: PackKind,
    naming: Option<&PackNaming>,
) -> (String, Option<String>) {
    let named = naming.map(|naming| naming.folder(config, root, kind));
    let folder = match (&named, source_folder(root)) {
        // The game only finds packs directly in its folders, so `/` becomes `_`.
        (Some(named), _) => sanitize_folder(named),
        (None, Some(folder)) => sanitize_folder(&format!("{}_{folder}", config.name)),
        (None, None) => sanitize_folder(&config.name),
    };
    (folder, named)
}

fn sanitize_folder(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_' | ' ' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(|c| c == '.' || c == ' ');
    if trimmed.is_empty() {
        "pack".into()
    } else {
        trimmed.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse_project_config;

    struct Fixed(&'static str);

    impl TargetResolver for Fixed {
        fn resolve(&self, name: TargetName) -> Option<Utf8PathBuf> {
            (name == TargetName::Minecraft).then(|| Utf8PathBuf::from(self.0))
        }
    }

    fn config(profile: &str) -> ProjectConfig {
        parse_project_config(&format!(
            r#"{{"name":"demo","packs":{{"behaviorPack":"./BP","resourcePack":"./RP"}},"salp":{{"profiles":{{"p":{profile}}}}}}}"#
        ))
        .unwrap()
    }

    fn targets(cfg: &ProjectConfig, resolver: &dyn TargetResolver) -> OutputTargets {
        let profile = cfg.profile("p").unwrap();
        OutputTargets::for_profile(cfg, &profile, None, resolver, &BTreeMap::new())
    }

    #[test]
    fn device_branding_survives_an_equivalent_folder_in_either_order() {
        for entries in [
            r#"["target/device","device"]"#,
            r#"["device","target/device"]"#,
        ] {
            let cfg = config(&format!(r#"{{"label":"dev","target":{entries}}}"#));
            let plan = TargetPlan::for_profile(
                &cfg.profile("p").unwrap(),
                BuildMode::Debug,
                std::sync::Arc::new(NoTargetResolver),
            )
            .unwrap();
            let targets = plan.resolve(&cfg, |_| None);
            assert_eq!(targets.destinations().len(), 1);
            assert_eq!(targets.destinations()[0].id, "device");
            assert_eq!(targets.label(), Some("dev"));
            assert_eq!(targets.branded_packs(&cfg).len(), 2);
        }
    }

    #[test]
    fn nested_general_roots_keep_their_own_packs() {
        for profile in [
            r#"{"target":["dist","dist/BP"]}"#,
            r#"{"target":["dist/BP","dist"]}"#,
        ] {
            let cfg = config(profile);
            let plan = targets(&cfg, &NoTargetResolver);
            let paths = plan.resolve_all(&cfg, Utf8Path::new("BP/a.json"));
            for (index, path) in paths.iter().enumerate() {
                assert_eq!(plan.destination_of(path), Some(index), "{path}");
            }
        }
    }

    #[test]
    fn windows_outputs_keep_their_nested_pack_routes() {
        let cfg = config(r#"{"target":["dist","dist/BP"]}"#);
        let plan = targets(&cfg, &NoTargetResolver);
        assert_eq!(
            plan.destination_of(Utf8Path::new(r"dist\BP/a.json")),
            Some(0)
        );
        assert_eq!(
            plan.destination_of(Utf8Path::new(r"dist/BP\BP/a.json")),
            Some(1)
        );
    }

    #[test]
    fn leading_space_before_destination_does_not_trim_the_folder() {
        let rule = OverwriteRule::parse("main@ project:out ");
        assert!(!rule.allows("main", "project:out"));
        assert!(rule.allows("main", "project:out "));
    }

    #[test]
    fn overlapping_roots_only_receive_the_packs_they_route() {
        let cfg = config(r#"{"target":{"behaviorPack":"dist","resourcePack":"dist/BP"}}"#);
        let plan = targets(&cfg, &NoTargetResolver);
        assert_eq!(
            plan.destination_of(Utf8Path::new("dist/BP/a.json")),
            Some(0)
        );
        assert_eq!(
            plan.destination_of(Utf8Path::new("dist/BP/RP/b.json")),
            Some(1)
        );
    }

    #[test]
    fn shared_folder_preserves_each_packs_destination_order() {
        let cfg = config(
            r#"{"target":[{"behaviorPack":"A"},{"resourcePack":"B"},{"resourcePack":"A"}]}"#,
        );
        let plan = targets(&cfg, &NoTargetResolver);
        let file = Utf8Path::new("RP/a.json");
        assert_eq!(plan.resolve_primary(&cfg, file).unwrap(), "B/RP/a.json");
        assert_eq!(plan.resolve_all(&cfg, file), ["B/RP/a.json", "A/RP/a.json"]);
    }

    #[test]
    fn absolute_aliases_ignore_trailing_separators() {
        let root = if cfg!(windows) {
            "C:/Builds"
        } else {
            "/builds"
        };
        let cfg = config(&format!(r#"{{"target":["{root}/Out/","{root}/out"]}}"#));
        let plan = targets(&cfg, &NoTargetResolver);
        assert!(plan.destinations()[0].same_folder(&plan.destinations()[1], true));
    }

    #[test]
    fn per_pack_aliases_share_one_folder_only_on_a_caseless_volume() {
        let cfg = config(r#"{"target":{"behaviorPack":"Out","resourcePack":"out"}}"#);
        let mut plan = targets(&cfg, &NoTargetResolver);
        assert_eq!(plan.destinations().len(), 2);
        plan.combine_case_aliases(&[1]);
        assert_eq!(plan.destinations().len(), 1);
        assert_eq!(plan.destinations()[0].id, "project");
        for pack in ["BP", "RP"] {
            let path = Utf8PathBuf::from(pack).join("a.json");
            assert_eq!(
                plan.resolve_all(&cfg, &path),
                [Utf8Path::new("Out").join(path)]
            );
        }
    }

    #[test]
    fn nested_destination_reports_use_the_most_specific_folder() {
        for profile in [
            r#"{"target":["dist","dist/mobile"]}"#,
            r#"{"target":["dist/mobile","dist"]}"#,
        ] {
            let cfg = config(profile);
            let targets = targets(&cfg, &NoTargetResolver);
            let paths = targets.resolve_all(&cfg, Utf8Path::new("BP/a.json"));
            assert_eq!(paths.len(), 2);
            for (index, path) in paths.iter().enumerate() {
                assert_eq!(targets.destination_of(path), Some(index), "{path}");
            }
        }
    }

    #[test]
    fn folder_qualifiers_preserve_significant_trailing_spaces() {
        let rule = OverwriteRule::parse("main@project:out ");
        assert!(rule.allows("main", "project:out "));
        assert!(!rule.allows("main", "project:out"));
    }

    #[test]
    fn folder_ids_preserve_drive_letters_spaces_and_at_signs() {
        let cfg = config(r#"{"target":["C:\\Builds\\A @ B","other"]}"#);
        let targets = targets(&cfg, &NoTargetResolver);
        let id = &targets.destinations()[0].id;
        assert_eq!(id, "project:C:/Builds/A @ B");
        let rule = OverwriteRule::parse(&format!("main@{id}"));
        assert!(rule.allows("main", id));
        assert!(!rule.allows("main", &targets.destinations()[1].id));
    }

    #[test]
    fn a_profile_without_targets_publishes_to_the_fallback_folder() {
        let cfg = config("{}");
        let targets = targets(&cfg, &NoTargetResolver);
        assert_eq!(
            targets.resolve_all(&cfg, Utf8Path::new("BP/entities/pig.json")),
            [Utf8PathBuf::from("target/packs/BP/entities/pig.json")]
        );
        assert_eq!(targets.fallbacks().count(), 0);
    }

    #[test]
    fn only_packs_a_game_loads_take_the_label() {
        let branded = |profile: &str, mode| {
            let cfg = config(profile);
            let plan = TargetPlan::for_profile(
                &cfg.profile("p").unwrap(),
                mode,
                std::sync::Arc::new(Fixed("/m")),
            )
            .unwrap();
            let targets = plan.resolve(&cfg, |_| None);
            let folders = targets
                .branded_packs(&cfg)
                .into_iter()
                .flat_map(|pack| pack.folders)
                .map(Utf8PathBuf::into_string)
                .collect::<Vec<_>>();
            (targets.label().map(str::to_owned), folders)
        };
        let folders = [
            "/m/development_behavior_packs/demo_BP",
            "target/device/BP",
            "/m/development_resource_packs/demo_RP",
            "target/device/RP",
        ];
        let all = r#"{"target":["minecraft","dist","device","minecraftPreview"]}"#;
        assert_eq!(
            branded(all, BuildMode::Debug),
            (Some("p".into()), folders.map(str::to_owned).to_vec())
        );
        // Release packs, and packs that only go into plain folders, have none.
        let none = (None, Vec::new());
        assert_eq!(branded(all, BuildMode::Production), none);
        assert_eq!(
            branded(r#"{"target":"dist","label":"x"}"#, BuildMode::Debug),
            none
        );
        assert_eq!(
            branded(r#"{"target":"minecraft","label":""}"#, BuildMode::Debug),
            none
        );
    }

    #[test]
    fn named_targets_route_each_pack_into_its_development_folder() {
        let cfg = config(r#"{"target":["minecraft","dist"]}"#);
        let targets = targets(&cfg, &Fixed("/games/com.mojang"));
        assert_eq!(
            targets.resolve_all(&cfg, Utf8Path::new("BP/entities/pig.json")),
            [
                Utf8PathBuf::from(
                    "/games/com.mojang/development_behavior_packs/demo_BP/entities/pig.json"
                ),
                Utf8PathBuf::from("dist/BP/entities/pig.json"),
            ]
        );
        assert_eq!(
            targets.resolve_primary(&cfg, Utf8Path::new("RP/manifest.json")),
            Some(Utf8PathBuf::from(
                "/games/com.mojang/development_resource_packs/demo_RP/manifest.json"
            ))
        );
        assert_eq!(
            targets.owned_roots(),
            [
                Utf8PathBuf::from("/games/com.mojang/development_behavior_packs/demo_BP"),
                Utf8PathBuf::from("/games/com.mojang/development_resource_packs/demo_RP"),
                Utf8PathBuf::from("dist"),
            ]
        );
    }

    #[test]
    fn repeated_slashes_stay_inside_the_pack_folder() {
        let cfg = config(r#"{"target":["minecraft","dist"]}"#);
        let targets = targets(&cfg, &Fixed("/m"));
        assert_eq!(
            targets.resolve_all(&cfg, Utf8Path::new("./BP//x.json")),
            [
                "/m/development_behavior_packs/demo_BP/x.json",
                "dist/BP/x.json"
            ]
        );
    }

    #[test]
    fn files_outside_of_all_packs_belong_to_no_pack() {
        let cfg = parse_project_config(
            r#"{"name":"demo","packs":{"":"BP"},"salp":{"profiles":{"p":{"target":{"":"out"}}}}}"#,
        )
        .unwrap();
        let targets = targets(&cfg, &NoTargetResolver);
        let resolve = |path| targets.resolve_primary(&cfg, Utf8Path::new(path));
        assert_eq!(resolve("BP/a.json"), Some("out/BP/a.json".into()));
        assert_eq!(resolve("notes/a.json"), None);
    }

    #[test]
    fn the_device_target_is_a_project_folder_on_every_machine() {
        let cfg = config(r#"{"target":"device"}"#);
        let resolved = targets(&cfg, &NoTargetResolver);
        let [destination] = resolved.destinations() else {
            panic!("one destination");
        };
        assert_eq!(destination.id, "device");
        assert_eq!(destination.root(), DEVICE_TARGET);
        assert_eq!(destination.fallback_for, None);
        assert_eq!(resolved.fallbacks().count(), 0);
    }

    #[test]
    fn unavailable_names_fall_back_once() {
        let cfg = config(r#"{"target":["minecraft","minecraftPreview"]}"#);
        let resolved = targets(&cfg, &Fixed("/m"));
        assert_eq!(resolved.destinations().len(), 2);
        assert_eq!(
            resolved.fallbacks().collect::<Vec<_>>(),
            [TargetName::MinecraftPreview]
        );
        let resolved = targets(&cfg, &NoTargetResolver);
        assert_eq!(
            resolved.destinations().len(),
            1,
            "both fall back to one folder"
        );
        assert_eq!(
            resolved.fallbacks().collect::<Vec<_>>(),
            [TargetName::Minecraft, TargetName::MinecraftPreview],
            "yet each is reported"
        );
        let cfg = config(r#"{"target":["target/packs","minecraft"]}"#);
        assert_eq!(
            targets(&cfg, &NoTargetResolver)
                .fallbacks()
                .collect::<Vec<_>>(),
            [TargetName::Minecraft]
        );
    }

    #[test]
    fn pack_name_applies_to_every_layout() {
        let cfg = config(r#"{"target":["minecraft","dist"],"packFolder":"[pack]_dev"}"#);
        let targets = targets(&cfg, &Fixed("/m"));
        assert_eq!(
            targets.resolve_all(&cfg, Utf8Path::new("BP/a.json")),
            [
                Utf8PathBuf::from("/m/development_behavior_packs/BP_dev/a.json"),
                Utf8PathBuf::from("dist/BP_dev/a.json"),
            ]
        );
    }

    #[test]
    fn pack_names_take_placeholders_and_folders() {
        let cfg = parse_project_config(
            r#"{"name":"demo","packs":{"behaviorPack":"packs/BP","extra":"packs/X"},"salp":{"profiles":{"p":{
                "target":["minecraft","dist"],"packFolder":"[profile]/[project]_[packType]_[label]"}}}}"#,
        )
        .unwrap();
        let profile = cfg.profile("p").unwrap();
        let plan =
            TargetPlan::for_profile(&profile, BuildMode::Debug, std::sync::Arc::new(Fixed("/m")))
                .unwrap();
        let targets = plan.resolve(&cfg, |path| {
            (path == "packs/X/manifest.json")
                .then_some(br#"{"modules":[{"type":"resources"}]}"#.as_slice())
        });
        assert_eq!(
            targets.resolve_all(&cfg, Utf8Path::new("packs/BP/a.json")),
            [
                Utf8PathBuf::from("/m/development_behavior_packs/p_demo_behavior_p/a.json"),
                Utf8PathBuf::from("dist/p/demo_behavior_p/a.json"),
            ]
        );
        assert_eq!(
            targets.resolve_all(&cfg, Utf8Path::new("packs/X/a.json"))[1],
            "dist/p/demo_resource_p/a.json"
        );
    }

    #[test]
    fn per_pack_entries_and_unknown_kinds_omit_packs() {
        let cfg = config(r#"{"target":[{"behaviorPack":"out/bp"},"minecraft"]}"#);
        let profile = cfg.profile("p").unwrap();
        let kinds = BTreeMap::from([("resourcePack".to_owned(), PackKind::Unknown)]);
        let targets = OutputTargets::for_profile(&cfg, &profile, None, &Fixed("/m"), &kinds);
        assert!(targets
            .resolve_all(&cfg, Utf8Path::new("RP/a.png"))
            .is_empty());
        assert_eq!(
            targets.resolve_all(&cfg, Utf8Path::new("BP/a.json")),
            [
                Utf8PathBuf::from("out/bp/BP/a.json"),
                Utf8PathBuf::from("/m/development_behavior_packs/demo_BP/a.json"),
            ]
        );
    }

    #[test]
    fn entries_override_the_profile() {
        let cfg = config(r#"{"target":"minecraft"}"#);
        let profile = cfg.profile("p").unwrap();
        let entries = [TargetEntry::parse("/abs/out")];
        let targets = OutputTargets::for_profile(
            &cfg,
            &profile,
            Some(&entries),
            &Fixed("/m"),
            &BTreeMap::new(),
        );
        assert_eq!(
            targets.resolve_all(&cfg, Utf8Path::new("BP/a.json")),
            [Utf8PathBuf::from("/abs/out/BP/a.json")]
        );
        assert_eq!(targets.absolute_roots(), [Utf8PathBuf::from("/abs/out")]);
    }

    #[test]
    fn plans_read_manifest_kinds_only_for_development_layouts() {
        let cfg = parse_project_config(
            r#"{"name":"demo","packs":{"main":"./BP","art":"./RP"},"salp":{}}"#,
        )
        .unwrap();
        let read = |path: &Utf8Path| -> Option<&'static [u8]> {
            match path.as_str() {
                "BP/manifest.json" => {
                    Some(b"\xef\xbb\xbf{ // jsonc\n \"modules\": [{\"type\": \"data\"}], }")
                }
                "RP/manifest.json" => Some(br#"{"modules":[{"type":"resources"}]}"#),
                _ => None,
            }
        };
        let plan = TargetPlan {
            entries: vec![TargetEntry::Named(TargetName::Minecraft)],
            resolver: std::sync::Arc::new(Fixed("/m")),
            ..TargetPlan::default()
        };
        let targets = plan.resolve(&cfg, read);
        assert_eq!(targets.pack_kind("main"), Some(PackKind::Behavior));
        assert_eq!(targets.pack_kind("art"), Some(PackKind::Resource));
        assert_eq!(targets.pack_uuid("main"), None);
        let targets = TargetPlan::folder("out").resolve(&cfg, |_| panic!("no manifest reads"));
        assert_eq!(targets.pack_kind("main"), Some(PackKind::Unknown));
    }

    #[test]
    fn empty_overwrite_selectors_never_grant_permission() {
        for rule in ["", "@project", "  @project"] {
            assert!(
                !OverwriteRule::parse(rule).allows("", "project"),
                "{rule:?}"
            );
        }
        assert!(!OverwriteRule::parse("bp@").allows("bp", ""));
    }

    #[test]
    fn overwrite_rules_scope_packs_and_destinations() {
        let rule = OverwriteRule::parse("resourcePack@minecraft");
        assert!(rule.allows("resourcePack", "minecraft"));
        assert!(!rule.allows("resourcePack", "project"));
        assert!(!rule.allows("behaviorPack", "minecraft"));
        assert!(OverwriteRule::parse("*").allows("any", "where"));
        assert!(OverwriteRule::parse("*@server").allows("any", "server"));
        assert!(OverwriteRule::parse("bp").allows("bp", "project"));
        assert_eq!(OverwriteRule::parse("rp@server").to_string(), "rp@server");
        // An empty part names nothing rather than everything.
        assert!(!OverwriteRule::parse("").allows("bp", "project"));
        assert!(!OverwriteRule::parse("@minecraft").allows("bp", "minecraft"));
        assert!(!OverwriteRule::parse("bp@").allows("bp", "project"));
        assert_eq!(OverwriteRule::ANY.to_string(), "*");
    }

    #[test]
    fn manifest_uuids_are_read_like_the_game() {
        assert_eq!(
            manifest_uuid(b"\xef\xbb\xbf{ // c\n \"header\": {\"uuid\": \"ABC-1\"}, }").as_deref(),
            Some("abc-1")
        );
        assert_eq!(manifest_uuid(b"not json"), None);
    }

    #[test]
    fn manifest_modules_decide_the_kind() {
        assert_eq!(
            PackKind::from_manifest(r#"{"modules":[{"type":"script"}]}"#),
            PackKind::Behavior
        );
        assert_eq!(
            PackKind::from_manifest(r#"{"modules":[{"type":"resources"},]}"#),
            PackKind::Resource
        );
        assert_eq!(PackKind::from_manifest("{}"), PackKind::Unknown);
    }

    #[test]
    fn target_lists_round_trip() {
        let list: TargetList = serde_json::from_str(r#""minecraft""#).unwrap();
        assert_eq!(list.0, [TargetEntry::Named(TargetName::Minecraft)]);
        let list: TargetList =
            serde_json::from_str(r#"["server","./minecraft",{"behaviorPack":"x"}]"#).unwrap();
        assert_eq!(list.0[0], TargetEntry::Named(TargetName::Server));
        assert_eq!(list.0[1], TargetEntry::Path("./minecraft".into()));
        assert_eq!(
            serde_json::to_string(&TargetList(vec![TargetEntry::Named(TargetName::Server)]))
                .unwrap(),
            r#""server""#
        );
    }
}

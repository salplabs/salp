//! Project packs layered over a vanilla release, the way the game layers
//! resource and behavior packs over the base game.
//!
//! A [`Layers`] answers lightning lookups as one view over up to two indexed
//! packs, the project first:
//!
//! - **Files** override by pack-relative path: the project's
//!   `RP/entity/cow.entity.json` hides vanilla's
//!   `resource_pack/entity/cow.entity.json`. An image overrides by stem, as
//!   the game picks `cow.png` or `cow.tga` alike.
//! - **Definitions** override by identifier: a project file declaring
//!   `minecraft:cow` hides the vanilla file whose definitions it all
//!   redeclares, and an identifier lookup answers each identifier from the
//!   project first, so overriding one animation keeps vanilla's others.
//! - **Shared files** the game merges (`item_texture.json`,
//!   `terrain_texture.json`, `blocks.json`, `sound_definitions.json`, ...)
//!   merge by record: a project record overrides vanilla's of its key, and
//!   vanilla's other records stay in play.
//!
//! The project layer is the language session's index, so its unsaved
//! buffers already win over saved files: the order is buffer, project file,
//! vanilla. Every path an answer carries says where it lives: a project path,
//! or a `__vanilla__/<edition>/<version>/<revision>/<pack path>` resource
//! path for a file only vanilla provides. Clients read them as given and
//! never re-resolve.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use salp_bedrock_catalog::PackRoots;
use salp_protocol::{FeatureGroup, ModelAssets, VanillaVersion, WorldBlockFiles};

use crate::pack_spider::GroupSource;
use crate::{LightningFileEntry, LightningStore, WorldBlockLibrary, WorldBlockSources};
use salp_protocol::IMAGE_EXTENSIONS;

/// Atlas file types whose `texture_data` keys name textures.
pub(crate) const ATLASES: [&str; 2] = ["itemTexture", "terrainTexture"];
const RESOURCE_PACK: &str = "resource_pack/";
const BEHAVIOR_PACK: &str = "behavior_pack/";
/// Shared file types merged record by record, with the cache key naming
/// each record at its pointer (`/texture_data/stone`, `/stone`).
const RECORD_KEYS: [(&str, &str); 6] = [
    ("itemTexture", "texture"),
    ("terrainTexture", "texture"),
    ("clientBlock", "identifier"),
    ("soundDefinition", "identifier"),
    ("musicDefinition", "identifier"),
    ("biomesClient", "biomeIdentifier"),
];

/// Whether the game merges a file type across packs instead of letting the
/// top pack's file hide the others: the catalog's shared files, except the
/// per-pack manifest.
fn merges(kind: &str) -> bool {
    kind != "manifest"
        && crate::pack_spider::bundled_catalog()
            .is_some_and(|catalog| catalog.is_shared_file_type(kind))
}

/// The cache key naming a merged file type's records; merged types without
/// one (`flipbook_textures.json`, `sounds.json`) keep every vanilla record.
fn record_key(kind: &str) -> Option<&'static str> {
    RECORD_KEYS
        .iter()
        .find(|(merged, _)| *merged == kind)
        .map(|(_, key)| *key)
}

/// A layer's values per (file type, cache key), each set built on first use
/// and shared by every clone of one revision's layer.
#[derive(Default)]
struct ValueSets(Mutex<HashMap<ValueSetKey, Arc<HashSet<String>>>>);

/// (file type, cache key).
type ValueSetKey = (String, String);

impl ValueSets {
    fn get(&self, store: &LightningStore, kind: &str, key: &str) -> Arc<HashSet<String>> {
        let mut sets = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let wanted = (kind.to_owned(), key.to_owned());
        if let Some(found) = sets.get(&wanted) {
            return Arc::clone(found);
        }
        let set: Arc<HashSet<String>> = Arc::new(
            store
                .entries_of_type(kind)
                .flat_map(|(_, entry)| entry.data(key).into_iter().flatten())
                .map(str::to_owned)
                .collect(),
        );
        sets.insert(wanted, Arc::clone(&set));
        set
    }
}

/// Derived from the store, so it never decides equality.
impl PartialEq for ValueSets {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}
impl Eq for ValueSets {}
impl std::fmt::Debug for ValueSets {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("ValueSets")
    }
}

/// One indexed set of packs: its lightning store, file inventory, pack
/// roots, atlas index and block documents. Cheap to clone; every part is
/// shared.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackLayer {
    store: Arc<LightningStore>,
    files: Arc<BTreeSet<String>>,
    roots: PackRoots,
    atlas: Arc<AtlasIndex>,
    values: Arc<ValueSets>,
    blocks: Arc<WorldBlockSources>,
}

impl PackLayer {
    pub fn new(
        store: Arc<LightningStore>,
        files: Arc<BTreeSet<String>>,
        roots: PackRoots,
        atlas: Arc<AtlasIndex>,
        blocks: Arc<WorldBlockSources>,
    ) -> Self {
        Self {
            store,
            files,
            roots,
            atlas,
            values: Arc::default(),
            blocks,
        }
    }

    pub fn store(&self) -> &LightningStore {
        &self.store
    }

    /// Every value of `key` in this layer's files of `kind`, built once per
    /// layer.
    fn values(&self, kind: &str, key: &str) -> Arc<HashSet<String>> {
        self.values.get(&self.store, kind, key)
    }

    /// A pack's root folder; an unconfigured pack sits at its default folder.
    fn root(&self, pack: &str) -> Option<&str> {
        self.roots
            .configured_root(pack)
            .or_else(|| salp_bedrock_data::default_pack_folder(pack))
            .map(|root| root.trim_start_matches('/'))
    }

    /// `resource_pack/x` → this layer's `RP/x`.
    fn pack_path(&self, canonical: &str) -> Option<String> {
        let (root, rest) = if let Some(rest) = canonical.strip_prefix(RESOURCE_PACK) {
            (self.root("resourcePack")?, rest)
        } else {
            let rest = canonical.strip_prefix(BEHAVIOR_PACK)?;
            (self.root("behaviorPack")?, rest)
        };
        Some(if root.is_empty() {
            rest.to_owned()
        } else {
            format!("{root}/{rest}")
        })
    }

    /// This layer's `RP/x` → `resource_pack/x`; the longer root wins when
    /// one pack folder holds the other.
    fn canonical(&self, path: &str) -> Option<String> {
        let mut roots = [
            (self.root("resourcePack"), RESOURCE_PACK),
            (self.root("behaviorPack"), BEHAVIOR_PACK),
        ];
        roots.sort_by_key(|(root, _)| std::cmp::Reverse(root.map_or(0, str::len)));
        roots.into_iter().find_map(|(root, pack)| {
            let root = root?;
            let rest = if root.is_empty() {
                path
            } else {
                path.strip_prefix(root)?.strip_prefix('/')?
            };
            Some(format!("{pack}{rest}"))
        })
    }

    /// The image this layer has at a stem (`RP/textures/blocks/stone`), in
    /// the first image format it ships.
    fn image(&self, stem: &str) -> Option<String> {
        IMAGE_EXTENSIONS
            .iter()
            .map(|extension| format!("{stem}.{extension}"))
            .find(|candidate| self.files.contains(candidate))
    }

    /// The file this layer has at `path`, or for an image, the file of the
    /// same stem in another image format.
    fn existing(&self, path: &str) -> Option<String> {
        if self.files.contains(path) || self.store.get(path).is_some() {
            return Some(path.to_owned());
        }
        self.image(image_stem(path)?)
    }
}

/// A vanilla release's packs, indexed at canonical `resource_pack/` and
/// `behavior_pack/` paths.
#[derive(Debug, Clone)]
pub struct VanillaLayer {
    version: VanillaVersion,
    prefix: String,
    pack: PackLayer,
    translations: Arc<crate::project_index::ProjectTranslations>,
    /// The release's block library, resolved on first use.
    blocks: OnceLock<WorldBlockLibrary>,
    /// Indexed file text by canonical path, for ranges inside vanilla files.
    sources: Arc<HashMap<String, salp_revision::Revision>>,
}

impl PartialEq for VanillaLayer {
    fn eq(&self, other: &Self) -> bool {
        // The block library and sources derive from the release.
        self.version == other.version && self.pack == other.pack
    }
}

impl Eq for VanillaLayer {}

impl VanillaLayer {
    /// Freeze a release. Keep its lookup tables and source text, and let
    /// the change-tracking state and unneeded parse trees drop here.
    pub fn new(version: VanillaVersion, session: crate::ProjectIndexSession) -> Self {
        let mut pack = session.pack_layer();
        // Block previews read only the project's geometries.
        Arc::make_mut(&mut pack.blocks).geometries = Vec::new();
        Self {
            prefix: vanilla_prefix(&version),
            version,
            pack,
            translations: Arc::clone(&session.facts().translations),
            blocks: OnceLock::new(),
            sources: Arc::new(
                session
                    .sources()
                    .filter(|(_, text)| !text.is_empty())
                    .map(|(path, text)| (path.to_owned(), text.clone()))
                    .collect(),
            ),
        }
    }

    pub fn feature_catalog(&self, kind: &str) -> Vec<crate::FeatureCatalogEntry> {
        crate::index_facts::feature_catalog_for(
            &self.pack.roots,
            &self.pack.store,
            &self.translations,
            kind,
        )
    }

    /// The text of an indexed release file at its answer path
    /// (`__vanilla__/…`) or canonical path.
    pub fn source(&self, path: &str) -> Option<salp_revision::Revision> {
        let canonical = path.strip_prefix(&self.prefix).unwrap_or(path);
        self.sources.get(canonical).cloned()
    }

    /// The release's own block library, before a project layers over it.
    fn world_blocks(&self) -> &WorldBlockLibrary {
        self.blocks
            .get_or_init(|| WorldBlockLibrary::vanilla_base(&self.pack.blocks))
    }

    pub fn version(&self) -> &VanillaVersion {
        &self.version
    }

    /// The read-only resource path of a canonical vanilla pack path.
    pub fn resource_path(&self, canonical: &str) -> String {
        format!("{}{canonical}", self.prefix)
    }

    /// The canonical pack path of one of this release's answer paths
    /// (`__vanilla__/…`), or `None` for any other path.
    pub fn canonical_path<'a>(&self, answer: &'a str) -> Option<&'a str> {
        answer.strip_prefix(&self.prefix)
    }
}

/// `__vanilla__/<edition>/<version>/<revision>/`, matching the IDE's vanilla
/// resource paths.
pub fn vanilla_prefix(version: &VanillaVersion) -> String {
    format!(
        "__vanilla__/{}/{}/{}/",
        version.edition.as_str(),
        version.version,
        version.revision
    )
}

/// Every atlas record and texture file name of one layer, built once per
/// index revision instead of scanning atlas entries on every lookup.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AtlasIndex {
    atlases: BTreeMap<String, Atlas>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Atlas {
    /// Short key → its texture paths, in record order.
    records: BTreeMap<String, Vec<String>>,
    /// Each key with its words, for the closest-key match.
    keys: Vec<(String, Vec<String>)>,
    /// File stem → the first atlas texture of that name (`diamond_helmet`).
    files: BTreeMap<String, String>,
}

impl AtlasIndex {
    pub fn build(store: &LightningStore) -> Self {
        let mut atlases = BTreeMap::new();
        for atlas in ATLASES {
            let mut index = Atlas::default();
            let mut keys = BTreeSet::new();
            for (_, entry) in store.entries_of_type(atlas) {
                for row in entry.rows_for_key("texturePath") {
                    if let Some(key) =
                        crate::pack_spider::texture_data_key_from_cache_path(row.path)
                    {
                        let textures = index
                            .records
                            .entry(short_name(&key).to_owned())
                            .or_default();
                        if !textures.iter().any(|texture| texture == row.value) {
                            textures.push(row.value.to_owned());
                        }
                    }
                    if let Some(stem) = file_stem(row.value) {
                        index
                            .files
                            .entry(stem.to_owned())
                            .or_insert_with(|| row.value.to_owned());
                    }
                }
                keys.extend(
                    entry
                        .data("texture")
                        .into_iter()
                        .flatten()
                        .map(str::to_owned),
                );
            }
            keys.extend(index.records.keys().cloned());
            index.keys = keys
                .into_iter()
                .map(|key| {
                    let words = tokens(&key);
                    (key, words)
                })
                .collect();
            atlases.insert(atlas.to_owned(), index);
        }
        Self { atlases }
    }

    fn atlas(&self, atlas: &str) -> Option<&Atlas> {
        self.atlases.get(atlas)
    }
}

/// Which layer a file or value comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Source {
    Project,
    Vanilla,
}

/// Index answers a project layer gives itself,
/// used when no vanilla layer changes them.
pub trait TrackedQueries {
    fn feature_group(&self, path: &str) -> FeatureGroup;
    fn model_assets(&self, path: &str) -> ModelAssets;
}

/// The project layered over a vanilla release; see the module docs.
pub struct Layers<'a> {
    project: Option<&'a PackLayer>,
    vanilla: Option<&'a VanillaLayer>,
    tracked: Option<&'a dyn TrackedQueries>,
}

impl<'a> Layers<'a> {
    pub fn new(project: Option<&'a PackLayer>, vanilla: Option<&'a VanillaLayer>) -> Self {
        Self {
            project,
            vanilla,
            tracked: None,
        }
    }

    /// A project layer alone, deferring to its tracked queries.
    pub fn project(project: &'a PackLayer, tracked: &'a dyn TrackedQueries) -> Self {
        Self {
            tracked: Some(tracked),
            ..Self::new(Some(project), None)
        }
    }

    fn layer(&self, source: Source) -> Option<&'a PackLayer> {
        match source {
            Source::Project => self.project,
            Source::Vanilla => self.vanilla.map(|vanilla| &vanilla.pack),
        }
    }

    /// The layer and in-layer path of an answer path. A `__vanilla__/` path
    /// names the release's own file even where the project overrides its
    /// pack path; what that file references still resolves layered.
    pub(crate) fn locate(&self, path: &str) -> Option<(Source, String)> {
        if path.starts_with("__vanilla__/") {
            let vanilla = self.vanilla?;
            let canonical = path.strip_prefix(&vanilla.prefix)?;
            return Some((Source::Vanilla, canonical.to_owned()));
        }
        if self.project.is_some() {
            return Some((Source::Project, path.to_owned()));
        }
        // Without a project, canonical paths name vanilla files.
        self.vanilla.map(|_| (Source::Vanilla, path.to_owned()))
    }

    /// The project file at a canonical vanilla path's pack location.
    fn project_override(&self, canonical: &str) -> Option<String> {
        let project = self.project?;
        project.existing(&project.pack_path(canonical)?)
    }

    /// The answer path of a file in a layer.
    pub(crate) fn output(&self, source: Source, path: &str) -> String {
        match (source, self.vanilla) {
            (Source::Vanilla, Some(vanilla)) => vanilla.resource_path(path),
            _ => path.to_owned(),
        }
    }

    pub(crate) fn entry(&self, path: &str) -> Option<(Source, String, &'a LightningFileEntry)> {
        let (source, key) = self.locate(path)?;
        let entry = self.layer(source)?.store.get(&key)?;
        Some((source, key, entry))
    }

    /// The indexed file type of an answer path.
    pub fn file_type(&self, path: &str) -> Option<String> {
        self.entry(path)
            .map(|(_, _, entry)| entry.file_type.to_string())
    }

    /// A file's values for one cache key; path values resolve layered.
    pub fn values(&self, kind: &str, path: &str, key: &str) -> Vec<String> {
        let Some((source, local)) = self.locate(path) else {
            return Vec::new();
        };
        let Some(layer) = self.layer(source) else {
            return Vec::new();
        };
        let values = layer
            .store
            .cache_data_for(kind, Some(&local), Some(key))
            .remove(key)
            .unwrap_or_default();
        if is_path_key(key) {
            values
                .into_iter()
                .map(|value| self.asset(source, &value))
                .collect()
        } else {
            values
        }
    }

    /// Where a path value of a layer's file resolves: the project's file of
    /// that pack path first, then vanilla's; unresolved values are kept.
    pub(crate) fn asset(&self, source: Source, value: &str) -> String {
        let canonical = match source {
            Source::Project => {
                let Some(project) = self.project else {
                    return value.to_owned();
                };
                if let Some(found) = project.existing(value) {
                    return found;
                }
                project.canonical(value)
            }
            Source::Vanilla => {
                if let Some(found) = self.project_override(value) {
                    return found;
                }
                Some(value.to_owned())
            }
        };
        let Some(canonical) = canonical else {
            return value.to_owned();
        };
        match self.vanilla {
            Some(vanilla) => match vanilla.pack.existing(&canonical) {
                Some(found) => vanilla.resource_path(&found),
                None if source == Source::Vanilla => vanilla.resource_path(&canonical),
                None => value.to_owned(),
            },
            None => value.to_owned(),
        }
    }

    /// The image a resource pack texture reference names (`textures/blocks/stone`,
    /// with or without an image extension), at its answer path: the
    /// project's file of that stem in any image format first, then
    /// vanilla's. Block textures without a plain image fall back to their
    /// `_opaque`, then `_carried` variant, as vanilla ships some
    /// (`leaves_oak_opaque`). A `__vanilla__/` reference names the release's
    /// own file. One rule for every block view.
    pub fn texture_file(&self, reference: &str) -> Option<String> {
        self.texture_file_buffered(reference, &|_| false)
    }

    /// [`Self::texture_file`] with unsaved images: `buffered` says whether
    /// an editor holds an image at a project path. A buffer answers before
    /// the project's file and vanilla's at each step, even while the index
    /// has no file for it yet (a new texture not saved once).
    pub fn texture_file_buffered(
        &self,
        reference: &str,
        buffered: &dyn Fn(&str) -> bool,
    ) -> Option<String> {
        let reference = reference.trim_start_matches('/');
        if reference.starts_with("__vanilla__/") {
            let vanilla = self.vanilla?;
            let canonical = reference.strip_prefix(&vanilla.prefix)?;
            let stem = image_stem(canonical).unwrap_or(canonical);
            return vanilla
                .pack
                .image(stem)
                .map(|found| vanilla.resource_path(&found));
        }
        let relative = reference.strip_prefix(RESOURCE_PACK).unwrap_or(reference);
        let stem = image_stem(relative).unwrap_or(relative);
        let suffixes: &[&str] = if stem.starts_with("textures/blocks/") {
            &["", "_opaque", "_carried"]
        } else {
            &[""]
        };
        for suffix in suffixes {
            let canonical = format!("{RESOURCE_PACK}{stem}{suffix}");
            let pack = self
                .project
                .and_then(|project| Some((project, project.pack_path(&canonical)?)));
            if let Some((project, pack)) = pack {
                let mut candidate = String::with_capacity(pack.len() + 5);
                for extension in IMAGE_EXTENSIONS {
                    candidate.clear();
                    candidate.push_str(&pack);
                    candidate.push('.');
                    candidate.push_str(extension);
                    if buffered(&candidate) {
                        return Some(candidate);
                    }
                }
                if let Some(found) = project.image(&pack) {
                    return Some(found);
                }
            }
            if let Some(vanilla) = self.vanilla {
                if let Some(found) = vanilla.pack.image(&canonical) {
                    return Some(vanilla.resource_path(&found));
                }
            }
        }
        None
    }

    /// The world block library: the release's `blocks.json`, terrain atlas
    /// and data-driven definitions, then the project's (buffers included)
    /// by identifier and atlas key. Also returns the project files each
    /// block, atlas key and geometry came from. Paths in the library are
    /// texture references; `texture_file` names their images.
    pub fn world_blocks(&self) -> (WorldBlockLibrary, WorldBlockFiles) {
        WorldBlockLibrary::layered(
            self.vanilla.map(VanillaLayer::world_blocks),
            self.project.map(|project| &*project.blocks),
        )
    }

    /// Values of `key` the project's files of `kind` hold.
    fn project_values(&self, kind: &str, key: &str) -> Option<Arc<HashSet<String>>> {
        self.project.map(|project| project.values(kind, key))
    }

    /// Whether the project leaves a vanilla file in play: a merged shared
    /// file always (its records override one by one, see
    /// [`Self::hidden_records`]); otherwise no project file at its pack path,
    /// and not every definition in it redeclared.
    fn vanilla_visible(&self, path: &str, entry: &LightningFileEntry) -> bool {
        if self.project.is_none() || merges(&entry.file_type) {
            return true;
        }
        if self.project_override(path).is_some() {
            return false;
        }
        let Some(identifiers) = entry.data("identifier").filter(|values| !values.is_empty()) else {
            return true;
        };
        let Some(declared) = self.project_values(&entry.file_type, "identifier") else {
            return true;
        };
        !identifiers
            .iter()
            .all(|identifier| declared.contains(identifier))
    }

    /// The pointers of a vanilla merged file's records the project
    /// redeclares: those records, and every row inside them, are the
    /// project's.
    fn hidden_records(&self, entry: &LightningFileEntry) -> Vec<String> {
        let Some(key) = record_key(&entry.file_type) else {
            return Vec::new();
        };
        let Some(declared) = self.project_values(&entry.file_type, key) else {
            return Vec::new();
        };
        if declared.is_empty() {
            return Vec::new();
        }
        entry
            .rows_for_key(key)
            .filter(|row| declared.contains(row.value))
            .map(|row| row.path.to_owned())
            .collect()
    }

    /// Files of `kind` whose `key` values meet `matches`, project first. An
    /// identifier lookup, or a merged file's record lookup, answers each key
    /// from the first layer that declares it.
    pub fn find(&self, kind: &str, key: &str, matches: &[String], all: bool) -> Vec<String> {
        if matches.is_empty() {
            return Vec::new();
        }
        let project = self
            .project
            .map(|project| project.store.find(kind, key, matches, all))
            .unwrap_or_default();
        let Some(vanilla) = self.vanilla else {
            return project;
        };
        if !all && !project.is_empty() {
            return project;
        }
        let merged = merges(kind);
        let by_key = key == "identifier" || (merged && record_key(kind) == Some(key));
        let wanted: Vec<String> = match self.project_values(kind, key).filter(|_| by_key) {
            Some(declared) => matches
                .iter()
                .filter(|value| !declared.contains(*value))
                .cloned()
                .collect(),
            None => matches.to_vec(),
        };
        let mut paths = project;
        if wanted.is_empty() {
            return paths;
        }
        // A `__vanilla__/` answer path used as a value names the release's own.
        let wanted: Vec<String> = wanted
            .into_iter()
            .map(|value| match value.strip_prefix(&vanilla.prefix) {
                Some(canonical) => canonical.to_owned(),
                None => value,
            })
            .collect();
        for found in vanilla.pack.store.find(kind, key, &wanted, true) {
            let Some(entry) = vanilla.pack.store.get(&found) else {
                continue;
            };
            let visible = if merged {
                // A match inside a record the project redeclares is the
                // project's.
                let hidden = self.hidden_records(entry);
                hidden.is_empty()
                    || entry.rows_for_key(key).any(|row| {
                        wanted.iter().any(|value| value == row.value)
                            && !inside_any(row.path, &hidden)
                    })
            } else if key == "identifier" {
                self.project_override(&found).is_none()
            } else {
                self.vanilla_visible(&found, entry)
            };
            if !visible {
                continue;
            }
            paths.push(vanilla.resource_path(&found));
            if !all {
                break;
            }
        }
        paths
    }

    pub fn find_multiple(
        &self,
        kinds: &[String],
        key: &str,
        matches: &[String],
        all: bool,
    ) -> Vec<String> {
        let mut paths = Vec::new();
        for kind in kinds {
            let found = self.find(kind, key, matches, all);
            if !found.is_empty() && !all {
                return found;
            }
            paths.extend(found);
        }
        paths
    }

    /// Cache data of one file, or of every file of `kind` in play.
    pub fn cache_data(
        &self,
        kind: &str,
        path: Option<&str>,
        key: Option<&str>,
    ) -> BTreeMap<String, Vec<String>> {
        if let Some(path) = path {
            let Some((source, local)) = self.locate(path) else {
                return BTreeMap::new();
            };
            let Some(layer) = self.layer(source) else {
                return BTreeMap::new();
            };
            let mut data = layer.store.cache_data_for(kind, Some(&local), key);
            for (key, values) in &mut data {
                if is_path_key(key) {
                    for value in values.iter_mut() {
                        *value = self.asset(source, value);
                    }
                }
            }
            return data;
        }
        let mut data = self
            .project
            .map(|project| project.store.cache_data_for(kind, None, key))
            .unwrap_or_default();
        for (key, values) in &mut data {
            if is_path_key(key) {
                for value in values.iter_mut() {
                    *value = self.asset(Source::Project, value);
                }
            }
        }
        let Some(vanilla) = self.vanilla else {
            return data;
        };
        let mut seen: HashMap<String, HashSet<String>> = data
            .iter()
            .map(|(name, values)| (name.clone(), values.iter().cloned().collect()))
            .collect();
        // Vanilla files name the same assets again and again.
        let mut assets: HashMap<String, String> = HashMap::new();
        for (path, entry) in vanilla.pack.store.entries_of_type(kind) {
            if !self.vanilla_visible(path, entry) {
                continue;
            }
            let hidden = self.hidden_records(entry);
            let values = if hidden.is_empty() {
                vanilla.pack.store.cache_data_for(kind, Some(path), key)
            } else {
                visible_cache_data(entry, key, &hidden)
            };
            for (name, values) in values {
                let path_key = is_path_key(&name);
                let merged = data.entry(name.clone()).or_default();
                let seen = seen.entry(name).or_default();
                for value in values {
                    let value = if path_key {
                        assets
                            .entry(value)
                            .or_insert_with_key(|value| self.asset(Source::Vanilla, value))
                            .clone()
                    } else {
                        value
                    };
                    if seen.insert(value.clone()) {
                        merged.push(value);
                    }
                }
            }
        }
        data
    }

    /// The feature group of an answer path, its members at answer paths.
    /// The walk reads every layer: a project seed's members include the
    /// vanilla files it references, and a vanilla seed is the release's own
    /// file whose references resolve layered.
    pub fn feature_group(&self, path: &str) -> FeatureGroup {
        let Some((source, local)) = self.locate(path) else {
            return FeatureGroup {
                seed_path: Some(path.to_owned()),
                seed_identifier: None,
                members: Vec::new(),
                connections: None,
                duplicate: None,
            };
        };
        if let (Source::Project, Some(tracked), None) = (source, self.tracked, self.vanilla) {
            return tracked.feature_group(&local);
        }
        let seed = self.output(source, &local);
        let mut group = crate::pack_spider::feature_group_for_path_with_classification(
            self,
            &seed,
            &|member| GroupSource::classify(self, member),
        );
        group.seed_path = Some(path.to_owned());
        group
    }

    /// The values of `key` in either layer's files of `kind` whose short name
    /// is one of `names`, ignoring case: atlas keys as definitions write them
    /// (`demo:lamp` for `lamp`).
    pub(crate) fn values_named(&self, kind: &str, key: &str, names: &[String]) -> Vec<String> {
        let mut found: Vec<String> = [Source::Project, Source::Vanilla]
            .into_iter()
            .filter_map(|source| Some(self.layer(source)?.values(kind, key)))
            .flat_map(|values| {
                values
                    .iter()
                    .filter(|value| {
                        names
                            .iter()
                            .any(|name| name.eq_ignore_ascii_case(short_name(value)))
                    })
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .collect();
        found.sort_unstable();
        found.dedup();
        found
    }

    /// Every value definitions of either layer can name the image at answer
    /// path `path` with: its pack path in each layer, in any image format.
    pub(crate) fn image_references(&self, path: &str) -> Vec<String> {
        let Some((source, local)) = self.locate(path) else {
            return Vec::new();
        };
        let Some(stem) = image_stem(&local) else {
            return Vec::new();
        };
        let canonical = match source {
            Source::Project => self.project.and_then(|project| project.canonical(stem)),
            Source::Vanilla => Some(stem.to_owned()),
        };
        let mut stems = vec![stem.to_owned()];
        if let Some(canonical) = canonical {
            stems.extend(
                self.project
                    .and_then(|project| project.pack_path(&canonical)),
            );
            stems.push(canonical);
        }
        stems.sort_unstable();
        stems.dedup();
        stems
            .iter()
            .flat_map(|stem| {
                IMAGE_EXTENSIONS
                    .iter()
                    .map(move |extension| format!("{stem}.{extension}"))
            })
            .collect()
    }

    pub fn model_assets(&self, path: &str) -> ModelAssets {
        match (self.vanilla, self.tracked) {
            (None, Some(tracked)) => tracked.model_assets(path),
            _ => crate::model_assets::model_assets(self, path),
        }
    }

    /// The textures of an atlas record, project keys first.
    pub(crate) fn atlas_record(&self, atlas: &str, key: &str) -> Option<(Source, &'a [String])> {
        let key = short_name(key);
        [Source::Project, Source::Vanilla]
            .into_iter()
            .find_map(|source| {
                let textures = self.layer(source)?.atlas.atlas(atlas)?.records.get(key)?;
                Some((source, textures.as_slice()))
            })
    }

    /// One layer's records of an atlas: short key → texture values as that
    /// layer's index holds them (resolve each with [`Self::asset`]).
    pub(crate) fn atlas_records(
        &self,
        atlas: &str,
        source: Source,
    ) -> Option<&'a BTreeMap<String, Vec<String>>> {
        Some(&self.layer(source)?.atlas.atlas(atlas)?.records)
    }

    /// The text of a block definition at an answer path, as its layer
    /// indexed it: for an open file its unsaved text, or the last valid one
    /// while typing has it broken.
    pub(crate) fn block_source(&self, path: &str) -> Option<&'a str> {
        let (source, local) = self.locate(path)?;
        self.layer(source)?
            .blocks
            .blocks
            .iter()
            .find(|(path, _)| *path == local)
            .map(|(_, text)| &**text)
    }

    /// The atlas texture whose file is named `name`, project first.
    pub(crate) fn atlas_file(&self, atlas: &str, name: &str) -> Option<String> {
        [Source::Project, Source::Vanilla]
            .into_iter()
            .find_map(|source| {
                let texture = self.layer(source)?.atlas.atlas(atlas)?.files.get(name)?;
                Some(self.asset(source, texture))
            })
    }

    /// The atlas key sharing the most words with `name`, then the fewest
    /// extra words, preferring `raw` over cooked variants, over every layer.
    pub(crate) fn closest_atlas_key(&self, atlas: &str, name: &str) -> Option<String> {
        let wanted = tokens(name);
        if wanted.is_empty() {
            return None;
        }
        // (shared words, extra half-words, key): more shared, then fewer extra, then key order.
        let mut best: Option<(usize, usize, &str)> = None;
        for source in [Source::Project, Source::Vanilla] {
            let Some(index) = self
                .layer(source)
                .and_then(|layer| layer.atlas.atlas(atlas))
            else {
                continue;
            };
            for (key, words) in &index.keys {
                // Count each word of the key once, however often `name` repeats it.
                let shared = words.iter().filter(|word| wanted.contains(word)).count();
                if shared == 0 {
                    continue;
                }
                let raw = usize::from(words.iter().any(|word| word == "raw"));
                let extra = (words.len().saturating_sub(shared) * 2).saturating_sub(raw);
                let better = best.is_none_or(|(best_shared, best_extra, best_key)| {
                    shared > best_shared
                        || (shared == best_shared
                            && (extra < best_extra
                                || (extra == best_extra && key.as_str() < best_key)))
                });
                if better {
                    best = Some((shared, extra, key));
                }
            }
        }
        best.map(|(_, _, key)| key.to_owned())
    }
}

impl Layers<'_> {
    /// Where the reference at `pointer` in the file at answer path `path`
    /// leads, at answer paths: an identifier resolves from the project first
    /// (its buffers included), then from vanilla, so a project override
    /// hides the release's declaration; a path reference names the project's
    /// file at that pack path, else vanilla's. `instance` is the file's
    /// parsed value.
    pub fn definitions(
        &self,
        path: &str,
        pointer: &str,
        instance: Option<&serde_json::Value>,
    ) -> Vec<crate::DefinitionTargetPath> {
        crate::project_index::definitions_through(self, instance, path, pointer).targets
    }
}

impl crate::project_index::DefinitionReader for Layers<'_> {
    fn entry(&self, path: &str) -> Option<&LightningFileEntry> {
        Layers::entry(self, path).map(|(_, _, entry)| entry)
    }

    fn find(&self, kind: &str, key: &str, matches: &[String], all: bool) -> Vec<String> {
        Layers::find(self, kind, key, matches, all)
    }

    fn cache_values(&self, kind: &str, key: &str) -> Vec<String> {
        self.cache_data(kind, None, Some(key))
            .remove(key)
            .unwrap_or_default()
    }

    fn reference_path(
        &self,
        source: &str,
        spec: &salp_bedrock_catalog::ReferencePath,
        value: &str,
    ) -> Option<String> {
        let (from, _) = self.locate(source)?;
        let resolve = |layer: &PackLayer| {
            crate::project_index::resolve_reference_path(spec, value, &layer.roots, &layer.files)
        };
        // The project's file at the pack path first; a project file keeps
        // its own reference when no layer has the file.
        let mut unresolved = None;
        if let Some(project) = self.project {
            if let Some(found) = resolve(project) {
                if let Some(found) = project.existing(&found) {
                    return Some(found);
                }
                if from == Source::Project {
                    unresolved = Some(found);
                }
            }
        }
        if let Some(vanilla) = self.vanilla {
            if let Some(found) = resolve(&vanilla.pack) {
                if let Some(found) = vanilla.pack.existing(&found) {
                    return Some(vanilla.resource_path(&found));
                }
                if from == Source::Vanilla {
                    return Some(vanilla.resource_path(&found));
                }
            }
        }
        unresolved
    }

    fn in_scope(&self, source: &str, path: &str, scope: crate::QueryScope) -> bool {
        let (Some((from, source)), Some((to, path))) = (self.locate(source), self.locate(path))
        else {
            return false;
        };
        // A document or pack scope never leaves the source's own packs.
        if from != to && matches!(scope, crate::QueryScope::Document | crate::QueryScope::Pack) {
            return false;
        }
        self.layer(to).is_some_and(|layer| {
            crate::project_index::path_in_scope(&layer.roots, &source, &path, scope)
        })
    }
}

impl GroupSource for Layers<'_> {
    fn entry(&self, path: &str) -> Option<&LightningFileEntry> {
        Layers::entry(self, path).map(|(_, _, entry)| entry)
    }

    fn find_files(
        &self,
        rule: &crate::pack_spider::PackSpiderConnect,
        matches: crate::pack_spider::LightningValues<'_>,
    ) -> Vec<String> {
        if let (Some(project), None) = (self.project, self.vanilla) {
            return project.store.find_files(rule, matches);
        }
        self.find_multiple(
            rule.find.as_slice(),
            &rule.where_key,
            &matches.to_vec(),
            !rule.same_as(),
        )
    }

    fn files_of_type(&self, kind: &str) -> Vec<(Cow<'_, str>, &LightningFileEntry)> {
        let mut files: Vec<(Cow<'_, str>, &LightningFileEntry)> = self
            .project
            .into_iter()
            .flat_map(|project| project.store.entries_of_type(kind))
            .map(|(path, entry)| (Cow::Borrowed(path), entry))
            .collect();
        if let Some(vanilla) = self.vanilla {
            files.extend(
                vanilla
                    .pack
                    .store
                    .entries_of_type(kind)
                    .filter(|(path, entry)| self.vanilla_visible(path, entry))
                    .map(|(path, entry)| (Cow::Owned(vanilla.resource_path(path)), entry)),
            );
        }
        files
    }

    fn resolve_path(&self, from: &str, value: &str) -> String {
        match self.locate(from) {
            Some((source, _)) => self.asset(source, value),
            None => value.to_owned(),
        }
    }

    fn fallback(&self, path: &str) -> bool {
        self.project.is_some() && path.starts_with("__vanilla__/")
    }

    fn overridden_records(&self, kind: &str, key: &str) -> Option<Arc<HashSet<String>>> {
        (record_key(kind) == Some(key)).then_some(())?;
        self.project_values(kind, key)
    }

    fn classify(&self, path: &str) -> String {
        let local = self.locate(path).map(|(_, local)| local);
        crate::pack_spider::classify_member_kind(local.as_deref().unwrap_or(path))
    }
}

/// Whether a JSON pointer is one of `records` or inside one.
fn inside_any(pointer: &str, records: &[String]) -> bool {
    records
        .iter()
        .any(|record| crate::pack_spider::in_record(pointer, record))
}

/// A merged file's cache data outside the records the project redeclares.
fn visible_cache_data(
    entry: &LightningFileEntry,
    key: Option<&str>,
    hidden: &[String],
) -> BTreeMap<String, Vec<String>> {
    let mut data: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut visit = |row: crate::lightning_entry::Row<'_>| {
        if !inside_any(row.path, hidden) {
            data.entry(row.cache_key.to_owned())
                .or_default()
                .insert(row.value.to_owned());
        }
    };
    match key {
        Some(key) => entry.rows_for_key(key).for_each(&mut visit),
        None => entry.rows().for_each(visit),
    }
    data.into_iter()
        .map(|(name, values)| (name, values.into_iter().collect()))
        .collect()
}

/// Cache keys whose values are pack paths (`texturePath`, `structurePath`).
pub(crate) fn is_path_key(key: &str) -> bool {
    key.ends_with("Path") && key != "scriptImportPath"
}

fn image_stem(path: &str) -> Option<&str> {
    let (stem, extension) = path.rsplit_once('.')?;
    IMAGE_EXTENSIONS
        .contains(&extension.to_ascii_lowercase().as_str())
        .then_some(stem)
}

pub(crate) fn tokens(name: &str) -> Vec<String> {
    let mut spaced = String::with_capacity(name.len() + 4);
    let mut previous_lower = false;
    for character in name.chars() {
        if character.is_ascii_uppercase() && previous_lower {
            spaced.push('_');
        }
        previous_lower = character.is_ascii_lowercase();
        spaced.push(character.to_ascii_lowercase());
    }
    spaced
        .split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect()
}

pub(crate) fn short_name(identifier: &str) -> &str {
    identifier
        .rsplit_once(':')
        .map_or(identifier, |(_, name)| name)
}

pub(crate) fn file_stem(path: &str) -> Option<&str> {
    let name = path.rsplit('/').next()?;
    name.split('.').next().filter(|stem| !stem.is_empty())
}

#[cfg(test)]
#[path = "layers_tests.rs"]
mod tests;

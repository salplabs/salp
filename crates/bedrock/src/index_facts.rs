//! Catalog and extraction rules shared by standalone pack sessions and the
//! workspace database. Inputs are immutable views of the current revision.
use crate::lightning_cache::InventoryNeed;
use crate::project_index::{ends_with_ignore_ascii_case, is_script_path, ProjectTranslations};
use crate::PackRoots;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

// Index queries use only the bundled catalog's immutable default context.
// Keep its handles instead of allocating fresh context caches for every file.
// A built catalog proves the data loaded, so most calls take no lock; failed
// loads remain retryable.
pub(crate) fn indexing_catalog() -> Option<&'static crate::BedrockCatalog> {
    static CATALOG: OnceLock<crate::BedrockCatalog> = OnceLock::new();
    if let Some(catalog) = CATALOG.get() {
        return Some(catalog);
    }
    let catalog = crate::BedrockCatalog::bundled().ok()?;
    crate::BedrockCatalog::load_index_graphs().ok()?;
    Some(CATALOG.get_or_init(|| catalog))
}

/// Whether a classification path is in a behavior pack's `scripts/` folder.
pub(crate) fn is_pack_script_path(path: &str) -> bool {
    let folder = |kind, fallback| salp_bedrock_data::default_pack_folder(kind).unwrap_or(fallback);
    let is = |segment: Option<&str>, name: &str| {
        segment.is_some_and(|segment| segment.eq_ignore_ascii_case(name))
    };
    let mut segments = path.split('/');
    let first = segments.next();
    if is(first, folder("behaviorPack", "BP")) {
        return is(segments.next(), "scripts");
    }
    is(first, folder("worldTemplate", "WT"))
        && is(segments.next(), "behavior_packs")
        && segments.next().is_some()
        && is(segments.next(), "scripts")
}

pub(crate) fn indexes_json(path: &str, source: &salp_revision::Revision) -> bool {
    !source.is_empty()
        && !is_lang_path(path)
        && !ends_with_ignore_ascii_case(path, ".mcfunction")
        && !is_script_path(path)
}

// Which paths affect the facts of files of `kind` when they are added or
// removed. For scripts, callers also compare the paths that the imports of each
// file tested.
pub(crate) fn inventory_need(kind: Option<&str>) -> InventoryNeed {
    kind.and_then(|kind| crate::project_index::compiled_lightning(indexing_catalog()?, kind))
        .map_or(InventoryNeed::None, |instructions| {
            instructions.inventory_need()
        })
}

pub(crate) fn is_lang_path(path: &str) -> bool {
    ends_with_ignore_ascii_case(path, ".lang")
}

pub(crate) fn is_language_catalog_path(path: &str) -> bool {
    path.rsplit('/').next() == Some("languages.json")
}

/// The custom components scripts register, by the kind of file that uses them.
pub(crate) fn custom_components(
    store: &crate::LightningStore,
) -> BTreeMap<String, BTreeSet<String>> {
    [
        ("blockCustomComponent", "block"),
        ("itemCustomComponent", "item"),
    ]
    .into_iter()
    .map(|(key, kind)| (kind.to_owned(), store.kind_values("script", key)))
    .filter(|(_, names)| !names.is_empty())
    .map(|(kind, names)| (kind, names.into_iter().collect()))
    .collect()
}

/// Cache keys of the entity events a file uses.
pub(crate) const EVENT_USE_KEYS: &[&str] = &[
    "entityEvent",
    "entityTypeEvent",
    "eventReference",
    "eventTrigger",
    "spawnedEntityEvent",
];

/// The component groups a transformation in this entity file adds, each as
/// `target\0group`; the target is empty when it is not known.
pub(crate) fn component_groups(entry: &crate::LightningFileEntry) -> Vec<String> {
    // A transformation component's pointer: the rows' paths up to it.
    fn owner(path: &str) -> Option<&str> {
        path.rfind("minecraft:transformation")
            .map(|at| &path[..at + "minecraft:transformation".len()])
    }
    if entry.file_type != "entity" || entry.data("transformationGroup").is_none() {
        return Vec::new();
    }
    let targets: Vec<(&str, &str)> = entry
        .rows_for_key("transformationTarget")
        .filter_map(|row| {
            let target = row.value.split_once('<').map_or(row.value, |(id, _)| id);
            Some((owner(row.path)?, target))
        })
        .collect();
    entry
        .rows_for_key("transformationGroup")
        .map(|row| {
            let target = owner(row.path)
                .and_then(|owner| targets.iter().find(|(known, _)| *known == owner))
                .map_or("", |(_, target)| target);
            format!("{target}\0{}", row.value)
        })
        .collect()
}

pub(crate) fn feature_catalog_for(
    roots: &PackRoots,
    store: &crate::LightningStore,
    translations: &ProjectTranslations,
    kind: &str,
) -> Vec<crate::FeatureCatalogEntry> {
    let Some(catalog) = indexing_catalog() else {
        return Vec::new();
    };
    let roots: Vec<&str> = [&roots.behavior_pack, &roots.resource_pack]
        .into_iter()
        .flatten()
        .map(String::as_str)
        .collect();
    crate::feature_catalog(catalog, store, kind, &roots, &|key| {
        translations.preferred(key)
    })
}

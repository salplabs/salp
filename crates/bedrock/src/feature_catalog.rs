//! What Create Feature can start from: every definition of a duplicable file
//! type (one whose file definition has a `duplicate` rule), answered from the
//! resolved lightning store without reading files.
//!
//! - Kinds come from the native catalog classification, so a project file is
//!   listed exactly when the language service classifies it as that kind.
//! - Names come from the language files by the rule's `nameKey`; vanilla
//!   keys use the short name (`entity.pig.name`), project keys the full
//!   identifier (`entity.demo:pig.name`). Without one, the file name reads as
//!   a name (`zombie_villager.json` is `Zombie Villager`).
//! - Versioned definitions of one feature (`villager.json`, `villager_v2.json`)
//!   collapse into one entry whose newest definition is the base.

use crate::LightningStore;
use salp_bedrock_catalog::BedrockCatalog;
use std::collections::BTreeMap;

pub use salp_protocol::{FeatureCatalogEntry, FeatureCatalogVariant};

/// Bases of `kind` in `store`. `pack_roots` are the pack folders paths sit
/// in (`BP`, `behavior_pack`); `translate` returns a translation key's text.
pub fn feature_catalog(
    catalog: &BedrockCatalog,
    store: &LightningStore,
    kind: &str,
    pack_roots: &[&str],
    translate: &dyn Fn(&str) -> Option<String>,
) -> Vec<FeatureCatalogEntry> {
    let Some(rule) = catalog.duplication(kind) else {
        return Vec::new();
    };
    // Definitions by feature: namespace and versionless name.
    let mut features = BTreeMap::<(String, String), Vec<(u32, String, String)>>::new();
    for (path, entry) in store.entries_of_type(kind) {
        let Some(identifier) = entry.data("identifier").and_then(|values| values.first()) else {
            continue;
        };
        let (namespace, name) = identifier.split_once(':').unwrap_or(("", identifier));
        let (stem, version) = versioned(name);
        features
            .entry((namespace.to_owned(), stem.to_owned()))
            .or_default()
            .push((version, path.to_owned(), identifier.to_owned()));
    }
    let mut entries: Vec<FeatureCatalogEntry> = features
        .into_values()
        .map(|mut definitions| {
            definitions.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            let (_, path, identifier) = definitions[0].clone();
            let display_name = rule
                .name_key
                .as_deref()
                .and_then(|template| name_for(template, &identifier, translate))
                .unwrap_or_else(|| readable_file_name(&path));
            FeatureCatalogEntry {
                folder: folder(&path, pack_roots),
                display_name,
                variants: definitions
                    .into_iter()
                    .map(|(_, path, identifier)| FeatureCatalogVariant { path, identifier })
                    .collect(),
                path,
                identifier,
            }
        })
        .collect();
    entries.sort_by(|a, b| {
        a.display_name
            .to_lowercase()
            .cmp(&b.display_name.to_lowercase())
            .then_with(|| a.path.cmp(&b.path))
    });
    entries
}

/// `villager_v2` is version 2 of `villager`; a name without a suffix is 1.
fn versioned(name: &str) -> (&str, u32) {
    if let Some((stem, version)) = name.rsplit_once("_v") {
        if !stem.is_empty() && !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit()) {
            if let Ok(version) = version.parse() {
                return (stem, version);
            }
        }
    }
    (name, 1)
}

/// The text of a name key, trying the short form vanilla uses for `minecraft:`.
fn name_for(
    template: &str,
    identifier: &str,
    translate: &dyn Fn(&str) -> Option<String>,
) -> Option<String> {
    let mut keys = vec![template.replace("{identifier}", identifier)];
    if let Some(short) = identifier.strip_prefix("minecraft:") {
        keys.push(template.replace("{identifier}", short));
    }
    keys.iter()
        .filter_map(|key| translate(key))
        .map(|text| match text.split_once("\t#") {
            Some((text, _)) => text.trim().to_owned(),
            None => text.trim().to_owned(),
        })
        .find(|text| !text.is_empty())
}

/// The folder of `path` inside the pack root that contains it.
fn folder(path: &str, pack_roots: &[&str]) -> String {
    let directory = path.rsplit_once('/').map_or("", |(directory, _)| directory);
    pack_roots
        .iter()
        .filter(|root| !root.is_empty())
        .find_map(|root| {
            directory
                .strip_prefix(*root)
                .and_then(|rest| rest.strip_prefix('/').or(rest.is_empty().then_some("")))
        })
        .unwrap_or(directory)
        .to_owned()
}

/// `zombie_villager_v2.entity.json` reads as `Zombie Villager`.
pub(crate) fn readable_file_name(path: &str) -> String {
    let file = path.rsplit('/').next().unwrap_or(path);
    let name = file.split('.').next().unwrap_or(file);
    let (stem, _) = versioned(name);
    stem.split(|c: char| c == '_' || c == '-' || c.is_whitespace())
        .filter(|word| !word.is_empty())
        .map(|word| {
            let mut chars = word.chars();
            chars.next().map_or_else(String::new, |first| {
                first.to_uppercase().chain(chars).collect()
            })
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(roots: (&str, &str), files: &[(&str, &str)]) -> crate::ProjectIndexSession {
        crate::ProjectIndexSession::from_files(
            Default::default(),
            files
                .iter()
                .map(|(path, source)| crate::BedrockProjectFile {
                    path: (*path).into(),
                    source: (*source).into(),
                })
                .collect(),
            salp_bedrock_catalog::PackRoots {
                behavior_pack: Some(roots.0.into()),
                resource_pack: Some(roots.1.into()),
                ..Default::default()
            },
        )
    }

    fn entity(identifier: &str) -> String {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"{identifier}"}},"components":{{}}}}}}"#
        )
    }

    #[test]
    fn project_bases_are_named_from_the_language_file_and_collapse_versions() {
        let pig = entity("demo:pig");
        let villager = entity("demo:villager");
        let villager_v2 = entity("demo:villager_v2");
        let mud_golem = entity("demo:mud_golem");
        let index = session(
            ("BP", "RP"),
            &[
                ("BP/entities/pig.json", &pig),
                ("BP/entities/town/villager.json", &villager),
                ("BP/entities/town/villager_v2.json", &villager_v2),
                ("BP/entities/mud_golem.json", &mud_golem),
                (
                    "BP/loot_tables/entities/pig.json",
                    r#"{"pools":[]}"#,
                ),
                (
                    "RP/texts/en_US.lang",
                    "entity.demo:pig.name=Mud Pig\t# the pig\nentity.demo:villager_v2.name=Trader\n",
                ),
                ("RP/texts/de_DE.lang", "entity.demo:pig.name=Schlammschwein\n"),
            ],
        );
        let entries = index.feature_catalog("entity");
        let summary: Vec<_> = entries
            .iter()
            .map(|entry| {
                (
                    entry.display_name.as_str(),
                    entry.identifier.as_str(),
                    entry.folder.as_str(),
                    entry
                        .variants
                        .iter()
                        .map(|variant| variant.path.as_str())
                        .collect::<Vec<_>>(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (
                    "Mud Golem",
                    "demo:mud_golem",
                    "entities",
                    vec!["BP/entities/mud_golem.json"]
                ),
                (
                    "Mud Pig",
                    "demo:pig",
                    "entities",
                    vec!["BP/entities/pig.json"]
                ),
                (
                    "Trader",
                    "demo:villager_v2",
                    "entities/town",
                    vec![
                        "BP/entities/town/villager_v2.json",
                        "BP/entities/town/villager.json"
                    ]
                ),
            ]
        );
        assert!(index.feature_catalog("lootTable").is_empty());
        assert!(index.feature_catalog("").is_empty());
    }

    #[test]
    fn vanilla_bases_use_short_name_keys() {
        let pig = entity("minecraft:pig");
        let index = session(
            ("behavior_pack", "resource_pack"),
            &[
                ("behavior_pack/entities/pig.json", &pig),
                ("resource_pack/texts/en_US.lang", "entity.pig.name=Pig\n"),
            ],
        );
        let entries = index.feature_catalog("entity");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].display_name, "Pig");
        assert_eq!(entries[0].folder, "entities");
    }

    #[test]
    fn versions_split_only_numeric_suffixes() {
        assert_eq!(versioned("villager_v2"), ("villager", 2));
        assert_eq!(versioned("villager"), ("villager", 1));
        assert_eq!(versioned("tv_viewer"), ("tv_viewer", 1));
        assert_eq!(versioned("_v2"), ("_v2", 1));
    }

    #[test]
    fn file_names_read_as_names() {
        assert_eq!(
            readable_file_name("BP/entities/zombie_villager_v2.json"),
            "Zombie Villager"
        );
        assert_eq!(
            readable_file_name("RP/x/glow-squid.entity.json"),
            "Glow Squid"
        );
    }

    #[test]
    fn folders_are_relative_to_their_pack() {
        let roots = ["behavior_pack", "resource_pack"];
        assert_eq!(
            folder("behavior_pack/entities/pig.json", &roots),
            "entities"
        );
        assert_eq!(
            folder("behavior_pack/entities/chemistry/balloon.json", &roots),
            "entities/chemistry"
        );
        assert_eq!(folder("other/pig.json", &roots), "other");
    }
}

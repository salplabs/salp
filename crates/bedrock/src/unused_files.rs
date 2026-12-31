//! Project files nothing is known to use.
//!
//! Only kinds whose uses the index can see are checked: textures, sounds,
//! geometries, client animations and animation controllers, behavior
//! animations and animation controllers, render controllers, particles, loot
//! tables and trade tables. Functions are not: players, command blocks and
//! other add-ons run them by name. A file counts as used when
//!
//! - another file references it ([`crate::ReferenceGraph`] incoming edges);
//! - it replaces a vanilla file, which the game loads by path or identifier
//!   (bundled vanilla path and identifier lists);
//! - a command, script or JSON UI file names it in text (`/playanimation`,
//!   `/particle`, `/loot`, a form button's or screen's texture), which the
//!   index does not type;
//! - `salp.check.usedElsewhere` keeps it.
//!
//! Nothing is reported while a build may still add uses
//! ([`crate::index_queries::pack_unused_files`]).
//!
//! UI and GUI textures are never checked: JSON UI and the game load them.

use std::sync::OnceLock;

use crate::pack_spider::LightningStore;
use crate::{PackRoots, ReferenceGraph, SortedNames};

/// A file nothing is known to use, and why.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UnusedFile {
    pub path: String,
    pub kind: String,
}

/// File kinds the check covers.
pub const CHECKED_KINDS: &[&str] = &[
    "texture",
    "sound",
    "geometry",
    "clientAnimation",
    "clientAnimationController",
    "animation",
    "animationController",
    "renderController",
    "particle",
    "lootTable",
    "tradeTable",
];

/// Vanilla paths and identifiers: files that replace them are used. Each
/// list is one packed sorted table, built once per process.
struct Vanilla {
    textures: SortedNames,
    sounds: SortedNames,
    loot_tables: SortedNames,
    trade_tables: SortedNames,
    identifiers: SortedNames,
}

fn vanilla() -> &'static Vanilla {
    static VANILLA: OnceLock<Vanilla> = OnceLock::new();
    VANILLA.get_or_init(|| {
        let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().ok();
        let values = |reference: &str| {
            catalog
                .as_ref()
                .and_then(|catalog| catalog.resolve_schema(reference, None).ok())
                .and_then(|schema| schema.string_values().ok())
                .unwrap_or_default()
        };
        let table = |reference: &str| {
            let values = values(reference);
            SortedNames::new(values.iter().map(String::as_str))
        };
        let identifiers: Vec<String> = [
            "bedrock/schema/general/vanilla/geometry.json",
            "bedrock/schema/general/vanilla/clientAnimation.json",
            "bedrock/schema/general/vanilla/clientAnimationController.json",
            "bedrock/schema/general/vanilla/renderController.json",
        ]
        .into_iter()
        .flat_map(values)
        .collect();
        Vanilla {
            textures: table("bedrock/schema/general/vanilla/paths.json#/definitions/texture_paths"),
            sounds: table("bedrock/schema/general/vanilla/paths.json#/definitions/sound_paths"),
            loot_tables: table(
                "bedrock/schema/general/vanilla/paths.json#/definitions/loot_table_paths",
            ),
            trade_tables: table(
                "bedrock/schema/general/vanilla/paths.json#/definitions/trade_table_paths",
            ),
            identifiers: SortedNames::new(identifiers.iter().map(String::as_str)),
        }
    })
}

/// Files of [`CHECKED_KINDS`] among `files` (path and file type) with no
/// known use. Other kinds are skipped before anything else is read.
pub fn unused_files<'a>(
    files: impl IntoIterator<Item = (&'a str, &'a str)>,
    store: &LightningStore,
    graph: &ReferenceGraph,
    roots: &PackRoots,
    mentions: &SortedNames,
    keep: &salp_project_config::keep::KeepList,
) -> Vec<UnusedFile> {
    let vanilla = vanilla();
    let mut unused = Vec::new();
    for (path, kind) in files {
        if !CHECKED_KINDS.contains(&kind) {
            continue;
        }
        if graph
            .id(store, path)
            .is_some_and(|id| !graph.incoming(id).is_empty())
        {
            continue;
        }
        // The path inside its pack: `textures/entity/pig.png`.
        let canonical = roots.classification_path(path);
        let relative = canonical
            .split_once('/')
            .map_or(canonical.as_ref(), |(_, rest)| rest);
        let stem = relative
            .rsplit_once('.')
            .filter(|(_, extension)| !extension.contains('/'))
            .map_or(relative, |(stem, _)| stem);
        let identifiers = store.get(path).and_then(|entry| entry.data("identifier"));
        let identifiers = || identifiers.into_iter().flat_map(|values| values.iter());
        let replaces_vanilla = match kind {
            "texture" => {
                if !relative.starts_with("textures/")
                    || relative.starts_with("textures/ui/")
                    || relative.starts_with("textures/gui/")
                {
                    continue;
                }
                vanilla.textures.contains(stem)
            }
            "sound" => vanilla.sounds.contains(stem),
            "lootTable" => vanilla.loot_tables.contains(relative),
            "tradeTable" => vanilla.trade_tables.contains(relative),
            _ => identifiers().any(|identifier| vanilla.identifiers.contains(identifier)),
        };
        if replaces_vanilla {
            continue;
        }
        // `/loot … loot "entities/cow"` names `loot_tables/entities/cow.json`.
        let inner = stem.split_once('/').map(|(_, rest)| rest);
        let mentioned = [Some(relative), Some(stem), inner]
            .into_iter()
            .flatten()
            .chain(identifiers())
            .any(|name| mentions.contains(name));
        // The keep list is matched last: globs cost more than lookups.
        if mentioned || keep.keeps_file(path) {
            continue;
        }
        unused.push(UnusedFile {
            path: path.to_owned(),
            kind: kind.to_owned(),
        });
    }
    unused
}

/// Paths whose words name files: commands, scripts and JSON UI (the resource
/// pack's `ui/` folder, which the index does not follow), whose textures may
/// live anywhere under `textures/`. `path` is a classification path
/// ([`PackRoots::classification_path`]).
pub fn mentions_names(path: &str) -> bool {
    use crate::project_index::{ends_with_ignore_ascii_case, is_runtime_script};
    static UI: OnceLock<String> = OnceLock::new();
    let ui = UI.get_or_init(|| {
        let folder = salp_bedrock_data::default_pack_folder("resourcePack").unwrap_or("RP");
        format!("{folder}/ui/")
    });
    ends_with_ignore_ascii_case(path, ".mcfunction")
        || is_runtime_script(path)
        || ((ends_with_ignore_ascii_case(path, ".json")
            || ends_with_ignore_ascii_case(path, ".jsonc"))
            && path
                .get(..ui.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(ui)))
}

#[cfg(test)]
mod tests {
    #[test]
    fn mentions_come_from_commands_every_script_and_json_ui() {
        for path in [
            "BP/functions/a.mcfunction",
            "BP/scripts/main.cjs",
            "BP/scripts/main.TSX",
            "BP/scripts/main.mts",
            "RP/ui/hud_screen.json",
            "RP/UI/forms/menu.json",
            "RP/UI/forms/menu.JSONC",
        ] {
            assert!(super::mentions_names(path), "{path}");
        }
        for path in [
            "BP/entities/cow.json",
            "BP/scripts/env.d.ts",
            "RP/textures/ui/button.json",
            "BP/ui/data.json",
        ] {
            assert!(!super::mentions_names(path), "{path}");
        }
    }
}

//! Resolve build output paths from a profile's targets and `packFolder`.
//!
//! These helpers resolve named targets with no machine knowledge, so
//! `minecraft`, `minecraftPreview` and `server` fall back to [`FALLBACK_TARGET`].
//! Builds that know the machine use [`OutputTargets`] with a
//! [`TargetResolver`](crate::target::TargetResolver).

use std::collections::BTreeMap;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::canonical_path_str;

use crate::config::ProjectConfig;
use crate::profile::Profile;
use crate::target::{NoTargetResolver, OutputTargets, TargetEntry, FALLBACK_TARGET};

/// Which pack id owns `file_path` (longest matching pack root wins).
pub fn find_pack_id<'a>(config: &'a ProjectConfig, file_path: &Utf8Path) -> Option<&'a str> {
    // Called for every module: this borrows a path that is already canonical.
    let normalized = canonical_path_str(file_path.as_str());
    let mut best: Option<(&str, usize)> = None;
    for (pack_id, pack_root) in &config.packs {
        let root = pack_root.as_str();
        let matches = root.is_empty()
            || root == "."
            || normalized
                .strip_prefix(root)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
        if matches {
            let score = root.len() + usize::from(root != "." && !root.is_empty());
            if best.map(|(_, s)| score > s).unwrap_or(true) {
                best = Some((pack_id.as_str(), score));
            }
        }
    }
    best.map(|(id, _)| id)
}

/// Targets of a profile, or of a single folder override, without machine knowledge.
pub(crate) fn profile_targets(
    config: &ProjectConfig,
    profile: &Profile,
    target_override: Option<&Utf8Path>,
) -> OutputTargets {
    let entries = target_override.map(|path| [TargetEntry::Path(path.to_string())]);
    OutputTargets::for_profile(
        config,
        profile,
        entries.as_ref().map(|entries| entries.as_slice()),
        &NoTargetResolver,
        &BTreeMap::new(),
    )
}

/// Map a pack-relative output to the first destination path that takes it.
///
/// Returns `None` when no destination publishes this output's pack.
#[cfg(test)]
pub(crate) fn resolve_out_path(
    config: &ProjectConfig,
    profile: &Profile,
    relative_output: &Utf8Path,
    target_override: Option<&Utf8Path>,
) -> Option<Utf8PathBuf> {
    profile_targets(config, profile, target_override).resolve_primary(config, relative_output)
}

/// Project-relative output folders of every profile, for discovery and lint
/// to skip.
pub fn project_output_roots(config: &ProjectConfig) -> Vec<Utf8PathBuf> {
    let mut roots = vec![Utf8PathBuf::from(FALLBACK_TARGET)];
    for name in config.profile_names() {
        if let Ok(profile) = config.profile(&name) {
            roots.extend(
                profile_targets(config, &profile, None)
                    .owned_roots()
                    .into_iter()
                    .filter(|root| root.is_relative()),
            );
        }
    }
    roots.sort();
    roots.dedup();
    roots
}

/// Project folders that hold worlds: `worlds`, and those the config names.
pub fn world_folders(config: &ProjectConfig) -> impl Iterator<Item = Utf8PathBuf> + '_ {
    let named = config.worlds.iter().flatten().filter_map(|world| {
        let world = world.trim_start_matches("./");
        let folder = world.split('*').next()?.trim_end_matches('/');
        (!folder.is_empty()).then(|| folder.into())
    });
    std::iter::once("worlds".into()).chain(named)
}

/// New projects reserve the project root only. Respect an existing broader rule.
pub const TARGET_IGNORE: &str = "/target/";

pub fn ignores_target(ignore: &str) -> bool {
    ignore.lines().any(|line| {
        matches!(
            line.trim(),
            TARGET_IGNORE | "target/" | "/target" | "target"
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse_project_config;

    fn config(salp: &str) -> ProjectConfig {
        parse_project_config(&format!(
            r#"{{"name":"test","packs":{{"behaviorPack":"BP","resourcePack":"RP"}},"salp":{salp}}}"#
        ))
        .unwrap()
    }

    #[test]
    fn equivalent_root_spellings_keep_their_previous_priority() {
        let cfg = parse_project_config(r#"{"name":"demo","packs":{"a":"./","b":"."}}"#).unwrap();
        assert_eq!(find_pack_id(&cfg, Utf8Path::new("x.json")), Some("b"));
    }

    #[test]
    fn one_letter_pack_wins_over_the_project_root() {
        let cfg = parse_project_config(r#"{"name":"demo","packs":{"a":".","b":"B"},"salp":{"profiles":{"p":{"target":{"b":"out"}}}}}"#).unwrap();
        let path = Utf8Path::new("B/x.json");
        assert_eq!(find_pack_id(&cfg, path), Some("b"));
        assert_eq!(find_pack_id(&cfg, Utf8Path::new("BB/x.json")), Some("a"));
        assert_eq!(
            resolve_out_path(&cfg, &cfg.profile("p").unwrap(), path, None).unwrap(),
            "out/B/x.json"
        );
    }

    #[test]
    fn pack_name_renames_the_pack_folder() {
        let cfg =
            config(r#"{"profiles":{"p":{"target":"target/dev","packFolder":"[pack]_compiled"}}}"#);
        let profile = cfg.profile("p").unwrap();
        let out =
            resolve_out_path(&cfg, &profile, Utf8Path::new("BP/entities/main.json"), None).unwrap();
        assert_eq!(out.as_str(), "target/dev/BP_compiled/entities/main.json");
    }

    #[test]
    fn every_spelling_of_a_pack_root_finds_its_files() {
        for root in ["BP", "./BP", "./BP/", "BP//", ".//BP", "BP/.", ".\\\\BP"] {
            let cfg = parse_project_config(&format!(
                r#"{{"name":"test","packs":{{"behaviorPack":"{root}"}}}}"#
            ))
            .unwrap();
            for file in ["BP/entities/a.json", "./BP//entities/a.json"] {
                assert_eq!(
                    find_pack_id(&cfg, Utf8Path::new(file)),
                    Some("behaviorPack"),
                    "{file} in {root}"
                );
            }
            assert_eq!(find_pack_id(&cfg, Utf8Path::new("BPs/a.json")), None);
        }
    }

    #[test]
    fn unresolved_names_fall_back_to_the_project_folder() {
        let cfg = config("{}");
        let dev = cfg.profile("dev").unwrap();
        assert_eq!(
            profile_targets(&cfg, &dev, None).owned_roots(),
            vec![Utf8PathBuf::from("target/packs")]
        );
        assert_eq!(
            project_output_roots(&cfg),
            [
                Utf8PathBuf::from("target/device"),
                Utf8PathBuf::from("target/packs"),
                Utf8PathBuf::from("target/release")
            ]
        );
    }

    #[test]
    fn per_pack_target_omits_unmapped() {
        let cfg = config(r#"{"profiles":{"p":{"target":{"behaviorPack":"target/dev/bp"}}}}"#);
        let profile = cfg.profile("p").unwrap();
        assert_eq!(
            resolve_out_path(&cfg, &profile, Utf8Path::new("BP/entities/main.json"), None)
                .unwrap()
                .as_str(),
            "target/dev/bp/BP/entities/main.json"
        );
        assert!(
            resolve_out_path(&cfg, &profile, Utf8Path::new("RP/textures/a.png"), None).is_none()
        );
    }
}

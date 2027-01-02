//! Align Script API declarations with the Minecraft release a project targets.
//!
//! `@minecraft/*` beta packages publish one build per game version
//! (`2.1.0-beta.1.21.90-stable`, `2.1.0-beta.1.21.100-preview.20`) and
//! `@minecraft/vanilla-data` is versioned by the game itself. A manifest's
//! `2.1.0-beta` therefore names many builds; the project's `targetVersion`
//! picks the one for its game. Declarations are cached in one partition per
//! game build (`stable_1.21.90`), named like the vanilla pack partitions, so
//! Settings can show and remove them per Minecraft version.
use std::cmp::Ordering;

use salp_json::JsonNode;
use salp_protocol::MinecraftEdition;

/// Partition for declarations that do not belong to one game build:
/// registry metadata and ordinary npm packages.
pub(crate) const NPM_PARTITION: &str = "npm";
pub(super) const VANILLA_DATA: &str = "@minecraft/vanilla-data";

/// One Minecraft build: `1.21.90` (stable) or `1.21.100.20` (preview).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GameBuild {
    pub edition: MinecraftEdition,
    pub version: Vec<u32>,
}

impl GameBuild {
    /// A project `targetVersion`; four components name a preview build.
    pub(crate) fn parse_target(text: &str) -> Option<Self> {
        let version = numbers(text)?;
        let edition = match version.len() {
            3 => MinecraftEdition::Stable,
            4 => MinecraftEdition::Preview,
            _ => return None,
        };
        Some(Self { edition, version })
    }

    /// The game build a package version was published for, if any.
    pub(crate) fn of_package(name: &str, version: &str) -> Option<Self> {
        let suffix = if name == VANILLA_DATA {
            version
        } else if name.starts_with("@minecraft/") {
            version.split_once("-beta.")?.1
        } else {
            // Other packages' `-beta.x.y.z` versions name no game build.
            return None;
        };
        let (game, edition) = suffix.split_once('-').unwrap_or((suffix, "stable"));
        let mut version = numbers(game)?;
        if version.len() != 3 {
            return None;
        }
        let edition = if edition == "stable" {
            MinecraftEdition::Stable
        } else {
            version.push(edition.strip_prefix("preview.")?.parse().ok()?);
            MinecraftEdition::Preview
        };
        Some(Self { edition, version })
    }

    /// Cache partition, e.g. `stable_1.21.90`.
    pub fn partition(&self) -> String {
        format!("{}_{}", self.edition.as_str(), self.label())
    }

    pub fn label(&self) -> String {
        self.version
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(".")
    }
}

/// The game build named by the project's `config.json` `targetVersion`.
pub(super) fn project_target(sources: &crate::Sources) -> Option<GameBuild> {
    let config = sources.files.get(crate::sources::PROJECT_CONFIG_PATH)?;
    let document = salp_json::JsonDocument::parse_strict(config.clone(), None).ok()?;
    let config = salp_project_config::validate_project_config(document.root()?).ok()?;
    let version = config.target_version?;
    let version = version.trim();
    // `1.21` is `1.21.0`, as it is for commands.
    GameBuild::parse_target(version).or_else(|| GameBuild::parse_target(&format!("{version}.0")))
}

/// What counts for a project that names no build: preview APIs are only for
/// those that ask for them.
pub(super) fn latest_stable() -> Option<GameBuild> {
    GameBuild::parse_target(salp_project_config::latest_stable()?)
}

/// Cache partition for one package archive.
pub(super) fn archive_partition(name: &str, version: &str) -> String {
    GameBuild::of_package(name, version).map_or_else(|| NPM_PARTITION.to_owned(), |b| b.partition())
}

/// Whether `selector` names a family of per-game builds that `target` chooses
/// from: `2.1.0-beta`, or `beta` for the newest beta of the game.
pub(super) fn game_selected(name: &str, selector: &str, manifest: bool) -> bool {
    (manifest && (selector == "beta" || selector.ends_with("-beta")))
        || (name == VANILLA_DATA && selector == "latest")
}

/// The build of `candidates` (version key, its game build) for `target`: the
/// exact game build, else the newest one released before it, else the oldest
/// one after it. A stable target only falls back to preview builds when npm
/// has no stable build at all: preview APIs fail on stable Minecraft. The
/// flag is `true` for an exact match.
pub(super) fn choose<'a, T>(
    candidates: impl Iterator<Item = (&'a str, GameBuild, T)>,
    target: &GameBuild,
) -> Option<(&'a str, T, bool)> {
    let (stable, preview): (Vec<_>, Vec<_>) =
        candidates.partition(|(_, build, _)| build.edition == MinecraftEdition::Stable);
    if target.edition == MinecraftEdition::Stable && !stable.is_empty() {
        return closest(stable.into_iter(), target);
    }
    closest(stable.into_iter().chain(preview), target)
}

fn closest<'a, T>(
    candidates: impl Iterator<Item = (&'a str, GameBuild, T)>,
    target: &GameBuild,
) -> Option<(&'a str, T, bool)> {
    let mut older: Option<(&'a str, GameBuild, T)> = None;
    let mut newer: Option<(&'a str, GameBuild, T)> = None;
    for (version, build, value) in candidates {
        let after = compare(&build, target).is_gt();
        let slot = if after { &mut newer } else { &mut older };
        let better = slot.as_ref().is_none_or(|(current, current_build, _)| {
            let closer = compare(&build, current_build);
            let closer = if after { closer.reverse() } else { closer };
            closer
                .then_with(|| semver(version).cmp(&semver(current)))
                .is_gt()
        });
        if better {
            *slot = Some((version, build, value));
        }
    }
    older
        .or(newer)
        .map(|(version, build, value)| (version, value, build == *target))
}

/// Order builds by game version; a stable release follows its own previews.
fn compare(left: &GameBuild, right: &GameBuild) -> Ordering {
    left.version[..3]
        .cmp(&right.version[..3])
        .then_with(|| match (left.edition, right.edition) {
            (MinecraftEdition::Stable, MinecraftEdition::Preview) => Ordering::Greater,
            (MinecraftEdition::Preview, MinecraftEdition::Stable) => Ordering::Less,
            _ => left.version.cmp(&right.version),
        })
}

fn semver(version: &str) -> Option<semver::Version> {
    semver::Version::parse(version).ok()
}

fn numbers(text: &str) -> Option<Vec<u32>> {
    text.split('.').map(|part| part.parse().ok()).collect()
}

/// Every version in npm metadata with its game build, for `choose`.
pub(super) fn builds<'d>(
    versions: salp_json::JsonObject<'d>,
    name: &'d str,
    selector: &'d str,
    manifest: bool,
) -> impl Iterator<Item = (&'d str, GameBuild, JsonNode<'d>)> {
    versions.iter().filter_map(move |(version, value)| {
        let family = !manifest || super::manifest_version_matches(version, selector);
        let build = GameBuild::of_package(name, version)?;
        family.then_some((version, build, value))
    })
}

/// The newest beta version of `name` for exactly `target`: `2.1.0-beta`.
pub(super) fn beta_for(
    versions: salp_json::JsonObject<'_>,
    name: &str,
    target: &GameBuild,
) -> Option<String> {
    versions
        .iter()
        .filter(|(version, _)| GameBuild::of_package(name, version).as_ref() == Some(target))
        .filter_map(|(version, _)| semver(version))
        .max()
        .map(|version| format!("{}.{}.{}-beta", version.major, version.minor, version.patch))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build(name: &str, version: &str) -> GameBuild {
        GameBuild::of_package(name, version).unwrap()
    }

    #[test]
    fn a_project_target_may_leave_out_its_patch() {
        let sources = |version: &str| crate::Sources {
            files: [(
                "config.json".into(),
                format!(r#"{{"name":"t","targetVersion":"{version}","packs":{{}}}}"#).into(),
            )]
            .into(),
            config: None,
        };
        let target = |version| project_target(&sources(version)).map(|build| build.version);
        assert_eq!(target(" 1.21.90 "), Some(vec![1, 21, 90]));
        assert_eq!(target("1.21"), Some(vec![1, 21, 0]));
        assert_eq!(target(" "), None);
    }

    #[test]
    fn package_versions_name_their_game_build() {
        let stable = build("@minecraft/server", "2.1.0-beta.1.21.90-stable");
        assert_eq!(stable.partition(), "stable_1.21.90");
        let preview = build("@minecraft/server", "2.1.0-beta.1.21.100-preview.20");
        assert_eq!(preview.partition(), "preview_1.21.100.20");
        assert_eq!(build(VANILLA_DATA, "1.21.90").partition(), "stable_1.21.90");
        assert_eq!(
            build(VANILLA_DATA, "1.21.100-preview.20").partition(),
            "preview_1.21.100.20"
        );
        assert!(GameBuild::of_package("@minecraft/server", "2.0.0").is_none());
        assert!(GameBuild::of_package("left-pad", "3.0.0-beta.1.2.3").is_none());
        assert_eq!(
            archive_partition("@minecraft/common", "1.2.0"),
            NPM_PARTITION
        );
    }

    #[test]
    fn targets_choose_their_build_or_the_newest_older_one() {
        let versions = [
            "2.1.0-beta.1.21.80-stable",
            "2.1.0-beta.1.21.90-preview.25",
            "2.1.0-beta.1.21.90-stable",
            "2.1.0-beta.1.21.100-preview.20",
        ];
        let pick = |target: &str| {
            let target = GameBuild::parse_target(target).unwrap();
            choose(
                versions
                    .iter()
                    .map(|v| (*v, build("@minecraft/server", v), ())),
                &target,
            )
            .map(|(version, _, exact)| (version, exact))
        };
        assert_eq!(pick("1.21.90"), Some(("2.1.0-beta.1.21.90-stable", true)));
        assert_eq!(
            pick("1.21.100.20"),
            Some(("2.1.0-beta.1.21.100-preview.20", true))
        );
        assert_eq!(pick("1.21.95"), Some(("2.1.0-beta.1.21.90-stable", false)));
        assert_eq!(
            pick("1.21.90.30"),
            Some(("2.1.0-beta.1.21.90-preview.25", false))
        );
        assert_eq!(pick("1.21.70"), Some(("2.1.0-beta.1.21.80-stable", false)));
        // One game has several betas of a module; the newest wins on both sides.
        let betas = [
            "2.0.0-beta.1.21.80-stable",
            "1.18.0-beta.1.21.80-stable",
            "3.0.0-beta.1.21.90-stable",
        ];
        for target in ["1.21.70", "1.21.80", "1.21.85"] {
            let target = GameBuild::parse_target(target).unwrap();
            let builds = betas
                .iter()
                .map(|v| (*v, build("@minecraft/server", v), ()));
            let (version, ..) = choose(builds, &target).unwrap();
            assert_eq!(version, betas[0]);
        }
        // A stable target never gets preview-only APIs while a stable build exists.
        assert_eq!(pick("1.21.100"), Some(("2.1.0-beta.1.21.90-stable", false)));
        let previews = ["2.1.0-beta.1.21.100-preview.20"];
        let target = GameBuild::parse_target("1.21.100").unwrap();
        assert_eq!(
            choose(
                previews
                    .iter()
                    .map(|v| (*v, build("@minecraft/server", v), ())),
                &target,
            )
            .map(|(version, _, exact)| (version, exact)),
            Some(("2.1.0-beta.1.21.100-preview.20", false))
        );
    }
}

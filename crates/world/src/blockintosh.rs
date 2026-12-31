//! Blockintosh (<https://blockintosh.org>) runs Minecraft for Windows on macOS.
//! Every Blockintosh profile has a Minecraft of its own, whose folders are laid
//! out as in the app data of a Windows account.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::installs::AppData;

/// Blockintosh's data folder, in the user's home.
pub(crate) const DATA_FOLDER: &str = "Library/Application Support/BedrockOnMacOS";

/// The Wine folders a profile can have, those of current runtimes first.
const RUNTIMES: [&str; 5] = [
    "mcsoda-x64",
    "metalsharp-fex",
    "gamehub-x64",
    "gamehub-fex",
    "gamehub-10",
];

/// The app data of every profile: the default profile first, then by name.
pub(crate) fn app_data(data: &Path) -> Vec<AppData> {
    if !data.is_dir() {
        return Vec::new();
    }
    let default = ("Default".to_owned(), data.join("default"));
    std::iter::once(default)
        .chain(added_profiles(&data.join("profiles")))
        .flat_map(|(name, folder)| profile_app_data(&name, &folder))
        .collect()
}

/// `profile.json` of a profile the user added.
#[derive(Deserialize)]
struct Profile {
    id: String,
    name: String,
}

/// Name and folder of each profile Blockintosh offers. It skips a folder whose
/// `profile.json` is broken or belongs to another folder, so Salp does too.
fn added_profiles(profiles: &Path) -> Vec<(String, PathBuf)> {
    let mut found: Vec<_> = subfolders(profiles)
        .into_iter()
        .filter_map(|folder| {
            let json = std::fs::read(folder.join("profile.json")).ok()?;
            let profile: Profile = serde_json::from_slice(&json).ok()?;
            (folder.file_name()? == profile.id.as_str()).then_some((profile.name, folder))
        })
        .collect();
    found.sort();
    found
}

fn profile_app_data(name: &str, folder: &Path) -> Vec<AppData> {
    let profile = Some(name.to_owned());
    // Newer versions move the data of all runtimes here at the next launch and
    // leave links to it behind, so the Wine folders have nothing to add.
    let shared = folder.join("shared-content");
    if shared.is_dir() {
        return vec![AppData {
            profile,
            roaming: Some(shared),
            local: None,
        }];
    }
    RUNTIMES
        .iter()
        .flat_map(|runtime| {
            subfolders(&folder.join("prefixes").join(runtime).join("drive_c/users"))
        })
        .map(|user| AppData {
            profile: profile.clone(),
            roaming: Some(user.join("AppData/Roaming")),
            local: Some(user.join("AppData/Local")),
        })
        .collect()
}

/// The folders in `folder` by name, without links.
fn subfolders(folder: &Path) -> Vec<PathBuf> {
    let mut found: Vec<_> = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .collect();
    found.sort();
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discover::{pick_minecraft_root, world_roots_in};
    use crate::installs::{
        detect_minecraft_installs_in, log_folders_in, InstallEnvironment, MinecraftTargets,
    };
    use salp_project_config::{TargetName, TargetResolver};
    use salp_protocol::{MachineSettings, MinecraftEdition, MinecraftLauncher};

    const ID: &str = "0b0e7a52-6d0f-4c39-9a55-0d2f6f1f8a11";
    const OTHER_ID: &str = "f3c1a4de-2b7c-4a0e-8a3e-5b8f0c9d7e22";
    const PACKS: &str = "Users/Shared/games/com.mojang";
    const WORLDS: &str = "Users/123/games/com.mojang/minecraftWorlds";

    /// A home folder with a Blockintosh data folder.
    struct Mac(tempfile::TempDir);

    impl Mac {
        fn new() -> Self {
            Self(tempfile::tempdir().unwrap())
        }

        fn environment(&self) -> InstallEnvironment {
            InstallEnvironment {
                os: "macos",
                home: Some(self.0.path().to_owned()),
                ..InstallEnvironment::default()
            }
        }

        fn data(&self) -> PathBuf {
            self.0.path().join(DATA_FOLDER)
        }

        fn folder(&self, path: impl AsRef<Path>) -> PathBuf {
            let folder = self.data().join(path);
            std::fs::create_dir_all(&folder).unwrap();
            folder
        }

        fn profile_json(&self, folder: &str, json: &str) {
            let profile = self.folder(format!("profiles/{folder}"));
            std::fs::write(profile.join("profile.json"), json).unwrap();
        }

        fn profile(&self, id: &str, name: &str) {
            self.profile_json(id, &format!(r#"{{"id":"{id}","name":"{name}"}}"#));
        }

        /// Profile, edition and `com.mojang` of what Salp finds.
        fn installs(&self) -> Vec<(String, MinecraftEdition, PathBuf)> {
            detect_minecraft_installs_in(&self.environment())
                .into_iter()
                .map(|install| {
                    assert_eq!(install.launcher, MinecraftLauncher::Blockintosh);
                    (
                        install.profile.unwrap(),
                        install.edition,
                        install.com_mojang,
                    )
                })
                .collect()
        }

        fn worlds(&self) -> Vec<PathBuf> {
            world_roots_in(&self.environment())
                .into_iter()
                .map(|root| root.path)
                .collect()
        }
    }

    #[test]
    fn finds_nothing_without_blockintosh() {
        let mac = Mac::new();
        assert!(mac.installs().is_empty());
        assert!(mac.worlds().is_empty());
        // Installed, but Minecraft never ran.
        mac.folder("default/prefixes/mcsoda-x64/drive_c/users/crossover");
        assert!(mac.installs().is_empty());
        assert!(mac.worlds().is_empty());
    }

    #[test]
    fn finds_release_and_preview_with_worlds_and_logs() {
        let mac = Mac::new();
        let shared = mac.folder("default/shared-content");
        let release = shared.join("Minecraft Bedrock");
        let preview = shared.join("Minecraft Bedrock Preview");
        for edition in [&release, &preview] {
            mac.folder(edition.join(PACKS));
            mac.folder(edition.join(WORLDS));
        }
        assert_eq!(
            mac.installs(),
            [
                (
                    "Default".into(),
                    MinecraftEdition::Stable,
                    release.join(PACKS)
                ),
                (
                    "Default".into(),
                    MinecraftEdition::Preview,
                    preview.join(PACKS)
                ),
            ]
        );
        let worlds = world_roots_in(&mac.environment());
        assert_eq!(worlds.len(), 2);
        assert_eq!(
            (&worlds[0].path, worlds[0].preview),
            (&release.join(WORLDS), false)
        );
        assert_eq!(
            (&worlds[1].path, worlds[1].preview),
            (&preview.join(WORLDS), true)
        );
        let logs = log_folders_in(&mac.environment());
        assert!(logs.contains(&release.join("logs")));
        assert!(logs.contains(&preview.join("logs")));
    }

    #[test]
    fn the_default_profile_comes_first_then_the_others_by_name() {
        let mac = Mac::new();
        mac.profile(ID, "Survival");
        mac.profile(OTHER_ID, "Building");
        let edition = "shared-content/Minecraft Bedrock";
        let mut worlds = Vec::new();
        for profile in [
            format!("profiles/{ID}"),
            format!("profiles/{OTHER_ID}"),
            "default".into(),
        ] {
            mac.folder(format!("{profile}/{edition}/{PACKS}"));
            worlds.push(mac.folder(format!("{profile}/{edition}/{WORLDS}")));
        }
        let names: Vec<_> = mac.installs().into_iter().map(|found| found.0).collect();
        assert_eq!(names, ["Default", "Building", "Survival"]);

        // Builds and copied worlds go to the same profile.
        let installs = detect_minecraft_installs_in(&mac.environment());
        let builds = MinecraftTargets::resolve(&MachineSettings::default(), &installs)
            .resolve(TargetName::Minecraft)
            .unwrap();
        assert!(builds.as_std_path().starts_with(mac.data().join("default")));
        let roots = world_roots_in(&mac.environment());
        assert_eq!(roots.len(), 3);
        assert_eq!(pick_minecraft_root(&roots).unwrap(), worlds[2]);
    }

    #[test]
    fn skips_removed_and_broken_profiles() {
        let mac = Mac::new();
        let edition = format!("shared-content/Minecraft Bedrock/{PACKS}");
        mac.folder(format!("removed-profiles/{ID}/{edition}"));
        mac.profile_json("broken", "{");
        mac.profile_json("nameless", r#"{"id":"nameless"}"#);
        mac.profile_json("copy", &format!(r#"{{"id":"{ID}","name":"Copy"}}"#));
        for folder in ["broken", "nameless", "copy", "without-json"] {
            mac.folder(format!("profiles/{folder}/{edition}"));
        }
        assert!(mac.installs().is_empty());
        // They don't hide a profile that works.
        mac.profile(ID, "Survival");
        mac.folder(format!("profiles/{ID}/{edition}"));
        assert_eq!(mac.installs().len(), 1);
    }

    #[test]
    fn finds_the_folders_of_older_versions() {
        let mac = Mac::new();
        let user = mac.folder("default/prefixes/mcsoda-x64/drive_c/users/crossover/AppData");
        let release = user.join("Roaming/Minecraft Bedrock");
        let preview = user.join(
            "Local/Packages/Microsoft.MinecraftWindowsBeta_8wekyb3d8bbwe/LocalState/games/com.mojang",
        );
        mac.folder(release.join(PACKS));
        mac.folder(release.join(WORLDS));
        mac.folder(preview.join("minecraftWorlds"));
        assert_eq!(
            mac.installs(),
            [
                (
                    "Default".into(),
                    MinecraftEdition::Stable,
                    release.join(PACKS)
                ),
                ("Default".into(), MinecraftEdition::Preview, preview.clone()),
            ]
        );
        assert_eq!(
            mac.worlds(),
            [release.join(WORLDS), preview.join("minecraftWorlds")]
        );
    }

    #[cfg(unix)]
    #[test]
    fn lists_a_moved_folder_once() {
        let mac = Mac::new();
        let release = mac.folder("default/shared-content/Minecraft Bedrock");
        mac.folder(release.join(PACKS));
        mac.folder(release.join(WORLDS));
        for runtime in ["mcsoda-x64", "metalsharp-fex"] {
            let roaming = mac.folder(format!(
                "default/prefixes/{runtime}/drive_c/users/crossover/AppData/Roaming"
            ));
            std::os::unix::fs::symlink(&release, roaming.join("Minecraft Bedrock")).unwrap();
        }
        assert_eq!(mac.installs().len(), 1);
        assert_eq!(mac.worlds(), [release.join(WORLDS)]);
    }

    #[test]
    fn mcpelauncher_and_a_chosen_folder_still_come_first() {
        let mac = Mac::new();
        let edition = "default/shared-content/Minecraft Bedrock";
        mac.folder(format!("{edition}/{PACKS}"));
        mac.folder(format!("{edition}/{WORLDS}"));
        let mcpelauncher = mac
            .0
            .path()
            .join("Library/Application Support/mcpelauncher/games/com.mojang");
        let chosen = mac.0.path().join("chosen/com.mojang");
        for folder in [&mcpelauncher, &chosen] {
            std::fs::create_dir_all(folder.join("minecraftWorlds")).unwrap();
        }
        let first = |environment: &InstallEnvironment| {
            let installs = detect_minecraft_installs_in(environment);
            let world = pick_minecraft_root(&world_roots_in(environment)).unwrap();
            assert_eq!(world, installs[0].com_mojang.join("minecraftWorlds"));
            (installs[0].launcher, installs[0].com_mojang.clone())
        };
        let mut environment = mac.environment();
        assert_eq!(
            first(&environment),
            (MinecraftLauncher::Mcpelauncher, mcpelauncher)
        );
        environment.override_path = Some(chosen.clone());
        assert_eq!(
            first(&environment),
            (MinecraftLauncher::Environment, chosen)
        );
    }

    #[test]
    fn follows_a_moved_data_folder() {
        let mac = Mac::new();
        let moved = mac.0.path().join("Games/Blockintosh");
        let packs = moved
            .join("default/shared-content/Minecraft Bedrock")
            .join(PACKS);
        std::fs::create_dir_all(&packs).unwrap();
        let installs = detect_minecraft_installs_in(&InstallEnvironment {
            blockintosh_data: Some(moved),
            ..mac.environment()
        });
        assert_eq!(installs.len(), 1);
        assert_eq!(installs[0].com_mojang, packs);
    }
}

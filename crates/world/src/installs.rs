//! Find the Minecraft installs on this computer and resolve the `minecraft`
//! and `minecraftPreview` build targets to them.

use salp_syntax::Order as _;
use std::path::{Path, PathBuf};

use salp_project_config::{TargetName, TargetResolver};
use salp_protocol::{
    MachineSettings, MachineTarget, MinecraftEdition, MinecraftInstall, MinecraftLauncher,
};

const GDK_RELEASE: &str = "Minecraft Bedrock";
const GDK_PREVIEW: &str = "Minecraft Bedrock Preview";
const UWP_RELEASE: &str = "Microsoft.MinecraftUWP_8wekyb3d8bbwe";
const UWP_PREVIEW: &str = "Microsoft.MinecraftWindowsBeta_8wekyb3d8bbwe";

/// The parts of the environment install detection reads, so tests can supply their own.
#[derive(Debug, Clone, Default)]
pub struct InstallEnvironment {
    pub os: &'static str,
    pub override_path: Option<PathBuf>,
    pub app_data: Option<PathBuf>,
    pub local_app_data: Option<PathBuf>,
    pub home: Option<PathBuf>,
}

impl InstallEnvironment {
    pub fn current() -> Self {
        let var = |name: &str| std::env::var_os(name).map(PathBuf::from);
        Self {
            os: std::env::consts::OS,
            override_path: var("SALP_COM_MOJANG_PATH"),
            app_data: var("APPDATA"),
            local_app_data: var("LOCALAPPDATA"),
            home: var("HOME").or_else(|| var("USERPROFILE")),
        }
    }
}

fn com_mojang_from_override(path: &Path) -> PathBuf {
    if path
        .file_name()
        .is_some_and(|name| name == "minecraftWorlds")
    {
        path.parent().map(Path::to_path_buf).unwrap_or_default()
    } else {
        path.to_path_buf()
    }
}

fn candidates(env: &InstallEnvironment) -> Vec<(MinecraftEdition, MinecraftLauncher, PathBuf)> {
    use MinecraftEdition::{Preview, Stable};
    let mut out = Vec::new();
    if let Some(path) = &env.override_path {
        out.push((
            Stable,
            MinecraftLauncher::Environment,
            com_mojang_from_override(path),
        ));
    }
    match env.os {
        "windows" => {
            if let Some(app_data) = &env.app_data {
                for (edition, folder) in [(Stable, GDK_RELEASE), (Preview, GDK_PREVIEW)] {
                    out.push((
                        edition,
                        MinecraftLauncher::Gdk,
                        app_data.join(folder).join("Users/Shared/games/com.mojang"),
                    ));
                }
            }
            if let Some(local) = &env.local_app_data {
                for (edition, package) in [(Stable, UWP_RELEASE), (Preview, UWP_PREVIEW)] {
                    out.push((
                        edition,
                        MinecraftLauncher::Uwp,
                        local
                            .join("Packages")
                            .join(package)
                            .join("LocalState/games/com.mojang"),
                    ));
                }
            }
        }
        "macos" => {
            if let Some(home) = &env.home {
                for rel in [
                    "Library/Application Support/mcpelauncher/games/com.mojang",
                    "Library/Application Support/Minecraft/games/com.mojang",
                ] {
                    out.push((Stable, MinecraftLauncher::Mcpelauncher, home.join(rel)));
                }
            }
        }
        "linux" => {
            if let Some(home) = &env.home {
                for rel in [
                    ".var/app/io.mrarm.mcpelauncher/data/mcpelauncher/games/com.mojang",
                    ".local/share/mcpelauncher/games/com.mojang",
                ] {
                    out.push((Stable, MinecraftLauncher::Mcpelauncher, home.join(rel)));
                }
            }
        }
        _ => {}
    }
    out
}

/// Every `com.mojang` folder Minecraft reads development packs from, best match first.
///
/// On Windows the GDK folder of an edition hides that edition's older Store folder,
/// which the game no longer reads after it moved.
pub fn detect_minecraft_installs_in(env: &InstallEnvironment) -> Vec<MinecraftInstall> {
    let mut installs: Vec<MinecraftInstall> = Vec::new();
    let mut gdk_editions = Vec::new();
    for (edition, launcher, com_mojang) in candidates(env) {
        if !com_mojang.is_dir() {
            continue;
        }
        // A matching environment override wins the display slot, but the
        // physical GDK install still supersedes the older Store location.
        if launcher == MinecraftLauncher::Gdk {
            gdk_editions.push(edition);
        }
        let shadowed = launcher == MinecraftLauncher::Uwp && gdk_editions.contains(&edition);
        if shadowed
            || installs
                .iter()
                .any(|install| install.com_mojang == com_mojang)
        {
            continue;
        }
        installs.push(MinecraftInstall {
            edition,
            launcher,
            com_mojang,
        });
    }
    installs
}

pub fn detect_minecraft_installs() -> Vec<MinecraftInstall> {
    detect_minecraft_installs_in(&InstallEnvironment::current())
}

/// Resolves `minecraft` and `minecraftPreview` on this computer:
/// `SALP_COM_MOJANG_PATH` (release only), then the machine settings, then the
/// first detected install of the edition.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MinecraftTargets {
    release: Option<camino::Utf8PathBuf>,
    preview: Option<camino::Utf8PathBuf>,
}

impl MinecraftTargets {
    pub fn detect() -> Self {
        Self::resolve(
            &crate::machine::read_machine_settings(),
            &detect_minecraft_installs(),
        )
    }

    /// The first install of each edition, in detection order.
    pub fn from_installs(installs: &[MinecraftInstall]) -> Self {
        Self::resolve(&MachineSettings::default(), installs)
    }

    pub fn resolve(settings: &MachineSettings, installs: &[MinecraftInstall]) -> Self {
        let utf8 = |path: &Path| camino::Utf8PathBuf::from_path_buf(path.to_owned()).ok();
        let pick = |edition, setting: &MachineTarget| {
            let environment = installs.iter().find(|install| {
                install.edition == edition && install.launcher == MinecraftLauncher::Environment
            });
            if let Some(install) = environment {
                return utf8(&install.com_mojang);
            }
            match setting {
                MachineTarget::Off => None,
                // A blank folder is no folder, and a removed or unplugged one
                // isn't recreated by builds: they fall back instead.
                MachineTarget::Folder { path } if !path.is_dir() => None,
                MachineTarget::Folder { path } => utf8(path),
                MachineTarget::Auto => installs
                    .iter()
                    .find(|install| install.edition == edition)
                    .and_then(|install| utf8(&install.com_mojang)),
            }
        };
        Self {
            release: pick(MinecraftEdition::Stable, &settings.minecraft),
            preview: pick(MinecraftEdition::Preview, &settings.minecraft_preview),
        }
    }
}

impl TargetResolver for MinecraftTargets {
    fn resolve(&self, name: TargetName) -> Option<camino::Utf8PathBuf> {
        match name {
            TargetName::Minecraft => self.release.clone(),
            TargetName::MinecraftPreview => self.preview.clone(),
            TargetName::Server | TargetName::Device => None,
        }
    }
}

/// Windows `minecraftWorlds` folders by edition. GDK keeps worlds per account (packs
/// live in `Shared`); an edition's old Store folder counts only without a GDK one.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn windows_world_roots(
    app_data: Option<&Path>,
    local_app_data: Option<&Path>,
) -> Vec<(MinecraftEdition, PathBuf)> {
    let mut out = Vec::new();
    for (edition, gdk, uwp) in [
        (MinecraftEdition::Stable, GDK_RELEASE, UWP_RELEASE),
        (MinecraftEdition::Preview, GDK_PREVIEW, UWP_PREVIEW),
    ] {
        let mut accounts: Vec<PathBuf> = app_data
            .and_then(|app_data| std::fs::read_dir(app_data.join(gdk).join("Users")).ok())
            .into_iter()
            .flatten()
            .flatten()
            .filter(|user| user.file_name() != "Shared")
            .map(|user| user.path().join("games/com.mojang/minecraftWorlds"))
            .filter(|worlds| worlds.is_dir())
            .collect();
        accounts.order();
        if accounts.is_empty() {
            let store = local_app_data.map(|local| {
                local
                    .join("Packages")
                    .join(uwp)
                    .join("LocalState/games/com.mojang/minecraftWorlds")
            });
            accounts.extend(store.filter(|worlds| worlds.is_dir()));
        }
        out.extend(accounts.into_iter().map(|worlds| (edition, worlds)));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_each_edition_to_its_first_install() {
        let install = |edition, path: &str| MinecraftInstall {
            edition,
            launcher: MinecraftLauncher::Gdk,
            com_mojang: PathBuf::from(path),
        };
        let targets = MinecraftTargets::from_installs(&[
            install(MinecraftEdition::Preview, "/preview"),
            install(MinecraftEdition::Stable, "/release"),
            install(MinecraftEdition::Stable, "/older"),
        ]);
        assert_eq!(targets.resolve(TargetName::Minecraft).unwrap(), "/release");
        assert_eq!(
            targets.resolve(TargetName::MinecraftPreview).unwrap(),
            "/preview"
        );
        assert_eq!(targets.resolve(TargetName::Server), None);
        let targets = MinecraftTargets::from_installs(&[]);
        assert_eq!(targets.resolve(TargetName::Minecraft), None);
    }

    #[test]
    fn machine_settings_choose_or_turn_off_each_edition_below_the_environment() {
        let install = |edition, launcher, path: &str| MinecraftInstall {
            edition,
            launcher,
            com_mojang: PathBuf::from(path),
        };
        let installs = [
            install(MinecraftEdition::Stable, MinecraftLauncher::Gdk, "/release"),
            install(
                MinecraftEdition::Preview,
                MinecraftLauncher::Gdk,
                "/preview",
            ),
        ];
        let custom = tempfile::tempdir().unwrap();
        let settings = MachineSettings {
            minecraft: MachineTarget::Folder {
                path: custom.path().to_path_buf(),
            },
            minecraft_preview: MachineTarget::Off,
            ..MachineSettings::default()
        };
        let targets = MinecraftTargets::resolve(&settings, &installs);
        assert_eq!(
            targets.resolve(TargetName::Minecraft).unwrap(),
            camino::Utf8Path::from_path(custom.path()).unwrap()
        );
        // A folder that is gone, such as an unplugged drive, falls back.
        let gone = MachineSettings {
            minecraft: MachineTarget::Folder {
                path: custom.path().join("unplugged"),
            },
            minecraft_preview: MachineTarget::Off,
            ..MachineSettings::default()
        };
        assert_eq!(
            MinecraftTargets::resolve(&gone, &installs).resolve(TargetName::Minecraft),
            None
        );
        assert_eq!(targets.resolve(TargetName::MinecraftPreview), None);
        let mut with_environment = installs.to_vec();
        with_environment.insert(
            0,
            install(
                MinecraftEdition::Stable,
                MinecraftLauncher::Environment,
                "/env",
            ),
        );
        let targets = MinecraftTargets::resolve(&settings, &with_environment);
        assert_eq!(targets.resolve(TargetName::Minecraft).unwrap(), "/env");
    }

    #[test]
    fn detects_gdk_release_and_preview_and_hides_superseded_store_folders() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("Roaming");
        let local = temp.path().join("Local");
        let gdk = app_data.join("Minecraft Bedrock/Users/Shared/games/com.mojang");
        let uwp_release = local.join(format!(
            "Packages/{UWP_RELEASE}/LocalState/games/com.mojang"
        ));
        let uwp_preview = local.join(format!(
            "Packages/{UWP_PREVIEW}/LocalState/games/com.mojang"
        ));
        for path in [&gdk, &uwp_release, &uwp_preview] {
            std::fs::create_dir_all(path).unwrap();
        }
        for (override_path, launcher) in [
            (None, MinecraftLauncher::Gdk),
            (Some(gdk.clone()), MinecraftLauncher::Environment),
        ] {
            let installs = detect_minecraft_installs_in(&InstallEnvironment {
                os: "windows",
                override_path,
                app_data: Some(app_data.clone()),
                local_app_data: Some(local.clone()),
                ..InstallEnvironment::default()
            });
            assert_eq!(
                installs,
                [
                    MinecraftInstall {
                        edition: MinecraftEdition::Stable,
                        launcher,
                        com_mojang: gdk.clone(),
                    },
                    MinecraftInstall {
                        edition: MinecraftEdition::Preview,
                        launcher: MinecraftLauncher::Uwp,
                        com_mojang: uwp_preview.clone(),
                    }
                ]
            );
        }
    }

    #[test]
    fn an_override_on_gdk_preview_does_not_revive_the_store_preview() {
        let temp = tempfile::tempdir().unwrap();
        let gdk = temp
            .path()
            .join(GDK_PREVIEW)
            .join("Users/Shared/games/com.mojang");
        let store = temp
            .path()
            .join("Packages")
            .join(UWP_PREVIEW)
            .join("LocalState/games/com.mojang");
        std::fs::create_dir_all(&gdk).unwrap();
        std::fs::create_dir_all(&store).unwrap();
        let installs = detect_minecraft_installs_in(&InstallEnvironment {
            os: "windows",
            override_path: Some(gdk.clone()),
            app_data: Some(temp.path().to_owned()),
            local_app_data: Some(temp.path().to_owned()),
            ..InstallEnvironment::default()
        });
        assert_eq!(installs.len(), 1);
        assert_eq!(installs[0].com_mojang, gdk);
        assert_eq!(installs[0].launcher, MinecraftLauncher::Environment);
    }

    #[test]
    fn detects_mcpelauncher_and_the_override() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let launcher = home.join(".local/share/mcpelauncher/games/com.mojang");
        std::fs::create_dir_all(&launcher).unwrap();
        let custom = temp.path().join("custom/com.mojang");
        std::fs::create_dir_all(custom.join("minecraftWorlds")).unwrap();
        let installs = detect_minecraft_installs_in(&InstallEnvironment {
            os: "linux",
            override_path: Some(custom.join("minecraftWorlds")),
            home: Some(home),
            ..InstallEnvironment::default()
        });
        assert_eq!(
            installs
                .iter()
                .map(|install| (install.launcher, install.com_mojang.clone()))
                .collect::<Vec<_>>(),
            [
                (MinecraftLauncher::Environment, custom),
                (MinecraftLauncher::Mcpelauncher, launcher)
            ]
        );
    }

    #[test]
    fn lists_gdk_worlds_per_account_and_hides_superseded_store_worlds() {
        let temp = tempfile::tempdir().unwrap();
        let roaming = temp.path().join("Roaming");
        let local = temp.path().join("Local");
        let users = roaming.join("Minecraft Bedrock/Users");
        std::fs::create_dir_all(users.join("Shared/games/com.mojang/minecraftWorlds")).unwrap();
        std::fs::create_dir_all(users.join("1234/games/com.mojang/minecraftWorlds")).unwrap();
        let store = |package: &str| {
            local.join(format!(
                "Packages/{package}/LocalState/games/com.mojang/minecraftWorlds"
            ))
        };
        std::fs::create_dir_all(store(UWP_RELEASE)).unwrap();
        std::fs::create_dir_all(store(UWP_PREVIEW)).unwrap();
        assert_eq!(
            windows_world_roots(Some(&roaming), Some(&local)),
            [
                (
                    MinecraftEdition::Stable,
                    users.join("1234/games/com.mojang/minecraftWorlds")
                ),
                (MinecraftEdition::Preview, store(UWP_PREVIEW))
            ]
        );
    }
}

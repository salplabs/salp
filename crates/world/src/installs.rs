//! Find the Minecraft installs on this computer and resolve the `minecraft`
//! and `minecraftPreview` build targets to them.

use std::path::{Path, PathBuf};

use salp_project_config::{TargetName, TargetResolver};
use salp_protocol::{
    MachineSettings, MachineTarget, MinecraftEdition, MinecraftInstall, MinecraftLauncher,
};

use crate::blockintosh;

const GDK_RELEASE: &str = "Minecraft Bedrock";
const GDK_PREVIEW: &str = "Minecraft Bedrock Preview";
const UWP_RELEASE: &str = "Microsoft.MinecraftUWP_8wekyb3d8bbwe";
const UWP_PREVIEW: &str = "Microsoft.MinecraftWindowsBeta_8wekyb3d8bbwe";

/// Each edition with its GDK folder and its older Store package.
const EDITIONS: [(MinecraftEdition, &str, &str); 2] = [
    (MinecraftEdition::Stable, GDK_RELEASE, UWP_RELEASE),
    (MinecraftEdition::Preview, GDK_PREVIEW, UWP_PREVIEW),
];

/// Where packs are in the data folder of a GDK edition.
const GDK_PACKS: &str = "Users/Shared/games/com.mojang";

/// The parts of the environment install detection reads, so tests can supply their own.
#[derive(Debug, Clone, Default)]
pub struct InstallEnvironment {
    pub os: &'static str,
    pub override_path: Option<PathBuf>,
    pub app_data: Option<PathBuf>,
    pub local_app_data: Option<PathBuf>,
    pub home: Option<PathBuf>,
    /// Set when Blockintosh keeps its data outside its usual folder.
    pub blockintosh_data: Option<PathBuf>,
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
            blockintosh_data: var("BOM_DATA_DIR"),
        }
    }

    /// The `com.mojang` folder of `SALP_COM_MOJANG_PATH`, which may also name
    /// the `minecraftWorlds` folder in it.
    pub(crate) fn chosen_com_mojang(&self) -> Option<PathBuf> {
        let path = self.override_path.as_deref()?;
        if path.ends_with("minecraftWorlds") {
            path.parent().map(Path::to_path_buf)
        } else {
            Some(path.to_path_buf())
        }
    }

    /// The `com.mojang` folders mcpelauncher may use.
    pub(crate) fn mcpelauncher_folders(&self) -> Vec<PathBuf> {
        let folders: &[&str] = match self.os {
            "macos" => &[
                "Library/Application Support/mcpelauncher/games/com.mojang",
                "Library/Application Support/Minecraft/games/com.mojang",
            ],
            "linux" => &[
                ".var/app/io.mrarm.mcpelauncher/data/mcpelauncher/games/com.mojang",
                ".local/share/mcpelauncher/games/com.mojang",
            ],
            _ => &[],
        };
        let home = self.home.iter();
        home.flat_map(|home| folders.iter().map(|folder| home.join(folder)))
            .collect()
    }

    /// Where Minecraft for Windows keeps its data, best match first.
    pub(crate) fn app_data(&self) -> Vec<AppData> {
        match self.os {
            "windows" => vec![AppData {
                profile: None,
                roaming: self.app_data.clone(),
                local: self.local_app_data.clone(),
            }],
            "macos" => {
                let usual = || Some(self.home.as_ref()?.join(blockintosh::DATA_FOLDER));
                self.blockintosh_data
                    .clone()
                    .or_else(usual)
                    .map(|data| blockintosh::app_data(&data))
                    .unwrap_or_default()
            }
            _ => Vec::new(),
        }
    }
}

/// The app data folders of one Windows account, or of one Blockintosh profile,
/// which has the same folders in them.
#[derive(Debug)]
pub(crate) struct AppData {
    /// The name of the Blockintosh profile.
    pub(crate) profile: Option<String>,
    /// `%APPDATA%`, with the GDK editions.
    pub(crate) roaming: Option<PathBuf>,
    /// `%LOCALAPPDATA%`, with the older Store editions.
    pub(crate) local: Option<PathBuf>,
}

impl AppData {
    /// The installed editions. The GDK folder of an edition hides that edition's
    /// older Store folder, which the game no longer reads after it moved.
    fn installs(&self) -> impl Iterator<Item = MinecraftInstall> + '_ {
        EDITIONS.into_iter().filter_map(|(edition, gdk, uwp)| {
            let gdk = self
                .roaming
                .as_ref()
                .map(|roaming| (MinecraftLauncher::Gdk, roaming.join(gdk).join(GDK_PACKS)));
            let uwp = self
                .local
                .as_ref()
                .map(|local| (MinecraftLauncher::Uwp, store_com_mojang(local, uwp)));
            let (launcher, com_mojang) = [gdk, uwp]
                .into_iter()
                .flatten()
                .find(|(_, com_mojang)| com_mojang.is_dir())?;
            Some(MinecraftInstall {
                edition,
                launcher: match self.profile {
                    Some(_) => MinecraftLauncher::Blockintosh,
                    None => launcher,
                },
                profile: self.profile.clone(),
                com_mojang,
            })
        })
    }

    /// The `minecraftWorlds` folders by edition. GDK keeps worlds per account (packs
    /// live in `Shared`); an edition's old Store folder counts only without a GDK one.
    pub(crate) fn world_roots(&self) -> Vec<(MinecraftEdition, PathBuf)> {
        let mut out = Vec::new();
        for (edition, gdk, uwp) in EDITIONS {
            let mut accounts: Vec<PathBuf> = self
                .roaming
                .as_ref()
                .and_then(|roaming| std::fs::read_dir(roaming.join(gdk).join("Users")).ok())
                .into_iter()
                .flatten()
                .flatten()
                .filter(|user| user.file_name() != "Shared")
                .map(|user| user.path().join("games/com.mojang/minecraftWorlds"))
                .filter(|worlds| worlds.is_dir())
                .collect();
            accounts.sort();
            if accounts.is_empty() {
                let store = self
                    .local
                    .as_ref()
                    .map(|local| store_com_mojang(local, uwp).join("minecraftWorlds"));
                accounts.extend(store.filter(|worlds| worlds.is_dir()));
            }
            out.extend(accounts.into_iter().map(|worlds| (edition, worlds)));
        }
        out
    }

    /// The folders the editions write content logs to, whether they exist or not.
    fn log_folders(&self) -> Vec<PathBuf> {
        let gdk = self
            .roaming
            .iter()
            .flat_map(|roaming| EDITIONS.map(|(_, gdk, _)| roaming.join(gdk).join("logs")));
        let store = self
            .local
            .iter()
            .filter_map(|local| std::fs::read_dir(local.join("Packages")).ok())
            .flatten()
            .flatten()
            .filter(|package| {
                let name = package.file_name();
                name.to_string_lossy().starts_with("Microsoft.Minecraft")
            })
            .map(|package| package.path().join("LocalState/logs"));
        gdk.chain(store).collect()
    }
}

fn store_com_mojang(local: &Path, package: &str) -> PathBuf {
    local
        .join("Packages")
        .join(package)
        .join("LocalState/games/com.mojang")
}

/// Every `com.mojang` folder Minecraft reads development packs from, best match first:
/// `SALP_COM_MOJANG_PATH`, mcpelauncher, then Windows or the Blockintosh profiles.
pub fn detect_minecraft_installs_in(env: &InstallEnvironment) -> Vec<MinecraftInstall> {
    let stable = |launcher| {
        move |com_mojang| MinecraftInstall {
            edition: MinecraftEdition::Stable,
            launcher,
            profile: None,
            com_mojang,
        }
    };
    let chosen = env.chosen_com_mojang().into_iter();
    let mcpelauncher = env.mcpelauncher_folders().into_iter();
    let app_data = env.app_data();
    let candidates = chosen
        .map(stable(MinecraftLauncher::Environment))
        .chain(mcpelauncher.map(stable(MinecraftLauncher::Mcpelauncher)))
        .chain(app_data.iter().flat_map(AppData::installs));

    let mut installs: Vec<MinecraftInstall> = Vec::new();
    for candidate in candidates {
        let known = installs
            .iter()
            .any(|install| install.com_mojang == candidate.com_mojang);
        if !known && candidate.com_mojang.is_dir() {
            installs.push(candidate);
        }
    }
    installs
}

/// The folders Minecraft writes content logs to, whether they exist or not.
pub fn detect_log_folders() -> Vec<PathBuf> {
    log_folders_in(&InstallEnvironment::current())
}

pub(crate) fn log_folders_in(env: &InstallEnvironment) -> Vec<PathBuf> {
    let chosen = env.chosen_com_mojang().into_iter();
    chosen
        .chain(env.mcpelauncher_folders())
        .map(|com_mojang| com_mojang.join("logs"))
        .chain(env.app_data().iter().flat_map(AppData::log_folders))
        .collect()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_each_edition_to_its_first_install() {
        let install = |edition, path: &str| MinecraftInstall {
            edition,
            launcher: MinecraftLauncher::Gdk,
            profile: None,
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
            profile: None,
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
                        profile: None,
                        com_mojang: gdk.clone(),
                    },
                    MinecraftInstall {
                        edition: MinecraftEdition::Preview,
                        launcher: MinecraftLauncher::Uwp,
                        profile: None,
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
            AppData {
                profile: None,
                roaming: Some(roaming),
                local: Some(local.clone()),
            }
            .world_roots(),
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

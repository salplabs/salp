//! Build profiles: named combinations of compile mode, targets, export and
//! server settings, chosen per command with `--profile`.

use salp_syntax::Order as _;
use std::collections::BTreeMap;
use std::fmt;

use salp_protocol::MinecraftEdition;
use serde::{Deserialize, Serialize};

use crate::config::{BuildMode, ProjectConfig};
use crate::naming::PackNaming;
use crate::target::{TargetEntry, TargetList, TargetName};

/// Profile of `salp dev` and the app's live build.
pub const DEV_PROFILE: &str = "dev";
/// Profile of `salp build` and `salp export`.
pub const RELEASE_PROFILE: &str = "release";
/// Profile of `salp ci`: `release` unless the project says otherwise.
pub const CI_PROFILE: &str = "ci";
/// Development builds into the project's Dedicated Server.
pub const SERVER_PROFILE: &str = "server";
/// Development builds for phones and tablets, offered on the device page.
pub const DEVICE_PROFILE: &str = "device";

/// One `salp.profiles` entry as written.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProfileConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extends: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<BuildMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<TargetList>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pack_folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strict: Option<bool>,
    /// The export channel of this profile's exports. Without one, packs keep the
    /// UUIDs and versions of their manifests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<ExportChannel>,
    /// A label on this profile's packs, such as `dev` for "My Pack [dev]",
    /// so Minecraft shows them apart from release packs. Empty for none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export: Option<ExportProfiles>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<ServerProfile>,
}

pub use salp_protocol::{ExportChannel, ExportFormat};

/// A profile's `export`: one export, or a list made together.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum ExportProfiles {
    One(ExportProfile),
    Many(Vec<ExportProfile>),
}

/// By shape, so a mistyped field is named instead of "no variant matched".
impl<'de> Deserialize<'de> for ExportProfiles {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        let parsed = if value.is_array() {
            serde_json::from_value(value).map(Self::Many)
        } else {
            serde_json::from_value(value).map(Self::One)
        };
        parsed.map_err(serde::de::Error::custom)
    }
}

impl ExportProfiles {
    fn into_vec(self) -> Vec<ExportProfile> {
        match self {
            Self::One(export) => vec![export],
            Self::Many(exports) => exports,
        }
    }

    pub(crate) fn as_slice(&self) -> &[ExportProfile] {
        match self {
            Self::One(export) => std::slice::from_ref(export),
            Self::Many(exports) => exports,
        }
    }

    fn as_mut_slice(&mut self) -> &mut [ExportProfile] {
        match self {
            Self::One(export) => std::slice::from_mut(export),
            Self::Many(exports) => exports,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ExportProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<ExportFormat>,
    /// Pack ids to export; every pack when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packs: Option<Vec<String>>,
    /// Instead of the profile's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<ExportChannel>,
    /// Instead of the profile's; empty for none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// For `mcworld` and `mctemplate`: the project world folder to package.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub world: Option<String>,
    /// Template for the archives' names, without their extension.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edition: Option<MinecraftEdition>,
    /// Exact server version; the edition's newest when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// A profile with built-ins, `extends` and project defaults applied.
#[derive(Debug, Clone, PartialEq)]
pub struct Profile {
    pub name: String,
    pub mode: BuildMode,
    /// Empty publishes to the fallback folder.
    pub target: Vec<TargetEntry>,
    pub pack_folder: Option<String>,
    pub strict: bool,
    pub channel: Option<String>,
    /// As written; [`Self::pack_label`] applies the default.
    pub label: Option<String>,
    /// What exports with this profile make, in order; never empty.
    pub exports: Vec<ExportProfile>,
    pub server: ServerProfile,
}

impl Profile {
    /// Whether the profile plays on Minecraft Preview rather than release.
    pub fn is_preview(&self) -> bool {
        let names = |wanted| self.target.contains(&TargetEntry::Named(wanted));
        names(TargetName::MinecraftPreview) && !names(TargetName::Minecraft)
    }

    /// The profile's first export, the one a single export makes.
    pub fn export(&self) -> &ExportProfile {
        &self.exports[0]
    }

    /// Export format, `.mcaddon` unless the profile chose one.
    pub fn export_format(&self) -> ExportFormat {
        self.export().format.unwrap_or(ExportFormat::Mcaddon)
    }

    /// The export channel of `export`: its own choice, else the profile's.
    pub fn export_channel<'a>(&'a self, export: &'a ExportProfile) -> Option<&'a str> {
        match &export.channel {
            Some(channel) => channel.name(),
            None => self.channel.as_deref(),
        }
    }

    /// How `packFolder` names pack folders; `None` keeps the default names. Its
    /// label is the profile's own, whatever mode a command compiles in, so
    /// folders stay where they are.
    pub fn pack_naming(&self) -> Option<PackNaming> {
        let template = self.pack_folder.as_deref()?.trim();
        (!template.is_empty()).then(|| PackNaming {
            template: template.to_owned(),
            profile: self.name.clone(),
            label: self.pack_label(None, self.mode).ok().flatten(),
        })
    }

    /// The label on packs compiled in `mode`: `own`, the choice of a command or
    /// an export, else the profile's label. Development packs without either
    /// carry the profile's name, so Minecraft shows them apart from release
    /// packs; an empty label opts out.
    pub fn pack_label(
        &self,
        own: Option<&str>,
        mode: BuildMode,
    ) -> Result<Option<String>, ProfileError> {
        let label = own
            .or(self.label.as_deref())
            .or_else(|| {
                (mode == BuildMode::Debug && label_fits(&self.name)).then_some(self.name.as_str())
            })
            // Spaces around a label never show; one made of them is none.
            .map(str::trim)
            .filter(|label| !label.is_empty());
        match label {
            Some(label) if !label_fits(label) => Err(ProfileError::Label(label.to_owned())),
            label => Ok(label.map(str::to_owned)),
        }
    }
}

/// A label goes into pack names and `.lang` lines: one short line without the
/// brackets that enclose it.
fn label_fits(label: &str) -> bool {
    label.chars().count() <= 31
        && !label
            .chars()
            .any(|c| c.is_control() || matches!(c, '[' | ']' | '#' | '='))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProfileError {
    Unknown {
        name: String,
        available: Vec<String>,
    },
    Cycle {
        chain: Vec<String>,
    },
    /// Text that can't label a pack.
    Label(String),
}

impl fmt::Display for ProfileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unknown { name, available } => write!(
                f,
                "No profile named `{name}`. Available profiles: {}.",
                available.join(", ")
            ),
            Self::Cycle { chain } => {
                write!(
                    f,
                    "Profiles extend each other in a cycle: {}.",
                    chain.join(" → ")
                )
            }
            Self::Label(label) => write!(
                f,
                "Pack label `{label}` must be one line of at most 31 characters, without [ ] # or =."
            ),
        }
    }
}

impl std::error::Error for ProfileError {}

/// What a profile without `extends` follows: `ci` makes the project's
/// release exports.
fn implicit_parent(name: &str) -> Option<&'static str> {
    (name == CI_PROFILE).then_some(RELEASE_PROFILE)
}

fn builtin(name: &str) -> Option<ProfileConfig> {
    let (mode, target, channel, label) = match name {
        DEV_PROFILE => (
            BuildMode::Debug,
            TargetEntry::Named(TargetName::Minecraft),
            Some("dev"),
            Some("dev"),
        ),
        SERVER_PROFILE => (
            BuildMode::Debug,
            TargetEntry::Named(TargetName::Server),
            Some("dev"),
            Some("dev"),
        ),
        DEVICE_PROFILE => (
            BuildMode::Debug,
            TargetEntry::Named(TargetName::Device),
            Some("dev"),
            Some("dev"),
        ),
        RELEASE_PROFILE => (
            BuildMode::Production,
            TargetEntry::Path("target/release".into()),
            None,
            None,
        ),
        _ => return None,
    };
    Some(ProfileConfig {
        mode: Some(mode),
        target: Some(TargetList(vec![target])),
        channel: channel.map(ExportChannel::from),
        label: label.map(Into::into),
        export: Some(ExportProfiles::One(ExportProfile {
            format: Some(ExportFormat::Mcaddon),
            ..ExportProfile::default()
        })),
        ..ProfileConfig::default()
    })
}

/// Fields of `over` win; nested sections merge field by field.
fn overlay(mut base: ProfileConfig, over: &ProfileConfig) -> ProfileConfig {
    // What a profile sets itself beats everything it inherits: its channel and
    // label also replace those of inherited exports.
    for export in base
        .export
        .iter_mut()
        .flat_map(ExportProfiles::as_mut_slice)
    {
        export.channel.take_if(|_| over.channel.is_some());
        export.label.take_if(|_| over.label.is_some());
    }
    // One export overrides another field by field; a list replaces either.
    let export = match (base.export, &over.export) {
        (Some(ExportProfiles::One(base)), Some(ExportProfiles::One(over))) => {
            Some(ExportProfiles::One(ExportProfile {
                format: over.format.or(base.format),
                packs: over.packs.clone().or(base.packs),
                channel: over.channel.clone().or(base.channel),
                label: over.label.clone().or(base.label),
                world: over.world.clone().or(base.world),
                file_name: over.file_name.clone().or(base.file_name),
            }))
        }
        (base, over) => over.clone().or(base),
    };
    let server = match (base.server, &over.server) {
        (Some(base), Some(over)) => Some(ServerProfile {
            edition: over.edition.or(base.edition),
            version: over.version.clone().or(base.version),
        }),
        (base, over) => over.clone().or(base),
    };
    ProfileConfig {
        extends: None,
        mode: over.mode.or(base.mode),
        target: over.target.clone().or(base.target),
        pack_folder: over.pack_folder.clone().or(base.pack_folder),
        strict: over.strict.or(base.strict),
        channel: over.channel.clone().or(base.channel),
        label: over.label.clone().or(base.label),
        export,
        server,
    }
}

impl ProjectConfig {
    /// Built-in and configured profile names, sorted.
    pub fn profile_names(&self) -> Vec<String> {
        let mut names: Vec<String> = [
            DEV_PROFILE,
            RELEASE_PROFILE,
            SERVER_PROFILE,
            DEVICE_PROFILE,
            CI_PROFILE,
        ]
        .map(str::to_owned)
        .into();
        names.extend(
            self.salp
                .profiles
                .iter()
                .flat_map(|profiles| profiles.keys().cloned()),
        );
        names.order();
        names.dedup();
        names
    }

    /// The profile `name` extends: its entry's `extends`, else the one it
    /// follows by default.
    pub fn parent_profile(&self, name: &str) -> Option<&str> {
        self.salp
            .profiles
            .as_ref()
            .and_then(|profiles| profiles.get(name))
            .and_then(|profile| profile.extends.as_deref())
            .or_else(|| implicit_parent(name))
    }

    /// Resolve a profile by name.
    pub fn profile(&self, name: &str) -> Result<Profile, ProfileError> {
        let mut chain = Vec::new();
        let merged = self.merged_profile(name, &mut chain)?;
        Ok(Profile {
            name: name.to_owned(),
            mode: merged.mode.unwrap_or(BuildMode::Debug),
            target: merged.target.map(|list| list.0).unwrap_or_default(),
            pack_folder: merged
                .pack_folder
                .or_else(|| self.salp.build.pack_folder.clone()),
            strict: merged.strict.unwrap_or(false),
            channel: merged
                .channel
                .and_then(|channel| channel.name().map(str::to_owned)),
            label: merged.label,
            exports: merged
                .export
                .map(ExportProfiles::into_vec)
                .filter(|exports| !exports.is_empty())
                .unwrap_or_else(|| vec![ExportProfile::default()]),
            server: merged.server.unwrap_or_default(),
        })
    }

    fn merged_profile(
        &self,
        name: &str,
        chain: &mut Vec<String>,
    ) -> Result<ProfileConfig, ProfileError> {
        if chain.iter().any(|seen| seen == name) {
            chain.push(name.to_owned());
            return Err(ProfileError::Cycle {
                chain: std::mem::take(chain),
            });
        }
        chain.push(name.to_owned());
        let configured = self
            .salp
            .profiles
            .as_ref()
            .and_then(|profiles| profiles.get(name));
        let base = match self.parent_profile(name) {
            Some(parent) => Some(self.merged_profile(parent, chain)?),
            None => builtin(name),
        };
        let merged = match (base, configured) {
            (Some(base), Some(over)) => overlay(base, over),
            (Some(base), None) => base,
            (None, Some(over)) => overlay(ProfileConfig::default(), over),
            (None, None) => {
                return Err(ProfileError::Unknown {
                    name: name.to_owned(),
                    available: self.profile_names(),
                })
            }
        };
        chain.pop();
        Ok(merged)
    }
}

/// `salp.profiles` as written.
pub type ProfileMap = BTreeMap<String, ProfileConfig>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse_project_config;

    fn config(salp: &str) -> ProjectConfig {
        parse_project_config(&format!(
            r#"{{"name":"demo","packs":{{"behaviorPack":"BP"}},"salp":{salp}}}"#
        ))
        .unwrap()
    }

    #[test]
    fn builtins_exist_without_config() {
        let cfg = config("{}");
        let dev = cfg.profile(DEV_PROFILE).unwrap();
        assert_eq!(dev.mode, BuildMode::Debug);
        assert_eq!(dev.target, [TargetEntry::Named(TargetName::Minecraft)]);
        assert_eq!(dev.channel.as_deref(), Some("dev"));
        let release = cfg.profile(RELEASE_PROFILE).unwrap();
        assert_eq!(release.mode, BuildMode::Production);
        assert_eq!(release.target, [TargetEntry::Path("target/release".into())]);
        // Testing on a server or a phone never touches com.mojang.
        let server = cfg.profile(SERVER_PROFILE).unwrap();
        assert_eq!(server.mode, BuildMode::Debug);
        assert_eq!(server.target, [TargetEntry::Named(TargetName::Server)]);
        let device = cfg.profile(DEVICE_PROFILE).unwrap();
        assert_eq!(device.target, [TargetEntry::Named(TargetName::Device)]);
        assert_eq!(device.label.as_deref(), Some("dev"));
        assert_eq!(release.channel, None);
        assert_eq!(release.label, None);
    }

    #[test]
    fn configured_profiles_override_builtins_field_by_field() {
        let cfg = config(r#"{"profiles":{"dev":{"export":{"format":"mcpack"}}}}"#);
        let dev = cfg.profile(DEV_PROFILE).unwrap();
        assert_eq!(dev.target, [TargetEntry::Named(TargetName::Minecraft)]);
        assert_eq!(dev.export_format(), ExportFormat::Mcpack);
        assert_eq!(dev.channel.as_deref(), Some("dev"));
    }

    #[test]
    fn a_profiles_channel_replaces_those_it_inherits() {
        let cfg = config(
            r#"{"profiles":{
                "beta":{"extends":"release","channel":"beta"},
                "store":{"extends":"beta","channel":false},
                "list":{"extends":"release","channel":"main","export":[{},{"channel":"side"},{"channel":false}]},
                "all":{"extends":"list","channel":false},
                "quiet":{"extends":"dev","export":{"channel":false}},
                "loud":{"extends":"quiet","channel":"release"},
                "own":{}
            }}"#,
        );
        let channels = |name: &str| {
            let profile = cfg.profile(name).unwrap();
            let channel = |export| profile.export_channel(export).unwrap_or("-").to_owned();
            profile.exports.iter().map(channel).collect::<Vec<_>>()
        };
        assert_eq!(channels(DEV_PROFILE), ["dev"]);
        assert_eq!(channels(RELEASE_PROFILE), ["-"]);
        assert_eq!(channels(CI_PROFILE), ["-"]);
        assert_eq!(channels("beta"), ["beta"]);
        assert_eq!(channels("store"), ["-"]);
        assert_eq!(channels("list"), ["main", "side", "-"]);
        assert_eq!(channels("all"), ["-", "-", "-"]);
        assert_eq!(channels("quiet"), ["-"]);
        // No name is special.
        assert_eq!(channels("loud"), ["release"]);
        assert_eq!(channels("own"), ["-"]);
    }

    #[test]
    fn a_channel_is_a_name_or_false() {
        let parse = serde_json::from_str::<ExportChannel>;
        assert_eq!(parse("false").unwrap(), ExportChannel::Off);
        assert_eq!(parse(r#""beta""#).unwrap(), "beta".into());
        for wrong in ["true", "1", "null", "{}"] {
            let error = parse(wrong).unwrap_err().to_string();
            assert!(error.contains("false for none"), "{error}");
        }
        for written in ["false", r#""beta""#] {
            let channel = parse(written).unwrap();
            assert_eq!(serde_json::to_string(&channel).unwrap(), written);
        }
    }

    #[test]
    fn a_profiles_own_channel_and_label_beat_inherited_exports() {
        let cfg = config(
            r#"{"profiles":{
                "base":{"label":"base","export":[
                    {"format":"mcaddon"},
                    {"format":"mcworld","channel":"worlds","label":"world"}
                ]},
                "named":{"extends":"base","label":"mine"},
                "moved":{"extends":"named","channel":"next"},
                "quiet":{"extends":"base","label":""},
                "entry":{"extends":"base","label":"mine","export":[{"label":"own"},{}]}
            }}"#,
        );
        let labels = |name: &str| {
            let profile = cfg.profile(name).unwrap();
            profile
                .exports
                .iter()
                .map(|item| {
                    (
                        profile.export_channel(item).map(str::to_owned),
                        profile
                            .pack_label(item.label.as_deref(), profile.mode)
                            .unwrap(),
                    )
                })
                .collect::<Vec<_>>()
        };
        let pair = |channel: Option<&str>, label: Option<&str>| {
            (channel.map(str::to_owned), label.map(str::to_owned))
        };
        assert_eq!(
            labels("base"),
            [
                pair(None, Some("base")),
                pair(Some("worlds"), Some("world"))
            ]
        );
        assert_eq!(
            labels("named"),
            [pair(None, Some("mine")), pair(Some("worlds"), Some("mine"))]
        );
        assert_eq!(
            labels("moved"),
            [
                pair(Some("next"), Some("mine")),
                pair(Some("next"), Some("mine"))
            ]
        );
        assert_eq!(
            labels("quiet"),
            [pair(None, None), pair(Some("worlds"), None)]
        );
        // Its own entries beat its own label.
        assert_eq!(
            labels("entry"),
            [pair(None, Some("own")), pair(None, Some("mine"))]
        );
    }

    #[test]
    fn extends_inherits_and_project_defaults_fill_gaps() {
        let cfg = config(
            r#"{"build":{"packFolder":"x_[pack]"},"profiles":{
                "preview":{"extends":"dev","target":"minecraftPreview","strict":true},
                "server":{"extends":"preview","target":["minecraft","server"],"server":{"edition":"preview"}}
            }}"#,
        );
        let preview = cfg.profile("preview").unwrap();
        assert!(preview.is_preview());
        assert_eq!(preview.mode, BuildMode::Debug);
        assert_eq!(preview.pack_folder.as_deref(), Some("x_[pack]"));
        assert!(preview.strict);
        let server = cfg.profile("server").unwrap();
        assert!(!server.is_preview());
        assert_eq!(server.server.edition, Some(MinecraftEdition::Preview));
        assert_eq!(server.channel.as_deref(), Some("dev"));
    }

    #[test]
    fn ci_follows_the_projects_release_profile() {
        let cfg = config(r#"{"profiles":{"release":{"export":{"format":"mcpack"}}}}"#);
        let ci = cfg.profile(CI_PROFILE).unwrap();
        assert_eq!(ci.mode, BuildMode::Production);
        assert_eq!(ci.export_format(), ExportFormat::Mcpack);
        assert_eq!(cfg.parent_profile(CI_PROFILE), Some(RELEASE_PROFILE));
        assert_eq!(cfg.parent_profile(RELEASE_PROFILE), None);

        let cfg = config(
            r#"{"profiles":{"ci":{"export":[{"format":"mcaddon"},{"format":"mcworld","world":"worlds/test"}]}}}"#,
        );
        let ci = cfg.profile(CI_PROFILE).unwrap();
        assert_eq!(ci.mode, BuildMode::Production);
        assert_eq!(ci.exports.len(), 2);
        assert!(cfg.profile_names().contains(&CI_PROFILE.to_owned()));
        let cfg = config(r#"{"profiles":{"ci":{"extends":"dev"}}}"#);
        assert_eq!(cfg.parent_profile(CI_PROFILE), Some(DEV_PROFILE));
        assert_eq!(cfg.profile(CI_PROFILE).unwrap().mode, BuildMode::Debug);
    }

    #[test]
    fn a_mistyped_export_field_is_named() {
        for export in [r#"{"fromat":"mcpack"}"#, r#"[{"fromat":"mcpack"}]"#] {
            let error = parse_project_config(&format!(
                r#"{{"name":"d","packs":{{}},"salp":{{"profiles":{{"a":{{"export":{export}}}}}}}}}"#
            ))
            .unwrap_err();
            assert!(error.message.contains("fromat"), "{}", error.message);
        }
    }

    #[test]
    fn unknown_and_cyclic_profiles_fail_at_parse() {
        let error = parse_project_config(
            r#"{"name":"d","packs":{},"salp":{"profiles":{"a":{"extends":"missing"}}}}"#,
        )
        .unwrap_err();
        assert!(
            error.message.contains("No profile named `missing`"),
            "{}",
            error.message
        );
        let error = parse_project_config(
            r#"{"name":"d","packs":{},"salp":{"profiles":{"a":{"extends":"b"},"b":{"extends":"a"}}}}"#,
        )
        .unwrap_err();
        assert!(error.message.contains("a → b → a"), "{}", error.message);
        let cfg = config("{}");
        assert_eq!(
            cfg.profile("nope").unwrap_err(),
            ProfileError::Unknown {
                name: "nope".into(),
                available: ["ci", "dev", "device", "release", "server"]
                    .map(Into::into)
                    .into(),
            }
        );
    }
}

//! One-shot exports: build into memory, version once and package as archives,
//! isolated from retained development sessions and disk output.

use std::collections::BTreeMap;
use std::sync::Arc;

use camino::Utf8Path;
use salp_fs::{MemFs, PathKey, ProjectFsExt};
use salp_project::{
    build_stats_wire, mctemplate_files, mcworld_files, world_zip_options, BuildChange,
    BuildOptions, MctemplateMetadata, ProjectBuildHost,
};
use salp_project_config::extension::{installed::ProjectExtensions, project_extensions};
use salp_project_config::output::find_pack_id;
use salp_project_config::{
    archive_name, parse_project_config, strip_pack_root, ArchiveName, ArchivePack, BuildMode,
    PackKind, PackNaming, ProjectConfig,
};
use salp_protocol::{
    ExportFormat, ExportRequest, ExportResult, ExportedArchive, ExportedItem, HostError,
};
use salp_std::{BuiltinPipeline, PluginRegistry};
use salp_workspace::SourceContent;

use super::{closed_session, dash::DashBuild, BuildSessionId, BuildSessions};
use crate::error;
use crate::host::Host;
use crate::runtime::Actor;

/// An export's settings: the request over the profile's `export` entry, over
/// the profile itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportPlan {
    pub profile: String,
    pub mode: BuildMode,
    pub strict: bool,
    pub format: ExportFormat,
    /// For pack archives; `None` exports every pack.
    pub packs: Option<Vec<String>>,
    /// The channel that gives the packs UUIDs and versions; without one, they
    /// keep those of their manifests.
    pub channel: Option<String>,
    pub min_version: Option<[u32; 3]>,
    /// Label appended to pack names.
    pub label: Option<String>,
    /// The world a world archive packages.
    pub world_path: Option<String>,
    /// Template for the archives' names; the default when unset.
    pub file_name: Option<String>,
}

/// The channel of builds for a test device whose profile has none.
const DEVICE_CHANNEL: &str = "dev";

/// The exports `request` asks for: the one `item` names, the profile's export of
/// `format`, else every export of the profile. `packs` then applies to the pack
/// exports and `world_path` to the world exports, so neither stops the other kind.
pub fn resolve_exports(
    config: &ProjectConfig,
    request: &ExportRequest,
) -> Result<Vec<ExportPlan>, HostError> {
    let plans = plan_exports(config, request)?;
    if request.min_version.is_some() && plans.iter().all(|plan| plan.channel.is_none()) {
        return Err(error::invalid(format!(
            "profile `{}` keeps the UUIDs and versions of the manifests, so a lowest version has no effect; name a channel, or raise the version with `salp version`",
            request_profile(request)
        )));
    }
    Ok(plans)
}

fn plan_exports(
    config: &ProjectConfig,
    request: &ExportRequest,
) -> Result<Vec<ExportPlan>, HostError> {
    if request.item.is_some() || request.format.is_some() {
        return resolve_export(config, request).map(|plan| vec![plan]);
    }
    let profile = config
        .profile(&request_profile(request))
        .map_err(error::invalid)?;
    let worlds = profile
        .exports
        .iter()
        .map(|item| item.format.is_some_and(ExportFormat::is_world))
        .collect::<Vec<_>>();
    if request.world_path.is_some() && !worlds.contains(&true) {
        return Err(error::invalid(
            "a world is only exported as .mcworld or .mctemplate; this profile makes neither",
        ));
    }
    if request.packs.is_some() && !worlds.contains(&false) {
        return Err(error::invalid(
            "a world archive embeds every pack; packs selects them for .mcaddon and .mcpack",
        ));
    }
    worlds
        .into_iter()
        .enumerate()
        .map(|(item, world)| {
            resolve_export(
                config,
                &ExportRequest {
                    item: Some(item as u32),
                    packs: request.packs.clone().filter(|_| !world),
                    world_path: request.world_path.clone().filter(|_| world),
                    ..request.clone()
                },
            )
        })
        .collect()
}

/// Resolve `request` against `config`'s profiles and validate the combination.
pub fn resolve_export(
    config: &ProjectConfig,
    request: &ExportRequest,
) -> Result<ExportPlan, HostError> {
    let name = request_profile(request);
    let profile = config.profile(&name).map_err(error::invalid)?;
    let item = match request.item {
        Some(index) => profile
            .exports
            .get(index as usize)
            .cloned()
            .ok_or_else(|| {
                error::invalid(format!(
                    "profile `{name}` has {} export(s); there is no export {}",
                    profile.exports.len(),
                    u64::from(index) + 1
                ))
            })?,
        // Asking for one format makes the profile's export of that format, with
        // its packs, world, channel and label; without one, the first export
        // still gives its channel and label.
        None => match request.format {
            Some(format) => profile
                .exports
                .iter()
                .find(|item| item.format.unwrap_or(ExportFormat::Mcaddon) == format)
                .or(profile.exports.first())
                .cloned()
                .unwrap_or_default(),
            None => profile.exports.first().cloned().unwrap_or_default(),
        },
    };
    let format = request
        .format
        .or(item.format)
        .unwrap_or(ExportFormat::Mcaddon);
    let world_path = request.world_path.clone().or(item.world.clone());
    if format.is_world() {
        if request.packs.is_some() {
            return Err(error::invalid(
                "a world archive embeds every pack; packs selects them for .mcaddon and .mcpack",
            ));
        }
    } else if request.world_path.is_some() {
        return Err(error::invalid(format!(
            "a world is only exported as .mcworld or .mctemplate, not .{}",
            format.extension()
        )));
    }
    let channel = match &request.channel {
        Some(channel) => channel.name(),
        None => profile.export_channel(&item),
    }
    .or(request.for_device.then_some(DEVICE_CHANNEL))
    .map(str::to_owned);
    if let Some(channel) = &channel {
        salp_export::validate_label(channel).map_err(error::invalid)?;
    }
    let mode = request.mode.map(Into::into).unwrap_or(profile.mode);
    let label = profile
        .pack_label(request.label.as_deref().or(item.label.as_deref()), mode)
        .map_err(error::invalid)?;
    Ok(ExportPlan {
        mode,
        strict: request.strict.unwrap_or(profile.strict),
        packs: if format.is_world() {
            None
        } else {
            request.packs.clone().or(item.packs)
        },
        world_path: format.is_world().then_some(world_path).flatten(),
        profile: name,
        format,
        channel,
        min_version: request.min_version,
        label,
        file_name: item
            .file_name
            .filter(|template| !template.trim().is_empty()),
    })
}

/// The profile `request` exports with. A request naming only a mode uses that
/// mode's built-in profile.
fn request_profile(request: &ExportRequest) -> String {
    request.profile.clone().unwrap_or_else(|| {
        match request.mode {
            Some(salp_protocol::BuildMode::Debug) => salp_project_config::DEV_PROFILE,
            _ => salp_project_config::RELEASE_PROFILE,
        }
        .to_owned()
    })
}

impl BuildSessions {
    pub(super) async fn export<H: Host>(
        &self,
        host: &H,
        req: ExportRequest,
    ) -> Result<ExportResult, HostError> {
        let session = match &req.session_id {
            Some(session_id) => Some(self.export_sources(session_id).await?),
            None => None,
        };
        export(host, req, session).await
    }

    /// What an export of the open session builds: its configuration and unsaved edits.
    pub(super) async fn export_sources(
        &self,
        session_id: &BuildSessionId,
    ) -> Result<SessionSources, HostError> {
        let handles = self.lookup(session_id)?;
        let session_id = session_id.to_owned();
        let actor = handles.actor.clone();
        let source_id = handles.admitted.source_id.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let profile = super::options::profile_name(&entry.options).to_owned();
                    let config_path = handles.saved_source.config_path.clone().into_path_buf();
                    let _operation = handles;
                    if entry.closed {
                        return Err(closed_session(&session_id));
                    }
                    Ok(SessionSources {
                        profile,
                        config_path,
                        source_id,
                        config: entry.session.config().clone(),
                        config_source: Arc::clone(&entry.config_source),
                        extensions: entry.extensions.clone(),
                        overlays: entry.overlays(),
                        built: entry
                            .dash
                            .as_ref()
                            .is_none_or(DashBuild::is_current)
                            .then(|| entry.session.built_files())
                            .flatten()
                            .map(|files| (entry.session.mode(), files)),
                    })
                })
            })
            .await?
    }
}

/// A session's built packs by logical path.
pub(crate) type BuiltPacks = BTreeMap<String, salp_fs::SharedSource>;

/// An open session's view of the project: its configuration and unsaved edits.
pub(crate) struct SessionSources {
    /// The project the session was opened on, which the request must name.
    pub source_id: String,
    pub config_path: camino::Utf8PathBuf,
    pub config: ProjectConfig,
    /// The text of `config`, which Dash plugins read as written.
    pub config_source: Arc<str>,
    pub overlays: BTreeMap<PathKey, SourceContent>,
    /// The extensions of `built`.
    pub extensions: ProjectExtensions,
    /// The session's built packs and the mode they compiled in, when it has
    /// built every output of the project.
    pub built: Option<(BuildMode, BuiltPacks)>,
    /// The profile the session builds with.
    pub profile: String,
}

/// An export's entries, packaged in memory and not yet versioned or zipped.
pub struct ExportFiles {
    pub plan: ExportPlan,
    pub files: salp_export::ArchiveFiles,
    pub options: salp_export::ZipOptions,
    pub project_name: String,
    /// The packaged world's folder name, for world archives.
    pub world_name: Option<String>,
    /// Behavior and resource pack folders a world archive embeds.
    pub world_packs: Option<(Vec<String>, Vec<String>)>,
    /// The packs a pack archive holds, in `config.json` order; empty for worlds.
    pub packs: Vec<ExportPack>,
    /// The highest version the project's packs were authored with, those left
    /// out of this export included, so exports of different packs agree on it.
    /// `None` when a manifest has none to read.
    pub authored_version: Option<[u32; 3]>,
    /// Whether a world records which packs are the project's, so Salp knows
    /// them when it comes back. Only development exports on a channel do, unless
    /// the caller says otherwise; released worlds stay clean.
    pub receipt: bool,
    /// The number of a CI build. World titles show it: Minecraft imports every
    /// build of a world as a new one, where packs replace each other.
    pub build_number: Option<u64>,
    /// Template names the export changed, for the world receipt.
    template_names: salp_export::LabeledNames,
}

impl ExportFiles {
    /// The packs' version: the one `allocation` gives them, else their own.
    pub fn version(
        &self,
        allocation: Option<&salp_protocol::ExportAllocation>,
    ) -> Option<[u32; 3]> {
        allocation
            .map(|allocation| allocation.identity.version)
            .or(self.authored_version)
    }
}

/// One project pack in an export.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportPack {
    /// Its id in `config.json` `packs`.
    pub id: String,
    /// Its folder in the project; empty for a pack at the root.
    pub source: String,
    /// Its folder in the archive, without a trailing slash; empty for a project
    /// whose only pack is its root.
    pub root: String,
    /// What its manifest says it is.
    pub kind: PackKind,
}

impl ExportPack {
    /// World packs must occupy a single folder, even for a root pack.
    fn world_folder(&self) -> String {
        if self.root.is_empty() {
            self.kind.type_name().unwrap_or("pack").to_owned()
        } else {
            self.root.replace('/', "_")
        }
    }

    fn holds(&self, path: &str) -> bool {
        self.root.is_empty()
            || path
                .strip_prefix(&self.root)
                .is_some_and(|rest| rest.starts_with('/'))
    }

    /// The pack whose folder holds `path` most closely, so a pack at the
    /// project root doesn't claim the files of packs nested inside it.
    fn owner<'a>(packs: &'a [Self], path: &str) -> Option<&'a Self> {
        packs
            .iter()
            .filter(|pack| pack.holds(path))
            .max_by_key(|pack| pack.root.len())
    }
}

/// Files from this size on are worth a look before sharing: devices download
/// them and players wait.
const LARGE_FILE: u64 = 4 * 1024 * 1024;
/// Archives from this size on take a while to send to a phone.
const LARGE_ARCHIVE: u64 = 50 * 1024 * 1024;
const LARGEST_FILES: usize = 5;

/// An export's report without its archive sizes, taken before publishing.
pub struct ExportContents(salp_protocol::ExportReport);

/// Each pack's files and size and the largest files of `export`.
pub fn export_contents(export: &ExportFiles) -> ExportContents {
    let mut packs = BTreeMap::<String, (u32, u64)>::new();
    let mut files = Vec::new();
    for (path, bytes) in &export.files {
        // A world embeds its packs in `behavior_packs/<pack>/` and
        // `resource_packs/<pack>/`; the rest is the world's own.
        let embedded = ["behavior_packs/", "resource_packs/"]
            .iter()
            .find_map(|prefix| path.strip_prefix(prefix)?.split_once('/'))
            .map(|(folder, _)| folder.to_owned());
        let id = ExportPack::owner(&export.packs, path)
            .map(|pack| pack.id.clone())
            .or(embedded)
            .unwrap_or_else(|| "world".to_owned());
        let entry = packs.entry(id).or_default();
        entry.0 += 1;
        entry.1 += bytes.len() as u64;
        files.push((bytes.len() as u64, path));
    }
    files.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(right.1)));
    let warnings = files
        .iter()
        .take_while(|(bytes, _)| *bytes >= LARGE_FILE)
        .map(|(bytes, path)| {
            format!(
                "`{path}` is {:.1} MiB; large files slow down downloads to devices.",
                *bytes as f64 / 1024.0 / 1024.0
            )
        })
        .collect();
    ExportContents(salp_protocol::ExportReport {
        archives: Vec::new(),
        packs: packs
            .into_iter()
            .map(|(id, (files, bytes))| salp_protocol::ExportPackReport { id, files, bytes })
            .collect(),
        largest: files
            .into_iter()
            .take(LARGEST_FILES)
            .map(|(bytes, path)| salp_protocol::ExportFileReport {
                path: path.clone(),
                bytes,
            })
            .collect(),
        warnings,
    })
}

/// `contents` with the sizes of the archives published from it.
pub fn export_report(
    contents: ExportContents,
    archives: &[(String, Vec<u8>)],
) -> salp_protocol::ExportReport {
    let mut report = contents.0;
    for (name, bytes) in archives {
        let size = bytes.len() as u64;
        if size >= LARGE_ARCHIVE {
            report.warnings.push(format!(
                "`{name}` is {:.0} MiB; it takes a while to send to a device.",
                size as f64 / 1024.0 / 1024.0
            ));
        }
        report.archives.push(salp_protocol::ExportArchiveReport {
            name: name.clone(),
            bytes: size,
        });
    }
    report
}

/// Each pack's entries with its folder stripped, as a `.mcpack` holds them.
/// `files` are published entries: an archive-level file goes into every pack.
pub(crate) fn mcpack_files(
    files: &salp_export::ArchiveFiles,
    packs: &[ExportPack],
) -> Result<Vec<(ExportPack, salp_export::ArchiveFiles)>, HostError> {
    packs
        .iter()
        .map(|pack| {
            let entries = files
                .iter()
                .filter_map(|(path, bytes)| {
                    let inner = match ExportPack::owner(packs, path) {
                        Some(owner) if owner != pack => return None,
                        Some(_) if pack.root.is_empty() => path.as_str(),
                        Some(_) => &path[pack.root.len() + 1..],
                        None => path.as_str(),
                    };
                    Some((inner, bytes))
                })
                .collect::<Vec<_>>();
            // Stripping a pack's root can put two distinct files at one path.
            // Check before the map would silently replace one with the other.
            salp_export::validate_entry_paths(entries.iter().map(|(path, _)| Utf8Path::new(path)))
                .map_err(error::invalid)?;
            let files = entries
                .into_iter()
                .map(|(path, bytes)| (path.to_owned(), bytes.clone()))
                .collect();
            Ok((pack.clone(), files))
        })
        .collect()
}

/// The packs `selected` names out of `all`; every pack when unset.
fn select_packs(
    all: &[ExportPack],
    selected: Option<&[String]>,
) -> Result<Vec<ExportPack>, HostError> {
    let Some(selected) = selected else {
        return Ok(all.to_vec());
    };
    if selected.is_empty() {
        return Err(error::invalid("select at least one pack to export"));
    }
    if let Some(unknown) = selected
        .iter()
        .find(|id| !all.iter().any(|pack| pack.id == **id))
    {
        let known = all.iter().map(|pack| pack.id.as_str()).collect::<Vec<_>>();
        return Err(error::invalid(format!(
            "unknown pack `{unknown}`; the project's packs are {}",
            known.join(", ")
        )));
    }
    Ok(all
        .iter()
        .filter(|pack| selected.contains(&pack.id))
        .cloned()
        .collect())
}

/// Every pack with its folder in built archives: its `config.json` root, or
/// what `naming` calls it. `built` holds the packs in the source layout.
fn archive_packs(
    config: &ProjectConfig,
    naming: Option<&PackNaming>,
    built: &BuiltPacks,
) -> Vec<ExportPack> {
    config
        .packs
        .iter()
        .map(|(id, root)| {
            let source = root.trim_start_matches("./").trim_end_matches('/');
            let source = if source == "." { "" } else { source };
            let manifest = match source {
                "" => "manifest.json".to_owned(),
                source => format!("{source}/manifest.json"),
            };
            let kind = built
                .get(&manifest)
                .and_then(|bytes| std::str::from_utf8(bytes.bytes()).ok())
                .map(PackKind::from_manifest)
                .filter(|kind| *kind != PackKind::Unknown)
                .unwrap_or_else(|| PackKind::from_pack_id(id));
            ExportPack {
                id: id.clone(),
                source: source.to_owned(),
                root: match naming {
                    Some(naming) => naming.folder(config, root, kind),
                    None => source.to_owned(),
                },
                kind,
            }
        })
        .collect()
}

/// Built packs in the source layout, moved to the folders `packs` names.
fn rename_packs(
    config: &ProjectConfig,
    packs: &[ExportPack],
    built: BuiltPacks,
) -> Result<BuiltPacks, HostError> {
    let mut named = BuiltPacks::new();
    for (source, bytes) in built {
        let path = find_pack_id(config, Utf8Path::new(&source))
            .and_then(|id| {
                let pack = packs.iter().find(|pack| pack.id == id)?;
                let rest = strip_pack_root(&source, config.packs.get(id)?)?;
                Some(format!("{}/{rest}", pack.root))
            })
            .unwrap_or(source);
        if named.insert(path.clone(), bytes).is_some() {
            return Err(error::invalid(format!(
                "`packFolder` puts two packs' files at `{path}`; include [pack] or [packType] in it"
            )));
        }
    }
    Ok(named)
}

/// A selected pack that depends on a project pack left out would point at an
/// identity no export of this selection provides.
fn check_pack_dependencies(
    files: &BuiltPacks,
    selected: &[ExportPack],
    all: &[ExportPack],
) -> Result<(), HostError> {
    let manifest = |pack: &ExportPack| {
        let path = if pack.root.is_empty() {
            "manifest.json".to_owned()
        } else {
            format!("{}/manifest.json", pack.root)
        };
        files
            .get(&path)
            .and_then(|bytes| salp_export::parse_manifest_value(bytes.bytes()).ok())
    };
    let header = |manifest: &serde_json::Value| {
        manifest["header"]["uuid"]
            .as_str()
            .map(str::to_ascii_lowercase)
    };
    let left_out = all
        .iter()
        .filter(|pack| !selected.contains(pack))
        .filter_map(|pack| Some((manifest(pack).as_ref().and_then(header)?, pack)))
        .collect::<Vec<_>>();
    for pack in selected {
        let Some(manifest) = manifest(pack) else {
            continue;
        };
        for dependency in manifest["dependencies"].as_array().into_iter().flatten() {
            let Some(uuid) = dependency["uuid"].as_str().map(str::to_ascii_lowercase) else {
                continue;
            };
            if let Some((_, needed)) = left_out.iter().find(|(header, _)| *header == uuid) {
                return Err(error::invalid(format!(
                    "pack `{}` depends on `{}`; export them together",
                    pack.id, needed.id
                )));
            }
        }
    }
    Ok(())
}

/// A project built once, to package as each of its exports.
pub struct ExportBuild {
    /// What each export makes, in the profile's order. They share the profile's
    /// mode, strictness and `packFolder`, so one build serves all of them.
    pub plans: Vec<ExportPlan>,
    pub stats: salp_project::BuildStats,
    /// The highest version the project's packs were authored with, those left
    /// out of an export included, so exports of different packs agree on it.
    /// `None` when a manifest has none to read.
    pub authored_version: Option<[u32; 3]>,
    /// The sources the build read, when each can be trusted by size and
    /// modification time, so a caller can recognize an unchanged export
    /// without building it.
    #[cfg(not(target_arch = "wasm32"))]
    pub inputs: Option<salp_project::TrustedSources>,
    /// Each pack as built, before labels, for exports that keep its version.
    releases: Vec<(String, salp_export::PackRelease)>,
    packager: Actor<Packager>,
}

impl ExportBuild {
    /// Remember the packs that keep their manifests' versions, and say for each
    /// of [`Self::plans`] whether it holds one that differs from the last
    /// export with its version. Returns a browser's next history too.
    pub fn note_releases(&self, history: salp_export::History<'_>) -> (Vec<bool>, Option<String>) {
        let holds = |plan: &ExportPlan, id: &String| {
            plan.channel.is_none() && plan.packs.as_ref().is_none_or(|packs| packs.contains(id))
        };
        let exported = self
            .releases
            .iter()
            .filter(|(id, _)| self.plans.iter().any(|plan| holds(plan, id)))
            .collect::<Vec<_>>();
        // Only a hint, so a history that can't be used never stops a release.
        let (reused, history) = salp_export::note_releases(
            history,
            &exported
                .iter()
                .map(|(_, release)| release)
                .collect::<Vec<_>>(),
        )
        .unwrap_or_default();
        let plans = self
            .plans
            .iter()
            .map(|plan| {
                exported
                    .iter()
                    .zip(&reused)
                    .any(|((id, _), reused)| *reused && holds(plan, id))
            })
            .collect();
        (plans, history)
    }

    /// Package export `index` of [`Self::plans`]. `world` is the one to package
    /// when the plan names none. Each call copies what it changes, so branding
    /// and identity never reach another export.
    pub async fn package(
        &self,
        index: usize,
        world: Option<String>,
    ) -> Result<ExportFiles, HostError> {
        self.packager
            .call(move |packager| Box::pin(async move { packager.package(index, world).await }))
            .await?
    }
}

/// What building yields besides the packager.
struct Built {
    plans: Vec<ExportPlan>,
    stats: salp_project::BuildStats,
    authored_version: Option<[u32; 3]>,
    releases: Vec<(String, salp_export::PackRelease)>,
    #[cfg(not(target_arch = "wasm32"))]
    inputs: Option<salp_project::TrustedSources>,
}

/// The built packs and what exports add to them. It lives on the build's
/// worker, which reads worlds from the project as exports ask for them.
struct Packager {
    root: String,
    config_key: String,
    source_fs: Arc<dyn salp_fs::ProjectFs>,
    config: ProjectConfig,
    plans: Vec<ExportPlan>,
    /// Built packs under the folder names archives use.
    built: BuiltPacks,
    packs: Vec<ExportPack>,
    authored_version: Option<[u32; 3]>,
}

impl Packager {
    /// `path` as world archives take it: worlds only load packs directly in
    /// their pack folders, so `/` in a pack's folder becomes `_`.
    fn world_pack_path(&self, path: &str, world_roots: &[String]) -> Option<String> {
        let Some(pack) = ExportPack::owner(&self.packs, path) else {
            return Some(path.to_owned());
        };
        let relative = path[pack.root.len()..].trim_start_matches('/');
        if pack.source.is_empty() {
            // A native walk can return a different spelling of the same
            // world directory. Never include a world as part of a root pack.
            let key = salp_export::same_file_key(relative);
            if key == "config.json"
                || key == self.config_key
                || world_roots
                    .iter()
                    .any(|root| salp_fs::is_within(&key, root))
            {
                return None;
            }
        }
        Some(salp_fs::project_child(Utf8Path::new(&pack.world_folder()), relative).into_string())
    }

    async fn package(&self, index: usize, world: Option<String>) -> Result<ExportFiles, HostError> {
        let mut plan = self.plans[index].clone();
        if plan.format.is_world() {
            plan.world_path = plan.world_path.or(world);
        }
        let config = &self.config;
        let selected = select_packs(&self.packs, plan.packs.as_deref())?;
        if plan.format.is_world() && plan.world_path.is_none() {
            return Err(error::invalid(format!(
                "a .{} export needs a world",
                plan.format.extension()
            )));
        }
        let world = match plan.world_path.as_deref() {
            Some(world_path) => Some(
                crate::fs::load_template_world(
                    self.source_fs.as_ref(),
                    &self.root,
                    world_path,
                    config,
                )
                .await?,
            ),
            None => None,
        };
        let copy = |(path, bytes): (&String, &salp_fs::SharedSource)| {
            (path.clone(), bytes.bytes().to_vec())
        };
        // Entries stay unzipped until they are published, so each archive is zipped once.
        let (mut files, options, world_name, world_packs, packs) =
            if let Some((world_name, world_files)) = world {
                let folders: Vec<_> = self.packs.iter().map(ExportPack::world_folder).collect();
                salp_export::validate_entry_paths(folders.iter().map(Utf8Path::new))
                    .map_err(error::invalid)?;
                let world_roots: Vec<_> = crate::fs::configured_world_roots(config)?
                    .iter()
                    .map(|root| salp_export::same_file_key(root.as_str()))
                    .collect();
                let built: BTreeMap<_, _> = self
                    .built
                    .iter()
                    .filter_map(|(path, bytes)| {
                        Some((self.world_pack_path(path, &world_roots)?, bytes.bytes()))
                    })
                    .collect();
                let archive = if plan.format == ExportFormat::Mcworld {
                    mcworld_files(world_files, &built, &world_name)
                } else {
                    mctemplate_files(
                        world_files,
                        &built,
                        &MctemplateMetadata {
                            project_name: config.name.clone(),
                            description: config.description.clone(),
                            authors: crate::fs::author_names(config.authors.as_deref()),
                            target_version: config.target_version.clone(),
                            world_name: world_name.clone(),
                            // Nothing versions a release later, and Minecraft only
                            // replaces an installed template with a higher version.
                            version: match plan.channel {
                                None => self.authored_version,
                                Some(_) => None,
                            },
                        },
                    )
                }
                .map_err(crate::fs::template_error)?;
                (
                    archive.files,
                    world_zip_options(),
                    Some(world_name),
                    Some((archive.behavior_packs, archive.resource_packs)),
                    Vec::new(),
                )
            } else {
                let files = if selected.len() < self.packs.len() {
                    let all = &self.packs;
                    check_pack_dependencies(&self.built, &selected, all)?;
                    self.built
                        .iter()
                        .filter(|(path, _)| {
                            ExportPack::owner(all, path).is_some_and(|pack| selected.contains(pack))
                        })
                        .map(copy)
                        .collect()
                } else {
                    self.built.iter().map(copy).collect()
                };
                (
                    files,
                    salp_export::ZipOptions::default(),
                    None,
                    None,
                    selected,
                )
            };
        let template_names = plan
            .label
            .as_ref()
            .map(|label| salp_export::brand_files(&mut files, label))
            .unwrap_or_default();
        Ok(ExportFiles {
            authored_version: self.authored_version,
            receipt: plan.mode == BuildMode::Debug,
            build_number: None,
            template_names,
            plan,
            files,
            options,
            project_name: config.name.clone(),
            world_name,
            world_packs,
            packs,
        })
    }
}

/// Build the saved project into memory, once, for every export `request` asks
/// for. Callers package, version and publish each of them.
pub async fn build_exports<H: Host + ?Sized>(
    host: &H,
    request: &ExportRequest,
) -> Result<ExportBuild, HostError> {
    if request.session_id.is_some() {
        return Err(error::invalid(
            "a session export goes through the service, which owns the session",
        ));
    }
    build(host, request, None).await
}

async fn build<H: Host + ?Sized>(
    host: &H,
    request: &ExportRequest,
    session: Option<SessionSources>,
) -> Result<ExportBuild, HostError> {
    let admitted = host.admit_project(&request.path)?;
    if session
        .as_ref()
        .is_some_and(|session| session.source_id != admitted.source_id)
    {
        return Err(error::invalid(
            "the session belongs to another project than the export's path",
        ));
    }
    let source_fs = admitted.source_fs;
    let config_path = crate::paths::project_relative(
        &request.path,
        request.config_path.as_deref().unwrap_or("config.json"),
    )?;
    let config_path = session
        .as_ref()
        .map(|session| session.config_path.clone())
        .unwrap_or(config_path);
    let request = request.clone();
    let (packager, built) = Actor::<Packager>::spawn(host, "salp-archive-build", move || {
        Box::pin(async move {
            let (config, config_source, mut overlays, built) = match session {
                // Built packs answer for this export only when built the same way.
                Some(session) => {
                    let current = project_extensions(source_fs.as_ref())
                        .await
                        .map_err(error::fs)?;
                    let same = session.profile == request_profile(&request)
                        && session.extensions == current;
                    (
                        session.config,
                        session.config_source,
                        session.overlays,
                        session.built.filter(|_| same),
                    )
                }
                None => {
                    let source = source_fs
                        .read_to_string(&config_path)
                        .await
                        .map_err(error::fs)?;
                    (
                        parse_project_config(&source).map_err(error::invalid)?,
                        Arc::from(source),
                        BTreeMap::new(),
                        None,
                    )
                }
            };
            let plans = resolve_exports(&config, &request)?;
            let plan = &plans[0];
            let profile = config.profile(&plan.profile).map_err(error::invalid)?;
            // A session's latest build is what its destinations hold: export it
            // as is when it compiled in this export's mode. Otherwise build.
            // A strict export counts warnings, which reused bytes don't carry,
            // and every pack must be built, which a destination may not take.
            let reused = built.filter(|(mode, _)| *mode == plan.mode && !plan.strict);
            #[cfg(not(target_arch = "wasm32"))]
            let mut inputs = None;
            let (stats, built) = match reused {
                Some((_, files)) => (
                    salp_project::BuildStats {
                        files_discovered: files.len(),
                        files_cached: files.len(),
                        ..Default::default()
                    },
                    files,
                ),
                None => {
                    let plugins = PluginRegistry::load(source_fs.as_ref())
                        .await
                        .map_err(error::internal)?;
                    let pipeline = BuiltinPipeline::with_plugins(plugins);
                    let options = BuildOptions {
                        mode: plan.mode,
                        targets: salp_project_config::TargetPlan::folder("target/export"),
                        no_cache: true,
                        strict: plan.strict,
                        ..BuildOptions::default()
                    };
                    let mut dash = DashBuild::new(&source_fs, &config, &config_source, &options);
                    if let Some(dash) = &mut dash {
                        let all = overlays.clone();
                        overlays = dash.take_overlays(overlays);
                        dash.compile(all, &Arc::default()).await?;
                        dash.check_warnings()?;
                    }
                    let mut session = ProjectBuildHost::open(
                        dash.as_ref().map_or(source_fs.clone(), DashBuild::fs),
                        Arc::new(MemFs::new()),
                        &config,
                        options,
                    )
                    .await
                    .map_err(error::build)?;
                    let unsaved = !overlays.is_empty();
                    if unsaved {
                        let changes = overlays
                            .into_iter()
                            .map(|(path, source)| BuildChange::SharedOverlay {
                                path: path.into_path_buf(),
                                source,
                            })
                            .collect::<Vec<_>>();
                        session
                            .apply_changes(&changes)
                            .await
                            .map_err(error::build)?;
                    }
                    let mut stats = session.build(&pipeline).await.map_err(error::build)?;
                    if let Some(dash) = &dash {
                        dash.add_warnings(&mut stats.warnings);
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    if !unsaved && dash.is_none() {
                        inputs = session.trusted_sources(&pipeline).await;
                    }
                    let files = session
                        .built_files()
                        .ok_or_else(|| error::internal("a full build kept no built packs"))?;
                    (stats, files)
                }
            };
            let naming = profile.pack_naming();
            let packs = archive_packs(&config, naming.as_ref(), &built);
            let named = match naming {
                Some(_) => rename_packs(&config, &packs, built)?,
                None => built,
            };
            let manifests = named
                .iter()
                .filter(|(path, _)| {
                    path.as_str() == "manifest.json" || path.ends_with("/manifest.json")
                })
                .map(|(path, bytes)| (path.clone(), bytes.bytes().to_vec()))
                .collect();
            let authored_version = salp_export::authored_version(&manifests).ok();
            let releases = if plans.iter().any(|plan| plan.channel.is_none()) {
                pack_releases(&packs, &named, plan.mode)
            } else {
                Vec::new()
            };
            Ok((
                Packager {
                    root: request.path,
                    config_key: salp_export::same_file_key(config_path.as_str()),
                    source_fs,
                    config,
                    plans: plans.clone(),
                    built: named,
                    packs,
                    authored_version,
                },
                Built {
                    plans,
                    stats,
                    authored_version,
                    releases,
                    #[cfg(not(target_arch = "wasm32"))]
                    inputs,
                },
            ))
        })
    })
    .await?;
    Ok(ExportBuild {
        plans: built.plans,
        stats: built.stats,
        authored_version: built.authored_version,
        #[cfg(not(target_arch = "wasm32"))]
        inputs: built.inputs,
        releases: built.releases,
        packager,
    })
}

/// Each of `packs` as `built` in `mode`; one without a readable identity has none.
fn pack_releases(
    packs: &[ExportPack],
    built: &BuiltPacks,
    mode: BuildMode,
) -> Vec<(String, salp_export::PackRelease)> {
    let mut files = packs
        .iter()
        .map(|_| Vec::<(&str, &[u8])>::new())
        .collect::<Vec<_>>();
    for (path, bytes) in built {
        let Some(owner) = ExportPack::owner(packs, path) else {
            continue;
        };
        if let Some(index) = packs.iter().position(|pack| pack == owner) {
            let inner = path[owner.root.len()..].trim_start_matches('/');
            files[index].push((inner, bytes.bytes()));
        }
    }
    packs
        .iter()
        .zip(files)
        .filter_map(|(pack, files)| {
            let release = salp_export::PackRelease::new(mode.as_str(), &files)?;
            Some((pack.id.clone(), release))
        })
        .collect()
}

/// Build, version and package every export `request` asks for. Exports on one
/// channel share a version, so an add-on and a world made together match.
pub(crate) async fn export<H: Host + ?Sized>(
    host: &H,
    request: ExportRequest,
    session: Option<SessionSources>,
) -> Result<ExportResult, HostError> {
    #[cfg(not(target_arch = "wasm32"))]
    if request.export_ledger.is_some() {
        return Err(error::invalid(
            "native exports use the durable profile authority; browser ledger input is not admitted",
        ));
    }
    let build = build(host, &request, session).await?;
    let mut packaged = Vec::with_capacity(build.plans.len());
    for index in 0..build.plans.len() {
        packaged.push(build.package(index, None).await?);
    }
    #[cfg(not(target_arch = "wasm32"))]
    let path = host.export_ledger_path()?;
    let mut ledger = request.export_ledger;
    let mut allocations = vec![None; packaged.len()];
    for group in version_groups(&build.plans) {
        let Some(channel) = &build.plans[group[0]].channel else {
            continue;
        };
        #[cfg(not(target_arch = "wasm32"))]
        let history = salp_export::History::File(&path);
        // Each channel's history continues from the one before it.
        #[cfg(target_arch = "wasm32")]
        let history = salp_export::History::State(ledger.as_deref());
        let archives = group
            .iter()
            .map(|index| &packaged[*index].files)
            .collect::<Vec<_>>();
        let assigned = salp_export::Channel {
            label: channel,
            history,
            minimum: group
                .iter()
                .filter_map(|index| build.plans[*index].min_version)
                .max(),
        }
        .assign(&archives)
        .map_err(error::invalid)?;
        for (index, allocation) in group.into_iter().zip(assigned.allocations) {
            allocations[index] = Some(allocation);
        }
        ledger = assigned.history.or(ledger);
    }
    let mut exports = packaged
        .into_iter()
        .zip(allocations)
        .map(|(export, allocation)| {
            let format = export.plan.format;
            let contents = export_contents(&export);
            let label = export.plan.label.clone();
            // Downloads name their label and version, so a device's Downloads folder tells them apart.
            let version = export.version(allocation.as_ref());
            let published = publish_archives(export, allocation.as_ref(), true)?;
            let report = export_report(contents, &published);
            Ok(ExportedItem {
                archives: published
                    .into_iter()
                    .map(|(name, bytes)| ExportedArchive {
                        name,
                        bytes: bytes.into(),
                    })
                    .collect(),
                report,
                format,
                label,
                version,
                version_reused: false,
                export_allocation: allocation,
            })
        })
        .collect::<Result<Vec<_>, HostError>>()?;
    // A failed archive must not suppress the version warning on retry.
    #[cfg(not(target_arch = "wasm32"))]
    let history = salp_export::History::File(&path);
    #[cfg(target_arch = "wasm32")]
    let history = salp_export::History::State(ledger.as_deref());
    let (reused, noted) = build.note_releases(history);
    ledger = noted.or(ledger);
    for (export, reused) in exports.iter_mut().zip(reused) {
        export.version_reused = reused;
    }
    Ok(ExportResult {
        stats: build_stats_wire(&build.stats),
        exports,
        export_ledger: ledger,
    })
}

/// The indices of `plans` that are versioned together, in the order each group
/// first appears: those on one channel. Manifest versions depend on no other
/// export, so each of those is alone.
pub fn version_groups(plans: &[ExportPlan]) -> Vec<Vec<usize>> {
    let mut groups = Vec::<(Option<&str>, Vec<usize>)>::new();
    for (index, plan) in plans.iter().enumerate() {
        let channel = plan.channel.as_deref();
        match groups
            .iter_mut()
            .find(|(known, _)| known.is_some() && *known == channel)
        {
            Some((_, group)) => group.push(index),
            None => groups.push((channel, vec![index])),
        }
    }
    groups.into_iter().map(|(_, group)| group).collect()
}

/// Version `export`'s entries and zip them: one archive, or one per pack for
/// `.mcpack`. Without an `allocation` packs keep the UUIDs and versions their
/// manifests have, for a release. Returns each archive's file name and bytes; `named` names them
/// with their label and version, see [`archive_name`].
pub fn publish_archives(
    export: ExportFiles,
    allocation: Option<&salp_protocol::ExportAllocation>,
    named: bool,
) -> Result<Vec<(String, Vec<u8>)>, HostError> {
    let format = export.plan.format;
    let (label, version) = match named {
        true => (export.plan.label.as_deref(), export.version(allocation)),
        false => (None, None),
    };
    let template = export.plan.file_name.clone().filter(|_| named);
    let profile = export.plan.profile.clone();
    let project = export.project_name.clone();
    let world = export.world_name.clone();
    let label = label.map(str::to_owned);
    let name = |pack: Option<&ExportPack>| {
        archive_name(
            template.as_deref(),
            &ArchiveName {
                project: &project,
                world: world.as_deref(),
                pack: pack.map(|pack| ArchivePack {
                    id: &pack.id,
                    root: &pack.source,
                    kind: pack.kind,
                }),
                profile: &profile,
                label: label.as_deref(),
                version,
            },
            format.extension(),
        )
    };

    let world_label = export
        .plan
        .label
        .as_ref()
        .filter(|_| format.is_world())
        .map(|label| match export.build_number {
            Some(number) => format!("{label} #{number}"),
            None => label.clone(),
        });
    let mut files = match allocation {
        Some(allocation) => salp_export::finalize_files(
            export.files,
            allocation,
            (export.receipt && format.is_world()).then_some(salp_export::WorldReceipt {
                label: world_label.as_deref(),
                template_label: export
                    .plan
                    .label
                    .as_deref()
                    .filter(|_| !export.template_names.is_empty())
                    .map(|label| (label, &export.template_names)),
            }),
        )
        .map_err(error::invalid)?,
        None => export.files,
    };
    // After versioning, which checks that the entries are the ones it saw.
    // A world with a receipt has its label already, and stays as it is.
    if let Some(label) = &world_label {
        salp_export::brand_world(&mut files, label);
    }
    if format != ExportFormat::Mcpack {
        let name = name(None);
        let bytes = salp_export::write_zip(&files, export.options).map_err(error::invalid)?;
        return Ok(vec![(name, bytes)]);
    }
    let mut names = std::collections::BTreeSet::new();
    mcpack_files(&files, &export.packs)?
        .into_iter()
        .map(|(pack, files)| {
            let bytes = salp_export::write_zip(&files, export.options).map_err(error::invalid)?;
            let name = name(Some(&pack));
            if !names.insert(name.clone()) {
                return Err(error::invalid(format!(
                    "`fileName` calls two packs `{name}`; include [pack] or [packType] in it"
                )));
            }
            Ok((name, bytes))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::host::ProjectAdmit;
    use crate::test_support::MemHost;
    use crate::Service;
    use salp_protocol::{BuildSessionOpenRequest, ChangeKind, ExportChannel, SessionChange};

    const SAVED_MANIFEST: &str = r#"{"format_version":2,"header":{"name":"Behavior","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"data","uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":[1,0,0]}]}"#;

    #[test]
    fn mcpacks_strip_their_folder_and_share_archive_level_files() {
        let pack = |id: &str, root: &str| ExportPack {
            id: id.into(),
            source: root.into(),
            root: root.into(),
            kind: PackKind::from_pack_id(id),
        };
        let packs = [
            pack("behaviorPack", "packs/BP"),
            pack("resourcePack", "packs/RP"),
        ];
        let files: salp_export::ArchiveFiles = [
            ("packs/BP/manifest.json", "bp"),
            ("packs/BP/entities/a.json", "a"),
            ("packs/BPX/stray.json", "stray"),
            ("packs/RP/manifest.json", "rp"),
        ]
        .into_iter()
        .map(|(path, text)| (path.to_owned(), text.as_bytes().to_vec()))
        .collect();
        let split = mcpack_files(&files, &packs).unwrap();
        let names = |files: &salp_export::ArchiveFiles| files.keys().cloned().collect::<Vec<_>>();
        assert_eq!(
            names(&split[0].1),
            ["entities/a.json", "manifest.json", "packs/BPX/stray.json"]
        );
        assert_eq!(
            names(&split[1].1),
            ["manifest.json", "packs/BPX/stray.json"]
        );

        let single = mcpack_files(&files, &[pack("behaviorPack", "")]).unwrap();
        assert_eq!(single[0].1.len(), files.len());

        // A pack at the project root keeps out the packs nested in it.
        let split = mcpack_files(
            &files,
            &[pack("root", ""), pack("resourcePack", "packs/RP")],
        )
        .unwrap();
        assert_eq!(
            names(&split[0].1),
            [
                "packs/BP/entities/a.json",
                "packs/BP/manifest.json",
                "packs/BPX/stray.json"
            ]
        );
        assert_eq!(names(&split[1].1), ["manifest.json"]);
    }

    #[tokio::test]
    async fn explicit_full_selection_keeps_archive_level_files() {
        let config = parse_project_config(
            r#"{"name":"Demo","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#,
        )
        .unwrap();
        let built: BuiltPacks = ["BP/a.json", "RP/b.json", "shared.json"]
            .into_iter()
            .map(|path| (path.to_owned(), "{}".into()))
            .collect();
        let mut packager = Packager {
            root: "/project".into(),
            config_key: "config.json".into(),
            source_fs: Arc::new(MemFs::new()),
            plans: vec![resolve_export(&config, &export_request()).unwrap()],
            packs: archive_packs(&config, None, &built),
            config,
            built,
            authored_version: None,
        };
        let all = packager.package(0, None).await.unwrap().files;
        assert!(all.contains_key("shared.json"));
        packager.plans[0].packs = Some(vec!["resourcePack".into(), "behaviorPack".into()]);
        assert_eq!(packager.package(0, None).await.unwrap().files, all);

        // A repeated id still selects just one of the two packs.
        packager.plans[0].packs = Some(vec!["resourcePack".into(), "resourcePack".into()]);
        let subset = packager.package(0, None).await.unwrap().files;
        assert_eq!(subset.into_keys().collect::<Vec<_>>(), ["RP/b.json"]);

        packager.plans[0].format = ExportFormat::Mcpack;
        packager
            .built
            .insert("BP/shared.json".into(), "pack-specific".into());
        for selection in [
            Some(vec!["resourcePack".into(), "behaviorPack".into()]),
            None,
        ] {
            packager.plans[0].packs = selection;
            let export = packager.package(0, None).await.unwrap();
            let error = publish_archives(export, None, true).unwrap_err();
            assert!(error.message.contains("shared.json"));
        }
    }

    #[test]
    fn pack_selection_names_project_packs() {
        let config = parse_project_config(
            r#"{"name":"p","packs":{"behaviorPack":"./BP/","resourcePack":"RP"}}"#,
        )
        .unwrap();
        let built = BuiltPacks::new();
        let all = archive_packs(&config, None, &built);
        assert_eq!(all[0].root, "BP");
        let naming = PackNaming {
            template: "[pack]_[packType]_[profile]".into(),
            profile: "release".into(),
            label: None,
        };
        let renamed = archive_packs(&config, Some(&naming), &built);
        assert_eq!(renamed[0].root, "BP_behavior_release");
        let selected = select_packs(&all, Some(&["resourcePack".into()])).unwrap();
        assert_eq!(selected.len(), 1);
        assert!(select_packs(&all, Some(&["skinPack".into()]))
            .unwrap_err()
            .to_string()
            .contains("unknown pack `skinPack`"));
        assert!(select_packs(&all, Some(&[])).is_err());
        let root = parse_project_config(r#"{"name":"p","packs":{"behaviorPack":"."}}"#).unwrap();
        assert_eq!(archive_packs(&root, None, &built)[0].root, "");
        assert_eq!(
            archive_packs(&root, Some(&naming), &built)[0].root,
            "p_behavior_release"
        );
    }

    #[test]
    fn largest_export_index_reports_the_one_based_number() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"d","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        let error = resolve_exports(
            &config,
            &ExportRequest {
                item: Some(u32::MAX),
                ..export_request()
            },
        )
        .unwrap_err();
        assert_eq!(error.code, salp_protocol::ErrorCode::InvalidInput);
        assert!(error.message.ends_with("there is no export 4294967296"));
    }

    #[test]
    fn a_format_makes_the_profiles_export_of_that_format() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"d","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"profiles":{"beta":{"extends":"release","channel":"beta","label":"beta","export":[
                {"format":"mcaddon"},
                {"format":"mcpack","packs":["resourcePack"],"channel":"rp","label":""}
            ]}}}}"#,
        )
        .unwrap();
        let plan = resolve_export(
            &config,
            &ExportRequest {
                profile: Some("beta".into()),
                format: Some(ExportFormat::Mcpack),
                ..export_request()
            },
        )
        .unwrap();
        assert_eq!(plan.packs, Some(vec!["resourcePack".to_owned()]));
        assert_eq!((plan.channel.as_deref(), plan.label), (Some("rp"), None));
        // An export without its own channel and label has the profile's, and
        // the request beats both.
        let plan = |channel: Option<&str>, label: Option<&str>| {
            let plan = resolve_export(
                &config,
                &ExportRequest {
                    profile: Some("beta".into()),
                    channel: channel.map(Into::into),
                    label: label.map(Into::into),
                    ..export_request()
                },
            )
            .unwrap();
            (plan.channel.unwrap(), plan.label)
        };
        assert_eq!(plan(None, None), ("beta".into(), Some("beta".into())));
        assert_eq!(
            plan(Some("pr-1"), Some("PR 1")),
            ("pr-1".into(), Some("PR 1".into()))
        );
        assert_eq!(plan(None, Some("")), ("beta".into(), None));
        // `false` turns the profile's channel off, and test devices need one.
        let channel = |profile: &str, channel: Option<ExportChannel>, for_device| {
            let request = ExportRequest {
                profile: Some(profile.into()),
                channel,
                for_device,
                ..export_request()
            };
            resolve_export(&config, &request).unwrap().channel
        };
        assert_eq!(channel("beta", Some(ExportChannel::Off), false), None);
        assert_eq!(channel("release", None, false), None);
        assert_eq!(channel("release", None, true).as_deref(), Some("dev"));
        assert_eq!(channel("beta", None, true).as_deref(), Some("beta"));
        let error = resolve_export(
            &config,
            &ExportRequest {
                label: Some("x\npack.description=hacked".into()),
                ..export_request()
            },
        )
        .unwrap_err();
        assert!(error.message.contains("Pack label"), "{}", error.message);
    }

    #[test]
    fn development_exports_carry_their_profiles_name_unless_turned_off() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"d","packs":{"behaviorPack":"BP"},"salp":{"profiles":{
                "phone":{"mode":"debug","export":{"channel":"phone"}},
                "quiet":{"mode":"debug","export":{"label":""}},
                "silent":{"extends":"dev","label":""},
                "ship":{"extends":"release"},
                "bad[name]":{"mode":"debug"}
            }}}"#,
        )
        .unwrap();
        let label = |profile: &str| {
            resolve_export(
                &config,
                &ExportRequest {
                    profile: Some(profile.into()),
                    ..export_request()
                },
            )
            .unwrap()
            .label
        };
        assert_eq!(label("phone").as_deref(), Some("phone"));
        assert_eq!(label("dev").as_deref(), Some("dev"));
        assert_eq!(label("quiet"), None);
        assert_eq!(label("silent"), None);
        assert_eq!(label("ship"), None);
        assert_eq!(label("release"), None);
        // A name that can't be a label leaves the packs' names alone.
        assert_eq!(label("bad[name]"), None);
    }

    fn export_request() -> ExportRequest {
        ExportRequest {
            path: "/project".into(),
            ..ExportRequest::default()
        }
    }

    async fn export_project<H: Host + ?Sized>(
        host: &H,
        request: ExportRequest,
    ) -> Result<ExportResult, HostError> {
        export(host, request, None).await
    }

    fn entries(bytes: &[u8]) -> BTreeMap<String, Vec<u8>> {
        salp_export::extract_zip_entries(bytes)
            .unwrap()
            .into_iter()
            .map(|(path, bytes)| (path.to_string(), bytes))
            .collect()
    }

    fn unpack(result: ExportResult) -> BTreeMap<String, Vec<u8>> {
        let [item] = result.exports.as_slice() else {
            panic!("expected one export, got {}", result.exports.len());
        };
        assert_eq!(item.archives.len(), 1);
        entries(&item.archives[0].bytes)
    }

    #[tokio::test]
    async fn explicit_export_identity_is_returned_and_changes_only_the_archive_copy() {
        let manifest = r#"{"format_version":2,"header":{"name":"Behavior","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"data","uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":[1,0,0]}]}"#;
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/manifest.json", manifest),
        ]);
        let request = ExportRequest {
            channel: Some("pr-42".into()),
            min_version: Some([1, 0, 9]),
            ..export_request()
        };
        let archive = export_project(&host, request).await.unwrap();
        let identity = &archive.exports[0]
            .export_allocation
            .as_ref()
            .unwrap()
            .identity;
        assert!(identity.channel.starts_with("pr-42-"));
        assert_eq!(identity.version, [1, 0, 9]);
        assert_eq!(archive.exports[0].archives[0].name, "demo-v1_0_9.mcaddon");
        let exported: serde_json::Value =
            serde_json::from_slice(&unpack(archive)["BP/manifest.json"]).unwrap();
        assert_eq!(exported["header"]["version"], serde_json::json!([1, 0, 9]));
        assert_eq!(
            host.admit_project("/project")
                .map(|a| a.source_fs)
                .unwrap()
                .read(Utf8Path::new("BP/manifest.json"))
                .await
                .unwrap(),
            manifest.as_bytes()
        );
    }

    #[tokio::test]
    async fn allocated_exports_share_versions_across_formats_and_native_requests_reject_browser_state(
    ) {
        let manifest = r#"{"format_version":2,"header":{"name":"Behavior","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"data","uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":[1,0,0]}]}"#;
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/manifest.json", manifest),
            ("worlds/test/level.dat", "level"),
        ]);
        let mut request = export_request();
        request.channel = Some("local".into());
        let mut first_id = None;
        use salp_protocol::BuildMode::{Debug, Production};
        // A template is a new pack, and development exports have a label.
        for (mode, format, sequence) in [
            (Production, ExportFormat::Mcaddon, 1),
            (Production, ExportFormat::Mcworld, 1),
            (Production, ExportFormat::Mctemplate, 2),
            (Debug, ExportFormat::Mcaddon, 3),
            (Debug, ExportFormat::Mcworld, 3),
            (Debug, ExportFormat::Mctemplate, 4),
        ] {
            request.mode = Some(mode);
            let world = format.is_world();
            request.world_path = world.then(|| "worlds/test".into());
            request.format = Some(format);
            let archive = export_project(&host, request.clone()).await.unwrap();
            let allocation = archive.exports[0].export_allocation.as_ref().unwrap();
            assert_eq!(allocation.sequence, sequence);
            assert_eq!(allocation.identity.version, [1, 0, sequence as u32]);
            assert!(archive.export_ledger.is_none());
            let files = unpack(archive);
            let path = if world {
                "behavior_packs/BP/manifest.json"
            } else {
                "BP/manifest.json"
            };
            let current: serde_json::Value = serde_json::from_slice(&files[path]).unwrap();
            if let Some(previous) = &first_id {
                assert_eq!(&current["header"]["uuid"], previous);
            } else {
                first_id = Some(current["header"]["uuid"].clone());
            }
            assert_eq!(
                files.contains_key("salp-export.json"),
                world && mode == Debug
            );
            // Minecraft imports everything at the top of an .mcaddon as a pack.
            assert!(world || files.keys().all(|path| path.starts_with("BP/")));
        }
        request.export_ledger = Some("untrusted browser state".into());
        assert!(export_project(&host, request)
            .await
            .unwrap_err()
            .message
            .contains("native exports"));
        assert_eq!(
            host.admit_project("/project")
                .map(|a| a.source_fs)
                .unwrap()
                .read_to_string(Utf8Path::new("BP/manifest.json"))
                .await
                .unwrap(),
            manifest
        );
    }

    #[tokio::test]
    async fn a_profile_with_several_exports_builds_once_and_keeps_them_apart() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"multi":{"extends":"release","export":[
                    {"format":"mcaddon","label":"beta","channel":"beta"},
                    {"format":"mcaddon","channel":"main"},
                    {"format":"mcpack","channel":"other"},
                    {"format":"mcpack","label":"rp","channel":"main"}
                ]}}}}"#,
            ),
            ("BP/manifest.json", SAVED_MANIFEST),
        ]);
        let request = ExportRequest {
            profile: Some("multi".into()),
            ..export_request()
        };
        let result = export_project(&host, request.clone()).await.unwrap();
        assert_eq!(host.workers_started("salp-archive-build"), 1);
        let names = result
            .exports
            .iter()
            .flat_map(|item| item.archives.iter().map(|archive| archive.name.as_str()))
            .collect::<Vec<_>>();
        assert_eq!(
            names,
            [
                "demo-beta-v1_0_1.mcaddon",
                "demo-v1_0_1.mcaddon",
                "demo-behavior-v1_0_1.mcpack",
                "demo-rp-behavior-v1_0_1.mcpack"
            ]
        );
        let manifest = |index: usize| -> serde_json::Value {
            let files = entries(&result.exports[index].archives[0].bytes);
            let path = if index == 2 {
                "manifest.json"
            } else {
                "BP/manifest.json"
            };
            serde_json::from_slice(&files[path]).unwrap()
        };
        // The label reaches only the export that asks for it.
        assert_eq!(manifest(0)["header"]["name"], "Behavior [beta]");
        assert_eq!(manifest(1)["header"]["name"], "Behavior");
        assert_eq!(manifest(2)["header"]["name"], "Behavior");
        // Each channel names its own packs.
        let channels = result
            .exports
            .iter()
            .map(|item| {
                item.export_allocation
                    .as_ref()
                    .unwrap()
                    .identity
                    .channel
                    .clone()
            })
            .collect::<Vec<_>>();
        assert!(channels[0].starts_with("beta-"));
        assert!(channels[1].starts_with("main-"));
        assert!(channels[2].starts_with("other-"));
        let uuids = (0..3)
            .map(|index| manifest(index)["header"]["uuid"].to_string())
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(uuids.len(), 3);
        // Two exports on one channel hold the same pack at the same version.
        let identity = |index: usize| {
            &result.exports[index]
                .export_allocation
                .as_ref()
                .unwrap()
                .identity
        };
        assert_eq!(identity(1), identity(3));

        // Naming one export makes just that one, from its own build.
        let alone = export_project(
            &host,
            ExportRequest {
                item: Some(1),
                ..request
            },
        )
        .await
        .unwrap();
        assert_eq!(host.workers_started("salp-archive-build"), 2);
        assert_eq!(alone.exports.len(), 1);
        assert_eq!(alone.exports[0].archives[0].name, "demo-v1_0_2.mcaddon");
    }

    #[tokio::test]
    async fn releases_keep_manifest_identities_unless_a_channel_is_named() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"release":{"export":[
                    {"format":"mcaddon"},
                    {"format":"mcpack","channel":"side"}
                ]}}}}"#,
            ),
            ("BP/manifest.json", SAVED_MANIFEST),
        ]);
        let header = |bytes: &[u8], path: &str| -> serde_json::Value {
            serde_json::from_slice::<serde_json::Value>(&entries(bytes)[path]).unwrap()["header"]
                .clone()
        };
        let authored = "11111111-1111-4111-8111-111111111111";
        let request = ExportRequest {
            path: "/project".into(),
            ..ExportRequest::default()
        };
        // Exporting again changes nothing.
        for _ in 0..2 {
            let result = export_project(&host, request.clone()).await.unwrap();
            let [release, side] = &result.exports[..] else {
                panic!("two exports");
            };
            assert!(release.export_allocation.is_none());
            assert!(!release.version_reused);
            assert_eq!(release.version, Some([1, 0, 0]));
            assert_eq!(release.archives[0].name, "demo-v1_0_0.mcaddon");
            let packs = header(&release.archives[0].bytes, "BP/manifest.json");
            assert_eq!(packs["uuid"], authored);
            assert_eq!(packs["version"], serde_json::json!([1, 0, 0]));
            assert_eq!(side.version, Some([1, 0, 1]));
            let packs = header(&side.archives[0].bytes, "manifest.json");
            assert_ne!(packs["uuid"], authored);
        }
        // Each of these asks for a version history.
        for named in [
            ExportRequest {
                channel: Some("test".into()),
                ..request.clone()
            },
            ExportRequest {
                for_device: true,
                min_version: Some([1, 2, 0]),
                ..request.clone()
            },
        ] {
            let result = export_project(&host, named).await.unwrap();
            assert!(result.exports[0].export_allocation.is_some());
        }
        // Nothing switches a release to other UUIDs without saying so.
        let error = export_project(
            &host,
            ExportRequest {
                format: Some(ExportFormat::Mcaddon),
                min_version: Some([1, 2, 0]),
                ..request.clone()
            },
        )
        .await
        .unwrap_err();
        assert!(
            error.message.contains("name a channel"),
            "{}",
            error.message
        );

        // Another format or label of the same build is no other release.
        let release = |format, label: &str| ExportRequest {
            format: Some(format),
            channel: Some(ExportChannel::Off),
            label: Some(label.into()),
            ..request.clone()
        };
        let files = host.admit_project("/project").unwrap().source_fs;
        let write = |text: String| {
            let files = files.clone();
            async move {
                files
                    .write(Utf8Path::new("BP/manifest.json"), text.as_bytes())
                    .await
                    .unwrap()
            }
        };
        let reused = |request| async {
            export_project(&host, request).await.unwrap().exports[0].version_reused
        };
        assert!(!reused(release(ExportFormat::Mcpack, "beta")).await);
        // Changed packs need a new version, which then is fine.
        let changed = SAVED_MANIFEST.replace("Behavior", "Changed");
        write(changed.clone()).await;
        assert!(reused(release(ExportFormat::Mcaddon, "")).await);
        assert!(!reused(release(ExportFormat::Mcaddon, "")).await);
        write(
            changed
                .replace("Changed", "Again")
                .replace("[1,0,0]", "[1,0,1]"),
        )
        .await;
        assert!(!reused(release(ExportFormat::Mcaddon, "")).await);
    }

    #[tokio::test]
    async fn mcworld_export_bundles_the_chosen_world_and_both_freshly_built_packs() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP","resource":"RP"},"salp":{"profiles":{"release":{"target":"custom/release","packFolder":"[pack]_release"}}}}"#,
            ),
            (
                "BP/manifest.json",
                r#"{"format_version":2,"header":{"name":"Behavior","description":"BP","uuid":"11111111-1111-4111-8111-111111111111","version":[2,3,4]},"modules":[{"type":"data","uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":[2,3,4]}]}"#,
            ),
            (
                "RP/manifest.json",
                r#"{"format_version":2,"header":{"name":"Resource","description":"RP","uuid":"22222222-2222-4222-8222-222222222222","version":[3,4,5]},"modules":[{"type":"resources","uuid":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","version":[3,4,5]}]}"#,
            ),
            ("BP/functions/hello.mcfunction", "say fresh behavior"),
            ("worlds/chosen/level.dat", "chosen level"),
            ("worlds/chosen/levelname.txt", "Chosen world"),
            (
                "worlds/chosen/world_behavior_packs.json",
                r#"[{"pack_id":"11111111-1111-4111-8111-111111111111","version":[1,0,0]}]"#,
            ),
            ("worlds/other/level.dat", "other level"),
            (
                "target/release/BP/functions/hello.mcfunction",
                "say stale behavior",
            ),
            ("custom/release/sentinel.txt", "keep me"),
        ]);
        let fs = host.admit_project("/project").unwrap().source_fs;
        fs.write(Utf8Path::new("RP/textures/fresh.png"), &[137, 0, 255, 7])
            .await
            .unwrap();
        fs.write(
            Utf8Path::new("worlds/chosen/db/000001.log"),
            &[0, 255, 1, 128],
        )
        .await
        .unwrap();
        let before = fs.walk_files(Utf8Path::new("")).await.unwrap();
        let result = export_project(
            &host,
            ExportRequest {
                format: Some(ExportFormat::Mcworld),
                world_path: Some("worlds/chosen".into()),
                ..export_request()
            },
        )
        .await
        .unwrap();
        assert_eq!(result.exports[0].archives[0].name, "chosen-v3_4_5.mcworld");
        let files = unpack(result);
        assert_eq!(files["level.dat"], b"chosen level");
        assert_eq!(files["levelname.txt"], b"Chosen world");
        assert_eq!(files["db/000001.log"], [0, 255, 1, 128]);
        assert!(!files.contains_key("manifest.json"));
        assert!(!files.contains_key("texts/en_US.lang"));
        assert!(!files
            .keys()
            .any(|path| path.starts_with("worlds/") || path.contains("sentinel")));
        for (kind, payload, expected) in [
            (
                "behavior",
                "functions/hello.mcfunction",
                b"say fresh behavior".as_slice(),
            ),
            ("resource", "textures/fresh.png", &[137, 0, 255, 7]),
        ] {
            let list: serde_json::Value =
                serde_json::from_slice(&files[&format!("world_{kind}_packs.json")]).unwrap();
            assert_eq!(list.as_array().unwrap().len(), 1);
            let (manifest_path, manifest_bytes) = files
                .iter()
                .find(|(path, _)| {
                    path.starts_with(&format!("{kind}_packs/")) && path.ends_with("/manifest.json")
                })
                .unwrap();
            let manifest: serde_json::Value = serde_json::from_slice(manifest_bytes).unwrap();
            assert_eq!(list[0]["pack_id"], manifest["header"]["uuid"]);
            assert_eq!(list[0]["version"], manifest["header"]["version"]);
            assert_eq!(
                files[&format!(
                    "{}/{payload}",
                    manifest_path.trim_end_matches("/manifest.json")
                )],
                expected
            );
        }
        let after = fs.walk_files(Utf8Path::new("")).await.unwrap();
        // Builds may refresh salp/.local/cache even with no_cache export sessions; the
        // durable custom release tree and project sources must stay untouched.
        let project_files = |paths: &[camino::Utf8PathBuf]| {
            paths
                .iter()
                .filter(|path| !path.as_str().starts_with("salp/.local/cache/"))
                .cloned()
                .collect::<Vec<_>>()
        };
        assert_eq!(project_files(&after), project_files(&before));
        assert_eq!(
            fs.read(Utf8Path::new("custom/release/sentinel.txt"))
                .await
                .unwrap(),
            b"keep me"
        );
    }

    #[tokio::test]
    async fn mcpack_exports_name_one_archive_per_pack_at_one_version() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#,
            ),
            ("BP/manifest.json", SAVED_MANIFEST),
            (
                "RP/manifest.json",
                r#"{"format_version":2,"header":{"name":"Resource","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]},"modules":[{"type":"resources","uuid":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","version":[1,0,0]}]}"#,
            ),
            ("RP/textures/a.txt", "texture"),
        ]);
        let result = export_project(
            &host,
            ExportRequest {
                format: Some(ExportFormat::Mcpack),
                channel: Some("local".into()),
                ..export_request()
            },
        )
        .await
        .unwrap();
        let names = result.exports[0]
            .archives
            .iter()
            .map(|archive| archive.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(names, ["demo-bp-v1_0_1.mcpack", "demo-rp-v1_0_1.mcpack"]);
        for archive in &result.exports[0].archives {
            let files = entries(&archive.bytes);
            let manifest: serde_json::Value =
                serde_json::from_slice(&files["manifest.json"]).unwrap();
            assert_eq!(
                manifest["header"]["version"],
                serde_json::json!(
                    result.exports[0]
                        .export_allocation
                        .as_ref()
                        .unwrap()
                        .identity
                        .version
                )
            );
        }
        assert!(entries(&result.exports[0].archives[1].bytes).contains_key("textures/a.txt"));
        // The report counts each pack's files and sizes each archive.
        let report = &result.exports[0].report;
        let packs = report
            .packs
            .iter()
            .map(|pack| (pack.id.as_str(), pack.files))
            .collect::<Vec<_>>();
        assert_eq!(packs, [("behaviorPack", 1), ("resourcePack", 2)]);
        assert_eq!(report.archives.len(), 2);
        assert_eq!(
            report.archives[1].bytes,
            result.exports[0].archives[1].bytes.len() as u64
        );
        assert!(report.warnings.is_empty());

        let only = export_project(
            &host,
            ExportRequest {
                format: Some(ExportFormat::Mcaddon),
                packs: Some(vec!["resourcePack".into()]),
                ..export_request()
            },
        )
        .await
        .unwrap();
        let files = unpack(only);
        assert!(files.contains_key("RP/manifest.json"));
        assert!(!files.contains_key("BP/manifest.json"));
    }

    #[tokio::test]
    async fn failed_archives_do_not_hide_version_reuse_on_retry() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"profiles":{"release":{"export":{"fileName":"[project]"}}}}}"#,
            ),
            ("BP/manifest.json", SAVED_MANIFEST),
            (
                "RP/manifest.json",
                r#"{"format_version":2,"header":{"name":"Resource","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]},"modules":[{"type":"resources","uuid":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","version":[1,0,0]}]}"#,
            ),
            ("RP/textures/a.txt", "texture"),
        ]);
        let request = |format| ExportRequest {
            format: Some(format),
            channel: Some(ExportChannel::Off),
            ..export_request()
        };
        let release = request(ExportFormat::Mcaddon);
        export_project(&host, release.clone()).await.unwrap();
        host.admit_project("/project")
            .unwrap()
            .source_fs
            .write(
                Utf8Path::new("BP/manifest.json"),
                SAVED_MANIFEST.replace("Behavior", "Changed").as_bytes(),
            )
            .await
            .unwrap();

        // Both pack archives get the project name, so publication fails.
        let error = export_project(&host, request(ExportFormat::Mcpack))
            .await
            .unwrap_err();
        assert!(error.message.contains("two packs"), "{}", error.message);
        let retry = export_project(&host, release).await.unwrap();
        assert!(retry.exports[0].version_reused);
    }

    #[tokio::test]
    async fn pack_archives_follow_the_profiles_pack_name() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"profiles":{"release":{"packFolder":"[pack]_release","export":{"fileName":"[project]-[packType]"}}}}}"#,
            ),
            ("BP/manifest.json", SAVED_MANIFEST),
            (
                "RP/manifest.json",
                r#"{"format_version":2,"header":{"name":"Resource","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]},"modules":[{"type":"resources","uuid":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","version":[1,0,0]}]}"#,
            ),
            ("RP/textures/a.txt", "texture"),
        ]);
        let result = export_project(
            &host,
            ExportRequest {
                format: Some(ExportFormat::Mcpack),
                ..export_request()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            result.exports[0]
                .archives
                .iter()
                .map(|archive| archive.name.as_str())
                .collect::<Vec<_>>(),
            ["Demo-behavior.mcpack", "Demo-resource.mcpack"]
        );
        let resource = entries(&result.exports[0].archives[1].bytes);
        assert!(resource.contains_key("manifest.json"));
        assert!(resource.contains_key("textures/a.txt"));
        assert!(!resource.keys().any(|path| path.starts_with("BP_release/")));

        let only = unpack(
            export_project(
                &host,
                ExportRequest {
                    packs: Some(vec!["resourcePack".into()]),
                    ..export_request()
                },
            )
            .await
            .unwrap(),
        );
        assert!(only.contains_key("RP_release/textures/a.txt"));
        assert!(!only.keys().any(|path| path.starts_with("BP_release/")));
    }

    #[tokio::test]
    async fn worlds_hold_packs_with_nested_folders() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"packFolder":"[profile]/[pack]"}}}}"#,
            ),
            ("BP/manifest.json", SAVED_MANIFEST),
            ("worlds/chosen/level.dat", "chosen level"),
        ]);
        let result = export_project(
            &host,
            ExportRequest {
                format: Some(ExportFormat::Mcworld),
                world_path: Some("worlds/chosen".into()),
                ..export_request()
            },
        )
        .await
        .unwrap();
        let files = unpack(result);
        assert!(
            files.contains_key("behavior_packs/release_BP/manifest.json"),
            "{:?}",
            files.keys()
        );
    }

    #[tokio::test]
    async fn mcworld_export_rejects_missing_or_unconfigured_worlds() {
        let host = MemHost::new(&[
            ("config.json", r#"{"name":"Demo","packs":{}}"#),
            ("BP/level.dat", "outside configured worlds"),
        ]);
        let mut request = export_request();
        request.format = Some(ExportFormat::Mcworld);
        let error = export_project(&host, request.clone()).await.unwrap_err();
        assert_eq!(error.code, salp_protocol::ErrorCode::InvalidInput);
        request.world_path = Some("BP".into());
        let error = export_project(&host, request.clone()).await.unwrap_err();
        assert_eq!(error.code, salp_protocol::ErrorCode::InvalidInput);
        request.world_path = Some("worlds/missing".into());
        let error = export_project(&host, request).await.unwrap_err();
        assert_eq!(error.code, salp_protocol::ErrorCode::NotFound);
    }

    #[tokio::test]
    async fn a_first_export_includes_scripts_imported_from_outside_the_packs() {
        let manifest = SAVED_MANIFEST.replace(
            r#""type":"data""#,
            r#""type":"script","entry":"scripts/main.js""#,
        );
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json","script"]}}}"#,
            ),
            ("BP/manifest.json", &manifest),
            ("BP/scripts/main.ts", "import '../../shared.ts';"),
            ("shared.ts", "console.log('shared source');"),
        ]);
        let files = unpack(export_project(&host, export_request()).await.unwrap());
        let bundle = std::str::from_utf8(&files["BP/scripts/main.js"]).unwrap();
        assert!(bundle.contains("shared source"));
        assert!(!files.contains_key("shared.ts"));
    }

    #[tokio::test]
    async fn exports_fresh_saved_sources_without_publishing_custom_targets_or_using_stale_output() {
        let host = MemHost::new(&[
            ("BP/manifest.json", SAVED_MANIFEST),
            (
                "config.json",
                r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"},"salp":{"profiles":{"release":{"target":"custom/release","packFolder":"[pack]_release"}}}}"#,
            ),
            ("BP/readme.txt", "saved source"),
            ("target/release/BP/readme.txt", "stale default output"),
            ("target/release/old/removed.txt", "stale deleted pack"),
            ("custom/release/sentinel.txt", "existing custom output"),
        ]);
        let fs = host.admit_project("/project").unwrap().source_fs;
        fs.write(Utf8Path::new("BP/texture.png"), &[0, 1, 255, 2])
            .await
            .unwrap();
        let before = fs.walk_files(Utf8Path::new("")).await.unwrap();
        let request = ExportRequest {
            channel: Some("main".into()),
            ..export_request()
        };
        let result = export_project(&host, request.clone()).await.unwrap();
        let identity = &result.exports[0]
            .export_allocation
            .as_ref()
            .unwrap()
            .identity;
        assert!(identity.channel.starts_with("main-"));
        assert_eq!(identity.version, [1, 0, 1]);
        let files = unpack(result);
        assert_eq!(files["BP_release/readme.txt"], b"saved source");
        assert_eq!(files["BP_release/texture.png"], [0, 1, 255, 2]);
        assert!(!files
            .keys()
            .any(|path| path.contains("removed") || path.contains("sentinel")));
        let after = fs.walk_files(Utf8Path::new("")).await.unwrap();
        let project_files = |paths: &[camino::Utf8PathBuf]| {
            paths
                .iter()
                .filter(|path| !path.as_str().starts_with("salp/.local/cache/"))
                .cloned()
                .collect::<Vec<_>>()
        };
        assert_eq!(project_files(&after), project_files(&before));
        assert_eq!(
            fs.read(Utf8Path::new("custom/release/sentinel.txt"))
                .await
                .unwrap(),
            b"existing custom output"
        );

        // A later export rereads storage, including saved configuration changes.
        fs.write(Utf8Path::new("BP/readme.txt"), b"newly saved source")
            .await
            .unwrap();
        fs.write(Utf8Path::new("config.json"), br#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#).await.unwrap();
        let second = export_project(&host, request).await.unwrap();
        assert_eq!(
            second.exports[0]
                .export_allocation
                .as_ref()
                .unwrap()
                .identity
                .version,
            [1, 0, 2]
        );
        let second = unpack(second);
        assert_eq!(second["BP/readme.txt"], b"newly saved source");
        assert!(!second.contains_key("BP_release/readme.txt"));
    }

    #[tokio::test]
    async fn a_built_session_exports_its_built_packs_without_building() {
        let service = Service::new(MemHost::new(&[
            ("BP/manifest.json", SAVED_MANIFEST),
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"out"}}}}"#,
            ),
            ("BP/readme.txt", "built source"),
        ]));
        let id = service
            .open_build(BuildSessionOpenRequest {
                path: "/project".into(),
                config_path: None,
                options: Default::default(),
            })
            .await
            .unwrap();
        service.run_build(id.clone().into()).await.unwrap();
        // Saved after the build: the export carries what the session built.
        service
            .host()
            .admit_project("/project")
            .unwrap()
            .source_fs
            .write(Utf8Path::new("BP/readme.txt"), b"saved later")
            .await
            .unwrap();
        let development = service
            .export(ExportRequest {
                profile: Some("dev".into()),
                session_id: Some(id.clone()),
                ..export_request()
            })
            .await
            .unwrap();
        assert_eq!(development.stats.files_written, 0);
        assert!(development.stats.files_cached > 0);
        let files = unpack(development);
        assert_eq!(files["BP/readme.txt"], b"built source");
        // The dev profile brands its exports.
        let manifest: serde_json::Value =
            serde_json::from_slice(&files["BP/manifest.json"]).unwrap();
        assert_eq!(manifest["header"]["name"], "Behavior [dev]");

        // Another mode than the session compiled in builds afresh.
        let release = service
            .export(ExportRequest {
                profile: Some("release".into()),
                session_id: Some(id.clone()),
                ..export_request()
            })
            .await
            .unwrap();
        let files = unpack(release);
        assert_eq!(files["BP/readme.txt"], b"saved later");
        let manifest: serde_json::Value =
            serde_json::from_slice(&files["BP/manifest.json"]).unwrap();
        assert_eq!(manifest["header"]["name"], "Behavior");
        service.dispose_build(&id).await.unwrap();
    }

    #[tokio::test]
    async fn a_labeled_world_comes_back_without_the_label() {
        /// Export the world made of `files`, and check that it stays as it is.
        async fn export(
            files: &BTreeMap<String, Vec<u8>>,
            profile: &str,
            format: ExportFormat,
        ) -> BTreeMap<String, Vec<u8>> {
            let host = MemHost::new(&[
                (
                    "config.json",
                    r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
                ),
                ("BP/manifest.json", SAVED_MANIFEST),
            ]);
            let fs = host.admit_project("/project").unwrap().source_fs;
            let path = |file: &str| Utf8Path::new("worlds/w").join(file);
            for (file, bytes) in files {
                fs.write(&path(file), bytes).await.unwrap();
            }
            let result = export_project(
                &host,
                ExportRequest {
                    profile: Some(profile.into()),
                    format: Some(format),
                    world_path: Some("worlds/w".into()),
                    ..export_request()
                },
            )
            .await
            .unwrap();
            for (file, bytes) in files {
                assert_eq!(&fs.read(&path(file)).await.unwrap(), bytes);
            }
            unpack(result).into_iter().collect()
        }
        let world = |title: &str| {
            BTreeMap::from([
                ("level.dat".to_owned(), b"level".to_vec()),
                ("levelname.txt".to_owned(), title.as_bytes().to_vec()),
            ])
        };
        let development = export(&world("My World"), "dev", ExportFormat::Mcworld).await;
        assert_eq!(development["levelname.txt"], b"My World [dev]");
        let release = export(&development, "release", ExportFormat::Mcworld).await;
        assert_eq!(release["levelname.txt"], b"My World");

        // The author's own words stay.
        let own = export(&world("My World [dev]"), "dev", ExportFormat::Mcworld).await;
        assert_eq!(own["levelname.txt"], b"My World [dev]");
        let release = export(&own, "release", ExportFormat::Mcworld).await;
        assert_eq!(release["levelname.txt"], b"My World [dev]");

        // A template has the label on its own name too.
        let name = |files: &BTreeMap<String, Vec<u8>>| {
            let lang = String::from_utf8(files["texts/en_US.lang"].clone()).unwrap();
            lang.lines()
                .find_map(|line| line.strip_prefix("pack.name="))
                .unwrap()
                .to_owned()
        };
        let development = export(&world("My World"), "dev", ExportFormat::Mctemplate).await;
        assert_eq!(name(&development), "My World [dev]");
        let release = export(&development, "release", ExportFormat::Mctemplate).await;
        assert_eq!(name(&release), "My World");
        assert_eq!(release["levelname.txt"], b"My World");
    }

    #[tokio::test]
    async fn a_released_template_has_the_version_of_the_packs() {
        let manifest = SAVED_MANIFEST.replace("[1,0,0]", "[1,2,0]");
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/manifest.json", manifest.as_str()),
            ("worlds/w/level.dat", "level"),
        ]);
        let result = export_project(
            &host,
            ExportRequest {
                format: Some(ExportFormat::Mctemplate),
                world_path: Some("worlds/w".into()),
                ..export_request()
            },
        )
        .await
        .unwrap();
        assert_eq!(result.exports[0].version, Some([1, 2, 0]));
        let template: serde_json::Value =
            serde_json::from_slice(&unpack(result)["manifest.json"]).unwrap();
        assert_eq!(template["header"]["version"], serde_json::json!([1, 2, 0]));
        assert_eq!(
            template["modules"][0]["version"],
            serde_json::json!([1, 2, 0])
        );
    }

    #[tokio::test]
    async fn saved_exports_ignore_unsaved_edits_and_session_exports_include_them() {
        let service = Service::new(MemHost::new(&[
            ("BP/manifest.json", SAVED_MANIFEST),
            (
                "config.json",
                r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/readme.txt", "saved source"),
            ("BP/texture.png", "saved pixels"),
        ]));
        let id = service
            .open_build(BuildSessionOpenRequest {
                path: "/project".into(),
                config_path: None,
                options: Default::default(),
            })
            .await
            .unwrap();
        service
            .apply_build_changes(
                &id,
                vec![
                    SessionChange::Entry {
                        path: "BP/readme.txt".into(),
                        kind: Some(ChangeKind::Overlay),
                        source: Some("unsaved source".into()),
                        bytes: None,
                    },
                    SessionChange::Entry {
                        path: "BP/texture.png".into(),
                        kind: Some(ChangeKind::BinaryOverlay),
                        source: None,
                        bytes: Some(vec![8, 9].into()),
                    },
                    SessionChange::Entry {
                        path: "config.json".into(),
                        kind: Some(ChangeKind::Overlay),
                        source: Some("invalid unsaved config".into()),
                        bytes: None,
                    },
                ],
            )
            .await
            .unwrap();
        let saved = service.export(export_request()).await.unwrap();
        let files = unpack(saved);
        assert_eq!(files["BP/readme.txt"], b"saved source");
        assert_eq!(files["BP/texture.png"], b"saved pixels");

        // A session export packages what the session holds, unsaved edits included,
        // with the configuration the session runs with.
        let development = service
            .export(ExportRequest {
                profile: Some("dev".into()),
                session_id: Some(id.clone()),
                ..export_request()
            })
            .await
            .unwrap();
        assert!(development.exports[0]
            .export_allocation
            .as_ref()
            .unwrap()
            .identity
            .channel
            .starts_with("dev-"));
        let files = unpack(development);
        assert_eq!(files["BP/readme.txt"], b"unsaved source");
        assert_eq!(files["BP/texture.png"], [8, 9]);
        // Another project's export never picks up this session's edits.
        let elsewhere = service
            .export(ExportRequest {
                path: "/other".into(),
                session_id: Some(id.clone()),
                ..export_request()
            })
            .await
            .unwrap_err();
        assert!(elsewhere.message.contains("another project"));
        service.dispose_build(&id).await.unwrap();
    }

    #[tokio::test]
    async fn invalid_saved_source_fails_without_packaging_stale_outputs_or_writing_to_disk() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
            ),
            ("BP/entity.json", "{ invalid json"),
            ("target/release/BP/entity.json", "stale successful build"),
        ]);
        let fs = host.admit_project("/project").unwrap().source_fs;
        let before = fs.walk_files(Utf8Path::new("")).await.unwrap();
        let result = export_project(&host, export_request()).await;
        assert!(result.is_err());
        assert_eq!(fs.walk_files(Utf8Path::new("")).await.unwrap(), before);
        assert_eq!(
            fs.read(Utf8Path::new("target/release/BP/entity.json"))
                .await
                .unwrap(),
            b"stale successful build"
        );
    }

    #[tokio::test]
    async fn world_export_rejects_pack_roots_that_flatten_to_one_name() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behaviorPack":"packs/BP","resourcePack":"packs_BP"}}"#,
            ),
            ("packs/BP/manifest.json", SAVED_MANIFEST),
            (
                "packs_BP/manifest.json",
                r#"{"format_version":2,"header":{"name":"Resource","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]},"modules":[{"type":"resources","uuid":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","version":[1,0,0]}]}"#,
            ),
            ("worlds/chosen/level.dat", "chosen level"),
        ]);
        for format in [ExportFormat::Mcworld, ExportFormat::Mctemplate] {
            let result = export_project(
                &host,
                ExportRequest {
                    format: Some(format),
                    world_path: Some("worlds/chosen".into()),
                    ..export_request()
                },
            )
            .await;
            let error = result.expect_err("two packs would share packs_BP/manifest.json");
            assert_eq!(error.code, salp_protocol::ErrorCode::InvalidInput);
            assert!(error.message.contains("packs_BP"), "{error:?}");
        }
    }

    async fn root_pack_files(
        format: ExportFormat,
        config_path: &str,
        worlds: &str,
        extra: &str,
    ) -> salp_export::ArchiveFiles {
        let config = format!(
            r#"{{"name":"Demo","packs":{{"behaviorPack":"."}},"worlds":["worlds/*","{worlds}/*"]}}"#
        );
        let host = MemHost::new(&[
            (config_path, &config),
            ("manifest.json", SAVED_MANIFEST),
            ("worlds/chosen/level.dat", "chosen level"),
            (extra, "test bytes"),
        ]);
        unpack(
            export_project(
                &host,
                ExportRequest {
                    format: Some(format),
                    config_path: Some(config_path.into()),
                    world_path: Some("worlds/chosen".into()),
                    ..export_request()
                },
            )
            .await
            .unwrap(),
        )
    }

    #[tokio::test]
    async fn a_windows_world_directory_stays_out_of_the_root_pack() {
        for format in [ExportFormat::Mcworld, ExportFormat::Mctemplate] {
            let files = root_pack_files(
                format,
                "config.json",
                r"region\\maps",
                "region/maps/sibling/db/000001.ldb",
            )
            .await;
            assert!(
                !files.keys().any(|name| name.ends_with("/000001.ldb")),
                "{:?}",
                files.keys()
            );
        }
    }

    #[tokio::test]
    async fn a_decomposed_world_directory_stays_out_of_the_root_pack() {
        for format in [ExportFormat::Mcworld, ExportFormat::Mctemplate] {
            let files = root_pack_files(
                format,
                "config.json",
                "Mápas",
                "Ma\u{301}pas/sibling/db/000001.ldb",
            )
            .await;
            assert!(
                !files.keys().any(|name| name.ends_with("/000001.ldb")),
                "{:?}",
                files.keys()
            );
        }
    }

    #[tokio::test]
    async fn a_custom_config_stays_out_of_the_root_pack() {
        for format in [ExportFormat::Mcworld, ExportFormat::Mctemplate] {
            let files = root_pack_files(format, "private.json", "maps", "keep.txt").await;
            assert!(
                !files.keys().any(|name| name.ends_with("/private.json")),
                "{:?}",
                files.keys()
            );
        }
    }

    #[tokio::test]
    async fn distinct_unicode_directories_stay_in_the_root_pack() {
        for format in [ExportFormat::Mcworld, ExportFormat::Mctemplate] {
            let files = root_pack_files(format, "config.json", "世界", "语言/keep.txt").await;
            assert!(
                files.keys().any(|name| name.ends_with("/语言/keep.txt")),
                "{:?}",
                files.keys()
            );
        }
    }

    #[tokio::test]
    async fn world_export_embeds_the_pack_at_the_project_root() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behaviorPack":"."}}"#,
            ),
            ("manifest.json", SAVED_MANIFEST),
            ("functions/hello.mcfunction", "say hello"),
            ("worlds/chosen/level.dat", "chosen level"),
            ("worlds/other/db/000001.ldb", "private world data"),
            ("Worlds/another/db/000002.ldb", "case variant"),
            ("Config.json", "configuration with a different spelling"),
        ]);
        for format in [ExportFormat::Mcworld, ExportFormat::Mctemplate] {
            let files = unpack(
                export_project(
                    &host,
                    ExportRequest {
                        format: Some(format),
                        world_path: Some("worlds/chosen".into()),
                        ..export_request()
                    },
                )
                .await
                .unwrap(),
            );
            assert!(
                !files.keys().any(|path| {
                    let path = path.to_ascii_lowercase();
                    path.contains("/worlds/") || path.ends_with("/config.json")
                }),
                "{:?}",
                files.keys()
            );
            assert!(
                files
                    .iter()
                    .any(|(path, bytes)| path.starts_with("behavior_packs/")
                        && path.ends_with("/functions/hello.mcfunction")
                        && bytes == b"say hello"),
                "{:?}",
                files.keys()
            );
        }
    }
}

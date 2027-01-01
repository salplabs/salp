//! Reuse of unchanged exports: when nothing they were built from has changed
//! and their version is still the newest, the archives on disk are already what
//! a new run would publish, so nothing is built or written.

use std::path::{Path, PathBuf};
use std::time::Duration;

use salp_project::TrustedSources;
use salp_project_config::ProjectConfig;
use salp_protocol::ExportAllocation;
use serde::{Deserialize, Serialize};

use super::export::WorldSummary;

const RECORDS: &str = "salp/.local/cache/export/archives.json";
const VERSION: u32 = 8;
/// How long before a run a world file must have been written for its metadata to
/// vouch for it, as for sources: file systems keep times as coarse as two seconds.
const SETTLED: Duration = Duration::from_secs(2);

/// Everything besides the sources that decides an export's archives.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ArchiveKey {
    pub salp: String,
    pub config: String,
    pub profile: String,
    pub mode: String,
    pub strict: bool,
    pub format: String,
    pub versioned: bool,
    pub packs: Option<Vec<String>>,
    pub world: Option<PathBuf>,
    pub channel: Option<String>,
    pub minimum: Option<[u32; 3]>,
    pub label: Option<String>,
    pub pipeline: String,
}

/// One file as it was left: an archive an export wrote or a world file it read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Written {
    pub path: PathBuf,
    length: u64,
    modified_ns: u128,
}

impl Written {
    pub(super) fn read(path: &Path) -> Option<Self> {
        let metadata = std::fs::metadata(path).ok()?;
        let modified_ns = metadata
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_nanos();
        Some(Self {
            path: path.to_path_buf(),
            length: metadata.len(),
            modified_ns,
        })
    }

    pub(super) fn unchanged(&self) -> bool {
        Self::read(&self.path).as_ref() == Some(self)
    }
}

/// The files an export was built from, by metadata that proves them unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Inputs {
    pub sources: TrustedSources,
    /// The files of the packaged world; empty for pack archives.
    pub world: Vec<Written>,
}

/// Every file under `folder`, sorted, or `None` when metadata can't vouch for
/// one: it was written just before `started`, or is a link.
pub(super) fn world_files(folder: &Path, started: std::time::SystemTime) -> Option<Vec<Written>> {
    let settled = started
        .checked_sub(SETTLED)?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    let mut files = Vec::new();
    let mut folders = vec![folder.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder).ok()? {
            let entry = entry.ok()?;
            let kind = entry.file_type().ok()?;
            if kind.is_dir() {
                folders.push(entry.path());
            } else {
                let file = Written::read(&entry.path())
                    .filter(|file| kind.is_file() && file.modified_ns < settled)?;
                files.push(file);
            }
        }
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Some(files)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveRecord {
    /// Where the export was asked to go: its archive, or the folder of its
    /// `.mcpack` archives. Records are sorted by it.
    destination: PathBuf,
    key: ArchiveKey,
    /// Absent when an input changed just before the build, so its metadata can't vouch for it.
    inputs: Option<Inputs>,
    /// The built manifests before versioning, which name the packs in the ledger.
    manifests: Vec<(String, String)>,
    world: Option<WorldSummary>,
    version: Option<[u32; 3]>,
    /// Absent when the packs keep their manifests' versions.
    allocation: Option<ExportAllocation>,
    archives: Vec<Written>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct RecordFile {
    version: u32,
    records: Vec<ArchiveRecord>,
    /// The archives each destination last got, reusable or not, so the next
    /// version, which names its archives anew, replaces them.
    written: Vec<(PathBuf, Vec<Written>)>,
}

/// What the last export to the same destination with the same settings left behind.
pub(super) struct Previous {
    pub version: Option<[u32; 3]>,
    /// Absent when the packs keep their manifests' versions.
    pub allocation: Option<ExportAllocation>,
    pub archives: Vec<PathBuf>,
    /// How many files it was built from, when they and its archives are as the
    /// export left them.
    pub unchanged: Option<usize>,
    pub world: Option<WorldSummary>,
    manifests: salp_export::ArchiveFiles,
}

/// Whether the archives of `exports`, which one run versions together, can be
/// kept as they are: each is unchanged, all have the same version and no newer
/// one of their packs exists. Without allocations, the manifests say the version.
pub(super) fn current(exports: &[&Previous], ledger: &Path) -> bool {
    let manifests = exports
        .iter()
        .map(|export| &export.manifests)
        .collect::<Vec<_>>();
    let allocations = exports
        .iter()
        .filter_map(|export| export.allocation.as_ref())
        .collect::<Vec<_>>();
    if !exports.iter().all(|export| export.unchanged.is_some()) {
        return false;
    }
    allocations.is_empty()
        || salp_export::still_latest(&manifests, ledger, &allocations).unwrap_or(false)
}

fn records_path(project: &Path) -> PathBuf {
    project.join(RECORDS)
}

fn load(project: &Path) -> RecordFile {
    std::fs::read(records_path(project))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<RecordFile>(&bytes).ok())
        .filter(|records| records.version == VERSION)
        .unwrap_or_default()
}

fn save(project: &Path, records: &RecordFile) {
    // A cache: failing to save only costs the next export its reuse.
    let path = records_path(project);
    if let (Some(parent), Ok(json)) = (path.parent(), serde_json::to_vec(records)) {
        // Written beside `NativeFs`, so keep a `salp/.local` created here out of git too.
        let _ = std::fs::create_dir(project.join(salp_fs::layout::PROJECT_DIR));
        if std::fs::create_dir(project.join(salp_fs::layout::INTERNAL_DIR)).is_ok() {
            let _ = std::fs::write(
                project.join(salp_fs::layout::IGNORE_FILE),
                salp_fs::layout::IGNORE_CONTENTS,
            );
        }
        let _ = std::fs::create_dir_all(parent).and_then(|()| std::fs::write(&path, json));
    }
}

pub(super) fn is_manifest(path: &str) -> bool {
    path == "manifest.json" || path.ends_with("/manifest.json")
}

/// The exports a project made before.
pub(super) struct Records<'a> {
    project: &'a super::ProjectRoot,
    config: &'a ProjectConfig,
    file: RecordFile,
    /// The last sources compared and whether they are unchanged: the exports of
    /// one run share them.
    checked: Option<(TrustedSources, bool)>,
}

impl<'a> Records<'a> {
    pub(super) fn load(project: &'a super::ProjectRoot, config: &'a ProjectConfig) -> Self {
        Self {
            file: load(project.fs.root()),
            project,
            config,
            checked: None,
        }
    }

    /// The last export to `destination` with the settings in `key`. `world` is
    /// what [`world_files`] finds now, for world archives.
    pub(super) async fn previous(
        &mut self,
        destination: &Path,
        key: &ArchiveKey,
        world: Option<&[Written]>,
    ) -> Option<Previous> {
        let record = self
            .file
            .records
            .iter()
            .find(|record| record.destination == destination && &record.key == key)?
            .clone();
        let intact = !record.archives.is_empty() && record.archives.iter().all(Written::unchanged);
        let unchanged = match &record.inputs {
            Some(inputs)
                if intact
                    && world.is_some_and(|world| world == inputs.world)
                    && self.unchanged(&inputs.sources).await =>
            {
                Some(inputs.sources.files.len() + inputs.world.len())
            }
            _ => None,
        };
        Some(Previous {
            version: record.version,
            allocation: record.allocation,
            archives: record
                .archives
                .into_iter()
                .map(|archive| archive.path)
                .collect(),
            unchanged,
            world: record.world,
            manifests: record
                .manifests
                .into_iter()
                .map(|(path, text)| (path, text.into_bytes()))
                .collect(),
        })
    }

    async fn unchanged(&mut self, sources: &TrustedSources) -> bool {
        if let Some((checked, unchanged)) = &self.checked {
            if checked == sources {
                return *unchanged;
            }
        }
        let mut renewed = sources.clone();
        let unchanged =
            salp_project::inputs_unchanged(self.project.fs.as_ref(), self.config, &mut renewed)
                .await
                .unwrap_or(false);
        if unchanged && renewed != *sources {
            renew(self.project.fs.root(), sources, &renewed);
        }
        self.checked = Some((sources.clone(), unchanged));
        unchanged
    }
}

/// Keep the metadata of `sources` that only looked changed, so the next export
/// doesn't read them again.
fn renew(project: &Path, sources: &TrustedSources, renewed: &TrustedSources) {
    let mut records = load(project);
    let inputs = records.records.iter_mut();
    for inputs in inputs.filter_map(|record| record.inputs.as_mut()) {
        if inputs.sources == *sources {
            inputs.sources = renewed.clone();
        }
    }
    save(project, &records);
}

/// Remember the archives just published for `destination`. `manifests` are
/// the built manifests before versioning.
#[allow(clippy::too_many_arguments)]
pub(super) fn record(
    project: &Path,
    destination: &Path,
    key: ArchiveKey,
    inputs: Option<Inputs>,
    manifests: &salp_export::ArchiveFiles,
    world: Option<WorldSummary>,
    version: Option<[u32; 3]>,
    allocation: Option<&ExportAllocation>,
    archives: Vec<Written>,
) {
    let mut records = load(project);
    records.version = VERSION;
    let position = records
        .records
        .binary_search_by(|record| record.destination.as_path().cmp(destination));
    let manifests = manifests
        .iter()
        .map(|(path, bytes)| Some((path.clone(), String::from_utf8(bytes.clone()).ok()?)))
        .collect::<Option<Vec<_>>>();
    let record = manifests.map(|manifests| ArchiveRecord {
        destination: destination.to_path_buf(),
        key,
        inputs,
        manifests,
        world,
        version,
        allocation: allocation.cloned(),
        archives,
    });
    match (position, record) {
        (Ok(index), Some(record)) => records.records[index] = record,
        (Err(index), Some(record)) => records.records.insert(index, record),
        (Ok(index), None) => {
            records.records.remove(index);
        }
        (Err(_), None) => return,
    }
    save(project, &records);
}

/// Remember `archives` as the ones `destination` got, returning those the
/// export before wrote there.
pub(super) fn replace_written(
    project: &Path,
    destination: &Path,
    archives: Vec<Written>,
) -> Vec<Written> {
    let mut records = load(project);
    records.version = VERSION;
    let previous = match records
        .written
        .iter_mut()
        .find(|(written, _)| written == destination)
    {
        Some((_, written)) => std::mem::replace(written, archives),
        None => {
            records.written.push((destination.to_path_buf(), archives));
            Vec::new()
        }
    };
    save(project, &records);
    previous
}

/// The cache key of the pipeline an export of this project builds with.
pub(super) async fn pipeline_key(project: &super::ProjectRoot) -> Option<String> {
    let plugins = salp_std::PluginRegistry::load(project.fs.as_ref())
        .await
        .ok()?;
    let pipeline = salp_std::BuiltinPipeline::with_plugins(plugins);
    let registry = salp_std::BuildPipeline::registry(&pipeline);
    // Hooks may read files outside the inventory, so such builds are never reused.
    (!registry.has_project_global_hooks()).then(|| registry.cache_key().to_owned())
}

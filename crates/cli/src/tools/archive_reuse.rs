//! Reuse of unchanged exports: when nothing they were built from has changed
//! and their version is still the newest, the archives on disk are already what
//! a new run would publish, so nothing is built or written.

use std::path::{Path, PathBuf};

use salp_fs::FileVersion;
use salp_project::{Renewals, TrustedSources};
use salp_project_config::ProjectConfig;
use salp_protocol::ExportAllocation;
use serde::{Deserialize, Serialize};

use super::export::WorldSummary;

const RECORDS: &str = "salp/.local/cache/export/archives.json";
const VERSION: u32 = 9;

/// A file or folder as it was seen.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Seen {
    pub path: PathBuf,
    length: u64,
    version: FileVersion,
}

impl Seen {
    pub(super) fn read(path: PathBuf) -> Option<Self> {
        let found = salp_fs::path_metadata(&path).ok()?;
        Some(Self {
            path,
            length: found.len,
            version: found.version()?,
        })
    }

    pub(super) fn unchanged(&self) -> bool {
        salp_fs::path_metadata(&self.path)
            .is_ok_and(|found| found.len == self.length && found.version() == Some(self.version))
    }
}

/// An archive that an export wrote.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct Archive {
    pub file: Seen,
    hash: String,
}

impl Archive {
    /// The one just written to `path`, with the [`salp_cache::hash`] of its bytes.
    pub(super) fn written(path: &Path, hash: String) -> Option<Self> {
        let file = Seen::read(path.to_path_buf())?;
        Some(Self { file, hash })
    }

    /// Whether the archive is still there as the export left it. Programs that
    /// sync a folder mark its files, so one that looks changed is read.
    pub(super) fn unchanged(&self) -> bool {
        self.file.unchanged() || self.holds_ours()
    }

    /// Whether the file still has what the export wrote. Not every disk tells
    /// when a file was last changed, so this reads it.
    pub(super) fn holds_ours(&self) -> bool {
        let Seen { path, length, .. } = &self.file;
        salp_fs::path_metadata(path).is_ok_and(|found| found.len == *length)
            && std::fs::read(path).is_ok_and(|bytes| salp_cache::hash(&bytes) == self.hash)
    }
}

/// The files an export was built from, by metadata that proves them unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Inputs {
    pub sources: TrustedSources,
    /// The files of the packaged world; empty for pack archives.
    pub world: Vec<Seen>,
}

/// Every file under `folder`, sorted, or `None` if the metadata of
/// one can't prove that it is unchanged: it was written just before `started_ns`, or is a link.
pub(super) fn world_files(folder: &Path, started_ns: u128) -> Option<Vec<Seen>> {
    let mut files = Vec::new();
    let mut folders = vec![folder.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder).ok()? {
            let entry = entry.ok()?;
            let kind = entry.file_type().ok()?;
            if kind.is_dir() {
                folders.push(entry.path());
            } else if kind.is_file() {
                let path = entry.path();
                let found = salp_fs::path_metadata(&path).ok()?;
                files.push(Seen {
                    path,
                    length: found.len,
                    version: salp_project::trusted_version(
                        found.modified_ns,
                        found.version(),
                        started_ns,
                    )?,
                });
            } else {
                return None;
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
    /// Tells everything besides the sources that decides what is in the archives.
    key: String,
    /// Absent when an input changed just before the build, so its metadata can't prove that it is unchanged.
    inputs: Option<Inputs>,
    /// The built manifests before versioning, which name the packs in the ledger.
    manifests: Vec<(String, String)>,
    world: Option<WorldSummary>,
    version: Option<[u32; 3]>,
    /// Absent when the packs keep their manifests' versions.
    allocation: Option<ExportAllocation>,
    archives: Vec<Archive>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct RecordFile {
    version: u32,
    records: Vec<ArchiveRecord>,
    /// The archives each destination last got, reusable or not, so the next
    /// version, which names its archives anew, replaces them.
    written: Vec<(PathBuf, Vec<Archive>)>,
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
    /// The record whose sources were last compared, and whether they are
    /// unchanged: the exports of one run share them.
    checked: Option<(usize, bool)>,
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
        key: &str,
        world: Option<&[Seen]>,
    ) -> Option<Previous> {
        let index = self
            .file
            .records
            .iter()
            .position(|record| record.destination == destination && record.key == key)?;
        let unchanged = self.unchanged(index, world).await;
        let record = &self.file.records[index];
        Some(Previous {
            version: record.version,
            allocation: record.allocation.clone(),
            archives: record
                .archives
                .iter()
                .map(|archive| archive.file.path.clone())
                .collect(),
            unchanged,
            world: record.world.clone(),
            manifests: record
                .manifests
                .iter()
                .map(|(path, text)| (path.clone(), text.clone().into_bytes()))
                .collect(),
        })
    }

    /// How many files the archives of record `index` were built from, if those
    /// and the archives are as the export left them.
    async fn unchanged(&mut self, index: usize, world: Option<&[Seen]>) -> Option<usize> {
        let record = &self.file.records[index];
        let inputs = record.inputs.as_ref()?;
        if world? != inputs.world
            || record.archives.is_empty()
            || !record.archives.iter().all(Archive::unchanged)
        {
            return None;
        }
        let sources = &inputs.sources;
        let checked = self.checked.filter(|(checked, _)| {
            let inputs = self.file.records[*checked].inputs.as_ref();
            inputs.is_some_and(|inputs| inputs.sources == *sources)
        });
        let unchanged = match checked {
            Some((_, unchanged)) => unchanged,
            None => {
                let fs = &self.project.fs;
                let found = salp_project::inputs_unchanged(fs.as_ref(), self.config, sources).await;
                let renewals = found.ok().flatten();
                if let Some(renewals) = renewals.as_ref().filter(|found| !found.is_empty()) {
                    renew(fs.root(), sources, renewals);
                }
                renewals.is_some()
            }
        };
        let files = sources.files.len() + inputs.world.len();
        self.checked = Some((index, unchanged));
        unchanged.then_some(files)
    }
}

/// Keep the metadata of `sources` that only looked changed, so the next export
/// doesn't read them again.
fn renew(project: &Path, sources: &TrustedSources, renewals: &Renewals) {
    let mut records = load(project);
    let inputs = records.records.iter_mut();
    for inputs in inputs.filter_map(|record| record.inputs.as_mut()) {
        if inputs.sources == *sources {
            inputs.sources.renew(renewals);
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
    key: String,
    inputs: Option<Inputs>,
    manifests: &salp_export::ArchiveFiles,
    world: Option<WorldSummary>,
    version: Option<[u32; 3]>,
    allocation: Option<&ExportAllocation>,
    archives: Vec<Archive>,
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
    archives: Vec<Archive>,
) -> Vec<Archive> {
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

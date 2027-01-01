//! Whole-build reuse for one-shot builds.
//!
//! A pure build (builtin, query-owned loaders and transformers, no project
//! hooks) is a function of its sources, configuration, pipeline and mode. After
//! one publishes without warnings, its outputs are stamped under a key of those
//! inputs. A later build with the same key only verifies that the stamped
//! outputs are still on disk and owned, then skips load, transform and encode.
//!
//! Native builds also save each input's size, version and content
//! fingerprint ([`StampInputs`]). A fresh session whose inputs all still match
//! rebuilds the key from those fingerprints without reading a source
//! ([`reuse_unread`]). An input is only trusted when it was last modified well
//! before it was read, so an edit within the filesystem's timestamp
//! granularity is never mistaken for the recorded content ("racy" timestamps).
//!
//! Script bundles also depend on files outside the packs. A session records
//! those beside its inputs ([`super::outside`]), so projects with scripts are
//! stamped too. A one-shot build doesn't look there before it builds, so it
//! neither writes nor matches such a stamp.

use camino::{Utf8Path, Utf8PathBuf};
use salp_cache::CacheCatalog;
#[cfg(not(target_arch = "wasm32"))]
use salp_fs::FileVersion;
#[cfg(any(test, not(target_arch = "wasm32")))]
use salp_fs::FsMetadata;
use salp_fs::{canonical_path_str, is_within, ProjectFs};
use salp_project_config::{OutputTargets, ProjectConfig};
use serde::{Deserialize, Serialize};

#[cfg(not(target_arch = "wasm32"))]
use super::outside::{self, OutsideInput};
use super::session::{validate_pack_ownership, BuildHost};
use super::types::{BuildError, BuildOptions, BuildPipeline, BuildStats};
use crate::cache::{BuildCache, CachedOutput};

pub(crate) const STAMP_VERSION: u8 = 12;
/// How much older than the read an input's modification time must be to trust it.
/// Covers coarse filesystem timestamps (FAT keeps two seconds).
#[cfg(not(target_arch = "wasm32"))]
pub(crate) const RACY_MARGIN_NS: u128 = 2_000_000_000;
/// Recorded for an input that can't be trusted yet. No file has it, even in
/// trees normalized to the epoch, so the next build always compares the input's
/// content.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) const UNVERIFIED: FileVersion = FileVersion(u128::MAX);

/// The cache already records every output's hash, so the stamp keeps only a
/// digest of those records and stays small however many outputs there are.
#[derive(Serialize, Deserialize)]
struct BuildStamp {
    outputs: String,
    files_cached: usize,
    files_rebuilt: usize,
    files_omitted: usize,
}

fn stamp_name(options: &BuildOptions) -> String {
    format!("{}_stamp.json", options.mode.as_str())
}

/// Whether these options may reuse or record a stamp. Session builds keep
/// their graph, and profiles report the phases a reuse would skip.
pub(crate) fn applies(options: &BuildOptions, pipeline: &dyn BuildPipeline) -> bool {
    !options.no_cache
        && !options.profile
        && options.memory_outputs.is_none()
        && !pipeline.registry().has_project_global_hooks()
}

/// Key of configuration, resolved targets and source fingerprints in path order.
pub(crate) fn key_of<'a>(
    config: &ProjectConfig,
    targets: &OutputTargets,
    options: &BuildOptions,
    pipeline: &dyn BuildPipeline,
    inputs: impl Iterator<Item = (&'a str, &'a str)>,
    rules: &str,
    outside: impl Iterator<Item = &'a [u8]>,
) -> Option<String> {
    let config = serde_json::to_vec(config).ok()?;
    let target = targets.fingerprint();
    let strict = [u8::from(options.strict)];
    let mut parts: Vec<&[u8]> = vec![
        b"build-stamp-v1",
        options.mode.as_str().as_bytes(),
        target.as_bytes(),
        &strict,
        &config,
        rules.as_bytes(),
        pipeline.registry().cache_key().as_bytes(),
    ];
    for (path, fingerprint) in inputs {
        parts.push(path.as_bytes());
        parts.push(fingerprint.as_bytes());
    }
    for part in outside {
        parts.push(part);
    }
    Some(salp_cache::fingerprint(parts))
}

/// Every input of a stamped build, as metadata that proves it unchanged.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Serialize, Deserialize)]
pub(crate) struct StampInputs {
    pub(crate) sources: TrustedSources,
}

/// A build's sources as metadata that proves them unchanged without reading
/// them. Discovery remembers which files there are (see
/// `salp_workspace::discover_pack_files`).
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustedSources {
    /// Ignore rules decide which script probes pack discovery covers.
    pub(crate) rules: String,
    pub files: Vec<TrustedInput>,
    /// What script bundles found outside the packs.
    pub outside: Vec<OutsideInput>,
}

/// Inputs that were read and had equal contents, by index, with the version that
/// proves them unchanged from now on.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) type Renewed = Vec<(usize, FileVersion)>;

/// New metadata for the files of a [`TrustedSources`] that only looked changed.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Default)]
pub struct Renewals {
    files: Renewed,
    outside: Renewed,
}

#[cfg(not(target_arch = "wasm32"))]
impl Renewals {
    pub fn is_empty(&self) -> bool {
        self.files.is_empty() && self.outside.is_empty()
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl TrustedSources {
    /// Take over what a comparison with these sources found, so the next one
    /// doesn't read the same files again.
    pub fn renew(&mut self, renewals: &Renewals) {
        for (index, version) in &renewals.files {
            self.files[*index].version = *version;
        }
        outside::renew(&mut self.outside, &renewals.outside);
    }
}

/// A source whose size and version identify its content, because it was
/// last modified well before it was read.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustedInput {
    pub path: String,
    pub length: u64,
    pub version: FileVersion,
    pub fingerprint: String,
}

/// The version to recognize a file by that was read after `read_started_ns`.
/// One edited just before could share it with the next edit, so it has
/// none and the next build compares its content.
#[cfg(not(target_arch = "wasm32"))]
pub fn trusted_version(
    modified_ns: Option<u128>,
    version: Option<FileVersion>,
    read_started_ns: u128,
) -> Option<FileVersion> {
    let settled = modified_ns
        .is_some_and(|modified| modified.saturating_add(RACY_MARGIN_NS) < read_started_ns);
    version.filter(|version| settled && version.time_ns() < read_started_ns)
}

/// Whether metadata proves that a file still has the contents it had with this
/// length and [`trusted_version`].
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn proven(found: &FsMetadata, length: u64, version: FileVersion) -> bool {
    !found.is_dir && found.len == length && found.version() == Some(version)
}

/// The pack sources `host` read, when every one of them can be trusted by metadata.
#[cfg(not(target_arch = "wasm32"))]
fn trusted_inputs(host: &BuildHost) -> Option<Vec<TrustedInput>> {
    host.record.published().then_some(())?;
    let read_started_ns = host.record.inputs().read_started_ns?;
    if host.record.inputs().view.has_overlays() {
        return None;
    }
    Some(
        host.record
            .inputs()
            .file_states()
            .as_map()
            .iter()
            .filter(|(path, _)| outside::in_packs(host, path.as_path()))
            .map(|(path, state)| TrustedInput {
                path: path.as_str().to_owned(),
                length: state.length,
                version: trusted_version(state.modified_ns, state.version, read_started_ns)
                    .unwrap_or(UNVERIFIED),
                fingerprint: state.fingerprint.clone(),
            })
            .collect(),
    )
}

/// The sources that the last build of `host` read, with the metadata to
/// recognize unchanged files. `None` if that isn't possible for this build.
/// `discovered` returns whether the project has a file, even if a partial build
/// didn't read it.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn trusted_sources(
    host: &BuildHost,
    pipeline: &dyn BuildPipeline,
    discovered: &(dyn Fn(&Utf8Path) -> bool + Sync),
) -> Option<TrustedSources> {
    // Generators and hooks may import files the script bundles never saw.
    if host.pipeline_key != pipeline.registry().cache_key() || !host.graph_is_recorded(pipeline) {
        return None;
    }
    Some(TrustedSources {
        rules: host.exclusions.ignore().rules_key().to_owned(),
        files: trusted_inputs(host)?,
        outside: outside::observed(host, discovered).await?,
    })
}

/// None unless the project's pack files are exactly those in `sources` and its
/// script bundles would find the same outside the packs. Only files
/// whose metadata can't prove that are read, to compare their content: ones
/// written just before the recorded build, or since without a change. Their
/// metadata is returned for [`TrustedSources::renew`].
#[cfg(not(target_arch = "wasm32"))]
pub async fn inputs_unchanged(
    source_fs: &dyn ProjectFs,
    config: &ProjectConfig,
    sources: &TrustedSources,
) -> Result<Option<Renewals>, BuildError> {
    let exclusions = salp_workspace::SourceExclusions::new(source_fs, Some(config)).await;
    if sources.rules != exclusions.ignore().rules_key() {
        return Ok(None);
    }
    let files =
        salp_workspace::discover_pack_files_with_exclusions(source_fs, config, &exclusions).await?;
    let compared = compare(source_fs, files, sources).await?;
    Ok(compared
        .filter(|compared| compared.changed.is_empty())
        .map(|compared| compared.renewals))
}

#[cfg(not(target_arch = "wasm32"))]
struct Compared {
    /// When any bytes differ, all inputs whose metadata could not prove them
    /// unchanged, as partial builds rebuild those.
    changed: Vec<String>,
    /// What the files that only looked changed are recognized by from now on.
    renewals: Renewals,
}

/// Compare `sources` with the disk, where discovery found `files`. None if there
/// are others, or if script bundles would find something else outside the packs.
#[cfg(not(target_arch = "wasm32"))]
async fn compare(
    source_fs: &dyn ProjectFs,
    files: Vec<Utf8PathBuf>,
    sources: &TrustedSources,
) -> Result<Option<Compared>, BuildError> {
    let now = now_ns();
    let Some((changed, files)) = compare_inputs(source_fs, files, &sources.files, now).await?
    else {
        return Ok(None);
    };
    let Some(outside) = outside::unchanged(source_fs, &sources.outside, now).await else {
        return Ok(None);
    };
    Ok(Some(Compared {
        changed,
        renewals: Renewals { files, outside },
    }))
}

/// The changed inputs, or None if the inventory changed.
#[cfg(not(target_arch = "wasm32"))]
async fn compare_inputs(
    source_fs: &dyn ProjectFs,
    files: Vec<Utf8PathBuf>,
    inputs: &[TrustedInput],
    read_started_ns: u128,
) -> Result<Option<(Vec<String>, Renewed)>, BuildError> {
    if files.len() != inputs.len()
        || files
            .iter()
            .zip(inputs)
            .any(|(path, input)| path.as_str() != input.path)
    {
        return Ok(None);
    }
    let metadata = source_fs.metadata_batch(&files).await?;
    if metadata.len() != files.len() {
        return Ok(None);
    }
    let mut unproven = Vec::new();
    let mut differs = false;
    for (index, (path, found)) in files.into_iter().zip(metadata).enumerate() {
        let input = &inputs[index];
        let same_size = found
            .as_ref()
            .is_some_and(|meta| !meta.is_dir && meta.len == input.length);
        differs |= !same_size;
        if !found.is_some_and(|found| proven(&found, input.length, input.version)) {
            unproven.push((index, path));
        }
    }
    // Bound peak memory and stop at the first difference.
    const READ_CHUNK: usize = 256;
    let mut renewed = Vec::new();
    for chunk in unproven.chunks(READ_CHUNK) {
        if differs {
            break;
        }
        let paths = chunk
            .iter()
            .map(|(_, path)| path.clone())
            .collect::<Vec<_>>();
        let reads = source_fs.read_batch_with_metadata(&paths).await?;
        differs = reads.len() != chunk.len();
        for (read, &(index, _)) in reads.into_iter().zip(chunk) {
            match read {
                Ok((bytes, found)) if salp_cache::hash(&bytes) == inputs[index].fingerprint => {
                    let version =
                        trusted_version(found.modified_ns, found.version(), read_started_ns);
                    renewed.extend(version.map(|version| (index, version)));
                }
                _ => differs = true,
            }
        }
    }
    let changed = if differs {
        unproven
            .into_iter()
            .map(|(_, path)| path.into_string())
            .collect()
    } else {
        Vec::new()
    };
    Ok(Some((changed, renewed)))
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn inputs_name(options: &BuildOptions) -> String {
    format!("{}_inputs.json", options.mode.as_str())
}

/// Save `sources` for [`reuse_unread`].
#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn save_inputs(
    fs: &dyn ProjectFs,
    options: &BuildOptions,
    sources: TrustedSources,
) {
    let _ = CacheCatalog::project()
        .build()
        .save_versioned(
            fs,
            &inputs_name(options),
            STAMP_VERSION,
            "inputs",
            &StampInputs { sources },
        )
        .await;
}

/// Wall-clock nanoseconds, compared with file modification times.
#[cfg(not(target_arch = "wasm32"))]
pub fn now_ns() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0)
}

/// A changed build can plan from the same input comparison that ruled out
/// whole-build reuse, without loading and checking every source twice.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) enum StampCheck {
    Full,
    Reused(Box<BuildStats>),
    Changed {
        recorded: TrustedSources,
        changed: Vec<String>,
    },
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn reuse_unread(
    source_fs: &dyn ProjectFs,
    output_fs: &dyn ProjectFs,
    config: &ProjectConfig,
    options: &BuildOptions,
    pipeline: &dyn BuildPipeline,
) -> Result<StampCheck, BuildError> {
    if !applies(options, pipeline) {
        return Ok(StampCheck::Full);
    }
    let Some(StampInputs { mut sources }) = CacheCatalog::project()
        .build()
        .load_versioned::<StampInputs>(source_fs, &inputs_name(options), STAMP_VERSION, "inputs")
        .await
    else {
        return Ok(StampCheck::Full);
    };
    let exclusions = super::load::build_exclusions(source_fs, config, options).await?;
    if sources.rules != exclusions.ignore().rules_key() {
        return Ok(StampCheck::Full);
    }
    let files =
        salp_workspace::discover_pack_files_with_exclusions(source_fs, config, &exclusions).await?;
    let Some(Compared { changed, renewals }) = compare(source_fs, files, &sources).await? else {
        return Ok(StampCheck::Full);
    };
    sources.renew(&renewals);
    if !changed.is_empty() {
        return Ok(StampCheck::Changed {
            recorded: sources,
            changed,
        });
    }
    let targets = resolve_targets(source_fs, output_fs, config, options).await?;
    let Some(key) = key_of(
        config,
        &targets,
        options,
        pipeline,
        sources
            .files
            .iter()
            .map(|input| (input.path.as_str(), input.fingerprint.as_str())),
        &sources.rules,
        outside::identities(&sources.outside),
    ) else {
        return Ok(StampCheck::Full);
    };
    let discovered = sources.files.len();
    let reused = reuse(
        source_fs, output_fs, config, &targets, options, &key, discovered, 0,
    )
    .await?;
    let Some(stats) = reused else {
        return Ok(StampCheck::Full);
    };
    // Files that only look changed are read once, not by every build from now on.
    if !renewals.is_empty() {
        save_inputs(source_fs, options, sources).await;
    }
    Ok(StampCheck::Reused(Box::new(stats)))
}

/// The pack roots, relative to the project; empty for a pack at its root.
#[cfg(not(target_arch = "wasm32"))]
fn pack_roots(config: &ProjectConfig) -> Vec<Utf8PathBuf> {
    config
        .packs
        .values()
        .map(|root| {
            let root = root.trim_start_matches("./").trim_end_matches('/');
            Utf8PathBuf::from(if root == "." { "" } else { root })
        })
        .collect()
}

/// The pack manifests' paths, relative to the project.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn manifest_paths(config: &ProjectConfig) -> Vec<Utf8PathBuf> {
    pack_roots(config)
        .into_iter()
        .map(|root| salp_fs::project_path(root.join("manifest.json")))
        .collect()
}

/// The build's targets, routing packs by the kind their manifests name; reads
/// only the manifests.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn resolve_targets(
    source_fs: &dyn ProjectFs,
    output_fs: &dyn ProjectFs,
    config: &ProjectConfig,
    options: &BuildOptions,
) -> Result<OutputTargets, BuildError> {
    let mut manifests = std::collections::BTreeMap::new();
    for path in manifest_paths(config) {
        if let Ok(bytes) = source_fs.read(&path).await {
            manifests.insert(path, bytes);
        }
    }
    Ok(options
        .targets
        .resolve(config, |path| manifests.get(path).map(Vec::as_slice))
        .for_output(output_fs)
        .await?)
}

/// Stats of the stamped build when its outputs are intact, or `None` to build.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn reuse(
    source_fs: &dyn ProjectFs,
    output_fs: &dyn ProjectFs,
    config: &ProjectConfig,
    targets: &OutputTargets,
    options: &BuildOptions,
    key: &str,
    files_discovered: usize,
    input_revision: u64,
) -> Result<Option<BuildStats>, BuildError> {
    let Some(stamp) = CacheCatalog::project()
        .build()
        .load_versioned::<BuildStamp>(source_fs, &stamp_name(options), STAMP_VERSION, key)
        .await
    else {
        return Ok(None);
    };
    let mut cache = BuildCache::load(source_fs, options.mode).await;
    // The cache must own exactly the stamped outputs under the targets, or a
    // build would prune or rewrite something.
    let owned = owned_outputs(&cache, targets);
    if outputs_digest(&owned) != stamp.outputs {
        return Ok(None);
    }
    let times = if options.trust_output {
        None
    } else {
        let Some(times) = outputs_intact(output_fs, &cache, &owned).await else {
            return Ok(None);
        };
        Some(times)
    };
    validate_pack_ownership(
        config,
        targets,
        options,
        output_fs,
        &cache,
        None,
        |destination| {
            owned
                .iter()
                .any(|(path, _)| is_within(&canonical_path_str(path), destination))
        },
    )
    .await?;
    if let Some(times) = times {
        for (path, _, modified) in times.verified(output_fs).await {
            cache.observe(&path, modified);
        }
    }
    // Ownership inherited from the other mode persists as a build would.
    cache.save(source_fs).await;
    Ok(Some(BuildStats {
        files_cached: stamp.files_cached,
        files_rebuilt: stamp.files_rebuilt,
        files_discovered,
        files_omitted: stamp.files_omitted,
        input_revision,
        ..Default::default()
    }))
}

fn owned_outputs<'a>(
    cache: &'a BuildCache,
    targets: &OutputTargets,
) -> Vec<(&'a str, &'a CachedOutput)> {
    let mut owned = targets
        .owned_roots()
        .iter()
        .flat_map(|root| cache.entries_under(root).collect::<Vec<_>>())
        .collect::<Vec<_>>();
    owned.sort_unstable_by_key(|(path, _)| *path);
    owned.dedup_by_key(|(path, _)| *path);
    owned
}

fn outputs_digest(owned: &[(&str, &CachedOutput)]) -> String {
    // The content hash already determines the length.
    let mut digest = salp_cache::Fingerprint::default();
    for (path, output) in owned {
        digest.bytes(path.as_bytes());
        digest.bytes(&output.fingerprint.to_be_bytes());
    }
    digest.finish()
}

/// Preparation reloads ownership after the partial build checked the outputs.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn still_owned(host: &BuildHost, checked: &str) -> bool {
    outputs_digest(&owned_outputs(&host.cache, &host.targets)) == checked
}

/// When every output is intact, return the times to confirm after reading.
async fn outputs_intact(
    fs: &dyn ProjectFs,
    cache: &BuildCache,
    outputs: &[(&str, &CachedOutput)],
) -> Option<crate::cache::OutputTimes> {
    let mut times = crate::cache::OutputTimes::start();
    let mut observed_indices = Vec::new();
    let mut observed_paths = Vec::new();
    let mut unread_indices = Vec::new();
    let mut unread_paths = Vec::new();
    for (index, ((path, _), seen)) in outputs
        .iter()
        .zip(cache.observed_sorted(outputs))
        .enumerate()
    {
        if let Some(seen) = seen {
            observed_indices.push((index, seen));
            observed_paths.push(Utf8PathBuf::from(*path));
        } else {
            unread_indices.push(index);
            unread_paths.push(Utf8PathBuf::from(*path));
        }
    }
    if !observed_paths.is_empty() {
        let metadata = fs.metadata_batch(&observed_paths).await.ok()?;
        if metadata.len() != observed_indices.len() {
            return None;
        }
        for ((index, seen), meta) in observed_indices.into_iter().zip(metadata) {
            let (_, expected) = outputs[index];
            if !meta.is_some_and(|meta| times.unchanged(&meta, expected.length, seen)) {
                unread_indices.push(index);
                unread_paths.push(Utf8PathBuf::from(outputs[index].0));
            }
        }
    }
    // Overlap checks with the next batch without holding more than 256 outputs.
    use futures_util::stream::{self, StreamExt};
    const CHUNK: usize = 128;
    let mut batches = stream::iter(
        unread_paths
            .chunks(CHUNK)
            .map(|paths| fs.read_batch_with_metadata(paths)),
    )
    .buffered(2);
    for idx_chunk in unread_indices.chunks(CHUNK) {
        let reads = batches.next().await?.ok()?;
        if reads.len() != idx_chunk.len() {
            return None;
        }
        let matches = |offset: usize| {
            let expected = outputs[idx_chunk[offset]].1;
            reads[offset].as_ref().is_ok_and(|(bytes, _)| {
                bytes.len() as u64 == expected.length
                    && salp_cache::hash128(bytes) == expected.fingerprint
            })
        };
        #[cfg(feature = "native")]
        let intact = if crate::cache::should_hash_in_parallel(
            reads
                .iter()
                .filter_map(|read| read.as_ref().ok().map(|(bytes, _)| bytes.len())),
        ) {
            use rayon::prelude::*;
            (0..reads.len()).into_par_iter().all(matches)
        } else {
            (0..reads.len()).all(matches)
        };
        #[cfg(not(feature = "native"))]
        let intact = (0..reads.len()).all(matches);
        if !intact {
            return None;
        }
        for (&index, read) in idx_chunk.iter().zip(reads) {
            let (_, metadata) = read.ok()?;
            let (path, expected) = outputs[index];
            times.checked(index, Utf8Path::new(path), expected.length, metadata);
        }
    }
    Some(times)
}

/// Drop any stamp before a build writes outputs it does not describe.
pub(crate) async fn clear(fs: &dyn ProjectFs, options: &BuildOptions) {
    let store = CacheCatalog::project().build();
    let _ = fs.remove_file(&store.path(&stamp_name(options))).await;
}

/// Stamp a published build that was warning-free. `key` has to cover all that
/// its graph depends on.
pub(crate) async fn record(
    host: &BuildHost,
    pipeline: &dyn BuildPipeline,
    stats: &BuildStats,
    key: Option<&str>,
) {
    // Only this build's own records were verified against its inputs.
    if host.cache.merged {
        return;
    }
    let Some(key) = key.filter(|_| stats.warnings.is_empty() && host.is_published(pipeline)) else {
        return;
    };
    let store = CacheCatalog::project().build();
    let name = stamp_name(&host.options);
    let fs = host.source_fs.as_ref();
    let owned = owned_outputs(&host.cache, &host.targets);
    let stamp = BuildStamp {
        outputs: outputs_digest(&owned),
        files_cached: owned.len(),
        files_rebuilt: stats.files_rebuilt,
        files_omitted: stats.files_omitted,
    };
    let _ = store
        .save_versioned(fs, &name, STAMP_VERSION, key, &stamp)
        .await;
}

/// Stamp a session's full build and save its inputs for [`reuse_unread`].
#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn record_session(
    host: &BuildHost,
    pipeline: &dyn BuildPipeline,
    stats: &BuildStats,
) {
    if host.record.inputs().read_started_ns.is_none() || !applies(&host.options, pipeline) {
        return;
    }
    if host.record.inputs().view.has_overlays() {
        super::partial::record_full(host, pipeline, None).await;
        return;
    }
    let sources = if stats.warnings.is_empty() {
        let files = host.record.inputs().file_states();
        trusted_sources(host, pipeline, &|path| files.get(path).is_some()).await
    } else {
        None
    };
    let key = sources.as_ref().and_then(|sources| {
        key_of(
            &host.config,
            &host.targets,
            &host.options,
            pipeline,
            sources
                .files
                .iter()
                .map(|input| (input.path.as_str(), input.fingerprint.as_str())),
            &sources.rules,
            outside::identities(&sources.outside),
        )
    });
    record(host, pipeline, stats, key.as_deref()).await;
    let store = CacheCatalog::project().build();
    let fs = host.source_fs.as_ref();
    match sources.filter(|_| key.is_some()) {
        Some(sources) => save_inputs(fs, &host.options, sources).await,
        None => {
            let _ = fs
                .remove_file(&store.path(&inputs_name(&host.options)))
                .await;
        }
    }
    super::partial::record_full(host, pipeline, key.as_deref()).await;
}

/// Newly verified times when the stamped outputs are intact. Keep the
/// records alongside them because preparation reloads ownership from disk.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn outputs_match(
    source_fs: &dyn ProjectFs,
    output_fs: &dyn ProjectFs,
    targets: &OutputTargets,
    options: &BuildOptions,
    key: &str,
) -> Option<(String, crate::cache::OutputTimes<CachedOutput>)> {
    let stamp = CacheCatalog::project()
        .build()
        .load_versioned::<BuildStamp>(source_fs, &stamp_name(options), STAMP_VERSION, key)
        .await?;
    let cache = BuildCache::load(source_fs, options.mode).await;
    let owned = owned_outputs(&cache, targets);
    if outputs_digest(&owned) != stamp.outputs {
        return None;
    }
    let times = outputs_intact(output_fs, &cache, &owned).await?;
    Some((stamp.outputs, times.with_records(&owned)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

    struct StampedFs {
        inner: MemFs,
        reads: AtomicUsize,
        modified_ns: AtomicU64,
    }

    impl ProjectFs for StampedFs {
        salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn read<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, Vec<u8>> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            self.inner.read(path)
        }

        fn metadata<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, FsMetadata> {
            Box::pin(async move {
                let mut meta = self.inner.metadata(path).await?;
                meta.modified_ns = Some(u128::from(self.modified_ns.load(Ordering::SeqCst)));
                Ok(meta)
            })
        }

        fn read_with_metadata<'a>(
            &'a self,
            path: &'a Utf8Path,
        ) -> salp_fs::FsFuture<'a, (Vec<u8>, FsMetadata)> {
            Box::pin(async move {
                let bytes = self.read(path).await?;
                let meta = self.metadata(path).await?;
                Ok((bytes, meta))
            })
        }
    }

    #[tokio::test]
    async fn an_output_replaced_during_a_read_does_not_lend_its_time() {
        let path = Utf8Path::new("out/BP/a.json");
        let fs = StampedFs {
            inner: MemFs::with_files([(path.to_string(), b"x".to_vec())]),
            reads: AtomicUsize::new(0),
            modified_ns: 1.into(),
        };
        let cache = BuildCache::empty(salp_project_config::BuildMode::Production);
        let record = CachedOutput::from_bytes(b"x");
        let times = outputs_intact(&fs, &cache, &[(path.as_str(), &record)])
            .await
            .unwrap();
        assert_eq!(fs.reads.load(Ordering::SeqCst), 1);
        fs.inner.write(path, b"y").await.unwrap();
        fs.modified_ns.store(2, Ordering::SeqCst);
        assert!(times.confirmed(&fs).await.is_empty());
    }

    #[tokio::test]
    async fn outputs_intact_checks_length_missing_future_unsettled_and_memfs() {
        let path = "out/BP/a.json";
        let record = CachedOutput::from_bytes(b"hello");

        // 1. Settled timestamp matches, but file length differs -> detects damage.
        let fs = StampedFs {
            inner: MemFs::with_files([(path.to_owned(), b"hello!".to_vec())]),
            reads: AtomicUsize::new(0),
            modified_ns: 1.into(),
        };
        let mut cache = BuildCache::empty(salp_project_config::BuildMode::Production);
        cache.record(Utf8Path::new(path), b"hello");
        cache.observe(Utf8Path::new(path), 1);
        assert!(outputs_intact(&fs, &cache, &[(path, &record)])
            .await
            .is_none());
        assert_eq!(fs.reads.load(Ordering::SeqCst), 1);

        // 2. File missing after being recorded -> returns None.
        let missing_fs = StampedFs {
            inner: MemFs::new(),
            reads: AtomicUsize::new(0),
            modified_ns: 1.into(),
        };
        assert!(outputs_intact(&missing_fs, &cache, &[(path, &record)])
            .await
            .is_none());

        // 3. Future timestamp (clock skew) is never trusted and never recorded.
        let now_ns = web_time::SystemTime::now()
            .duration_since(web_time::UNIX_EPOCH)
            .unwrap()
            .as_nanos() as u64;
        let future_ns = now_ns.saturating_add(60_000_000_000);
        let future_fs = StampedFs {
            inner: MemFs::with_files([(path.to_owned(), b"hello".to_vec())]),
            reads: AtomicUsize::new(0),
            modified_ns: future_ns.into(),
        };
        let mut future_cache = BuildCache::empty(salp_project_config::BuildMode::Production);
        future_cache.record(Utf8Path::new(path), b"hello");
        future_cache.observe(Utf8Path::new(path), future_ns);
        let observed = outputs_intact(&future_fs, &future_cache, &[(path, &record)])
            .await
            .expect("intact bytes");
        assert_eq!(future_fs.reads.load(Ordering::SeqCst), 1);
        assert!(
            observed.confirmed(&future_fs).await.is_empty(),
            "future mtime must not be recorded"
        );

        // 4. Unsettled timestamp (`now`) is verified by reading and not recorded.
        let recent_fs = StampedFs {
            inner: MemFs::with_files([(path.to_owned(), b"hello".to_vec())]),
            reads: AtomicUsize::new(0),
            modified_ns: now_ns.into(),
        };
        let recent_cache = BuildCache::empty(salp_project_config::BuildMode::Production);
        let observed = outputs_intact(&recent_fs, &recent_cache, &[(path, &record)])
            .await
            .expect("intact bytes");
        assert_eq!(recent_fs.reads.load(Ordering::SeqCst), 1);
        assert!(
            observed.confirmed(&recent_fs).await.is_empty(),
            "unsettled mtime must not be recorded"
        );

        // 5. MemFs with `modified_ns: None` always reads and records nothing.
        let mem = MemFs::with_files([(path.to_owned(), b"hello".to_vec())]);
        let observed = outputs_intact(&mem, &recent_cache, &[(path, &record)])
            .await
            .expect("intact bytes");
        assert!(observed.confirmed(&mem).await.is_empty());
    }
}

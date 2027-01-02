//! Encode, validate, and publish build outputs.
//!
//! Output publication is delegated to [`crate::output::publish_pending`]; this
//! module keeps encode preparation and the commit-permit gate.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use camino::Utf8PathBuf;
use salp_fs::{PathKey, PathSetExt, ProjectFs, SharedSource};
use salp_protocol::CommitPermit;

use crate::cache::{BuildCache, CachedOutput};

use super::types::BuildError;

/// Shared final-content encoder for both full and incremental evaluation.
/// Builtin encoding runs directly on dirty modules; plugin encoders remain
/// host effects.
pub(crate) fn encode_module(
    pipeline: &dyn super::types::BuildPipeline,
    packs: &std::collections::BTreeMap<String, String>,
    output: &camino::Utf8Path,
    loader: &str,
    content: &salp_pipeline::ModuleContent,
    mode: salp_project_config::BuildMode,
) -> Result<Option<SharedSource>, BuildError> {
    pipeline.registry().check_cancelled()?;
    if pipeline.registry().uses_builtin_encoder(loader) {
        Ok(Some(pipeline.encode_builtin(packs, output, content, mode)))
    } else {
        pipeline
            .registry()
            .encode_for(loader, output.as_str(), content, mode)
            .map(|bytes| bytes.map(|bytes| SharedSource::Binary(bytes.into())))
            .map_err(BuildError::from)
    }
}

/// One-shot gate authorizing publication of prepared build outputs.
///
/// [`Self::authorize`] may be called while preparing (before any output
/// mutation). [`Self::begin_commit`] consumes the permit immediately before the
/// first write/remove; later cancellation checks are skipped once consumed.
pub struct OutputCommitPermit<'a> {
    identity: CommitPermit,
    validate: Box<dyn Fn() -> Result<(), BuildError> + Sync + 'a>,
    consumed: AtomicBool,
}

/// Prepared output changes, which [`crate::ProjectBuildHost::commit_build`]
/// writes.
#[derive(Debug, Clone, Default)]
pub struct PendingOutputCommit {
    /// An edit revokes permission while preserving unpublished writes for the next build.
    pub(super) permit: Option<CommitPermit>,
    pub stats: crate::build::types::BuildStats,
    pub writes: Vec<(Utf8PathBuf, SharedSource)>,
    /// Also write files that already hold these bytes.
    pub rewrite: bool,
    /// Merge the loaded part of the graph into the last build only after writing.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) partial: Option<super::partial::PartialPlan>,
    /// Writes that copy a source unchanged and may be cloned from it.
    pub clones: BTreeMap<PathKey, CloneSource>,
    /// Every output this prepare encoded, by logical path, before any
    /// destination identity: what the session's built packs become.
    pub built: BTreeMap<PathKey, SharedSource>,
    /// The prepare evaluated the whole project, so `built` holds every output.
    pub complete: bool,
    /// Outputs evaluated by this prepare, including cache hits that supersede pending writes.
    pub current_outputs: BTreeSet<PathKey>,
    pub removals: BTreeSet<PathKey>,
    pub(crate) records: Vec<(Utf8PathBuf, CachedOutput)>,
}

/// A source an output copies byte for byte, as it was read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloneSource {
    /// Relative to the root both filesystems share.
    pub from: Utf8PathBuf,
    pub length: u64,
    pub modified_ns: Option<u128>,
}

/// Outputs at least this large are cloned from their source where the
/// filesystem supports it. Smaller files cost more to clone than to write.
pub(crate) const CLONE_THRESHOLD: usize = 1024 * 1024;
/// How long a clone source must have been left alone, so a same-length
/// rewrite within one coarse timestamp tick (FAT keeps two seconds) can't
/// pass for the bytes the build read.
pub(crate) const CLONE_SETTLED_NS: u128 = 2_000_000_000;

impl PendingOutputCommit {
    /// Carry unpublished mutations forward; the newest operation for each path wins.
    pub(crate) fn inherit_unpublished(&mut self, previous: Self) {
        let replaced: BTreeSet<_> = self
            .current_outputs
            .iter()
            .cloned()
            .chain(self.writes.iter().map(|(path, _)| PathKey::from(path)))
            .chain(self.removals.iter().cloned())
            .collect();
        self.complete |= previous.complete;
        for (path, bytes) in previous.built {
            self.built.entry(path).or_insert(bytes);
        }
        for (path, source) in previous.clones {
            if !replaced.contains(&path) {
                self.clones.insert(path, source);
            }
        }
        self.writes.extend(
            previous
                .writes
                .into_iter()
                .filter(|(path, _)| !replaced.contains_path(path)),
        );
        self.records.extend(
            previous
                .records
                .into_iter()
                .filter(|(path, _)| !replaced.contains_path(path)),
        );
        self.removals.extend(
            previous
                .removals
                .into_iter()
                .filter(|path| !replaced.contains(path)),
        );
        self.current_outputs.extend(
            previous
                .current_outputs
                .into_iter()
                .filter(|path| !self.removals.contains(path)),
        );
    }
}

impl<'a> OutputCommitPermit<'a> {
    pub fn new(
        identity: CommitPermit,
        validate: impl Fn() -> Result<(), BuildError> + Sync + 'a,
    ) -> Self {
        Self {
            identity,
            validate: Box::new(validate),
            consumed: AtomicBool::new(false),
        }
    }

    /// Permit that only re-checks cancellation / host validators for `revision`.
    #[cfg(test)]
    pub(crate) fn for_revision(
        session: impl Into<String>,
        revision: u64,
        validate: impl Fn() -> Result<(), BuildError> + Sync + 'a,
    ) -> Self {
        Self::new(
            CommitPermit {
                session: session.into(),
                revision,
            },
            validate,
        )
    }

    pub fn identity(&self) -> &CommitPermit {
        &self.identity
    }

    #[cfg(test)]
    pub(crate) fn is_consumed(&self) -> bool {
        self.consumed.load(Ordering::Acquire)
    }

    /// Re-validate current project/revision/cancel state before mutation.
    pub fn authorize(&self) -> Result<(), BuildError> {
        if self.consumed.load(Ordering::Acquire) {
            return Err(BuildError::PermitConsumed {
                session: self.identity.session.clone(),
                revision: self.identity.revision,
            });
        }
        (self.validate)()
    }

    /// Final check immediately before the first output mutation; consumes the permit.
    pub(crate) fn begin_commit(&self) -> Result<(), BuildError> {
        self.authorize()?;
        if self
            .consumed
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(BuildError::PermitConsumed {
                session: self.identity.session.clone(),
                revision: self.identity.revision,
            });
        }
        Ok(())
    }
}

/// A module to encode: its graph id and the emit paths the registry resolved.
/// Paths, loader and content are read from the graph while encoding.
#[derive(Clone)]
pub(crate) struct EncodeInput {
    pub(crate) source: salp_fs::FileId,
    pub(crate) target_path: PathKey,
    /// The same output in later destinations; encoded once, written to each.
    pub(crate) also: Box<[PathKey]>,
}

/// The output of a module that nothing else in the project changes, encoded and
/// hashed by the task that parsed it.
pub(crate) struct EarlyOutput {
    /// What was encoded. The output is stale if the module holds something else.
    pub(crate) content: salp_pipeline::ModuleContent,
    pub(crate) bytes: SharedSource,
    pub(crate) record: CachedOutput,
}

pub(crate) type EarlyOutputs = std::collections::HashMap<salp_fs::FileId, EarlyOutput>;

pub(crate) struct PreparedOutput {
    pub(crate) input: EncodeInput,
    pub(crate) bytes: SharedSource,
    pub(crate) record: CachedOutput,
    pub(crate) memory_changed: bool,
    pub(crate) cache_match: bool,
}

/// Commit all output changes as one recoverable operation via `crate::output`.
/// Once writes begin, cancellation is deferred until commit or rollback has settled.
pub(crate) async fn commit_outputs(
    fs: Arc<dyn ProjectFs>,
    writes: &[(Utf8PathBuf, SharedSource)],
    removals: &BTreeSet<PathKey>,
    clones: &BTreeMap<PathKey, CloneSource>,
    respelled: &[PathKey],
    rewrite: bool,
    permit: &OutputCommitPermit<'_>,
) -> Result<usize, BuildError> {
    let published = crate::output::publish_pending(
        fs.as_ref(),
        writes,
        removals,
        clones,
        respelled,
        rewrite,
        || permit.begin_commit(),
    )
    .await?;
    Ok(published.files_pruned)
}

impl From<crate::output::CommitError> for BuildError {
    fn from(error: crate::output::CommitError) -> Self {
        use crate::output::CommitError;
        match error {
            CommitError::Rollback { cause, failures } => BuildError::OutputRollback {
                cause: Box::new(BuildError::from(*cause)),
                failures,
            },
            CommitError::Write { path, source } => BuildError::OutputMutation {
                path,
                operation: "write",
                source,
            },
            CommitError::Remove { path, source } => BuildError::OutputMutation {
                path,
                operation: "remove",
                source,
            },
            CommitError::Fs(source) => BuildError::Fs(source),
        }
    }
}

#[cfg(test)]
mod commit_error_tests {
    use super::*;
    use crate::output::CommitError;
    use salp_protocol::{ErrorCode, HostError};

    #[test]
    fn backend_errors_keep_the_commit_path_and_their_typed_source() {
        use salp_fs::FsError;
        for remove in [false, true] {
            for (source, expected_code) in [
                (
                    FsError::PermissionDenied {
                        path: "out".into(),
                        message: "parent directory denied".into(),
                    },
                    ErrorCode::PermissionDenied,
                ),
                (
                    FsError::Io {
                        path: "out/.temp".into(),
                        operation: "create",
                        kind: std::io::ErrorKind::PermissionDenied,
                        message: "temporary file denied".into(),
                    },
                    ErrorCode::PermissionDenied,
                ),
                (
                    FsError::Browser {
                        path: "out/.temp".into(),
                        name: "AbortError".into(),
                        message: "browser operation aborted".into(),
                    },
                    ErrorCode::Cancelled,
                ),
                (
                    FsError::Unsupported {
                        operation: "backend publication",
                    },
                    ErrorCode::Internal,
                ),
            ] {
                let original_detail = source.to_string();
                let error = if remove {
                    CommitError::Remove {
                        path: "out/file.json".into(),
                        source,
                    }
                } else {
                    CommitError::Write {
                        path: "out/file.json".into(),
                        source,
                    }
                };
                let mapped = BuildError::from(error);
                let retained = std::error::Error::source(&mapped)
                    .unwrap()
                    .downcast_ref::<FsError>()
                    .unwrap();
                assert_eq!(retained.to_string(), original_detail);
                let projected: HostError = mapped.into();
                assert_eq!(projected.code, expected_code);
                assert_eq!(projected.paths, ["out/file.json"]);
                assert!(projected.message.contains(&original_detail));
                assert!(projected.message.contains("out/file.json"));
            }
        }
    }

    #[test]
    fn missing_written_output_is_an_internal_write_failure() {
        let projected: HostError = BuildError::from(CommitError::Write {
            path: "out/file.json".into(),
            source: salp_fs::FsError::Write {
                path: "out/file.json".into(),
                message: "written output missing after commit".into(),
            },
        })
        .into();
        assert_eq!(projected.code, ErrorCode::Internal);
        assert_eq!(projected.paths, ["out/file.json"]);
        assert!(projected
            .message
            .contains("written output missing after commit"));
    }

    #[test]
    fn unstructured_backend_errors_keep_the_output_path() {
        for error in [
            CommitError::Write {
                path: "out/file.json".into(),
                source: salp_fs::FsError::Other("backend failure".into()),
            },
            CommitError::Remove {
                path: "out/file.json".into(),
                source: salp_fs::FsError::Other("backend failure".into()),
            },
        ] {
            let projected: HostError = BuildError::from(error).into();
            assert_eq!(projected.code, ErrorCode::Internal);
            assert_eq!(projected.paths, ["out/file.json"]);
            assert_eq!(projected.causes, ["backend failure"]);
        }
    }

    #[test]
    fn output_errors_preserve_permission_codes_at_the_host_boundary() {
        let path = camino::Utf8PathBuf::from("out/file.json");
        for error in [
            CommitError::Write {
                path: path.clone(),
                source: salp_fs::FsError::PermissionDenied {
                    path: path.clone(),
                    message: "localized detail".into(),
                },
            },
            CommitError::Remove {
                path: path.clone(),
                source: salp_fs::FsError::PermissionDenied {
                    path: path.clone(),
                    message: "localized detail".into(),
                },
            },
        ] {
            let projected: HostError = BuildError::from(error).into();
            assert_eq!(projected.code, ErrorCode::PermissionDenied);
            assert_eq!(projected.paths, ["out/file.json"]);
            assert_eq!(projected.causes, ["localized detail"]);
        }
    }
}

/// Candidates in one directory above which a listing may replace reads.
const LIST_VALIDATIONS_PER_DIRECTORY: usize = 8;

/// A validation read costs about as much as listing this many directory
/// entries: 12 µs against 0.9 µs on `NativeFs` with a warm page cache.
const LISTED_ENTRIES_PER_READ: usize = 13;

/// Outputs a directory listing shows are missing, aligned with `outputs`.
/// A fresh output folder answers every candidate with one listing per
/// directory instead of one failed read per output.
///
/// A listing only saves the reads of missing outputs, and it costs one step
/// per entry, so a directory is listed only when its candidates' reads would
/// cost at least as much as listing it. Its size is taken from the outputs
/// `cache` records below it, counted no further than that limit.
async fn listed_absent(
    fs: &dyn ProjectFs,
    outputs: &[PreparedOutput],
    cache: &BuildCache,
) -> Vec<bool> {
    use futures_util::stream::{self, StreamExt};
    let root = camino::Utf8Path::new("");
    let mut candidates = outputs
        .iter()
        .enumerate()
        .filter(|(_, output)| output.cache_match)
        .map(|(index, output)| {
            let path = output.input.target_path.as_path();
            (path.parent().unwrap_or(root), path.file_name(), index)
        })
        .collect::<Vec<_>>();
    candidates.sort_unstable();
    let groups = candidates
        .chunk_by(|left, right| left.0 == right.0)
        .filter(|group| {
            let limit = group.len() * LISTED_ENTRIES_PER_READ;
            group.len() > LIST_VALIDATIONS_PER_DIRECTORY
                && cache.entries_under(group[0].0).take(limit + 1).count() <= limit
        })
        .collect::<Vec<_>>();
    // A listing that fails for another reason leaves its outputs to be read.
    let listings = stream::iter(groups.iter().map(|group| async move {
        match fs.read_dir(group[0].0).await {
            Ok(entries) => Some(entries),
            Err(salp_fs::FsError::NotFound { .. }) => Some(Vec::new()),
            Err(_) => None,
        }
    }))
    .buffered(16)
    .collect::<Vec<_>>()
    .await;
    let mut absent = vec![false; outputs.len()];
    for (group, listing) in groups.iter().zip(listings) {
        let Some(listing) = listing else {
            continue;
        };
        let mut files = listing
            .into_iter()
            .filter(|entry| !entry.is_dir)
            .map(|entry| entry.name)
            .collect::<Vec<_>>();
        files.sort_unstable();
        // Case-insensitive filesystems find `Foo.json` as `foo.json`; such a
        // name is left to the read, which resolves it as the filesystem does.
        let mut folded: Option<Vec<String>> = None;
        for &(_, name, index) in *group {
            absent[index] = name.is_none_or(|name| {
                files
                    .binary_search_by(|file| file.as_str().cmp(name))
                    .is_err()
                    && folded
                        .get_or_insert_with(|| {
                            let mut folded = files
                                .iter()
                                .map(|file| file.to_ascii_lowercase())
                                .collect::<Vec<_>>();
                            folded.sort_unstable();
                            folded
                        })
                        .binary_search(&name.to_ascii_lowercase())
                        .is_err()
            });
        }
    }
    absent
}

/// Whether each output on disk still holds its cached bytes. Outputs whose
/// size and modification time match the cache's observation are not read;
/// the others are read, and observed when they match.
#[cfg(feature = "native")]
pub(crate) async fn validate_outputs_readonly(
    fs: Arc<dyn ProjectFs>,
    outputs: &[PreparedOutput],
    cache: &BuildCache,
) -> Result<(Vec<bool>, Vec<(usize, u64)>), BuildError> {
    use futures_util::stream::{self, StreamExt};
    const VALIDATE_READ_CHUNK: usize = 256;

    let absent = listed_absent(fs.as_ref(), outputs, cache).await;
    let mut results = vec![false; outputs.len()];
    let mut times = crate::cache::OutputTimes::start();
    // Outputs observed before are confirmed by one batch of metadata reads.
    let candidates = outputs
        .iter()
        .enumerate()
        .filter(|(index, output)| output.cache_match && !absent[*index])
        .map(|(index, output)| (index, cache.observed(&output.input.target_path)))
        .collect::<Vec<_>>();
    let observed_paths = candidates
        .iter()
        .filter(|(_, seen)| seen.is_some())
        .map(|(index, _)| outputs[*index].input.target_path.to_path_buf())
        .collect::<Vec<_>>();
    let mut metadata = if observed_paths.is_empty() {
        Vec::new().into_iter()
    } else {
        match fs.metadata_batch(&observed_paths).await {
            Ok(batch) => batch.into_iter(),
            // A metadata batch error must not fail the build; fall back to
            // reading and comparing each candidate.
            Err(_) => vec![None; observed_paths.len()].into_iter(),
        }
    };
    let mut unread_indices = Vec::new();
    let mut unread_paths = Vec::new();
    for (index, seen) in candidates {
        let output = &outputs[index];
        if let Some(seen) = seen {
            let found = metadata.next().flatten();
            if found.is_some_and(|found| times.unchanged(&found, output.record.length, seen)) {
                results[index] = true;
                continue;
            }
        }
        unread_indices.push(index);
        unread_paths.push(output.input.target_path.to_path_buf());
    }
    // Overlap the next chunk's filesystem batch read with comparing the current chunk.
    let fs_ref = fs.as_ref();
    let mut chunk_stream = stream::iter(
        unread_indices
            .chunks(VALIDATE_READ_CHUNK)
            .zip(unread_paths.chunks(VALIDATE_READ_CHUNK))
            .map(|(idx_chunk, path_chunk)| async move {
                (idx_chunk, fs_ref.read_batch_with_metadata(path_chunk).await)
            }),
    )
    .buffered(2);
    while let Some((idx_chunk, reads_result)) = chunk_stream.next().await {
        let Ok(reads) = reads_result else {
            // Leave remaining outputs unvalidated (`false`) so they are rewritten.
            break;
        };
        for (&index, read) in idx_chunk.iter().zip(reads) {
            let Ok((bytes, metadata)) = read else {
                continue;
            };
            if bytes.as_slice() != outputs[index].bytes.as_ref() {
                continue;
            }
            results[index] = true;
            times.checked(
                index,
                &outputs[index].input.target_path,
                bytes.len() as u64,
                metadata,
            );
        }
    }
    Ok((results, times.confirmed(fs.as_ref()).await))
}

#[cfg(not(feature = "native"))]
pub(crate) async fn validate_outputs_readonly(
    fs: Arc<dyn ProjectFs>,
    outputs: &[PreparedOutput],
    cache: &BuildCache,
) -> Result<(Vec<bool>, Vec<(usize, u64)>), BuildError> {
    use futures_util::stream::{self, StreamExt};
    // The browser answers each read over IPC; awaiting them one at a time
    // made a no-op rebuild wait on every output in turn. `buffered` keeps
    // the answers in output order.
    const MAX_BROWSER_VALIDATIONS: usize = 16;
    let fs = fs.as_ref();
    let absent = listed_absent(fs, outputs, cache).await;
    let results = stream::iter(
        outputs
            .iter()
            .zip(absent)
            .map(|(output, absent)| async move {
                output.cache_match
                    && !absent
                    && fs
                        .read(&output.input.target_path)
                        .await
                        .is_ok_and(|bytes| bytes.as_slice() == output.bytes.as_ref())
            }),
    )
    .buffered(MAX_BROWSER_VALIDATIONS)
    .collect()
    .await;
    Ok((results, Vec::new()))
}

#[cfg(test)]
pub(crate) async fn validate_outputs(
    fs: Arc<dyn ProjectFs>,
    outputs: &[PreparedOutput],
    cache: &mut BuildCache,
) -> Result<Vec<bool>, BuildError> {
    let (results, observed) = validate_outputs_readonly(fs, outputs, cache).await?;
    for (index, modified) in observed {
        cache.observe(&outputs[index].input.target_path, modified);
    }
    Ok(results)
}

#[cfg(all(test, not(feature = "native")))]
mod browser_validation_tests {
    use super::*;
    use camino::Utf8Path;
    use salp_fs::{FsFuture, MemFs};
    use std::future::Future;
    use std::task::Poll;

    /// The first output's read finishes only once the second has started.
    struct GatedFs {
        inner: MemFs,
        second_started: tokio::sync::Notify,
    }

    impl ProjectFs for GatedFs {
        salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            Box::pin(async move {
                if path == "a.json" {
                    self.second_started.notified().await;
                } else if path == "b.json" {
                    self.second_started.notify_one();
                }
                self.inner.read(path).await
            })
        }
    }

    fn output(path: &str, expected: Option<&[u8]>) -> PreparedOutput {
        let bytes: Arc<[u8]> = Arc::from(expected.unwrap_or_default());
        PreparedOutput {
            input: EncodeInput {
                source: salp_fs::PathTable::new().intern(path),
                target_path: path.into(),
                also: Box::default(),
            },
            record: CachedOutput::from_bytes(&bytes),
            cache_match: expected.is_some(),
            bytes,
            memory_changed: false,
        }
    }

    #[tokio::test]
    async fn outputs_validate_concurrently_and_answer_in_order() {
        let fs: Arc<dyn ProjectFs> = Arc::new(GatedFs {
            inner: MemFs::with_files([
                ("a.json", b"a" as &[u8]),
                ("b.json", b"edited"),
                ("c.json", b"c"),
            ]),
            second_started: tokio::sync::Notify::new(),
        });
        let outputs = [
            output("a.json", Some(b"a")),
            output("b.json", Some(b"b")),
            output("c.json", None),
            output("missing.json", Some(b"d")),
        ];
        // Poll by hand: a sequential validator stays pending on `a.json`
        // forever, and that should fail the test instead of hanging it.
        let mut validation = std::pin::pin!(validate_outputs(
            fs,
            &outputs,
            &mut BuildCache::empty(salp_project_config::BuildMode::Production)
        ));
        let mut hits = None;
        for _ in 0..64 {
            let polled = std::future::poll_fn(|cx| Poll::Ready(validation.as_mut().poll(cx))).await;
            if let Poll::Ready(result) = polled {
                hits = Some(result.unwrap());
                break;
            }
            tokio::task::yield_now().await;
        }
        let hits = hits.expect("a pending read must not hold back the next output");
        assert_eq!(hits, [true, false, false, false]);
    }
}

#[cfg(test)]
mod rollback_tests {
    use super::*;
    use camino::Utf8Path;
    #[cfg(feature = "native")]
    use salp_fs::NativeFs;
    use salp_fs::{FsError, FsFuture, MemFs};
    #[cfg(feature = "native")]
    use tokio::sync::Notify;

    struct FailingFs(MemFs);

    impl ProjectFs for FailingFs {
        salp_fs::delegate_project_fs!(0; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
            if path == "a.json" {
                Box::pin(async { Err(FsError::Other("write denied".into())) })
            } else {
                self.0.write(path, bytes)
            }
        }
    }

    #[tokio::test]
    async fn failed_commit_restores_other_writes_and_pruned_outputs() {
        let fs = Arc::new(FailingFs(MemFs::with_files([
            ("a.json", b"old-a".as_slice()),
            ("c.json", b"old-c".as_slice()),
            ("d.json", b"old-d".as_slice()),
        ])));
        let permit = OutputCommitPermit::for_revision("test", 1, || Ok(()));
        let result = commit_outputs(
            fs.clone(),
            &[
                ("a.json".into(), b"new-a".to_vec().into()),
                ("c.json".into(), b"new-c".to_vec().into()),
            ],
            &BTreeSet::from(["d.json".into()]),
            &BTreeMap::new(),
            &[],
            false,
            &permit,
        )
        .await;
        assert!(matches!(result, Err(BuildError::OutputRollback { .. })));
        assert!(permit.is_consumed());
        assert_eq!(fs.read(Utf8Path::new("c.json")).await.unwrap(), b"old-c");
        assert_eq!(fs.read(Utf8Path::new("d.json")).await.unwrap(), b"old-d");
    }

    #[tokio::test]
    async fn cancelled_computation_never_changes_outputs() {
        let fs = Arc::new(MemFs::with_files([("a.json", b"old".as_slice())]));
        let permit = OutputCommitPermit::for_revision("test", 1, || Err(BuildError::Cancelled));
        let result = commit_outputs(
            fs.clone(),
            &[("a.json".into(), b"new".to_vec().into())],
            &BTreeSet::new(),
            &BTreeMap::new(),
            &[],
            false,
            &permit,
        )
        .await;
        assert!(matches!(result, Err(BuildError::Cancelled)));
        assert!(!permit.is_consumed());
        assert_eq!(fs.read(Utf8Path::new("a.json")).await.unwrap(), b"old");
    }

    #[tokio::test]
    async fn cancellation_during_output_reads_prevents_publication() {
        struct CancelOnRead {
            inner: MemFs,
            cancel_at: &'static str,
            cancelled: AtomicBool,
        }

        impl ProjectFs for CancelOnRead {
            salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

            fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
                if path == self.cancel_at {
                    self.cancelled.store(true, Ordering::Release);
                }
                self.inner.read(path)
            }
        }

        for (cancel_at, changed) in [("a.json", true), ("D.json", true), ("a.json", false)] {
            let fs = Arc::new(CancelOnRead {
                inner: MemFs::with_files([
                    ("a.json", b"old".as_slice()),
                    ("d.json", b"remove"),
                    ("D.json", b"keep"),
                ]),
                cancel_at,
                cancelled: AtomicBool::new(false),
            });
            let permit = OutputCommitPermit::for_revision("test", 1, || {
                if fs.cancelled.load(Ordering::Acquire) {
                    return Err(BuildError::Cancelled);
                }
                Ok(())
            });
            let (bytes, removals, respelled) = if changed {
                (
                    b"new",
                    BTreeSet::from(["d.json".into()]),
                    vec!["D.json".into()],
                )
            } else {
                (b"old", BTreeSet::new(), vec![])
            };
            let result = commit_outputs(
                fs.clone(),
                &[("a.json".into(), bytes.to_vec().into())],
                &removals,
                &BTreeMap::new(),
                &respelled,
                false,
                &permit,
            )
            .await;
            assert!(fs.cancelled.load(Ordering::Acquire));
            assert!(matches!(result, Err(BuildError::Cancelled)), "{result:?}");
            assert!(!permit.is_consumed());
            assert_eq!(
                fs.inner.read(Utf8Path::new("a.json")).await.unwrap(),
                b"old"
            );
            assert_eq!(
                fs.inner.read(Utf8Path::new("d.json")).await.unwrap(),
                b"remove"
            );
        }
    }

    #[tokio::test]
    async fn empty_commit_consumes_the_permit() {
        let permit = OutputCommitPermit::for_revision("test", 1, || Ok(()));
        let pruned = commit_outputs(
            Arc::new(MemFs::new()),
            &[],
            &BTreeSet::new(),
            &BTreeMap::new(),
            &[],
            false,
            &permit,
        )
        .await
        .unwrap();
        assert_eq!(pruned, 0);
        assert!(permit.is_consumed());
    }

    #[tokio::test]
    async fn stale_permit_denied_before_output_mutation() {
        let fs = Arc::new(MemFs::with_files([("a.json", b"old".as_slice())]));
        let permit = OutputCommitPermit::for_revision("s1", 3, || {
            Err(BuildError::StaleRevision {
                session: "s1".into(),
                revision: 3,
            })
        });
        let result = commit_outputs(
            fs.clone(),
            &[("a.json".into(), b"new".to_vec().into())],
            &BTreeSet::new(),
            &BTreeMap::new(),
            &[],
            false,
            &permit,
        )
        .await;
        assert!(matches!(
            result,
            Err(BuildError::StaleRevision { revision: 3, .. })
        ));
        assert!(!permit.is_consumed());
        assert_eq!(fs.read(Utf8Path::new("a.json")).await.unwrap(), b"old");
    }

    #[tokio::test]
    async fn consumed_permit_cannot_authorize_a_second_commit() {
        let permit = OutputCommitPermit::for_revision("s1", 1, || Ok(()));
        permit.begin_commit().unwrap();
        assert!(matches!(
            permit.authorize(),
            Err(BuildError::PermitConsumed { .. })
        ));
    }

    #[cfg(feature = "native")]
    struct FailingNativeFs {
        inner: NativeFs,
        first_write_finished: std::sync::atomic::AtomicBool,
        first_write_signal: Notify,
        failed_second_write: std::sync::atomic::AtomicBool,
    }

    #[cfg(feature = "native")]
    impl ProjectFs for FailingNativeFs {
        salp_fs::delegate_project_fs!(inner; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
            Box::pin(async move {
                if path == "a.json" {
                    let result = self.inner.write(path, bytes).await;
                    if result.is_ok() {
                        self.first_write_finished
                            .store(true, std::sync::atomic::Ordering::Release);
                    }
                    self.first_write_signal.notify_one();
                    return result;
                }
                if path == "b.json"
                    && !self
                        .failed_second_write
                        .swap(true, std::sync::atomic::Ordering::AcqRel)
                {
                    self.first_write_signal.notified().await;
                    return Err(FsError::Other("injected native output failure".into()));
                }
                self.inner.write(path, bytes).await
            })
        }
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn native_disk_commit_restores_every_output_after_mid_write_failure() {
        let directory = tempfile::tempdir().unwrap();
        for (name, bytes) in [
            ("a.json", b"old-a".as_slice()),
            ("b.json", b"old-b".as_slice()),
            ("d.json", b"old-d".as_slice()),
        ] {
            tokio::fs::write(directory.path().join(name), bytes)
                .await
                .unwrap();
        }
        let fs = Arc::new(FailingNativeFs {
            inner: NativeFs::new(directory.path()),
            first_write_finished: std::sync::atomic::AtomicBool::new(false),
            first_write_signal: Notify::new(),
            failed_second_write: std::sync::atomic::AtomicBool::new(false),
        });
        let permit = OutputCommitPermit::for_revision("native-disk", 1, || Ok(()));
        let result = commit_outputs(
            fs.clone(),
            &[
                ("a.json".into(), b"new-a".to_vec().into()),
                ("b.json".into(), b"new-b".to_vec().into()),
                ("c.json".into(), b"new-c".to_vec().into()),
            ],
            &BTreeSet::from(["d.json".into()]),
            &BTreeMap::new(),
            &[],
            false,
            &permit,
        )
        .await;
        assert!(
            matches!(result, Err(BuildError::OutputMutation { .. })),
            "{result:?}"
        );
        assert!(fs
            .first_write_finished
            .load(std::sync::atomic::Ordering::Acquire));
        assert!(fs
            .failed_second_write
            .load(std::sync::atomic::Ordering::Acquire));
        assert!(permit.is_consumed());
        for (name, expected) in [
            ("a.json", b"old-a".as_slice()),
            ("b.json", b"old-b".as_slice()),
            ("d.json", b"old-d".as_slice()),
        ] {
            assert_eq!(
                tokio::fs::read(directory.path().join(name)).await.unwrap(),
                expected
            );
        }
        assert!(!directory.path().join("c.json").exists());
    }
}

#[cfg(test)]
mod listing_validation_tests {
    use super::*;
    use camino::Utf8Path;
    use salp_fs::{FsFuture, MemFs};
    use std::sync::atomic::AtomicUsize;

    struct CountingFs {
        inner: MemFs,
        reads: AtomicUsize,
    }

    impl ProjectFs for CountingFs {
        salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            self.inner.read(path)
        }

        /// One read, like a native open answering both.
        fn read_with_metadata<'a>(
            &'a self,
            path: &'a Utf8Path,
        ) -> FsFuture<'a, (Vec<u8>, salp_fs::FsMetadata)> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            self.inner.read_with_metadata(path)
        }
    }

    fn output(path: &str, bytes: &[u8]) -> PreparedOutput {
        let record = CachedOutput::from_bytes(bytes);
        PreparedOutput {
            input: EncodeInput {
                source: salp_fs::PathTable::new().intern(path),
                target_path: path.into(),
                also: Box::default(),
            },
            bytes: SharedSource::Binary(bytes.into()),
            cache_match: true,
            record,
            memory_changed: true,
        }
    }

    /// A filesystem whose files were all modified at `modified_ns`, long ago.
    struct StampedFs {
        inner: MemFs,
        reads: AtomicUsize,
        modified_ns: std::sync::atomic::AtomicU64,
    }

    impl ProjectFs for StampedFs {
        salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            self.inner.read(path)
        }

        fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, salp_fs::FsMetadata> {
            Box::pin(async move {
                let mut metadata = self.inner.metadata(path).await?;
                metadata.modified_ns = Some(self.modified_ns.load(Ordering::SeqCst).into());
                Ok(metadata)
            })
        }
    }

    #[tokio::test]
    async fn an_observed_output_is_trusted_until_its_size_or_time_changes() {
        let path = "out/BP/a.json";
        let fs = Arc::new(StampedFs {
            inner: MemFs::with_files([(path.to_owned(), b"x".to_vec())]),
            reads: AtomicUsize::new(0),
            modified_ns: 1.into(),
        });
        let mut cache = BuildCache::empty(salp_project_config::BuildMode::Production);
        cache.record(Utf8Path::new(path), b"x");
        let outputs = [output(path, b"x")];
        let reads = || fs.reads.load(Ordering::SeqCst);

        // The first check reads the output and observes its time.
        let valid = validate_outputs(fs.clone(), &outputs, &mut cache)
            .await
            .unwrap();
        assert_eq!((valid, reads()), (vec![true], 1));
        assert_eq!(cache.observed(Utf8Path::new(path)), Some(1));
        // Unchanged size and time: trusted without a read.
        let valid = validate_outputs(fs.clone(), &outputs, &mut cache)
            .await
            .unwrap();
        assert_eq!((valid, reads()), (vec![true], 1));

        // A new time with the same bytes is read once and observed again.
        fs.modified_ns.store(2, Ordering::SeqCst);
        let valid = validate_outputs(fs.clone(), &outputs, &mut cache)
            .await
            .unwrap();
        assert_eq!((valid, reads()), (vec![true], 2));
        assert_eq!(cache.observed(Utf8Path::new(path)), Some(2));

        // Edited bytes of the same length under a new time are a miss.
        fs.inner.write(Utf8Path::new(path), b"y").await.unwrap();
        fs.modified_ns.store(3, Ordering::SeqCst);
        let valid = validate_outputs(fs.clone(), &outputs, &mut cache)
            .await
            .unwrap();
        assert_eq!((valid, reads()), (vec![false], 3));

        // A new entry for the path forgets what was observed for the old one.
        cache.record(Utf8Path::new(path), b"y");
        assert_eq!(cache.observed(Utf8Path::new(path)), None);
    }

    #[tokio::test]
    async fn unsettled_timestamp_is_never_recorded_and_same_length_rewrite_is_caught() {
        let path = "out/BP/recent.json";
        let now_ns = web_time::SystemTime::now()
            .duration_since(web_time::UNIX_EPOCH)
            .unwrap()
            .as_nanos() as u64;
        let fs = Arc::new(StampedFs {
            inner: MemFs::with_files([(path.to_owned(), b"x".to_vec())]),
            reads: AtomicUsize::new(0),
            modified_ns: now_ns.into(),
        });
        let mut cache = BuildCache::empty(salp_project_config::BuildMode::Production);
        cache.record(Utf8Path::new(path), b"x");
        let outputs = [output(path, b"x")];

        // Validating a freshly written file checks bytes AND leaves `observed`
        // unset so a same-length rewrite within the mtime quantum cannot hide.
        let valid = validate_outputs(fs.clone(), &outputs, &mut cache)
            .await
            .unwrap();
        assert_eq!(valid, vec![true]);
        assert_eq!(fs.reads.load(Ordering::SeqCst), 1);
        assert_eq!(cache.observed(Utf8Path::new(path)), None);

        // Even if an external rewrite keeps the same length and timestamp, the
        // next validation still reads the file and detects the tamper.
        fs.inner.write(Utf8Path::new(path), b"y").await.unwrap();
        let valid = validate_outputs(fs.clone(), &outputs, &mut cache)
            .await
            .unwrap();
        assert_eq!(valid, vec![false]);
        assert_eq!(fs.reads.load(Ordering::SeqCst), 2);
        assert_eq!(cache.observed(Utf8Path::new(path)), None);

        // Future timestamp (clock skew) is likewise never trusted or recorded.
        fs.inner.write(Utf8Path::new(path), b"x").await.unwrap();
        let future_ns = now_ns.saturating_add(60_000_000_000);
        fs.modified_ns.store(future_ns, Ordering::SeqCst);
        cache.observe(Utf8Path::new(path), future_ns);
        let valid = validate_outputs(fs.clone(), &outputs, &mut cache)
            .await
            .unwrap();
        assert_eq!(valid, vec![true]);
        assert_eq!(fs.reads.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn listings_answer_missing_outputs_without_reading_them() {
        let outputs = (0..12)
            .map(|index| output(&format!("out/BP/{index}.json"), b"x"))
            .collect::<Vec<_>>();
        let fresh = Arc::new(CountingFs {
            inner: MemFs::new(),
            reads: AtomicUsize::new(0),
        });
        let valid = validate_outputs(
            fresh.clone(),
            &outputs,
            &mut BuildCache::empty(salp_project_config::BuildMode::Production),
        )
        .await
        .unwrap();
        assert!(valid.iter().all(|hit| !hit));
        assert_eq!(fresh.reads.load(Ordering::SeqCst), 0);

        let published = Arc::new(CountingFs {
            inner: MemFs::with_files((0..12).map(|index| {
                let bytes: &[u8] = if index == 3 { b"edited" } else { b"x" };
                (format!("out/BP/{index}.json"), bytes.to_vec())
            })),
            reads: AtomicUsize::new(0),
        });
        let mut partial = outputs;
        partial.push(output("out/BP/missing.json", b"x"));
        let valid = validate_outputs(
            published.clone(),
            &partial,
            &mut BuildCache::empty(salp_project_config::BuildMode::Production),
        )
        .await
        .unwrap();
        let hits = valid.iter().filter(|hit| **hit).count();
        assert_eq!(hits, 11);
        assert!(!valid[3] && !valid[12]);
        assert_eq!(published.reads.load(Ordering::SeqCst), 12);
    }

    #[tokio::test]
    async fn names_listed_in_another_case_are_read() {
        let mut outputs = (0..12)
            .map(|index| output(&format!("out/BP/{index}.json"), b"x"))
            .collect::<Vec<_>>();
        outputs.push(output("out/BP/upper.json", b"x"));
        let fs = Arc::new(CountingFs {
            inner: MemFs::with_files(
                (0..12)
                    .map(|index| format!("out/BP/{index}.json"))
                    .chain(["out/BP/Upper.json".to_owned()])
                    .map(|path| (path, b"x".to_vec())),
            ),
            reads: AtomicUsize::new(0),
        });
        validate_outputs(
            fs.clone(),
            &outputs,
            &mut BuildCache::empty(salp_project_config::BuildMode::Production),
        )
        .await
        .unwrap();
        // A case-insensitive filesystem would find it, so it is not assumed absent.
        assert_eq!(fs.reads.load(Ordering::SeqCst), 13);
    }

    #[tokio::test]
    async fn a_large_directory_is_listed_only_for_enough_candidates() {
        // The cache records 200 outputs in `out/BP`; 9 candidates would read
        // less than listing it costs, 20 would not.
        let mut cache = BuildCache::empty(salp_project_config::BuildMode::Production);
        for index in 0..200 {
            cache.record(Utf8Path::new(&format!("out/BP/{index}.json")), b"x");
        }
        for (candidates, reads) in [(9, 9), (20, 0)] {
            let outputs = (0..candidates)
                .map(|index| output(&format!("out/BP/{index}.json"), b"x"))
                .collect::<Vec<_>>();
            // A fresh output folder: every candidate is missing.
            let fs = Arc::new(CountingFs {
                inner: MemFs::new(),
                reads: AtomicUsize::new(0),
            });
            let valid = validate_outputs(fs.clone(), &outputs, &mut cache)
                .await
                .unwrap();
            assert!(valid.iter().all(|hit| !hit));
            assert_eq!(
                fs.reads.load(Ordering::SeqCst),
                reads,
                "{candidates} candidates"
            );
        }
    }
}

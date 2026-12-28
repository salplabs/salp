//! Product channel-export ops. Callers allocate and publish without sequencing
//! ledger checks, reservations and finalizing themselves.
//!
//! Each op takes archive entries, so an export rewrites identities and zips
//! exactly once.

use miette::Result;
use salp_protocol::ExportAllocation;

use crate::export_allocation::{self, ArchiveFiles, PackRelease, WorldReceipt};

/// Where a channel's version history lives.
pub enum History<'a> {
    /// A ledger file on this machine, locked while it allocates.
    #[cfg(not(target_arch = "wasm32"))]
    File(&'a std::path::Path),
    /// A browser's ledger state, which the caller persists from
    /// [`Assigned::history`] before delivering anything.
    State(Option<&'a str>),
    /// No stored history: `number` grows with every build of `scope`, as a CI
    /// service's run numbers do for a repository.
    Build { scope: &'a str, number: u64 },
}

/// One export channel: every export, Development Export and the Dedicated
/// Server's packs version through one of these.
pub struct Channel<'a> {
    pub label: &'a str,
    pub history: History<'a>,
    /// Lowest version to allocate; versions still always advance.
    pub minimum: Option<[u32; 3]>,
}

/// Archive entries to version, before their identity is rewritten.
#[derive(Clone, Copy)]
pub struct Archive<'a> {
    pub files: &'a ArchiveFiles,
    /// The allocation this archive was last published with.
    pub previous: Option<&'a ExportAllocation>,
}

impl<'a> From<&'a ArchiveFiles> for Archive<'a> {
    fn from(files: &'a ArchiveFiles) -> Self {
        Self {
            files,
            previous: None,
        }
    }
}

/// The version archives publish under, and a browser's next ledger state.
#[derive(Debug)]
pub struct Assigned {
    /// One per archive, in order, all with the same version.
    pub allocations: Vec<ExportAllocation>,
    pub history: Option<String>,
}

impl Channel<'_> {
    /// The one version `archives` publish under. A pack that several of them
    /// hold counts once. They keep their previous version while all of them
    /// are what it was allocated for and it is still the newest one of their
    /// packs; otherwise all get the next one.
    pub fn assign(&self, archives: &[Archive<'_>]) -> Result<Assigned> {
        let files = archives
            .iter()
            .map(|archive| archive.files)
            .collect::<Vec<_>>();
        let (allocations, history) = match self.history {
            #[cfg(not(target_arch = "wasm32"))]
            History::File(path) => {
                let allocations = match unchanged(archives, &files, path)? {
                    Some(allocations) => allocations,
                    None => {
                        export_allocation::reserve_native(path, &files, self.label, self.minimum)?
                    }
                };
                (allocations, None)
            }
            History::State(state) => {
                let reserved = export_allocation::reserve(&files, self.label, state, self.minimum)?;
                (reserved.allocations, Some(reserved.ledger))
            }
            History::Build { scope, number } => (
                export_allocation::build_allocations(
                    &files,
                    self.label,
                    scope,
                    number,
                    self.minimum,
                )?,
                None,
            ),
        };
        Ok(Assigned {
            allocations,
            history,
        })
    }

    /// [`Self::assign`] for one archive: its allocation and a browser's next
    /// ledger state.
    pub fn assign_one(&self, files: &ArchiveFiles) -> Result<(ExportAllocation, Option<String>)> {
        let mut assigned = self.assign(&[files.into()])?;
        Ok((assigned.allocations.remove(0), assigned.history))
    }
}

/// Record packs exported with their manifests' versions. Returns which of them
/// differ from their last export with the same version, and a browser's next
/// history when it changed. A build number keeps no history to compare with.
pub fn note_releases(
    history: History<'_>,
    packs: &[&PackRelease],
) -> Result<(Vec<bool>, Option<String>)> {
    if packs.is_empty() {
        return Ok(Default::default());
    }
    match history {
        #[cfg(not(target_arch = "wasm32"))]
        History::File(path) => export_allocation::update_native(path, |previous| {
            export_allocation::note_releases(previous, packs)
        })
        .map(|reused| (reused, None)),
        History::State(state) => export_allocation::note_releases(state, packs),
        History::Build { .. } => Ok(Default::default()),
    }
}

/// The previous allocations of `archives` while they are still current.
#[cfg(not(target_arch = "wasm32"))]
fn unchanged(
    archives: &[Archive<'_>],
    files: &[&ArchiveFiles],
    path: &std::path::Path,
) -> Result<Option<Vec<ExportAllocation>>> {
    let Some(previous) = archives
        .iter()
        .map(|archive| archive.previous)
        .collect::<Option<Vec<_>>>()
    else {
        return Ok(None);
    };
    let same = files
        .iter()
        .zip(&previous)
        .all(|(files, previous)| export_allocation::files_digest(files) == previous.source_digest);
    Ok((same && still_latest(files, path, &previous)?)
        .then(|| previous.into_iter().cloned().collect()))
}

/// The channels of the version history at `path`, whose exports carry their
/// own UUIDs. None without a readable history.
#[cfg(not(target_arch = "wasm32"))]
pub fn channels(path: &std::path::Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|ledger| export_allocation::channels(&ledger))
        .unwrap_or_default()
}

/// Give archive entries `allocation`'s identity: channel UUIDs for every pack
/// and its version, with dependencies between the packs following them.
pub fn apply_identity(files: &mut ArchiveFiles, allocation: &ExportAllocation) -> Result<()> {
    crate::export_identity::rewrite_files(files, &allocation.identity)
}

/// Seal allocated archive entries for distribution by rewriting their identity.
/// Callers zip them, once or split into several archives. `receipt` adds
/// `salp-export.json`, which only worlds may carry: it maps the packs back to
/// their authored identities when the world returns to a project or server.
pub fn finalize_files(
    files: ArchiveFiles,
    allocation: &ExportAllocation,
    receipt: Option<WorldReceipt<'_>>,
) -> Result<ArchiveFiles> {
    export_allocation::finalize(files, allocation, receipt)
}

/// Whether `allocations`, one per archive, are one version and still the newest
/// one of the packs whose `manifests` (authored, before publishing) they were
/// made for. A caller that already knows the archives' content is unchanged
/// uses this to keep them instead of building again.
#[cfg(not(target_arch = "wasm32"))]
pub fn still_latest(
    manifests: &[&ArchiveFiles],
    authority_path: &std::path::Path,
    allocations: &[&ExportAllocation],
) -> Result<bool> {
    use miette::IntoDiagnostic;

    match std::fs::read_to_string(authority_path) {
        Ok(ledger) => export_allocation::still_latest(manifests, &ledger, allocations),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).into_diagnostic(),
    }
}

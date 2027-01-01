//! Product channel-export ops. Callers allocate and publish without sequencing
//! ledger checks, reservations and finalizing themselves.
//!
//! Each op takes archive entries, so an export rewrites identities and zips
//! exactly once.

use miette::Result;
use salp_protocol::ExportAllocation;

use crate::export_allocation::{self, Advance, ArchiveFiles, PackRelease, WorldReceipt};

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
    /// Lowest version to allocate; changed packs still always get a higher one.
    pub minimum: Option<[u32; 3]>,
}

/// The version archives publish under, and a browser's next ledger state.
#[derive(Debug)]
pub struct Assigned {
    /// One per archive, in order, all with the same version.
    pub allocations: Vec<ExportAllocation>,
    /// Absent when the one given is still current.
    pub history: Option<String>,
}

impl Channel<'_> {
    /// The one version `archives` publish under, before their identity is
    /// rewritten. A pack that several of them hold counts once. Packs that hold
    /// the same files as at their last version keep it, also in an archive of
    /// another format; otherwise all get the next one.
    pub fn assign(&self, archives: &[&ArchiveFiles]) -> Result<Assigned> {
        self.reserve(archives, Advance::Changed)
    }

    /// The next version for the packs with `manifests`. For callers that know
    /// themselves that the packs changed and don't pass their other files.
    pub fn advance(&self, manifests: &ArchiveFiles) -> Result<ExportAllocation> {
        let mut assigned = self.reserve(&[manifests], Advance::Always)?;
        Ok(assigned.allocations.remove(0))
    }

    fn reserve(&self, archives: &[&ArchiveFiles], advance: Advance) -> Result<Assigned> {
        let (label, minimum) = (self.label, self.minimum);
        let reserve = |state: Option<&str>| {
            export_allocation::reserve(archives, label, state, minimum, advance)
        };
        let (allocations, history) = match self.history {
            #[cfg(not(target_arch = "wasm32"))]
            History::File(path) => (export_allocation::update_native(path, reserve)?, None),
            History::State(state) => reserve(state)?,
            History::Build { scope, number } => {
                let allocations =
                    export_allocation::build_allocations(archives, label, scope, number, minimum)?;
                (allocations, None)
            }
        };
        Ok(Assigned {
            allocations,
            history,
        })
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

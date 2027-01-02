use crate::{queries::SourceCapture, BuildError};
use salp_fs::{PathKey, SharedSource};
use std::collections::BTreeMap;

use super::super::encode::PendingOutputCommit;
use salp_protocol::CommitPermit;

#[derive(Default, Clone, Copy)]
enum Disk {
    #[default]
    Never,
    Older(u64),
    Published(u64),
    // A refresh has started. The previous graph can still be reused if
    // verification finds no changes, but readers must wait for a commit.
    Checking(u64),
}

#[derive(Default)]
pub(crate) struct BuildRecord {
    inputs: SourceCapture,
    complete_graph: bool,
    disk: Disk,
    pub(super) pending: Option<PendingOutputCommit>,
    /// Only a complete evaluation can supply every logical output.
    pub(super) built: Option<BTreeMap<PathKey, SharedSource>>,
}

impl BuildRecord {
    pub(crate) fn new(inputs: SourceCapture, complete_graph: bool) -> Self {
        Self {
            inputs,
            complete_graph,
            ..Self::default()
        }
    }

    pub(crate) fn has_full_graph(&self) -> bool {
        self.complete_graph
    }

    pub(crate) fn disk_revision(&self) -> Option<u64> {
        match self.disk {
            Disk::Never => None,
            Disk::Older(rev) | Disk::Published(rev) | Disk::Checking(rev) => Some(rev),
        }
    }

    pub(crate) fn inherit_disk(&mut self, previous: Option<u64>) {
        self.disk = previous.map_or(Disk::Never, Disk::Older);
    }

    pub(crate) fn checking_sources(&mut self) {
        if let Disk::Published(revision) = self.disk {
            self.disk = Disk::Checking(revision);
        }
    }

    pub(crate) fn current_graph(&self) -> bool {
        self.complete_graph
            && matches!(self.disk, Disk::Published(r) if r == self.inputs.revision())
    }

    pub(crate) fn published(&self) -> bool {
        matches!(self.disk, Disk::Published(r) | Disk::Checking(r) if r == self.inputs.revision())
    }

    pub(crate) fn published_files(&self) -> Option<&BTreeMap<PathKey, salp_fs::SharedSource>> {
        self.published().then_some(())?;
        self.built.as_ref()
    }

    pub(crate) fn pending(&self) -> Option<&PendingOutputCommit> {
        self.pending.as_ref()
    }

    pub(crate) fn prepared_for(
        &self,
        permit: &CommitPermit,
    ) -> Result<&PendingOutputCommit, BuildError> {
        let pending = self.pending().ok_or_else(|| {
            BuildError::Other("No prepared output commit is waiting for publication".into())
        })?;
        if pending.permit.as_ref() != Some(permit) {
            return Err(BuildError::StaleRevision {
                session: permit.session.clone(),
                revision: permit.revision,
            });
        }
        Ok(pending)
    }

    pub(crate) fn pending_mut(&mut self) -> Option<&mut PendingOutputCommit> {
        self.pending.as_mut()
    }

    pub(crate) fn revoke_permit(&mut self) {
        if let Some(pending) = &mut self.pending {
            pending.permit = None;
        }
    }

    pub(crate) fn discard(&mut self) {
        if self.pending.take().is_some() {
            self.change_inputs();
        }
    }

    pub(super) fn reset_graph(&mut self) {
        self.discard();
        self.complete_graph = false;
    }

    pub(super) fn committed(
        &mut self,
        registry: &mut crate::output_registry::OutputRegistry,
    ) -> PendingOutputCommit {
        let mut pending = self.pending.take().expect("authorized before writing");
        self.retain_outputs(
            std::mem::take(&mut pending.built),
            pending.complete,
            registry,
        );
        self.disk = Disk::Published(self.inputs.revision());
        pending
    }

    fn retain_outputs(
        &mut self,
        updates: BTreeMap<PathKey, SharedSource>,
        complete: bool,
        registry: &mut crate::output_registry::OutputRegistry,
    ) {
        // A module can disappear or stop emitting between two prepares.
        let detached = registry.take_detached();
        if complete {
            self.built = Some(updates);
        } else if let Some(files) = &mut self.built {
            for (path, bytes) in updates {
                if registry.has_live_logical_output(&path) {
                    files.insert(path, bytes);
                } else {
                    files.remove(&path);
                }
            }
        }
        let Some(files) = &mut self.built else { return };
        if let Some(paths) = detached.filter(|_| !complete) {
            for path in paths {
                if !registry.has_live_logical_output(&path) {
                    files.remove(&path);
                }
            }
        } else {
            files.retain(|path, _| registry.has_live_logical_output(path));
        }
    }

    pub(crate) fn inputs(&self) -> &SourceCapture {
        &self.inputs
    }

    pub(crate) fn change_inputs(&mut self) -> &mut SourceCapture {
        self.inherit_disk(self.disk_revision());
        self.revoke_permit();
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.inputs.read_started_ns = None;
        }
        &mut self.inputs
    }

    /// Issue a permit for the current inputs. Its session id is different for
    /// every build, so a permit of an earlier build isn't accepted even if the
    /// source revision is the same.
    pub(crate) fn prepare(&mut self, owner: &str, mut pending: PendingOutputCommit) {
        use std::fmt::Write;
        use std::sync::atomic::{AtomicU64, Ordering};

        static NEXT: AtomicU64 = AtomicU64::new(1);
        let mut session = String::with_capacity(owner.len() + 17);
        let _ = write!(
            session,
            "{owner}:{:x}",
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        pending.permit = Some(CommitPermit {
            session,
            revision: self.inputs.revision(),
        });
        self.inherit_disk(self.disk_revision());
        self.pending = Some(pending);
    }

    pub(crate) fn permit(&self) -> Option<&salp_protocol::CommitPermit> {
        self.pending()?.permit.as_ref()
    }
}

//! The `server` build target: this project's server instance, whose packs carry
//! the `bds` channel identity.

use std::path::Path;
use std::sync::Arc;

use camino::Utf8PathBuf;
use salp_project_config::target::{ChannelIdentity, TargetName, TargetResolver};

use crate::instance::Instance;
use crate::paths;

pub(crate) const AUTHORITY: &str = "export_authority_v1.json";
pub(crate) const RECEIPT: &str = "bds_identity.json";

struct ServerTargets {
    inner: Arc<dyn TargetResolver>,
    instance: Option<(Utf8PathBuf, Utf8PathBuf)>,
}

impl ServerTargets {
    fn owned_elsewhere(&self) -> bool {
        self.instance.as_ref().is_some_and(|(root, _)| {
            crate::manager::external_owner(&Instance::new(root.clone().into_std_path_buf()))
                .is_some()
        })
    }
}

impl TargetResolver for ServerTargets {
    fn resolve(&self, name: TargetName) -> Option<Utf8PathBuf> {
        match name {
            // Never write into a server another Salp process is running.
            TargetName::Server if self.owned_elsewhere() => None,
            TargetName::Server => self.instance.as_ref().map(|(root, _)| root.clone()),
            _ => self.inner.resolve(name),
        }
    }

    fn identity(&self, name: TargetName) -> Option<ChannelIdentity> {
        match name {
            TargetName::Server => self.instance.as_ref().map(|(_, state)| ChannelIdentity {
                label: "bds".into(),
                ledger: state.join(AUTHORITY),
                receipt: state.join(RECEIPT),
            }),
            _ => self.inner.identity(name),
        }
    }
}

/// `inner`, with `bds` resolved to the server instance of the project at
/// `project` under the shared Salp data root. The instance is the stock server
/// layout, so packs land in its `development_*_packs` before the server is
/// installed and survive version switches.
pub fn server_targets(project: &Path, inner: Arc<dyn TargetResolver>) -> Arc<dyn TargetResolver> {
    server_targets_in(&paths::data_root(), project, inner)
}

pub(crate) fn server_targets_in(
    data_root: &Path,
    project: &Path,
    inner: Arc<dyn TargetResolver>,
) -> Arc<dyn TargetResolver> {
    let instance = Instance::new(paths::instance_root_for_project(data_root, project));
    let instance = Utf8PathBuf::from_path_buf(instance.root.clone())
        .ok()
        .zip(Utf8PathBuf::from_path_buf(instance.state_dir()).ok());
    Arc::new(ServerTargets { inner, instance })
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_project_config::target::NoTargetResolver;

    #[test]
    fn bds_resolves_to_the_project_instance_with_the_bds_channel() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("demo");
        std::fs::create_dir_all(&project).unwrap();
        let targets = server_targets_in(dir.path(), &project, Arc::new(NoTargetResolver));
        let root = targets.resolve(TargetName::Server).unwrap();
        assert_eq!(
            root.as_std_path(),
            paths::instance_root_for_project(dir.path(), &project)
        );
        let identity = targets.identity(TargetName::Server).unwrap();
        assert_eq!(identity.label, "bds");
        assert!(identity.ledger.starts_with(&root));
        assert_eq!(targets.resolve(TargetName::Minecraft), None);
        assert_eq!(targets.identity(TargetName::Minecraft), None);
    }
}

//! BDS downloads and persistent runtime state below the shared Salp data root.

use std::path::{Path, PathBuf};

pub use salp_host::data_root;

/// Server instances and their runtime state: the device `servers` area.
pub(crate) fn bds_root(root: &Path) -> PathBuf {
    root.join(salp_protocol::StorageArea::Servers.path())
}

/// One directory per downloaded server, named by its download id: the `bds`
/// area of the shared device cache.
pub(crate) fn versions_root(root: &Path) -> PathBuf {
    root.join(salp_protocol::StorageArea::Bds.path())
}

pub(crate) fn instances_root(root: &Path) -> PathBuf {
    bds_root(root).join("instances")
}

#[cfg_attr(not(target_os = "macos"), allow(unused))]
pub(crate) fn guest_root(root: &Path) -> PathBuf {
    bds_root(root).join("guest")
}

/// The server instance of `project`, so two checkouts never share one.
pub(crate) fn instance_root_for_project(root: &Path, project: &Path) -> PathBuf {
    instances_root(root).join(salp_host::project_key(project))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instance_names_are_readable_and_distinct() {
        let root = Path::new("/data");
        let a = instance_root_for_project(root, Path::new("/work/My Add-On"));
        let b = instance_root_for_project(root, Path::new("/other/My Add-On"));
        assert_ne!(a, b);
        let name = a.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("my_add_on_"), "{name}");
        assert_eq!(a.parent().unwrap(), Path::new("/data/servers/instances"));
    }

    #[test]
    fn downloads_are_separate_from_persistent_runtime_state() {
        let root = Path::new("/data");
        assert_eq!(versions_root(root), root.join("cache/bds"));
        assert_eq!(guest_root(root), root.join("servers/guest"));
        assert_eq!(instances_root(root), root.join("servers/instances"));
        assert!(!guest_root(root).starts_with(root.join("cache")));
        assert!(!instances_root(root).starts_with(root.join("cache")));
    }
}

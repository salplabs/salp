//! Project membership without modifying a Minecraft world.
use crate::{SyncDirection, SyncPlan, WorldEntry};
use base64::Engine;
use rayon::prelude::*;
use salp_syntax::Order as _;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

/// Read only actual top-level pack references. A malformed list must neither
/// hide the world nor prevent a match in its other list.
pub(crate) fn uses_pack(world: &Path, packs: &HashSet<&str>) -> bool {
    if packs.is_empty() || world.is_symlink() {
        return false;
    }
    ["world_behavior_packs.json", "world_resource_packs.json"]
        .iter()
        .any(|name| {
            let path = world.join(name);
            if !path
                .symlink_metadata()
                .is_ok_and(|meta| meta.is_file() && meta.len() <= 1024 * 1024)
            {
                return false;
            }
            let Ok(bytes) = fs::read(path) else {
                return false;
            };
            let Ok(entries) = serde_json::from_slice::<Vec<serde_json::Value>>(
                bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes),
            ) else {
                return false;
            };
            entries
                .iter()
                .filter_map(|entry| entry.get("pack_id")?.as_str())
                .any(|id| packs.contains(id.to_ascii_lowercase().as_str()))
        })
}

fn records(project: &Path) -> PathBuf {
    salp_host::device_dir(salp_protocol::StorageArea::State.path())
        .join("world-copies")
        .join(salp_host::project_key(project))
}

// An in-game rename changes levelname.txt, never the directory identity.
// Include the installation and directory birth time so a replacement at
// the same path does not inherit the previous project's association.
fn copy_key(world: &Path) -> Option<String> {
    let metadata = world.symlink_metadata().ok()?;
    if !metadata.is_dir() {
        return None;
    }
    let mut hash = Sha256::new();
    hash.update(
        world
            .parent()?
            .canonicalize()
            .ok()?
            .as_os_str()
            .as_encoded_bytes(),
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        hash.update(metadata.dev().to_le_bytes());
        hash.update(metadata.ino().to_le_bytes());
    }
    #[cfg(not(unix))]
    hash.update(world.file_name()?.as_encoded_bytes());
    if let Ok(created) = metadata.created() {
        hash.update(
            created
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?
                .as_nanos()
                .to_le_bytes(),
        );
    }
    Some(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hash.finalize()))
}

pub(crate) fn remember(project: &Path, plan: &SyncPlan) {
    let installed = match plan.direction {
        SyncDirection::Push => &plan.destination,
        SyncDirection::Pull => &plan.source,
    };
    let Some(key) = copy_key(installed) else {
        return;
    };
    let dir = records(project);
    // A copy has already succeeded. Unavailable device storage must not
    // prompt a retry that would overwrite it. Independent markers avoid
    // read-modify-write races between the CLI and the app.
    if fs::create_dir_all(&dir).is_ok() {
        let _ = fs::File::create_new(dir.join(key));
    }
}

/// Keep every installed world, with this project's worlds first. Read the
/// marker directory once and scan small pack lists on the shared worker pool.
pub fn mark_project_worlds(project: &Path, worlds: &mut [WorldEntry], packs: &[String]) {
    let copies: HashSet<_> = fs::read_dir(records(project))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    let packs = packs.iter().map(String::as_str).collect();
    worlds.par_iter_mut().for_each(|world| {
        let copied =
            !copies.is_empty() && copy_key(&world.path).is_some_and(|key| copies.contains(&key));
        world.belongs_to_project = Some(copied || uses_pack(&world.path, &packs));
    });
    worlds.order_by_key(|world| world.belongs_to_project != Some(true));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_direct_pack_ids_count_and_damaged_lists_do_not_hide_worlds() {
        let dir = tempfile::tempdir().unwrap();
        let packs = ["aaaa".into(), "bbbb".into()];
        for (name, behavior, resource) in [
            (
                "a",
                r#"[{"description":"aaaa","pack_id":"library"}]"#,
                "broken",
            ),
            ("b", r#"[{"pack_id":"AAAA"}]"#, ""),
            ("c", "{", r#"[{"pack_id":"bbbb"}]"#),
            ("d", "[", r#"[{"pack_id":"prefix-bbbb"}]"#),
        ] {
            let path = dir.path().join(name);
            fs::create_dir(&path).unwrap();
            fs::write(path.join("world_behavior_packs.json"), behavior).unwrap();
            fs::write(path.join("world_resource_packs.json"), resource).unwrap();
        }
        let mut worlds = crate::list::list_world_dirs(dir.path());
        mark_project_worlds(dir.path(), &mut worlds, &packs);
        assert_eq!(
            worlds
                .iter()
                .map(|world| (world.name.as_str(), world.belongs_to_project))
                .collect::<Vec<_>>(),
            [
                ("b", Some(true)),
                ("c", Some(true)),
                ("a", Some(false)),
                ("d", Some(false))
            ]
        );
    }
}

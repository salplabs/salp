//! The worlds Minecraft has open, and its link that leaves and opens them.

use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::discover::{detect_com_mojang_paths, detect_world_roots, WorldRoot};

/// How many of the installed worlds that are open now have one of `packs`
/// turned on, by header UUID in lower case. Call it while Minecraft has a world
/// open: where Windows doesn't show which, it is the one opened last.
pub fn open_worlds_with_packs(packs: &[String]) -> usize {
    open_worlds_in(&detect_com_mojang_paths(), packs, cfg!(windows))
}

fn open_worlds_in(roots: &[PathBuf], packs: &[String], guess: bool) -> usize {
    // Worlds list development packs like all others.
    let has_pack = |world: &Path| {
        ["world_behavior_packs.json", "world_resource_packs.json"]
            .iter()
            .filter_map(|name| std::fs::read_to_string(world.join(name)).ok())
            .any(|list| {
                let list = list.to_ascii_lowercase();
                packs.iter().any(|pack| list.contains(pack))
            })
    };
    let open = open_in(roots, guess);
    open.iter().filter(|world| has_pack(world)).count()
}

fn open_in(roots: &[PathBuf], guess: bool) -> Vec<PathBuf> {
    let worlds: Vec<_> = roots
        .iter()
        .filter_map(|root| std::fs::read_dir(root).ok())
        .flat_map(|worlds| worlds.flatten().map(|world| world.path()))
        .collect();
    let open: Vec<_> = worlds
        .iter()
        .filter(|world| is_open(world))
        .cloned()
        .collect();
    if !open.is_empty() || !guess {
        return open;
    }
    let last = worlds
        .into_iter()
        .filter_map(|world| Some((last_opened(&world)?, world)))
        .max();
    last.into_iter().map(|(_, world)| world).collect()
}

fn is_open(world: &Path) -> bool {
    crate::world_db::is_open(&world.join("db"))
}

/// LevelDB writes this file each time it opens a world.
fn last_opened(world: &Path) -> Option<SystemTime> {
    world.join("db/CURRENT").metadata().ok()?.modified().ok()
}

/// The world Minecraft has open.
#[derive(Debug)]
pub struct OpenWorld {
    path: PathBuf,
    preview: bool,
}

/// The one world that is open, as in [`open_worlds_with_packs`]. `None` when
/// several are.
pub fn open_world() -> Option<OpenWorld> {
    only_open(&detect_world_roots(), cfg!(windows))
}

fn only_open(roots: &[WorldRoot], guess: bool) -> Option<OpenWorld> {
    let paths: Vec<_> = roots.iter().map(|root| root.path.clone()).collect();
    let mut open = open_in(&paths, guess);
    let path = open.pop().filter(|_| open.is_empty())?;
    let preview = roots
        .iter()
        .any(|root| root.preview && path.parent() == Some(&root.path));
    Some(OpenWorld { path, preview })
}

impl OpenWorld {
    /// A number that differs once a file of the world was added, removed or
    /// changed. LevelDB starts new files each time it opens a world. Reads only
    /// the folders: a file open here could keep Minecraft from loading it.
    pub fn trace(&self) -> u64 {
        let mut files: Vec<_> = [self.path.clone(), self.path.join("db")]
            .iter()
            .filter_map(|folder| std::fs::read_dir(folder).ok())
            .flatten()
            .flatten()
            .map(|entry| {
                let data = entry.metadata().ok();
                let changed = data.as_ref().and_then(|data| data.modified().ok());
                (entry.path(), data.map(|data| data.len()), changed)
            })
            .collect();
        files.sort();
        let mut hasher = std::hash::DefaultHasher::new();
        files.hash(&mut hasher);
        hasher.finish()
    }

    fn link(&self) -> Option<String> {
        let app = if self.preview {
            "minecraft-preview"
        } else {
            "minecraft"
        };
        let id = salp_host::percent_encode(self.path.file_name()?.to_str()?);
        Some(format!("{app}://?load={id}"))
    }

    /// Follow the link that loads the world. While Minecraft has a world open,
    /// it only leaves that; from its menu it opens this one. Only on Windows do
    /// links reach Minecraft, which stays behind the window the user works in.
    pub fn load(&self) -> std::io::Result<()> {
        let link = self.link().ok_or(std::io::ErrorKind::InvalidFilename)?;
        follow(&link)
    }
}

#[cfg(windows)]
fn follow(link: &str) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let status = crate::front::keep(|| {
        std::process::Command::new("cmd")
            // Percent-encoded, so nothing in it ends the quotes.
            .raw_arg(format!("/d /c start \"\" \"{link}\""))
            .creation_flags(CREATE_NO_WINDOW)
            .status()
    })?;
    match status.success() {
        true => Ok(()),
        false => Err(std::io::Error::other("Windows can't open Minecraft's link")),
    }
}
#[cfg(not(windows))]
fn follow(_: &str) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_only_open_worlds_with_a_pack() {
        let root = tempfile::tempdir().unwrap();
        let roots = [root.path().to_path_buf()];
        let ours = ["aaaaaaaa-0000-0000-0000-000000000001".to_owned()];
        let world = |name: &str, pack: &str| {
            let world = root.path().join(name);
            std::fs::create_dir_all(world.join("db")).unwrap();
            std::fs::write(
                world.join("world_behavior_packs.json"),
                format!(r#"[{{"pack_id":"{pack}","version":[1,0,0]}}]"#),
            )
            .unwrap();
            world.join("db")
        };
        let test = world("test", "AAAAAAAA-0000-0000-0000-000000000001");
        let other = world("other", "bbbbbbbb-0000-0000-0000-000000000001");
        assert_eq!(open_worlds_in(&roots, &ours, false), 0);
        assert!(!test.join("LOCK").exists());

        let lock = |db: &Path| crate::world_db::WorldLock::acquire(db).unwrap();
        let _other = lock(&other);
        assert_eq!(open_worlds_in(&roots, &ours, false), 0);
        let open = lock(&test);
        assert_eq!(open_worlds_in(&roots, &ours, false), 1);
        assert_eq!(open_worlds_in(&roots, &[], false), 0);
        drop(open);
        assert_eq!(open_worlds_in(&roots, &ours, false), 0);
    }

    #[test]
    fn the_world_opened_last_counts_where_none_looks_open() {
        let root = tempfile::tempdir().unwrap();
        let roots = [root.path().to_path_buf()];
        let ours = ["aaaaaaaa-0000-0000-0000-000000000001".to_owned()];
        let opened = |name: &str, seconds: u64| {
            let file = std::fs::File::create(root.path().join(name).join("db/CURRENT")).unwrap();
            let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(seconds);
            file.set_modified(time).unwrap();
        };
        for (name, pack) in [("test", ours[0].as_str()), ("other", "bbbbbbbb")] {
            std::fs::create_dir_all(root.path().join(name).join("db")).unwrap();
            let list = format!(r#"[{{"pack_id":"{pack}","version":[1,0,0]}}]"#);
            std::fs::write(
                root.path().join(name).join("world_resource_packs.json"),
                list,
            )
            .unwrap();
        }
        assert_eq!(open_worlds_in(&roots, &ours, true), 0);
        opened("other", 1);
        opened("test", 2);
        assert_eq!(open_worlds_in(&roots, &ours, true), 1);
        assert_eq!(open_worlds_in(&roots, &ours, false), 0);
        opened("other", 3);
        assert_eq!(open_worlds_in(&roots, &ours, true), 0);
        // What is seen to be open counts, however old.
        let _open = crate::world_db::WorldLock::acquire(&root.path().join("test/db")).unwrap();
        assert_eq!(open_worlds_in(&roots, &ours, true), 1);
    }

    #[test]
    fn the_open_world_is_loaded_by_its_link() {
        let root = tempfile::tempdir().unwrap();
        let roots = [false, true].map(|preview| WorldRoot {
            path: root.path().join(preview.to_string()),
            chosen: false,
            preview,
        });
        let world = |root: &WorldRoot, name: &str, seconds: u64| {
            let db = root.path.join(name).join("db");
            std::fs::create_dir_all(&db).unwrap();
            let current = std::fs::File::create(db.join("CURRENT")).unwrap();
            let time = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(seconds);
            current.set_modified(time).unwrap();
            db
        };
        assert!(only_open(&roots, true).is_none());
        world(&roots[0], "Ab_c=", 1);
        let first = only_open(&roots, true).unwrap();
        assert_eq!(first.link().unwrap(), "minecraft://?load=Ab_c%3D");
        let trace = first.trace();
        assert_eq!(first.trace(), trace);
        world(&roots[0], "Ab_c=", 2);
        assert_ne!(first.trace(), trace);

        let preview = world(&roots[1], "two", 3);
        let link = |guess| only_open(&roots, guess)?.link();
        assert_eq!(link(true).unwrap(), "minecraft-preview://?load=two");
        assert_eq!(link(false), None);
        // Two games play: Salp can't tell which one is meant.
        let lock = |db: &Path| crate::world_db::WorldLock::acquire(db).unwrap();
        let _open = lock(&preview);
        assert_eq!(link(false).unwrap(), "minecraft-preview://?load=two");
        let _other = lock(&roots[0].path.join("Ab_c=/db"));
        assert_eq!(link(true), None);
    }
}

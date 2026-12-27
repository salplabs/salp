//! Fallible acquisition of snapshot files before source-world publication.

use camino::Utf8Path;
use salp_fs::{normalize_slashes, ProjectFs};

use crate::{
    hash_file,
    world_file_commit::{internal_world_file, MAX_DB_FILE_BYTES},
    Result, WorldError, WorldFileHashes,
};
use rusty_leveldb::env::Env;
use std::{
    collections::BTreeMap,
    io::Read,
    path::{Path, PathBuf},
};

pub(crate) async fn read_source_file(fs: &dyn ProjectFs, path: &Utf8Path) -> Result<Vec<u8>> {
    if fs.metadata(path).await?.len > MAX_DB_FILE_BYTES {
        return Err(WorldError::Io {
            path: PathBuf::from(path.as_str()),
            message: format!("world db file exceeds the {MAX_DB_FILE_BYTES} byte snapshot limit"),
        });
    }
    Ok(fs.read(path).await?)
}

pub(crate) fn changed_snapshot_files(
    env: &dyn Env,
    db_dir: &Path,
    originals: &WorldFileHashes,
) -> Result<BTreeMap<String, Vec<u8>>> {
    let paths = env.children(db_dir).map_err(|error| WorldError::Io {
        path: db_dir.to_owned(),
        message: error.to_string(),
    })?;
    let mut changed = BTreeMap::new();
    for path in paths {
        // MemEnv children are paths relative to the requested directory.
        let name = normalize_slashes(&path.to_string_lossy());
        if internal_world_file(&name) {
            continue;
        }
        if name.is_empty() || name.contains('/') || matches!(name.as_str(), "." | "..") {
            return Err(WorldError::from_io(
                db_dir.join(&path),
                std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "world database files must have flat names",
                ),
            ));
        }
        let current = read_snapshot_file(env, &db_dir.join(path))?;
        if originals.get(&name) != Some(&hash_file(&current)) {
            changed.insert(name, current);
        }
    }
    Ok(changed)
}

fn read_snapshot_file(env: &dyn Env, path: &Path) -> Result<Vec<u8>> {
    let mut reader = env
        .open_sequential_file(path)
        .map_err(|error| WorldError::Io {
            path: path.to_owned(),
            message: error.to_string(),
        })?;
    let mut bytes = Vec::new();
    reader
        .read_to_end(&mut bytes)
        .map_err(|error| WorldError::from_io(path, error))?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::world_file_commit::tests::block_on;
    use rusty_leveldb::MemEnv;
    use std::io::Write;

    fn seed(env: &MemEnv, path: &str, bytes: &[u8]) {
        env.open_writable_file(&path.split('/').collect::<std::path::PathBuf>())
            .unwrap()
            .write_all(bytes)
            .unwrap();
    }

    #[test]
    fn a_file_over_the_limit_is_refused_before_it_is_read() {
        use salp_fs::{FsFuture, FsMetadata, MemFs};
        struct HugeFile(MemFs);
        impl ProjectFs for HugeFile {
            salp_fs::delegate_project_fs!(0; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);
            fn metadata<'a>(&'a self, _: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
                Box::pin(async {
                    Ok(FsMetadata {
                        len: MAX_DB_FILE_BYTES + 1,
                        ..Default::default()
                    })
                })
            }
            fn read<'a>(&'a self, _: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
                panic!("the whole file was read")
            }
        }
        let path = Utf8Path::new("db/000001.ldb");
        let error = block_on(read_source_file(&HugeFile(MemFs::default()), path)).unwrap_err();
        assert!(error.to_string().contains("snapshot limit"), "{error}");
        let small = MemFs::default();
        block_on(small.write(path, b"small")).unwrap();
        assert_eq!(block_on(read_source_file(&small, path)).unwrap(), b"small");
    }

    #[test]
    fn snapshot_delta_retains_changes_and_excludes_private_paths() {
        let env = MemEnv::new();
        seed(&env, "db/CURRENT", b"changed");
        seed(&env, "db/000001.log", b"same");
        seed(&env, "db/000002.log", b"new");
        seed(&env, "db/LOCK", b"private lock");
        let originals = WorldFileHashes::from([
            ("CURRENT".into(), hash_file(b"old")),
            ("000001.log".into(), hash_file(b"same")),
        ]);
        let changed = changed_snapshot_files(&env, Path::new("db"), &originals).unwrap();
        assert_eq!(
            changed,
            BTreeMap::from([
                ("CURRENT".into(), b"changed".to_vec()),
                ("000002.log".into(), b"new".to_vec()),
            ])
        );
    }

    #[test]
    fn nested_public_files_fail_instead_of_being_flattened_and_skipped() {
        let env = MemEnv::new();
        seed(&env, "db/nested/CURRENT", b"retained");
        let error =
            changed_snapshot_files(&env, Path::new("db"), &WorldFileHashes::new()).unwrap_err();
        let error: salp_protocol::HostError = error.into();
        assert_eq!(error.code, salp_protocol::ErrorCode::InvalidInput);
        assert_eq!(
            error.paths,
            [Path::new("db")
                .join("nested")
                .join("CURRENT")
                .display()
                .to_string()]
        );
        assert_eq!(
            read_snapshot_file(&env, &Path::new("db").join("nested").join("CURRENT")).unwrap(),
            b"retained"
        );
    }

    #[test]
    fn snapshot_read_failure_is_an_error_instead_of_an_omitted_file() {
        let env = MemEnv::new();
        let error = read_snapshot_file(&env, Path::new("db/missing.log")).unwrap_err();
        let error: salp_protocol::HostError = error.into();
        assert_eq!(error.paths, ["db/missing.log"]);
        assert!(!error.causes.is_empty());
    }
}

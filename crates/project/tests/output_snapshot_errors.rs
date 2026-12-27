#![cfg(feature = "build")]

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{FsError, FsFuture, MemFs, ProjectFs};
use salp_project::output::{commit, commit_pending, CommitError, EncodedOutput, EncodedOutputSet};
use std::{collections::BTreeSet, sync::Arc};

struct ReadDenied(MemFs);
impl ProjectFs for ReadDenied {
    salp_fs::delegate_project_fs!(0; remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        if path == "a.json" {
            Box::pin(async move {
                Err(FsError::PermissionDenied {
                    path: path.to_owned(),
                    message: "localized detail".into(),
                })
            })
        } else {
            self.0.read(path)
        }
    }
    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        if bytes == b"disappear" {
            self.0.remove_file(path)
        } else {
            self.0.write(path, bytes)
        }
    }
}

#[tokio::test]
async fn unreadable_snapshot_aborts_before_writes_or_removals() {
    let fs = ReadDenied(MemFs::with_files([
        ("a.json", b"old".as_slice()),
        ("obsolete.json", b"keep".as_slice()),
    ]));
    let writes = vec![(
        Utf8PathBuf::from("a.json"),
        Arc::<[u8]>::from(b"new".as_slice()),
    )];
    let removals = BTreeSet::from([salp_fs::PathKey::from("obsolete.json")]);
    assert!(matches!(
        commit_pending(&fs, writes, &removals).await,
        Err(CommitError::Fs(FsError::PermissionDenied { .. }))
    ));
    assert_eq!(fs.0.read(Utf8Path::new("a.json")).await.unwrap(), b"old");
    assert_eq!(
        fs.0.read(Utf8Path::new("obsolete.json")).await.unwrap(),
        b"keep"
    );
}

#[tokio::test]
async fn direct_commit_also_requires_a_readable_rollback_snapshot() {
    let fs = ReadDenied(MemFs::with_files([("a.json", b"old".as_slice())]));
    let mut previous = EncodedOutputSet::default();
    previous.insert(EncodedOutput::new(
        "a.json",
        Arc::<[u8]>::from(b"old".as_slice()),
    ));
    let mut next = EncodedOutputSet::default();
    next.insert(EncodedOutput::new(
        "a.json",
        Arc::<[u8]>::from(b"new".as_slice()),
    ));
    assert!(matches!(
        commit(&fs, &previous, next).await,
        Err(CommitError::Fs(FsError::PermissionDenied { .. }))
    ));
    assert_eq!(fs.0.read(Utf8Path::new("a.json")).await.unwrap(), b"old");
}

#[tokio::test]
async fn successful_write_with_missing_output_is_a_write_failure_and_rolls_back() {
    let fs = ReadDenied(MemFs::with_files([
        ("visible.json", b"old".as_slice()),
        ("obsolete.json", b"keep".as_slice()),
    ]));
    let result = commit_pending(
        &fs,
        vec![(
            "visible.json".into(),
            Arc::<[u8]>::from(b"disappear".as_slice()),
        )],
        &BTreeSet::from(["obsolete.json".into()]),
    )
    .await;
    let Err(CommitError::Write {
        path,
        source: FsError::Write {
            path: source_path,
            message,
        },
    }) = result
    else {
        panic!("expected a post-write verification failure: {result:?}");
    };
    assert_eq!(path, Utf8Path::new("visible.json"));
    assert_eq!(source_path, path);
    assert_eq!(message, "written output missing after commit");
    assert_eq!(
        fs.0.read(Utf8Path::new("visible.json")).await.unwrap(),
        b"old"
    );
    assert_eq!(
        fs.0.read(Utf8Path::new("obsolete.json")).await.unwrap(),
        b"keep"
    );
}

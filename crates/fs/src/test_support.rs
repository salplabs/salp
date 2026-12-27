use camino::{Utf8Path, Utf8PathBuf};

use crate::{DirEntry, FsFuture, MemFs, ProjectFs};

/// A [`MemFs`] that takes names differing only in case for one file, as the
/// usual disks of macOS and Windows do. Its listings are in lower case.
#[derive(Default)]
pub struct CaselessFs(MemFs);

fn lower(path: &Utf8Path) -> Utf8PathBuf {
    path.as_str().to_lowercase().into()
}

impl ProjectFs for CaselessFs {
    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        Box::pin(async move { self.0.read(&lower(path)).await })
    }
    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move { self.0.write(&lower(path), bytes).await })
    }
    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move { self.0.remove_file(&lower(path)).await })
    }
    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move { self.0.create_dir_all(&lower(path)).await })
    }
    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move { self.0.remove_dir_all(&lower(path)).await })
    }
    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move { self.0.exists(&lower(path)).await })
    }
    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move { self.0.is_dir(&lower(path)).await })
    }
    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        Box::pin(async move { self.0.read_dir(&lower(path)).await })
    }
}

/// Delegate selected filesystem methods in test wrappers, leaving fault injection
/// and the remaining ProjectFs defaults local to each fixture.
#[macro_export]
macro_rules! delegate_project_fs {
    ($field:tt; $($method:ident),+ $(,)?) => {
        $($crate::delegate_project_fs!(@method $field, $method);)+
    };
    (@method $field:tt, write) => {
        fn write<'a>(
            &'a self,
            path: &'a ::camino::Utf8Path,
            bytes: &'a [u8],
        ) -> $crate::FsFuture<'a, ()> {
            self.$field.write(path, bytes)
        }
    };
    (@method $field:tt, $method:ident) => {
        fn $method<'a>(
            &'a self,
            path: &'a ::camino::Utf8Path,
        ) -> $crate::FsFuture<'a, $crate::delegate_project_fs!(@result $method)> {
            self.$field.$method(path)
        }
    };
    (@result read) => { Vec<u8> };
    (@result metadata) => { $crate::FsMetadata };
    (@result read_dir) => { Vec<$crate::DirEntry> };
    (@result exists) => { bool };
    (@result is_dir) => { bool };
    (@result remove_file) => { () };
    (@result create_dir_all) => { () };
    (@result remove_dir_all) => { () };
}

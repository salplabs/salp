//! TypeScript's standard library at `bundled:///libs`, assembled from text that
//! `build.rs` stores once.
//!
//! Projects parse inside a tsrs region, which holds its own copy of every file's
//! text, embedded or not, and frees it with the project. The assembled `String`
//! only lives for one parse, so this retains nothing.
use tsrs_vfs::{Entries, FileInfo, FileMode};

const SCHEME: &str = "bundled:///";
const DIRECTORY: &str = "libs";
/// Where the compiler looks for the default libraries.
pub(crate) const PATH: &str = "bundled:///libs";

struct File {
    name: &'static str,
    len: u32,
    /// Range in `SEGMENTS`.
    segments: (u16, u16),
}

/// The text of all files without its repeats. `SEGMENTS` has starts and lengths in it.
static TEXT: &str = include_str!(concat!(env!("OUT_DIR"), "/library.txt"));
include!(concat!(env!("OUT_DIR"), "/library.rs"));

/// A path inside the virtual library, whether or not it exists.
#[derive(Clone, Copy)]
pub(crate) struct Entry<'a>(&'a str);

pub(crate) fn entry(path: &str) -> Option<Entry<'_>> {
    path.strip_prefix(SCHEME).map(Entry)
}

impl Entry<'_> {
    fn file(self) -> Option<&'static File> {
        let name = self.0.strip_prefix(DIRECTORY)?.strip_prefix('/')?;
        let index = FILES.binary_search_by(|file| file.name.cmp(name)).ok()?;
        Some(&FILES[index])
    }

    pub(crate) fn is_file(self) -> bool {
        self.file().is_some()
    }

    pub(crate) fn is_directory(self) -> bool {
        self.0 == DIRECTORY
    }

    pub(crate) fn read(self) -> Option<String> {
        let file = self.file()?;
        let mut text = String::with_capacity(file.len as usize);
        let (first, end) = file.segments;
        for &(start, len) in &SEGMENTS[first as usize..end as usize] {
            text.push_str(&TEXT[start as usize..(start + len) as usize]);
        }
        Some(text)
    }

    pub(crate) fn children(self) -> Entries {
        let mut entries = Entries::default();
        if self.0.is_empty() {
            entries.directories.push(DIRECTORY.to_owned());
        } else if self.is_directory() {
            entries.files = FILES.iter().map(|file| file.name.to_owned()).collect();
        }
        entries
    }

    pub(crate) fn stat(self) -> Option<FileInfo> {
        let (name, size, mode) = if self.0.is_empty() || self.is_directory() {
            (self.0, 0, FileMode::Dir)
        } else {
            let file = self.file()?;
            (file.name, i64::from(file.len), FileMode::None)
        };
        Some(FileInfo {
            name: name.to_owned(),
            size,
            mode,
            mod_time: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tsrs_vfs::bundled::{embed, LIB_NAMES};
    use tsrs_vfs::FS;

    #[test]
    fn every_file_reads_back_exactly_and_repeated_text_is_stored_once() {
        assert!(FILES
            .iter()
            .map(|file| file.name)
            .eq(LIB_NAMES.iter().copied()));
        let mut total = 0;
        for name in LIB_NAMES {
            let path = format!("{PATH}/{name}");
            let expected = embed::embedded_file(&path).unwrap();
            let file = entry(&path).unwrap();
            assert!(file.read().as_deref() == Some(expected), "{name}");
            assert_eq!(file.stat().unwrap().size, expected.len() as i64, "{name}");
            total += expected.len();
        }
        let stored = TEXT.len() + size_of_val(SEGMENTS) + size_of_val(FILES);
        assert!(stored * 5 < total * 4, "{stored} of {total} bytes");
    }

    /// The compiler reads libraries through `FS`, and must not keep more than for embedded text.
    #[test]
    fn a_project_region_retains_the_same_bytes_as_for_embedded_text() {
        use tsrs_ast::SourceFileParseOptions;
        use tsrs_core::{arena::Region, ScriptKind};
        for name in ["lib.es5.d.ts", "lib.dom.d.ts", "lib.webworker.d.ts"] {
            let path = format!("{PATH}/{name}");
            let retained = |assembled: bool| {
                let region = Region::new(1 << 20);
                let _scope = region.enter();
                let options = SourceFileParseOptions {
                    path: path.as_str().into(),
                    file_name: path.clone(),
                    ..Default::default()
                };
                if assembled {
                    let text = entry(&path).unwrap().read().unwrap();
                    tsrs_parser::parse_source_file_owned(options, text, ScriptKind::TS);
                } else {
                    let text = embed::embedded_file(&path).unwrap();
                    tsrs_parser::parse_source_file_embedded(options, text, ScriptKind::TS);
                }
                region.used_bytes()
            };
            assert_eq!(retained(true), retained(false), "{name}");
        }
    }

    #[test]
    fn paths_behave_like_the_upstream_library_filesystem() {
        let files = || crate::vfs::SnapshotFs::new(Default::default());
        let upstream = embed::wrap_fs(files());
        let ours = files();
        for path in [
            "bundled:///",
            "bundled:///libs",
            "bundled:///libs/",
            "bundled:///lib.d.ts",
            "bundled:///libs/lib.d.ts",
            "bundled:///libs/lib.webworker.d.ts",
            "bundled:///libs/lib.missing.d.ts",
            "bundled:///libs/lib.es5.d.ts/x",
            "/",
            "/libs/lib.d.ts",
        ] {
            assert_eq!(ours.file_exists(path), upstream.file_exists(path), "{path}");
            assert_eq!(
                ours.directory_exists(path),
                upstream.directory_exists(path),
                "{path}"
            );
            assert_eq!(ours.realpath(path), upstream.realpath(path), "{path}");
            assert!(ours.read_file(path) == upstream.read_file(path), "{path}");
            let (a, b) = (
                ours.get_accessible_entries(path),
                upstream.get_accessible_entries(path),
            );
            assert_eq!((a.files, a.directories), (b.files, b.directories), "{path}");
            assert_eq!(ours.stat(path), upstream.stat(path), "{path}");
        }
    }
}

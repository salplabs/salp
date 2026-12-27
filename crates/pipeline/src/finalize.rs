//! Finalizers: pack-level hooks that run once per pack after every file is
//! transformed, read the pack's output files and write files of their own.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::content::ModuleContent;
use crate::error::PipelineError;

/// The pack a finalizer runs in.
#[derive(Debug, Clone, Copy)]
pub struct FinalizePack<'a> {
    /// The pack's id in `packs`, such as `behaviorPack`.
    pub id: &'a str,
    /// The pack's project folder, such as `BP`.
    pub root: &'a str,
    /// The output files the finalizer sees, relative to `root`, sorted.
    pub files: &'a [String],
}

/// Reads the transformed content of a pack file by its pack-relative path.
pub type PackReader<'a> = dyn Fn(&str) -> Option<ModuleContent> + 'a;

/// What a finalizer gets: its pack, its options and read access to the
/// pack's files. Reads are recorded, so the finalizer runs again when a file
/// it read changes.
pub struct FinalizeCx<'a> {
    pub pack: FinalizePack<'a>,
    pub options: &'a BTreeMap<String, Value>,
    reader: &'a PackReader<'a>,
    reads: BTreeSet<String>,
}

impl<'a> FinalizeCx<'a> {
    pub fn new(
        pack: FinalizePack<'a>,
        options: &'a BTreeMap<String, Value>,
        reader: &'a PackReader<'a>,
    ) -> Self {
        Self {
            pack,
            options,
            reader,
            reads: BTreeSet::new(),
        }
    }

    /// The transformed content of `path`, one of `pack.files`, recorded as
    /// read.
    pub fn read(&mut self, path: &str) -> Option<ModuleContent> {
        let content = self.content(path)?;
        self.reads.insert(path.to_owned());
        Some(content)
    }

    /// [`Self::read`] without recording the read, for a hook that hands
    /// contents to a script and records what the script read with
    /// [`Self::record_read`].
    pub fn content(&self, path: &str) -> Option<ModuleContent> {
        self.sees(path).then(|| (self.reader)(path)).flatten()
    }

    pub fn record_read(&mut self, path: &str) {
        if self.sees(path) {
            self.reads.insert(path.to_owned());
        }
    }

    pub fn into_reads(self) -> BTreeSet<String> {
        self.reads
    }

    fn sees(&self, path: &str) -> bool {
        self.pack
            .files
            .binary_search_by(|file| file.as_str().cmp(path))
            .is_ok()
    }
}

/// A file a finalizer writes, relative to its pack's root.
#[derive(Debug, Clone)]
pub struct FinalizedFile {
    pub path: String,
    pub content: ModuleContent,
}

pub trait Finalizer: Send + Sync {
    fn id(&self) -> String;
    fn finalize(&self, cx: &mut FinalizeCx<'_>) -> Result<Vec<FinalizedFile>, PipelineError>;
}

/// Ordered file globs: a leading `!` excludes, and the last pattern that
/// matches a path decides. A list that starts with an exclusion starts from
/// every file.
#[derive(Debug, Clone)]
pub struct FileGlobs {
    patterns: Vec<(globset::GlobMatcher, bool)>,
    default: bool,
}

impl FileGlobs {
    pub fn new(globs: &[String]) -> Result<Self, PipelineError> {
        let patterns = globs
            .iter()
            .map(|glob| {
                let (pattern, include) = match glob.strip_prefix('!') {
                    Some(pattern) => (pattern, false),
                    None => (glob.as_str(), true),
                };
                globset::GlobBuilder::new(pattern)
                    .literal_separator(true)
                    .build()
                    .map(|compiled| (compiled.compile_matcher(), include))
                    .map_err(|error| {
                        PipelineError::other(format!("invalid `files` glob `{glob}`: {error}"))
                    })
            })
            .collect::<Result<Vec<_>, _>>()?;
        let default = patterns.first().is_some_and(|(_, include)| !include);
        Ok(Self { patterns, default })
    }

    pub fn matches(&self, path: &str) -> bool {
        self.patterns
            .iter()
            .rev()
            .find(|(glob, _)| glob.is_match(path))
            .map_or(self.default, |(_, include)| *include)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_matching_glob_decides() {
        let globs = FileGlobs::new(&[
            "items/**/*.json".into(),
            "!items/debug/**".into(),
            "items/debug/keep.json".into(),
        ])
        .unwrap();
        assert!(globs.matches("items/apple.json"));
        assert!(!globs.matches("items/debug/test.json"));
        assert!(globs.matches("items/debug/keep.json"));
        assert!(!globs.matches("entities/pig.json"));
        let direct = FileGlobs::new(&["items/*.json".into()]).unwrap();
        assert!(direct.matches("items/apple.json"));
        assert!(!direct.matches("items/debug/test.json"));
        let excluding = FileGlobs::new(&["!textures/**".into()]).unwrap();
        assert!(excluding.matches("items/apple.json"));
        assert!(!excluding.matches("textures/apple.png"));
    }

    #[test]
    fn reads_are_limited_to_the_files_the_finalizer_sees() {
        let files = vec!["a.json".to_owned(), "b.json".to_owned()];
        let options = BTreeMap::new();
        let reader = |path: &str| Some(ModuleContent::lang(path));
        let mut cx = FinalizeCx::new(
            FinalizePack {
                id: "behaviorPack",
                root: "BP",
                files: &files,
            },
            &options,
            &reader,
        );
        assert!(cx.read("a.json").is_some());
        assert!(cx.read("c.json").is_none());
        assert!(cx.content("b.json").is_some());
        assert_eq!(cx.into_reads(), BTreeSet::from(["a.json".to_owned()]));
    }
}

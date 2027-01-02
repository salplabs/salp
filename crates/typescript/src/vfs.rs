//! Read-only compiler filesystem with deterministic metadata on native and WASM.
//!
//! File payloads stay in a path-keyed map for tsrs lookups. Directory listings use a
//! prebuilt children index (parent → child name vectors) so `get_accessible_entries`
//! does not scan every file on each probe during program construction. The standard
//! library is mounted at `bundled:///libs`.
use salp_revision::Revision;
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;
use tsrs_ls::lsconv::{compute_lsp_line_starts, LSPLineMap};
use tsrs_vfs::{Entries, FileInfo, FileMode, FS};

use crate::projects::{self, Definition};
use crate::{absolute, library, Sources};

/// Keep only the current revision per path. The file set is fixed for the
/// life of a program, but a successful incremental edit replaces its text.
pub(crate) struct Inputs {
    files: BTreeMap<String, Revision>,
    pub(crate) reads: BTreeSet<String>,
    /// The language service asks for line starts for every position.
    line_maps: HashMap<String, Arc<LSPLineMap>>,
}

impl Inputs {
    pub(crate) fn swap(&mut self, path: &str, text: &mut Revision) {
        self.line_maps.remove(path);
        std::mem::swap(self.files.get_mut(path).expect("existing input"), text);
    }

    fn read(&mut self, path: &str) -> Option<&Revision> {
        let source = self.files.get(path)?;
        // Unread data JSON can be replaced without rebuilding the program.
        if path.ends_with(".json") || path.ends_with(".jsonc") {
            self.reads.insert(path.to_owned());
        }
        Some(source)
    }

    pub(crate) fn text(&mut self, path: &str) -> Option<Cow<'_, str>> {
        if let Some(entry) = library::entry(path) {
            return entry.read().map(Cow::Owned);
        }
        let text: &str = self.read(&normalize(path))?;
        Some(Cow::Borrowed(text))
    }

    pub(crate) fn line_map(&mut self, path: &str) -> Option<Arc<LSPLineMap>> {
        if let Some(map) = self.line_maps.get(path) {
            return Some(Arc::clone(map));
        }
        // Unlike FS::read_file, line mapping can borrow the source directly.
        let (key, map) = if let Some(entry) = library::entry(path) {
            (path.to_owned(), compute_lsp_line_starts(&entry.read()?))
        } else {
            let key = normalize(path);
            let map = compute_lsp_line_starts(self.read(&key)?);
            (key, map)
        };
        self.line_maps.insert(key, Arc::clone(&map));
        Some(map)
    }
}

pub(crate) struct SnapshotFs {
    pub(crate) inputs: Arc<Mutex<Inputs>>,
    directories: BTreeSet<String>,
    /// Parent directory path → immediate file names (no `/`).
    child_files: BTreeMap<String, Vec<String>>,
    /// Parent directory path → immediate subdirectory names (no `/`).
    child_dirs: BTreeMap<String, Vec<String>>,
}

impl SnapshotFs {
    /// The files of `sources`, Salp's own declarations and the configs of
    /// `definitions`.
    pub(crate) fn capture(sources: &Sources, definitions: &[Definition]) -> Self {
        let mut files = Vec::with_capacity(sources.files.len() + definitions.len() + 2);
        for (path, source) in &sources.files {
            files.push((absolute(path), source.clone()));
        }
        for (path, text) in projects::declarations() {
            files.push((absolute(&path), text));
        }
        for definition in definitions {
            files.push((absolute(&definition.config), definition.text.clone()));
        }
        Self::new(files.into_iter().collect())
    }

    pub(crate) fn new(files: BTreeMap<String, Revision>) -> Self {
        let mut directories = BTreeSet::from(["/".into()]);
        let mut child_files: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut child_dirs: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for path in files.keys() {
            let mut rest = path.as_str();
            let mut is_file = true;
            while let Some((directory, name)) = rest.rsplit_once('/') {
                let directory = if directory.is_empty() { "/" } else { directory };
                if is_file {
                    child_files
                        .entry(directory.to_owned())
                        .or_default()
                        .push(name.to_owned());
                    is_file = false;
                } else {
                    let dirs = child_dirs.entry(directory.to_owned()).or_default();
                    if !dirs.iter().any(|existing| existing == name) {
                        dirs.push(name.to_owned());
                    }
                }
                if directory != "/" {
                    directories.insert(directory.to_owned());
                }
                if directory == "/" {
                    break;
                }
                rest = directory;
            }
        }
        for children in child_files.values_mut().chain(child_dirs.values_mut()) {
            children.sort_unstable();
            children.dedup();
        }
        Self {
            inputs: Arc::new(Mutex::new(Inputs {
                files,
                reads: BTreeSet::new(),
                line_maps: HashMap::new(),
            })),
            directories,
            child_files,
            child_dirs,
        }
    }
}

fn normalize(path: &str) -> String {
    let mut path = tsrs_core::tspath::normalize_path(path);
    if path != "/" {
        path.truncate(path.trim_end_matches('/').len());
    }
    path
}

impl FS for SnapshotFs {
    fn use_case_sensitive_file_names(&self) -> bool {
        true
    }
    fn file_exists(&self, path: &str) -> bool {
        if let Some(entry) = library::entry(path) {
            return entry.is_file();
        }
        self.inputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .files
            .contains_key(&normalize(path))
    }
    fn read_file(&self, path: &str) -> Option<String> {
        if let Some(entry) = library::entry(path) {
            return entry.read();
        }
        let mut inputs = self.inputs.lock().unwrap_or_else(|e| e.into_inner());
        let source = inputs.read(&normalize(path))?;
        // tsrs requires an owned String. Copy pieces straight into that allocation.
        let mut text = String::with_capacity(source.len());
        source.for_each_chunk(|chunk| text.push_str(chunk));
        Some(text)
    }
    fn directory_exists(&self, path: &str) -> bool {
        if let Some(entry) = library::entry(path) {
            return entry.is_directory();
        }
        self.directories.contains(&normalize(path))
    }
    fn realpath(&self, path: &str) -> String {
        if library::entry(path).is_some() {
            return path.to_owned();
        }
        normalize(path)
    }
    fn write_file(&self, _: &str, _: &str) -> Result<(), String> {
        Err("TypeScript source snapshots are read-only".into())
    }
    fn append_file(&self, _: &str, _: &str) -> Result<(), String> {
        Err("TypeScript source snapshots are read-only".into())
    }
    fn remove(&self, _: &str) -> Result<(), String> {
        Err("TypeScript source snapshots are read-only".into())
    }
    fn chtimes(&self, _: &str, _: SystemTime, _: SystemTime) -> Result<(), String> {
        Err("TypeScript source snapshots are read-only".into())
    }
    fn get_accessible_entries(&self, path: &str) -> Entries {
        if let Some(entry) = library::entry(path) {
            return entry.children();
        }
        let path = normalize(path);
        Entries {
            files: self.child_files.get(&path).cloned().unwrap_or_default(),
            directories: self.child_dirs.get(&path).cloned().unwrap_or_default(),
            ..Default::default()
        }
    }
    fn stat(&self, path: &str) -> Option<FileInfo> {
        if let Some(entry) = library::entry(path) {
            return entry.stat();
        }
        let path = normalize(path);
        let inputs = self.inputs.lock().unwrap_or_else(|e| e.into_inner());
        let (size, mode) = if let Some(source) = inputs.files.get(&path) {
            (source.len() as i64, FileMode::None)
        } else if self.directories.contains(&path) {
            (0, FileMode::Dir)
        } else {
            return None;
        };
        Some(FileInfo {
            name: path.rsplit('/').next().unwrap_or("").into(),
            size,
            mode,
            mod_time: Some(SystemTime::UNIX_EPOCH),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tsrs_reads_pieces_directly_and_line_maps_follow_replacements() {
        let path = "/main.ts";
        let initial = Revision::from("a".repeat(8192));
        let next = initial.replace(4096..4097, "\r\nλ").unwrap();
        let fs = SnapshotFs::new(BTreeMap::from([(path.into(), initial.clone())]));
        let first = fs.inputs.lock().unwrap().line_map(path).unwrap();
        assert_eq!(first.line_starts, [0]);
        let mut displaced = next.clone();
        fs.inputs.lock().unwrap().swap(path, &mut displaced);
        assert!(displaced.same(&initial));
        assert_eq!(fs.stat(path).unwrap().size, next.len() as i64);
        let text = fs.read_file(path).unwrap();
        assert!(next.equals(&text));
        let mut chunks = 0;
        next.for_each_chunk(|_| chunks += 1);
        assert!(
            chunks > 1,
            "an owned compiler read should not flatten the revision"
        );
        let mut inputs = fs.inputs.lock().unwrap();
        assert!(inputs.files[path].same(&next));
        let lines = inputs.line_map(path).unwrap();
        assert_eq!(lines.line_starts, [0, 4098]);
        assert!(!lines.ascii_only);
        assert!(Arc::ptr_eq(&lines, &inputs.line_map(path).unwrap()));
    }
}

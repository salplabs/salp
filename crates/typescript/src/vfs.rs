//! Immutable compiler filesystem with deterministic metadata on native and WASM.
//!
//! File payloads stay in a path-keyed map for tsrs lookups. Directory listings use a
//! prebuilt children index (parent → child name vectors) so `get_accessible_entries`
//! does not scan every file on each probe during program construction.
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;
use tsrs_ls::lsconv::{compute_lsp_line_starts, LSPLineMap};
use tsrs_vfs::{Entries, FileInfo, FileMode, FS};

#[derive(Default)]
pub(crate) struct JsonInputs {
    pub(crate) reads: BTreeSet<String>,
    /// Overlay payloads for unread JSON and in-place script updates.
    updates: BTreeMap<String, Arc<str>>,
    /// Where the lines of each file start. The language service asks for them
    /// for every single position, and finding them reads the whole file.
    line_maps: HashMap<String, Arc<LSPLineMap>>,
}

impl JsonInputs {
    /// Read `path` as `text` from now on, or as in the capture for `None`.
    pub(crate) fn update(&mut self, path: String, text: Option<Arc<str>>) {
        self.line_maps.remove(&path);
        match text {
            Some(text) => self.updates.insert(path, text),
            None => self.updates.remove(&path),
        };
    }

    /// The line starts of `path` in `fs`, which reads its overlays from `inputs`.
    pub(crate) fn line_map(
        inputs: &Mutex<Self>,
        fs: &dyn FS,
        path: &str,
    ) -> Option<Arc<LSPLineMap>> {
        let lock = || inputs.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(map) = lock().line_maps.get(path) {
            return Some(Arc::clone(map));
        }
        // `fs` takes the lock itself.
        let map = compute_lsp_line_starts(&fs.read_file(path)?);
        lock().line_maps.insert(path.to_owned(), Arc::clone(&map));
        Some(map)
    }
}

pub(crate) struct SnapshotFs {
    files: BTreeMap<String, Arc<str>>,
    directories: BTreeSet<String>,
    /// Parent directory path → immediate file names (no `/`).
    child_files: BTreeMap<String, Vec<String>>,
    /// Parent directory path → immediate subdirectory names (no `/`).
    child_dirs: BTreeMap<String, Vec<String>>,
    json: Arc<Mutex<JsonInputs>>,
}

impl SnapshotFs {
    pub(crate) fn new(files: BTreeMap<String, Arc<str>>, json: Arc<Mutex<JsonInputs>>) -> Self {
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
            files,
            directories,
            child_files,
            child_dirs,
            json,
        }
    }
}

fn normalize(path: &str) -> String {
    let path = tsrs_core::tspath::normalize_path(path);
    if path == "/" {
        path
    } else {
        path.trim_end_matches('/').to_owned()
    }
}

impl FS for SnapshotFs {
    fn use_case_sensitive_file_names(&self) -> bool {
        true
    }
    fn file_exists(&self, path: &str) -> bool {
        self.files.contains_key(&normalize(path))
    }
    fn read_file(&self, path: &str) -> Option<String> {
        let path = normalize(path);
        let source = self.files.get(&path)?;
        let mut json = self.json.lock().unwrap_or_else(|error| error.into_inner());
        // Track JSON reads so unread JSON overlays can stay on the live checker.
        // Script overlays reuse the same table for in-place program updates.
        if path.ends_with(".json") || path.ends_with(".jsonc") {
            json.reads.insert(path.clone());
        }
        Some(json.updates.get(&path).unwrap_or(source).to_string())
    }
    fn directory_exists(&self, path: &str) -> bool {
        self.directories.contains(&normalize(path))
    }
    fn realpath(&self, path: &str) -> String {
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
        let path = normalize(path);
        Entries {
            files: self.child_files.get(&path).cloned().unwrap_or_default(),
            directories: self.child_dirs.get(&path).cloned().unwrap_or_default(),
            ..Default::default()
        }
    }
    fn stat(&self, path: &str) -> Option<FileInfo> {
        let path = normalize(path);
        let (size, mode) = if let Some(source) = self.files.get(&path) {
            let size = self
                .json
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .updates
                .get(&path)
                .unwrap_or(source)
                .len();
            (size as i64, FileMode::None)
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

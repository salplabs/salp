//! File System Access API backed [`salp_fs::ProjectFs`].

use crate::handles::forget_subtree;
use camino::{Utf8Path, Utf8PathBuf};
use js_sys::{Array, Function, IteratorNext, Reflect, Uint8Array};
use salp_fs::{DirEntry, FsError, FsFuture, FsMetadata, ProjectFs, WriteLock};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use wasm_bindgen::JsCast;
use wasm_bindgen::JsValue;
use wasm_bindgen_futures::{future_to_promise, spawn_local, JsFuture};
use web_sys::{
    File, FileSystemCreateWritableOptions, FileSystemDirectoryHandle, FileSystemFileHandle,
    FileSystemGetDirectoryOptions, FileSystemGetFileOptions, FileSystemHandle,
    FileSystemHandleKind, FileSystemRemoveOptions, FileSystemWritableFileStream,
};

// Enumeration hints are consumed by the next snapshot read. Bound unused
// handles when discovery includes assets or files that no consumer reads.
const MAX_DISCOVERED_FILES: usize = 8192;

// A handle can outlive its entry. Only reuse it when a subsequent
// filesystem operation (such as opening a file) checks the handle.
#[derive(Clone, Copy, PartialEq, Eq)]
enum DirectoryLookup {
    Cached,
    Fresh,
}

/// Project filesystem rooted at a browser directory handle.
pub struct FsaFs {
    root: FileSystemDirectoryHandle,
    directories: RefCell<BTreeMap<String, FileSystemDirectoryHandle>>,
    files: RefCell<BTreeMap<String, FileSystemFileHandle>>,
    /// Whether this filesystem has checked `salp/.local` for its ignore file.
    internal_ignored: Cell<bool>,
}

// wasm32 is single-threaded; allow sharing handles across the async executor.
unsafe impl Send for FsaFs {}
unsafe impl Sync for FsaFs {}

impl FsaFs {
    pub fn new(root: FileSystemDirectoryHandle) -> Self {
        let mut directories = BTreeMap::new();
        directories.insert(".".into(), root.clone());
        Self {
            root,
            directories: RefCell::new(directories),
            files: RefCell::default(),
            internal_ignored: Cell::new(false),
        }
    }

    async fn get_dir(
        &self,
        path: &Utf8Path,
        create: bool,
        lookup: DirectoryLookup,
    ) -> Result<FileSystemDirectoryHandle, FsError> {
        let handle = self.resolve_dir(path, create, lookup).await?;
        // Checked on the first write below `salp/.local`, even when an earlier read
        // already cached its handle (a folder made before the ignore file).
        if create && !self.internal_ignored.get() && salp_fs::layout::is_internal(path.as_str()) {
            self.internal_ignored.set(true);
            let internal = self
                .directories
                .borrow()
                .get(salp_fs::layout::INTERNAL_DIR)
                .cloned();
            if let Some(internal) = internal {
                self.ignore_internal(&internal).await;
            }
        }
        Ok(handle)
    }

    async fn resolve_dir(
        &self,
        path: &Utf8Path,
        create: bool,
        lookup: DirectoryLookup,
    ) -> Result<FileSystemDirectoryHandle, FsError> {
        validate_relative_path(path)?;
        if path.as_str().is_empty() || path.as_str() == "." {
            return Ok(self.root.clone());
        }
        let cached = |path: &Utf8Path| {
            if lookup == DirectoryLookup::Fresh {
                return None;
            }
            self.directories.borrow().get(path.as_str()).cloned()
        };
        if let Some(handle) = cached(path) {
            return Ok(handle);
        }
        let mut current = self.root.clone();
        let mut current_path = Utf8PathBuf::new();
        for component in path.components() {
            let name = component.as_str();
            current_path.push(name);
            // Keep the spelling used by directory invalidation, but never
            // pass "." to the browser as a directory name.
            if name == "." {
                continue;
            }
            if let Some(handle) = cached(&current_path) {
                current = handle;
                continue;
            }
            // `salp/.local` is opened without `create` first: finding it costs
            // nothing extra, and not finding it means it was deleted (perhaps
            // outside Salp, by `git clean`) along with its ignore file.
            let internal = create && current_path.as_str() == salp_fs::layout::INTERNAL_DIR;
            let opts = FileSystemGetDirectoryOptions::new();
            opts.set_create(create && !internal);
            let promise = current.get_directory_handle_with_options(name, &opts);
            let handle = match JsFuture::from(promise).await {
                Err(error)
                    if internal && js_error_name(&error).as_deref() == Some("NotFoundError") =>
                {
                    self.internal_ignored.set(false);
                    let opts = FileSystemGetDirectoryOptions::new();
                    opts.set_create(true);
                    JsFuture::from(current.get_directory_handle_with_options(name, &opts))
                        .await
                        .map_err(js_err("getDirectoryHandle", path))?
                }
                result => result.map_err(js_err("getDirectoryHandle", path))?,
            };
            current = handle
                .dyn_into::<FileSystemDirectoryHandle>()
                .map_err(|_| FsError::Other("not a directory handle".into()))?;
            self.directories
                .borrow_mut()
                .insert(current_path.to_string(), current.clone());
        }
        Ok(current)
    }

    /// Keep `salp/.local` out of git, once per filesystem.
    /// Best effort: a missing ignore file never fails the write.
    async fn ignore_internal(&self, internal: &FileSystemDirectoryHandle) {
        let name = salp_fs::layout::IGNORE_FILE
            .rsplit('/')
            .next()
            .expect("the ignore file has a name");
        // A file that is already there, perhaps edited by the user, stays.
        if JsFuture::from(internal.get_file_handle(name)).await.is_ok() {
            return;
        }
        let ignore = Utf8Path::new(salp_fs::layout::IGNORE_FILE);
        let _ = self
            .write(ignore, salp_fs::layout::IGNORE_CONTENTS.as_bytes())
            .await;
    }

    async fn get_file(
        &self,
        path: &Utf8Path,
        create: bool,
    ) -> Result<FileSystemFileHandle, FsError> {
        match self
            .resolve_file(path, create, DirectoryLookup::Cached)
            .await
        {
            // Another owner may have removed a cached ancestor. A creating
            // lookup should rebuild it, even without an explicit create_dir_all.
            Err(FsError::NotFound { .. }) if create => {
                self.resolve_file(path, true, DirectoryLookup::Fresh).await
            }
            result => result,
        }
    }

    async fn resolve_file(
        &self,
        path: &Utf8Path,
        create: bool,
        lookup: DirectoryLookup,
    ) -> Result<FileSystemFileHandle, FsError> {
        validate_relative_path(path)?;
        let parent = path.parent().unwrap_or(Utf8Path::new("."));
        let name = path
            .file_name()
            .ok_or_else(|| FsError::Other(format!("invalid file path `{path}`")))?;
        let dir = self.get_dir(parent, create, lookup).await?;
        let opts = FileSystemGetFileOptions::new();
        opts.set_create(create);
        let promise = dir.get_file_handle_with_options(name, &opts);
        let handle = JsFuture::from(promise)
            .await
            .map_err(js_err("getFileHandle", path))?;
        handle
            .dyn_into::<FileSystemFileHandle>()
            .map_err(|_| FsError::Other("not a file handle".into()))
    }
    async fn write_file(
        &self,
        path: &Utf8Path,
        bytes: &[u8],
        original_len: Option<usize>,
    ) -> Result<(), FsError> {
        self.forget_files(path);
        let file_handle = self.get_file(path, true).await?;
        let opts = if original_len.is_some() {
            exclusive_options(path)?
        } else {
            FileSystemCreateWritableOptions::new()
        };
        let writable_promise = file_handle.create_writable_with_options(&opts);
        let writable = JsFuture::from(writable_promise)
            .await
            .map_err(js_err("createWritable", path))?
            .dyn_into::<FileSystemWritableFileStream>()
            .map_err(|_| FsError::Other("not a writable stream".into()))?;
        let result = async {
            // Check the prefix after opening the stream so an intervening
            // save cannot be mistaken for an empty file left by a retry.
            if let Some(len) = original_len {
                let current = self.read(path).await?;
                if bytes.get(..len) != Some(current.as_slice()) {
                    return Err(FsError::Other(format!("{path} changed before writing")));
                }
            }
            let data = Uint8Array::from(bytes);
            let write_promise = writable
                .write_with_buffer_source(&data)
                .map_err(js_err("write", path))?;
            JsFuture::from(write_promise)
                .await
                .map_err(js_err("write", path))?;
            JsFuture::from(writable.close())
                .await
                .map_err(js_err("close", path))?;
            Ok(())
        }
        .await;
        if result.is_err() {
            // Release a failed stream before the caller attempts rollback.
            // Preserve the primary write/close error even if abort rejects;
            // callers report any subsequent recovery failure separately.
            let _ = JsFuture::from(writable.abort()).await;
        }
        result
    }

    async fn file_snapshot(&self, path: &Utf8Path) -> Result<File, FsError> {
        validate_relative_path(path)?;
        let discovered = self.files.borrow_mut().remove(path.as_str());
        let cached = discovered.is_some();
        let handle = match discovered {
            Some(handle) => handle,
            None => self.get_file(path, false).await?,
        };
        let result = JsFuture::from(handle.get_file()).await;
        let result = match result {
            // A file may have been replaced since directory enumeration.
            // Retry by name once; never retain a File or its contents here.
            Err(error)
                if cached
                    && matches!(
                        js_error_name(&error).as_deref(),
                        Some("NotFoundError" | "TypeMismatchError")
                    ) =>
            {
                JsFuture::from(self.get_file(path, false).await?.get_file()).await
            }
            result => result,
        };
        result
            .map_err(js_err("getFile", path))?
            .dyn_into::<File>()
            .map_err(|_| FsError::Other("not a File".into()))
    }

    fn forget_directories(&self, path: &Utf8Path) {
        forget_subtree(&mut self.directories.borrow_mut(), path.as_str());
    }

    fn forget_files(&self, path: &Utf8Path) {
        forget_subtree(&mut self.files.borrow_mut(), path.as_str());
    }
}

async fn read_bytes(file: &File, path: &Utf8Path) -> Result<Vec<u8>, FsError> {
    let buf = JsFuture::from(file.array_buffer())
        .await
        .map_err(js_err("arrayBuffer", path))?;
    Ok(Uint8Array::new(&buf).to_vec())
}

fn exclusive_options(path: &Utf8Path) -> Result<FileSystemCreateWritableOptions, FsError> {
    let options = FileSystemCreateWritableOptions::new();
    Reflect::set(&options, &"mode".into(), &"exclusive".into())
        .map_err(js_err("set write mode", path))?;
    Ok(options)
}

thread_local! {
    static EXCLUSIVE_WRITES: Cell<Option<bool>> = const { Cell::new(None) };
}

/// An exclusive stream on the lock file, never on the replaced manifest.
/// Abort instead of committing the stream's empty replacement.
struct ExclusiveWriter(FileSystemWritableFileStream);

impl Drop for ExclusiveWriter {
    fn drop(&mut self) {
        let abort = self.0.abort();
        spawn_local(async move {
            let _ = JsFuture::from(abort).await;
        });
    }
}

impl ProjectFs for FsaFs {
    fn lock_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, WriteLock> {
        Box::pin(async move {
            validate_relative_path(path)?;
            // Concurrent first saves share the probe. The empty relative
            // path cannot name a file and is held only during detection.
            let probe = if EXCLUSIVE_WRITES.get().is_none() {
                Some(WriteLock::virtual_path(Utf8Path::new("")).await)
            } else {
                None
            };
            if EXCLUSIVE_WRITES.get() == Some(false) {
                drop(probe);
                return Ok(WriteLock::virtual_path(path).await);
            }
            let file = self.get_file(path, true).await?;
            let options = exclusive_options(path)?;

            // Finish opening even when the caller cancels its future. In
            // that case the last owner drops the stream as soon as it opens.
            let result = std::rc::Rc::new(Cell::new(None));
            let slot = result.clone();
            let open = future_to_promise(async move {
                let _probe = probe;
                let acquire = || JsFuture::from(file.create_writable_with_options(&options));
                let writer = ExclusiveWriter(acquire().await?.dyn_into()?);
                // Old browsers silently ignore unknown options. Verify once
                // per worker that a second writer really is excluded.
                if EXCLUSIVE_WRITES.get().is_none() {
                    match acquire().await {
                        Err(error)
                            if js_error_name(&error).as_deref()
                                == Some("NoModificationAllowedError") =>
                        {
                            EXCLUSIVE_WRITES.set(Some(true))
                        }
                        Err(error) => return Err(error),
                        Ok(second) => {
                            drop(ExclusiveWriter(second.dyn_into()?));
                            EXCLUSIVE_WRITES.set(Some(false));
                        }
                    }
                }
                if EXCLUSIVE_WRITES.get() == Some(true) {
                    slot.set(Some(writer));
                }
                Ok(JsValue::UNDEFINED)
            });
            JsFuture::from(open)
                .await
                .map_err(js_err("lock file", path))?;
            match result.take() {
                Some(writer) => Ok(WriteLock::new(writer)),
                None => Ok(WriteLock::virtual_path(path).await),
            }
        })
    }

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let file = self.file_snapshot(path).await?;
            read_bytes(&file, path).await
        })
    }

    fn read_with_metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, (Vec<u8>, FsMetadata)> {
        Box::pin(async move {
            let file = self.file_snapshot(path).await?;
            let metadata = file_metadata(&file);
            Ok((read_bytes(&file, path).await?, metadata))
        })
    }

    fn write_extended<'a>(
        &'a self,
        path: &'a Utf8Path,
        _staging: &'a Utf8Path,
        original_len: Option<usize>,
        bytes: &'a [u8],
    ) -> FsFuture<'a, ()> {
        // Creating a browser file opens an empty entry before the stream.
        Box::pin(self.write_file(path, bytes, Some(original_len.unwrap_or(0))))
    }

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(self.write_file(path, bytes, None))
    }

    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.forget_files(path);
            if path.as_str() == salp_fs::layout::IGNORE_FILE {
                // The next write below `salp/.local` restores it.
                self.internal_ignored.set(false);
            }
            let parent = path.parent().unwrap_or(Utf8Path::new("."));
            let Some(name) = path.file_name() else {
                return Ok(());
            };
            let dir = match self.get_dir(parent, false, DirectoryLookup::Cached).await {
                Ok(dir) => dir,
                Err(FsError::NotFound { .. }) => return Ok(()),
                Err(error) => return Err(error),
            };
            let promise = dir.remove_entry(name);
            match JsFuture::from(promise).await {
                Ok(_) => {
                    self.forget_directories(path);
                    Ok(())
                }
                Err(error) if js_error_name(&error).as_deref() == Some("NotFoundError") => Ok(()),
                Err(error) => Err(js_err("removeEntry", path)(error)),
            }
        })
    }

    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let _ = self.get_dir(path, true, DirectoryLookup::Fresh).await?;
            Ok(())
        })
    }

    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.forget_files(path);
            if path.as_str() == salp_fs::layout::INTERNAL_DIR {
                // A recreated `salp/.local` needs its ignore file again.
                self.internal_ignored.set(false);
            }
            if path.as_str().is_empty() || path.as_str() == "." {
                return Err(FsError::Other("refusing to remove project root".into()));
            }
            let parent = path.parent().unwrap_or(Utf8Path::new("."));
            let name = path
                .file_name()
                .ok_or_else(|| FsError::Other(format!("invalid dir path `{path}`")))?;
            let dir = match self.get_dir(parent, false, DirectoryLookup::Cached).await {
                Ok(dir) => dir,
                Err(FsError::NotFound { .. }) => return Ok(()),
                Err(error) => return Err(error),
            };
            let options = FileSystemRemoveOptions::new();
            options.set_recursive(true);
            let promise = dir.remove_entry_with_options(name, &options);
            match JsFuture::from(promise).await {
                Ok(_) => {
                    self.forget_directories(path);
                    Ok(())
                }
                Err(error) if js_error_name(&error).as_deref() == Some("NotFoundError") => Ok(()),
                Err(error) => Err(js_err("removeEntry", path)(error)),
            }
        })
    }

    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            if path.as_str().is_empty() || path.as_str() == "." {
                return Ok(true);
            }
            match self.get_file(path, false).await {
                Ok(_) => return Ok(true),
                Err(FsError::NotFound { .. }) => {}
                Err(error) if is_type_mismatch(&error) => {}
                Err(error) => return Err(error),
            }
            match self.get_dir(path, false, DirectoryLookup::Fresh).await {
                Ok(_) => Ok(true),
                Err(FsError::NotFound { .. } | FsError::TypeMismatch { .. }) => Ok(false),
                Err(error) => Err(error),
            }
        })
    }

    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        Box::pin(async move {
            if path.as_str().is_empty() || path.as_str() == "." {
                return Ok(FsMetadata {
                    is_dir: true,
                    ..FsMetadata::default()
                });
            }
            match self.file_snapshot(path).await {
                Ok(file) => return Ok(file_metadata(&file)),
                Err(FsError::NotFound { .. } | FsError::TypeMismatch { .. }) => {}
                Err(error) => return Err(error),
            }
            match self.get_dir(path, false, DirectoryLookup::Fresh).await {
                Ok(_) => Ok(FsMetadata {
                    is_dir: true,
                    ..FsMetadata::default()
                }),
                Err(FsError::NotFound { .. }) => Err(FsError::NotFound {
                    path: path.to_owned(),
                }),
                Err(error) => Err(error),
            }
        })
    }

    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            if path.as_str().is_empty() || path.as_str() == "." {
                return Ok(true);
            }
            match self.get_dir(path, false, DirectoryLookup::Fresh).await {
                Ok(_) => Ok(true),
                Err(FsError::NotFound { .. } | FsError::TypeMismatch { .. }) => Ok(false),
                Err(error) => Err(error),
            }
        })
    }

    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        Box::pin(async move {
            let dir = self.get_dir(path, false, DirectoryLookup::Cached).await?;
            let entries_fn = Reflect::get(dir.as_ref(), &JsValue::from_str("entries"))
                .map_err(js_err("entries", path))?
                .dyn_into::<Function>()
                .map_err(|_| {
                    FsError::Other(format!("entries `{path}`: unsupported browser API"))
                })?;
            let iterator = entries_fn
                .call0(dir.as_ref())
                .map_err(js_err("entries", path))?;
            let next_fn = Reflect::get(&iterator, &JsValue::from_str("next"))
                .map_err(js_err("entries.next", path))?
                .dyn_into::<Function>()
                .map_err(|_| FsError::Other(format!("entries `{path}`: invalid iterator")))?;
            let mut out = Vec::new();
            loop {
                let promise = next_fn
                    .call0(&iterator)
                    .map_err(js_err("entries.next", path))?
                    .dyn_into::<js_sys::Promise>()
                    .map_err(|_| {
                        FsError::Other(format!("entries `{path}`: invalid async iterator"))
                    })?;
                // Every entry pays these crossings, so read the step through
                // typed getters: no key strings, no copy of the pair, and the
                // kind compared in JS instead of marshalled as a string.
                let step: IteratorNext = JsFuture::from(promise)
                    .await
                    .map_err(|error| {
                        // Another owner moved or deleted the folder behind
                        // its cached handle.
                        if js_error_name(&error).as_deref() == Some("NotFoundError") {
                            self.forget_directories(path);
                        }
                        js_err("entries.next", path)(error)
                    })?
                    .unchecked_into();
                if step.done() {
                    break;
                }
                let pair: Array = step.value().unchecked_into();
                let Some(name) = pair.get(0).as_string() else {
                    continue;
                };
                let handle = pair.get(1);
                let entry_path = path.join(&name);
                let is_dir = handle.unchecked_ref::<FileSystemHandle>().kind()
                    == FileSystemHandleKind::Directory;
                if !is_dir {
                    if let Ok(handle) = handle.dyn_into::<FileSystemFileHandle>() {
                        let mut files = self.files.borrow_mut();
                        if files.len() < MAX_DISCOVERED_FILES
                            || files.contains_key(entry_path.as_str())
                        {
                            files.insert(entry_path.to_string(), handle);
                        }
                    }
                }
                out.push(DirEntry {
                    path: entry_path,
                    name,
                    is_dir,
                });
            }
            Ok(out)
        })
    }
}

fn file_metadata(file: &File) -> FsMetadata {
    FsMetadata {
        is_dir: false,
        len: file.size() as u64,
        modified_ns: (file.last_modified() as i64)
            .try_into()
            .ok()
            .map(|millis: u64| (millis as u128) * 1_000_000),
        changed_ns: None,
    }
}

fn js_err<'a>(op: &'static str, path: &'a Utf8Path) -> impl Fn(JsValue) -> FsError + 'a {
    move |err| {
        let name = js_error_name(&err).unwrap_or_default();
        FsError::from_dom_exception(
            path.to_owned(),
            &name,
            format!("{op} `{path}` [{name}]: {err:?}"),
        )
    }
}

fn js_error_name(error: &JsValue) -> Option<String> {
    Reflect::get(error, &JsValue::from_str("name"))
        .ok()
        .and_then(|name| name.as_string())
}

fn is_type_mismatch(error: &FsError) -> bool {
    matches!(error, FsError::TypeMismatch { .. })
}

fn validate_relative_path(path: &Utf8Path) -> Result<(), FsError> {
    if path.is_absolute()
        || path
            .components()
            .any(|component| component.as_str() == "..")
    {
        return Err(FsError::Other(format!(
            "path `{path}` escapes the granted project directory"
        )));
    }
    Ok(())
}

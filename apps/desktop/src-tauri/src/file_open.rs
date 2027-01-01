//! OS/picker file grants and a durable queue for files opened before the webview is ready.

use crate::error::AppError;
use salp_protocol::{ErrorCode, HostError};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::PathBuf,
    sync::Mutex,
};
use tauri::{Manager, State};

const FILE_EXTENSIONS: &[&str] = &[
    "json",
    "jsonc",
    "png",
    "jpg",
    "jpeg",
    "tga",
    "webp",
    "mcstructure",
    "mcfunction",
    "molang",
    "lang",
    "js",
    "ts",
    "txt",
    "ogg",
    "mp3",
    "wav",
    "brproject",
    "mcpack",
    "mcaddon",
    "mctemplate",
    "mcworld",
    "zip",
];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFile {
    pub id: String,
    pub path: String,
    pub name: String,
}

struct FileGrant {
    // Keep the selected file handle, so replacing its path with a symlink cannot
    // grant access to another file through a subsequent read or save.
    file: File,
    path: PathBuf,
    writable: bool,
    /// Overlapping picker and Finder deliveries share one handle per path.
    users: usize,
}

impl FileGrant {
    fn assert_current(&self) -> Result<(), AppError> {
        let replaced = || {
            HostError::new(
                ErrorCode::StaleRevision,
                "Opened file was moved or replaced. Reopen it before reading or saving.",
            )
            .with_paths([self.path.to_string_lossy().into_owned()])
        };
        let metadata = std::fs::symlink_metadata(&self.path)?;
        if !metadata.is_file()
            || metadata.file_type().is_symlink()
            || self.path.canonicalize()? != self.path
        {
            return Err(replaced().into());
        }
        let current = File::open(&self.path)?;
        if file_identity(&self.file)? != file_identity(&current)? {
            return Err(replaced().into());
        }
        Ok(())
    }
}

#[cfg(unix)]
fn file_identity(file: &File) -> std::io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok((metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn file_identity(file: &File) -> std::io::Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    // BY_HANDLE_FILE_INFORMATION: FILETIME fields are two DWORDs with 4-byte
    // alignment. The matching std MetadataExt identity fields are nightly-only.
    #[repr(C)]
    #[derive(Default)]
    struct FileInformation {
        attributes: u32,
        times: [[u32; 2]; 3],
        volume_serial: u32,
        size: [u32; 2],
        links: u32,
        index_high: u32,
        index_low: u32,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        #[link_name = "GetFileInformationByHandle"]
        fn get_file_information_by_handle(
            handle: std::os::windows::io::RawHandle,
            information: *mut FileInformation,
        ) -> i32;
    }
    let mut information = FileInformation::default();
    // SAFETY: the file owns a live Windows handle and the output pointer names
    // an initialized, correctly laid-out BY_HANDLE_FILE_INFORMATION buffer.
    if unsafe { get_file_information_by_handle(file.as_raw_handle(), &mut information) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((
        u64::from(information.volume_serial),
        (u64::from(information.index_high) << 32) | u64::from(information.index_low),
    ))
}

#[derive(Default)]
struct OpenedFiles {
    grants: HashMap<String, FileGrant>,
    paths: HashMap<PathBuf, String>,
    pending: Vec<OpenedFile>,
}

impl OpenedFiles {
    fn authorize(&mut self, path: PathBuf) -> Result<OpenedFile, AppError> {
        let path = path.canonicalize()?;
        if !path.is_file() {
            return Err(HostError::new(ErrorCode::InvalidInput, "Expected a file").into());
        }
        let (file, writable) = match OpenOptions::new().read(true).write(true).open(&path) {
            Ok(file) => (file, true),
            Err(_) => (File::open(&path)?, false),
        };
        let id = self
            .paths
            .get(&path)
            .cloned()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let metadata = OpenedFile {
            id: id.clone(),
            name: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            path: path.to_string_lossy().into_owned(),
        };
        let grant = FileGrant {
            file,
            path: path.clone(),
            writable,
            users: self.grants.get(&id).map_or(1, |grant| grant.users + 1),
        };
        // Verify the path was not swapped between canonicalization and opening.
        grant.assert_current()?;
        self.paths.insert(path, id.clone());
        self.grants.insert(id, grant);
        Ok(metadata)
    }

    fn enqueue(&mut self, path: PathBuf) -> Result<(), AppError> {
        let file = self.authorize(path)?;
        if !self.pending.iter().any(|queued| queued.id == file.id) {
            self.pending.push(file);
        } else {
            self.release(&file.id);
        }
        Ok(())
    }

    fn release(&mut self, id: &str) {
        let Some(grant) = self.grants.get_mut(id) else {
            return;
        };
        grant.users -= 1;
        if grant.users == 0 {
            self.paths.remove(&grant.path);
            self.grants.remove(id);
        }
    }

    fn grant(&mut self, id: &str) -> Result<&mut FileGrant, AppError> {
        self.grants.get_mut(id).ok_or_else(|| {
            HostError::new(
                ErrorCode::PermissionDenied,
                "File was not opened by the user",
            )
            .into()
        })
    }

    fn read(&mut self, id: &str) -> Result<Vec<u8>, AppError> {
        let grant = self.grant(id)?;
        grant.assert_current()?;
        grant.file.seek(SeekFrom::Start(0))?;
        let mut bytes = Vec::new();
        grant.file.read_to_end(&mut bytes)?;
        grant.assert_current()?;
        Ok(bytes)
    }

    fn write(&mut self, id: &str, bytes: &[u8]) -> Result<(), AppError> {
        let grant = self.grant(id)?;
        grant.assert_current()?;
        if !grant.writable {
            return Err(
                HostError::new(ErrorCode::PermissionDenied, "Opened file is read-only").into(),
            );
        }
        grant.file.seek(SeekFrom::Start(0))?;
        grant.file.write_all(bytes)?;
        grant.file.set_len(bytes.len() as u64)?;
        grant.file.flush()?;
        grant.assert_current()?;
        Ok(())
    }
}

#[derive(Default)]
pub struct FileOpenState(Mutex<OpenedFiles>);

impl FileOpenState {
    pub fn end_page(&self) {
        let mut files = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let OpenedFiles {
            grants,
            paths,
            pending,
        } = &mut *files;
        // A late release from the old page must not revoke a queued reopen.
        let mut old = std::mem::take(grants);
        paths.clear();
        for file in pending {
            if let Some(mut grant) = old.remove(&file.id) {
                file.id = uuid::Uuid::new_v4().to_string();
                grant.users = 1;
                paths.insert(grant.path.clone(), file.id.clone());
                grants.insert(file.id.clone(), grant);
            }
        }
    }
}

/// Open the files macOS asks for while the app runs. Its events only carry a
/// wake-up signal. The queue owns delivery, so an event emitted before frontend
/// listener registration never loses its files.
#[cfg(target_os = "macos")]
pub fn queue_paths(app: &tauri::AppHandle, paths: impl IntoIterator<Item = PathBuf>) {
    use tauri::Emitter;

    if queue_launch_paths(app, paths) {
        // A closed window comes back for the file; a new one takes the queue on boot.
        crate::reveal_main_window(app);
        if let Err(error) = app.emit("salp:file-open", ()) {
            log::warn!("Could not signal opened files: {error}");
        }
    }
}

/// Queue paths without touching windows. Setup uses this before the service
/// exists; the window it builds afterwards takes the queue on boot.
pub fn queue_launch_paths<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    paths: impl IntoIterator<Item = PathBuf>,
) -> bool {
    let state = app.state::<FileOpenState>();
    let Ok(mut files) = state.0.lock() else {
        log::error!("Could not lock opened files");
        return false;
    };
    let mut queued = false;
    for path in paths {
        match files.enqueue(path) {
            Ok(()) => queued = true,
            Err(error) => log::warn!("Could not open file: {error}"),
        }
    }
    queued
}

/// Desktop file associations pass paths in argv on Windows and Linux. Also
/// accept direct executable launches on macOS; Finder uses RunEvent::Opened.
pub fn launch_paths() -> Vec<PathBuf> {
    launch_argument_paths(std::env::args_os().skip(1))
}

fn launch_argument_paths(arguments: impl IntoIterator<Item = std::ffi::OsString>) -> Vec<PathBuf> {
    arguments
        .into_iter()
        .filter_map(|argument| {
            if let Some(value) = argument.to_str() {
                if value
                    .get(..5)
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:"))
                {
                    return tauri::Url::parse(value).ok()?.to_file_path().ok();
                }
            }
            Some(PathBuf::from(argument))
        })
        .filter(|path| path.is_file())
        .collect()
}

#[tauri::command]
pub fn take_native_opened_files(
    state: State<'_, FileOpenState>,
) -> Result<Vec<OpenedFile>, AppError> {
    Ok(std::mem::take(&mut state.0.lock()?.pending))
}

#[tauri::command]
pub fn pick_native_files(state: State<'_, FileOpenState>) -> Result<Vec<OpenedFile>, AppError> {
    let Some(paths) = rfd::FileDialog::new()
        .set_title("Open files or import project")
        .add_filter("Minecraft files and projects", FILE_EXTENSIONS)
        .add_filter("All files", &["*"])
        .pick_files()
    else {
        return Ok(Vec::new());
    };
    let mut files = state.0.lock()?;
    let mut opened = Vec::with_capacity(paths.len());
    for path in paths {
        match files.authorize(path) {
            Ok(file) => opened.push(file),
            Err(error) => {
                for file in opened {
                    files.release(&file.id);
                }
                return Err(error);
            }
        }
    }
    Ok(opened)
}

#[tauri::command]
pub fn pick_native_import_directory() -> Result<String, AppError> {
    let path = rfd::FileDialog::new()
        .set_title("Import project into folder")
        .pick_folder()
        .ok_or_else(|| HostError::new(ErrorCode::Cancelled, "Folder selection cancelled"))?;
    Ok(path.canonicalize()?.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn release_native_opened_file(
    id: String,
    state: State<'_, FileOpenState>,
) -> Result<(), AppError> {
    state.0.lock()?.release(&id);
    Ok(())
}

/// Header naming the opened file a raw-body write targets.
const OPENED_FILE_ID_HEADER: &str = "salp-opened-file";

/// The file's bytes as a raw IPC body, not base64 text.
#[tauri::command]
pub fn read_native_opened_file(
    id: String,
    state: State<'_, FileOpenState>,
) -> Result<tauri::ipc::Response, AppError> {
    Ok(tauri::ipc::Response::new(state.0.lock()?.read(&id)?))
}

/// The body is the file's raw bytes; the header names the file.
#[tauri::command]
pub fn write_native_opened_file(
    request: tauri::ipc::Request<'_>,
    state: State<'_, FileOpenState>,
) -> Result<(), AppError> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(
            HostError::new(ErrorCode::InvalidInput, "file contents require a raw body").into(),
        );
    };
    let id = request
        .headers()
        .get(OPENED_FILE_ID_HEADER)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| HostError::new(ErrorCode::InvalidInput, "missing opened file id"))?;
    state.0.lock()?.write(id, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_arguments_accept_paths_and_percent_encoded_file_urls() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("entity with spaces.json");
        std::fs::write(&path, b"{}").unwrap();
        let url = tauri::Url::from_file_path(&path).unwrap().to_string();
        assert!(url.contains("%20"));
        assert_eq!(
            launch_argument_paths([
                path.clone().into_os_string(),
                url.into(),
                "https://example.com/entity.json".into(),
                "--verbose".into(),
                tauri::Url::from_directory_path(directory.path())
                    .unwrap()
                    .to_string()
                    .into(),
            ]),
            [path.clone(), path],
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn launch_arguments_preserve_non_utf8_paths() {
        use std::os::unix::ffi::OsStringExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory
            .path()
            .join(std::ffi::OsString::from_vec(b"entity-\xff.json".to_vec()));
        std::fs::write(&path, b"{}").unwrap();
        assert_eq!(
            launch_argument_paths([path.clone().into_os_string()]),
            [path]
        );
    }

    #[test]
    fn queues_files_before_a_listener_and_coalesces_pending_duplicates() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("entity.json");
        std::fs::write(&path, b"{}").unwrap();
        let mut files = OpenedFiles::default();
        files.enqueue(path.clone()).unwrap();
        files.enqueue(path.clone()).unwrap();
        assert_eq!(files.pending.len(), 1);
        let pending = std::mem::take(&mut files.pending);
        assert!(files.pending.is_empty());
        assert_eq!(pending[0].name, "entity.json");
        assert_eq!(files.read(&pending[0].id).unwrap(), b"{}");
        files.enqueue(path).unwrap();
        assert_eq!(files.pending[0].id, pending[0].id);
        files.release(&pending[0].id);
        let reopened = files.pending.pop().unwrap();
        assert_eq!(files.read(&reopened.id).unwrap(), b"{}");
        files.release(&reopened.id);
        assert!(files.grants.is_empty());
        assert!(files.paths.is_empty());
    }

    #[test]
    fn only_user_opened_file_ids_allow_reads_and_writes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("entity.json");
        std::fs::write(&path, b"long old contents").unwrap();
        let mut files = OpenedFiles::default();
        assert!(files.read(&path.to_string_lossy()).is_err());
        assert!(files.write(&path.to_string_lossy(), b"{}").is_err());
        assert!(files.authorize(directory.path().to_path_buf()).is_err());
        let opened = files.authorize(path.clone()).unwrap();
        files.write(&opened.id, b"{}").unwrap();
        assert_eq!(files.read(&opened.id).unwrap(), b"{}");
        assert_eq!(std::fs::read(path).unwrap(), b"{}");
    }

    #[test]
    fn atomic_replacement_rejects_old_grants_until_the_user_reopens_the_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("opened.json");
        let replacement = directory.path().join("replacement.json");
        std::fs::write(&path, b"original").unwrap();
        std::fs::write(&replacement, b"replacement").unwrap();
        let mut files = OpenedFiles::default();
        let opened = files.authorize(path.clone()).unwrap();
        std::fs::rename(replacement, &path).unwrap();
        let read_error: HostError = files.read(&opened.id).unwrap_err().into();
        let write_error: HostError = files.write(&opened.id, b"saved").unwrap_err().into();
        assert_eq!(read_error.code, ErrorCode::StaleRevision);
        assert_eq!(write_error.code, ErrorCode::StaleRevision);
        assert_eq!(std::fs::read(&path).unwrap(), b"replacement");
        let reopened = files.authorize(path.clone()).unwrap();
        assert_eq!(files.read(&reopened.id).unwrap(), b"replacement");
        files.write(&reopened.id, b"saved after reopening").unwrap();
        assert_eq!(std::fs::read(path).unwrap(), b"saved after reopening");
    }

    #[cfg(unix)]
    #[test]
    fn replacing_an_opened_path_cannot_grant_access_to_another_file() {
        use std::os::unix::fs::symlink;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("opened.json");
        let other = directory.path().join("private.json");
        std::fs::write(&path, b"opened").unwrap();
        std::fs::write(&other, b"private").unwrap();
        let mut files = OpenedFiles::default();
        let opened = files.authorize(path.clone()).unwrap();
        std::fs::remove_file(&path).unwrap();
        symlink(&other, &path).unwrap();
        let read_error: HostError = files.read(&opened.id).unwrap_err().into();
        let write_error: HostError = files.write(&opened.id, b"saved").unwrap_err().into();
        assert_eq!(read_error.code, ErrorCode::StaleRevision);
        assert_eq!(write_error.code, ErrorCode::StaleRevision);
        assert_eq!(std::fs::read(other).unwrap(), b"private");
    }
}

//! Browser host effects remain in Rust, using Fetch and origin-private files.
use std::{cell::Cell, rc::Rc};

use js_sys::{Function, Promise, Reflect, Uint8Array};
use wasm_bindgen::{closure::Closure, JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    AbortController, File, FileSystemCreateWritableOptions, FileSystemDirectoryHandle,
    FileSystemFileHandle, FileSystemGetDirectoryOptions, FileSystemGetFileOptions,
    FileSystemWritableFileStream, Headers, ReadableStreamDefaultReader, RequestCredentials,
    RequestInit, RequestRedirect, Response,
};

use crate::{CachePartition, CacheStore, HostFuture, HttpClient, HttpRequest};

fn message(error: JsValue) -> String {
    error
        .as_string()
        .or_else(|| Reflect::get(&error, &"message".into()).ok()?.as_string())
        .unwrap_or_else(|| format!("{error:?}"))
}

fn function(target: &JsValue, name: &str) -> Result<Function, String> {
    Reflect::get(target, &name.into())
        .map_err(message)?
        .dyn_into()
        .map_err(|_| format!("Browser API {name} is unavailable"))
}

pub(crate) async fn yield_now() -> Result<(), String> {
    let mut failed = None;
    let promise = Promise::new(&mut |resolve, _reject| {
        let global = js_sys::global();
        if let Err(error) = function(&global, "setTimeout")
            .and_then(|timeout| timeout.call2(&global, &resolve, &0.into()).map_err(message))
        {
            failed = Some(error);
        }
    });
    if let Some(error) = failed {
        return Err(error);
    }
    JsFuture::from(promise).await.map_err(message)?;
    Ok(())
}

fn missing(error: &JsValue) -> bool {
    Reflect::get(error, &"name".into())
        .ok()
        .and_then(|name| name.as_string())
        .is_some_and(|name| name == "NotFoundError")
}

/// Abort both timeouts and dropped acquisition futures, and release the timer.
struct FetchGuard {
    controller: AbortController,
    timeout: JsValue,
    timed_out: Rc<Cell<bool>>,
    _callback: Closure<dyn FnMut()>,
}

impl FetchGuard {
    fn new(timeout_ms: u32) -> Result<Self, String> {
        let controller = AbortController::new().map_err(message)?;
        let timed_out = Rc::new(Cell::new(false));
        let timeout_controller = controller.clone();
        let expired = Rc::clone(&timed_out);
        let callback = Closure::new(move || {
            expired.set(true);
            timeout_controller.abort();
        });
        let global = js_sys::global();
        let timeout = function(&global, "setTimeout")?
            .call2(&global, callback.as_ref(), &timeout_ms.into())
            .map_err(message)?;
        Ok(Self {
            controller,
            timeout,
            timed_out,
            _callback: callback,
        })
    }
}

impl Drop for FetchGuard {
    fn drop(&mut self) {
        self.controller.abort();
        let global = js_sys::global();
        if let Ok(clear) = function(&global, "clearTimeout") {
            let _ = clear.call1(&global, &self.timeout);
        }
    }
}

struct ReaderGuard(ReadableStreamDefaultReader);

impl Drop for ReaderGuard {
    fn drop(&mut self) {
        self.0.release_lock();
    }
}

struct WritableGuard {
    stream: FileSystemWritableFileStream,
    closed: bool,
}

impl Drop for WritableGuard {
    fn drop(&mut self) {
        if !self.closed {
            let aborted = self.stream.abort();
            wasm_bindgen_futures::spawn_local(async move {
                let _ = JsFuture::from(aborted).await;
            });
        }
    }
}

async fn response_bytes(
    response: Response,
    limit: usize,
    progress: Option<crate::HttpProgress>,
) -> Result<Vec<u8>, String> {
    if response
        .headers()
        .get("content-length")
        .map_err(message)?
        .and_then(|length| length.parse::<u64>().ok())
        .is_some_and(|length| length > limit as u64)
    {
        if let Some(body) = response.body() {
            let _ = JsFuture::from(body.cancel()).await;
        }
        return Err("HTTP response exceeds byte limit".into());
    }
    let Some(body) = response.body() else {
        return Ok(Vec::new());
    };
    // getReader() with no options always returns a default reader.
    let reader = ReaderGuard(body.get_reader().unchecked_into());
    let mut bytes = Vec::new();
    loop {
        let next = JsFuture::from(reader.0.read()).await.map_err(message)?;
        if Reflect::get(&next, &"done".into())
            .map_err(message)?
            .as_bool()
            == Some(true)
        {
            break;
        }
        let chunk = Reflect::get(&next, &"value".into())
            .map_err(message)?
            .dyn_into::<Uint8Array>()
            .map_err(|_| "HTTP response contains invalid byte chunks")?;
        let length = chunk.length() as usize;
        if bytes.len().saturating_add(length) > limit {
            let _ = JsFuture::from(reader.0.cancel()).await;
            return Err("HTTP response exceeds byte limit".into());
        }
        let offset = bytes.len();
        bytes.resize(offset + length, 0);
        chunk.copy_to(&mut bytes[offset..]);
        if let Some(progress) = &progress {
            (progress.0)(bytes.len() as u64);
        }
    }
    Ok(bytes)
}

async fn child_directory(
    parent: &FileSystemDirectoryHandle,
    name: &str,
    create: bool,
) -> Result<Option<FileSystemDirectoryHandle>, String> {
    let options = FileSystemGetDirectoryOptions::new();
    options.set_create(create);
    match JsFuture::from(parent.get_directory_handle_with_options(name, &options)).await {
        Ok(directory) => Ok(Some(directory.unchecked_into())),
        Err(error) if !create && missing(&error) => Ok(None),
        Err(error) => Err(message(error)),
    }
}

/// Handles of a directory, read through its async `values()` iterator.
async fn directory_values(directory: &FileSystemDirectoryHandle) -> Result<Vec<JsValue>, String> {
    let iterator = function(directory.as_ref(), "values")?
        .call0(directory.as_ref())
        .map_err(message)?;
    let next = function(&iterator, "next")?;
    let mut values = Vec::new();
    loop {
        let step = JsFuture::from(Promise::resolve(&next.call0(&iterator).map_err(message)?))
            .await
            .map_err(message)?;
        if Reflect::get(&step, &"done".into())
            .map_err(message)?
            .as_bool()
            == Some(true)
        {
            return Ok(values);
        }
        values.push(Reflect::get(&step, &"value".into()).map_err(message)?);
    }
}

fn handle_text(handle: &JsValue, field: &str) -> Option<String> {
    Reflect::get(handle, &field.into()).ok()?.as_string()
}

async fn cache_root(
    store: &CacheStore,
    create: bool,
) -> Result<Option<FileSystemDirectoryHandle>, String> {
    let navigator = Reflect::get(&js_sys::global(), &"navigator".into()).map_err(message)?;
    let storage = Reflect::get(&navigator, &"storage".into()).map_err(message)?;
    let directory = function(&storage, "getDirectory")?
        .call0(&storage)
        .map_err(message)?;
    let root: FileSystemDirectoryHandle = JsFuture::from(Promise::resolve(&directory))
        .await
        .map_err(message)?
        .unchecked_into();
    let mut directory = root;
    for name in std::iter::once("salp").chain(store.namespace.split('/')) {
        let Some(child) = child_directory(&directory, name, create).await? else {
            return Ok(None);
        };
        directory = child;
    }
    Ok(Some(directory))
}

/// Bytes and files of every file below `directory`.
async fn tree_size(directory: FileSystemDirectoryHandle) -> Result<(u64, u64), String> {
    let (mut bytes, mut files) = (0, 0);
    let mut pending = vec![directory];
    while let Some(directory) = pending.pop() {
        for handle in directory_values(&directory).await? {
            match handle_text(&handle, "kind").as_deref() {
                Some("directory") => pending.push(handle.unchecked_into()),
                Some("file") => {
                    let file: FileSystemFileHandle = handle.unchecked_into();
                    if let Ok(file) = JsFuture::from(file.get_file()).await {
                        bytes += file.unchecked_into::<File>().size() as u64;
                        files += 1;
                    }
                }
                _ => {}
            }
        }
    }
    Ok((bytes, files))
}

async fn cache_directory(
    store: &CacheStore,
    create: bool,
) -> Result<Option<FileSystemDirectoryHandle>, String> {
    let Some(root) = cache_root(store, create).await? else {
        return Ok(None);
    };
    match &store.partition {
        Some(partition) => child_directory(&root, partition, create).await,
        None => Ok(Some(root)),
    }
}

impl HttpClient {
    pub fn get(&self, request: HttpRequest) -> HostFuture<'static, Vec<u8>> {
        Box::pin(async move {
            let HttpRequest {
                url,
                accept,
                max_bytes,
                timeout,
                follow_redirects,
                progress,
            } = request;
            let guard = FetchGuard::new(u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX))?;
            let options = RequestInit::new();
            options.set_credentials(RequestCredentials::Omit);
            options.set_redirect(if follow_redirects {
                RequestRedirect::Follow
            } else {
                RequestRedirect::Error
            });
            options.set_signal(Some(&guard.controller.signal()));
            let headers = Headers::new().map_err(message)?;
            if let Some(accept) = accept {
                headers.set("Accept", &accept).map_err(message)?;
            }
            options.set_headers_headers(&headers);
            let result = async {
                let global = js_sys::global();
                let promise = function(&global, "fetch")?
                    .call2(&global, &JsValue::from_str(&url), options.as_ref())
                    .map_err(message)?;
                let response: Response = JsFuture::from(Promise::resolve(&promise))
                    .await
                    .map_err(message)?
                    .unchecked_into();
                if !response.ok() {
                    return Err(crate::http_status_error(response.status(), &url));
                }
                response_bytes(response, max_bytes, progress).await
            }
            .await;
            if guard.timed_out.get() {
                Err(format!(
                    "HTTP request timed out after {} seconds",
                    timeout.as_secs()
                ))
            } else {
                result
            }
        })
    }
}

impl CacheStore {
    async fn entry(&self, key: &str) -> Result<Option<FileSystemFileHandle>, String> {
        let Some(directory) = cache_directory(self, false).await? else {
            return Ok(None);
        };
        let options = FileSystemGetFileOptions::new();
        options.set_create(false);
        let handle: FileSystemFileHandle = match JsFuture::from(
            directory.get_file_handle_with_options(&Self::file_name(key), &options),
        )
        .await
        {
            Ok(handle) => handle.unchecked_into(),
            Err(error) if missing(&error) => return Ok(None),
            Err(error) => return Err(message(error)),
        };
        Ok(Some(handle))
    }

    /// Check for an entry without loading its contents.
    pub fn contains<'a>(&'a self, key: &'a str) -> HostFuture<'a, bool> {
        Box::pin(async move { Ok(self.entry(key).await?.is_some()) })
    }

    pub fn read<'a>(&'a self, key: &'a str) -> HostFuture<'a, Option<Vec<u8>>> {
        Box::pin(async move {
            let Some(handle) = self.entry(key).await? else {
                return Ok(None);
            };
            let file: File = JsFuture::from(handle.get_file())
                .await
                .map_err(message)?
                .unchecked_into();
            if file.size() > self.max_bytes as f64 {
                return Err("Cache entry exceeds byte limit".into());
            }
            let bytes =
                Uint8Array::new(&JsFuture::from(file.array_buffer()).await.map_err(message)?);
            if bytes.length() as usize > self.max_bytes {
                return Err("Cache entry exceeds byte limit".into());
            }
            Ok(Some(bytes.to_vec()))
        })
    }

    pub fn write<'a>(&'a self, key: &'a str, bytes: &'a [u8]) -> HostFuture<'a, ()> {
        Box::pin(async move {
            if bytes.len() > self.max_bytes {
                return Err("Cache entry exceeds byte limit".into());
            }
            let directory = cache_directory(self, true)
                .await?
                .ok_or("Browser cache directory is unavailable")?;
            let options = FileSystemGetFileOptions::new();
            options.set_create(true);
            let handle: FileSystemFileHandle = JsFuture::from(
                directory.get_file_handle_with_options(&Self::file_name(key), &options),
            )
            .await
            .map_err(message)?
            .unchecked_into();
            let options = FileSystemCreateWritableOptions::new();
            options.set_keep_existing_data(false);
            let writable: FileSystemWritableFileStream =
                JsFuture::from(handle.create_writable_with_options(&options))
                    .await
                    .map_err(message)?
                    .unchecked_into();
            let mut writable = WritableGuard {
                stream: writable,
                closed: false,
            };
            let result = async {
                let bytes = Uint8Array::from(bytes);
                JsFuture::from(
                    writable
                        .stream
                        .write_with_buffer_source(&bytes)
                        .map_err(message)?,
                )
                .await
                .map_err(message)?;
                JsFuture::from(writable.stream.close())
                    .await
                    .map_err(message)?;
                Ok(())
            }
            .await;
            writable.closed = result.is_ok();
            result
        })
    }

    /// Partitions of this namespace with their entry counts and sizes, by name.
    pub fn partitions(&self) -> HostFuture<'_, Vec<CachePartition>> {
        Box::pin(async move {
            let Some(root) = cache_root(self, false).await? else {
                return Ok(Vec::new());
            };
            let mut partitions = Vec::new();
            for handle in directory_values(&root).await? {
                let Some(name) = handle_text(&handle, "name") else {
                    continue;
                };
                if handle_text(&handle, "kind").as_deref() != Some("directory")
                    || !crate::valid_partition_name(&name)
                {
                    continue;
                }
                let (bytes, entries) = tree_size(handle.unchecked_into()).await?;
                partitions.push(CachePartition {
                    name,
                    bytes,
                    entries,
                });
                if partitions.len() == crate::MAX_LISTED_PARTITIONS {
                    break;
                }
            }
            partitions.sort_by(|a, b| a.name.cmp(&b.name));
            Ok(partitions)
        })
    }

    /// Bytes and files of the whole area, every partition included.
    pub fn size(&self) -> HostFuture<'_, (u64, u64)> {
        Box::pin(async move {
            match cache_root(self, false).await? {
                Some(root) => tree_size(root).await,
                None => Ok((0, 0)),
            }
        })
    }

    /// Remove the whole area.
    pub fn remove_all(&self) -> HostFuture<'_, ()> {
        Box::pin(async move {
            let Some(root) = cache_root(self, false).await? else {
                return Ok(());
            };
            for handle in directory_values(&root).await? {
                let Some(name) = handle_text(&handle, "name") else {
                    continue;
                };
                let options = js_sys::Object::new();
                Reflect::set(&options, &"recursive".into(), &JsValue::TRUE).map_err(message)?;
                let removed = function(root.as_ref(), "removeEntry")?
                    .call2(root.as_ref(), &JsValue::from_str(&name), &options)
                    .map_err(message)?;
                match JsFuture::from(Promise::resolve(&removed)).await {
                    Ok(_) => {}
                    Err(error) if missing(&error) => {}
                    Err(error) => return Err(message(error)),
                }
            }
            Ok(())
        })
    }

    /// Remove one partition and every entry in it.
    pub fn remove_partition<'a>(&'a self, name: &'a str) -> HostFuture<'a, ()> {
        Box::pin(async move {
            if !crate::valid_partition_name(name) {
                return Err(format!("`{name}` is not a cache partition name"));
            }
            let Some(root) = cache_root(self, false).await? else {
                return Ok(());
            };
            let options = js_sys::Object::new();
            Reflect::set(&options, &"recursive".into(), &JsValue::TRUE).map_err(message)?;
            let removed = function(root.as_ref(), "removeEntry")?
                .call2(root.as_ref(), &JsValue::from_str(name), &options)
                .map_err(message)?;
            match JsFuture::from(Promise::resolve(&removed)).await {
                Ok(_) => Ok(()),
                Err(error) if missing(&error) => Ok(()),
                Err(error) => Err(message(error)),
            }
        })
    }
}

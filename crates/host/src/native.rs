use crate::{CachePartition, CacheStore, HostFuture, HttpClient, HttpRequest};
use std::{
    future::Future,
    io::{Read, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, OnceLock,
    },
    task::{Context, Poll, Wake, Waker},
    time::Instant,
};

/// Publish a complete file in one rename. Each writer owns its staging file
/// from exclusive creation until publication or cleanup.
pub fn write_atomic(destination: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let temporary = destination.with_extension(format!(
        "{}.{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    let result = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    let result = result.and_then(|()| std::fs::rename(&temporary, destination));
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}

/// Await host effects without constructing or entering an async runtime.
/// A wake token is retained even when a future wakes before this thread parks.
pub fn block_on<T>(future: impl Future<Output = T>) -> T {
    struct ThreadWake(std::thread::Thread);
    impl Wake for ThreadWake {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
        fn wake_by_ref(self: &Arc<Self>) {
            self.0.unpark();
        }
    }
    let waker = Waker::from(Arc::new(ThreadWake(std::thread::current())));
    let mut context = Context::from_waker(&waker);
    let mut future = std::pin::pin!(future);
    loop {
        match future.as_mut().poll(&mut context) {
            Poll::Ready(value) => return value,
            Poll::Pending => std::thread::park(),
        }
    }
}

/// Blocking IO runs independently of the caller's executor.
pub fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> HostFuture<'static, T> {
    let (send, receive) = futures_channel::oneshot::channel();
    let spawned = std::thread::Builder::new()
        .name("salp-host-io".into())
        .spawn(move || {
            let _ = send.send(work());
        });
    Box::pin(async move {
        spawned.map_err(|error| error.to_string())?;
        receive
            .await
            .map_err(|_| "Host IO worker stopped".to_owned())?
    })
}

/// TLS settings for every ureq agent. ureq is built without a crypto provider of
/// its own, so an agent without these settings panics on its first HTTPS request.
#[expect(
    deprecated,
    reason = "ring has no post-quantum key exchange; these agents only fetch public files, and aws-lc is slow to build"
)]
pub fn tls_config() -> ureq::tls::TlsConfig {
    ureq::tls::TlsConfig::builder()
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .build()
}

/// The response at the end of the redirects from `url`, of which there may be `max`.
/// `get` requests one URL and must not follow redirects itself: ureq panics if the
/// server closes the connection within the chunked body of one.
pub fn follow_redirects(
    url: &str,
    max: usize,
    mut get: impl FnMut(&str) -> Result<ureq::http::Response<ureq::Body>, ureq::Error>,
) -> Result<ureq::http::Response<ureq::Body>, String> {
    let mut url = url.to_owned();
    for _ in 0..=max {
        let response = get(&url).map_err(|error| error.to_string())?;
        let location = response
            .headers()
            .get("location")
            .filter(|_| response.status().is_redirection());
        let Some(location) = location else {
            return Ok(response);
        };
        let target = location.to_str().map_err(|error| error.to_string())?;
        url = url::Url::parse(&url)
            .and_then(|base| base.join(target))
            .map_err(|error| format!("Invalid redirect to `{target}`: {error}"))?
            .into();
    }
    Err("too many redirects".into())
}

impl HttpClient {
    pub fn get(&self, request: HttpRequest) -> HostFuture<'static, Vec<u8>> {
        let user_agent = self.user_agent.clone();
        blocking(move || {
            static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
            let agent = AGENT.get_or_init(|| {
                ureq::Agent::config_builder()
                    .tls_config(tls_config())
                    .build()
                    .into()
            });
            let started = Instant::now();
            let get = |url: &str| {
                let mut get = agent
                    .get(url)
                    .config()
                    .timeout_global(Some(request.timeout.saturating_sub(started.elapsed())))
                    .max_redirects(0)
                    .http_status_as_error(false)
                    .build()
                    .header("User-Agent", &user_agent);
                if let Some(accept) = &request.accept {
                    get = get.header("Accept", accept);
                }
                get.call()
            };
            let mut response = if request.follow_redirects {
                follow_redirects(&request.url, 10, get)?
            } else {
                get(&request.url).map_err(|error| error.to_string())?
            };
            if !response.status().is_success() {
                return Err(crate::http_status_error(
                    response.status().as_u16(),
                    &request.url,
                ));
            }
            if response
                .headers()
                .get("content-length")
                .and_then(|size| size.to_str().ok())
                .and_then(|size| size.parse::<u64>().ok())
                .is_some_and(|size| size > request.max_bytes as u64)
            {
                return Err("HTTP response exceeds byte limit".into());
            }
            let mut reader = response.body_mut().as_reader();
            let mut bytes = Vec::new();
            let mut chunk = [0; 64 * 1024];
            loop {
                let count = reader.read(&mut chunk).map_err(|error| error.to_string())?;
                if count == 0 {
                    break;
                }
                if bytes.len().saturating_add(count) > request.max_bytes {
                    return Err("HTTP response exceeds byte limit".into());
                }
                bytes.extend_from_slice(&chunk[..count]);
                if let Some(progress) = &request.progress {
                    (progress.0)(bytes.len() as u64);
                }
            }
            Ok(bytes)
        })
    }
}

impl CacheStore {
    fn directory(&self) -> Result<PathBuf, String> {
        let root = self.root_directory()?;
        Ok(match &self.partition {
            Some(partition) => root.join(partition),
            None => root,
        })
    }

    fn root_directory(&self) -> Result<PathBuf, String> {
        Ok(match &self.native_root {
            Some(path) => path.clone(),
            None => crate::paths::device_dir(self.namespace),
        })
    }

    /// Check for an entry without loading its contents.
    pub fn contains(&self, key: &str) -> HostFuture<'static, bool> {
        let path = self
            .directory()
            .map(|directory| directory.join(Self::file_name(key)));
        blocking(move || match std::fs::metadata(path?) {
            Ok(metadata) => Ok(metadata.is_file()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.to_string()),
        })
    }

    pub fn read(&self, key: &str) -> HostFuture<'static, Option<Vec<u8>>> {
        let path = self
            .directory()
            .map(|directory| directory.join(Self::file_name(key)));
        let limit = self.max_bytes;
        blocking(move || {
            let file = match std::fs::File::open(path?) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error.to_string()),
            };
            let mut bytes = Vec::new();
            file.take(limit as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|error| error.to_string())?;
            if bytes.len() > limit {
                return Err("Cache entry exceeds byte limit".into());
            }
            Ok(Some(bytes))
        })
    }

    pub fn write(&self, key: &str, bytes: &[u8]) -> HostFuture<'static, ()> {
        let directory = self.directory();
        let name = Self::file_name(key);
        let limit = self.max_bytes;
        let bytes = bytes.to_vec();
        blocking(move || {
            if bytes.len() > limit {
                return Err("Cache entry exceeds byte limit".into());
            }
            let directory = directory?;
            std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
            let destination = directory.join(name);
            write_atomic(&destination, &bytes).map_err(|error| error.to_string())
        })
    }

    /// Partitions of this namespace with their entry counts and sizes, by name.
    pub fn partitions(&self) -> HostFuture<'static, Vec<CachePartition>> {
        let root = self.root_directory();
        blocking(move || {
            let root = root?;
            let entries = match std::fs::read_dir(&root) {
                Ok(entries) => entries,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
                Err(error) => return Err(error.to_string()),
            };
            let mut partitions = Vec::new();
            for entry in entries.flatten() {
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if !crate::valid_partition_name(&name)
                    || !entry.file_type().is_ok_and(|kind| kind.is_dir())
                {
                    continue;
                }
                let (bytes, count) = tree_size(&entry.path());
                partitions.push(CachePartition {
                    name,
                    bytes,
                    entries: count,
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
    pub fn size(&self) -> HostFuture<'static, (u64, u64)> {
        let root = self.root_directory();
        blocking(move || Ok(tree_size(&root?)))
    }

    /// Remove the whole area.
    pub fn remove_all(&self) -> HostFuture<'static, ()> {
        let root = self.root_directory();
        blocking(move || match std::fs::remove_dir_all(root?) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        })
    }

    /// Remove one partition. It is renamed aside first, so concurrent readers
    /// miss cleanly and in-flight writes fail instead of landing in a half-removed folder.
    pub fn remove_partition(&self, name: &str) -> HostFuture<'static, ()> {
        let valid = crate::valid_partition_name(name);
        let name = name.to_owned();
        let root = self.root_directory();
        blocking(move || {
            if !valid {
                return Err(format!("`{name}` is not a cache partition name"));
            }
            let root = root?;
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let removed = root.join(format!(
                ".removed_{name}_{}_{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match std::fs::rename(root.join(&name), &removed) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(error.to_string()),
            }
            std::fs::remove_dir_all(&removed).map_err(|error| error.to_string())
        })
    }
}

/// Bytes and file count of every regular file below `directory`, without
/// following links. Unreadable entries count as empty; a missing directory is
/// `(0, 0)`. Blocking: call it from a blocking task.
pub fn tree_size(directory: &std::path::Path) -> (u64, u64) {
    let (mut bytes, mut files) = (0, 0);
    let mut pending = vec![directory.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory)
            .into_iter()
            .flatten()
            .flatten()
        {
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => pending.push(entry.path()),
                Ok(kind) if kind.is_file() => {
                    bytes += entry.metadata().map_or(0, |metadata| metadata.len());
                    files += 1;
                }
                _ => {}
            }
        }
    }
    (bytes, files)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Without a crypto provider the request panics before it sends anything.
    #[test]
    fn https_requests_start_a_tls_handshake() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("https://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut record = [0; 1];
            stream.read_exact(&mut record).unwrap();
            record[0]
        });
        block_on(HttpClient::default().get(HttpRequest::get(url))).unwrap_err();
        const HANDSHAKE_RECORD: u8 = 22;
        assert_eq!(server.join().unwrap(), HANDSHAKE_RECORD);
    }

    #[test]
    fn streamed_http_reads_report_progress_and_enforce_the_byte_limit() {
        fn endpoint() -> String {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 4096];
                // Drain the request; its length does not matter to the reply.
                let _drained = stream.read(&mut request).unwrap();
                // No Content-Length: the streaming bound must enforce the cap.
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nabcdef")
                    .unwrap();
            });
            url
        }
        let progress = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = Arc::clone(&progress);
        let mut request = HttpRequest::get(endpoint());
        request.progress = Some(crate::HttpProgress(Arc::new(move |bytes| {
            observed.lock().unwrap().push(bytes)
        })));
        let client = HttpClient::default();
        assert_eq!(block_on(client.get(request)).unwrap(), b"abcdef");
        assert_eq!(progress.lock().unwrap().last(), Some(&6));
        let mut request = HttpRequest::get(endpoint());
        request.max_bytes = 4;
        assert!(block_on(client.get(request))
            .unwrap_err()
            .contains("byte limit"));
    }

    #[test]
    fn redirects_whose_chunked_body_is_cut_off_do_not_panic() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 4096];
                let length = stream.read(&mut request).unwrap();
                let reply = if request[..length].starts_with(b"GET /target") {
                    "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndone"
                        .to_owned()
                } else {
                    // The empty line behind the last chunk is missing.
                    let location = if request.starts_with(b"GET /a/b") {
                        "../target"
                    } else {
                        "/a/b"
                    };
                    format!("HTTP/1.1 302 Found\r\nLocation: {location}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n")
                };
                stream.write_all(reply.as_bytes()).unwrap();
            }
        });
        let bytes = block_on(HttpClient::default().get(HttpRequest::get(url)));
        assert_eq!(bytes.unwrap(), b"done");
    }

    fn store(root: &std::path::Path) -> CacheStore {
        CacheStore::new("test", 64).with_native_root(root)
    }

    #[test]
    fn partitions_are_listed_sized_and_removed() {
        let root = tempfile::tempdir().unwrap();
        let store = store(root.path());
        let first = store.partition("stable_1.0.0").unwrap();
        let second = store.partition("preview_2.0.0").unwrap();
        block_on(first.write("a", b"abc")).unwrap();
        block_on(first.write("b", b"de")).unwrap();
        block_on(second.write("a", b"x")).unwrap();
        block_on(store.write("loose", b"ignored")).unwrap();
        assert_eq!(
            block_on(first.read("a")).unwrap().as_deref(),
            Some(&b"abc"[..])
        );
        assert_eq!(
            block_on(second.read("a")).unwrap().as_deref(),
            Some(&b"x"[..])
        );
        assert_eq!(
            block_on(store.partitions()).unwrap(),
            vec![
                CachePartition {
                    name: "preview_2.0.0".into(),
                    bytes: 1,
                    entries: 1
                },
                CachePartition {
                    name: "stable_1.0.0".into(),
                    bytes: 5,
                    entries: 2
                },
            ]
        );
        block_on(store.remove_partition("stable_1.0.0")).unwrap();
        block_on(store.remove_partition("stable_1.0.0")).unwrap();
        assert_eq!(block_on(first.read("a")).unwrap(), None);
        assert_eq!(
            block_on(store.read("loose")).unwrap().as_deref(),
            Some(&b"ignored"[..])
        );
        let names: Vec<_> = block_on(store.partitions())
            .unwrap()
            .into_iter()
            .map(|partition| partition.name)
            .collect();
        assert_eq!(names, ["preview_2.0.0"]);
        assert!(std::fs::read_dir(root.path())
            .unwrap()
            .flatten()
            .all(|entry| !entry.file_name().to_string_lossy().starts_with(".removed")));
    }

    #[test]
    fn partition_names_cannot_escape_the_namespace() {
        let root = tempfile::tempdir().unwrap();
        let store = store(root.path());
        for name in [
            "",
            "..",
            "../x",
            "a/b",
            ".hidden",
            "a..b",
            "a\\b",
            &"x".repeat(97),
        ] {
            assert!(store.partition(name).is_err(), "{name}");
            assert!(block_on(store.remove_partition(name)).is_err(), "{name}");
        }
        assert!(block_on(store.partitions()).unwrap().is_empty());
        assert!(block_on(store.write("big", &[0; 65])).is_err());
    }
}

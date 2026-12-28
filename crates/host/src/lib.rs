//! Platform effects shared by domain hosts. No project, protocol or engine dependencies.
use std::{future::Future, pin::Pin, time::Duration};

#[cfg(target_arch = "wasm32")]
mod browser;
#[cfg(not(target_arch = "wasm32"))]
mod native;
#[cfg(not(target_arch = "wasm32"))]
mod paths;
#[cfg(not(target_arch = "wasm32"))]
pub use native::{block_on, blocking, follow_redirects, tls_config, tree_size, write_atomic};

/// Let browser UI and progress requests run between CPU-bound archive batches.
pub async fn yield_now() -> Result<(), String> {
    #[cfg(target_arch = "wasm32")]
    browser::yield_now().await?;
    Ok(())
}
#[cfg(not(target_arch = "wasm32"))]
pub use paths::{data_root, device_dir, durable_device_dir, project_key};

#[cfg(not(target_arch = "wasm32"))]
pub type HostFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;
#[cfg(target_arch = "wasm32")]
pub type HostFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + 'a>>;

/// A request's policy travels with it, including on native and browser hosts.
#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub progress: Option<HttpProgress>,
    pub url: String,
    pub accept: Option<String>,
    pub max_bytes: usize,
    pub timeout: Duration,
    pub follow_redirects: bool,
}

#[derive(Clone)]
pub struct HttpProgress(pub std::sync::Arc<dyn Fn(u64) + Send + Sync>);
impl std::fmt::Debug for HttpProgress {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("HttpProgress")
    }
}

impl HttpRequest {
    pub fn get(url: impl Into<String>) -> Self {
        Self {
            progress: None,
            url: url.into(),
            accept: None,
            max_bytes: 16 * 1024 * 1024,
            timeout: Duration::from_secs(25),
            follow_redirects: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct HttpClient {
    #[cfg(not(target_arch = "wasm32"))]
    user_agent: String,
}

impl Default for HttpClient {
    fn default() -> Self {
        Self::new(concat!("salp/", env!("CARGO_PKG_VERSION")))
    }
}

impl HttpClient {
    pub fn new(user_agent: impl Into<String>) -> Self {
        let user_agent = user_agent.into();
        #[cfg(target_arch = "wasm32")]
        let _ = user_agent; // Browsers supply this forbidden request header.
        Self {
            #[cfg(not(target_arch = "wasm32"))]
            user_agent,
        }
    }
}

/// Error text for an unsuccessful HTTP status, shared by native and browser
/// hosts so callers can recognise the status with [`http_error_status`].
pub fn http_status_error(status: u16, url: &str) -> String {
    format!("HTTP {status}: {url}")
}

/// The HTTP status of an error produced by [`http_status_error`].
pub fn http_error_status(error: &str) -> Option<u16> {
    let status = error.strip_prefix("HTTP ")?.split_once(':')?.0;
    (status.len() == 3).then(|| status.parse().ok()).flatten()
}

/// Bounded, content-keyed storage in one device storage area. Domains choose
/// the cache policy; the area's path comes from `salp_protocol::StorageArea`.
///
/// Native entries live in `<data_root>/<area>` ([`device_dir`]); browser
/// entries in the origin-private `salp/<area>` directory. Entry files are
/// named by the lowercase hex SHA-256 of their key.
///
/// Entries may be grouped into named partitions, one directory each, so a
/// settings page can size and remove a group without a shared manifest.
#[derive(Debug, Clone)]
pub struct CacheStore {
    namespace: &'static str,
    max_bytes: usize,
    partition: Option<String>,
    #[cfg(not(target_arch = "wasm32"))]
    native_root: Option<std::path::PathBuf>,
}

/// One partition's footprint, as listed by [`CacheStore::partitions`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachePartition {
    pub name: String,
    pub bytes: u64,
    pub entries: u64,
}

/// Longest partition name; names also start with an ASCII letter or digit.
pub const MAX_PARTITION_NAME: usize = 96;

/// Most partitions an inventory reports, so a corrupted cache stays cheap to list.
pub const MAX_LISTED_PARTITIONS: usize = 512;

/// Partition names are single snake_case path segments that cannot address
/// anything else: lowercase letters, digits, `_`, and `.` between version parts.
pub fn valid_partition_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_PARTITION_NAME
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'.'))
        && !name.ends_with('.')
        && !name.contains("..")
}

/// A device area path: `/`-separated snake_case folder names.
pub fn valid_area_path(path: &str) -> bool {
    !path.is_empty()
        && path.split('/').all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
        })
}

impl CacheStore {
    /// A store in the device area at `namespace`, such as `cache/vanilla`:
    /// `/`-separated snake_case folder names.
    pub fn new(namespace: &'static str, max_bytes: usize) -> Self {
        assert!(
            valid_area_path(namespace),
            "cache namespace must be a snake_case area path"
        );
        Self {
            namespace,
            max_bytes,
            partition: None,
            #[cfg(not(target_arch = "wasm32"))]
            native_root: None,
        }
    }

    /// Keep this store's entries in an explicit native directory.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn with_native_root(mut self, root: impl Into<std::path::PathBuf>) -> Self {
        self.native_root = Some(root.into());
        self
    }

    /// The same store scoped to one named partition.
    pub fn partition(&self, name: &str) -> Result<Self, String> {
        if !valid_partition_name(name) {
            return Err(format!("`{name}` is not a cache partition name"));
        }
        let mut store = self.clone();
        store.partition = Some(name.to_owned());
        Ok(store)
    }

    pub fn namespace(&self) -> &'static str {
        self.namespace
    }

    pub fn partition_name(&self) -> Option<&str> {
        self.partition.as_deref()
    }

    fn file_name(key: &str) -> String {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(key.as_bytes());
        let mut name = String::with_capacity(digest.len() * 2 + ".cache".len());
        for byte in digest {
            name.push_str(&format!("{byte:02x}"));
        }
        name.push_str(".cache");
        name
    }
}

/// Host wall clock for cache ages; domains decide how to use timestamps.
pub fn now_millis() -> u64 {
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |duration| {
                u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
            })
    }
    #[cfg(target_arch = "wasm32")]
    {
        js_sys::Date::now() as u64
    }
}

/// `text` percent-encoded for a URL path segment or a header's `filename*` (RFC 5987).
pub fn percent_encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => {
                (byte as char).to_string()
            }
            byte => format!("%{byte:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn trailing_dots_cannot_alias_an_existing_partition() {
        let store = super::CacheStore::new("cache/test", 1024);
        assert!(store.partition("stable").is_ok());
        assert!(store.partition("stable.").is_err());
    }

    #[test]
    fn names_are_snake_case() {
        assert!(super::valid_area_path("cache/script_types"));
        assert!(!super::valid_area_path("cache/script-types"));
        assert!(!super::valid_area_path("cache//x"));
        assert!(!super::valid_area_path("../x"));
        assert!(super::valid_partition_name("stable_1.21.90"));
        assert!(!super::valid_partition_name("stable-1.21.90"));
        assert!(!super::valid_partition_name("Stable"));
        let name = super::CacheStore::file_name("key");
        assert_eq!(name.len(), 64 + ".cache".len());
        let hash = name.strip_suffix(".cache").unwrap();
        assert!(hash
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)));
    }

    #[test]
    fn http_status_errors_round_trip() {
        let error = super::http_status_error(404, "https://registry.npmjs.org/a");
        assert_eq!(super::http_error_status(&error), Some(404));
        assert_eq!(
            super::http_error_status("HTTP response exceeds byte limit"),
            None
        );
        assert_eq!(super::http_error_status("offline"), None);
    }
}

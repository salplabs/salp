//! Adapt acquisition policy to the platform effects shared with the service.
use super::{AcquisitionFuture, TypeAcquisitionHost};
use salp_host::{CacheStore, HttpClient, HttpRequest};
use std::time::Duration;

pub(super) struct DefaultHost {
    http: HttpClient,
    cache: CacheStore,
}

impl Default for DefaultHost {
    fn default() -> Self {
        Self {
            http: HttpClient::default(),
            cache: CacheStore::new(
                super::SCRIPT_TYPES_CACHE,
                super::MAX_METADATA + super::METADATA_HEADER_LEN,
            ),
        }
    }
}

impl TypeAcquisitionHost for DefaultHost {
    fn fetch_bytes<'a>(
        &'a self,
        url: &'a str,
        accept: &'a str,
        max_bytes: usize,
    ) -> AcquisitionFuture<'a, Vec<u8>> {
        if !super::archive::registry_url(url) {
            return Box::pin(async {
                Err("Only HTTPS registry.npmjs.org URLs are permitted".into())
            });
        }
        let mut request = HttpRequest::get(url);
        request.accept = Some(accept.to_owned());
        request.max_bytes = max_bytes;
        request.timeout = Duration::from_secs(10);
        request.follow_redirects = false;
        self.http.get(request)
    }

    fn read_cache<'a>(
        &'a self,
        partition: &'a str,
        key: &'a str,
    ) -> AcquisitionFuture<'a, Option<Vec<u8>>> {
        match self.cache.partition(partition) {
            Ok(store) => Box::pin(async move { store.read(key).await }),
            Err(error) => Box::pin(async move { Err(error) }),
        }
    }
    fn write_cache<'a>(
        &'a self,
        partition: &'a str,
        key: &'a str,
        bytes: &'a [u8],
    ) -> AcquisitionFuture<'a, ()> {
        match self.cache.partition(partition) {
            Ok(store) => Box::pin(async move { store.write(key, bytes).await }),
            Err(error) => Box::pin(async move { Err(error) }),
        }
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[tokio::test]
async fn acquisition_regression_caches_the_largest_accepted_metadata() {
    use super::{CachedMetadata, MAX_METADATA, NPM_PARTITION};
    let temp = tempfile::tempdir().unwrap();
    let mut host = DefaultHost::default();
    host.cache = host.cache.with_native_root(temp.path());
    let mut source = br#"{"name":"demo","versions":{}}"#.to_vec();
    source.resize(MAX_METADATA, b' ');
    let bytes = CachedMetadata::encode(1, &source);
    host.write_cache(NPM_PARTITION, "metadata", &bytes)
        .await
        .unwrap();
    let cached = host
        .read_cache(NPM_PARTITION, "metadata")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cached.len(), bytes.len());
    assert!(CachedMetadata::decode(&cached).is_some());
}

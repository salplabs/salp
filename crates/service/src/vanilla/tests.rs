use super::*;
use crate::host::{BoxFuture, HostFs, ProjectAdmit};
use salp_bedrock::Layers;
use salp_protocol::{VanillaInstallRequest, VanillaPathRequest};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use zip::write::SimpleFileOptions;

const SHA: &str = "15701fa9c13923f12662984c32c124327e40e3d3";
const OTHER: &str = "430142679bb7daf3160671f06ab32ea433be1e1d";
const VERSION: &str = "1.26.60.5";
const BEE: &str = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"minecraft:bee"},"components":{}}}"#;
const CLIENT: &str = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"minecraft:bee","textures":{"default":"textures/entity/bee/bee"},"geometry":{"default":"geometry.bee"}}}}"#;
const GEOMETRY: &str = r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.bee","texture_width":64,"texture_height":64},"bones":[]}]}"#;

fn files() -> Vec<(&'static str, &'static [u8])> {
    vec![
        ("behavior_pack/manifest.json", b"{}"),
        ("resource_pack/manifest.json", b"{}"),
        ("resource_pack/blocks.json", b"{}"),
        (
            "resource_pack/textures/terrain_texture.json",
            b"{\"texture_data\":{}}",
        ),
        ("behavior_pack/entities/bee.json", BEE.as_bytes()),
        ("resource_pack/entity/bee.entity.json", CLIENT.as_bytes()),
        (
            "resource_pack/models/entity/bee.geo.json",
            GEOMETRY.as_bytes(),
        ),
        ("resource_pack/textures/entity/bee/bee.png", b"PNGDATA"),
        ("resource_pack/textures/entity/pig/pig.png", b"PIG"),
        (
            "resource_pack/texts/en_US.lang",
            b"entity.bee.name=Bee\t# mob\n",
        ),
    ]
}

fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (path, bytes) in files {
        writer
            .start_file(*path, SimpleFileOptions::default())
            .unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn source(bytes: &[u8]) -> Source {
    Source {
        version: stable(SHA),
        asset_id: 123,
        size: bytes.len() as u64,
        sha256: sha256(bytes),
        url: samples::release_download_url(MinecraftEdition::Stable, VERSION),
    }
}

fn release(bytes: &[u8]) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "tag_name": format!("v{VERSION}"), "draft": false,
        "assets": [{
            "name": format!("bedrock-samples-v{VERSION}-min.zip"), "id": 99
        }, {
            "name": format!("bedrock-samples-v{VERSION}-full.zip"),
            "id": 123, "state": "uploaded", "size": bytes.len(),
            "digest": format!("sha256:{}", sha256(bytes)),
            "browser_download_url": samples::release_download_url(MinecraftEdition::Stable, VERSION)
        }]
    }))
    .unwrap()
}

fn routes(bytes: Vec<u8>) -> Vec<(String, Vec<u8>)> {
    vec![
        (
            samples::tag_ref_url(&format!("v{VERSION}")),
            format!(
                r#"{{"ref":"refs/tags/v{VERSION}","object":{{"sha":"{SHA}","type":"commit"}}}}"#
            )
            .into_bytes(),
        ),
        (
            samples::release_url(MinecraftEdition::Stable, VERSION),
            release(&bytes),
        ),
        (
            samples::release_download_url(MinecraftEdition::Stable, VERSION),
            bytes,
        ),
    ]
}

struct Canned {
    routes: Mutex<Vec<(String, Vec<u8>)>>,
    requested: Mutex<Vec<String>>,
    policies: Mutex<Vec<salp_host::HttpRequest>>,
    offline: AtomicBool,
    cors: AtomicBool,
}

impl HttpClient for Canned {
    fn get_bytes(&self, url: &str) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
        lock(&self.requested).push(url.to_owned());
        let body = (!self.offline.load(Ordering::SeqCst))
            .then(|| {
                lock(&self.routes)
                    .iter()
                    .find(|(route, _)| route == url)
                    .map(|(_, body)| body.clone())
            })
            .flatten();
        let url = url.to_owned();
        Box::pin(async move { body.ok_or_else(|| not_found(format!("404 {url}"))) })
    }

    fn fetch(
        &self,
        request: salp_host::HttpRequest,
    ) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
        lock(&self.policies).push(request.clone());
        self.get_bytes(&request.url)
    }

    fn requires_cors(&self) -> bool {
        self.cors.load(Ordering::SeqCst)
    }
}

struct NetHost {
    inner: crate::test_support::MemHost,
    http: Canned,
}
impl ProjectAdmit for NetHost {
    fn admit_project(&self, root: &str) -> Result<crate::host::AdmittedProject, HostError> {
        self.inner.admit_project(root)
    }
}
impl HostFs for NetHost {}
impl Host for NetHost {
    fn now_millis(&self) -> u64 {
        1_000
    }
    fn http(&self) -> Option<&dyn HttpClient> {
        Some(&self.http)
    }
    fn config(&self) -> &crate::HostConfig {
        self.inner.config()
    }
    fn emit(&self, event: salp_protocol::Event) {
        self.inner.emit(event)
    }
}
impl NetHost {
    fn new(bytes: Vec<u8>) -> Self {
        Self {
            inner: crate::test_support::MemHost::new(&[]),
            http: Canned {
                routes: Mutex::new(routes(bytes)),
                requested: Mutex::default(),
                policies: Mutex::default(),
                offline: AtomicBool::new(false),
                cors: AtomicBool::new(false),
            },
        }
    }
    fn requests(&self) -> Vec<String> {
        lock(&self.http.requested).clone()
    }
    fn calls(&self) -> usize {
        lock(&self.http.requested).len()
    }
    fn downloads(&self) -> usize {
        self.requests()
            .iter()
            .filter(|url| **url == samples::release_download_url(MinecraftEdition::Stable, VERSION))
            .count()
    }
}

fn state(root: &std::path::Path) -> VanillaState {
    VanillaState::with_store(CacheStore::new("vanilla", ENTRY_LIMIT).with_native_root(root))
}
fn run<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(future)
}
fn stable(revision: &str) -> VanillaVersion {
    VanillaVersion {
        edition: MinecraftEdition::Stable,
        version: VERSION.into(),
        revision: revision.into(),
    }
}
fn latest() -> VanillaRequest {
    VanillaRequest::Download(VanillaCatalogRequest {
        edition: Some(MinecraftEdition::Stable),
        version: Some(VERSION.into()),
    })
}
fn ask(
    host: &NetHost,
    state: &VanillaState,
    request: VanillaRequest,
) -> Result<VanillaResponse, HostError> {
    run(handle(host, state, request))
}
fn catalog_of(response: VanillaResponse) -> VanillaCatalog {
    let VanillaResponse::Catalog(catalog) = response else {
        panic!("expected a catalog")
    };
    catalog
}
fn read(
    host: &NetHost,
    state: &VanillaState,
    revision: &str,
    path: &str,
) -> Result<Vec<u8>, HostError> {
    match ask(
        host,
        state,
        VanillaRequest::File(VanillaPathRequest {
            version: stable(revision),
            path: path.into(),
        }),
    )? {
        VanillaResponse::File { bytes } => Ok(bytes.to_vec()),
        other => panic!("unexpected {other:?}"),
    }
}
/// A request that reads the release's index, building it on first use.
fn group() -> VanillaRequest {
    VanillaRequest::FeatureCatalog(salp_protocol::VanillaFeatureCatalogRequest {
        version: stable(SHA),
        kind: "entity".into(),
    })
}
/// The installed release's layer, as language queries layer it.
fn layer_of(host: &NetHost, state: &VanillaState) -> Arc<VanillaLayer> {
    run(layer(host, state, &stable(SHA))).unwrap()
}

#[test]
fn an_installed_layer_reads_its_indexed_text_without_network() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let state = state(cache.path());
    ask(&host, &state, latest()).unwrap();
    let calls = host.calls();
    let layer = layer_of(&host, &state);
    let path = layer.resource_path("resource_pack/entity/bee.entity.json");
    assert_eq!(layer.source(&path).as_deref(), Some(CLIENT));
    // Only indexed text is kept; images have none.
    assert!(layer
        .source("resource_pack/textures/entity/bee/bee.png")
        .is_none());
    assert_eq!(host.calls(), calls);
}

#[test]
fn feature_catalog_lists_named_bases_of_a_kind() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let state = state(cache.path());
    ask(&host, &state, latest()).unwrap();
    let catalog = |kind: &str| {
        let response = ask(
            &host,
            &state,
            VanillaRequest::FeatureCatalog(salp_protocol::VanillaFeatureCatalogRequest {
                version: stable(SHA),
                kind: kind.into(),
            }),
        )
        .unwrap();
        let VanillaResponse::FeatureCatalog { entries } = response else {
            panic!("expected a feature catalog")
        };
        entries
    };
    let entities = catalog("entity");
    assert_eq!(entities.len(), 1);
    assert_eq!(entities[0].path, "behavior_pack/entities/bee.json");
    assert_eq!(entities[0].identifier, "minecraft:bee");
    assert_eq!(entities[0].display_name, "Bee");
    assert_eq!(entities[0].folder, "entities");
    assert!(catalog("texture").is_empty());
}

#[test]
fn opening_a_release_keeps_the_download_buffer() {
    let bytes = archive(&files());
    let buffer = bytes.as_ptr();
    let pack = Pack::open(&source(&bytes), bytes).unwrap();
    assert_eq!(pack.bytes.as_ptr(), buffer);
}

#[test]
fn one_full_archive_supplies_catalog_rendering_and_indexing_without_file_fetches() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let state = state(cache.path());
    let catalog = catalog_of(ask(&host, &state, latest()).unwrap());
    assert_eq!(catalog.version, stable(SHA));
    assert_eq!(host.calls(), 3);
    assert_eq!(host.downloads(), 1);
    for _ in 0..3 {
        assert_eq!(
            read(
                &host,
                &state,
                SHA,
                "resource_pack/textures/entity/bee/bee.png"
            )
            .unwrap(),
            b"PNGDATA"
        );
        assert_eq!(
            read(
                &host,
                &state,
                SHA,
                "resource_pack/textures/entity/pig/pig.png"
            )
            .unwrap(),
            b"PIG"
        );
        let layer = layer_of(&host, &state);
        let group = Layers::new(None, Some(&layer))
            .feature_group(&layer.resource_path("behavior_pack/entities/bee.json"));
        for path in [
            "resource_pack/entity/bee.entity.json",
            "resource_pack/models/entity/bee.geo.json",
            "resource_pack/textures/entity/bee/bee.png",
        ] {
            let path = layer.resource_path(path);
            assert!(
                group.members.iter().any(|member| member.path == path),
                "{path}"
            );
        }
    }
    assert_eq!(host.calls(), 3, "all file reads and indexing must be local");
    let policies = lock(&host.http.policies);
    assert_eq!(policies[0].max_bytes, ENTRY_LIMIT);
    assert_eq!(policies[0].timeout, Duration::from_secs(300));
}

#[test]
fn a_verified_pack_is_reused_offline_after_restart() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let catalog = catalog_of(ask(&host, &state(cache.path()), latest()).unwrap());
    host.http.offline.store(true, Ordering::SeqCst);
    let restarted = state(cache.path());
    assert_eq!(
        catalog_of(ask(&host, &restarted, latest()).unwrap()),
        catalog
    );
    assert_eq!(
        read(&host, &restarted, SHA, "behavior_pack/entities/bee.json").unwrap(),
        BEE.as_bytes()
    );
    ask(&host, &restarted, group()).unwrap();
    assert_eq!(host.downloads(), 1);
}

#[test]
fn concurrent_requests_download_the_release_only_once() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let state = state(cache.path());
    run(async {
        let (catalog, file, group) = futures_util::future::join3(
            handle(&host, &state, latest()),
            handle(
                &host,
                &state,
                VanillaRequest::File(VanillaPathRequest {
                    version: stable(SHA),
                    path: "resource_pack/textures/entity/bee/bee.png".into(),
                }),
            ),
            handle(&host, &state, group()),
        )
        .await;
        catalog.unwrap();
        file.unwrap();
        group.unwrap();
    });
    assert_eq!(host.downloads(), 1);
    assert_eq!(host.calls(), 3);
}

#[test]
fn browsers_install_one_verified_download_instead_of_falling_back_to_raw_files() {
    let cache = tempfile::tempdir().unwrap();
    let bytes = archive(&files());
    let host = NetHost::new(bytes.clone());
    host.http.cors.store(true, Ordering::SeqCst);
    let state = state(cache.path());
    let error = ask(&host, &state, latest()).unwrap_err();
    assert!(error.message.contains("Install ZIP"), "{}", error.message);
    assert_eq!(host.downloads(), 0);
    let misnamed = ask(
        &host,
        &state,
        VanillaRequest::InstallArchive(VanillaInstallRequest {
            file_name: "release.zip".into(),
            contents: bytes.clone().into(),
        }),
    )
    .unwrap_err();
    assert!(
        misnamed.message.contains("not an official release ZIP"),
        "{}",
        misnamed.message
    );
    // Browsers number a repeated download; the name still names the release.
    let catalog = ask(
        &host,
        &state,
        VanillaRequest::InstallArchive(VanillaInstallRequest {
            file_name: format!("bedrock-samples-v{VERSION}-full (1).zip"),
            contents: bytes.into(),
        }),
    )
    .unwrap();
    assert_eq!(catalog_of(catalog).version, stable(SHA));
    host.http.offline.store(true, Ordering::SeqCst);
    assert_eq!(
        read(
            &host,
            &state,
            SHA,
            "resource_pack/textures/entity/bee/bee.png"
        )
        .unwrap(),
        b"PNGDATA"
    );
    ask(&host, &state, group()).unwrap();
    assert_eq!(host.downloads(), 0);
}

#[test]
fn wrong_size_and_digest_are_rejected_without_publishing_a_cache_entry() {
    for truncate in [false, true] {
        let cache = tempfile::tempdir().unwrap();
        let bytes = archive(&files());
        let host = NetHost::new(bytes.clone());
        let state = state(cache.path());
        let mut altered = bytes;
        if truncate {
            altered.pop();
        } else {
            altered[20] ^= 1;
        }
        lock(&host.http.routes)
            .iter_mut()
            .find(|(url, _)| url.ends_with("-full.zip"))
            .unwrap()
            .1 = altered;
        let error = ask(&host, &state, latest()).unwrap_err();
        assert!(
            error
                .message
                .contains(if truncate { "size" } else { "SHA256" }),
            "{}",
            error.message
        );
        let entries = run(storage_entries(&state)).unwrap();
        assert!(entries
            .iter()
            .all(|entry| entry.area != StorageArea::Vanilla));
    }
}

#[test]
fn unsafe_incomplete_and_oversized_archives_are_rejected() {
    let mut unsafe_files = files();
    unsafe_files.push(("resource_pack/../escape.json", b"{}"));
    let bytes = archive(&unsafe_files);
    assert!(Pack::open(&source(&bytes), bytes)
        .err()
        .unwrap()
        .message
        .contains("Unsafe"));
    let bytes = archive(&[("behavior_pack/entities/bee.json", BEE.as_bytes())]);
    assert!(Pack::open(&source(&bytes), bytes)
        .err()
        .unwrap()
        .message
        .contains("missing"));
    let bytes = b"not a ZIP".to_vec();
    assert!(Pack::open(&source(&bytes), bytes)
        .err()
        .unwrap()
        .message
        .contains("Invalid"));
    let large = vec![0; MAX_FILE_BYTES as usize + 1];
    let mut large_files = files();
    large_files.push(("resource_pack/large.bin", &large));
    let bytes = archive(&large_files);
    assert!(Pack::open(&source(&bytes), bytes)
        .err()
        .unwrap()
        .message
        .contains("file size limit"));
}

#[test]
fn untrusted_revisions_and_paths_are_refused() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let state = state(cache.path());
    let error = read(&host, &state, OTHER, "behavior_pack/entities/bee.json").unwrap_err();
    assert_eq!(error.code, ErrorCode::NotFound);
    assert_eq!(host.calls(), 0);
    ask(&host, &state, latest()).unwrap();
    let error = read(&host, &state, OTHER, "behavior_pack/entities/bee.json").unwrap_err();
    assert!(error.message.contains(SHA), "{}", error.message);
    assert_eq!(host.downloads(), 1);
    for revision in ["main", &SHA.to_uppercase(), &SHA[..12]] {
        assert_eq!(
            read(&host, &state, revision, "behavior_pack/entities/bee.json")
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
    }
    for path in [
        "resource_pack/../escape.json",
        "version.json",
        "resource_pack\\foo.json",
    ] {
        assert_eq!(
            read(&host, &state, SHA, path).unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }
    read(&host, &state, SHA, "behavior_pack/entities/bee.json").unwrap();
    let calls = host.calls();
    assert_eq!(
        read(&host, &state, SHA, "resource_pack/missing.json")
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    assert_eq!(host.calls(), calls);
}

#[test]
fn removing_a_release_discards_archive_and_index_without_file_level_refetches() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let state = state(cache.path());
    ask(&host, &state, latest()).unwrap();
    ask(&host, &state, group()).unwrap();
    let entries = run(storage_entries(&state)).unwrap();
    let entry = entries
        .iter()
        .find(|entry| entry.area == StorageArea::Vanilla)
        .unwrap();
    assert_eq!(entry.id, format!("cache/vanilla:stable_{VERSION}_{SHA}"));
    assert_eq!(entry.files, Some(2));
    for id in ["../x", "stable_1.0_abc", "other"] {
        assert_eq!(
            run(remove_revision(&state, id)).unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }
    run(remove_revision(
        &state,
        entry.id.strip_prefix("cache/vanilla:").unwrap(),
    ))
    .unwrap();
    let calls = host.calls();
    assert_eq!(
        ask(&host, &state, group()).unwrap_err().code,
        ErrorCode::NotFound
    );
    assert_eq!(host.calls(), calls);
    ask(&host, &state, latest()).unwrap();
    ask(&host, &state, group()).unwrap();
    assert_eq!(host.downloads(), 2);
    assert!(host
        .requests()
        .iter()
        .all(|url| !url.contains("/git/trees/")));
}

#[test]
fn status_cannot_select_a_release_without_its_archive() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let first = state(cache.path());
    ask(&host, &first, latest()).unwrap();
    let partition = first.partition(&stable(SHA)).unwrap();
    let marker = run(partition.read(SOURCE_KEY)).unwrap().unwrap();
    run(remove_revision(&first, &partition_of(&stable(SHA)))).unwrap();
    run(partition.write(SOURCE_KEY, &marker)).unwrap();
    run(partition.write("unrelated", b"data")).unwrap();
    let reloaded = state(cache.path());
    assert_eq!(
        ask(
            &host,
            &reloaded,
            VanillaRequest::Catalog(VanillaCatalogRequest::default()),
        )
        .unwrap_err()
        .code,
        ErrorCode::NotFound,
    );
    let VanillaResponse::Status(status) = ask(
        &host,
        &reloaded,
        VanillaRequest::Status(VanillaCatalogRequest::default()),
    )
    .unwrap() else {
        panic!("status")
    };
    assert!(status.selected.is_none());
}

#[test]
fn unavailable_local_storage_keeps_remote_knowledge_available() {
    let cache = tempfile::tempdir().unwrap();
    let unusable_root = cache.path().join("not-a-directory");
    std::fs::write(&unusable_root, b"").unwrap();
    let state = state(&unusable_root);
    let host = NetHost::new(archive(&files()));
    let request = salp_protocol::KnowledgeRequest::VanillaExample {
        identifier: "minecraft:bee".into(),
        edition: None,
    };
    assert!(run(storage_entries(&state)).is_err());
    assert!(run(knowledge::answer(&host, &state, &request)).is_none());
}

#[cfg(unix)]
#[test]
fn an_installed_release_answers_from_a_read_only_disk() {
    use std::os::unix::fs::PermissionsExt;
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    ask(&host, &state(cache.path()), latest()).unwrap();
    let partition = cache.path().join(partition_of(&stable(SHA)));
    let permit =
        |mode| std::fs::set_permissions(&partition, PermissionsExt::from_mode(mode)).unwrap();
    permit(0o555);
    let request = salp_protocol::KnowledgeRequest::VanillaExample {
        identifier: "minecraft:bee".into(),
        edition: None,
    };
    let answer = run(knowledge::answer(&host, &state(cache.path()), &request));
    permit(0o755);
    answer
        .expect("an installed revision must handle this request")
        .unwrap();
}

#[test]
fn a_broken_installation_does_not_fall_back_to_the_latest_examples() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let first = state(cache.path());
    ask(&host, &first, latest()).unwrap();
    run(first
        .partition(&stable(SHA))
        .unwrap()
        .write(ARCHIVE_KEY, b"broken"))
    .unwrap();
    let reloaded = state(cache.path());
    let calls = host.calls();
    let request = salp_protocol::KnowledgeRequest::VanillaExample {
        identifier: "minecraft:bee".into(),
        edition: None,
    };
    let error = run(knowledge::answer(&host, &reloaded, &request))
        .expect("an installed revision must handle this request")
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::NotFound);
    assert_eq!(host.calls(), calls);
}

#[test]
fn corrupt_disk_archives_are_replaced_as_a_whole() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let first = state(cache.path());
    ask(&host, &first, latest()).unwrap();
    run(first
        .partition(&stable(SHA))
        .unwrap()
        .write(ARCHIVE_KEY, b"broken"))
    .unwrap();
    let reloaded = state(cache.path());
    assert!(read(&host, &reloaded, SHA, "behavior_pack/entities/bee.json",).is_err());
    assert_eq!(host.downloads(), 1);
    ask(&host, &reloaded, latest()).unwrap();
    read(&host, &reloaded, SHA, "behavior_pack/entities/bee.json").unwrap();
    assert_eq!(host.downloads(), 2);
}

#[test]
fn a_verified_archive_recovers_an_interrupted_completion_marker() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let first = state(cache.path());
    ask(&host, &first, latest()).unwrap();
    run(first
        .partition(&stable(SHA))
        .unwrap()
        .write(SOURCE_KEY, b"interrupted"))
    .unwrap();
    let restarted = state(cache.path());
    host.http.offline.store(true, Ordering::SeqCst);
    read(&host, &restarted, SHA, "behavior_pack/entities/bee.json").unwrap();
    let entries = run(storage_entries(&restarted)).unwrap();
    assert!(entries
        .iter()
        .any(|entry| entry.area == StorageArea::Vanilla));
    assert_eq!(host.downloads(), 1);
}

#[test]
fn hosts_without_network_report_the_missing_capability() {
    let cache = tempfile::tempdir().unwrap();
    let error = run(handle(
        &crate::test_support::MemHost::new(&[]),
        &state(cache.path()),
        latest(),
    ))
    .unwrap_err();
    assert!(error.message.contains("network access"));
}

#[test]
#[ignore = "downloads and validates an official full release ZIP using live GitHub metadata"]
fn official_full_release_archive_smoke() {
    let http = crate::http::NativeHttp::default();
    let body = run(http.get(&samples::release_url(MinecraftEdition::Stable, VERSION))).unwrap();
    let asset = samples::parse_release_archive(&body, MinecraftEdition::Stable, VERSION).unwrap();
    let source = Source {
        version: stable(SHA),
        asset_id: asset.id,
        size: asset.size,
        sha256: asset.sha256,
        url: asset.url,
    };
    let bytes = match std::env::var_os("SALP_VANILLA_RELEASE_ZIP") {
        Some(path) => std::fs::read(path).unwrap(),
        None => {
            let mut request = salp_host::HttpRequest::get(source.url.clone());
            request.max_bytes = ENTRY_LIMIT;
            request.timeout = Duration::from_secs(300);
            run(http.fetch(request)).unwrap()
        }
    };
    let pack = Arc::new(Pack::open(&source, bytes).unwrap());
    assert!(pack.catalog.files.len() > 10_000);
    let bytes = pack
        .read("resource_pack/textures/blocks/stone.png")
        .unwrap();
    assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(Vec::new());
    let index = run(index(&host, &state(cache.path()), pack)).unwrap();
    let group = salp_bedrock::Layers::new(None, Some(&index))
        .feature_group(&index.resource_path("behavior_pack/entities/bee.json"));
    let client = index.resource_path("resource_pack/entity/bee.entity.json");
    assert!(group.members.iter().any(|member| member.path == client));
}

#[test]
fn passive_catalog_reads_never_install_or_use_network() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let state = state(cache.path());
    let request = || VanillaRequest::Catalog(VanillaCatalogRequest::default());
    assert_eq!(
        ask(&host, &state, request()).unwrap_err().code,
        ErrorCode::NotFound
    );
    assert_eq!(host.calls(), 0);
    let installed = catalog_of(ask(&host, &state, latest()).unwrap());
    let calls = host.calls();
    assert_eq!(
        catalog_of(ask(&host, &state, request()).unwrap()),
        installed
    );
    assert_eq!(host.calls(), calls);
    let VanillaResponse::Progress {
        progress: Some(progress),
    } = ask(&host, &state, VanillaRequest::Progress).unwrap()
    else {
        panic!("expected progress")
    };
    assert_eq!(progress.phase, "ready");
    assert_eq!(progress.version, VERSION);
}

#[test]
fn status_reports_the_release_catalog_reads_use_and_the_archive_limit() {
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let state = state(cache.path());
    let status = || {
        let VanillaResponse::Status(status) = ask(
            &host,
            &state,
            VanillaRequest::Status(VanillaCatalogRequest::default()),
        )
        .unwrap() else {
            panic!("expected status")
        };
        status
    };
    assert_eq!(
        status(),
        VanillaStatus {
            selected: None,
            max_archive_bytes: ENTRY_LIMIT as u64
        }
    );
    let installed = catalog_of(ask(&host, &state, latest()).unwrap());
    assert_eq!(status().selected, Some(installed.version));
}

#[test]
fn selection_prefers_the_pinned_then_newest_release_and_reads_bad_parts_as_zero() {
    let entry = |edition: &str, version: &str, revision: Option<&str>| {
        let mut entry = StorageEntry::new(
            StorageArea::Vanilla,
            &format!("{edition}_{version}"),
            version,
        );
        entry.bytes = 1;
        entry.edition = Some(edition.into());
        entry.version = Some(version.into());
        entry.revision = revision.map(Into::into);
        entry
    };
    let entries = [
        entry("stable", "1.21.9", Some("a")),
        entry("stable", "1.21.10", Some("b")),
        entry("stable", "1.22.x", Some("c")),
        entry("stable", "1.30.0", None),
        entry("preview", "1.40.0", Some("d")),
    ];
    let pick = |edition, version: Option<&str>| {
        selected_release(
            &entries,
            &VanillaCatalogRequest {
                edition: Some(edition),
                version: version.map(Into::into),
            },
        )
        .unwrap()
        .map(|version| version.version)
    };
    // `1.22.x` orders as 1.22.0, above 1.21.10; entries without a revision never count.
    assert_eq!(
        pick(MinecraftEdition::Stable, None).as_deref(),
        Some("1.22.x")
    );
    assert_eq!(
        pick(MinecraftEdition::Stable, Some("1.21.9")).as_deref(),
        Some("1.21.9")
    );
    assert_eq!(pick(MinecraftEdition::Stable, Some("1.30.0")), None);
    assert_eq!(
        pick(MinecraftEdition::Preview, Some("latest")).as_deref(),
        Some("1.40.0")
    );
}

#[test]
fn release_options_include_only_verified_full_archives() {
    let cache = tempfile::tempdir().unwrap();
    let bytes = archive(&files());
    let host = NetHost::new(bytes.clone());
    let valid: serde_json::Value = serde_json::from_slice(&release(&bytes)).unwrap();
    let mut invalid = valid.clone();
    invalid["assets"] = serde_json::json!([]);
    lock(&host.http.routes).push((
        "https://api.github.com/repos/Mojang/bedrock-samples/releases?per_page=100".into(),
        serde_json::to_vec(&vec![valid, invalid]).unwrap(),
    ));
    let VanillaResponse::Releases { releases } =
        ask(&host, &state(cache.path()), VanillaRequest::Releases).unwrap()
    else {
        panic!("expected releases")
    };
    assert_eq!(releases.len(), 1);
    assert_eq!(releases[0].version, VERSION);
    assert_eq!(releases[0].bytes, bytes.len() as u64);
    assert_eq!(host.downloads(), 0);
}

#[test]
fn release_options_list_the_newest_version_first() {
    let cache = tempfile::tempdir().unwrap();
    let bytes = archive(&files());
    let host = NetHost::new(bytes.clone());
    let newer: serde_json::Value = serde_json::from_slice(&release(&bytes)).unwrap();
    let older: serde_json::Value =
        serde_json::from_str(&newer.to_string().replace(VERSION, "1.9.0.1")).unwrap();
    // GitHub orders by publish date; a hotfix for an older version can come first.
    lock(&host.http.routes).push((
        "https://api.github.com/repos/Mojang/bedrock-samples/releases?per_page=100".into(),
        serde_json::to_vec(&vec![older, newer]).unwrap(),
    ));
    let VanillaResponse::Releases { releases } =
        ask(&host, &state(cache.path()), VanillaRequest::Releases).unwrap()
    else {
        panic!("expected releases")
    };
    let versions: Vec<_> = releases
        .iter()
        .map(|release| release.version.as_str())
        .collect();
    assert_eq!(versions, [VERSION, "1.9.0.1"]);
}

#[test]
fn failed_installs_clear_their_progress() {
    let archive = VanillaRequest::InstallArchive(VanillaInstallRequest {
        file_name: format!("bedrock-samples-v{VERSION}-full.zip"),
        contents: b"not a zip".to_vec().into(),
    });
    for request in [latest(), archive] {
        let cache = tempfile::tempdir().unwrap();
        let host = NetHost::new(b"not a zip".to_vec());
        let state = state(cache.path());
        assert!(ask(&host, &state, request).is_err());
        let VanillaResponse::Progress { progress } =
            ask(&host, &state, VanillaRequest::Progress).unwrap()
        else {
            panic!("expected progress")
        };
        assert!(progress.is_none());
    }
}

#[test]
fn bom_pack_definitions_use_indexed_text_for_navigation() {
    let cache = tempfile::tempdir().unwrap();
    let geometry = format!("\u{feff}{GEOMETRY}");
    let entries = files();
    let entries: Vec<_> = entries
        .iter()
        .map(|(path, bytes)| {
            (
                *path,
                if *path == "resource_pack/models/entity/bee.geo.json" {
                    geometry.as_bytes()
                } else {
                    *bytes
                },
            )
        })
        .collect();
    let host = NetHost::new(archive(&entries));
    let state = state(cache.path());
    ask(&host, &state, latest()).unwrap();
    let calls = host.calls();
    let layer = layer_of(&host, &state);
    let path = "resource_pack/models/entity/bee.geo.json";
    // Definition ranges read the same text the index parsed.
    assert_eq!(layer.source(path).as_deref(), Some(geometry.as_str()));
    assert_eq!(host.calls(), calls);
    let source = layer.source(path).unwrap();
    let again = layer_of(&host, &state).source(path).unwrap();
    assert!(source.same(&again));
    let first = salp_json::JsonDocument::parse(source.clone());
    assert_eq!(first.source().as_ptr(), source.as_ptr());
    assert!(first.is_strict());
    let identifier = first
        .root()
        .unwrap()
        .pointer("/minecraft:geometry/0/description/identifier")
        .unwrap();
    assert_eq!(identifier.as_str(), Some("geometry.bee"));
    assert_eq!(
        &first.source()[identifier.span().range()],
        "\"geometry.bee\""
    );
}

#[test]
fn agent_knowledge_reads_the_installed_release_before_github() {
    use salp_protocol::{KnowledgeRequest, KnowledgeResponse};
    let cache = tempfile::tempdir().unwrap();
    let host = NetHost::new(archive(&files()));
    let state = state(cache.path());
    let request = KnowledgeRequest::VanillaExample {
        identifier: "minecraft:bee".into(),
        edition: None,
    };
    // Nothing installed: GitHub answers.
    assert!(run(knowledge::answer(&host, &state, &request)).is_none());
    ask(&host, &state, latest()).unwrap();
    host.http.offline.store(true, Ordering::SeqCst);
    let Some(Ok(KnowledgeResponse::Vanilla {
        version,
        files,
        primary,
    })) = run(knowledge::answer(&host, &state, &request))
    else {
        panic!("a local example");
    };
    assert_eq!(version.as_deref(), Some(VERSION));
    assert_eq!(files[0].path, "behavior_pack/entities/bee.json");
    assert!(files[0].url.contains(SHA), "{}", files[0].url);
    assert_eq!(primary.unwrap().text, BEE);
    // A texture reference without its extension resolves as the index does.
    let Some(Ok(KnowledgeResponse::VanillaImage { path, bytes, .. })) = run(knowledge::answer(
        &host,
        &state,
        &KnowledgeRequest::VanillaImage {
            path: "resource_pack/textures/entity/bee/bee".into(),
            edition: None,
        },
    )) else {
        panic!("a local texture");
    };
    assert_eq!(path, "resource_pack/textures/entity/bee/bee.png");
    assert_eq!(bytes.to_vec(), b"PNGDATA");
    let Some(Err(error)) = run(knowledge::answer(
        &host,
        &state,
        &KnowledgeRequest::ReadVanilla {
            path: "../secret".into(),
            edition: None,
        },
    )) else {
        panic!("a refused path");
    };
    assert_eq!(error.code, ErrorCode::InvalidInput);
    // Docs never come from the release.
    assert!(run(knowledge::answer(
        &host,
        &state,
        &KnowledgeRequest::ReadDoc { url: "x".into() }
    ))
    .is_none());
}

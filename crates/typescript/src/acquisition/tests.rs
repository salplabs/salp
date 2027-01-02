use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
    sync::Mutex,
};

use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::{write::GzEncoder, Compression};
use serde_json::{json, Value};
use sha2::{Digest, Sha512};

use super::*;

#[derive(Default)]
struct State {
    responses: BTreeMap<String, Vec<u8>>,
    cache: BTreeMap<String, Vec<u8>>,
    fetches: Vec<String>,
    not_found: BTreeSet<String>,
    offline: bool,
    broken_cache: bool,
}
#[derive(Default)]
struct Host(Mutex<State>);

impl TypeAcquisitionHost for Host {
    fn fetch_bytes<'a>(
        &'a self,
        url: &'a str,
        _: &'a str,
        max_bytes: usize,
    ) -> AcquisitionFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let mut state = self.0.lock().unwrap();
            state.fetches.push(url.to_owned());
            if state.offline {
                return Err("offline".into());
            }
            if state.not_found.contains(url) {
                return Err(salp_host::http_status_error(404, url));
            }
            let bytes = state
                .responses
                .get(url)
                .ok_or_else(|| format!("missing fixture {url}"))?
                .clone();
            if bytes.len() > max_bytes {
                return Err("too large".into());
            }
            Ok(bytes)
        })
    }
    fn read_cache<'a>(
        &'a self,
        partition: &'a str,
        key: &'a str,
    ) -> AcquisitionFuture<'a, Option<Vec<u8>>> {
        Box::pin(async move {
            let state = self.0.lock().unwrap();
            if state.broken_cache {
                Err("cache denied".into())
            } else {
                Ok(state.cache.get(&format!("{partition}:{key}")).cloned())
            }
        })
    }
    fn write_cache<'a>(
        &'a self,
        partition: &'a str,
        key: &'a str,
        bytes: &'a [u8],
    ) -> AcquisitionFuture<'a, ()> {
        Box::pin(async move {
            let mut state = self.0.lock().unwrap();
            if state.broken_cache {
                return Err("cache denied".into());
            }
            state
                .cache
                .insert(format!("{partition}:{key}"), bytes.to_vec());
            Ok(())
        })
    }
}

fn tgz(files: &[(&str, &[u8], u8)]) -> Vec<u8> {
    let mut tar = tar::Builder::new(Vec::new());
    for (path, contents, kind) in files {
        let mut header = tar::Header::new_gnu();
        header.set_mode(0o644);
        header.set_size(contents.len() as u64);
        header.set_entry_type(tar::EntryType::new(*kind));
        // Raw headers let security tests exercise paths that tar::Builder's
        // convenience append_path API correctly refuses to construct.
        header.as_mut_bytes()[..path.len()].copy_from_slice(path.as_bytes());
        if *kind == b'2' {
            header.set_link_name("../../outside").unwrap();
        }
        header.set_cksum();
        tar.append(&header, *contents).unwrap();
    }
    let data = tar.into_inner().unwrap();
    let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
    gzip.write_all(&data).unwrap();
    gzip.finish().unwrap()
}

fn package(name: &str, version: &str, bytes: &[u8]) -> PackageVersion {
    PackageVersion {
        name: name.to_owned(),
        version: version.to_owned(),
        integrity: format!("sha512-{}", STANDARD.encode(Sha512::digest(bytes))),
    }
}

fn tarball(name: &str, version: &str) -> String {
    let name = name.replace('/', "%2f");
    format!("https://registry.npmjs.org/{name}/-/{version}.tgz")
}

/// Registry metadata of one version.
fn published(name: &str, version: &str, bytes: &[u8]) -> Value {
    json!({
        "name": name,
        "version": version,
        "dist": {
            "tarball": tarball(name, version),
            "integrity": package(name, version, bytes).integrity,
        },
    })
}

impl Host {
    fn add(&self, name: &str, version: &str, declarations: &str, dependencies: Value) {
        let manifest = json!({"name":name,"version":version,"types":"index.d.ts","dependencies":dependencies,"scripts":{"postinstall":"throw new Error('never execute package scripts')"}}).to_string();
        let bytes = tgz(&[
            ("package/package.json", manifest.as_bytes(), b'0'),
            ("package/index.d.ts", declarations.as_bytes(), b'0'),
            (
                "package/index.js",
                b"throw new Error('do not evaluate')",
                b'0',
            ),
        ]);
        let url = format!("https://registry.npmjs.org/{}", name.replace('/', "%2f"));
        let mut state = self.0.lock().unwrap();
        let mut metadata: Value = state
            .responses
            .get(&url)
            .map(|bytes| serde_json::from_slice(bytes).unwrap())
            .unwrap_or_else(|| json!({"name":name,"versions":{},"dist-tags":{}}));
        metadata["versions"][version] = published(name, version, &bytes);
        metadata["dist-tags"]["latest"] = json!(version);
        state
            .responses
            .insert(url, serde_json::to_vec(&metadata).unwrap());
        state.responses.insert(tarball(name, version), bytes);
    }
}

fn capture(files: &[(&str, &str)]) -> Sources {
    Sources {
        files: files
            .iter()
            .map(|(path, text)| ((*path).into(), (*text).into()))
            .collect(),
        config: None,
    }
}
/// The manifest of a behavior pack without modules.
const PACK: &str = r#"{"modules":[{"type":"data"}]}"#;
const SERVER: &str = r#"{"dependencies":[{"module_name":"@minecraft/server","version":"2.0.0"}]}"#;

fn no_errors(report: &AcquisitionReport) {
    assert!(
        report
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.warning),
        "{:?}",
        report.diagnostics
    );
}

#[tokio::test]
async fn manifest_exact_version_transitives_and_offline_warm_cache() {
    let host = Host::default();
    host.add(
        "@minecraft/server",
        "1.18.0",
        "import {Common} from '@minecraft/common'; export const world: Common;",
        json!({"@minecraft/common":"^1.0.0","unused":"*"}),
    );
    host.add(
        "@minecraft/common",
        "1.2.0",
        "export interface Common {readonly version: 1}",
        json!({}),
    );
    let original = capture(&[
        (
            "BP/scripts/main.ts",
            "import {world} from '@minecraft/server';",
        ),
        (
            "BP/manifest.json",
            r#"{"dependencies":[{"module_name":"@minecraft/server","version":"1.18.0"}]}"#,
        ),
    ]);
    let mut sources = original.clone();
    let report = acquire_sources(&mut sources, &host).await;
    no_errors(&report);
    assert_eq!(report.packages, 2);
    assert!(sources.files.contains_key(
        "salp/.local/types/BP/@minecraft/server/node_modules/@minecraft/common/index.d.ts"
    ));
    assert!(!sources.files.keys().any(|path| path.ends_with(".js")));
    assert!(!host
        .0
        .lock()
        .unwrap()
        .fetches
        .iter()
        .any(|url| url.contains("unused")));
    let count = host.0.lock().unwrap().fetches.len();
    host.0.lock().unwrap().offline = true;
    let mut warm = original;
    no_errors(&acquire_sources(&mut warm, &host).await);
    assert_eq!(host.0.lock().unwrap().fetches.len(), count);
    assert_eq!(warm.files, sources.files);
}

#[tokio::test]
async fn missing_npm_packages_are_negatively_cached_per_memo_and_persistently() {
    let host = Host::default();
    host.add(
        "@minecraft/server",
        "2.0.0",
        "export const world: 1;",
        json!({}),
    );
    let missing = [
        "https://registry.npmjs.org/@local%2fshim",
        "https://registry.npmjs.org/@types%2flocal__shim",
    ];
    host.0.lock().unwrap().not_found = missing.map(str::to_owned).into();
    let original = capture(&[
        (
            "BP/scripts/main.ts",
            "import {world} from '@minecraft/server'; import {x} from '@local/shim';",
        ),
        ("BP/manifest.json", SERVER),
    ]);
    let fetches = |host: &Host| {
        let state = host.0.lock().unwrap();
        missing.map(|url| state.fetches.iter().filter(|fetch| *fetch == url).count())
    };
    let memo = AcquisitionMemo::default();
    let mut sources = original.clone();
    let report = acquire_sources_with_memo(&mut sources, &host, &memo, false).await;
    assert_eq!(report.packages, 1);
    assert_eq!(fetches(&host), [1, 1]);
    // A typing burst re-plans repeatedly; npm is not asked again in-session.
    for _ in 0..3 {
        let mut sources = original.clone();
        let report = acquire_sources_with_memo(&mut sources, &host, &memo, false).await;
        assert_eq!(report.packages, 1);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("@types/local__shim")));
    }
    assert_eq!(fetches(&host), [1, 1]);
    // The persistent cache answers a fresh session until the entry expires.
    let mut sources = original.clone();
    acquire_sources(&mut sources, &host).await;
    assert_eq!(fetches(&host), [1, 1]);
    let key = format!("{NPM_PARTITION}:{CACHE_SCHEMA}/missing/@local/shim");
    let expired = (now_ms() - MISSING_TTL_MS - 1).to_le_bytes().to_vec();
    host.0.lock().unwrap().cache.insert(key, expired);
    let mut sources = original.clone();
    acquire_sources(&mut sources, &host).await;
    assert_eq!(fetches(&host), [2, 1]);
    // Transient failures are never remembered as missing.
    host.0.lock().unwrap().not_found.clear();
    host.0.lock().unwrap().offline = true;
    let memo = AcquisitionMemo::default();
    let offline = capture(&[("BP/scripts/main.ts", "import 'never-cached';")]);
    for _ in 0..2 {
        acquire_sources_with_memo(&mut offline.clone(), &host, &memo, false).await;
    }
    let state = host.0.lock().unwrap();
    assert_eq!(
        state
            .fetches
            .iter()
            .filter(|url| url.ends_with("/never-cached"))
            .count(),
        2
    );
    assert!(memo.state().missing.is_empty());
}

#[tokio::test]
async fn memoized_runs_reuse_metadata_and_archives_without_host_effects() {
    let host = Host::default();
    host.add(
        "@minecraft/server",
        "2.0.0",
        "export const world: 1;",
        json!({}),
    );
    let original = capture(&[
        (
            "BP/scripts/main.ts",
            "import {world} from '@minecraft/server';",
        ),
        ("BP/manifest.json", SERVER),
    ]);
    let memo = AcquisitionMemo::default();
    let mut first = original.clone();
    no_errors(&acquire_sources_with_memo(&mut first, &host, &memo, false).await);
    let count = host.0.lock().unwrap().fetches.len();
    // Without cache access a memoized run still produces identical sources.
    host.0.lock().unwrap().broken_cache = true;
    host.0.lock().unwrap().offline = true;
    let mut second = original;
    let report = acquire_sources_with_memo(&mut second, &host, &memo, false).await;
    assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
    assert_eq!(host.0.lock().unwrap().fetches.len(), count);
    assert_eq!(first.files, second.files);
    for file in ["index.d.ts", "package.json"] {
        let path = format!("salp/.local/types/BP/@minecraft/server/{file}");
        assert!(first.files[&path].same(&second.files[&path]));
    }
}

#[tokio::test]
async fn installed_packages_win_and_only_reachable_declarations_trigger_acquisition() {
    let host = Host::default();
    host.add("helper", "3.2.0", "export interface H {}", json!({}));
    let mut sources = capture(&[
        ("main.ts", "import {A} from 'installed';"),
        (
            "package.json",
            r#"{"dependencies":{"installed":"^1.0.0","unused":"*"}}"#,
        ),
        (
            "node_modules/installed/package.json",
            r#"{"name":"installed","version":"99.0.0","dependencies":{"helper":"^3.0.0"}}"#,
        ),
        (
            "node_modules/installed/index.d.ts",
            "import {H} from 'helper'; export interface A extends H {}",
        ),
        (
            "node_modules/unused/package.json",
            r#"{"name":"unused","version":"1.0.0"}"#,
        ),
        ("node_modules/unused/index.d.ts", "import 'must-not-fetch';"),
    ]);
    let before = sources.files["node_modules/installed/index.d.ts"].clone();
    no_errors(&acquire_sources(&mut sources, &host).await);
    assert_eq!(sources.files["node_modules/installed/index.d.ts"], before);
    assert!(sources
        .files
        .contains_key("salp/.local/types/npm/helper/index.d.ts"));
    assert!(host
        .0
        .lock()
        .unwrap()
        .fetches
        .iter()
        .all(|url| url.contains("helper")));
}

#[tokio::test]
async fn installed_definitely_typed_declarations_avoid_javascript_package_downloads() {
    let host = Host::default();
    let mut sources = capture(&[
        ("main.ts", "import 'legacy';"),
        (
            "node_modules/@types/legacy/package.json",
            r#"{"name":"@types/legacy","version":"1.0.0"}"#,
        ),
        (
            "salp/.local/types/npm/@types/legacy/index.d.ts",
            "export const available: true;",
        ),
    ]);
    no_errors(&acquire_sources(&mut sources, &host).await);
    assert!(host.0.lock().unwrap().fetches.is_empty());
}

#[tokio::test]
async fn transitive_dependencies_can_select_a_distinct_nested_version() {
    let host = Host::default();
    host.add(
        "a",
        "1.0.0",
        "import 'b'; export const a: 1;",
        json!({"b":"^1.0.0"}),
    );
    host.add(
        "b",
        "1.0.0",
        "import 'a'; export const b: 1;",
        json!({"a":"^2.0.0"}),
    );
    host.add("a", "2.0.0", "export const a: 2;", json!({}));
    let mut sources = capture(&[
        ("main.ts", "import 'a';"),
        ("package.json", r#"{"dependencies":{"a":"1.0.0"}}"#),
    ]);
    no_errors(&acquire_sources(&mut sources, &host).await);
    assert!(sources.files["salp/.local/types/npm/a/index.d.ts"].contains("a: 1"));
    assert!(
        sources.files["salp/.local/types/npm/a/node_modules/b/node_modules/a/index.d.ts"]
            .contains("a: 2")
    );
}

#[tokio::test]
async fn packs_select_their_own_versions_and_follow_their_manifest() {
    let host = Host::default();
    host.add(
        "@minecraft/server",
        "1.18.0",
        "export const first: true;",
        json!({}),
    );
    let mut sources = capture(&[
        ("BP/main.ts", "import '@minecraft/server';"),
        (
            "BP/manifest.json",
            r#"{"dependencies":[{"module_name":"@minecraft/server","version":"1.18.0"}]}"#,
        ),
    ]);
    no_errors(&acquire_sources(&mut sources, &host).await);
    // A newly published version must refresh an otherwise warm packument.
    host.add(
        "@minecraft/server",
        "2.0.0",
        "export const second: true;",
        json!({}),
    );
    sources.files.insert(
        "BP/manifest.json".into(),
        r#"{"dependencies":[{"module_name":"@minecraft/server","version":"2.0.0"}]}"#.into(),
    );
    sources
        .files
        .insert("Other/main.ts".into(), "import '@minecraft/server';".into());
    sources.files.insert(
        "Other/manifest.json".into(),
        r#"{"dependencies":[{"module_name":"@minecraft/server","version":"1.18.0"}]}"#.into(),
    );
    let report = acquire_sources(&mut sources, &host).await;
    no_errors(&report);
    assert!(report
        .removed_paths
        .contains(&"salp/.local/types/BP/@minecraft/server/index.d.ts".into()));
    assert!(sources.files["salp/.local/types/BP/@minecraft/server/index.d.ts"].contains("second"));
    assert!(
        sources.files["salp/.local/types/Other/@minecraft/server/index.d.ts"].contains("first")
    );
}

#[tokio::test]
async fn npm_aliases_and_semver_ranges_use_tarball_identity() {
    let host = Host::default();
    host.add("actual", "1.9.0", "export const v: 19;", json!({}));
    host.add("actual", "1.10.0", "export const v: 110;", json!({}));
    host.add("actual", "2.0.0", "export const v: 2;", json!({}));
    let mut sources = capture(&[
        ("main.ts", "import {v} from 'alias';"),
        (
            "package.json",
            r#"{"dependencies":{"alias":"npm:actual@^1.0.0"}}"#,
        ),
    ]);
    no_errors(&acquire_sources(&mut sources, &host).await);
    assert!(sources.files["salp/.local/types/npm/alias/index.d.ts"].contains("110"));
    assert!(!sources
        .files
        .contains_key("salp/.local/types/npm/actual/index.d.ts"));
}

#[tokio::test]
async fn javascript_packages_can_use_definitely_typed_without_running_implementation() {
    let host = Host::default();
    host.add(
        "@types/legacy",
        "1.0.0",
        "export const legacy: true;",
        json!({}),
    );
    let manifest = r#"{"name":"legacy","version":"1.0.0","main":"index.js"}"#;
    let bytes = tgz(&[
        ("package/package.json", manifest.as_bytes(), b'0'),
        ("package/index.js", b"process.exit(99)", b'0'),
    ]);
    let package = published("legacy", "1.0.0", &bytes);
    {
        let mut state = host.0.lock().unwrap();
        state.responses.insert(
            "https://registry.npmjs.org/legacy".into(),
            json!({"versions":{"1.0.0":package},"dist-tags":{"latest":"1.0.0"}})
                .to_string()
                .into_bytes(),
        );
        state.responses.insert(tarball("legacy", "1.0.0"), bytes);
    }
    let mut sources = capture(&[("main.ts", "import 'legacy';")]);
    no_errors(&acquire_sources(&mut sources, &host).await);
    assert!(sources
        .files
        .contains_key("salp/.local/types/npm/@types/legacy/index.d.ts"));
}

#[tokio::test]
async fn tsconfig_aliases_and_non_import_strings_do_not_fetch() {
    let host = Host::default();
    let mut sources = capture(&[
        (
            "main.ts",
            "import 'local/types'; const s = `\n/// <reference types=\"fake\" />\n`; // import 'fake';",
        ),
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"paths":{"local/*":["src/*"]}}}"#,
        ),
        ("src/types.ts", "export {};"),
    ]);
    no_errors(&acquire_sources(&mut sources, &host).await);
    assert!(host.0.lock().unwrap().fetches.is_empty());
    let mut custom = capture(&[
        ("main.ts", "import 'local/types'; import 'utils';"),
        ("custom.json", r#"{"extends":"./configs/base"}"#),
        (
            "configs/base.json",
            r#"{"compilerOptions":{"paths":{"local/*":["../src/*"]},"baseUrl":"../src"}}"#,
        ),
        ("src/utils.ts", "export const utils = true;"),
        ("src/types.ts", "export {};"),
        (
            "unused/tsconfig.json",
            r#"{"compilerOptions":{"types":["must-not-fetch"]}}"#,
        ),
    ]);
    custom.config = Some("custom.json".into());
    no_errors(&acquire_sources(&mut custom, &host).await);
    assert!(host.0.lock().unwrap().fetches.is_empty());
}

#[tokio::test]
async fn wildcard_paths_fall_back_to_imported_npm_packages_when_targets_are_missing() {
    let host = Host::default();
    host.add(
        "@minecraft/server",
        "1.18.0",
        "export const world: true;",
        json!({}),
    );
    let mut sources = capture(&[
        (
            "BP/main.ts",
            "import '@minecraft/server'; import 'local-helper';",
        ),
        (
            "BP/manifest.json",
            r#"{"dependencies":[{"module_name":"@minecraft/server","version":"1.18.0"}]}"#,
        ),
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"baseUrl":".","paths":{"*":["generated/*","src/*"]}}}"#,
        ),
        ("src/local-helper.ts", "export {};"),
    ]);
    let report = acquire_sources(&mut sources, &host).await;
    no_errors(&report);
    assert_eq!(report.packages, 1);
    assert!(sources
        .files
        .contains_key("salp/.local/types/BP/@minecraft/server/index.d.ts"));
    let state = host.0.lock().unwrap();
    assert_eq!(state.fetches.len(), 2);
    assert!(state
        .fetches
        .iter()
        .all(|url| url.contains("@minecraft%2fserver")));
}

#[tokio::test]
async fn offline_missing_declarations_report_failure_without_mutating_authored_sources() {
    let host = Host::default();
    host.0.lock().unwrap().offline = true;
    let mut sources = capture(&[
        ("main.ts", "import '@minecraft/server';"),
        (
            "manifest.json",
            r#"{"dependencies":[{"module_name":"@minecraft/server","version":"1.18.0"}]}"#,
        ),
    ]);
    let original = sources.clone();
    let report = acquire_sources(&mut sources, &host).await;
    assert!(report
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.message.contains("offline")));
    assert_eq!(sources, original);
}

#[tokio::test]
async fn cache_failures_are_warnings_and_integrity_failures_never_publish() {
    let host = Host::default();
    host.add("example", "1.0.0", "export const x: true;", json!({}));
    host.0.lock().unwrap().broken_cache = true;
    let mut sources = capture(&[("main.ts", "import 'example';")]);
    let report = acquire_sources(&mut sources, &host).await;
    no_errors(&report);
    assert!(!report.diagnostics.is_empty());
    assert!(sources
        .files
        .contains_key("salp/.local/types/npm/example/index.d.ts"));
    let host = Host::default();
    host.add("example", "1.0.0", "export const x: true;", json!({}));
    {
        let mut state = host.0.lock().unwrap();
        let key = state
            .responses
            .keys()
            .find(|key| key.ends_with(".tgz"))
            .unwrap()
            .clone();
        state.responses.get_mut(&key).unwrap()[0] ^= 1;
    }
    let mut sources = capture(&[("main.ts", "import 'example';")]);
    let report = acquire_sources(&mut sources, &host).await;
    assert!(report
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.message.contains("integrity")));
    assert!(!sources.files.keys().any(|path| path.starts_with("salp/")));
}

#[test]
fn ranges_select_the_same_versions_as_npm() {
    let versions = [
        "0.0.0", "0.5.0", "1.0.0", "1.2.0", "1.2.4", "1.3.0", "2.1.0",
    ];
    let mut metadata = json!({"versions": {}});
    for version in versions {
        metadata["versions"][version] = json!({"name": "x", "version": version,
            "dist": {"tarball": "https://registry.npmjs.org/x.tgz", "integrity": "sha512-A"}});
    }
    let metadata = JsonDocument::parse(metadata.to_string());
    for (range, version) in [
        ("<=1.2", Some("1.2.4")),
        ("<=1", Some("1.3.0")),
        ("", Some("2.1.0")),
        ("1.2.3 ||", Some("2.1.0")),
        ("^*", Some("2.1.0")),
        ("~*", Some("2.1.0")),
        ("~1.x.3", Some("1.3.0")),
        ("=*", Some("2.1.0")),
        ("<=*", Some("2.1.0")),
        (">*", None),
        ("> 1.2.0 <1.3", Some("1.2.4")),
        ("0.5 - 1.2.0", Some("1.2.0")),
        ("^0.5", Some("0.5.0")),
        (">=*.5", None),
        ("x.2", None),
        ("1.2.0 latest", None),
        ("01", None),
        ("^1 ^0", None),
        // Numbers too large for npm, which `+ 1` must not overflow.
        ("18446744073709551615", None),
        ("<=1.18446744073709551615", None),
        ("1 - 18446744073709551615", None),
        ("^1.x.18446744073709551615", Some("1.3.0")),
    ] {
        let selected = select(&metadata, "x", range, false, None).ok();
        let selected = selected.map(|selected| selected.package.version);
        assert_eq!(selected.as_deref(), version, "`{range}`");
    }
}

#[test]
fn beta_manifests_select_highest_semantic_suffix_and_metadata_cannot_redirect_identity() {
    let metadata = json!({"versions":{
        "2.0.0-beta.1.9.0-stable":{"name":"@minecraft/server","version":"2.0.0-beta.1.9.0-stable","dist":{"tarball":"https://registry.npmjs.org/a.tgz","integrity":"sha512-A"}},
        "2.0.0-beta.1.10.0-stable":{"name":"@minecraft/server","version":"2.0.0-beta.1.10.0-stable","dist":{"tarball":"https://registry.npmjs.org/b.tgz","integrity":"sha512-A"}}
    }});
    // Numeric prerelease components compare numerically, not lexically.
    let metadata = JsonDocument::parse(metadata.to_string());
    let selected = select(&metadata, "@minecraft/server", "2.0.0-beta", true, None).unwrap();
    assert_eq!(selected.package.version, "2.0.0-beta.1.10.0-stable");
    let wrong = json!({"versions":{"1.0.0":{"name":"x","version":"2.0.0","dist":{"tarball":"https://registry.npmjs.org/x.tgz","integrity":"sha512-A"}}}});
    let wrong = JsonDocument::parse(wrong.to_string());
    assert!(select(&wrong, "x", "1.0.0", false, None).is_err());
}

#[tokio::test]
async fn a_missing_game_build_rechecks_cached_metadata() {
    let host = Host::default();
    let name = "@minecraft/server";
    host.add(name, "2.1.0-beta.1.21.80-stable", "export {};", json!({}));
    let original = capture(&[
        (
            "config.json",
            r#"{"name":"t","targetVersion":"1.21.90","packs":{}}"#,
        ),
        (
            "BP/manifest.json",
            r#"{"dependencies":[{"module_name":"@minecraft/server","version":"2.1.0-beta"}]}"#,
        ),
        ("BP/scripts/main.ts", "import '@minecraft/server';"),
    ]);
    let url = "https://registry.npmjs.org/@minecraft%2fserver";
    let metadata_fetches = || {
        let state = host.0.lock().unwrap();
        state.fetches.iter().filter(|fetch| *fetch == url).count()
    };
    let inexact = |report: &AcquisitionReport| {
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("for Minecraft 1.21.90"))
    };
    assert!(inexact(
        &acquire_sources(&mut original.clone(), &host).await
    ));
    // Just checked: the closest build is used without asking npm again.
    assert!(inexact(
        &acquire_sources(&mut original.clone(), &host).await
    ));
    assert_eq!(metadata_fetches(), 1);

    // An expired offline fallback already tried the registry this run.
    {
        let mut state = host.0.lock().unwrap();
        let metadata = state.responses[url].clone();
        state.cache.insert(
            format!("{NPM_PARTITION}:{CACHE_SCHEMA}/metadata/{name}"),
            CachedMetadata::encode(0, &metadata),
        );
        state.offline = true;
    }
    assert!(inexact(
        &acquire_sources(&mut original.clone(), &host).await
    ));
    assert_eq!(metadata_fetches(), 2, "one offline attempt");

    // The build is published while the metadata cache is still valid.
    let age_metadata = || {
        let mut state = host.0.lock().unwrap();
        let metadata = state.responses[url].clone();
        state.cache.insert(
            format!("{NPM_PARTITION}:{CACHE_SCHEMA}/metadata/{name}"),
            CachedMetadata::encode(now_ms() - INEXACT_TTL_MS - 1, &metadata),
        );
    };
    age_metadata();
    host.0.lock().unwrap().offline = true;
    let report = acquire_sources(&mut original.clone(), &host).await;
    no_errors(&report);
    assert!(inexact(&report), "offline keeps the closest build");
    host.0.lock().unwrap().offline = false;
    host.add(name, "2.1.0-beta.1.21.90-stable", "export {};", json!({}));
    assert!(!inexact(
        &acquire_sources(&mut original.clone(), &host).await
    ));
}

#[test]
fn beta_manifests_select_the_build_for_the_target_game_version() {
    let entry = |version: &str| json!({"name":"@minecraft/server","version":version,"dist":{"tarball":"https://registry.npmjs.org/a.tgz","integrity":"sha512-A"}});
    let metadata = json!({"versions":{
        "2.1.0-beta.1.21.80-stable": entry("2.1.0-beta.1.21.80-stable"),
        "2.1.0-beta.1.21.90-stable": entry("2.1.0-beta.1.21.90-stable"),
        "2.1.0-beta.1.21.100-preview.20": entry("2.1.0-beta.1.21.100-preview.20"),
        "2.1.0": entry("2.1.0")
    }});
    let metadata = JsonDocument::parse(metadata.to_string());
    let pick = |target: &str| {
        let target = GameBuild::parse_target(target).unwrap();
        let selected = select(
            &metadata,
            "@minecraft/server",
            "2.1.0-beta",
            true,
            Some(&target),
        )
        .unwrap();
        (selected.package.version, selected.inexact)
    };
    assert_eq!(pick("1.21.90"), ("2.1.0-beta.1.21.90-stable".into(), false));
    assert_eq!(pick("1.21.85"), ("2.1.0-beta.1.21.80-stable".into(), true));
    assert_eq!(
        pick("1.21.100.20"),
        ("2.1.0-beta.1.21.100-preview.20".into(), false)
    );
    // Every build is newer than the target: the closest one after it.
    assert_eq!(pick("1.21.0"), ("2.1.0-beta.1.21.80-stable".into(), true));
    // Exact versions are never redirected.
    let target = GameBuild::parse_target("1.21.80").unwrap();
    let exact = select(&metadata, "@minecraft/server", "2.1.0", true, Some(&target)).unwrap();
    assert_eq!(exact.package.version, "2.1.0");
}

#[tokio::test]
async fn target_version_picks_the_game_build_and_partitions_its_cache() {
    let host = Host::default();
    host.add(
        "@minecraft/server",
        "2.1.0-beta.1.21.90-stable",
        "export const build: 90;",
        json!({}),
    );
    host.add(
        "@minecraft/server",
        "2.1.0-beta.1.21.100-preview.20",
        "export const build: 100;",
        json!({}),
    );
    let mut sources = capture(&[
        (
            "config.json",
            r#"{"name":"t","targetVersion":"1.21.90","packs":{}}"#,
        ),
        (
            "BP/manifest.json",
            r#"{"dependencies":[{"module_name":"@minecraft/server","version":"2.1.0-beta"}]}"#,
        ),
        (
            "BP/scripts/main.ts",
            "import { build } from '@minecraft/server';",
        ),
    ]);
    let report = acquire_sources(&mut sources, &host).await;
    no_errors(&report);
    assert!(sources
        .files
        .values()
        .any(|text| text.contains("build: 90")));
    let state = host.0.lock().unwrap();
    assert!(state
        .cache
        .keys()
        .any(|key| key.starts_with("stable_1.21.90:")));
    assert!(state.cache.keys().any(|key| key.starts_with("npm:")));
    assert!(!state.cache.keys().any(|key| key.starts_with("preview_")));
}

#[tokio::test]
async fn without_a_target_version_scripts_get_no_preview_build() {
    let host = Host::default();
    let name = "@minecraft/server";
    let stable = salp_project_config::latest_stable().unwrap();
    let stable = format!("2.1.0-beta.{stable}-stable");
    // This API has no build for the stable version, which is no reason to warn.
    let other = "2.2.0-beta.98.0.0-stable";
    host.add(name, other, "export {};", json!({}));
    host.add(name, &stable, "export {};", json!({}));
    host.add(
        name,
        "2.1.0-beta.99.0.0-preview.20",
        "export {};",
        json!({}),
    );
    for (config, api, build) in [
        (r#"{"name":"t","packs":{}}"#, "2.1.0-beta", stable.as_str()),
        (
            r#"{"name":"t","targetVersion":"","packs":{}}"#,
            "2.1.0-beta",
            &stable,
        ),
        (r#"{"name":"t","packs":{}}"#, "2.2.0-beta", other),
    ] {
        let manifest = format!(
            r#"{{"dependencies":[{{"module_name":"@minecraft/server","version":"{api}"}}]}}"#
        );
        let mut sources = capture(&[
            ("config.json", config),
            ("BP/manifest.json", &manifest),
            ("BP/scripts/main.ts", "import '@minecraft/server';"),
        ]);
        let report = acquire_sources(&mut sources, &host).await;
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
        let package = sources
            .files
            .iter()
            .find(|(path, _)| path.ends_with("@minecraft/server/package.json"))
            .map(|(_, text)| text.to_string())
            .unwrap();
        assert!(package.contains(build), "{config}: {package}");
    }
}

#[test]
fn archives_reject_traversal_links_duplicate_paths_and_manifest_confusion() {
    for (path, kind) in [
        ("package/../../outside", b'0'),
        ("/absolute", b'0'),
        ("package/evil", b'2'),
        ("package/a\\b", b'0'),
    ] {
        let bytes = tgz(&[(path, b"", kind)]);
        let package = package("safe", "1.0.0", &bytes);
        assert!(archive::decode(&package, &bytes).is_err(), "{path}");
    }
    let manifest = br#"{"name":"safe","version":"1.0.0"}"#;
    let bytes = tgz(&[
        ("package/package.json", manifest, b'0'),
        ("package/index.d.ts", b"export {};", b'0'),
        ("package/index.d.ts", b"export {};", b'0'),
    ]);
    assert!(archive::decode(&package("safe", "1.0.0", &bytes), &bytes)
        .unwrap_err()
        .contains("duplicate"));
    let bytes = tgz(&[(
        "package/package.json",
        br#"{"name":"different","version":"1.0.0"}"#,
        b'0',
    )]);
    assert!(archive::decode(&package("safe", "1.0.0", &bytes), &bytes).is_err());
}

#[test]
fn definitely_typed_archive_roots_are_supported_without_accepting_mixed_roots() {
    let manifest = br#"{"name":"@types/node","version":"26.6.6","types":"index.d.ts"}"#;
    let bytes = tgz(&[
        ("node", b"", b'5'),
        ("node/package.json", manifest, b'0'),
        ("node/index.d.ts", b"export {};", b'0'),
    ]);
    let result = archive::decode(&package("@types/node", "26.6.6", &bytes), &bytes).unwrap();
    assert!(result.files.contains_key("index.d.ts"));
    for entries in [
        vec![
            ("node/package.json", manifest.as_slice(), b'0'),
            ("package/index.d.ts", b"export {};".as_slice(), b'0'),
        ],
        vec![("other/package.json", manifest.as_slice(), b'0')],
    ] {
        let bytes = tgz(&entries);
        assert!(archive::decode(&package("@types/node", "26.6.6", &bytes), &bytes).is_err());
    }
}

#[tokio::test]
async fn acquisition_follows_configured_roots_and_imported_excluded_local_modules() {
    let host = Host::default();
    host.add("included", "1.0.0", "export {};", json!({}));
    host.add("transitive", "1.0.0", "export {};", json!({}));
    host.add("reference-transitive", "1.0.0", "export {};", json!({}));
    host.add("@types/root-types", "1.0.0", "export {};", json!({}));
    let mut sources = capture(&[
        (
            "tsconfig.json",
            r#"{"extends":"./config/base.json","include":["scripts/**/*.ts"],"exclude":["shared/**"]}"#,
        ),
        (
            "config/base.json",
            r#"{"compilerOptions":{"moduleResolution":"bundler","module":"esnext","paths":{"@local/*":["../shared/*"]},"types":["root-types"]}}"#,
        ),
        (
            "scripts/main.ts",
            "/// <reference path=\"../types/globals.d.ts\" />\nimport 'included'; import '@local/helper';",
        ),
        ("shared/helper.ts", "import 'transitive';"),
        ("types/globals.d.ts", "import 'reference-transitive';"),
        ("tsconfig.tools.json", r#"{"compilerOptions":{"types":["never-fetch-other-program"]}}"#),
        ("eslint.config.mjs", "import 'never-fetch-eslint';"),
        ("just.config.ts", "import 'never-fetch-build';"),
    ]);
    let report = acquire_sources(&mut sources, &host).await;
    no_errors(&report);
    assert_eq!(report.packages, 4);
    assert!(host
        .0
        .lock()
        .unwrap()
        .fetches
        .iter()
        .all(|url| !url.contains("never-fetch")));
}

#[tokio::test]
async fn metadata_larger_than_eight_mebibytes_remains_bounded_and_cacheable() {
    let host = Host::default();
    host.add("history", "1.0.0", "export {};", json!({}));
    let url = "https://registry.npmjs.org/history";
    {
        let mut state = host.0.lock().unwrap();
        let mut metadata: Value = serde_json::from_slice(&state.responses[url]).unwrap();
        metadata["history"] = json!("x".repeat(9 * 1024 * 1024));
        state
            .responses
            .insert(url.into(), serde_json::to_vec(&metadata).unwrap());
    }
    let original = capture(&[("main.ts", "import 'history';")]);
    let mut sources = original.clone();
    no_errors(&acquire_sources(&mut sources, &host).await);
    host.0.lock().unwrap().offline = true;
    let mut sources = original;
    no_errors(&acquire_sources(&mut sources, &host).await);
    let bytes = vec![b' '; MAX_METADATA + 1];
    host.0.lock().unwrap().responses.insert(url.into(), bytes);
    host.0.lock().unwrap().offline = false;
    host.0.lock().unwrap().cache.clear();
    let mut sources = capture(&[("main.ts", "import 'history';")]);
    let report = acquire_sources(&mut sources, &host).await;
    assert!(report
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.message.contains("too large")));
}

#[test]
fn definitely_typed_legacy_versioned_roots_preserve_package_identity() {
    for (name, version, root) in [
        ("@types/node", "14.18.63", "node v14.18"),
        ("@types/yargs-parser", "20.2.2", "yargs-parser v20.2"),
    ] {
        let manifest = json!({"name":name,"version":version}).to_string();
        let package_path = format!("{root}/package.json");
        let declaration_path = format!("{root}/index.d.ts");
        let bytes = tgz(&[
            (root, b"", b'5'),
            (&package_path, manifest.as_bytes(), b'0'),
            (&declaration_path, b"export {};", b'0'),
        ]);
        assert!(archive::decode(&package(name, version, &bytes), &bytes)
            .unwrap()
            .files
            .contains_key("index.d.ts"));
        assert!(archive::decode(&package(name, "99.0.0", &bytes), &bytes).is_err());
    }
    assert_eq!(
        plan::imports(
            "node.d.ts",
            "import 'async_hooks'; import 'inspector'; import 'node:inspector/promises';"
        ),
        BTreeSet::from(["@types/node".to_owned()])
    );
}

#[test]
fn range_based_has_declarations_respects_package_boundaries() {
    let sources = capture(&[
        (
            "node_modules/foo/package.json",
            r#"{"name":"foo","version":"1.0.0"}"#,
        ),
        ("node_modules/foo-bar/index.d.ts", "export {};"),
        ("node_modules/foo_bar/index.d.ts", "export {};"),
        (
            "node_modules/foo/node_modules/nested/index.d.ts",
            "export {};",
        ),
        (
            "node_modules/bar/package.json",
            r#"{"name":"bar","version":"1.0.0"}"#,
        ),
        ("node_modules/bar/types/index.d.mts", "export {};"),
    ]);
    assert!(!has_declarations(&sources, "node_modules/foo"));
    assert!(has_declarations(&sources, "node_modules/foo-bar"));
    assert!(has_declarations(&sources, "node_modules/foo_bar"));
    assert!(has_declarations(&sources, "node_modules/bar"));
}

#[tokio::test]
async fn acquisition_deduplicates_manifest_and_program_planning_across_many_scripts() {
    let host = Host::default();
    host.add(
        "@minecraft/server",
        "1.18.0",
        "import { Common } from '@minecraft/common';\nexport const world: Common;",
        json!({"@minecraft/common": "^1.0.0"}),
    );
    host.add(
        "@minecraft/common",
        "1.2.0",
        "export interface Common { readonly ok: true }",
        json!({}),
    );
    let mut files = BTreeMap::from([
        (
            "tsconfig.json".into(),
            r#"{"compilerOptions":{"paths":{"@local/*":["BP/scripts/shared/*"]}},"include":["BP/scripts/**/*.ts"]}"#
                .into(),
        ),
        (
            "BP/manifest.json".into(),
            r#"{"dependencies":[{"module_name":"@minecraft/server","version":"1.18.0"}]}"#.into(),
        ),
        (
            "BP/scripts/shared/util.ts".into(),
            "export const util = 1;".into(),
        ),
    ]);
    for i in 0..20 {
        files.insert(
            format!("BP/scripts/mod_{i}.ts"),
            "import { world } from '@minecraft/server';\nimport { util } from '@local/util';\nexport const v = [world, util];"
                .into(),
        );
    }
    let mut sources = Sources {
        files,
        config: None,
    };
    let requests = Planner::new(&sources).initial(&sources);
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].from, "BP/manifest.json");
    let report = acquire_sources(&mut sources, &host).await;
    no_errors(&report);
    assert_eq!(report.packages, 2);
    assert!(sources
        .files
        .contains_key("salp/.local/types/BP/@minecraft/server/index.d.ts"));
    assert!(sources.files.contains_key(
        "salp/.local/types/BP/@minecraft/server/node_modules/@minecraft/common/index.d.ts"
    ));
    // Re-running acquisition cleanly removes and re-acquires owned files.
    let second = acquire_sources(&mut sources, &host).await;
    no_errors(&second);
    assert!(second
        .removed_paths
        .contains(&"salp/.local/types/BP/@minecraft/server/index.d.ts".to_owned()));
}

#[tokio::test]
async fn acquisition_regression_retries_expired_metadata_after_reconnecting() {
    let host = Host::default();
    host.add("lib", "1.0.0", "export const version: 1;", json!({}));
    let project = capture(&[("main.ts", "import 'lib';")]);
    let mut sources = project.clone();
    no_errors(&acquire_sources(&mut sources, &host).await);
    {
        let mut state = host.0.lock().unwrap();
        let data = state.responses["https://registry.npmjs.org/lib"].clone();
        state.cache.insert(
            format!("{NPM_PARTITION}:{CACHE_SCHEMA}/metadata/lib"),
            CachedMetadata::encode(0, &data),
        );
        state.offline = true;
    }
    let memo = AcquisitionMemo::default();
    let mut offline = project.clone();
    no_errors(&acquire_sources_with_memo(&mut offline, &host, &memo, false).await);
    let path = "salp/.local/types/npm/lib/index.d.ts";
    assert!(offline.files[path].contains("version: 1"));
    host.0.lock().unwrap().offline = false;
    host.add("lib", "2.0.0", "export const version: 2;", json!({}));
    let mut online = project;
    // The version that was picked first stays until the user updates.
    for (update, version) in [(false, 1), (true, 2), (false, 2)] {
        no_errors(&acquire_sources_with_memo(&mut online, &host, &memo, update).await);
        assert!(online.files[path].contains(&format!("version: {version}")));
    }
    // A new process reads the same choice from the cache.
    no_errors(&acquire_sources(&mut online, &host).await);
    assert!(online.files[path].contains("version: 2"));
}

#[tokio::test]
async fn acquisition_regression_forgets_expired_metadata_for_unrelated_projects() {
    let host = Host::default();
    host.add("fresh", "1.0.0", "export {};", json!({}));
    let memo = AcquisitionMemo::default();
    let old = metadata_document(br#"{"name":"old","versions":{}}"#).unwrap();
    memo.state()
        .metadata
        .insert("old".into(), (0, Arc::new(old)));
    let mut sources = capture(&[("main.ts", "import 'fresh';")]);
    no_errors(&acquire_sources_with_memo(&mut sources, &host, &memo, false).await);
    let state = memo.state();
    assert!(state.metadata.contains_key("fresh"));
    assert!(!state.metadata.contains_key("old"));
}

#[tokio::test]
async fn acquisition_regression_aliases_match_the_package_name_as_well_as_version() {
    for alias in ["alias", "@types/alias"] {
        let host = Host::default();
        host.add("first", "1.0.0", "export const first: true;", json!({}));
        host.add("second", "1.0.0", "export const second: true;", json!({}));
        host.add(
            "parent",
            "1.0.0",
            &format!("import '{alias}';"),
            json!({(alias):"npm:second@1.0.0"}),
        );
        let mut sources = capture(&[
            ("main.ts", &format!("import '{alias}'; import 'parent';")),
            (
                "package.json",
                &json!({"dependencies":{(alias):"npm:first@1.0.0","parent":"1.0.0"}}).to_string(),
            ),
        ]);
        no_errors(&acquire_sources(&mut sources, &host).await);
        assert!(
            sources.files[&format!("salp/.local/types/npm/{alias}/index.d.ts")].contains("first")
        );
        let path = format!("salp/.local/types/npm/parent/node_modules/{alias}/index.d.ts");
        assert!(
            sources
                .files
                .get(&path)
                .is_some_and(|text| text.contains("second")),
            "{path}"
        );
    }
}

#[tokio::test]
async fn acquisition_regression_visits_both_installed_package_roots() {
    let host = Host::default();
    for name in ["one", "two"] {
        host.add(name, "1.0.0", "export {};", json!({}));
    }
    let mut sources = capture(&[
        ("a/main.ts", "import 'lib';"),
        ("b/main.ts", "import 'lib';"),
        ("a/node_modules/lib/index.d.ts", "import 'one';"),
        ("b/node_modules/lib/index.d.ts", "import 'two';"),
    ]);
    no_errors(&acquire_sources(&mut sources, &host).await);
    for name in ["one", "two"] {
        let path = format!("salp/.local/types/npm/{name}/index.d.ts");
        assert!(sources.files.contains_key(&path), "{path}");
    }
}

#[tokio::test]
async fn separate_projects_can_use_different_types_for_a_shared_js_package() {
    let host = Host::default();
    host.add("@types/lib", "1.0.0", "export type V = 1;", json!({}));
    host.add("@types/lib", "2.0.0", "export type V = 2;", json!({}));
    for explicit in [false, true] {
        let manifest = |version: &str| {
            let mut deps = json!({"@types/lib": version});
            if explicit {
                deps["lib"] = json!("1");
            }
            json!({"dependencies": deps}).to_string()
        };
        let mut sources = capture(&[
            (
                "node_modules/lib/package.json",
                r#"{"name":"lib","version":"1.0.0"}"#,
            ),
            ("a/main.ts", "import 'lib';"),
            ("b/main.ts", "import 'lib';"),
            ("a/manifest.json", PACK),
            ("b/manifest.json", PACK),
            ("a/package.json", &manifest("1.0.0")),
            ("b/package.json", &manifest("2.0.0")),
        ]);
        no_errors(&acquire_sources(&mut sources, &host).await);
        for (root, version) in [("a", 1), ("b", 2)] {
            let path = format!("salp/.local/types/{root}/@types/lib/index.d.ts");
            assert_eq!(
                sources.files.get(&path).map(AsRef::as_ref),
                Some(format!("export type V = {version};").as_str()),
                "{path}, explicit lib dependency: {explicit}"
            );
        }
    }
}

#[tokio::test]
async fn shared_fallback_counts_once_toward_the_package_limit() {
    let host = Host::default();
    host.add("@types/lib", "1.0.0", "export {};", json!({}));
    let mut sources = capture(&[]);
    for i in 0..MAX_PACKAGES {
        sources
            .files
            .insert(format!("{i}/main.ts"), "import 'lib';".into());
        sources.files.insert(
            format!("{i}/node_modules/lib/package.json"),
            r#"{"name":"lib","version":"1.0.0"}"#.into(),
        );
    }
    let report = acquire_sources(&mut sources, &host).await;
    no_errors(&report);
    assert_eq!(report.packages, 1);
    assert!(sources
        .files
        .contains_key("salp/.local/types/npm/@types/lib/index.d.ts"));
}

#[tokio::test]
async fn local_types_stub_does_not_consume_a_shared_fallback() {
    let host = Host::default();
    host.add("@types/lib", "1.0.0", "export {};", json!({}));
    let package = r#"{"dependencies":{"lib":"1"}}"#;
    let mut sources = capture(&[
        (
            "node_modules/lib/package.json",
            r#"{"name":"lib","version":"1.0.0"}"#,
        ),
        (
            "a/node_modules/@types/lib/package.json",
            r#"{"name":"@types/lib","version":"0.0.1"}"#,
        ),
        ("a/main.ts", "import 'lib';"),
        ("b/main.ts", "import 'lib';"),
        ("a/package.json", package),
        ("b/package.json", package),
    ]);
    no_errors(&acquire_sources(&mut sources, &host).await);
    assert!(sources
        .files
        .contains_key("salp/.local/types/npm/@types/lib/index.d.ts"));
}

#[tokio::test]
async fn separate_projects_share_one_offline_attempt_per_acquisition() {
    let host = Host::default();
    host.add("lib", "1.0.0", "export {};", json!({}));
    let package = r#"{"dependencies":{"lib":"^1.0.0"}}"#;
    let project = capture(&[
        ("a/main.ts", "import 'lib';"),
        ("b/main.ts", "import 'lib';"),
        ("a/manifest.json", PACK),
        ("b/manifest.json", PACK),
        ("a/package.json", package),
        ("b/package.json", package),
    ]);
    no_errors(&acquire_sources(&mut project.clone(), &host).await);
    {
        let mut state = host.0.lock().unwrap();
        let data = state.responses["https://registry.npmjs.org/lib"].clone();
        state.cache.insert(
            format!("{NPM_PARTITION}:{CACHE_SCHEMA}/metadata/lib"),
            CachedMetadata::encode(0, &data),
        );
        state.cache.retain(|key, _| !key.contains("/choice/"));
        state.offline = true;
        state.fetches.clear();
    }
    let memo = AcquisitionMemo::default();
    for _ in 1..=2 {
        let mut sources = project.clone();
        no_errors(&acquire_sources_with_memo(&mut sources, &host, &memo, false).await);
        assert!(sources
            .files
            .contains_key("salp/.local/types/b/lib/index.d.ts"));
        assert_eq!(
            host.0.lock().unwrap().fetches.len(),
            1,
            "later acquisitions use the chosen version"
        );
    }
}

#[tokio::test]
async fn a_local_js_fallback_does_not_hide_another_projects_installed_declarations() {
    let host = Host::default();
    host.add("@types/lib", "1.0.0", "export {};", json!({}));
    host.add("helper", "1.0.0", "export {};", json!({}));
    let mut sources = capture(&[
        ("a/main.ts", "import 'lib';"),
        (
            "a/node_modules/lib/package.json",
            r#"{"name":"lib","version":"1.0.0"}"#,
        ),
        ("b/main.ts", "import 'lib';"),
        ("b/package.json", r#"{"dependencies":{"lib":"latest"}}"#),
        ("node_modules/lib/index.d.ts", "import 'helper';"),
    ]);
    no_errors(&acquire_sources(&mut sources, &host).await);
    assert!(sources
        .files
        .contains_key("salp/.local/types/npm/@types/lib/index.d.ts"));
    assert!(sources
        .files
        .contains_key("salp/.local/types/npm/helper/index.d.ts"));
}

#[tokio::test]
async fn an_overlapping_acquisition_retries_another_runs_offline_fallback() {
    let host = Host::default();
    host.add("lib", "1.0.0", "export {};", json!({}));
    let memo = AcquisitionMemo::default();
    let mut online = Acquirer {
        host: &host,
        memo: &memo,
        offline: BTreeMap::new(),
        target: None,
        update: false,
        updated: BTreeSet::new(),
        unreachable: None,
        report: AcquisitionReport::default(),
    };
    // A concurrent offline request publishes its fallback after this run began.
    let old = metadata_document(br#"{"versions":{}}"#).unwrap();
    memo.state()
        .metadata
        .insert("lib".into(), (0, Arc::new(old)));
    online.metadata("lib", "main.ts", false).await.unwrap();
    assert_eq!(
        host.0.lock().unwrap().fetches.len(),
        1,
        "retry another run's fallback"
    );
}

#[tokio::test]
async fn pruning_in_another_project_preserves_this_runs_offline_result() {
    let host = Host::default();
    {
        let mut state = host.0.lock().unwrap();
        state.offline = true;
        state.cache.insert(
            format!("{NPM_PARTITION}:{CACHE_SCHEMA}/metadata/lib"),
            CachedMetadata::encode(0, br#"{"versions":{}}"#),
        );
    }
    let memo = AcquisitionMemo::default();
    let mut offline = Acquirer {
        host: &host,
        memo: &memo,
        offline: BTreeMap::new(),
        target: None,
        update: false,
        updated: BTreeSet::new(),
        unreachable: None,
        report: AcquisitionReport::default(),
    };
    offline.metadata("lib", "a/main.ts", false).await.unwrap();
    no_errors(&acquire_sources_with_memo(&mut capture(&[]), &host, &memo, false).await);
    offline.metadata("lib", "b/main.ts", false).await.unwrap();
    assert_eq!(
        host.0.lock().unwrap().fetches.len(),
        1,
        "preserve offline results during pruning"
    );
}

#[tokio::test]
async fn an_update_without_a_connection_keeps_the_chosen_version() {
    let host = Host::default();
    host.add("lib", "1.0.0", "export {};", json!({}));
    let mut sources = capture(&[("main.ts", "import 'lib';")]);
    no_errors(&acquire_sources(&mut sources, &host).await);
    host.0.lock().unwrap().offline = true;
    let memo = AcquisitionMemo::default();
    for update in [true, false] {
        no_errors(&acquire_sources_with_memo(&mut sources, &host, &memo, update).await);
        assert!(sources
            .files
            .contains_key("salp/.local/types/npm/lib/index.d.ts"));
    }
}

#[tokio::test]
async fn an_update_that_fails_keeps_the_chosen_version() {
    let host = Host::default();
    host.add("lib", "1.0.0", "export {};", json!({}));
    let mut sources = capture(&[("main.ts", "import 'lib';")]);
    let memo = AcquisitionMemo::default();
    no_errors(&acquire_sources_with_memo(&mut sources, &host, &memo, false).await);
    host.add("lib", "1.1.0", "export {};", json!({}));
    let archive = |url: &String, _: &mut Vec<u8>| !url.ends_with("1.1.0.tgz");
    host.0.lock().unwrap().responses.retain(archive);
    let report = acquire_sources_with_memo(&mut sources, &host, &memo, true).await;
    assert!(report.offline);
    no_errors(&acquire_sources_with_memo(&mut sources, &host, &memo, false).await);
    let package = &sources.files["salp/.local/types/npm/lib/package.json"];
    assert!(package.to_string().contains("1.0.0"), "{package:?}");
}

#[tokio::test]
async fn manifests_select_modules_before_a_script_imports_them() {
    let host = Host::default();
    let name = "@minecraft/server";
    host.add(
        name,
        "2.0.0",
        "import { Id } from '@minecraft/vanilla-data'; export const id: Id;",
        json!({"@minecraft/vanilla-data": ">=1.20.70"}),
    );
    host.add(name, "2.1.0-beta.1.21.90-stable", "export {};", json!({}));
    host.add(name, "2.2.0-beta.1.21.100-stable", "export {};", json!({}));
    for version in ["1.21.90", "1.21.100"] {
        host.add(
            "@minecraft/vanilla-data",
            version,
            "export type Id = 1;",
            json!({}),
        );
    }
    let run = |version: &str, script: &str| {
        let manifest = format!(
            r#"{{"modules":[{{"type":"data"}}],"dependencies":[{{"module_name":"{name}","version":"{version}"}}]}}"#
        );
        capture(&[
            (
                "config.json",
                r#"{"name":"t","targetVersion":"1.21.90","packs":{}}"#,
            ),
            ("BP/manifest.json", &manifest),
            ("BP/scripts/main.ts", script),
        ])
    };
    let installed = |sources: &Sources| {
        crate::installed_modules(sources)
            .into_iter()
            .map(|module| format!("{}@{}", module.name, module.version))
            .collect::<Vec<_>>()
    };
    let mut sources = run("2.0.0", "export {};");
    no_errors(&acquire_sources(&mut sources, &host).await);
    // The game's data is the one of the target, not the newest.
    assert_eq!(
        installed(&sources),
        ["@minecraft/server@2.0.0", "@minecraft/vanilla-data@1.21.90"]
    );
    // `beta` is the newest beta of the target.
    let mut sources = run("beta", "export {};");
    no_errors(&acquire_sources(&mut sources, &host).await);
    assert_eq!(
        installed(&sources),
        ["@minecraft/server@2.1.0-beta.1.21.90-stable"]
    );
    // The target has this module, but not this version.
    let mut sources = run("2.2.0-beta", "export {};");
    let report = acquire_sources(&mut sources, &host).await;
    assert_eq!(report.diagnostics.len(), 1, "{:?}", report.diagnostics);
    assert!(!report.diagnostics[0].warning);
    assert_eq!(
        report.diagnostics[0].message,
        "Minecraft 1.21.90 has no @minecraft/server 2.2.0-beta. Its version is 2.1.0-beta"
    );
    // A module that the manifest doesn't have is not fetched.
    host.0.lock().unwrap().fetches.clear();
    let mut sources = run("2.0.0", "import '@minecraft/server-net';");
    no_errors(&acquire_sources(&mut sources, &host).await);
    let state = host.0.lock().unwrap();
    assert!(!state.fetches.iter().any(|url| url.contains("server-net")));
}

#[tokio::test]
async fn one_finding_reports_every_download_without_a_connection() {
    let host = Host::default();
    host.0.lock().unwrap().offline = true;
    let mut sources = capture(&[
        ("BP/scripts/main.ts", "import 'lib'; import 'other';"),
        ("BP/manifest.json", SERVER),
    ]);
    let report = acquire_sources(&mut sources, &host).await;
    assert_eq!(report.diagnostics.len(), 1, "{:?}", report.diagnostics);
    let finding = &report.diagnostics[0];
    assert!(finding.warning);
    assert_eq!(finding.path.as_deref(), Some("BP/manifest.json"));
    assert!(finding.message.contains("@minecraft/server, lib, other"));
    assert_eq!(host.0.lock().unwrap().fetches.len(), 1);
}

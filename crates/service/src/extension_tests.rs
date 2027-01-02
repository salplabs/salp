use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use base64::{engine::general_purpose::STANDARD, Engine};
use salp_fs::{InstalledExtensions, MemFs, ProjectFs};
use salp_project_config::extension::installed::{UI_API, WASM_ABI};
use salp_protocol::{
    ErrorCode, ExtensionList, ExtensionRequest, ExtensionResponse, ExtensionSource, HostError,
};
use serde_json::json;
use sha2::{Digest, Sha512};

use crate::browser_host::BrowserHost;
use crate::host::{AdmittedProject, BoxFuture, Host, HostConfig, HostFs, HttpClient, ProjectAdmit};

const TARBALL: &str = "https://registry.npmjs.org/@salplabs/extensions/-/extensions-";

/// The registry as the files it serves; clear them to be offline.
#[derive(Default)]
struct Registry {
    files: Mutex<BTreeMap<String, Vec<u8>>>,
    requests: Mutex<Vec<String>>,
}

impl HttpClient for Registry {
    fn get_bytes(&self, url: &str) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
        self.requests.lock().unwrap().push(url.to_owned());
        let file = self.files.lock().unwrap().get(url).cloned();
        Box::pin(async move { file.ok_or_else(|| HostError::new(ErrorCode::NotFound, "404")) })
    }
}

/// A browser host, whose scripts need consent, with the registry above.
struct TestHost {
    browser: BrowserHost,
    registry: Registry,
    store: Arc<MemFs>,
    now: Mutex<u64>,
}

impl ProjectAdmit for TestHost {
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError> {
        self.browser.admit_project(root_path)
    }
}
impl HostFs for TestHost {}
impl Host for TestHost {
    fn config(&self) -> &HostConfig {
        self.browser.config()
    }
    fn now_millis(&self) -> u64 {
        *self.now.lock().unwrap()
    }
    fn http(&self) -> Option<&dyn HttpClient> {
        Some(&self.registry)
    }
    fn emit(&self, _event: salp_protocol::Event) {}
    fn installed_extensions(&self) -> Option<InstalledExtensions> {
        self.browser.installed_extensions()
    }
}

fn package(files: &[(&str, &str)]) -> Vec<u8> {
    let gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    let mut tar = tar::Builder::new(gzip);
    for (path, contents) in files {
        let mut header = tar::Header::new_gnu();
        header.set_size(contents.len() as u64);
        header.set_mode(0o644);
        let path = format!("package/{path}");
        tar.append_data(&mut header, path, contents.as_bytes())
            .unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap()
}

fn manifest(version: &str) -> String {
    json!({
        "id": "demo", "name": "Demo", "version": version,
        "contributes": {
            "ui": { "path": "extension.js" },
            "loaders": [{ "name": "demo", "path": "load.js" }]
        }
    })
    .to_string()
}

impl TestHost {
    /// A host with the project `/project` and a registry with versions of `demo`.
    fn new(project: &[(&str, &str)], versions: serde_json::Value) -> Self {
        let store = Arc::new(MemFs::new());
        let browser = BrowserHost::new(|| 0);
        let extensions = InstalledExtensions {
            fs: store.clone(),
            scripts_need_trust: true,
        };
        browser.set_extensions(extensions.clone());
        let files = MemFs::with_files(project.iter().copied()).with_extensions(extensions);
        browser.register_root("/project", Arc::new(files));
        let host = Self {
            browser,
            registry: Registry::default(),
            store,
            now: Mutex::new(1),
        };
        let entry = json!({
            "id": "demo", "name": "Demo", "author": "Salp", "version": "2.0.0", "future": true
        });
        host.serve(
            "https://extensions.salp.app/catalog.json",
            json!({ "extensions": [entry] }).to_string(),
        );
        host.serve(
            "https://extensions.salp.app/demo.json",
            json!({ "license": "MIT", "readme": "# Demo", "versions": versions }).to_string(),
        );
        host
    }

    fn serve(&self, url: &str, bytes: impl Into<Vec<u8>>) {
        let mut files = self.registry.files.lock().unwrap();
        files.insert(url.to_owned(), bytes.into());
    }

    /// Serve a package and describe it like the registry.
    fn build(&self, version: &str, build: u32) -> serde_json::Value {
        let (url, bytes, entry) = built(version, build);
        self.serve(&url, bytes);
        entry
    }

    async fn send(&self, request: serde_json::Value) -> Result<ExtensionResponse, HostError> {
        let request: ExtensionRequest = serde_json::from_value(request).unwrap();
        crate::extensions::handle(self, request).await
    }

    async fn list(&self, root: Option<&str>) -> ExtensionList {
        match self.send(json!({ "type": "list", "rootPath": root })).await {
            Ok(ExtensionResponse::List(list)) => list,
            other => panic!("{other:?}"),
        }
    }
}

fn built(version: &str, build: u32) -> (String, Vec<u8>, serde_json::Value) {
    let manifest = manifest(version);
    let bytes = package(&[
        ("package.json", "{}"),
        ("manifest.json", &manifest),
        ("extension.js", "export const apiVersion = 1"),
        ("load.js", ""),
    ]);
    let url = format!("{TARBALL}{version}-demo.{build}.tgz");
    let entry = json!({
        "build": build, "tarball": url, "size": bytes.len(), "uiApi": UI_API, "future": true,
        "integrity": format!("sha512-{}", STANDARD.encode(Sha512::digest(&bytes))),
    });
    (url, bytes, entry)
}

/// A host whose registry has version 1.0.0 in two builds and 2.0.0 for
/// another UI API.
fn host(project: &[(&str, &str)]) -> TestHost {
    let (_, _, first) = built("1.0.0", 1);
    let (_, _, second) = built("1.0.0", 2);
    let (_, _, mut newer) = built("2.0.0", 1);
    newer["uiApi"] = json!(UI_API + 1);
    let host = TestHost::new(
        project,
        json!([
            { "version": "3.0.0", "salp": "999.0.0", "builds": [first] },
            { "version": "2.0.0", "builds": [newer] },
            { "version": "1.0.0", "builds": [first, second] },
        ]),
    );
    host.build("1.0.0", 1);
    host.build("1.0.0", 2);
    host
}

fn message(result: Result<ExtensionResponse, HostError>) -> String {
    result.unwrap_err().message
}

#[tokio::test]
async fn installs_the_newest_version_this_salp_can_use() {
    let host = host(&[("config.json", "{}")]);
    let install = json!({ "type": "install", "id": "demo", "forAllProjects": true });
    let installed = host.send(install).await.unwrap();
    assert!(
        matches!(&installed, ExtensionResponse::Installed { version } if version == "1.0.0"),
        "{installed:?}"
    );
    let folder = "demo/1.0.0-2";
    let exists = |path: String| {
        let store = host.store.clone();
        async move { store.exists(path.as_str().into()).await.unwrap() }
    };
    assert!(exists(format!("{folder}/extension.js")).await);
    assert!(!exists(format!("{folder}/package.json")).await);
    for root in [None, Some("/project")] {
        let list = host.list(root).await;
        assert_eq!(list.global["demo"], "1.0.0");
        let [extension] = &list.extensions[..] else {
            panic!("{list:?}")
        };
        assert_eq!(extension.source, ExtensionSource::Global);
        assert_eq!(extension.contributes, ["ui", "loaders"]);
        assert_eq!(
            (extension.trusted, extension.needs_trust),
            (Some(true), true)
        );
        assert_eq!(extension.errors, Vec::<String>::new());
    }
    let newer = json!({ "type": "install", "id": "demo", "version": "3.0.0" });
    assert_eq!(
        message(host.send(newer).await),
        "`demo` 3.0.0 needs Salp 999.0.0 or newer"
    );
    let newer = json!({ "type": "install", "id": "demo", "version": "2.0.0" });
    assert!(message(host.send(newer).await).contains("doesn't work with this version of Salp"));

    host.send(json!({ "type": "remove", "id": "demo" }))
        .await
        .unwrap();
    assert!(!exists(folder.into()).await);
    assert!(host.list(None).await.extensions.is_empty());
}

#[tokio::test]
async fn a_build_for_another_salp_is_replaced() {
    let host = host(&[]);
    let index = json!({ "packages": { "demo": { "versions": {
        "1.0.0": { "build": 1, "uiApi": UI_API + 1 }
    } } } });
    let old = "demo/1.0.0-1/manifest.json";
    for (path, text) in [("index.json", index.to_string()), (old, manifest("1.0.0"))] {
        host.store
            .write(path.into(), text.as_bytes())
            .await
            .unwrap();
    }
    let install = json!({ "type": "install", "id": "demo", "version": "1.0.0" });
    host.send(install).await.unwrap();
    assert!(!host.store.exists(old.into()).await.unwrap());
    let new = "demo/1.0.0-2/manifest.json";
    assert!(host.store.exists(new.into()).await.unwrap());
}

#[tokio::test]
async fn a_package_other_than_the_reviewed_one_is_refused() {
    let host = host(&[]);
    let (url, _, _) = built("1.0.0", 2);
    host.serve(&url, built("2.0.0", 1).1);
    let install = json!({ "type": "install", "id": "demo", "version": "1.0.0" });
    assert!(message(host.send(install.clone()).await).contains("integrity"));
    assert!(!host.store.exists("index.json".into()).await.unwrap());

    // The registry names the package of another version.
    let (_, _, mut wrong) = built("2.0.0", 1);
    wrong["tarball"] = json!(url);
    host.serve(
        "https://extensions.salp.app/demo.json",
        json!({ "license": "MIT", "versions": [{ "version": "1.0.0", "builds": [wrong] }] })
            .to_string(),
    );
    assert!(message(host.send(install).await).contains("it contains version 2.0.0"));
}

#[tokio::test]
async fn a_listed_extension_runs_ui_only_after_the_user_allowed_it() {
    let config = r#"{"salp":{"extensions":{"demo":"1.0.0"}}}"#;
    let host = host(&[("config.json", config)]);
    let list = host.list(Some("/project")).await;
    assert_eq!(list.missing[0].id, "demo");
    assert_eq!(list.missing[0].source, ExtensionSource::Listed);

    // As `salp build` does it.
    let install = json!({ "type": "install", "id": "demo", "version": "1.0.0" });
    host.send(install).await.unwrap();
    let list = host.list(Some("/project")).await;
    assert!(list.missing.is_empty());
    assert_eq!(list.extensions[0].trusted, None);
    let ui = json!({ "type": "ui", "id": "demo", "rootPath": "/project" });
    assert_eq!(
        host.send(ui.clone()).await.unwrap_err().code,
        ErrorCode::PermissionDenied
    );

    let trust = |answer: bool| json!({ "type": "trust", "rootPath": "/project", "listed": { "demo": answer } });
    host.send(trust(false)).await.unwrap();
    let list = host.list(Some("/project")).await;
    assert_eq!(list.extensions[0].trusted, Some(false));
    assert!(host.send(ui.clone()).await.is_err());
    host.send(trust(true)).await.unwrap();
    assert!(matches!(
        host.send(ui).await.unwrap(),
        ExtensionResponse::Ui { source } if source.contains("apiVersion")
    ));
}

#[tokio::test]
async fn adding_it_to_a_project_is_consent_and_needs_no_second_download() {
    let config = r#"{"salp":{"extensions":{"demo":"1.0.0"}}}"#;
    let host = host(&[("config.json", config)]);
    let install = json!({
        "type": "install", "id": "demo", "version": "1.0.0", "rootPath": "/project"
    });
    host.send(install.clone()).await.unwrap();
    let list = host.list(Some("/project")).await;
    assert_eq!(list.extensions[0].trusted, Some(true));
    assert!(list.global.is_empty());

    host.registry.requests.lock().unwrap().clear();
    host.send(install).await.unwrap();
    assert!(host.registry.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_project_cannot_bring_an_answer_along() {
    let id = ("salp/.local/project-id", "planted");
    let host = host(&[("config.json", "{}"), id]);
    let trust = json!({ "type": "trust", "rootPath": "/project", "scripts": true });
    host.send(trust).await.unwrap();
    assert_eq!(
        host.list(Some("/project")).await.scripts_trusted,
        Some(true)
    );
    let other = MemFs::with_files([id]).with_extensions(host.installed_extensions().unwrap());
    host.browser.register_root("/other", Arc::new(other));
    assert_eq!(host.list(Some("/other")).await.scripts_trusted, None);
}

#[tokio::test]
async fn answers_at_the_same_time_are_all_kept() {
    let host = host(&[("config.json", "{}")]);
    let trust =
        |id: &str| json!({ "type": "trust", "rootPath": "/project", "local": { id: true } });
    let (a, b) = tokio::join!(host.send(trust("a")), host.send(trust("b")));
    a.and(b).unwrap();
    let index = host.store.read("index.json".into()).await.unwrap();
    let index: serde_json::Value = serde_json::from_slice(&index).unwrap();
    let projects = index["projects"].as_object().unwrap();
    assert_eq!(projects.len(), 1);
    let answers = &projects.values().next().unwrap()["local"];
    assert_eq!(answers, &json!({ "a": true, "b": true }));
}

#[tokio::test]
async fn without_a_store_browsers_still_ask_about_scripts() {
    let browser = BrowserHost::new(|| 0);
    let project = MemFs::new().with_extensions(browser.project_extensions());
    let found = salp_project_config::extension::project_extensions(&project);
    assert!(!found.await.unwrap().may_run_generators());
}

#[tokio::test]
async fn the_catalog_is_read_once_a_day_and_kept_for_offline_use() {
    let host = host(&[]);
    let catalog = |refresh: bool| host.send(json!({ "type": "catalog", "refresh": refresh }));
    let stale = |response: Result<ExtensionResponse, HostError>| match response.unwrap() {
        ExtensionResponse::Catalog { extensions, stale } => {
            assert_eq!(extensions[0].id, "demo");
            stale
        }
        other => panic!("{other:?}"),
    };
    assert!(!stale(catalog(false).await));
    host.registry.files.lock().unwrap().clear();
    assert!(!stale(catalog(false).await));
    assert!(stale(catalog(true).await));
    *host.now.lock().unwrap() += 25 * 60 * 60 * 1000;
    assert!(stale(catalog(false).await));
}

#[tokio::test]
async fn icons_come_from_the_registry_only() {
    let host = host(&[]);
    host.serve("https://extensions.salp.app/demo/icon.svg", "<svg/>");
    let icon = |url: &str| host.send(json!({ "type": "icon", "url": url }));
    assert!(icon("https://extensions.salp.app/demo/icon.svg")
        .await
        .is_ok());
    for url in [
        "https://extensions.salp.app.example.com/icon.svg",
        "http://127.0.0.1/icon.svg",
    ] {
        assert!(message(icon(url).await).contains("must come from the registry"));
    }
}

#[test]
fn apis_match_the_guest_library_and_the_extension_sdk() {
    assert_eq!(WASM_ABI, salp_extension::wire::ABI_VERSION);
    let shared = include_str!("../../../packages/extension-sdk/shared-modules.json");
    let shared: serde_json::Value = serde_json::from_str(shared).unwrap();
    assert_eq!(shared["apiVersion"], UI_API);
}

#[tokio::test]
async fn a_build_reports_the_global_extensions_it_ran() {
    let loader = |name: &str| {
        json!({
            "id": name, "name": name, "version": "1.0.0",
            "contributes": { "loaders": [{ "name": name, "path": "load.js" }] }
        })
        .to_string()
    };
    let packages = json!({ "packages": {
        "gem": { "global": "1.0.0", "versions": { "1.0.0": { "build": 1 } } },
        "idle": { "global": "1.0.0", "versions": { "1.0.0": { "build": 1 } } },
    }});
    let load = "export function load(path, source) { return { content: source } }";
    let store = Arc::new(MemFs::with_files([
        ("index.json", packages.to_string()),
        ("gem/1.0.0-1/manifest.json", loader("gem")),
        ("gem/1.0.0-1/load.js", load.to_owned()),
        ("idle/1.0.0-1/manifest.json", loader("idle")),
        ("idle/1.0.0-1/load.js", load.to_owned()),
    ]));
    let config = json!({
        "name": "Demo", "packs": { "behaviorPack": "BP" },
        "salp": { "build": { "loaders": [{ "name": "gem", "include": ["BP/*.gem"] }] } }
    });
    let files = MemFs::with_files([
        ("config.json", config.to_string()),
        ("BP/ruby.gem", "red".to_owned()),
    ]);
    let browser = BrowserHost::new(|| 0);
    let files = files.with_extensions(InstalledExtensions {
        fs: store.clone(),
        scripts_need_trust: false,
    });
    browser.register_root("/project", Arc::new(files));
    let sessions = crate::build::BuildSessions::default();
    let options = Default::default();
    let id = sessions
        .open_session(&browser, "/project".into(), None, options)
        .await
        .unwrap();
    let request = salp_protocol::BuildRequest::BuildSession(id.clone().into());
    let salp_protocol::BuildResponse::Stats(stats) =
        sessions.handle(&browser, request).await.unwrap()
    else {
        panic!("expected build stats");
    };
    assert_eq!(stats.unlisted_extensions, ["gem"]);

    // Another process uninstalled it, and the session and its exports follow.
    let sessions = &sessions;
    let index = json!({ "packages": {} }).to_string();
    store
        .write("index.json".into(), index.as_bytes())
        .await
        .unwrap();
    let run = salp_protocol::BuildRunRequest {
        session_id: id,
        tracked: Some(true),
        full: None,
    };
    let built = sessions.handle(&browser, salp_protocol::BuildRequest::BuildSession(run));
    let error = built.await.unwrap_err().message;
    assert!(error.contains("gem"), "{error}");
}

//! Host for browser artifacts: project roots are registered filesystem
//! handles and events queue until the page drains them.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use salp_fs::{InstalledExtensions, ProjectFs};
use salp_protocol::{BuildMode, ErrorCode, Event, HostError, SalpCapabilities};

use crate::host::{AdmittedProject, Host, HostConfig, HostFs, ProjectAdmit};

type SourceRegistration = (Arc<dyn ProjectFs>, String);

pub struct BrowserHost {
    config: HostConfig,
    roots: Mutex<BTreeMap<String, SourceRegistration>>,
    events: Mutex<Vec<Event>>,
    clock: fn() -> u64,
    extensions: Mutex<Option<InstalledExtensions>>,
}

impl BrowserHost {
    pub fn new(clock: fn() -> u64) -> Self {
        Self {
            config: browser_host_config(),
            roots: Mutex::new(BTreeMap::new()),
            events: Mutex::new(Vec::new()),
            clock,
            extensions: Mutex::default(),
        }
    }

    /// Set where installed extensions are. Projects registered later use them.
    pub fn set_extensions(&self, extensions: InstalledExtensions) {
        *self
            .extensions
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(extensions);
    }

    /// What projects get. Without a store, as in some private windows, it is
    /// empty and the scripts of projects still need consent.
    #[cfg(feature = "build")]
    pub fn project_extensions(&self) -> InstalledExtensions {
        self.installed_extensions()
            .unwrap_or_else(|| InstalledExtensions {
                fs: Arc::new(salp_fs::MemFs::new()),
                scripts_need_trust: true,
            })
    }

    pub fn register_root(&self, root_path: impl Into<String>, fs: Arc<dyn ProjectFs>) {
        self.roots
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(root_path.into(), (fs, uuid::Uuid::new_v4().to_string()));
    }

    pub fn drain_events(&self) -> Vec<Event> {
        self.events
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .drain(..)
            .collect()
    }

    /// Release a transient registration. Existing operations retain their own Arc.
    pub fn unregister_root(&self, root_path: &str) {
        self.roots
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(root_path);
    }
}

/// Capabilities follow the request domains compiled into this artifact.
pub fn browser_host_config() -> HostConfig {
    let version = env!("CARGO_PKG_VERSION").to_owned();
    HostConfig {
        capabilities: SalpCapabilities {
            version: version.clone(),
            build: cfg!(feature = "build"),
            session: cfg!(feature = "build"),
            lsp: cfg!(feature = "language"),
            file_system_access_required: true,
            modes: vec![BuildMode::Debug, BuildMode::Production],
        },
        version,
        protocol_capabilities: crate::project::default_protocol_capabilities(),
    }
}

impl ProjectAdmit for BrowserHost {
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError> {
        let (source_fs, source_id) = self
            .roots
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(root_path)
            .cloned()
            .ok_or_else(|| {
                HostError::new(
                    ErrorCode::NotFound,
                    format!("no filesystem registered for root `{root_path}`"),
                )
            })?;
        Ok(AdmittedProject::retained(root_path, source_fs, source_id))
    }
}

impl HostFs for BrowserHost {}

impl Host for BrowserHost {
    fn now_millis(&self) -> u64 {
        (self.clock)()
    }

    #[cfg(target_arch = "wasm32")]
    fn http(&self) -> Option<&dyn crate::host::HttpClient> {
        Some(&crate::http::BrowserFetch)
    }

    fn config(&self) -> &HostConfig {
        &self.config
    }

    fn installed_extensions(&self) -> Option<InstalledExtensions> {
        self.extensions
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    fn emit(&self, event: Event) {
        self.events
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_protocol::HostCapability;

    #[tokio::test]
    async fn bootstrap_metadata_matches_dispatch_and_compiled_domains() {
        let host = BrowserHost::new(|| 0);
        let info = host.config().protocol_info();
        for (capability, compiled) in [
            (HostCapability::Build, cfg!(feature = "build")),
            (HostCapability::Language, cfg!(feature = "language")),
            (HostCapability::World, cfg!(feature = "world")),
            (HostCapability::Lint, cfg!(feature = "lint")),
            (HostCapability::Search, true),
            (HostCapability::Knowledge, true),
            (HostCapability::Vanilla, cfg!(feature = "vanilla")),
        ] {
            assert_eq!(info.capabilities.contains(&capability), compiled);
        }
        let response = crate::Service::new(host)
            .handle(salp_protocol::Request::Project(
                salp_protocol::ProjectRequest::ProtocolInfo,
            ))
            .await
            .unwrap();
        let salp_protocol::Response::Project(salp_protocol::ProjectResponse::ProtocolInfo(
            dispatched,
        )) = response
        else {
            panic!("unexpected host metadata response");
        };
        assert_eq!(dispatched.protocol_version, info.protocol_version);
        assert_eq!(dispatched.capabilities, info.capabilities);
    }

    /// `dispatch` rejects domains outside `CompiledDomains` before `handle`
    /// sees them, so `handle` must reject them too, with the same error.
    #[tokio::test]
    async fn handle_rejects_every_domain_outside_the_compiled_set() {
        use salp_protocol::{Domain, ServedDomains};

        let service = crate::Service::new(BrowserHost::new(|| 0));
        for (domain, request) in [
            (Domain::ContentLog, r#"{"type":"read"}"#),
            (Domain::Debugger, r#"{"type":"poll","sessionId":"s"}"#),
            (Domain::Bds, r#"{"type":"status","projectPath":"/p"}"#),
            (
                Domain::Build,
                r#"{"type":"disposeSession","sessionId":"s"}"#,
            ),
            (Domain::World, r#"{"type":"closeSession","sessionId":"s"}"#),
            (Domain::Lint, r#"{"type":"run","rootPath":"/p"}"#),
            (Domain::Vanilla, r#"{"type":"releases"}"#),
            (Domain::Extension, r#"{"type":"list"}"#),
        ] {
            if crate::CompiledDomains::DOMAINS.contains(&domain) {
                continue;
            }
            let wire = serde_json::to_string(&domain).unwrap();
            let request =
                serde_json::from_str(&format!(r#"{{"domain":{wire},"request":{request}}}"#))
                    .unwrap_or_else(|error| panic!("{domain:?}: {error}"));
            let error = service.handle(request).await.unwrap_err();
            let unserved = crate::unserved(domain);
            assert_eq!(
                (error.code, error.message),
                (unserved.code, unserved.message)
            );
        }
    }

    #[test]
    fn source_identity_matches_the_admitted_registration() {
        let host = BrowserHost::new(|| 0);
        let first: Arc<dyn ProjectFs> = Arc::new(salp_fs::MemFs::new());
        host.register_root("project", Arc::clone(&first));
        let admitted = host.admit_project("project").unwrap();
        assert!(Arc::ptr_eq(&admitted.source_fs, &first));
        assert_eq!(
            host.admit_project("project").unwrap().source_id,
            admitted.source_id
        );

        let replacement: Arc<dyn ProjectFs> = Arc::new(salp_fs::MemFs::new());
        host.register_root("project", Arc::clone(&replacement));
        let replaced = host.admit_project("project").unwrap();
        assert!(Arc::ptr_eq(&replaced.source_fs, &replacement));
        assert_ne!(replaced.source_id, admitted.source_id);
        host.unregister_root("project");
        host.register_root("project", first);
        let reopened = host.admit_project("project").unwrap();
        assert_ne!(reopened.source_id, admitted.source_id);
        assert_ne!(reopened.source_id, replaced.source_id);
    }

    #[tokio::test]
    async fn admitted_output_writes_stay_with_the_original_registration() {
        use camino::Utf8Path;

        let host = BrowserHost::new(|| 0);
        let first: Arc<dyn ProjectFs> = Arc::new(salp_fs::MemFs::new());
        host.register_root("project", Arc::clone(&first));
        let admitted = host.admit_project("project").unwrap();
        let replacement: Arc<dyn ProjectFs> = Arc::new(salp_fs::MemFs::new());
        host.register_root("project", Arc::clone(&replacement));

        let output = host
            .output_fs("project", &[], Arc::clone(&admitted.source_fs))
            .unwrap();
        let path = Utf8Path::new("dist/output.json");
        output.write(path, b"original root output").await.unwrap();
        assert_eq!(first.read(path).await.unwrap(), b"original root output");
        assert!(!replacement.exists(path).await.unwrap());
    }

    #[test]
    fn unregister_releases_registration_but_not_admitted_operations() {
        let host = BrowserHost::new(|| 0);
        let fs: Arc<dyn ProjectFs> = Arc::new(salp_fs::MemFs::new());
        host.register_root("project", Arc::clone(&fs));
        let admitted = host.admit_project("project").unwrap().source_fs;
        host.unregister_root("project");
        host.unregister_root("project");
        assert!(host.admit_project("project").is_err());
        assert!(Arc::ptr_eq(&admitted, &fs));
    }
}

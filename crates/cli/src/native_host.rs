//! In-process [`salp_service::Host`] for CLI tools.

use std::path::PathBuf;
use std::sync::Arc;

use camino::Utf8PathBuf;
use salp_fs::{NativeFs, ProjectFs};
use salp_protocol::{BuildMode, Event, HostCapability, HostError, SalpCapabilities};
use salp_service::{
    native_export_ledger, AdmittedProject, Host, HostConfig, HostFs, HttpClient, NativeHttp,
    ProjectAdmit,
};

pub struct CliHost {
    config: HostConfig,
    http: NativeHttp,
}

impl CliHost {
    pub fn new() -> Self {
        Self {
            config: HostConfig {
                version: env!("CARGO_PKG_VERSION").into(),
                capabilities: SalpCapabilities {
                    version: env!("CARGO_PKG_VERSION").into(),
                    build: true,
                    session: true,
                    lsp: true,
                    file_system_access_required: false,
                    modes: vec![BuildMode::Debug, BuildMode::Production],
                },
                protocol_capabilities: vec![
                    HostCapability::Build,
                    HostCapability::Search,
                    HostCapability::Language,
                    HostCapability::World,
                    HostCapability::Knowledge,
                    HostCapability::Vanilla,
                ],
            },
            http: NativeHttp::default(),
        }
    }

    pub fn service() -> salp_service::Service<Self> {
        salp_service::Service::new(Self::new())
    }
}

impl Default for CliHost {
    fn default() -> Self {
        Self::new()
    }
}

impl ProjectAdmit for CliHost {
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError> {
        Ok(AdmittedProject::retained(
            root_path,
            Arc::new(salp_service::native_project(root_path)) as Arc<dyn ProjectFs>,
            root_path,
        ))
    }
}

impl HostFs for CliHost {
    fn export_ledger_path(&self) -> Result<PathBuf, HostError> {
        native_export_ledger()
    }

    fn output_fs(
        &self,
        root_path: &str,
        emit_roots: &[Utf8PathBuf],
        _source_fs: Arc<dyn ProjectFs>,
    ) -> Result<Arc<dyn ProjectFs>, HostError> {
        let outputs = emit_roots
            .iter()
            .map(|path| path.as_std_path().to_path_buf());
        Ok(Arc::new(NativeFs::new(root_path).for_outputs(outputs)))
    }
}

impl Host for CliHost {
    fn target_resolver(&self, root_path: &str) -> std::sync::Arc<dyn salp_service::TargetResolver> {
        salp_service::machine_target_resolver(root_path)
    }

    fn now_millis(&self) -> u64 {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0)
    }

    fn http(&self) -> Option<&dyn HttpClient> {
        Some(&self.http)
    }

    fn installed_extensions(&self) -> Option<salp_fs::InstalledExtensions> {
        Some(salp_service::native_extensions())
    }

    fn config(&self) -> &HostConfig {
        &self.config
    }

    fn emit(&self, event: Event) {
        if let Event::Log { level, message } = event {
            eprintln!("[{level}] {message}");
        }
    }
}

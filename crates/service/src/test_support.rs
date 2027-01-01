//! In-memory host used by service unit tests.

#[cfg(not(target_arch = "wasm32"))]
use std::path::PathBuf;
use std::sync::Arc;

use salp_fs::{MemFs, ProjectFs};
use salp_protocol::{BuildMode, Event, HostError, SalpCapabilities};

#[cfg(not(target_arch = "wasm32"))]
use crate::host::native_export_ledger;
use crate::host::{AdmittedProject, Host, HostConfig, HostFs, ProjectAdmit};
use crate::project::default_protocol_capabilities;

pub struct MemHost {
    config: HostConfig,
    fs: Arc<MemFs>,
    #[cfg(not(target_arch = "wasm32"))]
    state: tempfile::TempDir,
    workers: std::sync::Mutex<Vec<String>>,
}

fn test_config() -> HostConfig {
    HostConfig {
        version: "test".into(),
        capabilities: SalpCapabilities {
            version: "test".into(),
            build: true,
            session: true,
            lsp: true,
            file_system_access_required: false,
            modes: vec![BuildMode::Debug, BuildMode::Production],
        },
        protocol_capabilities: default_protocol_capabilities(),
    }
}

impl MemHost {
    pub fn new(files: &[(&str, &str)]) -> Self {
        Self {
            config: test_config(),
            #[cfg(not(target_arch = "wasm32"))]
            state: tempfile::tempdir().expect("a folder for the version history"),
            workers: std::sync::Mutex::new(Vec::new()),
            fs: Arc::new(MemFs::with_files(
                files
                    .iter()
                    .map(|(path, source)| (*path, source.as_bytes())),
            )),
        }
    }
}

/// The turns to give work before a test calls it stuck, see [`within`].
#[cfg(not(target_arch = "wasm32"))]
pub(crate) const PATIENCE: u32 = 1000;

/// What `work` returns, if it takes at most `turns` turns of 5 ms. A test must
/// not count seconds: they also pass while a busy computer runs neither the
/// test nor the code it waits for.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn within<T>(turns: u32, work: impl std::future::Future<Output = T>) -> Option<T> {
    let give_up = async {
        for _ in 0..turns {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    };
    tokio::select! {
        biased;
        done = work => Some(done),
        () = give_up => None,
    }
}

impl MemHost {
    /// How many workers named `name` this host has started.
    pub fn workers_started(&self, name: &str) -> usize {
        let workers = self.workers.lock().unwrap();
        workers.iter().filter(|started| *started == name).count()
    }
}

impl ProjectAdmit for MemHost {
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError> {
        Ok(AdmittedProject::retained(
            root_path,
            self.fs.clone() as Arc<dyn ProjectFs>,
            root_path,
        ))
    }
}

impl HostFs for MemHost {
    #[cfg(not(target_arch = "wasm32"))]
    fn export_ledger_path(&self) -> Result<PathBuf, HostError> {
        Ok(self.state.path().join("ledger.json"))
    }
}

impl Host for MemHost {
    fn now_millis(&self) -> u64 {
        0
    }

    fn spawn_worker(&self, name: &str, task: crate::host::WorkerTask) -> Result<(), HostError> {
        self.workers.lock().unwrap().push(name.to_owned());
        crate::host::spawn_default_worker(name, task)
    }

    fn config(&self) -> &HostConfig {
        &self.config
    }

    fn emit(&self, _event: Event) {}
}

/// Host over the real filesystem, rooted wherever a request points.
#[cfg(not(target_arch = "wasm32"))]
pub struct NativeHost {
    config: HostConfig,
}

#[cfg(not(target_arch = "wasm32"))]
impl NativeHost {
    pub fn new() -> Self {
        Self {
            config: test_config(),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl ProjectAdmit for NativeHost {
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError> {
        Ok(AdmittedProject::retained(
            root_path,
            Arc::new(salp_fs::NativeFs::new(root_path)) as Arc<dyn ProjectFs>,
            root_path,
        ))
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl HostFs for NativeHost {
    fn export_ledger_path(&self) -> Result<PathBuf, HostError> {
        native_export_ledger()
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Host for NativeHost {
    fn now_millis(&self) -> u64 {
        0
    }

    fn config(&self) -> &HostConfig {
        &self.config
    }

    fn emit(&self, _event: Event) {}
}

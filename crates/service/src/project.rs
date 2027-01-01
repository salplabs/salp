//! Project metadata, configuration and scaffolding handlers.

use salp_fs::ProjectFsExt;
use salp_project::{scaffold_project, ScaffoldOptions};
use salp_project_config::parse_ide_project_config;
use salp_protocol::{
    HostCapability, HostError, ProjectLibraryScaffoldRequest, ProjectRequest, ProjectResponse,
    ProjectScaffoldRequest, ScaffoldLibraryResult, ScaffoldResult,
};

use crate::error::{self, invalid};
use crate::host::Host;

pub(crate) async fn handle<H: Host>(
    host: &H,
    request: ProjectRequest,
) -> Result<ProjectResponse, HostError> {
    match request {
        ProjectRequest::ProtocolInfo => {
            Ok(ProjectResponse::ProtocolInfo(host.config().protocol_info()))
        }
        ProjectRequest::Capabilities => Ok(ProjectResponse::Capabilities(
            host.config().capabilities.clone(),
        )),
        ProjectRequest::Version => Ok(ProjectResponse::Version {
            version: host.config().version.clone(),
        }),
        ProjectRequest::ParseConfig(req) => parse_ide_project_config(&req.source)
            .map(ProjectResponse::Config)
            .map_err(|failure| error::host(salp_project::host_error_from_config(failure))),
        ProjectRequest::Scaffold(req) => scaffold(host, req).await.map(ProjectResponse::Scaffolded),
        ProjectRequest::ScaffoldLibrary(req) => scaffold_library(host, req)
            .await
            .map(ProjectResponse::ScaffoldLibrary),
    }
}

impl<H: Host> crate::Service<H> {
    pub async fn scaffold(
        &self,
        request: ProjectScaffoldRequest,
    ) -> Result<ScaffoldResult, HostError> {
        scaffold(&self.host, request).await
    }
}

async fn scaffold<H: Host>(
    host: &H,
    req: ProjectScaffoldRequest,
) -> Result<ScaffoldResult, HostError> {
    let options = ScaffoldOptions::try_from(req.options).map_err(invalid)?;
    let fs = host.admit_project(&req.path)?.source_fs;
    let namespace = scaffold_project(fs.as_ref(), &options)
        .await
        .map_err(error::internal)?;
    Ok(ScaffoldResult {
        namespace,
        pack_types: options.pack_types.into_iter().collect(),
    })
}

async fn scaffold_library<H: Host + ?Sized>(
    host: &H,
    request: ProjectLibraryScaffoldRequest,
) -> Result<ScaffoldLibraryResult, HostError> {
    let ProjectLibraryScaffoldRequest {
        library_path,
        options,
    } = request;
    let mut scaffold_options = ScaffoldOptions::try_from(options).map_err(invalid)?;

    let name = scaffold_options.name.trim();
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err(invalid("Project name must be a single folder name."));
    }

    let root = std::path::PathBuf::from(&library_path)
        .join("projects")
        .join(name);
    let path = root.to_string_lossy().into_owned();
    let fs = host.admit_project(&path)?.source_fs;

    if !fs
        .is_free(camino::Utf8Path::new("config.json"))
        .await
        .map_err(error::fs)?
    {
        return Err(invalid(format!(
            "Project \"{name}\" already exists in the linked project folder."
        )));
    }

    fs.create_dir_all(camino::Utf8Path::new("."))
        .await
        .map_err(error::fs)?;
    scaffold_options.name = name.to_owned();
    // GitHub only runs workflows at the root of a repository, which a project
    // inside the library folder isn't.
    scaffold_options.ci_workflow = false;
    let namespace = scaffold_project(fs.as_ref(), &scaffold_options)
        .await
        .map_err(error::internal)?;
    Ok(ScaffoldLibraryResult {
        result: ScaffoldResult {
            namespace,
            pack_types: scaffold_options.pack_types.into_iter().collect(),
        },
        path,
    })
}

/// Default desktop-like capability list for native hosts.
pub fn default_protocol_capabilities() -> Vec<HostCapability> {
    use HostCapability::*;
    let mut capabilities = vec![BinaryOverlays, Search];
    if cfg!(feature = "build") {
        capabilities.push(Build);
    }
    if cfg!(feature = "language") {
        capabilities.push(Language);
    }
    if cfg!(feature = "world") {
        capabilities.push(World);
    }
    if cfg!(feature = "lint") {
        capabilities.push(Lint);
    }
    if cfg!(feature = "debugger") {
        capabilities.push(Debugger);
    }
    if cfg!(feature = "bds") {
        capabilities.push(Bds);
    }
    if cfg!(feature = "vanilla") {
        capabilities.push(Vanilla);
    }
    if cfg!(not(target_arch = "wasm32")) {
        capabilities.push(ContentLog);
    }
    capabilities.push(Knowledge);
    capabilities
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_failed_config_probe_does_not_scaffold_into_an_existing_folder() {
        check_config_link("config.json").await;
    }

    #[tokio::test]
    async fn a_dangling_config_link_stops_scaffolding_before_any_write() {
        check_config_link("missing.json").await;
    }

    async fn check_config_link(target: &str) {
        let library = tempfile::tempdir().unwrap();
        let project = library.path().join("projects/demo");
        std::fs::create_dir_all(&project).unwrap();
        std::os::unix::fs::symlink(target, project.join("config.json")).unwrap();
        let request = ProjectLibraryScaffoldRequest {
            library_path: library.path().to_str().unwrap().into(),
            options: salp_protocol::ScaffoldRequest {
                name: "demo".into(),
                ..Default::default()
            },
        };
        let host = crate::test_support::NativeHost::new();
        let request = ProjectRequest::ScaffoldLibrary(request);
        let result = handle(&host, request.clone()).await;
        assert!(result.is_err(), "{result:?}");
        let entries = std::fs::read_dir(&project)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect::<Vec<_>>();
        assert_eq!(entries, ["config.json"], "{result:?}");

        std::fs::remove_file(project.join("config.json")).unwrap();
        handle(&host, request).await.unwrap();
        assert!(project.join("config.json").is_file());
    }
}

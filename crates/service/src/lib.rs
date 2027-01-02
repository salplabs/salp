//! Typed Salp service: one [`Request`]/[`Response`] surface shared by the
//! CLI, desktop and WASM hosts.
//!
//! Hosts inject platform capabilities through [`Host`]. A [`Service`] owns
//! every retained session (build, language, world, structure) and the
//! one-shot transport payloads. Wire hosts use [`Service::handle`]. In-process
//! callers can invoke the same operations directly without linking unrelated
//! domains or carrying the largest request future through every call.

// The browser runs one thread and shares the same types as the other hosts.
#![cfg_attr(target_arch = "wasm32", allow(clippy::arc_with_non_send_sync))]

#[cfg(all(feature = "bds", not(target_arch = "wasm32")))]
mod bds;
#[cfg(all(
    feature = "lint",
    feature = "build",
    feature = "world",
    not(target_arch = "wasm32")
))]
pub mod ci;
#[cfg(not(target_arch = "wasm32"))]
mod client_sessions;
#[cfg(not(target_arch = "wasm32"))]
mod content_log;
#[cfg(all(feature = "debugger", not(target_arch = "wasm32")))]
mod debugger;
#[cfg(all(feature = "device", not(target_arch = "wasm32")))]
mod device;
mod drafts;
mod error;
#[cfg(all(test, feature = "build"))]
mod extension_tests;
#[cfg(feature = "build")]
mod extensions;
#[cfg(all(
    any(feature = "build", feature = "language"),
    not(target_arch = "wasm32")
))]
mod follow;
mod fs;
mod host;
mod http;
#[cfg(all(feature = "device", not(target_arch = "wasm32")))]
pub mod http_server;
mod hub;
mod knowledge;
mod language;
#[cfg(feature = "lint")]
mod lint;
#[cfg(all(feature = "device", not(target_arch = "wasm32")))]
mod live_reload;
#[cfg(all(feature = "debugger", not(target_arch = "wasm32")))]
mod minecraft_link;
#[cfg(not(target_arch = "wasm32"))]
mod pack_identity;
mod paths;
mod project;
#[cfg(not(target_arch = "wasm32"))]
mod reported_fs;
mod runtime;
mod search;
mod session_registry;
mod storage;
#[cfg(any(feature = "language", feature = "world"))]
mod structure_wire;
#[cfg(feature = "vanilla")]
mod vanilla;
#[cfg(not(target_arch = "wasm32"))]
mod watch;
mod workspace_sources;

#[cfg(all(test, feature = "build"))]
mod binary_archive_tests;
#[cfg(all(test, feature = "world"))]
mod binary_structure_tests;
#[cfg(all(feature = "language", feature = "vanilla"))]
mod block_textures;

#[cfg(feature = "build")]
mod build;
#[cfg(feature = "build")]
pub use build::{
    build_exports, export_contents, export_report, publish_archives, resolve_export,
    resolve_exports, version_groups, ExportBuild, ExportContents, ExportFiles, ExportPack,
    ExportPlan,
};

#[cfg(feature = "language")]
mod lsp_sessions;
#[cfg(all(feature = "build", feature = "language"))]
mod speculation;

#[cfg(all(feature = "world", not(target_arch = "wasm32")))]
mod blocking_session;
#[cfg(feature = "world")]
mod world;
#[cfg(all(feature = "world", not(target_arch = "wasm32")))]
pub use world::list_project_worlds;
#[cfg(any(feature = "language", all(test, feature = "vanilla")))]
mod world_blocks;

pub mod browser_host;

#[cfg(all(feature = "bds", not(target_arch = "wasm32")))]
pub use bds::{machine_target_resolver, shutdown_bds};
pub use browser_host::BrowserHost;
#[cfg(not(target_arch = "wasm32"))]
pub use client_sessions::OpenSessions;
#[cfg(all(feature = "device", not(target_arch = "wasm32")))]
pub use device::{DeviceAssets, DeviceOptions, DeviceServer, DeviceUpload};
#[cfg(not(target_arch = "wasm32"))]
pub use host::{native_export_ledger, native_extensions, native_project};
pub use host::{
    AdmittedProject, BoxFuture, Host, HostConfig, HostFs, HttpClient, ProjectAdmit, ProjectStore,
};
#[cfg(target_arch = "wasm32")]
pub use http::BrowserFetch;
#[cfg(not(target_arch = "wasm32"))]
pub use http::NativeHttp;
#[cfg(all(feature = "device", not(target_arch = "wasm32")))]
pub use live_reload::{LiveReload, MinecraftBuild};
#[cfg(all(feature = "device", not(target_arch = "wasm32")))]
pub use minecraft_link::OnLinkChange;
pub use project::default_protocol_capabilities;
pub use salp_project_config::{archive_name, ArchiveName, TargetResolver};
#[cfg(not(target_arch = "wasm32"))]
pub use watch::{is_relevant, ProjectWatcher, WatchedPath};

/// Resolves `minecraft` and `minecraftPreview` to this computer's installs and
/// machine settings, for native hosts' [`Host::target_resolver`].
#[cfg(all(feature = "world", not(target_arch = "wasm32")))]
pub(crate) fn minecraft_target_resolver() -> std::sync::Arc<dyn TargetResolver> {
    std::sync::Arc::new(salp_world::MinecraftTargets::detect())
}

use std::fmt::Debug;
use std::future::Future;

use salp_protocol::{
    Domain, HostError, KnowledgeRequest, KnowledgeResponse, Request, Response, SearchRequest,
    SearchResponse, ServedDomains,
};

pub use error::unserved;

/// The domains [`Service::handle`] answers in this build. Every other domain
/// gets the [`unserved`] error. Keep this table in sync with [`Service::handle`].
pub struct CompiledDomains;

impl CompiledDomains {
    /// Whether `domain` is compiled into [`Service::handle`] in this build.
    /// Exhaustive match so adding a [`Domain`] variant requires updating [`Self::DOMAINS`].
    const fn includes(domain: Domain) -> bool {
        match domain {
            Domain::Project
            | Domain::Fs
            | Domain::Search
            // Parsing helpers need no engine; the rest of the domain does.
            | Domain::Language
            | Domain::Hub
            | Domain::Knowledge
            | Domain::Storage
            | Domain::Draft => true,
            Domain::ContentLog | Domain::Git => !cfg!(target_arch = "wasm32"),
            Domain::Debugger => cfg!(all(feature = "debugger", not(target_arch = "wasm32"))),
            Domain::Bds => cfg!(all(feature = "bds", not(target_arch = "wasm32"))),
            Domain::Build | Domain::Extension => cfg!(feature = "build"),
            Domain::World => cfg!(feature = "world"),
            Domain::Lint => cfg!(feature = "lint"),
            Domain::Vanilla => cfg!(feature = "vanilla"),
        }
    }
}

impl ServedDomains for CompiledDomains {
    const DOMAINS: &'static [Domain] = &[
        Domain::Project,
        Domain::Fs,
        Domain::Search,
        // Parsing helpers need no engine; the rest of the domain does.
        Domain::Language,
        Domain::Hub,
        Domain::Knowledge,
        Domain::Storage,
        Domain::Draft,
        #[cfg(not(target_arch = "wasm32"))]
        Domain::ContentLog,
        #[cfg(not(target_arch = "wasm32"))]
        Domain::Git,
        #[cfg(all(feature = "debugger", not(target_arch = "wasm32")))]
        Domain::Debugger,
        #[cfg(all(feature = "bds", not(target_arch = "wasm32")))]
        Domain::Bds,
        #[cfg(feature = "build")]
        Domain::Build,
        #[cfg(feature = "build")]
        Domain::Extension,
        #[cfg(feature = "world")]
        Domain::World,
        #[cfg(feature = "lint")]
        Domain::Lint,
        #[cfg(feature = "vanilla")]
        Domain::Vanilla,
    ];
}

const _: () = {
    let mut i = 0;
    while i < Domain::ALL.len() {
        let domain = Domain::ALL[i];
        let mut listed = false;
        let mut j = 0;
        while j < CompiledDomains::DOMAINS.len() {
            if CompiledDomains::DOMAINS[j] as usize == domain as usize {
                listed = true;
            }
            j += 1;
        }
        assert!(
            listed == CompiledDomains::includes(domain),
            "CompiledDomains::DOMAINS must match CompiledDomains::includes"
        );
        i += 1;
    }
};

/// Domain service entry point shared by CLI, desktop, and WASM hosts.
pub struct Service<H: Host> {
    host: drafts::DraftHost<H>,
    state: State,
}

/// Sessions and payloads retained between requests.
struct State {
    searches: search::SearchSessions,
    #[cfg_attr(not(all(feature = "language", feature = "lint")), allow(dead_code))]
    drafts: drafts::DraftAnalyses,
    #[cfg(all(feature = "debugger", not(target_arch = "wasm32")))]
    debugger: debugger::DebuggerSessions,
    #[cfg(feature = "build")]
    builds: build::BuildSessions,
    #[cfg(feature = "language")]
    languages: lsp_sessions::LanguageSessions,
    #[cfg(feature = "world")]
    world: std::sync::Arc<world::WorldStores>,
    knowledge: knowledge::KnowledgeCache,
    #[cfg(feature = "vanilla")]
    vanilla: vanilla::VanillaState,
}

impl State {
    /// Shared session roots matching [`Service::new`].
    ///
    /// Not `Default`: a naive default would create unshared search/build/language
    /// sessions and diverge from the production wiring.
    fn shared(sources: std::sync::Arc<workspace_sources::WorkspaceRoots>) -> Self {
        #[cfg(any(feature = "build", feature = "language"))]
        let artifacts = std::sync::Arc::new(workspace_sources::ArtifactRoots::default());
        Self {
            searches: search::SearchSessions::with_sources(sources.clone()),
            drafts: drafts::DraftAnalyses::default(),
            #[cfg(all(feature = "debugger", not(target_arch = "wasm32")))]
            debugger: debugger::DebuggerSessions::default(),
            #[cfg(feature = "build")]
            builds: build::BuildSessions::with_sources(sources.clone(), artifacts.clone()),
            #[cfg(feature = "language")]
            languages: lsp_sessions::LanguageSessions::with_sources(sources, artifacts),
            #[cfg(feature = "world")]
            world: std::sync::Arc::new(world::WorldStores::default()),
            knowledge: knowledge::KnowledgeCache::default(),
            #[cfg(feature = "vanilla")]
            vanilla: vanilla::VanillaState::default(),
        }
    }
}

impl<H: Host> Service<H> {
    pub fn new(host: H) -> Self {
        let sources = std::sync::Arc::new(workspace_sources::WorkspaceRoots::default());
        Self {
            host: drafts::DraftHost::new(
                host,
                #[cfg(not(target_arch = "wasm32"))]
                sources.clone(),
            ),
            state: State::shared(sources),
        }
    }

    pub fn host(&self) -> &H {
        self.host.inner()
    }

    /// Detach every debugger once the window they belong to is gone, so no game
    /// stays paused for them and nothing holds the port.
    #[cfg(all(feature = "debugger", not(target_arch = "wasm32")))]
    pub async fn detach_debuggers(&self) {
        self.state.debugger.detach_all().await;
    }

    pub async fn search(&self, body: SearchRequest) -> Result<SearchResponse, HostError> {
        routed(body.expects(), search::handle(self, body)).await
    }

    pub async fn knowledge(&self, body: KnowledgeRequest) -> Result<KnowledgeResponse, HostError> {
        routed(body.expects(), async {
            // An installed release answers vanilla questions before GitHub.
            #[cfg(feature = "vanilla")]
            if let Some(answer) =
                vanilla::knowledge::answer(&self.host, &self.state.vanilla, &body).await
            {
                return answer;
            }
            knowledge::handle(&self.host, &self.state.knowledge, body).await
        })
        .await
    }

    #[cfg(feature = "build")]
    pub async fn extension(
        &self,
        body: salp_protocol::ExtensionRequest,
    ) -> Result<salp_protocol::ExtensionResponse, HostError> {
        routed(body.expects(), extensions::handle(&self.host, body)).await
    }

    pub async fn handle(&self, request: Request) -> Result<Response, HostError> {
        match request {
            #[cfg(not(target_arch = "wasm32"))]
            Request::ContentLog(body) => routed(body.expects(), content_log::handle(self, body))
                .await
                .map(Response::ContentLog),
            #[cfg(target_arch = "wasm32")]
            Request::ContentLog(_) => Err(unserved(Domain::ContentLog)),
            #[cfg(all(feature = "debugger", not(target_arch = "wasm32")))]
            Request::Debugger(body) => routed(body.expects(), debugger::handle(self, body))
                .await
                .map(Response::Debugger),
            #[cfg(not(all(feature = "debugger", not(target_arch = "wasm32"))))]
            Request::Debugger(_) => Err(unserved(Domain::Debugger)),
            #[cfg(all(feature = "bds", not(target_arch = "wasm32")))]
            Request::Bds(body) => routed(body.expects(), bds::handle(self, body))
                .await
                .map(Response::Bds),
            #[cfg(not(all(feature = "bds", not(target_arch = "wasm32"))))]
            Request::Bds(_) => Err(unserved(Domain::Bds)),
            Request::Project(body) => routed(body.expects(), project::handle(&self.host, body))
                .await
                .map(Response::Project),
            Request::Fs(body) => routed(body.expects(), fs::handle(&self.host, body))
                .await
                .map(Response::Fs),
            Request::Search(body) => self.search(body).await.map(Response::Search),
            #[cfg(feature = "build")]
            Request::Build(body) => {
                routed(body.expects(), self.state.builds.handle(&self.host, body))
                    .await
                    .map(Response::Build)
            }
            #[cfg(not(feature = "build"))]
            Request::Build(_) => Err(unserved(Domain::Build)),
            #[cfg(feature = "world")]
            Request::World(body) => routed(
                body.expects(),
                world::handle(&self.host, &self.state.world, body),
            )
            .await
            .map(Response::World),
            #[cfg(not(feature = "world"))]
            Request::World(_) => Err(unserved(Domain::World)),
            #[cfg(target_arch = "wasm32")]
            Request::Git(_) => Err(unserved(Domain::Git)),
            #[cfg(not(target_arch = "wasm32"))]
            Request::Git(body) => routed(body.expects(), self.host.git(body))
                .await
                .map(Response::Git),
            Request::Language(body) => routed(body.expects(), language::handle(self, body))
                .await
                .map(Response::Language),
            Request::Hub(body) => routed(body.expects(), hub::handle(&self.host, body))
                .await
                .map(Response::Hub),
            #[cfg(feature = "lint")]
            Request::Lint(body) => routed(body.expects(), lint::handle(self, body))
                .await
                .map(Response::Lint),
            #[cfg(not(feature = "lint"))]
            Request::Lint(_) => Err(unserved(Domain::Lint)),
            Request::Knowledge(body) => self.knowledge(body).await.map(Response::Knowledge),
            #[cfg(feature = "vanilla")]
            Request::Vanilla(body) => routed(
                body.expects(),
                vanilla::handle(&self.host, &self.state.vanilla, body),
            )
            .await
            .map(Response::Vanilla),
            #[cfg(not(feature = "vanilla"))]
            Request::Vanilla(_) => Err(unserved(Domain::Vanilla)),
            Request::Storage(body) => routed(body.expects(), storage::handle(self, body))
                .await
                .map(Response::Storage),
            Request::Draft(body) => routed(body.expects(), drafts::handle(self, body))
                .await
                .map(Response::Draft),
            #[cfg(feature = "build")]
            Request::Extension(body) => self.extension(body).await.map(Response::Extension),
            #[cfg(not(feature = "build"))]
            Request::Extension(_) => Err(unserved(Domain::Extension)),
        }
    }
}

/// Await a domain handler and check its answer against the protocol's route
/// table. A mismatch is a service bug, so it panics in debug builds and tests.
async fn routed<R: Debug>(
    expects: fn(&R) -> bool,
    response: impl Future<Output = Result<R, HostError>>,
) -> Result<R, HostError> {
    let response = response.await?;
    debug_assert!(
        expects(&response),
        "service answered with an undeclared response variant: {response:?}"
    );
    Ok(response)
}

#[cfg(test)]
mod host_contract;
#[cfg(test)]
mod test_support;

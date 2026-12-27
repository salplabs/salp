//! Lint domain: one engine for the CLI, desktop and browser hosts.
//!
//! When a language session is open for the project, language rules run on its
//! salsa database (open editor buffers included) instead of indexing the
//! project a second time.

use salp_lint::{LanguageBackend, LintEnvironment};
use salp_protocol::{
    HostError, LintCategory, LintReport, LintRequest, LintResponse, LintRunRequest,
};

use crate::error;
use crate::host::{Host, ProjectAdmit};
use crate::Service;

pub(crate) async fn handle<H: Host>(
    service: &Service<H>,
    request: LintRequest,
) -> Result<LintResponse, HostError> {
    match request {
        LintRequest::Run(request) => run(service, request, true).await.map(LintResponse::Report),
        #[cfg(all(feature = "build", feature = "world", not(target_arch = "wasm32")))]
        LintRequest::Ci(request) => crate::ci::run(service, request).await.map(LintResponse::Ci),
        #[cfg(not(all(feature = "build", feature = "world", not(target_arch = "wasm32"))))]
        LintRequest::Ci(_) => Err(HostError::unsupported(
            "CI runs need the Salp App or the command line",
        )),
    }
}

/// `open_editors` checks an open language session's text instead of saved files.
pub(crate) async fn run<H: Host>(
    service: &Service<H>,
    run: LintRunRequest,
    open_editors: bool,
) -> Result<LintReport, HostError> {
    let host = &service.host;
    let project = host.admit_project(&run.root_path)?;
    let environment = LintEnvironment {
        root_uri: host.lsp_root_uri(&run.root_path),
    };

    #[cfg(feature = "language")]
    let mut backend = if open_editors && run.runs(LintCategory::Language) {
        session::SessionBackend::open(
            host,
            &service.state.languages,
            &project.source_id,
            &environment.root_uri,
        )
        .await?
    } else {
        None
    };
    #[cfg(feature = "language")]
    let backend = backend
        .as_mut()
        .map(|backend| backend as &mut dyn LanguageBackend);
    #[cfg(not(feature = "language"))]
    let backend: Option<&mut dyn LanguageBackend> = {
        let _ = (LintCategory::Language, open_editors);
        None
    };

    #[cfg(all(feature = "build", feature = "language"))]
    let builder = Some(crate::speculation::CheckBuild::new(host, &run.root_path)?);
    #[cfg(all(feature = "build", feature = "language"))]
    let builder = builder
        .as_ref()
        .map(|builder| builder as &dyn salp_lint::ProjectBuilder);
    #[cfg(not(all(feature = "build", feature = "language")))]
    let builder = None;

    salp_lint::run(
        project.source_fs.as_ref(),
        &run,
        &environment,
        backend,
        builder,
    )
    .await
    .map_err(|error| match error {
        salp_lint::LintError::Unavailable(_) => HostError::unsupported(error.to_string()),
        salp_lint::LintError::Config(_) => error::invalid(error),
        other => error::internal(other),
    })
}

#[cfg(feature = "language")]
mod session {
    use salp_lint::{
        content_hash, BoxFuture, LanguageAnalysis, LanguageBackend, LanguageInventory,
    };
    use salp_protocol::{ErrorCode, HostError};

    use crate::host::Host;
    use crate::lsp_sessions::LanguageSessions;

    /// How often an edit may cancel a session lint before it gives up.
    const LINT_ATTEMPTS: usize = 4;

    /// Language rules over an open, seeded language session.
    ///
    /// The session's actor only prepares the jobs; they run on a blocking
    /// worker so completions and hovers are not queued behind a project-wide
    /// pass. An edit to the session cancels them, and the lint prepares again
    /// against the new revision.
    pub(super) struct SessionBackend<'a, H: Host> {
        host: &'a H,
        sessions: &'a LanguageSessions,
        id: String,
        inventory: Option<LanguageInventory>,
    }

    impl<'a, H: Host> SessionBackend<'a, H> {
        /// `None` when no session analyzes `root_uri` or its workspace scan
        /// has not finished; the engine then installs its own analysis.
        pub(super) async fn open(
            host: &'a H,
            sessions: &'a LanguageSessions,
            source_id: &str,
            root_uri: &str,
        ) -> Result<Option<Self>, HostError> {
            let Some(id) = sessions.lint_session(source_id, root_uri).await else {
                return Ok(None);
            };
            let Some((sources, fingerprint)) = sessions.lint_sources(&id, root_uri).await? else {
                return Ok(None);
            };
            let files = sources
                .into_iter()
                .map(|(path, source)| {
                    let hash = content_hash(&source);
                    (path, hash)
                })
                .collect();
            Ok(Some(Self {
                host,
                sessions,
                id,
                inventory: Some(LanguageInventory { files, fingerprint }),
            }))
        }

        async fn run(&self, paths: Vec<String>) -> Result<LanguageAnalysis, HostError> {
            for _ in 0..LINT_ATTEMPTS {
                let (jobs, fingerprint) =
                    self.sessions.prepare_lint(&self.id, paths.clone()).await?;
                let files = self.host.spawn_blocking(move || Ok(jobs.run())).await?;
                if let Some(files) = files {
                    return Ok(LanguageAnalysis { files, fingerprint });
                }
            }
            Err(HostError::new(
                ErrorCode::Cancelled,
                "the project kept changing while it was checked; check again once edits settle",
            ))
        }
    }

    impl<H: Host> LanguageBackend for SessionBackend<'_, H> {
        fn inventory(&mut self) -> BoxFuture<'_, LanguageInventory> {
            let inventory = self.inventory.take().unwrap_or_default();
            Box::pin(async move { inventory })
        }

        fn analyze(
            &mut self,
            paths: Vec<String>,
        ) -> BoxFuture<'_, Result<LanguageAnalysis, String>> {
            Box::pin(async move { self.run(paths).await.map_err(|error| error.message) })
        }
    }
}

//! Lint domain: one engine for the CLI, desktop and browser hosts.
//!
//! When a language session is open for the project, language rules run on its
//! snapshot (open editor buffers included) instead of indexing the
//! project a second time.

use salp_lint::{LanguageBackend, LintEnvironment};
use salp_protocol::{
    HostError, LintCategory, LintReport, LintRequest, LintResponse, LintRunRequest,
};

use crate::error;
use crate::host::{AdmittedProject, Host, ProjectAdmit};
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

impl<H: Host> Service<H> {
    /// Lint saved files with the supplied overlays, independent of open editor sessions.
    pub async fn lint_saved(&self, request: LintRunRequest) -> Result<LintReport, HostError> {
        let (project, environment) = self.lint_input(&request)?;
        self.lint_with(request, project, environment, None).await
    }

    fn lint_input(
        &self,
        run: &LintRunRequest,
    ) -> Result<(AdmittedProject, LintEnvironment), HostError> {
        let project = self.host.admit_project(&run.root_path)?;
        let environment = LintEnvironment {
            root_uri: self.host.lsp_root_uri(&run.root_path),
        };
        Ok((project, environment))
    }

    async fn lint_with(
        &self,
        run: LintRunRequest,
        project: AdmittedProject,
        environment: LintEnvironment,
        backend: Option<&mut dyn LanguageBackend>,
    ) -> Result<LintReport, HostError> {
        #[cfg(all(feature = "build", feature = "language"))]
        let builder = Some(crate::speculation::CheckBuild::new(
            &self.host,
            &run.root_path,
        )?);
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
}

/// `open_editors` checks an open language session's text instead of saved files.
pub(crate) async fn run<H: Host>(
    service: &Service<H>,
    run: LintRunRequest,
    open_editors: bool,
) -> Result<LintReport, HostError> {
    #[cfg(feature = "language")]
    if open_editors && run.runs(LintCategory::Language) {
        let (project, environment) = service.lint_input(&run)?;
        let mut backend = session::SessionBackend::open(
            &service.host,
            &service.state.languages,
            &project.source_id,
            &environment.root_uri,
        )
        .await?;
        let backend = backend
            .as_mut()
            .map(|backend| backend as &mut dyn LanguageBackend);
        return service.lint_with(run, project, environment, backend).await;
    }
    #[cfg(not(feature = "language"))]
    let _ = (LintCategory::Language, open_editors);
    service.lint_saved(run).await
}

#[cfg(feature = "language")]
mod session {
    use salp_lint::{BoxFuture, FileFindings, LanguageBackend, LanguageInventory};
    use salp_protocol::HostError;

    use crate::host::Host;
    use crate::lsp_sessions::LanguageSessions;

    /// Language rules over an open, seeded language session.
    ///
    /// The session's actor only prepares the jobs; they run on a blocking
    /// worker so completions and hovers are not queued behind a project-wide
    /// pass. An edit to the session cancels them, and the engine asks again
    /// for the new revision.
    pub(super) struct SessionBackend<'a, H: Host> {
        host: &'a H,
        sessions: &'a LanguageSessions,
        id: String,
        root_uri: String,
        /// What [`Self::open`] read, until the engine takes it.
        inventory: Option<LanguageInventory>,
        /// The project revision of the last inventory.
        revision: u64,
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
            let mut backend = Self {
                host,
                sessions,
                id,
                root_uri: root_uri.to_owned(),
                inventory: None,
                revision: 0,
            };
            backend.inventory = backend.read_inventory().await?;
            Ok(backend.inventory.is_some().then_some(backend))
        }

        async fn read_inventory(&mut self) -> Result<Option<LanguageInventory>, HostError> {
            let sources = self.sessions.lint_sources(&self.id, &self.root_uri).await?;
            Ok(sources.map(|(sources, fingerprint, revision)| {
                self.revision = revision;
                let files = sources
                    .into_iter()
                    .map(|(path, source)| {
                        let hash = salp_lint::hash_revision(&source);
                        (path, hash)
                    })
                    .collect();
                LanguageInventory { files, fingerprint }
            }))
        }

        async fn run(&self, paths: Vec<String>) -> Result<Option<Vec<FileFindings>>, HostError> {
            let jobs = self
                .sessions
                .prepare_lint(&self.id, paths, self.revision)
                .await?;
            match jobs {
                Some(jobs) => self.host.spawn_blocking(move || Ok(jobs.run())).await,
                None => Ok(None),
            }
        }
    }

    impl<H: Host> LanguageBackend for SessionBackend<'_, H> {
        fn inventory(&mut self) -> BoxFuture<'_, Result<LanguageInventory, String>> {
            Box::pin(async move {
                if let Some(inventory) = self.inventory.take() {
                    return Ok(inventory);
                }
                self.read_inventory()
                    .await
                    .map_err(|error| error.message)?
                    .ok_or_else(|| "the language session closed while it was checked".into())
            })
        }

        fn analyze(
            &mut self,
            paths: Vec<String>,
        ) -> BoxFuture<'_, Result<Option<Vec<FileFindings>>, String>> {
            Box::pin(async move { self.run(paths).await.map_err(|error| error.message) })
        }
    }

    #[cfg(test)]
    mod tests {
        use std::sync::Arc;

        use salp_protocol::{LintCategory, LintRunRequest};

        use super::*;

        /// Breaks both files after the engine chose what to analyze.
        struct Edited<'a> {
            session: SessionBackend<'a, crate::BrowserHost>,
            edits: Vec<(&'static str, &'static str)>,
        }

        impl LanguageBackend for Edited<'_> {
            fn inventory(&mut self) -> BoxFuture<'_, Result<LanguageInventory, String>> {
                self.session.inventory()
            }

            fn analyze(
                &mut self,
                paths: Vec<String>,
            ) -> BoxFuture<'_, Result<Option<Vec<FileFindings>>, String>> {
                Box::pin(async move {
                    let edits = std::mem::take(&mut self.edits);
                    self.session
                        .sessions
                        .with_analysis(&self.session.id, move |analysis| {
                            for (path, text) in edits {
                                analysis.apply_workspace_file_change(path, Some(text), None);
                            }
                        })
                        .await
                        .map_err(|error| error.message)?;
                    self.session.analyze(paths).await
                })
            }
        }

        #[tokio::test]
        async fn one_report_never_mixes_two_project_states() {
            const A: &str = "BP/entities/a.json";
            const B: &str = "BP/entities/b.json";
            let service = crate::Service::new(crate::BrowserHost::new(|| 0));
            service.host().register_root(
                "p",
                Arc::new(salp_fs::MemFs::with_files([
                    ("config.json", r#"{"name":"Lint","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#),
                    (A, "{}"),
                    (B, "{}"),
                ])),
            );
            let sessions = &service.state.languages;
            let (id, _) = sessions
                .open_session(service.host(), "p".into(), None)
                .await
                .unwrap();
            sessions.await_seed(id.clone()).await.unwrap();

            // Only A's findings are cached.
            let mut request = LintRunRequest::new("p");
            request.categories = vec![LintCategory::Language];
            request.paths = vec![A.into()];
            crate::lint::run(&service, request.clone(), true)
                .await
                .unwrap();

            request.paths.clear();
            let (project, environment) = service.lint_input(&request).unwrap();
            let root_uri = environment.root_uri.clone();
            let session =
                SessionBackend::open(service.host(), sessions, &project.source_id, &root_uri)
                    .await
                    .unwrap()
                    .unwrap();
            let mut backend = Edited {
                session,
                edits: vec![(A, "{"), (B, "{")],
            };
            let report = service
                .lint_with(request, project, environment, Some(&mut backend))
                .await
                .unwrap();
            let broken = report
                .diagnostics
                .iter()
                .filter(|finding| finding.rule == "std/json/syntax")
                .filter_map(|finding| finding.path.as_deref())
                .collect::<std::collections::BTreeSet<_>>();
            assert_eq!(broken, [A, B].into(), "{:#?}", report.diagnostics);
            sessions.dispose_session(id).await.unwrap();
        }
    }
}

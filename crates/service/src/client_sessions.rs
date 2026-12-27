//! Ends the sessions of a client that is gone, such as a page that was reloaded.

use futures_util::future::join_all;
use salp_protocol::{Request, SearchRequest, SessionIdRequest};

use crate::{Host, Service};

/// The sessions that were open at one moment, as the requests that close them.
pub struct OpenSessions(Vec<Request>);

impl OpenSessions {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl<H: Host> Service<H> {
    /// Every language, build, search, world and structure session, also those that are
    /// still opening. Debuggers are not among them.
    pub fn open_sessions(&self) -> OpenSessions {
        let state = &self.state;
        let id = |session_id| SessionIdRequest { session_id };
        let mut close: Vec<Request> = Vec::new();
        let searches = state.searches.open_ids().into_iter();
        close.extend(searches.map(|it| Request::Search(SearchRequest::CloseSession(id(it)))));
        #[cfg(feature = "language")]
        {
            use salp_protocol::LanguageRequest::DisposeSession;
            let languages = state.languages.open_ids().into_iter();
            close.extend(languages.map(|it| Request::Language(DisposeSession(id(it)))));
        }
        #[cfg(feature = "build")]
        {
            use salp_protocol::{BuildRequest::DisposeSession, BuildSessionRequest};
            let builds = state.builds.open_ids().into_iter();
            close.extend(builds.map(|session_id| {
                Request::Build(DisposeSession(BuildSessionRequest { session_id }))
            }));
        }
        #[cfg(feature = "world")]
        {
            use salp_protocol::WorldRequest::{CloseSession, CloseStructureSession};
            let worlds = state.world.open_worlds().into_iter();
            close.extend(worlds.map(|it| Request::World(CloseSession(id(it)))));
            let structures = state.world.open_structures().into_iter();
            close.extend(structures.map(|it| Request::World(CloseStructureSession(id(it)))));
        }
        OpenSessions(close)
    }

    /// Close `sessions` as their client would have. Work they already accepted finishes
    /// first. One that is closed by now is left alone, and so are newer ones.
    pub async fn close_sessions(&self, sessions: OpenSessions) {
        // An error means that a session is gone already or that its cleanup failed. It
        // is closed either way, and nobody is left to tell.
        join_all(sessions.0.into_iter().map(|request| self.handle(request))).await;
    }
}

#[cfg(all(test, feature = "build", feature = "language", feature = "world"))]
mod tests {
    use super::*;
    use crate::test_support::MemHost;
    use salp_protocol::{
        BuildRequest, BuildSessionOpenRequest, LanguageRequest, LspOpenRequest, Response,
        StructureCreateRequest, WorldProjectPathRequest, WorldRequest, WorldResponse,
    };

    async fn open_one_of_each(service: &Service<MemHost>, project: &str) {
        let create = WorldRequest::CreateStructure(StructureCreateRequest {
            size: [1, 1, 1],
            initial_block: None,
        });
        let created = service.handle(Request::World(create)).await.unwrap();
        let Response::World(WorldResponse::StructureBytes { contents }) = created else {
            panic!("no structure: {created:?}");
        };
        for request in [
            Request::Language(LanguageRequest::OpenSession(LspOpenRequest {
                path: "/project".into(),
                root_uri: None,
            })),
            Request::Build(BuildRequest::OpenSession(BuildSessionOpenRequest {
                path: "/project".into(),
                config_path: None,
                options: Default::default(),
            })),
            Request::Search(SearchRequest::OpenSession {
                root_path: "/project".into(),
            }),
            Request::World(WorldRequest::OpenSession(WorldProjectPathRequest {
                project_path: project.into(),
                world_path: "worlds/demo".into(),
            })),
            Request::World(WorldRequest::OpenStructureSession { contents }),
        ] {
            service.handle(request).await.unwrap();
        }
    }

    #[tokio::test]
    async fn sessions_of_a_gone_client_end_and_newer_ones_stay() {
        let project = tempfile::tempdir().unwrap();
        let world = project.path().join("worlds/demo/db");
        std::fs::create_dir_all(&world).unwrap();
        drop(salp_world::WorldDb::open(&world).unwrap());
        let project = project.path().to_str().unwrap();
        let service = Service::new(MemHost::new(&[(
            "config.json",
            r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
        )]));
        assert!(service.open_sessions().is_empty());

        open_one_of_each(&service, project).await;
        let old = service.open_sessions();
        assert_eq!(old.0.len(), 5);
        // The next page opens its own before the old ones are closed.
        open_one_of_each(&service, project).await;
        assert_eq!(service.open_sessions().0.len(), 10);

        // Its client may have closed one itself.
        service.handle(old.0[0].clone()).await.unwrap();
        service.close_sessions(old).await;
        let new = service.open_sessions();
        assert_eq!(new.0.len(), 5);
        service.close_sessions(new).await;
        assert!(service.open_sessions().is_empty());
    }
}

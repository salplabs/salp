use super::*;
use crate::{
    host::{BoxFuture, Host, HostConfig, HostFs, ProjectAdmit},
    test_support::MemHost,
};
use std::sync::atomic::{AtomicUsize, Ordering};
struct EditOnYield {
    inner: MemHost,
    actor: Actor<salp_analysis::Analysis>,
    turns: AtomicUsize,
}
impl ProjectAdmit for EditOnYield {
    fn admit_project(&self, path: &str) -> Result<crate::host::AdmittedProject, HostError> {
        self.inner.admit_project(path)
    }
}

impl HostFs for EditOnYield {}

impl Host for EditOnYield {
    fn now_millis(&self) -> u64 {
        0
    }
    fn sleep(&self, duration: std::time::Duration) -> BoxFuture<'static, ()> {
        assert_eq!(duration, std::time::Duration::ZERO);
        let edit = self.turns.fetch_add(1, Ordering::SeqCst) == 1;
        let actor = self.actor.clone();
        Box::pin(async move {
            tokio::task::yield_now().await;
            if edit {
                actor
                    .call(|analysis| {
                        Box::pin(async move {
                            analysis.open_document(
                                "file:///document.json".into(),
                                "json".into(),
                                1,
                                "{\"new\":true}".into(),
                                true,
                            );
                        })
                    })
                    .await
                    .unwrap();
            }
        })
    }

    fn config(&self) -> &HostConfig {
        self.inner.config()
    }
    fn emit(&self, _: salp_protocol::Event) {}
}
#[tokio::test]
async fn cooperative_model_steps_admit_queued_edits_and_revoke_old_source() {
    let inner = MemHost::new(&[]);
    let (actor, job) = Actor::spawn(&inner, "model-test", || {
        Box::pin(async {
            let mut analysis = salp_analysis::Analysis::try_new().unwrap();
            analysis.open_document(
                "file:///document.json".into(),
                "json".into(),
                1,
                "{}".into(),
                true,
            );
            let job = analysis
                .prepare_json_editor_models(
                    "file:///document.json",
                    vec![String::new(); 2],
                    false,
                    true,
                )
                .unwrap();
            Ok((analysis, job))
        })
    })
    .await
    .unwrap();
    let host = EditOnYield {
        inner,
        actor,
        turns: AtomicUsize::new(0),
    };
    let error = run_editor_model_steps(&host, job).await.err().unwrap();
    assert_eq!(error.code, salp_protocol::ErrorCode::Cancelled);
    assert_eq!(host.turns.load(Ordering::SeqCst), 2);
}
#[cfg(not(target_arch = "wasm32"))]
#[tokio::test]
async fn native_model_worker_releases_actor_and_rejects_an_edit_before_delivery() {
    use crate::host::MaybeSend;
    use std::sync::Condvar;
    #[derive(Default)]
    struct Gate {
        started: tokio::sync::Notify,
        released: Mutex<bool>,
        wake: Condvar,
    }
    impl Gate {
        fn release(&self) {
            *self.released.lock().unwrap() = true;
            self.wake.notify_all();
        }
    }
    struct Release(Arc<Gate>);
    impl Drop for Release {
        fn drop(&mut self) {
            self.0.release();
        }
    }
    struct GatedHost {
        inner: MemHost,
        gate: Arc<Gate>,
    }
    impl ProjectAdmit for GatedHost {
        fn admit_project(&self, path: &str) -> Result<crate::host::AdmittedProject, HostError> {
            self.inner.admit_project(path)
        }
    }

    impl HostFs for GatedHost {}

    impl Host for GatedHost {
        fn now_millis(&self) -> u64 {
            0
        }

        fn spawn_blocking<F, R>(&self, f: F) -> BoxFuture<'static, Result<R, HostError>>
        where
            F: FnOnce() -> Result<R, HostError> + MaybeSend + 'static,
            R: MaybeSend + 'static,
        {
            let gate = Arc::clone(&self.gate);
            self.inner.spawn_blocking(move || {
                gate.started.notify_one();
                let mut released = gate.released.lock().unwrap();
                while !*released {
                    released = gate.wake.wait(released).unwrap();
                }
                drop(released);
                f()
            })
        }

        fn config(&self) -> &HostConfig {
            self.inner.config()
        }
        fn emit(&self, _: salp_protocol::Event) {}
    }
    let sessions = Arc::new(LanguageSessions::default());
    let gate = Arc::new(Gate::default());
    let _release = Release(Arc::clone(&gate));
    let host = Arc::new(GatedHost {
        gate: Arc::clone(&gate),
        inner: MemHost::new(&[(
            "config.json",
            r#"{"name":"Demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
        )]),
    });
    let (id, _) = sessions
        .open_session(
            host.as_ref(),
            "/project".into(),
            Some("file:///project".into()),
        )
        .await
        .unwrap();
    sessions.await_seed(id.clone()).await.unwrap();
    let uri = "file:///project/document.json";
    sessions.send_batch(id.clone(), vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":"{}"}}})]).await.unwrap();
    let query = {
        let sessions = Arc::clone(&sessions);
        let host = Arc::clone(&host);
        let id = id.clone();
        tokio::spawn(async move {
            sessions
                .query(
                    host.as_ref(),
                    id,
                    salp_protocol::LanguageQuery::JsonEditorModels {
                        uri: uri.into(),
                        pointers: vec![String::new()],
                        recursive: true,
                        skip_validation: None,
                        known: None,
                    },
                )
                .await
        })
    };
    gate.started.notified().await;
    // This must finish while the model worker is still held at the gate.
    tokio::time::timeout(std::time::Duration::from_secs(5), sessions.send_batch(id.clone(), vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"{\"new\":true}"}]}})])).await.unwrap().unwrap();
    gate.release();
    let error = query.await.unwrap().unwrap_err();
    assert_eq!(error.code, salp_protocol::ErrorCode::Cancelled);
    sessions.dispose_session(id).await.unwrap();
}

//! Native per-session mutation scheduling. Admission and draining belong to the registry.
use futures_channel::oneshot;
use std::ops::Deref;
use std::sync::{Arc, Mutex};

pub(crate) struct BlockingSession<T> {
    value: Mutex<T>,
    mutations: Mutex<Option<oneshot::Receiver<()>>>,
}
impl<T> BlockingSession<T> {
    pub(crate) fn new(value: T) -> Self {
        Self {
            value: Mutex::new(value),
            mutations: Mutex::new(None),
        }
    }
}

pub(crate) struct BlockingOperation<T, G> {
    session: Arc<BlockingSession<T>>,
    _lease: G,
}
impl<T, G> BlockingOperation<T, G> {
    pub(crate) fn new(session: Arc<BlockingSession<T>>, lease: G) -> Self {
        Self {
            session,
            _lease: lease,
        }
    }
}
impl<T, G> Deref for BlockingOperation<T, G> {
    type Target = Mutex<T>;
    fn deref(&self) -> &Self::Target {
        &self.session.value
    }
}
impl<T: Send + 'static, G: Send + 'static> BlockingOperation<T, G> {
    /// Accepted Save jobs own their lease even if the reply is never polled.
    pub(crate) fn run<R: Send + 'static>(
        self,
        operation: impl FnOnce(&Mutex<T>) -> R + Send + 'static,
    ) -> impl std::future::Future<Output = Result<R, tokio::task::JoinError>> + Send {
        // Reserve the turn synchronously; task polling order cannot reorder
        // two accepted edits/saves. Dropping completion also releases on panic.
        let (completion, turn) = oneshot::channel();
        let predecessor = self
            .session
            .mutations
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .replace(turn);
        let job = tokio::spawn(async move {
            if let Some(predecessor) = predecessor {
                let _ = predecessor.await;
            }
            tokio::task::spawn_blocking(move || {
                let _completion = completion;
                operation(&self)
            })
            .await
        });
        async move { job.await? }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_registry::{Lease, SessionRegistry};
    use std::future::Future;
    use std::sync::mpsc;

    type TestOperation<T> = BlockingOperation<T, Lease<String, Arc<BlockingSession<T>>>>;

    struct TestSession<T> {
        executor: Arc<BlockingSession<T>>,
        registry: SessionRegistry<String, Arc<BlockingSession<T>>>,
    }
    impl<T> TestSession<T> {
        fn new(value: T) -> Self {
            let executor = Arc::new(BlockingSession::new(value));
            let registry = SessionRegistry::default();
            registry
                .reserve("test".into())
                .unwrap()
                .publish(Arc::clone(&executor))
                .unwrap();
            Self { executor, registry }
        }
        fn admit(&self) -> Option<TestOperation<T>> {
            self.registry
                .lease("test")
                .unwrap()
                .map(|lease| BlockingOperation::new(Arc::clone(&lease), lease))
        }
        fn close(&self) -> impl Future<Output = ()> {
            let close = self.registry.begin_close("test").unwrap();
            async move {
                if let Some(close) = close {
                    if close.is_leader() {
                        close.finish(Ok(())).await.unwrap();
                    } else {
                        close.wait().await.unwrap();
                    }
                }
            }
        }
    }
    impl<T> Deref for TestSession<T> {
        type Target = BlockingSession<T>;
        fn deref(&self) -> &Self::Target {
            &self.executor
        }
    }

    #[tokio::test]
    async fn close_refuses_late_work_and_waits_for_all_admitted_handles() {
        let session = Arc::new(TestSession::new(0));
        let first = session.admit().unwrap();
        let second = session.admit().unwrap();
        let closing = session.close();
        let repeated = session.close();
        assert!(session.admit().is_none());
        tokio::pin!(closing, repeated);
        assert!(
            std::future::poll_fn(|cx| {
                std::task::Poll::Ready(closing.as_mut().poll(cx).is_pending())
            })
            .await
        );
        assert!(
            std::future::poll_fn(|cx| {
                std::task::Poll::Ready(repeated.as_mut().poll(cx).is_pending())
            })
            .await
        );
        drop(first);
        assert!(
            std::future::poll_fn(|cx| {
                std::task::Poll::Ready(closing.as_mut().poll(cx).is_pending())
            })
            .await
        );
        drop(second);
        tokio::time::timeout(std::time::Duration::from_secs(10), closing)
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), repeated)
            .await
            .unwrap();
        session.close().await;
    }

    #[tokio::test]
    async fn dropped_awaiter_cannot_abandon_started_publication() {
        let session = Arc::new(TestSession::new(0));
        let (entered, started) = tokio::sync::oneshot::channel();
        let (release, held) = mpsc::channel();
        let operation = session.admit().unwrap();
        let awaiting = tokio::spawn(operation.run(move |value| {
            entered.send(()).unwrap();
            held.recv_timeout(std::time::Duration::from_secs(10))
                .unwrap();
            *value.lock().unwrap() = 42;
        }));
        started.await.unwrap();
        awaiting.abort();
        assert!(awaiting.await.unwrap_err().is_cancelled());
        let closing = session.close();
        tokio::pin!(closing);
        assert!(
            std::future::poll_fn(|cx| {
                std::task::Poll::Ready(closing.as_mut().poll(cx).is_pending())
            })
            .await
        );
        release.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), closing)
            .await
            .unwrap();
        assert_eq!(*session.value.lock().unwrap(), 42);
    }

    #[tokio::test]
    async fn dropped_unpolled_awaiter_cannot_abandon_queued_publication() {
        let session = Arc::new(TestSession::new(Vec::new()));
        let (entered, started) = tokio::sync::oneshot::channel();
        let (release, held) = mpsc::channel();
        let first = tokio::spawn(session.admit().unwrap().run(move |value| {
            entered.send(()).unwrap();
            held.recv_timeout(std::time::Duration::from_secs(10))
                .unwrap();
            value.lock().unwrap().push(1);
        }));
        started.await.unwrap();
        let queued = session
            .admit()
            .unwrap()
            .run(|value| value.lock().unwrap().push(2));
        // The native dispatch accepted this operation; its caller may vanish
        // even before polling for the reply. Publication still belongs to the
        // session and Close must wait for it.
        drop(queued);
        let closing = session.close();
        assert!(session.admit().is_none());
        release.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), closing)
            .await
            .unwrap();
        first.await.unwrap().unwrap();
        assert_eq!(*session.value.lock().unwrap(), [1, 2]);
    }

    #[tokio::test]
    async fn another_session_runs_while_first_publication_is_held() {
        let first = Arc::new(TestSession::new(0));
        let second = Arc::new(TestSession::new(0));
        let (entered, started) = tokio::sync::oneshot::channel();
        let (release, held) = mpsc::channel();
        let job = tokio::spawn(first.admit().unwrap().run(move |_| {
            entered.send(()).unwrap();
            held.recv_timeout(std::time::Duration::from_secs(10))
                .unwrap();
        }));
        started.await.unwrap();
        second
            .admit()
            .unwrap()
            .run(|value| *value.lock().unwrap() = 9)
            .await
            .unwrap();
        second.close().await;
        assert_eq!(*second.value.lock().unwrap(), 9);
        release.send(()).unwrap();
        job.await.unwrap().unwrap();
        first.close().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn back_to_back_unpolled_runs_keep_admission_order_and_close_drains_them() {
        let mut sessions = Vec::new();
        for _ in 0..64 {
            let session = TestSession::new(Vec::new());
            let first = session
                .admit()
                .unwrap()
                .run(|value| value.lock().unwrap().push(1));
            let second = session
                .admit()
                .unwrap()
                .run(|value| value.lock().unwrap().push(2));
            drop((first, second));
            sessions.push(session);
        }
        for session in sessions {
            session.close().await;
            assert_eq!(*session.value.lock().unwrap(), [1, 2]);
        }
    }

    #[tokio::test]
    async fn admitted_mutations_are_serialized_and_close_drains_queued_work() {
        let session = Arc::new(TestSession::new(Vec::new()));
        let (entered, started) = tokio::sync::oneshot::channel();
        let (release, held) = mpsc::channel();
        let first = tokio::spawn(session.admit().unwrap().run(move |value| {
            entered.send(()).unwrap();
            held.recv_timeout(std::time::Duration::from_secs(10))
                .unwrap();
            value.lock().unwrap().push(1);
        }));
        started.await.unwrap();
        let second = tokio::spawn(session.admit().unwrap().run(|value| {
            value.lock().unwrap().push(2);
        }));
        let closing = session.close();
        release.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), closing)
            .await
            .unwrap();
        first.await.unwrap().unwrap();
        second.await.unwrap().unwrap();
        assert_eq!(*session.value.lock().unwrap(), [1, 2]);
    }
}

//! Session actors: each retained engine lives on its own host worker and is
//! only touched through queued jobs, so engines never need to be `Send`.

use futures_channel::{mpsc, oneshot};
use futures_util::StreamExt;
use salp_protocol::HostError;

use crate::error::closed;
use crate::host::{Host, LocalBoxFuture, MaybeSend};

#[cfg(not(target_arch = "wasm32"))]
type Job<S> = Box<dyn for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, ()> + Send>;
#[cfg(target_arch = "wasm32")]
type Job<S> = Box<dyn for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, ()>>;

#[cfg(not(target_arch = "wasm32"))]
fn job<S, F>(f: F) -> Job<S>
where
    F: for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, ()> + Send + 'static,
{
    Box::new(f)
}

#[cfg(target_arch = "wasm32")]
fn job<S, F>(f: F) -> Job<S>
where
    F: for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, ()> + 'static,
{
    Box::new(f)
}

/// Own cleanup/publication independently of its reply future. Keep the session
/// lease or close barrier inside the task, so dropping a transport request cannot
/// abandon accepted effects. Domain Actors and blocking queues still order work.
pub(crate) fn owned<R, F>(future: F) -> impl std::future::Future<Output = Result<R, HostError>>
where
    R: MaybeSend + 'static,
    F: std::future::Future<Output = R> + MaybeSend + 'static,
{
    let (reply, receiver) = oneshot::channel();
    let task = async move {
        let _ = reply.send(future.await);
    };
    #[cfg(not(target_arch = "wasm32"))]
    tokio::spawn(task);
    #[cfg(target_arch = "wasm32")]
    wasm_bindgen_futures::spawn_local(task);
    async move {
        receiver
            .await
            .map_err(|_| closed("retained session task stopped"))
    }
}

/// Handle to state owned by a worker. Dropping every handle stops the worker
/// after its queued jobs finish.
pub(crate) struct Actor<S> {
    jobs: mpsc::UnboundedSender<Job<S>>,
}

impl<S> Clone for Actor<S> {
    fn clone(&self) -> Self {
        Self {
            jobs: self.jobs.clone(),
        }
    }
}

impl<S: 'static> Actor<S> {
    #[cfg(all(test, not(target_arch = "wasm32")))]
    pub(crate) fn stopped_for_test() -> Self {
        let (jobs, queue) = mpsc::unbounded();
        drop(queue);
        Self { jobs }
    }

    /// Construct the state on a new worker and return what `init` reports.
    pub(crate) async fn spawn<H, T, F>(
        host: &H,
        name: &str,
        init: F,
    ) -> Result<(Self, T), HostError>
    where
        H: Host + ?Sized,
        T: MaybeSend + 'static,
        F: FnOnce() -> LocalBoxFuture<'static, Result<(S, T), HostError>> + MaybeSend + 'static,
    {
        let (jobs, mut queue) = mpsc::unbounded::<Job<S>>();
        let (ready, opened) = oneshot::channel();
        host.spawn_worker(
            name,
            Box::new(move || {
                Box::pin(async move {
                    let mut state = match init().await {
                        Ok((state, value)) => {
                            let _ = ready.send(Ok(value));
                            state
                        }
                        Err(error) => {
                            let _ = ready.send(Err(error));
                            return;
                        }
                    };
                    while let Some(job) = queue.next().await {
                        job(&mut state).await;
                    }
                })
            }),
        )?;
        let value = opened
            .await
            .map_err(|_| closed(format!("{name} stopped during open")))??;
        Ok((Self { jobs }, value))
    }

    /// Queue `f` behind earlier jobs and await its result.
    pub(crate) async fn call<R, F>(&self, f: F) -> Result<R, HostError>
    where
        R: MaybeSend + 'static,
        F: for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, R> + MaybeSend + 'static,
    {
        self.enqueue(f)?
            .await
            .map_err(|_| closed("session worker stopped"))
    }

    /// Like [`Self::call`], but fail when the worker does not answer in time.
    #[cfg(all(not(target_arch = "wasm32"), feature = "language"))]
    pub(crate) async fn call_within<R, F>(
        &self,
        timeout: std::time::Duration,
        f: F,
    ) -> Result<Option<R>, HostError>
    where
        R: Send + 'static,
        F: for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, R> + Send + 'static,
    {
        match tokio::time::timeout(timeout, self.enqueue(f)?).await {
            Ok(reply) => reply
                .map(Some)
                .map_err(|_| closed("session worker stopped")),
            Err(_) => Ok(None),
        }
    }

    /// Queue `f` without waiting for it: background work the caller never
    /// joins (speculative evaluation).
    #[cfg(all(feature = "build", feature = "language"))]
    pub(crate) fn detach<F>(&self, f: F) -> Result<(), HostError>
    where
        F: for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, ()> + MaybeSend + 'static,
    {
        self.enqueue(f).map(drop)
    }

    fn enqueue<R, F>(&self, f: F) -> Result<oneshot::Receiver<R>, HostError>
    where
        R: MaybeSend + 'static,
        F: for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, R> + MaybeSend + 'static,
    {
        let (reply, receiver) = oneshot::channel();
        self.jobs
            .unbounded_send(job(move |state: &mut S| {
                let pending = f(state);
                Box::pin(async move {
                    let _ = reply.send(pending.await);
                })
            }))
            .map_err(|_| closed("session worker stopped"))?;
        Ok(receiver)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::MemHost;

    #[tokio::test]
    async fn jobs_run_in_order_on_worker_owned_state() {
        let host = MemHost::new(&[]);
        let (actor, label) = Actor::<Vec<u32>>::spawn(&host, "test-actor", || {
            Box::pin(async { Ok((Vec::new(), "ready")) })
        })
        .await
        .unwrap();
        assert_eq!(label, "ready");
        for value in 0..4 {
            let actor = actor.clone();
            actor
                .call(move |state| Box::pin(async move { state.push(value) }))
                .await
                .unwrap();
        }
        let values = actor
            .call(|state| Box::pin(async move { state.clone() }))
            .await
            .unwrap();
        assert_eq!(values, [0, 1, 2, 3]);
    }

    #[tokio::test]
    async fn failed_init_reports_the_error_and_stops_the_worker() {
        let host = MemHost::new(&[]);
        let error = Actor::<()>::spawn::<_, (), _>(&host, "test-actor", || {
            Box::pin(async { Err(crate::error::invalid("bad project")) })
        })
        .await
        .err()
        .unwrap();
        assert_eq!(error.message, "bad project");
    }
}

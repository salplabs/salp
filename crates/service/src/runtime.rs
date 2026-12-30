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

/// Only an automatic poll may yield to later commands or be skipped when
/// its receiver disappears. Explicit requests and mutations stay FIFO.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Turn {
    Ordered,
    /// Ordered, and the editor waits for the answer while its user types.
    #[cfg(feature = "language")]
    Request,
    #[cfg(feature = "language")]
    Background,
}

impl Turn {
    /// Set the priority of a session thread for its next job.
    fn prioritize(self) {
        #[cfg(feature = "language")]
        if self == Self::Request {
            salp_analysis::priority::request();
        } else {
            salp_analysis::priority::long_work();
        }
    }
}

/// Bound both lookahead and the number of commands that can pass a poll.
#[cfg(feature = "language")]
const MAX_OVERTAKES: usize = 4;

/// Handle to state owned by a worker. Dropping every handle stops the worker
/// after its queued jobs finish.
pub(crate) struct Actor<S> {
    jobs: mpsc::UnboundedSender<(Turn, Job<S>)>,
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
        let (jobs, mut queue) = mpsc::unbounded::<(Turn, Job<S>)>();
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
                    while let Some((turn, job)) = queue.next().await {
                        turn.prioritize();
                        match turn {
                            Turn::Ordered => job(&mut state).await,
                            #[cfg(feature = "language")]
                            Turn::Request => job(&mut state).await,
                            #[cfg(feature = "language")]
                            Turn::Background => {
                                // A poll starts no readers until queued edits have had
                                // a turn to supersede them. Never wait for more input.
                                // Normally there is only one outstanding poll.
                                let mut later = Vec::new();
                                for _ in 0..MAX_OVERTAKES {
                                    match queue.try_recv() {
                                        Ok((Turn::Background, poll)) => later.push(poll),
                                        Ok((turn, command)) => {
                                            turn.prioritize();
                                            command(&mut state).await;
                                        }
                                        Err(_) => break,
                                    }
                                }
                                turn.prioritize();
                                job(&mut state).await;
                                for poll in later {
                                    poll(&mut state).await;
                                }
                            }
                        }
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
        self.call_as(Turn::Ordered, f).await
    }

    pub(crate) async fn call_as<R, F>(&self, turn: Turn, f: F) -> Result<R, HostError>
    where
        R: MaybeSend + 'static,
        F: for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, R> + MaybeSend + 'static,
    {
        self.enqueue(turn, f)?
            .await
            .map_err(|_| closed("session worker stopped"))
    }

    /// Queue `f` without waiting for it: background work the caller never
    /// joins (speculative evaluation).
    #[cfg(all(feature = "build", feature = "language"))]
    pub(crate) fn detach<F>(&self, f: F) -> Result<(), HostError>
    where
        F: for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, ()> + MaybeSend + 'static,
    {
        self.enqueue(Turn::Ordered, f).map(drop)
    }

    fn enqueue<R, F>(&self, turn: Turn, f: F) -> Result<oneshot::Receiver<R>, HostError>
    where
        R: MaybeSend + 'static,
        F: for<'a> FnOnce(&'a mut S) -> LocalBoxFuture<'a, R> + MaybeSend + 'static,
    {
        let (reply, receiver) = oneshot::channel();
        self.jobs
            .unbounded_send((
                turn,
                job(move |state: &mut S| {
                    #[cfg(feature = "language")]
                    if turn == Turn::Background && reply.is_canceled() {
                        return Box::pin(async {});
                    }
                    let pending = f(state);
                    Box::pin(async move {
                        let _ = reply.send(pending.await);
                    })
                }),
            ))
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

    #[cfg(feature = "language")]
    #[tokio::test]
    async fn a_burst_can_pass_a_poll_but_commands_and_pollers_each_stay_fifo() {
        let host = MemHost::new(&[]);
        let (actor, ()) = Actor::<Vec<usize>>::spawn(&host, "ordering", || {
            Box::pin(async { Ok((Vec::new(), ())) })
        })
        .await
        .unwrap();
        let (release, gate) = oneshot::channel();
        let barrier = actor
            .enqueue(Turn::Ordered, move |_| {
                Box::pin(async move { gate.await.unwrap() })
            })
            .unwrap();
        let mut replies = Vec::new();
        for n in 0..=2 * MAX_OVERTAKES {
            let turn = if n < 2 {
                Turn::Background
            } else {
                Turn::Ordered
            };
            replies.push(
                actor
                    .enqueue(turn, move |state| Box::pin(async move { state.push(n) }))
                    .unwrap(),
            );
        }
        release.send(()).unwrap();
        barrier.await.unwrap();
        for reply in replies {
            reply.await.unwrap();
        }
        let order = actor
            .call(|state| Box::pin(async move { std::mem::take(state) }))
            .await
            .unwrap();
        assert_eq!(order, [2, 3, 4, 0, 1, 5, 6, 7, 8]);
    }

    #[cfg(all(feature = "language", target_os = "macos"))]
    #[tokio::test]
    async fn only_requests_of_the_editor_run_under_the_time_constraint() {
        fn priority() -> i32 {
            // SAFETY: every field is an integer, and `count` is their number.
            unsafe {
                let mut info = std::mem::zeroed::<libc::thread_extended_info>();
                let mut count = (size_of_val(&info) / 4) as _;
                let thread = libc::pthread_mach_thread_np(libc::pthread_self());
                let read = libc::thread_info(
                    thread,
                    libc::THREAD_EXTENDED_INFO as _,
                    std::ptr::from_mut(&mut info).cast(),
                    &mut count,
                );
                assert_eq!(read, 0);
                info.pth_priority
            }
        }
        let host = MemHost::new(&[]);
        let (actor, ()) = Actor::<()>::spawn(&host, "priority", || {
            Box::pin(async {
                salp_analysis::priority::enter();
                Ok(((), ()))
            })
        })
        .await
        .unwrap();
        for (turn, real_time) in [
            (Turn::Request, true),
            (Turn::Ordered, false),
            (Turn::Request, true),
            (Turn::Background, false),
            (Turn::Request, true),
        ] {
            let run = actor.call_as(turn, |()| Box::pin(async { priority() }));
            assert_eq!(run.await.unwrap() > 63, real_time);
        }
    }

    #[cfg(feature = "language")]
    #[tokio::test]
    async fn abandoned_polls_do_not_drain_results_but_detached_commands_still_run() {
        let host = MemHost::new(&[]);
        let (actor, ()) =
            Actor::<Vec<u8>>::spawn(&host, "cancel", || Box::pin(async { Ok((vec![1], ())) }))
                .await
                .unwrap();
        let (release, gate) = oneshot::channel();
        let barrier = actor
            .enqueue(Turn::Ordered, move |_| {
                Box::pin(async move { gate.await.unwrap() })
            })
            .unwrap();
        drop(
            actor
                .enqueue(Turn::Background, |state| {
                    Box::pin(async move { state.clear() })
                })
                .unwrap(),
        );
        drop(
            actor
                .enqueue(Turn::Ordered, |state| {
                    Box::pin(async move { state.push(2) })
                })
                .unwrap(),
        );
        let next = actor
            .enqueue(Turn::Background, |state| {
                Box::pin(async move { std::mem::take(state) })
            })
            .unwrap();
        release.send(()).unwrap();
        barrier.await.unwrap();
        assert_eq!(next.await.unwrap(), [1, 2]);
    }
}

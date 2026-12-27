//! One stack-sized owner for a native checker, with interactive work ahead of
//! queued diagnostics. The owner is dropped on its own thread before shutdown.
use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};

type Job<T> = Box<dyn FnOnce(&mut T) + Send>;

struct Queue<T> {
    foreground: VecDeque<Job<T>>,
    background: VecDeque<Job<T>>,
    stopping: bool,
}

pub(super) struct Worker<T> {
    queue: Arc<(Mutex<Queue<T>>, Condvar)>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl<T: Default + Send + 'static> Worker<T> {
    pub(super) fn new() -> Result<Self, String> {
        let queue = Arc::new((
            Mutex::new(Queue {
                foreground: VecDeque::<Job<T>>::new(),
                background: VecDeque::<Job<T>>::new(),
                stopping: false,
            }),
            Condvar::new(),
        ));
        let jobs = Arc::clone(&queue);
        let thread = std::thread::Builder::new()
            .name("salp-typescript-analysis".into())
            .stack_size(salp_typescript::NATIVE_STACK_SIZE)
            .spawn(move || {
                let mut owner = T::default();
                loop {
                    let job = {
                        let (lock, wake) = &*jobs;
                        let mut queue = lock.lock().unwrap();
                        loop {
                            if let Some(job) = queue
                                .foreground
                                .pop_front()
                                .or_else(|| queue.background.pop_front())
                            {
                                break Some(job);
                            }
                            if queue.stopping {
                                break None;
                            }
                            queue = wake.wait(queue).unwrap();
                        }
                    };
                    let Some(job) = job else { break };
                    // Checker panics are handled per request. A panic in a
                    // job itself must not strand the other queued callers.
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| job(&mut owner)))
                        .is_err()
                    {
                        owner = T::default();
                    }
                }
            })
            .map_err(|error| format!("Could not start TypeScript analysis: {error}"))?;
        Ok(Self {
            queue,
            thread: Some(thread),
        })
    }

    /// Called only on the owner thread, between files of a background
    /// job. Release the queue lock before entering any foreground job.
    pub(super) fn foreground(&self) -> impl Fn(&mut T) + Send + 'static {
        let queue = Arc::clone(&self.queue);
        move |owner| loop {
            let job = queue.0.lock().unwrap().foreground.pop_front();
            let Some(job) = job else { break };
            job(owner);
        }
    }

    #[cfg(test)]
    pub(super) fn wait_for_queued_job(&self) {
        let (lock, wake) = &*self.queue;
        let (_queue, wait) = wake
            .wait_timeout_while(
                lock.lock().unwrap(),
                std::time::Duration::from_secs(5),
                |q| q.foreground.is_empty() && q.background.is_empty(),
            )
            .unwrap();
        assert!(!wait.timed_out());
    }

    #[cfg(test)]
    pub(super) fn enqueue_foreground(&self, job: impl FnOnce(&mut T) + Send + 'static) {
        self.queue
            .0
            .lock()
            .unwrap()
            .foreground
            .push_back(Box::new(job));
        self.queue.1.notify_one();
    }

    pub(super) fn run<R: Send + 'static>(
        &self,
        background: bool,
        run: impl FnOnce(&mut T) -> R + Send + 'static,
    ) -> Result<R, String> {
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        {
            let mut queue = self.queue.0.lock().unwrap();
            if queue.stopping {
                return Err("TypeScript analysis worker stopped".into());
            }
            let job: Job<T> = Box::new(move |owner| {
                let _ = send.send(run(owner));
            });
            if background {
                queue.background.push_back(job);
            } else {
                queue.foreground.push_back(job);
                #[cfg(feature = "script-benchmark")]
                {
                    use std::sync::atomic::Ordering;
                    crate::SCRIPT_FILES_AT_ENQUEUE.store(
                        crate::SCRIPT_FILES_CHECKED.load(Ordering::Acquire),
                        Ordering::Release,
                    );
                }
            }
        }
        self.queue.1.notify_one();
        receive
            .recv()
            .map_err(|_| "TypeScript analysis job failed".into())
    }
}

impl<T> Drop for Worker<T> {
    fn drop(&mut self) {
        self.queue.0.lock().unwrap().stopping = true;
        self.queue.1.notify_one();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_keep_one_owner_and_shutdown_releases_it() {
        let worker = Worker::<Option<Arc<()>>>::new().unwrap();
        let (first, lifetime) = worker
            .run(false, |owner| {
                *owner = Some(Arc::new(()));
                (
                    std::thread::current().id(),
                    Arc::downgrade(owner.as_ref().unwrap()),
                )
            })
            .unwrap();
        assert_eq!(
            worker.run(false, |_| std::thread::current().id()).unwrap(),
            first
        );
        assert!(lifetime.upgrade().is_some());
        drop(worker);
        assert!(lifetime.upgrade().is_none());
    }

    #[test]
    fn a_panicking_job_does_not_strand_the_next_request() {
        let worker = Worker::<()>::new().unwrap();
        assert!(worker
            .run(false, |_| panic!("test checker failure"))
            .is_err());
        worker.run(false, |_| ()).unwrap();
    }
}

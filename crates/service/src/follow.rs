//! Everything that follows an open project shares one watcher of its files.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use camino::Utf8PathBuf;
use futures_channel::mpsc;
use futures_util::StreamExt;
use salp_project_config::ProjectConfig;
use salp_protocol::HostError;
use salp_workspace::WorkspaceSources;

use crate::error;
use crate::watch::{is_relevant, ProjectWatcher, WatchedPath, Watching};

type Batches = mpsc::UnboundedReceiver<Vec<WatchedPath>>;

struct Listener {
    excluded: Vec<Utf8PathBuf>,
    batches: mpsc::UnboundedSender<Vec<WatchedPath>>,
}

#[derive(Clone, Default)]
struct Listeners(Arc<Mutex<BTreeMap<usize, Listener>>>);

impl Listeners {
    fn lock(&self) -> MutexGuard<'_, BTreeMap<usize, Listener>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The folders each listener ignores.
    fn excluded(&self) -> Vec<Vec<Utf8PathBuf>> {
        let listeners = self.lock();
        listeners.values().map(|one| one.excluded.clone()).collect()
    }
}

/// The running watcher of a project, for as long as something follows it.
pub(crate) struct WatchedProject {
    listeners: Listeners,
    _watcher: Watching,
}

impl WatchedProject {
    pub(crate) fn start(root: &str, sources: &Arc<WorkspaceSources>) -> Result<Self, HostError> {
        // Events name files by their real path.
        let root: PathBuf = std::fs::canonicalize(root).map_err(error::internal)?;
        let (watcher, events) = ProjectWatcher::for_sources(root.clone(), sources)?.split();
        let listeners = Listeners::default();
        let told = listeners.clone();
        std::thread::Builder::new()
            .name("salp-project-watch".into())
            .spawn(move || {
                while let Ok(paths) = events.next_paths(|| told.excluded()) {
                    for listener in told.lock().values() {
                        let wanted = |changed: &&WatchedPath| {
                            is_relevant(changed.path.as_std_path(), &root, &listener.excluded)
                        };
                        let paths = paths.iter().filter(wanted).cloned().collect::<Vec<_>>();
                        if !paths.is_empty() {
                            // Fails only while the listener is being dropped.
                            let _ = listener.batches.unbounded_send(paths);
                        }
                    }
                }
                // Nobody waits for a watcher that stopped.
                told.lock().clear();
            })
            .map_err(error::internal)?;
        Ok(Self {
            listeners,
            _watcher: watcher,
        })
    }
}

/// Receives the changes of a project. Dropping it ends [`Self::next`].
pub(crate) struct Follower {
    project: Arc<WatchedProject>,
    id: usize,
    batches: Arc<tokio::sync::Mutex<Batches>>,
}

impl Follower {
    pub(crate) fn new(project: Arc<WatchedProject>, excluded: Vec<Utf8PathBuf>) -> Self {
        let (sender, batches) = mpsc::unbounded();
        let id = {
            let mut listeners = project.listeners.lock();
            let id = listeners.last_key_value().map_or(0, |(last, _)| last + 1);
            listeners.insert(
                id,
                Listener {
                    excluded,
                    batches: sender,
                },
            );
            id
        };
        Self {
            project,
            id,
            batches: Arc::new(tokio::sync::Mutex::new(batches)),
        }
    }

    /// Ignore other folders from now on.
    pub(crate) fn exclude(&self, roots: Vec<Utf8PathBuf>) {
        if let Some(listener) = self.project.listeners.lock().get_mut(&self.id) {
            listener.excluded = roots;
        }
    }

    /// Waits for the next changed paths, without keeping the watcher alive.
    /// `None` once it stopped.
    pub(crate) fn next(&self) -> impl Future<Output = Option<Vec<WatchedPath>>> + Send + 'static {
        let batches = Arc::clone(&self.batches);
        async move { batches.lock().await.next().await }
    }
}

impl Drop for Follower {
    fn drop(&mut self) {
        self.project.listeners.lock().remove(&self.id);
    }
}

/// Project folders nothing follows: those in `outputs`, the outputs of every
/// profile, and worlds, whose databases change all the time.
pub(crate) fn excluded_roots(
    root: &str,
    config: &ProjectConfig,
    outputs: Vec<Utf8PathBuf>,
) -> Vec<Utf8PathBuf> {
    let mut roots = salp_project_config::output::project_output_roots(config);
    roots.extend(outputs.into_iter().map(|output| {
        // Events carry real paths, which the root may not be.
        match output.strip_prefix(root) {
            Ok(relative) if !relative.as_str().is_empty() => relative.to_owned(),
            _ => output,
        }
    }));
    roots.push("worlds".into());
    let worlds = config.worlds.iter().flatten();
    roots.extend(worlds.filter_map(|world| {
        let world = world.trim_start_matches("./");
        let folder = world.split('*').next()?.trim_end_matches('/');
        (!folder.is_empty()).then(|| folder.into())
    }));
    roots
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outputs_and_worlds_are_not_watched() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"Demo","packs":{"behavior":"BP"},"worlds":["./saves/*","./*"]}"#,
        )
        .unwrap();
        let outputs = vec!["/project/out".into(), "/games/packs".into()];
        let roots = excluded_roots("/project", &config, outputs);
        for root in ["out", "/games/packs", "worlds", "saves"] {
            assert!(roots.contains(&root.into()), "{roots:?}");
        }
        assert!(!roots.contains(&"".into()));
    }
}

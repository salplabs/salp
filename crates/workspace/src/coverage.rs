//! What a file system watcher lets a search trust. A search walks the project
//! once and marks the files it may look at. From then on the watcher says which
//! of them to read again, so a search with nothing to read makes no call at all.
//! Whatever may have been missed ends the trust until the next walk.

use std::collections::BTreeMap;
use std::ops::Bound;
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{is_within, PathKey, PathMapExt};
use salp_revision::Revision;

use crate::discover::is_search_source_path;
use crate::saved_sources::Searched;
use crate::{SourceExclusions, WorkspaceSources};

/// More changes than this since the last look are cheaper to find by a walk.
const MAX_CHANGES: usize = 1024;

/// Why the saved text of a path may not be what a search should see.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unverified {
    /// The walk found it, but no search has looked into it yet.
    Unread,
    /// It changed; the number tells changes apart.
    Changed(u64),
}

#[derive(Default)]
pub(crate) struct Coverage {
    watchers: usize,
    /// Counts the times changes may have been missed.
    epoch: u64,
    changes: u64,
    /// The exclusions of the walk the marked files come from, while trusted.
    exclusions: Option<Arc<SourceExclusions>>,
    unverified: BTreeMap<PathKey, Unverified>,
    /// The most entries `unverified` may have.
    room: usize,
}

impl Coverage {
    /// Trust nothing found so far.
    pub(crate) fn lose(&mut self) {
        self.epoch += 1;
        self.exclusions = None;
        self.unverified = BTreeMap::new();
        self.room = MAX_CHANGES;
    }

    /// Something at or below `scope` changed. `config` is the build's.
    pub(crate) fn change(&mut self, scope: &PathKey, config: Option<&Utf8Path>) {
        if self.watchers == 0 {
            return;
        }
        // These decide which files belong to the project.
        let decides = |name: &str| scope.as_str().eq_ignore_ascii_case(name);
        if decides("") || decides("config.json") || decides(".gitignore") {
            return self.lose();
        }
        if config.is_some_and(|config| decides(config.as_str())) {
            return self.lose();
        }
        if let Some(rules) = &self.exclusions {
            if rules.has_output_under(scope) {
                return self.lose();
            }
            if !is_search_source_path(scope) || rules.contains_path(scope) {
                return;
            }
        }
        self.changes += 1;
        let change = Unverified::Changed(self.changes);
        self.unverified.insert(scope.clone(), change);
        if self.unverified.len() > self.room {
            self.lose();
        }
    }
}

/// When a walk started: what changes later is not in it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct WalkStart {
    epoch: u64,
    changes: u64,
}

/// What a search may trust.
pub enum Trust {
    /// Nothing: walk the project.
    None,
    /// All but these paths. Read them and [`WorkspaceSources::settle`] them.
    Except {
        epoch: u64,
        exclusions: Arc<SourceExclusions>,
        paths: Vec<(Utf8PathBuf, Unverified)>,
    },
    /// Everything the search looks at.
    All {
        exclusions: Arc<SourceExclusions>,
        files: Searched,
    },
}

/// What was found at an unverified path.
pub enum Found {
    Text(Revision),
    /// A searchable file whose saved text this query does not need.
    Unread,
    /// A file searches don't look at.
    Other,
    Nothing,
}

/// A watcher that reports every change of the project's files to their owner,
/// until this is dropped.
pub struct SourceWatch(Arc<WorkspaceSources>);

impl SourceWatch {
    /// Call once the watcher runs. Walks that started before are not trusted.
    pub fn new(sources: Arc<WorkspaceSources>) -> Self {
        let mut state = sources.lock();
        state.coverage.watchers += 1;
        state.coverage.lose();
        drop(state);
        Self(sources)
    }
}

impl Drop for SourceWatch {
    fn drop(&mut self) {
        let coverage = &mut self.0.lock().coverage;
        coverage.watchers -= 1;
        if coverage.watchers == 0 {
            coverage.lose();
        }
    }
}

impl WorkspaceSources {
    /// The watcher saw a change of `path`.
    pub fn watched_change(&self, path: &Utf8Path) {
        let scope = crate::sources::scope_of(path);
        let mut state = self.lock();
        // A named file can change within one clock tick. For a folder the
        // next walk still needs the stamps of its children for comparison.
        state.saved.invalidate_file(&scope);
        state.note_change(&scope);
    }

    /// The watcher may have missed changes.
    pub fn watched_loss(&self) {
        self.lock().coverage.lose();
    }

    /// Take before a walk whose result [`Self::finish_walk`] gets.
    pub fn walk_start(&self) -> WalkStart {
        let coverage = &self.lock().coverage;
        WalkStart {
            epoch: coverage.epoch,
            changes: coverage.changes,
        }
    }

    /// Forget missing files. Only a watcher that saw all changes since
    /// `start` can vouch for the next search. Pass no exclusions when
    /// changes behind links can go unseen.
    pub fn finish_walk<'a>(
        &self,
        start: WalkStart,
        present: impl Fn(&Utf8Path) -> bool,
        exclusions: Option<SourceExclusions>,
        read: impl Iterator<Item = (&'a Utf8Path, &'a Revision)>,
        unread: impl Iterator<Item = Utf8PathBuf>,
    ) {
        let state = &mut *self.lock();
        // Another walk's result knows of changes this one may not.
        if state.coverage.epoch != start.epoch || state.coverage.exclusions.is_some() {
            return;
        }
        // A change during the walk can redirect an output before the
        // watcher knows which folders decide its destination.
        if let Some(rules) = &exclusions {
            let mut redirected = false;
            state.coverage.unverified.retain(|path, reason| {
                if !matches!(reason, Unverified::Changed(change) if *change > start.changes) {
                    return false;
                }
                redirected |= rules.has_output_under(path);
                is_search_source_path(path) && !rules.contains_path(path)
            });
            if redirected {
                return state.coverage.lose();
            }
        }
        state.retain_saved(|path| !is_search_source_path(path) || present(path));
        let Some(exclusions) = exclusions else {
            return;
        };
        let coverage = &mut state.coverage;
        if coverage.watchers == 0 {
            return;
        }
        state.saved.clear_searched();
        for path in unread {
            let entry = coverage.unverified.entry(path.into());
            entry.or_insert(Unverified::Unread);
        }
        for (path, text) in read {
            let key = PathKey::from(path);
            // A later read can have replaced it, or still be under way.
            if !state.saved.mark_searched(key.as_path_str(), text) {
                let entry = coverage.unverified.entry(key);
                entry.or_insert(Unverified::Changed(0));
            }
        }
        coverage.exclusions = Some(Arc::new(exclusions));
        coverage.room = coverage.unverified.len() + MAX_CHANGES;
    }

    /// What a search of the files that `wanted` accepts may trust.
    pub fn trust(&self, wanted: impl Fn(&Utf8Path) -> bool) -> Trust {
        let state = self.lock();
        let Some(exclusions) = state.coverage.exclusions.clone() else {
            return Trust::None;
        };
        // A changed path may be a folder with wanted files.
        let paths = state
            .coverage
            .unverified
            .iter()
            .filter(|(path, reason)| **reason != Unverified::Unread || wanted(path))
            .map(|(path, reason)| (path.as_path().to_owned(), *reason))
            .collect::<Vec<_>>();
        if paths.is_empty() {
            let files = state.saved.searched();
            return Trust::All { exclusions, files };
        }
        Trust::Except {
            epoch: state.coverage.epoch,
            exclusions,
            paths,
        }
    }

    /// Whether the trusted walk, or a change since, found a file here.
    pub fn is_searched(&self, path: &Utf8Path) -> bool {
        let state = self.lock();
        let key = PathKey::from(path);
        state.saved.is_searched(key.as_path_str())
            || state.coverage.unverified.get(&key) == Some(&Unverified::Unread)
    }

    /// Whether files below this path are held or wait to be read.
    pub fn has_files_below(&self, path: &Utf8Path) -> bool {
        let state = self.lock();
        let key = PathKey::from(path);
        let after = (Bound::Excluded(&key), Bound::Unbounded);
        let mut waiting = state.coverage.unverified.range::<PathKey, _>(after);
        (waiting.next()).is_some_and(|(next, _)| is_within(next.as_str(), key.as_str()))
            || state.saved.has_below(&key)
    }

    /// Forget what is held of these paths besides their text, so the next read
    /// takes them from the disk even when their metadata looks the same.
    pub fn reread<'a>(&self, paths: impl Iterator<Item = &'a Utf8Path>) {
        let mut state = self.lock();
        for path in paths {
            state.expire(&crate::sources::scope_of(path));
        }
    }

    /// Tell what [`Trust::Except`] asked for.
    pub fn settle(&self, epoch: u64, found: Vec<(Utf8PathBuf, Unverified, Found)>) {
        let state = &mut *self.lock();
        if state.coverage.epoch != epoch {
            return;
        }
        for (path, reason, found) in found {
            let key = PathKey::from(path);
            // It changed again since it was read.
            if state.coverage.unverified.get_path(&key) != Some(&reason) {
                continue;
            }
            let settled = match found {
                Found::Text(text) => state.saved.mark_searched(key.as_path_str(), &text),
                Found::Unread => {
                    state.saved.unmark_searched(key.as_path_str());
                    state.coverage.unverified.insert(key, Unverified::Unread);
                    continue;
                }
                Found::Other => {
                    state.saved.unmark_searched(key.as_path_str());
                    true
                }
                Found::Nothing => {
                    state.revision += u64::from(state.saved.forget(&key));
                    true
                }
            };
            if settled {
                state.coverage.unverified.remove(&key);
            }
        }
    }
}

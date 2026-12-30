//! Parses shared by every database of one workspace root.
//!
//! The build and language engines of one root run on separate database
//! instances, but read the same revisions (the workspace source owner
//! hands both the same `Revision`). The store maps a source allocation to
//! the live parse of it, so whichever engine parses a revision first, the
//! other reuses that document instead of parsing again. Entries are weak:
//! the store keeps nothing alive; a parse lives as long as a memo or a
//! module holds it. Keys are allocation addresses validated against the
//! document's own source, so equal text in another allocation is a miss,
//! never a wrong hit.
//!
//! The same in-process store carries development build outputs into analysis.
//! Start tickets order competing producers. The editor checks the captured
//! configuration and its overlay lane before adopting a result.
//!
//! Source changes take numbers from the same sequence. A build that took its
//! ticket after a change has read it, so outputs miss the changes newer than
//! their ticket. The store keeps when each file last changed instead of the
//! missed changes, because every editor may hold outputs of another build.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};

use salp_json::JsonDocument;

#[derive(Default)]
pub struct ArtifactStore {
    json: Mutex<BTreeMap<usize, Weak<JsonDocument>>>,
    inserted: AtomicUsize,
    hits: AtomicUsize,
    next_output_ticket: AtomicU64,
    expected: AtomicUsize,
    outputs: Mutex<OutputPublication>,
}

#[derive(Default)]
struct OutputPublication {
    latest: Arc<EffectiveOutputs>,
    /// The editor `latest` was built for has closed.
    latest_closed: bool,
    /// The start ticket of the last build that made `latest`.
    development_ticket: u64,
    /// The last outputs of each editor another one's replaced, with the
    /// ticket of their build, for an editor that has not read them yet.
    displaced: BTreeMap<String, (Arc<EffectiveOutputs>, u64)>,
    changes: Arc<SourceChanges>,
    /// Counts every change to this state.
    revision: u64,
    retirement: Option<(u64, Arc<str>)>,
}

/// One JSON output a build of the root produces, as the index reads it.
#[derive(Debug, Clone)]
pub struct EffectiveOutput {
    /// Where the output's facts are indexed: the authored source path for a
    /// transformed file, the output path for a generated one.
    pub path: String,
    /// The output as JSON text: its own source when it is an unwritten
    /// document, else written once from the edited value.
    pub text: crate::Revision,
    /// The authored text the output was built from, so a consumer can tell
    /// whether it is fresh for the text it holds.
    pub authored: Option<crate::Revision>,
    /// Every other source it read (dependencies, its generator), with the
    /// text read: the output is stale once any of them changes or goes.
    pub inputs: Vec<(String, crate::Revision)>,
    /// It read more than its recorded inputs (a directory listing, a
    /// project-global plugin): coarse provenance, stale after any edit.
    pub global: bool,
}

/// The configuration and editor lane that produced an output set.
#[derive(Debug)]
pub enum OutputProvenance {
    Development {
        config: Arc<str>,
        /// Speculation uses this editor's overlays. Saved builds use no lane.
        editor: Option<String>,
    },
    /// The speculative host observed that this configuration was replaced.
    RetiredConfig(Arc<str>),
}

/// A build's effective outputs, numbered in publication order.
#[derive(Debug, Default)]
pub struct EffectiveOutputs {
    pub generation: u64,
    pub provenance: Option<OutputProvenance>,
    pub outputs: Vec<EffectiveOutput>,
}

/// When sources last changed, for changes reported by project path.
#[derive(Debug, Default, Clone)]
pub struct SourceChanges {
    paths: BTreeMap<String, u64>,
    /// When a change that can affect any file was last reported.
    everything: u64,
}

impl SourceChanges {
    /// The files changed after the build that took `ticket` started.
    pub fn since(&self, ticket: u64) -> impl Iterator<Item = &str> {
        self.paths
            .iter()
            .filter(move |(_, changed)| **changed > ticket)
            .map(|(path, _)| path.as_str())
    }

    /// Whether any file may have changed after that build started.
    pub fn everything_since(&self, ticket: u64) -> bool {
        self.everything > ticket
    }
}

/// What an [`ArtifactStore`] holds at one moment.
#[derive(Debug, Default, Clone)]
pub struct OutputState {
    /// Differs from that of every other state of the store.
    pub revision: u64,
    pub latest: Arc<EffectiveOutputs>,
    /// The start ticket of the last build that made `latest`. It has read
    /// every older change.
    pub built: u64,
    pub changes: Arc<SourceChanges>,
}

/// A build that may publish or confirm outputs is on its way until this drops.
#[derive(Debug)]
pub struct ExpectedOutputs(Arc<ArtifactStore>);

impl Drop for ExpectedOutputs {
    fn drop(&mut self) {
        self.0.expected.fetch_sub(1, Ordering::Release);
    }
}

impl std::fmt::Debug for ArtifactStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ArtifactStore")
            .field("hits", &self.hits())
            .finish_non_exhaustive()
    }
}

/// One store per root: identity, not contents, decides equality.
impl PartialEq for ArtifactStore {
    fn eq(&self, other: &Self) -> bool {
        std::ptr::eq(self, other)
    }
}
impl Eq for ArtifactStore {}

impl ArtifactStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// The live parse of exactly this revision, even if its pieces have since been joined.
    pub fn json(&self, source: &crate::Revision) -> Option<Arc<JsonDocument>> {
        let document = self.json.lock().ok()?.get(&source.identity())?.upgrade()?;
        if !document.revision().same(source) {
            return None;
        }
        self.hits.fetch_add(1, Ordering::Relaxed);
        Some(document)
    }

    pub fn insert_json(&self, document: &Arc<JsonDocument>) {
        let Ok(mut json) = self.json.lock() else {
            return;
        };
        json.insert(document.revision().identity(), Arc::downgrade(document));
        // Drop dead entries now and then, so the map tracks live parses.
        if self.inserted.fetch_add(1, Ordering::Relaxed) % 256 == 255 {
            json.retain(|_, document| document.strong_count() > 0);
        }
    }

    /// Note changed sources, or with `everything` that any may have changed.
    pub fn note_changes(&self, paths: impl IntoIterator<Item = String>, everything: bool) {
        let Ok(mut current) = self.outputs.lock() else {
            return;
        };
        let ticket = self.begin_outputs();
        current.revision += 1;
        let changes = Arc::make_mut(&mut current.changes);
        changes
            .paths
            .extend(paths.into_iter().map(|path| (path, ticket)));
        if everything {
            changes.everything = ticket;
        }
    }

    /// The build that took `ticket` would publish the outputs of `generation`
    /// again. Does nothing when others were published since.
    pub fn confirm_outputs(&self, ticket: u64, generation: u64) {
        let Ok(mut current) = self.outputs.lock() else {
            return;
        };
        if current.latest.generation == generation && ticket > current.development_ticket {
            current.development_ticket = ticket;
            current.revision += 1;
        }
    }

    /// The latest published outputs `editor` may read, or those of another
    /// editor when there are none, and what changed since.
    pub fn output_state(&self, editor: Option<&str>) -> OutputState {
        self.outputs
            .lock()
            .map(|current| {
                let displaced = editor.and_then(|editor| current.displaced.get(editor));
                let (latest, built) = match displaced {
                    Some((outputs, built)) => (outputs, *built),
                    None => (&current.latest, current.development_ticket),
                };
                OutputState {
                    revision: current.revision,
                    latest: Arc::clone(latest),
                    built,
                    changes: Arc::clone(&current.changes),
                }
            })
            .unwrap_or_default()
    }

    /// Drop the outputs kept for an editor that closed.
    pub fn forget_editor(&self, editor: &str) {
        if let Ok(mut current) = self.outputs.lock() {
            current.displaced.remove(editor);
            if matches!(
                &current.latest.provenance,
                Some(OutputProvenance::Development { editor: Some(latest), .. }) if latest == editor
            ) {
                current.latest_closed = true;
            }
        }
    }

    /// See [`OutputState::revision`].
    pub fn output_revision(&self) -> u64 {
        self.outputs.lock().map_or(0, |current| current.revision)
    }

    /// Announce a build, so editors keep listening for what it finds.
    pub fn expect_outputs(self: &Arc<Self>) -> ExpectedOutputs {
        self.expected.fetch_add(1, Ordering::Relaxed);
        ExpectedOutputs(Arc::clone(self))
    }

    pub fn expects_outputs(&self) -> bool {
        self.expected.load(Ordering::Acquire) > 0
    }

    /// Reserve an identity on the producer's actor before it reads sources.
    pub fn begin_outputs(&self) -> u64 {
        self.next_output_ticket.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Publish prepared development outputs. A newer successful preparation
    /// already published in this store takes precedence.
    pub fn publish_outputs(
        &self,
        ticket: u64,
        provenance: OutputProvenance,
        outputs: Vec<EffectiveOutput>,
        documents: &[Arc<JsonDocument>],
    ) {
        // Parse entries are weak and keyed by their exact text allocation.
        // Sharing them does not publish facts or take the output lock.
        for document in documents {
            self.insert_json(document);
        }
        let Ok(mut current) = self.outputs.lock() else {
            return;
        };
        if ticket <= current.development_ticket {
            return;
        }
        let previous = current.development_ticket;
        match &provenance {
            OutputProvenance::Development { config, .. } => {
                if current
                    .retirement
                    .as_ref()
                    .is_some_and(|(retired_at, retired)| config == retired && ticket <= *retired_at)
                {
                    return;
                }
                current.development_ticket = ticket;
            }
            OutputProvenance::RetiredConfig(retired) => {
                if current
                    .retirement
                    .as_ref()
                    .is_some_and(|(retired_at, _)| ticket <= *retired_at)
                    || matches!(
                        &current.latest.provenance,
                        Some(OutputProvenance::Development { config, .. }) if config != retired
                    )
                {
                    // A delayed config read cannot clear outputs for its replacement.
                    return;
                }
                current.retirement = Some((ticket, Arc::clone(retired)));
            }
        }
        current.revision += 1;
        match &provenance {
            OutputProvenance::Development {
                editor: Some(editor),
                ..
            } => {
                let replaced = match &current.latest.provenance {
                    Some(OutputProvenance::Development {
                        editor: Some(other),
                        ..
                    }) if other != editor && !current.latest_closed => Some(other.clone()),
                    _ => None,
                };
                if let Some(other) = replaced {
                    let outputs = Arc::clone(&current.latest);
                    current.displaced.insert(other, (outputs, previous));
                }
                current.displaced.remove(editor);
            }
            // Every editor reads these.
            _ => current.displaced.clear(),
        }
        current.latest_closed = false;
        current.latest = Arc::new(EffectiveOutputs {
            generation: current.latest.generation + 1,
            provenance: Some(provenance),
            outputs,
        });
    }

    /// The latest published outputs.
    pub fn outputs(&self) -> Arc<EffectiveOutputs> {
        self.outputs
            .lock()
            .map(|outputs| Arc::clone(&outputs.latest))
            .unwrap_or_default()
    }

    /// Parses served from another engine's work, for probes checking that a
    /// root parses each text once.
    #[doc(hidden)]
    pub fn hits(&self) -> usize {
        self.hits.load(Ordering::Relaxed)
    }
}

/// The store a database shares with the other engines of its root.
#[salsa::input(singleton)]
pub struct SharedArtifacts {
    #[returns(ref)]
    pub store: Arc<ArtifactStore>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recording_an_edit_does_not_join_the_buffer_for_a_weak_entry() {
        let store = ArtifactStore::new();
        let base = Arc::new(JsonDocument::parse(format!(r#"["{}"]"#, "a".repeat(8192))));
        store.insert_json(&base);
        let next = base.revision().replace(20..20, "x").unwrap();
        let (doc, _, _) = base.reparse_revision(next.clone(), None).unwrap();
        let edited = Arc::new(doc);
        store.insert_json(&edited);
        assert!(Arc::ptr_eq(&edited, &store.json(&next).unwrap()));
        assert!(next.contiguous().is_none());
        assert!(Arc::ptr_eq(&base, &store.json(base.revision()).unwrap()));
        assert!(store.json(&crate::Revision::from(next.as_ref())).is_none());
        assert!(Arc::ptr_eq(&edited, &store.json(&next).unwrap()));
        drop(edited);
        assert!(store.json(&next).is_none());
    }

    #[test]
    fn a_newer_publication_or_retirement_rejects_older_preparations() {
        let store = ArtifactStore::new();
        let regular = store.begin_outputs();
        let speculative = store.begin_outputs();
        let development = || OutputProvenance::Development {
            config: "first".into(),
            editor: None,
        };
        store.publish_outputs(speculative, development(), Vec::new(), &[]);
        store.publish_outputs(regular, development(), Vec::new(), &[]);
        assert_eq!(store.outputs().generation, 1);
        let _failed_preparation = store.begin_outputs();
        assert_eq!(store.outputs().generation, 1);

        let pending = store.begin_outputs();
        let retire = store.begin_outputs();
        store.publish_outputs(
            retire,
            OutputProvenance::RetiredConfig("first".into()),
            Vec::new(),
            &[],
        );
        store.publish_outputs(pending, development(), Vec::new(), &[]);
        assert_eq!(store.outputs().generation, 2);
        assert!(matches!(
            store.outputs().provenance,
            Some(OutputProvenance::RetiredConfig(_))
        ));
    }

    #[test]
    fn outputs_miss_the_changes_after_their_build_started() {
        let store = ArtifactStore::new();
        let missed = || {
            let state = store.output_state(None);
            let missed = state.changes.since(state.built).map(str::to_owned);
            missed.collect::<Vec<_>>()
        };
        store.note_changes(["a".into(), "b".into()], false);
        let build = store.begin_outputs();
        store.note_changes(["b".into()], false);
        store.publish_outputs(
            build,
            OutputProvenance::Development {
                config: "config".into(),
                editor: None,
            },
            Vec::new(),
            &[],
        );
        assert_eq!(missed(), ["b"]);

        // A later build without news confirms the outputs it finds, unless
        // others replaced them.
        store.note_changes([], true);
        let same = store.begin_outputs();
        store.confirm_outputs(same, 0);
        assert_eq!(store.output_state(None).built, build);
        store.confirm_outputs(same, 1);
        let state = store.output_state(None);
        assert!(missed().is_empty() && !state.changes.everything_since(state.built));
        assert_eq!(state.latest.generation, 1);
        // An editor that holds older outputs still misses them.
        assert!(state.changes.everything_since(build));
    }

    #[test]
    fn closing_the_latest_editor_does_not_keep_its_outputs_after_replacement() {
        let store = ArtifactStore::new();
        let publish = |editor: &str| {
            store.publish_outputs(
                store.begin_outputs(),
                OutputProvenance::Development {
                    config: "config".into(),
                    editor: Some(editor.to_owned()),
                },
                Vec::new(),
                &[],
            );
            Arc::downgrade(&store.outputs())
        };
        let open = publish("open");
        let closed = publish("closed");
        store.forget_editor("closed");
        publish("another");
        assert!(
            closed.upgrade().is_none(),
            "retained a closed editor's output set"
        );
        assert!(Arc::ptr_eq(
            &open.upgrade().unwrap(),
            &store.output_state(Some("open")).latest
        ));
    }

    #[test]
    fn an_editor_still_reads_outputs_another_one_replaced() {
        let store = ArtifactStore::new();
        let publish = |editor: Option<&str>| {
            let ticket = store.begin_outputs();
            let provenance = OutputProvenance::Development {
                config: "config".into(),
                editor: editor.map(str::to_owned),
            };
            store.publish_outputs(ticket, provenance, Vec::new(), &[]);
            ticket
        };
        let read = |editor| {
            let state = store.output_state(Some(editor));
            (state.latest.generation, state.built)
        };
        let first = publish(Some("first"));
        let second = publish(Some("second"));
        assert_eq!(read("first"), (1, first));
        assert_eq!(read("second"), (2, second));
        let first = publish(Some("first"));
        assert_eq!(read("first"), (3, first));
        assert_eq!(read("second"), (2, second));
        store.forget_editor("second");
        assert_eq!(read("second"), (3, first));

        // A build of the saved files is for every editor.
        publish(Some("second"));
        let saved = publish(None);
        assert_eq!(read("first"), (5, saved));
    }

    #[test]
    fn retiring_an_old_config_keeps_outputs_for_its_replacement() {
        let store = ArtifactStore::new();
        let current = store.begin_outputs();
        store.publish_outputs(
            current,
            OutputProvenance::Development {
                config: "current".into(),
                editor: None,
            },
            Vec::new(),
            &[],
        );
        store.publish_outputs(
            store.begin_outputs(),
            OutputProvenance::RetiredConfig("old".into()),
            Vec::new(),
            &[],
        );
        assert_eq!(store.outputs().generation, 1);
    }

    #[test]
    fn retirement_blocks_older_builds_of_its_config_only() {
        let store = ArtifactStore::new();
        let publish = |ticket, config: &str| {
            store.publish_outputs(
                ticket,
                OutputProvenance::Development {
                    config: config.into(),
                    editor: None,
                },
                Vec::new(),
                &[],
            );
        };
        publish(store.begin_outputs(), "old");
        let replacement = store.begin_outputs();
        let pending_old = store.begin_outputs();
        store.publish_outputs(
            store.begin_outputs(),
            OutputProvenance::RetiredConfig("old".into()),
            Vec::new(),
            &[],
        );
        let retirement = store.outputs();
        publish(replacement, "new");
        let outputs = store.outputs();
        assert_eq!(outputs.generation, retirement.generation + 1);
        assert!(matches!(
            &outputs.provenance,
            Some(OutputProvenance::Development { config, .. }) if config.as_ref() == "new"
        ));

        publish(pending_old, "old");
        assert!(Arc::ptr_eq(&outputs, &store.outputs()));
    }
}

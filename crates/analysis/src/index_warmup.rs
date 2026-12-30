//! Cold-start warmup for per-file project index facts.
//!
//! `index_snapshot` folds per-file facts and contributions serially. Each
//! depends only on its own source, the pack roots and the file inventory, so large projects
//! compute them on cloned read-only database handles first, on threads the
//! installing caller does not wait for. The serial fold then reuses those
//! memos, and a fold that starts first computes the files they have not
//! reached. A write cancels the threads through Salsa, so it waits for the
//! file each thread is analyzing. A process's first files also load the
//! catalog's per-type data, so a write that early waits for that too, as an
//! install that warmed in place used to make every request wait. Once the
//! edits settle, the next commit restarts an interrupted warmup.
//!
//! Threadless hosts (WASM) warm the same memos cooperatively instead: the
//! host's idle poll advances an [`IndexWarmup`] a few milliseconds at a time,
//! so foreground requests run between steps and only compute what is left.

use salp_bedrock::index_queries::{warm_file, warm_index_stage};
use web_time::Instant;

#[cfg(not(target_arch = "wasm32"))]
use crate::queries::SourceFile;
use crate::queries::{ProjectWorkspaceInput, SalpDatabase};

/// Below this many files, thread startup outweighs parallel parsing.
#[cfg(not(target_arch = "wasm32"))]
const MIN_FILES: usize = 32;
#[cfg(not(target_arch = "wasm32"))]
const MAX_THREADS: usize = 8;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn warm_index_facts(
    db: &SalpDatabase,
    input: ProjectWorkspaceInput,
) -> Option<BackgroundWarmup> {
    let threads = std::thread::available_parallelism()
        .map_or(1, |count| count.get())
        .min(MAX_THREADS);
    warm_with(db, input, MIN_FILES, threads)
}

/// Threads warming one project's facts. Dropping it stops them between
/// files; it never waits for them.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug)]
pub(crate) struct BackgroundWarmup {
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Threads that warmed every file of their share.
    done: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    /// A write cancelled a thread before it warmed its share.
    cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    threads: Vec<std::thread::JoinHandle<()>>,
}

#[cfg(not(target_arch = "wasm32"))]
impl BackgroundWarmup {
    /// Every thread warmed its share.
    pub(crate) fn finished(&self) -> bool {
        self.done.load(std::sync::atomic::Ordering::Acquire) == self.threads.len()
    }

    /// Every thread has stopped, and a write cancelled one before it warmed
    /// its share. A thread that panicked otherwise is not restarted.
    pub(crate) fn interrupted(&self) -> bool {
        self.cancelled.load(std::sync::atomic::Ordering::Acquire)
            && self
                .threads
                .iter()
                .all(std::thread::JoinHandle::is_finished)
    }

    /// Wait until every file is warm.
    #[cfg(test)]
    pub(crate) fn join(mut self) {
        for thread in std::mem::take(&mut self.threads) {
            thread.join().expect("warmup thread");
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Drop for BackgroundWarmup {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Release);
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn warm_with(
    db: &SalpDatabase,
    input: ProjectWorkspaceInput,
    min_files: usize,
    threads: usize,
) -> Option<BackgroundWarmup> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let files = input.files(db);
    if files.len() < min_files || threads < 2 {
        return None;
    }
    let files: Arc<[_]> = interleave_directories(db, files).into();
    let next = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    let done = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut handles = Vec::with_capacity(threads);
    // Threads take the next file in turn, so a slow file never leaves the
    // rest of one thread's share waiting while the others idle.
    for _ in 0..threads {
        let (db, files, next, stop, done, cancelled) = (
            db.clone(),
            Arc::clone(&files),
            Arc::clone(&next),
            Arc::clone(&stop),
            Arc::clone(&done),
            Arc::clone(&cancelled),
        );
        let warm = move || {
            // A write cancels the warmup; its memos stay for whoever asks.
            let warmed = salsa::Cancelled::catch(std::panic::AssertUnwindSafe(|| {
                while let Some(file) = files.get(next.fetch_add(1, Ordering::Relaxed)) {
                    if stop.load(Ordering::Acquire) {
                        return;
                    }
                    warm_file(&db, input, *file);
                }
                done.fetch_add(1, Ordering::Release);
            }));
            if warmed.is_err() {
                cancelled.store(true, Ordering::Release);
            }
        };
        match std::thread::Builder::new()
            .name("salp-index-warmup".into())
            .spawn(warm)
        {
            Ok(handle) => handles.push(handle),
            // Files no thread warms are computed when the index is built.
            Err(_) => break,
        }
    }
    Some(BackgroundWarmup {
        stop,
        done,
        cancelled,
        threads: handles,
    })
}

/// `files` (in path order) with each directory's files taken in turn, so the
/// first files the threads take are of different types. Each type's first
/// file loads that type's schema data; taken together, those loads overlap
/// instead of every thread waiting on one.
#[cfg(not(target_arch = "wasm32"))]
fn interleave_directories(db: &SalpDatabase, files: &[SourceFile]) -> Vec<SourceFile> {
    let directory = |file: &SourceFile| {
        let path = file.path(db);
        path.rsplit_once('/').map_or("", |(directory, _)| directory)
    };
    // Path order keeps each directory's files together: one run per directory.
    let mut runs = Vec::new();
    let mut start = 0;
    for index in 1..=files.len() {
        if index == files.len() || directory(&files[index]) != directory(&files[start]) {
            runs.push(start..index);
            start = index;
        }
    }
    let mut order = Vec::with_capacity(files.len());
    while !runs.is_empty() {
        runs.retain_mut(|run| match run.next() {
            Some(index) => {
                order.push(files[index]);
                true
            }
            None => false,
        });
    }
    order
}

/// Cursor of a cooperative warmup over one installed project.
#[derive(Debug, Default)]
pub(crate) struct IndexWarmup {
    /// Next file whose facts are not yet warmed.
    next: usize,
    /// Next project-wide fold, once every file is warm.
    stage: usize,
}

impl IndexWarmup {
    /// Warm files, then the project-wide folds, until `deadline`. Returns
    /// `true` when work remains. Every step warms at least one file or fold
    /// and overruns the deadline by at most one.
    pub(crate) fn step(
        &mut self,
        db: &SalpDatabase,
        input: ProjectWorkspaceInput,
        deadline: Option<Instant>,
    ) -> bool {
        let files = input.files(db);
        let expired = || deadline.is_some_and(|deadline| Instant::now() >= deadline);
        while let Some(file) = files.get(self.next) {
            warm_file(db, input, *file);
            self.next += 1;
            if expired() {
                return true;
            }
        }
        loop {
            let more = warm_index_stage(db, input, self.stage);
            self.stage += 1;
            if !more {
                return false;
            }
            if expired() {
                return true;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queries::{project_index, SourceFile};
    use salsa::Setter;

    fn workspace(db: &SalpDatabase) -> ProjectWorkspaceInput {
        let files = (0..64)
            .map(|index| {
                let (path, source) = match index % 4 {
                    0 => (
                        format!("BP/entities/e{index}.json"),
                        format!(
                            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:e{index}"}},"components":{{"minecraft:loot":{{"table":"loot_tables/l{index}.json"}}}}}}}}"#
                        ),
                    ),
                    1 => (
                        format!("BP/functions/f{index}.mcfunction"),
                        format!("function f{}\nsay hi\n", (index + 4) % 64),
                    ),
                    2 => (
                        format!("RP/texts/l{index}.lang"),
                        format!("item.demo:e{index}.name=Entity {index}\n"),
                    ),
                    _ => (format!("BP/loot_tables/l{}.json", index - 3), r#"{"pools":[]}"#.into()),
                };
                SourceFile::new(db, path, source.into(), false)
            })
            .collect();
        ProjectWorkspaceInput::new(
            db,
            "file:///project".into(),
            Some("demo".into()),
            Some("1.21.0".into()),
            Vec::new(),
            None,
            Default::default(),
            Some("BP".into()),
            Some("RP".into()),
            None,
            None,
            files,
        )
    }

    #[test]
    fn warm_order_takes_each_directory_in_turn() {
        let db = SalpDatabase::default();
        let paths = [
            "BP/entities/a.json",
            "BP/entities/b.json",
            "BP/entities/c.json",
            "BP/functions/f.mcfunction",
            "BP/items/i.json",
            "BP/items/j.json",
            "manifest.json",
        ];
        let files = paths
            .iter()
            .map(|path| SourceFile::new(&db, (*path).into(), "".into(), false))
            .collect::<Vec<_>>();
        let order = interleave_directories(&db, &files)
            .into_iter()
            .map(|file| file.path(&db).clone())
            .collect::<Vec<_>>();
        assert_eq!(
            order,
            [
                "BP/entities/a.json",
                "BP/functions/f.mcfunction",
                "BP/items/i.json",
                "manifest.json",
                "BP/entities/b.json",
                "BP/items/j.json",
                "BP/entities/c.json",
            ]
        );
    }

    #[test]
    fn warmed_index_matches_serial_index() {
        let mut serial_db = SalpDatabase::default();
        let serial_input = workspace(&serial_db);
        let serial = project_index(&serial_db, serial_input).index.clone();

        let mut warmed_db = SalpDatabase::default();
        let input = workspace(&warmed_db);
        warm_with(&warmed_db, input, 0, 4).unwrap().join();
        let warmed = project_index(&warmed_db, input).index.clone();

        assert_eq!(serial.paths().count(), 64);
        assert_eq!(*serial, *warmed);

        // Warmup handles must be dropped before writes, and warmed memos must
        // invalidate just like the serial path after an edit.
        let serial_file = serial_input.files(&serial_db)[0];
        let warmed_file = input.files(&warmed_db)[0];
        let edited = r#"{"minecraft:entity":{"description":{"identifier":"demo:changed"}}}"#;
        serial_file.set_revision(&mut serial_db).to(edited.into());
        warmed_file.set_revision(&mut warmed_db).to(edited.into());
        let serial_after = project_index(&serial_db, serial_input).index.clone();
        let warmed_after = project_index(&warmed_db, input).index.clone();
        assert_ne!(*serial, *serial_after);
        assert_eq!(*serial_after, *warmed_after);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn interrupted_background_warmup_resumes_once_edits_settle() {
        let entity = |index: usize, name: &str| {
            format!(
                r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{name}"}},"components":{{"minecraft:health":{{"value":{index}}}}}}}}}"#
            )
        };
        let snapshot = |edited: &str| crate::WorkspaceSnapshot {
            root_uri: "file:///project".into(),
            config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
            files: (0..512)
                .map(|index| crate::WorkspaceFileEntry {
                    bytes: None,
                    path: format!("BP/entities/e{index:03}.json"),
                    source: if index == 0 {
                        entity(index, edited)
                    } else {
                        entity(index, &format!("e{index}"))
                    }
                    .into(),
                })
                .collect(),
            revision: 0,
        };
        let mut analysis = crate::Analysis::try_new().unwrap();
        analysis.install_project(snapshot("e0")).unwrap();
        assert!(
            analysis.background_warmup.is_some(),
            "install does not wait"
        );
        // An edit right away cancels whatever the threads have not warmed.
        analysis.apply_workspace_file_change(
            "BP/entities/e000.json",
            Some(&entity(0, "edited")),
            None,
        );
        let deadline = Instant::now() + std::time::Duration::from_secs(60);
        while analysis.background_warmup.is_some() && Instant::now() < deadline {
            analysis.commit_project(None);
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(analysis.background_warmup.is_none(), "the warmup finished");
        let mut fresh = crate::Analysis::try_new().unwrap();
        fresh.install_project(snapshot("edited")).unwrap();
        assert!(analysis.sweep_inputs().is_some());
        assert_eq!(analysis.sweep_inputs(), fresh.sweep_inputs());
    }

    #[test]
    fn cooperative_warmup_resumes_and_matches_serial_index() {
        let serial_db = SalpDatabase::default();
        let serial = project_index(&serial_db, workspace(&serial_db))
            .index
            .clone();

        let db = SalpDatabase::default();
        let input = workspace(&db);
        let mut warmup = IndexWarmup::default();
        // An expired deadline still warms one file per step, then one fold.
        let mut steps = 0;
        while warmup.step(&db, input, Some(Instant::now())) {
            steps += 1;
        }
        assert_eq!(warmup.next, 64);
        assert_eq!(steps, 64 + 6);
        assert_eq!(*serial, *project_index(&db, input).index);
        // A finished warmup stays finished.
        assert!(!warmup.step(&db, input, None));
    }
}

//! File system watching shared by the CLI's watch commands and open projects.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use camino::{Utf8Path, Utf8PathBuf};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use salp_protocol::{ChangeKind, HostError, SessionChange};
use salp_workspace::{SourceWatch, WorkspaceSources};

use crate::error;

/// Quiet period that ends a burst of filesystem events, such as a checkout.
const DEBOUNCE: Duration = Duration::from_millis(80);
/// Quiet period while so few paths changed that it looks like one saved file.
/// Editors write a file and its temporary siblings within a few milliseconds.
const SAVE_DEBOUNCE: Duration = Duration::from_millis(20);
/// The most paths one saved file touches: itself, a temporary file, a backup
/// and its folder.
const SAVE_PATHS: usize = 4;

/// Whether `paths` may all belong to one saved file.
fn one_save(paths: &mut Vec<PathBuf>) -> bool {
    if paths.len() > SAVE_PATHS {
        paths.sort();
        paths.dedup();
    }
    paths.len() <= SAVE_PATHS
}

/// A live project watcher. Keep this value alive for as long as events are read.
pub struct ProjectWatcher {
    events: ProjectEvents,
    _watcher: Watching,
}

/// The running watcher. Its events end when this is dropped.
pub(crate) struct Watching {
    // Dropped first: nothing is trusted once events may be missed.
    _sources: Option<Arc<Mutex<Registration>>>,
    _watcher: RecommendedWatcher,
}

/// A recursive watch can fail on a single directory, even while the
/// initial registration is still running.
#[derive(Default)]
struct Registration {
    failed: bool,
    watch: Option<SourceWatch>,
}

impl Registration {
    fn ready(&mut self, sources: Arc<WorkspaceSources>) {
        if !self.failed {
            self.watch = Some(SourceWatch::new(sources));
        }
    }
}

impl ProjectWatcher {
    pub fn new(cwd: PathBuf) -> Result<Self, HostError> {
        Self::start(cwd, None)
    }

    /// Also report every change to `sources` as it happens, so searches need
    /// not look for changes themselves. `cwd` has to be a real path.
    #[cfg(any(feature = "build", feature = "language"))]
    pub(crate) fn for_sources(
        cwd: PathBuf,
        sources: &Arc<WorkspaceSources>,
    ) -> Result<Self, HostError> {
        // Other computers change shared folders without an event.
        let sources = is_local(&cwd).then(|| Arc::clone(sources));
        Self::start(cwd, sources)
    }

    fn start(cwd: PathBuf, sources: Option<Arc<WorkspaceSources>>) -> Result<Self, HostError> {
        let (sender, receiver) = std::sync::mpsc::channel();
        let registration = sources
            .as_ref()
            .map(|_| Arc::new(Mutex::new(Registration::default())));
        let watched = sources
            .clone()
            .zip(registration.as_ref())
            .map(|(sources, registration)| (sources, Arc::downgrade(registration)));
        let root = cwd.clone();
        let mut watcher: RecommendedWatcher = notify::recommended_watcher(move |event| {
            if matches!(&event, Ok(event) if spares_the_files(event, &root)) {
                return;
            }
            if let Some((sources, registration)) = &watched {
                report_event(&event, &root, sources, registration);
            }
            let _ = sender.send(event);
        })
        .map_err(error::internal)?;
        watcher
            .watch(&cwd, RecursiveMode::Recursive)
            .map_err(error::internal)?;
        if let Some((sources, registration)) = sources.zip(registration.as_ref()) {
            registration.lock().map_err(error::internal)?.ready(sources);
        }
        Ok(Self {
            events: ProjectEvents {
                cwd,
                draft: None,
                receiver,
            },
            _watcher: Watching {
                _sources: registration,
                _watcher: watcher,
            },
        })
    }

    /// Also report changes of the draft in this project-relative folder.
    pub fn set_draft(&mut self, draft: Option<Utf8PathBuf>) {
        self.events.draft = draft;
    }

    /// Wait for a debounced batch of relevant, project-relative paths.
    pub fn next_paths(
        &self,
        excluded_roots: &[Utf8PathBuf],
    ) -> Result<Vec<WatchedPath>, HostError> {
        self.events.next_paths(|| vec![excluded_roots.to_vec()])
    }

    /// The watcher and its events, which end when the watcher is dropped.
    #[cfg(any(feature = "build", feature = "language"))]
    pub(crate) fn split(self) -> (Watching, ProjectEvents) {
        (self._watcher, self.events)
    }
}

/// What a [`ProjectWatcher`] saw.
pub(crate) struct ProjectEvents {
    cwd: PathBuf,
    draft: Option<Utf8PathBuf>,
    receiver: Receiver<notify::Result<notify::Event>>,
}

impl ProjectEvents {
    /// Wait for a debounced batch of project-relative paths that somebody
    /// follows. `excluded_roots` tells the folders each of them ignores, and is
    /// asked once the batch is complete.
    pub(crate) fn next_paths(
        &self,
        excluded_roots: impl Fn() -> Vec<Vec<Utf8PathBuf>>,
    ) -> Result<Vec<WatchedPath>, HostError> {
        let stopped = || error::closed("filesystem watcher stopped");
        loop {
            let mut paths = Vec::new();
            while paths.is_empty() {
                let event = self.receiver.recv().map_err(|_| stopped())?;
                collect_event(event, &self.cwd, &mut paths);
            }
            // Debounce: wait until no change has arrived for the quiet period.
            // Reads do not count, or a reader polling outputs would postpone
            // the rebuild forever.
            let mut saving = one_save(&mut paths);
            let mut quiet_since = Instant::now();
            while let Some(remaining) =
                if saving { SAVE_DEBOUNCE } else { DEBOUNCE }.checked_sub(quiet_since.elapsed())
            {
                match self.receiver.recv_timeout(remaining) {
                    Ok(event) => {
                        if collect_event(event, &self.cwd, &mut paths) {
                            saving = saving && one_save(&mut paths);
                            quiet_since = Instant::now();
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => return Err(stopped()),
                }
            }
            paths.sort();
            paths.dedup();
            let excluded_roots = excluded_roots();
            let mut relevant = paths
                .iter()
                .filter(|path| {
                    let followed = |roots: &Vec<_>| is_relevant(path, &self.cwd, roots);
                    excluded_roots.iter().any(followed) && !self.only_internal(path)
                        || self.in_draft(path)
                })
                .filter_map(|path| {
                    let relative = relative_utf8_path(path, &self.cwd)?;
                    let rescan = needs_rescan(&self.cwd.join(&relative));
                    Some(WatchedPath {
                        path: relative,
                        rescan,
                    })
                })
                .collect::<Vec<_>>();
            relevant.sort();
            relevant.dedup();
            if !relevant.is_empty() {
                return Ok(relevant);
            }
        }
    }
}

impl ProjectEvents {
    /// Whether `path` is a `salp` folder holding nothing but Salp's own files,
    /// as the first build of a project creates it.
    fn only_internal(&self, path: &Path) -> bool {
        let relative = path.strip_prefix(&self.cwd).unwrap_or(path);
        relative.components().count() == 1
            && starts_with_folder(relative, salp_fs::layout::PROJECT_DIR)
            && std::fs::read_dir(self.cwd.join(path)).is_ok_and(|entries| {
                entries.flatten().all(|entry| {
                    let entry = relative.join(entry.file_name());
                    starts_with_folder(&entry, salp_fs::layout::INTERNAL_DIR)
                })
            })
    }

    /// Whether `path` holds changes of the watched draft: its manifest or its folder.
    fn in_draft(&self, path: &Path) -> bool {
        let Some(draft) = &self.draft else {
            return false;
        };
        let relative = path.strip_prefix(&self.cwd).unwrap_or(path);
        relative
            .strip_prefix(draft)
            .is_ok_and(|path| path == Path::new("draft.json") || path.starts_with("files"))
    }
}

/// A changed project-relative path from one debounced batch of events.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct WatchedPath {
    pub path: Utf8PathBuf,
    /// Rescan everything at and below `path` instead of reading one file.
    pub rescan: bool,
}

impl WatchedPath {
    /// What to tell a build session.
    pub fn change(&self) -> SessionChange {
        let path = self.path.as_str().to_owned();
        if self.rescan {
            SessionChange::Entry {
                path,
                kind: Some(ChangeKind::Directory),
                source: None,
                bytes: None,
            }
        } else {
            SessionChange::Path(path)
        }
    }
}

/// Directory events stand for every file below them: a rename or move may
/// produce no event for the files it carries. A vanished path may have been a
/// directory too, so it is rescanned to remove whatever was tracked below it.
fn needs_rescan(path: &Path) -> bool {
    match std::fs::metadata(path) {
        Ok(metadata) => metadata.is_dir(),
        Err(_) => true,
    }
}

fn relative_utf8_path(path: &Path, cwd: &Path) -> Option<Utf8PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    };
    match absolute.strip_prefix(cwd) {
        Ok(relative) => Utf8PathBuf::from_path_buf(relative.to_path_buf())
            .ok()
            .map(salp_fs::project_path),
        Err(_) => Utf8PathBuf::from_path_buf(absolute).ok(),
    }
}

pub fn is_relevant(path: &Path, cwd: &Path, excluded_roots: &[Utf8PathBuf]) -> bool {
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        cwd.join(path)
    };
    if excluded_roots.iter().any(|root| {
        let root = if root.is_absolute() {
            root.as_std_path().to_owned()
        } else {
            cwd.join(root)
        };
        absolute.starts_with(root)
    }) {
        return false;
    }
    let relative = absolute.strip_prefix(cwd).unwrap_or(&absolute);
    !relative
        .components()
        .any(|component| matches!(component.as_os_str().to_str(), Some(".git")))
        // Everything Salp writes for itself, the ignore file and trash included.
        && !starts_with_folder(relative, salp_fs::layout::INTERNAL_DIR)
}

/// Whether `path` is `folder` or below it. Events spell names as the disk does,
/// and some volumes ignore case, so `Salp/.local` is `salp/.local` too.
fn starts_with_folder(path: &Path, folder: &str) -> bool {
    let mut parts = path.components();
    Path::new(folder).components().all(|name| {
        parts
            .next()
            .is_some_and(|part| part.as_os_str().eq_ignore_ascii_case(name.as_os_str()))
    })
}

/// Whether all changes in `folder` are made by this computer, which is what
/// watchers see.
#[cfg(any(feature = "build", feature = "language", test))]
fn is_local(folder: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(path) = std::ffi::CString::new(folder.as_os_str().as_bytes()) else {
            return false;
        };
        let mut volume = std::mem::MaybeUninit::<libc::statfs>::uninit();
        // SAFETY: `path` ends in a zero, and `volume` is read only once filled.
        let volume = unsafe {
            if libc::statfs(path.as_ptr(), volume.as_mut_ptr()) != 0 {
                return false;
            }
            volume.assume_init()
        };
        #[cfg(target_os = "linux")]
        {
            // AFS, Ceph, CIFS, FUSE, NFS, SMB, SMB2 and 9P, which also shows
            // the Windows drives to WSL.
            const REMOTE: [u32; 8] = [
                0x5346_414f,
                0x00c3_6400,
                0xff53_4d42,
                0x6573_5546,
                0x6969,
                0x517b,
                0xfe53_4d42,
                0x0102_1997,
            ];
            !REMOTE.contains(&(volume.f_type as u32))
        }
        #[cfg(not(target_os = "linux"))]
        {
            volume.f_flags as u32 & libc::MNT_LOCAL as u32 != 0
        }
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        // The real path of a mapped drive names the share.
        !matches!(
            folder.components().next(),
            Some(Component::Prefix(prefix))
                if matches!(prefix.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..))
        )
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = folder;
        false
    }
}

/// Whether an event is only about the folder `root` itself: its permissions, or
/// that it was made, which macOS can tell long after. Its files have events of
/// their own. Taken for lost events, this would read the whole project again.
fn spares_the_files(event: &notify::Event, root: &Path) -> bool {
    use notify::event::{CreateKind, EventKind, ModifyKind};
    let harmless = matches!(
        event.kind,
        EventKind::Create(CreateKind::Folder) | EventKind::Modify(ModifyKind::Metadata(_))
    );
    harmless && !event.need_rescan() && event.paths == [root]
}

/// Tell `sources` what an event changed below `root`, or that events were lost.
fn report_event(
    event: &notify::Result<notify::Event>,
    root: &Path,
    sources: &WorkspaceSources,
    registration: &std::sync::Weak<Mutex<Registration>>,
) {
    let Ok(event) = event else {
        // A rescan can recover lost events, but cannot install a missing watch.
        if let Some(registration) = registration.upgrade() {
            let mut registration = registration.lock().unwrap();
            registration.failed = true;
            registration.watch = None;
        }
        return sources.watched_loss();
    };
    if event.need_rescan() || event.paths.is_empty() {
        return sources.watched_loss();
    }
    if matches!(event.kind, notify::EventKind::Access(_)) {
        return;
    }
    for path in &event.paths {
        match path.strip_prefix(root).map(Utf8Path::from_path) {
            Ok(Some(path)) => sources.watched_change(path),
            // The folder of the project moved, or a name is not UTF-8.
            _ => sources.watched_loss(),
        }
    }
}

/// Record the paths an event changed; returns whether it changed anything.
///
/// Reads (inotify reports opens and closes) never change sources; counting
/// them would make every build trigger the next one. When the watcher missed
/// events (a queue overflow, an error), it records `root`, which rebuilds everything.
fn collect_event(
    event: notify::Result<notify::Event>,
    root: &Path,
    paths: &mut Vec<PathBuf>,
) -> bool {
    match event {
        Ok(event) if event.need_rescan() => {
            paths.push(root.to_owned());
            true
        }
        Ok(event) if matches!(event.kind, notify::EventKind::Access(_)) => false,
        Ok(event) => {
            paths.extend(event.paths);
            true
        }
        Err(err) => {
            // Unlike `eprintln!`, this doesn't panic when nobody reads it.
            let _ = writeln!(std::io::stderr(), "watch warning: {err}");
            paths.push(root.to_owned());
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_output_cache_and_git_paths() {
        let cwd = Path::new("/project");
        let excluded = vec![
            Utf8PathBuf::from("target/packs"),
            Utf8PathBuf::from("out.mcaddon"),
        ];
        assert!(!is_relevant(
            Path::new("/project/target/packs/BP/a.json"),
            cwd,
            &excluded
        ));
        assert!(!is_relevant(
            Path::new("/project/out.mcaddon"),
            cwd,
            &excluded
        ));
        assert!(!is_relevant(
            Path::new("/project/.git/index"),
            cwd,
            &excluded
        ));
        assert!(!is_relevant(
            Path::new("/project/salp/.local/cache/build.json"),
            cwd,
            &excluded
        ));
        assert!(!is_relevant(
            Path::new("/project/salp/.local/.gitignore"),
            cwd,
            &excluded
        ));
        // The folder as a case-insensitive volume may spell it.
        assert!(!is_relevant(
            Path::new("/project/Salp/.local/cache/build.json"),
            cwd,
            &excluded
        ));
        assert!(is_relevant(
            Path::new("/project/salp/extensions/a/loader.js"),
            cwd,
            &excluded
        ));
        assert!(is_relevant(Path::new("/project/BP/a.json"), cwd, &excluded));
    }

    #[test]
    fn creating_salps_own_folder_is_no_change() {
        let project = tempfile::tempdir().unwrap();
        let (_sender, receiver) = std::sync::mpsc::channel();
        let events = ProjectEvents {
            cwd: project.path().to_owned(),
            draft: None,
            receiver,
        };
        let salp = project.path().join("salp");
        // Removed: whatever it held is gone, so the project is looked at again.
        assert!(!events.only_internal(&salp));
        std::fs::create_dir_all(salp.join(".local/cache")).unwrap();
        assert!(events.only_internal(&salp));
        assert!(!events.only_internal(project.path()));
        std::fs::create_dir(salp.join("extensions")).unwrap();
        assert!(!events.only_internal(&salp));
    }

    #[test]
    fn a_save_is_reported_sooner_than_a_burst() {
        let project = tempfile::tempdir().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let events = ProjectEvents {
            cwd: project.path().to_owned(),
            draft: None,
            receiver,
        };
        let send = |path: String| {
            let kind = notify::EventKind::Modify(notify::event::ModifyKind::Any);
            let path = project.path().join(path);
            sender
                .send(Ok(notify::Event::new(kind).add_path(path)))
                .unwrap();
        };
        // One file, however many events it causes.
        for _ in 0..20 {
            send("BP/a.json".into());
        }
        let started = Instant::now();
        assert_eq!(events.next_paths(|| vec![Vec::new()]).unwrap().len(), 1);
        assert!(started.elapsed() >= SAVE_DEBOUNCE);

        for index in 0..=SAVE_PATHS {
            send(format!("BP/{index}.json"));
        }
        let started = Instant::now();
        let paths = events.next_paths(|| vec![Vec::new()]).unwrap();
        assert_eq!(paths.len(), SAVE_PATHS + 1);
        assert!(started.elapsed() >= DEBOUNCE);
    }

    #[test]
    fn missed_events_rebuild_the_whole_project() {
        use notify::event::{AccessKind, Flag};
        let root = Path::new("/project");
        let mut paths = Vec::new();
        let rescan =
            notify::Event::new(notify::EventKind::Access(AccessKind::Any)).set_flag(Flag::Rescan);
        assert!(collect_event(Ok(rescan), root, &mut paths));
        assert_eq!(paths, [root]);
        let relative = relative_utf8_path(&paths[0], root).unwrap();
        assert!(is_relevant(&paths[0], root, &[]));
        assert_eq!(relative, "");
    }

    #[test]
    fn only_harmless_events_of_the_projects_folder_are_ignored() {
        use notify::event::{
            CreateKind, EventKind, Flag, MetadataKind, ModifyKind, RemoveKind, RenameMode,
        };
        let root = Path::new("/project");
        let event = |kind, path: &str| notify::Event::new(kind).add_path(path.into());
        let created = EventKind::Create(CreateKind::Folder);
        let touched = EventKind::Modify(ModifyKind::Metadata(MetadataKind::Any));
        for kind in [created, touched] {
            assert!(spares_the_files(&event(kind, "/project"), root));
            assert!(!spares_the_files(&event(kind, "/project/BP"), root));
            let lost = event(kind, "/project").set_flag(Flag::Rescan);
            assert!(!spares_the_files(&lost, root));
        }
        // Deleted, moved, or another volume in its place.
        for kind in [
            EventKind::Remove(RemoveKind::Folder),
            EventKind::Modify(ModifyKind::Name(RenameMode::From)),
            EventKind::Create(CreateKind::Other),
        ] {
            assert!(!spares_the_files(&event(kind, "/project"), root));
        }
    }

    /// Such as a new folder on Linux once the limit of watched folders is
    /// reached: what happens in it goes unseen.
    #[test]
    fn a_failing_watcher_rebuilds_the_whole_project() {
        let root = Path::new("/project");
        let mut paths = Vec::new();
        let failure = notify::Error::new(notify::ErrorKind::MaxFilesWatch);
        assert!(collect_event(Err(failure), root, &mut paths));
        assert_eq!(paths, [root]);
    }

    #[test]
    fn what_the_watcher_misses_ends_the_trust_in_the_sources() {
        use notify::event::{AccessKind, EventKind, Flag, ModifyKind};
        use salp_workspace::{SourceExclusions, SourceWatch, Trust};
        let root = Path::new("/project");
        let sources = Arc::new(WorkspaceSources::default());
        let registration = Arc::new(Mutex::new(Registration::default()));
        registration.lock().unwrap().ready(sources.clone());
        let walk = || {
            sources.watched_loss();
            let start = sources.walk_start();
            let exclusions = SourceExclusions::from_config(None);
            sources.finish_walk(
                start,
                |_| false,
                Some(exclusions),
                std::iter::empty(),
                std::iter::empty(),
            );
            sources.trust(|_| true)
        };
        // The paths a search has to read after `event`, `None` for all.
        let after = |event: notify::Result<notify::Event>| {
            assert!(matches!(walk(), Trust::All { .. }));
            report_event(&event, root, &sources, &Arc::downgrade(&registration));
            match sources.trust(|_| true) {
                Trust::None => None,
                Trust::All { .. } => Some(Vec::new()),
                Trust::Except { paths, .. } => {
                    Some(paths.into_iter().map(|(path, _)| path).collect())
                }
            }
        };
        let modify = || notify::Event::new(EventKind::Modify(ModifyKind::Any));
        let access = || notify::Event::new(EventKind::Access(AccessKind::Any));
        let file = root.join("BP/a.json");
        assert_eq!(
            after(Ok(modify().add_path(file.clone()))),
            Some(vec![Utf8PathBuf::from("BP/a.json")])
        );
        assert_eq!(after(Ok(access().add_path(file.clone()))), Some(vec![]));
        let output = root.join("target/packs/a.json");
        assert_eq!(after(Ok(modify().add_path(output))), Some(vec![]));
        // An overflow, an error, and changes of the project's folder.
        assert_eq!(after(Ok(access().set_flag(Flag::Rescan))), None);
        assert_eq!(after(Ok(modify())), None);
        assert_eq!(after(Ok(modify().add_path(root.to_owned()))), None);
        assert_eq!(after(Ok(modify().add_path("/other".into()))), None);

        let failure = notify::Error::new(notify::ErrorKind::MaxFilesWatch);
        assert_eq!(after(Err(failure)), None);
        assert!(matches!(walk(), Trust::None));
        let _replacement = SourceWatch::new(Arc::clone(&sources));
        assert!(matches!(walk(), Trust::All { .. }));
        assert_eq!(after(Err(notify::Error::generic("broken"))), None);
    }

    #[test]
    fn a_temporary_folder_is_local() {
        let dir = tempfile::tempdir().unwrap();
        assert!(is_local(dir.path()));
        #[cfg(unix)]
        assert!(!is_local(&dir.path().join("missing")));
    }

    #[cfg(windows)]
    #[test]
    fn network_shares_are_not_local() {
        assert!(!is_local(Path::new(r"\\server\share\project")));
        assert!(!is_local(Path::new(r"\\?\UNC\server\share\project")));
    }
}

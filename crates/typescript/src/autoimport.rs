//! Auto-import registry for one checker, after upstream `tsrs_project`.
//!
//! Completion at identifier positions needs an index of every module export the
//! file could import. It is prepared on the first such request and served to
//! later requests while it stays valid. A rebuilt checker inherits the previous
//! registry with the changed files marked dirty, so an edit to an authored script
//! does not re-extract unchanged `node_modules` packages.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tsrs_ast::{SourceFile, SourceFileParseOptions};
use tsrs_compiler::Program;
use tsrs_core::tspath::{self, Path};
use tsrs_core::{alloc_str, P};
use tsrs_ls::autoimport::{new_registry, ProjectID, Registry, RegistryChange, RegistryCloneHost};
use tsrs_ls::lsconv;
use tsrs_ls::lsutil::UserPreferences;
use tsrs_module::packagejson::{self, InfoCacheEntry, PackageJson};
use tsrs_module::ResolutionHost;
use tsrs_projectutil::logging::LogTree;
use tsrs_vfs::FS;

use crate::{absolute, is_authored_script, Sources, TypeScriptProject};

/// Upstream's `Registry::clone_registry` reads `Instant::now()`, which traps
/// on wasm32-unknown-unknown, so no registry is ever prepared there and
/// browsers complete local names without auto-imports.
pub(crate) const SUPPORTED: bool = !cfg!(target_arch = "wasm32");

#[derive(Default)]
pub(crate) struct AutoImports {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// Up to date for this checker; the only registry the language service sees.
    prepared: Option<Arc<Registry>>,
    /// A registry for older sources, with those sources.
    base: Option<(Arc<Registry>, Arc<Sources>)>,
    /// The file `prepared` was last prepared for. It serves only this one and authored scripts.
    requested: String,
}

/// What `base`, the registry of `before`, needs to learn about `after` to serve
/// `requested`. `None` if it can't be brought up to date.
///
/// Upstream's `mark_buckets_dirty` stops at the first file that it finds in a
/// bucket. If that is the requested one, which completion reads by itself, the
/// others keep their old exports. So the others go first, as `created`: that
/// set is walked before `changed`, and both mean the same there. For packages
/// no order helps, as each one is updated on its own.
fn changes(before: &Sources, after: &Sources, requested: &str) -> Option<RegistryChange> {
    let mut change = RegistryChange::default();
    let mut packaged = 0;
    let mut uri = |path: &str| {
        packaged += usize::from(path.split('/').any(|part| part == "node_modules"));
        lsconv::file_name_to_document_uri(&absolute(path))
    };
    for (path, text) in &after.files {
        if before.files.get(path) == Some(text) {
            continue;
        }
        if absolute(path) == requested {
            change.changed.add(uri(path));
        } else {
            change.created.add(uri(path));
        }
    }
    for path in before.files.keys() {
        if !after.files.contains_key(path) {
            change.deleted.add(uri(path));
        }
    }
    (packaged <= 1).then_some(change)
}

impl AutoImports {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(crate) fn current(&self) -> Option<Arc<Registry>> {
        self.lock().prepared.clone()
    }

    /// Whether requests in `file_name` can use the prepared registry, or none is prepared.
    pub(crate) fn serves(&self, project: &TypeScriptProject, file_name: &str) -> bool {
        let state = self.lock();
        state.prepared.is_none()
            || state.requested == file_name
            || file_name.strip_prefix('/').is_some_and(|path| {
                is_authored_script(path) && project.sources.files.contains_key(path)
            })
    }

    /// Adopt the registry of `previous`, a checker of the sources `before`.
    /// Its buckets are updated lazily, on the first request that needs
    /// auto-imports.
    pub(crate) fn inherit(&self, previous: &AutoImports, before: &Arc<Sources>) {
        let previous = previous.lock();
        let base = match &previous.prepared {
            Some(prepared) => Some((Arc::clone(prepared), Arc::clone(before))),
            // Never brought up to date there, so it still lacks older changes.
            None => previous.base.clone(),
        };
        if base.is_some() {
            self.lock().base = base;
        }
    }

    /// The program was replaced in place, and `before` are its old sources.
    pub(crate) fn outdate(&self, before: &Arc<Sources>) {
        let mut state = self.lock();
        if let Some(prepared) = state.prepared.take() {
            state.base = Some((prepared, Arc::clone(before)));
        }
    }

    /// Bring the registry up to date for importing into `file_name`.
    pub(crate) fn prepare(
        &self,
        project: &TypeScriptProject,
        fs: &Arc<dyn FS>,
        file_name: &str,
        preferences: &UserPreferences,
    ) {
        if !SUPPORTED {
            return;
        }
        let project_id = &project.project_id;
        let mut state = self.lock();
        let updated = match (state.prepared.clone(), state.base.take()) {
            (Some(prepared), _) => Some((prepared, RegistryChange::default())),
            (None, Some((base, before))) => {
                changes(&before, &project.sources, file_name).map(|mut change| {
                    let file_names_changed = !before.files.keys().eq(project.sources.files.keys());
                    change
                        .rebuilt_programs
                        .insert(project_id.clone(), file_names_changed);
                    (base, change)
                })
            }
            (None, None) => None,
        };
        let (base, mut change) = updated.unwrap_or_else(|| {
            let registry = new_registry(Arc::new(to_path), preferences.clone());
            (registry, RegistryChange::default())
        });
        change.requested_file = to_path(file_name);
        change.requested_file_name = file_name.to_owned();
        // Every authored script counts as open, so one preparation serves
        // requests from all of them instead of re-preparing per file.
        change.open_files = project
            .sources
            .files
            .keys()
            .filter(|path| is_authored_script(path))
            .map(|path| {
                let name = absolute(path);
                (to_path(&name), name)
            })
            .collect();
        change.user_preferences = Some(preferences.clone());
        let host = CloneHost {
            fs: Arc::clone(fs),
            inputs: Arc::clone(&project.inputs),
            program: project.program,
            project_id: project_id.clone(),
            parsed: Mutex::default(),
            texts: Mutex::default(),
        };
        let registry = base.clone_registry(&project.context, &change, &host, LogTree::nil());
        host.dispose();
        state.prepared = Some(registry);
        state.requested = file_name.to_owned();
    }
}

fn to_path(file_name: &str) -> Path {
    tspath::to_path(file_name, "/", true)
}

/// Lives only for one `clone_registry` call.
struct CloneHost {
    fs: Arc<dyn FS>,
    inputs: Arc<Mutex<crate::vfs::Inputs>>,
    program: &'static Program,
    project_id: ProjectID,
    /// Packages outside the program, parsed in the update's scratch region.
    parsed: Mutex<HashMap<Path, Option<P<SourceFile>>>>,
    /// Their registered source texts, released once that region is gone.
    texts: Mutex<Vec<u32>>,
}

impl ResolutionHost for CloneHost {
    fn fs(&self) -> &dyn FS {
        &*self.fs
    }
    fn get_current_directory(&self) -> &str {
        "/"
    }
}

impl RegistryCloneHost for CloneHost {
    fn get_default_project(&self, path: &Path) -> (Option<ProjectID>, Option<&'static Program>) {
        if self.program.get_source_file_by_path(path).is_some() {
            (Some(self.project_id.clone()), Some(self.program))
        } else {
            (None, None)
        }
    }
    fn get_program_for_project(&self, project_id: &ProjectID) -> Option<&'static Program> {
        (*project_id == self.project_id).then_some(self.program)
    }
    fn get_package_json(&self, file_name: &str) -> P<InfoCacheEntry> {
        let package_directory = tspath::get_directory_path(file_name);
        let mut inputs = self.inputs.lock().unwrap_or_else(|e| e.into_inner());
        let Some(text) = inputs.text(file_name) else {
            return P::new(InfoCacheEntry {
                directory_exists: self.fs.directory_exists(&package_directory),
                package_directory: alloc_str(&package_directory),
                contents: None,
            });
        };
        let (fields, parseable) = match packagejson::parse(&text) {
            Ok(fields) => (fields, true),
            Err(_) => (packagejson::Fields::default(), false),
        };
        P::new(InfoCacheEntry {
            directory_exists: true,
            package_directory: alloc_str(&package_directory),
            contents: Some(P::new(PackageJson::new(fields, parseable))),
        })
    }
    fn get_source_file(&self, file_name: &str, path: &Path) -> Option<P<SourceFile>> {
        if let Some(file) = self.program.get_source_file_by_path(path) {
            return Some(file);
        }
        let mut parsed = self
            .parsed
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        *parsed.entry(path.clone()).or_insert_with(|| {
            let mut inputs = self.inputs.lock().unwrap_or_else(|e| e.into_inner());
            let text = inputs.text(file_name)?;
            let file = tsrs_parser::parse_source_file(
                SourceFileParseOptions {
                    file_name: file_name.to_owned(),
                    path: path.clone(),
                    ..Default::default()
                },
                &text,
                tsrs_core::ensure_script_kind_from_file_name(file_name),
            );
            tsrs_binder::bind_source_file(file);
            self.texts
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(file.text_index.get());
            Some(file)
        })
    }
    fn dispose(&self) {
        // The scratch region holding these files is already freed.
        self.parsed
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        let texts = std::mem::take(&mut *self.texts.lock().unwrap_or_else(|e| e.into_inner()));
        for index in texts {
            tsrs_ast::unregister_source_text(index);
        }
    }
}

//! bridge.'s Dash compiler as a stage before the Salp build.
//!
//! A [`DashStage`] compiles a project's packs with the port of Dash in `js/`
//! and serves the result through [`DashStage::fs`]. Salp builds, exports and
//! watches those packs as if they had been written by hand, so nothing after
//! this crate knows about Dash.

mod compiled;
#[cfg(all(test, feature = "native"))]
mod embedded;
mod input;
mod program;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use camino::Utf8Path;
use salp_fs::{PathKey, ProjectFs};
use salp_project_config::{BuildMode, ProjectConfig};
use salp_script::{ProgramOutput, ProgramValue};
use salp_source::EffectiveOutput;
use salp_workspace::SourceContent;
use serde::{Deserialize, Serialize};

use compiled::{CompiledFile, CompiledFiles, CompiledFs};
use input::Input;

/// The packs of one project, compiled by Dash.
pub struct DashStage {
    /// The project as authored.
    inner: Arc<dyn ProjectFs>,
    compiled: Arc<CompiledFs>,
    config_source: Arc<str>,
    mode: BuildMode,
    /// Whether nothing changed since the packs were compiled.
    current: bool,
    compiled_once: bool,
    /// The files no plugin has read, which come out as they are.
    unread: BTreeSet<PathKey>,
    /// Compiled files that differ since [`Self::told`].
    changed: BTreeSet<PathKey>,
    warnings: Vec<String>,
}

#[derive(Serialize)]
struct Request<'a> {
    config: &'a str,
    mode: &'a str,
    files: &'a [PathKey],
}

#[derive(Deserialize)]
struct Report {
    outputs: Vec<Output>,
    warnings: Vec<String>,
}

#[derive(Deserialize)]
struct Output {
    path: PathKey,
    source: Option<PathKey>,
    value: Option<usize>,
}

/// What [`DashStage::sync`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Synced {
    /// The packs were compiled for the first time.
    First,
    /// The packs were compiled again and may differ from before.
    Again,
    /// Nothing changed since they were compiled.
    Unchanged,
}

impl DashStage {
    /// Compile the packs of `config`, parsed from `config_source`, in `fs`.
    /// Nothing runs before the first [`Self::sync`].
    pub fn new(
        fs: Arc<dyn ProjectFs>,
        config: &ProjectConfig,
        config_source: Arc<str>,
        mode: BuildMode,
    ) -> Self {
        Self {
            compiled: Arc::new(CompiledFs::new(Arc::clone(&fs), config)),
            inner: fs,
            config_source,
            mode,
            current: false,
            compiled_once: false,
            unread: BTreeSet::new(),
            changed: BTreeSet::new(),
            warnings: Vec::new(),
        }
    }

    /// The project with compiled packs in place of the authored ones.
    pub fn fs(&self) -> Arc<dyn ProjectFs> {
        Arc::clone(&self.compiled) as Arc<dyn ProjectFs>
    }

    /// Whether this authored path is an input to Dash.
    pub fn is_pack_source_path(&self, path: &Utf8Path) -> bool {
        self.compiled.packs.contains(path)
    }

    /// Something a plugin may have read changed.
    pub fn mark_changed(&mut self) {
        self.current = false;
    }

    /// Whether nothing changed since the packs were compiled.
    pub fn is_current(&self) -> bool {
        self.current
    }

    /// `path` was saved. The packs stay current if no plugin has read it.
    pub fn saved(&mut self, path: &Utf8Path) {
        let path = PathKey::from(path);
        if !self.unread.contains(&path) {
            self.current = false;
        }
        let files = self.compiled.files();
        let copies = files
            .iter()
            .filter(|(_, file)| matches!(file, CompiledFile::Copy(source) if *source == *path));
        self.changed.extend(copies.map(|(copy, _)| copy.clone()));
        // Even if nothing comes of it, what builds from here has to know.
        self.changed.insert(path);
    }

    /// The compiled files that changed since [`Self::told`].
    pub fn changed(&self) -> &BTreeSet<PathKey> {
        &self.changed
    }

    /// Whoever builds from [`Self::fs`] knows of all changes.
    pub fn told(&mut self) {
        self.changed.clear();
    }

    pub fn set_mode(&mut self, mode: BuildMode) {
        if self.mode != mode {
            self.mode = mode;
            self.current = false;
        }
    }

    /// What plugins and scripts reported in the last run.
    pub fn warnings(&self) -> &[String] {
        &self.warnings
    }

    /// Compile the packs unless they are current, reading `overlays` before
    /// the project's files. After an error the packs stay as they were.
    pub async fn sync(
        &mut self,
        overlays: BTreeMap<PathKey, SourceContent>,
        cancelled: &Arc<AtomicBool>,
    ) -> Result<Synced, String> {
        if self.current {
            return Ok(Synced::Unchanged);
        }
        let input = Arc::new(Input {
            fs: Arc::clone(&self.inner),
            overlays,
            read: Mutex::default(),
            unreadable: Mutex::default(),
        });
        let files = input
            .files(&self.compiled.packs)
            .await
            .map_err(|error| error.to_string())?;
        let request = serde_json::to_string(&Request {
            config: &self.config_source,
            mode: match self.mode {
                BuildMode::Debug => "development",
                BuildMode::Production => "production",
            },
            files: &files,
        })
        .map_err(|error| error.to_string())?;
        let output = program::run(&request, &input, cancelled).await;
        // Plugins may treat a file they cannot read as missing, which would
        // leave the packs half compiled.
        if let Some(error) = input.unreadable.lock().expect("read error lock").take() {
            return Err(error);
        }
        let output = output?;
        let (compiled, warnings) = collect(output, &input.overlays)?;
        self.changed.extend(self.compiled.replace(compiled));
        let read = std::mem::take(&mut *input.read.lock().expect("read paths lock"));
        self.unread = files.into_iter().collect();
        self.unread
            .retain(|path| !read.contains(path) && !input.overlays.contains_key(path));
        self.warnings = warnings;
        self.current = true;
        Ok(if std::mem::replace(&mut self.compiled_once, true) {
            Synced::Again
        } else {
            Synced::First
        })
    }

    /// The JSON files Dash changed or added, as the language index reads them.
    /// `authored` answers with the saved text of a path.
    pub fn effective_outputs(
        &self,
        authored: impl Fn(&Utf8Path) -> Option<salp_revision::Revision>,
    ) -> Vec<EffectiveOutput> {
        let files = self.compiled.files();
        let mut outputs = Vec::new();
        for (path, file) in files.iter() {
            let is_json = path.extension() == Some("json");
            let (text, authored) = match file {
                CompiledFile::Copy(source) if source == &**path => continue,
                CompiledFile::Copy(source) => (authored(source).filter(|_| is_json), None),
                CompiledFile::Content(content) => (
                    content.revision().filter(|_| is_json).cloned(),
                    authored(path),
                ),
            };
            outputs.push(EffectiveOutput {
                path: path.to_string(),
                text: text.unwrap_or_default(),
                authored,
                // Plugins can read anything, so any edit could make an output
                // stale. It stays as built until the next build instead: names
                // that only Dash generates would otherwise come and go.
                inputs: Vec::new(),
                global: false,
            });
        }
        outputs
    }
}

/// The compiled files and warnings of a finished run.
fn collect(
    output: ProgramOutput,
    overlays: &BTreeMap<PathKey, SourceContent>,
) -> Result<(CompiledFiles, Vec<String>), String> {
    let report: Report = serde_json::from_str(&output.result).map_err(|error| error.to_string())?;
    let mut emitted: Vec<_> = output.emitted.into_iter().map(Some).collect();
    let mut files = CompiledFiles::new();
    for Output {
        path,
        source,
        value,
    } in report.outputs
    {
        let content = match (value, source) {
            (Some(index), _) => match emitted.get_mut(index).and_then(Option::take) {
                Some(ProgramValue::Text(text)) => SourceContent::Text(text.into()),
                Some(ProgramValue::Bytes(bytes)) => SourceContent::from(bytes),
                None => return Err(format!("`{path}` was compiled without contents")),
            },
            (None, Some(source)) => match overlays.get(&source) {
                Some(overlay) => overlay.clone(),
                None => {
                    files.insert(path, CompiledFile::Copy(source.into_path_buf()));
                    continue;
                }
            },
            (None, None) => return Err(format!("`{path}` was compiled without contents")),
        };
        files.insert(path, CompiledFile::Content(content));
    }
    Ok((files, report.warnings))
}

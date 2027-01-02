//! Language findings that uncommitted changes introduce.
//!
//! [`OverlayLint`] keeps one analysis of a project apart from the editor's, so
//! an agent's writes never cancel the user's completions. The project is
//! indexed once; checking a set of changes applies only the files that differ
//! from the set checked before, so any number of drafts share the index.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_analysis::{Analysis, SweepInputs, WorkspaceChanges, WorkspaceInput};
use salp_fs::ProjectFs;
use salp_project_config::{parse_project_config, ProjectConfig, RuleSet};
use salp_protocol::{LintDiagnostic, LintRunRequest};
use salp_workspace::{
    ExtensionFiles, ExtensionManifests, ProjectLoaders, SourceContent, SourceExclusions,
};

use crate::{language, normalize_path, read_all, LintEnvironment, LintError, PathFilter, Sources};

/// The findings of one set of changes that the project does not have without it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct OverlayReport {
    pub introduced: Vec<LintDiagnostic>,
    pub files_checked: usize,
    /// The changes affect what other files are checked against, so findings
    /// outside `files_checked` are possible; check the whole project for them.
    pub affects_others: bool,
}

type Stamp = (u64, Option<salp_fs::FileVersion>);

pub struct OverlayLint {
    analysis: Analysis,
    environment: LintEnvironment,
    extension_files: ExtensionFiles,
    /// [`ExtensionManifests::fingerprint`] of the extensions in use.
    extensions: String,
    loaders: ProjectLoaders,
    /// Saved contents to restore when a draft is discarded.
    base: BTreeMap<String, SourceContent>,
    /// What the project's directories hold at each path that can configure
    /// the compiler, also where the index does not look.
    compiler_configs: BTreeMap<String, Option<Vec<u8>>>,
    stamps: HashMap<String, Stamp>,
    /// Differences from `base` the analysis currently holds.
    applied: BTreeMap<String, Option<SourceContent>>,
    /// Findings of project files without any changes, filled as needed.
    baseline: HashMap<String, Vec<LintDiagnostic>>,
    base_inputs: Option<SweepInputs>,
}

impl std::fmt::Debug for OverlayLint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OverlayLint")
            .field("files", &self.base.len())
            .field("applied", &self.applied.len())
            .finish_non_exhaustive()
    }
}

/// The compiler configuration at `path`, unless the project ignores it.
async fn read_config(
    fs: &dyn ProjectFs,
    config: Option<&ProjectConfig>,
    exclusions: &mut Option<SourceExclusions>,
    path: &str,
) -> Option<Vec<u8>> {
    let file = Utf8Path::new(path);
    let bytes = fs.read(file).await.ok()?;
    let excluded = match exclusions {
        Some(excluded) => excluded,
        None => exclusions.insert(SourceExclusions::new(fs, config).await),
    };
    (!excluded.contains(fs, file).await).then_some(bytes)
}

impl OverlayLint {
    /// Index the project in `fs`.
    pub async fn open(fs: &dyn ProjectFs, environment: LintEnvironment) -> Result<Self, LintError> {
        let request = LintRunRequest::new("");
        let sources = Sources::new(&request);
        let config_source = sources
            .read_text(fs, crate::project::CONFIG_PATH)
            .await
            .ok_or_else(|| LintError::Config("config.json is missing or not UTF-8".into()))?;
        let config = parse_project_config(&config_source)
            .map_err(|error| LintError::Config(error.to_string()))?;
        let manifests = ExtensionManifests::load(fs).await;
        let discovered = salp_workspace::discover_source_files(fs, &config)
            .await
            .map_err(|error| LintError::Discover(error.to_string()))?;
        let mut files =
            crate::PackFiles::select(&config, &manifests.files, &discovered, true, &|_| false);
        // Stamps first: a file changing during the read is read again later.
        let mut stamps = stamps(
            fs,
            files
                .texts
                .keys()
                .chain(files.binaries.keys())
                .map(String::as_str),
        )
        .await;
        files.read(fs, &sources).await;
        files.texts.insert(
            crate::project::CONFIG_PATH.into(),
            Some(config_source.as_str().into()),
        );
        let rules = RuleSet::from_config(config.salp.check.rules.as_ref());
        let (snapshot, _, compiler_configs) = language::snapshot(
            fs,
            &sources,
            &environment,
            &config_source,
            &files,
            (&rules, &PathFilter::new(&[])),
        )
        .await?;
        let loaders = files.loaders;
        let languages = salp_analysis::Languages::from_manifests(fs, &manifests).await;
        let extensions = manifests.fingerprint();
        let extension_files = manifests.files;
        let mut exclusions = None;
        let mut configs = BTreeMap::new();
        for (path, source) in compiler_configs.disk {
            let held = match source {
                Some(source) => Some(source.as_bytes().to_vec()),
                None => read_config(fs, Some(&config), &mut exclusions, &path).await,
            };
            configs.insert(path, held);
        }
        let mut base = snapshot
            .files
            .iter()
            .map(|file| {
                let content = match &file.bytes {
                    Some(bytes) => SourceContent::Binary(Arc::clone(bytes)),
                    None if file.source.is_empty()
                        && WorkspaceInput::in_project(
                            file.path.as_str().into(),
                            &extension_files,
                            &loaders,
                        ) == WorkspaceInput::Bytes =>
                    {
                        // It couldn't be read. The next refresh tries again.
                        if let Some(stamp) = stamps.get_mut(&file.path) {
                            stamp.1 = None;
                        }
                        SourceContent::Binary(Arc::default())
                    }
                    None => SourceContent::Text(file.source.clone()),
                };
                (file.path.clone(), content)
            })
            .collect::<BTreeMap<_, _>>();
        base.insert(crate::project::CONFIG_PATH.into(), config_source.into());
        let failed = |error: salp_analysis::AnalysisError| LintError::Language(error.to_string());
        let mut analysis = Analysis::try_new().map_err(failed)?;
        analysis.install_project(snapshot).map_err(failed)?;
        analysis.set_languages(languages);
        Ok(Self {
            analysis,
            environment,
            extension_files,
            extensions,
            loaders,
            base,
            compiler_configs: configs,
            stamps,
            applied: BTreeMap::new(),
            baseline: HashMap::new(),
            base_inputs: None,
        })
    }

    /// Follow edits made to the project itself. Reuse an indexed text only
    /// when both size and modification time are known and unchanged.
    pub async fn refresh(&mut self, fs: &dyn ProjectFs) -> Result<(), LintError> {
        let config = self
            .base
            .get(crate::project::CONFIG_PATH)
            .and_then(SourceContent::text)
            .and_then(|source| parse_project_config(source).ok());
        let config_now = fs
            .read(Utf8Path::new(crate::project::CONFIG_PATH))
            .await
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok());
        let config_changed = config_now.as_deref()
            != self
                .base
                .get(crate::project::CONFIG_PATH)
                .and_then(SourceContent::text);
        // The compiler configuration chain can live outside the pack scan.
        // Changes can also select different declarations and dependencies.
        // Another process can install extensions.
        let mut reopen =
            config_changed || ExtensionManifests::load(fs).await.fingerprint() != self.extensions;
        let mut exclusions = None;
        for (path, previous) in &self.compiler_configs {
            if read_config(fs, config.as_ref(), &mut exclusions, path).await != *previous {
                reopen = true;
                break;
            }
        }
        let (Some(config), false) = (config, reopen) else {
            // Packs, rules or targets may differ: start over.
            *self = Self::open(fs, self.environment.clone()).await?;
            return Ok(());
        };
        let discovered = salp_workspace::discover_source_files(fs, &config)
            .await
            .map_err(|error| LintError::Discover(error.to_string()))?;
        let mut live = BTreeMap::new();
        let mut changed = Vec::new();
        for path in &discovered {
            let kind = self.classify(path);
            if kind == WorkspaceInput::Skip {
                continue;
            }
            let key = normalize_path(path.as_str());
            if kind == WorkspaceInput::Path && !self.base.contains_key(&key) {
                changed.push((key.clone(), Some(SourceContent::from(""))));
            }
            live.insert(key, kind);
        }
        let tracked = live
            .iter()
            .filter(|(_, kind)| **kind != WorkspaceInput::Path)
            .map(|(path, _)| path.as_str());
        let mut found = stamps(fs, tracked).await;
        let mut stale = BTreeMap::new();
        for (path, stamp) in &mut found {
            if stamp.1.is_some() && self.stamps.get(path) == Some(stamp) {
                continue;
            }
            if live[path] == WorkspaceInput::Bytes {
                let bytes = fs.read(path.as_str().into()).await.ok();
                if bytes.is_none() {
                    // Retry a failed read even when the file version stays the same.
                    stamp.1 = None;
                    if self.base.contains_key(path) {
                        continue;
                    }
                }
                // Without its content, a new file is still one that others can refer to.
                let content = SourceContent::Binary(bytes.unwrap_or_default().into());
                if self.base.get(path) != Some(&content) {
                    changed.push((path.clone(), Some(content)));
                }
            } else {
                stale.insert(path.clone(), None);
            }
        }
        read_all(fs, &Sources::new(&LintRunRequest::new("")), &mut stale).await;
        for (path, mut text) in stale {
            if text.is_none() && self.loaders.reads(Utf8Path::new(&path)) {
                // Binary, but a loader still reads it.
                text = Some("".into());
            }
            let text = text.map(SourceContent::Text);
            if self.base.get(&path) != text.as_ref() {
                changed.push((path, text));
            }
        }
        // Only previously discovered pack files can disappear from this scan.
        for path in self.stamps.keys().filter(|path| !live.contains_key(*path)) {
            changed.push((path.clone(), None));
        }
        for path in self.base.keys().filter(|path| !live.contains_key(*path)) {
            let kind = self.classify(Utf8Path::new(path));
            if kind == WorkspaceInput::Path {
                changed.push((path.clone(), None));
            }
        }
        self.stamps = found;
        if changed.is_empty() {
            return Ok(());
        }
        self.apply(BTreeMap::new());
        let mut batch = WorkspaceChanges::default();
        for (path, text) in changed {
            write(&mut self.analysis, &mut batch, &path, text.as_ref());
            match text {
                Some(text) => self.base.insert(path, text),
                None => self.base.remove(&path),
            };
        }
        self.analysis.commit_workspace_changes(batch);
        self.baseline.clear();
        self.base_inputs = None;
        Ok(())
    }

    /// Check `files` with `changes` (`None` deletes a file) laid over the
    /// project, or every project file. Contents are UTF-8 or count as assets.
    pub fn check(
        &mut self,
        changes: impl IntoIterator<Item = (String, Option<Arc<[u8]>>)>,
        files: Option<&[String]>,
    ) -> OverlayReport {
        let overlay = self.overlay(changes);
        // Findings the project has anyway, before the changes go in.
        self.fill_baseline(files);
        let (paths, found) = self.findings_with(overlay, files);
        let affects_others =
            files.is_some() && self.analysis.sweep_inputs().as_ref() != self.base_inputs.as_ref();
        OverlayReport {
            introduced: introduced(
                paths
                    .iter()
                    .filter_map(|path| self.baseline.get(path))
                    .flatten(),
                found,
            ),
            files_checked: paths.len(),
            affects_others,
        }
    }

    /// Like [`Self::check`], for changes made on top of the changes `below`:
    /// reports what `changes`, which include those, add to them.
    pub fn check_over(
        &mut self,
        below: impl IntoIterator<Item = (String, Option<Arc<[u8]>>)>,
        changes: impl IntoIterator<Item = (String, Option<Arc<[u8]>>)>,
        files: Option<&[String]>,
    ) -> OverlayReport {
        let below = self.overlay(below);
        let (_, known) = self.findings_with(below, files);
        let inputs = self.analysis.sweep_inputs();
        let overlay = self.overlay(changes);
        let (paths, found) = self.findings_with(overlay, files);
        OverlayReport {
            introduced: introduced(&known, found),
            files_checked: paths.len(),
            affects_others: files.is_some() && self.analysis.sweep_inputs() != inputs,
        }
    }

    /// The changes that differ from the indexed project, as it holds them.
    fn overlay(
        &self,
        changes: impl IntoIterator<Item = (String, Option<Arc<[u8]>>)>,
    ) -> BTreeMap<String, Option<SourceContent>> {
        changes
            .into_iter()
            .filter_map(|(path, bytes)| {
                let text = match bytes {
                    None => None,
                    Some(bytes) => match self.classify(Utf8Path::new(&path)) {
                        WorkspaceInput::Text => match std::str::from_utf8(&bytes) {
                            Ok(text) => Some(text.into()),
                            Err(_) if self.loaders.reads(Utf8Path::new(&path)) => Some("".into()),
                            Err(_) => return None,
                        },
                        WorkspaceInput::Path => Some("".into()),
                        WorkspaceInput::Bytes => Some(SourceContent::Binary(bytes)),
                        WorkspaceInput::Skip if path == crate::project::CONFIG_PATH => {
                            Some(std::str::from_utf8(&bytes).ok()?.into())
                        }
                        WorkspaceInput::Skip => return None,
                    },
                };
                (self.base.get(&path) != text.as_ref()).then_some((path, text))
            })
            .collect()
    }

    /// The findings of `files`, or of every file, with `overlay` laid over the project.
    fn findings_with(
        &mut self,
        overlay: BTreeMap<String, Option<SourceContent>>,
        files: Option<&[String]>,
    ) -> (Vec<String>, Vec<LintDiagnostic>) {
        self.apply(overlay);
        let paths = match files {
            Some(files) => selected_paths(files),
            None => self.files(),
        };
        let found = self.findings(&paths);
        (paths, found)
    }

    fn classify(&self, path: &Utf8Path) -> WorkspaceInput {
        WorkspaceInput::in_project(path, &self.extension_files, &self.loaders)
    }

    fn files(&mut self) -> Vec<String> {
        self.analysis
            .lint_sources()
            .into_iter()
            .map(|(path, _)| path)
            .collect()
    }

    fn fill_baseline(&mut self, files: Option<&[String]>) {
        let missing = |baseline: &HashMap<String, Vec<LintDiagnostic>>, paths: Vec<String>| {
            paths
                .into_iter()
                .filter(|path| !baseline.contains_key(path))
                .collect::<Vec<_>>()
        };
        let wanted = match files {
            Some(files) => selected_paths(files),
            None => {
                self.apply(BTreeMap::new());
                self.files()
            }
        };
        let wanted = missing(&self.baseline, wanted);
        if wanted.is_empty() && self.base_inputs.is_some() {
            return;
        }
        self.apply(BTreeMap::new());
        if self.base_inputs.is_none() {
            self.base_inputs = self.analysis.sweep_inputs();
        }
        let mut grouped = wanted
            .iter()
            .map(|path| (path.clone(), Vec::new()))
            .collect::<HashMap<_, Vec<_>>>();
        for finding in self.findings(&wanted) {
            if let Some(found) = finding.path.as_ref().and_then(|path| grouped.get_mut(path)) {
                found.push(finding);
            }
        }
        self.baseline.extend(grouped);
    }

    fn findings(&mut self, paths: &[String]) -> Vec<LintDiagnostic> {
        let config = self
            .applied
            .get(crate::project::CONFIG_PATH)
            .and_then(Option::as_ref)
            .or_else(|| self.base.get(crate::project::CONFIG_PATH))
            .and_then(SourceContent::text);
        let rules = config
            .and_then(|source| parse_project_config(source).ok())
            .map(|config| RuleSet::from_config(config.salp.check.rules.as_ref()))
            .unwrap_or_default();
        self.analysis
            .prepare_lint(paths)
            .run()
            // Only this owner writes the analysis, and not while it reads.
            .unwrap_or_default()
            .iter()
            .flat_map(|file| language::convert(file, &rules))
            .collect()
    }

    /// Turn the changes the analysis holds into `overlay`.
    fn apply(&mut self, overlay: BTreeMap<String, Option<SourceContent>>) {
        let previous = std::mem::take(&mut self.applied);
        let mut batch = WorkspaceChanges::default();
        for path in previous.keys().filter(|path| !overlay.contains_key(*path)) {
            write(&mut self.analysis, &mut batch, path, self.base.get(path));
        }
        for (path, text) in &overlay {
            if previous.get(path) != Some(text) {
                write(&mut self.analysis, &mut batch, path, text.as_ref());
            }
        }
        self.analysis.commit_workspace_changes(batch);
        self.applied = overlay;
    }
}

fn write(
    analysis: &mut Analysis,
    batch: &mut WorkspaceChanges,
    path: &str,
    content: Option<&SourceContent>,
) {
    match content {
        Some(SourceContent::Binary(bytes)) => {
            analysis.write_workspace_binary(batch, path, Some(Arc::clone(bytes)), None)
        }
        _ => analysis.write_workspace_file(
            batch,
            path,
            content.and_then(SourceContent::revision).cloned(),
            None,
        ),
    }
}

/// Baseline and overlay must count each selected file exactly once.
fn selected_paths(files: &[String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    files
        .iter()
        .map(|path| normalize_path(path))
        .filter(|path| seen.insert(path.clone()))
        .collect()
}

/// `after` without the findings `before` has too. Lines are not compared, so
/// text moved by an edit above it is not a new problem.
pub fn introduced<'a>(
    before: impl IntoIterator<Item = &'a LintDiagnostic>,
    after: impl IntoIterator<Item = LintDiagnostic>,
) -> Vec<LintDiagnostic> {
    let mut known = HashMap::<_, usize>::new();
    for finding in before {
        *known.entry(identity(finding)).or_default() += 1;
    }
    after
        .into_iter()
        .filter(|finding| match known.get_mut(&identity(finding)) {
            Some(count) if *count > 0 => {
                *count -= 1;
                false
            }
            _ => true,
        })
        .collect()
}

fn identity(finding: &LintDiagnostic) -> (Option<String>, String, String, String) {
    (
        finding.path.clone(),
        finding.rule.clone(),
        format!("{:?}", finding.severity),
        finding.message.clone(),
    )
}

async fn stamps<'a>(
    fs: &dyn ProjectFs,
    paths: impl Iterator<Item = &'a str>,
) -> HashMap<String, Stamp> {
    let paths = paths.map(Utf8PathBuf::from).collect::<Vec<_>>();
    let found = fs.metadata_batch(&paths).await.unwrap_or_default();
    paths
        .into_iter()
        .zip(found.into_iter().chain(std::iter::repeat(None)))
        .map(|(path, found)| {
            let stamp = found
                .map(|meta| (meta.len, meta.version()))
                .unwrap_or_default();
            (path.into_string(), stamp)
        })
        .collect()
}

#[cfg(test)]
#[path = "../../analysis/tests/support/pack.rs"]
mod pack;

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;

    fn recipe(result: &str) -> Vec<u8> {
        format!(
            r#"{{
  "format_version": "1.21.0",
  "minecraft:item": {{
    "description": {{ "identifier": "moth:lamp" }},
    "components": {{ "minecraft:max_stack_size": {result} }}
  }}
}}
"#
        )
        .into_bytes()
    }

    async fn lint(fs: &MemFs) -> OverlayLint {
        OverlayLint::open(fs, LintEnvironment::default())
            .await
            .unwrap()
    }

    fn project() -> MemFs {
        MemFs::with_files([
            (
                "config.json",
                br#"{"name":"moth","namespace":"moth","packs":{"behaviorPack":"BP"}}"#.to_vec(),
            ),
            ("BP/items/lamp.json", recipe("16")),
            ("BP/items/old.json", recipe("\"broken\"")),
        ])
    }

    fn change(path: &str, bytes: Vec<u8>) -> (String, Option<Arc<[u8]>>) {
        (path.to_owned(), Some(Arc::from(bytes)))
    }

    #[tokio::test]
    async fn structure_connectors_match_a_cold_capture() {
        use super::pack::{project as mixed_pack, HOUSE, ROAD, TOWN};
        let fs = MemFs::with_files(mixed_pack());
        let house = fs.read(HOUSE.into()).await.unwrap();
        let cold = salp_analysis::capture(
            &Default::default(),
            &fs,
            "file:///test",
            salp_analysis::CapturePolicy::packs("config.json".into(), false),
            &|_, _| {},
        )
        .await
        .unwrap();
        let mut analysis = Analysis::try_new().unwrap();
        let mut lint = lint(&fs).await;
        for file in &cold.files {
            let held = &lint.base[&file.path];
            assert_eq!(
                held.bytes(),
                file.bytes
                    .as_deref()
                    .unwrap_or_else(|| file.source.as_bytes()),
                "{}",
                file.path
            );
        }
        assert_eq!(lint.base.len(), cold.files.len());
        analysis.install_project(cold).unwrap();
        let members = |analysis: &Analysis| {
            analysis
                .pack_feature_group(TOWN)
                .unwrap()
                .members
                .into_iter()
                .map(|m| m.path)
                .collect::<BTreeSet<_>>()
        };
        let expected = members(&analysis);
        assert!(expected.contains(ROAD), "{expected:?}");
        assert_eq!(members(&lint.analysis), expected);
        let empty = change(HOUSE, vec![255]);
        lint.check([empty], Some(&[]));
        assert!(!members(&lint.analysis).contains(ROAD));
        lint.check([], Some(&[]));
        assert_eq!(members(&lint.analysis), expected);
        fs.write(HOUSE.into(), &[255]).await.unwrap();
        lint.refresh(&fs).await.unwrap();
        assert!(!members(&lint.analysis).contains(ROAD));
        fs.write(HOUSE.into(), &house).await.unwrap();
        lint.refresh(&fs).await.unwrap();
        assert_eq!(members(&lint.analysis), expected);
        lint.check([(HOUSE.to_owned(), None)], Some(&[]));
        assert!(lint.analysis.saved_project_source(HOUSE).is_none());
        assert!(
            !members(&lint.analysis).contains(ROAD),
            "{:?}",
            members(&lint.analysis)
        );
        lint.check([], Some(&[]));
        assert_eq!(members(&lint.analysis), expected);
    }

    #[tokio::test]
    async fn only_findings_the_changes_bring_are_reported() {
        let fs = project();
        let mut lint = lint(&fs).await;
        let files = ["BP/items/lamp.json".to_owned()];
        let broken = change("BP/items/lamp.json", recipe("\"many\""));
        let report = lint.check([broken.clone()], Some(&files));
        assert!(!report.introduced.is_empty());

        // Another set of changes does not see this one, and the project's own
        // problems are not blamed on either.
        let fixed = change("BP/items/lamp.json", recipe("32"));
        assert_eq!(lint.check([fixed], None).introduced, []);
        let again = lint.check([broken], Some(&files));
        assert_eq!(again.introduced, report.introduced);
    }

    #[tokio::test]
    async fn moved_problems_are_not_new() {
        let fs = project();
        let mut lint = lint(&fs).await;
        let mut moved = b"// a comment\n".to_vec();
        moved.extend(recipe("\"broken\""));
        assert_eq!(
            lint.check([change("BP/items/old.json", moved)], None)
                .introduced,
            []
        );
    }

    #[tokio::test]
    async fn refresh_reads_same_size_edits_without_a_timestamp() {
        let fs = project();
        let mut lint = lint(&fs).await;
        let path = "BP/items/lamp.json";
        let mut broken = recipe("[]");
        fs.write(Utf8Path::new(path), &broken).await.unwrap();
        lint.refresh(&fs).await.unwrap();
        broken.push(b'\n');
        assert_eq!(lint.check([change(path, broken)], None).introduced, []);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refresh_reads_a_file_replaced_with_its_size_and_time() {
        let dir = tempfile::tempdir().unwrap();
        let fs = salp_fs::NativeFs::new(dir.path());
        let config = br#"{"name":"moth","packs":{"behaviorPack":"BP"}}"#;
        fs.write("config.json".into(), config).await.unwrap();
        let path = "BP/items/lamp.json";
        fs.write(path.into(), &recipe("16")).await.unwrap();
        let mut lint = OverlayLint::open(&fs, LintEnvironment::default())
            .await
            .unwrap();
        let file = dir.path().join(path);
        let time = std::fs::metadata(&file).unwrap().modified().unwrap();
        let mut broken = recipe("[]");
        std::fs::write(&file, &broken).unwrap();
        let file = std::fs::File::options().write(true).open(&file).unwrap();
        file.set_modified(time).unwrap();
        lint.refresh(&fs).await.unwrap();
        // The problem is the project's own, so no change brings it.
        broken.push(b'\n');
        assert_eq!(lint.check([change(path, broken)], None).introduced, []);
    }

    /// A file that can't be read keeps its size and time when it can be again.
    #[cfg(unix)]
    #[tokio::test]
    async fn refresh_reads_structures_again_that_could_not_be_read() {
        use super::pack::{project as mixed_pack, HOUSE, ROAD, TOWN};
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let fs = salp_fs::NativeFs::new(dir.path());
        for (path, bytes) in mixed_pack() {
            fs.write(path.into(), &bytes).await.unwrap();
        }
        let allow = |mode| {
            let permissions = std::fs::Permissions::from_mode(mode);
            std::fs::set_permissions(dir.path().join(HOUSE), permissions).unwrap();
        };
        let open = || OverlayLint::open(&fs, LintEnvironment::default());
        let finds_road = |lint: &OverlayLint| {
            let town = lint.analysis.pack_feature_group(TOWN).unwrap();
            town.members.iter().any(|member| member.path == ROAD)
        };
        allow(0o000);
        let mut lint = open().await.unwrap();
        assert!(!finds_road(&lint));
        allow(0o644);
        lint.refresh(&fs).await.unwrap();
        assert!(finds_road(&lint));

        // A new file counts as a file of the project before it can be read.
        let house = std::fs::read(dir.path().join(HOUSE)).unwrap();
        std::fs::remove_file(dir.path().join(HOUSE)).unwrap();
        let mut lint = open().await.unwrap();
        assert!(!lint.base.contains_key(HOUSE));
        std::fs::write(dir.path().join(HOUSE), house).unwrap();
        allow(0o000);
        lint.refresh(&fs).await.unwrap();
        assert!(lint.base.contains_key(HOUSE));
        allow(0o644);
        lint.refresh(&fs).await.unwrap();
        assert!(finds_road(&lint));
    }

    #[tokio::test]
    async fn refresh_follows_the_extensions() {
        let fs = project();
        let mut lint = lint(&fs).await;
        let manifest = br#"{"id":"notes","name":"Notes","version":"1.0.0","contributes":{"languages":[{"id":"notes","extensions":[".note"],"path":"notes.wasm"}]}}"#;
        fs.write("salp/extensions/notes/manifest.json".into(), manifest)
            .await
            .unwrap();
        lint.refresh(&fs).await.unwrap();
        assert_ne!(lint.extension_files, ExtensionFiles::default());
    }

    #[tokio::test]
    async fn refresh_follows_the_root_typescript_configuration() {
        check_compiler_change("tsconfig.json", true).await;
    }

    #[tokio::test]
    async fn refresh_follows_an_inherited_typescript_configuration() {
        check_compiler_change("settings/base.json", true).await;
    }

    #[tokio::test]
    async fn refresh_follows_a_new_inherited_typescript_configuration() {
        check_compiler_change("settings/base.json", false).await;
    }

    async fn check_compiler_change(path: &str, config_exists: bool) {
        let fs = project();
        if path != "tsconfig.json" {
            fs.write(
                Utf8Path::new("tsconfig.json"),
                br#"{"extends":"./settings/base.json"}"#,
            )
            .await
            .unwrap();
        }
        let config = Utf8Path::new(path);
        let script = "BP/scripts/main.js";
        fs.write(Utf8Path::new(script), b"const value = 1;")
            .await
            .unwrap();
        if config_exists {
            fs.write(
                config,
                br#"{"compilerOptions":{"allowJs":true,"checkJs":false}}"#,
            )
            .await
            .unwrap();
        }
        let mut retained = lint(&fs).await;
        let edit = change(
            script,
            b"/** @type {number} */\nconst value = 'wrong';\n".to_vec(),
        );
        let has_error = |lint: &mut OverlayLint| {
            lint.check([edit.clone()], None)
                .introduced
                .iter()
                .any(|finding| finding.rule == "std/typescript/check")
        };
        assert!(!has_error(&mut retained));
        fs.write(
            config,
            br#"{"compilerOptions":{"allowJs":true,"checkJs":true}}"#,
        )
        .await
        .unwrap();
        retained.refresh(&fs).await.unwrap();
        assert!(has_error(&mut lint(&fs).await));
        assert!(has_error(&mut retained));
    }

    #[tokio::test]
    async fn ignored_compiler_configuration_keeps_the_index() {
        let fs = project();
        fs.write(Utf8Path::new(".gitignore"), b"tsconfig.json\n")
            .await
            .unwrap();
        fs.write(Utf8Path::new("tsconfig.json"), b"{}")
            .await
            .unwrap();
        let mut retained = lint(&fs).await;
        assert!(!retained.base.contains_key("tsconfig.json"));
        let path = "BP/items/lamp.json";
        retained.check([], Some(&[path.into()]));
        retained.refresh(&fs).await.unwrap();
        assert!(retained.baseline.contains_key(path));
    }

    #[tokio::test]
    async fn a_base_configuration_outside_the_capture_keeps_the_index() {
        let fs = project();
        for (path, source) in [
            (
                "tsconfig.json",
                r#"{"extends":"./node_modules/@company/config/base.json"}"#,
            ),
            ("node_modules/@company/config/base.json", "{}"),
        ] {
            fs.write(Utf8Path::new(path), source.as_bytes())
                .await
                .unwrap();
        }
        let mut retained = lint(&fs).await;
        let path = "BP/items/lamp.json";
        retained.check([], Some(&[path.into()]));
        retained.refresh(&fs).await.unwrap();
        assert!(retained.baseline.contains_key(path));
    }

    #[tokio::test]
    async fn repeated_paths_do_not_hide_a_second_matching_error() {
        let fs = project();
        let path = "BP/functions/test.mcfunction";
        fs.write(Utf8Path::new(path), b"notacommand\n")
            .await
            .unwrap();
        let edit = change(path, b"notacommand\nnotacommand\n".to_vec());
        let once = lint(&fs).await.check([edit.clone()], Some(&[path.into()]));
        assert_eq!(once.introduced.len(), 1);
        let mut retained = lint(&fs).await;
        let twice = retained.check([edit.clone()], Some(&[path.into(), path.into()]));
        assert_eq!(twice.introduced, once.introduced);
        assert_eq!(twice.files_checked, 1);
        let single = retained.check([edit.clone()], Some(&[path.into()]));
        assert_eq!(single, once);
        let again = retained.check([edit], Some(&[path.into(), format!("./{path}")]));
        assert_eq!(again, once);
    }

    #[tokio::test]
    async fn refresh_follows_the_project() {
        let fs = project();
        let mut lint = lint(&fs).await;
        assert_eq!(lint.check([], None).introduced, []);
        fs.write(
            Utf8Path::new("BP/items/lamp.json"),
            &recipe("\"now broken\""),
        )
        .await
        .unwrap();
        lint.refresh(&fs).await.unwrap();
        // The project broke it, so no draft did.
        assert_eq!(lint.check([], None).introduced, []);
        let fixed = change("BP/items/old.json", recipe("1"));
        assert_eq!(lint.check([fixed], None).introduced, []);
    }

    /// `config.json` is checked too, and its own problems aren't new either.
    #[tokio::test]
    async fn problems_of_the_config_are_only_new_with_a_change() {
        let config = |name: &str, more: &str| {
            format!(
                r#"{{"name":"{name}","namespace":"moth","packs":{{"behaviorPack":"BP"}}{more}}}"#
            )
            .into_bytes()
        };
        let fs = project();
        let unknown = r#","unknown":1"#;
        fs.write(Utf8Path::new("config.json"), &config("moth", unknown))
            .await
            .unwrap();
        let mut lint = lint(&fs).await;
        let files = ["config.json".to_owned()];
        for files in [Some(files.as_slice()), None] {
            let renamed = change("config.json", config("wasp", unknown));
            assert_eq!(lint.check([renamed], files).introduced, []);
            let more = format!(r#"{unknown},"other":1"#);
            let wrong = change("config.json", config("moth", &more));
            assert_eq!(lint.check([wrong], files).introduced.len(), 1);
            lint.refresh(&fs).await.unwrap();
            assert!(lint.base.contains_key("config.json"));
        }
    }

    /// Files only the project's own loader reads may define and use any name.
    #[tokio::test]
    async fn files_of_custom_loaders_are_followed() {
        const GEM: &str = "BP/items/ruby.gem";
        let fs = MemFs::with_files([
            (
                "config.json",
                br#"{"name":"moth","namespace":"moth","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"build":{"loaders":[{"name":"gem","include":["BP/**/*.gem"]}]}}}"#.to_vec(),
            ),
            (
                "RP/texts/en_US.lang",
                b"item.moth:ruby.name=Ruby\nmoth.title=Title\n".to_vec(),
            ),
        ]);
        let mut lint = lint(&fs).await;
        let unused = |lint: &OverlayLint| {
            let index = lint.analysis.project_index().unwrap();
            let keys = index.unreferenced_translations().iter();
            keys.map(str::to_owned).collect::<Vec<_>>()
        };
        let all = ["item.moth:ruby.name", "moth.title"];
        assert_eq!(unused(&lint), all);
        lint.check([change(GEM, b"moth.title".to_vec())], None);
        assert!(unused(&lint).is_empty());
        lint.check([change(GEM, vec![0xff])], None);
        assert!(unused(&lint).is_empty());
        lint.check([], None);
        assert_eq!(unused(&lint), all);

        for bytes in [b"moth.title".as_slice(), &[0xff]] {
            fs.write(Utf8Path::new(GEM), bytes).await.unwrap();
            lint.refresh(&fs).await.unwrap();
            assert!(unused(&lint).is_empty());
            assert!(unused(&self::lint(&fs).await).is_empty());
        }
        fs.remove_file(Utf8Path::new(GEM)).await.unwrap();
        lint.refresh(&fs).await.unwrap();
        assert_eq!(unused(&lint), all);
    }

    #[tokio::test]
    async fn refresh_forgets_deleted_assets() {
        let fs = project();
        let texture = Utf8Path::new("BP/textures/lamp.png");
        fs.write(texture, b"png").await.unwrap();
        let mut lint = lint(&fs).await;
        assert!(lint.base.contains_key(texture.as_str()));
        fs.remove_file(texture).await.unwrap();
        lint.refresh(&fs).await.unwrap();
        assert!(!lint.base.contains_key(texture.as_str()));
    }
}

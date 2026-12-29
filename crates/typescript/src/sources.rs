use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use futures_util::stream::{self, StreamExt, TryStreamExt};
use salp_fs::{project_child, ProjectFs, ProjectFsExt};

use crate::acquisition::{local_config_path, package_name};
use crate::{is_declaration, is_script, Sources, TypeScriptError};

/// The project config, whose `targetVersion` type acquisition reads.
pub(crate) const PROJECT_CONFIG_PATH: &str = "config.json";
const SOURCE_READ_CONCURRENCY: usize = 32;

/// Capture project sources and dependency declarations using the same host
/// filesystem on native and browser. Package implementations are never executed.
pub async fn load_sources(
    fs: &(impl ProjectFs + ?Sized),
    config: Option<&str>,
) -> Result<Sources, TypeScriptError> {
    let project_source = fs.read_to_string(Utf8Path::new("config.json")).await.ok();
    load_sources_with_config(fs, config, project_source.as_deref(), false).await
}

/// Reuse the captured project config, including nonstandard config filenames.
pub async fn load_sources_with_config(
    fs: &(impl ProjectFs + ?Sized),
    config: Option<&str>,
    project_source: Option<&str>,
    best_effort: bool,
) -> Result<Sources, TypeScriptError> {
    load_sources_with_captured(fs, config, project_source, best_effort, &BTreeMap::new()).await
}

/// Reuse sources already captured in this workspace revision. Discovery still
/// includes project configs, external scripts and dependency declarations.
/// Only selected candidates use the supplied text; it must belong to this capture.
///
/// Dependencies and data JSON are captured on demand. A package is read when a
/// project script, `package.json`, pack manifest or tsconfig names it, or when
/// a captured declaration does; unrelated packages in `node_modules` are never
/// walked. A JSON file is read when it configures the compiler or a script
/// names a file with its basename.
pub async fn load_sources_with_captured(
    fs: &(impl ProjectFs + ?Sized),
    config: Option<&str>,
    project_source: Option<&str>,
    best_effort: bool,
    captured: &BTreeMap<String, Arc<str>>,
) -> Result<Sources, TypeScriptError> {
    let parsed =
        project_source.and_then(|source| salp_project_config::parse_project_config(source).ok());
    let excluded = salp_workspace::SourceExclusions::new(fs, parsed.as_ref()).await;
    let mut pruned = excluded.ignore().prune_rules();
    pruned.extend([".nuxt", ".output", ".cache", ".pnpm"]);
    let mut paths = fs
        .walk_files_filtered(Utf8Path::new(""), &pruned)
        .await
        .map_err(|e| TypeScriptError::Analysis(e.to_string()))?;
    // Extension authors edit scripts here, alongside Salp's private state.
    // Enter just this subtree, with the same dependency and VCS exclusions.
    let extensions = Utf8Path::new(salp_project_config::extension::EXTENSION_ROOT);
    paths.extend(
        fs.walk_files_filtered(extensions, &pruned)
            .await
            .map_err(|e| TypeScriptError::Analysis(e.to_string()))?,
    );
    let mut scripts = Vec::new();
    let mut data_json = Vec::new();
    for path in paths {
        let name = path.file_name().unwrap_or_default();
        if is_script(path.as_str()) || compiler_json(name) || config == Some(path.as_str()) {
            scripts.push(path);
        } else if name.ends_with(".json") || name.ends_with(".jsonc") {
            data_json.push(path);
        }
    }
    let scripts = included(fs, &excluded, scripts).await;
    let mut files = BTreeMap::new();
    read_into(fs, scripts, captured, best_effort, &mut files).await?;

    // Project sources decide which data JSON and which packages are inputs.
    let mut names = Mentions::default();
    for (path, source) in &files {
        names.scan(path, source);
    }
    // A project without a compiler config still gets the default types.
    if !files.keys().any(|path| compiler_config(basename(path))) {
        names
            .packages
            .insert((Utf8PathBuf::new(), ALL_TYPES.to_owned()));
    }
    // Only a config reached through extends can introduce more inputs.
    // Read each discovered path at most once, even in a cycle.
    if !names.extended.is_empty() {
        data_json.sort_unstable();
        let mut visited = BTreeSet::new();
        while let Some(path) = names.extended.pop_first() {
            if !visited.insert(path.clone()) || files.contains_key(&path) {
                continue;
            }
            let candidate = Utf8PathBuf::from(&path);
            if data_json.binary_search(&candidate).is_err() {
                if path.ends_with(".jsonc") {
                    names.extended.insert(format!("{path}.json"));
                }
                continue;
            }
            if excluded.contains(fs, &candidate).await {
                continue;
            }
            read_into(fs, vec![candidate], captured, best_effort, &mut files).await?;
            if let Some(source) = files.get(&path) {
                names.scan_json(&path, source, true);
            }
        }
    }
    data_json.retain(|path| {
        names.json.contains(path.file_name().unwrap_or_default())
            && !files.contains_key(path.as_str())
    });
    let data_json = included(fs, &excluded, data_json).await;
    read_into(fs, data_json, captured, best_effort, &mut files).await?;

    let mut modules = NodeModules::default();
    let mut loaded = BTreeSet::new();
    let mut pending = std::mem::take(&mut names.packages);
    while !pending.is_empty() {
        let mut roots = Vec::new();
        let mut configs = Vec::new();
        for key in std::mem::take(&mut pending) {
            let suffixes = names.package_configs.remove(&key);
            let (from, name) = key;
            let found = if name == ALL_TYPES {
                modules.all_types(fs, &from).await
            } else {
                let mut found = Vec::new();
                if let Some(root) = modules.resolve(fs, &from, &name).await {
                    if let Some(suffixes) = suffixes {
                        configs.push((root.clone(), suffixes));
                    }
                    found.push(root);
                }
                found.extend(modules.resolve(fs, &from, &types_package(&name)).await);
                found
            };
            for root in found {
                if loaded.insert(root.clone()) {
                    roots.push(root);
                }
            }
        }
        // Owned items: a closure over `&Utf8PathBuf` is not `Send` for every
        // lifetime, which desktop commands require of this future.
        let walked = stream::iter(roots.into_iter().map(|root| async move {
            fs.walk_files_filtered(&root, &["node_modules", ".git", ".pnpm"])
                .await
                .map_err(|error| TypeScriptError::Analysis(format!("{root}: {error}")))
        }))
        .buffered(PACKAGE_WALK_CONCURRENCY)
        .try_collect::<Vec<_>>()
        .await?;
        let mut declarations = Vec::new();
        let mut data = Vec::new();
        for path in walked.into_iter().flatten() {
            let name = path.file_name().unwrap_or_default();
            if is_declaration(path.as_str()) || dependency_json(name) {
                declarations.push(path);
            } else if !configs.is_empty() && (name.ends_with(".json") || name.ends_with(".jsonc")) {
                data.push(path);
            }
        }
        let declarations = included(fs, &excluded, declarations).await;
        let mut wave = BTreeMap::new();
        read_into(fs, declarations, captured, best_effort, &mut wave).await?;
        // A package can name its config in package.json. Only read the
        // resolved path, never a fixture with the same basename.
        if !data.is_empty() {
            let mut extra = BTreeSet::new();
            data.sort_unstable();
            for (root, suffixes) in configs {
                for suffix in suffixes {
                    let path = package_config_path(&wave, root.as_str(), &suffix);
                    if wave.contains_key(&path) {
                        continue;
                    }
                    let mut candidate = Utf8PathBuf::from(&path);
                    if data.binary_search(&candidate).is_err() {
                        candidate = Utf8PathBuf::from(format!("{path}.json"));
                        if data.binary_search(&candidate).is_err() {
                            continue;
                        }
                    }
                    extra.insert(candidate);
                }
            }
            let extra = included(fs, &excluded, extra.into_iter().collect()).await;
            read_into(fs, extra, captured, best_effort, &mut wave).await?;
        }
        let mut mentioned = Mentions::default();
        for (path, source) in &wave {
            if is_script(path) {
                let from = Utf8Path::new(path).parent().unwrap_or(Utf8Path::new(""));
                for (prefix, literal) in string_literals(path, source) {
                    if imports(prefix) {
                        mentioned.mention_package(from, literal);
                    }
                }
            }
        }
        pending = mentioned.packages;
        files.append(&mut wave);
    }
    Ok(Sources {
        files,
        config: config.map(str::to_owned),
    })
}

const PACKAGE_WALK_CONCURRENCY: usize = 16;

/// Drop excluded paths; checking resolves symlinks, so it runs concurrently.
async fn included(
    fs: &(impl ProjectFs + ?Sized),
    excluded: &salp_workspace::SourceExclusions,
    paths: Vec<Utf8PathBuf>,
) -> Vec<Utf8PathBuf> {
    stream::iter(paths)
        .map(|path| async move { (!excluded.contains(fs, &path).await).then_some(path) })
        .buffered(SOURCE_READ_CONCURRENCY)
        .filter_map(std::future::ready)
        .collect()
        .await
}

/// Read `paths` into `files`, sharing text the workspace already captured.
async fn read_into(
    fs: &(impl ProjectFs + ?Sized),
    mut paths: Vec<Utf8PathBuf>,
    captured: &BTreeMap<String, Arc<str>>,
    best_effort: bool,
    files: &mut BTreeMap<String, Arc<str>>,
) -> Result<(), TypeScriptError> {
    paths.retain(|path| {
        if let Some(source) = captured.get(path.as_str()) {
            files.insert(path.to_string(), Arc::clone(source));
            false
        } else {
            true
        }
    });
    let mut reads = stream::iter(paths)
        .map(|path| async move {
            let result = fs.read(&path).await;
            (path, result)
        })
        .buffered(SOURCE_READ_CONCURRENCY);
    while let Some((path, result)) = reads.next().await {
        let source = match result {
            Ok(bytes) => match String::from_utf8(bytes) {
                Ok(source) => source,
                Err(_) if best_effort => continue,
                Err(error) => return Err(TypeScriptError::Analysis(format!("{path}: {error}"))),
            },
            // Deleted since it was listed.
            Err(salp_fs::FsError::NotFound { .. }) => continue,
            Err(_) if best_effort => continue,
            Err(error) => return Err(TypeScriptError::Analysis(format!("{path}: {error}"))),
        };
        files.insert(path.into_string(), source.into());
    }
    Ok(())
}

fn dependency_json(name: &str) -> bool {
    name == "package.json" || compiler_config(name)
}

pub(crate) fn compiler_config(name: &str) -> bool {
    (name.starts_with("tsconfig") || name.starts_with("jsconfig"))
        && (name.ends_with(".json") || name.ends_with(".jsonc"))
}

/// JSON the checker reads without a script importing it: resolution metadata,
/// compiler configuration and the pack manifests that select API versions.
fn compiler_json(name: &str) -> bool {
    dependency_json(name) || name == "manifest.json"
}

/// Whether changing the file at `path` can change [`select_inputs`]' result
/// for an unchanged set of paths. Other files only matter as selected inputs.
pub fn affects_input_selection(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    is_script(path) || compiler_json(name)
}

/// `@types/…` package that may hold a package's declarations.
fn types_package(name: &str) -> String {
    match name.strip_prefix('@') {
        Some(scoped) => format!("@types/{}", scoped.replace('/', "__")),
        None => format!("@types/{name}"),
    }
}

/// Keep the compiler inputs among `candidates`: scripts, compiler JSON and
/// the data JSON that a project script or tsconfig names by basename. Other
/// project JSON neither reaches the checker nor invalidates it when edited.
///
/// Type acquisition plans from the same capture, so the record of declarations
/// an earlier acquisition installed is kept too.
pub fn select_inputs(candidates: &BTreeMap<String, Arc<str>>) -> BTreeMap<String, Arc<str>> {
    let names = candidates
        .iter()
        .flat_map(|(path, source)| json_names(path, source, |path| candidates.get(path)))
        .collect::<BTreeSet<_>>();
    candidates
        .iter()
        .filter(|(path, _)| required(path) || names.contains(basename(path)))
        .map(|(path, source)| (path.clone(), Arc::clone(source)))
        .collect()
}

/// Scripts and compiler files live in the selected map. Keep data JSON by
/// basename so a first or last mention only visits matching candidates.
pub struct InputSelection {
    sources: Arc<Sources>,
    data: std::collections::HashMap<String, BTreeMap<String, Arc<str>>>,
    uses: BTreeMap<String, usize>,
}

impl InputSelection {
    pub fn new(candidates: BTreeMap<String, Arc<str>>) -> Self {
        let mut uses = BTreeMap::new();
        let mut data = std::collections::HashMap::<String, BTreeMap<_, _>>::new();
        let mut files: BTreeMap<_, _> = candidates
            .into_iter()
            .filter_map(|(path, source)| {
                if !required(&path) {
                    data.entry(basename(&path).to_owned())
                        .or_default()
                        .insert(path, source);
                    return None;
                }
                Some((path, source))
            })
            .collect();
        for (path, source) in &files {
            for name in json_names(path, source, |key| {
                files.get(key).or_else(|| data.get(basename(key))?.get(key))
            }) {
                *uses.entry(name).or_default() += 1;
            }
        }
        for name in uses.keys() {
            if let Some(matches) = data.get(name) {
                files.extend(
                    matches
                        .iter()
                        .map(|(path, text)| (path.clone(), Arc::clone(text))),
                );
            }
        }
        Self {
            sources: Arc::new(Sources {
                files,
                config: None,
            }),
            data,
            uses,
        }
    }

    pub fn sources(&self) -> &Arc<Sources> {
        &self.sources
    }

    /// Keep a live checker's snapshot when a journal gap required a full scan.
    pub fn replace(&mut self, mut next: Self) {
        if self.sources == next.sources {
            next.sources = Arc::clone(&self.sources);
        }
        *self = next;
    }

    /// Replace or remove a candidate. Returns whether to rediscover script
    /// and configuration paths. Unselected edits keep the previous snapshot.
    pub fn update(
        &mut self,
        path: &str,
        text: Option<Arc<str>>,
        configs: &BTreeSet<String>,
    ) -> bool {
        let name = basename(path);
        let compiler = compiler_json(name);
        let always = compiler || is_script(path) || path == crate::ACQUIRED_SOURCES_PATH;
        if !always {
            if let Some(text) = &text {
                if let Some(old) = self
                    .data
                    .get_mut(name)
                    .and_then(|files| files.get_mut(path))
                {
                    *old = Arc::clone(text);
                } else {
                    self.data
                        .entry(name.to_owned())
                        .or_default()
                        .insert(path.to_owned(), Arc::clone(text));
                }
            } else if let Some(files) = self.data.get_mut(name) {
                files.remove(path);
                if files.is_empty() {
                    self.data.remove(name);
                }
            }
            if !self.uses.contains_key(name) {
                return false;
            }
        }
        let previous = self.sources.files.get(path);
        match (previous, &text) {
            (None, None) => return false,
            (Some(old), Some(new)) if Arc::ptr_eq(old, new) || old == new => return false,
            _ => {}
        }
        let mut rediscover =
            previous.is_none() || text.is_none() || compiler || configs.contains(path);
        let old_names =
            |path: &str, source: &str| json_names(path, source, |key| self.sources.files.get(key));
        let new_names = |root: &str, source: &str| {
            json_names(root, source, |key| {
                if key == path {
                    text.as_ref()
                } else if required(key) {
                    self.sources.files.get(key)
                } else {
                    self.data.get(basename(key))?.get(key)
                }
            })
        };
        let mut changes = Vec::new();
        if always {
            let old = previous.map(|s| old_names(path, s)).unwrap_or_default();
            let new = text
                .as_ref()
                .map(|s| new_names(path, s))
                .unwrap_or_default();
            if old != new {
                changes.push((old, new));
            }
        }
        if !always
            || (matches!(name, "package.json" | "index.d.ts")
                && path.split('/').any(|part| part == "node_modules"))
        {
            // A selected data file or a package can supply an extended config. Revisit
            // only compiler configs, never scripts or unselected JSON files.
            for (root, source) in &self.sources.files {
                if compiler_config(basename(root)) {
                    let old = old_names(root, source);
                    let new = new_names(root, source);
                    if old != new {
                        changes.push((old, new));
                    }
                }
            }
        }
        for (old, new) in changes {
            for name in old.difference(&new) {
                let count = self.uses.get_mut(name).expect("counted input");
                *count -= 1;
                if *count == 0 {
                    self.uses.remove(name);
                    if let Some(matches) = self.data.get(name) {
                        let files = &mut Arc::make_mut(&mut self.sources).files;
                        for path in matches.keys() {
                            files.remove(path);
                        }
                        rediscover = true;
                    }
                }
            }
            for name in new.difference(&old) {
                let count = self.uses.entry(name.clone()).or_default();
                *count += 1;
                if *count == 1 {
                    if let Some(matches) = self.data.get(name) {
                        Arc::make_mut(&mut self.sources).files.extend(
                            matches
                                .iter()
                                .map(|(path, text)| (path.clone(), Arc::clone(text))),
                        );
                        rediscover = true;
                    }
                }
            }
        }
        let files = &mut Arc::make_mut(&mut self.sources).files;
        if let Some(text) = text {
            files.insert(path.to_owned(), text);
        } else {
            files.remove(path);
        }
        rediscover
    }
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn required(path: &str) -> bool {
    affects_input_selection(path) || path == crate::ACQUIRED_SOURCES_PATH
}

pub(crate) fn package_config_path(
    files: &BTreeMap<String, Arc<str>>,
    root: &str,
    suffix: &str,
) -> String {
    let relative = if suffix.is_empty() {
        files
            .get(&format!("{root}/package.json"))
            .and_then(|text| package_config(text))
            .unwrap_or_else(|| "tsconfig.json".to_owned())
    } else {
        suffix.to_owned()
    };
    salp_fs::normalize_lexical_path(Utf8Path::new(&format!("{root}/{relative}"))).into_string()
}

fn package_config(source: &str) -> Option<String> {
    let package = salp_json::JsonDocument::parse_strict(source, None).ok()?;
    Some(package.root()?.get("tsconfig")?.as_str()?.to_owned())
}

fn package_config_names(source: &str) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    if let Some(path) = package_config(source) {
        let name = basename(&path);
        if name.ends_with(".json") || name.ends_with(".jsonc") {
            names.insert(name.to_owned());
        }
        if !name.ends_with(".json") {
            names.insert(format!("{name}.json"));
        }
    }
    names
}

fn json_names<'a>(
    path: &str,
    source: &str,
    lookup: impl Fn(&str) -> Option<&'a Arc<str>>,
) -> BTreeSet<String> {
    if path.starts_with("node_modules/") || path.contains("/node_modules/") {
        return BTreeSet::new();
    }
    let mut names = Mentions::default();
    if dependency_json(basename(path)) {
        names.scan(path, source);
        let mut visited = BTreeSet::new();
        while let Some(key) = names.extended.pop_first() {
            // Compiler files already contribute their own names independently.
            if !required(&key) && visited.insert(key.clone()) {
                if let Some(text) = lookup(&key) {
                    names.scan_json(&key, text, true);
                } else if key.ends_with(".jsonc") {
                    names.extended.insert(format!("{key}.json"));
                }
            }
        }
        for ((from, package), suffixes) in names.package_configs {
            if !suffixes.contains("") {
                continue;
            }
            let root = crate::typings::package_root_from(from.as_str(), &package, |key| {
                lookup(key).is_some()
            });
            if let Some(metadata) = root.and_then(|root| lookup(&format!("{root}/package.json"))) {
                names.json.extend(package_config_names(metadata));
            }
        }
    } else if is_script(path) && source.contains(".json") {
        // Selection only needs data basenames, never package resolution.
        for (_, literal) in string_literals(path, source) {
            names.mention_json(literal);
        }
    }
    names.json
}

/// Package and JSON names a set of sources mentions: a superset of what the
/// compiler resolves, since names that match nothing installed cost little.
#[derive(Default)]
struct Mentions {
    /// (directory to resolve from, package name).
    packages: BTreeSet<(Utf8PathBuf, String)>,
    /// Package subpaths named by extends, grouped by resolution directory and package.
    package_configs: BTreeMap<(Utf8PathBuf, String), BTreeSet<String>>,
    /// Basenames of mentioned `.json`/`.jsonc` files.
    json: BTreeSet<String>,
    /// Project-relative compiler configs still to scan.
    extended: BTreeSet<String>,
}

impl Mentions {
    fn scan(&mut self, path: &str, source: &str) {
        let from = Utf8Path::new(path).parent().unwrap_or(Utf8Path::new(""));
        let name = path.rsplit('/').next().unwrap_or(path);
        if name.ends_with(".json") || name.ends_with(".jsonc") {
            self.scan_json(path, source, false);
            return;
        }
        // Any literal may name a data file; only module specifiers name packages.
        for (prefix, literal) in string_literals(path, source) {
            if imports(prefix) {
                self.mention(from, literal);
            } else {
                self.mention_json(literal);
            }
        }
    }

    fn mention_json(&mut self, literal: &str) {
        if literal.ends_with(".json") || literal.ends_with(".jsonc") {
            let name = literal.rsplit(['/', '\\']).next().unwrap_or(literal);
            self.json.insert(name.to_owned());
        }
    }

    fn mention(&mut self, from: &Utf8Path, literal: &str) {
        self.mention_json(literal);
        self.mention_package(from, literal);
    }

    fn mention_package(&mut self, from: &Utf8Path, literal: &str) {
        if let Some(package) = package_name(literal) {
            self.packages.insert((from.to_owned(), package));
        }
    }

    /// Dependencies of a `package.json` or manifest, and the packages and
    /// files a tsconfig extends or lists as types.
    fn scan_json(&mut self, path: &str, source: &str, inherited: bool) {
        let from = Utf8Path::new(path).parent().unwrap_or(Utf8Path::new(""));
        let name = basename(path);
        let document = if matches!(name, "package.json" | "manifest.json") {
            salp_json::JsonDocument::parse_strict(source, None)
        } else {
            salp_json::JsonDocument::parse_tolerant(source, None)
        };
        let Ok(document) = document else {
            return;
        };
        let Some(value) = document.root() else {
            return;
        };
        if name == "package.json" {
            for field in [
                "dependencies",
                "devDependencies",
                "peerDependencies",
                "optionalDependencies",
            ] {
                for package in value
                    .get(field)
                    .and_then(salp_json::JsonNode::as_object)
                    .into_iter()
                    .flat_map(|dependencies| dependencies.keys())
                {
                    self.mention(from, package);
                }
            }
        } else if name == "manifest.json" {
            for dependency in value
                .get("dependencies")
                .and_then(salp_json::JsonNode::as_array)
                .into_iter()
                .flatten()
            {
                if let Some(module) = dependency
                    .get("module_name")
                    .and_then(salp_json::JsonNode::as_str)
                {
                    self.mention(from, module);
                }
            }
        } else {
            let options = value.get("compilerOptions");
            let extends = match value
                .get("extends")
                .map(|extends| (extends.as_str(), extends.as_array()))
            {
                Some((Some(extends), _)) => vec![extends],
                Some((_, Some(extends))) => extends
                    .iter()
                    .filter_map(salp_json::JsonNode::as_str)
                    .collect(),
                _ => Vec::new(),
            };
            for extended in extends {
                self.mention(from, extended);
                if let Some(mut path) = local_config_path(from.as_str(), extended) {
                    if !path.ends_with(".json") && !path.ends_with(".jsonc") {
                        path.push_str(".json");
                    }
                    self.mention_json(&path);
                    self.extended.insert(path);
                } else if let Some(package) = package_name(extended) {
                    let suffix = extended[package.len()..].trim_start_matches('/');
                    self.package_configs
                        .entry((from.to_owned(), package))
                        .or_default()
                        .insert(suffix.to_owned());
                }
                // Resolution also tries the literal reference with .json
                // appended, even when it already ends in .jsonc.
                if !extended.ends_with(".json") {
                    self.json.insert(format!("{}.json", basename(extended)));
                }
            }
            // Follow an inherited config for its own extends chain. It is not
            // another compiler entry point that enables default types.
            if inherited {
                return;
            }
            let types = options
                .and_then(|options| options.get("types"))
                .and_then(salp_json::JsonNode::as_array);
            match types {
                Some(types) => {
                    for name in types.iter().filter_map(salp_json::JsonNode::as_str) {
                        self.mention(from, name);
                    }
                }
                // Without `types`, the compiler includes every visible
                // `@types` package.
                None => {
                    self.packages
                        .insert((from.to_owned(), ALL_TYPES.to_owned()));
                }
            }
        }
    }
}

/// Stands for every package under a `node_modules/@types` directory.
const ALL_TYPES: &str = "@types/*";

pub(crate) fn script_type(path: &str) -> oxc::span::SourceType {
    use oxc::span::SourceType;
    SourceType::from_path(path)
        .or_else(|_| SourceType::from_path(path.to_ascii_lowercase()))
        .unwrap_or_else(|_| SourceType::ts())
}

/// Keep the prefix across whitespace, including a line break after "from".
/// An unfinished string still lets the next line start a new import.
fn string_literals<'a>(
    path: &str,
    mut source: &'a str,
) -> impl Iterator<Item = (&'a str, &'a str)> {
    // Only the parser knows whether a slash opens a comment or a regex.
    // Keep ordinary module paths on the direct literal scan.
    let mut skipped = Vec::new();
    if source.contains('/')
        && (source.contains('\\') || source.contains("//") || source.contains("/*"))
    {
        use oxc::{
            allocator::Allocator,
            parser::{config::TokensParserConfig, Kind, Parser},
        };
        let allocator = Allocator::default();
        let kind = script_type(path);
        let parsed = Parser::new(&allocator, source, kind)
            .with_config(TokensParserConfig)
            .parse();
        skipped.extend(
            parsed
                .tokens
                .iter()
                .filter(|token| token.kind() == Kind::RegExp)
                .map(|token| token.span()),
        );
        for comment in &parsed.program.comments {
            let text = &source[comment.span.start as usize..comment.span.end as usize];
            // Both JSDoc import types and triple-slash directives can
            // reference declarations that the compiler needs to read.
            if (comment.is_jsdoc() && text.contains("import"))
                || (text.starts_with("///") && text.contains("<reference"))
            {
                continue;
            }
            skipped.push(comment.span);
        }
        skipped.sort_unstable_by_key(|span| span.start);
    }
    let full = source;
    let mut skipped = skipped.into_iter().peekable();
    std::iter::from_fn(move || 'literal: loop {
        let start = source.find(['"', '\'', '`'])?;
        let offset = full.len() - source.len() + start;
        let mut prefix = &source[..start];
        while let Some(span) = skipped.next_if(|span| span.start as usize <= offset) {
            let end = span.end as usize;
            if end > offset {
                source = &full[end..];
                continue 'literal;
            }
            if end >= full.len() - source.len() {
                prefix = &full[end..offset];
            }
        }
        let quote = source.as_bytes()[start];
        let body = &source[start + 1..];
        let mut escaped = false;
        let end = body.bytes().position(|byte| {
            let stop = byte == b'\n' || (!escaped && byte == quote);
            escaped = !escaped && byte == b'\\';
            stop
        })?;
        source = &body[end + 1..];
        if body.as_bytes()[end] == quote {
            return Some((prefix, &body[..end]));
        }
    })
}

/// Whether a literal after `prefix` is a module specifier: an import, export,
/// `require`, `import()`, module declaration or triple-slash reference.
fn imports(prefix: &str) -> bool {
    let prefix = prefix.trim_end();
    let prefix = prefix.strip_suffix('(').unwrap_or(prefix).trim_end();
    let word = prefix
        .rsplit(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '$' || c == '='))
        .next()
        .unwrap_or_default();
    matches!(
        word,
        "from" | "import" | "require" | "module" | "types=" | "path=" | "lib="
    )
}

/// Installed package names per `node_modules` directory, listed once each.
#[derive(Default)]
struct NodeModules {
    /// `node_modules` (or scope) directory → entry names; `None` when absent.
    listings: BTreeMap<Utf8PathBuf, Option<BTreeSet<String>>>,
}

impl NodeModules {
    async fn names(
        &mut self,
        fs: &(impl ProjectFs + ?Sized),
        directory: Utf8PathBuf,
    ) -> Option<&BTreeSet<String>> {
        if !self.listings.contains_key(&directory) {
            let names = fs.read_dir(&directory).await.ok().map(|entries| {
                entries
                    .into_iter()
                    .map(|entry| entry.name)
                    .collect::<BTreeSet<_>>()
            });
            self.listings
                .insert(directory.clone(), names.filter(|names| !names.is_empty()));
        }
        self.listings.get(&directory)?.as_ref()
    }

    /// Nearest installed root of `name`, searching upward from `from` as Node does.
    async fn resolve(
        &mut self,
        fs: &(impl ProjectFs + ?Sized),
        from: &Utf8Path,
        name: &str,
    ) -> Option<Utf8PathBuf> {
        let (scope, package) = match name.split_once('/') {
            Some((scope, package)) if scope.starts_with('@') => (Some(scope), package),
            Some(_) => return None,
            None => (None, name),
        };
        let mut directory = Some(from);
        while let Some(current) = directory {
            let modules = project_child(current, "node_modules");
            let listing = match scope {
                Some(scope) => project_child(&modules, scope),
                None => modules.clone(),
            };
            if self
                .names(fs, listing)
                .await
                .is_some_and(|names| names.contains(package))
            {
                return Some(match scope {
                    Some(_) => project_child(&modules, name),
                    None => project_child(&modules, package),
                });
            }
            directory = current.parent();
        }
        None
    }

    /// Every `@types` package visible from `from`.
    async fn all_types(
        &mut self,
        fs: &(impl ProjectFs + ?Sized),
        from: &Utf8Path,
    ) -> Vec<Utf8PathBuf> {
        let mut roots = Vec::new();
        let mut directory = Some(from);
        while let Some(current) = directory {
            let types = project_child(current, "node_modules/@types");
            if let Some(names) = self.names(fs, types.clone()).await {
                roots.extend(names.iter().map(|name| project_child(&types, name)));
            }
            directory = current.parent();
        }
        roots
    }
}

/// Desktop commands require `Send` futures; a borrowed closure in a stream
/// adapter can lose that for every lifetime and fail only in the shell crate.
#[cfg(not(target_arch = "wasm32"))]
const _: fn(&dyn ProjectFs, &BTreeMap<String, Arc<str>>) = capture_futures_are_send;

#[cfg(not(target_arch = "wasm32"))]
fn capture_futures_are_send(fs: &dyn ProjectFs, captured: &BTreeMap<String, Arc<str>>) {
    fn send<T: Send>(_: T) {}
    send(load_sources(fs, None));
    send(load_sources_with_captured(fs, None, None, true, captured));
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;

    #[tokio::test]
    async fn selection_jsdoc_keeps_import_types_in_javascript() {
        let path = "node_modules/local-lib/index.d.ts";
        let fs = MemFs::with_files([
            (
                "main.js",
                r#"/** @type {import("local-lib").Widget} */ let item;"#,
            ),
            (path, "export interface Widget {}"),
        ]);
        assert!(load_sources(&fs, None)
            .await
            .unwrap()
            .files
            .contains_key(path));
    }

    #[tokio::test]
    async fn selection_comments_url_inside_a_block_does_not_end_an_import() {
        let path = "node_modules/local-lib/index.d.ts";
        let fs = MemFs::with_files([
            (
                "main.ts",
                "/* https://example.org */ import { x } from\n \"local-lib\";",
            ),
            (path, "export declare const x: number;"),
        ]);
        assert!(load_sources(&fs, None)
            .await
            .unwrap()
            .files
            .contains_key(path));
    }

    #[tokio::test]
    async fn selection_comments_quotes_do_not_hide_the_next_import() {
        let inputs = [
            ("main.ts", r#"/* \" */ import data from "./data.json";"#),
            ("data.json", "{}"),
        ];
        let fs = MemFs::with_files(inputs);
        assert!(load_sources(&fs, None)
            .await
            .unwrap()
            .files
            .contains_key("data.json"));
        let candidates = inputs
            .into_iter()
            .map(|(path, text)| (path.to_owned(), Arc::from(text)))
            .collect();
        assert!(select_inputs(&candidates).contains_key("data.json"));
    }

    #[tokio::test]
    async fn selection_chain_jsonc_fallback_follows_a_second_config() {
        let inputs = [
            ("tsconfig.json", r#"{"extends":"./base.jsonc"}"#),
            ("base.jsonc.json", r#"{"extends":"./next"}"#),
            ("next.json", "{}"),
        ];
        let fs = MemFs::with_files(inputs);
        assert!(load_sources(&fs, None)
            .await
            .unwrap()
            .files
            .contains_key("next.json"));
        let candidates = inputs
            .into_iter()
            .map(|(path, text)| (path.to_owned(), Arc::from(text)))
            .collect();
        assert!(select_inputs(&candidates).contains_key("next.json"));
        assert!(InputSelection::new(candidates)
            .sources()
            .files
            .contains_key("next.json"));
    }

    #[tokio::test]
    async fn selection_followup_quoted_regex_class_does_not_hide_the_next_import() {
        let inputs = [
            (
                "main.ts",
                r#"const r = /\"[^"]+/; import data from "./data.json";"#,
            ),
            ("data.json", "{}"),
        ];
        let fs = MemFs::with_files(inputs);
        assert!(load_sources(&fs, None)
            .await
            .unwrap()
            .files
            .contains_key("data.json"));
        let candidates = inputs
            .into_iter()
            .map(|(path, text)| (path.to_owned(), Arc::from(text)))
            .collect();
        assert!(select_inputs(&candidates).contains_key("data.json"));
    }

    #[tokio::test]
    async fn selection_followup_a_commented_import_ends_at_the_newline() {
        let fs = MemFs::with_files([
            ("main.ts", b"// example import\n\"unused\";".as_slice()),
            ("node_modules/unused/index.d.ts", &[0xff]),
        ]);
        assert!(!load_sources(&fs, None)
            .await
            .unwrap()
            .files
            .contains_key("node_modules/unused/index.d.ts"));
    }

    #[tokio::test]
    async fn selection_followup_local_jsonc_name_can_use_json_fallback() {
        let inputs = [
            ("tsconfig.json", r#"{"extends":"./base.jsonc"}"#),
            ("base.jsonc.json", "{}"),
        ];
        let fs = MemFs::with_files(inputs);
        assert!(load_sources(&fs, None)
            .await
            .unwrap()
            .files
            .contains_key("base.jsonc.json"));
        let candidates = inputs
            .into_iter()
            .map(|(path, text)| (path.to_owned(), Arc::from(text)))
            .collect();
        assert!(select_inputs(&candidates).contains_key("base.jsonc.json"));
        assert!(InputSelection::new(candidates)
            .sources()
            .files
            .contains_key("base.jsonc.json"));
    }

    #[test]
    fn selection_only_uses_a_packages_config_when_extended() {
        let entity = "BP/entities/base.json";
        let config = "node_modules/preset/config/base.json";
        let package = "node_modules/preset/package.json";
        let metadata = r#"{"tsconfig":"./config/base.json"}"#;
        let entries = [
            ("main.ts", "import 'preset';"),
            (package, metadata),
            (config, "{}"),
            (entity, "{}"),
        ];
        let files = entries
            .into_iter()
            .map(|(path, text)| (path.to_owned(), Arc::from(text)))
            .collect();
        assert!(!select_inputs(&files).contains_key(entity));
        let mut live = InputSelection::new(files);
        let configs = BTreeSet::new();
        assert!(!live.update(entity, None, &configs));
        assert!(!live.sources().files.contains_key(config));
        live.update(
            "tsconfig.json",
            Some(Arc::from(r#"{"extends":"preset"}"#)),
            &configs,
        );
        assert!(live.sources().files.contains_key(config));
        live.update(package, None, &configs);
        assert!(!live.sources().files.contains_key(config));
        live.update(package, Some(Arc::from(metadata)), &configs);
        assert!(live.sources().files.contains_key(config));
    }

    #[tokio::test]
    async fn selection_disk_prefers_the_exact_package_config_over_its_fallback() {
        let fs = MemFs::with_files([
            (
                "tsconfig.json",
                br#"{"extends":"preset/base.jsonc"}"#.as_slice(),
            ),
            ("node_modules/preset/package.json", b"{}"),
            ("node_modules/preset/base.jsonc", b"{}"),
            ("node_modules/preset/base.jsonc.json", &[0xff]),
        ]);
        let sources = load_sources(&fs, None).await.unwrap();
        assert!(sources.files.contains_key("node_modules/preset/base.jsonc"));
    }

    #[tokio::test]
    async fn selection_disk_review_ignores_matching_names_outside_the_config_path() {
        for reference in ["preset/base", "preset"] {
            let config = format!(r#"{{"extends":"{reference}"}}"#);
            let fs = MemFs::with_files([
                ("tsconfig.json", config.as_bytes()),
                ("main.ts", b"import 'other';"),
                (
                    "node_modules/preset/package.json",
                    br#"{"tsconfig":"./base.json"}"#,
                ),
                ("node_modules/preset/base.json", b"{}"),
                ("node_modules/preset/fixtures/base.json", &[0xff]),
                ("node_modules/other/fixtures/base.json", &[0xff]),
            ]);
            let sources = load_sources(&fs, None).await.unwrap();
            assert!(sources.files.contains_key("node_modules/preset/base.json"));
        }
    }

    #[tokio::test]
    async fn selection_disk_follows_package_config_and_ignores_unrelated_json() {
        let path = "node_modules/preset/base.json";
        let fs = MemFs::with_files([
            ("tsconfig.json", r#"{"extends":"preset/base"}"#),
            ("node_modules/preset/package.json", "{}"),
            (path, "{}"),
            ("node_modules/preset/unused.json", "{}"),
        ]);
        let sources = load_sources(&fs, None).await.unwrap();
        assert!(sources.files.contains_key(path));
        assert!(!sources
            .files
            .contains_key("node_modules/preset/unused.json"));
    }

    #[tokio::test]
    async fn selection_disk_accepts_trailing_commas_in_extended_configs() {
        let fs = MemFs::with_files([
            ("tsconfig.json", r#"{"extends":"./base",}"#),
            ("base.json", r#"{"extends":"./shared",}"#),
            ("shared.json", "{}"),
        ]);
        let sources = load_sources(&fs, None).await.unwrap();
        assert!(sources.files.contains_key("shared.json"));
    }

    #[tokio::test]
    async fn selection_disk_and_capture_follow_explicit_package_config() {
        let path = "node_modules/preset/config/base.json";
        let entries = [
            ("tsconfig.json", r#"{"extends":"preset"}"#),
            (
                "node_modules/preset/package.json",
                r#"{"tsconfig":"./config/base.json"}"#,
            ),
            (path, "{}"),
            ("node_modules/preset/unused.json", "{}"),
        ];
        let fs = MemFs::with_files(entries);
        let candidates = entries
            .into_iter()
            .map(|(key, value)| (key.to_owned(), Arc::from(value)))
            .collect();
        let direct = load_sources(&fs, None).await.unwrap();
        let selected = select_inputs(&candidates);
        let live = InputSelection::new(candidates);
        for files in [&direct.files, &selected, &live.sources().files] {
            assert!(files.contains_key(path));
            assert!(!files.contains_key("node_modules/preset/unused.json"));
        }
    }

    #[test]
    fn selection_review_package_config_retains_extension_fallback() {
        let path = "node_modules/preset/base.json";
        let candidates = [
            ("tsconfig.json", r#"{"extends":"preset/base"}"#),
            ("node_modules/preset/package.json", "{}"),
            (path, "{}"),
        ]
        .into_iter()
        .map(|(path, text)| (path.to_owned(), Arc::from(text)))
        .collect();
        assert!(select_inputs(&candidates).contains_key(path));
        assert!(InputSelection::new(candidates)
            .sources()
            .files
            .contains_key(path));
    }

    #[tokio::test]
    async fn selection_review_extending_a_base_does_not_restore_default_types() {
        let fs = MemFs::with_files([
            (
                "tsconfig.json",
                br#"{"extends":"./base","compilerOptions":{"types":[]}}"#.as_slice(),
            ),
            ("base.json", b"{}".as_slice()),
            ("node_modules/@types/unrelated/index.d.ts", &[0xff]),
        ]);
        let sources = load_sources(&fs, None).await.unwrap();
        assert!(sources.files.contains_key("base.json"));
        assert!(!sources
            .files
            .contains_key("node_modules/@types/unrelated/index.d.ts"));
    }

    #[tokio::test]
    async fn selection_review_escaped_quotes_in_a_regex_do_not_hide_imports() {
        let inputs = [
            (
                "main.ts",
                r#"const r = /\"(.*?)\"/; import data from "./data.json";"#,
            ),
            ("data.json", "{}"),
        ];
        let fs = MemFs::with_files(inputs);
        assert!(load_sources(&fs, None)
            .await
            .unwrap()
            .files
            .contains_key("data.json"));
        let candidates = inputs
            .into_iter()
            .map(|(path, text)| (path.to_owned(), Arc::from(text)))
            .collect();
        assert!(select_inputs(&candidates).contains_key("data.json"));
    }

    #[tokio::test]
    async fn selection_regression_follows_extended_configs_with_ordinary_names() {
        let inputs = [
            ("tsconfig.json", r#"{"extends":"./configs/base.json"}"#),
            ("configs/base.json", r#"{"extends":"./shared.json"}"#),
            (
                "configs/shared.json",
                r#"{"compilerOptions":{"strict":true}}"#,
            ),
            (
                "configs/next.json",
                r#"{"compilerOptions":{"strict":false}}"#,
            ),
        ];
        let fs = MemFs::with_files(inputs);
        let sources = load_sources(&fs, None).await.unwrap();
        let candidates = inputs
            .into_iter()
            .map(|(path, text)| (path.to_owned(), Arc::from(text)))
            .collect();
        let direct = select_inputs(&candidates);
        assert!(direct.contains_key("configs/shared.json"));
        assert!(!direct.contains_key("configs/next.json"));
        let mut selected = InputSelection::new(candidates);
        for snapshot in [&sources, selected.sources().as_ref()] {
            assert!(snapshot.files.contains_key("configs/shared.json"));
            assert!(!snapshot.files.contains_key("configs/next.json"));
        }
        let configs = crate::configuration_paths(selected.sources());
        assert!(selected.update(
            "configs/base.json",
            Some(Arc::from(r#"{"extends":"./next.json"}"#)),
            &configs
        ));
        assert!(selected.sources().files.contains_key("configs/next.json"));
        assert!(!selected.sources().files.contains_key("configs/shared.json"));

        let configs = crate::configuration_paths(selected.sources());
        assert!(selected.update("configs/next.json", None, &configs));
        let configs = crate::configuration_paths(selected.sources());
        assert!(selected.update(
            "configs/next.json",
            Some(Arc::from(r#"{"extends":["./base", "./shared"]}"#)),
            &configs
        ));
        assert!(selected.sources().files.contains_key("configs/shared.json"));
        assert!(selected.update("tsconfig.json", None, &configs));
        assert!(selected.sources().files.is_empty());
    }

    #[tokio::test]
    async fn selection_regression_import_after_line_break_keeps_local_declarations() {
        let declaration = "node_modules/local-lib/index.d.ts";
        let fs = MemFs::with_files([
            ("main.ts", "import { x } from\n  'local-lib';"),
            (declaration, "export const x: number;"),
        ]);
        assert!(load_sources(&fs, None)
            .await
            .unwrap()
            .files
            .contains_key(declaration));
    }

    #[tokio::test]
    async fn selection_regression_escaped_delimiter_does_not_consume_json_import() {
        let inputs = [
            (
                "main.ts",
                r#"const q = "a\"b"; import data from "./data.json";"#,
            ),
            ("data.json", "{}"),
        ];
        let fs = MemFs::with_files(inputs);
        let sources = load_sources(&fs, None).await.unwrap();
        let candidates = inputs
            .into_iter()
            .map(|(path, text)| (path.to_owned(), Arc::from(text)))
            .collect();
        assert!(sources.files.contains_key("data.json"));
        assert!(select_inputs(&candidates).contains_key("data.json"));
    }

    #[tokio::test]
    async fn selection_regression_binary_prefixed_files_are_not_configs() {
        let fs = MemFs::with_files([
            ("BP/main.ts", b"export {}".to_vec()),
            ("tsconfig-logo.png", vec![0x89, 0x50, 0x4e, 0x47]),
        ]);
        let sources = load_sources(&fs, None).await.unwrap();
        assert!(!sources.files.contains_key("tsconfig-logo.png"));
    }

    #[tokio::test]
    async fn selection_regression_installed_declarations_respect_physical_exclusions() {
        struct Linked(MemFs);
        impl ProjectFs for Linked {
            salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir, metadata);
            fn canonicalize<'a>(
                &'a self,
                path: &'a Utf8Path,
            ) -> salp_fs::FsFuture<'a, Utf8PathBuf> {
                Box::pin(async move {
                    Ok(path
                        .as_str()
                        .replace("node_modules/pkg/", "generated/pkg/")
                        .into())
                })
            }
        }
        let path = "node_modules/pkg/index.d.ts";
        let fs = Linked(MemFs::with_files([
            (
                "config.json",
                r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"dev":{"target":"generated"}}}}"#,
            ),
            ("BP/main.ts", "import 'pkg'; import 'kept';"),
            (path, "export const x: number;"),
            ("node_modules/kept/index.d.ts", "export const y: number;"),
        ]));
        let sources = load_sources(&fs, None).await.unwrap();
        assert!(sources.files.contains_key("node_modules/kept/index.d.ts"));
        assert!(!sources.files.contains_key(path));
    }

    #[tokio::test]
    async fn selection_regression_package_name_rules_do_not_cover_subpaths() {
        let path = "node_modules/widget/feature+extra.d.ts";
        let fs = MemFs::with_files([
            ("main.ts", "import type { X } from 'widget/feature+extra';"),
            ("node_modules/widget/package.json", r#"{"name":"widget"}"#),
            (path, "export type X=number;"),
        ]);
        let sources = load_sources(&fs, None).await.unwrap();
        assert!(sources.files.contains_key(path));
        assert!(sources
            .files
            .contains_key("node_modules/widget/package.json"));
    }

    #[tokio::test]
    async fn captured_candidates_share_text_and_still_discover_other_sources() {
        // Invalid disk bytes prove selected captured files are never reread.
        let fs = MemFs::with_files([
            ("config.json", b"{}".to_vec()),
            ("BP/entity.json", vec![0xff]),
            (
                "scripts/main.ts",
                b"import entity from '../BP/entity.json';\nexport { value } from 'example';"
                    .to_vec(),
            ),
            (
                "node_modules/example/index.d.ts",
                b"export const value: number;".to_vec(),
            ),
        ]);
        let source: Arc<str> = "{}".into();
        let captured = BTreeMap::from([
            ("BP/entity.json".into(), Arc::clone(&source)),
            ("unselected.png".into(), "not a script source".into()),
        ]);
        let result = load_sources_with_captured(&fs, None, Some("{}"), false, &captured)
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&result.files["BP/entity.json"], &source));
        assert!(result.files.contains_key("scripts/main.ts"));
        assert!(result.files.contains_key("node_modules/example/index.d.ts"));
        assert!(!result.files.contains_key("unselected.png"));
        // The existing standalone entry point continues to read its own sources.
        assert!(load_sources_with_config(&fs, None, Some("{}"), false)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn excludes_all_output_targets_and_caches_but_captures_dependency_declarations() {
        let fs = MemFs::with_files([
            ("config.json", br#"{ "name":"check", "packs":{"behaviorPack":"BP"}, "salp":{"profiles":{"dev":{"target":"./generated/dev"},"release":{"target":{"behaviorPack":"generated/release/bp","resourcePack":"generated/release/rp"}}}} }"#.to_vec()),
            ("BP/scripts/main.ts", b"import { world } from '@minecraft/server';\nimport settings from './settings.json';".to_vec()),
            ("tsconfig.json", br#"{"extends":["./configs/base.json","@tsconfig/strictest/tsconfig.json"]}"#.to_vec()),
            ("configs/base.json", br#"{"compilerOptions":{"strict":true}}"#.to_vec()),
            ("BP/scripts/settings.json", br#"{"value":1}"#.to_vec()),
            ("BP/scripts/target/salp/main.ts", b"export {};".to_vec()),
            ("salp/extensions/hello/loaders/hello.ts", b"export {};".to_vec()),
            ("salp/.local/generated.ts", vec![0xff]),
            ("generated/dev/main.js", b"const generated = 'skip';".to_vec()),
            ("generated/release/bp/main.ts", b"const generated = 'skip';".to_vec()),
            ("generated/release/rp/main.js", b"const generated = 'skip';".to_vec()),
            ("salp/.local/cache/old.ts", b"const cache = 'skip';".to_vec()),
            ("salp/.local/cache.ts", b"const cache = 'skip';".to_vec()),
            ("node_modules/@minecraft/server/index.d.ts", b"export const world: unknown;".to_vec()),
            ("node_modules/@minecraft/server/package.json", br#"{"types":"index.d.ts"}"#.to_vec()),
            ("node_modules/example/implementation.js", b"throw new Error('must not load');".to_vec()),
            ("node_modules/@tsconfig/strictest/tsconfig.json", br#"{"compilerOptions":{}}"#.to_vec()),
            ("node_modules/typescript/lib/de/diagnosticMessages.generated.json", b"{}".to_vec()),
        ]);
        let sources = load_sources(&fs, None).await.unwrap();
        assert!(sources.files.contains_key("BP/scripts/main.ts"));
        assert!(sources.files.contains_key("BP/scripts/target/salp/main.ts"));
        assert!(sources
            .files
            .contains_key("salp/extensions/hello/loaders/hello.ts"));
        assert!(sources.files.contains_key("configs/base.json"));
        assert!(sources.files.contains_key("BP/scripts/settings.json"));
        assert!(sources
            .files
            .contains_key("node_modules/@minecraft/server/index.d.ts"));
        assert!(sources
            .files
            .contains_key("node_modules/@minecraft/server/package.json"));
        assert!(sources
            .files
            .keys()
            .all(|path| !path.starts_with("generated/") && !path.starts_with("salp/.local/")));
        assert!(!sources
            .files
            .contains_key("node_modules/example/implementation.js"));
        assert!(sources
            .files
            .contains_key("node_modules/@tsconfig/strictest/tsconfig.json"));
        assert!(!sources
            .files
            .contains_key("node_modules/typescript/lib/de/diagnosticMessages.generated.json"));
    }

    #[tokio::test]
    async fn excludes_dash_builds_and_gitignored_outputs_but_keeps_ignored_dependencies() {
        let fs = MemFs::with_files([
            (
                "config.json",
                r#"{"name":"dash","packs":{"behaviorPack":"BP"},"compiler":{"plugins":[]}}"#,
            ),
            (".gitignore", "node_modules\nout/\n"),
            (
                "BP/scripts/main.ts",
                "import { world } from '@minecraft/server';",
            ),
            ("builds/dist/demo BP/entities/generated.json", "{}"),
            (
                "builds/dev/demo BP/scripts/main.js",
                "const generated = 'skip';",
            ),
            ("out/generated.json", "{}"),
            (
                "node_modules/@minecraft/server/index.d.ts",
                "export const world: unknown;",
            ),
        ]);
        let config = fs
            .read_to_string(Utf8Path::new("config.json"))
            .await
            .unwrap();
        let sources = load_sources_with_config(&fs, None, Some(&config), false)
            .await
            .unwrap();
        assert!(sources.files.contains_key("BP/scripts/main.ts"));
        assert!(sources
            .files
            .contains_key("node_modules/@minecraft/server/index.d.ts"));
        assert!(sources
            .files
            .keys()
            .all(|path| !path.starts_with("builds/") && !path.starts_with("out/")));
    }

    #[tokio::test]
    async fn reads_only_mentioned_packages_and_json() {
        let fs = MemFs::with_files([
            ("config.json", "{}"),
            (
                "package.json",
                r#"{"dependencies":{"@minecraft/server":"2.0.0"}}"#,
            ),
            ("tsconfig.json", r#"{"compilerOptions":{"types":[]}}"#),
            (
                "BP/manifest.json",
                r#"{"dependencies":[{"module_name":"@minecraft/server-ui"}]}"#,
            ),
            ("BP/scripts/main.ts", "import data from './data.json';"),
            ("BP/scripts/data.json", "{}"),
            ("BP/entities/zombie.json", "{}"),
            (
                "node_modules/@minecraft/server/index.d.ts",
                "/// <reference types=\"common\" />\nimport '@minecraft/common';",
            ),
            ("node_modules/@minecraft/common/index.d.ts", "export {};"),
            ("node_modules/@types/common/index.d.ts", "export {};"),
            ("node_modules/@minecraft/server-ui/index.d.ts", "export {};"),
            ("node_modules/@types/unused/index.d.ts", "export {};"),
            ("node_modules/unused/index.d.ts", "export {};"),
            ("node_modules/unused/package.json", "{}"),
        ]);
        let files = load_sources(&fs, None).await.unwrap().files;
        for path in [
            "BP/manifest.json",
            "BP/scripts/data.json",
            "node_modules/@minecraft/server/index.d.ts",
            "node_modules/@minecraft/common/index.d.ts",
            "node_modules/@types/common/index.d.ts",
            "node_modules/@minecraft/server-ui/index.d.ts",
        ] {
            assert!(files.contains_key(path), "{path}");
        }
        for path in [
            "BP/entities/zombie.json",
            "node_modules/@types/unused/index.d.ts",
            "node_modules/unused/index.d.ts",
            "node_modules/unused/package.json",
        ] {
            assert!(!files.contains_key(path), "{path}");
        }
    }

    #[test]
    fn selection_uses_project_literals_and_configuration_basenames() {
        let files = BTreeMap::from([
            (
                "src/main.ts".into(),
                Arc::from("import './table.json'; load('data/info.jsonc');"),
            ),
            (
                "tsconfig.json".into(),
                Arc::from(r#"{"extends":"./shared/base"}"#),
            ),
            (
                "node_modules/lib/index.d.ts".into(),
                Arc::from("import './ignored.json';"),
            ),
            ("a/table.json".into(), Arc::from("{}")),
            ("b/table.json".into(), Arc::from("{}")),
            ("data/info.jsonc".into(), Arc::from("{}")),
            ("shared/base.json".into(), Arc::from("{}")),
            ("ignored.json".into(), Arc::from("{}")),
        ]);
        let selected = select_inputs(&files);
        assert_eq!(selected.len(), files.len() - 1);
        assert!(!selected.contains_key("ignored.json"));
    }

    #[test]
    fn removing_the_last_reference_and_its_file_together_drops_both() {
        let candidates = BTreeMap::from([
            (
                "main.ts".to_owned(),
                Arc::from("load('a/data.json'); load('b/data.json');"),
            ),
            ("a/data.json".to_owned(), Arc::from("{}")),
            ("b/data.json".to_owned(), Arc::from("{}")),
        ]);
        let mut selection = InputSelection::new(candidates.clone());
        assert_eq!(selection.sources().files, candidates);
        assert!(selection.update("main.ts", None, &BTreeSet::new()));
        assert!(!selection.update("a/data.json", None, &BTreeSet::new()));
        assert!(selection.sources().files.is_empty());
    }

    #[test]
    fn module_specifiers_name_packages_and_other_literals_only_json() {
        let mut names = Mentions::default();
        names.scan(
            "main.ts",
            r#"import a from "a"; export * from 'b/sub'; const c = require("c");
const d = await import('@d/e/f');
/// <reference types="g" />
declare module "h" {}
const text = "not-a-package"; load('data/table.json');"#,
        );
        let packages = names
            .packages
            .iter()
            .map(|(_, name)| name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(packages, ["@d/e", "a", "b", "c", "g", "h"]);
        assert!(names.json.contains("table.json"));
    }

    #[tokio::test]
    async fn invalid_parent_targets_do_not_hide_authored_sources() {
        let fs = MemFs::with_files([
            (
                "config.json",
                r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"target":"../BP"}}}}"#,
            ),
            ("BP/scripts/main.ts", "export const value = 1;"),
        ]);
        assert!(load_sources(&fs, None)
            .await
            .unwrap()
            .files
            .contains_key("BP/scripts/main.ts"));
    }
}

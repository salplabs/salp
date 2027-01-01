use super::*;

/// Root directory for `pack_type`. An unset root uses the vendored pack default.
pub fn pack_root(roots: &PackRoots, pack_type: &str) -> String {
    let configured = match pack_type {
        "behaviorPack" => roots.behavior_pack.as_deref(),
        "resourcePack" => roots.resource_pack.as_deref(),
        "skinPack" => roots.skin_pack.as_deref(),
        "worldTemplate" => roots.world_template.as_deref(),
        _ => None,
    };
    match configured {
        Some(root) => root.trim_matches('/').to_owned(),
        None => salp_bedrock_data::default_pack_path(pack_type)
            .ok()
            .flatten()
            .unwrap_or_default()
            .to_owned(),
    }
}

/// Pack root that bounds a pack-typed query. Resource pack scope stays on the
/// resource pack root (default `RP`): gameplay strings resolve there in game,
/// while behavior-pack `.lang` files only cover that pack's manifest text.
pub fn query_pack_directory(roots: &PackRoots, scope: QueryScope) -> Option<String> {
    scope
        .pack_type()
        .map(|pack_type| pack_root(roots, pack_type))
}

pub(super) fn is_project(value: &QueryScope) -> bool {
    *value == QueryScope::Project
}

/// The `texts` directory beside `file`. `BP/manifest.json` yields `BP/texts`.
pub fn pack_texts_directory(file: &str) -> String {
    let file = file.replace('\\', "/");
    let file = file.trim_end_matches('/');
    match file.rsplit_once('/') {
        Some((parent, _)) if !parent.is_empty() => format!("{parent}/texts"),
        _ => "texts".into(),
    }
}

/// `path` is `directory` or a file inside it, on a path-segment boundary.
pub fn path_in_directory(path: &str, directory: &str) -> bool {
    let normalized;
    let path = if path.contains('\\') {
        normalized = path.replace('\\', "/");
        normalized.as_str()
    } else {
        path
    };
    let directory = directory.trim_matches('/');
    directory.is_empty()
        || path == directory
        || path
            .strip_prefix(directory)
            .is_some_and(|tail| tail.starts_with('/'))
}

/// Project path for a path-backed `x-salp-reference` value, when it names a
/// known file (or a fallback extension when none of the candidates exist).
pub fn resolve_reference_path_files(
    spec: &ReferencePath,
    value: &str,
    roots: &PackRoots,
    files: &BTreeSet<String>,
) -> Option<String> {
    resolve_reference_in_roots(spec, value, roots, files).or_else(|| {
        // Unscoped completion includes default roots too. Try them only
        // after every spelling and alias under the original pack roots.
        let defaults = PackRoots::default();
        if spec.pack.is_none() && roots != &defaults {
            resolve_reference_in_roots(spec, value, &defaults, files)
        } else {
            None
        }
    })
}

fn resolve_reference_in_roots(
    spec: &ReferencePath,
    value: &str,
    roots: &PackRoots,
    files: &BTreeSet<String>,
) -> Option<String> {
    if spec.output == FileOutput::StructureIdentifier {
        // Structure completions also offer a namespace and a short form
        // for the default namespace.
        let quoted = salp_json::decode_string_literal(value);
        let value = quoted.as_deref().unwrap_or(value);
        let alias;
        let (first, second) = match value.split_once(':') {
            Some((namespace, name)) if namespace.is_empty() || name.is_empty() => return None,
            Some((namespace, name)) => {
                alias = format!("{namespace}/{name}");
                let short = namespace == "mystructure" && !name.contains(['/', '\\']);
                (alias.as_str(), short.then_some(name))
            }
            None => {
                alias = format!("mystructure/{value}");
                (value, Some(alias.as_str()))
            }
        };
        // A suffix can be part of the name. Check all aliases using the
        // spelling offered by completion before trying the other spelling.
        let resolve = |spelling| {
            let lookup = |name| resolve_pack_file(spec, name, roots, files, spelling);
            lookup(first).or_else(|| second.and_then(lookup))
        };
        if spec
            .extensions
            .iter()
            .any(|extension| strip_suffix_ignore_case(value.trim(), extension).is_some())
        {
            return if spec.strip_extension {
                resolve(Spelling::Stem).or_else(|| resolve(Spelling::Exact))
            } else {
                resolve(Spelling::Exact).or_else(|| resolve(Spelling::Stem))
            };
        }
        return resolve(Spelling::Stem);
    }
    resolve_pack_file(spec, value, roots, files, Spelling::Auto)
}

#[derive(Clone, Copy)]
enum Spelling {
    Auto,
    Exact,
    Stem,
}

fn resolve_pack_file(
    spec: &ReferencePath,
    value: &str,
    roots: &PackRoots,
    files: &BTreeSet<String>,
    spelling: Spelling,
) -> Option<String> {
    let relative = authored_path_relative(spec, value)?;
    for pack in spec.pack_types() {
        // Prefer configured pack roots; fall back to BP/RP/… like file completion.
        let resolved = roots.resolve(pack, &relative).unwrap_or_else(|| {
            let root = pack_root(roots, pack);
            if root.is_empty() {
                relative.clone()
            } else {
                format!("{root}/{relative}")
            }
        });
        if spec.extensions.is_empty() {
            if files.contains(&resolved) {
                return Some(resolved);
            }
            continue;
        }
        if matches!(spelling, Spelling::Exact) {
            if let Some(file) = built_file_source(&resolved, &relative, files) {
                return Some(file);
            }
            continue;
        }
        let dotted = matches!(spelling, Spelling::Auto)
            && resolved
                .rsplit('/')
                .next()
                .is_some_and(|name| name.contains('.'));
        if dotted {
            if let Some(file) = built_file_source(&resolved, &relative, files) {
                return Some(file);
            }
        }
        for extension in &spec.extensions {
            let candidate = format!("{resolved}{extension}");
            let relative = format!("{relative}{extension}");
            if let Some(file) = built_file_source(&candidate, &relative, files) {
                return Some(file);
            }
        }
        // A missing fallback must not turn a stem into an exact filename.
        if dotted || (matches!(spelling, Spelling::Stem) && spec.fallback.is_none()) {
            continue;
        }
        let fallback = spec.fallback.as_deref().unwrap_or("");
        let candidate = format!("{resolved}{fallback}");
        if files.contains(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// The project file a build writes as `path`, which is `relative` in its pack:
/// the file itself, its `.jsonc` or YAML source, or the same in a subpack.
fn built_file_source(path: &str, relative: &str, files: &BTreeSet<String>) -> Option<String> {
    let authored = |path: &str| {
        if files.contains(path) {
            return Some(path.to_owned());
        }
        // The extension may be in another case (`goblin.PNG`).
        let (stem, extension) = path.rsplit_once('.')?;
        let dotted = format!("{stem}.");
        let recased = files
            .range(dotted.clone()..)
            .map_while(|file| Some((file, file.strip_prefix(&dotted)?)))
            .find(|(_, held)| held.eq_ignore_ascii_case(extension));
        if let Some((file, _)) = recased {
            return Some(file.clone());
        }
        let stem = path.strip_suffix(".json")?;
        let commented = format!("{stem}.jsonc");
        if files.contains(&commented) {
            return Some(commented);
        }
        let yaml = stem.rsplit_once('.').is_some_and(|(_, end)| is_yaml(end));
        (yaml && files.contains(stem)).then(|| stem.to_owned())
    };
    authored(path).or_else(|| {
        let root = path.strip_suffix(relative)?;
        let subpacks = format!("{root}subpacks/");
        let mut previous = "";
        files
            .range(subpacks.clone()..)
            .map_while(|file| file.strip_prefix(&subpacks))
            .filter_map(|file| file.split_once('/').map(|(name, _)| name))
            .filter(|name| std::mem::replace(&mut previous, name) != *name)
            .find_map(|name| authored(&format!("{subpacks}{name}/{relative}")))
    })
}

/// Pack-relative path for an authored path-reference value.
pub fn authored_path_relative(spec: &ReferencePath, value: &str) -> Option<String> {
    let relative = value.trim().replace('\\', "/");
    let relative = relative.trim_start_matches('/');
    if relative.is_empty() || relative.split('/').any(|part| part == "..") {
        return None;
    }
    let directory = spec.directory.trim_matches('/');
    Some(match spec.output {
        // Value is relative to `directory` (function names, property keys, …).
        FileOutput::Relative
        | FileOutput::Name
        | FileOutput::StructureIdentifier
        | FileOutput::Properties => {
            if directory.is_empty() {
                relative.to_owned()
            } else {
                format!("{directory}/{relative}")
            }
        }
        // Value already includes the directory (`loot_tables/…`, `textures/…`).
        FileOutput::PackRelative => relative.to_owned(),
    })
}

impl ReferencePath {
    pub(super) fn matches_document_file(&self, path: &str) -> bool {
        path_in_directory(path, &self.directory)
            && (self.extensions.is_empty()
                || self
                    .extensions
                    .iter()
                    .any(|extension| path.ends_with(extension)))
    }

    /// File completion source that lists the same values this path reference
    /// accepts, so path refs complete without a parallel `x-salp-completion`.
    pub(super) fn files_completion_source(&self) -> CompletionSource {
        CompletionSource::Files {
            pack: self.pack.clone(),
            directory: self.directory.clone(),
            extensions: self
                .extensions
                .iter()
                .map(|extension| extension.trim_start_matches('.').to_owned())
                .collect(),
            strip_extension: self.strip_extension,
            output: self.output,
        }
    }

    pub fn pack_types(&self) -> &[&str] {
        match self.pack.as_deref() {
            Some("behaviorPack") => &["behaviorPack"],
            Some("resourcePack") => &["resourcePack"],
            Some("skinPack") => &["skinPack"],
            Some("worldTemplate") => &["worldTemplate"],
            _ => &["behaviorPack", "resourcePack", "skinPack", "worldTemplate"],
        }
    }
}

/// Project-relative form of `active`. Open documents use absolute paths while
/// lightning entries stay project-relative, so the longest matching project
/// file or pack root wins. `files` are normalized project-relative paths, as
/// a project inventory holds them.
pub fn relative_project_path(active: &str, files: &BTreeSet<String>, roots: &PackRoots) -> String {
    let active = active.replace('\\', "/");
    let active = active.trim_end_matches('/');
    let mut best: Option<String> = None;
    let consider = |best: &mut Option<String>, candidate: String| {
        if candidate.is_empty() {
            return;
        }
        if best
            .as_ref()
            .is_none_or(|current| candidate.len() > current.len())
        {
            *best = Some(candidate);
        }
    };
    // The longest project file `active` ends with at a `/`: look its
    // suffixes up, longest first, instead of scanning every file.
    let trimmed = active.trim_start_matches('/');
    let file = std::iter::once(trimmed)
        .chain(
            trimmed
                .match_indices('/')
                .map(|(index, _)| &trimmed[index + 1..]),
        )
        .find(|suffix| !suffix.is_empty() && files.contains(*suffix));
    if let Some(file) = file {
        consider(&mut best, file.to_owned());
    }
    for root in [
        roots.behavior_pack.as_deref(),
        roots.resource_pack.as_deref(),
        roots.skin_pack.as_deref(),
        roots.world_template.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        let root = root.replace('\\', "/");
        let root = root.trim_matches('/');
        if root.is_empty() {
            continue;
        }
        if let Some(index) = directory_span(active, root) {
            consider(
                &mut best,
                active[index..].trim_start_matches('/').to_owned(),
            );
        }
    }
    best.unwrap_or_else(|| active.trim_start_matches('/').to_owned())
}

/// Byte index where `root` begins as a whole directory inside `path`.
fn directory_span(path: &str, root: &str) -> Option<usize> {
    if path == root || path.trim_start_matches('/') == root {
        return Some(path.len() - root.len());
    }
    let needle = format!("/{root}/");
    if let Some(index) = path.rfind(&needle) {
        return Some(index + 1);
    }
    let suffix = format!("/{root}");
    if path.ends_with(&suffix) {
        return Some(path.len() - root.len());
    }
    path.starts_with(&format!("{root}/")).then_some(0)
}

use std::collections::BTreeSet;

use oxc::{
    allocator::Allocator,
    ast::ast::*,
    ast_visit::{walk, Visit},
    parser::{ParseOptions, Parser},
};
use salp_fs::layout::types_path;
use salp_json::{JsonDocument, JsonNode};

use crate::Sources;

/// The module of Salp's own build API.
const BUILD_MODULE: &str = "@salplabs/build";

#[derive(Clone, Debug)]
pub(super) struct Request {
    pub name: String,
    pub selector: String,
    pub mount: String,
    pub from: String,
    pub manifest: bool,
    pub optional: bool,
    pub fallback: bool,
}

pub(super) fn valid_name(name: &str) -> bool {
    let parts = name.split('/').collect::<Vec<_>>();
    let valid = |part: &str| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.~".contains(&c))
    };
    match parts.as_slice() {
        [one] => !one.starts_with('@') && valid(one),
        [scope, package] => scope.strip_prefix('@').is_some_and(valid) && valid(package),
        _ => false,
    }
}

pub(crate) fn package_name(specifier: &str) -> Option<String> {
    if specifier.starts_with(['.', '/', '#']) || specifier.contains(':') {
        return None;
    }
    let mut parts = specifier.split('/');
    let first = parts.next()?;
    let name = if first.starts_with('@') {
        format!("{first}/{}", parts.next()?)
    } else {
        first.to_owned()
    };
    valid_name(&name).then_some(name)
}

#[derive(Default)]
struct Imports(BTreeSet<String>, BTreeSet<String>);
impl Imports {
    fn add_literal(&mut self, literal: &StringLiteral<'_>) {
        if let Some(value) = literal.value.as_str() {
            self.add(value);
        }
    }

    fn add(&mut self, value: &str) {
        self.1.insert(value.to_owned());
        let builtin = value.strip_prefix("node:").is_some()
            || matches!(
                value.split('/').next().unwrap_or(value),
                "assert"
                    | "async_hooks"
                    | "inspector"
                    | "buffer"
                    | "child_process"
                    | "cluster"
                    | "console"
                    | "constants"
                    | "crypto"
                    | "dgram"
                    | "diagnostics_channel"
                    | "dns"
                    | "domain"
                    | "events"
                    | "fs"
                    | "http"
                    | "http2"
                    | "https"
                    | "module"
                    | "net"
                    | "os"
                    | "path"
                    | "perf_hooks"
                    | "process"
                    | "punycode"
                    | "querystring"
                    | "readline"
                    | "repl"
                    | "stream"
                    | "string_decoder"
                    | "sys"
                    | "timers"
                    | "tls"
                    | "trace_events"
                    | "tty"
                    | "url"
                    | "util"
                    | "v8"
                    | "vm"
                    | "wasi"
                    | "worker_threads"
                    | "zlib"
            );
        if builtin {
            self.0.insert("@types/node".to_owned());
            return;
        }
        if package_name(value).is_some() {
            self.0.insert(value.to_owned());
        }
    }
}
impl<'a> Visit<'a> for Imports {
    fn visit_import_declaration(&mut self, item: &ImportDeclaration<'a>) {
        self.add_literal(&item.source);
        walk::walk_import_declaration(self, item);
    }
    fn visit_export_from_declaration(&mut self, item: &ExportFromDeclaration<'a>) {
        self.add_literal(&item.source);
        walk::walk_export_from_declaration(self, item);
    }
    fn visit_export_all_declaration(&mut self, item: &ExportAllDeclaration<'a>) {
        self.add_literal(&item.source);
        walk::walk_export_all_declaration(self, item);
    }
    fn visit_import_expression(&mut self, item: &ImportExpression<'a>) {
        if let Expression::StringLiteral(source) = &item.source {
            self.add_literal(source);
        }
        walk::walk_import_expression(self, item);
    }
    fn visit_ts_import_type(&mut self, item: &TSImportType<'a>) {
        self.add_literal(&item.source);
        walk::walk_ts_import_type(self, item);
    }
    fn visit_ts_external_module_reference(&mut self, item: &TSExternalModuleReference<'a>) {
        self.add_literal(&item.expression);
        walk::walk_ts_external_module_reference(self, item);
    }
    fn visit_call_expression(&mut self, item: &CallExpression<'a>) {
        if matches!(&item.callee, Expression::Identifier(identifier) if identifier.name == "require")
        {
            if let Some(Argument::StringLiteral(source)) = item.arguments.first() {
                self.add_literal(source);
            }
        }
        walk::walk_call_expression(self, item);
    }
}

/// Module specifiers a source demands, and the ambient `declare module` names
/// it provides when it is a global script rather than a module.
#[derive(Default, Hash, PartialEq, Eq)]
pub(super) struct Inputs {
    pub imports: BTreeSet<String>,
    pub ambient: BTreeSet<String>,
    pub specifiers: BTreeSet<String>,
}

pub(super) fn imports(path: &str, text: &str) -> BTreeSet<String> {
    inputs(path, text).imports
}

pub(super) fn inputs(path: &str, text: &str) -> Inputs {
    let allocator = Allocator::default();
    let source_type = crate::sources::script_type(path);
    let parsed = Parser::new(&allocator, text, source_type)
        .with_options(ParseOptions {
            build_module_record: true,
            ..ParseOptions::default()
        })
        .parse();
    let mut imports = Imports::default();
    // Oxc discards the AST after an unrecoverable syntax error, including a
    // trailing member access while typing. Its module record retains import
    // declarations parsed before the error and excludes comments and strings.
    let module_record = parsed
        .module_record
        .as_ref()
        .expect("parser was asked to build a module record");
    for specifier in module_record.requested_modules.keys() {
        imports.add(specifier.as_str());
    }
    imports.visit_program(&parsed.program);
    // Inside a module, `declare module` augments the real package instead.
    let ambient = if module_record.has_module_syntax {
        BTreeSet::new()
    } else {
        parsed
            .program
            .body
            .iter()
            .filter_map(|statement| match statement {
                Statement::TSExternalModuleDeclaration(module) => {
                    module.id.value.as_str().map(str::to_owned)
                }
                _ => None,
            })
            .collect()
    };
    for comment in &parsed.program.comments {
        let line = &text[comment.span.start as usize..comment.span.end as usize];
        if !comment.is_line() || !line.starts_with("///") || !line.contains("<reference") {
            continue;
        }
        let (value, path_reference) = if let Some((_, value)) = line.split_once("types=") {
            (value.trim_start(), false)
        } else if let Some((_, value)) = line.split_once("path=") {
            (value.trim_start(), true)
        } else {
            continue;
        };
        let Some(quote) = value
            .chars()
            .next()
            .filter(|quote| matches!(quote, '\'' | '"'))
        else {
            continue;
        };
        let Some(end) = value[1..].find(quote) else {
            continue;
        };
        let value = &value[1..end + 1];
        if path_reference {
            imports.1.insert(if value.starts_with(['.', '/']) {
                value.to_owned()
            } else {
                format!("./{value}")
            });
        } else {
            imports.add(&types_name(value));
        }
    }
    Inputs {
        imports: imports.0,
        specifiers: imports.1,
        ambient,
    }
}

/// TypeScript ambient module names may contain one `*` wildcard.
fn ambient_match(pattern: &str, specifier: &str) -> bool {
    match pattern.split_once('*') {
        Some((prefix, suffix)) => {
            specifier.len() >= prefix.len() + suffix.len()
                && specifier.starts_with(prefix)
                && specifier.ends_with(suffix)
        }
        None => pattern == specifier,
    }
}

/// Digest of everything in one source that can change the acquisition plan:
/// manifests and configurations wholesale, and only the module specifiers and
/// ambient modules of scripts. `None` means the file cannot affect the plan.
pub fn acquisition_input(path: &str, text: &str) -> Option<u64> {
    use std::hash::{Hash, Hasher};
    if salp_fs::layout::types_path(path).is_some()
        || path.split('/').any(|part| part == "node_modules")
    {
        return None;
    }
    let name = path.rsplit('/').next().unwrap_or(path);
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    let config = matches!(
        name,
        "package.json"
            | "manifest.json"
            | "package-lock.json"
            | "npm-shrinkwrap.json"
            | "pnpm-lock.yaml"
            | "yarn.lock"
            | "bun.lock"
    ) || path == "config.json"
        || crate::is_compiler_config(name);
    if config {
        (0u8, text).hash(&mut hasher);
    } else if crate::is_script(path) {
        // A script without imports still adds its folder to a project.
        (1u8, inputs(path, text)).hash(&mut hasher);
    } else {
        return None;
    }
    Some(hasher.finish())
}

pub(super) fn types_name(name: &str) -> String {
    if name.starts_with("@types/") {
        name.to_owned()
    } else {
        format!("@types/{}", name.trim_start_matches('@').replace('/', "__"))
    }
}

pub(super) fn declaration(path: &str) -> bool {
    path.ends_with(".d.ts") || path.ends_with(".d.mts") || path.ends_with(".d.cts")
}

fn ancestors(from: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(
        Some(from.rsplit_once('/').map_or("", |(parent, _)| parent)),
        |directory| {
            if directory.is_empty() {
                None
            } else {
                Some(directory.rsplit_once('/').map_or("", |(parent, _)| parent))
            }
        },
    )
}

fn child(directory: &str, name: &str) -> String {
    if directory.is_empty() {
        name.to_owned()
    } else {
        format!("{directory}/{name}")
    }
}

fn dependency(value: JsonNode<'_>, name: &str) -> Option<(String, bool)> {
    for field in [
        "optionalDependencies",
        "dependencies",
        "peerDependencies",
        "devDependencies",
    ] {
        if let Some(selector) = value
            .get(field)
            .and_then(|deps| deps.get(name))
            .and_then(JsonNode::as_str)
        {
            let optional = field == "optionalDependencies"
                || (field == "peerDependencies"
                    && value
                        .pointer(&format!(
                            "/peerDependenciesMeta/{}/optional",
                            name.replace('~', "~0").replace('/', "~1")
                        ))
                        .and_then(JsonNode::as_bool)
                        == Some(true));
            return Some((selector.to_owned(), optional));
        }
    }
    None
}

pub(crate) fn normalized(path: &str) -> String {
    salp_fs::normalize_lexical_path(camino::Utf8Path::new(path))
        .as_str()
        .trim_start_matches('/')
        .to_owned()
}

pub(crate) fn local_config_path(directory: &str, reference: &str) -> Option<String> {
    if reference.starts_with('/') {
        Some(normalized(reference))
    } else if reference.starts_with('.') {
        Some(normalized(&child(directory, reference)))
    } else {
        None
    }
}

fn config_candidate(sources: &Sources, from: &str, reference: &str) -> Option<String> {
    let directory = from.rsplit_once('/').map_or("", |(parent, _)| parent);
    let path = if let Some(path) = local_config_path(directory, reference) {
        path
    } else {
        let name = package_name(reference)?;
        let root = crate::typings::package_root(&sources.files, from, &name)?;
        let suffix = reference.strip_prefix(&name)?.trim_start_matches('/');
        crate::sources::package_config_path(&sources.files, &root, suffix)
    };
    Some(path)
}

fn config_path(sources: &Sources, from: &str, reference: &str) -> Option<String> {
    let path = config_candidate(sources, from, reference)?;
    if sources.files.contains_key(&path) {
        Some(path)
    } else {
        let json = format!("{path}.json");
        sources.files.contains_key(&json).then_some(json)
    }
}

/// `config`'s value at an RFC 6901 pointer.
pub(crate) fn config_value<'a>(config: &'a JsonDocument, pointer: &str) -> Option<JsonNode<'a>> {
    config.root()?.pointer(pointer)
}

/// The config at `root` and those it extends, in the order of precedence.
pub(crate) fn configs(sources: &Sources, root: Option<&str>) -> Vec<(String, JsonDocument)> {
    let mut queue = root.into_iter().map(str::to_owned).collect::<Vec<_>>();
    let mut seen = BTreeSet::new();
    let mut configs = Vec::new();
    while let Some(path) = queue.pop() {
        if seen.len() >= 32 || !seen.insert(path.clone()) {
            continue;
        }
        let Some(config) = sources
            .files
            .get(&path)
            .and_then(|text| JsonDocument::parse_tolerant(text.clone(), None).ok())
        else {
            continue;
        };
        let extends = config_value(&config, "/extends")
            .map(|value| match (value.as_str(), value.as_array()) {
                (Some(value), _) => vec![value.to_owned()],
                (_, Some(values)) => values
                    .iter()
                    .filter_map(JsonNode::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>(),
                _ => Vec::new(),
            })
            .unwrap_or_default();
        // TypeScript applies the last extended config first for inherited options.
        for reference in &extends {
            if let Some(path) = config_path(sources, &path, reference) {
                queue.push(path);
            }
        }
        configs.push((path, config));
    }
    configs
}

/// Authored compiler configuration documents, including extended files and
/// malformed inputs whose errors still need an owning diagnostic location.
pub fn configuration_paths(sources: &Sources) -> BTreeSet<String> {
    config_paths(sources, false)
}

/// Include missing extends targets whose creation can change the acquisition plan.
pub fn acquisition_configuration_paths(sources: &Sources) -> BTreeSet<String> {
    config_paths(sources, true)
}

fn config_paths(sources: &Sources, include_missing: bool) -> BTreeSet<String> {
    let mut paths = BTreeSet::new();
    // A fallback script can own a diagnostic, but never configures the compiler.
    paths.extend(
        crate::projects::root_config(sources)
            .filter(|path| path.ends_with(".json") || path.ends_with(".jsonc")),
    );
    let all = crate::projects::user_configs(sources)
        .into_iter()
        .flat_map(|(path, _)| configs(sources, Some(&path)));
    for (path, config) in all {
        paths.insert(path.clone());
        if let Some(extends) = config_value(&config, "/extends") {
            let names = extends
                .as_array()
                .map(|values| {
                    values
                        .iter()
                        .filter_map(JsonNode::as_str)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_else(|| extends.as_str().into_iter().collect());
            for name in names {
                if include_missing {
                    if let Some(candidate) = config_candidate(sources, &path, name) {
                        if !sources.files.contains_key(&candidate) {
                            paths.insert(format!("{candidate}.json"));
                        }
                        paths.insert(candidate);
                    }
                } else if let Some(path) = config_path(sources, &path, name) {
                    paths.insert(path);
                }
            }
        }
    }
    paths
}

fn source_path_resolves(sources: &Sources, path: &str, depth: usize) -> bool {
    let path = normalized(path);
    if sources.files.contains_key(&path) {
        return true;
    }
    let substitutions: &[(&str, &[&str])] = &[
        (".js", &[".ts", ".tsx", ".d.ts"]),
        (".jsx", &[".tsx", ".ts", ".d.ts"]),
        (".mjs", &[".mts", ".d.mts"]),
        (".cjs", &[".cts", ".d.cts"]),
    ];
    if substitutions.iter().any(|(extension, replacements)| {
        path.strip_suffix(extension).is_some_and(|stem| {
            replacements
                .iter()
                .any(|replacement| sources.files.contains_key(&format!("{stem}{replacement}")))
        })
    }) {
        return true;
    }
    if [
        ".ts",
        ".tsx",
        ".js",
        ".jsx",
        ".d.ts",
        ".mts",
        ".cts",
        ".mjs",
        ".cjs",
        ".d.mts",
        ".d.cts",
        "/index.ts",
        "/index.tsx",
        "/index.d.ts",
        "/index.js",
        "/index.mts",
        "/index.cts",
        "/index.d.mts",
        "/index.d.cts",
    ]
    .iter()
    .any(|extension| sources.files.contains_key(&format!("{path}{extension}")))
    {
        return true;
    }
    depth < 8
        && sources
            .files
            .get(&child(&path, "package.json"))
            .and_then(|source| JsonDocument::parse_strict(source.clone(), None).ok())
            .is_some_and(|package| {
                ["types", "typings", "main"].iter().any(|field| {
                    package
                        .root()
                        .and_then(|root| root.get(*field))
                        .and_then(JsonNode::as_str)
                        .is_some_and(|entry| {
                            source_path_resolves(sources, &child(&path, entry), depth + 1)
                        })
                })
            })
}

fn is_local_alias(sources: &Sources, configs: &[(String, JsonDocument)], name: &str) -> bool {
    let base_url = configs.iter().find_map(|(path, config)| {
        config_value(config, "/compilerOptions/baseUrl")
            .and_then(JsonNode::as_str)
            .map(|base| child(path.rsplit_once('/').map_or("", |(parent, _)| parent), base))
    });
    if let Some((path, paths)) = configs.iter().find_map(|(path, config)| {
        config_value(config, "/compilerOptions/paths")
            .and_then(JsonNode::as_object)
            .map(|paths| (path, paths))
    }) {
        // TypeScript tries the most specific matching mapping, then falls back
        // to normal package resolution when none of its targets exists.
        let mapping = paths.get(name).map(|targets| (targets, "")).or_else(|| {
            paths
                .iter()
                .filter_map(|(pattern, targets)| {
                    let (prefix, suffix) = pattern.split_once('*')?;
                    let matched = name.strip_prefix(prefix)?.strip_suffix(suffix)?;
                    Some((prefix.len(), targets, matched))
                })
                .max_by_key(|(length, _, _)| *length)
                .map(|(_, targets, matched)| (targets, matched))
        });
        if let Some((targets, matched)) = mapping {
            let base = base_url
                .as_deref()
                .unwrap_or_else(|| path.rsplit_once('/').map_or("", |(parent, _)| parent));
            if targets.as_array().is_some_and(|targets| {
                targets.iter().filter_map(JsonNode::as_str).any(|target| {
                    source_path_resolves(sources, &child(base, &target.replace('*', matched)), 0)
                })
            }) {
                return true;
            }
        }
    }
    base_url.is_some_and(|base| source_path_resolves(sources, &child(&base, name), 0))
}

/// The modules in the `dependencies` of a pack's manifest, with their versions.
pub(crate) fn manifest_modules(sources: &Sources, pack: &str) -> Vec<(String, String)> {
    let Some(manifest) = sources
        .files
        .get(&child(pack, "manifest.json"))
        .and_then(|text| JsonDocument::parse_strict(text.clone(), None).ok())
    else {
        return Vec::new();
    };
    config_value(&manifest, "/dependencies")
        .and_then(JsonNode::as_array)
        .into_iter()
        .flatten()
        .filter_map(|dependency| {
            let name = dependency.get("module_name")?.as_str()?;
            let version = dependency.get("version")?.as_str()?;
            Some((name.to_owned(), version.to_owned()))
        })
        .collect()
}

/// Turns the imports of a source capture into package requests.
pub(super) struct Planner {
    /// Script packs and the modules of their manifests.
    packs: Vec<(String, Vec<(String, String)>)>,
    folders: Vec<String>,
}

impl Planner {
    pub(super) fn new(sources: &Sources) -> Self {
        let folders = crate::projects::script_packs(sources);
        let packs = folders
            .iter()
            .map(|pack| (pack.clone(), manifest_modules(sources, pack)))
            .collect();
        Self { packs, folders }
    }

    /// Whether a manifest provides `name` to the files of `pack`. Code outside
    /// of packs runs in any of them.
    fn provided(&self, pack: Option<&str>, name: &str) -> bool {
        self.packs
            .iter()
            .filter(|(folder, _)| pack.is_none_or(|pack| pack == folder))
            .any(|(_, modules)| modules.iter().any(|(module, _)| module == name))
    }

    /// The package that `specifier` needs in `from`, a declaration file.
    pub(super) fn request(
        &self,
        sources: &Sources,
        from: &str,
        specifier: &str,
    ) -> Option<Request> {
        let pack = crate::projects::pack_of(&self.folders, from);
        self.find(sources, from, pack, specifier)
    }

    fn find(
        &self,
        sources: &Sources,
        from: &str,
        pack: Option<&str>,
        specifier: &str,
    ) -> Option<Request> {
        let name = package_name(specifier)?;
        // Salp ships these declarations.
        if name == BUILD_MODULE || self.provided(pack, &name) {
            return None;
        }
        let selected = ancestors(from).find_map(|directory| {
            let text = sources.files.get(&child(directory, "package.json"))?;
            let package = JsonDocument::parse_strict(text.clone(), None).ok()?;
            let (selector, optional) = dependency(package.root()?, &name)?;
            Some((directory, selector, optional))
        });
        let acquired = types_path(from).is_some();
        // The checker reports these at the import. Only code outside of the
        // game can select them with a package.json.
        if salp_project_config::is_game_module(&name)
            && (selected.is_none() || (pack.is_some() && !acquired))
        {
            return None;
        }
        let (install, mut selector, optional) =
            selected.unwrap_or_else(|| ("", "latest".into(), false));
        let mount = if name == super::game::VANILLA_DATA {
            // A module accepts many versions of the game's data. The project
            // uses the one of its game.
            if acquired {
                selector = "latest".into();
            }
            crate::projects::package_mount(None, &name)
        } else if acquired {
            // Dependencies belong next to the package that needs them.
            let root = if types_path(install).is_some() {
                install
            } else {
                package_folder(sources, from)
            };
            child(root, &format!("node_modules/{name}"))
        } else {
            let pack = pack.filter(|pack| {
                !pack.is_empty() && (install == *pack || install.starts_with(&format!("{pack}/")))
            });
            crate::projects::package_mount(pack, &name)
        };
        let fallback = !name.starts_with("@types/");
        Some(Request {
            name,
            selector,
            mount,
            from: from.to_owned(),
            manifest: false,
            optional,
            fallback,
        })
    }

    /// The modules of every manifest whose pack has scripts, and the packages
    /// that authored scripts and configs name.
    pub(super) fn initial(&self, sources: &Sources) -> Vec<Request> {
        let definitions = crate::projects::definitions(sources);
        let compiler = super::program::Compiler::new(sources, &definitions);
        let mut requests = Vec::new();
        for (pack, modules) in &self.packs {
            if !definitions
                .iter()
                .any(|definition| definition.pack.as_ref() == Some(pack))
            {
                continue;
            }
            requests.extend(modules.iter().filter(|(name, _)| valid_name(name)).map(
                |(name, version)| Request {
                    name: name.clone(),
                    selector: version.clone(),
                    mount: crate::projects::package_mount(Some(pack), name),
                    from: child(pack, "manifest.json"),
                    manifest: true,
                    optional: false,
                    fallback: false,
                },
            ));
        }
        for definition in &definitions {
            let configs = configs(sources, definition.user_config.as_deref());
            let program = compiler.program(&definition.config);
            // Project-declared ambient modules type these imports already.
            let ambient = program
                .files
                .values()
                .flat_map(|inputs| &inputs.ambient)
                .collect::<BTreeSet<_>>();
            // Resolve a specifier once per directory, preserving the first
            // importer for diagnostics.
            let mut seen = BTreeSet::new();
            for (path, inputs) in &program.files {
                let directory = path.rsplit_once('/').map_or("", |(parent, _)| parent);
                for name in &inputs.imports {
                    if !seen.insert((directory, name))
                        || ambient.iter().any(|pattern| ambient_match(pattern, name))
                        || is_local_alias(sources, &configs, name)
                    {
                        continue;
                    }
                    let pack = definition.pack.as_deref();
                    requests.extend(self.find(sources, path, pack, name));
                }
            }
            let config = definition
                .user_config
                .as_ref()
                .unwrap_or(&definition.config);
            for name in &program.types {
                let pack = definition.pack.as_deref();
                requests.extend(self.find(sources, config, pack, &types_name(name)));
            }
        }
        requests
    }
}

/// The folder of the acquired package that contains `path`.
fn package_folder<'a>(sources: &Sources, path: &'a str) -> &'a str {
    ancestors(path)
        .find(|folder| sources.files.contains_key(&child(folder, "package.json")))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn initial(sources: &Sources) -> Vec<Request> {
        Planner::new(sources).initial(sources)
    }

    /// Whether an import in `main.ts` needs a package.
    fn requested(sources: &Sources, specifier: &str) -> bool {
        let mut sources = sources.clone();
        let text = format!("import '{specifier}';");
        sources.files.insert("main.ts".into(), text.into());
        !initial(&sources).is_empty()
    }

    #[test]
    fn ignores_lone_surrogate_specifiers_without_losing_valid_dependencies() {
        assert_eq!(
            imports(
                "main.ts",
                r#"import("\ud800"); require("\udfff"); export { x } from "valid-package";"#,
            ),
            BTreeSet::from(["valid-package".to_owned()])
        );
    }

    #[test]
    fn incomplete_editor_buffers_preserve_preceding_imports() {
        for source in [
            "import { world } from '@minecraft/server';\nworld.sendMessage(123);\nworld.",
            "/* import 'comment-only'; */ const text = \"import 'string-only'\"; import {world} from '@minecraft/server'; world.",
            "export {world} from '@minecraft/server';\nconst incomplete = {",
        ] {
            assert_eq!(
                imports("main.ts", source),
                BTreeSet::from(["@minecraft/server".to_owned()]),
                "{source}"
            );
        }
    }
    #[test]
    fn only_syntax_imports_are_demands() {
        let found = imports(
            "main.ts",
            r#"// import 'fake';
            const ignored = "require('fake2')";
            import {x} from '@minecraft/server'; export * from 'other/sub';
            type T = import('types-only').T;
            const c = require('commonjs'); const d = import('dynamic');
            import q = require('legacy');
            /// <reference types="node" />
        "#,
        );
        assert_eq!(
            found,
            BTreeSet::from_iter(
                [
                    "@minecraft/server",
                    "other/sub",
                    "types-only",
                    "commonjs",
                    "dynamic",
                    "legacy",
                    "@types/node"
                ]
                .map(str::to_owned)
            )
        );
    }

    #[test]
    fn ambient_module_declarations_satisfy_imports_but_augmentations_do_not() {
        let sources = Sources {
            files: [
                ("types/shim.d.ts", "declare module 'generated' { export const x: 1; }\ndeclare module '*.lang';"),
                ("types/augment.d.ts", "import '@minecraft/common';\ndeclare module '@minecraft/server' { interface World { extra: 1 } }"),
                ("BP/scripts/main.ts", "import { x } from 'generated'; import t from './en_US.lang'; import 'texts/en.lang'; import { world } from '@minecraft/server';"),
                ("BP/manifest.json", r#"{"modules":[{"type":"data"}],"dependencies":[{"module_name":"@minecraft/server","version":"2.0.0"},{"module_name":"@minecraft/common","version":"1.0.0"}]}"#),
            ].into_iter().map(|(path, text)| (path.to_owned(), text.into())).collect(),
            config: None,
        };
        let names = initial(&sources)
            .into_iter()
            .map(|request| request.name)
            .collect::<BTreeSet<_>>();
        assert_eq!(
            names,
            BTreeSet::from([
                "@minecraft/common".to_owned(),
                "@minecraft/server".to_owned()
            ])
        );
    }

    #[test]
    fn acquisition_inputs_accept_mixed_case_script_extensions() {
        assert!(acquisition_input("UI.TSX", "import 'widget';").is_some());
    }

    #[test]
    fn acquisition_plan_review_finds_imports_after_jsx() {
        let source = "const view = <div />; import 'widget';";
        assert!(imports("UI.TSX", source).contains("widget"));
    }

    #[test]
    fn acquisition_plan_accepts_trailing_commas_in_inherited_configs() {
        let sources = Sources {
            files: [
                ("tsconfig.json".into(), r#"{"extends":"./base",}"#.into()),
                (
                    "base.json".into(),
                    r#"{"compilerOptions":{"paths":{"local/*":["src/*",]},},}"#.into(),
                ),
                ("src/x.ts".into(), "export {};".into()),
            ]
            .into(),
            config: None,
        };
        assert!(!requested(&sources, "local/x"));
        assert!(requested(&sources, "local/missing"));
    }

    #[test]
    fn acquisition_plan_normalizes_package_config_paths() {
        let sources = Sources {
            files: [
                ("tsconfig.json".into(), r#"{"extends":"cfg"}"#.into()),
                (
                    "node_modules/cfg/package.json".into(),
                    r#"{"tsconfig":"./base.json"}"#.into(),
                ),
                (
                    "node_modules/cfg/base.json".into(),
                    r#"{"compilerOptions":{"paths":{"local/*":["../../src/*"]}}}"#.into(),
                ),
                ("src/x.ts".into(), "export {};".into()),
            ]
            .into(),
            config: None,
        };
        assert!(configuration_paths(&sources).contains("node_modules/cfg/base.json"));
        assert!(!requested(&sources, "local/x"));
    }

    #[test]
    fn acquisition_inputs_ignore_bodies_and_unrelated_json() {
        let before = "import { world } from '@minecraft/server';\nworld.sendMessage('a');";
        let body = "import { world } from '@minecraft/server';\nworld.sendMessage('b'); world.";
        let import = "import { world } from '@minecraft/server';\nimport 'lodash';\nworld.";
        assert_eq!(
            acquisition_input("BP/scripts/main.ts", before),
            acquisition_input("BP/scripts/main.ts", body)
        );
        assert_ne!(
            acquisition_input("BP/scripts/main.ts", before),
            acquisition_input("BP/scripts/main.ts", import)
        );
        assert!(acquisition_input("BP/scripts/plain.ts", "export const a = 1;").is_some());
        assert_ne!(
            acquisition_input("types/a.d.ts", "declare module 'a';"),
            acquisition_input("types/a.d.ts", "declare module 'b';")
        );
        assert_eq!(acquisition_input("BP/entities/pig.json", "{}"), None);
        assert_eq!(
            acquisition_input("node_modules/a/index.d.ts", "import 'b';"),
            None
        );
        for path in [
            "package.json",
            "BP/manifest.json",
            "tsconfig.json",
            "configs/tsconfig.base.json",
            "config.json",
            "pnpm-lock.yaml",
        ] {
            assert_ne!(
                acquisition_input(path, "{}"),
                acquisition_input(path, "{ }"),
                "{path}"
            );
        }
    }

    #[test]
    fn mapped_aliases_resolve_sources_before_suppressing_package_requests() {
        let mut sources = Sources {
            files: [
                ("tsconfig.json", r#"{"compilerOptions":{"paths":{"local/*":["missing/*","src/*"],"local/specific/*":["absent/*"]}}}"#),
                ("src/file.ts", "export {};"),
                ("src/folder/index.d.ts", "export {};"),
                ("src/specific/file.ts", "export {};"),
                ("src/package/package.json", r#"{"types":"types/main.d.ts"}"#),
                ("src/package/types/main.d.ts", "export {};"),
            ].into_iter().map(|(path, text)| (path.to_owned(), text.into())).collect(),
            config: None,
        };
        for specifier in [
            "local/file",
            "local/file.js",
            "local/folder",
            "local/package",
        ] {
            assert!(!requested(&sources, specifier), "{specifier}");
        }
        for specifier in ["local/missing", "local/specific/file", "@minecraft/math"] {
            assert!(requested(&sources, specifier), "{specifier}");
        }
        // Relative paths remain relative to the configuration declaring them
        // when inherited and no baseUrl is configured.
        sources.files.insert(
            "tsconfig.json".into(),
            r#"{"extends":"./configs/base"}"#.into(),
        );
        sources.files.insert(
            "configs/base.json".into(),
            r#"{"compilerOptions":{"paths":{"local/*":["../src/*"]}}}"#.into(),
        );
        assert!(!requested(&sources, "local/file"));
        assert!(requested(&sources, "local/missing"));
    }
}

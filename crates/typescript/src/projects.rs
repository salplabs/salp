//! The TypeScript projects of a Salp project, one program each.
//!
//! Scripts of two behavior packs can select different versions of a Minecraft
//! module, and generators and extension hooks run in Salp instead of the game.
//! Each of these environments gets a generated config that extends the user's
//! `tsconfig.json`. The same configs are written to [`TYPES_DIR`] for other
//! editors and `tsc -b`. The checker has them at the root of its filesystem,
//! where tsrs cannot resolve an `include` that leaves the config's folder.
//!
//! [`TYPES_DIR`] contains:
//!
//! - `tsconfig.json`, which references the generated configs;
//! - `<pack>/tsconfig.scripts.json` and the Minecraft modules of its manifest;
//! - `tsconfig.build.json` for generators and extension hooks;
//! - `npm/<package>`: declarations of other packages;
//! - `script.d.ts` and `build.d.ts`, which ship with Salp.
//!
//! Packages are not in a `node_modules` folder, because TypeScript suggests
//! imports only from a `node_modules` folder above the importing file.
use std::collections::{btree_map, BTreeMap, BTreeSet};
use std::ops::Bound;

use camino::Utf8Path;
use salp_fs::layout::{types_path, INTERNAL_DIR, PROJECT_DIR, TYPES_DIR};
use salp_fs::{FsError, ProjectFs};
use salp_json::{JsonDocument, JsonNode};
use salp_project_config::{extension::EXTENSION_ROOT, BUILD_TYPES, SCRIPT_TYPES};
use salp_revision::Revision;

use crate::acquisition::{config_value, configs, items, normalized, strings, Compiler};
use crate::sources::{basename, read_into};
use crate::{
    acquire_project_sources, is_authored_script, is_declaration, load_sources_with_config, Sources,
    TypeScriptError,
};

/// Folder of [`TYPES_DIR`] for packages that belong to no pack.
const NPM_DIR: &str = "npm";
const SCRIPT_CONFIG: &str = "tsconfig.scripts.json";
const BUILD_CONFIG: &str = "tsconfig.build.json";
const SCRIPT_EXTENSIONS: [&str; 8] = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];

/// One TypeScript project: a config and the scripts it is responsible for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Definition {
    /// Project-relative path of `text`.
    pub config: String,
    pub text: Revision,
    /// Scripts that get their findings from this project. It also contains
    /// what they import.
    pub roots: BTreeSet<String>,
    /// The folder of the behavior pack whose manifest selects the modules.
    pub pack: Option<String>,
    /// The config of the user that `text` extends.
    pub user_config: Option<String>,
}

impl Definition {
    /// Whether other editors need the generated config, unlike a config of
    /// the user.
    pub fn is_generated(&self) -> bool {
        !self.config.starts_with(".salp-user.")
    }
}

/// Every project of `sources` that has scripts.
pub(crate) fn definitions(sources: &Sources) -> Vec<Definition> {
    let plan = Plan::new(sources);
    let mut found = Vec::new();
    let mut add = |kind: &str, path: &str, text, pack: Option<&String>, user: Option<&String>| {
        found.push(Definition {
            config: format!(".salp-{kind}.{}.json", path.replace('/', "+")),
            text,
            roots: BTreeSet::new(),
            pack: pack.cloned(),
            user_config: user.cloned(),
        });
    };
    let root = plan.root.as_ref();
    for pack in &plan.packs {
        add("scripts", pack, plan.scripts(pack, ""), Some(pack), root);
    }
    add("build", "", plan.build(""), None, root);
    for config in &plan.user_configs {
        add("user", config, plan.user(config), None, Some(config));
    }
    let compiler = Compiler::new(sources, &found);
    let mut claimed = BTreeSet::new();
    for definition in &mut found {
        for path in compiler.files(&definition.config) {
            if is_authored_script(&path) && claimed.insert(path.clone()) {
                definition.roots.insert(path);
            }
        }
    }
    // Declarations alone are only useful to other scripts.
    found.retain(|definition| definition.roots.iter().any(|path| !is_declaration(path)));
    found
}

/// The contents of [`TYPES_DIR`] for other editors and `tsc -b`: the configs,
/// Salp's own declarations and everything that was acquired. Empty if the
/// project has no script.
pub fn type_files(sources: &Sources) -> BTreeMap<String, Revision> {
    let mut files = BTreeMap::new();
    if !definitions(sources).iter().any(Definition::is_generated) {
        return files;
    }
    let plan = Plan::new(sources);
    for (path, text) in under(sources, TYPES_DIR) {
        files.insert(path.to_owned(), text.clone());
    }
    for (path, text) in declarations() {
        files.insert(path, text);
    }
    let mut references = Vec::new();
    let mut add = |path: String, text| {
        references.push(format!(r#"{{ "path": "./{path}" }}"#));
        files.insert(format!("{TYPES_DIR}/{path}"), text);
    };
    for pack in &plan.packs {
        let text = plan.scripts(pack, &join(TYPES_DIR, pack));
        add(join(pack, SCRIPT_CONFIG), text);
    }
    add(BUILD_CONFIG.into(), plan.build(TYPES_DIR));
    let mut config = Members::new("\t");
    config.add("files", "[]");
    config.add("references", &format!("[{}]", references.join(", ")));
    files.insert(format!("{TYPES_DIR}/tsconfig.json"), config.file());
    files
}

/// Read the project in `fs`, acquire what its scripts need and write their
/// types for other editors.
pub async fn sync_type_files(
    fs: &dyn ProjectFs,
    project_config: &str,
) -> Result<(), TypeScriptError> {
    let mut sources = load_sources_with_config(fs, None, Some(project_config), true).await?;
    let report = acquire_project_sources(&mut sources, project_config).await;
    write_type_files(fs, &type_files(&sources), report.offline)
        .await
        .map_err(|error| TypeScriptError::Analysis(error.to_string()))
}

/// Bring [`TYPES_DIR`] on disk up to date with `files` from [`type_files`].
/// If `offline` kept some of them from being downloaded, the ones on disk stay.
pub async fn write_type_files(
    fs: &dyn ProjectFs,
    files: &BTreeMap<String, Revision>,
    offline: bool,
) -> Result<(), FsError> {
    let root = Utf8Path::new(TYPES_DIR);
    if files.is_empty() || (offline && fs.exists(&root.join("tsconfig.json")).await?) {
        return Ok(());
    }
    let mut old = match fs.exists(root).await? {
        true => fs.walk_files(root).await?,
        false => Vec::new(),
    };
    // `tsc -b` keeps its build state next to the configs.
    old.retain(|path| path.extension() != Some("tsbuildinfo"));
    let mut current = BTreeMap::new();
    // Files that can't be read are written again.
    let _ = read_into(fs, old.clone(), &BTreeMap::new(), true, &mut current).await;
    let mut declarations = Vec::new();
    let mut configs = Vec::new();
    for (path, text) in files {
        if current.get(path) != Some(text) {
            let changed = match path.ends_with(".json") {
                true => &mut configs,
                false => &mut declarations,
            };
            changed.push((Utf8Path::new(path), text.as_bytes()));
        }
    }
    // The configs refer to the declarations.
    for files in [declarations, configs] {
        for written in fs.write_batch(&files).await? {
            written?;
        }
    }
    for path in &old {
        if !files.contains_key(path.as_str()) {
            fs.remove_file(path).await?;
        }
    }
    Ok(())
}

/// The members of a JSON object, one per line.
struct Members {
    text: String,
    indent: &'static str,
}

impl Members {
    fn new(indent: &'static str) -> Self {
        let text = String::new();
        Self { text, indent }
    }

    /// `value` is JSON text.
    fn add(&mut self, name: &str, value: &str) {
        for part in [
            if self.text.is_empty() { "\n" } else { ",\n" },
            self.indent,
            &quoted(name),
            ": ",
            value,
        ] {
            self.text.push_str(part);
        }
    }

    fn object(&self) -> String {
        format!("{{{}\n{}}}", self.text, &self.indent[1..])
    }

    fn file(&self) -> Revision {
        (self.object() + "\n").into()
    }
}

fn quoted(text: &str) -> String {
    serde_json::to_string(text).expect("strings serialize")
}

fn list(values: &[String]) -> String {
    let values: Vec<_> = values.iter().map(|value| quoted(value)).collect();
    format!("[{}]", values.join(", "))
}

/// Declarations that ship with Salp.
pub(crate) fn declarations() -> [(String, Revision); 2] {
    [
        (format!("{TYPES_DIR}/script.d.ts"), SCRIPT_TYPES.into()),
        (format!("{TYPES_DIR}/build.d.ts"), BUILD_TYPES.into()),
    ]
}

/// Where the declarations of a package go: below the pack whose manifest or
/// `package.json` selects it, else shared by the whole project.
pub(crate) fn package_mount(pack: Option<&str>, name: &str) -> String {
    format!("{}/{name}", join(TYPES_DIR, pack.unwrap_or(NPM_DIR)))
}

/// The folder of the pack that contains `path`, a script or one of its types.
pub(crate) fn pack_of<'a>(packs: &'a [String], path: &str) -> Option<&'a str> {
    let path = types_path(path).unwrap_or(path);
    packs
        .iter()
        .filter(|pack| inside(path, pack))
        .max_by_key(|pack| pack.len())
        .map(String::as_str)
}

/// Folders of the packs that can contain Script API scripts.
pub(crate) fn script_packs(sources: &Sources) -> Vec<String> {
    let mut packs = Vec::new();
    for (path, text) in &sources.files {
        if basename(path) != "manifest.json" || inside(path, PROJECT_DIR) || is_installed(path) {
            continue;
        }
        let Ok(manifest) = JsonDocument::parse_strict(text.clone(), None) else {
            continue;
        };
        let scripted = items(config_value(&manifest, "/modules"))
            .iter()
            .any(|module| {
                matches!(
                    module.get("type").and_then(JsonNode::as_str),
                    Some("data" | "script" | "javascript")
                )
            });
        if scripted
            || items(config_value(&manifest, "/dependencies"))
                .iter()
                .any(|dependency| dependency.get("module_name").is_some())
        {
            packs.push(directory(path).to_owned());
        }
    }
    packs
}

/// Whether `path` belongs to a package that the user installed.
fn is_installed(path: &str) -> bool {
    path.split('/').any(|part| part == "node_modules")
}

/// The user's config at the project root.
pub(crate) fn root_config(sources: &Sources) -> Option<String> {
    sources.config.as_deref().map(normalized).or_else(|| {
        ["tsconfig.json", "jsconfig.json"]
            .into_iter()
            .find(|path| sources.files.contains_key(*path))
            .map(str::to_owned)
    })
}

/// The user's root config, those it references and those of extensions.
pub(crate) fn user_configs(sources: &Sources) -> Vec<(String, JsonDocument)> {
    let mut pending = Vec::from_iter(root_config(sources));
    // An extension with its own config is a project of its own, as it is
    // for other editors.
    for path in sources.files.keys() {
        if inside(path, EXTENSION_ROOT) && basename(path) == "tsconfig.json" && !is_installed(path)
        {
            pending.push(path.clone());
        }
    }
    let mut found: Vec<(String, JsonDocument)> = Vec::new();
    while let Some(path) = pending.pop() {
        if found.iter().any(|(known, _)| *known == path) {
            continue;
        }
        let Some(config) = parsed_config(sources, &path) else {
            continue;
        };
        for reference in references(&config) {
            let target = normalized(&join(directory(&path), reference));
            if inside(&target, INTERNAL_DIR) {
                continue;
            }
            pending.push(if target.ends_with(".json") {
                target
            } else {
                join(&target, "tsconfig.json")
            });
        }
        found.push((path, config));
    }
    found
}

/// The paths of the projects that `config` references, as written.
pub(crate) fn references(config: &JsonDocument) -> Vec<&str> {
    items(config_value(config, "/references"))
        .into_iter()
        .filter_map(|reference| reference.get("path")?.as_str())
        .collect()
}

struct Plan<'a> {
    sources: &'a Sources,
    /// Behavior packs, or the project root if there are none.
    packs: Vec<String>,
    root: Option<String>,
    /// `root` if it selects files itself, and the configs it references.
    user_configs: Vec<String>,
    /// Folders and files outside of packs that belong to no other project.
    shared: BTreeSet<String>,
    /// Ambient declarations outside of packs, which every project can use.
    ambient: Vec<String>,
}

impl<'a> Plan<'a> {
    fn new(sources: &'a Sources) -> Self {
        let root = root_config(sources);
        let mut packs = script_packs(sources);
        let mut user_configs = Vec::new();
        for (path, config) in self::user_configs(sources) {
            // Without its own selection, the root config adds no scripts.
            let selects = || {
                let configs = configs(sources, Some(&path));
                ["/include", "/files"]
                    .iter()
                    .any(|key| setting(&configs, key).is_some())
            };
            if !is_solution(&config) && (Some(&path) != root.as_ref() || selects()) {
                user_configs.push(path);
            }
        }
        let explicit = root
            .as_ref()
            .is_some_and(|root| user_configs.contains(root));
        if packs.is_empty() && !explicit {
            packs.push(String::new());
        }
        // Scripts that configs of the user select.
        let mut covered = Vec::new();
        let mut owned = BTreeSet::new();
        if !user_configs.is_empty() {
            let compiler = Compiler::new(sources, &[]);
            for path in &user_configs {
                let files = compiler.files(path);
                if Some(path) == root.as_ref() {
                    covered = files;
                } else {
                    owned.extend(files);
                }
            }
        }
        let folder = |path: &str| path.split_once('/').map(|(folder, _)| folder.to_owned());
        let mut split = BTreeSet::new();
        split.extend(owned.iter().filter_map(|path| folder(path)));
        let mut shared = BTreeSet::new();
        let mut ambient = Vec::new();
        for path in sources.files.keys() {
            if !is_authored_script(path)
                || inside(path, PROJECT_DIR)
                || is_generator(path)
                || owned.contains(path)
                || packs
                    .iter()
                    .any(|pack| !pack.is_empty() && inside(path, pack))
            {
                continue;
            }
            if is_declaration(path) {
                if !explicit || covered.contains(path) {
                    ambient.push(path.clone());
                }
            } else if !explicit {
                shared.insert(match folder(path) {
                    Some(folder) if !split.contains(&folder) => format!("{folder}/**/*"),
                    _ => path.clone(),
                });
            }
        }
        Self {
            sources,
            packs,
            root,
            user_configs,
            shared,
            ambient,
        }
    }

    /// Scripts of one behavior pack, with the modules of its manifest.
    /// All paths of the config are relative to `base`.
    fn scripts(&self, pack: &str, base: &str) -> Revision {
        let up = up(base);
        let mut files = vec![format!("{up}{TYPES_DIR}/script.d.ts")];
        // Modules are part of the program before a script imports them, so
        // completion can suggest their exports.
        for name in self.packages(Some(pack)) {
            if let Some(entry) = types_entry(self.sources, &package_mount(Some(pack), &name)) {
                files.push(up.clone() + &entry);
            }
        }
        let mut include = vec![up.clone() + &join(pack, "**/*")];
        if self.packs[0] == pack {
            include.extend(self.shared.iter().map(|path| up.clone() + path));
        }
        let mut exclude = ["**/*.gen.*", PROJECT_DIR, "target"]
            .map(|path| up.clone() + path)
            .to_vec();
        for other in &self.packs {
            if other != pack && !inside(pack, other) {
                exclude.push(up.clone() + other);
            }
        }
        self.generated(base, Some(pack), files, include, exclude)
    }

    /// Generators and extension hooks, which run during a build.
    fn build(&self, base: &str) -> Revision {
        let up = up(base);
        let files = vec![format!("{up}{TYPES_DIR}/build.d.ts")];
        let mut include = Vec::new();
        for extension in ["js", "mjs", "ts", "mts"] {
            include.push(format!("{up}**/*.gen.{extension}"));
            include.push(format!("{up}{EXTENSION_ROOT}/**/*.{extension}"));
        }
        let mut exclude = [INTERNAL_DIR, "target"]
            .map(|path| up.clone() + path)
            .to_vec();
        for path in &self.user_configs {
            if inside(path, EXTENSION_ROOT) {
                exclude.push(up.clone() + directory(path));
            }
        }
        self.generated(base, None, files, include, exclude)
    }

    fn generated(
        &self,
        base: &str,
        pack: Option<&str>,
        mut files: Vec<String>,
        include: Vec<String>,
        mut exclude: Vec<String>,
    ) -> Revision {
        let configs = configs(self.sources, self.root.as_deref());
        let up = up(base);
        files.extend(self.ambient.iter().map(|path| up.clone() + path));
        exclude.push(format!("{up}**/node_modules"));
        // `exclude` replaces the one it extends.
        if let Some((path, patterns)) = setting(&configs, "/exclude") {
            for pattern in strings(Some(patterns)) {
                exclude.push(up.clone() + &resolve(&configs[0].0, directory(path), pattern));
            }
        }
        let option = |name: &str| setting(&configs, &format!("/compilerOptions/{name}"));
        let mut options = Members::new("\t\t");
        for (name, value) in [
            ("target", r#""ES2022""#),
            ("module", r#""ESNext""#),
            ("lib", r#"["ES2022"]"#),
            ("strict", "true"),
            // JavaScript gets language features. Projects can opt in to
            // findings with checkJs or `// @ts-check`.
            ("allowJs", "true"),
            ("checkJs", "false"),
            ("skipLibCheck", "true"),
        ] {
            if option(name).is_none() {
                options.add(name, value);
            }
        }
        // Other module formats don't allow `Bundler`.
        let bundled = option("module")
            .and_then(|(_, module)| module.as_str())
            .is_none_or(|module| {
                let module = module.to_ascii_lowercase();
                module == "preserve"
                    || (module.starts_with("es") && module != "es3" && module != "es5")
            });
        if option("moduleResolution").is_none() && bundled {
            options.add("moduleResolution", r#""Bundler""#);
        }
        if option("types").is_none() {
            let node = [
                "node_modules/@types/node",
                &package_mount(None, "@types/node"),
            ]
            .iter()
            .any(|folder| under(self.sources, folder).next().is_some());
            options.add("types", if node { r#"["node"]"# } else { "[]" });
        }
        self.common_options(&mut options, &configs, base, pack);
        let mut config = Members::new("\t");
        if let Some(root) = &self.root {
            config.add("extends", &quoted(&(up + root)));
        }
        config.add("compilerOptions", &options.object());
        config.add("files", &list(&files));
        config.add("include", &list(&include));
        config.add("exclude", &list(&exclude));
        config.file()
    }

    /// Options of every config: Salp only checks, and finds the packages that
    /// were acquired for `pack` or the whole project.
    fn common_options(
        &self,
        options: &mut Members,
        configs: &[(String, JsonDocument)],
        base: &str,
        pack: Option<&str>,
    ) {
        options.add("noEmit", "true");
        options.add("composite", "false");
        options.add("incremental", "false");
        if setting(configs, "/compilerOptions/emitDeclarationOnly").is_some() {
            options.add("emitDeclarationOnly", "false");
        }
        let acquired = package_mount(None, "@types");
        if setting(configs, "/compilerOptions/typeRoots").is_none()
            && under(self.sources, &acquired).next().is_some()
        {
            let up = up(base);
            let roots = ["node_modules/@types", &acquired].map(|root| up.clone() + root);
            options.add("typeRoots", &list(&roots));
        }
        let mut paths = Members::new("\t\t\t");
        for (pattern, targets) in self.paths(configs, base, pack) {
            paths.add(&pattern, &list(&targets));
        }
        if !paths.text.is_empty() {
            options.add("paths", &paths.object());
        }
    }

    /// A config of the user, extended by the declarations that were acquired.
    fn user(&self, path: &str) -> Revision {
        let configs = configs(self.sources, Some(path));
        let pack = pack_of(&self.packs, path).filter(|pack| !pack.is_empty());
        let mut options = Members::new("\t\t");
        self.common_options(&mut options, &configs, "", pack);
        let mut config = Members::new("\t");
        config.add("extends", &quoted(&format!("./{path}")));
        config.add("compilerOptions", &options.object());
        let own = setting(&configs, "/files");
        // `files` replaces the one it extends.
        if inside(path, EXTENSION_ROOT) {
            let mut files = vec![format!("{TYPES_DIR}/build.d.ts")];
            if let Some((origin, own)) = own {
                for file in strings(Some(own)) {
                    files.push(resolve(path, directory(origin), file));
                }
            }
            config.add("files", &list(&files));
        }
        // The default selection is relative to the generated config.
        if own.is_none() && setting(&configs, "/include").is_none() {
            config.add("include", &list(&[join(directory(path), "**/*")]));
        }
        config.file()
    }

    /// Mappings to the acquired packages, on top of the user's own.
    fn paths(
        &self,
        configs: &[(String, JsonDocument)],
        base: &str,
        pack: Option<&str>,
    ) -> BTreeMap<String, Vec<String>> {
        let base_url = setting(configs, "/compilerOptions/baseUrl")
            .and_then(|(path, url)| Some(normalized(&join(directory(path), url.as_str()?))));
        // `baseUrl` also applies to the generated mappings.
        let up = up(base_url.as_deref().unwrap_or(base));
        let mut paths = BTreeMap::new();
        let mut packs = vec![None];
        packs.extend(pack.map(Some));
        for pack in packs {
            for name in self.packages(pack) {
                let mount = package_mount(pack, &name);
                for (specifier, target) in package_exports(self.sources, &name, &mount) {
                    paths.insert(specifier, vec![up.clone() + &target]);
                }
            }
        }
        if let Some((path, mappings)) = setting(configs, "/compilerOptions/paths") {
            let origin = base_url.as_deref().unwrap_or(directory(path));
            for (pattern, targets) in mappings.as_object().iter().flat_map(|all| all.iter()) {
                let targets = strings(Some(targets))
                    .into_iter()
                    .map(|target| up.clone() + &resolve(&configs[0].0, origin, target));
                // The user's own declarations come first, with Salp's as the
                // fallback.
                let known: &mut Vec<String> = paths.entry(pattern.to_owned()).or_default();
                known.splice(0..0, targets);
            }
        }
        // Current TypeScript versions ignore `baseUrl` for imports.
        if let Some(folder) = base_url {
            let known = paths.entry("*".into()).or_default();
            known.push(up + &join(&folder, "*"));
        }
        paths
    }

    /// Names of the packages that were acquired for `pack`, or for no pack.
    fn packages(&self, pack: Option<&str>) -> Vec<String> {
        let root = join(TYPES_DIR, pack.unwrap_or(NPM_DIR));
        let mut names: Vec<String> = Vec::new();
        for (path, _) in under(self.sources, &root) {
            let Some(name) = package_root_name(&path[root.len() + 1..]) else {
                continue;
            };
            // With a pack at the root, its folder contains all others.
            if (pack != Some("") || name.starts_with('@'))
                && names.last().is_none_or(|last| last != name)
            {
                names.push(name.to_owned());
            }
        }
        names
    }
}

/// The value at `pointer` of the first config that has one, and its path.
fn setting<'c>(
    configs: &'c [(String, JsonDocument)],
    pointer: &str,
) -> Option<(&'c str, JsonNode<'c>)> {
    configs
        .iter()
        .find_map(|(path, config)| Some((path.as_str(), config_value(config, pointer)?)))
}

/// A path in a config of the user. `${configDir}` is the folder of `root`,
/// which extends the config that contains `path` relative to `folder`.
fn resolve(root: &str, folder: &str, path: &str) -> String {
    normalized(&match path.strip_prefix("${configDir}/") {
        Some(path) => join(directory(root), path),
        None => join(folder, path),
    })
}

/// `@scope/name` of `@scope/name/index.d.ts`.
fn package_root_name(path: &str) -> Option<&str> {
    let scoped = usize::from(path.starts_with('@'));
    let (end, _) = path.match_indices('/').nth(scoped)?;
    Some(&path[..end])
}

/// `paths` entries for a package. TypeScript doesn't read `exports` for
/// mapped packages, so its subpaths get an entry each.
fn package_exports(sources: &Sources, name: &str, mount: &str) -> Vec<(String, String)> {
    // `@types/a__b` declares `@a/b`.
    let name = &match name.strip_prefix("@types/") {
        Some(typed) => match typed.split_once("__") {
            Some((scope, name)) => format!("@{scope}/{name}"),
            None => typed.to_owned(),
        },
        None => name.to_owned(),
    };
    let mut found = vec![
        (name.to_owned(), mount.to_owned()),
        (format!("{name}/*"), format!("{mount}/*")),
    ];
    let Some(package) = package_json(sources, mount) else {
        return found;
    };
    let Some(exports) = config_value(&package, "/exports") else {
        return found;
    };
    let subpaths = exports
        .as_object()
        .filter(|entries| entries.keys().any(|key| key.starts_with('.')));
    let Some(subpaths) = subpaths else {
        if let Some(entry) = export_declaration(sources, mount, exports) {
            found[0].1 = entry;
        }
        return found;
    };
    for (key, value) in subpaths.iter() {
        let Some(entry) = export_declaration(sources, mount, value) else {
            continue;
        };
        match key.strip_prefix("./") {
            _ if key == "." => found[0].1 = entry,
            Some("*") => found[1].1 = entry,
            Some(subpath) => found.push((format!("{name}/{subpath}"), entry)),
            None => {}
        }
    }
    found
}

/// The declaration file of one `exports` entry.
fn export_declaration(sources: &Sources, mount: &str, value: JsonNode<'_>) -> Option<String> {
    if let Some(conditions) = value.as_object() {
        return ["types", "import", "module", "default", "require"]
            .iter()
            .filter_map(|condition| conditions.get(condition))
            .find_map(|value| export_declaration(sources, mount, value));
    }
    let target = normalized(&join(mount, value.as_str()?));
    if !inside(&target, mount) {
        return None;
    }
    let declaration = if is_declaration(&target) {
        target
    } else {
        let name = basename(&target);
        match name.rsplit_once('.') {
            Some((_, extension)) => {
                let stem = &target[..target.len() - extension.len()];
                let extension = match extension {
                    "mjs" | "mts" => "d.mts",
                    "cjs" | "cts" => "d.cts",
                    _ => "d.ts",
                };
                format!("{stem}{extension}")
            }
            // The import has the extension.
            None if name.contains('*') => target,
            None => format!("{target}.d.ts"),
        }
    };
    (declaration.contains('*') || sources.files.contains_key(&declaration)).then_some(declaration)
}

fn package_json(sources: &Sources, mount: &str) -> Option<JsonDocument> {
    let text = sources.files.get(&format!("{mount}/package.json"))?;
    JsonDocument::parse_strict(text.clone(), None).ok()
}

/// The config at `path`, which may have comments and trailing commas.
pub(crate) fn parsed_config(sources: &Sources, path: &str) -> Option<JsonDocument> {
    let text = sources.files.get(path)?;
    JsonDocument::parse_tolerant(text.clone(), None).ok()
}

/// The declaration file that an import of the package at `mount` resolves to.
fn types_entry(sources: &Sources, mount: &str) -> Option<String> {
    let package = package_json(sources, mount);
    let named = package.as_ref().and_then(|package| {
        ["/types", "/typings"]
            .iter()
            .find_map(|key| config_value(package, key)?.as_str())
    });
    let entry = normalized(&join(mount, named.unwrap_or("index.d.ts")));
    (inside(&entry, mount) && sources.files.contains_key(&entry)).then_some(entry)
}

/// The name and version of every package in [`TYPES_DIR`] that a manifest of a
/// pack selects, with the folder of that pack.
pub fn installed_modules(sources: &Sources) -> Vec<InstalledModule> {
    let plan = Plan::new(sources);
    let mut packs: Vec<_> = plan.packs.iter().map(|pack| Some(pack.as_str())).collect();
    packs.push(None);
    let mut modules = Vec::new();
    for pack in packs {
        for name in plan.packages(pack) {
            let package = package_json(sources, &package_mount(pack, &name));
            let version = package.as_ref().and_then(|package| {
                let version = config_value(package, "/version")?.as_str()?;
                name.starts_with("@minecraft/").then(|| version.to_owned())
            });
            if let Some(version) = version {
                let pack = pack.map(str::to_owned);
                modules.push(InstalledModule {
                    name,
                    version,
                    pack,
                });
            }
        }
    }
    modules
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledModule {
    pub name: String,
    pub version: String,
    /// The folder of the pack, or `None` for a library of the whole project.
    pub pack: Option<String>,
}

/// Whether the user's root config leaves all scripts to the generated ones.
pub(crate) fn is_solution(config: &JsonDocument) -> bool {
    let empty = |pointer| {
        let value = config_value(config, pointer);
        value.map(|value| value.as_array().is_some_and(|items| items.is_empty()))
    };
    empty("/files") == Some(true) && empty("/include") != Some(false)
}

pub(crate) fn is_generator(path: &str) -> bool {
    basename(path)
        .rsplit_once('.')
        .is_some_and(|(stem, extension)| {
            stem.ends_with(".gen") && SCRIPT_EXTENSIONS.contains(&extension)
        })
}

/// Files of `sources` below the folder `root`.
pub(crate) fn under<'a>(sources: &'a Sources, root: &str) -> Under<'a> {
    let folder = format!("{root}/");
    let files = sources
        .files
        .range::<str, _>((Bound::Included(folder.as_str()), Bound::Unbounded));
    Under { files, folder }
}

pub(crate) struct Under<'a> {
    files: btree_map::Range<'a, String, Revision>,
    folder: String,
}

impl<'a> Iterator for Under<'a> {
    type Item = (&'a str, &'a Revision);

    #[inline(never)]
    fn next(&mut self) -> Option<Self::Item> {
        let (path, text) = self.files.next()?;
        path.starts_with(&self.folder)
            .then_some((path.as_str(), text))
    }
}

fn inside(path: &str, folder: &str) -> bool {
    folder.is_empty()
        || path
            .strip_prefix(folder)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

pub(crate) fn join(folder: &str, path: &str) -> String {
    if folder.is_empty() || path.is_empty() {
        return format!("{folder}{path}");
    }
    format!("{folder}/{path}")
}

pub(crate) fn directory(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

/// The way from the folder `base` to the project root. A mapping in `paths`
/// has to start with a dot.
fn up(base: &str) -> String {
    if base.is_empty() {
        return "./".into();
    }
    "../".repeat(base.split('/').count())
}

#[cfg(test)]
mod tests;

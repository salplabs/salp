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
use std::collections::{BTreeMap, BTreeSet};

use camino::{Utf8Path, Utf8PathBuf};
use futures_util::future::join_all;
use salp_fs::layout::{types_path, INTERNAL_DIR, PROJECT_DIR, TYPES_DIR};
use salp_fs::{FsError, ProjectFs};
use salp_json::{JsonDocument, JsonNode};
use salp_project_config::{extension::EXTENSION_ROOT, BUILD_TYPES, SCRIPT_TYPES};
use salp_revision::Revision;
use serde_json::{json, Map, Value};

use crate::acquisition::{config_value, configs, normalized, Compiler};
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
    let root = plan.root.as_ref();
    let mut found = Vec::new();
    let mut add = |config: String, value: Value, pack: Option<&String>, user: Option<&String>| {
        found.push(Definition {
            config,
            text: value.to_string().into(),
            roots: BTreeSet::new(),
            pack: pack.cloned(),
            user_config: user.cloned(),
        });
    };
    let at_root = |kind: &str, path: &str| format!(".salp-{kind}.{}.json", path.replace('/', "+"));
    for pack in &plan.packs {
        add(
            at_root("scripts", pack),
            plan.scripts(pack, ""),
            Some(pack),
            root,
        );
    }
    add(at_root("build", ""), plan.build(""), None, root);
    for config in &plan.user_configs {
        add(
            at_root("user", config),
            plan.user(config),
            None,
            Some(config),
        );
    }
    let compiler = Compiler::new(sources, &found);
    let mut claimed = BTreeSet::new();
    for definition in &mut found {
        definition.roots = compiler
            .files(&definition.config)
            .into_iter()
            .filter(|path| is_authored_script(path) && claimed.insert(path.clone()))
            .collect();
    }
    // Declarations alone are only useful to other scripts.
    found.retain(|definition| definition.roots.iter().any(|path| !is_declaration(path)));
    found
}

/// The contents of [`TYPES_DIR`] for other editors and `tsc -b`: the configs,
/// Salp's own declarations and everything that was acquired. Empty if the
/// project has no script.
pub fn type_files(sources: &Sources) -> BTreeMap<String, Revision> {
    if !definitions(sources).iter().any(Definition::is_generated) {
        return BTreeMap::new();
    }
    let plan = Plan::new(sources);
    let mut files: BTreeMap<String, Revision> = under(sources, TYPES_DIR)
        .map(|(path, text)| (path.to_owned(), text.clone()))
        .collect();
    files.extend(declarations());
    let mut references = Vec::new();
    let mut add = |path: String, value: Value| {
        let relative = types_path(&path).expect("generated configs are type files");
        references.push(json!({ "path": format!("./{relative}") }));
        files.insert(path, pretty(&value));
    };
    for pack in &plan.packs {
        let folder = join(TYPES_DIR, pack);
        add(
            format!("{folder}/{SCRIPT_CONFIG}"),
            plan.scripts(pack, &folder),
        );
    }
    add(format!("{TYPES_DIR}/{BUILD_CONFIG}"), plan.build(TYPES_DIR));
    files.insert(
        format!("{TYPES_DIR}/tsconfig.json"),
        pretty(&json!({ "files": [], "references": references })),
    );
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
    let old = match fs.exists(root).await? {
        true => fs.walk_files(root).await?,
        false => Vec::new(),
    };
    let paths = old.iter().map(Utf8PathBuf::as_path).collect::<Vec<_>>();
    let texts = join_all(paths.iter().map(|path| fs.read(path))).await;
    let current = paths
        .iter()
        .zip(&texts)
        .filter_map(|(path, text)| Some((path.as_str(), text.as_ref().ok()?)))
        .collect::<BTreeMap<_, _>>();
    let (configs, declarations): (Vec<_>, Vec<_>) = files
        .iter()
        .map(|(path, text)| (Utf8Path::new(path), text.as_bytes()))
        .filter(|(path, text)| {
            current
                .get(path.as_str())
                .is_none_or(|old| old.as_slice() != *text)
        })
        .partition(|(path, _)| path.as_str().ends_with(".json"));
    // The configs refer to the declarations.
    for files in [declarations, configs] {
        for written in fs.write_batch(&files).await? {
            written?;
        }
    }
    for path in paths {
        // `tsc -b` keeps its build state next to the configs.
        if !files.contains_key(path.as_str()) && path.extension() != Some("tsbuildinfo") {
            fs.remove_file(path).await?;
        }
    }
    Ok(())
}

fn pretty(value: &Value) -> Revision {
    let mut text = serde_json::to_string_pretty(value).expect("JSON values serialize");
    text.push('\n');
    text.into()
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
    sources
        .files
        .iter()
        .filter(|(path, _)| {
            basename(path) == "manifest.json"
                && !inside(path, PROJECT_DIR)
                && !path.split('/').any(|part| part == "node_modules")
        })
        .filter(|(_, text)| {
            JsonDocument::parse_strict((*text).clone(), None).is_ok_and(|manifest| {
                let modules = config_value(&manifest, "/modules").and_then(JsonNode::as_array);
                modules.into_iter().flatten().any(|module| {
                    matches!(
                        module.get("type").and_then(JsonNode::as_str),
                        Some("data" | "script" | "javascript")
                    )
                }) || config_value(&manifest, "/dependencies")
                    .and_then(JsonNode::as_array)
                    .into_iter()
                    .flatten()
                    .any(|dependency| dependency.get("module_name").is_some())
            })
        })
        .map(|(path, _)| directory(path).to_owned())
        .collect()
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
    let mut pending: Vec<String> = root_config(sources).into_iter().collect();
    // An extension with its own config is a project of its own, as it is
    // for other editors.
    pending.extend(
        sources
            .files
            .keys()
            .filter(|path| {
                inside(path, EXTENSION_ROOT)
                    && basename(path) == "tsconfig.json"
                    && !path.split('/').any(|part| part == "node_modules")
            })
            .cloned(),
    );
    let mut seen = BTreeSet::new();
    let mut found = Vec::new();
    while let Some(path) = pending.pop() {
        if !seen.insert(path.clone()) {
            continue;
        }
        let Some(config) = sources
            .files
            .get(&path)
            .and_then(|text| JsonDocument::parse_tolerant(text.clone(), None).ok())
        else {
            continue;
        };
        let references = config_value(&config, "/references")
            .and_then(JsonNode::as_array)
            .into_iter()
            .flatten()
            .filter_map(|reference| reference.get("path")?.as_str());
        for reference in references {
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

struct Plan<'a> {
    sources: &'a Sources,
    /// Behavior packs, or the project root if there are none.
    packs: Vec<String>,
    root: Option<String>,
    /// `root` if it selects files itself, and the configs it references.
    user_configs: Vec<String>,
    /// Folders and files outside of packs that belong to no other project.
    shared: Vec<String>,
    /// Ambient declarations outside of packs, which every project can use.
    ambient: Vec<String>,
}

impl<'a> Plan<'a> {
    fn new(sources: &'a Sources) -> Self {
        let root = root_config(sources);
        let mut packs = script_packs(sources);
        let mut user_configs: Vec<String> = user_configs(sources)
            .into_iter()
            .filter(|(_, config)| !is_solution(config))
            .map(|(path, _)| path)
            .collect();
        let explicit = root.as_ref().is_some_and(|root| {
            user_configs.contains(root)
                && configs(sources, Some(root)).iter().any(|(_, config)| {
                    ["/include", "/files"]
                        .iter()
                        .any(|key| config_value(config, key).is_some())
                })
        });
        if packs.is_empty() && !explicit {
            packs.push(String::new());
        }
        let outside = sources.files.keys().filter(|path| {
            is_authored_script(path)
                && !inside(path, PROJECT_DIR)
                && !is_generator(path)
                && !packs
                    .iter()
                    .any(|pack| !pack.is_empty() && inside(path, pack))
        });
        let covered = root
            .as_ref()
            .filter(|_| explicit)
            .map(|root| Compiler::new(sources, &[]).files(root))
            .map(BTreeSet::from_iter);
        // Without its own selection, the root config adds no scripts.
        if let Some(root) = root.as_ref().filter(|_| !explicit) {
            user_configs.retain(|path| path != root);
        }
        // Scripts that another config of the user selects.
        let compiler = Compiler::new(sources, &[]);
        let owned = user_configs
            .iter()
            .filter(|path| Some(*path) != root.as_ref())
            .flat_map(|path| compiler.files(path))
            .collect::<BTreeSet<_>>();
        let folder = |path: &str| path.split_once('/').map(|(folder, _)| folder.to_owned());
        let split = owned
            .iter()
            .filter_map(|path| folder(path))
            .collect::<BTreeSet<_>>();
        let mut shared = BTreeSet::new();
        let mut ambient = Vec::new();
        for path in outside.filter(|path| !owned.contains(*path)) {
            if is_declaration(path) {
                if covered
                    .as_ref()
                    .is_none_or(|covered| covered.contains(path))
                {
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
            shared: shared.into_iter().collect(),
            ambient,
        }
    }

    /// Scripts of one behavior pack, with the modules of its manifest.
    /// All paths of the config are relative to `base`.
    fn scripts(&self, pack: &str, base: &str) -> Value {
        let up = up(base);
        let mut files = vec![relative_to(base, &format!("{TYPES_DIR}/script.d.ts"))];
        // Modules are part of the program before a script imports them, so
        // completion can suggest their exports.
        let modules = self.packages(Some(pack)).into_iter().filter_map(|name| {
            let mount = package_mount(Some(pack), &name);
            types_entry(self.sources, &mount)
        });
        files.extend(modules.map(|entry| relative_to(base, &entry)));
        files.extend(self.ambient.iter().map(|path| format!("{up}{path}")));
        let mut include = vec![format!("{up}{}", join(pack, "**/*"))];
        if self.packs.first().is_some_and(|first| first == pack) {
            include.extend(self.shared.iter().map(|path| format!("{up}{path}")));
        }
        let mut exclude = vec![format!("{up}**/*.gen.*")];
        exclude.extend([format!("{up}{PROJECT_DIR}"), format!("{up}target")]);
        exclude.extend(
            self.packs
                .iter()
                .filter(|other| *other != pack && !inside(pack, other))
                .map(|other| format!("{up}{other}")),
        );
        self.generated(base, Some(pack), files, include, exclude)
    }

    /// Generators and extension hooks, which run during a build.
    fn build(&self, base: &str) -> Value {
        let up = up(base);
        let mut files = vec![relative_to(base, &format!("{TYPES_DIR}/build.d.ts"))];
        files.extend(self.ambient.iter().map(|path| format!("{up}{path}")));
        let include = ["js", "mjs", "ts", "mts"]
            .into_iter()
            .flat_map(|extension| {
                [
                    format!("{up}**/*.gen.{extension}"),
                    format!("{up}{EXTENSION_ROOT}/**/*.{extension}"),
                ]
            });
        let include = include.collect();
        let mut exclude = vec![format!("{up}{INTERNAL_DIR}"), format!("{up}target")];
        exclude.extend(
            self.user_configs
                .iter()
                .filter(|path| inside(path, EXTENSION_ROOT))
                .map(|path| format!("{up}{}", directory(path))),
        );
        self.generated(base, None, files, include, exclude)
    }

    fn generated(
        &self,
        base: &str,
        pack: Option<&str>,
        files: Vec<String>,
        include: Vec<String>,
        mut exclude: Vec<String>,
    ) -> Value {
        let configs = configs(self.sources, self.root.as_deref());
        let up = up(base);
        exclude.push(format!("{up}**/node_modules"));
        // `exclude` replaces the one it extends.
        if let Some((path, patterns)) = configs
            .iter()
            .find_map(|(path, config)| Some((path, config_value(config, "/exclude")?.as_array()?)))
        {
            let root = self.root.as_deref().unwrap_or_default();
            exclude.extend(
                patterns
                    .iter()
                    .filter_map(JsonNode::as_str)
                    .map(|pattern| format!("{up}{}", resolve(root, directory(path), pattern))),
            );
        }
        let option = |name: &str| {
            configs
                .iter()
                .find_map(|(_, config)| config_value(config, &format!("/compilerOptions/{name}")))
        };
        let mut options = Map::new();
        for (name, value) in [
            ("target", json!("ES2022")),
            ("module", json!("ESNext")),
            ("lib", json!(["ES2022"])),
            ("strict", json!(true)),
            // JavaScript gets language features. Projects can opt in to
            // findings with checkJs or `// @ts-check`.
            ("allowJs", json!(true)),
            ("checkJs", json!(false)),
            ("skipLibCheck", json!(true)),
        ] {
            if option(name).is_none() {
                options.insert(name.into(), value);
            }
        }
        // Other module formats don't allow `Bundler`.
        let bundled = option("module")
            .and_then(JsonNode::as_str)
            .is_none_or(|module| {
                let module = module.to_ascii_lowercase();
                module == "preserve"
                    || (module.starts_with("es") && module != "es3" && module != "es5")
            });
        if option("moduleResolution").is_none() && bundled {
            options.insert("moduleResolution".into(), json!("Bundler"));
        }
        if option("types").is_none() {
            let node = [
                "node_modules/@types/node",
                &package_mount(None, "@types/node"),
            ]
            .iter()
            .any(|folder| under(self.sources, folder).next().is_some());
            let types = if node { vec!["node"] } else { Vec::new() };
            options.insert("types".into(), json!(types));
        }
        options.extend(self.common_options(&configs, base));
        let paths = self.paths(&configs, base, pack);
        if !paths.is_empty() {
            options.insert("paths".into(), paths.into());
        }
        let mut config = Map::new();
        if let Some(root) = &self.root {
            config.insert("extends".into(), json!(relative_to(base, root)));
        }
        config.insert("compilerOptions".into(), options.into());
        config.insert("files".into(), json!(files));
        config.insert("include".into(), json!(include));
        config.insert("exclude".into(), json!(exclude));
        config.into()
    }

    /// Options of every config: Salp only checks, and finds the acquired
    /// `@types` packages.
    fn common_options(&self, configs: &[(String, JsonDocument)], base: &str) -> Map<String, Value> {
        let sets = |name: &str| {
            let pointer = format!("/compilerOptions/{name}");
            configs
                .iter()
                .any(|(_, config)| config_value(config, &pointer).is_some())
        };
        let mut options = Map::new();
        options.insert("noEmit".into(), json!(true));
        for name in ["composite", "incremental", "emitDeclarationOnly"] {
            if name != "emitDeclarationOnly" || sets(name) {
                options.insert(name.into(), json!(false));
            }
        }
        let acquired = package_mount(None, "@types");
        if !sets("typeRoots") && under(self.sources, &acquired).next().is_some() {
            let roots = ["node_modules/@types", &acquired].map(|root| relative_to(base, root));
            options.insert("typeRoots".into(), json!(roots));
        }
        options
    }

    /// A config of the user, extended by the declarations that were acquired.
    fn user(&self, path: &str) -> Value {
        let configs = configs(self.sources, Some(path));
        let mut options = self.common_options(&configs, "");
        let pack = pack_of(&self.packs, path).filter(|pack| !pack.is_empty());
        let paths = self.paths(&configs, "", pack);
        if !paths.is_empty() {
            options.insert("paths".into(), paths.into());
        }
        let mut config = Map::from_iter([
            ("extends".to_owned(), json!(format!("./{path}"))),
            ("compilerOptions".to_owned(), options.into()),
        ]);
        let selects = |key| {
            configs
                .iter()
                .any(|(_, config)| config_value(config, key).is_some())
        };
        // `files` replaces the one it extends.
        if inside(path, EXTENSION_ROOT) {
            let own = configs.iter().find_map(|(path, config)| {
                Some((path, config_value(config, "/files")?.as_array()?))
            });
            let mut files = vec![format!("{TYPES_DIR}/build.d.ts")];
            files.extend(own.into_iter().flat_map(|(origin, files)| {
                files
                    .iter()
                    .filter_map(JsonNode::as_str)
                    .map(|file| resolve(path, directory(origin), file))
            }));
            config.insert("files".into(), json!(files));
        }
        // The default selection is relative to the generated config.
        if !selects("/include") && !selects("/files") {
            let folder = directory(path);
            config.insert("include".into(), json!([join(folder, "**/*")]));
        }
        config.into()
    }

    /// Mappings to the acquired packages, on top of the user's own.
    fn paths(
        &self,
        configs: &[(String, JsonDocument)],
        base: &str,
        pack: Option<&str>,
    ) -> Map<String, Value> {
        let base_url = configs.iter().find_map(|(path, config)| {
            let url = config_value(config, "/compilerOptions/baseUrl")?.as_str()?;
            Some(normalized(&join(directory(path), url)))
        });
        // `baseUrl` also applies to the generated mappings.
        let from = base_url.as_deref().unwrap_or(base);
        let mut paths = Map::new();
        for pack in [None].into_iter().chain(pack.map(Some)) {
            for name in self.packages(pack) {
                let mount = package_mount(pack, &name);
                for (specifier, target) in package_exports(self.sources, &name, &mount) {
                    paths.insert(specifier, json!([relative_to(from, &target)]));
                }
            }
        }
        if let Some((path, mappings)) = configs.iter().find_map(|(path, config)| {
            Some((
                path,
                config_value(config, "/compilerOptions/paths")?.as_object()?,
            ))
        }) {
            let origin = base_url.as_deref().unwrap_or(directory(path));
            for (pattern, targets) in mappings.iter() {
                let targets = targets
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(JsonNode::as_str)
                    .map(|target| relative_to(from, &resolve(&configs[0].0, origin, target)))
                    .collect::<Vec<_>>();
                match paths.get_mut(pattern).and_then(Value::as_array_mut) {
                    // The user's own declarations come first, with Salp's
                    // as the fallback.
                    Some(known) => {
                        known.splice(0..0, targets.into_iter().map(Value::from));
                    }
                    None => {
                        paths.insert(pattern.to_owned(), json!(targets));
                    }
                }
            }
        }
        paths
    }

    /// Names of the packages that were acquired for `pack`, or for no pack.
    fn packages(&self, pack: Option<&str>) -> BTreeSet<String> {
        let root = join(TYPES_DIR, pack.unwrap_or(NPM_DIR));
        under(self.sources, &root)
            .filter_map(|(path, _)| {
                let relative = path[root.len()..].trim_start_matches('/');
                let name = package_root_name(relative)?;
                // With a pack at the root, its folder contains all others.
                (pack != Some("") || name.starts_with('@')).then(|| name.to_owned())
            })
            .collect()
    }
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
    plan.packs
        .iter()
        .map(|pack| Some(pack.as_str()))
        .chain([None])
        .flat_map(|pack| {
            plan.packages(pack)
                .into_iter()
                .filter(|name| name.starts_with("@minecraft/"))
                .filter_map(|name| {
                    let package = package_json(sources, &package_mount(pack, &name))?;
                    Some(InstalledModule {
                        version: config_value(&package, "/version")?.as_str()?.to_owned(),
                        pack: pack.map(str::to_owned),
                        name,
                    })
                })
                .collect::<Vec<_>>()
        })
        .collect()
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
    config_value(config, "/include").is_none()
        && config_value(config, "/files")
            .and_then(JsonNode::as_array)
            .is_some_and(|files| files.iter().next().is_none())
}

pub(crate) fn is_generator(path: &str) -> bool {
    basename(path)
        .rsplit_once('.')
        .is_some_and(|(stem, extension)| {
            stem.ends_with(".gen") && SCRIPT_EXTENSIONS.contains(&extension)
        })
}

/// Files of `sources` below the folder `root`.
pub(crate) fn under<'a>(
    sources: &'a Sources,
    root: &str,
) -> impl Iterator<Item = (&'a str, &'a Revision)> {
    let prefix = format!("{root}/");
    sources
        .files
        .range(prefix.clone()..)
        .take_while(move |(path, _)| path.starts_with(&prefix))
        .map(|(path, text)| (path.as_str(), text))
}

fn inside(path: &str, folder: &str) -> bool {
    folder.is_empty()
        || path
            .strip_prefix(folder)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

fn join(folder: &str, path: &str) -> String {
    match (folder, path) {
        ("", path) => path.to_owned(),
        (folder, "") => folder.to_owned(),
        _ => format!("{folder}/{path}"),
    }
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn directory(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

/// `../` for each folder of `base`.
fn up(base: &str) -> String {
    "../".repeat(base.split('/').filter(|part| !part.is_empty()).count())
}

fn relative_to(base: &str, path: &str) -> String {
    let mut from = base.split('/').filter(|part| !part.is_empty()).peekable();
    let mut to = path.split('/').peekable();
    while from.peek().is_some() && from.peek() == to.peek() {
        from.next();
        to.next();
    }
    let up = from.count();
    let rest = to.collect::<Vec<_>>().join("/");
    if up == 0 {
        format!("./{rest}")
    } else {
        format!("{}{rest}", "../".repeat(up))
    }
}

#[cfg(test)]
mod tests;

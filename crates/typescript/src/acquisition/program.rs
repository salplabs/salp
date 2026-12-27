//! Reuse TypeScript's config parser and module resolver before acquiring npm
//! declarations. Excludes affect root files, not modules imported by those roots.
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};

use tsrs_core::{arena::Region, ModuleKind};
use tsrs_module::{new_resolver, ResolutionHost, ResolverOptions};
use tsrs_tsoptions::ParseConfigHost;
use tsrs_vfs::{bundled, FS};

use crate::{absolute, vfs, Sources};

struct InputHost(Arc<dyn FS>);
impl ParseConfigHost for InputHost {
    fn fs(&self) -> &dyn FS {
        self.0.as_ref()
    }
    fn get_current_directory(&self) -> &str {
        "/"
    }
}
impl ResolutionHost for InputHost {
    fn fs(&self) -> &dyn FS {
        self.0.as_ref()
    }
    fn get_current_directory(&self) -> &str {
        "/"
    }
}
struct OwnedHost(*mut InputHost);
impl Drop for OwnedHost {
    fn drop(&mut self) {
        // SAFETY: owns the sole Box allocation; no tsrs references escape this
        // synchronous config/resolution scope, including on early return.
        unsafe {
            drop(Box::from_raw(self.0));
        }
    }
}

pub(super) struct ConfiguredProgram {
    pub config: String,
    /// Reuse the imports and ambient modules extracted during resolution.
    pub files: BTreeMap<String, super::plan::Inputs>,
    pub types: Vec<String>,
}

pub(super) fn configured_files(sources: &Sources) -> Option<ConfiguredProgram> {
    let config = sources.config.as_deref().or_else(|| {
        ["tsconfig.json", "jsconfig.json"]
            .into_iter()
            .find(|path| sources.files.contains_key(*path))
    })?;
    let region = Region::new(1 << 20);
    let _scope = region.enter();
    let files = sources
        .files
        .iter()
        .map(|(path, source)| (absolute(path), Arc::clone(source)))
        .collect();
    let fs = Arc::new(bundled::wrap_fs(vfs::SnapshotFs::new(
        files,
        Arc::new(Mutex::new(vfs::JsonInputs::default())),
    )));
    let owner = OwnedHost(Box::into_raw(Box::new(InputHost(fs))));
    // SAFETY: upstream accepts a static host; `owner` outlives the parsed
    // config and resolver, and we return only owned project-relative paths.
    let host = unsafe { &*owner.0 };
    let (parsed, _) = tsrs_tsoptions::get_parsed_command_line_of_config_file(
        &absolute(config),
        None,
        None,
        host,
        None,
    );
    let Some(parsed) = parsed else {
        // The checker publishes the configuration error. Do not guess imports
        // from every excluded tool while the program boundary is unavailable.
        return Some(ConfiguredProgram {
            config: config.to_owned(),
            files: BTreeMap::new(),
            types: Vec::new(),
        });
    };
    let options = parsed.parsed_config.compiler_options?;
    let resolver = new_resolver(ResolverOptions::new(host, options));
    let mut queue = VecDeque::from(parsed.parsed_config.file_names.clone());
    let mut files = BTreeMap::new();
    while let Some(path) = queue.pop_front() {
        let relative = path.trim_start_matches('/');
        if relative.split('/').any(|part| part == "node_modules") || files.contains_key(relative) {
            continue;
        }
        let Some(source) = sources.files.get(relative) else {
            continue;
        };
        let mut parsed_inputs = super::plan::inputs(relative, source);
        for specifier in std::mem::take(&mut parsed_inputs.specifiers) {
            if let Ok((resolved, _)) =
                resolver.resolve_module_name(&specifier, &path, ModuleKind::ESNext, None)
            {
                if !resolved.resolved_file_name.is_empty() {
                    queue.push_back(resolved.resolved_file_name.to_owned());
                }
            }
        }
        files.insert(relative.to_owned(), parsed_inputs);
    }
    Some(ConfiguredProgram {
        config: config.to_owned(),
        files,
        types: options.types.clone().unwrap_or_default(),
    })
}

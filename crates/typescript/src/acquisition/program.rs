//! Reuse TypeScript's config parser and module resolver to select the files of
//! each project and the modules they import.
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

use tsrs_core::{arena::Region, ModuleKind};
use tsrs_module::{new_resolver, ResolutionHost, ResolverOptions};
use tsrs_tsoptions::ParseConfigHost;
use tsrs_vfs::FS;

use crate::projects::Definition;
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

/// What one project imports, before its declarations are acquired.
pub(super) struct ConfiguredProgram {
    /// The imports and ambient modules of every authored file it reaches.
    pub files: BTreeMap<String, super::plan::Inputs>,
    pub types: Vec<String>,
}

/// TypeScript's config parser and module resolver over a source capture.
pub(crate) struct Compiler<'a> {
    sources: &'a Sources,
    host: OwnedHost,
}

impl<'a> Compiler<'a> {
    /// `definitions` adds the generated configs to the capture.
    pub(crate) fn new(sources: &'a Sources, definitions: &[Definition]) -> Self {
        let files = sources
            .files
            .iter()
            .map(|(path, source)| (absolute(path), source.clone()))
            .chain(crate::projects::declarations().map(|(path, text)| (absolute(&path), text)))
            .chain(definitions.iter().map(|definition| {
                let path = absolute(&definition.config);
                (path, definition.text.clone())
            }))
            .collect();
        let fs = Arc::new(vfs::SnapshotFs::new(files));
        let host = OwnedHost(Box::into_raw(Box::new(InputHost(fs))));
        Self { sources, host }
    }

    /// Run `read` with the parsed config. `None` if it cannot be parsed: the
    /// checker publishes that error.
    fn parsed<T>(
        &self,
        config: &str,
        read: impl FnOnce(&tsrs_tsoptions::ParsedCommandLine, &'static InputHost) -> T,
    ) -> Option<T> {
        let region = Region::new(1 << 20);
        let _scope = region.enter();
        // SAFETY: upstream accepts a static host; `self` outlives the parsed
        // config and resolver, and callers return only owned data.
        let host = unsafe { &*self.host.0 };
        let (parsed, _) = tsrs_tsoptions::get_parsed_command_line_of_config_file(
            &absolute(config),
            None,
            None,
            host,
            None,
        );
        Some(read(&parsed?, host))
    }

    /// Project-relative files that `config` selects.
    pub(crate) fn files(&self, config: &str) -> Vec<String> {
        self.parsed(config, |parsed, _| {
            let names = parsed.parsed_config.file_names.iter();
            names
                .map(|path| path.trim_start_matches('/').to_owned())
                .collect()
        })
        .unwrap_or_default()
    }

    /// The files of `config` and the local modules they import.
    pub(super) fn program(&self, config: &str) -> ConfiguredProgram {
        self.parsed(config, |parsed, host| {
            let options = parsed.parsed_config.compiler_options?;
            let resolver = new_resolver(ResolverOptions::new(host, options));
            let mut queue = VecDeque::from(parsed.parsed_config.file_names.clone());
            let mut files = BTreeMap::new();
            while let Some(path) = queue.pop_front() {
                let relative = path.trim_start_matches('/');
                if !crate::is_authored_script(relative) || files.contains_key(relative) {
                    continue;
                }
                let Some(source) = self.sources.files.get(relative) else {
                    continue;
                };
                let mut inputs = super::plan::inputs(relative, source);
                for specifier in std::mem::take(&mut inputs.specifiers) {
                    if let Ok((resolved, _)) =
                        resolver.resolve_module_name(&specifier, &path, ModuleKind::ESNext, None)
                    {
                        if !resolved.resolved_file_name.is_empty() {
                            queue.push_back(resolved.resolved_file_name.to_owned());
                        }
                    }
                }
                files.insert(relative.to_owned(), inputs);
            }
            Some(ConfiguredProgram {
                files,
                types: options.types.clone().unwrap_or_default(),
            })
        })
        .flatten()
        .unwrap_or_else(|| ConfiguredProgram {
            files: BTreeMap::new(),
            types: Vec::new(),
        })
    }
}

//! The bundle of one script entry and the module results it was made of.
//!
//! Each stage of a module keeps its last result beside everything it read, so
//! an edit repeats the stages of the changed module and of modules that read
//! its changed exports. Results are replaced, never collected: an entry keeps
//! one per module of its last graph. Failed stages keep nothing.
use salp_bundler::{
    Bundle, BundleChunk, BundleError, BundleInput, ChunkInput, DirectLinkQueries, Externals,
    LinkPlan, LinkQueries, LinkedBody, ModuleAnalysis, ModuleInput, NormalizeInput, ScopedLinkPlan,
};
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Default)]
pub(super) struct EntryOutput {
    /// The last graph and its bundle.
    last: Option<(BundleInput, Bundle)>,
    /// Results per module, in graph order.
    modules: Vec<ModuleOutput>,
}

/// A module as one stage read it: its ID and the bundle's name prefix become
/// part of the generated names.
#[derive(PartialEq, Eq)]
struct Linking {
    module: ModuleInput,
    id: usize,
    prefix: String,
}

impl Linking {
    fn new(module: &ModuleInput, id: usize, prefix: &str) -> Self {
        Self {
            module: module.clone(),
            id,
            prefix: prefix.to_owned(),
        }
    }

    fn is(&self, module: &ModuleInput, id: usize, prefix: &str) -> bool {
        self.id == id && self.prefix == prefix && self.module == *module
    }
}

struct ModuleOutput {
    path: Arc<str>,
    normalized: Option<(NormalizeInput, ModuleInput)>,
    analysis: Option<(Linking, Externals, ModuleAnalysis)>,
    body: Option<(Linking, ScopedLinkPlan, LinkedBody)>,
    chunk: Option<(ChunkInput, BundleChunk)>,
}

impl ModuleOutput {
    fn new(path: &Arc<str>) -> Self {
        Self {
            path: Arc::clone(path),
            normalized: None,
            analysis: None,
            body: None,
            chunk: None,
        }
    }
}

impl EntryOutput {
    pub(super) fn emit(&mut self, graph: &BundleInput) -> Result<Bundle, BundleError> {
        if let Some((last, bundle)) = &self.last {
            if last == graph {
                return Ok(bundle.clone());
            }
        }
        self.align(&graph.modules);
        let requests = salp_bundler::native_chunk_inputs(graph);
        let stages = Stages(RefCell::new(&mut self.modules));
        let bundle = salp_bundler::emit_bundle_with_queries(
            graph,
            Some(&|id| {
                let request = &requests[id];
                Ok((request.outputs[0].clone(), stages.chunk(id, request)?))
            }),
            &stages,
        )?;
        self.last = Some((graph.clone(), bundle.clone()));
        Ok(bundle)
    }

    /// The retained chunk text of the module at `path`, for a test to mark.
    #[cfg(test)]
    pub(super) fn chunk_code_mut(&mut self, path: &str) -> Option<&mut String> {
        let module = self
            .modules
            .iter_mut()
            .find(|module| &*module.path == path)?;
        module.chunk.as_mut().map(|(_, chunk)| &mut chunk.code)
    }

    /// Put the results of `modules` in their order. A module is known by its
    /// path; one new to the graph starts empty.
    fn align(&mut self, modules: &[ModuleInput]) {
        let paths = || modules.iter().map(|module| &module.path);
        if self.modules.iter().map(|module| &module.path).eq(paths()) {
            return;
        }
        let mut kept: HashMap<_, _> = std::mem::take(&mut self.modules)
            .into_iter()
            .map(|module| (Arc::clone(&module.path), module))
            .collect();
        self.modules = paths()
            .map(|path| kept.remove(path).unwrap_or_else(|| ModuleOutput::new(path)))
            .collect();
    }
}

/// The stages of one emission, by module ID.
struct Stages<'a>(RefCell<&'a mut Vec<ModuleOutput>>);

impl Stages<'_> {
    fn chunk(&self, id: usize, request: &ChunkInput) -> Result<BundleChunk, BundleError> {
        let last = &mut self.0.borrow_mut()[id].chunk;
        if let Some((input, chunk)) = last {
            if input == request {
                return Ok(chunk.clone());
            }
        }
        let chunk = salp_bundler::emit_chunk(request)?;
        *last = Some((request.clone(), chunk.clone()));
        Ok(chunk)
    }
}

impl LinkQueries for Stages<'_> {
    fn normalize(&self, input: &NormalizeInput) -> Result<ModuleInput, BundleError> {
        let last = &mut self.0.borrow_mut()[input.id].normalized;
        if let Some((read, module)) = last {
            if read == input {
                return Ok(module.clone());
            }
        }
        let module = DirectLinkQueries.normalize(input)?;
        *last = Some((input.clone(), module.clone()));
        Ok(module)
    }

    fn analyze(
        &self,
        module: &ModuleInput,
        id: usize,
        prefix: &str,
        externals: &Externals,
    ) -> Result<ModuleAnalysis, BundleError> {
        let last = &mut self.0.borrow_mut()[id].analysis;
        if let Some((linking, read, analysis)) = last {
            if linking.is(module, id, prefix) && read == externals {
                return Ok(analysis.clone());
            }
        }
        let analysis = DirectLinkQueries.analyze(module, id, prefix, externals)?;
        *last = Some((
            Linking::new(module, id, prefix),
            externals.clone(),
            analysis.clone(),
        ));
        Ok(analysis)
    }

    fn link(
        &self,
        module: &ModuleInput,
        id: usize,
        prefix: &str,
        plan: &LinkPlan,
    ) -> Result<LinkedBody, BundleError> {
        // A body only reads surfaces named by its own dependency edges, so
        // the exports of an unrelated module never link it again.
        let surfaces = module
            .dependencies
            .values()
            .flatten()
            .map(|&id| (id, Arc::clone(&plan.surfaces[id])))
            .collect();
        let externals = plan
            .externals
            .iter()
            .filter(|((source, _), _)| module.dependencies.get(source).is_some_and(Option::is_none))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        let scoped = ScopedLinkPlan {
            surfaces,
            externals,
        };
        let last = &mut self.0.borrow_mut()[id].body;
        if let Some((linking, read, body)) = last {
            if linking.is(module, id, prefix) && *read == scoped {
                return Ok(body.clone());
            }
        }
        let body = salp_bundler::link_module_scoped(module, id, prefix, &scoped)?;
        *last = Some((Linking::new(module, id, prefix), scoped, body.clone()));
        Ok(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use camino::Utf8Path;
    use salp_bundler::ModuleOptions;
    use std::collections::{BTreeMap, BTreeSet};

    fn module(path: &str, source: &str, dependencies: &[(&str, usize)]) -> ModuleInput {
        let compiled = ModuleOptions::standard(true)
            .compile(Utf8Path::new(path), source, &BTreeSet::new())
            .unwrap();
        ModuleInput {
            path: Arc::from(path),
            computed: compiled.computed,
            has_default_export: compiled.has_default_export,
            code: compiled.code,
            map: compiled.map,
            exports: compiled.exports,
            link_template: compiled.link_template,
            dependencies: Arc::new(
                dependencies
                    .iter()
                    .map(|&(specifier, id)| (specifier.to_owned(), Some(id)))
                    .collect::<BTreeMap<_, _>>(),
            ),
        }
    }

    fn graph(modules: Vec<ModuleInput>, order: Vec<usize>, native: bool) -> BundleInput {
        BundleInput {
            source_entry: modules[0].path.as_ref().into(),
            modules,
            order,
            cyclic: false,
            native,
            imports: BTreeSet::new(),
            entry: 0,
            options: Default::default(),
        }
    }

    /// Emit `graph`, check it against a cold bundle, and return the paths whose
    /// linked body and whose chunk were made again.
    fn remade(output: &mut EntryOutput, graph: &BundleInput) -> (Vec<String>, Vec<String>) {
        type Made = (Option<LinkedBody>, Option<*const u8>);
        let made = |output: &EntryOutput| -> BTreeMap<String, Made> {
            let modules = output.modules.iter().map(|module| {
                let body = module.body.as_ref().map(|(_, _, body)| body.clone());
                let chunk = module.chunk.as_ref().map(|(_, chunk)| chunk.code.as_ptr());
                (module.path.to_string(), (body, chunk))
            });
            modules.collect()
        };
        let before = made(output);
        let bundle = output.emit(graph).unwrap();
        assert_eq!(bundle, salp_bundler::emit_bundle(graph).unwrap());
        let (mut bodies, mut chunks) = (Vec::new(), Vec::new());
        for (path, (body, chunk)) in made(output) {
            let (old_body, old_chunk) = before.get(&path).cloned().unwrap_or_default();
            let same = match (&old_body, &body) {
                (Some(old), Some(new)) => Arc::ptr_eq(&old.code, &new.code),
                (old, new) => old.is_none() && new.is_none(),
            };
            if !same {
                bodies.push(path.clone());
            }
            if old_chunk != chunk {
                chunks.push(path);
            }
        }
        (bodies, chunks)
    }

    const MAIN: &str = "BP/scripts/main.ts";
    const A: &str = "BP/scripts/a.ts";
    const B: &str = "BP/scripts/b.ts";
    const EXTRA: &str = "BP/scripts/extra.ts";

    fn paths(paths: &[&str]) -> Vec<String> {
        paths.iter().map(|path| path.to_string()).collect()
    }

    #[test]
    fn a_chunk_is_emitted_again_only_when_its_own_module_or_routes_change() {
        let main = |a| {
            module(
                MAIN,
                "export const load = () => import('./a.js');",
                &[("./a.js", a)],
            )
        };
        let mut output = EntryOutput::default();
        let mut input = graph(
            vec![
                main(1),
                module(A, "export const a = 1;", &[]),
                module(B, "export const b = 2;", &[]),
            ],
            vec![1, 2, 0],
            true,
        );
        let all = paths(&[A, B, MAIN]);
        assert_eq!(remade(&mut output, &input), (all.clone(), all));
        assert_eq!(remade(&mut output, &input), (vec![], vec![]));

        input.modules[1] = module(A, "export const a = 42;", &[]);
        assert_eq!(remade(&mut output, &input), (paths(&[A]), paths(&[A])));

        // Another export name of a module nobody imports leaves its peers.
        input.modules[2] = module(B, "export const renamed = 2;", &[]);
        assert_eq!(remade(&mut output, &input), (paths(&[B]), paths(&[B])));

        // A module before the others moves their IDs. Local routes keep every
        // unchanged chunk; bodies name their bindings by ID.
        input
            .modules
            .insert(1, module(EXTRA, "export const extra = 3;", &[]));
        input.modules[0] = main(2);
        input.order = vec![1, 2, 3, 0];
        let (bodies, chunks) = remade(&mut output, &input);
        assert_eq!(bodies, paths(&[A, B, EXTRA, MAIN]));
        assert_eq!(chunks, paths(&[EXTRA]));

        // A module without a known interface is analyzed, once.
        input.modules[1].exports = None;
        assert_eq!(
            remade(&mut output, &input),
            (paths(&[EXTRA]), paths(&[EXTRA]))
        );
        assert!(output.modules[1].analysis.is_some());
        assert!(output.modules[2].analysis.is_none());

        // The entry may move, and a removed module leaves nothing behind.
        input.modules.swap(0, 3);
        input.entry = 3;
        input.order = vec![1, 2, 0, 3];
        remade(&mut output, &input);
        input.modules.remove(1);
        input.modules[2] = main(1);
        input.entry = 2;
        input.order = vec![0, 1, 2];
        remade(&mut output, &input);
        assert_eq!(output.modules.len(), 3);
    }

    #[test]
    fn flat_bodies_are_kept_until_an_export_they_read_changes() {
        let source = "import {value} from './leaf.js'; export const check = () => value;";
        let leaf = "BP/scripts/leaf.ts";
        let mut input = graph(
            vec![
                module(MAIN, source, &[("./leaf.js", 1)]),
                module(leaf, "export const value = 1;", &[]),
            ],
            vec![1, 0],
            false,
        );
        let mut output = EntryOutput::default();
        assert_eq!(remade(&mut output, &input).0, paths(&[leaf, MAIN]));
        input.modules[1] = module(leaf, "export const value = 2;", &[]);
        assert_eq!(remade(&mut output, &input).0, paths(&[leaf]));

        // A missing export fails every time until it returns.
        input.modules[1] = module(leaf, "export const other = 3;", &[]);
        for _ in 0..2 {
            let error = output.emit(&input).unwrap_err().to_string();
            assert!(error.contains("does not export `value`"), "{error}");
        }
        input.modules[1] = module(leaf, "const n = 4; export { n as value };", &[]);
        remade(&mut output, &input);
        // The binding behind the export moved, so its importer follows.
        input.modules[1] = module(leaf, "const m = 0, n = 5; export { n as value };", &[]);
        assert_eq!(remade(&mut output, &input).0, paths(&[leaf, MAIN]));
    }

    #[test]
    fn default_exports_are_normalized_once_per_module_text() {
        let source = "import value from './leaf.js'; export const check = () => value;";
        let leaf = "BP/scripts/leaf.ts";
        let mut input = graph(
            vec![
                module(MAIN, source, &[("./leaf.js", 1)]),
                module(leaf, "export default 1;", &[]),
            ],
            vec![1, 0],
            false,
        );
        let normalized = |output: &EntryOutput| {
            let (_, module) = output.modules[1].normalized.as_ref().unwrap();
            Arc::clone(&module.code)
        };
        let mut output = EntryOutput::default();
        remade(&mut output, &input);
        let first = normalized(&output);
        input.modules[0] = module(MAIN, &format!("{source} check();"), &[("./leaf.js", 1)]);
        assert_eq!(remade(&mut output, &input).0, paths(&[MAIN]));
        assert!(Arc::ptr_eq(&first, &normalized(&output)));
        input.modules[1] = module(leaf, "export default 2;", &[]);
        assert_eq!(remade(&mut output, &input).0, paths(&[leaf]));
        assert!(!Arc::ptr_eq(&first, &normalized(&output)));
    }
}

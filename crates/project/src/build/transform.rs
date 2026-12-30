//! Transform-level application.

use std::collections::{BTreeSet, HashMap};

use salp_fs::{FileId, PathKey};
use salp_pipeline::ModuleContent;

use crate::graph::{ModuleGraph, ModuleNode};

use super::types::{BuildError, BuildPipeline};
use salp_pipeline::TransformCx;

/// What a module's transformers made of it.
struct Transformed {
    content: ModuleContent,
    omit_file: bool,
    omitted_deps: BTreeSet<PathKey>,
}

/// Run one graph level. Its modules only read modules of earlier levels, so
/// they run on all cores and apply once all of them are done.
pub(crate) fn apply_transform_level(
    graph: &mut ModuleGraph,
    level: &[FileId],
    pipeline: &dyn BuildPipeline,
) -> Result<(), BuildError> {
    let mut active = Vec::with_capacity(level.len());
    for &id in level {
        let node = graph
            .node_at(id)
            .ok_or_else(|| BuildError::Other(format!("missing module {}", graph.path_of(id))))?;
        if !node.transformers.is_empty() {
            active.push(id);
        } else if node.transform_omitted || !node.omitted_dependencies.is_empty() {
            graph.set_transform_omissions(id, false, BTreeSet::new());
        }
    }
    let inputs = open_inputs(graph, &active);
    let transformed = transform_each(&active, |id| {
        let node = graph.node_at(id).expect("active node exists");
        transform_module(graph, id, node, &inputs, pipeline)
    })?;
    drop(inputs);
    for (id, transformed) in active.into_iter().zip(transformed) {
        let node = graph.node_at_mut(id).expect("evaluated node exists");
        node.content = transformed.content;
        node.passthrough = false;
        graph.set_transform_omissions(id, transformed.omit_file, transformed.omitted_deps);
    }
    Ok(())
}

/// Source text the modules of a level read from others, parsed once for all of
/// them and dropped with the level.
fn open_inputs(graph: &ModuleGraph, active: &[FileId]) -> HashMap<FileId, ModuleContent> {
    let mut sources: Vec<_> = active
        .iter()
        .flat_map(|&id| graph.references_of(id))
        .copied()
        .filter(|&id| {
            graph
                .node_at(id)
                .is_some_and(|node| matches!(node.content, ModuleContent::Source { .. }))
        })
        .collect();
    sources.sort_unstable();
    sources.dedup();
    let open = |id: FileId| {
        (
            id,
            graph.node_at(id).expect("a filtered node").content.opened(),
        )
    };
    #[cfg(feature = "native")]
    if sources.len() >= super::PARALLEL_MODULES {
        use rayon::prelude::*;
        return sources.into_par_iter().map(open).collect();
    }
    sources.into_iter().map(open).collect()
}

/// Modules per thread below which starting it, and the script engine it may
/// need, costs more than it saves.
#[cfg(feature = "native")]
const MODULES_PER_THREAD: usize = 8;

/// Transform `modules` in order, or give the first error in that order.
///
/// Script engines belong to a thread and keep the variables of the extensions
/// they ran. These threads end with the level, so no run sees what another
/// one, perhaps already superseded, left behind.
#[cfg(feature = "native")]
fn transform_each(
    modules: &[FileId],
    transform: impl Fn(FileId) -> Result<Transformed, BuildError> + Sync,
) -> Result<Vec<Transformed>, BuildError> {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    let threads = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(modules.len() / MODULES_PER_THREAD);
    if threads < 2 {
        return modules.iter().map(|&id| transform(id)).collect();
    }
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let work = || {
        let mut results = Vec::new();
        while !failed.load(Ordering::Relaxed) {
            let index = next.fetch_add(1, Ordering::Relaxed);
            let Some(&id) = modules.get(index) else {
                break;
            };
            let result = transform(id);
            if result.is_err() {
                failed.store(true, Ordering::Relaxed);
            }
            results.push((index, result));
        }
        results
    };
    let mut results = std::thread::scope(|scope| {
        let helpers: Vec<_> = (1..threads).map(|_| scope.spawn(work)).collect();
        let mut results = work();
        for helper in helpers {
            match helper.join() {
                Ok(others) => results.extend(others),
                Err(panic) => std::panic::resume_unwind(panic),
            }
        }
        results
    });
    // Modules are taken in order, so everything before a failed one ran.
    results.sort_unstable_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, result)| result).collect()
}

#[cfg(not(feature = "native"))]
fn transform_each(
    modules: &[FileId],
    transform: impl Fn(FileId) -> Result<Transformed, BuildError>,
) -> Result<Vec<Transformed>, BuildError> {
    modules.iter().map(|&id| transform(id)).collect()
}

/// Run a module's transformers. Pure builtins read pre-resolved dependency
/// ids directly from the graph without cloning into intermediate maps; custom
/// transformers execute at their exact position in the chain.
fn transform_module(
    graph: &ModuleGraph,
    id: FileId,
    node: &ModuleNode,
    inputs: &HashMap<FileId, ModuleContent>,
    pipeline: &dyn BuildPipeline,
) -> Result<Transformed, BuildError> {
    let input = |id: FileId| {
        let read = || graph.node_at(id).map(|dep| &dep.content);
        inputs.get(&id).or_else(read)
    };
    // Every stage reads the same parse.
    let mut content = node.content.opened();
    let mut omit_file = false;
    let mut omitted_deps = BTreeSet::new();
    for (stage, transformer) in node.transformers.iter().enumerate() {
        pipeline.registry().check_cancelled()?;
        let arg_ids = graph.stage_args_of(id, stage);
        let pure = salp_pipeline::BuiltinTransform::from_name(&transformer.name).filter(|_| {
            pipeline
                .registry()
                .is_builtin_transformer(&transformer.name)
        });
        if let Some(operation) = pure {
            let deps = arg_ids.iter().filter_map(|&dep_id| {
                input(dep_id).map(|content| (graph.path_of(dep_id).as_str(), content))
            });
            content = operation
                .apply_direct(
                    content,
                    &transformer.options,
                    deps,
                    &mut omit_file,
                    |dep_path| {
                        omitted_deps.insert(PathKey::from(dep_path));
                    },
                )
                .map_err(|error| salp_pipeline::PipelineError::other(error.to_string()))?;
        } else {
            let path = graph.path_of(id);
            let arguments: Vec<String> = arg_ids
                .iter()
                .map(|&dep_id| graph.path_of(dep_id).to_string())
                .collect();
            // Dependency map stores transformed content handles only.
            let dependencies: HashMap<_, _> = arg_ids
                .iter()
                .filter_map(|&dep_id| {
                    input(dep_id)
                        .map(|content| (graph.path_of(dep_id).to_string(), content.clone()))
                })
                .collect();
            // A file slot names a file that must exist; files found
            // through `reads` need not be modules.
            let file_slots = transformer
                .argument_values
                .as_deref()
                .is_some_and(|values| {
                    pipeline
                        .registry()
                        .transformer_binding(&transformer.name)
                        .is_some_and(|binding| binding.has_file_arguments(values))
                });
            if file_slots {
                if let Some(dependency) = arguments
                    .iter()
                    .find(|path| !dependencies.contains_key(*path))
                {
                    return Err(salp_pipeline::PipelineError::other(format!(
                        "{path}: transformer `@{}` input `{dependency}` does not exist",
                        transformer.name
                    ))
                    .into());
                }
            }
            let mut session = salp_pipeline::TransformSession {
                dependencies,
                ..Default::default()
            };
            let mut cx = TransformCx::new(
                path.as_str(),
                &arguments,
                &transformer.options,
                &mut session,
            );
            cx.argument_values = transformer.argument_values.as_deref();
            content = pipeline
                .registry()
                .transform(&transformer.name, content, &mut cx)?;
            omit_file |= session.omit_file;
            omitted_deps.extend(session.omitted_deps.into_iter().map(PathKey::from));
        }
    }
    Ok(Transformed {
        content,
        omit_file,
        omitted_deps,
    })
}

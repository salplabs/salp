//! Small synchronous JavaScript host backed by QuickJS.
//!
//! This backend implements Salp's native synchronous JavaScript ABI. Salp bundles
//! relative imports before this host sees a module, so the host only needs to
//! evaluate a self-contained source wrapper and retain its exports.

use rquickjs::{
    context::EvalOptions, function::Args, qjs, Array, CatchResultExt, CaughtError, Context, Ctx,
    Function, IntoJs, Object, Persistent, Result as JsResult, Runtime, TypedArray, Value,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::module_prepare::prepare_module;
use crate::{
    module_key, script_url, GeneratedFile, GeneratorOutput, InvocationContext, InvocationInput,
    PreparedModule, ScriptError, ScriptInteropError, ScriptValue, VirtualFile,
};

const MAX_STACK_SIZE: usize = 256 * 1024;
const MAX_MEMORY: usize = 64 * 1024 * 1024;

/// Run `callback` in the context with a full stack. QuickJS measures
/// `MAX_STACK_SIZE` from where its runtime was created, and rquickjs moves that
/// point only with its `parallel` feature. A thread keeps its host, so a call
/// from a deeper place than the first one would get less.
fn enter<R>(context: &Context, callback: impl FnOnce(Ctx<'_>) -> R) -> R {
    context.with(|ctx| {
        // SAFETY: `ctx` is a live context, entered on the only thread of its runtime.
        unsafe { qjs::JS_UpdateStackTop(qjs::JS_GetRuntime(ctx.as_raw().as_ptr())) };
        callback(ctx)
    })
}

/// A single-threaded QuickJS host. Callers pool one host per worker thread.
pub struct JavaScriptHost {
    runtime: Runtime,
    context: Context,
    module_paths: HashMap<String, String>,
    prepared_modules: HashMap<String, PreparedModule>,
    /// Modules that evaluated code others share, which outlives them.
    sharing: std::collections::HashSet<String>,
    handles: HashMap<String, CachedModule>,
    // Callers may reuse a source allocation with different bytes between calls.
    fast_prepare: Option<(String, PreparedModule)>,
    helpers: Option<RuntimeHelpers>,
    /// Hooks (module key, export) that read too many members through
    /// document views; they receive `JSON.parse` output instead.
    text_hooks: std::collections::HashSet<(String, String)>,
}

/// Member reads through view traps above which one call of a hook switches
/// that hook to text input: QuickJS proxies cost more per read than
/// `JSON.parse` costs per value, and enumerating one validates every key.
const VIEW_READ_BUDGET: u32 = 512;

struct CachedModule {
    hooks: HashMap<String, Persistent<Function<'static>>>,
    default: Option<Persistent<Value<'static>>>,
}

struct RuntimeHelpers {
    reset_ctx: Persistent<Function<'static>>,
    run_hook: Persistent<Function<'static>>,
    build_scope: Persistent<Object<'static>>,
    state: Persistent<Value<'static>>,
    // The empty input object is never exposed directly to user code; it is
    // captured by a fresh per-call ctx bridge, so reusing it is safe.
    empty_input: Persistent<Value<'static>>,
}

impl JavaScriptHost {
    /// Select the current invocation's cancellation flag, including module setup.
    pub fn set_cancellation_flag(&mut self, flag: Option<Arc<AtomicBool>>) {
        self.runtime.set_interrupt_handler(flag.map(|flag| {
            Box::new(move || flag.load(Ordering::Acquire)) as rquickjs::runtime::InterruptHandler
        }));
    }

    pub fn new() -> Self {
        let runtime = Runtime::new().expect("failed to create QuickJS runtime");
        runtime.set_max_stack_size(MAX_STACK_SIZE);
        runtime.set_memory_limit(MAX_MEMORY);
        let context = Context::full(&runtime).expect("failed to create QuickJS context");
        Self {
            runtime,
            context,
            module_paths: HashMap::new(),
            prepared_modules: HashMap::new(),
            sharing: std::collections::HashSet::new(),
            handles: HashMap::new(),
            fast_prepare: None,
            helpers: None,
            text_hooks: std::collections::HashSet::new(),
        }
    }

    #[allow(clippy::result_large_err)]
    pub fn call_value(
        &mut self,
        path: &str,
        source: &str,
        export: &str,
        args: &[ScriptValue],
        context: &InvocationContext,
    ) -> Result<(ScriptValue, InvocationContext), ScriptError> {
        let module = self.prepare(path, source)?;
        self.invoke_value(&module, export, args, context)
    }

    /// Invoke a hook whose ABI is explicitly context-free. These hooks do not
    /// receive a trailing `ctx` argument and do not allocate or inspect the
    /// invocation state bridge.
    #[allow(clippy::result_large_err)]
    pub fn call_value_without_context(
        &mut self,
        path: &str,
        source: &str,
        export: &str,
        args: &[ScriptValue],
    ) -> Result<ScriptValue, ScriptError> {
        self.call_optional_value_without_context(path, source, export, args)
            .map(|value| value.unwrap_or_else(|| ScriptValue::Json("null".into())))
    }

    /// Distinguish an undefined hook result from an explicit JSON null.
    #[allow(clippy::result_large_err)]
    pub fn call_optional_value_without_context(
        &mut self,
        path: &str,
        source: &str,
        export: &str,
        args: &[ScriptValue],
    ) -> Result<Option<ScriptValue>, ScriptError> {
        let module = self.prepare(path, source)?;
        self.invoke_without_context(&module, export, args)
    }

    #[allow(clippy::result_large_err)]
    pub fn call_generator(
        &mut self,
        path: &str,
        source: &str,
    ) -> Result<GeneratorOutput, ScriptError> {
        let module = self.prepare(path, source)?;
        self.invoke_generator(&module)
    }

    #[allow(clippy::result_large_err)]
    pub fn prepare(&mut self, path: &str, source: &str) -> Result<PreparedModule, ScriptError> {
        if let Some((cached_source, module)) = &self.fast_prepare {
            if cached_source == source && module.path == path {
                return Ok(module.clone());
            }
        }

        let key = module_key(path, source);
        if let Some(previous) = self.module_paths.insert(path.to_owned(), key.clone()) {
            if previous != key {
                // Its handles go below; restoring this source must load it again.
                self.fast_prepare = None;
                if !self.sharing.contains(&previous) {
                    self.prepared_modules.remove(&previous);
                }
                self.handles.remove(&previous);
                // The registry holds the old version's exports (a generator's
                // whole Collection); left there, every rerun of a changed
                // script grows the heap until it hits its limit.
                let release = format!(
                    "if (globalThis.__salp_modules) delete globalThis.__salp_modules[{previous:?}];"
                );
                enter(&self.context, |ctx| {
                    let _ = ctx.eval::<(), _>(release.as_str());
                });
            }
        }

        if self.helpers.is_none() {
            let result = enter(&self.context, |ctx| {
                Helpers::Runtime
                    .install(&ctx)
                    .catch(&ctx)
                    .map_err(|error| crate::ScriptInteropError::from(caught_message(&error)))
                    .and_then(|_| cache_runtime_helpers(&ctx))
            });
            self.helpers =
                Some(result.map_err(|error| {
                    ScriptError::from_javascript(path, source, error.to_string())
                })?);
        }

        if !self.handles.contains_key(&key) {
            let prepared = prepare_module(source, &key)
                .map_err(|error| ScriptError::from_javascript(path, source, error.to_string()))?;
            let module = PreparedModule {
                key: key.clone(),
                path: path.to_owned(),
                source: prepared.into(),
            };
            self.prepared_modules.insert(key.clone(), module.clone());
            let (result, shares) = enter(&self.context, |ctx| {
                let before = shared_modules(&ctx);
                let result = ctx
                    .eval_with_options::<Value<'_>, _>(&*module.source, script_options(&key))
                    .catch(&ctx)
                    .map_err(|error| crate::ScriptInteropError::from(caught_message(&error)))
                    .and_then(|value| cache_module_handles(&ctx, value));
                (result, shared_modules(&ctx) > before)
            });
            if shares {
                self.sharing.insert(key.clone());
            }
            let cached = match result {
                Ok(cached) => cached,
                Err(error) => {
                    let error =
                        ScriptError::in_module(&module, &self.prepared_modules, error.to_string());
                    if !self.sharing.contains(&key) {
                        self.prepared_modules.remove(&key);
                    }
                    return Err(error);
                }
            };
            self.handles.insert(key.clone(), cached);
        }

        let module = self.prepared_modules[&key].clone();
        self.fast_prepare = Some((source.to_owned(), module.clone()));
        Ok(module)
    }

    #[allow(clippy::result_large_err)]
    pub fn invoke_value(
        &mut self,
        module: &PreparedModule,
        export: &str,
        args: &[ScriptValue],
        context: &InvocationContext,
    ) -> Result<(ScriptValue, InvocationContext), ScriptError> {
        if export == "__salp_default_value" {
            return self.invoke_default_value(module, context);
        }
        let input_context = InvocationInput {
            dependencies: &context.dependency,
            allow_virtual_files: context.allow_virtual_files,
            finalize: context.finalize,
        };
        let cached = self.handles.get(&module.key).ok_or_else(|| {
            ScriptError::in_module(
                module,
                &self.prepared_modules,
                "prepared module handles are unavailable",
            )
        })?;
        let helpers = self.helpers.as_ref().ok_or_else(|| {
            ScriptError::in_module(
                module,
                &self.prepared_modules,
                "runtime helpers are unavailable",
            )
        })?;
        let reset_ctx = helpers.reset_ctx.clone();
        let run_hook = helpers.run_hook.clone();
        let state = helpers.state.clone();
        let empty_input = helpers.empty_input.clone();
        let hook = (module.key.clone(), export.to_owned());
        let views = !self.text_hooks.contains(&hook);

        let result = enter(&self.context, |ctx| {
            // Reads left by an earlier call that failed, or that does not count them,
            // are not this hook's.
            view_reads(&ctx);
            let input_value = if input_context.dependencies.is_empty()
                && !input_context.allow_virtual_files
                && !input_context.finalize
            {
                empty_input
                    .clone()
                    .restore(&ctx)
                    .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?
            } else {
                invocation_input_to_js(&ctx, &input_context, views)?
            };
            let reset_ctx = reset_ctx
                .clone()
                .restore(&ctx)
                .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
            let ctx_value: Value = reset_ctx
                .call((input_value,))
                .catch(&ctx)
                .map_err(|error| crate::ScriptInteropError::from(caught_message(&error)))?;
            let state_value = state
                .clone()
                .restore(&ctx)
                .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;

            let value = if export == "__salp_default_value" {
                cached
                    .default
                    .as_ref()
                    .ok_or_else(|| "module has no default export".to_owned())?
                    .clone()
                    .restore(&ctx)
                    .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?
            } else {
                let function = cached
                    .hooks
                    .get(export)
                    .ok_or_else(|| format!("missing JavaScript export `{export}`"))?
                    .clone()
                    .restore(&ctx)
                    .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
                let mut js_args = Args::new(ctx.clone(), args.len() + 2);
                // `__salp_run_build_hook(services, hook, ...args)` scopes the
                // `@salp/build` imports to this call.
                js_args
                    .push_arg(ctx_value)
                    .map_err(|error| format!("failed to pass JavaScript context: {error}"))?;
                js_args
                    .push_arg(function)
                    .map_err(|error| format!("failed to pass JavaScript hook: {error}"))?;
                for argument in args {
                    let value = script_value_to_js(&ctx, argument, views).map_err(|error| {
                        format!("failed to convert JavaScript argument: {error}")
                    })?;
                    js_args
                        .push_arg(value)
                        .map_err(|error| format!("failed to pass JavaScript argument: {error}"))?;
                }
                let result = run_hook
                    .restore(&ctx)
                    .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?
                    .call_arg::<Value<'_>>(js_args)
                    .catch(&ctx);
                if result.is_err() {
                    // An interrupt skips the helper's `finally`, so clear the
                    // scope here; the next hook must not see these services.
                    helpers
                        .build_scope
                        .clone()
                        .restore(&ctx)
                        .and_then(|scope| scope.set("current", Value::new_undefined(ctx.clone())))
                        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
                }
                result.map_err(|error| crate::ScriptInteropError::from(caught_message(&error)))?
            };

            if value.is_promise() {
                return Err(ScriptInteropError::bridge(
                    "JavaScript hooks must be synchronous",
                ));
            }

            // Only the hook's own reads count; writing the result reads too.
            let reads = view_reads(&ctx);
            let value = script_value_from_js(&ctx, value)?;
            let state = invocation_state_from_js(&ctx, state_value, context)?;
            Ok::<_, ScriptInteropError>(((value, state), reads))
        });
        let result = result.map(|(result, reads)| {
            if views && reads > VIEW_READ_BUDGET {
                self.text_hooks.insert(hook);
            }
            result
        });

        let (value, state) = result.map_err(|error| {
            ScriptError::in_module(module, &self.prepared_modules, error.to_string())
        })?;

        Ok((value, state))
    }

    #[allow(clippy::result_large_err)]
    fn invoke_without_context(
        &mut self,
        module: &PreparedModule,
        export: &str,
        args: &[ScriptValue],
    ) -> Result<Option<ScriptValue>, ScriptError> {
        let cached = self.handles.get(&module.key).ok_or_else(|| {
            ScriptError::in_module(
                module,
                &self.prepared_modules,
                "prepared module handles are unavailable",
            )
        })?;
        let result = enter(&self.context, |ctx| {
            let function = cached
                .hooks
                .get(export)
                .ok_or_else(|| format!("missing JavaScript export `{export}`"))?
                .clone()
                .restore(&ctx)
                .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
            let mut js_args = Args::new(ctx.clone(), args.len());
            for argument in args {
                let value = script_value_to_js(&ctx, argument, true)
                    .map_err(|error| format!("failed to convert JavaScript argument: {error}"))?;
                js_args
                    .push_arg(value)
                    .map_err(|error| format!("failed to pass JavaScript argument: {error}"))?;
            }
            let value = function
                .call_arg::<Value<'_>>(js_args)
                .catch(&ctx)
                .map_err(|error| crate::ScriptInteropError::from(caught_message(&error)))?;
            if value.is_promise() {
                return Err(ScriptInteropError::bridge(
                    "JavaScript hooks must be synchronous",
                ));
            }
            if value.is_undefined() {
                Ok(None)
            } else {
                script_value_from_js(&ctx, value).map(Some)
            }
        });
        result.map_err(|error| {
            ScriptError::in_module(module, &self.prepared_modules, error.to_string())
        })
    }

    #[allow(clippy::result_large_err)]
    fn invoke_default_value(
        &mut self,
        module: &PreparedModule,
        context: &InvocationContext,
    ) -> Result<(ScriptValue, InvocationContext), ScriptError> {
        let default = self
            .handles
            .get(&module.key)
            .and_then(|cached| cached.default.clone())
            .ok_or_else(|| {
                ScriptError::in_module(
                    module,
                    &self.prepared_modules,
                    "module has no default export",
                )
            })?;
        let result = enter(&self.context, |ctx| {
            let value = default
                .restore(&ctx)
                .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
            if value.is_promise() {
                return Err(ScriptInteropError::bridge(
                    "JavaScript hooks must be synchronous",
                ));
            }
            script_value_from_js(&ctx, value)
        });
        let value = result.map_err(|error| {
            ScriptError::in_module(module, &self.prepared_modules, error.to_string())
        })?;
        Ok((value, context.clone_without_dependencies()))
    }

    #[allow(clippy::result_large_err)]
    fn invoke_generator(
        &mut self,
        module: &PreparedModule,
    ) -> Result<GeneratorOutput, ScriptError> {
        let default = self
            .handles
            .get(&module.key)
            .and_then(|cached| cached.default.clone())
            .ok_or_else(|| {
                ScriptError::in_module(
                    module,
                    &self.prepared_modules,
                    "module has no default export",
                )
            })?;
        let result = enter(&self.context, |ctx| {
            let value = default
                .restore(&ctx)
                .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
            if value.is_promise() {
                return Err(ScriptInteropError::bridge(
                    "JavaScript hooks must be synchronous",
                ));
            }
            generator_output_from_js(&ctx, value)
        });
        result.map_err(|error| {
            ScriptError::in_module(module, &self.prepared_modules, error.to_string())
        })
    }
}

impl Default for JavaScriptHost {
    fn default() -> Self {
        Self::new()
    }
}

fn invocation_state_from_js<'js>(
    ctx: &Ctx<'js>,
    state_value: Value<'js>,
    context: &InvocationContext,
) -> Result<InvocationContext, ScriptInteropError> {
    let mut next = context.clone_without_dependencies();
    let state = state_value
        .into_object()
        .ok_or_else(|| "invalid invocation state".to_owned())?;
    let passthrough: bool = state
        .get("passthrough")
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    let omit_file: bool = state
        .get("omitFile")
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    next.passthrough |= passthrough;
    next.omit_file |= omit_file;

    let omit_dependencies: Array = state
        .get("omitDependencies")
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    for index in 0..omit_dependencies.len() {
        let dependency: String = omit_dependencies
            .get(index)
            .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
        next.omit_dependencies.push(dependency);
    }

    let transformers: Array = state
        .get("transformers")
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    let mut next_transformers = Vec::with_capacity(transformers.len());
    for index in 0..transformers.len() {
        let name: String = transformers
            .get(index)
            .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
        next_transformers.push(name);
    }
    next.transformers = next_transformers;

    let reads: Array = state
        .get("reads")
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    for index in 0..reads.len() {
        let path: String = reads
            .get(index)
            .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
        next.reads.push(path);
    }

    let virtual_files: Array = state
        .get("virtualFiles")
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    for index in 0..virtual_files.len() {
        let value: Value = virtual_files
            .get(index)
            .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
        let file = value
            .into_object()
            .ok_or_else(|| "invalid virtual file".to_owned())?;
        let path: String = file
            .get("path")
            .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
        let content: Value = file
            .get("content")
            .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
        let content = match script_value_from_js(ctx, content)? {
            ScriptValue::Text(value) => value.into_bytes(),
            ScriptValue::Bytes(bytes) => bytes,
            ScriptValue::Json(_) | ScriptValue::Document(_) => {
                return Err(ScriptInteropError::bridge(
                    "virtual file content must be a string or Uint8Array",
                ))
            }
        };
        next.virtual_files.push(VirtualFile { path, content });
    }
    Ok(next)
}

fn generator_output_from_js<'js>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
) -> Result<GeneratorOutput, ScriptInteropError> {
    let Some(object) = value.as_object() else {
        return script_value_from_js(ctx, value).map(GeneratorOutput::Value);
    };
    let marker: Value = object
        .get("__salp_collection")
        .catch(ctx)
        .map_err(|error| ScriptInteropError::bridge(caught_message(&error)))?;
    if marker.as_bool() != Some(true) {
        return script_value_from_js(ctx, value).map(GeneratorOutput::Value);
    }

    let files_value: Value = object
        .get("__files")
        .catch(ctx)
        .map_err(|error| ScriptInteropError::bridge(caught_message(&error)))?;
    let files = files_value.as_array().ok_or_else(|| {
        ScriptInteropError::bridge("generator Collection entries must be an array")
    })?;
    // Serialization may call user code that changes the original array.
    let entries = (0..files.len())
        .map(|index| files.get::<Value>(index))
        .collect::<JsResult<Vec<_>>>()
        .catch(ctx)
        .map_err(|error| ScriptInteropError::bridge(caught_message(&error)))?;
    // Snapshot fields too: serializing one file can change a later entry.
    let mut fields = Vec::with_capacity(entries.len());
    for file_value in entries {
        let file = file_value
            .as_object()
            .ok_or_else(|| "generator Collection entry is missing `path`".to_owned())?;
        let path_value: Value = file
            .get("path")
            .catch(ctx)
            .map_err(|error| ScriptInteropError::bridge(caught_message(&error)))?;
        let content: Value = file
            .get("content")
            .catch(ctx)
            .map_err(|error| ScriptInteropError::bridge(caught_message(&error)))?;
        let transformers_value: Value = file
            .get("transformers")
            .catch(ctx)
            .map_err(|error| ScriptInteropError::bridge(caught_message(&error)))?;
        let path = path_value
            .as_string()
            .and_then(|value| value.to_string().ok())
            .ok_or_else(|| "generator Collection entry is missing `path`".to_owned())?;
        let mut transformers = Vec::new();
        if let Some(values) = transformers_value.as_array() {
            transformers.reserve(values.len());
            for index in 0..values.len() {
                let value: Value = values.get(index).map_err(|e| e.to_string())?;
                if let Some(value) = value.as_string() {
                    transformers.push(value.to_string().map_err(|e| e.to_string())?);
                }
            }
        }
        fields.push((path, content, transformers));
    }
    let mut generated = Vec::with_capacity(fields.len());
    for (path, content, transformers) in fields {
        generated.push(GeneratedFile {
            path,
            content: script_value_from_js(ctx, content)?,
            transformers,
        });
    }
    Ok(GeneratorOutput::Collection(generated))
}

fn script_value_from_js<'js>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
) -> Result<ScriptValue, ScriptInteropError> {
    if let Some(bytes) = direct_bytes(&value) {
        return Ok(ScriptValue::Bytes(bytes));
    }
    if let Some(value) = value.as_string() {
        return value
            .to_string()
            .map(ScriptValue::Text)
            .map_err(|error| crate::ScriptInteropError::from(error.to_string()));
    }
    json_text_from_js(ctx, value).map(ScriptValue::Json)
}

/// The message of a caught error, worded as in browsers. A thrown string is
/// its own message; any other value that is no `Error` is written as JSON.
pub(crate) fn caught_message(error: &CaughtError<'_>) -> String {
    let CaughtError::Value(value) = error else {
        return error.to_string();
    };
    if let Some(text) = value.as_string().and_then(|text| text.to_string().ok()) {
        return text;
    }
    let ctx = value.ctx();
    let text = ctx.json_stringify(value.clone());
    // `toJSON` may have thrown as well.
    let _ = ctx.catch();
    let text = text.ok().flatten().and_then(|text| text.to_string().ok());
    format!(
        "script threw {}",
        text.unwrap_or_else(|| value.type_name().to_owned())
    )
}

/// A result as `JSON.stringify` writes it; `undefined` is `null`, and NaN or
/// ±Infinity is an error rather than a silent `null`.
fn json_text_from_js<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> Result<String, ScriptInteropError> {
    // `JSON.stringify`, but copying document views nothing wrote to.
    let write: Function = ctx
        .globals()
        .get("__salp_write_json")
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    let written: Array = write
        .call((value.clone(),))
        .catch(ctx)
        .map_err(|error| crate::ScriptInteropError::from(caught_message(&error)))?;
    let (text, copied_object): (Option<String>, bool) = written
        .get(0)
        .and_then(|text| Ok((text, written.get(1)?)))
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    let Some(text) = text else {
        return Ok("null".to_owned());
    };
    // Only a text with a `null` can hide a non-finite number.
    if text.contains("null") {
        if let Some(error) = crate::non_finite::non_finite_error(&text, value) {
            return Err(crate::ScriptInteropError::from(error));
        }
    }
    // A copied object JavaScript reorders or merges is written as `JSON.parse`
    // input would have been, so views never change a result.
    if copied_object {
        return Ok(salp_json::JsonDocument::parse(text).to_js_json());
    }
    Ok(text)
}

impl<'js> crate::non_finite::ResultValue for Value<'js> {
    fn key(&self, key: &str) -> Option<Self> {
        self.as_object()?.get(key).ok()
    }

    fn index(&self, index: u32) -> Option<Self> {
        self.as_object()?.get(index).ok()
    }

    fn written_otherwise(&self) -> bool {
        let Some(object) = self.as_object() else {
            return false;
        };
        object
            .get::<_, Value<'js>>("toJSON")
            .is_ok_and(|to_json| to_json.is_function())
            // Only views are proxies here; asking JavaScript costs a call.
            || self.is_proxy()
                && object
                    .ctx()
                .globals()
                .get::<_, Function>("__salp_is_copied")
                .and_then(|copied| copied.call::<_, bool>((self.clone(),)))
                .unwrap_or(false)
    }

    fn as_number(&self) -> Option<f64> {
        Value::as_number(self)
    }
}

fn script_options(key: &str) -> EvalOptions {
    let mut options = EvalOptions::default();
    options.filename = Some(script_url(key));
    options
}

/// How many modules bundles have registered to share so far.
fn shared_modules(ctx: &Ctx<'_>) -> usize {
    ctx.globals()
        .get::<_, Object<'_>>("__salp_shared")
        .map_or(0, |shared| shared.len())
}

impl Drop for JavaScriptHost {
    fn drop(&mut self) {
        // Persistent links must be released before the QuickJS runtime. Clear
        // the global module cache as well so its function/object cycles do not
        // remain on QuickJS's cycle collector list during runtime teardown.
        self.fast_prepare = None;
        self.helpers = None;
        self.handles.clear();
        enter(&self.context, |ctx| {
            let _ = ctx.eval::<Value<'_>, _>(
                "globalThis.__salp_modules = undefined; globalThis.__salp_shared = undefined;",
            );
        });
        self.runtime.run_gc();
    }
}

fn cache_module_handles<'js>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
) -> Result<CachedModule, ScriptInteropError> {
    let exports = value
        .into_object()
        .ok_or_else(|| "module did not evaluate to an export object".to_owned())?;
    let mut hooks = HashMap::new();
    for name in crate::HOOK_EXPORTS {
        let value: Value = exports
            .get(name)
            .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
        if value.is_function() {
            let function = value
                .into_function()
                .ok_or_else(|| format!("JavaScript export `{name}` is not callable"))?;
            hooks.insert(name.to_owned(), Persistent::save(ctx, function));
        }
    }
    let default_value: Value = exports
        .get("default")
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    let default = (!default_value.is_undefined()).then(|| Persistent::save(ctx, default_value));
    Ok(CachedModule { hooks, default })
}

fn cache_runtime_helpers<'js>(ctx: &Ctx<'js>) -> Result<RuntimeHelpers, ScriptInteropError> {
    let globals = ctx.globals();
    let bridge: Object = globals
        .get("__salp_context_bridge")
        .map_err(|error| format!("context bridge is unavailable: {error}"))?;
    let reset_ctx: Function = bridge
        .get("reset")
        .map_err(|error| format!("context bridge is unavailable: {error}"))?;
    let state: Value = bridge
        .get("state")
        .map_err(|error| format!("context state is unavailable: {error}"))?;
    let empty_input: Value = globals
        .get("__salp_empty_input")
        .map_err(|error| format!("empty context bridge is unavailable: {error}"))?;
    let run_hook: Function = globals
        .get("__salp_run_build_hook")
        .map_err(|error| format!("build hook helper is unavailable: {error}"))?;
    let build_scope: Object = globals
        .get("__salp_build_scope")
        .map_err(|error| format!("build scope is unavailable: {error}"))?;
    Ok(RuntimeHelpers {
        build_scope: Persistent::save(ctx, build_scope),
        run_hook: Persistent::save(ctx, run_hook),
        reset_ctx: Persistent::save(ctx, reset_ctx),
        state: Persistent::save(ctx, state),
        empty_input: Persistent::save(ctx, empty_input),
    })
}

fn invocation_input_to_js<'js>(
    ctx: &Ctx<'js>,
    input: &InvocationInput<'_>,
    views: bool,
) -> Result<Value<'js>, ScriptInteropError> {
    let dependencies = Object::new(ctx.clone())
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    // JSON stays text until a hook asks for it (`__salp_dependency`).
    let dependency_texts = Object::new(ctx.clone())
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    for (path, value) in input.dependencies {
        let (target, value) = match value {
            ScriptValue::Json(text) => (&dependency_texts, text.as_str().into_js(ctx)),
            value => (&dependencies, script_value_to_js(ctx, value, views)),
        };
        target
            .set(
                path.as_str(),
                value.map_err(|error| crate::ScriptInteropError::from(error.to_string()))?,
            )
            .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    }
    let result = Object::new(ctx.clone())
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    result
        .set("dependencies", dependencies)
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    result
        .set("dependency_texts", dependency_texts)
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    result
        .set("allow_virtual_files", input.allow_virtual_files)
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    result
        .set("finalize", input.finalize)
        .map_err(|error| crate::ScriptInteropError::from(error.to_string()))?;
    Ok(result.into())
}

/// `views: false` passes documents as `JSON.parse` output.
fn script_value_to_js<'js>(
    ctx: &Ctx<'js>,
    value: &ScriptValue,
    views: bool,
) -> JsResult<Value<'js>> {
    match value {
        ScriptValue::Json(text) => ctx.json_parse(text.as_str()),
        ScriptValue::Document(document) if views => document_to_js(ctx, document),
        ScriptValue::Document(document) => ctx.json_parse(ScriptValue::document_text(document)),
        ScriptValue::Text(text) => text.as_str().into_js(ctx),
        ScriptValue::Bytes(bytes) => {
            TypedArray::<u8>::new(ctx.clone(), bytes.clone())?.into_js(ctx)
        }
    }
}

/// Member reads through document views since the last call, which resets it.
fn view_reads(ctx: &Ctx<'_>) -> u32 {
    ctx.globals()
        .get::<_, Function>("__salp_take_view_reads")
        .and_then(|take| take.call(()))
        .unwrap_or(0)
}

/// A lazy view of `document` (see `json_views.js`). Only a document whose root
/// value holds no comment is opened, so every view's source text is JSON;
/// any other is parsed from its JSON text. Views copy unwritten source text
/// into results only where JavaScript would write the same, so a hook writes
/// the same document whether it gets views or parsed input.
fn document_to_js<'js>(ctx: &Ctx<'js>, document: &salp_json::JsonDocument) -> JsResult<Value<'js>> {
    let Some(root) = document.root() else {
        return Ok(Value::new_null(ctx.clone()));
    };
    // A projected document's spans address another language's source.
    if document.is_projected()
        || !document.is_strict()
        || !document.trivia().comments_in(root.span()).is_empty()
    {
        return ctx.json_parse(ScriptValue::document_text(document));
    }
    let globals = ctx.globals();
    let open: Function = match globals.get::<_, Option<Function>>("__salp_open_document")? {
        Some(open) => open,
        None => {
            Helpers::Views.install(ctx)?;
            globals.get("__salp_open_document")?
        }
    };
    let bytes = TypedArray::<u8>::new(ctx.clone(), document.to_buffer(false))?;
    let rewrites = document.js_rewrites();
    open.call((
        bytes,
        document.source(),
        document.escaped_strings().0,
        TypedArray::<u32>::new(ctx.clone(), rewrites.literals)?,
        rewrites.texts,
        TypedArray::<u32>::new(ctx.clone(), rewrites.text_ends)?,
        TypedArray::<u32>::new(ctx.clone(), rewrites.objects)?,
    ))
}

fn direct_bytes(value: &Value<'_>) -> Option<Vec<u8>> {
    let object = value.as_object()?;
    if let Some(array) = object.as_typed_array::<u8>() {
        // SAFETY: Copy immediately without executing JS while the array is borrowed.
        let bytes = unsafe { array.as_bytes() }.map(ToOwned::to_owned);
        if bytes.is_none() {
            let _ = value.ctx().catch();
        }
        return bytes;
    }
    // `Object::as_array_buffer` calls `JS_GetArrayBuffer`, which throws a
    // TypeError for every non-ArrayBuffer object. Check the class ID first.
    if unsafe { rquickjs::qjs::JS_IsArrayBuffer(value.as_raw()) } {
        // SAFETY: `JS_IsArrayBuffer` verified this object is an ArrayBuffer.
        // Copy immediately without executing JS while the buffer is borrowed.
        let buffer = unsafe { object.ref_array_buffer() };
        let bytes = unsafe { buffer.as_bytes() }.map(ToOwned::to_owned);
        if bytes.is_none() {
            let _ = value.ctx().catch();
        }
        return bytes;
    }
    None
}

/// Each module installs its functions on the realm's globals. The document
/// helpers are still loaded only for the first viewable document.
enum Helpers {
    Runtime,
    Views,
}

impl Helpers {
    fn install(self, ctx: &Ctx<'_>) -> JsResult<()> {
        let bytes: &'static [u8] = match self {
            Self::Runtime => include_bytes!(concat!(env!("OUT_DIR"), "/runtime.bin")),
            Self::Views => include_bytes!(concat!(env!("OUT_DIR"), "/views.bin")),
        };
        // SAFETY: both modules are embedded at compile time. The build uses
        // this workspace's QuickJS version and the target's byte order.
        let module = unsafe { rquickjs::Module::load(ctx.clone(), bytes)? };
        // The helpers have no imports or await. Never drain pending jobs
        // from project code to settle their evaluation.
        module
            .eval()?
            .1
            .result::<()>()
            .ok_or(rquickjs::Error::WouldBlock)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calls_from_deeper_in_the_stack_get_a_full_stack() {
        #[inline(never)]
        fn deeper<R>(levels: usize, callback: &mut dyn FnMut() -> R) -> R {
            let frame = std::hint::black_box([0u8; 16 * 1024]);
            let result = match levels {
                0 => callback(),
                _ => deeper(levels - 1, callback),
            };
            std::hint::black_box(&frame);
            result
        }
        let mut host = JavaScriptHost::new();
        let levels = 2 * MAX_STACK_SIZE / (16 * 1024);
        deeper(levels, &mut || {
            let hook = host
                .prepare("hook.js", "export function load() { return 'ok'; }")
                .unwrap();
            host.invoke_value(&hook, "load", &[], &InvocationContext::default())
                .unwrap();
        });
    }

    #[test]
    fn interrupt_does_not_leave_build_imports_active() {
        let flag = Arc::new(AtomicBool::new(false));
        let worker_flag = flag.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let mut host = JavaScriptHost::new();
            let source = "import { omitFile } from '@salp/build'; export function load() { omitFile(); while (true) {} } export function check() { omitFile(); }";
            let hook = host.prepare("hook.js", source).unwrap();
            host.set_cancellation_flag(Some(worker_flag));
            tx.send(()).unwrap();
            assert!(host
                .invoke_value(&hook, "load", &[], &InvocationContext::default())
                .is_err());
            host.set_cancellation_flag(None);
            tx.send(()).unwrap();
            let error = host
                .invoke_without_context(&hook, "check", &[])
                .unwrap_err();
            assert!(format!("{error:?}").contains("only available during a build hook"));
        });
        rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap();
        flag.store(true, Ordering::Release);
        rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn interrupts_infinite_script_and_reuses_runtime_after_reset() {
        let flag = Arc::new(AtomicBool::new(false));
        let worker_flag = flag.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut host = JavaScriptHost::new();
            host.set_cancellation_flag(Some(worker_flag));
            let interrupted = host
                .call_generator("loop.gen.js", "while (true) {}\nexport default 1;")
                .is_err();
            host.set_cancellation_flag(None);
            let recovered = host
                .call_generator("ok.gen.js", "export default 7;")
                .is_ok();
            tx.send((interrupted, recovered)).unwrap();
        });
        std::thread::sleep(std::time::Duration::from_millis(20));
        flag.store(true, Ordering::Release);
        assert_eq!(
            rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap(),
            (true, true)
        );
    }

    #[test]
    fn runtime_helpers_keep_their_source_name_in_stack_traces() {
        let mut host = JavaScriptHost::new();
        let source = r#"
            import { read } from "@salp/build";
            export function check() {
                try { read("x"); } catch (error) { return error.stack; }
            }
        "#;
        let (output, _) = host
            .call_value(
                "probe.js",
                source,
                "check",
                &[],
                &InvocationContext::default(),
            )
            .unwrap();
        let ScriptValue::Text(stack) = output else {
            panic!("expected a stack trace, got {output:?}");
        };
        assert!(
            stack.contains(&format!("{}:", script_url("runtime"))),
            "{stack}"
        );
    }

    #[test]
    fn loading_views_does_not_run_pending_user_jobs() {
        let mut host = JavaScriptHost::new();
        let source = r#"
            globalThis.ran = false;
            Promise.resolve().then(() => globalThis.ran = true);
            export function check() { return globalThis.ran; }
        "#;
        let doc = Arc::new(salp_json::JsonDocument::parse("{}"));
        let (output, _) = host
            .call_value(
                "probe.js",
                source,
                "check",
                &[ScriptValue::Document(doc)],
                &InvocationContext::default(),
            )
            .unwrap();
        assert_eq!(output, ScriptValue::Json("false".into()));
    }

    #[test]
    fn loads_json_views_lazily_on_first_document() {
        let mut host = JavaScriptHost::new();
        let (before, _) = host
            .call_value(
                "probe.js",
                "export function check(v) { return { loaded: typeof globalThis.__salp_open_document === 'function', v }; }",
                "check",
                &[ScriptValue::Json("42".into())],
                &InvocationContext::default(),
            )
            .unwrap();
        assert_eq!(
            before,
            ScriptValue::Json(r#"{"loaded":false,"v":42}"#.into())
        );

        let doc = Arc::new(salp_json::JsonDocument::parse(
            r#"{"keep": {"n": 2.5}, "edit": 1}"#,
        ));
        let (after, _) = host
            .call_value(
                "doc.js",
                "export function load(v) { v.edit = 2; v.loaded = typeof globalThis.__salp_open_document === 'function'; return v; }",
                "load",
                &[ScriptValue::Document(doc)],
                &InvocationContext::default(),
            )
            .unwrap();
        assert_eq!(
            after,
            ScriptValue::Json(r#"{"keep":{"n": 2.5},"edit":2,"loaded":true}"#.into())
        );
    }

    #[test]
    fn result_serialization_is_independent_of_previous_views() {
        let mut host = JavaScriptHost::new();
        let source = "export function load() { return new class { count = 0; get toJSON() { this.count++; return undefined; } }; }";
        for input in [
            ScriptValue::Json("42".into()),
            ScriptValue::Document(Arc::new(salp_json::JsonDocument::parse("{}"))),
        ] {
            let (output, _) = host
                .call_value(
                    "object.js",
                    source,
                    "load",
                    &[input],
                    &InvocationContext::default(),
                )
                .unwrap();
            assert_eq!(output, ScriptValue::Json(r#"{"count":1}"#.into()));
        }
    }

    #[test]
    fn converts_array_buffers_typed_arrays_and_plain_objects_without_throwing() {
        let mut host = JavaScriptHost::new();
        let source = r#"
            export function load(kind) {
                switch (kind) {
                    case 'arrayBuffer': return new Uint8Array([10, 20, 30]).buffer;
                    case 'emptyArrayBuffer': return new ArrayBuffer(0);
                    case 'uint8': return new Uint8Array([4, 5, 6]);
                    case 'emptyUint8': return new Uint8Array(0);
                    case 'int32': return new Int32Array([1, 2]);
                    case 'plain': return { a: 1, b: [2, 3] };
                    case 'array': return [1, 2, 3];
                }
            }
        "#;
        let ctx = InvocationContext::default();
        let mut call = |kind: &str| {
            host.call_value(
                "types.js",
                source,
                "load",
                &[ScriptValue::Text(kind.into())],
                &ctx,
            )
            .unwrap()
            .0
        };
        assert_eq!(call("arrayBuffer"), ScriptValue::Bytes(vec![10, 20, 30]));
        assert_eq!(call("emptyArrayBuffer"), ScriptValue::Bytes(vec![]));
        assert_eq!(call("uint8"), ScriptValue::Bytes(vec![4, 5, 6]));
        assert_eq!(call("emptyUint8"), ScriptValue::Bytes(vec![]));
        assert_eq!(call("int32"), ScriptValue::Json(r#"{"0":1,"1":2}"#.into()));
        assert_eq!(
            call("plain"),
            ScriptValue::Json(r#"{"a":1,"b":[2,3]}"#.into())
        );
        assert_eq!(call("array"), ScriptValue::Json("[1,2,3]".into()));
        // Confirm `direct_bytes` checks non-ArrayBuffer objects without raising a QuickJS exception.
        host.context.with(|ctx| {
            let plain: Value = ctx.eval("({ a: 1 })").unwrap();
            assert!(!ctx.has_exception());
            assert_eq!(direct_bytes(&plain), None);
            assert!(!ctx.has_exception(), "direct_bytes must not throw");
            let buf: Value = ctx.eval("new Uint8Array([7, 8]).buffer").unwrap();
            assert_eq!(direct_bytes(&buf), Some(vec![7, 8]));
            assert!(!ctx.has_exception());
        });
    }

    #[test]
    fn invocation_result_does_not_clone_input_dependencies() {
        let mut host = JavaScriptHost::new();
        let mut ctx = InvocationContext::default();
        ctx.dependency
            .insert("dep.json".into(), ScriptValue::Json(r#"{"v":7}"#.into()));
        let (value, result_ctx) = host
            .call_value(
                "dep.js",
                "import { dependency, omitFile } from '@salp/build'; export function load() { omitFile(); return dependency('dep.json').v; }",
                "load",
                &[],
                &ctx,
            )
            .unwrap();
        assert_eq!(value, ScriptValue::Json("7".into()));
        assert!(result_ctx.omit_file);
        assert!(result_ctx.dependency.is_empty());
    }
}

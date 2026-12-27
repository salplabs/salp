use js_sys::{Array, Function, Object, Reflect, Uint8Array};
use std::{cell::Cell, collections::HashMap};
use wasm_bindgen::prelude::wasm_bindgen;
use wasm_bindgen::{JsCast, JsValue};

use crate::module_prepare::prepare_module;
use crate::{
    module_key, script_url, GeneratedFile, GeneratorOutput, InvocationContext, InvocationInput,
    PreparedModule, ScriptError, ScriptInteropError, ScriptValue, VirtualFile,
};

#[wasm_bindgen]
extern "C" {
    /// Called as a method so the evaluation is indirect: scripts see the global
    /// scope, not the glue's locals, and bundlers can still minify the glue.
    #[wasm_bindgen(catch, js_namespace = globalThis, js_name = eval)]
    fn indirect_eval(source: &str) -> Result<JsValue, JsValue>;
}

/// Evaluate script source in strict mode, as `QuickJS` does. Indirect
/// evaluation is sloppy unless the source asks.
fn evaluate(source: &str) -> Result<JsValue, JsValue> {
    indirect_eval(&format!("\"use strict\";{source}"))
}

// Plugin and generator hosts share the browser's JavaScript realm. Keep its
// stateless helpers stable across host instances, including captured imports.
thread_local! {
    static HELPERS_READY: Cell<bool> = const { Cell::new(false) };
}

/// Browser implementation. The surrounding WASM build is already hosted by
/// JavaScript, so evaluation uses that engine directly while retaining module
/// and export handles for the lifetime of this runtime.
#[derive(Debug, Default)]
pub struct JavaScriptHost {
    modules: std::collections::HashSet<String>,
    module_paths: HashMap<String, String>,
    prepared_modules: HashMap<String, PreparedModule>,
    hooks: HashMap<(String, String), Function>,
    defaults: HashMap<String, JsValue>,
    args_array: Option<Array>,
    // Callers may reuse a source allocation with different bytes between calls.
    fast_prepare: Option<(String, PreparedModule)>,
}

impl JavaScriptHost {
    /// Clear the module registries shared by the plugin and generator hosts
    /// after both hosts have been dropped. The stateless helpers stay loaded.
    pub fn reset_modules() {
        let global = js_sys::global();
        for name in ["__salp_modules", "__salp_shared"] {
            let _ = Reflect::delete_property(&global, &name.into());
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

    #[allow(clippy::result_large_err)]
    pub fn invoke_value(
        &mut self,
        module: &PreparedModule,
        export: &str,
        args: &[ScriptValue],
        context: &InvocationContext,
    ) -> Result<(ScriptValue, InvocationContext), ScriptError> {
        let (value, next) = self.invoke_raw(module, export, args, Some(context))?;
        let script_value = script_value_from_js(&value).map_err(|error| {
            ScriptError::in_module(module, &self.prepared_modules, error.to_string())
        })?;
        Ok((script_value, next))
    }

    /// Invoke a hook without access to the build helper scope.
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
        let (value, _) = self.invoke_raw(&module, export, args, None)?;
        if value.is_undefined() {
            return Ok(None);
        }
        script_value_from_js(&value)
            .map(Some)
            .map_err(|error| ScriptError::from_javascript(path, &module.source, error.to_string()))
    }

    #[allow(clippy::result_large_err)]
    pub fn call_generator(
        &mut self,
        path: &str,
        source: &str,
    ) -> Result<GeneratorOutput, ScriptError> {
        let module = self.prepare(path, source)?;
        let value = self.defaults.get(&module.key).cloned().ok_or_else(|| {
            ScriptError::from_javascript(path, source, "module has no default export")
        })?;
        if value.is_instance_of::<js_sys::Promise>() {
            return Err(ScriptError::from_javascript(
                path,
                source,
                "JavaScript hooks must be synchronous",
            ));
        }
        generator_output_from_js(&value)
            .map_err(|error| ScriptError::from_javascript(path, &module.source, error.to_string()))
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
                self.modules.remove(&previous);
                self.prepared_modules.remove(&previous);
                self.defaults.remove(&previous);
                self.hooks.retain(|(module, _), _| module != &previous);
                // The registry holds the old version's exports; drop them so
                // reruns of a changed script do not accumulate.
                if let Ok(modules) = Reflect::get(&js_sys::global(), &"__salp_modules".into()) {
                    if let Ok(modules) = modules.dyn_into::<js_sys::Object>() {
                        let _ = Reflect::delete_property(&modules, &previous.as_str().into());
                    }
                }
            }
        }
        HELPERS_READY.with(|ready| {
            if !ready.get() {
                evaluate(HELPER_SOURCE).map_err(|error| {
                    ScriptError::from_javascript(path, source, format_js_error(error))
                })?;
                ready.set(true);
            }
            Ok(())
        })?;
        if !self.modules.contains(&key) {
            let prepared = prepare_module(source, &key)
                .map_err(|error| ScriptError::from_javascript(path, source, error.to_string()))?;
            let named = format!("{prepared}\n//# sourceURL={}", script_url(&key));
            let module = PreparedModule {
                key: key.clone(),
                path: path.to_owned(),
                source: prepared.into(),
            };
            self.prepared_modules.insert(key.clone(), module.clone());
            if let Err(error) = evaluate(&named) {
                let error = ScriptError::in_module(
                    &module,
                    &self.prepared_modules,
                    format_script_error(&error),
                );
                self.prepared_modules.remove(&key);
                return Err(error);
            }
            self.cache_exports(&key, path, source)?;
            // Only a module that loaded: a failed one must fail again.
            self.modules.insert(key.clone());
        }
        let module = self.prepared_modules[&key].clone();
        self.fast_prepare = Some((source.to_owned(), module.clone()));
        Ok(module)
    }

    #[allow(clippy::result_large_err)]
    fn cache_exports(&mut self, key: &str, path: &str, source: &str) -> Result<(), ScriptError> {
        let global = js_sys::global();
        let modules = Reflect::get(&global, &"__salp_modules".into())
            .map_err(|error| ScriptError::from_javascript(path, source, format_js_error(error)))?;
        let module_value = Reflect::get(&modules, &key.into())
            .map_err(|error| ScriptError::from_javascript(path, source, format_js_error(error)))?;
        let default = Reflect::get(&module_value, &"default".into())
            .map_err(|error| ScriptError::from_javascript(path, source, format_js_error(error)))?;
        if !default.is_undefined() {
            self.defaults.insert(key.to_owned(), default);
        }
        for name in crate::HOOK_EXPORTS {
            if let Ok(value) = Reflect::get(&module_value, &name.into()) {
                if let Ok(function) = value.dyn_into::<Function>() {
                    self.hooks
                        .insert((key.to_owned(), name.to_owned()), function);
                }
            }
        }
        Ok(())
    }

    #[allow(clippy::result_large_err)]
    fn invoke_raw(
        &mut self,
        module: &PreparedModule,
        export: &str,
        args: &[ScriptValue],
        context: Option<&InvocationContext>,
    ) -> Result<(JsValue, InvocationContext), ScriptError> {
        let global = js_sys::global();
        let offset = if context.is_some() { 2 } else { 0 };
        let call_array_length = args.len() + offset;
        let args_array = if self
            .args_array
            .as_ref()
            .is_some_and(|array| array.length() as usize == call_array_length)
        {
            self.args_array.as_ref().unwrap().clone()
        } else {
            let array = Array::new_with_length(call_array_length as u32);
            self.args_array = Some(array.clone());
            array
        };
        for (index, argument) in args.iter().enumerate() {
            let value = script_value_to_js(argument).map_err(|error| {
                ScriptError::in_module(module, &self.prepared_modules, error.to_string())
            })?;
            args_array.set((index + offset) as u32, value);
        }
        let bridge = if let Some(context) = context {
            let input_context = InvocationInput {
                dependencies: &context.dependency,
                allow_virtual_files: context.allow_virtual_files,
                finalize: context.finalize,
            };
            let context_value = invocation_input_to_js(&input_context).map_err(|error| {
                ScriptError::in_module(module, &self.prepared_modules, error.to_string())
            })?;
            let make_ctx = get_function(&global, "__salp_make_ctx").ok_or_else(|| {
                ScriptError::in_module(
                    module,
                    &self.prepared_modules,
                    "context bridge is unavailable",
                )
            })?;
            let pair = make_ctx
                .call1(&JsValue::UNDEFINED, &context_value)
                .map_err(|error| {
                    ScriptError::in_module(module, &self.prepared_modules, format_js_error(error))
                })?;
            let ctx = Reflect::get(&pair, &"ctx".into()).map_err(|error| {
                ScriptError::in_module(module, &self.prepared_modules, format_js_error(error))
            })?;
            let state = Reflect::get(&pair, &"state".into()).map_err(|error| {
                ScriptError::in_module(module, &self.prepared_modules, format_js_error(error))
            })?;

            Some((ctx, state))
        } else {
            None
        };
        let value = if export == "__salp_default_value" {
            self.defaults.get(&module.key).cloned().ok_or_else(|| {
                ScriptError::in_module(
                    module,
                    &self.prepared_modules,
                    "module has no default export",
                )
            })?
        } else {
            let function = self
                .hooks
                .get(&(module.key.clone(), export.to_owned()))
                .ok_or_else(|| {
                    ScriptError::in_module(
                        module,
                        &self.prepared_modules,
                        format!("missing JavaScript export `{export}`"),
                    )
                })?;
            let run = if let Some((ctx, _)) = &bridge {
                args_array.set(0, ctx.clone());
                args_array.set(1, function.clone().into());
                get_function(&global, "__salp_run_build_hook").ok_or_else(|| {
                    ScriptError::in_module(
                        module,
                        &self.prepared_modules,
                        "build hook helper is unavailable",
                    )
                })?
            } else {
                function.clone()
            };
            run.apply(&JsValue::UNDEFINED, &args_array)
                .map_err(|error| {
                    ScriptError::in_module(
                        module,
                        &self.prepared_modules,
                        format_script_error(&error),
                    )
                })?
        };
        if value.is_instance_of::<js_sys::Promise>() {
            return Err(ScriptError::in_module(
                module,
                &self.prepared_modules,
                "JavaScript hooks must be synchronous",
            ));
        }
        let (Some(context), Some((_, state))) = (context, bridge) else {
            return Ok((value, InvocationContext::default()));
        };
        let mut next = context.clone_without_dependencies();

        // Extract virtual file content from the live `state` JsValue before
        // any JSON normalization, so `Uint8Array` bytes stay exact instead of
        // round-tripping through a JSON number array.
        let virtual_files_value =
            Reflect::get(&state, &"virtualFiles".into()).map_err(|error| {
                ScriptError::in_module(module, &self.prepared_modules, format_js_error(error))
            })?;
        let virtual_files = Array::from(&virtual_files_value);
        for index in 0..virtual_files.length() {
            let entry = virtual_files.get(index);
            let path = Reflect::get(&entry, &"path".into())
                .ok()
                .and_then(|value| value.as_string())
                .ok_or_else(|| {
                    ScriptError::in_module(
                        module,
                        &self.prepared_modules,
                        "virtual file is missing `path`",
                    )
                })?;
            let content = Reflect::get(&entry, &"content".into()).unwrap_or(JsValue::UNDEFINED);
            let bytes = virtual_file_bytes(&content)
                .map_err(|error| ScriptError::in_module(module, &self.prepared_modules, error))?;
            next.virtual_files.push(VirtualFile {
                path,
                content: bytes,
            });
        }

        // The remaining state fields, read from the live state object.
        let field = |name: &str| Reflect::get(&state, &name.into()).unwrap_or(JsValue::UNDEFINED);
        let strings = |value: JsValue| -> Vec<String> {
            if !Array::is_array(&value) {
                return Vec::new();
            }
            Array::from(&value)
                .iter()
                .filter_map(|item| item.as_string())
                .collect()
        };
        next.passthrough |= field("passthrough").as_bool().unwrap_or(false);
        next.omit_file |= field("omitFile").as_bool().unwrap_or(false);
        next.omit_dependencies
            .extend(strings(field("omitDependencies")));
        next.reads.extend(strings(field("reads")));
        let transformers = field("transformers");
        if Array::is_array(&transformers) {
            next.transformers = strings(transformers);
        }

        Ok((value, next))
    }
}

/// The error's name and message, as `Error.prototype.toString` joins them.
/// Reads through `Reflect`, so a throwing getter cannot unwind into WASM.
fn format_js_error(error: JsValue) -> String {
    if let Some(text) = error.as_string() {
        return text;
    }
    let field = |name: &str| {
        Reflect::get(&error, &name.into())
            .ok()
            .and_then(|value| value.as_string())
            .filter(|text| !text.is_empty())
    };
    match (field("name"), field("message")) {
        (Some(name), Some(message)) => format!("{name}: {message}"),
        (Some(text), None) | (None, Some(text)) => text,
        (None, None) => js_sys::JSON::stringify(&error)
            .ok()
            .and_then(|text| text.as_string())
            .map_or_else(
                || "JavaScript evaluation failed".into(),
                |text| format!("script threw {text}"),
            ),
    }
}

/// [`format_js_error`], then the scripts' frames of the stack trace, each on
/// its own line as `QuickJS` reports them, whichever browser made them.
fn format_script_error(error: &JsValue) -> String {
    let mut message = format_js_error(error.clone());
    let stack = Reflect::get(error, &"stack".into())
        .ok()
        .and_then(|stack| stack.as_string())
        .unwrap_or_default();
    for frame in stack.split(crate::SCRIPT_URL).skip(1) {
        let position = frame
            .split_once(':')
            .and_then(|(key, position)| Some((key, crate::line_and_column(position)?)));
        if let Some((key, (line, column))) = position {
            message.push_str(&format!("\n    at {}:{line}:{column}", script_url(key)));
        }
    }
    message
}

fn script_value_to_js(value: &ScriptValue) -> Result<JsValue, ScriptInteropError> {
    match value {
        ScriptValue::Json(text) => js_sys::JSON::parse(text)
            .map_err(|error| ScriptInteropError::bridge(format_js_error(error))),
        ScriptValue::Document(document) => {
            js_sys::JSON::parse(&ScriptValue::document_text(document))
                .map_err(|error| ScriptInteropError::bridge(format_js_error(error)))
        }
        ScriptValue::Text(text) => Ok(JsValue::from_str(text)),
        ScriptValue::Bytes(bytes) => {
            let array = Uint8Array::new_with_length(bytes.len() as u32);
            array.copy_from(bytes);
            Ok(array.into())
        }
    }
}

fn invocation_input_to_js(input: &InvocationInput<'_>) -> Result<JsValue, ScriptInteropError> {
    let dependencies = Object::new();
    // JSON stays text until a hook asks for it (`__salp_dependency`).
    let dependency_texts = Object::new();
    for (path, value) in input.dependencies {
        let (target, value) = match value {
            ScriptValue::Json(text) => (&dependency_texts, JsValue::from_str(text)),
            ScriptValue::Document(document) => (
                &dependency_texts,
                JsValue::from_str(&ScriptValue::document_text(document)),
            ),
            value => (&dependencies, script_value_to_js(value)?),
        };
        Reflect::set(target, &path.into(), &value).map_err(format_js_error)?;
    }
    let result = Object::new();
    Reflect::set(&result, &"dependencies".into(), &dependencies).map_err(format_js_error)?;
    Reflect::set(&result, &"dependency_texts".into(), &dependency_texts)
        .map_err(format_js_error)?;
    Reflect::set(
        &result,
        &"allow_virtual_files".into(),
        &JsValue::from(input.allow_virtual_files),
    )
    .map_err(format_js_error)?;
    Reflect::set(&result, &"finalize".into(), &JsValue::from(input.finalize))
        .map_err(format_js_error)?;
    Ok(result.into())
}

/// Byte content for a virtual file: `createVirtualFile` only accepts a
/// string or a `Uint8Array`/`ArrayBuffer`.
fn virtual_file_bytes(value: &JsValue) -> Result<Vec<u8>, ScriptInteropError> {
    if let Some(text) = value.as_string() {
        return Ok(text.into_bytes());
    }
    if value.is_instance_of::<Uint8Array>() || value.is_instance_of::<js_sys::ArrayBuffer>() {
        return Ok(Uint8Array::new(value).to_vec());
    }
    Err(ScriptInteropError::bridge(
        "virtual file content must be a string or Uint8Array",
    ))
}

/// Inspect Collection entries as live `JsValue`s so nested `Uint8Array` content
/// stays typed instead of going through a forgeable JSON marker.
fn generator_output_from_js(value: &JsValue) -> Result<GeneratorOutput, ScriptInteropError> {
    let failed = |error| ScriptInteropError::bridge(format_script_error(&error));
    if !(value.is_object() || value.is_function())
        || Reflect::get(value, &"__salp_collection".into())
            .map_err(failed)?
            .as_bool()
            != Some(true)
    {
        return Ok(GeneratorOutput::Value(script_value_from_js(value)?));
    }

    let files = Reflect::get(value, &"__files".into()).map_err(failed)?;
    // Array.from accepts both array-like objects and iterables and captures
    // the iterator's next method once. The catch binding also reports throws.
    let entries = Array::from_iterable(files.unchecked_ref::<Array>()).map_err(failed)?;
    // Snapshot fields too: serializing one file can change a later entry.
    // Iterators that mutate another file's content during this snapshot are unsupported.
    let mut fields = Vec::with_capacity(entries.length() as usize);
    for entry in entries.iter() {
        let path = Reflect::get(&entry, &"path".into())
            .map_err(failed)?
            .as_string()
            .ok_or_else(|| {
                ScriptInteropError::bridge("generator Collection entry is missing `path`")
            })?;
        let content = Reflect::get(&entry, &"content".into()).map_err(failed)?;
        let transformers_value = Reflect::get(&entry, &"transformers".into()).map_err(failed)?;
        let mut transformers = Vec::new();
        if Array::is_array(&transformers_value) {
            let values = Array::from_iterable(transformers_value.unchecked_ref::<Array>())
                .map_err(failed)?;
            for transformer_index in 0..values.length() {
                if let Some(value) = values.get(transformer_index).as_string() {
                    transformers.push(value);
                }
            }
        }
        fields.push((path, content, transformers));
    }
    let mut generated = Vec::with_capacity(fields.len());
    for (path, content, transformers) in fields {
        generated.push(GeneratedFile {
            path,
            content: script_value_from_js(&content)?,
            transformers,
        });
    }
    Ok(GeneratorOutput::Collection(generated))
}

fn script_value_from_js(value: &JsValue) -> Result<ScriptValue, ScriptInteropError> {
    if value.is_undefined() {
        return Ok(ScriptValue::Json("null".to_owned()));
    }
    if let Some(text) = value.as_string() {
        return Ok(ScriptValue::Text(text));
    }
    if value.is_instance_of::<Uint8Array>() {
        let array = Uint8Array::new(value);
        let mut bytes = vec![0u8; array.length() as usize];
        array.copy_to(&mut bytes);
        return Ok(ScriptValue::Bytes(bytes));
    }
    if value.is_instance_of::<js_sys::ArrayBuffer>() {
        let array = Uint8Array::new(value);
        let mut bytes = vec![0u8; array.length() as usize];
        array.copy_to(&mut bytes);
        return Ok(ScriptValue::Bytes(bytes));
    }
    // `JSON.stringify` semantics; a value it cannot write is `null`, but NaN
    // or ±Infinity is an error rather than a silent `null`.
    let text = js_sys::JSON::stringify(value)
        .map_err(|error| ScriptInteropError::bridge(format_script_error(&error)))?
        .as_string()
        .unwrap_or_else(|| "null".to_owned());
    // Only a text with a `null` can hide a non-finite number.
    if text.contains("null") {
        if let Some(error) = crate::non_finite::non_finite_error(&text, ResultJs(value.clone())) {
            return Err(ScriptInteropError::bridge(error));
        }
    }
    Ok(ScriptValue::Json(text))
}

/// A result read along its written text.
struct ResultJs(JsValue);

impl crate::non_finite::ResultValue for ResultJs {
    fn key(&self, key: &str) -> Option<Self> {
        self.0
            .is_object()
            .then(|| Reflect::get(&self.0, &key.into()).ok())
            .flatten()
            .map(ResultJs)
    }

    fn index(&self, index: u32) -> Option<Self> {
        self.0
            .is_object()
            .then(|| Reflect::get_u32(&self.0, index).ok())
            .flatten()
            .map(ResultJs)
    }

    fn written_otherwise(&self) -> bool {
        self.0.is_object()
            && Reflect::get(&self.0, &"toJSON".into()).is_ok_and(|to_json| to_json.is_function())
    }

    fn as_number(&self) -> Option<f64> {
        self.0.as_f64()
    }
}

fn get_function(global: &JsValue, name: &str) -> Option<Function> {
    Reflect::get(global, &name.into())
        .ok()
        .and_then(|value| value.dyn_into::<Function>().ok())
}

const HELPER_SOURCE: &str = concat!(
    include_str!("runtime_helpers.js"),
    r#"
globalThis.__salp_make_ctx = (input) => {
  const state = { passthrough: false, omitFile: false, omitDependencies: [], transformers: [], virtualFiles: [], reads: [] };
  const ctx = {
    dependency: (p) => {
      if (input.finalize) throw new TypeError("use read() in a finalizer");
      return globalThis.__salp_dependency(input, p);
    },
    read: (p) => {
      if (!input.finalize) throw new TypeError("read() is only available in a finalizer");
      state.reads.push(String(p));
      return globalThis.__salp_dependency(input, String(p));
    },
    finish: (result) => input.finalize ? globalThis.__salp_finalized(state, result) : result,
    passthrough: () => { if (input.finalize) throw new TypeError("passthrough() is unavailable in a finalizer"); state.passthrough = true; },
    omitFile: () => { if (input.finalize) throw new TypeError("omitFile() is unavailable in a finalizer"); state.omitFile = true; },
    omitDependency: (p) => { if (input.finalize) throw new TypeError("omitDependency() is unavailable in a finalizer"); state.omitDependencies.push(String(p)); },
    createVirtualFile: (path, fileContent) => {
      if (!input.allow_virtual_files) {
        throw new TypeError('createVirtualFile is only available in plugin load hooks');
      }
      if (typeof path !== 'string') {
        throw new TypeError('virtual file path must be a string');
      }
      if (typeof fileContent !== 'string' && !(fileContent instanceof Uint8Array)) {
        throw new TypeError('virtual file content must be a string or Uint8Array');
      }
      state.virtualFiles.push({ path, content: fileContent });
    },
    setTransformers: (v) => { if (input.finalize) throw new TypeError("setTransformers() is unavailable in a finalizer"); state.transformers = Array.isArray(v) ? v.map(String) : []; }
  };
  return { ctx, state };
};
"#,
);

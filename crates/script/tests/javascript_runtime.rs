use salp_script::{GeneratorOutput, InvocationContext, JavaScriptHost, ScriptValue};
use serde_json::{json, Value};

fn text(value: impl Into<String>) -> ScriptValue {
    ScriptValue::Text(value.into())
}

fn json_arg(value: Value) -> ScriptValue {
    ScriptValue::Json(value.to_string())
}

/// A result read as a value, for assertions.
fn value_of(value: ScriptValue) -> Value {
    match value {
        ScriptValue::Json(text) => serde_json::from_str(&text).unwrap(),
        ScriptValue::Document(document) => document.root_value().unwrap(),
        ScriptValue::Text(text) => Value::String(text),
        ScriptValue::Bytes(bytes) => bytes.into(),
    }
}

trait CallJson {
    #[allow(clippy::result_large_err)]
    fn call(
        &mut self,
        path: &str,
        source: &str,
        export: &str,
        args: &[ScriptValue],
        context: &InvocationContext,
    ) -> Result<(Value, InvocationContext), salp_script::ScriptError>;
}

impl CallJson for JavaScriptHost {
    #[allow(clippy::result_large_err)]
    fn call(
        &mut self,
        path: &str,
        source: &str,
        export: &str,
        args: &[ScriptValue],
        context: &InvocationContext,
    ) -> Result<(Value, InvocationContext), salp_script::ScriptError> {
        self.call_value(path, source, export, args, context)
            .map(|(value, context)| (value_of(value), context))
    }
}

#[test]
fn calls_named_export_with_json_values_and_context_state() {
    let mut host = JavaScriptHost::new();
    let (value, context) = host
        .call(
            "plugin.js",
            "import { omitDependency, passthrough, setTransformers } from '@salplabs/build'; export function load(path, source) { passthrough(); omitDependency('dep.json'); setTransformers(['@omit']); return { path, source }; }",
            "load",
            &[text("file.txt"), text("hello")],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(value["path"], "file.txt");
    assert_eq!(value["source"], "hello");
    assert!(context.passthrough);
    assert_eq!(context.omit_dependencies, vec!["dep.json"]);
    assert_eq!(context.transformers, vec!["@omit"]);
}

#[test]
fn dependencies_parse_on_first_use_once_per_call() {
    let mut host = JavaScriptHost::new();
    let source = r#"import { dependency } from '@salplabs/build'; export function load(_) {
        const first = dependency('base.json');
        const same = first === dependency('base.json');
        const seen = first.count;
        first.count += 1;
        return { seen, same, text: dependency('en_US.lang'), missing: dependency('none') === undefined };
    }"#;
    let context = InvocationContext {
        dependency: [
            ("base.json".to_owned(), json_arg(json!({"count": 1}))),
            ("en_US.lang".to_owned(), text("a=b")),
        ]
        .into(),
        ..Default::default()
    };
    for _ in 0..2 {
        let (value, _) = host
            .call("lazy.js", source, "load", &[text("x")], &context)
            .unwrap();
        // A mutation stays inside its call: each call parses the text afresh.
        assert_eq!(
            value,
            json!({"seen": 1, "same": true, "text": "a=b", "missing": true})
        );
    }
}

#[test]
fn reads_default_export_value() {
    let mut host = JavaScriptHost::new();
    let (value, _) = host
        .call(
            "generator.gen.js",
            "const output = { value: 42 }; export default output;",
            "__salp_default_value",
            &[],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(value["value"], 42);
}

/// A changed script replaces its module: rerunning it must not keep every
/// earlier version's exports, here a ~0.5 MB Collection, until the heap
/// limit stops it.
#[test]
fn reruns_of_a_changing_generator_release_earlier_versions() {
    let mut host = JavaScriptHost::new();
    for run in 0..300 {
        let source = format!(
            "import {{ Collection }} from '@salplabs/build'; const files = new Collection(); for (let i = 0; i < 500; i++) files.add('BP/' + i + '.json', {{ run: {run}, text: 'x'.repeat(1000) + i }}); export default files;"
        );
        host.call_generator("big.gen.js", &source)
            .unwrap_or_else(|error| panic!("run {run}: {error}"));
    }
}

#[test]
fn extracts_generator_collections_without_json_envelopes() {
    let mut host = JavaScriptHost::new();
    let output = host
        .call_generator(
            "collection.gen.js",
            "import { Collection } from '@salplabs/build'; const files = new Collection(); files.add('BP/items/a.json', { value: 1 }, ['@omit']); export default files;",
        )
        .unwrap();
    assert_eq!(
        output,
        GeneratorOutput::Collection(vec![salp_script::GeneratedFile {
            path: "BP/items/a.json".into(),
            content: json_arg(json!({"value": 1})),
            transformers: vec!["@omit".into()],
        }])
    );
}

#[test]
fn extracts_generator_binary_contents_as_bytes() {
    let mut host = JavaScriptHost::new();
    let output = host
        .call_generator(
            "binary.gen.js",
            "import { Collection } from '@salplabs/build'; const files = new Collection(); files.add('BP/items/data.bin', new Uint8Array([1, 2, 3])); export default files;",
        )
        .unwrap();
    assert_eq!(
        output,
        GeneratorOutput::Collection(vec![salp_script::GeneratedFile {
            path: "BP/items/data.bin".into(),
            content: ScriptValue::Bytes(vec![1, 2, 3]),
            transformers: vec![],
        }])
    );
}

#[test]
fn retains_module_state_between_invocations() {
    let mut host = JavaScriptHost::new();
    let source = "let count = 0;\nexport function load() { count += 1; return count; }";
    assert_eq!(
        host.call(
            "state.js",
            source,
            "load",
            &[],
            &InvocationContext::default(),
        )
        .unwrap()
        .0,
        1
    );
    assert_eq!(
        host.call(
            "state.js",
            source,
            "load",
            &[],
            &InvocationContext::default(),
        )
        .unwrap()
        .0,
        2
    );
}

#[test]
fn worker_hosts_keep_independent_module_state() {
    let source = "let count = 0; export function load() { return ++count; }";
    let mut first = JavaScriptHost::new();
    let mut second = JavaScriptHost::new();
    for host in [&mut first, &mut second] {
        for count in 1..=2 {
            let (value, _) = host
                .call(
                    "worker.js",
                    source,
                    "load",
                    &[],
                    &InvocationContext::default(),
                )
                .unwrap();
            assert_eq!(value, count);
        }
    }
}

#[test]
fn calls_export_after_prefixed_module() {
    let mut host = JavaScriptHost::new();
    let (value, _) = host
        .call(
            "loader.js",
            "export function upper(source) { return source.toUpperCase(); }\nexport function load(path, source) { return upper(source); }",
            "load",
            &[text("file.txt"), text("hello")],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(value, Value::String("HELLO".into()));
}

#[test]
fn rejects_async_hooks_and_unsupported_imports() {
    let mut host = JavaScriptHost::new();
    assert!(host
        .call(
            "plugin.js",
            "export async function load() { return 1; }",
            "load",
            &[],
            &InvocationContext::default(),
        )
        .is_err());
    assert!(host
        .call(
            "plugin.js",
            "import fs from 'node:fs'; export function load() { return 1; }",
            "load",
            &[],
            &InvocationContext::default(),
        )
        .is_err());
    assert!(host
        .call(
            "plugin.js",
            "export function load() { return import('./other.js'); }",
            "load",
            &[],
            &InvocationContext::default(),
        )
        .is_err());
}

#[test]
fn round_trips_byte_buffers() {
    let mut host = JavaScriptHost::new();
    let (value, _) = host
        .call(
            "plugin.js",
            "export function load() { return new Uint8Array([0, 255, 7]); }",
            "load",
            &[],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(value, json!([0, 255, 7]));

    let (value, _) = host
        .call(
            "plugin.js",
            "export function load() { return new Uint8Array([4, 8]).buffer; }",
            "load",
            &[],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(value, json!([4, 8]));
}

#[cfg(feature = "native-quickjs")]
#[test]
fn exposes_byte_buffers_without_json_expansion() {
    let mut host = JavaScriptHost::new();
    let (value, _) = host
        .call_value(
            "plugin.js",
            "export function load() { return new Uint8Array([0, 255, 7]); }",
            "load",
            &[],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(value, salp_script::ScriptValue::Bytes(vec![0, 255, 7]));
}

#[cfg(feature = "native-quickjs")]
#[test]
fn passes_byte_arguments_without_json_expansion() {
    let mut host = JavaScriptHost::new();
    let (value, _) = host
        .call_value(
            "plugin.js",
            "export function apply(path, content) { return content instanceof Uint8Array && content.length === 3 && content[0] === 9; }",
            "apply",
            &[text("file.bin"), ScriptValue::Bytes(vec![9, 8, 7])],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(value, json_arg(json!(true)));
}

#[cfg(feature = "native-quickjs")]
#[test]
fn context_free_hooks_skip_the_context_argument_and_return_text_directly() {
    let mut host = JavaScriptHost::new();
    let value = host
        .call_value_without_context(
            "plugin.js",
            "export function outputPath(path) { return path + ':' + arguments.length + ':' + typeof arguments[1]; }",
            "outputPath",
            &[text("file.txt")],
        )
        .unwrap();
    assert_eq!(value, ScriptValue::Text("file.txt:1:undefined".into()));
}

#[test]
fn results_follow_json_stringify() {
    let mut host = JavaScriptHost::new();
    let (value, _) = host
        .call(
            "plugin.js",
            "export function load() { return { nested: [undefined, 3], missing: undefined, bytes: new Uint8Array([5, 6]) }; }",
            "load",
            &[],
            &InvocationContext::default(),
        )
        .unwrap();
    // `undefined` members are omitted and items become `null`; a nested
    // typed array is the indexed object `JSON.stringify` writes.
    assert_eq!(
        value,
        json!({
            "nested": [null, 3],
            "bytes": {"0": 5, "1": 6}
        })
    );
}

#[test]
fn results_apply_to_json_once() {
    let (value, _) = JavaScriptHost::new()
        .call(
            "plugin.js",
            "export function load() { return { toJSON() { return { toJSON() { return 2; }, kept: 1 }; } }; }",
            "load",
            &[],
            &InvocationContext::default(),
        )
        .unwrap();
    // `JSON.stringify` calls the outer `toJSON` only; the inner one is a
    // function member and is left out.
    assert_eq!(value, json!({"kept": 1}));
}

#[test]
fn non_finite_results_are_errors() {
    let mut host = JavaScriptHost::new();
    for body in [
        "NaN",
        "{ scale: [1, Infinity] }",
        "{ text: null, value: -Infinity }",
    ] {
        let error = host
            .call(
                "plugin.js",
                &format!("export function load() {{ return {body}; }}"),
                "load",
                &[],
                &InvocationContext::default(),
            )
            .unwrap_err();
        assert!(
            error.to_string().contains("is not JSON-serializable"),
            "{body}: {error}"
        );
    }
    // A written `null` alone is fine.
    let (value, _) = host
        .call(
            "plugin.js",
            "export function load() { return { text: null }; }",
            "load",
            &[],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(value, json!({ "text": null }));
}

#[test]
fn prepare_fast_path_reuses_module_for_same_source_buffer() {
    let mut host = JavaScriptHost::new();
    let source = String::from("export function load() { return 1; }");
    let first = host.prepare("fast.js", &source).unwrap();
    let second = host.prepare("fast.js", &source).unwrap();
    assert_eq!(first, second);

    let (value, _) = host
        .invoke_value(&second, "load", &[], &InvocationContext::default())
        .unwrap();
    assert_eq!(value, ScriptValue::Json("1".into()));
}

#[test]
fn generator_reloads_changed_source_when_buffer_is_reused() {
    let mut host = JavaScriptHost::new();
    let mut source = String::from(
        "import { Collection } from '@salplabs/build'; const files = new Collection(); files.add('BP/entities/old.json', {}); export default files;",
    );
    let pointer = source.as_ptr();
    let length = source.len();
    let first = host.call_generator("mobs.gen.js", &source).unwrap();
    let old = source.find("old.json").unwrap();
    source.replace_range(old..old + 3, "new");
    assert_eq!(source.as_ptr(), pointer);
    assert_eq!(source.len(), length);
    let second = host.call_generator("mobs.gen.js", &source).unwrap();
    let GeneratorOutput::Collection(first) = first else {
        panic!("expected initial collection");
    };
    let GeneratorOutput::Collection(second) = second else {
        panic!("expected updated collection");
    };
    assert_eq!(first[0].path, "BP/entities/old.json");
    assert_eq!(second[0].path, "BP/entities/new.json");
}

#[test]
fn prepare_module_cache_reuses_key_across_equal_source_copies() {
    let mut host = JavaScriptHost::new();
    let first = host
        .prepare("cache.js", "export function load() { return 'same'; }")
        .unwrap();
    let second = host
        .prepare("cache.js", "export function load() { return 'same'; }")
        .unwrap();
    assert_eq!(first, second);

    let changed = host
        .prepare("cache.js", "export function load() { return 'other'; }")
        .unwrap();
    assert_ne!(first, changed);
}

#[test]
fn prepare_fast_path_misses_when_path_differs_for_same_buffer() {
    let mut host = JavaScriptHost::new();
    let source = String::from("export function load() { return 2; }");
    let first = host.prepare("a.js", &source).unwrap();
    let second = host.prepare("b.js", &source).unwrap();
    assert_ne!(first, second);
}

/// A result as a build writes it: JSON is re-encoded from its document, so
/// only whitespace in copied source text is lost.
fn as_written(value: ScriptValue) -> String {
    match value {
        ScriptValue::Json(text) => salp_json::JsonDocument::parse(text)
            .root()
            .map(|root| {
                root.to_json_string(salp_json::JsonWriteOptions {
                    pretty: false,
                    omit_root_schema: false,
                })
            })
            .unwrap_or_default(),
        ScriptValue::Text(text) => text,
        other => format!("{other:?}"),
    }
}

/// Hooks see a document view exactly as they see `JSON.parse` output, and
/// a build writes the same bytes for both.
#[test]
fn document_views_behave_like_parsed_values() {
    let documents = [
        r#"{"a": 1, "b": {"c": [1, 2.5, {"d": null}], "e": "x"}, "f": [], "g": {}}"#,
        r#"{"a": 1, "b": {"c": [1, 2.50, {"d": null}], "e": "x"}, "f": [], "g": {}}"#,
        r#"{"dup": 1, "dup": {"z": 2}, "__proto__": {"p": 1}, "toJSON": "member", "big": 18446744073709551615}"#,
        r#"{"esc": "q\"\\u00e9\n", "uni": "雪😀", "k\u0065y": true, "list": [[1, [2]], {"n": -0.5e3}]}"#,
        r#"[{"id": 1}, {"id": 2, "tags": ["a", "b"]}, 3, "four", null, true]"#,
        r#"{"__proto__": {"p": 1}, "toJSON": "member", "s": "\"q\"\n", "list": [[1, [2]], {"n": -500}]}"#,
        r#"{"b": 1, "10": [2, 1.0], "2": {"z": 1, "1": 0}, "a": {"0": 2.50, "x": [1e2]}}"#,
        r#"{"s": ["\u00e9\ud83d\ude00", 1.0, "\/"], "t": {"u": 2.50, "v": "\u0041"}}"#,
    ];
    let hooks = [
        "return value;",
        "value.added = 1; return value;",
        "if (value && value.b) value.b.c.push({x: 1}); return value;",
        "if (Array.isArray(value)) { value.reverse(); value[0] = 9; } else delete value.a; return value;",
        "return {...value, extra: [value]};",
        "return Object.entries(value).map(([k, v]) => [k, typeof v, Array.isArray(v)]);",
        "const out = []; for (const k in value) out.push(k, k in value); return out;",
        "return JSON.stringify(value);",
        "return Object.keys(value).length ? Object.values(value) : null;",
        "Object.freeze(value); return value;",
        "Object.defineProperty(value, 'hidden', {value: 1, enumerable: false}); return value;",
        "if (!Array.isArray(value)) value.toJSON = () => ({replaced: true}); return value;",
        "return [typeof value.toJSON, 'toJSON' in value, Object.keys(value).includes('toJSON')];",
        "return { inner: value, toJSON() { return { toJSON() { return 2; }, kept: this.inner }; } };",
        "globalThis.kept ??= value; return [globalThis.kept, value];",
        "const copy = JSON.parse(JSON.stringify(value)); copy.copied = true; return copy;",
        "if (value.b) { value.b.c[2].d = 'set'; value.b.e = undefined; } return value;",
        "return Array.isArray(value) ? value.map((item) => item && item.id) : value.b && value.b.c.slice(1);",
        "if (!Array.isArray(value)) value.nan = NaN; return value;",
        "value[0] = 1n; return value;",
        "value.self = value; return value;",
        "const b = value.b; Object.keys(value); if (b) b.e = 'held'; return value;",
        "Object.keys(value); if (value.b) value.b.e = 'after'; return [value, Object.keys(value)];",
        "for (const v of Object.values(value)) if (v && typeof v === 'object' && !Array.isArray(v)) v.seen = Object.keys(v).length; return value;",
    ];
    for hook in hooks {
        let source = format!("export function load(value) {{ {hook} }}");
        for text in documents {
            let document = std::sync::Arc::new(salp_json::JsonDocument::parse(text));
            let parsed = ScriptValue::Json(ScriptValue::document_text(&document).to_owned());
            // Fresh hosts, so state a hook keeps cannot leak between the two runs.
            let run = |argument: ScriptValue| {
                JavaScriptHost::new()
                    .call_value(
                        "views.js",
                        &source,
                        "load",
                        &[argument],
                        &InvocationContext::default(),
                    )
                    .map(|(value, _)| value)
                    // The message, not the stack it was thrown from.
                    .map_err(|error| error.message.lines().next().unwrap_or_default().to_owned())
            };
            let from_view = run(ScriptValue::Document(document.clone())).map(as_written);
            let from_text = run(parsed).map(as_written);
            assert_eq!(from_view, from_text, "hook `{hook}` on {text}");
        }
    }
}

#[test]
fn unwritten_document_parts_keep_their_source_text() {
    let call = |source: &str| {
        let (value, _) = JavaScriptHost::new()
            .call_value(
                "views.js",
                "export function load(value) { value.edit.m = 2; return value; }",
                "load",
                &[ScriptValue::Document(std::sync::Arc::new(
                    salp_json::JsonDocument::parse(source),
                ))],
                &InvocationContext::default(),
            )
            .unwrap();
        value
    };
    // Untouched parts are copied, whitespace and all.
    assert_eq!(
        call(r#"{"keep": {"n": 2.5, "s": "\u001f"}, "edit": {"n": 1}}"#),
        ScriptValue::Json(r#"{"keep":{"n": 2.5, "s": "\u001f"},"edit":{"n":1,"m":2}}"#.to_owned())
    );
    // Literals JavaScript writes differently are copied as it writes them,
    // so the result is the one `JSON.parse` input gives.
    assert_eq!(
        call(
            r#"{"keep": {"n": 2.50, "big": 18446744073709551615, "s": "\u00e9"}, "edit": {"n": 1.0}}"#
        ),
        ScriptValue::Json(
            r#"{"keep":{"n": 2.5, "big": 18446744073709552000, "s": "é"},"edit":{"n":1,"m":2}}"#
                .to_owned()
        )
    );
    // Objects JavaScript reorders or merges are rewritten whole.
    assert_eq!(
        call(r#"{"keep": {"b": 1, "1": [2.50], "b": 3}, "edit": {}}"#),
        ScriptValue::Json(r#"{"keep":{"1":[2.5],"b":3},"edit":{"m":2}}"#.to_owned())
    );
}

#[test]
fn hooks_that_read_many_members_switch_to_parsed_input() {
    let document = std::sync::Arc::new(salp_json::JsonDocument::parse(
        r#"{"keep": {"n": 2.5}, "other": 1}"#,
    ));
    let mut host = JavaScriptHost::new();
    let mut call = |source: &str| {
        host.call_value(
            "budget.js",
            source,
            "load",
            &[ScriptValue::Document(document.clone())],
            &InvocationContext::default(),
        )
        .unwrap()
        .0
    };
    let light = "export function load(value) { return value.keep; }";
    let heavy = "export function load(value) { for (let i = 0; i < 600; i++) value.other; return value.keep; }";
    // Views copy the source spelling; both write the same document.
    let view = ScriptValue::Json(r#"{"n": 2.5}"#.to_owned());
    let parsed = ScriptValue::Json(r#"{"n":2.5}"#.to_owned());
    // A light hook keeps reading views: the untouched literal survives.
    assert_eq!(call(light), view);
    assert_eq!(call(light), view);
    // A heavy hook's first call still used views; later calls get parsed input.
    assert_eq!(call(heavy), view);
    assert_eq!(call(heavy), parsed);
    assert_eq!(call(light), view, "the switch is per hook");
}

#[test]
fn reads_of_a_failed_call_are_not_charged_to_the_next() {
    let document = std::sync::Arc::new(salp_json::JsonDocument::parse(
        r#"{"keep": {"n": 2.5}, "other": 1}"#,
    ));
    let mut host = JavaScriptHost::new();
    let failing = "export function load(value) { for (let i = 0; i < 600; i++) value.other; throw new Error('no'); }";
    let light = "export function load(value) { return value.keep; }";
    let mut call = |source: &str| {
        host.call_value(
            "budget.js",
            source,
            "load",
            &[ScriptValue::Document(document.clone())],
            &InvocationContext::default(),
        )
        .map(|(value, _)| value)
        .map_err(|error| error.to_string())
    };
    assert!(call(failing).is_err());
    let view = ScriptValue::Json(r#"{"n": 2.5}"#.to_owned());
    assert_eq!(call(light).unwrap(), view);
    assert_eq!(call(light).unwrap(), view);
}

#[test]
fn build_imports_are_scoped_to_hook_calls() {
    let source = r#"import { omitFile } from '@salplabs/build';
        export function load() { omitFile(); throw new Error('failed after omitting'); }
        export function check() { omitFile(); }
        export function apply() { return arguments.length; }"#;
    let mut host = JavaScriptHost::new();
    assert!(host
        .call_value(
            "hook.js",
            source,
            "load",
            &[],
            &InvocationContext::default()
        )
        .is_err());
    let err = host
        .call_value_without_context("hook.js", source, "check", &[])
        .unwrap_err();
    assert!(format!("{err:?}").contains("only available during a build hook"));
    let (value, state) = host
        .call_value(
            "hook.js",
            source,
            "apply",
            &[],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(value, ScriptValue::Json("0".into()));
    assert!(!state.omit_file);
}

#[test]
fn restoring_a_script_after_a_failed_edit_loads_it_again() {
    let working = "let count = 0; export function load() { return ++count; }";
    let mut host = JavaScriptHost::new();
    let mut call = |source: &str| {
        host.call_value(
            "edit.js",
            source,
            "load",
            &[],
            &InvocationContext::default(),
        )
        .map(|(value, _)| value)
        .map_err(|error| error.to_string())
    };
    let first = call(working).unwrap();
    for _ in 0..2 {
        let error = call("throw new Error('broken edit');").unwrap_err();
        assert!(error.contains("broken edit"), "{error}");
    }
    assert_eq!(call(working).unwrap(), first);
}

#[test]
fn errors_are_labelled_where_the_script_threw() {
    let mut host = JavaScriptHost::new();
    for message in ["Bad timestamp 10:20:30", "plain"] {
        let source = format!(
            "export function load() {{ const s = '日本語'; throw new Error('{message}'); }}"
        );
        let error = host
            .call_value(
                "where.js",
                &source,
                "load",
                &[],
                &InvocationContext::default(),
            )
            .unwrap_err();
        let prepared = error.src.inner();
        let at = &prepared[error.span.offset()..];
        assert!(at.starts_with("new Error('"), "{at}\n{error}");
    }
}

#[test]
fn derived_objects_do_not_inherit_the_document_serialization() {
    for source in [r#"{"a":1}"#, "[1]"] {
        let doc = std::sync::Arc::new(salp_json::JsonDocument::parse(source));
        let (output, _) = JavaScriptHost::new().call(
            "inherit.js",
            "export function load(value) { return Object.create(value, { b: {value:2, enumerable:true} }); }",
            "load",
            &[ScriptValue::Document(doc)],
            &InvocationContext::default(),
        ).unwrap();
        assert_eq!(output, json!({"b":2}), "{source}");
    }
}

#[test]
fn a_changing_accessor_is_not_mislabeled_as_infinity() {
    for first in ["null", "Infinity"] {
        let source = format!("export function load() {{ let n=0; return {{ get x() {{ return n++ ? 1 : {first}; }} }}; }}");
        let error = JavaScriptHost::new()
            .call(
                "finite.js",
                &source,
                "load",
                &[],
                &InvocationContext::default(),
            )
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("/x") && error.contains("changes while it is read"),
            "{error}"
        );
    }
}

#[test]
fn nested_to_json_sees_its_key_in_a_modified_view() {
    let doc = std::sync::Arc::new(salp_json::JsonDocument::parse("{}"));
    let (output, _) = JavaScriptHost::new()
        .call(
            "nested.js",
            "export function load(value) { value.child = { toJSON(key) { return key; } }; return value; }",
            "load",
            &[ScriptValue::Document(doc)],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(output, json!({"child":"child"}));
}

fn write_view_child(body: &str) -> Result<serde_json::Value, String> {
    let doc = std::sync::Arc::new(salp_json::JsonDocument::parse("{}"));
    JavaScriptHost::new()
        .call(
            "nested.js",
            &format!("export function load(v) {{ {body} return v; }}"),
            "load",
            &[ScriptValue::Document(doc)],
            &InvocationContext::default(),
        )
        .map(|(value, _)| value)
        .map_err(|error| error.to_string())
}

#[test]
fn view_child_rejects_boxed_bigints() {
    assert!(write_view_child("v.child = Object(1n);").is_err());
}

#[test]
fn view_child_captures_array_length_before_reading_members() {
    let value = write_view_child(
        "const a = [1,2]; Object.defineProperty(a, 0, {get(){a.length=1;return 1}}); v.child=a;",
    )
    .unwrap();
    assert_eq!(value, json!({"child":[1,null]}));
}

#[test]
fn view_child_keeps_function_property_keys() {
    let value = write_view_child("v.child={fn:Object.assign(function(){},{toJSON(k){return k}})};")
        .unwrap();
    assert_eq!(value, json!({"child":{"fn":"fn"}}));
}

#[test]
fn view_serializer_handles_copies_with_a_to_json_key() {
    let value = write_view_child("v.toJSON = () => ({ ...v, ok: 1 });").unwrap();
    assert_eq!(value, json!({"ok":1}));
}

#[test]
fn view_serializer_rejects_a_boxed_bigint_from_to_json() {
    assert!(write_view_child("v.toJSON = () => Object(1n);").is_err());
}

#[test]
fn view_serializer_converts_boxed_numbers_as_javascript_does() {
    let value = write_view_child(
        "v.toJSON = () => new class extends Number { [Symbol.toPrimitive]() { return 42 } }(1);",
    )
    .unwrap();
    assert_eq!(value, json!(42));
}

#[test]
fn view_serializer_does_not_inspect_proxy_symbols() {
    let value = write_view_child("v.child = new Proxy({toJSON(){return 'hello'}}, {get(t,k){if(typeof k==='symbol') throw Error('unexpected symbol'); return t[k]}});").unwrap();
    assert_eq!(value, json!({"child":"hello"}));
}

#[test]
fn non_extensible_views_keep_their_own_edits_with_a_view_prototype() {
    for (input, assignment, expected) in [
        (r#"[{},{"x":3}]"#, "a.x = 2;", json!({"x":2})),
        ("[[],[3]]", "a[0] = 2;", json!([2])),
    ] {
        for prototype in ["b", "new Proxy(b, {get(t,k) {return t[k]}})"] {
            let doc = std::sync::Arc::new(salp_json::JsonDocument::parse(input));
            let source = format!(
                "export function load([a,b]) {{
                    {assignment}
                    Object.setPrototypeOf(a,{prototype});
                    Object.preventExtensions(a);
                    return a;
                }}"
            );
            let (output, _) = JavaScriptHost::new()
                .call(
                    "views.js",
                    &source,
                    "load",
                    &[ScriptValue::Document(doc)],
                    &InvocationContext::default(),
                )
                .unwrap();
            assert_eq!(output, expected, "{prototype}");
        }
    }
}

#[test]
fn materializing_views_preserves_nested_edits_despite_inherited_setters() {
    for (input, key, expected) in [
        (r#"[{"x":{}},{}]"#, "x", json!({"x":{"y":2}})),
        ("[[{}],[]]", "0", json!([{"y":2}])),
    ] {
        let doc = std::sync::Arc::new(salp_json::JsonDocument::parse(input));
        let source = format!(
            "export function load([a,b]) {{
                a['{key}'].y = 2;
                Object.defineProperty(b, '{key}', {{set(value) {{}}}});
                Object.setPrototypeOf(a,b);
                Object.preventExtensions(a);
                return a;
            }}"
        );
        let (output, _) = JavaScriptHost::new()
            .call(
                "views.js",
                &source,
                "load",
                &[ScriptValue::Document(doc)],
                &InvocationContext::default(),
            )
            .unwrap();
        assert_eq!(output, expected);
    }
}

#[test]
fn materializing_views_ignores_setters_on_the_original_prototype() {
    for (input, key, kind, expected) in [
        (r#"[{"x":{}},{}]"#, "x", "Object", json!({"x":{"y":2}})),
        ("[[{}],[]]", "0", "Array", json!([{"y":2}])),
    ] {
        let doc = std::sync::Arc::new(salp_json::JsonDocument::parse(input));
        let source = format!(
            "export function load([a,b]) {{
                a['{key}'].y = 2;
                Object.setPrototypeOf(b, null);
                Object.defineProperty({kind}.prototype, '{key}', {{set(value) {{}}, configurable: true}});
                try {{
                    Object.setPrototypeOf(a,b);
                    Object.preventExtensions(a);
                }} finally {{
                    delete {kind}.prototype['{key}'];
                }}
                return a;
            }}"
        );
        let (output, _) = JavaScriptHost::new()
            .call(
                "views.js",
                &source,
                "load",
                &[ScriptValue::Document(doc)],
                &InvocationContext::default(),
            )
            .unwrap();
        assert_eq!(output, expected);
    }
}

#[test]
fn materializing_views_uses_an_own_data_descriptor() {
    let doc = std::sync::Arc::new(salp_json::JsonDocument::parse(r#"{"x":{}}"#));
    let source = "export function load(a) {
        a.x.y = 2;
        Object.defineProperty(Object.prototype, 'get', {set(v) {}, configurable: true});
        try {
            Object.setPrototypeOf(a, {});
            Object.preventExtensions(a);
        } finally {
            delete Object.prototype.get;
        }
        return a;
    }";
    let (output, _) = JavaScriptHost::new()
        .call(
            "views.js",
            source,
            "load",
            &[ScriptValue::Document(doc)],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(output, json!({"x":{"y":2}}));
}

#[test]
fn materializing_views_ignores_proxies_above_the_array_prototype() {
    let doc = std::sync::Arc::new(salp_json::JsonDocument::parse("[{}]"));
    let source = "export function load(a) {
        a[0].y = 2;
        const parent = Object.getPrototypeOf(Array.prototype);
        Object.setPrototypeOf(Array.prototype, new Proxy(parent, {
            has() { throw Error('unexpected membership check'); },
            set() { return true; }
        }));
        try {
            Object.preventExtensions(a);
        } finally {
            Object.setPrototypeOf(Array.prototype, parent);
        }
        return a;
    }";
    let (output, _) = JavaScriptHost::new()
        .call(
            "views.js",
            source,
            "load",
            &[ScriptValue::Document(doc)],
            &InvocationContext::default(),
        )
        .unwrap();
    assert_eq!(output, json!([{"y":2}]));
}

#[test]
fn build_module_runtime_exports_match_rust_list() {
    let mut host = JavaScriptHost::new();
    let (value, _) = host
        .call(
            "exports.js",
            "import * as build from '@salplabs/build'; export function load() { return Object.keys(build); }",
            "load",
            &[],
            &InvocationContext::default(),
        )
        .unwrap();
    let mut runtime: Vec<String> = serde_json::from_value(value).unwrap();
    runtime.sort();
    let mut expected: Vec<String> = salp_script::BUILD_EXPORTS
        .iter()
        .map(|name| (*name).to_owned())
        .collect();
    expected.sort();
    assert_eq!(runtime, expected);
}

#[test]
fn collection_and_resolve_relative_work_outside_hooks_and_collection_is_not_global() {
    let mut host = JavaScriptHost::new();
    let global_error = host
        .call_generator(
            "global.gen.js",
            "const files = new Collection(); export default files;",
        )
        .unwrap_err();
    assert!(
        global_error.to_string().contains("Collection"),
        "{global_error}"
    );

    let output = host
        .call_generator(
            "paths.gen.js",
            "import { Collection, resolveRelative } from '@salplabs/build'; const files = new Collection(); files.add(resolveRelative('BP/items/gen.js', '../entities/pig.json'), { ok: true }); export default files;",
        )
        .unwrap();
    assert_eq!(
        output,
        GeneratorOutput::Collection(vec![salp_script::GeneratedFile {
            path: "BP/entities/pig.json".into(),
            content: json_arg(json!({"ok": true})),
            transformers: vec![],
        }])
    );

    let hook_outside = host
        .call_generator(
            "hook-outside.gen.js",
            "import { omitFile } from '@salplabs/build'; omitFile(); export default 1;",
        )
        .unwrap_err();
    assert!(
        hook_outside
            .to_string()
            .contains("omitFile is only available during a build hook"),
        "{hook_outside}"
    );

    let unknown = host
        .call_generator(
            "unknown.gen.js",
            "import { nope } from '@salplabs/build'; export default nope;",
        )
        .unwrap_err();
    assert!(
        unknown
            .to_string()
            .contains("`@salplabs/build` has no export `nope`"),
        "{unknown}"
    );
}

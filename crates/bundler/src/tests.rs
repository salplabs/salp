use super::*;
use salp_fs::MemFs;
use salp_revision::Revision;

#[tokio::test]
async fn destructuring_assignments_preserve_authored_keys() {
    for minify in [false, true] {
        let output = bundle_mode(&[
            ("main.js", "import {read} from './dep.js'; export function check() { return read(); }"),
            ("dep.js", "let value = 0; export function read() { ({value} = {value: 42}); const first = value; ({value = 9} = {value: 43}); const second = value; ({value = 9} = {}); const fallback = value; ({nested: {value}} = {nested: {value: 6}}); const nested = value; for ({value} of [{value: 7}]) {} const local = (value) => { ({value} = {value: 8}); return value; }; return [first, second, fallback, nested, value, local(0)]; }"),
        ], "main.js", minify).await.unwrap();
        assert!(
            output.chunks.is_empty(),
            "exercise the scope-hoisted linker"
        );
        assert_eq!(run(&output), serde_json::json!([42, 43, 9, 6, 7, 8]));
    }
}

async fn bundle(files: &[(&str, &str)], entry: &str) -> Result<Bundle, BundleError> {
    bundle_mode(files, entry, false).await
}
async fn bundle_mode(
    files: &[(&str, &str)],
    entry: &str,
    minify: bool,
) -> Result<Bundle, BundleError> {
    let fs = MemFs::with_files(files.iter().copied());
    let source = fs.read(Utf8Path::new(entry)).await?;
    super::bundle(
        &fs,
        Utf8Path::new(entry),
        &source,
        &BundleOptions {
            minify,
            ..BundleOptions::default()
        },
        None,
    )
    .await
}
fn run(payload: &Bundle) -> serde_json::Value {
    if !payload.chunks.is_empty() {
        return native_run(payload, "main.js", &[]).unwrap();
    }
    let execute = |code: &str| {
        let mut host = salp_script::JavaScriptHost::new();
        let module = host.prepare("bundle.js", code).unwrap();
        script_json(
            host.invoke_value(
                &module,
                "check",
                &[],
                &salp_script::InvocationContext::default(),
            )
            .unwrap()
            .0,
        )
    };
    let result = execute(&payload.code);
    let minified = typescript::transpile_bundle(
        "bundle.js",
        &payload.code,
        true,
        SourceMapMode::Off,
        false,
        &[],
    )
    .unwrap();
    assert_eq!(
        execute(&minified.code),
        result,
        "minification changed module behavior"
    );
    result
}
#[tokio::test]
async fn live_bindings_shared_dependencies_and_shadowing() {
    let output = bundle(&[
        ("main.ts", "import { value, inc } from './counter.js'; import * as ns from './counter.js'; import { read } from './reader.js'; export function check() { inc(); const shadow = (value: number) => value + 10; return [value, ns.value, read(), shadow(2), {value}]; }"),
        ("counter.ts", "export let value = 0; export function inc() { value++; }"),
        ("reader.js", "import {value} from './counter.js'; export const read = () => value;"),
    ], "main.ts").await.unwrap();
    assert_eq!(run(&output), serde_json::json!([1, 1, 1, 12, {"value":1}]));
    let map: serde_json::Value = serde_json::from_str(output.map.as_deref().unwrap()).unwrap();
    let sources: BTreeSet<_> = std::iter::once(output.map.as_ref().unwrap())
        .chain(
            output
                .chunks
                .values()
                .filter_map(|chunk| chunk.map.as_ref()),
        )
        .flat_map(|map| {
            serde_json::from_str::<serde_json::Value>(map).unwrap()["sources"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s.as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        })
        .collect();
    assert_eq!(sources.len(), 3);
    assert_eq!(map["sourceRoot"], "salp:///");
    assert!(map["sourcesContent"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s.as_str().unwrap().contains("value: number")));
}
#[tokio::test]
async fn defaults_destructuring_reexports_and_namespaces() {
    let output = bundle(&[
        ("main.js", "import foo, {named} from './bar.js'; import * as ns from './bar.js'; const {named: local} = ns; const { foo: bar } = {foo}; export function check() { return [foo(), named, local, bar(), ns.hidden]; }"),
        ("bar.js", "export { default, value as named } from './value.js'; export * from './value.js'; export * as details from './value.js';"),
        ("value.js", "export default function () { return 42; } export const value = 3; export const hidden = 9;"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!([42, 3, 3, 42, 9]));
}
#[tokio::test]
async fn npm_exports_and_tsconfig_aliases() {
    let output = bundle(&[
        ("main.ts", "import { answer } from 'demo/sub'; import { extra } from '#local'; export function check() { return answer + extra; }"),
        ("node_modules/demo/package.json", r#"{"type":"module","exports":{"./sub":{"import":"./esm.js","require":"./cjs.js"}}}"#),
        ("node_modules/demo/esm.js", "export const answer = 40;"),
        ("tsconfig.json", r##"{"compilerOptions":{"paths":{"#local":["./local.ts"]}}}"##),
        ("local.ts", "export const extra: number = 2;"),
    ], "main.ts").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(42));
}
/// The generated configs map packages to declarations, which don't run. The
/// project's own aliases apply whether or not the generated configs exist.
#[tokio::test]
async fn generated_script_types_do_not_change_what_a_build_resolves() {
    let sources = [
        ("BP/main.ts", "import { answer } from 'demo'; import { extra } from '#local'; export function check() { return answer + extra; }"),
        ("node_modules/demo/package.json", r#"{"type":"module","exports":"./demo.js"}"#),
        ("node_modules/demo/demo.js", "export const answer = 40;"),
        ("tsconfig.json", r##"{"compilerOptions":{"paths":{"#local":["./local.ts"]}},"files":[],"references":[{"path":"./salp/.local/types"}]}"##),
        ("local.ts", "export const extra: number = 2;"),
    ];
    let generated = [
        (
            "salp/.local/types/tsconfig.json",
            r#"{"files":[],"references":[{"path":"./BP/tsconfig.scripts.json"}]}"#,
        ),
        (
            "salp/.local/types/BP/tsconfig.scripts.json",
            r#"{"extends":"../../../../tsconfig.json","compilerOptions":{"paths":{"demo":["../npm/demo/index.d.ts"]}},"include":["../../../../BP/**/*"]}"#,
        ),
        (
            "salp/.local/types/npm/demo/index.d.ts",
            "export declare const other: number;",
        ),
    ];
    let output = bundle(&sources, "BP/main.ts").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(42));
    let output = bundle(&[&sources[..], &generated[..]].concat(), "BP/main.ts")
        .await
        .unwrap();
    assert_eq!(run(&output), serde_json::json!(42));
}
#[tokio::test]
async fn module_paths_reject_lone_surrogates_before_resolution() {
    for source in [
        r#"import './\ud800.js';"#,
        r#"export { value } from './\ud800.js';"#,
        r#"export * from './\ud800.js';"#,
        r#"export const load = () => import('./\ud800.js');"#,
        r#"export const load = () => import(`./\ud800.js`);"#,
        r#"export const load = name => import('./\ud800' + name + '.js');"#,
        r#"const modules = import.meta.globEager('./\ud800*.js');"#,
        r#"const modules = import.meta.globEager('./*.js', { import: '\ud800' });"#,
    ] {
        let error = bundle(&[("main.js", source)], "main.js")
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("lone surrogates"), "{source}: {error}");
    }
}

#[tokio::test]
async fn unicode_paths_and_ordinary_surrogate_strings_keep_their_values() {
    let output = bundle(&[
        ("main.js", r#"import { value } from './\ud83d\ude80.js'; export function check() { return [value, '\ud800'.charCodeAt(0)]; }"#),
        ("🚀.js", "export const value = 42;"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!([42, 55296]));
}

#[tokio::test]
async fn unsupported_semantics_are_diagnosed() {
    for source in ["const v = require('demo');", "module.exports = {};"] {
        let error = bundle(&[("main.js", source)], "main.js")
            .await
            .err()
            .unwrap()
            .to_string();
        assert!(error.contains("main.js"), "{error}");
        assert!(
            error.contains("not supported") || error.contains("unsupported"),
            "{error}"
        );
    }
}
#[tokio::test]
async fn missing_and_ambiguous_exports_fail() {
    let error = bundle(
        &[
            ("main.js", "import {missing} from './dep.js';"),
            ("dep.js", "export const a = 1;"),
        ],
        "main.js",
    )
    .await
    .err()
    .unwrap()
    .to_string();
    assert!(error.contains("does not export `missing`"), "{error}");
    let error = bundle(
        &[
            ("main.js", "import {value} from './bar.js';"),
            ("bar.js", "export * from './a.js'; export * from './b.js';"),
            ("a.js", "export const value=1;"),
            ("b.js", "export const value=2;"),
        ],
        "main.js",
    )
    .await
    .err()
    .unwrap()
    .to_string();
    assert!(error.contains("ambiguous export `value`"), "{error}");
}
#[tokio::test]
#[cfg(unix)]
async fn extensionless_import_prefers_linked_typescript_over_javascript() {
    let directory = tempfile::tempdir().unwrap();
    let fs = salp_fs::NativeFs::new(directory.path());
    let entry = "import {value} from './dep'; export function check() { return value; }";
    for (path, source) in [
        ("main.js", entry),
        ("real.ts", "export const value = 1;"),
        ("dep.js", "export const value = 2;"),
    ] {
        fs.write(Utf8Path::new(path), source.as_bytes())
            .await
            .unwrap();
    }
    std::os::unix::fs::symlink("real.ts", directory.path().join("dep.ts")).unwrap();
    let output = super::bundle(
        &fs,
        Utf8Path::new("main.js"),
        entry.as_bytes(),
        &BundleOptions::default(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(run(&output), serde_json::json!(1));
}

#[tokio::test]
#[cfg(unix)]
async fn native_package_symlinks_resolve_transitive_dependencies() {
    use salp_fs::NativeFs;
    let directory = tempfile::tempdir().unwrap();
    let fs = NativeFs::new(directory.path());
    for (path, source) in [
        (
            "main.js",
            "import {value} from 'demo'; export function check() { return value; }",
        ),
        (
            "node_modules/.store/demo/package.json",
            r#"{"type":"module","exports":"./index.js"}"#,
        ),
        (
            "node_modules/.store/demo/index.js",
            "import {answer} from 'dep'; export const value = answer;",
        ),
        (
            "node_modules/.store/demo/node_modules/dep/package.json",
            r#"{"type":"module","exports":"./index.js"}"#,
        ),
        (
            "node_modules/.store/demo/node_modules/dep/index.js",
            "export const answer = 42;",
        ),
    ] {
        fs.write(Utf8Path::new(path), source.as_bytes())
            .await
            .unwrap();
    }
    std::os::unix::fs::symlink(".store/demo", directory.path().join("node_modules/demo")).unwrap();
    let payload = super::bundle(
        &fs,
        Utf8Path::new("main.js"),
        &fs.read(Utf8Path::new("main.js")).await.unwrap(),
        &BundleOptions::default(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(run(&payload), serde_json::json!(42));
}

#[tokio::test]
async fn destructuring_and_generated_name_collisions() {
    let output = bundle(&[
        ("main.js", "import value from './dep.js'; const {a = 2, b: local} = value; const __salp_bundle_m0_0 = 4; export function check() { return [{a}, local, __salp_bundle_m0_0]; }"),
        ("dep.js", "export default {a: 1, b: 3};"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!([{ "a": 1 }, 3, 4]));
}

#[tokio::test]
async fn source_maps_trace_linked_statements_to_typescript() {
    let output = bundle(&[
        ("main.ts", "import {read} from './dep.js';\nexport function check() { return read(); }"),
        ("dep.ts", "export const message: string = '😀';\nexport function read(): string {\n  return message;\n}\n"),
    ], "main.ts").await.unwrap();
    let map = SourceMap::from_json_string(output.map.as_deref().unwrap()).unwrap();
    let lookup = map.generate_lookup_table();
    let offset = output.code.find("return ").unwrap();
    let preceding = &output.code[..offset];
    let line = preceding.bytes().filter(|b| *b == b'\n').count() as u32;
    let column = preceding
        .rsplit('\n')
        .next()
        .unwrap()
        .encode_utf16()
        .count() as u32;
    let original = map.lookup_source_view_token(&lookup, line, column).unwrap();
    assert_eq!(original.get_source(), Some("dep.ts"));
    assert_eq!(original.get_src_line(), 2);
}

#[tokio::test]
async fn cyclic_functions_namespaces_and_live_bindings() {
    let output = bundle(&[
        ("main.js", "import {initial, read, bump, namespace} from './dep.js'; export let value = 1; export function answer() { return 42; } export function increment() { value++; } export function check() { bump(); return [initial, read(), namespace.value, namespace.answer(), Object.prototype.toString.call(namespace), Object.isFrozen(namespace)]; }"),
        ("dep.js", "import * as main from './main.js'; import {value, answer} from './main.js'; export const initial = answer(); export const namespace = main; export const read = () => value; export function bump() { main.increment(); }"),
    ], "main.js").await.unwrap();
    assert_eq!(
        run(&output),
        serde_json::json!([42, 2, 2, 42, "[object Module]", false])
    );
}

#[tokio::test]
async fn cyclic_anonymous_default_function_is_hoisted() {
    let output = bundle(&[
        ("main.js", "import {initial} from './dep.js'; export default function () { return 42; } export function check() { return initial; }"),
        ("dep.js", "import answer from './main.js'; export const initial = answer();"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(42));
}

#[tokio::test]
async fn cyclic_lexical_binding_keeps_temporal_dead_zone() {
    for import in [
        "import {value} from './main.js'; export const early = value;",
        "import * as ns from './main.js'; export const early = ns.value;",
    ] {
        for minify in [false, true] {
            let output = bundle_mode(
                &[
                    ("main.js", "import './dep.js'; export const value = 42; export const check = () => value;"),
                    ("dep.js", import),
                ],
                "main.js",
                minify,
            )
            .await
            .unwrap();
            if output.chunks.is_empty() {
                let mut host = salp_script::JavaScriptHost::new();
                assert!(
                    host.prepare("bundle.js", &output.code).is_err(),
                    "{}",
                    output.code
                );
            } else {
                assert!(native_run(&output, "main.js", &[]).is_err());
            }
        }
    }
}

#[tokio::test]
async fn cyclic_barrels_resolve_diamonds_and_explicit_exports() {
    let output = bundle(&[
        ("main.js", "import {value, increment} from './a.js'; export function check() { increment(); return value; }"),
        ("a.js", "export * from './b.js'; export * from './value.js';"),
        ("b.js", "export * from './a.js'; export * from './value.js';"),
        ("value.js", "export let value = 41; export function increment() { value++; }"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(42));
    let output = bundle(
        &[
            (
                "main.js",
                "import {value} from './a.js'; export function check() { return value; }",
            ),
            ("a.js", "export {value} from './b.js';"),
            ("b.js", "export * from './a.js'; export const value = 42;"),
        ],
        "main.js",
    )
    .await
    .unwrap();
    assert_eq!(run(&output), serde_json::json!(42));
}

#[tokio::test]
async fn circular_reexports_without_binding_are_diagnosed() {
    let error = bundle(
        &[
            ("main.js", "export {value} from './a.js';"),
            ("a.js", "export {value} from './main.js';"),
        ],
        "main.js",
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(error.contains("circular re-export"), "{error}");
}

#[tokio::test]
async fn export_before_import_keeps_original_live_binding() {
    let output = bundle(&[
        ("main.js", "import {value, increment} from './barrel.js'; export function check() { increment(); return value; }"),
        ("barrel.js", "export {value, increment}; import {value, increment} from './value.js';"),
        ("value.js", "export let value = 41; export function increment() { value++; }"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(42));
}

#[tokio::test]
async fn dynamic_runtime_imports_are_preserved() {
    let source = "export async function check() { const {world} = await import('@minecraft/server'); return world; }";
    let fs = MemFs::default();
    let options = BundleOptions {
        external: BTreeSet::from(["@minecraft/server".into()]),
        ..BundleOptions::default()
    };
    let output = super::bundle(
        &fs,
        Utf8Path::new("main.ts"),
        source.as_bytes(),
        &options,
        None,
    )
    .await
    .unwrap();
    assert!(
        output.code.contains("import(\"@minecraft/server\")"),
        "{}",
        output.code
    );
    assert!(output.bundled_sources.is_empty());
}

#[tokio::test]
async fn cyclic_evaluation_order_and_var_instantiation() {
    let output = bundle(&[
        ("main.js", "import {early, order} from './a.js'; export var value = 42; order.push('main'); export function check() { return [early === undefined, order, value]; }"),
        ("a.js", "import './b.js'; import {value} from './main.js'; export const early = value; export const order = ['a'];"),
        ("b.js", "import {order} from './a.js'; export function append() { order.push('b'); }"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!([true, ["a", "main"], 42]));
    let output = bundle(&[
        ("main.js", "import {order} from './a.js'; import {append} from './b.js'; order.push('main'); export function check() { append(); return order; }"),
        ("a.js", "import {append} from './b.js'; export const order = ['a']; append();"),
        ("b.js", "import {order} from './a.js'; export function append() { order.push('b'); }"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(["a", "b", "main", "b"]));
}

#[tokio::test]
async fn external_reexport_diamonds_share_binding_identity() {
    let files = [
        ("main.js", "import {world, runtime} from './barrel.js'; export {world, runtime}; export const check = () => [world === runtime.world, world.value];"),
        ("barrel.js", "export * from './a.js'; export * from './b.js'; export {runtime} from './a.js';"),
        ("a.js", "export {world} from '@minecraft/server'; export * as runtime from '@minecraft/server';"),
        ("b.js", "export {world, runtime}; import {world} from '@minecraft/server'; import * as runtime from '@minecraft/server';"),
    ];
    let fs = MemFs::with_files(files.iter().copied());
    let options = BundleOptions {
        external: BTreeSet::from(["@minecraft/server".into()]),
        ..BundleOptions::default()
    };
    let output = super::bundle(
        &fs,
        Utf8Path::new("main.js"),
        files[0].1.as_bytes(),
        &options,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        native_run(
            &output,
            "main.js",
            &[("@minecraft/server", "export const world = {value:42};")]
        )
        .unwrap(),
        serde_json::json!([true, 42])
    );
    let flat_files = [
        (
            "main.js",
            "import {world} from './barrel.js'; export const check = () => world.value;",
        ),
        (
            "barrel.js",
            "export * from './a.js'; export * from './b.js';",
        ),
        ("a.js", "export {world} from '@minecraft/server';"),
        (
            "b.js",
            "export {world}; import {world} from '@minecraft/server';",
        ),
    ];
    let fs = MemFs::with_files(flat_files.iter().copied());
    let flat = super::bundle(
        &fs,
        Utf8Path::new("main.js"),
        flat_files[0].1.as_bytes(),
        &options,
        None,
    )
    .await
    .unwrap();
    assert!(flat.chunks.is_empty());
    assert_eq!(
        native_run(
            &flat,
            "main.js",
            &[("@minecraft/server", "export const world = {value:42};")]
        )
        .unwrap(),
        serde_json::json!(42)
    );
}

#[tokio::test]
async fn cyclic_star_conflicts_are_omitted_and_explicit_exports_win() {
    let files = [
        ("main.js", "import * as ns from './a.js'; export function check() { return [Object.keys(ns), ns.other]; }"),
        ("a.js", "export * from './b.js'; export * from './first.js';"),
        ("b.js", "export * from './a.js'; export * from './second.js';"),
        ("first.js", "export const value = 1; export const other = 42;"),
        ("second.js", "export const value = 2;"),
    ];
    let output = bundle(&files, "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!([["other"], 42]));
    let mut files = files;
    files[0].1 = "import {value} from './a.js'; export function check() { return value; }";
    let error = bundle(&files, "main.js").await.unwrap_err().to_string();
    assert!(error.contains("ambiguous export"), "{error}");
    files[1].1 =
        "export * from './b.js'; export * from './first.js'; export {value} from './first.js';";
    let output = bundle(&files, "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(1));
}

#[tokio::test]
async fn empty_and_type_only_modules_can_be_bundled() {
    for source in [
        "",
        "import './types.js';",
        "import type {Settings} from './types.js';",
    ] {
        for minify in [false, true] {
            let output = bundle_mode(
                &[
                    ("main.ts", source),
                    ("types.ts", "export interface Settings {enabled: boolean}"),
                ],
                "main.ts",
                minify,
            )
            .await
            .unwrap();
            let mut host = salp_script::JavaScriptHost::new();
            assert!(
                host.prepare("bundle.js", &output.code).is_ok(),
                "{}",
                output.code
            );
        }
    }
}

fn native_run(
    bundle: &Bundle,
    entry: &str,
    externals: &[(&str, &str)],
) -> Result<serde_json::Value, String> {
    use rquickjs::{Context, Ctx, Error, Function, Module, Runtime, Value};
    struct Resolver;
    impl rquickjs::loader::Resolver for Resolver {
        fn resolve<'js>(
            &mut self,
            _: &Ctx<'js>,
            base: &str,
            name: &str,
            _: Option<rquickjs::loader::ImportAttributes<'js>>,
        ) -> rquickjs::Result<String> {
            Ok(if name.starts_with('.') {
                salp_fs::normalize_lexical_path(
                    &Utf8Path::new(base)
                        .parent()
                        .unwrap_or(Utf8Path::new(""))
                        .join(name),
                )
                .to_string()
            } else {
                name.into()
            })
        }
    }
    struct Loader(BTreeMap<String, String>);
    impl rquickjs::loader::Loader for Loader {
        fn load<'js>(
            &mut self,
            ctx: &Ctx<'js>,
            name: &str,
            _: Option<rquickjs::loader::ImportAttributes<'js>>,
        ) -> rquickjs::Result<Module<'js>> {
            let source = self.0.get(name).ok_or_else(|| Error::new_loading(name))?;
            let module = Module::declare(ctx.clone(), name, source.as_bytes())?;
            module.meta()?.set("url", name)?;
            Ok(module)
        }
    }
    let runtime = Runtime::new().unwrap();
    let mut files: BTreeMap<_, _> = bundle
        .chunks
        .iter()
        .map(|(path, chunk)| (path.to_string(), chunk.code.clone()))
        .collect();
    files.extend(
        externals
            .iter()
            .map(|(name, code)| (name.to_string(), code.to_string())),
    );
    runtime.set_loader(Resolver, Loader(files));
    let context = Context::full(&runtime).unwrap();
    context.with(|ctx| {
        let execute = || -> rquickjs::Result<serde_json::Value> {
            ctx.eval::<(), _>("globalThis.trace = [];")?;
            let module = Module::declare(ctx.clone(), entry, bundle.code.as_bytes())?;
            module.meta()?.set("url", entry)?;
            let (module, ready) = module.eval()?;
            ready.finish::<()>()?;
            let check: Function = module.get("check")?;
            let result: Value = check.call(())?;
            let result = if let Some(promise) = result.as_promise() {
                promise.finish::<Value>()?
            } else {
                result
            };
            let text = ctx.json_stringify(result)?.unwrap().to_string()?;
            Ok(serde_json::from_str(&text).unwrap())
        };
        execute().map_err(|error| {
            if error.is_exception() {
                let exception = ctx.catch();
                if let Some(object) = exception.as_object() {
                    if let Ok(message) = object.get::<_, String>("message") {
                        return message;
                    }
                }
            }
            error.to_string()
        })
    })
}

#[tokio::test]
async fn dynamic_chunks_are_lazy_and_share_static_module_instances() {
    let files = [
        ("main.ts", "import {value, inc} from './shared.js'; export async function check() { const before = trace.slice(); const [a,b] = await Promise.all([import('./lazy.js'), import('./lazy.js')]); inc(); return [before, trace, a === b, a.read(), value]; }"),
        ("shared.ts", "trace.push('shared'); export let value = 1; export function inc() {value++;}"),
        ("lazy.ts", "import {value} from './shared.js'; trace.push('lazy'); export const read = () => value;"),
    ];
    for minify in [false, true] {
        let output = bundle_mode(&files, "main.ts", minify).await.unwrap();
        assert_eq!(output.chunks.len(), 2);
        assert_eq!(
            native_run(&output, "main.js", &[]).unwrap(),
            serde_json::json!([["shared"], ["shared", "lazy"], true, 2, 2])
        );
    }
}

#[tokio::test]
async fn top_level_await_evaluates_independent_branches_concurrently() {
    let files = [
        ("main.js", "import {a} from './a.js'; import {b} from './b.js'; trace.push('main'); export const check = () => [a,b,trace];"),
        ("a.js", "trace.push('a:start'); await new Promise(resolve => {globalThis.release = resolve;}); trace.push('a:end'); export const a = 1;"),
        ("b.js", "trace.push('b:start'); globalThis.release(); await Promise.resolve(); trace.push('b:end'); export const b = 2;"),
    ];
    for minify in [false, true] {
        let output = bundle_mode(&files, "main.js", minify).await.unwrap();
        assert_eq!(
            native_run(&output, "main.js", &[]).unwrap(),
            serde_json::json!([1, 2, ["a:start", "b:start", "a:end", "b:end", "main"]])
        );
    }
}

#[tokio::test]
async fn async_cycles_and_for_await_keep_native_semantics() {
    let files = [
        ("main.js", "import {initial, value} from './dep.js'; export function answer() {return 42;} export const check = () => [initial,value];"),
        ("dep.js", "import {answer} from './main.js'; export const initial = answer(); export let value = 0; for await (const item of [Promise.resolve(1), Promise.resolve(2)]) {value += item;}"),
    ];
    for minify in [false, true] {
        let output = bundle_mode(&files, "main.js", minify).await.unwrap();
        assert_eq!(
            native_run(&output, "main.js", &[]).unwrap(),
            serde_json::json!([42, 3])
        );
    }
}

#[tokio::test]
async fn rejected_dynamic_modules_are_cached_and_unknown_routes_reject() {
    let files = [
        ("main.js", "export async function check() { const results=[]; for (let i=0;i<2;i++) {try {await import('./bad.js');} catch(error) {results.push(error.message);}} try {await import(Symbol());} catch (error) {results.push(error instanceof TypeError);} try {await import('missing-' + 'module');} catch(error) {results.push(error instanceof TypeError);} return [results,trace]; }"),
        ("bad.js", "trace.push('bad'); await Promise.resolve(); throw new Error('failed');"),
    ];
    let output = bundle(&files, "main.js").await;
    // A statically known missing import is diagnosed during the build.
    assert!(output.is_err());
    let files = [
        ("main.js", "export async function check() { const results=[]; for (let i=0;i<2;i++) {try {await import('./bad.js');} catch(error) {results.push(error.message);}} try {await import(Symbol());} catch(error) {results.push(error instanceof TypeError);} let unknown='missing-module'; try {await import(unknown);} catch(error) {results.push(error instanceof TypeError);} return [results,trace]; }"),
        files[1],
    ];
    let output = bundle(&files, "main.js").await.unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!([["failed", "failed", true, true], ["bad"]])
    );
}

#[tokio::test]
async fn computed_import_templates_concatenation_and_variables_include_typescript() {
    for source in [
        "const name='one'; return (await import(`./features/${name}.js`)).value;",
        "const name='one'; return (await import('./features/' + name + '.js')).value;",
        "const path='./features/one.js'; return (await import(path)).value;",
    ] {
        let main = format!("export async function check() {{{source}}}");
        for minify in [false, true] {
            let output = bundle_mode(
                &[
                    ("main.ts", &main),
                    ("features/one.ts", "export const value: number = 42;"),
                ],
                "main.ts",
                minify,
            )
            .await
            .unwrap();
            assert_eq!(
                native_run(&output, "main.js", &[]).unwrap(),
                serde_json::json!(42)
            );
        }
    }
}

#[tokio::test]
async fn native_meta_and_direct_eval_preserve_module_scope() {
    let output = bundle(&[
        ("main.js", "import {read} from './dep.js'; export const check = () => read();"),
        ("dep.js", "const local = 42; export function read() {return [eval('local'), typeof import.meta.url];}"),
    ], "main.js").await.unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!([42, "string"])
    );
}

#[tokio::test]
async fn runtime_wildcards_preserve_native_conflicts_overrides_and_namespaces() {
    let files = [
        ("main.js", "import * as ns from './barrel.js'; import {world} from './barrel.js'; export const check = () => [world.value, Object.keys(ns), ns.shared];"),
        ("barrel.js", "export * from '@minecraft/server'; export * from '@minecraft/server-ui'; export const shared = 'override';"),
    ];
    let fs = MemFs::with_files(files.iter().copied());
    let options = BundleOptions {
        external: BTreeSet::from(["@minecraft/server".into(), "@minecraft/server-ui".into()]),
        ..BundleOptions::default()
    };
    let output = super::bundle(
        &fs,
        Utf8Path::new("main.js"),
        files[0].1.as_bytes(),
        &options,
        None,
    )
    .await
    .unwrap();
    assert_eq!(native_run(&output,"main.js",&[
        ("@minecraft/server", "export const world = {value:42}; export const shared = 'server'; export const conflict = 1; export default 0;"),
        ("@minecraft/server-ui", "export const shared = 'ui'; export const conflict = 2; export const form = 3;"),
    ]).unwrap(), serde_json::json!([42,["form","shared","world"],"override"]));
}

#[tokio::test]
async fn json_modules_preserve_data_and_consume_import_attributes() {
    let files = [
        ("main.ts", "import data from './data.json' with {type:'json'}; export async function check() { const other = await import('./data.json', {with:{type:'json'}}); return [data === other.default, Object.keys(data), data.__proto__.safe, Object.getPrototypeOf(data) === Object.prototype]; }"),
        ("data.json", r#"{"__proto__":{"safe":true},"value":42}"#),
    ];
    for minify in [false, true] {
        let output = bundle_mode(&files, "main.ts", minify).await.unwrap();
        assert_eq!(
            native_run(&output, "main.js", &[]).unwrap(),
            serde_json::json!([true, ["__proto__", "value"], true, true])
        );
    }
}

#[tokio::test]
async fn computed_imports_capture_overlay_only_files() {
    let main = "export async function check() {const name='overlay'; return (await import(`./features/${name}.js`)).value;}";
    let fs = MemFs::with_files([("main.ts", main.as_bytes())]);
    let source = "export const value: number = 42;";
    let lookup = BTreeMap::from([(Utf8PathBuf::from("features/overlay.ts"), source.as_bytes())]);
    let output = super::bundle(
        &fs,
        Utf8Path::new("main.ts"),
        main.as_bytes(),
        &BundleOptions::default(),
        Some(&lookup),
    )
    .await
    .unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!(42)
    );
    assert!(output
        .dependencies
        .contains(Utf8Path::new("features/overlay.ts")));
    assert!(!output.dependencies.contains(Utf8Path::new("features")));
}

#[tokio::test]
async fn computed_json_imports_evaluate_options_and_strip_json_type() {
    let files = [
        ("main.js", "export async function check() { let count=0; const name='data'; const data=await import(`./${name}.json`, (count++, {with:{type:'json'}})); return [data.default.value,count]; }"),
        ("data.json", "{\"value\":42}"),
    ];
    let output = bundle(&files, "main.js").await.unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!([42, 1])
    );
}

#[tokio::test]
async fn dynamic_chunks_keep_source_maps_and_stable_names() {
    let files = [
        ("main.ts", "export const read = () => import('./dep.js');"),
        (
            "dep.ts",
            "const value: number = 42;\nexport const read = () => value;\n",
        ),
    ];
    let first = bundle(&files, "main.ts").await.unwrap();
    let second = bundle(
        &[files[0], ("dep.ts", "export const value: number = 43;")],
        "main.ts",
    )
    .await
    .unwrap();
    assert_eq!(
        first.chunks.keys().collect::<Vec<_>>(),
        second.chunks.keys().collect::<Vec<_>>()
    );
    for (path, chunk) in &first.chunks {
        let map: serde_json::Value = serde_json::from_str(chunk.map.as_ref().unwrap()).unwrap();
        assert_eq!(map["sources"], serde_json::json!(["dep.ts"]));
        assert_eq!(map["sourcesContent"], serde_json::json!([files[1].1]));
        assert_eq!(map["file"].as_str(), path.file_name());
    }
}

#[tokio::test]
async fn dynamic_discovery_rejects_parent_escape_and_import_writes() {
    let error = bundle(
        &[("main.js", "let name='secret'; import(`../${name}.js`);")],
        "main.js",
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(error.contains("escapes the project"), "{error}");
    let fs = MemFs::default();
    let options = BundleOptions {
        external: BTreeSet::from(["@minecraft/server".into()]),
        ..BundleOptions::default()
    };
    let error = super::bundle(
        &fs,
        Utf8Path::new("main.js"),
        b"export * from '@minecraft/server'; import {world} from '@minecraft/server'; world = 1;",
        &options,
        None,
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(error.contains("cannot assign"), "{error}");
}

#[tokio::test]
async fn runtime_import_variables_can_name_peer_script_directories() {
    let files = [
        ("BP/scripts/entry/main.ts", "export async function check() {const path='../features/one.js'; return (await import(path)).value;}"),
        ("BP/scripts/features/one.ts", "export const value = 42;"),
    ];
    let output = bundle(&files, "BP/scripts/entry/main.ts").await.unwrap();
    assert_eq!(
        native_run(&output, "BP/scripts/entry/main.js", &[]).unwrap(),
        serde_json::json!(42)
    );
}

#[tokio::test]
async fn nested_dynamic_imports_in_options_are_linked() {
    let files = [
        ("main.js", "export async function check() {const data=await import('./data.json', {with:{type:(await import('./attributes.js')).type}}); return data.default.value;}"),
        ("attributes.js", "export const type='json';"),
        ("data.json", "{\"value\":42}"),
    ];
    let output = bundle(&files, "main.js").await.unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!(42)
    );
}

#[tokio::test]
async fn namespace_reflection_and_identity_remain_native() {
    let files = [
        ("main.js", "import * as ns from './dep.js'; export async function check() {const other = await import('./dep.js'); let frozen=false; try {Object.freeze(ns);} catch(error) {frozen=error instanceof TypeError;} return [ns === other, Object.getPrototypeOf(ns) === null, Object.isExtensible(ns), Object.getOwnPropertyDescriptor(ns,'value').writable, frozen];}"),
        ("dep.js", "export let value=42;"),
    ];
    for minify in [false, true] {
        let output = bundle_mode(&files, "main.js", minify).await.unwrap();
        assert_eq!(
            native_run(&output, "main.js", &[]).unwrap(),
            serde_json::json!([true, true, false, true, true])
        );
    }
}

#[tokio::test]
async fn native_import_reexports_keep_dependency_order_and_live_bindings() {
    let files = [
        ("main.js", "export {value}; import './init.js'; import {value, inc} from './dep.js'; await Promise.resolve(); trace.push('main'); export function check() {inc(); return [value,trace];}"),
        ("init.js", "trace.push('init');"),
        ("dep.js", "trace.push('dep'); export let value=41; export function inc() {value++;}"),
    ];
    let output = bundle(&files, "main.js").await.unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!([42, ["init", "dep", "main"]])
    );
}

#[tokio::test]
async fn eager_globs_select_modules_and_evaluate_before_body() {
    for expression in [
        "import.meta.globEager(['./features/*.ts', '!./features/scratch.ts'])",
        "import.meta.glob(['./features/*.ts', '!./features/scratch.ts'], {eager: true})",
    ] {
        let source = format!(
            "const modules = {expression}; const before = globalThis.hits; export function check() {{ return [Object.keys(modules), modules['./features/a.ts'].value, before]; }}"
        );
        let output = bundle(
            &[
                ("main.ts", &source),
                (
                    "features/a.ts",
                    "globalThis.hits = (globalThis.hits || 0) + 1; export const value = 42;",
                ),
                ("features/scratch.ts", "this is broken syntax!!"),
                ("features/nested/unused.ts", "require('unused');"),
            ],
            "main.ts",
        )
        .await
        .unwrap();
        assert_eq!(
            run(&output),
            serde_json::json!([["./features/a.ts"], 42, 1])
        );
        assert_eq!(output.bundled_sources.len(), 1);
        assert!(!output.code.contains("globEager"));
    }
}

#[tokio::test]
async fn eager_globs_recursive_root_named_and_empty_matches() {
    let output = bundle(&[
        ("main.js", "const modules = import.meta.globEager('/features/**/*.ts', {import: 'default'}); const empty = import.meta.globEager('./absent/*.js'); export function check() {return [modules['/features/nested/a.ts'], Object.keys(empty)];}"),
        ("features/nested/a.ts", "export default 7;"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!([7, []]));
    for expression in [
        "import.meta.globEager(name)",
        "import.meta.glob('./*.js')",
        "import.meta.globEager('./*.js', {query: '?raw'})",
        "import.meta.glob('./*.js', {eager() { return true; }})",
        "import.meta.glob('./*.js', {...{eager: true}})",
    ] {
        let source = format!("const modules = {expression};");
        assert!(bundle(&[("main.js", &source)], "main.js").await.is_err());
    }
}

#[tokio::test]
async fn dynamic_template_segments_do_not_capture_nested_scratch_files() {
    let output = bundle(&[
        ("main.js", "export async function check() {const name = 'a'; return (await import(`./features/${name}.js`)).value;}"),
        ("features/a.ts", "export const value = 3;"),
        ("features/nested/scratch.js", "require('bad');"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(3));
    assert_eq!(output.bundled_sources.len(), 1);
}

#[tokio::test]
async fn variable_import_aliases_only_bundle_listed_sources() {
    let entry = "export function load(name) { return import(name); }";
    let fs = MemFs::with_files([
        ("scripts/main.js", entry.as_bytes()),
        ("scripts/feature.ts", b"export default 1;"),
        ("scripts/feature.js", b"export default 2;"),
        ("scripts/other.mts", b"export default 3;"),
        ("scripts/other.mjs", b"export default 4;"),
    ]);
    let allowed = BTreeSet::from(["scripts/feature.ts".into(), "scripts/other.mts".into()]);
    let output = super::bundle(
        &fs,
        Utf8Path::new("scripts/main.js"),
        entry.as_bytes(),
        &BundleOptions {
            dynamic_imports: Some(allowed.clone()),
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    assert_eq!(output.bundled_sources, allowed);
}

#[tokio::test]
async fn variable_import_allowlist_avoids_unselected_invalid_modules() {
    let fs = MemFs::with_files([
        ("scripts/main.js", b"export async function check(){const name = './feature.js'; return (await import(name)).value;}".as_slice()),
        ("scripts/feature.ts", b"export const value = 9;".as_slice()),
        ("scripts/scratch.js", b"require('bad');".as_slice()),
    ]);
    let output = super::bundle(
        &fs,
        Utf8Path::new("scripts/main.js"),
        &fs.read(Utf8Path::new("scripts/main.js")).await.unwrap(),
        &BundleOptions {
            dynamic_imports: Some([Utf8PathBuf::from("scripts/feature.ts")].into()),
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        native_run(&output, "scripts/main.js", &[]).unwrap(),
        serde_json::json!(9)
    );
    assert_eq!(output.bundled_sources.len(), 1);
}

#[tokio::test]
async fn resolver_errors_use_project_paths() {
    let error = bundle(
        &[("scripts/main.js", "import './missing.js';")],
        "scripts/main.js",
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(
        error.starts_with("scripts/main.js: cannot resolve"),
        "{error}"
    );
    assert!(!error.contains("/salp"), "{error}");
}

#[tokio::test]
async fn runtime_external_imports_preserve_source_evaluation_order() {
    let fs = MemFs::with_files([("main.js", b"import 'z'; import {value} from 'a'; export function check() {return [globalThis.order, value];}".as_slice())]);
    let output = super::bundle(
        &fs,
        Utf8Path::new("main.js"),
        &fs.read(Utf8Path::new("main.js")).await.unwrap(),
        &BundleOptions {
            external: ["z".into(), "a".into()].into(),
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        native_run(
            &output,
            "main.js",
            &[
                ("z", "globalThis.order = ['z'];"),
                ("a", "globalThis.order.push('a'); export const value = 1;"),
            ]
        )
        .unwrap(),
        serde_json::json!([["z", "a"], 1])
    );
}

#[tokio::test]
async fn eager_glob_namespaces_remain_live_and_header_edits_keep_maps() {
    let output = bundle(&[
        ("main.ts", "import.meta.globEager('./counter.ts'); const modules = import.meta.globEager('./counter.ts'); export function check(){ const ns = modules['./counter.ts']; ns.inc(); return ns.value; }"),
        ("counter.ts", "export let value: number = 0; export function inc(){value++;}"),
    ], "main.ts").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(1));
    let map: serde_json::Value = serde_json::from_str(output.map.as_ref().unwrap()).unwrap();
    assert_eq!(map["sources"], serde_json::json!(["main.ts"]));
    assert!(map["sourcesContent"][0]
        .as_str()
        .unwrap()
        .contains("globEager"));
}

#[tokio::test]
async fn computed_import_repeated_literals_select_only_anchored_targets() {
    let output = bundle(&[
        ("main.js", "export async function check() {const a = 'x'; const b = 'y'; return (await import(`./features/${a}a${b}a.js`)).value;}"),
        ("features/xaya.ts", "export const value = 7;"),
        ("features/xaya.other.js", "require('invalid suffix');"),
        ("features/nested/xaya.js", "require('nested scratch');"),
        ("features/aaaaaaaaaaaaaaaaaaaaaaab.js", "require('wrong suffix');"),
    ], "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(7));
    assert_eq!(output.bundled_sources.len(), 1);
}

#[test]
fn shared_source_map_equality_and_hash_match_structure() {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let hash_of = |map: &SharedSourceMap| {
        let mut h = DefaultHasher::new();
        map.hash(&mut h);
        h.finish()
    };
    let external = BTreeSet::new();
    let compile = |source| {
        ModuleOptions::standard(true)
            .compile(Utf8Path::new("a.ts"), source, &external)
            .unwrap()
    };
    let a = compile("export const x: number = 1;\n");
    let a2 = compile("export const x: number = 1;\n");
    let b = compile("export const x: number = 2;\n");

    // Clone shares pointer; independently compiled equal maps match structurally.
    assert_eq!(a.map, a.map.clone());
    assert_eq!(a.map, a2.map);
    assert_eq!(hash_of(&a.map), hash_of(&a2.map));
    assert_ne!(a.map, b.map);

    // JSON round-trip preserves structural equality.
    let decoded = SharedSourceMap::from_json_string(&a.map.to_json_string()).unwrap();
    assert_eq!(a.map, decoded);
    assert_eq!(hash_of(&a.map), hash_of(&decoded));
}

#[derive(Default)]
struct CountingCompiler {
    graphs: std::sync::Mutex<BTreeMap<Utf8PathBuf, Arc<EntryGraph>>>,
    observations: std::sync::Mutex<BTreeMap<Utf8PathBuf, BTreeSet<(Utf8PathBuf, bool)>>>,
    compile_count: std::sync::atomic::AtomicUsize,
}

impl CountingCompiler {
    async fn bundle(
        &self,
        fs: &MemFs,
        entry: &Utf8Path,
        sources: &BTreeMap<Utf8PathBuf, Revision>,
        changed: Option<&[Utf8PathBuf]>,
        options: &BundleOptions,
    ) -> Bundle {
        let scoped = ScopedCompiler {
            inner: self,
            changed,
            sources,
        };
        bundle_with_compiler(
            fs,
            entry,
            sources[entry].as_bytes(),
            options,
            None,
            Some(&scoped),
        )
        .await
        .unwrap()
    }

    fn take_compiles(&self) -> usize {
        self.compile_count
            .swap(0, std::sync::atomic::Ordering::Relaxed)
    }

    fn observations_of(&self, entry: &str) -> BTreeSet<(Utf8PathBuf, bool)> {
        self.observations
            .lock()
            .unwrap()
            .get(Utf8Path::new(entry))
            .cloned()
            .unwrap_or_default()
    }
}

impl Compiler for CountingCompiler {
    fn compile_batch(
        &self,
        items: &[(&Utf8Path, &Revision)],
        external: &BTreeSet<String>,
        options: ModuleOptions,
    ) -> CompiledBatch {
        assert!(
            !items.is_empty(),
            "unchanged builds should skip compilation"
        );
        self.compile_count
            .fetch_add(items.len(), std::sync::atomic::Ordering::Relaxed);
        items
            .iter()
            .map(|(path, source)| options.compile(path, source, external).map(Arc::new))
            .collect()
    }

    fn observe(&self, entry: &Utf8Path, path: &Utf8Path, subtree: bool) {
        self.observations
            .lock()
            .unwrap()
            .entry(entry.to_owned())
            .or_default()
            .insert((path.to_owned(), subtree));
    }

    fn entry_graph(&self, entry: &Utf8Path) -> Option<Arc<EntryGraph>> {
        self.graphs.lock().unwrap().get(entry).cloned()
    }

    fn stage_entry(
        &self,
        entry: &Utf8Path,
        graph: Arc<EntryGraph>,
        observations_changed: bool,
        output: EntryEmission<'_>,
    ) -> Result<Bundle, BundleError> {
        if observations_changed {
            self.observations
                .lock()
                .unwrap()
                .insert(entry.to_owned(), graph.observations());
        }
        self.graphs.lock().unwrap().insert(entry.to_owned(), graph);
        match output {
            EntryEmission::Emit(input) => emit_bundle(input),
            EntryEmission::Flat(bundle, _) | EntryEmission::Skipped(bundle) => Ok(bundle),
        }
    }
}

struct ScopedCompiler<'a> {
    inner: &'a CountingCompiler,
    changed: Option<&'a [Utf8PathBuf]>,
    sources: &'a BTreeMap<Utf8PathBuf, Revision>,
}

impl Compiler for ScopedCompiler<'_> {
    fn compile_batch(
        &self,
        items: &[(&Utf8Path, &Revision)],
        external: &BTreeSet<String>,
        options: ModuleOptions,
    ) -> CompiledBatch {
        self.inner.compile_batch(items, external, options)
    }

    fn observe(&self, entry: &Utf8Path, path: &Utf8Path, subtree: bool) {
        self.inner.observe(entry, path, subtree);
    }

    fn has_source(&self, path: &Utf8Path) -> bool {
        self.sources.contains_key(path)
    }

    fn source(&self, path: &Utf8Path) -> Option<SharedSource> {
        self.sources
            .get(path)
            .map(|text| SharedSource::Text(text.clone()))
    }

    fn source_paths_under(&self, root: &Utf8Path) -> Vec<Utf8PathBuf> {
        self.sources
            .keys()
            .filter(|p| p.starts_with(root))
            .cloned()
            .collect()
    }

    fn entry_graph(&self, entry: &Utf8Path) -> Option<Arc<EntryGraph>> {
        self.inner.entry_graph(entry)
    }

    fn changed_paths(&self) -> Option<&[Utf8PathBuf]> {
        self.changed
    }

    fn stage_entry(
        &self,
        entry: &Utf8Path,
        graph: Arc<EntryGraph>,
        observations_changed: bool,
        output: EntryEmission<'_>,
    ) -> Result<Bundle, BundleError> {
        self.inner
            .stage_entry(entry, graph, observations_changed, output)
    }
}

#[tokio::test]
async fn unmapped_bundles_keep_code_and_skip_module_maps() {
    let entry = Utf8Path::new("main.ts");
    for extra in [
        "export { value } from './features/a';",
        "import data from './data.json'; export const items = import.meta.globEager('./features/*.ts'); console.log(data);",
    ] {
        let source = format!("import value from './dep'; console.log(value); {extra}");
        let fs = MemFs::with_files([
            ("dep.ts", "export default '🦀';"),
            ("features/a.ts", "export const value: number = 42;"),
            ("data.json", r#"{"x": 1}"#),
        ]);
        for minify in [false, true] {
            let mut options = BundleOptions {
                minify,
                source_map: SourceMapMode::Off,
                ..Default::default()
            };
            let ctx = BundleContext {
                entry,
                compiler: None,
                sources: None,
                mapped: false,
            };
            let graph = EntryGraph::build_cold(&fs, entry, source.as_bytes(), &options, &ctx).await.unwrap();
            assert_eq!(graph.is_native(), extra.contains("data.json"));
            for id in 0..graph.node_count() {
                assert!(graph.payload_effective(id).map.is_empty());
            }
            let input = graph.to_bundle_input(&options, None).unwrap();
            let off = emit_bundle(&input).unwrap();
            assert!(input.modules.iter().all(|m| m.map.is_empty()));
            options.source_map = SourceMapMode::External;
            let mapped_ctx = BundleContext { mapped: true, ..ctx };
            let graph = EntryGraph::build_cold(&fs, entry, source.as_bytes(), &options, &mapped_ctx).await.unwrap();
            let mut input = graph.to_bundle_input(&options, None).unwrap();
            let mapped = emit_bundle(&input).unwrap();
            input.options.source_map = SourceMapMode::Off;
            assert!(input.modules.iter().all(|m| m.for_output(&input.options).map.is_empty()));
            assert!(native_chunk_inputs(&input).iter().all(|i| i.module.map.is_empty()));
            assert_eq!(emit_bundle(&input).unwrap(), off);
            fn body(code: &str) -> &str {
                code.rsplit_once("\n//# sourceMappingURL=").unwrap().0
            }
            assert_eq!(off.code, body(&mapped.code));
            assert!(off.map.is_none());
            assert_eq!(off.chunks.len(), mapped.chunks.len());
            for (path, chunk) in off.chunks {
                assert_eq!(chunk.code, body(&mapped.chunks[&path].code));
                assert!(chunk.map.is_none());
            }
        }
    }
}

#[tokio::test]
async fn incremental_entry_graph_recompiles_only_edited_script_and_matches_cold_build() {
    let fs = MemFs::new();
    let mut sources: BTreeMap<Utf8PathBuf, Revision> = BTreeMap::from([
        (
            "BP/scripts/main.ts".into(),
            Revision::from("import { a } from './a.js'; import { b } from './b.js'; export function check() { return [a(), b()]; }"),
        ),
        (
            "BP/scripts/a.ts".into(),
            Revision::from("import { shared } from './shared.js'; export function a() { return shared + 1; }"),
        ),
        (
            "BP/scripts/b.ts".into(),
            Revision::from("import { shared } from './shared.js'; export function b() { return shared + 2; }"),
        ),
        (
            "BP/scripts/shared.ts".into(),
            Revision::from("export const shared: number = 10;"),
        ),
    ]);
    for (p, s) in &sources {
        fs.write(p, s.as_bytes()).await.unwrap();
    }
    let options = BundleOptions::default();
    let entry = Utf8Path::new("BP/scripts/main.ts");
    let compiler = CountingCompiler::default();

    // Cold build compiles all 4 modules.
    let initial = compiler.bundle(&fs, entry, &sources, None, &options).await;
    assert_eq!(compiler.take_compiles(), 4);
    assert_eq!(run(&initial), serde_json::json!([11, 12]));

    let reused = compiler
        .bundle(&fs, entry, &sources, Some(&[]), &options)
        .await;
    assert_eq!(initial, reused);
    assert_eq!(compiler.take_compiles(), 0);

    // Body-only edit to one leaf script compiles ONLY that 1 module and
    // matches a fresh cold build byte-for-byte.
    let edited = Revision::from("export const shared: number = 20;");
    sources.insert("BP/scripts/shared.ts".into(), edited.clone());
    fs.write(Utf8Path::new("BP/scripts/shared.ts"), edited.as_bytes())
        .await
        .unwrap();
    let changed = vec![Utf8PathBuf::from("BP/scripts/shared.ts")];
    let incremental = compiler
        .bundle(&fs, entry, &sources, Some(&changed), &options)
        .await;
    assert_eq!(compiler.take_compiles(), 1);
    let cold = super::bundle(&fs, entry, sources[entry].as_bytes(), &options, None)
        .await
        .unwrap();
    assert_eq!(incremental, cold);
    assert_eq!(run(&incremental), serde_json::json!([21, 22]));

    // Adding a new import compiles only the edited importer and the new target,
    // without recompiling untouched peers `a.ts` or `main.ts`.
    let extra = Revision::from("export const extra: number = 5;");
    let b_with_extra = Revision::from(
        "import { shared } from './shared.js'; import { extra } from './extra.js'; export function b() { return shared + extra; }",
    );
    sources.insert("BP/scripts/extra.ts".into(), extra.clone());
    sources.insert("BP/scripts/b.ts".into(), b_with_extra.clone());
    fs.write(Utf8Path::new("BP/scripts/extra.ts"), extra.as_bytes())
        .await
        .unwrap();
    fs.write(Utf8Path::new("BP/scripts/b.ts"), b_with_extra.as_bytes())
        .await
        .unwrap();
    let changed = vec![
        Utf8PathBuf::from("BP/scripts/b.ts"),
        Utf8PathBuf::from("BP/scripts/extra.ts"),
    ];
    let added = compiler
        .bundle(&fs, entry, &sources, Some(&changed), &options)
        .await;
    assert_eq!(compiler.take_compiles(), 2);
    let cold = super::bundle(&fs, entry, sources[entry].as_bytes(), &options, None)
        .await
        .unwrap();
    assert_eq!(added, cold);
    assert!(added
        .bundled_sources
        .contains(Utf8Path::new("BP/scripts/extra.ts")));

    // Removing the import prunes `extra.ts` from bundled_sources and observations
    // without recompiling untouched peers.
    let b_plain = Revision::from(
        "import { shared } from './shared.js'; export function b() { return shared + 2; }",
    );
    sources.insert("BP/scripts/b.ts".into(), b_plain.clone());
    fs.write(Utf8Path::new("BP/scripts/b.ts"), b_plain.as_bytes())
        .await
        .unwrap();
    let changed = vec![Utf8PathBuf::from("BP/scripts/b.ts")];
    let pruned = compiler
        .bundle(&fs, entry, &sources, Some(&changed), &options)
        .await;
    assert_eq!(compiler.take_compiles(), 1);
    assert!(!pruned
        .bundled_sources
        .contains(Utf8Path::new("BP/scripts/extra.ts")));
    assert!(!compiler
        .observations_of("BP/scripts/main.ts")
        .contains(&(Utf8PathBuf::from("BP/scripts/extra.ts"), false)));
    let cold = super::bundle(&fs, entry, sources[entry].as_bytes(), &options, None)
        .await
        .unwrap();
    assert_eq!(pruned, cold);
}

#[tokio::test]
async fn incremental_native_graph_recompiles_only_the_edited_script() {
    let fs = MemFs::new();
    let mut sources: BTreeMap<Utf8PathBuf, Revision> = BTreeMap::from([
        (
            "main.ts".into(),
            Revision::from("import data from './data.json'; import { a } from './a.js'; import { b } from './b.js'; export function check() { return [data.value, a(), b()]; }"),
        ),
        ("a.ts".into(), Revision::from("export function a() { return 1; }")),
        ("b.ts".into(), Revision::from("export function b() { return 2; }")),
        ("data.json".into(), Revision::from(r#"{"value":7}"#)),
    ]);
    for (path, source) in &sources {
        fs.write(path, source.as_bytes()).await.unwrap();
    }
    let options = BundleOptions::default();
    let entry = Utf8Path::new("main.ts");
    let compiler = CountingCompiler::default();
    let source = sources[entry].as_bytes();
    let initial = compiler.bundle(&fs, entry, &sources, None, &options).await;
    assert!(!initial.chunks.is_empty());
    assert_eq!(
        initial,
        super::bundle(&fs, entry, source, &options, None)
            .await
            .unwrap()
    );
    compiler.take_compiles();

    let edited = Revision::from("export function a() { return 3; }");
    fs.write(Utf8Path::new("a.ts"), edited.as_bytes())
        .await
        .unwrap();
    sources.insert("a.ts".into(), edited);
    let changed = vec![Utf8PathBuf::from("a.ts")];
    let source = sources[entry].as_bytes();
    let rebuilt = compiler
        .bundle(&fs, entry, &sources, Some(&changed), &options)
        .await;
    // Once to follow its imports and once for the chunk it is written to.
    assert_eq!(compiler.take_compiles(), 2);
    assert_eq!(
        rebuilt,
        super::bundle(&fs, entry, source, &options, None)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn incremental_entry_graph_tracks_resolution_shadowing_and_glob_changes() {
    let fs = MemFs::new();
    let mut sources: BTreeMap<Utf8PathBuf, Revision> = BTreeMap::from([
        (
            "main.ts".into(),
            Revision::from(
                "import { val } from './target.js'; const items = import.meta.globEager('./items/*.ts'); export function check() { return [val, Object.keys(items).sort()]; }",
            ),
        ),
        (
            "target.ts".into(),
            Revision::from("export const val = 'from-ts';"),
        ),
        (
            "items/one.ts".into(),
            Revision::from("export const n = 1;"),
        ),
    ]);
    for (p, s) in &sources {
        fs.write(p, s.as_bytes()).await.unwrap();
    }
    let options = BundleOptions::default();
    let entry = Utf8Path::new("main.ts");
    let compiler = CountingCompiler::default();

    let initial = compiler.bundle(&fs, entry, &sources, None, &options).await;
    // The glob needs native chunks. Both leaves compile once as templates
    // while discovering the graph and once as standard ESM for emission.
    assert_eq!(compiler.take_compiles(), 5);
    assert_eq!(
        run(&initial),
        serde_json::json!(["from-ts", ["./items/one.ts"]])
    );

    // Editing an existing glob-matched file only recompiles that file (not main.ts).
    let one_v2 = Revision::from("export const n = 2;");
    sources.insert("items/one.ts".into(), one_v2.clone());
    fs.write(Utf8Path::new("items/one.ts"), one_v2.as_bytes())
        .await
        .unwrap();
    let changed = vec![Utf8PathBuf::from("items/one.ts")];
    let glob_body = compiler
        .bundle(&fs, entry, &sources, Some(&changed), &options)
        .await;
    assert_eq!(compiler.take_compiles(), 2);
    assert_eq!(
        glob_body,
        super::bundle(&fs, entry, sources[entry].as_bytes(), &options, None)
            .await
            .unwrap()
    );

    // Adding a new file matching the glob re-expands main.ts without recompiling target.ts or one.ts.
    let two = Revision::from("export const n = 3;");
    sources.insert("items/two.ts".into(), two.clone());
    fs.write(Utf8Path::new("items/two.ts"), two.as_bytes())
        .await
        .unwrap();
    let changed = vec![Utf8PathBuf::from("items/two.ts")];
    let glob_added = compiler
        .bundle(&fs, entry, &sources, Some(&changed), &options)
        .await;
    assert_eq!(compiler.take_compiles(), 2);
    assert_eq!(
        run(&glob_added),
        serde_json::json!(["from-ts", ["./items/one.ts", "./items/two.ts"]])
    );
    assert_eq!(
        glob_added,
        super::bundle(&fs, entry, sources[entry].as_bytes(), &options, None)
            .await
            .unwrap()
    );

    // Creating `target.js` shadows `target.ts` via extension alias resolution.
    let target_js = Revision::from("export const val = 'from-js';");
    sources.insert("target.js".into(), target_js.clone());
    fs.write(Utf8Path::new("target.js"), target_js.as_bytes())
        .await
        .unwrap();
    let changed = vec![Utf8PathBuf::from("target.js")];
    let shadowed = compiler
        .bundle(&fs, entry, &sources, Some(&changed), &options)
        .await;
    assert_eq!(compiler.take_compiles(), 2);
    assert_eq!(
        run(&shadowed),
        serde_json::json!(["from-js", ["./items/one.ts", "./items/two.ts"]])
    );
    assert_eq!(
        shadowed,
        super::bundle(&fs, entry, sources[entry].as_bytes(), &options, None)
            .await
            .unwrap()
    );

    // Deleting `target.js` and `items/two.ts` falls back cleanly and matches cold build.
    sources.remove(Utf8Path::new("target.js"));
    sources.remove(Utf8Path::new("items/two.ts"));
    fs.remove_file(Utf8Path::new("target.js")).await.unwrap();
    fs.remove_file(Utf8Path::new("items/two.ts")).await.unwrap();
    let changed = vec![
        Utf8PathBuf::from("target.js"),
        Utf8PathBuf::from("items/two.ts"),
    ];
    let reverted = compiler
        .bundle(&fs, entry, &sources, Some(&changed), &options)
        .await;
    assert_eq!(
        run(&reverted),
        serde_json::json!(["from-ts", ["./items/one.ts"]])
    );
    assert_eq!(
        reverted,
        super::bundle(&fs, entry, sources[entry].as_bytes(), &options, None)
            .await
            .unwrap()
    );
}

#[test]
fn vlq_spliced_sourcemap_matches_concat_builder_byte_for_byte() {
    let mod_a = ModuleOptions::standard(true)
        .compile(
            Utf8Path::new("BP/scripts/a.ts"),
            "export function greet(name: string): string {\n  return `héllo ${name} 😀`;\n}\n",
            &BTreeSet::new(),
        )
        .unwrap();
    let mod_b = ModuleOptions::standard(true)
        .compile(
            Utf8Path::new("BP/scripts/b.ts"),
            "export const empty_comment = 1;\n/* multi\nline */\nexport const v: number = 42;\n",
            &BTreeSet::new(),
        )
        .unwrap();
    let empty = ModuleOptions::standard(true)
        .compile(
            Utf8Path::new("BP/scripts/types.ts"),
            "export type OnlyType = { x: number };\n",
            &BTreeSet::new(),
        )
        .unwrap();

    let header_lines = 3u32;
    let segments = [
        (
            mod_a.code.bytes().filter(|b| *b == b'\n').count() as u32,
            &mod_a.map,
        ),
        (
            empty.code.bytes().filter(|b| *b == b'\n').count() as u32,
            &empty.map,
        ),
        (
            mod_b.code.bytes().filter(|b| *b == b'\n').count() as u32,
            &mod_b.map,
        ),
    ];
    let spliced =
        crate::maps::splice_sourcemap_json(Some("main.js"), "salp:///", header_lines, &segments);

    let mut builder = ConcatSourceMapBuilder::default();
    let mut line = header_lines;
    for &(lines, map) in &segments {
        builder.add_sourcemap(map.as_sourcemap(), line);
        line += lines;
    }
    let mut parts = builder.into_sourcemap().into_parts();
    parts.file = Some("main.js".into());
    parts.source_root = Some("salp:///".into());
    let expected = SourceMap::from_parts(parts).to_json_string();
    assert_eq!(spliced, expected);
}

#[tokio::test]
async fn flat_link_cache_relinks_only_edited_module_and_revalidates_exports() {
    struct FlatCacheCompiler {
        inner: CountingCompiler,
        flat: std::sync::Mutex<BTreeMap<Utf8PathBuf, Arc<crate::FlatLinkCache>>>,
        link_count: std::sync::atomic::AtomicUsize,
    }
    impl FlatCacheCompiler {
        fn new() -> Self {
            Self {
                inner: CountingCompiler::default(),
                flat: Default::default(),
                link_count: std::sync::atomic::AtomicUsize::new(0),
            }
        }
        fn take_links(&self) -> usize {
            self.link_count
                .swap(0, std::sync::atomic::Ordering::Relaxed)
        }
    }
    struct ScopedFlat<'a> {
        compiler: &'a FlatCacheCompiler,
        changed: Option<&'a [Utf8PathBuf]>,
        sources: &'a BTreeMap<Utf8PathBuf, Revision>,
    }
    impl Compiler for ScopedFlat<'_> {
        fn compile_batch(
            &self,
            items: &[(&Utf8Path, &Revision)],
            external: &BTreeSet<String>,
            options: ModuleOptions,
        ) -> CompiledBatch {
            self.compiler.inner.compile_batch(items, external, options)
        }

        fn observe(&self, entry: &Utf8Path, path: &Utf8Path, subtree: bool) {
            self.compiler.inner.observe(entry, path, subtree);
        }
        fn has_source(&self, path: &Utf8Path) -> bool {
            self.sources.contains_key(path)
        }
        fn source(&self, path: &Utf8Path) -> Option<SharedSource> {
            self.sources
                .get(path)
                .map(|t| SharedSource::Text(t.clone()))
        }
        fn entry_graph(&self, entry: &Utf8Path) -> Option<Arc<EntryGraph>> {
            self.compiler.inner.entry_graph(entry)
        }
        fn changed_paths(&self) -> Option<&[Utf8PathBuf]> {
            self.changed
        }
        fn stage_entry(
            &self,
            entry: &Utf8Path,
            graph: Arc<EntryGraph>,
            observations_changed: bool,
            output: EntryEmission<'_>,
        ) -> Result<Bundle, BundleError> {
            let mut links = self.compiler.flat.lock().unwrap();
            if let EntryEmission::Flat(_, cache) = &output {
                links.insert(entry.to_owned(), Arc::clone(cache));
            } else {
                links.remove(entry);
            }
            self.compiler
                .inner
                .stage_entry(entry, graph, observations_changed, output)
        }
        fn supports_flat_link_cache(&self) -> bool {
            true
        }
        fn flat_link(&self, entry: &Utf8Path) -> Option<Arc<crate::FlatLinkCache>> {
            self.compiler.flat.lock().unwrap().get(entry).cloned()
        }
        fn link_many_scoped(
            &self,
            items: &[(ModuleInput, usize, ScopedLinkPlan)],
            prefix: &str,
        ) -> Result<Vec<LinkedBody>, BundleError> {
            self.compiler
                .link_count
                .fetch_add(items.len(), std::sync::atomic::Ordering::Relaxed);
            self.compiler.inner.link_many_scoped(items, prefix)
        }
    }

    let fs = MemFs::new();
    let mut sources: BTreeMap<Utf8PathBuf, Revision> = BTreeMap::from([
        (
            "main.ts".into(),
            Revision::from("import { a } from './a.js'; import { b } from './b.js'; export function check() { return a() + b(); }"),
        ),
        (
            "a.ts".into(),
            Revision::from("import { base } from './base.js'; export function a() { return base + 1; }"),
        ),
        (
            "b.ts".into(),
            Revision::from("import { base } from './base.js'; export function b() { return base + 2; }"),
        ),
        ("base.ts".into(), Revision::from("export const base: number = 10;")),
    ]);
    for (p, s) in &sources {
        fs.write(p, s.as_bytes()).await.unwrap();
    }
    let options = BundleOptions::default();
    let entry = Utf8Path::new("main.ts");
    let compiler = FlatCacheCompiler::new();

    // Cold build compiles & links all 4 modules.
    let scoped = ScopedFlat {
        compiler: &compiler,
        changed: None,
        sources: &sources,
    };
    let initial = bundle_with_compiler(
        &fs,
        entry,
        sources[entry].as_bytes(),
        &options,
        None,
        Some(&scoped),
    )
    .await
    .unwrap();
    assert_eq!(compiler.inner.take_compiles(), 4);
    assert_eq!(compiler.take_links(), 4);
    assert_eq!(run(&initial), serde_json::json!(23));

    // Body-only edit to `base.ts` compiles ONLY 1 and links ONLY 1 module!
    let base_v2 = Revision::from("export const base: number = 50;");
    sources.insert("base.ts".into(), base_v2.clone());
    fs.write(Utf8Path::new("base.ts"), base_v2.as_bytes())
        .await
        .unwrap();
    let changed = vec![Utf8PathBuf::from("base.ts")];
    let scoped = ScopedFlat {
        compiler: &compiler,
        changed: Some(&changed),
        sources: &sources,
    };
    let edited = bundle_with_compiler(
        &fs,
        entry,
        sources[entry].as_bytes(),
        &options,
        None,
        Some(&scoped),
    )
    .await
    .unwrap();
    assert_eq!(compiler.inner.take_compiles(), 1);
    assert_eq!(compiler.take_links(), 1);
    assert_eq!(run(&edited), serde_json::json!(103));
    assert_eq!(
        edited,
        super::bundle(&fs, entry, sources[entry].as_bytes(), &options, None)
            .await
            .unwrap()
    );

    // Removing an export from `base.ts` invalidates the fast path and reports the error.
    let base_broken = Revision::from("export const renamed: number = 50;");
    sources.insert("base.ts".into(), base_broken.clone());
    fs.write(Utf8Path::new("base.ts"), base_broken.as_bytes())
        .await
        .unwrap();
    let scoped = ScopedFlat {
        compiler: &compiler,
        changed: Some(&changed),
        sources: &sources,
    };
    let err = bundle_with_compiler(
        &fs,
        entry,
        sources[entry].as_bytes(),
        &options,
        None,
        Some(&scoped),
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("does not export `base`"));
}

#[test]
fn single_pass_link_template_matches_standard_link_code_and_sourcemap() {
    let external = BTreeSet::from(["@minecraft/server".to_owned()]);
    let src_dep = "export const base: number = 10;\nexport function add(a: number, b: number): number { return a + b; }\n";
    let src_entry = r#"
import { world } from '@minecraft/server';
import { base, add } from './dep.js';
export let value = 1;
const { value: renamed } = { value };
({ value } = { value: add(base, 2) });
export function run(): string {
  const obj = { value, renamed, world };
  return `héllo ${obj.value} 😀`;
}
"#;
    let modes = [ModuleOptions::standard(true), ModuleOptions::bundle(true)];
    let [dep_std, dep_tpl] = modes.map(|options| {
        options
            .compile(Utf8Path::new("dep.ts"), src_dep, &external)
            .unwrap()
    });
    let [entry_std, entry_tpl] = modes.map(|options| {
        options
            .compile(Utf8Path::new("main.ts"), src_entry, &external)
            .unwrap()
    });
    assert!(dep_tpl.link_template.is_some());
    assert!(entry_tpl.link_template.is_some());

    let make_input = |entry_c: CompiledModule, dep_c: CompiledModule| BundleInput {
        modules: vec![
            ModuleInput {
                path: Arc::from("main.ts"),
                computed: entry_c.computed,
                has_default_export: entry_c.has_default_export,
                code: entry_c.code,
                map: entry_c.map,
                exports: entry_c.exports,
                link_template: entry_c.link_template,
                dependencies: Arc::new(BTreeMap::from([
                    ("@minecraft/server".into(), None),
                    ("./dep.js".into(), Some(1)),
                ])),
            },
            ModuleInput {
                path: Arc::from("dep.ts"),
                computed: dep_c.computed,
                has_default_export: dep_c.has_default_export,
                code: dep_c.code,
                map: dep_c.map,
                exports: dep_c.exports,
                link_template: dep_c.link_template,
                dependencies: Arc::new(BTreeMap::new()),
            },
        ],
        order: vec![1, 0],
        cyclic: false,
        native: false,
        imports: BTreeSet::from([Utf8PathBuf::from("dep.ts")]),
        entry: 0,
        source_entry: "main.ts".into(),
        options: BundleOptions {
            external: external.clone(),
            ..Default::default()
        },
    };

    let bundle_std = emit_bundle(&make_input(entry_std, dep_std)).unwrap();
    let bundle_tpl = emit_bundle(&make_input(entry_tpl, dep_tpl)).unwrap();
    assert_eq!(bundle_tpl.code, bundle_std.code);
    let map = SourceMap::from_json_string(bundle_tpl.map.as_deref().unwrap()).unwrap();
    let (run_line, run_col) = bundle_tpl
        .code
        .lines()
        .enumerate()
        .find_map(|(idx, line)| {
            line.contains("héllo")
                .then(|| line.find("return").map(|col| (idx as u32, col as u32)))
                .flatten()
        })
        .unwrap();
    let mut cursor = map.lookup_cursor();
    let tok = cursor
        .lookup_token(run_line, run_col)
        .expect("mapped token on return line");
    assert_eq!(
        tok.get_source_id().and_then(|id| map.get_source(id)),
        Some("main.ts")
    );
}

/// The flat bundle of `main.ts`, which imports `b` from `./b.js`.
fn link_with_b(main: CompiledModule) -> Bundle {
    let external = BTreeSet::new();
    let b = ModuleOptions::standard(true)
        .compile(
            Utf8Path::new("b.ts"),
            "export const b: number = 7;",
            &external,
        )
        .unwrap();
    let module = |path: &str, compiled: CompiledModule, dependencies| ModuleInput {
        path: Arc::from(path),
        computed: compiled.computed,
        has_default_export: compiled.has_default_export,
        code: compiled.code,
        map: compiled.map,
        exports: compiled.exports,
        link_template: compiled.link_template,
        dependencies: Arc::new(dependencies),
    };
    emit_bundle(&BundleInput {
        modules: vec![
            module(
                "main.ts",
                main,
                BTreeMap::from([("./b.js".into(), Some(1))]),
            ),
            module("b.ts", b, BTreeMap::new()),
        ],
        order: vec![1, 0],
        cyclic: false,
        native: false,
        imports: BTreeSet::from(["b.ts".into()]),
        entry: 0,
        source_entry: "main.ts".into(),
        options: BundleOptions::default(),
    })
    .unwrap()
}

#[test]
fn link_templates_match_the_standard_link_for_every_module_shape() {
    let external = BTreeSet::new();
    for (source, uses_template) in [
        // Comments above imports, exports and TypeScript-only syntax.
        (
            "// header\nimport { b } from './b.js';\n/** a */\nexport function a() { return b; }\n/** kinds */\nexport enum Kind { A, B = 'x' }\n/** gone */\nexport interface I {}\n/** v */\nexport const v: I = {};\n",
            true,
        ),
        (
            "import { b } from './b.js';\nexport class P { constructor(private x: number, public y = b) {} #p = b; m() { return this.#p + this.x; } }\nexport namespace N { export const x = b; }",
            true,
        ),
        (
            "import { b } from './b.js';\nexport let value = 1;\nexport function f({ value: i = value } = {} as any) { ({ value } = { value: b }); { let value = 5; console.log({ value, b }); } return { i, value }; }",
            true,
        ),
        // Names a template or the bundle uses itself, hidden by an escape.
        (
            "import { b } from './b.js';\nexport const s = '\\x5f_SLPT_B0_' + b;",
            false,
        ),
        (
            "import { b } from './b.js';\nexport function f() { let \\u005f_salp_bundle_m1_0 = 1; return b + \\u005f_salp_bundle_m1_0; }",
            false,
        ),
    ] {
        let path = Utf8Path::new("main.ts");
        let standard = ModuleOptions::standard(true).compile(path, source, &external).unwrap();
        let template = ModuleOptions::bundle(true).compile(path, source, &external).unwrap();
        assert_eq!(template.link_template.is_some(), uses_template, "{source}");
        assert_eq!(
            link_with_b(template).code,
            link_with_b(standard).code,
            "{source}"
        );
    }
}

/// A script result read as a value, for assertions.
fn script_json(value: salp_script::ScriptValue) -> serde_json::Value {
    match value {
        salp_script::ScriptValue::Json(text) => serde_json::from_str(&text).unwrap(),
        salp_script::ScriptValue::Document(document) => document.root_value().unwrap(),
        salp_script::ScriptValue::Text(text) => serde_json::Value::String(text),
        salp_script::ScriptValue::Bytes(bytes) => bytes.into(),
    }
}

#[tokio::test]
async fn comments_stay_with_the_code_they_are_about() {
    // A default export is linked from the compiled module, without a template.
    for (import, default) in [("{ b }", ""), ("b", "export default b;\n")] {
        let module = format!(
            "// about this file
import {import} from './b.js';
// more
import './c.js';
/** the function */
export function a() {{ value = b; return value; }}
/** the value */
export let value = 1; // in ticks
/** kinds */
export enum Kind {{ A }}
/** the class */
export class C {{}}
// a local
const local = 2;
export {{ local }};
{default}"
        );
        let b = "export const b = 40; export default b;";
        let bundle = bundle(
            &[
                (
                    "main.js",
                    "import { a } from './a.ts'; export function check() { return a(); }",
                ),
                ("a.ts", &module),
                ("b.js", b),
                ("c.js", "globalThis.c = 1;"),
            ],
            "main.js",
        )
        .await
        .unwrap();
        let code = &bundle.code;
        assert_eq!(run(&bundle), serde_json::json!(40));
        let mut rest = code.as_str();
        for part in [
            "\n// about this file\n// more\n/** the function */\nfunction ",
            "\n/** the value */\nlet ",
            "\n/** kinds */\nlet ",
            "\n/** the class */\nclass ",
            "\n// a local\nconst ",
        ] {
            let at = rest
                .find(part)
                .unwrap_or_else(|| panic!("{part:?} is missing:\n{code}"));
            rest = &rest[at + part.len()..];
        }
        // On a line of its own it would seem to be about the next statement.
        assert!(!code.contains("in ticks"), "{code}");
    }
}

#[tokio::test]
async fn dependency_map_comments_keep_the_bundle_tail() {
    for native in [false, true] {
        let entry = "import {a} from './first.js'; import {b} from './later.js'; export function check(){return [a,b,a+b,globalThis.trace]}";
        // A tagged template keeps its raw text even when ordinary comments
        // are stripped by the minifier.
        let value = if native { "eval('40')" } else { "40" };
        let first = format!(
            "globalThis.trace.push(String.raw`start\n//# sourceMappingURL=inside.map\nend`);\n\
             //# sourceMappingURL=dep.js.map\n\
             export const a = {value};\n\
             //# sourceMappingURL=tail.map"
        );
        let fs = MemFs::with_files([
            ("main.js", entry.as_bytes()),
            ("first.js", first.as_bytes()),
            ("later.js", b"export const b = 2;".as_slice()),
        ]);
        for source_map in [SourceMapMode::Inline, SourceMapMode::External] {
            let bundle = super::bundle(
                &fs,
                Utf8Path::new("main.js"),
                entry.as_bytes(),
                &BundleOptions {
                    minify: true,
                    source_map,
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
            assert_eq!(!bundle.chunks.is_empty(), native);
            assert_eq!(
                native_run(&bundle, "main.js", &[]).unwrap(),
                serde_json::json!([40, 2, 42, ["start\n//# sourceMappingURL=inside.map\nend"]])
            );
            for (name, code) in std::iter::once(("main.js", &bundle.code)).chain(
                bundle
                    .chunks
                    .iter()
                    .map(|(path, chunk)| (path.file_name().unwrap(), &chunk.code)),
            ) {
                let last = code.lines().last().unwrap();
                if source_map == SourceMapMode::Inline {
                    assert!(last.starts_with("//# sourceMappingURL=data:application/json;base64,"));
                } else {
                    assert_eq!(last, format!("//# sourceMappingURL={name}.map"));
                }
            }
        }
    }
}

/// Modules that no engine loads, and where they go wrong.
#[tokio::test]
async fn invalid_modules_are_refused_with_their_place() {
    let both = [
        ("var a; function a() {}", "1:17: "),
        ("function a() {}\nfunction a() {}", "2:10: "),
        (
            "function b() { { function a() {} function a() {} } }",
            "1:43: ",
        ),
        ("{ function a() {} function a() {} }", "1:28: "),
        ("const a = 1;\nexport { a };\nexport { a };", "3:10: "),
        (
            "export const a = 1; export { b as a }; const b = 1;",
            "1:35: ",
        ),
        ("export default 1;\nexport default 2;", "2:"),
        ("export * as a from './a'; export const a = 1;", "1:40: "),
        ("with (a) { }", "1:1: "),
        ("delete a;", "1:8: "),
        ("var arguments;", "1:5: "),
        ("function a(b, b) {}", "1:15: "),
        ("function eval() {}", "1:10: "),
        ("let yield_;\n/* \u{e4}\u{1f600} */ let await;", "2:14: "),
        ("function a() {\n  import b from './a'; return b }", "2:3: "),
        ("{ export const a = 1; }", "1:3: "),
        ("const a = class { b() { export { a }; } };", "1:25: "),
        ("const a = null;\nusing b = a;", "2:1: "),
        ("const a = null; await using b = a;", "1:17: "),
        ("function a() { using b = null; }", "1:16: "),
        ("for (using a of []) { }", "1:6: "),
    ];
    let typescript = [
        ("class A { constructor(@b c: any) {} }", "1:23: "),
        ("class A { b(@b ...c: any[]) {} }", "1:13: "),
        (
            "export type a = 1; export { b as a, c as a }; const b = 1, c = 2;",
            "1:42: ",
        ),
        (
            "export function a(b: 1): void;\nexport function a() {}\nexport function a() {}",
            "3:",
        ),
    ];
    let files = both
        .iter()
        .flat_map(|case| [("dep.ts", case), ("dep.js", case)]);
    for (path, (source, place)) in files.chain(typescript.iter().map(|case| ("dep.ts", case))) {
        let main = format!("import './{path}';");
        let dependency = ("a.js", "export default 1; export const b = 1;");
        let files = [("main.js", main.as_str()), (path, source), dependency];
        let error = bundle(&files, "main.js").await.err();
        let error = error
            .unwrap_or_else(|| panic!("accepted {source}"))
            .to_string();
        let off = super::bundle(
            &MemFs::with_files(files),
            Utf8Path::new("main.js"),
            main.as_bytes(),
            &BundleOptions {
                source_map: SourceMapMode::Off,
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(off.to_string(), error);
        assert!(
            error.starts_with(&format!("{path}:{place}")),
            "{source}: {error}"
        );
    }
}

#[tokio::test]
async fn the_errors_of_a_module_are_on_one_line() {
    let source = "var eval = 1;\nvar arguments = 2;";
    let error = bundle(&[("main.js", source)], "main.js").await.err();
    let error = error.unwrap().to_string();
    assert!(error.starts_with("main.js:1:5: "), "{error}");
    assert!(error.contains("; main.js:2:5: "), "{error}");
    assert!(!error.contains('\n'), "{error}");
}

/// What looks like the modules above, but is right.
#[tokio::test]
async fn valid_modules_are_not_refused() {
    for (source, expected) in [
        (
            "export function a(b: string): string; export function a(b: number): number; export function a(b: any) { return b } export const check = () => a(1);",
            serde_json::json!(1),
        ),
        (
            "class A { constructor(b: string); constructor(readonly b: any) {} c(): void; c(d?: 1): void; c() {} } export const check = () => new A(2).b;",
            serde_json::json!(2),
        ),
        (
            "export interface A { b: 1 } export interface A { c: 1 } export const A = 3; export const check = () => A;",
            serde_json::json!(3),
        ),
        (
            "export type A = 1; export const A = 4; export const check = () => A;",
            serde_json::json!(4),
        ),
        (
            "export interface A { b: 1 } export class A { c = 5 } export const check = () => new A().c;",
            serde_json::json!(5),
        ),
        (
            "export enum A { B = 1 } export enum A { C = 5 } export namespace A { export const d = 6 } export const check = () => [A.B, A.C, A.d];",
            serde_json::json!([1, 5, 6]),
        ),
        (
            "export function a() { return 1 } export namespace a { export const b = 7 } export const check = () => a() + a.b;",
            serde_json::json!(8),
        ),
        (
            "export class A {} export namespace A { export const b = 8 } export namespace A { export const c = 1 } export const check = () => A.b + A.c;",
            serde_json::json!(9),
        ),
        (
            "export namespace A { export const b = 5 } export namespace A { export const c = 5 } export const check = () => A.b + A.c;",
            serde_json::json!(10),
        ),
        (
            "export default interface A { b: 1 } export default function a(): number { return 11 } export const check = () => a();",
            serde_json::json!(11),
        ),
        (
            "import type { b } from './dep'; import { type a, b as c } from './dep'; const a = 11; export { type b, a as b }; export const check = () => a + c;",
            serde_json::json!(12),
        ),
        (
            "declare function eval(a: string): any; declare const with_: 1; declare function f(arguments: any): void; export const check = () => 13;",
            serde_json::json!(13),
        ),
        (
            "export * from './dep'; export const b = 14; export const check = () => b;",
            serde_json::json!(14),
        ),
        (
            "export const check = () => { var a = 1; var a = 14; function b() { return 0 } function b() { return arguments.length } return a + b(1); };",
            serde_json::json!(15),
        ),
        (
            "namespace C { export const D = 16 } namespace A { import B = C.D; export namespace E { export const f = B } } export const check = () => A.E.f;",
            serde_json::json!(16),
        ),
    ] {
        let output = bundle(
            &[("main.ts", source), ("dep.ts", "export type a = 1; export const b = 1;")],
            "main.ts",
        )
        .await
        .unwrap_or_else(|error| panic!("{source}: {error}"));
        assert_eq!(run(&output), expected, "{source}");
    }
}

#[tokio::test]
async fn npm_packages_without_an_entry_for_esm_say_so() {
    let package = |manifest, source| {
        [
            (
                "main.js",
                "import { a } from 'demo'; export const check = () => a;",
            ),
            ("node_modules/demo/package.json", manifest),
            ("node_modules/demo/index.js", source),
            (
                "node_modules/demo/esm.js",
                "import './side.js'; export var a = 1; var a = 2;",
            ),
            // Without imports and exports, but a module all the same.
            (
                "node_modules/demo/side.js",
                "var b = 1; var b = 2; (function () { return this })();",
            ),
        ]
    };
    let cjs = "'use strict'; var a = require('a'); exports.a = a; module.exports = a;";
    let both = package(r#"{"main":"./index.js","module":"./esm.js"}"#, cjs);
    let output = bundle(&both, "main.js").await.unwrap();
    assert_eq!(run(&output), serde_json::json!(2));
    let error = bundle(&package(r#"{"main":"./index.js"}"#, cjs), "main.js").await;
    let error = error.err().unwrap().to_string();
    assert!(
        error.contains("node_modules/demo/index.js: CommonJS is not supported"),
        "{error}"
    );
}

#[tokio::test]
async fn eager_globs_exclude_a_file_in_both_path_forms() {
    for (include, exclude, key) in [
        (
            "./features/*.ts",
            "!/features/scratch.ts",
            "./features/a.ts",
        ),
        ("/features/*.ts", "!./features/scratch.ts", "/features/a.ts"),
    ] {
        let main = format!("const modules = import.meta.globEager(['{include}', '{exclude}']); export const check = () => Object.keys(modules);");
        let output = bundle(
            &[
                ("main.js", &main),
                ("features/a.ts", "export const x = 1;"),
                ("features/scratch.ts", "export const y = 2;"),
            ],
            "main.js",
        )
        .await
        .unwrap();
        assert_eq!(run(&output), serde_json::json!([key]));
    }
}

#[tokio::test]
async fn computed_import_can_be_the_entire_options_expression() {
    let files = [
        ("main.js", "export async function check() { const path = './opts.js'; return [(await import('./dep.js', import((trace.push('inner'), path)))).value, trace]; }"),
        ("opts.js","export const options = {};"),
        ("dep.js","export const value = 42;"),
    ];
    let output = bundle(&files, "main.js").await.unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!([42, ["inner"]])
    );
}

#[tokio::test]
async fn computed_import_rejects_even_when_promise_is_shadowed() {
    let files = [
        ("main.js", "const Promise = null; function load(name) { return import(name); } export async function check() { const results=[]; for (const name of ['./missing.js', Symbol()]) { const p = load(name); results.push(await p.catch(error => error instanceof TypeError)); } return results; }"),
    ];
    let output = bundle(&files, "main.js").await.unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!([true, true])
    );
}

#[tokio::test]
async fn local_import_options_do_not_capture_a_shadowed_undefined() {
    let files = [
        ("main.js", "function load(undefined) { return import('./dep.js', {}); } export async function check() { return (await load(1)).value; }"),
        ("dep.js","export const value = 42;"),
    ];
    let output = bundle(&files, "main.js").await.unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!(42)
    );
}

#[tokio::test]
async fn variable_import_allowlist_accepts_a_leading_dot_directory() {
    let entry = "export async function check() { const path = './feature.ts'; return (await import(path)).value; }";
    let fs = MemFs::with_files([
        ("main.js", entry.as_bytes()),
        ("feature.ts", b"export const value = 42;"),
        ("feature.js", b"export const value = 1;"),
    ]);
    let output = super::bundle(
        &fs,
        Utf8Path::new("main.js"),
        entry.as_bytes(),
        &BundleOptions {
            dynamic_imports: Some([Utf8PathBuf::from("./feature.ts")].into()),
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!(42)
    );
    assert_eq!(output.bundled_sources.len(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn variable_import_allowlist_keeps_the_target_of_a_listed_symlink() {
    let directory = tempfile::tempdir().unwrap();
    let fs = salp_fs::NativeFs::new(directory.path());
    let entry = "export async function check() { const path = './feature.ts'; return (await import(path)).value; }";
    for (path, text) in [
        ("main.js", entry),
        ("real.ts", "export const value = 42;"),
        ("feature.js", "export const value = 1;"),
    ] {
        fs.write(Utf8Path::new(path), text.as_bytes())
            .await
            .unwrap();
    }
    std::os::unix::fs::symlink("real.ts", directory.path().join("feature.ts")).unwrap();
    let output = super::bundle(
        &fs,
        Utf8Path::new("main.js"),
        entry.as_bytes(),
        &BundleOptions {
            dynamic_imports: Some([Utf8PathBuf::from("feature.ts")].into()),
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!(42)
    );
    assert_eq!(
        output.bundled_sources,
        [Utf8PathBuf::from("real.ts")].into()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn variable_import_aliases_keep_resolutions_to_other_listed_sources() {
    for (linked, entry) in [
        (false, "export async function check() { const path = './feature.js'; return (await import(path)).value; }"),
        (true, "export async function check() { const path = './feature.js'; return (await import(path)).value; }"),
        (true, "export async function check() { const name = 'ure'; return (await import(`./feat${name}.js`)).value; }"),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let fs = salp_fs::NativeFs::new(directory.path());
        for (path, text) in [
            ("main.js", entry),
            (
                if linked { "actual.js" } else { "real.js" },
                "export const value = 42;",
            ),
            ("feature.ts", "export const value = 1;"),
        ] {
            fs.write(Utf8Path::new(path), text.as_bytes())
                .await
                .unwrap();
        }
        if linked {
            std::os::unix::fs::symlink("actual.js", directory.path().join("real.js")).unwrap();
        }
        std::os::unix::fs::symlink("real.js", directory.path().join("feature.js")).unwrap();
        let output = super::bundle(
            &fs,
            Utf8Path::new("main.js"),
            entry.as_bytes(),
            &BundleOptions {
                dynamic_imports: Some(["feature.ts".into(), "./real.js".into()].into()),
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            native_run(&output, "main.js", &[]).unwrap(),
            serde_json::json!(42)
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn variable_import_allowlist_rechecks_retargeted_links_incrementally() {
    for intermediate in [false, true] {
        let directory = tempfile::tempdir().unwrap();
        let fs = salp_fs::NativeFs::new(directory.path());
        let entry = Utf8Path::new("main.js");
        let source = "export { load } from './loader.js';";
        for (path, text) in [
            ("main.js", source),
            (
                "loader.js",
                "export function load(name) { return import(`./${name}.js`); }",
            ),
            ("feature.js", "export const value = 1;"),
            ("other.js", "export const value = 2;"),
        ] {
            fs.write(Utf8Path::new(path), text.as_bytes())
                .await
                .unwrap();
        }
        let link = directory.path().join("feature.ts");
        let changed = if intermediate {
            std::os::unix::fs::symlink("bridge.ts", &link).unwrap();
            "bridge.ts"
        } else {
            "feature.ts"
        };
        let link = directory.path().join(changed);
        std::os::unix::fs::symlink("feature.js", &link).unwrap();
        let changed = [Utf8PathBuf::from(changed)];
        let options = BundleOptions {
            dynamic_imports: Some(["feature.ts".into()].into()),
            ..Default::default()
        };
        let compiler = CountingCompiler::default();
        let initial = bundle_with_compiler(
            &fs,
            entry,
            source.as_bytes(),
            &options,
            None,
            Some(&compiler),
        )
        .await
        .unwrap();
        assert!(initial
            .bundled_sources
            .contains(Utf8Path::new("feature.js")));
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink("other.js", &link).unwrap();
        let scoped = ScopedCompiler {
            inner: &compiler,
            changed: Some(&changed),
            sources: &BTreeMap::new(),
        };
        let rebuilt =
            bundle_with_compiler(&fs, entry, source.as_bytes(), &options, None, Some(&scoped))
                .await
                .unwrap();
        let cold = super::bundle(&fs, entry, source.as_bytes(), &options, None)
            .await
            .unwrap();
        assert!(!cold.bundled_sources.contains(Utf8Path::new("feature.js")));
        assert_eq!(rebuilt.bundled_sources, cold.bundled_sources);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn variable_import_allowlist_skips_unrelated_inaccessible_links() {
    let directory = tempfile::tempdir().unwrap();
    let fs = salp_fs::NativeFs::new(directory.path());
    let source = "export async function check() { const name='a'; return (await import(`./features/${name}.ts`)).value; }";
    fs.write(Utf8Path::new("main.js"), source.as_bytes())
        .await
        .unwrap();
    fs.write(
        Utf8Path::new("features/real.ts"),
        b"export const value = 42;",
    )
    .await
    .unwrap();
    std::os::unix::fs::symlink("real.ts", directory.path().join("features/a.ts")).unwrap();
    std::fs::create_dir(directory.path().join("scratch")).unwrap();
    std::os::unix::fs::symlink("bad.ts", directory.path().join("scratch/bad.ts")).unwrap();
    let output = super::bundle(
        &fs,
        Utf8Path::new("main.js"),
        source.as_bytes(),
        &BundleOptions {
            dynamic_imports: Some(["features/a.ts".into(), "scratch/bad.ts".into()].into()),
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        native_run(&output, "main.js", &[]).unwrap(),
        serde_json::json!(42)
    );
}

#[tokio::test]
async fn minecraft_npm_libraries_bundle_and_missing_minecraft_modules_explain_both_fixes() {
    let installed = [
        (
            "BP/scripts/main.ts",
            "import { MinecraftBlockTypes } from '@minecraft/vanilla-data';
             import { Vector3Utils } from '@minecraft/math';
             export const check = () => [MinecraftBlockTypes.Stone, Vector3Utils.add({ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 })];",
        ),
        (
            "node_modules/@minecraft/vanilla-data/package.json",
            r#"{"name":"@minecraft/vanilla-data","exports":"./lib/index.js","types":"./lib/index.d.ts"}"#,
        ),
        (
            "node_modules/@minecraft/vanilla-data/lib/index.js",
            "export const MinecraftBlockTypes = { Stone: 'minecraft:stone' };",
        ),
        (
            "node_modules/@minecraft/math/package.json",
            r#"{"name":"@minecraft/math","type":"module","exports":{"types":"./lib/types/math-public.d.ts","import":"./lib/src/index.js"}}"#,
        ),
        (
            "node_modules/@minecraft/math/lib/src/index.js",
            "export * from './vector3/index.js';",
        ),
        (
            "node_modules/@minecraft/math/lib/src/vector3/index.js",
            "export const Vector3Utils = { add: (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }) };",
        ),
    ];
    let output = bundle(&installed, "BP/scripts/main.ts").await.unwrap();
    assert_eq!(
        run(&output),
        serde_json::json!(["minecraft:stone", {"x": 5, "y": 7, "z": 9}])
    );

    // A declarations-only runtime package in node_modules without a manifest dependency.
    let types_only = [
        (
            "BP/scripts/main.ts",
            "import { world } from '@minecraft/server'; export const check = () => world;",
        ),
        (
            "node_modules/@minecraft/server/package.json",
            r#"{"name":"@minecraft/server","types":"./index.d.ts"}"#,
        ),
        (
            "node_modules/@minecraft/server/index.d.ts",
            "export declare const world: unknown;",
        ),
    ];
    let error = bundle(&types_only, "BP/scripts/main.ts")
        .await
        .err()
        .unwrap()
        .to_string();
    assert!(error.contains("@minecraft/server"), "{error}");
    assert!(error.contains("manifest.json"), "{error}");
    assert!(error.contains("install"), "{error}");

    // An uninstalled library under @minecraft/*.
    let uninstalled = [(
        "BP/scripts/main.ts",
        "import { MinecraftBlockTypes } from '@minecraft/vanilla-data'; export const check = () => MinecraftBlockTypes;",
    )];
    let error = bundle(&uninstalled, "BP/scripts/main.ts")
        .await
        .err()
        .unwrap()
        .to_string();
    assert!(error.contains("@minecraft/vanilla-data"), "{error}");
    assert!(error.contains("manifest.json"), "{error}");
    assert!(error.contains("install"), "{error}");
}

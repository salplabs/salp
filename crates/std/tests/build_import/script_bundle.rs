use super::common::*;

const CONFIG: &str = r#"{
  "name":"scripts", "packs":{"behaviorPack":"BP"},
  "salp":{"build":{"loaders":[
    {"name":"json","include":["**/*.json"]},
    {"name":"script","include":["**/*.ts","**/*.js"]}
  ]}}
}"#;
const MANIFEST: &str = r#"{"modules":[{"type":"script","entry":"scripts/main.js"}]}"#;
#[tokio::test]
async fn importing_pack_manifest_preserves_metadata_but_omits_script_json() {
    let source = Arc::new(MemFs::with_files([
        ("BP/manifest.json", MANIFEST.as_bytes()),
        ("BP/scripts/main.ts", b"import manifest from '../manifest.json'; import settings from './settings.json'; export const metadata = [manifest, settings];".as_slice()),
        ("BP/scripts/settings.json", br#"{"value":42}"#.as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    build_project(
        source,
        output.clone(),
        CONFIG,
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    let manifest = output
        .read_to_string(Utf8Path::new("out/BP/manifest.json"))
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&manifest).unwrap(),
        serde_json::from_str::<serde_json::Value>(MANIFEST).unwrap()
    );
    assert!(!output
        .exists(Utf8Path::new("out/BP/scripts/settings.json"))
        .await
        .unwrap());
}

#[tokio::test]
async fn incremental_manifest_imports_keep_metadata_and_follow_edits() {
    let source = Arc::new(MemFs::with_files([
        ("BP/manifest.json", MANIFEST.as_bytes()),
        (
            "BP/scripts/main.ts",
            b"export const metadata = null;".as_slice(),
        ),
    ]));
    let (output, pipeline, mut session) = debug_session(&source).await;
    let script = Utf8Path::new("BP/scripts/main.ts");
    let manifest_path = Utf8Path::new("BP/manifest.json");
    let emitted_manifest = Utf8Path::new("out/BP/manifest.json");
    source
        .write(
            script,
            b"import manifest from '../manifest.json'; export const metadata = manifest;",
        )
        .await
        .unwrap();
    session.rebuild(&[script.into()], &pipeline).await.unwrap();
    assert!(output.exists(emitted_manifest).await.unwrap());

    let mut manifest: serde_json::Value = serde_json::from_str(MANIFEST).unwrap();
    manifest["header"] = serde_json::json!({"name": "updated pack"});
    source
        .write(manifest_path, &serde_json::to_vec(&manifest).unwrap())
        .await
        .unwrap();
    session
        .rebuild(&[manifest_path.into()], &pipeline)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(
            &output.read_to_string(emitted_manifest).await.unwrap()
        )
        .unwrap(),
        manifest
    );

    source
        .write(script, b"export const metadata = null;")
        .await
        .unwrap();
    session.rebuild(&[script.into()], &pipeline).await.unwrap();
    assert!(output.exists(emitted_manifest).await.unwrap());
}

#[tokio::test]
async fn scripts_without_a_script_module_warn_until_the_manifest_gains_one() {
    let source = Arc::new(MemFs::with_files([
        (
            "BP/manifest.json",
            br#"{"modules":[{"type":"data"}]}"#.as_slice(),
        ),
        (
            "BP/scripts/main.ts",
            b"export const a: number = 1;".as_slice(),
        ),
        (
            "BP/scripts/util.ts",
            b"export const b: number = 2;".as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let pipeline = BuiltinPipeline::new();
    let (stats, mut session) = ProjectSession::start(
        source.clone(),
        output.clone(),
        &config,
        options(),
        &pipeline,
    )
    .await
    .unwrap();
    assert_eq!(stats.warnings.len(), 1, "{:?}", stats.warnings);
    assert!(stats.warnings[0]
        .starts_with("`BP/scripts/main.ts` and 1 other script are not in the build"));

    // Without a manifest the warning asks for one.
    let manifest = Utf8Path::new("BP/manifest.json");
    source.remove_file(manifest).await.unwrap();
    let rebuilt = session
        .rebuild(&[manifest.into()], &pipeline)
        .await
        .unwrap();
    let warnings = rebuilt.stats.warnings;
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].contains("`BP` has no manifest.json"),
        "{warnings:?}"
    );

    source
        .write(Utf8Path::new("BP/manifest.json"), MANIFEST.as_bytes())
        .await
        .unwrap();
    let rebuilt = session
        .rebuild(&["BP/manifest.json".into()], &pipeline)
        .await
        .unwrap();
    assert!(rebuilt.stats.warnings.is_empty());
    assert!(output
        .exists(Utf8Path::new("out/BP/scripts/main.js"))
        .await
        .unwrap());
}

#[tokio::test]
async fn unbundled_scripts_keep_their_files_and_imports() {
    let source = Arc::new(MemFs::with_files([
        (
            "BP/scripts/main.ts",
            b"import {b} from './util.js'; export const a: number = b;".as_slice(),
        ),
        (
            "BP/scripts/util.ts",
            b"export const b: number = 2;".as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
      {"name":"script","include":["**/*.ts"],"options":{"bundle":false}}
    ]}}}"#;
    build_project(
        source,
        output.clone(),
        config,
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    let main = output
        .read_to_string(Utf8Path::new("out/BP/scripts/main.js"))
        .await
        .unwrap();
    assert!(main.contains("./util.js"), "{main}");
    assert!(output
        .exists(Utf8Path::new("out/BP/scripts/util.js"))
        .await
        .unwrap());
}

fn source() -> Arc<MemFs> {
    Arc::new(MemFs::with_files([
        ("BP/manifest.json", MANIFEST.as_bytes()),
        (
            "BP/scripts/main.ts",
            b"import {value} from 'demo'; export function check() { return value; }".as_slice(),
        ),
        (
            "BP/scripts/unused.ts",
            b"export const unused = 'not emitted';".as_slice(),
        ),
        (
            "node_modules/demo/package.json",
            br#"{"type":"module","exports":"./index.js"}"#.as_slice(),
        ),
        (
            "node_modules/demo/index.js",
            b"export const value = 41;".as_slice(),
        ),
    ]))
}
fn options() -> BuildOptions {
    folder_options(BuildMode::Debug)
}

async fn assert_same_outputs(inc_out: &MemFs, cold_out: &MemFs, mode: BuildMode) {
    let inc_files = inc_out.walk_files(Utf8Path::new("out")).await.unwrap();
    let cold_files = cold_out.walk_files(Utf8Path::new("out")).await.unwrap();
    assert_eq!(inc_files, cold_files, "mode={mode:?}");
    for file in &cold_files {
        assert_eq!(
            inc_out.read(file).await.unwrap(),
            cold_out.read(file).await.unwrap(),
            "mismatch in {file} (mode={mode:?})"
        );
    }
}

async fn debug_session(source: &Arc<MemFs>) -> (Arc<MemFs>, BuiltinPipeline, ProjectSession) {
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let (_, session) = ProjectSession::start(
        source.clone(),
        output.clone(),
        &config,
        options(),
        &pipeline,
    )
    .await
    .unwrap();
    (output, pipeline, session)
}

#[cfg(feature = "native-quickjs")]
fn run(code: &str) -> serde_json::Value {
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
}

#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn manifest_bundles_without_emitting_dependencies() {
    let source = source();
    let output = Arc::new(MemFs::new());
    build_project(
        source,
        output.clone(),
        CONFIG,
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    let code = output
        .read_to_string(Utf8Path::new("out/BP/scripts/main.js"))
        .await
        .unwrap();
    assert_eq!(run(&code), serde_json::json!(41));
    assert!(output
        .exists(Utf8Path::new("out/BP/scripts/main.js.map"))
        .await
        .unwrap());
    assert!(!output
        .exists(Utf8Path::new("out/BP/scripts/unused.js"))
        .await
        .unwrap());
    assert!(!output
        .exists(Utf8Path::new("out/node_modules/demo/index.js"))
        .await
        .unwrap());
    let archive = salp_project::create_mcaddon(output.as_ref(), Utf8Path::new("out"))
        .await
        .unwrap();
    assert!(!archive.is_empty());
}
#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn npm_edits_rebuild_and_failure_preserves_output() {
    let source = source();
    let (output, pipeline, mut session) = debug_session(&source).await;
    let dependency = Utf8Path::new("node_modules/demo/index.js");
    source
        .write(dependency, b"export const value = 42;")
        .await
        .unwrap();
    session
        .apply_changes(&[ProjectChange::Upsert(dependency.into())])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    let path = Utf8Path::new("out/BP/scripts/main.js");
    let successful = output.read_to_string(path).await.unwrap();
    assert_eq!(run(&successful), serde_json::json!(42));
    source
        .write(dependency, b"export const value = ;")
        .await
        .unwrap();
    session
        .apply_changes(&[ProjectChange::Upsert(dependency.into())])
        .await
        .unwrap();
    assert!(session.build(&pipeline).await.is_err());
    assert_eq!(output.read_to_string(path).await.unwrap(), successful);
    source
        .write(dependency, b"export const value = 43;")
        .await
        .unwrap();
    session
        .apply_changes(&[ProjectChange::Upsert(dependency.into())])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(
        run(&output.read_to_string(path).await.unwrap()),
        serde_json::json!(43)
    );
}
#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn overlays_manifest_changes_and_stale_outputs() {
    let source = source();
    let (output, pipeline, mut session) = debug_session(&source).await;
    session
        .apply_changes(&[ProjectChange::EditorOverlay {
            path: "node_modules/demo/index.js".into(),
            source: "export const value = 99;".into(),
        }])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(
        run(&output
            .read_to_string(Utf8Path::new("out/BP/scripts/main.js"))
            .await
            .unwrap()),
        serde_json::json!(99)
    );
    source
        .write(
            Utf8Path::new("BP/scripts/other.ts"),
            b"export function check() { return 7; }",
        )
        .await
        .unwrap();
    source
        .write(
            Utf8Path::new("BP/manifest.json"),
            MANIFEST.replace("main.js", "other.js").as_bytes(),
        )
        .await
        .unwrap();
    session
        .apply_changes(&[
            ProjectChange::Upsert("BP/manifest.json".into()),
            ProjectChange::Upsert("BP/scripts/other.ts".into()),
        ])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert!(!output
        .exists(Utf8Path::new("out/BP/scripts/main.js"))
        .await
        .unwrap());
    assert!(!output
        .exists(Utf8Path::new("out/BP/scripts/main.js.map"))
        .await
        .unwrap());
    assert_eq!(
        run(&output
            .read_to_string(Utf8Path::new("out/BP/scripts/other.js"))
            .await
            .unwrap()),
        serde_json::json!(7)
    );
}

#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn explicit_entries_suppress_legacy_dependency_outputs() {
    let source = Arc::new(MemFs::with_files([
        (
            "BP/main.ts",
            b"import {value} from './util.js'; export function check() { return value; }"
                .as_slice(),
        ),
        ("BP/util.ts", b"export const value: number = 42;".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let config = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
      {"name":"script","include":["BP/main.ts"],"options":{"entry":true}},
      {"name":"script","include":["BP/util.ts"], "options": {"bundle": false}}
    ]}}}"#;
    build_project(
        source,
        output.clone(),
        config,
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert_eq!(
        run(&output
            .read_to_string(Utf8Path::new("out/BP/main.js"))
            .await
            .unwrap()),
        serde_json::json!(42)
    );
    assert!(!output
        .exists(Utf8Path::new("out/BP/util.js"))
        .await
        .unwrap());
    assert!(!output
        .exists(Utf8Path::new("out/BP/util.js.map"))
        .await
        .unwrap());
}

#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn shared_dependencies_do_not_suppress_other_bundle_entries() {
    let source = Arc::new(MemFs::with_files([
        (
            "BP/main.ts",
            b"import {value} from './other.js'; export function check() { return value; }"
                .as_slice(),
        ),
        (
            "BP/other.ts",
            b"export const value = 42; export function check() { return value; }".as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
      {"name":"script","include":["BP/*.ts"],"options":{"entry":true}}
    ]}}}"#;
    build_project(
        source,
        output.clone(),
        config,
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    for path in ["out/BP/main.js", "out/BP/other.js"] {
        assert_eq!(
            run(&output.read_to_string(Utf8Path::new(path)).await.unwrap()),
            serde_json::json!(42)
        );
    }
}

#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn cyclic_scripts_build_and_rebuild_without_duplicate_outputs() {
    let source = source();
    source.write(Utf8Path::new("BP/scripts/main.ts"), b"import {initial, read} from './registry.js'; export let value = 1; export default function () { return 42; } export function check() { return [initial, read()]; }").await.unwrap();
    let registry = Utf8Path::new("BP/scripts/registry.ts");
    source.write(registry, b"import answer, {value} from './main.js'; export const initial = answer(); export const read = () => value;").await.unwrap();
    let (output, pipeline, mut session) = debug_session(&source).await;
    let entry = Utf8Path::new("out/BP/scripts/main.js");
    assert_eq!(
        run(&output.read_to_string(entry).await.unwrap()),
        serde_json::json!([42, 1])
    );
    source.write(registry, b"import answer, {value} from './main.js'; export const initial = answer(); export const read = () => value + 1;").await.unwrap();
    session
        .apply_changes(&[ProjectChange::Upsert(registry.into())])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(
        run(&output.read_to_string(entry).await.unwrap()),
        serde_json::json!([42, 2])
    );
    for path in [
        "out/BP/scripts/registry.js",
        "out/BP/scripts/registry.js.map",
    ] {
        assert!(!output.exists(Utf8Path::new(path)).await.unwrap());
    }
}

#[tokio::test]
async fn async_chunks_rebuild_rollback_and_prune_transactionally() {
    let source = source();
    source.write(Utf8Path::new("BP/scripts/main.ts"), b"export async function check() {const name='one'; return (await import(`./features/${name}.js`)).value;}").await.unwrap();
    let dependency = Utf8Path::new("BP/scripts/features/one.ts");
    source
        .write(dependency, b"export const value: number = 41;")
        .await
        .unwrap();
    let (output, pipeline, mut session) = debug_session(&source).await;
    let directory = Utf8Path::new("out/BP/scripts/__salp_chunks");
    let files = output.walk_files(directory).await.unwrap();
    assert_eq!(files.len(), 2, "{files:?}");
    assert!(!output
        .exists(Utf8Path::new("out/BP/scripts/features/one.js"))
        .await
        .unwrap());
    let code = files
        .iter()
        .find(|file| file.extension() == Some("js"))
        .unwrap();
    assert!(output.read_to_string(code).await.unwrap().contains("41"));
    source
        .write(dependency, b"export const value: number = 42;")
        .await
        .unwrap();
    session
        .apply_changes(&[ProjectChange::Upsert(dependency.into())])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert!(output.read_to_string(code).await.unwrap().contains("42"));
    let mut successful = Vec::new();
    for file in &files {
        successful.push(output.read(file).await.unwrap());
    }
    source
        .write(dependency, b"export const value = ;")
        .await
        .unwrap();
    session
        .apply_changes(&[ProjectChange::Upsert(dependency.into())])
        .await
        .unwrap();
    assert!(session.build(&pipeline).await.is_err());
    for (file, bytes) in files.iter().zip(successful) {
        assert_eq!(output.read(file).await.unwrap(), bytes);
    }
    source.remove_file(dependency).await.unwrap();
    session
        .apply_changes(&[ProjectChange::Remove(dependency.into())])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert!(output.walk_files(directory).await.unwrap().is_empty());
}

#[tokio::test]
async fn async_chunks_include_editor_only_sources_and_are_packaged() {
    let source = source();
    source.write(Utf8Path::new("BP/scripts/main.ts"), b"export async function check() {const name='two'; return (await import(`./features/${name}.js`)).value;}").await.unwrap();
    let (output, pipeline, mut session) = debug_session(&source).await;
    session
        .apply_changes(&[ProjectChange::EditorOverlay {
            path: "BP/scripts/features/two.ts".into(),
            source: "export const value: number = 42;".into(),
        }])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    let files = output
        .walk_files(Utf8Path::new("out/BP/scripts/__salp_chunks"))
        .await
        .unwrap();
    assert_eq!(files.len(), 2);
    assert!(!source
        .exists(Utf8Path::new("BP/scripts/features/two.ts"))
        .await
        .unwrap());
    let archive = salp_project::create_mcaddon(output.as_ref(), Utf8Path::new("out"))
        .await
        .unwrap();
    assert!(!archive.is_empty());
}

#[tokio::test]
async fn switching_to_release_prunes_owned_chunk_maps_and_preserves_other_files() {
    let source = source();
    source
        .write(
            Utf8Path::new("BP/scripts/main.ts"),
            b"export const read = () => import('./lazy.js');",
        )
        .await
        .unwrap();
    source
        .write(
            Utf8Path::new("BP/scripts/lazy.ts"),
            b"export const value = 42;",
        )
        .await
        .unwrap();
    let output = Arc::new(MemFs::with_files([(
        "out/notes.txt",
        b"user file".as_slice(),
    )]));
    let pipeline = BuiltinPipeline::new();
    build_project(source.clone(), output.clone(), CONFIG, options(), &pipeline)
        .await
        .unwrap();
    assert!(output
        .walk_files(Utf8Path::new("out"))
        .await
        .unwrap()
        .iter()
        .any(|path| path.extension() == Some("map")));
    build_project(
        source,
        output.clone(),
        CONFIG,
        BuildOptions {
            mode: BuildMode::Production,
            ..options()
        },
        &pipeline,
    )
    .await
    .unwrap();
    assert!(!output
        .walk_files(Utf8Path::new("out"))
        .await
        .unwrap()
        .iter()
        .any(|path| path.extension() == Some("map")));
    assert_eq!(
        output.read(Utf8Path::new("out/notes.txt")).await.unwrap(),
        b"user file"
    );
}

#[tokio::test]
async fn incremental_scripts_leave_unrelated_entries_and_assets_out_of_the_delta() {
    let fs = source();
    fs.write(Utf8Path::new("BP/manifest.json"), br#"{"modules":[{"type":"script","entry":"scripts/main.js"},{"type":"script","entry":"scripts/second.js"}]}"#).await.unwrap();
    fs.write(
        Utf8Path::new("BP/scripts/second.ts"),
        b"export const second = 2;",
    )
    .await
    .unwrap();
    fs.write(Utf8Path::new("BP/entity.json"), br#"{"value":1}"#)
        .await
        .unwrap();
    let (output, pipeline, mut session) = debug_session(&fs).await;
    fs.write(Utf8Path::new("BP/entity.json"), br#"{"value":2}"#)
        .await
        .unwrap();
    let result = session
        .rebuild(&["BP/entity.json".into()], &pipeline)
        .await
        .unwrap();
    assert!(result.delta.incremental);
    assert_eq!(result.stats.files_rebuilt, 1);
    assert!(!result
        .delta
        .changed
        .contains_path(Utf8Path::new("BP/scripts/main.ts")));
    let second = output
        .read(Utf8Path::new("out/BP/scripts/second.js"))
        .await
        .unwrap();
    fs.write(
        Utf8Path::new("node_modules/demo/index.js"),
        b"export const value = 42;",
    )
    .await
    .unwrap();
    let result = session
        .rebuild(&["node_modules/demo/index.js".into()], &pipeline)
        .await
        .unwrap();
    assert!(result.delta.incremental);
    assert!(result
        .delta
        .changed
        .contains_path(Utf8Path::new("BP/scripts/main.ts")));
    assert!(!result
        .delta
        .changed
        .contains_path(Utf8Path::new("BP/scripts/second.ts")));
    assert!(!result
        .delta
        .changed
        .contains_path(Utf8Path::new("BP/entity.json")));
    assert_eq!(
        output
            .read(Utf8Path::new("out/BP/scripts/second.js"))
            .await
            .unwrap(),
        second
    );
}

#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn reverting_a_failed_script_edit_restores_its_original_imports() {
    let fs = source();
    let (output, pipeline, mut session) = debug_session(&fs).await;
    let entry = Utf8Path::new("BP/scripts/main.ts");
    let original = fs.read(entry).await.unwrap();
    let target = Utf8Path::new("out/BP/scripts/main.js");
    let previous = output.read(target).await.unwrap();
    fs.write(entry, b"import './missing.js';").await.unwrap();
    assert!(session.rebuild(&[entry.into()], &pipeline).await.is_err());
    assert_eq!(output.read(target).await.unwrap(), previous);

    fs.write(entry, &original).await.unwrap();
    session.rebuild(&[entry.into()], &pipeline).await.unwrap();
    assert_eq!(output.read(target).await.unwrap(), previous);
    let dependency = Utf8Path::new("node_modules/demo/index.js");
    fs.write(dependency, b"export const value = 99;")
        .await
        .unwrap();
    let result = session
        .rebuild(&[dependency.into()], &pipeline)
        .await
        .unwrap();
    assert!(result.delta.changed.contains_path(entry));
    assert_eq!(
        run(&output.read_to_string(target).await.unwrap()),
        serde_json::json!(99)
    );
}

#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn failed_missing_import_recovers_from_only_the_added_file_event() {
    let fs = source();
    let (output, pipeline, mut session) = debug_session(&fs).await;
    let target = Utf8Path::new("out/BP/scripts/main.js");
    let previous = output.read(target).await.unwrap();
    fs.write(
        Utf8Path::new("BP/scripts/main.ts"),
        b"import {value} from './missing.js'; export function check() { return value; }",
    )
    .await
    .unwrap();
    assert!(session
        .rebuild(&["BP/scripts/main.ts".into()], &pipeline)
        .await
        .is_err());
    assert_eq!(output.read(target).await.unwrap(), previous);
    fs.write(
        Utf8Path::new("BP/scripts/missing.ts"),
        b"export const value = 77;",
    )
    .await
    .unwrap();
    let result = session
        .rebuild(&["BP/scripts/missing.ts".into()], &pipeline)
        .await
        .unwrap();
    assert!(result.delta.incremental);
    assert_eq!(
        run(&output.read_to_string(target).await.unwrap()),
        serde_json::json!(77)
    );
}

#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn package_resolution_reacts_to_metadata_and_new_preferred_candidates() {
    let fs = source();
    let (output, pipeline, mut session) = debug_session(&fs).await;
    fs.write(
        Utf8Path::new("node_modules/demo/next.js"),
        b"export const value = 51;",
    )
    .await
    .unwrap();
    fs.write(
        Utf8Path::new("node_modules/demo/package.json"),
        br#"{"exports":"./next.js"}"#,
    )
    .await
    .unwrap();
    let result = session
        .rebuild(&["node_modules/demo/package.json".into()], &pipeline)
        .await
        .unwrap();
    assert!(result.delta.incremental);
    let target = Utf8Path::new("out/BP/scripts/main.js");
    assert_eq!(
        run(&output.read_to_string(target).await.unwrap()),
        serde_json::json!(51)
    );
    fs.write(
        Utf8Path::new("BP/scripts/main.ts"),
        b"import {value} from './preferred.js'; export function check() { return value; }",
    )
    .await
    .unwrap();
    fs.write(
        Utf8Path::new("BP/scripts/preferred.ts"),
        b"export const value = 61;",
    )
    .await
    .unwrap();
    session
        .rebuild(
            &[
                "BP/scripts/main.ts".into(),
                "BP/scripts/preferred.ts".into(),
            ],
            &pipeline,
        )
        .await
        .unwrap();
    // .js wins over the formerly resolved .ts, even though it was absent before.
    fs.write(
        Utf8Path::new("BP/scripts/preferred.js"),
        b"export const value = 62;",
    )
    .await
    .unwrap();
    let result = session
        .rebuild(&["BP/scripts/preferred.js".into()], &pipeline)
        .await
        .unwrap();
    assert!(result.delta.incremental);
    assert_eq!(
        run(&output.read_to_string(target).await.unwrap()),
        serde_json::json!(62)
    );
}

#[tokio::test]
async fn computed_import_directory_additions_and_deletions_update_owned_chunks() {
    let fs = source();
    fs.write(
        Utf8Path::new("BP/scripts/main.ts"),
        b"export const load = (name: string) => import(`./features/${name}.js`);",
    )
    .await
    .unwrap();
    fs.write(
        Utf8Path::new("BP/scripts/features/first.ts"),
        b"export const value = 1;",
    )
    .await
    .unwrap();
    let (output, pipeline, mut session) = debug_session(&fs).await;
    let root = Utf8Path::new("out/BP/scripts/main.js");
    let previous = output
        .walk_files(Utf8Path::new("out/BP/scripts/__salp_chunks"))
        .await
        .unwrap();
    fs.write(
        Utf8Path::new("BP/scripts/features/second.ts"),
        b"export const value = 2;",
    )
    .await
    .unwrap();
    let result = session
        .rebuild(&["BP/scripts/features".into()], &pipeline)
        .await
        .unwrap();
    assert!(result.delta.incremental);
    assert!(output
        .read_to_string(root)
        .await
        .unwrap()
        .contains("./features/second.js"));
    let added = output
        .walk_files(Utf8Path::new("out/BP/scripts/__salp_chunks"))
        .await
        .unwrap();
    assert_eq!(added.len(), previous.len() + 2); // JavaScript and source map
    fs.remove_file(Utf8Path::new("BP/scripts/features/second.ts"))
        .await
        .unwrap();
    session
        .rebuild(&["BP/scripts/features".into()], &pipeline)
        .await
        .unwrap();
    assert!(!output
        .read_to_string(root)
        .await
        .unwrap()
        .contains("./features/second.js"));
    let remaining = output
        .walk_files(Utf8Path::new("out/BP/scripts/__salp_chunks"))
        .await
        .unwrap();
    assert_eq!(remaining.len(), previous.len());
    fs.remove_file(Utf8Path::new("BP/scripts/features/first.ts"))
        .await
        .unwrap();
    session
        .rebuild(&["BP/scripts/features".into()], &pipeline)
        .await
        .unwrap();
    assert!(output
        .walk_files(Utf8Path::new("out/BP/scripts/__salp_chunks"))
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn adding_tsconfig_and_package_directory_events_re_resolve_entries() {
    let fs = source();
    fs.write(
        Utf8Path::new("BP/scripts/override.ts"),
        b"export const value = 81;",
    )
    .await
    .unwrap();
    let (output, pipeline, mut session) = debug_session(&fs).await;
    fs.write(
        Utf8Path::new("tsconfig.json"),
        br#"{"compilerOptions":{"baseUrl":".","paths":{"demo":["BP/scripts/override.ts"]}}}"#,
    )
    .await
    .unwrap();
    let result = session
        .rebuild(&["tsconfig.json".into()], &pipeline)
        .await
        .unwrap();
    assert!(result.delta.incremental);
    let root = Utf8Path::new("out/BP/scripts/main.js");
    assert_eq!(
        run(&output.read_to_string(root).await.unwrap()),
        serde_json::json!(81)
    );
    fs.remove_file(Utf8Path::new("tsconfig.json"))
        .await
        .unwrap();
    session
        .rebuild(&["tsconfig.json".into()], &pipeline)
        .await
        .unwrap();
    fs.write(
        Utf8Path::new("node_modules/demo/index.js"),
        b"export const value = 82;",
    )
    .await
    .unwrap();
    let delta = session
        .apply_changes(&[ProjectChange::Directory("node_modules/demo".into())])
        .await
        .unwrap();
    assert!(delta
        .changed
        .contains(&Utf8PathBuf::from("node_modules/demo")));
    session.build(&pipeline).await.unwrap();
    assert_eq!(
        run(&output.read_to_string(root).await.unwrap()),
        serde_json::json!(82)
    );
}

#[tokio::test]
async fn incremental_explicit_release_entries_keep_options_and_release_consumed_sources() {
    let fs = Arc::new(MemFs::with_files([
        (
            "BP/main.ts",
            b"import {value} from './util.js'; export const result = value;".as_slice(),
        ),
        ("BP/util.ts", b"export const value: number = 42;".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let config = salp_project_config::parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
      {"name":"script","include":["BP/main.ts"],"options":{"entry":true,"minify":false,"sourceMap":"external"}},
      {"name":"script","include":["BP/util.ts"], "options": {"bundle": false}}
    ]}}}"#).unwrap();
    let (_, mut session) = ProjectSession::start(
        fs.clone(),
        output.clone(),
        &config,
        BuildOptions {
            mode: BuildMode::Production,
            ..options()
        },
        &pipeline,
    )
    .await
    .unwrap();
    assert!(!output
        .exists(Utf8Path::new("out/BP/util.js"))
        .await
        .unwrap());
    fs.write(Utf8Path::new("BP/main.ts"), b"export const result = 43;")
        .await
        .unwrap();
    let result = session
        .rebuild(&["BP/main.ts".into()], &pipeline)
        .await
        .unwrap();
    assert!(result.delta.incremental);
    assert!(output
        .exists(Utf8Path::new("out/BP/main.js.map"))
        .await
        .unwrap());
    assert!(output
        .exists(Utf8Path::new("out/BP/util.js"))
        .await
        .unwrap());
    assert!(!output
        .exists(Utf8Path::new("out/BP/util.js.map"))
        .await
        .unwrap());
    // Mode and options also survive a dependency-only update after reattachment.
    fs.write(
        Utf8Path::new("BP/main.ts"),
        b"import {value} from './util.js'; export const result = value;",
    )
    .await
    .unwrap();
    session
        .rebuild(&["BP/main.ts".into()], &pipeline)
        .await
        .unwrap();
    fs.write(
        Utf8Path::new("BP/util.ts"),
        b"export const value: number = 44;",
    )
    .await
    .unwrap();
    session
        .rebuild(&["BP/util.ts".into()], &pipeline)
        .await
        .unwrap();
    assert!(!output
        .exists(Utf8Path::new("out/BP/util.js"))
        .await
        .unwrap());
    assert!(output
        .read_to_string(Utf8Path::new("out/BP/main.js"))
        .await
        .unwrap()
        .contains("44"));
    assert!(output
        .exists(Utf8Path::new("out/BP/main.js.map"))
        .await
        .unwrap());
}

#[tokio::test]
async fn project_root_rescans_discover_new_manifest_entries() {
    let fs = source();
    let (output, pipeline, mut session) = debug_session(&fs).await;
    fs.write(
        Utf8Path::new("BP/scripts/next.ts"),
        b"export const value = 91;",
    )
    .await
    .unwrap();
    fs.write(
        Utf8Path::new("BP/manifest.json"),
        MANIFEST.replace("main.js", "next.js").as_bytes(),
    )
    .await
    .unwrap();
    session
        .apply_changes(&[ProjectChange::Directory("".into())])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert!(!output
        .exists(Utf8Path::new("out/BP/scripts/main.js"))
        .await
        .unwrap());
    assert!(output
        .read_to_string(Utf8Path::new("out/BP/scripts/next.js"))
        .await
        .unwrap()
        .contains("91"));
}

#[tokio::test]
async fn eager_glob_candidates_watch_overlay_additions_and_prune_chunks() {
    let source = source();
    source.write(Utf8Path::new("BP/scripts/main.ts"), b"const features = import.meta.globEager(['./features/**/*.ts', '!./features/**/scratch.ts']); export function check(){return Object.keys(features);}").await.unwrap();
    source
        .write(
            Utf8Path::new("BP/scripts/features/scratch.ts"),
            b"require('broken');",
        )
        .await
        .unwrap();
    let (output, pipeline, mut session) = debug_session(&source).await;
    let entry = Utf8Path::new("out/BP/scripts/main.js");
    let initial = output.read_to_string(entry).await.unwrap();
    let added = Utf8Path::new("BP/scripts/features/nested/one.ts");
    session
        .apply_changes(&[ProjectChange::EditorOverlay {
            path: added.into(),
            source: "export const value = 7;".into(),
        }])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    let code = output.read_to_string(entry).await.unwrap();
    assert!(code.contains("./features/nested/one.ts"));
    let directory = Utf8Path::new("out/BP/scripts/__salp_chunks");
    let files = output.walk_files(directory).await.unwrap();
    assert_eq!(files.len(), 2, "{files:?}");
    let successful = output.read(entry).await.unwrap();
    session
        .apply_changes(&[ProjectChange::EditorOverlay {
            path: added.into(),
            source: "export const value = ;".into(),
        }])
        .await
        .unwrap();
    assert!(session.build(&pipeline).await.is_err());
    assert_eq!(output.read(entry).await.unwrap(), successful);
    session
        .apply_changes(&[ProjectChange::Remove(added.into())])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert!(output.walk_files(directory).await.unwrap().is_empty());
    assert_eq!(output.read_to_string(entry).await.unwrap(), initial);
}

#[tokio::test]
async fn loader_dynamic_import_allowlist_excludes_invalid_scratch_sources() {
    let source = source();
    source
        .write(
            Utf8Path::new("BP/scripts/main.ts"),
            b"export async function check(){const id='./selected.js'; return import(id);}",
        )
        .await
        .unwrap();
    source
        .write(
            Utf8Path::new("BP/scripts/selected.ts"),
            b"export const value=7;",
        )
        .await
        .unwrap();
    source
        .write(
            Utf8Path::new("BP/scripts/scratch.ts"),
            b"require('broken');",
        )
        .await
        .unwrap();
    let config = CONFIG.replace(
        "\"name\":\"script\",",
        "\"name\":\"script\",\"options\":{\"dynamicImports\":[\"BP/scripts/selected.ts\"]},",
    );
    let output = Arc::new(MemFs::new());
    build_project(
        source,
        output.clone(),
        &config,
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert_eq!(
        output
            .walk_files(Utf8Path::new("out/BP/scripts/__salp_chunks"))
            .await
            .unwrap()
            .len(),
        2
    );
}

/// A script result read as a value, for assertions.
#[cfg(feature = "native-quickjs")]
fn script_json(value: salp_script::ScriptValue) -> serde_json::Value {
    match value {
        salp_script::ScriptValue::Json(text) => serde_json::from_str(&text).unwrap(),
        salp_script::ScriptValue::Document(document) => document.root_value().unwrap(),
        salp_script::ScriptValue::Text(text) => serde_json::Value::String(text),
        salp_script::ScriptValue::Bytes(bytes) => bytes.into(),
    }
}

/// A session for `files` that skips the output of scripts.
async fn skipping(files: &[(&str, &str)], config: &str) -> (BuiltinPipeline, ProjectSession) {
    let source = Arc::new(MemFs::with_files(files.iter().copied()));
    let config = salp_project_config::parse_project_config(config).unwrap();
    let plugins = PluginRegistry::load(source.as_ref()).await.unwrap();
    let pipeline = BuiltinPipeline::with_plugins(plugins);
    let mut session = ProjectSession::open(source, Arc::new(MemFs::new()), &config, options())
        .await
        .unwrap();
    session.skip_script_output(&pipeline);
    (pipeline, session)
}

fn output_paths(session: &mut ProjectSession) -> Vec<String> {
    let outputs = session.effective_outputs(false);
    outputs.iter().map(|output| output.path.clone()).collect()
}

#[tokio::test]
async fn skipped_script_output_still_bundles_what_scripts_import() {
    let importing =
        "import a from './a.json'; import { gone } from './part'; export const x = [a, gone];";
    let (pipeline, mut session) = skipping(
        &[
            ("BP/manifest.json", MANIFEST),
            ("BP/scripts/main.ts", importing),
            // Joining the modules would fail on the missing export.
            ("BP/scripts/part.ts", "export const here = 1;"),
            ("BP/scripts/a.json", r#"{"a":1}"#),
            ("BP/scripts/b.json", r#"{"b":2}"#),
        ],
        CONFIG,
    )
    .await;
    session.prepare_build(&pipeline).await.unwrap();
    let json_outputs = |session: &mut ProjectSession| {
        let mut paths = output_paths(session);
        paths.retain(|path| path.ends_with(".json"));
        paths
    };
    assert_eq!(
        json_outputs(&mut session),
        ["BP/manifest.json", "BP/scripts/b.json"]
    );

    // An import that changes in a part changes what the pack holds.
    let edit = |path: &str, source: &str| ProjectChange::EditorOverlay {
        path: path.into(),
        source: source.into(),
    };
    let part = edit(
        "BP/scripts/part.ts",
        "import b from './b.json'; export const here = b;",
    );
    session.apply_changes(&[part]).await.unwrap();
    session.prepare_build(&pipeline).await.unwrap();
    assert_eq!(json_outputs(&mut session), ["BP/manifest.json"]);

    let main = edit("BP/scripts/main.ts", "export const x = 1;");
    session.apply_changes(&[main]).await.unwrap();
    session.prepare_build(&pipeline).await.unwrap();
    assert_eq!(
        json_outputs(&mut session),
        ["BP/manifest.json", "BP/scripts/a.json", "BP/scripts/b.json"]
    );
}

#[tokio::test]
async fn skipped_script_output_lists_the_files_of_a_build() {
    let config = CONFIG.replace(
        r#""build":{"#,
        r#""build":{"finalizers":[{"name":"packContents"}],"#,
    );
    // The second entry needs a chunk for each module.
    for main in [
        "import { a } from './part'; export const x = a;",
        "export const x = () => import('./part');",
    ] {
        let files = [
            ("BP/manifest.json", MANIFEST),
            ("BP/scripts/main.ts", main),
            ("BP/scripts/part.ts", "export const a = 1;"),
        ];
        let (pipeline, mut session) = skipping(&files, &config).await;
        session.prepare_build(&pipeline).await.unwrap();
        let mut full = ProjectSession::open(
            Arc::new(MemFs::with_files(files)),
            Arc::new(MemFs::new()),
            &salp_project_config::parse_project_config(&config).unwrap(),
            options(),
        )
        .await
        .unwrap();
        full.prepare_build(&pipeline).await.unwrap();
        let outputs = |session: &mut ProjectSession| {
            let outputs = session.effective_outputs(false);
            outputs
                .iter()
                .map(|output| (output.path.clone(), output.text.to_string()))
                .collect::<Vec<_>>()
        };
        assert_eq!(outputs(&mut session), outputs(&mut full));
        assert!(output_paths(&mut session).contains(&"BP/scripts/main.js.map".to_owned()));
    }
}

#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn transformers_that_read_scripts_keep_their_output() {
    let (pipeline, mut session) = skipping(
        &[
            ("BP/manifest.json", MANIFEST),
            ("BP/scripts/main.ts", "export const kept = 'in the bundle';"),
            ("BP/entities/pig.json", "/* @names */ {}"),
            (
                "salp/extensions/names/manifest.json",
                r#"{"id":"names","name":"Names","version":"1","contributes":{"transformers":[{"name":"names","path":"names.js","formats":["json"],"reads":["BP/scripts/*.ts"]}]}}"#,
            ),
            (
                "salp/extensions/names/names.js",
                "import { dependency } from '@salp/build'; export function apply() { return { kept: String(dependency('BP/scripts/main.ts')).includes('in the bundle') }; }",
            ),
        ],
        CONFIG,
    )
    .await;
    session.prepare_build(&pipeline).await.unwrap();
    let outputs = session.effective_outputs(false);
    let pig = outputs
        .iter()
        .find(|output| output.path.ends_with("pig.json"));
    assert_eq!(pig.unwrap().text.as_ref(), r#"{"kept":true}"#);
}

#[tokio::test]
#[cfg(feature = "native-quickjs")]
async fn finalizers_that_can_read_scripts_keep_their_output() {
    // An extension can also replace the built-in finalizer.
    for name in ["size", "packContents"] {
        let config = CONFIG.replace(
            r#""build":{"#,
            &format!(r#""build":{{"finalizers":[{{"name":"{name}"}}],"#),
        );
        let manifest = format!(
            r#"{{"id":"size","name":"Size","version":"1","contributes":{{"finalizers":[{{"name":"{name}","path":"finalize.js"}}]}}}}"#
        );
        let (pipeline, mut session) = skipping(
        &[
            ("BP/manifest.json", MANIFEST),
            ("BP/scripts/main.ts", "export const kept = 'in the bundle';"),
            (
                "salp/extensions/size/manifest.json",
                &manifest,
            ),
            (
                "salp/extensions/size/finalize.js",
                "import { read } from '@salp/build'; export function finalize(pack) { return { 'size.json': JSON.stringify({ kept: read('scripts/main.js').includes('in the bundle') }) }; }",
            ),
        ],
        &config,
    )
    .await;
        session.prepare_build(&pipeline).await.unwrap();
        let outputs = session.effective_outputs(false);
        let size = outputs.iter().find(|output| output.path == "BP/size.json");
        assert_eq!(size.unwrap().text.as_ref(), r#"{"kept":true}"#);
    }
}

#[tokio::test]
async fn incremental_script_edits_match_cold_builds_byte_for_byte() {
    for mode in [BuildMode::Debug, BuildMode::Production] {
        let fs = Arc::new(MemFs::with_files([
            ("BP/manifest.json", MANIFEST.as_bytes()),
            (
                "BP/scripts/main.ts",
                b"import { a } from './a.js'; import { b } from './b.js'; export const total = a() + b();"
                    .as_slice(),
            ),
            (
                "BP/scripts/a.ts",
                b"import { base } from './base.js'; export function a(): number { return base + 1; }"
                    .as_slice(),
            ),
            (
                "BP/scripts/b.ts",
                b"import { base } from './base.js'; export function b(): number { return base + 2; }"
                    .as_slice(),
            ),
            (
                "BP/scripts/base.ts",
                b"export const base: number = 10;".as_slice(),
            ),
            ("BP/scripts/data.json", br#"{"n":7}"#.as_slice()),
        ]));
        let inc_out = Arc::new(MemFs::new());
        let opts = BuildOptions { mode, ..options() };
        let config = salp_project_config::parse_project_config(CONFIG).unwrap();
        let pipeline = BuiltinPipeline::new();
        let (_, mut session) = ProjectSession::start(
            fs.clone(),
            inc_out.clone(),
            &config,
            opts.clone(),
            &pipeline,
        )
        .await
        .unwrap();

        let assert_matches_cold = |fs: Arc<MemFs>, inc_out: Arc<MemFs>, opts: BuildOptions| async move {
            let cold_out = Arc::new(MemFs::new());
            build_project(fs, cold_out.clone(), CONFIG, opts, &BuiltinPipeline::new())
                .await
                .unwrap();
            assert_same_outputs(&inc_out, &cold_out, mode).await;
        };

        // 1. Body-only edit to a shared leaf script.
        fs.write(
            Utf8Path::new("BP/scripts/base.ts"),
            b"export const base: number = 25;",
        )
        .await
        .unwrap();
        session
            .rebuild(&["BP/scripts/base.ts".into()], &pipeline)
            .await
            .unwrap();
        assert_matches_cold(fs.clone(), inc_out.clone(), opts.clone()).await;

        // 2. Import edge added (consuming a JSON file that was previously emitted).
        fs.write(
            Utf8Path::new("BP/scripts/b.ts"),
            b"import { base } from './base.js'; import data from './data.json'; export function b(): number { return base + data.n; }",
        )
        .await
        .unwrap();
        session
            .rebuild(&["BP/scripts/b.ts".into()], &pipeline)
            .await
            .unwrap();
        assert_matches_cold(fs.clone(), inc_out.clone(), opts.clone()).await;

        // 3. Import edge removed (restoring the JSON file to pack output).
        fs.write(
            Utf8Path::new("BP/scripts/b.ts"),
            b"import { base } from './base.js'; export function b(): number { return base + 3; }",
        )
        .await
        .unwrap();
        session
            .rebuild(&["BP/scripts/b.ts".into()], &pipeline)
            .await
            .unwrap();
        assert_matches_cold(fs.clone(), inc_out.clone(), opts.clone()).await;

        // 4. Resolution shadowing (`.js` created alongside `.ts`).
        fs.write(
            Utf8Path::new("BP/scripts/base.js"),
            b"export const base = 99;",
        )
        .await
        .unwrap();
        session
            .rebuild(&["BP/scripts/base.js".into()], &pipeline)
            .await
            .unwrap();
        assert_matches_cold(fs.clone(), inc_out.clone(), opts.clone()).await;
    }
}

const IMPORTS_A: &str = "import { a } from './a.js'; export const total = a;";

/// Start a session on `files`, apply `edits` (`None` deletes), and rebuild
/// `changed`. The rebuild must end like a cold build of the same sources: the
/// same error, or the same output files. Returns the emitted entry script.
async fn rebuild_like_cold(
    files: &[(&str, &str)],
    edits: &[(&str, Option<&[u8]>)],
    changed: &[&str],
) -> Result<String, String> {
    let fs = Arc::new(MemFs::with_files(
        std::iter::once(("BP/manifest.json", MANIFEST.as_bytes()))
            .chain(files.iter().map(|(path, text)| (*path, text.as_bytes()))),
    ));
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let pipeline = BuiltinPipeline::new();
    let rebuilt_out = Arc::new(MemFs::new());
    let (_, mut session) = ProjectSession::start(
        fs.clone(),
        rebuilt_out.clone(),
        &config,
        options(),
        &pipeline,
    )
    .await
    .unwrap();
    for (path, bytes) in edits {
        match bytes {
            Some(bytes) => fs.write(Utf8Path::new(path), bytes).await.unwrap(),
            None => fs.remove_file(Utf8Path::new(path)).await.unwrap(),
        }
    }
    let changed: Vec<_> = changed.iter().map(|path| (*path).into()).collect();
    let rebuilt = session.rebuild(&changed, &pipeline).await;
    let cold_out = Arc::new(MemFs::new());
    let cold = build_project(
        fs,
        cold_out.clone(),
        CONFIG,
        options(),
        &BuiltinPipeline::new(),
    )
    .await;
    assert_eq!(
        rebuilt.map(drop).map_err(|error| error.to_string()),
        cold.as_ref().map(drop).map_err(|error| error.to_string())
    );
    cold.map_err(|error| error.to_string())?;
    assert_same_outputs(&rebuilt_out, &cold_out, BuildMode::Debug).await;
    Ok(cold_out
        .read_to_string(Utf8Path::new("out/BP/scripts/main.js"))
        .await
        .unwrap())
}

#[tokio::test]
async fn rebuild_ignores_errors_in_scripts_no_longer_imported() {
    // A syntax error in the dropped script.
    rebuild_like_cold(
        &[
            ("BP/scripts/main.ts", IMPORTS_A),
            ("BP/scripts/a.ts", "export const a = 1;"),
        ],
        &[
            ("BP/scripts/a.ts", Some(b"export const a = = ;")),
            ("BP/scripts/main.ts", Some(b"export const total = 0;")),
        ],
        &["BP/scripts/a.ts", "BP/scripts/main.ts"],
    )
    .await
    .unwrap();
    // The dropped script imports a deleted file.
    rebuild_like_cold(
        &[
            ("BP/scripts/main.ts", IMPORTS_A),
            (
                "BP/scripts/a.ts",
                "import { b } from './b.js'; export const a = b;",
            ),
            ("BP/scripts/b.ts", "export const b = 1;"),
        ],
        &[
            ("BP/scripts/b.ts", None),
            ("BP/scripts/main.ts", Some(b"export const total = 0;")),
        ],
        &["BP/scripts/b.ts", "BP/scripts/main.ts"],
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn rebuild_reports_errors_in_scripts_still_imported() {
    let files = [
        ("BP/scripts/main.ts", IMPORTS_A),
        ("BP/scripts/a.ts", "export const a = 1;"),
    ];
    for (edit, expected) in [
        (
            Some(b"export const a = '\xff';".as_slice()),
            "invalid utf-8",
        ),
        (Some(b"export const a = = ;".as_slice()), "Unexpected token"),
        (None, "cannot resolve `./a.js`"),
    ] {
        let error = rebuild_like_cold(&files, &[("BP/scripts/a.ts", edit)], &["BP/scripts/a.ts"])
            .await
            .unwrap_err();
        assert!(error.contains(expected), "{error}");
    }
}

/// A script read while it is built is no edit that outdates the build.
#[tokio::test]
async fn imports_from_outside_the_packs_leave_the_built_packs_current() {
    let main = Utf8Path::new("BP/scripts/main.ts");
    let source = Arc::new(MemFs::with_files([
        ("BP/manifest.json", MANIFEST),
        (main.as_str(), "import '../../shared/a.js';"),
        ("shared/a.ts", "console.log('a');"),
        ("shared/b.ts", "console.log('b');"),
    ]));
    let (_, pipeline, mut session) = debug_session(&source).await;
    assert!(session.built_files().is_some(), "cold");

    let both = b"import '../../shared/a.js'; import '../../shared/b.js';";
    source.write(main, both).await.unwrap();
    let change = ProjectChange::Upsert(main.into());
    session.apply_changes(&[change]).await.unwrap();
    session.build(&pipeline).await.unwrap();
    let built = session.built_files().expect("rebuilt");
    let script = std::str::from_utf8(built["BP/scripts/main.js"].bytes()).unwrap();
    assert!(
        script.contains("'b'") || script.contains("\"b\""),
        "{script}"
    );
}

#[tokio::test]
async fn directory_rebuild_finds_new_scripts_outside_the_packs() {
    let output = rebuild_like_cold(
        &[
            (
                "BP/scripts/main.ts",
                "import { name } from '../../shared/util.js'; console.log(name);",
            ),
            ("shared/util.ts", "export const name = 'typescript';"),
        ],
        &[(
            "shared/util.js",
            Some(b"export const name = 'javascript';".as_slice()),
        )],
        &[""],
    )
    .await
    .unwrap();
    assert!(output.contains("javascript"), "{output}");
}

#[tokio::test]
async fn sibling_scripts_resolve_aliases_through_their_own_tsconfig() {
    let output = rebuild_like_cold(
        &[
            (
                "tsconfig.json",
                r#"{"files":[],"references":[{"path":"./tsconfig.client.json"},{"path":"./tsconfig.server.json"}]}"#,
            ),
            (
                "tsconfig.client.json",
                r#"{"compilerOptions":{"composite":true,"paths":{"@env":["./env/client.ts"]}},"files":["BP/scripts/client.ts"]}"#,
            ),
            (
                "tsconfig.server.json",
                r#"{"compilerOptions":{"composite":true,"paths":{"@env":["./env/server.ts"]}},"files":["BP/scripts/server.ts"]}"#,
            ),
            ("env/client.ts", "export const env = 'client env';"),
            ("env/server.ts", "export const env = 'server env';"),
            (
                "BP/scripts/client.ts",
                "import { env } from '@env'; export const client = env;",
            ),
            (
                "BP/scripts/server.ts",
                "import { env } from '@env'; export const server = env;",
            ),
            (
                "BP/scripts/main.ts",
                "import { client } from './client.js'; import { server } from './server.js'; console.log(client, server);",
            ),
        ],
        &[("env/server.ts", Some(b"export const env = 'new server env';"))],
        &["env/server.ts"],
    )
    .await
    .unwrap();
    assert!(output.contains("client env"), "{output}");
    assert!(output.contains("new server env"), "{output}");
}

#[tokio::test]
async fn deleting_the_entry_script_reports_it_missing() {
    // The import is rebuilt before or after the entry, depending on its path.
    for import in ["a", "z"] {
        let main = format!("import {{ value }} from './{import}.js'; console.log(value);");
        let path = format!("BP/scripts/{import}.ts");
        let error = rebuild_like_cold(
            &[
                ("BP/scripts/main.ts", &main),
                (&path, "export const value = 1;"),
            ],
            &[("BP/scripts/main.ts", None)],
            &["BP/scripts/main.ts"],
        )
        .await
        .unwrap_err();
        assert!(error.contains("missing script entry source"), "{error}");
    }
}

#[tokio::test]
async fn debug_bundles_keep_comments_above_imports_and_exports() {
    let output = rebuild_like_cold(
        &[
            ("BP/scripts/main.ts", "import { a } from './a.js'; a();"),
            ("BP/scripts/a.ts", "export function a() {}"),
            ("BP/scripts/b.ts", "export const b = 1;"),
        ],
        &[(
            "BP/scripts/a.ts",
            Some(
                b"// about this file
import { b } from './b.js';
/** the function */
export function a() { return new C(value + b); }
/** the value */
export let value = 1;
/** the class */
export class C { constructor(n: number) {} }
// a local
const local = 2;
export { local };
",
            ),
        )],
        &["BP/scripts/a.ts"],
    )
    .await
    .unwrap();
    let lines: Vec<_> = output.lines().collect();
    for (comments, declaration) in [
        (
            ["// about this file", "/** the function */"].as_slice(),
            "function ",
        ),
        (&["/** the value */"], "let "),
        (&["/** the class */"], "class "),
        (&["// a local"], "const "),
    ] {
        let first = lines
            .iter()
            .position(|line| *line == comments[0])
            .unwrap_or_else(|| panic!("{} is missing:\n{output}", comments[0]));
        assert_eq!(&lines[first..first + comments.len()], comments, "{output}");
        assert!(
            lines[first + comments.len()].starts_with(declaration),
            "{output}"
        );
    }
}

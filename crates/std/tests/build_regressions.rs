use camino::Utf8Path;
use salp_fs::{MemFs, ProjectFs, ProjectFsExt};
use salp_project::{build_project, BuildOptions};
use salp_project_config::BuildMode;
use salp_std::{BuiltinPipeline, PluginRegistry};
use std::sync::Arc;
const CONFIG: &str = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#;
fn options() -> BuildOptions {
    BuildOptions {
        mode: BuildMode::Production,
        targets: salp_project_config::TargetPlan::folder("out"),
        ..Default::default()
    }
}

#[tokio::test]
async fn circular_imports_return_an_error_without_panicking() {
    let source = Arc::new(MemFs::with_files([
        ("BP/a.json", b"/** @import(./b.json) */\n{}".as_slice()),
        ("BP/b.json", b"/** @import(./a.json) */\n{}".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let error = build_project(
        source,
        output.clone(),
        CONFIG,
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap_err();
    assert!(
        error.to_string().to_lowercase().contains("circular"),
        "{error}"
    );
    assert!(!output.exists(Utf8Path::new("out/BP/a.json")).await.unwrap());
}

#[tokio::test]
async fn changing_loader_reencodes_outputs() {
    let source = Arc::new(MemFs::with_files([(
        "BP/a.json",
        b"{ \"a\": 1 }".as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    build_project(
        source.clone(),
        output.clone(),
        CONFIG,
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    let bytes_config = CONFIG.replace("\"name\":\"json\"", "\"name\":\"bytes\"");
    build_project(
        source.clone(),
        output.clone(),
        &bytes_config,
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert_eq!(
        output.read(Utf8Path::new("out/BP/a.json")).await.unwrap(),
        b"{ \"a\": 1 }"
    );
}

#[tokio::test]
async fn authored_imports_see_generated_modules_and_virtual_replacements() {
    for authored in [false, true] {
        let source = Arc::new(MemFs::with_files([
            ("salp/extensions/virtual/manifest.json", br#"{"id":"virtual","name":"virtual","version":"1.0.0","contributes":{"loaders":[{"name":"root","path":"./root.js"}]}}"#.as_slice()),
            ("salp/extensions/virtual/root.js", br#"import { createVirtualFile } from '@salplabs/build'; export function load(path, source) {createVirtualFile("BP/generated.json", '{"generated":true}');return source;}"#.as_slice()),
            ("BP/source.root", b"root".as_slice()),
            ("BP/child.json", b"/** @import(./generated.json) */\n{\"child\":true}".as_slice()),
        ]));
        if authored {
            source
                .write(Utf8Path::new("BP/generated.json"), br#"{"obsolete":true}"#)
                .await
                .unwrap();
        }
        let output = Arc::new(MemFs::new());
        let pipeline =
            BuiltinPipeline::with_plugins(PluginRegistry::load(source.as_ref()).await.unwrap());
        let config = CONFIG.replace(
            "\"loaders\":[",
            "\"loaders\":[{\"name\":\"root\",\"include\":[\"**/*.root\"]},",
        );
        build_project(source, output.clone(), &config, options(), &pipeline)
            .await
            .unwrap();
        let child: serde_json::Value = serde_json::from_slice(
            &output
                .read(Utf8Path::new("out/BP/child.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(child, serde_json::json!({"child":true,"generated":true}));
    }
}

#[tokio::test]
async fn plugin_overrides_of_builtin_loaders_and_transformers_are_respected() {
    for transformer in [false, true] {
        let manifest = if transformer {
            r#"{"id":"override","name":"Override","version":"1","contributes":{"transformers":[{"name":"import","path":"./hook.js","formats":["json"]}]}}"#
        } else {
            r#"{"id":"override","name":"Override","version":"1","contributes":{"loaders":[{"name":"json","path":"./hook.js"}]}}"#
        };
        let hook = if transformer {
            r#"export function apply(path, content, args, options) {return {plugin:true};}"#
        } else {
            r#"export function load(path, source) {return {plugin:true};}"#
        };
        let input = if transformer {
            "/** @import(./base.json) */\n{\"authored\":true}"
        } else {
            "{\"authored\":true}"
        };
        let source = Arc::new(MemFs::with_files([
            (
                "salp/extensions/override/manifest.json",
                manifest.as_bytes(),
            ),
            ("salp/extensions/override/hook.js", hook.as_bytes()),
            ("BP/a.json", input.as_bytes()),
            ("BP/base.json", b"{}".as_slice()),
        ]));
        let output = Arc::new(MemFs::new());
        let pipeline =
            BuiltinPipeline::with_plugins(PluginRegistry::load(source.as_ref()).await.unwrap());
        build_project(source, output.clone(), CONFIG, options(), &pipeline)
            .await
            .unwrap();
        assert_eq!(
            output
                .read_to_string(Utf8Path::new("out/BP/a.json"))
                .await
                .unwrap(),
            r#"{"plugin":true}"#
        );
    }
}

async fn output_tree(fs: &MemFs) -> std::collections::BTreeMap<String, Vec<u8>> {
    let mut tree = std::collections::BTreeMap::new();
    for path in fs.walk_files(Utf8Path::new("out")).await.unwrap() {
        tree.insert(path.to_string(), fs.read(&path).await.unwrap());
    }
    tree
}

#[tokio::test]
async fn full_and_incremental_builds_replay_the_same_transform_and_finalize_stages() {
    let config = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"finalizers":[{"name":"packContents"},{"name":"finish"}],"loaders":[
        {"name":"generator","include":["**/*.gen.js"]},
        {"name":"summary","include":["**/*.summary"],"options":{"transformers":["@decorate"]}},
        {"name":"json","include":["**/*.json"]},
        {"name":"lang","include":["**/*.lang"]}
    ]}}}"#;
    for mode in [BuildMode::Debug, BuildMode::Production] {
        let source = Arc::new(MemFs::with_files([
            ("salp/extensions/replay/manifest.json", br#"{
  "id": "replay",
  "name": "replay",
  "version": "1.0.0",
  "contributes": {
    "loaders": [
      {
        "name": "summary",
        "path": "./summary.js",
        "format": "summary"
      }
    ],
    "transformers": [
      {
        "name": "stamp",
        "path": "./stamp.js",
        "formats": ["json"]
      },
      {
        "name": "decorate",
        "path": "./stamp.js",
        "formats": [
          "summary"
        ]
      }
    ],
    "finalizers": [{ "name": "finish", "path": "./finish.js", "files": ["*.summary"] }]
  }
}"#.as_slice()),
            ("salp/extensions/replay/summary.js", b"import { setTransformers } from '@salplabs/build'; export function load(path,source,options) { setTransformers(options.transformers); return JSON.parse(source); }".as_slice()),
            ("salp/extensions/replay/stamp.js", b"export function apply(path,content) { return {...content,stamped:true}; }".as_slice()),
            ("salp/extensions/replay/finish.js", br#"import { read } from '@salplabs/build'; export function finalize(pack) { return { "summary-final.json": JSON.stringify({...JSON.parse(read(pack.files[0])),finalized:true}) }; }"#.as_slice()),
            ("BP/base.json", br#"{"value":1,"$schema":"demo"}"#.as_slice()),
            ("BP/mixed.json", b"/**\n @import(./base.json)\n @stamp\n @extend(./overlay.json)\n */\n{\"own\":true}".as_slice()),
            ("BP/overlay.json", br#"{"overlay":true}"#.as_slice()),
            ("BP/summary.summary", br#"{"summary":1}"#.as_slice()),
            ("BP/summary_import.json", b"/** @import(./summary.summary) */\n{}".as_slice()),
            ("BP/scripts/items.gen.js", b"import { Collection } from '@salplabs/build'; const c=new Collection(); c.add('BP/generated.json',{generation:1}); export default c;".as_slice()),
            ("BP/texts/en_US.lang", b"demo.value=One".as_slice()),
            ("BP/data.bin", b"\x00\xff\x01".as_slice()),
        ]));
        let pipeline =
            BuiltinPipeline::with_plugins(PluginRegistry::load(source.as_ref()).await.unwrap());
        let output = Arc::new(MemFs::new());
        let opts = BuildOptions { mode, ..options() };
        let parsed = salp_project_config::parse_project_config(config).unwrap();
        let (_, mut session) = salp_project::ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &parsed,
            opts.clone(),
            &pipeline,
        )
        .await
        .unwrap();
        let edits: [(&str, Option<&[u8]>); 8] = [
            ("BP/base.json", Some(br#"{"value":2,"$schema":"demo"}"#)),
            ("BP/summary_import.json", Some(b"/** @import(./summary.summary) */\n{\"edited\":true}")),
            ("BP/summary.summary", Some(br#"{"summary":2}"#)),
            ("BP/added.json", Some(br#"{"added":true}"#)),
            ("BP/scripts/items.gen.js", Some(b"import { Collection } from '@salplabs/build'; const c=new Collection(); c.add('BP/replacement.json',{generation:2}); export default c;")),
            ("BP/texts/en_US.lang", Some(b"demo.value=Two")),
            ("BP/data.bin", Some(b"\x04\x00\xfe")),
            ("BP/added.json", None),
        ];
        for (path, bytes) in edits {
            if let Some(bytes) = bytes {
                source.write(Utf8Path::new(path), bytes).await.unwrap();
            } else {
                source.remove_file(Utf8Path::new(path)).await.unwrap();
            }
            session.rebuild(&[path.into()], &pipeline).await.unwrap();
            let fresh = Arc::new(MemFs::new());
            build_project(
                source.clone(),
                fresh.clone(),
                config,
                opts.clone(),
                &pipeline,
            )
            .await
            .unwrap();
            assert_eq!(
                output_tree(&output).await,
                output_tree(&fresh).await,
                "mode={mode:?}, edit={path}"
            );
        }
        let before_failure = output_tree(&output).await;
        source
            .write(Utf8Path::new("BP/base.json"), b"{")
            .await
            .unwrap();
        assert!(session
            .rebuild(&["BP/base.json".into()], &pipeline)
            .await
            .is_err());
        assert_eq!(output_tree(&output).await, before_failure);
        source
            .write(Utf8Path::new("BP/base.json"), br#"{"value":3}"#)
            .await
            .unwrap();
        session
            .rebuild(&["BP/base.json".into()], &pipeline)
            .await
            .unwrap();
        let fresh = Arc::new(MemFs::new());
        build_project(source, fresh.clone(), config, opts, &pipeline)
            .await
            .unwrap();
        assert_eq!(output_tree(&output).await, output_tree(&fresh).await);
        let summary: serde_json::Value = serde_json::from_slice(
            &output
                .read(Utf8Path::new("out/BP/summary-final.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            summary,
            serde_json::json!({"summary":2,"stamped":true,"finalized":true})
        );
    }
}

#[tokio::test]
async fn outputs_reflect_actual_host_effect_results() {
    use salp_pipeline::{
        ModuleContent, PipelineError, RegistrationKind, TransformCx, Transformer, TransformerId,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Tick(AtomicUsize);
    impl Transformer for Tick {
        fn id(&self) -> TransformerId {
            TransformerId("tick".into())
        }
        fn transform(
            &self,
            _: &mut TransformCx<'_>,
            _: ModuleContent,
        ) -> Result<ModuleContent, PipelineError> {
            Ok(ModuleContent::json(
                serde_json::json!({"tick": self.0.fetch_add(1, Ordering::Relaxed)}),
            ))
        }
    }
    let mut pipeline = BuiltinPipeline::new().plugins.pipeline().clone();
    pipeline.register_transformer(
        Arc::new(Tick(AtomicUsize::new(0))),
        RegistrationKind::Plugin,
        None,
    );
    let source = Arc::new(MemFs::with_files([
        ("BP/base.json", b"/** @tick */\n{}".as_slice()),
        (
            "BP/child.json",
            b"/** @import(./base.json) */\n{}".as_slice(),
        ),
    ]));
    for expected in 0..2 {
        let output = Arc::new(MemFs::new());
        build_project(source.clone(), output.clone(), CONFIG, options(), &pipeline)
            .await
            .unwrap();
        for path in ["out/BP/base.json", "out/BP/child.json"] {
            let value: serde_json::Value =
                serde_json::from_slice(&output.read(Utf8Path::new(path)).await.unwrap()).unwrap();
            assert_eq!(value["tick"], expected);
        }
    }
}

#[tokio::test]
async fn finalizer_reuses_filtered_inputs_and_prunes_obsolete_outputs() {
    let config = r#"{
      "name":"t","packs":{"behaviorPack":"./BP","resourcePack":"RP"},
      "salp":{"build":{
            "loaders":[{"name":"json","include":["**/*.json"]}],
            "finalizers":[{"name":"index","packs":["behaviorPack"],"files":["items/**","!items/debug/**"],"options":{"out":"index.json"}},
                          {"name":"packContents","packs":["behaviorPack"]}]
      }}
    }"#;
    let source = Arc::new(MemFs::with_files([
        ("salp/extensions/index/manifest.json", br#"{"id":"index","name":"Index","version":"1","contributes":{"finalizers":[{"name":"index","path":"finalize.js","files":["never/**"]}]}}"#.as_slice()),
        ("salp/extensions/index/finalize.js", br#"
            import { read } from '@salplabs/build';
            export function finalize(pack, options) {
                if (pack.id !== 'behaviorPack' || pack.root !== 'BP') throw Error('wrong pack');
                if (read('items/debug/a.json') !== undefined || read('contents.json') !== undefined) throw Error('leaked output');
                if (pack.files.some(path => !path.startsWith('items/') || path.startsWith('items/debug/'))) throw Error('wrong files');
                if (!pack.files.includes('items/a.json')) return {};
                return { [options.out]: JSON.stringify({ files: pack.files, item: JSON.parse(read('items/a.json')) }) };
            }
        "#.as_slice()),
        ("BP/items/a.json", b"{//comment\n\"v\":1}".as_slice()),
        ("BP/items/b.json", br#"{"v":2}"#.as_slice()),
        ("BP/items/debug/a.json", b"{}".as_slice()),
        ("RP/items/a.json", b"{}".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let parsed = salp_project_config::parse_project_config(config).unwrap();
    let pipeline =
        BuiltinPipeline::with_plugins(PluginRegistry::load(source.as_ref()).await.unwrap());
    let (first, mut host) = salp_project::ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &parsed,
        BuildOptions {
            profile: true,
            ..options()
        },
        &pipeline,
    )
    .await
    .unwrap();
    assert_eq!(first.profile.unwrap().finalize_count, 2);
    let index = Utf8Path::new("out/BP/index.json");
    let contents = Utf8Path::new("out/BP/contents.json");
    assert!(!output
        .exists(Utf8Path::new("out/RP/index.json"))
        .await
        .unwrap());
    // The inventory lists the files other finalizers wrote into the pack.
    assert!(output
        .read_to_string(contents)
        .await
        .unwrap()
        .contains("index.json"));
    for (path, text, expected_runs) in [
        ("BP/items/debug/a.json", r#"{"ignored":true}"#, 0),
        ("BP/items/b.json", r#"{"unread":true}"#, 0),
        ("BP/items/a.json", r#"{"v":3}"#, 1),
    ] {
        source
            .write(Utf8Path::new(path), text.as_bytes())
            .await
            .unwrap();
        let stats = host.rebuild(&[path.into()], &pipeline).await.unwrap();
        assert_eq!(
            stats.stats.profile.unwrap().finalize_count,
            expected_runs,
            "{path}"
        );
    }
    assert_eq!(
        output.read_to_string(index).await.unwrap(),
        r#"{"files":["items/a.json","items/b.json"],"item":{"v":3}}"#
    );
    source
        .remove_file(Utf8Path::new("BP/items/a.json"))
        .await
        .unwrap();
    let stats = host
        .rebuild(&["BP/items/a.json".into()], &pipeline)
        .await
        .unwrap();
    assert_eq!(stats.stats.profile.unwrap().finalize_count, 2);
    assert!(!output.exists(index).await.unwrap());

    // A code-only edit reruns this hook; the inventory reruns only because
    // the hook's file appeared again.
    let script = Utf8Path::new("salp/extensions/index/finalize.js");
    source
        .write(
            script,
            br#"export function finalize() { return {"index.json":"[]"}; }"#,
        )
        .await
        .unwrap();
    let updated =
        BuiltinPipeline::with_plugins(PluginRegistry::load(source.as_ref()).await.unwrap());
    let stats = host.rebuild(&[script.into()], &updated).await.unwrap();
    assert_eq!(stats.stats.profile.unwrap().finalize_count, 2);
    assert_eq!(output.read_to_string(index).await.unwrap(), "[]");
}

#[tokio::test]
async fn finalizer_rejects_collisions_and_rolls_back_a_retained_build() {
    let config = |extra: &str| {
        format!(
            r#"{{"name":"t","packs":{{"behaviorPack":"BP"}},
      "salp":{{"build":{{"loaders":[{{"name":"json","include":["**/*.json"]}}],"finalizers":[{{"name":"packContents"}}{extra}]}}}}}}"#
        )
    };
    let source = Arc::new(MemFs::with_files([("BP/a.json", b"{}".as_slice())]));
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let base = config("");
    let parsed = salp_project_config::parse_project_config(&base).unwrap();
    let (_, mut host) = salp_project::ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &parsed,
        options(),
        &pipeline,
    )
    .await
    .unwrap();
    let before = output_tree(&output).await;
    let collision = Utf8Path::new("BP/contents.json");
    source.write(collision, b"{}").await.unwrap();
    let error = host
        .rebuild(&[collision.into()], &pipeline)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("cannot overwrite build output"));
    assert_eq!(output_tree(&output).await, before);
    source.remove_file(collision).await.unwrap();
    host.rebuild(&[collision.into()], &pipeline).await.unwrap();
    assert_eq!(output_tree(&output).await, before);

    let error = build_project(
        source,
        Arc::new(MemFs::new()),
        &config(r#",{"name":"packContents"}"#),
        options(),
        &pipeline,
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("both write"));
}

#[tokio::test]
async fn release_builds_minify_finalizer_json_and_javascript_loaders_encode_passthrough() {
    let source = Arc::new(MemFs::with_files([
        (
            "salp/extensions/hooks/manifest.json",
            br#"{"id":"hooks","name":"hooks","version":"1","contributes":{
              "finalizers":[{"name":"pretty","path":"pretty.js"}],
              "loaders":[{"name":"copy","path":"copy.js"}]}}"#
                .as_slice(),
        ),
        (
            "salp/extensions/hooks/pretty.js",
            br#"export function finalize() { return { "index.json": JSON.stringify({ a: 1 }, null, 2) }; }"#
                .as_slice(),
        ),
        (
            "salp/extensions/hooks/copy.js",
            br#"import { passthrough } from '@salplabs/build';
            export function load(path, source) { passthrough(); return source; }
            export function encode(path, content) { return 'encoded'; }"#
                .as_slice(),
        ),
        ("BP/a.raw", b"raw".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let pipeline =
        BuiltinPipeline::with_plugins(PluginRegistry::load(source.as_ref()).await.unwrap());
    build_project(
        source,
        output.clone(),
        r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{
          "build":{
                    "loaders":[{"name":"copy","include":["**/*.raw"]}],
                    "finalizers":[{"name":"packContents"},{"name":"pretty"}]
          }}}"#,
        BuildOptions {
            no_cache: true,
            ..options()
        },
        &pipeline,
    )
    .await
    .unwrap();
    let read = |path: &'static str| {
        let output = output.clone();
        async move { output.read_to_string(Utf8Path::new(path)).await.unwrap() }
    };
    assert_eq!(read("out/BP/index.json").await, r#"{"a":1}"#);
    assert_eq!(read("out/BP/a.raw").await, "encoded");
    // The inventory lists the other finalizer's file, though listed first.
    let contents = read("out/BP/contents.json").await;
    assert!(contents.contains(r#""index.json""#), "{contents}");
}

/// A Wasm finalizer is reused until a file it read changes.
#[tokio::test]
async fn wasm_finalizers_rerun_only_when_a_read_file_changes() {
    let Some(guest) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let source = Arc::new(MemFs::with_files([
        (
            "salp/extensions/shout/manifest.json",
            br#"{"id":"shout","name":"shout","version":"1","contributes":{
              "finalizers":[{"name":"index","path":"shout.wasm","files":["included.txt","other.txt"]}]}}"#
                .as_slice(),
        ),
        ("salp/extensions/shout/shout.wasm", guest),
        ("BP/included.txt", b"one".as_slice()),
        ("BP/other.txt", b"unread".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[],"finalizers":[{"name":"index"}]}}}"#,
    )
    .unwrap();
    let pipeline =
        BuiltinPipeline::with_plugins(PluginRegistry::load(source.as_ref()).await.unwrap());
    let (first, mut host) = salp_project::ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config,
        BuildOptions {
            profile: true,
            ..options()
        },
        &pipeline,
    )
    .await
    .unwrap();
    assert_eq!(first.profile.unwrap().finalize_count, 1);
    for (path, text, runs) in [
        ("BP/other.txt", "changed", 0),
        ("BP/included.txt", "two", 1),
    ] {
        source
            .write(Utf8Path::new(path), text.as_bytes())
            .await
            .unwrap();
        let stats = host.rebuild(&[path.into()], &pipeline).await.unwrap();
        assert_eq!(stats.stats.profile.unwrap().finalize_count, runs, "{path}");
    }
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/index.txt"))
            .await
            .unwrap(),
        "two"
    );
}

/// A rerun generator keeps the outputs it emits unchanged and rebuilds only
/// the file it changed.
#[tokio::test]
async fn rerun_generators_keep_unchanged_outputs() {
    let generator = |value: u32| {
        format!(
            "import {{ Collection }} from '@salplabs/build'; const c = new Collection(); for (const n of ['a', 'b', 'c']) c.add('BP/items/' + n + '.json', {{ n, v: n === 'b' ? {value} : 0 }}, ['@extend(./base.json)']); export default c;"
        )
    };
    let source = Arc::new(MemFs::with_files([
        (
            "BP/scripts/items.gen.js".to_owned(),
            generator(1).into_bytes(),
        ),
        (
            "BP/items/base.json".to_owned(),
            br#"{"base":true}"#.to_vec(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
          {"name":"generator","include":["**/*.gen.js"]},{"name":"json","include":["**/*.json"]}]}}}"#,
    )
    .unwrap();
    let pipeline = BuiltinPipeline::new();
    let (_, mut host) = salp_project::ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config,
        BuildOptions {
            profile: true,
            no_cache: true,
            ..options()
        },
        &pipeline,
    )
    .await
    .unwrap();
    let read = |name: &'static str| {
        let output = output.clone();
        async move {
            serde_json::from_str::<serde_json::Value>(
                &output
                    .read_to_string(Utf8Path::new(&format!("out/BP/items/{name}.json")))
                    .await
                    .unwrap(),
            )
            .unwrap()
        }
    };
    for value in [2, 3] {
        let path = Utf8Path::new("BP/scripts/items.gen.js");
        source
            .write(path, generator(value).as_bytes())
            .await
            .unwrap();
        let stats = host.rebuild(&[path.into()], &pipeline).await.unwrap();
        // The generator and the one file it changed.
        assert_eq!(stats.stats.profile.unwrap().dirty_count, 2, "{value}");
        for (name, v) in [("a", 0), ("b", value), ("c", 0)] {
            assert_eq!(
                read(name).await,
                serde_json::json!({"base": true, "n": name, "v": v}),
                "{name} after {value}"
            );
        }
    }
}

/// A generator that renames its files on every run: each rebuild matches a
/// fresh build, and stale outputs go away.
#[tokio::test]
async fn generators_renaming_their_files_rebuild_like_fresh_builds() {
    let generator = |round: u32| {
        format!(
            "import {{ Collection }} from '@salplabs/build'; const c = new Collection(); for (let n = 0; n < 3; n++) c.add('BP/items/r{round}-' + n + '.json', {{ n, round: {round} }}, ['@extend(./base.json)']); export default c;"
        )
    };
    let config = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
      {"name":"generator","include":["**/*.gen.js"]},{"name":"json","include":["**/*.json"]}]}}}"#;
    let source = Arc::new(MemFs::with_files([
        (
            "BP/scripts/items.gen.js".to_owned(),
            generator(0).into_bytes(),
        ),
        (
            "BP/items/base.json".to_owned(),
            br#"{"base":true}"#.to_vec(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let (_, mut host) = salp_project::ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &salp_project_config::parse_project_config(config).unwrap(),
        BuildOptions {
            no_cache: true,
            ..options()
        },
        &pipeline,
    )
    .await
    .unwrap();
    for round in 1..6 {
        let path = Utf8Path::new("BP/scripts/items.gen.js");
        source
            .write(path, generator(round).as_bytes())
            .await
            .unwrap();
        host.rebuild(&[path.into()], &pipeline).await.unwrap();
        let fresh = Arc::new(MemFs::new());
        build_project(
            source.clone(),
            fresh.clone(),
            config,
            BuildOptions {
                no_cache: true,
                ..options()
            },
            &pipeline,
        )
        .await
        .unwrap();
        assert_eq!(
            output_tree(&output).await,
            output_tree(&fresh).await,
            "round {round}"
        );
        assert!(output
            .read(Utf8Path::new(&format!("out/BP/items/r{round}-2.json")))
            .await
            .is_ok());
    }
}

/// Enough modules for several threads: each gets its own result, and a build
/// that fails names the first failing file however the threads interleave.
#[tokio::test]
async fn many_modules_transform_in_parallel_like_in_order() {
    let project = |failing: &[usize]| {
        let files = (0..300).map(|index| {
            (
                format!("BP/items/{index:03}.json"),
                format!(
                    "/** @mark @import(../base.json) */\n{{\"index\":{index},\"fail\":{}}}",
                    failing.contains(&index)
                )
                .into_bytes(),
            )
        });
        Arc::new(MemFs::with_files(files.chain([
            ("BP/base.json".to_owned(), b"{\"base\":true}".to_vec()),
            (
                "salp/extensions/mark/manifest.json".to_owned(),
                br#"{"id":"mark","name":"Mark","version":"1.0.0","contributes":{"transformers":[{"name":"mark","path":"mark.js","formats":["json"]}]}}"#.to_vec(),
            ),
            (
                "salp/extensions/mark/mark.js".to_owned(),
                b"export function apply(path, value) { if (value.fail) throw Error('failed ' + path); value.marked = path; return value; }".to_vec(),
            ),
        ])))
    };
    let source = project(&[]);
    let pipeline =
        BuiltinPipeline::with_plugins(PluginRegistry::load(source.as_ref()).await.unwrap());
    let output = Arc::new(MemFs::new());
    build_project(source, output.clone(), CONFIG, options(), &pipeline)
        .await
        .unwrap();
    for index in 0..300 {
        let path = format!("BP/items/{index:03}.json");
        let bytes = output
            .read(Utf8Path::new(&format!("out/{path}")))
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["index"], index);
        assert_eq!(value["marked"], path);
        assert_eq!(value["base"], true);
    }
    for _ in 0..20 {
        let error = build_project(
            project(&[107, 108, 250]),
            Arc::new(MemFs::new()),
            CONFIG,
            options(),
            &pipeline,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("107.json"), "{error}");
    }
}

/// A one-shot build loads and encodes builtin files in parallel, without the
/// session's memoized queries. Both must write the same bytes and record
/// their real fingerprints, or a second build would write them again.
#[tokio::test]
async fn one_shot_and_session_builds_write_the_same_outputs() {
    const CONFIG: &str = r#"{"name":"t","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]},{"name":"lang","include":["**/*.lang"]}]}}}"#;
    let mut files = vec![
        (
            "BP/base.json".to_owned(),
            b"{ \"base\": [1, 2.50] }".to_vec(),
        ),
        ("BP/bom.json".to_owned(), b"\xef\xbb\xbf{ \"bom\": 1 }".to_vec()),
        ("RP/bom.txt".to_owned(), b"\xef\xbb\xbfplain".to_vec()),
        ("RP/crlf.txt".to_owned(), b"a\r\nb\r\n".to_vec()),
        (
            "RP/texts/en_US.lang".to_owned(),
            b"## note\r\na=1\r\nb=2 # x\r\n".to_vec(),
        ),
        ("salp/extensions/mark/manifest.json".to_owned(), br#"{"id":"mark","name":"Mark","version":"1.0.0","contributes":{"transformers":[{"name":"mark","path":"mark.js","formats":["json"]}]}}"#.to_vec()),
        ("salp/extensions/mark/mark.js".to_owned(), b"export function resolve(path, argument) { return argument === 'base' ? 'BP/base.json' : undefined; } export function apply(path, value, args) { value.args = args; return value; }".to_vec()),
    ];
    for index in 0..60 {
        files.push((
            format!("BP/plain/{index}.json"),
            format!("{{ // note\n \"$schema\": \"x\", \"v\": {index}.0 }}").into_bytes(),
        ));
        files.push((
            format!("BP/marked/{index}.json"),
            format!("/** @mark(base) */\n{{\"v\":{index}}}").into_bytes(),
        ));
        files.push((
            format!("RP/textures/{index}.png"),
            vec![0xff, 0, index as u8],
        ));
    }
    let source = Arc::new(MemFs::with_files(files));
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let pipeline =
        BuiltinPipeline::with_plugins(PluginRegistry::load(source.as_ref()).await.unwrap());
    for mode in [BuildMode::Debug, BuildMode::Production] {
        let options = || BuildOptions { mode, ..options() };
        let one_shot = Arc::new(MemFs::new());
        let session = Arc::new(MemFs::new());
        build_project(
            source.clone(),
            one_shot.clone(),
            CONFIG,
            options(),
            &pipeline,
        )
        .await
        .unwrap();
        salp_project::ProjectBuildHost::start(
            source.clone(),
            session.clone(),
            &config,
            options(),
            &pipeline,
        )
        .await
        .unwrap();
        let root = Utf8Path::new("out");
        let paths = one_shot.walk_files(root).await.unwrap();
        assert_eq!(paths, session.walk_files(root).await.unwrap());
        assert!(paths.len() >= 185, "{}", paths.len());
        for path in &paths {
            assert_eq!(
                one_shot.read(path).await.unwrap(),
                session.read(path).await.unwrap(),
                "{path}"
            );
        }
        let again = build_project(
            source.clone(),
            one_shot.clone(),
            CONFIG,
            options(),
            &pipeline,
        )
        .await
        .unwrap();
        assert_eq!(again.files_written, 0);
    }
}

#[tokio::test]
async fn embedded_literals_only_compact_in_production() {
    let json = r#"{"animations":{"animation.demo":{"timeline":{"0":["v.foo = 1 + 2;","/tag  @s   add demo","/say  hello  world","@s keep  me"]}}},"other":"v.x = 2;"}"#;
    let script = r#"player.runCommand("tag  @s   add demo");
        player.playAnimation("test", {stopExpression:"q.life_time > 0"});
        player.runCommand("tag  " + target);
        const logger = {runCommand(s) {console.log(s)}};
        logger.runCommand("custom  spaces");
        player.runCommand("kick  @s Server  maintenance");
        player.other("keep  spaces");"#;
    for (mode, bundle, minify) in [
        (BuildMode::Debug, true, true),
        (BuildMode::Production, true, true),
        (BuildMode::Production, false, true),
        (BuildMode::Production, false, false),
    ] {
        let config = serde_json::json!({
            "name":"demo","packs":{"behaviorPack":"BP","resourcePack":"assets"},
            "salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]},
                {"name":"script","include":["**/*.ts"],"options":{"bundle":bundle,"minify":minify}}]}}
        });
        let source = Arc::new(MemFs::with_files([
            (
                "BP/manifest.json",
                br#"{"modules":[{"type":"script","entry":"scripts/main.js"}]}"#.as_slice(),
            ),
            (
                "assets/animations/a.json",
                br#"{"animations":{"animation.a":{"blend_weight":"q.life_time > 0"}}}"#.as_slice(),
            ),
            ("BP/animations/demo.json", json.as_bytes()),
            ("BP/scripts/main.ts", script.as_bytes()),
        ]));
        let output = Arc::new(MemFs::new());
        build_project(
            source,
            output.clone(),
            &config.to_string(),
            BuildOptions { mode, ..options() },
            &BuiltinPipeline::new(),
        )
        .await
        .unwrap();
        let animation = output
            .read_to_string(Utf8Path::new("out/BP/animations/demo.json"))
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_str(&animation).unwrap();
        let mut expected: serde_json::Value = serde_json::from_str(json).unwrap();
        if mode == BuildMode::Production {
            expected["animations"]["animation.demo"]["timeline"]["0"] = serde_json::json!([
                "v.foo=1+2;",
                "/tag @s add demo",
                "/say hello  world",
                "@s keep  me"
            ]);
        }
        assert_eq!(value, expected);
        let js = output
            .read_to_string(Utf8Path::new("out/BP/scripts/main.js"))
            .await
            .unwrap();
        let client = output
            .read_to_string(Utf8Path::new("out/assets/animations/a.json"))
            .await
            .unwrap();
        assert!(
            client.contains(if mode == BuildMode::Production {
                "q.life_time>0"
            } else {
                "q.life_time > 0"
            }),
            "{client}"
        );
        assert!(
            js.contains("custom  spaces") && js.contains("Server  maintenance"),
            "{js}"
        );
        let compact = mode == BuildMode::Production && minify;
        for text in if compact {
            ["tag @s add demo", "q.life_time>0"]
        } else {
            ["tag  @s   add demo", "q.life_time > 0"]
        } {
            assert!(
                js.contains(text),
                "{mode:?} bundle={bundle} minify={minify} {js}"
            );
        }
        assert!(js.contains("tag  ") && js.contains("keep  spaces"), "{js}");
    }
}

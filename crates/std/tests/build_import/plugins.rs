use super::common::*;

const VIRTUAL_MANIFEST: (&str, &[u8]) = (
    "salp/extensions/virtual/manifest.json",
    br#"{"id":"virtual","name":"virtual","version":"1.0.0","contributes":{"loaders":[{"name":"virtual","path":"./loaders/virtual.js"}]}}"#,
);

#[tokio::test]
async fn plugin_loader_creates_raw_virtual_inputs() {
    let source = Arc::new(MemFs::with_files([
        VIRTUAL_MANIFEST,
        (
            "salp/extensions/virtual/loaders/virtual.js",
            br#"import { createVirtualFile } from '@salplabs/build'; export function load(path, source) {
                createVirtualFile("./generated.json", '{"from":"virtual"}');
                createVirtualFile("BP/assets.bin", new Uint8Array([1, 2, 3]));
                return source;
            }"#
            .as_slice(),
        ),
        ("BP/source.src", b"source".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    build_project(
        source,
        output.clone(),
        r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP" },
            "salp": { "build": { "loaders": [
                { "name": "virtual", "include": ["**/*.src"] },
                { "name": "json", "include": ["**/*.json"] }
            ] } }
        }"#,
        folder_options(BuildMode::Production),
        &pipeline,
    )
    .await
    .unwrap();

    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/generated.json"))
            .await
            .unwrap(),
        r#"{"from":"virtual"}"#
    );
    assert_eq!(
        output
            .read(Utf8Path::new("out/BP/assets.bin"))
            .await
            .unwrap(),
        vec![1, 2, 3]
    );
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/source.src"))
            .await
            .unwrap(),
        "source"
    );
}

#[tokio::test]
async fn plugin_virtual_collision_restores_real_source_incrementally() {
    let source = Arc::new(MemFs::with_files([
        VIRTUAL_MANIFEST,
        (
            "salp/extensions/virtual/loaders/virtual.js",
            br#"import { createVirtualFile } from '@salplabs/build'; export function load(path, source) {
                createVirtualFile("BP/generated.json", '{"virtual":true}');
                return source;
            }"#
            .as_slice(),
        ),
        ("BP/source.src", b"source".as_slice()),
        ("BP/generated.json", br#"{"real":true}"#.as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP" },
            "salp": { "build": { "loaders": [
                { "name": "virtual", "include": ["**/*.src"] },
                { "name": "json", "include": ["**/*.json"] }
            ] } }
        }"#,
    )
    .unwrap();
    let options = memory_options(BuildMode::Production);
    let pipeline = plugin_pipeline(&source).await;
    let (_, mut session) = ProjectSession::start(
        source.clone(),
        output.clone(),
        &config,
        options.clone(),
        &pipeline,
    )
    .await
    .unwrap();
    assert!(output
        .read_to_string(Utf8Path::new("out/BP/generated.json"))
        .await
        .unwrap()
        .contains("virtual"));

    source
        .remove_file(Utf8Path::new("BP/generated.json"))
        .await
        .unwrap();
    session
        .rebuild(&[Utf8PathBuf::from("BP/generated.json")], &pipeline)
        .await
        .unwrap();
    assert!(output
        .read_to_string(Utf8Path::new("out/BP/generated.json"))
        .await
        .unwrap()
        .contains("virtual"));
    source
        .write(Utf8Path::new("BP/generated.json"), br#"{"real":true}"#)
        .await
        .unwrap();
    session
        .rebuild(&[Utf8PathBuf::from("BP/generated.json")], &pipeline)
        .await
        .unwrap();

    source
        .write(
            Utf8Path::new("salp/extensions/virtual/loaders/virtual.js"),
            br#"export function load(path, source) { return source; }"#,
        )
        .await
        .unwrap();
    let updated = plugin_pipeline(&source).await;
    session.rebuild(&[], &updated).await.unwrap();
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/generated.json"))
            .await
            .unwrap(),
        r#"{"real":true}"#
    );
}

#[tokio::test]
async fn plugin_virtual_inputs_process_nested_loaders_and_reject_cycles() {
    let source = Arc::new(MemFs::with_files([
        (
            "salp/extensions/virtual/manifest.json",
            br#"{
              "id": "virtual",
              "name": "virtual",
              "version": "1.0.0",
              "contributes": {
                "loaders": [
                  {
                    "name": "root",
                    "path": "./loaders/root.js"
                  },
                  {
                    "name": "child",
                    "path": "./loaders/child.js"
                  }
                ]
              }
            }"#
            .as_slice(),
        ),
        (
            "salp/extensions/virtual/loaders/root.js",
            br#"import { createVirtualFile } from '@salplabs/build'; export function load(path, source) {
                createVirtualFile("BP/generated.child", "child");
                return source;
            }"#
            .as_slice(),
        ),
        (
            "salp/extensions/virtual/loaders/child.js",
            br#"import { createVirtualFile } from '@salplabs/build'; export function load(path, source) {
                createVirtualFile("BP/generated.json", '{"nested":true}');
                return source;
            }"#
            .as_slice(),
        ),
        ("BP/source.root", b"root".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    build_project(
        source.clone(),
        output.clone(),
        r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP" },
            "salp": { "build": { "loaders": [
                { "name": "root", "include": ["**/*.root"] },
                { "name": "child", "include": ["**/*.child"] },
                { "name": "json", "include": ["**/*.json"] }
            ] } }
        }"#,
        folder_options(BuildMode::Production),
        &pipeline,
    )
    .await
    .unwrap();
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/generated.json"))
            .await
            .unwrap(),
        r#"{"nested":true}"#
    );

    source
        .write(
            Utf8Path::new("salp/extensions/virtual/loaders/root.js"),
            br#"import { createVirtualFile } from '@salplabs/build'; export function load(path, source) {
                createVirtualFile("BP/loop.root", "loop");
                return source;
            }"#,
        )
        .await
        .unwrap();
    let cycle_pipeline = plugin_pipeline(&source).await;
    let error = build_project(
        source,
        Arc::new(MemFs::new()),
        r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP" },
            "salp": { "build": { "loaders": [{ "name": "root", "include": ["**/*.root"] }] } }
        }"#,
        folder_options(BuildMode::Production),
        &cycle_pipeline,
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("virtual file generation cycle"));
}

const VIRTUAL_WRITERS: [(&str, &[u8]); 4] = [
    VIRTUAL_MANIFEST,
    (
        "salp/extensions/virtual/loaders/virtual.js",
        br#"import { createVirtualFile } from '@salplabs/build'; export function load(path, source) {
                const value = path.endsWith("a.src") ? "a" : "b";
                createVirtualFile("BP/result.json", `{\"writer\":\"${value}\"}`);
                return source;
            }"#,
    ),
    ("BP/a.src", b"a"),
    ("BP/b.src", b"b"),
];

#[tokio::test]
async fn plugin_virtual_writers_use_last_writer_wins() {
    let source = Arc::new(MemFs::with_files(VIRTUAL_WRITERS));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    build_project(
        source,
        output.clone(),
        r#"{
            "name":"t",
            "packs":{"behaviorPack":"BP"},
            "salp":{"build":{"loaders":[
                {"name":"virtual","include":["**/*.src"]},
                {"name":"json","include":["**/*.json"]}
            ]}}
        }"#,
        folder_options(BuildMode::Production),
        &pipeline,
    )
    .await
    .unwrap();
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/result.json"))
            .await
            .unwrap(),
        r#"{"writer":"b"}"#
    );
}

#[tokio::test]
async fn plugin_virtual_writers_reload_remaining_producer_incrementally() {
    let source = Arc::new(MemFs::with_files(
        VIRTUAL_WRITERS
            .into_iter()
            .chain([("BP/result.json", br#"{"real":true}"#.as_slice())]),
    ));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{
            "name":"t",
            "packs":{"behaviorPack":"BP"},
            "salp":{"build":{"loaders":[
                {"name":"virtual","include":["**/*.src"]},
                {"name":"json","include":["**/*.json"]}
            ]}}
        }"#,
    )
    .unwrap();
    let options = memory_options(BuildMode::Production);
    let pipeline = plugin_pipeline(&source).await;
    let (_, mut session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/result.json"))
            .await
            .unwrap(),
        r#"{"writer":"b"}"#
    );

    source.remove_file(Utf8Path::new("BP/b.src")).await.unwrap();
    session
        .rebuild(&[Utf8PathBuf::from("BP/b.src")], &pipeline)
        .await
        .unwrap();
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/result.json"))
            .await
            .unwrap(),
        r#"{"writer":"a"}"#
    );

    source.remove_file(Utf8Path::new("BP/a.src")).await.unwrap();
    session
        .rebuild(&[Utf8PathBuf::from("BP/a.src")], &pipeline)
        .await
        .unwrap();
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/result.json"))
            .await
            .unwrap(),
        r#"{"real":true}"#
    );
}

/// A binding's read files are its users' arguments, binary ones included, in a
/// full build and in a rebuild.
#[tokio::test]
async fn full_builds_and_rebuilds_give_readers_the_same_files() {
    let source = Arc::new(MemFs::with_files([
        (
            "salp/extensions/counter/manifest.json",
            br#"{
              "id": "counter",
              "name": "counter",
              "version": "1.0.0",
              "contributes": {
                "loaders": [{ "name": "counted", "path": "./load.js", "format": "json" }],
                "transformers": [
                  {
                    "name": "counter",
                    "path": "./transformers/counter.js",
                    "formats": [
                      "json"
                    ],
                    "contains": [
                      "\"count\""
                    ],
                    "reads": [
                      "**/*.bin"
                    ]
                  }
                ]
              }
            }"#
            .as_slice(),
        ),
        (
            "salp/extensions/counter/transformers/counter.js",
            br#"export function apply(path, content, args) {
                return { ...content, readCount: args.length };
            }"#
            .as_slice(),
        ),
        (
            "salp/extensions/counter/load.js",
            b"import { setTransformers } from '@salplabs/build'; export function load(path, source, options) { setTransformers(options.transformers); return { source }; }".as_slice(),
        ),
        ("BP/b.counted", br#""count""#.as_slice()),
        ("BP/data/a.bin", [0, 255].as_slice()),
        ("BP/a.json", br#"{"count":true}"#.as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    let config = salp_project_config::parse_project_config(
        r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP" },
            "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"], "options": { "transformers": ["@counter"] } }, { "name": "counted", "include": ["**/*.counted"], "options": { "transformers": ["@counter"] } }] } }
        }"#,
    )
    .unwrap();
    let options = BuildOptions {
        mode: BuildMode::Production,
        targets: salp_project_config::TargetPlan::folder("out"),
        no_cache: true,
        ..Default::default()
    };
    let (_, mut session) = ProjectSession::start(
        source.clone(),
        output.clone(),
        &config,
        options.clone(),
        &pipeline,
    )
    .await
    .unwrap();
    let read_counts = async || {
        let count = async |path: &str| {
            let text = output.read_to_string(Utf8Path::new(path)).await.unwrap();
            let json: serde_json::Value = serde_json::from_str(&text).unwrap();
            json["readCount"].as_u64().unwrap()
        };
        (
            count("out/BP/a.json").await,
            count("out/BP/b.counted").await,
        )
    };
    // One reader is JSON, which a query loads, and one a plugin's own format.
    assert_eq!(read_counts().await, (1, 1));
    let outside = Utf8Path::new("elsewhere/c.bin");
    for (path, bytes, expected) in [
        ("BP/data/b.bin", Some([0, 255].as_slice()), 2),
        ("BP/data/a.bin", Some(b"text"), 2),
        ("BP/a.json", Some(br#"{"count":2}"#), 2),
        ("BP/b.counted", Some(b"\"count\" again"), 2),
        ("BP/data/b.bin", None, 1),
    ] {
        let path = Utf8Path::new(path);
        match bytes {
            Some(bytes) => source.write(path, bytes).await.unwrap(),
            None => source.remove_file(path).await.unwrap(),
        }
        // Nor does a file outside the packs join them.
        source.write(outside, bytes.unwrap_or(b"x")).await.unwrap();
        session
            .apply_changes(&[
                ProjectChange::Upsert(path.to_path_buf()),
                ProjectChange::Upsert(outside.to_path_buf()),
            ])
            .await
            .unwrap();
        session.build(&pipeline).await.unwrap();
        assert_eq!(read_counts().await, (expected, expected), "{path}");
        // `salp build` loads its files on a path of its own.
        let fresh = Arc::new(MemFs::new());
        salp_project::build_with_config(
            source.clone(),
            fresh.clone(),
            &config,
            options.clone(),
            &pipeline,
        )
        .await
        .unwrap();
        for file in ["out/BP/a.json", "out/BP/b.counted"] {
            let file = Utf8Path::new(file);
            assert_eq!(
                fresh.read(file).await.unwrap(),
                output.read(file).await.unwrap(),
                "{file} after {path}"
            );
        }
    }
}

const SHOUT: &[(&str, &[u8])] = &[
    (
        "salp/extensions/text/manifest.json",
        br#"{"id":"text","name":"text","version":"1.0.0","contributes":{
          "loaders":[{"name":"text","path":"./load.js","format":"plainText"}],
          "transformers":[{"name":"shout","path":"./shout.js","formats":["plainText"],"contains":["!"]}]
        }}"#,
    ),
    (
        "salp/extensions/text/load.js",
        b"import { setTransformers } from '@salplabs/build'; export function load(path, source, options) { setTransformers(options.transformers ?? []); return { text: source }; }",
    ),
    (
        "salp/extensions/text/shout.js",
        b"export function apply(path, content) { return { text: content.text.toUpperCase() }; }",
    ),
];

async fn build_shout(config: &str, files: &[(&str, &[u8])]) -> Result<Arc<MemFs>, String> {
    let source = Arc::new(MemFs::with_files(
        SHOUT
            .iter()
            .chain(files)
            .map(|(path, bytes)| (*path, *bytes)),
    ));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    let options = BuildOptions {
        mode: BuildMode::Production,
        targets: salp_project_config::TargetPlan::folder("out"),
        no_cache: true,
        ..Default::default()
    };
    build_project(source, output.clone(), config, options, &pipeline)
        .await
        .map_err(|error| error.to_string())?;
    Ok(output)
}

async fn text_of(output: &MemFs, path: &str) -> serde_json::Value {
    let text = output.read_to_string(Utf8Path::new(path)).await.unwrap();
    serde_json::from_str::<serde_json::Value>(&text).unwrap()["text"].clone()
}

/// `formats` only says what a transformer accepts: it runs where a loader
/// asks for it, and its `contains` still skips files without its marker.
#[tokio::test]
async fn transformers_run_where_their_loader_asks_for_them() {
    let files: &[(&str, &[u8])] = &[("BP/a.text", b"hi!"), ("BP/b.text", b"quiet")];
    let unrequested = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
        {"name":"text","include":["**/*.text"]}]}}}"#;
    let output = build_shout(unrequested, files).await.unwrap();
    assert_eq!(text_of(&output, "out/BP/a.text").await, "hi!");

    let requested = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
        {"name":"text","include":["**/*.text"],"options":{"transformers":["@shout"]}}]}}}"#;
    let output = build_shout(requested, files).await.unwrap();
    assert_eq!(text_of(&output, "out/BP/a.text").await, "HI!");
    assert_eq!(text_of(&output, "out/BP/b.text").await, "quiet");
}

#[tokio::test]
async fn a_transformer_requested_for_another_format_fails_the_build() {
    let by_loader = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
        {"name":"json","include":["**/*.json"],"options":{"transformers":["@shout"]}}]}}}"#;
    let error = build_shout(by_loader, &[("BP/a.json", b"{\"text\":\"hi!\"}")])
        .await
        .unwrap_err();
    assert!(
        error.contains("`@shout` accepts `plainText`, not `json`"),
        "{error}"
    );

    let by_file = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
        {"name":"json","include":["**/*.json"]}]}}}"#;
    let error = build_shout(
        by_file,
        &[("BP/a.json", b"/** @shout */\n{\"text\":\"hi!\"}")],
    )
    .await
    .unwrap_err();
    assert!(error.contains("BP/a.json"), "{error}");
    assert!(error.contains("not `json`"), "{error}");
}

/// A transformer in Rust: the `.wasm` file is its manifest `path`, and it runs
/// where a loader or statement asks for it, like a JavaScript transformer.
#[tokio::test]
async fn rust_transformers_run_from_their_wasm_guest() {
    let Some(guest) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let build = |file: &'static [u8]| async move {
        let source = Arc::new(MemFs::with_files([
            (
                "salp/extensions/shout/manifest.json",
                br#"{"id":"shout","name":"shout","version":"1.0.0","contributes":{
                  "transformers":[{"name":"shout","path":"shout.wasm","formats":["json"]}]}}"#
                    .as_slice(),
            ),
            ("salp/extensions/shout/shout.wasm", guest),
            ("BP/a.json", file),
        ]));
        let output = Arc::new(MemFs::new());
        let pipeline = plugin_pipeline(&source).await;
        let config = r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
            {"name":"json","include":["**/*.json"],"options":{"transformers":["@shout"]}}]}}}"#;
        let options = BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            no_cache: true,
            ..Default::default()
        };
        build_project(source, output.clone(), config, options, &pipeline)
            .await
            .map_err(|error| error.to_string())?;
        let text = output
            .read_to_string(Utf8Path::new("out/BP/a.json"))
            .await
            .unwrap();
        Ok::<_, String>(serde_json::from_str::<serde_json::Value>(&text).unwrap())
    };
    assert_eq!(
        build(br#"{"a":1}"#).await.unwrap(),
        serde_json::json!({"shouted": {"a": 1}, "path": "BP/a.json"})
    );
    let error = build(b"/** @shout(fail) */\n{}").await.unwrap_err();
    assert!(error.contains("BP/a.json: asked to fail"), "{error}");
}

/// A loader in Rust gets its options and applies the transformers they list.
#[tokio::test]
async fn rust_loaders_run_from_their_wasm_guest_with_their_options() {
    let Some(guest) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let build = |options: &'static str| async move {
        let source = Arc::new(MemFs::with_files([
            (
                "salp/extensions/shout/manifest.json",
                br#"{"id":"shout","name":"shout","version":"1.0.0","contributes":{
                  "loaders":[{"name":"lines","path":"shout.wasm"}],
                  "transformers":[{"name":"shout","path":"shout.wasm","formats":["lines"]}]}}"#
                    .as_slice(),
            ),
            ("salp/extensions/shout/shout.wasm", guest),
            ("BP/notes.txt", b"one\ntwo\n".as_slice()),
        ]));
        let output = Arc::new(MemFs::new());
        let pipeline = plugin_pipeline(&source).await;
        let config = format!(
            r#"{{"name":"t","packs":{{"behaviorPack":"BP"}},"salp":{{"build":{{"loaders":[
            {{"name":"lines","include":["**/*.txt"],"options":{options}}}]}}}}}}"#
        );
        let options = BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            no_cache: true,
            ..Default::default()
        };
        build_project(source, output.clone(), &config, options, &pipeline)
            .await
            .unwrap();
        let text = output
            .read_to_string(Utf8Path::new("out/BP/notes.json"))
            .await
            .unwrap();
        serde_json::from_str::<serde_json::Value>(&text).unwrap()
    };
    assert_eq!(build("{}").await, serde_json::json!({"lines": 2}));
    assert_eq!(
        build(r#"{"transformers":["@shout"]}"#).await,
        serde_json::json!({"shouted": {"lines": 2}, "path": "BP/notes.txt"})
    );
}

#[tokio::test]
async fn wasm_transformer_reads_and_owns_only_its_resolved_dependency_effects() {
    wasm_dependency_effects(true).await;
}

/// Restoring a pruned output must write it again when the cache remembers it.
#[tokio::test]
async fn wasm_dependency_effects_hold_with_the_build_cache() {
    wasm_dependency_effects(false).await;
}

async fn wasm_dependency_effects(no_cache: bool) {
    let Some(guest) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let source = Arc::new(MemFs::with_files([
        ("salp/extensions/shout/manifest.json", br#"{"id":"shout","name":"Shout","version":"1","contributes":{"transformers":[{"name":"shout","path":"shout.wasm","formats":["json"]}]}}"#.as_slice()),
        ("salp/extensions/shout/shout.wasm", guest),
        ("BP/base.json", b"{// comment\n\"base\":1}".as_slice()),
        ("BP/outside.json", b"{}".as_slice()),
        ("BP/one.json", b"/** @shout(./base.json) */\n{}".as_slice()),
        ("BP/two.json", b"/** @shout(./base.json) */\n{}".as_slice()),
        ("BP/hidden.json", b"/** @shout<mode=omitSelf> */\n{}".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    let config = salp_project_config::parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#).unwrap();
    let (_, mut session) = salp_project::ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config,
        BuildOptions {
            targets: salp_project_config::TargetPlan::folder("out"),
            no_cache,
            ..Default::default()
        },
        &pipeline,
    )
    .await
    .unwrap();
    let base = Utf8Path::new("out/BP/base.json");
    assert!(!output.exists(base).await.unwrap());
    assert!(!output
        .exists(Utf8Path::new("out/BP/hidden.json"))
        .await
        .unwrap());
    let value = |text: &str| serde_json::from_str::<serde_json::Value>(text).unwrap();
    assert_eq!(
        value(
            &output
                .read_to_string(Utf8Path::new("out/BP/one.json"))
                .await
                .unwrap()
        ),
        serde_json::json!({"base": 1})
    );

    source
        .write(Utf8Path::new("BP/one.json"), b"{}")
        .await
        .unwrap();
    session
        .rebuild(&["BP/one.json".into()], &pipeline)
        .await
        .unwrap();
    assert!(!output.exists(base).await.unwrap());

    source
        .write(Utf8Path::new("BP/base.json"), br#"{"base":2}"#)
        .await
        .unwrap();
    session
        .rebuild(&["BP/base.json".into()], &pipeline)
        .await
        .unwrap();
    assert!(!output.exists(base).await.unwrap());
    assert_eq!(
        value(
            &output
                .read_to_string(Utf8Path::new("out/BP/two.json"))
                .await
                .unwrap()
        ),
        serde_json::json!({"base": 2})
    );

    source
        .write(
            Utf8Path::new("BP/two.json"),
            b"/** @shout<mode=badOmit> */\n{}",
        )
        .await
        .unwrap();
    let error = session
        .rebuild(&["BP/two.json".into()], &pipeline)
        .await
        .unwrap_err();
    assert!(
        error.to_string().contains("cannot omit undeclared"),
        "{error}"
    );
    assert!(!output.exists(base).await.unwrap());

    source
        .remove_file(Utf8Path::new("BP/two.json"))
        .await
        .unwrap();
    session
        .rebuild(&["BP/two.json".into()], &pipeline)
        .await
        .unwrap();
    assert!(output.exists(base).await.unwrap());
    assert!(output
        .exists(Utf8Path::new("out/BP/outside.json"))
        .await
        .unwrap());
}

#[tokio::test]
async fn wasm_loader_can_copy_bytes_omit_sources_and_generate_files() {
    let Some(guest) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let source = Arc::new(MemFs::with_files([
        ("salp/extensions/shout/manifest.json", br#"{"id":"shout","name":"Shout","version":"1","contributes":{"loaders":[{"name":"lines","path":"shout.wasm","encode":true}]}}"#.as_slice()),
        ("salp/extensions/shout/shout.wasm", guest),
        ("BP/data/raw.copy", &[0, 255, 128][..]),
        ("BP/data/notes.source", b"generate\ntwo".as_slice()),
        ("BP/from-generated.json", b"/** @import(./data/generated.json) */\n{}".as_slice()),
        ("BP/from-notes.json", b"/** @import(./data/notes.source) */\n{}".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    let config = salp_project_config::parse_project_config(
        r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
        {"name":"json","include":["**/*.json"]},
        {"name":"lines","include":["**/*.copy","**/*.source"]}
    ]}}}"#,
    )
    .unwrap();
    let (_, mut session) = salp_project::ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config,
        BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            no_cache: true,
            ..Default::default()
        },
        &pipeline,
    )
    .await
    .unwrap();
    let generated = Utf8Path::new("out/BP/data/generated.json");
    let blob = Utf8Path::new("out/BP/data/generated.bin");
    assert_eq!(
        output
            .read(Utf8Path::new("out/BP/data/raw.copy"))
            .await
            .unwrap(),
        [0, 255, 128]
    );
    assert!(!output
        .exists(Utf8Path::new("out/BP/data/notes.source.json"))
        .await
        .unwrap());
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/from-notes.json"))
            .await
            .unwrap()
            .trim(),
        r#"{"lines":2}"#
    );
    assert_eq!(
        output.read_to_string(generated).await.unwrap().trim(),
        r#"{"generated":true}"#
    );
    assert_eq!(output.read(blob).await.unwrap(), [0, 255, 128]);
    let importer = Utf8Path::new("out/BP/from-generated.json");
    assert_eq!(
        output.read_to_string(importer).await.unwrap().trim(),
        r#"{"generated":true}"#
    );

    source
        .write(Utf8Path::new("BP/data/notes.source"), b"keep")
        .await
        .unwrap();
    session
        .rebuild(&["BP/data/notes.source".into()], &pipeline)
        .await
        .unwrap();
    assert!(!output.exists(generated).await.unwrap());
    assert!(!output.exists(blob).await.unwrap());
    assert_eq!(output.read_to_string(importer).await.unwrap().trim(), "{}");
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/from-notes.json"))
            .await
            .unwrap()
            .trim(),
        r#"{"lines":1}"#
    );

    source
        .write(Utf8Path::new("BP/data/notes.source"), b"generate again")
        .await
        .unwrap();
    session
        .rebuild(&["BP/data/notes.source".into()], &pipeline)
        .await
        .unwrap();
    assert_eq!(
        output.read_to_string(importer).await.unwrap().trim(),
        r#"{"generated":true}"#
    );
}

#[tokio::test]
async fn wasm_loader_encodes_transformed_content_and_preserves_output_on_error() {
    let Some(guest) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let source = Arc::new(MemFs::with_files([
        (
            "salp/extensions/shout/manifest.json",
            br#"{"id":"shout","name":"Shout","version":"1","contributes":{
            "loaders":[{"name":"lines","path":"shout.wasm","encode":true}],
            "transformers":[{"name":"shout","path":"shout.wasm","formats":["lines"]}]
        }}"#
            .as_slice(),
        ),
        ("salp/extensions/shout/shout.wasm", guest),
        ("BP/notes.encoded", b"one\ntwo".as_slice()),
        ("BP/default.txt", b"one".as_slice()),
    ]));
    let pipeline = plugin_pipeline(&source).await;
    let config = salp_project_config::parse_project_config(
        r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
        {"name":"lines","include":["**/*.encoded"],"options":{"transformers":["@shout"]}},
        {"name":"lines","include":["**/*.txt"]}
    ]}}}"#,
    )
    .unwrap();
    let encoded_path = Utf8Path::new("out/BP/notes.packbin");
    let path = Utf8Path::new("BP/notes.encoded");
    for (mode, mode_byte) in [(BuildMode::Debug, 1), (BuildMode::Production, 2)] {
        let output = Arc::new(MemFs::new());
        let (_, mut session) = salp_project::ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            BuildOptions {
                mode,
                targets: salp_project_config::TargetPlan::folder("out"),
                no_cache: true,
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        let before = output.read(encoded_path).await.unwrap();
        assert_eq!(&before[..2], &[0xff, mode_byte]);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&before[2..]).unwrap(),
            serde_json::json!({"shouted":{"lines":2},"path":"BP/notes.encoded"})
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(
                &output
                    .read(Utf8Path::new("out/BP/default.json"))
                    .await
                    .unwrap()
            )
            .unwrap(),
            serde_json::json!({"lines":1})
        );

        source.write(path, b"one\ntwo\nthree").await.unwrap();
        let err = session
            .rebuild(&[path.into()], &pipeline)
            .await
            .unwrap_err();
        assert!(
            err.to_string()
                .contains("BP/notes.packbin: encoder `lines`: fixture rejected three lines"),
            "{err}"
        );
        assert_eq!(output.read(encoded_path).await.unwrap(), before);
        source.write(path, b"one\ntwo").await.unwrap();
    }
}

#[tokio::test]
async fn js_and_wasm_hooks_match_for_content_effects_resolution_and_encoding() {
    let Some(guest) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let script = include_bytes!("fixtures/hook-parity.js");
    let config = salp_project_config::parse_project_config(
        r#"{"name":"parity","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
            {"name":"parity","include":["**/*.stage"]}
        ]}}}"#,
    )
    .unwrap();

    for (hook_path, hook, encode) in [
        ("hook.js", script.as_slice(), false),
        ("hook.wasm", guest, true),
    ] {
        let manifest = format!(
            r#"{{"id":"parity","name":"Parity","version":"1","contributes":{{
                "loaders":[{{"name":"parity","path":"{hook_path}","encode":{encode}}}],
                "transformers":[{{"name":"mix","path":"{hook_path}","formats":["parity"]}}]
            }}}}"#,
        );
        let hook_file = format!("salp/extensions/parity/{hook_path}");
        let source = Arc::new(MemFs::with_files([
            ("salp/extensions/parity/manifest.json", manifest.as_bytes()),
            (hook_file.as_str(), hook),
            ("BP/input.txt", b"one".as_slice()),
            ("BP/plain.stage", b"text:".as_slice()),
            ("BP/encoded.stage", &[0, 128, 255][..]),
            ("BP/hidden.stage", &[0xff, 0][..]),
            ("BP/undeclared.txt", b"keep".as_slice()),
        ]));
        let pipeline = plugin_pipeline(&source).await;
        let output = Arc::new(MemFs::new());
        let (_, mut session) = salp_project::ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            BuildOptions {
                mode: BuildMode::Debug,
                targets: salp_project_config::TargetPlan::folder("out"),
                no_cache: true,
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        let plain = Utf8Path::new("out/BP/plain.stage");
        let encoded = Utf8Path::new("out/BP/encoded.stage");
        let hidden = Utf8Path::new("out/BP/hidden.stage");
        let dependency = Utf8Path::new("out/BP/input.txt");
        assert_eq!(
            output.read(plain).await.unwrap(),
            b"text:one",
            "{hook_path}"
        );
        assert_eq!(
            output.read(encoded).await.unwrap(),
            [255, 1, 0, 128, 255, b'o', b'n', b'e'],
            "{hook_path}"
        );
        assert!(!output.exists(hidden).await.unwrap(), "{hook_path}");
        assert!(!output.exists(dependency).await.unwrap(), "{hook_path}");

        let release_output = Arc::new(MemFs::new());
        salp_project::ProjectBuildHost::start(
            source.clone(),
            release_output.clone(),
            &config,
            BuildOptions {
                mode: BuildMode::Production,
                targets: salp_project_config::TargetPlan::folder("out"),
                no_cache: true,
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        assert_eq!(
            release_output.read(encoded).await.unwrap(),
            [255, 2, 0, 128, 255, b'o', b'n', b'e'],
            "{hook_path}"
        );

        source
            .write(Utf8Path::new("BP/input.txt"), b"two")
            .await
            .unwrap();
        session
            .rebuild(&["BP/input.txt".into()], &pipeline)
            .await
            .unwrap();
        assert_eq!(
            output.read(plain).await.unwrap(),
            b"text:two",
            "{hook_path}"
        );
        assert_eq!(
            output.read(encoded).await.unwrap(),
            [255, 1, 0, 128, 255, b't', b'w', b'o'],
            "{hook_path}"
        );
        assert!(!output.exists(dependency).await.unwrap(), "{hook_path}");

        source
            .write(Utf8Path::new("BP/plain.stage"), b"bad omit")
            .await
            .unwrap();
        let error = session
            .rebuild(&["BP/plain.stage".into()], &pipeline)
            .await
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("cannot omit undeclared dependency `BP/undeclared.txt`"),
            "{hook_path}: {error}"
        );
        assert_eq!(
            output.read(plain).await.unwrap(),
            b"text:two",
            "{hook_path}"
        );
        assert_eq!(
            output
                .read(Utf8Path::new("out/BP/undeclared.txt"))
                .await
                .unwrap(),
            b"keep",
            "{hook_path}"
        );
    }
}

#[tokio::test]
async fn transformer_schemas_validate_both_runtimes_and_index_only_file_arguments() {
    let Some(guest) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let script = br#"import { dependency } from '@salplabs/build';
        export function apply(path, content, args, options, inputs) {
            if (inputs.length !== 1 || typeof args[1] !== 'number' || typeof args[2] !== 'string')
                throw new Error('expected typed arguments and one file input');
            return { args, options, base: dependency(inputs[0]) };
        }"#;
    let config = salp_project_config::parse_project_config(
        r#"{"name":"typed","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
    ).unwrap();
    for (name, bytes) in [("typed.js", script.as_slice()), ("typed.wasm", guest)] {
        let manifest = serde_json::json!({
            "id": "typed", "name": "Typed", "version": "1", "contributes": {
               "transformers": [{
                  "name": "typed", "path": name, "formats": ["json"],
                  "argumentsSchema": { "type": "array", "minItems": 3, "additionalItems": false, "items": [
                     { "type": "string", "x-salp-reference": { "path": { "base": "document", "extensions": [".json"] } } },
                     { "type": "integer", "minimum": 1 }, { "type": "string" }
                  ] },
                  "optionsSchema": { "type": "object", "additionalProperties": false,
                    "properties": { "mode": { "enum": ["merge", "replace"] } } }
               }]
            }
        }).to_string();
        let hook = format!("salp/extensions/typed/{name}");
        let source = Arc::new(MemFs::with_files([
            ("salp/extensions/typed/manifest.json", manifest.as_bytes()),
            (hook.as_str(), bytes),
            ("BP/base.json", br#"{"value":1}"#.as_slice()),
            (
                "BP/use.json",
                br#"/* @typed<mode=merge>(./base.json, 3, ./use.json) */ {}"#.as_slice(),
            ),
        ]));
        let pipeline = plugin_pipeline(&source).await;
        let output = Arc::new(MemFs::new());
        let (_, mut session) = salp_project::ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            BuildOptions {
                targets: salp_project_config::TargetPlan::folder("out"),
                no_cache: true,
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        let built = Utf8Path::new("out/BP/use.json");
        let value = |value| {
            serde_json::json!({
                "args": ["BP/base.json", 3, "./use.json"], "options": {"mode":"merge"}, "base": {"value":value}
            })
        };
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&output.read(built).await.unwrap())
                .unwrap(),
            value(1)
        );
        source
            .write(Utf8Path::new("BP/base.json"), br#"{"value":2}"#)
            .await
            .unwrap();
        session
            .rebuild(&["BP/base.json".into()], &pipeline)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&output.read(built).await.unwrap())
                .unwrap(),
            value(2)
        );
        for (directive, expected) in [
            (
                "@typed<mode=merge>(./base.json, red, ./use.json)",
                "arguments/1",
            ),
            (
                "@typed<mode=bad>(./base.json, 3, ./use.json)",
                "options/mode",
            ),
            (
                "@typed<mode=merge>(./missing.json, 3, ./use.json)",
                "input `BP/missing.json` does not exist",
            ),
        ] {
            source
                .write(
                    Utf8Path::new("BP/use.json"),
                    format!("/* {directive} */ {{}}").as_bytes(),
                )
                .await
                .unwrap();
            let error = session
                .rebuild(&["BP/use.json".into()], &pipeline)
                .await
                .expect_err(&format!("{name}: {directive}"))
                .to_string();
            assert!(error.contains(expected), "{name}: {error}");
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&output.read(built).await.unwrap())
                    .unwrap(),
                value(2)
            );
        }
    }
}

#[tokio::test]
async fn schema_backed_transformers_keep_their_reads_and_file_slots() {
    let script = br#"import { dependency } from '@salplabs/build';
        export function apply(path, content, args, options, inputs) {
            return { args, inputs, read: inputs.map(input => dependency(input) ?? null) };
        }"#;
    let manifest = serde_json::json!({
        "id": "typed", "name": "Typed", "version": "1", "contributes": {
           "transformers": [
              {
                 "name": "gen", "path": "gen.js", "formats": ["json"],
                 "reads": ["**/*.item.json"],
                 "argumentsSchema": { "type": "array", "items": [{ "type": "integer" }] }
              },
              {
                 "name": "pick", "path": "gen.js", "formats": ["json"],
                 "argumentsSchema": { "type": "array", "items": [
                    { "type": "string", "x-salp-reference": { "path": { "base": "document" } } }
                 ] }
              }
           ]
        }
    })
    .to_string();
    let config = salp_project_config::parse_project_config(
        r#"{"name":"typed","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
    )
    .unwrap();
    let source = Arc::new(MemFs::with_files([
        ("salp/extensions/typed/manifest.json", manifest.as_bytes()),
        ("salp/extensions/typed/gen.js", script.as_slice()),
        ("BP/a.item.json", br#"{"n":1}"#.as_slice()),
        ("BP/with_args.json", br#"/* @gen(3) */ {}"#.as_slice()),
        ("BP/no_args.json", br#"/* @gen */ {}"#.as_slice()),
        (
            "BP/pick.json",
            br#"/* @pick(./a.item.json) */ {}"#.as_slice(),
        ),
    ]));
    let pipeline = plugin_pipeline(&source).await;
    let output = Arc::new(MemFs::new());
    salp_project::ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config,
        BuildOptions {
            targets: salp_project_config::TargetPlan::folder("out"),
            no_cache: true,
            ..Default::default()
        },
        &pipeline,
    )
    .await
    .unwrap();
    let built = |path: &str| {
        let output = output.clone();
        let path = format!("out/BP/{path}");
        async move {
            serde_json::from_slice::<serde_json::Value>(
                &output.read(Utf8Path::new(&path)).await.unwrap(),
            )
            .unwrap()
        }
    };
    // Non-file arguments leave the files the transformer reads in place.
    for (path, args) in [
        ("with_args.json", serde_json::json!([3])),
        ("no_args.json", serde_json::json!([])),
    ] {
        assert_eq!(
            built(path).await,
            serde_json::json!({ "args": args, "inputs": ["BP/a.item.json"], "read": [{"n":1}] }),
            "{path}"
        );
    }
    let pick = built("pick.json").await;
    assert_eq!(
        pick,
        serde_json::json!({
            "args": ["BP/a.item.json"], "inputs": ["BP/a.item.json"], "read": [{"n":1}]
        })
    );
}

#[tokio::test]
async fn incremental_rebuilds_resolve_transformer_arguments_once() {
    let source = Arc::new(MemFs::with_files([
        (
            "salp/extensions/mix/manifest.json",
            br#"{"id":"mix","name":"mix","version":"1","contributes":{
              "transformers":[{"name":"mix","path":"mix.js","formats":["json"]}]}}"#
                .as_slice(),
        ),
        (
            "salp/extensions/mix/mix.js",
            br#"export function resolve(path, argument) { return argument + '.json'; }
            export function apply(path, content, args) { return { ...content, args }; }"#
                .as_slice(),
        ),
        ("BP/base.json", br#"{}"#.as_slice()),
        ("BP/a.json", br#"/* @mix(./base) */ {"v":1}"#.as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    let config = salp_project_config::parse_project_config(
        r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
    )
    .unwrap();
    let options = BuildOptions {
        targets: salp_project_config::TargetPlan::folder("out"),
        no_cache: true,
        ..Default::default()
    };
    let (_, mut session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();
    let built = || async {
        serde_json::from_str::<serde_json::Value>(
            &output
                .read_to_string(Utf8Path::new("out/BP/a.json"))
                .await
                .unwrap(),
        )
        .unwrap()
    };
    assert_eq!(
        built().await,
        serde_json::json!({"v":1,"args":["BP/base.json"]})
    );
    source
        .write(Utf8Path::new("BP/a.json"), br#"/* @mix(./base) */ {"v":2}"#)
        .await
        .unwrap();
    session
        .rebuild(&[Utf8PathBuf::from("BP/a.json")], &pipeline)
        .await
        .unwrap();
    assert_eq!(
        built().await,
        serde_json::json!({"v":2,"args":["BP/base.json"]})
    );
}

#[tokio::test]
async fn a_wasm_transformer_the_guest_does_not_export_fails_to_load() {
    let Some(guest) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let source = MemFs::with_files([
        (
            "salp/extensions/shout/manifest.json",
            br#"{"id":"shout","name":"shout","version":"1.0.0","contributes":{
              "transformers":[{"name":"shuot","path":"shout.wasm","formats":["json"]}]}}"#
                .as_slice(),
        ),
        ("salp/extensions/shout/shout.wasm", guest),
    ]);
    let error = PluginRegistry::load(&source)
        .await
        .err()
        .unwrap()
        .to_string();
    assert!(
        error.contains("does not export transformer `shuot`"),
        "{error}"
    );
}

/// The JSON loader's `options.transformers` reach authored and generated
/// files alike, in development builds too, where JSON without transformers
/// would pass through.
#[tokio::test]
async fn generated_json_gets_the_json_loaders_transformers() {
    for mode in [BuildMode::Debug, BuildMode::Production] {
        let source = Arc::new(MemFs::with_files([
            (
                "salp/extensions/gen/manifest.json",
                br#"{"id":"gen","name":"gen","version":"1","contributes":{
                  "loaders":[{"name":"gen","path":"gen.js"}],
                  "transformers":[{"name":"stamp","path":"stamp.js","formats":["json"]}]}}"#
                    .as_slice(),
            ),
            (
                "salp/extensions/gen/gen.js",
                br#"import { createVirtualFile } from '@salplabs/build';
                export function load(path, source) {
                    createVirtualFile('./made.json', '{"v":1}');
                    return source;
                }"#
                .as_slice(),
            ),
            (
                "salp/extensions/gen/stamp.js",
                br#"export function apply(path, content) { return { ...content, stamped: true }; }"#
                    .as_slice(),
            ),
            ("BP/seed.gen", b"seed".as_slice()),
            ("BP/authored.json", br#"{"v":2}"#.as_slice()),
        ]));
        let output = Arc::new(MemFs::new());
        let pipeline = plugin_pipeline(&source).await;
        let config = salp_project_config::parse_project_config(
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
                {"name":"gen","include":["**/*.gen"]},
                {"name":"json","include":["**/*.json"],"options":{"transformers":["@stamp"]}}]}}}"#,
        )
        .unwrap();
        salp_project::ProjectBuildHost::start(
            source,
            output.clone(),
            &config,
            BuildOptions {
                mode,
                targets: salp_project_config::TargetPlan::folder("out"),
                no_cache: true,
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        for (path, expected) in [
            (
                "out/BP/made.json",
                serde_json::json!({"v":1,"stamped":true}),
            ),
            (
                "out/BP/authored.json",
                serde_json::json!({"v":2,"stamped":true}),
            ),
        ] {
            let built: serde_json::Value =
                serde_json::from_slice(&output.read(Utf8Path::new(path)).await.unwrap()).unwrap();
            assert_eq!(built, expected, "mode={mode:?}, path={path}");
        }
    }
}

#[tokio::test]
async fn a_failing_lint_rule_keeps_the_other_rules_findings() {
    let source = MemFs::with_files([
        (
            "salp/extensions/rules/manifest.json",
            br#"{"id":"rules","name":"rules","version":"1","contributes":{"rules":[
              {"name":"todo","path":"todo.js"},{"name":"broken","path":"broken.js"}]}}"#
                .as_slice(),
        ),
        (
            "salp/extensions/rules/todo.js",
            br#"export function check(path, source) { return source.includes('TODO') ? 'found a TODO' : ''; }"#
                .as_slice(),
        ),
        (
            "salp/extensions/rules/broken.js",
            br#"export function check() { throw new Error('boom'); }"#.as_slice(),
        ),
    ]);
    let registry = PluginRegistry::load(&source).await.unwrap();
    let findings = registry.lint("BP/a.json", "TODO").unwrap();
    let rules = findings
        .iter()
        .map(|finding| finding.rule_id.as_str())
        .collect::<Vec<_>>();
    assert!(rules.iter().any(|rule| rule.ends_with("todo")), "{rules:?}");
    assert!(rules.contains(&"std/plugin/error"), "{rules:?}");
}

/// The manifest of an extension whose `gem` loader reads `include`.
fn gem_manifest(include: &str) -> String {
    format!(
        r#"{{"id":"gems","name":"Gems","version":"1.0.0","contributes":{{"loaders":[{{"name":"gem","path":"gem.js"{include}}}]}}}}"#
    )
}

const GEM_MANIFEST: &str = "salp/extensions/gems/manifest.json";

fn gem_project(include: &str) -> Arc<MemFs> {
    Arc::new(MemFs::with_files([
        (GEM_MANIFEST, gem_manifest(include).as_bytes()),
        (
            "salp/extensions/gems/gem.js",
            b"export function load(path, source) { return { gem: JSON.parse(source).id }; }",
        ),
        ("BP/a.gem.json", br#"{"id":"a"}"#),
        ("BP/b.stone.json", br#"{"id":"b"}"#),
    ]))
}

const GEM_CONFIG: &str =
    r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json","gem"]}}}"#;

#[tokio::test]
async fn a_manifest_says_which_files_its_loaders_read() {
    let source = gem_project(r#","include":["**/*.gem.json"]"#);
    let output = Arc::new(MemFs::new());
    let options = BuildOptions {
        targets: salp_project_config::TargetPlan::folder("out"),
        // Taking files from the `json` loader is no conflict.
        strict: true,
        ..BuildOptions::default()
    };
    let config = salp_project_config::parse_project_config(GEM_CONFIG).unwrap();
    let mut session = ProjectSession::open(source.clone(), output.clone(), &config, options)
        .await
        .unwrap();
    session
        .build(&plugin_pipeline(&source).await)
        .await
        .unwrap();
    let gem = serde_json::json!({ "gem": "a" });
    assert_eq!(json_of(&output, "out/BP/a.gem.json").await, gem);
    let stone = serde_json::json!({ "id": "b" });
    assert_eq!(json_of(&output, "out/BP/b.stone.json").await, stone);

    // Editing the manifest moves files between loaders in the same session.
    let manifest = gem_manifest(r#","include":["**/*.stone.json"]"#);
    let path = Utf8Path::new(GEM_MANIFEST);
    source.write_string(path, &manifest).await.unwrap();
    session
        .rebuild(&[], &plugin_pipeline(&source).await)
        .await
        .unwrap();
    let gem = serde_json::json!({ "id": "a" });
    assert_eq!(json_of(&output, "out/BP/a.gem.json").await, gem);
    let stone = serde_json::json!({ "gem": "b" });
    assert_eq!(json_of(&output, "out/BP/b.stone.json").await, stone);
}

#[tokio::test]
async fn a_loader_without_files_needs_an_include() {
    let source = gem_project("");
    for (config, message) in [
        (
            GEM_CONFIG.to_owned(),
            "`gem` in salp.build.loaders needs an `include`",
        ),
        (GEM_CONFIG.replace("gem", "gen"), "unknown loader `gen`"),
    ] {
        let error = build_project(
            source.clone(),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions::default(),
            &plugin_pipeline(&source).await,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains(message), "{error}");
    }
}

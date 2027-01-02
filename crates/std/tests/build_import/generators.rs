use super::common::*;

const GENERATOR_CONFIG: &str = r#"{
    "name": "t",
    "packs": { "behaviorPack": "BP" },
    "salp": {
        "build": {
            "loaders": [
                { "name": "generator", "include": ["**/*.gen.js"] },
                { "name": "json", "include": ["**/*.json"] }
            ]
        }
    }
}"#;

fn generator_config() -> salp_project_config::ProjectConfig {
    salp_project_config::parse_project_config(GENERATOR_CONFIG).unwrap()
}

const INITIAL_GENERATOR: &[u8] = br#"
    import { Collection } from "@salplabs/build";
    const collection = new Collection();
    collection.add("BP/generated/item.json", { value: 1 });
    export default collection;
"#;

fn generator_importing(helper: &str) -> String {
    format!(
        r#"
        import {{ Collection }} from "@salplabs/build";
        import {{ value }} from "{helper}";
        const collection = new Collection();
        collection.add("BP/generated/item.json", {{ value }});
        export default collection;
    "#
    )
}

#[tokio::test]
async fn javascript_generator_emits_virtual_children() {
    let source = Arc::new(MemFs::with_files([(
        "BP/scripts/mobs.gen.js",
        br#"
            import { Collection } from "@salplabs/build";
            const c = new Collection();
            c.add("BP/entities/pig.json", { "format_version": "1.20.0", "minecraft:entity": { "description": { "identifier": "demo:pig" } } });
            export default c;
        "#
        .as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = GENERATOR_CONFIG;
    let stats = build_project(
        source,
        output.clone(),
        config,
        BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            profile: true,
            ..Default::default()
        },
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert_eq!(stats.files_omitted, 1);
    assert_eq!(stats.files_written, 1);
    let profile = stats.profile.expect("profile is enabled");
    assert_eq!(profile.generators.len(), 1);
    assert_eq!(profile.generators[0].path, "BP/scripts/mobs.gen.js");
    let text = output
        .read_to_string(Utf8Path::new("out/BP/entities/pig.json"))
        .await
        .unwrap();
    assert!(text.contains("demo:pig"));
}

/// Authored and generated scripts of a pack without a script module, which bundling leaves out.
#[tokio::test]
async fn scripts_without_a_module_are_named_in_a_warning() {
    let manifest = br#"{"format_version":2,"header":{"name":"B","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[]}"#;
    let generator =
        br#"import { Collection } from "@salplabs/build"; const c = new Collection(); c.add("BP/scripts/made.js", "export {}"); export default c;"#;
    let config = r#"{
        "name": "t",
        "packs": { "behaviorPack": "BP" },
        "salp": { "build": { "loaders": [
            { "name": "generator", "include": ["**/*.gen.js"] },
            { "name": "script", "include": ["**/own.js", "**/made.js"] }
        ] } }
    }"#;
    for (path, source, left_out) in [
        ("BP/scripts/own.js", b"export {}".as_slice(), "own.js"),
        ("BP/scripts/x.gen.js", generator.as_slice(), "made.js"),
    ] {
        let files = Arc::new(MemFs::with_files([
            ("BP/manifest.json", manifest.as_slice()),
            (path, source),
        ]));
        let stats = build_project(
            files,
            Arc::new(MemFs::new()),
            config,
            folder_options(BuildMode::Production),
            &BuiltinPipeline::new(),
        )
        .await
        .unwrap();
        assert_eq!(stats.warnings.len(), 1, "{:?}", stats.warnings);
        assert!(stats.warnings[0].contains(&format!("`BP/scripts/{left_out}` is not in the build")));
    }
}

#[tokio::test]
async fn development_session_replaces_only_changed_javascript_generator_children() {
    let source = Arc::new(MemFs::with_files([
        (
            "BP/scripts/mobs.gen.js",
            br#"import { Collection } from "@salplabs/build"; const c = new Collection(); c.add("BP/entities/old.json", {"old":true}); export default c;"#
                .as_slice(),
        ),
        (
            "BP/entities/unrelated.json",
            br#"{"unrelated":true}"#.as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = generator_config();
    let pipeline = BuiltinPipeline::new();
    let options = BuildOptions {
        mode: BuildMode::Debug,
        targets: salp_project_config::TargetPlan::folder("out"),
        no_cache: true,
        ..Default::default()
    };
    let (_, mut session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();
    source
        .write(
            Utf8Path::new("BP/scripts/mobs.gen.js"),
            br#"import { Collection } from "@salplabs/build"; const c = new Collection(); c.add("BP/entities/new.json", {"new":true}); export default c;"#,
        )
        .await
        .unwrap();
    let stats = session
        .rebuild(&[Utf8PathBuf::from("BP/scripts/mobs.gen.js")], &pipeline)
        .await
        .unwrap();
    assert!(stats.files_rebuilt >= 2);
    assert!(!output
        .exists(Utf8Path::new("out/BP/entities/old.json"))
        .await
        .unwrap());
    assert!(output
        .exists(Utf8Path::new("out/BP/entities/new.json"))
        .await
        .unwrap());
}

#[tokio::test]
async fn javascript_generator_direct_default_keeps_module_at_appended_json_path() {
    let source = Arc::new(MemFs::with_files([(
        "BP/entities/pig.gen.js",
        br#"export default { "$schema": "demo", "name": "pig" };"#.as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = GENERATOR_CONFIG;
    let stats = build_project(
        source,
        output.clone(),
        config,
        BuildOptions {
            mode: BuildMode::Debug,
            targets: salp_project_config::TargetPlan::folder("out"),
            profile: true,
            no_cache: true,
            ..Default::default()
        },
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert_eq!(stats.files_omitted, 0);
    assert_eq!(stats.files_written, 1);
    assert_eq!(
        stats.profile.as_ref().unwrap().generators[0].path,
        "BP/entities/pig.gen.js"
    );
    let text = output
        .read_to_string(Utf8Path::new("out/BP/entities/pig.gen.js.json"))
        .await
        .unwrap();
    // Direct-default always uses release JSON.stringify (keeps $schema).
    assert_eq!(text, r#"{"$schema":"demo","name":"pig"}"#);
}

#[tokio::test]
async fn javascript_generator_collection_applies_transformers_via_loader_selection() {
    let source = Arc::new(MemFs::with_files([(
        "BP/scripts/mobs.gen.js",
        br#"
            import { Collection } from "@salplabs/build";
            const c = new Collection();
            c.add("BP/entities/pig.json", { "name": "pig" }, ["omit"]);
            c.add("BP/entities/cow.json", { "name": "cow" }, ["@omit"]);
            export default c;
        "#
        .as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = GENERATOR_CONFIG;
    let stats = build_project(
        source,
        output.clone(),
        config,
        BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            no_cache: true,
            ..Default::default()
        },
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert!(stats.files_written == 0);
    assert!(!output
        .exists(Utf8Path::new("out/BP/entities/pig.json"))
        .await
        .unwrap());
    assert!(!output
        .exists(Utf8Path::new("out/BP/entities/cow.json"))
        .await
        .unwrap());
}

#[tokio::test]
async fn javascript_generator_binary_with_transformers_decodes_as_text() {
    let source = Arc::new(MemFs::with_files([(
        "BP/scripts/mobs.gen.js",
        br#"
            import { Collection } from "@salplabs/build";
            const c = new Collection();
            const bytes = new Uint8Array([123,34,110,97,109,101,34,58,34,112,105,103,34,125]);
            c.add("BP/entities/pig.json", bytes, ["@omit"]);
            export default c;
        "#
        .as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = GENERATOR_CONFIG;
    let stats = build_project(
        source,
        output,
        config,
        BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            no_cache: true,
            ..Default::default()
        },
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert_eq!(stats.files_written, 0);
}

#[tokio::test]
async fn javascript_generator_dot_relative_and_cross_pack_paths() {
    let source = Arc::new(MemFs::with_files([(
        "BP/scripts/mobs.gen.js",
        br#"
            import { Collection } from "@salplabs/build";
            const c = new Collection();
            // project-root path (cross-pack)
            c.add("RP/texts/en_US.lang", "demo.pig=Pig");
            // relative to generator file
            c.add("./local.json", {"local":true});
            // generated JS glue
            c.add("BP/scripts/salp/items.js", "export const items = [];\n");
            export default c;
        "#
        .as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = r#"{
        "name": "t",
        "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
        "salp": {
            "build": {
                "loaders": [
                    { "name": "generator", "include": ["**/*.gen.js"] },
                    { "name": "json", "include": ["**/*.json"] },
                    { "name": "lang", "include": ["**/*.lang"] }
                ]
            }
        }
    }"#;
    build_project(
        source,
        output.clone(),
        config,
        folder_options(BuildMode::Production),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    let lang = output
        .read_to_string(Utf8Path::new("out/RP/texts/en_US.lang"))
        .await
        .unwrap();
    assert!(lang.contains("demo.pig"));
    let local = output
        .read_to_string(Utf8Path::new("out/BP/scripts/local.json"))
        .await
        .unwrap();
    assert!(local.contains("local"));
    let js = output
        .read_to_string(Utf8Path::new("out/BP/scripts/salp/items.js"))
        .await
        .unwrap();
    assert!(js.contains("const items"));
}

#[tokio::test]
async fn custom_javascript_transformer_runs() {
    let source = Arc::new(MemFs::with_files([
        (
            "salp/extensions/hello/manifest.json",
            br#"{
              "id": "hello",
              "name": "hello",
              "version": "1.0.0",
              "contributes": {
                "transformers": [
                  {
                    "name": "shout",
                    "path": "./transformers/shout.js",
                    "formats": ["json"]
                  }
                ]
              }
            }"#
            .as_slice(),
        ),
        (
            "salp/extensions/hello/transformers/shout.js",
            br#"export function apply(filePath, content, args, options) {
                return {"name":"LOUD"};
            }"#
            .as_slice(),
        ),
        (
            "BP/entities/a.json",
            b"/** @shout */\n{\"name\":\"quiet\"}\n".as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = JSON_CONFIG;
    let plugins = PluginRegistry::load(source.as_ref()).await.unwrap();
    let pipeline = BuiltinPipeline::with_plugins(plugins);
    build_project(
        source,
        output.clone(),
        config,
        folder_options(BuildMode::Production),
        &pipeline,
    )
    .await
    .unwrap();
    let text = output
        .read_to_string(Utf8Path::new("out/BP/entities/a.json"))
        .await
        .unwrap();
    assert!(text.contains("LOUD"));
}

#[tokio::test]
async fn custom_javascript_loader_runs_requested_transformer_and_encoder_hooks() {
    let source = Arc::new(MemFs::with_files([
        (
            "salp/extensions/text/manifest.json",
            br#"{
              "id": "text",
              "name": "text",
              "version": "1.0.0",
              "contributes": {
                "loaders": [
                  {
                    "name": "text",
                    "path": "./loaders/text.js",
                    "format": "plainText"
                  }
                ],
                "transformers": [
                  {
                    "name": "shout",
                    "path": "./transformers/shout.js",
                    "formats": [
                      "plainText"
                    ]
                  }
                ]
              }
            }"#
            .as_slice(),
        ),
        (
            "salp/extensions/text/loaders/text.js",
            br#"import { setTransformers } from '@salplabs/build';
                export function load(path, source, options) { setTransformers(options.transformers); return source; }
                export function outputPath(path) { return "BP/generated/message.lang"; }
                export function encode(path, content) { return content + "!"; }"#
            .as_slice(),
        ),
        (
            "salp/extensions/text/transformers/shout.js",
            br#"export function apply(filePath, content, args, options) { return content.toUpperCase(); }"#.as_slice(),
        ),
        ("BP/source/message.text", b"hello".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let plugins = PluginRegistry::load(source.as_ref()).await.unwrap();
    let pipeline = BuiltinPipeline::with_plugins(plugins);
    build_project(
        source,
        output.clone(),
        r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP" },
            "salp": { "build": { "loaders": [{ "name": "text", "include": ["**/*.text"], "options": { "transformers": ["@shout"] } }] } }
        }"#,
        folder_options(BuildMode::Production),
        &pipeline,
    )
    .await
    .unwrap();

    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/generated/message.lang"))
            .await
            .unwrap(),
        "HELLO!"
    );
}

#[tokio::test]
async fn removing_plugin_virtual_generator_removes_nested_children() {
    let source = Arc::new(MemFs::with_files([
        (
            "salp/extensions/virtual/manifest.json",
            br#"{"id":"virtual","name":"virtual","version":"1.0.0","contributes":{"loaders":[{"name":"virtual","path":"./loaders/virtual.js"}]}}"#.as_slice(),
        ),
        (
            "salp/extensions/virtual/loaders/virtual.js",
            br#"import { createVirtualFile } from '@salplabs/build'; export function load(path, source) {
                const generated = "export" + " default {generated:true};";
                createVirtualFile("BP/generated.gen.js", generated);
                return source;
            }"#
            .as_slice(),
        ),
        ("BP/source.src", b"source".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{
            "name":"t",
            "packs":{"behaviorPack":"BP"},
            "salp":{"build":{"loaders":[
                {"name":"virtual","include":["**/*.src"]},
                {"name":"generator","include":["**/*.gen.js"]}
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
    assert!(output
        .exists(Utf8Path::new("out/BP/generated.gen.js.json"))
        .await
        .unwrap());

    source
        .write(
            Utf8Path::new("salp/extensions/virtual/loaders/virtual.js"),
            br#"export function load(path, source) { return source; }"#,
        )
        .await
        .unwrap();
    let updated = plugin_pipeline(&source).await;
    session.rebuild(&[], &updated).await.unwrap();
    assert!(!output
        .exists(Utf8Path::new("out/BP/generated.gen.js.json"))
        .await
        .unwrap());
}

#[tokio::test]
async fn failed_generator_rebuild_restores_newly_discovered_dependency_sources() {
    let generator = Utf8Path::new("BP/scripts/generate.gen.js");
    let helper = Utf8Path::new("scripts/helper.js");
    let source = Arc::new(MemFs::with_files([
        (generator.as_str(), INITIAL_GENERATOR),
        ("BP/z.json", br#"{"valid":true}"#.as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let config = generator_config();
    let pipeline = BuiltinPipeline::new();
    let (_, mut session) = ProjectSession::start(
        source.clone(),
        output,
        &config,
        BuildOptions {
            no_cache: true,
            memory_outputs: Some(Arc::new(MemoryOutputState::default())),
            ..Default::default()
        },
        &pipeline,
    )
    .await
    .unwrap();
    assert!(session.source_snapshot().content(helper).is_none());
    source
        .write(helper, b"export const value = 2;")
        .await
        .unwrap();
    source
        .write(
            generator,
            generator_importing("../../scripts/helper.js").as_bytes(),
        )
        .await
        .unwrap();
    source
        .write(Utf8Path::new("BP/z.json"), b"{ invalid json")
        .await
        .unwrap();
    assert!(session
        .rebuild(&[generator.to_path_buf(), "BP/z.json".into()], &pipeline)
        .await
        .is_err());
    assert!(
        session.source_snapshot().content(helper).is_none(),
        "failed rebuild left discovered dependency in source owner"
    );
    assert!(!session.inventory().contains_path(helper));
    source
        .write(Utf8Path::new("BP/z.json"), br#"{"valid":true}"#)
        .await
        .unwrap();
    session
        .rebuild(&[generator.to_path_buf(), "BP/z.json".into()], &pipeline)
        .await
        .unwrap();
    assert!(session.source_snapshot().content(helper).is_some());
    assert!(session.inventory().contains_path(helper));
}

async fn start_js_generator(source: &Arc<MemFs>) -> (Arc<MemFs>, BuiltinPipeline, ProjectSession) {
    let config = generator_config();
    let pipeline = BuiltinPipeline::new();
    let output = Arc::new(MemFs::new());
    let (_, session) = ProjectSession::start(
        source.clone(),
        output.clone(),
        &config,
        BuildOptions {
            targets: salp_project_config::TargetPlan::folder("out"),
            ..Default::default()
        },
        &pipeline,
    )
    .await
    .unwrap();
    (output, pipeline, session)
}

#[tokio::test]
async fn a_helper_added_with_its_generator_builds_like_a_fresh_start() {
    let generator = Utf8Path::new("BP/scripts/generate.gen.js");
    let helper = Utf8Path::new("BP/scripts/helper.js");
    let source = Arc::new(MemFs::with_files([(generator.as_str(), INITIAL_GENERATOR)]));
    let (output, pipeline, mut session) = start_js_generator(&source).await;
    source
        .write(helper, b"export const value = 2;")
        .await
        .unwrap();
    source
        .write(generator, generator_importing("./helper.js").as_bytes())
        .await
        .unwrap();
    let result = session
        .rebuild(&[generator.to_path_buf(), helper.to_path_buf()], &pipeline)
        .await
        .unwrap();
    assert!(result.delta.incremental);
    assert!(result.delta.changed.contains_path(helper));
    let (fresh, _, _) = start_js_generator(&source).await;
    let out = Utf8Path::new("out");
    assert_eq!(
        output.walk_files(out).await.unwrap(),
        fresh.walk_files(out).await.unwrap()
    );
}

async fn build_generators(
    files: &[(&str, &str)],
    strict: bool,
) -> Result<salp_project::BuildStats, String> {
    let source = Arc::new(MemFs::with_files(
        files.iter().map(|(path, text)| (*path, text.as_bytes())),
    ));
    let config = GENERATOR_CONFIG;
    build_project(
        source,
        Arc::new(MemFs::new()),
        config,
        BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            strict,
            ..Default::default()
        },
        &BuiltinPipeline::new(),
    )
    .await
    .map_err(|error| error.to_string())
}

const PIG: &str = r#"import { Collection } from "@salplabs/build"; const c = new Collection(); c.add("BP/entities/pig.json", {"minecraft:entity": {"description": {"identifier": "demo:pig"}}}); export default c;"#;

/// Generators that collide are diagnosed: two writing one path, or one
/// replacing an authored file. Strict mode makes it an error.
#[tokio::test]
async fn generator_collisions_are_diagnosed() {
    let both = build_generators(&[("BP/a.gen.js", PIG), ("BP/b.gen.js", PIG)], false)
        .await
        .unwrap();
    assert!(
        both.warnings
            .iter()
            .any(|warning| warning.contains("BP/entities/pig.json")
                && warning.contains("BP/a.gen.js")
                && warning.contains("BP/b.gen.js")),
        "{:?}",
        both.warnings
    );
    let replacing = build_generators(
        &[("BP/a.gen.js", PIG), ("BP/entities/pig.json", "{}")],
        false,
    )
    .await
    .unwrap();
    assert!(
        replacing
            .warnings
            .iter()
            .any(|warning| warning.contains("replaces the authored file")),
        "{:?}",
        replacing.warnings
    );
    assert!(
        build_generators(&[("BP/a.gen.js", PIG), ("BP/b.gen.js", PIG)], true)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn an_edited_helper_outside_the_packs_runs_its_generator_again() {
    let helper = Utf8Path::new("scripts/helper.js");
    let source = Arc::new(MemFs::with_files([
        (
            "BP/scripts/generate.gen.js",
            generator_importing("../../scripts/helper.js").as_str(),
        ),
        (helper.as_str(), "export const value = 1;"),
    ]));
    let (output, pipeline, mut session) = start_js_generator(&source).await;
    source
        .write(helper, b"export const value = 2;")
        .await
        .unwrap();
    session
        .rebuild(&[helper.to_path_buf()], &pipeline)
        .await
        .unwrap();
    let text = output
        .read_to_string(Utf8Path::new("out/BP/generated/item.json"))
        .await
        .unwrap();
    assert!(text.contains('2'), "{text}");
}

/// A session on `files` whose generators end in `.gen.ts`, with its disk and output.
async fn generator_session(
    files: &[(&str, &str)],
    strict: bool,
) -> (Arc<MemFs>, Arc<MemFs>, ProjectSession, BuiltinPipeline) {
    let source = Arc::new(MemFs::with_files(files.iter().copied()));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{
        "name":"t", "packs":{"behaviorPack":"BP"},
        "salp":{"build":{"loaders":[
            {"name":"generator","include":["**/*.gen.ts"]},
            {"name":"script","include":["**/*.ts"],"exclude":["**/*.gen.ts"]},
            {"name":"json","include":["**/*.json"]}
        ]}}
    }"#,
    )
    .unwrap();
    let options = BuildOptions {
        targets: salp_project_config::TargetPlan::folder("out"),
        strict,
        ..Default::default()
    };
    let pipeline = BuiltinPipeline::new();
    let (_, session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();
    (source, output, session, pipeline)
}

/// Save `text` at `path`, tell the session as a watcher does, and build.
async fn save_and_build(
    (source, _, session, pipeline): &mut (Arc<MemFs>, Arc<MemFs>, ProjectSession, BuiltinPipeline),
    path: &str,
    text: Option<&str>,
) -> Result<salp_project::BuildStats, String> {
    let change = match text {
        Some(text) => {
            source
                .write(Utf8Path::new(path), text.as_bytes())
                .await
                .unwrap();
            ProjectChange::Upsert(path.into())
        }
        None => {
            source.remove_file(Utf8Path::new(path)).await.unwrap();
            ProjectChange::Remove(path.into())
        }
    };
    session.apply_changes(&[change]).await.unwrap();
    let built = session.build(pipeline).await;
    built.map_err(|error| error.to_string())
}

const SCRIPT_MANIFEST: &str =
    r#"{"header":{"name":"t"},"modules":[{"type":"script","uuid":"m","entry":"scripts/main.js"}]}"#;

#[tokio::test]
async fn generators_read_unsaved_imports() {
    let generator = "import { Collection } from '@salplabs/build'; import { value } from './value'; const c = new Collection(); c.add('BP/a.json', { value }); export default c;";
    let (_, output, mut session, pipeline) = generator_session(
        &[
            ("BP/a.gen.ts", generator),
            ("BP/value.ts", "export const value = 1;"),
        ],
        false,
    )
    .await;
    session
        .apply_changes(&[
            ProjectChange::EditorOverlay {
                path: "BP/a.gen.ts".into(),
                source: generator.replace("{ value });", "{ value: value + 10 });"),
            },
            ProjectChange::EditorOverlay {
                path: "BP/value.ts".into(),
                source: "export const value = 2;".into(),
            },
        ])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(json_of(&output, "out/BP/a.json").await["value"], 12);

    // An unsaved file can also win over a saved one.
    session
        .apply_changes(&[ProjectChange::EditorOverlay {
            path: "BP/value.js".into(),
            source: "export const value = 3;".into(),
        }])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(json_of(&output, "out/BP/a.json").await["value"], 13);
}

#[tokio::test]
async fn a_generator_added_later_follows_its_imports() {
    let mut project = generator_session(
        &[
            ("BP/manifest.json", SCRIPT_MANIFEST),
            (
                "BP/scripts/main.ts",
                "import { value } from './helper'; console.log(value);",
            ),
            ("BP/scripts/helper.ts", "export const value = 1;"),
        ],
        false,
    )
    .await;
    let generator = "import { Collection } from '@salplabs/build'; import { value } from './scripts/helper'; const c = new Collection(); c.add('BP/made.json', { value }); export default c;";
    save_and_build(&mut project, "BP/many.gen.ts", Some(generator))
        .await
        .unwrap();
    save_and_build(
        &mut project,
        "BP/scripts/helper.ts",
        Some("export const value = 2;"),
    )
    .await
    .unwrap();
    let made = project
        .1
        .read_to_string(Utf8Path::new("out/BP/made.json"))
        .await
        .unwrap();
    assert!(made.contains('2'), "{made}");
}

#[tokio::test]
async fn generators_follow_what_they_import_from_outside_the_packs() {
    let mut project = generator_session(
        &[
            ("shared/value.ts", "import { deep } from './deep'; export const value = deep;"),
            ("shared/deep.ts", "export const deep = 1;"),
            (
                "BP/a.gen.ts",
                "import { Collection } from '@salplabs/build'; import { value } from '../shared/value'; const c = new Collection(); c.add('BP/a.json', { value }); export default c;",
            ),
        ],
        false,
    )
    .await;
    for (path, text, expected) in [
        ("shared/deep.ts", "export const deep = 2;", '2'),
        ("shared/value.ts", "export const value = 3;", '3'),
    ] {
        save_and_build(&mut project, path, Some(text))
            .await
            .unwrap();
        let made = project
            .1
            .read_to_string(Utf8Path::new("out/BP/a.json"))
            .await
            .unwrap();
        assert!(made.contains(expected), "{path}: {made}");
    }
    // Gone, it is missed; back again, it is used.
    let error = save_and_build(&mut project, "shared/value.ts", None)
        .await
        .unwrap_err();
    assert!(error.contains("was not found"), "{error}");
    save_and_build(
        &mut project,
        "shared/value.ts",
        Some("export const value = 4;"),
    )
    .await
    .unwrap();
    let made = project
        .1
        .read_to_string(Utf8Path::new("out/BP/a.json"))
        .await
        .unwrap();
    assert!(made.contains('4'), "{made}");
}

/// A file that wins over the one a generator imports today, inside the packs or
/// outside, is used by the next build, as it is by a fresh one.
#[tokio::test]
async fn generators_follow_a_new_file_that_wins_an_import() {
    for folder in ["BP", "shared"] {
        let module = |name: &str| format!("export const value = '{name}';");
        let helper = |extension: &str| format!("{folder}/helper.{extension}");
        let generator = format!("import {{ Collection }} from '@salplabs/build'; import {{ value }} from '../{folder}/helper'; const c = new Collection(); c.add('BP/a.json', {{ value }}); export default c;");
        let mut files = vec![
            ("BP/a.gen.ts".to_owned(), generator),
            (helper("mts"), module("mts")),
        ];
        fn borrowed(files: &[(String, String)]) -> Vec<(&str, &str)> {
            files
                .iter()
                .map(|(path, text)| (&**path, &**text))
                .collect()
        }
        let mut project = generator_session(&borrowed(&files), false).await;
        for (extension, added, expected) in [
            ("ts", true, "ts"),
            ("js", true, "js"),
            ("js", false, "ts"),
            ("ts", false, "mts"),
        ] {
            let path = helper(extension);
            files.retain(|(held, _)| *held != path);
            let text = added.then(|| module(extension));
            files.extend(text.clone().map(|text| (path.clone(), text)));
            save_and_build(&mut project, &path, text.as_deref())
                .await
                .unwrap();
            let made = json_of(&project.1, "out/BP/a.json").await;
            assert_eq!(made["value"], expected, "{path}");
            let fresh = generator_session(&borrowed(&files), false).await.1;
            assert_eq!(json_of(&fresh, "out/BP/a.json").await, made, "{path}");
        }
    }
}

/// A filesystem that saves `shared/value.js` again right after each read.
struct SavedAfterRead(MemFs);

impl ProjectFs for SavedAfterRead {
    salp_fs::delegate_project_fs!(0; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir, metadata);

    fn read<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let read = self.0.read(path).await?;
            if path == "shared/value.js" {
                self.0.write(path, b"export const value = 2;").await?;
            }
            Ok(read)
        })
    }
}

#[tokio::test]
async fn a_build_records_what_its_generators_ran_with() {
    let files = [
        ("BP/a.gen.js", generator_importing("../shared/value")),
        ("shared/value.js", "export const value = 1;".to_owned()),
    ];
    let source = Arc::new(SavedAfterRead(MemFs::with_files(files)));
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let (_, session) = ProjectSession::start(
        source,
        output.clone(),
        &generator_config(),
        folder_options(BuildMode::Debug),
        &pipeline,
    )
    .await
    .unwrap();
    let built = json_of(&output, "out/BP/generated/item.json").await;
    assert_eq!(built["value"], 1);
    let recorded = session.saved_source(Utf8Path::new("shared/value.js"));
    assert_eq!(recorded, Some("export const value = 1;".into()));
}

#[tokio::test]
async fn a_directory_event_can_remove_a_generator_import() {
    let generator = "import { Collection } from '@salplabs/build'; import { value } from '../shared/value'; const c = new Collection(); c.add('BP/a.json', { value }); export default c;";
    for event in ["shared/value.js", "shared"] {
        let (source, output, mut session, pipeline) = generator_session(
            &[
                ("BP/a.gen.ts", generator),
                ("BP/other.json", "{}"),
                ("shared/value.js", "export const value = 1;"),
                ("shared/value.ts", "export const value = 2;"),
            ],
            false,
        )
        .await;
        assert_eq!(json_of(&output, "out/BP/a.json").await["value"], 1);
        source
            .remove_file(Utf8Path::new("shared/value.js"))
            .await
            .unwrap();
        source
            .write(Utf8Path::new("BP/other.json"), br#"{"edited":true}"#)
            .await
            .unwrap();
        session
            .apply_changes(&[
                ProjectChange::Directory(event.into()),
                ProjectChange::Upsert("BP/other.json".into()),
            ])
            .await
            .unwrap();
        session.build(&pipeline).await.unwrap();
        assert_eq!(
            json_of(&output, "out/BP/a.json").await["value"],
            2,
            "{event}"
        );
    }
}

#[tokio::test]
async fn a_module_generators_stopped_importing_can_go() {
    let generator = "import { Collection } from '@salplabs/build'; import { value } from '../shared/value'; const c = new Collection(); c.add('BP/a.json', { value }); export default c;";
    let mut project = generator_session(
        &[
            (
                "shared/value.ts",
                "import { deep } from './deep'; export const value = deep;",
            ),
            ("shared/deep.ts", "export const deep = 1;"),
            ("BP/a.gen.ts", generator),
        ],
        false,
    )
    .await;
    let deep = Utf8Path::new("shared/deep.ts");
    project.0.remove_file(deep).await.unwrap();
    let removed = ProjectChange::Remove(deep.to_path_buf());
    project.2.apply_changes(&[removed]).await.unwrap();
    let edited = "export const value = 2;";
    save_and_build(&mut project, "shared/value.ts", Some(edited))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_generated_generator_follows_its_imports() {
    let mut project = generator_session(
        &[
            ("shared/value.ts", "export const value = 1;"),
            (
                "BP/a.gen.ts",
                r#"import { Collection } from '@salplabs/build'; const c = new Collection(); c.add('BP/b.gen.ts', "import { Collection } from '@salplabs/build'; import { value } from '../shared/value'; const c = new Collection(); c.add('BP/made.json', { value }); export default c;"); export default c;"#,
            ),
        ],
        false,
    )
    .await;
    let made = Utf8Path::new("out/BP/made.json");
    let text = project.1.read_to_string(made).await.unwrap();
    assert!(text.contains('1'), "{text}");
    let edited = "export const value = 2;";
    save_and_build(&mut project, "shared/value.ts", Some(edited))
        .await
        .unwrap();
    let text = project.1.read_to_string(made).await.unwrap();
    assert!(text.contains('2'), "{text}");

    project
        .2
        .apply_changes(&[ProjectChange::EditorOverlay {
            path: "shared/value.ts".into(),
            source: "export const value = 3;".into(),
        }])
        .await
        .unwrap();
    project.2.build(&project.3).await.unwrap();
    assert_eq!(json_of(&project.1, "out/BP/made.json").await["value"], 3);
}

#[tokio::test]
async fn strict_rebuilds_fail_on_warnings_about_generated_files() {
    let generator =
        "import { Collection } from '@salplabs/build'; const c = new Collection(); c.add('BP/made.json', { made: 1 }); export default c;";
    let mut project = generator_session(&[("BP/a.gen.ts", generator)], true).await;
    project
        .0
        .write(Utf8Path::new("BP/made.json"), b"{}")
        .await
        .unwrap();
    let error = project
        .2
        .rebuild(&["BP/a.gen.ts".into(), "BP/made.json".into()], &project.3)
        .await
        .map(|result| result.stats)
        .unwrap_err();
    assert!(
        matches!(&error, salp_project::BuildError::Strict { warnings } if warnings.len() == 1),
        "{error}"
    );
}

#[tokio::test]
async fn a_rebuild_after_a_failed_first_build_builds_everything() {
    let source = Arc::new(MemFs::with_files([
        ("BP/manifest.json", SCRIPT_MANIFEST),
        ("BP/scripts/main.ts", "import './gone';"),
        ("BP/a.json", "{}"),
    ]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{
        "name":"t", "packs":{"behaviorPack":"BP"},
        "salp":{"build":{"loaders":[
            {"name":"script","include":["**/*.ts"]},
            {"name":"json","include":["**/*.json"]}
        ]}}
    }"#,
    )
    .unwrap();
    let options = BuildOptions {
        targets: salp_project_config::TargetPlan::folder("out"),
        ..Default::default()
    };
    let pipeline = BuiltinPipeline::new();
    let mut session = ProjectSession::open(source.clone(), output.clone(), &config, options)
        .await
        .unwrap();
    let first = session.build(&pipeline).await.unwrap_err().to_string();
    // The script still fails, although another file changed.
    source
        .write(Utf8Path::new("BP/a.json"), br#"{"edited":1}"#)
        .await
        .unwrap();
    let second = session.rebuild(&["BP/a.json".into()], &pipeline).await;
    assert_eq!(second.err().map(|error| error.to_string()), Some(first));
    source
        .write(Utf8Path::new("BP/scripts/gone.ts"), b"export {};")
        .await
        .unwrap();
    session
        .rebuild(&["BP/scripts/gone.ts".into()], &pipeline)
        .await
        .unwrap();
    for path in ["out/BP/a.json", "out/BP/scripts/main.js"] {
        assert!(output.exists(Utf8Path::new(path)).await.unwrap(), "{path}");
    }
    let edited = output.read_to_string(Utf8Path::new("out/BP/a.json")).await;
    assert!(edited.unwrap().contains("edited"));
}

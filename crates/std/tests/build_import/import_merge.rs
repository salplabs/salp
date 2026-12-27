use super::common::*;

#[tokio::test]
async fn import_merges_and_omits_dependency() {
    let source = Arc::new(MemFs::with_files([
        ("BP/entities/base.json", br#"{"health":10}"#.as_slice()),
        (
            "BP/entities/zombie.json",
            b"/** @import<omit=true>(./base.json) */\n{\"name\":\"zombie\"}\n".as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = JSON_CONFIG;
    let pipeline = BuiltinPipeline::new();
    let stats = build_project(
        source,
        output.clone(),
        config,
        folder_options(BuildMode::Production),
        &pipeline,
    )
    .await
    .unwrap();
    assert_eq!(stats.files_omitted, 1);
    assert_eq!(stats.files_written, 1);
    let text = output
        .read_to_string(Utf8Path::new("out/BP/entities/zombie.json"))
        .await
        .unwrap();
    assert!(text.contains("\"health\":10") || text.contains("\"health\": 10"));
    assert!(text.contains("zombie"));
}

#[tokio::test]
async fn pack_contents_invalidates_on_add_remove_and_omit() {
    let source = Arc::new(MemFs::with_files([(
        "BP/entities/a.json",
        br#"{"a":1}"#.as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(PACK_CONTENTS_CONFIG).unwrap();
    let pipeline = BuiltinPipeline::new();
    let options = BuildOptions {
        mode: BuildMode::Production,
        targets: salp_project_config::TargetPlan::folder("out"),
        memory_outputs: Some(Arc::new(MemoryOutputState::default())),
        no_cache: true,
        ..Default::default()
    };
    let (_, mut session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();

    source
        .write(Utf8Path::new("BP/entities/b.json"), br#"{"b":1}"#)
        .await
        .unwrap();
    let stats = session
        .rebuild(&[Utf8PathBuf::from("BP/entities/b.json")], &pipeline)
        .await
        .unwrap();
    assert!(stats.files_rebuilt >= 2);
    let contents = output
        .read_to_string(Utf8Path::new("out/BP/contents.json"))
        .await
        .unwrap();
    assert!(contents.contains("entities/b.json"));

    source
        .remove_file(Utf8Path::new("BP/entities/b.json"))
        .await
        .unwrap();
    let stats = session
        .rebuild(&[Utf8PathBuf::from("BP/entities/b.json")], &pipeline)
        .await
        .unwrap();
    assert!(stats.files_rebuilt >= 1);
    let contents = output
        .read_to_string(Utf8Path::new("out/BP/contents.json"))
        .await
        .unwrap();
    assert!(!contents.contains("entities/b.json"));

    source
        .write(
            Utf8Path::new("BP/entities/a.json"),
            b"/** @omit */\n{\"a\":1}\n",
        )
        .await
        .unwrap();
    let stats = session
        .rebuild(&[Utf8PathBuf::from("BP/entities/a.json")], &pipeline)
        .await
        .unwrap();
    assert!(stats.files_rebuilt >= 2);
    let contents = output
        .read_to_string(Utf8Path::new("out/BP/contents.json"))
        .await
        .unwrap();
    assert!(!contents.contains("entities/a.json"));
}

#[tokio::test]
async fn typescript_generator_bundles_relative_project_imports() {
    let source = Arc::new(MemFs::with_files([
        (
            "BP/blocks/generate.ts",
            br#"
                import { Collection } from "@salp/generator-scripts";
                import type { BlockPermutation } from "@minecraft/server";
                import * as blockModule from "../../scripts/blocks/generate.ts";
                class RootBlock extends blockModule.GeneratedBase {}
                const collection = new Collection();
                blockModule.generateBlocks(collection, new RootBlock().constructor.name);
                export default collection;
            "#
            .as_slice(),
        ),
        (
            "scripts/blocks/generate.ts",
            br#"
                export class GeneratedBase {}
                export function generateBlocks(collection: Collection, className: string) {
                    collection.add("BP/blocks/generated.json", {
                        "generated": true,
                        "class": className,
                        "script": "import { system } from '@minecraft/server';"
                    });
                }
            "#
            .as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = r#"{
        "name": "t",
        "packs": { "behaviorPack": "BP" },
        "salp": {
            "build": {
                "loaders": [
                    { "name": "generator", "include": ["BP/blocks/generate.ts"] },
                    { "name": "json", "include": ["**/*.json"] }
                ]
            }
        }
    }"#;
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
    assert_eq!(stats.files_written, 1);
    let text = output
        .read_to_string(Utf8Path::new("out/BP/blocks/generated.json"))
        .await
        .unwrap();
    assert!(text.contains("generated"));
    assert!(text.contains("import { system } from '@minecraft/server';"));
}

#[tokio::test]
async fn typescript_generator_preserves_imported_class_bindings() {
    let source = Arc::new(MemFs::with_files([
        (
            "BP/scripts/components.ts",
            b"export class Component { constructor(public value: number) {} }".as_slice(),
        ),
        (
            "BP/scripts/generate.gen.ts",
            br#"
                import { Component } from "./components.ts";
                import { Collection } from "@salp/generator-scripts";
                const collection = new Collection();
                collection.add("BP/entities/component.json", { value: new Component(7).value });
                export default collection;
            "#
            .as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = r#"{
        "name": "t",
        "packs": { "behaviorPack": "BP" },
        "salp": { "build": { "loaders": [{ "name": "generator", "include": ["**/*.gen.ts"] }] } }
    }"#;
    build_project(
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
    assert!(output
        .read_to_string(Utf8Path::new("out/BP/entities/component.json"))
        .await
        .unwrap()
        .contains("7"));
}

async fn assert_dependency_diagnostic(extension: &str, annotation: &str) {
    let helper = format!("BP/scripts/helper.{extension}");
    let generator = format!("BP/scripts/generate.gen.{extension}");
    let source = Arc::new(MemFs::with_files([
        (
            &helper,
            format!("export function broken(){annotation} {{ throw new Error('helper boom'); }}"),
        ),
        (
            &generator,
            format!(
                r#"
                import {{ broken }} from "./helper.{extension}";
                broken();
                export default {{ "ok": true }};
            "#
            ),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = r#"{
        "name": "t",
        "packs": { "behaviorPack": "BP" },
        "salp": { "build": { "loaders": [{ "name": "generator", "include": ["**/*.gen.EXT"] }] } }
    }"#
    .replace("EXT", extension);
    let error = build_project(
        source,
        output,
        &config,
        BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            no_cache: true,
            ..Default::default()
        },
        &BuiltinPipeline::new(),
    )
    .await
    .expect_err("dependency should fail");
    let rendered = format!("{error:?}");
    assert!(rendered.contains(&helper));
    assert!(!rendered.contains(&format!("name: {generator:?}")));
}

#[tokio::test]
async fn dependency_script_diagnostic_points_to_imported_file() {
    assert_dependency_diagnostic("js", "").await;
}

#[tokio::test]
async fn typescript_dependency_diagnostic_points_to_imported_file() {
    assert_dependency_diagnostic("ts", ": never").await;
}

#[tokio::test]
async fn development_session_removes_newly_omitted_dependency_output() {
    let source = Arc::new(MemFs::with_files([
        ("BP/entities/base.json", br#"{"health":10}"#.as_slice()),
        (
            "BP/entities/zombie.json",
            b"/** @import(./base.json) */\n{\"name\":\"zombie\"}".as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = json_config();
    let pipeline = BuiltinPipeline::new();
    let (_, mut session) = ProjectSession::start(
        source.clone(),
        output.clone(),
        &config,
        folder_options(BuildMode::Production),
        &pipeline,
    )
    .await
    .unwrap();
    assert!(output
        .exists(Utf8Path::new("out/BP/entities/base.json"))
        .await
        .unwrap());

    source
        .write(
            Utf8Path::new("BP/entities/zombie.json"),
            b"/** @import<omit=true>(./base.json) */\n{\"name\":\"zombie\"}",
        )
        .await
        .unwrap();
    session
        .rebuild(&[Utf8PathBuf::from("BP/entities/zombie.json")], &pipeline)
        .await
        .unwrap();

    assert!(!output
        .exists(Utf8Path::new("out/BP/entities/base.json"))
        .await
        .unwrap());
}

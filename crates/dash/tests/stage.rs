//! What Dash makes of a project, and how the rest of Salp sees the result.

use std::collections::BTreeMap;
use std::sync::Arc;

use camino::Utf8Path;
use salp_dash::{DashStage, Synced};
use salp_fs::{MemFs, PathKey, ProjectFs, ProjectFsExt};
use salp_project_config::{parse_project_config, BuildMode};
use salp_workspace::SourceContent;

fn stage(files: &[(&str, &str)], plugins: &str, mode: BuildMode) -> (Arc<MemFs>, DashStage) {
    stage_with(files, "", plugins, mode)
}

/// [`stage`] with more `fields` in `config.json`, each followed by a comma.
fn stage_with(
    files: &[(&str, &str)],
    fields: &str,
    plugins: &str,
    mode: BuildMode,
) -> (Arc<MemFs>, DashStage) {
    let config = format!(
        r#"{{"name":"Demo","namespace":"demo",{fields}"packs":{{"behaviorPack":"./BP","resourcePack":"./RP"}},"compiler":{{"plugins":{plugins}}}}}"#
    );
    let fs = Arc::new(MemFs::with_files(files.iter().copied()));
    let parsed = parse_project_config(&config).unwrap();
    let stage = DashStage::new(fs.clone(), &parsed, config.into(), mode);
    (fs, stage)
}

async fn sync(stage: &mut DashStage) -> Synced {
    stage
        .sync(BTreeMap::new(), &Arc::default())
        .await
        .expect("Dash compiles the project")
}

async fn text(stage: &DashStage, path: &str) -> String {
    let path = Utf8Path::new(path);
    stage.fs().read_to_string(path).await.unwrap()
}

async fn json(stage: &DashStage, path: &str) -> serde_json::Value {
    serde_json::from_str(&text(stage, path).await).unwrap()
}

async fn files(stage: &DashStage, root: &str) -> Vec<String> {
    let root = Utf8Path::new(root);
    let walked = stage.fs().walk_files(root).await.unwrap();
    walked.into_iter().map(|path| path.to_string()).collect()
}

const ALL: &str = r#"["generatorScripts","typeScript","entityIdentifierAlias","customEntityComponents","customItemComponents","customBlockComponents","customCommands","moLang","formatVersionCorrection",["simpleRewrite",{"packName":"Demo"}]]"#;

#[tokio::test]
async fn pack_namespaces_survive_dash_and_filtered_walks() {
    let source = "BP/loot_tables/salp/target/a.json";
    let (_, mut stage) = stage(
        &[
            (source, "{}"),
            ("BP/loot_tables/salp/node_modules/a.json", "{}"),
            ("BP/.git/a.json", "{}"),
            ("BP/builds/a.json", "{}"),
        ],
        "[]",
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    let rules = salp_workspace::ProjectIgnore::default().prune_rules();
    for root in ["BP", "BP/loot_tables/salp"] {
        let walked = stage
            .fs()
            .walk_files_filtered(Utf8Path::new(root), &rules)
            .await
            .unwrap();
        assert_eq!(walked, [source]);
    }
}

#[tokio::test]
async fn comments_leave_the_rest_of_a_file_alone() {
    let source = r#"/* one */ { // "two"
        "minecraft:entity": { /* " */ "description": { "identifier": "demo:pig" /**/ },
            "url": "https://example.com/*", "escaped": "\\\" // no", "back": "\\", // it's
            /* // */ "slash": "\//" },
        "end": [1/**/,2] } // last"#;
    let json5 = r#"{ 'a': '"// text', b: '/* text */', /* c */ "c": "'", } //"#;
    let files = [
        ("BP/entities/pig.json", source),
        ("BP/entities/b.json", json5),
    ];
    let (_, mut stage) = stage(&files, r#"["moLang"]"#, BuildMode::Debug);
    sync(&mut stage).await;
    assert_eq!(
        json(&stage, "BP/entities/pig.json").await,
        serde_json::json!({
            "minecraft:entity": {
                "description": { "identifier": "demo:pig" },
                "url": "https://example.com/*",
                "escaped": "\\\" // no",
                "back": "\\",
                "slash": "//"
            },
            "end": [1, 2]
        })
    );
    assert_eq!(
        json(&stage, "BP/entities/b.json").await,
        serde_json::json!({ "a": "\"// text", "b": "/* text */", "c": "'" })
    );
}

#[tokio::test]
async fn commands_and_molang_are_found_at_any_depth_of_events() {
    let (_, mut stage) = stage(
        &[
            (
                "BP/commands/hello.js",
                "export default defineCommand(({ name, template }) => { name('hello'); template(([who]) => [`say hi ${who}`, `say bye ${who}`]) })",
            ),
            ("BP/molang/lib.molang", "function('demo.half', 'value', { return a.value / 2; });"),
            (
                "BP/entities/pig.json",
                r#"{"minecraft:entity":{"events":{
                    "demo:a":{"run_command":{"command":"hello a"},"not_run_command":{"command":"hello b"}},
                    "demo:b":{"sequence":[{"randomize":[{"run_command":{"command":["hello c"]},"set_actor_property":{"demo:p":"f.demo.half(4)"}}]}]},
                    "demo:c":{"run_command":null}}}}"#,
            ),
        ],
        r#"["customCommands","moLang"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    let pig = json(&stage, "BP/entities/pig.json").await;
    let events = &pig["minecraft:entity"]["events"];
    assert_eq!(
        events["demo:a"],
        serde_json::json!({
            "run_command": { "command": ["say hi a", "say bye a"] },
            "not_run_command": { "command": "hello b" }
        })
    );
    let nested = &events["demo:b"]["sequence"][0]["randomize"][0];
    assert_eq!(
        nested["run_command"]["command"],
        serde_json::json!(["say hi c", "say bye c"])
    );
    let molang = nested["set_actor_property"]["demo:p"].as_str().unwrap();
    assert!(!molang.contains("demo"), "{molang}");
}

#[tokio::test]
async fn the_built_in_plugins_expand_a_project() {
    let (_, mut stage) = stage(
        &[
            (
                "BP/components/entity/health.js",
                "import { double } from '../../scripts/lib/math'
                 export default defineComponent(({ name, template }) => {
                   name('demo:health')
                   template(({ value }, { create, animationController, onActivated }) => {
                     create({ 'minecraft:health': { value: double(value) } }, 'minecraft:entity/components')
                     animationController({ states: {} }, 'q.is_baby')
                     onActivated({ add: { component_groups: ['demo:strong'] } })
                   })
                 })",
            ),
            ("BP/scripts/lib/math.ts", "export const double = (value: number): number => value * 2"),
            (
                "BP/entities/pig.json",
                r#"{ // JSON5 is fine
                  "format_version": "1.16.0",
                  "minecraft:entity": { "description": { "identifier": "demo:pig" }, "components": { "demo:health": { "value": 5 } } } }"#,
            ),
            (
                "BP/entities/many.ts",
                "import { createCollection } from '@bridge/generate'
                 const files = createCollection()
                 for (const name of ['a', 'b']) files.add(`${name}.json`, { 'minecraft:entity': { description: { identifier: `demo:${name}` }, components: { 'demo:health': { value: 1 } } } })
                 export default files",
            ),
            (
                "BP/commands/hello.js",
                "export default defineCommand(({ name, template }) => { name('hello'); template(([who]) => [`say hi ${who}`, `say bye ${who}`]) })",
            ),
            ("BP/functions/greet.mcfunction", "# greet\nhello world\nsay done"),
            ("BP/molang/lib.molang", "function('demo.half', 'value', { return a.value / 2; });"),
            (
                "RP/animations/pig.json",
                r#"{"format_version":"1.8.0","animations":{"animation.pig":{"bones":{"leg":{"rotation":["f.demo.half(q.anim_time)",0,0]}}}}}"#,
            ),
            ("BP/blocks/ore.json", r#"{"format_version":"1.18.30","minecraft:block":{}}"#),
            ("RP/texts/en_US.lang", "a=b"),
        ],
        ALL,
        BuildMode::Debug,
    );
    assert_eq!(sync(&mut stage).await, Synced::First);
    assert_eq!(stage.warnings(), [] as [String; 0]);

    let pig = json(&stage, "BP/entities/pig.json").await;
    let entity = &pig["minecraft:entity"];
    assert_eq!(
        entity["components"],
        serde_json::json!({ "minecraft:health": { "value": 10 } })
    );
    assert!(entity["events"]["minecraft:entity_spawned"]["add"].is_object());
    let controllers = entity["description"]["animations"].as_object().unwrap();
    let controller = controllers.values().next().unwrap().as_str().unwrap();
    // `controller.animation.<namespace>.<file>_<index>`
    let file = controller
        .rsplit('.')
        .next()
        .unwrap()
        .trim_end_matches("_0");
    let path = format!("BP/animation_controllers/bridge/{file}.json");
    assert!(json(&stage, &path).await["animation_controllers"][controller].is_object());

    // Generated files go through the other plugins too.
    let generated = json(&stage, "BP/entities/a.json").await;
    let health = &generated["minecraft:entity"]["components"]["minecraft:health"];
    assert_eq!(health["value"], 2);

    assert_eq!(
        text(&stage, "BP/functions/greet.mcfunction").await,
        "say hi world\nsay bye world\nsay done"
    );
    let animation = json(&stage, "RP/animations/pig.json").await;
    let rotation = &animation["animations"]["animation.pig"]["bones"]["leg"]["rotation"][0];
    assert!(!rotation.as_str().unwrap().contains("demo"), "{rotation}");
    assert_eq!(
        json(&stage, "BP/blocks/ore.json").await["format_version"],
        "1.18.0"
    );
    assert_eq!(text(&stage, "RP/texts/en_US.lang").await, "a=b");
    for source in [
        "BP/components",
        "BP/commands",
        "BP/molang",
        "BP/entities/many.ts",
    ] {
        assert!(
            !stage.fs().exists(Utf8Path::new(source)).await.unwrap(),
            "{source}"
        );
    }
    assert!(stage
        .fs()
        .exists(Utf8Path::new("BP/scripts/lib/math.js"))
        .await
        .unwrap());
}

#[tokio::test]
async fn extensions_in_the_project_add_plugins() {
    let (_, mut stage) = stage(
        &[
            (
                ".bridge/extensions/Notes/manifest.json",
                r#"{"compiler":{"plugins":{"notes":"compiler/notes.js"}}}"#,
            ),
            (
                ".bridge/extensions/Notes/compiler/notes.js",
                "import { join } from './util.js'
                 export default ({ options, projectConfig, outputFileSystem, console }) => ({
                   transformPath: path => path.endsWith('.note') ? path.replace('.note', '.lang') : undefined,
                   async read(path, file) { if (path.endsWith('.note')) return (await file.getFile()).text() },
                   transform: (path, content) => typeof content === 'string' ? join(options.prefix, content) : undefined,
                   async buildEnd() {
                     console.warn('done')
                     await outputFileSystem.writeFile(projectConfig.resolvePackPath('resourcePack', 'texts/all.json'), new Uint8Array([91, 93]))
                     await outputFileSystem.writeFile('development_behavior_packs/Demo BP/made.txt', options.mode)
                   }
                 })",
            ),
            (
                ".bridge/extensions/Notes/compiler/util.js",
                "export function join(a, b) { return a + b }",
            ),
            (
                "extensions/Old/manifest.json",
                r#"{"releaseTimestamp":1,"compiler":{"plugins":{"old":"old.js"}}}"#,
            ),
            (
                "extensions/Old/old.js",
                "export default () => ({ async load(path, file) { if (path.endsWith('.old')) return (await file.getFile()).text() }, finalizeBuild: (path, text) => path.endsWith('.old') ? text.toUpperCase() : undefined })",
            ),
            ("RP/texts/en_US.note", "text"),
            ("RP/a.old", "loud"),
        ],
        r#"[["notes",{"prefix":"> "}],"old","simpleRewrite"]"#,
        BuildMode::Production,
    );
    sync(&mut stage).await;
    assert_eq!(text(&stage, "RP/texts/en_US.lang").await, "> text");
    assert_eq!(text(&stage, "RP/texts/all.json").await, "[]");
    assert_eq!(text(&stage, "BP/made.txt").await, "production");
    assert_eq!(text(&stage, "RP/a.old").await, "> LOUD");
    assert_eq!(stage.warnings(), ["done"]);
}

#[tokio::test]
async fn plugins_can_export_with_common_js() {
    let (_, mut stage) = stage(
        &[
            (
                "extensions/Shout/manifest.json",
                r#"{"compiler":{"plugins":{"shout":"shout.js","own":"own.js","compiled":"compiled.js"}}}"#,
            ),
            // The shape of a bundle in one function, like Firework's.
            (
                "extensions/Shout/shout.js",
                "(function () {
                   'use strict'
                   module.exports = ({ outputFileSystem, projectRoot }) => ({
                     buildEnd: () => outputFileSystem.writeFile(`development_behavior_packs/${projectRoot.split('/')[1]} BP/made.txt`, 'made')
                   })
                 })()",
            ),
            // Modules may use the names for their own variables.
            (
                "extensions/Shout/own.js",
                "import { word } from './word.js'
                 const module = word
                 const exports = module + '!'
                 export default ({ outputFileSystem }) => ({
                   buildEnd: () => outputFileSystem.writeFile('BP/own.txt', exports)
                 })",
            ),
            ("extensions/Shout/word.js", "exports.word = 'own'"),
            // What TypeScript makes of `export default` for CommonJS.
            (
                "extensions/Shout/compiled.js",
                "Object.defineProperty(exports, '__esModule', { value: true })
                 exports.default = ({ outputFileSystem }) => ({
                   buildEnd: () => outputFileSystem.writeFile('BP/compiled.txt', 'compiled')
                 })",
            ),
        ],
        r#"["shout","own","compiled","simpleRewrite"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(text(&stage, "BP/made.txt").await, "made");
    assert_eq!(text(&stage, "BP/own.txt").await, "own!");
    assert_eq!(text(&stage, "BP/compiled.txt").await, "compiled");
    assert_eq!(stage.warnings(), [] as [String; 0]);
}

#[tokio::test]
async fn missing_plugins_and_broken_scripts_fail_the_build() {
    let broken = [("BP/components/entity/a.js", "throw new Error('no')")];
    for (plugins, expected) in [
        (r#"["elsewhere"]"#, "Copy the extension"),
        (r#"["customEntityComponents"]"#, "BP/components/entity/a.js"),
    ] {
        let (fs, mut stage) = stage(&broken, plugins, BuildMode::Debug);
        let error = stage
            .sync(BTreeMap::new(), &Arc::default())
            .await
            .unwrap_err();
        assert!(error.contains(expected), "{error}");
        // The next build tries again.
        fs.remove_file(Utf8Path::new(broken[0].0)).await.unwrap();
        let retried = stage.sync(BTreeMap::new(), &Arc::default()).await;
        assert_eq!(retried.is_ok(), plugins.contains("custom"));
    }
}

#[tokio::test]
async fn components_add_the_dialogue_they_open() {
    let sources = [
            ("BP/entities/npc.json", r#"{"minecraft:entity":{"description":{"identifier":"demo:npc"},"components":{"demo:talk":{}}}}"#),
            (
                "BP/components/entity/talk.js",
                "export default defineComponent(({ name, template }) => { name('demo:talk'); template((_, { dialogueScene }) => dialogueScene({ scene_tag: 'hi', npc_name: 'Npc' })) })",
            ),
    ];
    // A blank `targetVersion` is a missing one.
    for fields in ["", r#""targetVersion":"","#] {
        let (_, mut stage) = stage_with(&sources, fields, ALL, BuildMode::Debug);
        sync(&mut stage).await;
        let npc = text(&stage, "BP/entities/npc.json").await;
        assert!(npc.contains("dialogue open @s @p hi"), "{npc}");
        let written = files(&stage, "BP/dialogue").await;
        assert_eq!(written.len(), 1, "{written:?}");
        assert_eq!(
            json(&stage, &written[0]).await,
            serde_json::json!({
                "format_version": "1.17.10",
                "minecraft:npc_dialogue": { "scenes": [{ "scene_tag": "hi", "npc_name": "Npc" }] }
            })
        );
    }
}

#[tokio::test]
async fn generator_dice_roll_exactly_the_requested_number_of_times() {
    // Limit calls so a broken counter fails the test instead of hanging it.
    let script = r#"
        import { Molang } from '@molang/core';
        const random = Math.random;
        function roll(expression, maximum = 3) {
            let count = 0;
            Math.random = () => {
                if (++count > maximum) throw new Error('too many rolls');
                return 0.25;
            };
            try { return new Molang().execute(expression); }
            finally { Math.random = random; }
        }
        export default {
            fractional: roll('math.die_roll(3,1,7)'),
            integer: roll('math.die_roll_integer(3,1,7)'),
            boolean: roll('math.die_roll(1==1,2,2)', 1),
            numericString: roll("math.die_roll_integer('2',2,2)", 2),
            infinite: roll('math.die_roll(1/0,1,7)', 0),
            capped: roll('math.die_roll_integer(1025,1,1)', 1024)
        };
    "#;
    let (_, mut stage) = stage(
        &[("BP/entities/dice.js", script)],
        r#"["generatorScripts"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(
        json(&stage, "BP/entities/dice.json").await,
        serde_json::json!({ "fractional": 7.5, "integer": 9, "boolean": 2, "numericString": 4, "infinite": 0, "capped": 1024 })
    );
}

#[tokio::test]
async fn modules_shared_by_components_are_no_broken_generators() {
    let shared = "export const double = x => x * 2";
    let files = [("BP/components/lib/math.js", shared)];
    let (_, mut stage) = stage(&files, ALL, BuildMode::Debug);
    sync(&mut stage).await;
    assert_eq!(stage.warnings().len(), 1, "{:?}", stage.warnings());

    let files = [("BP/entities/pig.js", shared)];
    let (_, mut stage) = self::stage(&files, ALL, BuildMode::Debug);
    let error = stage.sync(BTreeMap::new(), &Arc::default()).await;
    assert!(error.unwrap_err().contains("no default export"));
}

#[tokio::test]
async fn the_first_component_works_unsaved() {
    let pig = r#"{"minecraft:entity":{"components":{"demo:health":{}}}}"#;
    let (_, mut stage) = stage(&[("BP/entities/pig.json", pig)], ALL, BuildMode::Debug);
    let component = "export default defineComponent(({ name, template }) => { name('demo:health'); template((_, { create }) => create({ made: true }, 'minecraft:entity/components')) })";
    let overlays = BTreeMap::from([(
        PathKey::from("BP/components/entity/health.js"),
        SourceContent::Text(component.into()),
    )]);
    stage.sync(overlays, &Arc::default()).await.unwrap();
    assert_eq!(
        json(&stage, "BP/entities/pig.json").await["minecraft:entity"]["components"],
        serde_json::json!({ "made": true })
    );
}

/// Files whose contents another program locks.
#[cfg(unix)]
#[tokio::test]
async fn a_file_that_cannot_be_read_fails_the_build() {
    use std::os::unix::fs::PermissionsExt;
    let folder = std::env::temp_dir().join(format!("salp-dash-locked-{}", std::process::id()));
    let locked = folder.join("BP/entities/a.json");
    std::fs::create_dir_all(locked.parent().unwrap()).unwrap();
    std::fs::write(&locked, "{}").unwrap();
    let permit = |mode| std::fs::set_permissions(&locked, PermissionsExt::from_mode(mode)).unwrap();
    let config = r#"{"name":"Demo","packs":{"behaviorPack":"./BP"},"compiler":{"plugins":["customEntityComponents"]}}"#;
    let mut stage = DashStage::new(
        Arc::new(salp_fs::NativeFs::new(folder.clone())),
        &parse_project_config(config).unwrap(),
        config.into(),
        BuildMode::Debug,
    );
    permit(0o000);
    // Nothing is locked for root.
    let is_locked = std::fs::read(&locked).is_err();
    let result = stage.sync(BTreeMap::new(), &Arc::default()).await;
    permit(0o644);
    let retried = stage.sync(BTreeMap::new(), &Arc::default()).await;
    std::fs::remove_dir_all(&folder).unwrap();
    if is_locked {
        assert!(result.unwrap_err().contains("a.json"));
    }
    retried.unwrap();
}

#[tokio::test]
async fn unreadable_json_is_copied_and_reported() {
    let source = r#"{"minecraft:entity":"#;
    let (_, mut stage) = stage(&[("BP/entities/a.json", source)], ALL, BuildMode::Debug);
    sync(&mut stage).await;
    assert_eq!(text(&stage, "BP/entities/a.json").await, source);
    assert_eq!(stage.warnings().len(), 1, "{:?}", stage.warnings());
    assert!(stage.warnings()[0].contains("BP/entities/a.json"));
}

#[tokio::test]
async fn the_packs_follow_edits_modes_and_unsaved_text() {
    let (fs, mut stage) = stage(
        &[
            ("BP/scripts/main.ts", "export const a: number = 1"),
            ("BP/scripts/gametests/test.js", "test()"),
            ("BP/copied.txt", "saved"),
            ("notes.txt", "mine"),
        ],
        r#"["typeScript","simpleRewrite"]"#,
        BuildMode::Debug,
    );
    assert_eq!(files(&stage, "BP").await, [] as [&str; 0]);
    sync(&mut stage).await;
    assert_eq!(sync(&mut stage).await, Synced::Unchanged);
    assert_eq!(
        files(&stage, "").await,
        [
            "BP/copied.txt",
            "BP/scripts/gametests/test.js",
            "BP/scripts/main.js",
            "notes.txt"
        ]
    );
    let names = |entries: Vec<salp_fs::DirEntry>| {
        let names = entries.into_iter().map(|entry| (entry.name, entry.is_dir));
        names.collect::<Vec<_>>()
    };
    assert_eq!(
        names(stage.fs().read_dir(Utf8Path::new("BP")).await.unwrap()),
        [
            ("copied.txt".to_owned(), false),
            ("scripts".to_owned(), true)
        ]
    );
    let paths = [
        "BP/copied.txt",
        "BP/scripts/main.js",
        "BP/scripts/main.ts",
        "notes.txt",
    ]
    .map(camino::Utf8PathBuf::from);
    let reads = stage.fs().read_batch_with_metadata(&paths).await.unwrap();
    assert_eq!(
        reads.iter().map(Result::is_ok).collect::<Vec<_>>(),
        [true, true, false, true]
    );
    let metadata = stage.fs().metadata_batch(&paths).await.unwrap();
    for (read, metadata) in reads.iter().zip(metadata) {
        assert_eq!(read.as_ref().ok().map(|(_, found)| found.clone()), metadata);
    }

    // Unsaved text goes first, also for files Dash only copies.
    fs.write_string(Utf8Path::new("BP/copied.txt"), "saved again")
        .await
        .unwrap();
    stage.mark_changed();
    let overlays = BTreeMap::from([(
        PathKey::from("BP/copied.txt"),
        SourceContent::Text("unsaved".into()),
    )]);
    let synced = stage.sync(overlays, &Arc::default()).await.unwrap();
    assert_eq!(synced, Synced::Again);
    assert_eq!(text(&stage, "BP/copied.txt").await, "unsaved");
    stage.set_mode(BuildMode::Production);
    sync(&mut stage).await;
    assert_eq!(text(&stage, "BP/copied.txt").await, "saved again");
    assert_eq!(
        files(&stage, "BP").await,
        ["BP/copied.txt", "BP/scripts/main.js"]
    );
}

#[tokio::test]
async fn the_index_reads_what_dash_changed_and_added() {
    let entity = r#"{"format_version":"1.8.0","minecraft:entity":{}}"#;
    let (_, mut stage) = stage(
        &[
            ("BP/entities/a.json", entity),
            ("BP/entities/made.js", "export default { made: true }"),
            ("BP/manifest.json", "{}"),
        ],
        ALL,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    let outputs =
        stage.effective_outputs(|path| (path == "BP/entities/a.json").then(|| Arc::from(entity)));
    let listed: Vec<_> = outputs
        .iter()
        .map(|output| (output.path.as_str(), output.authored.is_some()))
        .collect();
    assert_eq!(
        listed,
        [
            ("BP/entities/a.json", true),
            ("BP/entities/made.json", false)
        ]
    );
    assert_eq!(&*outputs[1].text, r#"{"made":true}"#);
}

#[tokio::test]
async fn saving_a_file_no_plugin_read_does_not_run_dash() {
    let (fs, mut stage) = stage(
        &[
            ("RP/textures/pig.txt", "old"),
            ("BP/functions/hi.mcfunction", "say hi"),
        ],
        ALL,
        BuildMode::Debug,
    );
    assert_eq!(sync(&mut stage).await, Synced::First);
    stage.told();

    let texture = Utf8Path::new("RP/textures/pig.txt");
    fs.write_string(texture, "new").await.unwrap();
    stage.saved(texture);
    assert_eq!(sync(&mut stage).await, Synced::Unchanged);
    assert_eq!(text(&stage, texture.as_str()).await, "new");
    assert!(stage.changed().contains(&PathKey::from(texture)));

    for path in ["BP/functions/hi.mcfunction", "RP/textures/added.txt"] {
        fs.write_string(Utf8Path::new(path), "say bye")
            .await
            .unwrap();
        stage.saved(Utf8Path::new(path));
        assert_eq!(sync(&mut stage).await, Synced::Again, "{path}");
        assert_eq!(text(&stage, path).await, "say bye");
    }
}

/// A plugin in the project named `probe`, with `body` as its `buildEnd`.
fn probe(body: &str) -> [(&'static str, String); 2] {
    [
        (
            ".bridge/extensions/Probe/manifest.json",
            r#"{"compiler":{"plugins":{"probe":"probe.js"}}}"#.to_owned(),
        ),
        (
            ".bridge/extensions/Probe/probe.js",
            format!(
                "export default ({{ fileSystem, outputFileSystem, console }}) => ({{ async buildEnd() {{ {body} }} }})"
            ),
        ),
    ]
}

/// JavaScript strings can hold half of a surrogate pair, Rust strings cannot.
#[tokio::test]
async fn half_a_surrogate_pair_in_a_warning_does_not_fail_the_build() {
    let source = "{\"a\": 😀}";
    let (_, mut stage) = stage(&[("BP/entities/a.json", source)], ALL, BuildMode::Debug);
    sync(&mut stage).await;
    assert_eq!(text(&stage, "BP/entities/a.json").await, source);
    assert_eq!(stage.warnings().len(), 1, "{:?}", stage.warnings());
    assert!(stage.warnings()[0].contains('\u{fffd}'));
}

#[tokio::test]
async fn half_a_surrogate_pair_in_a_path_does_not_fail_other_reads() {
    let [manifest, plugin] = probe(
        r"const read = path => fileSystem.readFile(path).then(file => file.text(), () => 'missing')
          console.warn((await Promise.all(['BP/\ud800.txt', 'BP/same.txt', 'BP/none.txt'].map(read))).join())",
    );
    let (_, mut stage) = stage(
        &[
            (manifest.0, &manifest.1),
            (plugin.0, &plugin.1),
            ("BP/same.txt", "b"),
        ],
        r#"["probe"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(stage.warnings(), ["missing,b,missing"]);
}

#[tokio::test]
async fn every_spelling_of_a_path_gives_the_compiled_packs() {
    let [manifest, plugin] = probe(
        "await outputFileSystem.writeFile('BP/a/made.json', '{}'); await outputFileSystem.unlink('BP/gone.txt')",
    );
    let (_, mut stage) = stage(
        &[
            (manifest.0, &manifest.1),
            (plugin.0, &plugin.1),
            ("BP/same.txt", "b"),
            ("BP/gone.txt", "c"),
            ("notes.txt", "d"),
        ],
        r#"["probe"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;

    let packs = ["BP/a/made.json", "BP/same.txt"];
    for root in ["BP", "./BP", "BP/", ".//BP/."] {
        assert_eq!(files(&stage, root).await, packs, "{root}");
    }
    for root in ["", ".", "./"] {
        let mut walked = files(&stage, root).await;
        walked.retain(|path| !path.starts_with(".bridge"));
        assert_eq!(walked, [packs[0], packs[1], "notes.txt"], "{root}");
    }
    for file in packs {
        assert_eq!(files(&stage, file).await, [file]);
    }

    let fs = stage.fs();
    assert!(fs.exists("./BP//a/made.json".into()).await.unwrap());
    assert!(!fs.exists("./BP/gone.txt".into()).await.unwrap());
    assert_eq!(text(&stage, "./BP/a/made.json").await, "{}");
    let entries = fs.read_dir("./BP".into()).await.unwrap();
    let names: Vec<_> = entries.iter().map(|entry| &*entry.name).collect();
    assert_eq!(names, ["a", "same.txt"]);
    assert!(fs.read_dir("BP/same.txt".into()).await.is_err());
}

#[tokio::test]
async fn set_object_at_handles_globstar_and_wildcard_edge_cases() {
    let molang_lib = "function('demo.half', 'value', { return a.value / 2; });";
    let expr = "f.demo.half(4)";
    let entity = serde_json::json!({
        "top_expr": expr,
        "sequence": {".hidden": {"condition": expr}, "visible": {"condition": expr}},
        "nested": {
            "top_expr": expr,
            "deep": [{ "top_expr": expr }, null, "plain", { "other": expr }]
        },
        ".hidden": { "top_expr": expr },
        "mid": {
            "target": { "leaf": expr },
            "branch": {
                "arr": [
                    { "target": { "leaf": expr } },
                    { "target": null },
                    { "not_target": { "leaf": expr } }
                ]
            },
            "empty": {}
        },
        "end_tree": {
            "direct": expr,
            "child": { "a": expr, "list": [expr, 42] }
        },
        "indexed": [
            { "val": expr },
            { "val": expr }
        ],
        "filtered": {
            "keep_one": { "val": expr },
            "skip_two": { "val": expr }
        },
        "missing_parent": null
    });

    let plugins = serde_json::json!([
        [
            "moLang",
            {
                "include": {
                    "entity": [
                        "**/top_expr",
                        "**/sequence/*/condition",
                        "mid/**/target/leaf",
                        "end_tree/**",
                        "indexed/1/val",
                        "filtered/*{^keep_}/val",
                        "missing_parent/**/anything",
                        "nonexistent/**/target/leaf"
                    ]
                }
            }
        ]
    ])
    .to_string();

    let (_, mut stage) = stage(
        &[
            ("BP/molang/lib.molang", molang_lib),
            ("BP/entities/edge.json", &entity.to_string()),
        ],
        &plugins,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    let out = json(&stage, "BP/entities/edge.json").await;

    let expanded = |v: &serde_json::Value| {
        let s = v.as_str().expect("string");
        assert!(!s.contains("demo"), "expected expansion, got {s}");
    };
    let untouched = |v: &serde_json::Value| {
        assert_eq!(v.as_str(), Some(expr));
    };

    // A bare globstar visits descendants only.
    untouched(&out["top_expr"]);
    untouched(&out["sequence"][".hidden"]["condition"]);
    expanded(&out["sequence"]["visible"]["condition"]);
    expanded(&out["nested"]["top_expr"]);
    expanded(&out["nested"]["deep"][0]["top_expr"]);
    untouched(&out["nested"]["deep"][3]["other"]);
    untouched(&out[".hidden"]["top_expr"]);

    // `**` in middle matches 0 segments and nested arrays/objects, skipping null/non-matching keys.
    expanded(&out["mid"]["target"]["leaf"]);
    expanded(&out["mid"]["branch"]["arr"][0]["target"]["leaf"]);
    assert!(out["mid"]["branch"]["arr"][1]["target"].is_null());
    untouched(&out["mid"]["branch"]["arr"][2]["not_target"]["leaf"]);

    // The final key is literal unless it is a single star.
    untouched(&out["end_tree"]["direct"]);
    untouched(&out["end_tree"]["child"]["a"]);

    // Explicit array index and `*{regex}` wildcard.
    untouched(&out["indexed"][0]["val"]);
    expanded(&out["indexed"][1]["val"]);
    expanded(&out["filtered"]["keep_one"]["val"]);
    untouched(&out["filtered"]["skip_two"]["val"]);
}

#[tokio::test]
async fn multiple_globstars_visit_each_match_once() {
    let command = r#"
        let calls = 0
        export default defineCommand(({ name, template }) => {
            name('tick')
            template(() => [`say call_${++calls}`])
        })
    "#;
    let entity = serde_json::json!({
        "root": {
            "b": {
                "b": { "c": "tick" }
            },
            "other": { "c": "tick" },
            "slash/key": { "c": "tick" }
        },
        "ordered": {
            "first": { "c": { "c": "tick" } },
            "second": { "c": "tick" }
        }
    });
    let plugins = serde_json::json!([
        [
            "customCommands",
            { "include": { "entity": ["root/**/b/**/c", "root/**/key/c", "ordered/**/c"] } }
        ]
    ])
    .to_string();

    let (_, mut stage) = stage(
        &[
            ("BP/commands/tick.js", command),
            ("BP/entities/multi.json", &entity.to_string()),
        ],
        &plugins,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    let out = json(&stage, "BP/entities/multi.json").await;
    assert_eq!(
        out["root"]["b"]["b"]["c"],
        serde_json::json!(["say call_1"])
    );
    assert_eq!(out["root"]["other"]["c"], "tick");
    assert_eq!(out["root"]["slash/key"]["c"], "tick");
    // Replacing first.c removes the nested command before its turn.
    assert_eq!(out["ordered"]["first"]["c"], serde_json::json!([]));
    assert_eq!(
        out["ordered"]["second"]["c"],
        serde_json::json!(["say call_2"])
    );
}

#[tokio::test]
async fn json5_parsing_parity_for_host_and_fallback_constructs() {
    let jsonc_trailing = "{\r\n  // crlf line comment\r\n  \"a\": [1, 2, /* inline */ ],\n  \"b\": { \"nested\": true, },\n}";
    let json5_full = r#"{
        // comments and trailing commas
        'single': 'it\'s \x41\0',
        unquoted_key: 0x10,
        $dollar: .5,
        _under: 5.,
        plus: +42,
        neg_hex: -0x0a,
        multi: "line1\
line2",
        inf: Infinity,
        ninf: -Infinity,
        nan: NaN,
    }"#;
    let cr_comment = "// cr only\r{\"ok\": true}";
    let [manifest, plugin] = probe(
        r#"
        const full = await fileSystem.readJson('BP/entities/json5.json')
        const checks = [
            full.single === "it's A\0",
            full.unquoted_key === 16,
            full.$dollar === 0.5,
            full._under === 5,
            full.plus === 42,
            full.neg_hex === -10,
            full.multi === 'line1line2',
            full.inf === Infinity,
            full.ninf === -Infinity,
            Number.isNaN(full.nan)
        ]
        if (!checks.every(Boolean)) console.error('json5 mismatch: ' + JSON.stringify(checks))
        for (const bad of ['BP/entities/bad_comma.json', 'BP/entities/bad_comment.json', 'BP/entities/bad_split.json', 'BP/entities/empty_comment.json']) {
            try {
                await fileSystem.readJson(bad)
                console.error('accepted invalid ' + bad)
            } catch {}
        }
        "#,
    );

    let (_, mut stage) = stage(
        &[
            (manifest.0, &manifest.1),
            (plugin.0, &plugin.1),
            ("BP/entities/jsonc.json", jsonc_trailing),
            ("BP/entities/json5.json", json5_full),
            ("BP/entities/cr.json", cr_comment),
            ("BP/entities/bad_comma.json", "{,}"),
            ("BP/entities/bad_comment.json", "/* unclosed"),
            ("BP/entities/bad_split.json", "[1 /* split */ 2]"),
            ("BP/entities/empty_comment.json", "// nothing here"),
        ],
        r#"["moLang","probe"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(
        json(&stage, "BP/entities/jsonc.json").await,
        serde_json::json!({ "a": [1, 2], "b": { "nested": true } })
    );
    assert_eq!(
        json(&stage, "BP/entities/cr.json").await,
        serde_json::json!({ "ok": true })
    );
    // The 4 invalid files produce warnings in moLang and are copied verbatim;
    // `probe` emits no errors because all json5 checks passed and invalid files threw.
    for warning in stage.warnings() {
        assert!(
            !warning.contains("json5 mismatch") && !warning.contains("accepted invalid"),
            "unexpected probe failure: {warning}"
        );
    }
    assert_eq!(stage.warnings().len(), 4, "{:?}", stage.warnings());
    assert_eq!(text(&stage, "BP/entities/bad_comma.json").await, "{,}");
    assert_eq!(
        text(&stage, "BP/entities/bad_split.json").await,
        "[1 /* split */ 2]"
    );
}

fn compiler_probe(plugin: &str) -> DashStage {
    let (_, stage) = stage(
        &[
            (
                ".bridge/extensions/Probe/manifest.json",
                r#"{"compiler":{"plugins":{"probe":"probe.js"}}}"#,
            ),
            (".bridge/extensions/Probe/probe.js", plugin),
            ("BP/a.txt", "a"),
            ("BP/b.txt", "b"),
            ("BP/data/a1.json", "{}"),
        ],
        r#"["probe"]"#,
        BuildMode::Debug,
    );
    stage
}

#[tokio::test]
async fn recompiling_replaces_both_alias_indexes() {
    let mut stage = compiler_probe(
        r"export default ({compileFiles, getAliases, getAliasesWhere, console}) => {
        let version = 'old'
        return {
            read: path => path === 'BP/a.txt' ? version : undefined,
            registerAliases: (path, data) => data,
            async buildEnd() {
                version = 'new'
                await compileFiles(['BP/a.txt'], false)
                console.warn(getAliases('BP/a.txt').join(), getAliasesWhere(() => true).join())
            }
        }
    }",
    );
    sync(&mut stage).await;
    assert_eq!(stage.warnings(), ["new new"]);
}

#[tokio::test]
async fn broken_typescript_cannot_be_published_as_javascript() {
    let (_, mut stage) = stage(
        &[("BP/scripts/bad.ts", "const broken: = 1")],
        r#"["typeScript"]"#,
        BuildMode::Debug,
    );
    let error = stage
        .sync(BTreeMap::new(), &Arc::default())
        .await
        .unwrap_err();
    assert!(error.contains("BP/scripts/bad.ts"), "{error}");
}

#[tokio::test]
async fn ignored_plugins_cannot_suppress_an_output_path() {
    let mut stage = compiler_probe(
        r"export default ({getOutputPath, console}) => ({
        ignore: path => path === 'BP/a.txt',
        transformPath: () => null,
        async buildEnd() { console.warn(await getOutputPath('BP/a.txt')) }
    })",
    );
    sync(&mut stage).await;
    assert_eq!(files(&stage, "BP").await, ["BP/a.txt"]);
    assert_eq!(stage.warnings(), ["BP/a.txt"]);
}

#[tokio::test]
async fn dependencies_from_load_and_require_are_both_transformed_first() {
    let mut stage = compiler_probe(
        r"export default ({addFileDependencies}) => ({
        read: path => path,
        load(path) {
            if (path === 'BP/a.txt') addFileDependencies(path, ['BP/b.txt'])
        },
        require: path => path === 'BP/a.txt' ? ['BP/data/a1.json'] : [],
        transform: (path, data, deps) => path === 'BP/a.txt'
            ? [deps['BP/b.txt'], deps['BP/data/a1.json']].join(',')
            : data.toUpperCase()
    })",
    );
    sync(&mut stage).await;
    assert_eq!(text(&stage, "BP/a.txt").await, "BP/B.TXT,BP/DATA/A1.JSON");
}

#[tokio::test]
async fn question_mark_in_a_filename_matches_one_character() {
    let mut stage = compiler_probe(
        r"export default () => ({
        read: path => path,
        require: path => path === 'BP/a.txt' ? ['BP/data/a?.json'] : [],
        transform: (path, data, deps) => path === 'BP/a.txt' ? Object.keys(deps).join() : data
    })",
    );
    sync(&mut stage).await;
    assert_eq!(text(&stage, "BP/a.txt").await, "BP/data/a1.json");
}

#[tokio::test]
async fn generator_text_is_not_transpiled_as_typescript() {
    let (_, mut stage) = stage(
        &[("BP/functions/greet.ts", "export default 'say hello'")],
        r#"["generatorScripts","typeScript"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(
        text(&stage, "BP/functions/greet.mcfunction").await,
        "say hello"
    );
}

#[tokio::test]
async fn generator_alias_cannot_skip_unrelated_typescript_on_recompile() {
    let (_, mut stage) = stage(
        &[
            (
                ".bridge/extensions/Probe/manifest.json",
                r#"{"compiler":{"plugins":{"probe":"probe.js"}}}"#,
            ),
            (
                ".bridge/extensions/Probe/probe.js",
                r"export default ({compileFiles}) => ({
                registerAliases: path => path === 'BP/functions/greet.js' ? 'BP/scripts/main.ts' : undefined,
                async buildEnd() { await compileFiles(['BP/scripts/main.ts'], false) }
            })",
            ),
            ("BP/functions/greet.js", "export default 'say hello'"),
            ("BP/scripts/main.ts", "const x: number = 1"),
        ],
        r#"["generatorScripts","typeScript","probe"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    let script = text(&stage, "BP/scripts/main.js").await;
    assert!(script.contains("const x = 1"), "{script}");
}

#[tokio::test]
async fn plugin_regression_templates_are_omitted_unless_kept() {
    let (_, mut stage) = stage(&[
        ("BP/entities/a.js", "import { useTemplate } from '@bridge/generate'; export default await useTemplate('./base.json')"),
        ("BP/entities/base.json", r#"{"x":1}"#),
        ("BP/entities/b.js", "import { useTemplate } from '@bridge/generate'; export default await useTemplate('./kept.json', {omitTemplate:false})"),
        ("BP/entities/kept.json", r#"{"x":2}"#)
    ],r#"["generatorScripts"]"#,BuildMode::Debug);
    sync(&mut stage).await;
    assert_eq!(json(&stage, "BP/entities/a.json").await["x"], 1);
    assert_eq!(json(&stage, "BP/entities/kept.json").await["x"], 2);
    assert!(!files(&stage, "BP/entities")
        .await
        .contains(&"BP/entities/base.json".to_owned()));
}

#[tokio::test]
async fn plugin_regression_generators_can_write_empty_text() {
    let (_, mut stage) = stage(
        &[("BP/functions/empty.js", "export default ''")],
        r#"["generatorScripts"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(text(&stage, "BP/functions/empty.mcfunction").await, "");
}

#[tokio::test]
async fn plugin_regression_an_invalid_override_does_not_run_the_builtin() {
    let path = ".bridge/extensions/override/manifest.json";
    let (_, mut stage) = stage(
        &[
            (
                path,
                r#"{"compiler":{"plugins":{"simpleRewrite":"rewrite.js"}}"#,
            ),
            ("BP/functions/a.mcfunction", "say ok"),
        ],
        r#"["simpleRewrite"]"#,
        BuildMode::Debug,
    );
    let error = stage
        .sync(BTreeMap::new(), &Arc::default())
        .await
        .unwrap_err();
    assert!(error.contains(path), "{error}");
}

async fn echo_arguments(command: &str) -> String {
    let (_, mut stage)=stage(&[
        ("BP/commands/hello.js", "export default defineCommand(({name,template}) => { name('hello'); template(([first,second='end']) => ['say '+first+' '+second]) })"),
        ("BP/functions/a.mcfunction",command)
    ],r#"["customCommands"]"#,BuildMode::Debug);
    sync(&mut stage).await;
    text(&stage, "BP/functions/a.mcfunction").await
}

#[tokio::test]
async fn plugin_regression_quoted_selector_arguments_stay_whole() {
    assert_eq!(
        echo_arguments(r#"hello @a[name="A B"] next"#).await,
        r#"say @a[name="A B"] next"#
    );
    assert_eq!(
        echo_arguments(r#"hello {"text":"[A \"B\""} next"#).await,
        r#"say {"text":"[A \"B\""} next"#
    );
}

#[tokio::test]
async fn plugin_regression_final_quote_adds_no_argument() {
    assert_eq!(echo_arguments(r#"hello "A B""#).await, "say A B end");
}

#[tokio::test]
async fn plugin_regression_player_waits_for_item_templates() {
    let (_,mut stage)=stage(&[
        ("BP/components/item/foo.js", "export default defineComponent(({name,template})=>{ name('demo:foo'); template((args,{player})=>player.create({'minecraft:health':{value:12}},'minecraft:entity/components')) })"),
        ("BP/entities/player.json",r#"{"minecraft:entity":{"description":{"identifier":"minecraft:player"},"components":{}}}"#),
        ("BP/items/foo.json",r#"{"minecraft:item":{"description":{"identifier":"demo:item"},"components":{"demo:foo":{}}}}"#)
    ],ALL,BuildMode::Debug);
    sync(&mut stage).await;
    assert!(
        json(&stage, "BP/items/foo.json").await["minecraft:item"]["components"]
            .get("demo:foo")
            .is_none()
    );
    assert_eq!(
        json(&stage, "BP/entities/player.json").await["minecraft:entity"]["components"]
            ["minecraft:health"]["value"],
        12
    );
}

#[tokio::test]
async fn plugin_review_explicit_template_copies_survive_in_both_orders() {
    for plugins in [
        r#"["copy","generatorScripts"]"#,
        r#"["generatorScripts","copy"]"#,
    ] {
        let (_,mut stage)=stage(&[
            (".bridge/extensions/Copy/manifest.json", r#"{"compiler":{"plugins":{"copy":"copy.js"}}}"#),
            (".bridge/extensions/Copy/copy.js", r#"export default ({fileSystem,outputFileSystem}) => ({
                async buildEnd() {
                    await fileSystem.copyFile("BP/entities/base.json","BP/entities/backup.json",outputFileSystem)
                }
            })"#),
            ("BP/entities/a.js", "import { useTemplate } from '@bridge/generate'; export default await useTemplate('./base.json')"),
            ("BP/entities/base.json",r#"{"x":1}"#)
        ],plugins,BuildMode::Debug);
        sync(&mut stage).await;
        assert_eq!(json(&stage, "BP/entities/backup.json").await["x"], 1);
        assert!(!files(&stage, "BP/entities")
            .await
            .contains(&"BP/entities/base.json".to_owned()));
    }
}

#[tokio::test]
async fn plugin_review_a_generated_script_can_omit_its_template() {
    let (_, mut stage) = stage(
        &[
            (
                "BP/entities/many.js",
                r#"import {createCollection} from '@bridge/generate'
            const files = createCollection()
            files.add('single.js', "import {useTemplate} from '@bridge/generate'; export default await useTemplate('./base.json')")
            export default files"#,
            ),
            ("BP/entities/base.json", r#"{"x":1}"#),
        ],
        r#"["generatorScripts"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(json(&stage, "BP/entities/single.json").await["x"], 1);
    assert!(!files(&stage, "BP/entities")
        .await
        .contains(&"BP/entities/base.json".to_owned()));
}

#[tokio::test]
async fn plugin_output_keeps_a_generated_replacement_for_an_omitted_template() {
    let (_, mut stage) = stage(
        &[
            (
                "BP/entities/many.js",
                r#"import {createCollection, useTemplate} from '@bridge/generate'
            const files = createCollection()
            const base = await useTemplate('./base.json')
            files.add('base.json', {x:base.x + 1})
            export default files"#,
            ),
            ("BP/entities/base.json", r#"{"x":1}"#),
        ],
        r#"["generatorScripts"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(json(&stage, "BP/entities/base.json").await["x"], 2);
}

#[tokio::test]
async fn plugin_output_keeps_player_edits_made_before_item_collection_compilation() {
    let (_, mut stage) = stage(&[
        (".bridge/extensions/Edit/manifest.json", r#"{"compiler":{"plugins":{"edit":"edit.js"}}}"#),
        (".bridge/extensions/Edit/edit.js", r#"export default ({outputFileSystem}) => ({
            async buildEnd() {
                const path = "BP/entities/player.json"
                const player = await outputFileSystem.readJson(path)
                player.annotation = "edited"
                await outputFileSystem.writeJson(path, player)
            }
        })"#),
        ("BP/components/item/foo.js", "export default defineComponent(({name,template}) => { name('demo:foo'); template(() => {}) })"),
        ("BP/entities/player.json",r#"{"minecraft:entity":{"description":{"identifier":"minecraft:player"},"components":{}}}"#),
        ("BP/items/many.js",r#"import {createCollection} from '@bridge/generate'
            const files = createCollection()
            files.add('foo.json', {'minecraft:item':{description:{identifier:'demo:item'},components:{'demo:foo':{}}}})
            export default files"#)
    ], &ALL.replacen('[',r#"["edit","#,1), BuildMode::Debug);
    sync(&mut stage).await;
    assert_eq!(
        json(&stage, "BP/entities/player.json").await["annotation"],
        "edited"
    );
}

#[tokio::test]
async fn dash_source_float_rules_preserve_strings_and_keys() {
    let source = r#"export default ({ outputFileSystem, jsonStringifyWithFloatFix }) => ({
        buildEnd: () => outputFileSystem.writeFile('BP/numbers.json', jsonStringifyWithFloatFix({
            note: '\u0001float:hello', '\u0001float:1.0': '\u0001float:2.0',
            quoted: '"\u0001float:4.0', id: JSON.rawJSON('9007199254740993'),
            zero: Number.prototype, plain: Object.create(Number.prototype), boxed: new Number(9),
            values: [2, -3, 1.25, 1e21], unchanged: 5
        }, [{pathGlob:'values/*'}], 0))
    })"#;
    let (_, mut stage) = stage(
        &[
            (
                "extensions/Test/manifest.json",
                r#"{"compiler":{"plugins":{"test":"plugin.js"}}}"#,
            ),
            ("extensions/Test/plugin.js", source),
        ],
        r#"["test"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(
        text(&stage, "BP/numbers.json").await,
        r#"{"note":"\u0001float:hello","\u0001float:1.0":"\u0001float:2.0","quoted":"\"\u0001float:4.0","id":9007199254740993,"zero":0,"plain":{},"boxed":9,"values":[2.0,-3.0,1.25,1.0e+21],"unchanged":5}"#
    );
}

#[tokio::test]
async fn dash_source_explicit_imports_resolve_the_requested_module() {
    let (_, mut stage) = stage(
        &[
            ("extensions/Test/manifest.json", r#"{"compiler":{"plugins":{"test":"plugin.js"}}}"#),
            ("extensions/Test/plugin.js", "import {word} from './util.js'
             export default ({outputFileSystem}) => ({buildEnd: () => outputFileSystem.writeFile('BP/word.txt', word)})"),
            ("extensions/Test/util.js", "export const word = 'requested'"),
            ("extensions/Test/util.js.ts", "export const word = 'other'"),
        ],
        r#"["test"]"#, BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(text(&stage, "BP/word.txt").await, "requested");
}

#[tokio::test]
async fn dash_source_water_and_cubemaps_have_distinct_file_types() {
    let (_, mut stage) = stage(
        &[
            ("extensions/Test/manifest.json", r#"{"compiler":{"plugins":{"test":"plugin.js"}}}"#),
            ("extensions/Test/plugin.js", "export default ({fileType,outputFileSystem}) => ({
               buildEnd: () => outputFileSystem.writeFile('BP/types.txt', ['RP/water/a.json','RP/cubemaps/a.json'].map(path => fileType.getId(path)).join(','))
             })"),
        ],
        r#"["test"]"#, BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(
        text(&stage, "BP/types.txt").await,
        "waterSettings,cubemapSettings"
    );
}

#[tokio::test]
async fn dash_source_particle_expressions_expand_custom_molang() {
    let (_, mut stage) = stage(
        &[
            (
                "BP/molang/lib.molang",
                "function('demo.half', 'value', { return a.value / 2; });",
            ),
            (
                "RP/particles/p.json",
                r#"{"particle_effect":{"components":{
            "minecraft:emitter_initialization":{"per_update_expression":"f.demo.half(4)"},
            "minecraft:particle_motion_dynamic":{"rotation_acceleration":"f.demo.half(4)"},
            "minecraft:particle_appearance_tinting":{"color":{"interpolant":"f.demo.half(4)"}}
        }}}"#,
            ),
        ],
        r#"["moLang"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    let particle = json(&stage, "RP/particles/p.json").await;
    let components = &particle["particle_effect"]["components"];
    for value in [
        &components["minecraft:emitter_initialization"]["per_update_expression"],
        &components["minecraft:particle_motion_dynamic"]["rotation_acceleration"],
        &components["minecraft:particle_appearance_tinting"]["color"]["interpolant"],
    ] {
        assert!(!value.as_str().unwrap().contains("demo"), "{particle}");
    }
}

#[tokio::test]
async fn dash_source_geometry_arrays_expand_bone_bindings() {
    let (_, mut stage) = stage(
        &[
            (
                "BP/molang/lib.molang",
                "function('demo.half', 'value', { return a.value / 2; });",
            ),
            (
                "RP/models/model.json",
                r#"{"minecraft:geometry":[{"bones":[{"binding":"f.demo.half(4)"}]}]}"#,
            ),
        ],
        r#"["moLang"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    let model = json(&stage, "RP/models/model.json").await;
    let binding = model["minecraft:geometry"][0]["bones"][0]["binding"]
        .as_str()
        .unwrap();
    assert!(!binding.contains("demo"), "{binding}");
}

#[tokio::test]
async fn dash_source_missing_raw_json_only_blocks_numbers_that_need_a_decimal() {
    let source = r#"export default ({ jsonStringifyWithFloatFix }) => ({
        buildEnd() {
            const rawJSON = JSON.rawJSON
            try {
                JSON.rawJSON = undefined
                const rules = [{ pathGlob: 'value' }]
                const ordinary = jsonStringifyWithFloatFix({value: 1.25, other: 2}, rules, 0)
                if (ordinary !== '{"value":1.25,"other":2}') throw new Error(ordinary)
                jsonStringifyWithFloatFix({value: 2}, rules, 0)
            } finally {
                JSON.rawJSON = rawJSON
            }
        }
    })"#;
    let (_, mut stage) = stage(
        &[
            (
                "extensions/Test/manifest.json",
                r#"{"compiler":{"plugins":{"test":"plugin.js"}}}"#,
            ),
            ("extensions/Test/plugin.js", source),
        ],
        r#"["test"]"#,
        BuildMode::Debug,
    );
    let error = stage
        .sync(BTreeMap::new(), &Arc::default())
        .await
        .unwrap_err();
    assert!(error.contains("Firefox 135"), "{error}");
}

async fn compiled_particle_expression(expression: &str) -> String {
    let source =
        serde_json::json!({"particle_effect":{"curves":{"v.curve":{"input": expression}}}})
            .to_string();
    let (_, mut stage) = stage(
        &[
            (
                "BP/molang/lib.molang",
                "function('double','x',{return a.x*2;});function('inv','x',{return 1/a.x;});function('first','x','y',{return a.x;});function('pick','x','y',{return a.x?2:a.y;});",
            ),
            ("RP/particles/test.json", &source),
        ],
        r#"["moLang"]"#,
        BuildMode::Debug,
    );
    sync(&mut stage).await;
    json(&stage, "RP/particles/test.json").await["particle_effect"]["curves"]["v.curve"]["input"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn dash_output_keeps_loop_breaks() {
    let source = "loop(3,{v.x=v.x+1;break;});return v.x;";
    assert_eq!(compiled_particle_expression(source).await, source);
}

#[tokio::test]
async fn dash_output_keeps_subtraction_order() {
    let source = "return v.x-2-3;";
    assert_eq!(compiled_particle_expression(source).await, source);
}

#[tokio::test]
async fn dash_output_keeps_independent_random_calls() {
    for op in ["-", "+"] {
        let source = format!("return math.random(0,1){op}math.random(0,1);");
        assert_eq!(compiled_particle_expression(&source).await, source);
    }
}

#[tokio::test]
async fn dash_output_groups_custom_function_arguments() {
    assert_eq!(
        compiled_particle_expression("f.double(v.x+1)").await,
        "((v.x+1)*2)"
    );
    assert_eq!(
        compiled_particle_expression("f.inv(1/v.x*2)").await,
        "(1/(1/v.x*2))"
    );
}

#[tokio::test]
async fn dash_output_blobs_and_files_snapshot_their_byte_ranges() {
    let (_, mut stage) = stage(
        &[
            ("extensions/Test/manifest.json", r#"{"compiler":{"plugins":{"test":"plugin.js"}}}"#),
            ("extensions/Test/plugin.js", "export default ({outputFileSystem}) => ({
               async buildEnd() {
                 const bytes = Uint8Array.of(65,66,67)
                 const blob = new Blob([bytes.subarray(1,2)])
                 bytes.buffer.slice = null
                 const file = new File([bytes.buffer, blob, new DataView(bytes.buffer, 2, 1)], 'data')
                 bytes.fill(88)
                 await outputFileSystem.writeFile('BP/bytes.txt',file)
                 await outputFileSystem.writeFile('BP/number.txt',new Blob([42]))
               }
             })"),
        ],
        r#"["test"]"#, BuildMode::Debug,
    );
    sync(&mut stage).await;
    assert_eq!(text(&stage, "BP/bytes.txt").await, "ABCBC");
    assert_eq!(text(&stage, "BP/number.txt").await, "42");
}

#[tokio::test]
async fn dash_player_arguments_keep_every_caller_temporary() {
    assert_eq!(
        compiled_particle_expression("t.x=2;t.y=4;return f.double(t.x+t.y);").await,
        "t.x=2;t.y=4;return ((t.x+t.y)*2);"
    );
}

#[tokio::test]
async fn dash_player_warns_when_a_collection_item_changes_an_already_compiled_player() {
    let (_, mut stage) = stage(&[
        ("BP/components/item/foo.js", "export default defineComponent(({name,template}) => { name('demo:foo'); template((args,{player}) => player.create({late:true})) })"),
        ("BP/entities/player.json",r#"{"minecraft:entity":{"description":{"identifier":"minecraft:player"},"components":{}}}"#),
        ("BP/items/many.js",r#"import {createCollection} from '@bridge/generate'
            const files = createCollection()
            files.add('foo.json', {'minecraft:item':{description:{identifier:'demo:item'},components:{'demo:foo':{}}}})
            export default files"#)
    ], ALL, BuildMode::Debug);
    sync(&mut stage).await;
    assert!(
        stage
            .warnings()
            .iter()
            .any(|message| message.contains("demo:item")
                && message.contains("player was already compiled")),
        "{:?}",
        stage.warnings()
    );
}

#[tokio::test]
async fn dash_player_skips_unused_function_arguments() {
    assert_eq!(
        compiled_particle_expression("f.first(2,v.actor->q.has_any_tag('foo'))").await,
        "2"
    );
}

#[tokio::test]
async fn dash_player_skips_discarded_function_branches() {
    assert_eq!(
        compiled_particle_expression("f.pick(1,v.actor->q.has_any_tag('foo'))").await,
        "2"
    );
}

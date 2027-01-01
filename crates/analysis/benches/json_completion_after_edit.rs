//! One keystroke, then JSON completion, as an editor sends them.
//!
//! Each iteration applies a ranged `didChange` and asks for completion at the
//! cursor, like the browser and desktop language servers do per keystroke.
//! The fixture follows the editor latency harness: an entity with 8 or 400
//! components, optionally inside a project with 1,500 more entities and
//! functions. Transport, worker scheduling and response encoding are excluded.
use std::hint::black_box;
use std::time::{Duration, Instant};

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion};
use lsp_types::{CompletionContext, CompletionTriggerKind, Position};
use salp_analysis::{Analysis, DocumentContentChange, WorkspaceFileEntry, WorkspaceSnapshot};

const ROOT: &str = "file:///json-completion-bench";
const URI: &str = "file:///json-completion-bench/BP/entities/open.json";

fn entity(index: usize, components: usize) -> String {
    let lines = (0..components)
        .map(|number| {
            format!("      \"minecraft:health\": {{ \"value\": {number}, \"max\": 20 }},\n")
        })
        .collect::<String>();
    format!(
        "{{\n  \"format_version\": \"1.21.0\",\n  \"minecraft:entity\": {{\n    \"description\": {{\"identifier\":\"demo:entity_{index}\",\"is_spawnable\":true,\"is_summonable\":true}},\n    \"components\": {{\n{lines}      \"minecraft:physics\": {{}}\n    }}\n  }}\n}}\n"
    )
}

/// The open document and the line its edits go on, just above `physics`.
fn fixture(components: usize, project_files: usize) -> (Analysis, String, u32) {
    let source = entity(99_999, components);
    let mut files = vec![WorkspaceFileEntry {
        bytes: None,
        path: "BP/entities/open.json".into(),
        source: source.clone().into(),
    }];
    for index in 0..project_files {
        files.push(WorkspaceFileEntry {
            bytes: None,
            path: format!("BP/entities/entity_{index}.json"),
            source: entity(index, 8).into(),
        });
        files.push(WorkspaceFileEntry {
            bytes: None,
            path: format!("BP/functions/f_{index}.mcfunction"),
            source: format!("say {index}\nfunction f_{}\n", (index + 1) % project_files).into(),
        });
    }
    let mut analysis = Analysis::try_new().expect("analysis");
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: ROOT.into(),
            config_source: r#"{"name":"Bench","namespace":"demo","targetVersion":"1.21.0","packs":{"behaviorPack":"BP"}}"#.into(),
            files,
            revision: 0,
        })
        .expect("project");
    // A blank line above `physics` is where each keystroke lands.
    let anchor = source.find("      \"minecraft:physics\"").expect("physics");
    let mut opened = source;
    opened.insert(anchor, '\n');
    let line = opened[..anchor].matches('\n').count() as u32;
    analysis.open_document(URI.into(), "json".into(), 1, opened.clone(), true);
    (analysis, opened, line)
}

fn replace_line(analysis: &mut Analysis, version: i32, line: u32, previous: &str, next: &str) {
    let change = analysis
        .prepare_document_change(
            URI,
            version,
            vec![DocumentContentChange {
                range: Some(((line, 0), (line, previous.encode_utf16().count() as u32))),
                text: next.into(),
            }],
        )
        .expect("change");
    analysis.apply_document_change(change, true);
}

fn json_completion_after_edit(c: &mut Criterion) {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let mut group = c.benchmark_group("json_completion_after_edit");
    group.sample_size(20);
    group.warm_up_time(Duration::from_millis(500));
    group.measurement_time(Duration::from_secs(3));
    let trigger = CompletionContext {
        trigger_kind: CompletionTriggerKind::TRIGGER_CHARACTER,
        trigger_character: Some("\"".into()),
    };
    let invoked = CompletionContext {
        trigger_kind: CompletionTriggerKind::INVOKED,
        trigger_character: None,
    };
    // A typed quote opens a property key; a letter extends a partial key.
    let cases = [
        ("quote", ["      ", "      \""], &trigger),
        (
            "identifier",
            ["      \"minecraft:pus", "      \"minecraft:push"],
            &invoked,
        ),
    ];
    for (components, project_files) in [(8, 0), (400, 0), (400, 1_500)] {
        let (mut analysis, _, line) = fixture(components, project_files);
        let mut version = 1;
        let mut current = String::new();
        for (name, [before, typed], context) in cases {
            let id = format!("{name}/{components}c_{project_files}f");
            group.bench_function(BenchmarkId::from_parameter(id), |b| {
                b.iter(|| {
                    version += 1;
                    replace_line(&mut analysis, version, line, &current, before);
                    version += 1;
                    replace_line(&mut analysis, version, line, before, typed);
                    current = typed.to_owned();
                    let position = Position::new(line, typed.encode_utf16().count() as u32);
                    let (items, _) = analysis
                        .completion_items_at(URI, position, Some(context), false)
                        .expect("completion");
                    assert!(!items.is_empty());
                    black_box(items)
                });
            });
        }
    }
    group.finish();
}

/// A file of the project changes, then an open entity lists the members of a
/// `minecraft:healable` item, two of which name the project's 1,500 items:
/// the keys completion offers, and the model of an editor form. Each edit
/// renames an entity, which those members don't name, or an item. The model of
/// a flipbook, which can show each of 10,000 texture files, follows both.
fn json_members_after_project_edit(c: &mut Criterion) {
    const TYPED: &str = "BP/entities/typed.json";
    const SHOWN: &str = "BP/entities/shown.json";
    const FLIPBOOKS: &str = "RP/textures/flipbook_textures.json";
    let item = |name: &str| {
        format!(
            r#"{{"format_version":"1.21.50","minecraft:item":{{"description":{{"identifier":"demo:{name}"}},"components":{{}}}}}}"#
        )
    };
    let file = |path: String, source: String| WorkspaceFileEntry {
        bytes: None,
        path,
        source: source.into(),
    };
    let entity = |name: &str, item: &str| {
        format!(
            r#"{{"format_version":"1.21.130","minecraft:entity":{{"description":{{"identifier":"demo:{name}"}},"components":{{"minecraft:healable":{{"items":[{{{item}}}]}}}}}}}}"#
        )
    };
    let typed = entity("typed", r#""r""#);
    let shown = entity("shown", r#""item":"apple""#);
    let mut files = vec![
        file(TYPED.into(), typed.clone()),
        file(SHOWN.into(), shown.clone()),
        file(FLIPBOOKS.into(), "[{}]".into()),
    ];
    files.extend((0..10_000).map(|index| {
        let path = format!("RP/textures/items/item_{index}.png");
        file(path, String::new())
    }));
    files.extend((0..1_500).map(|index| {
        let name = format!("item_{index}");
        file(format!("BP/items/{name}.json"), item(&name))
    }));
    let mut analysis = Analysis::try_new().expect("analysis");
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: ROOT.into(),
            config_source: r#"{"name":"Bench","namespace":"demo","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#
                .into(),
            files,
            revision: 0,
        })
        .expect("project");
    let [typed_uri, shown_uri, flipbooks_uri] =
        [TYPED, SHOWN, FLIPBOOKS].map(|path| format!("{ROOT}/{path}"));
    let position = Position::new(0, typed.find("r\"}]").expect("key") as u32 + 1);
    analysis.open_document(typed_uri.clone(), "json".into(), 1, typed, false);
    analysis.open_document(shown_uri.clone(), "json".into(), 1, shown, false);
    analysis.open_document(
        flipbooks_uri.clone(),
        "json".into(),
        1,
        "[{}]".into(),
        false,
    );
    let pointer = "/minecraft:entity/components/minecraft:healable/items/0";
    let models = [
        ("keys", None),
        ("model", Some((&shown_uri, pointer, 1_500))),
        ("files", Some((&flipbooks_uri, "/0", 10_000))),
    ];

    let other = |step: u32| {
        let name = format!("renamed_{step}");
        ("BP/entities/other.json", entity(&name, ""))
    };
    let named = |step: u32| ("BP/items/item_0.json", item(&format!("renamed_{step}")));
    type Edit<'a> = &'a dyn Fn(u32) -> (&'static str, String);
    let edits: [(&str, Edit); 2] = [("entity", &other), ("item", &named)];
    let mut group = c.benchmark_group("json_members_after_project_edit");
    group.sample_size(20);
    group.warm_up_time(Duration::from_millis(500));
    group.measurement_time(Duration::from_secs(3));
    let mut step = 0;
    for (name, edit) in edits {
        for (request, model) in models {
            let id = format!("{name}/{request}");
            group.bench_function(BenchmarkId::from_parameter(id), |b| {
                b.iter_custom(|iterations| {
                    let mut elapsed = Duration::ZERO;
                    for _ in 0..iterations {
                        step += 1;
                        let (path, source) = edit(step);
                        analysis.apply_workspace_file_change(path, Some(&source), None);
                        analysis.commit_project_now();
                        // The first request after an edit updates the index,
                        // whatever it asks.
                        black_box(
                            analysis
                                .schema_values("bedrock/schema/general/reference/identifiers.json"),
                        );
                        let started = Instant::now();
                        if let Some((uri, pointer, names)) = model {
                            let mut job = analysis
                                .prepare_json_editor_models(uri, vec![pointer.into()], false, false)
                                .expect("model");
                            assert!(job.run_next().expect("model"));
                            let model = job.models()[0].as_ref().expect("model");
                            let mut members = model.properties.iter();
                            assert!(members.any(|member| member.value_options.len() >= names));
                        } else {
                            let (items, _) = analysis
                                .completion_items_at(&typed_uri, position, None, false)
                                .expect("completion");
                            let mut items = black_box(items).into_iter();
                            assert!(items.any(|item| item.label == "result_item"));
                        }
                        elapsed += started.elapsed();
                    }
                    elapsed
                });
            });
        }
    }
    group.finish();
}

criterion_group!(
    benches,
    json_completion_after_edit,
    json_members_after_project_edit
);
criterion_main!(benches);

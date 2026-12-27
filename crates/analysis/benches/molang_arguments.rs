//! Public embedded-argument requests over retained project JSON documents.
//! Completion resets only the host snapshot outside timing to avoid result-cache hits.
use std::{cell::RefCell, hint::black_box, time::Duration};

use criterion::{criterion_group, criterion_main, BatchSize, BenchmarkId, Criterion};
use lsp_types::{
    GotoDefinitionParams, HoverParams, ReferenceContext, ReferenceParams, TextDocumentIdentifier,
    TextDocumentPositionParams,
};
use salp_analysis::{Analysis, WorkspaceFileEntry, WorkspaceSnapshot};
use salp_text::LineIndex;
use serde_json::json;

const ROOT: &str = "file:///molang-argument-bench";
const URI: &str = "file:///molang-argument-bench/RP/entity/demo.json";

fn fixture(count: usize, expression: &str) -> (Analysis, String, TextDocumentPositionParams) {
    let properties = (0..count).map(|i| (format!("demo:property_{i:04}"), json!({"type":"enum","values":(0..16).map(|j|format!("choice_{j:02}")).collect::<Vec<_>>(),"default":"choice_00","client_sync":true}))).collect::<serde_json::Map<_,_>>();
    let actor = json!({"format_version":"1.21.130","minecraft:entity":{"description":{"identifier":"demo:actor","properties":properties}}}).to_string();
    let source = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:actor","scripts":{"pre_animation":[expression]}}}}).to_string();
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: ROOT.into(),
            config_source: r#"{"name":"bench","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#
                .into(),
            files: vec![
                WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/demo.json".into(),
                    source: actor.into(),
                },
                WorkspaceFileEntry {
                    bytes: None,
                    path: "RP/entity/demo.json".into(),
                    source: source.clone().into(),
                },
            ],
            revision: 0,
        })
        .unwrap();
    analysis.open_document(URI.into(), "json".into(), 1, source.clone(), false);
    let offset = source.find(expression).unwrap() + expression.len();
    let position = TextDocumentPositionParams {
        text_document: TextDocumentIdentifier {
            uri: URI.parse().unwrap(),
        },
        position: LineIndex::new(&source).position(&source, offset),
    };
    (analysis, source, position)
}

fn benchmarks(c: &mut Criterion) {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let mut group = c.benchmark_group("molang_arguments");
    for count in [128, 2048] {
        for (label, expression) in [
            ("names", "q.property('demo:property_".to_owned()),
            (
                "comparison",
                format!("q.property('demo:property_{:04}') == '", count - 1),
            ),
        ] {
            let (analysis, source, position) = fixture(count, &expression);
            let analysis = RefCell::new(analysis);
            assert!(!analysis
                .borrow()
                .completion_items_at(URI, position.position, None, false)
                .unwrap()
                .0
                .is_empty());
            group.bench_with_input(BenchmarkId::new(label, count), &count, |b, _| {
                b.iter_batched(
                    || {
                        analysis.borrow_mut().open_document(
                            URI.into(),
                            "json".into(),
                            1,
                            source.clone(),
                            false,
                        );
                    },
                    |()| {
                        black_box(analysis.borrow().completion_items_at(
                            URI,
                            position.position,
                            None,
                            false,
                        ))
                    },
                    BatchSize::PerIteration,
                );
            });
        }
        let expression = format!("q.property('demo:property_{:04}')", count - 1);
        let (analysis, source, mut position) = fixture(count, &expression);
        position.position = LineIndex::new(&source).position(
            &source,
            source
                .find(&format!("demo:property_{:04}", count - 1))
                .unwrap()
                + 4,
        );
        let hover = HoverParams {
            text_document_position_params: position.clone(),
            work_done_progress_params: Default::default(),
        };
        let definition = GotoDefinitionParams {
            text_document_position_params: position.clone(),
            work_done_progress_params: Default::default(),
            partial_result_params: Default::default(),
        };
        let references = ReferenceParams {
            text_document_position: position,
            context: ReferenceContext {
                include_declaration: true,
            },
            work_done_progress_params: Default::default(),
            partial_result_params: Default::default(),
        };
        assert_eq!(analysis.references(references.clone()).len(), 2);
        assert!(analysis.hover(hover.clone()).is_some());
        assert!(analysis.definition(definition.clone()).is_some());
        group.bench_with_input(BenchmarkId::new("hover", count), &count, |b, _| {
            b.iter(|| black_box(analysis.hover(hover.clone())))
        });
        group.bench_with_input(BenchmarkId::new("definition", count), &count, |b, _| {
            b.iter(|| black_box(analysis.definition(definition.clone())))
        });
        group.bench_with_input(BenchmarkId::new("references", count), &count, |b, _| {
            b.iter(|| black_box(analysis.references(references.clone())))
        });
    }
    group.finish();
}

fn short_names(c: &mut Criterion) {
    let mut group = c.benchmark_group("short_names");
    for (count, owners) in [(1_000, 1), (2_000, 1), (4_000, 1), (4_000, 64)] {
        let mut animations = json!({"walk":"animation.demo.walk"});
        let mut controllers = json!({});
        for id in 0..4 {
            let name = format!("controller.animation.demo.{id}");
            animations[format!("step{id}")] = json!(name);
            controllers[name] =
                json!({"states":{"default":{"animations":vec!["walk"; count / 4]}}});
        }
        let source = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
            "identifier":"demo:actor","animations":animations
        }}})
        .to_string();
        let data =
            json!({"format_version":"1.10.0","animation_controllers":controllers}).to_string();
        let mut files = vec![
            WorkspaceFileEntry {
                bytes: None,
                path: "RP/entity/demo.json".into(),
                source: source.clone().into(),
            },
            WorkspaceFileEntry {
                bytes: None,
                path: "RP/animation_controllers/demo.json".into(),
                source: data.into(),
            },
        ];
        files.extend((1..owners).map(|id| {
            WorkspaceFileEntry {
                bytes: None,
                path: format!("RP/entity/demo{id}.json"),
                source: source
                    .replace("demo:actor", &format!("demo:actor{id}"))
                    .into(),
            }
        }));
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: ROOT.into(),
                config_source: r#"{"name":"bench","packs":{"resourcePack":"RP"}}"#.into(),
                files,
                revision: 0,
            })
            .unwrap();
        let at = source.find("\"walk\"").unwrap() + 2;
        analysis.open_document(URI.into(), "json".into(), 1, source, false);
        let params: ReferenceParams = serde_json::from_value(json!({
            "textDocument":{"uri":URI}, "position":{"line":0,"character":at},
            "context":{"includeDeclaration":false}
        }))
        .unwrap();
        let locations = analysis.references(params.clone());
        assert_eq!(locations.len(), count);
        assert!(locations
            .windows(2)
            .all(|pair| pair[0].range.end < pair[1].range.start));
        let method = if owners == 1 {
            "references"
        } else {
            "shared_references"
        };
        group.bench_with_input(BenchmarkId::new(method, count), &count, |b, _| {
            b.iter(|| black_box(analysis.references(params.clone())))
        });
    }
    group.finish();
}

criterion_group! { name = benches; config = Criterion::default().sample_size(20).warm_up_time(Duration::from_millis(200)).measurement_time(Duration::from_millis(500)); targets = benchmarks, short_names }
criterion_main!(benches);

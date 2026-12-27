//! Requests inside the commands and Molang of a large JSON document.
//!
//! Finding what is under the cursor and mapping it back to the document must
//! not cost more with every command the document holds.
use std::{cell::RefCell, hint::black_box, sync::atomic::AtomicBool, sync::Arc, time::Duration};

use criterion::{criterion_group, criterion_main, BatchSize, Criterion};
use lsp_types::{HoverParams, Position, TextDocumentIdentifier, TextDocumentPositionParams};
use salp_analysis::{run_semantic_tokens, Analysis};
use salp_text::LineIndex;

const STATES: usize = 500;
const CONTROLLER: &str = "file:///bench/BP/animation_controllers/large.json";
const FUNCTION: &str = "file:///bench/BP/functions/large.mcfunction";

/// One command and one Molang condition in each state.
fn controller() -> String {
    let states = (0..STATES)
        .map(|index| {
            format!(
                "        \"state_{index}\": {{\n          \"on_entry\": [\"/tag @s add state_{index}\"],\n          \"transitions\": [{{ \"default\": \"query.is_on_ground && variable.next == {index}\" }}]\n        }}"
            )
        })
        .collect::<Vec<_>>()
        .join(",\n");
    format!(
        "{{\n  \"format_version\": \"1.10.0\",\n  \"animation_controllers\": {{\n    \"controller.animation.demo.large\": {{\n      \"states\": {{\n{states}\n      }}\n    }}\n  }}\n}}\n"
    )
}

fn function() -> String {
    (0..2_000)
        .map(|index| format!("tellraw @a {{\"rawtext\":[{{\"text\":\"line {index}\"}}]}}\n"))
        .collect()
}

fn position(source: &str, needle: &str, after: usize) -> Position {
    LineIndex::new(source).position(source, source.find(needle).expect("needle") + after)
}

fn benchmarks(c: &mut Criterion) {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let (controller, function) = (controller(), function());
    let mut analysis = Analysis::try_new().expect("analysis");
    let open = |analysis: &mut Analysis, uri: &str| {
        let (language, source) = match uri {
            FUNCTION => ("mcfunction", &function),
            _ => ("json", &controller),
        };
        analysis.open_document(uri.into(), language.into(), 1, source.clone(), false);
    };
    open(&mut analysis, CONTROLLER);
    open(&mut analysis, FUNCTION);
    let analysis = RefCell::new(analysis);

    let mut group = c.benchmark_group("embedded_positions");
    group
        .warm_up_time(Duration::from_secs(1))
        .measurement_time(Duration::from_secs(3))
        .sample_size(20);
    for (name, range) in [
        ("tokens/full", None),
        ("tokens/viewport", Some(((1_000, 0), (1_050, 0)))),
    ] {
        assert!(!analysis
            .borrow()
            .semantic_token_data(CONTROLLER, range)
            .is_empty());
        group.bench_function(name, |b| {
            b.iter_batched(
                || {
                    analysis
                        .borrow_mut()
                        .prepare_semantic_tokens(
                            CONTROLLER,
                            name.into(),
                            range,
                            Arc::new(AtomicBool::new(false)),
                        )
                        .expect("job")
                },
                |job| black_box(run_semantic_tokens(job)),
                BatchSize::SmallInput,
            )
        });
    }
    for (name, uri, position) in [
        (
            "command",
            CONTROLLER,
            position(&controller, "/tag @s add state_450", 3),
        ),
        (
            "json_argument",
            FUNCTION,
            position(&function, "\"text\":\"line 1800\"", 2),
        ),
    ] {
        let params = HoverParams {
            text_document_position_params: TextDocumentPositionParams {
                text_document: TextDocumentIdentifier {
                    uri: uri.parse().expect("uri"),
                },
                position,
            },
            work_done_progress_params: Default::default(),
        };
        assert!(analysis.borrow().hover(params.clone()).is_some(), "{name}");
        group.bench_function(format!("hover/{name}"), |b| {
            b.iter(|| black_box(analysis.borrow().hover(params.clone())))
        });
        let complete = || {
            analysis
                .borrow()
                .completion_items_at(uri, position, None, false)
                .expect("document")
        };
        assert!(!complete().0.is_empty(), "{name}");
        group.bench_function(format!("completion/{name}"), |b| {
            // Reopened outside the timing, so results are never cached ones.
            b.iter_batched(
                || {
                    let mut analysis = analysis.borrow_mut();
                    open(&mut analysis, uri);
                    // Embedded languages are found once per version.
                    let _ = analysis.semantic_token_data(uri, None);
                },
                |()| black_box(complete()),
                BatchSize::PerIteration,
            )
        });
    }
    group.finish();
}

criterion_group!(benches, benchmarks);
criterion_main!(benches);

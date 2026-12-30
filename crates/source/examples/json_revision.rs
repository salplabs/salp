//! Time a complete edit through source inputs and the tracked JSON query.
use salp_source::{json_parse, Database, ParseBase, SourceInputs};
use std::{hint::black_box, sync::Arc, time::Instant};

fn main() {
    let old: Arc<str> = format!(
        "[{}{}]",
        r#"{"id":"demo:moth","value":12},"#.repeat(20000),
        r#"{"id":"demo:tail"}"#
    )
    .into();
    for (edit, tail) in [("replace", "sail"), ("insert", "tails")] {
        let new: Arc<str> = old.replace("tail", tail).into();
        for warm in [false, true] {
            let mut elapsed = 0;
            for i in 0..6 {
                let mut db = Database::new().with_editor_tokens();
                let mut inputs = SourceInputs::new();
                inputs.set_disk(&mut db, "bench.json", Some(old.clone().into()));
                let file = inputs.file("bench.json").unwrap();

                let parse = json_parse(&db, file);
                if warm {
                    black_box(parse.tokens().unwrap().tokens());
                }
                let next = &new;
                let start = Instant::now();
                let base = ParseBase::json(parse.document().clone(), parse.tokens().cloned());
                inputs.set_revision_after(&mut db, "bench.json", next.clone().into(), Some(base));
                let result = json_parse(&db, file);
                black_box(result.reparsed_bytes().unwrap());
                if warm {
                    black_box(result.tokens().unwrap().tokens());
                }
                if i > 0 {
                    elapsed += start.elapsed().as_nanos();
                }
                assert_eq!(result.document().source(), next.as_ref());
            }
            println!(
                "source-{edit}-{} {}",
                if warm { "warm" } else { "cold" },
                elapsed / 5
            );
        }
    }
}

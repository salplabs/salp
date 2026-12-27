//! Run in release mode. This exercises the public matcher over deterministic
//! minified Unicode JSON and ordinary project files, with no timing assertions.
use salp_workspace::{find_in_documents, SearchDocument, SearchQuery};
use std::{
    hash::{Hash, Hasher},
    hint::black_box,
    time::Instant,
};

fn fixture(name: &str) -> Vec<SearchDocument> {
    match name {
        "ordinary_10k" => (0..10_000).map(|index| SearchDocument {
            path: format!("BP/entities/e-{index}.json"),
            source: format!(r#"{{"minecraft:entity":{{"description":{{"identifier":"demo:needle{index}"}}}}}}"#),
        }).collect(),
        "minified_256k" | "minified_1m" => {
            let size = if name == "minified_256k" { 256 * 1024 } else { 1024 * 1024 };
            let mut source = String::from("{\"values\":[");
            while source.len() < size {
                source.push_str("\"😀é");
                source.push_str(&"x".repeat(if name == "minified_1m" { 8178 } else { 1010 }));
                source.push_str("needle\",");
            }
            source.push_str("null]}");
            vec![SearchDocument { path: "BP/minified.json".into(), source }]
        }
        _ => panic!("unknown fixture"),
    }
}
fn main() {
    let case = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "ordinary_10k".into());
    let samples: usize = std::env::args()
        .nth(2)
        .map(|x| x.parse().unwrap())
        .unwrap_or(7);
    let documents = fixture(&case);
    let query = SearchQuery {
        pattern: "needle".into(),
        ..Default::default()
    };
    let reference = find_in_documents(&documents, &query, 0).unwrap();
    let mut hasher = std::hash::DefaultHasher::new();
    for hit in &reference {
        (
            &hit.path,
            hit.line,
            hit.column,
            hit.end_column,
            &hit.preview,
        )
            .hash(&mut hasher);
    }
    let signature = hasher.finish();
    let matches = reference.len();
    let preview_bytes: usize = reference.iter().map(|hit| hit.preview.len()).sum();
    drop(reference);
    for _ in 0..2 {
        black_box(find_in_documents(&documents, &query, 0).unwrap());
    }
    for sample in 0..samples {
        let start = Instant::now();
        let result = find_in_documents(&documents, &query, 0).unwrap();
        let elapsed = start.elapsed().as_secs_f64() * 1_000.0;
        assert_eq!(result.len(), matches);
        black_box(&result);
        println!("{{\"case\":\"{case}\",\"sample\":{sample},\"ms\":{elapsed:.6},\"matches\":{matches},\"previewBytes\":{preview_bytes},\"signature\":{signature}}}");
    }
}

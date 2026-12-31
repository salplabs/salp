// Shared inputs for parser parity and parse/drop measurements: the Molang in
// Salp's data as of December 2026. A copy, so that new data never changes them.
fn inputs() -> Vec<String> {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/support/corpus.json");
    serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
}

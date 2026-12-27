// Shared deterministic inputs for parser parity and parse/drop measurements.
fn inputs() -> Vec<String> {
    fn strings(value: &serde_json::Value, out: &mut std::collections::BTreeSet<String>) {
        match value {
            serde_json::Value::String(text)
                if text.len() < 16384
                    && ["query.", "variable.", "math.", "q.", "v."]
                        .iter()
                        .any(|needle| text.contains(needle)) =>
            {
                out.insert(text.clone());
            }
            serde_json::Value::Object(map) => {
                for value in map.values() {
                    strings(value, out);
                }
            }
            serde_json::Value::Array(values) => {
                for value in values {
                    strings(value, out);
                }
            }
            _ => {}
        }
    }
    let mut out = std::collections::BTreeSet::new();
    let mut stack =
        vec![std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../bedrock/bedrock_data")];
    let mut files = 0;
    while let Some(path) = stack.pop() {
        if path.is_dir() {
            stack.extend(
                std::fs::read_dir(path)
                    .unwrap()
                    .map(|entry| entry.unwrap().path()),
            );
        } else if path
            .extension()
            .is_some_and(|ext| ext == "json" || ext == "jsonc")
        {
            let source = std::fs::read_to_string(path).unwrap();
            if let Some(root) = salp_json::JsonDocument::parse(source.as_str()).root() {
                strings(&root.to_value(), &mut out);
            }
            files += 1;
        }
    }
    assert!(files > 500, "bundled corpus is required");
    out.into_iter().collect()
}

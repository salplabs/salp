//! The IDE applies jigsaw assembly's block-state table from a generated copy;
//! this keeps the copy current.

#[test]
fn generated_block_state_table_is_current() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/ide-runtime/src/generated/blockStates.json");
    let table = format!(
        "{}\n",
        serde_json::to_string_pretty(&salp_bedrock_formats::block_state::block_state_table())
            .unwrap()
    );
    if std::env::var_os("SALP_REGENERATE").is_some() {
        std::fs::write(&path, &table).unwrap();
    }
    assert_eq!(
        std::fs::read_to_string(&path).unwrap_or_default(),
        table,
        "blockStates.json is stale; run SALP_REGENERATE=1 cargo test -p salp_world --test block_state_table"
    );
}

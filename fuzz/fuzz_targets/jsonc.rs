#![no_main]

use libfuzzer_sys::fuzz_target;

fuzz_target!(|source: &[u8]| {
    if let Ok(source) = std::str::from_utf8(source) {
        let _ = salp_json::parse_jsonc(source);
        let _ = salp_json::parse_transformer_statements(source);
    }
});

//! Regenerate the `@salpland/protocol` reader fixtures:
//! `cargo run --locked -p salp_json --example json_buffer_fixtures`.
//!
//! The reader tests import `fixtures/jsonBufferFixtures.ts`: each fixture
//! source with its document buffer and the value the Rust document
//! materializes. It sits with the fixtures so the formatter leaves it as
//! generated.

use std::path::Path;

fn main() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/protocol/src/fixtures");
    let module = salp_json::document::buffer::javascript_reader_fixtures(&dir);
    std::fs::write(dir.join("jsonBufferFixtures.ts"), module).expect("write fixture module");
}

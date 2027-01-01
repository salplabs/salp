#![no_main]
//! Edits, clones and drops of shared texts equal the same on plain strings.
//! The steps are in the test that shares this model.

#[path = "../../crates/revision/tests/model/mod.rs"]
mod model;

libfuzzer_sys::fuzz_target!(|data: &[u8]| model::run(data));

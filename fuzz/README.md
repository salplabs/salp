# Salp fuzz targets

These targets are outside the Cargo workspace. They run with
[`cargo fuzz`](https://github.com/rust-fuzz/cargo-fuzz) on nightly Rust, from the
root of the repository:

```sh
cargo install cargo-fuzz
cargo +nightly fuzz run revision -- -max_total_time=60
```

| Target | What it checks |
|---|---|
| `jsonc` | The JSON parser accepts any text without panicking |
| `reparse` | An edit of a JSON, command or `.lang` document equals a full parse |
| `molang` | The Molang parser accepts any text without panicking |
| `archive` | The ZIP reader accepts any bytes without panicking |
| `revision` | Edits, clones, drops and reads of the shared text type match a `String` |
| `zstd` | The zstd decoder matches the C library for valid and damaged frames |

`cargo test-crate salp_revision --test random` runs `revision` on fixed random
inputs without a fuzzer. Path containment and graph cycles have property tests in
their own crates.

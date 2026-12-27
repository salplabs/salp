# Salp fuzz targets

These targets are intentionally outside the Cargo workspace and are run with
`cargo fuzz` on nightly Rust. They exercise the parser, evaluator, and archive
boundaries that receive untrusted project data:

```text
cargo fuzz run jsonc
cargo fuzz run molang
cargo fuzz run archive
```

CI can schedule these targets with a bounded time budget and retain crashing
inputs as artifacts. Path containment and graph-cycle properties remain covered
by the native property tests in the corresponding crates.

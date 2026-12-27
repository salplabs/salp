# Molang benchmarks

The package microbenchmarks prepare the Rust compiler automatically:

```sh
pnpm --filter @salpland/molang bench
```

Preparation uses Cargo incremental freshness and preserves the generated file when
its bytes are unchanged. For explicit offline preparation, run
`pnpm -C packages/molang build:compiler --offline`.

The shared corpus in `testdata/molang/benchmark.json` covers instruction parsing,
full execution, retained compilation, property reads, calls, arithmetic and loops.

## Original TypeScript comparison

The paired comparison against the former TypeScript implementation (commit
`4e9b3bf47b5884ebdf47ce2a638ce7766d871542`) was a one-off harness; it remains in
git history before the tooling cleanup.

Rust (`salp_molang_compiler`) is the only Molang parser. Both execution
strategies link the same cached Rust instructions: uncached execution walks them
once with the tree interpreter, and compiled execution builds JavaScript closures.
Package microbenchmarks include host linking, cold compilation plus first
execution, direct compiled execution, and uncached interpretation for every shared
corpus size. Rerun them on each target engine before making performance claims.

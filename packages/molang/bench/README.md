# Molang benchmarks

```sh
pnpm --filter @salplabs/molang bench
```

This builds the Rust compiler first. `testdata/molang/benchmark.json` has the expressions.

Rust (`salp_molang_compiler`) is the only parser. JavaScript then runs its instructions in one of two ways: it walks them once, or compiles them into closures and keeps those. The benchmark measures both. Results differ between browsers and Node, so measure where the code will run.

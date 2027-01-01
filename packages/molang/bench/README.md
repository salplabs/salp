# Molang benchmarks

```sh
pnpm --filter @salplabs/molang bench
```

Builds the Rust compiler (`salp_molang_compiler`) and measures the expressions in `testdata/molang/benchmark.json`. JavaScript either interprets the compiled instructions once or converts them to closures, which are kept. The benchmark measures both. Results differ between browsers and Node.

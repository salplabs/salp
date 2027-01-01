# Script bundler

Compiles and bundles JavaScript and TypeScript with Oxc, on all platforms including the browser. The `script` loader in `salp_std` finds the entries in manifests, and the project writes the files. See the [user docs](../../apps/site/content/docs/4.configuration/4.script-bundling.md) for supported syntax.

```rust,ignore
let compiled = bundle(fs, entry, source_bytes, &BundleOptions::default(), sources).await?;
```

Write `compiled.code` and all files in `compiled.chunks` together. `compiled.dependencies` lists the inputs that require a new build.

## Rules

- The bundler preserves the order of imports and events and doesn't wrap scripts in `system.run` or `worldLoad`. Since version 2 of the script API, some code only works during early execution.
- Static imports are linked into one file. Entries with dynamic imports, top-level `await`, `import.meta`, direct `eval`, JSON, or namespaces used as values need native modules and get files in `__salp_chunks/`. Merging them would change the execution order.
- Bindings stay live, including in circular imports, and accessing a variable before its initialization still throws. Entries with cycles or chunks are therefore minified without compression.
- `import(variable)` includes every file it could refer to: all of `scripts`, or those allowed by `BundleOptions.dynamic_imports`. A new file there rebuilds the entry.
- Packages, including linked ones, must be inside the project. CommonJS, Node modules and polyfills aren't supported.
- Source maps use `salp:///` with project paths and include the sources.

## Incremental builds

A build session caches the results per module. Module interfaces don't include bodies or maps, so editing a function doesn't affect importing modules. Names in chunks depend only on their own module. Export resolution and the final file are computed per entry.

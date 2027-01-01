# Script bundler

Compiles and bundles JavaScript and TypeScript with Oxc, on every platform and in the browser. It knows nothing about the rest of Salp: the `script` loader in `salp_std` finds entries in manifests, and the project writes the files. The [public page](../../apps/site/content/docs/4.configuration/4.script-bundling.md) says what users can write.

```rust,ignore
let compiled = bundle(fs, entry, source_bytes, &BundleOptions::default(), sources).await?;
```

Write `compiled.code` and every file in `compiled.chunks` together. `compiled.dependencies` says when to build again.

## Rules

- **Minecraft decides when code runs.** Salp keeps the order of imports and events, and never wraps a script in `system.run` or `worldLoad`. Since version 2 of the script API, it matters what runs early.
- **One file where possible, native modules where not.** Plain imports are linked into one file. Dynamic imports, top-level `await`, `import.meta`, direct `eval`, JSON and namespaces used as values need real modules, so those entries get files in `__salp_chunks/`. Merging them would change when code runs.
- **Bindings stay live,** also in circular imports, and a variable used too early still fails as it should. For this, entries with cycles or chunks are minified without compression.
- **`import(variable)` ships every file it could mean:** all of `scripts`, or what `BundleOptions.dynamic_imports` allows. Only running them is lazy. A new file there builds the entry again.
- **Packages have to be inside of the project,** also linked ones. CommonJS, Node's modules and polyfills aren't supported.
- **Source maps use `salp:///` with paths in the project,** and contain the sources.

## Builds that continue

A build session keeps the results of each module. Interfaces don't include bodies or maps, so editing a function leaves the modules that import it alone. Names in chunks only depend on their own module, so a new file doesn't change the others. Which binding an export leads to, and the final file, are worked out per entry.

# salp_bundler

Portable JavaScript/TypeScript compilation and ESM bundling on the Oxc stack.
The crate uses `salp_fs::ProjectFs` and optional frozen `SourceLookup` inputs. It
has no runtime dependency on Salp's pipeline, project, service, or JavaScript runtime.

```rust,ignore
use salp_bundler::{bundle, BundleOptions};

let compiled = bundle(fs, entry, source_bytes, &BundleOptions::default(), sources).await?;
// Publish compiled.code / compiled.map and every compiled.chunks output
// through the same output transaction.
// compiled.dependencies drives invalidation; compiled.bundled_sources identifies
// authored modules whose separate outputs should be suppressed.
```

- `oxc_resolver` resolves installed npm packages, conditional exports, aliases,
  TypeScript configuration, extension aliases, and native package symlinks.
- Oxc parses and transpiles each source. The linker uses semantic binding IDs
  to combine static ESM graphs without capturing shadowed locals.
- Live imports, named/default exports, re-exports, and namespace imports are
  supported, including circular imports and cyclic barrels. Export bindings are
  resolved before emission; namespace getters exist before module evaluation.
  Functions remain hoisted, `var` starts undefined, and lexical bindings retain
  their temporal dead zones.
- Optional final minification and composed source maps use Oxc. Cyclic graphs
  use syntax minification without compression to retain TDZ errors. Authored map
  sources use project-relative `salp:///` URIs and include source content.

The caller supplies runtime externals and owns manifest discovery, package
installation, build sessions, output paths, and output publication. Salp's
manifest-aware `script` loader is an adapter in `salp_std`.

Graphs using internal namespace imports/re-exports, dynamic imports,
top-level await/for-await, runtime `export *`,
`import.meta`, direct eval, or JSON imports emit native ESM chunks under
`__salp_chunks/<entry-output-hash>/`. The entry keeps its configured output path.
Every source has one stable chunk identity within the entry graph. Minecraft owns
lazy evaluation, async dependency scheduling, namespace objects, live bindings,
error propagation, failed-import caching, and native namespace reflection. Chunks and their source maps are
returned in `Bundle.chunks`; the caller must publish/prune them with the entry.
Release output uses syntax minification without compression for these graphs.

Literal dynamic imports use the same resolver as static imports, including npm
packages and aliases. Relative template/concatenation imports discover matching
TS/JS/JSON files under their fixed directory prefix. Runtime-variable imports
capture the containing Minecraft `scripts` tree (or the module directory when
there is no `scripts` ancestor), plus already resolved module paths and configured
runtime externals. Dispatch evaluates the argument once and returns native import
promises; unknown names reject. Candidate files remain lazy. Discovery includes
editor-only sources through `SourceLookup.paths`, prunes generated chunks,
packages and Git metadata, and detects directory symlink loops. Newly added or
removed candidates invalidate the entries whose recorded candidate directories
include those paths.

JSON modules expose a single default export and use `JSON.parse` to preserve
object data, including `__proto__` keys. JSON import attributes are consumed when
rewriting requests to the compiled JavaScript chunks. `import.meta` remains
host-owned and therefore identifies the emitted chunk. Direct eval keeps the
original module scope and local names.

CommonJS and Node/browser polyfills remain out of scope. Non-script asset formats
other than JSON are not module inputs. The same engine compiles for the existing
`wasm32-unknown-unknown` browser target without Rolldown or WASI.

The linker follows the separation of export binding and code emission used in
[Rolldown's linking stage](https://github.com/rolldown/rolldown/blob/main/crates/rolldown/src/stages/link_stage/bind_imports_and_exports.rs),
implemented independently on Oxc. Runtime imports share canonical binding names,
so re-exporting the same Minecraft binding through multiple barrels does not
create a false ambiguity.

The runtime scope is Minecraft Script API projects: ESM application code and
portable npm dependencies, with Minecraft modules supplied by the host. There
are no Node/browser polyfills. Bundling preserves authored startup and event
registration order and does not wrap execution in `system.run` or `worldLoad`.
Minecraft's [v2 early-execution promise handling](https://learn.microsoft.com/en-us/minecraft/creator/documents/scripting/v2-overview?view=minecraft-bedrock-stable)
is a reason to keep module evaluation with the host. Eagerly merging dynamic
module bodies, or serializing independent async dependencies into one script,
would change initialization timing. Native ESM chunks preserve that behavior
without a JavaScript module scheduler inside Salp.

The standalone API remains usable without a database. `bundle_with_compiler`
accepts a host query adapter: the retained Salp session supplies its existing
`SourceCapture`, while filesystem observations stay in the asynchronous prepare
phase. `ModuleOptions::compile`, `emit_bundle_with_chunks`, `native_chunk_inputs` and
`emit_chunk` operate on owned values. The database retains module/entry/chunk
input identities and updates them through Salsa setters, so watch edits reuse
unchanged compilation and native emission without accumulating a new interned
chunk key for every source revision. Native emission requests use local route
numbering and stable per-module helper names; adding a peer does not invalidate
unrelated static chunks. `LinkQueries` provides retained normalization, interface
analysis and linked-body stages for both flat linking and native validation.
Interface results omit bodies and maps, allowing their values to backdate across
body-only edits. Linked bodies depend on the module's own source and relevant
binding surfaces. Export-group resolution and final flat emission remain
entry-scoped. Typed artifacts feed the project's existing output transaction.

Eager module registries support `import.meta.globEager(patterns)` and
`import.meta.glob(patterns, { eager: true })`, including literal arrays, negative
patterns, project-root paths and named export selection. Expansion and directory
observations happen during prepare; emission sees ordinary static ESM imports.
Matched sources are compiled and shipped, with eager host evaluation. See
[script bundling](../../apps/site/content/docs/4.configuration/4.script-bundling.md) for the supported subset.

Computed `import()` compiles and ships the entire captured candidate set and its
transitive imports; only runtime evaluation is lazy. `BundleOptions.dynamic_imports`
can restrict capture to explicit project-relative source paths. Template wildcard
segments exclude `/`; explicit eager glob `**` supports recursive discovery.
Resolver diagnostics use project-relative paths. Package symlinks must stay inside
the project root, including `npm link` and `file:` dependencies.

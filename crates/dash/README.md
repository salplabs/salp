# Dash compiler

bridge.'s Dash compiler, which runs before the Salp build.

```text
authored files -> DashStage -> compiled packs (a ProjectFs) -> the Salp build
```

`DashStage::sync` compiles the packs, and `DashStage::fs` serves the result in
place of the authored packs. `salp_project`, `salp_pipeline` and `salp_std` must
not depend on this crate (checked by `salp_architecture`). `salp_service` creates
a stage if `ProjectConfig::runs_dash` returns true.

Each run compiles everything. Salp compares the output with the previous one and
builds only the files that changed.

## The port

`js/` is a port of [dash-compiler](https://github.com/bridge-core/dash-compiler)
0.13.0, reduced to a full build that returns its outputs. It stays in JavaScript
because plugins share objects with the compiler. The native build compiles the
generated `dash.js` module to QuickJS bytecode. The bundle is in Git so that Oxc
doesn't have to be built for the host. After editing `js/` or changing the
bundler, run `SALP_UPDATE_DASH=1 cargo test-crate salp_dash --lib bundle_matches_sources`
and commit the updated bundle. The same test checks it without the variable.

The browser's build worker imports the original modules instead
(`packages/ide-runtime/src/wasmArtifacts.ts`). `js/host.ts` defines the host
functions for both.

The output must match Dash's byte for byte, with these exceptions:

- `buildEnd` hooks run sequentially. In Dash they run concurrently, so files from
  generator scripts can miss Molang scripts and the files of their components.
- Scenes from `dialogueScene()` are written. Dash stores and looks them up under
  different names and never writes them.
- `contentsFile` does nothing. In Dash it overwrites other files with the list.
- `jsonStringifyWithFloatFix` converts all matching numbers, Dash only the first.
- Outputs keep their path in the pack. Writes to the folders of Dash's own layouts
  are mapped back to it.
- Plugins and project scripts that cannot run fail the build.
- Scripts can use `module.exports`, as the Firework extension does. Dash doesn't
  define `module`.

`js/tables.ts` holds the file types, command and Molang locations of
[editor-packages](https://github.com/bridge-core/editor-packages), and
`js/vendor/molang.js` is `@bridge-editor/molang` 2.0.2 with local fixes to bound both
dice functions to 1,024 rolls, preserve loop breaks and arithmetic order, keep
independent samples and group custom function arguments. All three projects use the MIT license.
See `js/LICENSE` and `js/vendor/LICENSE.molang`.

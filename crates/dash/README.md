# Dash compiler

bridge.'s Dash compiler, which runs before the Salp build.

```text
authored files -> DashStage -> compiled packs (a ProjectFs) -> the Salp build
```

`DashStage::sync` compiles the packs, and `DashStage::fs` serves the result in
place of the authored packs. Nothing after it knows about Dash, and nothing in
`salp_project`, `salp_pipeline` or `salp_std` may depend on this crate
(`salp_architecture` checks this). `salp_service` creates a stage only when
`ProjectConfig::runs_dash` says so.

A run always compiles everything. Salp compares the result with the last one and
continues from the files that changed, so there is no second incremental build to
keep correct.

## The port

`js/` is a port of [dash-compiler](https://github.com/bridge-core/dash-compiler)
0.13.0, reduced to a full build that returns its outputs. It is JavaScript
because its plugins share objects with the compiler. The native build compiles
the generated `dash.js` module to QuickJS bytecode. Keeping this bundle in Git
avoids building Oxc again for the host. After editing `js/` or changing the
bundler, run `SALP_UPDATE_DASH=1 cargo test-crate salp_dash --lib bundle_matches_sources`
and commit the updated bundle. The same test checks it without the variable.

The browser's build worker imports the original modules instead
(`packages/ide-runtime/src/wasmArtifacts.ts`). `js/host.ts` is what they need
from either of them.

It matches Dash's output byte for byte. Keep it that way, except for these:

- `buildEnd` hooks run one after another. Dash runs them at once, so files from
  generator scripts can miss Molang scripts and the files of their components.
- Scenes from `dialogueScene()` are written. Dash looks them up under another name
  than it stored them, so they never reach the pack.
- `contentsFile` does nothing. Dash's writes the list over other files.
- `jsonStringifyWithFloatFix` treats all numbers its rules match; Dash's only
  the first.
- Outputs keep their path in the pack. Writes to the folders Dash's own layouts
  use are mapped back to it.
- Plugins and project scripts that cannot run fail the build.
- Scripts can export with `module.exports`, as the Firework extension does.
  Dash has no `module`, so they fail there.

`js/tables.ts` holds the file types, command and Molang locations of
[editor-packages](https://github.com/bridge-core/editor-packages), and
`js/vendor/molang.js` is `@bridge-editor/molang` 2.0.2 with local fixes to bound both
dice functions to 1,024 rolls, preserve loop breaks and arithmetic order, keep
independent samples and group custom function arguments. All three projects use the MIT license.
See `js/LICENSE` and `js/vendor/LICENSE.molang`.

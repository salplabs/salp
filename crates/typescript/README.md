# TypeScript checker

Embeds [tsrs](https://github.com/oxc-project/tsrs), a TypeScript checker in Rust, on every platform and in the browser. Builds don't use it. They compile TypeScript with Oxc.

## Rules

- **The checker sees a frozen copy of the project.** It reads no files, uses no network, and never runs code of the project. Salp collects the sources, settings and types first, and keeps a checker until one of them changes.
- **`tsconfig.json` goes before `jsconfig.json`.** Without either, TypeScript is checked strictly. JavaScript is only checked for syntax, unless it asks for more with `// @ts-check` or `checkJs`.

## Standard library

`build.rs` packs TypeScript's `lib.*.d.ts` files, each on its own. `src/library.rs` unpacks one when it is read, and keeps nothing. `lib.webworker.d.ts` refers to `lib.dom.d.ts`, because they share most of their text. Files stay identical to the originals, so positions are right.

The `noembed` feature of `tsrs_vfs` drops a second copy of them. Don't turn it off.

## Types from npm

Salp doesn't contain Minecraft's types. It finds imported packages, takes their versions from manifests and `package.json`, and downloads what isn't installed.

- Installed types always win. Nothing is written into the project, and no install script runs.
- Archives are checked, limited in size, and only types and `package.json` are kept.
- They are cached by package and exact version, in one folder per Minecraft version, or `npm` for everything else: in `<data_root>/cache/script_types`, or in the browser's own storage. Cached versions work offline.
- `x.y.z-beta` in a manifest means the build for the project's `targetVersion`, or the closest one with a warning. Without a `targetVersion`, it's the latest stable version in Salp's data.

`SALP_TYPESCRIPT_NPM_SMOKE=1 pnpm package:wasm` tests real downloads in the finished WebAssembly. It needs the network, so it doesn't run by default.

tsrs and the standard library are under Apache 2.0. Their licenses are in `licenses/`, and packaging copies them next to the WebAssembly.

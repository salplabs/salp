# TypeScript checker

Embeds [tsrs](https://github.com/oxc-project/tsrs), a TypeScript checker in Rust, on all platforms including the browser. Builds compile TypeScript with Oxc and don't use it.

## Rules

- The checker runs on an immutable copy of the project. It doesn't read files, use the network or run project code. Salp collects the sources, settings and types and reuses the checker until one of them changes.
- `tsconfig.json` takes precedence over `jsconfig.json`. Without either, TypeScript is checked in strict mode. JavaScript gets syntax checks only, unless `// @ts-check` or `checkJs` enables more.

## Standard library

`build.rs` compresses TypeScript's `lib.*.d.ts` files individually, and `src/library.rs` decompresses them when they are read, without caching. `lib.webworker.d.ts` is stored relative to `lib.dom.d.ts`, because they share most of their text. The files are identical to the originals, so positions match.

The `noembed` feature of `tsrs_vfs` must stay enabled. It removes a second copy of these files.

## Types from npm

Salp doesn't include Minecraft's types. It collects imported packages, reads their versions from manifests and `package.json`, and downloads missing ones.

- Installed types take precedence. Nothing is written to the project, and install scripts don't run.
- Archives are verified and limited in size. Only types and `package.json` are kept.
- They are cached by package and exact version, in one folder per Minecraft version or in `npm` for other packages, below `<data_root>/cache/script_types` or in the browser's storage. Cached versions work offline.
- `x.y.z-beta` in a manifest selects the build for the project's `targetVersion`, or the closest one with a warning. Without a `targetVersion`, it selects the latest stable version in Salp's data.

`SALP_TYPESCRIPT_NPM_SMOKE=1 pnpm package:wasm` tests real downloads in the finished WebAssembly. It needs the network and is disabled by default.

tsrs and the standard library are licensed under Apache 2.0. Packaging copies the licenses in `licenses/` next to the WebAssembly.

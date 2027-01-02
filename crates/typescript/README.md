# TypeScript checker

Embeds [tsrs](https://github.com/oxc-project/tsrs), a TypeScript checker in Rust, on all platforms including the browser. Builds compile TypeScript with Oxc and don't use it.

## Rules

- The checker runs on an immutable copy of the project. It doesn't read files, use the network or run project code. Salp collects the sources, settings and types and reuses the checker until one of them changes.
- `tsconfig.json` takes precedence over `jsconfig.json`. Without either, TypeScript is checked in strict mode. JavaScript gets syntax checks only, unless `// @ts-check` or `checkJs` enables more.

## Projects

`src/projects.rs` divides the scripts into one TypeScript project for each behavior pack, one for generators and extension hooks, and one for each config of the user that selects other scripts. Their generated configs extend the user's config.

The same configs and the types are written to `salp/.local/types` for other editors and `tsc -b`, so paths in the checker and on the disk are the same. Only TypeScript's own libraries in `libs/` exist just in the checker. `src/editor_config.rs` checks that the user's `tsconfig.json` references this folder.

A test compares the checker with `tsc -b` from `node_modules`.

## Standard library

`build.rs` compresses TypeScript's `lib.*.d.ts` files individually, and `src/library.rs` decompresses them when they are read, without caching. `lib.webworker.d.ts` is stored relative to `lib.dom.d.ts`, because they share most of their text. The files are identical to the originals, so positions match.

The `noembed` feature of `tsrs_vfs` must stay enabled. It removes a second copy of these files.

## Types from npm

Salp doesn't include Minecraft's types. The `dependencies` of a pack's manifest select its Minecraft modules. Other packages come from imports, with their versions from `package.json`.

- Installed types take precedence. Install scripts don't run.
- Archives are verified and limited in size. Only types and `package.json` are kept.
- They are cached by package and exact version, in one folder per Minecraft version or in `npm` for other packages, below `<data_root>/cache/script_types` or in the browser's storage. Cached versions work offline.
- `x.y.z-beta` in a manifest selects the build for the project's `targetVersion`, and reports an error if that Minecraft version has a different beta. Without a `targetVersion`, it selects the latest stable version in Salp's data.
- The selected version is cached too, so types only change after an update in the settings or with another manifest version or `targetVersion`.

`SALP_TYPESCRIPT_NPM_SMOKE=1 pnpm package:wasm` tests real downloads in the finished WebAssembly. It needs the network and is disabled by default.

tsrs and the standard library are licensed under Apache 2.0. Packaging copies the licenses in `licenses/` next to the WebAssembly.

# Portable JavaScript and TypeScript analysis

`salp_typescript` embeds [oxc-project/tsrs](https://github.com/oxc-project/tsrs)
at `a4d40558433b227e46cd036814cb5d3ea891f815`. The checker and language service
run in Rust on native hosts and `wasm32-unknown-unknown`. Builds continue to use
oxc for TypeScript transpilation. The tsrs dependency requires Rust 1.99.

The host captures project sources, JSON configuration, package metadata and
installed declarations through `ProjectFs`. The engine sees an immutable virtual
filesystem. It neither executes project code nor installs packages. Analysis
reuses a checker until the capture or an editor overlay changes. Configuration
and dependency declarations participate in lint cache invalidation.

Root `tsconfig.json` takes precedence over `jsconfig.json`. The CLI runs the same
checker through `salp check --category language`. Without a configuration, Salp uses
strict ES2022/ESNext, Bundler resolution, `allowJs`, `noEmit` and `skipLibCheck`.
TypeScript is checked strictly. JavaScript keeps syntax diagnostics and language
features without requiring type annotations; opt in to JavaScript type checking
with `// @ts-check` or `checkJs: true` in `tsconfig.json`/`jsconfig.json`. JSDoc
still supplies types for completion and hover. Configured include/exclude, paths,
extends and installed types are resolved from the capture. Generated Salp output
and cache directories are excluded during capture.

## Standard library

`build.rs` takes TypeScript's `lib.*.d.ts` files from the pinned tsrs crate and
stores each as a zstd frame of its own. `src/library.rs` decodes a file with
`salp_zstd` when the compiler or editor reads it, and keeps no decoded copy.
`lib.webworker.d.ts` is mostly text from `lib.dom.d.ts`, so its frame refers to
that file. Every file, its comments and its positions stay identical to
upstream, and no `lib` option is removed. The `noembed` feature of `tsrs_vfs`
only drops the second, plain copy: Salp never reads libraries from disk.

## On-demand npm declarations

Minecraft declarations are not embedded in Salp. The asynchronous acquisition
layer discovers imported packages, selects versions from pack manifests and
nearest package dependency declarations, and downloads missing types from the
npm registry. Installed project declarations take precedence. Declaration
imports and package dependencies are followed without executing package code
or install scripts.

Registry metadata resolves each request to an exact version. Downloaded npm
archives are integrity checked, inspected in memory, and limited by size and
safe relative paths. Only declaration files and package metadata enter the
checker's immutable virtual filesystem. A reserved virtual provenance record
allows later edits to replace previously acquired versions while preserving
actual installed declarations; no acquisition files are written into projects.

Rust handles fetching and filesystem caching on both targets: native uses HTTP
and `<data_root>/cache/script_types`; WASM calls browser Fetch and OPFS APIs directly
from the existing language worker. No JavaScript acquisition bridge or extra
browser worker is required. Cache entries are keyed by package name and exact
version, in one partition per Minecraft build (`stable_1.21.90`, like the
vanilla packs) or `npm` for metadata and packages not tied to a game version.
A manifest's `x.y.z-beta` selects the build for the project's `targetVersion`,
or the closest build with a warning; a stable target only uses a preview build
when npm has no stable build. Without a `targetVersion`, the latest stable version
in `minecraftVersions.json` of Salp's data selects it, without a warning.
Cache hits work offline. Metadata/selector caches preserve resolution
without mixing package versions; failures leave missing imports diagnosable
and can be retried when online. The pure checker itself performs no network or
cache I/O. Tests use explicit declaration fixtures or fake acquisition hosts.

Run `SALP_TYPESCRIPT_NPM_SMOKE=1 pnpm package:wasm` to validate actual npm
downloads, OPFS cache reuse, completion, navigation and diagnostics in compiled
WASM. The network smoke is opt-in so ordinary packaging and IDE startup do not
download declaration packages before a project needs them.

The tsrs checker and its TypeScript standard library use Apache-2.0; upstream
licenses and notices are in `licenses/LICENSE.tsrs` and `licenses/NOTICE.tsrs`.
WASM packaging includes these notices beside the workspace artifact.

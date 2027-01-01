# Contributing to Salp

## Set up

You need Git, Rust through `rustup`, Node.js and `pnpm`. The repository pins the versions.

On Windows, run `node .github/scripts/fetch-crates.mjs` before your first `cargo` command. Otherwise Cargo stops with "path too long", because Oxc's repository has very long file names. `pnpm dev`, `pnpm dev:desktop` and the build commands do this on their own.

```sh
pnpm install --frozen-lockfile
cargo seed           # optional: reuse compiled crates from another worktree
cargo bedrock-data   # get and compile the data that Salp loads
```

If `pnpm` fails with `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`, run `npm install -g corepack@latest` and `corepack enable`.

## Run it

| Command               | What starts                                                   |
| --------------------- | ------------------------------------------------------------- |
| `cargo run -- <args>` | CLI                                                           |
| `pnpm dev`            | App in the browser, <http://127.0.0.1:3000>                   |
| `pnpm dev:desktop`    | Desktop app. It also uses port 3000, so stop `pnpm dev` first |
| `pnpm dev:site`       | Website and docs, <http://localhost:3001>                     |
| `pnpm dev:ui`         | Gallery of UI components, <http://127.0.0.1:3002>             |

`pnpm build` builds the browser app and the website, and `pnpm build:desktop` builds the desktop app.

## Check your change

Run the checks for the crate or package you changed:

```sh
cargo check-crate <crate>
cargo test-crate <crate> --lib <filter>
cargo fmt --all
cargo lint

pnpm -C <package-dir> typecheck
pnpm -C <package-dir> test <test-file>
pnpm exec vp check --fix <paths>     # format and lint
```

`pnpm verify` runs larger groups of checks, the same ones CI uses:

```sh
pnpm verify quick
pnpm verify full --area <area>       # tools, architecture, rust, ide, desktop or vscode
pnpm verify full --dry-run           # only show the commands
```

## Rust builds

- Use `cargo check-crate` and `cargo test-crate` instead of `cargo check -p` and `cargo test -p`. They compile dependencies once for all crates; plain `-p` compiles them again for each crate. Use `-p` for release builds, benchmarks and a crate's own features.
- If you add a dependency that several crates use with different features, add it to `crates/dev_features` too.
- `--profile fast-release` gives you an optimized build that rebuilds in seconds. It can be up to 10% slower than `--release`, so use `cargo bench` to decide whether a change is faster.
- Set `CARGO_PROFILE_DEV_OPT_LEVEL=0` to step through code in a debugger.

## Update Oxc

Salp uses [our fork of Oxc](https://github.com/salplabs/oxc). Its `salp` branch is a commit of Oxc plus a few of our own, each of which puts code that Salp never runs behind a feature. To move to a newer Oxc, rebase that branch in a clone of the fork:

```sh
git remote add upstream https://github.com/oxc-project/oxc
git fetch upstream
git rebase --onto <new-oxc-commit> <old-oxc-commit> salp
cargo test -p oxc_transformer -p oxc_formatter
cargo check -p oxc_transformer -p oxc_formatter --no-default-features
git tag salp-<date>
git push --force-with-lease origin salp salp-<date>
```

The tag keeps the commit that this version of Salp needs after the next rebase. Then put the new commit in all three `rev` fields in `Cargo.toml`, run `cargo check` there and in `fuzz` to update both lockfiles, and test the `bundler` and `typescript` crates.

## Unsafe code and untrusted input

The text type in `salp_revision` needs `unsafe` code to edit large texts in place. The comment at each block names the rule it relies on. After changing it, run its tests in [Miri](https://github.com/rust-lang/miri), which finds undefined behavior and data races:

```sh
rustup toolchain install nightly --component miri,rust-src
cargo +nightly miri test -p salp_revision
```

Miri tries one order of threads per run. `MIRIFLAGS=-Zmiri-many-seeds=0..32` tries more of them.

The [fuzz targets](fuzz/README.md) cover the same text type and the parsers and decoders that read files we did not write.

## Data

Schemas, commands and everything else Salp knows about Minecraft live in [`salplabs/data`](https://github.com/salplabs/data). To change only data, you don't need this repository: [follow its guide](https://github.com/salplabs/data/blob/main/CONTRIBUTING.md).

`data.json` pins the commit that Salp uses. `cargo bedrock-data` downloads it once for all worktrees, compiles it and links it at `packages/data/source`. After that, it works offline.

To build Salp with your own checkout, create `data.local.json`, which Git ignores:

```json
{ "path": "../data" }
```

Then run `cargo bedrock-data`, and again after each change. Builds, tests and the app all use that folder. Salp tells you when the compiled file is out of date. Delete `data.local.json` to go back to the pinned commit.

Once your change is on `main` of the data, move the pin and commit `data.json`:

```sh
cargo bedrock-data --pin                      # the newest commit on main
cargo bedrock-data --pin <branch or commit>   # to test an open pull request
pnpm -C packages/ide-runtime generate         # if the icon of a file type changed
```

A pull request can pin data that isn't merged yet, for example to run the tests. Pin a commit on `main` before you merge it.

To use a different compiled file, set `SALP_BEDROCK_DATA` to its path. An installed `salp` looks for the file beside its binary:

```sh
cargo install --path crates/cli --locked
cargo bedrock-data --out-dir "${CARGO_HOME:-$HOME/.cargo}/bin"
salp check-data
```

## WebAssembly

```sh
pnpm build:wasm                 # for development
pnpm build:wasm --release       # for production
pnpm verify:wasm                # build and test the package
```

Release builds use the pinned Binaryen `wasm-opt` to remove duplicate functions, and `scripts/order.mjs` puts similar ones next to each other so that they compress better. The first build downloads Binaryen. Package verification [runs editing and build sessions](packages/salp-wasm/smoke/session.mjs) on the generated workspace engine.

Compare the compressed files before and after you change the optimization passes: `-Os` can make them larger. Our web app ships the workspace engine [as a gzip file](docs/web-deployment.md#prepare).

## Speed and size

Work for one edit must not grow with the file or the project, and everything we ship has a size limit. [CLI and IDE backend performance](docs/backend-performance.md) and [UI performance](docs/ui-performance.md) have the goals, the commands to measure them, and what to do [when a size limit fails](docs/backend-performance.md#size).

## Conventions

- [Architecture](docs/architecture.md) explains how the parts fit together. [docs/README.md](docs/README.md) lists the other developer docs.
- User docs live in `apps/site/content/docs/`.
- Commit messages and PR titles are [conventional commits](https://www.conventionalcommits.org), such as `fix(lint): …`. Use `upd:` for changes to existing behavior.
- Write tools in Rust or Node, next to the code they serve. Python is not allowed, and shell scripts only for installers and small launchers.
- Hide formatting commits from `git blame` with `git config blame.ignoreRevsFile .git-blame-ignore-revs`.

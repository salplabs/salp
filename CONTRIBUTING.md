# Contributing to Salp

## Set up

You need Git, Rust through `rustup`, Node.js and `pnpm`. The repository pins the versions.

On Windows, run `node .github/scripts/fetch-crates.mjs` before your first `cargo` command. Cargo fails with "path too long" otherwise, because of long file names in Oxc's repository. `pnpm dev`, `pnpm dev:desktop` and the build commands include this step.

```sh
pnpm install --frozen-lockfile
cargo seed           # optional: reuse compiled dependencies from another worktree
cargo bedrock-data   # download and compile Salp's data
```

If `pnpm` fails with `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`, run `npm install -g corepack@latest` and `corepack enable`.

## Run

| Command | Starts |
| --- | --- |
| `cargo run -- <args>` | CLI |
| `pnpm dev` | App in the browser, <http://127.0.0.1:3000> |
| `pnpm dev:desktop` | Desktop app. Uses port 3000 as well, so stop `pnpm dev` first |
| `pnpm dev:site` | Website and docs, <http://localhost:3001> |
| `pnpm dev:ui` | Gallery of UI components, <http://127.0.0.1:3002> |

`pnpm build` builds the browser app and the website, and `pnpm build:desktop` builds the desktop app.

## Checks

Run the checks of the crate or package you changed:

```sh
cargo check-crate <crate>
cargo test-crate <crate> --lib <filter>
cargo fmt --all
cargo lint

pnpm -C <package-dir> typecheck
pnpm -C <package-dir> test <test-file>
pnpm exec vp check --fix <paths>     # format and lint
```

`pnpm verify` runs the groups of checks that CI uses:

```sh
pnpm verify quick
pnpm verify full --area <area>       # tools, architecture, rust, ide, desktop or vscode
pnpm verify full --dry-run           # print the commands
```

CI runs the areas that your change can break, on Linux, and splits some of them into parts: `node .github/scripts/verify.mjs full --area rust --part lint`. It builds the engines of the IDE once per state of the Rust code and reuses them. macOS and Windows follow after the merge. The title of a pull request becomes a line in the [changelog](docs/cli-release.md#changelog), so it has to be a conventional commit such as `fix(ide): keep the open tab`.

## Rust builds

- Use `cargo check-crate` and `cargo test-crate` instead of `cargo check -p` and `cargo test -p`, which compile dependencies again for each crate. Use `-p` for release builds, benchmarks and crate features.
- Add dependencies that several crates use with different features to `crates/dev_features`.
- `--profile fast-release` is an optimized profile that rebuilds in seconds. It can be up to 10% slower than `--release`, so compare performance with `cargo bench`.
- Set `CARGO_PROFILE_DEV_OPT_LEVEL=0` to step through code in a debugger.

## Update Oxc

Salp uses [our fork of Oxc](https://github.com/salplabs/oxc). The commits on its `salp` branch put code that Salp doesn't use behind features. To update Oxc, rebase the branch in a clone of the fork:

```sh
git remote add upstream https://github.com/oxc-project/oxc
git fetch upstream
git rebase --onto <new-oxc-commit> <old-oxc-commit> salp
cargo test -p oxc_transformer -p oxc_formatter
cargo check -p oxc_transformer -p oxc_formatter --no-default-features
git tag salp-<date>
git push --force-with-lease origin salp salp-<date>
```

The tag keeps the commit available after the next rebase. Set all three `rev` fields in `Cargo.toml` to the new commit, run `cargo check` in the root and in `fuzz` to update both lockfiles, and test the `bundler` and `typescript` crates.

## Unsafe code and untrusted input

`salp_revision` uses `unsafe` code to edit large texts in place. A comment at each block documents its safety requirement. After changing it, run its tests in [Miri](https://github.com/rust-lang/miri) to find undefined behavior and data races:

```sh
rustup toolchain install nightly --component miri,rust-src
cargo +nightly miri test -p salp_revision
```

Miri tests one thread interleaving per run. `MIRIFLAGS=-Zmiri-many-seeds=0..32` tests more.

The [fuzz targets](fuzz/README.md) cover this type and the parsers and decoders for untrusted files.

## Data

Schemas, commands and other data about Minecraft live in [`salplabs/data`](https://github.com/salplabs/data). To change only data, [follow its guide](https://github.com/salplabs/data/blob/main/CONTRIBUTING.md). You don't need this repository.

`data.json` pins the commit that Salp uses. `cargo bedrock-data` downloads it once for all worktrees, compiles it and links it at `packages/data/source`.

To use your own checkout, create `data.local.json`, which Git ignores:

```json
{ "path": "../data" }
```

Run `cargo bedrock-data` afterwards and after each change. Delete `data.local.json` to return to the pinned commit.

When your change is on `main` of the data repository, update the pin and commit `data.json`:

```sh
cargo bedrock-data --pin                      # the newest commit on main
cargo bedrock-data --pin <branch or commit>   # to test an open pull request
pnpm -C packages/ide-runtime generate         # if the icon of a file type changed
```

A pull request can pin unmerged data to run its tests, but has to pin a commit on `main` before it is merged.

`SALP_BEDROCK_DATA` sets the path of the compiled file. An installed `salp` reads it from the folder of its binary:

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

Release builds use the pinned Binaryen `wasm-opt`, which the first build downloads, to remove duplicate functions. `scripts/order.mjs` places similar functions next to each other for better compression. Compare compressed sizes when you change the optimization passes, because `-Os` can increase them. `verify:wasm` [runs editing and build sessions](packages/salp-wasm/smoke/session.mjs) on the result.

## Performance and size

See [backend performance](docs/backend-performance.md) and [UI performance](docs/ui-performance.md) for goals and benchmarks, and [size limits](docs/backend-performance.md#size) for what to do if a size check fails.

## Conventions

- [docs/README.md](docs/README.md) lists the developer docs. User docs are in `apps/site/content/docs/`.
- Commit messages and PR titles are [conventional commits](https://www.conventionalcommits.org), such as `fix(lint): …`. Use `upd:` for changes to existing behavior.
- Write tools in Rust or Node next to the code that uses them. Don't use Python. Use shell scripts only for installers and small launchers.
- Hide formatting commits from `git blame` with `git config blame.ignoreRevsFile .git-blame-ignore-revs`.

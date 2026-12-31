# Contributing to Salp

## Set up

You need Git, Rust through `rustup`, Node.js and `pnpm`. The repository pins the versions.

```sh
pnpm install --frozen-lockfile
cargo seed           # optional: reuse compiled crates from another worktree
cargo bedrock-data   # get and compile the data that Salp loads
```

If `pnpm` fails with `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`, run `npm install -g corepack@latest` and `corepack enable`.

## Run it

| Command | What starts |
| --- | --- |
| `cargo run -- <args>` | CLI |
| `pnpm dev` | App in the browser, <http://127.0.0.1:3000> |
| `pnpm dev:desktop` | Desktop app. It also uses port 3000, so stop `pnpm dev` first |
| `pnpm dev:site` | Website and docs, <http://localhost:3001> |
| `pnpm dev:ui` | Gallery of UI components, <http://127.0.0.1:3002> |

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

Release builds [run a session](packages/salp-wasm/scripts/record.mjs) on the engine and move the functions it never used to a second file, which loads in the background. If you add a feature that most people use, add its requests to that session. The first release build downloads `wasm-split`.

Don't add `wasm-opt`: it makes the files larger once they are compressed. Serve `.wasm` files with Brotli quality 11.

## Conventions

- [Architecture](docs/architecture.md) explains how the parts fit together. [docs/README.md](docs/README.md) lists the other developer docs.
- User docs live in `apps/site/content/docs/`.
- Commit messages and PR titles are [conventional commits](https://www.conventionalcommits.org), such as `fix(lint): …`. Use `upd:` for changes to existing behavior.
- Write tools in Rust or Node, next to the code they serve. Python is not allowed, and shell scripts only for installers and small launchers.
- Hide formatting commits from `git blame` with `git config blame.ignoreRevsFile .git-blame-ignore-revs`.

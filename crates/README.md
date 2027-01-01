# Crates

One crate per area, or per dependency that others shouldn't get. [Architecture](../docs/architecture.md) explains how they work together.

Folders carry the name without `salp_`. `salp_architecture` declares who may depend on whom, and `cargo test-crate salp_architecture` checks it.

**Files and projects**

| Crate                 | What it owns                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| `salp_fs`             | The filesystem: on disk, in memory, and the trait for browsers                                        |
| `salp_revision`       | The text of every source, with cheap copies and edits. Has the unsafe code for it, and its checks     |
| `salp_source`         | Snapshots of all sources, and their parsed JSON                                                       |
| `salp_workspace`      | Open files, unsaved edits, finding files and search                                                   |
| `salp_project_config` | The configuration, and what each option means                                                         |
| `salp_project`        | Builds: what has to run, and writing the output                                                       |
| `salp_cache`          | Results that stay on disk                                                                             |
| `salp_export`         | Exports: `.mcaddon` files, new UUIDs and where they go                                                |

**Builds**

| Crate                     | What it owns                                                                                    |
| ------------------------- | ----------------------------------------------------------------------------------------------- |
| `salp_pipeline`           | The interface for loaders, transformers and encoders, and how plugins are found                 |
| `salp_std`                | The ones Salp comes with, and JavaScript plugins                                                |
| `salp_script`             | JavaScript for plugins and generators                                                           |
| [`salp_bundler`](bundler/README.md) | Bundles scripts and npm packages with Oxc                                             |
| [`salp_dash`](dash/README.md)       | bridge.'s Dash compiler, which runs before the build                                  |
| [`salp_extension`](extension/README.md) | The SDK for extensions in Rust. Published, so it has no dependencies              |
| `salp_extension_host`     | Runs extensions in WebAssembly                                                                  |
| `salp_bundled_extensions` | The extensions Salp comes with                                                                  |

**Languages**

| Crate                     | What it owns                                                                                    |
| ------------------------- | ----------------------------------------------------------------------------------------------- |
| `salp_text`, `salp_syntax` | Positions, and what all parsers share, such as `salp-ignore`                                   |
| `salp_json`               | Parses and edits JSON with comments                                                             |
| `salp_molang`, `salp_molang_syntax`, `salp_molang_compiler` | Molang: the language, its tokens, and the small WebAssembly build for previews |
| `salp_mcfunction`         | Commands                                                                                        |
| [`salp_typescript`](typescript/README.md) | Checks TypeScript and gets types from npm                                       |
| `salp_language_analysis`  | Looks at one file at a time, without the project                                                |
| `salp_analysis`           | Everything that needs the project: completion, references and problems                          |
| `salp_lint`               | Lint rules and their fixes                                                                      |
| `salp_lsp`                | The language server: requests, order and cancellation                                           |

**Minecraft**

| Crate                  | What it owns                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| `salp_bedrock_data`    | The bytes of the data, and which version is in use                                                 |
| `salp_bedrock_bundle`  | Downloads the pinned data and compiles it into one bundle. Only the CLI depends on it              |
| `salp_bedrock_catalog` | What kind of file something is, schemas and suggestions                                            |
| `salp_bedrock`         | The index of a project: who defines and uses what                                                  |
| `salp_bedrock_formats` | NBT and structures                                                                                 |
| `salp_world`           | Worlds, LevelDB and syncing with Minecraft                                                         |
| `salp_bds`             | Test servers                                                                                       |
| `salp_knowledge`       | Searches Minecraft's documentation and samples                                                     |
| `salp_image_codec`, `salp_image_codec_wasm` | PNG and TGA, and their WebAssembly build                                      |
| `salp_zstd`            | Unpacks zstd straight into the result                                                              |

**Programs and tools**

| Crate                | What it owns                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| `salp_cli`           | The `salp` command                                                                                   |
| `salp_wasm`          | Salp in the browser                                                                                  |
| `salp_service`       | Answers the requests of every program, and keeps the open project                                    |
| `salp_protocol`, `salp_editor_types` | The messages, and the TypeScript types made from them                                |
| `salp_host`          | HTTP and storage, on disk and in the browser                                                         |
| `salp_architecture`  | Tests for who may depend on whom                                                                     |
| `salp_dev_features`  | Empty. Lets every crate share one build of its dependencies                                          |
| `salp_worktree`      | `cargo seed`: copies compiled dependencies from another worktree                                     |

[Contributing](../CONTRIBUTING.md#check-your-change) has the commands for tests, and [backend performance](../docs/backend-performance.md#measure) those for benchmarks.

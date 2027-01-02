# Crates

`salp_architecture` declares the allowed dependencies between crates, and `cargo test-crate salp_architecture` checks them. Folder names omit the `salp_` prefix. See [architecture](../docs/architecture.md) for how the crates work together, [contributing](../CONTRIBUTING.md#checks) for tests and [backend performance](../docs/backend-performance.md#measure) for benchmarks.

**Files and projects**

| Crate | Contents |
| --- | --- |
| `salp_fs` | Filesystem trait, with implementations for disk and memory |
| `salp_revision` | Persistent text type with cheap clones and edits. Contains unsafe code |
| `salp_source` | Source snapshots and their parsed JSON |
| `salp_workspace` | Open files, unsaved edits, file discovery and search |
| `salp_project_config` | Project configuration |
| `salp_project` | Build planning and output |
| `salp_cache` | On-disk caches |
| `salp_export` | `.mcaddon` export, UUIDs and destinations |

**Builds**

| Crate | Contents |
| --- | --- |
| `salp_pipeline` | Interfaces for loaders, transformers and encoders, and plugin discovery |
| `salp_std` | Builtin loaders, transformers and encoders, and JavaScript plugins |
| `salp_script` | JavaScript runtime for plugins and generators |
| [`salp_bundler`](bundler/README.md) | Script bundling with Oxc |
| [`salp_dash`](dash/README.md) | bridge.'s Dash compiler |
| [`salp_extension`](extension/README.md) | SDK for extensions in Rust. Published without dependencies |
| `salp_extension_host` | WebAssembly runtime for extensions |
| `salp_extension_store` | Installs extensions from the registry and lists those of a project |
| `salp_npm_archive` | Verifies and unpacks npm packages |

**Languages**

| Crate | Contents |
| --- | --- |
| `salp_text`, `salp_syntax` | Text positions and shared parser code, such as `salp-ignore` |
| `salp_json` | JSONC parser and editing |
| `salp_molang`, `salp_molang_syntax`, `salp_molang_compiler` | Molang analysis, lexer, and the WebAssembly compiler for previews |
| `salp_mcfunction` | Commands |
| [`salp_typescript`](typescript/README.md) | TypeScript checks and types from npm |
| `salp_language_analysis` | Single-file analysis |
| `salp_analysis` | Project analysis: completion, references and diagnostics |
| `salp_lint` | Lint rules and fixes |
| `salp_lsp` | Language server: requests, scheduling and cancellation |

**Minecraft**

| Crate | Contents |
| --- | --- |
| `salp_bedrock_data` | The compiled data and its version |
| `salp_bedrock_bundle` | Downloads and compiles the pinned data. Used only by the CLI |
| `salp_bedrock_catalog` | File types, schemas and value suggestions |
| `salp_bedrock` | Project index of definitions and references |
| `salp_bedrock_formats` | NBT and structures |
| `salp_world` | Worlds, LevelDB and syncing with Minecraft |
| `salp_bds` | Dedicated servers for tests |
| `salp_knowledge` | Search in Minecraft's documentation and samples |
| `salp_image_codec`, `salp_image_codec_wasm` | PNG and TGA codec, and its WebAssembly build |
| `salp_zstd` | Zstd decoder that writes directly to the output buffer |

**Applications and tools**

| Crate | Contents |
| --- | --- |
| `salp_cli` | The `salp` command |
| `salp_wasm` | WebAssembly build for the web app |
| `salp_service` | Request handling and project sessions for all applications |
| `salp_protocol`, `salp_editor_types` | Protocol messages and their TypeScript types |
| `salp_host` | HTTP and storage for native and browser builds |
| `salp_architecture` | Dependency policy tests |
| `salp_dev_features` | Empty crate that unifies dependency features, so that crates share builds |
| `salp_worktree` | `cargo seed`, which copies compiled dependencies from another worktree |

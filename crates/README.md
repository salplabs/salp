# Salp crates

Each crate owns a reusable domain or a demonstrated dependency boundary.
Build and language queries live beside their engines; output transactions are a
project module. The shared source crate keeps input definitions independent.

| Folder | Package | Role |
|--------|---------|------|
| `editor_types` | `salp_editor_types` | Data-only schema and editor-model projections shared by catalog, analysis and protocol |
| `protocol` | `salp_protocol` | Versioned wire contracts, typed requests and generated TypeScript |
| `service` | `salp_service` | Typed request routing and retained host sessions |
| `host` | `salp_host` | Shared native/browser HTTP, bounded cache storage and blocking effects |
| `source` | `salp_source` | Paged source snapshots, shared revisions and JSON parses |
| `fs` | `salp_fs` | Filesystem abstraction: native disk, in memory, and the trait browser hosts implement |
| `workspace` | `salp_workspace` | Authored sources, overlays, revisions, discovery and search |
| `project` | `salp_project` | Project utilities, build scheduling, retained build queries and transactional output |
| `export` | `salp_export` | Sole export owner: channel allocate/publish, identity rewriting and zip helpers |
| `project_config` | `salp_project_config` | Configuration, requires evaluation and builtin capability/completion metadata |
| `pipeline` | `salp_pipeline` | Loader/transformer/encoder SPI, shared pure operations and plugin discovery |
| `dash` | `salp_dash` | bridge.'s Dash compiler as a stage before the build: compiles the packs and serves them as a project filesystem |
| `std` | `salp_std` | Builtin execution adapters, JavaScript plugins and script preparation |
| `cache` | `salp_cache` | Persistent content keys, namespaces and memo storage helpers |
| `bedrock_data` | `salp_bedrock_data` | Immutable release bytes, project metadata and the data checkout in use, without domain dependencies |
| `zstd` | `salp_zstd` | Decodes zstd frames of known size straight into their output |
| `bedrock_bundle` | `salp_bedrock_bundle` | Gets the pinned data, checks it and compiles it into the one bundle every host loads, for `cargo bedrock-data` and `salp data`; only the CLI depends on it |
| `bedrock_catalog` | `salp_bedrock_catalog` | Stateless classification, schemas and completion over semantic projections |
| `bedrock` | `salp_bedrock` | Project index, compiled lightning declarations and pack graphs |
| `bedrock_formats` | `salp_bedrock_formats` | Portable NBT, mcstructure documents, edit sessions and meshing |
| `image_codec` | `salp_image_codec` | PNG and TGA to and from RGBA, without dependencies or `unsafe` |
| `image_codec_wasm` | `salp_image_codec_wasm` | Import-free WASM build of the image codec, for `packages/image-codec` |
| `world` | `salp_world` | World discovery, LevelDB storage/editing, preview and Minecraft sync |
| `bds` | `salp_bds` | Bedrock Dedicated Server installs, test worlds, dev-pack deploys and native/VM runtimes |
| `json` | `salp_json` | Logos JSONC parsing, source operations and transformer-comment syntax |
| `syntax` | `salp_syntax` | Spans, typed indices, issues, trivia and `salp-ignore` matching shared by language parsers |
| `revision` | `salp_revision` | `Revision`, the shared text of every source: cheap clones and edits, and what is known about the text as JSON. Holds the unsafe code of this type and the checks for it |
| `text` | `salp_text` | Shared text positions and line indexes |
| `extension` | `salp_extension` | Dependency-free SDK for Rust language extensions and their byte protocol; published for extension authors |
| `extension_host` | `salp_extension_host` | Runs extension languages: linked Rust, wasmtime guests natively, `WebAssembly` in the browser; compiled-module cache |
| `bundled_extensions` | `salp_bundled_extensions` | The extensions Salp ships: manifests, build hook files and linked languages |
| `language_analysis` | `salp_language_analysis` | Domain-neutral syntax analysis and every language's `salp-ignore` comments, without project state, schemas or LSP types |
| `analysis` | `salp_analysis` | Documents, project language queries, editor features and neutral findings |
| `lsp` | `salp_lsp` | JSON-RPC lifecycle, scheduling, cancellation and analysis publication |
| `lint` | `salp_lint` | Shared project, language and plugin lint rules, fixes and caching |
| `molang_syntax` | `salp_molang_syntax` | Shared Molang lexer and whitespace minification |
| `molang` | `salp_molang` | Molang parser, evaluator, minifier and language features |
| `molang_compiler` | `salp_molang_compiler` | Import-free WASM build of the Molang frontend for live previews |
| `mcfunction` | `salp_mcfunction` | Command indexing, validation and language features |
| `typescript` | `salp_typescript` | Portable TypeScript checker and policy-driven declaration acquisition |
| `bundler` | `salp_bundler` | Oxc transpilation, npm resolution, ESM linking and source maps |
| `script` | `salp_script` | JavaScript hosts and generator Collection |
| `knowledge` | `salp_knowledge` | Pure parsing/ranking for live Bedrock documentation and vanilla samples |
| `architecture` | `salp_architecture` | Ownership, feature, license and tooling policy, checked by `cargo test` |
| `dev_features` | `salp_dev_features` | Compiles nothing; selected by `cargo test-crate` and `cargo check-crate` so every crate shares one dependency build |
| `worktree` | `salp_worktree` | `cargo seed`: reuses another worktree's compiled third-party crates |
| `cli` | `salp_cli` | Native salp command-line application |
| `wasm` | `salp_wasm` | Browser dispatch and filesystem glue for the workspace (build and language) and world artifacts |

Use the canonical verification plan locally and in CI:

```bash
pnpm verify quick --offline
pnpm verify full --area rust --offline
pnpm verify full --area architecture --offline
```

For direct engine work:

```bash
cargo test --workspace --offline
cargo run -- check --config path/to/config.json
cargo run -- build --mode production
cargo build --locked --profile fast-release              # optimized, ~2 s rebuilds
cargo bench -p salp_project --bench build_pipeline
cargo bench -p salp_analysis --bench json_queries
cargo bench -p salp_lsp --bench lsp_latency
cargo check -p salp_wasm --target wasm32-unknown-unknown --no-default-features --features build,language
```

The dev profile is optimized and incremental, and `fast-release` is the
profiling profile. Decide
performance changes with the release `cargo bench` runs above.

Ownership policy is declared in `architecture/src/lib.rs` (`salp_architecture`);
its manifest, source-import and resolved-feature tests apply it independently
under `cargo test`. Native and WASM
query isolation remains required; workspace feature unification cannot prove it.

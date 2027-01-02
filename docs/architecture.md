# Architecture

The CLI, the web app and the desktop app run the same Rust code. They differ in filesystem access, threading and transport. [crates/README.md](../crates/README.md) lists every crate.

```text
CLI ─────────────┐
Desktop (Tauri) ─┼─▶ salp_service ─▶ build, language, search and world crates
Web app (WASM) ──┘
```

## Crate boundaries

`cargo test -p salp_architecture` checks the allowed dependencies.

- Only `apps/desktop` depends on Tauri.
- `WorkspaceSources` in `salp_workspace` contains the saved files of a project and the unsaved edits of each session. Builds read a `SourceSnapshot` of it. The project input in `salp_analysis` holds the most recently edited text of each file. A save records the sending editor’s revision even when another editor supplies the current text. Analysis reports the affected paths in `DocumentChanges`. The session uses those revisions for type acquisition and publishes the saves and final overlays together. A seed replays pending writes before resolving open paths. The editor and the index add file IDs and parses in `salp_source`.
- `salp_project` without the `build` feature only reads configs. It must not depend on build code, schemas or the project index.
- `salp_lint` calls `salp_analysis` directly, without a language server.
- Protocol types are defined in `salp_protocol`. `cargo protocol` generates the TypeScript.
- Match errors by code, such as `FsError::Unsupported`, not by message.

## Language sessions

One thread owns the analysis state of a project and applies edits. Longer work runs in jobs on immutable snapshots.

1. `packages/ide-runtime` sends an edit of one range to `crates/lsp` as a [binary message](lsp.md#binary-messages). Edits of several ranges and other clients use JSON.
2. The edit is applied to the source database (`salp_source`), which gives the file a new stamp. A text is a `Revision` (`salp_revision`), a list of shared chunks, so an edit doesn't copy the file.
3. Outdated jobs are cancelled at their next checkpoint. Any write cancels jobs that read the whole project, such as diagnostics and indexing. Indexing resumes with the next file. Semantic token requests depend only on their document and its configuration, so only changes to those cancel them.
4. Queries derive their data on demand:
   - The parser reuses the previous parse. Structural edits can require a full parse. `DocumentChange` in `salp_json` lists the changed values for the index and the checks.
   - `Facts::apply` in `salp_bedrock` updates the index from the changed files and invalidates dependent results.
   - While a file contains invalid JSON, the index keeps the names of its last valid version.
   - JSON completion reads keys, values and adjacent comments through the revision. Use `Revision::read` for a token and `read_from` for a prefix of unknown length. Coercing a split revision to `&str` joins the file. An index row can borrow a span within one piece and copies a value that crosses an edit.
   - A completion menu retains up to 8 KiB of schema path data. For longer paths the server records the token location and reconstructs the path on resolve.
5. Responses for an outdated revision are dropped.

`key_cost` counts the instructions for each kind of key press. See [backend performance](backend-performance.md#measure).

### Snapshots

Snapshots are copy-on-write clones. A write copies only the affected page.

- Tables with one row per file use `Paged` in `salp_bedrock`. Four structures have their own pages: the source database shares columns separately, readers fill in per-file results, saved sources are sorted by path and split and merge pages, and each page of the function index is a combined index over its files.
- Texts and parses are freed with the last snapshot that uses them.
- Only open files keep a JSON tree, which the editor and the index share. A text records that it is valid JSON, so a debug build copies it without parsing.
- Clones can be edited independently. Stamps come from one process-wide counter and are unique across clones.

### Invariants

- All changes go through `write()` of `LiveDatabase` (`salp_analysis`) or `IndexDatabase` (`salp_bedrock`). It cancels outdated jobs and returns mutable access to files and settings. No query can run until that is released.
- Queries have no side effects and don't read files. Load the content first and pass it as an input.
- Only the host publishes changes. Text changes and file list changes are separate.
- A result derived from several files implements `Derive` in `salp_bedrock` and has a slot in the table of `derived.rs`. The parameter of `derive` lists its inputs. It can't read anything else, and an edit that changes one of them invalidates the result. Inputs are defined in `facts/inputs.rs`, next to the comparisons that decide whether an edit changes them. If an input gives more data, extend its comparison.
- Each result also needs a comparison in `COMPARISONS` for the index tests, or they don't compile. The tests apply random edits and compare each result with one built from scratch.
- The names in a file are only read through `file_facts.rs`. `ProjectIndexSession` is a standalone database for callers without a language session.
- Plugins run outside this system, including plugins that replace a builtin loader.

## Builds

1. Load the sources.
2. Transform them.
3. Finalize each pack once. Finalizers see the same files and not each other's results.
4. Write all changed files together.

The service starts a `BuildRun` before reading configuration. Its `BuildPlan` holds the session lease, refreshed inputs and editor publication order. The session actor checks the run when the plan returns. Installing the inputs, compiling Dash packs and preparing the output happen in the same actor call. A newer run, a profile change or a save of the configuration file makes an outstanding plan stale. Preparation picks up edits to other files when it enters the actor.

`BuildRecord` in `salp_project` holds the captured inputs, graph coverage, staged writes and last published revision. A successful preparation binds the run to the resulting revision in a one-shot permit. An edit or a newer run revokes the permit. The next preparation can still use unpublished bytes. A partial build can publish its changes. The dependency graph is current only after a complete graph has been committed.

The language engine can read an `EditorPreview` of saved development sources while the browser decides whether to allow the write. A refusal releases the matching permit and leaves the preview available. Only the destinations of a `CommittedBuild` trigger reload notifications. The on-disk cache records which files Salp owns across sessions.

A loader reports files it read and paths it tried that were missing in `PreparedLoad`. It returns generated files in `LoadOutput`. `LoadGraph::apply` registers these together for new, changed and generated files. When a loader input changes, the build reloads the source that produced the module. Transformer arguments are resolved separately. The script bundler tracks its own graph, which can include cycles. A failed rebuild restores the previous graph.

Each session builds its own snapshot. Unsaved edits in other sessions leave its permit valid. Before the first output write, the service checks cancellation and compares the saved project configuration with the one used to prepare the build. A failed commit retires its own permit. If a write fails, Salp restores the files it already replaced. A crash while writing can leave an incomplete pack, which the next build repairs.

A watch build only uses the changes that were reported to the session and doesn't read those files again. A save without an event yet is part of the next build. Dash also runs after changes outside the packs, because plugins can read those files.

The editor also builds unsaved text in memory to find out which files a build would produce. These builds never write.

## File lookup

Previews, studios and go-to-definition resolve a file in this order:

1. The unsaved text in the editor
2. The saved project file
3. The selected vanilla pack

Use `salp_bedrock::Layers` for this. The paths it returns are final and need no further lookup. `apps/ide/app/workbench/preview/layeredFiles.ts` does the same for images and other binary files in the app.

## Extensions

`salp_project_config::extension::installed::project_extensions` resolves each extension ID to a single whole package in order:

1. `<project>/salp/extensions/<id>/`
2. The exact version listed under `salp.extensions` in `config.json`
3. The version installed for all projects

2 and 3 share one store per computer (`extensions/` in the device data folder on desktop/CLI, browser storage in the web app), indexed by `index.json`, holding multiple versions side by side. The app, language server, CLI, builds and checks resolve extensions through the same code.

`salp_extension_store` handles registry fetches from `https://extensions.salp.app` (cached up to a day and reused offline), verifies and unpacks npm tarballs from `@salplabs/extensions` with `salp_npm_archive` against the catalog's SHA-512 hash, and records per-project trust answers keyed by `salp/.local/project-id`. UI extensions are built to a single `extension.js` by `@salplabs/extension-sdk` and served to the app only after the user trusts them.

## App

- `packages/ide-core` contains the workspace without UI. `packages/editor-*` and `packages/ui` don't import the app, `ide-core` or `ide-runtime`. They use wire types from `@salplabs/protocol`.
- Each folder of `apps/ide/app` owns one area, with its components in `ui/`. `apps/ide/app/features` has one folder for each studio, and `editors.ts` in it lists the editors. Studios are loaded when they are opened. The [Solid rules](solid-frontend.md#structure) list the folders.
- Each open file has one document with its unsaved changes and undo history, shared by all views. An edit of several files is one undo step.
- Closing a project cancels its pending work. A write that has started finishes, and its result is discarded.
- `apps/site` is independent of the app.

## Images and Molang

`salp_image_codec` is the only PNG and TGA codec. The app loads it as a WebAssembly module through `@salplabs/image-codec`, because a canvas changes the colors of transparent pixels.

For previews, `salp_molang_compiler` parses Molang once in WebAssembly and `@salplabs/molang` evaluates it in JavaScript without `eval`. Expressions with errors evaluate to `0`.

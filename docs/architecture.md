# Architecture

The CLI, the web app and the desktop app all run the same Rust code. Each of them only decides how files are read, where work runs and how requests travel. [crates/README.md](../crates/README.md) lists every crate.

```text
CLI ─────────────┐
Desktop (Tauri) ─┼─▶ salp_service ─▶ build, language, search and world crates
Web app (WASM) ──┘
```

## Crates

`cargo test -p salp_architecture` checks which crates may depend on which. These rules explain why:

- **Tauri stays in `apps/desktop`.** No crate depends on it.
- **Build and language sessions share texts.** Only `salp_source` defines source files. Each session owns its snapshot and what it derives from it.
- **Reading a config stays cheap.** `salp_project` without its `build` feature must not pull in build machinery, schemas or the project index.
- **Checks don't need a language server.** `salp_lint` calls `salp_analysis` directly.
- **The wire format is written in Rust.** Change types in `salp_protocol`, then run `cargo protocol` to update the TypeScript. Never write the same type twice.
- **Handle errors by their code**, such as `FsError::Unsupported`. Never match the message text.

## From a key press to an answer

One thread owns the analysis of a project. It applies edits and hands out work. Everything that takes longer runs as a job on its own snapshot, so an edit never waits for a job, and a job never sees half an edit.

1. **The app sends the edit,** never the whole file. `packages/ide-runtime` turns an edit of one place into a [small message](lsp.md#binary-messages) for `crates/lsp`. Several edits at once, and other editors, use ordinary JSON.
2. **The text changes.** The edit goes into the source database (`salp_source`), which stamps the file. The text is a `Revision` from `salp_revision`: a list of shared pieces, so a letter in a large file does not copy the file.
3. **Outdated jobs stop.** A write tells jobs that read the project, such as diagnostics and indexing, to stop at their next check. Indexing stops between files and the next job picks up there. Semantic tokens depend on one document and its configuration. Editing B leaves the token request for A alone. The language server cancels requests for A when A changes or closes. A configuration change stops both kinds of job.
4. **The next question derives what it needs.**
   - **The file:** the parser reuses the last parse where it can. An edit that changes the structure can require a full parse. `DocumentChange` in `salp_json` says which values differ, and the index and the checks both use that.
   - **The project:** `Facts::apply` in `salp_bedrock` takes the changed files into the index, one table after the other. It drops only what these changes make stale.
   - **While the JSON is broken,** the names in the file stay those of its last valid version.
5. **An outdated answer is dropped** before it reaches the editor.

`key_cost` counts what each kind of key costs along this way. [CLI and IDE backend performance](backend-performance.md#measure) explains how to run it.

### Snapshots

- A snapshot is a clone. It costs a few pointers and shares everything until one side writes. The writer then copies only the page of files it changes.
- Tables with one row per file use `Paged` in `salp_bedrock`. Four others look alike but aren't: a page of the source database has several columns that are shared one by one, results of single files are filled in by readers, saved sources are sorted by path, so their pages split and join, and a page of the function index is one index over its files.
- Memory follows snapshots: a text and its parse go away with the last snapshot that holds them. Nobody has to clean up.
- Only an open file keeps its JSON tree, which the editor and the index share. The index reads closed files without keeping theirs. Builds share the texts, not the trees: a text remembers that it is valid JSON, so a debug build copies it without parsing.
- A clone may be edited too. It becomes a branch of its own. Stamps come from one counter for the whole process, so branches never mix up their versions.

### Rules

- **`write()` is the only way to change anything** (`LiveDatabase` in `salp_analysis`, `IndexDatabase` in `salp_bedrock`). It tells outdated jobs to stop and returns the files and settings to change. As long as you hold them, nothing can be derived, so no answer is ever made from half a change.
- Deriving something must not read files or have other side effects. Load the content first and pass it in as an input.
- Only the host publishes changes. Changes to texts and changes to the list of files are separate.
- Nothing records who reads what. **Whoever derives something new from several files also has to say what makes it stale.** Add one entry to the table in `derived.rs` of `salp_bedrock`, which explains how. It does not compile without its rule. The index tests do not compile either until `COMPARISONS` says how to compare the result with a new one. Random edits then do that, and they also fail when it reads something its entry does not list.
- There is one index, and code reads a file's names only through `file_facts.rs`. `ProjectIndexSession`, for callers that only have files and questions, is a small database of its own.
- A plugin runs outside of all this, even if it replaces a builtin loader, because it can do anything.

## Builds

1. **Load** the sources.
2. **Transform** them.
3. **Finalize** each pack once. Finalizers all see the same files and don't see each other's results.
4. **Write** all changed files together.

A build works on a snapshot. It may finish with old input, but it may only write if the project hasn't changed since. If a write fails, Salp restores the files it already replaced. A crash in the middle of writing can still leave a half-written pack, so build again after one.

The editor also runs builds in memory on unsaved text, to know which files a build would make. These never write anything.

## Where a file comes from

Previews, studios and go-to-definition look for a file in this order:

1. The unsaved text in the editor
2. The saved project file
3. The vanilla pack the user selected

`salp_bedrock::Layers` does this. Use it, and don't look up its answers again: every path it returns is final. The app has the same order for images and other raw files in `apps/ide/app/shared/preview/layeredFiles.ts`.

## The app

- `packages/ide-core` holds the workspace without any UI. `packages/editor-*` and `packages/ui` are libraries: they don't import the app, `ide-core` or `ide-runtime`. They get wire types from `@salplabs/protocol`.
- Features register themselves in `apps/ide/app/features`. Studios load only when someone opens one.
- One owner holds each open file with its unsaved changes and undo history. Several views can show it. An edit that changes several files is one undo step.
- When a project closes, everything still waiting for it is cancelled. A write that has started finishes, but its result never reaches the next project.
- `apps/site` is a separate website and imports nothing from the app.

## Images

`salp_image_codec` is the only PNG and TGA code. The CLI and services link it, and the app loads it as a small WebAssembly module through `@salplabs/image-codec`. Browsers can't replace it: a canvas changes the colors of transparent pixels. The release build of the module has a size limit.

## Molang in previews

A preview runs Molang on every frame. `salp_molang_compiler` parses it once in WebAssembly, and `@salplabs/molang` runs the result in JavaScript. It never uses `eval`. An expression with an error counts as `0`.

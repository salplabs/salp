# Language server

The CLI, the desktop app, the web app and the VS Code extension share one language server.

| Part | Path |
| --- | --- |
| Diagnostics, completion and navigation | `crates/analysis` |
| Language Server Protocol | `crates/lsp` |
| Sessions of the app | `crates/service/src/lsp_sessions` |
| Client of the app | `packages/ide-runtime` |
| Integration with the text editor | `packages/pegea-lsp` |

[Architecture](architecture.md#language-sessions) describes how edits are processed, [backend performance](backend-performance.md) the goals and benchmarks.

When a project opens, the server starts after reading `config.json` and scans the packs in the background. Schema completions are available immediately, names from the project after the scan. Completion requests wait for the last edit, and background work waits for a pause in typing.

## Binary messages

Our apps exchange edits, colors and completion lists with the server in a binary format to avoid JSON encoding on each key press. Other clients use JSON.

`crates/editor_types/src/editor_wire.rs` defines the layout and explains how to add a field or message kind. Rust and TypeScript are tested against the examples in `crates/lsp/tests/editor_messages`.

## Values for the JSON editor

`value_options` contains typed options with their descriptions, `value_literals` the allowed JSON values of dynamic properties. Both can be empty. Preserve the JSON types when inserting an option or choosing an initial value.

## Completion in the editor

- Enter and Tab accept an item while the menu is open or updating. Otherwise Tab moves to the next snippet field. Escape closes the menu first, then leaves the snippet.
- Brackets and line breaks don't open the menu.
- To reopen the menu after accepting an item, set its command to `editor.action.triggerSuggest`. Other commands are ignored.
- Snippets can be nested. `packages/pegea-lsp/src/snippet.ts` keeps a stack per editor. Choices (`${1|a,b|}`) insert the first option, and variables insert their default.
- An item and its additional edits are one undo step.

## `.lang` files

A tab followed by `#` starts a comment at the end of a line. Other `#` characters are part of the text. Lines starting with `##` at the top of the file are transformers.

## Languages from extensions

The server lists them in `capabilities.experimental.salpLanguages` and sends `salp/languages` when they change. VS Code uses this to select the files to open.

## Checks

```sh
cargo test -p salp_lsp --lib --tests
pnpm -C packages/pegea-lsp test
pnpm -C packages/pegea test
pnpm -C packages/ide-runtime test
```

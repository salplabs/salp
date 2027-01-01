# Language server

The CLI, the desktop app, the web app and the VS Code extension share one language server.

| Part                                      | Where                             |
| ----------------------------------------- | --------------------------------- |
| Finds errors, completions and definitions | `crates/analysis`                 |
| Speaks the language server protocol       | `crates/lsp`                      |
| Runs it for the app                       | `crates/service/src/lsp_sessions` |
| Sends requests from the app               | `packages/ide-runtime`            |
| Connects it to the code editor            | `packages/pegea-lsp`              |

## Opening a project

Opening a project must not wait for its files. Salp reads `config.json`, starts the server, and reads the packs in the background. Help from the schemas works right away; names from the project appear when the scan is done.

## Keep typing fast

Completion waits for the last edit to be applied, so every edit has to be cheap.

- The work for one edit must not grow with the number of project files or schema rules. Update only what the edit changed.
- Change the database only through `write()`. It tells outdated jobs to stop, and no edit waits for one.
- Background work waits until the user stops typing.
- Never show a result for an old version of a file or for a project that is closed.

[Architecture](architecture.md#from-a-key-press-to-an-answer) follows an edit through the engine. [CLI and IDE backend performance](backend-performance.md) has the goals and shows how to measure typing.

## Binary messages

Edits, colors and completion lists travel between our own apps and the server as small binary messages, which saves writing and reading JSON on every key press. Every other client gets ordinary JSON.

`crates/editor_types/src/editor_wire.rs` describes them, holds every number of their layout and says how to add a field or a kind. Rust and TypeScript both test against the examples in `crates/lsp/tests/editor_messages`.

## JSON editor values

The server sends typed options in `value_options`, with each description next to its value. Dynamic properties carry their allowed JSON values in `value_literals`. Both lists can be empty. Keep the JSON types when choosing a starter value or inserting an option.

## Completion in the editor

- While the menu is open, or about to update, Enter and Tab accept an item. Tab moves to the next snippet field only when no menu is open. Escape closes the menu first and then leaves the snippet.
- Brackets and line breaks don't open the menu, so Enter after `{` just starts a new line.
- To open the menu again after an item is accepted, attach the command `editor.action.triggerSuggest` to it. No other command does this.
- Snippets can be nested. `packages/pegea-lsp/src/snippet.ts` keeps one stack per editor.
- An item and its extra edits are one undo step.

Choices in snippets (`${1|a,b|}`) insert the first one, and snippet variables insert their default text.

## `.lang` files

A tab followed by `#` starts a comment at the end of a line. Any other `#` belongs to the text. `##` lines at the top of the file are transformers.

## Languages from extensions

The server lists them in `capabilities.experimental.salpLanguages` when it starts and sends `salp/languages` when they change. VS Code uses this to know which files to open.

## Check

```sh
cargo test -p salp_lsp --lib --tests
pnpm -C packages/pegea-lsp test
pnpm -C packages/pegea test
pnpm -C packages/ide-runtime test
```

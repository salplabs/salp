# Language client

Connects `@salplabs/pegea` to a language server.

```ts
const client = new LanguageClient({ rootUri }, host)
await client.connect(transport)
const features = client.attach(view, uri, languageId, { openLocations })
```

`host` opens files and links and can add icons and triggers. `features` provides commands such as format, rename, references and code actions. Call `features.dispose()` when the editor closes. `client.open` opens a file without a view and returns a function that releases it.

## Rules

- A file is sent once, when it opens. After that, each edit becomes a change event, and consecutive typing extends the last event. Events are sent after the key was handled, or before the next request.
- The server uses the document version of the editor, so each response identifies its text. `OpenDocument` keeps the last 1,024 edits. `offsetAt` and `catchUp` map a response to the current text.
- Completion sends one request per word and filters the list locally. Colors and hints move with the text and are requested again after a pause. Links are only requested while the command key is held.
- Request only visible ranges where the protocol allows it. Hint requests cover the visible rows and some lines around them, are split at folds and run one at a time. The results are shown together, up to 512.
- Popups only render visible rows and are positioned in the frame that shows the text.
- `call.answer` rejects on failure. `call.orUndefined()` returns `undefined` on cancellation or failure and reports non-transient errors to `onError`. A server can return `null` for an empty result.
- Files over four million UTF-16 units still sync with the server. The client skips requests for folding ranges, colors, hints and document links in those files.
- Snippet variables don't read the clipboard.

## Limits

`src/budget.test.ts` limits the download size and the time to filter 5,000 completions. The Markdown renderer is loaded on first use and isn't included. `node bench/hints.mjs` measures hints in Chromium.

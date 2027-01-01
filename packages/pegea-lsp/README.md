# Language client

Connects `@salplabs/pegea` to a language server.

```ts
const client = new LanguageClient({ rootUri }, host)
await client.connect(transport)
const features = client.attach(view, uri, languageId)
```

`host` opens files and links, and can add icons and triggers. `features` has the commands: format, rename, references and code actions. `client.open` tells the server about a file that no editor shows.

## Rules

- **The server gets edits, never files.** A file crosses once, when it opens. After that, each edit becomes a change event at once, from the text before it. Typing on extends the last event. They leave when the key has been handled, or right before a request.
- **The version of a document is the version for the server.** So each answer says by itself which text it is about. `OpenDocument` keeps the last 1024 edits, and `offsetAt` and `catchUp` move an answer to where its text is now.
- **Never ask per key.** One request serves a word: the list is filtered here. Colors and hints move with the text and are asked for again after a pause. Links are only asked for while the command key is held.
- **Only ask for what is visible** where the protocol allows it.
- **Popups only have elements for visible rows**, and get their place in the frame that shows the text.
- A request without an answer is `null` for features. Only a command that the user started reports a problem.

- **A file over four million UTF-16 units has no language server.** Its labels disappear when it grows past that.
- **Hints come in windows.** A request covers the visible rows with some lines around them. Folds split it, and only one runs at a time. The client shows them together once all have arrived, up to 512.
- No snippet variable reads the clipboard.

## Limits

`src/budget.test.ts` limits the download and the time to filter 5,000 suggestions. What shows Markdown doesn't count, because it loads with the first text to show. `node bench/hints.mjs` measures hints in Chromium.

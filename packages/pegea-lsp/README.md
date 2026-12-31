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

## Limits

Tests fail when the client reaches 21.5 KB compressed, or when filtering 5,000 suggestions takes 0.7 ms. What shows Markdown is not part of that. It loads with the first text to show.

Translation hints follow the visible rows with up to 60 lines of context. Each request covers
at most 170 lines and 65,536 UTF-16 units. Folded gaps split the request into consecutive
windows, with one active call. A scroll outside the window cancels it. The client publishes
up to 512 hints and 65,536 units of text and tooltips together after all windows arrive.
The document color request stays independent because it has no range.
For dense replies conversion examines at most 4,096 hints per window and 128 parts
per label. Labels clear when a file crosses the four-million-unit server cutoff.
Run `node bench/hints.mjs` to measure publication and retained heap in Chromium.

Snippet choices appear as a native list. Tap a value or use Alt+Up/Down
in the editor, then Tab to continue. Repeated stops change together.
`TM_FILENAME` and `TM_FILENAME_BASE` come from the attached file URI.
No snippet variable reads the clipboard.

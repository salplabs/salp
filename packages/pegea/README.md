<p>
  <a href="#demo">
    <img src="images/hero.webp" width="100%" alt="Pegea: Just a fancy text box, really. A glowing chain of salps rises from a sea of code that reaches to the horizon.">
  </a>
</p>

# Pegea

Salp's text editor. It renders, highlights and edits text. Files, language servers and other services come from the host application. It has no dependencies.

```sh
npm install @salplabs/pegea
```

Every release of Salp publishes it with the same version number. Before 1.0, a minor version may change the API.

![A file of 1 GB, open at line 9,300,000 of 12,165,667](images/gigabyte.webp)

_A 1 GB file. The status line shows a draw time of 0.3 ms._

- [How it works](docs/how-it-works.md)
- [Benchmarks and limits](docs/speed.md)
- [WebGPU and DOM rendering](docs/webgpu.md)
- [Decorations](docs/decorations.md)

## Performance

| Lower is better              | Pegea WebGPU | Pegea DOM |  Monaco | CodeMirror 6 |
| ---------------------------- | -----------: | --------: | ------: | -----------: |
| Type a character             |      0.66 ms |   1.00 ms | 1.91 ms |      2.83 ms |
| Open another 10 MB file      |       6.8 ms |    7.2 ms |   79 ms |        26 ms |
| Download (brotli)            |        50 KB |     43 KB |  609 KB |       101 KB |
| JavaScript memory with 10 MB |        13 MB |     13 MB |   77 MB |        31 MB |

[Benchmarks and limits](docs/speed.md) has all results and the method.

<p>
  <img src="images/flow.svg" width="100%" alt="Of a file with 12 million lines, Pegea only works on the rows you see. Typing updates only the row with your cursor, and scrolling reuses the rows that leave the screen. WebGPU draws the rows, or the DOM on phones, Linux and in older browsers.">
</p>

Only visible rows are processed. Typing updates one row, and work on the rest of the file is deferred.

## Features

- Multiple carets, folding, search, bracket colors, sticky lines and diffs
- Completion, diagnostics and hints from a language server through [`pegea-lsp`](../pegea-lsp)
- [Decorations](docs/decorations.md): highlights, inline hints and blocks between lines
- Bidirectional text. The browser shapes these rows, also with WebGPU. At a change in direction, two insertion points can share a screen position
- Screen readers. **Screen reader mode** in Settings → Editor keeps visible rows in the DOM and has to be enabled before opening a file

## Demo

```sh
pnpm install
pnpm -C packages/pegea dev
```

Open <http://localhost:5199>, also from a phone in the same network. The samples include a 1 GB file.

## Usage

```ts
import { EditorDocument, EditorModel, EditorView } from '@salplabs/pegea'
import { drawWithGpu } from '@salplabs/pegea/gpu'
import { json } from '@salplabs/pegea/languages'

const model = new EditorModel(new EditorDocument('{ "hello": "world" }', json))
const view = new EditorView(document.body, model)
drawWithGpu(view) // Optional. Without it, the DOM renders the text.
```

## Define a language

`defineLanguage` from `@salplabs/pegea/lexer` compiles a description. Call it once and reuse the result.

```ts
import { defineLanguage, FUNCTION, PROPERTY } from '@salplabs/pegea/lexer'

const shader = defineLanguage({
  name: 'Shader',
  comments: { line: '//', block: ['/*', '*/'] },
  brackets: '{}[]()',
  types: 'float vec3 vec4',
  keywords: 'uniform void return',
  numbers: true,
  wordRole(text, from, to, before, after) {
    return after === 40 ? FUNCTION : before === 46 ? PROPERTY : 0
  }
})
```

- See [the fields](src/lexer/spec.ts) and [examples](src/lexer/examples.ts). `manifestLanguage(name, data)` reads a description from JSON. It rejects callbacks (`wordRole`, `triggers`), which only trusted code may provide.
- A language can have up to nine states. `defineLanguage` throws if there are more. Nesting, interpolation and regex literals need a hand-written `Language`.
- Words and keys are read up to 256 UTF-16 units in each direction. Longer ones can get the default color.
- `verifyLanguage(language, [{ source, tokens, brackets }])` from `@salplabs/pegea/lexer/test` checks a language against examples and for internal consistency.

## Extensions

An extension is a function that takes a view and returns its cleanup. Each has its own entry point.

```ts
import { guides } from '@salplabs/pegea/extensions/guides'
import { stickyLines } from '@salplabs/pegea/extensions/stickyLines'

view.use(guides)
const remove = view.use(stickyLines(3))
remove()
```

Extensions are removed when the view switches documents or is disposed. Install those of the next document before its first flush.

- **Overview:** `overview()` is the ruler. Pass it the `minimap` module to add a minimap. The view needs its own parent element.
- **Diff:** `extensions/diff` takes strings for a read-only diff, or a live `EditorDocument` as the new version, which can then be edited. The original is always read-only.
- **Peek:** the host provides a function that returns the document, or null for a read-only preview. All views of a file must share one document and language server subscription. The host saves the file and has to keep unsaved text alive before the peek releases it. Close the peek before removing its block, and don't write previews to disk.
- **Suggestions:** inline suggestions supplied by the host. Salp has no provider for them.

Themes can set `--salp-code-keyword-weight` and `--salp-code-keyword-style`, and the same for other tokens. Call `view.measure()` after changing a theme directly.

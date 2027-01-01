<p>
  <a href="#try-it">
    <img src="images/hero.webp" width="100%" alt="Pegea: Just a fancy text box, really. A glowing chain of salps rises from a sea of code that reaches to the horizon.">
  </a>
</p>

# Pegea

**It draws, colors and edits the text.**\
Files, language servers and everything else come from the app around it, like Salp.

[**Try it**](#try-it) ·
[How fast](#faster-than-the-editors-you-know) ·
[How it works](docs/how-it-works.md) ·
[Salp](https://github.com/salplabs/salp)

> [!NOTE]
> Pegea is the editor inside Salp and isn't on npm. It's named after _Pegea_, a salp that drifts through warm seas in long, glowing chains.

![A file of 1 GB, open at line 9,300,000 of 12,165,667](images/gigabyte.webp)

_This is one file of 1 GB. The status line shows how long Pegea takes to draw: 0.3 ms._

## Faster than the editors you know

A 120 Hz screen gives an editor 8.3 ms for a frame. **Pegea types a letter in 0.66 ms.** Monaco, the editor in VS Code, needs almost three times as long, and CodeMirror more than four times. Even without WebGPU, Pegea types about twice as fast as Monaco.

| Milliseconds, lower is better | **Pegea WebGPU** | Pegea DOM | Monaco | CodeMirror 6 |
| ----------------------------- | ---------------: | --------: | -----: | -----------: |
| Type a letter                 |         **0.66** |      1.00 |   1.91 |         2.83 |
| Type in a 10 MB file          |         **0.74** |      1.06 |   1.39 |         3.45 |
| Scroll by a line              |             0.52 |  **0.31** |   1.27 |         0.56 |
| Jump three pages              |         **0.63** |      1.60 |   3.56 |         4.64 |
| Open another 1 MB file        |          **1.8** |       2.7 |     26 |           10 |
| Open another 10 MB file       |          **6.8** |       7.2 |     79 |           26 |
| Load the page with 1 MB       |              116 |    **58** |    230 |          100 |

It's also small, and takes little more memory than the file itself:

|                                     | **Pegea WebGPU** | Pegea DOM | Monaco | CodeMirror 6 |
| ----------------------------------- | ---------------: | --------: | -----: | -----------: |
| Download                            |            50 KB | **43 KB** | 609 KB |       101 KB |
| JavaScript memory with a 10 MB file |        **13 MB** | **13 MB** |  77 MB |        31 MB |

All editors had the same features turned on: JSON colors, folding, search, bracket matching, indent guides, several carets and more. We measured on an M1 Mac in Edge. Scrolling with WebGPU is too close to CodeMirror to call. [Speed and limits](docs/speed.md) has the details.

## It only works on what you see

<p>
  <img src="images/flow.svg" width="100%" alt="Of a file with 12 million lines, Pegea only works on the rows you see. Typing updates only the row with your cursor, and scrolling reuses the rows that leave the screen. WebGPU draws the rows, or the DOM on phones, Linux and in older browsers.">
</p>

Your screen shows about fifty lines, whether the file has a hundred or twelve million. So those are the ones Pegea works on. When you type, one row goes to your graphics card, and everything else waits for a quiet moment.

Without WebGPU, the DOM draws the same editor. [WebGPU and the DOM](docs/webgpu.md) explains when that happens, and [How Pegea works](docs/how-it-works.md) walks through the parts.

## Small, but all there

- **Edit in many places at once.** Several carets, folding, search, bracket colors, sticky lines and comparisons of two versions.
- **Help while you type.** Completions, errors and hints from a language server, through [`pegea-lsp`](../pegea-lsp). It never sends the whole file twice.
- **Made to be extended.** Put [highlights, hints or whole blocks](docs/decorations.md) between the lines. They move along as the text changes.
- **Nothing else to install.** Pegea has no dependencies.

The browser shapes mixed Arabic, Hebrew and Latin rows, even with WebGPU enabled. At a change in direction two insertion points can share the same screen position. If you use a screen reader, enable **Screen reader mode** in Settings → Editor before opening a file. This keeps visible rows in the DOM.

## Try it

See for yourself what a gigabyte feels like. From the root of this repository:

```sh
pnpm install
pnpm -C packages/pegea dev
```

Open <http://localhost:5199>, pick the 1 GB sample and scroll. It works on a phone in the same network, too.

A few lines put an editor on a page of your own in this repository:

```ts
import { EditorDocument, EditorModel, EditorView } from '@salplabs/pegea'
import { drawWithGpu } from '@salplabs/pegea/gpu'
import { json } from '@salplabs/pegea/languages'

const model = new EditorModel(new EditorDocument('{ "hello": "world" }', json))
const view = new EditorView(document.body, model)
drawWithGpu(view) // Leave this out to draw with the DOM.
```

Want to make it even faster? [Speed and limits](docs/speed.md) shows how we measure, and which limits a change has to keep.

## Define a language

`defineLanguage` from `@salplabs/pegea/lexer` compiles a description once. Reuse the result for every document. The editor itself doesn't import the builder.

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

- [The fields](src/lexer/spec.ts) and [examples](src/lexer/examples.ts) are in the code. `manifestLanguage(name, data)` reads the same from JSON and rejects callbacks, because only trusted code may supply `wordRole` and `triggers`.
- A language has up to nine states. Larger ones fail when they are defined. Nesting, interpolation and regex literals need a hand-written `Language`.
- Words and keys are only looked at 256 UTF-16 units to each side, so one enormous line can't stall scrolling. Longer ones can get the general color.
- Test a language with `verifyLanguage(language, [{ source, tokens, brackets }])` from `@salplabs/pegea/lexer/test`. It checks the lexer's parts against each other and against your examples.

## Extensions

An extension is a function from a view to its cleanup. Every one has its own entry, so an application only downloads what it uses.

```ts
import { guides } from '@salplabs/pegea/extensions/guides'
import { stickyLines } from '@salplabs/pegea/extensions/stickyLines'

view.use(guides)
const remove = view.use(stickyLines(3))
remove()
```

Switching documents and disposing the view detach extensions too. Install those of the next document before its first flush.

- **Overview:** `overview()` is the ruler. Pass it the `minimap` module to add the map. Give the view a parent of its own.
- **Comparison:** `extensions/diff` takes strings for a read-only review, or a live `EditorDocument` as the new version to edit it with its own undo history. The original is always read-only.
- **Peek:** the host passes a function that lends the document, or returns null for a read-only preview. Every view of a file has to share one document and its language server subscription. The host saves, and keeps unsaved text alive before the peek lets go. Close the peek before you remove its block. Never copy a preview back to disk.
- **Suggestions:** the editor shows grey text that a host supplies. No provider runs in Salp.

Themes can set `--salp-code-keyword-weight` and `--salp-code-keyword-style`, and the same for other tokens. Call `view.measure()` after you change a theme directly.

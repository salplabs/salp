<p>
  <a href="#try-it">
    <img src="images/hero.webp" width="100%" alt="Pegea: Open a gigabyte. Keep typing. A glowing chain of salps rises from a sea of code that reaches to the horizon.">
  </a>
</p>

# Pegea

**The code editor that never makes you wait.**\
Open twelve million lines, jump to the middle and start typing. It feels like an empty file, down to the last color.

[**Try it**](#try-it) ·
[How fast](#faster-than-the-editors-you-know) ·
[How it works](docs/how-it-works.md) ·
[Salp](https://github.com/salpland/salp)

> [!NOTE]
> Pegea is the editor inside Salp and isn't on npm. It's named after _Pegea_, a salp that drifts through warm seas in long, glowing chains.

![A file of 1 GB, open at line 9,300,000 of 12,165,667](images/gigabyte.webp)

_This is one file of 1 GB. The status line shows how long Pegea takes to draw: 0.3 ms._

## Faster than the editors you know

A 120 Hz screen gives an editor 8.3 ms for a frame. **Pegea types a letter in 0.62 ms.** That's about a quarter of what Monaco needs, the editor in VS Code, and a tenth of CodeMirror. Even without WebGPU, Pegea types three times as fast as both.

| Milliseconds, lower is better | **Pegea WebGPU** | Pegea DOM | Monaco WebGPU | Monaco DOM | CodeMirror 6 |
| ----------------------------- | ---------------: | --------: | ------------: | ---------: | -----------: |
| Type a letter                 |         **0.62** |      0.84 |          4.39 |       2.62 |         6.02 |
| Type in a 19 MB file          |         **0.73** |      0.81 |       no text |       2.38 |        11.05 |
| Scroll by a line              |             0.45 |  **0.33** |          3.43 |       1.78 |         0.57 |
| Jump three pages              |         **0.55** |      1.26 |          4.14 |       5.76 |        12.10 |
| Open the first 1 MB file      |            **8** |        13 |            56 |         57 |           26 |
| Open another 1 MB file        |            **2** |     **2** |            36 |         30 |           11 |
| Open a 19 MB file             |            **7** |     **7** |            79 |         74 |           18 |

And there's hardly anything to download: **45 KB** with WebGPU and 38 KB without. CodeMirror takes 112 KB, and Monaco 812 KB with all of its languages.

We measured this on an M1 Mac in Edge. Monaco's WebGPU mode is experimental: far down in the large file, it showed line numbers but no text. Scrolling is too close to CodeMirror to call, as its slow frames are just as rare, though they take much longer. [All the numbers](docs/speed.md) have the details.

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
import { EditorDocument, EditorModel, EditorView } from '@salpland/pegea'
import { drawWithGpu } from '@salpland/pegea/gpu'
import { json } from '@salpland/pegea/languages'

const model = new EditorModel(new EditorDocument('{ "hello": "world" }', json))
const view = new EditorView(document.body, model)
drawWithGpu(view) // Leave this out to draw with the DOM.
```

Want to make it even faster? [Speed and limits](docs/speed.md) shows how we measure, and which limits a change has to keep.

### Define a language

Import `defineLanguage` from `@salpland/pegea/lexer`. Compile once, then reuse the
language across documents. The editor does not import the builder.

```ts
import { defineLanguage, FUNCTION, PROPERTY } from '@salpland/pegea/lexer'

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

`manifestLanguage(name, data)` validates JSON and rejects callbacks. Only trusted
application code may supply `wordRole` or `triggers`. A trigger is keyed by one
ASCII character, adds runs with `runs.add(from, end, role)` and returns the first
unconsumed UTF-16 offset. It must advance within the line and respect structural
delimiters. See [the examples](src/lexer/examples.ts) and [the data fields](src/lexer/spec.ts).
Use `verifyLanguage(language, [{ source, tokens, brackets }])` from
`@salpland/pegea/lexer/test` with independent examples. It checks the table, tree,
brackets and token cuts against each other and reports the first disagreement.

The tree composes up to nine states in one integer. Over-budget grammars fail at
definition. Nesting, interpolation and regex literals require a hand-written
`Language`. The low-level kit exports word scanners, roles, run readers,
`TokenRuns`, `BracketList`, types and `withContext`. Table storage and shared
scratch state remain internal. At a cut, supply the document and line part to
`tokenize` as the view does. Structural state is exact. Word and key lookaround
extends 256 UTF-16 units on each side so one enormous line cannot stall scrolling.
Longer unresolved context can use the general name or string color.

Run `node bench/geometry.mjs` for the phone-width mixed-script checks and
`node bench/lexer.mjs [--dom] [--molang] [--rounds=5]` to alternate fresh browsers
between hand-written and compiled lexers. The latter prints individual samples,
including probe-adjusted times, retained heap and heap after closing.
It also checks the state at the end of a 50,000-line script after inserting a
comment opener at the start. The 95th percentile of 101 edits must stay under
or at 1 ms. For the standard suite, `node bench/browser.mjs --samples` prints
each browser's load, raw and probe-adjusted results, including the distribution
of 300 scroll frames. Pass `--dom` to test without WebGPU.

## Extensions

An `Extension` is a function from an editor view to a cleanup function. Use the
returned function to detach early. Switching documents and disposing the view
also detach the extension. Install the next document's features before its first
flush. Import only the entries the host uses.

```ts
import { guides } from '@salpland/pegea/extensions/guides'
import { stickyLines } from '@salpland/pegea/extensions/stickyLines'
view.use(guides) // indentation guides and the whitespace option
const remove = view.use(stickyLines(3))
remove()
```

Search, selectionMatches and directives have separate entries. Git markers use
`@salpland/pegea/extensions/git`. The comparison view loads from
`@salpland/pegea/extensions/diff` only when requested.

## Token faces

Use CSS variables such as `--salp-code-keyword-weight: bold` and
`--salp-code-keyword-style: italic` on the editor. Supported weights are normal,
bold and 700. Types use bold and comments use italic by default. Call
`view.measure()` when changing the editor theme directly. Styled glyphs share the
regular atlas texture and baseline. Only rows with styled runs need DOM spans.

### Document overview

Use `view.use(overview())` from `@salpland/pegea/extensions/overview` for a clickable
ruler. Git, matches and diagnostics have independent lanes. Pass the
`@salpland/pegea/extensions/minimap` module to `overview` to add the draggable token
map. The ruler tracks the whole document, the adjacent map tracks a window around
the slider. Both follow folds, wrapping and block heights. Use a dedicated parent
for the view. In the IDE, enable Minimap in Editor settings on a wide desktop.
Narrow panes, touch and screen reader mode keep the space for code. Use Find,
Go to Problem and Previous/Next Change without the map.

### Editing commands

On desktop use Mod+Alt+Left/Right to move by a part of an identifier, adding
Shift to select. Mod+Alt+Backspace/Delete removes one part. Mod is Command on
Mac and Control elsewhere. For a rectangle, press Mod+K then Shift and an arrow.
Mod+K followed by J joins lines, A/R sorts ascending/descending, T trims trailing
spaces and tabs, and U/L changes case. The IDE also offers these transformations
in the editor menu. Rebind shortcuts in Settings.

Paste at an indented blank prefix to rebase a multiline fragment. Whole lines
copied without a selection still paste above the caret. In Replace, Preserve case
adapts the replacement to upper, lower or initial capitals after expanding groups.

Use the mouse or pen to drag selected text, including multiple selections.
Hold Option on Mac or Control elsewhere to copy. Escape cancels. Dragging from
a read-only pane always copies, and dropping inside the original selection does
nothing. Moving within a file is one undo step. Between files each document
owns its undo step. On touch, use the native selection handles and Cut, Copy
or Paste. File drops continue to belong to the host.

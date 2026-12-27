# Code editor

A prototype of Salp's own text editor, meant to replace CodeMirror. It has no dependencies, and the IDE does not use it yet.

```sh
pnpm -C packages/code-editor dev
```

This opens a demo on port 5199, also for phones in the same network. It has samples of up to 1 GB and a benchmark. Add `?sample=1gb` or `?paint=gpu` to the URL to preselect one.

## The rule

**Work per keystroke and per frame never grows with the file.** It may grow with the number of visible lines, and with the logarithm of the file size. Anything that needs the whole file runs in the background, in parts.

## How it works

| Part        | Where                    | What it does                                                                                                                                             |
| ----------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text        | `src/text`               | An immutable balanced tree of chunks. Edits copy only the path to one leaf                                                                               |
| Lexer state | `src/text/flow.ts`       | Every tree node knows how its text changes the lexer state, packed in one integer. So the color of any line is known without reading the lines before it |
| Model       | `src/model`              | Selections, changes and undo, without a page. Undo shares text with the document                                                                         |
| Rows        | `src/view/rows.ts`       | Renders visible lines and reuses their elements                                                                                                          |
| Painter     | `src/view/painter.ts`    | Colors tokens with custom highlights, or with spans                                                                                                      |
| Scrolling   | `src/view/scrollAxis.ts` | Native scrolling, also for documents larger than the largest element a browser can show                                                                  |
| Input       | `src/view/input.ts`      | Turns events into edits. Only an IME may edit a row by itself; the row is then read back                                                                 |
| Surface     | `src/view/surface.ts`    | Optional. Draws everything visible in place of the page; `src/gpu` does this with WebGPU                                                                 |

Good to know:

- WebKit colors with spans, because its custom highlights drop frames until [bug 323171](https://bugs.webkit.org/show_bug.cgi?id=323171) is fixed in the versions we ship on. `defaultPaintMode` decides this.
- Code that runs per keystroke or frame avoids allocations: it reuses rows, buffers and the window object, and keeps numbers in typed arrays. Measure with Chromium's allocation profiler before and after you change it.
- Touch devices keep the browser's own caret, selection handles and magnifier.

## WebGPU

```ts
import { GpuSurface } from '@salpland/code-editor/gpu'

const surface = await GpuSurface.create(() => {
  /* The GPU stopped working. Create a new view. */
})
new EditorView(parent, model, { surface: surface ?? undefined })
```

Every row has a slot in a buffer on the GPU, with 8 bytes per character, where it stays until its text changes. So scrolling only sends where the rows are, and typing sends one row. Glyphs come from a texture that the browser's own text renderer fills. The page keeps only the rows that hold the selection, invisibly, so that keyboards and IMEs work as usual.

It is an option beside the page renderer, which has to stay:

- `create` returns null without WebGPU: in WebKitGTK, so in our Linux app, and on pages without HTTPS other than localhost.
- Touch devices ignore the surface, because their selection handles need the text in the page.
- Screen readers only get the rows that hold the selection, and the browser's search finds nothing else either.
- The underline of a running IME composition is not drawn.
- Joined scripts like Arabic show as separate letters.
- Call `measure()` after a theme change that is not a change of the system's color scheme.

## What is missing

The IDE needs all of these before it can switch:

1. **Line heights that differ**, for word wrap, folding, widgets between lines (Git changes, line comments) and sticky scroll. Rows are placed by `line * lineHeight` today, so a tree of heights comes first.
2. **Marks that move with the text**, for diagnostics, search results, bracket colors, breakpoints and Git changes, in a tree with relative positions.
3. **Other languages**: JavaScript, Molang, `.mcfunction`, `.lang`, transformers and languages from extensions. The lexer state has at most eight values, which is too few for nested template strings.
4. **Services**: completion, snippets, signature help, hover, search and replace, merge view, and the configurable shortcuts.
5. **A document interface without whole strings.** `commitSource(source: string)` and `documentChange` in `apps/ide/app/workbench/codemirror/runtime` copy or compare the whole file for each edit. The language server client, undo history and saving have to take `Changes` and `Text` instead.

Not checked yet: 120 Hz displays, real phones, Linux and screen readers. Right-to-left text is not supported.

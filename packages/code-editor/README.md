# Code editor

A prototype of Salp's own text editor, meant to replace CodeMirror. It has no dependencies, and the IDE does not use it yet.

```sh
pnpm -C packages/code-editor dev
```

This opens a demo on port 5199, also for phones in the same network. It has samples of up to 1 GB and a benchmark. Add `?sample=1gb` or `?paint=gpu` to the URL to preselect one.

## The rule

**Work per keystroke and per frame never grows with the file.** It may grow with the number of visible lines, and with the logarithm of the file size. Anything that needs the whole file runs in the background, in parts.

## How it works

| Part        | Where                    | What it does                                                                                                                                              |
| ----------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text        | `src/text`               | An immutable balanced tree of chunks. Edits copy only the path to one leaf                                                                                |
| Lexer state | `src/text/flow.ts`       | Every tree node knows how its text changes the lexer state, packed in one integer. So the color of any line is known without reading the lines before it  |
| Model       | `src/model`              | Selections, changes and undo, without a page. Undo shares text with the document                                                                          |
| Brackets    | `src/text/brackets.ts`   | Every tree node knows how its brackets change the depth, so pairs, colors and folds are found without a parser. Read in idle time, a few chunks at a time |
| Marks       | `src/marks`              | Ranges that move with the text, millions if needed. An edit touches only those next to it                                                                 |
| Line layout | `src/layout`             | Heights of wrapped, folded and separated lines. All other lines are arithmetic                                                                            |
| Rows        | `src/view/rows.ts`       | Renders visible rows and reuses their elements. A wrapped line has several                                                                                |
| Painter     | `src/view/painter.ts`    | Colors tokens with custom highlights, or with spans                                                                                                       |
| Scrolling   | `src/view/scrollAxis.ts` | Native scrolling, also for documents larger than the largest element a browser can show                                                                   |
| Input       | `src/view/input.ts`      | Turns events into edits. Only an IME may edit a row by itself; the row is then read back                                                                  |
| Surface     | `src/view/surface.ts`    | Optional. Draws everything visible in place of the page; `src/gpu` does this with WebGPU                                                                  |

Good to know:

- WebKit colors with spans, because its custom highlights drop frames until [bug 323171](https://bugs.webkit.org/show_bug.cgi?id=323171) is fixed in the versions we ship on. `defaultPaintMode` decides this.
- Code that runs per keystroke or frame avoids allocations: it reuses rows, buffers and the window object, and keeps numbers in typed arrays. Measure with Chromium's allocation profiler before and after you change it.
- Touch devices keep the browser's own caret, selection handles and magnifier.

## Decorations

Features never draw by themselves. They fill a `MarkSet` once, and it moves with the text until they fill it again:

```ts
const ERROR = defineMark({ paint: paintOf(defineColor('error'), WAVE), place: 'under' })
const problems = new MarkSet()
problems.set(starts, ends, values) // typed arrays, sorted by start; values from markValue(ERROR, index)
const hide = view.showMarks(problems)
```

`showColors` changes text colors, for semantic tokens. `showLabels` puts text between characters, for inlay hints and color swatches. `addBlock` puts an element between two lines. Both renderers draw all of them. Add `?marks` or `?wrap` to the demo's URL to see them.

## Measured

`pnpm run bench` times the data structures. Script time per frame on an M1 with WebGPU and a 1 MB file, with other work running on the machine:

| Work             | Plain        | With every decoration on |
| ---------------- | ------------ | ------------------------ |
| Type a character | 0.04–0.06 ms | 0.11–0.13 ms             |
| Scroll a little  | 0.03–0.04 ms | 0.05–0.06 ms             |
| Scroll a screen  | 0.09–0.12 ms | 0.17–0.19 ms             |

This leaves out what the browser and GPU do afterwards. Compressed, the core is 29 KB and the WebGPU renderer 6 KB.

### Limits

Tests fail when typing, scrolling or jumping takes 1 ms with everything on, when opening a file of 1 MB takes 5 ms or 3 MB of memory, or when the core reaches 40 KB compressed.

`pnpm bench:browser` measures the same in a real browser, along with the first opening after a page loads, and fails beyond `bench/limits.json`. Run it before and after a change to a hot path; `--dom` measures the page renderer. Only raise a limit as a decision of its own.

| WebGPU, whole main thread | Measured | Limit  |
| ------------------------- | -------- | ------ |
| Open 1 MB, first time     | 22 ms    | 30 ms  |
| Open 1 MB, next time      | 3 ms     | 5 ms   |
| Open 20 MB, next time     | 14 ms    | 20 ms  |
| Memory with 1 MB open     | 1.5 MB   | 2.5 MB |
| Type                      | 0.6 ms   | 1 ms   |
| Scroll by a line          | 0.5 ms   | 1 ms   |
| Jump 3 pages              | 0.5 ms   | 1 ms   |
| Jump 3 pages in 20 MB     | 0.8 ms   | 1.2 ms |

Call `connectGpu()` from `@salpland/code-editor/gpu` while the application starts, so the first editor does not wait for the GPU.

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
- Joined scripts like Arabic show as separate letters.
- Call `measure()` after a theme change that is not a change of the system's color scheme.

## What is missing

The IDE needs all of these before it can switch:

1. **Other languages**: JavaScript, Molang, `.mcfunction`, `.lang`, transformers and languages from extensions. The lexer state has at most eight values, which is too few for nested template strings.
2. **Services**: completion, snippets, signature help, hover, search and replace, merge view, and the configurable shortcuts.
3. **A document interface without whole strings in the IDE.** `commitSource(source: string)` and `documentChange` in `apps/ide/app/workbench/codemirror/runtime` copy or compare the whole file for each edit. The language server client, undo history and saving have to take `Changes` and `Text` instead.

Not checked yet: 120 Hz displays, real phones, Linux and screen readers. Right-to-left text is not supported.

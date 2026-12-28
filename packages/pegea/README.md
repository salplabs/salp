# Pegea

Salp's own code editor. It has no dependencies. The IDE uses it for every text file, and puts its own panels, menus and preferences on top in `apps/ide/app/workbench/codeEditor`. `packages/lsp-client` connects it to a language server.

```sh
pnpm -C packages/pegea dev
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
| Brackets    | `src/text/brackets.ts`   | Every tree node knows how its brackets change the depth, so pairs, colors and folds are found without a parser. Only read as far as needed               |
| Marks       | `src/marks`              | Ranges that move with the text, millions if needed. An edit touches only those next to it                                                                |
| Line layout | `src/layout`             | Heights of wrapped, folded and separated lines. All other lines are arithmetic                                                                           |
| Rows        | `src/view/rows.ts`       | Renders visible rows and reuses their elements. A wrapped line has several                                                                               |
| Painter     | `src/view/painter.ts`    | Colors tokens with spans                                                                                                                                 |
| Scrolling   | `src/view/scrollAxis.ts` | Native scrolling, also for documents larger than the largest element a browser can show                                                                  |
| Input       | `src/view/input.ts`      | Turns events into edits. Only an IME may edit a row by itself; the row is then read back                                                                 |
| Input field | `src/view/inputField.ts` | Has the keyboard while a surface draws the rows, with the text around the caret for IMEs, screen readers and menus                                       |
| Surface     | `src/view/surface.ts`    | Optional. Draws everything visible in place of the page; `src/gpu` does this with WebGPU                                                                 |

Good to know:

- While the page scrolls, rows are added a dozen at a time, and nothing is written in between.
- The colors of brackets depend on everything above them. After a jump in a file of more than 2 MB, they can follow a moment later.
- After a jump, only the rows on the screen are drawn. Those around them follow once nothing moves.
- Tokens are spans, not custom highlights. With those, browsers go through all highlighted ranges again when one changes, and Chromium works out highlight styles for every element.
- Questions about brackets and lexer states inside a chunk use `src/text/reading.ts`, which remembers what each block of 512 characters adds up to. Leaves cut from a chunk share it.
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

## Speed

`pnpm run bench` times the data structures.

### Limits

Tests fail when typing, scrolling or jumping takes 1 ms of script with everything on, when opening a file of 1 MB takes 5 ms or 3 MB of memory, or when the core reaches 42 KB compressed.

`pnpm bench:browser` measures the same in a real browser, along with the first opening after a page loads, and fails beyond `bench/limits.json`. Run it before and after a change to a hot path; `--dom` measures the page renderer. Only raise a limit as a decision of its own.

Whole main thread, at full speed, on an M1:

| Work                  | WebGPU | Page   |
| --------------------- | ------ | ------ |
| Open 1 MB, first time | 10 ms  | 11 ms  |
| Open 1 MB, next time  | 1.3 ms | 1.6 ms |
| Open 20 MB, next time | 4.4 ms | 5.6 ms |
| Memory with 1 MB open | 1.5 MB | 1.5 MB |
| Type                  | 0.8 ms | 1.1 ms |
| Type in 20 MB         | 0.9 ms | 1.4 ms |
| Scroll by a line      | 0.6 ms | 0.5 ms |
| Jump 3 pages          | 0.8 ms | 1.6 ms |
| Jump 3 pages in 20 MB | 0.9 ms | 1.7 ms |

Most of a scrolled frame is the browser showing it: an empty page with WebGPU takes more than half as long.

Typing uses real keys, so the work of the browser counts, too.

A computer that waits for keys runs up to 2.5 times slower than a busy one. So the benchmark also times some fixed work, and compares with the limits what is left without that.

## WebGPU

```ts
import { connectGpu, drawWithGpu } from '@salpland/pegea/gpu'

void connectGpu() // While the application starts, so the first editor does not wait.
const view = new EditorView(parent, model)
const stop = drawWithGpu(view)
```

The IDE draws all files and text comparisons this way, unless the user turns off **GPU rendering**. Expression fields stay with the page.

Every row has a slot in a buffer on the GPU, with 8 bytes per character, where it stays until its text changes. So scrolling only sends where the rows are, and typing sends one row. Glyphs come from a texture that the browser's own text renderer fills. No row is in the page. An invisible field has the keyboard instead, because a browser styles, lays out and paints an editable row with every key. The editor handles keys by itself, so the field gets the text around the caret only after a pause of 50 ms, or as soon as an IME asks for it.

The page renderer has to stay, because `drawWithGpu` leaves some work to it. `EditorView.setSurface` changes between both without losing anything:

- Until the GPU is ready, and after it failed until it is back.
- Without WebGPU: in WebKitGTK, so in our Linux app, without a graphics card, and on pages without HTTPS other than localhost.
- On touch devices, because their selection handles need the text in the page.
- Single rows with joined letters or text from the right, such as Arabic.
- Screen readers only get the line of the caret or the selection, so their users have to turn the GPU off. A page cannot find out about them.

A surface reads fonts and colors when they change: with attributes of the root element, the color scheme, loaded fonts and the scale of the display. After any other change, call `measure()`.

## What is missing

- Right-to-left text.
- Nobody has checked real phones in the IDE, Linux or screen readers yet.

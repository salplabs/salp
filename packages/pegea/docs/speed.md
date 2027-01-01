# Benchmarks and limits

## Results

All editors had the same features enabled: JSON colors, line numbers, undo, active line, folding, bracket matching, auto-closing brackets, indent guides, search and replace, selection highlights, multiple carets, line commands and dragging text.

| Milliseconds unless noted, lower is better | Pegea WebGPU | Pegea DOM | Monaco | CodeMirror 6 |
| ------------------------------------------ | -----------: | --------: | -----: | -----------: |
| Type a character                           |         0.66 |      1.00 |   1.91 |         2.83 |
| Type in 10 MB                              |         0.74 |      1.06 |   1.39 |         3.45 |
| Scroll by a line                           |         0.52 |      0.31 |   1.27 |         0.56 |
| Jump 3 pages                               |         0.63 |      1.60 |   3.56 |         4.64 |
| Jump 3 pages in 10 MB                      |         0.70 |      1.54 |   3.18 |         5.59 |
| Open another file of 1 MB                  |          1.8 |       2.7 |   25.8 |         10.4 |
| Open another file of 10 MB                 |          6.8 |       7.2 |   79.2 |         26.3 |
| Load the page with 1 MB                    |          116 |        58 |    230 |          100 |
| JavaScript memory with 1 MB, in MB         |          3.1 |       2.9 |   26.9 |          7.1 |
| JavaScript memory with 10 MB, in MB        |         12.9 |      12.7 |   77.5 |         30.9 |
| Download, in KB (brotli)                   |           50 |        43 |    609 |          101 |

### Method

Medians of seven rounds in fresh browsers with alternating editors: headless Edge at 2x on an M1, December 30, 2026, Monaco 0.58.0 and `@codemirror/view` 6.44.5. The text is nested JSON with varying values, in the same font and size.

- **Typing, scrolling, jumping:** total main-thread time, including the browser's own work, normalized to full CPU speed. Typing uses real key events inside a string, so the JSON stays valid.
- **Opening a file:** main-thread time in an existing editor until the text is highlighted. Later background work isn't included.
- **Loading the page:** time from an empty page until the text is highlighted, with a local server. With WebGPU, this includes creating the device.
- **Memory:** JavaScript heap with typed arrays and the text. DOM and graphics memory aren't included.
- **Download:** one bundle per editor with these features, styles and the JSON language. Monaco's icon font and worker aren't included.

Limitations:

- Most results vary by up to a third between rounds, some for opening files by more. Scrolling in CodeMirror and Pegea with WebGPU is a tie.
- CodeMirror has no built-in bracket pair colors, and Monaco disables them in the large file. Pegea has no search panel, so the benchmark adds a simple one.
- CodeMirror's indent guides come from `@replit/codemirror-indentation-markers`.
- Monaco uses its default DOM renderer. Its WebGPU renderer is experimental.

## Commands

Run these in `packages/pegea`. Browser benchmarks need Edge, Chrome or Chromium.

| Command                                   | Purpose                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `pnpm test`                               | Tests, including speed and size limits                                    |
| `pnpm bench`                              | Text, lexer and marks in Node                                             |
| `pnpm bench:browser`                      | Opening, typing, scrolling and memory, compared with `bench/limits.json`  |
| `node bench/geometry.mjs`                 | Carets, wrapping and mixed scripts with both renderers on a narrow screen |
| `node bench/extensions.mjs`               | Peek and other extensions, including leaked nodes, listeners and memory   |
| `node bench/lexer.mjs [--dom] [--molang]` | Hand-written lexers compared with compiled ones                           |

Options of `bench:browser`: `--dom`, `--rounds=5`, `--samples` (prints every result), `--fixture=json|mixed|molang`, and `--mode` with `marks`, `map`, `lens`, `many`, `sticky`, `search`, `git` or `full`.

Measure changes to code that runs per key press or frame before and after, on an otherwise idle computer.

The limits are in `src/size.budget.test.ts`, `src/speed.budget.test.ts` and `bench/limits.json`. They are never raised.

## Benchmark design

- Presenting a frame dominates scrolling. An empty WebGPU page takes more than half as long as a full one.
- An idle CPU can run three times slower than a busy one and changes its clock within moments. Each measured frame therefore includes a fixed workload, the probe. Its time is subtracted and used to normalize the rest to full speed.

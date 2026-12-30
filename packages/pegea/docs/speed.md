# Speed and limits

## All the numbers

We compared the editors twice, each time with the same features in all of them. Lower is better everywhere.

### With the features of a code editor

JSON colors, line numbers, undo, the active line, folding, bracket matching, closing brackets, indent guides, search and replace, highlights for the selected text, several carets, line commands and dragging text.

| Milliseconds, unless it says otherwise | Pegea WebGPU | Pegea DOM | Monaco | CodeMirror 6 |
| -------------------------------------- | -----------: | --------: | -----: | -----------: |
| Type a character                       |         0.66 |      1.00 |   1.91 |         2.83 |
| Type in 10 MB                          |         0.74 |      1.06 |   1.39 |         3.45 |
| Scroll by a line                       |         0.52 |      0.31 |   1.27 |         0.56 |
| Jump 3 pages                           |         0.63 |      1.60 |   3.56 |         4.64 |
| Jump 3 pages in 10 MB                  |         0.70 |      1.54 |   3.18 |         5.59 |
| Open another file of 1 MB              |          1.8 |       2.7 |   25.8 |         10.4 |
| Open another file of 10 MB             |          6.8 |       7.2 |   79.2 |         26.3 |
| Load the page with 1 MB                |          116 |        58 |    230 |          100 |
| JavaScript memory with 1 MB, in MB     |          3.1 |       2.9 |   26.9 |          7.1 |
| JavaScript memory with 10 MB, in MB    |         12.9 |      12.7 |   77.5 |         30.9 |
| Code to download, in KB (brotli)       |           50 |        43 |    609 |          101 |

### With only the basics

JSON colors, line numbers, undo and the active line.

| Milliseconds, unless it says otherwise | Pegea WebGPU | Pegea DOM | Monaco | CodeMirror 6 |
| -------------------------------------- | -----------: | --------: | -----: | -----------: |
| Type a character                       |         0.65 |      0.90 |   1.38 |         2.37 |
| Type in 10 MB                          |         0.75 |      1.19 |   1.08 |         3.23 |
| Scroll by a line                       |         0.51 |      0.31 |   0.83 |         0.56 |
| Jump 3 pages                           |         0.59 |      1.27 |   2.51 |         3.61 |
| Jump 3 pages in 10 MB                  |         0.69 |      1.24 |   2.43 |         4.59 |
| Open another file of 1 MB              |          1.6 |       2.4 |   16.1 |          9.5 |
| Open another file of 10 MB             |          6.9 |       7.5 |   67.0 |         29.3 |
| Load the page with 1 MB                |          105 |        57 |    267 |           87 |
| JavaScript memory with 1 MB, in MB     |          3.0 |       2.7 |   22.1 |          6.6 |
| JavaScript memory with 10 MB, in MB    |         12.5 |      12.3 |   75.3 |         30.4 |
| Code to download, in KB (brotli)       |           41 |        34 |    573 |           89 |

### How we measured

Each number is the median of seven rounds in fresh browsers, with the editors taking turns: headless Edge at 2x on an M1, on December 30, 2026, with Monaco 0.58.0 and `@codemirror/view` 6.44.5. The text is nested JSON with different values, and all editors show it in the same font and size.

- **Typing, scrolling and jumping** count everything that the main thread does, including the browser's own work, at the full speed of the processor. Typing uses real keys inside of a string, so the JSON stays valid.
- **Opening another file** happens in an editor that is already there, as when you switch tabs. It counts the main thread's work until the text has its colors. What an editor goes on to do in the background doesn't count.
- **Loading the page** is the time from an empty page until the text has its colors, with a server on the same computer. With WebGPU, this includes connecting to the graphics card.
- **JavaScript memory** is the heap with typed arrays and the text of the file. It leaves out what the browser needs for the page and for graphics.
- **The download** is one bundle for each editor with only the features above and only JSON as a language. It includes styles, but not Monaco's icon font or its worker, which wasn't needed.

Read them with some care:

- **Earlier versions of this table were wrong.** They counted Monaco with all of its languages, and only a part of everyone's memory. Pegea's lead at typing also was too large.
- Small differences mean nothing. Between rounds, most times vary by up to a third, and some for opening files by more. Scrolling is a tie between CodeMirror and Pegea with WebGPU. So is typing in 10 MB with only the basics between Monaco and Pegea with the DOM.
- Not everything could be equal. Pegea and Monaco color pairs of brackets in the first table, but CodeMirror has nothing built in for that, and Monaco stops doing it in the large file. Pegea always frames matching brackets. It has no search panel of its own, so we gave it a plain one.
- CodeMirror's indent guides come from `@replit/codemirror-indentation-markers`.
- Monaco draws with the DOM here, as it does by default. Its WebGPU mode is experimental.

## Test and measure a change

```sh
pnpm -C packages/pegea test            # tests, with limits for speed and size
pnpm -C packages/pegea bench           # times the text and marks without a browser
pnpm -C packages/pegea bench:browser   # times a real browser; needs Edge, Chrome or Chromium
```

Run `bench:browser` before and after you change something that runs with every key or frame, and add `--dom` to measure the DOM instead of WebGPU. Run it alone, as other work on your computer changes the results.

## Limits

Tests fail when Pegea gets slow or big:

- Typing, scrolling and jumping may take 1 ms of script with everything turned on.
- Opening 1 MB may take 5 ms and 3 MB of memory.
- The core may reach 41 KB compressed.

The browser benchmark has stricter limits in `bench/limits.json`. Only raise one as a decision of its own.

## Why the benchmark works the way it does

- Most of a scrolled frame is the browser showing it. An empty page with WebGPU takes more than half as long.
- Typing uses real keys, so the work of the browser counts, too.
- A computer that waits for keys can run three times slower than a busy one, and changes its speed within moments. So every measured frame also does a little fixed work, the probe. The benchmark takes the time of the probe out, and uses it to work out how long the rest would take at full speed.

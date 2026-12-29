# Speed and limits

## All the numbers

| Milliseconds, unless it says otherwise | Pegea WebGPU | Pegea DOM | Monaco WebGPU | Monaco DOM | CodeMirror 6 |
| -------------------------------------- | -----------: | --------: | ------------: | ---------: | -----------: |
| Type a character                       |         0.62 |      0.84 |          4.39 |       2.62 |         6.02 |
| Type in 19 MB                          |         0.73 |      0.81 |       no text |       2.38 |        11.05 |
| Scroll by a line                       |         0.45 |      0.33 |          3.43 |       1.78 |         0.57 |
| 95% of scroll frames are below         |         0.91 |      1.32 |          4.15 |       2.12 |         1.25 |
| Slowest scroll frame of 90             |         1.59 |      2.13 |          4.64 |       2.39 |         7.88 |
| Jump 3 pages                           |         0.55 |      1.26 |          4.14 |       5.76 |        12.10 |
| Jump 3 pages in 19 MB                  |         0.65 |      1.10 |       no text |       5.53 |        14.32 |
| Open 1 MB, the first file              |          7.8 |      12.8 |          56.0 |       56.8 |         25.7 |
| Open 1 MB, after another file          |          2.5 |       2.4 |          35.7 |       30.0 |         10.7 |
| Open 19 MB                             |          7.0 |       6.9 |          79.3 |       74.4 |         17.8 |
| Memory with 19 MB open, in MB          |           21 |        21 |            54 |         53 |           30 |
| Garbage per typed character, in KB     |            5 |         5 |           913 |        517 |        5,011 |
| Code to download, in KB (brotli)       |           44 |        37 |           812 |        813 |          112 |

Each number comes from seven fresh browsers, with the editors taking turns: headless Edge at 2x on an M1. It counts everything that the main thread does, including the browser's own work, at the full speed of the processor. Opening shows the fastest of the seven, everything else the median.

Read them with some care:

- **Earlier versions of this table were wrong.** They measured the speed of the processor once per browser, but it changes all the time. Monaco looked about twice as fast as it is, and seemed to win some rows.
- Rounds still vary, the smallest numbers by up to twice. The lead over CodeMirror at scrolling is within that.
- When we draw with the DOM, slow scroll frames are as rare as in CodeMirror. Its slowest take almost four times as long.
- Monaco with WebGPU showed no text far down in the 19 MB file, so there is nothing to compare. In a second editor on the same page it drew nothing at all, so both Monaco versions keep one editor and change its file, as VS Code does. The others start a new editor for each file.
- The processor also slows down in the middle of opening a file, which we can't correct. The fastest run is the fairest there, above all to Monaco.
- Monaco comes with all of its languages.
- CodeMirror ran without indent guides, bracket colors or sticky lines.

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

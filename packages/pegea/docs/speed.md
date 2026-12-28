# Speed and limits

## All the numbers

| Milliseconds, unless it says otherwise | Pegea WebGPU | Pegea page | CodeMirror 6 | Monaco | Monaco WebGPU |
| -------------------------------------- | -----------: | ---------: | -----------: | -----: | ------------: |
| Type a character                       |         0.68 |       1.81 |         2.99 |   1.56 |          1.98 |
| Type in 19 MB                          |         0.90 |       1.87 |         5.51 |   1.79 |          1.17 |
| Scroll by a line                       |         0.45 |       0.56 |         0.59 |   0.86 |          1.63 |
| Slowest scroll frame of 90             |          1.5 |        4.9 |          8.8 |    2.0 |           3.8 |
| Jump 3 pages                           |         0.85 |       3.08 |         5.54 |   2.58 |          1.95 |
| Jump 3 pages in 19 MB                  |         0.83 |       3.90 |         6.29 |   2.43 |          0.73 |
| Open 1 MB, after another file          |          3.1 |        5.0 |          5.1 |   11.6 |          11.5 |
| Open 19 MB                             |            9 |         10 |           17 |     63 |            63 |
| Memory with 19 MB open, in MB          |           21 |         21 |           30 |     52 |            53 |
| Garbage per typed character, in KB     |            5 |          5 |        4,954 |    516 |           909 |
| Code to download, in KB (brotli)       |           42 |         36 |          112 |    813 |           812 |

Each number is the median of five fresh browsers: headless Edge at 2x on an M1. It counts everything that the main thread does, including the browser's own work, and is scaled to full CPU speed.

Read them with some care:

- Rounds vary by up to 2 to 3 times. The lead over CodeMirror at scrolling is within that.
- Monaco comes with all of its languages.
- CodeMirror ran without indent guides, bracket colors or sticky lines.
- Without WebGPU, Pegea is behind Monaco at typing, jumps and the slowest frames.

## Test and measure a change

```sh
pnpm -C packages/pegea test            # tests, with limits for speed and size
pnpm -C packages/pegea bench           # times the text and marks without a browser
pnpm -C packages/pegea bench:browser   # times a real browser; needs Edge, Chrome or Chromium
```

Run `bench:browser` before and after you change something that runs with every key or frame, and add `--dom` to measure the page instead of WebGPU. Run it alone, as other work on your computer changes the results.

## Limits

Tests fail when Pegea gets slow or big:

- Typing, scrolling and jumping may take 1 ms of script with everything turned on.
- Opening 1 MB may take 5 ms and 3 MB of memory.
- The core may reach 42 KB compressed.

The browser benchmark has stricter limits in `bench/limits.json`. Only raise one as a decision of its own.

## Why the benchmark works the way it does

- Most of a scrolled frame is the browser showing it. An empty page with WebGPU takes more than half as long.
- Typing uses real keys, so the work of the browser counts, too.
- A computer that waits for keys runs up to 2.5 times slower than a busy one. So the benchmark also times some fixed work, and takes that difference out before it compares with the limits.

# Speed and limits

## All the numbers

| Milliseconds, unless it says otherwise | Pegea WebGPU | Pegea DOM | Monaco WebGPU | Monaco DOM | CodeMirror 6 |
| -------------------------------------- | -----------: | --------: | ------------: | ---------: | -----------: |
| Type a character                       |         0.67 |      1.14 |          2.06 |       1.51 |         3.91 |
| Type in 19 MB                          |         1.09 |      1.65 |          1.05 |       1.81 |         7.26 |
| Scroll by a line                       |         0.69 |      0.74 |          1.86 |       0.94 |         0.79 |
| Slowest scroll frame of 90             |          1.6 |       5.9 |           3.8 |        2.3 |         12.3 |
| Jump 3 pages                           |         0.97 |      3.19 |          2.01 |       2.71 |         7.28 |
| Jump 3 pages in 19 MB                  |         0.99 |      3.11 |          0.76 |       2.53 |         8.29 |
| Open 1 MB, the first file              |          8.6 |      11.2 |          34.3 |       34.2 |         24.1 |
| Open 1 MB, after another file          |          4.0 |       5.5 |          11.8 |       12.1 |          6.6 |
| Open 19 MB                             |           11 |        16 |            63 |         65 |           23 |
| Memory with 19 MB open, in MB          |           21 |        21 |            53 |         52 |           30 |
| Garbage per typed character, in KB     |            5 |         5 |           911 |        517 |        4,894 |
| Code to download, in KB (brotli)       |           44 |        37 |           812 |        813 |          112 |

Each number is the median of seven fresh browsers, with the editors taking turns: headless Edge at 2x on an M1. It counts everything that the main thread does, including the browser's own work, and is scaled to full CPU speed.

Read them with some care:

- Only compare numbers from the same run. The same code can be up to twice as fast an hour later, depending on how fast the computer runs.
- Rounds vary by up to 2 to 3 times. The lead over CodeMirror at scrolling is within that.
- Monaco comes with all of its languages.
- CodeMirror ran without indent guides, bracket colors or sticky lines.
- When both draw with the DOM, Pegea is behind Monaco at jumps and the slowest frames.
- When both draw with WebGPU, Monaco types just as fast in the large file and jumps a little faster.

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
- A computer that waits for keys runs up to 2.5 times slower than a busy one. So the benchmark also times some fixed work, and takes that difference out before it compares with the limits.

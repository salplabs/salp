# What a one-pixel edit costs

The sprite document owns the pixels. A tool writes a 32 × 32 copy-on-write tile on its first change. Until the stroke crosses a tile boundary the edit stores just one original tile reference. The history patch keeps original and replacement tiles. Undo and redo exchange them and report the same bounds.

Each mounted canvas collects its own pending rectangle. A full invalidation wins over a rectangle, which wins over an overlay-only update. The canvas consumes it on Pyrosome’s next requested frame. A selection animates while visible in the editor and playback follows its own authored timer. A stationary unselected canvas requests no frames. Layer and animation thumbnails drain committed edits separately, matching linked cels by image identity. Zoom, panning and marching ants leave the actual-size preview alone.

For up to 64 samples, the compositor uses the existing scalar blend operation directly. A single fully opaque layer preserves RGB even under zero alpha. Bigger regions still use the tile kernels. Both ghosts compare the changed rectangle against the same unfiltered composite before the TGA or biome filter runs. This also fixes stale ghost pixels beyond the old 512² cutoff.

The material pass already shares the GPU device. The current material view borrows the IDE history cursor for the duration of a synchronous upload. It checks revision identity at every read. When several gestures arrive between draws, the renderer walks back to the exact uploaded source and clips each edit to the visible frame. It reads all of them from the final cursor with its original row stride. A lost ancestor, slot switch or new allocation gets a full upload. A delayed view can reconstruct its immutable snapshot instead of reading another revision's pixels. The browser check changes one column in slot 1 and deliberately corrupts the other column in the source to detect accidental full uploads.

## Reproduce

From the repository root, run the following for each revision with the same Node and esbuild versions. Keep the new harness for both revisions. Pass absolute paths to the bundled modules. Alternate the modules in fresh processes. Builds run outside the machine’s shared timing lock.

```sh
tool=node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/bin/esbuild
"$tool" packages/editor-texture/src/sprite/index.ts --bundle --platform=node --format=esm --minify --outfile=/tmp/sprite.mjs
node --expose-gc packages/editor-texture/bench/stroke.mjs /tmp/sprite.mjs
```

Apple M6, Node 26.12.1, esbuild 0.28.2. The base engine at 2307acc2 is identical to 716883cf. Each case warms up eight times. The numbers below are elapsed milliseconds in one process per column. Canvas calls are sinks that count the RGBA bytes handed to ImageData. No upload or draw waits for the GPU. The CPU cases cover different parts of a stroke and should not be added together.

- Sample takes 500 one-pixel composites.
- Stroke measures 120 one-pixel gestures including commit, canvas source update, undo and redo in the sprite document.
- Strip measures 80 gestures (24 at 2048²) including an immutable flat file snapshot. Binary history, codecs and workspace overlays are outside this harness.
- Onion updates a pixel with two empty neighbours 32 times. This isolates the cost of recomputing the current frame and comparing the neighbours. The renderer tests also cover painted neighbours, alpha, filters and a 513² image.
- Unchanged calls setFrame 100 times without pixel damage. This probes redundant notifications. A resting canvas makes no such calls.

| Size and layers | Operation | Base p50 / p95 / max (ms)      | Branch p50 / p95 / max (ms) |
| --------------- | --------- | ------------------------------ | --------------------------- |
| 16² × 1         | Stroke    | .00529 / .02887 / .09437       | .00542 / .02958 / .10896    |
| 16² × 1         | Strip     | .00500 / .00821 / .05083       | .00438 / .01771 / .06521    |
| 16² × 1         | Onion     | .01100 / .02733 / .03275       | .00442 / .01833 / .01904    |
| 512² × 4        | Stroke    | .01617 / .06008 / .10162       | .00700 / .01212 / .05483    |
| 512² × 4        | Onion     | 18.18712 / 20.98388 / 22.69267 | .00375 / .00479 / .01671    |
| 2048² × 8       | Sample    | .06458 / .06725 / .13604       | .00125 / .00175 / .01608    |
| 2048² × 8       | Stroke    | .06550 / .09663 / .14288       | .00450 / .00742 / .05663    |
| 2048² × 8       | Strip     | .63246 / 2.26437 / 4.11092     | .47950 / 2.43800 / 2.83358  |
| 2048² × 8       | Unchanged | .00017 / .00017 / .00183       | .00021 / .00021 / .00113    |

The 512² onion update submitted 2,097,156 bytes before and 12 after. A matching one-pixel material upload needs four source bytes. The browser and driver may move more internally. The 2048² stroke averaged 44,652 → 8,838 bytes of V8 allocation per iteration including harness overhead. Process-wide ArrayBuffer deltas after forced GC were 558,488 → 491,520 bytes for 120 strokes. History still owns 120 × 4096 bytes of replacement tiles. ArrayBuffer reclamation is asynchronous and can include earlier cases, so the deltas are noisy. The standalone sprite barrel grew from 52,682 to 53,943 bytes minified and 19,097 to 19,620 gzip. The ungrouped Pyrosome plus scene distribution shrank from 98,862 to 98,062 bytes and 44,282 to 44,037 gzip on 716883cf.

## From a gesture to IDE history

The strip rows above measure the flat API, which still produces a complete immutable image on request. Studio submits each changed frame rectangle and its packed pixels. The history cursor already holds the previous pixels, so it only has to read that rectangle. This shortcut requires the exact preceding resource object. A different pane or a missed revision takes the ordinary comparison path.

A consumer asking for RGBA walks outstanding changes back to the last flat image, copies it once, applies the rectangles in order and releases the chain. Retained revisions remain readable independently. The workspace overlay waits for a 100 ms pause, with a 400 ms deadline during continuous input. Save, flush and close drain the pending work immediately. Disposal cancels it. These delays affect encoded workspace bytes. The canvas, undo steps and resource value update with the edit.

To compare both publication strategies on the same engine, run the following from the root, alternating flat and sparse. Both arms include the gesture, strip composition and the actual IDE pixel history. Each burst ends by reading flat RGBA in both arms. The harness verifies the result against full composition. It excludes reactive publication, codecs, the browser and the initial history baseline.

```sh
"$tool" apps/ide/app/features/texture/studioBurst.bench.mjs --bundle --platform=node --format=esm --minify --outfile=/tmp/burst.mjs
for mode in flat sparse flat sparse; do node --expose-gc /tmp/burst.mjs "$mode"; done
```

Eight warmups, then 96 edits in 12 bursts of eight. Each row gives p50 / p95 / max in ms for the first pair. With only 12 bursts the reported burst p95 is the maximum.

| Size and layers | Operation | Flat                          | Sparse                      |
| --------------- | --------- | ----------------------------- | --------------------------- |
| 16² × 1         | Edit      | .00667 / .03050 / .20938      | .00929 / .02921 / .13204    |
| 16² × 1         | Burst     | .05883 / .31442 / .31442      | .08554 / .36167 / .36167    |
| 512² × 4        | Edit      | .09904 / .18362 / 2.26896     | .01067 / .02396 / .16442    |
| 512² × 4        | Burst     | .83133 / 3.61825 / 3.61825    | .21187 / .32133 / .32133    |
| 2048² × 8       | Edit      | .77233 / 1.85150 / 4.23888    | .01142 / .03871 / .89629    |
| 2048² × 8       | Burst     | 7.66271 / 11.49283 / 11.49283 | 1.81504 / 2.62654 / 2.62654 |

The second 2048² pair gave edit p95 of 1.95629 → .04654 ms and burst medians of 7.61792 → 1.73596 ms. V8 allocation per edit in the two pairs was 59,495 → 27,142 and 69,078 → 35,153 bytes. All four 2048² runs retained the same 393,600 additional ArrayBuffer bytes after GC. The small sprite lost .027 ms per median burst in the first pair and gained .012 ms in the second.

## Linked animation frames and material reads

Append `--linked` to both burst commands. This creates four square slots, linking the first and fourth. A dab changes two pixels. IDE history packs the two before and after samples into 16 bytes, retaining their coordinates separately. A history fold combines overlapping row bands without allocating the space between frames. The material check asks for the current pixels on every edit and fails if this flattens the revision. The end of each burst still explicitly requests a contiguous image, including a 64 MiB strip for the largest case.

Two alternating runs of 96 edits each gave the following p50 / p95 / max in ms for the first pair. The case measures the CPU work up to obtaining the source for an upload. The renderer test separately checks visible-frame clipping, multiple gestures between draws and a view returning to a previous revision.

| Frame and layers | Flat                           | Sparse                      |
| ---------------- | ------------------------------ | --------------------------- |
| 16² × 1          | .01825 / .24521 / .42037       | .01200 / .02913 / .33667    |
| 512² × 4         | .60412 / 12.18575 / 29.66400   | .00788 / .02021 / .08496    |
| 2048² × 8        | 9.75967 / 69.03983 / 124.77446 | .01479 / 3.28475 / 37.41537 |

The second 2048² pair gave edit p95 of 48.99 → 2.31 ms. Both runs had outliers above the frame budget. The median for eight edits including the forced 64 MiB read was 150.74 → 18.55 ms and 133.38 → 9.33 ms. V8 allocation per edit was 2,191,423 → 49,399 and 2,242,215 → 44,541 bytes. Immediate post-GC ArrayBuffer deltas for that workload increased from 72,221,440 to 134,612,608 bytes. These readings include reclamation of previous cases. To isolate the large case, run each arm in a fresh process with `SIZE=2048` and `--linked`. The updated harness yields and collects again before reporting settled buffers.

In two such isolated pairs the settled ArrayBuffer delta was 5,112,576 → 394,752 bytes both times. The 394,752 bytes are exactly 96 replacement tiles at 4,096 bytes plus 96 pairs of before and after samples at 16 bytes. Isolated edit p50 / p95 / max was 2.07550 / 2.23896 / 2.55125 → .01021 / .27175 / .37254 ms and 2.07896 / 2.22054 / 2.29571 → .00996 / .25021 / .33558 ms. These isolated runs had substantially less contention. They do not predict the worst case in a busy IDE.

## File encoding in Chromium

The first worker version took 30.8 ms to encode the 2048² PNG against a 13.5 ms control. On a separate profiling run that version took 15.7 ms against 11.2 ms. The host spent 1.6 ms preparing the input, under 0.1 ms transferring it, and 1.1 ms waiting for worker startup after transfer. Codec loading and encoding accounted for another 13.4 ms. Starting over for every file dominated the regression.

The encoder now reuses one worker during a burst. It initializes the PNG WebAssembly codec only when the image needs it. An overlapping save gets its own worker, with only one allowed to remain idle. The host clears job handlers after completion and terminates the worker after two idle seconds or when its owner aborts. The codec cannot detach live history. The host copies in 512 KiB chunks, yielding after roughly 2 ms and rechecking the revision on each read. The worker transfers the copy back as the immutable revision when needed. The tab waits for the PNG overlay. Files below 65,536 pixels and hosts blocking workers use the original codec. JPEG keeps the browser canvas encoder.

### Reproduce

Run from the root with a fresh output directory. Each invocation alternates the main-thread control and production encoder. Both measure from just before calling the encoder (including obtaining the flat control image) to receipt of the final byte array. The timer includes startup, copying, scheduling and transfer. After timing, the harness checks byte-for-byte equality with the control and checks the decoded samples including transparent RGB. The worker arm fails on silent fallback.

```sh
out=$(mktemp -d)
bench=apps/ide/bench/texture/bench.mjs
node "$bench" build "$out"
export SIZE=2048
PAIRS=20 node "$bench" run "$out"
COLD=1 PAIRS=10 node "$bench" run "$out"
TILED=1 PAIRS=8 node "$bench" run "$out"
NOISE=1 PAIRS=6 node "$bench" run "$out"
NOISE=1 COLD=1 PAIRS=5 node "$bench" run "$out"
RATE=6 PAIRS=6 node "$bench" run "$out"
node "$bench" sweep "$out"
node "$bench" touch "$out"
rm -r "$out"
```

Headless desktop Chrome, 420 × 860 window, device scale factor 3, roughly 60 Hz. Warm runs start with a 256² warmup in each arm. Cold runs load a fresh page for each arm without warmup. They include initialization but may benefit from the browser’s HTTP and compiled-code caches. The original fixture assigns increasing values to clamped channels. Most pixels saturate, leaving long flat runs. The tiled fixture uses 64 × 8 blocks with changing colors and opacity. Noise uses deterministic pseudorandom RGBA. All images are 2048² with two linked edits. The table shows elapsed median / nearest-rank p95 / max and the median / p95 of the longest callback gap per save, in milliseconds. Gaps include refresh scheduling and vary with the phase of the first callback.

| Sample         | Pairs | Elapsed control → worker                         | Gap control → worker            |
| -------------- | ----: | ------------------------------------------------ | ------------------------------- |
| PNG warm       |    20 | 11.70 / 13.40 / 13.60 → 3.75 / 5.70 / 9.20       | 16.70 / 17.20 → 5.30 / 17.20    |
| TGA warm       |    20 | 36.90 / 45.80 / 46.00 → 2.85 / 4.50 / 4.90       | 36.90 / 45.90 → 16.60 / 17.40   |
| PNG cold       |    10 | 18.60 / 28.50 / 28.50 → 13.15 / 18.40 / 18.40    | 17.80 / 25.50 → 16.10 / 17.20   |
| TGA cold       |    10 | 45.45 / 48.90 / 48.90 → 9.05 / 12.20 / 12.20     | 45.55 / 49.00 → 15.50 / 17.40   |
| PNG tiled warm |     8 | 14.40 / 19.90 / 19.90 → 12.00 / 24.70 / 24.70    | 15.65 / 20.00 → 16.60 / 17.40   |
| TGA tiled warm |     8 | 46.95 / 52.80 / 52.80 → 5.40 / 8.50 / 8.50       | 46.95 / 53.60 → 16.70 / 17.80   |
| PNG noise warm |     6 | 57.75 / 68.20 / 68.20 → 63.15 / 106.90 / 106.90  | 57.85 / 68.40 → 17.45 / 17.50   |
| TGA noise warm |     6 | 62.95 / 85.10 / 85.10 → 13.70 / 18.00 / 18.00    | 63.00 / 85.20 → 16.60 / 17.60   |
| PNG noise cold |     5 | 53.50 / 87.50 / 87.50 → 62.00 / 64.50 / 64.50    | 53.60 / 83.00 → 16.70 / 17.50   |
| TGA noise cold |     5 | 59.70 / 68.50 / 68.50 → 17.40 / 19.60 / 19.60    | 59.10 / 68.60 → 16.60 / 16.70   |
| PNG 6× warm    |     6 | 78.05 / 90.50 / 90.50 → 20.65 / 34.20 / 34.20    | 78.15 / 91.70 → 15.65 / 31.10   |
| TGA 6× warm    |     6 | 256.45 / 282.20 / 282.20 → 18.50 / 30.50 / 30.50 | 257.50 / 272.30 → 16.85 / 17.20 |

The PNG path skips equal RGBA words and emits the same Sub-filtered zero runs, canonical DEFLATE codes and checksums as the installed codec. Odd widths, busy samples and streams exceeding the scratch limit go through the general codec. The fast path keeps a 525,312-byte output buffer, small code tables and a trimmed result. It produced 91,839 bytes on the original image and 325,498 on tiles. Neither run initialized WebAssembly. Tiled PNG improved at the median but had a worse tail. Noisy PNG took longer overall, including a 106.9 ms outlier. It used the existing codec, which reached 85,458,944 bytes of linear memory for a 16,780,612-byte file. A reused worker can retain that memory for two idle seconds.

The TGA path proves that the default format must be true color before combining packet detection, bottom-up traversal and channel conversion. Otherwise the general codec retains palette, gray and packed choices. The original, tiled and noisy outputs were 165,513, 327,716 and 16,810,002 bytes. For busy input the encoder can use the final output array directly. Compressible images start at 64 KiB, grow as needed and copy the used range. The worker entry grew from 4,379 to 8,091 bytes, or 1,968 to 3,705 gzip. Figures exclude the lazy TGA module, existing PNG WebAssembly asset, browser overhead and the 16 MiB transferable input.

### PNG stages

Median / p95 in milliseconds. Copy includes host preparation. Queue includes any worker startup remaining after the host posts the pixels. Codec includes the run probe. Cross-context rounding is about 0.1 ms. Chromium throttling affects the main thread and workers differently from physical hardware.

| Stage    | Warm        | Cold         | 6× warm       | Noise cold    |
| -------- | ----------- | ------------ | ------------- | ------------- |
| spawn    | 0.00 / 0.00 | 0.10 / 0.20  | 0.00 / 0.00   | 0.10 / 0.20   |
| copy     | 1.10 / 1.40 | 1.35 / 2.30  | 10.85 / 30.30 | 1.30 / 1.60   |
| yieldMs  | 0.00 / 0.00 | 0.00 / 0.60  | 0.45 / 0.70   | 0.00 / 0.00   |
| transfer | 0.00 / 0.10 | 0.00 / 0.10  | 0.10 / 1.10   | 0.00 / 0.10   |
| queue    | 0.10 / 0.20 | 6.15 / 11.30 | 0.10 / 0.10   | 2.60 / 4.00   |
| init     | 0.00 / 0.00 | 0.00 / 0.00  | 0.00 / 0.00   | 1.60 / 3.00   |
| codec    | 2.20 / 4.00 | 5.55 / 6.30  | 3.55 / 7.70   | 54.40 / 58.00 |
| back     | 0.10 / 2.00 | 0.05 / 0.20  | 1.65 / 7.40   | 0.20 / 0.40   |
| finish   | 0.00 / 0.00 | 0.00 / 0.10  | 0.05 / 0.30   | 0.00 / 0.10   |
| dispatch | 1.10 / 1.40 | 1.35 / 2.50  | 3.55 / 18.90  | 1.40 / 1.70   |

## Check a physical display

```sh
node apps/ide/bench/texture/portable.mjs /tmp/texture-device-check.html
```

Open the resulting single HTML file in a browser on the device. If a file viewer blocks scripts, serve the same file from a trusted static site. Enable high refresh rate, keep the page foregrounded and run the five-second sweep. Then drag continuously for five seconds. Record device, OS, browser, refresh setting and both reports. Confirm that the worker count matches the PNG count. The page measures real sprite edits, IDE history, canvas draw submission and periodic PNG encoding. It reports callback frequency, p50 / p95 / max intervals, gaps over 12.5 ms and the age of the latest pointer sample when drawing finishes. Compare with 8.33 ms per frame at 120 Hz. Callback cadence alone cannot establish input-to-photon latency.

The portable file ran directly from disk on desktop Chrome at DPR 3. It recorded 301 edits and 12 worker PNGs in five seconds, with 16.7 / 17.3 / 17.7 ms callback gaps. The emulated touch run had 224 edits, 12 worker PNGs, 16.7 / 17.3 / 17.8 ms gaps and 0.1 / 0.2 / 1.2 ms from edit to draw submission. The latest touch sample was 19.1 / 32.4 / 33.6 ms old at submission. All attached displays were 60 Hz and no physical phone was available.

## What still scales with image size

Each actual flat read on a new revision still copies 16 MiB at 2048². The first IDE history entry takes a full baseline. The workspace still needs a complete encoded file. The sidecar encoding table avoids rewriting untouched cels but an edited cel still encodes in full. Thumbnails retain full-resolution backing stores to preserve the browser’s sampling. The checker pattern and selection outline avoid rebuilding fixed geometry. No new pixel cache is involved.

These measurements do not establish end-to-end 120 Hz. Chromium pixel checks exercise actual WebGL2 and WebGPU. Mobile hardware, WebKit, full IDE input-to-paint, GPU timing, physical transfer traffic and full IDE startup memory were not measured.

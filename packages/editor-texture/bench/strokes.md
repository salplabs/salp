# What a one-pixel edit costs

The sprite document owns the pixels. A tool writes a 32 × 32 copy-on-write tile on its first change. Until the stroke crosses a tile boundary the edit stores just one original tile reference. The history patch keeps original and replacement tiles. Undo and redo exchange them and report the same bounds.

Each mounted canvas collects its own pending rectangle. A full invalidation wins over a rectangle, which wins over an overlay-only update. The canvas consumes it on Pyrosome’s next requested frame. A selection animates while visible in the editor and playback follows its own authored timer. A stationary unselected canvas requests no frames. Layer and animation thumbnails drain committed edits separately, matching linked cels by image identity. Zoom, panning and marching ants leave the actual-size preview alone.

For up to 64 samples, the compositor uses the existing scalar blend operation directly. A single fully opaque layer preserves RGB even under zero alpha. Bigger regions still use the tile kernels. Both ghosts compare the changed rectangle against the same unfiltered composite before the TGA or biome filter runs. This also fixes stale ghost pixels beyond the old 512² cutoff.

The material pass already shares the GPU device. A weak reference identifies the exact previous byte array behind a strip edit. When it matches the uploaded source and slot, the view intersects the changed rows with the visible frame. It uploads those pixels directly from the original stride. A missed revision, slot switch or new allocation gets a full upload. The browser check changes one column in slot 1 and deliberately corrupts the other column in the source to detect accidental full uploads.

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

The strip rows above measure the flat API, which still produces a complete immutable image on request. Studio now submits the changed rectangle and its packed pixels for a single-frame gesture. The history cursor already holds the previous pixels, so it only has to read that rectangle. This shortcut requires the exact preceding resource object. A different pane or a missed revision takes the ordinary comparison path.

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

## What still scales with image size

Each actual flat read on a new revision still copies 16 MiB at 2048². A material view or another pane can request that image before the overlay timer fires. Linked edits across multiple frames still use a flat strip and one bounding rectangle. The first IDE history entry takes a full baseline. The workspace still needs a complete encoded file and a settled PNG can reuse it for the tab preview. The sidecar encoding table avoids rewriting untouched cels but an edited cel still encodes in full. Thumbnails retain full-resolution backing stores to preserve the browser’s sampling. The checker pattern and selection outline avoid rebuilding fixed geometry. No new pixel cache is involved.

Even the final flat read can exceed a full 8.33 ms frame if multiplied by six. These measurements do not establish end-to-end 120 Hz. Chromium pixel checks exercise actual WebGL2 and WebGPU. Mobile hardware, WebKit, throttled input-to-paint, GPU timing, physical transfer traffic and full IDE startup memory were not measured.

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

The 512² onion update submitted 2,097,156 bytes before and 12 after. A matching one-pixel material upload needs four source bytes. The browser and driver may move more internally. The 2048² stroke averaged 44,652 → 8,838 bytes of V8 allocation per iteration including harness overhead. Process-wide ArrayBuffer deltas after forced GC were 558,488 → 491,520 bytes for 120 strokes. History still owns 120 × 4096 bytes of replacement tiles. ArrayBuffer reclamation is asynchronous and can include earlier cases, so the deltas are noisy. The standalone sprite barrel grew from 52,682 to 53,745 bytes minified and 19,097 to 19,581 gzip. The ungrouped Pyrosome plus scene distribution shrank from 98,862 to 98,062 bytes and 44,282 to 44,037 gzip on 716883cf.

## What still scales with image size

The previous strip avoids recompositing every layer, but masks the cost of copying a complete immutable byte array. A 2048² commit still copies 16 MiB and the workspace overlay still needs a complete encoded file. Studio now transfers that snapshot to the resource, avoiding two additional 16 MiB clones. A settled PNG commit can reuse the encoded overlay for the tab preview. The first IDE history entry still takes a full baseline. The sidecar encoding table avoids rewriting untouched cels but an edited cel still encodes in full. Large disjoint edits share one bounding box. Thumbnails retain full-resolution backing stores to preserve the browser’s sampling. The checker pattern and selection outline avoid rebuilding fixed geometry. No new pixel cache is involved.

Small-sprite timings are close to timer noise. Flat-strip p95 can regress and already exceeds a full 8.33 ms frame if multiplied by six. These measurements do not establish end-to-end 120 Hz. Chromium pixel checks exercise actual WebGL2 and WebGPU. Mobile hardware, WebKit, throttled input-to-paint, GPU timing, physical transfer traffic and full IDE startup memory were not measured.

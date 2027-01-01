# Texture engine

Layers, tools, undo and file formats of Texture Studio, without UI. [Pyrosome](../pyrosome/README.md) renders the result, and `apps/ide/app/features/texture` contains the UI.

## Rules

- The cost of an edit depends on its size, not on the image. An edit reports its changed rectangle, and each canvas collects rectangles until its next frame.
- The document owns the pixels. Tools copy a 32 × 32 tile on first write. Undo stores the tiles from before and after and swaps them.
- Each gesture carries a content revision. Undo and redo restore it. The IDE can replay several gestures for one file history step and drops older file steps when the document evicts their layers.
- Canvases request frames only for a visible selection and during playback.
- A revision is only flattened when all pixels are requested. The studio passes on the changed rectangle, and the material preview uploads only that. The preview may read the undo history directly during an upload if the revision matches. Otherwise it uploads everything.
- Encoding starts 100 ms after an edit, or 400 ms while the user keeps drawing. Saving and closing start it immediately.
- Large images are encoded in a worker on a copy of the pixels. Small images, and pages without workers, encode on the main thread.

## Benchmarks

`bench/stroke.mjs` measures single edits. `studioBurst.bench.mjs` includes the undo history of the app and compares publishing whole images with publishing rectangles. Both run in Node and need a bundle:

```sh
out=$(mktemp -d)
pnpm dlx esbuild packages/editor-texture/src/sprite/index.ts --bundle --platform=node --format=esm --minify --outfile="$out/sprite.mjs"
node --expose-gc packages/editor-texture/bench/stroke.mjs "$out/sprite.mjs"
```

`apps/ide/bench/texture/bench.mjs` measures encoding in headless Chromium. Run `build DIR` once, then `run DIR`, `sweep DIR` or `touch DIR`. Environment variables: `SIZE`, `PAIRS`, `COLD`, `NOISE`, `TILED`, `RATE` and `FORMATS`.

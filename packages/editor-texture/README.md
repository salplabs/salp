# Texture engine

Layers, tools, undo and file formats of Texture Studio, without a page. [Pyrosome](../pyrosome/README.md) draws the result, and `apps/ide/app/features/texture` has the interface.

## Rules

- **Work grows with the edit, never with the image.** An edit reports the rectangle it changed. Each canvas collects its own rectangles and uses them in the next frame.
- **The document owns the pixels.** A tool copies a tile of 32 × 32 pixels when it first writes to it. Undo keeps the tiles from before and after, and exchanges them.
- **A canvas at rest asks for no frames.** Only a visible selection and playback do.
- **A revision is only made flat when somebody asks for all pixels.** The studio passes on the changed rectangle, and the material preview uploads only that. It may read the undo history directly, but only during the upload and only after it checked the revision. If anything doesn't match, it uploads everything.
- **Files are written after a pause.** The workspace waits 100 ms after an edit, or 400 ms while somebody keeps drawing. Saving and closing don't wait.
- **Large images are encoded in a worker** that lives for one save. It works on a copy, so it can't take the pixels away from undo. Small images, and pages that can't start workers, encode on the main thread.

## Measure

`bench/stroke.mjs` times single edits in the engine. `studioBurst.bench.mjs` adds the undo history of the app, and compares publishing whole images with publishing rectangles. Both run in Node and take a bundle, which any esbuild can make. From the root of the repository:

```sh
out=$(mktemp -d)
pnpm dlx esbuild packages/editor-texture/src/sprite/index.ts --bundle --platform=node --format=esm --minify --outfile="$out/sprite.mjs"
node --expose-gc packages/editor-texture/bench/stroke.mjs "$out/sprite.mjs"
```

`apps/ide/bench/texture/bench.mjs` measures encoding in a headless Chromium: `build DIR` once, then `run DIR`, `sweep DIR` or `touch DIR`. `SIZE`, `PAIRS`, `COLD`, `NOISE`, `TILED`, `RATE` and `FORMATS` are environment variables.

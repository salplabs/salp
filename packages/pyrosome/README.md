# Pyrosome

Salp's renderer. It draws every 3D view: models, particles, voxel worlds, items, texture sets, previews and the scenes of the website. WebGPU comes first, and WebGL2 takes over where WebGPU is missing or fails.

Three.js is gone. The IDE build fails if it comes back.

## Who owns what

| Part                                                         | Owner                                           |
| ------------------------------------------------------------ | ----------------------------------------------- |
| Devices, shaders, uploads and drawing, for both backends     | `packages/pyrosome`                             |
| Transforms, bounds, ray queries and editor guides on the CPU | `packages/scene`                                |
| Compiling models, animation, Model Studio's viewport         | `packages/model-viewer`                         |
| Simulating and sorting particles                             | `packages/particle-renderer`                    |
| Streaming and drawing voxel worlds                           | `apps/ide/app/features/voxel-studio/engine`     |
| Bringing text edits to previews, once per frame              | `apps/ide/app/shared/preview/documentFrames.ts` |

## Rules

- **Both backends show the same picture.** Shader arithmetic, binding order and layouts are written once and turned into GLSL and WGSL.
- **A stream counts its revisions.** An edit uploads only the changed range. A view that missed a revision, or has a new device, uploads everything.
- **A fast path needs a proof.** Plain boxes, particles that share their attributes and flat runs of terrain each have a smaller layout. An edit that breaks the proof falls back to the general path, so check each shortcut against an edit, an undo and a second view.
- **Borrowed data stays valid only until the next frame.** Copy what you keep.
- **A particle array may live in WebAssembly memory.** Respect its offset and length, and never transfer its buffer. The source is `bench/pack.rs`, whose first lines say how to build it again.
- **Every build that ships the renderer uses `deviceLiterals.mjs`.** It inlines device constants and shrinks shaders.
- **Device loss is normal.** Each view rebuilds its resources from what it already has.

## Test and measure

```sh
pnpm -C packages/pyrosome test
pnpm -C packages/pyrosome size                 # every chunk, against its limit
pnpm -C packages/pyrosome bench:browser        # compares pixels of both backends and the fallback
pnpm -C packages/pyrosome bench:browser --stress --aa --loss   # also loses the device
```

Compare a change with a checkout of the commit before it. Both need the same dependencies, the same release WebAssembly and identical `bench` folders.

```sh
CASES='studio:50000 model:50000' FRAMES=36 \
  pnpm -C packages/pyrosome bench:browser --stress --guard --baseline=<other checkout>
```

This runs three pairs in alternating order, plus three pairs of the old build against itself to show the noise. It fails when pixels differ, when a structural limit is exceeded, or when all three pairs got slower by more than the noise.

| Variable            | Use                                                                  |
| ------------------- | -------------------------------------------------------------------- |
| `CASES`             | What to draw, as `<case>:<size>`. `browser.mjs` has the default list |
| `RATE=6`            | Slow the CPU down, as on a phone                                     |
| `BACKENDS='gpu gl'` | Which backends, and in which order                                   |
| `RAW=1`             | Print every frame                                                    |
| `CHROME_PATH`       | Another browser                                                      |

Times of two WebGL contexts in one page include waiting for each other. A browser without a window draws at 60 Hz, so it can't prove 120 Hz.

## Tried and dropped

- Terrain as instance attributes, or with an index buffer that shares corners: slower on WebGL2.
- Sorting particles with distance buckets or one large histogram: slower than the two stable radix passes.
- One scheduler for both entity backends: no smaller, and an extra call in the hot loop.

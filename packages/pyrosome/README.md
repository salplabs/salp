# Pyrosome

Salp's 3D renderer for models, particles, voxel worlds, items, texture sets, previews and the scenes of the website. It uses WebGPU and falls back to WebGL2.

## Related code

| Part                                                          | Path                                               |
| ------------------------------------------------------------- | -------------------------------------------------- |
| Devices, shaders, uploads and drawing for both backends       | `packages/pyrosome`                                |
| Transforms, bounds, ray casting and editor guides on the CPU  | `packages/scene`                                   |
| Model compilation, animation and the viewport of Model Studio | `packages/model-viewer`                            |
| Particle simulation and sorting                               | `packages/particle-renderer`                       |
| Streaming and drawing of voxel worlds                         | `apps/ide/app/features/voxel-studio/engine`        |
| Applying text edits to previews once per frame                | `apps/ide/app/workbench/preview/documentFrames.ts` |

## Rules

- Both backends must render identical pictures. Shader arithmetic, binding order and layouts are defined once and generated as GLSL and WGSL.
- Streams have a revision. Edits upload only the changed range. A view that missed a revision or has a new device uploads everything.
- Plain boxes, particles with shared attributes and flat runs of terrain have smaller layouts. An edit can make them invalid and switches to the general path. Test each of these with an edit, an undo and a second view.
- Borrowed data is valid until the next frame. Copy what you keep.
- Particle arrays can be views of WebAssembly memory. Respect their offset and length, and don't transfer their buffer. The source of the module is `bench/pack.rs`, which also explains how to build it.
- Builds that ship the renderer must use `deviceLiterals.mjs`, which inlines device constants and minifies shaders.
- After a device loss, each view recreates its resources from its own data.
- The IDE build fails if Three.js is included.

## Checks

```sh
pnpm -C packages/pyrosome test
pnpm -C packages/pyrosome size                                 # size limits per chunk
pnpm -C packages/pyrosome bench:browser                        # pixel comparison of both backends and the fallback
pnpm -C packages/pyrosome bench:browser --stress --aa --loss   # includes device loss
```

To compare with the parent commit, use a second checkout with the same dependencies, release WebAssembly and `bench` folder:

```sh
CASES='studio:50000 model:50000' FRAMES=36 \
  pnpm -C packages/pyrosome bench:browser --stress --guard --baseline=<other checkout>
```

This runs three alternating pairs, and three pairs of the baseline against itself to measure noise. It fails if pixels differ, a structural limit is exceeded, or all three pairs are slower by more than the noise.

| Variable            | Use                                                       |
| ------------------- | --------------------------------------------------------- |
| `CASES`             | Scenes as `<case>:<size>`. `browser.mjs` has the defaults |
| `RATE=6`            | CPU throttling                                            |
| `BACKENDS='gpu gl'` | Backends and their order                                  |
| `RAW=1`             | Print every frame                                         |
| `CHROME_PATH`       | Browser to use                                            |

Times of two WebGL contexts in one page include waiting for each other. Headless browsers render at 60 Hz, so they can't verify 120 Hz.

## Rejected approaches

- Terrain as instance attributes or with an index buffer: slower on WebGL2.
- Sorting particles with distance buckets or one large histogram: slower than the two stable radix passes.
- One scheduler for both entity backends: same size, with an additional call in the hot loop.

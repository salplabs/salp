# @salpland/model-viewer

Vendored from [bridge-core/model-viewer](https://github.com/bridge-core/model-viewer) (MIT).

Compiles Minecraft Bedrock geometry and animation data for rendering and editing.

## Build

```sh
pnpm build
```

Produces separate `core`, `scene`, and `editor` ES modules.

## API

- `@salpland/model-viewer/core` — DOM- and renderer-independent
  `compileBedrockGeometry`, axis helpers, Molang preview utilities,
  and `getBedrockBoxUvFaceRect`. Runtime animation sampling lives in
  `compileBoneModifier` / `sampleCompiledChannel` (see `lib/Animations/interpolate.ts`).
  Compiled geometry uses Bedrock model space
  (+X east, +Y up, +Z south, 16 units per block) and top-left-origin logical
  texel UVs.
- `@salpland/model-viewer/scene` — `BedrockModelInstance`, material-bucketed
  meshes posed through `RigPose` (one bone per vertex and one visibility byte per bone), picking metadata, and `updateGeometry` dirty hints. It accepts
  either raw geometry or a structured-cloned `CompiledBedrockGeometry` directly.
- `@salpland/model-viewer/editor` — `ModelEditorViewport`, the Pyrosome-backed IDE canvas runtime.

## Breaking migration

Use `ModelEditorViewport` from the editor entry point instead of constructing
`StandaloneModelViewer`. Hosts that render models outside an editor should compile
once with `compileBedrockGeometry` and pass the result through their renderer
adapter. Block definitions, permutations, placement, culling, and material-instance
policy remain host responsibilities.

```ts
import { compileBedrockGeometry } from '@salpland/model-viewer/core'
import { BedrockModelInstance } from '@salpland/model-viewer/scene'

const compiled = compileBedrockGeometry(geometry)
const instance = new BedrockModelInstance(compiled, resolveMaterial)
worldScene.add(instance.root)
```

For many animated copies of a model, pass the same scene-owned map as the
fourth constructor argument. Use the same immutable source and resolver objects.
The models share vertex data and draw ranges. Each has its own bones, visibility
and transform. The viewport combines adjacent, compatible opaque draws.

```ts
import type { GeometryPool } from '@salpland/model-viewer/scene'

const pool: GeometryPool = new Map()
const spawn = () => new BedrockModelInstance(compiled, resolveMaterial, false, pool)
```

Dispose each instance when it leaves the scene. The last one releases the shared
geometry. Edits through `updateGeometry`, `refreshMaterials` and
`setMaterialResolver` detach that instance. Treat pooled data and attributes as
read-only. Use the ordinary constructor for direct attribute writes or mutable
sources.

The old root `Model`, `Cube`, `ModelEditPatch`, and `StandaloneModelViewer` public
surface has been replaced. Use `updateGeometry(nextGeometry, changes)` on
`BedrockModelInstance` and the incremental animation operations
(`upsertAnimation`, `removeAnimation`, and `renameAnimation`) on the editor viewport.

# @salplabs/model-viewer

Vendored from [bridge-core/model-viewer](https://github.com/bridge-core/model-viewer) (MIT).

Compiles Minecraft Bedrock geometry and animation data for rendering and editing.

## Build

```sh
pnpm build
```

Produces separate `core`, `scene`, and `editor` ES modules.

## API

- `@salplabs/model-viewer/core` — DOM- and renderer-independent
  `compileBedrockGeometry`, axis helpers, Molang preview utilities,
  and `getBedrockBoxUvFaceRect`. Runtime animation sampling lives in
  `compileBoneModifier` / `sampleCompiledChannel` (see `lib/Animations/interpolate.ts`).
  Compiled geometry uses Bedrock model space
  (+X east, +Y up, +Z south, 16 units per block) and top-left-origin logical
  texel UVs.
- `@salplabs/model-viewer/scene` — `BedrockModelInstance`, material-bucketed
  meshes posed through `RigPose` (one bone per vertex and one visibility byte per bone), picking metadata, and `updateGeometry` dirty hints. It accepts
  either raw geometry or a structured-cloned `CompiledBedrockGeometry` directly.
- `@salplabs/model-viewer/editor` — `ModelEditorViewport`, the Pyrosome-backed IDE canvas runtime.

## Breaking migration

Use `ModelEditorViewport` from the editor entry point instead of constructing
`StandaloneModelViewer`. Hosts that render models outside an editor should compile
once with `compileBedrockGeometry` and pass the result through their renderer
adapter. Block definitions, permutations, placement, culling, and material-instance
policy remain host responsibilities.

```ts
import { compileBedrockGeometry } from '@salplabs/model-viewer/core'
import { BedrockModelInstance } from '@salplabs/model-viewer/scene'

const compiled = compileBedrockGeometry(geometry)
const instance = new BedrockModelInstance(compiled, resolveMaterial)
worldScene.add(instance.root)
```

The old root `Model`, `Cube`, `ModelEditPatch`, and `StandaloneModelViewer` public
surface has been replaced. Use `updateGeometry(nextGeometry, changes)` on
`BedrockModelInstance` and the incremental animation operations
(`upsertAnimation`, `removeAnimation`, and `renameAnimation`) on the editor viewport.

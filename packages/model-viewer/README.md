# Model viewer

Compiles Bedrock models and animations, and shows them in the editor. It started as a copy of [bridge-core/model-viewer](https://github.com/bridge-core/model-viewer) (MIT).

| Entry    | What it has                                                                                               |
| -------- | --------------------------------------------------------------------------------------------------------- |
| `core`   | `compileBedrockGeometry`, animation sampling and Molang for previews. Works without a page or renderer    |
| `scene`  | `BedrockModelInstance`: a model that [Pyrosome](../pyrosome/README.md) can draw, with one bone per vertex |
| `editor` | `ModelEditorViewport`: the canvas of Model Studio                                                         |

Compiled models use Bedrock's space: +X east, +Y up, +Z south, 16 units per block, and UVs in texels from the top left.

Use the viewport to edit a model. Everything else compiles once and passes the result to its own scene:

```ts
const compiled = compileBedrockGeometry(geometry)
const instance = new BedrockModelInstance(compiled, resolveMaterial)
worldScene.add(instance.root)
```

Change a model with `updateGeometry(next, changes)`, which only uploads what changed. Blocks, permutations and culling are up to the host.

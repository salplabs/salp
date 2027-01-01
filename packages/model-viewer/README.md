# Model viewer

Compiles Bedrock models and animations and shows them in the editor. Based on [bridge-core/model-viewer](https://github.com/bridge-core/model-viewer) (MIT).

| Entry    | Contents                                                                                       |
| -------- | ---------------------------------------------------------------------------------------------- |
| `core`   | `compileBedrockGeometry`, animation sampling and Molang for previews, without DOM or renderer  |
| `scene`  | `BedrockModelInstance`, a model for [Pyrosome](../pyrosome/README.md) with one bone per vertex |
| `editor` | `ModelEditorViewport`, the canvas of Model Studio                                              |

Compiled models use Bedrock's coordinates: +X east, +Y up, +Z south, 16 units per block, and UVs in texels from the top left.

Use the viewport only for editing. Other views compile a model once and add it to their own scene:

```ts
const compiled = compileBedrockGeometry(geometry)
const instance = new BedrockModelInstance(compiled, resolveMaterial)
worldScene.add(instance.root)
```

`updateGeometry(next, changes)` changes a model and uploads only the changes. The host handles blocks, permutations and culling.

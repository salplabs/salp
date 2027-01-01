# Particle renderer

Simulates Bedrock particles and packs them for [Pyrosome](../pyrosome/README.md).

- `@salplabs/particle-renderer/core` parses and validates particle files. `ParticleDrawList` draws finished batches.
- `@salplabs/particle-renderer` adds the simulation, `ParticleRuntime`.

## Rules

- Live particles use the coordinates of Bedrock models: +X east, +Y up, +Z south, 16 units per block. Files, world queries and events use blocks.
- The host calls `advance(deltaSeconds)` once per frame, with the same time as its animations. The runtime doesn't request frames or read a clock.
- `billboardBatch` is only valid during the frame.
- Texture pixels are immutable. Pass a new image after an edit.
- Use `particleUpdated` and `textureUpdated` for edits, which keep the state of a running effect.

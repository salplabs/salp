# Particle renderer

Simulates Bedrock particles and packs them for [Pyrosome](../pyrosome/README.md), which draws them. The simulation creates no meshes.

- `@salplabs/particle-renderer/core` works without the simulation: it parses particle files, has their schema and problems, and `ParticleDrawList` draws finished batches.
- `@salplabs/particle-renderer` adds `ParticleRuntime`, which moves the particles.

## Rules

- **Coordinates are those of Bedrock models:** +X east, +Y up, +Z south, 16 units per block. Files, world queries and events stay in blocks. Only live particles are in units.
- **The host owns the time.** It calls `advance(deltaSeconds)` once per frame, with the same time as its animations. The runtime never asks for frames or reads a clock.
- **`billboardBatch` is borrowed.** Don't keep it past the frame.
- **Pixels of a texture never change in place.** Pass a new image after an edit.
- Use `particleUpdated` and `textureUpdated` for edits, so a running effect keeps its place.

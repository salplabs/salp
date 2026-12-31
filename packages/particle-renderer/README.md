# @salplabs/particle-renderer

Bedrock particle simulation and packed billboard streams for Pyrosome.

## API

- `@salplabs/particle-renderer/core` works without the simulation. It parses
  particle documents, exports the schemas and diagnostics, and draws finished
  batches with `ParticleDrawList`.
- `@salplabs/particle-renderer` exports `ParticleRuntime`, attachments,
  texture contracts, `ParticleDrawList`, and the shared unit-scale constant.
  Each effect exposes a borrowed `billboardBatch` with 17 floats per live
  particle. The texture is a decoded image or RGBA sprite. The caller must keep
  borrowed pixels immutable and supply a new image identity on edits.
  Draw it through Pyrosome. The runtime no longer creates particle
  meshes or accepts a `directBillboards` option.

Both particle and model rendering use the same raw Bedrock coordinate contract:
+X east, +Y up, +Z south, with 16 rendered model units per Bedrock block.
Particle definitions, world queries, attachment velocities, and emitted event
positions remain authored in Bedrock blocks; live particle positions,
velocities, and billboard sizes are exposed in model units.

The former `sceneScale` options and `space.ts` conversion helpers were removed.
Hosts no longer need a model-specific particle configuration.

The host owns scheduling. Call `advance(deltaSeconds)` once with the same frame
delta used by animation playback; the runtime does not create a RAF loop or read
wall-clock time for simulation. Source and texture edits use `particleUpdated`
and `textureUpdated` so the active runtime and playhead can be preserved.

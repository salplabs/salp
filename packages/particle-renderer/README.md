# @salpland/particle-renderer

Bedrock particle simulation and packed billboard streams for Pyrosome.

## API

- `@salpland/particle-renderer/core` parses particle documents and exports the
  renderer-independent schemas and diagnostics.
- `@salpland/particle-renderer/three` exports `ParticleRuntime`, attachments,
  texture contracts, `ParticleDrawList`, and the shared unit-scale constant.
  Each effect exposes a borrowed `billboardBatch` with 17 floats per live
  particle. Draw it through Pyrosome. The runtime no longer creates particle
  meshes or accepts a `directBillboards` option.

Both particle and model rendering use the same raw Bedrock coordinate contract:
+X east, +Y up, +Z south, with 16 rendered model units per Bedrock block.
Particle definitions, world queries, attachment velocities, and emitted event
positions remain authored in Bedrock blocks; live Three.js particle positions,
velocities, and billboard sizes are exposed in model units.

The former `sceneScale` options and `space.ts` conversion helpers were removed.
Hosts no longer need a model-specific particle configuration.

The host owns scheduling. Call `advance(deltaSeconds)` once with the same frame
delta used by animation playback; the runtime does not create a RAF loop or read
wall-clock time for simulation. Source and texture edits use `particleUpdated`
and `textureUpdated` so the active runtime and playhead can be preserved.

The root entry remains an aggregate for existing consumers. New code should use
the explicit `core` or `three` entry point.

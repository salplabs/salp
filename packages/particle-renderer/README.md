# @salpland/particle-renderer

Bedrock particle parsing and Three.js simulation for editor and preview hosts.

## API

- `@salpland/particle-renderer/core` parses particle documents and exports the
  renderer-independent schemas and diagnostics.
- `@salpland/particle-renderer/three` exports `ParticleRuntime`, attachments,
  texture contracts, and the shared unit-scale constant.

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

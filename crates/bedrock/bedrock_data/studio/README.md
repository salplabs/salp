# Studio authoring data

This directory contains Salp's maintained authoring catalogs and starter artwork,
separate from Minecraft's schemas and runtime reference data. Each studio owns a
subdirectory: Particle Studio (`particle/`), the settings Create Feature offers
(`feature/`) and the voxel studio's vanilla block geometry (`voxel/`).

Each data set ships through one channel. The IDE imports the particle and
feature catalogs and texture URLs from this source directory at build time, so
the Bedrock bundle leaves them out; rebuild the IDE after catalog changes.

Each catalog declares a local `$schema` for JSON editor validation/autocomplete
and a `formatVersion`. Schemas are shipped alongside their catalogs. No catalog
contains JavaScript expressions or executable source-edit logic.

The voxel catalogs are the exception: the IDE does not import them. The bundle
carries `studio/voxel/*.json`, and the stateless `vanillaBlockModels` language
request serves them from it.

See [Particle Studio's editing guide](particle/README.md).

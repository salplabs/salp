import {
  requestVanillaBlockModels,
  type VanillaBlockModelCatalog
} from '@salplabs/ide-runtime/browser'
import type { BedrockGeometry } from '@salplabs/model-viewer/core'

type VanillaModelTemplate = { geometry: BedrockGeometry; textures: Record<string, string> }

type LoadedCatalog = {
  geometries: Record<string, BedrockGeometry>
  templates: Record<string, VanillaModelTemplate>
}

let loaded: LoadedCatalog | null = null

/**
 * Vanilla block geometry is Rust-owned data served by the language service;
 * the IDE keeps no copy. Resolvers are synchronous, so hosts load the catalog
 * once before the first model is requested. `request` is injectable for tests.
 */
export async function loadVanillaModelCatalog(
  request?: () => Promise<VanillaBlockModelCatalog>
): Promise<void> {
  if (loaded) return
  const catalog = await (request ?? requestVanillaBlockModels)()
  loaded = {
    geometries: catalog.geometries as Record<string, BedrockGeometry>,
    templates: catalog.templates as Record<string, VanillaModelTemplate>
  }
}

export function vanillaModelCatalogLoaded(): boolean {
  return loaded !== null
}

const BUILTIN_BLOCK_GEOMETRY_IDS: ReadonlySet<string> = new Set([
  'minecraft:geometry.full_block',
  'minecraft:geometry.full_block_v1',
  'minecraft:geometry.full_cube',
  'minecraft:geometry.cross'
])

/** Block geometry identifiers Minecraft provides without a geometry file. */
export function isBuiltinBlockGeometryId(identifier: string | null | undefined): boolean {
  return typeof identifier === 'string' && BUILTIN_BLOCK_GEOMETRY_IDS.has(identifier)
}

/** The format built-in block geometry reads as: the game's own needs no version. */
export const BUILTIN_BLOCK_GEOMETRY_FORMAT = '1.21.130'

/** The built-in block shape, or null for other identifiers or before the catalog loads. */
export function builtinBlockGeometry(identifier: string): BedrockGeometry | null {
  return isBuiltinBlockGeometryId(identifier) ? (loaded?.geometries[identifier] ?? null) : null
}

export function vanillaGeometries(): Record<string, BedrockGeometry> {
  return loaded?.geometries ?? {}
}

export function vanillaTemplates(): Record<string, VanillaModelTemplate> {
  return loaded?.templates ?? {}
}

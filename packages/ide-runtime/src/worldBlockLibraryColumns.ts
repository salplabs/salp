import type {
  LayeredWorldBlocks,
  WorldBlockDefinition,
  WorldBlockFiles,
  WorldBlockLibrary,
  WorldBlockLibraryColumns,
  WorldBlockSource
} from '@salplabs/protocol'

/** A resolved world block library with the project files each entry came from. */
export type WorldBlocks = { library: WorldBlockLibrary; files: WorldBlockFiles }

/** Expand a layered world block answer (`LanguageQuery::WorldBlocks`). */
export function worldBlocksFromWire(blocks: LayeredWorldBlocks): WorldBlocks {
  return { library: worldBlockLibraryFromColumns(blocks.library), files: blocks.files }
}

/** Expand columnar library replies into the Record-keyed catalog UI already consumes. */
export function worldBlockLibraryFromColumns(columns: WorldBlockLibraryColumns): WorldBlockLibrary {
  const blocks: Record<string, WorldBlockDefinition> = {}
  for (let i = 0; i < columns.identifiers.length; i++) {
    const identifier = columns.identifiers[i]!
    const start = columns.faceStart[i] ?? 0
    const count = columns.faceCount[i] ?? 0
    const faceTextures: Record<string, string> = {}
    for (let offset = 0; offset < count; offset++) {
      const slot = start + offset
      const key = columns.faceKeys[columns.faceKeyIndex[slot]!] ?? ''
      faceTextures[key] = columns.faceTexture[slot] ?? ''
    }
    const source: WorldBlockSource = columns.source[i] === 1 ? 'pack' : 'vanilla'
    blocks[identifier] = {
      identifier,
      texture: columns.texture[i] ?? null,
      faceTextures,
      source,
      supported: columns.supported[i] ?? false
    }
  }
  const textures: Record<string, string> = {}
  for (let i = 0; i < columns.textureAliases.length; i++) {
    textures[columns.textureAliases[i]!] = columns.texturePaths[i] ?? ''
  }
  return {
    blocks,
    textures,
    diagnostics: columns.diagnostics,
    ...(columns.blockModels ? { blockModels: columns.blockModels } : {}),
    ...(columns.geometries ? { geometries: columns.geometries } : {}),
    ...(columns.textureVariants ? { textureVariants: columns.textureVariants } : {}),
    ...(columns.variantStates ? { variantStates: columns.variantStates } : {}),
    ...(columns.inventoryShapes ? { inventoryShapes: columns.inventoryShapes } : {})
  }
}

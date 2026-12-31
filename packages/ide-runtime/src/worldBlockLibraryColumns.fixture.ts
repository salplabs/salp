import type { WorldBlockLibrary, WorldBlockLibraryColumns } from '@salplabs/protocol'

export function worldBlockLibraryColumnsFromLibrary(
  library: WorldBlockLibrary
): WorldBlockLibraryColumns {
  const faceKeys: string[] = []
  const faceLookup = new Map<string, number>()
  const faceKeyIndex: number[] = []
  const faceTexture: string[] = []
  const faceStart: number[] = []
  const faceCount: number[] = []
  const identifiers: string[] = []
  const texture: Array<string | null> = []
  const source: number[] = []
  const supported: boolean[] = []
  for (const [identifier, definition] of Object.entries(library.blocks)) {
    identifiers.push(identifier)
    texture.push(definition.texture)
    source.push(definition.source === 'pack' ? 1 : 0)
    supported.push(definition.supported)
    const start = faceKeyIndex.length
    faceStart.push(start)
    let count = 0
    for (const [face, alias] of Object.entries(definition.faceTextures)) {
      let key = faceLookup.get(face)
      if (key === undefined) {
        key = faceKeys.length
        faceLookup.set(face, key)
        faceKeys.push(face)
      }
      faceKeyIndex.push(key)
      faceTexture.push(alias)
      count++
    }
    faceCount.push(count)
  }
  const textureAliases = Object.keys(library.textures)
  const texturePaths = textureAliases.map(alias => library.textures[alias]!)
  return {
    identifiers,
    texture,
    faceKeys,
    faceStart,
    faceCount,
    faceKeyIndex,
    faceTexture,
    source,
    supported,
    textureAliases,
    texturePaths,
    diagnostics: library.diagnostics,
    ...(library.blockModels ? { blockModels: library.blockModels } : {}),
    ...(library.geometries ? { geometries: library.geometries } : {}),
    ...(library.textureVariants ? { textureVariants: library.textureVariants } : {}),
    ...(library.variantStates ? { variantStates: library.variantStates } : {}),
    ...(library.inventoryShapes ? { inventoryShapes: library.inventoryShapes } : {})
  }
}

import type {
  AdaptiveVoxelBuffer,
  McStructurePreview,
  StructureRegionPreview,
  StructureScenePatch,
  StructureSceneSnapshot
} from './contracts'

type StructureSceneState = {
  generation: number
  preview: McStructurePreview
  regions: Map<string, StructureRegionPreview>
}

export function structureRegionKey(region: Pick<StructureRegionPreview, 'key'>): string {
  return `${region.key.x},${region.key.y},${region.key.z}`
}

function decodeVoxelBuffer(buffer: AdaptiveVoxelBuffer): Int32Array {
  const decoded = new Int32Array(buffer.data.length)
  for (let index = 0; index < decoded.length; index++) {
    decoded[index] = Number(buffer.data[index]) - 1
  }
  return decoded
}

function applyVoxelChanges(
  current: number[] | Int32Array | undefined,
  patch: StructureScenePatch,
  layer: 'primary' | 'secondary'
): number[] | Int32Array {
  // Retained binary sessions own typed buffers. Mutating only the explicitly
  // changed cells keeps local edit work proportional to the patch; ordered
  // Rust undo/redo patches move this shared history buffer in either direction.
  const next = current instanceof Int32Array ? current : [...(current ?? [])]
  const values = patch.voxels[layer]
  const indices = patch.voxels.index
  for (let i = 0; i < indices.length; i++) next[indices[i]!] = values[i]!
  return next
}

export function structureSceneFromSnapshot(snapshot: StructureSceneSnapshot): StructureSceneState {
  const regions = new Map(snapshot.regions.map(region => [structureRegionKey(region), region]))
  const regionList = [...regions.values()]
  const primaryBlockIndices = decodeVoxelBuffer(snapshot.primary)
  const secondaryBlockIndices = decodeVoxelBuffer(snapshot.secondary)
  return {
    generation: snapshot.generation,
    regions,
    preview: {
      sceneGeneration: snapshot.generation,
      regions: regionList,
      size: { ...snapshot.size },
      palette: snapshot.palette.map(block => ({ ...block, states: { ...block.states } })),
      primaryBlockIndices,
      secondaryBlockIndices,
      entities: snapshot.entities?.map(entity => ({
        ...entity,
        position: [...entity.position] as [number, number, number],
        rotation: entity.rotation ? ([...entity.rotation] as [number, number]) : undefined
      }))
    }
  }
}

export function applyStructureScenePatch(
  state: StructureSceneState,
  patch: StructureScenePatch
): StructureSceneState {
  if (patch.generation < state.generation) return state
  if (
    patch.generation === state.generation &&
    (!patch.regions.length ||
      patch.reset ||
      patch.voxels.index.length ||
      patch.paletteAppend?.length ||
      patch.removedRegions?.length ||
      patch.paletteTruncate !== undefined ||
      patch.entities !== undefined)
  )
    return state
  if (patch.reset) return structureSceneFromSnapshot(patch.reset)

  const regions = new Map(state.regions)
  for (const key of patch.removedRegions ?? []) regions.delete(`${key.x},${key.y},${key.z}`)
  for (const region of patch.regions) regions.set(structureRegionKey(region), region)
  const regionList = [...regions.values()]
  const preview = state.preview
  const primaryBlockIndices = applyVoxelChanges(preview.primaryBlockIndices, patch, 'primary')
  const secondaryBlockIndices = applyVoxelChanges(preview.secondaryBlockIndices, patch, 'secondary')
  return {
    generation: patch.generation,
    regions,
    preview: {
      ...preview,
      sceneGeneration: patch.generation,
      regions: regionList,
      palette: [
        ...(patch.paletteTruncate === undefined
          ? preview.palette
          : preview.palette.slice(0, patch.paletteTruncate)),
        ...(patch.paletteAppend ?? [])
      ],
      entities: patch.entities ?? preview.entities,
      primaryBlockIndices,
      secondaryBlockIndices
    }
  }
}

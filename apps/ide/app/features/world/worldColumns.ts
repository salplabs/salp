import { WORLD_CHUNK_AXIS } from '@salplabs/protocol'
import { mapConcurrent } from '@salplabs/task-queue'
import type {
  WorldBlockReadResult,
  WorldDimension,
  WorldPreviewSession
} from '@salplabs/ide-runtime/protocol'
import { CellMap } from '~/features/voxel-studio/engine/cellMap'
import type { Cell } from '~/features/voxel-studio/engine/studioTypes'

const CONCURRENT_COLUMN_READS = 8

export function worldVoxelData(read: WorldBlockReadResult, offset: number) {
  const data = read.voxelData?.[offset]
  const index = read.secondaryIndices?.[offset]
  if (!index) return data
  const secondaryBlock = read.palette[index]
  if (!secondaryBlock) throw new Error('World read omitted a secondary block definition.')
  if (secondaryBlock.name === 'minecraft:air' && !secondaryBlock.paletteNbt) return data
  return { ...data, secondaryBlock }
}

/** Read each chunk column once. The caller chooses how to copy its palette
 * and receives the original cell index even when columns finish out of order. */
export async function readWorldColumns<Block>(
  source: Pick<WorldPreviewSession, 'readBlocks'>,
  cells: readonly Cell[],
  dimension: WorldDimension,
  copyBlock: (block: WorldBlockReadResult['palette'][number]) => Block,
  visit: (index: number, palette: Block[], read: WorldBlockReadResult, offset: number) => void
) {
  const columns = new CellMap<number[]>()
  for (let index = 0; index < cells.length; index++) {
    const { x, z } = cells[index]!
    const column = {
      x: Math.floor(x / WORLD_CHUNK_AXIS),
      y: 0,
      z: Math.floor(z / WORLD_CHUNK_AXIS)
    }
    const members = columns.get(column)
    if (members) members.push(index)
    else columns.set(column, [index])
  }
  await mapConcurrent(columns.values, CONCURRENT_COLUMN_READS, async members => {
    const min: [number, number, number] = [Infinity, Infinity, Infinity]
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
    for (const index of members) {
      const { x, y, z } = cells[index]!
      min[0] = Math.min(min[0], x)
      min[1] = Math.min(min[1], y)
      min[2] = Math.min(min[2], z)
      max[0] = Math.max(max[0], x)
      max[1] = Math.max(max[1], y)
      max[2] = Math.max(max[2], z)
    }
    const read = await source.readBlocks(min, max, dimension)
    const palette = read.palette.map(copyBlock)
    const sizeY = max[1] - min[1] + 1
    const sizeZ = max[2] - min[2] + 1
    for (const index of members) {
      const { x, y, z } = cells[index]!
      visit(index, palette, read, ((x - min[0]) * sizeY + y - min[1]) * sizeZ + z - min[2])
    }
  })
}

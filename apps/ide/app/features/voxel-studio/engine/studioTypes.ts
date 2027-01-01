import { DEFAULT_BLOCK_VERSION } from '~/workbench/creation/blockVersion'
import type { McStructureBlock, VoxelCellData } from '@salplabs/ide-runtime/protocol'

/** One integer block position. */
export type Cell = { x: number; y: number; z: number }

/** Inclusive axis-aligned block box. */
export type Box = { min: Cell; max: Cell }

export type StudioBlock = McStructureBlock

export type ReadCell = Cell & { block: StudioBlock; voxelData?: VoxelCellData }

/** One block write. `block: null` clears the cell to air. */
export type StudioEdit = Cell & { block: StudioBlock | null; voxelData?: VoxelCellData }

export type Face = 'west' | 'east' | 'down' | 'up' | 'north' | 'south'

export type Axis = 'x' | 'y' | 'z'

export type CameraView = 'perspective' | 'top' | 'front' | 'side'

export const FACE_NORMALS: Record<Face, Cell> = {
  west: { x: -1, y: 0, z: 0 },
  east: { x: 1, y: 0, z: 0 },
  down: { x: 0, y: -1, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 }
}

export const AIR: StudioBlock = {
  name: 'minecraft:air',
  states: {},
  version: DEFAULT_BLOCK_VERSION
}

export function cellKey(cell: Cell): string {
  return `${cell.x},${cell.y},${cell.z}`
}

export function boxFromCorners(a: Cell, b: Cell): Box {
  return {
    min: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) },
    max: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) }
  }
}

export function boxSize(box: Box): Cell {
  return {
    x: box.max.x - box.min.x + 1,
    y: box.max.y - box.min.y + 1,
    z: box.max.z - box.min.z + 1
  }
}

export function boxVolume(box: Box): number {
  const size = boxSize(box)
  return size.x * size.y * size.z
}

export function boxContains(box: Box, cell: Cell): boolean {
  return (
    cell.x >= box.min.x &&
    cell.x <= box.max.x &&
    cell.y >= box.min.y &&
    cell.y <= box.max.y &&
    cell.z >= box.min.z &&
    cell.z <= box.max.z
  )
}

export function* boxCells(box: Box): Generator<Cell> {
  for (let x = box.min.x; x <= box.max.x; x++) {
    for (let y = box.min.y; y <= box.max.y; y++) {
      for (let z = box.min.z; z <= box.max.z; z++) yield { x, y, z }
    }
  }
}

export function boundsOfCells(cells: Iterable<Cell>): Box | null {
  let box: Box | null = null
  for (const cell of cells) {
    if (!box) {
      box = { min: { ...cell }, max: { ...cell } }
      continue
    }
    box.min.x = Math.min(box.min.x, cell.x)
    box.min.y = Math.min(box.min.y, cell.y)
    box.min.z = Math.min(box.min.z, cell.z)
    box.max.x = Math.max(box.max.x, cell.x)
    box.max.y = Math.max(box.max.y, cell.y)
    box.max.z = Math.max(box.max.z, cell.z)
  }
  return box
}

export function isAirBlock(block: Pick<StudioBlock, 'name'> | null | undefined): boolean {
  return (
    !block ||
    block.name === 'minecraft:air' ||
    block.name.endsWith(':air') ||
    block.name === 'minecraft:structure_void'
  )
}

export function hasVoxelContent(data: VoxelCellData | undefined): boolean {
  return !!(
    data?.positionData?.length ||
    data?.entities?.length ||
    !isAirBlock(data?.secondaryBlock)
  )
}

/** Plain copy that is safe to post to a worker (no reactive proxies, even nested). */
export function cloneBlock(block: StudioBlock): StudioBlock {
  const states = Object.fromEntries(
    Object.entries(block.states ?? {}).map(([key, value]) => [
      key,
      value !== null && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value
    ])
  )
  return {
    name: block.name,
    states,
    version: block.version,
    ...(block.paletteNbt ? { paletteNbt: [...block.paletteNbt] } : {})
  }
}

export function sameBlock(
  a: StudioBlock | null | undefined,
  b: StudioBlock | null | undefined
): boolean {
  if (a === b) return true
  if (isAirBlock(a) || isAirBlock(b)) return isAirBlock(a) && isAirBlock(b)
  if (a!.name !== b!.name) return false
  const left = a!.states
  const right = b!.states
  if (left === right) return true
  let extra = 0
  for (const key in left) {
    if (left[key] !== right[key]) return false
    extra--
  }
  for (const _ in right) extra++
  return extra === 0
}

/** Stable identity used for icon and material caches. */
export function blockKey(block: StudioBlock): string {
  const states = Object.keys(block.states)
    .sort()
    .map(key => `${key}=${String(block.states[key])}`)
    .join(',')
  return states ? `${block.name}[${states}]` : block.name
}

export function shortBlockName(name: string): string {
  return (name.split(':').pop() ?? name).replace(/_/g, ' ')
}

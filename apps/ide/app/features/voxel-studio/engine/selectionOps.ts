import type { VoxelClipboard } from '~/workbench/editor/voxelClipboardModel'
import { transformVoxelData } from '~/workbench/editor/voxelClipboardModel'
import {
  transformBuilderBlock,
  type BuilderTransform
} from '~/features/shared/voxelBuilderTransforms'
import {
  boxCells,
  boxSize,
  boxVolume,
  cloneBlock,
  hasVoxelContent,
  isAirBlock,
  sameBlock,
  type Box,
  type Cell,
  type ReadCell,
  type StudioBlock,
  type StudioEdit
} from './studioTypes'
import { MAX_OPERATION_CELLS, OperationTooLargeError } from './shapes'

function ensureOperationSize(box: Box) {
  const volume = boxVolume(box)
  if (volume > MAX_OPERATION_CELLS) throw new OperationTooLargeError(volume)
}

export function fillEdits(box: Box, block: StudioBlock | null): StudioEdit[] {
  ensureOperationSize(box)
  return [...boxCells(box)].map(cell => ({ ...cell, block }))
}

/** Keep the outer shell; clear the inside. */
export function hollowEdits(box: Box): StudioEdit[] {
  ensureOperationSize(box)
  const edits: StudioEdit[] = []
  for (const cell of boxCells(box)) {
    const inside =
      cell.x > box.min.x &&
      cell.x < box.max.x &&
      cell.y > box.min.y &&
      cell.y < box.max.y &&
      cell.z > box.min.z &&
      cell.z < box.max.z
    if (inside) edits.push({ ...cell, block: null })
  }
  return edits
}

/** Four vertical walls around the selection with the given block. */
export function wallEdits(box: Box, block: StudioBlock): StudioEdit[] {
  ensureOperationSize(box)
  const edits: StudioEdit[] = []
  for (const cell of boxCells(box)) {
    if (
      cell.x === box.min.x ||
      cell.x === box.max.x ||
      cell.z === box.min.z ||
      cell.z === box.max.z
    ) {
      edits.push({ ...cell, block })
    }
  }
  return edits
}

/** Replace blocks matching `from` (or every non-air block when null). */
export function replaceEdits(
  cells: readonly ReadCell[],
  from: StudioBlock | null,
  to: StudioBlock | null
): StudioEdit[] {
  return cells
    .filter(cell => (from ? sameBlock(cell.block, from) : !isAirBlock(cell.block)))
    .map(cell => ({ x: cell.x, y: cell.y, z: cell.z, block: to }))
}

export function clipboardFromCells(cells: readonly ReadCell[], box: Box): VoxelClipboard {
  const offset = { xx: 1, xz: 0, zx: 0, zz: 1, x: -box.min.x, y: -box.min.y, z: -box.min.z }
  return {
    blocks: cells.map(cell => ({
      dx: cell.x + offset.x,
      dy: cell.y + offset.y,
      dz: cell.z + offset.z,
      block: cloneBlock(cell.block),
      ...(cell.voxelData ? { voxelData: transformVoxelData(cell.voxelData, offset) } : {})
    })),
    size: boxSize(box)
  }
}

/** Rotate a clipboard 90° clockwise about Y or mirror it, updating block states. */
export function transformClipboard(
  clipboard: VoxelClipboard,
  transform: BuilderTransform
): VoxelClipboard {
  const { size } = clipboard
  const mapping =
    transform === 'rotate'
      ? { xx: 0, xz: -1, zx: 1, zz: 0, x: size.z - 1, y: 0, z: 0 }
      : transform === 'mirrorX'
        ? { xx: -1, xz: 0, zx: 0, zz: 1, x: size.x - 1, y: 0, z: 0 }
        : { xx: 1, xz: 0, zx: 0, zz: -1, x: 0, y: 0, z: size.z - 1 }
  return {
    blocks: clipboard.blocks.map(entry => ({
      dx: mapping.xx * entry.dx + mapping.xz * entry.dz + mapping.x,
      dy: entry.dy,
      dz: mapping.zx * entry.dx + mapping.zz * entry.dz + mapping.z,
      block: transformBuilderBlock(entry.block, transform),
      ...(entry.voxelData ? { voxelData: transformVoxelData(entry.voxelData, mapping) } : {})
    })),
    size: transform === 'rotate' ? { x: size.z, y: size.y, z: size.x } : { ...size }
  }
}

/** Undefined skips empty space. Null places air, including cells carrying entity data. */
export function placementBlock(
  cell: Pick<ReadCell, 'block' | 'voxelData'>,
  includeAir: boolean
): StudioBlock | null | undefined {
  if (!isAirBlock(cell.block)) return cell.block
  return includeAir || hasVoxelContent(cell.voxelData) ? null : undefined
}

/** Edits that place a clipboard with its minimum corner at `anchor`. */
export function placementEdits(
  clipboard: VoxelClipboard,
  anchor: Cell,
  includeAir: boolean
): StudioEdit[] {
  const edits: StudioEdit[] = []
  const offset = { xx: 1, xz: 0, zx: 0, zz: 1, ...anchor }
  for (const entry of clipboard.blocks) {
    const block = placementBlock(entry, includeAir)
    if (block === undefined) continue
    edits.push({
      x: anchor.x + entry.dx,
      y: anchor.y + entry.dy,
      z: anchor.z + entry.dz,
      block: block ? cloneBlock(block) : null,
      voxelData: transformVoxelData(entry.voxelData, offset) ?? {}
    })
  }
  return edits
}

/** Copies stacked next to the selection along a direction. */
export function stackEdits(
  cells: readonly ReadCell[],
  box: Box,
  direction: Cell,
  count: number,
  includeAir: boolean
): StudioEdit[] {
  const size = boxSize(box)
  const edits: StudioEdit[] = []
  for (let copy = 1; copy <= count; copy++) {
    const offset = {
      xx: 1,
      xz: 0,
      zx: 0,
      zz: 1,
      x: direction.x * size.x * copy,
      y: direction.y * size.y * copy,
      z: direction.z * size.z * copy
    }
    for (const cell of cells) {
      const block = placementBlock(cell, includeAir)
      if (block === undefined) continue
      edits.push({
        x: cell.x + offset.x,
        y: cell.y + offset.y,
        z: cell.z + offset.z,
        block: block ? cloneBlock(block) : null,
        voxelData: transformVoxelData(cell.voxelData, offset) ?? {}
      })
      if (edits.length > MAX_OPERATION_CELLS) throw new OperationTooLargeError(edits.length)
    }
  }
  return edits
}

import type { VoxelClipboard } from '~/shared/voxelClipboardModel'
import { transformVoxelData } from '~/shared/voxelClipboardModel'
import {
  transformBuilderBlock,
  type BuilderTransform
} from '~/features/shared/voxelBuilderTransforms'
import {
  boxCells,
  boxVolume,
  cloneBlock,
  hasVoxelContent,
  isAirBlock,
  sameBlock,
  type Box,
  type Cell,
  type StudioBlock,
  type StudioEdit
} from './studioTypes'
import { MAX_OPERATION_CELLS, OperationTooLargeError } from './shapes'

export type ReadCell = Cell & {
  block: StudioBlock
  voxelData?: import('@salplabs/ide-runtime/protocol').VoxelCellData
}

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
  return {
    blocks: cells.map(cell => ({
      dx: cell.x - box.min.x,
      dy: cell.y - box.min.y,
      dz: cell.z - box.min.z,
      block: cloneBlock(cell.block),
      ...(cell.voxelData
        ? {
            voxelData: transformVoxelData(cell.voxelData, {
              xx: 1,
              xz: 0,
              zx: 0,
              zz: 1,
              x: -box.min.x,
              y: -box.min.y,
              z: -box.min.z
            })
          }
        : {})
    })),
    size: {
      x: box.max.x - box.min.x + 1,
      y: box.max.y - box.min.y + 1,
      z: box.max.z - box.min.z + 1
    }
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
      dx:
        transform === 'rotate'
          ? size.z - 1 - entry.dz
          : transform === 'mirrorX'
            ? size.x - 1 - entry.dx
            : entry.dx,
      dy: entry.dy,
      dz:
        transform === 'rotate'
          ? entry.dx
          : transform === 'mirrorZ'
            ? size.z - 1 - entry.dz
            : entry.dz,
      block: transformBuilderBlock(entry.block, transform),
      ...(entry.voxelData ? { voxelData: transformVoxelData(entry.voxelData, mapping) } : {})
    })),
    size: transform === 'rotate' ? { x: size.z, y: size.y, z: size.x } : { ...size }
  }
}

/** Edits that place a clipboard with its minimum corner at `anchor`. */
export function placementEdits(
  clipboard: VoxelClipboard,
  anchor: Cell,
  includeAir: boolean
): StudioEdit[] {
  const edits: StudioEdit[] = []
  for (const entry of clipboard.blocks) {
    const air = isAirBlock(entry.block)
    if (air && !includeAir && !hasVoxelContent(entry.voxelData)) continue
    edits.push({
      x: anchor.x + entry.dx,
      y: anchor.y + entry.dy,
      z: anchor.z + entry.dz,
      block: air ? null : cloneBlock(entry.block),
      voxelData:
        transformVoxelData(entry.voxelData, { xx: 1, xz: 0, zx: 0, zz: 1, ...anchor }) ?? {}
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
  const size = {
    x: box.max.x - box.min.x + 1,
    y: box.max.y - box.min.y + 1,
    z: box.max.z - box.min.z + 1
  }
  const edits: StudioEdit[] = []
  for (let copy = 1; copy <= count; copy++) {
    for (const cell of cells) {
      const air = isAirBlock(cell.block)
      if (air && !includeAir && !hasVoxelContent(cell.voxelData)) continue
      edits.push({
        x: cell.x + direction.x * size.x * copy,
        y: cell.y + direction.y * size.y * copy,
        z: cell.z + direction.z * size.z * copy,
        block: air ? null : cloneBlock(cell.block),
        voxelData:
          transformVoxelData(cell.voxelData, {
            xx: 1,
            xz: 0,
            zx: 0,
            zz: 1,
            x: direction.x * size.x * copy,
            y: direction.y * size.y * copy,
            z: direction.z * size.z * copy
          }) ?? {}
      })
      if (edits.length > MAX_OPERATION_CELLS) throw new OperationTooLargeError(edits.length)
    }
  }
  return edits
}

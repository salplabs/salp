import { boxSize, type Box, type Cell, type Face, FACE_NORMALS } from './studioTypes'

/** Upper bound for one undoable operation. Larger requests are rejected up front. */
export const MAX_OPERATION_CELLS = 131_072

export type ShapeKind = 'box' | 'walls' | 'sphere' | 'cylinder' | 'pyramid' | 'dome'

type ShapeOptions = {
  hollow: boolean
  /** Shell thickness in blocks when hollow. */
  thickness: number
}

export class OperationTooLargeError extends Error {
  constructor(count: number) {
    super(
      `This affects ${count.toLocaleString()} blocks. Work in parts of at most ${MAX_OPERATION_CELLS.toLocaleString()} blocks.`
    )
    this.name = 'OperationTooLargeError'
  }
}

function ensureVolume(box: Box) {
  const size = boxSize(box)
  const volume = size.x * size.y * size.z
  if (volume > MAX_OPERATION_CELLS * 4) throw new OperationTooLargeError(volume)
}

type InsideTest = (x: number, y: number, z: number) => boolean

/**
 * Normalized "inside" test for each shape at box-relative voxel centers, or
 * null when `inset` leaves nothing inside. The box is treated as continuous
 * space from min to max + 1 so shapes of odd and even sizes stay symmetric.
 */
function insideTest(kind: ShapeKind, size: Cell, inset: number): InsideTest | null {
  const cx = size.x / 2
  const cy = size.y / 2
  const cz = size.z / 2
  const rx = cx - inset
  const ry = cy - inset
  const rz = cz - inset
  const flat = kind === 'cylinder' || kind === 'walls' || kind === 'pyramid'
  if (rx <= 0 || rz <= 0 || (!flat && ry <= 0)) return null
  switch (kind) {
    case 'box':
    case 'walls':
      return () => true
    case 'sphere':
      return (x, y, z) => {
        const dx = (x - cx) / rx
        const dy = (y - cy) / ry
        const dz = (z - cz) / rz
        return dx * dx + dy * dy + dz * dz <= 1
      }
    case 'cylinder':
      return (x, _y, z) => {
        const dx = (x - cx) / rx
        const dz = (z - cz) / rz
        return dx * dx + dz * dz <= 1
      }
    case 'dome': {
      // Hemisphere resting on the bottom face.
      const height = size.y - inset
      return (x, y, z) => {
        const dx = (x - cx) / rx
        const dy = y / height
        const dz = (z - cz) / rz
        return dx * dx + dy * dy + dz * dz <= 1
      }
    }
    case 'pyramid': {
      const padX = 0.5 / Math.max(1, rx)
      const padZ = 0.5 / Math.max(1, rz)
      return (x, y, z) => {
        const taper = 1 - y / Math.max(1, size.y)
        return Math.abs((x - cx) / rx) <= taper + padX && Math.abs((z - cz) / rz) <= taper + padZ
      }
    }
  }
}

/** Boxes and walls keep their edges by whole blocks instead of an inset shape. */
function edgeTest(kind: 'box' | 'walls', size: Cell, thickness: number): InsideTest {
  const near = (at: number, length: number) => at < thickness || length - at < thickness
  return (x, y, z) => near(x, size.x) || near(z, size.z) || (kind === 'box' && near(y, size.y))
}

/** Cells of a parametric shape fitted to `box`. */
export function shapeCells(kind: ShapeKind, box: Box, options: ShapeOptions): Cell[] {
  ensureVolume(box)
  const thickness = Math.max(1, Math.floor(options.thickness))
  const size = boxSize(box)
  const outer = insideTest(kind, size, 0)
  if (!outer) return []
  let edge: InsideTest | null = null
  let inner: InsideTest | null = null
  if (kind === 'walls' || (options.hollow && kind === 'box')) edge = edgeTest(kind, size, thickness)
  // Cylinders become open tubes; spheres, domes and pyramids shells.
  else if (options.hollow) inner = insideTest(kind, size, thickness)
  const { min } = box
  const cells: Cell[] = []
  for (let x = 0.5; x < size.x; x++) {
    for (let y = 0.5; y < size.y; y++) {
      for (let z = 0.5; z < size.z; z++) {
        if (!outer(x, y, z) || (edge && !edge(x, y, z)) || inner?.(x, y, z)) continue
        cells.push({ x: min.x + x - 0.5, y: min.y + y - 0.5, z: min.z + z - 0.5 })
        if (cells.length > MAX_OPERATION_CELLS) throw new OperationTooLargeError(cells.length)
      }
    }
  }
  return cells
}

/** Open-addressed set of 32-bit integer cells, so lookups allocate no keys. */
class CellSet {
  private cells = new Int32Array(256 * 3)
  private used = new Uint8Array(256)
  private count = 0

  /** Whether the cell was newly added. */
  add(x: number, y: number, z: number): boolean {
    if (this.count * 2 >= this.used.length) this.grow()
    const slot = this.slotOf(x, y, z)
    if (this.used[slot]) return false
    this.used[slot] = 1
    this.cells[slot * 3] = x
    this.cells[slot * 3 + 1] = y
    this.cells[slot * 3 + 2] = z
    this.count++
    return true
  }

  /** The slot holding the cell, or the free one it belongs in. */
  private slotOf(x: number, y: number, z: number): number {
    const { cells, used } = this
    const mask = used.length - 1
    let hash = Math.imul(x, 0x9e3779b1) + Math.imul(y, 0x85ebca77) + Math.imul(z, 0xc2b2ae3d)
    hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d)
    let slot = (hash ^ (hash >>> 15)) & mask
    while (
      used[slot] &&
      (cells[slot * 3] !== x || cells[slot * 3 + 1] !== y || cells[slot * 3 + 2] !== z)
    )
      slot = (slot + 1) & mask
    return slot
  }

  private grow() {
    const { cells, used } = this
    this.cells = new Int32Array(cells.length * 2)
    this.used = new Uint8Array(used.length * 2)
    this.count = 0
    for (let slot = 0; slot < used.length; slot++)
      if (used[slot]) this.add(cells[slot * 3]!, cells[slot * 3 + 1]!, cells[slot * 3 + 2]!)
  }
}

export type BrushShape = 'sphere' | 'cube' | 'cylinder'

/** Brush footprint around `center`. Radius 0 is a single block. */
export function brushCells(center: Cell, radius: number, shape: BrushShape): Cell[] {
  const r = Math.max(0, Math.min(32, Math.floor(radius)))
  const cells: Cell[] = []
  const limit = (r + 0.5) * (r + 0.5)
  for (let x = -r; x <= r; x++) {
    for (let y = -r; y <= r; y++) {
      for (let z = -r; z <= r; z++) {
        if (shape === 'sphere' && x * x + y * y + z * z > limit) continue
        if (shape === 'cylinder' && x * x + z * z > limit) continue
        cells.push({ x: center.x + x, y: center.y + y, z: center.z + z })
      }
    }
  }
  return cells
}

/** Voxel line between two cells (inclusive), optionally thickened. */
export function lineCells(from: Cell, to: Cell, thickness = 1): Cell[] {
  const steps = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y), Math.abs(to.z - from.z))
  const spine: Cell[] = []
  for (let index = 0; index <= steps; index++) {
    const t = steps === 0 ? 0 : index / steps
    spine.push({
      x: Math.round(from.x + (to.x - from.x) * t),
      y: Math.round(from.y + (to.y - from.y) * t),
      z: Math.round(from.z + (to.z - from.z) * t)
    })
  }
  const radius = Math.max(0, Math.floor((Math.max(1, thickness) - 1) / 2))
  if (radius === 0) return spine
  const brush = brushCells({ x: 0, y: 0, z: 0 }, radius, 'sphere')
  const seen = new CellSet()
  const cells: Cell[] = []
  for (const point of spine) {
    for (const offset of brush) {
      const x = point.x + offset.x
      const y = point.y + offset.y
      const z = point.z + offset.z
      if (!seen.add(x, y, z)) continue
      cells.push({ x, y, z })
      if (cells.length > MAX_OPERATION_CELLS) throw new OperationTooLargeError(cells.length)
    }
  }
  return cells
}

/**
 * Interpolate between pointer samples so fast strokes leave no gaps. Steps
 * change one axis at a time, so drawn walls and paths stay face-connected.
 */
export function strokeCells(from: Cell | null, to: Cell): Cell[] {
  if (!from) return [{ ...to }]
  const delta = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z }
  const total = Math.abs(delta.x) + Math.abs(delta.y) + Math.abs(delta.z)
  if (total === 0) return []
  // Jumps across the scene (e.g. onto a distant surface) start a new segment.
  if (total > 48) return [{ ...to }]
  const cells: Cell[] = []
  const current = { ...from }
  const axes = ['x', 'y', 'z'] as const
  for (let step = 0; step < total; step++) {
    // Advance the axis that lags furthest behind the straight line.
    let best: 'x' | 'y' | 'z' = 'x'
    let bestLag = -Infinity
    for (const axis of axes) {
      if (current[axis] === to[axis]) continue
      const lag =
        Math.abs(delta[axis]) === 0
          ? -Infinity
          : Math.abs(to[axis] - current[axis]) / Math.abs(delta[axis])
      if (lag > bestLag) {
        bestLag = lag
        best = axis
      }
    }
    current[best] += Math.sign(to[best] - current[best])
    cells.push({ ...current })
  }
  return cells
}

const NEIGHBORS: Cell[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 }
]

/**
 * Face-connected flood fill from `seed`. `plane` restricts the fill to the
 * layer perpendicular to that axis through the seed. `matches` receives one
 * reused cell and must not keep it.
 */
export function floodCells(
  seed: Cell,
  matches: (cell: Cell) => boolean,
  options: { plane?: 'x' | 'y' | 'z' | null; limit?: number } = {}
): { cells: Cell[]; truncated: boolean } {
  const limit = options.limit ?? MAX_OPERATION_CELLS
  if (!matches(seed)) return { cells: [], truncated: false }
  const { plane } = options
  const neighbors = plane ? NEIGHBORS.filter(offset => offset[plane] === 0) : NEIGHBORS
  const seen = new CellSet()
  seen.add(seed.x, seed.y, seed.z)
  // Found cells double as the breadth-first queue.
  const cells: Cell[] = [seed]
  if (cells.length >= limit) return { cells, truncated: true }
  const next = { ...seed }
  for (let index = 0; index < cells.length; index++) {
    const cell = cells[index]!
    for (const offset of neighbors) {
      next.x = cell.x + offset.x
      next.y = cell.y + offset.y
      next.z = cell.z + offset.z
      if (!seen.add(next.x, next.y, next.z) || !matches(next)) continue
      cells.push({ x: next.x, y: next.y, z: next.z })
      if (cells.length >= limit) return { cells, truncated: true }
    }
  }
  return { cells, truncated: false }
}

/**
 * The connected surface region an extrude acts on: cells that match the seed
 * block, are coplanar with it, and whose face toward `face` is exposed.
 */
export function extrudeRegion(
  seed: Cell,
  face: Face,
  matches: (cell: Cell) => boolean,
  isOpen: (cell: Cell) => boolean,
  limit = 16_384
): Cell[] {
  const normal = FACE_NORMALS[face]
  const plane: 'x' | 'y' | 'z' = normal.x !== 0 ? 'x' : normal.y !== 0 ? 'y' : 'z'
  return floodCells(
    seed,
    cell =>
      matches(cell) && isOpen({ x: cell.x + normal.x, y: cell.y + normal.y, z: cell.z + normal.z }),
    { plane, limit }
  ).cells
}
